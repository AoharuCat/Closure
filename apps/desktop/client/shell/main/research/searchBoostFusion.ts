/**
 * SearchBoost fusion algorithms — faithful TypeScript port of the vendored
 * upstream pure layer (MIT, search-boost v0.2.4 @ a218d8a5; originals in
 * `vendor/search-boost/upstream/{results,scoring,routing,fusion}.js`).
 *
 * This module is PURE: no network, no config, no electron — engines are
 * injected via `runOne`. Provenance is noted per section. Deliberate Closure
 * deviations (all documented in vendor/search-boost/README.md):
 *   - compat engines (baidu / searxng / searxng-local / bocha) join the weight
 *     tables with a neutral 1.0 prior (no calibrated upstream prior exists);
 *   - families: bocha→bing (Bing-compatible envelope), searxng-local→searxng;
 *   - upstream's pool-specific weight tables are built verbatim from the
 *     shared table, so effective-weight resolution reads the shared table
 *     directly (equivalent cascade, one lookup);
 *   - candidateMode/finalize/minScore (deferred-selection hooks used by the
 *     upstream adaptive/X runtime) are not ported — the pools child always
 *     finalizes.
 */

// ════════ results.js port ════════

/** upstream results.js collapseSpace. */
export const collapseSpace = (s: unknown): string =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/** upstream results.js hostOf (www-stripped lowercase host). */
export function hostOf(url: string): string {
  try {
    return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    const m = /^https?:\/\/([^/?#]+)/i.exec(String(url));
    return m ? m[1].toLowerCase().replace(/^www\./, '') : '';
  }
}

// `ref` may select a branch/version; it is not universally a tracking field.
const TRACKING_PARAM = /^(?:utm_|pk_|mtm_)|^(?:via|fpr|gclid|fbclid|mc_cid|mc_eid)$/i;

function stripTrackingQuery(search: string): string {
  if (!search) return '';
  const kept = String(search)
    .replace(/^\?/, '')
    .split('&')
    .filter((kv) => {
      if (!kv) return false;
      const k = kv.split('=')[0];
      return !TRACKING_PARAM.test(k);
    });
  return kept.length > 0 ? `?${kept.join('&')}` : '';
}

/** upstream results.js displayUrl — first-seen display URL: drop fragment only, keep path/query case. */
export function displayUrl(url: string): string {
  const s = String(url).trim();
  const hash = s.indexOf('#');
  return hash >= 0 ? s.slice(0, hash) : s;
}

/**
 * upstream results.js normalizeUrl — DEDUP KEY ONLY: lowercase host, strip
 * www / fragment / tracking params / trailing slash; path and query case are
 * preserved so GitHub raw / S3 keys stay valid. This identity is deliberately
 * SEPARATE from the display/citation URL shipped on hits (`displayUrl`).
 */
export function normalizeUrl(url: string): string {
  const raw = String(url).trim();
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const proto = parsed.protocol.toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, '') || '';
    const query = stripTrackingQuery(parsed.search);
    return `${proto}//${host}${parsed.port ? `:${parsed.port}` : ''}${path}${query}`;
  } catch {
    const hash = raw.indexOf('#');
    const noFrag = hash >= 0 ? raw.slice(0, hash) : raw;
    const q = noFrag.indexOf('?');
    const base = q >= 0 ? noFrag.slice(0, q) : noFrag;
    const query = q >= 0 ? stripTrackingQuery(noFrag.slice(q)) : '';
    const m = /^(https?:\/\/)([^/?#]+)(.*)$/i.exec(base);
    if (!m) return `${base.replace(/\/+$/, '')}${query}`;
    const host = m[2].toLowerCase().replace(/^www\./, '');
    const path = m[3].replace(/\/+$/, '');
    return `${m[1].toLowerCase()}${host}${path}${query}`;
  }
}

const validDay = (day: string): boolean =>
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;

/** upstream results.js parseDate → 'YYYY-MM-DD' | null (CJK + English + ISO forms). */
export function parseDate(raw: unknown): string | null {
  if (!raw) return null;
  const t = String(raw).trim();
  let m = /(\d{4})年(\d{1,2})月(\d{1,2})?日?/.exec(t);
  if (m) {
    const d = `${m[1]}-${m[2].padStart(2, '0')}-${m[3] ? m[3].padStart(2, '0') : '01'}`;
    return validDay(d) ? d : null;
  }
  m = /([A-Za-z]{3,9})\s+(\d{1,2}),\s*(\d{4})/.exec(t);
  if (m) {
    const MON = [
      'jan',
      'feb',
      'mar',
      'apr',
      'may',
      'jun',
      'jul',
      'aug',
      'sep',
      'oct',
      'nov',
      'dec',
    ];
    const d = `${m[3]}-${String(MON.indexOf(m[1].slice(0, 3).toLowerCase()) + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    return validDay(d) ? d : null;
  }
  m = /(\d{4}-\d{2}-\d{2})/.exec(t);
  if (m) return validDay(m[1]) ? m[1] : null;
  return null;
}

/** upstream results.js normalizeHandle (X handle validation; ported for identity completeness). */
export function normalizeHandle(value: unknown): string {
  const handle = String(value ?? '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();
  return /^[a-z0-9_]{1,15}$/.test(handle) ? handle : '';
}

/** upstream results.js xIdentity — only real X/Twitter post/profile URLs supply identity. */
export function xIdentity(value: string): { id?: string; username?: string } {
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !/^(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com$/i.test(url.hostname)
    )
      return {};
    const post = /^\/(?:([\w]+)|i\/web)\/status\/(\d+)(?:\/|$)/i.exec(url.pathname);
    if (post)
      return {
        id: post[2],
        username:
          post[1]?.toLowerCase() === 'i' ? undefined : normalizeHandle(post[1]) || undefined,
      };
    const profile = /^\/([\w]+)\/?$/.exec(url.pathname);
    const username = normalizeHandle(profile?.[1]);
    if (
      username &&
      ![
        'home',
        'search',
        'explore',
        'i',
        'intent',
        'settings',
        'notifications',
        'messages',
        'compose',
      ].includes(username)
    ) {
      return { username };
    }
  } catch {
    /* malformed or missing URL */
  }
  return {};
}

/** upstream results.js normalizeDomains — host-normalized unique domain list. */
export function normalizeDomains(domains: readonly string[] = []): string[] {
  return [
    ...new Set(
      domains.map((value) => {
        if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid domain filter');
        const domain = hostOf(
          /^https?:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`,
        );
        if (!domain) throw new Error('Invalid domain filter');
        return domain;
      }),
    ),
  ];
}

export const domainMatches = (domain: string, target: string): boolean =>
  domain === target || domain.endsWith(`.${target}`);

/** upstream results.js matchesDomains — include/exclude host filtering (x/twitter alias folded to x.com). */
export function matchesDomains(
  url: string,
  include: readonly string[] = [],
  exclude: readonly string[] = [],
): boolean {
  const alias = (domain: string): string =>
    /^(?:(?:mobile|m)\.)?(?:x|twitter)\.com$/.test(domain) ? 'x.com' : domain;
  const domain = alias(hostOf(url));
  const inc = include.map(alias);
  const exc = exclude.map(alias);
  return (
    !!domain &&
    !exc.some((d) => domainMatches(domain, d)) &&
    (!inc.length || inc.some((d) => domainMatches(domain, d)))
  );
}

/** Raw provider row (upstream RawHit shape; `providerRank` = 1-based provider position). */
export interface ProviderHit {
  title: string;
  url: string;
  snippet?: string;
  /** Upstream snippet fallback field (some providers use `text` instead of `snippet`). */
  text?: string;
  content?: string;
  published?: string | null;
  providerRank?: number;
}

/** upstream results.js normalizeSearchHit — protocol/shape normalization + kind/date derivation. */
export function normalizeSearchHit(hit: ProviderHit): NormalizedHit | null {
  if (!hit || typeof hit.url !== 'string') return null;
  let parsed: URL;
  try {
    parsed = new URL(hit.url);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return null;
  const identity = xIdentity(hit.url);
  return {
    title: String(hit.title || hit.url),
    url: displayUrl(hit.url),
    domain: hostOf(hit.url),
    snippet: String(hit.snippet ?? hit.text ?? ''),
    ...(hit.content !== undefined ? { content: hit.content } : {}),
    ...(identity.id
      ? {
          kind: 'x' as const,
          id: identity.id,
          ...(identity.username ? { username: identity.username } : {}),
        }
      : { kind: 'web' as const }),
    published: parseDate(hit.published ?? null),
    ...(Number.isSafeInteger(hit.providerRank) ? { providerRank: hit.providerRank } : {}),
  };
}

export interface NormalizedHit {
  title: string;
  url: string;
  domain: string;
  snippet: string;
  content?: string;
  kind: 'web' | 'x';
  id?: string;
  username?: string;
  published: string | null;
  providerRank?: number;
}

/** upstream results.js resultKey — Twitter aliases and author-less status URLs share a stable post identity. */
export function resultKey(hit: { url: string }): string {
  const { id } = xIdentity(hit.url);
  return id ? `x:post:${id}` : normalizeUrl(hit.url);
}

/** upstream results.js dedupeBy. */
export function dedupeBy<T>(
  rows: readonly T[],
  keyOf: (row: T) => string,
  merge: (prior: T, hit: T) => T = (a) => a,
): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    byKey.set(key, byKey.has(key) ? merge(byKey.get(key)!, row) : row);
  }
  return [...byKey.values()];
}

export const diversityKey = (row: FusedRowInput): string =>
  row.kind === 'x'
    ? `author:${normalizeHandle(row.username) || 'unknown'}`
    : `domain:${row.domain || hostOf(row.url)}`;

/** Lexical shingles approximate redundant content, not semantic coverage. */
function shingles(row: { title?: string; snippet?: string }): Set<string> | null {
  const tokens = `${row.title ?? ''} ${row.snippet ?? ''}`
    .toLowerCase()
    .match(/[a-z0-9]+|[\u4e00-\u9fff]/g);
  if (!tokens || tokens.length < 8) return null;
  return new Set(tokens.slice(0, -2).map((_, i) => tokens.slice(i, i + 3).join(' ')));
}

function similarity(a: Set<string> | null, b: Set<string> | null): number {
  if (!a || !b) return 0;
  const overlap = [...a].filter((s) => b.has(s)).length;
  return overlap / (a.size + b.size - overlap);
}

/** Minimal row surface selectDiverse/rankFusedRows operate on. */
export interface FusedRowInput {
  url: string;
  title?: string;
  snippet?: string;
  domain?: string;
  kind: 'web' | 'x';
  username?: string;
}

/**
 * upstream results.js selectDiverse — quality score stays immutable; only
 * already-selected rows affect selection. Sparse Web evidence falls back to a
 * domain cap, waived for a single-site query; X author caps stay independent
 * of the x.com hostname.
 */
export function selectDiverse<T extends FusedRowInput & { score: number }>(
  rows: readonly T[],
  opts: { limit?: number; minScore?: number; includeDomains?: readonly string[] } = {},
): { results: (T & { selectionScore: number })[]; truncated: boolean } {
  const limit = opts.limit ?? 6;
  const pending = rows
    .filter(
      (row) =>
        Number.isFinite(row.score) && row.score > 0 && row.score >= Math.max(0, opts.minScore ?? 0),
    )
    .map((row) => ({ row, shingles: shingles(row) }));
  const results: (T & { selectionScore: number })[] = [];
  const selected: { shingles: Set<string> | null }[] = [];
  const counts = new Map<string, number>();
  const singleSite = opts.includeDomains?.length === 1;
  while (pending.length && results.length < limit) {
    let best = -1;
    let bestScore = -Infinity;
    for (const [i, candidate] of pending.entries()) {
      const { row } = candidate;
      const n = counts.get(diversityKey(row)) ?? 0;
      const cap =
        row.kind === 'x'
          ? SCORE_CONFIG.authorCap
          : !candidate.shingles && !singleSite
            ? SCORE_CONFIG.sparseDomainCap
            : Infinity;
      if (n >= cap) continue;
      const redundancy = Math.max(
        0,
        ...selected.map((s) => similarity(candidate.shingles, s.shingles)),
      );
      const selectionScore = row.score - SCORE_CONFIG.diversityPenalty * redundancy;
      if (
        selectionScore > bestScore ||
        (selectionScore === bestScore &&
          best >= 0 &&
          resultKey(row).localeCompare(resultKey(pending[best].row)) < 0)
      ) {
        best = i;
        bestScore = selectionScore;
      }
    }
    if (best < 0) break;
    const [candidate] = pending.splice(best, 1);
    selected.push({ shingles: candidate.shingles });
    results.push({ ...candidate.row, selectionScore: bestScore });
    const key = diversityKey(candidate.row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return { results, truncated: pending.length > 0 };
}

/** upstream results.js resultLimit. */
export function resultLimit(value: unknown, cap = 10, fallback = 6): number {
  const n = Number(value ?? fallback);
  return Math.min(Math.max(1, Number.isFinite(n) ? Math.floor(n) : fallback), cap);
}

// ════════ scoring.js port ════════

/**
 * upstream scoring.js SCORE_VERSION.
 */
export const SCORE_VERSION = 'consensus-v2.1';

/**
 * upstream scoring.js SCORE_CONFIG, with Closure compat-engine families
 * (baidu / searxng(+local) / bocha→bing) — see module doc + vendor README.
 * Sub-tables carry index signatures so dynamic engine names type-check.
 */
export const SCORE_CONFIG = Object.freeze({
  kappa: 10,
  beta: 1,
  metadataClip: 0.2,
  lexical: 0.1,
  freshness: 0.15,
  families: Object.freeze({
    bing: 'bing',
    ddg: 'bing',
    yahoo: 'bing',
    'exa-free': 'exa',
    exa: 'exa',
    'brave-web': 'brave',
    brave: 'brave',
    // Closure built-in & compat engines:
    baidu: 'baidu',
    sogou: 'sogou',
    searxng: 'searxng',
    'searxng-local': 'searxng',
    'searxng-builtin': 'searxng',
    bocha: 'bing',
  } as Readonly<Record<string, string>>),
  retention: Object.freeze({ bing: 0.25, exa: 0.2 } as Readonly<Record<string, number>>),
  aliases: Object.freeze({
    'anysearch-anonymous': 'anysearch',
    'anysearch-keyed': 'anysearch',
  } as Readonly<Record<string, string>>),
  diversityPenalty: 0.15,
  sparseDomainCap: 2,
  authorCap: 2,
});

export const logicalEngine = (name: string): string => SCORE_CONFIG.aliases[name] ?? name;

export interface ScoreObservation {
  engine: string;
  rank: number;
}

export interface EvidenceScore {
  scoreVersion: string;
  bestIndividual: number;
  rankScore: number;
  evidenceScore: number;
  consensusBoost: number;
  contributions: Record<string, number>;
  groupEvidence: Record<string, { max: number; retention: number }>;
  engineRanks: Record<string, number>;
  votingEngines: string[];
}

/**
 * upstream scoring.js scoreEvidence — correlation-aware positive-evidence
 * fusion. One URL, original ONE-based provider ranks; missing observations
 * are neutral. Family retention discounts within-family duplicate votes.
 */
export function scoreEvidence(
  observations: readonly ScoreObservation[],
  weights: Readonly<Record<string, number>>,
  config: typeof SCORE_CONFIG = SCORE_CONFIG,
): EvidenceScore {
  if (!Array.isArray(observations) || !weights || typeof weights !== 'object')
    throw new TypeError('Invalid scoring input');
  if (
    !Number.isFinite(config.kappa) ||
    config.kappa <= 0 ||
    !Number.isFinite(config.beta) ||
    config.beta < 0
  ) {
    throw new RangeError('Invalid scoring parameters');
  }
  for (const eta of Object.values(config.retention)) {
    if (!Number.isFinite(eta) || eta < 0 || eta > 1)
      throw new RangeError('Invalid group retention');
  }
  const ranks = new Map<string, number>();
  for (const observation of observations) {
    if (
      !observation ||
      typeof observation.engine !== 'string' ||
      !Number.isSafeInteger(observation.rank) ||
      observation.rank < 1
    ) {
      throw new TypeError('Observation requires engine and rank >= 1');
    }
    const engine = config.aliases[observation.engine] ?? observation.engine;
    const weight = weights[engine];
    if (
      !Object.hasOwn(weights, engine) ||
      typeof weight !== 'number' ||
      !Number.isFinite(weight) ||
      weight < 0
    ) {
      throw new RangeError(`Invalid weight: ${engine}`);
    }
    ranks.set(engine, Math.min(ranks.get(engine) ?? Infinity, observation.rank));
  }
  const contributions: Record<string, number> = {};
  const groups = new Map<string, number[]>();
  const engineRanks: Record<string, number> = {};
  for (const engine of [...ranks.keys()].sort()) {
    const rank = ranks.get(engine)!;
    engineRanks[engine] = rank;
    const value = weights[engine] * (config.kappa / (config.kappa + rank - 1));
    if (value === 0) continue;
    contributions[engine] = value;
    const family = config.families[engine] ?? engine;
    if (!groups.has(family)) groups.set(family, []);
    groups.get(family)!.push(value);
  }
  const bestIndividual = Math.max(0, ...Object.values(contributions));
  const groupEvidence: Record<string, { max: number; retention: number }> = {};
  // Accumulate residual directly, not sum-minus-M: small votes survive
  // rounding beside a strong maximum and large finite weights do not overflow.
  let maximumRemoved = false;
  const residuals: number[] = [];
  for (const family of [...groups.keys()].sort()) {
    const values = groups.get(family)!.sort((a, b) => b - a);
    const eta = config.retention[family] ?? 1;
    const retained = values.map((v, i) => (i === 0 ? v : v * eta));
    groupEvidence[family] = { max: values[0], retention: eta };
    for (const [i, value] of retained.entries()) {
      if (!maximumRemoved && i === 0 && value === bestIndividual) maximumRemoved = true;
      else if (value > 0) residuals.push(value);
    }
  }
  const scale = Math.max(1, ...residuals);
  const scaled = residuals.reduce((sum, value) => sum + value / scale, 0);
  const logConsensus =
    scale === 1 ? Math.log1p(scaled) : Math.log(scale) + Math.log(scaled + 1 / scale);
  const consensusBoost = config.beta * logConsensus;
  const evidenceScore = bestIndividual + consensusBoost;
  return {
    scoreVersion: SCORE_VERSION,
    bestIndividual,
    rankScore: evidenceScore,
    evidenceScore,
    consensusBoost,
    contributions,
    groupEvidence,
    engineRanks,
    votingEngines: Object.keys(contributions),
  };
}

// ════════ routing.js port ════════

/** upstream routing.js ENGINE_POOLS (verbatim — free five + api four; hybrid = union). */
const ENGINE_POOLS_BASE = {
  free: ['bing', 'ddg', 'yahoo', 'exa-free', 'anysearch'],
  api: ['tavily', 'brave', 'exa', 'anysearch'],
} as const;
export const ENGINE_POOLS: {
  free: readonly string[];
  api: readonly string[];
  hybrid: readonly string[];
} = {
  ...ENGINE_POOLS_BASE,
  hybrid: [...new Set([...ENGINE_POOLS_BASE.free, ...ENGINE_POOLS_BASE.api])],
};

export type SearchBoostPool = 'free' | 'api' | 'hybrid';
export type SearchBoostRanking = 'balanced' | 'research' | 'fresh';
export type SearchBoostTier = 'simple' | 'medium' | 'complex';

export const RANKINGS: readonly SearchBoostRanking[] = ['balanced', 'research', 'fresh'];

/**
 * Closure-only engines that join the upstream pools through one registry:
 * baidu / searxng(-local) / bocha. Neutral 1.0 priors in every preset — no
 * calibrated upstream prior exists for them (vendor README adaptation #5).
 */
export const CLOSURE_COMPAT_ENGINES = [
  'searxng-builtin',
  'brave-web',
  'baidu',
  'sogou',
  'searxng',
  'searxng-local',
  'bocha',
] as const;

/** Every engine name the fusion layer accepts (upstream hybrid + Closure compat). */
export const FUSION_ENGINE_NAMES: readonly string[] = [
  ...ENGINE_POOLS.hybrid,
  ...CLOSURE_COMPAT_ENGINES,
];

type WeightTable = Record<SearchBoostRanking, Record<string, number>>;

/**
 * upstream routing.js SHARED_RANKING_WEIGHTS (8 upstream engines, verbatim
 * values — sqrt(native prior / fixed eight-engine GM)) + neutral compat rows.
 */
export const SHARED_RANKING_WEIGHTS: WeightTable = {
  balanced: {
    bing: 0.9572312859948126,
    ddg: 0.9808701859225035,
    yahoo: 0.9572312859948126,
    'exa-free': 1.0039526424966523,
    tavily: 1.0485943361780756,
    brave: 1.0039526424966523,
    'brave-web': 0.99,
    exa: 1.0485943361780756,
    anysearch: 1.0039526424966523,
    // Closure built-in & compat:
    'searxng-builtin': 1.12,
    baidu: 1,
    sogou: 0.82,
    searxng: 1,
    'searxng-local': 1,
    bocha: 1,
  },
  research: {
    bing: 0.9273071097009062,
    ddg: 0.9025744629620456,
    yahoo: 0.8771447125079198,
    'exa-free': 1.0847595020446763,
    tavily: 1.1054234445617832,
    brave: 0.9513970202877831,
    'brave-web': 0.96,
    exa: 1.1456337201776512,
    anysearch: 1.042203218309638,
    'searxng-builtin': 1.12,
    baidu: 1,
    sogou: 0.78,
    searxng: 1,
    'searxng-local': 1,
    bocha: 1,
  },
  fresh: {
    bing: 1.0197555682848762,
    ddg: 0.9268489619911159,
    yahoo: 0.9021285347266256,
    'exa-free': 0.9509269706554807,
    tavily: 1.0842235630053483,
    brave: 1.12515196525981,
    'brave-web': 1.04,
    exa: 1.0631686740118014,
    anysearch: 0.9509269706554807,
    'searxng-builtin': 1.1,
    baidu: 1,
    sogou: 0.82,
    searxng: 1,
    'searxng-local': 1,
    bocha: 1,
  },
};

export const legacyPool = (layer?: string | null): 'free' | 'hybrid' =>
  layer === 'free' ? 'free' : 'hybrid';

/**
 * Effective final-scoring weights. Upstream resolveSearchRoute resolves
 * engine_weights[name] ?? RANKING_WEIGHTS[pool][ranking][name] ?? … — and
 * RANKING_WEIGHTS is built verbatim from the shared table, so the cascade
 * always lands on SHARED[ranking][name]; this port reads it directly.
 */
export function resolveEffectiveWeights(
  names: readonly string[],
  ranking: SearchBoostRanking,
  engineWeights: Readonly<Record<string, number>> = {},
): Record<string, number> {
  return Object.fromEntries(
    names.map((name) => [name, engineWeights[name] ?? SHARED_RANKING_WEIGHTS[ranking][name] ?? 1]),
  );
}

// ════════ fusion.js port ════════

/** upstream fusion.js TIER_VARIANTS — total query variants per complexity. */
export const TIER_VARIANTS: Record<SearchBoostTier, number> = { simple: 1, medium: 2, complex: 3 };

const RECENCY_HALF_LIFE_DAYS: Record<string, number> = { day: 0.5, week: 3, month: 15, year: 90 };

const RESEARCH_SIGNALS =
  /compare|comparison|comparative|versus|vs\.?|difference|architecture|design|implement|how to|why|what is the best|review|benchmark|survey|tutorial|guide|optimization|performance|最新|综述|对比|区别|架构|设计|实现|原理|怎么|如何|选型|方案/i;

/** upstream fusion.js queryTerms — latin tokens + CJK bigrams. */
export function queryTerms(text: string): string[] {
  const out: string[] = [];
  const lower = String(text ?? '').toLowerCase();
  for (const m of lower.match(/[a-z0-9][a-z0-9\-_.]{1,}/g) ?? []) {
    if (m.length >= 2 && !/^\d+$/.test(m)) out.push(m);
  }
  for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

export interface PreprocessedQuery {
  /** First OR part, site: filters stripped, phrases restored (what engines receive). */
  cleaned: string;
  /** Full query minus site: tokens, phrases restored, OR intact. */
  source: string;
  includeDomains: string[];
  excludeDomains: string[];
  /** Non-empty OR alternatives beyond `cleaned`. */
  alternatives: string[];
}

/**
 * upstream fusion.js preprocessQuery — quotes preserve phrase text verbatim
 * (site:/OR inside a quote stay literal text), `site:`/`-site:` become domain
 * filters, ` OR ` splits variants. The placeholder is a private-use char that
 * cannot occur in user input without escalating (upstream algorithm).
 */
export function preprocessQuery(raw: string): PreprocessedQuery {
  let q = String(raw ?? '')
    .trim()
    .replace(/[“”]/g, '"');
  let prefix = '\uE000';
  while (q.includes(prefix)) prefix += '\uE000';
  const phrases: string[] = [];
  q = q.replace(/"(?:\\.|[^"\\])*"?/g, (phrase) => `${prefix}${phrases.push(phrase) - 1}\uE001`);
  const restore = (text: string): string =>
    text.replace(new RegExp(`${prefix}(\\d+)\uE001`, 'g'), (_, id) => phrases[Number(id)]);
  const includeDomains: string[] = [];
  const excludeDomains: string[] = [];
  q = q.replace(
    /(?:^|\s)(-?)site:([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/gi,
    (_m, neg: string, d: string) => {
      (neg ? excludeDomains : includeDomains).push(d.toLowerCase());
      return ' ';
    },
  );
  const source = restore(q.replace(/\s+/g, ' ').trim());
  const parts = q.split(/\s+OR\s+/i).map((part) => restore(part.replace(/\s+/g, ' ').trim()));
  const cleaned = parts.shift() ?? '';
  return {
    cleaned,
    source,
    includeDomains: [...new Set(includeDomains)],
    excludeDomains: [...new Set(excludeDomains)],
    alternatives: [...new Set(parts.filter((part) => part && part !== cleaned))],
  };
}

/** upstream fusion.js estimateComplexity. */
export function estimateComplexity(query: string): SearchBoostTier {
  if (RESEARCH_SIGNALS.test(query)) return 'complex';
  const n = queryTerms(query).length;
  if (n <= 2) return 'simple';
  if (n <= 4) return 'medium';
  return 'complex';
}

/**
 * Detect mixed CJK + substantial English queries (e.g. "烈焰升腾 The Fire Rises")
 * and split into pure-English and pure-CJK sub-variants so international engines
 * (Bing/DDG/Brave/Exa/Yahoo) get clean English queries and domestic engines
 * (Baidu/Sogou/Bocha) get clean Chinese queries.
 */
export function splitBilingualQueryVariants(query: string): {
  cjk: string | null;
  latin: string | null;
} {
  const cleaned = String(query ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { cjk: null, latin: null };
  const cjkSegments = cleaned.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]+/g) ?? [];
  const latinSegments = cleaned.match(/[A-Za-z][A-Za-z0-9'&.:-]{1,}/g) ?? [];
  const cjkTotal = cjkSegments.reduce((sum, s) => sum + s.length, 0);
  const latinTotal = latinSegments.reduce((sum, s) => sum + s.length, 0);
  if (cjkTotal < 2 || latinTotal < 3) return { cjk: null, latin: null };
  // Preserve meaningful numeric tokens (e.g. years like 2026) with both sides if present
  const cjk = cjkSegments.join(' ').trim();
  const latin = latinSegments.join(' ').trim();
  return {
    cjk: cjk && cjk !== cleaned ? cjk : null,
    latin: latin && latin !== cleaned ? latin : null,
  };
}

const DOMESTIC_CJK_ENGINES = new Set(['baidu', 'sogou', 'bocha']);
const OVERSEAS_LATIN_ENGINES = new Set([
  'ddg',
  'yahoo',
  'brave-web',
  'brave',
  'exa-free',
  'exa',
  'tavily',
]);

/** upstream fusion.js domainSearchQuery — when domain filters are active,
 * prepend `site:` so HTML engines (bing/ddg/yahoo) return in-domain URLs
 * instead of generic homepages. An explicit site: in the query wins.
 */
export function domainSearchQuery(query: string, includeDomains: readonly string[]): string {
  const q = String(query ?? '').trim();
  if (!q || !includeDomains?.length) return q;
  if (/\bsite:/i.test(q)) return q;
  const site = includeDomains.includes('x.com')
    ? 'x.com'
    : includeDomains.includes('twitter.com')
      ? 'twitter.com'
      : includeDomains[0];
  return `site:${site} ${q}`;
}

// ── Fused row shapes ──

export interface FusedProvenance {
  engine: string;
  rank: number;
  variant: string;
  url: string;
  title: string;
  snippet: string;
  published: string | null;
}

export interface MergedInput extends NormalizedHit {
  engines: string[];
  engineRanks: Record<string, number>;
  provenance: FusedProvenance[];
}

/** Post-merge row: deterministic date selection across all provenance observations. */
export interface MergedCandidate extends MergedInput {
  published: string | null;
  dateStatus: 'known' | 'unknown' | 'conflicting';
}

export interface RankedRow extends MergedCandidate, EvidenceScore {
  metadataDelta: number;
  score: number;
}

export interface PublicFusedRow {
  title: string;
  url: string;
  domain: string;
  snippet: string;
  score: number;
  engines: string[];
  kind: 'web' | 'x';
  engineRanks: Record<string, number>;
  scoreVersion: string;
  rankScore: number;
  evidenceScore: number;
  consensusBoost: number;
  metadataDelta: number;
  contributions: Record<string, number>;
  provenance: FusedProvenance[];
  dateStatus: 'known' | 'unknown' | 'conflicting';
  selectionScore?: number;
  id?: string;
  username?: string;
  published?: string;
  content?: string;
}

/** upstream fusion.js publicFusedRow — scoring inputs stay internal; provider-only fields never reach a host contract. */
export function publicFusedRow(r: RankedRow & { selectionScore?: number }): PublicFusedRow {
  const item: PublicFusedRow = {
    title: r.title,
    url: r.url,
    domain: r.domain,
    snippet: r.snippet,
    score: r.score,
    engines: r.engines,
    kind: r.kind,
    engineRanks: r.engineRanks,
    scoreVersion: SCORE_VERSION,
    rankScore: r.rankScore,
    evidenceScore: r.evidenceScore,
    consensusBoost: r.consensusBoost,
    metadataDelta: r.metadataDelta,
    contributions: r.contributions,
    provenance: r.provenance,
    dateStatus: r.dateStatus,
  };
  if (r.selectionScore !== undefined) item.selectionScore = r.selectionScore;
  if (r.id) item.id = r.id;
  if (r.username) item.username = r.username;
  if (r.published) item.published = r.published;
  // Full text from tavily(advanced)/exa — consumers can skip fetch_page for these.
  if (typeof r.content === 'string' && r.content.trim()) item.content = r.content;
  return item;
}

/**
 * upstream fusion.js mergeFusedCandidates — deterministic metadata selection,
 * independent of engine completion/input order. All original observations are
 * kept; a conflicting date is unknown, not first-wins.
 */
export function mergeFusedCandidates(
  rows: readonly MergedInput[],
  query: string,
): MergedCandidate[] {
  const terms = [...new Set(queryTerms(query))];
  const affinity = (text: string): number =>
    terms.filter((t) => String(text).toLowerCase().includes(t)).length;
  const key = (r: MergedInput): string =>
    JSON.stringify([r.url, r.title, r.snippet, r.content ?? '']);
  const ordered = [...rows].sort(
    (a, b) =>
      affinity(`${b.title} ${b.snippet}`) - affinity(`${a.title} ${a.snippet}`) ||
      Math.min(...Object.values(a.engineRanks ?? {})) -
        Math.min(...Object.values(b.engineRanks ?? {})) ||
      key(a).localeCompare(key(b)),
  );
  const merged = dedupeBy(
    ordered.map((r) => ({
      ...r,
      engineRanks: { ...r.engineRanks },
      provenance: [...(r.provenance ?? [])],
    })),
    (r) => resultKey(r),
    (prior, hit) => {
      for (const [engine, rank] of Object.entries(hit.engineRanks ?? {})) {
        prior.engineRanks[engine] = Math.min(prior.engineRanks[engine] ?? Infinity, rank);
      }
      prior.provenance.push(...hit.provenance);
      prior.snippet ||= hit.snippet;
      prior.content ||= hit.content;
      if (!prior.username && hit.username) {
        prior.username = hit.username;
        prior.url = hit.url;
      }
      return prior;
    },
  );
  return merged.map((r) => {
    const provenance = [...new Map(r.provenance.map((p) => [JSON.stringify(p), p])).values()].sort(
      (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)),
    );
    const dates = [...new Set(provenance.map((p) => p.published).filter(Boolean))] as string[];
    return {
      ...r,
      provenance,
      engines: Object.keys(r.engineRanks).sort(),
      published: dates.length === 1 ? dates[0] : null,
      dateStatus: dates.length > 1 ? 'conflicting' : dates.length ? 'known' : 'unknown',
    };
  });
}

/** upstream fusion.js rankFusedRows — preset weights only; unknown dates / lexical mismatch are neutral. */
export function rankFusedRows(
  rows: readonly MergedCandidate[],
  query: string,
  recency: 'day' | 'week' | 'month' | 'year' | null,
  weights: Readonly<Record<string, number>> = SHARED_RANKING_WEIGHTS.balanced,
  now: () => number = Date.now,
): RankedRow[] {
  const halfLifeMs = recency ? RECENCY_HALF_LIFE_DAYS[recency] * 86_400_000 : 0;
  const terms = [...new Set(queryTerms(query))];
  const nowMs = now();
  return rows
    .map((r): RankedRow => {
      const observations = Object.entries(r.engineRanks ?? {}).map(([engine, rank]) => ({
        engine,
        rank,
      }));
      const evidence = scoreEvidence(observations, weights);
      const hay = `${r.title} ${r.snippet}`.toLowerCase();
      const lexical = terms.length ? terms.filter((t) => hay.includes(t)).length / terms.length : 0;
      const date = Date.parse(r.published ?? '');
      // recency remains SOFT. Missing/conflicting/future dates do not earn a bonus.
      const freshness =
        halfLifeMs && Number.isFinite(date) && date <= nowMs && r.dateStatus !== 'conflicting'
          ? Math.pow(0.5, (nowMs - date) / halfLifeMs)
          : 0;
      const metadataDelta = Math.max(
        -SCORE_CONFIG.metadataClip,
        Math.min(
          SCORE_CONFIG.metadataClip,
          SCORE_CONFIG.lexical * lexical + SCORE_CONFIG.freshness * freshness,
        ),
      );
      const score = Math.min(Number.MAX_VALUE, evidence.evidenceScore * (1 + metadataDelta));
      return { ...r, ...evidence, metadataDelta, score, published: r.published ?? null };
    })
    .filter((r) => r.evidenceScore > 0)
    .sort((a, b) => b.score - a.score || resultKey(a).localeCompare(resultKey(b)));
}

// ── fusedSearch orchestration (adapted) ──

/** Per-task engine query options handed to runOne. */
export interface EngineQueryOpts {
  includeDomains: string[];
  excludeDomains: string[];
  recency: 'day' | 'week' | 'month' | 'year' | null;
  depth: 'basic' | 'advanced';
  signal?: AbortSignal;
}

export interface EngineStat {
  used: boolean;
  errors: number;
  attempts: number;
  successes: number;
  note?: string;
  /** Last thrown error (Closure addition) — the runner classifies reason from the typed error, message alone is lossy. */
  error?: unknown;
}

export interface FusedSearchDeps {
  /** Engine dispatcher (runner wires providers + transport bounds here). */
  runOne: (
    engine: string,
    query: string,
    maxPerEngine: number,
    opts: EngineQueryOpts,
  ) => Promise<ProviderHit[]>;
  signal?: AbortSignal;
  now?: () => number;
}

export interface FusedSearchParams {
  query: string;
  /** Explicit query variants (tool param). Merged with OR alternatives, capped by tier. */
  queries?: readonly string[];
  /** Resolved, availability-filtered engine names. */
  engines: readonly string[];
  maxResults?: number;
  maxResultsCap?: number;
  includeDomains?: readonly string[];
  excludeDomains?: readonly string[];
  recency?: 'day' | 'week' | 'month' | 'year' | null;
  tier?: SearchBoostTier | 'auto';
  ranking?: SearchBoostRanking;
  engineWeights?: Readonly<Record<string, number>>;
}

export interface FusedSearchResult {
  query: string;
  queriesUsed: string[];
  scoreVersion: string;
  tier: SearchBoostTier;
  depth: 'basic' | 'advanced';
  engineStats: Record<string, EngineStat>;
  results: PublicFusedRow[];
  truncated: boolean;
  funnel: {
    engineRowsRaw: number;
    uniqueCandidates: number;
    rankedRows: number;
    selectedRows: number;
  };
  tookMs: number;
  warnings: string[];
}

/**
 * upstream fusion.js fusedSearch — fan out engine × variant tasks, normalize,
 * domain-filter, merge (dedup identity), score (consensus + metadata), select
 * (diversity). Engine errors never abort siblings; they land in engineStats +
 * warnings. Caller cancellation propagates (post-fan-out abort check, plus
 * abort re-checks inside providers/transport).
 */
export async function fusedSearch(
  params: FusedSearchParams,
  deps: FusedSearchDeps,
): Promise<FusedSearchResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const maxResults = resultLimit(params.maxResults, Math.min(params.maxResultsCap ?? 10, 10));
  // Upstream fusedSearch default tier is 'medium'; 'auto' estimates from the query.
  const resolvedTier: SearchBoostTier =
    params.tier === 'auto' ? estimateComplexity(params.query) : (params.tier ?? 'medium');
  if (!Object.hasOwn(TIER_VARIANTS, resolvedTier)) throw new Error('Invalid complexity');
  const resolvedDepth: 'basic' | 'advanced' = resolvedTier === 'complex' ? 'advanced' : 'basic';
  const ranking: SearchBoostRanking = params.ranking ?? 'balanced';
  const warnings: string[] = [];
  const engineNames = [...new Set(params.engines ?? [])];
  if (!engineNames.length) warnings.push('No available engines; no implicit fallback');
  deps.signal?.throwIfAborted();

  const parsed = [params.query, ...(params.queries ?? [])].map(preprocessQuery);
  const includeDomains = normalizeDomains([
    ...(params.includeDomains ?? []),
    ...parsed.flatMap((p) => p.includeDomains),
  ]);
  const excludeDomains = normalizeDomains([
    ...(params.excludeDomains ?? []),
    ...parsed.flatMap((p) => p.excludeDomains),
  ]);

  const variantPool = [
    ...new Set(parsed.flatMap((p) => [p.cleaned, ...p.alternatives]).filter(Boolean)),
  ];
  if (variantPool.length === 0) variantPool.push(params.query);
  // Bilingual auto-splitting: when no explicit caller `queries` were provided
  // and the query mixes CJK + English (e.g. "烈焰升腾 The Fire Rises"), route
  // the pure-English variant to overseas engines and pure-CJK to domestic engines.
  const bilingual = !params.queries?.length
    ? splitBilingualQueryVariants(variantPool[0]!)
    : { cjk: null, latin: null };
  // Explicit query variants carry the design's "at most 3" guarantee even on
  // a low tier — an explicit variant list is a deliberate caller choice.
  const variantCap = params.queries?.length
    ? Math.max(params.queries.length, TIER_VARIANTS[resolvedTier])
    : TIER_VARIANTS[resolvedTier];
  const variants = variantPool.slice(0, Math.min(variantCap, 3));

  const maxPerEngine = Math.min(
    20,
    Math.max({ simple: 4, medium: 8, complex: 10 }[resolvedTier], Math.ceil(maxResults * 0.75)),
  );
  const perEngineHits = new Map<string, ProviderHit[]>();
  const engineStats: Record<string, EngineStat> = {};
  for (const e of engineNames)
    engineStats[e] = { used: false, errors: 0, attempts: 0, successes: 0 };

  interface Task {
    engine: string;
    query: string;
  }
  const tasks: Task[] = [];
  const taskSet = new Set<string>();
  const pushTask = (engine: string, q: string): void => {
    const k = `${engine}\u0000${q}`;
    if (taskSet.has(k)) return;
    taskSet.add(k);
    tasks.push({ engine, query: q });
  };
  for (const e of engineNames) pushTask(e, variants[0]);
  for (let i = 1; i < variants.length; i++) {
    for (const e of engineNames) pushTask(e, variants[i]);
  }
  if (bilingual.latin) {
    for (const e of engineNames) {
      if (OVERSEAS_LATIN_ENGINES.has(e) || e === 'bing' || e === 'searxng-builtin') {
        pushTask(e, bilingual.latin);
      }
    }
  }
  if (bilingual.cjk) {
    for (const e of engineNames) {
      if (DOMESTIC_CJK_ENGINES.has(e) || e === 'bing' || e === 'searxng-builtin') {
        pushTask(e, bilingual.cjk);
      }
    }
  }
  const queriesUsed = [...new Set(tasks.map((t) => t.query))];

  await Promise.all(
    tasks.map(async (task) => {
      const key = `${task.engine}\u0000${task.query}`;
      engineStats[task.engine].used = true;
      engineStats[task.engine].attempts += 1;
      try {
        const hits = await deps.runOne(task.engine, task.query, maxPerEngine, {
          includeDomains,
          excludeDomains,
          recency: params.recency ?? null,
          depth: resolvedDepth,
          signal: deps.signal,
        });
        engineStats[task.engine].successes += 1;
        perEngineHits.set(key, hits);
      } catch (err) {
        engineStats[task.engine].errors += 1;
        engineStats[task.engine].note = (err instanceof Error ? err.message : String(err)).slice(
          0,
          120,
        );
        engineStats[task.engine].error = err;
        perEngineHits.set(key, []);
      }
    }),
  );

  deps.signal?.throwIfAborted();
  for (const [name, stat] of Object.entries(engineStats)) {
    if (stat.errors)
      warnings.push(`${name}: ${stat.errors}/${stat.attempts} attempts failed (${stat.note})`);
  }

  // merge: normalize → domain-filter → provenance rows (one row per engine observation)
  const candidates: MergedInput[] = tasks.flatMap((task) =>
    (perEngineHits.get(`${task.engine}\u0000${task.query}`) ?? []).flatMap((raw, rank) => {
      const hit = normalizeSearchHit(raw);
      if (!hit || !matchesDomains(hit.url, includeDomains, excludeDomains)) return [];
      const providerRank =
        Number.isSafeInteger(raw.providerRank) && (raw.providerRank as number) >= 1
          ? (raw.providerRank as number) - 1
          : rank;
      const engine = logicalEngine(task.engine);
      const merged: MergedInput = {
        ...hit,
        engines: [engine],
        engineRanks: { [engine]: providerRank + 1 },
        provenance: [
          {
            engine,
            rank: providerRank + 1,
            variant: task.query,
            url: hit.url,
            title: hit.title,
            snippet: hit.snippet,
            published: hit.published,
          },
        ],
      };
      return [merged];
    }),
  );
  const mergedRows = mergeFusedCandidates(candidates, params.query);
  const weights = resolveEffectiveWeights(engineNames, ranking, params.engineWeights);
  const ranked = rankFusedRows(mergedRows, params.query, params.recency ?? null, weights, now);
  const { results: capped, truncated } = selectDiverse(ranked, {
    limit: maxResults,
    includeDomains,
  });

  return {
    query: params.query,
    queriesUsed,
    scoreVersion: SCORE_VERSION,
    tier: resolvedTier,
    depth: resolvedDepth,
    engineStats,
    results: capped.map(publicFusedRow),
    truncated,
    funnel: {
      engineRowsRaw: candidates.length,
      uniqueCandidates: mergedRows.length,
      rankedRows: ranked.length,
      selectedRows: capped.length,
    },
    tookMs: now() - started,
    warnings,
  };
}
