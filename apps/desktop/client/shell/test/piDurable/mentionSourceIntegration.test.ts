// Real main IPC/watch association, workflow, SQLite gate/action binding and fs writers.
// Only physical model replies, unused watchers/indexers and checkpoint Git effects are bounded fixtures.
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import os, { tmpdir, homedir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import {
  chapterStateSummarySchema,
  modelConfigSchema,
  stringifyFlatYaml,
  taskModelSlotSchema,
  type NativeDialoguePorts,
  type RunChapterChainSummary,
} from '@closure/shared-contracts';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  PRE_WRITE_READY_STYLE_MARKDOWN,
  PRE_WRITE_READY_WRITING_RULES,
  PRE_WRITE_STYLE_MARKDOWN_PATH,
  withPreWriteReadyProtagonist,
} from './preWriteReadyFixture';
const ownedHome = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs'),
    paths = process.getBuiltinModule('node:path');
  const parent = process.env.TEMP ?? process.env.TMP;
  if (!parent || !paths.isAbsolute(parent)) throw new Error('owned temporary parent required');
  return fs.mkdtempSync(paths.join(parent, 'native-mention-home-'));
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const owned = { ...actual, homedir: () => ownedHome };
  return { ...owned, default: owned };
});
const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  ports: {} as NativeDialoguePorts,
  bookend: undefined as
    | ((
        input: Parameters<ClosureDialogueHost['captureOriginalRequestBookendQueued']>[0],
      ) => ReturnType<ClosureDialogueHost['captureOriginalRequestBookendQueued']>)
    | undefined,
  runtime: undefined as
    | ReturnType<typeof import('@closure/desktop-agent')['createWorkflowRuntime']>
    | undefined,
  scenario: 'positive',
}));
vi.mock('electron', () => ({
  app: { getPath: () => ownedHome, isPackaged: false },
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) =>
      fixture.handlers.set(name, fn),
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  shell: {},
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('no images');
    },
  },
}));
vi.mock('@closure/desktop-agent', async (original) => {
  const module = await original<typeof import('@closure/desktop-agent')>();
  return {
    ...module,
    createWorkflowRuntime: (...args: Parameters<typeof module.createWorkflowRuntime>) =>
      fixture.runtime ?? module.createWorkflowRuntime(...args),
  };
});
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', () => ({
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_, key) => fixture.ports[key as keyof NativeDialoguePorts] },
  ),
  closeDialogueHostsForProject: async () => undefined,
  captureNativeOperationForAuthor: (input: {
    projectPath: string;
    roles: Readonly<
      Record<string, import('@closure/shared-contracts').PiNativeOperationRoleConfig>
    >;
    runPlan?: { readonly planId: string };
    authorIntake?: true;
  }) => {
    const store = createFileRunBudgetPlanStore(input.projectPath, () => undefined);
    const plan =
      input.runPlan ??
      (input.authorIntake === true
        ? prepareNativeAuthorRunPlan(input.projectPath, store)
        : store.resolveDefaultPlanId());
    if (!plan) throw new Error('native-operation-plan-unresolvable');
    return captureNativeOperation({ ...input, runPlan: plan }, (id) => store.resolve(id));
  },
  prepareOrdinaryAuthorRunPlan: () => {
    throw new Error('TEST fixture never prepares ordinary author run plan');
  },
  readSessionPresentationHistory: async () => {
    throw new Error('TEST fixture never reads session presentation history');
  },
  captureNativeOriginalRequestBookendForProject: async (
    input: Parameters<ClosureDialogueHost['captureOriginalRequestBookendQueued']>[0],
  ) => {
    if (fixture.bookend) return fixture.bookend(input);
    throw new Error('native-original-request-live-owner-unavailable');
  },
  captureResearchToolParentForProject: () => {
    throw new Error('TEST fixture never captures browser research parent');
  },
}));
vi.mock('../../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: () => undefined }));
vi.mock('../../main/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, async (original) => ({
    ...(await original<typeof import('../../main/ipc/modelGatewayIpc')>()),
    handleGenerateText: () => {
      throw new Error('uncontrolled provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('uncontrolled provider');
    },
  })),
);
vi.mock('../../main/fs/gitOperations', () => ({
  isGitRepo: async () => true,
  initRepo: async () => undefined,
  statusCount: async () => 1,
  createNode: async () => ({ oid: '1'.repeat(40) }),
}));
vi.mock('../../main/fs/projectWatcher', () => ({
  watchProject: vi.fn(),
  unwatchProject: vi.fn(),
  registerSelfWrite: vi.fn(),
}));
vi.mock('../../main/db/assetCardsWatcher', () => ({
  startAssetCardsWatcher: vi.fn(),
  stopAssetCardsWatcher: vi.fn(),
}));
vi.mock('../../main/db/settingMdWatcher', () => ({
  startSettingMdWatcher: vi.fn(),
  stopSettingMdWatcher: vi.fn(),
}));
vi.mock('../../main/db/chapterChunkWatcher', () => ({
  startChapterChunkWatcher: vi.fn(),
  stopChapterChunkWatcher: vi.fn(),
}));
vi.mock('../../main/db/materialWatcher', () => ({
  startProjectMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../../main/db/materialIndexer', () => ({ backfillProjectMaterials: async () => [] }));
vi.mock('../../main/db/assetCardsIndexer', () => ({
  reindexAssetCards: async () => ({ reindexed: 0 }),
}));
vi.mock('../../main/db/settingMdIndexer', () => ({
  reindexAllSettingMd: async () => ({}),
  reindexSettingMd: async () => true,
}));
vi.mock('../../main/db/chapterChunkIndexer', async (original) => ({
  ...(await original<typeof import('../../main/db/chapterChunkIndexer')>()),
  rebuildChapterChunks: async () => ({}),
}));
vi.mock('../../main/ipc/projectFileIpc', () => ({ registerProjectFileIpc: () => undefined }));
vi.mock('../../main/ipc/projectMetaIpc', () => ({ registerProjectMetaIpc: () => undefined }));
vi.mock('../../main/ipc/projectLifecycle', async (original) => ({
  ...(await original<typeof import('../../main/ipc/projectLifecycle')>()),
  deleteProject: vi.fn(),
  duplicateProject: vi.fn(),
  renameProject: vi.fn(),
}));
vi.mock('../../main/ipc/backupScheduler', () => ({
  noteProjectOpened: () => undefined,
  flushAllPendingForClose: async () => undefined,
}));
vi.mock('../../main/core/toolNotify', () => ({
  notifyUI: () => undefined,
  notifyProjectQuarantined: () => undefined,
  registerShadowWorkspaceNotifyChecker: () => undefined,
}));
vi.mock('../../../../agent/src/nodes/chapter-chain', async (original) => {
  const module = await original<typeof import('../../../../agent/src/nodes/chapter-chain')>();
  const loops = [{ from: 'draft-writer-agent', through: 'route-agent', cap: 0 }] as const;
  const mockCreateChapterChainNodes = (
    ...args: Parameters<typeof module.createChapterChainNodes>
  ): import('../../../../agent/src/contracts/run').ChainNodeDef[] => {
    const generate = args[0];
    return [
      {
        id: 'draft-writer-agent',
        checkpointStage: 'draft',
        node: {
          contract: null,
          run: async () => {
            const result = await generate(
              [
                {
                  id: 'real-step',
                  role: 'user',
                  content: 'Actual bounded manual chapter node.',
                  createdAt: Date.now(),
                },
              ],
              'Real node.',
              [],
              ownedAbort().signal,
              {
                taskType: 'writer-draft',
                invocation: {
                  key: 'node:draft-writer-agent:draft-writer-agent:revision:0',
                  attempt: 1,
                },
              },
            );
            return {
              stateKey: 'draft.initial',
              artifact: { text: result.content, wordCount: result.content?.length ?? 0 },
            };
          },
        },
      },
      {
        id: 'route-agent',
        checkpointStage: 'final',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'route_decision',
            artifact: { decision: 'accept_as_truth', reason: 'Actual fixture route.' },
          }),
        },
      },
      // Empty detector predecessor only; no world generation or event-time proof is minted.
      {
        id: 'scene-fixture',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'scene_graph',
            artifact: {
              nodes: [{ id: 'fixture-scene', episodeId: 'ep1', assetRefs: ['unseen'] }],
              edges: [],
              lines: [],
            },
          }),
        },
      },
      {
        id: 'declaration-fixture',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'cast_declaration',
            artifact: {
              declaration: {
                synopsis: 'Unproved caller synopsis.',
                present: [{ name: 'FUTURE LABEL', card: 'unseen' }],
                mentioned: [],
              },
            },
          }),
        },
      },
      {
        id: 'world-merge-node',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'world_state.events',
            artifact: { writes: [], totalPatches: 0, totalSubjects: 0, writeErrors: [] },
          }),
        },
      },
      ...module
        .createChapterChainNodes(...args)
        .filter((node) => ['mention-ledger-node'].includes(node.id)),
    ];
  };
  return {
    ...module,
    CHAPTER_CHAIN_LOOPS: loops,
    createChapterChainNodes: mockCreateChapterChainNodes,
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof module.createStandardChapterChainNodes>
    ) => ({
      ...module.createStandardChapterChainNodes(...args),
      chain: mockCreateChapterChainNodes(...args),
      loops,
    }),
  };
});
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  registerBuiltinTools,
  resolveTaskModel,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { registerAgentIpc } from '../../main/ipc/agentIpc';
import { registerClosureChainIpc } from '../../main/ipc/closureChainIpc';
import { registerProjectIpc } from '../../main/ipc/projectIpc';
import { captureAuthorizedNativeProject } from '../../main/core/nativeProjectAuthority';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { allowPath, revokePath } from '../../main/core/pathGuard';
import { ensureProject } from '../../main/db/projectRepository';
import { closeDb, getDb, ensureMentionSignalsBasisColumn } from '../../main/db';
import {
  observeSourceLive,
  resolveProjectWorkIdentity,
  sourceLifecycleReadPort,
} from '../../main/fs/sourceObserver';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { PiGatewayServices } from '../../main/runtime/piDurable/gatewayServices';
import { createGatewayModels } from '../../main/runtime/piDurable/modelsGateway';
import {
  captureNativeManualChapterAction,
  manualChapterOperation,
} from '../../main/runtime/piDurable/nativeManualChapterAction';
import {
  readNativeManualChapterLandingDetached,
  readNativeManualChapterDetached,
  readNativeMentionByteAssemblyDetached,
} from '../../main/runtime/piDurable/nativeManualChapterRead';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '../../main/runtime/piDurable/nativeSessionPresentationWitness';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
} from '../../main/runtime/piDurable/runPlanStore';
import { captureNativeOperation } from '../../main/runtime/piDurable/nativeOperation';
import {
  _setModelConfigDirForTest,
  readModelConfigFromDisk,
  readTaskModelSlots,
} from '../../main/ipc/configIpc';
import { resolveModel } from '../../main/runtime/modelGateway/modelResolution';
class Sender extends EventEmitter {
  mainFrame = {};
  isDestroyed() {
    return false;
  }
  constructor(readonly id: number) {
    super();
  }
}
function eventFor(sender: Sender): IpcMainInvokeEvent {
  return { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent;
}
async function invoke(name: string, ...args: unknown[]) {
  const fn = fixture.handlers.get(name);
  if (!fn) throw new Error(`missing IPC ${name}`);
  return fn(...args);
}
const hosts: ClosureDialogueHost[] = [],
  roots: string[] = [],
  senders: Sender[] = [];
const ownedScenarioRuns = new Set<Promise<unknown>>();
const ownedStops = new Set<AbortController>();
const ownedAbort = () => {
  const controller = new AbortController();
  ownedStops.add(controller);
  return controller;
};
function ownScenarioRun<T>(body: () => Promise<T>): Promise<T> {
  const pending = body();
  ownedScenarioRuns.add(pending);
  // Both reactions are observed; they never replace the original promise/result.
  void pending.then(
    () => ownedScenarioRuns.delete(pending),
    () => ownedScenarioRuns.delete(pending),
  );
  return pending;
}
async function cancelOwnedScenarioRuns(
  attempt: (name: string, step: () => unknown) => Promise<unknown>,
): Promise<void> {
  if (!ownedScenarioRuns.size) return;
  for (const controller of ownedStops)
    controller.abort(new DOMException('TEST fixture cleanup', 'AbortError'));
  if (fixture.handlers.has('agent:abort-run'))
    for (const id of transcriptIds)
      await attempt('public stop before join', () =>
        invoke('agent:abort-run', eventFor(new Sender(0)), id),
      );
}
async function joinOwnedScenarioRuns(
  attempt: (name: string, step: () => unknown) => Promise<unknown>,
): Promise<void> {
  for (const pending of [...ownedScenarioRuns])
    await attempt('original scenario/native promise join', () => pending);
}
afterEach(async () => {
  const errors: unknown[] = [],
    closed: string[] = [];
  const attempt = async (name: string, step: () => unknown) => {
    try {
      await step();
      closed.push(name);
    } catch (error) {
      errors.push(error);
    }
  };
  try {
    // The actual owner Stop must precede a pending question/transport join.
    await cancelOwnedScenarioRuns(attempt);
    await joinOwnedScenarioRuns(attempt);
    if (fixture.handlers.has('project:unwatch'))
      await attempt('project unwatch', () => invoke('project:unwatch', eventFor(new Sender(0))));
    for (const sender of senders.splice(0))
      await attempt('watched sender normal destruction', () => sender.emit('destroyed'));
    for (const id of transcriptIds.splice(0))
      await attempt('transcript flush', () => flushSessionTranscript(id));
    while (hosts.length) {
      const host = hosts.pop()!;
      await attempt('native host close', () => host.close());
    }
    for (const root of roots.splice(0)) {
      await attempt('agent DB close', () => closeAgentDb(root));
      await attempt('owned path revoke', () => revokePath(root));
    }
    await attempt('registry DB close', () => closeDb());
    await attempt(
      'agent logger flush',
      () =>
        new Promise<void>((resolve, reject) =>
          agentLogger.flush((error) => (error ? reject(error) : resolve())),
        ),
    );
  } finally {
    try {
      await attempt('retained evidence', () => {
        const out = process.env.MIXED_HTTP_EVIDENCE;
        if (out) {
          mkdirSync(out, { recursive: true });
          writeFileSync(
            path.join(out, `${fixture.scenario}.json`),
            JSON.stringify(
              { records: evidence.splice(0), closed, errors: errors.map(String) },
              null,
              2,
            ),
          );
        }
      });
    } finally {
      await attempt('closed native fixture reference release', () => {
        fixture.ports = {} as NativeDialoguePorts;
        fixture.bookend = undefined;
      });
      await attempt('tool restore', () => setExecuteToolFn(undefined));
      await attempt('gateway restore', () => __clearGatewayServicesForTest());
      await attempt('profile restore', () => _setAuthorProfilePathForTest(null));
      await attempt('config restore', () => _setModelConfigDirForTest(null));
      await attempt('fetch restore', () => vi.unstubAllGlobals());
      await attempt('mock restore', () => vi.restoreAllMocks());
    }
  }
  if (errors.length)
    throw new AggregateError(errors, 'TEST native mention normal close/restoration failures');
});
import {
  qualifyMentionEpisode,
  assertMentionSnapshotCurrent,
  MentionValidationRequest,
  assertMentionScanWork,
  MENTION_SCAN_LIMITS,
  mentionRowsHash,
  readMentionCardIndex,
} from '../../main/db/mentionSourceQualification';
import {
  queryMentionLedger,
  readMentionBasisJson,
  upsertEpisodeMentions,
  degradeEpisodeMentions,
} from '../../main/db/mentionLedgerRepository';
import { recordEpisodeMentionsHandler } from '../../main/ipc/toolHandlers/mentionLedgerHandlers';
import { recordEpisodeMentionsCore } from '../../main/db/mentionLedgerMaterialize';
import {
  upsertChapterSummary,
  readChapterSummaryGeneration,
} from '../../main/db/worldStateRepository';
import { captureNativeAuthorOperation } from '../../main/runtime/piDurable/nativeOperation';
import { queryMentionsHandler } from '../../main/ipc/toolHandlers/catalogHandlers';
import type { ToolExecuteResponse } from '../../main/ipc/toolHandlers/types';
import { registry } from '../../../../agent/src/tool/registry';
import { closeDb as closeAgentDb } from '../../../../agent/src/agent/persistence';
import { flushSessionTranscript } from '../../../../agent/src/agent/session';
import { logger as agentLogger } from '../../../../agent/src/logger';
import {
  createNativeChapterOperation,
  runWithNativeChapterOperation,
} from '../../../../agent/src/nodes/native-chapter-operation';
import { fetchAmmoViaTools } from '../../../../agent/src/nodes/research-verifier';
import {
  captureNativeToolManifest,
  isNativeMentionInvocation,
} from '../../main/runtime/piDurable/nativeOperationTool';
const transcriptIds: string[] = [],
  evidence: Record<string, unknown>[] = [];
beforeEach(({ task }) => {
  fixture.scenario = `focused-${createHash('sha256').update(task.name).digest('hex').slice(0, 12)}`;
});

const originalText =
  '\uFEFF---\r\norder: 0\r\nprivate_marker: retained\r\n---\r\n\r\n# Old\r\nold prose';
const acceptedText = '# Accepted heading\n\nHero walks home. Hero greets the town.';
const originalCases = ['positive', 'zero', 'denied', 'same-version', 'deleted', 'ABA'] as const;
const failureCases = [
  'writer-rollback',
  'postwrite-cancel',
  'postwrite-source-drift',
  'progress-ack-unknown',
  'original-receipt-damage',
] as const;
async function runMentionScenario(
  scenario:
    | (typeof originalCases)[number]
    | (typeof failureCases)[number]
    | 'scan-bookend-drift'
    | 'alias-cardinality'
    | 'public-read-proof'
    | 'cold-landing-proof'
    | 'archive-mentions'
    | 'archive-ammo',
) {
  const started = Date.now(),
    milestones: { name: string; elapsedMs: number }[] = [];
  const mark = (name: string) => milestones.push({ name, elapsedMs: Date.now() - started });
  fixture.scenario = scenario;
  expect(homedir()).toBe(ownedHome);
  expect(os.homedir()).toBe(ownedHome);
  expect(path.isAbsolute(ownedHome)).toBe(true);
  const root = mkdtempSync(path.join(tmpdir(), 'mention-source-'));
  roots.push(root);
  allowPath(root);
  // Actual schema and file readers serve both the slot resolver and the gateway's
  // lexical resolveModel. No config/model identity is supplied by a fake export.
  const config = modelConfigSchema.parse({
    keys: [
      {
        id: 'owned',
        name: 'TEST offline mention model',
        protocol: 'openai-compatible',
        baseUrl: 'http://offline.invalid',
        apiKey: 'TEST-synthetic-credential',
        models: [
          {
            id: 'bounded',
            alias: 'bounded',
            capability: 'text',
            enabled: true,
            defaults: { contextWindow: 100000, maxOutputTokens: 4096 },
          },
        ],
      },
    ],
    taskModels: Object.fromEntries(
      taskModelSlotSchema.options.map((slot) => [slot, { keyId: 'owned', modelId: 'bounded' }]),
    ),
  });
  const modelDir = path.join(root, 'TEST-model-config');
  mkdirSync(path.join(modelDir, 'keys'), { recursive: true });
  const key = config.keys[0]!,
    model = key.models[0]!;
  writeFileSync(
    path.join(modelDir, 'keys/owned.yaml'),
    stringifyFlatYaml({
      id: key.id,
      name: key.name,
      protocol: key.protocol,
      baseUrl: key.baseUrl!,
      apiKey: key.apiKey!,
      'models.0.id': model.id,
      'models.0.alias': model.alias,
      'models.0.capability': model.capability,
      'models.0.enabled': model.enabled,
      'models.0.defaults.contextWindow': model.defaults!.contextWindow!,
      'models.0.defaults.maxOutputTokens': model.defaults!.maxOutputTokens!,
    }),
  );
  const slots: Record<string, string> = {};
  for (const [slot, assignment] of Object.entries(config.taskModels!)) {
    slots[`${slot}.keyId`] = assignment!.keyId;
    slots[`${slot}.modelId`] = assignment!.modelId;
  }
  writeFileSync(path.join(modelDir, 'task-models.yaml'), stringifyFlatYaml(slots));
  _setModelConfigDirForTest(modelDir);
  expect(modelConfigSchema.parse(readModelConfigFromDisk()).keys[0]).toMatchObject({
    id: 'owned',
    models: [expect.objectContaining({ id: 'bounded', enabled: true })],
  });
  expect(readTaskModelSlots()).toEqual(config.taskModels);
  expect(resolveModel({ keyId: 'owned', modelId: 'bounded' })).toMatchObject({
    keyId: 'owned',
    modelId: 'bounded',
    protocol: 'openai-compatible',
  });
  vi.stubGlobal('fetch', () => {
    throw new Error('TEST uncontrolled external fetch forbidden');
  });
  const doc = createEmptyProjectDocument('Mention source');
  Object.assign(doc, {
    asset_cards: [
      withPreWriteReadyProtagonist({
        id: 'hero',
        type: 'character',
        name: 'Hero',
        tier: 'core',
        summary: 'Calm traveler arriving in the city',
        narrative: { storyFunction: 'protagonist' },
        desireAndBottomline: { coreDesire: 'Arrive in the new city' },
        personality: { coreTraits: ['calm'] },
      }),
      { id: 'unseen', type: 'character', name: 'FUTURE LABEL' },
    ],
    creative_brief: {
      rawRequirement: 'Arrive in a new city',
      genre: 'fantasy',
      genre_tags: ['fantasy'],
      creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
    },
    world_setting: { premise: 'City' },
    outline_v2: {
      central_conflict: 'Arrive safely in the guarded city',
      main_goal: 'Enter the city',
      phases: [{ id: 'p1', title: 'Act 1', goal: 'Arrive in the city' }],
    },
    scene_graph: {
      nodes: [
        { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
      ],
      edges: [],
      lines: [],
    },
    episode_outlines: [
      {
        id: 'ep1',
        index: 0,
        title: 'Before',
        chapterId: 'one',
        core_event: 'Hero arrives in the new city',
      },
      { id: 'ep2', index: 1, title: 'Target', chapterId: 'two' },
    ],
    novel: {
      chapters: [
        {
          id: 'one',
          title: 'Before',
          sort_order: 0,
          status: 'draft',
          sections: [{ id: 'a', sort_order: 0, content_file: 'chapters/one.md' }],
        },
        {
          id: 'two',
          title: 'Target',
          sort_order: 1,
          status: 'draft',
          sections: [{ id: 'b', sort_order: 0, content_file: 'chapters/two.md' }],
        },
      ],
      story_decisions: [],
    },
  });
  mkdirSync(path.join(root, 'settings'), { recursive: true });
  writeFileSync(
    path.join(root, 'settings/writing-rules.json'),
    JSON.stringify(PRE_WRITE_READY_WRITING_RULES),
  );
  writeFileSync(path.join(root, PRE_WRITE_STYLE_MARKDOWN_PATH), PRE_WRITE_READY_STYLE_MARKDOWN);
  mkdirSync(path.join(root, 'chapters'));
  const file = path.join(root, 'chapters/one.md');
  writeFileSync(file, originalText);
  writeFileSync(path.join(root, 'chapters/two.md'), 'target');
  if (scenario === 'alias-cardinality')
    Object.assign(doc.asset_cards![0]!, {
      basics: { aliases: Array.from({ length: 65 }, (_, index) => `alias-${index}`) },
    });
  saveProject(root, doc);
  const registration = ensureProject({
    name: 'Mention source',
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  });
  doc.meta.project_id = registration.projectId;
  saveProject(root, doc);
  const projectId = registration.projectId;
  expect(path.relative(ownedHome, getDb().name).startsWith('..')).toBe(false);
  _setAuthorProfilePathForTest(path.join(root, 'profile.md'));
  registerBuiltinTools();
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  const identity = resolveProjectWorkIdentity(root);
  if (!identity.ok) throw new Error(identity.errorKind);
  const operation = manualChapterOperation(root, 'mention');
  transcriptIds.push(operation.sessionId);
  let reading = false,
    step = 0;
  let wholeBook = true;
  const facts: Record<string, unknown> = { scenario, root, operation, milestones };
  evidence.push(facts);
  mark('owned source/config ready');
  let modelCalls = 0;
  const modelInputs: unknown[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (input) => {
      modelCalls++;
      facts.modelCalls = modelCalls;
      modelInputs.push(input.payload);
      facts.modelInputs = modelInputs;
      if (
        !reading &&
        input.payload.request.messages.some(
          (m) =>
            m.role === 'system' && typeof m.content === 'string' && m.content.includes('规划审核'),
        )
      ) {
        return {
          model: 'bounded',
          text: JSON.stringify({ verdict: 'pass', summary: 'Plan reviewed', findings: [] }),
          finishReason: 'stop',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        };
      }
      if (reading) {
        step++;
        return {
          model: 'bounded',
          text: 'native read',
          finishReason: step < 3 ? 'tool_use' : 'stop',
          usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
          ...(step < 3
            ? {
                toolCalls: [
                  {
                    id: step === 1 ? 'scope' : 'mentions',
                    name: step === 1 ? 'ask_author' : 'query_mentions',
                    arguments: JSON.stringify(
                      step === 1
                        ? {
                            question: 'Scope',
                            readContextChoices: [
                              {
                                episodeId: 'ep2',
                                selection: {
                                  version: 1,
                                  hBoundary: wholeBook
                                    ? 'whole-book-author-plan'
                                    : 'target-chapter',
                                  pov: wholeBook ? 'author' : 'reader',
                                  storyTime: 0,
                                },
                              },
                            ],
                          }
                        : { episode_id: 'ep1', view: 'ledger' },
                    ),
                  },
                ],
              }
            : {}),
        };
      }
      return {
        model: 'bounded',
        text: scenario === 'zero' ? 'An empty street.' : acceptedText,
        finishReason: 'stop',
        usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
      };
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'mention-source-fixture',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  // C10 derives the runtime's project owner scope from resolveWorkIdentity.
  // Workbench identity alone does not bind native conversation ownership.
  const currentIdentity = () => {
    const actual = resolveProjectWorkIdentity(root);
    if (!actual.ok) throw new Error(actual.errorKind);
    return actual.identity;
  };
  const open = () =>
    openClosureDialogueHost({
      projectPath: root,
      gateway,
      workbenchSources: sourceLifecycleReadPort,
      resolveWorkIdentity: currentIdentity,
      resolveWorkbenchIdentity: currentIdentity,
      runBudgetPlans: createFileRunBudgetPlanStore(root, () => undefined),
    });
  let host = await open();
  hosts.push(host);
  mark('actual host open settled');
  const wire = () => {
    fixture.bookend = (input) => host.captureOriginalRequestBookendQueued(input);
    fixture.ports = {
      ...host.ports,
      prepareNativeManualChapter: async (envelope) => {
        await captureNativeManualChapterAction(envelope.request, envelope.capture);
        return host.ports.prepareNativeManualChapter!(envelope);
      },
      readNativeManualChapterLanding: async (input) => {
        try {
          return await readNativeManualChapterLandingDetached(input, DEFAULT_NATIVE_DIALOGUE_ACTOR);
        } catch (error) {
          facts.landingError = error instanceof Error ? error.stack : String(error);
          throw error;
        }
      },
      readNativeManualChapter: async (input) => {
        const op = 'author' in input ? input.author.operation : input.operation;
        const value = readNativeManualChapterDetached(
          op,
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
          'author' in input ? input.author : undefined,
        );
        if (!value) throw new Error('missing manual');
        return value;
      },
      createNativeChapterSourceValidator: (input) =>
        createNativeChapterSourceValidator({
          ...input,
          readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
          readReceipts: host.ports.readNativeOperationSourceReceipts!,
        }),
    };
  };
  wire();
  if (!fixture.runtime) {
    const module =
      await vi.importActual<typeof import('@closure/desktop-agent')>('@closure/desktop-agent');
    fixture.runtime = module.createWorkflowRuntime({
      nativeDialogue: new Proxy({} as NativeDialoguePorts, {
        get: (_, key) => fixture.ports[key as keyof NativeDialoguePorts],
      }),
      generate: async () => {
        throw new Error('second executor');
      },
    });
    registerAgentIpc(() => null);
    registerProjectIpc();
    registerClosureChainIpc(() => null, captureAuthorizedNativeProject);
  }
  expect(resolveTaskModel('writer-draft')).toMatchObject({
    keyId: 'owned',
    modelId: 'bounded',
    contextWindowTokens: 100000,
  });
  let faultApplied = false;
  const originalProgress = PiGatewayServices.prototype.recordLeafProgressQueued;
  if (['postwrite-cancel', 'postwrite-source-drift', 'progress-ack-unknown'].includes(scenario)) {
    vi.spyOn(PiGatewayServices.prototype, 'recordLeafProgressQueued').mockImplementation(
      async function (this: PiGatewayServices, input) {
        await originalProgress.call(this, input);
        if (
          input.evidence &&
          typeof input.evidence === 'object' &&
          !Array.isArray(input.evidence) &&
          input.evidence.kind === 'native-mention-byte-assembly'
        ) {
          expect(faultApplied).toBe(false);
          faultApplied = true;
          facts.progressReceipt = input.evidence;
          if (scenario === 'postwrite-cancel')
            facts.cancellation = await host.ports.cancelNativeOperation!({
              operation,
              reason: 'TEST cancellation after actual registry commit',
            });
          if (scenario === 'postwrite-source-drift')
            writeFileSync(file, 'TEST changed after actual registry commit');
          if (scenario === 'progress-ack-unknown')
            throw new Error('TEST mention progress acknowledgement failed after actual save');
        }
      },
    );
  }
  setExecuteToolFn(async (id, params, ctx) => {
    if (id === 'record_episode_mentions' && scenario === 'writer-rollback') {
      expect(faultApplied).toBe(false);
      faultApplied = true;
      getDb().exec(
        "CREATE TEMP TRIGGER native_mention_rollback BEFORE INSERT ON closure_mention_signals BEGIN SELECT RAISE(ABORT, 'TEST native mention rollback'); END",
      );
      try {
        return await handleToolExecute({
          toolId: id,
          params: params as Record<string, unknown>,
          ...ctx,
        });
      } finally {
        getDb().exec('DROP TRIGGER native_mention_rollback');
      }
    }
    return handleToolExecute({ toolId: id, params: params as Record<string, unknown>, ...ctx });
  });
  const sender = new Sender(978);
  senders.push(sender);
  const event = eventFor(sender);
  await invoke('project:watch', event, root);
  const pending = ownScenarioRun(
    () =>
      invoke('closure:run-chapter-chain', event, {
        actionId: 'mention',
        projectPath: root,
        episodeId: 'ep1',
        chapterId: 'one',
        chapterBrief: { goal: 'Arrive', tone: 'tense' },
      }) as Promise<RunChapterChainSummary>,
  );
  mark('actual IPC original started');
  let settled = false;
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await vi.waitFor(
    async () => {
      if (settled) throw new Error(JSON.stringify(await pending));
      expect(
        (
          await host.ports.readNativeWorkbench!({
            projectPath: root,
            sessionId: operation.sessionId,
          })
        )?.question,
      ).toBeDefined();
    },
    { timeout: 10000 },
  );
  const authority = await host.ports.readNativeWorkbench!({
    projectPath: root,
    sessionId: operation.sessionId,
  });
  await host.ports.answerNativeWorkbenchExecution!({
    projectPath: root,
    sessionId: operation.sessionId,
    id: 'mention-answer',
    questionId: authority!.question!.id,
    text: 'allow',
    allow: scenario !== 'denied',
    scope: scenario === 'denied' ? undefined : authority!.question!.proposedScope,
    expectedRevision: authority!.revision,
  });
  await fixture.runtime.refreshWorkbenchAuthority(operation.sessionId);
  fixture.runtime.resolveQuestion(
    operation.sessionId,
    `workbench-execution:${authority!.question!.id}`,
    { kind: 'write', text: 'allow' },
  );
  mark('actual author answer returned');
  const landed = await pending;
  mark('actual IPC original settled');
  facts.landed = landed;
  if (scenario === 'denied') {
    expect(readFileSync(file, 'utf8')).toBe(originalText);
    expect(readMentionBasisJson(projectId, 'ep1')).toBeNull();
    return;
  }
  if (scenario === 'alias-cardinality') {
    expect(readMentionBasisJson(projectId, 'ep1')).toBeNull();
    const native = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      expect(
        native
          .prepare(
            "SELECT status,evidence_json FROM closure_pi_occurrences WHERE tool_id='record_episode_mentions'",
          )
          .all(),
      ).toEqual([{ status: 'unknown', evidence_json: null }]);
    } finally {
      native.close();
    }
    expect(modelCalls).toBe(2);
    return;
  }
  if (
    failureCases.includes(scenario as (typeof failureCases)[number]) &&
    scenario !== 'original-receipt-damage'
  ) {
    expect(faultApplied).toBe(true);
    facts.rawBasis = readMentionBasisJson(projectId, 'ep1');
    // Real chapter landing precedes the derivative. No native success is inferred
    // from its file, the existing current rows, or a successful model response.
    expect(readFileSync(file, 'utf8')).toContain(
      scenario === 'postwrite-source-drift' ? 'TEST changed' : acceptedText,
    );
    const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const occurrences = db
        .prepare(
          "SELECT occurrence_key,params_hash,manifest_revision,status,evidence_json,result_json FROM closure_pi_occurrences WHERE tool_id='record_episode_mentions'",
        )
        .all() as {
        occurrence_key: string;
        params_hash: string;
        manifest_revision: string;
        status: string;
        evidence_json: string | null;
        result_json: string | null;
      }[];
      expect(occurrences).toHaveLength(1);
      const occurrence = occurrences[0]!;
      facts.failedOccurrence = occurrence;
      expect(occurrence.status).toBe('unknown');
      const receiptInput = {
        operation,
        occurrenceKey: occurrence.occurrence_key,
        paramsHash: occurrence.params_hash,
        manifestRevision: occurrence.manifest_revision,
      };
      if (scenario === 'writer-rollback') {
        expect(readMentionBasisJson(projectId, 'ep1')).toBeNull();
        expect(queryMentionLedger(projectId, { episodeId: 'ep1' })).toEqual([]);
        expect(occurrence.evidence_json).toBeNull();
      } else {
        expect(readMentionBasisJson(projectId, 'ep1')).toBeTruthy();
        expect(JSON.parse(occurrence.evidence_json!)).toEqual(facts.progressReceipt);
      }
      const callsBefore = modelCalls;
      for (let read = 0; read < 2; read++) {
        if (scenario === 'postwrite-cancel')
          await expect(host.ports.readNativeMentionByteAssembly!(receiptInput)).rejects.toThrow(
            /cancelled|native-ledger-original-current-authority-required/,
          );
        else if (scenario === 'postwrite-source-drift')
          await expect(host.ports.readNativeMentionByteAssembly!(receiptInput)).rejects.toThrow(
            'native-ledger-accepted-source-changed',
          );
        else expect(await host.ports.readNativeMentionByteAssembly!(receiptInput)).toBeUndefined();
      }
      // The real reduced chain still runs its director preparation, then the
      // exact draft node. Readback must add neither another step nor a replay.
      expect(modelCalls).toBe(callsBefore);
      expect(callsBefore).toBe(2);
      expect(
        (await qualifyMentionEpisode(projectId, root, 'ep1', new AbortController().signal))
          .nativeCompletion,
      ).toBe('unverified');
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM closure_pi_occurrences WHERE tool_id='record_episode_mentions'",
          )
          .get(),
      ).toEqual({ n: 1 });
    } finally {
      db.close();
    }
    return;
  }
  expect(landed.chapterPersisted, JSON.stringify(landed)).toBe(true);
  const raw = readMentionBasisJson(projectId, 'ep1');
  expect(raw, JSON.stringify(landed)).toBeTruthy();
  const rows = queryMentionLedger(projectId, { episodeId: 'ep1' });
  if (scenario === 'zero') expect(rows).toEqual([]);
  else
    expect(rows).toEqual([
      expect.objectContaining({
        entryId: 'hero',
        presence: 'mentioned',
        coarseCount: 2,
        declared: 0,
        presenceShot: 0,
        planLinked: 0,
        stateChanged: 0,
        source: 'conservative',
      }),
    ]);
  const signal = ownedAbort().signal;
  const qualified = await qualifyMentionEpisode(projectId, root, 'ep1', signal);
  facts.qualified = qualified;
  facts.rawBasis = raw;
  expect(qualified).toMatchObject({
    byteAssembly: 'current',
    historicalQualification: 'unverified',
    nativeCompletion: 'confirmed',
  });
  const basis = JSON.parse(raw!);
  const receiptInput = {
    operation,
    occurrenceKey: basis.native.occurrenceKey,
    paramsHash: basis.native.paramsHash,
    manifestRevision: basis.native.manifestRevision,
  };
  const originalReceipt = await host.ports.readNativeMentionByteAssembly!(receiptInput);
  expect(originalReceipt).toEqual(qualified.nativeReceipt);
  expect(originalReceipt).toEqual({
    kind: 'native-mention-byte-assembly',
    version: 1,
    operation,
    occurrenceKey: basis.native.occurrenceKey,
    toolId: 'record_episode_mentions',
    paramsHash: basis.native.paramsHash,
    manifestRevision: basis.native.manifestRevision,
    projectId,
    episodeId: 'ep1',
    generation: basis.generation,
    recipe: 'mention.coarse-accepted-bytes.v1',
    basisSha256: createHash('sha256').update(raw!, 'utf8').digest('hex'),
    rowsSha256: basis.rowsSha256,
    signalsSha256: basis.signalsSha256,
  });
  const nativeDb = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    const occurrence = nativeDb
      .prepare(
        'SELECT status,evidence_json,result_json FROM closure_pi_occurrences WHERE occurrence_key=?',
      )
      .get(basis.native.occurrenceKey) as {
      status: string;
      evidence_json: string;
      result_json: string;
    };
    expect(occurrence.status).toBe('confirmed');
    expect(JSON.parse(occurrence.evidence_json)).toEqual(originalReceipt);
    expect(JSON.parse(occurrence.result_json).metadata.nativeMentionByteAssembly).toEqual(
      originalReceipt,
    );
  } finally {
    nativeDb.close();
  }
  if (scenario === 'scan-bookend-drift') {
    const db = getDb(),
      prepare = db.prepare.bind(db);
    let mutated = false;
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      const statement = prepare(sql);
      if (
        sql ===
        'SELECT signals FROM closure_mention_signals WHERE project_id = ? AND episode_id = ?'
      ) {
        const get = statement.get.bind(statement);
        statement.get = ((...args: unknown[]) => {
          const result = get(...args);
          mutated = true;
          writeFileSync(file, 'changed after the full bounded scan');
          return result;
        }) as typeof statement.get;
      }
      return statement;
    }) as typeof db.prepare);
    try {
      expect(() =>
        assertMentionSnapshotCurrent(projectId, root, 'ep1', raw!, signal, originalReceipt),
      ).toThrow('mention-source-changed');
      expect(mutated).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect((await qualifyMentionEpisode(projectId, root, 'ep1', signal)).byteAssembly).toBe(
      'stale',
    );
    return;
  }
  if (scenario === 'original-receipt-damage') {
    // Changes affect only the owned original native evidence. The current registry
    // rows remain valid and cannot manufacture a replacement historical receipt.
    await invoke('project:unwatch', eventFor(new Sender(0)));
    await hosts.pop()!.close();
    const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
    const saved = db
      .prepare('SELECT * FROM closure_pi_occurrences WHERE occurrence_key=?')
      .get(basis.native.occurrenceKey) as Record<string, unknown>;
    const read = () => host.ports.readNativeMentionByteAssembly!(receiptInput);
    const negatives: string[] = [];
    try {
      for (const status of ['unknown', 'failed-no-effect', 'dispatching']) {
        db.prepare('UPDATE closure_pi_occurrences SET status=? WHERE occurrence_key=?').run(
          status,
          basis.native.occurrenceKey,
        );
        expect(await read()).toBeUndefined();
        negatives.push(status);
      }
      db.prepare('UPDATE closure_pi_occurrences SET status=? WHERE occurrence_key=?').run(
        saved.status,
        basis.native.occurrenceKey,
      );
      const mutations: Record<string, unknown>[] = [
        { projectId: 'foreign' },
        { episodeId: 'foreign' },
        { generation: '00000000-0000-4000-8000-000000000000' },
        { recipe: 'unapproved' },
        { basisSha256: '0'.repeat(64) },
        { rowsSha256: '0'.repeat(64) },
        { signalsSha256: '0'.repeat(64) },
        { paramsHash: '0'.repeat(64) },
        { manifestRevision: 'foreign' },
        { occurrenceKey: 'foreign' },
        { operation: { ...operation, originalRequestId: 'foreign' } },
        { extra: 'forbidden' },
      ];
      for (const mutation of mutations) {
        db.prepare('UPDATE closure_pi_occurrences SET evidence_json=? WHERE occurrence_key=?').run(
          JSON.stringify({ ...originalReceipt, ...mutation }),
          basis.native.occurrenceKey,
        );
        await expect(read()).rejects.toThrow();
        negatives.push(`evidence:${Object.keys(mutation)[0]}`);
      }
      db.prepare('UPDATE closure_pi_occurrences SET evidence_json=? WHERE occurrence_key=?').run(
        saved.evidence_json,
        basis.native.occurrenceKey,
      );
      for (const [column, value] of [
        ['result_json', null],
        ['result_json', '{}'],
        ['authority_json', '{}'],
        ['params_hash', '0'.repeat(64)],
        ['manifest_revision', 'foreign'],
        ['tool_id', 'chapter_read'],
      ] as const) {
        db.prepare(`UPDATE closure_pi_occurrences SET ${column}=? WHERE occurrence_key=?`).run(
          value,
          basis.native.occurrenceKey,
        );
        await expect(read()).rejects.toThrow();
        negatives.push(column);
        db.prepare(`UPDATE closure_pi_occurrences SET ${column}=? WHERE occurrence_key=?`).run(
          saved[column],
          basis.native.occurrenceKey,
        );
      }
      expect(
        await host.ports.readNativeMentionByteAssembly!({
          ...receiptInput,
          occurrenceKey: 'missing',
        }),
      ).toBeUndefined();
      await expect(
        host.ports.readNativeMentionByteAssembly!({ ...receiptInput, paramsHash: '0'.repeat(64) }),
      ).rejects.toThrow();
      expect(await read()).toEqual(originalReceipt);
      expect(modelCalls).toBe(2);
      expect(readMentionBasisJson(projectId, 'ep1')).toBe(raw);
      expect(queryMentionLedger(projectId, { episodeId: 'ep1' })).toEqual(rows);
      facts.readonlyNegatives = negatives;
    } finally {
      db.close();
    }
    return;
  }
  if (scenario === 'same-version') {
    const projectFile = path.join(root, 'project.yaml');
    const original = readFileSync(projectFile, 'utf8');
    writeFileSync(projectFile, original.replace('FUTURE LABEL', 'FUTURE RENAMED'));
    expect((await qualifyMentionEpisode(projectId, root, 'ep1', signal)).byteAssembly).toBe(
      'stale',
    );
    return;
  }
  if (scenario === 'deleted') {
    unlinkSync(file);
    expect((await qualifyMentionEpisode(projectId, root, 'ep1', signal)).byteAssembly).toBe(
      'stale',
    );
    return;
  }
  if (scenario === 'ABA') {
    const original = readFileSync(file);
    writeFileSync(file, 'replacement');
    writeFileSync(file, original);
    expect(readFileSync(file)).toEqual(original);
    expect((await qualifyMentionEpisode(projectId, root, 'ep1', signal)).byteAssembly).toBe(
      'stale',
    );
    return;
  }
  const guarded = await recordEpisodeMentionsHandler({
    projectDir: root,
    sessionId: 'forged',
    abort: signal,
    params: {
      episodeId: 'ep1',
      draftText: 'FUTURE LABEL',
      declaration: {
        present: [{ name: 'FUTURE LABEL', card: 'unseen' }],
        mentioned: [],
        synopsis: 'Forged',
      },
      plannedAssetRefs: ['unseen'],
    },
  });
  expect(guarded.metadata?.ok).toBe(false);
  expect(readMentionBasisJson(projectId, 'ep1')).toBe(raw);
  expect(queryMentionLedger(projectId, { episodeId: 'ep1' })).toEqual(rows);
  // Whole cold proof: close the actual owner, then use the real detached
  // registry ports. No reopened host/fence/recovery hides a cold consumer write.
  await invoke('project:unwatch', eventFor(new Sender(0)));
  await hosts.pop()!.close();
  const nativeFile = path.join(root, '.closure/runtime/pi-durable.sqlite');
  const snapshotNative = () => {
    const db = new Database(nativeFile, { readonly: true, fileMustExist: true });
    try {
      return (
        db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
          name: string;
        }[]
      ).map(({ name }) => [
        name,
        db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all(),
      ]);
    } finally {
      db.close();
    }
  };
  const beforeCold = snapshotNative(),
    callsBeforeCold = modelCalls;
  const registryChanges = getDb().prepare('SELECT total_changes() AS n').get();
  const oldPorts = fixture.ports;
  fixture.ports = {
    readNativeManualChapter: async (input) => {
      const op = 'author' in input ? input.author.operation : input.operation;
      const v = readNativeManualChapterDetached(
        op,
        DEFAULT_NATIVE_DIALOGUE_ACTOR,
        'author' in input ? input.author : undefined,
      );
      if (!v) throw new Error('native-manual-chapter-history-unavailable');
      return v;
    },
    readNativeManualChapterLanding: async (input) =>
      readNativeManualChapterLandingDetached(input, DEFAULT_NATIVE_DIALOGUE_ACTOR),
    readNativeMentionByteAssembly: async (input) =>
      readNativeMentionByteAssemblyDetached(input, DEFAULT_NATIVE_DIALOGUE_ACTOR),
  } as NativeDialoguePorts;
  expect(await fixture.ports.readNativeMentionByteAssembly!(receiptInput)).toEqual(originalReceipt);
  const cold = await qualifyMentionEpisode(projectId, root, 'ep1', signal);
  facts.cold = cold;
  mark('whole detached cold proof settled');
  expect(cold, JSON.stringify(cold)).toMatchObject({
    byteAssembly: 'current',
    nativeCompletion: 'confirmed',
    nativeReceipt: originalReceipt,
  });
  expect(snapshotNative()).toEqual(beforeCold);
  expect(modelCalls).toBe(callsBeforeCold);
  expect(getDb().prepare('SELECT total_changes() AS n').get()).toEqual(registryChanges);
  if (scenario === 'cold-landing-proof') {
    // Count only this owned readonly snapshot's original packet reads. The old
    // landing path decoded the identical packet three times in this snapshot.
    const { readNativeManualChapterLandingInTx } = await import(
      '../../main/runtime/piDurable/nativeManualChapterLanding'
    );
    const view = readNativeManualChapterDetached(operation, DEFAULT_NATIVE_DIALOGUE_ACTOR)!;
    const artifacts = (view.checkpoint!.snapshot as { artifacts: Record<string, unknown> })
      .artifacts;
    const candidate = artifacts.chapter_accept as {
      chapterId: string;
      runId: string;
      candidate: string;
      storyDecisions?: unknown[];
    };
    const params = {
      chapterId: candidate.chapterId,
      runId: candidate.runId,
      candidate: candidate.candidate,
      ...(candidate.storyDecisions?.length ? { storyDecisions: candidate.storyDecisions } : {}),
      ...(view.createPlan ? { createPlan: view.createPlan, episodeId: 'ep1' } : {}),
    };
    const snapshot = new Database(nativeFile, { readonly: true, fileMustExist: true });
    let packetReads = 0;
    try {
      snapshot.exec('BEGIN');
      const tx = {
        getSync: (sql: string, ...args: unknown[]) => {
          if (sql === 'SELECT record FROM entries WHERE id=?') packetReads++;
          return snapshot.prepare(sql).get(...args);
        },
        allSync: (sql: string, ...args: unknown[]) => snapshot.prepare(sql).all(...args),
      } as Parameters<typeof readNativeManualChapterLandingInTx>[0];
      expect(
        readNativeManualChapterLandingInTx(
          tx,
          { author: view.author, params },
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
        ),
      ).toBeDefined();
      expect(packetReads).toBe(1);
      facts.landingOriginalPacketReads = packetReads;
    } finally {
      snapshot.close();
    }
    const db = new Database(nativeFile);
    const saved = db
      .prepare("SELECT * FROM closure_pi_occurrences WHERE tool_id='accept_chapter_candidate'")
      .get() as Record<string, unknown>;
    const producer = JSON.parse(
      JSON.parse(String(saved.authority_json)).revisions['closure.native-tool-producer'],
    );
    const binding = db
      .prepare(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      )
      .get(producer.conversationId, operation.originalRequestId) as { binding_json: string };
    expect(binding).toBeDefined();
    const faults: string[] = [];
    try {
      for (const [column, value] of [
        ['status', 'unknown'],
        ['evidence_json', '{}'],
        ['result_json', '{}'],
        ['manifest_revision', 'foreign'],
      ] as const) {
        db.prepare(`UPDATE closure_pi_occurrences SET ${column}=? WHERE occurrence_key=?`).run(
          value,
          saved.occurrence_key,
        );
        try {
          const denied = await qualifyMentionEpisode(projectId, root, 'ep1', signal);
          expect(denied.byteAssembly).not.toBe('current');
          expect(denied.nativeCompletion).toBe('unverified');
          faults.push(column);
        } finally {
          db.prepare(`UPDATE closure_pi_occurrences SET ${column}=? WHERE occurrence_key=?`).run(
            saved[column],
            saved.occurrence_key,
          );
        }
      }
      const authority = JSON.parse(String(saved.authority_json));
      authority.revisions['closure.native-tool-producer'] = JSON.stringify({
        ...producer,
        lineage: [{ ...operation, sessionId: 'foreign-lineage' }],
      });
      db.prepare('UPDATE closure_pi_occurrences SET authority_json=? WHERE occurrence_key=?').run(
        JSON.stringify(authority),
        saved.occurrence_key,
      );
      try {
        expect(await qualifyMentionEpisode(projectId, root, 'ep1', signal)).toMatchObject({
          byteAssembly: 'stale',
          reason: expect.stringContaining('native-operation-source-lineage-mismatch'),
        });
        faults.push('damaged-own-lineage-not-hidden');
      } finally {
        db.prepare('UPDATE closure_pi_occurrences SET authority_json=? WHERE occurrence_key=?').run(
          saved.authority_json,
          saved.occurrence_key,
        );
      }
      const damaged = JSON.parse(binding.binding_json);
      damaged.runBudget.ceilingTokens--;
      db.prepare(
        'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
      ).run(JSON.stringify(damaged), producer.conversationId, operation.originalRequestId);
      try {
        expect((await qualifyMentionEpisode(projectId, root, 'ep1', signal)).byteAssembly).toBe(
          'stale',
        );
        faults.push('original-budget-domain');
      } finally {
        db.prepare(
          'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
        ).run(binding.binding_json, producer.conversationId, operation.originalRequestId);
      }
      expect(await qualifyMentionEpisode(projectId, root, 'ep1', signal)).toMatchObject({
        byteAssembly: 'current',
        nativeCompletion: 'confirmed',
        nativeReceipt: originalReceipt,
      });
      expect(snapshotNative()).toEqual(beforeCold);
      expect(modelCalls).toBe(callsBeforeCold);
      expect(getDb().prepare('SELECT total_changes() AS n').get()).toEqual(registryChanges);
      facts.coldLandingNegatives = faults;
      mark('actual cold original-negative proofs settled');
    } finally {
      db.close();
    }
    return;
  }
  // A new explicit native read turn below needs its real owner. Open only after
  // the detached whole-proof/unchanged-persistence assertion above has completed.
  fixture.ports = oldPorts;
  host = await open();
  hosts.push(host);
  wire();
  await invoke('project:watch', event, root);
  const db = getDb();
  const request = new MentionValidationRequest();
  assertMentionSnapshotCurrent(projectId, root, 'ep1', raw!, signal, originalReceipt, request);
  // Exhaust the remaining body allowance. A second unchanged witness must not
  // scan again, but still checks files/products/original receipt at its bookend.
  request.consume(
    'body-code-units',
    MENTION_SCAN_LIMITS.bodyCodeUnits -
      (scenario === 'zero' ? 'An empty street.' : acceptedText).length,
    MENTION_SCAN_LIMITS.bodyCodeUnits,
  );
  assertMentionSnapshotCurrent(projectId, root, 'ep1', raw!, signal, originalReceipt, request);
  if (scenario === 'positive') {
    db.prepare(
      'UPDATE closure_mention SET coarse_count=99 WHERE project_id=? AND episode_id=?',
    ).run(projectId, 'ep1');
    expect(await qualifyMentionEpisode(projectId, root, 'ep1', signal)).toMatchObject({
      byteAssembly: 'stale',
      reason: 'mention-generation-changed',
    });
    db.prepare('UPDATE closure_mention SET coarse_count=2 WHERE project_id=? AND episode_id=?').run(
      projectId,
      'ep1',
    );
    db.prepare(
      'UPDATE closure_mention_signals SET signals=? WHERE project_id=? AND episode_id=?',
    ).run('[{"kind":"new_face","name":"forged"}]', projectId, 'ep1');
    expect(await qualifyMentionEpisode(projectId, root, 'ep1', signal)).toMatchObject({
      byteAssembly: 'stale',
      reason: 'mention-generation-changed',
    });
    db.prepare(
      'UPDATE closure_mention_signals SET signals=? WHERE project_id=? AND episode_id=?',
    ).run('[]', projectId, 'ep1');
    db.prepare(
      'UPDATE closure_mention_signals SET basis_json=? WHERE project_id=? AND episode_id=?',
    ).run(
      raw!.replace('mention.coarse-accepted-bytes.v1', 'mention.unapproved.v2'),
      projectId,
      'ep1',
    );
    expect((await qualifyMentionEpisode(projectId, root, 'ep1', signal)).byteAssembly).toBe(
      'stale',
    );
    db.prepare(
      'UPDATE closure_mention_signals SET basis_json=? WHERE project_id=? AND episode_id=?',
    ).run(raw, projectId, 'ep1');
    expect((await qualifyMentionEpisode(projectId, root, 'ep1', signal)).byteAssembly).toBe(
      'current',
    );
    db.exec(
      "CREATE TEMP TRIGGER mention_fixture_rollback BEFORE INSERT ON closure_mention_signals BEGIN SELECT RAISE(ABORT, 'mention-fixture-rollback'); END",
    );
    try {
      expect(() => upsertEpisodeMentions(projectId, 'ep1', [], [], raw!)).toThrow(
        'mention-fixture-rollback',
      );
    } finally {
      db.exec('DROP TRIGGER mention_fixture_rollback');
    }
    expect(readMentionBasisJson(projectId, 'ep1')).toBe(raw);
    expect(queryMentionLedger(projectId, { episodeId: 'ep1' })).toEqual(rows);
    expect((await qualifyMentionEpisode(projectId, root, 'ep1', signal)).byteAssembly).toBe(
      'current',
    );
    // There is no current-generation conversion for full historical channels.
    upsertEpisodeMentions(
      projectId,
      'legacy',
      rows.map((row) => ({ ...row, source: 'full' as const, declared: 1 })),
      [],
    );
    expect(await qualifyMentionEpisode(projectId, root, 'legacy', signal)).toMatchObject({
      byteAssembly: 'unverified',
      reason: 'mention-producer-basis-missing',
    });
    expect(readMentionBasisJson(projectId, 'legacy')).toBeNull();
    const other = ensureProject({
      name: 'Other',
      type: 'novel',
      localFingerprint: path.join(root, 'other'),
    });
    upsertEpisodeMentions(other.projectId, 'ep1', rows, [], raw!);
    expect(await qualifyMentionEpisode(other.projectId, root, 'ep1', signal)).toMatchObject({
      byteAssembly: 'stale',
      reason: 'mention-basis-work-mismatch',
    });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(qualifyMentionEpisode(projectId, root, 'ep1', cancelled.signal)).rejects.toThrow();
    await expect(
      recordEpisodeMentionsCore(projectId, root, 'ep1', { draftText: 'forged' }),
    ).rejects.toThrow('mention-native-generation-replacement-required');
  }
  reading = true;
  for (const plan of scenario === 'public-read-proof' || scenario.startsWith('archive-')
    ? [true]
    : [true, false]) {
    wholeBook = plan;
    step = 0;
    const readOp = {
      projectPath: root,
      sessionId: `mention-reader-${plan}`,
      originalRequestId: `mention-read-${plan}`,
    };
    const specs = [
      { id: 'ask_author', description: 'scope', parametersJson: { type: 'object' } },
      { id: 'query_mentions', description: 'mentions', parametersJson: { type: 'object' } },
    ];
    const capture = captureNativeAuthorOperation(
      { projectPath: root, permissionMode: 'discussion', tools: specs, roleToolCandidates: {} },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1000000 }),
    );
    let output: ToolExecuteResponse | undefined;
    let callbackError: unknown;
    await ownScenarioRun(() =>
      host.ports.runNativeTurn(
        {
          projectPath: root,
          sessionId: readOp.sessionId,
          requestId: readOp.originalRequestId,
          userContent: 'Read mentions.',
          permissionMode: 'discussion',
          modelRef: { keyId: 'owned', modelId: 'bounded' },
          tools: specs,
          operationCapture: capture,
          runPlan: { planId: 'owned' },
          maxRounds: 4,
          abort: signal,
          onEvent: () => undefined,
        },
        async (call) => {
          try {
            const occurrence = {
              kind: 'live-tool' as const,
              sourceMessageId: call.sourceMessageId,
              callId: call.callId,
              callIndex: call.callIndex,
              toolName: call.toolName,
            };
            if (call.toolName === 'ask_author') {
              const q = await host.ports.publishNativeReadContextQuestion!({
                operation: readOp,
                toolOccurrence: occurrence,
                params: call.args,
                questionId: 'mention-scope',
                choices: (call.args as { readContextChoices: never }).readContextChoices,
              });
              const answer = {
                kind: 'candidate' as const,
                index: 0,
                text: q.candidates[0]!.headline,
              };
              await host.ports.answerNativeReadContextQuestion!({
                projectPath: root,
                sessionId: readOp.sessionId,
                ref: q.ref,
                answer,
              });
              return { output: 'selected', metadata: { authorAnswer: answer } };
            }
            const tool = registry.get(call.toolName)!;
            output = await tool.execute(tool.parameters.parse(call.args), {
              projectPath: root,
              sessionId: readOp.sessionId,
              abort: signal,
              nativeTurnReference: {
                sessionId: readOp.sessionId,
                originalRequestId: readOp.originalRequestId,
                toolOccurrence: occurrence,
              },
            });
            if (plan) {
              const resolved = await host.ports.readNativeReadContext!({
                ...readOp,
                source: 'ordinary',
                episodeId: 'ep2',
                toolOccurrence: occurrence,
              });
              if (resolved.status !== 'qualified') throw new Error('actual native scope missing');
              const ctx = {
                params: { episode_id: 'ep1', view: 'ledger' },
                projectDir: root,
                sessionId: readOp.sessionId,
                abort: signal,
                readContext: resolved.context,
                validateReadContext: async () => {
                  const current = await host.ports.readNativeReadContext!({
                    ...readOp,
                    source: 'ordinary',
                    episodeId: 'ep2',
                    toolOccurrence: occurrence,
                    expectedContextSha256: resolved.context.contextSha256,
                  });
                  if (current.status !== 'qualified') throw new Error('native context changed');
                },
              };
              expect(output.metadata, JSON.stringify(output.metadata)).toMatchObject({
                historicalQualification: 'unverified',
                mentionSourceQualifications: [
                  expect.objectContaining({ episodeId: 'ep1', byteAssembly: 'current' }),
                ],
              });
              expect(
                (await queryMentionsHandler({ ...ctx, params: { view: 'gap_stats' } })).metadata
                  ?.ok,
              ).toBe(false);
              if (scenario === 'archive-mentions' || scenario === 'archive-ammo') {
                // This exercises genuine producer metadata/guards inside the existing real native
                // mention fixture. It does not assert a persisted complete research manifest.
                const native = createNativeChapterOperation({
                  ports: fixture.ports,
                  projectPath: root,
                  parentSessionId: readOp.sessionId,
                  artifacts: {},
                  resuming: false,
                  control: {
                    abort: signal,
                    readContext: resolved.context,
                    original: {
                      sessionId: readOp.sessionId,
                      originalRequestId: readOp.originalRequestId,
                      toolOccurrence: occurrence,
                    },
                  },
                });
                native.beginResearchArchiveCapture();
                const captures = vi.spyOn(native, 'recordResearchArchiveRead');
                if (scenario === 'archive-mentions') {
                  const all = { ...ctx, params: { view: 'ledger' } };
                  const first = await runWithNativeChapterOperation(native, () =>
                    queryMentionsHandler(all),
                  );
                  expect(first.metadata).toMatchObject({ nativeCompletion: 'confirmed', count: 1 });
                  expect(first.metadata).toHaveProperty('researchArchiveRead');
                  const assertSelection = captures.mock.calls[0]![1];
                  writeFileSync(
                    path.join(root, 'unconsumed.md'),
                    'An unrelated file is not a source of this read.',
                  );
                  expect(assertSelection).not.toThrow();
                  expect(
                    (await queryMentionsHandler({ ...all })).metadata?.researchArchiveRead,
                  ).toEqual(first.metadata?.researchArchiveRead);
                  upsertEpisodeMentions(projectId, 'new-matching-episode', rows, []);
                  expect(assertSelection).toThrow('archive-mention-selection-changed');
                  expect((await queryMentionsHandler({ ...all })).metadata).not.toHaveProperty(
                    'researchArchiveRead',
                  );
                  const selected = await runWithNativeChapterOperation(native, () =>
                    queryMentionsHandler(ctx),
                  );
                  expect(selected.metadata).toHaveProperty('researchArchiveRead');
                  const assertSource = captures.mock.calls.at(-1)![1];
                  writeFileSync(file, 'Changed accepted original after producer qualification.');
                  expect(assertSource).toThrow(
                    /mention-source-changed|native-ledger-accepted-source-changed/,
                  );
                } else {
                  const observed = observeSourceLive(root, {
                    work: identity.identity,
                    domain: 'chapter-file',
                    sourceId: 'one',
                  });
                  if (!observed.ok) throw new Error(observed.message);
                  const summary = chapterStateSummarySchema.parse({
                    episodeId: 'ep1',
                    episodeIndex: 0,
                    storyTimeStart: -4,
                    storyTimeEnd: -3,
                    synopsis:
                      'A source-qualified test time window, not a native model-completion assertion.',
                    truncated: false,
                  });
                  const publish = () =>
                    upsertChapterSummary(projectId, {
                      episodeId: 'ep1',
                      episodeIndex: 0,
                      storyTimeEnd: -3,
                      summary,
                      tokenEstimate: 1,
                      truncated: false,
                      patchRowidHigh: 0,
                      basis: { sourceRefs: [observed.observation.ref] },
                    });
                  publish();
                  const input = {
                    episodeId: 'ep2',
                    chapterBrief: {},
                    brief: {
                      entries: [],
                      issues: [],
                      execution_plan: [],
                      deviations: [],
                      plan: 'No dependency citations.',
                    },
                    sceneGraph: {
                      nodes: [{ id: 'ammo-anchor', episodeId: 'ep2', storyTime: 0 }],
                      edges: [],
                      lines: [],
                    },
                    episodeOutlines: doc.episode_outlines,
                  };
                  const ammo = await runWithNativeChapterOperation(native, () =>
                    fetchAmmoViaTools(root, input),
                  );
                  expect(ammo.degradedReasons).toEqual([]);
                  expect(ammo.intervals).toEqual([
                    expect.objectContaining({ entryId: 'hero', storyTimeGap: 3, basis: 'mention' }),
                  ]);
                  expect(captures.mock.calls.map(([read]) => read.toolId)).toEqual([
                    'query_mentions',
                    'query_chapter_summary',
                    'query_world_slice',
                    'query_arc',
                  ]);
                  for (const [, assertCurrent] of captures.mock.calls)
                    expect(assertCurrent).not.toThrow();
                  const assertWindow = captures.mock.calls.find(
                    ([read]) => read.toolId === 'query_chapter_summary',
                  )![1];
                  summary.synopsis =
                    'Changed actual summary generation, absent from the brief prose.';
                  publish();
                  expect(assertWindow).toThrow();
                }
                return output;
              }
              if (scenario === 'public-read-proof') {
                const recent = await queryMentionsHandler({ ...ctx, params: { view: 'signals' } });
                const unrelated = await queryMentionsHandler({
                  ...ctx,
                  params: { view: 'signals', episode_id: 'unrelated-not-returned' },
                });
                expect(unrelated.metadata?.ok).toBe(true);
                expect(unrelated.metadata?.mentionSourceQualifications).toEqual(
                  recent.metadata?.mentionSourceQualifications,
                );
                const native = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
                try {
                  const row = native
                    .prepare(
                      'SELECT status,evidence_json FROM closure_pi_occurrences WHERE occurrence_key=?',
                    )
                    .get(basis.native.occurrenceKey) as { status: string; evidence_json: string };
                  for (const fault of ['missing', 'nonconfirmed', 'mutated'] as const) {
                    if (fault === 'missing')
                      native
                        .prepare(
                          'UPDATE closure_pi_occurrences SET occurrence_key=? WHERE occurrence_key=?',
                        )
                        .run('TEST temporarily hidden original', basis.native.occurrenceKey);
                    if (fault === 'nonconfirmed')
                      native
                        .prepare(
                          'UPDATE closure_pi_occurrences SET status=? WHERE occurrence_key=?',
                        )
                        .run('unknown', basis.native.occurrenceKey);
                    if (fault === 'mutated')
                      native
                        .prepare(
                          'UPDATE closure_pi_occurrences SET evidence_json=? WHERE occurrence_key=?',
                        )
                        .run(
                          JSON.stringify({
                            ...originalReceipt,
                            generation: '00000000-0000-4000-8000-000000000000',
                          }),
                          basis.native.occurrenceKey,
                        );
                    try {
                      const answer = await queryMentionsHandler(ctx);
                      expect(answer.metadata?.nativeCompletion).not.toBe('confirmed');
                      const qualifications = answer.metadata?.mentionSourceQualifications as
                        | { byteAssembly: string }[]
                        | undefined;
                      expect(
                        qualifications?.some((value) => value.byteAssembly === 'current') ?? false,
                      ).toBe(false);
                      expect(readMentionBasisJson(projectId, 'ep1')).toBe(raw);
                      expect(queryMentionLedger(projectId, { episodeId: 'ep1' })).toEqual(rows);
                    } finally {
                      if (fault === 'missing')
                        native
                          .prepare(
                            'UPDATE closure_pi_occurrences SET occurrence_key=? WHERE occurrence_key=?',
                          )
                          .run(basis.native.occurrenceKey, 'TEST temporarily hidden original');
                      native
                        .prepare(
                          'UPDATE closure_pi_occurrences SET status=?,evidence_json=? WHERE occurrence_key=?',
                        )
                        .run(row.status, row.evidence_json, basis.native.occurrenceKey);
                    }
                  }
                } finally {
                  native.close();
                }
              }
              if (scenario === 'public-read-proof') {
                for (let index = 0; index < 257; index++)
                  upsertEpisodeMentions(projectId, `bounded-read-${index}`, rows, []);
                // The real recent-episode selector excludes this existing original.
                // Its valid proof must not be added merely by an unrelated parameter.
                db.prepare(
                  'UPDATE closure_mention_signals SET updated_at=? WHERE project_id=? AND episode_id=?',
                ).run('2000-01-01 00:00:00', projectId, 'ep1');
                const recent = await queryMentionsHandler({ ...ctx, params: { view: 'signals' } });
                const emitted = recent.metadata?.episodes as { episodeId: string }[];
                expect(emitted.length).toBeGreaterThan(0);
                expect(emitted.some((value) => value.episodeId === 'ep1')).toBe(false);
                const outside = await queryMentionsHandler({
                  ...ctx,
                  params: { view: 'signals', episode_id: 'ep1' },
                });
                expect(outside.metadata?.ok).toBe(true);
                expect(outside.metadata?.mentionSourceQualifications).toEqual(
                  recent.metadata?.mentionSourceQualifications,
                );
                facts.actualSignalsOutsideWindow = emitted.map((value) => value.episodeId);
                const over = await queryMentionsHandler({ ...ctx, params: { view: 'ledger' } });
                expect(over.metadata).toMatchObject({
                  ok: false,
                  reason: 'mention-read-source-changed',
                  gap: 'mention-scan-work-limit',
                });
                expect(over.metadata?.rows).toBeUndefined();
                expect(over.metadata?.mentionSourceQualifications).toBeUndefined();
                return output;
              }
              // A mutation after the wrapper's final async native revalidation is caught synchronously.
              let validations = 0;
              const before = readFileSync(file);
              const raced = await queryMentionsHandler({
                ...ctx,
                validateReadContext: async () => {
                  await ctx.validateReadContext();
                  if (++validations === 8) writeFileSync(file, 'changed in final window');
                },
              });
              expect(validations).toBe(8);
              expect(raced.metadata?.ok).toBe(false);
              writeFileSync(file, before);
              // These real queries have no current episode proof to catch document drift:
              // zero has no IDs at all; positive returns only an unproved legacy row.
              // Mutate after the eighth actual native validation (the last awaited check).
              const referenceParams =
                scenario === 'zero' ? { view: 'ledger' } : { episode_id: 'legacy', view: 'ledger' };
              const baseline = await queryMentionsHandler({ ...ctx, params: referenceParams });
              expect(baseline.metadata?.ok).toBe(true);
              if (scenario === 'zero') {
                expect(baseline.metadata).toMatchObject({
                  count: 0,
                  rows: [],
                  mentionSourceQualifications: [],
                });
              } else {
                expect(baseline.metadata).toMatchObject({
                  count: 1,
                  mentionSourceQualifications: [
                    expect.objectContaining({ episodeId: 'legacy', byteAssembly: 'unverified' }),
                  ],
                });
              }
              const projectFile = path.join(root, 'project.yaml'),
                documentBefore = readFileSync(projectFile);
              let documentValidations = 0,
                documentMutated = false;
              try {
                const documentRace = await queryMentionsHandler({
                  ...ctx,
                  params: referenceParams,
                  validateReadContext: async () => {
                    await ctx.validateReadContext();
                    if (++documentValidations === 8) {
                      documentMutated = true;
                      writeFileSync(
                        projectFile,
                        Buffer.concat([
                          documentBefore,
                          Buffer.from('\n# mention final async document drift\n'),
                        ]),
                      );
                    }
                  },
                });
                expect(documentMutated).toBe(true);
                expect(documentValidations).toBe(8);
                expect(documentRace.metadata).toMatchObject({
                  ok: false,
                  reason: 'mention-read-source-changed',
                });
                expect(documentRace.metadata?.rows).toBeUndefined();
                expect(documentRace.metadata?.mentionSourceQualifications).toBeUndefined();
              } finally {
                writeFileSync(projectFile, documentBefore);
              }
            } else {
              expect(output.metadata?.ok).toBe(false);
              expect(output.metadata?.rows).toBeUndefined();
            }
            return output;
          } catch (err) {
            callbackError = err;
            throw err;
          }
        },
      ),
    );
    if (callbackError) throw callbackError;
    expect(output).toBeDefined();
  }
  if (scenario === 'public-read-proof' || scenario.startsWith('archive-')) return;
  // ABA: restoring equal bytes never restores the original physical source witness.
  expect((await qualifyMentionEpisode(projectId, root, 'ep1', signal)).byteAssembly).toBe('stale');
  if (scenario === 'zero') return;
  expect(() => assertMentionSnapshotCurrent(projectId, root, 'ep1', raw!, signal)).toThrow();
  // Degradation removes the entire witness; no stale native generation survives a conservative rewrite.
  degradeEpisodeMentions(projectId, 'ep1');
  expect(readMentionBasisJson(projectId, 'ep1')).toBeNull();
  const summary = {
    episodeId: 'legacy',
    episodeIndex: 0,
    storyTimeStart: null,
    storyTimeEnd: null,
    characterEndStates: [],
    oracleDormant: [],
    relationshipChanges: [],
    foreshadowChanges: [],
    newEntities: [],
    openPromises: [],
    nextChapterPayoffs: [],
    truncated: false,
  };
  upsertChapterSummary(projectId, {
    episodeId: 'legacy',
    episodeIndex: 0,
    storyTimeEnd: null,
    summary,
    tokenEstimate: 1,
    truncated: false,
    patchRowidHigh: 0,
  });
  db.prepare(
    'UPDATE closure_chapter_summary SET basis_json=? WHERE project_id=? AND episode_id=?',
  ).run('{"sourceRefs":[]}', projectId, 'legacy');
  const summaryBefore = readChapterSummaryGeneration(projectId, 'legacy');
  await recordEpisodeMentionsCore(projectId, root, 'legacy', {
    draftText: 'Hero',
    declaration: { present: [], mentioned: [], synopsis: 'must not replace qualified summary' },
  });
  expect(readChapterSummaryGeneration(projectId, 'legacy')).toEqual(summaryBefore);
}

const runOwnedMentionScenario = (scenario: Parameters<typeof runMentionScenario>[0]) =>
  ownScenarioRun(() => runMentionScenario(scenario));
it.each(originalCases)(
  'mention actual native accepted-byte assembly: %s',
  runOwnedMentionScenario,
  120_000,
);
it.each(failureCases)(
  'mention native original failure proof: %s',
  runOwnedMentionScenario,
  120_000,
);

it(
  'mention D4 native scan final product bookend rejects a named-byte race',
  () => runOwnedMentionScenario('scan-bookend-drift'),
  120_000,
);
it(
  'mention D4 real native writer refuses excessive aliases before assembly',
  () => runOwnedMentionScenario('alias-cardinality'),
  120_000,
);

it('mention D4 literal invocation session handles metacharacters and rejects foreign sessions', () => {
  const session = 'manual.[x]+(y)?^$\\';
  const executionKey = `chapter:${session}`;
  const key = `chain:${executionKey}:node:mention-ledger-node:revision:1:tool:2:record_episode_mentions`;
  expect(isNativeMentionInvocation(executionKey, key)).toBe(true);
  expect(isNativeMentionInvocation(executionKey, key.replace(session, 'manualZxxy'))).toBe(false);
  expect(isNativeMentionInvocation(executionKey, key.replace('revision:1', 'revision:0'))).toBe(
    false,
  );
  const spec = {
    id: 'accept_chapter_candidate',
    description: 'actual descriptor',
    parametersJson: { type: 'object' },
  };
  const captured = captureNativeToolManifest([spec]);
  expect(captured).toEqual([spec]);
  expect(captured[0]).not.toBe(spec);
  expect(() => captureNativeToolManifest([spec, spec])).toThrow('tool-refresh-duplicate');
  expect(() =>
    captureNativeToolManifest([
      spec,
      { ...spec, id: 'unselected', description: undefined as unknown as string },
    ]),
  ).toThrow('tool-refresh-manifest-invalid');
});
it('mention D4 row hashing totally orders canonically equivalent Unicode IDs', () => {
  const row = {
    presence: 'mentioned' as const,
    declared: 0 as const,
    presenceShot: 0 as const,
    coarseHit: 1 as const,
    planLinked: 0 as const,
    coarseCount: 1,
    stateChanged: 0 as const,
    source: 'conservative' as const,
  };
  const rows = [
    { ...row, entryId: 'é' },
    { ...row, entryId: 'e\u0301' },
    { ...row, entryId: 'A' },
    { ...row, entryId: 'a' },
  ];
  expect(mentionRowsHash(rows)).toBe(mentionRowsHash([...rows].reverse()));
  expect(mentionRowsHash(rows)).toBe(mentionRowsHash([rows[1]!, rows[3]!, rows[0]!, rows[2]!]));
});
it('mention D4 aggregate scan budget refuses a complete request over the existing body cap', () => {
  const request = new MentionValidationRequest();
  const body = 'x'.repeat(MENTION_SCAN_LIMITS.bodyCodeUnits / 2 + 1);
  expect(assertMentionScanWork(body, [], undefined, request).bodyCodeUnits).toBe(body.length);
  expect(() => assertMentionScanWork(body, [], undefined, request)).toThrow(
    'mention-scan-work-limit',
  );
});
it('mention D4 alias cardinality is checked before any alias inspection', () => {
  const aliases = new Array(65);
  Object.defineProperty(aliases, 0, {
    get: () => {
      throw new Error('alias visited before bound');
    },
  });
  expect(() =>
    readMentionCardIndex({ asset_cards: [{ id: 'hero', name: 'Hero', basics: { aliases } }] }),
  ).toThrow('mention-scan-work-limit');
});

it('mention D4 synopsis rereads the generation inside its immediate transaction', async () => {
  const root = mkdtempSync(path.join(ownedHome, 'synopsis-'));
  roots.push(root);
  allowPath(root);
  const doc = createEmptyProjectDocument('Synopsis race');
  Object.assign(doc, { asset_cards: [{ id: 'hero', name: 'Hero', type: 'character' }] });
  saveProject(root, doc);
  const { projectId } = ensureProject({
    name: 'Synopsis race',
    type: 'novel',
    localFingerprint: root,
    path: root,
  });
  const summary = {
    episodeId: 'ep',
    episodeIndex: 0,
    storyTimeStart: null,
    storyTimeEnd: null,
    characterEndStates: [],
    oracleDormant: [],
    relationshipChanges: [],
    foreshadowChanges: [],
    newEntities: [],
    openPromises: [],
    nextChapterPayoffs: [],
    truncated: false,
  };
  upsertChapterSummary(projectId, {
    episodeId: 'ep',
    episodeIndex: 0,
    storyTimeEnd: null,
    summary,
    tokenEstimate: 1,
    truncated: false,
    patchRowidHigh: 0,
  });
  const db = getDb(),
    other = new Database(db.name),
    transaction = db.transaction.bind(db);
  let installed = false;
  const spy = vi.spyOn(db, 'transaction').mockImplementation(((
    ...args: Parameters<typeof db.transaction>
  ) => {
    if (String(args[0]).includes('SELECT summary,')) {
      other
        .prepare(
          'UPDATE closure_chapter_summary SET basis_json=?,summary=? WHERE project_id=? AND episode_id=?',
        )
        .run(
          '{"occupancy":"other-owner-not-native-proof"}',
          JSON.stringify({ ...summary, synopsis: 'other original' }),
          projectId,
          'ep',
        );
      installed = true;
    }
    return transaction(...args);
  }) as typeof db.transaction);
  try {
    const result = await recordEpisodeMentionsCore(projectId, root, 'ep', {
      draftText: 'Hero',
      declaration: { present: [], mentioned: [], synopsis: 'must not overwrite' },
    });
    expect(installed).toBe(true);
    expect(result).toMatchObject({
      synopsis: 'skipped',
      degradedReasons: ['summary_generation_replacement_required'],
    });
    const current = readChapterSummaryGeneration(projectId, 'ep');
    expect(current?.basisJson).toBe('{"occupancy":"other-owner-not-native-proof"}');
    expect(JSON.parse(current!.summaryJson).synopsis).toBe('other original');
    spy.mockRestore();
    const inside = { ...summary, episodeId: 'inside' };
    upsertChapterSummary(projectId, {
      episodeId: 'inside',
      episodeIndex: 0,
      storyTimeEnd: null,
      summary: inside,
      tokenEstimate: 1,
      truncated: false,
      patchRowidHigh: 0,
    });
    const prepare = db.prepare.bind(db);
    let reserved = false,
      blocked = false;
    const guard = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      const statement = prepare(sql);
      if (sql.startsWith('SELECT summary,')) {
        const get = statement.get.bind(statement);
        statement.get = ((...args: unknown[]) => {
          const row = get(...args);
          reserved = db.inTransaction;
          try {
            other
              .prepare(
                'UPDATE closure_chapter_summary SET basis_json=?,summary=? WHERE project_id=? AND episode_id=?',
              )
              .run(
                '{"occupancy":"competing-owner-not-native-proof"}',
                JSON.stringify({ ...inside, synopsis: 'competing original' }),
                projectId,
                'inside',
              );
          } catch (error) {
            expect(error).toMatchObject({ code: 'SQLITE_BUSY' });
            blocked = true;
          }
          return row;
        }) as typeof statement.get;
      }
      return statement;
    }) as typeof db.prepare);
    try {
      const updated = await recordEpisodeMentionsCore(projectId, root, 'inside', {
        draftText: 'Hero',
        declaration: { present: [], mentioned: [], synopsis: 'own unproved synopsis' },
      });
      expect(reserved).toBe(true);
      expect(blocked).toBe(true);
      expect(updated.synopsis).toBe('applied');
      const insideRow = readChapterSummaryGeneration(projectId, 'inside');
      expect(insideRow?.basisJson).toBeNull();
      expect(JSON.parse(insideRow!.summaryJson).synopsis).toBe('own unproved synopsis');
      evidence.push({
        synopsisReservation: reserved,
        competingConnectionBlocked: blocked,
        proof: 'occupancy control only, not native provenance',
      });
    } finally {
      guard.mockRestore();
    }
  } finally {
    spy.mockRestore();
    other.close();
  }
});
it('mention D4 basis migration holds the immediate reservation across inspection and ALTER', () => {
  const root = mkdtempSync(path.join(ownedHome, 'migration-'));
  roots.push(root);
  allowPath(root);
  const file = path.join(root, 'schema.sqlite'),
    db = new Database(file),
    other = new Database(file);
  db.exec(
    "CREATE TABLE closure_mention_signals(project_id TEXT,episode_id TEXT,signals TEXT); INSERT INTO closure_mention_signals VALUES('p','ep','[]')",
  );
  const pragma = db.pragma.bind(db);
  let reserved = false,
    competed = false;
  const spy = vi.spyOn(db, 'pragma').mockImplementationOnce(((
    ...args: Parameters<typeof db.pragma>
  ) => {
    const value = pragma(...args);
    reserved = db.inTransaction;
    try {
      other.exec('ALTER TABLE closure_mention_signals ADD COLUMN basis_json TEXT');
    } catch (error) {
      competed = true;
      expect(error).toMatchObject({ code: 'SQLITE_BUSY' });
    }
    return value;
  }) as typeof db.pragma);
  try {
    ensureMentionSignalsBasisColumn(db);
    expect(reserved).toBe(true);
    expect(competed).toBe(true);
    spy.mockRestore();
    ensureMentionSignalsBasisColumn(other);
    expect(db.pragma('table_info(closure_mention_signals)')).toEqual([
      expect.objectContaining({ name: 'project_id' }),
      expect.objectContaining({ name: 'episode_id' }),
      expect.objectContaining({ name: 'signals' }),
      expect.objectContaining({ name: 'basis_json', type: 'TEXT', notnull: 0, dflt_value: null }),
    ]);
    expect(db.prepare('SELECT * FROM closure_mention_signals').all()).toEqual([
      { project_id: 'p', episode_id: 'ep', signals: '[]', basis_json: null },
    ]);
  } finally {
    spy.mockRestore();
    other.close();
    db.close();
  }
});

it(
  'mention D4 public native reference refuses missing original proof and bounds its actual view',
  () => runOwnedMentionScenario('public-read-proof'),
  120_000,
);

it(
  'mention D4 cold landing reuses original authority and source receipt validators without a host',
  () => runOwnedMentionScenario('cold-landing-proof'),
  120_000,
);
it('mention D4 fixture stops its pending run before joining and releasing its resource', async () => {
  const stop = ownedAbort(),
    events: string[] = [];
  const original = ownScenarioRun(async () => {
    await new Promise<void>((resolve) =>
      stop.signal.addEventListener(
        'abort',
        () => {
          events.push('stop');
          resolve();
        },
        { once: true },
      ),
    );
    events.push('original settled');
  });
  expect(ownedScenarioRuns.has(original)).toBe(true);
  await cancelOwnedScenarioRuns(async (_name, step) => {
    await step();
  });
  await joinOwnedScenarioRuns(async (_name, step) => {
    await step();
  });
  events.push('owned resource close');
  expect(events).toEqual(['stop', 'original settled', 'owned resource close']);
  expect(ownedScenarioRuns.size).toBe(0);
});

it(
  'ACQ5 followup real native mention producer retains current receipts and detects source or selection drift',
  () => runOwnedMentionScenario('archive-mentions'),
  120_000,
);
it(
  'ACQ5 followup default appearance-gap ammo captures real mentions, summary windows, world reads and arc inputs',
  () => runOwnedMentionScenario('archive-ammo'),
  120_000,
);
