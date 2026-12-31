import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { openExternalUrlViaPort } from '@closure/shell-core/core/l3RuntimePorts';
import {
  OPENROUTER_OAUTH_AUTH_URL,
  OPENROUTER_OAUTH_KEYS_URL,
  openRouterBrowserFallbackSchema,
  type OpenRouterBrowserFallback,
  type OpenRouterErrorCode,
} from '@closure/shared-contracts';
import { createAuthProxyAwareFetch } from '../authProxyFetch';

export const DEFAULT_OPENROUTER_PKCE_TIMEOUT_MS = 180_000;

export interface PkceChallengePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

/** Generate RFC 7636 32-byte CSPRNG base64url verifier and S256 challenge. */
export function computeS256CodeChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

export function generatePkcePair(): PkceChallengePair {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = computeS256CodeChallenge(codeVerifier);
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

export interface OpenRouterPkceExchangeSuccess {
  ok: true;
  attemptId: string;
  apiKey: string;
  keyLabel?: string;
  creditLimitUsd?: number | null;
  creditRemainingUsd?: number | null;
  isFreeTier?: boolean;
}

export interface OpenRouterPkceExchangeFailure {
  ok: false;
  attemptId?: string;
  cancelled?: boolean;
  errorCode: OpenRouterErrorCode;
  error: string;
}

export type OpenRouterPkceExchangeResult =
  OpenRouterPkceExchangeSuccess | OpenRouterPkceExchangeFailure;

export interface OpenRouterPkceAuthOptions {
  authUrl?: string;
  keysUrl?: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  openExternal?: (url: string) => Promise<void> | void;
}

export interface OpenRouterPkceStartOptions {
  owner?: string;
  attemptId?: string;
  timeoutMs?: number;
  onAttemptReady?: (info: {
    attemptId: string;
    authUrl: string;
    callbackUrl: string;
    port: number;
  }) => void;
  onBrowserFallback?: (fallback: OpenRouterBrowserFallback) => void;
}

interface ActivePkceAttempt {
  attemptId: string;
  owner: string;
  cancel: () => Promise<void>;
  browserFallback?: OpenRouterBrowserFallback;
}

const SUCCESS_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Closure · OpenRouter Connected</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans CJK SC", "Noto Sans SC", "WenQuanYi Micro Hei", "WenQuanYi Zen Hei", sans-serif; background: #0f1115; color: #f3f4f6; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { max-width: 420px; padding: 28px 32px; border-radius: 12px; background: #181b22; border: 1px solid #2a2f3a; text-align: center; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
    h1 { font-size: 18px; margin: 0 0 10px; font-weight: 600; }
    p { font-size: 14px; color: #9ca3af; margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>OpenRouter Authorization Received</h1>
    <p>授权已完成，正在返回 Closure 完成密钥交换。现在可以关闭此浏览器标签页。</p>
  </div>
</body>
</html>`;

const ERROR_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Closure · Authorization Failed</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans CJK SC", "Noto Sans SC", "WenQuanYi Micro Hei", "WenQuanYi Zen Hei", sans-serif; background: #0f1115; color: #f3f4f6; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { max-width: 420px; padding: 28px 32px; border-radius: 12px; background: #181b22; border: 1px solid #3f2328; text-align: center; }
    h1 { font-size: 18px; margin: 0 0 10px; font-weight: 600; color: #fca5a5; }
    p { font-size: 14px; color: #9ca3af; margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Invalid Authorization Callback</h1>
    <p>未收到有效的授权码，请返回 Closure 重新发起授权。</p>
  </div>
</body>
</html>`;

/** Extracts a finite, sanitized machine code for browser-launch failures (never leaks secrets or raw URLs). */
export function classifyOpenRouterExternalOpenReasonCode(err: unknown): string {
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const bracketed = /\[(EXTERNAL_OPEN_[A-Z0-9_]+)\]/.exec(rawMessage);
  if (bracketed?.[1]) return bracketed[1];
  const errnoCode = (err as NodeJS.ErrnoException | undefined)?.code;
  if (process.platform === 'linux') {
    const isHeadless = !process.env.DISPLAY?.trim() && !process.env.WAYLAND_DISPLAY?.trim();
    const isMissingXdgOpen = errnoCode === 'ENOENT' || /\bENOENT\b/i.test(rawMessage);
    if (isHeadless) return 'EXTERNAL_OPEN_LINUX_HEADLESS';
    if (isMissingXdgOpen) return 'EXTERNAL_OPEN_XDG_OPEN_MISSING';
    return 'EXTERNAL_OPEN_LINUX_FAILED';
  }
  return 'EXTERNAL_OPEN_FAILED';
}

function formatOpenRouterOpenExternalError(targetAuthUrl: string, err: unknown): string {
  const errnoCode = (err as NodeJS.ErrnoException | undefined)?.code;
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  if (rawMessage.includes('[EXTERNAL_OPEN_')) {
    return `Failed to open external browser for OpenRouter authorization. ${rawMessage}`;
  }
  if (process.platform === 'linux') {
    const isHeadless = !process.env.DISPLAY?.trim() && !process.env.WAYLAND_DISPLAY?.trim();
    const isMissingXdgOpen = errnoCode === 'ENOENT' || /\bENOENT\b/i.test(rawMessage);
    if (isHeadless) {
      return `Failed to open external browser for OpenRouter authorization. [EXTERNAL_OPEN_LINUX_HEADLESS] No desktop session (DISPLAY / WAYLAND_DISPLAY) detected; please open this URL manually in your browser: ${targetAuthUrl}`;
    }
    if (isMissingXdgOpen) {
      return `Failed to open external browser for OpenRouter authorization. [EXTERNAL_OPEN_XDG_OPEN_MISSING] "xdg-open" (xdg-utils) is not installed; install xdg-utils or open this URL manually in your browser: ${targetAuthUrl}`;
    }
    return `Failed to open external browser for OpenRouter authorization. [EXTERNAL_OPEN_LINUX_FAILED] Please open this URL manually in your browser: ${targetAuthUrl}`;
  }
  return 'Failed to open external browser for OpenRouter authorization.';
}

function isMatchingPkceState(received: string | null, expected: string): boolean {
  if (typeof received !== 'string' || received.length === 0) {
    return false;
  }
  const receivedBuf = Buffer.from(received, 'utf-8');
  const expectedBuf = Buffer.from(expected, 'utf-8');
  if (receivedBuf.byteLength !== expectedBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(receivedBuf, expectedBuf);
}

function writeHtmlResponse(
  res: ServerResponse,
  statusCode: number,
  html: string,
  onFlushed: () => void,
): void {
  res.shouldKeepAlive = false;
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'close',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  });
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    onFlushed();
  };
  res.once('finish', finish);
  res.once('close', finish);
  res.end(html);
}

function parseFiniteOrNull(value: unknown, nonNegative = false): number | null | undefined {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (nonNegative && value < 0) return undefined;
    return value;
  }
  return undefined;
}

function extractExchangePayload(raw: unknown): {
  apiKey: string;
  keyLabel?: string;
  creditLimitUsd?: number | null;
  creditRemainingUsd?: number | null;
  isFreeTier?: boolean;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const root = raw as Record<string, unknown>;
  const nested =
    root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : undefined;
  const keyCandidate =
    typeof root.key === 'string' ? root.key : typeof nested?.key === 'string' ? nested.key : '';
  const apiKey = keyCandidate.trim();
  if (!apiKey) return null;

  const source = nested ?? root;
  const rawLabel =
    typeof source.label === 'string'
      ? source.label.trim()
      : typeof root.label === 'string'
        ? root.label.trim()
        : '';
  const keyLabel =
    rawLabel && !rawLabel.includes(apiKey) && !/sk-or-/i.test(rawLabel) ? rawLabel : undefined;
  const creditLimitUsd = parseFiniteOrNull(
    source.limit ?? source.creditLimitUsd ?? root.limit,
    true,
  );
  const creditRemainingUsd = parseFiniteOrNull(
    source.limit_remaining ?? source.creditRemainingUsd ?? root.limit_remaining,
    false,
  );
  const isFreeTier =
    typeof source.is_free_tier === 'boolean'
      ? source.is_free_tier
      : typeof source.isFreeTier === 'boolean'
        ? source.isFreeTier
        : typeof root.is_free_tier === 'boolean'
          ? root.is_free_tier
          : undefined;

  return {
    apiKey,
    ...(keyLabel ? { keyLabel } : {}),
    ...(creditLimitUsd !== undefined ? { creditLimitUsd } : {}),
    ...(creditRemainingUsd !== undefined ? { creditRemainingUsd } : {}),
    ...(isFreeTier !== undefined ? { isFreeTier } : {}),
  };
}

export class OpenRouterPkceAuth {
  private readonly authUrl: string;
  private readonly keysUrl: string;
  private readonly defaultTimeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly openExternalImpl: (url: string) => Promise<void> | void;
  private activeAttempt: ActivePkceAttempt | null = null;

  constructor(options: OpenRouterPkceAuthOptions = {}) {
    this.authUrl = options.authUrl ?? OPENROUTER_OAUTH_AUTH_URL;
    this.keysUrl = options.keysUrl ?? OPENROUTER_OAUTH_KEYS_URL;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_OPENROUTER_PKCE_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? createAuthProxyAwareFetch();
    this.openExternalImpl =
      options.openExternal ??
      ((url: string) =>
        openExternalUrlViaPort(url).catch((err: unknown) => {
          throw new Error(formatOpenRouterOpenExternalError(url, err));
        }));
  }

  getActiveAttempt(): {
    attemptId: string;
    owner: string;
    browserFallback?: OpenRouterBrowserFallback;
  } | null {
    if (!this.activeAttempt) return null;
    return {
      attemptId: this.activeAttempt.attemptId,
      owner: this.activeAttempt.owner,
      ...(this.activeAttempt.browserFallback
        ? { browserFallback: { ...this.activeAttempt.browserFallback } }
        : {}),
    };
  }

  async cancelSignIn(attemptId?: string): Promise<boolean> {
    const current = this.activeAttempt;
    if (!current) return false;
    if (attemptId !== undefined && current.attemptId !== attemptId) {
      return false;
    }
    await current.cancel();
    return true;
  }

  async cancelOwner(owner: string): Promise<boolean> {
    const current = this.activeAttempt;
    if (!current || current.owner !== owner) return false;
    await current.cancel();
    return true;
  }

  async startSignIn(
    options: OpenRouterPkceStartOptions = {},
  ): Promise<OpenRouterPkceExchangeResult> {
    if (this.activeAttempt) {
      return {
        ok: false,
        errorCode: 'login-busy',
        error: 'OpenRouter OAuth sign-in is already in progress.',
      };
    }

    const attemptId = options.attemptId ?? randomUUID();
    const owner = options.owner ?? 'default';
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const expectedState = randomBytes(16).toString('base64url');

    const sockets = new Set<Socket>();
    const abortController = new AbortController();
    let cancelled = false;
    let timedOut = false;
    let callbackHandled = false;
    let closePromise: Promise<void> | null = null;

    let resolveCallbackWait!: (
      outcome:
        | { kind: 'code'; code: string }
        | { kind: 'cancelled' }
        | { kind: 'timeout' }
        | { kind: 'invalid-callback'; message: string }
        | { kind: 'server-error'; message: string },
    ) => void;

    const callbackWait = new Promise<
      | { kind: 'code'; code: string }
      | { kind: 'cancelled' }
      | { kind: 'timeout' }
      | { kind: 'invalid-callback'; message: string }
      | { kind: 'server-error'; message: string }
    >((resolve) => {
      resolveCallbackWait = resolve;
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const rawUrl = req.url ?? '/';
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
      } catch {
        res.writeHead(400, { Connection: 'close' });
        res.end();
        return;
      }

      if (parsedUrl.pathname === '/favicon.ico') {
        res.writeHead(204, { Connection: 'close' });
        res.end();
        return;
      }

      if (req.method !== 'GET' || parsedUrl.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
        res.end('Not Found');
        return;
      }

      if (callbackHandled) {
        res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
        res.end('Callback already processed');
        return;
      }

      if (!isMatchingPkceState(parsedUrl.searchParams.get('state'), expectedState)) {
        res.shouldKeepAlive = false;
        res.writeHead(400, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'close',
        });
        res.end('Bad Request');
        return;
      }

      callbackHandled = true;

      const code = (parsedUrl.searchParams.get('code') ?? '').trim();
      // eslint-disable-next-line no-control-regex
      const hasControlChars = /[\u0000-\u001F\u007F]/.test(code);
      if (!code || code.length > 2048 || hasControlChars) {
        writeHtmlResponse(res, 400, ERROR_HTML, () => {
          void closeServer().then(() => {
            resolveCallbackWait({
              kind: 'invalid-callback',
              message: 'OpenRouter callback did not provide a valid authorization code.',
            });
          });
        });
        return;
      }

      writeHtmlResponse(res, 200, SUCCESS_HTML, () => {
        void closeServer().then(() => {
          resolveCallbackWait({ kind: 'code', code });
        });
      });
    });

    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
      });
    });

    const closeServer = (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = new Promise<void>((resolve) => {
        const destroyAllSockets = () => {
          if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
          for (const socket of sockets) {
            socket.destroy();
          }
          sockets.clear();
        };

        if (!server.listening) {
          destroyAllSockets();
          resolve();
          return;
        }

        server.close(() => {
          sockets.clear();
          resolve();
        });
        destroyAllSockets();
      });
      return closePromise;
    };

    const cancel = async (): Promise<void> => {
      if (cancelled || timedOut) {
        await closeServer();
        return;
      }
      cancelled = true;
      abortController.abort(new Error('cancelled'));
      await closeServer();
      resolveCallbackWait({ kind: 'cancelled' });
    };

    const activeRecord: ActivePkceAttempt = {
      attemptId,
      owner,
      cancel,
    };
    this.activeAttempt = activeRecord;

    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const port = await new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const address = server.address();
          if (!address || typeof address === 'string' || (address as AddressInfo).port <= 0) {
            reject(new Error('Failed to bind ephemeral loopback port'));
            return;
          }
          resolve((address as AddressInfo).port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(0, '127.0.0.1');
      });

      if (cancelled) {
        await closeServer();
        return {
          ok: false,
          attemptId,
          cancelled: true,
          errorCode: 'cancelled',
          error: 'OpenRouter sign-in was cancelled.',
        };
      }

      server.on('error', () => {
        void closeServer().then(() => {
          resolveCallbackWait({
            kind: 'server-error',
            message: 'Local OpenRouter callback server encountered an error.',
          });
        });
      });

      timer = setTimeout(() => {
        if (cancelled) return;
        timedOut = true;
        abortController.abort(new Error('timeout'));
        void closeServer().then(() => {
          resolveCallbackWait({ kind: 'timeout' });
        });
      }, timeoutMs);
      timer.unref?.();

      const callbackUrl = `http://127.0.0.1:${port}/callback?state=${encodeURIComponent(expectedState)}`;
      const targetAuthUrl = `${this.authUrl}?callback_url=${encodeURIComponent(callbackUrl)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`;

      options.onAttemptReady?.({
        attemptId,
        authUrl: targetAuthUrl,
        callbackUrl,
        port,
      });

      try {
        await this.openExternalImpl(targetAuthUrl);
      } catch (openErr) {
        if (cancelled) {
          await closeServer();
          return {
            ok: false,
            attemptId,
            cancelled: true,
            errorCode: 'cancelled',
            error: 'OpenRouter sign-in was cancelled.',
          };
        }
        if (timedOut) {
          await closeServer();
          return {
            ok: false,
            attemptId,
            errorCode: 'timeout',
            error: 'OpenRouter sign-in timed out.',
          };
        }
        const parsedFallback = openRouterBrowserFallbackSchema.safeParse({
          reasonCode: classifyOpenRouterExternalOpenReasonCode(openErr),
          authorizeUrl: targetAuthUrl,
        });
        if (!parsedFallback.success) {
          await closeServer();
          return {
            ok: false,
            attemptId,
            errorCode: 'operation-failed',
            error: formatOpenRouterOpenExternalError(targetAuthUrl, openErr),
          };
        }
        // Keep the local 127.0.0.1 PKCE callback listener active so the user can copy
        // and open the public authorizeUrl manually (never exposing code_verifier).
        activeRecord.browserFallback = parsedFallback.data;
        options.onBrowserFallback?.({ ...parsedFallback.data });
      }

      const callbackOutcome = await callbackWait;
      await closeServer();

      if (callbackOutcome.kind === 'cancelled' || cancelled) {
        return {
          ok: false,
          attemptId,
          cancelled: true,
          errorCode: 'cancelled',
          error: 'OpenRouter sign-in was cancelled.',
        };
      }
      if (callbackOutcome.kind === 'timeout' || timedOut) {
        return {
          ok: false,
          attemptId,
          errorCode: 'timeout',
          error: 'OpenRouter sign-in timed out waiting for browser callback.',
        };
      }
      if (callbackOutcome.kind === 'invalid-callback') {
        return {
          ok: false,
          attemptId,
          errorCode: 'invalid-callback',
          error: callbackOutcome.message,
        };
      }
      if (callbackOutcome.kind === 'server-error') {
        return {
          ok: false,
          attemptId,
          errorCode: 'operation-failed',
          error: callbackOutcome.message,
        };
      }

      let response: Response;
      try {
        response = await this.fetchImpl(this.keysUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            code: callbackOutcome.code,
            code_verifier: codeVerifier,
            code_challenge_method: 'S256',
          }),
          signal: abortController.signal,
        });
      } catch {
        if (cancelled) {
          return {
            ok: false,
            attemptId,
            cancelled: true,
            errorCode: 'cancelled',
            error: 'OpenRouter sign-in was cancelled.',
          };
        }
        if (timedOut) {
          return {
            ok: false,
            attemptId,
            errorCode: 'timeout',
            error: 'OpenRouter sign-in timed out during PKCE key exchange.',
          };
        }
        return {
          ok: false,
          attemptId,
          errorCode: 'network',
          error: 'Network error while exchanging OpenRouter authorization code.',
        };
      }

      if (cancelled) {
        return {
          ok: false,
          attemptId,
          cancelled: true,
          errorCode: 'cancelled',
          error: 'OpenRouter sign-in was cancelled.',
        };
      }
      if (timedOut) {
        return {
          ok: false,
          attemptId,
          errorCode: 'timeout',
          error: 'OpenRouter sign-in timed out during PKCE key exchange.',
        };
      }

      if (!response.ok) {
        return {
          ok: false,
          attemptId,
          errorCode: 'pkce-exchange-failed',
          error: `OpenRouter PKCE key exchange failed with HTTP ${response.status}.`,
        };
      }

      let rawBody: unknown;
      try {
        rawBody = await response.json();
      } catch {
        return {
          ok: false,
          attemptId,
          errorCode: 'invalid-response',
          error: 'OpenRouter PKCE key exchange returned invalid JSON.',
        };
      }

      const extracted = extractExchangePayload(rawBody);
      if (!extracted) {
        return {
          ok: false,
          attemptId,
          errorCode: 'pkce-exchange-failed',
          error: 'OpenRouter PKCE key exchange did not return a valid API key.',
        };
      }

      return {
        ok: true,
        attemptId,
        ...extracted,
      };
    } catch {
      await closeServer();
      if (cancelled) {
        return {
          ok: false,
          attemptId,
          cancelled: true,
          errorCode: 'cancelled',
          error: 'OpenRouter sign-in was cancelled.',
        };
      }
      if (timedOut) {
        return {
          ok: false,
          attemptId,
          errorCode: 'timeout',
          error: 'OpenRouter sign-in timed out.',
        };
      }
      return {
        ok: false,
        attemptId,
        errorCode: 'operation-failed',
        error: 'OpenRouter PKCE sign-in failed unexpectedly.',
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (this.activeAttempt === activeRecord) {
        this.activeAttempt = null;
      }
      await closeServer();
    }
  }
}
