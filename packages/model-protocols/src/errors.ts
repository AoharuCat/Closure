/**
 * Errors raised by the model-protocols layer. Callers (desktop main IPC) map
 * these to renderer-friendly messages; agent maps them to run warnings.
 */

import {
  isLocationUnsupportedModelError,
  isModelUnavailableSignal,
} from '@closure/shared-contracts';
import { isDeltaCallbackError } from './deltaCallbackErrors';

export class ProtocolHttpError extends Error {
  readonly status: number;
  readonly bodyExcerpt?: string;
  constructor(message: string, status: number, bodyExcerpt?: string) {
    super(message);
    this.name = 'ProtocolHttpError';
    this.status = status;
    this.bodyExcerpt = bodyExcerpt;
  }
}

export class ProtocolSchemaError extends Error {
  readonly issues: unknown;
  constructor(message: string, issues?: unknown) {
    super(message);
    this.name = 'ProtocolSchemaError';
    this.issues = issues;
  }
}

export class ProtocolCapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolCapabilityError';
  }
}

/**
 * Raised when a streaming request never produced its first event within the
 * first-event timeout window (dogfood T1 D2 hardening). Classified as a
 * connection-window failure: callers may retry it, but must NOT fall back to
 * an unbounded non-streaming call (that would reintroduce the #50 hang).
 */
export class ProtocolTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolTimeoutError';
  }
}

/**
 * Raised when an established stream died after content had already been
 * produced (dogfood T1 design §1.3). Carries the accumulated text/reasoning so
 * the caller (runLoop) can persist partial output instead of silently losing
 * everything the user already saw streamed.
 */
export class StreamInterruptedError extends ProtocolHttpError {
  readonly accumulatedText: string;
  readonly accumulatedReasoning?: string;
  /** True when interruption occurred during an uncommitted pure-text draft with zero tool side effects. */
  readonly recoverableDraft: boolean;
  readonly hadToolCalls: boolean;
  constructor(details: {
    message: string;
    accumulatedText: string;
    accumulatedReasoning?: string;
    status?: number;
    bodyExcerpt?: string;
    recoverableDraft?: boolean;
    hadToolCalls?: boolean;
  }) {
    super(details.message, details.status ?? 502, details.bodyExcerpt);
    this.name = 'StreamInterruptedError';
    this.accumulatedText = details.accumulatedText;
    this.accumulatedReasoning = details.accumulatedReasoning;
    this.recoverableDraft = details.recoverableDraft === true;
    this.hadToolCalls = details.hadToolCalls === true;
  }
}

/**
 * Context-window overflow (thinking adapters task, design §4.1): a 4xx whose
 * report names the context limit ("context length" / "context window" /
 * "prompt is too long" family — snake-case codes like `context_length_exceeded`
 * normalize to the same matches). Carries the stable `code` marker so the
 * agent layer can trigger one compaction retry instead of surfacing a raw 400;
 * subclasses ProtocolHttpError so existing status-based classification keeps
 * working.
 */
export class ProtocolContextOverflowError extends ProtocolHttpError {
  readonly code = 'CONTEXT_OVERFLOW' as const;
  constructor(message: string, status: number, bodyExcerpt?: string) {
    super(message, status, bodyExcerpt);
    this.name = 'ProtocolContextOverflowError';
  }
}

/**
 * Predicate form (belt to the class marking): recognizes both marked errors
 * AND raw ProtocolHttpErrors whose report matches the overflow family — the
 * compat-retry paths can surface the raw shape without re-marking.
 */
export function isContextOverflowError(err: unknown): boolean {
  if (err instanceof ProtocolContextOverflowError) return true;
  if (!(err instanceof ProtocolHttpError)) return false;
  const haystack = `${err.message}\n${err.bodyExcerpt ?? ''}`.toLowerCase().replace(/[_-]/g, ' ');
  return (
    haystack.includes('context length') ||
    haystack.includes('context window') ||
    haystack.includes('prompt is too long') ||
    haystack.includes('input is too long')
  );
}

export function isLocationUnsupportedProtocolError(err: unknown): boolean {
  if (isLocationUnsupportedModelError(err)) return true;
  if (err instanceof ProtocolHttpError && typeof err.bodyExcerpt === 'string') {
    return isLocationUnsupportedModelError(err.bodyExcerpt);
  }
  return false;
}

export class ProtocolNotImplementedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolNotImplementedError';
  }
}

/**
 * C3.2 W1 circuit breaker: raised by the gateway BEFORE any request is made when
 * the per-(keyId, modelId) breaker is open — a LOCAL liveness verdict derived from
 * recent consecutive eligible failures, not a provider response. Classified
 * 'circuit-open' / ineligible: the refusal was issued by the breaker itself for
 * THIS identity, so no other model rescues it and the chain must not burn on it —
 * the caller waits out the cooldown (the message carries the remaining seconds).
 */
export class CircuitOpenError extends Error {
  readonly keyId: string;
  readonly modelId: string;
  readonly cooldownLeftMs: number;
  constructor(keyId: string, modelId: string, cooldownLeftMs: number) {
    super(
      `[${keyId}/${modelId}] circuit open, cooldown ${Math.ceil(cooldownLeftMs / 1000)}s left — retry later or check the provider`,
    );
    this.name = 'CircuitOpenError';
    this.keyId = keyId;
    this.modelId = modelId;
    this.cooldownLeftMs = cooldownLeftMs;
  }
}

// ── 09-12 子2 fallback chains：失败分类器 + 链尽错误 ──

/** Failure family for {@link classifyGenerationFailure} (design §3 table). */
export type FallbackFailureKind =
  // fallback-ELIGIBLE families — a different model may succeed
  | 'auth' // ProtocolHttpError 401/403
  | 'quota' // ProtocolHttpError 429/402 (quota/payment)
  | 'timeout' // ProtocolHttpError 408 / ProtocolTimeoutError (incl. agy print-timeout, first-event windows)
  | 'server' // ProtocolHttpError ≥500 (incl. agy crash / terminal ERROR mapped to 502 by 子1)
  | 'network' // fetch TypeError family (fetch failed / ECONNREFUSED / ETIMEDOUT / ECONNRESET / EPROTO / EAI_AGAIN)
  // fallback-INELIGIBLE families — request-intrinsic or already-visible failures
  | 'overflow' // context-window overflow — runLoop compaction is the remedy (never burn the chain)
  | 'schema' // ProtocolSchemaError / ProtocolCapabilityError / ProtocolNotImplementedError (request/config malformation; agy invalid model lands here via 子1)
  | 'circuit-open' // CircuitOpenError — the gateway's own breaker refused the call locally; cooldown wait is the remedy (never burn the chain)
  | 'budget' // Historical ledger error_kind value (text LLM monthly budget gate removed in 0.5.0 Wave A1)
  | 'interrupted' // StreamInterruptedError — ineligible by default; controlled recoverableDraft allows draft rollback
  | 'refusal' // TavernRefusalInterceptedError — controlled refusal recovery when uncommitted draft
  | 'safety_refusal' // AntigravityAcpStopError(stopReason='refusal') — protocol-level safety refusal
  | 'abort' // user cancellation — not a failure
  | 'program' // onDelta consumer throw (generate.ts WeakSet tagging)
  | 'other'; // unknown — conservative direct throw

export interface ClassifyGenerationFailureOptions {
  /** Allow controlled recovery for uncommitted pure-text draft interruption. */
  readonly allowRecoverableDraftRollback?: boolean;
  /** Allow controlled refusal fallback for refusal errors (defaults to true unless disabled). */
  readonly allowRefusalFallback?: boolean;
}

export type GenerationFailureClassification = {
  /** True = the gateway fallback loop may advance to the next chain entry. */
  eligible: boolean;
  kind: FallbackFailureKind;
  /** Compact human-readable summary (`kind: HTTP <status>: <message>`), capped. */
  reason: string;
};

/** Cap for the reason excerpt — the full message lives on the original error. */
const FAILURE_REASON_CHAR_CAP = 300;

const NETWORK_ERROR_SIGNATURES =
  /fetch failed|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EPROTO|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|socket hang up|ERR_NETWORK|connect timeout|cli-acp-network-issue/i;
const CLI_ACP_QUOTA_RE = /cli-acp-(?:credits-exhausted|quota-reached)/i;
const CLI_ACP_AUTH_RE = /cli-acp-(?:account-disabled|verification-required)/i;
const CLI_ACP_SERVER_RE =
  /cli-acp-(?:server-overloaded|agent-execution-terminated|empty-degenerated-turn|not-found)/i;
const CLI_ACP_TIMEOUT_RE = /cli-acp-[a-z0-9-]*timeout/i;

function errorSignalText(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code) parts.push(code);
    if (current.message) parts.push(current.message);
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(' ');
}

function isTimeoutNameError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current.name === 'TimeoutError') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Network-family predicate (design §3): fetch surfaces transport failures as
 * `TypeError('fetch failed')` with the real syscall code nested in `cause`
 * (undici also names connect timeouts `ConnectTimeoutError`). Scans the error
 * and its cause chain (depth 5, mirroring findTimeoutError).
 */
function isNetworkFamilyError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current.name === 'ConnectTimeoutError') return true;
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && NETWORK_ERROR_SIGNATURES.test(code)) return true;
    if (NETWORK_ERROR_SIGNATURES.test(current.message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function failureReason(kind: FallbackFailureKind, err: unknown): string {
  const detail =
    err instanceof ProtocolHttpError
      ? `HTTP ${err.status}: ${errorMessage(err)}`
      : errorMessage(err);
  const capped =
    detail.length > FAILURE_REASON_CHAR_CAP
      ? `${detail.slice(0, FAILURE_REASON_CHAR_CAP)}…(+${detail.length - FAILURE_REASON_CHAR_CAP} chars)`
      : detail;
  return `${kind}: ${capped}`;
}

function classification(
  kind: FallbackFailureKind,
  eligible: boolean,
  err: unknown,
): GenerationFailureClassification {
  return { eligible, kind, reason: failureReason(kind, err) };
}

/**
 * Single-source failure classification for the task-model fallback chain
 * (09-12 子2 design §3). Principle: per-model failures (switching models may
 * help) advance the chain; request-intrinsic failures (any model dies the same
 * death) throw directly.
 *
 * Form-agnostic across provider kinds on purpose: the Antigravity CLI driver
 * (子1 §3.7) already maps its terminal states onto THIS error family, so no
 * CLI-specific logic is duplicated here — agy↔HTTP chains classify identically.
 *
 * NOTE the design §3 `config` row (resolveModel failures — deleted key /
 * disabled model / missing cliExecutable) is pre-classified by the gateway
 * loop itself (环内预分类, W3) and does not flow through this function; an
 * unknown shell-layer error landing here degrades to the conservative
 * `other` row.
 *
 * Ordering is load-bearing: program tags and the overflow predicate outrank
 * the generic HTTP rows (ProtocolContextOverflowError/StreamInterruptedError
 * are ProtocolHttpError subclasses — overflow must beat the 4xx row, interrupted
 * must beat the ≥500 row), and abort shapes never masquerade as server errors.
 */
function classifyTavernBridgeError(err: unknown): GenerationFailureClassification | undefined {
  if (!(err instanceof Error) || err.name !== 'TavernBridgeError') return undefined;
  const rec = err as { code?: unknown; httpStatus?: unknown };
  const code = typeof rec.code === 'string' ? rec.code : '';
  if (code === 'aborted') return classification('abort', false, err);
  if (
    code === 'showcase-blocked' ||
    code === 'track-denied' ||
    code === 'secret-leak-blocked' ||
    code === 'invalid-body'
  ) {
    return classification('other', false, err);
  }
  if (code === 'lane-timeout') return classification('timeout', true, err);
  if (code === 'upstream-network-error') return classification('network', true, err);
  if (code === 'lane-failed') return classification('server', true, err);
  if (code === 'upstream-http-error') {
    const status =
      typeof rec.httpStatus === 'number' && Number.isFinite(rec.httpStatus)
        ? rec.httpStatus
        : undefined;
    if (status === 401 || status === 403) return classification('auth', true, err);
    if (status === 429 || status === 402) return classification('quota', true, err);
    if (status === 408) return classification('timeout', true, err);
    if (status === undefined || status >= 500) return classification('server', true, err);
    if (isLocationUnsupportedProtocolError(err)) {
      return { eligible: true, kind: 'network', reason: 'location-unsupported' };
    }
    if (isModelUnavailableSignal(err)) return classification('server', true, err);
    return classification('other', false, err);
  }
  return undefined;
}

function isTavernRefusalInterceptedErrorLike(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'TavernRefusalInterceptedError' ||
    (err as { code?: unknown }).code === 'tavern-refusal-intercepted'
  );
}

function isAntigravityAcpRefusalStopErrorLike(err: unknown): boolean {
  if (!(err instanceof Error) || err.name !== 'AntigravityAcpStopError') return false;
  const stopReason = (err as { stopReason?: unknown }).stopReason;
  return typeof stopReason === 'string' && stopReason.trim().toLowerCase() === 'refusal';
}

export function classifyGenerationFailure(
  err: unknown,
  options?: ClassifyGenerationFailureOptions,
): GenerationFailureClassification {
  // Program errors (onDelta consumer throw): consumer bugs, never stream
  // failures — classified ahead of everything (the WeakSet tag is authoritative).
  if (isDeltaCallbackError(err)) return classification('program', false, err);
  // Context overflow (marked class OR bare predicate family): keep the marker
  // path intact — runLoop's compaction retry is the remedy, cross-window rescue
  // deliberately does not burn the chain.
  if (isContextOverflowError(err)) return classification('overflow', false, err);
  // Interrupted stream: ineligible by default when partial output is committed;
  // controlled recoverableDraft (zero tool calls, uncommitted draft) allows rollback/fallback.
  if (err instanceof StreamInterruptedError) {
    const canRecover =
      !err.hadToolCalls && err.recoverableDraft && options?.allowRecoverableDraftRollback !== false;
    return classification('interrupted', canRecover, err);
  }
  // Controlled recovery for tavern refusal interception (uncommitted pure-text draft).
  if (isTavernRefusalInterceptedErrorLike(err)) {
    const eligible =
      options?.allowRefusalFallback !== undefined
        ? options.allowRefusalFallback
        : options?.allowRecoverableDraftRollback !== false;
    return classification('refusal', eligible, err);
  }
  // Protocol-level Antigravity ACP refusal stop.
  if (isAntigravityAcpRefusalStopErrorLike(err)) {
    const eligible =
      options?.allowRefusalFallback !== undefined
        ? options.allowRefusalFallback
        : options?.allowRecoverableDraftRollback !== false;
    return classification('safety_refusal', eligible, err);
  }
  // Controlled recovery for tavern bridge transport/lane faults (security/abort stay Fail-Closed).
  const bridgeClassification = classifyTavernBridgeError(err);
  if (bridgeClassification) return bridgeClassification;
  // Abort family: user cancellation is not a failure.
  if (isAbortLikeError(err)) return classification('abort', false, err);
  // Schema / capability family: request or config malformation — same death on
  // any model (includes agy invalid-model mapped to ProtocolSchemaError).
  if (
    err instanceof ProtocolSchemaError ||
    err instanceof ProtocolCapabilityError ||
    err instanceof ProtocolNotImplementedError
  ) {
    return classification('schema', false, err);
  }
  // Circuit-breaker refusal (C3.2 W1): a LOCAL verdict the gateway issued before
  // any request went out — never a provider health signal, so it never feeds the
  // breaker either; it is simply never eligible (waiting out the cooldown is the
  // only remedy).
  if (err instanceof CircuitOpenError) return classification('circuit-open', false, err);
  // Loop safety: an already-exhausted chain error is terminal and must not re-enter as eligible.
  if (err instanceof FallbackChainExhaustedError) return classification('other', false, err);
  // Timeouts (direct or wrapped in a cause chain by the AI SDK) — per-model
  // liveness facts, eligible on BOTH lanes (open item A verdict: each attempt
  // stays individually bounded, the no-unbounded-wait red line holds).
  if (
    err instanceof ProtocolTimeoutError ||
    findTimeoutError(err) !== undefined ||
    isTimeoutNameError(err)
  ) {
    return classification('timeout', true, err);
  }
  // Regional / proxy-node precondition block (HTTP 400 FAILED_PRECONDITION: User location is not
  // supported or cli-acp-location-unsupported): retryable on the single model and eligible for
  // fallback-chain advancement once retries exhaust (ordinary 4xx below stays ineligible).
  if (isLocationUnsupportedProtocolError(err)) {
    return { eligible: true, kind: 'network', reason: 'location-unsupported' };
  }
  // HTTP statuses.
  if (err instanceof ProtocolHttpError) {
    if (err.status === 401 || err.status === 403) return classification('auth', true, err);
    if (err.status === 429 || err.status === 402) return classification('quota', true, err);
    if (err.status === 408) return classification('timeout', true, err);
    if (err.status >= 500) return classification('server', true, err);
    if (isModelUnavailableSignal(err)) return classification('server', true, err);
    // Other 4xx: request-shaped — a different model dies the same death.
    return classification('other', false, err);
  }
  // Structured CLI ACP terminal codes surfaced outside ProtocolHttpError.
  const signalText = errorSignalText(err);
  if (signalText) {
    if (CLI_ACP_QUOTA_RE.test(signalText)) return classification('quota', true, err);
    if (CLI_ACP_AUTH_RE.test(signalText)) return classification('auth', true, err);
    if (CLI_ACP_TIMEOUT_RE.test(signalText)) return classification('timeout', true, err);
    if (CLI_ACP_SERVER_RE.test(signalText)) return classification('server', true, err);
    if (isModelUnavailableSignal(signalText)) return classification('server', true, err);
  }
  // Network family (raw fetch transport failures).
  if (isNetworkFamilyError(err)) return classification('network', true, err);
  // Unknown: conservative direct throw — unknown errors fail loudly exactly as
  // they do today, the chain is never burned on a guess.
  return classification('other', false, err);
}

/** ONE failed-attempt record on an exhausted fallback chain (design §4). */
export type FallbackAttemptRecord = {
  keyId: string;
  modelId: string;
  reason: string;
};

function formatFallbackChainMessage(attempts: FallbackAttemptRecord[]): string {
  const perAttempt = attempts.map((a) => `[${a.keyId}/${a.modelId}] ${a.reason}`).join('; ');
  return `Fallback chain exhausted: ${perAttempt || 'no attempt records'}`;
}

/**
 * Every entry on the fallback chain failed (09-12 子2 design §4): carries the
 * per-model failure records so the aggregated message (consumed verbatim by
 * the existing agentError card) names each model's failure reason. Only ever
 * raised when a chain existed — the no-chain path rethrows the ORIGINAL error
 * untouched (byte-level current behavior).
 */
export class FallbackChainExhaustedError extends Error {
  readonly attempts: FallbackAttemptRecord[];
  constructor(attempts: FallbackAttemptRecord[]) {
    super(formatFallbackChainMessage(attempts));
    this.name = 'FallbackChainExhaustedError';
    this.attempts = attempts;
  }
}

export function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  return signal !== undefined && err === signal.reason;
}

/**
 * Locate a `ProtocolTimeoutError` anywhere in an error's cause chain. The AI
 * SDK may wrap the fetch abort reason (our connect-timeout error) before it
 * reaches the consumer, and timeouts must never degrade to the unbounded
 * non-streaming fallback (#50).
 */
export function findTimeoutError(err: unknown): ProtocolTimeoutError | undefined {
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current instanceof ProtocolTimeoutError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
