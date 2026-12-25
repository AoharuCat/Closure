import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  DEFAULT_TRANSIENT_MAX_RETRIES,
  isPolicyRetryableError,
  sleepWithAbort,
  type RetrySleepFn,
} from '@closure/model-protocols';
import { classifyModelRetryReasonCode, type CliTurnCallbacks } from '@closure/shared-contracts';
import { notifyModelRetryEvent } from '@closure/shell-core/model/modelRetryContext';
import {
  ACP_RETRYABLE_SILENT_ERROR_CODES,
  AntigravityAcpSilentError,
  isRetryableAcpSilentError,
  type AcpSilentErrorCode,
  type AcpSilentErrorFailureKind,
} from './antigravityAcpSilentPatterns';

export {
  ACP_RETRYABLE_SILENT_ERROR_CODES,
  AntigravityAcpSilentError,
  isRetryableAcpSilentError,
  type AcpSilentErrorCode,
  type AcpSilentErrorFailureKind,
};

const API_ERROR_TRANSPORT_DISCONNECT_RE =
  /(?:unexpected\s+eof|:\s*eof\b|\beof\s*$|connection\s+reset|broken\s+pipe|stream\s+reading\s+error|socket\s+hang\s+up|premature\s+close|econnreset|etimedout|epipe|econnrefused|econnaborted)/i;

export function isTransportDisconnectApiErrorDetail(detail: string): boolean {
  return API_ERROR_TRANSPORT_DISCONNECT_RE.test(detail);
}

export const DEFAULT_ACP_PRE_PROMPT_RPC_TIMEOUT_MS = 30_000;
export const DEFAULT_ACP_EPOCH_RETRY_DELAYS_MS = [0, 3_000, 5_000, 10_000, 30_000] as const;
export const MAX_COMPACTION_SUMMARY_ATTEMPTS = 3;
export const MAX_COMPACTION_ROLLING_CHUNKS = 96;

export interface CompactionRollingChunkInfo {
  readonly index: number;
  readonly total: number;
}

export async function waitForAcpEpochRetry(options: {
  readonly error: unknown;
  readonly retryIndex: number;
  readonly delaysMs?: readonly number[];
  readonly sleep?: RetrySleepFn;
  readonly signal: AbortSignal;
  readonly modelId: string;
  readonly protocol: string;
  readonly onRetry?: CliTurnCallbacks['onRetry'];
}): Promise<boolean> {
  const schedule = options.delaysMs ?? DEFAULT_ACP_EPOCH_RETRY_DELAYS_MS;
  const maxRetries = Math.min(schedule.length, DEFAULT_ACP_EPOCH_RETRY_DELAYS_MS.length);
  if (
    options.retryIndex > maxRetries ||
    options.signal.aborted ||
    !(isPolicyRetryableError(options.error) || isRetryableAcpSilentError(options.error))
  ) {
    return false;
  }
  const delayMs = Math.max(0, Math.round(schedule[options.retryIndex - 1] ?? 0));
  const retryEvent = {
    attempt: options.retryIndex,
    maxRetries,
    delayMs,
    nextRetryAt: Date.now() + delayMs,
    reasonCode: classifyModelRetryReasonCode(options.error),
    modelId: options.modelId,
    protocol: options.protocol,
  };
  if (options.onRetry) {
    try {
      options.onRetry(retryEvent);
    } catch {}
  } else {
    notifyModelRetryEvent(retryEvent);
  }
  await (options.sleep ?? sleepWithAbort)(delayMs, options.signal);
  options.signal.throwIfAborted();
  return true;
}

export function isAcpPrePromptRpcTimeoutError(error: unknown): boolean {
  return error instanceof AntigravityAcpSilentError && error.stage.startsWith('rpc-timeout-');
}

export function notifyAcpApiErrorAttempt(
  attempt: number,
  detail: string,
  meta: { readonly modelId: string; readonly protocol: string },
  onRetry?: CliTurnCallbacks['onRetry'],
): void {
  const reasonCode = isTransportDisconnectApiErrorDetail(detail)
    ? 'acp-network'
    : classifyModelRetryReasonCode(detail);
  const retryEvent = {
    attempt: Math.max(1, attempt),
    maxRetries: DEFAULT_TRANSIENT_MAX_RETRIES,
    delayMs: 0,
    nextRetryAt: Date.now(),
    reasonCode,
    ...(detail ? { detail: detail.slice(0, 200) } : {}),
    modelId: meta.modelId,
    protocol: meta.protocol,
  };
  if (onRetry) {
    try {
      onRetry(retryEvent);
    } catch {}
    return;
  }
  notifyModelRetryEvent(retryEvent);
}

export async function withAcpPrePromptRpcTimeout<T>(
  stage: 'initialize' | 'open-session' | 'select-model',
  timeoutMs: number,
  baseSignal: AbortSignal,
  fn: (rpcSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  baseSignal.throwIfAborted();
  const timeoutController = new AbortController();
  const timeoutError = new AntigravityAcpSilentError({
    code: 'cli-acp-network-issue',
    failureKind: 'acp-transport',
    stage: `rpc-timeout-${stage}`,
    retryable: true,
    detail: `ACP pre-prompt RPC timed out during ${stage} after ${timeoutMs}ms`,
  });
  const timer = setTimeout(() => {
    timeoutController.abort(timeoutError);
  }, timeoutMs);
  timer.unref?.();
  const rpcSignal = AbortSignal.any([baseSignal, timeoutController.signal]);
  let onRpcAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onRpcAbort = () => reject(rpcSignal.reason ?? timeoutError);
    if (rpcSignal.aborted) onRpcAbort();
    else rpcSignal.addEventListener('abort', onRpcAbort, { once: true });
  });
  try {
    const work = fn(rpcSignal);
    void work.catch(() => {});
    return await Promise.race([work, aborted]);
  } catch (error) {
    if (timeoutController.signal.aborted && !baseSignal.aborted) {
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    rpcSignal.removeEventListener('abort', onRpcAbort);
  }
}

export function parseRollingSummaryChunk(
  raw: unknown,
  onInvalid: () => Error,
): CompactionRollingChunkInfo | undefined {
  if (raw === undefined) return undefined;
  const s = raw as { index?: unknown; total?: unknown } | null;
  if (
    !s ||
    typeof s !== 'object' ||
    Array.isArray(s) ||
    typeof s.index !== 'number' ||
    typeof s.total !== 'number' ||
    !Number.isSafeInteger(s.index) ||
    !Number.isSafeInteger(s.total) ||
    s.total < 2 ||
    s.total > MAX_COMPACTION_ROLLING_CHUNKS ||
    s.index < 0 ||
    s.index >= s.total
  )
    throw onInvalid();
  return { index: s.index, total: s.total };
}

export function isRollingChunkCheckpointValid(
  checkpoint: Record<string, unknown>,
  rollingChunk?: CompactionRollingChunkInfo,
): boolean {
  const idx = checkpoint.chunkIndex,
    total = checkpoint.chunkTotal;
  if (rollingChunk === undefined) return idx === undefined && total === undefined;
  if (rollingChunk.index === 0) {
    return (
      (idx === undefined || idx === 0) && (total === undefined || total === rollingChunk.total)
    );
  }
  return idx === rollingChunk.index && total === rollingChunk.total;
}

export function canAdmitCompactionSummaryAttempt(
  attempt: number | undefined,
  priorSummaryRecords: ReadonlyArray<{
    readonly phase: string;
    readonly failed: boolean;
    readonly committedSummary: boolean;
  }>,
  rollingChunk?: CompactionRollingChunkInfo,
): boolean {
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1) return false;
  if (attempt !== priorSummaryRecords.length + 1) return false;
  if (rollingChunk !== undefined) {
    const { index, total } = rollingChunk;
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(total) ||
      total < 2 ||
      total > MAX_COMPACTION_ROLLING_CHUNKS ||
      index < 0 ||
      index >= total
    )
      return false;
    if (attempt > total * MAX_COMPACTION_SUMMARY_ATTEMPTS) return false;
    if (!priorSummaryRecords.every((r) => r.phase === 'compaction-summary')) return false;
    let trailingFailures = 0;
    for (let i = priorSummaryRecords.length - 1; i >= 0; i -= 1) {
      if (!priorSummaryRecords[i]!.failed) break;
      trailingFailures += 1;
    }
    if (trailingFailures >= MAX_COMPACTION_SUMMARY_ATTEMPTS) return false;
    const completed = priorSummaryRecords.filter((r) => !r.failed);
    return completed.length === index && completed.every((r) => r.committedSummary);
  }
  return (
    attempt <= MAX_COMPACTION_SUMMARY_ATTEMPTS &&
    priorSummaryRecords.every(
      (r) => r.phase === 'compaction-summary' && r.failed && !r.committedSummary,
    )
  );
}

export function resolveRollingSummaryPassportAction(params: {
  readonly hasRollingChunk: boolean;
  readonly isIntermediateChunk: boolean;
  readonly hasSummary: boolean;
  readonly stopReason: string | undefined;
  readonly retryableError: boolean;
  readonly signalAborted: boolean;
  readonly isExternal: boolean;
}): 'record' | 'clear' | 'keep' {
  if (!params.hasRollingChunk) return 'keep';
  if (params.isIntermediateChunk) {
    if (params.hasSummary) return 'record';
    if (params.signalAborted) return 'clear';
    if (params.stopReason === 'error') return params.retryableError ? 'keep' : 'clear';
    if (params.stopReason === 'aborted') return 'keep';
    return params.isExternal ? 'clear' : 'keep';
  }
  if (params.hasSummary) return 'clear';
  if (params.signalAborted) return 'clear';
  if (params.stopReason === 'error') return params.retryableError ? 'keep' : 'clear';
  if (params.stopReason === 'aborted') return 'keep';
  return 'clear';
}

export function findUniqueCompactionStaging<
  T extends { readonly taskId: string; readonly firstKept: string; readonly attemptId?: string },
>(
  compaction: { pending(conversationId: string): readonly T[] } | undefined,
  carrier: { readonly conversationId: string; readonly task: string; readonly firstKept?: string },
  attemptId: string,
): T | undefined {
  const m = compaction
    ?.pending(carrier.conversationId)
    .filter(
      (s) =>
        s.taskId === carrier.task && s.firstKept === carrier.firstKept && s.attemptId === attemptId,
    );
  return m?.length === 1 ? m[0] : undefined;
}

export function createRollingSummaryPassportTracker(
  services: {
    setRollingSummaryChunkPassport(attemptId: string | null, convId: string, taskId?: string): void;
  },
  carrier: { readonly conversationId: string; readonly task: string; readonly firstKept?: string },
  rollingChunk: CompactionRollingChunkInfo | undefined,
  signal: AbortSignal | undefined,
  isTerminalError: (error: unknown) => boolean,
): {
  readonly isIntermediateChunk: boolean;
  sync(attemptId: string, message: AssistantMessage, isExternal: boolean): void;
  clearOnThrow(error: unknown): void;
  assertAdmitted<T extends { readonly taskId: string }>(
    admitted: T | undefined,
    message: AssistantMessage,
    onMissing: (reason: string) => Error,
  ): T;
  clearIfRolling(): void;
} {
  const hasRollingChunk = rollingChunk !== undefined;
  const isIntermediateChunk = hasRollingChunk && rollingChunk.index < rollingChunk.total - 1;
  const clearIfRolling = () => {
    if (hasRollingChunk)
      services.setRollingSummaryChunkPassport(null, carrier.conversationId, carrier.task);
  };
  return {
    isIntermediateChunk,
    sync(attemptId, message, isExternal) {
      const action = resolveRollingSummaryPassportAction({
        hasRollingChunk,
        isIntermediateChunk,
        hasSummary:
          message.stopReason !== 'error' &&
          message.stopReason !== 'aborted' &&
          message.content.some((b) => b.type === 'text' && b.text.trim().length > 0),
        stopReason: message.stopReason,
        retryableError:
          message.stopReason === 'error' &&
          (isRetryableAssistantError(message) || isRetryableAcpSilentError(message.errorMessage)),
        signalAborted: signal?.aborted === true,
        isExternal,
      });
      if (action === 'record')
        services.setRollingSummaryChunkPassport(attemptId, carrier.conversationId, carrier.task);
      else if (action === 'clear')
        services.setRollingSummaryChunkPassport(null, carrier.conversationId, carrier.task);
    },
    clearOnThrow(error) {
      if (hasRollingChunk && (signal?.aborted === true || isTerminalError(error)))
        services.setRollingSummaryChunkPassport(null, carrier.conversationId, carrier.task);
    },
    assertAdmitted(admitted, message, onMissing) {
      if (admitted && admitted.taskId === carrier.task) return admitted;
      clearIfRolling();
      throw onMissing(
        (message.stopReason === 'error' || message.stopReason === 'aborted') && message.errorMessage
          ? message.errorMessage
          : 'external-summary-native-attempt-unavailable',
      );
    },
    clearIfRolling,
  };
}

function queryOne(
  db: { prepare(sql: string): { get(param: unknown): unknown } },
  sql: string,
  param: unknown,
): unknown {
  try {
    return db.prepare(sql).get(param);
  } catch {
    return undefined;
  }
}

export function inspectCompactionTaskSubtask(
  db: { prepare(sql: string): { get(param: unknown): unknown } },
  sessionId: string,
  nativeRef: { readonly taskId?: string; readonly attemptId?: string } | undefined,
  hasCompactionHint: boolean,
): { readonly reason?: string; readonly sawCompactionAttempt: boolean } {
  let taskId = nativeRef?.taskId;
  let sawCompactionAttempt = false;
  if (nativeRef?.attemptId) {
    const att = queryOne(
      db,
      'SELECT task_id, phase FROM closure_pi_attempts WHERE attempt_id = ? LIMIT 1',
      nativeRef.attemptId,
    ) as { task_id?: unknown; phase?: unknown } | undefined;
    if (att?.phase === 'compaction-summary') {
      sawCompactionAttempt = true;
      if (!taskId && att.task_id !== undefined && att.task_id !== null)
        taskId = String(att.task_id);
    }
  }
  const hasManual = () =>
    queryOne(
      db,
      "SELECT 1 FROM closure_pi_manual_compactions WHERE conversation_id = ? AND status = 'running' LIMIT 1",
      sessionId,
    ) !== undefined;
  if (taskId) {
    const numId = parseSafePositiveTaskId(taskId);
    const row =
      numId !== undefined
        ? (queryOne(db, 'SELECT record FROM tasks WHERE id = ? LIMIT 1', numId) as
            | { record?: unknown }
            | undefined)
        : undefined;
    const bg = readCompactionTaskBackgroundFlag(row?.record);
    if (bg === true) return { reason: 'sqlite-compaction:background', sawCompactionAttempt };
    if (bg === false || hasManual()) return { sawCompactionAttempt };
    if (sawCompactionAttempt || hasCompactionHint)
      return { reason: 'sqlite-compaction:unverified', sawCompactionAttempt };
  } else if (sawCompactionAttempt && !hasManual()) {
    return { reason: 'sqlite-compaction:unverified', sawCompactionAttempt };
  }
  return { sawCompactionAttempt };
}

export function parseSafePositiveTaskId(taskId: string | undefined): number | undefined {
  const n = taskId && /^\d+$/.test(taskId) ? Number(taskId) : Number.NaN;
  return Number.isSafeInteger(n) ? n : undefined;
}

export function readCompactionTaskBackgroundFlag(rawRecord: unknown): boolean | undefined {
  if (typeof rawRecord !== 'string') return undefined;
  try {
    const rec: unknown = JSON.parse(rawRecord);
    const bg =
      rec !== null && typeof rec === 'object' && !Array.isArray(rec)
        ? (rec as { background?: unknown }).background
        : undefined;
    return typeof bg === 'boolean' ? bg : undefined;
  } catch {
    return undefined;
  }
}

const parkedWarmAffinityByPool = new WeakMap<object, Set<string>>();
export function recordParkedWarmSessionAffinity(pool: object, affinityKey: string): void {
  const set = parkedWarmAffinityByPool.get(pool) ?? new Set<string>();
  set.add(affinityKey);
  parkedWarmAffinityByPool.set(pool, set);
}
export function clearParkedWarmSessionAffinity(pool: object, affinityKey: string): void {
  parkedWarmAffinityByPool.get(pool)?.delete(affinityKey);
}
export function hasParkedWarmSessionAffinity(
  pool: { readonly size: number },
  affinityKey: string,
): boolean {
  if (pool.size <= 0) {
    parkedWarmAffinityByPool.delete(pool);
    return false;
  }
  return parkedWarmAffinityByPool.get(pool)?.has(affinityKey) === true;
}
export async function evictParkedWarmSession(
  pool: object,
  sessionPool: { evict(affinityKey: string, reason?: unknown): Promise<void> },
  affinityKey: string,
  reason: Error,
): Promise<void> {
  clearParkedWarmSessionAffinity(pool, affinityKey);
  await sessionPool.evict(affinityKey, reason);
}
const ACP_UPSTREAM_OVERFLOW_RE =
  /cli-acp-input-transfer-unqualified|request[_ -]?too[_ -]?large|payload[_ -]?too[_ -]?large|prompt\s+(?:is\s+)?too\s+(?:long|large)|input\s+(?:is\s+)?too\s+(?:long|large)|context[_ -]?(?:length|window)[_ -]?exceeded|maximum\s+context\s+length|exceeds?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:context|token|input|payload|request)\s+(?:length|limit|size|window)/i;
export function isAcpSeedUpstreamOverflowError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  if (
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'cli-acp-input-transfer-unqualified'
  )
    return true;
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message ?? '')
        : String(error);
  return ACP_UPSTREAM_OVERFLOW_RE.test(msg);
}
