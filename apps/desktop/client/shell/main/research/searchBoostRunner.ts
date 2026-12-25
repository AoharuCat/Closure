/**
 * SearchBoost fusion production runner (10-11 pools child).
 *
 * The AUTOMATIC search path: no explicit `engineOrder` → parallel fusion over
 * the STRICTLY KEYLESS pool (free five: bing/ddg/yahoo/exa-free + anonymous
 * anysearch, plus keyless compat: baidu, probed/configured SearXNG). Keyed
 * providers (tavily/brave/exa/anysearch-keyed/bocha) join only explicit
 * `pool:'api'/'hybrid'` runs. An explicit `engineOrder` never reaches this
 * module — the handler keeps it on the sequential legacy chain.
 *
 * Composition invariants (child design + root acceptance):
 *   - storing a key alone NEVER fans out to paid providers: the automatic
 *     pool is strictly keyless (free five incl. anonymous anysearch + keyless
 *     compat); tavily/brave/exa/anysearch-keyed/bocha need
 *     `enabledApiEngines` + key and only run in explicit api/hybrid pools (or
 *     a deliberate explicit engineOrder); *   - cache + flight identity = query + variants + filters + ranking + pool +
 *     resolved engine set + the secret-free CREDENTIAL-GENERATION token
 *     (rotating a key never reuses the previous account's cached run);
 *   - in-flight coalescing is waiter-isolated (searchBoostFlight) — same word,
 *     different callers: one shared physical run, per-caller cancellation;
 *   - outcomes distinguish empty / partial failure / all failure / cancelled /
 *     unattempted-budget-exhaustion (`unattempted` never masquerades as empty
 *     success).
 */
import { DEFAULT_SEARCH_CONFIG, type SearchConfig } from '@closure/shared-contracts';
import {
  EngineGate,
  LruTtlCache,
  createSearchResultCache,
} from '@closure/shell-core/research/netGuard';
import { ResearchNetworkError } from './netFetch';
import type { EngineFailureReason, SearchHit } from './searchEngines';
import { EngineUnavailableError } from './searchEngines';
import type { ChainEngineFailure, SearchChainOutcome } from './searchChain';
import {
  domainSearchQuery,
  fusedSearch,
  type EngineStat,
  type PublicFusedRow,
  type SearchBoostPool,
  type SearchBoostRanking,
  type SearchBoostTier,
} from './searchBoostFusion';
import {
  buildSearchBoostEngineRegistry,
  SearchBoostEngineError,
  type SearchBoostEngineSpec,
  type SearchBoostHttpFn,
} from './searchBoostEngines';
import {
  createSearchBoostRunBounds,
  searchBoostHttp,
  SearchBoostTransportError,
  type SearchBoostInnerFetch,
  type SearchBoostRunBounds,
} from './searchBoostTransport';
import {
  awaitFlight,
  createSharedFlight,
  credentialFingerprint,
  type SharedFlight,
} from '@closure/shell-core/research/searchBoostFlight';
import { engineSpecFromConfig, readSearchConfig } from './searchConfig';
import {
  isManagedEngineReady,
  type ManagedSearchResult,
} from './contentExtractors/managedEngineBridge';

// ── Request / deps ──

export interface SearchBoostFusionRequest {
  query: string;
  /** Final result count 1–10 (upstream resultLimit clamps). */
  limit?: number;
  /** Explicit query variants (tool param); merged with OR alternatives, capped at 3 total. */
  queries?: readonly string[];
  includeDomains?: readonly string[];
  excludeDomains?: readonly string[];
  ranking?: SearchBoostRanking;
  /**
   * Engine pool tag. `'auto'`/`'free'` (default) = the STRICTLY keyless pool
   * (free five incl. anonymous anysearch + keyless compat) — no stored key or
   * enabled API entry ever widens it. `'api'` = explicitly-enabled keyed
   * engines only (no implicit free fallback — an empty API pool is a truthful
   * warning); `'hybrid'` = free ∪ enabled keyed.
   */
  pool?: SearchBoostPool | 'auto';
  tier?: SearchBoostTier | 'auto';
}

export interface SearchBoostRunnerDeps {
  loadConfig?: () => SearchConfig;
  /** Optional seam for tests to toggle/mock the built-in SearXNG sidecar. */
  managedSearchAvailable?: () => boolean | Promise<boolean>;
  managedSearchFn?: (params: {
    query: string;
    maxResults?: number;
  }) => Promise<ManagedSearchResult>;
  gate?: EngineGate;
  cache?: LruTtlCache<SearchChainOutcome>;
  /** Injectable inner transport (tests pass fixture fetches; zero network). */
  innerFetch?: SearchBoostInnerFetch;
  signal?: AbortSignal;
  /** Budget overrides (tests pin tiny budgets to verify unattempted semantics). */
  httpBudget?: number;
  groupDeadlineMs?: number;
  /**
   * EXTERNALLY-OWNED run bounds (X child: mixed web+X runs share ONE bounds
   * object across the web fusion AND every X branch — the budget/deadline/
   * concurrency are run-global, never per-branch). When provided it is used
   * AS-IS (its signal/gate/allowlist belong to the sharing orchestrator) and
   * httpBudget/groupDeadlineMs overrides are ignored.
   */
  sharedBounds?: SearchBoostRunBounds;
}

/** Module-level defaults shared by handler runs (mirror searchHandlers' shared gate/cache). */
const defaultFusionGate = new EngineGate();
const defaultFusionCache = createSearchResultCache<SearchChainOutcome>();
const inFlightFusions = new Map<string, SharedFlight<SearchChainOutcome>>();

// ── Pool resolution ──

export interface ResolvedFusionPool {
  /** Engine names in the run (availability already resolved by the registry). */
  engineNames: string[];
  /** Legacy preferred compat engines joined (drives the 45 s outer budget). */
  preferred: boolean;
  /** Pool tag handed to providers (anysearch auth semantics). */
  poolTag: 'free' | 'api' | 'hybrid';
  /** Registry availability warnings. */
  warnings: string[];
}

export function normalizeDisabledFreeEngines(disabled?: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const item of disabled ?? []) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.startsWith('wiki-enable:') || trimmed.startsWith('wiki-disable:'))
      continue;
    out.add(trimmed);
  }
  return out;
}

/**
 * Pool resolution:
 * - `pool === 'free'`: STRICTLY keyless free pool (respecting `disabledFreeEngines`);
 * - `pool === 'api'`: explicitly enabled + credentialed API engines only;
 * - `pool === 'hybrid'`: `free ∪ api`;
 * - `pool === 'auto'` (default): `free` when no paid API engine is both
 *   credentialed and explicitly enabled in `enabledApiEngines` (stored keys
 *   alone never join); when the user explicitly configured AND enabled paid API
 *   engines, collaborates seamlessly (`free ∪ api`, `poolTag: 'hybrid'`).
 */
export function resolveFusionPool(
  registry: Record<string, { pools: { free: boolean; api: boolean } }>,
  pool: SearchBoostPool | 'auto' = 'auto',
  disabledFreeEngines?: ReadonlySet<string>,
): ResolvedFusionPool {
  const entries = Object.entries(registry);
  const free = entries
    .filter(([name, e]) => e.pools.free && !disabledFreeEngines?.has(name))
    .map(([name]) => name);
  const api = entries.filter(([, e]) => e.pools.api).map(([name]) => name);
  const autoHasEnabledApi = pool === 'auto' && api.length > 0;
  const tag: 'free' | 'api' | 'hybrid' =
    pool === 'api' ? 'api' : pool === 'hybrid' || autoHasEnabledApi ? 'hybrid' : 'free';
  const engineNames =
    pool === 'api'
      ? api
      : pool === 'hybrid' || autoHasEnabledApi
        ? [...free, ...api.filter((n) => !free.includes(n))]
        : free;
  // "Preferred" = the legacy queue-jump CONFIGURED engines (configured SearXNG
  // URLs; bocha when it legitimately joined an api/hybrid run) — they widen
  // the run to the 45 s outer budget.
  const preferred = engineNames.includes('bocha') || engineNames.includes('searxng-builtin');
  const warnings: string[] = [];
  if (pool === 'api' && api.length === 0) {
    warnings.push('API 池没有已启用且已配置凭据的引擎（显式启用 + 密钥缺一不可）；无隐式回退。');
  } else if (
    pool !== 'api' &&
    engineNames.length === 0 &&
    disabledFreeEngines &&
    disabledFreeEngines.size > 0
  ) {
    warnings.push(
      '所有免费搜索引擎均已被手动禁用，且未启用可用的付费搜索 API；请在「设置 → 联网研究」中重新启用至少一个搜索源。',
    );
  }
  return { engineNames, preferred, poolTag: tag, warnings };
}

// ── Cache identity ──

/**
 * Fusion cache fingerprint: everything that changes the answer EXCEPT key
 * material — filters/ranking/pool/the resolved engine set/the configured
 * SearXNG URLs (two different instances give different answers under the same
 * engine id), PLUS the scoped credential-generation token (rotating a key
 * that this run actually sends must never reuse the previous account's cached
 * outcome; an inert stored key does NOT rotate a strictly-keyless run's
 * identity. The digest itself carries no plaintext secret).
 */
export function searchBoostCacheKey(
  req: SearchBoostFusionRequest,
  engineNames: readonly string[],
  credentialGen: string,
  searxngUrls: readonly string[] = [],
): string {
  return JSON.stringify({
    v: 'sb-fusion-2',
    q: req.query,
    l: req.limit ?? null, // cached outcomes are selection-capped at limit — different limits are different answers
    qs: req.queries ?? [],
    id: [...(req.includeDomains ?? [])],
    xd: [...(req.excludeDomains ?? [])],
    r: req.ranking ?? 'balanced',
    p: req.pool ?? 'auto',
    e: [...engineNames].sort(),
    u: [...searxngUrls].sort(),
    cg: credentialGen,
  });
}

// ── Outcome projection ──

function primaryEngine(row: PublicFusedRow): string {
  const contributions = Object.entries(row.contributions ?? {});
  if (contributions.length === 0) return row.engines[0] ?? 'web';
  return contributions.sort((a, b) => b[1] - a[1])[0][0];
}

function classifyEngineFailure(engine: string, err: unknown): ChainEngineFailure {
  if (err instanceof SearchBoostEngineError)
    return { engine, reason: err.reason, detail: err.message };
  if (err instanceof EngineUnavailableError)
    return { engine, reason: err.reason, detail: err.message };
  if (err instanceof SearchBoostTransportError) {
    // budget/deadline refusals read as timeouts; aborts (credential-redirect
    // rejection) are network-class. Run-level cancellation never lands here —
    // it is surfaced as the cancelled flag.
    return { engine, reason: err.failure === 'abort' ? 'network' : 'timeout', detail: err.message };
  }
  if (err instanceof ResearchNetworkError) {
    const reason: EngineFailureReason =
      err.reason === 'timeout' ? 'timeout' : err.reason === 'http-status' ? 'http' : 'network';
    return { engine, reason, detail: err.message };
  }
  return { engine, reason: 'network', detail: err instanceof Error ? err.message : String(err) };
}

function projectOutcome(
  fused: Awaited<ReturnType<typeof fusedSearch>>,
  boundsDispatched: ReadonlySet<string>,
  poolWarnings: readonly string[],
): SearchChainOutcome {
  const hits: SearchHit[] = fused.results.map((row) => ({
    title: row.title,
    url: row.url,
    snippet: row.snippet,
    engine: primaryEngine(row),
    ...(row.engines.length > 1 ? { engines: row.engines } : {}),
    ...(row.published ? { published: row.published } : {}),
  }));

  const failures: ChainEngineFailure[] = [];
  const unattempted: string[] = [];
  for (const [engine, stat] of Object.entries(fused.engineStats)) {
    if (stat.successes > 0) continue; // partial variant failures ride warnings, not failures
    if (stat.errors === 0) continue;
    const lastError = (stat as EngineStat).error;
    if (
      !boundsDispatched.has(engine) &&
      lastError instanceof SearchBoostTransportError &&
      (lastError.failure === 'budget' || lastError.failure === 'deadline')
    ) {
      unattempted.push(engine);
      continue;
    }
    failures.push(
      classifyEngineFailure(engine, lastError ?? new Error(stat.note ?? `${engine} failed`)),
    );
  }

  const succeededEngines = Object.entries(fused.engineStats)
    .filter(([, s]) => s.successes > 0)
    .map(([name]) => name);

  const warnings = [...poolWarnings, ...fused.warnings];
  return {
    hits,
    failures,
    ...(succeededEngines.length ? { engines: succeededEngines } : {}),
    ...(fused.queriesUsed.length ? { variants: fused.queriesUsed } : {}),
    ...(unattempted.length ? { unattempted } : {}),
    ...(warnings.length ? { warnings } : {}),
    mode: 'fusion',
  };
}

// ── Runner ──

/**
 * Run one automatic fusion search. NEVER throws for engine-level failures
 * (they land in the outcome); a caller-aborted view resolves `cancelled`.
 */
export async function runSearchBoostFusion(
  req: SearchBoostFusionRequest,
  deps: SearchBoostRunnerDeps = {},
): Promise<SearchChainOutcome> {
  if (deps.sharedBounds) return (await runSearchBoostFusionRows(req, deps)).outcome;
  const loadConfig = deps.loadConfig ?? readSearchConfig;
  const gate = deps.gate ?? defaultFusionGate;
  const cache = deps.cache ?? defaultFusionCache;

  let config: SearchConfig;
  try {
    config = loadConfig();
  } catch {
    config = { ...DEFAULT_SEARCH_CONFIG };
  }

  const builtinAvailable = deps.managedSearchAvailable
    ? await deps.managedSearchAvailable()
    : !deps.innerFetch && (await isManagedEngineReady());

  const spec: SearchBoostEngineSpec = {
    ...engineSpecFromConfig(config),
    searxngBuiltinAvailable: builtinAvailable,
    ...(deps.managedSearchFn ? { managedSearchFn: deps.managedSearchFn } : {}),
  };
  const registry = buildSearchBoostEngineRegistry(spec);
  const disabledFree = normalizeDisabledFreeEngines(config.disabledFreeEngines);
  const pool = resolveFusionPool(registry, req.pool ?? 'auto', disabledFree);
  if (pool.engineNames.length === 0) {
    return {
      hits: [],
      failures: [],
      warnings: pool.warnings,
      mode: 'fusion',
    };
  }

  // Credential scope: only keys this run can actually send rotate the
  // identity. Registry api-membership implies key+enable; anysearch is a
  // free+api dual member — in a free/auto run (tag 'free' with a free
  // manifestation present) it runs ANONYMOUS, so its stored key is inert
  // there and must not rotate keyless identities.
  const keyedInRun = new Set(
    Object.entries(registry)
      .filter(([, e]) => e.pools.api && (pool.poolTag !== 'free' || !e.pools.free))
      .map(([name]) => name),
  );
  const cacheKey = searchBoostCacheKey(
    req,
    pool.engineNames,
    credentialFingerprint(config, { engines: pool.engineNames, keyedEngines: keyedInRun }),
  );
  const cached = cache.get(cacheKey);
  if (cached) return { ...cached, fromCache: true };

  let flight = inFlightFusions.get(cacheKey);
  if (!flight) {
    const entry: { flight?: SharedFlight<SearchChainOutcome> } = {};
    entry.flight = createSharedFlight((controller) =>
      produceFusionOutcome(req, spec, registry, pool, {
        gate,
        cache,
        cacheKey,
        innerFetch: deps.innerFetch,
        controller,
        ...(deps.sharedBounds ? { sharedBounds: deps.sharedBounds } : {}),
        ...(deps.httpBudget !== undefined ? { httpBudget: deps.httpBudget } : {}),
        ...(deps.groupDeadlineMs !== undefined ? { groupDeadlineMs: deps.groupDeadlineMs } : {}),
      }).finally(() => {
        if (inFlightFusions.get(cacheKey) === entry.flight) inFlightFusions.delete(cacheKey);
      }),
    );
    flight = entry.flight;
    inFlightFusions.set(cacheKey, flight);
  }
  const outcome = await awaitFlight(flight.join(), deps.signal);
  if (outcome === null) {
    return { hits: [], failures: [], cancelled: true, mode: 'fusion' };
  }
  return outcome;
}

const neverAbort = new AbortController().signal;

interface ProduceDeps {
  gate: EngineGate;
  cache: LruTtlCache<SearchChainOutcome>;
  cacheKey: string;
  innerFetch?: SearchBoostInnerFetch;
  controller: AbortController;
  httpBudget?: number;
  groupDeadlineMs?: number;
  sharedBounds?: SearchBoostRunBounds;
}

async function produceFusionOutcome(
  req: SearchBoostFusionRequest,
  spec: SearchBoostEngineSpec,
  registry: ReturnType<typeof buildSearchBoostEngineRegistry>,
  pool: ResolvedFusionPool,
  deps: ProduceDeps,
): Promise<SearchChainOutcome> {
  // Shared bounds (X child mixed runs): used AS-IS — the sharing orchestrator
  // owns the signal/gate/allowlist and the budget is run-global.
  const bounds =
    deps.sharedBounds ??
    createSearchBoostRunBounds({
      preferred: pool.preferred,
      signal: deps.controller.signal,
      gate: deps.gate,
      allowlist: [],
      ...(deps.httpBudget !== undefined ? { httpBudget: deps.httpBudget } : {}),
      ...(deps.groupDeadlineMs !== undefined ? { groupDeadlineMs: deps.groupDeadlineMs } : {}),
    });
  const http: SearchBoostHttpFn = (url, init, opts) =>
    searchBoostHttp(bounds, url, init ?? {}, opts ?? {}, deps.innerFetch);

  try {
    const fused = await fusedSearch(
      {
        query: req.query,
        queries: req.queries,
        engines: pool.engineNames,
        maxResults: req.limit,
        includeDomains: req.includeDomains,
        excludeDomains: req.excludeDomains,
        ranking: req.ranking,
        tier: req.tier,
      },
      {
        signal: deps.controller.signal,
        runOne: (engine, query, count, qopts) => {
          const entry = registry[engine];
          if (!entry)
            throw new SearchBoostEngineError(engine, 'network', `engine ${engine} not in registry`);
          // Domain filters: native-domain engines (tavily) take them server-side;
          // every other engine gets the first include-domain back as `site:`
          // (upstream runEngine protocol) — the fusion layer re-filters all
          // domains locally regardless.
          const effectiveQuery = entry.nativeDomains
            ? query
            : domainSearchQuery(query, qopts.includeDomains);
          // AnySearch runs keyed only as an explicitly enabled API engine in a
          // non-free pool run — anonymous everywhere else, even with a stored key.
          const anysearchKeyed =
            engine === 'anysearch' &&
            pool.poolTag !== 'free' &&
            !!spec.keys.anysearch &&
            spec.enabledApiEngines.has('anysearch');
          return entry.search(effectiveQuery, count, { ...qopts, anysearchKeyed }, { http });
        },
      },
    );

    const outcome = projectOutcome(fused, bounds.dispatchedEngines, pool.warnings);
    const anySuccess = Object.values(fused.engineStats).some((s) => s.successes > 0);
    if (anySuccess && !deps.controller.signal.aborted) {
      // Cache policy (mirror of the sequential chain): successes cache (a
      // genuine empty result included); all-fail and cancelled runs never do.
      deps.cache.set(deps.cacheKey, outcome);
    }
    return outcome;
  } catch (err) {
    if (deps.controller.signal.aborted) {
      return { hits: [], failures: [], cancelled: true, mode: 'fusion' };
    }
    // fusedSearch itself never throws for engine failures; reaching here means
    // an orchestration-level fault — degrade to an all-fail-shaped outcome.
    return {
      hits: [],
      failures: [
        {
          engine: 'fusion',
          reason: 'network',
          detail: err instanceof Error ? err.message : String(err),
        },
      ],
      mode: 'fusion',
    };
  }
}

/** Test seam: reset module-level flight state. */
export function resetSearchBoostFlightsForTest(): void {
  inFlightFusions.clear();
}

/**
 * X child (mixed Web+X runs): the web side needs the RAW fused rows (the
 * upstream community merge ranks web+X rows together). Same machinery as
 * runSearchBoostFusion minus flight coalescing — the mixed run itself is the
 * sharing unit (one shared bounds across both branches).
 */
export async function runSearchBoostFusionRows(
  req: SearchBoostFusionRequest,
  deps: SearchBoostRunnerDeps = {},
): Promise<{ outcome: SearchChainOutcome; rows: PublicFusedRow[] }> {
  let config: SearchConfig;
  try {
    config = (deps.loadConfig ?? readSearchConfig)();
  } catch {
    config = { ...DEFAULT_SEARCH_CONFIG };
  }
  const signal =
    deps.sharedBounds?.signal && deps.signal
      ? AbortSignal.any([deps.sharedBounds.signal, deps.signal])
      : (deps.signal ?? deps.sharedBounds?.signal);
  if (signal?.aborted) return { outcome: { hits: [], failures: [], cancelled: true }, rows: [] };
  const original =
    deps.sharedBounds ??
    createSearchBoostRunBounds({
      preferred: true,
      signal,
      gate: deps.gate ?? defaultFusionGate,
      httpBudget: deps.httpBudget,
      groupDeadlineMs: deps.groupDeadlineMs,
    });
  // A view shares the physical counter, never a spread that refunds calls.
  const bounds = { ...original, signal, allowlist: [] as string[] };
  Object.defineProperty(bounds, 'httpBudget', {
    get: () => original.httpBudget,
    set: (value: number) => {
      original.httpBudget = value;
    },
  });
  const http: SearchBoostHttpFn = (url, init, opts) =>
    searchBoostHttp(bounds, url, init ?? {}, { ...opts, strictRedirect: true }, deps.innerFetch);
  const builtinAvailable = deps.managedSearchAvailable
    ? await deps.managedSearchAvailable()
    : !deps.innerFetch && (await isManagedEngineReady());
  const explicit = config.engineOrder;
  const spec: SearchBoostEngineSpec = {
    ...engineSpecFromConfig(config, explicit ? new Set(explicit) : undefined),
    searxngBuiltinAvailable: builtinAvailable,
    ...(deps.managedSearchFn ? { managedSearchFn: deps.managedSearchFn } : {}),
  };
  const registry = buildSearchBoostEngineRegistry(spec);
  const disabledFree = normalizeDisabledFreeEngines(config.disabledFreeEngines);
  const pool = resolveFusionPool(registry, req.pool ?? 'auto', disabledFree);
  // Existing manual order retains first-success semantics. Nested anonymous
  // discovery additionally excludes keyed-only entries even in manual mode.
  const engineNames = explicit
    ? [...new Set(explicit)].filter(
        (id) =>
          registry[id] &&
          !(registry[id].pools.free && !registry[id].pools.api && disabledFree.has(id)) &&
          (req.pool !== 'free' || registry[id].pools.free),
      )
    : pool.engineNames;
  const failures: ChainEngineFailure[] = [];
  const unattempted: string[] = [];
  if (!engineNames.length)
    return {
      outcome: {
        hits: [],
        failures,
        warnings: pool.warnings,
        mode: explicit ? 'sequential' : 'fusion',
      },
      rows: [],
    };
  const succeededEngines = new Set<string>();
  const warnings = new Set<string>(pool.warnings);
  try {
    const groups = explicit ? engineNames.map((id) => [id]) : [engineNames];
    for (const engines of groups) {
      const fused = await fusedSearch(
        {
          query: req.query,
          queries: req.queries,
          engines,
          maxResults: req.limit,
          includeDomains: req.includeDomains,
          excludeDomains: req.excludeDomains,
          ranking: req.ranking,
          tier: req.tier,
        },
        {
          signal,
          runOne: (engine, query, count, qopts) => {
            const entry = registry[engine];
            const effectiveQuery = entry.nativeDomains
              ? query
              : domainSearchQuery(query, qopts.includeDomains);
            const anysearchKeyed =
              engine === 'anysearch' &&
              req.pool !== 'free' &&
              (explicit !== undefined || pool.poolTag !== 'free') &&
              !!spec.keys.anysearch &&
              spec.enabledApiEngines.has('anysearch');
            return entry.search(effectiveQuery, count, { ...qopts, anysearchKeyed }, { http });
          },
        },
      );
      const outcome = projectOutcome(fused, bounds.dispatchedEngines, pool.warnings);
      failures.push(...outcome.failures);
      unattempted.push(...(outcome.unattempted ?? []));
      outcome.engines?.forEach((engine) => succeededEngines.add(engine));
      outcome.warnings?.forEach((warning) => warnings.add(warning));
      if (signal?.aborted) return { outcome: { hits: [], failures, cancelled: true }, rows: [] };
      if (outcome.hits.length || !explicit)
        return {
          outcome: {
            ...outcome,
            failures,
            unattempted,
            engines: [...succeededEngines],
            warnings: [...warnings],
            mode: explicit ? 'sequential' : 'fusion',
          },
          rows: fused.results,
        };
    }
    return {
      outcome: {
        hits: [],
        failures,
        unattempted,
        engines: [...succeededEngines],
        warnings: [...warnings],
        mode: 'sequential',
      },
      rows: [],
    };
  } catch {
    return {
      outcome: {
        hits: [],
        failures,
        cancelled: signal?.aborted,
        warnings: ['本轮网页检索未能完成。'],
      },
      rows: [],
    };
  }
}
