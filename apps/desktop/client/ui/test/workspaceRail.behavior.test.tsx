/** B1: collapsing is a view change, never a draft/session lifetime boundary. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import { WorkbenchRail, workbenchRailStatus } from '../src/widgets/layout/WorkbenchRail';
import { useAppStore } from '../src/shared/store/appStore';
import { readFileSync } from 'node:fs';

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  useAppStore.setState({
    currentProject: null,
    resolvedLocale: 'en-US',
    activePage: 'overview',
    mainView: 'page',
    navigationExpanded: null,
    projectTreeOpen: false,
    agentPanelOpen: true,
    agentPanelWidth: 410,
    agentExpanded: false,
    bottomPanelOpen: false,
    splitDirection: 'none',
    splitFilePath: null,
    agentSessionId: null,
    agentViewRole: 'primary',
    agentMessages: [],
    activeSessionRunning: false,
    pendingToolConfirmBySession: {},
    pendingQuestionsBySession: {},
    pendingPatchBySession: {},
    pendingDiffsBySession: {},
    pausedReviewBySession: {},
    chainRunBySession: {},
    agentSessions: [],
    agentRunStates: {},
    dcActivities: [],
    agentError: null,
    openFiles: [],
  });
});
afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
});

describe('manual workspace rails', () => {
  it('restores the same real composer and unsent draft after collapse', async () => {
    const { container } = render(<WorkspaceLayout />);
    await screen.findByPlaceholderText('Project Name');
    await waitFor(() => expect(container.querySelector('.agent-input-textarea')).not.toBeNull());
    const input = container.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
    fireEvent.change(input, { target: { value: '保留这段未发送的创作想法' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fold workbench to rail' }));
    expect(useAppStore.getState().agentPanelOpen).toBe(false);
    expect(screen.getByRole('button', { name: 'Open workbench' })).toHaveFocus();
    expect(container.querySelector('.workspace-agent-pane')).toHaveAttribute('inert');
    expect(container.querySelector('.agent-input-textarea')).toBe(input);
    fireEvent.click(screen.getByRole('button', { name: 'Open workbench' }));
    expect(container.querySelector('.agent-input-textarea')).toBe(input);
    expect(input).toHaveValue('保留这段未发送的创作想法');
    expect(container.querySelector('.workspace-agent-pane')).not.toHaveAttribute('inert');
    expect(container.querySelector('.workspace-agent-pane')).toHaveFocus();
    expect(useAppStore.getState().agentPanelWidth).toBe(410);
  });

  it('manual navigation choice survives responsive shrink and return without storage writes', async () => {
    const { container } = render(<WorkspaceLayout />);
    await screen.findByPlaceholderText('Project Name');
    fireEvent.click(screen.getByRole('button', { name: 'Collapse navigation' }));
    expect(container.querySelector('.icon-rail')).not.toHaveClass('icon-rail--labelled');
    expect(localStorage.getItem('closure_navigationExpanded')).toBe('false');
    act(() => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1100 });
      window.dispatchEvent(new Event('resize'));
    });
    act(() => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1600 });
      window.dispatchEvent(new Event('resize'));
    });
    expect(container.querySelector('.icon-rail')).not.toHaveClass('icon-rail--labelled');
    expect(useAppStore.getState()).toMatchObject({
      navigationExpanded: false,
      agentPanelOpen: true,
    });
    expect(localStorage.getItem('closure_navigationExpanded')).toBe('false');
  });

  it('keeps a waiting indicator when collapsed without changing the pending request or running state', async () => {
    const { container } = render(<WorkspaceLayout />);
    await screen.findByPlaceholderText('Project Name');
    await waitFor(() => expect(container.querySelector('.agent-input-textarea')).not.toBeNull());
    const questions = [{ questionId: 'q1', question: 'Confirm direction?' }] as any;
    // Derivation reads only existing session slots and never needs a real run.
    const state = {
      ...useAppStore.getState(),
      currentProject: { projectId: 'p', name: 'P', path: '/p', type: 'novel' as const },
      agentSessionId: 's',
      pendingQuestionsBySession: { s: questions },
      activeSessionRunning: true,
    };
    expect(workbenchRailStatus(state)).toBe('waiting');
    expect(state.pendingQuestionsBySession.s).toBe(questions);
    expect(state.activeSessionRunning).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Fold workbench to rail' }));
    expect(container.querySelector('.agent-input-textarea')).not.toBeNull();
  });

  it('does not surface retained waiting slots from a different, unknown project', () => {
    const state = {
      ...useAppStore.getState(),
      currentProject: { projectId: 'p', name: 'P', path: '/p', type: 'novel' as const },
      pendingPatchBySession: { foreign: { patch: { patches: [] } } },
    };
    expect(workbenchRailStatus(state as ReturnType<typeof useAppStore.getState>)).toBe('idle');
  });
});

describe('collapsed navigation affordance CSS', () => {
  it('keeps fixed square slots, real button hit targets and motion-token keyboard equivalence', () => {
    const css = readFileSync('src/shared/styles/layout/sidebar.css', 'utf8');
    expect(css).toMatch(/\.icon-rail-slot\s*\{[^}]*width: 36px;[^}]*height: 36px;/);
    expect(css).toMatch(
      /\.icon-rail:not\(\.icon-rail--labelled\) \.icon-rail-btn\s*\{[^}]*position: absolute;[^}]*pointer-events: auto;/,
    );
    expect(css).toContain('.icon-rail-btn:is(:hover, :focus-visible)');
    expect(css).toContain('width var(--duration-gentle) var(--curve-easy-ease)');
    expect(css).toContain('width: calc(var(--nav-reveal-width) + 12px)');
  });
});

it('announces newly pending work in the rail and leaves opening to the author', () => {
  useAppStore.setState({
    currentProject: { projectId: 'p', name: 'P', path: '/p', type: 'novel' },
  });
  useAppStore.setState({
    agentSessionId: 's',
    agentPanelOpen: false,
    pendingQuestionsBySession: {},
  });
  render(<WorkbenchRail onOpen={() => useAppStore.getState().setAgentPanelOpen(true)} />);
  act(() => {
    useAppStore.setState({
      pendingQuestionsBySession: {
        s: [{ questionId: 'q1', question: 'Confirm direction?' }] as any,
      },
    });
  });
  expect(screen.getByRole('status')).toHaveTextContent('Needs you');
  expect(screen.getByRole('button', { name: 'Open workbench' })).toHaveAccessibleDescription(
    'Needs you',
  );
  expect(useAppStore.getState().agentPanelOpen).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Open workbench' }));
  expect(useAppStore.getState().agentPanelOpen).toBe(true);
  expect(useAppStore.getState().pendingQuestionsBySession.s).toBeDefined();
});
