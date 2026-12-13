import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';

// Mock the IPC boundary only. The slice action under test (setAgentBehaviorMode)
// runs for real against this mock, exercising the genuine store behavior:
// persist → await { ok } → roll back + surface error on failure.
const setAgentSessionBehaviorMode = vi.fn();
vi.mock('../src/shared/api/agent', async () => {
  const actual =
    await vi.importActual<typeof import('../src/shared/api/agent')>('../src/shared/api/agent');
  return {
    ...actual,
    setAgentSessionBehaviorMode: (...args: unknown[]) => setAgentSessionBehaviorMode(...args),
  };
});

import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { useAppStore } from '../src/shared/store/appStore';

const modelConfig: ModelConfig = {
  keys: [
    {
      id: 'key_001',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-test',
      models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
    },
  ],
};

function seedStore(overrides: Record<string, unknown> = {}) {
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'Cold City', path: 'I:/echo/project', type: 'novel' },
  } as any);
  useAppStore.setState({
    resolvedLocale: 'en-US',
    modelConfig,
    agentSessionId: 'session-1',
    activeSessionRunning: false,
    agentRunStates: {},
    agentError: null,
    chapters: [],
    openFiles: [],
    pendingAttachments: [],
    pendingToolConfirmBySession: {},
    pendingPassageResolveBySession: {},
    ...overrides,
  } as any);
}

describe('AgentInput & store behavior-mode contract', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setAgentSessionBehaviorMode.mockReset();
    localStorage.clear();
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
  });

  afterEach(() => {
    cleanup();
  });

  it('retires legacy toolbar behavior <select> in AgentInput and defaults store behavior mode to normal', () => {
    seedStore();
    render(<AgentInput />);
    expect(screen.queryByTitle('Behavior mode')).toBeNull();
    expect(useAppStore.getState().agentBehaviorMode).toBe('normal');
  });

  it('persists the switch through the IPC boundary and keeps the new mode on success', async () => {
    setAgentSessionBehaviorMode.mockResolvedValue({ ok: true });
    seedStore();

    act(() => {
      useAppStore.getState().setAgentBehaviorMode('plan');
    });

    await waitFor(() => {
      expect(setAgentSessionBehaviorMode).toHaveBeenCalledWith(
        'session-1',
        'I:/echo/project',
        'plan',
      );
    });
    expect(useAppStore.getState().agentBehaviorMode).toBe('plan');
    expect(useAppStore.getState().agentError).toBeNull();
  });

  it('rolls back and surfaces an error when the runtime refuses the switch', async () => {
    setAgentSessionBehaviorMode.mockResolvedValue({ ok: false });
    seedStore({ agentBehaviorMode: 'normal' });

    act(() => {
      useAppStore.getState().setAgentBehaviorMode('discuss');
    });

    await waitFor(() => {
      expect(useAppStore.getState().agentBehaviorMode).toBe('normal');
    });
    expect(useAppStore.getState().agentError).toBe('agent.behaviorSwitchFailed');
  });

  it('ignores switches while a turn is running and no session exists yet', () => {
    seedStore({ activeSessionRunning: true, agentSessionId: null, agentBehaviorMode: 'normal' });
    act(() => {
      useAppStore.getState().setAgentBehaviorMode('plan');
    });
    expect(useAppStore.getState().agentBehaviorMode).toBe('normal');
    expect(setAgentSessionBehaviorMode).not.toHaveBeenCalled();
  });
});
