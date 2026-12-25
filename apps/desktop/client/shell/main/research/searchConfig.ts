/**
 * Search config sidecar + engine resolution (Story 3.6 WP4, R2 / design D9).
 *
 * Two concerns:
 *
 *   1. `search-config.yaml` sidecar IO — mirror of `research-net.yaml` (configIpc
 *      model dir + parseFlatYaml + atomicWrite; absent/corrupt/schema-invalid
 *      file degrades to the default so a broken config never bricks search).
 *      Arrays ride indexed flat keys (`engineOrder.0`; wiki site overrides ride
 *      object-array keys `wikiSites.0.id`, … — the established models-array
 *      sidecar pattern; FlatConfig has no arrays). Legacy persisted
 *      `searxngUrls` / `searxngLocalhostProbe` keys are silently ignored on read
 *      and legacy `searxng-local` engine ids migrate to `searxng-builtin`.
 *      API keys are safeStorage-encrypted via the configIpc helpers (hand-edited
 *      plaintext still reads — decrypt passes non-encrypted shapes through).
 *   2. `buildEngineAdapters` — config → ordered adapter list, skipping engines
 *      whose prerequisites are absent (no key → no tavily/bocha; unknown ids
 *      skipped for forward compat).
 */
import path from 'node:path';
import {
  DEFAULT_SEARCH_CONFIG,
  DEFAULT_SEARCH_ENGINE_ORDER,
  SEARCH_API_ENGINE_IDS,
  flatQuoted,
  parseFlatYaml,
  stringifyFlatYaml,
  searchConfigSchema,
  type FlatQuotedString,
  type SearchConfig,
  type WikiSiteOverride,
} from '@closure/shared-contracts';
import { getModelDir } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  decryptSecret,
  encryptSecret,
  readVaultFileSync,
  writeVaultFileSync,
} from '@closure/shell-core/security/strictSecretVault';
import { EngineGate } from '@closure/shell-core/research/netGuard';
import { EngineUnavailableError, type EngineAdapter, type EngineFetcher } from './searchEngines';
import {
  buildSearchBoostEngineRegistry,
  httpFromEngineFetcher,
  type SearchBoostEngineEntry,
  type SearchBoostEngineSpec,
  type SearchBoostHttpFn,
} from './searchBoostEngines';
import {
  createSearchBoostRunBounds,
  SEARCH_BOOST_HTTP_BUDGET,
  SEARCH_BOOST_PREFERRED_GROUP_DEADLINE_MS,
  searchBoostHttp,
  type SearchBoostInnerFetch,
} from './searchBoostTransport';
import { PER_ENGINE_RESULT_CAP } from './searchChain';

// ── Sidecar IO ──

function getSearchConfigPath(): string {
  return path.join(getModelDir(), 'search-config.yaml');
}

/**
 * Read `engineOrder.0`, `engineOrder.1`, … (absent → undefined; in the
 * default mode an all-empty list also reads as undefined).
 *
 * `verbatim` mode pushes each indexed string AS WRITTEN — no trim, no
 * whitespace drop. Used ONLY for enabledApiEngines: its entries are opaque
 * nonempty ids (schema: `z.array(z.string().min(1)).min(1)`), where
 * `[' brave ']` is an unknown, INERT id and trimming/dropping it at load
 * would either silently enable a paid provider (' brave '→'brave') or
 * silently rewrite the user's stored list. engineOrder/searxngUrls keep
 * the established trim-and-drop policy.
 */
function readIndexedStrings(
  raw: Record<string, unknown>,
  prefix: string,
  opts: { verbatim?: boolean } = {},
): string[] | undefined {
  const out: string[] = [];
  for (let i = 0; ; i++) {
    const v = raw[`${prefix}.${i}`];
    if (typeof v !== 'string') break;
    if (opts.verbatim) {
      out.push(v);
      continue;
    }
    const t = v.trim();
    if (t) out.push(t);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Read `wikiSites.0.id`, `wikiSites.0.name`, … — the object-array sidecar pattern
 * (mirror of readKeyFile's `models.${i}.*` keys). A row missing any required
 * field STOPS the walk (trailing garbage never corrupts earlier rows); the
 * schema then re-validates whatever was collected.
 */
function readWikiSiteOverrides(raw: Record<string, unknown>): WikiSiteOverride[] | undefined {
  const out: WikiSiteOverride[] = [];
  for (let i = 0; ; i++) {
    const id = raw[`wikiSites.${i}.id`];
    const name = raw[`wikiSites.${i}.name`];
    const apiBaseUrl = raw[`wikiSites.${i}.apiBaseUrl`];
    const searchKind = raw[`wikiSites.${i}.searchKind`];
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      typeof name !== 'string' ||
      !name.trim() ||
      typeof apiBaseUrl !== 'string' ||
      !apiBaseUrl.trim() ||
      (searchKind !== 'opensearch' && searchKind !== 'fulltext')
    )
      break;
    out.push({
      id: id.trim(),
      name: name.trim(),
      apiBaseUrl: apiBaseUrl.trim(),
      searchKind,
      ...(raw[`wikiSites.${i}.fulltextOnMirror`] === true ? { fulltextOnMirror: true } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

export interface SearchConfigKeyPresence {
  tavily: boolean;
  bocha: boolean;
  anysearch: boolean;
  brave: boolean;
  exa: boolean;
  xai: boolean;
  grok: boolean;
}

export interface SearchConfigViewRead {
  config: SearchConfig;
  keyPresence: SearchConfigKeyPresence;
}

const EMPTY_SEARCH_KEY_PRESENCE: SearchConfigKeyPresence = {
  tavily: false,
  bocha: false,
  anysearch: false,
  brave: false,
  exa: false,
  xai: false,
  grok: false,
};

function hasNonEmptyCiphertext(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Migrate legacy `engineOrder` ids persisted by older versions:
 * - `'searxng-local'` → `'searxng-builtin'`
 * - external `'searxng'` is dropped (external manual SearXNG removed)
 */
function migrateLegacyEngineOrder(order: string[] | undefined): string[] | undefined {
  if (!order) return undefined;
  const seen = new Set<string>();
  const migrated: string[] = [];
  for (const rawId of order) {
    if (rawId === 'searxng') continue;
    const id = rawId === 'searxng-local' ? 'searxng-builtin' : rawId;
    if (!seen.has(id)) {
      seen.add(id);
      migrated.push(id);
    }
  }
  return migrated.length > 0 ? migrated : undefined;
}

/**
 * Fast view-only reader for `research:load-config`: inspects ciphertext presence
 * (`Boolean(ciphertext)`) without invoking DPAPI `safeStorage.decryptString`.
 * Plaintext decryption happens ONLY in `readSearchConfig()` when executing a
 * search or merging secrets during save.
 */
export function readSearchConfigForView(): SearchConfigViewRead {
  try {
    const p = getSearchConfigPath();
    const content = readVaultFileSync(p);
    if (content === null) {
      return {
        config: { ...DEFAULT_SEARCH_CONFIG },
        keyPresence: { ...EMPTY_SEARCH_KEY_PRESENCE },
      };
    }
    const raw = parseFlatYaml(content) as Record<string, unknown>;
    const parsed = searchConfigSchema.safeParse({
      engineOrder: migrateLegacyEngineOrder(readIndexedStrings(raw, 'engineOrder')),
      enabledApiEngines: readIndexedStrings(raw, 'enabledApiEngines', { verbatim: true }),
      disabledFreeEngines: readIndexedStrings(raw, 'disabledFreeEngines'),
      jinaFallbackEnabled:
        typeof raw.jinaFallbackEnabled === 'boolean' ? raw.jinaFallbackEnabled : undefined,
      xAuthMode:
        raw.xAuthMode === 'xai' || raw.xAuthMode === 'grok' || raw.xAuthMode === 'anonymous'
          ? raw.xAuthMode
          : undefined,
      xModel: typeof raw.xModel === 'string' && raw.xModel.trim() ? raw.xModel : undefined,
      grokClientVersion:
        typeof raw.grokClientVersion === 'string' && raw.grokClientVersion.trim()
          ? raw.grokClientVersion
          : undefined,
      redditArchiveEnabled:
        typeof raw.redditArchiveEnabled === 'boolean' ? raw.redditArchiveEnabled : undefined,
      wikiSitesOverrides: readWikiSiteOverrides(raw),
    });
    if (!parsed.success) {
      return {
        config: { ...DEFAULT_SEARCH_CONFIG },
        keyPresence: { ...EMPTY_SEARCH_KEY_PRESENCE },
      };
    }
    return {
      config: parsed.data,
      keyPresence: {
        tavily: hasNonEmptyCiphertext(raw.tavilyApiKey),
        bocha: hasNonEmptyCiphertext(raw.bochaApiKey),
        anysearch: hasNonEmptyCiphertext(raw.anysearchApiKey),
        brave: hasNonEmptyCiphertext(raw.braveApiKey),
        exa: hasNonEmptyCiphertext(raw.exaApiKey),
        xai: hasNonEmptyCiphertext(raw.xaiApiKeyEncrypted),
        grok: hasNonEmptyCiphertext(raw.grokSessionEncrypted),
      },
    };
  } catch {
    return { config: { ...DEFAULT_SEARCH_CONFIG }, keyPresence: { ...EMPTY_SEARCH_KEY_PRESENCE } };
  }
}

/**
 * Read the persisted search config. Absent/corrupt/schema-invalid file degrades
 * to the default (zero-key chain) — never throws.
 */
export function readSearchConfig(): SearchConfig {
  try {
    const p = getSearchConfigPath();
    const content = readVaultFileSync(p);
    if (content === null) return { ...DEFAULT_SEARCH_CONFIG };
    const raw = parseFlatYaml(content) as Record<string, unknown>;
    const decodeKey = (value: unknown): string | undefined =>
      typeof value === 'string' && value.trim()
        ? decryptSecret(value, { allowLegacyPlaintextRead: true })
        : undefined;
    const parsed = searchConfigSchema.safeParse({
      engineOrder: migrateLegacyEngineOrder(readIndexedStrings(raw, 'engineOrder')),
      tavilyApiKey: decodeKey(raw.tavilyApiKey),
      bochaApiKey: decodeKey(raw.bochaApiKey),
      anysearchApiKey: decodeKey(raw.anysearchApiKey),
      braveApiKey: decodeKey(raw.braveApiKey),
      exaApiKey: decodeKey(raw.exaApiKey),
      enabledApiEngines: readIndexedStrings(raw, 'enabledApiEngines', { verbatim: true }),
      disabledFreeEngines: readIndexedStrings(raw, 'disabledFreeEngines'),
      jinaFallbackEnabled:
        typeof raw.jinaFallbackEnabled === 'boolean' ? raw.jinaFallbackEnabled : undefined,
      // X child: secrets stay ENCRYPTED at this layer — only the selected
      // mode's credential is decrypted lazily (searchBoostXAuth).
      xAuthMode:
        raw.xAuthMode === 'xai' || raw.xAuthMode === 'grok' || raw.xAuthMode === 'anonymous'
          ? raw.xAuthMode
          : undefined,
      xModel: typeof raw.xModel === 'string' && raw.xModel.trim() ? raw.xModel : undefined,
      grokClientVersion:
        typeof raw.grokClientVersion === 'string' && raw.grokClientVersion.trim()
          ? raw.grokClientVersion
          : undefined,
      xaiApiKeyEncrypted:
        typeof raw.xaiApiKeyEncrypted === 'string' && raw.xaiApiKeyEncrypted.trim()
          ? raw.xaiApiKeyEncrypted
          : undefined,
      grokSessionEncrypted:
        typeof raw.grokSessionEncrypted === 'string' && raw.grokSessionEncrypted.trim()
          ? raw.grokSessionEncrypted
          : undefined,
      // Reddit child: experimental archive switch (absent sidecar key = false).
      redditArchiveEnabled:
        typeof raw.redditArchiveEnabled === 'boolean' ? raw.redditArchiveEnabled : undefined,
      wikiSitesOverrides: readWikiSiteOverrides(raw),
    });
    return parsed.success ? parsed.data : { ...DEFAULT_SEARCH_CONFIG };
  } catch {
    return { ...DEFAULT_SEARCH_CONFIG };
  }
}

/**
 * Persist the search config (write path, consumed by the WP10 settings UI).
 * Validates via the schema — an invalid config throws ZodError to the caller
 * instead of silently persisting a dead chain. Never writes plaintext API keys
 * when OS credential encryption is unavailable (Fail-Closed via StrictSecretVault).
 */
export function writeSearchConfig(config: SearchConfig): void {
  const parsed = searchConfigSchema.parse(config);
  const p = getSearchConfigPath();
  const flat: Record<string, string | number | boolean | null | FlatQuotedString> = {
    // Optional boolean: always written explicitly so an unrelated aggregate
    // save RETAINS the persisted value (absent sidecar value reads as false).
    jinaFallbackEnabled: parsed.jinaFallbackEnabled ?? false,
    // X child: ordinary strings carry '' when cleared (schema min(1) means
    // cleared values arrive as undefined and the key is OMITTED — an absent
    // sidecar key reads back as not-configured, which is the cleared state).
    ...(parsed.xAuthMode ? { xAuthMode: parsed.xAuthMode } : {}),
    ...(parsed.xModel ? { xModel: flatQuoted(parsed.xModel) } : {}),
    ...(parsed.grokClientVersion
      ? { grokClientVersion: flatQuoted(parsed.grokClientVersion) }
      : {}),
    // Secrets arrive PRE-ENCRYPTED from the IPC layer (validated first);
    // writeSearchConfig never handles raw X key material.
    ...(parsed.xaiApiKeyEncrypted ? { xaiApiKeyEncrypted: parsed.xaiApiKeyEncrypted } : {}),
    ...(parsed.grokSessionEncrypted ? { grokSessionEncrypted: parsed.grokSessionEncrypted } : {}),
    // Reddit child: persist explicitly when the aggregate save resolved a
    // boolean (retention is the IPC merge's job — an absent key reads false).
    ...(parsed.redditArchiveEnabled !== undefined
      ? { redditArchiveEnabled: parsed.redditArchiveEnabled }
      : {}),
  };
  parsed.engineOrder?.forEach((id, i) => {
    flat[`engineOrder.${i}`] = id;
  });
  parsed.enabledApiEngines?.forEach((id, i) => {
    // flatQuoted (CR-6 per-value opt-in): a bare `true`/`false`/`null` or
    // strict-decimal id (`123`) would re-parse as boolean/number/null and
    // the indexed-string walk would drop it — quote every id so the opaque
    // string round-trips exactly (mirror of custom-header values).
    flat[`enabledApiEngines.${i}`] = flatQuoted(id);
  });
  parsed.disabledFreeEngines?.forEach((id, i) => {
    flat[`disabledFreeEngines.${i}`] = flatQuoted(id);
  });
  parsed.wikiSitesOverrides?.forEach((site, i) => {
    flat[`wikiSites.${i}.id`] = site.id;
    flat[`wikiSites.${i}.name`] = site.name;
    flat[`wikiSites.${i}.apiBaseUrl`] = site.apiBaseUrl;
    flat[`wikiSites.${i}.searchKind`] = site.searchKind;
    if (site.fulltextOnMirror) flat[`wikiSites.${i}.fulltextOnMirror`] = true;
  });
  if (parsed.tavilyApiKey) flat.tavilyApiKey = encryptSecret(parsed.tavilyApiKey);
  if (parsed.bochaApiKey) flat.bochaApiKey = encryptSecret(parsed.bochaApiKey);
  if (parsed.anysearchApiKey) flat.anysearchApiKey = encryptSecret(parsed.anysearchApiKey);
  if (parsed.braveApiKey) flat.braveApiKey = encryptSecret(parsed.braveApiKey);
  if (parsed.exaApiKey) flat.exaApiKey = encryptSecret(parsed.exaApiKey);
  writeVaultFileSync(p, stringifyFlatYaml(flat));
}

// ── Engine resolution ──

export interface BuildEnginesDeps {
  /** Fetcher seam for the built adapters (tests inject fixtures; bypasses the bounded transport). */
  fetcher?: EngineFetcher;
  /** Inner-transport seam for the real (bounded) path (tests inject fixtures). */
  innerFetch?: SearchBoostInnerFetch;
  /** Envelope overrides (tests pin tiny budgets to verify the shared bound). */
  runBounds?: { httpBudget?: number; groupDeadlineMs?: number };
}

/**
 * Config → engine spec for the ONE registry. `explicitEngineIds` (an explicit
 * engineOrder) force-enables keyed API engines: listing `bocha`/`tavily` by
 * hand is a deliberate user selection and must keep working even before the
 * held IPC lands a UI for `enabledApiEngines` — the automatic pool NEVER
 * passes ids here, so storing keys alone still never fans out to paid
 * providers.
 */
export function engineSpecFromConfig(
  config: SearchConfig,
  explicitEngineIdsOrLegacyProbe?: ReadonlySet<string> | boolean,
  explicitEngineIds?: ReadonlySet<string>,
): SearchBoostEngineSpec {
  const resolvedExplicit =
    explicitEngineIdsOrLegacyProbe instanceof Set
      ? explicitEngineIdsOrLegacyProbe
      : explicitEngineIds;
  const enabled = new Set(
    (config.enabledApiEngines ?? []).filter((id): id is (typeof SEARCH_API_ENGINE_IDS)[number] =>
      (SEARCH_API_ENGINE_IDS as readonly string[]).includes(id),
    ),
  );
  if (resolvedExplicit) {
    for (const id of resolvedExplicit) {
      if ((SEARCH_API_ENGINE_IDS as readonly string[]).includes(id))
        enabled.add(id as (typeof SEARCH_API_ENGINE_IDS)[number]);
    }
  }
  return {
    keys: {
      ...(config.tavilyApiKey ? { tavily: config.tavilyApiKey } : {}),
      ...(config.bochaApiKey ? { bocha: config.bochaApiKey } : {}),
      ...(config.anysearchApiKey ? { anysearch: config.anysearchApiKey } : {}),
      ...(config.braveApiKey ? { brave: config.braveApiKey } : {}),
      ...(config.exaApiKey ? { exa: config.exaApiKey } : {}),
    },
    enabledApiEngines: enabled,
    searxngUrls: [],
    searxngLocalProbeHit: false,
  } as SearchBoostEngineSpec;
}

/**
 * Process-shared transport-level host gate for the sequential real path:
 * concurrent explicit-order invocations must not multiply per-host pressure
 * (the envelope itself is per-invocation; the host spacing is global, like
 * the chain-level gate the handler already shares).
 */
const sequentialTransportGate = new EngineGate();

/**
 * Resolve the ordered adapter list for a SEQUENTIAL chain run.
 *
 * 10-11 pools child: production search splits into TWO paths — an explicit
 * `engineOrder` keeps this sequential first-hit-wins walk; an ABSENT order now
 * takes the automatic fusion path (searchBoostRunner), which never reaches
 * this function. The absent-order default stays strictly keyless — storing any
 * key adds NOTHING to the default chain. All engines come from the ONE
 * search-boost registry.
 */
export function buildEngineAdapters(
  config: SearchConfig,
  deps: BuildEnginesDeps = {},
): EngineAdapter[] {
  const explicitOrder = config.engineOrder;
  // Keyed engines (tavily/bocha/anysearch/brave/exa) NEVER queue-jump the
  // absent-order default — paid selection is explicit engineOrder only.
  const order = explicitOrder ?? [...DEFAULT_SEARCH_ENGINE_ORDER];

  const spec = engineSpecFromConfig(config, explicitOrder ? new Set(explicitOrder) : undefined);
  if (deps.fetcher) spec.compatFetcher = deps.fetcher;
  const registry = buildSearchBoostEngineRegistry(spec);

  // SHARED per-invocation legacy envelope (root follow-up fix #3): one real
  // explicit-order invocation owns ONE bounds object across all selected
  // adapters — the 45 s outer call budget and the physical-call budget cover
  // handshakes, redirects AND fallback cumulatively; a later engine cannot
  // refresh them. Created LAZILY on the first adapter.search so an idle
  // build→run gap does not eat the deadline; the transport-level host gate
  // above is process-shared. The run signal is bound at adapter.search time —
  // the sequential flight hands each adapter the SHARED run's controller
  // signal, preserving waiter cancellation isolation.
  let sharedEnvelope: ReturnType<typeof createSearchBoostRunBounds> | undefined;
  const envelope = (): ReturnType<typeof createSearchBoostRunBounds> => {
    if (!sharedEnvelope) {
      sharedEnvelope = createSearchBoostRunBounds({
        groupDeadlineMs:
          deps.runBounds?.groupDeadlineMs ?? SEARCH_BOOST_PREFERRED_GROUP_DEADLINE_MS,
        httpBudget: deps.runBounds?.httpBudget ?? SEARCH_BOOST_HTTP_BUDGET,
        gate: sequentialTransportGate,
        allowlist: [],
      });
    }
    return sharedEnvelope;
  };

  const adapters: EngineAdapter[] = [];
  for (const id of order) {
    const entry = registry[id];
    if (!entry) continue; // unknown/unavailable id — skipped (forward compat)
    adapters.push(registryEntryAsAdapter(entry, deps, envelope));
  }
  return adapters;
}

/**
 * Sequential-chain view of a registry entry: EngineAdapter shape over the
 * upstream provider. Test path rides `deps.fetcher`; the real path binds the
 * invocation's SHARED legacy envelope (45 s outer deadline + cumulative
 * physical-call budget across every selected adapter) with the run signal
 * attached at adapter.search time — the sequential flight hands adapters the
 * shared run's controller signal, so waiter cancellation isolation holds.
 */
function registryEntryAsAdapter(
  entry: SearchBoostEngineEntry,
  deps: BuildEnginesDeps,
  envelope: () => ReturnType<typeof createSearchBoostRunBounds>,
): EngineAdapter {
  const kind: EngineAdapter['kind'] =
    entry.kind === 'api'
      ? 'configured'
      : entry.kind === 'free'
        ? entry.name === 'anysearch'
          ? 'configured' // third-party cloud service (historical semantics)
          : 'builtin'
        : entry.name === 'searxng' || entry.name === 'bocha'
          ? 'configured'
          : 'builtin';
  return {
    id: entry.name,
    kind,
    hosts: entry.hosts,
    async search(query, signal) {
      const http: SearchBoostHttpFn = deps.fetcher
        ? httpFromEngineFetcher(deps.fetcher, signal)
        : (url, init, opts) => {
            const bounds = envelope();
            // Bind the run signal IN PLACE — spreading the bounds would copy
            // the primitive httpBudget/deadline by value and re-fund every
            // call; the invocation's shared envelope must stay one object.
            // Safe to mutate: the object is per-invocation and the sequential
            // chain hands every adapter the SAME flight-controller signal,
            // one adapter at a time.
            bounds.signal = signal;
            return searchBoostHttp(bounds, url, init ?? {}, opts ?? {}, deps.innerFetch);
          };
      const hits = await entry.search(
        query,
        PER_ENGINE_RESULT_CAP,
        {
          includeDomains: [],
          excludeDomains: [],
          recency: null,
          depth: 'basic',
          // Explicit listing = deliberate selection → keyed anysearch sends
          // its key here (the entry is keyed-ready — kind 'api' — exactly when
          // key AND (enabledApiEngines ∋ anysearch OR the explicit order
          // lists it); engineSpecFromConfig folds the explicit ids in).
          anysearchKeyed: entry.name === 'anysearch' && entry.kind === 'api',
        },
        { http },
      );
      if (hits.length === 0) {
        throw new EngineUnavailableError(entry.name, 'empty', `「${query}」无搜索结果`);
      }
      return hits.map((h) => ({
        title: h.title,
        url: h.url,
        snippet: h.snippet ?? '',
        engine: entry.name,
        ...(h.published ? { published: h.published } : {}),
      }));
    },
  };
}
