import { describe, expect, it } from 'vitest';
import { ProtocolHttpError } from '@closure/model-protocols';
import type {
  AgentRunPhaseEvent,
  CliTurnCallbacks,
  ModelRetryStatusEvent,
  PiNativeTurnEvent,
} from '@closure/shared-contracts';
import { runWithModelRetryObserver } from '@closure/shell-core/model/modelRetryContext';
import {
  currentRunPhaseObserver,
  notifyRunPhaseEvent,
  registerConversationRuntimeSink,
  runWithGuardedChatObservers,
  runWithoutRunPhaseObserver,
  runWithRunPhaseObserver,
} from '@closure/shell-core/model/runPhaseContext';
import {
  captureRuntimeObservers,
  emitCliRunPhase,
  wireExternalTurnRuntimeCallbacks,
} from '@closure/pi-runtime-host/runtime/cliBridge/acpPriorityContext';
import {
  notifyAcpApiErrorAttempt,
  waitForAcpEpochRetry,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHangGuards';
import { runAcpTurnWithPolicyRetry } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpRetry';
import { notifyModelRetryEvent } from '@closure/shell-core/model/modelRetryContext';

describe('Blocker #1 — background runPhase ALS isolation & terminal/abort observer gating', () => {
  it('clears inherited runPhaseObserver via runWithoutRunPhaseObserver across async background boundaries', async () => {
    const mainPhases: AgentRunPhaseEvent[] = [];

    await runWithRunPhaseObserver(
      { targetId: 'main-session', onRunPhase: (phase) => mainPhases.push(phase) },
      async () => {
        expect(currentRunPhaseObserver()?.targetId).toBe('main-session');

        // Foreground event reaches main session.
        notifyRunPhaseEvent({
          phase: 'waiting_first_token',
          detailKey: 'model_wait',
          startedAtMs: 1000,
        });
        expect(mainPhases).toHaveLength(1);

        // Background lane / Deep Inquiry / runNativeChild wrapped in runWithoutRunPhaseObserver
        // never inherits the main session's observer even across async timers.
        await runWithoutRunPhaseObserver(async () => {
          expect(currentRunPhaseObserver()).toBeUndefined();
          await new Promise<void>((resolve) => {
            setTimeout(() => {
              expect(currentRunPhaseObserver()).toBeUndefined();
              notifyRunPhaseEvent({
                phase: 'queued_slot',
                detailKey: 'acp_queue',
                startedAtMs: 2000,
              });
              emitCliRunPhase(undefined, {
                phase: 'connecting',
                detailKey: 'acp_handshake',
                startedAtMs: 2001,
              });
              resolve();
            }, 5);
          });
        });

        // Main session observer remains intact after background scope exits.
        expect(currentRunPhaseObserver()?.targetId).toBe('main-session');
      },
    );

    expect(mainPhases).toHaveLength(1);
    expect(mainPhases[0]?.phase).toBe('waiting_first_token');
  });

  it('drops late run_phase and model_retry events in runWithGuardedChatObservers after terminal or abort', () => {
    const emitted: Array<{ type: string; data: unknown }> = [];
    let terminated = false;
    const ac = new AbortController();

    runWithGuardedChatObservers(
      {
        targetId: 'sess-guard',
        signal: ac.signal,
        isTerminated: () => terminated,
        sendEvent: (ev) => emitted.push(ev),
      },
      () => {
        notifyRunPhaseEvent({ phase: 'connecting', detailKey: 'acp_handshake', startedAtMs: 10 });
        notifyModelRetryEvent({
          attempt: 1,
          maxRetries: 7,
          delayMs: 100,
          nextRetryAt: 110,
          reasonCode: 'acp-network',
        });
        expect(emitted.map((e) => e.type)).toEqual(['run_phase', 'model_retry']);

        // After terminalEventSent === true, late events must be silently dropped.
        terminated = true;
        notifyRunPhaseEvent({ phase: 'queued_slot', detailKey: 'acp_queue', startedAtMs: 20 });
        notifyModelRetryEvent({
          attempt: 2,
          maxRetries: 7,
          delayMs: 200,
          nextRetryAt: 220,
          reasonCode: 'acp-network',
        });
      },
    );
    expect(emitted).toHaveLength(2);

    // After signal.aborted === true, late events must also be dropped.
    const emittedAbort: Array<{ type: string; data: unknown }> = [];
    const ac2 = new AbortController();
    runWithGuardedChatObservers(
      {
        targetId: 'sess-abort',
        signal: ac2.signal,
        isTerminated: () => false,
        sendEvent: (ev) => emittedAbort.push(ev),
      },
      () => {
        ac2.abort(new DOMException('stopped', 'AbortError'));
        notifyRunPhaseEvent({ phase: 'connecting', detailKey: 'acp_handshake', startedAtMs: 30 });
        notifyModelRetryEvent({
          attempt: 1,
          maxRetries: 7,
          delayMs: 100,
          nextRetryAt: 130,
          reasonCode: 'acp-network',
        });
      },
    );
    expect(emittedAbort).toHaveLength(0);
  });
});

describe('Major #1 — single delivery when ALS is active alongside wired external callbacks', () => {
  it('delivers run_phase and model_retry exactly once (zero double emit) when ALS is active with wired callbacks', async () => {
    const projected: PiNativeTurnEvent[] = [];
    const uiPhaseEvents: AgentRunPhaseEvent[] = [];
    const uiRetryEvents: ModelRetryStatusEvent[] = [];

    await runWithRunPhaseObserver(
      { targetId: 'sess-single', onRunPhase: (phase) => uiPhaseEvents.push(phase) },
      async () =>
        runWithModelRetryObserver(
          { scope: 'chat', targetId: 'sess-single', onRetry: (retry) => uiRetryEvents.push(retry) },
          async () => {
            // Simulate nativeDialogueBridge forwarding PiNativeTurnEvent.kind === 'run_phase' to UI.
            const unregister = registerConversationRuntimeSink('conv-als-active', (event) => {
              projected.push(event);
              if (event.kind === 'run_phase') uiPhaseEvents.push(event.phase);
            });
            try {
              const captured = captureRuntimeObservers();
              const baseCallbacks: CliTurnCallbacks = {
                onDelta() {},
                onUsage() {},
                onVisibleRound() {},
                onAssistant: async () => [],
              };
              const wired = wireExternalTurnRuntimeCallbacks(
                baseCallbacks,
                'conv-als-active',
                captured,
              );

              // 1. Direct emitCliRunPhase while ALS is active -> must fire ONCE (via projection), NOT twice.
              emitCliRunPhase(wired, {
                phase: 'queued_slot',
                detailKey: 'acp_queue',
                startedAtMs: 100,
                queuePosition: 1,
              });
              expect(projected.filter((e) => e.kind === 'run_phase')).toHaveLength(1);
              expect(uiPhaseEvents).toHaveLength(1);

              // 2. runAcpTurnWithPolicyRetry while ALS is active -> 1 retry => 1 retrying phase + 1 retry event.
              let attempts = 0;
              await runAcpTurnWithPolicyRetry(
                { modelId: 'gemini-4', protocol: 'antigravity-cli' },
                wired,
                {
                  signal: new AbortController().signal,
                  delaysMs: [1],
                  sleep: async () => {},
                },
                async () => {
                  attempts += 1;
                  if (attempts === 1) throw new ProtocolHttpError('Service Unavailable', 503);
                  return 'ok';
                },
              );
              expect(attempts).toBe(2);
              expect(projected.filter((e) => e.kind === 'run_phase')).toHaveLength(2);
              expect(uiPhaseEvents).toHaveLength(2);
              expect(projected.filter((e) => e.kind === 'model_retry')).toHaveLength(1);
              expect(uiRetryEvents).toHaveLength(1);
              expect(uiRetryEvents[0]).toMatchObject({ scope: 'chat', targetId: 'sess-single' });

              // 3. waitForAcpEpochRetry + notifyAcpApiErrorAttempt while ALS is active -> 1 event each (no double fire).
              const waited = await waitForAcpEpochRetry({
                error: new ProtocolHttpError('Service Unavailable', 503),
                retryIndex: 1,
                delaysMs: [1],
                sleep: async () => {},
                signal: new AbortController().signal,
                modelId: 'gemini-4',
                protocol: 'antigravity-cli',
                onRetry: wired.onRetry,
              });
              expect(waited).toBe(true);
              expect(uiRetryEvents).toHaveLength(2);

              notifyAcpApiErrorAttempt(
                1,
                'unexpected eof',
                { modelId: 'gemini-4', protocol: 'antigravity-cli' },
                wired.onRetry,
              );
              expect(uiRetryEvents).toHaveLength(3);
            } finally {
              unregister();
            }
          },
        ),
    );
  });
});
