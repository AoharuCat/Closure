import { lookup as dnsLookup } from 'node:dns/promises';
import {
  createSsrfGuardedFetch,
  SsrfPinnedError,
} from '@closure/shell-core/net/ssrfPinnedTransport';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import {
  executeDnsPinnedNodeFetch,
  normalizeAllowlistHostname,
  readBoundedResponseBytes,
  sanitizeCleanExternalHeaders,
  TavernAllowlistError,
} from './ssrfPublicIpGuard';

/**
 * Credential-free, DNS-pinned clean proxy fetch executor and helper utilities for approved allowlist requests.
 */

export interface TavernPendingAllowlistRequest {
  readonly requestId: string;
  readonly projectId: string;
  readonly scriptId: string;
  readonly scriptName: string;
  readonly hostname: string;
  readonly path: string;
  readonly url: string;
  readonly method: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
}

export function allowlistKey(projectId: string, scriptId: string, hostname: string): string {
  return `${projectId}\u0000${scriptId}\u0000${normalizeAllowlistHostname(hostname)}`;
}

export async function defaultResolveHost(hostname: string): Promise<string[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

export async function waitWithAbort(
  promise: Promise<boolean>,
  signal: AbortSignal | undefined,
  url: string,
  hostname: string,
): Promise<boolean> {
  if (!signal) return promise;
  if (signal.aborted) {
    throw new TavernAllowlistError(
      'approval-cancelled',
      url,
      'Allowlist approval aborted by caller',
      hostname,
    );
  }
  return new Promise<boolean>((resolve, reject) => {
    const onAbort = (): void => {
      reject(
        new TavernAllowlistError(
          'approval-cancelled',
          url,
          'Allowlist approval aborted by caller',
          hostname,
        ),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export interface TavernCleanExternalFetchRequest {
  readonly projectId: string;
  readonly projectDir?: string;
  readonly scriptId: string;
  readonly scriptName?: string;
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}

export interface TavernCleanExternalFetchResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
  readonly url: string;
}

export interface VerifiedPublicAddress {
  readonly parsed: URL;
  readonly hostname: string;
  readonly pinnedIp: string;
}

export interface PinnedAllowlistFetchContext {
  readonly verified: VerifiedPublicAddress;
  readonly req: TavernCleanExternalFetchRequest;
  readonly assertPublicAddress: (rawUrl: string) => Promise<VerifiedPublicAddress>;
  readonly injectedBaseFetch?: typeof globalThis.fetch;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly knownSecretsProvider?: () => Iterable<string | null | undefined>;
}

/**
 * Executes a DNS-pinned, credential-free clean proxy fetch after authorization + SSRF verification.
 * Pins hop 0 to `verified.pinnedIp` and re-verifies + pins every same-origin redirect hop.
 */
export async function executePinnedAllowlistFetch(
  ctx: PinnedAllowlistFetchContext,
): Promise<TavernCleanExternalFetchResponse> {
  const { parsed, hostname, pinnedIp } = ctx.verified;
  const { req } = ctx;
  const cleanHeaders = sanitizeCleanExternalHeaders(req.headers);

  const knownSecrets = ctx.knownSecretsProvider?.();
  assertNoSecretLeakInDto(
    { url: parsed.href, headers: cleanHeaders, body: req.body },
    knownSecrets ? { knownSecrets } : undefined,
  );

  const method = (req.method ?? 'GET').toUpperCase();
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(req.signal?.reason);
  if (req.signal) {
    if (req.signal.aborted) {
      throw new TavernAllowlistError(
        'approval-cancelled',
        parsed.href,
        'Request aborted',
        hostname,
      );
    }
    req.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new Error('external-fetch-timeout')),
    ctx.timeoutMs,
  );

  let hopIndex = 0;
  const pinnedHopFetch: typeof globalThis.fetch = async (input, init) => {
    const hopUrl =
      input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
    const verified =
      hopIndex === 0 ? { parsed, hostname, pinnedIp } : await ctx.assertPublicAddress(hopUrl);
    hopIndex += 1;
    const hopHeaders: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        hopHeaders[k] = v;
      });
    }
    const hopMethod = (init?.method ?? 'GET').toUpperCase();
    const hopBody = typeof init?.body === 'string' ? init.body : undefined;
    if (ctx.injectedBaseFetch) {
      return ctx.injectedBaseFetch(verified.parsed.href, {
        ...init,
        method: hopMethod,
        headers: hopHeaders,
        credentials: 'omit',
      });
    }
    return executeDnsPinnedNodeFetch(verified.parsed, verified.pinnedIp, {
      method: hopMethod,
      headers: hopHeaders,
      body: hopBody,
      signal: init?.signal ?? undefined,
    });
  };

  const guardedFetch = createSsrfGuardedFetch({
    baseFetch: pinnedHopFetch,
    allowRedirects: true,
    maxRedirects: 3,
    allowedRedirectOrigins: [parsed.origin],
  });

  try {
    const response = await guardedFetch(parsed.href, {
      method,
      headers: cleanHeaders,
      credentials: 'omit',
      ...(req.body !== undefined && method !== 'GET' && method !== 'HEAD'
        ? { body: req.body }
        : {}),
      redirect: 'follow',
      signal: controller.signal,
    });

    const merged = await readBoundedResponseBytes(
      response,
      ctx.maxResponseBytes,
      parsed.href,
      hostname,
    );
    const safeRespHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() !== 'set-cookie') safeRespHeaders[key] = value;
    });
    return {
      status: response.status,
      statusText: response.statusText,
      headers: safeRespHeaders,
      body: merged,
      url: response.url || parsed.href,
    };
  } catch (err) {
    if (err instanceof TavernAllowlistError) throw err;
    if (err instanceof SsrfPinnedError) {
      throw new TavernAllowlistError('redirect-blocked', err.url, err.message, hostname);
    }
    if (controller.signal.aborted) {
      throw new TavernAllowlistError(
        'timeout',
        parsed.href,
        `External fetch timed out or aborted after ${ctx.timeoutMs}ms`,
        hostname,
      );
    }
    throw new TavernAllowlistError(
      'network-error',
      parsed.href,
      err instanceof Error ? err.message : 'External fetch failed',
      hostname,
    );
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener('abort', onParentAbort);
  }
}
