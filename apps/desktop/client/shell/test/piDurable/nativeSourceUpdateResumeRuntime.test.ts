import { setPromptsBaseDir } from '@closure/desktop-agent';
import { promiseRegistrySchema } from '@closure/shared-contracts';
import type { PiNativeSourceUpdatePublicationInput } from '../../main/runtime/piDurable/dialogueHost';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import {
  latestWorldGeneration,
  recordWorldGenerationAttempt,
} from '../../main/db/worldStateRepository';
import Database from 'better-sqlite3';
import type { Conversation } from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  captureNativeAuthorOperation,
  captureNativeOperation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { getDb } from '@closure/storage-engine/db';
import {
  readSourceUpdateStageState,
  planSourceUpdateGaps,
} from '../../main/runtime/sourceUpdates/sourceUpdateProducer';
import { createEmptyProjectDocument, saveProject, loadProject } from '../../main/sync';
import type { WorkbenchSourceUpdatePrepareInput } from '../../../../../../packages/shared-contracts/src/contracts/workbench-source-update';
import type { createNativeAuthorActionWriter } from '../../main/runtime/piDurable/nativeAuthorActionWrite';
const state = vi.hoisted(() => ({
  readerTool: 'query_promise',
  readerProjection: 'actual-progress',
  expectedActions: 1,
  annotations: 'absent' as 'absent' | 'empty' | 'one',
  reader: undefined as number | undefined,
  home: '',
  providers: 0,
  invalidAt: 3,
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
import * as dialogueHostModule from '../../main/runtime/piDurable/dialogueHost';
import { nativeDialoguePorts } from '../../main/runtime/piDurable/dialogueHostRegistry';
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
  state.readerTool = 'query_promise';
  state.readerProjection = 'actual-progress';
  state.expectedActions = 1;
  state.reader = undefined;
  state.annotations = 'absent';
  state.providers = 0;
  state.invalidAt = 3;
  state.fault = 'none';
  state.model = false;
  state.sourceFault = 'none';
  state.writer = undefined;
  state.conversation = undefined;
  state.context = undefined;
  if (failures.length) throw new AggregateError(failures, 'Unexpected owned host close failure');
});
function project(chapterIds = Array.from({ length: 25 }, (_, index) => `chapter-${index + 1}`)) {
  state.home = mkdtempSync(path.join(tmpdir(), 'pub-'));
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
async function host(root: string) {
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      if (state.reader !== undefined) {
        const round = ++state.reader;
        return {
          model: 'bounded',
          text: 'Actual native query B',
          finishReason: round < 3 ? ('tool_use' as const) : ('stop' as const),
          usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
          ...(round < 3
            ? {
                toolCalls: [
                  {
                    id: `query-B-${round}`,
                    name: round === 1 ? 'ask_author' : state.readerTool,
                    arguments: JSON.stringify(
                      round === 1
                        ? {
                            question: 'Select source scope',
                            readContextChoices: [
                              {
                                episodeId: 'episode-2',
                                selection: {
                                  version: 1,
                                  hBoundary: 'target-chapter',
                                  pov: 'reader',
                                  storyTime: 4,
                                },
                              },
                            ],
                          }
                        : state.readerTool === 'query_promise'
                          ? { projection: state.readerProjection }
                          : { query: 'Saved exact state' },
                    ),
                  },
                ],
              }
            : {}),
        };
      }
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
                ...(state.providers === 1 && state.annotations !== 'absent'
                  ? {
                      sourceAnnotations:
                        state.annotations === 'empty'
                          ? []
                          : [
                              {
                                id: 'source-one',
                                source: {
                                  quote: 'Saved prose chapter-1.',
                                  bodyStart: 0,
                                  bodyEnd: 22,
                                },
                                promise: {
                                  occurrenceId: 'occurrence-one',
                                  promiseId: 'promise-one',
                                  kind: 'payoff',
                                  semanticClaim: { conclusion: 'fulfills', basisRefs: [] },
                                },
                              },
                            ],
                    }
                  : {}),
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
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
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
function native(root: string) {
  return new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), { readonly: true });
}
function sourceUpdateBusinessFacts(root: string) {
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
it('actual explicit resume preserves two raw answers, retries only known failed axis and continues the original finite family', async () => {
  const root = project();
  state.model = true;
  const current = await host(root),
    prepared = await prepareWorld(current, root, 'actual-known-partial');
  expect(prepared.lastResult).toBeUndefined();
  const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
  const failed = await current.ports.startNativeSourceUpdate!(action);
  expect(failed.state, failed.reason).toBe('recovery');
  expect(failed.latestResume).toBeUndefined();
  expect(state.providers).toBe(3);
  expect(failed.lastResult).toMatchObject({
    kind: 'initial',
    actionId: prepared.packet.actionId,
    state: 'recovery',
    stages: [{ chapterId: 'chapter-1', stage: 'world', outcome: 'failed' }],
  });
  expect(failed.lastResult!.stages).toHaveLength(1); // Later stages have no receipt; this does not assert that they never ran.
  const before = native(root);
  const originalAnswers = before
    .prepare(
      "SELECT record FROM entries WHERE json_extract(record,'$.kind')='pi.assistant' ORDER BY id",
    )
    .all() as { record: string }[];
  before.close();
  const result = await current.ports.startNativeSourceUpdate!({
    ...action,
    resumeActionId: 'explicit-author-resume',
  });
  expect(result.state, result.reason).toBe('blocked');
  expect(result.reason).toContain('index:partial');
  expect(result.latestResume).toEqual({ actionId: 'explicit-author-resume', state: 'blocked' });
  expect(state.providers).toBe(11);
  expect(result.lastResult).toMatchObject({
    kind: 'resume',
    actionId: 'explicit-author-resume',
    state: 'blocked',
  });
  expect(result.lastResult!.stages).toHaveLength(6);
  expect(result.lastResult!.stages.filter((row) => row.stage === 'index')).toMatchObject([
    { outcome: 'rebuilt', qualification: { status: 'partial' } },
    { outcome: 'rebuilt', qualification: { status: 'partial' } },
  ]);
  const states = await readSourceUpdateStageState(root, prepared.packet.work.registryId, [
    'episode-1',
    'episode-25',
  ]);
  expect(states.map((item) => item.world.status)).toEqual(['current', 'current']);
  expect(states.map((item) => item.summary.status)).toEqual(['current', 'current']);
  const db = native(root);
  try {
    const answers = db
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='pi.assistant' ORDER BY id",
      )
      .all() as { record: string }[];
    expect(answers).toHaveLength(11);
    expect(answers.slice(0, 3)).toEqual(originalAnswers);
    const bindings = db.prepare('SELECT binding_json FROM closure_pi_bindings').all() as {
      binding_json: string;
    }[];
    const blocks = bindings.map((row) => JSON.parse(row.binding_json).runBudget).filter(Boolean);
    expect(new Set(blocks.map((block) => block.budgetRef)).size).toBe(1);
    expect(blocks.every((block) => block.ceilingTokens === 1000000)).toBe(true);
    const settlements = db
      .prepare("SELECT outcome_json FROM closure_pi_attempts WHERE status='settled'")
      .all() as { outcome_json: string }[];
    expect(settlements).toHaveLength(11);
    expect(
      settlements.reduce(
        (sum, row) => sum + JSON.parse(row.outcome_json).runBudget.settledTokens,
        0,
      ),
    ).toBe(33);
    const retry = bindings
      .map((row) => JSON.parse(row.binding_json))
      .filter((binding) => binding.authority.revisions['closure.explicit-model-retry']);
    expect(retry).toHaveLength(1);
    expect(JSON.parse(retry[0].authority.revisions['closure.explicit-model-retry'])).toMatchObject({
      actionId: 'explicit-author-resume',
      baseAttempt: 2,
      relativeAttempt: 1,
    });
    const claim = db
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-resume'",
      )
      .get() as { record: string };
    expect(
      JSON.parse(claim.record)
        .data.plan.steps.filter((item: { stepId: string }) =>
          prepared.packet.steps.some(
            (step) => step.chapterId === 'chapter-1' && step.id === item.stepId,
          ),
        )
        .slice(0, 3),
    ).toMatchObject([
      { answerEntryId: String(JSON.parse(originalAnswers[0].record).id), retry: false },
      { answerEntryId: String(JSON.parse(originalAnswers[1].record).id), retry: false },
      { answerEntryId: null, retry: true },
    ]);
    const receipt = db
      .prepare(
        "SELECT id,record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.source-update-resume-result'",
      )
      .get(Number(prepared.conversationId)) as { id: number; record: string };
    expect(result.lastResult!.entryId).toBe(String(receipt.id));
    expect(JSON.parse(receipt.record).data.nonce).toBe(JSON.parse(claim.record).data.nonce);
  } finally {
    db.close();
  }
  const generations = getDb()
    .prepare('SELECT * FROM closure_world_generation ORDER BY episode_id')
    .all();
  expect(generations).toHaveLength(2);
  const firstRecipe = JSON.parse((generations[0] as { recipe_json: string }).recipe_json);
  expect(
    firstRecipe.detail.answerEntries.slice(0, 2).map((item: { entryId: string }) => item.entryId),
  ).toEqual(originalAnswers.slice(0, 2).map((row) => String(JSON.parse(row.record).id)));
  const repeat = await current.ports.startNativeSourceUpdate!({
    ...action,
    resumeActionId: 'explicit-author-resume',
  });
  expect(repeat.state).toBe('blocked');
  expect(state.providers).toBe(11);
  // Subsequent explicit index-only gap processing never redoes a confirmed world publication.
  await current.ports.startNativeSourceUpdate!({
    ...action,
    resumeActionId: 'only-unfinished-index',
  });
  expect(state.providers).toBe(11);
  expect(
    getDb().prepare('SELECT * FROM closure_world_generation ORDER BY episode_id').all(),
  ).toEqual(generations);
  await current.close();
  hosts.splice(hosts.indexOf(current), 1);
  const reopened = await host(root);
  expect(
    (
      await reopened.ports.startNativeSourceUpdate!({
        ...action,
        resumeActionId: 'explicit-author-resume',
      })
    ).state,
  ).toBe('blocked');
  expect(state.providers).toBe(11);
}, 90000);

it.each(['usage', 'receipt'] as const)(
  'explicit resume refuses actual unknown paid/effect facts: %s',
  async (fault) => {
    const root = project();
    state.model = true;
    state.invalidAt = 0;
    const current = await host(root),
      prepared = await prepareWorld(current, root, `unknown-${fault}`);
    state.sourceFault = fault;
    const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
    const result = await current.ports.startNativeSourceUpdate!(action);
    expect(result.state).toBe('recovery');
    const count = state.providers;
    state.sourceFault = 'none';
    await expect(
      current.ports.startNativeSourceUpdate!({ ...action, resumeActionId: 'cannot-wash-unknown' }),
    ).rejects.toThrow(
      fault === 'usage'
        ? 'native-source-update-resume-usage-unknown'
        : 'native-source-update-resume-effect-unknown',
    );
    expect(state.providers).toBe(count);
    const db = native(root);
    try {
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-resume'",
          )
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  },
  30000,
);
it.each(['drift', 'aba', 'cancel', 'wrong-work', 'wrong-packet'] as const)(
  'explicit resume preserves original source and authority gates: %s',
  async (fault) => {
    const root = project();
    state.model = true;
    const current = await host(root),
      prepared = await prepareWorld(current, root, `gate-${fault}`);
    const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
    await current.ports.startNativeSourceUpdate!(action);
    expect(state.providers).toBe(3);
    if (fault === 'drift' || fault === 'aba') {
      const file = path.join(root, 'chapters/chapter-1.md'),
        before = readFileSync(file);
      writeFileSync(file, Buffer.concat([before, Buffer.from(' outside')]));
      if (fault === 'aba') writeFileSync(file, before);
    }
    if (fault === 'cancel') {
      const stopped = await current.ports.cancelNativeSourceUpdate!(action);
      expect(stopped.state).toBe('stopped');
    }
    if (fault === 'wrong-work') {
      const file = path.join(root, 'project.yaml');
      writeFileSync(file, readFileSync(file, 'utf8').replace(/id: [^\r\n]+/, 'id: different-work'));
    }
    await expect(
      current.ports.startNativeSourceUpdate!({
        ...action,
        ...(fault === 'wrong-packet' ? { expectedPacketHash: '0'.repeat(64) } : {}),
        resumeActionId: 'explicit-gated',
      }),
    ).rejects.toThrow();
    expect(state.providers).toBe(3);
  },
  30000,
);
it('one original admits one concurrent explicit resume; repeat identity cannot dispatch again', async () => {
  const root = project();
  state.model = true;
  const current = await host(root),
    prepared = await prepareWorld(current, root, 'concurrent-resumes');
  const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
  await current.ports.startNativeSourceUpdate!(action);
  const results = await Promise.allSettled(
    ['author-A', 'author-B'].map((resumeActionId) =>
      current.ports.startNativeSourceUpdate!({ ...action, resumeActionId }),
    ),
  );
  expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1);
  expect(state.providers).toBe(11);
  const db = native(root);
  try {
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-resume'",
        )
        .get(),
    ).toEqual({ count: 1 });
  } finally {
    db.close();
  }
}, 30000);
it('a terminal deterministic index action resumes only its unfinished stage without models or a budget', async () => {
  const root = project(),
    current = await host(root),
    prepared = await prepare(current, root, 'deterministic-resume');
  const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
  const initial = await current.ports.startNativeSourceUpdate!(action);
  expect(initial.state).toBe('blocked');
  expect(initial.lastResult).toMatchObject({
    kind: 'initial',
    actionId: prepared.packet.actionId,
    state: 'blocked',
    stages: [
      {
        chapterId: 'chapter-25',
        stage: 'index',
        outcome: 'rebuilt',
        qualification: { status: 'partial' },
      },
    ],
  });
  expect(
    (
      await current.ports.startNativeSourceUpdate!({
        ...action,
        resumeActionId: 'explicit-index-only',
      })
    ).state,
  ).toBe('blocked');
  expect(state.providers).toBe(0);
  const db = native(root);
  try {
    for (const table of ['tasks', 'closure_pi_attempts', 'closure_pi_occurrences'])
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
  } finally {
    db.close();
  }
});
it('same prepared action resend after actual committed lost acknowledgement returns the single original', async () => {
  const root = project(),
    current = await host(root);
  state.fault = 'uncertain';
  await expect(prepare(current, root, 'same-prepare-lost-ack')).rejects.toThrow();
  state.fault = 'none';
  const found = findNativeSourceUpdatesDetached(
    { projectPath: root, actionId: 'same-prepare-lost-ack' },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  expect(found.items).toHaveLength(1);
  const again = await prepare(current, root, 'same-prepare-lost-ack');
  expect(again.inputEntryId).toBe(found.items[0].inputEntryId);
  expect(again.operation).toEqual(found.items[0].operation);
  expect(state.providers).toBe(0);
  // The production facade must acknowledge the existing original before model
  // selection, source recapture or lazy host construction, even after drift.
  writeFileSync(path.join(root, 'chapters/chapter-25.md'), 'A later author revision.');
  const open = vi.spyOn(dialogueHostModule, 'openClosureDialogueHost');
  try {
    const detached = await nativeDialoguePorts.prepareNativeSourceUpdate!({
      projectPath: root,
      actionId: 'same-prepare-lost-ack',
      chapterIds: ['chapter-25'],
      stages: ['index'],
    });
    expect(detached.inputEntryId).toBe(again.inputEntryId);
    expect(open).not.toHaveBeenCalled();
    expect(state.providers).toBe(0);
    await expect(
      nativeDialoguePorts.prepareNativeSourceUpdate!({
        projectPath: root,
        actionId: 'same-prepare-lost-ack',
        chapterIds: ['chapter-1'],
        stages: ['index'],
      }),
    ).rejects.toThrow('native-source-update-action-conflict');
    expect(open).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
  const db = native(root);
  try {
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-action'",
        )
        .get(),
    ).toEqual({ count: 1 });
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
  expect(closeFailure).toBeInstanceOf(AggregateError);
});

it.each(['rollback', 'uncertain'] as const)(
  'resume native commit fault %s never releases a provider or reclaims uncertain ownership',
  async (fault) => {
    const root = project();
    state.model = true;
    const current = await host(root),
      prepared = await prepareWorld(current, root, `resume-commit-${fault}`);
    const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
    await current.ports.startNativeSourceUpdate!(action);
    expect(state.providers).toBe(3);
    const oldReceipt = readNativeSourceUpdateDetached(
      { operation: prepared.operation, limit: 1 },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    ).lastResult;
    const adapter = state.writer!.adapter;
    let armed = false;
    adapter.appendBeforeCommitHook((tx) => {
      if (
        armed ||
        !tx.getSync(
          "SELECT 1 FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-resume' LIMIT 1",
        )
      )
        return;
      armed = true;
      const inject = () => {
        adapter.setCommitFaultInjector(undefined);
        adapter.setCommitPhaseFaultInjector(undefined);
        return new Error(`owned-resume-${fault}`);
      };
      if (fault === 'rollback') adapter.setCommitPhaseFaultInjector(inject);
      else adapter.setCommitFaultInjector(inject);
    });
    const resume = { ...action, resumeActionId: 'same-genuine-resume' };
    await expect(current.ports.startNativeSourceUpdate!(resume)).rejects.toThrow();
    expect(state.providers).toBe(3);
    const db = native(root);
    try {
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-resume'",
          )
          .get(),
      ).toEqual({ count: fault === 'uncertain' ? 1 : 0 });
    } finally {
      db.close();
    }
    if (fault === 'uncertain') {
      const unclosed = await current.ports.startNativeSourceUpdate!(resume);
      expect(unclosed.state).toBe('recovery');
      expect(unclosed.latestResume).toEqual({
        actionId: 'same-genuine-resume',
        state: 'unfinished',
      });
      expect(unclosed.lastResult).toEqual(oldReceipt);
      expect(unclosed.lastResult).toMatchObject({
        kind: 'initial',
        actionId: prepared.packet.actionId,
        state: 'recovery',
      });
      const found = findNativeSourceUpdatesDetached(
        { projectPath: root, actionId: prepared.packet.actionId },
        DEFAULT_NATIVE_DIALOGUE_ACTOR,
      );
      expect(found.items[0].latestResume).toEqual(unclosed.latestResume);
      expect(found.items[0].lastResult).toEqual(oldReceipt);
      await expect(
        current.ports.startNativeSourceUpdate!({
          ...action,
          resumeActionId: 'different-cannot-reclaim',
        }),
      ).rejects.toThrow('native-source-update-resume-unclosed-original');
      const retained = sourceUpdateBusinessFacts(root);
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
      expect(closeMessages(closeFailure)).toContain('owned-resume-uncertain');
      // The real SDK has joined its failed save and closed Storage; its failure
      // stays observable while cold reads retain the exact committed claim.
      const reopened = await host(root);
      expect((await reopened.ports.startNativeSourceUpdate!(resume)).state).toBe('recovery');
      const before = native(root);
      let latch: unknown;
      try {
        latch = before
          .prepare('SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1')
          .get();
      } finally {
        before.close();
      }
      expect(latch).toEqual({
        latched: 1,
        reason: 'critical-save-failed(commit): owned-resume-uncertain',
      });
      await expect(reopened.ports.reconcileNativeSourceUpdate!(action)).rejects.toThrow(
        'native-source-update-reconcile-owner-unavailable',
      );
      expect(sourceUpdateBusinessFacts(root)).toEqual(retained);
      expect(state.providers).toBe(3);
      const after = native(root);
      try {
        expect(
          after
            .prepare('SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1')
            .get(),
        ).toEqual(latch);
      } finally {
        after.close();
      }
    } else {
      // The native critical-failure admission latch is intentionally retained even
      // though this fixture can inspect the actual zero-entry rollback.
      await expect(current.ports.startNativeSourceUpdate!(resume)).rejects.toThrow();
      let closeFailure: unknown;
      try {
        await current.close();
      } catch (error) {
        closeFailure = error;
      } finally {
        hosts.splice(hosts.indexOf(current), 1);
      }
      expect(closeFailure).toBeInstanceOf(AggregateError);
    }
    expect(state.providers).toBe(3);
  },
  30000,
);
it('explicit same prepare input before native admission commits once; zero-fact unknown commit stays latched', async () => {
  const root = project(),
    current = await host(root);
  state.fault = 'rollback';
  await expect(prepare(current, root, 'prepare-zero-facts')).rejects.toThrow();
  state.fault = 'none';
  expect(
    findNativeSourceUpdatesDetached(
      { projectPath: root, actionId: 'prepare-zero-facts' },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    ).items,
  ).toHaveLength(0);
  await expect(prepare(current, root, 'prepare-zero-facts')).rejects.toThrow();
  expect(state.providers).toBe(0);
  const db = native(root);
  try {
    for (const table of ['entries', 'submissions', 'closure_pi_bindings', 'closure_pi_attempts'])
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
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
  expect(closeFailure).toBeInstanceOf(AggregateError);
});
it('an explicit exact prepare resend after proven pre-admission failure commits one original', async () => {
  const root = project(),
    current = await host(root),
    document = path.join(root, 'project.yaml'),
    before = readFileSync(document);
  const input: WorkbenchSourceUpdatePrepareInput = {
    projectPath: root,
    actionId: 'same-pre-admission-intake',
    chapterIds: ['chapter-25'],
    stages: ['index'],
  };
  writeFileSync(document, 'invalid: [yaml');
  await expect(
    captureNativeSourceUpdateAction(input, () => {
      throw new Error('no model');
    }),
  ).rejects.toThrow();
  expect(existsSync(path.join(root, '.closure/runtime/pi-durable.sqlite'))).toBe(false);
  writeFileSync(document, before);
  await captureNativeSourceUpdateAction(input, () => {
    throw new Error('no model');
  });
  const prepared = await current.ports.prepareNativeSourceUpdate!(input);
  const duplicate = await prepare(current, root, input.actionId);
  expect(duplicate.inputEntryId).toBe(prepared.inputEntryId);
  expect(state.providers).toBe(0);
  const db = native(root);
  try {
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-action'",
        )
        .get(),
    ).toEqual({ count: 1 });
  } finally {
    db.close();
  }
});
it.each(['blocked', 'completed'] as const)(
  'later cancellation overrides a durable %s result while preserving the original raw result',
  async (terminal) => {
    const root = project();
    state.model = terminal === 'completed';
    state.invalidAt = 0;
    const current = await host(root);
    const prepared =
      terminal === 'completed'
        ? await prepareWorld(current, root, 'terminal-cancel-world', ['world'])
        : await prepare(current, root, 'terminal-cancel-index');
    const action = { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
    expect((await current.ports.startNativeSourceUpdate!(action)).state).toBe(terminal);
    const before = native(root);
    const results = before
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-result' ORDER BY id",
      )
      .all();
    before.close();
    expect(results).toHaveLength(1);
    expect((await current.ports.cancelNativeSourceUpdate!(action)).state).toBe('stopped');
    expect(
      (await current.ports.readNativeSourceUpdate!({ operation: prepared.operation })).state,
    ).toBe('stopped');
    const after = native(root);
    try {
      expect(
        after
          .prepare(
            "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-result' ORDER BY id",
          )
          .all(),
      ).toEqual(results);
    } finally {
      after.close();
    }
    const count = state.providers;
    await expect(
      current.ports.startNativeSourceUpdate!({
        ...action,
        resumeActionId: 'cannot-revive-cancelled',
      }),
    ).rejects.toThrow();
    expect(state.providers).toBe(count);
  },
  30000,
);

it.each(['nonce', 'member', 'entry-id', 'episode', 'stage', 'duplicate'] as const)(
  'historical stage projection refuses a foreign or corrupt actual native result: %s',
  async (fault) => {
    const root = project(),
      current = await host(root),
      prepared = await prepare(current, root, `result-fault-${fault}`);
    const result = await current.ports.startNativeSourceUpdate!({
      operation: prepared.operation,
      expectedPacketHash: prepared.packetHash,
    });
    expect(result.lastResult!.stages).toHaveLength(1);
    const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
    try {
      const row = db
        .prepare(
          "SELECT id,record FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-result'",
        )
        .get() as { id: number; record: string };
      const entry = JSON.parse(row.record);
      if (fault === 'nonce') entry.data.nonce = 'foreign-claim';
      if (fault === 'episode') entry.data.results[0].episodeId = 'unselected-episode';
      if (fault === 'stage') entry.data.results[0].stage = 'world';
      if (fault === 'duplicate') entry.data.results.push(structuredClone(entry.data.results[0]));
      if (fault === 'member' || fault === 'entry-id') {
        const sub = db
          .prepare("SELECT id,record FROM submissions WHERE json_extract(record,'$.entry')=?")
          .get(row.id) as { id: number; record: string };
        const record = JSON.parse(sub.record);
        record.conversationId += 1;
        if (fault === 'entry-id') {
          record.conversationId -= 1;
          entry.id = Number(prepared.inputEntryId);
          record.entry = entry.id;
          db.prepare('UPDATE entries SET record=? WHERE id=?').run(JSON.stringify(entry), row.id);
        }
        db.prepare('UPDATE submissions SET record=? WHERE id=?').run(
          JSON.stringify(record),
          sub.id,
        );
      } else
        db.prepare('UPDATE entries SET record=? WHERE id=?').run(JSON.stringify(entry), row.id);
      const beforeEntries = db.prepare('SELECT id,record FROM entries ORDER BY id').all(),
        beforeSubmissions = db.prepare('SELECT id,record FROM submissions ORDER BY id').all();
      expect(() =>
        readNativeSourceUpdateDetached(
          { operation: prepared.operation, limit: 1 },
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
        ),
      ).toThrow();
      expect(() =>
        findNativeSourceUpdatesDetached(
          { projectPath: root, actionId: prepared.packet.actionId },
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
        ),
      ).toThrow();
      expect(db.prepare('SELECT id,record FROM entries ORDER BY id').all()).toEqual(beforeEntries);
      expect(db.prepare('SELECT id,record FROM submissions ORDER BY id').all()).toEqual(
        beforeSubmissions,
      );
    } finally {
      db.close();
    }
    expect(state.providers).toBe(0);
  },
);

it('find keeps bounded historical stage receipts and stable paging without replacing them with current catalog status', async () => {
  const root = project(),
    current = await host(root);
  const originals: Awaited<ReturnType<typeof prepare>>[] = [];
  for (const [index, chapterId] of ['chapter-1', 'chapter-25'].entries()) {
    const prepared = await prepare(current, root, `bounded-result-${index}`, chapterId);
    originals.push(prepared);
    const result = await current.ports.startNativeSourceUpdate!({
      operation: prepared.operation,
      expectedPacketHash: prepared.packetHash,
    });
    expect(result.lastResult).toBeDefined();
  }
  const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
  try {
    const rows = db
      .prepare(
        "SELECT id,record FROM entries WHERE json_extract(record,'$.kind')='closure.source-update-result' ORDER BY id",
      )
      .all() as { id: number; record: string }[];
    for (const row of rows) {
      const entry = JSON.parse(row.record);
      entry.data.results[0].detail = 'x'.repeat(4 * 1024 * 1024);
      db.prepare('UPDATE entries SET record=? WHERE id=?').run(JSON.stringify(entry), row.id);
    }
  } finally {
    db.close();
  }
  // A new current source state cannot rewrite the captured execution receipt.
  writeFileSync(path.join(root, 'chapters/chapter-25.md'), 'A newer saved author revision.');
  const first = findNativeSourceUpdatesDetached(
    { projectPath: root, limit: 1 },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  expect(first.nextCursor).toBeDefined();
  const second = findNativeSourceUpdatesDetached(
    { projectPath: root, limit: 1, cursor: first.nextCursor },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  expect([first.items[0].packet.actionId, second.items[0].packet.actionId]).toEqual([
    'bounded-result-1',
    'bounded-result-0',
  ]);
  expect(first.items[0].lastResult).toMatchObject({
    kind: 'initial',
    actionId: 'bounded-result-1',
    state: 'blocked',
    stages: [
      {
        chapterId: 'chapter-25',
        stage: 'index',
        outcome: 'rebuilt',
        qualification: { status: 'partial' },
      },
    ],
  });
  expect(first.items[0].lastResult!.stages[0].detail).toHaveLength(4096);
  expect(first.items[0].lastResult!.stages[0].detail!.endsWith('…')).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(first), 'utf8')).toBeLessThanOrEqual(4 * 1024 * 1024);
  expect(() =>
    readNativeSourceUpdateDetached(
      { operation: originals[0].operation },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    ),
  ).toThrow('native-source-update-history-page-byte-limit');
  const bounded = readNativeSourceUpdateDetached(
    { operation: originals[0].operation, limit: 1 },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  expect(bounded.lastResult!.stages[0].detail).toHaveLength(4096);
  expect(state.providers).toBe(0);
}, 30000);

it('actual native long source effects and punctuation/case facts page exactly once through read and find', async () => {
  const longChapter = 'long-source-'.padEnd(190, 'x'),
    actionId = 'long-action-'.padEnd(256, 'a');
  const chapterIds = ['-', 'A', '_', 'a', longChapter],
    root = project(chapterIds);
  state.model = true;
  state.invalidAt = 0;
  const current = await host(root);
  const input: WorkbenchSourceUpdatePrepareInput = {
    projectPath: root,
    actionId,
    chapterIds,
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
  const prepared = await current.ports.prepareNativeSourceUpdate!(input);
  const completed = await current.ports.startNativeSourceUpdate!({
    operation: prepared.operation,
    expectedPacketHash: prepared.packetHash,
  });
  expect(completed.state).toBe('completed');
  expect(completed.lastResult!.stages).toHaveLength(chapterIds.length);
  expect(state.providers).toBe(chapterIds.length * 5);
  const db = native(root);
  let expected: string[], effectKeys: string[];
  try {
    // Independent storage order: SQLite BINARY for text keys, numeric native IDs.
    const strings = (table: string, column: string) =>
      db
        .prepare(`SELECT ${column} AS key FROM ${table} ORDER BY ${column} COLLATE BINARY`)
        .all() as { key: string }[];
    effectKeys = strings('closure_pi_occurrences', 'occurrence_key').map((row) => row.key);
    expect(effectKeys).toHaveLength(chapterIds.length);
    for (const chapterId of chapterIds)
      expect(effectKeys.some((key) => key.endsWith(`:world:${chapterId}:leaf`))).toBe(true);
    expect(
      effectKeys.some((key) => key.length > 256 && key.endsWith(`:world:${longChapter}:leaf`)),
    ).toBe(true);
    expected = [
      ...strings('closure_pi_attempts', 'attempt_id').map((row) => `attempt:${row.key}`),
      ...effectKeys.map((key) => `effect:${key}`),
      ...(['entries', 'submissions', 'tasks'] as const).flatMap((table) =>
        (db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: number }[]).map(
          (row) =>
            `${table === 'entries' ? 'entry' : table === 'submissions' ? 'submission' : 'task'}:${row.id}`,
        ),
      ),
    ];
  } finally {
    db.close();
  }
  const actual: string[] = [],
    actualEffects: string[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = readNativeSourceUpdateDetached(
      { operation: prepared.operation, limit: 13, ...(cursor ? { cursor } : {}) },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    );
    expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(4 * 1024 * 1024);
    for (const fact of page.facts) {
      actual.push(`${fact.kind}:${fact.key}`);
      if (fact.kind === 'effect') actualEffects.push(fact.key);
    }
    cursor = page.nextCursor;
    if (cursor) {
      expect(cursor.length).toBeLessThanOrEqual(8192);
      expect(cursors.has(cursor)).toBe(false);
      cursors.add(cursor);
    }
    expect(cursors.size).toBeLessThan(100);
  } while (cursor);
  expect(actual).toEqual(expected!);
  expect(new Set(actual).size).toBe(actual.length);
  expect(actualEffects).toEqual(effectKeys!);
  const later = await prepare(current, root, 'later-find-action', longChapter);
  const first = findNativeSourceUpdatesDetached(
    { projectPath: root, limit: 1 },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  const second = findNativeSourceUpdatesDetached(
    { projectPath: root, limit: 1, cursor: first.nextCursor },
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
  );
  expect([first.items[0].operation, second.items[0].operation]).toEqual([
    later.operation,
    prepared.operation,
  ]);
  expect(second.nextCursor).toBeUndefined();
  expect(second.items[0].packet.actionId).toBe(actionId);
  expect(second.items[0].lastResult!.stages.map((row) => row.chapterId)).toEqual(chapterIds);
  expect(
    findNativeSourceUpdatesDetached(
      { projectPath: root, actionId, chapterIds: [longChapter], limit: 1 },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    ).items[0].state,
  ).toBe('completed');
  expect(state.providers).toBe(chapterIds.length * 5);
}, 90000);

// New readonly discovery route. Only the model transport is synthetic: both
// publisher and later reader use the actual native input/tools/SQLite authority.
async function publishedOriginal(
  annotations: 'absent' | 'empty' | 'one' = 'absent',
  unrelated = false,
) {
  setPromptsBaseDir(process.env.NATIVE_PUBLICATION_PROMPTS!);
  const root = project(['chapter-1', 'chapter-25']);
  state.model = true;
  state.invalidAt = 0;
  const doc = loadProject(root);
  if (!doc) throw new Error('actual saved project required');
  doc.promise_registry = promiseRegistrySchema.parse({
    promises: [{ id: 'promise-one', title: 'Saved promise', summary: 'Saved exact state' }],
  });
  saveProject(root, doc);
  state.annotations = annotations;
  state.expectedActions = 0;
  const current = await host(root);
  const publish = async (chapterId: string, actionId: string) => {
    state.expectedActions++;
    const input: WorkbenchSourceUpdatePrepareInput = {
      projectPath: root,
      actionId,
      chapterIds: [chapterId],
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
    const prepared = await current.ports.prepareNativeSourceUpdate!(input);
    const completed = await current.ports.startNativeSourceUpdate!({
      operation: prepared.operation,
      expectedPacketHash: prepared.packetHash,
    });
    expect(completed.state, JSON.stringify(completed.lastResult)).toBe('completed');
    return prepared;
  };
  const publisher = await publish('chapter-1', 'native-publication-A');
  const published = latestWorldGeneration(publisher.packet.work.registryId, 'episode-1')!;
  if (unrelated) {
    state.annotations = 'absent';
    await publish('chapter-25', 'unrelated-native-world-C');
  }
  const executeReader = async (
    consume: (
      input: PiNativeSourceUpdatePublicationInput,
      signal: AbortController,
    ) => Promise<void>,
    readerTool = 'query_promise',
    projection = 'actual-progress',
  ) => {
    state.readerTool = readerTool;
    state.readerProjection = projection;
    const operation = {
      projectPath: root,
      sessionId: 'publication-read-B',
      originalRequestId: 'read-B-original',
    };
    const tools = ['ask_author', readerTool].map((id) => ({
      id,
      description: id,
      parametersJson: { type: 'object' },
    }));
    const capture = captureNativeAuthorOperation(
      { projectPath: root, permissionMode: 'discussion', tools, roleToolCandidates: {} },
      { planId: 'publication-read' },
      () => ({ ceilingTokens: 1000000 }),
    );
    if (!capture) throw new Error('actual read capture required');
    captureNativeOrdinarySource(capture, root);
    state.reader = 0;
    const abort = new AbortController();
    let consumed = false,
      callbackFailure: unknown;
    const result = await current.ports.runNativeTurn(
      {
        ...operation,
        requestId: operation.originalRequestId,
        userContent: 'Read actual Promise progress.',
        permissionMode: 'discussion',
        modelRef: { keyId: 'owned', modelId: 'bounded' },
        tools,
        operationCapture: capture,
        runPlan: { planId: 'publication-read' },
        maxRounds: 4,
        abort: abort.signal,
        onEvent: () => {},
      },
      async (call) => {
        const toolOccurrence = {
          kind: 'live-tool' as const,
          sourceMessageId: call.sourceMessageId,
          callIndex: call.callIndex,
          callId: call.callId,
          toolName: call.toolName,
        };
        if (call.toolName === 'ask_author') {
          const question = await current.ports.publishNativeReadContextQuestion!({
            operation,
            toolOccurrence,
            params: call.args,
            questionId: 'publication-read-scope',
            choices: [
              {
                episodeId: 'episode-2',
                selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader', storyTime: 4 },
              },
            ],
          });
          const answer = {
            kind: 'candidate' as const,
            index: 0,
            text: question.candidates[0].headline,
          };
          await current.ports.answerNativeReadContextQuestion!({
            projectPath: root,
            sessionId: operation.sessionId,
            ref: question.ref,
            answer,
          });
          return { output: 'Exact author read scope', metadata: { authorAnswer: answer } };
        }
        expect(call.toolName).toBe(readerTool);
        expect(call.args).toMatchObject(
          readerTool === 'query_promise' ? { projection } : { query: 'Saved exact state' },
        );
        const resolved = await current.ports.readNativeReadContext!({
          ...operation,
          source: 'ordinary',
          toolOccurrence,
        });
        expect(resolved).toMatchObject({ status: 'qualified' });
        if (resolved.status !== 'qualified') throw new Error(resolved.reason);
        try {
          await consume(
            {
              operation,
              toolOccurrence,
              expectedContextSha256: resolved.context.contextSha256,
              expectedGeneration: { episodeId: 'episode-1', generation: published.generation },
            },
            abort,
          );
        } catch (error) {
          callbackFailure = error;
          throw error;
        }
        consumed = true;
        return { output: 'Readonly native publication checked' };
      },
    );
    if (callbackFailure !== undefined) throw callbackFailure;
    expect(consumed).toBe(true);
    expect(result.status).toBe(abort.signal.aborted ? 'aborted' : 'completed');
  };
  return { root, current, publisher, published, executeReader, publish };
}

it('native publication discovery reopens A from a distinct genuine query after unrelated native publication', async () => {
  const f = await publishedOriginal('absent', true);
  // The old full-world execution/read guard retains its original semantics.
  await expect(
    f.current.ports.readNativeSourceUpdateAxisCompletions({
      operation: f.publisher.operation,
      expectedPacketHash: f.publisher.packetHash,
      chapterId: 'chapter-1',
    }),
  ).rejects.toThrow();
  await f.executeReader(async (input) => {
    let finalRead: (() => void) | undefined;
    const proof = await f.current.ports.readNativeSourceUpdatePublication(input, (current) => {
      finalRead = current;
    });
    expect(proof.operation).toEqual(f.publisher.operation);
    expect(proof.operation).not.toEqual(input.operation);
    expect(proof.packetHash).toBe(f.publisher.packetHash);
    expect(proof.originalEntryId).toBe(f.publisher.inputEntryId);
    expect(proof).toMatchObject({
      episodeId: 'episode-1',
      chapterId: 'chapter-1',
      generation: f.published.generation,
      qualification: { status: 'current' },
    });
    expect(proof.answers.steps).toHaveLength(5);
    expect(
      (proof.sourceAnnotations ?? []).filter((item) => item.promise !== undefined),
    ).toHaveLength(0);
    expect(proof.publication.receipt.occurrenceKey).toBe(proof.publication.occurrenceKey);
    const context = await f.current.ports.readNativeReadContext!({
      ...input.operation,
      source: 'ordinary',
      toolOccurrence: input.toolOccurrence,
      expectedContextSha256: input.expectedContextSha256,
    });
    expect(context).toMatchObject({ status: 'qualified' });
    finalRead!();
    await expect(
      f.current.ports.readNativeSourceUpdatePublication({
        ...input,
        expectedContextSha256: '0'.repeat(64),
      }),
    ).rejects.toThrow();
    await expect(
      f.current.ports.readNativeSourceUpdatePublication({
        ...input,
        expectedGeneration: {
          ...input.expectedGeneration,
          generation: input.expectedGeneration.generation + 1,
        },
      }),
    ).rejects.toThrow('generation-changed');
  });
}, 30000);

it.each(['empty', 'one'] as const)(
  'native publication discovery preserves actual original annotation payload: %s',
  async (annotations) => {
    const f = await publishedOriginal(annotations);
    await f.executeReader(async (input) => {
      const proof = await f.current.ports.readNativeSourceUpdatePublication(input);
      expect(Object.hasOwn(proof, 'sourceAnnotations')).toBe(true);
      const promiseAnnotations = (proof.sourceAnnotations ?? []).filter(
        (item) => item.promise !== undefined,
      );
      expect(promiseAnnotations).toHaveLength(annotations === 'empty' ? 0 : 1);
      expect(proof.sourceAnnotations!.filter((item) => item.worldPatch !== undefined)).toHaveLength(
        5,
      );
      if (annotations === 'one')
        expect(promiseAnnotations[0]).toMatchObject({
          id: 'physical:source-one',
          source: { kind: 'published-source-span', episodeId: 'episode-1' },
          promise: { promiseId: 'promise-one', occurrenceId: 'physical:occurrence-one' },
        });
      const db = native(f.root);
      try {
        const row = db
          .prepare('SELECT authority_json FROM closure_pi_occurrences WHERE occurrence_key=?')
          .get(proof.publication.occurrenceKey) as { authority_json: string };
        const producer = JSON.parse(
          JSON.parse(row.authority_json).revisions['closure.native-tool-producer'],
        );
        expect(producer.params.sourceAnnotations).toEqual(proof.sourceAnnotations);
        expect(proof.publication.paramsHash).toBe(nativeSourceHash(producer.params));
      } finally {
        db.close();
      }
    });
  },
  30000,
);

it('native publication discovery final fence refuses actual source, target generation and native payload changes', async () => {
  const f = await publishedOriginal();
  await f.executeReader(async (input, abort) => {
    let finalRead: (() => void) | undefined;
    const proof = await f.current.ports.readNativeSourceUpdatePublication(input, (value) => {
      finalRead = value;
    });
    const db = new Database(path.join(f.root, '.closure/runtime/pi-durable.sqlite'));
    try {
      const row = db
        .prepare(
          'SELECT result_json,params_hash,manifest_revision FROM closure_pi_occurrences WHERE occurrence_key=?',
        )
        .get(proof.publication.occurrenceKey) as {
        result_json: string;
        params_hash: string;
        manifest_revision: string;
      };
      for (const field of ['generation', 'episodeId', 'generationStatus'] as const) {
        const result = JSON.parse(row.result_json);
        result.metadata[field] = field === 'generation' ? 99 : 'foreign';
        db.prepare('UPDATE closure_pi_occurrences SET result_json=? WHERE occurrence_key=?').run(
          JSON.stringify(result),
          proof.publication.occurrenceKey,
        );
        await expect(f.current.ports.readNativeSourceUpdatePublication(input)).rejects.toThrow();
        expect(finalRead).toBeTypeOf('function');
        expect(() => finalRead!()).toThrow();
        db.prepare('UPDATE closure_pi_occurrences SET result_json=? WHERE occurrence_key=?').run(
          row.result_json,
          proof.publication.occurrenceKey,
        );
      }
      for (const field of ['params_hash', 'manifest_revision'] as const) {
        db.prepare(`UPDATE closure_pi_occurrences SET ${field}=? WHERE occurrence_key=?`).run(
          'f'.repeat(64),
          proof.publication.occurrenceKey,
        );
        await expect(f.current.ports.readNativeSourceUpdatePublication(input)).rejects.toThrow();
        db.prepare(`UPDATE closure_pi_occurrences SET ${field}=? WHERE occurrence_key=?`).run(
          row[field],
          proof.publication.occurrenceKey,
        );
      }
      const answer = proof.answers.steps[0].nativeEntryId;
      const original = db.prepare('SELECT record FROM entries WHERE id=?').get(Number(answer)) as {
        record: string;
      };
      const changed = JSON.parse(original.record);
      changed.model[0].content[0].text = '{"storyTime":0,"title":"Forged original","patches":[]}';
      db.prepare('UPDATE entries SET record=? WHERE id=?').run(
        JSON.stringify(changed),
        Number(answer),
      );
      await expect(f.current.ports.readNativeSourceUpdatePublication(input)).rejects.toThrow();
      db.prepare('UPDATE entries SET record=? WHERE id=?').run(original.record, Number(answer));
      finalRead!();
      recordWorldGenerationAttempt(
        f.publisher.packet.work.registryId,
        'episode-1',
        f.published.axisOutcomes!,
        'failed',
        { detail: 'new genuine target attempt' },
      );
      expect(() => finalRead!()).toThrow('generation-changed');
      getDb()
        .prepare(
          'DELETE FROM closure_world_generation WHERE project_id=? AND episode_id=? AND generation>?',
        )
        .run(f.publisher.packet.work.registryId, 'episode-1', f.published.generation);
      finalRead!();
      await Promise.resolve();
      writeFileSync(
        path.join(f.root, 'chapters/chapter-1.md'),
        'Actual changed source after the last awaited read.',
      );
      expect(() => finalRead!()).toThrow();
      abort.abort(new Error('owned final fence test finished'));
      expect(() => finalRead!()).toThrow();
    } finally {
      db.close();
    }
  });
}, 30000);

it('native publication registry read never constructs an absent live query owner', async () => {
  const root = project(),
    open = vi.spyOn(dialogueHostModule, 'openClosureDialogueHost');
  try {
    await expect(
      nativeDialoguePorts.readNativeSourceUpdatePublication({
        operation: { projectPath: root, sessionId: 'no-query', originalRequestId: 'no-original' },
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'pi@1',
          callIndex: 0,
          callId: 'none',
          toolName: 'query_promise',
        },
        expectedContextSha256: '0'.repeat(64),
        expectedGeneration: { episodeId: 'episode-1', generation: 1 },
      }),
    ).rejects.toThrow('live-owner-required');
    expect(open).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

it('native publication discovery refuses an actually superseded native target generation', async () => {
  const f = await publishedOriginal();
  const chapter = path.join(f.root, 'chapters/chapter-1.md'),
    original = readFileSync(chapter);
  // A still-current stage is deliberately reused. A real source edit is needed
  // to invoke the native producer again; restore the bytes before querying A.
  writeFileSync(
    chapter,
    Buffer.concat([
      original,
      Buffer.from('\nActual revised source for the next native publication.'),
    ]),
  );
  try {
    await f.publish('chapter-1', 'actual-native-target-successor');
  } finally {
    writeFileSync(chapter, original);
  }
  expect(latestWorldGeneration(f.publisher.packet.work.registryId, 'episode-1')!.generation).toBe(
    f.published.generation + 1,
  );
  await f.executeReader(async (input) => {
    await expect(f.current.ports.readNativeSourceUpdatePublication(input)).rejects.toThrow(
      'generation-changed',
    );
  });
}, 30000);

it('native publication discovery final native fence sees originating query cancellation immediately', async () => {
  const f = await publishedOriginal();
  await f.executeReader(async (input, abort) => {
    let finalRead: (() => void) | undefined;
    await f.current.ports.readNativeSourceUpdatePublication(input, (assertCurrent) => {
      finalRead = assertCurrent;
    });
    await f.current.ports.readNativeReadContext!({
      ...input.operation,
      source: 'ordinary',
      toolOccurrence: input.toolOccurrence,
      expectedContextSha256: input.expectedContextSha256,
    });
    finalRead!();
    const db = new Database(path.join(f.root, '.closure/runtime/pi-durable.sqlite'));
    try {
      const policy = db
        .prepare(
          "SELECT permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        )
        .get(f.publisher.conversationId) as { permissions_json: string };
      db.prepare(
        "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation' AND scope_id=?",
      ).run(f.publisher.conversationId);
      expect(() => finalRead!()).toThrow('publisher-read-denied');
      db.prepare(
        "UPDATE closure_pi_authority SET permissions_json=? WHERE scope='conversation' AND scope_id=?",
      ).run(policy.permissions_json, f.publisher.conversationId);
    } finally {
      db.close();
    }
    finalRead!();
    abort.abort(new Error('actual originating B stopped after final context await'));
    expect(() => finalRead!()).toThrow('native-original-request-cancelled');
  });
}, 30000);

it('query_story publication selector accepts its actual live native caller and final owner fence', async () => {
  const f = await publishedOriginal();
  await f.executeReader(async (input, abort) => {
    expect(input.toolOccurrence.toolName).toBe('query_story');
    let finalRead: (() => void) | undefined;
    const publication = await f.current.ports.readNativeSourceUpdatePublication(input, (guard) => {
      finalRead = guard;
    });
    expect(publication.operation).toEqual(f.publisher.operation);
    expect(publication.operation).not.toEqual(input.operation);
    expect(publication.originalEntryId).toBe(f.publisher.inputEntryId);
    expect(publication.answers.steps).toHaveLength(5);
    expect(publication).toMatchObject({
      episodeId: 'episode-1',
      generation: f.published.generation,
      qualification: { status: 'current' },
    });
    // Changing only the allowed tool-name locator cannot adopt another caller.
    await expect(
      f.current.ports.readNativeSourceUpdatePublication({
        ...input,
        toolOccurrence: { ...input.toolOccurrence, toolName: 'query_promise' },
      }),
    ).rejects.toThrow('live-call-mismatch');
    await expect(
      f.current.ports.readNativeSourceUpdatePublication({
        ...input,
        operation: { ...input.operation, originalRequestId: 'forged-current-original' },
      }),
    ).rejects.toThrow();
    const read = await f.current.ports.readNativeReadContext!({
      ...input.operation,
      source: 'ordinary',
      toolOccurrence: input.toolOccurrence,
      expectedContextSha256: input.expectedContextSha256,
    });
    expect(read.status).toBe('qualified');
    finalRead!();
    abort.abort(new Error('actual query_story owner stopped after final context await'));
    expect(() => finalRead!()).toThrow('native-original-request-cancelled');
  }, 'query_story');
}, 30000);

it('query_story publication selector refuses an actual unrelated tool and its forged story locator', async () => {
  const f = await publishedOriginal();
  await f.executeReader(async (input) => {
    expect(input.toolOccurrence.toolName).toBe('query_craft');
    await expect(f.current.ports.readNativeSourceUpdatePublication(input)).rejects.toThrow(
      'selector-invalid',
    );
    await expect(
      f.current.ports.readNativeSourceUpdatePublication({
        ...input,
        toolOccurrence: { ...input.toolOccurrence, toolName: 'query_story' },
      }),
    ).rejects.toThrow('live-call-mismatch');
  }, 'query_craft');
}, 30000);

it('query_story publication selector retains the actual-progress restriction for a genuine Promise caller', async () => {
  const f = await publishedOriginal();
  await f.executeReader(
    async (input) => {
      expect(input.toolOccurrence.toolName).toBe('query_promise');
      await expect(f.current.ports.readNativeSourceUpdatePublication(input)).rejects.toThrow(
        'query-mismatch',
      );
      await expect(
        f.current.ports.readNativeSourceUpdatePublication({
          ...input,
          toolOccurrence: { ...input.toolOccurrence, toolName: 'query_story' },
        }),
      ).rejects.toThrow('live-call-mismatch');
    },
    'query_promise',
    'design',
  );
}, 30000);
