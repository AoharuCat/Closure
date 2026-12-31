import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const ipc = vi.hoisted(() => vi.fn());
vi.mock('../src/shared/api/agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/shared/api/agent')>()),
  resumeChapterChain: ipc,
}));
import { EscalateAdjudicationCard } from '../src/features/writing/EscalateAdjudicationCard';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { extractEscalateFindingsFromMetadata } from '../src/shared/store/chainTimeline';

const finding = {
  dimension: 'info-gap-control',
  severity: 'hard',
  grounding: 'chapterBrief.manipulationDirectives[0].forbiddenMoves[0]',
  note: '把禁令限定为 sc-0101，保留 sc-0102 揭露。',
};
const entry = () =>
  extractEscalateFindingsFromMetadata({
    chainRunId: 'run-plan',
    findings: { source: 'plan-review', route: 'escalate', items: [finding] },
  })!;

beforeEach(() => {
  localStorage.clear();
  ipc.mockReset();
  ipc.mockResolvedValue({ status: 'completed', errors: [] });
  Object.assign(window, { closureDesktop: { chapter: { resumeChapterChain: ipc } } });
  useAppStore.setState({
    currentProject: { name: 'P', path: '/plan-project', type: 'novel' },
    resolvedLocale: 'en-US',
  });
  useAppStore.setState({
    agentSessionId: 'session-plan',
    escalateFindingsBySession: { 'session-plan': entry() },
    pendingPatchBySession: {},
  });
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
  });
});
afterEach(() => {
  cleanup();
  useAppStore.setState({
    currentProject: null,
    escalateFindingsBySession: {},
    chainRunBySession: {},
  });
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
  });
  delete (window as any).closureDesktop;
});

describe('real plan-review card actions', () => {
  it('renders task references cleanly without exposing raw JSON paths and routes keep through continue, never final accept', async () => {
    const view = render(<EscalateAdjudicationCard sessionId="session-plan" />);
    expect(await screen.findByRole('region', { name: 'Task-card review' })).toBeInTheDocument();
    expect(screen.getByText(finding.note, { exact: false })).toBeInTheDocument();
    const groundingToggle = view.container.querySelector(
      '.writing-escalate-grounding-summary',
    ) as HTMLElement | null;
    expect(groundingToggle).not.toBeNull();
    fireEvent.click(groundingToggle!);
    expect(view.container.querySelector('.writing-escalate-loc')?.textContent).toBe(
      'Planning findings',
    );
    expect(view.container.textContent).not.toContain(finding.grounding);
    const storedItem = useAppStore.getState().escalateFindingsBySession['session-plan']?.items[0];
    expect(storedItem && 'grounding' in storedItem ? storedItem.grounding : undefined).toBe(
      finding.grounding,
    );
    expect(view.container.querySelector('.writing-finding-quote')).toBeNull();
    expect(screen.queryByText('Accept as truth')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep current task card' }));
    fireEvent.click(screen.getByRole('button', { name: /Continue with task card/ }));
    await waitFor(() => expect(ipc).toHaveBeenCalledTimes(1));
    expect(ipc.mock.calls[0]?.[0]).toMatchObject({
      projectPath: '/plan-project',
      sessionId: 'session-plan',
      expectedRunId: 'run-plan',
      action: 'continue',
    });
    expect(ipc.mock.calls[0]?.[0]).not.toHaveProperty('editedDraft');
    await waitFor(() =>
      expect(useAppStore.getState().escalateFindingsBySession['session-plan']).toBeUndefined(),
    );
  });

  it('unmount/remount keeps the same source and task-card evidence', async () => {
    const first = render(<EscalateAdjudicationCard sessionId="session-plan" />);
    expect(await screen.findByRole('region', { name: 'Task-card review' })).toBeInTheDocument();
    first.unmount();
    const second = render(<EscalateAdjudicationCard sessionId="session-plan" />);
    expect(await screen.findByRole('region', { name: 'Task-card review' })).toBeInTheDocument();
    const groundingToggle = second.container.querySelector(
      '.writing-escalate-grounding-summary',
    ) as HTMLElement | null;
    expect(groundingToggle).not.toBeNull();
    fireEvent.click(groundingToggle!);
    expect(second.container.querySelector('.writing-escalate-loc')?.textContent).toBe(
      'Planning findings',
    );
    const storedItem = useAppStore.getState().escalateFindingsBySession['session-plan']?.items[0];
    expect(storedItem && 'grounding' in storedItem ? storedItem.grounding : undefined).toBe(
      finding.grounding,
    );
    expect(ipc).not.toHaveBeenCalled();
  });

  it('revision forwards real note and grounding through redo, including optional instructions', async () => {
    render(<EscalateAdjudicationCard sessionId="session-plan" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revise task card' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '只限定第一场' } });
    fireEvent.click(screen.getByRole('button', { name: /Recompile task card/ }));
    await waitFor(() => expect(ipc).toHaveBeenCalledTimes(1));
    expect(ipc.mock.calls[0]?.[0]).toMatchObject({
      action: 'redo',
      expectedRunId: 'run-plan',
      feedback: expect.stringContaining(finding.grounding),
    });
    expect(ipc.mock.calls[0]?.[0]).toMatchObject({
      feedback: expect.stringContaining(finding.note),
    });
    expect(ipc.mock.calls[0]?.[0]).toMatchObject({
      feedback: expect.stringContaining('只限定第一场'),
    });
  });

  it('additional change instructions explicitly choose recompilation instead of being discarded on continue', async () => {
    render(<EscalateAdjudicationCard sessionId="session-plan" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Keep current task card' }));
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '保留情节，但收窄第一场禁令' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Recompile task card/ }));
    await waitFor(() => expect(ipc).toHaveBeenCalledTimes(1));
    expect(ipc.mock.calls[0]?.[0]).toMatchObject({
      action: 'redo',
      expectedRunId: 'run-plan',
      feedback: expect.stringContaining('保留情节，但收窄第一场禁令'),
    });
  });

  it('no disposition does not dispatch; abort remains an explicit abort', async () => {
    render(<EscalateAdjudicationCard sessionId="session-plan" />);
    expect(await screen.findByRole('button', { name: /Continue with task card/ })).toBeDisabled();
    expect(ipc).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Abort chapter' }));
    await waitFor(() => expect(ipc).toHaveBeenCalledTimes(1));
    expect(ipc.mock.calls[0]?.[0]).toMatchObject({ action: 'abort', expectedRunId: 'run-plan' });
  });

  it('reader audit retains its original quote and explicit final accept route', async () => {
    useAppStore.setState({
      escalateFindingsBySession: {
        'session-plan': {
          source: 'reader-audit',
          runId: 'run-reader-shown',
          at: 1,
          items: [
            { severity: 'block', quote: '正文证据', location: '第2段', explanation: '自审矛盾' },
          ],
        },
      },
    });
    render(<EscalateAdjudicationCard sessionId="session-plan" />);
    expect(await screen.findByText('「正文证据」')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Accept as truth' }));
    fireEvent.click(screen.getByRole('button', { name: /Submit picks/ }));
    await waitFor(() => expect(ipc).toHaveBeenCalledTimes(1));
    expect(ipc.mock.calls[0]?.[0]).toMatchObject({
      action: 'accept',
      expectedRunId: 'run-reader-shown',
      feedback: expect.stringContaining('正文证据'),
    });
  });
});
