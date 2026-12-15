import { describe, expect, it, vi } from 'vitest';
import {
  classifyModelRetryReasonCode,
  classifyModelTerminalErrorCode,
} from '@closure/shared-contracts';
import {
  DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY,
  DEFAULT_TRANSIENT_MAX_ATTEMPTS,
  DEFAULT_TRANSIENT_MAX_RETRIES,
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  NON_IDEMPOTENT_SINGLE_DISPATCH_POLICY,
  ProtocolHttpError,
  ProtocolTimeoutError,
  SilentStreamDropError,
  StreamInterruptedError,
  StreamReasoningExhaustedError,
  classifyGenerationFailure,
  isPolicyRetryableError,
  parseEmbeddedStreamErrorPayload,
  sleepWithAbort,
  withPolicyRetry,
  withPolicyStreamRetry,
  type NonIdempotentRetryPolicy,
} from '../src';
import { withRetry } from '../src/retry';

describe('Unified 7-step escalating transient retry policy', () => {
  it('exports exact single-source 7-step backoff schedule [0, 3s, 5s, 10s, 30s, 60s, 300s]', async () => {
    expect(DEFAULT_TRANSIENT_RETRY_DELAYS_MS).toEqual([
      0, 3_000, 5_000, 10_000, 30_000, 60_000, 300_000,
    ]);
    expect(DEFAULT_TRANSIENT_MAX_RETRIES).toBe(7);
    expect(DEFAULT_TRANSIENT_MAX_ATTEMPTS).toBe(8);

    const recordedDelays: number[] = [];
    const retryEvents: Array<{
      attempt: number;
      maxRetries: number;
      delayMs: number;
      reasonCode: string;
    }> = [];
    let attempts = 0;

    await expect(
      withPolicyRetry(
        async () => {
          attempts += 1;
          throw new ProtocolHttpError('upstream 503', 503);
        },
        {
          ...DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY,
          sleep: async (ms) => {
            recordedDelays.push(ms);
          },
          onRetry(info) {
            retryEvents.push({
              attempt: info.attempt,
              maxRetries: info.maxRetries,
              delayMs: info.delayMs,
              reasonCode: info.reasonCode,
            });
          },
        },
      ),
    ).rejects.toBeInstanceOf(ProtocolHttpError);

    expect(attempts).toBe(8);
    expect(recordedDelays).toEqual([0, 3_000, 5_000, 10_000, 30_000, 60_000, 300_000]);
    expect(retryEvents).toEqual([
      { attempt: 1, maxRetries: 7, delayMs: 0, reasonCode: 'http-5xx' },
      { attempt: 2, maxRetries: 7, delayMs: 3_000, reasonCode: 'http-5xx' },
      { attempt: 3, maxRetries: 7, delayMs: 5_000, reasonCode: 'http-5xx' },
      { attempt: 4, maxRetries: 7, delayMs: 10_000, reasonCode: 'http-5xx' },
      { attempt: 5, maxRetries: 7, delayMs: 30_000, reasonCode: 'http-5xx' },
      { attempt: 6, maxRetries: 7, delayMs: 60_000, reasonCode: 'http-5xx' },
      { attempt: 7, maxRetries: 7, delayMs: 300_000, reasonCode: 'http-5xx' },
    ]);
  });

  it('withRetry defaults to exact 7-step schedule when caller does not override', async () => {
    const delays: number[] = [];
    let calls = 0;
    const res = await withRetry(
      async () => {
        calls += 1;
        if (calls <= 4) throw new ProtocolHttpError('Cloudflare 524', 524);
        return 'ok';
      },
      {
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );
    expect(res).toBe('ok');
    expect(calls).toBe(5);
    expect(delays).toEqual([0, 3_000, 5_000, 10_000]);
  });

  it('strictly enforces non-idempotent maxAttempts = 1 (compile-time & runtime defense)', async () => {
    // @ts-expect-error non-idempotent policy must lock maxAttempts to 1
    const _bad: NonIdempotentRetryPolicy = { idempotent: false, maxAttempts: 7 };
    void _bad;

    let attempts = 0;
    const unsafeCast = {
      idempotent: false,
      maxAttempts: 8,
      delaysMs: DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
      sleep: async () => {},
    } as unknown as NonIdempotentRetryPolicy;

    await expect(
      withPolicyRetry(async () => {
        attempts += 1;
        throw new ProtocolHttpError('transient 503', 503);
      }, unsafeCast),
    ).rejects.toBeInstanceOf(ProtocolHttpError);
    expect(attempts).toBe(1);

    attempts = 0;
    await expect(
      withPolicyRetry(async () => {
        attempts += 1;
        throw new ProtocolHttpError('transient 429', 429);
      }, NON_IDEMPOTENT_SINGLE_DISPATCH_POLICY),
    ).rejects.toBeInstanceOf(ProtocolHttpError);
    expect(attempts).toBe(1);
  });

  it('strictly enforces 0-chunk / 0-tool invariant on both unary and stream retries', async () => {
    let unaryAttempts = 0;
    await expect(
      withPolicyRetry(
        async (ctx) => {
          unaryAttempts += 1;
          ctx.markChunkEmitted();
          throw new ProtocolHttpError('mid-turn 502', 502);
        },
        { ...DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY, sleep: async () => {} },
      ),
    ).rejects.toThrow('mid-turn 502');
    expect(unaryAttempts).toBe(1);

    let streamAttempts = 0;
    const chunks: string[] = [];
    const stream = withPolicyStreamRetry(
      () =>
        (async function* () {
          streamAttempts += 1;
          yield 'visible-chunk';
          throw new ProtocolHttpError('mid-stream 503', 503);
        })(),
      { ...DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY, sleep: async () => {} },
    );
    await expect(async () => {
      for await (const c of stream) chunks.push(c);
    }).rejects.toThrow('mid-stream 503');
    expect(chunks).toEqual(['visible-chunk']);
    expect(streamAttempts).toBe(1);
  });

  it('classifies all transient network/HTTP/stream/CLI errors as retryable and maps stable reasonCodes', () => {
    const retryableCases: Array<[unknown, string]> = [
      [new TypeError('fetch failed'), 'network-error'],
      [Object.assign(new Error('reset'), { code: 'ECONNRESET' }), 'network-error'],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), 'network-error'],
      [Object.assign(new Error('aborted'), { code: 'ECONNABORTED' }), 'network-error'],
      [Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), 'network-timeout'],
      [Object.assign(new Error('pipe'), { code: 'EPIPE' }), 'network-error'],
      [Object.assign(new Error('dns'), { code: 'EAI_AGAIN' }), 'network-error'],
      [Object.assign(new Error('dns'), { code: 'ENOTFOUND' }), 'network-error'],
      [Object.assign(new Error('socket'), { code: 'UND_ERR_SOCKET' }), 'network-error'],
      [
        Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
        'network-timeout',
      ],
      [
        Object.assign(new Error('headers timeout'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
        'network-timeout',
      ],
      [
        Object.assign(new Error('body timeout'), { code: 'UND_ERR_BODY_TIMEOUT' }),
        'network-timeout',
      ],
      [new Error('socket hang up'), 'network-error'],
      [new Error('premature close'), 'network-error'],
      [
        Object.assign(new Error('connect timeout'), { name: 'ConnectTimeoutError' }),
        'network-timeout',
      ],
      [new ProtocolTimeoutError('first token timeout'), 'network-timeout'],
      [new ProtocolHttpError('408 timeout', 408), 'http-408'],
      [new ProtocolHttpError('429 rate limit', 429), 'http-429'],
      [new ProtocolHttpError('500 internal', 500), 'http-5xx'],
      [new ProtocolHttpError('502 bad gateway', 502), 'http-5xx'],
      [new ProtocolHttpError('503 unavailable', 503), 'http-5xx'],
      [new ProtocolHttpError('504 gateway timeout', 504), 'http-5xx'],
      [new ProtocolHttpError('520 cloudflare', 520), 'http-5xx'],
      [new ProtocolHttpError('521 cloudflare', 521), 'http-5xx'],
      [new ProtocolHttpError('522 cloudflare', 522), 'http-5xx'],
      [new ProtocolHttpError('523 cloudflare', 523), 'http-5xx'],
      [new ProtocolHttpError('524 cloudflare', 524), 'http-5xx'],
      [new SilentStreamDropError(), 'silent-stream-drop'],
      [
        Object.assign(new Error('pi one-shot: cli-acp-empty-degenerated-turn'), {
          code: 'cli-acp-empty-degenerated-turn',
          retryable: true,
        }),
        'acp-empty-turn',
      ],
      [
        Object.assign(new Error('cli-acp-network-issue'), {
          code: 'cli-acp-network-issue',
          retryable: true,
        }),
        'acp-network',
      ],
      [
        Object.assign(new Error('cli-acp-server-overloaded'), {
          code: 'cli-acp-server-overloaded',
          retryable: true,
        }),
        'acp-overloaded',
      ],
      [
        Object.assign(new Error('cli-acp-agent-execution-terminated'), {
          code: 'cli-acp-agent-execution-terminated',
          retryable: true,
        }),
        'acp-terminated',
      ],
      [
        Object.assign(new Error('cli-acp-location-unsupported'), {
          code: 'cli-acp-location-unsupported',
        }),
        'acp-network',
      ],
      [
        new ProtocolHttpError(
          'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
          400,
        ),
        'acp-network',
      ],
    ];

    for (const [err, expectedReason] of retryableCases) {
      expect(isPolicyRetryableError(err), `expected retryable for ${String(err)}`).toBe(true);
      expect(classifyModelRetryReasonCode(err)).toBe(expectedReason);
    }
  });

  it('NEVER retries auth/client/quota/account/abort/reasoning-exhausted errors and throws on attempt 1', async () => {
    const nonRetryableCases: Array<[unknown, string]> = [
      [new ProtocolHttpError('bad request', 400), 'client-error'],
      [new ProtocolHttpError('unauthorized', 401), 'auth-error'],
      [new ProtocolHttpError('forbidden', 403), 'auth-error'],
      [new ProtocolHttpError('not found', 404), 'client-error'],
      [new ProtocolHttpError('unprocessable', 422), 'client-error'],
      [
        Object.assign(new Error('cli-acp-credits-exhausted'), {
          code: 'cli-acp-credits-exhausted',
          retryable: false,
        }),
        'credits-exhausted',
      ],
      [
        Object.assign(new Error('cli-acp-quota-reached'), {
          code: 'cli-acp-quota-reached',
          retryable: false,
        }),
        'quota-exhausted',
      ],
      [
        Object.assign(new Error('cli-acp-account-disabled'), {
          code: 'cli-acp-account-disabled',
          retryable: false,
        }),
        'account-disabled',
      ],
      [
        Object.assign(new Error('cli-acp-verification-required'), {
          code: 'cli-acp-verification-required',
          retryable: false,
        }),
        'verification-required',
      ],
      [new DOMException('cancelled', 'AbortError'), 'aborted'],
      [
        new StreamReasoningExhaustedError('max_tokens exhausted on reasoning'),
        'reasoning-exhausted-max-tokens',
      ],
      [
        new StreamInterruptedError({
          message: 'mid stream drop',
          accumulatedText: 'partial',
          status: 502,
        }),
        'http-5xx',
      ],
    ];

    for (const [err, expectedCode] of nonRetryableCases) {
      expect(isPolicyRetryableError(err), `expected non-retryable for ${String(err)}`).toBe(false);
      expect(classifyModelTerminalErrorCode(err)).toBe(expectedCode);

      let calls = 0;
      await expect(
        withPolicyRetry(
          async () => {
            calls += 1;
            throw err;
          },
          { ...DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY, sleep: async () => {} },
        ),
      ).rejects.toBe(err);
      expect(calls).toBe(1);
    }
  });

  it('sleepWithAbort immediately rejects on abort, unrefs timer, and removes abort listener', async () => {
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const start = Date.now();
    const pending = sleepWithAbort(60_000, ac.signal);

    await new Promise((r) => setTimeout(r, 15));
    ac.abort(new DOMException('user abort', 'AbortError'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));

    // Pre-aborted signal rejects immediately
    await expect(sleepWithAbort(0, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('exempts HTTP 400 FAILED_PRECONDITION User location is not supported in embedded stream errors while keeping ordinary 400 non-retryable', () => {
    const locationEmbedded = parseEmbeddedStreamErrorPayload({
      error: {
        code: 400,
        status: 'FAILED_PRECONDITION',
        message: 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
      },
    });
    expect(locationEmbedded).not.toBeNull();
    expect(locationEmbedded?.status).toBe(400);
    expect(locationEmbedded?.retryable).toBe(true);

    const cliLocationEmbedded = parseEmbeddedStreamErrorPayload({
      error: {
        code: 'cli-acp-location-unsupported',
        status: 400,
        message: 'User location is not supported for the API use.',
      },
    });
    expect(cliLocationEmbedded?.retryable).toBe(true);

    const ordinary400 = parseEmbeddedStreamErrorPayload({
      error: {
        code: 400,
        message: 'Invalid argument: temperature out of range',
      },
    });
    expect(ordinary400?.status).toBe(400);
    expect(ordinary400?.retryable).toBe(false);
  });

  it('classifies HTTP 400 FAILED_PRECONDITION location-unsupported (and bodyExcerpt/CLI variants) as fallback-eligible while keeping ordinary 400 ineligible', () => {
    const http400Location = new ProtocolHttpError(
      'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
      400,
    );
    expect(classifyGenerationFailure(http400Location)).toEqual({
      eligible: true,
      kind: 'network',
      reason: 'location-unsupported',
    });

    const http400BodyOnly = new ProtocolHttpError(
      'Provider request failed with 400',
      400,
      '{"error":{"code":400,"status":"FAILED_PRECONDITION","message":"User location is not supported for the API use."}}',
    );
    expect(classifyGenerationFailure(http400BodyOnly)).toEqual({
      eligible: true,
      kind: 'network',
      reason: 'location-unsupported',
    });
    expect(isPolicyRetryableError(http400BodyOnly)).toBe(true);

    const cliLocation = Object.assign(new Error('region precondition failed'), {
      code: 'cli-acp-location-unsupported',
    });
    expect(classifyGenerationFailure(cliLocation)).toEqual({
      eligible: true,
      kind: 'network',
      reason: 'location-unsupported',
    });

    const rawLocation = new Error('User location is not supported for the API use.');
    expect(classifyGenerationFailure(rawLocation)).toEqual({
      eligible: true,
      kind: 'network',
      reason: 'location-unsupported',
    });

    const ordinary400 = new ProtocolHttpError('Invalid argument: temperature out of range', 400);
    expect(classifyGenerationFailure(ordinary400)).toMatchObject({
      eligible: false,
      kind: 'other',
    });
  });

  it('retries stream-idle-timeout with reasonCode stream-idle-timeout when retryable, forbids retry when retryable=false, and treats cli-acp-not-found as retryable + fallback-eligible', async () => {
    const retryableIdle = Object.assign(
      new Error('cli-acp-stream-idle-timeout:post-text:120000ms'),
      {
        name: 'AntigravityAcpStreamIdleTimeoutError',
        code: 'cli-acp-stream-idle-timeout',
        retryable: true,
      },
    );
    const nonRetryableIdle = Object.assign(
      new Error('cli-acp-stream-idle-timeout:post-text:120000ms'),
      {
        name: 'AntigravityAcpStreamIdleTimeoutError',
        code: 'cli-acp-stream-idle-timeout',
        retryable: false,
      },
    );
    expect(isPolicyRetryableError(retryableIdle)).toBe(true);
    expect(isPolicyRetryableError(nonRetryableIdle)).toBe(false);
    expect(classifyModelRetryReasonCode(retryableIdle)).toBe('stream-idle-timeout');
    expect(classifyModelTerminalErrorCode(nonRetryableIdle)).toBe('stream-idle-timeout');

    const reasons: string[] = [];
    let attempts = 0;
    const recovered = await withPolicyRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) throw retryableIdle;
        return 'ok';
      },
      {
        ...DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY,
        sleep: async () => {},
        onRetry(info) {
          reasons.push(info.reasonCode);
        },
      },
    );
    expect(recovered).toBe('ok');
    expect(attempts).toBe(2);
    expect(reasons).toEqual(['stream-idle-timeout']);

    let postToolAttempts = 0;
    await expect(
      withPolicyRetry(
        async () => {
          postToolAttempts += 1;
          throw nonRetryableIdle;
        },
        { ...DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY, sleep: async () => {} },
      ),
    ).rejects.toBe(nonRetryableIdle);
    expect(postToolAttempts).toBe(1);

    const notFoundErr = Object.assign(new Error('cli-acp-not-found'), {
      code: 'cli-acp-not-found',
      retryable: true,
    });
    expect(isPolicyRetryableError(notFoundErr)).toBe(true);
    expect(classifyGenerationFailure(notFoundErr)).toMatchObject({
      eligible: true,
      kind: 'server',
    });
  });
});
