import { useEffect, useState } from 'react';
import {
  classifyModelRetryReasonCode,
  classifyModelTerminalErrorCode,
  type ModelRetryReasonCode,
  type ModelRetryStatusEvent,
  type ModelTerminalErrorCode,
} from '@closure/shared-contracts';

export type RetryTranslator = (key: string, vars?: Record<string, string | number>) => string;

type ExtendedRetryReasonCode =
  | ModelRetryReasonCode
  | 'location-unsupported'
  | 'stream-idle-timeout';

const REFUSAL_RETRY_CODES = new Set<string>([
  'refusal-l1-same-model',
  'refusal-l2-tavern-preset',
  'refusal-l3-fallback-model',
  'refusal-turn-rollback',
]);

const RETRY_REASON_KEY_MAP: Record<ExtendedRetryReasonCode, string> = {
  'acp-empty-turn': 'agent.modelRetry.reason_acpEmptyTurn',
  'acp-network': 'agent.modelRetry.reason_acpNetwork',
  'acp-overloaded': 'agent.modelRetry.reason_acpOverloaded',
  'acp-terminated': 'agent.modelRetry.reason_acpTerminated',
  'location-unsupported': 'agent.modelRetry.reason_locationUnsupported',
  'http-429': 'agent.modelRetry.reason_http429',
  'http-5xx': 'agent.modelRetry.reason_http5xx',
  'http-408': 'agent.modelRetry.reason_http408',
  'silent-stream-drop': 'agent.modelRetry.reason_silentStreamDrop',
  'stream-idle-timeout': 'agent.modelRetry.reason_streamIdleTimeout',
  'network-timeout': 'agent.modelRetry.reason_networkTimeout',
  'network-error': 'agent.modelRetry.reason_networkError',
  'transient-error': 'agent.modelRetry.reason_transientError',
  'refusal-l1-same-model': 'agent.modelRetry.reason_refusalL1SameModel',
  'refusal-l2-tavern-preset': 'agent.modelRetry.reason_refusalL2TavernPreset',
  'refusal-l3-fallback-model': 'agent.modelRetry.reason_refusalL3FallbackModel',
  'refusal-turn-rollback': 'agent.modelRetry.reason_refusalTurnRollback',
};

const TERMINAL_ERROR_KEY_MAP: Record<
  ModelTerminalErrorCode | 'location-unsupported' | 'stream-idle-timeout',
  string
> = {
  'acp-empty-turn': 'agent.modelRetry.terminal_acpEmptyTurn',
  'acp-network': 'agent.modelRetry.terminal_acpNetwork',
  'acp-overloaded': 'agent.modelRetry.terminal_acpOverloaded',
  'acp-terminated': 'agent.modelRetry.terminal_acpTerminated',
  'location-unsupported': 'agent.modelRetry.terminal_locationUnsupported',
  'http-429': 'agent.modelRetry.terminal_http429',
  'http-5xx': 'agent.modelRetry.terminal_http5xx',
  'http-408': 'agent.modelRetry.terminal_http408',
  'silent-stream-drop': 'agent.modelRetry.terminal_silentStreamDrop',
  'stream-idle-timeout': 'agent.modelRetry.terminal_streamIdleTimeout',
  'network-timeout': 'agent.modelRetry.terminal_networkTimeout',
  'network-error': 'agent.modelRetry.terminal_networkError',
  'transient-error': 'agent.modelRetry.terminal_transientError',
  'refusal-l1-same-model': 'agent.modelRetry.terminal_refusalL1SameModel',
  'refusal-l2-tavern-preset': 'agent.modelRetry.terminal_refusalL2TavernPreset',
  'refusal-l3-fallback-model': 'agent.modelRetry.terminal_refusalL3FallbackModel',
  'refusal-turn-rollback': 'agent.modelRetry.terminal_refusalTurnRollback',
  'auth-error': 'agent.modelRetry.terminal_authError',
  'client-error': 'agent.modelRetry.terminal_clientError',
  'quota-exhausted': 'agent.modelRetry.terminal_quotaExhausted',
  'credits-exhausted': 'agent.modelRetry.terminal_creditsExhausted',
  'account-disabled': 'agent.modelRetry.terminal_accountDisabled',
  'verification-required': 'agent.modelRetry.terminal_verificationRequired',
  'reasoning-exhausted-max-tokens': 'agent.modelRetry.terminal_reasoningExhaustedMaxTokens',
  'acp-pending-tool-interrupted': 'agent.modelRetry.terminal_acpPendingToolInterrupted',
  aborted: 'agent.modelRetry.terminal_aborted',
};

const RAW_INTERNAL_ERROR_RE =
  /pi one-shot|cli-acp-|acp-spike-|cli-native-|claude-cli-|workbench-checkpoint-|native-project-host-closed|pi-dialogue-host-|FAILED_PRECONDITION\s*\(\s*code\s+\d+\s*\)|User location is not supported|(?:effect-intent-record-failed:)?resource-blocked-unknown|UND_ERR_|ECONN(?:RESET|REFUSED|ABORTED)|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|socket hang up|fetch failed|premature close|bad gateway|service unavailable|too many requests|rate.?limit|status\s*(?:code)?\s*[45]\d{2}|TypeError:|SyntaxError:|RangeError:|SilentStreamDropError|ProtocolTimeoutError|ConnectTimeoutError/i;

const STREAM_IDLE_TIMEOUT_RE = /\b(?:cli-acp-stream-idle-timeout|stream-idle-timeout)\b/i;
const LOCATION_UNSUPPORTED_RE =
  /\b(?:cli-acp-location-unsupported|location-unsupported)\b|FAILED_PRECONDITION[\s\S]*User location is not supported|User location is not supported for the API use/i;
const FAILED_PRECONDITION_RE =
  /\bcli-acp-failed-precondition\b|FAILED_PRECONDITION\s*\(\s*code\s+\d+\s*\)/i;
const RESOURCE_BLOCKED_RE =
  /(?:effect-intent-record-failed:)?\bresource-blocked-unknown(?::[^\s]+)?/i;

export function modelRetryReasonKey(
  reasonCode: ModelRetryReasonCode | 'stream-idle-timeout',
): string {
  return RETRY_REASON_KEY_MAP[reasonCode] ?? RETRY_REASON_KEY_MAP['transient-error'];
}

export function modelTerminalErrorKey(
  code: ModelTerminalErrorCode | 'stream-idle-timeout',
): string {
  return TERMINAL_ERROR_KEY_MAP[code] ?? TERMINAL_ERROR_KEY_MAP['transient-error'];
}

export function formatModelRetryReason(
  reasonCode: ModelRetryReasonCode | 'stream-idle-timeout',
  t: RetryTranslator,
): string {
  return t(modelRetryReasonKey(reasonCode));
}

export function computeRetryRemainingSeconds(
  nextRetryAt: number | null | undefined,
  nowMs: number = Date.now(),
): number {
  if (typeof nextRetryAt !== 'number' || !Number.isFinite(nextRetryAt)) return 0;
  const diff = nextRetryAt - nowMs;
  if (diff <= 0) return 0;
  return Math.ceil(diff / 1000);
}

/**
 * Live 1-second countdown hook for an active retry backoff timestamp.
 * Registers zero timers when no active future `nextRetryAt` exists.
 */
export function useRetryCountdownSeconds(nextRetryAt: number | null | undefined): number {
  const [remaining, setRemaining] = useState<number>(() =>
    computeRetryRemainingSeconds(nextRetryAt),
  );

  useEffect(() => {
    const initial = computeRetryRemainingSeconds(nextRetryAt);
    setRemaining(initial);
    if (initial <= 0 || typeof nextRetryAt !== 'number') return;

    const timer = window.setInterval(() => {
      const next = computeRetryRemainingSeconds(nextRetryAt);
      setRemaining(next);
      if (next <= 0) {
        window.clearInterval(timer);
      }
    }, 500);

    return () => window.clearInterval(timer);
  }, [nextRetryAt]);

  return remaining;
}

export function formatModelRetryStatusMessage(
  retry: ModelRetryStatusEvent,
  remainingSeconds: number,
  t: RetryTranslator,
): string {
  const reason = formatModelRetryReason(retry.reasonCode, t);
  if (retry.reasonCode === 'refusal-turn-rollback') {
    const tools = retry.detail?.trim();
    return tools
      ? t('agent.modelRetry.refusalRollbackPreserved', {
          tools,
          attempt: retry.attempt,
          max: retry.maxRetries,
        })
      : t('agent.modelRetry.refusalRollbackClean', {
          attempt: retry.attempt,
          max: retry.maxRetries,
        });
  }
  if (REFUSAL_RETRY_CODES.has(retry.reasonCode)) {
    return retry.delayMs === 0 || remainingSeconds <= 0
      ? t('agent.modelRetry.refusalRetryingNow', {
          reason,
          attempt: retry.attempt,
          max: retry.maxRetries,
        })
      : t('agent.modelRetry.refusalRetryingWithCountdown', {
          reason,
          attempt: retry.attempt,
          max: retry.maxRetries,
          seconds: remainingSeconds,
        });
  }
  if (retry.delayMs === 0 || remainingSeconds <= 0) {
    return t('agent.modelRetry.retryingNow', {
      reason,
      attempt: retry.attempt,
      max: retry.maxRetries,
    });
  }
  return t('agent.modelRetry.retryingWithCountdown', {
    reason,
    attempt: retry.attempt,
    max: retry.maxRetries,
    seconds: remainingSeconds,
  });
}

export function formatModelRetryCompactLabel(
  retry: ModelRetryStatusEvent,
  remainingSeconds: number | null,
  t: RetryTranslator,
): string {
  if (retry.delayMs > 0 && remainingSeconds !== null && remainingSeconds > 0) {
    return t('agent.modelRetry.compactCountdown', {
      attempt: retry.attempt,
      max: retry.maxRetries,
      seconds: remainingSeconds,
    });
  }
  return t('agent.modelRetry.compactImmediate', {
    attempt: retry.attempt,
    max: retry.maxRetries,
  });
}

/**
 * Translates any raw backend/model/transport error (such as
 * `pi one-shot: cli-acp-empty-degenerated-turn`, `http-429`, `network-timeout`)
 * into natural localized copy so internal codes never leak to users.
 *
 * Returns `null` when `rawError` is a clean user-facing message that does not
 * match a known model error code or raw transport/internal pattern, letting
 * callers fall back to domain-specific i18n if needed.
 */
function extractRawErrorText(rawError: unknown): string {
  if (typeof rawError === 'string') return rawError.trim();
  if (rawError instanceof Error) return rawError.message.trim();
  return '';
}

export function tryFormatModelTerminalError(rawError: unknown, t: RetryTranslator): string | null {
  if (rawError === null || rawError === undefined) return null;
  const rawText = extractRawErrorText(rawError);

  if (rawText) {
    if (RESOURCE_BLOCKED_RE.test(rawText)) return t('agent.errorGatewayResourceBlocked');
    if (STREAM_IDLE_TIMEOUT_RE.test(rawText))
      return t('agent.modelRetry.terminal_streamIdleTimeout');
    if (LOCATION_UNSUPPORTED_RE.test(rawText))
      return t('agent.modelRetry.terminal_locationUnsupported');
    if (FAILED_PRECONDITION_RE.test(rawText)) return t('agent.errorAcpFailedPrecondition');
  }

  const terminalCode = classifyModelTerminalErrorCode(rawError);
  if (terminalCode !== 'transient-error') {
    return t(modelTerminalErrorKey(terminalCode));
  }

  // Also check explicit retry reason codes in case a raw reasonCode string was stored directly.
  if (rawText && rawText in RETRY_REASON_KEY_MAP) {
    const asReason = rawText as ModelRetryReasonCode;
    return t(modelTerminalErrorKey(asReason));
  }

  const retryCode = classifyModelRetryReasonCode(rawError);
  if (retryCode !== 'transient-error') {
    return t(modelTerminalErrorKey(retryCode));
  }

  if (rawText && RAW_INTERNAL_ERROR_RE.test(rawText)) {
    return t(modelTerminalErrorKey('transient-error'));
  }

  return null;
}

/**
 * Always returns a friendly localized error string (never leaks raw internal codes).
 */
export function formatModelTerminalError(rawError: unknown, t: RetryTranslator): string {
  const friendly = tryFormatModelTerminalError(rawError, t);
  if (friendly) return friendly;
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    return rawError.trim();
  }
  return t(modelTerminalErrorKey('transient-error'));
}

/**
 * Short 1-line reason suitable for compact badges (e.g. DAG node error pills).
 */
export function formatModelErrorShortReason(rawError: unknown, t: RetryTranslator): string {
  const rawText = extractRawErrorText(rawError);
  if (rawText) {
    if (RESOURCE_BLOCKED_RE.test(rawText)) return t('agent.errorGatewayResourceBlocked');
    if (STREAM_IDLE_TIMEOUT_RE.test(rawText)) return t('agent.modelRetry.reason_streamIdleTimeout');
    if (LOCATION_UNSUPPORTED_RE.test(rawText))
      return t('agent.modelRetry.reason_locationUnsupported');
    if (FAILED_PRECONDITION_RE.test(rawText)) return t('agent.errorAcpFailedPrecondition');
  }

  const terminalCode = classifyModelTerminalErrorCode(rawError);
  if (terminalCode in RETRY_REASON_KEY_MAP) {
    return formatModelRetryReason(terminalCode as ModelRetryReasonCode, t);
  }
  const friendly = tryFormatModelTerminalError(rawError, t);
  if (friendly) return friendly;
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    return rawError.trim();
  }
  return t('agent.modelRetry.reason_transientError');
}
