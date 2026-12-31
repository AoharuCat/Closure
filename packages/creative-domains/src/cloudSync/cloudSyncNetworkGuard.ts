import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { CloudSyncEndpointClass } from '@closure/shared-contracts';
import { createAuthProxyAwareFetch } from '@closure/pi-runtime-host/auth/authProxyFetch';
import { createSsrfGuardedFetch } from '@closure/shell-core/net/ssrfPinnedTransport';
import { CloudSyncError } from './types';

export interface DnsResolvedAddress {
  readonly address: string;
  readonly family: number;
}

export type CloudSyncDnsResolver = (hostname: string) => Promise<readonly DnsResolvedAddress[]>;

export interface CloudSyncNetworkGuardOptions {
  readonly allowInsecureHttp?: boolean;
  readonly allowRedirects?: boolean;
  readonly maxRedirects?: number;
  readonly timeoutMs?: number;
  readonly baseFetch?: typeof globalThis.fetch;
  readonly resolveHost?: CloudSyncDnsResolver;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;

const EXACT_BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
  '::ffff:169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
]);

function stripIpv6Brackets(hostname: string): string {
  let lower = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (lower.startsWith('[') && lower.endsWith(']')) lower = lower.slice(1, -1);
  const pct25 = lower.indexOf('%25');
  if (pct25 >= 0) lower = lower.slice(0, pct25);
  const pct = lower.indexOf('%');
  if (pct >= 0) lower = lower.slice(0, pct);
  return lower;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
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

function expandIpv6(host: string): string | null {
  let raw = stripIpv6Brackets(host);
  if (isIP(raw) !== 6) return null;
  if (raw.includes('.')) {
    const lastColon = raw.lastIndexOf(':');
    if (lastColon < 0) return null;
    const octets = parseIpv4Octets(raw.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16).padStart(4, '0');
    const lo = ((octets[2] << 8) | octets[3]).toString(16).padStart(4, '0');
    raw = `${raw.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = raw.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fillCount = 8 - left.length - right.length;
  if (halves.length === 1 && fillCount !== 0) return null;
  if (fillCount < 0) return null;
  const groups = [...left, ...Array<string>(fillCount).fill('0'), ...right];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, '0')).join(':');
}

function extractEmbeddedIpv4(host: string): [number, number, number, number] | null {
  const expanded = expandIpv6(host);
  if (!expanded) return null;
  const g = expanded.split(':');
  const isMapped =
    g[0] === '0000' &&
    g[1] === '0000' &&
    g[2] === '0000' &&
    g[3] === '0000' &&
    g[4] === '0000' &&
    g[5] === 'ffff';
  const isTranslated =
    g[0] === '0000' &&
    g[1] === '0000' &&
    g[2] === '0000' &&
    g[3] === '0000' &&
    g[4] === 'ffff' &&
    g[5] === '0000';
  if (!isMapped && !isTranslated) return null;
  const hi = Number.parseInt(g[6]!, 16);
  const lo = Number.parseInt(g[7]!, 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function classifyIpHost(rawHost: string): CloudSyncEndpointClass | null {
  const host = stripIpv6Brackets(rawHost);
  if (isMetadataBlockedHostOrIp(host)) return 'public-cloud';
  const ipv4 = parseIpv4Octets(host) ?? extractEmbeddedIpv4(host);
  if (ipv4) {
    const [a, b, c, d] = ipv4;
    if (a === 127) return 'loopback';
    if (a === 10) return 'private-lan';
    if (a === 172 && b >= 16 && b <= 31) return 'private-lan';
    if (a === 192 && b === 168) return 'private-lan';
    if (a === 100 && b >= 64 && b <= 127 && !(a === 100 && b === 100 && c === 100 && d === 200)) {
      return 'private-lan';
    }
    return 'public-cloud';
  }
  if (isIP(host) === 6) {
    const expanded = expandIpv6(host);
    if (expanded === '0000:0000:0000:0000:0000:0000:0000:0001') return 'loopback';
    if (expanded) {
      const firstWord = Number.parseInt(expanded.slice(0, 4), 16);
      if ((firstWord & 0xfe00) === 0xfc00) return 'private-lan';
      if ((firstWord & 0xffc0) === 0xfe80) return 'private-lan';
    }
    return 'public-cloud';
  }
  return null;
}

export function isMetadataBlockedHostOrIp(rawHost: string): boolean {
  const host = stripIpv6Brackets(rawHost);
  if (!host) return false;
  if (EXACT_BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (host.endsWith('.metadata.google.internal') || host.endsWith('.metadata.goog')) return true;

  const ipv4 = parseIpv4Octets(host) ?? extractEmbeddedIpv4(host);
  if (ipv4) {
    const [a, b, c, d] = ipv4;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    return false;
  }

  const expanded = expandIpv6(host);
  return expanded === 'fd00:0ec2:0000:0000:0000:0000:0000:0254';
}

export function classifyEndpoint(rawUrl: string): CloudSyncEndpointClass {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'public-cloud';
  }
  const host = stripIpv6Brackets(parsed.hostname);
  if (!host) return 'public-cloud';
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';

  const ipClass = classifyIpHost(host);
  if (ipClass) return ipClass;

  if (!host.includes('.')) return 'private-lan';
  if (
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    (host.endsWith('.internal') && !isMetadataBlockedHostOrIp(host))
  ) {
    return 'private-lan';
  }
  return 'public-cloud';
}

export async function assertCloudSyncUrlSafe(
  rawUrl: string,
  options: { allowInsecureHttp?: boolean; resolveHost?: CloudSyncDnsResolver } = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new CloudSyncError('network-failed', `Invalid cloud sync URL: ${rawUrl}`, { cause });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CloudSyncError('insecure-http-blocked', `Unsupported protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new CloudSyncError(
      'path-unsafe',
      'Embedded credentials in cloud sync URL are forbidden.',
    );
  }

  const host = stripIpv6Brackets(parsed.hostname);
  if (isMetadataBlockedHostOrIp(host)) {
    throw new CloudSyncError('ssrf-metadata-blocked', `Blocked cloud metadata host/IP: ${host}`);
  }

  const isHttp = parsed.protocol === 'http:';
  if (isHttp && (!options.allowInsecureHttp || classifyEndpoint(parsed.href) === 'public-cloud')) {
    throw new CloudSyncError(
      'insecure-http-blocked',
      'Insecure HTTP endpoint blocked; enable allowInsecureHttp only for trusted LAN/loopback backends.',
    );
  }

  if (isIP(host) === 0) {
    const resolver =
      options.resolveHost ??
      (async (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
    let records: readonly DnsResolvedAddress[];
    try {
      records = await resolver(host);
    } catch (cause) {
      throw new CloudSyncError('network-failed', `DNS resolution failed for ${host}`, {
        retryable: true,
        cause,
      });
    }
    if (isHttp && records.length === 0) {
      throw new CloudSyncError('insecure-http-blocked', `No private DNS records for HTTP ${host}`);
    }
    for (const rec of records) {
      if (isMetadataBlockedHostOrIp(rec.address)) {
        throw new CloudSyncError(
          'ssrf-metadata-blocked',
          `Hostname ${host} resolved to blocked cloud metadata IP ${rec.address}`,
        );
      }
      const recClass = classifyIpHost(rec.address);
      if (isHttp && recClass !== 'private-lan' && recClass !== 'loopback') {
        throw new CloudSyncError(
          'insecure-http-blocked',
          `Insecure HTTP blocked: ${host} resolved to public IP ${rec.address}`,
        );
      }
    }
  }
  return parsed;
}

export function createCloudSyncGuardedFetch(
  options: CloudSyncNetworkGuardOptions = {},
): typeof globalThis.fetch {
  const allowInsecureHttp = Boolean(options.allowInsecureHttp);
  const allowRedirects = options.allowRedirects === true;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? 30_000;

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const reqObj = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    const initialUrl = input instanceof URL ? input.href : reqObj ? reqObj.url : String(input);

    const runHop = async (hopUrl: RequestInfo | URL, hopInit: RequestInit): Promise<Response> => {
      let capturedError: unknown;
      const baseSsrfFetch = createSsrfGuardedFetch({
        allowRedirects: false,
        baseFetch: options.baseFetch,
      });
      const capturingFetch: typeof globalThis.fetch = async (reqInput, reqInit) => {
        try {
          return await baseSsrfFetch(reqInput, reqInit);
        } catch (err) {
          capturedError = err;
          throw err;
        }
      };
      const proxyFetch = createAuthProxyAwareFetch({
        requireHttps: !allowInsecureHttp,
        timeoutMs,
        baseFetch: capturingFetch,
        systemFetch: capturingFetch,
      });
      try {
        return await proxyFetch(hopUrl, hopInit);
      } catch (err) {
        if (capturedError !== undefined) throw capturedError;
        throw err;
      }
    };

    if (!allowRedirects) {
      await assertCloudSyncUrlSafe(initialUrl, {
        allowInsecureHttp,
        resolveHost: options.resolveHost,
      });
      return runHop(input, { ...init, redirect: 'error' });
    }

    let currentUrl = initialUrl;
    let method = (init?.method ?? reqObj?.method ?? 'GET').toUpperCase();
    const signal = init?.signal ?? reqObj?.signal ?? undefined;
    const headers = new Headers(reqObj?.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    let body: BodyInit | null | undefined = init?.body ?? (reqObj ? reqObj.body : undefined);

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      signal?.throwIfAborted();
      const prevParsed = await assertCloudSyncUrlSafe(currentUrl, {
        allowInsecureHttp,
        resolveHost: options.resolveHost,
      });
      const response = await runHop(prevParsed.href, {
        ...init,
        method,
        headers,
        body,
        redirect: 'manual',
        signal,
      });
      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get('location');
      if (!location) {
        throw new CloudSyncError(
          'network-failed',
          `Redirect (HTTP ${response.status}) missing Location header.`,
        );
      }
      if (hop === maxRedirects) {
        throw new CloudSyncError('network-failed', `Exceeded maximum redirects (${maxRedirects}).`);
      }
      let nextParsed: URL;
      try {
        nextParsed = new URL(location, prevParsed);
      } catch (cause) {
        throw new CloudSyncError('network-failed', `Invalid redirect target URL.`, { cause });
      }
      if (prevParsed.protocol === 'https:' && nextParsed.protocol === 'http:') {
        throw new CloudSyncError(
          'insecure-http-blocked',
          'Blocked HTTPS to HTTP protocol downgrade during redirect.',
        );
      }
      if (nextParsed.origin !== prevParsed.origin) {
        headers.delete('authorization');
        headers.delete('cookie');
        headers.delete('proxy-authorization');
      }
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) &&
          method !== 'GET' &&
          method !== 'HEAD')
      ) {
        method = 'GET';
        body = undefined;
        headers.delete('content-length');
        headers.delete('content-type');
      }
      currentUrl = nextParsed.href;
    }

    throw new CloudSyncError('network-failed', `Exceeded maximum redirects (${maxRedirects}).`);
  }) as typeof globalThis.fetch;
}
