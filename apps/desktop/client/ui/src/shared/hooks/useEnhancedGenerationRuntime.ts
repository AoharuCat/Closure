import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { EnhancedRuntimeBudgetUnits } from '@closure/shared-contracts';
import {
  useEnhancedGenerationRuntimeStore,
  enhancedRuntimeScopeKey,
  EMPTY_ENHANCED_RUNTIME_SNAPSHOT,
  type EnhancedRuntimeScope,
  type EnhancedRuntimeEntry,
  type EnhancedRuntimeSnapshot,
} from '../store/enhancedGenerationRuntimeStore';
import {
  doesEnhancedGoalMatchSession,
  isChapterEnhancedGoalFamily,
  isEnhancedGoalTerminal,
} from '../components/enhanced/enhancedGoalState';
import { sameProjectPath } from '../store/projectRunBusy';

const EMPTY_RAW_ENTRIES: readonly EnhancedRuntimeEntry[] = [];
const EMPTY_GOALS: readonly EnhancedRuntimeGoalDisplay[] = [];

export type { EnhancedRuntimeScope } from '../store/enhancedGenerationRuntimeStore';
export interface EnhancedRuntimeGoalDisplay extends EnhancedRuntimeEntry {
  /** Disable Continue whenever busy is non-null. Each invocation is a new
   * explicit author action; additionalBudget adds to the original TOTAL caps. */
  onContinue(additionalBudget?: EnhancedRuntimeBudgetUnits): Promise<void>;
  /** Remains usable while busy === 'continue'; disable only for busy ===
   * 'cancel' or a completed/cancelled goal. Reads the live host revision before
   * Cancel. A late Continue response or its cleanup cannot undo this action. */
  onCancel(): Promise<void>;
}
export interface EnhancedGenerationRuntimeDisplay extends Omit<EnhancedRuntimeSnapshot, 'refs'> {
  goals: readonly EnhancedRuntimeGoalDisplay[];
  refresh(): Promise<void>;
}

const ACTIVE_POLL_MS = 2000;
const EMPTY_BACKOFF_BASE_MS = 10_000;
const ERROR_BACKOFF_BASE_MS = 8_000;
const MAX_IDLE_BACKOFF_ATTEMPTS = 3;

export function entryNeedsActivePolling(entry: EnhancedRuntimeEntry): boolean {
  return entry.busy !== null || entry.goal.running === true;
}

export function computeNextEnhancedPollDelayMs(
  snapshot: EnhancedRuntimeSnapshot | undefined,
  entries: Record<string, EnhancedRuntimeEntry>,
  idleAttempts: number,
): { delayMs: number | null; nextIdleAttempts: number } {
  if (!snapshot) return { delayMs: null, nextIdleAttempts: idleAttempts };

  if (snapshot.status === 'unavailable') {
    if (snapshot.reason === 'not-armed' || snapshot.reason === 'host-unavailable') {
      return { delayMs: null, nextIdleAttempts: idleAttempts };
    }
    if (idleAttempts >= MAX_IDLE_BACKOFF_ATTEMPTS) {
      return { delayMs: null, nextIdleAttempts: idleAttempts };
    }
    return {
      delayMs: ERROR_BACKOFF_BASE_MS * 2 ** idleAttempts,
      nextIdleAttempts: idleAttempts + 1,
    };
  }

  if (snapshot.status === 'error') {
    if (idleAttempts >= MAX_IDLE_BACKOFF_ATTEMPTS) {
      return { delayMs: null, nextIdleAttempts: idleAttempts };
    }
    return {
      delayMs: ERROR_BACKOFF_BASE_MS * 2 ** idleAttempts,
      nextIdleAttempts: idleAttempts + 1,
    };
  }

  if (snapshot.status === 'available') {
    const liveEntries = snapshot.refs
      .map((refKey) => entries[refKey])
      .filter((entry): entry is EnhancedRuntimeEntry => entry !== undefined);
    if (liveEntries.length === 0) {
      if (idleAttempts >= MAX_IDLE_BACKOFF_ATTEMPTS) {
        return { delayMs: null, nextIdleAttempts: idleAttempts };
      }
      return {
        delayMs: EMPTY_BACKOFF_BASE_MS * 2 ** idleAttempts,
        nextIdleAttempts: idleAttempts + 1,
      };
    }
    if (liveEntries.some(entryNeedsActivePolling)) {
      return { delayMs: ACTIVE_POLL_MS, nextIdleAttempts: 0 };
    }
    return { delayMs: null, nextIdleAttempts: idleAttempts };
  }

  return { delayMs: null, nextIdleAttempts: idleAttempts };
}

/** Mount only on a real business session/activity or a host-issued operation. Polls are
 * readonly; Continue/Cancel are separate explicit author callbacks. */
export function useEnhancedGenerationRuntime(
  scope: EnhancedRuntimeScope | null,
): EnhancedGenerationRuntimeDisplay {
  const key = scope ? enhancedRuntimeScopeKey(scope) : null;
  const stableScope = useMemo(() => scope, [key]);
  const snapshot = useEnhancedGenerationRuntimeStore((s) =>
    key ? (s.snapshots[key] ?? EMPTY_ENHANCED_RUNTIME_SNAPSHOT) : EMPTY_ENHANCED_RUNTIME_SNAPSHOT,
  );
  const scopedEntries = useEnhancedGenerationRuntimeStore(
    useShallow((s) => {
      const snap = key ? s.snapshots[key] : undefined;
      const seen = new Set<string>();
      const matched: EnhancedRuntimeEntry[] = [];
      if (snap) {
        for (const refKey of snap.refs) {
          const entry = s.entries[refKey];
          if (entry && !seen.has(refKey)) {
            seen.add(refKey);
            matched.push(entry);
          }
        }
      }
      // Surface live chapter goals whose goalKey names this parent session while operation.sessionId
      // points at a child chain session (never resurrect archived/dropped goals when '*' is authoritative).
      if (stableScope?.kind === 'session' && stableScope.sessionId !== '*') {
        const wildcardKey = enhancedRuntimeScopeKey({
          kind: 'session',
          projectPath: stableScope.projectPath,
          sessionId: '*',
        });
        const wildcardSnap = s.snapshots[wildcardKey];
        const authoritativeWildcardRefs =
          wildcardSnap?.status === 'available' ? new Set(wildcardSnap.refs) : null;
        for (const [refKey, entry] of Object.entries(s.entries)) {
          if (seen.has(refKey)) continue;
          if (!isChapterEnhancedGoalFamily(entry.goal.family)) continue;
          if (authoritativeWildcardRefs && !authoritativeWildcardRefs.has(refKey)) continue;
          if (!sameProjectPath(entry.goal.ref.operation.projectPath, stableScope.projectPath)) {
            continue;
          }
          if (!doesEnhancedGoalMatchSession(entry.goal, stableScope.sessionId)) continue;
          if (isEnhancedGoalTerminal(entry.goal, entry.busy)) continue;
          seen.add(refKey);
          matched.push(entry);
        }
      }
      return matched.length === 0 ? EMPTY_RAW_ENTRIES : matched;
    }),
  );
  const control = useEnhancedGenerationRuntimeStore((s) => s.control);
  const runnerRef = useRef<(() => Promise<void>) | null>(null);
  const scheduleActivePollRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!stableScope || !key) {
      runnerRef.current = null;
      scheduleActivePollRef.current = null;
      return;
    }
    let disposed = false;
    let inFlightCount = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timerDelayMs: number | null = null;
    let idleAttempts = 0;

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      timerDelayMs = null;
    };

    const scheduleNext = (delayMs: number) => {
      clearTimer();
      timerDelayMs = delayMs;
      timer = setTimeout(() => {
        timer = undefined;
        timerDelayMs = null;
        void read(false);
      }, delayMs);
    };

    const read = async (resetBackoff = false) => {
      if (resetBackoff) {
        idleAttempts = 0;
        clearTimer();
      }
      inFlightCount++;
      try {
        await useEnhancedGenerationRuntimeStore.getState().refresh(stableScope);
      } finally {
        inFlightCount--;
      }
      if (disposed) return;
      const storeState = useEnhancedGenerationRuntimeStore.getState();
      const next = computeNextEnhancedPollDelayMs(
        storeState.snapshots[key],
        storeState.entries,
        idleAttempts,
      );
      idleAttempts = next.nextIdleAttempts;
      clearTimer();
      if (next.delayMs !== null) {
        scheduleNext(next.delayMs);
      }
    };

    runnerRef.current = () => read(true);
    scheduleActivePollRef.current = () => {
      if (
        disposed ||
        inFlightCount > 0 ||
        (timer !== undefined && timerDelayMs !== null && timerDelayMs <= ACTIVE_POLL_MS)
      ) {
        return;
      }
      idleAttempts = 0;
      scheduleNext(ACTIVE_POLL_MS);
    };
    void read(true);
    return () => {
      disposed = true;
      runnerRef.current = null;
      scheduleActivePollRef.current = null;
      clearTimer();
    };
  }, [stableScope, key]);

  const hasActiveEntry = scopedEntries.some(entryNeedsActivePolling);
  useEffect(() => {
    if (hasActiveEntry) {
      scheduleActivePollRef.current?.();
    }
  }, [hasActiveEntry, key]);

  const refresh = useCallback(async () => {
    if (!stableScope) return;
    if (runnerRef.current) {
      await runnerRef.current();
      return;
    }
    await useEnhancedGenerationRuntimeStore.getState().refresh(stableScope);
  }, [stableScope]);

  const goals = useMemo<readonly EnhancedRuntimeGoalDisplay[]>(() => {
    if (scopedEntries.length === 0) return EMPTY_GOALS;
    return scopedEntries.map((entry) => ({
      ...entry,
      onContinue: (additionalBudget?: EnhancedRuntimeBudgetUnits) =>
        control(entry.goal.ref, 'continue', additionalBudget),
      onCancel: () => control(entry.goal.ref, 'cancel'),
    }));
  }, [scopedEntries, control]);

  return useMemo(
    () => ({
      status: snapshot.status,
      reason: snapshot.reason,
      error: snapshot.error,
      goals,
      refresh,
    }),
    [snapshot.status, snapshot.reason, snapshot.error, goals, refresh],
  );
}
