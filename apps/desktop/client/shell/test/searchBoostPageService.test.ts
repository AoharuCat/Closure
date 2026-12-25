/**
 * SearchBoost page read service tests (10-11 fetch child).
 *
 * The read pipeline over an injected transport (ZERO network): direct-first
 * origin GET, ONE same-session compatibility retry, default-off Jina reader
 * with conservative eligibility, terminal abort/SSRF/oversize, full-body FIFO
 * cache with privacy scoping, focus + offset windowing, provenance separation.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }));

import { ResearchNetworkError } from '@closure/media-research/research/netFetch';
import { SsrfBlockedError } from '@closure/shell-core/research/netGuard';
import {
  createSearchBoostPageCache,
  extractDocumentOutline,
  focusFilter,
  jinaFallbackEligible,
  jinaReaderEndpointFor,
  LONG_PAGE_OUTLINE_MIN_CHARS,
  PAGE_CACHE_MAX_BYTES,
  PAGE_CACHE_MIN_CHARS,
  readSearchBoostPage,
  readerReportedSourceUrl,
  SearchBoostPageError,
  splitParagraphsCodeAware,
  windowPageResult,
  type PageHttpGet,
  type PageHttpResponse,
  type SearchBoostPageCache,
} from '@closure/media-research/research/searchBoostPageService';
import { buildPageReadOutput } from '../main/ipc/toolHandlers/fetchHandlers';

const URL_A = 'https://example.com/a';
const URL_B = 'https://example.com/b';

function res(overrides: Partial<PageHttpResponse> = {}): PageHttpResponse {
  return {
    status: 200,
    ok: true,
    finalUrl: URL_A,
    contentType: 'text/html; charset=utf-8',
    bytes: Buffer.from(
      '<html><body><h1>标题</h1>' + '<p>段落事实。</p>'.repeat(30) + '</body></html>',
    ),
    setCookie: [],
    cacheControl: 'public, max-age=600',
    vary: null,
    ...overrides,
  };
}

interface RecordingGet {
  httpGet: PageHttpGet;
  calls: string[];
}

function makeGet(
  handler: (url: string, call: number) => Promise<PageHttpResponse> | PageHttpResponse,
): RecordingGet {
  const calls: string[] = [];
  let call = 0;
  const httpGet: PageHttpGet = async (url) => {
    calls.push(url);
    const n = call;
    call += 1; // advance even when the handler throws (retry sees the next call)
    return handler(url, n);
  };
  return { httpGet, calls };
}

const NO_COOKIES = async () => false;
const GUARD_PASS = async () => {};

const TEST_CONTEXT = async () => 'ctx-test';

function deps(get: RecordingGet, cache: SearchBoostPageCache, extra: Record<string, unknown> = {}) {
  return {
    httpGet: get.httpGet,
    guard: GUARD_PASS,
    cache,
    hasSessionCookies: NO_COOKIES,
    pageContextToken: TEST_CONTEXT,
    ...extra,
  };
}

let cache: SearchBoostPageCache;
beforeEach(() => {
  cache = createSearchBoostPageCache();
});

// ── Direct-first ──

describe('readSearchBoostPage — direct-first origin read', () => {
  it('a useful origin body wins immediately: no reader request, via=origin', async () => {
    const get = makeGet(() => res());
    const read = await readSearchBoostPage(URL_A, {}, deps(get, cache));
    expect(read.via).toBe('origin');
    expect(read.kind).toBe('html');
    expect(read.content).toContain('# 标题');
    expect(get.calls).toEqual([URL_A]);
    expect(cache.size()).toBe(1); // full cleaned body cached
  });

  it('HTML cleanup runs (script stripped, headings kept)', async () => {
    const get = makeGet(() =>
      res({
        bytes: Buffer.from(
          '<html><body><script>x()</script><h1>真实标题</h1><p>事实。</p></body></html>',
        ),
      }),
    );
    const read = await readSearchBoostPage(URL_A, {}, deps(get, cache));
    expect(read.content).toContain('# 真实标题');
    expect(read.content).not.toContain('x()');
  });

  it('text/markdown keeps the RAW dispatch (previous behavior + tool description contract)', async () => {
    const md = '# 标题\n\n- 列表项\n';
    const get = makeGet(() => res({ contentType: 'text/markdown', bytes: Buffer.from(md) }));
    const read = await readSearchBoostPage(URL_A, {}, deps(get, cache));
    expect(read.kind).toBe('text');
    expect(read.content).toBe(md);
  });

  it('text/markdown/json/xml keep the RAW dispatch (Closure MIME patch)', async () => {
    const json = JSON.stringify({ hello: '<not html>' });
    const get = makeGet(() => res({ contentType: 'application/json', bytes: Buffer.from(json) }));
    const read = await readSearchBoostPage(URL_A, {}, deps(get, cache));
    expect(read.kind).toBe('text');
    expect(read.content).toBe(json); //尖括号不得被当 HTML 清洗
  });

  it('PDF routes to unsupported (existing parse_document contract preserved)', async () => {
    const get = makeGet(() =>
      res({ contentType: 'application/pdf', bytes: Buffer.from('%PDF-1.7') }),
    );
    await expect(readSearchBoostPage(URL_A, {}, deps(get, cache))).rejects.toMatchObject({
      kind: 'unsupported',
    });
    expect(cache.size()).toBe(0);
  });

  it('binary/undecodable bodies are refused as page content', async () => {
    const get = makeGet(() =>
      res({ contentType: 'application/octet-stream', bytes: Buffer.from([0, 1, 2, 3]) }),
    );
    await expect(readSearchBoostPage(URL_A, {}, deps(get, cache))).rejects.toMatchObject({
      kind: 'unsupported',
    });
  });

  it('non-2xx origin (reader off) → http error, nothing cached', async () => {
    const get = makeGet(() => res({ status: 500, ok: false }));
    await expect(readSearchBoostPage(URL_A, {}, deps(get, cache))).rejects.toMatchObject({
      kind: 'http',
    });
    expect(cache.size()).toBe(0);
  });
});

// ── Compatibility retry ──

describe('readSearchBoostPage — same-session compatibility retry', () => {
  it('ONE retry on connection-class failure within the stage; success via=origin-retry', async () => {
    const get = makeGet((_url, call) => {
      if (call === 0) {
        const inner = new Error('socket hang up') as Error & { cause?: { code?: string } };
        inner.cause = { code: 'ECONNRESET' };
        throw new ResearchNetworkError('network', '网络请求失败：' + URL_A, { cause: inner });
      }
      return res();
    });
    const read = await readSearchBoostPage(URL_A, {}, deps(get, cache));
    expect(read.via).toBe('origin-retry');
    expect(read.compatibilityRetry).toBe(true);
    expect(get.calls.length).toBe(2);
  });
});

// ── Terminal failures never fall back ──

describe('readSearchBoostPage — terminal failures never trigger the reader', () => {
  it('caller abort is terminal even with the reader enabled', async () => {
    const controller = new AbortController();
    controller.abort();
    const get = makeGet(() => res());
    await expect(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true, signal: controller.signal },
        deps(get, cache),
      ),
    ).rejects.toMatchObject({ kind: 'abort', terminal: true });
    expect(get.calls.length).toBe(0);
  });

  it('blocked target (SSRF) is terminal — no retry, no reader', async () => {
    const get = makeGet(() => res());
    await expect(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true },
        {
          ...deps(get, cache),
          httpGet: async () => {
            throw new SsrfBlockedError(URL_A, 'private-ip', '私网地址已拦截');
          },
        },
      ),
    ).rejects.toMatchObject({ kind: 'blocked', terminal: true });
    expect(get.calls.length).toBe(0);
  });
});

// ── Jina reader backup ──

describe('readSearchBoostPage — Jina reader backup (default OFF)', () => {
  it('reader OFF: failing/short origin NEVER contacts r.jina.ai (zero reader requests)', async () => {
    const get = makeGet(() => res({ status: 500, ok: false }));
    await expect(
      readSearchBoostPage(URL_A, { jinaFallbackEnabled: false }, deps(get, cache)),
    ).rejects.toMatchObject({ kind: 'http' });
    expect(get.calls).toEqual([URL_A]);
  });

  it('reader ON + eligible: reader markdown wins over an empty origin, provenance separated', async () => {
    const readerBody = [
      'Title: t',
      'URL Source: https://example.com/a',
      'Markdown Content:',
      '',
      '# Reader 标题',
      ...Array.from({ length: 20 }, (_, i) => `读者段落 ${i}：足够长的正文事实。`),
    ].join('\n');
    const get = makeGet((url) => {
      if (url.startsWith('https://r.jina.ai/')) {
        return res({ finalUrl: url, contentType: 'text/plain', bytes: Buffer.from(readerBody) });
      }
      return res({ status: 500, ok: false, finalUrl: URL_A });
    });
    const read = await readSearchBoostPage(URL_A, { jinaFallbackEnabled: true }, deps(get, cache));
    expect(read.via).toBe('reader');
    expect(read.readerEndpoint).toBe(`https://r.jina.ai/${encodeURIComponent(URL_A)}`);
    expect(read.readerReportedSourceUrl).toBe(URL_A);
    expect(read.finalUrl).toBe(URL_A); // reader declaration never replaces the validated URL
    expect(read.content).toContain('# Reader 标题');
    expect(get.calls.length).toBe(2);
  });

  it('reader ON but short origin content WINS (origin success avoids the reader entirely)', async () => {
    const get = makeGet(() =>
      res({
        bytes: Buffer.from(
          '<html><body>' + '<p>完整正文段落事实。</p>'.repeat(10) + '</body></html>',
        ),
      }),
    );
    const read = await readSearchBoostPage(URL_A, { jinaFallbackEnabled: true }, deps(get, cache));
    expect(read.via).toBe('origin');
    expect(get.calls).toEqual([URL_A]);
  });

  it('reader failing with useful short origin content keeps it + limitation note', async () => {
    const get = makeGet((url) => {
      if (url.startsWith('https://r.jina.ai/'))
        return res({ status: 503, ok: false, finalUrl: url });
      return res({ bytes: Buffer.from('<html><body><p>短但有效的正文事实。</p></body></html>') });
    });
    const read = await readSearchBoostPage(URL_A, { jinaFallbackEnabled: true }, deps(get, cache));
    expect(read.via).toBe('origin');
    expect(read.content).toContain('短但有效的正文事实');
    expect(read.limitation?.kind).toBe('reader-unavailable');
  });

  it('eligibility is conservative: query params / cookies / auth walls reject', () => {
    const base = { enabled: true, url: new URL('https://example.com/p'), cookiesPresent: false };
    expect(jinaFallbackEligible(base)).toEqual({ eligible: true });
    expect(
      jinaFallbackEligible({ ...base, url: new URL('https://example.com/p?token=x') }).reason,
    ).toBe('query-params');
    expect(jinaFallbackEligible({ ...base, cookiesPresent: true }).reason).toBe('session-cookies');
    expect(jinaFallbackEligible({ ...base, originStatus: 401 }).reason).toBe('auth-wall');
    expect(jinaFallbackEligible({ ...base, url: new URL('https://u:p@example.com/') }).reason).toBe(
      'userinfo-url',
    );
    expect(jinaFallbackEligible({ ...base, enabled: false }).reason).toBe('reader-disabled');
    // private/loopback/allowlisted-local hosts are NEVER forwarded to the reader
    expect(jinaFallbackEligible({ ...base, url: new URL('http://127.0.0.1:8000/') }).reason).toBe(
      'private-host',
    );
    expect(jinaFallbackEligible({ ...base, url: new URL('http://localhost:8888/') }).reason).toBe(
      'private-host',
    );
    expect(jinaFallbackEligible({ ...base, url: new URL('http://192.168.1.5/x') }).reason).toBe(
      'private-host',
    );
    expect(
      jinaFallbackEligible({
        ...base,
        url: new URL('https://searx.example.com/p'),
        allowlistHosts: ['searx.example.com'],
      }).reason,
    ).toBe('allowlisted-local-endpoint');
    expect(jinaFallbackEligible({ ...base, allowlistHosts: [] })).toEqual({ eligible: true });
  });
});

// ── Full-body cache ──

describe('readSearchBoostPage — full-body cache', () => {
  it('second read of the same URL is a cache hit with ZERO new requests', async () => {
    const get = makeGet(() => res());
    await readSearchBoostPage(URL_A, {}, deps(get, cache));
    const read2 = await readSearchBoostPage(URL_A, {}, deps(get, cache));
    expect(read2.cacheHit).toBe(true);
    expect(read2.via).toBe('cache');
    expect(get.calls.length).toBe(1);
  });

  it('different focus reuses the SAME cached full body (no re-download)', async () => {
    const get = makeGet(() => res());
    await readSearchBoostPage(URL_A, {}, deps(get, cache));
    const focused = await readSearchBoostPage(URL_A, { focus: '段落' }, deps(get, cache));
    expect(focused.cacheHit).toBe(true);
    expect(get.calls.length).toBe(1);
  });

  it('redirect alias: the FINAL url also hits the same cached body', async () => {
    const get = makeGet(() => res({ finalUrl: URL_B }));
    await readSearchBoostPage(URL_A, {}, deps(get, cache));
    const viaFinal = await readSearchBoostPage(URL_B, {}, deps(get, cache));
    expect(viaFinal.cacheHit).toBe(true);
    expect(get.calls.length).toBe(1);
    expect(cache.size()).toBe(1); // aliases share ONE accounting slot
  });

  it('reader-policy scoping: an off-policy body is never served under the other policy', async () => {
    const get = makeGet((url) => {
      if (url.startsWith('https://r.jina.ai/')) {
        return res({
          finalUrl: url,
          bytes: Buffer.from(
            'Markdown Content:\nURL Source: https://example.com/a\n\n' +
              '读者正文事实。'.repeat(10),
          ),
        });
      }
      return res({ status: 500, ok: false });
    });
    await readSearchBoostPage(URL_A, { jinaFallbackEnabled: true }, deps(get, cache));
    // Different scope → cache miss → fresh (failing) origin read under 'off'.
    await expect(
      readSearchBoostPage(URL_A, { jinaFallbackEnabled: false }, deps(get, cache)),
    ).rejects.toMatchObject({ kind: 'http' });
    expect(get.calls.length).toBe(3);
  });

  it('session-bound responses are NEVER cached (no-store/private/set-cookie/vary)', async () => {
    const sessionBoundCases: Partial<PageHttpResponse>[] = [
      { cacheControl: 'no-store' },
      { cacheControl: 'private, max-age=1' },
      { setCookie: ['SID=abc'] },
      { vary: 'Cookie' },
    ];
    for (const overrides of sessionBoundCases) {
      const localCache = createSearchBoostPageCache();
      const get = makeGet(() => res(overrides));
      await readSearchBoostPage(URL_A, {}, deps(get, localCache));
      expect(localCache.size(), JSON.stringify(overrides)).toBe(0);
    }
  });

  it('cookie-bearing targets fail closed: not cached even with clean response headers', async () => {
    const get = makeGet(() => res());
    await readSearchBoostPage(
      URL_A,
      {},
      { ...deps(get, cache), hasSessionCookies: async () => true },
    );
    expect(cache.size()).toBe(0);
  });

  it('reader-won bodies respect the READER response privacy headers (session-bound reader never cached)', async () => {
    const readerBody =
      'Title: t\nURL Source: https://example.com/a\nMarkdown Content:\n\n' +
      '读者正文事实。'.repeat(20);
    const get = makeGet((url) => {
      if (url.startsWith('https://r.jina.ai/')) {
        return res({ finalUrl: url, bytes: Buffer.from(readerBody), setCookie: ['RATELIMIT=x'] });
      }
      return res({ status: 500, ok: false });
    });
    const read = await readSearchBoostPage(URL_A, { jinaFallbackEnabled: true }, deps(get, cache));
    expect(read.via).toBe('reader'); // delivered, but never cached
    expect(cache.size()).toBe(0);
  });

  it('Vary semantics: only the safe allowlist (Accept-Encoding) caches; * / User-Agent / Cookie do not', async () => {
    const safe = makeGet(() => res({ vary: 'Accept-Encoding' }));
    await readSearchBoostPage(URL_A, {}, deps(safe, cache));
    expect(cache.size()).toBe(1);
    for (const vary of ['*', 'User-Agent', 'Cookie', 'Accept-Encoding, User-Agent']) {
      const local = createSearchBoostPageCache();
      const get = makeGet(() => res({ vary }));
      await readSearchBoostPage(URL_A, {}, deps(get, local));
      expect(local.size(), `vary=${vary}`).toBe(0);
    }
  });

  it('short bodies (<80 chars) are not cached', async () => {
    const get = makeGet(() => res({ bytes: Buffer.from('<html><body><p>短。</p></body></html>') }));
    await readSearchBoostPage(URL_A, {}, deps(get, cache));
    expect(cache.size()).toBe(0);
  });
});

describe('createSearchBoostPageCache — FIFO eviction + byte budget', () => {
  it('evicts the OLDEST record at capacity (FIFO, not LRU — gets do not refresh)', async () => {
    const small = createSearchBoostPageCache({ maxEntries: 2 });
    small.set(['k1'], {
      content: 'x'.repeat(100),
      url: 'u1',
      fetchedAt: 't',
      via: 'origin',
      contentType: 'text/html',
      kind: 'html',
    });
    small.set(['k2'], {
      content: 'y'.repeat(100),
      url: 'u2',
      fetchedAt: 't',
      via: 'origin',
      contentType: 'text/html',
      kind: 'html',
    });
    expect(small.get('k1')).toBeDefined(); // get must NOT refresh recency
    small.set(['k3'], {
      content: 'z'.repeat(100),
      url: 'u3',
      fetchedAt: 't',
      via: 'origin',
      contentType: 'text/html',
      kind: 'html',
    });
    expect(small.get('k1')).toBeUndefined(); // oldest evicted despite the get
    expect(small.get('k2')).toBeDefined();
    expect(small.size()).toBe(2);
  });

  it('byte budget: a body larger than the whole budget is refused; aggregate overflow evicts oldest', () => {
    const tiny = createSearchBoostPageCache({ maxEntries: 10, maxBytes: 300 });
    tiny.set(['a'], {
      content: 'a'.repeat(200),
      url: 'u',
      fetchedAt: 't',
      via: 'origin',
      contentType: 't',
      kind: 'text',
    });
    tiny.set(['b'], {
      content: 'b'.repeat(200),
      url: 'u',
      fetchedAt: 't',
      via: 'origin',
      contentType: 't',
      kind: 'text',
    });
    expect(tiny.size()).toBe(1); // second record evicted the first to fit
    expect(tiny.get('b')).toBeDefined();
    tiny.set(['c'], {
      content: 'c'.repeat(400),
      url: 'u',
      fetchedAt: 't',
      via: 'origin',
      contentType: 't',
      kind: 'text',
    });
    expect(tiny.size()).toBe(1); // oversize single body refused, existing kept
    expect(tiny.bytes()).toBeLessThanOrEqual(PAGE_CACHE_MAX_BYTES);
  });

  it('TTL expiry drops the record on read', () => {
    let clock = 0;
    const timed = createSearchBoostPageCache({ ttlMs: 1000, now: () => clock });
    timed.set(['k'], {
      content: 'v'.repeat(100),
      url: 'u',
      fetchedAt: 't',
      via: 'origin',
      contentType: 't',
      kind: 'text',
    });
    clock = 2000;
    expect(timed.get('k')).toBeUndefined();
    expect(timed.size()).toBe(0);
  });
});

// ── Focus + window ──

describe('focus + window views', () => {
  const BODY = [
    '第一段：介绍内容。',
    '',
    '第二段：提到 closure 的段落。',
    '',
    '第三段：无关内容。',
    '',
    '第四段：又提到 closure。',
    '',
    '第五段：结尾。',
  ].join('\n');

  it('focus keeps hit paragraphs ± one neighbour', () => {
    const out = focusFilter(BODY, 'closure');
    expect(out).toContain('第二段：提到 closure 的段落。');
    expect(out).toContain('第一段：介绍内容。'); // neighbour
    expect(out).toContain('第三段：无关内容。'); // neighbour
    // 第四段也命中 closure → 其邻居第五段合法保留（不是证据丢失）
  });

  it('code-aware split: a fenced block with blank lines stays ONE paragraph', () => {
    const code = [
      '说明段落。',
      '',
      '```ts',
      'const a = 1;',
      '',
      'const b = 2;',
      '```',
      '',
      '结尾段落。',
    ].join('\n');
    const paras = splitParagraphsCodeAware(code);
    expect(paras.length).toBe(3);
    const hit = focusFilter(code, 'const b');
    expect(hit).toContain('```ts');
    expect(hit).toContain('const b = 2;');
    expect(hit).toContain('```'); // fence context preserved
  });

  it('no focus terms (single CJK char / digits) returns the full text', () => {
    expect(focusFilter(BODY, '的')).toBe(BODY); // single char → no terms
  });

  it('focusMiss: no hit with non-empty body → empty content + flag (never a silent full text)', async () => {
    const get = makeGet(() => res());
    const read = await readSearchBoostPage(URL_A, { focus: 'zzznotfound' }, deps(get, cache));
    expect(read.focusMiss).toBe(true);
    expect(read.content.trim()).toBe('');
    expect(read.sourceTotalChars).toBeGreaterThan(0);
  });

  it('filteredByFocus + sourceTotalChars are reported truthfully', async () => {
    const body =
      '<html><body>' +
      '<p>普通段落事实。</p>'.repeat(10) +
      '<p>closure 相关段落事实。</p>' +
      '<p>其他普通段落。</p>'.repeat(5) +
      '</body></html>';
    const get = makeGet(() => res({ bytes: Buffer.from(body) }));
    const read = await readSearchBoostPage(URL_A, { focus: 'closure' }, deps(get, cache));
    expect(read.filteredByFocus).toBe(true);
    expect(read.sourceTotalChars).toBeGreaterThan(read.totalChars);
  });

  it('window: offset/nextOffset continuation over the FULL body (windowed, not truncated)', async () => {
    const get = makeGet(() => res());
    const first = await readSearchBoostPage(URL_A, { windowChars: 50 }, deps(get, cache));
    expect(first.content.length).toBe(50);
    expect(first.nextOffset).toBe(50);
    expect(first.truncated).toBe(true);
    const second = await readSearchBoostPage(
      URL_A,
      { offset: first.nextOffset!, windowChars: 100000 },
      deps(get, cache),
    );
    expect(second.cacheHit).toBe(true);
    expect(second.offset).toBe(50);
    expect(second.nextOffset).toBeNull(); // last window
    expect(second.content.length).toBe(first.totalChars - first.content.length);
    expect(second.totalChars).toBe(first.totalChars);
  });
});

// ── Provenance helpers ──

describe('reader provenance helpers', () => {
  it('readerReportedSourceUrl only reads the pre-body wrapper header', () => {
    // Jina wrapper: Title/URL Source metadata BEFORE the Markdown Content marker.
    const wrapped =
      'Title: t\nURL Source: https://real.example/x\nMarkdown Content:\n\n# 标题\nURL Source: https://fake.example/y\n';
    expect(readerReportedSourceUrl(wrapped)).toBe('https://real.example/x');
    // No marker → the whole text IS the body → embedded declarations never count.
    expect(readerReportedSourceUrl('# 只有正文\nURL Source: https://fake.example/y\n')).toBeNull();
  });

  it('jinaReaderEndpointFor encodes the full target URL', () => {
    expect(jinaReaderEndpointFor(new URL('https://example.com/a'))).toBe(
      `https://r.jina.ai/${encodeURIComponent('https://example.com/a')}`,
    );
  });
});

// ── Bad URL ──

describe('bad-url handling', () => {
  it('non-http(s) and userinfo URLs are rejected pre-network', async () => {
    const get = makeGet(() => res());
    await expect(
      readSearchBoostPage('ftp://example.com/x', {}, deps(get, cache)),
    ).rejects.toMatchObject({ kind: 'bad-url' });
    await expect(
      readSearchBoostPage('https://u:p@example.com/', {}, deps(get, cache)),
    ).rejects.toMatchObject({ kind: 'bad-url' });
    expect(get.calls.length).toBe(0);
  });
});

// ── windowPageResult unit ──

describe('windowPageResult', () => {
  const base = {
    requestedUrl: URL_A,
    finalUrl: URL_A,
    via: 'origin' as const,
    kind: 'html' as const,
    contentType: 'text/html',
    sourceTotalChars: 10,
    filteredByFocus: false,
    focusMiss: false,
    cacheHit: false,
    compatibilityRetry: false,
    fetchedAt: 't',
    tookMs: 1,
  };

  it('past-end offset reports the restart note and no nextOffset', () => {
    const out = windowPageResult({ ...base, content: 'abc' }, 10);
    expect(out.content).toBe('');
    expect(out.nextOffset).toBeNull();
    expect(out.windowNote).toContain('超过正文末尾');
  });

  it('mid-body window reports continuation', () => {
    const out = windowPageResult({ ...base, content: 'abcdef' }, 2, 2);
    expect(out.content).toBe('cd');
    expect(out.nextOffset).toBe(4);
    expect(out.windowNote).toContain('offset=4');
  });

  it('Wave U2 P1-B: long truncated encyclopedia pages expose code-fence-aware TOC outline + anti-blind-pagination guidance', () => {
    const sec1 = '## 角色简介\n' + '东海帝王是赛马娘中的高人气角色。'.repeat(900) + '\n\n';
    const fenced = '```md\n## 假标题不应该进目录\n```\n\n';
    const sec2 = '## 性格与人际关系\n' + '她憧憬鲁道夫象征，性格开朗自信。'.repeat(900) + '\n\n';
    const sec3 = '### 经典台词\n' + '帝王舞步！'.repeat(900) + '\n';
    const longDoc = `${sec1}${fenced}${sec2}${sec3}`;
    expect(longDoc.length).toBeGreaterThan(LONG_PAGE_OUTLINE_MIN_CHARS);

    const outline = extractDocumentOutline(longDoc);
    expect(outline.map((h) => h.title)).toEqual(['角色简介', '性格与人际关系', '经典台词']);
    expect(outline[0]?.offset).toBe(0);
    expect(longDoc.slice(outline[1]!.offset, outline[1]!.offset + 10)).toContain(
      '## 性格与人际关系',
    );

    const windowed = windowPageResult(
      { ...base, content: longDoc, sourceTotalChars: longDoc.length },
      0,
      6_000,
    );
    expect(windowed.truncated).toBe(true);
    expect(windowed.outline?.map((h) => h.title)).toEqual([
      '角色简介',
      '性格与人际关系',
      '经典台词',
    ]);
    expect(windowed.windowNote).toContain('【长文提示】');
    expect(windowed.windowNote).toContain('focus="关键词"');
    expect(windowed.windowNote).toContain('切勿连续多次');

    const rendered = buildPageReadOutput(URL_A, windowed);
    expect(rendered.output).toContain(
      '章节目录（可用 focus="关键词" 或直接传 offset 跳读目标章节）',
    );
    expect(rendered.output).toContain(`- [offset=${outline[1]!.offset}] 性格与人际关系`);
    expect(rendered.output).not.toContain('假标题不应该进目录');
  });

  it('Wave U2 P0/P1 security: extractDocumentOutline is strictly linear (ReDoS-proof) on pathological whitespace and bracket lines', () => {
    const spacesLine = `# a${' '.repeat(20_000)}x`;
    const bracketsLine = `# ${'['.repeat(40_000)}`;
    const danglingBracketsLine = `## ${'['.repeat(20_000)}]no-paren`;
    const normalLinksLine = '## [东海帝王](https://example.com/teio) 人物设定 ###\r';
    const emptyHeadingLine = '###    ###\r';
    const doc = [
      spacesLine,
      bracketsLine,
      danglingBracketsLine,
      normalLinksLine,
      emptyHeadingLine,
    ].join('\n');

    const start = performance.now();
    const outline = extractDocumentOutline(doc);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(50);
    expect(outline.map((h) => ({ level: h.level, title: h.title }))).toEqual([
      { level: 1, title: 'a' },
      { level: 1, title: '['.repeat(80) },
      { level: 2, title: '['.repeat(80) },
      { level: 2, title: '东海帝王 人物设定' },
    ]);
  });
});
