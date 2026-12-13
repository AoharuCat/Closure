import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the IPC boundary only; the slice action under test (setAgentParticipationGear)
// runs for real against this mock — persist → await { ok } → roll back + surface
// error on failure.
const setAgentSessionParticipationGear = vi.fn();
vi.mock('../src/shared/api/agent', async () => {
  const actual =
    await vi.importActual<typeof import('../src/shared/api/agent')>('../src/shared/api/agent');
  return {
    ...actual,
    setAgentSessionParticipationGear: (...args: unknown[]) =>
      setAgentSessionParticipationGear(...args),
  };
});

import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { useAppStore } from '../src/shared/store/appStore';
import { gearOptionsIfChanged } from '../src/shared/store/agentSessionSlice';

function seedStore(overrides: Record<string, unknown> = {}) {
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    resolvedLocale: 'en-US',
    currentProject: { projectId: 'p1', name: 'Cold City', path: 'I:/echo/project', type: 'novel' },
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
    agentBalancedAskCategories: ['protagonist_safety', 'information_gap', 'direction_turn'],
    agentTrustAdjudication: false,
    ...overrides,
  } as any);
}

describe('Story 3.5 — participation gear store & streamlined AgentPanel chrome', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setAgentSessionParticipationGear.mockReset();
    localStorage.clear();
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
  });

  afterEach(() => cleanup());

  it('retires legacy participation <select> and batch banner in AgentPanel while keeping smart default', () => {
    seedStore();
    const { container } = render(<AgentPanel />);
    expect(screen.queryByTitle('Participation')).toBeNull();
    expect(container.querySelector('.agent-batch-banner')).toBeNull();
    expect(useAppStore.getState().agentParticipationGear).toBe('smart');
  });

  it('切换经 IPC 持久化；默认 options 不随档位切换发送（additive 只更新显式键）', async () => {
    setAgentSessionParticipationGear.mockResolvedValue({ ok: true });
    seedStore();

    act(() => {
      useAppStore.getState().setAgentParticipationGear('steer');
    });

    await waitFor(() => {
      expect(setAgentSessionParticipationGear).toHaveBeenCalledWith(
        'session-1',
        'I:/echo/project',
        'steer',
        undefined,
      );
    });
    expect(useAppStore.getState().agentParticipationGear).toBe('steer');
    expect(useAppStore.getState().agentError).toBeNull();
  });

  it('runtime 拒改（运行中）→ 回滚到已确认档 + agentError i18n key', async () => {
    setAgentSessionParticipationGear.mockResolvedValue({ ok: false });
    seedStore({ agentParticipationGear: 'smart' });

    act(() => {
      useAppStore.getState().setAgentParticipationGear('hands_off');
    });

    await waitFor(() => {
      expect(useAppStore.getState().agentParticipationGear).toBe('smart');
    });
    expect(useAppStore.getState().agentError).toBe('agent.gearSwitchFailed');
  });

  it('运行中且无会话时忽略切换', () => {
    seedStore({
      activeSessionRunning: true,
      agentSessionId: null,
      agentParticipationGear: 'smart',
    });
    act(() => {
      useAppStore.getState().setAgentParticipationGear('steer');
    });
    expect(useAppStore.getState().agentParticipationGear).toBe('smart');
    expect(setAgentSessionParticipationGear).not.toHaveBeenCalled();
  });

  it('传递偏离默认的 options → IPC 收到显式键并更新 store', async () => {
    setAgentSessionParticipationGear.mockResolvedValue({ ok: true });
    seedStore({ agentParticipationGear: 'balanced' });

    act(() => {
      useAppStore.getState().setAgentParticipationGear('balanced', {
        balancedAskCategories: ['protagonist_safety', 'direction_turn'],
        trustAdjudication: false,
      });
    });

    await waitFor(() => {
      expect(setAgentSessionParticipationGear).toHaveBeenCalledWith(
        'session-1',
        'I:/echo/project',
        'balanced',
        {
          balancedAskCategories: ['protagonist_safety', 'direction_turn'],
          trustAdjudication: false,
        },
      );
    });
    expect(useAppStore.getState().agentBalancedAskCategories).toEqual([
      'protagonist_safety',
      'direction_turn',
    ]);
  });
});

describe('AgentPanel overflow menu retires duplicate panel Settings subview', () => {
  beforeEach(() => {
    localStorage.clear();
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
  });

  afterEach(() => cleanup());

  it('does not expose duplicate Settings entry or legacy participation controls in AgentPanel', async () => {
    seedStore({ agentParticipationGear: 'balanced' });
    render(<AgentPanel />);
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
    await screen.findByRole('menu');
    expect(screen.queryByRole('menuitem', { name: 'Settings' })).toBeNull();
    expect(screen.queryByText('Always-ask categories (Balanced)')).toBeNull();
    expect(screen.queryByRole('radio', { name: /Hands-off/ })).toBeNull();
  });
});

describe('Story 3.5 — gearOptionsIfChanged（options 只在偏离默认时同步）', () => {
  it('默认三元组 → undefined（跳过 IPC payload）', () => {
    expect(
      gearOptionsIfChanged(['protagonist_safety', 'information_gap', 'direction_turn'], false),
    ).toBeUndefined();
  });

  it('偏离默认（收窄类别 / trust=true）→ 返回显式 options', () => {
    expect(gearOptionsIfChanged(['protagonist_safety'], false)).toEqual({
      balancedAskCategories: ['protagonist_safety'],
      trustAdjudication: false,
    });
    expect(
      gearOptionsIfChanged(['protagonist_safety', 'information_gap', 'direction_turn'], true),
    ).toEqual({
      balancedAskCategories: ['protagonist_safety', 'information_gap', 'direction_turn'],
      trustAdjudication: true,
    });
  });
});
