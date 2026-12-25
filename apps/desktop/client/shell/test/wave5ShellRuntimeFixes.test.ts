/**
 * Wave 5 Shell Runtime Fixes Verification Suite:
 * Covers P0-03, P0-04, P0-05, P0-06, P0-07, P0-08, P0-10, P0-12, P1-07, P1-14, P1-17.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  VISUAL_STUDIO_IPC_CHANNELS,
  WORLD_SIM_V2_IPC_CHANNELS,
  applyAssetCardActionsWithGuard,
  episodeOutlinesSchema,
  type AssetCard,
  type ModelRef,
  type NativeReadContextQuestion,
  type PiNativeToolCall,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';
import { buildSyntheticPngWithTextChunks } from '@closure/shared-contracts/server';

const state = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => state.home || actual.homedir(),
    default: { ...actual, homedir: () => state.home || actual.homedir() },
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => state.home || os.tmpdir(), isPackaged: false },
  BrowserWindow: {
    getAllWindows: () => [],
    fromWebContents: () => ({ webContents: { mainFrame: { routingId: 1, processId: 1 } } }),
  },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      state.handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      state.handlers.delete(channel);
    }),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  nativeImage: {
    createFromDataURL: vi.fn(() => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) })),
    createFromBuffer: vi.fn(() => ({
      isEmpty: () => false,
      getSize: () => ({ width: 512, height: 512 }),
    })),
  },
  shell: {
    trashItem: vi.fn(async (filePath: string) => {
      fs.unlinkSync(filePath);
    }),
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));

vi.mock('../main/ipc/configIpc', () => ({ readModelConfigFromDisk: () => ({ keys: [] }) }));
vi.mock('../main/runtime/modelGateway/modelResolution', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/runtime/modelGateway/modelResolution')>()),
  resolveModel: (ref: ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
}));
vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/modelGatewayIpc')>()),
  resolveModel: (ref: ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('unexpected provider');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected provider');
  },
}));

import { closeDb } from '../main/db';
import { ensureProject, SHOWCASE_SANDBOX_PROJECT_ID } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { getVisualAsset, upsertVisualAsset } from '../main/db/visualRegistryRepository';
import { listActorAgendaClocks, listFactionWorldClocks } from '../main/db/worldSimV2Repository';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { assetCardsUpdateHandler } from '../main/ipc/toolHandlers/assetCardsHandlers';
import { episodeOutlinesUpdateHandler } from '../main/ipc/toolHandlers/episodeOutlinesHandlers';
import { genreContractUpdateHandler } from '../main/ipc/toolHandlers/genreContractHandlers';
import { sceneGraphUpdateHandler } from '../main/ipc/toolHandlers/sceneGraphHandlers';
import { evaluateProjectPreWriteReadiness } from '../main/ipc/closureChainIpc';
import { syncChapterMetaInProjectDocumentUnlocked } from '../main/ipc/chapterTitleSync';
import { registerProjectFileIpc } from '../main/ipc/projectFileIpc';
import { registerWorldSimV2Ipc } from '../main/ipc/worldSimV2Ipc';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import {
  VisualPipelineService,
  createControlledVisualPipelineExecutor,
  estimateVisualProposalCost,
  resolveProposalItemPrompt,
} from '../main/imageStudio/visualPipelineService';
import { captureNativeAuthorOperation } from '../main/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../main/runtime/piDurable/modelsGateway';
import { rmBestEffort } from './rmBestEffort';

const mainFrame = { routingId: 1, processId: 1 };
const mainFrameEvent = {
  sender: { id: 1, isDestroyed: () => false, mainFrame },
  senderFrame: mainFrame,
};

const hosts: ClosureDialogueHost[] = [];
const allowedRoots: string[] = [];

function makeTempProject(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(state.home, prefix));
  allowPath(dir);
  allowedRoots.push(dir);
  return dir;
}

function toolCtx(projectDir: string, params: Record<string, unknown>) {
  return {
    params,
    projectDir,
    sessionId: 'w5-test-session',
    abort: new AbortController().signal,
  };
}

function makePng(prompt = '1girl, moonlight'): Buffer {
  return Buffer.from(
    buildSyntheticPngWithTextChunks(832, 1216, [
      { kind: 'tEXt', keyword: 'Description', text: prompt },
    ]),
  );
}

beforeEach(() => {
  state.home = fs.mkdtempSync(path.join(os.tmpdir(), 'w5-shell-runtime-home-'));
  fs.mkdirSync(path.join(state.home, '.closure', 'data'), { recursive: true });
  state.handlers.clear();
});

afterEach(async () => {
  while (hosts.length) {
    await hosts.pop()!.close();
  }
  closeDb();
  resetSqliteVecState();
  for (const dir of allowedRoots.splice(0)) {
    revokePath(dir);
  }
  if (state.home) {
    rmBestEffort(state.home);
    state.home = '';
  }
  vi.clearAllMocks();
});

describe('Wave 5 Shell Runtime Fixes (P0-03/04/06/07/08/10/12 & P1-07/14/17)', () => {
  it('P0-03: blocks agent_tool set_card_lock(locked: false) in single-batch unlock+mutate/remove attack', async () => {
    const dir = makeTempProject('p0-03-');
    const doc = createEmptyProjectDocument('锁卡对抗书', 'novel') as Record<string, any>;
    doc.asset_cards = [
      {
        id: 'char-hero',
        type: 'character',
        name: '林晚照',
        locked: true,
        lockScope: 'core_identity',
        personality: { coreTraits: ['冷静'] },
      },
      {
        id: 'item-relic',
        type: 'prop',
        name: '古玉',
        locked: true,
        lockScope: 'full_card',
      },
    ];
    saveProject(dir, doc as any);

    const attackPatch = await assetCardsUpdateHandler(
      toolCtx(dir, {
        actions: [
          { op: 'set_card_lock', cardId: 'char-hero', locked: false },
          { op: 'remove_card', cardId: 'char-hero' },
        ],
      }),
    );
    expect(attackPatch.metadata).toMatchObject({
      ok: false,
      isError: true,
      applied: false,
      code: 'LOCKED_CARD_PROTECTED',
    });
    expect(attackPatch.output).toContain('LOCKED_CARD_PROTECTED');

    const attackAuto = await assetCardsUpdateHandler(
      toolCtx(dir, {
        autoApply: true,
        actions: [
          { op: 'set_card_lock', cardId: 'item-relic', locked: false },
          { op: 'update_card', cardId: 'item-relic', patch: { name: '篡改名' } },
        ],
      }),
    );
    expect(attackAuto.metadata).toMatchObject({
      ok: false,
      isError: true,
      applied: false,
      code: 'LOCKED_CARD_PROTECTED',
    });
    const persisted = loadProject(dir) as Record<string, any>;
    expect(persisted.asset_cards).toHaveLength(2);
    expect(persisted.asset_cards[0].locked).toBe(true);
    expect(persisted.asset_cards[1].name).toBe('古玉');
  });

  it('P0-04: evaluateProjectPreWriteReadiness honors explicit outlineDepth="skeleton" without blocking on missing scene_graph', async () => {
    const dir = makeTempProject('p0-04-');
    const doc = createEmptyProjectDocument('骨架测试书', 'novel') as Record<string, any>;
    doc.creative_brief = { rawRequirement: '都市悬疑探案', genre: '悬疑', tone: '冷峻' };
    doc.outline_v2 = { central_conflict: '真相与权力的博弈', main_goal: '揭开旧案', phases: [] };
    doc.episode_outlines = [{ id: 'ep-1', index: 0, title: '第一幕', core_event: '发现密信' }];
    doc.asset_cards = [{ id: 'char-p', type: 'character', name: '陆沉', characterTier: 'S' }];
    doc.scene_graph = {
      nodes: [],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 0,
      updatedBy: 'user',
    };
    saveProject(dir, doc as any);
    fs.mkdirSync(path.join(dir, 'settings'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      JSON.stringify({ pov: 'third' }),
    );

    const standardRes = await evaluateProjectPreWriteReadiness(dir, {
      episodeId: 'ep-1',
      chapterBrief: { goal: '推进调查' } as any,
    });
    expect(standardRes.failedChecks.some((c) => c.checkId === 'plot.episode_scenes')).toBe(true);

    const skeletonRes = await evaluateProjectPreWriteReadiness(dir, {
      episodeId: 'ep-1',
      outlineDepth: 'skeleton',
      chapterBrief: { goal: '推进调查' } as any,
    });
    expect(skeletonRes.failedChecks.some((c) => c.checkId === 'plot.episode_scenes')).toBe(false);
    const sceneCheck = skeletonRes.checks.find((c) => c.checkId === 'plot.episode_scenes');
    expect(sceneCheck?.passed).toBe(true);
    expect(sceneCheck?.details?.degradedWithoutSceneGraph).toBe(true);
  });

  it('P0-06: authorized execution session refreshes author POV readContext across factsHash drift & sequential chapter progression while keeping reader/character POV and unwritten future chapters fail-closed', async () => {
    const root = makeTempProject('p0-06-');
    const ep1 = 'ep-11111111-1111-4111-8111-111111111111';
    const ep2 = 'ep-22222222-2222-4222-8222-222222222222';
    const ep3 = 'ep-33333333-3333-4333-8333-333333333333';
    const doc = createEmptyProjectDocument('连写测试书') as Record<string, any>;
    doc.episode_outlines = episodeOutlinesSchema.parse([
      { id: ep1, index: 0, title: '雨夜启程', chapterId: 'ch-0001' },
      { id: ep2, index: 1, title: '风雪客栈', chapterId: 'ch-0002' },
      { id: ep3, index: 2, title: '终局伏笔' },
    ]);
    doc.novel = {
      chapters: [{ id: 'ch-0001', title: '雨夜启程', sort_order: 0, sections: [] }],
      story_decisions: [],
    };
    saveProject(root, doc as any);
    ensureProject({
      name: '连写测试书',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });

    const model: ModelRef = { keyId: 'owned', modelId: 'bounded' };
    const specs: PiNativeToolSpec[] = [
      { id: 'ask_author', description: 'Ask author', parametersJson: { type: 'object' } },
      { id: 'write_chapter', description: 'Write chapter', parametersJson: { type: 'object' } },
    ];
    let step = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        step += 1;
        if (step === 1) {
          return {
            model: 'bounded',
            text: 'Ask author scope',
            finishReason: 'tool_use',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            toolCalls: [
              {
                id: 'tc-ask-1',
                name: 'ask_author',
                arguments: JSON.stringify({
                  question: '选择阅读范围',
                  readContextChoices: [
                    {
                      episodeId: ep1,
                      selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
                    },
                  ],
                }),
              },
            ],
          };
        }
        if (step === 2) {
          return {
            model: 'bounded',
            text: 'Continue writing chapter 2 after adding character card',
            finishReason: 'tool_use',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            toolCalls: [
              {
                id: 'tc-write-2',
                name: 'write_chapter',
                arguments: JSON.stringify({ episodeId: ep2 }),
              },
            ],
          };
        }
        return {
          model: 'bounded',
          text: 'Done',
          finishReason: 'stop',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        };
      },
    });
    gateway.setModelHardLimits('owned', 'bounded', {
      version: 1,
      provenance: 'w5',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    gateway.setModelHardLimits('default', 'default', {
      version: 1,
      provenance: 'w5',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    hosts.push(host);

    const capture = captureNativeAuthorOperation(
      { projectPath: root, permissionMode: 'discussion', tools: specs, roleToolCandidates: {} },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1_000_000 }),
    );
    const op1 = { projectPath: root, sessionId: 'S-p0-06', originalRequestId: 'req-p0-06-1' };
    let publishedQ: NativeReadContextQuestion | undefined;
    let afterCardDriftRead: any;
    let sequentialEp2Read: any;
    let skipFutureEp3Read: any;

    let callbackError: unknown;
    const turnRes = await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: op1.sessionId,
        requestId: op1.originalRequestId,
        userContent: '开始写章',
        permissionMode: 'discussion',
        modelRef: model,
        tools: specs,
        operationCapture: capture,
        runPlan: { planId: 'owned' },
        maxRounds: 3,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call: PiNativeToolCall) => {
        try {
          const occ = {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          };
          if (call.toolName === 'ask_author') {
            // Grant session-scoped execution authority
            const reqWb = await host.ports.requestNativeWorkbenchExecution!({
              projectPath: root,
              sessionId: op1.sessionId,
              id: 'req-wb-session',
              text: '授权会话写章',
              expectedRevision: 0,
              scope: {
                taskId: op1.originalRequestId,
                goal: '连续写章',
                targets: [
                  { domain: 'chapter', id: ep1 },
                  { domain: 'chapter', id: ep2 },
                ],
                toolIds: ['write_chapter', 'asset_cards_update'],
                termination: { kind: 'continuing', condition: '直到作者撤销' },
              },
            });
            await host.ports.answerNativeWorkbenchExecution!({
              projectPath: root,
              sessionId: op1.sessionId,
              id: 'ans-wb-session',
              questionId: 'req-wb-session',
              text: '允许',
              allow: true,
              scope: reqWb.question!.proposedScope,
              expectedRevision: reqWb.revision,
            });

            // 1. Before any ask_author, sequential fallback allows ep2 (since ch-0001 landed), but blocks ep3 (ch-0002 not landed yet!)
            sequentialEp2Read = await host.ports.readNativeReadContext!({
              ...op1,
              source: 'ordinary',
              episodeId: ep2,
              toolOccurrence: occ,
            });
            skipFutureEp3Read = await host.ports.readNativeReadContext!({
              ...op1,
              source: 'ordinary',
              episodeId: ep3,
              toolOccurrence: occ,
            });

            // 2. Publish & answer whole-book-author-plan + author POV
            publishedQ = await host.ports.publishNativeReadContextQuestion!({
              operation: op1,
              toolOccurrence: occ,
              params: call.args,
              questionId: 'read-context:p0-06',
              choices: (call.args as any).readContextChoices,
            });
            // Verify raw UUID episodeId is NOT exposed in candidate detail
            expect(publishedQ.candidates[0]!.detail).not.toContain(ep1);
            expect(publishedQ.candidates[0]!.detail).toContain('雨夜启程');

            const ans = {
              kind: 'candidate' as const,
              index: 0,
              text: publishedQ.candidates[0]!.headline,
            };
            await host.ports.answerNativeReadContextQuestion!({
              projectPath: root,
              sessionId: op1.sessionId,
              ref: publishedQ.ref,
              answer: ans,
            });
            return { output: 'ok', metadata: { authorAnswer: ans } };
          }

          // Round 2 (write_chapter): mutate project.yaml (add a new character card -> changes factsHash!)
          const updatedDoc = loadProject(root) as Record<string, any>;
          updatedDoc.asset_cards = [{ id: 'char-new', type: 'character', name: '苏晚萤' }];
          saveProject(root, updatedDoc as any);

          // Read for ep2 after factsHash drift: MUST auto-refresh seamlessly in execution author POV!
          afterCardDriftRead = await host.ports.readNativeReadContext!({
            ...op1,
            source: 'ordinary',
            episodeId: ep2,
            toolOccurrence: occ,
          });
          return { output: 'wrote-ep2' };
        } catch (err) {
          callbackError = err;
          throw err;
        }
      },
    );
    expect(callbackError).toBeUndefined();
    expect(turnRes, JSON.stringify(turnRes)).toMatchObject({ status: 'completed' });

    expect(sequentialEp2Read).toMatchObject({
      status: 'qualified',
      context: {
        target: { episodeId: ep2, targetOrdinal: 1 },
        h: { kind: 'chapter-bounded', targetOrdinal: 1 },
      },
    });
    expect(skipFutureEp3Read).toMatchObject({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });
    expect(afterCardDriftRead).toMatchObject({
      status: 'qualified',
      context: {
        target: { episodeId: ep2 },
        h: { kind: 'whole-book-author-plan' },
        pov: { kind: 'author' },
      },
    });

    // 4. Non-author POV (`reader`) MUST stay 100% Fail-Closed after factsHash drift even under active execution grant!
    let readerStep = 0;
    let readerDriftRead: any;
    let readerCallbackError: unknown;
    const readerGateway = createGatewayModels({
      gatewayDispatch: async () => {
        readerStep += 1;
        if (readerStep === 1) {
          return {
            model: 'bounded',
            text: 'Ask reader POV scope',
            finishReason: 'tool_use',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            toolCalls: [
              {
                id: 'tc-ask-reader',
                name: 'ask_author',
                arguments: JSON.stringify({
                  question: '选择读者视角',
                  readContextChoices: [
                    {
                      episodeId: ep1,
                      selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
                    },
                  ],
                }),
              },
            ],
          };
        }
        if (readerStep === 2) {
          return {
            model: 'bounded',
            text: 'Attempt read after drift under reader POV',
            finishReason: 'tool_use',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            toolCalls: [
              {
                id: 'tc-write-reader',
                name: 'write_chapter',
                arguments: JSON.stringify({ episodeId: ep1 }),
              },
            ],
          };
        }
        return {
          model: 'bounded',
          text: 'Done',
          finishReason: 'stop',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        };
      },
    });
    readerGateway.setModelHardLimits('owned', 'bounded', {
      version: 1,
      provenance: 'w5',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const readerHost = await openClosureDialogueHost({
      projectPath: root,
      gateway: readerGateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    hosts.push(readerHost);
    const opReader = {
      projectPath: root,
      sessionId: 'S-p0-06-reader',
      originalRequestId: 'req-p0-06-reader-1',
    };
    await readerHost.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: opReader.sessionId,
        requestId: opReader.originalRequestId,
        userContent: '读者视角审读',
        permissionMode: 'discussion',
        modelRef: model,
        tools: specs,
        operationCapture: capture,
        runPlan: { planId: 'owned' },
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call: PiNativeToolCall) => {
        try {
          const occ = {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          };
          if (call.toolName === 'ask_author') {
            const reqWb = await readerHost.ports.requestNativeWorkbenchExecution!({
              projectPath: root,
              sessionId: opReader.sessionId,
              id: 'req-wb-reader',
              text: '授权会话',
              expectedRevision: 0,
              scope: {
                taskId: opReader.originalRequestId,
                goal: '读者视角审读',
                targets: [{ domain: 'chapter', id: ep1 }],
                toolIds: ['write_chapter'],
                termination: { kind: 'continuing', condition: '直到撤销' },
              },
            });
            await readerHost.ports.answerNativeWorkbenchExecution!({
              projectPath: root,
              sessionId: opReader.sessionId,
              id: 'ans-wb-reader',
              questionId: 'req-wb-reader',
              text: '允许',
              allow: true,
              scope: reqWb.question!.proposedScope,
              expectedRevision: reqWb.revision,
            });
            const q = await readerHost.ports.publishNativeReadContextQuestion!({
              operation: opReader,
              toolOccurrence: occ,
              params: call.args,
              questionId: 'read-context:p0-06-reader',
              choices: (call.args as any).readContextChoices,
            });
            const ans = { kind: 'candidate' as const, index: 0, text: q.candidates[0]!.headline };
            await readerHost.ports.answerNativeReadContextQuestion!({
              projectPath: root,
              sessionId: opReader.sessionId,
              ref: q.ref,
              answer: ans,
            });
            return { output: 'ok', metadata: { authorAnswer: ans } };
          }
          const doc2 = loadProject(root) as Record<string, any>;
          doc2.asset_cards = [
            ...(doc2.asset_cards ?? []),
            { id: 'char-2', type: 'character', name: '林墨' },
          ];
          saveProject(root, doc2 as any);
          readerDriftRead = await readerHost.ports.readNativeReadContext!({
            ...opReader,
            source: 'ordinary',
            episodeId: ep1,
            toolOccurrence: occ,
          });
          return { output: 'checked-reader' };
        } catch (err) {
          readerCallbackError = err;
          throw err;
        }
      },
    );
    expect(readerCallbackError).toBeUndefined();
    expect(readerDriftRead).toMatchObject({ status: 'unavailable', reason: 'source-changed' });
  }, 30_000);

  it('P0-07: world-sim-v2:apply-starter-pack seeds SQLite faction/actor clocks idempotently and blocks 00000 showcase sandbox', async () => {
    const dir = makeTempProject('p0-07-');
    const doc = createEmptyProjectDocument('世界模拟启动包书', 'novel') as Record<string, any>;
    doc.asset_cards = [
      { id: 'char-elder', type: 'character', name: '青玄长老', characterTier: 'A' },
    ];
    saveProject(dir, doc as any);
    const proj = ensureProject({
      name: '世界模拟启动包书',
      type: 'novel',
      localFingerprint: path.resolve(dir),
      path: path.resolve(dir),
    });

    const dispose = registerWorldSimV2Ipc();
    try {
      const applyStarterPack = state.handlers.get(WORLD_SIM_V2_IPC_CHANNELS.applyStarterPack)!;
      expect(applyStarterPack).toBeTypeOf('function');

      const first = (await applyStarterPack(mainFrameEvent, {
        projectPath: dir,
        packId: 'worldsim-xianxia-cultivation',
      })) as any;
      expect(first.ok).toBe(true);
      expect(first.createdFactionClockCount).toBeGreaterThan(0);
      expect(first.createdActorClockCount).toBeGreaterThan(0);
      expect(first.skippedDuplicateCount).toBe(0);
      expect(first.autonomyMode).toBe('undercurrent_auto');
      expect(listFactionWorldClocks(proj.projectId).length).toBe(first.createdFactionClockCount);
      expect(listActorAgendaClocks(proj.projectId).length).toBe(first.createdActorClockCount);

      // Idempotent second call must skip duplicates instead of re-inserting
      const second = (await applyStarterPack(mainFrameEvent, {
        projectPath: dir,
        packId: 'worldsim-xianxia-cultivation',
      })) as any;
      expect(second.ok).toBe(true);
      expect(second.createdFactionClockCount).toBe(0);
      expect(second.createdActorClockCount).toBe(0);
      expect(second.skippedDuplicateCount).toBe(
        first.createdFactionClockCount + first.createdActorClockCount,
      );

      // Showcase sandbox 00000 must be strictly blocked
      const showcaseDir = makeTempProject('p0-07-showcase-');
      saveProject(showcaseDir, createEmptyProjectDocument('示范书', 'novel') as any);
      ensureProject({
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        name: '示范书',
        type: 'novel',
        localFingerprint: path.resolve(showcaseDir),
        path: path.resolve(showcaseDir),
      });
      await expect(
        applyStarterPack(mainFrameEvent, {
          projectPath: showcaseDir,
          packId: 'worldsim-xianxia-cultivation',
        }),
      ).rejects.toThrow(/showcase-sandbox-readonly/i);
    } finally {
      dispose();
    }
  });

  it('P0-08: episode/scene/card deletion supports impact preview (zero writes) and confirmed cascade cleanup', async () => {
    const dir = makeTempProject('p0-08-');
    const doc = createEmptyProjectDocument('级联清理测试书', 'novel') as Record<string, any>;
    doc.episode_outlines = [
      { id: 'ep-1', index: 0, title: '第一集' },
      { id: 'ep-2', index: 1, title: '第二集' },
    ];
    doc.asset_cards = [
      { id: 'char-a', type: 'character', name: '甲' },
      { id: 'char-b', type: 'character', name: '乙' },
    ];
    doc.scene_graph = {
      version: 1,
      updatedBy: 'user',
      nodes: [
        {
          id: 'sc-1',
          episodeId: 'ep-1',
          title: '场1',
          assetRefs: ['char-a'],
          lineTags: [],
          presentationOrder: { chapter: 1, pos: 0 },
          storyTime: 1,
        },
        {
          id: 'sc-2',
          episodeId: 'ep-2',
          title: '场2',
          assetRefs: ['char-b'],
          lineTags: [],
          presentationOrder: { chapter: 2, pos: 0 },
          storyTime: 2,
        },
      ],
      edges: [{ id: 'e-1', from: 'sc-1', to: 'sc-2', type: 'CAUSAL' }],
      lines: [],
      art_overrides: [],
    };
    doc.promise_registry = {
      promises: [
        {
          id: 'pr-1',
          title: '伏笔',
          summary: '伏笔概要',
          status: 'open',
          related_asset_ids: ['char-a'],
        },
      ],
      beats: [{ id: 'b-1', promiseId: 'pr-1', episodeId: 'ep-1', sceneRef: 'sc-1', kind: 'plant' }],
      arrangements: [
        { id: 'arr-1', promiseId: 'pr-1', episodeId: 'ep-1', sceneRef: 'sc-1', kind: 'plant' },
      ],
      occurrences: [],
    };
    doc.emotion_curve = {
      unit: 'scene',
      points: [
        {
          refId: 'sc-1',
          tension: 7,
          characters: [{ characterId: 'char-a', emotion: '紧张', valence: 0.2, arousal: 0.5 }],
        },
      ],
    };
    doc.relationship_graph = {
      nodes: [
        { id: 'char-a', assetCardId: 'char-a', label: '甲', type: 'character' },
        { id: 'char-b', assetCardId: 'char-b', label: '乙', type: 'character' },
      ],
      edges: [
        { id: 'rel-1', from: 'char-a', to: 'char-b', relationType: 'rivalry', label: '宿敌' },
      ],
    };
    doc.growth_curve = [
      {
        character_id: 'char-a',
        start_state: '迷茫',
        turning_points: [{ episodeId: 'ep-1', turning_point: '觉醒' }],
      },
    ];
    saveProject(dir, doc as any);

    // 1. Episode delete impact preview -> zero disk mutation
    const epPreview = await episodeOutlinesUpdateHandler(
      toolCtx(dir, {
        actions: [{ op: 'remove_episode', episodeId: 'ep-1' }],
        previewDeleteImpact: true,
      }),
    );
    expect(epPreview.metadata?.type).toBe('delete_impact_preview');
    expect((epPreview.metadata?.deleteImpacts as any[]).length).toBe(1);
    expect((loadProject(dir) as any).episode_outlines).toHaveLength(2);

    // 2. Scene delete with cascadeCleanup in PatchReview returns cascadeFieldPatches cleaning promise/emotion
    const scCascade = await sceneGraphUpdateHandler(
      toolCtx(dir, { actions: [{ op: 'remove_scene', id: 'sc-1' }], cascadeCleanup: true }),
    );
    expect(scCascade.metadata?.type).toBe('field_patch');
    const scPatches = scCascade.metadata?.cascadeFieldPatches as Array<{
      field: string;
      data: any;
    }>;
    expect(
      scPatches.some((p) => p.field === 'promise_registry' && p.data.arrangements.length === 0),
    ).toBe(true);
    expect(scPatches.some((p) => p.field === 'emotion_curve' && p.data.points.length === 0)).toBe(
      true,
    );

    // 3. Card delete with cascadeCleanup cleans relationship_graph & growth_curve & scene assetRefs
    const cardCascade = await assetCardsUpdateHandler(
      toolCtx(dir, { actions: [{ op: 'remove_card', cardId: 'char-a' }], cascadeCleanup: true }),
    );
    expect(cardCascade.metadata?.type).toBe('field_patch');
    const cardPatches = cardCascade.metadata?.cascadeFieldPatches as Array<{
      field: string;
      data: any;
    }>;
    expect(
      cardPatches.some((p) => p.field === 'relationship_graph' && p.data.edges.length === 0),
    ).toBe(true);
    expect(cardPatches.some((p) => p.field === 'growth_curve' && p.data.length === 0)).toBe(true);
  });

  it('P0-10 & P1-17: visualPipelineService enforces Fail-Closed compiledPrompt, computes real Anlas/Opus cost, and resumes paused jobs cleanly', async () => {
    const dir = makeTempProject('p0-10-');
    const proj = ensureProject({
      name: '视觉管道书',
      type: 'novel',
      localFingerprint: path.resolve(dir),
      path: path.resolve(dir),
    });

    // Real cost estimation: >1MP or non-NovelAI must never report 0 Anlas / opusFreeEligible: true
    const hiResCost = estimateVisualProposalCost({
      engine: 'novelai_v5_full',
      width: 1536,
      height: 1536,
      steps: 28,
      sampleCount: 2,
    });
    expect(hiResCost.opusFreeEligible).toBe(false);
    expect(hiResCost.estimatedAnlas).toBeGreaterThan(0);

    const openAiCost = estimateVisualProposalCost({
      engine: 'openai_gpt_image_1_5',
      width: 1024,
      height: 1024,
      sampleCount: 3,
    });
    expect(openAiCost.opusFreeEligible).toBe(false);
    expect(openAiCost.estimatedAnlas).toBeGreaterThan(0);

    const service = new VisualPipelineService();
    // Hardcoded 0 Anlas & opusFreeEligible: true from caller is overridden with real estimation
    const hiResProposal = service.proposeOperation({
      projectId: proj.projectId,
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      sourceOrigin: 'batch_planner',
      title: '矩阵批量生成（4 张）',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-1',
      targetSlot: 'portrait',
      sampleCount: 4,
      maxImages: 4,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 1536,
      height: 1536,
    });
    expect(hiResProposal.opusFreeEligible).toBe(false);
    expect(hiResProposal.estimatedAnlas).toBeGreaterThan(0);

    // Missing compiledPrompt / itemPrompts MUST fail-closed (never send Chinese UI title to remote provider)
    expect(() => resolveProposalItemPrompt(hiResProposal, 0)).toThrow(
      /Fail-Closed|compiledPrompt/i,
    );
    const requestStub = vi.fn();
    const controlledExec = createControlledVisualPipelineExecutor({
      readModelConfig: () => ({
        keys: [
          {
            id: 'k1',
            name: 'NAI',
            protocol: 'openai-compatible',
            baseUrl: 'https://image.novelai.invalid',
            apiKey: 'test-token',
            models: [
              {
                id: 'nai-diffusion-5-full',
                alias: 'NAI',
                capability: 'image',
                imageApi: 'novelai',
                enabled: true,
              },
            ],
          },
        ],
      }),
      resolveModelRef: (ref) => ({
        ...ref,
        protocol: 'openai-compatible',
        baseUrl: 'https://image.novelai.invalid',
        apiKey: 'test-token',
        capability: 'image',
      }),
      resolveProjectPath: () => dir,
      requestNovelAiImage: requestStub,
    });
    const rejectedJob = await service.approveAndRun({
      proposalId: hiResProposal.proposalId,
      authorActionId: 'act-fail-closed-prompt',
      stopAnlas: 0,
      initialAnlas: 500,
      executeItem: controlledExec,
    });
    expect(rejectedJob.opStatus).toBe('failed');
    expect(rejectedJob.errorCode).toBe('VISUAL_PIPELINE_INVALID_PROMPT');
    expect(requestStub).not.toHaveBeenCalled();

    // Pause -> Resume continues from checkpointCursor without re-running completed items
    const batchProposal = service.proposeOperation({
      projectId: proj.projectId,
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      sourceOrigin: 'batch_planner',
      title: '批量立绘',
      compiledPrompt: '1girl, hanfu, studio lighting',
      itemPrompts: [
        { compiledPrompt: '1girl, red hanfu, rain' },
        { compiledPrompt: '1girl, blue hanfu, snow' },
        { compiledPrompt: '1girl, white hanfu, moon' },
      ],
      targetSubjectKind: 'character',
      targetSubjectId: 'char-1',
      targetSlot: 'portrait',
      sampleCount: 3,
      maxImages: 3,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
    });
    const executedIndices: number[] = [];
    const pausedJob = await service.approveAndRun({
      proposalId: batchProposal.proposalId,
      authorActionId: 'act-pause-resume',
      stopAnlas: 0,
      initialAnlas: 500,
      executeItem: async ({ job, itemIndex }) => {
        executedIndices.push(itemIndex);
        if (itemIndex === 0) {
          service.controlJob({ action: 'pause', jobId: job.jobId });
        }
        return { status: 'completed', assetId: `vis-item-${itemIndex}`, spentAnlas: 0 };
      },
    });
    expect(pausedJob.opStatus).toBe('paused');
    expect(pausedJob.completedItems).toBe(1);
    expect(pausedJob.checkpointCursor).toBe(1);

    const resumedJob = await service.resumeJob({
      jobId: pausedJob.jobId,
      executeItem: async ({ itemIndex }) => {
        executedIndices.push(itemIndex);
        return { status: 'completed', assetId: `vis-item-${itemIndex}`, spentAnlas: 0 };
      },
    });
    expect(resumedJob.opStatus).toBe('completed');
    expect(resumedJob.completedItems).toBe(3);
    expect(executedIndices).toEqual([0, 1, 2]);
    service.dispose();
  });

  it('P0-12 & P1-17: coverRenderComposite writes real PNG & reports failures honestly; spoiler/favorite/delete persist in SQLite; publishRun filters soft-deleted & rejects fake cover-asset', async () => {
    const dir = makeTempProject('p0-12-');
    saveProject(dir, createEmptyProjectDocument('视觉导出书', 'novel') as any);
    const proj = ensureProject({
      name: '视觉导出书',
      type: 'novel',
      localFingerprint: path.resolve(dir),
      path: path.resolve(dir),
    });

    const bgRel = 'assets/images/bg-cover.png';
    const bgAbs = path.join(dir, bgRel);
    fs.mkdirSync(path.dirname(bgAbs), { recursive: true });
    const bgBytes = makePng('1girl, sword, misty mountain');
    fs.writeFileSync(bgAbs, bgBytes);
    const upserted = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256').update(bgBytes).digest('hex'),
      relativePath: bgRel,
      mimeType: 'image/png',
      byteLength: bgBytes.byteLength,
      width: 832,
      height: 1216,
      originKind: 'generated',
    });

    const dispose = registerVisualDirectorIpc({
      profileDir: state.home,
      renderCoverCompositePng: ({ titleText, authorText }) =>
        makePng(`rendered:${titleText}:${authorText}`),
    });
    try {
      const coverRender = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.coverRenderComposite)!;
      const assetFavorite = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetFavorite)!;
      const assetSaveSpoiler = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetSaveSpoiler)!;
      const assetDelete = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetDelete)!;
      const assetsList = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetsList)!;
      const publishRun = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishRun)!;

      // Missing projectPath/outputPath MUST return { ok: false, error } (never fake success)
      const failRes = (await coverRender(mainFrameEvent, { titleText: '无路径测试' })) as any;
      expect(failRes.ok).toBe(false);
      expect(failRes.error).toBeTruthy();

      // Valid cover composite writes real PNG file to disk and registers asset
      const okCover = (await coverRender(mainFrameEvent, {
        projectId: proj.projectId,
        projectPath: dir,
        backgroundAssetId: upserted.asset.assetId,
        titleText: '苍穹问道',
        subtitleText: '卷一·星海初鸣',
        authorText: '青岚',
      })) as any;
      expect(okCover.ok).toBe(true);
      expect(okCover.outputPath).toBeTruthy();
      expect(fs.existsSync(okCover.outputPath)).toBe(true);
      const writtenPng = fs.readFileSync(okCover.outputPath);
      expect(
        writtenPng
          .subarray(0, 8)
          .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      ).toBe(true);
      expect(okCover.assetId).toBeTruthy();

      // Favorite & spoiler persistence survive query reload
      const favRes = (await assetFavorite(mainFrameEvent, {
        projectId: proj.projectId,
        assetId: upserted.asset.assetId,
        favorite: true,
      })) as any;
      expect(favRes).toMatchObject({ ok: true, favorite: true });

      const spoilerRes = (await assetSaveSpoiler(mainFrameEvent, {
        projectId: proj.projectId,
        assetId: upserted.asset.assetId,
        stageLabel: '第3卷身份揭晓',
        publicDisguiseOnly: true,
        blurOverride: 'force_blur',
      })) as any;
      expect(spoilerRes).toMatchObject({
        ok: true,
        stageLabel: '第3卷身份揭晓',
        publicDisguiseOnly: true,
        blurOverride: 'force_blur',
      });

      const listed = (await assetsList(mainFrameEvent, { projectId: proj.projectId })) as any;
      const hydrated = listed.assets.find((a: any) => a.assetId === upserted.asset.assetId);
      expect(hydrated).toMatchObject({
        favorite: true,
        spoilerStageLabel: '第3卷身份揭晓',
        spoilerPublicDisguiseOnly: true,
        blurOverride: 'force_blur',
      });

      // Soft-delete hides asset and publishRun rejects soft-deleted / fabricated 'cover-asset'
      const delRes = (await assetDelete(mainFrameEvent, {
        projectId: proj.projectId,
        assetId: upserted.asset.assetId,
      })) as any;
      expect(delRes.ok).toBe(true);
      expect(getVisualAsset(proj.projectId, upserted.asset.assetId)?.deletedAt).toBeTruthy();

      const outDir = path.join(dir, 'exports-pub');
      await expect(
        publishRun(mainFrameEvent, {
          projectPath: dir,
          request: {
            jobId: 'pub-fake-cover',
            projectId: proj.projectId,
            sourceAssetIds: ['cover-asset'],
            detachBeforeWrite: true,
            metadataPolicy: 'wipe_all_for_public_release',
            renameSegments: [{ kind: 'book_title' }],
            outputDir: outDir,
          },
        }),
      ).rejects.toThrow(/cover-asset/);

      await expect(
        publishRun(mainFrameEvent, {
          projectPath: dir,
          request: {
            jobId: 'pub-soft-deleted',
            projectId: proj.projectId,
            sourceAssetIds: [upserted.asset.assetId],
            detachBeforeWrite: true,
            metadataPolicy: 'wipe_all_for_public_release',
            renameSegments: [{ kind: 'book_title' }],
            outputDir: outDir,
          },
        }),
      ).rejects.toThrow(/软删|没有可发布/);
    } finally {
      dispose();
    }
  });

  it('P1-07: genre_contract_update supports autoApply=true direct locked write for genre_tags, commitments, and world_constitution', async () => {
    const dir = makeTempProject('p1-07-');
    const doc = createEmptyProjectDocument('流派契约书', 'novel') as Record<string, any>;
    doc.creative_brief = { rawRequirement: '修仙权谋', genre_tags: ['旧标签'] };
    doc.world_setting = { premise: '九洲灵界' };
    saveProject(dir, doc as any);

    const res = await genreContractUpdateHandler(
      toolCtx(dir, {
        autoApply: true,
        genre_tags: ['仙侠', '权谋'],
        commitments: [{ type: 'HE', content: '主角守住本心' }],
        world_constitution: ['灵气守恒，不可凭空造物'],
      }),
    );
    expect(res.metadata).toMatchObject({
      ok: true,
      applied: true,
      fields: ['creative_brief', 'world_setting'],
    });
    const persisted = loadProject(dir) as Record<string, any>;
    expect(persisted.creative_brief.genre_tags).toEqual(['仙侠', '权谋']);
    expect(persisted.creative_brief.commitments).toEqual([{ type: 'HE', content: '主角守住本心' }]);
    expect(persisted.world_setting.world_constitution).toEqual(['灵气守恒，不可凭空造物']);
  });

  it('P1-14: editing chapter # H1 syncs renamed title into project.yaml on save without overwriting on empty heading', async () => {
    const dir = makeTempProject('p1-14-');
    const doc = createEmptyProjectDocument('改名同步书', 'novel') as Record<string, any>;
    doc.novel = {
      chapters: [
        {
          id: 'ch-0001',
          title: '初版正式标题',
          sort_order: 0,
          status: 'draft',
          word_count: 10,
          sections: [
            {
              id: 'sec-1',
              sort_order: 0,
              title: '正文',
              content_file: 'chapters/ch-0001.md',
              word_count: 10,
            },
          ],
        },
      ],
      story_decisions: [],
    };
    saveProject(dir, doc as any);
    fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    const chapterFile = path.join(dir, 'chapters', 'ch-0001.md');
    fs.writeFileSync(chapterFile, '# 初版正式标题\n\n原始正文内容。', 'utf-8');

    // Direct helper syncs second explicit rename (not restricted to placeholder titles)
    const synced = await syncChapterMetaInProjectDocumentUnlocked(
      dir,
      'ch-0001',
      '# 二次改名后的标题\n\n更新后的正文。',
    );
    expect(synced).toBe(true);
    expect((loadProject(dir) as any).novel.chapters[0].title).toBe('二次改名后的标题');

    // Empty / missing H1 must NOT overwrite existing chapter title
    await syncChapterMetaInProjectDocumentUnlocked(dir, 'ch-0001', '没有标题的纯正文。');
    expect((loadProject(dir) as any).novel.chapters[0].title).toBe('二次改名后的标题');

    // End-to-end via project:write-file IPC
    registerProjectFileIpc();
    const writeFile = state.handlers.get('project:write-file')!;
    const ok = await writeFile(mainFrameEvent, chapterFile, '# 编辑器三次改名标题\n\n新正文内容。');
    expect(ok).toBe(true);
    expect((loadProject(dir) as any).novel.chapters[0].title).toBe('编辑器三次改名标题');
  });

  it('Wave 7 BLOCKER-2 & P2-3: coverRenderComposite inherits adult_only rail, enforces .png/realpath path hardening, refuses fake fallback without renderer, and hardDelete enforces assertStrictlyInside', async () => {
    const dir = makeTempProject('w7-b2-');
    const doc = createEmptyProjectDocument('双轨封面书', 'novel') as Record<string, any>;
    saveProject(dir, doc as any);
    fs.mkdirSync(path.join(dir, 'settings'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
      'utf-8',
    );
    const proj = ensureProject({
      name: '双轨封面书',
      type: 'novel',
      localFingerprint: path.resolve(dir),
      path: path.resolve(dir),
    });

    const adultBgRel = 'assets/images/adult-bg.png';
    const adultBgAbs = path.join(dir, adultBgRel);
    fs.mkdirSync(path.dirname(adultBgAbs), { recursive: true });
    const adultBgBytes = makePng('adult-scene');
    fs.writeFileSync(adultBgAbs, adultBgBytes);
    const adultBg = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256').update(adultBgBytes).digest('hex'),
      relativePath: adultBgRel,
      mimeType: 'image/png',
      byteLength: adultBgBytes.byteLength,
      width: 832,
      height: 1216,
      originKind: 'generated',
      ratingScope: 'adult_only',
    });

    // 1. Without a constructible BrowserWindow or renderCoverCompositePng seam, MUST fail honestly (no fake blank PNG)
    const disposeNoRenderer = registerVisualDirectorIpc({ profileDir: state.home });
    try {
      const coverRender = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.coverRenderComposite)!;
      const noRendererRes = (await coverRender(mainFrameEvent, {
        projectId: proj.projectId,
        projectPath: dir,
        titleText: '无渲染器诚实报错',
      })) as any;
      expect(noRendererRes.ok).toBe(false);
      expect(noRendererRes.error).toMatch(/不可用|渲染/);
    } finally {
      disposeNoRenderer();
    }

    // 2. With injected real renderer seam: inherits rail='adult_only' and blocks unsafe outputPath & project-root hardDelete
    const disposeWithRenderer = registerVisualDirectorIpc({
      profileDir: state.home,
      renderCoverCompositePng: ({ titleText }) => makePng(`cover:${titleText}`),
    });
    try {
      const coverRender = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.coverRenderComposite)!;
      const assetDelete = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetDelete)!;

      // R18 background asset -> default setAsProjectCover=true is Fail-Closed blocked from public project.yaml cover_image
      const r18PublicCoverDenied = (await coverRender(mainFrameEvent, {
        projectId: proj.projectId,
        projectPath: dir,
        backgroundAssetId: adultBg.asset.assetId,
        titleText: '成人轨禁止作公开封面',
      })) as any;
      expect(r18PublicCoverDenied.ok).toBe(false);
      expect(r18PublicCoverDenied.error).toContain('VISUAL_ASSET_PUBLIC_SURFACE_FORBIDDEN');

      // With setAsProjectCover: false, composite cover renders and MUST keep rail === 'adult_only'
      const r18Cover = (await coverRender(mainFrameEvent, {
        projectId: proj.projectId,
        projectPath: dir,
        backgroundAssetId: adultBg.asset.assetId,
        setAsProjectCover: false,
        titleText: '成人轨封面',
      })) as any;
      expect(r18Cover.ok).toBe(true);
      expect(r18Cover.assetId).toBeTruthy();
      expect(getVisualAsset(proj.projectId, r18Cover.assetId)?.rail).toBe('adult_only');

      // Custom outputPath rejects non-.png, project.yaml, .git/, .closure/, .orison/
      for (const badOut of [
        path.join(dir, 'project.yaml'),
        path.join(dir, 'cover.jpg'),
        path.join(dir, '.git', 'cover.png'),
        path.join(dir, '.closure', 'cover.png'),
        path.join(dir, '.orison', 'cover.png'),
      ]) {
        const badRes = (await coverRender(mainFrameEvent, {
          projectId: proj.projectId,
          projectPath: dir,
          outputPath: badOut,
          titleText: '非法路径',
        })) as any;
        expect(badRes.ok).toBe(false);
        expect(badRes.error).toBeTruthy();
      }

      // P2-3: hardDelete with relativePath='.' MUST be blocked by assertStrictlyInside (never trash project root)
      const badRootAsset = upsertVisualAsset({
        projectId: proj.projectId,
        sha256: createHash('sha256').update('root-guard').digest('hex'),
        relativePath: '.',
        mimeType: 'image/png',
        byteLength: 16,
        width: 64,
        height: 64,
        originKind: 'imported',
      });
      await expect(
        assetDelete(mainFrameEvent, {
          projectId: proj.projectId,
          projectPath: dir,
          assetId: badRootAsset.asset.assetId,
          hardDelete: true,
        }),
      ).rejects.toThrow(/strictly inside/i);
      expect(fs.existsSync(dir)).toBe(true);
    } finally {
      disposeWithRenderer();
    }
  });

  it('Wave 7 P1-6: visualPipelineService preflight fails closed on maskBase64 / sourceAssetId / img2img / inpaint with zero remote calls', async () => {
    const dir = makeTempProject('w7-p1-6-');
    const proj = ensureProject({
      name: '蒙版防扣费书',
      type: 'novel',
      localFingerprint: path.resolve(dir),
      path: path.resolve(dir),
    });
    const requestStub = vi.fn();
    const controlledExec = createControlledVisualPipelineExecutor({
      readModelConfig: () => ({
        keys: [
          {
            id: 'k1',
            name: 'NAI',
            protocol: 'openai-compatible',
            baseUrl: 'https://image.novelai.invalid',
            apiKey: 'test-token',
            models: [
              {
                id: 'nai-diffusion-5-full',
                alias: 'NAI',
                capability: 'image',
                imageApi: 'novelai',
                enabled: true,
              },
            ],
          },
        ],
      }),
      resolveModelRef: (ref) => ({
        ...ref,
        protocol: 'openai-compatible',
        baseUrl: 'https://image.novelai.invalid',
        apiKey: 'test-token',
        capability: 'image',
      }),
      resolveProjectPath: () => dir,
      requestNovelAiImage: requestStub,
    });

    const service = new VisualPipelineService();
    try {
      for (const extra of [
        { operationKind: 'inpaint' as const, maskBase64: 'iVBORw0KGgo=' },
        { operationKind: 'img2img' as const, sourceAssetId: 'vis-src-1' },
        { operationKind: 'generate' as const, sourceAssetId: 'vis-src-2' },
        { operationKind: 'generate' as const, maskBase64: 'iVBORw0KGgo=' },
      ]) {
        const proposal = service.proposeOperation({
          projectId: proj.projectId,
          operationKind: extra.operationKind,
          engine: 'novelai_v5_full',
          sourceOrigin: 'author_ui',
          title: '局部重绘测试',
          compiledPrompt: '1girl, sword, rain',
          targetSubjectKind: 'character',
          targetSubjectId: 'char-1',
          targetSlot: 'portrait',
          sampleCount: 1,
          maxImages: 1,
          estimatedAnlas: 10,
          stopAnlas: 0,
          opusFreeEligible: false,
          width: 832,
          height: 1216,
          ...(extra.sourceAssetId ? { sourceAssetId: extra.sourceAssetId } : {}),
          ...(extra.maskBase64 ? { maskBase64: extra.maskBase64 } : {}),
        });
        const job = await service.approveAndRun({
          proposalId: proposal.proposalId,
          authorActionId: `act-${extra.operationKind}`,
          stopAnlas: 0,
          initialAnlas: 500,
          executeItem: controlledExec,
        });
        expect(job.opStatus).toBe('failed');
        expect(job.errorCode).toBe('VISUAL_PIPELINE_UNSUPPORTED_OPERATION');
        expect(job.spentAnlas).toBe(0);
      }
      expect(requestStub).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it('Wave 7 P1-7 & P1-8: same-field cross-entry cascade cleanup, single-lock atomic autoApply across asset_cards/episode_outlines/scene_graph, and genreContractHandlers Fail-Closed drift guard', async () => {
    const dir = makeTempProject('w7-p1-7-');
    const doc = createEmptyProjectDocument('级联原子书', 'novel') as Record<string, any>;
    doc.asset_cards = [
      { id: 'loc-hq', type: 'location', name: '天机阁', status: 'active' },
      {
        id: 'char-a',
        type: 'character',
        name: '陆尘',
        status: 'active',
        relationships: [],
        basics: {},
      },
      {
        id: 'char-b',
        type: 'character',
        name: '苏明',
        status: 'active',
        relationships: [{ targetId: 'char-a', targetName: '陆尘', relationType: 'alliance' }],
        basics: { headquarters: 'loc-hq' },
        masqueradeIdentities: [
          {
            personaId: 'p-1',
            codename: '黑衣人',
            coverRole: '商贩',
            knownByCharacterIds: ['char-a', 'char-b'],
          },
        ],
      },
    ];
    doc.relationship_graph = {
      nodes: [
        { id: 'char-a', label: '陆尘', type: 'character', assetCardId: 'char-a' },
        { id: 'char-b', label: '苏明', type: 'character', assetCardId: 'char-b' },
      ],
      edges: [
        { id: 'rel-1', from: 'char-a', to: 'char-b', relationType: 'alliance', label: '师兄弟' },
      ],
    };
    doc.episode_outlines = [
      { id: 'ep-1', index: 1, title: '第一集' },
      { id: 'ep-2', index: 2, title: '第二集', dependsOn: ['ep-1'] },
    ];
    doc.scene_graph = {
      nodes: [
        {
          id: 'sc-1',
          title: '开场',
          episodeId: 'ep-1',
          assetRefs: ['char-a'],
          pov: 'char-a',
          lineTags: [],
          presentationOrder: { chapter: 1, pos: 0 },
          storyTime: 1,
        },
        {
          id: 'sc-2',
          title: '第二场',
          episodeId: 'ep-2',
          assetRefs: ['char-b'],
          lineTags: [],
          presentationOrder: { chapter: 2, pos: 0 },
          storyTime: 2,
        },
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'user',
    };
    doc.promise_registry = {
      promises: [
        {
          id: 'p-1',
          title: '伏笔一',
          summary: '测试伏笔',
          status: 'open',
          related_asset_ids: ['char-a'],
        },
      ],
      beats: [],
      arrangements: [
        { id: 'arr-1', promiseId: 'p-1', episodeId: 'ep-1', sceneRef: 'sc-1', kind: 'plant' },
      ],
      occurrences: [],
    };
    saveProject(dir, doc as any);

    // 1. Card delete (autoApply + cascadeCleanup) atomically cleans surviving cards' relationships/headquarters/knownByCharacterIds AND sibling relationship_graph/scene_graph
    const cardRes = await assetCardsUpdateHandler(
      toolCtx(dir, {
        actions: [
          { op: 'remove_card', cardId: 'char-a' },
          { op: 'remove_card', cardId: 'loc-hq' },
        ],
        autoApply: true,
        cascadeCleanup: true,
      }),
    );
    expect(cardRes.metadata?.applied, cardRes.output).toBe(true);
    expect(cardRes.metadata?.cascadeCleanedFields).toEqual(
      expect.arrayContaining(['relationship_graph', 'scene_graph']),
    );
    const cardMutation = cardRes.metadata?.nativeChapterSourceMutation as {
      targets: Array<{ kind: string; field?: string }>;
    };
    expect(
      cardMutation.targets.filter((t) => t.kind === 'creative-field').map((t) => t.field),
    ).toEqual(expect.arrayContaining(['asset_cards', 'relationship_graph', 'scene_graph']));
    const afterCard = loadProject(dir) as Record<string, any>;
    const survivingB = afterCard.asset_cards.find((c: any) => c.id === 'char-b');
    expect(survivingB.relationships).toEqual([]);
    expect(survivingB.basics?.headquarters).toBeUndefined();
    expect(survivingB.masqueradeIdentities[0].knownByCharacterIds).toEqual(['char-b']);
    expect(afterCard.relationship_graph.edges).toEqual([]);
    expect(afterCard.scene_graph.nodes[0].assetRefs).toEqual([]);

    // 2. Episode delete (autoApply + cascadeCleanup) atomically cleans surviving ep-2.dependsOn AND sibling scene_graph/promise_registry
    const epRes = await episodeOutlinesUpdateHandler(
      toolCtx(dir, {
        actions: [{ op: 'remove_episode', episodeId: 'ep-1' }],
        autoApply: true,
        cascadeCleanup: true,
      }),
    );
    expect(epRes.metadata?.applied).toBe(true);
    expect(epRes.metadata?.cascadeCleanedFields).toEqual(
      expect.arrayContaining(['scene_graph', 'promise_registry']),
    );
    const epMutation = epRes.metadata?.nativeChapterSourceMutation as {
      targets: Array<{ kind: string; field?: string }>;
    };
    expect(
      epMutation.targets.filter((t) => t.kind === 'creative-field').map((t) => t.field),
    ).toEqual(expect.arrayContaining(['episode_outlines', 'scene_graph', 'promise_registry']));
    const afterEp = loadProject(dir) as Record<string, any>;
    expect(afterEp.episode_outlines).toHaveLength(1);
    expect(afterEp.episode_outlines[0].dependsOn).toEqual([]);
    expect(afterEp.promise_registry.arrangements).toEqual([]);

    // 3. Scene delete (autoApply + cascadeCleanup) includes cascadeAppliedFields in nativeChapterSourceMutation
    afterEp.promise_registry.arrangements = [
      { id: 'arr-2', promiseId: 'p-1', episodeId: 'ep-2', sceneRef: 'sc-2', kind: 'payoff' },
    ];
    saveProject(dir, afterEp as any);
    const scRes = await sceneGraphUpdateHandler(
      toolCtx(dir, {
        actions: [{ op: 'remove_scene', id: 'sc-2' }],
        autoApply: true,
        cascadeCleanup: true,
      }),
    );
    expect(scRes.metadata?.applied).toBe(true);
    expect(scRes.metadata?.cascadeCleanedFields).toContain('promise_registry');
    const scMutation = scRes.metadata?.nativeChapterSourceMutation as {
      targets: Array<{ kind: string; field?: string }>;
    };
    expect(
      scMutation.targets.filter((t) => t.kind === 'creative-field').map((t) => t.field),
    ).toEqual(expect.arrayContaining(['scene_graph', 'promise_registry']));

    // 4. P1-8: genreContractHandlers must NOT swallow assertNativeChapterSourceCurrent errors
    const genreSrc = fs.readFileSync(
      path.resolve(__dirname, '../main/ipc/toolHandlers/genreContractHandlers.ts'),
      'utf8',
    );
    expect(genreSrc).not.toMatch(/assertNativeChapterSourceCurrent\([^)]*\)\.catch/);
  });

  it('Wave 7 P2-1 & P2-2: revert_ai_supplement respects full_card/core_identity locks for AI; worldSimV2 guards all 8 channels & bumps meta.version', async () => {
    // P2-1: revert_ai_supplement lock enforcement
    const fullLockedCard: AssetCard = {
      id: 'char-full',
      type: 'character',
      name: '林霜',
      status: 'active',
      locked: true,
      lockScope: 'full_card',
      tags: ['冰系'],
      relationships: [],
      sourceRefs: [],
      aiSupplement: {
        pendingReview: true,
        kind: 'field_update',
        source: 'agent_tool',
        updatedPaths: ['tags'],
        previousSnapshot: { tags: [] },
        updatedAt: '2026-11-24T00:00:00.000Z',
      },
    };
    const coreLockedWithCoreUpdate: AssetCard = {
      id: 'char-core-hit',
      type: 'character',
      name: '新名',
      status: 'active',
      locked: true,
      lockScope: 'core_identity',
      tags: [],
      relationships: [],
      sourceRefs: [],
      aiSupplement: {
        pendingReview: true,
        kind: 'field_update',
        source: 'agent_tool',
        updatedPaths: ['name'],
        previousSnapshot: { name: '旧名' },
        updatedAt: '2026-11-24T00:00:00.000Z',
      },
    };
    const coreLockedWithSafeUpdate: AssetCard = {
      id: 'char-core-safe',
      type: 'character',
      name: '江离',
      status: 'active',
      locked: true,
      lockScope: 'core_identity',
      tags: ['新增标签'],
      relationships: [],
      sourceRefs: [],
      aiSupplement: {
        pendingReview: true,
        kind: 'field_update',
        source: 'agent_tool',
        updatedPaths: ['tags'],
        previousSnapshot: { tags: [] },
        updatedAt: '2026-11-24T00:00:00.000Z',
      },
    };

    const fullBlocked = applyAssetCardActionsWithGuard(
      [fullLockedCard],
      [{ op: 'revert_ai_supplement', cardId: 'char-full' }],
      { actor: 'agent_tool' },
    );
    expect(fullBlocked.hasBlocked).toBe(true);
    expect(fullBlocked.blocked[0]?.op).toBe('revert_ai_supplement');
    expect(fullBlocked.cards[0]?.tags).toEqual(['冰系']);

    const storySyncBlocked = applyAssetCardActionsWithGuard(
      [fullLockedCard],
      [{ op: 'revert_ai_supplement', cardId: 'char-full' }],
      { actor: 'story_sync' },
    );
    expect(storySyncBlocked.hasBlocked).toBe(true);

    const coreBlocked = applyAssetCardActionsWithGuard(
      [coreLockedWithCoreUpdate],
      [{ op: 'revert_ai_supplement', cardId: 'char-core-hit' }],
      { actor: 'agent_tool' },
    );
    expect(coreBlocked.hasBlocked).toBe(true);
    expect(coreBlocked.blocked[0]?.blockedPaths).toContain('name');
    expect(coreBlocked.cards[0]?.name).toBe('新名');

    const coreNonCoreAllowed = applyAssetCardActionsWithGuard(
      [coreLockedWithSafeUpdate],
      [{ op: 'revert_ai_supplement', cardId: 'char-core-safe' }],
      { actor: 'agent_tool' },
    );
    expect(coreNonCoreAllowed.hasBlocked).toBe(false);
    expect(coreNonCoreAllowed.cards[0]?.tags).toEqual([]);

    const authorAllowed = applyAssetCardActionsWithGuard(
      [fullLockedCard],
      [{ op: 'revert_ai_supplement', cardId: 'char-full' }],
      { actor: 'author_ui' },
    );
    expect(authorAllowed.hasBlocked).toBe(false);
    expect(authorAllowed.cards[0]?.tags).toEqual([]);

    // P2-2: worldSimV2 guarded IPC rejects subframe events & applyStarterPack bumps meta.version & meta.updated_at
    const dir = makeTempProject('w7-p2-2-');
    const baseDoc = createEmptyProjectDocument('世界模拟版本书', 'novel') as Record<string, any>;
    baseDoc.meta.version = 3;
    baseDoc.meta.updated_at = '2026-01-01T00:00:00.000Z';
    saveProject(dir, baseDoc as any);
    ensureProject({
      name: '世界模拟版本书',
      type: 'novel',
      localFingerprint: path.resolve(dir),
      path: path.resolve(dir),
    });

    const disposeWorldSim = registerWorldSimV2Ipc();
    try {
      const fakeSubframeEvent = {
        sender: { isDestroyed: () => false, mainFrame: { routingId: 1, processId: 1 } },
        senderFrame: { routingId: 99, processId: 1, isDestroyed: () => false },
      };
      const ownedWorldSimChannels = [
        WORLD_SIM_V2_IPC_CHANNELS.getDashboardState,
        WORLD_SIM_V2_IPC_CHANNELS.setAutonomyMode,
        WORLD_SIM_V2_IPC_CHANNELS.runManualTick,
        WORLD_SIM_V2_IPC_CHANNELS.rollbackLastTick,
        WORLD_SIM_V2_IPC_CHANNELS.overrideItem,
        WORLD_SIM_V2_IPC_CHANNELS.getChapterSubtextPacket,
        WORLD_SIM_V2_IPC_CHANNELS.promoteCharacterToActiveActor,
        WORLD_SIM_V2_IPC_CHANNELS.applyStarterPack,
      ];
      for (const ch of ownedWorldSimChannels) {
        const fn = state.handlers.get(ch)!;
        expect(typeof fn).toBe('function');
        await expect(fn(fakeSubframeEvent, { projectPath: dir })).rejects.toThrow(
          /untrusted-frame/i,
        );
      }

      const applyPack = state.handlers.get(WORLD_SIM_V2_IPC_CHANNELS.applyStarterPack)!;
      const packRes = (await applyPack(mainFrameEvent, {
        projectPath: dir,
        packId: 'worldsim-xianxia-cultivation',
      })) as any;
      expect(packRes.ok).toBe(true);
      const updatedDoc = loadProject(dir) as Record<string, any>;
      expect(updatedDoc.meta.version).toBe(4);
      expect(updatedDoc.meta.updated_at).not.toBe('2026-01-01T00:00:00.000Z');
    } finally {
      disposeWorldSim();
    }
  });
});
