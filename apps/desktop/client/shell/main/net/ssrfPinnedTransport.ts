import { get as httpsGet } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { adaptUndiciDispatcherForRuntimeFetch } from '@closure/model-protocols';
export { adaptUndiciDispatcherForRuntimeFetch };
import type { DnsLookupFn } from '../research/netGuard';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;

export type SsrfPinnedErrorCode =
  | 'invalid-url'
  | 'scheme-blocked'
  | 'private-ip-blocked'
  | 'dns-failed'
  | 'redirect-blocked'
  | 'too-many-redirects'
  | 'hostname-mismatch';

export class SsrfPinnedError extends Error {
  readonly code: SsrfPinnedErrorCode;
  readonly url: string;
  readonly resolvedAddress?: string;

  constructor(
    code: SsrfPinnedErrorCode,
    url: string,
    message: string,
    options?: { resolvedAddress?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SsrfPinnedError';
    this.code = code;
    this.url = url;
    if (options?.resolvedAddress !== undefined) {
      this.resolvedAddress = options.resolvedAddress;
    }
  }
}

export interface SsrfPinnedTransportOptions {
  /** Legacy compatibility field (no longer used after private-IP SSRF blocking removal). */
  readonly allowedLocalOrigins?: readonly string[];
  /**
   * Optional strict allowlist of permitted redirect target origins (`https://host[:port]`).
   * When set, any redirect jumping outside these origins (and outside the initial origin)
   * is refused to prevent unauthorized redirects and credential leakage.
   */
  readonly allowedRedirectOrigins?: readonly string[];
  /** Whether redirects may be followed at all (default: true; set false to refuse all redirects). */
  readonly allowRedirects?: boolean;
  /** Maximum redirect hops in follow mode (default: 5). */
  readonly maxRedirects?: number;
  /** Legacy compatibility field (DNS pinning removed). */
  readonly resolveHost?: DnsLookupFn;
  /** Underlying fetch implementation (defaults to `globalThis.fetch`). */
  readonly baseFetch?: typeof globalThis.fetch;
  /** Enforce TLS certificate verification (default: true). */
  readonly rejectUnauthorized?: boolean;
  /** Legacy compatibility field. */
  readonly freeSocketTimeoutMs?: number;
}

function stripCrossOriginCredentials(headers: Headers): void {
  headers.delete('authorization');
  headers.delete('cookie');
  headers.delete('proxy-authorization');
}

function isAllowedRedirectOrigin(
  nextOrigin: string,
  initialOrigin: string,
  allowedRedirectOrigins?: readonly string[],
): boolean {
  if (!allowedRedirectOrigins || allowedRedirectOrigins.length === 0) {
    return true;
  }
  if (nextOrigin === initialOrigin) return true;
  return allowedRedirectOrigins.includes(nextOrigin);
}

function assertHttpOrHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new SsrfPinnedError('invalid-url', rawUrl, `Invalid URL: ${rawUrl}`, { cause });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfPinnedError(
      'scheme-blocked',
      rawUrl,
      `Blocked unsupported protocol "${parsed.protocol}": ${rawUrl}`,
    );
  }
  return parsed;
}

/**
 * Creates a Fetch-compatible transport with protocol and redirect credential hygiene:
 * 1. Enforces `http:`/`https:` scheme whitelist on initial URL and every redirect hop.
 * 2. Handles redirects manually up to `maxRedirects` (refuses unauthorized redirect origins,
 *    strips `Authorization`/`Cookie`/`Proxy-Authorization` across origins, rewrites method
 *    per RFC 9110 on 303 and POST 301/302).
 * 3. Uses standard transport with zero private-IP/DNS pinning false positives.
 */
export function createSsrfGuardedFetch(
  options: SsrfPinnedTransportOptions = {},
): typeof globalThis.fetch {
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const allowRedirects = options.allowRedirects !== false;

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const reqObj = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    let currentUrl = input instanceof URL ? input.href : reqObj ? reqObj.url : String(input);
    let method = (init?.method ?? reqObj?.method ?? 'GET').toUpperCase();
    const callerRedirect: RequestRedirect = init?.redirect ?? reqObj?.redirect ?? 'follow';
    const signal = init?.signal ?? reqObj?.signal ?? undefined;

    const headers = new Headers(reqObj?.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    let body: BodyInit | null | undefined = init?.body ?? (reqObj ? reqObj.body : undefined);
    const initialParsed = assertHttpOrHttpsUrl(currentUrl);
    const initialOrigin = initialParsed.origin;
    currentUrl = initialParsed.href;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      signal?.throwIfAborted();
      const prevParsed = assertHttpOrHttpsUrl(currentUrl);

      const hopInit: RequestInit = {
        ...init,
        method,
        headers,
        body,
        redirect: 'manual',
        signal,
      };

      const response = await baseFetch(currentUrl, hopInit);

      const isRedirect = REDIRECT_STATUSES.has(response.status);
      if (!isRedirect || callerRedirect === 'manual') {
        return response;
      }

      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel failure on redirect body
      }

      if (callerRedirect === 'error' || !allowRedirects) {
        throw new SsrfPinnedError(
          'redirect-blocked',
          currentUrl,
          `Unauthorized redirect (HTTP ${response.status}) refused for ${currentUrl}`,
        );
      }

      const location = response.headers.get('location');
      if (!location) {
        throw new SsrfPinnedError(
          'redirect-blocked',
          currentUrl,
          `Redirect (HTTP ${response.status}) missing Location header: ${currentUrl}`,
        );
      }

      if (hop === maxRedirects) {
        throw new SsrfPinnedError(
          'too-many-redirects',
          currentUrl,
          `Exceeded maximum redirects (${maxRedirects}) while fetching ${currentUrl}`,
        );
      }

      let nextParsed: URL;
      try {
        nextParsed = new URL(location, prevParsed);
      } catch (cause) {
        throw new SsrfPinnedError(
          'invalid-url',
          location,
          `Invalid redirect target "${location}" from ${currentUrl}`,
          { cause },
        );
      }

      if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
        throw new SsrfPinnedError(
          'scheme-blocked',
          nextParsed.href,
          `Redirect to disallowed protocol "${nextParsed.protocol}" blocked`,
        );
      }

      if (
        !isAllowedRedirectOrigin(nextParsed.origin, initialOrigin, options.allowedRedirectOrigins)
      ) {
        throw new SsrfPinnedError(
          'redirect-blocked',
          nextParsed.href,
          `Redirect to unauthorized origin "${nextParsed.origin}" blocked`,
        );
      }

      if (nextParsed.origin !== prevParsed.origin) {
        stripCrossOriginCredentials(headers);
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

    throw new SsrfPinnedError(
      'too-many-redirects',
      currentUrl,
      `Exceeded maximum redirects (${maxRedirects})`,
    );
  }) as typeof globalThis.fetch;
}

/**
 * Standard Node `https.get` transport for pure-Node fallbacks (e.g. `resolveSystemHttpsRequest`
 * outside Electron), enforcing TLS certificate verification without DNS pinning.
 */
export function createPinnedHttpsRequestTransport(
  options: Pick<SsrfPinnedTransportOptions, 'rejectUnauthorized'> = {},
): (url: URL, listener: (response: IncomingMessage) => void) => ClientRequest {
  return (url, listener) => {
    if (url.protocol !== 'https:') {
      throw new SsrfPinnedError(
        'scheme-blocked',
        url.href,
        `Blocked unsupported protocol "${url.protocol}": ${url.href}`,
      );
    }
    return httpsGet(
      url,
      {
        rejectUnauthorized: options.rejectUnauthorized !== false,
        headers: {
          host: url.host,
          'accept-encoding': 'identity',
        },
      },
      listener,
    );
  };
}
