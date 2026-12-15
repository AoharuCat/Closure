import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the IPC boundary only; the slice action under test (setAgentCreationMode)
// runs for real against this mock — persist → await { ok } → roll back + surface
// error on failure (mirror agentInputBehaviorMode / agentParticipationGear).
const setAgentSessionCreationMode = vi.fn();
// api/agent 模块顶层捕获 window.orisonDesktop —— stub 须在模块求值前就位（vi.hoisted）。
const createSessionStub = vi.hoisted(() => {
  const stub = {
    agent: {
      createAgentSession: vi.fn(async () => ({ id: 'x', messages: [] })),
      abortAgentRun: vi.fn(async () => true),
    },
  };
  (window as unknown as { closureDesktop: unknown }).closureDesktop = stub;
  return stub;
});
vi.mock('../src/shared/api/agent', async () => {
  const actual =
    await vi.importActual<typeof import('../src/shared/api/agent')>('../src/shared/api/agent');
  return {
    ...actual,
    setAgentSessionCreationMode: (...args: unknown[]) => setAgentSessionCreationMode(...args),
  };
});

import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { useAppStore } from '../src/shared/store/appStore';

// ─────────────────────────────────────────────────────────────────────────────
// 9.8 创作模式 W3（design D1/§3）：创作模式入口——AgentPanel 头部 toggle 钮（与 9.1
// 方法论选择面相邻不同入口）。覆盖：开关渲染与初态 / 切换经 IPC 持久化 / 后端拒改回滚
// / 运行中禁改 / 草稿态（无会话）只记本地不 IPC。
// ─────────────────────────────────────────────────────────────────────────────

const TOGGLE_LABEL =
  'Creation mode — summon multi-model, multi-perspective councils for worldbuilding topics';
// 09-29 W3：入口迁入溢出菜单 = MenuItemCheckbox（可访问名 = 短标签；长说明保留为 title）；
// 旧 toggle 钮的 aria-pressed 语义由 aria-checked 承接，disabled 由 aria-disabled 承接。
const MENU_LABEL = 'Creation mode';

function seedStore(overrides: Record<string, unknown> = {}) {
  useAppStore.getState().resetAgentForProjectSwitch();
  // 两段 setState（mirror modelFallbackChainUI）：currentProject 先落——projectSubscription
  // 对首个 currentProject 变更触发 resetAll（会把 agentSessionId 打回 null），会话 id 必须在
  // 其后单独 set，否则首测的 sid 被 reset 吞掉。
  useAppStore.setState({
    resolvedLocale: 'en-US',
    currentProject: { projectId: 'p1', name: 'Cold City', path: 'I:/echo/project', type: 'novel' },
  } as any);
  useAppStore.setState({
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
    ...overrides,
  } as any);
}

// 09-29 UI 美化 W3（design §7.2）：创作模式开关从头部一级钮迁入「更多操作」溢出菜单——
// 先开菜单再取菜单项（菜单关着才点触发钮；点菜单项后菜单可能收起，每次重新取）。
async function openAgentOverflowMenu(): Promise<void> {
  if (!screen.queryByRole('menu')) {
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
  }
  await screen.findByRole('menu');
}

async function creationToggle(): Promise<HTMLElement> {
  await openAgentOverflowMenu();
  const item = screen.getByRole('menuitemcheckbox', { name: MENU_LABEL });
  expect(item.getAttribute('title')).toBe(TOGGLE_LABEL);
  return item;
}

describe('9.8 W3 — creation mode toggle（AgentPanel header，design D1）', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setAgentSessionCreationMode.mockReset();
    localStorage.clear();
    (window as any).closureDesktop = createSessionStub;
    createSessionStub.agent.abortAgentRun.mockReset();
  });

  afterEach(() => cleanup());

  it('渲染 toggle（aria-pressed 初态 off）；开启经 IPC 持久化且态保真', async () => {
    setAgentSessionCreationMode.mockResolvedValue({ ok: true });
    seedStore();
    render(<AgentPanel />);

    expect((await creationToggle()).getAttribute('aria-checked')).toBe('false');
    await userEvent.click(await creationToggle());

    await waitFor(() => {
      expect(setAgentSessionCreationMode).toHaveBeenCalledWith(
        'session-1',
        'I:/echo/project',
        true,
      );
    });
    expect(useAppStore.getState().agentCreationMode).toBe(true);
    expect((await creationToggle()).getAttribute('aria-checked')).toBe('true');
    expect(useAppStore.getState().agentError).toBeNull();
  });

  it('再点关闭 → IPC 传 false（开关语义对称）', async () => {
    setAgentSessionCreationMode.mockResolvedValue({ ok: true });
    seedStore({ agentCreationMode: true });
    render(<AgentPanel />);

    await userEvent.click(await creationToggle());

    await waitFor(() => {
      expect(setAgentSessionCreationMode).toHaveBeenCalledWith(
        'session-1',
        'I:/echo/project',
        false,
      );
    });
    expect(useAppStore.getState().agentCreationMode).toBe(false);
  });

  it('runtime 拒改 → 回滚到已确认态 + agentError i18n key', async () => {
    setAgentSessionCreationMode.mockResolvedValue({ ok: false });
    seedStore();
    render(<AgentPanel />);

    await userEvent.click(await creationToggle());

    await waitFor(() => {
      expect(useAppStore.getState().agentCreationMode).toBe(false);
    });
    expect(useAppStore.getState().agentError).toBe('agent.creationModeSwitchFailed');
    expect((await creationToggle()).getAttribute('aria-checked')).toBe('false');
  });

  it('CR-7: 双快切——旧切换的 ok 晚到不接管 confirmed（下一挂失败回滚回新值）', async () => {
    let resolveSlow: (v: { ok: boolean }) => void = () => {};
    setAgentSessionCreationMode
      // A：→ true，IPC 挂起（晚到 ok 的主角）。
      .mockImplementationOnce(
        () =>
          new Promise<{ ok: boolean }>((res) => {
            resolveSlow = res;
          }),
      )
      // B：→ false，立即 ok（更新 confirmed 的那个）。
      .mockResolvedValueOnce({ ok: true })
      // C：→ true，被后端拒（触发回滚，检验 confirmed 是否被 A 的晚到 ok 腐化）。
      .mockResolvedValueOnce({ ok: false });
    seedStore();
    render(<AgentPanel />);

    await userEvent.click(await creationToggle()); // A → true（IPC 挂起）
    await userEvent.click(await creationToggle()); // B → false（ok，confirmed=false）
    await waitFor(() => expect(useAppStore.getState().agentCreationMode).toBe(false));

    resolveSlow({ ok: true }); // 旧 A 的 ok 晚到——有 token guard 时不得接管 confirmed
    await new Promise((res) => setTimeout(res, 0));

    await userEvent.click(await creationToggle()); // C → true（后端拒 → 回滚到 confirmed）
    await waitFor(() => {
      expect(useAppStore.getState().agentError).toBe('agent.creationModeSwitchFailed');
    });
    // 回滚必须回 B 确认的 false；旧 bug（ok 路径无 token guard）会让 A 的晚到 ok 把
    // confirmed 腐化成 true，这里就回滚成 true。
    expect(useAppStore.getState().agentCreationMode).toBe(false);
  });

  it('运行中禁改（UI 入口禁用——协议段 turn 开始装配，中途可点会误导）', async () => {
    seedStore({ activeSessionRunning: true });
    render(<AgentPanel />);
    const item = await creationToggle();
    expect(item.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(item);
    expect(useAppStore.getState().agentCreationMode).toBe(false);
    expect(setAgentSessionCreationMode).not.toHaveBeenCalled();
  });

  it('草稿态（无会话）切换只记本地，不 IPC（建会话时随 create-session 传入）', async () => {
    seedStore({ agentSessionId: null });
    render(<AgentPanel />);

    await userEvent.click(await creationToggle());

    expect(setAgentSessionCreationMode).not.toHaveBeenCalled();
    expect(useAppStore.getState().agentCreationMode).toBe(true);
    expect(localStorage.getItem('closure_agentCreationMode')).toBe(JSON.stringify(true));
  });

  it('create-session 传递：draft 态的标志随建会话传入（true 落键 / false 缺省不落键）', async () => {
    createSessionStub.agent.createAgentSession.mockClear();
    const { createAgentSession } = await import('../src/shared/api/agent');

    await createAgentSession('I:/echo/project', 'suggest', 'normal', 'smart', true);
    expect(createSessionStub.agent.createAgentSession.mock.calls[0]![0]).toMatchObject({
      creationMode: true,
    });
    await createAgentSession('I:/echo/project', 'suggest', 'normal', 'smart', false);
    // 二态展开：off（缺省语义）不落键（agent 侧 typeof 归一后 undefined）。
    expect('creationMode' in createSessionStub.agent.createAgentSession.mock.calls[1]![0]).toBe(
      false,
    );
  });
});
