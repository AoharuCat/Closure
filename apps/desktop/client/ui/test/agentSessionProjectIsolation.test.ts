import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';

const apiMocks = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  fetchAgentSession: vi.fn(),
  setAgentSessionMode: vi.fn(async () => ({ ok: true })),
  setAgentSessionBehaviorMode: vi.fn(async () => ({ ok: true })),
  deleteAgentSession: vi.fn(async (id: string) => ({ ok: true, deleted: [id] })),
  listAgentSessions: vi.fn(),
  streamAgentMessage: vi.fn(async () => ({ status: 'completed' })),
  // W4（09-21-subagent-bg-decouple）：slice 新增 IPC 依赖（部分 mock 工厂同步；缺导出 =
  // 访问即抛的 vitest mock getter 假红）。isPrimaryListableSession 住 projectRunBusy（不 mock，
  // 无需在此列）。
  listAgentBgTasks: vi.fn(async () => ({ tasks: [] })),
}));

vi.mock('../src/shared/api/agent', () => apiMocks);

import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import { useToastStore } from '../src/shared/store/toastStore';

type TestState = AgentSessionSlice & {
  currentProject: { path?: string } | null;
  activeChapterId: string | null;
  pendingDiffs: any[];
  pendingToolConfirm: any;
  pendingPassageResolve: unknown | null;
  fieldMetadata: Record<string, { version: number } | undefined>;
  setPendingPatch: ReturnType<typeof vi.fn>;
  restoreNativeAuthorProposals: (sessionId: string) => Promise<boolean>;
};

const useTestStore = create<TestState>()((...args) => ({
  currentProject: null,
  activeChapterId: null,
  pendingDiffsBySession: {},
  pendingToolConfirmBySession: {},
  pendingPassageResolveBySession: {},
  fieldMetadata: {},
  setPendingPatch: vi.fn(),
  clearSessionPending: vi.fn(),
  // Session switching awaits this cross-slice seam; proposal behavior has its own tests.
  restoreNativeAuthorProposals: vi.fn(async () => true),
  ...createAgentSessionSlice(...args),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('agent session project isolation', () => {
  beforeEach(() => {
    apiMocks.createAgentSession.mockReset();
    apiMocks.fetchAgentSession.mockReset();
    apiMocks.listAgentSessions.mockReset();
    apiMocks.setAgentSessionMode.mockReset();
    apiMocks.setAgentSessionMode.mockResolvedValue({ ok: true });
    apiMocks.setAgentSessionBehaviorMode.mockReset();
    apiMocks.setAgentSessionBehaviorMode.mockResolvedValue({ ok: true });
    apiMocks.streamAgentMessage.mockClear();
    (globalThis.window as any) = globalThis.window ?? {};
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
    // U-501 三层 CR-6：拒删反馈走 toast——计数按测清。
    useToastStore.setState({ toasts: [] });
    useTestStore.setState({
      currentProject: null,
      agentSessionId: null,
      agentMessages: [],
      agentSessions: [],
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      pendingDiffsBySession: {},
      pendingToolConfirmBySession: {},
    });
  });

  it('does not attach a session created for a project that has already changed', async () => {
    const created = deferred<any>();
    apiMocks.createAgentSession.mockReturnValue(created.promise);
    useTestStore.setState({ currentProject: { path: 'I:/project-a' } });

    const sending = useTestStore.getState().sendAgentMessage('hello');
    useTestStore.setState({ currentProject: { path: 'I:/project-b' } });
    useTestStore.getState().resetAgentForProjectSwitch();
    void useTestStore
      .getState()
      .resumeAgentAfterProjectAssociation(useTestStore.getState().currentProject!.path!);
    created.resolve({ id: 'session-a', messages: [] });
    await sending;

    expect(useTestStore.getState().agentSessionId).toBeNull();
    expect(useTestStore.getState().agentMessages).toEqual([]);
    expect(apiMocks.streamAgentMessage).not.toHaveBeenCalled();
  });

  it('prevents duplicate session creation while the first send is still creating a session', async () => {
    const created = deferred<any>();
    apiMocks.createAgentSession.mockReturnValue(created.promise);
    useTestStore.setState({ currentProject: { path: 'I:/project-a' } });

    const firstSend = useTestStore.getState().sendAgentMessage('first');
    const secondSend = useTestStore.getState().sendAgentMessage('second');

    expect(useTestStore.getState().activeSessionRunning).toBe(true);
    expect(apiMocks.createAgentSession).toHaveBeenCalledTimes(1);

    created.resolve({ id: 'session-a', messages: [] });
    await Promise.all([firstSend, secondSend]);

    expect(apiMocks.streamAgentMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps the session creation configuration stable until creation finishes', async () => {
    const created = deferred<any>();
    apiMocks.createAgentSession.mockReturnValue(created.promise);
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentMode: 'suggest',
      agentBehaviorMode: 'normal',
    });

    const sending = useTestStore.getState().sendAgentMessage('hello');
    useTestStore.getState().setAgentMode('auto');

    expect(useTestStore.getState().agentMode).toBe('suggest');

    created.resolve({ id: 'session-a', messages: [] });
    await sending;

    // Story 3.1: createAgentSession now takes a 3rd behaviorMode arg (default
    // 'normal'); the snapshot at send time is what's used, like mode.
    // Story 3.5: 4th participationGear arg (default 'smart'), same semantics.
    // 9.8 W3: 5th creationMode arg (default false — off), same snapshot semantics.
    expect(apiMocks.createAgentSession).toHaveBeenCalledWith(
      'I:/project-a',
      'suggest',
      'normal',
      'smart',
      false,
      expect.objectContaining({ trackScope: 'public' }),
    );
  });

  it('keeps the latest project session list when older loads resolve later', async () => {
    const listA = deferred<any[]>();
    // dogfood R2 #5：reset 现在会触发自动接续加载（占一个 mock 队列位）——空列表 = 不选中，
    // 且其 token（2）会被随后的显式加载（3）压过，晚到的旧加载（1）照旧被拒。
    const autoList = deferred<any[]>();
    const listB = deferred<any[]>();
    apiMocks.listAgentSessions
      .mockImplementationOnce(() => listA.promise)
      .mockImplementationOnce(() => autoList.promise)
      .mockImplementationOnce(() => listB.promise);

    useTestStore.setState({ currentProject: { path: 'I:/project-a' } });
    const loadingA = useTestStore.getState().loadAgentSessions();
    useTestStore.setState({ currentProject: { path: 'I:/project-b' } });
    useTestStore.getState().resetAgentForProjectSwitch();
    void useTestStore
      .getState()
      .resumeAgentAfterProjectAssociation(useTestStore.getState().currentProject!.path!);
    autoList.resolve([]);
    // CR-37④（并发去重）：loadAgentSessions 同窗并发调用共享 in-flight fetch——与在途接续
    // load 同 tick 的调用会共享其结果（不再发自己的 IPC）。此处先让接续 load 落定（in-flight
    // 清空）再发显式加载，模拟「列表已落、用户随后打开历史面板」的时序（真·新拉一路）。
    for (let i = 0; i < 6; i++) await Promise.resolve();
    const loadingB = useTestStore.getState().loadAgentSessions();

    listB.resolve([{ id: 'session-b', projectPath: 'I:/project-b' }]);
    await loadingB;
    listA.resolve([{ id: 'session-a', projectPath: 'I:/project-a' }]);
    await loadingA;

    expect(useTestStore.getState().agentSessions.map((session) => session.id)).toEqual([
      'session-b',
    ]);
  });

  it('reopens the most recent session after a project reset (dogfood R2 #5 auto-resume)', async () => {
    // updated_at DESC 首个 = 最近活跃会话——重开项目自动接续，不再落到空白新会话视图。
    apiMocks.listAgentSessions.mockResolvedValue([
      { id: 'latest', projectPath: 'I:/project-b', permissionMode: 'auto' },
      { id: 'older', projectPath: 'I:/project-b' },
    ]);
    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'latest',
      projectPath: 'I:/project-b',
      messages: [],
      permissionMode: 'auto',
      behaviorMode: 'normal',
    });

    useTestStore.setState({ currentProject: { path: 'I:/project-b' } });
    useTestStore.getState().resetAgentForProjectSwitch();
    void useTestStore
      .getState()
      .resumeAgentAfterProjectAssociation(useTestStore.getState().currentProject!.path!);

    await vi.waitFor(() => {
      expect(useTestStore.getState().agentSessionId).toBe('latest');
    });
    // 用户在自动接续的加载窗口内先手选择（列表在途、切换未发）→ 让位（agentSessionId 非空守卫）。
    const slowList = deferred<any[]>();
    apiMocks.listAgentSessions.mockReset();
    apiMocks.listAgentSessions.mockImplementationOnce(() => slowList.promise);
    apiMocks.fetchAgentSession.mockClear();
    useTestStore.getState().resetAgentForProjectSwitch();
    void useTestStore
      .getState()
      .resumeAgentAfterProjectAssociation(useTestStore.getState().currentProject!.path!);
    useTestStore.setState({ agentSessionId: 'picked-manually' });
    slowList.resolve([{ id: 'latest', projectPath: 'I:/project-b' }]);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(useTestStore.getState().agentSessionId).toBe('picked-manually');
    expect(apiMocks.fetchAgentSession).not.toHaveBeenCalled();
  });

  it('clears the cached session list during a project reset', () => {
    useTestStore.setState({
      agentSessions: [{ id: 'session-a', projectPath: 'I:/project-a' } as any],
    });

    useTestStore.getState().resetAgentForProjectSwitch();

    expect(useTestStore.getState().agentSessions).toEqual([]);
  });

  it('rolls back the displayed permission mode when session persistence fails', async () => {
    apiMocks.setAgentSessionMode.mockResolvedValue({ ok: false });
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentSessionId: 'session-a',
      agentMode: 'suggest',
    });

    useTestStore.getState().setAgentMode('readonly');

    await vi.waitFor(() => {
      expect(useTestStore.getState().agentMode).toBe('suggest');
    });
    expect(useTestStore.getState().agentError).toBe('agent.modeSwitchFailed');
  });

  it('uses the persisted permission mode when switching sessions without polluting global agentMode preference', async () => {
    localStorage.setItem('closure_agentMode', 'execution');
    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'session-auto',
      permissionMode: 'auto',
      messages: [],
    });
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentMode: 'readonly',
    });

    await useTestStore.getState().switchAgentSession('session-auto');

    expect(useTestStore.getState().agentMode).toBe('auto');
    expect(localStorage.getItem('closure_agentMode')).toBe('execution');
  });

  it('连续模式切换都失败时回滚到最后确认模式', async () => {
    const first = deferred<{ ok: boolean }>();
    const second = deferred<{ ok: boolean }>();
    apiMocks.setAgentSessionMode
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentSessionId: 'session-a',
      agentMode: 'suggest',
    });

    useTestStore.getState().setAgentMode('readonly');
    useTestStore.getState().setAgentMode('auto');
    first.resolve({ ok: false });
    await vi.waitFor(() => expect(apiMocks.setAgentSessionMode).toHaveBeenCalledTimes(2));
    second.resolve({ ok: false });

    await vi.waitFor(() => expect(useTestStore.getState().agentMode).toBe('suggest'));
  });

  it('defaults fresh agentMode to execution (Spec §2.2) and normalizes legacy discussion/readonly/suggest to discussion', async () => {
    localStorage.clear();
    const { create } = await import('zustand');
    const freshStore = create<any>()((...args) => ({
      currentProject: { path: 'I:/project-a' },
      ...createAgentSessionSlice(...(args as Parameters<typeof createAgentSessionSlice>)),
    }));
    expect(freshStore.getState().agentMode).toBe('execution');

    for (const explicit of ['discussion', 'readonly', 'suggest'] as const) {
      localStorage.setItem('closure_agentMode', explicit);
      const explicitStore = create<any>()((...args) => ({
        currentProject: { path: 'I:/project-a' },
        ...createAgentSessionSlice(...(args as Parameters<typeof createAgentSessionSlice>)),
      }));
      expect(explicitStore.getState().agentMode).toBe('discussion');
    }
  });

  it('删除后端拒绝的历史会话时保留列表项', async () => {
    // U-501（task 09-25 W2 契约）：typed result——`{ok:false, reason}` 是结构化拒绝
    //（在途写作链 stub 拒删），UI 换 toast 人话文案（三层 CR-6——消息区 agentError 会被
    // 常开历史面板遮挡）+ 列表不动。
    apiMocks.deleteAgentSession.mockResolvedValueOnce({ ok: false, reason: 'chain-run-active' });
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentSessions: [{ id: 'session-a', projectPath: 'I:/project-a' } as any],
    });

    await useTestStore.getState().deleteAgentSession('session-a');

    expect(apiMocks.deleteAgentSession).toHaveBeenCalledWith('session-a', 'I:/project-a');
    expect(useTestStore.getState().agentSessions.map((session) => session.id)).toEqual([
      'session-a',
    ]);
    // CR-6：toast 通道（warning + 人话文案），agentError 不写。
    expect(useTestStore.getState().agentError).toBeNull();
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].level).toBe('warning');
    expect(toasts[0].message).toContain('写作链');
  });

  // ── Story 3.1: behavior-mode axis (normal/discuss/plan), orthogonal to the
  // permission mode above. Mirrors its rollback + hydration semantics. ──

  it('rolls back the displayed behavior mode when session persistence fails', async () => {
    apiMocks.setAgentSessionBehaviorMode.mockResolvedValue({ ok: false });
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentSessionId: 'session-a',
      agentBehaviorMode: 'normal',
    });

    useTestStore.getState().setAgentBehaviorMode('plan');

    await vi.waitFor(() => {
      expect(useTestStore.getState().agentBehaviorMode).toBe('normal');
    });
    expect(useTestStore.getState().agentError).toBe('agent.behaviorSwitchFailed');
  });

  it('uses the persisted behavior mode when switching sessions', async () => {
    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'session-plan',
      permissionMode: 'suggest',
      behaviorMode: 'plan',
      messages: [],
    });
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentBehaviorMode: 'normal',
    });

    await useTestStore.getState().switchAgentSession('session-plan');

    expect(useTestStore.getState().agentBehaviorMode).toBe('plan');
    expect(localStorage.getItem('closure_agentBehaviorMode')).toBe('plan');
  });

  it('behavior-mode switch is independent of permission-mode switch (orthogonal axes)', async () => {
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentSessionId: 'session-a',
      agentMode: 'suggest',
      agentBehaviorMode: 'normal',
    });

    useTestStore.getState().setAgentMode('auto');
    useTestStore.getState().setAgentBehaviorMode('discuss');

    await vi.waitFor(() => expect(apiMocks.setAgentSessionMode).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(apiMocks.setAgentSessionBehaviorMode).toHaveBeenCalledTimes(1));

    // Both switches succeeded → both selections stick; neither clobbers the other.
    expect(useTestStore.getState().agentMode).toBe('auto');
    expect(useTestStore.getState().agentBehaviorMode).toBe('discuss');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// dogfood R2 #14（2026-08-25）：「新会话」草稿行 + 列表实时刷新。
// 根因两处：① newAgentSession 只重置视图（懒建语义——首条消息才真建会话），历史列表
// 对此零可见；② sendAgentMessage 懒建会话落地后不刷列表——开着的历史面板看不到新条目。
// ─────────────────────────────────────────────────────────────────────────────
describe('R2 #14：新会话草稿标记 + 建会话列表刷新', () => {
  beforeEach(() => {
    apiMocks.createAgentSession.mockReset();
    apiMocks.fetchAgentSession.mockReset();
    apiMocks.listAgentSessions.mockReset();
    apiMocks.streamAgentMessage.mockClear();
    (globalThis.window as any).window = globalThis.window ?? {};
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentSessionId: null,
      agentMessages: [],
      agentSessions: [],
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      draftSession: false,
    } as any);
  });

  it('newAgentSession：视图重置 + 草稿标记置位（懒建语义不变，列表据此渲染草稿行）', async () => {
    useTestStore.setState({ agentSessionId: 'session-a', draftSession: false });
    await useTestStore.getState().newAgentSession();
    expect(useTestStore.getState().agentSessionId).toBeNull();
    expect(useTestStore.getState().agentMessages).toEqual([]);
    expect(useTestStore.getState().draftSession).toBe(true);
  });

  it('懒建会话落地：草稿清 + 列表刷新（历史面板实时看到新条目）', async () => {
    useTestStore.setState({ draftSession: true });
    apiMocks.createAgentSession.mockResolvedValue({ id: 'session-new', messages: [] });
    apiMocks.listAgentSessions.mockResolvedValue([
      { id: 'session-new', projectPath: 'I:/project-a' },
    ]);
    apiMocks.streamAgentMessage.mockResolvedValue({ status: 'completed' });

    await useTestStore.getState().sendAgentMessage('第一条');

    expect(useTestStore.getState().agentSessionId).toBe('session-new');
    expect(useTestStore.getState().draftSession).toBe(false);
    // 建会话瞬间刷新列表（fire-and-forget → waitFor 兑现）。
    await vi.waitFor(() => expect(apiMocks.listAgentSessions).toHaveBeenCalled());
  });

  it('切到真会话：草稿清（点过「新会话」又改选历史的路径）', async () => {
    useTestStore.setState({ draftSession: true });
    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'session-b',
      projectPath: 'I:/project-a',
      messages: [],
      permissionMode: 'suggest',
      behaviorMode: 'normal',
    });
    await useTestStore.getState().switchAgentSession('session-b');
    expect(useTestStore.getState().agentSessionId).toBe('session-b');
    expect(useTestStore.getState().draftSession).toBe(false);
  });

  it('项目重置：草稿清（新项目视图 ≠ 用户点了「新会话」）', () => {
    useTestStore.setState({ draftSession: true });
    useTestStore.getState().resetAgentForProjectSwitch();
    void useTestStore
      .getState()
      .resumeAgentAfterProjectAssociation(useTestStore.getState().currentProject!.path!);
    expect(useTestStore.getState().draftSession).toBe(false);
  });
});

describe('ordinal transport snapshot restore', () => {
  it('preserves complete pending snapshot data through the existing restore hook', async () => {
    const ordinalDomains = {
      status: 'unbound' as const,
      reason: 'registration-unavailable' as const,
    };
    const ref = {
      projectPath: 'I:/project-a',
      sessionId: 'session-ordinal',
      questionId: 'read-context:snapshot',
      conversationId: '1',
      entryId: '2',
      sha256: 'd'.repeat(64),
    };
    const readContextChoices = [
      {
        episodeId: 'chapter-1',
        selection: {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'author' as const,
        },
      },
    ];
    const question = {
      questionId: ref.questionId,
      question: 'Scope',
      candidates: [{ headline: 'Option' }],
      createdAt: 1,
      ordinalDomains,
      readContextChoices,
      readContextQuestion: ref,
    };
    const upsert = vi.fn();
    const store = create<
      AgentSessionSlice & {
        currentProject: { path: string };
        upsertPendingQuestion: typeof upsert;
        restoreNativeAuthorProposals: () => Promise<boolean>;
      }
    >()((...args) => ({
      currentProject: { path: 'I:/project-a' },
      activeChapterId: null,
      fieldMetadata: {},
      pendingDiffsBySession: {},
      pendingToolConfirmBySession: {},
      pendingPassageResolveBySession: {},
      upsertPendingQuestion: upsert,
      restoreNativeAuthorProposals: async () => true,
      ...createAgentSessionSlice(
        ...(args as unknown as Parameters<typeof createAgentSessionSlice>),
      ),
    }));
    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'session-ordinal',
      agentName: 'writer',
      messages: [],
      pendingQuestions: [question],
    });
    await store.getState().switchAgentSession('session-ordinal');
    expect(upsert).toHaveBeenCalledWith('session-ordinal', question);
    expect(upsert.mock.calls[0][1]).toBe(question);
    expect(store.getState().agentError).toBeNull();
  });
});

describe('P1R1 #3 — 切项目 runState 归位与 cancelAgent 串行防回弹竞态', () => {
  beforeEach(() => {
    apiMocks.createAgentSession.mockReset();
    apiMocks.fetchAgentSession.mockReset();
    apiMocks.listAgentSessions.mockReset().mockResolvedValue([]);
    apiMocks.streamAgentMessage.mockReset();
    useToastStore.setState({ toasts: [] });
    (globalThis.window as any) = globalThis.window ?? {};
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn(async () => undefined) } };
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentSessionId: 'session-a',
      agentMessages: [],
      agentSessions: [],
      activeSessionRunning: false,
      agentSessionStatus: null,
      agentRunStates: {},
      runOutcomeBySession: {},
      agentError: null,
      pendingDiffsBySession: {},
      pendingToolConfirmBySession: {},
    });
  });

  it('运行中从项目 A 切到项目 B 后，原项目 streamAgentMessage 结束仍会将 agentRunStates 归位 idle（不永久假忙）', async () => {
    const streamA = deferred<{ status: 'completed' }>();
    apiMocks.streamAgentMessage.mockReturnValueOnce(streamA.promise);

    await useTestStore.getState().sendAgentMessage('在项目 A 发送');
    expect(useTestStore.getState().agentRunStates['session-a']?.phase).toBe('running');

    // Switch Project A -> Project B while Project A stream is still in flight
    useTestStore.setState({ currentProject: { path: 'I:/project-b' } });
    useTestStore.getState().resetAgentForProjectSwitch();
    expect(useTestStore.getState().agentRunStates['session-a']?.phase).toBe('running');

    streamA.resolve({ status: 'completed' });
    await vi.waitFor(() => {
      expect(useTestStore.getState().agentRunStates['session-a']?.phase).toBe('idle');
    });
    expect(useTestStore.getState().currentProject?.path).toBe('I:/project-b');
    expect(useTestStore.getState().activeSessionRunning).toBe(false);
  });

  it('运行中切项目后，原项目 streamAgentMessage 返回 error 或 rejected 时同样正确归位', async () => {
    const streamErr = deferred<{ status: 'error' }>();
    apiMocks.streamAgentMessage.mockReturnValueOnce(streamErr.promise);

    await useTestStore.getState().sendAgentMessage('会报错的一轮');
    useTestStore.setState({ currentProject: { path: 'I:/project-b' } });
    useTestStore.getState().resetAgentForProjectSwitch();

    streamErr.resolve({ status: 'error' });
    await vi.waitFor(() => {
      expect(useTestStore.getState().agentRunStates['session-a']?.phase).toBe('error');
    });

    // Rejected (non-session_run_active) after switching away must also reset to idle without firing Project B toast
    const streamRej = deferred<{
      status: 'rejected';
      code: string;
      heldBySessionId: string;
      projectPath: string;
    }>();
    apiMocks.streamAgentMessage.mockReturnValueOnce(streamRej.promise);
    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentSessionId: 'session-a2',
      activeSessionRunning: false,
    });
    await useTestStore.getState().sendAgentMessage('会被占用的发送');
    useTestStore.setState({ currentProject: { path: 'I:/project-b' } });
    useTestStore.getState().resetAgentForProjectSwitch();

    streamRej.resolve({
      status: 'rejected',
      code: 'project_run_active',
      heldBySessionId: 'other-sess',
      projectPath: 'I:/project-a',
    });
    await vi.waitFor(() => {
      expect(useTestStore.getState().agentRunStates['session-a2']?.phase).toBe('idle');
    });
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('cancelAgent 先 await abortAgentRun 再调 fetchAgentSession，且防止后端旧 running 状态覆盖已 aborted 状态', async () => {
    const abortGate = deferred<void>();
    const abortSpy = vi.fn(() => abortGate.promise);
    (window as any).closureDesktop = { agent: { abortAgentRun: abortSpy } };
    apiMocks.fetchAgentSession.mockResolvedValueOnce({
      id: 'session-a',
      status: 'running',
      messages: [
        { id: 'm1', role: 'assistant', content: '部分输出', streaming: true, createdAt: 1 },
      ],
    });

    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentSessionId: 'session-a',
      activeSessionRunning: true,
      agentSessionStatus: 'running',
      agentRunStates: {
        'session-a': {
          sessionId: 'session-a',
          phase: 'running',
          projectPath: 'I:/project-a',
          updatedAt: 1,
        },
      },
    });

    useTestStore.getState().cancelAgent();

    expect(abortSpy).toHaveBeenCalledWith('session-a');
    expect(useTestStore.getState().agentSessionStatus).toBe('aborted');
    expect(useTestStore.getState().activeSessionRunning).toBe(false);
    // Must NOT call fetchAgentSession before abortAgentRun resolves
    await Promise.resolve();
    expect(apiMocks.fetchAgentSession).not.toHaveBeenCalled();

    abortGate.resolve();
    await vi.waitFor(() => {
      expect(apiMocks.fetchAgentSession).toHaveBeenCalledWith('session-a', 'I:/project-a');
    });
    await vi.waitFor(() => {
      expect(useTestStore.getState().agentMessages).toHaveLength(1);
    });
    // Must NOT regress back to 'running' even if backend snapshot still reported 'running'
    expect(useTestStore.getState().agentSessionStatus).toBe('aborted');
    expect(useTestStore.getState().agentMessages[0]?.streaming).toBe(false);
  });

  it('cancelAgent 在 abortAgentRun 或 fetchAgentSession 抛错时安全吞错不产生未捕获拒绝', async () => {
    const abortSpy = vi.fn(async () => {
      throw new Error('abort ipc disconnected');
    });
    (window as any).closureDesktop = { agent: { abortAgentRun: abortSpy } };
    apiMocks.fetchAgentSession.mockRejectedValueOnce(new Error('fetch failed'));

    useTestStore.setState({
      currentProject: { path: 'I:/project-a' },
      agentSessionId: 'session-a',
      activeSessionRunning: true,
      agentSessionStatus: 'running',
    });

    useTestStore.getState().cancelAgent();

    await vi.waitFor(() => {
      expect(apiMocks.fetchAgentSession).toHaveBeenCalledWith('session-a', 'I:/project-a');
    });
    expect(useTestStore.getState().agentSessionStatus).toBe('aborted');
    expect(useTestStore.getState().activeSessionRunning).toBe(false);
  });
});
