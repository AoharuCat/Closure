import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import { CircuitOpenError } from '@closure/model-protocols';

let mockGatewayConfig: ModelConfig = { keys: [] };

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => mockGatewayConfig,
}));

vi.mock('../main/ipc/agentImageParts', () => ({
  resolveImageParts: async (messages: unknown[]) => messages,
}));

import {
  BREAKER_COOLDOWN_MS,
  BREAKER_THRESHOLD,
  _resetBreakerForTest,
  _setBreakerClockForTest,
  acquireAttemptFor,
  breakerKey,
  breakerVerdict,
  classifyFailureKind,
  peekBreakerState,
  recordFailureFor,
  releaseProbe,
  tryAcquireHalfOpenProbe,
} from '@closure/shell-core/ipc/circuitBreaker';
import { _setGatewayRetryPolicyForTest, handleGenerateText } from '../main/ipc/modelGatewayIpc';

describe('Wave 18A: CircuitBreaker half-open single-probe mutex lock & failure classification', () => {
  afterEach(() => {
    mockGatewayConfig = { keys: [] };
    _setGatewayRetryPolicyForTest(null);
    _setBreakerClockForTest(undefined);
    _resetBreakerForTest();
    vi.unstubAllGlobals();
  });

  it('allows exactly 1 half-open probe after cooldown while concurrently rejecting stampede callers', () => {
    let now = 10_000;
    _setBreakerClockForTest(() => now);

    // Trip breaker to OPEN
    for (let i = 0; i < BREAKER_THRESHOLD; i += 1) {
      recordFailureFor('key-a', 'model-1');
    }
    expect(acquireAttemptFor('key-a', 'model-1').admitted).toBe(false);

    // Advance past cooldown -> half-open
    now += BREAKER_COOLDOWN_MS;
    const probe = acquireAttemptFor('key-a', 'model-1');
    expect(probe.admitted).toBe(true);
    expect(probe.isProbe).toBe(true);
    expect(probe.probeEpoch).toBeTypeOf('number');
    expect(peekBreakerState('key-a', 'model-1').probing).toBe(true);

    // Concurrent requests while probe is in flight MUST be fast-rejected (anti-stampede)
    const concurrent1 = acquireAttemptFor('key-a', 'model-1');
    const concurrent2 = acquireAttemptFor('key-a', 'model-1');
    expect(concurrent1.admitted).toBe(false);
    expect(concurrent1.verdict.kind).toBe('open');
    if (concurrent1.verdict.kind === 'open') {
      expect(concurrent1.verdict.probeInFlight).toBe(true);
    }
    expect(concurrent2.admitted).toBe(false);

    // Stale/wrong epoch cannot release the active probe
    const staleRelease = releaseProbe(probe.key, (probe.probeEpoch ?? 0) + 99, true);
    expect(staleRelease.released).toBe(false);
    expect(peekBreakerState('key-a', 'model-1').probing).toBe(true);

    // Successful probe closes breaker and admits subsequent traffic
    const closed = releaseProbe(probe.key, probe.probeEpoch!, true);
    expect(closed.released).toBe(true);
    expect(closed.state).toEqual({ failures: [] });
    expect(acquireAttemptFor('key-a', 'model-1')).toMatchObject({
      admitted: true,
      isProbe: false,
      verdict: { kind: 'closed' },
    });
  });

  it('reopens full cooldown on transient probe failure and releases cleanly without pollution on deterministic/abort', () => {
    let now = 20_000;
    _setBreakerClockForTest(() => now);

    for (let i = 0; i < BREAKER_THRESHOLD; i += 1) {
      recordFailureFor('key-b', 'model-2');
    }
    const openedAt = now;

    // Cooldown expires -> acquire probe #1
    now += BREAKER_COOLDOWN_MS;
    const probe1 = acquireAttemptFor('key-b', 'model-2');
    expect(probe1.admitted).toBe(true);
    expect(probe1.isProbe).toBe(true);

    // Deterministic error / abort releases ONLY the lock (no reopen, no leak!)
    const aborted = releaseProbe(probe1.key, probe1.probeEpoch!, 'abort');
    expect(aborted.released).toBe(true);
    expect(aborted.state.probing).toBeUndefined();
    expect(aborted.state.openedAt).toBe(openedAt);

    // Next caller can immediately acquire probe #2 with a new monotonic epoch
    const probe2 = acquireAttemptFor('key-b', 'model-2');
    expect(probe2.admitted).toBe(true);
    expect(probe2.isProbe).toBe(true);
    expect(probe2.probeEpoch).toBeGreaterThan(probe1.probeEpoch!);

    // Transient failure on probe #2 reopens full cooldown from current `now`
    now += 500;
    const reopened = releaseProbe(probe2.key, probe2.probeEpoch!, false);
    expect(reopened.released).toBe(true);
    expect(reopened.transition).toBe('reopened');
    expect(reopened.state).toEqual({ failures: [], openedAt: now });
    expect(acquireAttemptFor('key-b', 'model-2').admitted).toBe(false);
  });

  it('pure tryAcquireHalfOpenProbe & breakerVerdict preserve clock-rollback guard while honoring probing lock', () => {
    const opened = { failures: [], openedAt: 100_000 };
    // Clock rolled back before openedAt -> half-open allowed for first caller
    const acquired = tryAcquireHalfOpenProbe(opened, 50_000, 1);
    expect(acquired.admitted).toBe(true);
    expect(acquired.isProbe).toBe(true);
    expect(acquired.state.probing).toBe(true);
    // Second caller under rollback sees probeInFlight open lock
    const blocked = breakerVerdict(acquired.state, 50_000);
    expect(blocked.kind).toBe('open');
    if (blocked.kind === 'open') {
      expect(blocked.probeInFlight).toBe(true);
    }
  });

  it('classifyFailureKind cleanly separates deterministic, transient, and abort errors', () => {
    // Deterministic errors (do not retry blindly, do not pollute breaker)
    expect(
      classifyFailureKind(Object.assign(new Error('Bad Request'), { status: 400 })),
    ).toMatchObject({
      kind: 'deterministic',
      retryable: false,
      affectsBreaker: false,
    });
    expect(classifyFailureKind(new Error('HTTP 401: invalid_api_key provided'))).toMatchObject({
      kind: 'deterministic',
      retryable: false,
      affectsBreaker: false,
    });
    expect(classifyFailureKind(new Error('HTTP 403 Forbidden: permission_denied'))).toMatchObject({
      kind: 'deterministic',
      retryable: false,
      affectsBreaker: false,
    });
    expect(
      classifyFailureKind(new Error('schema validation mismatch on tool output')),
    ).toMatchObject({
      kind: 'deterministic',
      retryable: false,
      affectsBreaker: false,
    });

    // Transient errors (eligible for retry & circuit breaker accounting)
    expect(
      classifyFailureKind(Object.assign(new Error('Too Many Requests'), { status: 429 })),
    ).toMatchObject({
      kind: 'transient',
      retryable: true,
      affectsBreaker: true,
    });
    expect(classifyFailureKind(new Error('HTTP 503 Service Unavailable'))).toMatchObject({
      kind: 'transient',
      retryable: true,
      affectsBreaker: true,
    });
    expect(classifyFailureKind(new Error('Upstream request timed out (ETIMEDOUT)'))).toMatchObject({
      kind: 'transient',
      retryable: true,
      affectsBreaker: true,
    });
    expect(classifyFailureKind(new Error('TypeError: fetch failed (ECONNRESET)'))).toMatchObject({
      kind: 'transient',
      retryable: true,
      affectsBreaker: true,
    });
    // Bare millisecond/count numbers like "400 ms" or "403 ms" MUST NOT be misclassified as deterministic HTTP status!
    expect(classifyFailureKind(new Error('Upstream timeout after 400 ms'))).toMatchObject({
      kind: 'transient',
      retryable: true,
      affectsBreaker: true,
    });
    expect(
      classifyFailureKind(new Error('Request failed after 403 ms without response')),
    ).toMatchObject({
      kind: 'transient',
      retryable: true,
      affectsBreaker: true,
    });
    expect(classifyFailureKind(new Error('API error status code: 400'))).toMatchObject({
      kind: 'deterministic',
      retryable: false,
      affectsBreaker: false,
    });

    // Abort
    const abortErr = new DOMException('Aborted', 'AbortError');
    expect(classifyFailureKind(abortErr)).toMatchObject({
      kind: 'abort',
      retryable: false,
      affectsBreaker: false,
    });

    expect(breakerKey('k', 'm')).toBe('k::m');
  });

  it('modelGatewayIpc handleGenerateText enforces half-open single-probe anti-stampede and releases lock on deterministic 400 in try/finally', async () => {
    let now = 500_000;
    _setBreakerClockForTest(() => now);
    _setGatewayRetryPolicyForTest({ delaysMs: [] });
    mockGatewayConfig = {
      keys: [
        {
          id: 'key-gw',
          name: 'GW Test',
          protocol: 'openai-compatible',
          baseUrl: 'https://gw.example.com/v1',
          apiKey: 'sk-gw-test',
          models: [{ id: 'gpt-4o-mini', alias: 'GPT-4o Mini', capability: 'text', enabled: true }],
        },
      ],
    };

    // Trip breaker to OPEN, then expire cooldown -> half-open
    for (let i = 0; i < BREAKER_THRESHOLD; i += 1) {
      recordFailureFor('key-gw', 'gpt-4o-mini');
    }
    const openedAt = now;
    now += BREAKER_COOLDOWN_MS;

    let releaseFetch!: () => void;
    let fetchCalls = 0;
    const fetchMock = vi.fn(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseFetch = resolve;
        });
        // First probe returns deterministic HTTP 400 -> must NOT leak lock and must NOT reopen openedAt!
        return new Response(
          JSON.stringify({ error: { message: 'bad_request: invalid parameter' } }),
          {
            status: 400,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      // Second probe succeeds -> closes breaker
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          model: 'gpt-4o-mini',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'recovered' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const payload = {
      ref: { keyId: 'key-gw', modelId: 'gpt-4o-mini' },
      request: { model: 'gpt-4o-mini', messages: [{ role: 'user' as const, content: 'ping' }] },
    };

    // Launch probe #1 (holds single-probe lock while awaiting fetch)
    const p1 = handleGenerateText(payload);
    await new Promise((r) => setTimeout(r, 15));
    expect(peekBreakerState('key-gw', 'gpt-4o-mini').probing).toBe(true);

    // Concurrent caller MUST fast-fail with CircuitOpenError without issuing a 2nd upstream fetch!
    await expect(handleGenerateText(payload)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(fetchCalls).toBe(1);

    // Release probe #1 with deterministic 400 -> lock is released in finally, openedAt unchanged (not reopened!)
    releaseFetch();
    await expect(p1).rejects.toThrow();
    expect(peekBreakerState('key-gw', 'gpt-4o-mini').probing).toBeUndefined();
    expect(peekBreakerState('key-gw', 'gpt-4o-mini').openedAt).toBe(openedAt);

    // Subsequent probe #2 immediately acquires lock, succeeds, and closes breaker
    const res2 = await handleGenerateText(payload);
    expect(res2.text).toBe('recovered');
    expect(peekBreakerState('key-gw', 'gpt-4o-mini')).toEqual({ failures: [] });
  });
});
