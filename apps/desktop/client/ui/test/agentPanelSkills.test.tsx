import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { useAppStore } from '../src/shared/store/appStore';

// NOTE: AgentPanel loads project skills on mount via loadAgentSkills().
// Wave 17 (1A): The legacy duplicate AgentSettings subview in the workbench
// overflow menu has been retired; ExternalMcpDiscoverySection now lives in
// global Settings -> ResearchSettingsPage.

const projectPath = 'I:/echo/project';

describe('AgentPanel skills', () => {
  let loadAgentSkills: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    loadAgentSkills = vi.fn().mockResolvedValue(undefined);

    useAppStore.setState({
      currentProject: {
        projectId: 'p1',
        name: 'Cold City',
        path: projectPath,
        type: 'novel',
      },
      resolvedLocale: 'en-US',
      agentMessages: [],
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      agentSessionId: 'session-1',
      agentSkills: [],
      agentSkillError: null,
      loadAgentSkills,
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('loads project skills on mount and no longer exposes duplicate Settings in overflow menu', async () => {
    render(<AgentPanel />);

    // Skills are loaded for the active project when the panel mounts.
    expect(loadAgentSkills).toHaveBeenCalled();

    // Overflow menu no longer contains the retired duplicate Settings entry.
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
    await screen.findByRole('menu');
    expect(screen.queryByRole('menuitem', { name: 'Settings' })).toBeNull();
  });
});
