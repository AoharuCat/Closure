import { getLogger } from '@closure/shell-core/logger';

export const DEFAULT_ACP_COLD_MCP_TOOLS_LIST_WAIT_MS = 8_000;
const MAX_TOOLS_LIST_INSPECT_BYTES = 4_096;
const POST_TIMEOUT_PROBE_GRACE_MS = 250;

export interface AcpMcpToolsListReadiness {
  readonly toolsListServedCount: number;
  waitForToolsList(timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
}

export interface AcpMcpToolsListTracker extends AcpMcpToolsListReadiness {
  markToolsListServed(): void;
  close(): void;
}

export function isJsonRpcToolsListPayload(payload: unknown): boolean {
  if (Array.isArray(payload)) return payload.some(isJsonRpcToolsListPayload);
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { method?: unknown }).method === 'tools/list'
  );
}

export function createAcpMcpToolsListTracker(): AcpMcpToolsListTracker {
  let servedCount = 0;
  let closed = false;
  const waiters = new Set<() => void>();

  const flushWaiters = (): void => {
    for (const wake of [...waiters]) {
      waiters.delete(wake);
      wake();
    }
  };

  return {
    get toolsListServedCount(): number {
      return servedCount;
    },
    markToolsListServed(): void {
      servedCount += 1;
      flushWaiters();
    },
    waitForToolsList(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
      if (servedCount > 0) return Promise.resolve(true);
      if (closed) return Promise.resolve(false);
      if (signal?.aborted) {
        return Promise.reject(
          signal.reason ?? new DOMException('ACP MCP tools/list wait aborted', 'AbortError'),
        );
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(false);

      return new Promise<boolean>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          waiters.delete(onWake);
          signal?.removeEventListener('abort', onAbort);
        };

        const finishResolve = (ready: boolean) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(ready);
        };

        const onWake = () => finishResolve(servedCount > 0);
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(
            signal?.reason ?? new DOMException('ACP MCP tools/list wait aborted', 'AbortError'),
          );
        };

        waiters.add(onWake);
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => finishResolve(servedCount > 0), Math.ceil(timeoutMs));
        timer.unref?.();
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      flushWaiters();
    },
  };
}

export interface FetchLikeAcpMcpHandler<TOptions = unknown> {
  fetch(request: Request, options?: TOptions): Promise<Response>;
}

interface BoundedBodyReadHandle {
  readonly promise: Promise<string | null>;
  cancel(): void;
}

function startBoundedBodyTextRead(cloned: Request, maxBytes: number): BoundedBodyReadHandle {
  const body = cloned.body;
  if (!body) {
    return { promise: Promise.resolve(''), cancel: () => {} };
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cancelled = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    const activeReader = reader;
    // Do not await tee branch cancel(): WHATWG ReadableStream.tee() defers
    // resolving branch2.cancel() until branch1 also cancels/closes, while
    // synchronously setting canceled2=true to stop buffering and unblock read().
    if (activeReader) {
      void activeReader.cancel().catch(() => {});
      return;
    }
    void body.cancel().catch(() => {});
  };

  const promise = (async (): Promise<string | null> => {
    try {
      reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      while (!cancelled) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          cancelled = true;
          void reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
      if (cancelled) return null;
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder('utf-8').decode(merged);
    } catch {
      return null;
    } finally {
      if (reader) {
        try {
          reader.releaseLock();
        } catch {
          // Lock may already be released.
        }
      }
    }
  })();

  return { promise, cancel };
}

/**
 * Wraps the Web Fetch MCP handler to record successful JSON-RPC `tools/list` responses
 * without consuming the primary request stream or buffering oversized/chunked `tools/call` bodies.
 */
export function wrapAcpMcpHandlerForToolsListTracking<TOptions>(
  handler: FetchLikeAcpMcpHandler<TOptions>,
  tracker: AcpMcpToolsListTracker,
): FetchLikeAcpMcpHandler<TOptions> {
  return {
    async fetch(request: Request, options?: TOptions): Promise<Response> {
      const contentLength = Number(request.headers.get('content-length') ?? 'NaN');
      const shouldInspect =
        request.method === 'POST' &&
        !(Number.isFinite(contentLength) && contentLength > MAX_TOOLS_LIST_INSPECT_BYTES);
      let boundedRead: BoundedBodyReadHandle | undefined;
      if (shouldInspect) {
        try {
          boundedRead = startBoundedBodyTextRead(request.clone(), MAX_TOOLS_LIST_INSPECT_BYTES);
        } catch {
          boundedRead = undefined;
        }
      }
      let response: Response;
      try {
        response = await handler.fetch(request, options);
      } catch (err) {
        boundedRead?.cancel();
        throw err;
      }
      if (boundedRead !== undefined) {
        if (!response.ok) {
          boundedRead.cancel();
          return response;
        }
        const bodyText = await boundedRead.promise;
        if (
          bodyText !== null &&
          bodyText.length > 0 &&
          bodyText.length <= MAX_TOOLS_LIST_INSPECT_BYTES &&
          bodyText.includes('tools/list')
        ) {
          try {
            if (isJsonRpcToolsListPayload(JSON.parse(bodyText))) {
              tracker.markToolsListServed();
            }
          } catch {
            // Malformed JSON payloads are already handled by the MCP SDK handler.
          }
        }
      }
      return response;
    },
  };
}

export interface AwaitAcpColdMcpToolsListReadyOptions {
  readonly mcpReadiness?: AcpMcpToolsListReadiness;
  readonly isReusedSession: boolean;
  readonly hasAttachedMcpServers: boolean;
  readonly timeoutMs?: number;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => Promise<void>;
  readonly sessionId: string;
  readonly modelId: string;
  readonly expectedMcpServerName?: string | null;
  readonly onTimeoutProbe?: (signal: AbortSignal) => Promise<void>;
}

export async function awaitAcpColdMcpToolsListReady(
  options: AwaitAcpColdMcpToolsListReadyOptions,
): Promise<boolean> {
  const { mcpReadiness, isReusedSession, hasAttachedMcpServers, signal } = options;
  if (isReusedSession || !hasAttachedMcpServers || !mcpReadiness) return true;
  if (mcpReadiness.toolsListServedCount > 0) return true;

  const logger = getLogger();
  const timeoutMs = options.timeoutMs ?? DEFAULT_ACP_COLD_MCP_TOOLS_LIST_WAIT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;
  const startedAt = Date.now();
  const ready = await mcpReadiness.waitForToolsList(timeoutMs, signal);
  await options.assertCurrent();
  const waitedMs = Date.now() - startedAt;

  if (ready) {
    logger.debug(
      {
        sessionId: options.sessionId,
        modelId: options.modelId,
        expectedMcpServerName: options.expectedMcpServerName ?? undefined,
        waitedMs,
        toolsListServedCount: mcpReadiness.toolsListServedCount,
      },
      'acp: cold MCP tools/list observed before first prompt',
    );
    return true;
  }

  logger.warn(
    {
      sessionId: options.sessionId,
      modelId: options.modelId,
      expectedMcpServerName: options.expectedMcpServerName ?? undefined,
      waitedMs,
      timeoutMs,
      toolsListServedCount: mcpReadiness.toolsListServedCount,
    },
    'acp: cold MCP tools/list not observed before prompt timeout; continuing with bounded fallback',
  );

  if (options.onTimeoutProbe && !signal.aborted) {
    try {
      await options.onTimeoutProbe(signal);
      if (mcpReadiness.toolsListServedCount === 0 && !signal.aborted) {
        await mcpReadiness.waitForToolsList(POST_TIMEOUT_PROBE_GRACE_MS, signal);
      }
    } catch (err) {
      if (signal.aborted) throw err;
      logger.warn(
        {
          sessionId: options.sessionId,
          modelId: options.modelId,
          err: err instanceof Error ? err.message : String(err),
        },
        'acp: cold MCP tools/list timeout fallback probe failed (non-fatal)',
      );
    }
    await options.assertCurrent();
  }

  return mcpReadiness.toolsListServedCount > 0;
}

export function awaitAcpColdMcpToolsListForTurn(
  options: {
    readonly mcpReadiness?: AcpMcpToolsListReadiness;
    readonly reusedSession?: unknown;
    readonly coldMcpToolsListWaitMs?: number;
    readonly expectedMcpServerName?: string | null;
    readonly onColdMcpToolsListTimeout?: (signal: AbortSignal) => Promise<void>;
  },
  input: { readonly sessionId: string; readonly modelId: string },
  hasAttachedMcpServers: boolean,
  signal: AbortSignal,
  assertCurrent: () => Promise<void>,
): Promise<boolean> {
  return awaitAcpColdMcpToolsListReady({
    mcpReadiness: options.mcpReadiness,
    isReusedSession: Boolean(options.reusedSession),
    hasAttachedMcpServers,
    timeoutMs: options.coldMcpToolsListWaitMs,
    signal,
    assertCurrent,
    sessionId: input.sessionId,
    modelId: input.modelId,
    expectedMcpServerName: options.expectedMcpServerName,
    onTimeoutProbe: options.onColdMcpToolsListTimeout,
  });
}
