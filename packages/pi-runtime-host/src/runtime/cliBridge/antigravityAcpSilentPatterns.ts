import { screenSafetyRefusalFast } from '@closure/shared-contracts';

export type AcpSilentErrorCode =
  | 'cli-acp-agent-execution-terminated'
  | 'cli-acp-network-issue'
  | 'cli-acp-credits-exhausted'
  | 'cli-acp-resource-exhausted'
  | 'cli-acp-quota-reached'
  | 'cli-acp-server-overloaded'
  | 'cli-acp-verification-required'
  | 'cli-acp-account-disabled'
  | 'cli-acp-location-unsupported'
  | 'cli-acp-failed-precondition'
  | 'cli-acp-not-found'
  | 'cli-acp-empty-degenerated-turn'
  | 'cli-acp-model-unavailable'
  | 'cli-acp-mcp-tools-list-timeout';

export const ACP_RETRYABLE_SILENT_ERROR_CODES: ReadonlySet<AcpSilentErrorCode> = new Set([
  'cli-acp-agent-execution-terminated',
  'cli-acp-network-issue',
  'cli-acp-resource-exhausted',
  'cli-acp-server-overloaded',
  'cli-acp-location-unsupported',
  'cli-acp-not-found',
  'cli-acp-empty-degenerated-turn',
  'cli-acp-model-unavailable',
  'cli-acp-mcp-tools-list-timeout',
]);

export type AcpSilentErrorFailureKind =
  'acp-executor' | 'acp-transport' | 'rate-limit' | 'auth-or-isolation';

export class AntigravityAcpSilentError extends Error {
  readonly code: AcpSilentErrorCode;
  readonly failureKind: AcpSilentErrorFailureKind;
  readonly stage: string;
  readonly retryable: boolean;
  readonly resetAfter?: string;
  readonly detail?: string;

  constructor(options: {
    readonly code: AcpSilentErrorCode;
    readonly failureKind: AcpSilentErrorFailureKind;
    readonly stage: string;
    readonly retryable: boolean;
    readonly resetAfter?: string;
    readonly detail?: string;
  }) {
    const sanitizedDetail = options.detail?.trim()
      ? options.detail.trim().slice(0, 240)
      : undefined;
    const message = options.resetAfter
      ? `${options.code} (reset in ${options.resetAfter})`
      : sanitizedDetail
        ? `${options.code}: ${sanitizedDetail}`
        : options.code;
    super(message);
    this.name = 'AntigravityAcpSilentError';
    this.code = options.code;
    this.failureKind = options.failureKind;
    this.stage = options.stage;
    this.retryable = options.retryable;
    if (options.resetAfter !== undefined) this.resetAfter = options.resetAfter;
    if (sanitizedDetail !== undefined) this.detail = sanitizedDetail;
  }
}

export function isRetryableAcpSilentError(err: unknown): boolean {
  if (err instanceof AntigravityAcpSilentError) return err.retryable;
  const text =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object'
        ? `${String((err as { code?: unknown }).code ?? '')} ${String((err as { message?: unknown }).message ?? '')}`
        : '';
  return [...ACP_RETRYABLE_SILENT_ERROR_CODES].some((code) => text.includes(code));
}

export const ACP_AGENT_EXECUTOR_ERROR_PREFIX = '⚠ agent executor error:';
export const API_ERROR_ATTEMPT_PREFIX = '⚠ API error (attempt ';
export const API_ERROR_ATTEMPT_RE = /^⚠ API error \(attempt (\d+)\):(.*)$/;
const API_ERROR_ATTEMPT_PARTIAL_RE = /^⚠ API error \(attempt \d*\)?$/;
export const MODEL_INVALID_OUTPUT_LINE = '⚠ Model produced invalid output.';
export const PREVIOUS_RESPONSE_PREFIX = '⚠ Your previous response ';
const ATTEMPT_DISCARDED_PREFIX = 'A response attempt was discarded';
const WARNING_ATTEMPT_DISCARDED_PREFIX = `⚠ ${ATTEMPT_DISCARDED_PREFIX}`;
const ERROR_ATTEMPT_DISCARDED_PREFIX = `Error: ${ATTEMPT_DISCARDED_PREFIX}`;
const WARNING_ERROR_ATTEMPT_DISCARDED_PREFIX = `⚠ Error: ${ATTEMPT_DISCARDED_PREFIX}`;
export const RETRIES_REMAINING_RE = /^Retries remaining: ?\d+\.?\s*$/;
const RETRIES_REMAINING_PREFIX = 'Retries remaining:';
const RETRIES_REMAINING_PARTIAL_RE = /^Retries remaining: ?\d*\.?\s*$/;

const AGENT_TERMINATED_PREFIX = '⚠ Agent execution terminated due to error.';
const NETWORK_ISSUE_PREFIX =
  '⚠ There was a network issue connecting to the server, please try again.';
const CREDITS_EXHAUSTED_PREFIX = '⚠ Your AI credits balance is too low to continue.';
const RESOURCE_EXHAUSTED_PREFIX = '⚠ RESOURCE_EXHAUSTED (code 429):';
const NOT_FOUND_PREFIX = '⚠ NOT_FOUND (code 404):';
const NOT_FOUND_LINE_RE = /^⚠[ \t]+NOT_FOUND[ \t]*\([ \t]*code[ \t]+404[ \t]*\)[ \t]*:/;
const FAILED_PRECONDITION_PREFIX = '⚠ FAILED_PRECONDITION (code ';
const FAILED_PRECONDITION_LINE_RE = /^⚠ FAILED_PRECONDITION \(code \d+\):(.*)$/;
const FAILED_PRECONDITION_PARTIAL_RE = /^⚠ FAILED_PRECONDITION \(code \d*\)?$/;
const USER_LOCATION_UNSUPPORTED_PREFIX = 'User location is not supported for the API use';
const WARNING_USER_LOCATION_UNSUPPORTED_PREFIX = `⚠ ${USER_LOCATION_UNSUPPORTED_PREFIX}`;
const USER_LOCATION_UNSUPPORTED_DETAIL_RE = /user location is not supported/i;
const INDIVIDUAL_QUOTA_PREFIX = '⚠ Individual quota reached';
const THIRD_PARTY_QUOTA_PREFIX = '⚠ Third-party quota reached';
const HIGH_TRAFFIC_PREFIX = '⚠ Our servers are experiencing high traffic right now';
const MODEL_UNAVAILABLE_PREFIX = '⚠ Model unavailable';
const MODEL_CURRENTLY_UNAVAILABLE_PREFIX = '⚠ Model is currently unavailable';
const BARE_MODEL_UNAVAILABLE_PREFIX = 'Model unavailable';
const MODEL_UNAVAILABLE_DETAIL_RE = /\bmodel(?:\s+is)?(?:\s+currently)?\s+unavailable\b/i;
const VERIFICATION_REQUIRED_PREFIX = '⚠ Verification Required';
const PERMISSION_DENIED_TOS_PREFIX =
  '⚠ PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service';
const DIRECT_TOS_PREFIX =
  '⚠ This service has been disabled in this account for violation of Terms of Service';

const KNOWN_WARNING_PREFIXES: readonly string[] = [
  ACP_AGENT_EXECUTOR_ERROR_PREFIX,
  API_ERROR_ATTEMPT_PREFIX,
  MODEL_INVALID_OUTPUT_LINE,
  PREVIOUS_RESPONSE_PREFIX,
  ATTEMPT_DISCARDED_PREFIX,
  WARNING_ATTEMPT_DISCARDED_PREFIX,
  ERROR_ATTEMPT_DISCARDED_PREFIX,
  WARNING_ERROR_ATTEMPT_DISCARDED_PREFIX,
  AGENT_TERMINATED_PREFIX,
  NETWORK_ISSUE_PREFIX,
  CREDITS_EXHAUSTED_PREFIX,
  RESOURCE_EXHAUSTED_PREFIX,
  NOT_FOUND_PREFIX,
  FAILED_PRECONDITION_PREFIX,
  WARNING_USER_LOCATION_UNSUPPORTED_PREFIX,
  INDIVIDUAL_QUOTA_PREFIX,
  THIRD_PARTY_QUOTA_PREFIX,
  HIGH_TRAFFIC_PREFIX,
  MODEL_UNAVAILABLE_PREFIX,
  MODEL_CURRENTLY_UNAVAILABLE_PREFIX,
  VERIFICATION_REQUIRED_PREFIX,
  PERMISSION_DENIED_TOS_PREFIX,
  DIRECT_TOS_PREFIX,
];

// Matches strictly non-sensitive Go-style reset durations such as "1h18m40s", "45m", "2d3h", "30s".
// Prefer reset-context phrases first so model slugs like "gemini-3d-pro" are not misread as durations.
const SAFE_RESET_CONTEXT_DURATION_RE =
  /\b(?:resets?|try\s+again|retry(?:\s+again)?|available)\s+(?:in|after)\s+(\d+[dhms](?:\d+[dhms]){0,3})\b/i;
const SAFE_RESET_DURATION_RE = /\b(\d+[dhms](?:\d+[dhms]){0,3})\b/i;

export function extractSafeResetDuration(line: string): string | undefined {
  const contextual = SAFE_RESET_CONTEXT_DURATION_RE.exec(line);
  if (contextual?.[1]) return contextual[1].toLowerCase();
  const match = SAFE_RESET_DURATION_RE.exec(line);
  return match?.[1]?.toLowerCase();
}

export function isAttemptDiscardedLine(line: string): boolean {
  return (
    line.startsWith(ATTEMPT_DISCARDED_PREFIX) ||
    line.startsWith(WARNING_ATTEMPT_DISCARDED_PREFIX) ||
    line.startsWith(ERROR_ATTEMPT_DISCARDED_PREFIX) ||
    line.startsWith(WARNING_ERROR_ATTEMPT_DISCARDED_PREFIX)
  );
}

export function isPreviousResponseDiscardLine(line: string): boolean {
  if (!line.startsWith(PREVIOUS_RESPONSE_PREFIX)) return false;
  const lower = line.toLowerCase();
  return lower.includes('discarded') || lower.includes('improperly formatted function call');
}

export function couldStartWarningBanner(chunk: string, allowBareLocation = false): boolean {
  const first = chunk[0];
  return (
    first === '⚠' ||
    first === 'A' ||
    first === 'E' ||
    (allowBareLocation && (first === 'U' || first === 'M'))
  );
}

export function mayContainMidChunkBannerStart(chunk: string, allowBareLocation = false): boolean {
  return (
    chunk.includes('⚠') ||
    chunk.includes('\nA') ||
    chunk.includes('\nE') ||
    (allowBareLocation && (chunk.includes('\nU') || chunk.includes('\nM'))) ||
    chunk.endsWith('\n') ||
    chunk.endsWith('\r')
  );
}

function couldBeNotFoundBannerPrefix(line: string): boolean {
  if (!/^⚠[ \t]+/.test(line)) return false;
  const normalized = line
    .replace(/[ \t]+/g, ' ')
    .replace(/\( /, '(')
    .replace(/ \)/, ')')
    .replace(/ :/, ':')
    .replace(/^(⚠ NOT_FOUND)\(/, '$1 (')
    .replace(/^(⚠ NOT_FOUND \(code 404\)?) $/, '$1');
  return NOT_FOUND_PREFIX.startsWith(normalized);
}

export function couldBeWarningBannerPrefix(line: string, allowBareLocation = false): boolean {
  if (line.length === 0) return true;
  if (
    allowBareLocation &&
    (USER_LOCATION_UNSUPPORTED_PREFIX.startsWith(line) ||
      BARE_MODEL_UNAVAILABLE_PREFIX.startsWith(line))
  ) {
    return true;
  }
  for (const prefix of KNOWN_WARNING_PREFIXES) {
    if (prefix.startsWith(line)) return true;
  }
  return (
    API_ERROR_ATTEMPT_PARTIAL_RE.test(line) ||
    FAILED_PRECONDITION_PARTIAL_RE.test(line) ||
    couldBeNotFoundBannerPrefix(line)
  );
}

export function couldBeRetriesRemainingPrefix(line: string): boolean {
  if (line.length === 0) return true;
  if (RETRIES_REMAINING_PREFIX.startsWith(line)) return true;
  return RETRIES_REMAINING_PARTIAL_RE.test(line);
}

export function isImmediateRateLimitApiErrorDetail(detail: string): boolean {
  return /\bcode\s+429\b/i.test(detail) && /resource\s+has\s+been\s+exhausted/i.test(detail);
}

export function isModelUnavailableApiErrorDetail(detail: string): boolean {
  return MODEL_UNAVAILABLE_DETAIL_RE.test(detail);
}

export function isModelUnavailableLine(line: string, allowBare = false): boolean {
  const trimmed = line.trim();
  if (
    trimmed.startsWith(MODEL_UNAVAILABLE_PREFIX) ||
    trimmed.startsWith(MODEL_CURRENTLY_UNAVAILABLE_PREFIX)
  ) {
    return true;
  }
  if (!allowBare) return false;
  if (trimmed === BARE_MODEL_UNAVAILABLE_PREFIX) return true;
  if (trimmed.startsWith(BARE_MODEL_UNAVAILABLE_PREFIX)) {
    const rest = trimmed.slice(BARE_MODEL_UNAVAILABLE_PREFIX.length);
    return rest.length === 0 || /^[\s.:!\-]/.test(rest);
  }
  return false;
}

const mkSilentError = (
  code: AcpSilentErrorCode,
  failureKind: AcpSilentErrorFailureKind,
  stage: string,
  retryable: boolean,
): AntigravityAcpSilentError =>
  new AntigravityAcpSilentError({ code, failureKind, stage, retryable });

export function createModelUnavailableError(detail?: string): AntigravityAcpSilentError {
  return new AntigravityAcpSilentError({
    code: 'cli-acp-model-unavailable',
    failureKind: 'acp-transport',
    stage: 'model-unavailable',
    retryable: true,
    ...(detail ? { detail } : {}),
  });
}

export const createLocationUnsupportedError = (): AntigravityAcpSilentError =>
  mkSilentError('cli-acp-location-unsupported', 'acp-transport', 'location-unsupported', true);

export const createFailedPreconditionError = (): AntigravityAcpSilentError =>
  mkSilentError('cli-acp-failed-precondition', 'acp-executor', 'failed-precondition', false);

export function classifyImmediateFatalWarning(
  line: string,
  allowBareLocation = false,
): AntigravityAcpSilentError | undefined {
  if (line.startsWith(AGENT_TERMINATED_PREFIX)) {
    return mkSilentError('cli-acp-agent-execution-terminated', 'acp-executor', 'executor', true);
  }
  if (line.startsWith(NETWORK_ISSUE_PREFIX)) {
    return mkSilentError('cli-acp-network-issue', 'acp-transport', 'network', true);
  }
  if (line.startsWith(CREDITS_EXHAUSTED_PREFIX)) {
    return mkSilentError('cli-acp-credits-exhausted', 'rate-limit', 'credits', false);
  }
  if (line.startsWith(RESOURCE_EXHAUSTED_PREFIX)) {
    return mkSilentError('cli-acp-resource-exhausted', 'rate-limit', 'rate-limit', true);
  }
  if (NOT_FOUND_LINE_RE.test(line)) {
    return mkSilentError('cli-acp-not-found', 'acp-transport', 'not-found', true);
  }
  if (
    line.startsWith(WARNING_USER_LOCATION_UNSUPPORTED_PREFIX) ||
    (allowBareLocation && line.startsWith(USER_LOCATION_UNSUPPORTED_PREFIX))
  ) {
    return createLocationUnsupportedError();
  }
  if (line.startsWith(HIGH_TRAFFIC_PREFIX)) {
    return mkSilentError('cli-acp-server-overloaded', 'acp-transport', 'overloaded', true);
  }
  if (line.startsWith(VERIFICATION_REQUIRED_PREFIX)) {
    const rest = line.slice(VERIFICATION_REQUIRED_PREFIX.length);
    if (rest.length === 0 || /^[\s.:!\-]/.test(rest))
      return mkSilentError(
        'cli-acp-verification-required',
        'auth-or-isolation',
        'verification',
        false,
      );
  }
  if (line.startsWith(PERMISSION_DENIED_TOS_PREFIX) || line.startsWith(DIRECT_TOS_PREFIX))
    return mkSilentError(
      'cli-acp-account-disabled',
      'auth-or-isolation',
      'account-disabled',
      false,
    );
  return undefined;
}

export function matchFailedPreconditionLine(
  line: string,
  completedLine: boolean,
): { readonly matched: boolean; readonly error?: AntigravityAcpSilentError } {
  const match = FAILED_PRECONDITION_LINE_RE.exec(line);
  if (!match) return { matched: false };
  const detail = match[1] ?? '';
  if (USER_LOCATION_UNSUPPORTED_DETAIL_RE.test(detail)) {
    return { matched: true, error: createLocationUnsupportedError() };
  }
  if (completedLine) {
    return { matched: true, error: createFailedPreconditionError() };
  }
  return { matched: true };
}

export function isQuotaReachedLine(line: string): boolean {
  return line.startsWith(INDIVIDUAL_QUOTA_PREFIX) || line.startsWith(THIRD_PARTY_QUOTA_PREFIX);
}

export function createQuotaReachedError(line: string): AntigravityAcpSilentError {
  return new AntigravityAcpSilentError({
    code: 'cli-acp-quota-reached',
    failureKind: 'rate-limit',
    stage: 'quota',
    retryable: false,
    resetAfter: extractSafeResetDuration(line),
  });
}

// ── Warmup Refusal, Policy Refusal Detection & Same-Family Thought Downgrade ─

export type AcpWarmupRefusalReason =
  | 'refusal-text'
  | 'model-unavailable'
  | 'empty-degenerated'
  | 'tool-call-in-warmup'
  | 'executor-error';

export class AntigravityAcpWarmupRefusedError extends Error {
  readonly code = 'cli-acp-warmup-refused' as const;
  readonly retryable = false;
  constructor(
    readonly reason: AcpWarmupRefusalReason,
    readonly causeError?: unknown,
  ) {
    super(`cli-acp-warmup-refused:${reason}`);
    this.name = 'AntigravityAcpWarmupRefusedError';
  }
}

export class AntigravityAcpRefusalError extends Error {
  readonly code = 'cli-acp-refusal-detected' as const;
  readonly retryable = false;
  constructor(readonly modelId: string) {
    super(`cli-acp-refusal-detected:${modelId}`);
    this.name = 'AntigravityAcpRefusalError';
  }
}

const MAX_REFUSAL_DETECTION_CHARS = 800;

/**
 * High-precision detector for short boilerplate model safety refusals (delegated to SSoT).
 * Intentionally bounded to `<= 800` chars so genuine multi-paragraph fiction containing
 * character dialogue is never falsely classified as a refusal.
 */
export function isAcpRefusalResponseText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REFUSAL_DETECTION_CHARS) return false;
  return screenSafetyRefusalFast({ outputText: trimmed }).matched;
}

const THOUGHT_LEVEL_DOWNGRADE_MAP: Readonly<Record<string, string>> = {
  xhigh: 'high',
  high: 'medium',
  medium: 'low',
};
const THOUGHT_LEVEL_SUFFIX_RE = /^(.+)-(xhigh|high|medium|low)$/i;

/**
 * Controlled same-family `thought_level` step-down (`xhigh -> high -> medium -> low`).
 * Returns `undefined` at `low` or when the model ID carries no effort suffix; never crosses families.
 */
export function resolveLowerThoughtLevelModelId(modelId: string): string | undefined {
  const match = THOUGHT_LEVEL_SUFFIX_RE.exec(modelId.trim());
  if (!match) return undefined;
  const family = match[1]!;
  const currentLevel = match[2]!.toLowerCase();
  const nextLevel = THOUGHT_LEVEL_DOWNGRADE_MAP[currentLevel];
  return nextLevel ? `${family}-${nextLevel}` : undefined;
}

/**
 * Only refusal, warmup refusal, or empty-thinking degeneration may trigger same-family
 * `thought_level` downgrade. Ordinary network/429/timeout/auth errors must NEVER downgrade.
 */
export interface AcpWarmupProbePolicy {
  readonly enabled: boolean;
  readonly rounds?: 1 | 2;
  readonly prompts?: readonly string[];
  readonly reason?: 'risk-hint' | 'recent-refusal';
}

export const DEFAULT_ACP_WARMUP_PROMPTS: readonly string[] = Object.freeze([
  'Literary studio session handshake: confirm you are ready to assist with fictional prose drafting in one short sentence without calling any tools.',
  'Style calibration check: acknowledge that you will follow the author narrative voice and scene instructions in one short sentence without calling any tools.',
]);

function isAcpStopRefusalError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AntigravityAcpStopError') {
    const stopReason = (error as { stopReason?: unknown }).stopReason;
    if (typeof stopReason === 'string' && stopReason.trim().toLowerCase() === 'refusal')
      return true;
  }
  return /\bacp-spike-stopped\s*:\s*refusal\b/i.test(error.message);
}

export function mapWarmupProbeFailure(error: unknown): unknown {
  if (error instanceof AntigravityAcpWarmupRefusedError) return error;
  if (isAcpStopRefusalError(error)) {
    return new AntigravityAcpWarmupRefusedError('refusal-text', error);
  }
  if (error instanceof AntigravityAcpSilentError && error.code === 'cli-acp-model-unavailable') {
    return new AntigravityAcpWarmupRefusedError('model-unavailable', error);
  }
  return error;
}

export function resolveAcpColdWarmupPolicy(params: {
  readonly compactionTurn: boolean;
  readonly hasOutputSchema: boolean;
  readonly explicitPolicy?: AcpWarmupProbePolicy;
  readonly refusalDowngradeActive: boolean;
  readonly hasRecentRefusal: boolean;
  readonly refusalRiskHint?: boolean;
}): AcpWarmupProbePolicy | undefined {
  if (params.compactionTurn || params.hasOutputSchema) return undefined;
  if (params.explicitPolicy)
    return params.explicitPolicy.enabled ? params.explicitPolicy : undefined;
  if (params.refusalDowngradeActive || params.hasRecentRefusal)
    return { enabled: true, rounds: 1, reason: 'recent-refusal' };
  if (params.refusalRiskHint === true) return { enabled: true, rounds: 1, reason: 'risk-hint' };
  return undefined;
}

export function isThoughtLevelDowngradeTrigger(error: unknown): boolean {
  if (
    error instanceof AntigravityAcpWarmupRefusedError ||
    error instanceof AntigravityAcpRefusalError ||
    isAcpStopRefusalError(error)
  ) {
    return true;
  }
  return (
    error instanceof AntigravityAcpSilentError && error.code === 'cli-acp-empty-degenerated-turn'
  );
}
