/** Cold writer history's project anchor must not bring its old chain/Retry into a new conversation or another history. */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  (window as any).closureDesktop = {};
});

import { useAppStore } from '../src/shared/store/appStore';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { __clearAgentEventTracks, handleAgentStreamEvent } from '../src/shared/store/agentEvents';
import { __clearChainStreamState } from '../src/shared/store/chainStreamBuffer';
import type { AgentMessage } from '../src/shared/api/agent';

const projectPath = 'C:/fixture/chain-view';
const oldSid = 'old-writer';
const newSid = 'new-dialogue';
const oldUser: AgentMessage = {
  id: 'old-user',
  nativeEntryId: 'old-native-user',
  role: 'user',
  content: 'Write the old chapter',
  createdAt: 90,
};
const oldMessages = [oldUser];
const originalRestore = useAppStore.getState().restoreNativeAuthorProposals;

function historySession(id: string) {
  return id === oldSid
    ? {
        id,
        projectPath,
        status: 'idle',
        sessionRole: 'primary',
        messages: oldMessages,
        chainModelHistory: [
          {
            projectPath,
            sessionId: id,
            runId: 'old-run',
            status: 'aborted',
            updatedAt: 100,
            modelSelections: [
              {
                runId: 'old-run',
                nodeId: 'draft-writer-agent',
                role: 'writer-draft',
                phase: 'writing',
                modelRef: { keyId: 'claude', modelId: 'haiku' },
                source: 'native-frozen-selection',
              },
            ],
            modelFallbacks: [],
          },
        ],
      }
    : { id, projectPath, status: 'idle', sessionRole: 'primary', messages: [] };
}
function View() {
  const messages = useAppStore((state) => state.agentMessages);
  const running = useAppStore((state) => state.activeSessionRunning);
  return <AgentMessages messages={messages} loading={running} error={null} />;
}
async function coldWriter() {
  await act(async () => {
    await useAppStore.getState().switchAgentSession(oldSid, { autoResume: true });
  });
}
beforeEach(() => {
  __clearAgentEventTracks();
  __clearChainStreamState();
  ((window.closureDesktop as any).agent = {
    ...((window.closureDesktop as any).agent ?? {}),
    ...{
      getAgentSession: vi.fn(async (id: string) => historySession(id)),
      createAgentSession: vi.fn(async () => ({
        id: newSid,
        agentName: 'writer',
        projectPath,
        status: 'idle',
        messages: [],
      })),
      listAgentSessions: vi.fn(async () => ({ sessions: [] })),
      streamAgentMessage: vi.fn(async () => ({ status: 'completed' })),
      abortAgentRun: vi.fn(async () => ({ ok: true })),
    },
  }),
    window.closureDesktop;
  useAppStore.setState({ currentProject: { path: projectPath } as any });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: null,
    agentMessages: [],
    agentSessions: [],
    draftSession: false,
    activeSessionRunning: false,
    sessionSwitching: false,
    agentError: null,
    forkingSessionId: null,
    agentViewReadonly: false,
    agentRunStates: {},
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    pendingToolConfirmBySession: {},
    pendingDiffsBySession: {},
    pendingPatchBySession: {},
    pausedReviewBySession: {},
    pendingQuestionsBySession: {},
    nativeAuthorReadBySession: {},
    pendingAttachments: [],
    attachmentUploadStates: {},
    modelConfig: { keys: [] },
    projectDocumentHydrated: true,
    novelChapters: [],
    restoreNativeAuthorProposals: vi.fn(async () => true),
  });
});
afterEach(() => {
  cleanup();
  __clearChainStreamState();
  useAppStore.setState({ restoreNativeAuthorProposals: originalRestore });
});

describe('current conversation chain display boundary', () => {
  it('clears only the displayed old card on New conversation, including the next normal image question', async () => {
    await coldWriter();
    render(<View />);
    expect(screen.getByText('Chapter chain')).toBeInTheDocument();
    const retained = useAppStore.getState().chainRunBySession[oldSid];
    await act(async () => {
      await useAppStore.getState().newAgentSession();
    });
    expect(screen.queryByText('Chapter chain')).toBeNull();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(useAppStore.getState().chainRunBySession[oldSid]).toBe(retained);
    expect(useAppStore.getState().chainRunAnchorByProject[projectPath.toLowerCase()]).toBe(oldSid);
    act(() => {
      useAppStore.setState({
        pendingAttachments: [
          {
            type: 'image',
            id: 'fixture-image',
            path: 'images/fixture.png',
            label: 'Fixture image',
            b64hash: 'fixture',
          },
        ] as any,
      });
    });
    await act(async () => {
      expect(await useAppStore.getState().sendAgentMessage('Describe this original image')).toBe(
        true,
      );
    });
    await waitFor(() => expect(window.closureDesktop.agent.streamAgentMessage).toHaveBeenCalled());
    expect(window.closureDesktop.agent.streamAgentMessage).toHaveBeenCalledExactlyOnceWith({
      sessionId: newSid,
      content: 'Describe this original image',
      attachments: expect.arrayContaining([
        expect.objectContaining({ type: 'image', path: 'images/fixture.png' }),
      ]),
    });
    expect(useAppStore.getState().agentSessionId).toBe(newSid);
    expect(screen.queryByText('Chapter chain')).toBeNull();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(window.closureDesktop.agent.abortAgentRun).not.toHaveBeenCalled();
    expect(useAppStore.getState().chainRunBySession[oldSid]).toBe(retained);
  });

  it('keeps foreign late chain frames in their old owner while the new view stays clear, then restores own history on switch back', async () => {
    await coldWriter();
    render(<View />);
    await act(async () => {
      await useAppStore.getState().newAgentSession();
    });
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'chain-node-done',
        sessionId: oldSid,
        projectPath,
        data: { runId: 'old-run', nodeId: 'draft-writer-agent', status: 'done' },
      });
    });
    expect(screen.queryByText('Chapter chain')).toBeNull();
    await act(async () => {
      await useAppStore.getState().switchAgentSession(newSid);
    });
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'chain-node-done',
        sessionId: oldSid,
        projectPath,
        data: { runId: 'old-run', nodeId: '__chain_run__', status: 'aborted' },
      });
    });
    expect(screen.queryByText('Chapter chain')).toBeNull();
    expect(useAppStore.getState().chainRunBySession[oldSid].status).toBe('aborted');
    expect(useAppStore.getState().agentSessionId).toBe(newSid);
    await act(async () => {
      await useAppStore.getState().switchAgentSession(oldSid);
    });
    expect(screen.getByText('Chapter chain')).toBeInTheDocument();
    expect(useAppStore.getState().agentMessages[0].nativeEntryId).toBe('old-native-user');
    expect(window.closureDesktop.agent.abortAgentRun).not.toHaveBeenCalled();
  });

  it('hides the old card during a deferred history switch and keeps a late result from overriding New conversation', async () => {
    await coldWriter();
    render(<View />);
    let resolve!: (value: unknown) => void;
    (window.closureDesktop.agent.getAgentSession as any).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    let switching!: Promise<void>;
    act(() => {
      switching = useAppStore.getState().switchAgentSession(newSid);
    });
    expect(screen.queryByText('Chapter chain')).toBeNull();
    await act(async () => {
      await useAppStore.getState().newAgentSession();
    });
    await act(async () => {
      resolve(historySession(newSid));
      await switching;
    });
    expect(useAppStore.getState().agentSessionId).toBeNull();
    expect(screen.queryByText('Chapter chain')).toBeNull();
    expect(useAppStore.getState().chainRunBySession[oldSid]).toBeDefined();
  });

  it('still displays a new view-owned chain after New conversation', async () => {
    await coldWriter();
    await act(async () => {
      await useAppStore.getState().newAgentSession();
      await useAppStore.getState().switchAgentSession(newSid);
    });
    render(<View />);
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'chain-node-done',
        sessionId: newSid,
        projectPath,
        data: { runId: 'new-run', nodeId: 'brief-compiler-node', status: 'done' },
      });
    });
    expect(screen.getByText('Chapter chain')).toBeInTheDocument();
    expect(useAppStore.getState().chainRunBySession[newSid].runId).toBe('new-run');
    expect(window.closureDesktop.agent.abortAgentRun).not.toHaveBeenCalled();
  });
});
