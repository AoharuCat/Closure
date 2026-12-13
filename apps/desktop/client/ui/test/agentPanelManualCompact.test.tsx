/**
 * thinking adapters task（S5，design §3.2 触发 ①）：Agent 面板头部「压缩上下文」按钮。
 *
 * - 点击 → shared/api/agent.compactAgentSession(sessionId)（preload → agent:compact-session，
 *   S3 已落地）；false 是布尔通道不可分辨原因（会话不在/无可压缩/D4 busy/未接线）→
 *   toast 并列列出原因（CR-017，不再断言单一「无可压缩」）；
 * - run 进行中 / 无活跃会话 → 禁用（与档位切换同款 mid-run 门——压缩会重排在途
 *   run 的消息面）；成功路径的 toast 由 compaction 流事件统一弹（agentEvents），此处不重复。
 *
 * mirror agentParticipationGear.test：mock IPC 边界（api 模块），slice/组件真实跑。
 */
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const compactAgentSession = vi.fn();
vi.mock('../src/shared/api/agent', async () => {
  const actual =
    await vi.importActual<typeof import('../src/shared/api/agent')>('../src/shared/api/agent');
  return {
    ...actual,
    compactAgentSession: (...args: unknown[]) => compactAgentSession(...args),
  };
});

import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { normalizeCompactSessionOutcome } from '../src/shared/api/agent';
import { translate } from '../src/shared/i18n/useI18n';
import { resolveCompactFailureToast } from '../src/shared/store/agentSessionSlice';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { renderAgentErrorMessage } from '../src/shared/utils/agentErrorDisplay';

function seedStore(overrides: Record<string, unknown> = {}) {
  // 两段式 seed：先落 currentProject（null→path 触发 projectSubscription 的真切换
  // 重置——runProjectResets 会清 agent 态），重置尘埃落定后再补会话态。一次性
  // setState 会被订阅内的重置同步清掉 agentSessionId（gear 测试同款现实）。
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'Cold City', path: 'I:/echo/project', type: 'novel' },
  } as any);
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: 'session-1',
    activeSessionRunning: false,
    agentRunStates: {},
    agentError: null,
    agentMessages: [],
    agentSkills: [],
    agentSkillError: null,
    loadAgentSkills: vi.fn().mockResolvedValue(undefined),
    skillPackages: [],
    skillPackagesLoading: false,
    loadSkillPackages: vi.fn().mockResolvedValue(undefined),
    toggleSkillPackage: vi.fn(),
    toggleSkill: vi.fn(),
    agentParticipationGear: 'smart',
    ...overrides,
  } as any);
}

// 09-29 UI 美化 W3（design §7.2）：压缩上下文从头部一级钮迁入「更多操作」溢出菜单——
// 先开菜单再取菜单项（菜单关着才点触发钮；点菜单项后菜单可能收起，每次重新取）。
async function openAgentOverflowMenu(): Promise<void> {
  if (!screen.queryByRole('menu')) {
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
  }
  await screen.findByRole('menu');
}

async function compactButton(): Promise<HTMLElement> {
  await openAgentOverflowMenu();
  return screen.getByRole('menuitem', { name: 'Compact context' });
}

const isDisabled = (el: HTMLElement) => el.getAttribute('aria-disabled') === 'true';

beforeEach(() => {
  vi.restoreAllMocks();
  compactAgentSession.mockReset();
  useToastStore.setState({ toasts: [] });
  localStorage.clear();
  (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
});

afterEach(() => cleanup());

describe('AgentPanel 手动压缩上下文按钮（Wave 1B 结构化失败反馈）', () => {
  it('空闲会话：按钮可用，点击调用 compactAgentSession(sessionId)，成功不弹失败 toast', async () => {
    compactAgentSession.mockResolvedValue({ ok: true, compactedCount: 6 });
    seedStore();
    render(<AgentPanel />);

    const button = await compactButton();
    expect(isDisabled(button)).toBe(false);
    await userEvent.click(button);

    expect(compactAgentSession).toHaveBeenCalledWith('session-1');
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('兼容旧 boolean 桩返回值（true / false）且绝不弹出旧三合一误导文案', async () => {
    expect(normalizeCompactSessionOutcome(true)).toEqual({ ok: true });
    expect(normalizeCompactSessionOutcome(false)).toEqual({ ok: false });
    expect(normalizeCompactSessionOutcome({ summary: 'bad' })).toEqual({
      ok: false,
      reason: 'error',
    });

    compactAgentSession.mockResolvedValue(false);
    seedStore();
    render(<AgentPanel />);

    await userEvent.click(await compactButton());

    expect(compactAgentSession).toHaveBeenCalledWith('session-1');
    const messages = useToastStore.getState().toasts.map((t) => t.message);
    expect(messages).toContain('Compaction request failed');
    expect(messages.join('\n')).not.toContain('session not found / nothing to compact');
  });

  it('按结构化 reason 精确映射提示（zh-CN & en-US）且透传并本地化底层 ACP 错误', async () => {
    expect(
      resolveCompactFailureToast({ ok: false, reason: 'session-not-found' }, 'zh-CN'),
    ).toMatchObject({
      message: '当前会话不存在或未加载',
      variant: 'warning',
    });
    expect(
      resolveCompactFailureToast({ ok: false, reason: 'session-running' }, 'zh-CN'),
    ).toMatchObject({
      message: '当前对话正在运行中，请等待本轮结束或停止后再压缩',
      variant: 'warning',
    });
    expect(
      resolveCompactFailureToast({ ok: false, reason: 'project-busy' }, 'zh-CN'),
    ).toMatchObject({
      message: '当前项目有写盘/独占任务正在进行，请稍后重试',
      variant: 'warning',
    });
    expect(
      resolveCompactFailureToast({ ok: false, reason: 'no-compactable-messages' }, 'zh-CN'),
    ).toMatchObject({
      message: '当前历史消息较少，暂无需压缩',
      variant: 'info',
    });

    const acpToast = resolveCompactFailureToast(
      {
        ok: false,
        reason: 'native-compaction-refused',
        detail: 'cli-acp-input-transfer-unqualified',
      },
      'zh-CN',
    );
    expect(acpToast?.variant).toBe('error');
    expect(acpToast?.message).toContain('超过内置 CLI 单次传输上限');
    expect(acpToast?.message).toContain('新建对话');
    expect(acpToast?.message).not.toContain('点击「压缩上下文」');
    expect(acpToast?.message).not.toContain('cli-acp-input-transfer-unqualified');

    compactAgentSession.mockResolvedValue({
      ok: false,
      reason: 'native-compaction-refused',
      detail: 'cli-acp-input-transfer-unqualified',
    });
    seedStore({ resolvedLocale: 'en-US' });
    render(<AgentPanel />);

    await userEvent.click(await compactButton());

    const messages = useToastStore.getState().toasts.map((t) => t.message);
    expect(messages).toEqual([
      "This conversation's context exceeded the built-in CLI single-turn transfer limit and cannot be compacted in place. Start a New conversation or switch to a larger-context direct model in Settings → Models and try again.",
    ]);
    expect(messages[0]).not.toContain('Click Compact context');
  });

  it('所有内部压缩 slug 均映射为 10 语友好文案，绝不泄漏裸英文错码', () => {
    const internalSlugs = [
      'native-manual-compaction-session-unavailable',
      'native-manual-compaction-source-stale',
      'manual-compaction-stopped',
      'manual-compaction-not-wired',
      'invalid-compaction-outcome',
      'native-compaction-failed:faulted',
    ];
    for (const locale of ['zh-CN', 'en-US', 'ja-JP'] as const) {
      const t = (key: string) => translate(locale, key);
      for (const slug of internalSlugs) {
        const rendered = renderAgentErrorMessage(slug, t);
        expect(rendered).not.toContain(slug);
        expect(rendered.length).toBeGreaterThan(4);
        const toast = resolveCompactFailureToast(
          { ok: false, reason: 'native-compaction-refused', detail: slug },
          locale,
        );
        expect(toast?.message).toBeTruthy();
        expect(toast?.message).not.toContain(slug);
      }
    }
    expect(
      resolveCompactFailureToast(
        { ok: false, reason: 'error', detail: 'manual-compaction-stopped' },
        'zh-CN',
      ),
    ).toMatchObject({
      variant: 'info',
      message: '上下文压缩已停止，原有对话内容保持不变。',
    });
  });

  it('preload compactAgentSession 桥缺失时安全返回 { ok: false, reason: "error" } 不抛 TypeError', async () => {
    const actualAgentApi =
      await vi.importActual<typeof import('../src/shared/api/agent')>('../src/shared/api/agent');
    (window as any).closureDesktop = { agent: {} };
    await expect(actualAgentApi.compactAgentSession('session-1')).resolves.toEqual({
      ok: false,
      reason: 'error',
    });
  });

  it('压缩进行中防重入：禁用入口并显示「Compacting…」，并发触发不二次调用且不弹误导运行中提示', async () => {
    let resolveCompact!: (value: { ok: boolean; compactedCount?: number }) => void;
    compactAgentSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCompact = resolve;
        }),
    );
    seedStore({ resolvedLocale: 'en-US' });
    render(<AgentPanel />);

    await userEvent.click(await compactButton());
    expect(compactAgentSession).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().compactingSessionIds['session-1']).toBe(true);

    // Concurrent re-invocation is ignored without calling IPC again or showing a false running toast
    await expect(useAppStore.getState().compactAgentContext('session-1')).resolves.toBeNull();
    expect(compactAgentSession).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts).toHaveLength(0);

    // Overflow menu item shows explicit in-progress label and is disabled
    await openAgentOverflowMenu();
    const compactingItem = screen.getByRole('menuitem', { name: 'Compacting…' });
    expect(isDisabled(compactingItem)).toBe(true);

    resolveCompact({ ok: true, compactedCount: 5 });
    await vi.waitFor(() => {
      expect(useAppStore.getState().compactingSessionIds['session-1']).toBeUndefined();
    });
  });

  it('IPC reject → 区分 project-restore-in-progress 与普通异常，不裸抛', async () => {
    compactAgentSession.mockRejectedValueOnce(new Error('project-restore-in-progress'));
    seedStore({ resolvedLocale: 'zh-CN' });
    await useAppStore.getState().compactAgentContext('session-1');
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
      '当前项目有写盘/独占任务正在进行，请稍后重试',
    );

    useToastStore.setState({ toasts: [] });
    compactAgentSession.mockRejectedValueOnce(new Error('boom'));
    seedStore({ resolvedLocale: 'en-US' });
    render(<AgentPanel />);

    await userEvent.click(await compactButton());

    const messages = useToastStore.getState().toasts.map((t) => t.message);
    expect(messages).toContain('Context compaction failed: boom');
  });

  it('run 进行中 → 禁用（mid-run 门，与档位切换同款）', async () => {
    compactAgentSession.mockResolvedValue({ ok: true });
    seedStore({ activeSessionRunning: true });
    render(<AgentPanel />);

    const button = await compactButton();
    expect(isDisabled(button)).toBe(true);
    await userEvent.click(button);
    expect(compactAgentSession).not.toHaveBeenCalled();
  });

  it('无活跃会话 → 禁用', async () => {
    seedStore({ agentSessionId: null });
    render(<AgentPanel />);

    expect(isDisabled(await compactButton())).toBe(true);
  });
});
