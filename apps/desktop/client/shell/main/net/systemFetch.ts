import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import {
  createPinnedHttpsRequestTransport,
  createSsrfGuardedFetch,
  type SsrfPinnedTransportOptions,
} from './ssrfPinnedTransport';
import { attachAppProxyLoginHandler } from './appProxyManager';
export {
  SsrfPinnedError,
  adaptUndiciDispatcherForRuntimeFetch,
  createSsrfGuardedFetch,
  createPinnedHttpsRequestTransport,
} from './ssrfPinnedTransport';
export type { SsrfPinnedErrorCode, SsrfPinnedTransportOptions } from './ssrfPinnedTransport';
const DEFAULT_SYSTEM_FETCH_IDLE_TIMEOUT_MS = 60_000;
const MAX_FOLLOW_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
export interface ElectronNetClientRequestLike extends EventEmitter {
  end(chunk?: string | Buffer | Uint8Array): void;
  abort(): void;
  setHeader?(name: string, value: string): void;
  followRedirect?(): void;
}
export interface ElectronNetIncomingMessageLike extends EventEmitter {
  readonly statusCode: number;
  readonly statusMessage?: string;
  readonly headers: Record<string, string | string[]>;
  pause?(): void;
  resume?(): void;
}
export interface ElectronNetLike {
  fetch?: (
    input: string | Request,
    init?: RequestInit & { bypassCustomProtocolHandlers?: boolean },
  ) => Promise<Response>;
  request?: (options: {
    method?: string;
    url: string;
    redirect?: 'follow' | 'error' | 'manual';
    bypassCustomProtocolHandlers?: boolean;
    headers?: Record<string, string | string[]>;
  }) => ElectronNetClientRequestLike;
}
export type HttpsRequestTransport = (
  url: URL,
  listener: (response: IncomingMessage) => void,
) => ClientRequest;
export interface ElectronNetRequestFetchOptions {
  /** Idle/stall timeout in ms (resets on headers and each data chunk). `0` disables. Default 60s. */
  idleTimeoutMs?: number;
}
async function loadElectronNet(): Promise<ElectronNetLike | null> {
  try {
    const mod = (await import('electron')) as {
      net?: ElectronNetLike;
      default?: { net?: ElectronNetLike };
    };
    const candidate = mod.net ?? mod.default?.net;
    return candidate && typeof candidate === 'object' ? candidate : null;
  } catch {
    return null;
  }
}
function normalizeElectronHeaders(
  rawHeaders: Record<string, string | string[]> | undefined,
): Record<string, string | string[] | undefined> {
  const normalized: Record<string, string | string[] | undefined> = {};
  if (!rawHeaders) return normalized;
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    normalized[lower] = Array.isArray(value) && value.length === 1 ? value[0] : value;
  }
  return normalized;
}
function stripTransparentDecompressionHeaders(
  headers: Record<string, string | string[] | undefined>,
): void {
  const rawEncoding = headers['content-encoding'];
  const encodingText = Array.isArray(rawEncoding)
    ? rawEncoding.join(',').trim().toLowerCase()
    : (rawEncoding ?? '').trim().toLowerCase();
  if (encodingText && encodingText !== 'identity') {
    // Chromium's network stack transparently decompresses Content-Encoding
    // before emitting 'data' chunks. Strip compressed wire headers so downstream
    // exact-size/SHA-256 verifiers compare against the decoded payload bytes.
    delete headers['content-encoding'];
    delete headers['content-length'];
  }
}
function buildWebHeaders(
  rawHeaders: Record<string, string | string[]> | undefined,
  stripTransparentCompression: boolean,
): Headers {
  const normalized = normalizeElectronHeaders(rawHeaders);
  if (stripTransparentCompression) {
    stripTransparentDecompressionHeaders(normalized);
  }
  const out = new Headers();
  for (const [key, value] of Object.entries(normalized)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        try {
          out.append(key, item);
        } catch {
          // Skip malformed or non-Latin1 response headers from proxies/mirrors.
        }
      }
    } else {
      try {
        out.set(key, value);
      } catch {
        // Skip malformed or non-Latin1 response headers from proxies/mirrors.
      }
    }
  }
  return out;
}
function createAbortError(signal: AbortSignal | null | undefined): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  return new DOMException('The operation was aborted', 'AbortError');
}
function createIdleTimeoutError(): Error {
  return Object.assign(new Error('system-fetch-idle-timeout'), { code: 'ETIMEDOUT' });
}
function toRequestHeaderRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}
async function resolveBodyBuffer(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return Buffer.from(await new Response(body).arrayBuffer());
}
type SingleHopOutcome =
  | { kind: 'redirect'; statusCode: number; redirectUrl: string; response: Response }
  | { kind: 'response'; response: Response };
/** Adapts Electron `net.request({ redirect: 'manual' })` into a Fetch-compatible primitive. */
export function createElectronNetRequestFetch(
  electronNet: Pick<ElectronNetLike, 'request'>,
  options: ElectronNetRequestFetchOptions = {},
): typeof fetch {
  if (typeof electronNet.request !== 'function') {
    throw new Error('electron.net.request is unavailable');
  }
  const createRequest = electronNet.request.bind(electronNet);
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_SYSTEM_FETCH_IDLE_TIMEOUT_MS;
  const performSingleHop = (
    urlStr: string,
    method: string,
    headers: Headers,
    bodyBuf: Buffer | undefined,
    signal: AbortSignal | null | undefined,
  ): Promise<SingleHopOutcome> =>
    new Promise<SingleHopOutcome>((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError(signal));
        return;
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(urlStr);
      } catch (err) {
        reject(new TypeError(`Invalid URL: ${urlStr}`, { cause: err }));
        return;
      }
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        reject(new TypeError(`Unsupported URL protocol: ${parsedUrl.protocol}`));
        return;
      }
      const headerRecord = toRequestHeaderRecord(headers);
      let electronReq: ElectronNetClientRequestLike;
      try {
        electronReq = createRequest({
          method,
          url: parsedUrl.href,
          redirect: 'manual',
          bypassCustomProtocolHandlers: true,
          ...(Object.keys(headerRecord).length > 0 ? { headers: headerRecord } : {}),
        });
        attachAppProxyLoginHandler(electronReq);
      } catch (err) {
        reject(err);
        return;
      }
      let settled = false;
      let responseArrived = false;
      let redirectHandled = false;
      let responseEnded = false;
      let electronAborted = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let failActiveStream: ((err: unknown) => void) | undefined;
      const clearIdleTimer = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };
      const resetIdleTimer = (onTimeout: () => void) => {
        clearIdleTimer();
        if (idleTimeoutMs > 0) {
          idleTimer = setTimeout(onTimeout, idleTimeoutMs);
        }
      };

      const abortElectron = () => {
        if (electronAborted) return;
        electronAborted = true;
        try {
          electronReq.abort();
        } catch {
          // Ignore late abort calls after native teardown
        }
      };

      const rejectBeforeResponse = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearIdleTimer();
        signal?.removeEventListener('abort', onSignalAbort);
        abortElectron();
        reject(err);
      };

      const onSignalAbort = () => {
        const abortErr = createAbortError(signal);
        if (!settled) {
          rejectBeforeResponse(abortErr);
        } else if (failActiveStream) {
          failActiveStream(abortErr);
        } else {
          clearIdleTimer();
          abortElectron();
        }
      };

      signal?.addEventListener('abort', onSignalAbort, { once: true });

      electronReq.on(
        'redirect',
        (
          statusCode: number,
          _redirectMethod: string,
          redirectUrl: string,
          rawHeaders?: Record<string, string | string[]>,
        ) => {
          if (settled || responseArrived || redirectHandled) return;
          let resHeaders: Headers;
          let resolvedLocation: string;
          let response: Response;
          try {
            resHeaders = buildWebHeaders(rawHeaders, false);
            if (redirectUrl) {
              resHeaders.set('location', redirectUrl);
            }
            resolvedLocation = redirectUrl || resHeaders.get('location') || '';
            response = new Response(null, { status: statusCode, headers: resHeaders });
          } catch (err) {
            rejectBeforeResponse(err);
            return;
          }
          redirectHandled = true;
          responseArrived = true;
          settled = true;
          clearIdleTimer();
          signal?.removeEventListener('abort', onSignalAbort);
          abortElectron();
          resolve({ kind: 'redirect', statusCode, redirectUrl: resolvedLocation, response });
        },
      );

      electronReq.on('response', (electronRes: ElectronNetIncomingMessageLike) => {
        if (settled || responseArrived) {
          electronRes.on('error', () => {});
          abortElectron();
          return;
        }
        const statusCode = electronRes.statusCode;
        const statusText = electronRes.statusMessage ?? '';
        const noBody = method === 'HEAD' || NULL_BODY_STATUSES.has(statusCode);
        let resHeaders: Headers;
        let nullBodyResponse: Response | undefined;
        try {
          resHeaders = buildWebHeaders(electronRes.headers, !noBody);
          if (noBody) {
            nullBodyResponse = new Response(null, {
              status: statusCode,
              statusText,
              headers: resHeaders,
            });
          }
        } catch (err) {
          electronRes.on('error', () => {});
          rejectBeforeResponse(err);
          return;
        }
        responseArrived = true;
        settled = true;

        if (nullBodyResponse) {
          electronRes.on('error', () => {});
          clearIdleTimer();
          signal?.removeEventListener('abort', onSignalAbort);
          abortElectron();
          resolve({
            kind: 'response',
            response: nullBodyResponse,
          });
          return;
        }

        let paused = false;
        let streamClosed = false;

        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            const finishWithError = (err: unknown) => {
              if (streamClosed) return;
              streamClosed = true;
              clearIdleTimer();
              signal?.removeEventListener('abort', onSignalAbort);
              abortElectron();
              try {
                controller.error(err);
              } catch {
                // Stream already closed or errored
              }
            };

            const armBodyIdleTimer = () => {
              resetIdleTimer(() => finishWithError(createIdleTimeoutError()));
            };

            failActiveStream = finishWithError;
            armBodyIdleTimer();

            // Per Electron IncomingMessage contract, end/aborted/error/close listeners
            // MUST be registered before 'data' so buffered bodies never miss 'end'.
            electronRes.once('end', () => {
              responseEnded = true;
              if (streamClosed) return;
              streamClosed = true;
              clearIdleTimer();
              signal?.removeEventListener('abort', onSignalAbort);
              try {
                controller.close();
              } catch {
                // Stream already closed or errored
              }
            });

            electronRes.once('aborted', () => {
              if (!responseEnded) {
                finishWithError(new Error('electron-net-response-aborted'));
              }
            });

            electronRes.on('error', (err: Error) => {
              finishWithError(err);
            });

            electronRes.once('close', () => {
              if (!responseEnded && !streamClosed) {
                finishWithError(new Error('electron-net-response-closed-prematurely'));
              }
            });

            electronRes.on('data', (chunk: Buffer) => {
              if (streamClosed) return;
              armBodyIdleTimer();
              try {
                controller.enqueue(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk));
              } catch {
                return;
              }
              if (!paused && controller.desiredSize !== null && controller.desiredSize <= 0) {
                paused = true;
                electronRes.pause?.();
              }
            });

            if (signal?.aborted) {
              finishWithError(createAbortError(signal));
            }
          },
          pull() {
            if (paused && !streamClosed) {
              paused = false;
              electronRes.resume?.();
            }
          },
          cancel() {
            if (streamClosed) return;
            streamClosed = true;
            clearIdleTimer();
            signal?.removeEventListener('abort', onSignalAbort);
            abortElectron();
          },
        });

        resolve({
          kind: 'response',
          response: new Response(bodyStream, {
            status: statusCode,
            statusText,
            headers: resHeaders,
          }),
        });
      });

      electronReq.on('error', (err: Error) => {
        if (redirectHandled) return;
        if (!settled) {
          rejectBeforeResponse(err);
          return;
        }
        failActiveStream?.(err);
      });

      // ClientRequest 'close' fires after end(); actual failures emit 'error'/'abort' or idleTimer.
      electronReq.once('abort', () => {
        if (redirectHandled) return;
        if (!settled && !responseArrived) {
          rejectBeforeResponse(new Error('electron-net-request-aborted'));
          return;
        }
        if (responseArrived && !responseEnded && failActiveStream) {
          failActiveStream(new Error('electron-net-response-aborted'));
        }
      });

      resetIdleTimer(() => rejectBeforeResponse(createIdleTimeoutError()));

      try {
        if (bodyBuf && bodyBuf.byteLength > 0) {
          electronReq.end(bodyBuf);
        } else {
          electronReq.end();
        }
      } catch (err) {
        rejectBeforeResponse(err);
      }
    });

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const reqObj = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    let currentUrl = input instanceof URL ? input.href : reqObj ? reqObj.url : String(input);
    let method = (init?.method ?? reqObj?.method ?? 'GET').toUpperCase();
    const redirectMode: RequestRedirect = init?.redirect ?? reqObj?.redirect ?? 'follow';
    const signal = init?.signal ?? reqObj?.signal;

    const headers = new Headers(reqObj?.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value);
      });
    }

    let bodyBuf = await resolveBodyBuffer(init?.body);
    if (bodyBuf === undefined && reqObj && reqObj.body !== null) {
      bodyBuf = Buffer.from(await reqObj.arrayBuffer());
    }

    if (redirectMode === 'manual') {
      const outcome = await performSingleHop(currentUrl, method, headers, bodyBuf, signal);
      return outcome.response;
    }

    for (let hop = 0; hop <= MAX_FOLLOW_REDIRECTS; hop += 1) {
      const outcome = await performSingleHop(currentUrl, method, headers, bodyBuf, signal);
      if (outcome.kind === 'response' || !REDIRECT_STATUSES.has(outcome.statusCode)) {
        return outcome.response;
      }
      if (redirectMode === 'error') {
        throw new TypeError(
          `Redirect refused (HTTP ${outcome.statusCode}) in redirect: 'error' mode`,
        );
      }
      if (!outcome.redirectUrl) {
        return outcome.response;
      }
      if (hop === MAX_FOLLOW_REDIRECTS) {
        throw new TypeError(
          `Too many redirects (>${MAX_FOLLOW_REDIRECTS}) while fetching ${currentUrl}`,
        );
      }

      const prevParsed = new URL(currentUrl);
      const nextParsed = new URL(outcome.redirectUrl, prevParsed);
      if (nextParsed.protocol !== 'https:' && nextParsed.protocol !== 'http:') {
        throw new TypeError(`Unsupported redirect protocol: ${nextParsed.protocol}`);
      }
      if (nextParsed.origin !== prevParsed.origin) {
        headers.delete('authorization');
        headers.delete('cookie');
      }
      if (
        outcome.statusCode === 303 ||
        ((outcome.statusCode === 301 || outcome.statusCode === 302) &&
          method !== 'GET' &&
          method !== 'HEAD')
      ) {
        method = 'GET';
        bodyBuf = undefined;
        headers.delete('content-length');
        headers.delete('content-type');
      }
      currentUrl = nextParsed.href;
    }

    throw new TypeError(`Too many redirects while fetching ${currentUrl}`);
  }) as typeof fetch;
}

/** Unified system fetch over Electron Chromium net (`net.request` -> `net.fetch` -> `globalThis.fetch`). */
export async function systemFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const electronNet = await loadElectronNet();
  if (electronNet && typeof electronNet.request === 'function') {
    return createElectronNetRequestFetch(electronNet)(input, init);
  }
  if (electronNet && typeof electronNet.fetch === 'function') {
    const normalizedInput = input instanceof URL ? input.href : input;
    return electronNet.fetch(normalizedInput, { ...init, bypassCustomProtocolHandlers: true });
  }
  return globalThis.fetch(input, init);
}

/** Creates a protocol/redirect-guarded fetch backed by `systemFetch` (or explicit `baseFetch`). */
export function createSsrfGuardedSystemFetch(
  ssrfOptions: SsrfPinnedTransportOptions = {},
): typeof fetch {
  return createSsrfGuardedFetch({
    ...ssrfOptions,
    baseFetch: ssrfOptions.baseFetch ?? systemFetch,
  });
}

/** One-shot protocol/redirect-guarded fetch with cross-origin credential stripping. */
export async function systemFetchGuarded(
  input: RequestInfo | URL,
  init?: RequestInit,
  ssrfOptions: SsrfPinnedTransportOptions = {},
): Promise<Response> {
  return createSsrfGuardedSystemFetch(ssrfOptions)(input, init);
}

/** Returns an explicit test `fetch` override when supplied, otherwise {@link systemFetch}. */
export function resolveSystemFetch(override?: typeof fetch): typeof fetch {
  return override ?? systemFetch;
}

/** Adapts Electron's `net.request` (`redirect: 'manual'`) to Node `ClientRequest`/`IncomingMessage` for `ArtifactStore`. */
export function createElectronNetHttpsRequest(
  electronNet: Pick<ElectronNetLike, 'request'>,
): HttpsRequestTransport {
  if (typeof electronNet.request !== 'function') {
    throw new Error('electron.net.request is unavailable');
  }
  const createRequest = electronNet.request.bind(electronNet);

  return (url, listener) => {
    const carrier = new EventEmitter() as EventEmitter & {
      destroyed: boolean;
      readonly closed: boolean;
      destroy(error?: Error): ClientRequest;
    };
    carrier.destroyed = false;

    let electronAborted = false;
    let carrierClosed = false;
    let responseArrived = false;
    let redirectHandled = false;
    let errorEmitted = false;
    let responseEnded = false;
    let passFailed = false;
    let returned = false;
    let activeStream: PassThrough | undefined;

    Object.defineProperty(carrier, 'closed', {
      get: () => carrierClosed,
      enumerable: true,
    });

    const runAsyncSafe = (fn: () => void) => {
      if (returned) {
        fn();
      } else {
        queueMicrotask(fn);
      }
    };

    const emitCarrierClose = () => {
      if (carrierClosed) return;
      carrierClosed = true;
      carrier.emit('close');
    };

    const emitCarrierErrorOnce = (err: Error) => {
      if (errorEmitted) return;
      errorEmitted = true;
      if (carrier.listenerCount('error') > 0) {
        carrier.emit('error', err);
      }
    };

    const failPass = (err: Error) => {
      if (passFailed || carrier.destroyed || responseEnded) return;
      const pass = activeStream;
      if (!pass || pass.destroyed) return;
      passFailed = true;
      queueMicrotask(() => {
        if (!carrier.destroyed && !responseEnded && !pass.destroyed) {
          pass.destroy(pass.listenerCount('error') > 0 ? err : undefined);
        }
      });
    };

    const electronReq = createRequest({
      method: 'GET',
      url: url.href,
      redirect: 'manual',
      bypassCustomProtocolHandlers: true,
      headers: { 'accept-encoding': 'identity' },
    });
    attachAppProxyLoginHandler(electronReq);

    const abortElectron = () => {
      if (electronAborted) return;
      electronAborted = true;
      try {
        electronReq.abort();
      } catch {
        // Ignore late abort calls after native teardown
      }
    };

    carrier.destroy = (error?: Error) => {
      if (carrier.destroyed) return carrier as unknown as ClientRequest;
      carrier.destroyed = true;
      if (activeStream && !activeStream.destroyed) {
        activeStream.destroy(error && activeStream.listenerCount('error') > 0 ? error : undefined);
      }
      abortElectron();
      if (error && !redirectHandled && !responseArrived && !errorEmitted) {
        errorEmitted = true;
        queueMicrotask(() => {
          if (carrier.listenerCount('error') > 0) {
            carrier.emit('error', error);
          }
          emitCarrierClose();
        });
      } else {
        queueMicrotask(() => emitCarrierClose());
      }
      return carrier as unknown as ClientRequest;
    };

    electronReq.on(
      'redirect',
      (
        statusCode: number,
        _method: string,
        redirectUrl: string,
        rawHeaders?: Record<string, string | string[]>,
      ) => {
        if (carrier.destroyed || responseArrived || redirectHandled) return;
        redirectHandled = true;
        responseArrived = true;

        const headers = normalizeElectronHeaders(rawHeaders);
        if (redirectUrl) {
          headers.location = redirectUrl;
        }
        const redirectStream = new PassThrough();
        activeStream = redirectStream;
        Object.assign(redirectStream, { statusCode, headers });
        listener(redirectStream as unknown as IncomingMessage);
        redirectStream.end();
        redirectStream.destroy();
        abortElectron();
        queueMicrotask(() => emitCarrierClose());
      },
    );

    electronReq.on('response', (electronRes: ElectronNetIncomingMessageLike) => {
      if (carrier.destroyed || responseArrived) {
        electronRes.on('error', () => {});
        abortElectron();
        return;
      }
      responseArrived = true;

      const headers = normalizeElectronHeaders(electronRes.headers);
      stripTransparentDecompressionHeaders(headers);

      const pass = new PassThrough();
      activeStream = pass;
      Object.assign(pass, {
        statusCode: electronRes.statusCode,
        headers,
      });

      // Per Electron IncomingMessage contract, register end/aborted/error/close
      // and hand the stream to the consumer BEFORE attaching 'data' so buffered
      // small files never miss 'end' or 'close'.
      electronRes.once('end', () => {
        if (passFailed) return;
        responseEnded = true;
        if (!pass.destroyed) pass.end();
      });

      electronRes.once('aborted', () => {
        failPass(new Error('electron-net-response-aborted'));
      });

      electronRes.on('error', (err: Error) => {
        failPass(err);
      });

      electronRes.once('close', () => {
        failPass(new Error('electron-net-response-closed-prematurely'));
        runAsyncSafe(() => emitCarrierClose());
      });

      pass.once('close', () => {
        if (!responseEnded) {
          abortElectron();
        }
        runAsyncSafe(() => emitCarrierClose());
      });

      listener(pass as unknown as IncomingMessage);

      let paused = false;
      electronRes.on('data', (chunk: Buffer) => {
        if (passFailed || pass.destroyed) return;
        if (!pass.write(chunk) && !paused) {
          paused = true;
          electronRes.pause?.();
          pass.once('drain', () => {
            paused = false;
            if (!passFailed && !pass.destroyed) electronRes.resume?.();
          });
        }
      });
    });

    electronReq.on('error', (err: Error) => {
      if (redirectHandled || carrier.destroyed) {
        runAsyncSafe(() => emitCarrierClose());
        return;
      }
      if (responseArrived && activeStream) {
        failPass(err);
        runAsyncSafe(() => emitCarrierClose());
        return;
      }
      runAsyncSafe(() => {
        emitCarrierErrorOnce(err);
        emitCarrierClose();
      });
    });

    // ClientRequest 'close' fires after end(); real failures emit 'error'/'abort'.
    electronReq.once('abort', () => {
      if (redirectHandled || carrier.destroyed) {
        runAsyncSafe(() => emitCarrierClose());
        return;
      }
      if (!responseArrived) {
        runAsyncSafe(() => {
          emitCarrierErrorOnce(new Error('electron-net-request-aborted'));
          emitCarrierClose();
        });
        return;
      }
      failPass(new Error('electron-net-response-aborted'));
      runAsyncSafe(() => emitCarrierClose());
    });
    electronReq.end();
    returned = true;
    return carrier as unknown as ClientRequest;
  };
}

/** Resolves the production HTTPS transport for `ArtifactStore` (override -> Electron net -> pinned Node HTTPS). */
export async function resolveSystemHttpsRequest(
  override?: HttpsRequestTransport,
): Promise<HttpsRequestTransport> {
  if (override) return override;
  const electronNet = await loadElectronNet();
  if (electronNet && typeof electronNet.request === 'function')
    return createElectronNetHttpsRequest(electronNet);
  return createPinnedHttpsRequestTransport();
}

const IMAGE_DOWNLOAD_ACTIVE_PROXY_RE = /\b(?:PROXY|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+\S+/i;

export interface GuardedImageDownloadFetchDeps {
  proxyResolver?: (url: string, signal?: AbortSignal) => Promise<string | null>;
  directFetch?: typeof fetch;
  proxyFetch?: typeof fetch;
  resolveHost?: (hostname: string) => Promise<string[]>;
  maxRedirects?: number;
}

const defaultImageProxyResolver = async (
  url: string,
  signal?: AbortSignal,
): Promise<string | null> =>
  (await import('../tools/verifiedArtifactDownloader')).detectActiveSystemProxyRoute(url, signal);
/** SSRF-hardened image download transport: per-hop DNS validation, IP pinning on direct routes, and proxy fallback via `systemFetch`. */
export function createSsrfGuardedImageDownloadFetch(
  deps: GuardedImageDownloadFetchDeps = {},
): typeof fetch {
  const proxyResolver = deps.proxyResolver ?? defaultImageProxyResolver;
  const directFetch = deps.directFetch ?? globalThis.fetch;
  const proxyFetch = deps.proxyFetch ?? systemFetch;
  return createSsrfGuardedSystemFetch({
    allowRedirects: true,
    maxRedirects: deps.maxRedirects ?? 5,
    resolveHost: deps.resolveHost,
    baseFetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href =
        input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
      const route = await proxyResolver(href, init?.signal ?? undefined);
      if (route && IMAGE_DOWNLOAD_ACTIVE_PROXY_RE.test(route)) {
        const { dispatcher: _d, ...proxyInit } = (init ?? {}) as RequestInit & {
          dispatcher?: unknown;
        };
        return proxyFetch(href, proxyInit);
      }
      return directFetch(href, init);
    }) as typeof fetch,
  });
}
