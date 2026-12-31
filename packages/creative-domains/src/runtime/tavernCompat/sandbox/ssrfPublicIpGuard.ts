import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import type { LookupAddress } from 'node:dns';
import { BLOCKED_CUSTOM_HEADER_NAMES } from '@closure/shared-contracts';
import { isSensitiveCustomHeader } from '@closure/shell-core/config/modelKeyFileReader';

/**
 * Strict Public-IP SSRF Validation, DNS-Pinned Public HTTP(S) Transport, and Outbound Header Sanitization.
 *
 * Security invariants:
 * - Rejects loopback, RFC1918, CGNAT, link-local, cloud metadata (`169.254.169.254`),
 *   IPv6 ULA/link-local/IPv4-mapped/IPv4-translated (`::ffff:0:0:0/96`), NAT64 (`64:ff9b::/96`,
 *   `64:ff9b:1::/48`), 6to4 (`2002::/16`), and Teredo (`2001::/32`).
 * - Eliminates TOCTOU DNS rebinding by pinning the socket `lookup` callback to the exact
 *   already-verified public IP address on every hop (zero second DNS lookup).
 */

export const TAVERN_VIRTUAL_BRIDGE_HOST = 'closure-tavern-bridge.internal';
export const TAVERN_VIRTUAL_BRIDGE_ORIGIN = `https://${TAVERN_VIRTUAL_BRIDGE_HOST}`;

export type TavernAllowlistErrorCode =
  | 'showcase-blocked'
  | 'invalid-url'
  | 'scheme-blocked'
  | 'ssrf-private-blocked'
  | 'dns-failed'
  | 'denied-default'
  | 'denied-permanent'
  | 'approval-timeout'
  | 'approval-cancelled'
  | 'redirect-blocked'
  | 'response-too-large'
  | 'timeout'
  | 'network-error';

export class TavernAllowlistError extends Error {
  readonly code: TavernAllowlistErrorCode;
  readonly url: string;
  readonly hostname?: string;

  constructor(code: TavernAllowlistErrorCode, url: string, message: string, hostname?: string) {
    super(message);
    this.name = 'TavernAllowlistError';
    this.code = code;
    this.url = url;
    if (hostname !== undefined) {
      this.hostname = hostname;
    }
  }
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.localdomain', '.internal', '.arpa'];

const ALWAYS_STRIPPED_OUTBOUND_HEADERS = new Set([
  ...BLOCKED_CUSTOM_HEADER_NAMES,
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'anthropic-api-key',
  'openai-api-key',
  'x-auth-token',
  'x-csrf-token',
  'origin',
  'referer',
]);

export function normalizeAllowlistHostname(hostname: string): string {
  return hostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
}

export function isVirtualBridgeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      normalizeAllowlistHostname(parsed.hostname) === TAVERN_VIRTUAL_BRIDGE_HOST &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast, reserved & broadcast
  return false;
}

function expandIpv6Groups(raw: string): number[] | null {
  const clean = raw.toLowerCase().split('%')[0] ?? '';
  let addr = clean;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const p of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
    groups.push(Number.parseInt(p, 16));
  }
  return groups;
}

export function isPrivateOrReservedIpv6(ip: string): boolean {
  const groups = expandIpv6Groups(ip);
  if (!groups) return true;
  if (groups.every((g) => g === 0)) return true; // ::
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1

  const g0 = groups[0]!;
  const g1 = groups[1]!;
  const g2 = groups[2]!;
  const g3 = groups[3]!;
  const g4 = groups[4]!;
  const g5 = groups[5]!;

  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    const d = groups[7]! & 0xff;
    return isPrivateOrReservedIpv4(`${a}.${b}.${c}.${d}`);
  }
  // IPv4-translated (::ffff:0:0:0/96, RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
  // NAT64 well-known (64:ff9b::/96) & local-use private NAT64 (64:ff9b:1::/48, RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    const d = groups[7]! & 0xff;
    return isPrivateOrReservedIpv4(`${a}.${b}.${c}.${d}`);
  }
  // 6to4 (2002::/16, deprecated RFC 7526 — embeds arbitrary IPv4 in groups[1..2])
  if (g0 === 0x2002) return true;
  // Teredo tunneling (2001::/32, RFC 4380)
  if (g0 === 0x2001 && g1 === 0x0000) return true;

  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = normalizeAllowlistHostname(ip);
  const version = isIP(clean);
  if (version === 4) return isPrivateOrReservedIpv4(clean);
  if (version === 6) return isPrivateOrReservedIpv6(clean);
  return true;
}

export function assertPublicHostnameLexical(rawUrl: string): { parsed: URL; hostname: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TavernAllowlistError('invalid-url', rawUrl, `Invalid URL: ${rawUrl}`);
  }
  if (
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'ws:' &&
    parsed.protocol !== 'wss:'
  ) {
    throw new TavernAllowlistError(
      'scheme-blocked',
      rawUrl,
      `Blocked non-network protocol "${parsed.protocol}"`,
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new TavernAllowlistError(
      'invalid-url',
      rawUrl,
      'URLs with embedded credentials are forbidden',
    );
  }
  const hostname = normalizeAllowlistHostname(parsed.hostname);
  if (!hostname) {
    throw new TavernAllowlistError('invalid-url', rawUrl, 'Empty hostname');
  }
  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((s) => hostname.endsWith(s))
  ) {
    throw new TavernAllowlistError(
      'ssrf-private-blocked',
      rawUrl,
      `Blocked private/internal hostname "${hostname}"`,
      hostname,
    );
  }
  if (isIP(hostname) !== 0 && isPrivateOrReservedIp(hostname)) {
    throw new TavernAllowlistError(
      'ssrf-private-blocked',
      rawUrl,
      `Blocked private/loopback/metadata IP "${hostname}"`,
      hostname,
    );
  }
  return { parsed, hostname };
}

/**
 * Strips all host credentials, cookies, and sensitive/wire headers from outbound proxy requests.
 */
export function sanitizeCleanExternalHeaders(
  input?: Record<string, string>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!input) return clean;
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = rawName.trim();
    const lower = name.toLowerCase();
    if (!name || typeof rawValue !== 'string') continue;
    if (ALWAYS_STRIPPED_OUTBOUND_HEADERS.has(lower)) continue;
    if (isSensitiveCustomHeader(name, rawValue)) continue;
    if (/[\r\n\0]/.test(name) || /[\r\n\0]/.test(rawValue)) continue;
    clean[name] = rawValue;
  }
  return clean;
}

/**
 * Creates a DNS-pinned lookup callback locked to an already-verified public IP address.
 * Eliminates TOCTOU DNS rebinding between pre-check and TCP socket connection.
 */
export function createPinnedPublicLookup(pinnedIp: string, urlForError: string) {
  const family = isIP(pinnedIp);
  if (family === 0 || isPrivateOrReservedIp(pinnedIp)) {
    throw new TavernAllowlistError(
      'ssrf-private-blocked',
      urlForError,
      `Refused to pin private/invalid IP "${pinnedIp}"`,
    );
  }
  return (
    _hostname: string,
    options:
      | { all?: boolean }
      | ((
          err: NodeJS.ErrnoException | null,
          address: string | LookupAddress[],
          family?: number,
        ) => void),
    cb?: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    const callback = typeof options === 'function' ? options : cb;
    const all = typeof options === 'object' && options?.all === true;
    if (!callback) return;
    if (isPrivateOrReservedIp(pinnedIp)) {
      callback(
        new TavernAllowlistError(
          'ssrf-private-blocked',
          urlForError,
          `Pinned IP rejected: ${pinnedIp}`,
        ) as NodeJS.ErrnoException,
        '',
      );
      return;
    }
    if (all) {
      callback(null, [{ address: pinnedIp, family }]);
    } else {
      callback(null, pinnedIp, family);
    }
  };
}

export function resolveTlsServername(rawHostname: string): string | undefined {
  const normalized = normalizeAllowlistHostname(rawHostname);
  return !normalized || isIP(normalized) ? undefined : normalized;
}

/**
 * Pure-Node DNS-pinned HTTP(S) transport for sandbox allowlist proxy fetches.
 * Connects ONLY to `pinnedIp` via custom `lookup`, preserves TLS SNI (`servername`) & strict
 * certificate validation, never sends ambient cookies, and returns a Web `Response`.
 */
export function executeDnsPinnedNodeFetch(
  parsed: URL,
  pinnedIp: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<Response> {
  const isHttps = parsed.protocol === 'https:';
  const normalizedHost = normalizeAllowlistHostname(parsed.hostname);
  const lookup = createPinnedPublicLookup(pinnedIp, parsed.href);
  const reqHeaders: Record<string, string> = { ...init.headers, host: parsed.host };

  return new Promise<Response>((resolve, reject) => {
    if (init.signal?.aborted) {
      reject(
        new TavernAllowlistError(
          'approval-cancelled',
          parsed.href,
          'Request aborted',
          normalizedHost,
        ),
      );
      return;
    }
    const requester = isHttps ? httpsRequest : httpRequest;
    const req = requester(
      {
        protocol: parsed.protocol,
        hostname: normalizedHost,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: init.method,
        headers: reqHeaders,
        lookup: lookup as unknown as HttpsRequestOptions['lookup'],
        ...(isHttps
          ? { servername: resolveTlsServername(parsed.hostname), rejectUnauthorized: true }
          : {}),
      },
      (res: IncomingMessage) => {
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined || k.toLowerCase() === 'set-cookie') continue;
          headers.set(k, Array.isArray(v) ? v.join(', ') : v);
        }
        const status = res.statusCode ?? 502;
        const noBodyStatus = status === 204 || status === 205 || status === 304;
        const webBody = noBodyStatus
          ? null
          : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>);
        resolve(new Response(webBody, { status, statusText: res.statusMessage ?? '', headers }));
      },
    );

    const onAbort = (): void => {
      req.destroy(new Error('Request aborted'));
    };
    init.signal?.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => {
      init.signal?.removeEventListener('abort', onAbort);
    });
    req.on('error', (err) => {
      reject(err);
    });

    if (init.body !== undefined && init.method !== 'GET' && init.method !== 'HEAD') {
      req.write(init.body, 'utf8');
    }
    req.end();
  });
}

/**
 * Reads a Web `Response` body with strict declared & streamed byte ceilings.
 */
export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  url: string,
  hostname: string,
): Promise<Uint8Array> {
  const declaredLen = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new TavernAllowlistError(
      'response-too-large',
      url,
      `Response Content-Length (${declaredLen}) exceeds max limit (${maxBytes})`,
      hostname,
    );
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new TavernAllowlistError(
            'response-too-large',
            url,
            `Response exceeded max limit (${maxBytes} bytes)`,
            hostname,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}
