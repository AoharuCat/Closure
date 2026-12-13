/**
 * U-501（task 09-25 W3）：子会话/孤儿 stub 清理面——UI 层（implement.md W3 测试清单 8 用例）。
 *
 * ① 开关关 = 现行为零 diff（list IPC opts 缺席形态对拍）+ 开关开 = includeAllRoles 透传；
 * ② 开关开 child/stub 行渲染 + 三类徽标（子会话/链桩/孤儿——机械谓词）；
 * ③ 级联勾/不勾两路 + deleted[] 逐 id 清理族（tombstone 断言——防被 abort 子终态事件僵尸复活）；
 * ④ 拒删 reason 'chain-run-active' → toast 人话文案（三层 CR-6——agentError 在消息区
 *    会被常开历史面板遮挡；shell 两形态〔回填位/词表〕在 W2 shell 测试钉死，UI 侧只消费
 *    结构化 reason 不做文本匹配）；
 * ⑤ 开关开时 run 结束刷新不打穿（F4 核心——无参刷新经 slice 缺省参解析携带开关态）；
 * ⑥ backgroundBadges 不虚增（开关开着时 running child 不进头部徽标计数）；
 * ⑦ stub 行只读检视态（switchAgentSession 按 agentName 词表归 child 式——F9）；
 * ⑧ auto-resume / projectRunBusy 防御零回归（开关开时 auto-resume 仍跳过 child/stub）。
 *
 * harness：注入 seam mock（spec/ui/testing——vi.mock api/agent 整体替换 IPC 边界、
 * 真模块展开保纯函数；window.orisonDesktop 只挂 abortAgentRun）。
 */
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';

// Fluent DeleteConfirmDialog portals its surface; query its buttons through the
// alertdialog role instead of removed legacy classes (F3 review R-1).
function deleteConfirmButtons() {
  const dialog = screen.getByRole('alertdialog');
  return {
    confirm: within(dialog).getByRole('button', { name: 'Delete' }),
    cancel: within(dialog).getByRole('button', { name: 'Cancel' }),
  };
}

const apiMocks = vi.hoisted(() => ({
  createAgentSession: vi.fn(async () => ({ id: 'leader-1', messages: [] })),
  fetchAgentSession: vi.fn(async () => ({ id: 'leader-1', status: 'idle', messages: [] })),
  setAgentSessionMode: vi.fn(async () => ({ ok: true })),
  setAgentSessionBehaviorMode: vi.fn(async () => ({ ok: true })),
  setAgentSessionParticipationGear: vi.fn(async () => ({ ok: true })),
  deleteAgentSession: vi.fn(async (id: string) => ({ ok: true as const, deleted: [id] })),
  listAgentSessions: vi.fn(async () => [] as any[]),
  streamAgentMessage: vi.fn(async () => ({ status: 'completed' })),
  listAgentBgTasks: vi.fn(async () => ({ tasks: [] as any[] })),
  listAgentSkills: vi.fn(async () => [] as any[]),
  abortAgentRun: vi.fn(async () => true),
}));

vi.mock('../src/shared/api/agent', async (importOriginal) => {
  // 真模块展开（类型 + 纯函数零依赖面），仅 IPC 边界函数替换。
  const actual = await importOriginal<typeof import('../src/shared/api/agent')>();
  return {
    ...actual,
    createAgentSession: (...args: unknown[]) => apiMocks.createAgentSession(...(args as [any])),
    fetchAgentSession: (...args: unknown[]) => apiMocks.fetchAgentSession(...(args as [any])),
    setAgentSessionMode: (...args: unknown[]) => apiMocks.setAgentSessionMode(...(args as [any])),
    setAgentSessionBehaviorMode: (...args: unknown[]) =>
      apiMocks.setAgentSessionBehaviorMode(...(args as [any])),
    setAgentSessionParticipationGear: (...args: unknown[]) =>
      apiMocks.setAgentSessionParticipationGear(...(args as [any])),
    deleteAgentSession: (...args: unknown[]) => apiMocks.deleteAgentSession(...(args as [any])),
    listAgentSessions: (...args: unknown[]) => apiMocks.listAgentSessions(...(args as [any])),
    streamAgentMessage: (...args: unknown[]) => apiMocks.streamAgentMessage(...(args as [any])),
    listAgentBgTasks: (...args: unknown[]) => apiMocks.listAgentBgTasks(...(args as [any])),
    listAgentSkills: (...args: unknown[]) => apiMocks.listAgentSkills(...(args as [any])),
    abortAgentRun: (...args: unknown[]) => apiMocks.abortAgentRun(...(args as [any])),
  };
});

import { __clearAgentEventTracks, isSessionDeleted } from '../src/shared/store/agentEvents';
import { __clearAgentStreamBuffers } from '../src/shared/store/agentStreamBuffer';
import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import { estimateCascadeChildCount } from '../src/shared/store/projectRunBusy';
import { useToastStore } from '../src/shared/store/toastStore';

// ── Part A harness：最小 slice store（mirror agentBgDecoupleUi useSliceStore 谱）──

type SliceTestState = AgentSessionSlice & {
  currentProject: { path?: string } | null;
  activeChapterId: string | null;
  clearSessionPending: ReturnType<typeof vi.fn>;
  clearPausedReviewFor: ReturnType<typeof vi.fn>;
  clearPendingPatchFor: ReturnType<typeof vi.fn>;
  clearReviewLocalStateFor: ReturnType<typeof vi.fn>;
  restoreNativeAuthorProposals: (sessionId: string) => Promise<boolean>;
};

const useSliceStore = create<SliceTestState>()((...args) => ({
  currentProject: null,
  activeChapterId: null,
  clearSessionPending: vi.fn(),
  clearPausedReviewFor: vi.fn(),
  clearPendingPatchFor: vi.fn(),
  clearReviewLocalStateFor: vi.fn(),
  // Session switching awaits this cross-slice seam; proposal behavior has its own tests.
  restoreNativeAuthorProposals: vi.fn(async () => true),
  ...createAgentSessionSlice(...args),
}));

const PROJECT = 'I:/p-u501';

const leaderRow = (id: string) => ({
  id,
  title: id,
  projectPath: PROJECT,
  updatedAt: 1,
  messageCount: 2,
});
const childRow = (id: string, parentId: string) => ({
  id,
  title: id,
  projectPath: PROJECT,
  updatedAt: 2,
  messageCount: 1,
  sessionRole: 'child' as const,
  parentId,
});
const stubRow = (id: string) => ({
  id,
  title: id,
  projectPath: PROJECT,
  updatedAt: 3,
  messageCount: 0,
  agentName: 'chapter-chain-dogfood',
});

beforeEach(() => {
  __clearAgentEventTracks();
  __clearAgentStreamBuffers();
  for (const mock of Object.values(apiMocks)) mock.mockClear();
  apiMocks.fetchAgentSession.mockResolvedValue({ id: 'leader-1', status: 'idle', messages: [] });
  apiMocks.listAgentSessions.mockResolvedValue([]);
  apiMocks.deleteAgentSession.mockImplementation(async (id: string) => ({
    ok: true as const,
    deleted: [id],
  }));
  (globalThis as any).window = globalThis.window ?? {};
  (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn(async () => true) } };
  localStorage.clear();
  // CR-6：拒删反馈走 toast——计数按测清（mirror agentBgDecoupleUi 谱）。
  useToastStore.setState({ toasts: [] });
  // 跨 slice 清理面 mock 计数按测清（文件级单 spy 纪律——store 创建期挂靠、血统恒同引用）。
  (useSliceStore.getState().clearSessionPending as ReturnType<typeof vi.fn>).mockClear();
  (useSliceStore.getState().clearPausedReviewFor as ReturnType<typeof vi.fn>).mockClear();
  (useSliceStore.getState().clearPendingPatchFor as ReturnType<typeof vi.fn>).mockClear();
  (useSliceStore.getState().clearReviewLocalStateFor as ReturnType<typeof vi.fn>).mockClear();
  useSliceStore.setState({
    currentProject: { path: PROJECT },
    agentSessionId: null,
    agentMessages: [],
    agentSessions: [],
    activeSessionRunning: false,
    agentRunStates: {},
    agentError: null,
    sessionSwitching: false,
    draftSession: false,
    agentViewReadonly: false,
    agentViewSessionRole: null,
    agentParentSessionId: null,
    bgTasksByChildSession: {},
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    modelFallbackNotices: {},
    modelSelectionNotices: {},
    activeModelBySession: {},
    contextUsageBySession: {},
    bridgeNoticesBySession: {},
    runOutcomeBySession: {},
    chainTimelineBySession: {},
    escalateFindingsBySession: {},
    sessionListIncludeChildren: false,
  } as any);
});

afterEach(() => cleanup());

// ── ①⑤ 开关：opts 透传 + F4 无参刷新携带开关态 ──

describe('U-501 W3：开关 opts 透传 + 刷新不打穿（F4）', () => {
  it('① 开关关（默认）：list IPC opts 缺席——现行为零 diff 对拍（AC1）', async () => {
    await useSliceStore.getState().loadAgentSessions();
    expect(apiMocks.listAgentSessions).toHaveBeenCalledWith(PROJECT, undefined);
  });

  it('开关开：includeAllRoles 透传；关回：opts 回缺席（FR-1）', async () => {
    useSliceStore.getState().setSessionListIncludeChildren(true);
    await vi.waitFor(
      () =>
        expect(apiMocks.listAgentSessions).toHaveBeenLastCalledWith(PROJECT, {
          includeAllRoles: true,
        }),
      { timeout: 30_000 },
    );

    useSliceStore.getState().setSessionListIncludeChildren(false);
    await vi.waitFor(
      () => expect(apiMocks.listAgentSessions).toHaveBeenLastCalledWith(PROJECT, undefined),
      { timeout: 30_000 },
    );
  });

  it('⑤ F4 核心：开关开时无参刷新（run 结束/挂载/懒建/自动接续四点同形态）携带开关态，child/stub 行不刷没', async () => {
    apiMocks.listAgentSessions.mockResolvedValue([
      stubRow('stub-1'),
      childRow('child-1', 'leader-1'),
      leaderRow('leader-1'),
    ]);
    useSliceStore.getState().setSessionListIncludeChildren(true);
    await vi.waitFor(() => expect(useSliceStore.getState().agentSessions).toHaveLength(3), {
      timeout: 30_000,
    });

    // run 结束刷新形态 = 无参调用——经 slice 缺省参解析携带开关态。
    apiMocks.listAgentSessions.mockClear();
    await useSliceStore.getState().loadAgentSessions();
    expect(apiMocks.listAgentSessions).toHaveBeenCalledWith(PROJECT, { includeAllRoles: true });
    // 行未刷没（返回同口径数据——includeAllRoles 在场才含 child/stub）。
    expect(useSliceStore.getState().agentSessions.map((s) => s.id)).toEqual([
      'stub-1',
      'child-1',
      'leader-1',
    ]);
  });

  it('in-flight 去重按 opts 分道：开关翻转后的新拉不复用在途旧 opts 结果', async () => {
    let resolveSlow: (v: any[]) => void = () => {};
    apiMocks.listAgentSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSlow = resolve;
        }),
    );
    const slowLoad = useSliceStore.getState().loadAgentSessions(); // 开关关口径的在途拉取
    // 开关翻转（不同 opts）→ 不共享在途 fetch，独立新拉。
    useSliceStore.getState().setSessionListIncludeChildren(true);
    await vi.waitFor(
      () =>
        expect(apiMocks.listAgentSessions).toHaveBeenLastCalledWith(PROJECT, {
          includeAllRoles: true,
        }),
      { timeout: 30_000 },
    );
    // 旧 opts 结果后到——token 已被新拉 bump，不得覆写新口径列表。
    resolveSlow([leaderRow('stale-row')]);
    await slowLoad;
    expect(useSliceStore.getState().agentSessions.map((s) => s.id)).not.toContain('stale-row');
  });
});

// ── ③④ 删除：级联两路 + deleted[] 逐 id 清理族 + 拒删文案 ──

describe('U-501 W3：deleteAgentSession 级联 + 逐 id 清理族（F3）+ 拒删（FR-6）', () => {
  it('③ 勾级联：cascade 透传 + deleted[] 逐 id 清理（列表/run 态/bg 条目/tombstone）', async () => {
    useSliceStore.setState({
      agentSessions: [
        leaderRow('leader-1'),
        childRow('child-1', 'leader-1'),
        childRow('child-2', 'leader-1'),
        leaderRow('other'),
      ] as any,
      agentRunStates: {
        'child-1': {
          sessionId: 'child-1',
          phase: 'running',
          projectPath: PROJECT,
          sessionRole: 'child',
          updatedAt: 1,
        },
      },
      bgTasksByChildSession: {
        'child-1': {
          taskId: 't1',
          childSessionId: 'child-1',
          parentSessionId: 'leader-1',
          role: 'researcher-agent',
          status: 'running',
          notify: 'toast',
          projectPath: PROJECT,
          startedAt: 1,
          updatedAt: 1,
        },
      },
    } as any);
    apiMocks.deleteAgentSession.mockResolvedValue({
      ok: true as const,
      deleted: ['leader-1', 'child-1', 'child-2'],
    });
    apiMocks.listAgentSessions.mockResolvedValue([leaderRow('other')]); // 刷新对账 = 磁盘真相

    await useSliceStore.getState().deleteAgentSession('leader-1', { cascade: true });

    expect(apiMocks.deleteAgentSession).toHaveBeenCalledWith('leader-1', PROJECT, {
      cascade: true,
    });
    // leader 行删除保留 UI 侧预 abort（CR-T1-029 既有语义——runtime 不 abort leader 自身 runLoop）。
    expect((window as any).closureDesktop.agent.abortAgentRun).toHaveBeenCalledWith('leader-1');
    // 逐 id 清理族：run 态 + bg 条目随每个 deleted id 消亡。
    expect(useSliceStore.getState().agentRunStates['child-1']).toBeUndefined();
    expect(useSliceStore.getState().bgTasksByChildSession['child-1']).toBeUndefined();
    // tombstone 逐 id 在位（F3——被 abort 的 bg 子终态事件不僵尸复活）。
    expect(isSessionDeleted('leader-1')).toBe(true);
    expect(isSessionDeleted('child-1')).toBe(true);
    expect(isSessionDeleted('child-2')).toBe(true);
    // 清理族动作逐 id 调用（键控挂起卡清理四件套）。
    const clearPending = useSliceStore.getState().clearSessionPending;
    for (const id of ['leader-1', 'child-1', 'child-2']) {
      expect(clearPending).toHaveBeenCalledWith(id);
    }
    // 列表刷新后 = 磁盘真相（leader + 两子消失，other 留）。
    await vi.waitFor(
      () => expect(useSliceStore.getState().agentSessions.map((s) => s.id)).toEqual(['other']),
      { timeout: 30_000 },
    );
  });

  it('③ 不勾（缺省单删）：两参形态 wire 不变 + 子留 + 子不误清', async () => {
    useSliceStore.setState({
      agentSessions: [leaderRow('leader-1'), childRow('child-1', 'leader-1')] as any,
    } as any);
    apiMocks.deleteAgentSession.mockResolvedValue({ ok: true as const, deleted: ['leader-1'] });
    apiMocks.listAgentSessions.mockResolvedValue([childRow('child-1', 'leader-1')]); // 子留磁盘

    await useSliceStore.getState().deleteAgentSession('leader-1');

    // 缺省路径 wire 形态与旧两参调用一致（AC1 缺省零变精神）。
    expect(apiMocks.deleteAgentSession).toHaveBeenCalledWith('leader-1', PROJECT);
    await vi.waitFor(
      () => expect(useSliceStore.getState().agentSessions.map((s) => s.id)).toEqual(['child-1']),
      { timeout: 30_000 },
    );
    // 子未被误清（不勾子留——经开关可见为孤儿行）。
    expect(isSessionDeleted('child-1')).toBe(false);
  });

  it('④ 拒删 reason chain-run-active：toast 人话文案（非消息区 agentError——CR-6）+ 列表/清理族全不动', async () => {
    useSliceStore.setState({
      agentSessions: [stubRow('stub-1')] as any,
      agentRunStates: {
        'stub-1': { sessionId: 'stub-1', phase: 'running', projectPath: PROJECT, updatedAt: 1 },
      },
    } as any);
    apiMocks.deleteAgentSession.mockResolvedValue({
      ok: false as const,
      reason: 'chain-run-active' as const,
    });

    await useSliceStore.getState().deleteAgentSession('stub-1');

    // CR-6：拒删反馈走 toast（历史面板常开时消息区 agentError 被面板遮挡）；agentError 不写
    //（resolvedLocale 缺省 → zh-CN 文案）。
    expect(useSliceStore.getState().agentError).toBeNull();
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].level).toBe('warning');
    expect(toasts[0].message).toContain('写作链');
    expect(useSliceStore.getState().agentSessions.map((s) => s.id)).toEqual(['stub-1']);
    expect(useSliceStore.getState().agentRunStates['stub-1']).toBeDefined(); // 清理族未跑
    expect(isSessionDeleted('stub-1')).toBe(false);
  });

  it('④b FR-6 修正：派生行（child/stub）删除不做 UI 侧预 abort——在途链不被拒删前的 abort 掐死；leader 行保守 abort 保留', async () => {
    // child 行删除：runtime.deleteSession 内聚 cancelBgTasksForChildSession（先 abort 后删
    // 语义在 runtime）——UI 不预 abort。
    useSliceStore.setState({
      agentSessions: [childRow('child-1', 'leader-1'), stubRow('stub-1')] as any,
    } as any);
    apiMocks.deleteAgentSession.mockResolvedValue({ ok: true as const, deleted: ['child-1'] });
    apiMocks.listAgentSessions.mockResolvedValue([stubRow('stub-1')]);

    await useSliceStore.getState().deleteAgentSession('child-1');
    expect((window as any).closureDesktop.agent.abortAgentRun).not.toHaveBeenCalled();

    // stub 行删除（如被守卫拒——shell 侧钉）同样不预 abort（re-extract 的 abort controller
    // 注册在 stub id 下，预 abort 会把守卫要保护的链掐死）。
    (window as any).closureDesktop.agent.abortAgentRun.mockClear();
    apiMocks.deleteAgentSession.mockResolvedValue({ ok: true as const, deleted: ['stub-1'] });
    apiMocks.listAgentSessions.mockResolvedValue([]);
    await useSliceStore.getState().deleteAgentSession('stub-1');
    expect((window as any).closureDesktop.agent.abortAgentRun).not.toHaveBeenCalled();

    // 列表行缺席（陈旧列表/非 UI 入口）回退保守 abort（leader 形态语义不变）。
    (window as any).closureDesktop.agent.abortAgentRun.mockClear();
    useSliceStore.setState({ agentSessions: [] } as any);
    apiMocks.deleteAgentSession.mockResolvedValue({ ok: true as const, deleted: ['leader-x'] });
    await useSliceStore.getState().deleteAgentSession('leader-x');
    expect((window as any).closureDesktop.agent.abortAgentRun).toHaveBeenCalledWith('leader-x');
  });

  it('④c CR-5 ghost 行零删除结果：仍刷新列表对账（stale 行随刷新消失，不永留）', async () => {
    // 列表有 stale 行而磁盘已无（外部删除/中途失败残留）——runtime 返空 deleted。
    useSliceStore.setState({ agentSessions: [leaderRow('ghost-row')] } as any);
    apiMocks.deleteAgentSession.mockResolvedValue({ ok: true as const, deleted: [] as string[] });
    apiMocks.listAgentSessions.mockResolvedValue([]); // 刷新对账 = 磁盘真相（空）

    await useSliceStore.getState().deleteAgentSession('ghost-row');

    await vi.waitFor(
      () => expect(useSliceStore.getState().agentSessions.map((s) => s.id)).toEqual([]),
      { timeout: 30_000 },
    );
    expect(apiMocks.listAgentSessions).toHaveBeenCalled(); // 早退前已发起刷新
  });
});

// ── ⑦ stub 检视态 + ⑧ auto-resume 防御 ──

describe('U-501 W3：stub 检视态（F9）+ auto-resume 防御零回归', () => {
  it('⑦ 切进链 stub（sessionRole 缺席 + agentName 词表命中）：归 child 式只读检视态，父缺 → parent null', async () => {
    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'stub-1',
      projectPath: PROJECT,
      status: 'idle',
      messages: [],
      agentName: 'chapter-chain-dogfood',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
    });
    await useSliceStore.getState().switchAgentSession('stub-1');
    const s = useSliceStore.getState();
    expect(s.agentViewReadonly).toBe(true);
    expect(s.agentViewSessionRole).toBe('child');
    expect(s.agentParentSessionId).toBeNull(); // stub 无 parentId → 返回键回落草稿态（既有路径）
  });

  it('⑦ 对照：agentName 非词表（普通 leader，sessionRole 缺席）→ 落 primary 非只读（不误伤）', async () => {
    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'leader-x',
      projectPath: PROJECT,
      status: 'idle',
      messages: [],
      agentName: 'writer',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
    });
    await useSliceStore.getState().switchAgentSession('leader-x');
    expect(useSliceStore.getState().agentViewReadonly).toBe(false);
    expect(useSliceStore.getState().agentViewSessionRole).toBe('primary');
  });

  it('⑧ 开关开着时 auto-resume 仍跳过 child/stub（isPrimaryListableSession 消费面零回归）', async () => {
    apiMocks.listAgentSessions.mockResolvedValue([
      stubRow('stub-1'),
      childRow('child-1', 'leader-1'),
      leaderRow('leader-row'),
    ]);
    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'leader-row',
      projectPath: PROJECT,
      status: 'idle',
      messages: [],
      permissionMode: 'suggest',
      behaviorMode: 'normal',
    });
    useSliceStore.getState().setSessionListIncludeChildren(true);
    await vi.waitFor(() => expect(useSliceStore.getState().agentSessions).toHaveLength(3), {
      timeout: 30_000,
    });

    useSliceStore.getState().resetAgentForProjectSwitch();
    void useSliceStore
      .getState()
      .resumeAgentAfterProjectAssociation(useSliceStore.getState().currentProject!.path!);
    await vi.waitFor(() => expect(useSliceStore.getState().agentSessionId).toBe('leader-row'), {
      timeout: 30_000,
    });
    // 接管目标只 fetch 用户会话（child/stub 未被接管）。
    expect(apiMocks.fetchAgentSession.mock.calls.at(-1)?.[0]).toBe('leader-row');
  });

  it('⑧ 列表仅剩 child/stub（开关开）：auto-resume 不接管，保持空白视图', async () => {
    apiMocks.listAgentSessions.mockResolvedValue([
      stubRow('stub-1'),
      childRow('child-1', 'stub-1'),
    ]);
    useSliceStore.getState().resetAgentForProjectSwitch();
    void useSliceStore
      .getState()
      .resumeAgentAfterProjectAssociation(useSliceStore.getState().currentProject!.path!);
    await vi.waitFor(() => expect(useSliceStore.getState().agentSessions).toHaveLength(2), {
      timeout: 30_000,
    });
    expect(useSliceStore.getState().agentSessionId).toBeNull();
  });
});

// ── Part B：组件面（真 appStore——mirror agentHistoryRail harness）──

import { AgentHistory } from '../src/features/agent-panel/AgentHistory';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { useAppStore } from '../src/shared/store/appStore';

describe('U-501 W3 组件：AgentHistory 开关/徽标/级联确认框', () => {
  beforeEach(() => {
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'P', path: PROJECT, type: 'novel' },
      resolvedLocale: 'en-US',
      agentMessages: [],
      activeSessionRunning: false,
      agentError: null,
      agentSessionId: null,
      agentRunStates: {},
      agentSessions: [],
      draftSession: false,
      sessionListIncludeChildren: false,
      pendingToolConfirmBySession: {},
      pendingDiffsBySession: {},
      pendingPatchBySession: {},
      pausedReviewBySession: {},
      newAgentSession: vi.fn().mockResolvedValue(undefined),
      switchAgentSession: vi.fn().mockResolvedValue(undefined),
      loadAgentSkills: vi.fn().mockResolvedValue(undefined),
      toggleAgentExpanded: vi.fn(),
    } as any);
    // AgentPanel's tree now includes F1/F3 Fluent adapters; jsdom needs the
    // standard globals they observe.
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  // ⑥ must stay FIRST in this describe: it renders the full AgentPanel (whose
  // tree mounts a fresh Keyborg core via Fluent's focus-visible polyfill), and
  // that creation collides with user-event's getter-only focus descriptor once
  // any earlier test has used userEvent in this file. Placement, not logic.
  it('⑥ backgroundBadges 不虚增：开关开着时 running child 不进头部徽标计数（F4）', () => {
    useAppStore.setState({
      agentSessionId: 'leader-view',
      agentSessions: [
        { ...leaderRow('leader-2'), sessionRole: 'primary' as const },
        { ...childRow('child-9', 'leader-2'), sessionRole: 'child' as const },
      ] as any,
      agentRunStates: {
        'leader-2': { sessionId: 'leader-2', phase: 'running', projectPath: PROJECT, updatedAt: 1 },
        'child-9': {
          sessionId: 'child-9',
          phase: 'running',
          projectPath: PROJECT,
          sessionRole: 'child',
          updatedAt: 1,
        },
      },
    } as any);
    render(<AgentPanel />);
    const capsule = screen.getByRole('button', { name: /Background tasks: 1 running/i });
    // 计数 = 1（仅 leader-2；child-9 running 不进头部聚合——任务胶囊与子代理条分道承载）。
    expect(capsule).toHaveClass('wb-task-capsule');
    expect(capsule).toHaveTextContent('1 running');
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({
      agentSessions: [],
      sessionListIncludeChildren: false,
      agentRunStates: {},
      agentSessionId: null,
    } as any);
  });

  it('② 开关开列表含派生行：子会话/链桩/孤儿三类徽标渲染（机械谓词）', () => {
    useAppStore.setState({
      agentSessions: [
        leaderRow('leader-1'),
        childRow('child-1', 'leader-1'), // 父在 → 仅子会话徽标
        childRow('orphan-1', 'ghost'), // 父缺 → 子会话 + 孤儿双徽标
        stubRow('stub-1'), // 链桩徽标（sessionRole 缺席按 agentName 判）
      ] as any,
    });
    render(<AgentHistory onClose={vi.fn()} />);
    expect(document.querySelectorAll('.agent-history-role-badge--child').length).toBe(2);
    expect(document.querySelectorAll('.agent-history-role-badge--stub').length).toBe(1);
    expect(document.querySelectorAll('.agent-history-role-badge--orphan').length).toBe(1);
    // 开关钮在场，默认关。
    const toggle = screen.getByRole('button', { name: 'Show derived sessions' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
  });

  it('开关钮点击：翻转 slice 态 + includeAllRoles 重拉（真 slice action 走 mock api）', async () => {
    render(<AgentHistory onClose={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: 'Show derived sessions' });
    await userEvent.click(toggle);
    await vi.waitFor(
      () =>
        expect(apiMocks.listAgentSessions).toHaveBeenLastCalledWith(PROJECT, {
          includeAllRoles: true,
        }),
      { timeout: 30_000 },
    );
    expect(useAppStore.getState().sessionListIncludeChildren).toBe(true);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
  });

  it('③ 级联确认框：N 预估从列表机械算（fork 不计）+ 默认勾选；确认 → cascade 透传', async () => {
    const fullList = [
      leaderRow('leader-1'),
      childRow('child-1', 'leader-1'),
      childRow('child-2', 'leader-1'),
      // fork 后代：parentId 同指 leader 但绝不级联——预估也不计（误删用户会话 = 数据丢失级）。
      { ...leaderRow('fork-1'), sessionRole: 'fork' as const, parentId: 'leader-1' },
    ];
    useAppStore.setState({ agentSessions: fullList as any });
    // CR-2①：确认框打开时组件会另发一次 includeAllRoles 全量拉取刷新 N——mock 返回同图
    //（刷新后 N 稳定不闪变）。
    apiMocks.listAgentSessions.mockResolvedValue(fullList);
    apiMocks.deleteAgentSession.mockResolvedValue({
      ok: true as const,
      deleted: ['leader-1', 'child-1', 'child-2'],
    });
    render(<AgentHistory onClose={vi.fn()} />);

    const row = screen
      .getByRole('button', { name: /leader-1/ })
      .closest('.agent-history-item') as HTMLElement;
    await userEvent.click(within(row).getByTitle('Delete conversation'));

    // 级联复选：默认勾选 + N=2（两 child，fork 不计）。
    const checkbox = document.querySelector(
      '.delete-confirm-cascade input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(true);
    await vi.waitFor(
      () => {
        expect(document.querySelector('.delete-confirm-cascade')?.textContent).toContain('2');
      },
      { timeout: 30_000 },
    );

    await userEvent.click(deleteConfirmButtons().confirm);
    await vi.waitFor(
      () =>
        expect(apiMocks.deleteAgentSession).toHaveBeenCalledWith('leader-1', PROJECT, {
          cascade: true,
        }),
      { timeout: 30_000 },
    );
  });

  it('③ 取消勾选：确认 → 缺省单删（两参形态，子留）', async () => {
    const fullList = [leaderRow('leader-1'), childRow('child-1', 'leader-1')];
    useAppStore.setState({ agentSessions: fullList as any });
    apiMocks.listAgentSessions.mockResolvedValue(fullList); // CR-2① 全量拉取同图
    apiMocks.deleteAgentSession.mockResolvedValue({ ok: true as const, deleted: ['leader-1'] });
    render(<AgentHistory onClose={vi.fn()} />);

    const row = screen
      .getByRole('button', { name: /leader-1/ })
      .closest('.agent-history-item') as HTMLElement;
    await userEvent.click(within(row).getByTitle('Delete conversation'));

    const checkbox = document.querySelector(
      '.delete-confirm-cascade input[type="checkbox"]',
    ) as HTMLInputElement;
    await userEvent.click(checkbox); // 取消勾选
    expect(checkbox.checked).toBe(false);
    await userEvent.click(deleteConfirmButtons().confirm);
    await vi.waitFor(
      () => expect(apiMocks.deleteAgentSession).toHaveBeenLastCalledWith('leader-1', PROJECT),
      { timeout: 30_000 },
    );
  });

  // ── 三层 CR-2（2026-09-26）：N 预估数据源双修（默认视图可达 + 双源边谓词）──

  it('③c CR-2① 开关关（列表无 child 行）：删 leader 确认框复选仍出现 + N 来自一次性 includeAllRoles 拉取', async () => {
    useAppStore.setState({ agentSessions: [leaderRow('leader-1')] as any }); // 过滤视图——无 child 行
    // 一次性全量拉取返回完整图（两 child + fork 不计）。
    apiMocks.listAgentSessions.mockResolvedValue([
      leaderRow('leader-1'),
      childRow('child-1', 'leader-1'),
      childRow('child-2', 'leader-1'),
      { ...leaderRow('fork-1'), sessionRole: 'fork' as const, parentId: 'leader-1' },
    ]);
    render(<AgentHistory onClose={vi.fn()} />);

    const row = screen
      .getByRole('button', { name: /leader-1/ })
      .closest('.agent-history-item') as HTMLElement;
    await userEvent.click(within(row).getByTitle('Delete conversation'));

    // 初值 0（过滤列表无 child 行）→ 无复选；异步全量拉取后复选出现（N=2，fork 不计）。
    expect(apiMocks.listAgentSessions).toHaveBeenCalledWith(PROJECT, { includeAllRoles: true });
    await vi.waitFor(
      () => {
        expect(
          document.querySelector('.delete-confirm-cascade input[type="checkbox"]'),
        ).not.toBeNull();
      },
      { timeout: 30_000 },
    );
    expect(document.querySelector('.delete-confirm-cascade')?.textContent).toContain('2');
  });

  it('③d CR-2① 迟到结果丢弃：弹窗已关 → 迟到的全量拉取不复活复选/不炸', async () => {
    useAppStore.setState({ agentSessions: [leaderRow('leader-1')] as any });
    let resolveAll: (rows: any[]) => void = () => {};
    apiMocks.listAgentSessions.mockImplementationOnce(
      () =>
        new Promise<any[]>((resolve) => {
          resolveAll = resolve;
        }),
    );
    render(<AgentHistory onClose={vi.fn()} />);

    const row = screen
      .getByRole('button', { name: /leader-1/ })
      .closest('.agent-history-item') as HTMLElement;
    await userEvent.click(within(row).getByTitle('Delete conversation'));
    // 弹窗打开（全量拉取在途）→ 取消关闭。
    await userEvent.click(deleteConfirmButtons().cancel);
    expect(screen.queryByRole('alertdialog')).toBeNull();

    // 迟到结果落地——pendingDelete 已 null，id 门丢弃（零复活零异常）。
    await act(async () => {
      resolveAll([leaderRow('leader-1'), childRow('late-child', 'leader-1')]);
    });
    expect(document.querySelector('.delete-confirm-cascade')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('③e CR-2② 双源边谓词：children[] 记录（无 parentId 边）同样计入 + fork 的 children[] 后代不穿透', () => {
    // 纯函数直测（真模块——vi.mock 只替换 api/agent，projectRunBusy 不受影响）。
    const sessions = [
      { id: 'lead', sessionRole: 'primary' as const, children: ['via-children', 'fork-mid'] },
      // 无 parentId 字段——仅凭父 children[] 记录可达（mirror runtime 双源并集）。
      { id: 'via-children', sessionRole: 'child' as const },
      { id: 'fork-mid', sessionRole: 'fork' as const, children: ['under-fork'] },
      { id: 'under-fork', sessionRole: 'child' as const },
    ];
    expect(estimateCascadeChildCount('lead', sessions)).toBe(1); // via-children 计入；fork 不穿透
    // children[] 悬空条目（指向不存在会话）幂等跳过。
    expect(
      estimateCascadeChildCount('lead', [
        { id: 'lead', sessionRole: 'primary' as const, children: ['ghost'] },
      ]),
    ).toBe(0);
  });

  it('派生行直删：确认文案带形态字样（子会话/链桩与 leader 区分）+ 无级联复选', async () => {
    useAppStore.setState({
      agentSessions: [childRow('child-1', 'leader-1'), stubRow('stub-1')] as any,
    });
    // 删 child-1 后刷新对账仍回 stub 行（列表真相源——行不因刷新消失）。
    apiMocks.listAgentSessions.mockResolvedValue([stubRow('stub-1')]);
    render(<AgentHistory onClose={vi.fn()} />);

    const childItem = screen
      .getByRole('button', { name: /child-1/ })
      .closest('.agent-history-item') as HTMLElement;
    await userEvent.click(within(childItem).getByTitle('Delete conversation'));
    expect(document.querySelector('.delete-confirm-desc')?.textContent).toContain('Child');
    expect(document.querySelector('.delete-confirm-cascade')).toBeNull(); // 派生行直删无级联复选
    await userEvent.click(deleteConfirmButtons().confirm);
    await vi.waitFor(
      () => expect(apiMocks.deleteAgentSession).toHaveBeenLastCalledWith('child-1', PROJECT),
      { timeout: 30_000 },
    );

    const stubItem = screen
      .getByRole('button', { name: /stub-1/ })
      .closest('.agent-history-item') as HTMLElement;
    await userEvent.click(within(stubItem).getByTitle('Delete conversation'));
    expect(document.querySelector('.delete-confirm-desc')?.textContent).toContain('Chain stub');
  });
});
