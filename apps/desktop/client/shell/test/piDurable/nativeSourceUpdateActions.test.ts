import Database from 'better-sqlite3';
import type { Conversation } from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { getDb } from '@closure/storage-engine/db';
import {
  readSourceUpdateStageState,
  planSourceUpdateGaps,
} from '../../main/runtime/sourceUpdates/sourceUpdateProducer';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import type { WorkbenchSourceUpdatePrepareInput } from '../../../../../../packages/shared-contracts/src/contracts/workbench-source-update';
import type { createNativeAuthorActionWriter } from '../../main/runtime/piDurable/nativeAuthorActionWrite';
const state = vi.hoisted(() => ({
  home: '',
  providers: 0,
  fault: 'none' as 'none' | 'rollback' | 'uncertain' | 'cancel',
  model: false,
  sourceFault: 'none' as 'none' | 'drift' | 'aba' | 'usage' | 'receipt',
  conversation: undefined as Conversation | undefined,
  context: undefined as Context | undefined,
  writer: undefined as Parameters<typeof createNativeAuthorActionWriter>[0] | undefined,
}));
vi.mock('node:os', async (original) => {
  const module = await original<typeof import('node:os')>();
  const homedir = () => state.home || process.env.HOME!;
  return { ...module, homedir, default: { ...module, homedir } };
});
vi.mock('electron', () => ({
  app: { getPath: () => state.home || process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: () => {
      if (!state.model) throw new Error('No model configured for deterministic action');
      return {
        keyId: 'owned',
        modelId: 'bounded',
        protocol: 'openai-compatible',
        baseUrl: 'http://owned.invalid',
        apiKey: 'offline',
        capability: 'text',
      };
    },
    handleGenerateText: () => {
      throw new Error('no provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('no provider');
    },
  })),
);
vi.mock('../../main/runtime/piDurable/nativeAuthorActionWrite', async (original) => {
  const module =
    await original<typeof import('../../main/runtime/piDurable/nativeAuthorActionWrite')>();
  return {
    ...module,
    createNativeAuthorActionWriter: (
      options: Parameters<typeof module.createNativeAuthorActionWriter>[0],
    ) => {
      state.writer = options;
      const writer = module.createNativeAuthorActionWriter(options);
      return {
        ...writer,
        write: async (
          input: Parameters<typeof writer.write>[0],
          context: Parameters<typeof writer.write>[1],
        ) => {
          state.conversation = input.conversation;
          state.context = context;
          if (state.fault === 'rollback')
            options.adapter.setCommitPhaseFaultInjector(() => {
              options.adapter.setCommitPhaseFaultInjector(undefined);
              return new Error('owned-author-action-precommit-loss');
            });
          if (state.fault === 'uncertain')
            options.adapter.setCommitFaultInjector(() => {
              options.adapter.setCommitFaultInjector(undefined);
              return new Error('owned-author-action-postcommit-loss');
            });
          if (state.fault === 'cancel')
            await options.authority.cancelAuthorityQueued(
              'conversation',
              String(input.conversation.id),
            );
          try {
            return await writer.write(input, context);
          } finally {
            options.adapter.setCommitPhaseFaultInjector(undefined);
            options.adapter.setCommitFaultInjector(undefined);
          }
        },
      };
    },
  };
});
vi.mock('../../main/runtime/piDurable/nativeOperationTool', async (original) => {
  const module =
    await original<typeof import('../../main/runtime/piDurable/nativeOperationTool')>();
  return {
    ...module,
    executeNativeOperationTool: (input: Parameters<typeof module.executeNativeOperationTool>[0]) =>
      module.executeNativeOperationTool({
        ...input,
        beforeSettle: (key) => {
          input.beforeSettle?.(key);
          if (state.sourceFault === 'receipt') throw new Error('owned-world-receipt-loss');
        },
      }),
  };
});
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { captureNativeSourceUpdateAction } from '../../main/runtime/piDurable/sourceUpdateActions';
import {
  readNativeSourceUpdateDetached,
  findNativeSourceUpdatesDetached,
} from '../../main/runtime/piDurable/sourceUpdateRead';
import {
  materializeChapterSummaryCore,
  waitForSummaryIndexQueue,
} from '../../main/db/worldStateMaterialize';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const hosts: ClosureDialogueHost[] = [],
  allowed: string[] = [];
async function expectRejectedNativeClose(current: ClosureDialogueHost, cause?: string) {
  let closeFailure: unknown;
  try {
    await current.close();
  } catch (error) {
    closeFailure = error;
  } finally {
    const idx = hosts.indexOf(current);
    if (idx >= 0) hosts.splice(idx, 1);
  }
  const closeMessages = (error: unknown): string[] =>
    error instanceof AggregateError
      ? [error.message, ...error.errors.flatMap(closeMessages)]
      : error instanceof Error
        ? [error.message]
        : [String(error)];
  expect(closeFailure).toBeInstanceOf(AggregateError);
  expect(closeMessages(closeFailure)).toContain('native-runtime-close-failed');
  if (cause) expect(closeMessages(closeFailure).some((m) => m.includes(cause))).toBe(true);
}
afterEach(async () => {
  const failures: unknown[] = [];
  while (hosts.length) {
    try {
      await hosts.pop()!.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of allowed.splice(0)) revokePath(root);
  closeDb();
  state.providers = 0;
  state.fault = 'none';
  state.model = false;
  state.sourceFault = 'none';
  state.writer = undefined;
  state.conversation = undefined;
  state.context = undefined;
  if (failures.length) throw new AggregateError(failures, 'Unexpected owned host close failure');
});
function project() {
  state.home = mkdtempSync(path.join(tmpdir(), 'source-update-native-'));
  const root = path.join(state.home, 'work');
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  allowPath(root);
  allowed.push(root);
  const doc = createEmptyProjectDocument('Native source action');
  const chapters = Array.from({ length: 25 }, (_, index) => ({
    id: `chapter-${index + 1}`,
    title: `Chapter ${index + 1}`,
    sort_order: index,
    status: 'draft' as const,
    sections: [
      {
        id: `section-${index + 1}`,
        sort_order: 0,
        content_file: `chapters/chapter-${index + 1}.md`,
      },
    ],
  }));
  doc.novel = { chapters, story_decisions: [] };
  Object.assign(doc, {
    episode_outlines: chapters.map((_, index) => ({
      id: `episode-${index + 1}`,
      title: `Episode ${index + 1}`,
      index,
    })),
  });
  for (const chapter of chapters)
    writeFileSync(path.join(root, chapter.sections[0].content_file), `Saved prose ${chapter.id}.`);
  saveProject(root, doc);
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  });
  return root;
}
async function host(root: string) {
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      state.providers++;
      if (!state.model) throw new Error('empty root must never call model');
      // Physical dispatch must already have the real author write and model input.
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-action'",
            )
            .get(),
        ).toEqual({ count: 1 });
        expect(
          (
            db.prepare('SELECT COUNT(*) AS count FROM closure_pi_bindings').get() as {
              count: number;
            }
          ).count,
        ).toBeGreaterThanOrEqual(2);
        expect(
          (
            db.prepare('SELECT COUNT(*) AS count FROM closure_pi_attempts').get() as {
              count: number;
            }
          ).count,
        ).toBeGreaterThanOrEqual(1);
      } finally {
        db.close();
      }
      if (state.providers === 1 && ['drift', 'aba'].includes(state.sourceFault)) {
        const file = path.join(root, 'chapters/chapter-1.md'),
          before = readFileSync(file);
        writeFileSync(file, Buffer.concat([before, Buffer.from(' external')]));
        if (state.sourceFault === 'aba') writeFileSync(file, before);
      }
      return {
        model: 'bounded',
        text: JSON.stringify({
          storyTime: 0,
          title: 'Exact extracted payload',
          patches: [
            {
              subjectId: 'hero',
              path: '/place',
              op: 'replace',
              value: 'Saved exact state',
              summary: 'Saved change',
              grounding: 'Saved prose',
            },
          ],
          subjects: [{ id: 'hero', type: 'character', name: 'Hero' }],
        }),
        finishReason: 'stop' as const,
        ...(state.sourceFault === 'usage'
          ? {}
          : { usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 } }),
      };
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'source-update-owned',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const current = await openClosureDialogueHost({ projectPath: root, gateway });
  hosts.push(current);
  return current;
}
async function prepare(
  current: ClosureDialogueHost,
  root: string,
  actionId: string,
  chapterId = 'chapter-25',
) {
  const input: WorkbenchSourceUpdatePrepareInput = {
    projectPath: root,
    actionId,
    chapterIds: [chapterId],
    stages: ['index'],
  };
  await captureNativeSourceUpdateAction(input, () => {
    throw new Error('deterministic root must not select model/budget');
  });
  return current.ports.prepareNativeSourceUpdate!(input);
}
it('binds a genuine no-model action, cold reads the exact same root and never fabricates usage or authority', async () => {
  const root = project(),
    current = await host(root);
  const first = await prepare(current, root, 'same-author-action');
  expect(first).toMatchObject({
    state: 'prepared',
    packet: {
      purpose: 'source-update',
      budget: null,
      models: [],
      steps: [],
      unavailableStages: [],
    },
  });
  const duplicate = await prepare(current, root, 'same-author-action');
  expect(duplicate.operation).toEqual(first.operation);
  expect(duplicate.inputEntryId).toBe(first.inputEntryId);
  expect(duplicate.packetHash).toBe(first.packetHash);
  await expect(prepare(current, root, 'same-author-action', 'chapter-1')).rejects.toThrow(
    'native-source-update-action-conflict',
  );
  const file = path.join(root, '.closure/runtime/pi-durable.sqlite');
  const db = new Database(file, { readonly: true });
  try {
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM closure_pi_attempts').get()).toEqual({
      count: 0,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM closure_pi_occurrences').get()).toEqual({
      count: 0,
    });
    const row = db
      .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
      .get(first.operation.originalRequestId) as { binding_json: string };
    const binding = JSON.parse(row.binding_json);
    expect(binding.runBudget).toBeUndefined();
    expect(binding.authority.model).toBeUndefined();
    expect(binding.authority.permissions).toEqual(['readonly']);
  } finally {
    db.close();
  }
  await current.close();
  hosts.splice(hosts.indexOf(current), 1);
  const before = readFileSync(file);
  const cold = readNativeSourceUpdateDetached(
    { operation: first.operation },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  expect(cold).toEqual(first);
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(state.providers).toBe(0);
});

it('selects actual chapters before pagination, preserves cursors, rejects foreign filters and cancellation cannot restart a root', async () => {
  const root = project(),
    current = await host(root);
  const selected = await prepare(current, root, 'older-selected', 'chapter-25');
  for (let index = 0; index < 22; index++) {
    const item = await prepare(current, root, `newer-other-${index}`, 'chapter-1');
    await current.ports.cancelNativeSourceUpdate!({
      operation: item.operation,
      expectedPacketHash: item.packetHash,
    });
  }
  const found = findNativeSourceUpdatesDetached(
    { projectPath: root, chapterIds: ['chapter-25'], limit: 1 },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  expect(found.items.map((item) => item.operation)).toEqual([selected.operation]);
  expect(found.nextCursor).toBeUndefined();
  const first = findNativeSourceUpdatesDetached(
    { projectPath: root, chapterIds: ['chapter-1'], limit: 10 },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  expect(first.items).toHaveLength(10);
  expect(first.nextCursor).toBeDefined();
  const second = findNativeSourceUpdatesDetached(
    { projectPath: root, chapterIds: ['chapter-1'], limit: 10, cursor: first.nextCursor },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  expect(second.items).toHaveLength(10);
  expect(new Set([...first.items, ...second.items].map((item) => item.inputEntryId)).size).toBe(20);
  expect(() =>
    findNativeSourceUpdatesDetached(
      { projectPath: root, chapterIds: ['chapter-25'], cursor: first.nextCursor },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    ),
  ).toThrow('native-source-update-find-cursor-mismatch');
  const stopped = await current.ports.cancelNativeSourceUpdate!({
    operation: selected.operation,
    expectedPacketHash: selected.packetHash,
  });
  expect(stopped.state).toBe('stopped');
  const retained = await prepare(current, root, 'older-selected', 'chapter-25');
  expect(retained.state).toBe('stopped');
  expect(retained.inputEntryId).toBe(selected.inputEntryId);
  expect(state.providers).toBe(0);
}, 30000);

it.each(['rollback', 'uncertain', 'cancel'] as const)(
  'native author write same-commit facts and cache: %s',
  async (fault) => {
    const root = project(),
      current = await host(root);
    state.fault = fault;
    await expect(prepare(current, root, `actual-${fault}`)).rejects.toThrow();
    const file = path.join(root, '.closure/runtime/pi-durable.sqlite');
    const db = new Database(file, { readonly: true });
    try {
      const map = db
        .prepare(
          "SELECT conversation_id,business_id FROM closure_pi_session_map WHERE map_kind='oneshot'",
        )
        .get() as { conversation_id: string; business_id: string };
      const count = (table: string) =>
        (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
      expect(count('tasks')).toBe(0);
      expect(count('closure_pi_attempts')).toBe(0);
      for (const table of ['entries', 'submissions', 'closure_pi_bindings'])
        expect(count(table), table).toBe(fault === 'uncertain' ? 1 : 0);
      expect(
        state.writer!.gate.bindingHashFor(map.conversation_id, `${map.business_id}:original`),
      ).toBeUndefined();
    } finally {
      db.close();
    }
    let closeFailure: unknown;
    try {
      await current.close();
    } catch (error) {
      closeFailure = error;
    } finally {
      hosts.splice(hosts.indexOf(current), 1);
    }
    const closeMessages = (error: unknown): string[] =>
      error instanceof AggregateError
        ? [error.message, ...error.errors.flatMap(closeMessages)]
        : error instanceof Error
          ? [error.message]
          : [String(error)];
    expect(closeFailure).toBeInstanceOf(AggregateError);
    expect(closeMessages(closeFailure)).toContain('native-runtime-close-failed');
    if (fault === 'uncertain') {
      const found = findNativeSourceUpdatesDetached(
        { projectPath: root, actionId: `actual-${fault}` },
        DEFAULT_NATIVE_DIALOGUE_ACTOR,
      );
      expect(found.items).toHaveLength(1);
      expect(found.items[0].state).toBe('prepared');
      expect(
        readNativeSourceUpdateDetached(
          { operation: found.items[0].operation },
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
        ).inputEntryId,
      ).toBe(found.items[0].inputEntryId);
    }
    expect(state.providers).toBe(0);
  },
);

it('runs actual selected two-chapter world publication then summary/index through one finite native action', async () => {
  const root = project();
  state.model = true;
  const current = await host(root);
  const input: WorkbenchSourceUpdatePrepareInput = {
    projectPath: root,
    actionId: 'two-chapter-actual',
    chapterIds: ['chapter-1', 'chapter-25'],
    stages: ['world', 'summary', 'index'],
  };
  await captureNativeSourceUpdateAction(input, () =>
    captureNativeOperation(
      {
        projectPath: root,
        runPlan: { planId: 'source-finite' },
        roles: {
          'source-update-world': {
            slot: 'extraction',
            permissionMode: 'readonly',
            toolCandidates: [],
            maxRounds: 1,
          },
        },
      },
      () => ({ ceilingTokens: 1000000 }),
    ),
  );
  const prepared = await current.ports.prepareNativeSourceUpdate!(input);
  expect(state.providers).toBe(0);
  expect(prepared.packet.steps).toHaveLength(10);
  const result = await current.ports.startNativeSourceUpdate!({
    operation: prepared.operation,
    expectedPacketHash: prepared.packetHash,
  });
  expect(result.state, result.reason).toBe('blocked');
  expect(result.reason).toContain('index:partial');
  expect(state.providers).toBe(10);
  const states = await readSourceUpdateStageState(root, prepared.packet.work.registryId, [
    'episode-1',
    'episode-25',
  ]);
  expect(states.map((item) => item.world.status)).toEqual(['current', 'current']);
  expect(states.map((item) => item.summary.status)).toEqual(['current', 'current']);
  // FTS is real; no unaccounted embedding model was selected.
  expect(states.every((item) => ['current', 'partial'].includes(item.index.status))).toBe(true);
  const db = getDb();
  const generations = db
    .prepare('SELECT * FROM closure_world_generation WHERE project_id=? ORDER BY episode_id')
    .all(prepared.packet.work.registryId) as Record<string, unknown>[];
  expect(generations).toHaveLength(2);
  for (const row of generations) {
    const basis = JSON.parse(row.basis_json as string),
      recipe = JSON.parse(row.recipe_json as string);
    expect(
      basis.sourceRefs.every((ref: { domain: string }) => ref.domain !== 'world-projection'),
    ).toBe(true);
    expect(recipe.detail.answerEntries).toHaveLength(5);
    expect(recipe.detail.recipeSha256).toBe(prepared.packet.recipe.sha256);
  }
  expect(
    (
      db
        .prepare('SELECT COUNT(*) AS count FROM closure_world_patch WHERE project_id=?')
        .get(prepared.packet.work.registryId) as { count: number }
    ).count,
  ).toBe(10);
  const native = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    expect(
      native
        .prepare("SELECT COUNT(*) AS count FROM closure_pi_occurrences WHERE status='confirmed'")
        .get(),
    ).toEqual({ count: 2 });
    const answers = native
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='pi.assistant' ORDER BY id",
      )
      .all() as { record: string }[];
    expect(answers).toHaveLength(10);
    expect(answers.every((row) => row.record.includes('Exact extracted payload'))).toBe(true);
  } finally {
    native.close();
  }
  const again = await current.ports.startNativeSourceUpdate!({
    operation: prepared.operation,
    expectedPacketHash: prepared.packetHash,
  });
  expect(again.state).toBe('blocked');
  expect(state.providers).toBe(10);
  const exactBefore = getDb()
    .prepare('SELECT * FROM closure_world_generation WHERE project_id=? ORDER BY episode_id')
    .all(prepared.packet.work.registryId);
  const reuse = await prepareWorld(current, root, 'explicit-new-current-check', ['world']);
  const reused = await current.ports.startNativeSourceUpdate!({
    operation: reuse.operation,
    expectedPacketHash: reuse.packetHash,
  });
  expect(reused.state).toBe('completed');
  expect(state.providers).toBe(10);
  expect(
    getDb()
      .prepare('SELECT * FROM closure_world_generation WHERE project_id=? ORDER BY episode_id')
      .all(prepared.packet.work.registryId),
  ).toEqual(exactBefore);
}, 30000);

it('rejects another prepared action for the same selected stages inside the actual native commit', async () => {
  const root = project(),
    current = await host(root);
  const first = await prepare(current, root, 'first-author-action', 'chapter-25');
  await expect(prepare(current, root, 'different-author-action', 'chapter-25')).rejects.toThrow(
    'native-source-update-overlapping-operation',
  );
  const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-action'",
        )
        .get(),
    ).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM closure_pi_bindings').get()).toEqual({
      count: 1,
    });
  } finally {
    db.close();
  }
  expect(
    (await current.ports.readNativeSourceUpdate!({ operation: first.operation })).inputEntryId,
  ).toBe(first.inputEntryId);
  expect(state.providers).toBe(0);
  await expectRejectedNativeClose(current, 'native-source-update-overlapping-operation');
});

it('default all-episode plan scans the exact full set beyond the lower-level twenty-gap batch', async () => {
  const root = project(),
    current = await host(root);
  const prepared = await prepare(current, root, 'all-plan-read');
  const plan = await planSourceUpdateGaps(root, prepared.packet.work.registryId);
  expect(plan.episodes).toHaveLength(25);
  expect(plan.episodes.filter((item) => item.world?.kind === 'gap')).toHaveLength(25);
  expect(plan.episodes.find((item) => item.episodeId === 'episode-25')?.world?.kind).toBe('gap');
  expect(state.providers).toBe(0);
});
async function prepareWorld(
  current: ClosureDialogueHost,
  root: string,
  actionId: string,
  stages: WorkbenchSourceUpdatePrepareInput['stages'] = ['world', 'summary', 'index'],
) {
  const input: WorkbenchSourceUpdatePrepareInput = {
    projectPath: root,
    actionId,
    chapterIds: ['chapter-1', 'chapter-25'],
    stages,
  };
  await captureNativeSourceUpdateAction(input, () =>
    captureNativeOperation(
      {
        projectPath: root,
        runPlan: { planId: 'source-finite' },
        roles: {
          'source-update-world': {
            slot: 'extraction',
            permissionMode: 'readonly',
            toolCandidates: [],
            maxRounds: 1,
          },
        },
      },
      () => ({ ceilingTokens: 1000000 }),
    ),
  );
  return current.ports.prepareNativeSourceUpdate!(input);
}
it.each(['drift', 'aba', 'usage', 'receipt'] as const)(
  'retains actual native facts and never replays a source/usage/effect failure: %s',
  async (fault) => {
    const root = project();
    state.model = true;
    const current = await host(root);
    const prepared = await prepareWorld(current, root, `fault-${fault}`);
    state.sourceFault = fault;
    const result = await current.ports.startNativeSourceUpdate!({
      operation: prepared.operation,
      expectedPacketHash: prepared.packetHash,
    });
    expect(result.state, result.reason).toBe('recovery');
    expect(state.providers).toBe(fault === 'receipt' ? 5 : 1);
    const count = state.providers;
    state.sourceFault = 'none';
    // The claimed original stays historical even after transport recovery. It never
    // dispatches a missing step, rewinds usage, or repoints the action to new source.
    await current.close();
    hosts.splice(hosts.indexOf(current), 1);
    const before = readFileSync(path.join(root, '.closure/runtime/pi-durable.sqlite'));
    const cold = readNativeSourceUpdateDetached(
      { operation: prepared.operation },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    );
    expect(cold.state).toBe('recovery');
    expect(readFileSync(path.join(root, '.closure/runtime/pi-durable.sqlite')).equals(before)).toBe(
      true,
    );
    const native = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const attempts = native
        .prepare('SELECT status,outcome_json FROM closure_pi_attempts')
        .all() as { status: string; outcome_json: string }[];
      if (fault === 'usage') {
        expect(attempts).toHaveLength(1);
        expect(attempts[0].status).toBe('settled');
        expect(JSON.parse(attempts[0].outcome_json).runBudget.settledTokens).toBeUndefined();
      }
      const effects = native
        .prepare('SELECT status,evidence_json FROM closure_pi_occurrences')
        .all() as { status: string; evidence_json: string }[];
      if (fault === 'receipt') {
        expect(effects).toHaveLength(1);
        expect(effects[0].status).toBe('unknown');
        expect(JSON.parse(effects[0].evidence_json).mutation.targets[0].kind).toBe('world-project');
      } else expect(effects).toHaveLength(0);
    } finally {
      native.close();
    }
    const reopened = await host(root);
    expect(
      (
        await reopened.ports.startNativeSourceUpdate!({
          operation: prepared.operation,
          expectedPacketHash: prepared.packetHash,
        })
      ).state,
    ).toBe('recovery');
    expect(state.providers).toBe(count);
    await expect(prepareWorld(reopened, root, `new-${fault}`)).rejects.toThrow(
      'native-source-update-overlapping-operation',
    );
    expect(state.providers).toBe(count);
    await expectRejectedNativeClose(reopened, 'native-source-update-overlapping-operation');
  },
  30000,
);

it('a deterministic index action lands real FTS without model selection, task, attempt or budget', async () => {
  const root = project(),
    current = await host(root),
    prepared = await prepare(current, root, 'real-fts', 'chapter-1');
  const result = await current.ports.startNativeSourceUpdate!({
    operation: prepared.operation,
    expectedPacketHash: prepared.packetHash,
  });
  expect(result.state).toBe('blocked');
  expect(result.reason).toBe('episode-1:index:partial');
  expect(state.providers).toBe(0);
  const row = getDb()
    .prepare('SELECT content_hash FROM closure_entry WHERE project_id=? AND entry_id LIKE ?')
    .get(prepared.packet.work.registryId, `${prepared.packet.work.registryId}:chapter-1#%`);
  expect(row).toBeDefined();
  const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    for (const table of ['tasks', 'closure_pi_attempts', 'closure_pi_occurrences'])
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
  } finally {
    db.close();
  }
});

it('actual corrupt YAML inspection and deterministic materialization never quarantine or rewrite the formal source', async () => {
  const root = project(),
    identity = resolveProjectWorkIdentity(root);
  if (!identity.ok) throw new Error('actual work identity unavailable');
  const file = path.join(root, 'project.yaml'),
    corrupt = Buffer.from('meta: [unterminated YAML');
  writeFileSync(file, corrupt);
  const names = readdirSync(root, { recursive: true }).map(String).sort();
  const stages = await readSourceUpdateStageState(root, identity.identity.registryId, [
    'episode-25',
  ]);
  expect(stages[0].world.status).toBe('unavailable');
  expect(stages[0].summary.status).toBe('unavailable');
  expect(stages[0].index.status).toBe('unavailable');
  await materializeChapterSummaryCore(identity.identity.registryId, root, 'episode-25', {
    resolveModel: () => null,
  });
  await waitForSummaryIndexQueue();
  expect(readFileSync(file).equals(corrupt)).toBe(true);
  expect(readdirSync(root, { recursive: true }).map(String).sort()).toEqual(names);
  expect(state.providers).toBe(0);
});

it('renderer history has a total four-MiB page bound and stable smaller pages over actual native entries', async () => {
  const root = project(),
    current = await host(root),
    prepared = await prepare(current, root, 'large-native-history');
  for (const id of ['a', 'b']) {
    const submitted = await state.conversation!.submit(
      {
        type: 'write',
        requestId: `owned-large-${id}`,
        entry: {
          kind: 'closure.owned-large-fact',
          data: { text: 'x'.repeat(2 * 1024 * 1024 + 128), id },
        },
      },
      state.context!,
    );
    await submitted.status(state.context!);
  }
  expect(() =>
    readNativeSourceUpdateDetached(
      { operation: prepared.operation },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    ),
  ).toThrow('native-source-update-history-page-byte-limit');
  const first = readNativeSourceUpdateDetached(
    { operation: prepared.operation, limit: 1 },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  const second = readNativeSourceUpdateDetached(
    { operation: prepared.operation, limit: 1, cursor: first.nextCursor },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  const third = readNativeSourceUpdateDetached(
    { operation: prepared.operation, limit: 1, cursor: second.nextCursor },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  expect(
    new Set([...first.facts, ...second.facts, ...third.facts].map((item) => item.key)).size,
  ).toBe(3);
  expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThan(4 * 1024 * 1024);
  expect(Buffer.byteLength(JSON.stringify(third))).toBeLessThan(4 * 1024 * 1024);
  expect(state.providers).toBe(0);
});
it('a prepared model packet cannot admit a caller-supplied step or revive a cancelled action', async () => {
  const root = project();
  state.model = true;
  const current = await host(root),
    prepared = await prepareWorld(current, root, 'no-claim-no-spend', ['world']);
  const step = prepared.packet.steps[0];
  await expect(
    current.ports.runNativeOperationOneShot!({
      operation: prepared.operation,
      source: 'source-update',
      invocationKey: step.invocationKey,
      attempt: 1,
      role: step.role,
      systemPrompt: 'forged',
      userContent: 'forged',
    }),
  ).rejects.toThrow('native-source-update-claim-unavailable');
  await current.ports.cancelNativeSourceUpdate!({
    operation: prepared.operation,
    expectedPacketHash: prepared.packetHash,
  });
  await expect(
    current.ports.startNativeSourceUpdate!({
      operation: prepared.operation,
      expectedPacketHash: prepared.packetHash,
    }),
  ).rejects.toThrow('native-source-update-authority-stale');
  expect(
    (await current.ports.readNativeSourceUpdate!({ operation: prepared.operation })).state,
  ).toBe('stopped');
  expect(state.providers).toBe(0);
});
