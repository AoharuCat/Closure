import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  type AgentDispatchState,
  type AgentStreamWireEvent,
} from '../src/shared/store/agentEvents';
import {
  __clearAgentStreamBuffers,
  readAgentStreamSummarySnapshot,
} from '../src/shared/store/agentStreamBuffer';
import { useToastStore } from '../src/shared/store/toastStore';

function createTestStore() {
  return create<AgentDispatchState>((set) => ({
    agentSessionId: 'sess-1',
    agentMessages: [],
    activeSessionRunning: true,
    agentError: null,
    agentSessionStatus: 'running',
    currentProject: { path: '/proj-a' },
    agentRunStates: {
      'sess-1': {
        sessionId: 'sess-1',
        phase: 'running',
        activity: 'compaction',
        projectPath: '/proj-a',
        updatedAt: Date.now(),
      },
    },
    setAgentRunState: (sessionId, patch) =>
      set((s) => {
        const prev = s.agentRunStates[sessionId];
        const next = {
          sessionId,
          phase: patch.phase,
          projectPath: patch.projectPath ?? prev?.projectPath,
          ...('activity' in patch
            ? patch.activity !== undefined
              ? { activity: patch.activity }
              : {}
            : prev?.activity !== undefined
              ? { activity: prev.activity }
              : {}),
          updatedAt: Date.now(),
        };
        return { agentRunStates: { ...s.agentRunStates, [sessionId]: next } };
      }),
    chainRunBySession: {},
    modelRetryBySession: {},
    runOutcomeBySession: {},
    setPausedReview: () => {},
    setPendingPatch: () => {},
    fieldMetadata: {},
    resolvedLocale: 'zh-CN',
  }));
}

function wire(event: AgentStreamWireEvent): AgentStreamWireEvent {
  return { sessionId: 'sess-1', projectPath: '/proj-a', ...event };
}

describe('Terminal disconnect/error settlement & live compaction status (Requirement B)', () => {
  beforeEach(() => {
    __clearAgentEventTracks();
    __clearAgentStreamBuffers();
  });

  afterEach(() => {
    __clearAgentEventTracks();
    __clearAgentStreamBuffers();
    vi.restoreAllMocks();
  });

  it('shows live compaction placeholder on compactedCount=0, clears cleanly on finish (>0) or abort (-1)', () => {
    const store = createTestStore();
    const toastSpy = vi.spyOn(useToastStore.getState(), 'showToast').mockImplementation(() => {});

    // 1. Overflow compaction starts -> visible streamingToolName placeholder + activity='compaction'
    handleAgentStreamEvent(store, wire({ type: 'compaction', data: { compactedCount: 0 } }));
    expect(store.getState().agentRunStates['sess-1']?.activity).toBe('compaction');
    expect(
      store
        .getState()
        .agentMessages.some((m) => m.streaming === true && Boolean(m.streamingToolName)),
    ).toBe(true);
    expect(toastSpy).not.toHaveBeenCalled();

    // 2. Compaction finishes with 6 entries -> clears placeholder & activity, shows toast
    handleAgentStreamEvent(store, wire({ type: 'compaction', data: { compactedCount: 6 } }));
    expect(store.getState().agentRunStates['sess-1']?.activity).toBeUndefined();
    expect(store.getState().agentMessages.some((m) => m.streaming === true)).toBe(false);
    expect(toastSpy).toHaveBeenCalledTimes(1);

    // 3. Second compaction starts then aborts (-1) -> clears placeholder & activity without toast
    handleAgentStreamEvent(store, wire({ type: 'compaction', data: { compactedCount: 0 } }));
    expect(store.getState().agentMessages.some((m) => m.streaming === true)).toBe(true);
    handleAgentStreamEvent(store, wire({ type: 'compaction', data: { compactedCount: -1 } }));
    expect(store.getState().agentRunStates['sess-1']?.activity).toBeUndefined();
    expect(store.getState().agentMessages.some((m) => m.streaming === true)).toBe(false);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it('purges buffered live compaction stream entry when compaction settles while user is viewing another session', () => {
    const store = createTestStore();
    const toastSpy = vi.spyOn(useToastStore.getState(), 'showToast').mockImplementation(() => {});

    // Compaction starts while sess-1 is active -> live buffer & placeholder exist
    handleAgentStreamEvent(store, wire({ type: 'compaction', data: { compactedCount: 0 } }));
    const liveBeforeSwitch = readAgentStreamSummarySnapshot('sess-1');
    expect(liveBeforeSwitch.isStreaming).toBe(true);
    expect(liveBeforeSwitch.activeMessageId).toBe('pi-compaction-live-sess-1');
    expect(liveBeforeSwitch.streamingToolName).toBeTruthy();

    // User switches away to sess-2 (with its own active streaming message)
    store.setState({
      agentSessionId: 'sess-2',
      agentMessages: [
        { id: 'sess-2-live', role: 'assistant', content: '其他会话正流式输出', streaming: true },
      ],
    });

    // Compaction finishes in background for sess-1 -> must purge sess-1 buffer & clear activity without touching sess-2 or showing toast
    handleAgentStreamEvent(store, wire({ type: 'compaction', data: { compactedCount: 4 } }));
    const afterBackgroundSettle = readAgentStreamSummarySnapshot('sess-1');
    expect(afterBackgroundSettle.isStreaming).toBe(false);
    expect(afterBackgroundSettle.activeMessageId).toBeNull();
    expect(afterBackgroundSettle.streamingToolName).toBeNull();
    expect(store.getState().agentRunStates['sess-1']?.activity).toBeUndefined();
    expect(store.getState().agentMessages).toHaveLength(1);
    expect(store.getState().agentMessages[0]?.id).toBe('sess-2-live');
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it('unconditionally clears streaming, thinking activity, and retry state on terminal error and ignores late model_retry', () => {
    const store = createTestStore();

    // Active streaming placeholder + live retry strip + toolPhase
    handleAgentStreamEvent(
      store,
      wire({
        type: 'delta',
        data: { messageId: 'm-live', channel: 'reasoning', delta: '思考中...' },
      }),
    );
    handleAgentStreamEvent(
      store,
      wire({
        type: 'model_retry',
        data: {
          attempt: 2,
          maxRetries: 7,
          delayMs: 3000,
          nextRetryAt: Date.now() + 3000,
          reasonCode: 'acp-network',
        },
      }),
    );
    expect(store.getState().agentMessages.some((m) => m.streaming === true)).toBe(true);
    expect(store.getState().modelRetryBySession?.['sess-1']).toBeDefined();

    // Terminal disconnect/error arrives
    handleAgentStreamEvent(
      store,
      wire({ type: 'error', data: { message: 'cli-acp-network-issue: unexpected EOF' } }),
    );
    const settled = store.getState();
    expect(settled.activeSessionRunning).toBe(false);
    expect(settled.agentSessionStatus).toBe('error');
    expect(settled.agentError).toBe('cli-acp-network-issue: unexpected EOF');
    expect(settled.agentRunStates['sess-1']?.phase).toBe('error');
    expect(settled.agentRunStates['sess-1']?.activity).toBeUndefined();
    expect(settled.agentMessages.some((m) => m.streaming === true)).toBe(false);
    expect(settled.modelRetryBySession?.['sess-1']).toBeUndefined();
    expect(settled.runOutcomeBySession?.['sess-1']).toBe('error');

    // A late winding-down model_retry arriving after terminal error must NEVER resurrect running/thinking state
    handleAgentStreamEvent(
      store,
      wire({
        type: 'model_retry',
        data: {
          attempt: 3,
          maxRetries: 7,
          delayMs: 5000,
          nextRetryAt: Date.now() + 5000,
          reasonCode: 'acp-network',
        },
      }),
    );
    expect(store.getState().agentRunStates['sess-1']?.phase).toBe('error');
    expect(store.getState().modelRetryBySession?.['sess-1']).toBeUndefined();
  });
});
