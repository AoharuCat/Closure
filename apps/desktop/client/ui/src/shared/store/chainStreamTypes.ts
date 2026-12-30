import { chainModelSelectedSchema } from '@closure/shared-contracts';
import type { ChainModelSelected, ModelRef } from '@closure/shared-contracts';
import type { AgentRunStatePatch } from './types';

/** Mirror of the chain producer's requested route fact; it grants no execution authority. */
export type ChainModelSelectedData = ChainModelSelected;

export type ChainModelSelection = ChainModelSelectedData & {
  /** Display label captured for this exact ref, never refreshed from current role assignments. */
  name?: string;
  fallback?: { from: ModelRef; name: string; reason: string };
};

/** The IPC/read projection is observational, but unknown persisted shapes still need guarding. */
export function isChainModelSelectedData(value: unknown): value is ChainModelSelectedData {
  return chainModelSelectedSchema.safeParse(value).success;
}

/** Mirror of `CHAIN_RUN_SENTINEL_NODE_ID` from agent package (UI does not depend on agent). */
export const CHAIN_RUN_SENTINEL_NODE_ID = '__chain_run__';

/** findings kind 单行（label = 维度/实体标签，severity = 源 artifact 原值透传）。 */
export type ChainNodeArtifactFindingRow = {
  label: string;
  severity: string;
  /** 正文或对照引文（agent 侧已截断 200）。 */
  quote: string;
  /** 一句话说明（agent 侧已截断 200）。 */
  note: string;
};

/** 产出快照五 kind（brief-card / items〔封顶 50〕/ findings / route-decision / line）。 */
export type ChainNodeArtifactSummary =
  | { kind: 'brief-card'; brief: Record<string, unknown> }
  | { kind: 'items'; label: string; items: string[]; total: number }
  | {
      kind: 'findings';
      verdict?: string;
      summary: string;
      findings: ChainNodeArtifactFindingRow[];
      total: number;
    }
  | { kind: 'route-decision'; decision: string; reason: string }
  | { kind: 'line'; line: string };

/**
 * chain-node-artifact 事件载荷。seq = 发射时该节点流式轮次计数器**当前值快照（不消耗）**——
 * 与本轮流式 delta 同 seq 归组；从未开流（纯代码位 / no-op 圈）= -1（无 attempt 锚）。
 */
export type ChainNodeArtifactData = {
  runId?: string;
  nodeId: string;
  role: string;
  seq: number;
  summary: ChainNodeArtifactSummary;
};

/** 链内工具调用事件载荷（nodeId 当前恒 'draft-writer-agent'——链内唯一带工具的节点位）。 */
export type ChainToolEventData = {
  runId?: string;
  nodeId: string;
  toolName: string;
  /** 调用参数摘要（agent 侧截断 200）。 */
  inputSummary: string;
  /** 结果规模（当前档 = 输出字符数；结构化计数档待 seam 升级——机会主义）。 */
  resultCount?: number;
  status: 'ok' | 'error';
};

/**
 * 哨兵 paused 帧暂停理由（mirror agent 包 ChainNodeDonePauseKind——五暂停面：escalate 灰区裁决 /
 * brief 规划卡人审 / draft 出发核查挂起 / revision-guard 保义护栏软违规 / final 终稿人审）。
 * 子3 时间线暂停档即时理由数据源（现有 metadata/summary 通道是 run 结束后的，不够即时）。
 */
export type ChainNodeDonePauseKind = 'final' | 'escalate' | 'brief' | 'draft' | 'revision-guard';

export type ChainRunStatus =
  'running' | 'completed' | 'error' | 'aborted' | 'paused' | 'interrupted';

/** Live chain presentation; selected route facts can also hydrate from committed native tool metadata. */
export type ChainRunState = {
  sessionId: string;
  runId?: string;
  modelSelections?: readonly ChainModelSelection[];
  status: ChainRunStatus;
  /** 已完成节点（chain-node-done 'done' 累积；步进条实心点）。 */
  completedNodes: string[];
  /** 已完成节点计数（快照/摘要可选回传，缺省以 completedNodes.length 为准）。 */
  completedNodeCount?: number;
  /** 单调进度高水位计数（自审环回退重跑时仅供进度条/计数展示，不覆盖断点续写步数）。 */
  maxCompletedNodeCount?: number;
  /** 总节点数（冷重启快照回传，缺省以 CHAIN_NODE_ORDER 长度为准）。 */
  totalNodeCount?: number;
  /** 当前步进锚点（最近一次 node-done 的节点；步进条呼吸点）。 */
  currentNodeId: string | null;
  /** 失败/受阻节点（node-done 'error' / 'blocked'）。 */
  errorNodeId: string | null;
  /** 快照/摘要显式返回的失败节点 ID。 */
  failedNodeId?: string | null;
  /** 是否存在有效写章链快照可供断点续写（action: 'continue'）。 */
  resumable?: boolean;
  /** 是否有已落盘的部分草稿。 */
  partialDraftSaved?: boolean;
  /** 快照或摘要中的草稿正文（可选）。 */
  draftText?: string;
  /** 可选章/集元数据（流元数据或恢复摘要携带时透传，用于全状态展示章号与章名）。 */
  chapterId?: string;
  episodeId?: string;
  chapterNumber?: number;
  chapterTitle?: string;
  /** 流式正文元数据（当前 (nodeId, seq) 流）。 */
  streamNodeId: string | null;
  streamRole: string | null;
  streamPhase: string | null;
  /** 已 flush 的流式正文累积（终态保留——中断态呈现「已流出部分」）。 */
  streamText: string;
  /** Separate reasoning tail preview (per-session single slot; excluded from streamText). */
  reasoningPreview?: string;
  /** Optional error message carried by a terminal sentinel frame. */
  errorMessage?: string;
  /** Optional pre-DAG preparing phase label (e.g. 'prewrite-consultation'). */
  preparingLabel?: string;
  streaming: boolean;
  /** Most recent fallback switch within the current chain run. */
  modelSwitch?: {
    from: { keyId: string; modelId: string };
    to: { keyId: string; modelId: string };
    reason: string;
    nodeLabel: string;
    at: number;
    runId?: string;
    nodeId?: string;
    role?: string;
    phase?: string;
    fromName?: string;
  };
  startedAt?: number;
  updatedAt: number;
};

/**
 * 缓冲写回所需的 store 结构面（appStore 的 AppState 结构满足；结构性类型避免
 * appStore ↔ buffer 循环 import，mirror agentStreamBuffer 模式）。
 */
export type ChainBufferState = {
  chainRunBySession: Record<string, ChainRunState>;
  /** Optional callback to sync session run phase on terminal fallback. */
  setAgentRunState?: (sessionId: string, patch: AgentRunStatePatch) => void;
};

export type ChainBufferStore<S extends ChainBufferState = ChainBufferState> = {
  getState: () => S;
  setState: (partial: Partial<S> | ((state: S) => Partial<S>)) => void;
};

/** 终态集合（再收到非哨兵链事件 = 新 run → 重置）。paused 非终态（resume 续同链）。 */
export const TERMINAL_STATUSES: ReadonlySet<ChainRunStatus> = new Set([
  'completed',
  'error',
  'aborted',
  'interrupted',
]);

/** Flush target cap in UTF-16 code units. */
export const REASONING_TAIL_CAP = 20000;

/** Maps pre-DAG consultation and writer sub-phase preparing labels to localized i18n keys. */
const WRITER_SUBPHASE_LABEL_KEYS: Readonly<Record<string, string>> = {
  'writer-phase1-research': 'agent.chainPreparingWriterResearch',
  'writer-phase1-verify': 'agent.chainPreparingWriterVerify',
  'writer-phase2-drafting': 'agent.chainPreparingWriterDrafting',
};

const CHAIN_PREPARING_LABEL_KEYS: Readonly<Record<string, string>> = {
  'prewrite-consultation': 'agent.chainPreparingPrewriteConsultation',
  'prewrite-director': 'agent.chainPreparingPrewriteDirector',
  'prewrite-research': 'agent.chainPreparingPrewriteResearch',
  'prewrite-council': 'agent.chainPreparingPrewriteCouncil',
  ...WRITER_SUBPHASE_LABEL_KEYS,
};

export function isWriterSubphaseLabel(label: string | undefined): boolean {
  return typeof label === 'string' && label in WRITER_SUBPHASE_LABEL_KEYS;
}

export function resolveChainPreparingLabelKey(label: string | undefined): string {
  if (!label) return 'agent.chainPreparing';
  return CHAIN_PREPARING_LABEL_KEYS[label] ?? 'agent.chainPreparing';
}

export function hasStartedChainDagNode(
  run: Pick<ChainRunState, 'currentNodeId'> | undefined,
): boolean {
  return typeof run?.currentNodeId === 'string' && run.currentNodeId.length > 0;
}

export function isPreDagPreparingRun(
  run: Pick<ChainRunState, 'currentNodeId' | 'preparingLabel'> | undefined,
): boolean {
  return run !== undefined && !hasStartedChainDagNode(run) && run.preparingLabel !== undefined;
}

export function extractChainProgressMeta(
  meta: Record<string, unknown> | undefined,
  summary?: Record<string, unknown>,
) {
  const pick = (k: string) => (meta?.[k] !== undefined ? meta[k] : summary?.[k]);
  const readStr = (k: string) => {
    const v = pick(k);
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };
  const rawNodes = pick('completedNodes');
  const completedNodes = Array.isArray(rawNodes)
    ? rawNodes.filter((id): id is string => typeof id === 'string')
    : undefined;
  const rawCount = pick('completedNodeCount');
  const rawTotal = pick('totalNodeCount');
  const rawResumable = pick('resumable');
  const rawPartial = pick('partialDraftSaved');
  const rawChapterNum = pick('chapterNumber');
  return {
    resumable: typeof rawResumable === 'boolean' ? rawResumable : undefined,
    failedNodeId: readStr('failedNodeId'),
    completedNodes,
    completedNodeCount:
      typeof rawCount === 'number' && Number.isFinite(rawCount) ? rawCount : completedNodes?.length,
    totalNodeCount: typeof rawTotal === 'number' && rawTotal > 0 ? rawTotal : undefined,
    partialDraftSaved: typeof rawPartial === 'boolean' ? rawPartial : undefined,
    chapterId: readStr('chapterId'),
    episodeId: readStr('episodeId'),
    chapterNumber:
      typeof rawChapterNum === 'number' && Number.isFinite(rawChapterNum) && rawChapterNum > 0
        ? rawChapterNum
        : undefined,
    chapterTitle: readStr('chapterTitle'),
  };
}

export function applyChainProgressMeta(
  cur: ChainRunState,
  p: ReturnType<typeof extractChainProgressMeta>,
) {
  return {
    ...(p.resumable !== undefined ? { resumable: p.resumable } : {}),
    ...(p.failedNodeId !== undefined
      ? { failedNodeId: p.failedNodeId, errorNodeId: cur.errorNodeId ?? p.failedNodeId }
      : {}),
    ...(p.completedNodes !== undefined ? { completedNodes: p.completedNodes } : {}),
    ...(p.completedNodeCount !== undefined ? { completedNodeCount: p.completedNodeCount } : {}),
    ...(p.totalNodeCount !== undefined ? { totalNodeCount: p.totalNodeCount } : {}),
    ...(p.partialDraftSaved !== undefined ? { partialDraftSaved: p.partialDraftSaved } : {}),
    ...(p.chapterId !== undefined ? { chapterId: p.chapterId } : {}),
    ...(p.episodeId !== undefined ? { episodeId: p.episodeId } : {}),
    ...(p.chapterNumber !== undefined ? { chapterNumber: p.chapterNumber } : {}),
    ...(p.chapterTitle !== undefined ? { chapterTitle: p.chapterTitle } : {}),
  };
}

export function freshChainRun(
  sessionId: string,
  runId?: string,
  previous?: ChainRunState,
): ChainRunState {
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

export const sameModelRef = (a: ModelRef, b: ModelRef) =>
  a.keyId === b.keyId && a.modelId === b.modelId;

export const sameModelScope = (
  a: Pick<ChainModelSelectedData, 'nodeId' | 'role' | 'phase'>,
  b: Pick<ChainModelSelectedData, 'nodeId' | 'role' | 'phase'>,
) => a.nodeId === b.nodeId && a.role === b.role && a.phase === b.phase;
