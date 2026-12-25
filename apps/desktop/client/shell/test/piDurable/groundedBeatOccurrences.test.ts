// Real main IPC/watch/SQLite/fs; only model replies, unused watchers/indexers & Git are fixtures.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  ModelRef,
  NativeDialoguePorts,
  RunChapterChainSummary,
  ReadContextSelection,
} from '@closure/shared-contracts';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  PRE_WRITE_READY_STYLE_MARKDOWN,
  PRE_WRITE_READY_WRITING_RULES,
  PRE_WRITE_STYLE_MARKDOWN_PATH,
  withPreWriteReadyProtagonist,
} from './preWriteReadyFixture';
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
  scenario: 'existing',
}));
// Candidate-negative cases alter only the caller hint. The manual read below uses the same
// detached reader/actor as the exported registry port; landing receipts and authority remain actual.
vi.mock(
  '../../../../../../packages/shared-contracts/src/contracts/grounded-beat',
  async (original) => {
    const module =
      await original<
        typeof import('../../../../../../packages/shared-contracts/src/contracts/grounded-beat')
      >();
    return {
      ...module,
      groundedBeatSourceHint: (...args: Parameters<typeof module.groundedBeatSourceHint>) => {
        const hint = module.groundedBeatSourceHint(...args);
        return fixture.scenario === 'legacy'
          ? undefined
          : fixture.scenario === 'candidate-drift' && hint
            ? { ...hint, candidateSha256: '0'.repeat(64) }
            : hint;
      },
    };
  },
);
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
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
vi.mock('../../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'owned',
        name: 'Owned',
        protocol: 'openai-compatible',
        baseUrl: 'http://offline.invalid',
        models: [{ id: 'bounded', name: 'Bounded', enabled: true, capability: 'text' }],
      },
    ],
  }),
}));
vi.mock('../../main/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, async (original) => ({
    ...(await original<typeof import('../../main/ipc/modelGatewayIpc')>()),
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://offline.invalid',
      apiKey: 'fixture',
      capability: 'text' as const,
    }),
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
              new AbortController().signal,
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
        .filter((node) => ['promise-emergence-node', 'arc-emergence-node'].includes(node.id)),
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
// Synthetic detector input only; it supplies no source, acceptance, read context or mutation authority.
vi.mock('../../../../agent/src/nodes/world-state-query', async (original) => ({
  ...(await original<typeof import('../../../../agent/src/nodes/world-state-query')>()),
  fetchWorldPatchesViaTool: async () => [
    {
      id: 'detector-only',
      sliceId: 'ep1:0',
      subjectId: 'king',
      path: '/believes/king',
      op: 'replace',
      value: { objective: 'truth', reader_perceived: 'appearance' },
      axis: 'cognitive',
      source: 'derived',
      storyTime: 0,
    },
  ],
}));
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import {
  registerBuiltinTools,
  setTaskSlotResolver,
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
import { upsertWorldSubject } from '../../main/db/worldStateRepository';
import { ensureProject } from '../../main/db/projectRepository';
import { closeDb } from '../../main/db';
import {
  observeSourceLive,
  resolveProjectWorkIdentity,
  sourceLifecycleReadPort,
} from '../../main/fs/sourceObserver';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../main/runtime/piDurable/modelsGateway';
import {
  captureNativeManualChapterAction,
  manualChapterOperation,
} from '../../main/runtime/piDurable/nativeManualChapterAction';
import { readNativeManualChapterDetached } from '../../main/runtime/piDurable/nativeManualChapterRead';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '../../main/runtime/piDurable/nativeSessionPresentationWitness';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
} from '../../main/runtime/piDurable/runPlanStore';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import { captureNativeOperation } from '../../main/runtime/piDurable/nativeOperation';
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
  roots: string[] = [];
afterEach(async () => {
  fixture.bookend = undefined;
  fixture.ports = {} as NativeDialoguePorts;
  if (fixture.handlers.has('project:unwatch'))
    await invoke('project:unwatch', eventFor(new Sender(0)));
  while (hosts.length) await hosts.pop()!.close();
  for (const root of roots.splice(0)) revokePath(root);
  setExecuteToolFn(undefined);
  __clearGatewayServicesForTest();
  closeDb();
});
import { readChapterSourceChecked } from '../../main/db/chapterChunkIndexer';
import { queryArcHandler } from '../../main/ipc/toolHandlers/arcLedgerHandlers';
import {
  promiseLedgerUpdateHandler,
  queryPromiseHandler,
} from '../../main/ipc/toolHandlers/promiseLedgerHandlers';
import type { ToolExecuteResponse, ToolHandlerContext } from '../../main/ipc/toolHandlers/types';
import { registry } from '../../../../agent/src/tool/registry';
import { captureNativeAuthorOperation } from '../../main/runtime/piDurable/nativeOperation';
import {
  estimateTextTokens,
  stripChapterFrontmatter,
  worldSubjectId,
} from '@closure/shared-contracts';
const quote = 'Unique accepted prose occurrence.\nA continued exact quotation.';
function assertNoQuote(result: ToolExecuteResponse) {
  expect(result.output).not.toContain(quote);
  expect(result.metadata?.occurrences ?? []).toEqual([]);
}
const originalText =
  '\uFEFF---\r\norder: 0\r\nprivate_marker: retained\r\n---\r\n\r\n# Old\r\nold prose';
const prose = '# Accepted heading\n\n' + quote;
it.each([
  'accepted-write-only',
  'qualified',
  'ambiguous',
  'denied',
  'old-grant',
  'candidate-drift',
  'missing-quote',
  'legacy',
  'grounded-repairs',
] as const)(
  'real manual accepted-final/native occurrence boundary: %s',
  async (scenario) => {
    fixture.scenario = scenario;
    const root = mkdtempSync(path.join(tmpdir(), 'grounded-beat-'));
    roots.push(root);
    allowPath(root);
    const doc = createEmptyProjectDocument('Grounded beat');
    Object.assign(doc, {
      asset_cards: [
        { id: 'king-card', type: 'character', name: 'FUTURE CHARACTER LABEL' },
        withPreWriteReadyProtagonist({
          id: 'protagonist-card',
          type: 'character',
          name: 'Hero',
          tier: 'core',
          summary: 'Calm traveler arriving in the city',
          narrative: { storyFunction: 'protagonist' },
          desireAndBottomline: { coreDesire: 'Arrive in the new city' },
          personality: { coreTraits: ['calm'] },
        }),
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
        lines: [{ id: 'l1', name: 'CURRENT FUTURE LABEL', topology_role: 'converging' }],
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
    saveProject(root, doc);
    const registration = ensureProject({
      name: 'Grounded beat',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    doc.meta.project_id = registration.projectId;
    saveProject(root, doc);
    upsertWorldSubject(registration.projectId, {
      id: worldSubjectId('character', 'FUTURE CHARACTER LABEL'),
      type: 'character',
      name: 'FUTURE CHARACTER LABEL',
      sourceCardId: 'king-card',
      firstSeenStoryTime: 0,
    });
    _setAuthorProfilePathForTest(path.join(root, 'profile.md'));
    registerBuiltinTools();
    setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    const identity = resolveProjectWorkIdentity(root);
    if (!identity.ok) throw new Error(identity.errorKind);
    const acceptedProse = scenario === 'ambiguous' ? prose + '\n' + quote : prose;
    const operation = manualChapterOperation(root, 'grounded');
    let reading = false,
      step = 0;
    let readEpisode = 'ep2';
    let readSelection: ReadContextSelection = {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'reader',
      storyTime: 0,
    };
    let readBudget = { total_tokens: 4096, output_reserve: 512 };
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        if (
          !reading &&
          call.payload.request.messages.some(
            (m) =>
              m.role === 'system' &&
              typeof m.content === 'string' &&
              m.content.includes('规划审核'),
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
            finishReason: step < 4 ? 'tool_use' : 'stop',
            usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
            ...(step < 4
              ? {
                  toolCalls: [
                    {
                      id: step === 1 ? 'q' : 'r',
                      name: step === 1 ? 'ask_author' : step === 2 ? 'query_arc' : 'query_promise',
                      arguments: JSON.stringify(
                        step === 1
                          ? {
                              question: 'Scope',
                              readContextChoices: [
                                { episodeId: readEpisode, selection: readSelection },
                              ],
                            }
                          : { projection: 'source-occurrences', budget: readBudget },
                      ),
                    },
                  ],
                }
              : {}),
          };
        }
        const draft = String(
          call.payload.request.messages.filter((m) => m.role === 'user').at(-1)?.content,
        ).includes('Actual bounded manual chapter node.');
        const promiseInput = String(
          call.payload.request.messages.filter((m) => m.role === 'user').at(-1)?.content,
        ).includes('/believes/king');
        const grounding = scenario === 'missing-quote' ? 'Unsupported absent quote.' : quote;
        const actions = promiseInput
          ? [
              {
                type: 'add_promise',
                promise: {
                  id: 'p1',
                  title: 'FUTURE PROMISE TITLE',
                  summary: 'FUTURE PROMISE SUMMARY',
                },
                firstBeat: { id: 'beat-accepted', sceneRef: 's1', kind: 'plant', grounding },
              },
              {
                type: 'update_beat',
                beatId: 'beat-accepted',
                patch: { grounding, note: 'FUTURE UPDATED NOTE' },
              },
            ]
          : [
              {
                type: 'add_beat',
                beat: {
                  episodeId: 'ep1',
                  episodeIndex: 0,
                  arcRef: 'l1',
                  arcKind: 'line',
                  action: 'advance',
                  grounding,
                  note: 'FUTURE SECRET',
                },
              },
            ];
        return {
          model: 'bounded',
          text: draft ? acceptedProse : JSON.stringify({ actions }),
          finishReason: 'stop',
          usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
        };
      },
    });
    gateway.setModelHardLimits('owned', 'bounded', {
      version: 1,
      provenance: 'grounded-beat-fixture',
      contextWindow: 100000,
      maxOutputTokens: 4096,
    });
    const open = () =>
      openClosureDialogueHost({
        projectPath: root,
        gateway,
        workbenchSources: sourceLifecycleReadPort,
        resolveWorkbenchIdentity: () => identity.identity,
        resolveWorkIdentity: () => identity.identity,
        runBudgetPlans: createFileRunBudgetPlanStore(root, () => undefined),
      });
    let host = await open();
    hosts.push(host);
    const wire = () => {
      fixture.bookend = (input) => host.captureOriginalRequestBookendQueued(input);
      fixture.ports = {
        ...host.ports,
        prepareNativeManualChapter: async (envelope) => {
          await captureNativeManualChapterAction(envelope.request, envelope.capture);
          return host.ports.prepareNativeManualChapter!(envelope);
        },
        readNativeManualChapter: async (input) => {
          const op = 'author' in input ? input.author.operation : input.operation;
          const v = readNativeManualChapterDetached(
            op,
            DEFAULT_NATIVE_DIALOGUE_ACTOR,
            'author' in input ? input.author : undefined,
          );
          if (!v) throw new Error('missing manual');
          return v;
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
        nativeDialogue: new Proxy(host.ports, {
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
    const ordinaryCandidates = fixture.runtime.captureChapterRoleToolCandidates('discussion');
    const manualCandidates = fixture.runtime.captureChapterRoleToolCandidates(
      'discussion',
      'manual-chapter',
    );
    expect(ordinaryCandidates['chain-mutation'].map((t) => t.id)).not.toContain(
      'promise_ledger_update',
    );
    expect(ordinaryCandidates['chain-mutation'].map((t) => t.id)).not.toContain(
      'arc_ledger_update',
    );
    expect(manualCandidates['chain-mutation'].map((t) => t.id)).toEqual(
      expect.arrayContaining(['promise_ledger_update', 'arc_ledger_update']),
    );
    setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
    setExecuteToolFn((id, params, ctx) =>
      handleToolExecute({ toolId: id, params: params as Record<string, unknown>, ...ctx }),
    );
    const sender = new Sender(977);
    const event = eventFor(sender);
    await invoke('project:watch', event, root);
    const pending = invoke('closure:run-chapter-chain', event, {
      actionId: 'grounded',
      projectPath: root,
      episodeId: 'ep1',
      chapterId: 'one',
      chapterBrief: { goal: 'Arrive', tone: 'tense' },
    }) as Promise<RunChapterChainSummary>;
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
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
      id: 'grounded-answer',
      questionId: authority!.question!.id,
      text: 'allow',
      allow: scenario !== 'denied',
      scope:
        scenario === 'denied'
          ? undefined
          : scenario === 'old-grant'
            ? {
                ...authority!.question!.proposedScope,
                toolIds: authority!.question!.proposedScope.toolIds.filter(
                  (id) => !['promise_ledger_update', 'arc_ledger_update'].includes(id),
                ),
              }
            : authority!.question!.proposedScope,
      expectedRevision: authority!.revision,
    });
    await fixture.runtime.refreshWorkbenchAuthority(operation.sessionId);
    fixture.runtime.resolveQuestion(
      operation.sessionId,
      `workbench-execution:${authority!.question!.id}`,
      { kind: 'write', text: 'allow' },
    );
    const landed = await pending;
    if (scenario === 'denied') {
      expect(readFileSync(file, 'utf8')).toBe(originalText);
      expect(loadProject(root)!.arc_registry).toBeUndefined();
      return;
    }
    if (['ambiguous', 'candidate-drift', 'missing-quote', 'old-grant'].includes(scenario)) {
      expect(readFileSync(file, 'utf8')).toContain(acceptedProse);
      expect(loadProject(root)!.arc_registry?.beats ?? []).toEqual([]);
      expect(loadProject(root)!.promise_registry?.beats ?? []).toEqual([]);
      return;
    }
    if (scenario === 'legacy') {
      expect(loadProject(root)!.arc_registry?.beats[0]?.groundingRef).toBeUndefined();
      expect(loadProject(root)!.arc_registry?.beats[0]?.grounding).toBe(quote);
      return;
    }
    expect(landed.chapterPersisted, JSON.stringify(landed)).toBe(true);
    const saved = loadProject(root)!;
    expect(
      saved.promise_registry?.beats[0]?.groundingRef,
      JSON.stringify(saved.promise_registry),
    ).toBeDefined();
    expect(
      saved.arc_registry?.beats[0]?.groundingRef,
      JSON.stringify(saved.arc_registry),
    ).toBeDefined();
    const ref = saved.arc_registry!.beats[0]!.groundingRef!;
    expect(ref.sourceRef.revision).toBe(
      createHash('sha256').update(readFileSync(file)).digest('hex'),
    );
    const current = readChapterSourceChecked(root, 'one');
    if (current.kind !== 'text') throw new Error('actual accepted source absent');
    expect(ref.span.bodyStart).toBe(stripChapterFrontmatter(current.text).indexOf(quote));
    expect(ref.span.fullStart).toBe(current.text.indexOf(quote));
    expect(ref.span.fullStart).toBeGreaterThan(ref.span.bodyStart);
    expect(ref.span.spanSha256).toBe(createHash('sha256').update(quote).digest('hex'));
    if (scenario === 'accepted-write-only') return; // Actual native accepted-final/locator boundary only; registered world reads have their own focused fixture.
    await invoke('project:unwatch', event);
    await hosts.pop()!.close();
    host = await open();
    hosts.push(host);
    wire();
    await invoke('project:watch', event, root);
    reading = true;
    for (const variant of scenario === 'grounded-repairs'
      ? (['qualified'] as const)
      : ([
          'qualified',
          'unknown-t',
          'target-author',
          'early-reader',
          'character',
          'wire-small',
        ] as const)) {
      step = 0;
      readEpisode = variant === 'target-author' || variant === 'early-reader' ? 'ep1' : 'ep2';
      readSelection = {
        version: 1,
        hBoundary: 'target-chapter',
        pov:
          variant === 'target-author' ? 'author' : variant === 'character' ? 'character' : 'reader',
        ...(variant === 'character' ? { characterSubjectId: 'king-card' } : {}),
        ...(variant === 'unknown-t' ? {} : { storyTime: 0 }),
      };
      readBudget =
        variant === 'wire-small'
          ? { total_tokens: 128, output_reserve: 0 }
          : { total_tokens: 4096, output_reserve: 512 };
      const readOp = {
        projectPath: root,
        sessionId: `reader-${variant}`,
        originalRequestId: `read-original-${variant}`,
      };
      const specs = [
        { id: 'ask_author', description: 'scope', parametersJson: { type: 'object' } },
        { id: 'query_arc', description: 'occurrences', parametersJson: { type: 'object' } },
        { id: 'query_promise', description: 'occurrences', parametersJson: { type: 'object' } },
      ];
      const capture = captureNativeAuthorOperation(
        { projectPath: root, permissionMode: 'discussion', tools: specs, roleToolCandidates: {} },
        { planId: 'owned' },
        () => ({ ceilingTokens: 1000000 }),
      );
      let output: Awaited<ReturnType<typeof handleToolExecute>> | undefined;
      const outputs: ToolExecuteResponse[] = [];
      let callbackError: unknown;
      const result = await host.ports.runNativeTurn(
        {
          projectPath: root,
          sessionId: readOp.sessionId,
          requestId: readOp.originalRequestId,
          userContent: 'Read earlier source.',
          permissionMode: 'discussion',
          modelRef: { keyId: 'owned', modelId: 'bounded' },
          tools: specs,
          operationCapture: capture,
          runPlan: { planId: 'owned' },
          maxRounds: 5,
          abort: new AbortController().signal,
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
                questionId: 'grounded-scope',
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
              abort: new AbortController().signal,
              nativeTurnReference: {
                sessionId: readOp.sessionId,
                originalRequestId: readOp.originalRequestId,
                toolOccurrence: occurrence,
              },
            });
            outputs.push(output);
            if (variant === 'qualified' && call.toolName === 'query_promise') {
              const resolved = await host.ports.readNativeReadContext!({
                ...readOp,
                source: 'ordinary',
                episodeId: readEpisode,
                toolOccurrence: occurrence,
              });
              if (resolved.status !== 'qualified') throw new Error('actual native scope missing');
              const ctx: ToolHandlerContext = {
                params: { projection: 'source-occurrences' },
                projectDir: root,
                sessionId: readOp.sessionId,
                abort: new AbortController().signal,
                readContext: resolved.context,
                validateReadContext: async () => {
                  const current = await host.ports.readNativeReadContext!({
                    ...readOp,
                    source: 'ordinary',
                    episodeId: readEpisode,
                    toolOccurrence: occurrence,
                    expectedContextSha256: resolved.context.contextSha256,
                  });
                  if (current.status !== 'qualified') throw new Error('native context changed');
                },
              };
              if (scenario === 'grounded-repairs') {
                const projectFile = path.join(root, 'project.yaml'),
                  originalDoc = readFileSync(projectFile),
                  originalProse = readFileSync(file);
                try {
                  // Present envelopes need an explicit beats array; absence remains optional.
                  for (const field of ['arc_registry', 'promise_registry'] as const) {
                    const handler =
                      field === 'arc_registry' ? queryArcHandler : queryPromiseHandler;
                    for (const malformed of [
                      { unexpected: true },
                      { beats: null },
                      { beats: 'not-an-array' },
                    ]) {
                      writeFileSync(projectFile, JSON.stringify({ ...saved, [field]: malformed }));
                      const result = await handler(ctx);
                      expect(result.metadata).toMatchObject({
                        coverage: 'incomplete',
                        gaps: expect.arrayContaining(['ledger-envelope-unverified']),
                      });
                      assertNoQuote(result);
                    }
                    const absent = { ...saved };
                    delete absent[field];
                    saveProject(root, absent);
                    const result = await handler(ctx);
                    expect(result.metadata).toMatchObject({
                      coverage: 'no-qualified-occurrences',
                      gaps: ['actual-event-time-unverified'],
                      occurrences: [],
                    });
                    writeFileSync(projectFile, originalDoc);
                  }
                  // Exercise the real update handler's draft projection without a replacement hint.
                  // Installing that projected draft is a controlled fixture edit, not a native write grant.
                  const staged = await promiseLedgerUpdateHandler({
                    ...ctx,
                    params: {
                      actions: [
                        {
                          type: 'update_beat',
                          beatId: 'beat-accepted',
                          patch: { grounding: quote + ' changed' },
                        },
                      ],
                    },
                  });
                  expect(staged.metadata).toMatchObject({
                    type: 'field_patch',
                    field: 'promise_registry',
                  });
                  const invalidated = staged.metadata!.data as NonNullable<
                    typeof saved.promise_registry
                  >;
                  expect(invalidated.beats[0]!.groundingRef).toBeUndefined();
                  saveProject(root, { ...saved, promise_registry: invalidated });
                  const invalidatedRead = await queryPromiseHandler(ctx);
                  assertNoQuote(invalidatedRead);
                  expect(invalidatedRead.metadata).toMatchObject({
                    coverage: 'incomplete',
                    gaps: expect.arrayContaining(['grounding-proof-missing']),
                  });
                  writeFileSync(projectFile, originalDoc);
                  // Call 1 opens scope. Calls 2/3 & 4/5 revalidate after initial verifyQuote; mutate
                  // after the actual call 5 validation so final proof/hash checks must refuse.
                  for (const change of ['source', 'ledger'] as const) {
                    let validations = 0,
                      mutated = false;
                    const racing = {
                      ...ctx,
                      validateReadContext: async () => {
                        await ctx.validateReadContext!();
                        if (++validations === 5) {
                          mutated = true;
                          if (change === 'source')
                            writeFileSync(file, 'Changed inside final proof window.');
                          else {
                            const changed = loadProject(root)!;
                            changed.arc_registry!.beats[0]!.note =
                              'changed inside final ledger window';
                            saveProject(root, changed);
                          }
                        }
                      },
                    };
                    const result = await queryArcHandler(racing);
                    expect(mutated).toBe(true);
                    expect(validations).toBe(5);
                    assertNoQuote(result);
                    expect(result.metadata).toMatchObject({
                      ok: false,
                      reason:
                        change === 'ledger' ? 'ledger-changed' : 'source-qualification-unavailable',
                    });
                    writeFileSync(projectFile, originalDoc);
                    writeFileSync(file, originalProse);
                  }
                } finally {
                  writeFileSync(projectFile, originalDoc);
                  writeFileSync(file, originalProse);
                }
                return output;
              }
              await expect(
                queryArcHandler({
                  ...ctx,
                  params: {
                    projection: 'source-occurrences',
                    budget: { total_tokens: 128, output_reserve: 127 },
                  },
                }),
              ).rejects.toThrow('source-occurrences-wire-budget-too-small');
              const cancelled = new AbortController();
              cancelled.abort();
              await expect(queryArcHandler({ ...ctx, abort: cancelled.signal })).rejects.toThrow();
              expect((await queryPromiseHandler({ ...ctx, params: {} })).metadata?.ok).toBe(false);
              const projectFile = path.join(root, 'project.yaml'),
                originalDoc = readFileSync(projectFile),
                originalProse = readFileSync(file);
              try {
                writeFileSync(
                  projectFile,
                  JSON.stringify({ ...loadProject(root)!, arc_registry: 'corrupt envelope' }),
                );
                const malformedRead = await queryArcHandler(ctx);
                expect(malformedRead.metadata).toMatchObject({
                  coverage: 'incomplete',
                  gaps: expect.arrayContaining(['ledger-envelope-unverified']),
                });
                assertNoQuote(malformedRead);
                writeFileSync(projectFile, originalDoc);
                const absent = loadProject(root)!;
                delete absent.arc_registry;
                saveProject(root, absent);
                const absentRead = await queryArcHandler(ctx);
                expect(absentRead.metadata).toMatchObject({
                  coverage: 'no-qualified-occurrences',
                  occurrences: [],
                });
                assertNoQuote(absentRead);
                writeFileSync(projectFile, originalDoc);
                const legacy = loadProject(root)!;
                legacy.arc_registry!.beats.push({
                  id: 'legacy-future-id',
                  episodeId: 'ep1',
                  episodeIndex: 0,
                  arcRef: 'future-semantic-id',
                  arcKind: 'line',
                  action: 'advance',
                  grounding: 'UNVERIFIED LEGACY PROSE',
                });
                saveProject(root, legacy);
                const legacyRead = await queryArcHandler(ctx);
                expect(legacyRead.metadata).toMatchObject({
                  coverage: 'incomplete',
                  occurrences: [{ quote }],
                  gaps: expect.arrayContaining(['grounding-proof-missing']),
                });
                expect(JSON.stringify(legacyRead)).not.toMatch(
                  /UNVERIFIED LEGACY|future-semantic|legacy-future/,
                );
                writeFileSync(projectFile, originalDoc);
                const other = mkdtempSync(path.join(tmpdir(), 'foreign-grounded-work-'));
                roots.push(other);
                allowPath(other);
                const otherDoc = createEmptyProjectDocument('OTHER WORK SECRET');
                otherDoc.novel = {
                  chapters: [
                    {
                      id: 'one',
                      title: 'OTHER TITLE',
                      sort_order: 0,
                      sections: [
                        { id: 'other-section', sort_order: 0, content_file: 'chapters/one.md' },
                      ],
                    },
                  ],
                  story_decisions: [],
                };
                saveProject(other, otherDoc);
                mkdirSync(path.join(other, 'chapters'));
                writeFileSync(path.join(other, 'chapters/one.md'), originalProse);
                ensureProject({
                  name: 'Other work',
                  type: 'novel',
                  localFingerprint: path.resolve(other),
                  path: path.resolve(other),
                });
                const otherIdentity = resolveProjectWorkIdentity(other);
                if (!otherIdentity.ok) throw new Error('other identity unavailable');
                const observed = observeSourceLive(other, {
                  work: {
                    namespace: 'project',
                    registryId: otherIdentity.identity.registryId,
                    workId: otherIdentity.identity.workId,
                  },
                  domain: 'chapter-file',
                  sourceId: 'one',
                });
                if (!observed.ok) throw new Error('other actual source unavailable');
                const foreign = loadProject(root)!;
                foreign.arc_registry!.beats[0]!.groundingRef = {
                  ...ref,
                  sourceRef: observed.observation.ref,
                };
                saveProject(root, foreign);
                const foreignRead = await queryArcHandler(ctx);
                expect(foreignRead.metadata).toMatchObject({ occurrences: [] });
                expect(JSON.stringify(foreignRead)).not.toMatch(/OTHER WORK SECRET|OTHER TITLE/);
                writeFileSync(projectFile, originalDoc);
                const anchor = loadProject(root)!;
                anchor.arc_registry!.beats[0]!.grounding = 'ALTERED UNSUPPORTED QUOTE';
                saveProject(root, anchor);
                assertNoQuote(await queryArcHandler(ctx));
                writeFileSync(projectFile, originalDoc);
                const shifted = loadProject(root)!;
                shifted.arc_registry!.beats[0]!.groundingRef!.span.fullStart += 1;
                saveProject(root, shifted);
                assertNoQuote(await queryArcHandler(ctx));
                writeFileSync(projectFile, originalDoc);
                writeFileSync(file, 'Externally changed current bytes.');
                assertNoQuote(await queryArcHandler(ctx));
              } finally {
                writeFileSync(projectFile, originalDoc);
                writeFileSync(file, originalProse);
              }
            }
            return output;
          } catch (err) {
            callbackError = err;
            throw err;
          }
        },
      );
      if (callbackError) throw callbackError;
      expect(result.status, JSON.stringify({ result, output })).toBe('completed');
      expect(outputs).toHaveLength(2);
      if (variant === 'qualified' || variant === 'unknown-t') {
        expect(output?.metadata, JSON.stringify({ outputs, output })).toMatchObject({
          ok: true,
          projection: 'source-occurrences',
          domain: 'textual-grounding',
          coverage: 'supported',
          temporalEventQualification: 'unverified',
          gaps: ['actual-event-time-unverified'],
          occurrences: [{ quote }],
        });
        if (variant === 'unknown-t')
          expect(output?.metadata).toMatchObject({ scope: { t: { kind: 'unknown' } } });
      } else {
        for (const item of outputs) {
          assertNoQuote(item);
          if (variant === 'character')
            expect(item.metadata?.reason).toBe('character-disclosure-span-unverified');
        }
      }
      expect(JSON.stringify(outputs)).not.toMatch(
        /FUTURE SECRET|CURRENT FUTURE LABEL|arcRef|FUTURE PROMISE|FUTURE CHARACTER LABEL|FUTURE UPDATED NOTE|beat-accepted/,
      );
      for (const item of outputs)
        expect(estimateTextTokens(JSON.stringify(item))).toBeLessThanOrEqual(
          readBudget.total_tokens - readBudget.output_reserve,
        );
    }
  },
  90000,
);
