/**
 * SearchBoost bounded transport tests (10-11 pools child).
 *
 * Locks the physical-request bounds: HTTP-call budget (entry + redirect hops),
 * concurrency semaphore (3), per-HTTP deadline covering headers AND body,
 * run-signal cancellation, credential cross-origin redirect rejection, the
 * 2 MiB body cap, and unattempted-engine tracking. The inner fetch is a mock
 * that mimics netFetch's guard-follow contract — zero real network, and every
 * guard target is either allowlisted or a literal IP so no DNS happens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }));

import {
  createSearchBoostRunBounds,
  SEARCH_BOOST_BODY_MAX_BYTES,
  SEARCH_BOOST_HTTP_BUDGET,
  SEARCH_BOOST_MAX_CONCURRENCY,
  searchBoostHttp,
  SearchBoostTransportError,
  type SearchBoostInnerFetch,
} from '@closure/media-research/research/searchBoostTransport';
import { EngineGate } from '@closure/shell-core/research/netGuard';
import { ResearchNetworkError } from '@closure/media-research/research/netFetch';

// ── Mock inner fetch (mimics netFetch: invokes the guard, honors the signal) ──

type MockHandler = (
  url: string,
  init: RequestInit | undefined,
  opts: { guard?: (u: string) => Promise<void> },
) => Promise<Response>;

function makeInnerFetch(handler: MockHandler): SearchBoostInnerFetch {
  return (url, init = {}, opts = {}) => handler(url, init, opts);
}

function textResponse(text: string, init: ResponseInit = {}): Response {
  return new Response(text, init);
}

function bounds(overrides: Partial<Parameters<typeof createSearchBoostRunBounds>[0]> = {}) {
  return createSearchBoostRunBounds({
    gate: new EngineGate(0),
    allowlist: ['engine.example.com', 'hop.example.com'],
    httpBudget: SEARCH_BOOST_HTTP_BUDGET,
    groupDeadlineMs: 60_000,
    ...overrides,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('HTTP-call budget (24, counting redirect hops)', () => {
  it('entry calls consume one unit each; exhaustion refuses with a typed budget error', async () => {
    const b = bounds({ httpBudget: 3 });
    const inner = makeInnerFetch(async (url, _init, opts) => {
      await opts.guard?.(url);
      return textResponse('ok');
    });
    for (let i = 0; i < 3; i++) {
      const res = await searchBoostHttp(b, 'https://engine.example.com/' + i, {}, {}, inner);
      expect(await res.text()).toBe('ok');
    }
    expect(b.httpBudget).toBe(0);
    await expect(
      searchBoostHttp(b, 'https://engine.example.com/4', {}, {}, inner),
    ).rejects.toMatchObject({
      name: 'SearchBoostTransportError',
      failure: 'budget',
    });
  });

  it('redirect legs count too — the guard refuses the hop when the budget is out', async () => {
    const inner = makeInnerFetch(async (url, _init, opts) => {
      // netFetch semantics: guard the entry, then guard the redirect hop
      await opts.guard?.(url);
      if (url.endsWith('/start')) {
        await opts.guard?.('https://engine.example.com/redirected'); // second physical call
        return textResponse('landed');
      }
      return textResponse('unreachable');
    });

    // Budget 1: the entry consumes the last unit; the redirect hop is REFUSED
    // (the guard throws a typed budget error before fetching it).
    const tight = bounds({ httpBudget: 1 });
    await expect(
      searchBoostHttp(tight, 'https://engine.example.com/start', {}, {}, inner),
    ).rejects.toMatchObject({
      failure: 'budget',
    });

    // Budget 2: entry + one redirect leg both fit; the run lands, budget hits 0.
    const fits = bounds({ httpBudget: 2 });
    const res = await searchBoostHttp(fits, 'https://engine.example.com/start', {}, {}, inner);
    expect(await res.text()).toBe('landed');
    expect(fits.httpBudget).toBe(0);
    await expect(
      searchBoostHttp(fits, 'https://engine.example.com/next', {}, {}, inner),
    ).rejects.toMatchObject({
      failure: 'budget',
    });
  });

  it('budget check + decrement are atomic — concurrent last-unit calls cannot both pass', async () => {
    const b = bounds({ httpBudget: 1 });
    const inner = makeInnerFetch(async (url, _init, opts) => {
      await new Promise((r) => setTimeout(r, 10));
      await opts.guard?.(url);
      return textResponse('ok');
    });
    const results = [
      searchBoostHttp(b, 'https://engine.example.com/a', {}, {}, inner),
      searchBoostHttp(b, 'https://engine.example.com/b', {}, {}, inner),
    ];
    // Attach the handler BEFORE advancing timers — a rejected promise left
    // unhandled across timer turns trips vitest's unhandled-rejection guard.
    const settledPromise = Promise.allSettled(results);
    await vi.advanceTimersByTimeAsync(50);
    const settled = await settledPromise;
    const fulfilled = settled.filter((r) => r.status === 'fulfilled').length;
    const rejected = settled.filter((r) => r.status === 'rejected').length;
    expect(fulfilled).toBe(1);
    expect(rejected).toBe(1);
    expect(b.httpBudget).toBeLessThanOrEqual(0);
  });
});

describe('physical concurrency semaphore (3)', () => {
  it('never exceeds SEARCH_BOOST_MAX_CONCURRENCY in-flight calls', async () => {
    const b = bounds({ httpBudget: 24 });
    let inFlight = 0;
    let peak = 0;
    const inner = makeInnerFetch(async (url, _init, opts) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      await opts.guard?.(url);
      inFlight -= 1;
      return textResponse('ok');
    });
    const hosts = ['engine.example.com'];
    const calls = Array.from({ length: 8 }, (_, i) =>
      searchBoostHttp(b, `https://${hosts[0]}/c${i}`, {}, {}, inner),
    );
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(calls);
    expect(peak).toBe(SEARCH_BOOST_MAX_CONCURRENCY);
  });
});

describe('per-HTTP deadline (15s, covering headers AND body)', () => {
  it('headers-phase stall → typed ResearchNetworkError timeout at the deadline', async () => {
    const b = bounds();
    const inner = makeInnerFetch(() => new Promise<Response>(() => undefined)); // never resolves
    const pending = searchBoostHttp(b, 'https://engine.example.com/slow', {}, {}, inner);
    const expectation = expect(pending).rejects.toMatchObject({ reason: 'timeout' });
    await vi.advanceTimersByTimeAsync(15_100);
    await expectation;
  });

  it('body-phase stall is also cut at the same deadline (one timer governs both, eager read)', async () => {
    const b = bounds();
    // Headers return instantly; the body stream never yields data.
    const stalled = new Response(
      new ReadableStream({
        start() {
          /* never enqueue, never close */
        },
      }),
    );
    const inner = makeInnerFetch(async (url, _init, opts) => {
      await opts.guard?.(url);
      return stalled;
    });
    const pending = searchBoostHttp(b, 'https://engine.example.com/body-stall', {}, {}, inner);
    const expectation = expect(pending).rejects.toMatchObject({ reason: 'timeout' });
    await vi.advanceTimersByTimeAsync(15_100);
    await expectation;
  });

  it('group deadline exhaustion refuses before dispatch (unattempted, not engine failure)', async () => {
    const b = bounds({ groupDeadlineMs: 50 });
    const inner = makeInnerFetch(async () => textResponse('x'));
    await vi.advanceTimersByTimeAsync(60);
    await expect(
      searchBoostHttp(b, 'https://engine.example.com/x', {}, {}, inner),
    ).rejects.toMatchObject({
      failure: 'deadline',
    });
  });
});

describe('cancellation', () => {
  it('pre-aborted run signal → typed abort refusal before any network', async () => {
    const controller = new AbortController();
    controller.abort();
    const b = bounds({ signal: controller.signal });
    const inner = vi.fn();
    await expect(
      searchBoostHttp(b, 'https://engine.example.com/x', {}, {}, inner as never),
    ).rejects.toMatchObject({
      failure: 'abort',
    });
    expect(inner).not.toHaveBeenCalled();
  });

  it('run signal aborting mid-flight kills the request (linked controller)', async () => {
    const controller = new AbortController();
    const b = bounds({ signal: controller.signal });
    const inner = makeInnerFetch(() => new Promise<Response>(() => undefined));
    const pending = searchBoostHttp(b, 'https://engine.example.com/x', {}, {}, inner);
    const expectation = expect(pending).rejects.toMatchObject({ failure: 'abort' });
    setTimeout(() => controller.abort(), 10);
    await vi.advanceTimersByTimeAsync(50);
    await expectation;
  });

  it('CR fix (AC3 queue cancellation): abort while waiting on the semaphore stops the queued call', async () => {
    const controller = new AbortController();
    const b = bounds({ signal: controller.signal, httpBudget: 24 });
    let inFlight = 0;
    const inner = makeInnerFetch(async (url, _init, opts) => {
      inFlight += 1;
      await new Promise((r) => setTimeout(r, 40));
      await opts.guard?.(url);
      inFlight -= 1;
      return textResponse('ok');
    });
    // Fill all 3 concurrency slots with slow calls; a 4th call queues.
    const slow = Array.from({ length: 3 }, (_, i) =>
      searchBoostHttp(b, `https://engine.example.com/s${i}`, {}, {}, inner),
    );
    const queued = searchBoostHttp(b, 'https://engine.example.com/queued', {}, {}, inner);
    // Attach the handlers BEFORE advancing timers — rejections left unhandled
    // across timer turns trip vitest's unhandled-rejection guard.
    const settledPromise = Promise.allSettled([...slow, queued]);
    await vi.advanceTimersByTimeAsync(5);
    controller.abort(); // the run dies while the 4th call is still queued
    await vi.advanceTimersByTimeAsync(100);
    const settled = await settledPromise;
    const queuedResult = settled[3];
    expect(queuedResult.status).toBe('rejected');
    expect((queuedResult as PromiseRejectedResult).reason).toMatchObject({ failure: 'abort' });
    // The queued call never dispatched (the slow ones were already in flight
    // when the abort landed — their own abort paths cut them at the deadline).
  });
});

describe('guard policy (SSRF + credential redirects)', () => {
  it('every hop is guarded: a disallowed scheme hop is refused (fail-closed, protocol-only guard)', async () => {
    const b = bounds({ allowlist: [] });
    const inner = makeInnerFetch(async (url, _init, opts) => {
      await opts.guard?.(url); // will throw for non-http/https scheme
      return textResponse('unreachable');
    });
    await expect(searchBoostHttp(b, 'file:///etc/passwd', {}, {}, inner)).rejects.toBeInstanceOf(
      ResearchNetworkError,
    );
  });

  it('credential-bearing requests NEVER follow a cross-origin redirect', async () => {
    const b = bounds();
    const inner = makeInnerFetch(async (url, _init, opts) => {
      await opts.guard?.(url);
      if (url.endsWith('/start')) {
        // redirect to a different origin — must be refused before fetching it
        await expect(opts.guard?.('https://hop.example.com/evil')).rejects.toMatchObject({
          failure: 'abort',
          message: expect.stringContaining('跨源'),
        });
        throw new Error('redirect-rejected');
      }
      return textResponse('ok');
    });
    await expect(
      searchBoostHttp(
        b,
        'https://engine.example.com/start',
        { headers: { authorization: 'Bearer secret' } },
        {},
        inner,
      ),
    ).rejects.toThrow();
  });

  it('same-origin redirects with credentials are fine (session rotation pattern)', async () => {
    const b = bounds();
    const inner = makeInnerFetch(async (url, _init, opts) => {
      await opts.guard?.(url);
      if (url.endsWith('/start')) {
        await opts.guard?.('https://engine.example.com/rotated'); // same origin
        return textResponse('landed');
      }
      return textResponse('unreachable');
    });
    const res = await searchBoostHttp(
      b,
      'https://engine.example.com/start',
      { headers: { authorization: 'Bearer secret' } },
      {},
      inner,
    );
    expect(res.finalUrl).toBe('https://engine.example.com/rotated');
  });

  it('root follow-up #4: a SECRET-BEARING BODY (carriesSecretBody, no auth headers) gets the same cross-origin refusal', async () => {
    const b = bounds();
    let secondOriginFetched = false;
    const inner = makeInnerFetch(async (url, _init, opts) => {
      await opts.guard?.(url);
      if (url.endsWith('/start')) {
        // 307 preserves method AND body — the api_key-bearing POST must not
        // be re-sent to the second origin. The hop guard's rejection
        // PROPAGATES (netFetch semantics; NB: against the REAL netFetch a
        // guard-thrown transport error is re-wrapped as a network-class
        // ResearchNetworkError — the refusal + no-hop-dispatch property is
        // identical, only the failure code differs under this mock).
        await opts.guard?.('https://hop.example.com/steal');
        secondOriginFetched = true; // unreachable: the guard threw first
        return textResponse('unreachable');
      }
      return textResponse('ok');
    });
    await expect(
      searchBoostHttp(
        b,
        'https://engine.example.com/start',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"api_key":"tvly-fake"}',
          carriesSecretBody: true,
        },
        {},
        inner,
      ),
    ).rejects.toMatchObject({ failure: 'abort', message: expect.stringContaining('跨源') });
    expect(secondOriginFetched).toBe(false);
  });

  it('root follow-up #4: same-origin redirect of a secret-body POST is allowed and lands', async () => {
    const b = bounds();
    const inner = makeInnerFetch(async (url, _init, opts) => {
      await opts.guard?.(url);
      if (url.endsWith('/start')) {
        await opts.guard?.('https://engine.example.com/v2/search'); // same origin
        return textResponse('landed');
      }
      return textResponse('unreachable');
    });
    const res = await searchBoostHttp(
      b,
      'https://engine.example.com/start',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"api_key":"tvly-fake"}',
        carriesSecretBody: true,
      },
      {},
      inner,
    );
    expect(res.finalUrl).toBe('https://engine.example.com/v2/search');
    expect(await res.text()).toBe('landed');
  });
});

describe('body cap (2 MiB host cap)', () => {
  it('an over-declared Content-Length fails before a byte is buffered', async () => {
    const b = bounds();
    const inner = makeInnerFetch(async (url, _init, opts) => {
      await opts.guard?.(url);
      return new Response('', {
        status: 200,
        headers: { 'content-length': String(SEARCH_BOOST_BODY_MAX_BYTES + 1) },
      });
    });
    await expect(
      searchBoostHttp(b, 'https://engine.example.com/big', {}, {}, inner),
    ).rejects.toMatchObject({
      reason: 'body-too-large',
    });
  });
});

describe('unattempted-engine tracking', () => {
  it('dispatched engines are recorded on the run bounds', async () => {
    const b = bounds();
    const inner = makeInnerFetch(async (url, _init, opts) => {
      await opts.guard?.(url);
      return textResponse('ok');
    });
    await searchBoostHttp(b, 'https://engine.example.com/x', {}, { engineId: 'bing' }, inner);
    expect(b.dispatchedEngines.has('bing')).toBe(true);
    expect(b.dispatchedEngines.has('ddg')).toBe(false);
  });
});
