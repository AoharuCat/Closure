// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { useAppStore } from '../src/shared/store/appStore';
import { __clearAgentEventTracks, handleAgentStreamEvent } from '../src/shared/store/agentEvents';
import {
  __clearAgentStreamBuffers,
  bufferStreamDelta,
  flushStreamBuffersNow,
  readAgentStreamSummarySnapshot,
  recordCalibratedTurnSpeed,
} from '../src/shared/store/agentStreamBuffer';
import {
  __clearAgentRunPhases,
  beginSessionRunPhase,
  readSessionRunPhaseSnapshot,
  STREAM_STALL_MS,
} from '../src/shared/store/agentRunPhaseTracker';
import type { AgentMessage } from '../src/shared/api/agent';
import { translate } from '../src/shared/i18n/useI18n';
import { ComposerSpeedMeter } from '../src/features/agent-panel/composer/ComposerSpeedMeter';
import {
  AgentRunPhaseIndicator,
  formatRunPhaseElapsed,
} from '../src/features/agent-panel/AgentRunPhaseIndicator';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { InlineNotice } from '../src/shared/components/feedback/InlineNotice';
import { Spinner } from '../src/shared/components/fluent';

const PROJECT_PATH = 'I:/echo/observability-test';

function tZh(key: string, params?: Record<string, string | number>): string {
  return translate('zh-CN', key, params);
}

function makeMsg(
  overrides: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return {
    content: '',
    createdAt: Date.now(),
    ...overrides,
  };
}

function seedStore(overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: {
      projectId: 'p-obs',
      name: 'Observability',
      path: PROJECT_PATH,
      type: 'novel',
    },
  } as never);
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    agentSessionId: 'sess-1',
    activeSessionRunning: false,
    sessionSwitching: false,
    agentViewReadonly: false,
    agentRunStates: {},
    runOutcomeBySession: {},
    pendingQuestionsBySession: {},
    modelFallbackNotices: {},
    modelSelectionNotices: {},
    bridgeNoticesBySession: {},
    modelRetryBySession: {},
    agentMessages: [],
    agentError: null,
    agentSessionStatus: 'idle',
    abortingSessionIds: {},
    ...overrides,
  } as never);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-13T00:00:00.000Z'));
  __clearAgentStreamBuffers();
  __clearAgentEventTracks();
  __clearAgentRunPhases();
  seedStore();
});

afterEach(() => {
  cleanup();
  __clearAgentStreamBuffers();
  __clearAgentEventTracks();
  __clearAgentRunPhases();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('P1-4 ComposerSpeedMeter: eliminates stale calibrated rate during active pre-TTFT turns', () => {
  it('never falls back to previous turn 57.9 tok/s while activeSessionRunning && !isLive', () => {
    const prevAssistant = makeMsg({
      id: 'a-prev',
      role: 'assistant',
      content: '上一轮完成回复',
      usage: { completionTokens: 579 },
      timing: { streamDurationMs: 10_000, ttftMs: 400 },
    });

    // Idle state after Turn 1 shows calibrated 57.9 tok/s.
    recordCalibratedTurnSpeed('sess-1', prevAssistant.usage, prevAssistant.timing);
    const { container } = render(
      <ComposerSpeedMeter sessionId="sess-1" agentMessages={[prevAssistant]} t={tZh} />,
    );
    expect(container.querySelector('.composer-speed-meter')?.getAttribute('data-speed-mode')).toBe(
      'calibrated',
    );
    expect(container.querySelector('.composer-speed-meter')?.textContent).toContain('57.9 tok/s');

    // Turn 2 starts (activeSessionRunning=true, zero delta yet) -> must switch to neutral waiting state, NOT 57.9 tok/s.
    act(() => {
      useAppStore.setState({ activeSessionRunning: true });
    });
    const waitingMeter = container.querySelector('.composer-speed-meter');
    expect(waitingMeter).not.toBeNull();
    expect(waitingMeter?.getAttribute('data-speed-mode')).toBe('waiting');
    expect(waitingMeter?.textContent).toContain('-- tok/s');
    expect(waitingMeter?.textContent).not.toContain('57.9');
    expect(waitingMeter?.getAttribute('title')).toBe(tZh('agent.composerSpeedWaitingTitle'));

    // First delta arrives at t=0 (<500ms) -> still waiting, never falls back to 57.9.
    act(() => {
      bufferStreamDelta(useAppStore, 'sess-1', 'a-turn2', 'text', '新回合首段内容');
    });
    expect(container.querySelector('.composer-speed-meter')?.getAttribute('data-speed-mode')).toBe(
      'waiting',
    );
    expect(container.querySelector('.composer-speed-meter')?.textContent).not.toContain('57.9');

    // After >= 500ms of live deltas -> switches to live estimated ~tok/s.
    act(() => {
      vi.advanceTimersByTime(1000);
      bufferStreamDelta(
        useAppStore,
        'sess-1',
        'a-turn2',
        'text',
        '继续输出足够的中文段落用于触发实时速率采样展示',
      );
      flushStreamBuffersNow(useAppStore);
    });
    const liveMeter = container.querySelector('.composer-speed-meter');
    expect(liveMeter?.getAttribute('data-speed-mode')).toBe('estimated');
    expect(liveMeter?.textContent).toMatch(/~\d+(\.\d)? tok\/s/);

    // Turn 2 finishes -> idle calibrated rate updates to Turn 2 exact speed.
    act(() => {
      handleAgentStreamEvent(useAppStore as never, {
        type: 'done',
        sessionId: 'sess-1',
        projectPath: PROJECT_PATH,
        data: {
          status: 'ok',
          usage: { completionTokens: 420 },
          timing: { streamDurationMs: 10_000 },
        },
      });
    });
    const finalMeter = container.querySelector('.composer-speed-meter');
    expect(finalMeter?.getAttribute('data-speed-mode')).toBe('calibrated');
    expect(finalMeter?.textContent).toContain('42.0 tok/s');
  });

  it('stays hidden during first-turn pre-TTFT when no prior calibrated history exists', () => {
    useAppStore.setState({ activeSessionRunning: true });
    const { container } = render(
      <ComposerSpeedMeter sessionId="sess-1" agentMessages={[]} t={tZh} />,
    );
    expect(container.querySelector('.composer-speed-meter')).toBeNull();
  });
});

describe('P0-2 & P1-5 Full-lifecycle run_phase indicator, elapsed counter, and 60s Pre-TTFT stall watchdog', () => {
  it('triggers stalled warning at 60s even with zero deltas / empty streamBuffers, and clears on activity', () => {
    act(() => {
      handleAgentStreamEvent(useAppStore as never, {
        type: 'run-started',
        sessionId: 'sess-1',
        projectPath: PROJECT_PATH,
        data: {},
      });
    });

    const userMsgs = [makeMsg({ id: 'u1', role: 'user', content: '继续写第十二章' })];
    const { container } = render(<AgentMessages messages={userMsgs} loading={true} error={null} />);

    const row = container.querySelector('.agent-turn-thinking-row');
    expect(row).not.toBeNull();
    expect(row?.classList.contains('closure-inline-notice')).toBe(false);
    expect(row?.querySelector('.closure-inline-notice')).toBeNull();
    expect(row?.querySelector('.closure-inline-notice__icon')).toBeNull();
    expect(row?.querySelectorAll('.closure-status-indicator')).toHaveLength(1);
    expect(row?.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe(
      tZh('agent.generating'),
    );
    expect(row?.textContent).toContain(tZh('agent.statusThinking'));
    expect(container.querySelector('[data-testid="agent-run-phase-elapsed"]')).toBeNull();

    // Advance 6s -> elapsed counter appears (tabular-nums).
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(container.querySelector('[data-testid="agent-run-phase-elapsed"]')?.textContent).toBe(
      '6s',
    );
    expect(readSessionRunPhaseSnapshot('sess-1').stalled).toBe(false);

    // Advance remaining 54s (total 60s silent, zero deltas) -> stalled warning appears inline.
    act(() => {
      vi.advanceTimersByTime(STREAM_STALL_MS - 6_000);
    });
    expect(readSessionRunPhaseSnapshot('sess-1').stalled).toBe(true);
    expect(readAgentStreamSummarySnapshot('sess-1').stalled).toBe(true);
    const stalledEl = container.querySelector('[data-testid="agent-run-phase-stalled"]');
    expect(stalledEl).not.toBeNull();
    expect(stalledEl?.textContent).toContain('60');
    expect(
      container.querySelector('.agent-run-phase-indicator--warning')?.getAttribute('data-stalled'),
    ).toBe('true');

    // Receiving a new run_phase event refreshes activity and clears stalled immediately.
    act(() => {
      handleAgentStreamEvent(useAppStore as never, {
        type: 'run_phase',
        sessionId: 'sess-1',
        projectPath: PROJECT_PATH,
        data: {
          phase: 'waiting_first_token',
          detailKey: 'model_wait',
          startedAtMs: Date.now(),
        },
      });
    });
    expect(readSessionRunPhaseSnapshot('sess-1').stalled).toBe(false);
    expect(container.querySelector('[data-testid="agent-run-phase-stalled"]')).toBeNull();
    expect(container.querySelector('.agent-turn-thinking-row')?.textContent).toContain(
      tZh('agent.runPhase.waitingFirstToken'),
    );
  });

  it('supports InlineNotice icon={null}/icon={false} omission and custom icon replacement without default info icon', () => {
    const omitted = render(
      <InlineNotice intent="neutral" animated={false} icon={null}>
        <span data-testid="custom-only-body">loading</span>
      </InlineNotice>,
    );
    expect(omitted.container.querySelector('.closure-inline-notice__icon')).toBeNull();
    expect(omitted.container.querySelector('[data-testid="custom-only-body"]')).not.toBeNull();

    const falsy = render(
      <InlineNotice intent="neutral" animated={false} icon={false}>
        <span data-testid="falsy-icon-body">plain</span>
      </InlineNotice>,
    );
    expect(falsy.container.querySelector('.closure-inline-notice__icon')).toBeNull();
    expect(falsy.container.querySelector('[data-testid="falsy-icon-body"]')).not.toBeNull();

    const replaced = render(
      <InlineNotice intent="neutral" animated={false} icon={<Spinner size="tiny" />}>
        <span>working</span>
      </InlineNotice>,
    );
    const iconSlot = replaced.container.querySelector('.closure-inline-notice__icon');
    expect(iconSlot).not.toBeNull();
    expect(iconSlot?.querySelector('.fui-Spinner')).not.toBeNull();
    expect(iconSlot?.querySelector('svg[data-fui-icon]')).toBeNull();
  });

  it('renders accurate localized copy for every run_phase kind, detailKey, queuePosition, and toolName', () => {
    const { container } = render(
      <AgentRunPhaseIndicator sessionId="sess-1" active={true} t={tZh} />,
    );

    const cases: Array<{
      event: Parameters<typeof handleAgentStreamEvent>[1] & { type: 'run_phase' };
      expected: string;
    }> = [
      {
        event: {
          type: 'run_phase',
          sessionId: 'sess-1',
          projectPath: PROJECT_PATH,
          data: { phase: 'preflight', detailKey: 'methodology_precheck', startedAtMs: Date.now() },
        },
        expected: tZh('agent.runPhase.preflightMethodology'),
      },
      {
        event: {
          type: 'run_phase',
          sessionId: 'sess-1',
          projectPath: PROJECT_PATH,
          data: { phase: 'preflight', detailKey: 'research_precheck', startedAtMs: Date.now() },
        },
        expected: tZh('agent.runPhase.preflightResearch'),
      },
      {
        event: {
          type: 'run_phase',
          sessionId: 'sess-1',
          projectPath: PROJECT_PATH,
          data: { phase: 'preflight', detailKey: 'memory_summary', startedAtMs: Date.now() },
        },
        expected: tZh('agent.runPhase.preflightMemory'),
      },
      {
        event: {
          type: 'run_phase',
          sessionId: 'sess-1',
          projectPath: PROJECT_PATH,
          data: {
            phase: 'queued_slot',
            detailKey: 'acp_queue',
            queuePosition: 3,
            activeHolders: 2,
            slotLimit: 2,
            startedAtMs: Date.now(),
          },
        },
        expected: tZh('agent.runPhase.queuedSlotWithPosition', { pos: 3 }),
      },
      {
        event: {
          type: 'run_phase',
          sessionId: 'sess-1',
          projectPath: PROJECT_PATH,
          data: { phase: 'connecting', detailKey: 'acp_handshake', startedAtMs: Date.now() },
        },
        expected: tZh('agent.runPhase.connecting'),
      },
      {
        event: {
          type: 'run_phase',
          sessionId: 'sess-1',
          projectPath: PROJECT_PATH,
          data: { phase: 'connecting', detailKey: 'acp_seed', startedAtMs: Date.now() },
        },
        expected: tZh('agent.runPhase.connectingSeed'),
      },
      {
        event: {
          type: 'run_phase',
          sessionId: 'sess-1',
          projectPath: PROJECT_PATH,
          data: { phase: 'waiting_first_token', detailKey: 'model_wait', startedAtMs: Date.now() },
        },
        expected: tZh('agent.runPhase.waitingFirstToken'),
      },
      {
        event: {
          type: 'run_phase',
          sessionId: 'sess-1',
          projectPath: PROJECT_PATH,
          data: { phase: 'retrying', startedAtMs: Date.now() },
        },
        expected: tZh('agent.runPhase.retrying'),
      },
      {
        event: {
          type: 'run_phase',
          sessionId: 'sess-1',
          projectPath: PROJECT_PATH,
          data: {
            phase: 'tool_running',
            detailKey: 'tool_call',
            toolName: 'read_chapters',
            startedAtMs: Date.now(),
          },
        },
        expected: '正在执行工具：',
      },
    ];

    for (const item of cases) {
      act(() => {
        handleAgentStreamEvent(useAppStore as never, item.event);
      });
      expect(container.textContent).toContain(item.expected);
    }

    expect(formatRunPhaseElapsed(18)).toBe('18s');
    expect(formatRunPhaseElapsed(72)).toBe('1m 12s');
  });

  it('isolates run phase across sessions and resets completely on delta, done, and cancelAgent', () => {
    act(() => {
      beginSessionRunPhase('sess-a', { reset: true });
      handleAgentStreamEvent(useAppStore as never, {
        type: 'run_phase',
        sessionId: 'sess-a',
        projectPath: PROJECT_PATH,
        data: { phase: 'queued_slot', queuePosition: 2, startedAtMs: Date.now() },
      });
    });

    // Session B must remain completely idle and isolated from Session A.
    expect(readSessionRunPhaseSnapshot('sess-a').active).toBe(true);
    expect(readSessionRunPhaseSnapshot('sess-a').phase?.phase).toBe('queued_slot');
    expect(readSessionRunPhaseSnapshot('sess-b').active).toBe(false);
    expect(readSessionRunPhaseSnapshot('sess-b').phase).toBeNull();

    // First delta marks hasReceivedFirstDelta=true and refreshes activity.
    act(() => {
      vi.advanceTimersByTime(30_000);
      useAppStore.setState({ agentSessionId: 'sess-a', activeSessionRunning: true });
      handleAgentStreamEvent(useAppStore as never, {
        type: 'delta',
        sessionId: 'sess-a',
        projectPath: PROJECT_PATH,
        data: { messageId: 'm-a1', channel: 'text', delta: '正文首字' },
      });
    });
    expect(readSessionRunPhaseSnapshot('sess-a').hasReceivedFirstDelta).toBe(true);
    expect(readSessionRunPhaseSnapshot('sess-a').stalled).toBe(false);

    // Done clears tracker completely and stops watchdog timers.
    act(() => {
      handleAgentStreamEvent(useAppStore as never, {
        type: 'done',
        sessionId: 'sess-a',
        projectPath: PROJECT_PATH,
        data: { status: 'ok' },
      });
    });
    expect(readSessionRunPhaseSnapshot('sess-a').active).toBe(false);
    expect(readSessionRunPhaseSnapshot('sess-a').phase).toBeNull();

    // cancelAgent clears tracker immediately and converges pending abortAgentRun before rapid resend.
    let resolveAbort!: () => void;
    const abortPromise = new Promise<boolean>((resolve) => {
      resolveAbort = () => resolve(true);
    });
    let resolveStream!: (v: { status: 'ok' }) => void;
    const streamPromise = new Promise<{ status: 'ok' }>((resolve) => {
      resolveStream = resolve;
    });
    const abortMock = vi.fn(() => abortPromise);
    const streamMock = vi.fn(() => streamPromise);
    const getSessionMock = vi.fn(async () => null);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: {
        abortAgentRun: abortMock,
        streamAgentMessage: streamMock,
        getAgentSession: getSessionMock,
      },
    };

    act(() => {
      useAppStore.setState({
        agentSessionId: 'sess-a',
        activeSessionRunning: true,
        agentSessionStatus: 'running',
      });
      beginSessionRunPhase('sess-a', { reset: true });
      useAppStore.getState().cancelAgent();
    });

    expect(readSessionRunPhaseSnapshot('sess-a').active).toBe(false);
    expect(useAppStore.getState().abortingSessionIds['sess-a']).toBe(true);

    // Rapid resend while abortAgentRun is still in flight must wait for abort convergence first,
    // and a late old-turn done(aborted) arriving mid-wait must NOT clobber the new turn's state.
    let sendPromise!: Promise<boolean>;
    let duplicateSendPromise!: Promise<boolean>;
    act(() => {
      sendPromise = useAppStore.getState().sendAgentMessage('马上重试上一句');
      duplicateSendPromise = useAppStore.getState().sendAgentMessage('重复连点');
    });
    expect(streamMock).not.toHaveBeenCalled();

    // Old turn's late done(aborted) arrives before pendingAbort resolves.
    act(() => {
      handleAgentStreamEvent(useAppStore as never, {
        type: 'done',
        sessionId: 'sess-a',
        projectPath: PROJECT_PATH,
        data: { status: 'aborted' },
      });
    });

    act(() => {
      resolveAbort();
    });
    return Promise.all([sendPromise, duplicateSendPromise]).then(([accepted, dupAccepted]) => {
      expect(accepted).toBe(true);
      expect(dupAccepted).toBe(false);
      expect(streamMock).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().abortingSessionIds['sess-a']).toBeUndefined();
      expect(useAppStore.getState().activeSessionRunning).toBe(true);
      expect(useAppStore.getState().runOutcomeBySession['sess-a']).toBeUndefined();
      expect(readSessionRunPhaseSnapshot('sess-a').active).toBe(true);
      expect(useAppStore.getState().agentMessages.some((m) => m.content === '马上重试上一句')).toBe(
        true,
      );

      // New turn's run_phase events must be accepted (not dropped by stale 'aborted' outcome).
      act(() => {
        handleAgentStreamEvent(useAppStore as never, {
          type: 'run_phase',
          sessionId: 'sess-a',
          projectPath: PROJECT_PATH,
          data: { phase: 'connecting', detailKey: 'acp_handshake', startedAtMs: Date.now() },
        });
      });
      expect(readSessionRunPhaseSnapshot('sess-a').phase?.phase).toBe('connecting');
      resolveStream({ status: 'ok' });
    });
  });

  it('guards idle ok sessions against late stray run_phase / model_retry events and scopes abortingSessionIds cleanup to the latest abort', async () => {
    // 1. Blocker #1 UI defense-in-depth: completed ('ok' + 'idle') session must never resurrect to running on stray run_phase / model_retry.
    act(() => {
      useAppStore.setState({
        agentSessionId: 'sess-idle',
        activeSessionRunning: true,
        agentSessionStatus: 'running',
      });
      handleAgentStreamEvent(useAppStore as never, {
        type: 'run-started',
        sessionId: 'sess-idle',
        projectPath: PROJECT_PATH,
        data: {},
      });
      handleAgentStreamEvent(useAppStore as never, {
        type: 'done',
        sessionId: 'sess-idle',
        projectPath: PROJECT_PATH,
        data: { status: 'completed' },
      });
    });
    expect(useAppStore.getState().activeSessionRunning).toBe(false);
    expect(useAppStore.getState().runOutcomeBySession['sess-idle']).toBe('ok');
    expect(useAppStore.getState().agentRunStates['sess-idle']?.phase).toBe('idle');
    expect(readSessionRunPhaseSnapshot('sess-idle').active).toBe(false);

    act(() => {
      handleAgentStreamEvent(useAppStore as never, {
        type: 'run_phase',
        sessionId: 'sess-idle',
        projectPath: PROJECT_PATH,
        data: { phase: 'queued_slot', detailKey: 'acp_queue', startedAtMs: Date.now() },
      });
      handleAgentStreamEvent(useAppStore as never, {
        type: 'model_retry',
        sessionId: 'sess-idle',
        projectPath: PROJECT_PATH,
        data: {
          scope: 'chat',
          targetId: 'sess-idle',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 1000,
          reason: 'network',
        } as never,
      });
    });
    expect(useAppStore.getState().activeSessionRunning).toBe(false);
    expect(useAppStore.getState().agentRunStates['sess-idle']?.phase).toBe('idle');
    expect(readSessionRunPhaseSnapshot('sess-idle').active).toBe(false);

    // 2. Major #2: overlapping cancelAgent calls only clear abortingSessionIds when the latest abort finishes.
    let resolveAbort1!: () => void;
    let resolveAbort2!: () => void;
    const p1 = new Promise<boolean>((r) => {
      resolveAbort1 = () => r(true);
    });
    const p2 = new Promise<boolean>((r) => {
      resolveAbort2 = () => r(true);
    });
    const abortMock = vi.fn().mockReturnValueOnce(p1).mockReturnValueOnce(p2);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { abortAgentRun: abortMock, getAgentSession: vi.fn(async () => null) },
    };

    act(() => {
      useAppStore.setState({ agentSessionId: 'sess-c2', activeSessionRunning: true });
      useAppStore.getState().cancelAgent();
      useAppStore.getState().cancelAgent();
    });
    expect(useAppStore.getState().abortingSessionIds['sess-c2']).toBe(true);

    resolveAbort1();
    await Promise.resolve();
    await Promise.resolve();
    expect(useAppStore.getState().abortingSessionIds['sess-c2']).toBe(true);

    resolveAbort2();
    await act(async () => {
      await p2;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useAppStore.getState().abortingSessionIds['sess-c2']).toBeUndefined();
  });
});
