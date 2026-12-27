import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import {
  nextSidebarMotion,
  SIDEBAR_MOTION_MS,
  useSidebarMotion,
  type SidebarMotionPhase,
} from '../src/widgets/layout/useSidebarMotion';
import { useAppStore } from '../src/shared/store/appStore';

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: hidden ? 'hidden' : 'visible',
  });
}

function MotionHarness({ docked, open }: { docked: boolean; open: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const phase = useSidebarMotion(docked, open, ref, 'closure-workspace-agent-');
  return <div ref={ref} data-testid="motion-probe" data-phase={phase} />;
}

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  setDocumentHidden(false);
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
  vi.useRealTimers();
  cleanup();
  setDocumentHidden(false);
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
});

describe('workspace workbench collapse stability', () => {
  it('folds and unfolds cleanly in a hidden/background window without getting stuck or squashing width to 0', async () => {
    setDocumentHidden(true);
    const { container } = render(<WorkspaceLayout />);
    await screen.findByPlaceholderText('Project Name');
    await waitFor(() => expect(container.querySelector('.agent-input-textarea')).not.toBeNull());

    const input = container.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
    fireEvent.change(input, { target: { value: 'background-window draft' } });

    for (let cycle = 0; cycle < 3; cycle += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Fold workbench to rail' }));
      expect(useAppStore.getState().agentPanelOpen).toBe(false);
      expect(screen.getByRole('button', { name: 'Open workbench' })).toHaveFocus();

      const pane = container.querySelector<HTMLElement>('.workspace-agent-pane')!;
      expect(pane).toHaveClass('workspace-agent-pane--collapsed');
      expect(pane).not.toHaveClass('workspace-agent-pane--closing');
      expect(pane).toHaveAttribute('inert');
      expect(pane.style.width).toBe('410px');
      expect(container.querySelector('.agent-input-textarea')).toBe(input);

      fireEvent.click(screen.getByRole('button', { name: 'Open workbench' }));
      expect(useAppStore.getState().agentPanelOpen).toBe(true);
      expect(pane).not.toHaveClass('workspace-agent-pane--collapsed');
      expect(pane).not.toHaveAttribute('inert');
      expect(pane).toHaveFocus();
      expect(input).toHaveValue('background-window draft');
    }
  });

  it('blurs focused workbench descendant and moves focus to the rail when folded programmatically', async () => {
    setDocumentHidden(true);
    const { container } = render(<WorkspaceLayout />);
    await screen.findByPlaceholderText('Project Name');
    await waitFor(() => expect(container.querySelector('.agent-input-textarea')).not.toBeNull());

    const input = container.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
    input.focus();
    expect(input).toHaveFocus();

    act(() => {
      useAppStore.getState().toggleAgentPanel();
    });

    const pane = container.querySelector<HTMLElement>('.workspace-agent-pane')!;
    expect(pane).toHaveAttribute('inert');
    expect(input).not.toHaveFocus();
    expect(screen.getByRole('button', { name: 'Open workbench' })).toHaveFocus();
  });

  it('settles useSidebarMotion back to idle via fallback timer when animationend does not fire', () => {
    vi.useFakeTimers();
    const { rerender } = render(<MotionHarness docked open />);
    const probe = screen.getByTestId('motion-probe');
    expect(probe.dataset.phase as SidebarMotionPhase).toBe('idle');

    rerender(<MotionHarness docked={false} open={false} />);
    expect(probe.dataset.phase as SidebarMotionPhase).toBe('closing');

    act(() => {
      vi.advanceTimersByTime(SIDEBAR_MOTION_MS + 20);
    });
    expect(probe.dataset.phase as SidebarMotionPhase).toBe('idle');

    // Reduced / hidden transitions skip animation and stay idle immediately.
    expect(
      nextSidebarMotion({ docked: true, open: true, phase: 'idle' }, false, false, true).phase,
    ).toBe('idle');
  });
});
