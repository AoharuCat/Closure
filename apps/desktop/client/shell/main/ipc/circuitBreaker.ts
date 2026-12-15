/**
 * C3.2 W1 + Wave 18A — per-(keyId, modelId) circuit breaker with half-open single-probe mutex lock.
 *
 * 两层结构：
 *  - 纯函数族（breakerVerdict / recordEligibleFailure / recordSuccess / tryAcquireHalfOpenProbe /
 *    classifyFailureKind）：无副作用、now 显式入参，全态迁移单测直测。
 *  - 进程内有状态薄层（verdictFor / acquireAttemptFor / releaseProbe / releaseProbeFor /
 *    recordFailureFor / recordSuccessFor）：模块级 Map 键控 `${keyId}::${modelId}`，
 *    由网关（modelGatewayIpc）与深度推演非 API 通道（modelDriver）共用，严禁另建第二熔断器。
 *
 * 状态机：
 *   closed --(滚动窗内 eligible 失败达阈值)--> open --(冷却期满)--> half-open
 *   half-open 仅放行 1 个持锁探针（probing=true, probeEpoch=N）；探针在途期间其余并发请求
 *     一律返回 open(probeInFlight=true) 快速熔断，彻底防多节点/多卡片雪崩打死刚恢复的线路。
 *   half-open 探针成功 --> releaseProbe(key, epoch, true) --> closed（清空）
 *   half-open 探针瞬态失败 --> releaseProbe(key, epoch, false) --> open（直接重开 openedAt=now）
 *   half-open 探针确定性错误/取消/异常中断 --> releaseProbe(key, epoch, 'abort') --> 仅释锁不污染
 */

/** 滚动窗宽（eligible 失败时间戳只在此窗内累计）。 */
export const BREAKER_WINDOW_MS = 60_000;
/** 窗内 eligible 失败达到该数 → open。 */
export const BREAKER_THRESHOLD = 5;
/** open 冷却时长；期满后下一调用作为 half-open 单探针放行。 */
export const BREAKER_COOLDOWN_MS = 60_000;
/** 半开单探针在途期间返回给并发拒绝方的最小参考等待毫秒数。 */
export const BREAKER_PROBE_WAIT_HINT_MS = 1_000;

/** One identity's breaker state (per-(keyId, modelId)). */
export type BreakerState = {
  /** closed 态滚动窗内的 eligible 失败 epoch ms；open 期恒空。 */
  failures: number[];
  /** 有值 = open/half-open 期（openedAt = 开断/最近一次重开时刻）。 */
  openedAt?: number;
  /** Wave 18A: true while a single half-open probe request holds the recovery lock. */
  probing?: boolean;
  /** Wave 18A: monotonic epoch identifying the current half-open probe holder. */
  probeEpoch?: number;
};

export type BreakerVerdict =
  | { kind: 'closed' }
  | { kind: 'open'; cooldownLeftMs: number; probeInFlight?: boolean }
  | { kind: 'half-open'; probeEpoch?: number };

export type FailureKind = 'deterministic' | 'transient' | 'abort';

export interface FailureKindClassification {
  readonly kind: FailureKind;
  readonly reason: string;
  readonly retryable: boolean;
  readonly affectsBreaker: boolean;
}

const DETERMINISTIC_HTTP_STATUSES = new Set([400, 401, 402, 403, 404, 422]);
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

const ABORT_PATTERN = /\babort(?:ed|error)?\b|cancelled by user|operation was aborted/i;
const DETERMINISTIC_NAME_RE =
  /^(?:ProtocolCapabilityError|ProtocolNotImplementedError|ProtocolValidationError|ProtocolContextOverflowError|ZodError|CircuitOpenError)$/;
const DETERMINISTIC_MSG_RE =
  /\b(?:invalid[_ -]?api[_ -]?key|invalid[_ -]?key|api[_ -]?key[_ -]?(?:invalid|missing|expired)|unauthorized|authentication[_ -]?failed|forbidden|permission[_ -]?denied|invalid[_ -]?request|bad[_ -]?request|schema[_ -]?(?:error|invalid|mismatch|validation)|validation[_ -]?error|context[_ -]?length[_ -]?exceeded|maximum context length|content[_ -]?filter|safety[_ -]?block|model[_ -]?not[_ -]?found|unsupported[_ -]?model)\b/i;
const TRANSIENT_NAME_RE =
  /^(?:ProtocolTimeoutError|ProtocolNetworkError|ProtocolRateLimitError|ProtocolServerError)$/;
const TRANSIENT_MSG_RE =
  /\b(?:rate[_ -]?limit|too many requests|overloaded|timeout|timed out|etimedout|econnreset|econnrefused|eai_again|enotfound|epipe|socket hang up|fetch failed|network[_ -]?error|bad gateway|service unavailable|gateway timeout|upstream[_ -]?(?:error|unavailable|timeout)|temporarily unavailable)\b/i;

function extractErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const raw = obj.status ?? obj.statusCode ?? obj.response?.status;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599) return raw;
  return undefined;
}

/**
 * Classifies an upstream/runtime error into:
 * - `deterministic` (400/401/403/404/422, invalid_key, schema/validation, context overflow)
 * - `transient` (408/429/5xx, timeout, network/socket reset, overloaded)
 * - `abort` (caller AbortSignal / AbortError)
 */
export function classifyFailureKind(err: unknown): FailureKindClassification {
  const name = err instanceof Error ? err.name : '';
  const code =
    err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const message = err instanceof Error ? err.message : String(err ?? '');
  const combined = `${code} ${message}`;

  if (name === 'AbortError' || code === 'ABORT_ERR' || ABORT_PATTERN.test(combined)) {
    return { kind: 'abort', reason: 'aborted', retryable: false, affectsBreaker: false };
  }
  if (DETERMINISTIC_NAME_RE.test(name)) {
    return { kind: 'deterministic', reason: name, retryable: false, affectsBreaker: false };
  }
  if (TRANSIENT_NAME_RE.test(name)) {
    return { kind: 'transient', reason: name, retryable: true, affectsBreaker: true };
  }

  const explicitStatus = extractErrorStatus(err);
  if (explicitStatus !== undefined) {
    if (DETERMINISTIC_HTTP_STATUSES.has(explicitStatus)) {
      return {
        kind: 'deterministic',
        reason: `http-${explicitStatus}`,
        retryable: false,
        affectsBreaker: false,
      };
    }
    if (
      TRANSIENT_HTTP_STATUSES.has(explicitStatus) ||
      (explicitStatus >= 500 && explicitStatus <= 599)
    ) {
      return {
        kind: 'transient',
        reason: `http-${explicitStatus}`,
        retryable: true,
        affectsBreaker: true,
      };
    }
  }

  if (TRANSIENT_MSG_RE.test(combined)) {
    return {
      kind: 'transient',
      reason: 'transient-network-or-upstream-error',
      retryable: true,
      affectsBreaker: true,
    };
  }

  const statusMatch = combined.match(
    /\b(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s*code)?[:=\s]+|code[:=\s]+)(400|401|402|403|404|408|422|429|500|502|503|504|520|522|524|529)\b/i,
  );
  if (statusMatch) {
    const parsedStatus = Number(statusMatch[1]);
    if (DETERMINISTIC_HTTP_STATUSES.has(parsedStatus)) {
      return {
        kind: 'deterministic',
        reason: `http-${parsedStatus}`,
        retryable: false,
        affectsBreaker: false,
      };
    }
    if (TRANSIENT_HTTP_STATUSES.has(parsedStatus) || (parsedStatus >= 500 && parsedStatus <= 599)) {
      return {
        kind: 'transient',
        reason: `http-${parsedStatus}`,
        retryable: true,
        affectsBreaker: true,
      };
    }
  }

  if (DETERMINISTIC_MSG_RE.test(combined)) {
    return {
      kind: 'deterministic',
      reason: 'deterministic-client-or-schema-error',
      retryable: false,
      affectsBreaker: false,
    };
  }
  if (
    err instanceof SyntaxError ||
    err instanceof ReferenceError ||
    (err instanceof TypeError && !/fetch/i.test(message))
  ) {
    return {
      kind: 'deterministic',
      reason: `local-${name || 'error'}`,
      retryable: false,
      affectsBreaker: false,
    };
  }
  return {
    kind: 'transient',
    reason: 'unknown-upstream-error',
    retryable: true,
    affectsBreaker: true,
  };
}

/**
 * 纯函数判定：closed / open（带剩余冷却或探针在途标志）/ half-open（冷却期满且无在途探针）。
 * CR-11 时钟回拨守卫：now < openedAt 视作冷却已服进 half-open（除非已有单探针持锁）。
 */
export function breakerVerdict(state: BreakerState, now: number): BreakerVerdict {
  if (state.openedAt === undefined) return { kind: 'closed' };
  if (state.probing === true) {
    const remaining =
      now < state.openedAt ? 0 : Math.max(0, BREAKER_COOLDOWN_MS - (now - state.openedAt));
    return {
      kind: 'open',
      cooldownLeftMs: Math.max(BREAKER_PROBE_WAIT_HINT_MS, remaining),
      probeInFlight: true,
    };
  }
  if (now < state.openedAt) return { kind: 'half-open' };
  const elapsed = now - state.openedAt;
  if (elapsed >= BREAKER_COOLDOWN_MS) return { kind: 'half-open' };
  return { kind: 'open', cooldownLeftMs: BREAKER_COOLDOWN_MS - elapsed };
}

/**
 * 纯函数单探针准入：冷却期满后仅放行 1 个探针请求并置位 `probing: true` + `probeEpoch`。
 */
export function tryAcquireHalfOpenProbe(
  state: BreakerState,
  now: number,
  nextEpoch: number,
): {
  readonly admitted: boolean;
  readonly state: BreakerState;
  readonly verdict: BreakerVerdict;
  readonly isProbe: boolean;
  readonly probeEpoch?: number;
} {
  const verdict = breakerVerdict(state, now);
  if (verdict.kind === 'closed') {
    return { admitted: true, state, verdict, isProbe: false };
  }
  if (verdict.kind === 'open') {
    return { admitted: false, state, verdict, isProbe: false };
  }
  const lockedState: BreakerState = {
    failures: state.failures,
    ...(state.openedAt !== undefined ? { openedAt: state.openedAt } : {}),
    probing: true,
    probeEpoch: nextEpoch,
  };
  return {
    admitted: true,
    state: lockedState,
    verdict: { kind: 'half-open', probeEpoch: nextEpoch },
    isProbe: true,
    probeEpoch: nextEpoch,
  };
}

/**
 * One eligible failure's state transition. closed 态：窗内追加 + 超窗裁剪，达阈值 →
 * open（openedAt=now、failures 清空）。open/half-open 期：本次失败就是半开探针失败 →
 * 直接重开（openedAt=now、failures 保持空、探针锁释放）。
 */
export function recordEligibleFailure(state: BreakerState, now: number): BreakerState {
  if (state.openedAt !== undefined) {
    return { failures: [], openedAt: now };
  }
  const windowFloor = now - BREAKER_WINDOW_MS;
  const failures = [...state.failures, now].filter((ts) => ts > windowFloor);
  if (failures.length >= BREAKER_THRESHOLD) {
    return { failures: [], openedAt: now };
  }
  return { failures };
}

/**
 * Success clears everything — closed 态成功是无害 no-op 等价（返回恒等空态），open 期
 * 成功 = 半开探针通过 → 关断并释锁。
 */
export function recordSuccess(_state: BreakerState): BreakerState {
  return { failures: [] };
}

// ── 进程内有状态薄层（网关 & DeepInquiry 共用消费面）────────────────────────────

const BREAKER_STATES = new Map<string, BreakerState>();
let globalProbeEpoch = 0;

export function breakerKey(keyId: string, modelId: string): string {
  return `${keyId}::${modelId}`;
}

/** DI 时钟缝：测试注入可控时钟；undefined 还原墙钟。 */
let clock: () => number = () => Date.now();

/** 测试缝：注入/还原熔断时钟（用例 afterEach 传 undefined 还原）。 */
export function _setBreakerClockForTest(fn: (() => number) | undefined): void {
  clock = fn ?? (() => Date.now());
}

function getState(key: string): BreakerState {
  return BREAKER_STATES.get(key) ?? { failures: [] };
}

/** How a recorded failure changed the identity's breaker (gateway logs 'opened'/'reopened'). */
export type BreakerFailureTransition = 'counted' | 'opened' | 'reopened';

export interface BreakerAttemptAcquisition {
  readonly admitted: boolean;
  readonly key: string;
  readonly verdict: BreakerVerdict;
  readonly isProbe: boolean;
  readonly probeEpoch?: number;
}

/** 网关消费（只读查询）：按 resolved 身份判定（open/探针在途 → open；closed/half-open → 放行）。 */
export function verdictFor(keyId: string, modelId: string): BreakerVerdict {
  return breakerVerdict(getState(breakerKey(keyId, modelId)), clock());
}

/**
 * Wave 18A 单探针原子准入：
 * - `closed` → 直接放行（`isProbe: false`）；
 * - `open` 或已有半开探针在途 → 快速拒绝（`admitted: false`，`verdict.kind === 'open'`）；
 * - `half-open` 且无在途探针 → 原子加锁（`probing: true, probeEpoch`），仅放行本请求；
 *   调用方必须在 `try/finally` 中通过 `releaseProbe(key, epoch, succeeded | 'abort')` 释放锁！
 */
export function acquireAttemptFor(keyId: string, modelId: string): BreakerAttemptAcquisition {
  const key = breakerKey(keyId, modelId);
  const current = getState(key);
  const candidateEpoch = globalProbeEpoch + 1;
  const acquired = tryAcquireHalfOpenProbe(current, clock(), candidateEpoch);
  if (acquired.isProbe) {
    globalProbeEpoch = candidateEpoch;
    BREAKER_STATES.set(key, acquired.state);
  }
  return {
    admitted: acquired.admitted,
    key,
    verdict: acquired.verdict,
    isProbe: acquired.isProbe,
    ...(acquired.probeEpoch !== undefined ? { probeEpoch: acquired.probeEpoch } : {}),
  };
}

/**
 * Wave 18A 释放半开单探针锁（按 `key` + `epoch` 防重入与防陈旧释放）：
 * - `succeeded === true`：探针通过，彻底关闭熔断器（`closed`）；
 * - `succeeded === false`：探针发生瞬态故障，直接重开满额冷却（`reopened`）；
 * - `succeeded === 'abort'`：确定性错误（400/401/403/schema）或主动取消/异常，仅释放探针锁，
 *   不污染熔断器状态，后续请求可重新探针。
 */
export function releaseProbe(
  key: string,
  epoch: number,
  succeeded: boolean | 'abort',
): {
  readonly released: boolean;
  readonly state: BreakerState;
  readonly transition?: BreakerFailureTransition;
} {
  const current = BREAKER_STATES.get(key);
  if (!current || !current.probing || current.probeEpoch !== epoch) {
    return { released: false, state: current ?? { failures: [] } };
  }
  if (succeeded === true) {
    const closed = recordSuccess(current);
    BREAKER_STATES.set(key, closed);
    clearTasksForIdentityPrefix(`${key}::`);
    return { released: true, state: closed };
  }
  if (succeeded === false) {
    const reopened = recordEligibleFailure(current, clock());
    BREAKER_STATES.set(key, reopened);
    return { released: true, state: reopened, transition: 'reopened' };
  }
  const unlocked: BreakerState = {
    failures: current.failures,
    ...(current.openedAt !== undefined ? { openedAt: current.openedAt } : {}),
  };
  BREAKER_STATES.set(key, unlocked);
  return { released: true, state: unlocked };
}

export function releaseProbeFor(
  keyId: string,
  modelId: string,
  epoch: number,
  succeeded: boolean | 'abort',
): ReturnType<typeof releaseProbe> {
  return releaseProbe(breakerKey(keyId, modelId), epoch, succeeded);
}

/**
 * 网关消费：记一次 eligible 失败，返回迁移面（'opened' / 'reopened' / 'counted'）。
 */
export function recordFailureFor(
  keyId: string,
  modelId: string,
): { state: BreakerState; transition: BreakerFailureTransition } {
  const key = breakerKey(keyId, modelId);
  const before = getState(key);
  const wasOpenPeriod = before.openedAt !== undefined;
  const state = recordEligibleFailure(before, clock());
  BREAKER_STATES.set(key, state);
  let transition: BreakerFailureTransition = 'counted';
  if (wasOpenPeriod) transition = 'reopened';
  else if (state.openedAt !== undefined) transition = 'opened';
  return { state, transition };
}

/** 网关消费：成功关断（无表项 = closed 恒等，no-op；open 期成功 = 探针通过）。 */
export function recordSuccessFor(keyId: string, modelId: string): void {
  const key = breakerKey(keyId, modelId);
  clearTasksForIdentityPrefix(`${key}::`);
  if (!BREAKER_STATES.has(key)) return;
  BREAKER_STATES.set(key, recordSuccess(getState(key)));
}

const MAX_BREAKER_TASK_KEYS = 512;
const TASK_FAILURE_TIMESTAMPS = new Map<string, number>();

function clearTasksForIdentityPrefix(prefix: string): void {
  for (const k of TASK_FAILURE_TIMESTAMPS.keys()) {
    if (k.startsWith(prefix)) TASK_FAILURE_TIMESTAMPS.delete(k);
  }
}

export function clearBreakerTaskFor(keyId: string, modelId: string, taskKey?: string): void {
  if (taskKey) TASK_FAILURE_TIMESTAMPS.delete(`${breakerKey(keyId, modelId)}::${taskKey}`);
}

export function recordFailureOnceForTask(
  keyId: string,
  modelId: string,
  taskKey?: string,
): { state: BreakerState; transition: BreakerFailureTransition } {
  if (!taskKey) return recordFailureFor(keyId, modelId);
  const now = clock();
  const dedupe = `${breakerKey(keyId, modelId)}::${taskKey}`;
  const seenAt = TASK_FAILURE_TIMESTAMPS.get(dedupe);
  if (seenAt !== undefined && now - seenAt < BREAKER_WINDOW_MS) {
    return { state: getState(breakerKey(keyId, modelId)), transition: 'counted' };
  }
  for (const [k, ts] of TASK_FAILURE_TIMESTAMPS) {
    if (now - ts >= BREAKER_WINDOW_MS) TASK_FAILURE_TIMESTAMPS.delete(k);
  }
  if (TASK_FAILURE_TIMESTAMPS.size >= MAX_BREAKER_TASK_KEYS) {
    const oldest = TASK_FAILURE_TIMESTAMPS.keys().next().value;
    if (oldest !== undefined) TASK_FAILURE_TIMESTAMPS.delete(oldest);
  }
  TASK_FAILURE_TIMESTAMPS.set(dedupe, now);
  return recordFailureFor(keyId, modelId);
}

/** 测试缝：清空全部熔断态与探针 epoch。 */
export function _resetBreakerForTest(): void {
  BREAKER_STATES.clear();
  TASK_FAILURE_TIMESTAMPS.clear();
  globalProbeEpoch = 0;
}

/** 测试/诊断缝：窥视某身份的当前态。 */
export function peekBreakerState(keyId: string, modelId: string): BreakerState {
  return getState(breakerKey(keyId, modelId));
}
