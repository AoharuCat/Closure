import type { AgentMessage, AgentTurnTiming, AgentTurnUsage } from '../api/agent';
import {
  clearAllSessionRunPhases,
  endSessionRunPhase,
  noteSessionRunActivity,
  readSessionRunPhaseSnapshot,
  resolveStallThresholdMs,
  STREAM_STALL_MS,
} from './agentRunPhaseTracker';

// Per-session delta buffer: keeps high-frequency deltas out of Zustand via a module-level Map
// with 250ms flushes, immediate first-delta placeholders, and active-view scoping.

/** Structural store surface required by stream buffer writes (avoids circular imports). */
export type StreamBufferState = {
  agentSessionId: string | null;
  agentMessages: AgentMessage[];
};

export type StreamBufferStore<S extends StreamBufferState = StreamBufferState> = {
  getState: () => S;
  setState: (partial: Partial<S> | ((state: S) => Partial<S>)) => void;
};

type StreamSpeedSample = { at: number; estTokens: number };

type StreamBufferEntry = {
  sessionId: string;
  childSource?: AgentMessage['childSource'];
  text: string;
  reasoning: string;
  tag?: string;
  firstOutputDeltaAt?: number;
  lastDeltaAt: number;
  estTokens: number;
  outputSamples: StreamSpeedSample[];
  lastSpeedEvalAt?: number;
  cachedLiveTokPerSec: number | null;
  toolName?: string;
  lastChannel?: 'text' | 'reasoning' | 'tool';
};

/** 后端真实 usage + timing 校准后的单轮输出速率（回合结束后跨空闲期保留至下一轮/删会话）。 */
export interface SessionSpeedMetric {
  readonly tokPerSec: number;
  readonly calibrated: true;
  readonly completionTokens: number;
  readonly streamDurationMs: number;
  readonly ttftMs?: number;
  readonly updatedAt: number;
}

/** messageId → 累积内容（不进 store；跨 250ms flush 窗存活）。 */
const streamBuffers = new Map<string, StreamBufferEntry>();

/** sessionId → 当前流式占位 messageId（废弃规则 + 终帧对账用；leader 维度）。 */
const activeStreamBySession = new Map<string, string>();
/** sessionId → 最近一次后端 usage+timing 校准的真实输出速率。 */
const lastCalibratedSpeedBySession = new Map<string, SessionSpeedMetric>();

const LIVE_SPEED_MIN_MS = 500;
const LIVE_SPEED_WINDOW_MS = 2500;
const LIVE_SPEED_STEP_MS = 500;

function estimateDeltaTokens(delta: string): number {
  let est = 0;
  for (let i = 0; i < delta.length; i += 1) {
    const code = delta.charCodeAt(i);
    // CJK / fullwidth / high-plane symbols average ~0.65 tok/char; ASCII/Latin ~0.27 tok/char.
    est += code >= 0x2e80 ? 0.65 : 0.27;
  }
  return est;
}

function roundSpeed(tokPerSec: number): number {
  return Math.round(tokPerSec * 10) / 10;
}

function updateEntryLiveSpeed(entry: StreamBufferEntry, now: number, force = false): void {
  if (entry.firstOutputDeltaAt === undefined || entry.estTokens <= 0) return;
  const spanEnd = Math.max(now, entry.lastDeltaAt);
  const streamingMs = spanEnd - entry.firstOutputDeltaAt;
  if (streamingMs < LIVE_SPEED_MIN_MS) return;
  if (
    !force &&
    entry.lastSpeedEvalAt !== undefined &&
    spanEnd - entry.lastSpeedEvalAt < LIVE_SPEED_STEP_MS
  ) {
    return;
  }
  const cutoff = spanEnd - LIVE_SPEED_WINDOW_MS;
  while (entry.outputSamples.length > 2 && entry.outputSamples[0].at < cutoff) {
    entry.outputSamples.shift();
  }
  let rate: number;
  if (entry.outputSamples.length >= 2) {
    const first = entry.outputSamples[0];
    const windowMs = spanEnd - first.at;
    if (windowMs >= LIVE_SPEED_MIN_MS) {
      let windowTokens = 0;
      for (let i = 1; i < entry.outputSamples.length; i += 1) {
        windowTokens += entry.outputSamples[i].estTokens;
      }
      rate =
        windowTokens > 0
          ? (windowTokens * 1000) / windowMs
          : (entry.estTokens * 1000) / streamingMs;
    } else {
      rate = (entry.estTokens * 1000) / streamingMs;
    }
  } else {
    rate = (entry.estTokens * 1000) / streamingMs;
  }
  entry.lastSpeedEvalAt = spanEnd;
  entry.cachedLiveTokPerSec = Number.isFinite(rate) && rate > 0 ? roundSpeed(rate) : null;
}

export function computeCalibratedSpeed(
  usage?: AgentTurnUsage,
  timing?: AgentTurnTiming,
  now = Date.now(),
): SessionSpeedMetric | null {
  const completionTokens = usage?.completionTokens;
  if (
    typeof completionTokens !== 'number' ||
    !Number.isFinite(completionTokens) ||
    completionTokens <= 0
  ) {
    return null;
  }
  let streamDurationMs = timing?.streamDurationMs;
  if (
    typeof streamDurationMs !== 'number' ||
    !Number.isFinite(streamDurationMs) ||
    streamDurationMs <= 0
  ) {
    const totalMs = timing?.durationMs;
    const ttft =
      typeof timing?.ttftMs === 'number' && Number.isFinite(timing.ttftMs) && timing.ttftMs > 0
        ? timing.ttftMs
        : 0;
    if (typeof totalMs === 'number' && Number.isFinite(totalMs) && totalMs > 0) {
      streamDurationMs = totalMs > ttft ? totalMs - ttft : totalMs;
    }
  }
  if (
    typeof streamDurationMs !== 'number' ||
    !Number.isFinite(streamDurationMs) ||
    streamDurationMs <= 0
  ) {
    return null;
  }
  const tokPerSec = roundSpeed((completionTokens * 1000) / streamDurationMs);
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return null;
  return {
    tokPerSec,
    calibrated: true,
    completionTokens,
    streamDurationMs,
    ...(typeof timing?.ttftMs === 'number' && Number.isFinite(timing.ttftMs)
      ? { ttftMs: timing.ttftMs }
      : {}),
    updatedAt: now,
  };
}

export function recordCalibratedTurnSpeed(
  sessionId: string,
  usage?: AgentTurnUsage,
  timing?: AgentTurnTiming,
): SessionSpeedMetric | null {
  const metric = computeCalibratedSpeed(usage, timing);
  if (!metric) return null;
  lastCalibratedSpeedBySession.set(sessionId, metric);
  emitBufferSummaryChange();
  return metric;
}

/** childSessionId → active streaming placeholder messageId. */
const activeChildStreamByChildSession = new Map<string, string>();
/** childSessionId → parent leader sessionId (for session-scoped started-child summary counts). */
const childParentByChildSession = new Map<string, string>();

/** Group metadata for child stream placeholders. */
export type ChildStreamScope = {
  childSessionId: string;
  source: 'subagent' | 'skill';
  role: string;
  depth: number;
};

/** child 分组前缀（mirror agentEvents 既有 tag 构造，groupChildTags 正则同源）。 */
export function childTagPrefix(scope: {
  source: 'subagent' | 'skill';
  role: string;
  depth: number;
}): string {
  return `[${scope.source}:${scope.role}${scope.depth > 1 ? `:d${scope.depth}` : ''}]`;
}

const HIDDEN_TAB_FLUSH_MS = 100;
const FALLBACK_FRAME_MS = 16;

let rafId: number | null = null;
let bgFlushTimer: ReturnType<typeof setTimeout> | null = null;
let stallWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
let summaryDirty = false;
/** Test override (null = production rAF 16ms / hidden-tab 100ms). */
let flushIntervalMsOverride: number | null = null;

export { STREAM_STALL_MS };

/** Lightweight raw snapshot for `useSyncExternalStore` summary subscribers. */
export interface RawAgentStreamSnapshot {
  readonly sessionId: string | null;
  readonly isStreaming: boolean;
  readonly activeMessageId: string | null;
  readonly activeChildCount: number;
  readonly textChars: number;
  readonly reasoningChars: number;
  readonly streamingToolName: string | null;
  readonly stalled: boolean;
  readonly firstDeltaAt: number | null;
  readonly lastDeltaAt: number | null;
  readonly liveTokPerSec: number | null;
  readonly lastCalibratedSpeed: SessionSpeedMetric | null;
}

const bufferSummaryListeners = new Set<() => void>();

function emitBufferSummaryChange(): void {
  for (const listener of [...bufferSummaryListeners]) {
    try {
      listener();
    } catch {
      // Never let a single subscriber break delta buffering.
    }
  }
}

export function subscribeAgentStreamBuffer(listener: () => void): () => void {
  bufferSummaryListeners.add(listener);
  return () => {
    bufferSummaryListeners.delete(listener);
  };
}

export function readAgentStreamSummarySnapshot(
  sessionId: string | null | undefined,
  now = Date.now(),
): RawAgentStreamSnapshot {
  if (!sessionId) {
    return {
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
    };
  }

  const activeLeaderMessageId = activeStreamBySession.get(sessionId) ?? null;
  let activeChildCount = 0;
  let textChars = 0;
  let reasoningChars = 0;
  let streamingToolName: string | null = null;
  let firstDeltaAt: number | null = null;
  let latestDeltaAt: number | null = null;
  let liveTokPerSec: number | null = null;
  let hasEntry = false;

  let latestChannel: 'text' | 'reasoning' | 'tool' | null = null;
  for (const [messageId, entry] of streamBuffers) {
    if (entry.sessionId !== sessionId) continue;
    hasEntry = true;
    textChars += entry.text.length;
    reasoningChars += entry.reasoning.length;
    if (entry.childSource || entry.tag) {
      activeChildCount += 1;
    }
    if (messageId === activeLeaderMessageId) {
      if (entry.toolName) streamingToolName = entry.toolName;
      if (entry.firstOutputDeltaAt !== undefined) {
        firstDeltaAt = entry.firstOutputDeltaAt;
        updateEntryLiveSpeed(entry, now);
        liveTokPerSec = entry.cachedLiveTokPerSec;
      }
    } else if (!streamingToolName && entry.toolName) {
      streamingToolName = entry.toolName;
    }
    if (latestDeltaAt === null || entry.lastDeltaAt > latestDeltaAt) {
      latestDeltaAt = entry.lastDeltaAt;
      latestChannel =
        entry.lastChannel ??
        (entry.toolName
          ? 'tool'
          : entry.reasoning && !entry.text
            ? 'reasoning'
            : entry.text
              ? 'text'
              : null);
    }
  }

  for (const [childSid, mid] of activeChildStreamByChildSession) {
    if (
      mid.startsWith(CHILD_START_ID_PREFIX) &&
      !streamBuffers.has(mid) &&
      childParentByChildSession.get(childSid) === sessionId
    ) {
      activeChildCount += 1;
    }
  }

  const isStreaming = hasEntry || activeLeaderMessageId !== null || activeChildCount > 0;
  const runPhaseSnap = readSessionRunPhaseSnapshot(sessionId, now);
  const summaryThresholdMs = resolveStallThresholdMs({
    phase: runPhaseSnap.phase?.phase,
    channel: latestChannel,
    hasReceivedFirstDelta: runPhaseSnap.hasReceivedFirstDelta || textChars > 0,
  });
  const stalled =
    (hasEntry && latestDeltaAt !== null && now - latestDeltaAt >= summaryThresholdMs) ||
    runPhaseSnap.stalled;

  return {
    sessionId,
    isStreaming,
    activeMessageId: activeLeaderMessageId,
    activeChildCount,
    textChars,
    reasoningChars,
    streamingToolName,
    stalled,
    firstDeltaAt,
    lastDeltaAt: latestDeltaAt,
    liveTokPerSec,
    lastCalibratedSpeed: lastCalibratedSpeedBySession.get(sessionId) ?? null,
  };
}

let latestStore: StreamBufferStore | null = null;

export function setStreamFlushIntervalMs(ms: number | null): void {
  flushIntervalMsOverride = ms;
}

export function __clearAgentStreamBuffers(): void {
  streamBuffers.clear();
  activeStreamBySession.clear();
  lastCalibratedSpeedBySession.clear();
  activeChildStreamByChildSession.clear();
  childParentByChildSession.clear();
  cancelPendingFrameFlush();
  summaryDirty = false;
  flushIntervalMsOverride = null;
  clearAllSessionRunPhases();
  latestStore = null;
  emitBufferSummaryChange();
}

function runFrameFlush(): void {
  rafId = null;
  bgFlushTimer = null;
  const target = latestStore;
  if (!target) {
    summaryDirty = false;
    return;
  }
  const hadDirtySummary = summaryDirty;
  summaryDirty = false;
  if (streamBuffers.size > 0) {
    flushStreamBuffers(target, false);
  }
  if (hadDirtySummary || streamBuffers.size === 0) {
    emitBufferSummaryChange();
  }
}

function scheduleFrameFlush(store: StreamBufferStore): void {
  latestStore = store;
  if (rafId !== null || bgFlushTimer !== null) return;
  if (flushIntervalMsOverride !== null) {
    bgFlushTimer = setTimeout(runFrameFlush, flushIntervalMsOverride);
    return;
  }
  const isHidden = typeof document !== 'undefined' && document.hidden === true;
  if (!isHidden && typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(runFrameFlush);
    return;
  }
  bgFlushTimer = setTimeout(runFrameFlush, isHidden ? HIDDEN_TAB_FLUSH_MS : FALLBACK_FRAME_MS);
}

function cancelPendingFrameFlush(): void {
  if (rafId !== null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (bgFlushTimer !== null) {
    clearTimeout(bgFlushTimer);
    bgFlushTimer = null;
  }
  if (stallWatchdogTimer !== null) {
    clearTimeout(stallWatchdogTimer);
    stallWatchdogTimer = null;
  }
}

function scheduleStallWatchdog(store: StreamBufferStore, now: number): void {
  if (stallWatchdogTimer !== null) {
    clearTimeout(stallWatchdogTimer);
    stallWatchdogTimer = null;
  }
  if (streamBuffers.size === 0) return;
  let earliestRemainingMs = Infinity;
  for (const entry of streamBuffers.values()) {
    const thresholdMs = resolveStallThresholdMs({
      phase: readSessionRunPhaseSnapshot(entry.sessionId, now).phase?.phase,
      channel: entry.lastChannel,
      hasReceivedFirstDelta: entry.text.length > 0,
    });
    const elapsed = now - entry.lastDeltaAt;
    if (elapsed < thresholdMs) {
      const remaining = thresholdMs - elapsed;
      if (remaining < earliestRemainingMs) earliestRemainingMs = remaining;
    }
  }
  if (!Number.isFinite(earliestRemainingMs)) return;
  latestStore = store;
  stallWatchdogTimer = setTimeout(() => {
    stallWatchdogTimer = null;
    const target = latestStore;
    if (!target || streamBuffers.size === 0) return;
    flushStreamBuffers(target, true);
  }, earliestRemainingMs + 1);
}

export function flushStreamBuffersNow<S extends StreamBufferState>(
  store: StreamBufferStore<S>,
): void {
  cancelPendingFrameFlush();
  const hadDirtySummary = summaryDirty;
  summaryDirty = false;
  flushStreamBuffers(asBaseStore(store), false);
  if (hadDirtySummary) emitBufferSummaryChange();
}

/** 泛型 S 收敛到基形态（S extends StreamBufferState 只收窄——cast 运行时安全，
 * mirror agentEvents.writeState 的写面单一收口哲学：泛型 S 下「具体 partial => Partial<S>」
 * 不可证，内部统一按 StreamBufferState 写）。 */
function asBaseStore<S extends StreamBufferState>(store: StreamBufferStore<S>): StreamBufferStore {
  return store as unknown as StreamBufferStore;
}

function writeState(
  store: StreamBufferStore,
  partial: Partial<StreamBufferState> | ((state: StreamBufferState) => Partial<StreamBufferState>),
): void {
  store.setState(partial);
}

function resolveChildSource(
  sessionId: string,
  scope: ChildStreamScope,
): AgentMessage['childSource'] | undefined {
  if (scope.source === 'subagent') {
    return {
      parentSessionId: sessionId,
      childSessionId: scope.childSessionId,
      role: scope.role,
      depth: scope.depth,
    };
  }
  // Skills carrying an isolated child session ID retain full childSource identity so single
  // skill messages never escape ChildExecutionGroup. Skills carrying the parent session ID
  // keep childSource undefined so ChildInspector never registers the parent as its own child.
  if (scope.source === 'skill' && scope.childSessionId && scope.childSessionId !== sessionId) {
    return {
      parentSessionId: sessionId,
      childSessionId: scope.childSessionId,
      role: scope.role,
      depth: scope.depth,
    };
  }
  return undefined;
}

/** Appends a delta to the per-session buffer and writes the initial placeholder immediately. */
export function bufferStreamDelta<S extends StreamBufferState>(
  store: StreamBufferStore<S>,
  sessionId: string,
  messageId: string,
  channel: 'text' | 'reasoning' | 'tool',
  delta: string,
  toolName?: string,
): void {
  const base = asBaseStore(store);
  if (base.getState().agentSessionId !== sessionId) return; // 非活跃视图：不建占位（切回 fetch 对账）

  let entry = streamBuffers.get(messageId);
  const now = Date.now();
  const isNew = !entry;
  if (!entry) {
    const prevId = activeStreamBySession.get(sessionId);
    if (prevId && prevId !== messageId) {
      streamBuffers.delete(prevId);
      removeStreamingPlaceholder(base, sessionId, prevId);
    }
    entry = {
      sessionId,
      text: '',
      reasoning: '',
      lastDeltaAt: now,
      estTokens: 0,
      outputSamples: [],
      cachedLiveTokPerSec: null,
    };
    streamBuffers.set(messageId, entry);
    activeStreamBySession.set(sessionId, messageId);
  }
  const prevToolName = entry.toolName;
  if (channel === 'text' || channel === 'reasoning') {
    if (channel === 'text') entry.text += delta;
    else entry.reasoning += delta;
    if (delta.length > 0) {
      const tok = estimateDeltaTokens(delta);
      if (entry.firstOutputDeltaAt === undefined) entry.firstOutputDeltaAt = now;
      entry.estTokens += tok;
      entry.outputSamples.push({ at: now, estTokens: tok });
      entry.lastDeltaAt = now;
      updateEntryLiveSpeed(entry, now);
    }
  } else if (toolName && entry.toolName !== toolName) {
    entry.toolName = toolName;
    if (!isNew) {
      markStreamingTool(base, sessionId, messageId, toolName);
    }
  }
  if (isNew) {
    createPlaceholder(base, sessionId, messageId, {
      content: entry.text,
      reasoning: entry.reasoning || undefined,
      streamingToolName: entry.toolName,
    });
  }
  const toolChanged = channel === 'tool' && Boolean(toolName) && prevToolName !== toolName;
  entry.lastDeltaAt = now;
  entry.lastChannel = channel;
  noteSessionRunActivity(sessionId, {
    firstDelta: (channel === 'text' || channel === 'reasoning') && delta.length > 0,
    channel,
    now,
  });
  scheduleFrameFlush(base);
  if (isNew || toolChanged) {
    summaryDirty = false;
    emitBufferSummaryChange();
  } else {
    summaryDirty = true;
  }
}

/** Records the active streamingToolName on an in-flight message placeholder. */
function markStreamingTool(
  store: StreamBufferStore,
  sessionId: string,
  messageId: string,
  toolName: string,
): void {
  const state = store.getState();
  if (state.agentSessionId !== sessionId) return;
  const index = state.agentMessages.findIndex((m) => m.id === messageId && m.streaming === true);
  if (index === -1) return;
  if (state.agentMessages[index].streamingToolName === toolName) return;
  writeState(store, (s) => ({
    agentMessages: s.agentMessages.map((m, i) =>
      i === index ? { ...m, streamingToolName: toolName } : m,
    ),
  }));
}

/** Buffers a child delta scoped by childSessionId with its group tag prefix. */
export function bufferChildStreamDelta<S extends StreamBufferState>(
  store: StreamBufferStore<S>,
  sessionId: string,
  scope: ChildStreamScope,
  messageId: string,
  channel: 'text' | 'reasoning' | 'tool',
  delta: string,
  toolName?: string,
): void {
  const base = asBaseStore(store);
  if (base.getState().agentSessionId !== sessionId) return; // 非活跃视图：不建占位（切回 fetch 对账）

  let entry = streamBuffers.get(messageId);
  const now = Date.now();
  const isNew = !entry;
  const childSource = resolveChildSource(sessionId, scope);
  if (!entry) {
    // 废弃规则（child 维度）：同 childSessionId 上一占位随新流到达而废弃。
    const prevId = activeChildStreamByChildSession.get(scope.childSessionId);
    if (prevId && prevId !== messageId) {
      streamBuffers.delete(prevId);
      removeStreamingPlaceholder(base, sessionId, prevId);
    }
    entry = {
      sessionId,
      text: '',
      reasoning: '',
      tag: childTagPrefix(scope),
      lastDeltaAt: now,
      estTokens: 0,
      outputSamples: [],
      cachedLiveTokPerSec: null,
      ...(childSource ? { childSource } : {}),
    };
    streamBuffers.set(messageId, entry);
    activeChildStreamByChildSession.set(scope.childSessionId, messageId);
    childParentByChildSession.set(scope.childSessionId, sessionId);
  }
  const prevToolName = entry.toolName;
  if (channel === 'text') entry.text += delta;
  else if (channel === 'reasoning') entry.reasoning += delta;
  // R2 #30：tool 通道同 leader 路径——活性 + 首块工具名标记（组内子代理消息同样渲染指示）。
  else if (toolName && entry.toolName !== toolName) {
    entry.toolName = toolName;
    if (!isNew) {
      markStreamingTool(base, sessionId, messageId, toolName);
    }
  }
  if (isNew) {
    createChildPlaceholder(base, sessionId, messageId, scope, {
      text: entry.text,
      reasoning: entry.reasoning || undefined,
      streamingToolName: entry.toolName,
    });
  }
  const toolChanged = channel === 'tool' && Boolean(toolName) && prevToolName !== toolName;
  entry.lastDeltaAt = now;
  entry.lastChannel = channel;
  noteSessionRunActivity(sessionId, { channel, now });
  scheduleFrameFlush(base);
  if (isNew || toolChanged) {
    summaryDirty = false;
    emitBufferSummaryChange();
  } else {
    summaryDirty = true;
  }
}

/** 首条 child delta 或 started 建占位（带分组前缀，首条 delta 同步写入避免 0–250ms 空壳竞态）。 */
function createChildPlaceholder(
  store: StreamBufferStore,
  sessionId: string,
  messageId: string,
  scope: ChildStreamScope,
  initial?: { text?: string; reasoning?: string; streamingToolName?: string },
): void {
  const state = store.getState();
  if (state.agentSessionId !== sessionId) return;
  if (state.agentMessages.some((m) => m.id === messageId)) return;
  const tag = childTagPrefix(scope);
  const childSource = resolveChildSource(sessionId, scope);
  const placeholder: AgentMessage = {
    id: messageId,
    role: 'assistant',
    content: initial?.text ? `${tag} ${initial.text}` : tag,
    ...(childSource ? { childSource } : {}),
    ...(initial?.reasoning ? { reasoning: initial.reasoning } : {}),
    ...(initial?.streamingToolName ? { streamingToolName: initial.streamingToolName } : {}),
    streaming: true,
    createdAt: Date.now(),
  };
  writeState(store, (s) => ({ agentMessages: [...s.agentMessages, placeholder] }));
}

// ── dogfood 第二轮 findings #3（子 agent 派发起点零信号）：started 占位 ──

/** Synthetic messageId prefix for child `started` placeholders. */
const CHILD_START_ID_PREFIX = 'child-start:';

function childStartedPlaceholderId(childSessionId: string): string {
  return `${CHILD_START_ID_PREFIX}${childSessionId}`;
}

/** Builds a live placeholder on child `started` events; discarded on first delta/assistant or purge. */
export function ensureChildStartedPlaceholder<S extends StreamBufferState>(
  store: StreamBufferStore<S>,
  sessionId: string,
  scope: ChildStreamScope,
): void {
  const base = asBaseStore(store);
  if (base.getState().agentSessionId !== sessionId) return; // 非活跃视图：不建占位（切回 fetch 对账）
  createChildPlaceholder(base, sessionId, childStartedPlaceholderId(scope.childSessionId), scope);
  activeChildStreamByChildSession.set(
    scope.childSessionId,
    childStartedPlaceholderId(scope.childSessionId),
  );
  childParentByChildSession.set(scope.childSessionId, sessionId);
  emitBufferSummaryChange();
}

/** Discards the synthetic child `started` placeholder once real output lands. */
export function discardChildStartedPlaceholder<S extends StreamBufferState>(
  store: StreamBufferStore<S>,
  sessionId: string,
  childSessionId: string,
): void {
  const base = asBaseStore(store);
  const syntheticId = childStartedPlaceholderId(childSessionId);
  const parentSid = childParentByChildSession.get(childSessionId);
  if (
    activeChildStreamByChildSession.get(childSessionId) === syntheticId &&
    (parentSid === undefined || parentSid === sessionId)
  ) {
    activeChildStreamByChildSession.delete(childSessionId);
    childParentByChildSession.delete(childSessionId);
  }
  removeStreamingPlaceholder(base, sessionId, syntheticId);
  emitBufferSummaryChange();
}

/** 首条 delta 建占位（幂等：视图切回等场景下同 id 已在列表则不重复插入；立即写入首条 delta 防空壳闪跳）。 */
function createPlaceholder(
  store: StreamBufferStore,
  sessionId: string,
  messageId: string,
  initial?: { content?: string; reasoning?: string; streamingToolName?: string },
): void {
  const state = store.getState();
  if (state.agentSessionId !== sessionId) return;
  if (state.agentMessages.some((m) => m.id === messageId)) return;
  const placeholder: AgentMessage = {
    id: messageId,
    role: 'assistant',
    content: initial?.content ?? '',
    ...(initial?.reasoning ? { reasoning: initial.reasoning } : {}),
    ...(initial?.streamingToolName ? { streamingToolName: initial.streamingToolName } : {}),
    streaming: true,
    createdAt: Date.now(),
  };
  writeState(store, (s) => ({ agentMessages: [...s.agentMessages, placeholder] }));
}

/** 废弃规则删除：只删 id 匹配且 streaming=true 的占位（用户/工具消息不动）。 */
function removeStreamingPlaceholder(
  store: StreamBufferStore,
  sessionId: string,
  messageId: string,
): void {
  const state = store.getState();
  if (state.agentSessionId !== sessionId) return;
  const next = state.agentMessages.filter((m) => !(m.id === messageId && m.streaming === true));
  if (next.length === state.agentMessages.length) return;
  writeState(store, { agentMessages: next });
}

/** Drops a refused streaming draft buffer & placeholder so retries never splice partial text. */
export function clearStreamingPlaceholderBuffer<S extends StreamBufferState>(
  store: StreamBufferStore<S>,
  sessionId: string,
  messageId?: string,
): void {
  const base = asBaseStore(store);
  const targetId = messageId ?? activeStreamBySession.get(sessionId);
  if (targetId !== undefined) {
    streamBuffers.delete(targetId);
    if (activeStreamBySession.get(sessionId) === targetId) activeStreamBySession.delete(sessionId);
    removeStreamingPlaceholder(base, sessionId, targetId);
  }
  if (!messageId) {
    for (const [mid, entry] of streamBuffers) {
      if (entry.sessionId === sessionId) streamBuffers.delete(mid);
    }
    activeStreamBySession.delete(sessionId);
    removeSessionStreamingPlaceholders(base, sessionId);
  }
  if (streamBuffers.size === 0) cancelPendingFrameFlush();
  emitBufferSummaryChange();
}

/** 终帧对账：按 id 替换占位为终态消息（streaming:false），无占位则 append。 */
export function settleStreamPlaceholder<S extends StreamBufferState>(
  store: StreamBufferStore<S>,
  sessionId: string,
  terminal: AgentMessage,
): void {
  const base = asBaseStore(store);
  streamBuffers.delete(terminal.id);
  const active = activeStreamBySession.get(sessionId);
  if (active === terminal.id) activeStreamBySession.delete(sessionId);
  else if (active !== undefined) {
    streamBuffers.delete(active);
    activeStreamBySession.delete(sessionId);
    removeStreamingPlaceholder(base, sessionId, active);
  }
  for (const [childSid, mid] of activeChildStreamByChildSession) {
    if (mid === terminal.id) {
      activeChildStreamByChildSession.delete(childSid);
      childParentByChildSession.delete(childSid);
    }
  }
  if (streamBuffers.size === 0) cancelPendingFrameFlush();
  emitBufferSummaryChange();
  const state = base.getState();
  if (state.agentSessionId !== sessionId) return;
  const index = state.agentMessages.findIndex((m) => m.id === terminal.id);
  const settled: AgentMessage = {
    ...terminal,
    streaming: false,
    ...(index !== -1 ? { createdAt: state.agentMessages[index].createdAt } : {}),
  };
  if (index === -1) {
    writeState(base, (s) => ({ agentMessages: [...s.agentMessages, settled] }));
    return;
  }
  writeState(base, (s) => ({
    agentMessages: s.agentMessages.map((m) => (m.id === terminal.id ? settled : m)),
  }));
}

function clearSessionChildStreams(sessionId: string): void {
  for (const [childSid, mid] of activeChildStreamByChildSession) {
    const parentSid = childParentByChildSession.get(childSid);
    const entry = streamBuffers.get(mid);
    if (parentSid === sessionId || (entry !== undefined && entry.sessionId === sessionId)) {
      activeChildStreamByChildSession.delete(childSid);
      childParentByChildSession.delete(childSid);
    }
  }
  for (const [childSid, parentSid] of childParentByChildSession) {
    if (parentSid === sessionId) {
      childParentByChildSession.delete(childSid);
    }
  }
}

/** Clears module-level stream buffers and tracking maps for a deleted session. */
export function forgetSessionStreams(sessionId: string): void {
  clearSessionChildStreams(sessionId);
  for (const [messageId, entry] of streamBuffers) {
    if (entry.sessionId === sessionId) streamBuffers.delete(messageId);
  }
  if (activeStreamBySession.has(sessionId)) activeStreamBySession.delete(sessionId);
  lastCalibratedSpeedBySession.delete(sessionId);
  endSessionRunPhase(sessionId);
  if (streamBuffers.size === 0) cancelPendingFrameFlush();
  emitBufferSummaryChange();
}

/** Purges session stream buffers and removes stale streaming placeholders on terminal frames. */
export function purgeSessionStreams<S extends StreamBufferState>(
  store: StreamBufferStore<S>,
  sessionId: string,
): void {
  clearSessionChildStreams(sessionId);
  for (const [messageId, entry] of streamBuffers) {
    if (entry.sessionId === sessionId) streamBuffers.delete(messageId);
  }
  if (activeStreamBySession.get(sessionId) !== undefined) activeStreamBySession.delete(sessionId);
  if (streamBuffers.size === 0) cancelPendingFrameFlush();
  removeSessionStreamingPlaceholders(asBaseStore(store), sessionId);
  emitBufferSummaryChange();
}

function removeSessionStreamingPlaceholders(store: StreamBufferStore, sessionId: string): void {
  const state = store.getState();
  if (state.agentSessionId !== sessionId) return;
  const next = state.agentMessages.filter((m) => m.streaming !== true);
  if (next.length === state.agentMessages.length) return;
  writeState(store, { agentMessages: next });
}

function flushStreamBuffers(store: StreamBufferStore, emitSummary = true): void {
  const state = store.getState();
  const activeSessionId = state.agentSessionId;
  const now = Date.now();
  let messages: AgentMessage[] | null = null;
  for (const [messageId, entry] of streamBuffers) {
    if (entry.sessionId !== activeSessionId) continue;
    if (messageId === activeStreamBySession.get(activeSessionId)) {
      updateEntryLiveSpeed(entry, now);
    }
    const base: AgentMessage[] = messages ?? state.agentMessages;
    const index = base.findIndex((m) => m.id === messageId && m.streaming === true);
    if (index === -1) {
      if (base.some((m) => m.id === messageId)) continue;
      const revivedContent = entry.tag
        ? entry.text
          ? `${entry.tag} ${entry.text}`
          : entry.tag
        : entry.text;
      if (!revivedContent && !entry.reasoning) continue;
      const revived: AgentMessage = {
        id: messageId,
        role: 'assistant',
        content: revivedContent,
        ...(entry.childSource ? { childSource: entry.childSource } : {}),
        streaming: true,
        ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
        ...(entry.toolName ? { streamingToolName: entry.toolName } : {}),
        createdAt: now,
      };
      messages = [...base, revived];
      continue;
    }
    const current = base[index];
    const nextContent = entry.tag
      ? entry.text
        ? `${entry.tag} ${entry.text}`
        : entry.tag
      : entry.text;
    const stalled =
      now - entry.lastDeltaAt >=
      resolveStallThresholdMs({
        phase: readSessionRunPhaseSnapshot(entry.sessionId, now).phase?.phase,
        channel: entry.lastChannel,
        hasReceivedFirstDelta: entry.text.length > 0,
      });
    if (
      current.content === nextContent &&
      (current.reasoning ?? '') === entry.reasoning &&
      (current.stalled === true) === stalled
    )
      continue;
    const { stalled: _prevStalled, ...rest } = current;
    const updated: AgentMessage = {
      ...rest,
      content: nextContent,
      ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
      ...(stalled ? { stalled: true } : {}),
    };
    messages = base.map((m, i) => (i === index ? updated : m));
  }
  if (messages) writeState(store, { agentMessages: messages });
  if (streamBuffers.size === 0) cancelPendingFrameFlush();
  else scheduleStallWatchdog(store, now);
  if (emitSummary) emitBufferSummaryChange();
}
