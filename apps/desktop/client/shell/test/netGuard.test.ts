/**
 * Research net protocol guard + throttle tests (Story 3.6 WP2, R3 / design D7).
 *
 * 2026-11-29: `assertPublicHttpUrl` enforces strict http/https protocol
 * whitelist without private-IP/loopback/DNS SSRF blocking, while preserving
 * `urlOrigin`, `allowlistMatchesOrigin`, `LruTtlCache`, and `EngineGate`.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  EngineGate,
  LruTtlCache,
  SEARCH_RESULT_CACHE_CAPACITY,
  SEARCH_RESULT_TTL_MS,
  SsrfBlockedError,
  allowlistMatchesOrigin,
  assertPublicHttpUrl,
  createSearchResultCache,
  urlOrigin,
} from '@closure/shell-core/research/netGuard';

function expectBlocked(promise: Promise<void>, reason: string): Promise<void> {
  return promise.then(
    () => {
      throw new Error('expected assertPublicHttpUrl to throw');
    },
    (err: unknown) => {
      expect(err).toBeInstanceOf(SsrfBlockedError);
      expect((err as SsrfBlockedError).blockReason).toBe(reason);
    },
  );
}

// ── assertPublicHttpUrl (protocol-only guard) ──

describe('assertPublicHttpUrl', () => {
  it('rejects file://, javascript:, ftp://, data:, and any non-http(s) scheme', async () => {
    await expectBlocked(assertPublicHttpUrl('file:///C:/Users/secret.yaml'), 'scheme');
    await expectBlocked(assertPublicHttpUrl('ftp://example.com/pub'), 'scheme');
    await expectBlocked(assertPublicHttpUrl('data:text/html,hello'), 'scheme');
    await expectBlocked(assertPublicHttpUrl('javascript:alert(1)'), 'scheme');
  });

  it('rejects an unparseable URL', async () => {
    await expectBlocked(assertPublicHttpUrl('not a url at all'), 'invalid-url');
  });

  it('honors AbortSignal before validating', async () => {
    const controller = new AbortController();
    controller.abort(new Error('aborted'));
    await expect(
      assertPublicHttpUrl('https://example.com/', [], undefined, controller.signal),
    ).rejects.toThrow('aborted');
  });

  it('allows public, loopback, LAN, Fake-IP, and local-suffix http/https URLs without DNS lookups', async () => {
    const unusedLookup = vi.fn(async () => ['127.0.0.1']);
    for (const url of [
      'https://zh.moegirl.org.cn/rest.php',
      'http://8.8.8.8/',
      'http://127.0.0.1:8888/search',
      'http://localhost:3000/api',
      'http://10.0.0.5:8080/path',
      'http://192.168.1.1/',
      'http://198.18.0.15/fakeip',
      'https://[::1]/',
      'https://[fc00::40]/',
      'https://my-service.local/search',
    ]) {
      await expect(assertPublicHttpUrl(url, [], unusedLookup)).resolves.toBeUndefined();
    }
    expect(unusedLookup).not.toHaveBeenCalled();
  });

  it('urlOrigin and allowlistMatchesOrigin helpers preserve P9 origin semantics', () => {
    expect(urlOrigin(new URL('http://[::1]:8888/'))).toBe('[::1]:8888');
    expect(urlOrigin(new URL('http://[::1]/'))).toBe('::1');
    expect(urlOrigin(new URL('https://searx.example.com/search'))).toBe('searx.example.com');
    expect(urlOrigin(new URL('http://my.host:5001'))).toBe('my.host:5001');
    expect(allowlistMatchesOrigin('127.0.0.1:8888', new URL('http://127.0.0.1:8888/search'))).toBe(
      true,
    );
    expect(allowlistMatchesOrigin('127.0.0.1:8888', new URL('http://127.0.0.1:9999/admin'))).toBe(
      false,
    );
    expect(allowlistMatchesOrigin('127.0.0.1', new URL('http://127.0.0.1:7000/'))).toBe(true);
  });
});

// ── LruTtlCache (search result cache) ──

describe('LruTtlCache / createSearchResultCache', () => {
  it('defaults carry the design values (TTL 10min, LRU cap 50)', () => {
    expect(SEARCH_RESULT_TTL_MS).toBe(10 * 60 * 1000);
    expect(SEARCH_RESULT_CACHE_CAPACITY).toBe(50);
    const cache = createSearchResultCache<string>();
    cache.set('q', 'hits');
    expect(cache.get('q')).toBe('hits');
  });

  it('TTL: hit before expiry, miss after (lazy eviction)', () => {
    let t = 1_000_000;
    const cache = new LruTtlCache<string>(60_000, 10, () => t);
    cache.set('q1', 'a');
    t += 59_999;
    expect(cache.get('q1')).toBe('a'); // just inside the window
    t += 1;
    expect(cache.get('q1')).toBeUndefined(); // expired
    expect(cache.size).toBe(0); // lazily dropped
  });

  it('LRU: reading a key refreshes its recency, so the OLDEST READ key is evicted', () => {
    let t = 0;
    const cache = new LruTtlCache<string>(60_000, 3, () => t);
    cache.set('a', '1');
    t++;
    cache.set('b', '2');
    t++;
    cache.set('c', '3');
    t++;
    expect(cache.get('a')).toBe('1'); // refresh a → order now b, c, a
    t++;
    cache.set('d', '4'); // over capacity → evicts b (least recently used)
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('1');
    expect(cache.get('c')).toBe('3');
    expect(cache.get('d')).toBe('4');
  });

  it('re-setting an existing key refreshes BOTH its value and recency', () => {
    let t = 0;
    const cache = new LruTtlCache<string>(60_000, 2, () => t);
    cache.set('a', '1');
    t++;
    cache.set('b', '2');
    t++;
    cache.set('a', '1b'); // a refreshed → order b, a
    cache.set('c', '3'); // evicts b
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('1b');
    expect(cache.get('c')).toBe('3');
  });
});

// ── EngineGate ──

describe('EngineGate', () => {
  it('first call to an engine host needs no wait', () => {
    const t = 1_000;
    const gate = new EngineGate(500, () => t);
    expect(gate.waitMs('cn.bing.com')).toBe(0);
  });

  it('after a call, the same host must wait out the interval (500ms default honored)', () => {
    let t = 1_000;
    const gate = new EngineGate(500, () => t);
    gate.mark('cn.bing.com');
    t = 1_200;
    expect(gate.waitMs('cn.bing.com')).toBe(300);
    t = 1_500;
    expect(gate.waitMs('cn.bing.com')).toBe(0);
    t = 9_999;
    expect(gate.waitMs('cn.bing.com')).toBe(0); // never negative
  });

  it('different engine hosts are gated INDEPENDENTLY', () => {
    const t = 1_000;
    const gate = new EngineGate(500, () => t);
    gate.mark('cn.bing.com');
    expect(gate.waitMs('www.baidu.com')).toBe(0); // untouched host
    gate.mark('www.baidu.com');
    expect(gate.waitMs('cn.bing.com')).toBe(500);
  });

  it('acquire marks the engine and waits only when needed', async () => {
    let t = 1_000;
    const gate = new EngineGate(20, () => t);
    await gate.acquire('cn.bing.com'); // fresh host → no sleep, marks it
    expect(gate.waitMs('cn.bing.com')).toBe(20);
    const start = Date.now();
    const ticker = setInterval(() => {
      t += 5;
    }, 5);
    await gate.acquire('cn.bing.com'); // waits out the remainder, re-marks
    clearInterval(ticker);
    expect(Date.now() - start).toBeGreaterThanOrEqual(15); // loose bound, anti-flake
    expect(gate.waitMs('cn.bing.com')).toBeLessThanOrEqual(20); // re-marked by acquire
  });

  it('P8: two waiters waking from the same instant stay MUTUALLY SPACED (re-check loop)', async () => {
    let t = 1_000;
    const gate = new EngineGate(50, () => t);
    gate.mark('engine.example.com'); // both incoming waiters owe the interval
    const marks: number[] = [];
    const observe = (p: Promise<void>) => p.then(() => marks.push(t));
    const ticker = setInterval(() => {
      t += 10;
    }, 5);
    await Promise.all([
      observe(gate.acquire('engine.example.com')),
      observe(gate.acquire('engine.example.com')),
    ]);
    clearInterval(ticker);
    expect(marks.length).toBe(2);
    expect(marks[1] - marks[0]).toBeGreaterThanOrEqual(40); // one interval minus ticker granularity
  });
});
