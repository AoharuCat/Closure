import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { hasMacosSystemJunkSegment } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  createElectronNetRequestFetch,
  createSsrfGuardedSystemFetch,
  SsrfPinnedError,
  systemFetch,
  type ElectronNetLike,
} from '../net/systemFetch';
import { resolveExtractedPosixFileMode } from '../platform/macosPath';
import { SsrfBlockedError } from '../research/netGuard';
import { renameArtifactSyncWithRetry } from './atomicDirSwap';
import { DownloadSpeedTracker } from './downloadSpeedTracker';
import {
  parseContentRangeHeader,
  transferRangeAwareToPart,
  VerifiedRangeTransferError,
  type DownloadProgressInfo,
  type ParsedContentRange,
} from './verifiedRangeTransfer';
import {
  detectArchiveFormat,
  extractVerifiedTarArchive,
  type ExtractVerifiedTarResult,
  type SafeTarExtractOptions,
  type SupportedArchiveFormat,
  type XzDecompressHandle,
  type XzDecompressStreamFn,
} from './verifiedTarExtractor';
export {
  detectArchiveFormat,
  DownloadSpeedTracker,
  extractVerifiedTarArchive,
  parseContentRangeHeader,
  renameArtifactSyncWithRetry,
  resolveExtractedPosixFileMode,
  VerifiedRangeTransferError,
  type DownloadProgressInfo,
  type ExtractVerifiedTarResult,
  type ParsedContentRange,
  type SafeTarExtractOptions,
  type SupportedArchiveFormat,
  type XzDecompressHandle,
  type XzDecompressStreamFn,
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_ARTIFACT_BYTES = 512 * 1024 * 1024; // 512 MiB
const DEFAULT_MAX_ZIP_ENTRIES = 2000;
const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 512 * 1024 * 1024; // 512 MiB

export type ArtifactSecurityErrorCode =
  | 'invalid-url'
  | 'non-https'
  | 'domain-not-allowed'
  | 'ssrf-blocked'
  | 'too-many-redirects'
  | 'size-limit-exceeded'
  | 'empty-payload'
  | 'archive-unsupported-format'
  | 'zip-invalid-archive'
  | 'zip-unsafe-path'
  | 'zip-symlink-blocked'
  | 'zip-bounds-exceeded'
  | 'tar-invalid-archive'
  | 'tar-unsafe-path'
  | 'tar-symlink-blocked'
  | 'tar-unsupported-entry'
  | 'tar-bounds-exceeded'
  | 'tar-xz-unavailable'
  | 'tar-xz-decompression-failed';

const URL_USERINFO_RE = /((?:https?|socks(?:4a?|5h?)):\/\/)[^/\s?#]+@/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:sig|signature|jwt|token|access_token|id_token|api_?key|key|auth|password|passwd|pwd|secret|credential|session|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|x-goog-credential)=)[^&\s)'"]+/gi;
const AUTH_HEADER_VALUE_RE =
  /\b((?:proxy-)?authorization\s*[:=]\s*)(?:(?:Bearer|Basic|Digest|Token|Api[-_]?Key|Negotiate|NTLM|AWS4-HMAC-SHA256)\s+)?[^\s,;)'"]+/gi;
const AUTH_SCHEME_TOKEN_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const formattedTransportErrors = new WeakSet<Error>();

export function sanitizeArtifactErrorText(raw: string): string {
  return raw
    .replace(URL_USERINFO_RE, '$1***@')
    .replace(SENSITIVE_QUERY_PARAM_RE, '$1***')
    .replace(AUTH_HEADER_VALUE_RE, '$1***')
    .replace(AUTH_SCHEME_TOKEN_RE, '$1 ***')
    .trim();
}

function summarizeErrorCauseNode(node: unknown): string {
  if (!node || typeof node !== 'object')
    return typeof node === 'string' ? sanitizeArtifactErrorText(node).slice(0, 160) : '';
  const r = node as {
    code?: unknown;
    syscall?: unknown;
    address?: unknown;
    port?: unknown;
    message?: unknown;
    name?: unknown;
    errors?: unknown;
  };
  if (Array.isArray(r.errors) && r.errors.length > 0) {
    const parts: string[] = [];
    for (const sub of r.errors) {
      const s = summarizeErrorCauseNode(sub);
      if (s && !parts.includes(s)) parts.push(s);
      if (parts.length >= 2) break;
    }
    if (parts.length > 0) return parts.join('; ');
  }
  const code = typeof r.code === 'string' ? r.code.trim() : '';
  const syscall = typeof r.syscall === 'string' ? r.syscall.trim() : '';
  const rawMsg = typeof r.message === 'string' ? sanitizeArtifactErrorText(r.message) : '';
  const addr = typeof r.address === 'string' ? r.address.trim() : '';
  const port = typeof r.port === 'number' && Number.isFinite(r.port) ? `:${r.port}` : '';
  if (rawMsg) return code && !rawMsg.includes(code) ? `${code}: ${rawMsg}` : rawMsg;
  const tokens = [syscall, code, addr ? `${addr}${port}` : ''].filter(Boolean);
  return tokens.length > 0
    ? tokens.join(' ')
    : typeof r.name === 'string' && r.name !== 'Error'
      ? r.name
      : '';
}

/** Unwraps `error.cause` / `AggregateError.errors` with credential redaction so opaque `fetch failed` surfaces root causes. */
export function formatArtifactTransportError(err: unknown): string {
  const baseMessage = sanitizeArtifactErrorText(err instanceof Error ? err.message : String(err));
  if (!(err instanceof Error)) return baseMessage || 'unknown error';
  if (
    err instanceof ArtifactIntegrityError ||
    err instanceof ArtifactSecurityError ||
    formattedTransportErrors.has(err)
  )
    return baseMessage || 'unknown error';
  const rawTopCode = (err as { code?: unknown }).code;
  const topCode = typeof rawTopCode === 'string' ? rawTopCode.trim() : '';
  const effectiveBase = baseMessage
    ? topCode && !baseMessage.includes(topCode)
      ? `${topCode}: ${baseMessage}`
      : baseMessage
    : summarizeErrorCauseNode(err);
  const details: string[] = [];
  const seen = new Set<unknown>([err]);
  let cursor: unknown = (err as { cause?: unknown }).cause;
  for (let depth = 0; depth < 4 && cursor !== undefined && !seen.has(cursor); depth += 1) {
    seen.add(cursor);
    const summary = summarizeErrorCauseNode(cursor).slice(0, 240);
    if (summary && !effectiveBase.includes(summary) && !details.some((d) => d.includes(summary)))
      details.push(summary);
    cursor =
      typeof cursor === 'object' && cursor !== null
        ? (cursor as { cause?: unknown }).cause
        : undefined;
  }
  if (details.length === 0) return effectiveBase || 'unknown error';
  const joined = details.join(' -> ').slice(0, 240);
  return effectiveBase ? `${effectiveBase} (${joined})` : joined;
}

export class ArtifactSecurityError extends Error {
  readonly code: ArtifactSecurityErrorCode;
  readonly url?: string;

  constructor(code: ArtifactSecurityErrorCode, message: string, url?: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ArtifactSecurityError';
    this.code = code;
    this.url = url;
  }
}

export type ArtifactIntegrityErrorCode = 'missing-sha256' | 'invalid-sha256' | 'sha256-mismatch';

export class ArtifactIntegrityError extends Error {
  readonly code: ArtifactIntegrityErrorCode;
  readonly expectedSha256?: string;
  readonly actualSha256?: string;

  constructor(
    code: ArtifactIntegrityErrorCode,
    message: string,
    details?: { expectedSha256?: string; actualSha256?: string },
  ) {
    super(message);
    this.name = 'ArtifactIntegrityError';
    this.code = code;
    this.expectedSha256 = details?.expectedSha256;
    this.actualSha256 = details?.actualSha256;
  }
}

export type ArtifactUrlGuard = (url: string, signal?: AbortSignal) => Promise<void>;
export type ArtifactFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface AssertArtifactUrlOptions {
  /** If non-empty, hostname must match one of these domains (exact or subdomain). */
  allowedDomains?: readonly string[];
  /** SSRF network guard (defaults to `assertPublicHttpUrl` from netGuard). */
  guard?: ArtifactUrlGuard;
  signal?: AbortSignal;
  /** Reject URLs containing embedded username, password, or `#fragment`. */
  rejectCredentialsOrHash?: boolean;
  /** Internal test-only hop-0 escape hatch for loopback / `.test` hosts with custom `fetchFn`. */
  allowTestInitial?: boolean;
}

export function normalizeExpectedSha256(
  raw: string | undefined,
  required: boolean,
): string | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!trimmed) {
    if (required) {
      throw new ArtifactIntegrityError(
        'missing-sha256',
        'Artifact download refused: authoritative expected SHA-256 checksum is required before execution',
      );
    }
    return undefined;
  }
  if (!SHA256_HEX_RE.test(trimmed)) {
    throw new ArtifactIntegrityError(
      'invalid-sha256',
      `Artifact download refused: invalid expected SHA-256 format ("${trimmed.slice(0, 24)}")`,
      { expectedSha256: trimmed },
    );
  }
  return trimmed;
}

export function computeBufferSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isHostnameAllowed(hostname: string, allowedDomains: readonly string[]): boolean {
  const host = hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  if (!host) return false;
  for (const rawDomain of allowedDomains) {
    const domain = rawDomain
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, '');
    if (!domain) continue;
    if (host === domain || host.endsWith(`.${domain}`)) return true;
  }
  return false;
}

/**
 * Validate an artifact download URL (and every redirect hop):
 * 1. Valid URL syntax with non-empty hostname
 * 2. Strict `https:` protocol only (blocks `http:`, `file:`, `data:`, etc.)
 * 3. Domain allowlist check (when `allowedDomains` provided)
 * 4. Optional custom `guard` hook (e.g. test DI)
 */
export async function assertAllowedHttpsArtifactUrl(
  rawUrl: string,
  options: AssertArtifactUrlOptions = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new ArtifactSecurityError(
      'invalid-url',
      `Invalid artifact URL: "${rawUrl}"`,
      rawUrl,
      err,
    );
  }
  if (options.rejectCredentialsOrHash && (parsed.username || parsed.password || parsed.hash)) {
    throw new ArtifactSecurityError(
      'invalid-url',
      `Artifact URL must not contain credentials or fragments: "${rawUrl}"`,
      rawUrl,
    );
  }
  const bareHost = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.+$/, '');
  if (
    options.allowTestInitial &&
    bareHost &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    (bareHost === '127.0.0.1' ||
      bareHost === 'localhost' ||
      bareHost === '::1' ||
      bareHost.endsWith('.test'))
  ) {
    return parsed;
  }
  if (parsed.protocol !== 'https:')
    throw new ArtifactSecurityError(
      'non-https',
      `Artifact download requires HTTPS protocol (got "${parsed.protocol}"): ${rawUrl}`,
      rawUrl,
    );
  if (!bareHost) {
    throw new ArtifactSecurityError(
      'invalid-url',
      `Invalid artifact URL host: "${rawUrl}"`,
      rawUrl,
    );
  }
  if (
    options.allowedDomains &&
    options.allowedDomains.length > 0 &&
    !isHostnameAllowed(bareHost, options.allowedDomains)
  ) {
    throw new ArtifactSecurityError(
      'domain-not-allowed',
      `Artifact download host "${bareHost}" is not in the trusted domain allowlist`,
      rawUrl,
    );
  }

  if (options.guard) {
    try {
      await options.guard(parsed.href, options.signal);
    } catch (err) {
      if (err instanceof ArtifactSecurityError) throw err;
      const message =
        err instanceof SsrfBlockedError || err instanceof Error ? err.message : String(err);
      throw new ArtifactSecurityError(
        'ssrf-blocked',
        `Artifact download guard rejected URL: ${message}`,
        parsed.href,
        err,
      );
    }
  }
  return parsed;
}

export type ArtifactProxyResolver = (url: string, signal?: AbortSignal) => Promise<string | null>;

export interface FetchVerifiedOptions {
  allowedDomains?: readonly string[];
  /** Optional extra domains permitted on CDN redirect hops (e.g. GitHub release-assets S3/CDN). */
  redirectAllowedDomains?: readonly string[];
  guard?: ArtifactUrlGuard;
  fetchFn?: ArtifactFetchFn;
  /** Optional test/DI override for OS/PAC proxy route detection (Chromium `resolveProxy` format). */
  proxyResolver?: ArtifactProxyResolver;
  /** Optional test/DI override for the proxy-aware transport (`systemFetch` by default when proxy is active). */
  proxyFetchFn?: ArtifactFetchFn;
  /** Prefer Electron Chromium `net.request` (OS CA + OS proxy, zero DNS preflight) when `fetchFn` is absent. */
  preferElectronNet?: boolean;
  /** Reject URLs with embedded credentials (`user:pass@`) or `#hash` fragments. */
  rejectCredentialsOrHash?: boolean;
  /** Reject opaque redirects (`response.type === 'opaqueredirect' || response.status === 0`). */
  rejectOpaqueRedirect?: boolean;
  /** Allow loopback / `.test` host on hop 0 when custom `fetchFn` is provided. */
  allowTestInitial?: boolean;
  /** Omit default `User-Agent` header so exact caller headers are forwarded. */
  omitDefaultUserAgent?: boolean;
  signal?: AbortSignal;
  maxRedirects?: number;
  headers?: Record<string, string>;
}

const ACTIVE_PROXY_ROUTE_RE = /\b(?:PROXY|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+\S+/i;

/**
 * Detects whether an active OS/PAC/env proxy routes `targetUrl` (e.g. Clash/V2Ray/corporate proxy).
 * Returns the proxy directive string when proxied, or `null` for direct connections.
 */
export async function detectActiveSystemProxyRoute(
  targetUrl: string,
  signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  try {
    const mod = (await import('electron')) as {
      session?: { defaultSession?: { resolveProxy?: (url: string) => Promise<string> } };
      default?: {
        session?: { defaultSession?: { resolveProxy?: (url: string) => Promise<string> } };
      };
    };
    const resolveProxy =
      mod.session?.defaultSession?.resolveProxy ??
      mod.default?.session?.defaultSession?.resolveProxy;
    if (typeof resolveProxy === 'function') {
      const route = await Promise.race([
        resolveProxy(targetUrl),
        new Promise<string>((resolve) => setTimeout(() => resolve('DIRECT'), 1_000)),
      ]);
      if (typeof route === 'string' && ACTIVE_PROXY_ROUTE_RE.test(route)) return route.trim();
    }
  } catch {
    /* non-Electron / unready session: fall back to env proxy check */
  }
  const envProxy =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.ALL_PROXY ??
    process.env.all_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy;
  if (typeof envProxy === 'string' && envProxy.trim().length > 0) {
    const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? '').trim();
    if (noProxy) {
      try {
        const host = new URL(targetUrl).hostname.toLowerCase();
        const bypassed = noProxy
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
          .some(
            (rule) =>
              rule === '*' ||
              host === rule.replace(/^\./, '') ||
              host.endsWith(`.${rule.replace(/^\./, '')}`),
          );
        if (bypassed) return null;
      } catch {
        /* ignore */
      }
    }
    return `PROXY ${envProxy.trim()}`;
  }
  return null;
}

async function resolveElectronNetFetchIfAvailable(): Promise<ArtifactFetchFn | null> {
  try {
    const mod = (await import('electron')) as {
      net?: ElectronNetLike;
      default?: { net?: ElectronNetLike };
    };
    const electronNet = mod.net ?? mod.default?.net;
    if (electronNet && typeof electronNet.request === 'function') {
      return createElectronNetRequestFetch(electronNet, { idleTimeoutMs: 60_000 });
    }
  } catch {
    /* Non-Electron Node environment */
  }
  return null;
}

export async function fetchVerifiedHttpsWithRedirects(
  initialUrl: string,
  options: FetchVerifiedOptions = {},
): Promise<{ response: Response; finalUrl: string }> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const hopDomains =
    options.allowedDomains && options.allowedDomains.length > 0
      ? [...new Set([...options.allowedDomains, ...(options.redirectAllowedDomains ?? [])])]
      : undefined;
  let guardedFetch: ArtifactFetchFn | undefined;
  const getGuardedFetch = (): ArtifactFetchFn => {
    guardedFetch ??= createSsrfGuardedSystemFetch({ allowRedirects: false });
    return guardedFetch;
  };
  let electronNetFetch: ArtifactFetchFn | null | undefined;
  const proxyResolver = options.proxyResolver ?? detectActiveSystemProxyRoute;

  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    options.signal?.throwIfAborted();
    const effectiveDomains = hop === 0 ? options.allowedDomains : hopDomains;
    let hopFetchFn: ArtifactFetchFn;
    if (options.fetchFn) {
      hopFetchFn = options.fetchFn;
    } else if (options.preferElectronNet) {
      if (electronNetFetch === undefined) {
        electronNetFetch = await resolveElectronNetFetchIfAvailable();
      }
      hopFetchFn = electronNetFetch ?? getGuardedFetch();
    } else {
      const proxyRoute = await proxyResolver(currentUrl, options.signal);
      if (proxyRoute && ACTIVE_PROXY_ROUTE_RE.test(proxyRoute)) {
        hopFetchFn = options.proxyFetchFn ?? systemFetch;
      } else {
        hopFetchFn = getGuardedFetch();
      }
    }
    if (typeof hopFetchFn !== 'function') {
      throw new Error('No fetch implementation available for VerifiedArtifactDownloader');
    }

    const validatedUrl = await assertAllowedHttpsArtifactUrl(currentUrl, {
      allowedDomains: effectiveDomains,
      guard: options.guard,
      signal: options.signal,
      rejectCredentialsOrHash: options.rejectCredentialsOrHash,
      allowTestInitial: Boolean(options.fetchFn && options.allowTestInitial && hop === 0),
    });
    currentUrl = validatedUrl.href;

    const requestHeaders = options.omitDefaultUserAgent
      ? options.headers && Object.keys(options.headers).length > 0
        ? options.headers
        : undefined
      : { 'User-Agent': 'Closure-Desktop/0.5.0', ...(options.headers ?? {}) };

    let response: Response;
    try {
      response = await hopFetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: options.signal,
        ...(requestHeaders ? { headers: requestHeaders } : {}),
      });
    } catch (err) {
      if (err instanceof SsrfPinnedError) {
        const code: ArtifactSecurityErrorCode =
          err.code === 'too-many-redirects'
            ? 'too-many-redirects'
            : err.code === 'invalid-url'
              ? 'invalid-url'
              : 'ssrf-blocked';
        throw new ArtifactSecurityError(
          code,
          `Artifact download SSRF guard rejected URL: ${err.message}`,
          currentUrl,
          err,
        );
      }
      if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      if (err instanceof Error) {
        const formatted = formatArtifactTransportError(err);
        if (formatted && formatted !== err.message) {
          const wrappedErr = new Error(formatted, { cause: err });
          formattedTransportErrors.add(wrappedErr);
          throw wrappedErr;
        }
      }
      throw err;
    }

    if (
      options.rejectOpaqueRedirect &&
      (response.type === 'opaqueredirect' || response.status === 0)
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new ArtifactSecurityError(
        'invalid-url',
        `Opaque redirect rejected: ${currentUrl}`,
        currentUrl,
      );
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (hop === maxRedirects) {
        throw new ArtifactSecurityError(
          'too-many-redirects',
          `Artifact download exceeded maximum redirects (${maxRedirects})`,
          currentUrl,
        );
      }
      if (!location) {
        throw new ArtifactSecurityError(
          'invalid-url',
          `HTTP ${response.status} redirect missing Location header`,
          currentUrl,
        );
      }
      try {
        currentUrl = new URL(location, currentUrl).href;
      } catch (err) {
        throw new ArtifactSecurityError(
          'invalid-url',
          `Invalid redirect Location "${location}"`,
          currentUrl,
          err,
        );
      }
      continue;
    }

    return { response, finalUrl: currentUrl };
  }

  throw new ArtifactSecurityError(
    'too-many-redirects',
    `Artifact download exceeded maximum redirects (${maxRedirects})`,
    currentUrl,
  );
}

export interface DownloadVerifiedBufferOptions extends FetchVerifiedOptions {
  url: string;
  maxBytes?: number;
  expectedSha256?: string;
  /** Defaults to `true` (fail-closed if no authoritative SHA-256 is provided). */
  requireSha256?: boolean;
  onProgress?: (receivedBytes: number, totalBytes: number | null) => void;
}

export interface DownloadVerifiedBufferResult {
  bytes: Buffer;
  sha256: string;
  finalUrl: string;
  byteLength: number;
}

export async function downloadVerifiedArtifactToBuffer(
  options: DownloadVerifiedBufferOptions,
): Promise<DownloadVerifiedBufferResult> {
  const requireSha = options.requireSha256 !== false;
  const expectedSha = normalizeExpectedSha256(options.expectedSha256, requireSha);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;

  const { response, finalUrl } = await fetchVerifiedHttpsWithRedirects(options.url, options);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `HTTP ${response.status} ${response.statusText || ''} while downloading ${finalUrl}`.trim(),
    );
  }

  const contentLengthHeader = response.headers?.get('content-length');
  const parsedTotal = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : Number.NaN;
  const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;
  if (totalBytes !== null && totalBytes > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ArtifactSecurityError(
      'size-limit-exceeded',
      `Artifact size ${totalBytes} exceeds ${maxBytes} byte safety limit`,
      finalUrl,
    );
  }

  const hasher = createHash('sha256');
  let receivedBytes = 0;
  let bytes: Buffer;

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let completed = false;
    try {
      for (;;) {
        options.signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) {
          completed = true;
          break;
        }
        if (value && value.byteLength > 0) {
          receivedBytes += value.byteLength;
          if (receivedBytes > maxBytes) {
            throw new ArtifactSecurityError(
              'size-limit-exceeded',
              `Download exceeded ${maxBytes} byte safety cap`,
              finalUrl,
            );
          }
          hasher.update(value);
          chunks.push(value);
          options.onProgress?.(receivedBytes, totalBytes);
        }
      }
    } finally {
      if (!completed) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    bytes = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  } else {
    const ab = await response.arrayBuffer();
    options.signal?.throwIfAborted();
    bytes = Buffer.from(ab);
    receivedBytes = bytes.byteLength;
    if (receivedBytes > maxBytes) {
      throw new ArtifactSecurityError(
        'size-limit-exceeded',
        `Download exceeded ${maxBytes} byte safety cap`,
        finalUrl,
      );
    }
    hasher.update(bytes);
    options.onProgress?.(receivedBytes, totalBytes ?? receivedBytes);
  }

  if (receivedBytes === 0) {
    throw new ArtifactSecurityError(
      'empty-payload',
      'Artifact download returned an empty payload',
      finalUrl,
    );
  }

  const actualSha = hasher.digest('hex');
  if (expectedSha && actualSha !== expectedSha) {
    throw new ArtifactIntegrityError(
      'sha256-mismatch',
      `SHA-256 mismatch for artifact: expected ${expectedSha}, got ${actualSha}`,
      { expectedSha256: expectedSha, actualSha256: actualSha },
    );
  }

  return { bytes, sha256: actualSha, finalUrl, byteLength: receivedBytes };
}

export interface DownloadVerifiedFileOptions extends FetchVerifiedOptions {
  urls: readonly string[];
  destPath: string;
  partPath?: string;
  keepPartAtDest?: boolean;
  resume?: boolean;
  maxBytes?: number;
  expectedBytes?: number;
  expectedSha256?: string;
  requireSha256?: boolean;
  requireExactRangeEnd?: boolean;
  rejectTransparentEncoding?: boolean;
  strictPartPath?: boolean;
  allowArrayBufferFallback?: boolean;
  preserveLastError?: boolean;
  validateHeader?: (header: Buffer) => void;
  speedTracker?: DownloadSpeedTracker;
  onProgress?: (
    receivedBytes: number,
    totalBytes: number | null,
    speedBytesPerSec?: number | null,
  ) => void;
  onProgressDetail?: (info: DownloadProgressInfo) => void;
  onMirrorFallback?: (failedUrl: string, nextUrl: string, error: unknown) => void;
}

export interface DownloadVerifiedFileResult {
  filePath: string;
  sha256: string;
  finalUrl: string;
  byteLength: number;
}

function mapRangeTransferError(err: unknown): unknown {
  if (!(err instanceof VerifiedRangeTransferError)) return err;
  if (err.code === 'sha256-mismatch') {
    return new ArtifactIntegrityError('sha256-mismatch', err.message, {
      expectedSha256: err.expectedSha256,
      actualSha256: err.actualSha256,
    });
  }
  if (err.code === 'size-limit-exceeded') {
    return new ArtifactSecurityError('size-limit-exceeded', err.message, err.url, err);
  }
  if (err.code === 'empty-payload') {
    return new ArtifactSecurityError('empty-payload', err.message, err.url, err);
  }
  return err;
}

export async function downloadVerifiedArtifactToFile(
  options: DownloadVerifiedFileOptions,
): Promise<DownloadVerifiedFileResult> {
  const requireSha = options.requireSha256 !== false;
  const expectedSha = normalizeExpectedSha256(options.expectedSha256, requireSha);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const resume = options.resume === true;
  const partPath = options.partPath ?? `${options.destPath}.part`;

  const outDir = path.dirname(options.keepPartAtDest ? partPath : options.destPath);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(path.dirname(partPath), { recursive: true });

  const errors: string[] = [];
  let lastError: unknown;
  let highestPriorityError: ArtifactIntegrityError | ArtifactSecurityError | null = null;

  for (let idx = 0; idx < options.urls.length; idx += 1) {
    const candidateUrl = options.urls[idx]!;
    options.signal?.throwIfAborted();
    try {
      const transferred = await transferRangeAwareToPart({
        partPath,
        resume,
        maxBytes,
        expectedBytes: options.expectedBytes,
        expectedSha256: expectedSha,
        signal: options.signal,
        extraHeaders: options.headers,
        requireExactRangeEnd: options.requireExactRangeEnd,
        rejectTransparentEncoding: options.rejectTransparentEncoding,
        strictPartPath: options.strictPartPath,
        allowArrayBufferFallback: options.allowArrayBufferFallback,
        validateHeader: options.validateHeader,
        speedTracker: options.speedTracker,
        initialUrlForCachedHit: candidateUrl,
        onProgressDetail: (info) => {
          options.onProgressDetail?.(info);
          options.onProgress?.(info.receivedBytes, info.totalBytes, info.speedBytesPerSec);
        },
        fetchHop: (hopHeaders) =>
          fetchVerifiedHttpsWithRedirects(candidateUrl, {
            ...options,
            headers: hopHeaders,
          }),
      });

      const finalPath = options.keepPartAtDest ? partPath : options.destPath;
      if (!options.keepPartAtDest) {
        renameArtifactSyncWithRetry(partPath, options.destPath);
      }
      return {
        filePath: finalPath,
        sha256: transferred.sha256,
        finalUrl: transferred.finalUrl || candidateUrl,
        byteLength: transferred.bytes,
      };
    } catch (rawErr) {
      if (!resume) rmSync(partPath, { force: true });
      const err = mapRangeTransferError(rawErr);
      if (options.signal?.aborted) throw err;
      lastError = err;
      errors.push(
        `${sanitizeArtifactErrorText(candidateUrl)} -> ${formatArtifactTransportError(err)}`,
      );
      if (err instanceof ArtifactIntegrityError) {
        if (!(highestPriorityError instanceof ArtifactIntegrityError)) highestPriorityError = err;
      } else if (err instanceof ArtifactSecurityError && highestPriorityError === null) {
        highestPriorityError = err;
      }
      if (idx + 1 < options.urls.length) {
        options.onMirrorFallback?.(candidateUrl, options.urls[idx + 1]!, err);
      }
    }
  }
  if (options.preserveLastError && lastError !== undefined) throw lastError;
  if (highestPriorityError) throw highestPriorityError;
  throw new Error(`所有下载源均校验或连接失败（${errors[0] ?? '网络不可用'}）`, {
    cause: lastError,
  });
}

/**
 * Streaming bounded read of a single JSZip entry — blocks ZIP bomb OOM before
 * allocating full uncompressed memory (D3:P2-5 / M-P1-08).
 */
export async function readZipEntryBounded(
  entry: JSZip.JSZipObject,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const stream = entry.nodeStream('nodebuffer');

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        stream.pause();
      } catch {
        /* ignore */
      }
      reject(err);
    };
    const onAbort = () => fail(new Error('ZIP extraction aborted'));
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        if (signal) signal.removeEventListener('abort', onAbort);
        fail(
          new ArtifactSecurityError(
            'zip-bounds-exceeded',
            `ZIP entry "${entry.name}" exceeds ${maxBytes} byte uncompressed limit`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (err: Error) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      fail(err);
    });
    stream.on('end', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

export interface SafeZipExtractOptions {
  maxEntries?: number;
  maxUncompressedBytes?: number;
  maxSingleEntryBytes?: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  writeFileFn?: typeof atomicWriteFileSync;
}

/**
 * Safely extract a ZIP archive with ZipSlip, symlink, entry-count, and streaming
 * uncompressed-byte caps — replacing raw `tar.exe` and unbounded `JSZip.async`.
 */
const ZIP_CD_SIGNATURE = 0x02014b50; // PK\x01\x02
const ZIP_EOCD_SIGNATURE = 0x06054b50; // PK\x05\x06
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50; // PK\x06\x07
const ZIP64_EOCD_SIGNATURE = 0x06064b50; // PK\x06\x06
const ZIP_EOCD_MIN_BYTES = 22;
const ZIP_EOCD_MAX_COMMENT_BYTES = 65535;
const ZIP64_LOCATOR_BYTES = 20;
const ZIP64_EOCD_MIN_BYTES = 56;

export function preScanZipCentralDirectory(archiveBytes: Buffer, maxEntries: number): void {
  if (archiveBytes.length < ZIP_EOCD_MIN_BYTES) {
    throw new ArtifactSecurityError(
      'zip-invalid-archive',
      'ZIP archive is truncated or missing an End of Central Directory (EOCD) record',
    );
  }

  const minEocdStart = Math.max(
    0,
    archiveBytes.length - ZIP_EOCD_MIN_BYTES - ZIP_EOCD_MAX_COMMENT_BYTES,
  );
  let eocdOffset = -1;
  for (let pos = archiveBytes.length - ZIP_EOCD_MIN_BYTES; pos >= minEocdStart; pos -= 1) {
    if (archiveBytes.readUInt32LE(pos) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLen = archiveBytes.readUInt16LE(pos + 20);
    if (pos + ZIP_EOCD_MIN_BYTES + commentLen === archiveBytes.length) {
      eocdOffset = pos;
      break;
    }
  }

  if (eocdOffset === -1) {
    throw new ArtifactSecurityError(
      'zip-invalid-archive',
      'ZIP archive is missing a valid End of Central Directory (EOCD) record',
    );
  }

  let totalEntries = archiveBytes.readUInt16LE(eocdOffset + 10);
  let cdSize = archiveBytes.readUInt32LE(eocdOffset + 12);
  let cdOffset = archiveBytes.readUInt32LE(eocdOffset + 16);
  let cdUpperBound = eocdOffset;

  const needsZip64 = totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff;
  const hasZip64Locator =
    eocdOffset >= ZIP64_LOCATOR_BYTES &&
    archiveBytes.readUInt32LE(eocdOffset - ZIP64_LOCATOR_BYTES) === ZIP64_EOCD_LOCATOR_SIGNATURE;

  if (needsZip64 && !hasZip64Locator)
    throw new ArtifactSecurityError(
      'zip-invalid-archive',
      'ZIP64 archive is missing a valid ZIP64 EOCD locator',
    );

  if (hasZip64Locator) {
    const locatorOffset = eocdOffset - ZIP64_LOCATOR_BYTES;
    const zip64EocdOffsetBig = archiveBytes.readBigUInt64LE(locatorOffset + 8);
    if (
      zip64EocdOffsetBig < 0n ||
      zip64EocdOffsetBig + BigInt(ZIP64_EOCD_MIN_BYTES) > BigInt(locatorOffset)
    ) {
      throw new ArtifactSecurityError(
        'zip-invalid-archive',
        'ZIP64 EOCD offset is out of archive bounds',
      );
    }
    const zip64Offset = Number(zip64EocdOffsetBig);
    if (archiveBytes.readUInt32LE(zip64Offset) !== ZIP64_EOCD_SIGNATURE) {
      throw new ArtifactSecurityError(
        'zip-invalid-archive',
        'ZIP64 EOCD record has invalid signature',
      );
    }
    const totalEntriesBig = archiveBytes.readBigUInt64LE(zip64Offset + 32);
    const cdSizeBig = archiveBytes.readBigUInt64LE(zip64Offset + 40);
    const cdOffsetBig = archiveBytes.readBigUInt64LE(zip64Offset + 48);
    if (totalEntriesBig > BigInt(maxEntries))
      throw new ArtifactSecurityError(
        'zip-bounds-exceeded',
        `ZIP archive contains more than ${maxEntries} entries`,
      );
    if (cdOffsetBig < 0n || cdSizeBig < 0n || cdOffsetBig + cdSizeBig > zip64EocdOffsetBig) {
      throw new ArtifactSecurityError(
        'zip-invalid-archive',
        'ZIP64 Central Directory range is out of archive bounds',
      );
    }
    totalEntries = Number(totalEntriesBig);
    cdSize = Number(cdSizeBig);
    cdOffset = Number(cdOffsetBig);
    cdUpperBound = zip64Offset;
  }

  const hardRawCap = Math.max(maxEntries * 3, maxEntries + 512);
  if (totalEntries > hardRawCap)
    throw new ArtifactSecurityError(
      'zip-bounds-exceeded',
      `ZIP archive contains more than ${maxEntries} entries`,
    );

  const cdEnd = cdOffset + cdSize;
  if (cdOffset < 0 || cdSize < 0 || cdEnd > cdUpperBound) {
    throw new ArtifactSecurityError(
      'zip-invalid-archive',
      'ZIP Central Directory range exceeds archive bounds',
    );
  }

  let offset = cdOffset;
  let seenEntries = 0;
  let nonJunkEntries = 0;
  while (offset < cdEnd) {
    if (offset + 46 > cdEnd || archiveBytes.readUInt32LE(offset) !== ZIP_CD_SIGNATURE) {
      throw new ArtifactSecurityError(
        'zip-invalid-archive',
        'ZIP Central Directory contains malformed or truncated entry header',
      );
    }
    const nameLen = archiveBytes.readUInt16LE(offset + 28);
    const extraLen = archiveBytes.readUInt16LE(offset + 30);
    const commentLen = archiveBytes.readUInt16LE(offset + 32);
    const externalAttr = archiveBytes.readUInt32LE(offset + 38);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLen;
    const recordEnd = nameEnd + extraLen + commentLen;
    if (recordEnd > cdEnd)
      throw new ArtifactSecurityError(
        'zip-invalid-archive',
        'ZIP Central Directory entry extends past Central Directory end',
      );

    seenEntries += 1;
    if (seenEntries > hardRawCap)
      throw new ArtifactSecurityError(
        'zip-bounds-exceeded',
        `ZIP archive contains more than ${maxEntries} entries`,
      );

    const unixMode = (externalAttr >>> 16) & 0o170000;
    const rawName = archiveBytes.subarray(nameStart, nameEnd).toString('utf8');
    if (unixMode === 0o120000)
      throw new ArtifactSecurityError(
        'zip-symlink-blocked',
        `ZIP archive contains disallowed symbolic link entry: ${rawName}`,
      );
    const normalized = rawName.replace(/\\/g, '/');
    if (
      normalized.includes('\0') ||
      normalized.startsWith('/') ||
      /^[a-zA-Z]:/.test(normalized) ||
      normalized.split('/').some((seg) => seg === '..')
    ) {
      throw new ArtifactSecurityError('zip-unsafe-path', `压缩包包含越界路径：${rawName}`);
    }
    if (!hasMacosSystemJunkSegment(normalized) && ++nonJunkEntries > maxEntries) {
      throw new ArtifactSecurityError(
        'zip-bounds-exceeded',
        `ZIP archive contains more than ${maxEntries} entries`,
      );
    }

    offset = recordEnd;
  }

  if (offset !== cdEnd || seenEntries !== totalEntries) {
    throw new ArtifactSecurityError(
      'zip-invalid-archive',
      `ZIP Central Directory entry count mismatch: expected ${totalEntries}, parsed ${seenEntries}`,
    );
  }
}

export async function extractVerifiedZipArchive(
  zipPath: string,
  destDir: string,
  options: SafeZipExtractOptions = {},
): Promise<{ extractedFiles: number; totalUncompressedBytes: number }> {
  options.signal?.throwIfAborted();
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;
  const maxSingleEntryBytes = options.maxSingleEntryBytes ?? maxUncompressedBytes;

  mkdirSync(destDir, { recursive: true });
  const archiveBytes = readFileSync(zipPath);
  options.signal?.throwIfAborted();

  preScanZipCentralDirectory(archiveBytes, maxEntries);

  const zip = await JSZip.loadAsync(archiveBytes);
  const resolvedDest = path.resolve(destDir);
  const entries = Object.entries(zip.files).filter(
    ([relPath]) => !hasMacosSystemJunkSegment(relPath),
  );

  if (entries.length > maxEntries)
    throw new ArtifactSecurityError(
      'zip-bounds-exceeded',
      `ZIP archive contains ${entries.length} entries (exceeds ${maxEntries} limit)`,
    );

  // Pass 1: Pre-validate all entry paths and reject symlinks BEFORE writing a single byte.
  const validatedFiles: Array<{ entry: JSZip.JSZipObject; outPath: string }> = [];
  for (const [relPath, entry] of entries) {
    options.signal?.throwIfAborted();
    if (
      typeof entry.unixPermissions === 'number' &&
      (entry.unixPermissions & 0o170000) === 0o120000
    ) {
      throw new ArtifactSecurityError(
        'zip-symlink-blocked',
        `ZIP archive contains disallowed symbolic link entry: ${relPath}`,
      );
    }
    if (entry.dir) continue;
    const normalized = relPath.replace(/\\/g, '/');
    if (
      normalized.startsWith('/') ||
      /^[a-zA-Z]:/.test(normalized) ||
      normalized.split('/').some((seg) => seg === '..')
    ) {
      throw new ArtifactSecurityError('zip-unsafe-path', `压缩包包含越界路径：${relPath}`);
    }
    const outPath = path.resolve(resolvedDest, normalized);
    if (!outPath.startsWith(resolvedDest + path.sep))
      throw new ArtifactSecurityError('zip-unsafe-path', `压缩包包含越界路径：${relPath}`);
    validatedFiles.push({ entry, outPath });
  }

  // Pass 2: Stream-extract with strict cumulative uncompressed byte cap.
  const effectivePlatform = options.platform ?? process.platform;
  const writeFileFn = options.writeFileFn ?? atomicWriteFileSync;
  let totalUncompressedBytes = 0;
  for (const { entry, outPath } of validatedFiles) {
    options.signal?.throwIfAborted();
    const entryCap = Math.min(maxSingleEntryBytes, maxUncompressedBytes - totalUncompressedBytes);
    if (entryCap <= 0)
      throw new ArtifactSecurityError(
        'zip-bounds-exceeded',
        `ZIP archive total uncompressed size exceeds ${maxUncompressedBytes} byte limit`,
      );
    const content = await readZipEntryBounded(entry, entryCap, options.signal);
    totalUncompressedBytes += content.byteLength;
    const dir = path.dirname(outPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const mode = resolveExtractedPosixFileMode(entry.unixPermissions, effectivePlatform);
    writeFileFn(outPath, content, mode !== undefined ? { mode } : undefined);
  }
  return { extractedFiles: validatedFiles.length, totalUncompressedBytes };
}

export interface SafeArchiveExtractOptions extends SafeZipExtractOptions {
  readonly materializeSameDirSonameSymlinks?: boolean;
  readonly xzExecutable?: string;
  readonly xzTimeoutMs?: number;
  readonly xzDecompressStreamFn?: XzDecompressStreamFn;
}

export interface ExtractVerifiedArchiveResult {
  readonly extractedFiles: number;
  readonly totalUncompressedBytes: number;
  readonly materializedSymlinks: number;
  readonly format: SupportedArchiveFormat;
}

/** Dispatches `.zip` / `.tar.gz` / `.tar.xz` by magic bytes / extension to the matching verified extractor. */
export async function extractVerifiedArchive(
  archivePath: string,
  destDir: string,
  options: SafeArchiveExtractOptions = {},
): Promise<ExtractVerifiedArchiveResult> {
  const format = detectArchiveFormat(archivePath);
  if (format === 'zip') {
    const zipResult = await extractVerifiedZipArchive(archivePath, destDir, options);
    return { ...zipResult, materializedSymlinks: 0, format: 'zip' };
  }
  if (format === 'tar.gz' || format === 'tar.xz') {
    return extractVerifiedTarArchive(archivePath, destDir, {
      ...options,
      compression: format === 'tar.gz' ? 'gzip' : 'xz',
    });
  }
  throw new ArtifactSecurityError(
    'archive-unsupported-format',
    `Unsupported archive format for "${path.basename(archivePath)}" (expected .zip, .tar.gz, or .tar.xz)`,
  );
}

export interface VerifiedArtifactDownloaderConfig {
  allowedDomains?: readonly string[];
  redirectAllowedDomains?: readonly string[];
  maxBytes?: number;
  maxRedirects?: number;
  fetchFn?: ArtifactFetchFn;
  proxyResolver?: ArtifactProxyResolver;
  proxyFetchFn?: ArtifactFetchFn;
  guard?: ArtifactUrlGuard;
}

export class VerifiedArtifactDownloader {
  private readonly config: VerifiedArtifactDownloaderConfig;
  constructor(config: VerifiedArtifactDownloaderConfig = {}) {
    this.config = config;
  }

  assertUrl(url: string, signal?: AbortSignal): Promise<URL> {
    return assertAllowedHttpsArtifactUrl(url, {
      allowedDomains: this.config.allowedDomains,
      guard: this.config.guard,
      signal,
    });
  }

  downloadToBuffer(
    options: Omit<
      DownloadVerifiedBufferOptions,
      'allowedDomains' | 'redirectAllowedDomains' | 'fetchFn' | 'guard'
    > &
      Partial<
        Pick<
          DownloadVerifiedBufferOptions,
          'allowedDomains' | 'redirectAllowedDomains' | 'fetchFn' | 'guard'
        >
      >,
  ): Promise<DownloadVerifiedBufferResult> {
    return downloadVerifiedArtifactToBuffer({ ...this.config, ...options });
  }

  downloadToFile(
    options: Omit<
      DownloadVerifiedFileOptions,
      'allowedDomains' | 'redirectAllowedDomains' | 'fetchFn' | 'guard'
    > &
      Partial<
        Pick<
          DownloadVerifiedFileOptions,
          'allowedDomains' | 'redirectAllowedDomains' | 'fetchFn' | 'guard'
        >
      >,
  ): Promise<DownloadVerifiedFileResult> {
    return downloadVerifiedArtifactToFile({ ...this.config, ...options });
  }
}
