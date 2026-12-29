import {
  chainModelFallbackSchema,
  chainModelHistorySchema,
  chainModelSelectedSchema,
} from '@closure/shared-contracts';
import type { ModelConfig, ModelRef, RunChapterChainSummary } from '@closure/shared-contracts';
import type { AgentMessage } from '../api/agent';
import { modelDisplayName } from '../model/modelDisplay';
import { noteSessionRunActivity } from './agentRunPhaseTracker';
import {
  clearChapterReviewResumeError,
  clearEscalateFindingsForSession,
} from './domainActiveRunRegistry';
import { sameProjectPath } from './projectRunBusy';
import { chainNodeLabel } from './chainNodeOrder';
import {
  CHAIN_RUN_SENTINEL_NODE_ID,
  isChainModelSelectedData,
  REASONING_TAIL_CAP,
  TERMINAL_STATUSES,
  type ChainBufferState,
  type ChainBufferStore,
  type ChainModelSelectedData,
  type ChainModelSelection,
  type ChainNodeArtifactData,
  type ChainNodeArtifactFindingRow,
  type ChainNodeArtifactSummary,
  type ChainNodeDonePauseKind,
  type ChainRunState,
  type ChainRunStatus,
  type ChainToolEventData,
} from './chainStreamTypes';

export {
  CHAIN_RUN_SENTINEL_NODE_ID,
  isChainModelSelectedData,
  REASONING_TAIL_CAP,
  type ChainBufferState,
  type ChainBufferStore,
  type ChainModelSelectedData,
  type ChainModelSelection,
  type ChainNodeArtifactData,
  type ChainNodeArtifactFindingRow,
  type ChainNodeArtifactSummary,
  type ChainNodeDonePauseKind,
  type ChainRunState,
  type ChainRunStatus,
  type ChainToolEventData,
} from './chainStreamTypes';
export {
  CHAIN_COMPACT_NODE_ORDER,
  CHAIN_NODE_ORDER,
  chainNodeLabel,
  isCompactChainObserved,
  resolveChainNodeOrder,
  resolveChainRunTotalSteps,
  resolveObservedChainPostWriteMode,
  type ObservedChainPostWriteMode,
} from './chainNodeOrder';

// Chapter-chain stream buffer & run state (throttled text flush + separate reasoning tail buffer).
// Terminal frames keep accumulated text; non-sentinel events after terminal reset for a new run.

type ChainBufferEntry = {
  /** 流标识 `${nodeId}#${seq}`——新流（redo 重跑 seq+1）开新段。 */
  key: string;
  nodeId: string;
  role: string;
  phase: string | null;
  /** 当前轮 messageId（makeAgentLoop 预分配轮 assistantId）——同流内换轮 = 新段。 */
  messageId: string;
  text: string;
  /** Per-entry last flush timestamp for independent >20K throttling. */
  lastFlushAt: number;
};

/** sessionId → 当前流缓冲（不进 store；跨 flush 窗存活）。 */
const chainBuffers = new Map<string, ChainBufferEntry>();

/** Separate reasoning tail buffer (does not affect text streaming or card creation). */
type ChainReasoningEntry = { key: string; nodeId: string; messageId: string; text: string };
/** sessionId → 当前 reasoning 尾窗（flush 写 reasoningPreview）。 */
const chainReasoningBuffers = new Map<string, ChainReasoningEntry>();
function noChainBuffersLeft(): boolean {
  return chainBuffers.size === 0 && chainReasoningBuffers.size === 0;
}

let rafId: number | null = null;
let bgFlushTimer: ReturnType<typeof setTimeout> | null = null;

/** rAF 16ms foreground batching; >20K chars throttle to 64ms (~15 FPS); hidden tab falls back to 120ms. */
const LONG_FLUSH_MS = 64;
const HIDDEN_TAB_FLUSH_MS = 120;
const FALLBACK_FRAME_MS = 16;
const LONG_TEXT_THRESHOLD = 20000;

let latestStore: ChainBufferStore | null = null;

function cancelPendingChainRaf(): void {
  if (rafId !== null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (bgFlushTimer !== null) {
    clearTimeout(bgFlushTimer);
    bgFlushTimer = null;
  }
}

/** 测试 helper：清模块级缓冲 + 停计时器。 */
export function __clearChainStreamState(): void {
  chainBuffers.clear();
  chainReasoningBuffers.clear();
  cancelPendingChainRaf();
  latestStore = null;
}

function asBaseStore<S extends ChainBufferState>(store: ChainBufferStore<S>): ChainBufferStore {
  return store as unknown as ChainBufferStore;
}

function writeForSession(
  store: ChainBufferStore,
  sessionId: string,
  patch: (prev: ChainRunState | undefined) => ChainRunState,
): void {
  const state = store.getState();
  const prev = state.chainRunBySession[sessionId];
  const next = patch(prev);
  if (prev === next) return;
  store.setState({ chainRunBySession: { ...state.chainRunBySession, [sessionId]: next } });
}

function freshRun(sessionId: string, runId?: string, previous?: ChainRunState): ChainRunState {
  const now = Date.now();
  return {
    sessionId,
    ...(runId ? { runId } : {}),
    ...(runId && previous?.runId === runId && previous.modelSelections
      ? { modelSelections: previous.modelSelections }
      : {}),
    status: 'running',
    completedNodes: [],
    currentNodeId: null,
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    startedAt: now,
    updatedAt: now,
  };
}

const sameModelRef = (a: ModelRef, b: ModelRef) => a.keyId === b.keyId && a.modelId === b.modelId;
const sameModelScope = (
  a: Pick<ChainModelSelectedData, 'nodeId' | 'role' | 'phase'>,
  b: Pick<ChainModelSelectedData, 'nodeId' | 'role' | 'phase'>,
) => a.nodeId === b.nodeId && a.role === b.role && a.phase === b.phase;

/** New run frames retire the prior run's display facts before the next model is selected. */
export function applyChainRunBoundary<S extends ChainBufferState>(
  store: ChainBufferStore<S>,
  sessionId: string,
  runId: string | undefined,
): void {
  if (typeof runId !== 'string' || !runId.trim()) return;
  const base = asBaseStore(store);
  const prev = base.getState().chainRunBySession[sessionId];
  if (!prev || prev.runId === runId) return;
  if (prev.runId !== undefined || TERMINAL_STATUSES.has(prev.status)) {
    forgetChainRunBuffer(sessionId);
    clearChapterReviewResumeError(sessionId);
    clearEscalateFindingsForSession(sessionId);
    writeForSession(base, sessionId, () => freshRun(sessionId, runId));
  } else {
    writeForSession(base, sessionId, () => ({ ...prev, runId }));
  }
}

/** Model identity can arrive before text, or restore a completed checkpoint without changing its end time. */
export function applyChainModelSelected<S extends ChainBufferState>(
  store: ChainBufferStore<S>,
  sessionId: string,
  data: ChainModelSelectedData,
  name?: string,
): void {
  if (!isChainModelSelectedData(data)) return;
  const base = asBaseStore(store);
  applyChainRunBoundary(base, sessionId, data.runId);
  writeForSession(base, sessionId, (prev) => {
    const run = prev ?? freshRun(sessionId, data.runId);
    const existing = run.modelSelections?.find((entry) => sameModelScope(entry, data));
    const unchangedRef = existing && sameModelRef(existing.modelRef, data.modelRef);
    const notice = run.modelSwitch;
    const fallback =
      notice?.runId === data.runId &&
      notice.nodeId === data.nodeId &&
      notice.role === data.role &&
      notice.phase === data.phase &&
      sameModelRef(notice.to, data.modelRef)
        ? { from: notice.from, name: notice.fromName ?? notice.from.modelId, reason: notice.reason }
        : unchangedRef
          ? existing.fallback
          : undefined;
    const record: ChainModelSelection = {
      ...data,
      modelRef: { ...data.modelRef },
      name: unchangedRef ? (existing.name ?? name) : name,
      ...(fallback ? { fallback } : {}),
    };
    return {
      ...run,
      runId: data.runId,
      modelSelections: [
        ...(run.modelSelections ?? []).filter((entry) => !sameModelScope(entry, data)),
        record,
      ],
    };
  });
}

/** Read only committed write_chapter metadata, never current task-model assignments. */
export function hydrateChainModelHistory<S extends ChainBufferState>(
  store: ChainBufferStore<S>,
  sessionId: string,
  messages: readonly AgentMessage[],
  modelConfig?: ModelConfig,
): boolean {
  let latest:
    | { runId: string; status: ChainRunStatus; at: number; metadata: Record<string, unknown> }
    | undefined;
  for (const message of messages) {
    if (message.role !== 'tool' || message.childSource !== undefined) continue;
    for (const result of message.toolResults ?? []) {
      if ((result.toolName ?? result.toolId) !== 'write_chapter') continue;
      const raw = result.metadata;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const metadata = raw as Record<string, unknown>;
      const summary = metadata.summary as { runId?: unknown; status?: unknown } | undefined;
      const runId = metadata.chainRunId;
      if (
        typeof runId !== 'string' ||
        !runId.trim() ||
        !Array.isArray(metadata.chainModelSelections) ||
        !summary ||
        (summary.runId !== undefined && summary.runId !== runId)
      )
        continue;
      const status = summary.status;
      if (
        status !== 'completed' &&
        status !== 'aborted' &&
        status !== 'error' &&
        status !== 'paused' &&
        status !== 'blocked' &&
        status !== 'interrupted'
      )
        continue;
      latest = {
        runId,
        status: status === 'blocked' ? 'error' : status,
        at: message.createdAt,
        metadata,
      };
    }
  }
  if (!latest) return false;
  return hydrateChainModelRecord(store, sessionId, latest, modelConfig);
}

/** Latest strict project/session/run projection can include a resumed run after the initial tool result. */
export function hydrateChainModelProjection<S extends ChainBufferState>(
  store: ChainBufferStore<S>,
  sessionId: string,
  projectPath: string,
  value: unknown,
  modelConfig?: ModelConfig,
): boolean {
  if (!Array.isArray(value)) return false;
  let latest: import('@closure/shared-contracts').ChainModelHistory | undefined;
  for (const raw of value) {
    const parsed = chainModelHistorySchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.sessionId !== sessionId ||
      !sameProjectPath(parsed.data.projectPath, projectPath) ||
      parsed.data.modelSelections.some((entry) => entry.runId !== parsed.data.runId) ||
      parsed.data.modelFallbacks.some((entry) => entry.runId !== parsed.data.runId)
    )
      continue;
    latest = parsed.data;
  }
  if (!latest || latest.updatedAt === undefined) return false;
  const status = latest.status;
  if (
    status !== 'completed' &&
    status !== 'paused' &&
    status !== 'error' &&
    status !== 'aborted' &&
    status !== 'blocked' &&
    status !== 'interrupted'
  )
    return false;
  return hydrateChainModelRecord(
    store,
    sessionId,
    {
      runId: latest.runId,
      status: status === 'blocked' ? 'error' : status,
      at: latest.updatedAt,
      metadata: {
        chainModelSelections: latest.modelSelections,
        chainModelFallbacks: latest.modelFallbacks,
        ...(latest.completedNodes !== undefined ? { completedNodes: latest.completedNodes } : {}),
        ...(latest.completedNodeCount !== undefined
          ? { completedNodeCount: latest.completedNodeCount }
          : {}),
        ...(latest.totalNodeCount !== undefined ? { totalNodeCount: latest.totalNodeCount } : {}),
        ...(latest.failedNodeId !== undefined ? { failedNodeId: latest.failedNodeId } : {}),
        ...(latest.resumable !== undefined ? { resumable: latest.resumable } : {}),
        ...(latest.partialDraftSaved !== undefined
          ? { partialDraftSaved: latest.partialDraftSaved }
          : {}),
      },
    },
    modelConfig,
  );
}

/** A guarded resume IPC return is a new live observation, rather than an old history read. */
export function hydrateChainModelSummary<S extends ChainBufferState>(
  store: ChainBufferStore<S>,
  sessionId: string,
  summary: RunChapterChainSummary,
  modelConfig?: ModelConfig,
): boolean {
  const status = summary.status;
  if (
    !summary.runId ||
    !Array.isArray(summary.modelSelections) ||
    (status !== 'completed' &&
      status !== 'paused' &&
      status !== 'error' &&
      status !== 'aborted' &&
      status !== 'blocked')
  )
    return false;
  return hydrateChainModelRecord(
    store,
    sessionId,
    {
      runId: summary.runId,
      status: status === 'blocked' ? 'error' : status,
      at: Date.now(),
      metadata: {
        chainModelSelections: summary.modelSelections,
        chainModelFallbacks: summary.modelFallbacks,
        resumable: summary.resumable,
        failedNodeId: summary.failedNodeId,
        completedNodeCount: summary.completedNodeCount,
        completedNodes: summary.completedNodes,
        partialDraftSaved: summary.partialDraftSaved,
      },
    },
    modelConfig,
    true,
  );
}

function extractChainProgressMeta(
  meta: Record<string, unknown> | undefined,
  summary?: Record<string, unknown>,
) {
  const pick = (k: string) => (meta?.[k] !== undefined ? meta[k] : summary?.[k]);
  const rawNodes = pick('completedNodes');
  const completedNodes = Array.isArray(rawNodes)
    ? rawNodes.filter((id): id is string => typeof id === 'string')
    : undefined;
  const rawFailed = pick('failedNodeId');
  const rawCount = pick('completedNodeCount');
  const rawTotal = pick('totalNodeCount');
  const rawResumable = pick('resumable');
  const rawPartial = pick('partialDraftSaved');
  return {
    resumable: typeof rawResumable === 'boolean' ? rawResumable : undefined,
    failedNodeId: typeof rawFailed === 'string' && rawFailed.trim() ? rawFailed.trim() : undefined,
    completedNodes,
    completedNodeCount:
      typeof rawCount === 'number' && Number.isFinite(rawCount) ? rawCount : completedNodes?.length,
    totalNodeCount: typeof rawTotal === 'number' && rawTotal > 0 ? rawTotal : undefined,
    partialDraftSaved: typeof rawPartial === 'boolean' ? rawPartial : undefined,
  };
}

function applyProgressMeta(cur: ChainRunState, p: ReturnType<typeof extractChainProgressMeta>) {
  return {
    ...(p.resumable !== undefined ? { resumable: p.resumable } : {}),
    ...(p.failedNodeId !== undefined
      ? { failedNodeId: p.failedNodeId, errorNodeId: cur.errorNodeId ?? p.failedNodeId }
      : {}),
    ...(p.completedNodes && p.completedNodes.length > cur.completedNodes.length
      ? { completedNodes: p.completedNodes }
      : {}),
    ...(p.completedNodeCount !== undefined
      ? { completedNodeCount: Math.max(cur.completedNodeCount ?? 0, p.completedNodeCount) }
      : {}),
    ...(p.totalNodeCount !== undefined ? { totalNodeCount: p.totalNodeCount } : {}),
    ...(p.partialDraftSaved !== undefined ? { partialDraftSaved: p.partialDraftSaved } : {}),
  };
}

function hydrateChainModelRecord<S extends ChainBufferState>(
  store: ChainBufferStore<S>,
  sessionId: string,
  latest: { runId: string; status: ChainRunStatus; at: number; metadata: Record<string, unknown> },
  modelConfig?: ModelConfig,
  liveResult = false,
): boolean {
  const base = asBaseStore(store);
  const prev = base.getState().chainRunBySession[sessionId];
  // A read captured before an active/resumed run cannot roll its live facts back.
  const sameRun = prev?.runId === latest.runId;
  if (
    !liveResult &&
    (prev?.status === 'running' || (prev && !sameRun && prev.updatedAt >= latest.at))
  )
    return false;
  const olderSameRun = !liveResult && sameRun && prev!.updatedAt >= latest.at;
  // Coarse history timestamps can tie the original pause and its eventual outcome.
  // A tied terminal fact wins over pause in either read order; model facts keep their existing fence.
  const tiedTerminal =
    !liveResult &&
    sameRun &&
    prev!.updatedAt === latest.at &&
    prev!.status === 'paused' &&
    TERMINAL_STATUSES.has(latest.status);
  writeForSession(base, sessionId, () => ({
    ...freshRun(sessionId, latest.runId, sameRun ? prev : undefined),
    ...(sameRun ? prev : {}),
    status: 'running',
  }));
  const records: ChainModelSelectedData[] = [];
  for (const raw of latest.metadata.chainModelSelections as unknown[]) {
    const selected = chainModelSelectedSchema.safeParse(raw);
    if (selected.success && selected.data.runId === latest.runId) {
      const index = records.findIndex((record) => sameModelScope(record, selected.data));
      if (index < 0) records.push(selected.data);
      else records[index] = selected.data;
    }
  }
  for (const selected of records) {
    if (olderSameRun && prev!.modelSelections?.some((entry) => sameModelScope(entry, selected)))
      continue;
    applyChainModelSelected(
      base,
      sessionId,
      selected,
      modelDisplayName(modelConfig, selected.modelRef),
    );
  }
  if (Array.isArray(latest.metadata.chainModelFallbacks)) {
    for (const raw of latest.metadata.chainModelFallbacks) {
      const fallback = chainModelFallbackSchema.safeParse(raw);
      if (fallback.success && fallback.data.runId === latest.runId) {
        if (
          olderSameRun &&
          prev!.modelSelections?.some(
            (entry) => sameModelScope(entry, fallback.data) && entry.fallback !== undefined,
          )
        )
          continue;
        applyChainModelFallback(
          base,
          sessionId,
          fallback.data,
          modelDisplayName(modelConfig, fallback.data.from),
        );
      }
    }
  }
  const progress = extractChainProgressMeta(
    latest.metadata,
    latest.metadata.summary as Record<string, unknown> | undefined,
  );
  writeForSession(base, sessionId, (run) => ({
    ...run!,
    status: olderSameRun && !tiedTerminal ? prev!.status : latest.status,
    streaming: false,
    ...applyProgressMeta(run!, progress),
    updatedAt:
      sameRun && (olderSameRun || TERMINAL_STATUSES.has(prev!.status))
        ? prev!.updatedAt
        : latest.at,
  }));
  return true;
}

/**
 * chain-delta 到达：终态后首条 delta = 新 run；text 车道按 (nodeId, seq) 开段并写 streamText。
 * reasoning 车道仅在节点/准备态变化时推进 currentNodeId（不建卡/不动正文车道）；paused 态跳过
 * late reasoning（CR-21）。
 */
export function applyChainDelta<S extends ChainBufferState>(
  store: ChainBufferStore<S>,
  sessionId: string,
  data: {
    runId?: string;
    nodeId: string;
    role: string;
    phase?: string;
    channel?: 'text' | 'reasoning';
    messageId: string;
    delta: string;
    seq: number;
  },
): void {
  const base = asBaseStore(store);
  applyChainRunBoundary(base, sessionId, data.runId);
  if (data.channel === 'reasoning') {
    const prevRun = base.getState().chainRunBySession[sessionId];
    if (prevRun?.status === 'paused') return; // CR-21：paused 态跳过 reasoning 缓冲写入
    noteSessionRunActivity(sessionId, { channel: 'reasoning' });
    if (
      prevRun &&
      !TERMINAL_STATUSES.has(prevRun.status) &&
      data.nodeId &&
      (prevRun.currentNodeId !== data.nodeId || prevRun.preparingLabel !== undefined)
    ) {
      writeForSession(base, sessionId, (p) => ({
        ...(p ?? prevRun),
        currentNodeId: data.nodeId,
        status: 'running',
        preparingLabel: undefined,
        updatedAt: Date.now(),
      }));
    }
    appendChainReasoning(sessionId, data);
    ensureFlushTimer(base);
    return;
  }
  noteSessionRunActivity(sessionId, { channel: 'text', firstDelta: true });
  const state = base.getState();
  const prev = state.chainRunBySession[sessionId];
  if (prev === undefined || TERMINAL_STATUSES.has(prev.status) || prev.status === 'paused') {
    if (prev === undefined || TERMINAL_STATUSES.has(prev.status)) {
      clearChapterReviewResumeError(sessionId);
    }
    // 终态后首条 delta = 新 run（重置）；paused 后 delta = redo 重跑已开流 → 回 running
    //（精简态只属于「停在 checkpoint 等审阅」窗口）。delta 只在 run 在途时流动。
    writeForSession(base, sessionId, (p) =>
      p === undefined || TERMINAL_STATUSES.has(p.status)
        ? freshRun(sessionId, data.runId, p)
        : { ...p, status: 'running', streaming: true, updatedAt: Date.now() },
    );
  }

  const key = `${data.nodeId}#${data.seq}`;
  let entry = chainBuffers.get(sessionId);
  if (!entry || entry.key !== key) {
    entry = {
      key,
      nodeId: data.nodeId,
      role: data.role,
      phase: data.phase ?? null,
      messageId: data.messageId,
      text: '',
      lastFlushAt: Date.now(),
    };
    chainBuffers.set(sessionId, entry);
    writeForSession(base, sessionId, (p) => ({
      ...(p ?? freshRun(sessionId)),
      streamNodeId: data.nodeId,
      streamRole: data.role,
      streamPhase: data.phase ?? null,
      streamText: '',
      preparingLabel: undefined,
      streaming: true,
      updatedAt: Date.now(),
    }));
  } else if (entry.messageId !== data.messageId) {
    // 同流内换 generate 轮（阶段二查询轮后另起写作轮）——新轮文本另起一段。
    entry.messageId = data.messageId;
    entry.text = '';
    if (base.getState().chainRunBySession[sessionId]?.preparingLabel !== undefined) {
      writeForSession(base, sessionId, (p) =>
        p ? { ...p, preparingLabel: undefined, updatedAt: Date.now() } : freshRun(sessionId),
      );
    }
  } else {
    entry.phase = data.phase ?? entry.phase;
    if (base.getState().chainRunBySession[sessionId]?.preparingLabel !== undefined) {
      writeForSession(base, sessionId, (p) =>
        p ? { ...p, preparingLabel: undefined, updatedAt: Date.now() } : freshRun(sessionId),
      );
    }
  }
  entry.text += data.delta;
  ensureFlushTimer(base);
}

/**
 * reasoning 增量入独立缓冲（09-13 子2 W1 R5）：per-session 单槽——新流（新 nodeId#seq）重开段、
 * 同流换 messageId 轮重置（mirror 正文 entry 语义，M3）；追加后超 REASONING_TAIL_CAP 保尾弃头。
 * **零 store 副作用**（不建卡 / 不写正文——flush 窗到点由 flushChainReasoning 写 reasoningPreview）。
 */
function appendChainReasoning(
  sessionId: string,
  data: { nodeId: string; messageId: string; delta: string; seq: number },
): void {
  const key = `${data.nodeId}#${data.seq}`;
  let entry = chainReasoningBuffers.get(sessionId);
  if (!entry || entry.key !== key) {
    // 新流（新节点 / redo 新 seq）——重开段（旧流尾窗整体替换，单槽语义）。
    entry = { key, nodeId: data.nodeId, messageId: data.messageId, text: '' };
    chainReasoningBuffers.set(sessionId, entry);
  } else if (entry.messageId !== data.messageId) {
    // 同流内换 generate 轮——新轮思考另起（「点开实时滚动」关心当前轮思考）。
    entry.messageId = data.messageId;
    entry.text = '';
  }
  entry.text += data.delta;
  if (entry.text.length > REASONING_TAIL_CAP) {
    entry.text = entry.text.slice(entry.text.length - REASONING_TAIL_CAP);
  }
}

/** Record fallback switch info on the chain run without preemptively creating a card. */
export function applyChainModelFallback<S extends ChainBufferState>(
  store: ChainBufferStore<S>,
  sessionId: string,
  data: {
    from: { keyId: string; modelId: string };
    to: { keyId: string; modelId: string };
    reason: string;
    nodeId: string;
    role?: string;
    runId?: string;
    phase?: string;
  },
  fromName?: string,
): void {
  const base = asBaseStore(store);
  let prev = base.getState().chainRunBySession[sessionId];
  const qualifiedScope =
    typeof data.runId === 'string' &&
    data.runId.trim().length > 0 &&
    typeof data.role === 'string' &&
    data.role.trim().length > 0;
  if (prev === undefined) {
    if (!qualifiedScope) return;
    writeForSession(base, sessionId, () => freshRun(sessionId, data.runId));
    prev = base.getState().chainRunBySession[sessionId];
  }
  if (data.runId !== undefined && prev.runId !== data.runId) return;
  const terminal = TERMINAL_STATUSES.has(prev.status);
  if (terminal && !qualifiedScope) return;
  writeForSession(base, sessionId, (p) => ({
    ...(p ?? prev),
    modelSwitch: {
      from: data.from,
      to: data.to,
      reason: data.reason,
      nodeLabel: chainNodeLabel(data.nodeId),
      at: Date.now(),
      ...(data.runId ? { runId: data.runId } : {}),
      nodeId: data.nodeId,
      ...(data.role !== undefined ? { role: data.role } : {}),
      ...(data.phase !== undefined ? { phase: data.phase } : {}),
      ...(fromName ? { fromName } : {}),
    },
    modelSelections: (p?.modelSelections ?? []).map((selection) =>
      data.runId === selection.runId &&
      data.nodeId === selection.nodeId &&
      data.role === selection.role &&
      data.phase === selection.phase &&
      sameModelRef(selection.modelRef, data.to)
        ? {
            ...selection,
            fallback: {
              from: { ...data.from },
              name:
                selection.fallback && sameModelRef(selection.fallback.from, data.from)
                  ? selection.fallback.name
                  : (fromName ?? data.from.modelId),
              reason: data.reason,
            },
          }
        : selection,
    ),
    updatedAt: terminal ? prev.updatedAt : Date.now(),
  }));
}

export function applyChainNodeDone<S extends ChainBufferState>(
  store: ChainBufferStore<S>,
  sessionId: string,
  data: {
    runId?: string;
    nodeId: string;
    status: string;
    error?: string;
    phaseLabel?: string;
    metadata?: {
      resumable?: unknown;
      failedNodeId?: unknown;
      completedNodes?: unknown;
      completedNodeCount?: unknown;
      totalNodeCount?: unknown;
      partialDraftSaved?: unknown;
    };
  },
): void {
  const base = asBaseStore(store);
  applyChainRunBoundary(base, sessionId, data.runId);

  if (data.nodeId === CHAIN_RUN_SENTINEL_NODE_ID) {
    if (data.status === 'running') {
      noteSessionRunActivity(sessionId);
      const prevRun = base.getState().chainRunBySession[sessionId];
      if (prevRun === undefined || TERMINAL_STATUSES.has(prevRun.status)) {
        clearChapterReviewResumeError(sessionId);
        clearEscalateFindingsForSession(sessionId);
      }
      const phaseLabel =
        typeof data.phaseLabel === 'string' && data.phaseLabel.trim()
          ? data.phaseLabel.trim()
          : undefined;
      const progress = extractChainProgressMeta(
        data.metadata as Record<string, unknown> | undefined,
      );
      writeForSession(base, sessionId, (p) => {
        const isFresh = p === undefined || TERMINAL_STATUSES.has(p.status);
        const cur = isFresh
          ? {
              ...freshRun(sessionId, data.runId, p),
              completedNodes: [],
              completedNodeCount: undefined,
            }
          : p;
        return {
          ...cur,
          ...(data.runId ? { runId: data.runId } : {}),
          status: 'running',
          preparingLabel: phaseLabel,
          errorMessage: undefined,
          ...applyProgressMeta(cur, progress),
          currentNodeId: null,
          errorNodeId: null,
          failedNodeId: null,
          streaming: false,
          updatedAt: Date.now(),
        };
      });
      return;
    }
    cancelPendingChainRaf();
    flushChainBuffers(base, { force: true });
    chainBuffers.delete(sessionId);
    chainReasoningBuffers.delete(sessionId);
    if (!noChainBuffersLeft()) ensureFlushTimer(base);
    let status: ChainRunStatus = 'error';
    if (data.status === 'completed' || data.status === 'auto_revise_pending') status = 'completed';
    else if (data.status === 'paused' || data.status === 'aborted') status = data.status;
    else if (data.status === 'interrupted') status = 'interrupted';
    if (status === 'completed' || status === 'aborted') clearEscalateFindingsForSession(sessionId);
    const errorMessage =
      typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined;
    const progress = extractChainProgressMeta(data.metadata as Record<string, unknown> | undefined);
    writeForSession(base, sessionId, (p) => {
      const cur = p ?? freshRun(sessionId, data.runId);
      const isTerm = p !== undefined && TERMINAL_STATUSES.has(p.status);
      return {
        ...cur,
        status,
        preparingLabel: undefined,
        streaming: false,
        errorMessage: isTerm ? (errorMessage ?? cur.errorMessage) : errorMessage,
        ...applyProgressMeta(cur, progress),
        startedAt: cur.startedAt ?? cur.updatedAt,
        updatedAt:
          isTerm || (p?.status === 'paused' && status === 'paused') ? p!.updatedAt : Date.now(),
      };
    });
    return;
  }

  const state = base.getState();
  const prev = state.chainRunBySession[sessionId];
  if (prev === undefined || TERMINAL_STATUSES.has(prev.status)) {
    clearChapterReviewResumeError(sessionId);
    writeForSession(base, sessionId, (p) =>
      p === undefined || TERMINAL_STATUSES.has(p.status) ? freshRun(sessionId, data.runId, p) : p!,
    );
  }
  const isNodeError = data.status === 'error';
  if (!isNodeError) noteSessionRunActivity(sessionId);
  const nodeProgress = extractChainProgressMeta(
    data.metadata as Record<string, unknown> | undefined,
  );
  writeForSession(base, sessionId, (p) => {
    const cur = p ?? freshRun(sessionId);
    const doneList =
      (data.status === 'done' || data.status === 'skipped') &&
      !cur.completedNodes.includes(data.nodeId)
        ? [...cur.completedNodes, data.nodeId]
        : cur.completedNodes;
    const completedNodes =
      nodeProgress.completedNodes && nodeProgress.completedNodes.length > doneList.length
        ? nodeProgress.completedNodes
        : doneList;
    return {
      ...cur,
      status: cur.status === 'paused' ? 'running' : cur.status,
      preparingLabel: undefined,
      ...applyProgressMeta({ ...cur, completedNodes }, nodeProgress),
      completedNodes,
      currentNodeId: data.nodeId,
      errorNodeId: isNodeError
        ? data.nodeId
        : data.status === 'blocked' && cur.errorNodeId === data.nodeId
          ? null
          : cur.errorNodeId,
      streaming: data.nodeId === cur.streamNodeId ? false : cur.streaming,
      updatedAt: Date.now(),
    };
  });
}

/** 会话删除时修剪模块级缓冲（store 条目由 deleteAgentSession 清理）。 */
export function forgetChainRunBuffer(sessionId: string): void {
  chainBuffers.delete(sessionId);
  chainReasoningBuffers.delete(sessionId); // 09-13 子2 W1：同点清理 reasoning 尾窗（mirror 正文键）
  if (noChainBuffersLeft()) cancelPendingChainRaf();
}

/** run 级兜底终态（done/error 到达）：链仍 running 时标 aborted/error。 */
export function finalizeChainRun<S extends ChainBufferState>(
  store: ChainBufferStore<S>,
  sessionId: string,
  status: 'aborted' | 'error',
): void {
  const base = asBaseStore(store);
  cancelPendingChainRaf();
  flushChainBuffers(base, { force: true });
  chainBuffers.delete(sessionId);
  chainReasoningBuffers.delete(sessionId);
  if (!noChainBuffersLeft()) ensureFlushTimer(base);
  // Keep `agentRunStates` in sync with terminal fallback for stub chain sessions.
  base.getState().setAgentRunState?.(sessionId, {
    phase: status === 'error' ? 'error' : 'idle',
    activity: undefined,
  });
  const prev = base.getState().chainRunBySession[sessionId];
  if (prev === undefined) return;
  if (prev.status === 'paused') return; // 审阅面板在等（ChapterReviewPanel 接管），保持 paused
  if (TERMINAL_STATUSES.has(prev.status)) return; // 哨兵帧已定终态（正常完成 / 显式中断）
  writeForSession(base, sessionId, (p) => ({
    ...(p ?? freshRun(sessionId)),
    status,
    preparingLabel: undefined,
    streaming: false,
    updatedAt: Date.now(),
  }));
}

function runChainFrameFlush(): void {
  rafId = null;
  bgFlushTimer = null;
  const target = latestStore;
  if (!target || noChainBuffersLeft()) return;
  flushChainBuffers(target);
  if (!noChainBuffersLeft()) ensureFlushTimer(target);
}

function ensureFlushTimer(store: ChainBufferStore): void {
  latestStore = store;
  if (rafId !== null || bgFlushTimer !== null) return;
  const isHidden = typeof document !== 'undefined' && document.hidden === true;
  if (!isHidden && typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(runChainFrameFlush);
    return;
  }
  bgFlushTimer = setTimeout(runChainFrameFlush, isHidden ? HIDDEN_TAB_FLUSH_MS : FALLBACK_FRAME_MS);
}

/**
 * rAF coalesced flush: short docs flush once per frame; >20K docs throttle per entry to 64ms.
 * `force` skips the throttle gate so terminal frames never drop trailing deltas.
 */
function flushChainBuffers(store: ChainBufferStore, opts: { force?: boolean } = {}): void {
  const now = Date.now();
  for (const [sessionId, entry] of chainBuffers) {
    const prev = store.getState().chainRunBySession[sessionId];
    if (prev === undefined || prev.streamNodeId !== entry.nodeId) continue;
    if (prev.streamText === entry.text) continue;
    if (!opts.force && entry.text.length > LONG_TEXT_THRESHOLD) {
      if (now - entry.lastFlushAt < LONG_FLUSH_MS) continue;
    }
    entry.lastFlushAt = now;
    writeForSession(store, sessionId, (p) => ({
      ...(p ?? freshRun(sessionId)),
      streamText: entry.text,
      updatedAt: now,
    }));
  }
  flushChainReasoning(store, now);
}

/** Flush reasoning tail buffer into store `reasoningPreview` without creating a run card. */
function flushChainReasoning(store: ChainBufferStore, now: number): void {
  for (const [sessionId, entry] of chainReasoningBuffers) {
    const prev = store.getState().chainRunBySession[sessionId];
    if (prev === undefined || TERMINAL_STATUSES.has(prev.status)) continue;
    if (prev.reasoningPreview === entry.text && prev.preparingLabel === undefined) continue;
    writeForSession(store, sessionId, (p) => ({
      ...(p ?? freshRun(sessionId)),
      preparingLabel: undefined,
      reasoningPreview: entry.text,
      updatedAt: now,
    }));
  }
}
