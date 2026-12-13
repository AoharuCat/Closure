import {
  ACP_TOOL_EXECUTION_ALS,
  classifyAcpTurnPriority,
  enterAcpParentToolWait,
  normalizeAcpPathKey,
  resetAcpPriorityClassifierForTest,
  type AcpToolExecutionContext,
  type AcpTurnClassification,
  type AcpTurnPriority,
  type ClassifiableAcpTurnInput,
} from './antigravityAcpPriority';
import {
  ACP_CONSERVATIVE_LAUNCH_JITTER_MAX_MS,
  ACP_CONSERVATIVE_LAUNCH_JITTER_MIN_MS,
  ACP_CONSERVATIVE_MAX_CONCURRENT,
  ACP_CONSERVATIVE_MAX_SUBAGENT_BACKGROUND_SLOTS,
  ACP_MAX_CONCURRENT,
  ACP_MAX_SUBAGENT_BACKGROUND_SLOTS,
  ACP_NORMAL_LAUNCH_JITTER_MAX_MS,
  ACP_NORMAL_LAUNCH_JITTER_MIN_MS,
  ACP_RISK_COOLDOWN_DEFAULT_MS,
  ACP_RISK_COOLDOWN_MAX_MS,
  ACP_THROTTLED_LAUNCH_JITTER_MAX_MS,
  ACP_THROTTLED_LAUNCH_JITTER_MIN_MS,
  extractRetryAfterMs,
  isUpstreamRiskControlError,
  resetAgyAcpQuotaPolicyCacheForTest,
  resolveAcpConcurrencyPolicy,
  subscribeAgyAcpQuotaPolicyChange,
  type AcpConcurrencyPolicyProfile,
} from './antigravityAcpQuotaPolicy';

export {
  ACP_CONSERVATIVE_LAUNCH_JITTER_MAX_MS,
  ACP_CONSERVATIVE_LAUNCH_JITTER_MIN_MS,
  ACP_CONSERVATIVE_MAX_CONCURRENT,
  ACP_CONSERVATIVE_MAX_SUBAGENT_BACKGROUND_SLOTS,
  ACP_MAX_CONCURRENT,
  ACP_MAX_SUBAGENT_BACKGROUND_SLOTS,
  ACP_NORMAL_LAUNCH_JITTER_MAX_MS,
  ACP_NORMAL_LAUNCH_JITTER_MIN_MS,
  ACP_RISK_COOLDOWN_DEFAULT_MS,
  ACP_RISK_COOLDOWN_MAX_MS,
  ACP_THROTTLED_LAUNCH_JITTER_MAX_MS,
  ACP_THROTTLED_LAUNCH_JITTER_MIN_MS,
  extractRetryAfterMs,
  isUpstreamRiskControlError,
  type AcpConcurrencyPolicyProfile,
};

export {
  ACP_TOOL_EXECUTION_ALS,
  classifyAcpTurnPriority,
  enterAcpParentToolWait,
  type AcpToolExecutionContext,
  type AcpTurnClassification,
  type AcpTurnPriority,
  type ClassifiableAcpTurnInput,
};

export const ACP_MAX_ESCAPE_SLOTS = 1;
export const ACP_MAX_PHYSICAL_ACTIVE_SLOTS = 8;
export const ACP_SHORT_COMPLETION_THRESHOLD_MS = 10_000;
export const ACP_THERMAL_WINDOW_MS = 60_000;
export const ACP_SHORT_COMPLETION_SOFT_LIMIT = 12;

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('ACP scheduler aborted', 'AbortError'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timerRef: { current?: ReturnType<typeof setTimeout> } = {};
    const onAbort = () => {
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
      reject(signal?.reason ?? new DOMException('ACP scheduler aborted', 'AbortError'));
    };
    timerRef.current = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timerRef.current.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface AcpSlotLease {
  readonly priority: AcpTurnPriority;
  readonly isEscapeSlot: boolean;
  enterToolWait(): () => void;
  release(): void;
}

export interface AcpSlotQueueInfo {
  readonly queuePosition: number;
  readonly activeHolders: number;
  readonly slotLimit: number;
}

export interface AcpSlotAcquireInput {
  readonly priority: AcpTurnPriority;
  readonly depth?: number;
  readonly signal?: AbortSignal;
  readonly onQueued?: (info: AcpSlotQueueInfo) => void;
}

export interface AcpSchedulerSnapshot {
  readonly effectiveCap: number;
  readonly p2Cap: number;
  readonly activeTotal: number;
  readonly activeP0: number;
  readonly activeP1: number;
  readonly activeP2: number;
  readonly activeEscapeSlots: number;
  readonly waitingToolSlots: number;
  readonly queuedP0: number;
  readonly queuedP1: number;
  readonly queuedP2: number;
  readonly cooldownUntilMs: number;
  readonly cleanStreak: number;
  readonly recentShortCompletions: number;
}

export interface AcpAdaptiveConcurrencyGateOptions {
  readonly now?: () => number;
  readonly random?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly hasExternalWaitingParent?: () => boolean;
  readonly concurrencyPolicy?: () => AcpConcurrencyPolicyProfile;
}

interface InternalActiveLease {
  readonly priority: AcpTurnPriority;
  readonly depth: number;
  escape: boolean;
  inFlightTools: number;
  released: boolean;
}

interface QueuedWaiter {
  readonly priority: AcpTurnPriority;
  readonly depth: number;
  readonly signal?: AbortSignal;
  settled: boolean;
  resolve(lease: AcpSlotLease): void;
  reject(error: unknown): void;
  cleanup(): void;
}

/**
 * Per-account (`canonicalSourceGeminiDir`) 4-slot adaptive concurrency scheduler:
 * - Normal cap `4`, subagent/background cap `3` (always preserving >=1 warm slot for `P1`).
 * - `+1` bounded `P0` deadlock escape slot (`activeTotal <= effectiveCap + 1 <= 5`) when all
 *   regular slots are full and at least one parent turn is blocked in `inFlightTools > 0`.
 * - Staggered launch pacer (`[650, 1400]ms` normal concurrent jitter, `0ms` idle; thermal
 *   throttle up to `[2500, 4500]ms` when >12 short `<10s` completions occur in 60s).
 * - Upstream `429`/`GOAWAY` AIMD (`4 -> 1` with `90s` cooldown, then `1 -> 2 -> 4`).
 */
export class AcpAdaptiveConcurrencyGate {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly hasExternalWaitingParent: () => boolean;
  private readonly readPolicy: () => AcpConcurrencyPolicyProfile;

  private aimdCap = ACP_MAX_CONCURRENT;
  private cooldownUntilMs = 0;
  private cleanStreak = 0;

  private readonly activeLeases = new Set<InternalActiveLease>();
  private readonly queueP0: QueuedWaiter[] = [];
  private readonly queueP1: QueuedWaiter[] = [];
  private readonly queueP2: QueuedWaiter[] = [];

  private pacerTail: Promise<void> = Promise.resolve();
  private lastLaunchAtMs?: number;
  private readonly recentLaunchesMs: number[] = [];
  private readonly recentShortCompletionsMs: number[] = [];

  constructor(options: AcpAdaptiveConcurrencyGateOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.sleep = options.sleep ?? defaultAbortableSleep;
    this.hasExternalWaitingParent = options.hasExternalWaitingParent ?? (() => false);
    this.readPolicy = options.concurrencyPolicy ?? (() => resolveAcpConcurrencyPolicy());
  }

  private getEffectiveCap(policy = this.readPolicy()): number {
    return Math.min(this.aimdCap, policy.maxConcurrent);
  }

  private countActive(predicate: (lease: InternalActiveLease) => boolean): number {
    let count = 0;
    for (const lease of this.activeLeases) {
      if (predicate(lease)) count++;
    }
    return count;
  }

  private computeP2Cap(policy = this.readPolicy()): number {
    const effectiveCap = this.getEffectiveCap(policy);
    if (effectiveCap >= 2) {
      return Math.min(policy.maxSubagentBackgroundSlots, effectiveCap - 1);
    }
    const p1ActiveOrQueued =
      this.countActive((l) => l.priority === 'P1') > 0 ||
      this.queueP1.length > 0 ||
      this.queueP0.length > 0;
    return p1ActiveOrQueued ? 0 : 1;
  }

  private hasAnyWaitingParent(): boolean {
    return this.countActive((l) => l.inFlightTools > 0) > 0 || this.hasExternalWaitingParent();
  }

  private tryGrantImmediate(priority: AcpTurnPriority, depth = 0): AcpSlotLease | undefined {
    const policy = this.readPolicy();
    const effectiveCap = this.getEffectiveCap(policy);
    const activeTotal = this.activeLeases.size;
    const activeEscape = this.countActive((l) => l.escape);

    if (priority === 'P0') {
      if (activeTotal < effectiveCap) {
        return this.createLease('P0', false, depth);
      }
      if (
        activeTotal < effectiveCap + ACP_MAX_ESCAPE_SLOTS &&
        activeEscape < ACP_MAX_ESCAPE_SLOTS &&
        this.hasAnyWaitingParent()
      ) {
        return this.createLease('P0', true, depth);
      }
      if (
        activeTotal > 0 &&
        activeTotal < ACP_MAX_PHYSICAL_ACTIVE_SLOTS &&
        this.countActive((l) => l.inFlightTools > 0) === activeTotal
      ) {
        let maxActiveDepth = -1;
        for (const lease of this.activeLeases) {
          if (lease.depth > maxActiveDepth) maxActiveDepth = lease.depth;
        }
        if (depth > maxActiveDepth) {
          return this.createLease('P0', true, depth);
        }
      }
      return undefined;
    }

    if (priority === 'P1') {
      if (activeTotal < effectiveCap && this.queueP0.length === 0) {
        return this.createLease('P1', false, depth);
      }
      if (
        effectiveCap === 1 &&
        this.queueP0.length === 0 &&
        activeEscape < ACP_MAX_ESCAPE_SLOTS &&
        activeTotal < effectiveCap + ACP_MAX_ESCAPE_SLOTS &&
        this.countActive((l) => l.priority === 'P1') === 0 &&
        this.countActive((l) => l.priority === 'P2') > 0
      ) {
        return this.createLease('P1', true, depth);
      }
      return undefined;
    }

    // P2: must respect both effectiveCap and p2Cap, and never jump ahead of queued P0/P1.
    const p2Cap = this.computeP2Cap(policy);
    const activeP2 = this.countActive((l) => l.priority === 'P2');
    if (
      activeTotal < effectiveCap &&
      activeP2 < p2Cap &&
      this.queueP0.length === 0 &&
      this.queueP1.length === 0
    ) {
      return this.createLease('P2', false, depth);
    }
    return undefined;
  }

  private createLease(priority: AcpTurnPriority, escape: boolean, depth = 0): AcpSlotLease {
    const state: InternalActiveLease = {
      priority,
      depth,
      escape,
      inFlightTools: 0,
      released: false,
    };
    this.activeLeases.add(state);
    return {
      priority,
      get isEscapeSlot() {
        return state.escape;
      },
      enterToolWait: () => {
        if (state.released) return () => {};
        state.inFlightTools++;
        this.drainQueues();
        let exited = false;
        return () => {
          if (exited || state.released) return;
          exited = true;
          state.inFlightTools = Math.max(0, state.inFlightTools - 1);
        };
      },
      release: () => {
        if (state.released) return;
        state.released = true;
        state.inFlightTools = 0;
        this.activeLeases.delete(state);
        this.rebalanceEscapeLease();
        this.drainQueues();
      },
    };
  }

  private rebalanceEscapeLease(): void {
    const effectiveCap = this.getEffectiveCap();
    let regularCount = this.countActive((l) => !l.escape);
    for (const lease of this.activeLeases) {
      if (regularCount >= effectiveCap) break;
      if (lease.escape) {
        lease.escape = false;
        regularCount++;
      }
    }
  }

  private queueFor(priority: AcpTurnPriority): QueuedWaiter[] {
    if (priority === 'P0') return this.queueP0;
    if (priority === 'P1') return this.queueP1;
    return this.queueP2;
  }

  private drainQueues(): void {
    while (true) {
      let progressed = false;
      for (const queue of [this.queueP0, this.queueP1, this.queueP2]) {
        while (queue.length > 0 && queue[0]!.settled) {
          queue.shift();
        }
        const head = queue[0];
        if (!head) continue;
        if (head.signal?.aborted) {
          queue.shift();
          head.settled = true;
          head.cleanup();
          head.reject(
            head.signal.reason ?? new DOMException('ACP slot wait aborted', 'AbortError'),
          );
          progressed = true;
          break;
        }
        const lease = this.tryGrantImmediate(head.priority, head.depth);
        if (lease) {
          queue.shift();
          head.settled = true;
          head.cleanup();
          head.resolve(lease);
          progressed = true;
          break;
        }
      }
      if (!progressed) break;
    }
  }

  async acquireSlot(input: AcpSlotAcquireInput): Promise<AcpSlotLease> {
    if (input.signal?.aborted) {
      throw input.signal.reason ?? new DOMException('ACP slot wait aborted', 'AbortError');
    }
    const depth = input.depth ?? 0;
    const blockedByQueuedP0 =
      input.priority === 'P0' && this.queueP0.length > 0 && this.queueP0[0]!.depth >= depth;
    if (!blockedByQueuedP0) {
      const immediate = this.tryGrantImmediate(input.priority, depth);
      if (immediate) return immediate;
    }

    return new Promise<AcpSlotLease>((resolve, reject) => {
      const queue = this.queueFor(input.priority);
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        waiter.cleanup();
        reject(input.signal?.reason ?? new DOMException('ACP slot wait aborted', 'AbortError'));
        this.drainQueues();
      };
      const waiter: QueuedWaiter = {
        priority: input.priority,
        depth,
        signal: input.signal,
        settled: false,
        resolve,
        reject,
        cleanup: () => {
          input.signal?.removeEventListener('abort', onAbort);
        },
      };
      input.signal?.addEventListener('abort', onAbort, { once: true });
      let queueIndex = queue.length;
      if (waiter.priority === 'P0') {
        const insertAt = queue.findIndex((existing) => existing.depth < waiter.depth);
        if (insertAt >= 0) {
          queue.splice(insertAt, 0, waiter);
          queueIndex = insertAt;
        } else {
          queue.push(waiter);
        }
      } else {
        queue.push(waiter);
      }
      if (input.onQueued) {
        const ahead =
          waiter.priority === 'P0'
            ? queueIndex
            : waiter.priority === 'P1'
              ? this.queueP0.length + queueIndex
              : this.queueP0.length + this.queueP1.length + queueIndex;
        try {
          input.onQueued({
            queuePosition: ahead + 1,
            activeHolders: this.activeLeases.size,
            slotLimit: this.getEffectiveCap(),
          });
        } catch {}
      }
    });
  }

  private pruneSlidingWindows(nowMs: number): void {
    const cutoff = nowMs - ACP_THERMAL_WINDOW_MS;
    while (
      this.recentShortCompletionsMs.length > 0 &&
      this.recentShortCompletionsMs[0]! <= cutoff
    ) {
      this.recentShortCompletionsMs.shift();
    }
    while (this.recentLaunchesMs.length > 0 && this.recentLaunchesMs[0]! <= cutoff) {
      this.recentLaunchesMs.shift();
    }
  }

  computeLaunchJitterRangeMs(nowMs = this.now()): readonly [number, number] {
    const policy = this.readPolicy();
    this.pruneSlidingWindows(nowMs);
    if (nowMs < this.cooldownUntilMs) {
      return [policy.throttledLaunchJitterMinMs, policy.throttledLaunchJitterMaxMs];
    }
    const shortCount = this.recentShortCompletionsMs.length;
    if (shortCount <= ACP_SHORT_COMPLETION_SOFT_LIMIT) {
      return [policy.normalLaunchJitterMinMs, policy.normalLaunchJitterMaxMs];
    }
    const scale = Math.min(1, (shortCount - ACP_SHORT_COMPLETION_SOFT_LIMIT) / 8);
    const minMs = Math.round(
      policy.normalLaunchJitterMinMs +
        (policy.throttledLaunchJitterMinMs - policy.normalLaunchJitterMinMs) * scale,
    );
    const maxMs = Math.round(
      policy.normalLaunchJitterMaxMs +
        (policy.throttledLaunchJitterMaxMs - policy.normalLaunchJitterMaxMs) * scale,
    );
    return [minMs, maxMs];
  }

  private sampleJitterMs(minMs: number, maxMs: number): number {
    if (maxMs <= minMs) return minMs;
    const r = Math.min(0.999999999, Math.max(0, this.random()));
    return minMs + Math.floor(r * (maxMs - minMs + 1));
  }

  async acquireLaunchWindow(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('ACP launch window aborted', 'AbortError');
    }

    let releaseTurn!: () => void;
    const previous = this.pacerTail;
    this.pacerTail = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    // Wait for prior pacer turns unless THIS caller aborts first.
    let onEarlyAbort: (() => void) | undefined;
    try {
      await Promise.race([
        previous,
        new Promise<never>((_resolve, reject) => {
          if (!signal) return;
          onEarlyAbort = () =>
            reject(signal.reason ?? new DOMException('ACP launch window aborted', 'AbortError'));
          if (signal.aborted) onEarlyAbort();
          else signal.addEventListener('abort', onEarlyAbort, { once: true });
        }),
      ]);
    } catch (error) {
      // Pass baton along when previous eventually finishes so subsequent callers stay serialized.
      void previous.finally(() => releaseTurn());
      throw error;
    } finally {
      if (onEarlyAbort && signal) signal.removeEventListener('abort', onEarlyAbort);
    }

    try {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('ACP launch window aborted', 'AbortError');
      }
      const enterMs = this.now();
      const [minMs, maxMs] = this.computeLaunchJitterRangeMs(enterMs);
      if (this.lastLaunchAtMs !== undefined) {
        const targetGapMs = this.sampleJitterMs(minMs, maxMs);
        const elapsedMs = enterMs - this.lastLaunchAtMs;
        const waitMs = targetGapMs - elapsedMs;
        if (waitMs > 0) {
          await this.sleep(waitMs, signal);
        }
      }
      const launchedMs = this.now();
      this.lastLaunchAtMs = launchedMs;
      this.pruneSlidingWindows(launchedMs);
      this.recentLaunchesMs.push(launchedMs);
    } finally {
      releaseTurn();
    }
  }

  recordSuccess(durationMs: number): void {
    const nowMs = this.now();
    this.pruneSlidingWindows(nowMs);
    if (durationMs >= 0 && durationMs < ACP_SHORT_COMPLETION_THRESHOLD_MS) {
      this.recentShortCompletionsMs.push(nowMs);
    }
    if (this.aimdCap < ACP_MAX_CONCURRENT && nowMs >= this.cooldownUntilMs) {
      this.cleanStreak++;
      if (this.aimdCap === 1 && this.cleanStreak >= 2) {
        this.aimdCap = 2;
        this.cleanStreak = 0;
        this.rebalanceEscapeLease();
        this.drainQueues();
      } else if (this.aimdCap === 2 && this.cleanStreak >= 4) {
        this.aimdCap = ACP_MAX_CONCURRENT;
        this.cleanStreak = 0;
        this.rebalanceEscapeLease();
        this.drainQueues();
      }
    }
  }

  recordFailure(error: unknown): boolean {
    if (!isUpstreamRiskControlError(error)) return false;
    const nowMs = this.now();
    const cooldownMs = extractRetryAfterMs(error);
    this.aimdCap = 1;
    this.cleanStreak = 0;
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + cooldownMs);
    return true;
  }

  refreshPolicy(): void {
    this.rebalanceEscapeLease();
    this.drainQueues();
  }

  snapshot(): AcpSchedulerSnapshot {
    const policy = this.readPolicy();
    const nowMs = this.now();
    this.pruneSlidingWindows(nowMs);
    return {
      effectiveCap: this.getEffectiveCap(policy),
      p2Cap: this.computeP2Cap(policy),
      activeTotal: this.activeLeases.size,
      activeP0: this.countActive((l) => l.priority === 'P0'),
      activeP1: this.countActive((l) => l.priority === 'P1'),
      activeP2: this.countActive((l) => l.priority === 'P2'),
      activeEscapeSlots: this.countActive((l) => l.escape),
      waitingToolSlots: this.countActive((l) => l.inFlightTools > 0),
      queuedP0: this.queueP0.length,
      queuedP1: this.queueP1.length,
      queuedP2: this.queueP2.length,
      cooldownUntilMs: this.cooldownUntilMs,
      cleanStreak: this.cleanStreak,
      recentShortCompletions: this.recentShortCompletionsMs.length,
    };
  }
}

const gatesByAccountKey = new Map<string, AcpAdaptiveConcurrencyGate>();
subscribeAgyAcpQuotaPolicyChange(() => {
  for (const gate of gatesByAccountKey.values()) gate.refreshPolicy();
});

export function getAcpConcurrencyGateForAccount(
  accountKey: string,
  options?: AcpAdaptiveConcurrencyGateOptions,
): AcpAdaptiveConcurrencyGate {
  const normalized = normalizeAcpPathKey(accountKey);
  let gate = gatesByAccountKey.get(normalized);
  if (!gate) {
    gate = new AcpAdaptiveConcurrencyGate(options);
    gatesByAccountKey.set(normalized, gate);
  }
  return gate;
}

export function resetAcpSchedulersForTest(): void {
  gatesByAccountKey.clear();
  resetAcpPriorityClassifierForTest();
  resetAgyAcpQuotaPolicyCacheForTest();
}
