/**
 * React 18+ `useSyncExternalStore` streaming summary subscription layer.
 *
 * Isolates high-frequency LLM token delta traffic behind shallow-compared,
 * structurally cached summaries so unrelated panels, status bars, and rails
 * never suffer re-render storms during active generation.
 */

import { useCallback, useRef, useSyncExternalStore } from 'react';
import {
  readAgentStreamSummarySnapshot,
  subscribeAgentStreamBuffer,
  type RawAgentStreamSnapshot,
} from './agentStreamBuffer';

export type AgentStreamSummary = RawAgentStreamSnapshot;

export interface AgentStreamStatusSummary {
  readonly sessionId: string | null;
  readonly isStreaming: boolean;
  readonly activeMessageId: string | null;
  readonly activeChildCount: number;
  readonly streamingToolName: string | null;
  readonly stalled: boolean;
}

export interface AgentStreamSummaryOptions {
  /**
   * - `'coarse'` (default): quantizes `textChars`/`reasoningChars` in buckets
   *   (default 64 chars) and omits rapid `lastDeltaAt` timestamp churn while
   *   active, preventing per-token re-renders on summary badges/bars.
   * - `'exact'`: preserves exact character counts and `lastDeltaAt`.
   */
  readonly granularity?: 'coarse' | 'exact';
  /** Bucket size for `'coarse'` mode character counts (default 64). */
  readonly charBucketSize?: number;
}

const IDLE_SUMMARY: AgentStreamSummary = Object.freeze({
  sessionId: null,
  isStreaming: false,
  activeMessageId: null,
  activeChildCount: 0,
  textChars: 0,
  reasoningChars: 0,
  streamingToolName: null,
  stalled: false,
  firstDeltaAt: null,
  lastDeltaAt: null,
  liveTokPerSec: null,
  lastCalibratedSpeed: null,
});

const IDLE_STATUS: AgentStreamStatusSummary = Object.freeze({
  sessionId: null,
  isStreaming: false,
  activeMessageId: null,
  activeChildCount: 0,
  streamingToolName: null,
  stalled: false,
});

function quantizeChars(count: number, bucketSize: number): number {
  if (count <= 0) return 0;
  const step = Math.max(1, Math.floor(bucketSize));
  return Math.floor(count / step) * step;
}

export function shallowEqualAgentStreamSummary(
  a: AgentStreamSummary,
  b: AgentStreamSummary,
): boolean {
  const speedA = a.lastCalibratedSpeed;
  const speedB = b.lastCalibratedSpeed;
  const sameCalibrated =
    speedA === speedB ||
    (speedA !== null &&
      speedB !== null &&
      speedA.tokPerSec === speedB.tokPerSec &&
      speedA.completionTokens === speedB.completionTokens &&
      speedA.streamDurationMs === speedB.streamDurationMs);
  return (
    a.sessionId === b.sessionId &&
    a.isStreaming === b.isStreaming &&
    a.activeMessageId === b.activeMessageId &&
    a.activeChildCount === b.activeChildCount &&
    a.textChars === b.textChars &&
    a.reasoningChars === b.reasoningChars &&
    a.streamingToolName === b.streamingToolName &&
    a.stalled === b.stalled &&
    a.firstDeltaAt === b.firstDeltaAt &&
    a.lastDeltaAt === b.lastDeltaAt &&
    a.liveTokPerSec === b.liveTokPerSec &&
    sameCalibrated
  );
}

export function shallowEqualAgentStreamStatus(
  a: AgentStreamStatusSummary,
  b: AgentStreamStatusSummary,
): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.isStreaming === b.isStreaming &&
    a.activeMessageId === b.activeMessageId &&
    a.activeChildCount === b.activeChildCount &&
    a.streamingToolName === b.streamingToolName &&
    a.stalled === b.stalled
  );
}

function projectSummary(
  sessionId: string | null | undefined,
  granularity: 'coarse' | 'exact',
  charBucketSize: number,
): AgentStreamSummary {
  if (!sessionId) return IDLE_SUMMARY;
  const raw = readAgentStreamSummarySnapshot(sessionId);
  if (granularity === 'exact') return raw;
  return {
    ...raw,
    textChars: quantizeChars(raw.textChars, charBucketSize),
    reasoningChars: quantizeChars(raw.reasoningChars, charBucketSize),
    // Suppress millisecond-level timestamp churn in coarse mode once active.
    lastDeltaAt: raw.isStreaming ? null : raw.lastDeltaAt,
  };
}

function projectStatus(sessionId: string | null | undefined): AgentStreamStatusSummary {
  if (!sessionId) return IDLE_STATUS;
  const raw = readAgentStreamSummarySnapshot(sessionId);
  return {
    sessionId: raw.sessionId,
    isStreaming: raw.isStreaming,
    activeMessageId: raw.activeMessageId,
    activeChildCount: raw.activeChildCount,
    streamingToolName: raw.streamingToolName,
    stalled: raw.stalled,
  };
}

/**
 * Subscribe to a session's streaming summary via `useSyncExternalStore`.
 * Returns a referentially stable object unless a projected shallow field changes.
 */
export function useAgentStreamSummary(
  sessionId: string | null | undefined,
  options?: AgentStreamSummaryOptions,
): AgentStreamSummary {
  const granularity = options?.granularity ?? 'coarse';
  const charBucketSize = options?.charBucketSize ?? 64;
  const cachedRef = useRef<AgentStreamSummary>(IDLE_SUMMARY);

  const getSnapshot = useCallback((): AgentStreamSummary => {
    const next = projectSummary(sessionId, granularity, charBucketSize);
    if (shallowEqualAgentStreamSummary(cachedRef.current, next)) {
      return cachedRef.current;
    }
    cachedRef.current = next;
    return next;
  }, [sessionId, granularity, charBucketSize]);

  return useSyncExternalStore(subscribeAgentStreamBuffer, getSnapshot, () => IDLE_SUMMARY);
}

/**
 * Ultra-lean status-only streaming hook (`isStreaming`, `streamingToolName`,
 * `stalled`, `activeChildCount`). Never re-renders on text/reasoning token deltas.
 */
export function useAgentStreamStatus(
  sessionId: string | null | undefined,
): AgentStreamStatusSummary {
  const cachedRef = useRef<AgentStreamStatusSummary>(IDLE_STATUS);

  const getSnapshot = useCallback((): AgentStreamStatusSummary => {
    const next = projectStatus(sessionId);
    if (shallowEqualAgentStreamStatus(cachedRef.current, next)) {
      return cachedRef.current;
    }
    cachedRef.current = next;
    return next;
  }, [sessionId]);

  return useSyncExternalStore(subscribeAgentStreamBuffer, getSnapshot, () => IDLE_STATUS);
}
