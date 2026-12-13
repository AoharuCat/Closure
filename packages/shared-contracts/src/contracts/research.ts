import { z } from 'zod';

// ── Story 3.6 research tools contracts ──
//
// Home for the research tool family's cross-package contracts (shell ↔ UI).
// WP2 lands the network tier (`ResearchNetConfig`, R13 / design D6); later work
// packages extend this file with the search-engine config (WP4 `searchConfig`),
// the document-parser endpoint config (WP6 `docParserConfig`), and the wiki site
// registry (WP3) — mirror of how `closure-craft-retrieval.ts` grew per-story.
//
// All research outbound goes through Electron `net.fetch` on the dedicated
// `research` partition session (P2, CR 2026-08-15 — the proxy tier NEVER
// touches defaultSession, so a research proxy setting cannot change proxying
// for the whole app; Chromium still honors the system proxy incl. WPAD/PAC,
// which is the entire reason the session fetch is the seam,
// web-search-design-survey). The three proxy tiers map onto
// `<research session>.setProxy`:
//   system → {mode:'system'}                       (default, zero-config)
//   custom → {proxyRules: url, proxyBypassRules}   (Cherry Studio mirror)
//   off    → {mode:'direct'}
// Known limitation: session-level proxy AUTHENTICATION is not supported
// (Electron #21269) — the settings page must surface it (WP10).

import { researchNetConfigSchema, type ResearchNetConfigView } from './researchNet';
export * from './researchNet';

// ── Story 3.6 WP3/WP10: wiki site registry contracts (R1 / design D8+D14) ──

/**
 * How `wiki_search` queries a site: 'opensearch' = title-prefix only (official
 * moegirl blocks api.php fulltext); 'fulltext' = api.php list=search works
 * (fulltext ⊇ prefix). Mirrors the shell-side `WikiSite.searchKind` union — the
 * settings UI and the sidecar round-trip through this contract.
 */
export const wikiSearchKindSchema = z.enum(['opensearch', 'fulltext']);

/**
 * A user-defined wiki site (settings page「自定义站点」, design D14). Structurally
 * the shell-side `WikiSite` minus internal flags the UI cannot edit —
 * `loadWikiSites(overrides)` merges these after the read-only presets and drops
 * any id that collides with a preset.
 */
export const wikiSiteOverrideSchema = z.object({
  /** Stable tool-param id (e.g. 'prts'); must not collide with a preset id. */
  id: z.string().trim().min(1),
  /** Human-readable name shown in tool outputs. */
  name: z.string().trim().min(1),
  /**
   * API base URL without trailing slash — endpoints hang off the root.
   * `.url()` (P10, CR 2026-08-15): a malformed base URL must be rejected at
   * the schema boundary instead of exploding at URL-build time inside the
   * handlers.
   */
  apiBaseUrl: z.string().trim().min(1).url(),
  searchKind: wikiSearchKindSchema,
  /** Site's api.php is fully accessible (mirror-grade) — enables the degraded `api.php?action=parse` read path. */
  fulltextOnMirror: z.boolean().optional(),
});

export type WikiSiteOverride = z.infer<typeof wikiSiteOverrideSchema>;

// ── Story 3.6 WP4: search-engine chain config (R2 / design D9) ──

/**
 * Known engine ids the chain executor can dispatch on. NOT a closed enum on
 * `engineOrder` (open strings, unknown ids silently skipped at adapter-build
 * time) — a stale/future id in a persisted sidecar must not brick the whole
 * config into schema-degrade-to-default.
 *
 * `yahoo` / `exa-free` join from the search-boost free pool (10-11 pools
 * child); `exa` / `brave` are keyed API engines.
 */
export const SEARCH_ENGINE_IDS = [
  'searxng-builtin',
  'bing',
  'baidu',
  'ddg',
  'yahoo',
  'exa-free',
  'tavily',
  'brave',
  'exa',
  'bocha',
  'anysearch',
] as const;
export type SearchEngineId = (typeof SEARCH_ENGINE_IDS)[number];

/**
 * SearchBoost stable free pool (vendored upstream `routing.js` ENGINE_POOLS.free)
 * — the keyless engines an AUTOMATIC (no explicit engineOrder) search fans out
 * to in parallel. The automatic/free pool is STRICTLY these engines plus the
 * keyless Closure builtin/compat engines (built-in managed SearXNG `searxng-builtin`
 * and baidu) — storing any key never adds a paid provider to it, and
 * anysearch keeps its ANONYMOUS route here even when a key is stored/enabled.
 * Keyed providers run only through explicit `enabledApiEngines` opt-in (api/
 * hybrid pool) or a deliberate explicit `engineOrder` selection.
 */
export const SEARCH_BOOST_FREE_ENGINE_IDS = [
  'bing',
  'ddg',
  'yahoo',
  'exa-free',
  'anysearch',
] as const;

/**
 * Keyed API engines gated behind explicit `enabledApiEngines` opt-in + a
 * stored key before they are ever called: the vendored upstream api pool
 * (tavily/brave/exa/anysearch) plus Closure's bocha (博查, paid Bing-compatible
 * API — added here so it carries the same explicit paid opt-in gate; upstream
 * `routing.js` ENGINE_POOLS.api is the first four only). Storing a key alone
 * never fans out to paid providers in any default path.
 */
export const SEARCH_API_ENGINE_IDS = ['tavily', 'brave', 'exa', 'anysearch', 'bocha'] as const;

/**
 * Default chain order (D9): built-in managed SearXNG (`searxng-builtin`) first
 * when available, then the zero-key HTML chain. `ddg` is the overseas fallback
 * (unreachable from mainland networks — fails are silently skipped by the chain).
 */
export const DEFAULT_SEARCH_ENGINE_ORDER: readonly string[] = [
  'searxng-builtin',
  'bing',
  'baidu',
  'ddg',
];

/**
 * Search-engine chain config (persisted as the `search-config.yaml` sidecar in
 * configIpc's model dir, mirror of `research-net.yaml`).
 *
 * Optional arrays carry the two-state contract (`.min(1)` rejects a meaning-
 * less empty `[]`, spec core/interface-contracts) — absence = "not configured".
 * Legacy persisted fields (`searxngUrls`, `searxngLocalhostProbe`) are
 * tolerated and ignored on load (non-strict schema).
 * `anysearchApiKey` is OPTIONAL: AnySearch answers anonymously at a lower
 * quota (anysearch-and-serp-libs-survey §1.3), so the engine activates with or
 * without a key once listed in engineOrder.
 */
export const searchConfigSchema = z.object({
  /** Engine ids in priority order. Unknown ids are skipped at adapter-build time. */
  engineOrder: z.array(z.string().min(1)).min(1).optional(),
  /** Free search engines explicitly disabled via settings capsules (e.g. ['ddg', 'sogou']). */
  disabledFreeEngines: z.array(z.string().min(1)).optional(),
  tavilyApiKey: z.string().trim().min(1).optional(),
  bochaApiKey: z.string().trim().min(1).optional(),
  /** Optional — anonymous access works (lower quota). */
  anysearchApiKey: z.string().trim().min(1).optional(),
  braveApiKey: z.string().trim().min(1).optional(),
  exaApiKey: z.string().trim().min(1).optional(),
  /**
   * Explicitly opted-in keyed API engines (SearchBoost API pool — members of
   * `SEARCH_API_ENGINE_IDS`). An engine listed here is only called when its
   * key is ALSO stored — enable + key is the gate; storing a key alone never
   * fans out to paid providers. Open strings (mirror of engineOrder): unknown
   * ids are filtered at consumption, a typo never bricks the sidecar.
   */
  enabledApiEngines: z.array(z.string().min(1)).min(1).optional(),
  /**
   * Anonymous Jina reader backup for web_fetch (fetch child, default OFF;
   * ABSENT = false — consumers test `=== true`).
   * When false, ZERO reader requests are ever made. When true, the reader is
   * still limited to eligible anonymous public targets (no credentials
   * forwarded; target URL only). The saved user setting is the sole
   * authority — no tool call can enable it.
   */
  jinaFallbackEnabled: z.boolean().optional(),
  /**
   * X community route auth mode (X child, root-ui/contract-20261019):
   * `anonymous` (default — never touches stored credentials), `xai`
   * (explicit API key route) or `grok` (explicit imported-session route).
   * Selecting an authenticated mode is necessary but NOT sufficient — the
   * matching credential/model fields must exist; the runtime explains and
   * refuses the route otherwise (never guesses, never reads home/env).
   */
  xAuthMode: z.enum(['anonymous', 'xai', 'grok']).optional(),
  /**
   * User-configured model id for the authenticated X route. ORDINARY string
   * (root clarification): persisted trimmed; cleared by writing ''/omission
   * at the IPC boundary per the non-secret semantics. Absent = not
   * configured → authenticated routes refuse explainably.
   */
  xModel: z.string().trim().min(1).max(200).optional(),
  /** Explicit Grok client version (grok route; machine CLI version is never read). */
  grokClientVersion: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\r\n]*$/)
    .optional(),
  /**
   * xAI API key, stored ENCRYPTED (safeStorage) — the raw key never appears
   * in the sidecar. Decryption happens lazily for the selected xai mode only.
   */
  xaiApiKeyEncrypted: z.string().min(1).optional(),
  /**
   * Imported Grok session JSON (validated structure+issuer) stored ENCRYPTED.
   * Refreshes update ONLY this Closure-owned copy.
   */
  grokSessionEncrypted: z.string().min(1).optional(),
  /**
   * Experimental Reddit archive provider (Reddit child, default OFF;
   * ABSENT = false — consumers test `=== true`). When false, ZERO Arctic
   * archive requests are made (search, reads, prefetch, expansion). When
   * true it is still the EXPERIMENTAL archive route: bounded small queries
   * only, archive (not live) coverage. Enabling is a user convenience, NOT
   * a service/data redistribution clearance.
   */
  redditArchiveEnabled: z.boolean().optional(),
  /** Custom user wiki sites (D14「预设只读+自定义增删」) merged after the presets by loadWikiSites. */
  wikiSitesOverrides: z.array(wikiSiteOverrideSchema).min(1).optional(),
});

export type SearchConfig = z.infer<typeof searchConfigSchema>;

/** Fresh-install default: zero-key built-in search chain with Jina fallback off. */
export const DEFAULT_SEARCH_CONFIG: SearchConfig = { jinaFallbackEnabled: false };

// ── Story 3.6 WP6: document-parser endpoint config (R10 / design D11) ──

/** Endpoint kind. mineru = mineru-api FastAPI; docling = docling-serve; custom = Closure thin protocol. */
export const docParserKindSchema = z.enum(['mineru', 'docling', 'custom']);
export type DocParserKind = z.infer<typeof docParserKindSchema>;

/**
 * Document-parser endpoint config (persisted as the `doc-parser.yaml` sidecar
 * in configIpc's model dir, mirror of `search-config.yaml`).
 *
 * BOTH fields absent = not configured → the builtin fallback parses locally
 * (pdfjs text layer / mammoth docx / direct read, design D11). Top-level refine
 * keeps the pair all-or-nothing: `type` without `baseUrl` cannot be probed or
 * called, and a bare `baseUrl` has no defined adapter (the probe + adapters
 * dispatch on `type`) — rejecting the half-config at the schema boundary beats
 * guessing at read time.
 */
export const docParserConfigSchema = z
  .object({
    /** Endpoint kind. Absent (+ no baseUrl) = not configured → builtin fallback. */
    type: docParserKindSchema.optional(),
    /** Endpoint base URL, e.g. `http://127.0.0.1:8000`. Required when type is set. */
    baseUrl: z.string().url().optional(),
  })
  .refine((v) => (v.type === undefined) === (v.baseUrl === undefined), {
    message:
      'docParser 配置须 type 与 baseUrl 成对出现（两者都空=未配置，走内置解析兜底；type 定了 baseUrl 必填）',
    path: ['baseUrl'],
  });

export type DocParserConfig = z.infer<typeof docParserConfigSchema>;

/** Fresh-install default: no endpoint → builtin fallback parsing. */
export const DEFAULT_DOC_PARSER_CONFIG: DocParserConfig = {};

// ── Story 3.6 WP10: settings-page IPC contracts (design D14) ──
//
// One aggregate read (`research:load-config`) + one aggregate write
// (`research:save-config`) mirror how `config:load-model` / `config:save-model`
// cover the whole ModelConfig incl. its sidecars. API keys are REDACTED on the
// load path (`''` + `*Set` booleans) and the save path treats an empty/missing
// key as "keep the persisted one" — the writeModelConfig redact sentinel.
//
// `DocParserProbeResult` / `VisionCanaryResult` below are the IPC mirrors of the
// shell-side producer types (`research/docParserConfig.ts` / `research/
// visionAnalysis.ts`); researchConfigIpc annotates its handler returns with
// these so a drift in either producer fails typecheck at the wiring point.

/**
 * Save payload for `research:save-config`. `search` keys are a THREE-state
 * sentinel (P6, CR 2026-08-15): `null` = explicit CLEAR (delete the persisted
 * key), `''`/undefined = keep the persisted one (the writeModelConfig redact
 * sentinel — the renderer never echoes key material back), a non-empty string
 * = set/replace.
 */
export const researchConfigSaveKeySchema = z.union([z.string(), z.null()]);

// ── MinerU v2 public configuration ──

export const nativeOcrCapabilityStatusSchema = z.enum([
  'ready',
  'missing_engine',
  'missing_lang_pack',
  'unsupported',
]);
export type NativeOcrCapabilityStatus = z.infer<typeof nativeOcrCapabilityStatusSchema>;

export const nativeOcrBackendSchema = z.enum([
  'windows-winrt',
  'macos-vision',
  'linux-tesseract',
  'none',
]);
export type NativeOcrBackend = z.infer<typeof nativeOcrBackendSchema>;

export const nativeOcrCapabilitySchema = z.strictObject({
  status: nativeOcrCapabilityStatusSchema,
  backend: nativeOcrBackendSchema,
  platform: z.string().min(1).max(64),
  availableLanguages: z.array(z.string().min(1).max(64)).optional(),
  missingLanguages: z.array(z.string().min(1).max(64)).optional(),
  installHint: z.string().min(1).max(512).optional(),
});
export type NativeOcrCapability = z.infer<typeof nativeOcrCapabilitySchema>;

export const docParserV2ModeSchema = z.enum(['local', 'online', 'self_hosted']);
export type DocParserV2Mode = z.infer<typeof docParserV2ModeSchema>;

export const mineruLocalSettingsSchema = z.strictObject({
  tier: z.enum(['flash', 'basic', 'standard', 'advanced']),
  ocrMode: z.enum(['auto', 'ocr', 'txt']),
});
export type MineruLocalSettings = z.infer<typeof mineruLocalSettingsSchema>;

export const mineruOnlineSettingsSchema = z.strictObject({
  modelVersion: z.enum(['pipeline', 'vlm']),
  isOcr: z.boolean(),
  enableFormula: z.boolean(),
  enableTable: z.boolean(),
  // Syntax only: actual deployment language support is a later capability check.
  language: z
    .string()
    .min(1)
    .max(32)
    .refine((value) => !/[^A-Za-z0-9_-]/u.test(value), {
      message: 'Invalid MinerU language identifier.',
    }),
});
export type MineruOnlineSettings = z.infer<typeof mineruOnlineSettingsSchema>;

const docParserV2FingerprintSchema = z
  .string()
  .length(71)
  .regex(/^sha256:[a-f0-9]{64}$/u);
export const docParserV2RevisionSchema = z.union([
  z.literal('absent'),
  docParserV2FingerprintSchema,
]);

// Reuse the existing research key sentinel. Validate raw controls before trim,
// then return '' for retain, null for clear, or the bounded replacement token.
const docParserV2SaveKeySchema = researchConfigSaveKeySchema
  .superRefine((value, context) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (/\p{Cc}/u.test(value) || trimmed.length > 8192 || /[^\x21-\x7e]/u.test(trimmed)) {
      context.addIssue({ code: 'custom', message: 'Invalid MinerU API key.' });
    }
  })
  .transform((value) => (typeof value === 'string' ? value.trim() : value));

export function isBlockedSelfHostedHost(hostname: string): boolean {
  const bare = hostname
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
    .replace(/\.$/, '')
    .toLowerCase();
  if (!bare) return true;
  if (
    bare === 'metadata.google.internal' ||
    bare.endsWith('.metadata.google.internal') ||
    bare === 'metadata.goog' ||
    bare.endsWith('.metadata.goog')
  ) {
    return true;
  }
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(bare)) return true;
  if (/^::ffff:(?:169\.254\.\d{1,3}\.\d{1,3}|a9fe:[0-9a-f]{1,4})$/.test(bare)) return true;
  if (/^fe[89ab][0-9a-f](?::|$)/.test(bare)) return true;
  return false;
}

export const mineruSelfHostedBaseUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (value) => {
      if (value === '') return true;
      if (/[\p{Cc}\s]/u.test(value)) return false;
      try {
        const url = new URL(value);
        return (
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          Boolean(url.hostname) &&
          !isBlockedSelfHostedHost(url.hostname) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      } catch {
        return false;
      }
    },
    {
      message:
        'Invalid self-hosted MinerU baseUrl: must be an http/https URL without credentials, query, fragment, or cloud metadata/link-local host.',
    },
  )
  .transform((value) => value.replace(/\/+$/, ''));

export const mineruSelfHostedSaveSchema = z.strictObject({
  /** Sanitized http/https base URL (no credentials, query, or fragment). Empty string clears/leaves unset. */
  baseUrl: mineruSelfHostedBaseUrlSchema,
  /** Optional Bearer token sentinel: omitted/blank = retain; null = clear; valid nonempty token = replace. */
  authToken: docParserV2SaveKeySchema.optional(),
});
export type MineruSelfHostedSave = z.infer<typeof mineruSelfHostedSaveSchema>;

export const mineruSelfHostedViewSchema = z.strictObject({
  baseUrl: mineruSelfHostedBaseUrlSchema,
  /** True when an encrypted Bearer token is stored (plaintext token is NEVER returned to the renderer). */
  hasAuthToken: z.boolean(),
  /** Masked placeholder when a Bearer token is stored; never echoes raw credential material. */
  authTokenMask: z.literal('••••••••').optional(),
});
export type MineruSelfHostedView = z.infer<typeof mineruSelfHostedViewSchema>;

export const docParserV2SaveSchema = z.strictObject({
  version: z.literal(2),
  expectedRevision: docParserV2RevisionSchema,
  mode: docParserV2ModeSchema,
  local: mineruLocalSettingsSchema,
  online: mineruOnlineSettingsSchema,
  /** Omitted/blank = retain; null = clear; a valid nonempty token = replace. */
  onlineApiKey: docParserV2SaveKeySchema.optional(),
  /** Optional self-hosted MinerU HTTP endpoint settings (local or LAN). */
  selfHosted: mineruSelfHostedSaveSchema.optional(),
  migration: z
    .strictObject({
      expectedLegacyFingerprint: docParserV2FingerprintSchema,
      decision: z.literal('replace-with-mineru'),
    })
    .optional(),
});
export type DocParserV2Save = z.infer<typeof docParserV2SaveSchema>;

const docParserV2OriginSchema = z
  .string()
  .max(2048)
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        return (
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          !url.username &&
          !url.password &&
          value === url.origin
        );
      } catch {
        return false;
      }
    },
    { message: 'MinerU legacy endpoint display must be a sanitized HTTP origin.' },
  );

export const docParserV2ViewSchema = z
  .strictObject({
    version: z.literal(2),
    revision: docParserV2RevisionSchema,
    mode: docParserV2ModeSchema,
    local: mineruLocalSettingsSchema,
    online: mineruOnlineSettingsSchema,
    onlineApiKey: z.literal(''),
    onlineApiKeySet: z.boolean(),
    selfHosted: mineruSelfHostedViewSchema.optional(),
    keyProtection: z.enum(['available', 'unavailable', 'unreadable']),
    readiness: z.enum([
      'ready',
      'local-runtime-not-ready',
      'online-key-missing',
      'online-key-unreadable',
      'self-hosted-url-missing',
      'self-hosted-token-unreadable',
      'migration-required',
      'config-invalid',
    ]),
    calibratedTiers: z.array(z.enum(['flash', 'basic', 'standard', 'advanced'])).optional(),
    nativeOcrCapability: nativeOcrCapabilitySchema.optional(),
    migration: z
      .strictObject({
        state: z.literal('required'),
        legacyKind: docParserKindSchema,
        legacyEndpointDisplay: docParserV2OriginSchema,
        legacyFingerprint: docParserV2FingerprintSchema,
      })
      .optional(),
  })
  .refine(
    (value) => (value.readiness === 'migration-required') === (value.migration !== undefined),
    {
      message: 'MinerU migration details must match migration-required readiness.',
      path: ['migration'],
    },
  );
export type DocParserV2View = z.infer<typeof docParserV2ViewSchema>;

/** Settings only. Actual revision, protection and runtime readiness require a real producer. */
export const DEFAULT_DOC_PARSER_V2_SETTINGS = Object.freeze({
  mode: 'local' as const,
  local: Object.freeze({ tier: 'basic' as const, ocrMode: 'auto' as const }),
  online: Object.freeze({
    modelVersion: 'vlm' as const,
    isOcr: false,
    enableFormula: true,
    enableTable: true,
    language: 'ch',
  }),
});

export const researchConfigSaveSchema = z.object({
  net: researchNetConfigSchema,
  search: z.object({
    engineOrder: z.array(z.string().min(1)).min(1).optional(),
    disabledFreeEngines: z.array(z.string().min(1)).optional(),
    wikiSitesOverrides: z.array(wikiSiteOverrideSchema).min(1).optional(),
    /** null = explicit clear; '' / undefined = keep the persisted key. */
    tavilyApiKey: researchConfigSaveKeySchema.optional(),
    bochaApiKey: researchConfigSaveKeySchema.optional(),
    anysearchApiKey: researchConfigSaveKeySchema.optional(),
    /** Same three-state sentinel as the keys above (search-boost API pool). */
    braveApiKey: researchConfigSaveKeySchema.optional(),
    exaApiKey: researchConfigSaveKeySchema.optional(),
    /**
     * Explicitly opted-in keyed API engines (SearchBoost API pool — members of
     * `SEARCH_API_ENGINE_IDS`). OMISSION = reset to none (the
     * engineOrder convention: the aggregate save is the whole search config,
     * absent lists are removed, not kept). Items are OPAQUE nonempty ids,
     * mirrored EXACTLY from the approved sidecar schema — no trim transform,
     * no uniqueness rejection: [' brave '] is an unknown, inert id (the
     * consumption layer filters exact known ids via a Set), and trimming it
     * on an unrelated save would silently convert an inert choice into an
     * enabled paid provider, contrary to explicit opt-in. Duplicates and
     * padding are preserved verbatim (the UI maps checkboxes from
     * SEARCH_API_ENGINE_IDS, never rendering persisted ids twice); only the
     * EMPTY string is invalid. (Root compatibility corrections
     * 2026-10-17.)
     */
    enabledApiEngines: z.array(z.string().min(1)).min(1).optional(),
    /** Aggregate-save boolean: always carried, no sentinel. */
    jinaFallbackEnabled: z.boolean(),
    /**
     * X route selection. Aggregate-save always carries it;
     * absent on the wire = anonymous default.
     */
    xAuthMode: z.enum(['anonymous', 'xai', 'grok']).optional(),
    /**
     * ORDINARY string semantics (root clarification — NOT the secret
     * sentinel): omitted = retain (old producers), explicit ''/whitespace =
     * CLEAR the persisted value, non-empty trimmed = replace. Root UI always
     * sends the current string, including empty.
     */
    xModel: z.string().max(200).optional(),
    grokClientVersion: z
      .string()
      .max(100)
      .regex(/^[^\r\n]*$/)
      .optional(),
    /** null = explicit clear; '' / undefined = keep; non-empty = set/replace (validated+encrypted shell-side). */
    xaiApiKey: researchConfigSaveKeySchema.optional(),
    /** Same three-state sentinel; the raw session JSON is validated before encryption. */
    grokSessionJson: researchConfigSaveKeySchema.optional(),
    /**
     * Experimental Reddit archive switch (Reddit child). OMITTED = retain the
     * stored choice (old producers stay compatible); explicit true/false
     * sets/disables it. Root always sends the current checkbox boolean.
     */
    redditArchiveEnabled: z.boolean().optional(),
  }),
  /** Compatibility presence only. Raw legacy endpoint writes are retired at cutover. */
  docParser: z.strictObject({}),
  /** Staged v2 producer; omission retains legacy aggregate behavior. */
  docParserV2: docParserV2SaveSchema.optional(),
});

export type ResearchConfigSave = z.infer<typeof researchConfigSaveSchema>;

/**
 * Load result for `research:load-config`. API keys always come back `''`
 * (redacted); the `*Set` booleans tell the settings page whether a key exists
 * so the password inputs can show a「已配置」placeholder without echoing secrets.
 */
export interface ResearchConfigView {
  net: ResearchNetConfigView;
  search: {
    engineOrder?: string[];
    disabledFreeEngines?: string[];
    wikiSitesOverrides?: WikiSiteOverride[];
    tavilyApiKey: string;
    bochaApiKey: string;
    anysearchApiKey: string;
    braveApiKey: string;
    exaApiKey: string;
    tavilyApiKeySet: boolean;
    bochaApiKeySet: boolean;
    anysearchApiKeySet: boolean;
    braveApiKeySet: boolean;
    exaApiKeySet: boolean;
    /** Explicitly opted-in keyed API engines (absent = none enabled). */
    enabledApiEngines?: string[];
    /** Anonymous Jina reader backup switch (default false; settings-page opt-in). */
    jinaFallbackEnabled: boolean;
    /** X route selection (absent = anonymous). */
    xAuthMode?: 'anonymous' | 'xai' | 'grok';
    /** Current configured model id ('' = not set) — ordinary string, never secret. */
    xModel?: string;
    /** Current configured Grok client version ('' = not set). */
    grokClientVersion?: string;
    /** Redacted secrets: always '' on the wire. */
    xaiApiKey?: string;
    grokSessionJson?: string;
    xaiApiKeySet?: boolean;
    grokSessionSet?: boolean;
    /** Experimental Reddit archive switch (actual boolean; optional for old views). */
    redditArchiveEnabled?: boolean;
  };
  /** Always empty; legacy raw endpoint/cipher remain main-only for explicit v2 migration. */
  docParser: Record<string, never>;
  /** Optional until the real masked v2 load producer is installed. */
  docParserV2?: DocParserV2View;
  /** Read-only wiki presets (D14「预设只读」) for the settings display. */
  wikiPresets: WikiSiteOverride[];
}

/** Health-probe outcome for the configured doc-parser endpoint (`GET {base}/health`). */
export interface DocParserProbeResult {
  ok: boolean;
  /** Echo of the configured kind — present only when a config exists. */
  kind?: DocParserKind;
  /** Failure detail (settings-page health lamp / degrade note). */
  detail?: string;
}

/**
 * Vision-model canary probe verdict (D4 known-answer image → silent-strip
 * detection). `ok:true` = the model read the embedded character; reason
 * `silent-strip` = the call succeeded but the image was almost surely stripped.
 */
export type VisionCanaryResult =
  | { ok: true; answer: string }
  | { ok: false; reason: 'resolve-failed' | 'generate-failed' | 'silent-strip'; message: string };

// ── Local Managed Tools & Media Engine Center contracts ──

export const RESEARCH_MANAGED_TOOL_IDS = ['ffmpeg', 'ytDlp', 'whisper', 'browser'] as const;
export const researchManagedToolIdSchema = z.enum(RESEARCH_MANAGED_TOOL_IDS);
export type ResearchManagedToolId = z.infer<typeof researchManagedToolIdSchema>;

export const RESEARCH_DOWNLOADABLE_TOOL_IDS = ['ffmpeg', 'ytDlp', 'whisper'] as const;
export const researchDownloadableToolIdSchema = z.enum(RESEARCH_DOWNLOADABLE_TOOL_IDS);
export type ResearchDownloadableToolId = z.infer<typeof researchDownloadableToolIdSchema>;

export const researchAsrModeSchema = z.enum(['api', 'local']);
export type ResearchAsrMode = z.infer<typeof researchAsrModeSchema>;

export const researchManagedToolProgressSchema = z.object({
  operationId: z.string().min(1),
  phase: z.enum(['downloading', 'extracting', 'verifying']),
  percent: z.number().min(0).max(100).nullable(),
  receivedBytes: z.number().nonnegative(),
  totalBytes: z.number().nonnegative().nullable(),
});
export type ResearchManagedToolProgress = z.infer<typeof researchManagedToolProgressSchema>;

export const researchManagedToolStatusSchema = z.object({
  id: researchManagedToolIdSchema,
  state: z.enum(['ready', 'missing', 'downloading', 'error']),
  source: z.enum(['managed', 'custom', 'system', 'builtin', 'none']),
  executablePath: z.string().optional(),
  auxExecutablePath: z.string().optional(),
  version: z.string().optional(),
  label: z.string().optional(),
  canDownload: z.boolean(),
  installCommand: z.string().optional(),
  installGuideUrl: z.string().optional(),
  errorMessage: z.string().optional(),
  progress: researchManagedToolProgressSchema.optional(),
});

export interface ResearchManagedToolStatus {
  id: ResearchManagedToolId;
  state: 'ready' | 'missing' | 'downloading' | 'error';
  source: 'managed' | 'custom' | 'system' | 'builtin' | 'none';
  executablePath?: string;
  auxExecutablePath?: string;
  version?: string;
  label?: string;
  canDownload: boolean;
  installCommand?: string;
  installGuideUrl?: string;
  errorMessage?: string;
  progress?: {
    operationId: string;
    phase: 'downloading' | 'extracting' | 'verifying';
    percent: number | null;
    receivedBytes: number;
    totalBytes: number | null;
  };
}

export const researchManagedToolsSnapshotSchema = z.object({
  tools: z.object({
    ffmpeg: researchManagedToolStatusSchema,
    ytDlp: researchManagedToolStatusSchema,
    whisper: researchManagedToolStatusSchema,
    browser: researchManagedToolStatusSchema,
  }),
  asrMode: researchAsrModeSchema,
  whisperModelReady: z.boolean(),
});

export interface ResearchManagedToolsSnapshot {
  tools: Record<ResearchManagedToolId, ResearchManagedToolStatus>;
  asrMode: ResearchAsrMode;
  whisperModelReady: boolean;
}

export const researchManagedToolActionInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('probe') }),
  z.object({ action: z.literal('download'), toolId: researchDownloadableToolIdSchema }),
  z.object({ action: z.literal('cancel-download'), toolId: researchDownloadableToolIdSchema }),
  z.object({ action: z.literal('pick-path'), toolId: researchManagedToolIdSchema }),
  z.object({
    action: z.literal('set-path'),
    toolId: researchManagedToolIdSchema,
    executablePath: z.string().trim().min(1),
  }),
  z.object({ action: z.literal('clear-path'), toolId: researchManagedToolIdSchema }),
  z.object({ action: z.literal('set-asr-mode'), asrMode: researchAsrModeSchema }),
]);

export type ResearchManagedToolActionInput =
  | { action: 'probe' }
  | { action: 'download'; toolId: 'ffmpeg' | 'ytDlp' | 'whisper' }
  | { action: 'cancel-download'; toolId: 'ffmpeg' | 'ytDlp' | 'whisper' }
  | { action: 'pick-path'; toolId: ResearchManagedToolId }
  | { action: 'set-path'; toolId: ResearchManagedToolId; executablePath: string }
  | { action: 'clear-path'; toolId: ResearchManagedToolId }
  | { action: 'set-asr-mode'; asrMode: ResearchAsrMode };
