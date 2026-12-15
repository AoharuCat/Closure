import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { useAppStore } from '../src/shared/store/appStore';

const initialState = useAppStore.getState();
beforeEach(() => {
  useAppStore.setState(initialState, true);
  // Project activation runs the real project-scoped reset before fixture state is applied.
  useAppStore.setState({
    currentProject: {
      projectId: 'workbench-test',
      name: 'Fixture',
      path: 'I:/workbench-test',
      type: 'novel',
    },
  });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: 'main',
    agentMessages: [],
    agentRunStates: {},
    agentError: null,
    activeSessionRunning: false,
    agentViewReadonly: false,
    agentExpanded: true,
    agentSkills: [],
    agentSkillError: null,
    loadAgentSkills: vi.fn().mockResolvedValue(undefined),
    skillPackages: [],
    skillPackagesLoading: false,
    loadSkillPackages: vi.fn().mockResolvedValue(undefined),
    dcActivities: [],
    dcActivitiesLoading: false,
    dcActivitiesError: null,
    dcLoadActivities: vi.fn().mockResolvedValue(undefined),
    loadAgentBgTasks: vi.fn().mockResolvedValue(undefined),
  });
});
afterEach(cleanup);

it('retains the composer through the genuine work-state read error and all navigation views', async () => {
  render(<AgentPanel />);
  const composer = document.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
  expect(composer).not.toBeNull();
  fireEvent.change(composer, { target: { value: 'The unfinished paragraph stays here.' } });
  await screen.findByText('Work state is unavailable. Please retry.');
  const attachmentsBefore = useAppStore.getState().pendingAttachments;
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Web research' }));
  expect(composer.closest('.agent-panel-main')).toHaveAttribute('hidden');
  for (const name of ['Drafts', 'Methods', 'Deep Creative', 'Chat']) {
    fireEvent.click(screen.getByRole('tab', { name }));
  }
  await waitFor(() => expect(composer.closest('.agent-panel-main')).not.toHaveAttribute('hidden'));
  expect(document.querySelector('.agent-input-textarea')).toBe(composer);
  expect(composer).toHaveValue('The unfinished paragraph stays here.');
  expect(useAppStore.getState().agentSessionId).toBe('main');
  expect(useAppStore.getState().pendingAttachments).toBe(attachmentsBefore);
});
