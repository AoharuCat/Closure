import {
  DECON_DEFAULT_CONCURRENCY,
  DECON_MAX_CONCURRENCY,
  DECON_MIN_CONCURRENCY,
  isCliProtocol,
  isLoopbackEndpoint,
  type DeconBudget,
  type DeconCost,
} from '@closure/shared-contracts';
import { isDeconSlotAntigravityAcp } from '@closure/creative-domains/decon/deconAcpBudget';
import { wouldExceedDeconBudget } from '@closure/creative-domains/decon/deconBudget';
import type { DeconGenerateSlot } from '@closure/creative-domains/decon/deconLlmCore';
import type { DeconBoundaryStop } from './deconRun';

export interface ResolveDeconConcurrencyInput {
  requested?: number | null;
  slot: DeconGenerateSlot;
  protocol?: string | null;
  providerUrl?: string | null;
  isLocalLoopback?: boolean;
  isAcp?: boolean;
  remainingBudgetTokens?: number | null;
  estUnitTokens?: number;
}

/**
 * Determine effective concurrency for a pass:
 * cloud HTTP APIs default to 3 (1..6); ACP/CLI/local loopback/low remaining budget force down to 1.
 */
export function resolveEffectiveDeconConcurrency(input: ResolveDeconConcurrencyInput): number {
  const base =
    typeof input.requested === 'number' && Number.isFinite(input.requested)
      ? Math.max(
          DECON_MIN_CONCURRENCY,
          Math.min(DECON_MAX_CONCURRENCY, Math.trunc(input.requested)),
        )
      : DECON_DEFAULT_CONCURRENCY;
  const isAcp =
    typeof input.isAcp === 'boolean' ? input.isAcp : isDeconSlotAntigravityAcp(input.slot);
  if (isAcp || input.isLocalLoopback === true) return 1;
  if (
    input.protocol &&
    (isCliProtocol(input.protocol) ||
      input.protocol === 'local-llama' ||
      input.protocol === 'local-service')
  )
    return 1;
  if (input.providerUrl && isLoopbackEndpoint(input.providerUrl)) return 1;

  let limit = base;
  if (
    typeof input.remainingBudgetTokens === 'number' &&
    Number.isFinite(input.remainingBudgetTokens) &&
    typeof input.estUnitTokens === 'number' &&
    input.estUnitTokens > 0
  ) {
    const budgetSlots = Math.floor(Math.max(0, input.remainingBudgetTokens) / input.estUnitTokens);
    limit = Math.min(limit, Math.max(1, budgetSlots));
  }
  return Math.max(DECON_MIN_CONCURRENCY, Math.min(DECON_MAX_CONCURRENCY, limit));
}

interface BudgetReservation {
  pass: string;
  estTokens: number;
}

export type DeconBudgetReserveResult = { ok: true; token: number } | { ok: false; note: string };

/** Pre-dispatch reservation gate preventing concurrent units from breaching budget ceilings. */
export class DeconBudgetReservationGate {
  private readonly budget: DeconBudget;
  private cost: DeconCost;
  private nextTokenId = 1;
  private readonly active = new Map<number, BudgetReservation>();

  constructor(budget: DeconBudget, initialCost: DeconCost) {
    this.budget = budget;
    this.cost = initialCost;
  }

  private buildVirtualCost(): DeconCost {
    let reservedTotal = 0;
    const byPass: DeconCost['byPass'] = {};
    for (const [k, v] of Object.entries(this.cost.byPass))
      byPass[k] = { tokens: v.tokens, calls: v.calls };
    for (const res of this.active.values()) {
      reservedTotal += res.estTokens;
      const entry = byPass[res.pass] ?? { tokens: 0, calls: 0 };
      byPass[res.pass] = { tokens: entry.tokens + res.estTokens, calls: entry.calls };
    }
    return { ...this.cost, totalTokens: this.cost.totalTokens + reservedTotal, byPass };
  }

  tryReserve(pass: string, estTokens: number): DeconBudgetReserveResult {
    const tokens = Math.max(0, Math.ceil(estTokens));
    const virtualCost = this.buildVirtualCost();
    if (wouldExceedDeconBudget(this.budget, virtualCost, pass, tokens)) {
      return {
        ok: false,
        note: `预算预留超限（预估 ${tokens} tokens，已用+预留 ${virtualCost.totalTokens}）`,
      };
    }
    const token = this.nextTokenId++;
    this.active.set(token, { pass, estTokens: tokens });
    return { ok: true, token };
  }

  settle(token: number, nextCost?: DeconCost): void {
    this.active.delete(token);
    if (nextCost !== undefined) this.cost = nextCost;
  }

  release(token: number): void {
    this.active.delete(token);
  }

  getSnapshot(): { cost: DeconCost; reservedTotalTokens: number; activeCount: number } {
    let reservedTotalTokens = 0;
    for (const res of this.active.values()) reservedTotalTokens += res.estTokens;
    return { cost: this.cost, reservedTotalTokens, activeCount: this.active.size };
  }
}

export interface DeconUnitExecContext {
  readonly signal: AbortSignal;
  readonly notifyRateLimit: () => void;
}

export interface RunWindowedDeconUnitsOptions<TItem, TResult> {
  items: readonly TItem[];
  initialConcurrency: number;
  maxBufferFactor?: number;
  serialRootAdmission?: boolean;
  signal?: AbortSignal;
  checkBoundary?: () => DeconBoundaryStop | null;
  executeUnit: (item: TItem, index: number, ctx: DeconUnitExecContext) => Promise<TResult>;
  commitInOrder: (item: TItem, result: TResult, index: number) => void | Promise<void>;
  onRateLimit?: (newLimit: number) => void;
}

export interface RunWindowedDeconUnitsOutcome {
  completedCount: number;
  stoppedByBoundary: DeconBoundaryStop | null;
  aborted: boolean;
  finalConcurrency: number;
  fatalError: unknown;
}

/**
 * Windowed concurrency executor: serializes unit 0 for PiDurable rootAdmission,
 * bounds in-memory buffer to K*2, applies AIMD on 429, and single-writer commits strictly in order.
 */
export async function runWindowedDeconUnits<TItem, TResult>(
  options: RunWindowedDeconUnitsOptions<TItem, TResult>,
): Promise<RunWindowedDeconUnitsOutcome> {
  const { items, executeUnit, commitInOrder } = options;
  let effectiveLimit = Math.max(
    DECON_MIN_CONCURRENCY,
    Math.min(DECON_MAX_CONCURRENCY, Math.trunc(options.initialConcurrency || 1)),
  );
  if (items.length === 0) {
    return {
      completedCount: 0,
      stoppedByBoundary: null,
      aborted: Boolean(options.signal?.aborted),
      finalConcurrency: effectiveLimit,
      fatalError: undefined,
    };
  }

  const bufferFactor = Math.max(1, options.maxBufferFactor ?? 2);
  const localAbort = new AbortController();

  let nextDispatchIdx = 0;
  let nextCommitIdx = 0;
  let inFlightCount = 0;
  let rootCommitted = options.serialRootAdmission === false;
  let stoppedByBoundary: DeconBoundaryStop | null = null;
  let fatalError: unknown;
  let stopDispatching = false;

  const readyBuffer = new Map<number, TResult>();
  const inFlightPromises = new Set<Promise<void>>();
  let wakeWaiter: (() => void) | null = null;
  const wake = () => {
    const fn = wakeWaiter;
    wakeWaiter = null;
    fn?.();
  };
  const onExternalAbort = () => {
    localAbort.abort();
    wake();
  };
  if (options.signal?.aborted) localAbort.abort();
  else options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const notifyRateLimit = () => {
    if (effectiveLimit > 1) {
      effectiveLimit = Math.max(1, effectiveLimit - 1);
      options.onRateLimit?.(effectiveLimit);
    }
  };

  const drainReadyCommits = async (): Promise<void> => {
    while (readyBuffer.has(nextCommitIdx)) {
      if (localAbort.signal.aborted || fatalError !== undefined) break;
      const boundary = options.checkBoundary?.() ?? null;
      if (boundary !== null) {
        stoppedByBoundary = boundary;
        stopDispatching = true;
        localAbort.abort();
        break;
      }
      const idx = nextCommitIdx;
      const result = readyBuffer.get(idx)!;
      readyBuffer.delete(idx);
      try {
        await commitInOrder(items[idx], result, idx);
        nextCommitIdx += 1;
        if (idx === 0) rootCommitted = true;
      } catch (err) {
        fatalError = err;
        stopDispatching = true;
        localAbort.abort();
        break;
      }
    }
  };

  const dispatchOne = (idx: number) => {
    inFlightCount += 1;
    const p = (async () => {
      try {
        const result = await executeUnit(items[idx], idx, {
          signal: localAbort.signal,
          notifyRateLimit,
        });
        readyBuffer.set(idx, result);
      } catch (err) {
        if (!localAbort.signal.aborted && fatalError === undefined) {
          fatalError = err;
          stopDispatching = true;
          localAbort.abort();
        }
      }
    })();
    inFlightPromises.add(p);
    void p.finally(() => {
      inFlightCount -= 1;
      inFlightPromises.delete(p);
      wake();
    });
  };

  try {
    while (nextCommitIdx < items.length) {
      await drainReadyCommits();
      if (fatalError !== undefined || stoppedByBoundary !== null || localAbort.signal.aborted) {
        stopDispatching = true;
        break;
      }
      const maxWindow = Math.max(effectiveLimit, effectiveLimit * bufferFactor);
      while (!stopDispatching && nextDispatchIdx < items.length) {
        const boundary = options.checkBoundary?.() ?? null;
        if (boundary !== null) {
          stoppedByBoundary = boundary;
          stopDispatching = true;
          localAbort.abort();
          break;
        }
        if (localAbort.signal.aborted || (!rootCommitted && nextDispatchIdx > 0)) break;
        if (inFlightCount >= effectiveLimit || nextDispatchIdx - nextCommitIdx >= maxWindow) break;
        dispatchOne(nextDispatchIdx);
        nextDispatchIdx += 1;
      }
      if (stopDispatching || (inFlightCount === 0 && !readyBuffer.has(nextCommitIdx))) break;
      if (!readyBuffer.has(nextCommitIdx)) {
        await new Promise<void>((resolve) => {
          wakeWaiter = resolve;
        });
      }
    }
    if (inFlightPromises.size > 0) await Promise.allSettled(Array.from(inFlightPromises));
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort);
  }

  return {
    completedCount: nextCommitIdx,
    stoppedByBoundary,
    aborted:
      Boolean(options.signal?.aborted) && stoppedByBoundary === null && fatalError === undefined,
    finalConcurrency: effectiveLimit,
    fatalError,
  };
}
