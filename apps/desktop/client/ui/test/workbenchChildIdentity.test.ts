/**
 * Workbench layout 01 regression: display tags are shared by repeated dispatches.
 * Only trusted child-envelope IDs may join inspector records; streaming replacement,
 * buffer reconstruction and tool routing must retain those IDs. Skill envelopes use
 * the parent business ID and must never become registered child records.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import type { AgentChildStreamEvent, AgentMessage } from '../src/shared/api/agent';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  type AgentDispatchState,
  type AgentStreamWireEvent,
} from '../src/shared/store/agentEvents';
import {
  __clearAgentStreamBuffers,
  setStreamFlushIntervalMs,
} from '../src/shared/store/agentStreamBuffer';
import { groupChildTags } from '../src/features/agent-panel/messageGrouping';

const PARENT = 'leader-1';
const PROJECT = '/workbench-identity-fixture';
const TAG = '[subagent:researcher:d2]';

const useTestStore = create<AgentDispatchState>()((set) => ({
  agentSessionId: PARENT,
  agentMessages: [],
  activeSessionRunning: false,
  agentError: null,
  currentProject: { path: PROJECT },
  agentRunStates: {},
  chainRunBySession: {},
  setAgentRunState: (sessionId, patch) =>
    set((state) => ({
      agentRunStates: {
        ...state.agentRunStates,
        [sessionId]: { sessionId, phase: 'idle', updatedAt: Date.now(), ...patch },
      },
    })),
  setPendingToolConfirm: () => {},
  pushPendingDiff: () => {},
  setPausedReview: () => {},
  setPendingPatch: () => {},
  fieldMetadata: {},
}));

function emit(
  childId: string,
  inner: AgentChildStreamEvent['event'],
  source: 'subagent' | 'skill' = 'subagent',
  parentId = PARENT,
) {
  const event: AgentStreamWireEvent = {
    type: 'child',
    sessionId: parentId,
    projectPath: PROJECT,
    data: { source, role: 'researcher', sessionId: childId, depth: 2, event: inner },
  };
  handleAgentStreamEvent(useTestStore, event);
}

function source(childSessionId: string): NonNullable<AgentMessage['childSource']> {
  return { parentSessionId: PARENT, childSessionId, role: 'researcher', depth: 2 };
}

function childMessage(id: string, childId: string, parentId = PARENT): AgentMessage {
  return {
    id,
    role: 'assistant',
    content: `${TAG} ${id}`,
    createdAt: 1,
    childSource: { ...source(childId), parentSessionId: parentId },
  };
}

beforeEach(() => {
  __clearAgentEventTracks();
  __clearAgentStreamBuffers();
  setStreamFlushIntervalMs(250);
  useTestStore.setState({
    agentSessionId: PARENT,
    agentMessages: [],
    activeSessionRunning: false,
    agentError: null,
    agentRunStates: {},
    chainRunBySession: {},
    currentProject: { path: PROJECT },
  });
  vi.useFakeTimers();
});

afterEach(() => {
  __clearAgentStreamBuffers();
  __clearAgentEventTracks();
  vi.useRealTimers();
});

describe('trusted child execution identity', () => {
  it('preserves the exact owner and child ID from started through delta, final and tool records', () => {
    emit('child-a', { type: 'started', data: {} });
    expect(useTestStore.getState().agentMessages).toEqual([
      expect.objectContaining({
        id: 'child-start:child-a',
        streaming: true,
        childSource: source('child-a'),
      }),
    ]);

    emit('child-a', {
      type: 'delta',
      data: { messageId: 'a-result', channel: 'text', delta: 'partial' },
    });
    emit('child-a', {
      type: 'delta',
      data: { messageId: 'a-result', channel: 'reasoning', delta: 'thinking' },
    });
    emit('child-a', {
      type: 'delta',
      data: { messageId: 'a-result', channel: 'tool', delta: '', toolName: 'search' },
    });
    vi.advanceTimersByTime(250);
    expect(useTestStore.getState().agentMessages).toEqual([
      expect.objectContaining({
        id: 'a-result',
        childSource: source('child-a'),
        content: `${TAG} partial`,
        reasoning: 'thinking',
        streamingToolName: 'search',
        streaming: true,
      }),
    ]);

    emit('child-a', {
      type: 'assistant',
      data: { id: 'a-result', content: 'complete', reasoning: 'full reasoning' },
    });
    emit('child-a', {
      type: 'tool',
      data: { id: 'a-tool', results: [{ toolName: 'search', output: 'found' }] },
    });
    expect(useTestStore.getState().agentMessages).toEqual([
      expect.objectContaining({
        id: 'a-result',
        childSource: source('child-a'),
        streaming: false,
        content: `${TAG} complete`,
        reasoning: 'full reasoning',
      }),
      expect.objectContaining({
        id: 'a-tool',
        role: 'tool',
        childSource: source('child-a'),
        toolResults: [{ toolName: 'search', output: 'found' }],
      }),
    ]);
  });

  it('retains the child ID when a pending buffer has to reconstruct a missing placeholder', () => {
    emit('child-a', {
      type: 'delta',
      data: { messageId: 'reconstructed', channel: 'text', delta: 'recover me' },
    });
    useTestStore.setState({ agentMessages: [] });
    vi.advanceTimersByTime(250);
    expect(useTestStore.getState().agentMessages).toEqual([
      expect.objectContaining({
        id: 'reconstructed',
        content: `${TAG} recover me`,
        childSource: source('child-a'),
        streaming: true,
      }),
    ]);
  });

  it('keeps repeated same-role dispatches and distinct parents in independent inspectable groups', () => {
    const records = [
      childMessage('a1', 'child-a'),
      childMessage('a2', 'child-a'),
      childMessage('b1', 'child-b'),
      childMessage('b2', 'child-b'),
      childMessage('other-parent', 'child-b', 'leader-2'),
    ];
    const groups = groupChildTags(records);
    expect(
      groups.map((group) =>
        group.type === 'child-group'
          ? group.messages.map((message) => message.id)
          : [group.message.id],
      ),
    ).toEqual([['a1', 'a2'], ['b1', 'b2'], ['other-parent']]);
    expect(groups.every((group) => group.type === 'child-group')).toBe(true);
  });

  it('preserves chronological fragments when two actual child IDs interleave with the leader', () => {
    emit('child-a', { type: 'assistant', data: { id: 'a1', content: 'first A' } });
    emit('child-b', { type: 'assistant', data: { id: 'b1', content: 'first B' } });
    const leader: AgentMessage = {
      id: 'leader-message',
      role: 'assistant',
      content: 'leader interruption',
      createdAt: 1,
    };
    useTestStore.setState((state) => ({ agentMessages: [...state.agentMessages, leader] }));
    emit('child-a', { type: 'assistant', data: { id: 'a2', content: 'later A' } });
    const records = useTestStore.getState().agentMessages;
    expect(records.map((message) => message.id)).toEqual(['a1', 'b1', 'leader-message', 'a2']);
    expect(
      records
        .filter((message) => message.childSource?.childSessionId === 'child-a')
        .map((message) => message.id),
    ).toEqual(['a1', 'a2']);
    expect(groupChildTags(records).map((group) => group.type)).toEqual([
      'child-group',
      'child-group',
      'single',
      'child-group',
    ]);
  });

  it('does not promote skill events carrying the parent ID into a registered child', () => {
    emit(PARENT, { type: 'started', data: {} }, 'skill');
    expect(useTestStore.getState().agentMessages[0].childSource).toBeUndefined();
    emit(
      PARENT,
      { type: 'delta', data: { messageId: 'skill-result', channel: 'text', delta: 'skill text' } },
      'skill',
    );
    vi.advanceTimersByTime(250);
    expect(useTestStore.getState().agentMessages[0].childSource).toBeUndefined();
    emit(
      PARENT,
      { type: 'assistant', data: { id: 'skill-result', content: 'skill result' } },
      'skill',
    );
    emit(
      PARENT,
      {
        type: 'tool',
        data: { id: 'skill-tool', results: [{ toolName: 'outline_read', output: 'ok' }] },
      },
      'skill',
    );
    expect(useTestStore.getState().agentMessages).toHaveLength(2);
    expect(
      useTestStore.getState().agentMessages.every((message) => message.childSource === undefined),
    ).toBe(true);
  });

  it('does not assign the selected leader as owner of a different parent child event', () => {
    emit(
      'child-foreign',
      { type: 'assistant', data: { id: 'foreign', content: 'other owner' } },
      'subagent',
      'leader-2',
    );
    expect(useTestStore.getState().agentMessages).toEqual([]);
    expect(useTestStore.getState().agentSessionId).toBe(PARENT);
  });
});
