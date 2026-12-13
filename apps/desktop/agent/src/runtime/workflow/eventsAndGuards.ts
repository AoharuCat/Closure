import { addMessage, isNativeEphemeralSession } from '../../agent/session';
import { isAbortLikeError } from '../../context/summarizer';
import {
  persistSession as persistDurableAgentSession,
  type SessionMeta,
} from '../../agent/persistence';
import type { SessionPermissionMode } from '../toolPolicy';
import type { PiNativeThinkingLevel } from '@closure/shared-contracts';
import type { ThinkingControl } from '@closure/shared-contracts';
import { stricterMode } from '../toolPolicy';
import { resolveCheckpointStage } from '../chainRunner';
import { type ChainNodeDef, type RunSnapshot } from '../../contracts/run';
import {
  type ChainNodeDonePauseKind,
  type ChildInnerEvent,
  type ChildStreamEvent,
  type SessionMessage,
  type SessionState,
  type StreamDeltaData,
} from '../../types';
import type { BgCompletedEventInfo, ChainCompletedEventPayload, LiveAncestorLookup } from './types';

/**
 * 系统事件消息正文（该轮 user 侧输入）——纯函数，测试锚点。指令段 + 事实段两块：指令段告诉
 * leader 这是系统事件非作者发言、要做什么（自己的话汇报 + present_result 收尾）；事实段逐行
 * 投影 payload（缺省字段整行省略，不造空行噪音）。
 */
export function renderChainCompletedEventMessage(payload: ChainCompletedEventPayload): string {
  const facts: string[] = [];
  if (payload.chapterTitle !== undefined || payload.chapterId !== undefined) {
    const title = payload.chapterTitle ?? '（无标题）';
    facts.push(
      `- 章节标题：${title}${payload.chapterId !== undefined ? `（${payload.chapterId}）` : ''}`,
    );
  }
  if (payload.wordCount !== undefined) facts.push(`- 字数：${payload.wordCount}`);
  if (payload.routeDecision !== undefined) {
    facts.push(
      `- 路由判定：${payload.routeDecision}${payload.routeReason !== undefined ? `——${payload.routeReason}` : ''}`,
    );
  }
  if (payload.reviewVerdict !== undefined) facts.push(`- 审读结论：${payload.reviewVerdict}`);
  if (payload.chapterPersisted === true) {
    facts.push('- 落盘状态：正文已落盘 chapters/');
  } else if (payload.acceptPendingReview === true) {
    facts.push('- 落盘状态：章节候选待作者在审核卡确认（确认后才落盘）');
  } else if (payload.acceptSkipReason !== undefined) {
    facts.push(`- 落盘状态：未产生章节候选（${payload.acceptSkipReason}）`);
  }
  if (payload.storySyncPatchCount !== undefined && payload.storySyncPatchCount > 0) {
    if (payload.storySyncLandedFields !== undefined && payload.storySyncLandedFields.length > 0) {
      facts.push(
        `- story-sync 反哺：${payload.storySyncPatchCount} 条设定补丁已自动落盘（${payload.storySyncLandedFields.join('、')}）`,
      );
    } else {
      facts.push(`- story-sync 反哺：${payload.storySyncPatchCount} 条设定补丁待作者在审核卡确认`);
    }
  }
  if (payload.arcBeatCount !== undefined && payload.arcBeatCount > 0) {
    facts.push(
      `- 弧节拍：本章声明 ${payload.arcBeatCount} 条（世界/伏笔/弧/提及等衍生状态已随提取段落表）`,
    );
  }
  if (payload.derivationStale === true) {
    facts.push(
      '- ⚠ 衍生状态待重提取：正文已落盘，但提取段中断——世界事件/伏笔/弧/摘要未更新，请对该章触发重提取（re-extract）修复',
    );
  }
  if (payload.loopUnconverged === true) {
    facts.push(
      '- ⚠ 环未收敛：自审环达迭代上限但去味门禁已过——终稿按保守采信落盘，作者可过目后决定是否重跑',
    );
  }
  if (payload.errors !== undefined && payload.errors.length > 0) {
    facts.push(`- 需注意：${payload.errors.join('；')}`);
  }
  return [
    '[链完成事件 · 系统回注] 刚才暂停待审的写章链已续跑完成。本条是系统事件，不是作者发言。',
    '请用你自己的话向作者汇报本章结果——说清这章写了什么、审读结论、正文现在在哪（已落盘 / 待审核卡确认），然后 present_result 收尾。不要机械复述下面的数据，也不要对同一章再触发 write_chapter。',
    '',
    '完成事实：',
    ...facts,
  ].join('\n');
}

/**
 * digest → 单行摘要（折行/连续空白规整防破坏逐条列表格式）。无长度截断（CR-18 死码删除）：
 * 源头 registry promptDigest 已 120 字帽（BgTaskRecord.promptDigest），此处再截不可达。
 */
export function renderBgDigestLine(digest: string): string {
  return digest.replace(/\s+/g, ' ').trim();
}

/** 单条 bg 完成事件正文（纯函数测试锚点）。 */
export function renderBgCompletedEventMessage(info: BgCompletedEventInfo): string {
  const facts: string[] = [
    `- 子代理：${info.role}（taskId: ${info.taskId}）`,
    `- 派发摘要：${renderBgDigestLine(info.digest)}`,
  ];
  if (info.error !== undefined) {
    facts.push(`- 结果状态：失败——${info.error}`);
  }
  return [
    '[后台任务完成事件 · 系统回注] 你此前派发的后台子代理已完成。本条是系统事件，不是作者发言。',
    `请先用 bg_task_result(taskId="${info.taskId}") 领取完整结果，然后用自己的话向作者简要汇报，最后 present_result 收尾。不要机械复述下面的数据，也不要重新派发同一任务。`,
    '',
    '完成事实：',
    ...facts,
  ].join('\n');
}

/** 聚合 bg 完成事件正文（wake 队列溢出 coalesce 的合并通知——纯函数测试锚点）。 */
export function renderBgCompletedAggregateEventMessage(
  infos: readonly BgCompletedEventInfo[],
): string {
  const facts = infos.map((info) => {
    const errorSuffix = info.error !== undefined ? `（失败——${info.error}）` : '';
    return `- 子代理：${info.role}（taskId: ${info.taskId}）：${renderBgDigestLine(info.digest)}${errorSuffix}`;
  });
  const taskIds = infos.map((info) => `"${info.taskId}"`).join('、');
  return [
    '[后台任务完成事件 · 系统回注] 你派发的多个后台子代理已完成（多条结果合并为一条通知）。本条是系统事件，不是作者发言。',
    `请逐条用 bg_task_result(taskId=...) 领取结果（本批 taskId：${taskIds}）并合并向作者简要汇报（全量状态可先 bg_tasks_status 查看），最后 present_result 收尾。不要机械复述下面的数据。`,
    '',
    `完成事实（共 ${infos.length} 条合并）：`,
    ...facts,
  ].join('\n');
}

export const chainNodeSeqCounters = new Map<string, Map<string, number>>();

export function nextChainNodeSeq(parentSessionId: string, nodeId: string): number {
  let perNode = chainNodeSeqCounters.get(parentSessionId);
  if (!perNode) {
    perNode = new Map();
    chainNodeSeqCounters.set(parentSessionId, perNode);
  }
  const next = (perNode.get(nodeId) ?? -1) + 1;
  perNode.set(nodeId, next);
  return next;
}

/**
 * 09-13 子2 W3（design §2 M6 定案）：读该 (session, node) 流式轮次计数器**当前值快照（不消耗）**
 * ——chain-node-artifact 事件的 seq 归组锚（与该节点本轮流式 delta 同 seq；从未开流 = -1 计数器
 * 算术零点）。不写计数器——artifact 发射不侵入 delta 序号空间。
 */
export function peekChainNodeSeq(parentSessionId: string, nodeId: string): number {
  return chainNodeSeqCounters.get(parentSessionId)?.get(nodeId) ?? -1;
}

/** 测试 helper：清链节点 seq 计数（模块级状态隔离）。 */
export function __resetChainNodeSeqCounters(): void {
  chainNodeSeqCounters.clear();
}

/**
 * 09-13 子2 W4（design §4）：哨兵 paused 帧 pauseKind 投影（纯函数，测试锚点——五暂停面）：
 * - escalatePause=true → 'escalate'（**优先于 stage 解析**——escalate-pause 的 currentNodeId 停在
 *   through 节点〔route/brief-reviewer〕，stage 解析会误报 'final'/'brief'）；
 * - 否则按 currentNodeId 经 chain 的 checkpointStage 解析：brief 停点→'brief'（readonly 档规划卡
 *   人审）/ 'draft'（出发核查挂起 researchSuspension 动态 pause——W2 后 'draft' 非任何档位静态
 *   停点，paused-at-draft 只能是挂起）/ 'revision-guard'（保义护栏 soft-violation 动态 pause）/
 *   'final'（终稿人审 checkpoint）。'verdict'→'final' 归一（M1 过渡窗口双保险——旧链 / mock 链
 *   checkpointStage='verdict' 的终稿停点语义同为终稿人审）。
 * - 非 paused 终态 / 无 stage 可解析 → undefined（帧不携带字段——additive 零破坏）。
 *
 * 边界声明（design §4）：escalate 的 findings/裁决理由**不入链事件面**（metadata/summary 通道——
 * 子3 暂停档从 chapter_review metadata / IPC summary 取）。
 */
export function deriveSentinelPauseKind(
  chain: ChainNodeDef[],
  snapshot: RunSnapshot,
): ChainNodeDonePauseKind | undefined {
  if (snapshot.status !== 'paused') return undefined;
  if (snapshot.escalatePause === true) return 'escalate';
  const stage = resolveCheckpointStage(chain, snapshot.currentNodeId);
  const normalized = stage === 'verdict' ? 'final' : stage;
  if (
    normalized === 'brief' ||
    normalized === 'draft' ||
    normalized === 'revision-guard' ||
    normalized === 'final'
  ) {
    return normalized;
  }
  return undefined;
}

// ── BMad CR-T1-056：per-project 活动链守卫（「同项目至多一条活动链」不变式恢复）──
//
// 洞口（loop.ts 工具执行 Promise.all 并行 × write-chapter 首个 runChapterChain 调用）：单轮 LLM 同发
// 两条 write_chapter → 两链并发跑同项目（chainSnapshot 同 parentSessionId 互覆 + UI 链正文归零）；
// 首链 paused 后台滞留期间 leader/工作台再发第二条同理。shell D4 项目 run 租约拦不住（leader invoke
// 自身已持租约，链并发发生在同一租约内）——守卫必须在**链层级**（registry/mutex），不能复用 run 租约
//（否则会拒绝自己）。自家 paused 链的 resume/redo（同 parentSessionId）放行（重入续跑）。
// paused = 活动链（chainSnapshot 滞留占位）→ 守卫持有到 resume 终态 / clearChainSnapshot（abort
// 动作）/ deleteSession；非 paused 终态与 throw 在 runChapterChain finally 释放。
export const activeChainByProject = new Map<string, string>(); // projectPath → holder parentSessionId

/** 测试 helper：清活动链守卫（模块级状态隔离）。 */
export function __resetActiveChainGuard(): void {
  activeChainByProject.clear();
}

/** 按持有会话释放守卫（clearChainSnapshot abort 动作 / deleteSession 钩子用）——holder 匹配才删。 */
export function releaseActiveChainGuardForSession(sessionId: string): void {
  for (const [projPath, holder] of activeChainByProject) {
    if (holder === sessionId) activeChainByProject.delete(projPath);
  }
}

/**
 * U-501 W1（design §2）：级联删除的后代闭包枚举（纯函数）。
 *
 * 双源并集：parentId 指向当前节点的会话 ∪ 当前节点 children[] 记录（children[] 悬空条目——
 * 指向已删会话——经存在性过滤幂等跳过，不抛不错）。🔑 谓词限定只收 sessionRole === 'child'
 * 的后代：fork（用户分支会话，parentId 同指原会话且 fork id 会写进父 children[]，sessionTree.ts
 * attachChild）**绝不级联也不穿透遍历**（误删用户会话 = 数据丢失级）；链 stub 的后代
 * sessionRole 同为 'child'，天然覆盖。visited 集合防环（a→b→a 构造环不死循环、不重复删）。
 */
export function collectChildDescendantIds(rootId: string, allSessions: SessionMeta[]): string[] {
  const byId = new Map(allSessions.map((session) => [session.id, session]));
  const childrenByParent = new Map<string, SessionMeta[]>();
  for (const session of allSessions) {
    if (!session.parentId) continue;
    const list = childrenByParent.get(session.parentId) ?? [];
    list.push(session);
    childrenByParent.set(session.parentId, list);
  }
  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  const descendants: string[] = [];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const current = byId.get(currentId);
    const neighbors: Array<SessionMeta | undefined> = [
      ...(childrenByParent.get(currentId) ?? []),
      ...(current?.children ?? []).map((childId) => byId.get(childId)),
    ];
    for (const neighbor of neighbors) {
      if (!neighbor || visited.has(neighbor.id)) continue;
      visited.add(neighbor.id);
      if (neighbor.sessionRole !== 'child') continue;
      descendants.push(neighbor.id);
      queue.push(neighbor.id);
    }
  }
  return descendants;
}

// UTF-8 BOM——project.yaml / 章节 md 读入统一前置剥（runBackfill / reExtractChapter 等多读入点共用单常量）。
export const YAML_BOM = 0xfeff;

/** legacy 会话消息 → native history seed 投影（首迁移一次性导入；system 角色跳过）。 */
const STEERING_BLOCK_HEADER = '## [Author Mid-Run Steering Directives — Prioritize Immediately]';

/**
 * Extracts an optional leading mid-run steering directive block prepended by shell hooks so
 * retry/dedup/skill-invocation checks can compare the author's original text without losing steering.
 */
export function extractLeadingSteeringPrefix(content: string): {
  steeringPrefix?: string;
  remainder: string;
} {
  if (!content.startsWith(STEERING_BLOCK_HEADER)) return { remainder: content };
  let searchFrom = STEERING_BLOCK_HEADER.length;
  while (searchFrom < content.length) {
    const sepIndex = content.indexOf('\n\n', searchFrom);
    if (sepIndex === -1) return { steeringPrefix: content.trimEnd(), remainder: '' };
    const rest = content.slice(sepIndex + 2);
    if (!/^- \(#\d+\) /.test(rest)) {
      return { steeringPrefix: content.slice(0, sepIndex).trimEnd(), remainder: rest };
    }
    searchFrom = sepIndex + 2;
  }
  return { steeringPrefix: content.trimEnd(), remainder: '' };
}

/** Resolves a turn anchor (message id or legacy numeric index) against the live session messages array. */
export const resolveTurnStartIndex = (
  messages: readonly { readonly id: string }[],
  turnStartAnchor: number | string,
  fallbackIndex = messages.length,
): number => {
  if (typeof turnStartAnchor === 'string') {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.id === turnStartAnchor) return i;
    }
    return Math.max(0, Math.min(fallbackIndex, messages.length));
  }
  return Math.max(0, Math.min(turnStartAnchor, messages.length));
};

/**
 * native 单 user entry 的忠实折叠：turn 开始后追加的预上下文消息（skill 预载对 /
 * session_state_note）按 legacy 顺序并入用户输入之后——模型可见内容与 loop 车道同集
 * （形态差异：一个 native user entry ↔ 若干 JSONL 业务消息，native 原文为准）。
 */
export const assembleNativeUserContent = (
  base: string,
  session: SessionState,
  turnStartAnchor: number | string,
): string => {
  const startIdx = resolveTurnStartIndex(session.messages, turnStartAnchor);
  const extras: string[] = [];
  for (let i = startIdx + 1; i < session.messages.length; i++) {
    const msg = session.messages[i];
    if (msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool') {
      extras.push(msg.content);
    }
  }
  return extras.length > 0 ? `${base}\n\n${extras.join('\n\n')}` : base;
};

/** thinking 档位投影：'auto'（厂商缺省）与 'custom'（pi 词表外）不带字段 = configure 不变更。 */
export const mapNativeThinkingLevel = (
  thinking: ThinkingControl | undefined,
): PiNativeThinkingLevel | undefined => {
  if (thinking === undefined) return undefined;
  if (thinking.level === 'auto' || thinking.level === 'custom') return undefined;
  return thinking.level;
};

const MAX_ANCESTOR_WALK = 16;

export function resolveChildAncestorGate(input: {
  lane: 'session' | 'child' | undefined;
  sessionMode: SessionPermissionMode | undefined;
  parentSessionId: string | undefined;
  sessionParentId: string | undefined;
  lookup: LiveAncestorLookup;
}):
  | { blocked: false; effectiveMode: SessionPermissionMode | undefined }
  | { blocked: true; reason: string } {
  if (input.lane !== 'child') {
    return { blocked: false, effectiveMode: input.sessionMode };
  }
  let mode: SessionPermissionMode = input.sessionMode ?? 'suggest';
  let ancestorId: string | undefined = input.parentSessionId ?? input.sessionParentId;
  let depth = 0;
  while (ancestorId !== undefined && depth < MAX_ANCESTOR_WALK) {
    const ancestor = input.lookup(ancestorId);
    if (ancestor === undefined) break;
    if (ancestor.status === 'aborted') {
      return { blocked: true, reason: `ancestor session ${ancestorId} aborted` };
    }
    if (ancestor.permissionMode !== undefined) {
      mode = stricterMode(mode, ancestor.permissionMode);
    }
    ancestorId = ancestor.parentId;
    depth += 1;
  }
  return { blocked: false, effectiveMode: mode };
}

// Native ephemeral carriers never become ordinary agent persistence/history.
export function persistSession(session: SessionState): void {
  if (!isNativeEphemeralSession(session)) persistDurableAgentSession(session);
}

export function isSessionNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.message === 'session not found';
}

export function isAbortError(error: unknown): boolean {
  return isAbortLikeError(error);
}

export function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

export function parseSkillInvocation(
  content: string,
): { skillName: string; input?: string } | undefined {
  const match = content.match(/^\s*(?:@skill|\/skill)\s+([^\s]+)(?:\s+([\s\S]+))?\s*$/);
  if (!match) return undefined;
  return {
    skillName: match[1],
    input: match[2]?.trim() || undefined,
  };
}

export function makeChildOnMessage(
  source: 'subagent' | 'skill',
  role: string,
  sessionId: string,
  depth: number,
  emit?: (event: ChildStreamEvent) => void,
  /**
   * 09-21-subagent-bg-decouple（D9/P2）：bg 路径双写开关——true 时 assistant/tool 消息在 emit 之外
   * 同步 addMessage（appendMessageToFile 落 child 自身 jsonl；现状 child jsonl 恒空，检视图 fetch
   * 对账 + 重启可追的前提）。同步 child 路径不传（消息本就进父流，零回归）。
   */
  persistToSession?: boolean,
): ((msg: SessionMessage) => void) | undefined {
  if (!emit && !persistToSession) return undefined;
  return (msg) => {
    let inner: ChildInnerEvent | undefined;
    if (msg.role === 'assistant') {
      inner = {
        type: 'assistant',
        data: {
          id: msg.id,
          content: msg.content,
          toolCalls: msg.toolCalls,
          ...(msg.reasoning !== undefined ? { reasoning: msg.reasoning } : {}),
          ...(msg.kind !== undefined ? { kind: msg.kind } : {}),
        },
      };
    } else if (msg.role === 'tool') {
      inner = {
        type: 'tool',
        data: { id: msg.id, results: msg.toolResults ?? [] },
      };
    }
    if (!inner) return;
    // bg 双写（D9）：与 emit 并行的落盘线——addMessage 同时推内存 session.messages + append child
    // jsonl（引用同源，mirror stampBatchOnMessage 的 mutate-sharing 姿态）。先落盘后 emit。
    if (persistToSession) {
      addMessage(sessionId, msg);
    }
    if (emit) {
      emit({ source, role, sessionId, depth, event: inner });
    }
  };
}

/**
 * dogfood T1 Stage 2（design §3.1）：child native turn 的 delta 发射包装——与 makeChildOnMessage
 * 同款分组元数据（source/role/sessionId/depth），内事件为 delta 变体（messageId = child loop
 * 预分配 assistantId，child 终帧 assistant 事件同 id）。无 emit 通道时返回 undefined（loop
 * 不开流，generate 走非流式路径零回归）。
 */
export function makeChildOnDelta(
  source: 'subagent' | 'skill',
  role: string,
  sessionId: string,
  depth: number,
  emit?: (event: ChildStreamEvent) => void,
): ((event: StreamDeltaData) => void) | undefined {
  if (!emit) return undefined;
  return (event) => emit({ source, role, sessionId, depth, event: { type: 'delta', data: event } });
}

/**
 * dogfood 第二轮 findings #3（子 agent 派发起点零信号）：child native turn 启动前的起点信号——
 * 派发到首批 LLM 输出之间（中转站慢首字节可达分钟级）此前零事件，UI 全空窗被误判卡死 →
 * abort → 派发失败。三处 child 装配点（runChildAgent / runChildAgentWithExplicitSystem /
 * skill executor executePrompt，都在 makeChildOnMessage 装配处）各发一次。无 emit 通道时
 * 静默跳过（mirror makeChildOnMessage 的可选语义——测试 / 非流式车道零事件，零回归）。
 */
export function emitChildStarted(
  source: 'subagent' | 'skill',
  role: string,
  sessionId: string,
  depth: number,
  emit?: (event: ChildStreamEvent) => void,
): void {
  if (!emit) return;
  emit({ source, role, sessionId, depth, event: { type: 'started', data: {} } });
}

export type ThreePointTraceStage = 'started' | 'executor_returned' | 'receipt_persisted';
export type ThreePointTraceOutcome =
  | 'pending'
  | 'ok'
  | 'error'
  | 'aborted'
  | 'halted'
  | 'budget_gated';

export interface ThreePointTraceEvent {
  readonly stage: ThreePointTraceStage;
  readonly callId: string;
  readonly toolOrOperation: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly nodeId?: string;
  readonly cardId?: string;
  readonly idempotencyKey?: string;
  readonly timestampMs: number;
  readonly durationMs?: number;
  readonly outcome: ThreePointTraceOutcome;
  readonly errorMessage?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface ThreePointTraceCallRecord {
  readonly callId: string;
  readonly toolOrOperation: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly nodeId?: string;
  readonly cardId?: string;
  readonly idempotencyKey?: string;
  readonly startedAtMs: number;
  readonly executorReturnedAtMs?: number;
  readonly receiptPersistedAtMs?: number;
  readonly durationMs?: number;
  readonly lastStage: ThreePointTraceStage;
  readonly outcome: ThreePointTraceOutcome;
  readonly errorMessage?: string;
}

export interface RuntimeThreePointTraceOptions {
  readonly maxEvents?: number;
  readonly maxCalls?: number;
  readonly now?: () => number;
  readonly onEvent?: (event: ThreePointTraceEvent) => void;
}

export class RuntimeThreePointTrace {
  private readonly maxEvents: number;
  private readonly maxCalls: number;
  private readonly now: () => number;
  private readonly onEvent?: (event: ThreePointTraceEvent) => void;
  private readonly events: ThreePointTraceEvent[] = [];
  private readonly calls = new Map<string, ThreePointTraceCallRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();

  constructor(options?: RuntimeThreePointTraceOptions) {
    this.maxEvents = Math.max(32, Math.trunc(options?.maxEvents ?? 1000));
    this.maxCalls = Math.max(16, Math.trunc(options?.maxCalls ?? 400));
    this.now = options?.now ?? (() => Date.now());
    this.onEvent = options?.onEvent;
  }

  private pushEvent(event: ThreePointTraceEvent): ThreePointTraceEvent {
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    try {
      this.onEvent?.(event);
    } catch {
      // Trace observers are strictly non-fatal.
    }
    return event;
  }

  private evictOldCallsIfNeeded(): void {
    while (this.calls.size > this.maxCalls) {
      const oldestKey = this.calls.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.calls.get(oldestKey);
      this.calls.delete(oldestKey);
      if (
        oldest?.idempotencyKey &&
        this.byIdempotencyKey.get(oldest.idempotencyKey) === oldestKey
      ) {
        this.byIdempotencyKey.delete(oldest.idempotencyKey);
      }
    }
  }

  recordStarted(input: {
    callId: string;
    toolOrOperation: string;
    sessionId?: string;
    runId?: string;
    nodeId?: string;
    cardId?: string;
    idempotencyKey?: string;
    metadata?: Record<string, unknown>;
  }): ThreePointTraceEvent {
    const ts = this.now();
    const record: ThreePointTraceCallRecord = {
      callId: input.callId,
      toolOrOperation: input.toolOrOperation,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.cardId !== undefined ? { cardId: input.cardId } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      startedAtMs: ts,
      lastStage: 'started',
      outcome: 'pending',
    };
    const previous = this.calls.get(input.callId);
    if (
      previous?.idempotencyKey &&
      previous.idempotencyKey !== input.idempotencyKey &&
      this.byIdempotencyKey.get(previous.idempotencyKey) === input.callId
    ) {
      this.byIdempotencyKey.delete(previous.idempotencyKey);
    }
    this.calls.set(input.callId, record);
    if (input.idempotencyKey) this.byIdempotencyKey.set(input.idempotencyKey, input.callId);
    this.evictOldCallsIfNeeded();
    return this.pushEvent({
      stage: 'started',
      callId: input.callId,
      toolOrOperation: input.toolOrOperation,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.cardId !== undefined ? { cardId: input.cardId } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      timestampMs: ts,
      outcome: 'pending',
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    });
  }

  recordExecutorReturned(
    callId: string,
    input: {
      outcome: Exclude<ThreePointTraceOutcome, 'pending'>;
      errorMessage?: string;
      metadata?: Record<string, unknown>;
    },
  ): ThreePointTraceEvent | undefined {
    const existing = this.calls.get(callId);
    if (!existing) return undefined;
    const ts = this.now();
    const durationMs = Math.max(0, ts - existing.startedAtMs);
    const updated: ThreePointTraceCallRecord = {
      ...existing,
      executorReturnedAtMs: ts,
      durationMs,
      lastStage: 'executor_returned',
      outcome: input.outcome,
      ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
    };
    this.calls.set(callId, updated);
    return this.pushEvent({
      stage: 'executor_returned',
      callId: existing.callId,
      toolOrOperation: existing.toolOrOperation,
      ...(existing.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
      ...(existing.runId !== undefined ? { runId: existing.runId } : {}),
      ...(existing.nodeId !== undefined ? { nodeId: existing.nodeId } : {}),
      ...(existing.cardId !== undefined ? { cardId: existing.cardId } : {}),
      ...(existing.idempotencyKey !== undefined ? { idempotencyKey: existing.idempotencyKey } : {}),
      timestampMs: ts,
      durationMs,
      outcome: input.outcome,
      ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    });
  }

  recordReceiptPersisted(
    callId: string,
    input?: {
      outcome?: Exclude<ThreePointTraceOutcome, 'pending'>;
      errorMessage?: string;
      metadata?: Record<string, unknown>;
    },
  ): ThreePointTraceEvent | undefined {
    const existing = this.calls.get(callId);
    if (!existing) return undefined;
    const ts = this.now();
    const durationMs = Math.max(0, ts - existing.startedAtMs);
    const outcome = input?.outcome ?? (existing.outcome === 'pending' ? 'ok' : existing.outcome);
    const updated: ThreePointTraceCallRecord = {
      ...existing,
      receiptPersistedAtMs: ts,
      durationMs,
      lastStage: 'receipt_persisted',
      outcome,
      ...(input?.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
    };
    this.calls.set(callId, updated);
    return this.pushEvent({
      stage: 'receipt_persisted',
      callId: existing.callId,
      toolOrOperation: existing.toolOrOperation,
      ...(existing.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
      ...(existing.runId !== undefined ? { runId: existing.runId } : {}),
      ...(existing.nodeId !== undefined ? { nodeId: existing.nodeId } : {}),
      ...(existing.cardId !== undefined ? { cardId: existing.cardId } : {}),
      ...(existing.idempotencyKey !== undefined ? { idempotencyKey: existing.idempotencyKey } : {}),
      timestampMs: ts,
      durationMs,
      outcome,
      ...(updated.errorMessage !== undefined ? { errorMessage: updated.errorMessage } : {}),
      ...(input?.metadata !== undefined ? { metadata: input.metadata } : {}),
    });
  }

  getCall(callId: string): ThreePointTraceCallRecord | undefined {
    return this.calls.get(callId);
  }

  getByIdempotencyKey(idempotencyKey: string): ThreePointTraceCallRecord | undefined {
    const callId = this.byIdempotencyKey.get(idempotencyKey);
    return callId ? this.calls.get(callId) : undefined;
  }

  hasPersistedIdempotencyKey(idempotencyKey: string): boolean {
    const rec = this.getByIdempotencyKey(idempotencyKey);
    return rec?.lastStage === 'receipt_persisted';
  }

  listIncompleteCalls(filter?: {
    runId?: string;
    sessionId?: string;
  }): ThreePointTraceCallRecord[] {
    const out: ThreePointTraceCallRecord[] = [];
    for (const rec of this.calls.values()) {
      if (rec.lastStage === 'receipt_persisted') continue;
      if (filter?.runId !== undefined && rec.runId !== filter.runId) continue;
      if (filter?.sessionId !== undefined && rec.sessionId !== filter.sessionId) continue;
      out.push(rec);
    }
    return out;
  }

  listEvents(filter?: {
    callId?: string;
    runId?: string;
    sessionId?: string;
  }): ThreePointTraceEvent[] {
    return this.events.filter((ev) => {
      if (filter?.callId !== undefined && ev.callId !== filter.callId) return false;
      if (filter?.runId !== undefined && ev.runId !== filter.runId) return false;
      if (filter?.sessionId !== undefined && ev.sessionId !== filter.sessionId) return false;
      return true;
    });
  }

  snapshot(): {
    readonly events: ThreePointTraceEvent[];
    readonly calls: ThreePointTraceCallRecord[];
    readonly incompleteCount: number;
  } {
    const calls = [...this.calls.values()];
    return {
      events: [...this.events],
      calls,
      incompleteCount: calls.filter((c) => c.lastStage !== 'receipt_persisted').length,
    };
  }

  clear(): void {
    this.events.length = 0;
    this.calls.clear();
    this.byIdempotencyKey.clear();
  }
}

const sharedRuntimeThreePointTrace = new RuntimeThreePointTrace();

export function getSharedRuntimeThreePointTrace(): RuntimeThreePointTrace {
  return sharedRuntimeThreePointTrace;
}
