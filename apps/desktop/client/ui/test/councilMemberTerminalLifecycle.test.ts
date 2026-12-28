import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../src/shared/api/agent';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  type AgentDispatchState,
  type AgentStreamWireEvent,
} from '../src/shared/store/agentEvents';

vi.mock('../src/shared/store/appStore', () => ({ useAppStore: vi.fn() }));

import { deriveCouncilMemberStates } from '../src/features/agent-panel/councilMemberState';

function createStore(initial: Partial<AgentDispatchState> = {}) {
  let state: AgentDispatchState = {
    agentSessionId: 'parent-1',
    agentMessages: [],
    activeSessionRunning: true,
    agentError: null,
    currentProject: { path: '/proj' },
    agentRunStates: {
      'parent-1': { sessionId: 'parent-1', phase: 'running', updatedAt: 1 },
    },
    setAgentRunState: (sessionId, patch) => {
      state = {
        ...state,
        agentRunStates: {
          ...state.agentRunStates,
          [sessionId]: {
            sessionId,
            phase: patch.phase ?? state.agentRunStates[sessionId]?.phase ?? 'idle',
            ...(patch.activity !== undefined ? { activity: patch.activity } : {}),
            ...(patch.sessionRole !== undefined ? { sessionRole: patch.sessionRole } : {}),
            ...(patch.projectPath !== undefined ? { projectPath: patch.projectPath } : {}),
            updatedAt: 2,
          },
        },
      };
    },
    chainRunBySession: {},
    modelSelectionNotices: {},
    modelFallbackNotices: {},
    bgTasksByChildSession: {},
    setPendingPatch: () => {},
    fieldMetadata: {},
    ...initial,
  };
  return {
    getState: () => state,
    setState: (
      partial:
        | Partial<AgentDispatchState>
        | ((s: AgentDispatchState) => Partial<AgentDispatchState>),
    ) => {
      const next = typeof partial === 'function' ? partial(state) : partial;
      state = { ...state, ...next };
    },
  };
}

const ROLE = 'council-member-agent·gemini-4-neon-high·冲突张力';

function emitChild(
  store: ReturnType<typeof createStore>,
  childSessionId: string,
  inner: Extract<AgentStreamWireEvent, { type: 'child' }>['data']['event'],
  overrides: Partial<Extract<AgentStreamWireEvent, { type: 'child' }>> = {},
) {
  handleAgentStreamEvent(store, {
    type: 'child',
    sessionId: 'parent-1',
    projectPath: '/proj',
    data: {
      source: 'subagent',
      role: ROLE,
      sessionId: childSessionId,
      depth: 1,
      event: inner,
    },
    ...overrides,
  });
}

describe('pre-write consultation council member terminal lifecycle', () => {
  beforeEach(() => {
    __clearAgentEventTracks();
  });

  it('transitions consultation member out of running when child-done completed arrives while parent write_chapter stays running', () => {
    const store = createStore();
    emitChild(store, 'consult-1', {
      type: 'model-selected',
      data: { keyId: 'k1', modelId: 'gemini-4-neon-high', sceneTag: 'council' },
    });
    emitChild(store, 'consult-1', { type: 'started', data: {} });

    const runningStates = deriveCouncilMemberStates(
      store.getState().agentMessages,
      store.getState().modelSelectionNotices?.['parent-1'] ?? [],
      true,
    );
    expect(runningStates[0]?.status).toBe('running');

    emitChild(store, 'consult-1', {
      type: 'assistant',
      data: { id: 'a1', content: '核心冲突需提前施压。' },
    });
    emitChild(store, 'consult-1', {
      type: 'child-done',
      data: { status: 'completed' },
    });

    expect(store.getState().activeSessionRunning).toBe(true);
    const settled = deriveCouncilMemberStates(
      store.getState().agentMessages,
      store.getState().modelSelectionNotices?.['parent-1'] ?? [],
      true,
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]?.status).toBe('completed');
    expect(store.getState().agentMessages.some((m) => m.streaming)).toBe(false);
  });

  it('clears started placeholder and settles timed-out/aborted consultation member without any assistant message', () => {
    const store = createStore();
    emitChild(store, 'consult-abort', {
      type: 'model-selected',
      data: { keyId: 'k1', modelId: 'gemini-4-neon-high', sceneTag: 'council' },
    });
    emitChild(store, 'consult-abort', { type: 'started', data: {} });
    expect(store.getState().agentMessages.some((m) => m.streaming)).toBe(true);

    emitChild(store, 'consult-abort', {
      type: 'child-done',
      data: { status: 'aborted', error: 'timeout-90s' },
    });

    expect(store.getState().agentMessages.some((m) => m.streaming)).toBe(false);
    const settled = deriveCouncilMemberStates(
      store.getState().agentMessages,
      store.getState().modelSelectionNotices?.['parent-1'] ?? [],
      true,
    );
    expect(settled[0]).toMatchObject({ status: 'aborted', reason: 'timeout-90s' });
  });

  it('settles errored consultation member as failed with reason while parent stays running', () => {
    const store = createStore();
    emitChild(store, 'consult-err', {
      type: 'model-selected',
      data: { keyId: 'k1', modelId: 'gemini-4-neon-high', sceneTag: 'council' },
    });
    emitChild(store, 'consult-err', {
      type: 'child-done',
      data: { status: 'error', error: 'provider-502' },
    });

    const settled = deriveCouncilMemberStates(
      store.getState().agentMessages,
      store.getState().modelSelectionNotices?.['parent-1'] ?? [],
      true,
    );
    expect(settled[0]).toMatchObject({ status: 'failed', reason: 'provider-502' });
  });

  it('preserves authoritative dispatch_council_member toolResult outcome over child-done completed', () => {
    const store = createStore();
    const toolResultMsg: AgentMessage = {
      id: 'tool-1',
      role: 'tool',
      content: '',
      createdAt: 10,
      toolResults: [
        {
          toolName: 'dispatch_council_member',
          output: 'partial text',
          metadata: {
            plan: { ref: { entryId: 'e1' } },
            memberId: 'conflict',
            childSessionId: 'c-tool-1',
            perspective: '冲突张力',
            resolvedModelRef: { modelId: 'gemini-4-neon-high' },
            terminal: {
              status: 'stopped',
              content: '方向：部分意见',
              error: 'max-rounds',
            },
          },
        },
      ],
    };
    store.setState({ agentMessages: [toolResultMsg] });
    emitChild(store, 'c-tool-1', {
      type: 'model-selected',
      data: { keyId: 'k1', modelId: 'gemini-4-neon-high', sceneTag: 'council' },
    });
    emitChild(store, 'c-tool-1', {
      type: 'child-done',
      data: { status: 'completed' },
    });

    const states = deriveCouncilMemberStates(
      store.getState().agentMessages,
      store.getState().modelSelectionNotices?.['parent-1'] ?? [],
      true,
    );
    expect(states[0]).toMatchObject({
      key: 'e1:conflict',
      status: 'partial',
      reason: 'max-rounds',
    });
  });

  it('does not flip inactive parent or completed bg child lane back to running on late child-done', () => {
    const store = createStore({
      agentSessionId: 'other-session',
      agentRunStates: {
        'parent-1': { sessionId: 'parent-1', phase: 'idle', updatedAt: 1 },
        'bg-1': { sessionId: 'bg-1', phase: 'idle', sessionRole: 'child', updatedAt: 1 },
      },
      bgTasksByChildSession: {
        'bg-1': {
          taskId: 't1',
          childSessionId: 'bg-1',
          parentSessionId: 'parent-1',
          role: 'researcher',
          status: 'completed',
          notify: 'silent',
          startedAt: 1,
          updatedAt: 2,
        },
      },
    });

    emitChild(store, 'consult-bg', {
      type: 'child-done',
      data: { status: 'completed' },
    });
    expect(store.getState().agentRunStates['parent-1']?.phase).toBe('idle');

    handleAgentStreamEvent(store, {
      type: 'child',
      sessionId: 'bg-1',
      sessionRole: 'child',
      projectPath: '/proj',
      data: {
        source: 'subagent',
        role: 'researcher',
        sessionId: 'bg-1',
        depth: 1,
        event: { type: 'child-done', data: { status: 'completed' } },
      },
    });
    expect(store.getState().agentRunStates['bg-1']?.phase).toBe('idle');
    expect(store.getState().bgTasksByChildSession?.['bg-1']?.status).toBe('completed');
  });
});
