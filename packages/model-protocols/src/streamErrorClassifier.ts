import { isLocationUnsupportedModelError } from '@closure/shared-contracts';
import { ProtocolHttpError, StreamInterruptedError } from './errors';
import {
  CLOUDFLARE_RETRYABLE_STATUS_CODES,
  POLICY_RETRYABLE_HTTP_STATUS_CODES,
} from './withPolicyRetry';

/**
 * Three-state streaming anomaly classification + mid-stream interruption:
 * 1. `reasoning-exhausted-max-tokens`: `finish_reason === 'length'` with 0 visible output (non-retryable).
 * 2. `silent-stream-drop`: `finish_reason` absent AND 0 chunks emitted (retryable when idempotent).
 * 3. `http-200-masked-error`: HTTP 200 SSE/JSON stream carrying an embedded `{"error":...}` object
 *    (retryable strictly per unwrapped status including Cloudflare 520–524 when 0 chunks emitted).
 * 4. `mid-stream-interrupted`: Stream ended without a terminal finish reason after >=1 chunk (non-retryable).
 */
export type StreamErrorState =
  | 'reasoning-exhausted-max-tokens'
  | 'silent-stream-drop'
  | 'http-200-masked-error'
  | 'mid-stream-interrupted';

export interface StreamErrorClassification {
  readonly state: StreamErrorState;
  readonly retryable: boolean;
  readonly diagnostic: string;
  readonly status?: number;
  readonly code?: string;
  readonly isCloudflare?: boolean;
}

export interface EmbeddedStreamError {
  readonly message: string;
  readonly status?: number;
  readonly code?: string;
  readonly type?: string;
  readonly retryable: boolean;
  readonly isCloudflare: boolean;
}

export interface StreamOutcomeInput {
  readonly finishReason?: string | null;
  readonly chunkCount: number;
  readonly visibleTextLength: number;
  readonly reasoningLength?: number;
  readonly toolCallCount?: number;
  readonly embeddedError?: EmbeddedStreamError | null;
}

export class StreamReasoningExhaustedError extends ProtocolHttpError {
  readonly retryable = false as const;
  readonly streamState = 'reasoning-exhausted-max-tokens' as const;

  constructor(diagnostic: string) {
    super(diagnostic, 422);
    this.name = 'StreamReasoningExhaustedError';
  }
}

export class SilentStreamDropError extends ProtocolHttpError {
  readonly retryable = true as const;
  readonly streamState = 'silent-stream-drop' as const;

  constructor(
    diagnostic = 'Upstream gateway closed the stream silently with 0 chunks and no finish_reason',
  ) {
    super(diagnostic, 502);
    this.name = 'SilentStreamDropError';
  }
}

export class MaskedHttp200StreamError extends ProtocolHttpError {
  readonly retryable: boolean;
  readonly streamState = 'http-200-masked-error' as const;
  readonly errorCode?: string;
  readonly isCloudflare: boolean;

  constructor(embedded: EmbeddedStreamError, chunkCount: number) {
    const status = embedded.status ?? 502;
    super(embedded.message, status);
    this.name = 'MaskedHttp200StreamError';
    this.retryable = chunkCount === 0 && embedded.retryable;
    this.errorCode = embedded.code;
    this.isCloudflare = embedded.isCloudflare;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractNumericStatus(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (parsed >= 100 && parsed <= 599) return parsed;
    }
    const cfMatch = /\b(52[0-4]|50[0234]|429|408)\b/.exec(trimmed);
    if (cfMatch) return Number.parseInt(cfMatch[1], 10);
  }
  return undefined;
}

function isRetryableEmbeddedCode(
  code: string | undefined,
  type: string | undefined,
  message: string,
): boolean {
  const haystack = `${code ?? ''} ${type ?? ''} ${message}`.toLowerCase();
  return (
    haystack.includes('overloaded') ||
    haystack.includes('rate_limit') ||
    haystack.includes('rate limit') ||
    haystack.includes('too many requests') ||
    haystack.includes('temporarily unavailable') ||
    haystack.includes('service unavailable') ||
    haystack.includes('bad gateway') ||
    haystack.includes('gateway timeout') ||
    haystack.includes('cloudflare') ||
    /\b52[0-4]\b/.test(haystack)
  );
}

/**
 * Inspect a single SSE `data:` frame (or JSON payload) returned under HTTP 200 and detect
 * embedded error envelopes (`{"error": ...}` or `{"type": "error", "error": ...}`).
 */
export function parseEmbeddedStreamErrorPayload(
  rawDataOrObject: string | unknown,
): EmbeddedStreamError | null {
  let parsed: unknown = rawDataOrObject;
  if (typeof rawDataOrObject === 'string') {
    const trimmed = rawDataOrObject.trim();
    if (
      !trimmed ||
      trimmed === '[DONE]' ||
      (!trimmed.startsWith('{') && !trimmed.startsWith('['))
    ) {
      return null;
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  const root = asRecord(parsed);
  if (!root) return null;

  const isAnthropicErrorEvent = root.type === 'error' && root.error !== undefined;
  const rawError = root.error;
  if (rawError === undefined && !isAnthropicErrorEvent) {
    return null;
  }

  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    const status =
      extractNumericStatus(root.status) ??
      extractNumericStatus(root.code) ??
      extractNumericStatus(rawError);
    const isCloudflare = status !== undefined && CLOUDFLARE_RETRYABLE_STATUS_CODES.has(status);
    const retryable =
      isLocationUnsupportedModelError({ status, message: rawError }) ||
      (status !== undefined && POLICY_RETRYABLE_HTTP_STATUS_CODES.has(status)) ||
      isRetryableEmbeddedCode(undefined, undefined, rawError);
    return {
      message: rawError.trim(),
      status,
      retryable,
      isCloudflare,
    };
  }

  const errObj = asRecord(rawError);
  if (!errObj) return null;

  const message =
    (typeof errObj.message === 'string' && errObj.message.trim()) ||
    (typeof root.message === 'string' && root.message.trim()) ||
    (typeof errObj.type === 'string' && errObj.type.trim()) ||
    'Upstream provider emitted an embedded error frame in HTTP 200 stream';

  const status =
    extractNumericStatus(errObj.status) ??
    extractNumericStatus(errObj.status_code) ??
    extractNumericStatus(errObj.http_status) ??
    extractNumericStatus(errObj.code) ??
    extractNumericStatus(root.status) ??
    extractNumericStatus(root.code) ??
    extractNumericStatus(message);

  const code =
    typeof errObj.code === 'string' || typeof errObj.code === 'number'
      ? String(errObj.code)
      : typeof root.code === 'string' || typeof root.code === 'number'
        ? String(root.code)
        : undefined;

  const type = typeof errObj.type === 'string' ? errObj.type : undefined;
  const isCloudflare = status !== undefined && CLOUDFLARE_RETRYABLE_STATUS_CODES.has(status);
  const statusRetryable = status !== undefined && POLICY_RETRYABLE_HTTP_STATUS_CODES.has(status);
  const isLocationUnsupported = isLocationUnsupportedModelError({ code, status, message });
  const nonRetryableClientStatus =
    !isLocationUnsupported &&
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429;
  const retryable =
    isLocationUnsupported ||
    (!nonRetryableClientStatus &&
      (statusRetryable || isRetryableEmbeddedCode(code, type, message)));

  return {
    message,
    status,
    code,
    type,
    retryable,
    isCloudflare,
  };
}

function isLengthFinishReason(finishReason: string | null | undefined): boolean {
  if (!finishReason) return false;
  const normalized = finishReason.trim().toLowerCase();
  return (
    normalized === 'length' || normalized === 'max_tokens' || normalized === 'max_output_tokens'
  );
}

/**
 * Classify a stream completion or anomaly into the three-state diagnostic contract.
 * Returns `null` when the stream completed normally.
 */
export function classifyStreamOutcome(input: StreamOutcomeInput): StreamErrorClassification | null {
  if (input.embeddedError) {
    const canRetry = input.chunkCount === 0 && input.embeddedError.retryable;
    const statusLabel =
      input.embeddedError.status !== undefined
        ? `HTTP ${input.embeddedError.status}`
        : 'HTTP 200 masked error';
    const cfTag = input.embeddedError.isCloudflare ? ' [Cloudflare]' : '';
    return {
      state: 'http-200-masked-error',
      retryable: canRetry,
      status: input.embeddedError.status,
      code: input.embeddedError.code,
      isCloudflare: input.embeddedError.isCloudflare,
      diagnostic: `${statusLabel}${cfTag}: ${input.embeddedError.message}`,
    };
  }

  const hasFinishReason =
    typeof input.finishReason === 'string' && input.finishReason.trim().length > 0;
  const hasVisibleBody = input.visibleTextLength > 0 || (input.toolCallCount ?? 0) > 0;

  if (isLengthFinishReason(input.finishReason) && !hasVisibleBody) {
    const reasoningInfo =
      (input.reasoningLength ?? 0) > 0
        ? ` (reasoning consumed ${input.reasoningLength} chars before output)`
        : '';
    return {
      state: 'reasoning-exhausted-max-tokens',
      retryable: false,
      diagnostic: `Model hit finish_reason="${input.finishReason}" with 0 visible output${reasoningInfo}; increase max_tokens or lower reasoning effort (not retryable).`,
    };
  }

  if (!hasFinishReason && input.chunkCount === 0) {
    return {
      state: 'silent-stream-drop',
      retryable: true,
      diagnostic:
        'Upstream gateway silently terminated the stream with 0 chunks and no finish_reason.',
    };
  }

  if (!hasFinishReason && input.chunkCount > 0) {
    return {
      state: 'mid-stream-interrupted',
      retryable: false,
      diagnostic: `Stream ended prematurely after ${input.chunkCount} chunk(s) without a terminal finish_reason (0-chunk-only retry invariant forbids retry).`,
    };
  }

  return null;
}

/** Convert a classified stream anomaly into a typed protocol error. */
export function createStreamAnomalyError(
  classification: StreamErrorClassification,
  details?: {
    accumulatedText?: string;
    accumulatedReasoning?: string;
    embeddedError?: EmbeddedStreamError;
  },
): Error {
  switch (classification.state) {
    case 'reasoning-exhausted-max-tokens':
      return new StreamReasoningExhaustedError(classification.diagnostic);
    case 'silent-stream-drop':
      return new SilentStreamDropError(classification.diagnostic);
    case 'http-200-masked-error':
      if (details?.embeddedError) {
        return new MaskedHttp200StreamError(
          details.embeddedError,
          classification.retryable ? 0 : 1,
        );
      }
      return new ProtocolHttpError(classification.diagnostic, classification.status ?? 502);
    case 'mid-stream-interrupted':
      return new StreamInterruptedError({
        message: classification.diagnostic,
        accumulatedText: details?.accumulatedText ?? '',
        accumulatedReasoning: details?.accumulatedReasoning,
      });
  }
}

const EXPLICIT_SUCCESS_STATUSES = new Set([
  'ok',
  'success',
  'succeeded',
  'completed',
  'done',
  'valid',
]);
const EXPLICIT_ERROR_STATUSES = new Set([
  'error',
  'failed',
  'failure',
  'denied',
  'rejected',
  'blocked',
  'invalid',
  'timeout',
]);

/**
 * Success-first structured tool result error discriminator.
 *
 * Rule order (prevents false positives when novel prose contains words like "error" or "failed"):
 * 1. Explicit success markers (`isError === false`, `ok === true`, `success === true`, `status === 'ok'`)
 *    short-circuit immediately to `false` (unless a direct contradictory `isError === true` or `ok === false`
 *    sits at the top level).
 * 2. Explicit structured error markers (`isError === true`, `ok === false`, `success === false`,
 *    `status` in error vocabulary, or non-empty structured `error`/`errorCode` property).
 * 3. Plain text outputs (like story chapters mentioning `"error"`) NEVER trigger a substring false positive;
 *    JSON strings are inspected using the same structured success-first rules.
 */
export function isToolResultError(result: unknown): boolean {
  if (result === null || result === undefined) return false;

  if (typeof result === 'string') {
    const trimmed = result.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return isToolResultError(parsed);
        }
      } catch {
        // Not valid JSON — plain prose never fails on substring matching.
      }
    }
    return false;
  }

  const obj = asRecord(result);
  if (!obj) return false;

  // Hard explicit top-level error flags win only if explicitly false/true as error.
  if (obj.isError === true || obj.is_error === true) return true;
  if (obj.ok === false || obj.success === false) return true;

  // Step 1: Success-first short-circuit.
  if (obj.isError === false || obj.is_error === false) return false;
  if (obj.ok === true || obj.success === true) return false;
  if (
    typeof obj.status === 'string' &&
    EXPLICIT_SUCCESS_STATUSES.has(obj.status.trim().toLowerCase())
  ) {
    return false;
  }

  const meta = asRecord(obj.metadata);
  if (meta) {
    if (meta.isError === true || meta.ok === false || meta.success === false) return true;
    if (meta.isError === false || meta.ok === true || meta.success === true) return false;
    if (typeof meta.status === 'string') {
      const metaStatus = meta.status.trim().toLowerCase();
      if (EXPLICIT_SUCCESS_STATUSES.has(metaStatus)) return false;
      if (EXPLICIT_ERROR_STATUSES.has(metaStatus)) return true;
    }
  }

  // Step 2: Structured error fields on the object.
  if (
    typeof obj.status === 'string' &&
    EXPLICIT_ERROR_STATUSES.has(obj.status.trim().toLowerCase())
  ) {
    return true;
  }
  if (obj.error !== undefined && obj.error !== null && obj.error !== false && obj.error !== '') {
    return true;
  }
  if (typeof obj.errorCode === 'string' && obj.errorCode.trim().length > 0) {
    return true;
  }
  if (typeof obj.error_code === 'string' && obj.error_code.trim().length > 0) {
    return true;
  }

  // Step 3: If wrapping a JSON string output/content without top-level status flags, inspect structured JSON only.
  if (typeof obj.output === 'string' && obj.output.trim().startsWith('{')) {
    return isToolResultError(obj.output);
  }
  if (typeof obj.content === 'string' && obj.content.trim().startsWith('{')) {
    return isToolResultError(obj.content);
  }

  return false;
}
