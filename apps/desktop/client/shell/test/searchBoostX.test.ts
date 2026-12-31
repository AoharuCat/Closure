import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ONLINE_IMPORT_MAX_TEXT_CHARS, type SearchConfig } from '@closure/shared-contracts';

const { sessionFetch, encryptAvailable, logger, partition } = vi.hoisted(() => ({
  sessionFetch: vi.fn(),
  encryptAvailable: { value: true },
  logger: { info: vi.fn(), warn: vi.fn() },
  partition: vi.fn(),
}));
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => encryptAvailable.value,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(`v10${value}`),
    decryptString: (value: Buffer) => value.toString().slice(3),
  },
  session: {
    fromPartition: (...args: unknown[]) => {
      partition(...args);
      return { fetch: sessionFetch, webRequest: { onBeforeRequest: vi.fn() } };
    },
  },
  BrowserWindow: vi.fn(),
  app: { getPath: () => 'unused-test-profile' },
}));
vi.mock('node:dns', () => ({
  promises: { lookup: async () => [{ address: '8.8.8.8', family: 4 }] },
}));
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '8.8.8.8', family: 4 }] }));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => logger }));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  getModelDir: () => 'unused-test-profile',
  encrypt: (v: string) => v,
  decrypt: (v: string) => v,
}));

import { createSearchResultCache, EngineGate } from '@closure/shell-core/research/netGuard';
import { createSearchBoostRunBounds, searchBoostHttp } from '@closure/media-research/research/searchBoostTransport';
import {
  createXPipeline,
  normalizePosts,
  snowflakeDate,
  xSourceIdentity,
  type XPost,
} from '@closure/media-research/research/searchBoostXPipeline';
import {
  createStrictXSecretCodec,
  strictXSecretCodec,
  validateGrokSessionJson,
  isGrokSessionUsable,
  xRouteReadiness,
  xCredentialGeneration,
  persistRefreshedGrokSession,
  refreshGrokSession,
  refreshGrokSessionSingleFlight,
  resetGrokRefreshFlightsForTest,
  type XGrokSessionEntry,
} from '@closure/media-research/research/searchBoostXAuth';
import { buildXToolConfig, runOfficialXSearchOnce } from '@closure/media-research/research/searchBoostXSearch';
import {
  fallbackXSearch,
  parseOEmbedHtml,
  parseUser,
  parseTweets,
  resetGuestTokenForTest,
  type XDiscoveryState,
} from '@closure/media-research/research/searchBoostXFallback';
import { mergeCommunityResults } from '@closure/media-research/research/searchBoostXCommunity';
import { fusedSearch } from '@closure/media-research/research/searchBoostFusion';
import {
  runXSearch,
  resetXFlightsForTest,
  type XSearchOutcome,
} from '@closure/media-research/research/searchBoostXRunner';
import { createWebSearchHandler } from '../main/ipc/toolHandlers/searchHandlers';
import { createWebFetchHandler } from '../main/ipc/toolHandlers/fetchHandlers';
import { fetchOnlinePageAsMarkdown } from '../main/ipc/toolHandlers/onlineMaterial';

const ID = '1850000000000000000';
const URL = `https://x.com/alice/status/${ID}`;
const sessionEntry = (extra: Partial<XGrokSessionEntry> = {}): XGrokSessionEntry => ({
  kind: 'grok-session',
  key: 'session-access-token-123456',
  refresh_token: 'refresh-token-1234567890',
  oidc_issuer: 'https://auth.x.ai',
  oidc_client_id: 'client',
  imported_at: '2026-10-19T00:00:00Z',
  ...extra,
});
const encoded = (entry: XGrokSessionEntry) => strictXSecretCodec.encrypt(JSON.stringify(entry));
const config = (extra: Partial<SearchConfig> = {}): SearchConfig => ({
  engineOrder: ['bing'],
  ...extra,
});
const cache = () => createSearchResultCache<XSearchOutcome>();
const ctx = (params: Record<string, unknown>, abort = new AbortController().signal) => ({
  params,
  abort,
  projectDir: '/project',
  sessionId: 's',
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const oembed = (
  text = 'Verified platform text about research with enough content for material import.',
) =>
  json({
    author_url: 'https://x.com/alice',
    author_name: 'Alice',
    html: `<blockquote><p>${text}</p></blockquote>`,
  });
const hosted = (extra: Record<string, unknown> = {}) => ({
  status: 'completed',
  citations: [URL],
  output: [
    {
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: JSON.stringify([
            {
              url: URL,
              id: ID,
              username: 'fabricated',
              author: 'Fake',
              text: 'Model summary',
              created_at: '2026-01-01',
              likes: 999,
            },
          ]),
        },
      ],
    },
  ],
  ...extra,
});
const hitHtml = `<li class="b_algo"><h2><a href="${URL}">Alice on X: indexed research</a></h2><p>Indexed snippet</p></li><li class="b_algo"><h2><a href="https://example.com/research">Research web page</a></h2><p>web source</p></li>`;
function network(url: string): Promise<Response> {
  if (url.startsWith('https://publish.x.com/')) return Promise.resolve(oembed());
  if (url.includes('/responses')) return Promise.resolve(json(hosted()));
  if (url.includes('guest/activate')) return Promise.resolve(json({ guest_token: 'guest' }));
  if (url.includes('UserByScreenName'))
    return Promise.resolve(
      json({
        data: {
          user: {
            result: {
              rest_id: '10',
              core: { screen_name: 'alice', name: 'Alice' },
              relationship_counts: { followers: 3, following: 2 },
            },
          },
        },
      }),
    );
  if (url.includes('UserTweets')) return Promise.resolve(json({ data: {} }));
  if (url.includes('bing.com'))
    return Promise.resolve(new Response(`<ol id="b_results">${hitHtml}</ol>`));
  return Promise.resolve(json({}, 503));
}
beforeEach(() => {
  vi.useRealTimers();
  sessionFetch.mockReset().mockImplementation(network);
  encryptAvailable.value = true;
  resetXFlightsForTest();
  resetGrokRefreshFlightsForTest();
  resetGuestTokenForTest();
  logger.warn.mockClear();
  logger.info.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('X identity, metadata trust and strict filters', () => {
  it.each([
    'https://x.com.evil.test/a/status/1',
    'https://x.com@evil.test/a/status/1',
    'https://user@x.com/a/status/1',
    'https://x.com:444/a/status/1',
    'file://x.com/a/status/1',
    'https://x.com/longlonglonglonglong/status/1',
  ])('rejects spoofed identity %s', (value) => {
    expect(xSourceIdentity(value)).toEqual({});
  });
  it.each([
    'https://x.com/alice/status/1',
    'https://twitter.com/alice/status/1',
    'https://mobile.twitter.com/alice/status/1',
    'https://x.com/i/web/status/1',
  ])('accepts exact status URL %s', (url) => {
    expect(xSourceIdentity(url).id).toBe('1');
  });
  it('does not trust indexed handles, generated authors/dates or invented metrics', () => {
    const p = normalizePosts([
      {
        url: 'https://x.com/alice/status/123',
        username: 'alice',
        author: 'Alice',
        created_at: '2026-01-01',
        likes: 10,
      },
    ])[0];
    expect(p.username).toBeUndefined();
    expect(p.author).toBeUndefined();
    expect(p.created_at).toBeUndefined();
    expect(p.likes).toBeUndefined();
    const out = createXPipeline({ type: 'keyword', query: 'from:alice' }).finish([
      { source: 'engines', data: [p] },
    ]);
    expect(out.items).toEqual([]);
    expect(out.note).toContain('missing metadata');
  });
  it('uses Snowflake time accurately and keeps legacy/unsafe IDs unknown', () => {
    const ms = Date.parse('2026-10-01T00:00:00Z');
    const id = ((BigInt(ms) - 1288834974657n) << 22n).toString();
    expect(snowflakeDate(id)).toBe('2026-10-01T00:00:00.000Z');
    expect(snowflakeDate('123')).toBeUndefined();
    expect(snowflakeDate('9999999999999999999')).toBeUndefined();
  });
  it('merges platform verification before strict filtering and preserves real citation URL', () => {
    const out = createXPipeline({
      type: 'keyword',
      query: 'research',
      allowed_x_handles: ['alice'],
    }).finish([
      { source: 'official', data: [{ url: URL, text: 'long unverified summary' }] },
      {
        source: 'engines',
        data: [
          {
            url: URL,
            username: 'alice',
            text: 'platform text',
            metadataTrust: { author: 'platform', text: 'platform' },
          },
        ],
      },
    ]);
    expect(out.results).toBe(1);
    expect(out.items[0]).toMatchObject({ username: 'alice', text: 'platform text', url: URL });
  });
  it('omits platform rows with no actual author handle under an exclusion constraint', () => {
    const out = createXPipeline({ type: 'keyword', excluded_x_handles: ['alice'] }).finish([
      {
        source: 'engines',
        data: [
          {
            url: `https://x.com/i/status/${ID}`,
            text: 'Author unavailable',
            metadataTrust: { author: 'platform', text: 'platform' },
          },
          {
            url: 'https://x.com/bob/status/123',
            text: 'Known author',
            username: 'bob',
            metadataTrust: { author: 'platform', text: 'platform' },
          },
        ],
      },
    ]);
    expect(out.items.map((item) => item.id)).toEqual(['123']);
    expect(out.note).toContain('missing metadata');
  });
  it('uses inclusive UTC start and exclusive UTC end', () => {
    const posts = ['2026-10-01T00:00:00Z', '2026-10-01T23:59:59Z', '2026-10-02T00:00:00Z'].map(
      (date, n) => ({
        url: `https://x.com/a/status/${n + 1}`,
        created_at: date,
        metadataTrust: { date: 'platform' },
      }),
    );
    expect(
      createXPipeline({ type: 'keyword', from_date: '2026-10-01', to_date: '2026-10-02' }).finish([
        { source: 'engines', data: posts },
      ]).results,
    ).toBe(2);
  });
  it.each([
    { from_date: '2026-02-30' },
    { from_date: '2026-10-02', to_date: '2026-10-01' },
    { allowed_x_handles: ['alice'], excluded_x_handles: ['bob'] },
    { allowed_x_handles: Array.from({ length: 21 }, (_, n) => `a${n}`) },
  ])('rejects invalid bounded filters %j', (args) => {
    expect(() => createXPipeline({ type: 'keyword', ...args })).toThrow();
  });
});

describe('explicit encrypted X credentials and refresh', () => {
  it.each([
    'not-json',
    '[]',
    '{}',
    '{"key":"short"}',
    JSON.stringify(sessionEntry({ oidc_issuer: 'https://evil.test' })),
    JSON.stringify({ 'https://evil.test::client': sessionEntry() }),
    JSON.stringify({ a: sessionEntry(), b: sessionEntry() }),
  ])('rejects invalid import without echoing tokens', (raw) => {
    const out = validateGrokSessionJson(raw);
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).not.toContain('session-access');
  });
  it('accepts one entry or unique issuer map and rejects foreign refresh URL', () => {
    expect(validateGrokSessionJson(JSON.stringify(sessionEntry())).ok).toBe(true);
    expect(
      validateGrokSessionJson(JSON.stringify({ 'https://auth.x.ai::client': sessionEntry() })).ok,
    ).toBe(true);
    expect(
      validateGrokSessionJson(
        JSON.stringify({
          'https://auth.x.ai::client': { ...sessionEntry(), token_endpoint: 'https://evil.test' },
        }),
      ).ok,
    ).toBe(false);
  });
  it('fails closed when encryption is unavailable and rejects plaintext reads', () => {
    encryptAvailable.value = false;
    expect(() => strictXSecretCodec.encrypt('xai-secret')).toThrow(
      /\[VAULT_ENCRYPTION_UNAVAILABLE\].*明文/,
    );
    expect(() => strictXSecretCodec.decrypt('plaintext')).toThrow(
      /\[VAULT_ENCRYPTION_UNAVAILABLE\]/,
    );
  });
  it('uses JWT expiry even if explicit expiry claims a later date', () => {
    const key = `a.${Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url')}.signaturelongenough`;
    const out = validateGrokSessionJson(
      JSON.stringify(sessionEntry({ key, expires_at: '2099-01-01' })),
    );
    expect(out.ok && isGrokSessionUsable(out.entry)).toBe(false);
  });
  it('storing keys never selects a paid route; selected modes explain incomplete config', () => {
    expect(xRouteReadiness({ mode: 'anonymous', xaiApiKey: 'key' }).ready).toBe(true);
    expect(xRouteReadiness({ mode: 'xai', xaiApiKey: 'key' }).reason).toBe('missing-model');
    expect(xRouteReadiness({ mode: 'grok', xModel: 'm', grokSession: sessionEntry() }).reason).toBe(
      'missing-client-version',
    );
    expect(
      xRouteReadiness({
        mode: 'grok',
        xModel: 'm',
        grokClientVersion: 'v',
        grokSession: sessionEntry({ expires_at: '2000-01-01', refresh_token: undefined }),
      }).reason,
    ).toBe('session-expired-no-refresh');
  });
  it('full irreversible generation changes for access or refresh rotation', () => {
    const one = xCredentialGeneration({ mode: 'grok', grokSession: sessionEntry() });
    expect(one).toMatch(/^grok:[a-f0-9]{64}$/);
    expect(one).not.toContain('session-access');
    expect(
      xCredentialGeneration({
        mode: 'grok',
        grokSession: sessionEntry({ refresh_token: 'different' }),
      }),
    ).not.toBe(one);
  });
  it.each([
    undefined,
    sessionEntry({ key: 'replacement-access-token-12345' }),
    sessionEntry({ refresh_token: 'replacement-same-access-key' }),
  ])('concurrent clear/replace wins over refresh', (current) => {
    const write = vi.fn();
    expect(
      persistRefreshedGrokSession(
        sessionEntry(),
        sessionEntry({ key: 'rotated-access-token-123456' }),
        () => current,
        write,
      ).written,
    ).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });
  it('refresh only contacts reviewed issuer, classifies revoked and never reads errors', async () => {
    const post = vi.fn(async (_url: string, _body: string, _signal?: AbortSignal) => ({
      ok: false,
      status: 400,
      json: vi.fn(() => {
        throw Error('secret');
      }),
    }));
    expect(
      (await refreshGrokSession(sessionEntry({ oidc_issuer: 'https://evil.test' }), post)).status,
    ).toBe('invalid-issuer');
    expect(post).not.toHaveBeenCalled();
    expect((await refreshGrokSession(sessionEntry(), post)).status).toBe('revoked');
    expect(post.mock.calls[0][0]).toBe('https://auth.x.ai/oauth2/token');
  });
  it('single-flights refresh while isolating caller cancellation', async () => {
    let finish!: (v: { ok: boolean; status: number; json(): Promise<unknown> }) => void;
    const post = vi.fn(
      () =>
        new Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>((resolve) => {
          finish = resolve;
        }),
    );
    const abort = new AbortController();
    const first = refreshGrokSessionSingleFlight(sessionEntry(), post, abort.signal);
    const second = refreshGrokSessionSingleFlight(sessionEntry(), post);
    abort.abort();
    expect((await first).status).toBe('failed');
    finish({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'rotated-access-token-123456', expires_in: 300 }),
    });
    expect((await second).status).toBe('refreshed');
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('Responses protocol and citation trust', () => {
  it.each(['keyword', 'semantic', 'user', 'thread'] as const)(
    'builds bounded explicit %s requests',
    async (type) => {
      const http = vi.fn(async (_url: string, _init: { body: string }) => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(hosted()),
        cancelBody: async () => undefined,
      }));
      await runOfficialXSearchOnce(
        { type, query: 'q', post_id: ID, allowed_x_handles: ['alice'], from_date: '2026-01-01' },
        { http, model: 'explicit-model', credential: { mode: 'xai', apiKey: 'xai-fixture' } },
      );
      const [url, init] = http.mock.calls[0];
      expect(url).toBe('https://api.x.ai/v1/responses');
      const body = JSON.parse(init.body);
      expect(body).toMatchObject({ model: 'explicit-model', store: false, max_turns: 2 });
      if (type === 'thread' || type === 'user') expect(body.tools).toEqual([{ type: 'x_search' }]);
    },
  );
  it('requires provider citations and does not trust model self-attested authors or metrics', async () => {
    const call = (payload: unknown) =>
      runOfficialXSearchOnce(
        { type: 'keyword' },
        {
          model: 'm',
          credential: { mode: 'xai', apiKey: 'key' },
          http: async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify(payload),
            cancelBody: async () => undefined,
          }),
        },
      );
    const out = await call(hosted());
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.result.data[0]).not.toHaveProperty('username');
      expect(out.result.data[0]).not.toHaveProperty('likes');
    }
    const missing = await call(hosted({ citations: [] }));
    expect(missing.ok && missing.result.data).toEqual([]);
    const annotation = await call(
      hosted({
        citations: [],
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: 'Cited research',
                annotations: [{ type: 'url_citation', url: URL }],
              },
            ],
          },
        ],
      }),
    );
    expect(annotation.ok && annotation.result.data.length).toBe(1);
  });
  it('surfaces incomplete and safe numeric usage without default zeros', async () => {
    const out = await runOfficialXSearchOnce(
      { type: 'thread', post_id: ID },
      {
        model: 'm',
        credential: { mode: 'xai', apiKey: 'key' },
        http: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify(
              hosted({
                status: 'incomplete',
                usage: {
                  input_tokens: 4,
                  server_side_tool_usage_details: { x_posts_fetched: 17, secret: 'echoed-token' },
                },
              }),
            ),
          cancelBody: async () => undefined,
        }),
      },
    );
    expect(out.ok && out.result.status).toBe('incomplete');
    expect(out.ok && out.result.usage).toEqual({
      input_tokens: 4,
      server_side_tool_usage_details: { x_posts_fetched: 17 },
    });
  });
  it('omits invalid token counters rather than publishing negative or overflowing usage', async () => {
    const out = await runOfficialXSearchOnce(
      { type: 'keyword' },
      {
        model: 'm',
        credential: { mode: 'xai', apiKey: 'key' },
        http: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify(
              hosted({ usage: { input_tokens: -1, output_tokens: 1, total_tokens: 7 } }),
            ).replace('"output_tokens":1', '"output_tokens":1e400'),
          cancelBody: async () => undefined,
        }),
      },
    );
    expect(out.ok && out.result.usage).toEqual({ total_tokens: 7 });
  });
  it('hosted thread parameters are empty and mutually exclusive handles reject', () => {
    expect(buildXToolConfig({ type: 'thread', from_date: '2026-01-01' })).toEqual({
      type: 'x_search',
    });
    expect(() =>
      buildXToolConfig({ type: 'keyword', allowed_x_handles: ['a'], excluded_x_handles: ['b'] }),
    ).toThrow();
  });
  it('handles the documented numeric user citation without inventing its username', async () => {
    const payload = hosted({
      citations: ['https://x.com/i/user/1912644073896206336'],
      output: [
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text: JSON.stringify({
                id: '1912644073896206336',
                username: 'model-claimed',
                name: 'Model',
                bio: 'Generated summary',
              }),
            },
          ],
        },
      ],
    });
    const out = await runOfficialXSearchOnce(
      { type: 'user', query: 'research' },
      {
        model: 'm',
        credential: { mode: 'xai', apiKey: 'key' },
        http: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify(payload),
          cancelBody: async () => undefined,
        }),
      },
    );
    expect(out.ok).toBe(true);
    if (out.ok) {
      const candidate = createXPipeline({ type: 'user' }).finish([
        { source: 'official', data: out.result.data },
      ]);
      expect(candidate.items[0]).toMatchObject({
        id: '1912644073896206336',
        username: '',
        url: 'https://x.com/i/user/1912644073896206336',
      });
      const strict = createXPipeline({ type: 'user', username: 'alice' }).finish([
        { source: 'official', data: out.result.data },
      ]);
      expect(strict.results).toBe(0);
      expect(strict.note).toContain('missing metadata');
    }
  });
});

describe('real netFetch → bounded transport → X runner over fixture research session', () => {
  it.each(['keyword', 'semantic', 'user', 'thread'] as const)(
    'runs anonymous %s with honest coverage',
    async (type) => {
      const out = await runXSearch(
        {
          type,
          query: type === 'user' ? 'alice' : 'research',
          username: type === 'user' ? 'alice' : undefined,
          post_id: ID,
        },
        { loadConfig: () => config(), gate: new EngineGate(0), cache: cache() },
      );
      expect(out.results).toBeGreaterThan(0);
      expect(out.credential).toBe('anonymous');
      expect(out.coverage).toBeTruthy();
      expect(
        sessionFetch.mock.calls.some(
          ([url]) => String(url).includes('api.x.ai') || String(url).includes('grok.com'),
        ),
      ).toBe(false);
      for (const [, init] of sessionFetch.mock.calls)
        if (new Headers(init.headers).has('authorization')) expect(init.credentials).toBe('omit');
    },
  );
  it.each(
    (['xai', 'grok'] as const).flatMap((mode) =>
      (['keyword', 'semantic', 'user', 'thread'] as const).map((type) => ({ mode, type })),
    ),
  )('runs explicit $mode $type and anonymous branch concurrently', async ({ mode, type }) => {
    if (type === 'user')
      sessionFetch.mockImplementation(async (url: string) =>
        url.includes('/responses')
          ? json(
              hosted({
                citations: ['https://x.com/alice'],
                output: [
                  {
                    type: 'message',
                    content: [
                      {
                        type: 'output_text',
                        text: JSON.stringify({
                          username: 'alice',
                          name: 'Alice',
                          bio: 'summary',
                          url: 'https://x.com/alice',
                        }),
                      },
                    ],
                  },
                ],
              }),
            )
          : network(url),
      );
    const out = await runXSearch(
      { type, query: 'research', username: type === 'user' ? 'alice' : undefined, post_id: ID },
      {
        loadConfig: () =>
          config({
            xAuthMode: mode,
            xModel: 'm',
            grokClientVersion: '1.2',
            grokSessionEncrypted: encoded(sessionEntry()),
            xaiApiKeyEncrypted: strictXSecretCodec.encrypt('xai-fixture'),
          }),
        gate: new EngineGate(0),
        cache: cache(),
      },
    );
    expect(out.credential).toBe(mode === 'xai' ? 'api-key' : 'grok-session');
    const requests = sessionFetch.mock.calls.filter(([url]) => String(url).includes('/responses'));
    expect(requests).toHaveLength(1);
    expect(String(requests[0][0])).toContain(
      mode === 'xai' ? 'api.x.ai' : 'cli-chat-proxy.grok.com',
    );
    expect(requests[0][1].credentials).toBe('omit');
    if (mode === 'grok')
      expect(new Headers(requests[0][1].headers).get('x-grok-client-version')).toBe('1.2');
    expect(out.anonymousRoute).toBeTruthy();
  });
  it('does not call hosted endpoints when keys are merely stored or config incomplete', async () => {
    for (const cfg of [
      config({ xaiApiKeyEncrypted: strictXSecretCodec.encrypt('xai-fixture') }),
      config({ xAuthMode: 'xai' }),
    ]) {
      await runXSearch(
        { type: 'thread', post_id: ID },
        { loadConfig: () => cfg, gate: new EngineGate(0), cache: cache() },
      );
    }
    expect(sessionFetch.mock.calls.some(([url]) => String(url).includes('/responses'))).toBe(false);
  });
  it('401 refreshes the Closure copy once, retries once and preserves concurrent config', async () => {
    let stored = config({
      xAuthMode: 'grok',
      xModel: 'm',
      grokClientVersion: '1.2.3',
      grokSessionEncrypted: encoded(sessionEntry()),
    });
    let calls = 0;
    sessionFetch.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.includes('/responses')) {
        calls++;
        if (calls === 1) return json({}, 401);
        expect(new Headers(init.headers).get('authorization')).toContain('rotated-access-token');
        stored = { ...stored, xAuthMode: 'anonymous' };
        return json(
          hosted({
            output: [
              {
                type: 'message',
                content: [
                  {
                    type: 'output_text',
                    text: JSON.stringify([{ url: URL, text: 'rotated-access-token-123456' }]),
                  },
                ],
              },
            ],
          }),
        );
      }
      if (url.includes('auth.x.ai')) {
        stored = { ...stored, xModel: 'updated-model' };
        return json({ access_token: 'rotated-access-token-123456', expires_in: 600 });
      }
      return network(url);
    });
    const out = await runXSearch(
      { type: 'thread', post_id: ID },
      {
        loadConfig: () => stored,
        saveConfig: (cfg) => {
          stored = cfg;
        },
        gate: new EngineGate(0),
        cache: cache(),
      },
    );
    expect(out.refreshed).toBe(true);
    expect(out.credential).toBe('grok-session');
    expect(calls).toBe(2);
    expect(stored.xModel).toBe('updated-model');
    expect(strictXSecretCodec.decrypt(stored.grokSessionEncrypted!)).toContain(
      'rotated-access-token',
    );
    expect(JSON.stringify(out)).not.toContain('rotated-access-token-123456');
  });
  it('clear during refresh prevents persistence and authenticated retry', async () => {
    let stored = config({
      xAuthMode: 'grok',
      xModel: 'm',
      grokClientVersion: '1',
      grokSessionEncrypted: encoded(sessionEntry()),
    });
    sessionFetch.mockImplementation(async (url: string) => {
      if (url.includes('/responses')) return json({}, 401);
      if (url.includes('auth.x.ai')) {
        stored = { ...stored, grokSessionEncrypted: undefined };
        return json({ access_token: 'rotated-access-token-123456' });
      }
      return network(url);
    });
    const save = vi.fn();
    const out = await runXSearch(
      { type: 'thread', post_id: ID },
      { loadConfig: () => stored, saveConfig: save, gate: new EngineGate(0), cache: cache() },
    );
    expect(save).not.toHaveBeenCalled();
    expect(out.partial.official).toBeTruthy();
    expect(
      sessionFetch.mock.calls.filter(([url]) => String(url).includes('/responses')),
    ).toHaveLength(1);
  });
  it('concurrent different searches share one refresh and both use the rotated session', async () => {
    let stored = config({
      xAuthMode: 'grok',
      xModel: 'm',
      grokClientVersion: '1',
      grokSessionEncrypted: encoded(sessionEntry()),
    });
    let finish!: (value: Response) => void;
    sessionFetch.mockImplementation((url: string, init: RequestInit) => {
      if (url.includes('/responses'))
        return Promise.resolve(
          new Headers(init.headers).get('authorization')?.includes('rotated-access')
            ? json(hosted())
            : json({}, 401),
        );
      if (url.includes('auth.x.ai'))
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return network(url);
    });
    const save = vi.fn((cfg: SearchConfig) => {
      stored = cfg;
    });
    const deps = {
      loadConfig: () => stored,
      saveConfig: save,
      cache: cache(),
      gate: new EngineGate(0),
    };
    const first = runXSearch({ type: 'thread', post_id: ID, query: 'one' }, deps);
    const second = runXSearch({ type: 'thread', post_id: ID, query: 'two' }, deps);
    await vi.waitFor(() =>
      expect(
        sessionFetch.mock.calls.filter(([url]) => String(url).includes('/responses')),
      ).toHaveLength(2),
    );
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    finish(json({ access_token: 'rotated-access-token-123456', expires_in: 600 }));
    const outcomes = await Promise.all([first, second]);
    expect(outcomes.every((out) => out.credential === 'grok-session')).toBe(true);
    expect(
      sessionFetch.mock.calls.filter(([url]) => String(url).includes('auth.x.ai')),
    ).toHaveLength(1);
    expect(save).toHaveBeenCalledTimes(1);
  });
  it('refuses refresh redirects before secrets reach another origin', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('auth.x.ai')
        ? new Response('', { status: 307, headers: { location: 'https://evil.test/token' } })
        : network(url),
    );
    const bounds = createSearchBoostRunBounds({ gate: new EngineGate(0) });
    await expect(
      searchBoostHttp(
        bounds,
        'https://auth.x.ai/oauth2/token',
        { method: 'POST', body: 'refresh_token=secret', carriesSecretBody: true },
        { strictRedirect: true, allowedOrigins: ['https://auth.x.ai'] },
      ),
    ).rejects.toThrow();
    expect(sessionFetch.mock.calls.some(([url]) => String(url).includes('evil.test'))).toBe(false);
  });
  it('isolates caller cancellation, ignores pre-aborted cache and clones cached results', async () => {
    const c = cache();
    const deps = { loadConfig: () => config(), gate: new EngineGate(0), cache: c };
    const a = new AbortController();
    const first = runXSearch({ type: 'thread', post_id: ID }, { ...deps, signal: a.signal });
    const second = runXSearch({ type: 'thread', post_id: ID }, deps);
    a.abort();
    expect((await first).cancelled).toBe(true);
    const result = await second;
    expect(result.results).toBe(1);
    result.items.length = 0;
    const cached = await runXSearch({ type: 'thread', post_id: ID }, deps);
    expect(cached.results).toBe(1);
    expect(cached.cacheHit).toBe(true);
    expect(
      (await runXSearch({ type: 'thread', post_id: ID }, { ...deps, signal: a.signal })).cancelled,
    ).toBe(true);
  });
  it('whole deadline releases stalled headers and never caches late answers', async () => {
    vi.useFakeTimers();
    sessionFetch.mockImplementation(() => new Promise(() => undefined));
    const c = cache();
    const pending = runXSearch(
      { type: 'thread', post_id: ID },
      { loadConfig: () => config(), cache: c, groupDeadlineMs: 25, gate: new EngineGate(0) },
    );
    await vi.advanceTimersByTimeAsync(30);
    expect((await pending).cancelled).toBe(true);
    expect(c.size).toBe(0);
  });
  it('caps actual nested/mixed requests and concurrency with one shared budget', async () => {
    let active = 0;
    let peak = 0;
    sessionFetch.mockImplementation(async (url: string) => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      return network(url);
    });
    const bounds = createSearchBoostRunBounds({ httpBudget: 3, gate: new EngineGate(0) });
    const cfg = config();
    const [a, b] = await Promise.all([
      runXSearch({ type: 'keyword', query: 'research' }, { bounds, loadConfig: () => cfg }),
      runXSearch({ type: 'semantic', query: 'research' }, { bounds, loadConfig: () => cfg }),
    ]);
    expect(sessionFetch.mock.calls.length).toBeLessThanOrEqual(3);
    expect(peak).toBeLessThanOrEqual(3);
    expect(bounds.httpBudget).toBe(0);
    expect(a.results + b.results).toBeGreaterThan(0);
  });
  it('starts anonymous evidence while the hosted response is still pending', async () => {
    let finish!: (value: Response) => void;
    sessionFetch.mockImplementation((url: string) =>
      url.includes('/responses')
        ? new Promise<Response>((resolve) => {
            finish = resolve;
          })
        : network(url),
    );
    const pending = runXSearch(
      { type: 'thread', post_id: ID },
      {
        loadConfig: () =>
          config({
            xAuthMode: 'xai',
            xModel: 'm',
            xaiApiKeyEncrypted: strictXSecretCodec.encrypt('xai-fixture'),
          }),
        cache: cache(),
        gate: new EngineGate(0),
      },
    );
    await vi.waitFor(() =>
      expect(sessionFetch.mock.calls.some(([url]) => String(url).includes('publish.x.com'))).toBe(
        true,
      ),
    );
    finish(json(hosted()));
    expect((await pending).via).toBe('official+anonymous');
  });
  it('deadlines cover a stalled body, and an opaque redirect never auto-follows', async () => {
    vi.useFakeTimers();
    sessionFetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          start() {
            /* deliberately stalled body */
          },
        }),
      ),
    );
    const pending = runXSearch(
      { type: 'thread', post_id: ID },
      { loadConfig: () => config(), cache: cache(), gate: new EngineGate(0) },
    );
    await vi.advanceTimersByTimeAsync(15_001);
    expect((await pending).results).toBe(0);
    sessionFetch
      .mockReset()
      .mockResolvedValue({ status: 0, type: 'opaqueredirect', headers: new Headers(), body: null });
    const bounds = createSearchBoostRunBounds({ gate: new EngineGate(0) });
    await expect(
      searchBoostHttp(
        bounds,
        'https://auth.x.ai/oauth2/token',
        { body: 'refresh_token=secret', carriesSecretBody: true },
        { strictRedirect: true },
      ),
    ).rejects.toThrow();
    expect(sessionFetch).toHaveBeenCalledTimes(1);
  });
  it('refuses a >2MiB body without fallback or caching', async () => {
    sessionFetch.mockResolvedValue(
      new Response('x', { headers: { 'content-length': String(2 * 1024 * 1024 + 1) } }),
    );
    const c = cache();
    const out = await runXSearch(
      { type: 'thread', post_id: ID },
      { loadConfig: () => config(), cache: c, gate: new EngineGate(0) },
    );
    expect(out.results).toBe(0);
    expect(c.size).toBe(0);
    expect(sessionFetch).toHaveBeenCalledTimes(1);
  });
  it('queue waits also stop at the run deadline', async () => {
    vi.useFakeTimers();
    const gate = new EngineGate(0);
    vi.spyOn(gate, 'acquire').mockImplementation(() => new Promise(() => undefined));
    const bounds = createSearchBoostRunBounds({ groupDeadlineMs: 20, gate });
    const pending = searchBoostHttp(bounds, 'https://x.com/home');
    const checked = expect(pending).rejects.toMatchObject({ failure: 'deadline' });
    await vi.advanceTimersByTimeAsync(21);
    await checked;
    expect(sessionFetch).not.toHaveBeenCalled();
  });
  it('cached results separate credentials, model and filter generations', async () => {
    const c = cache();
    let cfg = config({
      xAuthMode: 'xai',
      xModel: 'm',
      xaiApiKeyEncrypted: strictXSecretCodec.encrypt('xai-first-fixture'),
    });
    const deps = { loadConfig: () => cfg, cache: c, gate: new EngineGate(0) };
    await runXSearch({ type: 'thread', post_id: ID }, deps);
    const count = () =>
      sessionFetch.mock.calls.filter(([url]) => String(url).includes('/responses')).length;
    await runXSearch({ type: 'thread', post_id: ID }, deps);
    expect(count()).toBe(1);
    cfg = { ...cfg, xModel: 'other-model' };
    await runXSearch({ type: 'thread', post_id: ID }, deps);
    expect(count()).toBe(2);
    cfg = { ...cfg, xaiApiKeyEncrypted: strictXSecretCodec.encrypt('xai-second-fixture') };
    await runXSearch({ type: 'thread', post_id: ID }, deps);
    expect(count()).toBe(3);
    await runXSearch({ type: 'thread', post_id: ID, allowed_x_handles: ['bob'] }, deps);
    expect(count()).toBe(4);
  });
  it('redacts a credential echoed by a successful provider response', async () => {
    const key = 'xai-test-secret-123456789';
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/responses')
        ? json(
            hosted({
              output: [
                {
                  type: 'message',
                  content: [
                    { type: 'output_text', text: JSON.stringify([{ url: URL, text: key }]) },
                  ],
                },
              ],
            }),
          )
        : json({}, 500),
    );
    const out = await runXSearch(
      { type: 'thread', post_id: ID },
      {
        loadConfig: () =>
          config({
            xAuthMode: 'xai',
            xModel: 'm',
            xaiApiKeyEncrypted: strictXSecretCodec.encrypt(key),
          }),
        cache: cache(),
        gate: new EngineGate(0),
      },
    );
    expect(JSON.stringify(out)).not.toContain(key);
    expect(out.results).toBe(1);
  });
});

describe('anonymous parsing, optional coverage and product consumers', () => {
  it('recovers an invalid guest token once and treats a missing timeline as optional', async () => {
    let profiles = 0;
    sessionFetch.mockImplementation(async (url: string) => {
      if (url.includes('UserByScreenName') && profiles++ === 0) return json({}, 401);
      if (url.includes('UserTweets')) return json({}, 503);
      return network(url);
    });
    const out = await runXSearch(
      { type: 'user', username: 'alice' },
      { loadConfig: () => config(), cache: cache(), gate: new EngineGate(0) },
    );
    expect(out.results).toBe(1);
    expect(out.coverage).toContain('不代表');
    expect(
      sessionFetch.mock.calls.filter(([url]) => String(url).includes('guest/activate')),
    ).toHaveLength(2);
  });
  it('recovers rotating GraphQL IDs through at most six bounded public bundles', async () => {
    let profiles = 0;
    sessionFetch.mockImplementation(async (url: string) => {
      if (url.includes('UserByScreenName') && profiles++ === 0) return json({}, 404);
      if (url === 'https://x.com/home')
        return new Response('<script src="https://abs.twimg.com/client/a.js"></script>');
      if (url.includes('abs.twimg.com'))
        return new Response('"operationName":"UserByScreenName","queryId":"new-query-id"');
      return network(url);
    });
    const out = await runXSearch(
      { type: 'user', username: 'alice' },
      { loadConfig: () => config(), cache: cache(), gate: new EngineGate(0) },
    );
    expect(out.results).toBe(1);
    expect(sessionFetch.mock.calls.some(([url]) => String(url).includes('/new-query-id/'))).toBe(
      true,
    );
    expect(
      sessionFetch.mock.calls.filter(([url]) => String(url).includes('abs.twimg.com')).length,
    ).toBeLessThanOrEqual(6);
  });
  it('reads at most two oEmbeds, keeps other index authors unknown', async () => {
    const http = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          html: '<blockquote><p>platform</p></blockquote>',
          author_url: 'https://x.com/alice',
        }),
      finalUrl: '',
      header: () => null,
      setCookie: () => [],
    }));
    const out = await fallbackXSearch(
      { type: 'semantic', query: 'research' },
      {
        http,
        webSearch: async () =>
          [1, 2, 3].map((n) => ({ url: `https://x.com/alice/status/${n}`, title: 'Indexed' })),
      },
    );
    expect(http).toHaveBeenCalledTimes(2);
    expect(out.ok && out.enhancement?.attempted).toBe(2);
    if (out.ok) expect(normalizePosts(out.data)[2].username).toBeUndefined();
  });
  it('keeps unknown metrics unknown, following distinct, and parses structured timeline', () => {
    expect(
      parseUser({
        core: { screen_name: 'alice' },
        relationship_counts: { followers: 3, following: 2 },
      }),
    ).toMatchObject({ followers: 3, following: 2 });
    const posts = parseTweets({
      entries: [
        {
          entryType: 'TimelineTimelineItem',
          itemContent: {
            itemType: 'TimelineTweet',
            tweet_results: {
              result: {
                rest_id: ID,
                legacy: { full_text: 'text' },
                core: { user_results: { result: { core: { screen_name: 'alice' } } } },
              },
            },
          },
        },
      ],
    });
    expect(posts[0].username).toBe('alice');
    expect(posts[0].likes).toBeUndefined();
  });
  it('search handler preserves manual order, source provenance and strict-filter explanation', async () => {
    const handler = createWebSearchHandler({ loadConfig: () => config(), gate: new EngineGate(0) });
    const mixed = await handler(ctx({ query: 'research', source: 'web+x', limit: 10 }));
    expect(mixed.metadata).toMatchObject({ source: 'web+x' });
    expect(mixed.output).toContain('X 路线');
    expect(mixed.output).toContain('example.com');
    expect(
      sessionFetch.mock.calls.every(([url]) => /bing.com|publish.x.com/.test(String(url))),
    ).toBe(true);
    const filtered = await handler(
      ctx({ query: 'research', source: 'x', allowedXHandles: ['bob'] }),
    );
    expect(filtered.output).toContain('local filters');
  });
  it('default mixed Web+X run never dispatches more than 36 calls or 5 concurrently', async () => {
    let active = 0;
    let peak = 0;
    sessionFetch.mockImplementation(async (url: string) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return network(url);
    });
    const handler = createWebSearchHandler({ loadConfig: () => ({ jinaFallbackEnabled: false }) });
    const out = await handler(
      ctx({
        query: 'research one OR research two OR research three',
        queries: ['four', 'five'],
        source: 'web+x',
      }),
    );
    expect(out.metadata?.source).toBe('web+x');
    expect(sessionFetch.mock.calls.length).toBeLessThanOrEqual(36);
    expect(sessionFetch.mock.calls.length).toBeGreaterThan(10);
    expect(peak).toBeLessThanOrEqual(5);
    expect(
      sessionFetch.mock.calls.every(([, init]) => !new Headers(init.headers).has('authorization')),
    ).toBe(true);
  });
  it('rejects invalid mixed filters before either branch can send a request', async () => {
    const handler = createWebSearchHandler({ loadConfig: () => config() });
    const out = await handler(ctx({ query: 'q', source: 'web+x', fromDate: '2026-02-30' }));
    expect(out.metadata?.count).toBe(0);
    expect(sessionFetch).not.toHaveBeenCalled();
  });
  it.each(
    (['x', 'web+x'] as const).flatMap((source) => [
      { source, filters: { includeDomains: ['example.com'] } },
      { source, filters: { excludeDomains: ['twitter.com'] } },
    ]),
  )(
    'applies domain constraints to X rows in $source results ($filters)',
    async ({ source, filters }) => {
      const handler = createWebSearchHandler({
        loadConfig: () => config(),
        gate: new EngineGate(0),
      });
      const out = await handler(ctx({ query: 'research', source, ...filters, limit: 10 }));
      const hits = out.metadata?.hits as { url: string }[];
      expect(hits.every((hit) => new globalThis.URL(hit.url).hostname === 'example.com')).toBe(
        true,
      );
      expect(out.output).not.toContain(URL);
      if (source === 'web+x') expect(hits.length).toBeGreaterThan(0);
    },
  );
  it('web_fetch X routes preserve focus and continuation windows', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('publish.x.com')
        ? oembed('First research paragraph '.repeat(100))
        : network(url),
    );
    const handler = createWebFetchHandler({
      loadConfig: () => config(),
      xDeps: { gate: new EngineGate(0), cache: cache() },
    });
    const first = await handler(ctx({ url: URL, maxChars: 200 }));
    expect(first.metadata?.nextOffset).toBe(200);
    const next = await handler(ctx({ url: URL, maxChars: 200, offset: 200 }));
    expect(next.metadata?.offset).toBe(200);
    const miss = await handler(ctx({ url: URL, focus: 'no-such-topic' }));
    expect(miss.metadata?.focusMiss).toBe(true);
  });
  it('material X consumer retains full body and escaped retrieval prefix', async () => {
    const body = 'Long full platform source. '.repeat(2000);
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('publish.x.com') ? oembed(body) : network(url),
    );
    const material = await fetchOnlinePageAsMarkdown(URL, {
      xDeps: { loadConfig: () => config(), gate: new EngineGate(0), cache: cache() },
    });
    expect(material.ok).toBe(true);
    if (material.ok) {
      expect(material.content.length).toBeGreaterThan(32_000);
      expect(material.content.length).toBeLessThanOrEqual(ONLINE_IMPORT_MAX_TEXT_CHARS);
      expect(material.content).toMatch(/^> /);
      expect(material.retrievalNotes?.join(' ')).toContain('单个帖子');
      expect(material.finalUrl).toBe(URL);
    }
  });
  it('bounds and sanitizes X material URL records without changing the source URL', async () => {
    const url = `${URL}?value=\n<script>untrusted</script>${'a'.repeat(5000)}`;
    const material = await fetchOnlinePageAsMarkdown(url, {
      xDeps: { loadConfig: () => config(), gate: new EngineGate(0), cache: cache() },
    });
    expect(material.ok).toBe(true);
    if (material.ok) {
      expect(material.finalUrl).toBe(url);
      const note = material.retrievalNotes?.find((row) => row.startsWith('原站网址'));
      expect(note?.length).toBeLessThan(2200);
      expect(note).not.toContain('\n');
      expect(material.content.split('\n\n---\n\n')[0]).not.toContain('<script>');
    }
  });
  it('caps stored X material including truncation notes and records the actual retained source length', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('publish.x.com')
        ? oembed('Full platform source. '.repeat(25_000))
        : network(url),
    );
    const material = await fetchOnlinePageAsMarkdown(URL, {
      xDeps: { loadConfig: () => config(), gate: new EngineGate(0), cache: cache() },
    });
    expect(material.ok).toBe(true);
    if (material.ok) {
      expect(material.truncated).toBe(true);
      expect(material.content.length).toBeLessThanOrEqual(ONLINE_IMPORT_MAX_TEXT_CHARS);
      expect(material.retainedChars).toBeGreaterThan(0);
      expect(material.retainedChars).toBeLessThan(material.originalChars);
    }
  });
  it('rejects a nearly empty X post before author decoration can pad the material', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('publish.x.com')
        ? json({
            author_name: 'A'.repeat(500),
            author_url: 'https://x.com/alice',
            html: '<p>tiny</p>',
          })
        : network(url),
    );
    const material = await fetchOnlinePageAsMarkdown(URL, {
      xDeps: { loadConfig: () => config(), gate: new EngineGate(0), cache: cache() },
    });
    expect(material).toMatchObject({ ok: false, error: 'empty-content' });
  });
  it('bounds platform author and material title metadata', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('publish.x.com')
        ? json({
            author_name: 'A'.repeat(1000),
            author_url: 'https://x.com/alice',
            html: '<blockquote><p>Readable platform post with enough meaningful source text to import as material.</p></blockquote>',
          })
        : network(url),
    );
    const material = await fetchOnlinePageAsMarkdown(URL, {
      xDeps: { loadConfig: () => config(), gate: new EngineGate(0), cache: cache() },
    });
    expect(material.ok).toBe(true);
    if (material.ok) {
      expect(material.author?.length).toBeLessThanOrEqual(500);
      expect(material.title.length).toBeLessThanOrEqual(200);
    }
  });
});

describe('Phase2.3 backend review repairs', () => {
  const authenticatedConfig = () =>
    config({
      xAuthMode: 'xai',
      xModel: 'm',
      xaiApiKeyEncrypted: strictXSecretCodec.encrypt('xai-review-fixture'),
    });
  const profilePayload = (citations = ['https://x.com/alice'], bio = 'Generated bio') =>
    hosted({
      citations,
      output: [
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text: JSON.stringify({
                id: '10',
                username: 'invented',
                name: 'Invented',
                url: 'https://x.com/alice',
                bio,
                followers: 9999,
                recent_posts: [{ url: URL, username: 'alice' }],
              }),
            },
          ],
        },
      ],
    });
  it('CR9 retains cited exact profile identity when guest lookup fails without elevating post authors', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/responses')
        ? json(profilePayload())
        : url.includes('UserByScreenName')
          ? json({}, 503)
          : network(url),
    );
    const out = await runXSearch(
      { type: 'user', username: 'alice' },
      { loadConfig: authenticatedConfig, cache: cache(), gate: new EngineGate(0) },
    );
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({
      username: 'alice',
      name: 'alice',
      url: 'https://x.com/alice',
      bio: 'Generated bio',
      recent_posts: [],
      metadataTrust: { profile: 'provider-citation', text: 'model-summary' },
    });
    expect(out.items[0].metadataTrust?.author).toBeUndefined();
    expect(out.items[0]).not.toHaveProperty('followers');
    expect(
      createXPipeline({ type: 'keyword', allowed_x_handles: ['alice'] }).finish([
        {
          source: 'official',
          data: [{ url: URL, username: 'alice', metadataTrust: { profile: 'provider-citation' } }],
        },
      ]).results,
    ).toBe(0);
  });
  it.each([{ citations: [] }, { citations: ['https://x.com/i/user/10'] }])(
    'CR9 never infers a profile handle from uncited model identity or numeric citation $citations',
    async ({ citations }) => {
      sessionFetch.mockImplementation(async (url: string) =>
        url.includes('/responses')
          ? json(profilePayload(citations))
          : url.includes('UserByScreenName')
            ? json({}, 503)
            : network(url),
      );
      const out = await runXSearch(
        { type: 'user', username: 'alice' },
        { loadConfig: authenticatedConfig, cache: cache(), gate: new EngineGate(0) },
      );
      expect(out.results).toBe(0);
    },
  );
  it('CR9 keeps the actual collected profile citation URL across X/Twitter aliases', async () => {
    const cited = 'https://twitter.com/alice?source=tool';
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/responses')
        ? json(profilePayload([cited]))
        : url.includes('UserByScreenName')
          ? json({}, 503)
          : network(url),
    );
    const out = await runXSearch(
      { type: 'user', username: 'alice' },
      { loadConfig: authenticatedConfig, cache: cache(), gate: new EngineGate(0) },
    );
    expect(out.items[0]).toMatchObject({
      username: 'alice',
      url: cited,
      bio: 'Generated bio',
      metadataTrust: { profile: 'provider-citation', text: 'model-summary' },
    });
  });
  it('CR9 retains cited profile identity when failed guest lookup also yields a duplicate indexed profile', async () => {
    const cited = 'https://twitter.com/alice?source=tool';
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/responses')
        ? json(profilePayload([cited]))
        : url.includes('UserByScreenName')
          ? json({}, 503)
          : url.includes('bing.com')
            ? new Response(
                '<ol id="b_results"><li class="b_algo"><h2><a href="https://x.com/alice">Indexed Alice</a></h2><p>Indexed profile</p></li></ol>',
              )
            : network(url),
    );
    const out = await runXSearch(
      { type: 'user', username: 'alice' },
      { loadConfig: authenticatedConfig, cache: cache(), gate: new EngineGate(0) },
    );
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({
      username: 'alice',
      url: cited,
      metadataTrust: { profile: 'provider-citation' },
    });
    expect(out.items[0].metadataTrust?.author).toBeUndefined();
  });
  it.each([false, true])(
    'CR9 profile trust survives an indexed duplicate in either merge order: %s',
    (indexFirst) => {
      const cited = {
        url: 'https://twitter.com/alice?source=tool',
        bio: 'Generated',
        metadataTrust: { profile: 'provider-citation', text: 'model-summary' },
      };
      const indexed = {
        url: 'https://x.com/alice',
        bio: '',
        metadataTrust: { profile: 'index', text: 'index-snippet' },
      };
      const batches = [
        { source: 'official', data: [cited] },
        { source: 'engines', data: [indexed] },
      ];
      const out = createXPipeline({ type: 'user', username: 'alice' }).finish(
        indexFirst ? batches.reverse() : batches,
      );
      expect(out.items).toHaveLength(1);
      expect(out.items[0]).toMatchObject({
        url: cited.url,
        bio: 'Generated',
        metadataTrust: { profile: 'provider-citation', text: 'model-summary' },
      });
      expect(out.items[0].metadataTrust?.author).toBeUndefined();
    },
  );
  it.each(
    ['', 'Actual platform bio'].flatMap((bio) =>
      [false, true].map((indexFirst) => ({ bio, indexFirst })),
    ),
  )(
    'CR12 keeps platform bio and its trust independent of indexed profile identity: $bio / $indexFirst',
    ({ bio, indexFirst }) => {
      const platform = {
        url: 'https://x.com/alice',
        username: 'alice',
        bio,
        followers: 5,
        metadataTrust: {
          profile: 'platform',
          author: 'platform',
          text: 'platform',
          fields: 'platform',
        },
      };
      const indexed = {
        url: 'https://x.com/alice',
        bio: 'Indexed biography',
        followers: 9999,
        metadataTrust: { profile: 'index', text: 'index-snippet' },
      };
      const batches = [
        { source: 'platform', data: [platform] },
        { source: 'engines', data: [indexed] },
      ];
      const out = createXPipeline({ type: 'user', username: 'alice' }).finish(
        indexFirst ? batches.reverse() : batches,
      );
      expect(out.items[0]).toMatchObject({
        bio,
        followers: 5,
        metadataTrust: { profile: 'platform', text: 'platform' },
      });
    },
  );
  it('CR10 preserves actual nested provider ranks and provenance through default discovery and mixed fusion', async () => {
    const preceding = Array.from(
      { length: 4 },
      (_, n) =>
        `<li class="b_algo"><h2><a href="https://example.com/${n}">Other result ${n}</a></h2><p>Other</p></li>`,
    ).join('');
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('bing.com')
        ? new Response(`<ol id="b_results">${preceding}${hitHtml}</ol>`)
        : network(url),
    );
    const out = await runXSearch(
      { type: 'keyword', query: 'research' },
      { loadConfig: () => config(), cache: cache(), gate: new EngineGate(0) },
    );
    const post = out.items[0] as XPost;
    expect(post.engineRanks).toEqual({ bing: 5 });
    expect(post.engines).toEqual(['bing']);
    expect(post.provenance).toEqual(
      expect.arrayContaining([expect.objectContaining({ engine: 'bing', rank: 5, url: URL })]),
    );
    const merged = mergeCommunityResults([], [post], {
      query: 'research',
      recency: null,
      effectiveWeights: { bing: 1 },
      xArgs: { type: 'keyword' },
    });
    expect(merged.results[0].engineRanks).toEqual({ bing: 5 });
    expect(merged.contributionWeights).toEqual({ bing: 1 });
  });
  it('CR11 checks both bounded batches before retaining thirty valid candidates', () => {
    const official = Array.from({ length: 30 }, (_, n) => ({
      url: `https://x.com/bob/status/${n + 1}`,
      text: 'wrong author',
      username: 'bob',
      metadataTrust: { author: 'platform' },
    }));
    const fallback = Array.from({ length: 30 }, (_, n) => ({
      url: `https://x.com/alice/status/${n + 100}`,
      text: 'valid author',
      username: 'alice',
      metadataTrust: { author: 'platform' },
    }));
    const pipeline = createXPipeline({ type: 'keyword', allowed_x_handles: ['alice'] }, 10);
    expect(
      pipeline.finish([
        { source: 'official', data: official },
        { source: 'engines', data: fallback },
      ]).results,
    ).toBe(10);
    const all = pipeline.finish(
      [
        { source: 'official', data: official },
        { source: 'engines', data: fallback },
      ],
      { limitResults: false },
    );
    expect(all.results).toBe(30);
    expect(all.items.every((item) => item.username === 'alice')).toBe(true);
  });
  it.each(['', 'Actual platform bio'])(
    'CR12 platform biography including empty replaces generated text: %j',
    async (bio) => {
      sessionFetch.mockImplementation(async (url: string) =>
        url.includes('/responses')
          ? json(profilePayload())
          : url.includes('UserByScreenName')
            ? json({
                data: {
                  user: {
                    result: {
                      rest_id: '10',
                      core: { screen_name: 'alice' },
                      profile_bio: { description: bio },
                    },
                  },
                },
              })
            : network(url),
      );
      const out = await runXSearch(
        { type: 'user', username: 'alice' },
        { loadConfig: authenticatedConfig, cache: cache(), gate: new EngineGate(0) },
      );
      expect(out.items[0]).toMatchObject({ bio, metadataTrust: { text: 'platform' } });
      expect(out.items[0]).not.toHaveProperty('followers');
      const platform = {
        url: 'https://x.com/alice',
        bio,
        metadataTrust: { profile: 'platform', text: 'platform' },
      };
      const reverse = createXPipeline({ type: 'user', username: 'alice' }).finish([
        { source: 'engines', data: [platform] },
        {
          source: 'official',
          data: [
            {
              url: 'https://x.com/alice',
              bio: 'Later generated bio',
              metadataTrust: { profile: 'provider-citation', text: 'model-summary' },
            },
          ],
        },
      ]);
      expect(reverse.items[0]).toMatchObject({ bio, metadataTrust: { text: 'platform' } });
    },
  );
  it('CR13 extracts only the real post paragraph and refuses unsupported oEmbed wrappers', () => {
    expect(
      parseOEmbedHtml(
        '<blockquote><p>Actual &amp; <b>post</b><script>private</script></p>— attribution <a>Date</a></blockquote><script>footer</script>',
      ),
    ).toBe('Actual & post');
    expect(parseOEmbedHtml('<blockquote>Attribution without a paragraph</blockquote>')).toBe('');
    expect(parseOEmbedHtml('<p>Unscoped paragraph</p>')).toBe('');
  });
  it('CR13 attribution cannot pad an empty or tiny post into material success', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('publish.x.com')
        ? json({
            author_url: 'https://x.com/alice',
            html: `<blockquote><p>tiny</p>${'Lengthy author and date decoration '.repeat(100)}</blockquote><script>${'script'.repeat(100)}</script>`,
          })
        : network(url),
    );
    const material = await fetchOnlinePageAsMarkdown(URL, {
      xDeps: { loadConfig: () => config(), cache: cache(), gate: new EngineGate(0) },
    });
    expect(material).toMatchObject({ ok: false, error: 'empty-content' });
  });
  it.each([
    { access_token: 'a'.repeat(32_001) },
    { access_token: 'valid-rotated-access-token', refresh_token: 'r'.repeat(32_001) },
    { access_token: 'valid-rotated-access-token', refresh_token: 42 },
    { access_token: 'valid-rotated-access-token', refresh_token: 'contains whitespace' },
    { access_token: 'valid-rotated-access-token', expires_in: '300' },
  ])('CR14 rejects malformed complete rotations privately: %j', async (payload) => {
    const result = await refreshGrokSession(sessionEntry(), async () => ({
      ok: true,
      status: 200,
      json: async () => payload,
    }));
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result)).not.toContain('valid-rotated');
  });
  it('CR14 checks the total rotated JSON bound and never persists an invalid refresh', async () => {
    expect(
      (
        await refreshGrokSession(sessionEntry({ email: 'e'.repeat(100_000) }), async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            access_token: 'valid-rotated-access-token',
            refresh_token: 'r'.repeat(32_000),
          }),
        }))
      ).status,
    ).toBe('failed');
    let cfg = config({
      xAuthMode: 'grok',
      xModel: 'm',
      grokClientVersion: '1',
      grokSessionEncrypted: encoded(sessionEntry()),
    });
    const old = cfg.grokSessionEncrypted;
    const save = vi.fn((value: SearchConfig) => {
      cfg = value;
    });
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/responses')
        ? json({}, 401)
        : url.includes('/oauth2/token')
          ? json({ access_token: 'a'.repeat(32_001) })
          : network(url),
    );
    const out = await runXSearch(
      { type: 'thread', post_id: ID },
      { loadConfig: () => cfg, saveConfig: save, cache: cache(), gate: new EngineGate(0) },
    );
    expect(out.refreshed).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
    expect(cfg.grokSessionEncrypted).toBe(old);
    expect(out.results).toBe(1);
  });
  it('CR15 recovers a unique map client ID and actually sends it on refresh', async () => {
    const parsed = validateGrokSessionJson(
      JSON.stringify({
        'https://auth.x.ai::map-client': sessionEntry({ oidc_client_id: undefined }),
      }),
    );
    expect(parsed.ok && parsed.entry.oidc_client_id).toBe('map-client');
    if (!parsed.ok) throw Error('fixture import failed');
    const post = vi.fn(async (_url: string, body: string) => {
      expect(new URLSearchParams(body).get('client_id')).toBe('map-client');
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'valid-rotated-access-token' }),
      };
    });
    const refreshed = await refreshGrokSession(parsed.entry, post);
    expect(refreshed.status).toBe('refreshed');
    expect(post).toHaveBeenCalledTimes(1);
    if (refreshed.status === 'refreshed')
      expect(validateGrokSessionJson(JSON.stringify(refreshed.entry))).toEqual({
        ok: true,
        entry: refreshed.entry,
      });
  });
  it.each([
    '::client',
    'https://auth.x.ai::',
    'https://auth.x.ai',
    'https://auth.x.ai::a::b',
    'https://auth.x.ai::other',
  ])('CR15 rejects malformed or conflicting map identifier %s', (identifier) => {
    expect(validateGrokSessionJson(JSON.stringify({ [identifier]: sessionEntry() })).ok).toBe(
      false,
    );
  });
  it.each([
    { raw: '1234', expected: 1234 },
    { raw: '0', expected: 0 },
    { raw: '', expected: undefined },
    { raw: ' ', expected: undefined },
    { raw: '-1', expected: undefined },
    { raw: 'Infinity', expected: undefined },
    { raw: 'bad', expected: undefined },
  ])('CR16 preserves valid platform string views only: $raw', async ({ raw, expected }) => {
    const tweet = {
      rest_id: ID,
      views: { count: raw },
      legacy: { full_text: 'Post' },
      core: { user_results: { result: { core: { screen_name: 'alice' } } } },
    };
    const timeline = {
      entries: [
        {
          entryType: 'TimelineTimelineItem',
          itemContent: { itemType: 'TimelineTweet', tweet_results: { result: tweet } },
        },
      ],
    };
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('UserTweets') ? json(timeline) : network(url),
    );
    const out = await runXSearch(
      { type: 'user', username: 'alice' },
      { loadConfig: () => config(), cache: cache(), gate: new EngineGate(0) },
    );
    const user = out.items[0];
    if (!('recent_posts' in user)) throw Error('expected profile');
    expect(user.recent_posts[0].views).toBe(expected);
  });
  it('CR17 omits configured web and X engines whose only candidate was removed', async () => {
    const web = await fusedSearch(
      { query: 'research', engines: ['bing', 'brave'], maxResults: 10 },
      {
        runOne: async (engine) => [
          {
            url: engine === 'bing' ? URL : 'https://example.com/page',
            title: 'Research',
            snippet: 'Research snippet',
          },
        ],
      },
    );
    const merged = mergeCommunityResults(web.results, [], {
      query: 'research',
      recency: null,
      effectiveWeights: { bing: 1, brave: 1, duckduckgo: 1 },
      xArgs: { type: 'keyword', allowed_x_handles: ['alice'] },
    });
    expect(merged.results.map((row) => row.url)).toEqual(['https://example.com/page']);
    expect(merged.contributionWeights).toEqual({ brave: 1 });
    expect(merged.results[0].engineRanks).toEqual({ brave: 1 });
  });
  it('CR17 final mixed contribution weights reflect domain filtering and result limits', async () => {
    const xResult: XSearchOutcome = {
      items: normalizePosts([
        { url: URL, text: 'X evidence', engines: ['x-official'], engineRanks: { 'x-official': 7 } },
      ]),
      results: 1,
      via: 'official',
      credential: 'api-key',
      officialRoute: 'xai:api.x.ai',
      tookMs: 1,
      retrievedAt: '2026-10-20T00:00:00Z',
      cacheHit: false,
      warnings: [],
      partial: {},
    };
    const handler = createWebSearchHandler({
      loadConfig: () => config(),
      xSearch: async () => xResult,
      gate: new EngineGate(0),
    });
    const out = await handler(
      ctx({ query: 'research', source: 'web+x', includeDomains: ['example.com'], limit: 1 }),
    );
    expect(out.metadata?.hits).toEqual([
      expect.objectContaining({ url: 'https://example.com/research' }),
    ]);
    expect(out.metadata?.contributionWeights).toEqual({ bing: expect.any(Number) });
    expect((out.metadata?.contributionWeights as Record<string, number>).bing).toBeGreaterThan(0);
  });
  it('CR18 rejects Linux basic_text encryption and decrypt without touching storage', () => {
    const storage = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'basic_text' as const,
      encryptString: vi.fn((v: string) => Buffer.from(`v10${v}`)),
      decryptString: vi.fn((v: Buffer) => v.toString().slice(3)),
    };
    const codec = createStrictXSecretCodec(storage, 'linux');
    expect(() => codec.encrypt('secret')).toThrow(/\[VAULT_WEAK_OS_BACKEND\].*明文/);
    expect(() => codec.decrypt(Buffer.from('v10secret').toString('base64'))).toThrow(
      /\[VAULT_WEAK_OS_BACKEND\].*明文/,
    );
    expect(storage.encryptString).not.toHaveBeenCalled();
    expect(storage.decryptString).not.toHaveBeenCalled();
  });
  it.each(['win32', 'darwin', 'linux'] as const)(
    'CR18 retains encrypted round trips with a usable %s backend',
    (platform) => {
      const backend = vi.fn(() => 'gnome_libsecret' as const);
      const codec = createStrictXSecretCodec(
        {
          isEncryptionAvailable: () => true,
          getSelectedStorageBackend: backend,
          encryptString: (v) => Buffer.from(`v10${v}`),
          decryptString: (v) => v.toString().slice(3),
        },
        platform,
      );
      expect(codec.decrypt(codec.encrypt('secret'))).toBe('secret');
      expect(backend.mock.calls.length).toBe(platform === 'linux' ? 2 : 0);
    },
  );
  it('CR19 mixed fusion retains verified publication date, known status and freshness scoring', () => {
    const date = new Date(Date.now() - 86_400_000).toISOString();
    const posts = normalizePosts([
      {
        url: 'https://x.com/alice/status/123',
        text: 'Research',
        created_at: date,
        engines: ['x-official'],
        engineRanks: { 'x-official': 1 },
        metadataTrust: { date: 'platform' },
      },
    ]);
    const opts = {
      query: 'research',
      recency: 'week' as const,
      effectiveWeights: {},
      xArgs: { type: 'keyword' as const },
    };
    const known = mergeCommunityResults([], posts, opts).results[0];
    const unknown = mergeCommunityResults(
      [],
      posts.map((post) => ({ ...post, created_at: undefined, metadataTrust: {} })),
      opts,
    ).results[0];
    expect(known.published).toBe(date.slice(0, 10));
    expect(known.dateStatus).toBe('known');
    expect(known.score).toBeGreaterThan(unknown.score);
  });
  it.each(['stalled', 'oversized'])(
    'CR20 auth headers trigger one refresh while canceling an unread %s 401 body',
    async (variant) => {
      let responses = 0;
      const canceled = vi.fn();
      let cfg = config({
        xAuthMode: 'grok',
        xModel: 'm',
        grokClientVersion: '1',
        grokSessionEncrypted: encoded(sessionEntry()),
      });
      sessionFetch.mockImplementation(async (url: string) => {
        if (url.includes('/responses')) {
          if (responses++ === 0)
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('private-error-must-not-appear'));
                },
                cancel: canceled,
              }),
              {
                status: 401,
                headers:
                  variant === 'oversized' ? { 'content-length': String(3 * 1024 * 1024) } : {},
              },
            );
          return json(hosted());
        }
        if (url.includes('/oauth2/token'))
          return json({ access_token: 'valid-rotated-access-token', expires_in: 300 });
        return network(url);
      });
      const out = await runXSearch(
        { type: 'thread', post_id: ID },
        {
          loadConfig: () => cfg,
          saveConfig: (value) => {
            cfg = value;
          },
          cache: cache(),
          gate: new EngineGate(0),
        },
      );
      expect(out.refreshed).toBe(true);
      expect(responses).toBe(2);
      expect(canceled).toHaveBeenCalledTimes(1);
      expect(out.officialAttempts?.map((attempt) => attempt.httpStatus)).toEqual([401, 200]);
      expect(JSON.stringify(out)).not.toContain('private-error');
      expect(
        sessionFetch.mock.calls.filter(([url]) => String(url).includes('/oauth2/token')),
      ).toHaveLength(1);
    },
  );
  it('CR20 leaves the default body cap intact for non-opted error responses', async () => {
    sessionFetch.mockResolvedValue(
      new Response('private', {
        status: 401,
        headers: { 'content-length': String(3 * 1024 * 1024) },
      }),
    );
    await expect(
      searchBoostHttp(
        createSearchBoostRunBounds({ gate: new EngineGate(0) }),
        'https://api.x.ai/v1/responses',
      ),
    ).rejects.toThrow();
  });
  it('CR21 malformed guest profiles trigger actual indexed fallback without platform trust', async () => {
    expect(parseUser({ __typename: 'UserUnavailable', reason: 'Tombstone' })).toBeNull();
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('UserByScreenName')
        ? json({ data: { user: { result: { __typename: 'UserUnavailable' } } } })
        : url.includes('bing.com')
          ? new Response(
              '<ol id="b_results"><li class="b_algo"><h2><a href="https://x.com/alice">Alice profile</a></h2><p>Indexed</p></li></ol>',
            )
          : network(url),
    );
    const out = await runXSearch(
      { type: 'user', username: 'alice' },
      { loadConfig: () => config(), cache: cache(), gate: new EngineGate(0) },
    );
    expect(out.anonymousRoute).toBe('engines');
    expect(out.results).toBe(0);
    expect(out.note).toContain('missing metadata');
    expect(sessionFetch.mock.calls.some(([url]) => String(url).includes('bing.com'))).toBe(true);
    expect(sessionFetch.mock.calls.some(([url]) => String(url).includes('UserTweets'))).toBe(false);
  });
  it('CR22 distinguishes default genuine empty discovery from all-failed and exhausted budget', async () => {
    sessionFetch.mockImplementation(
      async () =>
        new Response(
          '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/ordinary">Ordinary page</a></h2><p>No X match</p></li></ol>',
        ),
    );
    const empty = await runXSearch(
      { type: 'keyword', query: 'empty' },
      { loadConfig: () => config(), cache: cache(), gate: new EngineGate(0) },
    );
    expect(empty.discovery?.status).toBe('success');
    expect(empty.partial.fallback).toBeUndefined();
    sessionFetch.mockImplementation(async () => json({ code: 0, data: { results: [] } }));
    const zero = await runXSearch(
      { type: 'keyword', query: 'zero' },
      {
        loadConfig: () => config({ engineOrder: ['anysearch'] }),
        cache: cache(),
        gate: new EngineGate(0),
      },
    );
    expect(zero.discovery?.status).toBe('success');
    expect(zero.results).toBe(0);
    expect(zero.partial.fallback).toBeUndefined();
    expect(
      sessionFetch.mock.calls.every(([, init]) => !new Headers(init.headers).has('authorization')),
    ).toBe(true);
    sessionFetch.mockResolvedValue(json({}, 503));
    const failed = await runXSearch(
      { type: 'keyword', query: 'failed' },
      { loadConfig: () => config(), cache: cache(), gate: new EngineGate(0) },
    );
    expect(failed.discovery?.status).toBe('failed');
    expect(failed.discovery?.failures).toEqual([expect.objectContaining({ engine: 'bing' })]);
    expect(failed.partial.fallback).toBeTruthy();
    const budget = await runXSearch(
      { type: 'keyword', query: 'budget' },
      { loadConfig: () => config(), cache: cache(), gate: new EngineGate(0), httpBudget: 0 },
    );
    expect(budget.discovery?.status).toBe('budget');
    expect(budget.discovery?.unattempted).toContain('bing');
    expect(budget.partial.fallback).toBeTruthy();
  });
  it('CR22 preserves default partial engine success and original failures beside retained rows', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('duckduckgo.com') ? json({}, 503) : network(url),
    );
    const out = await runXSearch(
      { type: 'keyword', query: 'research' },
      {
        loadConfig: () => config({ engineOrder: ['ddg', 'bing'] }),
        cache: cache(),
        gate: new EngineGate(0),
      },
    );
    expect(out.results).toBe(1);
    expect(out.discovery?.status).toBe('partial');
    expect(out.partial.fallback).toBeTruthy();
    expect(out.discovery?.failures).toEqual([expect.objectContaining({ engine: 'ddg' })]);
  });
  it.each(['partial', 'budget', 'cancelled'] as const)(
    'CR22 carries injected discovery %s with warnings and unattempted metadata',
    async (status) => {
      const discovery: XDiscoveryState = {
        status,
        warnings: ['Partial query variants'],
        unattempted: status === 'budget' ? ['bing'] : [],
        failures: [],
      };
      const c = cache();
      const out = await runXSearch(
        { type: 'keyword', query: 'research' },
        {
          loadConfig: () => config(),
          cache: c,
          gate: new EngineGate(0),
          webSearch: async () => ({
            ...discovery,
            hits: status === 'cancelled' ? [] : [{ url: URL, title: 'Indexed' }],
          }),
        },
      );
      expect(out.discovery).toEqual(discovery);
      expect(out.warnings).toContain('Partial query variants');
      expect(out.partial.fallback).toBeTruthy();
      expect(c.size).toBe(0);
    },
  );
  it.each(['entitlement', 'missing-output', 'malformed-output', 'empty-output'])(
    'CR23 preserves safe usage and generation status from hosted %s into anonymous fallback',
    async (variant) => {
      const output =
        variant === 'entitlement'
          ? [{ type: 'message', content: [{ type: 'output_text', text: 'Subscription required' }] }]
          : variant === 'malformed-output'
            ? 'malformed'
            : variant === 'empty-output'
              ? [{ type: 'message', content: [{ type: 'output_text', text: '[]' }] }]
              : [];
      sessionFetch.mockImplementation(async (url: string) =>
        url.includes('/responses')
          ? json(
              hosted({
                status: 'incomplete',
                output,
                usage: {
                  input_tokens: 3,
                  output_tokens: -2,
                  server_side_tool_usage_details: { x_search_calls: 1, private: 'do-not-echo' },
                },
              }),
            )
          : network(url),
      );
      const c = cache();
      const out = await runXSearch(
        { type: 'thread', post_id: ID },
        { loadConfig: authenticatedConfig, cache: c, gate: new EngineGate(0) },
      );
      expect(out.results).toBe(1);
      expect(out.usage).toEqual({
        input_tokens: 3,
        server_side_tool_usage_details: { x_search_calls: 1 },
      });
      expect(out.officialAttempts).toEqual([
        expect.objectContaining({
          credential: 'api-key',
          route: 'xai:api.x.ai',
          model: 'm',
          status: 'incomplete',
          httpStatus: 200,
          usage: out.usage,
        }),
      ]);
      expect(out.partial.official).toBeTruthy();
      expect(out.warnings.join(' ')).toContain('incomplete');
      expect(c.size).toBe(0);
      if (variant !== 'empty-output') {
        expect(out.via).toBe('anonymous');
        expect(out.credential).toBe('anonymous');
      }
      expect(JSON.stringify(out)).not.toContain('do-not-echo');
    },
  );
  it('CR23 leaves unreported state and usage unknown while retaining the actual failed route attempt', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/responses') ? new Response('invalid-json') : network(url),
    );
    const out = await runXSearch(
      { type: 'thread', post_id: ID },
      { loadConfig: authenticatedConfig, cache: cache(), gate: new EngineGate(0) },
    );
    expect(out.officialAttempts).toEqual([
      { credential: 'api-key', route: 'xai:api.x.ai', model: 'm', httpStatus: 200 },
    ]);
    expect(out.usage).toBeUndefined();
    expect(out.credential).toBe('anonymous');
  });
  it('CR23 does not invent a generation status when a structured provider response omits it', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/responses')
        ? json(hosted({ status: undefined, usage: { total_tokens: 6 } }))
        : network(url),
    );
    const c = cache();
    const out = await runXSearch(
      { type: 'thread', post_id: ID },
      { loadConfig: authenticatedConfig, cache: c, gate: new EngineGate(0) },
    );
    expect(out.officialAttempts?.[0].status).toBeUndefined();
    expect(out.usage).toEqual({ total_tokens: 6 });
    expect(out.partial.official).toContain('未确认');
    expect(c.size).toBe(0);
  });
  it('CR23 leaves a non-string provider generation status unknown without coercion', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/responses')
        ? json(hosted({ status: ['completed'], usage: { total_tokens: 6 } }))
        : network(url),
    );
    const c = cache();
    const out = await runXSearch(
      { type: 'thread', post_id: ID },
      { loadConfig: authenticatedConfig, cache: c, gate: new EngineGate(0) },
    );
    expect(out.officialAttempts?.[0].status).toBeUndefined();
    expect(out.usage).toEqual({ total_tokens: 6 });
    expect(out.partial.official).toContain('未确认');
    expect(c.size).toBe(0);
  });
  it('CR23 retains already reported usage when the anonymous branch later hits the run deadline', async () => {
    // 无限挂起体必须**强引用 controller**：孤儿 ReadableStream（无人持 controller）
    // 会被运行时 GC 终结（Node 24/undici 实测，负载相关偶发）→ 匿名分支提前以流
    // 终止收场、走不到 run deadline → timedOut 断言翻车（r4d 全量实录）。持引用
    // 保证读侧稳定挂到 groupDeadlineMs 截止（2026-10-20 依赖现代化）。
    let heldController!: ReadableStreamDefaultController<Uint8Array>;
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/responses')
        ? json(hosted({ status: 'incomplete', output: [], usage: { input_tokens: 5 } }))
        : new Response(
            new ReadableStream({
              start(controller) {
                heldController = controller; /* no body chunks, never closes */
              },
            }),
          ),
    );
    const out = await runXSearch(
      { type: 'thread', post_id: ID },
      {
        loadConfig: authenticatedConfig,
        cache: cache(),
        gate: new EngineGate(0),
        groupDeadlineMs: 1000,
      },
    );
    expect(out.timedOut).toBe(true);
    expect(out.cancelled).toBe(true);
    expect(out.usage).toEqual({ input_tokens: 5 });
    expect(out.officialAttempts?.[0]).toMatchObject({
      status: 'incomplete',
      route: 'xai:api.x.ai',
      credential: 'api-key',
    });
  });
});
