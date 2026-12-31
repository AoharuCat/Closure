/** Closure host for the pinned upstream official ∥ anonymous X lifecycle. */
import { createHash } from 'node:crypto';
import { DEFAULT_SEARCH_CONFIG, type SearchConfig } from '@closure/shared-contracts';
import {
  EngineGate,
  LruTtlCache,
  createSearchResultCache,
} from '@closure/shell-core/research/netGuard';
import { runSearchBoostFusionRows } from './searchBoostRunner';
import {
  createSearchBoostRunBounds,
  searchBoostHttp,
  type SearchBoostRunBounds,
  type SearchBoostInnerFetch,
} from './searchBoostTransport';
import {
  awaitFlight,
  createSharedFlight,
  type SharedFlight,
} from '@closure/shell-core/research/searchBoostFlight';
import type { SearchBoostHttpFn } from './searchBoostEngines';
import { readSearchConfig, writeSearchConfig } from './searchConfig';
import {
  xCredentialGeneration,
  xCredentialsFromConfig,
  xRouteReadiness,
  isGrokSessionUsable,
  refreshGrokSessionSingleFlight,
  persistRefreshedGrokSession,
  strictXSecretCodec,
  validateGrokSessionJson,
  type XCredentials,
  type XSecretCodec,
} from './searchBoostXAuth';
import {
  runOfficialXSearchOnce,
  xOfficialRouteLabel,
  type XOfficialHttp,
  type XOfficialResult,
  type XOfficialFailure,
  type XUsageProjection,
  type XOfficialAttempt,
} from './searchBoostXSearch';
import {
  fallbackXSearch,
  type XFallbackDeps,
  type XDiscoveryState,
  type XFallbackOutcome,
} from './searchBoostXFallback';
import {
  createXPipeline,
  xSourceIdentity,
  type XPost,
  type XUser,
  type XPipelineArgs,
} from './searchBoostXPipeline';

export const X_RUN_DEADLINE_MS = 45_000;
export const X_RUN_HTTP_BUDGET = 24;
export const X_RESULT_LIMIT_MAX = 10;
const defaultXGate = new EngineGate();
const defaultXCache = createSearchResultCache<XSearchOutcome>();
const inFlightX = new Map<string, SharedFlight<XSearchOutcome>>();

export interface XSearchRequest extends XPipelineArgs {
  type: 'keyword' | 'semantic' | 'user' | 'thread';
  limit?: number;
}
export interface XSearchOutcome {
  items: (XPost | XUser)[];
  results: number;
  via: 'official' | 'anonymous' | 'official+anonymous';
  credential: 'anonymous' | 'api-key' | 'grok-session';
  officialRoute: string;
  tookMs: number;
  retrievedAt: string;
  cacheHit: boolean;
  warnings: string[];
  partial: { official?: string; fallback?: string };
  coverage?: string;
  anonymousRoute?: string;
  usage?: XUsageProjection;
  officialAttempts?: XOfficialAttempt[];
  discovery?: XDiscoveryState;
  note?: string;
  refreshed?: boolean;
  cancelled?: boolean;
  timedOut?: boolean;
}
export type XWebSearchFn = NonNullable<XFallbackDeps['webSearch']>;
export interface XSearchDeps {
  loadConfig?: () => SearchConfig;
  saveConfig?: (config: SearchConfig) => void;
  codec?: XSecretCodec;
  innerFetch?: SearchBoostInnerFetch;
  signal?: AbortSignal;
  bounds?: SearchBoostRunBounds;
  httpBudget?: number;
  groupDeadlineMs?: number;
  cache?: LruTtlCache<XSearchOutcome>;
  gate?: EngineGate;
  now?: () => number;
  webSearch?: XWebSearchFn;
}

/** Share counters/semaphore/deadline, while giving a refresh its waiter-owned signal. */
function transportView(
  bounds: SearchBoostRunBounds,
  signal: AbortSignal,
  allowlist = bounds.allowlist,
): SearchBoostRunBounds {
  const view = { ...bounds, signal, allowlist };
  Object.defineProperty(view, 'httpBudget', {
    get: () => bounds.httpBudget,
    set: (value: number) => {
      bounds.httpBudget = value;
    },
  });
  return view;
}

export function xSearchCacheKey(req: XSearchRequest, credentialGen: string): string {
  return `sbx-2:${createHash('sha256')
    .update(
      JSON.stringify([
        req.type,
        req.query,
        req.username,
        req.post_id,
        req.from_date,
        req.to_date,
        req.allowed_x_handles,
        req.excluded_x_handles,
        req.limit,
        credentialGen,
      ]),
    )
    .digest('hex')}`;
}
function cancelledOutcome(now: () => number, timedOut = false): XSearchOutcome {
  return {
    items: [],
    results: 0,
    via: 'anonymous',
    credential: 'anonymous',
    officialRoute: '',
    tookMs: 0,
    retrievedAt: new Date(now()).toISOString(),
    cacheHit: false,
    warnings: [timedOut ? 'X 检索超出整轮期限。' : '运行已取消。'],
    partial: {},
    cancelled: true,
    ...(timedOut ? { timedOut: true } : {}),
  };
}
function failureDescription(failure: XOfficialFailure): string {
  if (failure.kind === 'http') return `官方路线 HTTP ${failure.status}`;
  const labels: Record<Exclude<XOfficialFailure['kind'], 'http'>, string> = {
    'auth-retryable': '官方路线认证失败（401）',
    entitlement: '该账户未获 X 工具权限',
    network: '官方路线网络失败',
    'non-json': '官方路线返回非 JSON',
    'no-structured-result': '官方路线未取得可引用结果',
    empty: '官方路线未取得结果',
  };
  return labels[failure.kind];
}

async function officialBranch(
  req: XSearchRequest,
  creds: XCredentials,
  bounds: SearchBoostRunBounds,
  deps: XSearchDeps,
  signal: AbortSignal,
): Promise<{
  result?: XOfficialResult;
  failure?: string;
  refreshed?: boolean;
  sensitive?: string[];
  attempts?: XOfficialAttempt[];
}> {
  const ready = xRouteReadiness(creds);
  if (!ready.ready) return { failure: ready.detail };
  const codec = deps.codec ?? strictXSecretCodec;
  const loadCurrent = deps.loadConfig ?? readSearchConfig;
  const http: XOfficialHttp = async (url, init) => {
    const response = await searchBoostHttp(
      bounds,
      url,
      { ...init, credentials: 'omit' },
      {
        strictRedirect: true,
        discardErrorBody: true,
        allowedOrigins: ['https://api.x.ai', 'https://cli-chat-proxy.grok.com'],
      },
      deps.innerFetch,
    );
    return { ...response, cancelBody: async () => undefined };
  };
  let session = creds.grokSession;
  let refreshed = false;
  const refresh = async (): Promise<boolean> => {
    if (!session || signal.aborted) return false;
    const prior = session;
    const result = await refreshGrokSessionSingleFlight(
      prior,
      async (url, body, refreshSignal) => {
        const view = transportView(bounds, refreshSignal!, []);
        const response = await searchBoostHttp(
          view,
          url,
          {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body,
            carriesSecretBody: true,
            credentials: 'omit',
          },
          { strictRedirect: true, discardErrorBody: true, allowedOrigins: ['https://auth.x.ai'] },
          deps.innerFetch,
        );
        return { ...response, json: async () => JSON.parse(await response.text()) as unknown };
      },
      signal,
    );
    if (result.status !== 'refreshed' || signal.aborted) return false;
    try {
      const saved = persistRefreshedGrokSession(
        prior,
        result.entry,
        () => {
          const current = loadCurrent();
          if (!current.grokSessionEncrypted || current.xAuthMode !== 'grok') return undefined;
          const parsed = validateGrokSessionJson(codec.decrypt(current.grokSessionEncrypted));
          return parsed.ok ? parsed.entry : undefined;
        },
        (entry) => {
          // The compare/write is synchronous: an IPC clear/replace cannot
          // interleave between these reads and resurrect a stale session.
          (deps.saveConfig ?? writeSearchConfig)({
            ...loadCurrent(),
            grokSessionEncrypted: codec.encrypt(JSON.stringify(entry)),
          });
        },
      );
      if (!saved.written) return false;
      session = saved.entry;
      refreshed = true;
      return true;
    } catch {
      return false;
    }
  };
  if (creds.mode === 'grok' && !isGrokSessionUsable(session) && !(await refresh()))
    return { failure: '会话已过期，刷新失败或会话已被清除/替换。' };
  const once = () =>
    runOfficialXSearchOnce(
      { ...req, max_results: Math.min(req.limit ?? 5, 10) },
      {
        http,
        model: creds.xModel!,
        signal,
        credential:
          creds.mode === 'xai'
            ? { mode: 'xai', apiKey: creds.xaiApiKey! }
            : { mode: 'grok', session: session!, clientVersion: creds.grokClientVersion! },
      },
    );
  let attempt = await once();
  const attempts = [attempt.attempt];
  if (
    !attempt.ok &&
    attempt.failure.kind === 'auth-retryable' &&
    creds.mode === 'grok' &&
    !refreshed
  ) {
    if (await refresh()) {
      attempt = await once();
      attempts.push(attempt.attempt);
    } else return { failure: '会话认证失败；刷新不可用、已撤销，或会话已被清除/替换。', attempts };
  }
  const metadata = {
    attempts,
    refreshed,
    sensitive: [session?.key, session?.refresh_token].filter((value): value is string =>
      Boolean(value),
    ),
  };
  return attempt.ok
    ? { result: attempt.result, ...metadata }
    : { failure: failureDescription(attempt.failure), ...metadata };
}

export async function runXSearch(
  req: XSearchRequest,
  deps: XSearchDeps = {},
): Promise<XSearchOutcome> {
  const now = deps.now ?? Date.now;
  if (deps.signal?.aborted || deps.bounds?.signal?.aborted) return cancelledOutcome(now);
  const limit = Number.isFinite(req.limit) ? Math.max(1, Math.min(Math.floor(req.limit!), 10)) : 5;
  const pipeline = createXPipeline(req, limit);
  let config: SearchConfig;
  try {
    config = (deps.loadConfig ?? readSearchConfig)();
  } catch {
    config = { ...DEFAULT_SEARCH_CONFIG };
  }
  const creds = xCredentialsFromConfig(config, deps.codec);
  const identity = createHash('sha256')
    .update(
      JSON.stringify([
        xCredentialGeneration(creds),
        creds.mode,
        creds.xModel,
        creds.grokClientVersion,
        config.engineOrder,
      ]),
    )
    .digest('hex');
  const key = xSearchCacheKey({ ...req, limit }, identity);
  const cache = deps.cache ?? defaultXCache;
  const produce = async (controller: AbortController): Promise<XSearchOutcome> => {
    const started = now();
    const signals = [controller.signal, deps.bounds?.signal].filter((s): s is AbortSignal =>
      Boolean(s),
    );
    const signal = AbortSignal.any(signals);
    const original =
      deps.bounds ??
      createSearchBoostRunBounds({
        groupDeadlineMs: deps.groupDeadlineMs ?? X_RUN_DEADLINE_MS,
        httpBudget: deps.httpBudget ?? X_RUN_HTTP_BUDGET,
        gate: deps.gate ?? defaultXGate,
        signal,
      });
    const bounds = transportView(original, signal);
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
      },
      Math.max(0, bounds.groupDeadlineMs - Date.now()),
    );
    const http: SearchBoostHttpFn = (url, init, opts) =>
      searchBoostHttp(
        transportView(bounds, signal, []),
        url,
        { ...init, credentials: 'omit' },
        {
          ...opts,
          strictRedirect: true,
          allowedOrigins: [
            'https://api.x.com',
            'https://x.com',
            'https://publish.x.com',
            'https://abs.twimg.com',
          ],
        },
        deps.innerFetch,
      );
    const webSearch: XWebSearchFn =
      deps.webSearch ??
      (async (query, count) => {
        const web = await runSearchBoostFusionRows(
          {
            query: `site:x.com ${query}`,
            limit: Math.min(count, 10),
            pool: 'free',
            includeDomains: ['x.com', 'twitter.com'],
          },
          { loadConfig: () => config, signal, sharedBounds: bounds, innerFetch: deps.innerFetch },
        );
        const { outcome, rows } = web;
        const status: XDiscoveryState['status'] = outcome.cancelled
          ? 'cancelled'
          : outcome.unattempted?.length
            ? 'budget'
            : !outcome.engines?.length
              ? 'failed'
              : outcome.failures.length || outcome.warnings?.length
                ? 'partial'
                : 'success';
        return {
          status,
          failures: outcome.failures,
          warnings: outcome.warnings,
          unattempted: outcome.unattempted,
          hits: rows.map((row) => ({
            ...row,
            published: row.published ?? undefined,
            provenance: row.provenance.map((entry) => ({
              ...entry,
              published: entry.published ?? undefined,
            })),
          })),
        };
      });
    const redact = (outcome: XSearchOutcome, sensitive: string[] = []): XSearchOutcome => {
      let current = creds;
      try {
        current = xCredentialsFromConfig((deps.loadConfig ?? readSearchConfig)(), deps.codec);
      } catch {
        /* initial snapshot still supplies redactions */
      }
      const secrets = [
        creds.xaiApiKey,
        creds.grokSession?.key,
        creds.grokSession?.refresh_token,
        current.xaiApiKey,
        current.grokSession?.key,
        current.grokSession?.refresh_token,
        ...sensitive,
      ].filter((value): value is string => Boolean(value));
      let safe = JSON.stringify(outcome);
      for (const secret of secrets)
        for (const value of [secret, encodeURIComponent(secret)])
          safe = safe.split(JSON.stringify(value).slice(1, -1)).join('[已隐藏凭据]');
      return JSON.parse(safe) as XSearchOutcome;
    };
    let settledOfficial: Awaited<ReturnType<typeof officialBranch>> | undefined;
    let settledFallback: XFallbackOutcome | undefined;
    try {
      const work = Promise.all([
        (creds.mode === 'anonymous'
          ? Promise.resolve({} as Awaited<ReturnType<typeof officialBranch>>)
          : officialBranch(
              { ...pipeline.params, limit },
              creds,
              transportView(bounds, signal, []),
              deps,
              signal,
            ).catch(
              (): Awaited<ReturnType<typeof officialBranch>> => ({
                failure: '官方路线未能完成响应解析。',
              }),
            )
        ).then((result) => {
          settledOfficial = result;
          return result;
        }),
        fallbackXSearch(
          {
            type: req.type,
            query: pipeline.searchQuery,
            username: pipeline.params.username,
            post_id: req.post_id,
            limit: pipeline.candidateLimit,
          },
          { http, webSearch, signal },
        )
          .catch(
            (): XFallbackOutcome => ({
              ok: false,
              error: '匿名路线未能完成（网络、权限或本轮预算受限）。',
            }),
          )
          .then((result) => {
            settledFallback = result;
            return result;
          }),
      ]);
      let onAbort!: () => void;
      const abort = new Promise<null>((resolve) => {
        onAbort = () => resolve(null);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) resolve(null);
      });
      const completed = await Promise.race([work, abort]).finally(() =>
        signal.removeEventListener('abort', onAbort),
      );
      // 期限到点竞速兜底（2026-10-20 依赖现代化实测）：run 计时器与 transport 的
      // per-HTTP 计时器以同一绝对期限为目标，但两条 setTimeout 的毫秒取整基点不同
      // （http 请求晚于 produce 启动 δ ms，各自取整偏移 ±1ms）——transport 侧可能
      // 先一步到期，匿名分支以「超时失败」收场并让 work 先赢 Promise.race，run 计
      // 时器随后被 finally 清除，timedOut/cancelled 表示丢失（实测 ~22% 概率）。此
      // 处以期限事实兜底：work 虽先 settle，但期限已到且匿名分支终局为失败（无结果
      // 可损失），run 侧 deadline 表示必须仍然成立；正常完成/提前失败路径不变。
      const deadlineReached = Date.now() >= bounds.groupDeadlineMs;
      if (!completed || signal.aborted || (deadlineReached && !settledFallback?.ok)) {
        const attempts = settledOfficial?.attempts;
        const usage = attempts && [...attempts].reverse().find((attempt) => attempt.usage)?.usage;
        return redact(
          {
            ...cancelledOutcome(now, timedOut || deadlineReached),
            ...(attempts?.length ? { officialAttempts: attempts } : {}),
            ...(usage ? { usage } : {}),
            ...(settledFallback?.discovery ? { discovery: settledFallback.discovery } : {}),
          },
          settledOfficial?.sensitive,
        );
      }
      const [official, fallback] = completed;
      const warnings: string[] = [];
      const partial: XSearchOutcome['partial'] = {};
      if (official.failure) {
        partial.official = official.failure;
        warnings.push(`${official.failure} 本轮继续使用匿名证据。`);
      }
      if (!fallback.ok) {
        partial.fallback = fallback.error;
        warnings.push(fallback.error);
      }
      if (fallback.discovery) {
        warnings.push(...(fallback.discovery.warnings ?? []));
        if (fallback.ok && fallback.discovery.status !== 'success') {
          partial.fallback = `匿名索引检索状态：${fallback.discovery.status}；部分来源失败或未调用。`;
          warnings.push(partial.fallback);
        }
      }
      const coverage =
        req.type === 'thread'
          ? '匿名仅读取单帖；官方工具也不保证完整讨论串。'
          : req.type === 'user'
            ? '用户资料与可选时间线；未取得时间线不代表没有发帖。'
            : 'Web 索引候选和最多两次公开帖补读，覆盖不完整。';
      warnings.push(coverage);
      if (req.type === 'semantic' && !official.result)
        warnings.push('匿名语义检索降级为 Web 索引候选，没有独立 X 语义索引。');
      if (
        official.result?.status === 'incomplete' ||
        official.attempts?.some((a) => a.status === 'incomplete')
      ) {
        warnings.push('官方生成 incomplete，不能当作完整结果。');
        partial.official ??= '官方生成未完成。';
      }
      if (official.result && official.result.status !== 'completed' && !partial.official) {
        partial.official = '官方生成状态未确认 completed，不能当作完整结果。';
        warnings.push(partial.official);
      }
      warnings.push(...(official.result?.warnings ?? []));
      if (fallback.ok && fallback.enhancement?.failed)
        warnings.push(
          `oEmbed 补读失败 ${fallback.enhancement.failed}/${fallback.enhancement.attempted}，保留索引片段。`,
        );
      const target = xSourceIdentity(req.post_id ?? '').id ?? req.post_id;
      const threadRows = (data: unknown[]): unknown[] => {
        if (req.type !== 'thread' || !target) return data;
        const isTarget = (item: unknown) =>
          xSourceIdentity(String((item as { url?: unknown })?.url ?? '')).id === target;
        return limit === 1
          ? data.filter(isTarget)
          : [...data].sort((a, b) => Number(isTarget(b)) - Number(isTarget(a)));
      };
      const merged = pipeline.finish([
        ...(official.result
          ? [{ source: 'official', data: threadRows(official.result.data) }]
          : []),
        ...(fallback.ok ? [{ source: 'engines', data: threadRows(fallback.data) }] : []),
      ]);
      if (req.type === 'thread') {
        if (target) merged.items.sort((a, b) => Number(b.id === target) - Number(a.id === target));
        if (limit === 1 && target) merged.items = merged.items.filter((item) => item.id === target);
        merged.results = merged.items.length;
      }
      let outcome: XSearchOutcome = {
        items: merged.items,
        results: merged.results,
        via: official.result ? (fallback.ok ? 'official+anonymous' : 'official') : 'anonymous',
        credential: official.result?.credential ?? 'anonymous',
        officialRoute: official.result ? xOfficialRouteLabel(official.result.credential) : '',
        retrievedAt: new Date(now()).toISOString(),
        tookMs: now() - started,
        cacheHit: false,
        partial,
        warnings,
        coverage,
        ...(fallback.ok ? { anonymousRoute: fallback.via } : {}),
        ...(official.attempts?.length ? { officialAttempts: official.attempts } : {}),
        ...(fallback.discovery ? { discovery: fallback.discovery } : {}),
        ...(official.attempts?.some((a) => a.usage)
          ? { usage: [...official.attempts].reverse().find((a) => a.usage)!.usage }
          : {}),
        ...(merged.note ? { note: merged.note } : {}),
        ...(official.refreshed ? { refreshed: true } : {}),
      };
      // A provider can echo its input in a nominally successful response.
      // Strip known current/prior credentials before publishing or caching.
      outcome = redact(outcome, official.sensitive);
      if (
        !deps.bounds &&
        !signal.aborted &&
        Date.now() < bounds.groupDeadlineMs &&
        outcome.results > 0 &&
        !official.refreshed &&
        !partial.official &&
        !partial.fallback &&
        official.result?.status !== 'incomplete'
      )
        cache.set(key, structuredClone(outcome));
      return outcome;
    } finally {
      clearTimeout(timer);
    }
  };
  if (deps.bounds) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    deps.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await produce(controller);
    } finally {
      deps.signal?.removeEventListener('abort', onAbort);
    }
  }
  const cached = cache.get(key);
  if (cached) return { ...structuredClone(cached), cacheHit: true };
  let flight = inFlightX.get(key);
  if (!flight) {
    const made = createSharedFlight(
      (controller) =>
        produce(controller).finally(() => {
          if (inFlightX.get(key) === made) inFlightX.delete(key);
        }),
      {
        onCancelWaiter: (count) => {
          if (count === 0 && inFlightX.get(key) === made) inFlightX.delete(key);
        },
      },
    );
    flight = made;
    inFlightX.set(key, made);
  }
  const outcome = await awaitFlight(flight.join(), deps.signal);
  return outcome ? structuredClone(outcome) : cancelledOutcome(now);
}
export function resetXFlightsForTest(): void {
  inFlightX.clear();
}
