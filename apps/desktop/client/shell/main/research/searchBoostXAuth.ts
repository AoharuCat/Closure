/**
 * SearchBoost X credentials (10-11 search-boost-x child).
 *
 * Closure-owned store for the two EXPLICIT authenticated routes — replaces
 * upstream xauth.js's config-file/env chain wholesale (host boundary, audited
 * in the vendor README):
 *
 *   - `xai` route: an explicit xAI API key (api.x.ai), Closure-encrypted.
 *   - `grok` route: an explicitly pasted/imported Grok session JSON,
 *     structure+issuer validated BEFORE encryption, refreshed ONLY against
 *     the reviewed https://auth.x.ai origin. Never reads ~/.grok, env vars or
 *     cookies; never writes the Grok home directory (upstream
 *     syncGrokAuthKey is NOT ported).
 *
 * Auth-failure semantics are the runtime's business (marked anonymous partial
 * evidence, never another paid provider); this module only answers "what is
 * stored, is it usable, can it refresh".
 *
 * Secrets never enter logs, errors or cache keys: the identity token is a
 * full sha256 digest (upstream's key-prefix/suffix tokens leak key material
 * ranges and are not ported).
 */
import { createHash } from 'node:crypto';
import type { safeStorage } from 'electron';
import type { StrictSecretVaultError } from '@closure/shell-core/security/strictSecretVault';
import { createStrictSecretCodec } from './strictSecretCodec';
import { getLogger } from '@closure/shell-core/logger';
import type { SearchConfig } from '@closure/shared-contracts';
import {
  awaitFlight,
  createSharedFlight,
  type SharedFlight,
} from '@closure/shell-core/research/searchBoostFlight';

// ── Reviewed origins (fixed — never derived from stored data) ──

/** The ONLY accepted OIDC issuer for imported Grok sessions. */
export const X_GROK_ISSUER = 'https://auth.x.ai';
/** The ONLY refresh endpoint ever contacted (issuer + /oauth2/token). */
export const X_GROK_TOKEN_ENDPOINT = 'https://auth.x.ai/oauth2/token';

// ── JWT decode (upstream xauth.js jwtTier — pure) ──

/** Decode a JWT payload (middle segment, base64url) without dependencies. */
export function jwtTier(
  token: string,
): { exp: number | null; tier: string | null; claims: Record<string, unknown> } | null {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    let b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    const claims = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as Record<
      string,
      unknown
    >;
    const tier = (claims.tier ?? claims.membership_tier ?? claims.plan ?? claims.role ?? null) as
      | string
      | number
      | null;
    const exp = typeof claims.exp === 'number' ? claims.exp : null;
    return { exp, tier: tier == null ? null : String(tier), claims };
  } catch {
    return null;
  }
}

// ── Imported Grok session validation ──

export interface XGrokSessionEntry {
  kind: 'grok-session';
  key: string;
  refresh_token?: string;
  email?: string;
  user_id?: string;
  oidc_issuer: string;
  oidc_client_id?: string;
  expires_at?: string;
  imported_at: string;
}

export type GrokImportResult =
  { ok: true; entry: XGrokSessionEntry } | { ok: false; error: string };

/**
 * Validate an explicitly pasted Grok session JSON BEFORE anything is
 * encrypted or stored. Accepted shapes:
 *   - one entry object `{kind?, key, refresh_token?, …}`;
 *   - the grok auth.json map `{ "<issuer>::<clientId>": entry }` when it
 *     holds EXACTLY ONE candidate (multiple candidates are ambiguous —
 * rejected; the user must paste the specific session).
 * Issuer rule: present issuers must equal the reviewed https://auth.x.ai
 * origin (no server-controlled refresh targets); absent issuer defaults to
 * it. Token errors never echo key material.
 */
export function validateGrokSessionJson(raw: string): GrokImportResult {
  if (raw.length > 128_000) return { ok: false, error: '会话 JSON 过大。' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw ?? ''));
  } catch {
    return { ok: false, error: '会话 JSON 无法解析——请粘贴完整的 grok 登录会话对象。' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '会话 JSON 必须是单个会话对象（或仅含唯一会话的映射）。' };
  }
  const record = parsed as Record<string, unknown>;
  let candidate: Record<string, unknown> | undefined;
  let mapIssuer: string | undefined;
  let mapClientId: string | undefined;
  if (typeof record.key === 'string' && record.key) {
    candidate = record;
  } else {
    const entries = Object.entries(record).filter(
      ([, v]) =>
        v && typeof v === 'object' && typeof (v as Record<string, unknown>).key === 'string',
    );
    if (entries.length === 0)
      return { ok: false, error: '会话 JSON 缺少 key 字段（不是有效的 grok 会话）。' };
    if (entries.length > 1)
      return {
        ok: false,
        error: `会话 JSON 含 ${entries.length} 个候选项——不明确；请只粘贴要导入的那一个会话。`,
      };
    candidate = entries[0]![1] as Record<string, unknown>;
    const identifier = entries[0]![0].split('::');
    if (
      identifier.length !== 2 ||
      !identifier[0] ||
      !identifier[1] ||
      identifier[1].length > 32_000 ||
      /\s/.test(identifier[1])
    )
      return { ok: false, error: '会话映射标识无效。' };
    [mapIssuer, mapClientId] = identifier;
    if (candidate.oidc_client_id !== undefined && candidate.oidc_client_id !== mapClientId)
      return { ok: false, error: '会话映射与 client ID 冲突。' };
  }
  if (candidate.oidc_issuer !== undefined && typeof candidate.oidc_issuer !== 'string')
    return { ok: false, error: '会话 issuer 格式无效。' };
  if (mapIssuer && mapIssuer.replace(/\/+$/, '') !== X_GROK_ISSUER)
    return { ok: false, error: '会话映射 issuer 不受支持。' };
  const issuerRaw =
    typeof candidate.oidc_issuer === 'string' && candidate.oidc_issuer.trim()
      ? candidate.oidc_issuer.trim().replace(/\/+$/, '')
      : mapIssuer && mapIssuer.startsWith('https://')
        ? mapIssuer.replace(/\/+$/, '')
        : X_GROK_ISSUER;
  if (issuerRaw !== X_GROK_ISSUER) {
    // Server-controlled issuer — the refresh token must never travel there.
    return {
      ok: false,
      error: `会话签发方（issuer）不是受支持的 ${X_GROK_ISSUER}——已拒绝导入（不接受未知刷新端点）。`,
    };
  }
  if (candidate.kind !== undefined && candidate.kind !== 'grok-session')
    return { ok: false, error: '不支持此会话类型。' };
  for (const field of ['issuer', 'token_endpoint', 'refresh_url'] as const) {
    if (
      candidate[field] !== undefined &&
      candidate[field] !== (field === 'issuer' ? X_GROK_ISSUER : X_GROK_TOKEN_ENDPOINT)
    )
      return { ok: false, error: '会话包含不受支持的签发方或刷新地址。' };
  }
  const key = String(candidate.key);
  if (!key || key.length < 20 || key.length > 32_000 || /\s/.test(key))
    return { ok: false, error: '会话缺少有效的访问令牌（key）。' };
  for (const field of ['refresh_token', 'oidc_client_id', 'expires_at'] as const) {
    if (
      candidate[field] !== undefined &&
      (typeof candidate[field] !== 'string' || String(candidate[field]).length > 32_000)
    )
      return { ok: false, error: '会话可选字段格式无效。' };
  }
  for (const field of ['refresh_token', 'oidc_client_id'] as const) {
    if (typeof candidate[field] === 'string' && /\s/.test(candidate[field]))
      return { ok: false, error: '会话令牌或 client ID 格式无效。' };
  }
  const claims = jwtTier(key);
  const explicitExpiry =
    typeof candidate.expires_at === 'string' && candidate.expires_at
      ? Date.parse(candidate.expires_at)
      : undefined;
  if (explicitExpiry !== undefined && !Number.isFinite(explicitExpiry))
    return { ok: false, error: '会话过期时间格式无效。' };
  const claimExpiry = claims?.exp && Number.isFinite(claims.exp) ? claims.exp * 1000 : undefined;
  const expiry = Math.min(explicitExpiry ?? Infinity, claimExpiry ?? Infinity);
  const expiresAt =
    Number.isFinite(expiry) && Math.abs(expiry) < 8.64e15
      ? new Date(expiry).toISOString()
      : undefined;
  const entry: XGrokSessionEntry = {
    kind: 'grok-session',
    key,
    oidc_issuer: X_GROK_ISSUER,
    imported_at:
      typeof candidate.imported_at === 'string' &&
      Number.isFinite(Date.parse(candidate.imported_at))
        ? candidate.imported_at
        : new Date().toISOString(),
    ...(typeof candidate.refresh_token === 'string' && candidate.refresh_token
      ? { refresh_token: candidate.refresh_token }
      : {}),
    ...(typeof candidate.email === 'string' && candidate.email ? { email: candidate.email } : {}),
    ...(typeof candidate.user_id === 'string' && candidate.user_id
      ? { user_id: candidate.user_id }
      : {}),
    ...(candidate.oidc_client_id || mapClientId
      ? { oidc_client_id: String(candidate.oidc_client_id || mapClientId) }
      : {}),
    ...(expiresAt ? { expires_at: expiresAt } : {}),
  };
  return { ok: true, entry };
}

// ── Strict encryption (no plaintext-at-rest fallback for X secrets) ──

export class XSecretEncryptionUnavailableError extends Error {
  readonly vaultCode: 'VAULT_WEAK_OS_BACKEND' | 'VAULT_ENCRYPTION_UNAVAILABLE';

  constructor(vaultError?: StrictSecretVaultError) {
    const code =
      vaultError?.code === 'VAULT_WEAK_OS_BACKEND'
        ? 'VAULT_WEAK_OS_BACKEND'
        : 'VAULT_ENCRYPTION_UNAVAILABLE';
    const base =
      code === 'VAULT_WEAK_OS_BACKEND'
        ? '[VAULT_WEAK_OS_BACKEND] 系统密钥环正在使用不受保护的 Linux 后端（basic_text/unknown）——X 凭据拒绝以明文落盘。请安装并解锁 GNOME Keyring（libsecret）或 KWallet 后重试。'
        : '[VAULT_ENCRYPTION_UNAVAILABLE] 系统加密能力（safeStorage）不可用——X 凭据拒绝以明文落盘。请在此机器上启用系统凭据保护后再保存。';
    super(vaultError?.message ? `${base} (${vaultError.message})` : base);
    this.name = 'XSecretEncryptionUnavailableError';
    this.vaultCode = code;
  }
}

export interface XSecretCodec {
  encrypt(value: string): string;
  decrypt(value: string): string;
}

/** Strict codec: throws when safeStorage is unavailable or Linux backend is weak/unknown (no plaintext X secrets). */
export function createStrictXSecretCodec(
  storage?: Pick<
    typeof safeStorage,
    'isEncryptionAvailable' | 'encryptString' | 'decryptString' | 'getSelectedStorageBackend'
  >,
  platform: NodeJS.Platform = process.platform,
): XSecretCodec {
  return createStrictSecretCodec({
    storage,
    platform,
    rejectUnknownBackend: true,
    unavailable: (vaultError) => new XSecretEncryptionUnavailableError(vaultError),
    invalidFormat: () => new Error('X 凭据加密格式无效。'),
  });
}
export const strictXSecretCodec = createStrictXSecretCodec();

// ── Stored-credential views ──

export type XAuthMode = 'anonymous' | 'xai' | 'grok';

export interface XCredentials {
  mode: XAuthMode;
  /** xAI API key (decrypted) when the xai route is stored. */
  xaiApiKey?: string;
  /** Imported Grok session entry (decrypted) when the grok route is stored. */
  grokSession?: XGrokSessionEntry;
  /** Explicitly configured model id for the authenticated route. */
  xModel?: string;
  /** Explicitly configured Grok client version for the grok route. */
  grokClientVersion?: string;
}

export interface XRouteReadiness {
  mode: XAuthMode;
  /** The authenticated route can actually run right now. */
  ready: boolean;
  /** Explainable reason when not ready (contract: never guess/invent defaults). */
  reason?:
    | 'missing-api-key'
    | 'missing-model'
    | 'missing-session'
    | 'missing-client-version'
    | 'session-expired-no-refresh';
  detail: string;
}

/**
 * Runtime readiness of the SELECTED authenticated route. Anonymous is always
 * ready. `xai` needs the stored key + explicit model; `grok` needs a stored
 * session + explicit client version + model. Storing a secret alone never
 * activates a route; the mode selects it and the pieces must all be there.
 */
export function xRouteReadiness(creds: XCredentials): XRouteReadiness {
  if (creds.mode === 'anonymous')
    return { mode: 'anonymous', ready: true, detail: '匿名路线（默认）。' };
  if (!creds.xModel) {
    return {
      mode: creds.mode,
      ready: false,
      reason: 'missing-model',
      detail: `认证路线（${creds.mode === 'xai' ? 'xAI API' : 'Grok 会话'}）缺少明确配置的模型 ID——已拒绝该路线，不会猜测或读取本机缓存。`,
    };
  }
  if (creds.mode === 'xai') {
    if (!creds.xaiApiKey) {
      return {
        mode: 'xai',
        ready: false,
        reason: 'missing-api-key',
        detail: 'xAI 路线缺少 API 密钥——已拒绝该路线。',
      };
    }
    return { mode: 'xai', ready: true, detail: 'xAI API 路线可用。' };
  }
  if (!creds.grokSession) {
    return {
      mode: 'grok',
      ready: false,
      reason: 'missing-session',
      detail: 'Grok 路线缺少导入的会话——已拒绝该路线。',
    };
  }
  if (!creds.grokClientVersion) {
    return {
      mode: 'grok',
      ready: false,
      reason: 'missing-client-version',
      detail: 'Grok 路线缺少明确配置的 client version——已拒绝该路线（不读取本机 CLI 版本）。',
    };
  }
  if (!isGrokSessionUsable(creds.grokSession) && !creds.grokSession.refresh_token) {
    return {
      mode: 'grok',
      ready: false,
      reason: 'session-expired-no-refresh',
      detail: 'Grok 会话已过期且没有 refresh token——请重新导入。',
    };
  }
  return { mode: 'grok', ready: true, detail: 'Grok 会话路线可用。' };
}

/** Upstream isAuthEntryUsable (grok-session shape): key present, not expired. */
export function isGrokSessionUsable(entry: XGrokSessionEntry | undefined): boolean {
  if (!entry?.key) return false;
  if (entry.expires_at) {
    const ms = Date.parse(entry.expires_at);
    if (!Number.isNaN(ms) && ms <= Date.now()) return false;
  }
  const exp = jwtTier(entry.key)?.exp;
  if (exp !== null && exp !== undefined && exp * 1000 <= Date.now()) return false;
  return true;
}

/**
 * Secret-free credential-generation token for cache/flight identity: a FULL
 * sha256 digest distinguishes no-credentials / each stored key / each stored
 * session WITHOUT exposing any key material range (upstream's prefix/suffix
 * tokens are not ported). Rotating the secret rotates the identity.
 */
export function xCredentialGeneration(creds: XCredentials): string {
  if (creds.mode === 'xai' && creds.xaiApiKey)
    return `xai:${createHash('sha256').update(creds.xaiApiKey).digest('hex')}`;
  if (creds.mode === 'grok' && creds.grokSession) {
    return `grok:${grokSessionGeneration(creds.grokSession)}`;
  }
  return 'anonymous';
}

export function grokSessionGeneration(entry: XGrokSessionEntry): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        entry.key,
        entry.refresh_token,
        entry.oidc_client_id,
        entry.oidc_issuer,
        entry.expires_at,
      ]),
    )
    .digest('hex');
}

// ── OIDC refresh (single-flight, concurrency-safe) ──

export type XRefreshStatus =
  | { status: 'refreshed'; entry: XGrokSessionEntry }
  | { status: 'no-refresh-token' }
  | { status: 'expired' }
  | { status: 'revoked' }
  | { status: 'invalid-issuer' }
  | { status: 'failed'; detail?: string };

/** Injectable POST seam (production: bounded research transport; tests: fixtures). */
export type XRefreshPost = (
  url: string,
  body: string,
  signal: AbortSignal | undefined,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * Refresh a Grok session against the REVIEWED auth.x.ai origin only. Never
 * throws for business outcomes (invalid grant, network, …) — typed statuses.
 * HTTP error bodies are NEVER read (a refresh endpoint error may echo token
 * material); only the status code classifies the outcome.
 */
export async function refreshGrokSession(
  entry: XGrokSessionEntry,
  post: XRefreshPost,
  signal?: AbortSignal,
): Promise<XRefreshStatus> {
  if (entry.oidc_issuer !== X_GROK_ISSUER) return { status: 'invalid-issuer' };
  if (!entry.refresh_token) return { status: 'no-refresh-token' };
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: entry.oidc_client_id ?? '',
    refresh_token: entry.refresh_token,
  }).toString();
  let res: Awaited<ReturnType<XRefreshPost>>;
  try {
    res = await post(X_GROK_TOKEN_ENDPOINT, body, signal);
  } catch {
    return { status: 'failed' };
  }
  if (res.status === 400 || res.status === 401) return { status: 'revoked' };
  if (!res.ok) return { status: 'failed' };
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return { status: 'failed' };
  }
  const accessToken = (json as { access_token?: unknown } | null)?.access_token;
  if (
    signal?.aborted ||
    typeof accessToken !== 'string' ||
    accessToken.length < 20 ||
    /\s/.test(accessToken)
  )
    return { status: 'failed' };
  const out: XGrokSessionEntry = { ...entry, key: accessToken };
  const refreshToken = (json as { refresh_token?: unknown } | null)?.refresh_token;
  if (refreshToken !== undefined) {
    if (typeof refreshToken !== 'string' || !refreshToken) return { status: 'failed' };
    out.refresh_token = refreshToken;
  }
  const expiresIn = (json as { expires_in?: unknown } | null)?.expires_in;
  delete out.expires_at;
  if (
    expiresIn !== undefined &&
    !(
      typeof expiresIn === 'number' &&
      Number.isFinite(expiresIn) &&
      expiresIn > 0 &&
      expiresIn < 315_576_000
    )
  )
    return { status: 'failed' };
  if (
    typeof expiresIn === 'number' &&
    Number.isFinite(expiresIn) &&
    expiresIn > 0 &&
    expiresIn < 315_576_000
  ) {
    out.expires_at = new Date(Date.now() + expiresIn * 1000).toISOString();
  }
  const validated = validateGrokSessionJson(JSON.stringify(out));
  if (!validated.ok || !isGrokSessionUsable(validated.entry)) return { status: 'failed' };
  return { status: 'refreshed', entry: validated.entry };
}

/** Module-level single-flight: one refresh per session key at a time. */
const refreshFlights = new Map<string, SharedFlight<XRefreshStatus>>();

export function refreshGrokSessionSingleFlight(
  entry: XGrokSessionEntry,
  post: XRefreshPost,
  signal?: AbortSignal,
): Promise<XRefreshStatus> {
  if (signal?.aborted) return Promise.resolve({ status: 'failed' });
  const flightKey = grokSessionGeneration(entry);
  let flight = refreshFlights.get(flightKey);
  if (!flight) {
    const made = createSharedFlight(
      (controller) =>
        refreshGrokSession(entry, post, controller.signal).finally(() => {
          if (refreshFlights.get(flightKey) === made) refreshFlights.delete(flightKey);
        }),
      {
        onCancelWaiter: (count) => {
          if (count === 0 && refreshFlights.get(flightKey) === made)
            refreshFlights.delete(flightKey);
        },
      },
    );
    flight = made;
    refreshFlights.set(flightKey, made);
  }
  return awaitFlight(flight.join(), signal).then((result) => result ?? { status: 'failed' });
}

/** Test seam: clear refresh single-flights. */
export function resetGrokRefreshFlightsForTest(): void {
  refreshFlights.clear();
}

// ── Store write-back with anti-resurrection ──

export interface XStoreUpdateResult {
  written: boolean;
  entry?: XGrokSessionEntry;
}

/**
 * Write a refreshed session back through the caller's persist callback —
 * CONCURRENCY-SAFE: the caller re-reads the CURRENT persisted entry first;
 * we only persist when the stored key is still the one we refreshed FROM.
 * A concurrent clear (`null`) or replace (different key) wins and our stale
 * tokens never resurrect (root requirement: 并发 replace/clear 防复活).
 */
export function persistRefreshedGrokSession(
  refreshedFrom: XGrokSessionEntry,
  candidate: XGrokSessionEntry,
  readCurrent: () => XGrokSessionEntry | undefined,
  write: (entry: XGrokSessionEntry) => void,
): XStoreUpdateResult {
  const current = readCurrent();
  if (current && grokSessionGeneration(current) === grokSessionGeneration(candidate))
    return { written: true, entry: current };
  if (!current || grokSessionGeneration(current) !== grokSessionGeneration(refreshedFrom)) {
    getLogger().info('X 凭据刷新结果已丢弃：存储中的会话在刷新期间被清除或更换。');
    return { written: false };
  }
  write(candidate);
  return { written: true, entry: candidate };
}

// ── Config → credentials projection ──

/**
 * Project the stored search config into runtime credentials. Secrets arrive
 * DECRYPTED from the config layer (readSearchConfig already decrypts);
 * the anonymous mode never touches them.
 */
export function xCredentialsFromConfig(
  config: SearchConfig,
  codec: XSecretCodec = strictXSecretCodec,
): XCredentials {
  const mode: XAuthMode =
    config.xAuthMode === 'xai' || config.xAuthMode === 'grok' ? config.xAuthMode : 'anonymous';
  const creds: XCredentials = {
    mode,
    ...(config.xModel ? { xModel: config.xModel } : {}),
    ...(config.grokClientVersion ? { grokClientVersion: config.grokClientVersion } : {}),
  };
  // Secrets are only decrypted/attached for their OWN selected mode — an
  // anonymous run never even decrypts them.
  if (mode === 'xai' && config.xaiApiKeyEncrypted) {
    try {
      creds.xaiApiKey = codec.decrypt(config.xaiApiKeyEncrypted);
    } catch {
      getLogger().warn({ error: 'xai-decryption-failed' }, 'X: xAI 密钥解密失败——按未配置处理。');
    }
  }
  if (mode === 'grok' && config.grokSessionEncrypted) {
    try {
      const parsed = validateGrokSessionJson(codec.decrypt(config.grokSessionEncrypted));
      if (parsed.ok) creds.grokSession = parsed.entry;
    } catch {
      getLogger().warn({ error: 'grok-decryption-failed' }, 'X: Grok 会话解密失败——按未配置处理。');
    }
  }
  return creds;
}
