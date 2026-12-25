// ── MR-2 M2_BINDING：scoped MCP fetch 工厂（origin/redirect/body/timeout 边界，产品装配）──
//
// 来源：M2_MECHANICAL 已接受候选模块 mcp-network.ts（243/0 机械验证基础），按
// production-adoption-map 落点改名 scopedFetch.ts。本工厂返回独立函数注入
// SDK StreamableHTTPClientTransport 的 fetch 选项与 OAuth 流复用；不改
// globalThis.fetch / 默认 Electron session（research-network 分区纪律）。
//
// 契约（design.md「OAuth、网络与连接寿命」+ E13）：
// - 每个 endpoint/OAuth discovery/token/redirect 独立按授权 scope 守卫：
//   origin 必须在 allowedOrigins 白名单内（明确配置的本机/内网服务由宿主显式
//   加入；未知私网 redirect 不在名单 → 拒绝）。
// - 手动 redirect 循环（≤ maxRedirectHops）：逐跳重验 origin；跨 origin 跳
//   剥离 Authorization 与凭据（凭据不跨 origin）；303/301/302 方法改写 GET。
// - body 上限：Content-Length 预检 + 流式计数（超限 error 流；不整缓冲放大内存）。
// - 每请求超时：独立 AbortController；不吞调用方 signal（两者都触发即中止）。
// - 错误全 typed（reason 区分），供审计/负控断言；不把安全拒绝伪装成网络故障。
import { systemFetch, type SsrfPinnedTransportOptions } from '@closure/shell-core/net/systemFetch';

export interface McpNetworkPolicy {
  /** 显式授权的 origin 列表（`https://host[:port]` 精确匹配；loopback 夹具显式列入）。 */
  allowedOrigins: readonly string[];
  maxRedirectHops: number;
  maxBodyBytes: number;
  requestTimeoutMs: number;
  /** Legacy optional field kept for call-site compatibility (DNS pinning removed). */
  resolveHost?: SsrfPinnedTransportOptions['resolveHost'];
  /** Legacy optional field kept for call-site compatibility. */
  hasActiveSystemProxy?: (targetUrl: string) => Promise<boolean>;
}

export const DEFAULT_MCP_NETWORK_POLICY: McpNetworkPolicy = {
  allowedOrigins: [],
  maxRedirectHops: 5,
  maxBodyBytes: 8 * 1024 * 1024,
  requestTimeoutMs: 30_000,
};

export class McpNetworkError extends Error {
  readonly reason:
    | 'origin-blocked'
    | 'redirect-blocked'
    | 'body-too-large'
    | 'timeout'
    | 'fetch-failed';
  readonly origin?: string;
  constructor(
    reason: McpNetworkError['reason'],
    message: string,
    options?: { origin?: string; cause?: unknown },
  ) {
    super(message, options);
    this.name = 'McpNetworkError';
    this.reason = reason;
    if (options?.origin !== undefined) this.origin = options.origin;
  }
}

type FetchInit = RequestInit;

/** 造一个 scoped fetch（默认收口至 `systemFetch`；按 `allowedOrigins` 守卫、跨源剥凭据、body/timeout 上限；注入 transport 的 fetch 选项，也供 OAuth 流复用）。 */
export function createScopedMcpFetch(
  policy: McpNetworkPolicy,
  baseFetch: typeof globalThis.fetch = systemFetch,
): (input: string | URL | Request, init?: FetchInit) => Promise<Response> {
  return async function scopedFetch(
    input: string | URL | Request,
    init?: FetchInit,
  ): Promise<Response> {
    let currentMethod = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    let currentUrl = input instanceof Request ? new URL(input.url) : new URL(String(input));
    let currentHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    let currentBody: BodyInit | null | undefined = init?.body;
    // When caller passes a `Request` without overriding `init.body`, retain its body and buffer
    // it lazily on first hop so multi-hop 307/308 redirects can safely replay the payload.
    let pendingRequestBody: Request | null =
      input instanceof Request &&
      init?.body === undefined &&
      input.body !== null &&
      currentMethod !== 'GET' &&
      currentMethod !== 'HEAD'
        ? input
        : null;
    const redirectCount = { hops: 0 };

    for (;;) {
      // ── origin 守卫（每跳重验，含首跳）。 ──
      const origin = currentUrl.origin;
      if (!policy.allowedOrigins.includes(origin)) {
        const firstHop = redirectCount.hops === 0;
        throw new McpNetworkError(
          firstHop ? 'origin-blocked' : 'redirect-blocked',
          firstHop
            ? `目标 origin 未获授权：${origin}（allowedOrigins=${policy.allowedOrigins.join(', ') || '<empty>'}）`
            : `redirect 第 ${redirectCount.hops} 跳到未授权 origin：${origin}`,
          { origin },
        );
      }

      // ── 每请求超时（叠加调用方 signal）。 ──
      const timeoutController = new AbortController();
      const timer = setTimeout(() => timeoutController.abort(), policy.requestTimeoutMs);
      const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const forward = () => timeoutController.abort();
      if (callerSignal?.aborted) {
        timeoutController.abort();
      } else {
        callerSignal?.addEventListener('abort', forward, { once: true });
      }

      let response: Response;
      try {
        if (pendingRequestBody !== null) {
          currentBody = await pendingRequestBody.arrayBuffer();
          pendingRequestBody = null;
        }
        const hopBody = currentBody instanceof ArrayBuffer ? currentBody.slice(0) : currentBody;
        const hopInit: FetchInit = {
          ...init,
          method: currentMethod,
          headers: currentHeaders,
          body: hopBody,
          redirect: 'manual', // 手动循环：逐跳守卫
          signal: timeoutController.signal,
          credentials: 'omit', // 凭据只在显式 Authorization header 里，不走 cookie
        };
        response = await baseFetch(currentUrl, hopInit);
      } catch (error) {
        if (callerSignal?.aborted) throw error; // 调用方主动 abort（非本工厂安全行为）
        if (timeoutController.signal.aborted) {
          throw new McpNetworkError(
            'timeout',
            `请求超时（>${policy.requestTimeoutMs}ms）：${currentUrl.toString()}`,
            { origin, cause: error },
          );
        }
        throw new McpNetworkError('fetch-failed', `请求失败：${currentUrl.toString()}`, {
          origin,
          cause: error,
        });
      } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', forward);
      }

      // ── redirect 处理。 ──
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!location) {
          throw new McpNetworkError(
            'redirect-blocked',
            `redirect（${response.status}）缺少 Location 头：${currentUrl.toString()}`,
            { origin },
          );
        }
        redirectCount.hops += 1;
        if (redirectCount.hops > policy.maxRedirectHops) {
          throw new McpNetworkError(
            'redirect-blocked',
            `redirect 超过上限（${redirectCount.hops} > ${policy.maxRedirectHops}）`,
            { origin },
          );
        }
        const nextUrl = new URL(location, currentUrl); // 相对 Location 解析
        if (nextUrl.origin !== currentUrl.origin) {
          // 跨 origin：剥离凭据（Authorization/cookie/proxy-authorization），不随身携带。
          const stripped = new Headers();
          currentHeaders.forEach((value, name) => {
            const lower = name.toLowerCase();
            if (lower !== 'authorization' && lower !== 'cookie' && lower !== 'proxy-authorization')
              stripped.set(name, value);
          });
          currentHeaders = stripped;
        }
        if (
          (response.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') ||
          ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
        ) {
          // RFC 9110：301/302（原方法 POST）与 303（非 GET/HEAD）规范改写为 GET 并清 body 与实体头。
          currentMethod = 'GET';
          currentBody = undefined;
          pendingRequestBody = null;
          currentHeaders.delete('content-length');
          currentHeaders.delete('content-type');
        }
        currentUrl = nextUrl;
        // 307/308（及非 POST 的 301/302）保方法保 body（已在上面保留）。
        continue;
      }

      // ── 终态响应：body 上限（预检 + 流式计数）。 ──
      const contentLength = Number(response.headers.get('content-length') ?? NaN);
      if (Number.isFinite(contentLength) && contentLength > policy.maxBodyBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new McpNetworkError(
          'body-too-large',
          `响应体超上限（Content-Length=${contentLength} > ${policy.maxBodyBytes}）：${currentUrl.toString()}`,
          { origin },
        );
      }
      return wrapBodyWithCap(response, policy.maxBodyBytes, currentUrl.toString(), origin);
    }
  };
}

/** 把 Response.body 包成按需拉取的背压计数流（超限即 error 并取消上游；流终结/取消/出错时幂等触发 onStreamFinished 释放 pinnedDispatcher）。 */
export function wrapBodyWithCap(
  response: Response,
  maxBytes: number,
  url: string,
  origin: string,
  onStreamFinished?: () => void,
): Response {
  let finished = false;
  const finishOnce = () => {
    if (finished) return;
    finished = true;
    onStreamFinished?.();
  };

  const source = response.body;
  if (source === null) {
    finishOnce();
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  const reader = source.getReader();
  let readerReleased = false;
  const releaseReaderOnce = () => {
    if (readerReleased) return;
    readerReleased = true;
    try {
      reader.releaseLock();
    } catch {
      // Ignore if already released
    }
  };

  let seen = 0;
  let cancelled = false;

  const capped = new ReadableStream<Uint8Array>(
    {
      async pull(controller): Promise<void> {
        if (cancelled) return;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (cancelled) return;
            if (done) {
              releaseReaderOnce();
              finishOnce();
              controller.close();
              return;
            }
            if (value !== undefined) {
              seen += value.byteLength;
              if (seen > maxBytes) {
                const capError = new McpNetworkError(
                  'body-too-large',
                  `流式读取超上限（>${maxBytes} bytes）：${url}`,
                  { origin },
                );
                await reader.cancel(capError).catch(() => undefined);
                releaseReaderOnce();
                finishOnce();
                if (!cancelled) {
                  controller.error(capError);
                }
                return;
              }
              controller.enqueue(value);
              return;
            }
          }
        } catch (error) {
          releaseReaderOnce();
          finishOnce();
          if (!cancelled) {
            controller.error(
              error instanceof Error
                ? error
                : new McpNetworkError('fetch-failed', String(error), { origin }),
            );
          }
        }
      },
      async cancel(reason): Promise<void> {
        cancelled = true;
        try {
          await reader.cancel(reason);
        } catch {
          // Best-effort cancel of underlying locked stream
        } finally {
          releaseReaderOnce();
          finishOnce();
        }
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(capped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
