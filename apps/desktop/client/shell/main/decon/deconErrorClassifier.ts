import type { DeconUnitErrorKind } from '@closure/shared-contracts';
import { classifyFailureKind } from '@closure/shell-core/ipc/circuitBreaker';
import { deconErrMsg, DeconJobGoneError, type DeconBoundaryStop } from './deconRun';

export const DECON_CONTENT_FILTER_SAFE_NOTE = '内容安全审核拦截，已自动隔离跳过';
export const DECON_AVALANCHE_MAX_CONSECUTIVE_NON_FILTER = 5;
export const DECON_AVALANCHE_MAX_SKIP_RATIO = 0.2;
export const DECON_AVALANCHE_MIN_SKIPPED_FOR_RATIO = 10;

const NETWORK_BACKOFF_BASE_MS = [2_000, 6_000, 18_000] as const;
const RATE_LIMIT_BACKOFF_BASE_MS = [5_000, 15_000, 45_000] as const;

const FATAL_CONFIG_RE =
  /\b(?:invalid[_ -]?api[_ -]?key|invalid[_ -]?key|api[_ -]?key[_ -]?(?:invalid|missing|expired)|unauthorized|authentication[_ -]?failed|forbidden|permission[_ -]?denied|model[_ -]?not[_ -]?found|unsupported[_ -]?model|native-operation-role-invalid|local[_ -]?only|stale-fingerprints|decon-source-or-state-stale|decon-accounting-original-missing|showcase|sandbox|00000|budget-capped)\b|已删除|权限不足/i;
const CONTENT_FILTER_RE =
  /\b(?:content[_ -]?filter|safety[_ -]?block|prohibited[_ -]?content|recitation|content[_ -]?policy|policy[_ -]?violation|sensitive[_ -]?content|moderation[_ -]?block)\b|内容安全|审核拦截|敏感内容/i;
const RATE_LIMIT_RE =
  /\b(?:rate[_ -]?limit|too many requests|overloaded|requests? per minute|tokens? per minute|429)\b/i;
const PARSE_OR_SCHEMA_RE =
  /\b(?:json|schema|parse[_ -]?(?:error|failed)|empty[_ -]?response|unexpected token|malformed)\b|空回复|解析失败/i;
const SECRET_REDACT_RE =
  /(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|api[_-]?key\s*[=:]\s*\S+)/gi;

export interface DeconErrorClassifyContext {
  finishReason?: string;
  kindHint?: 'budget-capped' | 'stale' | 'parse' | 'empty' | 'length';
}

export interface DeconClassifiedError {
  readonly kind: DeconUnitErrorKind;
  readonly retryable: boolean;
  readonly maxRetries: number;
  readonly triggerAimdBackoff: boolean;
  readonly abortJob: boolean;
  readonly sanitizedNote: string;
  readonly rawReason: string;
}

/** Sanitize an error message for `error_note`; never persists source text for content_filter. */
export function sanitizeDeconErrorNote(kind: DeconUnitErrorKind, err: unknown): string {
  if (kind === 'content_filter') return DECON_CONTENT_FILTER_SAFE_NOTE;
  const cleaned = deconErrMsg(err)
    .replace(/\r?\n+/g, ' ')
    .replace(SECRET_REDACT_RE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return kind;
  return cleaned.length <= 200 ? cleaned : `${cleaned.slice(0, 197)}...`;
}

function makeClassified(
  kind: DeconUnitErrorKind,
  err: unknown,
  rawReason: string,
  opts: {
    retryable: boolean;
    maxRetries: number;
    triggerAimdBackoff?: boolean;
    abortJob?: boolean;
  },
): DeconClassifiedError {
  return {
    kind,
    retryable: opts.retryable,
    maxRetries: opts.maxRetries,
    triggerAimdBackoff: opts.triggerAimdBackoff === true,
    abortJob: opts.abortJob === true,
    sanitizedNote: sanitizeDeconErrorNote(kind, err),
    rawReason,
  };
}

/** Classify a unit failure into 5 actionable categories, reusing circuitBreaker.classifyFailureKind. */
export function classifyDeconUnitError(
  err: unknown,
  context: DeconErrorClassifyContext = {},
): DeconClassifiedError {
  const base = classifyFailureKind(err);
  const name = err instanceof Error ? err.name : '';
  const msg = deconErrMsg(err);

  if (
    context.kindHint === 'budget-capped' ||
    context.kindHint === 'stale' ||
    err instanceof DeconJobGoneError ||
    name === 'LocalOnlyModelBlockedError' ||
    name === 'ModelResolutionError' ||
    base.kind === 'abort' ||
    base.reason === 'http-401' ||
    base.reason === 'http-402' ||
    base.reason === 'http-403' ||
    base.reason === 'http-404' ||
    FATAL_CONFIG_RE.test(msg)
  ) {
    return makeClassified('fatal_config', err, base.reason, {
      retryable: false,
      maxRetries: 0,
      abortJob: true,
    });
  }
  if (context.finishReason === 'content_filter' || CONTENT_FILTER_RE.test(msg)) {
    const reason =
      context.finishReason === 'content_filter' ? 'finishReason:content_filter' : base.reason;
    return makeClassified('content_filter', err, reason, { retryable: false, maxRetries: 0 });
  }
  if (base.reason === 'http-429' || name === 'ProtocolRateLimitError' || RATE_LIMIT_RE.test(msg)) {
    return makeClassified('rate_limit', err, base.reason, {
      retryable: true,
      maxRetries: 3,
      triggerAimdBackoff: true,
    });
  }
  if (context.finishReason === 'length' || context.kindHint === 'length') {
    return makeClassified('parse_or_schema', err, 'finishReason:length', {
      retryable: false,
      maxRetries: 0,
    });
  }
  if (
    context.kindHint === 'parse' ||
    context.kindHint === 'empty' ||
    name === 'ZodError' ||
    err instanceof SyntaxError ||
    PARSE_OR_SCHEMA_RE.test(msg)
  ) {
    return makeClassified('parse_or_schema', err, base.reason, { retryable: true, maxRetries: 1 });
  }
  if (base.kind === 'transient') {
    return makeClassified('network_transient', err, base.reason, {
      retryable: true,
      maxRetries: 3,
    });
  }
  return makeClassified('fatal_config', err, base.reason, {
    retryable: false,
    maxRetries: 0,
    abortJob: true,
  });
}

/** Exponential backoff delay with bounded +0..20% jitter. */
export function computeDeconBackoffMs(
  kind: DeconUnitErrorKind,
  attemptIndex: number,
  randomFn: () => number = Math.random,
): number {
  const idx = Math.max(0, Math.floor(attemptIndex));
  if (kind === 'content_filter' || kind === 'fatal_config') return 0;
  if (kind === 'parse_or_schema') return idx === 0 ? 500 : 0;
  const table = kind === 'rate_limit' ? RATE_LIMIT_BACKOFF_BASE_MS : NETWORK_BACKOFF_BASE_MS;
  const base = table[Math.min(idx, table.length - 1)];
  return Math.round(base * (1 + Math.max(0, Math.min(1, randomFn())) * 0.2));
}

/** Interruptible backoff sleep that stops promptly on AbortSignal or boundary stop. */
export async function sleepWithDeconAbort(
  ms: number,
  signal?: AbortSignal,
  checkBoundary?: () => DeconBoundaryStop | null,
  pollIntervalMs = 250,
): Promise<{ aborted: boolean; stoppedByBoundary: DeconBoundaryStop | null }> {
  if (ms <= 0)
    return { aborted: Boolean(signal?.aborted), stoppedByBoundary: checkBoundary?.() ?? null };
  let remaining = ms;
  while (remaining > 0) {
    if (signal?.aborted) return { aborted: true, stoppedByBoundary: null };
    const boundary = checkBoundary?.() ?? null;
    if (boundary !== null) return { aborted: false, stoppedByBoundary: boundary };
    const step = Math.min(remaining, Math.max(25, pollIntervalMs));
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, step);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    remaining -= step;
  }
  return { aborted: Boolean(signal?.aborted), stoppedByBoundary: checkBoundary?.() ?? null };
}

export interface DeconAvalancheBreakerOptions {
  maxConsecutiveNonFilter?: number;
  maxSkipRatio?: number;
  minSkippedUnitsForRatio?: number;
}

export interface DeconAvalancheSnapshot {
  processedUnits: number;
  skippedUnits: number;
  consecutiveNonFilterErrors: number;
  tripped: boolean;
  reason?: string;
}

export interface DeconAvalancheBreaker {
  recordSuccess(): DeconAvalancheSnapshot;
  recordSkippedError(kind: DeconUnitErrorKind): DeconAvalancheSnapshot;
  getSnapshot(): DeconAvalancheSnapshot;
}

/** Avalanche guard: trips to paused on 5 consecutive non-filter errors or >20% skip rate (>=10 skipped). */
export function createDeconAvalancheBreaker(
  options: DeconAvalancheBreakerOptions = {},
): DeconAvalancheBreaker {
  const maxConsecutive =
    options.maxConsecutiveNonFilter ?? DECON_AVALANCHE_MAX_CONSECUTIVE_NON_FILTER;
  const maxRatio = options.maxSkipRatio ?? DECON_AVALANCHE_MAX_SKIP_RATIO;
  const minSkipped = options.minSkippedUnitsForRatio ?? DECON_AVALANCHE_MIN_SKIPPED_FOR_RATIO;
  let processedUnits = 0;
  let skippedUnits = 0;
  let consecutiveNonFilterErrors = 0;
  let tripped = false;
  let reason: string | undefined;

  const snapshot = (): DeconAvalancheSnapshot => ({
    processedUnits,
    skippedUnits,
    consecutiveNonFilterErrors,
    tripped,
    ...(reason !== undefined ? { reason } : {}),
  });

  return {
    recordSuccess() {
      processedUnits += 1;
      consecutiveNonFilterErrors = 0;
      return snapshot();
    },
    recordSkippedError(kind) {
      processedUnits += 1;
      skippedUnits += 1;
      if (kind !== 'content_filter') consecutiveNonFilterErrors += 1;
      if (!tripped && consecutiveNonFilterErrors >= maxConsecutive) {
        tripped = true;
        reason = `连续 ${consecutiveNonFilterErrors} 个单元异常跳过（非内容审核），已自动暂停以防雪崩`;
      } else if (
        !tripped &&
        skippedUnits >= minSkipped &&
        skippedUnits / Math.max(1, processedUnits) > maxRatio
      ) {
        tripped = true;
        const pct = Math.round((skippedUnits / Math.max(1, processedUnits)) * 100);
        reason = `累计跳过单元达 ${skippedUnits}/${processedUnits}（${pct}%），已自动暂停以防雪崩`;
      }
      return snapshot();
    },
    getSnapshot: snapshot,
  };
}
