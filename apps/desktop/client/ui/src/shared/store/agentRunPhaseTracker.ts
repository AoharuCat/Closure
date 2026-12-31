import { useCallback, useRef, useSyncExternalStore } from 'react';
import type { AgentRunPhaseEvent } from '@closure/shared-contracts';

/**
 * Per-session full-lifecycle run-phase & Pre-TTFT stall watchdog (zero-cycle leaf).
 * Uses a single recursive `setTimeout` (no `setInterval`) while any subscribed session is active.
 */
export const STREAM_STALL_MS = 60_000;
export const STREAM_STALL_PROSE_MS = 90_000;
export const STREAM_STALL_EXTENDED_MS = 180_000;
export const RUN_PHASE_TICK_MS = 1_000;

export type StreamActivityChannel = 'text' | 'reasoning' | 'tool';

export function resolveStallThresholdMs(opts: {
  phase?: string | null;
  channel?: StreamActivityChannel | null;
  hasReceivedFirstDelta?: boolean;
}): number {
  const { phase, channel, hasReceivedFirstDelta } = opts;
  if (
    phase === 'tool_running' ||
    phase === 'thinking' ||
    phase === 'reasoning' ||
    channel === 'reasoning' ||
    channel === 'tool'
  ) {
    return STREAM_STALL_EXTENDED_MS;
  }
  if (channel === 'text' || hasReceivedFirstDelta) {
    return STREAM_STALL_PROSE_MS;
  }
  return STREAM_STALL_MS;
}

interface ActiveRunPhaseEntry {
  sessionId: string;
  runStartedAtMs: number;
  lastActivityAtMs: number;
  phase: AgentRunPhaseEvent | null;
  hasReceivedFirstDelta: boolean;
  lastChannel: StreamActivityChannel | null;
  stalled: boolean;
  passive: boolean;
}

export interface SessionRunPhaseSummary {
  readonly sessionId: string | null;
  readonly active: boolean;
  readonly phase: AgentRunPhaseEvent | null;
  readonly hasReceivedFirstDelta: boolean;
  readonly stalled: boolean;
}

export interface SessionRunPhaseSnapshot extends SessionRunPhaseSummary {
  readonly runStartedAtMs: number | null;
  readonly lastActivityAtMs: number | null;
  readonly elapsedSeconds: number;
  readonly silentSeconds: number;
}

const IDLE_SUMMARY: SessionRunPhaseSummary = Object.freeze({
  sessionId: null,
  active: false,
  phase: null,
  hasReceivedFirstDelta: false,
  stalled: false,
});

const IDLE_SNAPSHOT: SessionRunPhaseSnapshot = Object.freeze({
  ...IDLE_SUMMARY,
  runStartedAtMs: null,
  lastActivityAtMs: null,
  elapsedSeconds: 0,
  silentSeconds: 0,
});

const activeRuns = new Map<string, ActiveRunPhaseEntry>();
const listenersBySession = new Map<string, Set<() => void>>();
let tickTimer: ReturnType<typeof setTimeout> | null = null;

const hasWatchedActiveRun = (): boolean =>
  [...activeRuns.keys()].some((sid) => (listenersBySession.get(sid)?.size ?? 0) > 0);

function stopTickTimer(): void {
  if (tickTimer === null) return;
  clearTimeout(tickTimer);
  tickTimer = null;
}

function emitSession(sessionId: string): void {
  const scoped = listenersBySession.get(sessionId);
  if (!scoped) return;
  for (const listener of [...scoped]) {
    try {
      listener();
    } catch {
      /* isolate subscriber errors */
    }
  }
}

function syncTickTimer(): void {
  if (!hasWatchedActiveRun()) return stopTickTimer();
  if (tickTimer === null) tickTimer = setTimeout(onHeartbeatTick, RUN_PHASE_TICK_MS);
}

function onHeartbeatTick(): void {
  tickTimer = null;
  if (!hasWatchedActiveRun()) return;
  const now = Date.now();
  const notified: string[] = [];
  for (const [sid, entry] of activeRuns) {
    const thresholdMs = resolveStallThresholdMs({
      phase: entry.phase?.phase,
      channel: entry.lastChannel,
      hasReceivedFirstDelta: entry.hasReceivedFirstDelta,
    });
    entry.stalled = now - entry.lastActivityAtMs >= thresholdMs;
    if ((listenersBySession.get(sid)?.size ?? 0) > 0) notified.push(sid);
  }
  for (const sid of notified) emitSession(sid);
  syncTickTimer();
}

export function subscribeSessionRunPhase(
  sessionId: string | null | undefined,
  listener: () => void,
): () => void {
  if (!sessionId) return () => {};
  const set = listenersBySession.get(sessionId) ?? new Set<() => void>();
  listenersBySession.set(sessionId, set);
  set.add(listener);
  syncTickTimer();
  return () => {
    set.delete(listener);
    if (set.size === 0) listenersBySession.delete(sessionId);
    syncTickTimer();
  };
}

const makeEntry = (
  sessionId: string,
  runStartedAtMs: number,
  lastActivityAtMs: number,
  phase: AgentRunPhaseEvent | null,
  passive: boolean,
): ActiveRunPhaseEntry => ({
  sessionId,
  runStartedAtMs,
  lastActivityAtMs,
  phase,
  hasReceivedFirstDelta: false,
  lastChannel: null,
  stalled: false,
  passive,
});

export function beginSessionRunPhase(
  sessionId: string,
  opts?: { reset?: boolean; passive?: boolean; now?: number },
): void {
  if (!sessionId) return;
  const now = opts?.now ?? Date.now();
  const existing = activeRuns.get(sessionId);
  if (existing && !opts?.reset) {
    if (opts?.passive) return syncTickTimer();
    existing.passive = false;
    existing.lastActivityAtMs = now;
    existing.stalled = false;
  } else {
    activeRuns.set(sessionId, makeEntry(sessionId, now, now, null, Boolean(opts?.passive)));
  }
  syncTickTimer();
  emitSession(sessionId);
}

export function recordSessionRunPhase(
  sessionId: string,
  phase: AgentRunPhaseEvent,
  now = Date.now(),
): void {
  if (!sessionId) return;
  const existing = activeRuns.get(sessionId);
  if (!existing) {
    const startedAt =
      Number.isFinite(phase.startedAtMs) && phase.startedAtMs > 0
        ? Math.min(phase.startedAtMs, now)
        : now;
    activeRuns.set(sessionId, makeEntry(sessionId, startedAt, now, phase, false));
  } else {
    existing.passive = false;
    existing.phase = phase;
    existing.lastActivityAtMs = now;
    existing.stalled = false;
    if (phase.phase === 'tool_running') existing.lastChannel = 'tool';
    else if (existing.lastChannel === 'tool') existing.lastChannel = null;
  }
  syncTickTimer();
  emitSession(sessionId);
}

export function noteSessionRunActivity(
  sessionId: string,
  opts?: {
    firstDelta?: boolean;
    channel?: StreamActivityChannel;
    clearPhase?: boolean;
    phaseFallback?: AgentRunPhaseEvent | null;
    ensureActive?: boolean;
    now?: number;
  },
): void {
  if (!sessionId) return;
  const now = opts?.now ?? Date.now();
  let entry = activeRuns.get(sessionId);
  if (!entry) {
    if (!opts?.ensureActive) return;
    entry = makeEntry(sessionId, now, now, null, false);
    activeRuns.set(sessionId, entry);
  }
  entry.lastActivityAtMs = now;
  entry.stalled = false;
  if (opts?.channel) entry.lastChannel = opts.channel;
  if (opts?.firstDelta) entry.hasReceivedFirstDelta = true;
  if (opts?.clearPhase) entry.phase = null;
  else if (opts?.phaseFallback !== undefined) entry.phase = opts.phaseFallback;
  syncTickTimer();
  emitSession(sessionId);
}

export function endSessionRunPhase(sessionId: string): void {
  if (!sessionId || !activeRuns.delete(sessionId)) return;
  syncTickTimer();
  emitSession(sessionId);
}

export function endPassiveSessionRunPhase(sessionId: string): void {
  if (sessionId && activeRuns.get(sessionId)?.passive === true) endSessionRunPhase(sessionId);
}

export function clearAllSessionRunPhases(): void {
  if (activeRuns.size === 0) return stopTickTimer();
  const sids = [...activeRuns.keys()];
  activeRuns.clear();
  stopTickTimer();
  for (const sid of sids) emitSession(sid);
}

export const __clearAgentRunPhases = clearAllSessionRunPhases;

export function readSessionRunPhaseSnapshot(
  sessionId: string | null | undefined,
  now = Date.now(),
): SessionRunPhaseSnapshot {
  if (!sessionId) return IDLE_SNAPSHOT;
  const entry = activeRuns.get(sessionId);
  if (!entry) return { ...IDLE_SNAPSHOT, sessionId };
  const silentMs = Math.max(0, now - entry.lastActivityAtMs);
  const thresholdMs = resolveStallThresholdMs({
    phase: entry.phase?.phase,
    channel: entry.lastChannel,
    hasReceivedFirstDelta: entry.hasReceivedFirstDelta,
  });
  return {
    sessionId,
    active: true,
    runStartedAtMs: entry.runStartedAtMs,
    lastActivityAtMs: entry.lastActivityAtMs,
    phase: entry.phase,
    hasReceivedFirstDelta: entry.hasReceivedFirstDelta,
    stalled: entry.stalled || silentMs >= thresholdMs,
    elapsedSeconds: Math.floor(Math.max(0, now - entry.runStartedAtMs) / 1000),
    silentSeconds: Math.floor(silentMs / 1000),
  };
}

const samePhase = (a: AgentRunPhaseEvent | null, b: AgentRunPhaseEvent | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.phase === b.phase &&
    a.detailKey === b.detailKey &&
    a.startedAtMs === b.startedAtMs &&
    a.queuePosition === b.queuePosition &&
    a.activeHolders === b.activeHolders &&
    a.slotLimit === b.slotLimit &&
    a.toolName === b.toolName);

const eqSummary = (a: SessionRunPhaseSummary, b: SessionRunPhaseSummary): boolean =>
  a.sessionId === b.sessionId &&
  a.active === b.active &&
  a.hasReceivedFirstDelta === b.hasReceivedFirstDelta &&
  a.stalled === b.stalled &&
  samePhase(a.phase, b.phase);

const eqSnapshot = (a: SessionRunPhaseSnapshot, b: SessionRunPhaseSnapshot): boolean =>
  eqSummary(a, b) &&
  a.runStartedAtMs === b.runStartedAtMs &&
  a.lastActivityAtMs === b.lastActivityAtMs &&
  a.elapsedSeconds === b.elapsedSeconds &&
  a.silentSeconds === b.silentSeconds;

function useProjectedRunPhase<T>(
  sessionId: string | null | undefined,
  idle: T,
  project: (sid: string | null | undefined) => T,
  isEqual: (a: T, b: T) => boolean,
): T {
  const cachedRef = useRef<T>(idle);
  const subscribe = useCallback(
    (cb: () => void) => subscribeSessionRunPhase(sessionId, cb),
    [sessionId],
  );
  const getSnapshot = useCallback((): T => {
    const next = project(sessionId);
    return isEqual(cachedRef.current, next) ? cachedRef.current : (cachedRef.current = next);
  }, [sessionId, project, isEqual]);
  return useSyncExternalStore(subscribe, getSnapshot, () => idle);
}

const projectSummary = (sid: string | null | undefined): SessionRunPhaseSummary => {
  if (!sid) return IDLE_SUMMARY;
  const { sessionId, active, phase, hasReceivedFirstDelta, stalled } =
    readSessionRunPhaseSnapshot(sid);
  return { sessionId, active, phase, hasReceivedFirstDelta, stalled };
};

export const useSessionRunPhase = (sessionId: string | null | undefined): SessionRunPhaseSnapshot =>
  useProjectedRunPhase(sessionId, IDLE_SNAPSHOT, readSessionRunPhaseSnapshot, eqSnapshot);

export const useSessionRunPhaseSummary = (
  sessionId: string | null | undefined,
): SessionRunPhaseSummary =>
  useProjectedRunPhase(sessionId, IDLE_SUMMARY, projectSummary, eqSummary);
