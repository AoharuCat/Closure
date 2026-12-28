// Append-only writing-page chain timeline (chainTimelineBySession) & escalate findings routing.
// Reasoning deltas are buffered and flushed every 250ms; global/per-session caps trim old text.

import { REVIEW_ATTRIBUTION_VALUES } from '@closure/shared-contracts';
import type { AgentMessage } from '../api/agent';
import {
  CHAIN_RUN_SENTINEL_NODE_ID,
  REASONING_TAIL_CAP,
  type ChainNodeArtifactSummary,
  type ChainToolEventData,
} from './chainStreamBuffer';

// ── 数据结构（design §2.1） ──

/** 时间线单节点 entry（append-only：每 attempt 一条，到达序即圈序）。 */
export type TimelineNodeEntry = {
  nodeId: string;
  /** 流式轮次计数快照（同 run 环重跑不变；跨 run redo +1）。 */
  seq: number;
  status: 'running' | 'done' | 'error' | 'blocked';
  /** chain-node-artifact 产出快照（同 attempt 覆写取末帧）。 */
  summary?: ChainNodeArtifactSummary;
  tools: ChainToolEventData[];
  reasoning: Array<{ messageId: string; phase?: string; text: string }>;
  at: number;
  /** 冻结耗时用时间戳（收口或哨兵 paused/终态时写入）。 */
  completedAt?: number;
};

/** 单会话时间线。`runEnded` 标记终态记忆；下一 run 首条链事件到达时重置。 */
export type ChainTimelineState = {
  sessionId: string;
  entries: TimelineNodeEntry[];
  /** Error message persisted from a terminal sentinel frame (e.g. pre-DAG failure). */
  errorMessage?: string;
  /** Active pre-DAG preparing phase label; cleared when the first node event or terminal frame arrives. */
  preparingLabel?: string;
  runEnded?: boolean;
  updatedAt: number;
};

/** escalate findings 单条（severity 二值 + grounding 三字段非空；坏条目单独丢弃）。 */
export type EscalateFindingsItem = {
  subClass?: string;
  severity: 'block' | 'warn';
  quote: string;
  location: string;
  explanation: string;
  attribution?: (typeof REVIEW_ATTRIBUTION_VALUES)[number];
};

/** escalate findings 路由缓存条目（items 空 = 「已审核」锚点；IPC fallback 缺字段时不造数据）。 */
export type PlanEscalateFindingsItem = {
  dimension: string;
  severity: 'hard' | 'soft';
  grounding: string;
  note: string;
};

type EscalateFindingsContext = { route?: string; chapterId?: string; runId?: string; at: number };
export type EscalateFindingsEntry = EscalateFindingsContext &
  (
    | { source?: 'reader-audit'; items: EscalateFindingsItem[] }
    | { source: 'plan-review'; items: PlanEscalateFindingsItem[] }
  );

/** 时间线写回所需的 store 结构面（结构性类型避免循环 import；键全 optional 兼容最小测试 store）。 */
export type ChainTimelineStateFace = {
  chainTimelineBySession?: Record<string, ChainTimelineState>;
  escalateFindingsBySession?: Record<string, EscalateFindingsEntry>;
  reviewResumeErrorBySession?: Record<string, unknown>;
  chainRunBySession?: Record<string, { status: string }>;
  /** 写作页观察链指针（全局量控保护面：当前观察链不降级；可缺省）。 */
  selectedChainSessionId?: string | null;
};

export type ChainTimelineStore<S extends ChainTimelineStateFace = ChainTimelineStateFace> = {
  getState: () => S;
  setState: (partial: Partial<S> | ((state: S) => Partial<S>)) => void;
};

/** 会话 reasoning 总量 cap（design §2.1：如 256K，超则丢最旧 segment LRU）。 */
export const SESSION_REASONING_TOTAL_CAP = 256 * 1024;

/** 全局 reasoning 总预算（UTF-16 code unit 数，与 per-session cap 同口径）。 */
export const GLOBAL_TIMELINE_REASONING_CAP = 2 * 1024 * 1024;

/** 节流 flush 基准窗（mirror chainStreamBuffer BASE_FLUSH_MS；reasoning 已被 per-segment cap 钳制，无长文降频门）。 */
const TIMELINE_FLUSH_MS = 250;

// ── 模块级 pending 缓冲（reasoning delta 高频，不直写 store） ──

type TimelineReasoningPending = {
  /** 流标识 `${nodeId}#${seq}`——新流（新节点 / redo 新 seq）commit 旧段另起。 */
  key: string;
  nodeId: string;
  seq: number;
  /** 当前轮 messageId——同流换 generate 轮 commit 旧段另起（mirror 链缓冲换轮语义）。 */
  messageId: string;
  phase?: string;
  text: string;
};

/** sessionId → 当前 reasoning 待 flush 段（不进 store；跨 flush 窗存活）。 */
const timelinePendingReasoning = new Map<string, TimelineReasoningPending>();

let timelineFlushTimer: ReturnType<typeof setTimeout> | null = null;
let timelineLatestStore: ChainTimelineStore | null = null;

/** 测试 helper：清模块级缓冲 + 停计时器。 */
export function __clearChainTimelineState(): void {
  timelinePendingReasoning.clear();
  if (timelineFlushTimer !== null) {
    clearTimeout(timelineFlushTimer);
    timelineFlushTimer = null;
  }
  timelineLatestStore = null;
}

/** 会话删除时清理模块级缓冲与计时器（store 侧键由 deleteAgentSession 清）。 */
export function forgetChainTimeline(sessionId: string): void {
  timelinePendingReasoning.delete(sessionId);
  if (timelinePendingReasoning.size === 0) stopTimelineFlushTimer();
}

function stopTimelineFlushTimer(): void {
  if (timelineFlushTimer !== null) {
    clearTimeout(timelineFlushTimer);
    timelineFlushTimer = null;
  }
}

// ── store 写入 helper ──

/** 向后扫同 nodeId 的最后一个 entry 下标（到达序 = attempt 序，最后者即当前 attempt）。 */
function lastEntryIndexForNode(entries: TimelineNodeEntry[], nodeId: string): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].nodeId === nodeId) return i;
  }
  return -1;
}

function unfreezeResumedEntry(entry: TimelineNodeEntry, now: number): TimelineNodeEntry {
  return entry.status === 'running' && typeof entry.completedAt === 'number'
    ? { ...entry, at: now - Math.max(0, entry.completedAt - entry.at), completedAt: undefined }
    : entry;
}

/** 泛型 store → 基面 store（mirror chainStreamBuffer asBaseStore：单一写面收口，避泛型 Partial 赋值不可证）。 */
function asTimelineBaseStore<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
): ChainTimelineStore {
  return store as unknown as ChainTimelineStore;
}

function writeTimelineState<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
  mutate: (tl: ChainTimelineState) => ChainTimelineState,
): void {
  const base = asTimelineBaseStore(store);
  const timelines = base.getState().chainTimelineBySession;
  if (timelines === undefined) return; // 最小测试 store 缺省面：不写
  const prev = timelines[sessionId];
  const next = mutate(prev ?? { sessionId, entries: [], updatedAt: Date.now() });
  if (next === prev) return;
  base.setState({ chainTimelineBySession: { ...timelines, [sessionId]: next } });
  enforceGlobalTimelineCap(base); // CR-19：entry 写入后触发全局预算分层保留
}

/** 新 run 重置：清 entries、丢旧 pending，并同点失效旧 escalateFindings 与 resume 错误。 */
function resetIfNewRun<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
): void {
  const base = asTimelineBaseStore(store);
  const timelines = base.getState().chainTimelineBySession;
  if (timelines === undefined) return;
  if (!timelines[sessionId]?.runEnded) return;
  forgetChainTimeline(sessionId);
  const escalate = base.getState().escalateFindingsBySession;
  const hadStaleEscalate = escalate !== undefined && sessionId in escalate;
  const resumeErrors = base.getState().reviewResumeErrorBySession;
  const hadStaleResumeError = resumeErrors !== undefined && sessionId in resumeErrors;
  const nextTimelines = {
    ...timelines,
    [sessionId]: { sessionId, entries: [], updatedAt: Date.now() },
  };
  const patch: Partial<ChainTimelineStateFace> = { chainTimelineBySession: nextTimelines };
  if (hadStaleEscalate) {
    const nextEscalate = { ...escalate };
    delete nextEscalate[sessionId];
    patch.escalateFindingsBySession = nextEscalate;
  }
  if (hadStaleResumeError) {
    const nextResumeErrors = { ...resumeErrors };
    delete nextResumeErrors[sessionId];
    patch.reviewResumeErrorBySession = nextResumeErrors;
  }
  base.setState(patch);
}

/** runEnded 标记写入：同步冻结仍在 running 且未记 completedAt 的节点耗时；等值跳过。 */
function markTimelineEnded<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
  ended: boolean,
  errorMessage?: string,
): void {
  const base = asTimelineBaseStore(store);
  const timelines = base.getState().chainTimelineBySession;
  if (timelines === undefined) return;
  const prev = timelines[sessionId];
  if (!prev) return;
  const hasUnfrozen = prev.entries.some(
    (e) => e.status === 'running' && e.completedAt === undefined,
  );
  if (
    (prev.runEnded ?? false) === ended &&
    prev.preparingLabel === undefined &&
    errorMessage === undefined &&
    !hasUnfrozen
  )
    return;
  const now = Date.now();
  const entries = hasUnfrozen
    ? prev.entries.map((e) =>
        e.status === 'running' && e.completedAt === undefined ? { ...e, completedAt: now } : e,
      )
    : prev.entries;
  base.setState({
    chainTimelineBySession: {
      ...timelines,
      [sessionId]: {
        ...prev,
        entries,
        preparingLabel: undefined,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...(ended || prev.runEnded !== undefined ? { runEnded: ended } : {}),
        ...(errorMessage !== undefined || hasUnfrozen ? { updatedAt: now } : {}),
      },
    },
  });
}

// ── reasoning 量控 ──

function totalReasoningChars(entries: TimelineNodeEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    for (const seg of entry.reasoning) total += seg.text.length;
  }
  return total;
}

/**
 * 会话总量 cap（LRU 丢最旧 segment——entries 到达序扫描、段内首段先丢）。引用稳定：未超限
 * 返回原数组（等值跳过纪律）。
 */
function enforceReasoningTotalCap(entries: TimelineNodeEntry[]): TimelineNodeEntry[] {
  let total = totalReasoningChars(entries);
  if (total <= SESSION_REASONING_TOTAL_CAP) return entries;
  const next = entries.map((e) => ({ ...e, reasoning: [...e.reasoning] }));
  while (total > SESSION_REASONING_TOTAL_CAP) {
    const donor = next.find((e) => e.reasoning.length > 0);
    if (!donor) break;
    total -= donor.reasoning[0].text.length;
    donor.reasoning.shift();
  }
  return next;
}

/** Enforce global reasoning budget by clearing reasoning text, then dropping oldest ended timelines. */
function enforceGlobalTimelineCap(store: ChainTimelineStore): void {
  const state = store.getState();
  const timelines = state.chainTimelineBySession;
  if (timelines === undefined) return;
  let total = 0;
  for (const tl of Object.values(timelines)) total += totalReasoningChars(tl.entries);
  if (total <= GLOBAL_TIMELINE_REASONING_CAP) return;
  const observed = state.selectedChainSessionId ?? null;
  const candidates = Object.values(timelines)
    .filter((tl) => (tl.runEnded ?? false) && tl.sessionId !== observed)
    .sort((a, b) => a.updatedAt - b.updatedAt);
  if (candidates.length === 0) return;
  let next: Record<string, ChainTimelineState> | null = null;
  for (const tl of candidates) {
    if (total <= GLOBAL_TIMELINE_REASONING_CAP) break;
    const chars = totalReasoningChars(tl.entries);
    if (chars === 0) continue;
    total -= chars;
    next ??= { ...timelines };
    next[tl.sessionId] = {
      ...tl,
      entries: tl.entries.map((e) => (e.reasoning.length > 0 ? { ...e, reasoning: [] } : e)),
    };
  }
  for (const tl of candidates) {
    if (total <= GLOBAL_TIMELINE_REASONING_CAP) break;
    next ??= { ...timelines };
    delete next[tl.sessionId];
  }
  if (next !== null) store.setState({ chainTimelineBySession: next });
}

// ── reasoning pending → store 提交 ──

/**
 * pending 段落 store（commit 语义）：目标 = 该 nodeId 当前 attempt entry（最后命中且
 * running；否则新 entry——上一 attempt 已 closed 属环重跑新 attempt）。同 messageId 段原地
 * 更新（flush 窗幂等），异 messageId 追加新段。
 */
function commitTimelineReasoning<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
  pending: TimelineReasoningPending,
): void {
  writeTimelineState(store, sessionId, (tl) => {
    const seg: { messageId: string; phase?: string; text: string } = {
      messageId: pending.messageId,
      ...(pending.phase !== undefined ? { phase: pending.phase } : {}),
      text: pending.text,
    };
    const idx = lastEntryIndexForNode(tl.entries, pending.nodeId);
    if (idx >= 0 && tl.entries[idx].status === 'running') {
      const now = Date.now();
      const target = unfreezeResumedEntry(tl.entries[idx], now);
      const lastSeg = target.reasoning[target.reasoning.length - 1];
      // 等值跳过（mirror 链缓冲 streamText 节流纪律——空转 flush 窗不产 store 写）。
      if (
        target === tl.entries[idx] &&
        lastSeg &&
        lastSeg.messageId === pending.messageId &&
        lastSeg.text === pending.text &&
        (lastSeg.phase ?? undefined) === (pending.phase ?? undefined)
      )
        return tl;
      const reasoning =
        lastSeg?.messageId === pending.messageId
          ? [...target.reasoning.slice(0, -1), seg]
          : [...target.reasoning, seg];
      const entries = [...tl.entries];
      entries[idx] = { ...target, reasoning };
      return {
        ...tl,
        preparingLabel: undefined,
        entries: enforceReasoningTotalCap(entries),
        updatedAt: now,
      };
    }
    return {
      ...tl,
      preparingLabel: undefined,
      entries: enforceReasoningTotalCap([
        ...tl.entries,
        {
          nodeId: pending.nodeId,
          seq: pending.seq,
          status: 'running',
          tools: [],
          reasoning: [seg],
          at: Date.now(),
        },
      ]),
      updatedAt: Date.now(),
    };
  });
}

function ensureTimelineFlushTimer<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
): void {
  timelineLatestStore = asTimelineBaseStore(store); // 泛型方差不可证——经基面收口（asBaseStore 同款）
  if (timelineFlushTimer !== null) return;
  timelineFlushTimer = setTimeout(() => {
    timelineFlushTimer = null;
    const target = timelineLatestStore;
    if (!target || timelinePendingReasoning.size === 0) return;
    for (const [sid, pending] of timelinePendingReasoning) {
      commitTimelineReasoning(target, sid, pending);
    }
    ensureTimelineFlushTimer(target);
  }, TIMELINE_FLUSH_MS);
}

// ── apply 函数族（dispatcher 调用入口） ──

/** chain-delta 到达：text 参与新 run 边界与解冻但不积累；reasoning 节流积累，paused 期跳过。 */
export function applyTimelineChainDelta<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
  data: {
    nodeId: string;
    role?: string;
    phase?: string;
    channel?: 'text' | 'reasoning';
    messageId: string;
    delta: string;
    seq: number;
  },
): void {
  if (store.getState().chainTimelineBySession === undefined) return;
  resetIfNewRun(store, sessionId);
  if (
    data.channel === 'reasoning' &&
    store.getState().chainRunBySession?.[sessionId]?.status === 'paused'
  )
    return;
  const curEntries = store.getState().chainTimelineBySession?.[sessionId]?.entries;
  const hit = curEntries ? lastEntryIndexForNode(curEntries, data.nodeId) : -1;
  if (
    hit >= 0 &&
    curEntries![hit].status === 'running' &&
    curEntries![hit].completedAt !== undefined
  ) {
    writeTimelineState(store, sessionId, (tl) => {
      const idx = lastEntryIndexForNode(tl.entries, data.nodeId);
      const now = Date.now();
      const unfrozen = idx >= 0 ? unfreezeResumedEntry(tl.entries[idx], now) : undefined;
      if (!unfrozen || unfrozen === tl.entries[idx]) return tl;
      const entries = [...tl.entries];
      entries[idx] = unfrozen;
      return { ...tl, preparingLabel: undefined, entries, updatedAt: now };
    });
  }
  if (data.channel !== 'reasoning') return; // text：run 边界判定已过，正文不进时间线

  const key = `${data.nodeId}#${data.seq}`;
  let pending = timelinePendingReasoning.get(sessionId);
  if (!pending || pending.key !== key) {
    // 新流（新节点 / redo 新 seq）——旧段落 store（换流低频，直写），另起 pending。
    if (pending) commitTimelineReasoning(store, sessionId, pending);
    pending = {
      key,
      nodeId: data.nodeId,
      seq: data.seq,
      messageId: data.messageId,
      ...(data.phase !== undefined ? { phase: data.phase } : {}),
      text: '',
    };
    timelinePendingReasoning.set(sessionId, pending);
  } else if (pending.messageId !== data.messageId) {
    // 同流换 generate 轮——旧轮段落 store，新轮另起（「点开实时滚动」关心当前轮思考）。
    commitTimelineReasoning(store, sessionId, pending);
    pending.messageId = data.messageId;
    if (data.phase !== undefined) pending.phase = data.phase;
    else delete pending.phase;
    pending.text = '';
  } else if (data.phase !== undefined) {
    pending.phase = data.phase;
  }
  pending.text += data.delta;
  if (pending.text.length > REASONING_TAIL_CAP) {
    pending.text = pending.text.slice(pending.text.length - REASONING_TAIL_CAP);
  }
  ensureTimelineFlushTimer(store);
}

function flushPendingTimelineReasoning<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
  nodeId?: string,
): void {
  const pending = timelinePendingReasoning.get(sessionId);
  if (!pending || (nodeId !== undefined && pending.nodeId !== nodeId)) return;
  commitTimelineReasoning(store, sessionId, pending);
  forgetChainTimeline(sessionId);
}

function appendTimelineEntry(tl: ChainTimelineState, entry: TimelineNodeEntry): ChainTimelineState {
  return { ...tl, preparingLabel: undefined, entries: [...tl.entries, entry], updatedAt: entry.at };
}

/** chain-tool 到达：追加进当前 attempt entry；无开 entry 则新建。 */
export function applyTimelineTool<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
  data: ChainToolEventData,
): void {
  if (store.getState().chainTimelineBySession === undefined) return;
  resetIfNewRun(store, sessionId);
  writeTimelineState(store, sessionId, (tl) => {
    const idx = lastEntryIndexForNode(tl.entries, data.nodeId);
    const now = Date.now();
    if (idx >= 0 && tl.entries[idx].status === 'running') {
      const entries = [...tl.entries];
      const target = unfreezeResumedEntry(entries[idx], now);
      entries[idx] = { ...target, tools: [...target.tools, data] };
      return { ...tl, preparingLabel: undefined, entries, updatedAt: now };
    }
    return appendTimelineEntry(tl, {
      nodeId: data.nodeId,
      seq: -1, // tool 载荷无流计数——artifact/delta 到达时覆写
      status: 'running',
      tools: [data],
      reasoning: [],
      at: now,
    });
  });
}

/** chain-node-artifact 到达：同 attempt running 时覆写取末帧，否则新开 entry。 */
export function applyTimelineArtifact<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
  data: { nodeId: string; role?: string; seq: number; summary: ChainNodeArtifactSummary },
): void {
  if (store.getState().chainTimelineBySession === undefined) return;
  resetIfNewRun(store, sessionId);
  writeTimelineState(store, sessionId, (tl) => {
    const idx = lastEntryIndexForNode(tl.entries, data.nodeId);
    const now = Date.now();
    if (idx >= 0 && tl.entries[idx].status === 'running') {
      const entries = [...tl.entries];
      const target = unfreezeResumedEntry(entries[idx], now);
      entries[idx] = { ...target, seq: data.seq, summary: data.summary };
      return { ...tl, preparingLabel: undefined, entries, updatedAt: now };
    }
    return appendTimelineEntry(tl, {
      nodeId: data.nodeId,
      seq: data.seq,
      status: 'running',
      summary: data.summary,
      tools: [],
      reasoning: [],
      at: now,
    });
  });
}

/** chain-node-done：普通 nodeId 收口；哨兵帧冻结耗时并处理终态/paused。 */
export function applyTimelineNodeDone<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
  data: { nodeId: string; status: string; error?: string; phaseLabel?: string },
): void {
  if (store.getState().chainTimelineBySession === undefined) return;

  if (data.nodeId === CHAIN_RUN_SENTINEL_NODE_ID) {
    if (data.status === 'running') {
      resetIfNewRun(store, sessionId);
      const phaseLabel =
        typeof data.phaseLabel === 'string' && data.phaseLabel.trim()
          ? data.phaseLabel.trim()
          : undefined;
      writeTimelineState(store, sessionId, () => ({
        sessionId,
        entries: [],
        ...(phaseLabel !== undefined ? { preparingLabel: phaseLabel } : {}),
        runEnded: false,
        updatedAt: Date.now(),
      }));
      return;
    }
    flushPendingTimelineReasoning(store, sessionId);
    const ended = data.status !== 'paused';
    const errorMessage =
      typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined;
    const prev = asTimelineBaseStore(store).getState().chainTimelineBySession?.[sessionId];
    if (errorMessage !== undefined && !prev) {
      const now = Date.now();
      writeTimelineState(store, sessionId, (tl) => ({
        ...tl,
        preparingLabel: undefined,
        errorMessage,
        runEnded: ended,
        updatedAt: now,
      }));
    } else {
      markTimelineEnded(store, sessionId, ended, errorMessage);
    }
    if (ended) enforceGlobalTimelineCap(asTimelineBaseStore(store));
    return;
  }

  resetIfNewRun(store, sessionId);

  // 该节点流收口——pending 尾巴先落（mirror CR-T1-051：node-done 命中流节点）。
  flushPendingTimelineReasoning(store, sessionId, data.nodeId);

  const status: TimelineNodeEntry['status'] =
    data.status === 'error' ? 'error' : data.status === 'blocked' ? 'blocked' : 'done';
  writeTimelineState(store, sessionId, (tl) => {
    const idx = lastEntryIndexForNode(tl.entries, data.nodeId);
    const now = Date.now();
    if (idx >= 0) {
      if (tl.entries[idx].status !== 'running') {
        return tl.preparingLabel !== undefined ? { ...tl, preparingLabel: undefined } : tl;
      }
      const entries = [...tl.entries];
      entries[idx] = { ...entries[idx], status, completedAt: entries[idx].completedAt ?? now };
      return { ...tl, preparingLabel: undefined, entries, updatedAt: now };
    }
    return appendTimelineEntry(tl, {
      nodeId: data.nodeId,
      seq: -1,
      status,
      tools: [],
      reasoning: [],
      at: now,
      completedAt: now,
    });
  });
}

/** Fallback timeline finalization when a turn finishes without a terminal sentinel frame. */
export function finalizeChainTimeline<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
): void {
  flushPendingTimelineReasoning(store, sessionId);
  if (store.getState().chainRunBySession?.[sessionId]?.status === 'paused') return;
  markTimelineEnded(store, sessionId, true);
  enforceGlobalTimelineCap(asTimelineBaseStore(store)); // CR-19：finalize 终态标记后触发
}

// ── escalate findings 路由（design §2.2 / F5） ──

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * findings 条目级防御投影（mirror agent chainRunner extractEscalateFindings 语义 + ui
 * ReviewFindingsCard extractReaderAuditFindings 守卫形态）：severity 二值过滤、grounding
 * 三字段（quote/location/explanation）非空硬要求、attribution 枚举外丢弃。**坏条目单独
 * 丢不弃整批**；items 空数组合法（「已审核」锚点语义）。
 */
export function projectEscalateFindingItems(rawItems: unknown): EscalateFindingsItem[] {
  if (!Array.isArray(rawItems)) return [];
  const items: EscalateFindingsItem[] = [];
  for (const raw of rawItems) {
    const f = recordOf(raw);
    if (!f) continue;
    if (f.severity !== 'block' && f.severity !== 'warn') continue; // drop info 噪声
    const quote = typeof f.quote === 'string' ? f.quote : '';
    const location = typeof f.location === 'string' ? f.location : '';
    const explanation = typeof f.explanation === 'string' ? f.explanation : '';
    if (!quote || !location || !explanation) continue; // grounding 硬要求
    const attribution = REVIEW_ATTRIBUTION_VALUES.find((v) => v === f.attribution);
    items.push({
      severity: f.severity,
      quote,
      location,
      explanation,
      ...(typeof f.subClass === 'string' ? { subClass: f.subClass } : {}),
      ...(attribution !== undefined ? { attribution } : {}),
    });
  }
  return items;
}

/** Plan grounding names task-card fields; it is never a manuscript quotation. */
export function projectPlanEscalateFindingItems(rawItems: unknown): PlanEscalateFindingsItem[] {
  if (!Array.isArray(rawItems)) return [];
  const items: PlanEscalateFindingsItem[] = [];
  for (const raw of rawItems) {
    const item = recordOf(raw);
    if (
      !item ||
      (item.severity !== 'hard' && item.severity !== 'soft') ||
      typeof item.dimension !== 'string' ||
      !item.dimension.trim() ||
      typeof item.grounding !== 'string' ||
      !item.grounding.trim() ||
      typeof item.note !== 'string' ||
      !item.note.trim()
    )
      continue;
    items.push({
      dimension: item.dimension,
      severity: item.severity,
      grounding: item.grounding,
      note: item.note,
    });
  }
  return items;
}

export function extractPlanEscalateFromSummary(
  value: unknown,
  chapterId?: string,
): Extract<EscalateFindingsEntry, { source: 'plan-review' }> | null {
  const summary = recordOf(value);
  const plan = recordOf(summary?.planEscalate);
  if (
    !plan ||
    plan.verdict !== 'escalate' ||
    plan.loopLabel !== 'plan' ||
    !Array.isArray(plan.findings)
  )
    return null;
  return {
    source: 'plan-review',
    route: 'escalate',
    ...(chapterId ? { chapterId } : {}),
    ...(typeof summary?.runId === 'string' && summary.runId.trim() ? { runId: summary.runId } : {}),
    items: projectPlanEscalateFindingItems(plan.findings),
    at: Date.now(),
  };
}

/** Exact committed pause shared by the separate plan and chapter-review projections. */
export function projectCommittedChapterPause(
  messages: readonly AgentMessage[],
  run: { runId?: string; status: string; updatedAt: number } | undefined,
): { metadata: Record<string, unknown>; at: number } | null {
  if (!run?.runId?.trim() || run.status !== 'paused' || !Number.isFinite(run.updatedAt))
    return null;
  let latest: { metadata: unknown; at: number; committed: boolean } | undefined;
  for (const message of messages) {
    if (message.role !== 'tool' || message.childSource !== undefined) continue;
    for (const result of message.toolResults ?? []) {
      if ((result.toolName ?? result.toolId) !== 'write_chapter') continue;
      latest = {
        metadata: result.metadata,
        at: message.createdAt,
        committed: typeof message.nativeEntryId === 'string' && message.nativeEntryId.length > 0,
      };
    }
  }
  if (!latest?.committed || !Number.isFinite(latest.at) || run.updatedAt > latest.at) return null;
  const metadata = recordOf(latest.metadata);
  const summary = recordOf(metadata?.summary);
  if (
    metadata?.chainRunId !== run.runId ||
    summary?.runId !== run.runId ||
    summary.status !== 'paused'
  )
    return null;
  return { metadata, at: latest.at };
}

/** Restore only an unconsumed, exact committed plan pause. */
export function projectPlanReviewHistory(
  messages: readonly AgentMessage[],
  run: { runId?: string; status: string; updatedAt: number } | undefined,
): EscalateFindingsEntry | null {
  const pause = projectCommittedChapterPause(messages, run);
  if (!pause) return null;
  const entry = extractEscalateFindingsFromMetadata(pause.metadata);
  return entry?.source === 'plan-review' ? { ...entry, at: pause.at } : null;
}

/**
 * leader 消息 tool metadata 松散通道抽取（write-chapter.ts 裁决载荷
 * `metadata.findings {source, route, chapterId?, items}`）。source 两值外 / items 非数组 →
 * null（不认）；条目级坏形态由 projectEscalateFindingItems 单独丢。
 */
export function extractEscalateFindingsFromMetadata(
  metadata: unknown,
): EscalateFindingsEntry | null {
  const meta = recordOf(metadata);
  if (!meta) return null;
  const findings = recordOf(meta.findings);
  if (!findings) return null;
  if (findings.source !== 'reader-audit' && findings.source !== 'plan-review') return null;
  if (!Array.isArray(findings.items)) return null;
  const context = {
    ...(typeof meta.chainRunId === 'string' ? { runId: meta.chainRunId } : {}),
    route: typeof findings.route === 'string' ? findings.route : '',
    ...(typeof findings.chapterId === 'string' ? { chapterId: findings.chapterId } : {}),
    at: Date.now(),
  };
  return findings.source === 'plan-review'
    ? { ...context, source: 'plan-review', items: projectPlanEscalateFindingItems(findings.items) }
    : { ...context, source: 'reader-audit', items: projectEscalateFindingItems(findings.items) };
}

/**
 * 写 escalateFindingsBySession[sessionId]（replace 语义——redo 仍 escalate 时挂 redo 的
 * findings，最新帧胜）。最小测试 store 缺省面不写。
 */
export function setEscalateFindings<S extends ChainTimelineStateFace>(
  store: ChainTimelineStore<S>,
  sessionId: string,
  entry: EscalateFindingsEntry,
): void {
  const base = asTimelineBaseStore(store);
  const state = base.getState();
  if (state.escalateFindingsBySession === undefined) return;
  base.setState({
    escalateFindingsBySession: { ...state.escalateFindingsBySession, [sessionId]: entry },
  });
}
