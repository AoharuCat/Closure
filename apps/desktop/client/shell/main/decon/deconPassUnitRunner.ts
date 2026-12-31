import type {
  DeconCost,
  DeconJob,
  DeconProgressEvent,
  DeconUnitErrorKind,
} from '@closure/shared-contracts';
import { getDb, isDbOpen } from '@closure/storage-engine/db';
import {
  DeconBudgetReservationGate,
  resolveEffectiveDeconConcurrency,
  runWindowedDeconUnits,
  type DeconUnitExecContext,
} from './deconConcurrencyPool';
import {
  classifyDeconUnitError,
  computeDeconBackoffMs,
  createDeconAvalancheBreaker,
  sleepWithDeconAbort,
  type DeconAvalancheSnapshot,
  type DeconClassifiedError,
  type DeconErrorClassifyContext,
} from './deconErrorClassifier';
import type { DeconGenerateSlot } from '@closure/creative-domains/decon/deconLlmCore';
import {
  checkDeconRunBoundary,
  pauseDeconJobOnAvalanche,
  skipDeconUnitWithError,
  type DeconBoundaryStop,
  type DeconLlmCallResult,
} from './deconRun';

/** Map a failed `runDeconLlmCall` result to `DeconUnitAttemptResult`, preserving `cause` and `finishReason`. */
export function toDeconAttemptFailure(
  call: Extract<DeconLlmCallResult, { ok: false }>,
): Extract<DeconUnitAttemptResult<never>, { ok: false }> {
  const error = call.cause !== undefined ? call.cause : new Error(call.note);
  if (call.kind === 'budget-capped') {
    return { ok: false, error: new Error(call.note), kindHint: 'budget-capped' };
  }
  if (call.kind === 'content-filter') {
    return { ok: false, error, finishReason: 'content_filter' };
  }
  if (call.kind === 'length') {
    return { ok: false, error, finishReason: 'length', kindHint: 'length' };
  }
  if (call.kind === 'empty') {
    return { ok: false, error, kindHint: 'empty' };
  }
  return {
    ok: false,
    error,
    ...(call.finishReason !== undefined ? { finishReason: call.finishReason } : {}),
  };
}

export type DeconUnitAttemptResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: unknown;
      finishReason?: string;
      kindHint?: DeconErrorClassifyContext['kindHint'];
    };

export type DeconRetryOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'skip'; classified: DeconClassifiedError; error: unknown }
  | { kind: 'capped'; note: string }
  | { kind: 'fatal'; classified: DeconClassifiedError; error: unknown }
  | { kind: 'stopped'; aborted: boolean; stoppedByBoundary: DeconBoundaryStop | null };

export interface RunDeconUnitWithRetryOptions<T> {
  signal?: AbortSignal;
  checkBoundary?: () => DeconBoundaryStop | null;
  notifyRateLimit?: () => void;
  sleepMs?: (
    ms: number,
    signal?: AbortSignal,
    checkBoundary?: () => DeconBoundaryStop | null,
  ) => Promise<{ aborted: boolean; stoppedByBoundary: DeconBoundaryStop | null }>;
  randomFn?: () => number;
  runAttempt: (
    attempt: number,
    info: { corrective: boolean; signal?: AbortSignal },
  ) => Promise<DeconUnitAttemptResult<T>>;
}

/** Execute one unit with classified backoff retry (network/429 up to 3x, filter 0x, parse 1x, fatal aborts). */
export async function runDeconUnitWithRetry<T>(
  options: RunDeconUnitWithRetryOptions<T>,
): Promise<DeconRetryOutcome<T>> {
  const sleep = options.sleepMs ?? sleepWithDeconAbort;
  let retriesUsedByKind: Partial<Record<DeconUnitErrorKind, number>> = {};
  let corrective = false;

  for (let attempt = 0; ; attempt += 1) {
    if (options.signal?.aborted) {
      return { kind: 'stopped', aborted: true, stoppedByBoundary: null };
    }
    const preBoundary = options.checkBoundary?.() ?? null;
    if (preBoundary !== null) {
      return { kind: 'stopped', aborted: false, stoppedByBoundary: preBoundary };
    }

    let res: DeconUnitAttemptResult<T>;
    try {
      res = await options.runAttempt(attempt, { corrective, signal: options.signal });
    } catch (err) {
      res = { ok: false, error: err };
    }

    if (res.ok) return { kind: 'ok', value: res.value };

    if (res.kindHint === 'budget-capped') {
      const note = res.error instanceof Error ? res.error.message : String(res.error);
      return { kind: 'capped', note };
    }

    const classified = classifyDeconUnitError(res.error, {
      finishReason: res.finishReason,
      kindHint: res.kindHint,
    });

    if (classified.abortJob || classified.kind === 'fatal_config') {
      return { kind: 'fatal', classified, error: res.error };
    }
    if (classified.triggerAimdBackoff) {
      options.notifyRateLimit?.();
    }

    const used = retriesUsedByKind[classified.kind] ?? 0;
    if (!classified.retryable || used >= classified.maxRetries) {
      return { kind: 'skip', classified, error: res.error };
    }

    retriesUsedByKind = { ...retriesUsedByKind, [classified.kind]: used + 1 };
    if (classified.kind === 'parse_or_schema') corrective = true;

    const delayMs = computeDeconBackoffMs(classified.kind, used, options.randomFn);
    if (delayMs > 0) {
      const slept = await sleep(delayMs, options.signal, options.checkBoundary);
      if (slept.aborted || slept.stoppedByBoundary !== null) {
        return {
          kind: 'stopped',
          aborted: slept.aborted,
          stoppedByBoundary: slept.stoppedByBoundary,
        };
      }
    }
  }
}

export interface DeconPassBatchOutcome {
  completedCount: number;
  skippedErrors: number;
  stoppedByBoundary: DeconBoundaryStop | null;
  cappedMessage: string | null;
  avalancheReason: string | null;
  fatalError: unknown;
  fatalMessage: string | null;
  aborted: boolean;
  finalConcurrency: number;
  breakerSnapshot: DeconAvalancheSnapshot;
}

class DeconBatchStopSentinel extends Error {
  constructor(
    readonly stopKind: 'capped' | 'avalanche' | 'fatal' | 'stopped',
    readonly detail: string,
    readonly causeError?: unknown,
    readonly boundary?: DeconBoundaryStop | null,
    readonly aborted?: boolean,
  ) {
    super(detail);
    this.name = 'DeconBatchStopSentinel';
  }
}

export interface RunDeconPassUnitsOptions<TItem, TResult> {
  jobId: string;
  job: Pick<DeconJob, 'budget' | 'cost' | 'concurrency'>;
  pass: string;
  slot: DeconGenerateSlot;
  items: readonly TItem[];
  unitOf: (item: TItem) => string;
  labelOf?: (item: TItem) => string;
  nowIso: () => string;
  isAcp?: boolean;
  protocol?: string | null;
  providerUrl?: string | null;
  isLocalLoopback?: boolean;
  estUnitTokens?: (item: TItem) => number;
  getCost?: () => DeconCost;
  serialRootAdmission?: boolean;
  maxBufferFactor?: number;
  signal?: AbortSignal;
  checkBoundary?: () => DeconBoundaryStop | null;
  sleepMs?: RunDeconUnitWithRetryOptions<TResult>['sleepMs'];
  randomFn?: () => number;
  executeAttempt: (
    item: TItem,
    index: number,
    attempt: number,
    info: { corrective: boolean; ctx: DeconUnitExecContext },
  ) => Promise<DeconUnitAttemptResult<TResult>>;
  commitOk: (item: TItem, result: TResult, index: number) => void | Promise<void>;
  onSkip?: (item: TItem, classified: DeconClassifiedError, index: number) => void;
  onCapped?: (item: TItem, note: string, index: number) => void;
  onRateLimit?: (newLimit: number) => void;
  notify?: (event: DeconProgressEvent) => void;
}

/** Atomically pre-seed pending pass_state rows without overwriting existing progress rows. */
export function seedPendingDeconPassUnits(
  jobId: string,
  pass: string,
  units: readonly string[],
  updatedAt: string,
): void {
  if (!isDbOpen() || units.length === 0) return;
  const db = getDb();
  if (!db.prepare('SELECT 1 FROM closure_decon_job WHERE job_id=?').get(jobId)) return;
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO closure_decon_pass_state
       (job_id, pass, unit, status, output_ref, output_hash, error_kind, error_note, updated_at)
     VALUES (?,?,?,'pending',NULL,NULL,NULL,NULL,?)`,
  );
  db.transaction(() => {
    const seen = new Set<string>();
    for (const unit of units) {
      if (!unit || seen.has(unit)) continue;
      seen.add(unit);
      stmt.run(jobId, pass, unit, updatedAt);
    }
  })();
}

/** Resolve pass concurrency and run items through windowed pool + error isolation + avalanche guard. */
export async function runDeconPassUnits<TItem, TResult>(
  options: RunDeconPassUnitsOptions<TItem, TResult>,
): Promise<DeconPassBatchOutcome> {
  seedPendingDeconPassUnits(
    options.jobId,
    options.pass,
    options.items.map(options.unitOf),
    options.nowIso(),
  );
  const breaker = createDeconAvalancheBreaker();
  const initialCost = options.getCost?.() ?? options.job.cost;
  const remainingBudgetTokens =
    typeof options.job.budget.totalTokens === 'number'
      ? Math.max(0, options.job.budget.totalTokens - initialCost.totalTokens)
      : null;
  const estSample =
    options.items.length > 0 && options.estUnitTokens
      ? options.estUnitTokens(options.items[0]!)
      : undefined;
  const initialConcurrency = resolveEffectiveDeconConcurrency({
    requested: options.job.concurrency,
    slot: options.slot,
    isAcp: options.isAcp,
    protocol: options.protocol,
    providerUrl: options.providerUrl,
    isLocalLoopback: options.isLocalLoopback,
    remainingBudgetTokens,
    estUnitTokens: estSample,
  });
  const budgetGate = new DeconBudgetReservationGate(options.job.budget, initialCost);
  const checkBoundary = options.checkBoundary ?? (() => checkDeconRunBoundary(options.jobId));

  let skippedErrors = 0;
  let cappedMessage: string | null = null;
  let avalancheReason: string | null = null;
  let fatalMessage: string | null = null;
  let fatalCause: unknown;
  let sentinelBoundary: DeconBoundaryStop | null = null;
  let sentinelAborted = false;

  const execOne = async (
    item: TItem,
    index: number,
    ctx: DeconUnitExecContext,
  ): Promise<DeconRetryOutcome<TResult>> => {
    const est = options.estUnitTokens ? Math.max(0, options.estUnitTokens(item)) : 0;
    const reserved =
      est > 0 ? budgetGate.tryReserve(options.pass, est) : { ok: true as const, token: -1 };
    if (!reserved.ok) {
      const prefix = options.labelOf
        ? options.labelOf(item)
        : `${options.pass} ${options.unitOf(item)}`;
      return { kind: 'capped' as const, note: `${prefix}预算超限（${reserved.note}）` };
    }
    try {
      options.notify?.({
        jobId: options.jobId,
        status: 'running',
        pass: options.pass,
        unit: options.unitOf(item),
      });
      return await runDeconUnitWithRetry<TResult>({
        signal: ctx.signal,
        checkBoundary,
        notifyRateLimit: ctx.notifyRateLimit,
        sleepMs: options.sleepMs,
        randomFn: options.randomFn,
        runAttempt: (attempt, info) =>
          options.executeAttempt(item, index, attempt, { corrective: info.corrective, ctx }),
      });
    } finally {
      if (reserved.token !== -1) budgetGate.settle(reserved.token, options.getCost?.());
    }
  };

  const applyOutcome = async (
    item: TItem,
    outcome: DeconRetryOutcome<TResult>,
    index: number,
  ): Promise<DeconBatchStopSentinel | null> => {
    const unit = options.unitOf(item);
    if (outcome.kind === 'ok') {
      await options.commitOk(item, outcome.value, index);
      options.notify?.({ jobId: options.jobId, status: 'running', pass: options.pass, unit });
      breaker.recordSuccess();
      return null;
    }
    if (outcome.kind === 'skip') {
      skipDeconUnitWithError(
        options.jobId,
        options.pass,
        unit,
        outcome.classified.kind,
        outcome.classified.sanitizedNote,
        options.nowIso(),
      );
      options.notify?.({ jobId: options.jobId, status: 'running', pass: options.pass, unit });
      skippedErrors += 1;
      options.onSkip?.(item, outcome.classified, index);
      const snap = breaker.recordSkippedError(outcome.classified.kind);
      if (snap.tripped) {
        const reason = snap.reason ?? '连续错误过多，已自动暂停以防雪崩';
        pauseDeconJobOnAvalanche(options.jobId, reason, options.nowIso());
        avalancheReason = reason;
        return new DeconBatchStopSentinel('avalanche', reason);
      }
      return null;
    }
    if (outcome.kind === 'capped') {
      options.onCapped?.(item, outcome.note, index);
      cappedMessage = outcome.note;
      return new DeconBatchStopSentinel('capped', outcome.note);
    }
    if (outcome.kind === 'fatal') {
      const prefix = options.labelOf ? options.labelOf(item) : `${options.pass} ${unit}`;
      const baseNote = outcome.classified.sanitizedNote;
      fatalMessage = baseNote.includes(prefix) ? baseNote : `${prefix}失败：${baseNote}`;
      fatalCause = outcome.error;
      return new DeconBatchStopSentinel('fatal', fatalMessage, outcome.error);
    }
    sentinelBoundary = outcome.stoppedByBoundary;
    sentinelAborted = outcome.aborted;
    return new DeconBatchStopSentinel(
      'stopped',
      'stopped',
      undefined,
      outcome.stoppedByBoundary,
      outcome.aborted,
    );
  };

  if (initialConcurrency === 1) {
    let completedCount = 0;
    const noopCtx: DeconUnitExecContext = {
      signal: options.signal ?? new AbortController().signal,
      notifyRateLimit: () => {},
    };
    for (let index = 0; index < options.items.length; index += 1) {
      const preStop = checkBoundary();
      if (preStop !== null) {
        sentinelBoundary = preStop;
        break;
      }
      if (options.signal?.aborted) {
        sentinelAborted = true;
        break;
      }
      const outcome = await execOne(options.items[index]!, index, noopCtx);
      const stop = await applyOutcome(options.items[index]!, outcome, index);
      if (outcome.kind === 'ok' || outcome.kind === 'skip') completedCount += 1;
      if (stop !== null) break;
    }
    return {
      completedCount,
      skippedErrors,
      stoppedByBoundary: avalancheReason !== null ? { status: 'paused' } : sentinelBoundary,
      cappedMessage,
      avalancheReason,
      fatalError: fatalCause,
      fatalMessage,
      aborted: sentinelAborted,
      finalConcurrency: 1,
      breakerSnapshot: breaker.getSnapshot(),
    };
  }

  const poolOutcome = await runWindowedDeconUnits<TItem, DeconRetryOutcome<TResult>>({
    items: options.items,
    initialConcurrency,
    maxBufferFactor: options.maxBufferFactor ?? 2,
    serialRootAdmission: options.serialRootAdmission ?? true,
    signal: options.signal,
    checkBoundary,
    onRateLimit: options.onRateLimit,
    executeUnit: execOne,
    commitInOrder: async (item, outcome, index) => {
      const stop = await applyOutcome(item, outcome, index);
      if (stop !== null) throw stop;
    },
  });

  const externalFatal =
    poolOutcome.fatalError instanceof DeconBatchStopSentinel ? undefined : poolOutcome.fatalError;
  const resolvedBoundary = poolOutcome.stoppedByBoundary ?? sentinelBoundary;
  return {
    completedCount: poolOutcome.completedCount,
    skippedErrors,
    stoppedByBoundary: avalancheReason !== null ? { status: 'paused' } : resolvedBoundary,
    cappedMessage,
    avalancheReason,
    fatalError: fatalCause ?? externalFatal,
    fatalMessage:
      fatalMessage ??
      (externalFatal instanceof Error
        ? externalFatal.message
        : externalFatal !== undefined
          ? String(externalFatal)
          : null),
    aborted: poolOutcome.aborted || sentinelAborted,
    finalConcurrency: poolOutcome.finalConcurrency,
    breakerSnapshot: breaker.getSnapshot(),
  };
}
