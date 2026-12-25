import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import { allowPath, assertSafePath } from '../main/core/pathGuard';
import {
  createClosureChainIpcNativeFixture,
  persistIpcFixtureCandidate,
  persistIpcFixtureField,
} from './closureChainIpcNativeFixture';

// Story 4.0 §4.8 / implement.md 6.3：closure:run-chapter-chain IPC handler 单测。
// mock getAgentRuntime（返 mock runtime）+ local-bff loadProject → 验：handler 组 initialArtifacts +
// 建 stub parent session + 调 runtime.runChapterChain + 返 summary。mirror closureIndexIpc.test.ts 模式。
//
// CR-7（IPC 入口 Zod 校验）/ CR-10（assertSafePath 路径守卫）：handler 入口先 safeParse 再 assertSafePath，
// 故测试 allowPath(TEST_DIR) 授权测试目录（mirror pathGuard.test.ts 模式），并加 Zod reject + 路径越界用例。

const TEST_DIR = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const paths = await import('node:path');
  if (!process.env.TEMP) throw new Error('isolated TEMP required');
  return fs.realpathSync.native(fs.mkdtempSync(paths.join(process.env.TEMP, 'closure-chain-ipc-')));
});

const {
  handle,
  runChapterChain,
  runManualChapter,
  questionRegister,
  questionRefresh,
  prepareNativeManualChapter,
  requestNativeWorkbenchExecution,
  finishNativeManualChapter,
  cancelNativeOperation,
  runAgentWithExplicitSystem,
  createSession,
  loadProject,
  acceptChapterCandidate,
  onFieldEdited,
  clearChainSnapshot,
  getChainSnapshot,
  getSession,
  acquireProjectRun,
  releaseProjectRun,
  releaseLease,
  setChainRunStubSession,
  error: logError,
  info: logInfo,
  warn: logWarn,
  notifyLeaderChainCompleted,
  chapterWriteHandler,
  reExtractChapter,
  deleteSession,
  listChapterSummaries,
  runtimeShape,
  archiveLegacyReview,
  readWorkbenchAuthority,
  readWorkbenchPolicy,
} = vi.hoisted(() => ({
  handle: vi.fn(),
  runChapterChain: vi.fn(),
  runManualChapter: vi.fn(),
  questionRegister: vi.fn(),
  questionRefresh: vi.fn(),
  prepareNativeManualChapter: vi.fn(),
  requestNativeWorkbenchExecution: vi.fn(),
  finishNativeManualChapter: vi.fn(),
  cancelNativeOperation: vi.fn(),
  runAgentWithExplicitSystem: vi.fn(),
  createSession: vi.fn(),
  loadProject: vi.fn(),
  acceptChapterCandidate: vi.fn(),
  onFieldEdited: vi.fn(),
  clearChainSnapshot: vi.fn(),
  getChainSnapshot: vi.fn(),
  getSession: vi.fn(),
  // dogfood R2 #93 追加拍板：resume completed 终态的 leader 回注调用（fire-and-forget 断言面）。
  notifyLeaderChainCompleted: vi.fn(),
  // dogfood R2 #107 / R1.1：persistChapterAcceptIfNeeded 自动建章直调的 chapter_write handler
  // （partial mock——同模块其余 handler 保持真实现，防 toolExecution 等同图消费方断链）。
  chapterWriteHandler: vi.fn(),
  // 链流程重排 W4（R6）：re-extract-chapter 的 runtime 方法 mock + derivation-status 的
  // listChapterSummaries 读侧 mock（partial——worldStateRepository 其余导出保真实现）。
  reExtractChapter: vi.fn(),
  archiveLegacyReview: vi.fn(),
  readWorkbenchAuthority: vi.fn(),
  readWorkbenchPolicy: vi.fn(),
  // 链流程重排 CR 修复批（09-13 CR-19②）：re-extract stub 会话 finally 删除的断言面。
  deleteSession: vi.fn(),
  listChapterSummaries: vi.fn(),
  // dogfood T1-S3 D4 闸 + CR 批3：默认放行（{ok:true, release}——handle 式），闸自身的
  // 行为在 projectRunGate.test.ts 单测；此处 mock 只为让 handler 的 import 可解析 +
  // 用例可覆写拒发/断言 finally 经 handle 释放（CR-T1-020 唯一租约 id / CR-T1-021 句柄）。
  acquireProjectRun: vi.fn(),
  releaseProjectRun: vi.fn(),
  releaseLease: vi.fn(),
  // U-501 W2（design §3 分支①）：链 stub 租约回填线（run / re-extract handler 调用）——
  // hoisted vi.fn 使 wiring 可断言（漏调 setChainRunStubSession = 守卫分支①静默退化，无红）。
  setChainRunStubSession: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  // dogfood R2 #90：warn 提升为 hoisted mock（parse 失败观测断言用——旧匿名 vi.fn() 测试摸不到）。
  warn: vi.fn(),
  // dogfood R2 #90：mock runtime 形态开关——true 时 getAgentRuntime 返的对象删掉
  // runAgentWithExplicitSystem（测「旧 runtime 无此方法」的 optimizer 不可用分因；默认 false 零影响）。
  runtimeShape: { noExplicitSystem: false },
}));

// home 单源 = os.homedir()：与 electron getPath mock 同一 TEST_DIR（worldStateRepository /
// projectRepository 保真实现直碰真 db，路径须留在 throwaway home）——真 ~/.orison 零触碰。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_DIR };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: { getPath: (_: string) => TEST_DIR, isPackaged: false },
  ipcMain: { handle },
  BrowserWindow: { getAllWindows: () => [] },
}));

// mock agentIpc 的 getAgentRuntime → 返 mock runtime（runChapterChain + createSession + runAgentWithExplicitSystem
// + Story 4.3 Step 3：clearChainSnapshot + getChainSnapshot + getSession for resume-chapter-chain handler）
// runAgentWithExplicitSystem 默认返空 content（裁决器/revision-optimizer parse 失败 → graceful 降级用）。
vi.mock('../main/ipc/agentIpc', () => ({
  getAgentRuntime: () => {
    const rt: Record<string, unknown> = {
      runChapterChain: async (...args: unknown[]) =>
        structuredClone(await runChapterChain(...args)),
      runManualChapter,
      questionChannel: { register: questionRegister, refresh: questionRefresh },
      qualifyChapterLanding: async () => true,
      createSession,
      runAgentWithExplicitSystem,
      clearChainSnapshot,
      getChainSnapshot,
      loadChainSnapshotForResume: async (
        _sid: string,
        _project: string,
        expectedRunId?: string,
      ) => {
        const saved = getChainSnapshot(_sid);
        if (saved && expectedRunId !== undefined && saved.runId !== expectedRunId)
          throw new Error('native-chapter-checkpoint-run-mismatch');
        return saved;
      },
      claimChapterSnapshotForResume: async () => {},
      releaseChapterSnapshotResume: () => {},
      cancelChapterOperation: async () => {},
      captureChapterRoleToolCandidates: () => nativeFixture.candidates,
      runChapterAuthorAction: (...args: Parameters<typeof nativeFixture.runAuthorAction>) =>
        nativeFixture.runAuthorAction(...args),
      getSession,
      // dogfood R2 #93：leader 回注 API（handler 的 defensive typeof 检查目标）。
      notifyLeaderChainCompleted,
      // 链流程重排 W4（R6）：链外重提取 runtime 方法（closure:re-extract-chapter 消费）。
      reExtractChapter,
      // 链流程重排 CR 修复批（09-13 CR-19②）：stub 会话 finally 删除（handler 防御式 typeof 调用）。
      deleteSession,
    };
    // #90 分因：删方法模拟旧 runtime（dispatchRevisionOptimizerForIpc 的 typeof 检查路径）。
    if (runtimeShape.noExplicitSystem) delete rt.runAgentWithExplicitSystem;
    return rt;
  },
  // T1-S3 D4 + CR 批3：闸经 hoisted mock（默认值在各 describe beforeEach 设——handle 式
  // `{ok:true, release}`；真实实现是每 invoke 唯一租约 id + 引用计账，见 agentIpc.ts）。
  acquireProjectRun,
  releaseProjectRun,
  CHAIN_RUN_LEASE_ID: 'chain-run:closure',
  // CR 修复批（09-13 CR-19①）：重提取 abort 注册线（handler 调用；测试侧 no-op 即可——
  // 真实注册语义由 agentIpc 自身测试面覆盖）。
  registerStreamAbortController: () => {},
  unregisterStreamAbortController: () => {},
  // U-501 W2（design §3 分支①）：链 stub 租约回填线（run / re-extract handler 调用；
  // 回填/守卫语义在 agentDeleteSessionGuard.test.ts 单测，此处钉 handler wiring）。
  setChainRunStubSession,
}));

// The handler business runner is mocked. Only author effects use the actual
// finite main/SQLite operation in the dedicated fixture; no provider is called.
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: () => ({
    keyId: 'closure-ipc-fixture',
    modelId: 'bounded',
    baseUrl: 'http://127.0.0.1:1/not-dispatched',
    apiKey: 'owned-fixture',
    protocol: 'openai-compatible',
    capability: 'text',
  }),
}));

// mock local-bff loadProject + acceptChapterCandidate（4.1 Step 4：IPC 入口持久化经此调；dynamic import）
// + onFieldEdited（Story 2.2 CR-08-16-201：resume 终态 story-sync 消费经 storySyncApplyHandler auto 档调用）
vi.mock('../main/sync', () => ({
  loadProject: (projectPath: string, observeSource?: (raw: Record<string, unknown>) => void) => {
    const project = loadProject(projectPath);
    if (project)
      observeSource?.(JSON.parse(readFileSync(path.join(projectPath, 'project.yaml'), 'utf8')));
    return project;
  },
  saveProject: (projectPath: string, project: unknown) =>
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(project)),
  acceptChapterCandidate,
  onFieldEdited,
}));

// dogfood R2 #107 / R1.1：persistChapterAcceptIfNeeded 自动建章直调的 chapter_write handler——partial
// mock（importOriginal 保留同模块其余导出，防同图消费方断链；真 handler 会 touch db + BrowserWindow，
// 测试里不可直跑）。
vi.mock('../main/ipc/toolHandlers/chapterHandlers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/toolHandlers/chapterHandlers')>();
  return { ...actual, chapterWriteHandler };
});

// 链流程重排 W4（R6）：derivation-status 查询的 listChapterSummaries 读侧 partial mock
//（同模块 buildWorldSnapshotCheckpointed/listWorldPatches 保真实现——run handler 的 snapshot
// fetch helpers 消费，不受影响；worldStateRepository 直碰真 db，测试不可直跑）。
vi.mock('../main/db/worldStateRepository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/worldStateRepository')>();
  return { ...actual, listChapterSummaries };
});

// W4：derivation-status「有摘要行」路径需 projectId 命中——projectRepository getProject partial mock
//（**factory 内设默认委托真实现**——既有 describe 的 snapshot fetch helpers 行为零变化；仅本文件尾部
// W4 describe 的用例内 mockReturnValue 覆写，且 W4 describe 排最后无后续泄漏面）。
const { getProjectDb, getProjectReal } = vi.hoisted(() => ({
  getProjectDb: vi.fn(),
  getProjectReal: { fn: undefined as ((p: string) => unknown) | undefined },
}));
vi.mock('../main/db/projectRepository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/projectRepository')>();
  getProjectReal.fn = actual.getProject;
  getProjectDb.mockImplementation((p: string) => actual.getProject(p));
  return { ...actual, getProject: getProjectDb };
});

vi.mock('../main/logger', () => ({
  getLogger: () => ({ error: logError, info: logInfo, warn: logWarn, debug: vi.fn() }),
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...original,
    nativeDialoguePorts: {
      ...original.nativeDialoguePorts,
      archiveNativeWorkbenchLegacyReview: archiveLegacyReview,
      readNativeWorkbench: readWorkbenchAuthority,
      readNativeWorkbenchPolicy: readWorkbenchPolicy,
      prepareNativeManualChapter,
      requestNativeWorkbenchExecution,
      finishNativeManualChapter,
      cancelNativeOperation,
    },
  };
});
import {
  isAuditLoopCapErrorIpc,
  isDraftPauseNodeId,
  registerClosureChainIpc,
  resolveEscalateReviseDraftNodeId,
} from '../main/ipc/closureChainIpc';
import * as projectWriteLock from '../main/fs/projectWriteLock';

const DOC_FIXTURE = {
  meta: {
    id: 'proj-1',
    name: 'demo',
    type: 'novel',
    version: 1,
    created_at: '2026-07-31T00:00:00Z',
    updated_at: '2026-07-31T00:00:00Z',
  },
  creative_brief: { genre: '都市奇幻' },
  world_setting: { premise: '灵气复苏都市' },
  asset_cards: [
    {
      id: 'char-1',
      type: 'character',
      name: '林动',
      tier: 'core',
      summary: '坚韧少年',
      narrative: { storyFunction: '主角' },
      desireAndBottomline: { coreDesire: '变强' },
      personality: { coreTraits: ['坚韧'] },
    },
  ],
  scene_graph: {
    nodes: [
      { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
    ],
    edges: [],
    lines: [],
  },
  // Story 6.5：foreshadow_registry → promise_registry（creative field 改名 + 泛化为读者债生命周期账本）。
  promise_registry: { promises: [], beats: [], version: 0 },
  novel: {
    chapters: [
      {
        id: 'ch_001',
        sort_order: 0,
        title: '第一章',
        sections: [{ content_file: 'chapters/ch_001.md' }],
      },
      {
        id: 'ch_direct',
        sort_order: 1,
        title: '直传章',
        sections: [{ content_file: 'chapters/ch_direct.md' }],
      },
    ],
    story_decisions: [],
  },
};

let nativeFixture = createClosureChainIpcNativeFixture();
beforeEach(() => {
  getProjectDb.mockReset();
  if (getProjectReal.fn) getProjectDb.mockImplementation((p: string) => getProjectReal.fn!(p));
  acquireProjectRun.mockReset();
  acquireProjectRun.mockImplementation(() => ({ ok: true, release: releaseLease }));
  releaseLease.mockClear();
  archiveLegacyReview.mockReset();
  archiveLegacyReview.mockResolvedValue({
    sessionId: 'real-native-archive',
    draftId: 'legacy-review:1',
    version: 1,
  });
  // Unit carrier prerequisite only; real grant evidence is covered by native storage tests.
  readWorkbenchAuthority.mockReset();
  readWorkbenchPolicy.mockReset();
  readWorkbenchPolicy.mockResolvedValue('execution');
  readWorkbenchAuthority.mockImplementation(async ({ sessionId }: { sessionId: string }) => ({
    version: 1,
    revision: 2,
    workId: 'owned-work',
    sessionId,
    state: 'execution',
    grant: {
      questionId: 'owned-q',
      questionEntryId: '1',
      answerEntryId: '2',
      answerText: 'Continue this exact owned fixture task.',
      scope: {
        taskId: 'owned-task',
        goal: 'Bounded carrier fixture',
        targets: [{ domain: 'chapter', id: 'ch_001' }],
        toolIds: ['write_chapter'],
        termination: { kind: 'continuing', condition: 'Until this owned fixture finishes' },
      },
      grantedAtMs: 1,
    },
  }));
  runManualChapter.mockReset();
  runManualChapter.mockResolvedValue({
    title: 'manual chapter',
    output: 'ok',
    metadata: { type: 'workbench-chapter-landed', applied: true },
  });
  questionRegister.mockReset();
  questionRegister.mockResolvedValue({ kind: 'answered', answerText: 'Approve manual chapter' });
  questionRefresh.mockReset();
  prepareNativeManualChapter.mockReset();
  prepareNativeManualChapter.mockImplementation(
    async ({
      request,
    }: {
      request: { projectPath: string; actionId: string; episodeId: string; chapterId?: string };
    }) => ({
      author: {
        operation: {
          projectPath: request.projectPath,
          sessionId: `manual-chapter-${request.actionId}`,
          originalRequestId: `req-${request.actionId}`,
        },
      },
      chapterId: request.chapterId ?? 'ch_001',
      request,
    }),
  );
  requestNativeWorkbenchExecution.mockReset();
  requestNativeWorkbenchExecution.mockResolvedValue(undefined);
  finishNativeManualChapter.mockReset();
  finishNativeManualChapter.mockResolvedValue(undefined);
  cancelNativeOperation.mockReset();
  cancelNativeOperation.mockResolvedValue(undefined);
  chapterWriteHandler.mockClear();
  nativeFixture = createClosureChainIpcNativeFixture();
});

function defaultCaptureProject(_event: unknown, project: unknown) {
  if (typeof project !== 'string') throw new Error('native-manual-chapter-project-path-invalid');
  assertSafePath(project);
  return { projectPath: project, assertCurrent: () => {} };
}
afterEach(async () => {
  await nativeFixture.close();
  vi.restoreAllMocks();
  rmBestEffort(path.join(TEST_DIR, 'chapters'));
  rmBestEffort(path.join(TEST_DIR, 'cr026-with-style', 'chapters'));
  rmBestEffort(path.join(TEST_DIR, 'cr026-no-style', 'chapters'));
});
afterAll(async () => {
  const { closeDb } = await import('../main/db/index');
  closeDb();
  rmBestEffort(TEST_DIR);
});

function makeMainFrameEvent(senderId = 1) {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}

function normalizeTestEvent(event: unknown) {
  if (event && typeof event === 'object' && 'senderFrame' in (event as Record<string, unknown>)) {
    return event;
  }
  return makeMainFrameEvent();
}

/** Arrange genuine current source/intake before invoking the handler under test. */
function withCurrentNativeSource(
  handler: (event: unknown, input: Record<string, unknown>) => Promise<unknown>,
) {
  return async (event: unknown, input: Record<string, unknown>) => {
    const projectPath = input.projectPath;
    const relative = typeof projectPath === 'string' ? path.relative(TEST_DIR, projectPath) : '..';
    const owned = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    const doc = owned ? loadProject.getMockImplementation()?.(projectPath) : undefined;
    if (doc) {
      mkdirSync(projectPath as string, { recursive: true });
      const projectFile = path.join(projectPath as string, 'project.yaml');
      // Every invoke's arranged document is independent of shared fixture constants.
      const current = structuredClone(doc);
      writeFileSync(projectFile, JSON.stringify(current));
      loadProject.mockImplementation(() => JSON.parse(readFileSync(projectFile, 'utf8')));
      const parent = createSession.getMockImplementation()?.({}) as { id?: string } | undefined;
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId : parent?.id;
      if (sessionId && input.action !== 'abort')
        await nativeFixture.prepare(projectPath as string, sessionId);
    }
    const result = await handler(normalizeTestEvent(event), input);
    return result;
  };
}

const SUMMARY_OK = {
  status: 'completed',
  routeDecision: { decision: 'accept_as_truth', reason: '正文升级' },
  reviewVerdict: 'pass',
  draftTitle: '第二章 B 城',
  draftWordCount: 2800,
  errors: [],
  // 4.1 Step 4：chapter_accept（onAccept 产；mock runChapterChain 直接返，绕过 onAccept 闭包）。
  chapter_accept: {
    chapterId: 'ch_001',
    candidate: { title: '第二章 B 城', content: '正文…', wordCount: 2800 },
    runId: 'run_mock',
  },
};

describe('closure:run-chapter-chain handler（Story 4.0 §4.8）', () => {
  beforeEach(() => {
    handle.mockReset();
    runChapterChain.mockReset();
    runAgentWithExplicitSystem.mockReset();
    createSession.mockReset();
    loadProject.mockReset();
    acceptChapterCandidate.mockReset();
    acceptChapterCandidate.mockImplementation(persistIpcFixtureCandidate); // 默认成功 no-op
    clearChainSnapshot.mockReset();
    getChainSnapshot.mockReset();
    getSession.mockReset();
    getSession.mockReturnValue(undefined); // 默认无 session → mode 兜底 suggest
    logError.mockReset();
    logInfo.mockReset();
    createSession.mockReturnValue({ id: 'stub-parent-session-1' });
    // 子 agent（裁决器/revision-optimizer）默认返空 content（parse 失败 → graceful 降级），保持既有测试行为。
    runAgentWithExplicitSystem.mockResolvedValue({ content: '' });
    // T1-S3 D4 + CR 批3：每用例闸默认放行（handle 式）+ 清释放调用计数（finally 释放断言用）。
    acquireProjectRun.mockClear();
    acquireProjectRun.mockImplementation(() => ({ ok: true, release: releaseLease }));
    releaseLease.mockClear();
    releaseProjectRun.mockClear();
    setChainRunStubSession.mockClear();
    // CR-10：授权测试目录进 pathGuard allowedRoots（assertSafePath 否则会拒 TEST_DIR）。
    allowPath(TEST_DIR);
  });

  function chainHandler(
    captureProject: typeof defaultCaptureProject | undefined = defaultCaptureProject,
  ) {
    registerClosureChainIpc(undefined, captureProject as never);
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:run-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  // ════════════════════════════════════════════════════════════════════════════
  // 1. 正常路径：captureProject → manual-chapter-author session → prepare → grant → runManualChapter → finish
  // ════════════════════════════════════════════════════════════════════════════

  it('captureProject → manual-chapter-author session → prepare → execution grant → runManualChapter → 返 summary', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    getChainSnapshot.mockReturnValue({
      runId: 'run_manual_1',
      status: 'completed',
      currentNodeId: null,
      projectPath: TEST_DIR,
      completedNodes: ['draft-writer-agent', 'route-agent'],
      pendingNodes: [],
      artifacts: {
        'draft.initial': { title: '第二章 B 城', text: '正文…', wordCount: 2800 },
        route_decision: { decision: 'accept_as_truth', reason: '正文升级' },
      },
      errors: [],
    });
    const handler = chainHandler();

    const summary = (await handler(
      {},
      {
        actionId: 'act-normal-1',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'REACH_B_CITY' },
      },
    )) as Record<string, unknown>;

    // manual-chapter-author session 创建（discussion 权限态）
    expect(createSession).toHaveBeenCalledTimes(1);
    const sessionInput = createSession.mock.calls[0][0];
    expect(sessionInput.agentName).toBe('manual-chapter-author');
    expect(sessionInput.projectPath).toBe(TEST_DIR);
    expect(sessionInput.mode).toBe('discussion');

    // prepareNativeManualChapter + questionChannel + requestNativeWorkbenchExecution + runManualChapter + finish
    expect(prepareNativeManualChapter).toHaveBeenCalledTimes(1);
    expect(prepareNativeManualChapter.mock.calls[0][0].request).toMatchObject({
      projectPath: TEST_DIR,
      actionId: 'act-normal-1',
      episodeId: 'ep1',
      chapterBrief: { goal: 'REACH_B_CITY' },
    });
    expect(questionRegister).toHaveBeenCalledTimes(1);
    expect(requestNativeWorkbenchExecution).toHaveBeenCalledTimes(1);
    expect(runManualChapter).toHaveBeenCalledTimes(1);
    expect(finishNativeManualChapter).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({
      status: 'completed',
      runId: 'run_manual_1',
      draftText: '正文…',
      errors: [],
    });

    // T1-S3 D4 + CR-T1-020：闸经 acquire（每 invoke 唯一租约 id `chain-run:closure:<uuid>`），
    // 成功路径 finally 经 handle.release 释放（CR-T1-021 句柄式）。
    expect(acquireProjectRun).toHaveBeenCalledWith(
      TEST_DIR,
      expect.stringMatching(/^chain-run:closure:/),
    );
    expect(releaseLease).toHaveBeenCalledTimes(1);

    // U-501 W2 wiring（AC5① run 入口）：createSession 后 stub id 回填在途租约——
    expect(setChainRunStubSession).toHaveBeenCalledTimes(1);
    const [stubProj, stubLeaseId, stubSessionId] = setChainRunStubSession.mock.calls[0] as [
      string,
      string,
      string,
    ];
    expect(stubProj).toBe(TEST_DIR);
    expect(stubLeaseId).toBe(acquireProjectRun.mock.calls[0][1]);
    expect(stubLeaseId).toMatch(/^chain-run:closure:/);
    expect(stubSessionId).toBe('stub-parent-session-1');
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 1b. T1-S3 D4 同项目单 run 闸：拒发结构化 summary（机器可读前缀）+ 不跑链；throw 路径 finally 仍释放
  // ════════════════════════════════════════════════════════════════════════════

  it('T1-S3 D4：同项目占用 → status=error summary 含 project_run_active|heldBy= 前缀 + 不调 prepare/runManualChapter', async () => {
    acquireProjectRun.mockImplementation(() => ({
      ok: false,
      held: { sessionId: 'sess-other', projectPath: TEST_DIR },
    }));
    const handler = chainHandler();

    const summary = await handler(
      {},
      {
        actionId: 'act-busy-1',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'REACH_B_CITY' },
      },
    );

    expect(summary).toMatchObject({ status: 'error' });
    expect((summary as { errors: string[] }).errors[0]).toBe(
      `project_run_active|heldBy=sess-other|project=${TEST_DIR}`,
    );
    expect(prepareNativeManualChapter).not.toHaveBeenCalled();
    expect(runManualChapter).not.toHaveBeenCalled();
    // 拒发不入闸，无租可释
    expect(releaseLease).not.toHaveBeenCalled();
  });

  it('T1-S3 D4：runManualChapter 抛错（handler catch 路径）→ 记 recovery 且 finally 仍释放闸', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runManualChapter.mockRejectedValue(new Error('boom'));
    const handler = chainHandler();

    const summary = (await handler(
      {},
      {
        actionId: 'act-throw-1',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'REACH_B_CITY' },
      },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('recovery');
    expect(summary.errors[0]).toContain('boom');
    expect(finishNativeManualChapter).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledTimes(1);
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 2. CR-7：Zod 校验拒（缺 episodeId / 缺 actionId / 坏 chapterBrief 类型）→ status=error summary
  // ════════════════════════════════════════════════════════════════════════════

  it('CR-7：缺 episodeId → Zod safeParse 拒 → status=error summary + 不调 prepare/runManualChapter', async () => {
    const handler = chainHandler();

    const summary = await handler({}, { actionId: 'act-no-ep', projectPath: TEST_DIR });

    expect((summary as { status: string }).status).toBe('error');
    expect((summary as { errors: string[] }).errors.some((e) => e.includes('episodeId'))).toBe(
      true,
    );
    expect(prepareNativeManualChapter).not.toHaveBeenCalled();
    expect(runManualChapter).not.toHaveBeenCalled();
  });

  it('CR-7：chapterBrief 坏类型（string 非 object）→ Zod 拒 → status=error summary', async () => {
    const handler = chainHandler();

    const summary = await handler(
      {},
      {
        actionId: 'act-bad-brief',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: 'not-an-object' as unknown,
      },
    );

    expect((summary as { status: string }).status).toBe('error');
    expect((summary as { errors: string[] }).errors.some((e) => e.includes('chapterBrief'))).toBe(
      true,
    );
    expect(prepareNativeManualChapter).not.toHaveBeenCalled();
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 3. CR-10：projectPath 越界（非 allowedRoots）→ captureProject/assertSafePath 拒 → status=error summary
  // ════════════════════════════════════════════════════════════════════════════

  it('CR-10：projectPath 越界（非 allowedRoots）→ status=error summary + 不调 prepareNativeManualChapter', async () => {
    const handler = chainHandler();
    const outsidePath = path.join(process.cwd(), 'definitely-not-allowed-' + Date.now());

    const summary = await handler(
      {},
      { actionId: 'act-outside', projectPath: outsidePath, episodeId: 'ep1' },
    );

    expect((summary as { status: string }).status).toBe('error');
    expect((summary as { errors: string[] }).errors.length).toBeGreaterThan(0);
    expect(prepareNativeManualChapter).not.toHaveBeenCalled();
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 4. captureProject 缺省 → status=error summary
  // ════════════════════════════════════════════════════════════════════════════

  it('captureProject 缺省 → status=error summary + 不调 runManualChapter', async () => {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:run-chapter-chain');
    expect(call).toBeTruthy();
    const rawHandler = call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>;

    const summary = await rawHandler(makeMainFrameEvent(), {
      actionId: 'act-no-cap',
      projectPath: TEST_DIR,
      episodeId: 'ep1',
    });

    expect((summary as { status: string }).status).toBe('error');
    expect((summary as { errors: string[] }).errors[0]).toContain(
      'native-manual-chapter-project-capture-unavailable',
    );
    expect(runManualChapter).not.toHaveBeenCalled();
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 5. runManualChapter 抛错 → status=recovery summary + logError（不抛 IPC rejection）
  // ════════════════════════════════════════════════════════════════════════════

  it('runManualChapter 抛错 → status=recovery summary（handler catch + 记日志）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runManualChapter.mockRejectedValue(new Error('LLM provider timeout'));
    const handler = chainHandler();

    const summary = await handler(
      {},
      {
        actionId: 'act-timeout',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'REACH_B_CITY' },
      },
    );

    expect((summary as { status: string }).status).toBe('recovery');
    expect((summary as { errors: string[] }).errors[0]).toContain('LLM provider timeout');
    expect(logError).toHaveBeenCalled();
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 6. M7 PreWriteReadinessValve：launchMode=ai_draft 且项目未就绪 → status=blocked（不入闸、不建文件、不调模型）
  // ════════════════════════════════════════════════════════════════════════════

  it('M7 valve：ai_draft 且 loadProject 返 null → status=blocked（readinessValve.passed=false，不调 prepare/runManualChapter）', async () => {
    loadProject.mockReturnValue(null);
    const handler = chainHandler();

    const summary = (await handler(
      {},
      {
        actionId: 'act-valve-null',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        launchMode: 'ai_draft',
      },
    )) as { status: string; errors: string[]; readinessValve?: { passed: boolean } };

    expect(summary.status).toBe('blocked');
    expect(summary.readinessValve?.passed).toBe(false);
    expect(prepareNativeManualChapter).not.toHaveBeenCalled();
    expect(runManualChapter).not.toHaveBeenCalled();
  });

  it('M7 valve：ai_draft 且 scene_graph/大纲空 → status=blocked + readinessValve 含缺口项（不调 runManualChapter）', async () => {
    const emptyDoc = {
      meta: DOC_FIXTURE.meta,
      scene_graph: { nodes: [], edges: [], lines: [] },
    };
    loadProject.mockReturnValue(emptyDoc);
    const handler = chainHandler();

    const summary = (await handler(
      {},
      {
        actionId: 'act-valve-empty',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
        launchMode: 'ai_draft',
      },
    )) as {
      status: string;
      errors: string[];
      readinessValve?: { passed: boolean; failedChecks: unknown[] };
    };

    expect(summary.status).toBe('blocked');
    expect(summary.readinessValve?.passed).toBe(false);
    expect(summary.readinessValve?.failedChecks.length ?? 0).toBeGreaterThan(0);
    expect(runManualChapter).not.toHaveBeenCalled();
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 7. Native manual-chapter 授权与终态分支（未授权 blocked / 中止 aborted / 已有检查点 recovery / paused / chapterId 透传）
  // ════════════════════════════════════════════════════════════════════════════

  it('工作台未切 execution（state=discussion）→ status=blocked + 零模型调用（effectStatus=not-dispatched）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    readWorkbenchAuthority.mockResolvedValue({
      version: 1,
      revision: 1,
      workId: 'owned-work',
      sessionId: 'stub-parent-session-1',
      state: 'discussion',
    });
    const handler = chainHandler();

    const summary = (await handler(
      {},
      {
        actionId: 'act-no-grant',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    )) as { status: string };

    expect(runManualChapter).not.toHaveBeenCalled();
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.status).toBe('blocked');
    expect(finishNativeManualChapter).toHaveBeenCalledTimes(1);
  });

  it('作者中止授权询问（questionRegister 返 aborted）→ status=aborted + cancelNativeOperation + 不调 runManualChapter', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    questionRegister.mockResolvedValue({ kind: 'aborted' });
    const handler = chainHandler();

    const summary = (await handler(
      {},
      {
        actionId: 'act-abort-q',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    )) as { status: string };

    expect(summary.status).toBe('aborted');
    expect(runManualChapter).not.toHaveBeenCalled();
    expect(cancelNativeOperation).toHaveBeenCalledTimes(1);
  });

  it('prepared 已带既有 checkpoint/result → 返 status=recovery 且不重复询问或执行', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    prepareNativeManualChapter.mockResolvedValue({
      author: {
        operation: {
          projectPath: TEST_DIR,
          sessionId: 'manual-chapter-act-dup',
          originalRequestId: 'req-dup',
        },
      },
      chapterId: 'ch_001',
      checkpoint: { ref: { runId: 'prior-run' } },
    });
    const handler = chainHandler();

    const summary = (await handler(
      {},
      {
        actionId: 'act-dup',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('recovery');
    expect(summary.errors.some((e) => e.includes('原任务已有检查点或终态'))).toBe(true);
    expect(questionRegister).not.toHaveBeenCalled();
    expect(runManualChapter).not.toHaveBeenCalled();
  });

  it('runManualChapter 返 workbench-chapter-recovery → summary.status=recovery 且透传 metadata.reason', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runManualChapter.mockResolvedValue({
      title: 'manual chapter',
      output: 'recovered',
      metadata: { type: 'workbench-chapter-recovery', reason: 'source-changed-mid-run' },
    });
    const handler = chainHandler();

    const summary = (await handler(
      {},
      {
        actionId: 'act-rec-meta',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('recovery');
    expect(summary.errors).toContain('source-changed-mid-run');
  });

  it('saved snapshot 为 paused → 不调 finishNativeManualChapter（保留暂停现场）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    getChainSnapshot.mockReturnValue({
      runId: 'run_paused_1',
      status: 'paused',
      currentNodeId: 'draft-writer-agent',
      projectPath: TEST_DIR,
      completedNodes: [],
      pendingNodes: ['draft-writer-agent'],
      artifacts: { 'draft.initial': { text: '草稿片段' } },
      errors: [],
    });
    const handler = chainHandler();

    const summary = (await handler(
      {},
      {
        actionId: 'act-paused',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    )) as { status: string; pausedStage?: string };

    expect(summary.status).toBe('paused');
    expect(summary.pausedStage).toBe('draft');
    expect(finishNativeManualChapter).not.toHaveBeenCalled();
  });

  it('chapterId 直传 → prepareNativeManualChapter 收 request.chapterId=ch_direct + 授权范围含该章', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    const handler = chainHandler();

    await handler(
      {},
      {
        actionId: 'act-direct',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterId: 'ch_direct',
        chapterBrief: { goal: 'g' },
      },
    );

    expect(prepareNativeManualChapter).toHaveBeenCalledTimes(1);
    expect(prepareNativeManualChapter.mock.calls[0][0].request.chapterId).toBe('ch_direct');
    const grantArg = requestNativeWorkbenchExecution.mock.calls[0][0] as {
      scope: { targets: Array<{ domain: string; id: string }> };
    };
    expect(grantArg.scope.targets).toContainEqual({ domain: 'chapter', id: 'ch_direct' });
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 8. CR-4.1-03：run-chapter-chain 本身不绕过 native occurrence 直调 acceptChapterCandidate
  // ════════════════════════════════════════════════════════════════════════════

  it('CR-4.1-03：manual-chapter-intake 不在 IPC 层直调 acceptChapterCandidate（落盘归 runManualChapter 原生 occurrence）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    const handler = chainHandler();

    await handler(
      {},
      {
        actionId: 'act-no-direct-accept',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    );

    expect(runManualChapter).toHaveBeenCalledTimes(1);
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(projectWriteLock.isProjectLockHeld(TEST_DIR)).toBe(false);
  });

  it('CR-4.1-03：未获 execution 授权时 withProjectLock 不被持久化路径触发', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    readWorkbenchAuthority.mockResolvedValue({
      version: 1,
      revision: 1,
      workId: 'owned-work',
      sessionId: 'stub-parent-session-1',
      state: 'discussion',
    });
    const lockSpy = vi.spyOn(projectWriteLock, 'withProjectLock');
    const handler = chainHandler();

    await handler(
      {},
      {
        actionId: 'act-no-lock',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    );

    expect(lockSpy.mock.calls.every(([, callback]) => callback.name === 'readCurrent')).toBe(true);
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    lockSpy.mockRestore();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Story 8.4 A10（design §1.8）：#9 建议读取退役回归（IPC 入口）。
// 验：ready manual run 零 retrieval-agent 派发 + request.chapterBrief 原样直通（无 #9 合并）；
//     ai_draft gate-first 保留——未就绪时零子 agent 派发 + 不跑链段。
// ════════════════════════════════════════════════════════════════════════════

describe('closure:run-chapter-chain handler 无 #9 路径（Story 8.4 A10）', () => {
  beforeEach(() => {
    handle.mockReset();
    runChapterChain.mockReset();
    runAgentWithExplicitSystem.mockReset();
    createSession.mockReset();
    loadProject.mockReset();
    acceptChapterCandidate.mockReset();
    acceptChapterCandidate.mockImplementation(persistIpcFixtureCandidate);
    clearChainSnapshot.mockReset();
    getChainSnapshot.mockReset();
    getSession.mockReset();
    getSession.mockReturnValue(undefined);
    logError.mockReset();
    logInfo.mockReset();
    createSession.mockReturnValue({ id: 'stub-parent-session-1' });
    allowPath(TEST_DIR);
  });

  function chainHandler() {
    registerClosureChainIpc(undefined, defaultCaptureProject as never);
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:run-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  it('ready run → 零 retrieval-agent 派发 + request.chapterBrief 原样直通（无 suggestedReads）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runAgentWithExplicitSystem.mockResolvedValue({ content: '{}' });
    const handler = chainHandler();

    await handler(
      {},
      {
        actionId: 'act-no9-1',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    );

    // retrieval-agent 零派发（#9 退役）
    const retrievalCalls = runAgentWithExplicitSystem.mock.calls.filter(
      (c) => c[1] === 'retrieval-agent',
    );
    expect(retrievalCalls).toHaveLength(0);
    // manual chapter 照跑
    expect(runManualChapter).toHaveBeenCalledTimes(1);
    const preparedReq = prepareNativeManualChapter.mock.calls[0][0].request as {
      chapterBrief?: Record<string, unknown>;
    };
    expect(preparedReq.chapterBrief?.goal).toBe('g');
    expect('suggestedReads' in (preparedReq.chapterBrief ?? {})).toBe(false);
  });

  it('P1 gate-first：ai_draft 未就绪 → 零子 agent 派发 + 不跑链段', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runAgentWithExplicitSystem.mockResolvedValue({ content: '{}' });
    const handler = chainHandler();

    const summary = (await handler(
      {},
      { actionId: 'act-no9-gate', projectPath: TEST_DIR, episodeId: 'ep1', launchMode: 'ai_draft' },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('blocked');
    expect(summary.errors.length).toBeGreaterThan(0);
    // 子 agent 零派发（gate 在前）
    expect(runAgentWithExplicitSystem).not.toHaveBeenCalled();
    // 链段不跑
    expect(runManualChapter).not.toHaveBeenCalled();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Story 4.3 Step 3：closure:run-chapter-chain mode wiring + closure:resume-chapter-chain handler。
// 验：(a) run-chapter-chain 传 mode（deriveCheckpointPolicy from stub parent permissionMode）；
//     (b) 两入口 mode 一致（run + resume 都 derive from session.permissionMode）；
//     (c) resume continue → runChapterChain 收 resume+mode；
//     (d) resume redo → runChapterChain 收 redo:{nodeId:'draft-writer-agent', feedback}；
//     (e) resume abort → clearChainSnapshot + 不跑链段 + 返 aborted；
//     (f) Zod 校验 + 路径守卫。
// ════════════════════════════════════════════════════════════════════════════

describe('closure:run-chapter-chain mode wiring + closure:resume-chapter-chain（Story 4.3 Step 3）', () => {
  beforeEach(() => {
    handle.mockReset();
    runChapterChain.mockReset();
    runAgentWithExplicitSystem.mockReset();
    createSession.mockReset();
    loadProject.mockReset();
    acceptChapterCandidate.mockReset();
    acceptChapterCandidate.mockImplementation(persistIpcFixtureCandidate);
    onFieldEdited.mockReset();
    onFieldEdited.mockImplementation(persistIpcFixtureField);
    clearChainSnapshot.mockReset();
    getChainSnapshot.mockReset();
    getSession.mockReset();
    getSession.mockReturnValue(undefined);
    logError.mockReset();
    logInfo.mockReset();
    createSession.mockReturnValue({ id: 'stub-parent-session-1', permissionMode: 'suggest' });
    runAgentWithExplicitSystem.mockResolvedValue({ content: '' });
    // U-501 W2 wiring 断言预备：acquire 只清记录（实现沿用 ok:true 放行）+ 回填线清记录。
    acquireProjectRun.mockClear();
    setChainRunStubSession.mockClear();
    allowPath(TEST_DIR);
  });

  function chainHandler() {
    registerClosureChainIpc(undefined, defaultCaptureProject as never);
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:run-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  function resumeHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:resume-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  it('run-chapter-chain 以 discussion 权限态创建 manual-chapter-author 会话并调用 prepareNativeManualChapter', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    const handler = chainHandler();

    await handler(
      {},
      {
        actionId: 'act-mode-1',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    );

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'manual-chapter-author',
        projectPath: TEST_DIR,
        mode: 'discussion',
      }),
    );
    expect(prepareNativeManualChapter).toHaveBeenCalledTimes(1);
    const captureArg = prepareNativeManualChapter.mock.calls[0][0].capture as {
      plan?: { roles?: Record<string, { permissionMode: string }> };
      roles?: Record<string, { permissionMode: string }>;
    };
    expect(captureArg).toBeDefined();
    const capturedRoles = captureArg.roles ?? captureArg.plan?.roles;
    if (capturedRoles) expect(capturedRoles['writer-draft'].permissionMode).toBe('discussion');
  });

  it('两入口一致：run 回填 stub 租约 + resume 从 session.permissionMode 推 mode（不回填 stub）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
    createSession.mockReturnValue({ id: 'stub-parent-session-1', permissionMode: 'execution' });
    getSession.mockReturnValue({ id: 'stub-parent-session-1', permissionMode: 'execution' });

    const runH = chainHandler();
    await runH(
      {},
      {
        actionId: 'act-mode-2',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    );

    runChapterChain.mockClear();
    const resumeH = resumeHandler();
    await resumeH(
      {},
      { projectPath: TEST_DIR, sessionId: 'stub-parent-session-1', action: 'continue' },
    );
    const resumeMode = (
      runChapterChain.mock.calls[0][2] as {
        mode?: { pauseStages: string[]; escalateMode: string; continueLocalRevisions?: boolean };
      }
    ).mode;

    expect(resumeMode).toEqual({
      pauseStages: [],
      escalateMode: 'ask',
      continueLocalRevisions: true,
    });

    // U-501 W2 wiring（AC5 两形态）：run 入口回填 stub id（acquire 第 2 参 = 链租约 id）；
    // resume 入口**刻意不回填**（acquire 用真实 sessionId——守卫分支②词表判定覆盖），计数不增。
    expect(setChainRunStubSession).toHaveBeenCalledTimes(1);
    const [stubProj, stubLeaseId, stubSessionId] = setChainRunStubSession.mock.calls[0] as [
      string,
      string,
      string,
    ];
    expect(stubProj).toBe(TEST_DIR);
    expect(stubLeaseId).toBe(acquireProjectRun.mock.calls[0][1]);
    expect(stubLeaseId).toMatch(/^chain-run:closure:/);
    expect(stubSessionId).toBe('stub-parent-session-1');
    // resume 的 acquire 形态对拍：真实 sessionId（非链租约前缀）。
    expect(acquireProjectRun.mock.calls[1][1]).toBe('stub-parent-session-1');
  });

  it('resume continue → runChapterChain 收 resume.fromSnapshot=true + mode（不传 redo）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    await handler({}, { projectPath: TEST_DIR, sessionId: 'sess-1', action: 'continue' });

    expect(runChapterChain).toHaveBeenCalledTimes(1);
    const [parentId, initialArtifacts, options] = runChapterChain.mock.calls[0];
    expect(parentId).toBe('sess-1');
    // resume 用 snapshot artifacts，caller 传 {} （runChapterChain 内 resumeArtifacts ?? initialArtifacts）
    expect(initialArtifacts).toEqual({});
    expect(options.resume).toEqual({ fromSnapshot: true });
    expect(options.redo).toBeUndefined();
    expect(options.mode).toBeDefined();
    // onAccept 闭包传入（resume-accept 持久化用）
    expect(typeof options.onAccept).toBe('function');
  });

  // ── 链流程重排 W2（R3 终稿 checkpoint / R4c 落盘拆两步）：终稿 accept 的 F1a 立即落正文 ──

  /** 终稿 pause 快照（route-agent 停 + route accept + draft.initial 在、无 chapter_accept——W2 onAccept 移 E 段完成后）。 */
  const FINAL_PAUSE_SNAPSHOT = {
    runId: 'r-final',
    status: 'paused',
    currentNodeId: 'route-agent',
    projectPath: TEST_DIR,
    completedNodes: [
      'brief-compiler-node',
      'brief-reviewer-node',
      'draft-writer-agent',
      'route-agent',
    ],
    pendingNodes: [],
    artifacts: {
      chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } },
      route_decision: { decision: 'accept_as_truth', reason: '终稿可接受' },
      'draft.initial': { title: '第二章', text: '终稿原正文', wordCount: 5 },
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    errors: [],
  };

  /** F1a chapterId 映射可用 fixture（episode_outlines + novel.chapters ch_001 命中）。 */
  const DOC_FIXTURE_WITH_CHAPTERS = {
    ...DOC_FIXTURE,
    episode_outlines: [{ id: 'ep1', index: 0, title: '开篇' }],
    novel: {
      chapters: [
        {
          id: 'ch_001',
          sort_order: 0,
          title: '第一章',
          sections: [{ content_file: 'chapters/ch_001.md' }],
        },
      ],
    },
  };

  it('W2 终稿 accept + editedDraft → resume 腿携 editedDraft；历史非原生 IPC 落盘 fail-closed 拒写盘', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE_WITH_CHAPTERS);
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue(FINAL_PAUSE_SNAPSHOT);
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-1',
        action: 'accept',
        editedDraft: '手改 后 的 终稿正文',
      },
    )) as { chapterPersisted?: boolean; errors: string[] };

    // 历史 IPC/checkpoint 不具 live author occurrence，acceptNativeChapterCandidate 拒直写盘。
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.chapterPersisted).toBeUndefined();
    expect(summary.errors.some((e) => e.includes('chapter persist failed:'))).toBe(true);
    // resume 续跑腿仍携 editedDraft（E 段对改后正文提取）。
    const options = runChapterChain.mock.calls[0][2] as {
      resume?: { fromSnapshot?: boolean; editedDraft?: string };
    };
    expect(options.resume).toEqual({ fromSnapshot: true, editedDraft: '手改 后 的 终稿正文' });
  });

  it('W2 终稿 accept 无 editedDraft → resume.editedDraft 缺省 + 历史非原生 IPC 拒直写盘', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE_WITH_CHAPTERS);
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue(FINAL_PAUSE_SNAPSHOT);
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-1', action: 'accept' },
    )) as { chapterPersisted?: boolean; errors: string[] };

    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.chapterPersisted).toBeUndefined();
    expect(summary.errors.some((e) => e.includes('chapter persist failed:'))).toBe(true);
    const options = runChapterChain.mock.calls[0][2] as { resume?: { editedDraft?: string } };
    expect(options.resume?.editedDraft).toBeUndefined();
  });

  it('W2 F1a 历史非原生 IPC 落盘拒绝 → fail-closed 不碰磁盘且不宣称正文落盘', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE_WITH_CHAPTERS);
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue(FINAL_PAUSE_SNAPSHOT);
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-1', action: 'accept' },
    )) as { chapterPersisted?: boolean; errors: string[] };

    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.chapterPersisted).toBeUndefined();
    expect(summary.errors.some((e) => e.includes('chapter persist failed:'))).toBe(true);
    expect(existsSync(path.join(TEST_DIR, 'chapters', 'ch_001.md'))).toBe(false);
  });

  it('resume redo → runChapterChain 收 redo:{nodeId:"draft-writer-agent", feedback} + resume + mode', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-1',
        action: 'redo',
        feedback: '请加强紧张感',
      },
    );

    const options = runChapterChain.mock.calls[0][2] as {
      resume?: { fromSnapshot?: boolean; redoFrom?: string };
      redo?: { nodeId: string; feedback?: string };
      mode?: unknown;
    };
    expect(options.resume).toEqual({ fromSnapshot: true, redoFrom: 'draft-writer-agent' });
    expect(options.redo).toEqual({ nodeId: 'draft-writer-agent', feedback: '请加强紧张感' });
    expect(options.mode).toBeDefined();
  });

  it('resume redo 无 feedback → redo.nodeId 传，feedback 缺省（redo directive 仍生效重跑）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    await handler({}, { projectPath: TEST_DIR, sessionId: 'sess-1', action: 'redo' });

    const options = runChapterChain.mock.calls[0][2] as {
      redo?: { nodeId: string; feedback?: string };
    };
    expect(options.redo).toEqual({ nodeId: 'draft-writer-agent' });
    expect(options.redo!.feedback).toBeUndefined();
  });

  it('Story 7.2 art-mode：resume redo + guardOverride → redo.nodeId=revision-guard-agent + guardOverride 透传', async () => {
    // soft-violation pause 后作者「强行放行」：redo 重跑 revision-guard（它在 completedNodes），guardOverride
    // 注入 revision_guard_override → guard force-accept splice。redo.nodeId = revision-guard-agent（非 draft-writer）。
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue({
      completedNodes: ['revision-guard-agent'],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-1',
        action: 'redo',
        guardOverride: 'force-accept',
      },
    );

    const options = runChapterChain.mock.calls[0][2] as {
      redo?: { nodeId: string; guardOverride?: string };
    };
    expect(options.redo).toEqual({ nodeId: 'revision-guard-agent', guardOverride: 'force-accept' });
  });

  it('resume abort → clearChainSnapshot 调 + 不跑链段 + 返 status=aborted', async () => {
    clearChainSnapshot.mockReturnValue(true);
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-1', action: 'abort' },
    )) as { status: string; errors: string[] };

    expect(clearChainSnapshot).toHaveBeenCalledWith('sess-1');
    expect(runChapterChain).not.toHaveBeenCalled();
    expect(summary.status).toBe('aborted');
  });

  it('resume abort 无既有 chainSnapshot → clearChainSnapshot 返 false + errors 告知', async () => {
    clearChainSnapshot.mockReturnValue(false);
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-1', action: 'abort' },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('aborted');
    expect(summary.errors.some((e) => e.includes('no paused chain'))).toBe(true);
  });

  // ════════════════════════════════════════════════════════════════════════════
  // CR-005（Edge+Blind major）：resume continue/redo 缺 chainSnapshot → 返明确 error
  // （不调 runChapterChain({})——空 initialArtifacts 致 brief-compiler requiredArtifactKeys 缺 →
  // status='blocked' 非 AC7 宣称的「从头跑」）。snapshot 缺/形态错两路径都覆盖。abort 既有处理不变。
  // ════════════════════════════════════════════════════════════════════════════

  it('CR-005：resume continue 缺 chainSnapshot（getChainSnapshot 返 undefined）→ status=error + 不调 runChapterChain', async () => {
    getChainSnapshot.mockReturnValue(undefined);
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-1', action: 'continue' },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('error');
    expect(summary.errors.some((e) => e.includes('no paused chain to resume'))).toBe(true);
    expect(runChapterChain).not.toHaveBeenCalled();
  });

  it('CR-005：resume redo 缺 chainSnapshot → status=error + 不调 runChapterChain（redo 同需前置 snapshot）', async () => {
    getChainSnapshot.mockReturnValue(undefined);
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-1',
        action: 'redo',
        feedback: '改',
      },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('error');
    expect(summary.errors.some((e) => e.includes('no paused chain to resume'))).toBe(true);
    expect(runChapterChain).not.toHaveBeenCalled();
  });

  it('CR-005：resume continue snapshot 形态错（缺 completedNodes）→ status=error + 不调 runChapterChain', async () => {
    // 形态错：有 artifacts 但无 completedNodes（非数组）→ runChapterChain 内部会降级 from-head，IPC 层应先拦。
    getChainSnapshot.mockReturnValue({
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-1', action: 'continue' },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('error');
    expect(summary.errors.some((e) => e.includes('no paused chain to resume'))).toBe(true);
    expect(runChapterChain).not.toHaveBeenCalled();
  });

  it('resume Zod 拒（缺 sessionId）→ status=error summary + 不调 runChapterChain/clearChainSnapshot', async () => {
    const handler = resumeHandler();

    const summary = (await handler({}, { projectPath: TEST_DIR, action: 'continue' })) as {
      status: string;
      errors: string[];
    };

    expect(summary.status).toBe('error');
    expect(summary.errors.some((e) => e.includes('sessionId'))).toBe(true);
    expect(runChapterChain).not.toHaveBeenCalled();
    expect(clearChainSnapshot).not.toHaveBeenCalled();
  });

  it('resume Zod 拒（坏 action）→ status=error summary', async () => {
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-1',
        action: 'bogus',
      },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('error');
    expect(summary.errors.some((e) => e.includes('action'))).toBe(true);
  });

  it('resume projectPath 越界 → assertSafePath 拒 → status=error summary', async () => {
    const handler = resumeHandler();
    const outsidePath = path.join(process.cwd(), 'definitely-not-allowed-resume-' + Date.now());

    const summary = (await handler(
      {},
      { projectPath: outsidePath, sessionId: 'sess-1', action: 'continue' },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('error');
    expect(summary.errors.some((e) => e.includes('projectPath rejected'))).toBe(true);
    expect(runChapterChain).not.toHaveBeenCalled();
  });

  it('resume continue 续跑返 paused summary（再次 pause）→ 透传（不持久化，无 chapter_accept）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue({
      status: 'paused',
      pausedStage: 'verdict',
      errors: [],
    });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-1', action: 'continue' },
    )) as { status: string; pausedStage?: string };

    expect(summary.status).toBe('paused');
    expect(summary.pausedStage).toBe('verdict');
    // paused 无 chapter_accept → 不调 acceptChapterCandidate
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
  });

  // ════════════════════════════════════════════════════════════════════════════
  // dogfood R2 #93（P0-2，2026-08-28）：resume 终态 chapter_accept 落盘语义按会话档位分派——
  // suggest/readonly（leader 会话）不直落，envelope 返 UI 进 pendingPatch 人审（mirror write_chapter
  // metadata field_patch 路径）；auto（dogfood stub）保留直落 + chapterPersisted 标记。
  // ════════════════════════════════════════════════════════════════════════════

  /** #93 P0-2 用 fixture：clone 且**剥除 chapterPersisted**——direct 档用例经 handler mutate 共享
   * SUMMARY_OK（flag 粘在 fixture 上），不剥会随 spread 带进 review 档断言串测。 */
  function cleanAcceptSummary(): Record<string, unknown> {
    const { chapterPersisted: _polluted, ...rest } = SUMMARY_OK as Record<string, unknown> & {
      chapterPersisted?: true;
    };
    void _polluted;
    return {
      ...rest,
      chapter_accept: { ...(SUMMARY_OK.chapter_accept as Record<string, unknown>) },
    };
  }

  it('#93 P0-2：resume 终态 accept + suggest 档（leader 会话）→ 不直落，envelope 返 UI 人审（chapterPersisted 缺省 + 零 degrade 文案）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(cleanAcceptSummary());
    getSession.mockReturnValue({ permissionMode: 'suggest' });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-suggest', action: 'continue' },
    )) as {
      chapter_accept?: unknown;
      chapterPersisted?: true;
      errors: string[];
    };

    // review 档：不直落（UI pendingPatch accept 后经既有 acceptChapterCandidateCore 收口）。
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    // envelope 仍在 summary（UI stage pendingPatch 的数据源）+ 未落盘标记缺省。
    expect(summary.chapter_accept).toBeDefined();
    expect(summary.chapterPersisted).toBeUndefined();
    // review 档不加「dogfood IPC 无裁决 UI」degrade 文案（UI PatchReview 就是裁决面）。
    expect(summary.errors.some((e) => e.includes('未落盘'))).toBe(false);
  });

  it('#93 P0-2：resume 终态 accept + auto 档 → 进入 direct 分支但历史非原生 IPC 拒直写盘（fail-closed）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(cleanAcceptSummary());
    getSession.mockReturnValue({ permissionMode: 'auto' });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-auto', action: 'continue' },
    )) as {
      chapterPersisted?: true;
      errors: string[];
    };

    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.chapterPersisted).toBeUndefined();
    expect(summary.errors.some((e) => e.includes('chapter persist failed:'))).toBe(true);
  });

  it('#93 P0-2 check 补：dogfood stub 会话（agentName=chapter-chain-dogfood）+ suggest 档 → 进入 direct 分支且历史非原生 IPC fail-closed', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(cleanAcceptSummary());
    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'chapter-chain-dogfood' });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-stub-suggest', action: 'continue' },
    )) as {
      chapterPersisted?: true;
      errors: string[];
    };

    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.chapterPersisted).toBeUndefined();
    expect(summary.errors.some((e) => e.includes('chapter persist failed:'))).toBe(true);
  });

  it('#93 P0-2：resume 终态 accept 但无 chapter_accept（章映射失败）→ errors 附 skipReason 文案（review 档也告知，UI toast 消费）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue({
      status: 'completed',
      routeDecision: { decision: 'accept_as_truth', reason: 'r' },
      errors: [],
    });
    getSession.mockReturnValue({ permissionMode: 'suggest' });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-skip', action: 'continue' },
    )) as {
      chapter_accept?: unknown;
      errors: string[];
    };

    expect(summary.chapter_accept).toBeUndefined();
    expect(summary.errors.some((e) => e.includes('accept 未持久化'))).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// dogfood R2 #93 追加拍板（2026-08-28）：resume 续链完成 → 链完成事件回注 leader。
// completed 终态 + leader 会话（非 dogfood stub）→ fire-and-forget 调
// runtime.notifyLeaderChainCompleted（失败不影响既有完成路径——resume summary 照常返 UI）。
// ════════════════════════════════════════════════════════════════════════════

describe('closure:resume-chapter-chain 链完成回注 leader（dogfood R2 #93）', () => {
  beforeEach(() => {
    handle.mockReset();
    runChapterChain.mockReset();
    loadProject.mockReset();
    acceptChapterCandidate.mockReset();
    acceptChapterCandidate.mockImplementation(persistIpcFixtureCandidate);
    clearChainSnapshot.mockReset();
    getChainSnapshot.mockReset();
    getSession.mockReset();
    notifyLeaderChainCompleted.mockReset();
    // 默认 settled promise（fire-and-forget 的 Promise.resolve 包裹吃到任何返回形态）。
    notifyLeaderChainCompleted.mockResolvedValue(true);
    logError.mockReset();
    logInfo.mockReset();
    acquireProjectRun.mockClear();
    acquireProjectRun.mockImplementation(() => ({ ok: true, release: releaseLease }));
    releaseLease.mockClear();
    allowPath(TEST_DIR);
  });

  function resumeHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:resume-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  function snapFixture() {
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
  }

  /** #93 P0-2 同款：clone 且剥除 chapterPersisted 污染。 */
  function cleanAcceptSummary(): Record<string, unknown> {
    const { chapterPersisted: _polluted, ...rest } = SUMMARY_OK as Record<string, unknown> & {
      chapterPersisted?: true;
    };
    void _polluted;
    return {
      ...rest,
      chapter_accept: { ...(SUMMARY_OK.chapter_accept as Record<string, unknown>) },
    };
  }

  it('completed + leader 会话（suggest/review 档）→ 回注一次，payload 投影 summary（envelope 待审标记）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(cleanAcceptSummary());
    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'writer' });
    snapFixture();
    const handler = resumeHandler();

    await handler({}, { projectPath: TEST_DIR, sessionId: 'sess-notify-1', action: 'continue' });

    expect(notifyLeaderChainCompleted).toHaveBeenCalledTimes(1);
    const [notifySessionId, payload] = notifyLeaderChainCompleted.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(notifySessionId).toBe('sess-notify-1');
    expect(payload.runId).toBe('run_mock'); // chapter_accept.runId（稳定 run 标识）
    expect(payload.chapterTitle).toBe('第二章 B 城');
    expect(payload.chapterId).toBe('ch_001');
    expect(payload.wordCount).toBe(2800);
    expect(payload.routeDecision).toBe('accept_as_truth');
    expect(payload.routeReason).toBe('正文升级');
    expect(payload.reviewVerdict).toBe('pass');
    // review 档：envelope 在但未落盘 → 待人审标记（chapterPersisted 缺省）。
    expect(payload.acceptPendingReview).toBe(true);
    expect(payload.chapterPersisted).toBeUndefined();
  });

  it('completed + auto 档 leader 会话 → chapterId 直传优先且历史非原生 IPC 不虚报 chapterPersisted', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(cleanAcceptSummary());
    getSession.mockReturnValue({ permissionMode: 'auto', agentName: 'writer' });
    snapFixture();
    const handler = resumeHandler();

    await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-notify-2',
        action: 'continue',
        chapterId: 'ch_direct',
      },
    );

    expect(notifyLeaderChainCompleted).toHaveBeenCalledTimes(1);
    const payload = notifyLeaderChainCompleted.mock.calls[0][1] as Record<string, unknown>;
    expect(payload.chapterPersisted).toBeUndefined();
    expect(payload.acceptPendingReview).toBe(true);
    // input chapterId 直传优先于 chapter_accept.chapterId。
    expect(payload.chapterId).toBe('ch_direct');
  });

  it('dogfood stub 会话（agentName=chapter-chain-dogfood）→ 不回注（无 leader 对话消费面）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(cleanAcceptSummary());
    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'chapter-chain-dogfood' });
    snapFixture();
    const handler = resumeHandler();

    await handler({}, { projectPath: TEST_DIR, sessionId: 'sess-stub-notify', action: 'continue' });

    expect(notifyLeaderChainCompleted).not.toHaveBeenCalled();
  });

  it('非 completed 终态（再次 paused）→ 不回注（下一轮 resume 完成时才回注）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue({ status: 'paused', pausedStage: 'draft', errors: [] });
    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'writer' });
    snapFixture();
    const handler = resumeHandler();

    await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-paused-notify', action: 'continue' },
    );

    expect(notifyLeaderChainCompleted).not.toHaveBeenCalled();
  });

  it('回注 payload 的 runId 回退：无 chapter_accept / storySync → 本次唯一 uuid（幂等守卫降级不炸）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue({
      status: 'completed',
      routeDecision: { decision: 'escalate_user', reason: 'r' },
      errors: [],
    });
    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'writer' });
    snapFixture();
    const handler = resumeHandler();

    await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-notify-fallback', action: 'continue' },
    );

    expect(notifyLeaderChainCompleted).toHaveBeenCalledTimes(1);
    const payload = notifyLeaderChainCompleted.mock.calls[0][1] as {
      runId: string;
      errors?: string[];
    };
    expect(typeof payload.runId).toBe('string');
    expect(payload.runId.length).toBeGreaterThan(0);
    // escalate 无候选 review 档 → errors 转达（leader 汇报如实）。
    expect(payload.errors).toBeDefined();
  });

  it('回注调用失败（rejected）→ fire-and-forget 隔离：handler 照常返 completed summary', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(cleanAcceptSummary());
    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'writer' });
    snapFixture();
    notifyLeaderChainCompleted.mockReset();
    notifyLeaderChainCompleted.mockRejectedValue(new Error('leader busy'));
    const handler = resumeHandler();

    const summary = await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-notify-boom', action: 'continue' },
    );

    // 失败不影响既有完成路径（summary 照常返回；error 哨兵不发）。
    expect(notifyLeaderChainCompleted).toHaveBeenCalledTimes(1);
    expect((summary as { status: string }).status).toBe('completed');
    expect(logError).not.toHaveBeenCalled();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Story 4.3 Step 6：closure:run-chapter-chain / resume-chapter-chain escalate mode-gating
// （auto-trust vs ask，design §3.8）。两入口一致（mirror write_chapter agent 路径）。
// auto-trust（全自动）→ 派裁决器 + 采信 recommendation（accept=落盘 / revise=redo / parse失败=degrade 不假 pass）。
// ask（半自动/微操）→ 4.6 既有 IPC 路径（不派裁决器，degrade 不落盘）。
// ════════════════════════════════════════════════════════════════════════════

describe('closure-chain-ipc escalate mode-gating（Story 4.3 Step 6）', () => {
  beforeEach(() => {
    handle.mockReset();
    runChapterChain.mockReset();
    runAgentWithExplicitSystem.mockReset();
    createSession.mockReset();
    loadProject.mockReset();
    acceptChapterCandidate.mockReset();
    acceptChapterCandidate.mockImplementation(persistIpcFixtureCandidate);
    onFieldEdited.mockReset();
    onFieldEdited.mockImplementation(persistIpcFixtureField);
    clearChainSnapshot.mockReset();
    getChainSnapshot.mockReset();
    getSession.mockReset();
    getSession.mockReturnValue(undefined);
    logError.mockReset();
    logInfo.mockReset();
    // auto-trust 默认：stub parent permissionMode='auto' → escalateMode='auto-trust'
    createSession.mockReturnValue({ id: 'stub-parent-session-1', permissionMode: 'auto' });
    runAgentWithExplicitSystem.mockResolvedValue({ content: '' });
    allowPath(TEST_DIR);
  });

  function chainHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:run-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  function resumeHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:resume-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  const ESCALATE_SUMMARY = {
    status: 'completed',
    routeDecision: { decision: 'escalate_user', reason: 'OOC 灰区' },
    draftText: '正文内容……',
    escalateFindings: [
      { severity: 'block', quote: '林动突然硬气', location: '段1句2', explanation: 'OOC 嫌疑' },
    ],
    chapter_accept: { chapterId: 'ch_001', candidate: { content: '正文…' }, runId: 'run_esc' },
    errors: [],
  };

  /** role-based mock：adjudicator 返 adjudication JSON。 */
  function mockAdjudicator(recommendation: 'accept' | 'revise'): void {
    runAgentWithExplicitSystem.mockImplementation(async (_sid: string, role: string) => {
      if (role === 'adjudicator-agent') {
        return {
          content: JSON.stringify({
            analysis: '硬气是角色弧推进',
            recommendation,
            recommendationReason: recommendation === 'accept' ? '倾向接受' : '倾向改稿',
            options: [
              { label: '改稿', reason: '破坏一致性' },
              { label: '接受为真相', reason: '角色弧推进' },
            ],
          }),
        };
      }
      return { content: '' };
    });
  }

  function arrangeResumeEscalate(
    permissionMode: 'auto' | 'suggest' = 'auto',
    agentName = 'chapter-chain-dogfood',
  ) {
    getSession.mockReturnValue({ permissionMode, agentName });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
  }

  it('legacy auto 标签 + escalate → deriveCheckpointPolicy 恒为 ask（不派裁决器、不静默落盘）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(ESCALATE_SUMMARY);
    mockAdjudicator('accept');
    arrangeResumeEscalate('auto');
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-esc-accept', action: 'continue' },
    )) as { status: string; errors: string[] };

    expect(runAgentWithExplicitSystem.mock.calls.some((c) => c[1] === 'adjudicator-agent')).toBe(
      false,
    );
    expect(summary.errors.some((e) => e.includes('chapter_accept 候选未落盘'))).toBe(true);
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(runChapterChain).toHaveBeenCalledTimes(1);
  });

  it('legacy auto 标签 + escalate（即使 mock 裁决器为 revise）→ ask 档不自动 redo 重跑', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValueOnce(ESCALATE_SUMMARY);
    mockAdjudicator('revise');
    arrangeResumeEscalate('auto');
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-esc-revise', action: 'continue' },
    )) as { status: string; errors: string[] };

    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.status).toBe('completed');
    expect(summary.errors.some((e) => e.includes('chapter_accept 候选未落盘'))).toBe(true);
  });

  it('W1a escalate-pause（status=paused）+ legacy auto 标签 → ask 档保留暂停现场不自动续跑', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    const PAUSED_ESCALATE_SUMMARY = {
      ...ESCALATE_SUMMARY,
      status: 'paused',
      chapter_accept: undefined,
      errors: [],
    };
    runChapterChain.mockResolvedValueOnce(PAUSED_ESCALATE_SUMMARY);
    mockAdjudicator('accept');
    arrangeResumeEscalate('auto');
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-esc-paused', action: 'continue' },
    )) as { status: string; errors: string[] };

    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.status).toBe('paused');
  });

  it('W1a escalate-pause + execution 档 → escalateMode 恒 ask（保留暂停不自动续跑、不假 pass 不落盘）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValueOnce({
      ...ESCALATE_SUMMARY,
      status: 'paused',
      chapter_accept: undefined,
      errors: [],
    });
    mockAdjudicator('accept');
    getSession.mockReturnValue({ permissionMode: 'execution', agentName: 'chapter-chain-dogfood' });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-esc-boom', action: 'continue' },
    )) as { status: string; errors: string[] };

    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.status).toBe('paused');
    const opts = runChapterChain.mock.calls[0][2] as {
      mode?: { escalateMode?: string; continueLocalRevisions?: boolean };
    };
    expect(opts.mode?.escalateMode).toBe('ask');
    expect(opts.mode?.continueLocalRevisions).toBe(true);
  });

  it('auto-trust + 裁决器 parse 失败 → degrade 不落盘（不假 pass，degrade 4.6 路径）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(ESCALATE_SUMMARY);
    runAgentWithExplicitSystem.mockImplementation(async (_sid: string, role: string) => {
      if (role === 'adjudicator-agent') return { content: ' 无法 parse 的裁决器内容 ' };
      return { content: '' };
    });
    arrangeResumeEscalate('auto');
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-esc-parsefail', action: 'continue' },
    )) as { errors: string[] };

    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.errors.some((e) => e.includes('chapter_accept 候选未落盘'))).toBe(true);
    expect(runChapterChain).toHaveBeenCalledTimes(1);
  });

  it('ask 模式（suggest stub）+ escalate → 4.6 既有 IPC 路径不动（不派裁决器，不落盘，degrade 文案）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(ESCALATE_SUMMARY);
    mockAdjudicator('accept');
    arrangeResumeEscalate('suggest', 'chapter-chain-dogfood');
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-esc-ask', action: 'continue' },
    )) as { errors: string[] };

    const adjudicatorCall = runAgentWithExplicitSystem.mock.calls.find(
      (c) => c[1] === 'adjudicator-agent',
    );
    expect(adjudicatorCall).toBeUndefined();
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.errors.some((e) => e.includes('chapter_accept 候选未落盘'))).toBe(true);
    expect(runChapterChain).toHaveBeenCalledTimes(1);
  });

  it('resume-chapter-chain legacy auto 标签不提升为 auto-trust（escalateMode 恒为 ask）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue(ESCALATE_SUMMARY);
    mockAdjudicator('accept');
    getSession.mockReturnValue({ permissionMode: 'auto' });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-auto', action: 'continue' },
    )) as { errors: string[] };

    expect(runAgentWithExplicitSystem.mock.calls.some((c) => c[1] === 'adjudicator-agent')).toBe(
      false,
    );
    expect(summary.errors.some((e) => e.includes('chapter_accept 候选未落盘'))).toBe(true);
    const redoOpts = runChapterChain.mock.calls[0][2] as { mode?: { escalateMode?: string } };
    expect(redoOpts.mode?.escalateMode).toBe('ask');
  });

  // ── Story 2.2 WP-E（CR-08-16-201）：resume 终态 story-sync 反哺消费 ──
  // suggest 档链段必在 draft pause → 终态提取只经 resume IPC 回落盘点；不消费 = 缺省档补丁静默丢弃。

  it.each(['discussion', 'legacy-label', 'malformed-execution'] as const)(
    'legacy resume refuses %s authority before starting a fresh chain',
    async (kind) => {
      getSession.mockReturnValue({ permissionMode: 'auto' });
      getChainSnapshot.mockReturnValue({
        runId: 'historical',
        completedNodes: [],
        artifacts: {
          chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Historical only' } },
        },
      });
      readWorkbenchAuthority.mockResolvedValue(
        kind === 'discussion'
          ? {
              version: 1,
              revision: 0,
              workId: 'owned-work',
              sessionId: 'historical-session',
              state: 'discussion',
            }
          : kind === 'legacy-label'
            ? { state: 'auto' }
            : {
                version: 1,
                revision: 2,
                workId: 'owned-work',
                sessionId: 'historical-session',
                state: 'execution',
              },
      );
      const result = (await resumeHandler()(
        {},
        { projectPath: TEST_DIR, sessionId: 'historical-session', action: 'continue' },
      )) as import('@closure/shared-contracts').RunChapterChainSummary;
      expect(result.status).toBe('error');
      expect(result.errors.join(' ')).toContain(
        'workbench-legacy-resume-execution-authority-required',
      );
      expect(runChapterChain).not.toHaveBeenCalled();
      expect(onFieldEdited).not.toHaveBeenCalled();
    },
  );

  it('resume 终态（accept + suggest 档）→ storySync output 归档为 native draft', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue({
      ...SUMMARY_OK,
      storySync: {
        runId: 'run_mock',
        chapterId: 'ch_001',
        summary: '提取新规则',
        patches: [
          {
            field: 'world_setting',
            action: 'merge',
            data: { newRule: '禁飞区' },
            fieldVersion: 0,
            generatedBy: 'story-sync-agent',
          },
        ],
      },
    });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
    getSession.mockReturnValue({ permissionMode: 'suggest' });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-suggest', action: 'continue' },
    )) as {
      storySyncDraft?: import('@closure/shared-contracts').WorkbenchDraftRef;
      storySyncReview?: { note: string; patches: Array<{ field: string; generatedBy: string }> };
      storySyncLanded?: unknown;
    };

    expect(summary.storySyncLanded).toBeUndefined();
    expect(summary.storySyncReview).toBeUndefined();
    expect(summary.storySyncDraft).toEqual({
      sessionId: 'real-native-archive',
      draftId: 'legacy-review:1',
      version: 1,
    });
    expect(archiveLegacyReview).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run_mock',
        chapterId: 'ch_001',
        originSessionId: 'sess-suggest',
        content: expect.objectContaining({
          producerOutput: expect.objectContaining({ summary: '提取新规则' }),
        }),
      }),
    );
    expect(onFieldEdited).not.toHaveBeenCalled();
  });

  it('resume 终态（accept + auto 档）→ legacy label 同样只归档 native draft', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue({
      ...SUMMARY_OK,
      storySync: {
        runId: 'run_mock',
        chapterId: 'ch_001',
        summary: '提取新规则',
        patches: [
          {
            field: 'world_setting',
            action: 'merge',
            data: { newRule: '禁飞区' },
            fieldVersion: 0,
            generatedBy: 'story-sync-agent',
          },
        ],
      },
    });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
    getSession.mockReturnValue({ permissionMode: 'auto' });
    onFieldEdited.mockClear();
    onFieldEdited.mockImplementation(persistIpcFixtureField);
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-auto2', action: 'continue' },
    )) as {
      storySyncLanded?: { note: string; fields: string[] };
      storySyncDraft?: import('@closure/shared-contracts').WorkbenchDraftRef;
      storySyncReview?: unknown;
    };

    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(summary.storySyncReview).toBeUndefined();
    expect(summary.storySyncLanded).toBeUndefined();
    expect(summary.storySyncDraft).toEqual({
      sessionId: 'real-native-archive',
      draftId: 'legacy-review:1',
      version: 1,
    });
  });

  it('resume 再 pause（下一 checkpoint）→ 不消费（等下一轮 resume 终态）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockResolvedValue({
      status: 'paused',
      pausedStage: 'verdict',
      errors: [],
      storySync: {
        runId: 'run_mock',
        chapterId: 'ch_001',
        summary: '提取新规则',
        patches: [
          {
            field: 'world_setting',
            action: 'merge',
            data: { newRule: '禁飞区' },
            fieldVersion: 0,
            generatedBy: 'story-sync-agent',
          },
        ],
      },
    });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
    getSession.mockReturnValue({ permissionMode: 'readonly' });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-ro', action: 'continue' },
    )) as {
      storySyncReview?: unknown;
      storySyncLanded?: unknown;
    };

    expect(summary.storySyncReview).toBeUndefined();
    expect(summary.storySyncLanded).toBeUndefined();
    expect(onFieldEdited).not.toHaveBeenCalled();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Story 7.1 Route 1：closure:compile-revision-intent handler（B trigger 选区指挥精修）
// ════════════════════════════════════════════════════════════════════════════

describe('closure:compile-revision-intent handler（Story 7.1 Route 1）', () => {
  beforeEach(() => {
    handle.mockReset();
    runChapterChain.mockReset();
    runAgentWithExplicitSystem.mockReset();
    createSession.mockReset();
    loadProject.mockReset();
    acceptChapterCandidate.mockReset();
    clearChainSnapshot.mockReset();
    getChainSnapshot.mockReset();
    getSession.mockReset();
    getSession.mockReturnValue(undefined);
    logError.mockReset();
    logInfo.mockReset();
    // dogfood R2 #90：warn / runtime 形态开关复位（分因观测用例间不串扰）。
    logWarn.mockReset();
    runtimeShape.noExplicitSystem = false;
    createSession.mockReturnValue({ id: 'stub-parent-session-1' });
    allowPath(TEST_DIR);
  });

  function compileHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(
      ([channel]) => channel === 'closure:compile-revision-intent',
    );
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  // BMad CR F2：GOOD_INTENT 不含 scope（LLM 不产 anchor）——scope.anchor 由 IPC buildSelectionAnchor 构造。
  const GOOD_INTENT = {
    change: { summary: '战斗改紧张点' },
    lockedItems: [{ field: '角色性格', authority: 'hard' as const, evidence: '别动角色性格' }],
    rationale: { source: 'user-directive' as const, note: '用户选段指挥' },
    provenance: {
      rawUserInstruction: '这段战斗改紧张点，别动角色性格',
      compilerNote: '锁定角色性格',
    },
  };

  it('revision-optimizer 返合法 RevisionIntent → IPC 构 scope.anchor → 返 { intent }（F2）', async () => {
    runAgentWithExplicitSystem.mockResolvedValue({ content: JSON.stringify(GOOD_INTENT) });
    const handler = compileHandler();

    const result = (await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-1',
        selectedPassage: '战斗开始了',
        userInstruction: '这段战斗改紧张点，别动角色性格',
        selectionFrom: 3,
        selectionTo: 8,
        draftText: '前文。战斗开始了。后文。',
      },
    )) as {
      intent: {
        change: { summary: string };
        scope?: {
          anchor: {
            quote: string;
            prefix: string;
            suffix: string;
            rangeHint: { from: number; to: number };
          };
        };
      } | null;
    };

    expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(1);
    const [, role, vars, opts] = runAgentWithExplicitSystem.mock.calls[0];
    expect(role).toBe('revision-optimizer-agent');
    // allowedTools 收窄只读检索集合（包含统一检索工具与 query_story）。
    expect(opts?.allowedTools).toContain('query_story');
    // vars 渲染 selectedPassage + userInstruction。
    expect(vars).toMatchObject({
      selectedPassage: '战斗开始了',
      userInstruction: '这段战斗改紧张点，别动角色性格',
    });
    expect(result.intent).not.toBeNull();
    expect(result.intent!.change.summary).toBe('战斗改紧张点');
    // F2：IPC 纯代码构 scope.anchor（quote + prefix/suffix 切片 + rangeHint from/to）。
    expect(result.intent!.scope?.anchor.quote).toBe('战斗开始了');
    expect(result.intent!.scope?.anchor.rangeHint).toEqual({ from: 3, to: 8 });
    expect(result.intent!.scope!.anchor.prefix).toContain('前文。'); // slice(3-N, 3)
    expect(result.intent!.scope!.anchor.suffix).toContain('。后文'); // slice(8, 8+N)
  });

  // ── dogfood R2 #90：编译失败分因观测（此前三因混一句「optimizer 不可用 / dispatch 失败 / parse 失败」
  //    + parse 失败 raw 无处可查——用户实碰后无法归因）。三分因 error 文本各一测 + parse 失败 warn 落截断 raw。 ──

  it('#90：runtime 无 runAgentWithExplicitSystem 方法 → 不可用分因文案（不混三因）', async () => {
    runtimeShape.noExplicitSystem = true;
    const handler = compileHandler();

    const result = (await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-1',
        selectedPassage: '战斗开始了',
        userInstruction: '改紧张',
        selectionFrom: 0,
        selectionTo: 5,
        draftText: '战斗开始了。后文。',
      },
    )) as { intent: null; error?: string };

    expect(result.intent).toBeNull();
    expect(result.error).toContain('revision-optimizer 不可用');
    // 分因文案不含另两因（不再三因混一句）
    expect(result.error).not.toContain('派发失败');
    expect(result.error).not.toContain('RevisionIntent 结构');
    expect(runAgentWithExplicitSystem).not.toHaveBeenCalled(); // 方法缺在 dispatch 前
  });

  it('#90：runAgentWithExplicitSystem 抛错 → dispatch 失败分因文案含 err.message 摘要', async () => {
    runAgentWithExplicitSystem.mockRejectedValue(new Error('LLM provider timeout'));
    const handler = compileHandler();

    const result = (await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-1',
        selectedPassage: '战斗开始了',
        userInstruction: '改紧张',
        selectionFrom: 0,
        selectionTo: 5,
        draftText: '战斗开始了。后文。',
      },
    )) as { intent: null; error?: string };

    expect(result.intent).toBeNull();
    expect(result.error).toContain('派发失败');
    expect(result.error).toContain('LLM provider timeout'); // err.message 摘要进文案
    expect(result.error).not.toContain('RevisionIntent 结构'); // 分因不混
  });

  it('#90：optimizer 返超长不合法内容 → parse 失败分因文案（指向日志）+ warn 落截断 raw + contentLength', async () => {
    // 超截断上限（2000）的不合法内容——同测「分类文案」与「raw 截断记日志」两面。
    const badContent = `无法 parse 的内容 ${'x'.repeat(2600)}`;
    runAgentWithExplicitSystem.mockResolvedValue({ content: badContent });
    const handler = compileHandler();

    const result = (await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-1',
        selectedPassage: '战斗开始了',
        userInstruction: '改紧张',
        selectionFrom: 0,
        selectionTo: 5,
        draftText: '战斗开始了。后文。',
      },
    )) as { intent: null; error?: string };

    expect(result.intent).toBeNull();
    // 分因文案：输出不符合结构 + 原文长度 + 指向日志（可自诊归因）
    expect(result.error).toContain('不符合 RevisionIntent 结构');
    expect(result.error).toContain(String(badContent.length));
    expect(result.error).toContain('日志');
    expect(result.error).not.toContain('派发失败');
    // 观测面：warn 落截断 raw（≤2000 字防日志分岔）+ contentLength 全长
    expect(logWarn).toHaveBeenCalledTimes(1);
    const payload = logWarn.mock.calls[0][0] as {
      contentLength: number;
      raw: string;
      sessionId: string;
    };
    expect(payload.contentLength).toBe(badContent.length);
    expect(payload.raw).toHaveLength(2000);
    expect(payload.raw.startsWith('无法 parse 的内容 ')).toBe(true); // 截的是头部（保现场）
    expect(payload.sessionId).toBe('sess-1');
  });

  it('Zod 拒（缺 selectedPassage）→ { intent: null, error 含 path }', async () => {
    const handler = compileHandler();

    const result = (await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-1',
        userInstruction: '改紧张',
      },
    )) as { intent: null; error?: string };

    expect(runAgentWithExplicitSystem).not.toHaveBeenCalled(); // schema 拒前不派发
    expect(result.intent).toBeNull();
    expect(result.error).toContain('selectedPassage');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// dogfood T1 Stage 6（design §4）：链事件透传——registerClosureChainIpc(getWin) 后
// runChapterChain options.emitChainEvent 把 chain-delta / chain-node-done 经
// agent:stream-event 广播（载荷 {...event, sessionId, projectPath}，mirror agentIpc sendEvent）。
// ════════════════════════════════════════════════════════════════════════════

describe('closure:run-chapter-chain 链事件透传（dogfood T1 Stage 6）', () => {
  let send: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    handle.mockReset();
    runChapterChain.mockReset();
    runAgentWithExplicitSystem.mockReset();
    createSession.mockReset();
    loadProject.mockReset();
    acceptChapterCandidate.mockReset();
    acceptChapterCandidate.mockImplementation(persistIpcFixtureCandidate);
    onFieldEdited.mockReset();
    onFieldEdited.mockImplementation(persistIpcFixtureField);
    clearChainSnapshot.mockReset();
    getChainSnapshot.mockReset();
    getSession.mockReset();
    getSession.mockReturnValue(undefined);
    logError.mockReset();
    logInfo.mockReset();
    createSession.mockReturnValue({ id: 'stub-parent-session-1', permissionMode: 'suggest' });
    runAgentWithExplicitSystem.mockResolvedValue({ content: '' });
    acquireProjectRun.mockClear();
    acquireProjectRun.mockImplementation(() => ({ ok: true, release: releaseLease }));
    releaseLease.mockClear();
    allowPath(TEST_DIR);
    send = vi.fn();
  });

  function chainHandlerWithWin(getWin: (() => unknown) | undefined) {
    registerClosureChainIpc(getWin as never, defaultCaptureProject as never);
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:run-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  function resumeHandlerWithWin(getWin: (() => unknown) | undefined) {
    registerClosureChainIpc(getWin as never);
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:resume-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  it('getWin 在 → runManualChapter emit 经 agent:stream-event 广播（chain-delta 载荷含 sessionId=stub parent + projectPath）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    getChainSnapshot.mockReturnValue({
      runId: 'run_stream_1',
      status: 'completed',
      currentNodeId: null,
      projectPath: TEST_DIR,
      completedNodes: ['draft-writer-agent'],
      pendingNodes: [],
      artifacts: {},
      errors: [],
    });
    runManualChapter.mockImplementation(
      async (
        _prepared: unknown,
        _sig: unknown,
        _assertCurrent: unknown,
        emit?: (e: unknown) => void,
      ) => {
        emit?.({
          type: 'chain-delta',
          data: {
            nodeId: 'draft-writer-agent',
            role: 'draft-writer-agent',
            phase: 'writing',
            messageId: 'm1',
            delta: '正文片段',
            seq: 0,
          },
        });
        emit?.({
          type: 'chain-node-done',
          data: { nodeId: 'brief-compiler-node', status: 'done' },
        });
        return {
          title: 'manual chapter',
          output: 'ok',
          metadata: { type: 'workbench-chapter-landed', applied: true },
        };
      },
    );
    const handler = chainHandlerWithWin(() => ({ webContents: { send } }));

    const summary = (await handler(
      {},
      {
        actionId: 'act-stream-1',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    )) as { status: string };
    expect(summary.status).toBe('completed');

    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith('agent:stream-event', {
      type: 'chain-delta',
      data: {
        nodeId: 'draft-writer-agent',
        role: 'draft-writer-agent',
        phase: 'writing',
        messageId: 'm1',
        delta: '正文片段',
        seq: 0,
      },
      sessionId: 'stub-parent-session-1',
      projectPath: TEST_DIR,
    });
    expect(send).toHaveBeenLastCalledWith('agent:stream-event', {
      type: 'chain-node-done',
      data: { nodeId: 'brief-compiler-node', status: 'done' },
      sessionId: 'stub-parent-session-1',
      projectPath: TEST_DIR,
    });
  });

  it('getWin 缺省（旧调用形态）→ runManualChapter emit 缺省（零事件零回归）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    const handler = chainHandlerWithWin(undefined);

    await handler(
      {},
      {
        actionId: 'act-stream-2',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    );

    expect(runManualChapter.mock.calls[0][3]).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('窗口已关（getWin 返 null）→ 发射不抛（handler 照常返 summary，mirror agentIpc 窗口关闭守卫）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    getChainSnapshot.mockReturnValue({
      runId: 'run_stream_null',
      status: 'completed',
      currentNodeId: null,
      projectPath: TEST_DIR,
      completedNodes: [],
      pendingNodes: [],
      artifacts: {},
      errors: [],
    });
    runManualChapter.mockImplementation(
      async (
        _prepared: unknown,
        _sig: unknown,
        _assertCurrent: unknown,
        emit?: (e: unknown) => void,
      ) => {
        emit?.({
          type: 'chain-delta',
          data: { nodeId: 'n', role: 'r', messageId: 'm', delta: 'd', seq: 0 },
        });
        return {
          title: 'manual chapter',
          output: 'ok',
          metadata: { type: 'workbench-chapter-landed', applied: true },
        };
      },
    );
    const handler = chainHandlerWithWin(() => null);

    const summary = (await handler(
      {},
      {
        actionId: 'act-stream-3',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    )) as { status: string };
    expect(summary.status).toBe('completed');
  });

  it('resume 入口同样透传：emitChainEvent 广播 sessionId = 输入 sessionId（redo 重跑照流）', async () => {
    // resume handler loadProject（onAccept 闭包数据）——缺 doc 会 error 早退。
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockImplementation(
      async (_sid: string, _art: unknown, options: { emitChainEvent?: (e: unknown) => void }) => {
        options.emitChainEvent?.({
          type: 'chain-delta',
          data: {
            nodeId: 'draft-writer-agent',
            role: 'draft-writer-agent',
            messageId: 'm2',
            delta: '改稿片段',
            seq: 1,
          },
        });
        return { ...SUMMARY_OK, status: 'completed' };
      },
    );
    getChainSnapshot.mockReturnValue({
      completedNodes: ['brief-compiler-node', 'draft-writer-agent'],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
    const handler = resumeHandlerWithWin(() => ({ webContents: { send } }));

    await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'leader-session-9', action: 'redo', feedback: '改紧张' },
    );

    expect(send).toHaveBeenCalledWith('agent:stream-event', {
      type: 'chain-delta',
      data: {
        nodeId: 'draft-writer-agent',
        role: 'draft-writer-agent',
        messageId: 'm2',
        delta: '改稿片段',
        seq: 1,
      },
      sessionId: 'leader-session-9',
      projectPath: TEST_DIR,
    });
  });

  // dogfood T1 check：硬 throw 路径（runChain 外围 infra 失败，非 ChainAbortedError——
  // agent 侧 runChapterChain 只对 abort 补发哨兵）无终态帧且链车道无 done 事件兜底——
  // IPC catch 必须补发 error 哨兵，否则 UI 链卡 + agentRunStates 永久挂 running
  // （isProjectRunActive 全项目闸死）。
  it('run 入口 runManualChapter 硬 throw → 返 recovery + 补发 error 哨兵终态帧', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runManualChapter.mockRejectedValue(new Error('dispatch infra failure'));
    const handler = chainHandlerWithWin(() => ({ webContents: { send } }));

    const result = (await handler(
      {},
      {
        actionId: 'act-stream-err',
        projectPath: TEST_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    )) as { status: string };
    expect(result.status).toBe('recovery');
    expect(send).toHaveBeenCalledWith('agent:stream-event', {
      type: 'chain-node-done',
      data: { nodeId: '__chain_run__', status: 'error' },
      sessionId: 'stub-parent-session-1',
      projectPath: TEST_DIR,
    });
  });

  it('resume 入口 runChapterChain 硬 throw → 同款 error 哨兵（resume 车道无 done 兜底）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    runChapterChain.mockRejectedValue(new Error('resume infra failure'));
    getChainSnapshot.mockReturnValue({
      completedNodes: ['brief-compiler-node'],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
    const handler = resumeHandlerWithWin(() => ({ webContents: { send } }));

    const result = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'leader-session-9', action: 'continue' },
    )) as { status: string };
    expect(result.status).toBe('error');
    expect(send).toHaveBeenCalledWith('agent:stream-event', {
      type: 'chain-node-done',
      data: { nodeId: '__chain_run__', status: 'error' },
      sessionId: 'leader-session-9',
      projectPath: TEST_DIR,
    });
  });

  // dogfood T1 CR-T1-052：resume abort 分支在 emitChainEvent 构造前 return——零链事件会让
  // UI 链卡停在 paused 僵尸态（finalizeChainRun 见 paused 早退，永无终态）。补发 aborted 哨兵。
  it('resume abort（确有 paused 链被清）→ 补发 aborted 哨兵终态帧（UI 链卡出 paused 僵尸态）', async () => {
    clearChainSnapshot.mockReturnValue(true);
    const handler = resumeHandlerWithWin(() => ({ webContents: { send } }));

    const result = await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'leader-session-9', action: 'abort' },
    );
    expect(result).toEqual({ status: 'aborted', errors: [] });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('agent:stream-event', {
      type: 'chain-node-done',
      data: { nodeId: '__chain_run__', status: 'aborted' },
      sessionId: 'leader-session-9',
      projectPath: TEST_DIR,
    });
  });

  it('resume abort 无 paused 链（cleared=false）→ 零链事件（不误翻既有链态）', async () => {
    clearChainSnapshot.mockReturnValue(false);
    const handler = resumeHandlerWithWin(() => ({ webContents: { send } }));

    const result = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'leader-session-9', action: 'abort' },
    )) as { status: string; errors: string[] };
    expect(result.status).toBe('aborted');
    expect(result.errors).toHaveLength(1); // 'no paused chain to abort' 告知
    expect(send).not.toHaveBeenCalled();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 风格卡片 MVP CR-026（08-28 BMad CR auditor#3）：IPC 写章入口 style_context 注入。
// 验：有卡（settings/style.md 存在）→ initialArtifacts['style_context'] 含全量版编译
//     （① 声音画像 + ⑬ fenced 节选），与 leader write_chapter 路径同口径（agent 包
//     readStyleCardBody + buildStyleContext 单源真导入）；无卡 → 不注入该 key（零回归）。
// style_context_brief 恒不注入——planner 派发侧（dispatch-planners）现读现编非链内
// artifact（CR-006 同判）。
// ════════════════════════════════════════════════════════════════════════════

describe('closure:run-chapter-chain style_context 注入（风格卡 CR-026）', () => {
  const WITH_STYLE_DIR = path.join(TEST_DIR, 'cr026-with-style');
  const NO_STYLE_DIR = path.join(TEST_DIR, 'cr026-no-style');

  beforeAll(() => {
    mkdirSync(path.join(WITH_STYLE_DIR, 'settings'), { recursive: true });
    writeFileSync(
      path.join(WITH_STYLE_DIR, 'settings', 'style.md'),
      [
        '# 风格卡片',
        '',
        '## ① 声音画像',
        '',
        '叙述者冷静克制，带一点温柔的讽刺；对读者像老友谈天。',
        '',
        '## ⑬ 节选（few-shot 原文范本）',
        '',
        '```text',
        '夜色压下来，他数着窗外的灯。一盏、两盏——第三盏灭了。',
        '```',
        '',
      ].join('\n'),
      'utf-8',
    );
  });
  afterAll(() => {
    rmBestEffort(WITH_STYLE_DIR);
    rmBestEffort(NO_STYLE_DIR);
  });

  beforeEach(() => {
    handle.mockReset();
    runChapterChain.mockReset();
    runAgentWithExplicitSystem.mockReset();
    createSession.mockReset();
    loadProject.mockReset();
    acceptChapterCandidate.mockReset();
    acceptChapterCandidate.mockImplementation(persistIpcFixtureCandidate);
    clearChainSnapshot.mockReset();
    getChainSnapshot.mockReset();
    getSession.mockReset();
    getSession.mockReturnValue(undefined);
    logError.mockReset();
    logInfo.mockReset();
    createSession.mockReturnValue({ id: 'stub-parent-session-1' });
    runAgentWithExplicitSystem.mockResolvedValue({ content: '' });
    acquireProjectRun.mockClear();
    acquireProjectRun.mockImplementation(() => ({ ok: true, release: releaseLease }));
    releaseLease.mockClear();
    allowPath(TEST_DIR);
  });

  function chainHandler() {
    registerClosureChainIpc(undefined, defaultCaptureProject as never);
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:run-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  it('CR-026：有卡项目 → 原生 manual-chapter 通道透传精确项目目录给 prepareNativeManualChapter/runManualChapter', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    const handler = chainHandler();

    await handler(
      {},
      {
        actionId: 'act-style-with',
        projectPath: WITH_STYLE_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    );

    expect(prepareNativeManualChapter).toHaveBeenCalledTimes(1);
    expect(prepareNativeManualChapter.mock.calls[0][0].request.projectPath).toBe(WITH_STYLE_DIR);
    expect(existsSync(path.join(WITH_STYLE_DIR, 'settings', 'style.md'))).toBe(true);
    expect(runManualChapter).toHaveBeenCalledTimes(1);
  });

  it('CR-026：无卡项目 → 原生 manual-chapter 通道正常透传无卡项目目录（零回归）', async () => {
    loadProject.mockReturnValue(DOC_FIXTURE);
    const handler = chainHandler();

    await handler(
      {},
      {
        actionId: 'act-style-none',
        projectPath: NO_STYLE_DIR,
        episodeId: 'ep1',
        chapterBrief: { goal: 'g' },
      },
    );

    expect(prepareNativeManualChapter).toHaveBeenCalledTimes(1);
    expect(prepareNativeManualChapter.mock.calls[0][0].request.projectPath).toBe(NO_STYLE_DIR);
    expect(existsSync(path.join(NO_STYLE_DIR, 'settings', 'style.md'))).toBe(false);
    expect(runManualChapter).toHaveBeenCalledTimes(1);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// dogfood R2 #107 / R1.1：no-chapter 链侧自动建章（run/resume 两车道 + 模式门 + direct 容忍注册滞后）。
//
// novel.chapters 出生源 = chapters/*.md 磁盘派生（renderer 闭环）——首章未建时链 accept 的
// chapterId 映射恒 no-chapter。修法 = persistChapterAcceptIfNeeded 前置判定（planAutoCreateChapter
// 单源）→ 经 chapterWriteHandler（partial mock）建文件 + 补产 chapter_accept envelope：
// - run 车道（恒 direct，#93 拍板）→ 全文（frontmatter order + 标题 + 正文=采信稿）；
// - resume 车道 review 档（suggest/readonly leader）→ 骨架（无正文——正文走 envelope 人审）；
// - direct 建后 acceptChapterCandidate 因注册滞后 throw → 容忍（文件即落点，chapterPersisted=true）。
// ════════════════════════════════════════════════════════════════════════════

describe('closure-chain-ipc #107 no-chapter 自动建章（R1.1 两车道）', () => {
  /** #107 fixture：DOC_FIXTURE + episode_outlines + 空 novel.chapters（首章冷启动形态）。 */
  const DOC_NO_CHAPTER = {
    ...DOC_FIXTURE,
    episode_outlines: [{ id: 'ep1', index: 0, title: '开篇' }],
    novel: { chapters: [] },
  };

  const DRAFT_TITLE = '挖出来的是什么';
  const DRAFT_TEXT = '正文内容……（采信稿全文）';
  const STEM = `第01章-${DRAFT_TITLE}`;
  const FULL_FILE = `---\norder: 0\n---\n\n# ${DRAFT_TITLE}\n\n${DRAFT_TEXT}`;
  const SKELETON_FILE = `---\norder: 0\n---\n\n# ${DRAFT_TITLE}\n`;

  /** runChapterChain mock：调 options.onAccept（novel.chapters 空 → no-chapter skip，闭包捕获）+ 返无 chapter_accept 的 summary。 */
  function mockChainNoChapterSkip(): void {
    runChapterChain.mockImplementation(
      async (
        _sid: string,
        _arts: unknown,
        opts: {
          onAccept?: (
            snap: { runId: string; artifacts: Record<string, unknown> },
            c: { nowISO: string },
          ) => unknown;
        },
      ) => {
        opts.onAccept?.(
          {
            runId: 'run_107_shell',
            artifacts: {
              'draft.initial': { title: DRAFT_TITLE, text: DRAFT_TEXT, wordCount: 2876 },
              route_decision: { decision: 'accept_as_truth', reason: '正文升级', deviation: true },
            },
          },
          { nowISO: '2026-08-30T00:00:00.000Z' },
        );
        return {
          status: 'completed',
          routeDecision: { decision: 'accept_as_truth', reason: '正文升级', deviation: true },
          draftTitle: DRAFT_TITLE,
          draftWordCount: 2876,
          draftText: DRAFT_TEXT,
          errors: [],
          // chapter_accept 缺省（onAccept skip 了 no-chapter）。
        };
      },
    );
  }

  beforeEach(() => {
    handle.mockReset();
    runChapterChain.mockReset();
    runAgentWithExplicitSystem.mockReset();
    createSession.mockReset();
    loadProject.mockReset();
    acceptChapterCandidate.mockReset();
    acceptChapterCandidate.mockImplementation(persistIpcFixtureCandidate);
    onFieldEdited.mockReset();
    onFieldEdited.mockImplementation(persistIpcFixtureField);
    clearChainSnapshot.mockReset();
    getChainSnapshot.mockReset();
    getSession.mockReset();
    getSession.mockReturnValue(undefined);
    logError.mockReset();
    logInfo.mockReset();
    logWarn.mockReset();
    chapterWriteHandler.mockReset();
    chapterWriteHandler.mockImplementation(
      async (
        ctx: Parameters<
          typeof import('../main/ipc/toolHandlers/chapterHandlers').chapterWriteHandler
        >[0],
      ) => {
        const actual = await vi.importActual<
          typeof import('../main/ipc/toolHandlers/chapterHandlers')
        >('../main/ipc/toolHandlers/chapterHandlers');
        const result = await actual.chapterWriteHandler(ctx);
        return result;
      },
    );
    createSession.mockReturnValue({ id: 'stub-parent-session-1' });
    runAgentWithExplicitSystem.mockResolvedValue({ content: '' });
    notifyLeaderChainCompleted.mockReset();
    acquireProjectRun.mockClear();
    acquireProjectRun.mockImplementation(() => ({ ok: true, release: releaseLease }));
    releaseLease.mockClear();
    allowPath(TEST_DIR);
  });

  function chainHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:run-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  function resumeHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:resume-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  function arrangeDirectResume(sessionId = 'stub-parent-session-1', episodeId = 'ep1'): void {
    getSession.mockReturnValue({ permissionMode: 'auto', agentName: 'chapter-chain-dogfood' });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId, brief: { goal: 'g' } } },
    });
    void sessionId;
  }

  function expectFailClosedAutoCreate(summary: {
    chapter_accept?: unknown;
    chapterPersisted?: true;
    errors: string[];
  }): void {
    expect(chapterWriteHandler).not.toHaveBeenCalled();
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.chapter_accept).toBeUndefined();
    expect(summary.chapterPersisted).toBeUndefined();
    expect(existsSync(path.join(TEST_DIR, 'chapters', `${STEM}.md`))).toBe(false);
    expect(
      logWarn.mock.calls.some((call) =>
        JSON.stringify(call).includes('native-chapter-parent-original-unavailable'),
      ),
    ).toBe(true);
    expect(summary.errors.join('\n')).toContain('accept 未持久化');
  }

  it('direct 车道：无原生父 write_chapter occurrence 时 #107 自动建章 fail-closed 拒写盘并维持告警', async () => {
    loadProject.mockReturnValue(DOC_NO_CHAPTER);
    mockChainNoChapterSkip();
    arrangeDirectResume();
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'stub-parent-session-1', action: 'continue' },
    )) as {
      chapter_accept?: unknown;
      chapterPersisted?: true;
      errors: string[];
    };

    expectFailClosedAutoCreate(summary);
  });

  it('direct 车道：历史非原生 IPC 拒收 #107 自动建章 → 零文件创建、无 chapterPersisted、无 persist failed', async () => {
    loadProject.mockReturnValue(DOC_NO_CHAPTER);
    mockChainNoChapterSkip();
    arrangeDirectResume();
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'stub-parent-session-1', action: 'continue' },
    )) as {
      chapter_accept?: unknown;
      chapterPersisted?: true;
      errors: string[];
    };

    expectFailClosedAutoCreate(summary);
    expect(summary.errors.join('\n')).not.toContain('chapter persist failed');
  });

  it('resume 车道 review（suggest leader 会话）：无原生父 occurrence 时同样 fail-closed 不写骨架并维持告警', async () => {
    loadProject.mockReturnValue(DOC_NO_CHAPTER);
    mockChainNoChapterSkip();
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'leader-agent' });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'leader-sess-1', action: 'continue' },
    )) as {
      chapter_accept?: unknown;
      chapterPersisted?: true;
      errors: string[];
    };

    expectFailClosedAutoCreate(summary);
  });

  it('resume 车道 direct（auto 档 leader）：无原生父 occurrence 时 fail-closed 不写盘并维持告警', async () => {
    loadProject.mockReturnValue(DOC_NO_CHAPTER);
    mockChainNoChapterSkip();
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
    });
    getSession.mockReturnValue({ permissionMode: 'auto', agentName: 'leader-agent' });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'leader-sess-2', action: 'continue' },
    )) as {
      chapter_accept?: unknown;
      chapterPersisted?: true;
      errors: string[];
    };

    expectFailClosedAutoCreate(summary);
  });

  it('守卫不过（novel.chapters sort_order 有洞）→ 不自动建 + 维持现状告警（describeAcceptSkip 文案）', async () => {
    loadProject.mockReturnValue({
      ...DOC_NO_CHAPTER,
      scene_graph: {
        nodes: [
          { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
          { id: 's2', episodeId: 'ep2', storyTime: 1, presentationOrder: { chapter: 1, pos: 0 } },
        ],
        edges: [],
        lines: [],
      },
      episode_outlines: [
        { id: 'ep1', index: 0 },
        { id: 'ep2', index: 1 },
      ],
      novel: { chapters: [{ id: 'ch_jump', sort_order: 2 }] },
    });
    runChapterChain.mockImplementation(
      async (
        _sid: string,
        _arts: unknown,
        opts: {
          onAccept?: (
            snap: { runId: string; artifacts: Record<string, unknown> },
            c: { nowISO: string },
          ) => unknown;
        },
      ) => {
        opts.onAccept?.(
          {
            runId: 'run_guard',
            artifacts: {
              'draft.initial': { title: DRAFT_TITLE, text: DRAFT_TEXT },
              route_decision: { decision: 'accept_as_truth', reason: '通过' },
            },
          },
          { nowISO: '2026-08-30T00:00:00.000Z' },
        );
        return {
          status: 'completed',
          routeDecision: { decision: 'accept_as_truth', reason: '通过' },
          draftTitle: DRAFT_TITLE,
          draftText: DRAFT_TEXT,
          errors: [],
        };
      },
    );
    arrangeDirectResume('stub-parent-session-1', 'ep2');
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'stub-parent-session-1', action: 'continue' },
    )) as {
      chapter_accept?: unknown;
      chapterPersisted?: true;
      errors: string[];
    };

    expect(chapterWriteHandler).not.toHaveBeenCalled();
    expect(summary.chapter_accept).toBeUndefined();
    expect(summary.chapterPersisted).toBeUndefined();
    expect(summary.errors.join('\n')).toContain('accept 未持久化');
    expect(summary.errors.join('\n')).toContain('落位守卫');
  });

  it('无 draftText（no-draft skip）→ 不自动建（无候选可组装，零回归）', async () => {
    loadProject.mockReturnValue(DOC_NO_CHAPTER);
    runChapterChain.mockImplementation(
      async (
        _sid: string,
        _arts: unknown,
        opts: {
          onAccept?: (
            snap: { runId: string; artifacts: Record<string, unknown> },
            c: { nowISO: string },
          ) => unknown;
        },
      ) => {
        opts.onAccept?.(
          {
            runId: 'run_nodraft',
            artifacts: {
              route_decision: { decision: 'accept_as_truth', reason: '通过' },
            },
          },
          { nowISO: '2026-08-30T00:00:00.000Z' },
        );
        return {
          status: 'completed',
          routeDecision: { decision: 'accept_as_truth', reason: '通过' },
          errors: [],
        };
      },
    );
    arrangeDirectResume();
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'stub-parent-session-1', action: 'continue' },
    )) as { errors: string[] };

    expect(chapterWriteHandler).not.toHaveBeenCalled();
    expect(summary.errors.join('\n')).toContain('draft 产出为空');
  });

  it.each(['missing-mutation', 'corrupt-mutation', 'changed-bytes'] as const)(
    '#107 legacy resume without native parent (%s) → refused before chapterWriteHandler with zero disk write',
    async (_defect) => {
      loadProject.mockReturnValue(DOC_NO_CHAPTER);
      mockChainNoChapterSkip();
      arrangeDirectResume();
      const summary = (await resumeHandler()(
        {},
        { projectPath: TEST_DIR, sessionId: 'stub-parent-session-1', action: 'continue' },
      )) as {
        chapter_accept?: unknown;
        chapterPersisted?: true;
        errors: string[];
      };
      expectFailClosedAutoCreate(summary);
      expect(nativeFixture.nativeFacts('stub-parent-session-1').occurrences).toHaveLength(0);
    },
  );

  it('建文件通道受原生父门禁拒收 → graceful（不 fail run，维持现状告警）', async () => {
    loadProject.mockReturnValue(DOC_NO_CHAPTER);
    mockChainNoChapterSkip();
    arrangeDirectResume();
    chapterWriteHandler.mockRejectedValue(new Error('EPERM: disk full'));
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'stub-parent-session-1', action: 'continue' },
    )) as {
      chapter_accept?: unknown;
      chapterPersisted?: true;
      errors: string[];
    };

    expectFailClosedAutoCreate(summary);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 链流程重排 W4（R6）：closure:re-extract-chapter（链外重提取）+ closure:chapter-derivation-status
// ════════════════════════════════════════════════════════════════════════════

const RE_EXTRACT_OK = {
  ok: true,
  chapterId: 'ch_001',
  episodeId: 'ep1',
  wordCount: 2800,
  stats: {
    worldWrites: 1,
    worldPatches: 5,
    worldWriteErrors: 0,
    promiseGaps: 0,
    promiseActions: 0,
    arcBeats: 1,
    driftWarnings: 0,
  },
  storySync: {
    runId: 'run_reextract',
    chapterId: 'ch_001',
    summary: '提取新规则',
    patches: [
      {
        field: 'world_setting',
        action: 'merge',
        data: { newRule: '禁飞区' },
        fieldVersion: 0,
        generatedBy: 'story-sync-agent',
      },
    ],
  },
};

describe('closure:re-extract-chapter handler（链流程重排 W4 / R6）', () => {
  beforeEach(() => {
    handle.mockReset();
    reExtractChapter.mockReset();
    createSession.mockReset();
    createSession.mockReturnValue({ id: 'stub-reextract-1' });
    loadProject.mockReset();
    loadProject.mockReturnValue(DOC_FIXTURE);
    onFieldEdited.mockReset();
    onFieldEdited.mockImplementation(persistIpcFixtureField);
    acquireProjectRun.mockClear();
    acquireProjectRun.mockImplementation(() => ({ ok: true, release: releaseLease }));
    releaseLease.mockClear();
    setChainRunStubSession.mockClear();
    logError.mockReset();
    logWarn.mockReset();
    allowPath(TEST_DIR);
  });

  function reExtractHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:re-extract-chapter');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  it('默认 suggest 档：stub session + runtime.reExtractChapter → storySync output 归档为 native draft', async () => {
    // mockImplementation + structuredClone：handler 会 additive 挂 storySyncReview/Landed——共享
    // mockResolvedValue 同一对象会让挂载跨测试泄漏（suggest 测试污染 auto 测试）。
    reExtractChapter.mockImplementation(async () => structuredClone(RE_EXTRACT_OK));
    const handler = reExtractHandler();

    const result = (await handler({}, { projectPath: TEST_DIR, chapterId: 'ch_001' })) as {
      ok: boolean;
      storySyncDraft?: import('@closure/shared-contracts').WorkbenchDraftRef;
      storySyncReview?: { note: string; patches: Array<{ field: string; generatedBy: string }> };
      storySyncLanded?: unknown;
    };

    expect(result.ok).toBe(true);
    // stub parent session（agentName=chapter-reextract；mode=autonomy 缺省 suggest）。
    expect(createSession).toHaveBeenCalledTimes(1);
    const sessionInput = createSession.mock.calls[0][0];
    expect(sessionInput.agentName).toBe('chapter-reextract');
    expect(sessionInput.mode).toBe('suggest');
    // runtime.reExtractChapter 被调（stub session id + chapterId + CR-19 abort signal）。
    expect(reExtractChapter).toHaveBeenCalledTimes(1);
    const [reExtractSessionId, reExtractOpts] = reExtractChapter.mock.calls[0] as [
      string,
      { chapterId: string; abort?: AbortSignal },
    ];
    expect(reExtractSessionId).toBe('stub-reextract-1');
    expect(reExtractOpts.chapterId).toBe('ch_001');
    expect(reExtractOpts.abort).toBeInstanceOf(AbortSignal);
    // suggest 档 → envelope PatchReview 人审（非直落非静默）。
    expect(result.storySyncLanded).toBeUndefined();
    expect(result.storySyncReview).toBeUndefined();
    expect(result.storySyncDraft).toEqual({
      sessionId: 'real-native-archive',
      draftId: 'legacy-review:1',
      version: 1,
    });
    expect(archiveLegacyReview).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: TEST_DIR,
        originSessionId: 'stub-reextract-1',
        runId: RE_EXTRACT_OK.storySync.runId,
        content: expect.objectContaining({ producerOutput: RE_EXTRACT_OK.storySync }),
      }),
    );
    expect(onFieldEdited).not.toHaveBeenCalled();
    // finally 经 handle 释放（CR-T1-020 唯一租约）。
    expect(releaseLease).toHaveBeenCalledTimes(1);

    // U-501 W2 wiring（AC5① re-extract 入口）：mirror run——stub id 回填在途租约
    //（第 2 参 = 本次 acquire 的链租约 id，第 3 参 = re-extract stub session id）。
    expect(setChainRunStubSession).toHaveBeenCalledTimes(1);
    const [stubProj, stubLeaseId, stubSessionId] = setChainRunStubSession.mock.calls[0] as [
      string,
      string,
      string,
    ];
    expect(stubProj).toBe(TEST_DIR);
    expect(stubLeaseId).toBe(acquireProjectRun.mock.calls[0][1]);
    expect(stubLeaseId).toMatch(/^chain-run:closure:/);
    expect(stubSessionId).toBe('stub-reextract-1');
  });

  it('autonomy=auto：legacy label 只归档 native draft', async () => {
    reExtractChapter.mockImplementation(async () => structuredClone(RE_EXTRACT_OK));
    const handler = reExtractHandler();

    const result = (await handler(
      {},
      { projectPath: TEST_DIR, chapterId: 'ch_001', autonomy: 'auto' },
    )) as {
      storySyncLanded?: { fields: string[] };
      storySyncDraft?: import('@closure/shared-contracts').WorkbenchDraftRef;
      storySyncReview?: unknown;
    };

    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(result.storySyncReview).toBeUndefined();
    expect(result.storySyncLanded).toBeUndefined();
    expect(result.storySyncDraft).toEqual({
      sessionId: 'real-native-archive',
      draftId: 'legacy-review:1',
      version: 1,
    });
  });

  it('archive failure retains exact producer output and the stub with an explicit recovery diagnostic', async () => {
    reExtractChapter.mockImplementation(async () => structuredClone(RE_EXTRACT_OK));
    archiveLegacyReview.mockRejectedValue(new Error('owned archive unavailable'));
    deleteSession.mockClear();
    const result = (await reExtractHandler()(
      {},
      { projectPath: TEST_DIR, chapterId: 'ch_001' },
    )) as import('@closure/shared-contracts').ReExtractChapterResult;
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('workbench-legacy-archive-failed');
    expect(result.storySync).toEqual(RE_EXTRACT_OK.storySync);
    expect(result.storySyncDraft).toBeUndefined();
    expect(result.archiveRecovery).toEqual({
      sessionId: 'stub-reextract-1',
      reason: 'owned archive unavailable',
    });
    expect(deleteSession).not.toHaveBeenCalled();
    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(releaseLease).toHaveBeenCalledTimes(1);
  });

  it('runtime 返 ok:false → reason 原样透传 + 不做 story-sync 分流（永不静默）', async () => {
    reExtractChapter.mockResolvedValue({
      ok: false,
      reason: '章 ch_001 未注册（novel.chapters 无此 id）——请先在工作台建章',
      chapterId: 'ch_001',
    });
    const handler = reExtractHandler();

    const result = (await handler(
      {},
      { projectPath: TEST_DIR, chapterId: 'ch_001', autonomy: 'auto' },
    )) as {
      ok: boolean;
      reason?: string;
      storySyncReview?: unknown;
      storySyncLanded?: unknown;
    };

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('未注册');
    expect(result.storySyncReview).toBeUndefined();
    expect(result.storySyncLanded).toBeUndefined();
    expect(onFieldEdited).not.toHaveBeenCalled();
  });

  it('D4 闸占用 → 机器可读拒绝 + 不调 runtime + 不释放（未获得句柄）', async () => {
    acquireProjectRun.mockImplementation(() => ({
      ok: false,
      held: { sessionId: 'other-session', projectPath: TEST_DIR },
    }));
    const handler = reExtractHandler();

    const result = (await handler({}, { projectPath: TEST_DIR, chapterId: 'ch_001' })) as {
      ok: boolean;
      reason?: string;
    };

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('project_run_active|heldBy=other-session');
    expect(reExtractChapter).not.toHaveBeenCalled();
    expect(releaseLease).not.toHaveBeenCalled();
  });

  it('projectPath 越界 → assertSafePath 拒 → ok:false（不调 runtime）', async () => {
    const handler = reExtractHandler();
    const result = (await handler(
      {},
      { projectPath: 'Z:\\definitely-not-allowed', chapterId: 'ch_001' },
    )) as { ok: boolean; reason?: string };

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('projectPath rejected');
    expect(reExtractChapter).not.toHaveBeenCalled();
  });

  it('runtime throw → catch → ok:false reason 透传（不崩 IPC）+ finally 释放', async () => {
    reExtractChapter.mockRejectedValue(new Error('E-segment infra boom'));
    const handler = reExtractHandler();

    const result = (await handler({}, { projectPath: TEST_DIR, chapterId: 'ch_001' })) as {
      ok: boolean;
      reason?: string;
    };

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('E-segment infra boom');
    // finally 释放仍发生（catch 路径不泄漏租约）。
    expect(releaseLease).toHaveBeenCalledTimes(1);
  });
});

describe('closure:chapter-derivation-status handler（链流程重排 W4 / R6 查询面）', () => {
  /** 两章注册（ch1 ↔ ep1 index 0 / ch2 ↔ ep2 index 1）。 */
  const DOC_TWO_CHAPTERS = {
    ...DOC_FIXTURE,
    episode_outlines: [
      { id: 'ep1', index: 0, title: '第一章' },
      { id: 'ep2', index: 1, title: '第二章' },
    ],
    novel: {
      chapters: [
        { id: 'ch1', title: '第一章', sort_order: 0, sections: [] },
        { id: 'ch2', title: '第二章', sort_order: 1, sections: [] },
      ],
    },
  };

  beforeEach(() => {
    handle.mockReset();
    loadProject.mockReset();
    loadProject.mockReturnValue(DOC_TWO_CHAPTERS);
    listChapterSummaries.mockReset();
    listChapterSummaries.mockReturnValue([]);
    logWarn.mockReset();
    allowPath(TEST_DIR);
  });

  function derivationStatusHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(
      ([channel]) => channel === 'closure:chapter-derivation-status',
    );
    expect(call).toBeTruthy();
    const fn = call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>;
    return (e: unknown, input: Record<string, unknown>) => fn(normalizeTestEvent(e), input);
  }

  it('db 无摘要行（未提取/未注册）→ 全章 summaryPresent=false + stale=true（重提取候选如实标出）', async () => {
    // 未注册语义就地封闭（getProject → undefined）：文件级 mock 默认委托真实现，而真实现
    // 首调 getDb 才加载 better-sqlite3 原生模块（v12 lazy binding）——Electron-ABI 本地
    // vitest 下 dlopen 炸 → handler best-effort catch → 空 chapters 假红（ABI skip 门
    // 探不到这种 import 存活的文件）。in-test 覆写 mirror 下方「摘要行在」用例的惯例。
    getProjectDb.mockReturnValue(undefined);
    const handler = derivationStatusHandler();

    const result = (await handler({}, { projectPath: TEST_DIR })) as {
      chapters: Array<{
        chapterId: string;
        episodeId?: string;
        summaryPresent: boolean;
        synopsisStale: boolean;
        stale: boolean;
      }>;
    };

    expect(result.chapters).toHaveLength(2);
    for (const entry of result.chapters) {
      expect(entry.summaryPresent).toBe(false);
      expect(entry.synopsisStale).toBe(false);
      expect(entry.stale).toBe(true);
    }
    expect(result.chapters[0]).toMatchObject({ chapterId: 'ch1', episodeId: 'ep1' });
    expect(result.chapters[1]).toMatchObject({ chapterId: 'ch2', episodeId: 'ep2' });
  });

  it('摘要行在 + degradedNote 含「正文已修订」→ synopsisStale=true；无注章 → stale=false', async () => {
    getProjectDb.mockReturnValue({ projectId: 'pj-1' });
    listChapterSummaries.mockReturnValue([
      // ch1/ep1：手改后降档标注（8.7 CR-001 持久信号）。
      {
        episodeId: 'ep1',
        episodeIndex: 0,
        storyTimeEnd: 5,
        summary: { degradedNote: '正文已修订：梗概与出场申报基于修订前版本' },
        tokenEstimate: 10,
        truncated: false,
        patchRowidHigh: 1,
        updatedAt: '2026-09-13T00:00:00Z',
      },
      // ch2/ep2：新鲜行（无 stale 注）。
      {
        episodeId: 'ep2',
        episodeIndex: 1,
        storyTimeEnd: 6,
        summary: {},
        tokenEstimate: 10,
        truncated: false,
        patchRowidHigh: 2,
        updatedAt: '2026-09-13T00:00:00Z',
      },
    ]);
    const handler = derivationStatusHandler();

    const result = (await handler({}, { projectPath: TEST_DIR })) as {
      chapters: Array<{
        chapterId: string;
        synopsisStale: boolean;
        summaryPresent: boolean;
        stale: boolean;
      }>;
    };

    expect(result.chapters[0]).toMatchObject({
      chapterId: 'ch1',
      summaryPresent: true,
      synopsisStale: true,
      stale: true,
    });
    expect(result.chapters[1]).toMatchObject({
      chapterId: 'ch2',
      summaryPresent: true,
      synopsisStale: false,
      stale: false,
    });
  });

  it('chapterId 收窄 → 只返该章', async () => {
    const handler = derivationStatusHandler();

    const result = (await handler({}, { projectPath: TEST_DIR, chapterId: 'ch2' })) as {
      chapters: Array<{ chapterId: string }>;
    };

    expect(result.chapters).toHaveLength(1);
    expect(result.chapters[0]!.chapterId).toBe('ch2');
  });

  it('loadProject 失败 → 空列表（best-effort 查询不崩）', async () => {
    loadProject.mockReturnValue(null);
    const handler = derivationStatusHandler();

    const result = (await handler({}, { projectPath: TEST_DIR })) as { chapters: unknown[] };

    expect(result.chapters).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 链流程重排 CR 修复批（09-13，簇 3）：closureChainIpc 侧——CR-6（legacy verdict 停点废弃拦截）/
// CR-13（whitespace editedDraft 拒收）/ CR-14（loopUnconverged 接线）/ CR-19（re-extract abort
// 传参 + stub 会话 finally 删除）/ CR-2c（redo 按 pauseKind 分派 + resume.redoFrom）。
// ════════════════════════════════════════════════════════════════════════════

describe('closure-chain-ipc CR 修复批（09-13 簇 3）', () => {
  beforeEach(() => {
    handle.mockReset();
    runChapterChain.mockReset();
    runAgentWithExplicitSystem.mockReset();
    createSession.mockReset();
    createSession.mockReturnValue({ id: 'stub-parent-session-1', permissionMode: 'suggest' });
    loadProject.mockReset();
    loadProject.mockReturnValue(DOC_FIXTURE);
    acceptChapterCandidate.mockReset();
    acceptChapterCandidate.mockImplementation(persistIpcFixtureCandidate);
    onFieldEdited.mockReset();
    onFieldEdited.mockImplementation(persistIpcFixtureField);
    clearChainSnapshot.mockReset();
    getChainSnapshot.mockReset();
    getSession.mockReset();
    getSession.mockReturnValue(undefined);
    notifyLeaderChainCompleted.mockReset();
    notifyLeaderChainCompleted.mockResolvedValue(true);
    reExtractChapter.mockReset();
    deleteSession.mockReset();
    acquireProjectRun.mockClear();
    acquireProjectRun.mockImplementation(() => ({ ok: true, release: releaseLease }));
    releaseLease.mockClear();
    logError.mockReset();
    logWarn.mockReset();
    allowPath(TEST_DIR);
  });

  function resumeHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:resume-chapter-chain');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  function reExtractHandler() {
    registerClosureChainIpc();
    const call = handle.mock.calls.find(([channel]) => channel === 'closure:re-extract-chapter');
    expect(call).toBeTruthy();
    return withCurrentNativeSource(
      call![1] as (e: unknown, input: Record<string, unknown>) => Promise<unknown>,
    );
  }

  // ─── CR-6：legacy verdict 停点废弃拦截（mirror write-chapter isDiscardedLegacyPause）───

  /** legacy verdict 停点快照：route-agent 停 + 非 escalate-pause + artifacts 带 chapter_accept（旧 onAccept-先于-pause 产物）。 */
  const LEGACY_VERDICT_SNAPSHOT = {
    runId: 'r-legacy',
    status: 'paused',
    currentNodeId: 'route-agent',
    projectPath: TEST_DIR,
    completedNodes: ['brief-compiler-node', 'route-agent'],
    pendingNodes: [],
    artifacts: {
      chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } },
      chapter_accept: { chapterId: 'ch_001', candidate: { content: '旧候选' }, runId: 'r-legacy' },
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    errors: [],
  };

  it('CR-6：旧 verdict 停点 + continue → 废弃拦截（clearChainSnapshot + error 提示重跑），不被当 final-accept F1a 直接落盘', async () => {
    getChainSnapshot.mockReturnValue(LEGACY_VERDICT_SNAPSHOT);
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-legacy', action: 'continue' },
    )) as { status: string; errors: string[] };

    // 废弃拦截：清快照 + 结构化 error 提示重跑 + 不跑链段不落盘（修前 action=continue 会当
    // final-accept 直接 F1a persistMode:'direct' 落盘——绕过 PatchReview 人审信封）。
    expect(clearChainSnapshot).toHaveBeenCalledWith('sess-legacy');
    expect(runChapterChain).not.toHaveBeenCalled();
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.status).toBe('error');
    expect(summary.errors.some((e) => e.includes('旧 verdict 停点'))).toBe(true);
  });

  it('CR-6：action=accept 同样拦（旧候选不因 accept 动作绕过废弃）', async () => {
    getChainSnapshot.mockReturnValue(LEGACY_VERDICT_SNAPSHOT);
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-legacy', action: 'accept' },
    )) as { status: string };

    expect(summary.status).toBe('error');
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(runChapterChain).not.toHaveBeenCalled();
  });

  it('CR-6：escalate-pause（chapter_accept 是裁决材料）永不拦——照常续跑', async () => {
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue({
      ...LEGACY_VERDICT_SNAPSHOT,
      escalatePause: true,
      runId: 'r-esc',
    });
    const handler = resumeHandler();

    const summary2 = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-esc', action: 'continue' },
    )) as { status: string };

    expect(clearChainSnapshot).not.toHaveBeenCalled();
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(summary2.status).toBe('completed');
  });

  it('CR-6 零回归：新终稿停点（route-agent 无 chapter_accept）+ continue → 不拦，继续跑链（历史非原生 IPC 落盘 fail-closed）', async () => {
    loadProject.mockReturnValue({
      ...DOC_FIXTURE,
      episode_outlines: [{ id: 'ep1', index: 0, title: '开篇' }],
      novel: {
        chapters: [
          {
            id: 'ch_001',
            sort_order: 0,
            title: '第一章',
            sections: [{ content_file: 'chapters/ch_001.md' }],
          },
        ],
      },
    });
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue({
      ...LEGACY_VERDICT_SNAPSHOT,
      runId: 'r-final',
      artifacts: {
        chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } },
        route_decision: { decision: 'accept_as_truth', reason: '终稿' },
        'draft.initial': { title: '第二章', text: '终稿正文', wordCount: 5 },
      },
    });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-final', action: 'continue' },
    )) as { status: string; chapterPersisted?: boolean; errors: string[] };

    expect(clearChainSnapshot).not.toHaveBeenCalled();
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(summary.status).toBe('completed');
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(summary.chapterPersisted).toBeUndefined();
  });

  // ─── CR-13：whitespace-only editedDraft 拒收 ───

  it('CR-13：whitespace-only editedDraft（可过 schema min(1)）→ IPC 入口 trim 判拒（结构化 error，不静默丢编辑也不误写空白）', async () => {
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    const summary = (await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-1', action: 'accept', editedDraft: ' \n\t ' },
    )) as { status: string; errors: string[] };

    expect(summary.status).toBe('error');
    expect(summary.errors.some((e) => e.includes('editedDraft 不能为空白'))).toBe(true);
    // 不落盘不跑链（双口径对齐：F1a 不覆写空白正文 / resume 腿不静默丢编辑）。
    expect(acceptChapterCandidate).not.toHaveBeenCalled();
    expect(runChapterChain).not.toHaveBeenCalled();
  });

  // ─── CR-2c：redo 按 pauseKind 分派（plan pause 回 A1 + resume.redoFrom）───

  it('CR-2c：规划环停点（brief-reviewer-node）redo → redo.nodeId=brief-compiler-node + resume.redoFrom 同目标', async () => {
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue({
      status: 'paused',
      currentNodeId: 'brief-reviewer-node',
      completedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-plan',
        action: 'redo',
        feedback: '任务卡信息控制自相矛盾，重编',
      },
    );

    const options = runChapterChain.mock.calls[0][2] as {
      resume?: { fromSnapshot?: boolean; redoFrom?: string };
      redo?: { nodeId: string; feedback?: string };
    };
    expect(options.resume).toEqual({ fromSnapshot: true, redoFrom: 'brief-compiler-node' });
    expect(options.redo).toEqual({
      nodeId: 'brief-compiler-node',
      feedback: '任务卡信息控制自相矛盾，重编',
    });
  });

  it('CR-2c：guardOverride 微重跑不携 redoFrom（非环回环，nodeId 维持 revision-guard-agent）', async () => {
    runChapterChain.mockResolvedValue(SUMMARY_OK);
    getChainSnapshot.mockReturnValue({
      status: 'paused',
      currentNodeId: 'revision-guard-agent',
      completedNodes: ['revision-guard-agent'],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    await handler(
      {},
      {
        projectPath: TEST_DIR,
        sessionId: 'sess-guard',
        action: 'redo',
        guardOverride: 'force-accept',
      },
    );

    const options = runChapterChain.mock.calls[0][2] as {
      resume?: { fromSnapshot?: boolean; redoFrom?: string };
      redo?: { nodeId: string; guardOverride?: string };
    };
    expect(options.resume).toEqual({ fromSnapshot: true });
    expect(options.redo).toEqual({ nodeId: 'revision-guard-agent', guardOverride: 'force-accept' });
  });

  // ─── CR-14：leader-notify loopUnconverged 接线 ───

  it('CR-14：completed 且 errors 含自审环 cap 标记（route-agent）→ payload.loopUnconverged=true；规划环 cap 标记不误报', async () => {
    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'writer' });
    getChainSnapshot.mockReturnValue({
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    const handler = resumeHandler();

    // 自审环 cap 标记（escalate-pause 期入 errors，人/裁决采信 resume 到 completed 携带至今）。
    runChapterChain.mockResolvedValue({
      ...SUMMARY_OK,
      errors: ['loop cap (3) reached at "route-agent"; forced escalate'],
    });
    await handler({}, { projectPath: TEST_DIR, sessionId: 'sess-unconv', action: 'continue' });

    expect(notifyLeaderChainCompleted).toHaveBeenCalledTimes(1);
    const payload = notifyLeaderChainCompleted.mock.calls[0][1] as { loopUnconverged?: boolean };
    expect(payload.loopUnconverged).toBe(true);

    // 规划环 cap 标记（brief-reviewer-node）→ 不误报（精确匹配 loop 节点 id，CR-8 同判据）。
    notifyLeaderChainCompleted.mockClear();
    runChapterChain.mockResolvedValue({
      ...SUMMARY_OK,
      errors: ['loop cap (2) reached at "brief-reviewer-node"; forced escalate'],
    });
    await handler({}, { projectPath: TEST_DIR, sessionId: 'sess-unconv', action: 'continue' });
    const payload2 = notifyLeaderChainCompleted.mock.calls[0][1] as { loopUnconverged?: boolean };
    expect(payload2.loopUnconverged).toBeUndefined();
  });

  // ─── CR-19：re-extract abort 传参 + stub 会话 finally 删除 ───

  it('CR-19：reExtractChapter 收 abort signal（IPC 建 AbortController）+ stub 会话 finally 删除（成功路径）', async () => {
    reExtractChapter.mockResolvedValue({ ok: true, chapterId: 'ch_001' });
    const handler = reExtractHandler();

    const result = (await handler({}, { projectPath: TEST_DIR, chapterId: 'ch_001' })) as {
      ok: boolean;
    };

    expect(result.ok).toBe(true);
    expect(reExtractChapter).toHaveBeenCalledTimes(1);
    const [stubSessionId, opts] = reExtractChapter.mock.calls[0] as [
      string,
      { chapterId: string; abort?: AbortSignal },
    ];
    expect(stubSessionId).toBe('stub-parent-session-1');
    expect(opts.chapterId).toBe('ch_001');
    expect(opts.abort).toBeInstanceOf(AbortSignal); // 7+ LLM 调用持租约期间可取消的信号通道
    // finally 清理：stub 会话删除（注册表无界增长防线）。
    expect(deleteSession).toHaveBeenCalledWith('stub-parent-session-1');
    expect(releaseLease).toHaveBeenCalledTimes(1);
  });

  it('CR-19：runtime throw → catch ok:false + stub 会话清理仍走 + finally 释放租约', async () => {
    reExtractChapter.mockRejectedValue(new Error('E-segment boom'));
    const handler = reExtractHandler();

    const result = (await handler({}, { projectPath: TEST_DIR, chapterId: 'ch_001' })) as {
      ok: boolean;
      reason?: string;
    };

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('E-segment boom');
    expect(deleteSession).toHaveBeenCalledWith('stub-parent-session-1'); // throw 路径 finally 同样清理
    expect(releaseLease).toHaveBeenCalledTimes(1);
  });

  // ─── P1M1 Item 3：resume 权限 execution≡auto 对等 + F1a 落盘后 E 段抛错透传 chapterPersisted:true ───

  it('P1M1-3a：handleResumeChapterChain 在 execution 权限下对等 auto 走 direct 直落盘', async () => {
    const runAuthorSpy = vi.spyOn(nativeFixture, 'runAuthorAction').mockResolvedValue({
      title: 'landed',
      output: 'ok',
      metadata: { type: 'workbench-chapter-landed', applied: true },
    });
    try {
      loadProject.mockReturnValue({
        ...DOC_FIXTURE,
        episode_outlines: [{ id: 'ep1', index: 0, title: '开篇' }],
        novel: {
          chapters: [
            {
              id: 'ch_001',
              sort_order: 0,
              title: '第一章',
              sections: [{ content_file: 'chapters/ch_001.md' }],
            },
          ],
        },
      });
      getSession.mockReturnValue({ permissionMode: 'execution', agentName: 'leader' });
      getChainSnapshot.mockReturnValue({
        runId: 'run-exec-parity',
        currentNodeId: 'draft-writer-agent',
        completedNodes: ['brief-compiler-node'],
        artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } } },
      });
      runChapterChain.mockResolvedValue({
        status: 'completed',
        routeDecision: { decision: 'accept_as_truth', reason: 'ok' },
        chapter_accept: {
          chapterId: 'ch_001',
          runId: 'run-exec-parity',
          candidate: { title: '第一章', content: '执行态恢复直落盘正文。', wordCount: 11 },
        },
        errors: [],
      });
      const handler = resumeHandler();
      const res = (await handler(
        {},
        { projectPath: TEST_DIR, sessionId: 'sess-exec-resume', action: 'continue' },
      )) as {
        status: string;
        chapterPersisted?: boolean;
      };

      expect(res.status).toBe('completed');
      expect(res.chapterPersisted).toBe(true);
      expect(runAuthorSpy).toHaveBeenCalledTimes(1);
    } finally {
      runAuthorSpy.mockRestore();
    }
  });

  it('P1M1-3b：F1a 落盘成功（finalAcceptLanded=true）后 E 段抛错进 catch 必透传 chapterPersisted:true 与 chapterId', async () => {
    const runAuthorSpy = vi.spyOn(nativeFixture, 'runAuthorAction').mockResolvedValue({
      title: 'landed',
      output: 'ok',
      metadata: { type: 'workbench-chapter-landed', applied: true },
    });
    try {
      loadProject.mockReturnValue({
        ...DOC_FIXTURE,
        episode_outlines: [{ id: 'ep1', index: 0, title: '开篇' }],
        novel: {
          chapters: [
            {
              id: 'ch_001',
              sort_order: 0,
              title: '第一章',
              sections: [{ content_file: 'chapters/ch_001.md' }],
            },
          ],
        },
      });
      getSession.mockReturnValue({ permissionMode: 'execution', agentName: 'leader' });
      getChainSnapshot.mockReturnValue({
        runId: 'run-f1a-catch',
        currentNodeId: 'route-agent',
        completedNodes: ['brief-compiler-node', 'draft-writer-agent', 'route-agent'],
        artifacts: {
          chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'g' } },
          'draft.initial': { title: '第一章', text: 'F1a 已落盘正文。', wordCount: 9 },
          route_decision: { decision: 'accept_as_truth', reason: 'ok' },
        },
      });
      runChapterChain.mockRejectedValue(new Error('E-segment database timeout'));
      const handler = resumeHandler();
      const res = (await handler(
        {},
        { projectPath: TEST_DIR, sessionId: 'sess-f1a-catch', action: 'accept' },
      )) as {
        status: string;
        chapterPersisted?: boolean;
        derivationStale?: boolean;
        chapterId?: string;
        chapter_accept?: { chapterId?: string };
        errors: string[];
      };

      expect(res.status).toBe('error');
      expect(res.chapterPersisted).toBe(true);
      expect(res.derivationStale).toBe(true);
      expect(res.chapterId).toBe('ch_001');
      expect(res.chapter_accept?.chapterId).toBe('ch_001');
      expect(res.errors.some((e) => e.includes('E-segment database timeout'))).toBe(true);
    } finally {
      runAuthorSpy.mockRestore();
    }
  });

  it('P1M1-2 (P1 #3)：8 步精简链节点映射覆盖 isAuditLoopCapErrorIpc / resolveEscalateReviseDraftNodeId / isDraftPauseNodeId 与 CR-14 route-decide 透传', async () => {
    // 1. isAuditLoopCapErrorIpc matches both legacy route-agent and compact route-decide, rejects brief-reviewer-node
    expect(isAuditLoopCapErrorIpc('loop cap (3) reached at "route-agent"; forced escalate')).toBe(
      true,
    );
    expect(isAuditLoopCapErrorIpc('loop cap (3) reached at "route-decide"; forced escalate')).toBe(
      true,
    );
    expect(
      isAuditLoopCapErrorIpc('loop cap (2) reached at "brief-reviewer-node"; forced escalate'),
    ).toBe(false);

    // 2. isDraftPauseNodeId matches both legacy draft-writer-agent and compact draft-write
    expect(isDraftPauseNodeId('draft-writer-agent')).toBe(true);
    expect(isDraftPauseNodeId('draft-write')).toBe(true);
    expect(isDraftPauseNodeId('route-decide')).toBe(false);

    // 3. resolveEscalateReviseDraftNodeId selects draft-write for compact snapshots and draft-writer-agent for legacy
    expect(
      resolveEscalateReviseDraftNodeId({
        currentNodeId: 'route-decide',
        completedNodes: ['brief-plan'],
      }),
    ).toBe('draft-write');
    expect(
      resolveEscalateReviseDraftNodeId({
        currentNodeId: 'route-agent',
        completedNodes: ['brief-compiler-node'],
      }),
    ).toBe('draft-writer-agent');

    // 4. End-to-end CR-14 leader-notify propagates loopUnconverged=true for compact `route-decide` cap error
    getSession.mockReturnValue({ permissionMode: 'suggest', agentName: 'writer' });
    getChainSnapshot.mockReturnValue({
      currentNodeId: 'route-decide',
      completedNodes: ['brief-plan', 'draft-write', 'route-decide'],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: {} } },
    });
    notifyLeaderChainCompleted.mockClear();
    runChapterChain.mockResolvedValue({
      ...SUMMARY_OK,
      errors: ['loop cap (3) reached at "route-decide"; forced escalate'],
    });
    const handler = resumeHandler();
    await handler(
      {},
      { projectPath: TEST_DIR, sessionId: 'sess-compact-unconv', action: 'continue' },
    );
    expect(notifyLeaderChainCompleted).toHaveBeenCalledTimes(1);
    const compactPayload = notifyLeaderChainCompleted.mock.calls[0][1] as {
      loopUnconverged?: boolean;
    };
    expect(compactPayload.loopUnconverged).toBe(true);
  });
});
