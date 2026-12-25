import { WORKSPACE_DIRECTORY_NAME } from '../../../../../../packages/shared-contracts/src/contracts/workspace-paths';
// Real main IPC/watch association, workflow, SQLite gate/action binding and fs writers.
// Only physical model replies, unused watchers/indexers and checkpoint Git effects are bounded fixtures.
import Database from 'better-sqlite3';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  ModelRef,
  NativeDialoguePorts,
  RunChapterChainSummary,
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
  runtime: undefined as
    | ReturnType<typeof import('@closure/desktop-agent')['createWorkflowRuntime']>
    | undefined,
  scenario: 'existing',
}));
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
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => {
  const module =
    await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...module,
    nativeDialoguePorts: new Proxy(
      {},
      { get: (_, key) => fixture.ports[key as keyof NativeDialoguePorts] },
    ),
    closeDialogueHostsForProject: async () => undefined,
  };
});
vi.mock('../../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: () => undefined }));
vi.mock('../../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'owned',
        name: 'Owned',
        protocol: 'openai-compatible',
        baseUrl: 'http://offline.invalid',
        apiKey: 'fixture',
        models: [{ id: 'bounded', name: 'Bounded', enabled: true, capability: 'text' }],
      },
    ],
  }),
}));
vi.mock('../../main/ipc/modelGatewayIpc', async (original) => ({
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
}));
vi.mock('../../main/ipc/gitIpc', () => ({
  isGitRepo: async () => true,
  initRepo: async () => undefined,
  statusCount: async () => 1,
  createNode: async (_project: string, label: string) => {
    checkpointCount++;
    if (fixture.scenario === 'post-failure' && label.startsWith('AI任务结束'))
      throw new Error('actual checkpoint fixture post failure');
    return { oid: '1'.repeat(40) };
  },
}));
let checkpointCount = 0;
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
vi.mock('../../main/ipc/projectLifecycle', () => ({
  deleteProject: vi.fn(),
  duplicateProject: vi.fn(),
  renameProject: vi.fn(),
  registerProjectLifecycleTeardownHook: vi.fn(),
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
vi.mock('../../main/sync', async (original) => {
  const module = await original<typeof import('../../main/sync')>();
  return {
    ...module,
    acceptChapterCandidate: async (...args: Parameters<typeof module.acceptChapterCandidate>) => {
      if (fixture.scenario === 'partial') {
        const hooks = args[6];
        args[6] = {
          ...hooks,
          afterWrite: async (segment) => {
            await hooks?.afterWrite?.(segment);
            if (segment.after.fileBytes.toString('utf8').includes(prose))
              throw new Error('after actual native mutation progress');
          },
        };
      }
      return module.acceptChapterCandidate(...args);
    },
  };
});
vi.mock('../../../../agent/src/nodes/chapter-chain', async (original) => {
  const module = await original<typeof import('../../../../agent/src/nodes/chapter-chain')>();
  const getLoops = () =>
    fixture.scenario.startsWith('full-')
      ? module.CHAPTER_CHAIN_LOOPS
      : [{ from: 'draft-writer-agent', through: 'route-agent', cap: 0 }];
  const mockCreateChapterChainNodes = (
    ...args: Parameters<typeof module.createChapterChainNodes>
  ): import('../../../../agent/src/contracts/run').ChainNodeDef[] => {
    if (fixture.scenario.startsWith('full-')) return module.createChapterChainNodes(...args);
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
              artifact: {
                text: result.content,
                wordCount: result.content?.length ?? 0,
                ...(fixture.scenario.startsWith('story-sync')
                  ? { chapterId: fixture.scenario === 'story-sync-foreign' ? 'foreign' : 'one' }
                  : {}),
              },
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
            artifact: {
              decision: fixture.scenario === 'content' ? 'escalate_user' : 'accept_as_truth',
              reason: 'Actual fixture route.',
            },
          }),
        },
      },
      ...(fixture.scenario === 'derived-failure'
        ? [
            {
              id: 'world-merge-node',
              node: {
                contract: null,
                run: async (input: import('../../../../agent/src/contracts/run').NodeRunInput) => {
                  expect(
                    readFileSync(path.join(input.run.projectPath, 'chapters/one.md'), 'utf8'),
                  ).toContain(prose);
                  throw new Error('Actual derived stage failed after body receipt');
                },
              },
            },
          ]
        : []),
      ...(['world-existing', 'world-create'].includes(fixture.scenario)
        ? module
            .createChapterChainNodes(...args)
            .filter(
              (node) => node.id.startsWith('world-extractor-') || node.id === 'world-merge-node',
            )
        : []),
      ...(fixture.scenario.startsWith('story-sync')
        ? module.createChapterChainNodes(...args).filter((node) => node.id === 'story-sync-agent')
        : []),
    ];
  };
  return {
    ...module,
    get CHAPTER_CHAIN_LOOPS() {
      return getLoops();
    },
    createChapterChainNodes: mockCreateChapterChainNodes,
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof module.createStandardChapterChainNodes>
    ) => ({
      ...module.createStandardChapterChainNodes(...args),
      chain: mockCreateChapterChainNodes(...args),
      loops: getLoops(),
    }),
  };
});
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import {
  registerBuiltinTools,
  setTaskSlotResolver,
  getGatewayServices,
  setDurableRunBridge,
  setTranscriptOutboxSource,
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
import { closeDb } from '../../main/db';
import {
  closeAllDurableStores,
  __resetDurableGatewayFacadeForTest,
} from '../../main/runtime/durableGatewayFacade';
import { installToolGatewayShellCore } from '../../main/ipc/toolGatewayInstall';
import { installDurableGatewayShellCore } from '../../main/ipc/durableGatewayInstall';
import { readChapterSummaryGeneration } from '../../main/db/worldStateRepository';
import {
  qualifyDerived,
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
import {
  readNativeManualChapterDetached,
  readNativeManualChapterLandingDetached,
} from '../../main/runtime/piDurable/nativeManualChapterRead';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '../../main/runtime/piDurable/nativeSessionPresentationWitness';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import { createFileRunBudgetPlanStore } from '../../main/runtime/piDurable/runPlanStore';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import { readNativeChapterAcceptedInputDetached } from '../../main/runtime/piDurable/dialogueHost';
import { readNativeMentionByteAssemblyDetached } from '../../main/runtime/piDurable/nativeManualChapterRead';
import { readMentionBasisJson } from '../../main/db/mentionLedgerRepository';
import { readEpisodeFeedback } from '../../main/db/feedbackLedgerRepository';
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
  if (fixture.handlers.has('project:unwatch'))
    await invoke('project:unwatch', eventFor(new Sender(0)));
  while (hosts.length) await hosts.pop()!.close();
  for (const root of roots.splice(0)) revokePath(root);
  vi.unstubAllEnvs();
  setExecuteToolFn(undefined);
  __clearGatewayServicesForTest();
  setDurableRunBridge(null);
  setTranscriptOutboxSource(null);
  closeAllDurableStores();
  __resetDurableGatewayFacadeForTest();
  closeDb();
  checkpointCount = 0;
});
const prose = '# 终稿标题\n\n保存的完整手动章节正文。主角抵达了新的地点，并完成自己的选择。';
it.each([
  { key: 'ML01', scenario: 'full-chain' as string },
  { key: 'ML03', scenario: 'full-derived-retry-twice' as string },
])(
  'native normal ledger $key manual original and retained body',
  async ({ key, scenario }) => {
    fixture.scenario = scenario;
    const root = mkdtempSync(path.join(tmpdir(), 'manual-chapter-'));
    roots.push(root);
    allowPath(root);
    const doc = createEmptyProjectDocument('Actual manual chapter');
    Object.assign(doc, {
      creative_brief: {
        rawRequirement: '主角抵达新城',
        genre: '都市奇幻',
        genre_tags: ['都市'],
        creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
      },
      world_setting: { premise: '现代城市有魔法' },
      outline_v2: {
        central_conflict: '主角须突破封锁抵达新城完成交接',
        main_goal: '抵达新城并查明真相',
        phases: [{ id: 'p1', title: '第一幕', goal: '启程前往新城' }],
      },
      asset_cards: [
        withPreWriteReadyProtagonist({
          id: 'lead',
          type: 'character',
          name: '主角',
          tier: 'core',
          summary: '果断的调查者',
          narrative: { storyFunction: 'protagonist' },
          desireAndBottomline: { coreDesire: '抵达新城' },
          personality: { coreTraits: ['冷静'] },
        }),
      ],
      scene_graph: {
        nodes: [
          { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
        ],
        edges: [],
        lines: [{ id: 'l1', name: '主线', topology_role: 'converging' }],
      },
      episode_outlines: [
        { id: 'ep1', index: 0, title: '开篇', core_event: '主角做出抉择并抵达新城' },
      ],
    });
    mkdirSync(path.join(root, 'settings'), { recursive: true });
    writeFileSync(
      path.join(root, 'settings/writing-rules.json'),
      JSON.stringify(PRE_WRITE_READY_WRITING_RULES),
    );
    writeFileSync(path.join(root, PRE_WRITE_STYLE_MARKDOWN_PATH), PRE_WRITE_READY_STYLE_MARKDOWN);
    mkdirSync(path.join(root, 'chapters'));
    const file = path.join(
      root,
      'chapters',
      ['create', 'world-create'].includes(scenario) ? '第01章.md' : 'one.md',
    );
    if (!['create', 'world-create'].includes(scenario)) {
      doc.novel = {
        chapters: [
          {
            id: 'one',
            title: '已有章',
            sort_order: 0,
            status: 'draft',
            sections: [{ id: 'one-s', sort_order: 0, content_file: 'chapters/one.md' }],
          },
        ],
        story_decisions: [],
      };
      writeFileSync(
        file,
        scenario === 'world-existing'
          ? '---\r\norder: 0\r\n---\r\n\r\n# 原有标题\r\n\r\n原有作者正文。'
          : '原有作者正文。',
      );
    }
    saveProject(root, doc);
    doc.meta.project_id = ensureProject({
      name: 'Actual manual chapter',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    }).projectId;
    saveProject(root, doc);
    _setAuthorProfilePathForTest(path.join(root, 'profile.md'));
    registerBuiltinTools();
    setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
    // Explicit supported product profile; the actual production installers own
    // the services. The genuine question/answer below supplies author permission.
    vi.stubEnv('CLOSURE_TOOL_GATEWAY', 'compat');
    vi.stubEnv('ORISON_TOOL_GATEWAY', undefined);
    vi.stubEnv('CLOSURE_DURABLE_RUNS', 'record');
    vi.stubEnv('ORISON_DURABLE_RUNS', undefined);
    const production = installToolGatewayShellCore();
    expect(installDurableGatewayShellCore(production)).toBe(true);
    expect(getGatewayServices()?.beginInvocation).toBeTypeOf('function');
    expect(getGatewayServices()?.recordEffectIntent).toBeTypeOf('function');
    expect(getGatewayServices()?.settleEffect).toBeTypeOf('function');
    expect(getGatewayServices()?.readInvocation).toBeTypeOf('function');
    const identity = resolveProjectWorkIdentity(root);
    if (!identity.ok) throw new Error(identity.errorKind);
    if (scenario === 'budget-exhausted' || scenario.startsWith('full-')) {
      mkdirSync(path.join(root, `${WORKSPACE_DIRECTORY_NAME}/runtime`), { recursive: true });
      writeFileSync(
        path.join(root, `${WORKSPACE_DIRECTORY_NAME}/run-budget-plans.json`),
        JSON.stringify({
          schema: 1,
          defaultPlanId: 'ordinary-default-v1',
          plans: {
            'ordinary-default-v1': {
              ceilingTokens: scenario === 'budget-exhausted' ? 10 : 1000000,
            },
          },
        }),
      );
    }
    const ledgerRefusals: string[] = [];
    const actionId = `actual-${scenario}`;
    const operation = manualChapterOperation(root, actionId);
    let models = 0,
      probeCalls = 0,
      bodyModels = 0,
      worldWrites = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        models++;
        const db = new Database(
          path.join(root, `${WORKSPACE_DIRECTORY_NAME}/runtime/pi-durable.sqlite`),
          { readonly: true },
        );
        try {
          const binding = db
            .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
            .get(operation.originalRequestId) as { binding_json: string };
          expect(binding).toBeDefined();
          expect(JSON.parse(binding.binding_json).authority.permissions).toEqual(['discussion']);
          const owner = db
            .prepare(
              "SELECT conversation_id FROM closure_pi_session_map WHERE business_id=? AND map_kind='session'",
            )
            .get(operation.sessionId) as { conversation_id: string };
          expect(
            (
              db
                .prepare(
                  "SELECT count(*) AS n FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.user'",
                )
                .get(Number(owner.conversation_id)) as { n: number }
            ).n,
          ).toBe(0);
        } finally {
          db.close();
        }
        if (scenario.startsWith('full-')) {
          const messages = call.payload.request.messages;
          const system = messages
            .filter((message) => message.role === 'system')
            .map((message) => message.content)
            .join('\n');
          let output: string,
            finishReason: 'stop' | 'length' = 'stop';
          if (system.includes('规划审核'))
            output = JSON.stringify({ verdict: 'pass', summary: 'Plan reviewed', findings: [] });
          else if (system.includes('出发核查员'))
            output =
              JSON.stringify({
                checklist: {
                  entities_checked: true,
                  sources_grounded: true,
                  gaps_cleared: true,
                  contradictions_zero: true,
                },
                pass: true,
                gaps: [],
                suggestions: [],
                archive_issues: [],
              }) + '\n<VERIFICATION_VERDICT_READY>';
          else if (system.includes('故事写作者')) {
            const prompt = String(
              messages.filter((message) => message.role === 'user').at(-1)?.content,
            );
            if (prompt.includes('<RESEARCH_BRIEF_READY>'))
              output =
                JSON.stringify({
                  plan: 'Use original scene',
                  entries: [],
                  issues: [],
                  execution_plan: [{ scene_ref: 's1', beat_coverage: 'Arrive in city' }],
                  deviations: [],
                }) + '\n<RESEARCH_BRIEF_READY>';
            else if (prompt.includes('<CAST_DECLARATION_READY>'))
              output =
                JSON.stringify({ synopsis: 'Arrive in city', present: [], mentioned: [] }) +
                '\n<CAST_DECLARATION_READY>';
            else {
              bodyModels++;
              const complete = JSON.stringify({
                title: 'Actual full chapter',
                text: prose,
                wordCount: 40,
                chapterId: 'one',
              });
              if (scenario === 'full-output-resume' && bodyModels === 1) {
                output = complete.slice(0, 48);
                finishReason = 'length';
              } else
                output =
                  (scenario === 'full-output-resume' ? complete.slice(48) : complete) +
                  '\n<DRAFT_READY>';
            }
          } else if (system.includes('路由判决'))
            output = JSON.stringify({
              decision: 'accept_as_truth',
              reason: 'Full chapter reviewed',
            });
          else if (system.includes('完整性审核'))
            output = JSON.stringify({
              findings: [],
              summary: 'Read complete chapter',
              degraded: false,
            });
          else if (system.includes('Reader-Audit'))
            output = JSON.stringify({
              verdict: 'pass',
              summary: 'Read complete chapter',
              dimensions: [],
              reasons: [],
            });
          else if (
            system.includes('Director') ||
            system.includes('导演') ||
            system.includes('编剧')
          )
            output = '{}';
          else {
            expect(readFileSync(file, 'utf8')).toContain(prose);
            output = JSON.stringify({
              storyTime: 0,
              title: 'Actual saved chapter',
              subjects: [],
              patches: [],
              beats: [],
              actions: [],
              warnings: [],
              summary: 'Saved chapter',
              degraded: false,
            });
          }
          return {
            model: 'bounded',
            text: output,
            finishReason,
            usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
          };
        }
        if (
          call.payload.request.messages.some(
            (message) =>
              message.role === 'system' &&
              typeof message.content === 'string' &&
              message.content.includes('规划审核'),
          )
        ) {
          return {
            model: 'bounded',
            text: JSON.stringify({ verdict: 'pass', summary: 'Plan reviewed', findings: [] }),
            finishReason: 'stop' as const,
            usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
          };
        }
        if (
          call.payload.request.messages.some(
            (message) =>
              message.role === 'user' && message.content === 'Next guarded actual manual model.',
          )
        ) {
          probeCalls++;
          return {
            model: 'bounded',
            text: 'Protected step passed own receipts.',
            finishReason: 'stop',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          };
        }
        if (
          scenario.startsWith('world-') &&
          !call.payload.request.messages.some(
            (message) =>
              message.role === 'user' && message.content === 'Actual bounded manual chapter node.',
          )
        ) {
          expect(readFileSync(file, 'utf8')).toContain(prose);
          return {
            model: 'bounded',
            text: JSON.stringify({
              storyTime: 0,
              title: '实际正文提取',
              subjects: [],
              patches: [],
            }),
            finishReason: 'stop',
            usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
          };
        }
        if (
          scenario.startsWith('story-sync') &&
          !call.payload.request.messages.some(
            (message) =>
              message.role === 'user' && message.content === 'Actual bounded manual chapter node.',
          )
        )
          return {
            model: 'bounded',
            text: JSON.stringify({
              summary: '真实正式反哺',
              patches: [
                {
                  field: 'creative_brief',
                  action: 'merge',
                  fieldVersion: 0,
                  generatedBy: 'story-sync-agent',
                  data: { tone: 'Actual manual feedback' },
                },
              ],
            }),
            finishReason: 'stop',
            usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
          };
        return {
          model: 'bounded',
          text: call.payload.request.messages.some(
            (message) =>
              message.role === 'user' && message.content === 'Actual bounded manual chapter node.',
          )
            ? prose
            : '{}',
          finishReason: 'stop',
          usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
        };
      },
    });
    gateway.setModelHardLimits('owned', 'bounded', {
      version: 1,
      provenance: 'manual-native-fixture',
      contextWindow: 100000,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      workbenchSources: sourceLifecycleReadPort,
      resolveWorkbenchIdentity: () => identity.identity,
      resolveWorkIdentity: () => identity.identity,
      runBudgetPlans: createFileRunBudgetPlanStore(root, () => undefined),
    });
    hosts.push(host);
    fixture.ports = {
      ...host.ports,
      prepareNativeManualChapter: async (envelope) => {
        await captureNativeManualChapterAction(envelope.request, envelope.capture);
        return host.ports.prepareNativeManualChapter!(envelope);
      },
      readNativeManualChapter: async (input) => {
        const op = 'author' in input ? input.author.operation : input.operation;
        const view = readNativeManualChapterDetached(
          op,
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
          'author' in input ? input.author : undefined,
        );
        if (!view) throw new Error('manual missing');
        return view;
      },
      createNativeChapterSourceValidator: (input) =>
        createNativeChapterSourceValidator({
          ...input,
          readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
          readReceipts: host.ports.readNativeOperationSourceReceipts!,
        }),
    };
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
    setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
    const runtime = fixture.runtime;
    const actualRun = runtime.runManualChapter.bind(runtime);
    let manualResult: Awaited<ReturnType<typeof actualRun>> | undefined;
    const runSpy = vi.spyOn(runtime, 'runManualChapter').mockImplementation(async (...args) => {
      const result = await actualRun(...args);
      manualResult = result;
      if (result.metadata?.type === 'workbench-chapter-landed') {
        if (scenario === 'source-after') writeFileSync(file, '外部作者落盘后改动。');
        const validator = await fixture.ports.createNativeChapterSourceValidator!({
          projectPath: root,
          operation,
        });
        await fixture.ports.runNativeOperationOneShot!({
          operation,
          role: 'plan-review',
          source: 'chapter-chain',
          invocationKey: `manual-proof:${actionId}`,
          attempt: 1,
          userContent: 'Next guarded actual manual model.',
          systemPrompt: 'Bounded proof.',
          validateSource: validator.validateSource,
        });
      }
      return result;
    });
    try {
      setExecuteToolFn(async (id, params, ctx) => {
        if (
          id === 'write_world_events' &&
          scenario.startsWith('full-derived-retry') &&
          ++worldWrites <= (scenario === 'full-derived-retry-twice' ? 2 : 1)
        )
          throw new Error('Physical derived tool failed before dispatch');
        try {
          return await handleToolExecute({
            toolId: id,
            params: params as Record<string, unknown>,
            ...ctx,
          });
        } catch (error) {
          if (id === 'feedback_ledger_write')
            ledgerRefusals.push(error instanceof Error ? error.message : String(error));
          throw error;
        }
      });
      const sender = new Sender(900 + roots.length);
      const event = eventFor(sender);
      await invoke('project:watch', event, root);
      const input = {
        ...(scenario === 'missing-nonce' ? {} : { actionId }),
        projectPath: root,
        episodeId: 'ep1',
        ...(['create', 'world-create'].includes(scenario) ? {} : { chapterId: 'one' }),
        chapterBrief: { goal: '主角抵达新城', tone: '紧张' },
      };
      let settled = false;
      const pending = invoke(
        'closure:run-chapter-chain',
        event,
        input,
      ) as Promise<RunChapterChainSummary>;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      if (scenario === 'missing-nonce') {
        expect(await pending).toMatchObject({ status: 'error' });
        expect(models).toBe(0);
        runSpy.mockRestore();
        return;
      }
      await vi.waitFor(
        async () => {
          if (settled) throw new Error(`early manual result ${JSON.stringify(await pending)}`);
          const authority = await host.ports.readNativeWorkbench!({
            projectPath: root,
            sessionId: operation.sessionId,
          });
          expect(authority?.question).toBeDefined();
        },
        { timeout: 5000 },
      );
      expect(models).toBe(0);
      expect(existsSync(file)).toBe(!['create', 'world-create'].includes(scenario));
      if (scenario === 'source-before')
        writeFileSync(
          path.join(root, 'project.yaml'),
          readFileSync(path.join(root, 'project.yaml'), 'utf8') +
            '\n# changed while author considered\n',
        );
      if (scenario === 'association-aba') {
        const other = mkdtempSync(path.join(tmpdir(), 'manual-other-'));
        roots.push(other);
        allowPath(other);
        saveProject(other, createEmptyProjectDocument('Other'));
        await invoke('project:watch', event, other);
        await invoke('project:watch', event, root);
      }
      if (scenario === 'cancel') await invoke('agent:abort-run', event, operation.sessionId);
      else {
        const authority = await host.ports.readNativeWorkbench!({
          projectPath: root,
          sessionId: operation.sessionId,
        });
        expect(authority!.question!.proposedScope.toolIds).toContain('record_episode_mentions');
        expect(
          authority!.question!.proposedScope.toolIds,
          'The actual closureChainIpc requestNativeWorkbenchExecution producer must offer feedback_ledger_write; never widen the answer',
        ).toContain('feedback_ledger_write');
        await host.ports.answerNativeWorkbenchExecution!({
          projectPath: root,
          sessionId: operation.sessionId,
          id: `answer-${scenario}`,
          questionId: authority!.question!.id,
          text: '本次精确范围可以。',
          allow: scenario !== 'denied',
          scope: scenario === 'denied' ? undefined : authority!.question!.proposedScope,
          expectedRevision: authority!.revision,
        });
        await runtime.refreshWorkbenchAuthority(operation.sessionId);
        runtime.resolveQuestion(
          operation.sessionId,
          `workbench-execution:${authority!.question!.id}`,
          { kind: 'write', text: '本次精确范围可以。' },
        );
      }
      if (scenario === 'content') {
        await vi.waitFor(
          () =>
            expect(
              runtime
                .listPendingQuestions(operation.sessionId)
                .some((question) => question.questionId.startsWith('chapter-content:')),
            ).toBe(true),
          { timeout: 5000 },
        );
        const question = runtime
          .listPendingQuestions(operation.sessionId)
          .find((question) => question.questionId.startsWith('chapter-content:'))!;
        const answer = await invoke(
          'agent:resolve-question',
          event,
          operation.sessionId,
          question.questionId,
          { kind: 'candidate', index: 0 },
          root,
        );
        expect(answer).toMatchObject({ fallback: false });
        expect(readFileSync(file, 'utf8')).toBe('原有作者正文。');
      }
      const result = await pending;
      runSpy.mockRestore();
      if (scenario === 'full-output-resume') {
        const prefix = JSON.stringify({
          title: 'Actual full chapter',
          text: prose,
          wordCount: 40,
          chapterId: 'one',
        }).slice(0, 48);
        expect(result.status, JSON.stringify(result)).toBe('paused');
        expect(result.chapterPersisted).toBeUndefined();
        expect(result.incompleteOutput).toEqual({ reason: 'output-limit', rawContent: prefix });
        expect(readFileSync(file, 'utf8')).toBe('原有作者正文。');
        const retained = await host.ports.readNativeChapterCheckpoint!({
          projectPath: root,
          parentSessionId: operation.sessionId,
          expectedRunId: result.runId,
        });
        expect(
          (retained?.snapshot as { artifacts: Record<string, unknown> }).artifacts[
            'draft.continuation'
          ],
        ).toMatchObject({ status: 'incomplete', rawContent: prefix });
        expect(
          (retained?.snapshot as { artifacts: Record<string, unknown> }).artifacts.chapter_accept,
        ).toBeUndefined();
        const resumed = (await invoke('closure:resume-chapter-chain', event, {
          projectPath: root,
          sessionId: operation.sessionId,
          chapterId: 'one',
          expectedRunId: result.runId,
          action: 'continue',
        })) as RunChapterChainSummary;
        expect(resumed.status, JSON.stringify(resumed)).toBe('completed');
        expect(resumed.chapterPersisted).toBe(true);
        expect(resumed.incompleteOutput).toBeUndefined();
        expect(bodyModels).toBe(2);
        expect(worldWrites).toBe(0);
        expect(readFileSync(file, 'utf8')).toContain(prose);
        const completed = runtime.getChainSnapshot(operation.sessionId)!;
        expect(completed.artifacts.native_chapter_operation).toMatchObject({
          operation: retained!.operation,
        });
        expect(completed.artifacts['world_state.events']).toMatchObject({
          writeErrors: [],
          generation: { published: true },
        });
        const db = new Database(
          path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
          { readonly: true },
        );
        try {
          expect(
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM closure_pi_occurrences WHERE tool_id='accept_chapter_candidate'",
              )
              .get(),
          ).toEqual({ n: 1 });
          expect(
            db
              .prepare(
                "SELECT DISTINCT json_extract(outcome_json,'$.runBudget.budgetRef') AS ref FROM closure_pi_attempts WHERE status!='denied'",
              )
              .all(),
          ).toEqual([{ ref: expect.any(String) }]);
          expect(
            db.prepare("SELECT COUNT(*) AS n FROM closure_pi_attempts WHERE status='denied'").get(),
          ).toEqual({ n: 0 });
        } finally {
          db.close();
        }
        return;
      }
      if (
        [
          'existing',
          'create',
          'world-existing',
          'world-create',
          'story-sync',
          'story-sync-foreign',
          'full-chain',
          'full-derived-retry',
          'full-derived-retry-twice',
        ].includes(scenario)
      ) {
        expect(result.chapterPersisted, JSON.stringify(result)).toBe(true);
        expect(readFileSync(file, 'utf8')).toContain(prose);
        expect(probeCalls).toBe(scenario.startsWith('full-') ? 0 : 1);
        expect(
          loadProject(root)!.novel!.chapters!.some(
            (chapter) =>
              chapter.id === (['create', 'world-create'].includes(scenario) ? '第01章' : 'one'),
          ),
        ).toBe(true);
      } else if (
        ['source-before', 'association-aba', 'denied', 'cancel', 'budget-exhausted'].includes(
          scenario,
        )
      ) {
        expect(models).toBe(0);
        expect(readFileSync(file, 'utf8')).toBe('原有作者正文。');
        expect(result.chapterPersisted).toBeUndefined();
      } else if (scenario === 'source-after') {
        expect(probeCalls).toBe(0);
        expect(readFileSync(file, 'utf8')).toBe('外部作者落盘后改动。');
        expect(result.status).toBe('recovery');
      } else if (scenario === 'partial') {
        expect(result.chapterPersisted).toBeUndefined();
        expect(result.status).toBe('recovery');
        expect(readFileSync(file, 'utf8')).toContain(prose);
      } else if (scenario === 'post-failure' || scenario === 'derived-failure') {
        expect(result.chapterPersisted, JSON.stringify(result)).toBe(true);
        expect(result.status).toBe(scenario === 'derived-failure' ? 'paused' : 'recovery');
        expect(readFileSync(file, 'utf8')).toContain(prose);
      }
      if (scenario === 'story-sync-foreign') {
        expect(loadProject(root)!.creative_brief?.tone).toBeUndefined();
        expect(manualResult?.metadata?.storySyncStage).toMatchObject({
          state: 'unknown',
          reason: 'native-story-sync-manual-target-mismatch',
        });
      }
      if (scenario === 'story-sync')
        expect(
          loadProject(root)!.creative_brief?.tone,
          JSON.stringify(manualResult?.metadata?.storySyncStage),
        ).toBe('Actual manual feedback');
      if (scenario.startsWith('world-')) {
        const snapshot = runtime.getChainSnapshot(operation.sessionId);
        const world = snapshot?.artifacts['world_state.events'] as
          | { generation?: { published?: boolean }; writeErrors?: unknown[] }
          | undefined;
        expect(world, JSON.stringify(snapshot)).toBeDefined();
        expect(world?.generation?.published, JSON.stringify(world)).toBe(true);
        expect(world?.writeErrors).toEqual([]);
        const db = new Database(
          path.join(root, `${WORKSPACE_DIRECTORY_NAME}/runtime/pi-durable.sqlite`),
          { readonly: true },
        );
        try {
          const rows = db
            .prepare(
              "SELECT status,evidence_json FROM closure_pi_occurrences WHERE tool_id='write_world_events'",
            )
            .all() as { status: string; evidence_json: string }[];
          expect(rows).toHaveLength(1);
          expect(rows[0].status).toBe('confirmed');
          expect(
            JSON.parse(rows[0].evidence_json).mutation.targets.some(
              (target: { kind: string }) => target.kind === 'world-project',
            ),
          ).toBe(true);
        } finally {
          db.close();
        }
      }
      if (scenario === 'full-chain') {
        const summary = runtime.getChainSnapshot(operation.sessionId)!.artifacts
          .chapter_summary_result;
        expect(summary, JSON.stringify(summary)).toMatchObject({ episodeId: 'ep1', ok: true });
      }
      if (result.chapterPersisted) {
        const saved = runtime.getChainSnapshot(operation.sessionId)!;
        const candidate = saved.artifacts
          .chapter_accept as import('@closure/shared-contracts').ChapterAcceptArtifact;
        const receipt = await readNativeManualChapterLandingDetached(
          {
            author: result.manualAuthor!,
            params: {
              chapterId: candidate.chapterId,
              runId: candidate.runId,
              candidate: candidate.candidate,
              ...(candidate.storyDecisions?.length
                ? { storyDecisions: candidate.storyDecisions }
                : {}),
              ...(saved.artifacts.chapter_creation_plan
                ? { createPlan: saved.artifacts.chapter_creation_plan, episodeId: 'ep1' }
                : {}),
            },
          },
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
        );
        expect(receipt?.toolId).toBe('accept_chapter_candidate');
        expect(
          receipt?.mutation.targets.some(
            (target) => target.kind === 'chapter-source' && target.after.fileSha256,
          ),
        ).toBe(true);
        const report = runtime.getChainSnapshot(operation.sessionId)?.artifacts['compile_report'] as
          | {
              read_context?: {
                inputs: Array<{ status: string; native_entry_id?: string; model_ref?: unknown }>;
              };
            }
          | undefined;
        expect(
          report?.read_context?.inputs.some(
            (input) =>
              input.status === 'native-answer-committed' &&
              input.native_entry_id &&
              input.model_ref,
          ),
          JSON.stringify(report),
        ).toBe(true);
        expect(JSON.stringify(report)).not.toContain('Actual bounded manual chapter node.');
        const usage = await host.ports.readNativeOperationUsage!({ operation });
        expect(usage.complete).toBe(true);
        expect(usage.calls).toBe(models);
        expect(usage.totalTokens).toBeGreaterThan(0);
        expect(usage.heldTokens).toBe(
          usage.byCallKey.reduce((total, call) => total + call.heldTokens, 0),
        );
        expect(usage.hasUnknown).toBe(usage.byCallKey.some((call) => call.hasUnknown));
        expect(usage.totalTokens + usage.heldTokens).toBeLessThanOrEqual(8_000_000);
        const db = new Database(
          path.join(root, `${WORKSPACE_DIRECTORY_NAME}/runtime/pi-durable.sqlite`),
          { readonly: true },
        );
        try {
          expect(
            (
              db
                .prepare(
                  "SELECT count(*) AS n FROM closure_pi_occurrences WHERE tool_id='accept_chapter_candidate'",
                )
                .get() as { n: number }
            ).n,
          ).toBe(1);
        } finally {
          db.close();
        }
      }
      if (scenario.startsWith('full-derived-retry')) {
        expect(result.status, JSON.stringify(result)).toBe('paused');
        const failedDb = new Database(
          path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
          { readonly: true },
        );
        try {
          const rows = failedDb
            .prepare(
              "SELECT status,result_json FROM closure_pi_occurrences WHERE tool_id='write_world_events'",
            )
            .all() as { status: string; result_json: string }[];
          expect(rows).toHaveLength(1);
          expect(rows[0].status).toBe('failed-no-effect');
          expect(JSON.parse(rows[0].result_json).metadata.nativeLeafDisposition.status).toBe(
            'failed-no-effect',
          );
        } finally {
          failedDb.close();
        }
        const beforeBody = readFileSync(file);
        const previousNative = structuredClone(
          runtime.getChainSnapshot(operation.sessionId)!.artifacts.native_chain_execution,
        ) as { nodes: Record<string, { attempt: number; completed: boolean }>; loops: unknown };
        let resumed = (await invoke('closure:resume-chapter-chain', event, {
          projectPath: root,
          sessionId: operation.sessionId,
          chapterId: 'one',
          expectedRunId: result.runId,
          action: 'continue',
        })) as RunChapterChainSummary;
        if (scenario === 'full-derived-retry-twice') {
          // Main reports recovery for the failed retry; its actual native checkpoint remains paused.
          expect(resumed.status, JSON.stringify(resumed)).toBe('recovery');
          expect(resumed.runId).not.toBe(result.runId);
          const retained = await host.ports.readNativeChapterCheckpoint!({
            projectPath: root,
            parentSessionId: operation.sessionId,
            expectedRunId: resumed.runId,
          });
          expect(retained?.snapshot).toMatchObject({
            runId: resumed.runId,
            status: 'paused',
            currentNodeId: 'world-merge-node',
            artifacts: {
              chapter_accept: { runId: result.runId },
              native_chain_execution: {
                nodes: { 'world-merge-node': { attempt: 2, completed: false } },
              },
            },
          });
          const db = new Database(
            path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
            { readonly: true },
          );
          try {
            expect(
              db
                .prepare(
                  'SELECT status,claim_id FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
                )
                .get(root, operation.sessionId),
            ).toEqual({ status: 'paused', claim_id: null });
          } finally {
            db.close();
          }
          expect(readFileSync(file)).toEqual(beforeBody);
          resumed = (await invoke('closure:resume-chapter-chain', event, {
            projectPath: root,
            sessionId: operation.sessionId,
            chapterId: 'one',
            expectedRunId: resumed.runId,
            action: 'continue',
          })) as RunChapterChainSummary;
        }
        expect(resumed.status, JSON.stringify(resumed)).toBe('completed');
        expect(resumed.chapterPersisted).toBe(true);
        expect(bodyModels).toBe(1);
        expect(worldWrites).toBe(scenario === 'full-derived-retry-twice' ? 3 : 2);
        expect(readFileSync(file)).toEqual(beforeBody);
        const snapshot = runtime.getChainSnapshot(operation.sessionId)!;
        expect(snapshot.artifacts.native_chain_execution).toMatchObject({
          nodes: {
            'world-merge-node': {
              attempt: scenario === 'full-derived-retry-twice' ? 3 : 2,
              completed: true,
            },
          },
        });
        expect((snapshot.artifacts.native_chain_execution as typeof previousNative).loops).toEqual(
          previousNative.loops,
        );
        for (const [id, entry] of Object.entries(previousNative.nodes))
          if (entry.completed)
            expect(
              (snapshot.artifacts.native_chain_execution as typeof previousNative).nodes[id],
              id,
            ).toEqual(entry);
        expect(
          (snapshot.artifacts['world_state.events'] as { writeErrors: unknown[] }).writeErrors,
        ).toEqual([]);
        expect(
          snapshot.artifacts.chapter_summary_result,
          JSON.stringify(snapshot.artifacts.chapter_summary_result),
        ).toMatchObject({ episodeId: 'ep1', ok: true });
        const budgetDb = new Database(
          path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
          { readonly: true },
        );
        try {
          expect(
            budgetDb
              .prepare(
                "SELECT DISTINCT json_extract(outcome_json,'$.runBudget.budgetRef') AS ref FROM closure_pi_attempts WHERE status!='denied'",
              )
              .all(),
          ).toEqual([{ ref: expect.any(String) }]);
          expect(
            budgetDb
              .prepare(
                "SELECT COUNT(*) AS n FROM closure_pi_occurrences WHERE tool_id='accept_chapter_candidate'",
              )
              .get(),
          ).toEqual({ n: 1 });
        } finally {
          budgetDb.close();
        }
      }
      if (scenario === 'full-chain' || scenario.startsWith('full-derived-retry')) {
        const summary = readChapterSummaryGeneration(identity.identity.registryId, 'ep1');
        expect(summary?.generation).toBeGreaterThan(0);
        expect(JSON.parse(summary!.basisJson!).sourceRefs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ domain: 'world-generation', sourceId: 'ep1' }),
          ]),
        );
        const qualification = await qualifyDerived({
          projectPath: root,
          product: { work: identity.identity, domain: 'chapter-summary', sourceId: 'ep1' },
        });
        expect(qualification.status, JSON.stringify(qualification)).toBe('current');
      }
      const beforeModels = models;
      const retained = (await invoke(
        'closure:run-chapter-chain',
        event,
        input,
      )) as RunChapterChainSummary;
      expect(retained.manualAuthor).toEqual(result.manualAuthor);
      expect(retained.chapterPersisted).toBe(result.chapterPersisted);
      expect(models).toBe(beforeModels);
      const accepted = readNativeChapterAcceptedInputDetached(operation);
      expect(accepted.original).toEqual({ kind: 'manual-chapter', author: result.manualAuthor });
      expect(accepted.historical.authorSha256).toBe(nativeSourceHash(result.manualAuthor));
      expect(accepted.bodyReceipt.toolId).toBe('accept_chapter_candidate');
      expect(accepted.historical.body).toBe(prose);
      expect(accepted.historical.runId).toBe(accepted.candidate.runId);
      expect(accepted.historical.candidateSha256).toBe(nativeSourceHash(accepted.candidate));
      if (key === 'ML03') expect(accepted.candidate.runId).not.toBe(accepted.checkpoint.ref.runId);
      const finished = runtime.getChainSnapshot(operation.sessionId)!;
      expect(
        finished.artifacts.mention_signals,
        JSON.stringify(finished.artifacts.mention_signals),
      ).toMatchObject({ ok: true });
      const basis = JSON.parse(readMentionBasisJson(doc.meta.project_id!, 'ep1')!);
      expect(
        readNativeMentionByteAssemblyDetached(
          {
            operation,
            occurrenceKey: basis.native.occurrenceKey,
            paramsHash: basis.native.paramsHash,
            manifestRevision: basis.native.manifestRevision,
          },
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
        ),
      ).toMatchObject({ generation: basis.generation, toolId: 'record_episode_mentions' });
      // Positive acceptance requires the real producer's question and its actual
      // answer. A body receipt or a test-edited scope cannot supply this tool grant.
      const feedback = readEpisodeFeedback(doc.meta.project_id!, 'ep1');
      expect(
        feedback,
        JSON.stringify({
          operation,
          feedback_ledger: finished.artifacts.feedback_ledger,
          nativeResult: manualResult,
          ledgerRefusals,
        }),
      ).toHaveLength(3);
      for (const row of feedback) expect(row.payload).toEqual(finished.artifacts[row.artifactKey]);
      expect(finished.artifacts.feedback_ledger).toMatchObject({
        written: ['review.latest', 'emotion_verify_result', 'completeness_verify_result'],
        failed: [],
        unknown: [],
      });
      expect(ledgerRefusals).toEqual([]);
      const originalDigest = accepted.historical;
      await host.close();
      const cold = readNativeManualChapterDetached(
        operation,
        DEFAULT_NATIVE_DIALOGUE_ACTOR,
        result.manualAuthor,
      );
      expect(cold?.author).toEqual(result.manualAuthor);
      expect(cold?.basis.document).toBeDefined();
      if (scenario === 'derived-failure') expect(cold?.result).toBeUndefined();
      else expect(cold?.result).toBeDefined();
      if (scenario === 'content') {
        expect(cold?.contentQuestions).toHaveLength(1);
        expect(cold?.contentQuestions[0].answer?.answer).toMatchObject({
          kind: 'candidate',
          index: 0,
          text: '保留草稿，先讨论问题',
        });
      }
      if (scenario === 'post-failure')
        expect(cold?.result?.postCheckpointFailure).toBe('workbench-checkpoint-post-failed');
      if (
        scenario !== 'denied' &&
        !['cancel', 'source-before', 'association-aba', 'budget-exhausted'].includes(scenario)
      )
        expect(cold?.checkpoint).toBeDefined();
      expect(nativeSourceHash(cold?.basis)).toBeDefined();
      expect(readNativeChapterAcceptedInputDetached(operation).historical).toEqual(originalDigest);
    } finally {
      runSpy.mockRestore();
    }
  },
  480000,
);
