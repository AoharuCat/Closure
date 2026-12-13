import type { BrowserContext } from 'playwright-core';
import { assertPublicHttpUrl } from '../netGuard';
import { netFetch, readBodyWithCap, ResearchNetworkError } from '../netFetch';
import { createCdpBrowserNetwork, type BrowserPageNetwork } from './cdpNetwork';

export interface ResearchBrowserRoute {
  request(): {
    url(): string;
    method(): string;
    allHeaders(): Promise<Record<string, string>>;
    postDataBuffer(): Buffer | null;
  };
  fulfill(response: {
    status: number;
    headers: Record<string, string>;
    body: Buffer;
  }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

export interface BrowserNetworkIssue {
  url: string;
  reason: string;
}
export interface BrowserNetworkOptions {
  signal: AbortSignal;
  /** Host configured origins only. Never accept this from model tool arguments. */
  allowlist?: readonly string[];
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  issues: BrowserNetworkIssue[];
  /** Trusted host effect gate; default permits GET/HEAD only. No page assertion is authority. */
  authorizeRequest?: (request: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: Buffer | null;
  }) => Promise<boolean>;
  guard?: typeof assertPublicHttpUrl;
}
const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** All HTTP bytes use the existing research session. NEVER route.continue/fetch.
 * Chromium redirect interception uses public CDP because PW skips redirected routes. */
export async function installBrowserNetwork(
  context: BrowserContext,
  options: BrowserNetworkOptions,
): Promise<BrowserPageNetwork> {
  await context.routeWebSocket('**/*', (socket) => {
    record(options, socket.url(), 'WebSocket is not qualified for the research network bridge');
    socket.close({ code: 1008, reason: 'research WebSocket unavailable' });
  });
  return createCdpBrowserNetwork(context, options);
}

export async function fulfillResearchRoute(
  route: ResearchBrowserRoute,
  options: BrowserNetworkOptions,
): Promise<void> {
  const request = route.request();
  const url = request.url();
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal.reason);
  if (options.signal.aborted) abort();
  options.signal.addEventListener('abort', abort, { once: true });
  const deadline = setTimeout(
    () => controller.abort(new Error('browser-resource-deadline')),
    options.requestTimeoutMs ?? 20000,
  );
  let response: Response | undefined;
  try {
    await raceAbort(controller.signal, async () => {
      if (!/^https?:\/\//i.test(url))
        throw new Error('Only public HTTP(S) resources are qualified');
      const headers = await request.allHeaders();
      const method = request.method().toUpperCase();
      const body = request.postDataBuffer();
      if (
        method !== 'GET' &&
        method !== 'HEAD' &&
        !(await options.authorizeRequest?.({ url, method, headers, body }))
      ) {
        throw new Error(`External ${method} requires a trusted host authorization`);
      }
      const outgoing = new Headers(headers);
      for (const name of HOP_HEADERS) outgoing.delete(name);
      outgoing.delete('host');
      outgoing.delete('content-length');
      // Session cookie jar is always omitted. Only THIS browser's request Cookie is forwarded.
      response = await netFetch(
        url,
        {
          method,
          headers: outgoing,
          credentials: 'omit',
          ...(body ? { body: new Uint8Array(body) } : {}),
        },
        {
          guard: async (guarded) => {
            await (options.guard ?? assertPublicHttpUrl)(
              guarded,
              options.allowlist ?? [],
              undefined,
              controller.signal,
            );
          },
          singleHop: true,
          strictRedirect: true,
          timeoutMs: 0,
          signal: controller.signal,
        },
      );
      if (/attachment/i.test(response.headers.get('content-disposition') ?? ''))
        throw new Error('Browser downloads are disabled');
      const bytes = await readBrowserBody(
        response,
        options.maxResponseBytes ?? 8 * 1024 * 1024,
        controller.signal,
        url,
      );
      const incoming: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        if (
          !HOP_HEADERS.has(name) &&
          name !== 'content-encoding' &&
          name !== 'content-length' &&
          name !== 'set-cookie'
        )
          incoming[name] = value;
      });
      // Chromium fetch decoded the body; do not label the decoded bytes as gzip/br.
      // PW splits newline-delimited Set-Cookie into independent CDP response headers.
      const cookies = response.headers.getSetCookie();
      if (cookies.length) incoming['set-cookie'] = cookies.join('\n');
      if (controller.signal.aborted) throw controller.signal.reason;
      await route.fulfill({ status: response.status, headers: incoming, body: bytes });
    });
  } catch (error) {
    record(options, url, error instanceof Error ? error.message : String(error));
    // A cancelled route/page can already be gone; this is cleanup, never a network fallback.
    await route.abort('blockedbyclient').catch(() => undefined);
    if (response && !response.body?.locked) void response.body?.cancel().catch(() => undefined);
  } finally {
    controller.abort();
    clearTimeout(deadline);
    options.signal.removeEventListener('abort', abort);
  }
}

export async function readBrowserBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  url: string,
): Promise<Buffer> {
  if (signal.aborted) throw signal.reason;
  if (!response.body) return readBodyWithCap(response, maxBytes, url);
  const reader = response.body.getReader();
  let sink: ReadableStreamDefaultController<Uint8Array>;
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
    sink.error(new ResearchNetworkError('abort', 'Browser resource body cancelled'));
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      sink = controller;
    },
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (signal.aborted) return;
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      } catch (error) {
        if (!signal.aborted) controller.error(error);
      }
    },
    cancel() {
      void reader.cancel().catch(() => undefined);
    },
  });
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    return await readBodyWithCap(new Response(body, { headers: response.headers }), maxBytes, url);
  } finally {
    signal.removeEventListener('abort', cancel);
    void reader.cancel().catch(() => undefined);
  }
}

export async function raceAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let rejectAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(signal.reason ?? new Error('Browser operation cancelled'));
  });
  signal.addEventListener('abort', rejectAbort, { once: true });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener('abort', rejectAbort);
  }
}

function record(options: BrowserNetworkOptions, url: string, reason: string): void {
  if (options.issues.length < 64) options.issues.push({ url, reason });
}
