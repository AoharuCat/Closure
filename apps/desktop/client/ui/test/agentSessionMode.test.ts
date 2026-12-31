import { createElement } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('agent session mode API', () => {
  beforeEach(() => {
    (window as any).closureDesktop = {
      agent: {
        createAgentSession: vi.fn(async (input) => ({
          id: 's1',
          agentName: input.agentName,
          projectPath: input.projectPath,
          status: 'idle',
          messages: [],
        })),
      },
    };
    vi.resetModules();
  });

  it('creates sessions in workbench discussion mode separately from agentName', async () => {
    const { createAgentSession } = await import('../src/shared/api/agent');
    // CR-009 / workbench v2: legacy permission mode argument is normalized to 'discussion';
    // behaviorMode defaults to 'normal' when omitted.
    await createAgentSession('I:/project', 'readonly');

    expect((window as any).closureDesktop.agent.createAgentSession).toHaveBeenCalledWith({
      agentName: 'writer',
      projectPath: 'I:/project',
      mode: 'discussion',
      // Story 3.1: behaviorMode defaults to 'normal' when omitted.
      behaviorMode: 'normal',
      participationGear: undefined,
    });
  });

  it('preserves explicit discussion and suggest modes without escalating to execution', async () => {
    const { createAgentSession } = await import('../src/shared/api/agent');
    await createAgentSession('I:/project', 'discussion');
    await createAgentSession('I:/project', 'suggest');

    const calls = (window as any).closureDesktop.agent.createAgentSession.mock.calls;
    expect(calls[0]![0]).toEqual({
      agentName: 'writer',
      projectPath: 'I:/project',
      mode: 'discussion',
      behaviorMode: 'normal',
      participationGear: undefined,
    });
    expect(calls[1]![0]).toEqual({
      agentName: 'writer',
      projectPath: 'I:/project',
      mode: 'suggest',
      behaviorMode: 'normal',
      participationGear: undefined,
    });
  });

  it('sends explicit execution mode and omits mode when undefined or auto so backend applies project default', async () => {
    const { createAgentSession } = await import('../src/shared/api/agent');
    await createAgentSession('I:/project');
    await createAgentSession('I:/project', 'auto');
    await createAgentSession('I:/project', 'execution');

    const calls = (window as any).closureDesktop.agent.createAgentSession.mock.calls;
    for (const call of calls.slice(0, 2)) {
      expect(call[0]).toEqual({
        agentName: 'writer',
        projectPath: 'I:/project',
        behaviorMode: 'normal',
        participationGear: undefined,
      });
      expect('mode' in call[0]).toBe(false);
    }
    expect(calls[2]![0]).toEqual({
      agentName: 'writer',
      projectPath: 'I:/project',
      mode: 'execution',
      behaviorMode: 'normal',
      participationGear: undefined,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('aligns findOtherBusyProjectRun with backend lock semantics, shows OtherSessionBusyBanner, and marks stopSessionOptimistic aborted', async () => {
    const { findOtherBusyProjectRun, buildCancelSessionPatch, stopSessionOptimistic } =
      await import('../src/shared/store/agentSession/sendMessageHelpers');

    // (a) Restart-recovered pending questions hold no live backend lock -> non-blocking.
    const recoveredOnly = findOtherBusyProjectRun(
      {
        agentRunStates: {
          'old-s': {
            sessionId: 'old-s',
            phase: 'running',
            projectPath: 'I:/project',
            updatedAt: 1,
          },
        },
        pendingQuestionsBySession: {
          'old-s': [{ questionId: 'native-recovery:q1', nativeRecovery: { kind: 'author' } }],
        },
      },
      'I:/project',
      'new-s',
    );
    expect(recoveredOnly).toBeUndefined();

    // (b1) Live ask_author holds backend projectActiveRuns lock -> must be detected as busy.
    const liveAskAuthor = findOtherBusyProjectRun(
      {
        agentRunStates: {
          'old-s': {
            sessionId: 'old-s',
            phase: 'running',
            projectPath: 'I:/project',
            updatedAt: 1,
          },
        },
        pendingQuestionsBySession: { 'old-s': [{ questionId: 'q1' }] },
      },
      'I:/project',
      'new-s',
    );
    expect(liveAskAuthor?.sessionId).toBe('old-s');

    // (b2) Historical terminal chain status must NOT mask a fresh running Leader turn.
    for (const status of ['completed', 'error', 'aborted', 'interrupted'] as const) {
      const busyWithHistoryChain = findOtherBusyProjectRun(
        {
          agentRunStates: {
            'old-s': {
              sessionId: 'old-s',
              phase: 'running',
              projectPath: 'I:/project',
              updatedAt: 1,
            },
          },
          chainRunBySession: { 'old-s': { status } },
        },
        'I:/project',
        'new-s',
      );
      expect(busyWithHistoryChain?.sessionId).toBe('old-s');
    }

    // (b3) OtherSessionBusyBanner renders jump + stop controls for live busy sessions.
    const { useAppStore } = await import('../src/shared/store/appStore');
    const { OtherSessionBusyBanner } = await import(
      '../src/features/agent-panel/OtherSessionBusyBanner'
    );
    const prevState = useAppStore.getState();
    try {
      useAppStore.setState({
        currentProject: { path: 'I:/project', name: 'Test', type: 'novel', projectId: 'p1' } as any,
        agentSessionId: 'new-s',
        activeSessionRunning: false,
        pendingQuestionsBySession: { 'old-s': [{ questionId: 'q1' }] as any },
        agentRunStates: {
          'old-s': {
            sessionId: 'old-s',
            phase: 'running',
            projectPath: 'I:/project',
            updatedAt: 1,
          },
        },
        chainRunBySession: {
          'old-s': {
            sessionId: 'old-s',
            status: 'completed',
            completedNodes: [],
            currentNodeId: null,
            errorNodeId: null,
            streamNodeId: null,
            streamRole: null,
            streamPhase: null,
            streamText: '',
            streaming: false,
            updatedAt: 1,
          },
        },
      });
      const rendered = render(createElement(OtherSessionBusyBanner));
      expect(
        rendered.container.querySelector('[data-testid="agent-other-session-busy-banner"]'),
      ).not.toBeNull();
      expect(
        rendered.container.querySelector('[data-testid="agent-other-session-busy-stop-btn"]'),
      ).not.toBeNull();
    } finally {
      useAppStore.setState(prevState);
    }

    // (c) stopSessionOptimistic records runOutcomeBySession[targetSid] = 'aborted'.
    (window as any).closureDesktop.agent.abortAgentRun = vi.fn(async () => true);
    let optimisticState = {
      bgTasksByChildSession: {},
      chainRunBySession: {
        'old-s': {
          sessionId: 'old-s',
          status: 'running' as const,
          completedNodes: [],
          currentNodeId: null,
          errorNodeId: null,
          streamNodeId: null,
          streamRole: null,
          streamPhase: null,
          streamText: '',
          streaming: true,
          updatedAt: 1,
        },
      },
      interruptedWorkItems: [],
      runOutcomeBySession: {} as Record<string, string>,
    };
    const setAgentRunState = vi.fn();
    const clearSessionPending = vi.fn();
    stopSessionOptimistic(
      () => ({ setAgentRunState, clearSessionPending }),
      (updater) => {
        optimisticState = { ...optimisticState, ...updater(optimisticState as any) };
      },
      'old-s',
    );
    expect(optimisticState.runOutcomeBySession['old-s']).toBe('aborted');
    expect(optimisticState.chainRunBySession['old-s']?.status).toBe('aborted');
    expect(setAgentRunState).toHaveBeenCalledWith('old-s', { phase: 'idle', activity: undefined });
    expect(clearSessionPending).toHaveBeenCalledWith('old-s');

    const patch = buildCancelSessionPatch(
      {
        abortingSessionIds: {},
        runOutcomeBySession: {},
        agentSessionStatus: 'running',
        activeSessionRunning: true,
        agentMessages: [],
        modelRetryBySession: {},
        unreadReplyBySession: { 'old-s': { kind: 'reply', at: 1 } },
        interruptedWorkItems: [
          {
            kind: 'dialogue-turn',
            id: 'old-s',
            projectPath: 'I:/project',
            sessionId: 'old-s',
            title: 'old',
            status: 'interrupted',
            updatedAt: 1,
            resumable: true,
          },
        ],
        chainRunBySession: {
          'old-s': {
            sessionId: 'old-s',
            status: 'running',
            completedNodes: [],
            currentNodeId: null,
            errorNodeId: null,
            streamNodeId: null,
            streamRole: null,
            streamPhase: null,
            streamText: '',
            streaming: true,
            updatedAt: 1,
          },
        },
        bgTasksByChildSession: {},
      } as any,
      'old-s',
      (m) => m,
    );
    expect(patch.interruptedWorkItems).toEqual([]);
    expect(patch.unreadReplyBySession).toEqual({});
    expect(patch.chainRunBySession?.['old-s']?.status).toBe('aborted');
  });

  it('handles paused chain, live questions, missing timestamps, aborted outcome, and non-running bgTask in findOtherBusyProjectRun', async () => {
    const { findOtherBusyProjectRun } = await import(
      '../src/shared/store/agentSession/sendMessageHelpers'
    );
    const baseRun = {
      sessionId: 'old-s',
      phase: 'running' as const,
      projectPath: 'I:/project',
      updatedAt: 100,
    };
    // Paused chain with both timestamps (chain.updatedAt >= run.updatedAt) and no live question -> exempt.
    expect(
      findOtherBusyProjectRun(
        {
          agentRunStates: { 'old-s': baseRun },
          chainRunBySession: { 'old-s': { status: 'paused', updatedAt: 100 } },
        },
        'I:/project',
        'new-s',
      ),
    ).toBeUndefined();
    // Paused chain WITH a live pending question MUST remain busy (blocks concurrent project writes).
    expect(
      findOtherBusyProjectRun(
        {
          agentRunStates: { 'old-s': baseRun },
          chainRunBySession: { 'old-s': { status: 'paused', updatedAt: 200 } },
          pendingQuestionsBySession: {
            'old-s': [{ questionId: 'chapter-content:research:ep-8:r1' }],
          },
        },
        'I:/project',
        'new-s',
      )?.sessionId,
    ).toBe('old-s');
    // Missing either updatedAt timestamp on paused chain or run -> fail-closed busy.
    expect(
      findOtherBusyProjectRun(
        {
          agentRunStates: { 'old-s': baseRun },
          chainRunBySession: { 'old-s': { status: 'paused' } },
        },
        'I:/project',
        'new-s',
      )?.sessionId,
    ).toBe('old-s');
    expect(
      findOtherBusyProjectRun(
        {
          agentRunStates: {
            'old-s': { sessionId: 'old-s', phase: 'running', projectPath: 'I:/project' } as any,
          },
          chainRunBySession: { 'old-s': { status: 'paused', updatedAt: 100 } },
        },
        'I:/project',
        'new-s',
      )?.sessionId,
    ).toBe('old-s');
    expect(
      findOtherBusyProjectRun(
        { agentRunStates: { 'old-s': baseRun }, runOutcomeBySession: { 'old-s': 'aborted' } },
        'I:/project',
        'new-s',
      ),
    ).toBeUndefined();
    expect(
      findOtherBusyProjectRun(
        {
          agentRunStates: { 'old-s': baseRun },
          bgTasksByChildSession: { 'old-s': { status: 'completed' } },
        },
        'I:/project',
        'new-s',
      ),
    ).toBeUndefined();
  });
});
