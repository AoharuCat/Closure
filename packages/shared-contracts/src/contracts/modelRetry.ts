/**
 * Unified transient model retry status event & stable reason-code classification.
 *
 * Boundary invariants:
 * - Zero Node.js built-ins and zero runtime Zod dependency so this module is safe
 *   to re-export from both `@closure/shared-contracts` and `@closure/shared-contracts/renderer`.
 * - UI layers render localized 10-locale copy keyed strictly by `reasonCode`
 *   instead of exposing raw internal errors (e.g. `pi one-shot: cli-acp-empty-degenerated-turn`).
 */

export const MODEL_RETRY_REASON_CODES = [
  'acp-empty-turn',
  'acp-network',
  'acp-overloaded',
  'acp-terminated',
  'http-429',
  'http-5xx',
  'http-408',
  'silent-stream-drop',
  'stream-idle-timeout',
  'network-timeout',
  'network-error',
  'transient-error',
  'refusal-l1-same-model',
  'refusal-l2-tavern-preset',
  'refusal-l3-fallback-model',
  'refusal-turn-rollback',
] as const;

export type ModelRetryReasonCode = (typeof MODEL_RETRY_REASON_CODES)[number];

export type ModelRetryScope = 'chat' | 'subagent' | 'chapter-chain' | 'deep-inquiry' | 'background';

export interface ModelRetryStatusEvent {
  /** 1-based retry index (1..maxRetries, where 1 = first retry after initial attempt failed). */
  readonly attempt: number;
  /** Maximum number of retries configured (7 for the unified transient backoff policy). */
  readonly maxRetries: number;
  /** Backoff delay in milliseconds before the next attempt begins (0, 3000, 5000, ...). */
  readonly delayMs: number;
  /** Epoch timestamp (ms) when the next retry attempt is scheduled to start. */
  readonly nextRetryAt: number;
  /** Stable machine-readable reason code for 10-locale UI rendering. */
  readonly reasonCode: ModelRetryReasonCode;
  /** Optional sanitized short diagnostic detail (never raw secrets/tokens). */
  readonly detail?: string;
  /** Optional model identifier associated with the retrying call. */
  readonly modelId?: string;
  /** Optional protocol identifier (e.g. `openai-compatible`, `antigravity-cli`, `claude-code-cli`). */
  readonly protocol?: string;
  /** Optional high-level execution scope for UI routing. */
  readonly scope?: ModelRetryScope;
  /** Optional target identifier (e.g. cardId, nodeId, sessionId, or runId). */
  readonly targetId?: string;
  /** Optional workflow/inquiry run identifier associated with this retry event. */
  readonly runId?: string;
}

export const MODEL_TERMINAL_ERROR_CODES = [
  ...MODEL_RETRY_REASON_CODES,
  'auth-error',
  'client-error',
  'quota-exhausted',
  'credits-exhausted',
  'account-disabled',
  'verification-required',
  'reasoning-exhausted-max-tokens',
  'acp-pending-tool-interrupted',
  'location-unsupported',
  'aborted',
] as const;

export type ModelTerminalErrorCode = (typeof MODEL_TERMINAL_ERROR_CODES)[number];

function extractErrorMeta(err: unknown): {
  readonly code: string;
  readonly causeCode: string;
  readonly name: string;
  readonly status?: number;
  readonly message: string;
} {
  if (typeof err === 'string') {
    return { code: '', causeCode: '', name: '', message: err };
  }
  if (!err || typeof err !== 'object') {
    return { code: '', causeCode: '', name: '', message: String(err ?? '') };
  }
  const rec = err as {
    code?: unknown;
    name?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  const cause =
    rec.cause && typeof rec.cause === 'object'
      ? (rec.cause as {
          code?: unknown;
          name?: unknown;
          message?: unknown;
          status?: unknown;
          statusCode?: unknown;
        })
      : undefined;
  const rawStatus =
    typeof rec.status === 'number'
      ? rec.status
      : typeof rec.statusCode === 'number'
        ? rec.statusCode
        : typeof cause?.status === 'number'
          ? cause.status
          : typeof cause?.statusCode === 'number'
            ? cause.statusCode
            : undefined;
  const msgParts = [
    typeof rec.message === 'string' ? rec.message : '',
    typeof cause?.message === 'string' ? cause.message : '',
  ].filter(Boolean);
  return {
    code: typeof rec.code === 'string' ? rec.code : '',
    causeCode: typeof cause?.code === 'string' ? cause.code : '',
    name: typeof rec.name === 'string' ? rec.name : '',
    ...(rawStatus !== undefined ? { status: rawStatus } : {}),
    message: msgParts.join(' | '),
  };
}

const LOCATION_UNSUPPORTED_MESSAGE_RE =
  /cli-acp-location-unsupported|user location is not supported for the api use|failed_precondition[\s\S]*user location is not supported|user location is not supported[\s\S]*failed_precondition/i;

/**
 * Single-source detector for regional / proxy-node precondition blocks
 * (`cli-acp-location-unsupported` / HTTP 400 `FAILED_PRECONDITION: User location is not supported`).
 * Eligible for automatic bounded retries before surfacing the dedicated proxy/node terminal error.
 */
export function isLocationUnsupportedModelError(err: unknown): boolean {
  const { code, causeCode, name, message } = extractErrorMeta(err);
  if (code === 'cli-acp-location-unsupported' || causeCode === 'cli-acp-location-unsupported') {
    return true;
  }
  const all = `${code} ${causeCode} ${name} ${message}`;
  return LOCATION_UNSUPPORTED_MESSAGE_RE.test(all);
}

/**
 * Maps any transient provider/transport/CLI error into a stable `ModelRetryReasonCode`
 * suitable for 10-locale UI display. Never throws.
 */
export function classifyModelRetryReasonCode(err: unknown): ModelRetryReasonCode {
  const { code, causeCode, name, status, message } = extractErrorMeta(err);
  const combinedCode = `${code} ${causeCode} ${name}`.toLowerCase();
  const lowerMsg = message.toLowerCase();
  const all = `${combinedCode} ${lowerMsg}`;

  if (isLocationUnsupportedModelError(err)) {
    return 'acp-network';
  }

  if (code === 'cli-acp-empty-degenerated-turn' || all.includes('cli-acp-empty-degenerated-turn')) {
    return 'acp-empty-turn';
  }
  if (code === 'cli-acp-network-issue' || all.includes('cli-acp-network-issue')) {
    return 'acp-network';
  }
  if (
    code === 'cli-acp-server-overloaded' ||
    code === 'cli-acp-resource-exhausted' ||
    all.includes('cli-acp-server-overloaded') ||
    all.includes('cli-acp-resource-exhausted')
  ) {
    return 'acp-overloaded';
  }
  if (
    code === 'cli-acp-agent-execution-terminated' ||
    all.includes('cli-acp-agent-execution-terminated')
  ) {
    return 'acp-terminated';
  }
  if (
    name === 'SilentStreamDropError' ||
    code === 'silent-stream-drop' ||
    all.includes('silent-stream-drop')
  ) {
    return 'silent-stream-drop';
  }
  if (
    name === 'AntigravityAcpStreamIdleTimeoutError' ||
    code === 'cli-acp-stream-idle-timeout' ||
    code === 'stream-idle-timeout' ||
    all.includes('cli-acp-stream-idle-timeout') ||
    /stream[\s_-]*idle[\s_-]*timeout/i.test(all)
  ) {
    return 'stream-idle-timeout';
  }
  if (
    status === 429 ||
    /(?<![a-z0-9])429(?![a-z0-9])|too many requests|rate.?limit/i.test(lowerMsg)
  ) {
    return 'http-429';
  }
  if (status === 408 || /(?<![a-z0-9])408(?![a-z0-9])|request timeout/i.test(lowerMsg)) {
    return 'http-408';
  }
  if (
    (status !== undefined &&
      ((status >= 500 && status <= 504) || (status >= 520 && status <= 524))) ||
    /(?<![a-z0-9])(?:500|502|503|504|520|521|522|523|524)(?![a-z0-9])|bad gateway|service unavailable|overloaded|high traffic|server_busy/i.test(
      lowerMsg,
    )
  ) {
    return 'http-5xx';
  }
  if (
    name === 'ProtocolTimeoutError' ||
    name === 'ConnectTimeoutError' ||
    code === 'ETIMEDOUT' ||
    causeCode === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    causeCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    causeCode === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    causeCode === 'UND_ERR_BODY_TIMEOUT' ||
    /etimedout|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|connecttimeouterror|protocoltimeouterror|timed?\s*out|timeout/i.test(
      all,
    )
  ) {
    return 'network-timeout';
  }
  if (
    /econnreset|econnrefused|econnaborted|epipe|eai_again|enotfound|und_err_socket|fetch failed|socket hang up|premature close|network.?error|connection reset|connection closed/i.test(
      all,
    )
  ) {
    return 'network-error';
  }
  return 'transient-error';
}

/**
 * Classifies terminal/non-retryable or exhausted model errors into a stable code
 * so UI components can display localized friendly error explanations instead of
 * raw internal strings like `pi one-shot: cli-acp-empty-degenerated-turn`.
 */
export function classifyModelTerminalErrorCode(err: unknown): ModelTerminalErrorCode {
  const { code, causeCode, name, status, message } = extractErrorMeta(err);
  const all = `${code} ${causeCode} ${name} ${message}`.toLowerCase();

  if (name === 'AbortError' || name === 'CanceledError' || code === 'ABORT_ERR') {
    return 'aborted';
  }
  if (
    name === 'StreamReasoningExhaustedError' ||
    code === 'reasoning-exhausted-max-tokens' ||
    all.includes('reasoning-exhausted-max-tokens')
  ) {
    return 'reasoning-exhausted-max-tokens';
  }
  if (
    code === 'acp-spike-terminal-with-pending-tool' ||
    code === 'acp-pending-tool-interrupted' ||
    all.includes('acp-spike-terminal-with-pending-tool') ||
    all.includes('acp-pending-tool-interrupted')
  ) {
    return 'acp-pending-tool-interrupted';
  }
  if (code === 'cli-acp-credits-exhausted' || all.includes('cli-acp-credits-exhausted')) {
    return 'credits-exhausted';
  }
  if (
    code === 'cli-acp-quota-reached' ||
    all.includes('cli-acp-quota-reached') ||
    all.includes('insufficient_quota') ||
    all.includes('quota exceeded')
  ) {
    return 'quota-exhausted';
  }
  if (code === 'cli-acp-account-disabled' || all.includes('cli-acp-account-disabled')) {
    return 'account-disabled';
  }
  if (code === 'cli-acp-verification-required' || all.includes('cli-acp-verification-required')) {
    return 'verification-required';
  }
  if (isLocationUnsupportedModelError(err)) {
    return 'location-unsupported';
  }
  if (
    status === 401 ||
    status === 403 ||
    /(?<![a-z0-9])(?:401|403)(?![a-z0-9])|unauthorized|forbidden|invalid api key/i.test(all)
  ) {
    return 'auth-error';
  }
  if (status === 400 || status === 404 || status === 422) {
    return 'client-error';
  }
  return classifyModelRetryReasonCode(err);
}
