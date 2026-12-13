import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthorSessionCandidate, AuthorSessionPendingResult } from '@closure/shared-contracts';

vi.hoisted(() => {
  (window as any).closureDesktop = {};
});

import { useAppStore } from '../src/shared/store/appStore';
import { __clearAgentEventTracks } from '../src/shared/store/agentEvents';
import { nativeForkTarget } from '../src/shared/store/agentSessionSlice';
import { WorkspaceProjectScope } from '../src/widgets/layout/WorkspaceProjectScope';
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import { selectWorkbenchRetainedRecords } from '../src/shared/store/workbenchRetainedRecords';

const projectPath = 'C:/fixture/cold-proposals';
const sid = 'native-756-business-session';
const message = {
  id: 'pi@853',
  nativeEntryId: '853',
  role: 'assistant' as const,
  content: 'Committed answer',
  createdAt: 1,
  generatedBy: { keyId: 'selected-cli', modelId: 'haiku', reportedModelIds: ['third-party-model'] },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function candidate(
  proposalId: string,
  state: AuthorSessionCandidate['targets'][number]['state'],
  reason?: string,
): AuthorSessionCandidate {
  return {
    proposal: {
      proposalId,
      version: 1,
      proposalKind: 'native-field',
      summaryText: 'Scene proposal',
      generatedBy: 'scene_graph_update',
      manifestHash: `${proposalId}-manifest`,
      createdAtMs: 1,
      sourceRefs: [],
      targets: [
        {
          targetKind: 'creative-field',
          targetId: 'scene_graph',
          ops: [{ action: 'set', data: { nodes: [], edges: [] } }],
          outputFieldVersion: 1,
          baseline: {
            fieldVersion: 0,
            valueSha256: '0'.repeat(64),
            locked: false,
            schemaVersion: 1,
          },
        },
      ],
    },
    targets: [{ targetId: 'scene_graph', state, selected: true, ...(reason ? { reason } : {}) }],
  };
}

const accepted = (candidates: AuthorSessionCandidate[]): AuthorSessionPendingResult => ({
  status: 'accepted',
  candidates,
  historicalQualification: 'pre-adapter-outcomes-unrecorded',
});
const session = {
  id: sid,
  projectPath,
  status: 'idle',
  permissionMode: 'suggest',
  messages: [message],
};
let watch: ReturnType<typeof deferred<void>>;
let associated: boolean;
const pending = vi.fn(async (): Promise<AuthorSessionPendingResult> => {
  if (!associated) throw new Error('native IPC: project-unassociated');
  return accepted([
    candidate('p5', 'blocked', 'native-one-shot-original-revision-mismatch'),
    candidate('p6', 'pending'),
  ]);
});
const getSession = vi.fn(async () => structuredClone(session));
const listSessions = vi.fn(async () => ({
  sessions: [{ id: sid, projectPath, permissionMode: 'suggest' }],
}));
const decide = vi.fn();
const apply = vi.fn();
const stream = vi.fn();
const fork = vi.fn();

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  pending.mockReset();
  associated = false;
  watch = deferred<void>();
  __clearAgentEventTracks();
  pending.mockImplementation(async () => {
    if (!associated) throw new Error('native IPC: project-unassociated');
    return accepted([
      candidate('p5', 'blocked', 'native-one-shot-original-revision-mismatch'),
      candidate('p6', 'pending'),
    ]);
  });
  ((window.closureDesktop as any).project = {
    ...((window.closureDesktop as any).project ?? {}),
    ...{
      watchProject: vi.fn(async () => {
        await watch.promise;
        associated = true;
      }),
      unwatchProject: vi.fn(async () => {}),
    },
  }),
    ((window.closureDesktop as any).agent = {
      ...((window.closureDesktop as any).agent ?? {}),
      ...{
        getAgentSession: getSession,
        listAgentSessions: listSessions,
        streamAgentMessage: stream,
        forkAgentSession: fork,
      },
    }),
    ((window.closureDesktop as any).research = {
      ...((window.closureDesktop as any).research ?? {}),
      ...{
        authorSessionPending: pending,
        authorDecide: decide,
        authorApply: apply,
        authorReviseChoices: vi.fn(),
      },
    }),
    window.closureDesktop;
  useAppStore.setState({
    currentProject: {
      path: projectPath,
      projectId: 'cold-fixture',
      name: 'Cold fixture',
      type: 'novel',
    },
    resolvedLocale: 'en-US',
    agentSessionId: null,
    agentMessages: [],
    agentSessions: [],
    agentRunStates: {},
    pendingPatchBySession: {},
    nativeAuthorReadBySession: {},
    pendingQuestionsBySession: {},
    pendingToolConfirmBySession: {},
    pendingDiffsBySession: {},
    pausedReviewBySession: {},
    activeSessionRunning: false,
    sessionSwitching: false,
    draftSession: false,
  });
  useAppStore.getState().resetAgentForProjectSwitch();
});
afterEach(cleanup);

function CurrentHistory() {
  const messages = useAppStore((state) => state.agentMessages);
  return (
    <>
      {messages.map((value) => (
        <AgentMessageItem key={value.id} message={value} />
      ))}
    </>
  );
}
const mount = () =>
  render(
    <WorkspaceProjectScope projectPath={projectPath}>
      <CurrentHistory />
    </WorkspaceProjectScope>,
  );
const allowAssociation = async () => {
  await act(async () => {
    watch.resolve();
    await watch.promise;
  });
};
const noEffects = () => {
  expect(decide).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
  expect(stream).not.toHaveBeenCalled();
  expect(fork).not.toHaveBeenCalled();
};
const noApprovals = () => {
  expect(pending).not.toHaveBeenCalled();
  expect(screen.queryByRole('heading', { name: 'Patch Review' })).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  noEffects();
};

describe('cold native history after approval retirement and actual project association', () => {
  it('waits for watch acknowledgment then restores exact committed history without reviving p5/p6', async () => {
    mount();
    expect(getSession).not.toHaveBeenCalled();
    expect(listSessions).not.toHaveBeenCalled();
    expect(pending).not.toHaveBeenCalled();
    expect(nativeForkTarget(useAppStore.getState(), message).ok).toBe(false);
    await allowAssociation();
    await screen.findByText('Committed answer');
    expect(getSession).toHaveBeenCalledWith(sid, projectPath);
    expect(useAppStore.getState().agentMessages[0]).toMatchObject({
      ...message,
      settledHistory: true,
    });
    expect(useAppStore.getState().pendingPatchBySession[sid]).toBeUndefined();
    expect(nativeForkTarget(useAppStore.getState(), message).ok).toBe(true);
    noApprovals();
  });
  it('an obsolete pending-proposal read cannot block the actual committed source or session selection', async () => {
    const oldRead = deferred<AuthorSessionPendingResult>();
    pending.mockReturnValueOnce(oldRead.promise);
    mount();
    await allowAssociation();
    await screen.findByText('Committed answer');
    expect(useAppStore.getState().sessionSwitching).toBe(false);
    expect(nativeForkTarget(useAppStore.getState(), message).ok).toBe(true);
    noApprovals();
    oldRead.resolve(accepted([]));
  });
  it('a real history read refusal preserves cached committed data and retries only that read', async () => {
    mount();
    await allowAssociation();
    await screen.findByText('Committed answer');
    getSession.mockRejectedValueOnce(new Error('history disconnected'));
    await act(async () => {
      await useAppStore.getState().switchAgentSession(sid);
    });
    expect(useAppStore.getState().agentError).toContain('history disconnected');
    expect(useAppStore.getState().agentMessages[0]).toMatchObject(message);
    expect(useAppStore.getState().sessionSwitching).toBe(false);
    await act(async () => {
      await useAppStore.getState().switchAgentSession(sid);
    });
    expect(useAppStore.getState().agentMessages[0]).toMatchObject(message);
    expect(getSession).toHaveBeenCalledTimes(3);
    noApprovals();
  });
  it('preserves existing renderer-only proposals/read errors for explicit copying without blocking native history', async () => {
    const retained = {
      sessionId: sid,
      patch: {
        runId: 'retained-native-run',
        createdAt: '2026-10-21T00:00:00.000Z',
        patches: [
          {
            field: 'scene_graph' as const,
            action: 'set' as const,
            data: { nodes: [], edges: [] },
            fieldVersion: 1,
            generatedBy: 'scene_graph_update',
          },
        ],
      },
      selections: {},
      issues: [],
      nativeCandidates: [candidate('p5', 'blocked', 'baseline-conflict')],
    };
    const oldError = { status: 'error' as const, reason: 'author read disconnected' };
    useAppStore.setState({
      pendingPatchBySession: { [sid]: retained },
      nativeAuthorReadBySession: { [sid]: oldError },
    });
    mount();
    await allowAssociation();
    await screen.findByText('Committed answer');
    expect(useAppStore.getState().pendingPatchBySession[sid]).toBe(retained);
    expect(useAppStore.getState().nativeAuthorReadBySession[sid]).toBe(oldError);
    expect(selectWorkbenchRetainedRecords(useAppStore.getState(), projectPath, sid)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'pending-patch',
          raw: retained,
          storage: 'renderer-memory-only',
        }),
        expect.objectContaining({ kind: 'native-author-read-error', raw: oldError }),
      ]),
    );
    expect(nativeForkTarget(useAppStore.getState(), message).ok).toBe(true);
    noApprovals();
  });
  it('keeps refused, uncertain and settled original states as raw native metadata instead of pending actions', async () => {
    const candidates = [
      candidate('refused', 'rejected-conflict', 'baseline-conflict'),
      candidate('uncertain', 'reconciliation-waiting', 'native-effect-unsettled'),
      candidate('applied', 'applied'),
      candidate('rejected', 'rejected'),
    ];
    const original = {
      id: 'pi@854',
      nativeEntryId: '854',
      role: 'tool' as const,
      createdAt: 2,
      content: '',
      toolResults: [
        {
          toolName: 'scene_graph_update',
          output: 'Historical native proposal states',
          metadata: {
            type: 'field_patch',
            field: 'scene_graph',
            action: 'set',
            data: { nodes: [], edges: [] },
            nativeCandidates: candidates,
          },
        },
      ],
    };
    getSession.mockResolvedValueOnce({
      ...session,
      messages: [message, original],
    } as typeof session);
    mount();
    await allowAssociation();
    await screen.findByText('Committed answer');
    expect(useAppStore.getState().agentMessages[1]).toMatchObject(original);
    fireEvent.click(
      screen
        .getAllByRole('button')
        .find((button) => button.classList.contains('agent-tool-card-header'))!,
    );
    fireEvent.click(
      screen
        .getAllByRole('button')
        .find((button) => button.classList.contains('wb-collapsible-trigger'))!,
    );
    expect(screen.getByText(/"reconciliation-waiting"/, { exact: false })).toBeTruthy();
    expect(useAppStore.getState().pendingPatchBySession[sid]).toBeUndefined();
    noApprovals();
  });
  it('does not resume a cancelled project scope when the old watch acknowledgment arrives', async () => {
    const current = mount();
    current.unmount();
    useAppStore.setState({
      currentProject: { path: 'C:/fixture/new-project', name: 'New', type: 'novel' },
    });
    useAppStore.getState().resetAgentForProjectSwitch();
    await allowAssociation();
    expect(useAppStore.getState().agentSessionId).toBeNull();
    expect(getSession).not.toHaveBeenCalled();
    expect(pending).not.toHaveBeenCalled();
    noEffects();
  });
  it('keeps an explicit new-session draft when association finishes later', async () => {
    mount();
    await useAppStore.getState().newAgentSession();
    await allowAssociation();
    expect(useAppStore.getState().draftSession).toBe(true);
    expect(useAppStore.getState().agentSessionId).toBeNull();
    expect(getSession).not.toHaveBeenCalled();
    expect(pending).not.toHaveBeenCalled();
    noEffects();
  });
});
