import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchTaskView, WorkbenchTaskViewResult } from '@closure/shared-contracts';
const port = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../src/shared/api/workbench', () => ({ readWorkbenchTaskView: port.read }));
import { WorkbenchTaskDetails } from '../src/features/agent-panel/WorkbenchTaskDetails';
import { useWorkbenchTaskView } from '../src/features/agent-panel/useWorkbenchTaskView';

const unknown = { status: 'unavailable' as const, reason: 'fixture-unavailable' };
function view(id = 'child-a'): WorkbenchTaskView {
  const operation = { projectPath: '/fixture', sessionId: id, originalRequestId: 'request-a' };
  const target = {
    operation,
    parentSessionId: 'parent-a',
    conversationId: '20',
    taskId: '30',
    attemptId: 'attempt-a',
    inputRevision: 2,
  };
  return {
    projectPath: '/fixture',
    workId: 'work-a',
    parentSessionId: 'parent-a',
    sessionId: id,
    conversationId: '20',
    operation,
    observedAtMs: 1,
    consistency: 'sequential-reads',
    selection: 'current',
    ancestry: [
      { sessionId: 'parent-a', conversationId: '10' },
      { sessionId: id, conversationId: '20', parentSessionId: 'parent-a' },
    ],
    goal: {
      status: 'available',
      value: {
        conversationId: '20',
        entryId: '21',
        content: 'Exact delegated goal',
        text: 'Exact delegated goal',
      },
    },
    boundary: {
      status: 'available',
      value: {
        authorities: [
          {
            sessionId: 'parent-a',
            conversationId: '10',
            inputRevision: 1,
            authority: {
              version: 1,
              revision: 1,
              workId: 'work-a',
              sessionId: 'parent-a',
              state: 'execution',
              grant: {
                questionId: 'question',
                questionEntryId: '11',
                answerEntryId: '12',
                answerText: 'Only chapter one',
                grantedAtMs: 1,
                scope: {
                  taskId: 'original-goal',
                  goal: 'Revise only chapter one',
                  targets: [{ domain: 'chapter', id: 'chapter-1' }],
                  toolIds: ['rewrite_passage'],
                  termination: { kind: 'task', taskId: 'original-goal' },
                },
              },
            },
          },
          { sessionId: id, conversationId: '20', inputRevision: 2, authority: null },
        ],
      },
    },
    current: {
      status: 'available',
      value: {
        target,
        task: {
          status: 'available',
          value: {
            taskId: '30',
            conversationId: '20',
            kind: 'pi.agent',
            nativeState: 'running',
            abortRequested: true,
          },
        },
        cancellation: 'requested',
      },
    },
    tasks: [],
    unavailableTaskIds: [],
    recovery: unknown,
    usage: {
      status: 'available',
      value: {
        scope: 'selected-conversation-tasks',
        operation,
        complete: true,
        knownTokens: 15,
        calls: 1,
        heldTokens: 5,
        hasUnknown: true,
        hasViolation: false,
        cost: unknown,
        attempts: [
          {
            attemptId: 'attempt-a',
            conversationId: '20',
            taskId: '30',
            phase: 'model',
            modelRef: { keyId: 'slot-a', modelId: 'admitted-route' },
            providerId: 'provider-a',
            status: 'unknown',
            reservedTokens: 5,
            heldTokens: 5,
            violationRecorded: false,
          },
        ],
      },
    },
  };
}
function Harness({ id = 'child-a', boundary = '' }: { id?: string; boundary?: string }) {
  const result = useWorkbenchTaskView('/fixture', 'parent-a', id, boundary, 0);
  return <WorkbenchTaskDetails locale="en-US" {...result} onRefresh={vi.fn()} />;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(() => {
  port.read.mockReset();
});
afterEach(cleanup);

describe('selected native task observation', () => {
  it('preserves full goal and separate ancestor constraints, known subtotal, unknown route/cost and cancellation request', () => {
    render(
      <WorkbenchTaskDetails
        locale="en-US"
        view={view()}
        loading={false}
        failed={false}
        onRefresh={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText(/Task and execution/));
    expect(screen.getByText('Exact delegated goal')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Permission and boundaries'));
    expect(screen.getByText('Revise only chapter one')).toBeInTheDocument();
    expect(screen.getAllByText('Execute')).toHaveLength(1);
    expect(screen.getByText('Permission details are unavailable.')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Model calls and usage'));
    expect(screen.queryByText('Known tokens · 15')).not.toBeInTheDocument();
    expect(
      screen.queryByText('Some or all usage is unknown; it is not counted as zero.'),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Actual charge unavailable')).not.toBeInTheDocument();
    expect(screen.getByText('Physical model route unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Attempt tokens · Unknown')).not.toBeInTheDocument();
    expect(screen.queryByText(/fallback index 0/)).not.toBeInTheDocument();
    expect(
      screen.getByText('Stop requested; cancellation is not yet confirmed.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Cancellation confirmed')).not.toBeInTheDocument();
  });

  it('shows recorded terminal history without implying an active task or rerun', () => {
    const historical = view();
    historical.selection = 'history';
    historical.current = unknown;
    historical.tasks = [
      {
        taskId: '30',
        conversationId: '20',
        kind: 'pi.agent',
        nativeState: 'terminal',
        terminalOutcome: { status: 'failed', reason: 'Actual provider failure' },
      },
    ];
    render(
      <WorkbenchTaskDetails
        locale="en-US"
        view={historical}
        loading={false}
        failed={false}
        onRefresh={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Task and execution · Historical run' }));
    fireEvent.click(screen.getByRole('button', { name: 'Recorded outcomes' }));
    expect(screen.getByText(/Task 30 · Failed/)).toHaveTextContent('Actual provider failure');
    expect(
      screen.queryAllByRole('button').filter((button) => !button.hasAttribute('aria-expanded')),
    ).toHaveLength(0);
  });

  it('shows the independent original-task restriction path without turning its historical grant into new write permission', () => {
    const current = view();
    if (current.boundary.status !== 'available') throw new Error('fixture boundary');
    const originalAuthority = current.boundary.value.authorities[0];
    current.boundary.value.sourceConstraints = {
      status: 'available',
      value: [
        {
          kind: 'context-continuation',
          target: {
            projectPath: '/fixture',
            leaderSessionId: 'parent-a',
            sessionId: 'old-child',
            conversationId: '50',
            requestId: 'old-request',
            answerEntryId: '51',
            answerSha256: 'a'.repeat(64),
            bindingSha256: 'b'.repeat(64),
          },
          budgetOperation: {
            projectPath: '/fixture',
            sessionId: 'budget-root',
            originalRequestId: 'budget-request',
          },
          ancestry: [
            { sessionId: 'parent-a', conversationId: '10' },
            { sessionId: 'old-child', conversationId: '50', parentSessionId: 'parent-a' },
          ],
          authorities: [
            { ...originalAuthority, nativePermissions: ['readonly'] },
            {
              sessionId: 'old-child',
              conversationId: '50',
              inputRevision: 1,
              authority: null,
              nativePermissions: ['readonly'],
            },
          ],
        },
      ],
    };
    const { rerender } = render(
      <WorkbenchTaskDetails
        locale="en-US"
        view={current}
        loading={false}
        failed={false}
        onRefresh={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Task and execution/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Permission and boundaries' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Constraints inherited from the original task' }),
    );
    expect(screen.getByText('Original task · old-child · answer record 51')).toBeInTheDocument();
    expect(screen.getByText('Shared budget origin · budget-root')).toBeInTheDocument();
    expect(screen.getAllByText('Recorded native constraints · readonly')).toHaveLength(2);
    expect(
      screen.getByText(
        'Historical permission record; execution is no longer enabled by this record.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Historical permission records do not authorize new writes/),
    ).toBeInTheDocument();
    current.boundary.value.sourceConstraints = unknown;
    rerender(
      <WorkbenchTaskDetails
        locale="en-US"
        view={current}
        loading={false}
        failed={false}
        onRefresh={vi.fn()}
      />,
    );
    expect(
      screen.queryByText('Original task · old-child · answer record 51'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'Original task constraints could not be verified. This view does not grant permission.',
      ),
    ).toBeInTheDocument();
  });

  it('ignores late A facts after selection B and clears stale facts after a failed boundary read', async () => {
    const old = deferred<WorkbenchTaskViewResult>();
    const selectedB = view('child-b');
    selectedB.goal = {
      status: 'available',
      value: {
        conversationId: '20',
        entryId: '21',
        content: 'Current B goal',
        text: 'Current B goal',
      },
    };
    port.read
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ status: 'ok', view: selectedB })
      .mockRejectedValueOnce(new Error('read unavailable'));
    const mounted = render(<Harness />);
    mounted.rerender(<Harness id="child-b" />);
    fireEvent.click(await screen.findByRole('button', { name: /Task and execution/ }));
    await screen.findByText('Current B goal');
    await act(async () => {
      old.resolve({ status: 'ok', view: view() });
      await old.promise;
    });
    expect(screen.queryByText('Exact delegated goal')).not.toBeInTheDocument();
    expect(port.read).toHaveBeenNthCalledWith(2, {
      projectPath: '/fixture',
      parentSessionId: 'parent-a',
      sessionId: 'child-b',
    });
    mounted.rerender(<Harness id="child-b" boundary="new-tool-result" />);
    await waitFor(() => expect(screen.queryByText('Current B goal')).not.toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Task details are unavailable. Original output remains below.',
    );
    expect(screen.queryByText('Known tokens · 15')).not.toBeInTheDocument();
  });
});
