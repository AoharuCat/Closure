/** Offline default-wiring tests: real handler -> runner -> bounded transport ->
 * netFetch -> mocked Electron research Session. DNS alone is fixture-pinned;
 * guards/redirect/body/abort logic are production code, not safety mocks. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ONLINE_IMPORT_MAX_TEXT_CHARS, type SearchConfig } from '@closure/shared-contracts';
import { registerBuiltinTools } from '../../../agent/src/tool/builtin';
import { registry } from '../../../agent/src/tool/registry';
import { setExecuteToolFn } from '../../../agent/src/tool/remote';

const { sessionFetch, partition, state } = vi.hoisted(() => ({
  sessionFetch: vi.fn(),
  partition: vi.fn(),
  state: {
    config: {
      searxngLocalhostProbe: false,
      redditArchiveEnabled: true,
      engineOrder: ['bing'],
    } as SearchConfig,
    proxy: 'DIRECT',
    privateDns: false,
    dnsWait: null as null | Promise<{ address: string; family: number }[]>,
  },
}));
vi.mock('electron', () => ({
  session: {
    fromPartition: (...args: unknown[]) => {
      partition(...args);
      return {
        fetch: sessionFetch,
        resolveProxy: async () => state.proxy,
        cookies: { get: async () => [] },
        webRequest: { onBeforeRequest: vi.fn() },
      };
    },
  },
  BrowserWindow: vi.fn(),
  app: { getPath: () => 'unused-reddit-fixture' },
}));
vi.mock('node:dns/promises', () => ({
  lookup: async () =>
    state.dnsWait ?? [{ address: state.privateDns ? '127.0.0.1' : '8.8.8.8', family: 4 }],
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  getModelDir: () => 'unused-reddit-fixture',
  encrypt: (s: string) => s,
  decrypt: (s: string) => s,
}));
vi.mock('@closure/media-research/research/searchConfig', async (original) => ({
  ...(await original<typeof import('@closure/media-research/research/searchConfig')>()),
  readSearchConfig: () => state.config,
}));

import {
  normalizeRedditId,
  redditPermalinkIdentity,
  normalizeArchivePost,
  normalizeArchiveComment,
  normalizeMoreNode,
  assembleRedditThread,
  REDDIT_MAX_ASSEMBLY_COMMENTS,
} from '@closure/media-research/research/searchBoostRedditModel';
import {
  rateResetDeadlineMs,
  resetRedditQueueForTest,
} from '@closure/media-research/research/searchBoostRedditArchive';
import {
  runRedditSearch,
  runRedditRead,
  resetRedditCachesForTest,
  renderRedditReadMarkdown,
  refreshRedditPostEvidence,
  walkRedditTree,
  REDDIT_TREE_VISIT_LIMIT,
  type RedditReadOutcome,
} from '@closure/media-research/research/searchBoostRedditRunner';
import { createSearchBoostRunBounds } from '@closure/media-research/research/searchBoostTransport';
import { resetSearchBoostFlightsForTest } from '@closure/media-research/research/searchBoostRunner';
import { __resetPageHostGateForTests } from '@closure/media-research/research/searchBoostPageService';
import { EngineGate } from '@closure/shell-core/research/netGuard';
import { createWebSearchHandler, webSearchHandler } from '../main/ipc/toolHandlers/searchHandlers';
import { createWebFetchHandler, webFetchHandler } from '../main/ipc/toolHandlers/fetchHandlers';
import { fetchOnlinePageAsMarkdown } from '../main/ipc/toolHandlers/onlineMaterial';

const URL_POST = 'https://www.reddit.com/r/esp32/comments/abc123/';
const URL_COMMENT = `${URL_POST}example/def456/`;
const CREATED = Date.parse('2026-10-10T10:00:00Z') / 1000;
const post = (extra: Record<string, unknown> = {}) => ({
  id: 'abc123',
  subreddit: 'esp32',
  title: 'Display research',
  selftext: 'Source body about display research. '.repeat(5),
  author: 'fixture',
  created_utc: CREATED,
  ...extra,
});
const comment = (extra: Record<string, unknown> = {}) => ({
  id: 'def456',
  link_id: 't3_abc123',
  parent_id: 't3_abc123',
  subreddit: 'esp32',
  body: 'A reply about display research. '.repeat(3),
  author: 'reply',
  created_utc: CREATED + 1,
  ...extra,
});
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ data }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
const cfg = () => state.config;
const deps = () => ({ loadConfig: cfg, gate: new EngineGate(0) });
const ctx = (params: Record<string, unknown>, abort = new AbortController().signal) => ({
  params,
  abort,
  projectDir: '/fixture',
  sessionId: 'r1',
});
async function settle<T>(promise: Promise<T>, ms = 9000): Promise<T> {
  await vi.advanceTimersByTimeAsync(ms);
  return promise;
}
const read = (extra: Parameters<typeof runRedditRead>[1] = {}) =>
  runRedditRead(URL_POST, { ...deps(), ...extra });
function network(url: string): Promise<Response> {
  if (url.includes('/api/posts/')) return Promise.resolve(json([post()]));
  if (url.includes('/api/comments/ids')) return Promise.resolve(json([comment()]));
  if (url.includes('/api/comments/tree'))
    return Promise.resolve(json([{ kind: 't1', data: comment() }]));
  if (url.includes('bing.com'))
    return Promise.resolve(
      new Response(
        `<ol id="b_results"><li class="b_algo"><h2><a href="${URL_POST}">Indexed display</a></h2><p>old snippet</p></li></ol>`,
      ),
    );
  if (url.includes('reddit.com'))
    return Promise.resolve(
      new Response('Ordinary webpage content. '.repeat(20), {
        headers: { 'content-type': 'text/plain' },
      }),
    );
  return Promise.resolve(json([], 503));
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-20T00:00:00Z'));
  state.config = { redditArchiveEnabled: true, engineOrder: ['bing'] };
  state.proxy = 'DIRECT';
  state.privateDns = false;
  state.dnsWait = null;
  sessionFetch.mockReset().mockImplementation(network);
  resetRedditQueueForTest();
  resetRedditCachesForTest();
  resetSearchBoostFlightsForTest();
  __resetPageHostGateForTests();
});
afterEach(() => {
  setExecuteToolFn(undefined);
  vi.useRealTimers();
});

function replyChain(length: number): unknown {
  let replies: unknown = '';
  for (let i = length - 1; i >= 0; i--) {
    const id = `c${i.toString(36).padStart(4, '0')}`;
    replies = {
      kind: 'Listing',
      data: {
        children: [
          {
            kind: 't1',
            data: comment({
              id,
              parent_id: i ? `t1_c${(i - 1).toString(36).padStart(4, '0')}` : 't3_abc123',
              replies,
            }),
          },
        ],
      },
    };
  }
  return replies;
}
function recordManyDeletions(): void {
  refreshRedditPostEvidence(normalizeArchivePost(post({ _meta: { was_deleted_later: true } }))!);
  for (let i = 0; i < 2048; i++)
    refreshRedditPostEvidence(
      normalizeArchivePost(
        post({ id: (10000 + i).toString(36), _meta: { was_deleted_later: true } }),
      )!,
    );
}

describe('Closure review repairs CR5–18', () => {
  it('CR5 traverses nested Listings once and preserves a later valid sibling', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/posts/')
        ? json([post()])
        : json([replyChain(12), { kind: 't1', data: comment({ id: 'sibling' }) }]),
    );
    const result = (await settle(read())) as RedditReadOutcome;
    expect(result.comments).toHaveLength(13);
    expect(result.comments.at(-1)!.id).toBe('sibling');
    expect(result.coverage.duplicates).toBe(0);
    expect(result.coverage.truncated).toBe(false);
  });
  it('CR6 sparse deep replies report their depth cutoff independently of the visible200 cap', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/posts/')
        ? json([post()])
        : json([replyChain(90), { kind: 't1', data: comment({ id: 'sibling' }) }]),
    );
    const result = (await settle(read({ commentLimit: 200 }))) as RedditReadOutcome;
    expect(result.comments.length).toBeLessThan(200);
    expect(result.comments.at(-1)!.id).toBe('sibling');
    expect(result.coverage.truncationReasons).toContain('traversal-depth');
    expect(result.coverage.truncated).toBe(true);
    expect(renderRedditReadMarkdown(result).content).toContain('traversal-depth');
  });
  it('CR6 visit work is bounded even for a broad array and reports unvisited evidence', () => {
    const walked = walkRedditTree(
      Array.from({ length: 10000 }, (_, i) => ({
        kind: 't1',
        data: comment({ id: `v${i.toString(36).padStart(4, '0')}` }),
      })),
    );
    expect(walked.visited).toBe(REDDIT_TREE_VISIT_LIMIT);
    expect(walked.rows.length).toBeLessThan(REDDIT_TREE_VISIT_LIMIT);
    expect(walked.truncationReasons).toEqual(['traversal-visits']);
  });
  it('CR7 bounds long flat graph inputs and memoizes deep ancestry without a timing benchmark', () => {
    const rows = Array.from(
      { length: REDDIT_MAX_ASSEMBLY_COMMENTS + 100 },
      (_, i) =>
        normalizeArchiveComment(
          comment({
            id: `g${i.toString(36).padStart(4, '0')}`,
            parent_id: i ? `t1_g${(i - 1).toString(36).padStart(4, '0')}` : 't3_abc123',
          }),
          'abc123',
        )!,
    );
    const assembled = assembleRedditThread(null, rows, []);
    expect(assembled.comments).toHaveLength(REDDIT_MAX_ASSEMBLY_COMMENTS);
    expect(assembled.comments.at(-1)!.depth).toBe(REDDIT_MAX_ASSEMBLY_COMMENTS - 1);
    expect(assembled.coverage).toMatchObject({
      cycles: 0,
      discardedComments: 100,
      truncated: true,
    });
    expect(assembled.coverage.truncationReasons).toContain('assembly-input-limit');
  });
  it.each(['read', 'fetch', 'material'])(
    'CR8 deadline returns recheck opt-out before %s publication',
    async (consumer) => {
      sessionFetch.mockImplementation(async (url: string) =>
        url.includes('/posts/') ? json([post()]) : new Promise<Response>(() => undefined),
      );
      const limited = { ...deps(), deadlineMs: 1500 };
      const pending =
        consumer === 'read'
          ? read(limited)
          : consumer === 'fetch'
            ? createWebFetchHandler({ loadConfig: cfg, redditDeps: limited })(
                ctx({ url: URL_POST }),
              )
            : fetchOnlinePageAsMarkdown(URL_POST, { redditDeps: limited });
      await vi.advanceTimersByTimeAsync(1100);
      expect(sessionFetch).toHaveBeenCalledTimes(2);
      state.config.redditArchiveEnabled = false;
      const result = await settle<unknown>(pending, 500);
      expect(JSON.stringify(result)).not.toContain('Source body');
      if (consumer === 'read')
        expect(result).toMatchObject({
          post: null,
          via: 'unavailable',
          stopReason: 'deadline',
          timedOut: true,
          unavailableReason: 'disabled',
        });
      if (consumer === 'fetch')
        expect(result).toMatchObject({
          metadata: { stopReason: 'deadline', timedOut: true, via: 'unavailable' },
        });
      if (consumer === 'material') expect(result).toMatchObject({ ok: false });
      expect(sessionFetch).toHaveBeenCalledTimes(2);
    },
  );
  it.each(['deadline', 'http'])(
    'CR8 %s partial returns apply newly observed tombstones',
    async (terminal) => {
      let release!: (response: Response) => void;
      sessionFetch.mockImplementation(async (url: string) =>
        url.includes('/posts/')
          ? json([post()])
          : new Promise<Response>((resolve) => {
              release = resolve;
            }),
      );
      const pending = read({ ...deps(), deadlineMs: 1500 });
      await vi.advanceTimersByTimeAsync(1100);
      refreshRedditPostEvidence(
        normalizeArchivePost(post({ _meta: { was_deleted_later: true } }))!,
      );
      if (terminal === 'http') release(json([], 503));
      const result = (await settle(pending, 500)) as RedditReadOutcome;
      expect(result.post).toMatchObject({ text: '', author: null });
      expect(result.stopReason).toBe(terminal);
      expect(result.coverage.partial).toBe(true);
      expect(renderRedditReadMarkdown(result).content).not.toContain('Source body');
    },
  );
  it('CR9 saturation preserves cached ordinary search/page/material suppression without claiming unknown items deleted', async () => {
    state.config.redditArchiveEnabled = false;
    const search = createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) });
    expect((await settle(search(ctx({ query: 'display' })))).output).toContain('old snippet');
    const unknown = 'https://www.reddit.com/r/esp32/comments/unknown/';
    expect(
      (await settle(createWebFetchHandler({ loadConfig: cfg })(ctx({ url: unknown })))).output,
    ).toContain('Ordinary webpage');
    recordManyDeletions();
    const cachedSearch = await search(ctx({ query: 'display' }));
    expect(cachedSearch.output).not.toContain('old snippet');
    expect(cachedSearch.output).toContain('未知');
    const calls = sessionFetch.mock.calls.length;
    const fetching = await createWebFetchHandler({ loadConfig: cfg })(ctx({ url: unknown }));
    expect(fetching.output).toContain('不代表该内容已删除');
    expect(fetching.output).not.toContain('Ordinary webpage');
    const material = await fetchOnlinePageAsMarkdown(unknown, { redditDeps: deps() });
    expect(material).toMatchObject({ ok: false });
    expect(sessionFetch).toHaveBeenCalledTimes(calls);
  });
  it('CR9 saturation suppresses already in-flight archive and ordinary page responses', async () => {
    let releaseArchive!: (response: Response) => void;
    let releasePage!: (response: Response) => void;
    sessionFetch.mockImplementation(
      async (url: string) =>
        new Promise<Response>((resolve) => {
          if (url.includes('/api/')) releaseArchive = resolve;
          else releasePage = resolve;
        }),
    );
    const oldRead = read();
    await vi.advanceTimersByTimeAsync(10);
    state.config.redditArchiveEnabled = false;
    const oldPage = fetchOnlinePageAsMarkdown(`${URL_POST}pending/`, { redditDeps: deps() });
    await vi.advanceTimersByTimeAsync(10);
    recordManyDeletions();
    state.config.redditArchiveEnabled = true;
    releaseArchive(json([post()]));
    releasePage(
      new Response('Old body that must never return. '.repeat(20), {
        headers: { 'content-type': 'text/plain' },
      }),
    );
    const [archive, page] = await settle(Promise.all([oldRead, oldPage]), 50);
    expect(archive).toMatchObject({
      post: null,
      via: 'unavailable',
      unavailableReason: 'deletion-capacity',
    });
    expect(page).toMatchObject({ ok: false });
    expect(JSON.stringify([archive, page])).not.toContain('Old body');
  });
  it('CR10 whole comment-page reads consult the post tombstone while archive comments retain their own body', async () => {
    refreshRedditPostEvidence(normalizeArchivePost(post({ _meta: { was_deleted_later: true } }))!);
    state.config.redditArchiveEnabled = false;
    const fetch = await createWebFetchHandler({ loadConfig: cfg })(ctx({ url: URL_COMMENT }));
    const material = await fetchOnlinePageAsMarkdown(URL_COMMENT, { redditDeps: deps() });
    expect(fetch.output).toContain('删除标记');
    expect(material).toMatchObject({ ok: false });
    expect(sessionFetch).not.toHaveBeenCalled();
    state.config.redditArchiveEnabled = true;
    const archived = (await settle(runRedditRead(URL_COMMENT, deps()))) as RedditReadOutcome;
    expect(archived.post!.text).toBe('');
    expect(archived.comments[0]!.text).toContain('A reply');
  });
  it('CR11 mixed ranking retains relevant Web evidence despite a full archive sample and aligns contributor details', async () => {
    sessionFetch.mockImplementation(async (url: string) => {
      if (url.includes('/posts/search'))
        return json(
          Array.from({ length: 10 }, (_, i) =>
            post({ id: `mix${i}`, title: 'Unrelated topic', selftext: 'Other material.' }),
          ),
        );
      if (url.includes('bing.com'))
        return new Response(
          '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/display">Display research evidence</a></h2><p>Display research facts</p></li></ol>',
        );
      return json([]);
    });
    const out = await settle(
      createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
        ctx({ source: 'web+reddit', query: 'display research', subreddits: ['esp32'], limit: 5 }),
      ),
    );
    const hits = out.metadata!.hits as { url: string; engines: string[] }[];
    expect(hits.length).toBeGreaterThan(1);
    expect(hits.length).toBeLessThanOrEqual(5);
    expect(hits.some((h) => h.url === 'https://example.com/display')).toBe(true);
    const retained = new Set(hits.flatMap((hit) => hit.engines));
    expect(Object.keys(out.metadata!.contributionWeights as object).sort()).toEqual(
      [...retained].sort(),
    );
    const reddit = out.metadata!.reddit as { items: { url: string }[] };
    expect(reddit.items.every((p) => hits.some((h) => h.url === p.url))).toBe(true);
    expect(reddit.items.length).toBeLessThan(5);
  });
  it('CR11 a Reddit-only sample keeps its full requested limit without a mixed-domain quota', async () => {
    sessionFetch.mockResolvedValue(
      json(Array.from({ length: 5 }, (_, i) => post({ id: `solo${i}` }))),
    );
    const out = await settle(
      createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
        ctx({ source: 'reddit', query: 'display', subreddits: ['esp32'], limit: 5 }),
      ),
    );
    expect(out.metadata!.count).toBe(5);
    expect(Object.keys(out.metadata!.contributionWeights as object)).toEqual(['reddit-archive']);
  });
  it('CR12 validates subreddit as well as IDs in provider comment permalinks', () => {
    const wrong = normalizeArchiveComment(
      comment({ permalink: '/r/wrong/comments/abc123/title/def456/' }),
      'abc123',
    )!;
    expect(wrong.url).toBe(`${URL_POST}comment/def456/`);
    const right = normalizeArchiveComment(
      comment({ permalink: '/r/esp32/comments/abc123/title/def456/' }),
      'abc123',
    )!;
    expect(right.url).toContain('/title/def456/');
  });
  it.each([undefined, 't3_abc123'])(
    'CR13 rejects foreign t3 more parent before expansion (link=%s)',
    async (link_id) => {
      sessionFetch.mockImplementation(async (url: string) =>
        url.includes('/posts/')
          ? json([post()])
          : json([
              { kind: 'more', data: { parent_id: 't3_other', link_id, children: ['def456'] } },
            ]),
      );
      const out = (await settle(read())) as RedditReadOutcome;
      expect(out.expansionRequests).toBe(0);
      expect(out.coverage.malformed).toBe(1);
      expect(sessionFetch).toHaveBeenCalledTimes(2);
    },
  );
  it.each(['def456', 'cycle'])(
    'CR14 rejected cycles cannot block a useful collapsed ID lookup (%s)',
    async (childId) => {
      sessionFetch.mockImplementation(async (url: string) =>
        url.includes('/posts/')
          ? json([post()])
          : url.includes('/comments/tree')
            ? json([
                { kind: 't1', data: comment({ id: 'cycle', parent_id: 't1_cycle' }) },
                { kind: 'more', data: { children: [childId] } },
              ])
            : json([comment({ id: childId })]),
      );
      const out = (await settle(read({ commentLimit: 1 }))) as RedditReadOutcome;
      expect(out.expansionRequests).toBe(1);
      expect(out.comments.map((c) => c.id)).toEqual([childId]);
      expect(out.coverage.cycles).toBe(childId === 'cycle' ? 0 : 1);
      expect(out.coverage.cycleObservations).toBe(1);
    },
  );
  it.each(['x-ratelimit-reset-at', 'x-ratelimit-reset', 'retry-after'])(
    'CR15 malformed finite reset in %s cannot poison subsequent requests',
    async (header) => {
      expect(
        rateResetDeadlineMs(new Headers({ [header]: '99999999999999999999999' }), Date.now()),
      ).toBeNull();
      sessionFetch.mockResolvedValueOnce(json([], 429, { [header]: '99999999999999999999999' }));
      expect(
        (await settle(runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps())))
          .stopReason,
      ).toBe('rate');
      expect(
        (await settle(runRedditSearch({ query: 'research', subreddits: ['esp32'] }, deps()))).items,
      ).toHaveLength(1);
      expect(sessionFetch).toHaveBeenCalledTimes(2);
    },
  );
  it.each([1, 2])(
    'CR16 actual discarded rows, not an exactly sized sample, control truncation (%s rows)',
    async (count) => {
      sessionFetch.mockImplementation(async (url: string) =>
        url.includes('/posts/')
          ? json([post()])
          : json(
              Array.from({ length: count }, (_, i) => ({
                kind: 't1',
                data: comment({ id: `exact${i}` }),
              })),
            ),
      );
      const out = (await settle(read({ commentLimit: 1 }))) as RedditReadOutcome;
      expect(out.coverage.truncated).toBe(count > 1);
      expect(out.coverage.partial).toBe(true);
      expect(out.coverage.discardedComments).toBe(count - 1);
      expect(out.coverage.truncationReasons).toEqual(count > 1 ? ['comment-limit'] : []);
    },
  );
  it('CR17 off-mode explicit Reddit fallback rejects outside or unknown subreddit evidence', async () => {
    state.config.redditArchiveEnabled = false;
    sessionFetch.mockResolvedValue(
      new Response(
        '<ol id="b_results">' +
          [URL_POST, 'https://reddit.com/r/other/comments/other1/', 'https://reddit.com/unknown']
            .map(
              (url) =>
                `<li class="b_algo"><h2><a href="${url}">display</a></h2><p>ordinary index</p></li>`,
            )
            .join('') +
          '</ol>',
      ),
    );
    const out = await settle(
      createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
        ctx({ source: 'reddit', query: 'display', subreddits: ['r/ESP32'] }),
      ),
    );
    expect((out.metadata!.hits as { url: string }[]).map((h) => h.url)).toEqual([URL_POST]);
    expect(out.metadata!.webFallback).toMatchObject({ scopeRejected: 2 });
    expect(out.output).toContain('已省略');
    expect(sessionFetch.mock.calls.every((c) => !c[0].includes('/api/'))).toBe(true);
  });
  it('CR18 off-mode explicit date filters reject unknown dates with a partial explanation', async () => {
    state.config.redditArchiveEnabled = false;
    const out = await settle(
      createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
        ctx({ source: 'reddit', query: 'display', fromDate: '2026-10-01', toDate: '2026-10-19' }),
      ),
    );
    expect(out.metadata!.count).toBe(0);
    expect(out.metadata!.webFallback).toMatchObject({ dateUnknown: 1, partial: true });
    expect(out.output).toContain('无法验证日期过滤');
    expect(sessionFetch.mock.calls.every((c) => !c[0].includes('/api/'))).toBe(true);
  });
  it('CR18 verified index dates honor the inclusive start and exclusive UTC end', async () => {
    state.config.redditArchiveEnabled = false;
    const dates = ['2026-09-30', '2026-10-01', '2026-10-18', '2026-10-19'];
    sessionFetch.mockResolvedValue(
      new Response(
        '<ol id="b_results">' +
          dates
            .map(
              (date, i) =>
                `<li class="b_algo"><h2><a href="https://reddit.com/r/esp32/comments/date${i}/">display ${i}</a></h2><span class="news_dt">${date}</span><p>index evidence</p></li>`,
            )
            .join('') +
          '</ol>',
      ),
    );
    const out = await settle(
      createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
        ctx({
          source: 'reddit',
          query: 'display',
          fromDate: '2026-10-01',
          toDate: '2026-10-19',
          subreddits: ['esp32'],
        }),
      ),
    );
    const hits = out.metadata!.hits as { url: string }[];
    expect(hits.map((h) => h.url).sort()).toEqual([
      'https://reddit.com/r/esp32/comments/date1/',
      'https://reddit.com/r/esp32/comments/date2/',
    ]);
    expect(out.metadata!.webFallback).toMatchObject({ dateRejected: 2, dateUnknown: 0 });
  });
  it('CR17–18 do not apply archive-only filters to the general Web branch of web+reddit', async () => {
    state.config.redditArchiveEnabled = false;
    sessionFetch.mockResolvedValue(
      new Response(
        '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/display">display</a></h2><p>no index date</p></li></ol>',
      ),
    );
    const out = await settle(
      createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
        ctx({
          source: 'web+reddit',
          query: 'display',
          fromDate: '2026-10-01',
          subreddits: ['esp32'],
        }),
      ),
    );
    expect((out.metadata!.hits as { url: string }[]).map((h) => h.url)).toEqual([
      'https://example.com/display',
    ]);
    expect(out.metadata!.webFallback).toBeUndefined();
  });
});

describe('Reddit identity and evidence contract', () => {
  it.each([
    'https://reddit.com.evil.test/r/esp32/comments/abc123/',
    'https://user@reddit.com/r/esp32/comments/abc123/',
    'https://reddit.com:444/r/esp32/comments/abc123/',
    'file://reddit.com/r/esp32/comments/abc123/',
    `${URL_POST}title/def456/extra`,
    `${URL_POST}title/bad!`,
    `${URL_POST}comment/`,
    'https://reddit.com/r/a/comments/abc123/',
    'https://reddit.com/r/esp32/comments/t1_abc123/',
  ])('rejects malformed/spoofed permalink %s', (url) => {
    expect(redditPermalinkIdentity(url)).toBeUndefined();
  });
  it.each(['reddit.com', 'www.reddit.com', 'old.reddit.com', 'np.reddit.com'])(
    'accepts exact host %s',
    (host) => {
      expect(
        redditPermalinkIdentity(`https://${host}/r/esp32/comments/abc123/title/def456/?context=3`),
      ).toMatchObject({ kind: 'comment', postId: 'abc123', commentId: 'def456' });
    },
  );
  it('validates typed IDs and comment parent/link relationships', () => {
    expect(normalizeRedditId('t3_ABC123', 'post')).toBe('abc123');
    expect(normalizeRedditId('t1_ABC123', 'post')).toBeUndefined();
    expect(normalizeArchiveComment(comment({ link_id: 't3_other' }), 'abc123')).toBeNull();
    expect(normalizeArchiveComment(comment({ parent_id: 't3_other' }), 'abc123')).toBeNull();
    expect(normalizeArchiveComment(comment({ parent_id: 'bad!' }), 'abc123')).toBeNull();
    expect(
      normalizeMoreNode(
        { kind: 'more', data: { link_id: 't3_other', children: ['def456'] } },
        'abc123',
      ),
    ).toBeNull();
  });
  it('keeps unknown times/counters unknown and archived observations separate', () => {
    const row = normalizeArchivePost(
      post({ retrieved_on: null, updated_on: CREATED + 3600, score: -2 }),
    )!;
    expect(row.archiveRetrievedAt).toBeNull();
    expect(row.archiveUpdatedAt).toContain('11:00:00');
    expect(row.numComments).toBeUndefined();
    expect(row.score).toBe(-2);
    expect(row.publishedAt).toContain('10:00:00');
    expect(
      normalizeArchivePost(post({ _meta: { retrieved_2nd_on: CREATED + 7200 } }))!.archiveUpdatedAt,
    ).toContain('12:00:00');
    expect(
      normalizeArchivePost(post({ num_comments: -1, upvote_ratio: 2 }))!.numComments,
    ).toBeUndefined();
  });
  it.each(['[deleted]', '[removed]'])('drops unavailable body %s before rendering', (body) => {
    const row = normalizeArchiveComment(comment({ body }), 'abc123')!;
    expect(row.text).toBe('');
    expect(row.author).toBe('reply');
    expect(Object.values(row.deletion).some(Boolean)).toBe(true);
  });
  it('separates deleted author from body and suppresses later-deleted content', () => {
    expect(normalizeArchivePost(post({ author: '[deleted]' }))!.text).toContain('Source');
    const row = normalizeArchivePost(post({ _meta: { was_deleted_later: true } }))!;
    expect(row.text).toBe('');
    expect(row.author).toBeNull();
    expect(row.title).toContain('删除');
    expect(row.deletion.authorDeleted).toBe(false);
    expect(row.deletion.deletedLater).toBe(true);
  });
  it('deduplicates, rejects complete cycles, computes depth and preserves missing parents', () => {
    const rows = [
      comment(),
      comment(),
      comment({ id: 'aaa111', parent_id: 't1_bbb222' }),
      comment({ id: 'bbb222', parent_id: 't1_aaa111' }),
      comment({ id: 'ccc333', parent_id: 't1_absent' }),
      comment({ id: 'ddd444', parent_id: 't1_def456' }),
    ].map((c) => normalizeArchiveComment(c, 'abc123')!);
    const out = assembleRedditThread(null, rows, []);
    expect(out.coverage).toMatchObject({
      returnedComments: 3,
      duplicates: 1,
      cycles: 2,
      missingParents: 1,
      partial: true,
    });
    expect(out.comments.find((c) => c.id === 'ddd444')!.depth).toBe(1);
    expect(out.comments.find((c) => c.id === 'ccc333')!.parentPresent).toBe(false);
  });
  it('pins the single MIT beta2 original without executing its home imports', () => {
    const bytes = readFileSync(
      new globalThis.URL(
        '../main/research/vendor/search-boost/upstream/reddit.mjs',
        import.meta.url,
      ),
    );
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      'b2c131f22e479fd0adf6f32eb138a47ac364351e974f9a0d841937b5de1b6571',
    );
  });
});

describe('Archive search, queue, cache and bounded failure', () => {
  it.each([{}, { redditArchiveEnabled: false }])(
    'default-off has no archive requests for search/read %j',
    async (settings) => {
      state.config = { ...settings };
      const a = await runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps());
      const b = await read();
      expect(a.via).toBe('unavailable');
      expect(b).toMatchObject({ via: 'unavailable', post: null });
      expect(sessionFetch).not.toHaveBeenCalled();
    },
  );
  it.each([
    { fromDate: '2026-02-30' },
    { toDate: 'garbage' },
    { subreddits: ['a'] },
    { subreddits: Array(6).fill('esp32') },
    { maxPages: 7 },
    { maxPages: NaN },
    { limit: 11 },
  ])('invalid request does not dispatch %j', async (extra) => {
    const out = await runRedditSearch(
      { query: 'display', subreddits: ['esp32'], ...extra },
      deps(),
    );
    expect(out.items).toEqual([]);
    expect(sessionFetch).not.toHaveBeenCalled();
  });
  it('uses scoped keyword/window/limit and preserves fetchedAt on deep-cloned cache hits', async () => {
    const req = {
      query: 'display',
      subreddits: ['r/ESP32'],
      fromDate: '2026-10-01',
      toDate: '2026-10-19',
    };
    const a = await settle(runRedditSearch(req, deps()));
    const url = new globalThis.URL(sessionFetch.mock.calls[0]![0]);
    expect(url.searchParams.get('title')).toBe('display');
    expect(url.searchParams.get('limit')).toBe('100');
    expect(a.scopes).toEqual(['esp32']);
    expect(a.items).toHaveLength(1);
    const calls = sessionFetch.mock.calls.length;
    const b = await runRedditSearch(req, deps());
    expect(b.cacheHit).toBe(true);
    expect(b.fetchedAt).toBe(a.fetchedAt);
    b.items[0]!.text = 'mutated';
    const c = await runRedditSearch(req, deps());
    expect(c.items[0]!.text).not.toBe('mutated');
    expect(sessionFetch).toHaveBeenCalledTimes(calls);
  });
  it('cache identity includes keyword, page budget, actual proxy context, and finite TTL', async () => {
    const req = { query: 'display', subreddits: ['esp32'] };
    await settle(runRedditSearch(req, deps()));
    const changed = await settle(runRedditSearch({ ...req, query: 'research' }, deps()));
    expect(changed.cacheHit).toBe(false);
    state.proxy = 'PROXY changed:8080';
    expect((await settle(runRedditSearch(req, deps()))).cacheHit).toBe(false);
    await vi.advanceTimersByTimeAsync(601_000);
    expect((await settle(runRedditSearch(req, deps()))).cacheHit).toBe(false);
  });
  it('unknown route or private response cannot enter the anonymous cache', async () => {
    state.proxy = '';
    const req = { query: 'display', subreddits: ['esp32'] };
    await settle(runRedditSearch(req, deps()));
    expect((await settle(runRedditSearch(req, deps()))).cacheHit).toBe(false);
    state.proxy = 'DIRECT';
    sessionFetch.mockImplementation(async () =>
      json([post()], 200, { 'cache-control': 'private' }),
    );
    await settle(runRedditSearch(req, deps()));
    expect((await settle(runRedditSearch(req, deps()))).cacheHit).toBe(false);
  });
  it('opt-out takes precedence over existing cache and queued requests', async () => {
    const req = { query: 'display', subreddits: ['esp32'] };
    await settle(runRedditSearch(req, deps()));
    state.config.redditArchiveEnabled = false;
    expect((await runRedditSearch(req, deps())).via).toBe('unavailable');
    state.config.redditArchiveEnabled = true;
    resetRedditCachesForTest();
    resetRedditQueueForTest();
    const a = runRedditSearch(req, deps());
    const b = runRedditSearch({ ...req, query: 'other' }, deps());
    await vi.advanceTimersByTimeAsync(50);
    state.config.redditArchiveEnabled = false;
    await settle(Promise.all([a, b]));
    expect(sessionFetch.mock.calls.filter((call) => call[0].includes('/api/')).length).toBe(2); // first warm read + first newly enabled call
  });
  it('shares one 1 request/s queue across independent operations', async () => {
    const starts: number[] = [];
    sessionFetch.mockImplementation(async () => {
      starts.push(Date.now());
      return json([post()]);
    });
    await settle(
      Promise.all([
        runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps()),
        runRedditSearch({ query: 'research', subreddits: ['esp32'] }, deps()),
      ]),
    );
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1000);
  });
  it('spaces physical Session requests across sequential queue admissions', async () => {
    const starts: number[] = [];
    sessionFetch.mockImplementation(async () => {
      starts.push(Date.now());
      return json([post()]);
    });
    const pending = Promise.all([
      runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps()),
      runRedditSearch({ query: 'research', subreddits: ['esp32'] }, deps()),
    ]);
    await settle(pending);
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1000);
  });
  it.each([
    ['x-ratelimit-reset', '2', 2000],
    ['x-ratelimit-reset-at', '1792454402000', 2000],
    ['x-ratelimit-reset-at', '1792454402', 2000],
  ])('normalizes reset units %s', (name, value, delta) => {
    expect(rateResetDeadlineMs(new Headers({ [name]: value }), Date.now())).toBe(
      Date.now() + delta,
    );
  });
  it('429 stops without evasion and propagates reset delay to other callers', async () => {
    sessionFetch.mockResolvedValueOnce(json([], 429, { 'x-ratelimit-reset': '60' }));
    const req = { query: 'display', subreddits: ['esp32'] };
    const a = await settle(runRedditSearch(req, deps()));
    expect(a.stopReason).toBe('rate');
    const b = await runRedditSearch({ ...req, query: 'other' }, deps());
    expect(b.stopReason).toBe('rate');
    expect(sessionFetch).toHaveBeenCalledTimes(1);
  });
  it.each([403, 422, 500])(
    'does not turn arbitrary HTTP %s into listing fallback',
    async (status) => {
      sessionFetch.mockResolvedValue(json({ error: 'ordinary validation error' }, status));
      const out = await settle(
        runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps()),
      );
      expect(out.fallbackReason).toBeUndefined();
      expect(sessionFetch).toHaveBeenCalledTimes(1);
    },
  );
  it('falls back once only on classified unsupported keyword and retains reason', async () => {
    sessionFetch.mockResolvedValueOnce(json({ error: 'unsupported query combination' }, 422));
    const out = await settle(runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps()));
    expect(out.via).toBe('archive-listing-fallback');
    expect(out.fallbackReason).toBeTruthy();
    expect(out.items).toHaveLength(1);
    expect(new globalThis.URL(sessionFetch.mock.calls[1]![0]).searchParams.has('title')).toBe(
      false,
    );
  });
  it('full pages use one total page budget, dedupe, and disclose equal-second loss', async () => {
    sessionFetch.mockImplementation(async () =>
      json(
        Array.from({ length: 100 }, (_, n) => post({ id: `abc${n.toString().padStart(3, '0')}` })),
      ),
    );
    const out = await settle(
      runRedditSearch({ query: 'display', subreddits: ['esp32'], maxPages: 2 }, deps()),
    );
    expect(out.pagesRequested).toBe(2);
    expect(out.collected).toBe(100);
    expect(out.items).toHaveLength(10);
    expect(out.boundaryNote).toContain('incomplete');
    expect(out.coverage).toBe('partial');
    expect(sessionFetch).toHaveBeenCalledTimes(2);
  });
  it('retains partial evidence after a subsequent page fails and does not cache it', async () => {
    sessionFetch
      .mockResolvedValueOnce(
        json(
          Array.from({ length: 100 }, (_, n) =>
            post({ id: `abc${n.toString().padStart(3, '0')}` }),
          ),
        ),
      )
      .mockResolvedValueOnce(json([], 500));
    const req = { query: 'display', subreddits: ['esp32'] };
    const out = await settle(runRedditSearch(req, deps()));
    expect(out.items).toHaveLength(10);
    expect(out.stopReason).toBe('http');
    expect((await settle(runRedditSearch(req, deps()))).cacheHit).toBe(false);
  });
  it('explicit empty and HTTP200 error envelopes remain honest', async () => {
    sessionFetch.mockResolvedValueOnce(json([]));
    const req = { query: 'display', subreddits: ['esp32'] };
    const empty = await settle(runRedditSearch(req, deps()));
    expect(empty.warnings.join()).toContain('不证明');
    sessionFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'service failure', data: [] })),
    );
    const error = await settle(runRedditSearch({ ...req, query: 'other' }, deps()));
    expect(error.stopReason).toBe('shape');
  });
  it('caller cancellation precedes cached reads and does not cancel another caller', async () => {
    const req = { query: 'display', subreddits: ['esp32'] };
    await settle(runRedditSearch(req, deps()));
    const c = new AbortController();
    c.abort();
    expect((await runRedditSearch(req, { ...deps(), signal: c.signal })).cancelled).toBe(true);
    resetRedditCachesForTest();
    const d = new AbortController();
    const a = runRedditSearch(req, { ...deps(), signal: d.signal });
    const b = runRedditSearch(req, deps());
    d.abort();
    const results = await settle(Promise.all([a, b]));
    expect(results[0].cancelled).toBe(true);
    expect(results[1].items).toHaveLength(1);
  });
  it('the shared physical budget cannot be borrowed from an independent cache', async () => {
    const bounds = createSearchBoostRunBounds({ httpBudget: 1, gate: new EngineGate(0) });
    const result = await settle(read({ bounds }));
    expect(result).toMatchObject({ post: { id: 'abc123' }, comments: [] });
    expect(bounds.httpBudget).toBe(0);
    expect(sessionFetch).toHaveBeenCalledTimes(1);
  });
});

describe('Default network boundary and product consumers', () => {
  it('actual registered remote tools forward Reddit search/read to the production handlers and Session', async () => {
    registerBuiltinTools();
    setExecuteToolFn(async (id, params, context) => {
      expect(['web_search', 'web_fetch']).toContain(id);
      return (id === 'web_search' ? webSearchHandler : webFetchHandler)({
        ...context,
        params: params as Record<string, unknown>,
      });
    });
    const toolContext = {
      sessionId: 'r1',
      projectPath: '/fixture',
      abort: new AbortController().signal,
    };
    const search = registry.get('web_search')!;
    const found = await settle(
      search.execute(
        search.parameters.parse({ query: 'display', source: 'reddit', subreddits: ['esp32'] }),
        toolContext,
      ),
    );
    expect(found.metadata?.count).toBe(1);
    const fetch = registry.get('web_fetch')!;
    const fetched = await settle(
      fetch.execute(fetch.parameters.parse({ url: URL_POST, redditComments: 1 }), toolContext),
    );
    expect(fetched.metadata?.kind).toBe('reddit-thread');
    expect(fetched.output).toContain('Source body');
  });
  it('consent withdrawal before queue admission prevents physical dispatch', async () => {
    state.config.redditArchiveEnabled = false;
    const out = await settle(runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps()));
    expect(out.items).toEqual([]);
    expect(sessionFetch).not.toHaveBeenCalled();
  });
  it('a stalled body/declared oversize and a late response both release their underlying streams', async () => {
    let oversizeCancelled = false;
    sessionFetch.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          cancel: () => {
            oversizeCancelled = true;
          },
        }),
        { headers: { 'content-length': '999999999' } },
      ),
    );
    await settle(runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps()));
    expect(oversizeCancelled).toBe(true);
    let resolve!: (r: Response) => void;
    let lateCancelled = false;
    sessionFetch.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const pending = runRedditSearch(
      { query: 'other', subreddits: ['esp32'] },
      { ...deps(), deadlineMs: 100 },
    );
    await settle(pending, 200);
    resolve(
      new Response(
        new ReadableStream({
          cancel: () => {
            lateCancelled = true;
          },
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(lateCancelled).toBe(true);
  });
  it('a late Session response whose cancel never settles cannot hold the caller or archive queue', async () => {
    let resolve!: (response: Response) => void;
    let cancelled = false;
    sessionFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((release) => {
          resolve = release;
        }),
    );
    const out = await settle(
      runRedditSearch({ query: 'late', subreddits: ['esp32'] }, { ...deps(), deadlineMs: 100 }),
      200,
    );
    expect(out.items).toEqual([]);
    resolve(
      new Response(
        new ReadableStream({
          cancel: () => {
            cancelled = true;
            return new Promise<void>(() => undefined);
          },
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelled).toBe(true);
    const next = await settle(runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps()));
    expect(next.items).toHaveLength(1);
    expect(sessionFetch).toHaveBeenCalledTimes(2);
  });
  it('read cancellation precedes cache and comment limits are validated before requests', async () => {
    await settle(read());
    const count = sessionFetch.mock.calls.length;
    const controller = new AbortController();
    controller.abort();
    expect(await read({ signal: controller.signal })).toMatchObject({
      cancelled: true,
      post: null,
    });
    for (const commentLimit of [0, 201, NaN])
      expect(await read({ commentLimit })).toMatchObject({ post: null });
    expect(sessionFetch).toHaveBeenCalledTimes(count);
  });
  it('a same-origin redirect is refused so it cannot bypass the shared physical-start queue', async () => {
    sessionFetch.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://arctic-shift.photon-reddit.com/another' },
      }),
    );
    await settle(read());
    expect(sessionFetch).toHaveBeenCalledTimes(1);
  });
  it('uses research partition + anonymous strict HTTPS transport for real search handler', async () => {
    const out = await settle(
      createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
        ctx({ source: 'reddit', query: 'display', subreddits: ['esp32'] }),
      ),
    );
    expect(out.metadata?.count).toBe(1);
    expect(out.output).toContain(URL_POST);
    expect(partition).toHaveBeenCalledWith('research', { cache: false });
    expect(sessionFetch.mock.calls[0]![1]).toMatchObject({
      credentials: 'omit',
      redirect: 'manual',
    });
  });
  it('default-off explicit reddit search preserves ordinary web-index mode with zero Arctic calls', async () => {
    state.config.redditArchiveEnabled = false;
    const out = await settle(
      createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
        ctx({ source: 'reddit', query: 'display' }),
      ),
    );
    expect(out.metadata?.count).toBe(1);
    expect(out.output).toContain('关闭');
    expect(out.metadata?.mode).toBe('sequential');
    expect(sessionFetch.mock.calls.every((c) => !c[0].includes('arctic-shift'))).toBe(true);
  });
  it('scope discovery and mixed search reach actual web and archive within one budget', async () => {
    const out = await settle(
      createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
        ctx({ source: 'web+reddit', query: 'display' }),
      ),
    );
    expect(out.metadata?.count).toBe(1);
    expect(out.output).toContain('Arctic');
    expect(sessionFetch.mock.calls.some((c) => c[0].includes('bing.com'))).toBe(true);
    expect(sessionFetch.mock.calls.some((c) => c[0].includes('/api/posts/search'))).toBe(true);
    expect(sessionFetch.mock.calls.length).toBeLessThanOrEqual(10);
  });
  it('domain exclusions apply to Reddit-only output', async () => {
    const out = await settle(
      createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
        ctx({
          source: 'reddit',
          query: 'display',
          subreddits: ['esp32'],
          excludeDomains: ['reddit.com'],
        }),
      ),
    );
    expect(out.metadata?.count).toBe(0);
    expect(out.output).not.toContain(URL_POST);
  });
  it.each(['foreign-redirect', 'opaque'])(
    'actual transport refuses %s without fallback',
    async (kind) => {
      if (kind === 'foreign-redirect')
        sessionFetch.mockResolvedValue(
          new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } }),
        );
      if (kind === 'opaque')
        sessionFetch.mockResolvedValue({
          status: 0,
          type: 'opaqueredirect',
          ok: false,
          headers: new Headers(),
          body: null,
        });
      const out = await settle(
        runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps()),
      );
      expect(out.items).toEqual([]);
      expect(sessionFetch.mock.calls.length).toBe(1);
    },
  );
  it.each(['headers', 'body', 'context'])(
    'whole-operation deadline covers stalled %s; no late success/cache',
    async (where) => {
      let cancelled = false;
      const extra: Parameters<typeof runRedditSearch>[1] = { ...deps(), deadlineMs: 100 };
      if (where === 'headers') sessionFetch.mockImplementation(() => new Promise(() => undefined));
      if (where === 'body')
        sessionFetch.mockResolvedValue(
          new Response(
            new ReadableStream({
              cancel: () => {
                cancelled = true;
              },
            }),
          ),
        );
      if (where === 'context') extra.contextToken = () => new Promise(() => undefined);
      const out = await settle(
        runRedditSearch({ query: 'display', subreddits: ['esp32'] }, extra),
        200,
      );
      expect(out.items).toEqual([]);
      expect(['deadline', 'abort', 'network']).toContain(out.stopReason);
      if (where === 'body') expect(cancelled).toBe(true);
    },
  );
  it.each(['length', 'stream'])('actual raw byte cap rejects oversized %s', async (mode) => {
    sessionFetch.mockResolvedValue(
      new Response(mode === 'stream' ? 'x'.repeat(2 * 1024 * 1024 + 1) : 'small', {
        headers: mode === 'length' ? { 'content-length': String(2 * 1024 * 1024 + 1) } : {},
      }),
    );
    const out = await settle(runRedditSearch({ query: 'display', subreddits: ['esp32'] }, deps()));
    expect(out.items).toEqual([]);
    expect(sessionFetch).toHaveBeenCalledTimes(1);
  });
  it('normalizes nested Listing/t1/more, expands IDs, rejects cross-thread rows and retains target permalink', async () => {
    sessionFetch.mockImplementation(async (url: string) => {
      if (url.includes('/posts/ids')) return json([post()]);
      if (url.includes('/comments/tree'))
        return json([
          {
            kind: 't1',
            data: comment({
              replies: {
                kind: 'Listing',
                data: {
                  children: [
                    { kind: 't1', data: comment({ id: 'ghi789', parent_id: 't1_def456' }) },
                    {
                      kind: 'more',
                      data: { parent_id: 't1_ghi789', children: ['jkl123'], count: 1 },
                    },
                  ],
                },
              },
            }),
          },
        ]);
      return json([
        comment({
          id: url.includes('jkl123') ? 'jkl123' : 'def456',
          parent_id: url.includes('jkl123') ? 't1_ghi789' : 't3_abc123',
        }),
        comment({ id: 'bad123', link_id: 't3_other' }),
      ]);
    });
    const result = (await settle(runRedditRead(URL_COMMENT, deps()))) as RedditReadOutcome;
    expect(result.url).toContain('comment/def456/');
    expect(result.comments.map((c) => c.id)).toEqual(['def456', 'ghi789', 'jkl123']);
    expect(result.expansionRequests).toBe(1);
    expect(result.coverage.malformed).toBeGreaterThan(0);
    expect(result.comments.every((c) => c.url.includes(c.id))).toBe(true);
    expect(renderRedditReadMarkdown(result).content).toContain('样本不等于完整讨论');
  });
  it('expansion respects comment limits, at most four requests, and honest collapsed counts', async () => {
    sessionFetch.mockImplementation(async (url: string) => {
      if (url.includes('/posts/ids')) return json([post()]);
      if (url.includes('/comments/tree'))
        return json([
          {
            kind: 'more',
            data: {
              children: Array.from({ length: 500 }, (_, n) => `id${n.toString().padStart(3, '0')}`),
              count: 999,
            },
          },
        ]);
      return json([]);
    });
    const result = (await settle(read({ commentLimit: 200 }))) as RedditReadOutcome;
    expect(result.expansionRequests).toBe(4);
    expect(sessionFetch).toHaveBeenCalledTimes(6);
    expect(result.coverage).toMatchObject({
      returnedComments: 0,
      collapsedComments: 500,
      partial: true,
    });
    expect(result.warnings.join()).toContain('未知');
  });
  it('never expands more once the requested comment cap has been reached', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/posts/')
        ? json([post()])
        : json([
            { kind: 't1', data: comment() },
            { kind: 'more', data: { children: ['ghi789'] } },
          ]),
    );
    const result = (await settle(read({ commentLimit: 1 }))) as RedditReadOutcome;
    expect(result.expansionRequests).toBe(0);
    expect(result.comments).toHaveLength(1);
  });
  it('later deletions invalidate older search/read caches and late records cannot resurrect body/identity', async () => {
    const req = { query: 'display', subreddits: ['esp32'] };
    await settle(runRedditSearch(req, deps()));
    await settle(read());
    state.proxy = 'PROXY recheck:8080';
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/posts/') ? json([post({ _meta: { was_deleted_later: true } })]) : json([]),
    );
    const deleted = (await settle(read())) as RedditReadOutcome;
    expect(deleted.post!.text).toBe('');
    state.proxy = 'DIRECT';
    sessionFetch.mockImplementation(network);
    const latest = (await settle(read())) as RedditReadOutcome;
    expect(latest.cacheHit).toBe(false);
    expect(latest.post!.text).toBe('');
    expect(latest.post!.author).toBeNull();
    const search = await settle(runRedditSearch(req, deps()));
    expect(search.items[0]!.text).toBe('');
    state.config.redditArchiveEnabled = false;
    const fetch = await createWebFetchHandler({ loadConfig: cfg })(ctx({ url: URL_POST }));
    expect(fetch.output).not.toContain('Source body');
  });
  it('mixed output rechecks deletion after its Web branch finishes', async () => {
    let releaseWeb!: (response: Response) => void;
    let deleted = false;
    sessionFetch.mockImplementation(async (url: string) => {
      if (url.includes('bing.com'))
        return new Promise<Response>((resolve) => {
          releaseWeb = resolve;
        });
      if (url.includes('/posts/'))
        return json([post(deleted ? { _meta: { was_deleted_later: true } } : {})]);
      return json([]);
    });
    const pending = createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
      ctx({ source: 'web+reddit', query: 'display', subreddits: ['esp32'] }),
    );
    await vi.advanceTimersByTimeAsync(50);
    deleted = true;
    await settle(read());
    releaseWeb(
      new Response(
        `<ol id="b_results"><li class="b_algo"><h2><a href="${URL_POST}">Indexed display</a></h2><p>old snippet</p></li></ol>`,
      ),
    );
    const result = await settle(pending, 50);
    expect(result.output).not.toContain('Source body');
    const reddit = result.metadata?.reddit as { items: { text: string; author: string | null }[] };
    expect(reddit.items[0]).toMatchObject({ text: '', author: null });
  });
  it('ordinary in-flight page and material reads cannot restore newly known deletions', async () => {
    state.config.redditArchiveEnabled = false;
    const releasePages: ((response: Response) => void)[] = [];
    sessionFetch.mockImplementation(async (url: string) => {
      if (url.includes('/posts/')) return json([post({ _meta: { was_deleted_later: true } })]);
      if (url.includes('/api/comments/')) return json([]);
      return new Promise<Response>((resolve) => {
        releasePages.push(resolve);
      });
    });
    const url = `${URL_POST}late-deletion/`;
    const fetching = createWebFetchHandler({ loadConfig: cfg })(ctx({ url }));
    const importing = fetchOnlinePageAsMarkdown(url, { redditDeps: deps() });
    await vi.advanceTimersByTimeAsync(50);
    expect(releasePages.length).toBeGreaterThan(0);
    state.config.redditArchiveEnabled = true;
    await settle(read());
    for (const release of releasePages)
      release(
        new Response('Old cached deleted body. '.repeat(20), {
          headers: { 'content-type': 'text/plain' },
        }),
      );
    const [fetch, material] = await settle(Promise.all([fetching, importing]), 50);
    expect(fetch.output).not.toContain('Old cached deleted body');
    expect(material).toMatchObject({ ok: false, error: 'empty-content' });
  });
  it('mixed output honors opt-out after archive completion while Web is pending', async () => {
    let releaseWeb!: (response: Response) => void;
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('bing.com')
        ? new Promise<Response>((resolve) => {
            releaseWeb = resolve;
          })
        : network(url),
    );
    const pending = createWebSearchHandler({ loadConfig: cfg, gate: new EngineGate(0) })(
      ctx({ source: 'web+reddit', query: 'display', subreddits: ['esp32'] }),
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(sessionFetch.mock.calls.some((call) => call[0].includes('/api/posts/search'))).toBe(
      true,
    );
    state.config.redditArchiveEnabled = false;
    releaseWeb(
      new Response(
        `<ol id="b_results"><li class="b_algo"><h2><a href="${URL_POST}">Indexed display</a></h2><p>ordinary snippet</p></li></ol>`,
      ),
    );
    const result = await settle(pending, 50);
    expect(result.output).not.toContain('Source body');
    expect(result.output).toContain('ordinary snippet');
    expect(result.metadata?.reddit).toMatchObject({
      items: [],
      via: 'unavailable',
      stopReason: 'disabled',
    });
  });
  it('web_fetch windows and material import consume the same complete body without focus narrowing', async () => {
    const body = 'display full body '.repeat(3000) + 'TAIL_EVIDENCE';
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/posts/') ? json([post({ selftext: body })]) : json([]),
    );
    const handler = createWebFetchHandler({ loadConfig: cfg, redditDeps: deps() });
    const first = await settle(handler(ctx({ url: URL_POST, maxChars: 1000 })));
    expect(first.metadata?.nextOffset).toBe(1000);
    expect(first.metadata?.sourceTotalChars).toBeGreaterThan(32_000);
    const calls = sessionFetch.mock.calls.length;
    const second = await handler(
      ctx({ url: URL_POST, maxChars: 1000, offset: first.metadata?.nextOffset }),
    );
    expect(second.metadata?.cacheHit).toBe(true);
    expect(sessionFetch).toHaveBeenCalledTimes(calls);
    const material = await fetchOnlinePageAsMarkdown(URL_POST, { redditDeps: deps() });
    expect(material).toMatchObject({ ok: true, finalUrl: URL_POST });
    if (material.ok) {
      expect(material.content).toContain('TAIL_EVIDENCE');
      expect(material.content).toContain('归档');
      expect(material.originalChars).toBeGreaterThan(32_000);
    }
  });
  it('material storage caps the total and rejects empty/deleted bodies before metadata', async () => {
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/posts/')
        ? json([post({ selftext: 'a'.repeat(ONLINE_IMPORT_MAX_TEXT_CHARS + 1000) })])
        : json([]),
    );
    const material = await settle(fetchOnlinePageAsMarkdown(URL_POST, { redditDeps: deps() }));
    expect(material).toMatchObject({ ok: true, truncated: true });
    if (material.ok)
      expect(material.content.length).toBeLessThanOrEqual(ONLINE_IMPORT_MAX_TEXT_CHARS);
    resetRedditCachesForTest();
    sessionFetch.mockImplementation(async (url: string) =>
      url.includes('/posts/')
        ? json([
            post({
              selftext: '[removed]',
              title: 'title'.repeat(100),
              author: 'author'.repeat(30),
            }),
          ])
        : json([]),
    );
    const empty = await settle(fetchOnlinePageAsMarkdown(URL_POST, { redditDeps: deps() }));
    expect(empty).toMatchObject({ ok: false, error: 'empty-content' });
  });
  it('off-mode fetch/material stay on ordinary pages with no archive traffic', async () => {
    state.config.redditArchiveEnabled = false;
    const fetch = await settle(createWebFetchHandler({ loadConfig: cfg })(ctx({ url: URL_POST })));
    expect(fetch.output).toContain('Ordinary webpage');
    expect(fetch.output).toContain('普通网页读取');
    const material = await fetchOnlinePageAsMarkdown(URL_POST, { redditDeps: deps() });
    expect(material.ok).toBe(true);
    expect(sessionFetch.mock.calls.every((c) => !c[0].includes('arctic-shift'))).toBe(true);
  });
});
