import type { GitHttpRequest, GitHttpResponse, HttpClient } from 'isomorphic-git';
import { type CloudSyncDnsResolver, createCloudSyncGuardedFetch } from './cloudSyncNetworkGuard';
import { CloudSyncError } from './types';

const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 30_000;

export type GitHttpAuth =
  | { readonly type: 'bearer'; readonly token: string }
  | { readonly type: 'basic'; readonly username?: string; readonly password: string };

export interface CreateCloudSyncGitHttpClientOptions {
  readonly allowInsecureHttp?: boolean;
  readonly maxRedirects?: number;
  readonly timeoutMs?: number;
  readonly dnsLookup?: CloudSyncDnsResolver;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly auth?: GitHttpAuth;
  readonly signal?: AbortSignal;
}

export function redactGitSecrets(message: string, knownSecrets?: readonly string[]): string {
  let out = message;
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (typeof secret === 'string' && secret.length >= 4)
        out = out.split(secret).join('[REDACTED]');
    }
  }
  return out
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|glpat-[A-Za-z0-9_-]{6,})/g,
      '[REDACTED]',
    )
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/\b(Basic)\s+[A-Za-z0-9+/=]{6,}/gi, '$1 [REDACTED]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@');
}

function collectKnownSecrets(
  auth: GitHttpAuth | undefined,
  headers: Readonly<Record<string, string>>,
): string[] {
  const secrets: string[] = [];
  if (auth?.type === 'bearer' && auth.token) secrets.push(auth.token);
  if (auth?.type === 'basic' && auth.password) {
    secrets.push(
      auth.password,
      Buffer.from(`${auth.username ?? ''}:${auth.password}`, 'utf8').toString('base64'),
    );
  }
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'authorization' || !val) continue;
    secrets.push(val);
    if (/^Basic\s+/i.test(val)) {
      const b64 = val.replace(/^Basic\s+/i, '').trim();
      if (b64) {
        secrets.push(b64);
        try {
          const decoded = Buffer.from(b64, 'base64').toString('utf8');
          const sep = decoded.indexOf(':');
          if (sep >= 0 && decoded.slice(sep + 1)) secrets.push(decoded.slice(sep + 1));
        } catch {
          /* ignore malformed base64 */
        }
      }
    } else if (/^Bearer\s+/i.test(val)) {
      const tok = val.replace(/^Bearer\s+/i, '').trim();
      if (tok) secrets.push(tok);
    }
  }
  return secrets;
}

function buildAuthHeaderValue(auth: GitHttpAuth): string | null {
  if (auth.type === 'bearer') return auth.token.trim() ? `Bearer ${auth.token.trim()}` : null;
  if (!auth.password) return null;
  const user = auth.username ?? 'x-access-token';
  return `Basic ${Buffer.from(`${user}:${auth.password}`, 'utf8').toString('base64')}`;
}

async function collectRequestBody(
  body: GitHttpRequest['body'] | Uint8Array | readonly Uint8Array[] | undefined,
): Promise<Uint8Array | undefined> {
  if (!body) return undefined;
  if (body instanceof Uint8Array) return body;
  const chunks: Uint8Array[] = [];
  let total = 0;
  const iterable = Array.isArray(body) ? body : (body as AsyncIterable<Uint8Array>);
  for await (const part of iterable) {
    const chunk = part instanceof Uint8Array ? part : new Uint8Array(part);
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  if (chunks.length === 0) return undefined;
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function* responseToAsyncIterator(response: Response): AsyncIterableIterator<Uint8Array> {
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          yield value instanceof Uint8Array ? value : new Uint8Array(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  const ab = await response.arrayBuffer();
  if (ab.byteLength > 0) yield new Uint8Array(ab);
}

function combineAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([a, b]) : a.aborted ? a : b;
}

function wrapGitHttpError(err: unknown, knownSecrets: readonly string[]): CloudSyncError {
  if (err instanceof CloudSyncError) {
    const clean = redactGitSecrets(err.message, knownSecrets);
    return clean === err.message
      ? err
      : new CloudSyncError(err.code, clean, {
          statusCode: err.statusCode,
          retryable: err.retryable,
        });
  }
  const raw = err instanceof Error ? err.message : String(err);
  const safe = redactGitSecrets(raw, knownSecrets);
  if (/ssrf|metadata|169\.254|100\.100\.100\.200/i.test(raw)) {
    return new CloudSyncError('ssrf-metadata-blocked', safe);
  }
  if (/insecure http|https required|protocol downgrade/i.test(raw)) {
    return new CloudSyncError('insecure-http-blocked', safe);
  }
  return new CloudSyncError('network-failed', `Git HTTP request failed: ${safe}`, {
    retryable: true,
  });
}

/** Creates an `isomorphic-git` `HttpClient` backed by Closure's SSRF + redirect-guarded fetch. */
export function createCloudSyncGitHttpClient(
  opts: CreateCloudSyncGitHttpClientOptions = {},
): HttpClient {
  const guardedFetch = createCloudSyncGuardedFetch({
    allowRedirects: true,
    maxRedirects: opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
    allowInsecureHttp: opts.allowInsecureHttp,
    resolveHost: opts.dnsLookup,
    baseFetch: opts.fetchFn,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });

  return {
    async request(req: GitHttpRequest): Promise<GitHttpResponse> {
      const method = (req.method ?? 'GET').toUpperCase();
      const headers: Record<string, string> = {};
      let hasAuthHeader = false;
      for (const [k, v] of Object.entries(req.headers ?? {})) {
        const lower = k.toLowerCase();
        if (lower === 'authorization') hasAuthHeader = true;
        headers[lower] = v;
      }
      if (!hasAuthHeader && opts.auth) {
        const authVal = buildAuthHeaderValue(opts.auth);
        if (authVal) headers.authorization = authVal;
      }
      const knownSecrets = collectKnownSecrets(opts.auth, headers);
      const signal = combineAbortSignals(opts.signal, req.signal);
      const bodyBytes = await collectRequestBody(req.body);

      let response: Response;
      try {
        response = await guardedFetch(req.url, {
          method,
          headers,
          body: bodyBytes ? Buffer.from(bodyBytes) : undefined,
          signal,
        });
      } catch (err) {
        throw wrapGitHttpError(err, knownSecrets);
      }

      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });
      return {
        url: response.url || req.url,
        method,
        headers: responseHeaders,
        body: responseToAsyncIterator(response),
        statusCode: response.status,
        statusMessage: response.statusText || '',
      };
    },
  };
}
