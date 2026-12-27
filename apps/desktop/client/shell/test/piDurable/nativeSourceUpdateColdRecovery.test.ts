import Database from 'better-sqlite3';
import type { ModelRef, ResolvedModel } from '@closure/shared-contracts';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import type { Conversation } from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  readNativeOperationCapture,
  captureNativeOperation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { getDb } from '@closure/storage-engine/db';
import { readSourceUpdateStageState } from '../../main/runtime/sourceUpdates/sourceUpdateProducer';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import type { WorkbenchSourceUpdatePrepareInput } from '../../../../../../packages/shared-contracts/src/contracts/workbench-source-update';
import type { createNativeAuthorActionWriter } from '../../main/runtime/piDurable/nativeAuthorActionWrite';
const state = vi.hoisted(() => ({
  home: '',
  effective: {} as Partial<ResolvedModel> & Record<string, unknown>,
  resolverShape: 'none' as 'none' | 'equivalent' | 'different' | 'stale',
  sameConfig: 'none' as 'none' | 'endpoint' | 'protocol' | 'defaults',
  legacyConfig: false,
  afterRecoveryAck: undefined as (() => Promise<void>) | undefined,
  beforeRecoverySubmit: undefined as ((conversationId: string) => Promise<void>) | undefined,
  dropTerminal: false,
  doubleTerminal: false,
  configDrift: false,
  providers: 0,
  invalidAt: 0,
  fault: 'none' as 'none' | 'rollback' | 'uncertain' | 'cancel',
  model: false,
  expectedActions: 1,
  sourceFault: 'none' as 'none' | 'drift' | 'aba' | 'usage' | 'receipt',
  conversation: undefined as Conversation | undefined,
  context: undefined as Context | undefined,
  writer: undefined as Parameters<typeof createNativeAuthorActionWriter>[0] | undefined,
}));
vi.mock('node:os', async (original) => {
  const module = await original<typeof import('node:os')>();
  const homedir = () =>
    state.home || process.env.HOME || process.env.USERPROFILE || module.homedir();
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
        modelId: state.configDrift ? 'changed' : 'bounded',
        protocol: state.sameConfig === 'protocol' ? 'anthropic' : 'openai-compatible',
        baseUrl:
          state.sameConfig === 'endpoint' ? 'http://changed.invalid' : 'http://owned.invalid',
        ...(state.sameConfig === 'defaults' ? { defaultTemperature: 0.7 } : {}),
        apiKey: 'offline',
        capability: 'text',
        ...state.effective,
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
import '../../main/ipc/toolHandlers/worldStateHandlers';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  sourceUpdateModelConfigSha256,
  captureNativeSourceUpdateAction,
} from '../../main/runtime/piDurable/sourceUpdateActions';
import {
  readNativeSourceUpdateDetached,
  findNativeSourceUpdatesDetached,
} from '../../main/runtime/piDurable/sourceUpdateRead';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const hosts: ClosureDialogueHost[] = [],
  allowed: string[] = [];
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
  state.effective = {};
  state.resolverShape = 'none';
  state.sameConfig = 'none';
  state.legacyConfig = false;
  state.afterRecoveryAck = undefined;
  state.beforeRecoverySubmit = undefined;
  state.dropTerminal = false;
  state.doubleTerminal = false;
  state.configDrift = false;
  state.invalidAt = 0;
  state.fault = 'none';
  state.model = false;
  state.expectedActions = 1;
  state.sourceFault = 'none';
  state.writer = undefined;
  state.conversation = undefined;
  state.context = undefined;
  if (failures.length) throw new AggregateError(failures, 'Unexpected owned host close failure');
});
function project(chapterIds = Array.from({ length: 2 }, (_, index) => `chapter-${index + 1}`)) {
  state.home = mkdtempSync(path.join(tmpdir(), 'source-update-native-'));
  const root = path.join(state.home, 'work');
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  allowPath(root);
  allowed.push(root);
  const doc = createEmptyProjectDocument('Native source action');
  const chapters = chapterIds.map((id, index) => ({
    id,
    title: `Chapter ${index + 1}`,
    sort_order: index,
    status: 'draft' as const,
    sections: [{ id: `section-${index + 1}`, sort_order: 0, content_file: `chapters/${id}.md` }],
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
function fixtureModel(ref: ModelRef): ResolvedModel {
  const current = resolveModel(ref);
  if (state.resolverShape === 'different') return { ...current, baseUrl: 'http://other.invalid' };
  if (state.resolverShape === 'stale') return { ...current, baseUrl: 'http://owned.invalid' };
  return {
    ...current,
    verifySsl: current.verifySsl === true,
    streamingDisabled: current.streamingDisabled === true,
    limits: current.limits ?? {},
    extraBody: current.extraBody ?? {},
    apiKey: 'TEST alternate credential',
    customHeaders: { authorization: 'TEST alternate header' },
  };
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
        ).toEqual({ count: state.expectedActions });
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
        text:
          state.providers === state.invalidAt
            ? 'not a JSON extraction'
            : JSON.stringify({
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
  const current = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    ...(state.resolverShape === 'none' ? {} : { resolveExternalModel: fixtureModel }),
  });
  hosts.push(current);
  return current;
}
async function prepareWorld(
  current: ClosureDialogueHost,
  root: string,
  actionId: string,
  stages: WorkbenchSourceUpdatePrepareInput['stages'] = ['world'],
) {
  const input: WorkbenchSourceUpdatePrepareInput = {
    projectPath: root,
    actionId,
    chapterIds: ['chapter-1', 'chapter-2'],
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
function defer() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function native(root: string) {
  return new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), { readonly: true });
}
vi.mock('@closure/pi-runtime-host/runtime/piDurable/factory', async (original) => {
  const module =
    await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/factory')>();
  return {
    ...module,
    openClosurePiDurableRuntime: async (
      options: Parameters<typeof module.openClosurePiDurableRuntime>[0],
    ) => {
      const runtime = await module.openClosurePiDurableRuntime(options);
      const conversation = runtime.harness.conversation.bind(runtime.harness);
      vi.spyOn(runtime.harness, 'conversation').mockImplementation(async (id, context) => {
        const current = await conversation(id, context);
        if (!current) return current;
        const submit = current.submit.bind(current);
        vi.spyOn(current, 'submit').mockImplementation((async (
          firstArg: unknown,
          secondArg: unknown,
        ) => {
          if (typeof firstArg !== 'object' || firstArg === null || !('type' in firstArg)) {
            return (submit as (a: unknown, b: unknown) => Promise<unknown>)(firstArg, secondArg);
          }
          const input = firstArg as import('@earendil-works/pi-durable').SubmissionDraft;
          const ctx = secondArg as import('@earendil-works/chord/context').Context;
          if (
            state.dropTerminal &&
            input.type === 'write' &&
            ['closure.source-update-result', 'closure.source-update-resume-result'].includes(
              input.entry.kind,
            )
          )
            throw new Error('TEST lost final return before native result write');
          if (
            state.doubleTerminal &&
            input.type === 'write' &&
            ['closure.source-update-result', 'closure.source-update-resume-result'].includes(
              input.entry.kind,
            )
          ) {
            const first = await submit(input, ctx);
            await first.status(ctx);
          }
          const recovery =
            input.type === 'write' &&
            (input.entry.data as { reason?: unknown } | undefined)?.reason ===
              'native-source-update-interrupted-claim-reconciled';
          if (recovery) await state.beforeRecoverySubmit?.(String(current.id));
          const submitted = await submit(input, ctx);
          if (recovery) {
            const status = submitted.status.bind(submitted);
            vi.spyOn(submitted, 'status').mockImplementation(async (context) => {
              const value = await status(context),
                callback = state.afterRecoveryAck;
              state.afterRecoveryAck = undefined;
              await callback?.();
              return value;
            });
          }
          return submitted;
        }) as typeof current.submit);
        return current;
      });
      return runtime;
    },
  };
});
async function interrupted(
  actionId: string,
  fault: 'none' | 'usage' | 'receipt' = 'none',
  resume = false,
) {
  const root = project();
  state.model = true;
  state.sourceFault = fault;
  const current = await host(root),
    prepared = await prepareWorld(current, root, actionId);
  const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
  if (resume) {
    state.invalidAt = 1;
    await current.ports.startNativeSourceUpdate!(action);
    state.invalidAt = 0;
  }
  const oneShot = current.ports.runNativeOperationOneShot!;
  const missing = prepared.packet.steps.find((step) => step.chapterId === 'chapter-2')!;
  const execute = vi
    .spyOn(current.ports, 'runNativeOperationOneShot')
    .mockImplementation((input) => {
      if (input.invocationKey === missing.invocationKey)
        throw new Error('TEST interrupted before missing native admission');
      return oneShot(input);
    });
  state.dropTerminal = true;
  await expect(
    current.ports.startNativeSourceUpdate!({
      ...action,
      ...(resume ? { resumeActionId: 'interrupted-resume' } : {}),
    }),
  ).rejects.toThrow('TEST lost final return');
  execute.mockRestore();
  state.dropTerminal = false;
  state.sourceFault = 'none';
  return { root, current, prepared, action };
}
const IMMUTABLE_FACT_TABLES = [
  'tasks',
  'closure_pi_attempts',
  'closure_pi_occurrences',
  'closure_pi_authority',
  'closure_pi_bindings',
] as const;
function expectFactTablesEqual(
  after: Record<string, unknown>,
  before: Record<string, unknown>,
  tables: readonly string[] = IMMUTABLE_FACT_TABLES,
) {
  for (const table of tables) expect(after[table]).toEqual(before[table]);
}
function facts(root: string) {
  const db = native(root);
  try {
    return Object.fromEntries(
      [
        'entries',
        'submissions',
        'tasks',
        'closure_pi_attempts',
        'closure_pi_occurrences',
        'closure_pi_authority',
        'closure_pi_bindings',
      ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
    );
  } finally {
    db.close();
  }
}
async function reopen(current: ClosureDialogueHost, root: string) {
  await current.close();
  hosts.splice(hosts.indexOf(current), 1);
  return host(root);
}
async function expectRejectedNativeClose(current: ClosureDialogueHost, cause?: string) {
  let failure: unknown;
  try {
    await current.close();
  } catch (error) {
    failure = error;
  } finally {
    hosts.splice(hosts.indexOf(current), 1);
  }
  const messages = (error: unknown): string[] =>
    error instanceof AggregateError
      ? [error.message, ...error.errors.flatMap(messages)]
      : error instanceof Error
        ? [error.message]
        : [String(error)];
  expect(failure).toBeInstanceOf(AggregateError);
  expect(messages(failure)).toContain('native-runtime-close-failed');
  if (cause) expect(messages(failure)).toContain(cause);
  // The real SDK joins its failed save and physically closes Storage before
  // rejecting close. Preserve that outcome instead of masking it in teardown.
}

it('reconcile closes the exact cold claim and explicit resume runs only missing work', async () => {
  const { root, current, prepared, action } = await interrupted('cold-exact');
  expect(state.providers).toBe(5);
  const before = facts(root),
    generations = getDb()
      .prepare('SELECT * FROM closure_world_generation ORDER BY episode_id')
      .all();
  expect(generations).toHaveLength(1);
  expect(
    (await current.ports.readNativeSourceUpdate!({ operation: prepared.operation })).lastResult,
  ).toBeUndefined();
  await expect(
    current.ports.startNativeSourceUpdate!({ ...action, resumeActionId: 'too-early' }),
  ).rejects.toThrow('native-source-update-resume-unclosed-original');
  const cold = await reopen(current, root);
  const result = await cold.ports.reconcileNativeSourceUpdate!(action);
  expect(result.state).toBe('recovery');
  expect(result.lastResult).toMatchObject({ kind: 'initial', state: 'recovery', stages: [] });
  expect(state.providers).toBe(5);
  const after = facts(root);
  expectFactTablesEqual(after, before);
  const db = native(root);
  try {
    const readKind = (kind: string) =>
      JSON.parse(
        (
          db
            .prepare("SELECT record FROM entries WHERE json_extract(record,'$.kind')=?")
            .get(kind) as {
            record: string;
          }
        ).record,
      );
    const claim = readKind('closure.source-update-claim');
    const terminal = readKind('closure.source-update-result');
    expect(terminal.data).toMatchObject({
      version: 1,
      operation: prepared.operation,
      packetHash: prepared.packetHash,
      nonce: claim.data.nonce,
      state: 'recovery',
      results: null,
    });
    expect(claim.data.inputEntryId).toBe(prepared.inputEntryId);
  } finally {
    db.close();
  }
  expect(await cold.ports.reconcileNativeSourceUpdate!(action)).toEqual(result);
  expect(facts(root)).toEqual(after);
  const acknowledged = await cold.ports.startNativeSourceUpdate!(action);
  expect(acknowledged.lastResult).toEqual(result.lastResult);
  expect(acknowledged.state).toBe('recovery');
  expect(facts(root)).toEqual(after);
  const again = await reopen(cold, root);
  expect(
    (await again.ports.readNativeSourceUpdate!({ operation: prepared.operation })).lastResult,
  ).toEqual(result.lastResult);
  const complete = await again.ports.startNativeSourceUpdate!({
    ...action,
    resumeActionId: 'explicit-missing-work',
  });
  expect(complete.state, complete.reason).toBe('completed');
  expect(state.providers).toBe(10);
  expect(
    (
      await readSourceUpdateStageState(root, prepared.packet.work.registryId, [
        'episode-1',
        'episode-2',
      ])
    ).map((row) => row.world.status),
  ).toEqual(['current', 'current']);
  const final = facts(root);
  expect((final.closure_pi_attempts as unknown[]).slice(0, 5)).toEqual(before.closure_pi_attempts);
  expect(
    getDb().prepare('SELECT * FROM closure_world_generation WHERE episode_id=?').all('episode-1'),
  ).toEqual(generations);
  await again.ports.reconcileNativeSourceUpdate!(action);
  expect(facts(root)).toEqual(final);
  expect(state.providers).toBe(10);
});

it('reconcile refuses the live local executor without stealing its claim', async () => {
  const root = project();
  state.model = true;
  const current = await host(root),
    prepared = await prepareWorld(current, root, 'live-owner');
  const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
  const oneShot = current.ports.runNativeOperationOneShot!;
  const { promise: inside, resolve: entered } = defer();
  const { promise: hold, resolve: release } = defer();
  const spy = vi
    .spyOn(current.ports, 'runNativeOperationOneShot')
    .mockImplementation(async (input) => {
      entered();
      await hold;
      return oneShot(input);
    });
  const running = current.ports.startNativeSourceUpdate!(action);
  await inside;
  const before = facts(root);
  try {
    await expect(current.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
      'native-source-update-reconcile-in-progress',
    );
    expect(facts(root)).toEqual(before);
  } finally {
    release();
  }
  expect((await running).state).toBe('completed');
  spy.mockRestore();
  expect(state.providers).toBe(10);
});

it('unknown paid usage survives cold reconcile without a terminal or another attempt', async () => {
  const { root, current, action } = await interrupted('unknown-usage', 'usage');
  const count = state.providers;
  const cold = await reopen(current, root),
    before = facts(root);
  await expect(cold.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
    'native-source-update-resume-usage-unknown',
  );
  expect(facts(root)).toEqual(before);
  expect(state.providers).toBe(count);
});

it('a landed publication with unknown confirmation is preserved and never promoted', async () => {
  const { root, current, action } = await interrupted('unknown-publication', 'receipt');
  const landed = getDb().prepare('SELECT * FROM closure_world_generation').all();
  expect(landed).toHaveLength(1);
  const count = state.providers,
    cold = await reopen(current, root),
    before = facts(root);
  await expect(cold.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
    'native-source-update-resume-effect-unknown',
  );
  expect(facts(root)).toEqual(before);
  expect(getDb().prepare('SELECT * FROM closure_world_generation').all()).toEqual(landed);
  expect(state.providers).toBe(count);
});

it('wrong packet and original claim locator refuse before native result writes', async () => {
  const { root, current, action } = await interrupted('wrong-claim'),
    before = facts(root);
  await expect(
    current.ports.reconcileNativeSourceUpdate!({ ...action, expectedPacketHash: '0'.repeat(64) }),
  ).rejects.toThrow('native-source-update-packet-conflict');
  await expect(
    current.ports.reconcileNativeSourceUpdate!({
      ...action,
      operation: {
        ...action.operation,
        originalRequestId: action.operation.originalRequestId + ':foreign',
      },
    }),
  ).rejects.toThrow('native-source-update-original-unavailable');
  expect(facts(root)).toEqual(before);
  expect(state.providers).toBe(5);
  state.writer!.services.latchAdmission('TEST existing owner latched');
  await expect(current.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
    'native-source-update-reconcile-owner-unavailable',
  );
  expect(facts(root)).toEqual(before);
});

it('BUG-P0-07: source drift retires stale recovery action to stopped while preserving all historical data and unblocking fresh update', async () => {
  const { root, current, action } = await interrupted('source-drift'),
    before = facts(root),
    landed = getDb().prepare('SELECT * FROM closure_world_generation').all();
  writeFileSync(path.join(root, 'chapters/chapter-1.md'), 'Saved prose chapter-1 revised.');
  const retired = await current.ports.reconcileNativeSourceUpdate!(action);
  expect(retired.state).toBe('stopped');
  expect(retired.lastResult).toMatchObject({ kind: 'initial', state: 'stopped', stages: [] });
  expect(await current.ports.reconcileNativeSourceUpdate!(action)).toEqual(retired);
  const after = facts(root);
  expectFactTablesEqual(after, before, [
    'tasks',
    'closure_pi_attempts',
    'closure_pi_occurrences',
    'closure_pi_bindings',
  ]);
  expect(getDb().prepare('SELECT * FROM closure_world_generation').all()).toEqual(landed);
  expect(state.providers).toBe(5);
  state.expectedActions = 2;
  const fresh = await prepareWorld(current, root, 'fresh-after-drift');
  const freshResult = await current.ports.startNativeSourceUpdate!({
    operation: fresh.operation,
    expectedPacketHash: fresh.packetHash,
  });
  expect(freshResult.state, freshResult.reason).toBe('completed');
  // Foreign work ID still fails closed
  const file = path.join(root, 'project.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/id: [^\r\n]+/, 'id: foreign-work'));
  await expect(current.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
    'native-source-update-history-work-mismatch',
  );
});

it('BUG-P0-07 settled-recovery: model drift preserves authority, while source drift retires to stopped and unblocks fresh update', async () => {
  const { root, current, action } = await interrupted('settled-recovery-cycle');
  const settled = await current.ports.reconcileNativeSourceUpdate!(action);
  expect(settled.state).toBe('recovery');
  state.configDrift = true;
  expect(await current.ports.reconcileNativeSourceUpdate!(action)).toEqual(settled);
  state.configDrift = false;
  writeFileSync(path.join(root, 'chapters/chapter-1.md'), 'Saved prose chapter-1 after settle.');
  expect((await current.ports.reconcileNativeSourceUpdate!(action)).state).toBe('stopped');
  state.expectedActions = 2;
  const fresh = await prepareWorld(current, root, 'fresh-after-settled-drift');
  const done = await current.ports.startNativeSourceUpdate!({
    operation: fresh.operation,
    expectedPacketHash: fresh.packetHash,
  });
  expect(done.state, done.reason).toBe('completed');
});

it('current model selection drift refuses without recapturing execution authority', async () => {
  const { root, current, action } = await interrupted('config-drift'),
    before = facts(root);
  state.configDrift = true;
  await expect(current.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
    'native-source-update-reconcile-config-changed',
  );
  expect(facts(root)).toEqual(before);
  expect(state.providers).toBe(5);
});

it('the actual native commit callback rechecks source after the result was staged', async () => {
  const { root, current, action } = await interrupted('commit-source-race'),
    before = facts(root);
  let changed = false;
  state.writer!.adapter.appendBeforeCommitHook((tx) => {
    if (
      changed ||
      !tx.getSync(
        "SELECT 1 FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-result'",
      )
    )
      return;
    changed = true;
    writeFileSync(path.join(root, 'chapters/chapter-1.md'), 'Changed at the actual result commit.');
  });
  await expect(current.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow();
  expect(changed).toBe(true);
  const after = facts(root);
  expect(after.entries).toEqual(before.entries);
  expect(after.closure_pi_attempts).toEqual(before.closure_pi_attempts);
  expect(after.closure_pi_occurrences).toEqual(before.closure_pi_occurrences);
  expect(state.providers).toBe(5);
  await expectRejectedNativeClose(current);
});

it('the actual native commit callback rechecks current model configuration', async () => {
  const { root, current, action } = await interrupted('commit-config-race'),
    before = facts(root);
  let changed = false;
  state.writer!.adapter.appendBeforeCommitHook((tx) => {
    if (
      changed ||
      !tx.getSync(
        "SELECT 1 FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-result'",
      )
    )
      return;
    changed = true;
    state.configDrift = true;
  });
  await expect(current.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow();
  expect(changed).toBe(true);
  const after = facts(root);
  expect(after.entries).toEqual(before.entries);
  expect(after.closure_pi_attempts).toEqual(before.closure_pi_attempts);
  expect(after.closure_pi_occurrences).toEqual(before.closure_pi_occurrences);
  expect(state.providers).toBe(5);
  await expectRejectedNativeClose(current);
});

it('duplicate and reentrant reconcile acknowledge one exact native result under a commit race', async () => {
  const { root, current, action } = await interrupted('duplicate-race');
  state.doubleTerminal = true;
  let reentered: Promise<unknown> | undefined;
  state.writer!.adapter.appendBeforeCommitHook((tx) => {
    if (
      !reentered &&
      tx.getSync(
        "SELECT 1 FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-result'",
      )
    )
      reentered = current.ports.reconcileNativeSourceUpdate!(action);
  });
  const [one, two] = await Promise.all([
    current.ports.reconcileNativeSourceUpdate!(action),
    current.ports.reconcileNativeSourceUpdate!(action),
  ]);
  expect(one.lastResult).toEqual(two.lastResult);
  expect((await reentered) as unknown).toEqual(one);
  const before = facts(root);
  await current.ports.reconcileNativeSourceUpdate!(action);
  expect(facts(root)).toEqual(before);
  expect(state.providers).toBe(5);
  const db = native(root);
  try {
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-result'",
        )
        .get(),
    ).toEqual({ count: 1 });
  } finally {
    db.close();
  }
});

it('an interrupted resume keeps its original nonce and prior terminal while missing work stays explicit', async () => {
  const { root, current, prepared, action } = await interrupted('interrupted-resume', 'none', true);
  expect(state.providers).toBe(6);
  const before = facts(root),
    prior = await current.ports.readNativeSourceUpdate!({ operation: prepared.operation });
  expect(prior.latestResume).toEqual({ actionId: 'interrupted-resume', state: 'unfinished' });
  const cold = await reopen(current, root),
    recovered = await cold.ports.reconcileNativeSourceUpdate!(action);
  expect(recovered.latestResume).toEqual({ actionId: 'interrupted-resume', state: 'recovery' });
  expect(recovered.lastResult).toMatchObject({
    kind: 'resume',
    actionId: 'interrupted-resume',
    state: 'recovery',
    stages: [],
  });
  const db = native(root);
  try {
    const claim = JSON.parse(
      (
        db
          .prepare(
            "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-resume'",
          )
          .get() as { record: string }
      ).record,
    );
    const terminal = JSON.parse(
      (
        db
          .prepare(
            "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-resume-result'",
          )
          .get() as { record: string }
      ).record,
    );
    expect(terminal.data.nonce).toBe(claim.data.nonce);
    expect(terminal.data.results).toBeNull();
    expect(String(claim.data.previousResultEntryId)).toBe(prior.lastResult!.entryId);
  } finally {
    db.close();
  }
  expect(state.providers).toBe(6);
  const after = facts(root);
  expectFactTablesEqual(after, before);
  expect(
    (
      await cold.ports.startNativeSourceUpdate!({
        ...action,
        resumeActionId: 'explicit-after-recovered-resume',
      })
    ).state,
  ).toBe('completed');
  expect(state.providers).toBe(11);
});

vi.mock('../../main/runtime/piDurable/sourceUpdateActions', async (original) => {
  const module =
    await original<typeof import('../../main/runtime/piDurable/sourceUpdateActions')>();
  return {
    ...module,
    consumeNativeSourceUpdateCapture: (
      input: Parameters<typeof module.consumeNativeSourceUpdateCapture>[0],
    ) => {
      const artifact = module.consumeNativeSourceUpdateCapture(input);
      if (state.legacyConfig) delete (artifact as { modelConfigSha256?: string }).modelConfigSha256;
      return artifact;
    },
  };
});
async function prepareIndex(
  current: ClosureDialogueHost,
  root: string,
  actionId: string,
  chapterId = 'chapter-1',
) {
  const input: WorkbenchSourceUpdatePrepareInput = {
    projectPath: root,
    actionId,
    chapterIds: [chapterId],
    stages: ['index'],
  };
  await captureNativeSourceUpdateAction(input, () => {
    throw new Error('deterministic intake must not capture a model');
  });
  return current.ports.prepareNativeSourceUpdate!(input);
}
async function loseIndexResult(
  current: ClosureDialogueHost,
  action: {
    operation: Parameters<
      NonNullable<ClosureDialogueHost['ports']['reconcileNativeSourceUpdate']>
    >[0]['operation'];
    expectedPacketHash: string;
  },
  resumeActionId?: string,
) {
  state.dropTerminal = true;
  try {
    await expect(
      current.ports.startNativeSourceUpdate!({
        ...action,
        ...(resumeActionId === undefined ? {} : { resumeActionId }),
      }),
    ).rejects.toThrow('TEST lost final return');
  } finally {
    state.dropTerminal = false;
  }
}

it('D4 deterministic lost return recovers without a model snapshot and resumes explicitly', async () => {
  const root = project(),
    current = await host(root),
    prepared = await prepareIndex(current, root, 'd4-deterministic');
  const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
  await loseIndexResult(current, action);
  const before = facts(root),
    cold = await reopen(current, root);
  const recovered = await cold.ports.reconcileNativeSourceUpdate!(action);
  expect(recovered.lastResult).toMatchObject({ kind: 'initial', state: 'recovery', stages: [] });
  expect(state.providers).toBe(0);
  const after = facts(root);
  expectFactTablesEqual(after, before);
  const resumed = await cold.ports.startNativeSourceUpdate!({
    ...action,
    resumeActionId: 'explicit-index-gap',
  });
  expect(resumed.latestResume).toEqual({ actionId: 'explicit-index-gap', state: 'blocked' });
  expect(resumed.reason).toContain('index:partial');
  expect(state.providers).toBe(0);
});

async function expectSameConfigDriftRefused(kind: 'endpoint' | 'protocol' | 'defaults') {
  const { root, current, action } = await interrupted(`d4-${kind}`),
    before = facts(root);
  state.sameConfig = kind;
  await expect(current.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
    'native-source-update-reconcile-config-changed',
  );
  expect(facts(root)).toEqual(before);
  expect(state.providers).toBe(5);
}

it('D4 same ID endpoint drift before reconciliation is refused against original intake', () =>
  expectSameConfigDriftRefused('endpoint'));
it('D4 same ID protocol drift before reconciliation preserves exact original facts', () =>
  expectSameConfigDriftRefused('protocol'));
it('D4 same ID default drift before reconciliation preserves exact original facts', () =>
  expectSameConfigDriftRefused('defaults'));

it('D4 configuration fingerprint is bounded intake evidence without raw endpoint or credentials', async () => {
  const root = project();
  state.model = true;
  const current = await host(root),
    input: WorkbenchSourceUpdatePrepareInput = {
      projectPath: root,
      actionId: 'd4-intake-config',
      chapterIds: ['chapter-1'],
      stages: ['world'],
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
  state.sameConfig = 'defaults';
  await expect(current.ports.prepareNativeSourceUpdate!(input)).rejects.toThrow(
    'native-source-update-model-config-changed',
  );
  expect(state.providers).toBe(0);
  expect(existsSync(path.join(root, '.closure/runtime/pi-durable.sqlite'))).toBe(false);
  state.sameConfig = 'none';
  const prepared = await prepareWorld(current, root, 'd4-proof-shape');
  const db = native(root);
  try {
    const entry = JSON.parse(
      (
        db.prepare('SELECT record FROM entries WHERE id=?').get(Number(prepared.inputEntryId)) as {
          record: string;
        }
      ).record,
    );
    expect(entry.data.modelConfigSha256).toMatch(/^[a-f0-9]{64}$/);
    const raw = JSON.stringify(entry.data);
    expect(raw.includes('offline')).toBe(false);
    expect(raw.includes('http://owned.invalid')).toBe(false);
  } finally {
    db.close();
  }
});

it('D4 historical model artifacts without configuration proof refuse rather than invent a baseline', async () => {
  state.legacyConfig = true;
  const { root, current, action } = await interrupted('d4-legacy-model'),
    before = facts(root);
  const db = native(root);
  try {
    const row = db
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-action'",
      )
      .get() as { record: string };
    expect(JSON.parse(row.record).data.modelConfigSha256).toBeUndefined();
  } finally {
    db.close();
  }
  await expect(current.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
    'native-source-update-reconcile-config-proof-unavailable',
  );
  expect(facts(root)).toEqual(before);
  expect(state.providers).toBe(5);
});

it('D4 a real following resume can commit while the prior recovery acknowledgement is returning', async () => {
  const root = project(),
    current = await host(root),
    prepared = await prepareIndex(current, root, 'd4-following');
  const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
  await loseIndexResult(current, action);
  let following:
    | Awaited<ReturnType<NonNullable<typeof current.ports.startNativeSourceUpdate>>>
    | undefined;
  state.afterRecoveryAck = async () => {
    following = await current.ports.startNativeSourceUpdate!({
      ...action,
      resumeActionId: 'following-native-resume',
    });
  };
  const observed = await current.ports.reconcileNativeSourceUpdate!(action);
  expect(following?.latestResume).toEqual({
    actionId: 'following-native-resume',
    state: 'blocked',
  });
  expect(observed.lastResult).toEqual(following?.lastResult);
  expect(state.providers).toBe(0);
  const db = native(root);
  try {
    expect(
      db.prepare('SELECT latched FROM closure_pi_admission_latch WHERE singleton=1').get(),
    ).toEqual({ latched: 0 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-result'",
        )
        .get(),
    ).toEqual({ n: 1 });
  } finally {
    db.close();
  }
});

it('D4 identical resume action IDs in two native conversations have isolated recovery intents', async () => {
  const root = project(),
    current = await host(root),
    one = await prepareIndex(current, root, 'd4-port-one', 'chapter-1'),
    two = await prepareIndex(current, root, 'd4-port-two', 'chapter-2');
  const a = { operation: one.operation, expectedPacketHash: one.packetHash },
    b = { operation: two.operation, expectedPacketHash: two.packetHash };
  for (const action of [a, b]) {
    await loseIndexResult(current, action);
    await current.ports.reconcileNativeSourceUpdate!(action);
    await loseIndexResult(current, action, 'same-resume-action');
  }
  const { promise: inside, resolve: entered } = defer();
  const { promise: hold, resolve: release } = defer();
  let held = false;
  state.beforeRecoverySubmit = async () => {
    if (held) return;
    held = true;
    entered();
    await hold;
  };
  const first = current.ports.reconcileNativeSourceUpdate!(a);
  await inside;
  const second = current.ports.reconcileNativeSourceUpdate!(b);
  const results = await Promise.allSettled([first, second.finally(release)]);
  expect(results.map((row) => row.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(state.providers).toBe(0);
  const db = native(root);
  try {
    for (const conversationId of [one.conversationId, two.conversationId])
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.source-update-resume-result'",
          )
          .get(Number(conversationId)),
      ).toEqual({ n: 1 });
  } finally {
    db.close();
  }
});

async function recoveryWriteFault(mode: 'rollback' | 'uncertain') {
  const { root, current, action } = await interrupted('d4-terminal-' + mode),
    before = facts(root),
    landed = getDb().prepare('SELECT * FROM closure_world_generation').all();
  expect(landed).toHaveLength(1);
  expect(before.closure_pi_occurrences).toMatchObject([{ status: 'confirmed' }]);
  expect(
    (before.closure_pi_attempts as { outcome_json: string }[]).reduce(
      (sum, row) => sum + JSON.parse(row.outcome_json).runBudget.settledTokens,
      0,
    ),
  ).toBe(15);
  const adapter = state.writer!.adapter;
  let armed = false;
  const cause = 'D4 recovery ' + mode;
  adapter.appendBeforeCommitHook((tx) => {
    if (
      armed ||
      !tx.getSync(
        "SELECT 1 FROM entries WHERE json_extract(record,'$.data.reason')='native-source-update-interrupted-claim-reconciled'",
      )
    )
      return;
    armed = true;
    const fail = () => {
      adapter.setCommitPhaseFaultInjector(undefined);
      adapter.setCommitFaultInjector(undefined);
      return new Error(cause);
    };
    if (mode === 'rollback') adapter.setCommitPhaseFaultInjector(fail);
    else adapter.setCommitFaultInjector(fail);
  });
  await expect(current.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(cause);
  expect(armed).toBe(true);
  const after = facts(root);
  expectFactTablesEqual(after, before);
  if (mode === 'rollback') {
    expect(after.entries).toEqual(before.entries);
    expect(after.submissions).toEqual(before.submissions);
  } else {
    expect((after.entries as unknown[]).length).toBe((before.entries as unknown[]).length + 1);
    expect((after.submissions as unknown[]).length).toBe(
      (before.submissions as unknown[]).length + 1,
    );
  }
  expect(getDb().prepare('SELECT * FROM closure_world_generation').all()).toEqual(landed);
  await expectRejectedNativeClose(current, cause);
  const cold = await host(root);
  if (mode === 'rollback') {
    await expect(cold.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
      'native-source-update-reconcile-owner-unavailable',
    );
    await expect(cold.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
      'native-source-update-reconcile-owner-unavailable',
    );
  } else {
    const known = await cold.ports.reconcileNativeSourceUpdate!(action);
    expect(known.lastResult).toMatchObject({ state: 'recovery', stages: [] });
    expect(await cold.ports.reconcileNativeSourceUpdate!(action)).toEqual(known);
  }
  expect(facts(root)).toEqual(after);
  expect(state.providers).toBe(5);
  const db = native(root);
  try {
    expect(
      db.prepare('SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1').get(),
    ).toEqual({ latched: 1, reason: 'critical-save-failed(commit): ' + cause });
  } finally {
    db.close();
  }
}
it('D4 recovery terminal rollback preserves settled effects and refuses replay under its real latch', async () => {
  await recoveryWriteFault('rollback');
});
it('D4 recovery terminal uncertain commit is acknowledged once without duplicating settled effects', async () => {
  await recoveryWriteFault('uncertain');
});

function configCapture(root: string) {
  return readNativeOperationCapture(
    captureNativeOperation(
      {
        projectPath: root,
        runPlan: { planId: 'cr51-projection' },
        roles: {
          alpha: { slot: 'extraction', permissionMode: 'readonly' },
          beta: { slot: 'extraction', permissionMode: 'readonly' },
        },
      },
      () => ({ ceilingTokens: 1000000 }),
    ),
    root,
  );
}

it('CR51 canonical projection ignores role insertion order empty defaults credentials and unknown metadata', () => {
  const root = project();
  state.model = true;
  const capture = configCapture(root),
    before = sourceUpdateModelConfigSha256(capture);
  const reordered = {
    ...capture,
    roles: Object.fromEntries(Object.entries(capture.roles).reverse()),
  };
  expect(sourceUpdateModelConfigSha256(reordered)).toBe(before);
  state.effective = {
    apiKey: 'TEST rotated credential',
    customHeaders: { authorization: 'TEST rotated header' },
    verifySsl: false,
    streamingDisabled: false,
    limits: {},
    extraBody: {},
    futureCredential: 'TEST excluded future field',
    displayMetadata: { label: 'irrelevant' },
  };
  expect(sourceUpdateModelConfigSha256(reordered)).toBe(before);
  expect(sourceUpdateModelConfigSha256(reordered, fixtureModel)).toBe(before);
  expect(state.providers).toBe(0);
});

it('CR51 explicit supported endpoint protocol model and default controls remain bound', () => {
  const root = project();
  state.model = true;
  const capture = configCapture(root),
    before = sourceUpdateModelConfigSha256(capture);
  const controls: Partial<ResolvedModel>[] = [
    { baseUrl: 'http://other.invalid' },
    { protocol: 'anthropic-compatible' },
    { defaultTemperature: 0.7 },
    { defaultTopP: 0.8 },
    { defaultFrequencyPenalty: 0.2 },
    { defaultPresencePenalty: 0.3 },
    { limits: { contextWindow: 2000 } },
    { limits: { maxOutputTokens: 1000 } },
    { thinkingKind: 'claude-budget' },
    { vision: false },
    { timeoutSeconds: 25 },
    { verifySsl: true },
    { streamingDisabled: true },
    { extraBody: { deployment: 'other' } },
    { clientUserAgent: 'TEST other identity' },
  ];
  for (const control of controls) {
    state.effective = control;
    expect(sourceUpdateModelConfigSha256(capture)).not.toBe(before);
  }
  state.effective = {};
  expect(() =>
    sourceUpdateModelConfigSha256(capture, (ref) => ({
      ...resolveModel(ref),
      baseUrl: 'http://other.invalid',
    })),
  ).toThrow('native-source-update-model-config-changed');
  expect(() =>
    sourceUpdateModelConfigSha256(capture, (ref) => ({
      ...resolveModel(ref),
      modelId: 'different',
    })),
  ).toThrow('native-source-update-model-config-changed');
  // Security polarity: verifySsl undefined -> true (and true -> undefined) MUST be intercepted as config drift.
  expect(() =>
    sourceUpdateModelConfigSha256(capture, (ref) => ({ ...resolveModel(ref), verifySsl: true })),
  ).toThrow('native-source-update-model-config-changed');
  state.effective = { verifySsl: true };
  const strictSslHash = sourceUpdateModelConfigSha256(capture);
  expect(strictSslHash).not.toBe(before);
  expect(() =>
    sourceUpdateModelConfigSha256(capture, (ref) => ({
      ...resolveModel(ref),
      verifySsl: undefined,
    })),
  ).toThrow('native-source-update-model-config-changed');
  state.effective = {};
  const cli = {
    protocol: 'codex-cli' as const,
    baseUrl: '',
    apiKey: '',
    cliExecutable: 'TEST configured CLI',
    cliConfigRef: 'TEST configured pool',
    configuredMaxOutputTokens: 1000,
  };
  state.effective = cli;
  const cliBefore = sourceUpdateModelConfigSha256(capture);
  for (const control of [
    { cliExecutable: 'TEST other CLI' },
    { cliConfigRef: 'TEST other pool' },
    { configuredMaxOutputTokens: 2000 },
  ]) {
    state.effective = { ...cli, ...control };
    expect(sourceUpdateModelConfigSha256(capture)).not.toBe(cliBefore);
  }
  expect(state.providers).toBe(0);
});

it('CR51 equivalent custom resolver supports intake validation cold recovery and missing work resume', async () => {
  state.resolverShape = 'equivalent';
  const { root, current, action } = await interrupted('cr51-equivalent');
  expect(state.providers).toBe(5);
  state.effective = {
    apiKey: 'TEST credential rotation',
    customHeaders: { authorization: 'TEST header rotation' },
    futureCredential: 'TEST unrelated metadata',
  };
  const before = facts(root),
    cold = await reopen(current, root),
    recovered = await cold.ports.reconcileNativeSourceUpdate!(action);
  expect(recovered.lastResult).toMatchObject({ state: 'recovery', stages: [] });
  expect(state.providers).toBe(5);
  const after = facts(root);
  expectFactTablesEqual(after, before);
  expect(
    (
      await cold.ports.startNativeSourceUpdate!({
        ...action,
        resumeActionId: 'cr51-explicit-missing',
      })
    ).state,
  ).toBe('completed');
  expect(state.providers).toBe(10);
  const settled = facts(root);
  expect(settled.closure_pi_attempts.slice(0, before.closure_pi_attempts.length)).toEqual(
    before.closure_pi_attempts,
  );
});

it('CR51 different injected route refuses before original native authority or model calls', async () => {
  const root = project();
  state.model = true;
  state.resolverShape = 'different';
  const current = await host(root);
  await expect(prepareWorld(current, root, 'cr51-different')).rejects.toThrow(
    'native-source-update-model-config-changed',
  );
  expect(state.providers).toBe(0);
  expect(existsSync(path.join(root, '.closure/runtime/pi-durable.sqlite'))).toBe(false);
});

it('CR51 stale injected resolver cannot mask configured same ID endpoint drift during recovery', async () => {
  state.resolverShape = 'stale';
  const { root, current, action } = await interrupted('cr51-stale');
  const before = facts(root);
  state.sameConfig = 'endpoint';
  await expect(current.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
    'native-source-update-reconcile-config-changed',
  );
  expect(facts(root)).toEqual(before);
  expect(state.providers).toBe(5);
});
