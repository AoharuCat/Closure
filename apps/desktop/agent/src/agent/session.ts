import { normalizeChainModelHistory } from '../runtime/chainModelHistory';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  SessionState,
  SessionMessage,
  RetentionPriority,
  PendingQuestionState,
  SessionTitleSource,
} from '../types';
import { normalizeSessionTitleSource } from './sessionAutoTitle';
import type { SessionPermissionMode } from '../runtime/toolPolicy';
import type {
  AgentBehaviorMode,
  AgentCapabilityMode,
  BalancedAskCategory,
  ParticipationGear,
  SessionTrackScope,
} from '@closure/shared-contracts';
import {
  migrateAgentCapabilityMode,
  PARTICIPATION_GEAR_DEFAULT,
  balancedAskCategorySchema,
  participationGearSchema,
  resolveAgentCapabilityMode,
} from '@closure/shared-contracts';
import {
  persistSession,
  appendMessageToFile,
  loadMessagesFromFile,
  deletePersistedSession,
  loadSessionMeta,
  overwriteMessagesFile,
} from './persistence';
import {
  inheritSessionTrackScope,
  normalizeBoundChapterId,
  normalizePendingQuestions,
  normalizeSessionTrackScope,
} from './sessionTrackScopeGuard';
import {
  getSessionTranscriptSink,
  projectPersistenceKey,
  resetTranscriptSink,
  type TranscriptAppendOutcome,
} from './sessionTranscriptSink';

const MAX_CACHED_SESSIONS = 20;
const sessions = new Map<string, SessionState>();
const sessionCapabilityModes = new Map<string, AgentCapabilityMode>();
const sessionTrackScopes = new Map<string, SessionTrackScope>();
// Native owns these originals and their durable transcripts. This registry is
// only the real agent-side carrier used by the existing tool/skill pipeline.
const nativeEphemeralSessions = new Map<string, SessionState>();
const accessOrder: string[] = [];

type SessionDeleteListener = (sessionId: string) => void;
const sessionDeleteListeners = new Set<SessionDeleteListener>();

/** Register a cleanup hook invoked whenever `deleteSession(id)` runs (avoids circular imports). */
export function registerSessionDeleteListener(listener: SessionDeleteListener): () => void {
  sessionDeleteListeners.add(listener);
  return () => {
    sessionDeleteListeners.delete(listener);
  };
}

function notifySessionDeleted(sessionId: string): void {
  for (const listener of sessionDeleteListeners) {
    try {
      listener(sessionId);
    } catch {
      // Best-effort cleanup hook: never block session deletion.
    }
  }
}

function touchSession(id: string): void {
  const idx = accessOrder.indexOf(id);
  if (idx !== -1) accessOrder.splice(idx, 1);
  accessOrder.push(id);
  evictOldSessions(id);
}

function evictOldSessions(protectedId?: string): void {
  let inspected = 0;
  const limit = accessOrder.length;
  while (sessions.size > MAX_CACHED_SESSIONS && accessOrder.length > 0 && inspected < limit) {
    inspected += 1;
    const oldest = accessOrder[0];
    const session = sessions.get(oldest);
    if (oldest === protectedId || (session && session.status === 'running')) {
      accessOrder.push(accessOrder.shift()!);
      continue;
    }
    accessOrder.shift();
    sessions.delete(oldest);
    sessionCapabilityModes.delete(oldest);
    sessionTrackScopes.delete(oldest);
    nativeEphemeralSessions.delete(oldest);
  }
}

export function evictSession(id: string): void {
  sessions.delete(id);
  nativeEphemeralSessions.delete(id);
  sessionCapabilityModes.delete(id);
  sessionTrackScopes.delete(id);
  const idx = accessOrder.indexOf(id);
  if (idx !== -1) accessOrder.splice(idx, 1);
}

/** 读取会话单调守恒的不可变能力模式（只读意图绝不经迁移静默升权）。 */
export function getSessionCapabilityMode(id: string): AgentCapabilityMode | undefined {
  const tracked = sessionCapabilityModes.get(id);
  if (tracked) return tracked;
  const session = sessions.get(id);
  if (!session) return undefined;
  return resolveAgentCapabilityMode({
    capabilityMode: session.capabilityMode,
    permissionMode: session.permissionMode,
    behaviorMode: session.behaviorMode,
    hasActiveExecutionGrant: session.permissionMode === 'execution',
  });
}

export function getSessionTrackScope(id: string): SessionTrackScope {
  const tracked = sessionTrackScopes.get(id);
  if (tracked) return tracked;
  return normalizeSessionTrackScope(sessions.get(id)?.trackScope);
}

export interface CreateSessionOptions {
  id?: string;
  title?: string;
  titleSource?: SessionTitleSource;
  agentName: string;
  projectPath: string;
  permissionMode?: SessionPermissionMode;
  capabilityMode?: AgentCapabilityMode;
  trackScope?: SessionTrackScope;
  boundChapterId?: string;
  behaviorMode?: AgentBehaviorMode;
  creationMode?: boolean;
  participationGear?: ParticipationGear;
  messages?: SessionMessage[];
  parentId?: string;
  children?: string[];
  branchFromMessageId?: string;
  sessionRole?: 'primary' | 'child' | 'fork';
}

export function isValidParticipationGear(value: unknown): value is ParticipationGear {
  return participationGearSchema.safeParse(value).success;
}

export function normalizeBalancedAskCategories(value: unknown): BalancedAskCategory[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed = z.array(balancedAskCategorySchema).min(1).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function normalizeTrustAdjudication(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function createSession(
  agentNameOrOptions: string | CreateSessionOptions,
  projectPathArg?: string,
): SessionState {
  const options =
    typeof agentNameOrOptions === 'string'
      ? {
          agentName: agentNameOrOptions,
          projectPath: projectPathArg as string,
        }
      : agentNameOrOptions;
  const session = createSessionState(options);
  sessions.set(session.id, session);
  touchSession(session.id);
  resetTranscriptSink(session.projectPath, session.id);
  persistSession(session);
  if (session.messages.length > 0) {
    overwriteMessagesFile(session.projectPath, session.id, session.messages);
  }
  return session;
}

function createSessionState(options: CreateSessionOptions): SessionState {
  const id = options.id ?? randomUUID();
  const migrated = migrateAgentCapabilityMode({
    capabilityMode: options.capabilityMode,
    permissionMode: options.permissionMode,
    behaviorMode: options.behaviorMode,
  });
  const parent = options.parentId ? sessions.get(options.parentId) : undefined;
  const trackScope: SessionTrackScope = parent
    ? inheritSessionTrackScope(getSessionTrackScope(parent.id), options.trackScope)
    : normalizeSessionTrackScope(options.trackScope);
  const boundChapterId = normalizeBoundChapterId(options.boundChapterId ?? parent?.boundChapterId);
  sessionCapabilityModes.set(id, migrated.capabilityMode);
  sessionTrackScopes.set(id, trackScope);
  return {
    id,
    title:
      typeof options.title === 'string' && options.title.trim().length > 0
        ? options.title.trim()
        : undefined,
    titleSource: normalizeSessionTitleSource(options.titleSource),
    agentName: options.agentName,
    projectPath: options.projectPath,
    status: 'idle',
    permissionMode: migrated.workbenchState,
    capabilityMode: migrated.capabilityMode,
    trackScope,
    ...(boundChapterId ? { boundChapterId } : {}),
    behaviorMode: migrated.behaviorMode,
    participationGear: isValidParticipationGear(options.participationGear)
      ? options.participationGear
      : PARTICIPATION_GEAR_DEFAULT,
    creationMode: typeof options.creationMode === 'boolean' ? options.creationMode : undefined,
    messages: options.messages ?? [],
    parentId: options.parentId,
    children: options.children ?? [],
    branchFromMessageId: options.branchFromMessageId,
    sessionRole: options.sessionRole,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    skillRunState: undefined,
  };
}

export function isNativeEphemeralSession(session: SessionState): boolean {
  return nativeEphemeralSessions.get(session.id) === session;
}

/** No grant is minted here: native still qualifies the actual operation on I/O. */
export function registerNativeEphemeralSession(input: {
  readonly id: string;
  readonly parentId: string;
  readonly agentName: string;
  readonly trackScope?: SessionTrackScope;
  readonly boundChapterId?: string;
}): SessionState {
  const parent = sessions.get(input.parentId);
  if (!parent) throw new Error('native-ephemeral-session:parent-unavailable');
  if (sessions.has(input.id)) throw new Error('native-ephemeral-session:identity-conflict');
  const parentCapability = getSessionCapabilityMode(parent.id);
  const session = createSessionState({
    id: input.id,
    agentName: input.agentName,
    projectPath: parent.projectPath,
    parentId: parent.id,
    sessionRole: 'child',
    permissionMode: parentCapability === 'readonly' ? 'readonly' : parent.permissionMode,
    capabilityMode: parentCapability,
    trackScope: inheritSessionTrackScope(getSessionTrackScope(parent.id), input.trackScope),
    boundChapterId: normalizeBoundChapterId(input.boundChapterId ?? parent.boundChapterId),
    behaviorMode: parentCapability === 'readonly' ? 'discuss' : parent.behaviorMode,
    creationMode: parent.creationMode,
    participationGear: parent.participationGear,
  });
  session.status = 'running';
  touchSession(parent.id);
  sessions.set(session.id, session);
  nativeEphemeralSessions.set(session.id, session);
  touchSession(session.id);
  return session;
}

export function releaseNativeEphemeralSession(session: SessionState): void {
  if (!isNativeEphemeralSession(session)) return;
  for (const child of nativeEphemeralSessions.values()) {
    if (child.parentId === session.id) releaseNativeEphemeralSession(child);
  }
  session.messages = [];
  session.skillRunState = undefined;
  session.contextState = undefined;
  session.pinnedContext = undefined;
  session.pendingQuestions = undefined;
  session.children = [];
  evictSession(session.id);
}

export function getSession(id: string): SessionState | undefined {
  const s = sessions.get(id);
  if (s) touchSession(id);
  return s;
}

function sameProjectPath(a: string, b: string): boolean {
  if (!a || !b) return false;
  return projectPersistenceKey(a) === projectPersistenceKey(b);
}

export function loadSession(id: string, projectPath: string): SessionState | undefined {
  const cached = sessions.get(id);
  if (cached) {
    if (!sameProjectPath(cached.projectPath, projectPath)) {
      return undefined;
    }
    touchSession(id);
    return cached;
  }
  const meta = loadSessionMeta(projectPath, id);
  if (
    meta !== null &&
    meta !== undefined &&
    meta.projectPath !== undefined &&
    (typeof meta.projectPath !== 'string' ||
      meta.projectPath.length === 0 ||
      !sameProjectPath(meta.projectPath, projectPath))
  ) {
    return undefined;
  }
  const messages = loadMessagesFromFile(projectPath, id);
  if (messages.length === 0 && !meta) return undefined;
  const migrated = migrateAgentCapabilityMode({
    capabilityMode: meta?.capabilityMode,
    permissionMode: meta?.permissionMode,
    behaviorMode: meta?.behaviorMode,
  });
  sessionCapabilityModes.set(id, migrated.capabilityMode);
  const trackScope = normalizeSessionTrackScope(meta?.trackScope);
  const boundChapterId = normalizeBoundChapterId(meta?.boundChapterId);
  sessionTrackScopes.set(id, trackScope);
  const session: SessionState = {
    id,
    title:
      typeof meta?.title === 'string' && meta.title.trim().length > 0
        ? meta.title.trim()
        : undefined,
    titleSource: normalizeSessionTitleSource(meta?.titleSource),
    agentName: meta?.agentName ?? 'writer',
    projectPath,
    status: meta?.status ?? 'idle',
    permissionMode: migrated.workbenchState,
    capabilityMode: migrated.capabilityMode,
    trackScope,
    ...(boundChapterId ? { boundChapterId } : {}),
    behaviorMode: migrated.behaviorMode,
    participationGear: isValidParticipationGear(meta?.participationGear)
      ? meta.participationGear
      : PARTICIPATION_GEAR_DEFAULT,
    creationMode: typeof meta?.creationMode === 'boolean' ? meta.creationMode : undefined,
    balancedAskCategories: normalizeBalancedAskCategories(meta?.balancedAskCategories),
    trustAdjudication: normalizeTrustAdjudication(meta?.trustAdjudication),
    expandedDisclosureTools: Array.isArray(meta?.expandedDisclosureTools)
      ? (() => {
          const cleaned = Array.from(
            new Set(
              meta.expandedDisclosureTools
                .filter((toolId): toolId is string => typeof toolId === 'string')
                .map((toolId) => toolId.trim())
                .filter((toolId) => toolId.length > 0 && toolId.length <= 128),
            ),
          );
          return cleaned.length > 0 ? cleaned : undefined;
        })()
      : undefined,
    messages,
    parentId: meta?.parentId,
    children: meta?.children ?? [],
    branchFromMessageId: meta?.branchFromMessageId,
    sessionRole: meta?.sessionRole,
    createdAt: meta?.createdAt ?? messages[0]?.createdAt ?? Date.now(),
    updatedAt: meta?.updatedAt ?? messages[messages.length - 1]?.createdAt ?? Date.now(),
    error: meta?.error,
    skillRunState: meta?.skillRunState,
    pendingQuestions: normalizePendingQuestions(meta?.pendingQuestions),
    // 9.5 动态选方法论：克制指纹归一（非 string 垃圾值 → undefined → 门照常评估重新判定，
    // mirror creationMode 的 typeof 归一惯例）。
    methodologyRecFingerprint:
      typeof meta?.methodologyRecFingerprint === 'string'
        ? meta.methodologyRecFingerprint
        : undefined,
    // 9.6 研究真实性：预检克制指纹归一（非 string 垃圾值 → undefined → 门照常评估重新判定，
    // mirror 上行 methodologyRecFingerprint 的 typeof 归一惯例）。
    researchRecFingerprint:
      typeof meta?.researchRecFingerprint === 'string' ? meta.researchRecFingerprint : undefined,
    contextState: meta?.contextState,
    pinnedContext: meta?.pinnedContext,
    chainModelHistory: normalizeChainModelHistory(meta?.chainModelHistory, {
      projectPath,
      sessionId: id,
    }),
  };
  sessions.set(id, session);
  touchSession(id);
  return session;
}

export function deleteSession(id: string): boolean {
  const session = sessions.get(id);
  if (session && !isNativeEphemeralSession(session)) {
    deletePersistedSession(session.projectPath, id);
  }
  notifySessionDeleted(id);
  if (session && isNativeEphemeralSession(session)) {
    releaseNativeEphemeralSession(session);
    return true;
  }
  sessionCapabilityModes.delete(id);
  const idx = accessOrder.indexOf(id);
  if (idx !== -1) accessOrder.splice(idx, 1);
  return sessions.delete(id);
}

export type TruncateSessionResult =
  | { ok: true; removed: number }
  | { ok: false; reason: 'not-found' | 'running' | 'tool-activity' };

/**
 * 从此截断（dogfood 2026-08-21 用户拍板）：丢弃 messageId 及其后的全部消息——内存
 * SessionState（下一轮上下文重放的来源）+ JSONL 原子重写 + SQLite message_count/meta
 * 三处一致。截掉的只是尾巴，保留前缀原样 → 上下文重放只可能变短，无历史分叉。
 *
 * **纯对话尾巴闸门**：被截区间含任何工具痕迹（role 'tool' / toolCalls / toolResults）
 * 一律拒绝——含只读工具也拒（UI 侧无可靠读写分类元数据，宁严勿漏；runtime 暴露分类
 * 后可放宽）。工具/子代理的副作用留在世上而历史忘了它 = 分叉 bug 源（用户点名：
 * SubAgent 下派过的段不可回退）。运行中会话同样拒绝。
 */
export function truncateSessionFromMessage(id: string, messageId: string): TruncateSessionResult {
  const session = sessions.get(id);
  if (!session) return { ok: false, reason: 'not-found' };
  if (session.status === 'running') return { ok: false, reason: 'running' };
  const index = session.messages.findIndex((m) => m.id === messageId);
  if (index === -1) return { ok: false, reason: 'not-found' };
  const tail = session.messages.slice(index);
  const hasToolActivity = tail.some(
    (m) => m.role === 'tool' || (m.toolCalls?.length ?? 0) > 0 || (m.toolResults?.length ?? 0) > 0,
  );
  if (hasToolActivity) return { ok: false, reason: 'tool-activity' };
  session.messages = session.messages.slice(0, index);
  session.updatedAt = Date.now();
  // contextState/skillRunState 快照为 advisory（contextManager 按 messages 重建），随保留前缀语义不变。
  if (!isNativeEphemeralSession(session)) {
    overwriteMessagesFile(session.projectPath, id, session.messages);
    persistSession(session);
  }
  return { ok: true, removed: tail.length };
}

/**
 * Story 3.5 CR-007：会话在内存或磁盘上是否还存在（内存 LRU / meta.json / jsonl 任一命中）。
 * 供批量单活跃守卫区分「他 会话 活跃（保护不可操作）」vs「孤儿批量（属主会话已删——本会话可接管/收口）」。
 * 只做存在性探测，不 load 进 LRU（loadSessionMeta 轻读单文件；messages 文件缺席时 fallback）。
 */
export function sessionExistsOnDisk(projectPath: string, id: string): boolean {
  const cached = sessions.get(id);
  if (cached && sameProjectPath(cached.projectPath, projectPath)) return true;
  const meta = loadSessionMeta(projectPath, id);
  if (meta !== undefined) {
    if (
      meta.projectPath !== undefined &&
      (typeof meta.projectPath !== 'string' ||
        meta.projectPath.length === 0 ||
        !sameProjectPath(meta.projectPath, projectPath))
    ) {
      return false;
    }
    return true;
  }
  return loadMessagesFromFile(projectPath, id).length > 0;
}

function commitMessageToMemory(session: SessionState, message: SessionMessage): void {
  if (!message.retention) {
    message.retention = classifyRetention(message);
  }
  session.messages.push(message);
  session.updatedAt = Date.now();
}

export function addMessage(sessionId: string, message: SessionMessage): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  commitMessageToMemory(session, message);
  if (!isNativeEphemeralSession(session))
    appendMessageToFile(session.projectPath, sessionId, message);
}

export type AddMessageAwaitedOutcome =
  | ({ sessionFound: true } & TranscriptAppendOutcome)
  | { sessionFound: false };

/**
 * MR-1（mr1-transcript）：addMessage 的 awaited 耐久边界——resolve 时该消息行已完整
 * write+fsync 落盘（调用点：loop/链终态、abort 抛出前等需要确界耐久的边界；普通轮内
 * 路径继续用 addMessage 免微任务噪声）。内存语义与 addMessage 完全一致。
 * 语义失败（tombstone/conflict/duplicate）以 ok:false/appended:false 返回；I/O 失败 reject。
 */
export function addMessageAwaited(
  sessionId: string,
  message: SessionMessage,
): Promise<AddMessageAwaitedOutcome> {
  const session = sessions.get(sessionId);
  if (!session) return Promise.resolve({ sessionFound: false });
  if (isNativeEphemeralSession(session)) {
    return Promise.reject(new Error('native-ephemeral-session:durable-transcript-owned-by-host'));
  }
  commitMessageToMemory(session, message);
  return getSessionTranscriptSink(session.projectPath, sessionId)
    .appendMessage(message)
    .then((outcome) => ({ sessionFound: true as const, ...outcome }));
}

/**
 * MR-1（mr1-transcript）：耐久 barrier——等待该会话此前提交的写入与进行中的 outbox
 * drain 收尾（append 类操作提交时点已同步完成，此处在终态公布前给调用方一个显式
 * awaited 边界）。session 不在内存时 no-op resolve false。
 */
export async function flushSessionTranscript(sessionId: string): Promise<boolean> {
  const session = sessions.get(sessionId);
  if (!session) return false;
  if (isNativeEphemeralSession(session)) return false;
  await getSessionTranscriptSink(session.projectPath, sessionId).flush();
  return true;
}

function classifyRetention(msg: SessionMessage): RetentionPriority {
  if (msg.role === 'user') return 'critical';
  if (msg.role === 'tool') {
    if (isMethodologySkillPayload(msg)) return 'critical';
    const totalOutput = msg.toolResults?.reduce((sum, r) => sum + r.output.length, 0) ?? 0;
    return totalOutput > 2000 ? 'compressible' : 'normal';
  }
  return 'normal';
}

/**
 * D-A1 豁免信号单点：`toolResults[].metadata.activeSkill.kind === 'methodology'`
 *（object 形态逐字段 typeof 守卫，mirror loop.ts readActiveSkillMetadata 的归一口径）。
 * kind 缺失 / 非 methodology 不豁免——非方法论 skill 载荷仍按体量分类（skill 工具可
 * 重载兜底 + 多 skill 累积不该吃豁免预算）。
 */
function isMethodologySkillPayload(msg: SessionMessage): boolean {
  for (const result of msg.toolResults ?? []) {
    const activeSkill = result.metadata?.activeSkill;
    if (!activeSkill || typeof activeSkill !== 'object') continue;
    if ((activeSkill as { kind?: unknown }).kind === 'methodology') return true;
  }
  return false;
}

export function updateStatus(
  sessionId: string,
  status: SessionState['status'],
  error?: string,
): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  session.status = status;
  if (status === 'running' || status === 'idle' || status === 'completed') {
    session.error = undefined;
  } else if (error) {
    session.error = error;
  }
  session.updatedAt = Date.now();
  if (!isNativeEphemeralSession(session)) persistSession(session);
}

export function updateSessionPermissionMode(
  sessionId: string,
  permissionMode: SessionPermissionMode,
): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  const currentCapability = getSessionCapabilityMode(sessionId);
  // 单调只读守恒：readonly 会话严禁降锁或覆盖成 discussion/execution/suggest/auto 等非 readonly 态
  if (
    permissionMode === 'readonly' ||
    session.permissionMode === 'readonly' ||
    session.capabilityMode === 'readonly' ||
    currentCapability === 'readonly'
  ) {
    session.permissionMode = 'readonly';
    session.behaviorMode = 'discuss';
    session.capabilityMode = 'readonly';
    sessionCapabilityModes.set(sessionId, 'readonly');
  } else {
    session.permissionMode = permissionMode;
    const nextCapability = resolveAgentCapabilityMode({
      permissionMode,
      behaviorMode: session.behaviorMode,
      hasActiveExecutionGrant: permissionMode === 'execution',
    });
    session.capabilityMode = nextCapability;
    sessionCapabilityModes.set(sessionId, nextCapability);
  }
  session.updatedAt = Date.now();
  if (!isNativeEphemeralSession(session)) persistSession(session);
}

export function updateSessionBehaviorMode(
  sessionId: string,
  behaviorMode: AgentBehaviorMode,
): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  const currentCapability = getSessionCapabilityMode(sessionId);
  // 单调只读守恒：readonly 会话仅改 behaviorMode 绝不可静默升权为可写态
  if (
    session.permissionMode === 'readonly' ||
    session.capabilityMode === 'readonly' ||
    currentCapability === 'readonly'
  ) {
    session.behaviorMode = 'discuss';
    session.capabilityMode = 'readonly';
    sessionCapabilityModes.set(sessionId, 'readonly');
  } else {
    session.behaviorMode = behaviorMode;
    const nextCapability = resolveAgentCapabilityMode({
      permissionMode: session.permissionMode,
      behaviorMode,
      hasActiveExecutionGrant: session.permissionMode === 'execution',
    });
    session.capabilityMode = nextCapability;
    sessionCapabilityModes.set(sessionId, nextCapability);
  }
  session.updatedAt = Date.now();
  if (!isNativeEphemeralSession(session)) persistSession(session);
}

/**
 * 9.8 创作模式（design D1）：更新会话创作模式标志。mirror updateSessionBehaviorMode——
 * field 写入 + persistSession。调用方负责 boolean 校验（IPC 边界 + workflow setter 双防线）。
 */
export function updateSessionCreationMode(sessionId: string, creationMode: boolean): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  session.creationMode = creationMode;
  session.updatedAt = Date.now();
  if (!isNativeEphemeralSession(session)) persistSession(session);
}

/**
 * Story 3.5: 更新会话参与档位（含 balanced 圈类别 / hands_off trustAdjudication，additive optional
 * 只更新显式提供的键）。mirror updateSessionBehaviorMode——field 写入 + persistSession。
 *
 * ⚠️ 调用方负责运行时 enum 校验（isValidParticipationGear / balancedAskCategorySchema）——
 * 本函数信任 caller（workflow setter 校验后调；chat 的 set_participation_gear 工具经 zod tool
 * schema 校验后调）。
 */
export function updateSessionParticipationGear(
  sessionId: string,
  gear: ParticipationGear,
  options?: { balancedAskCategories?: BalancedAskCategory[]; trustAdjudication?: boolean },
): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  session.participationGear = gear;
  if (options?.balancedAskCategories !== undefined) {
    session.balancedAskCategories = options.balancedAskCategories;
  }
  if (options?.trustAdjudication !== undefined) {
    session.trustAdjudication = options.trustAdjudication;
  }
  session.updatedAt = Date.now();
  if (!isNativeEphemeralSession(session)) persistSession(session);
}

export type UpdateSessionTitleResult =
  | { updated: true; title: string; titleSource: SessionTitleSource; session: SessionState }
  | {
      updated: false;
      reason: 'invalid-title' | 'not-found' | 'locked-manual' | 'already-auto' | 'already-titled';
    };

const MAX_SESSION_TITLE_LENGTH = 120;

export function updateSessionTitle(
  sessionId: string,
  rawTitle: string,
  titleSource: SessionTitleSource,
  options?: { allowOverwriteAuto?: boolean; persist?: boolean },
): UpdateSessionTitleResult {
  const cleaned =
    typeof rawTitle === 'string'
      ? rawTitle
          .replace(/[\r\n\t]+/g, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim()
          .slice(0, MAX_SESSION_TITLE_LENGTH)
          .trim()
      : '';
  if (!cleaned) return { updated: false, reason: 'invalid-title' };

  const session = sessions.get(sessionId);
  if (!session) return { updated: false, reason: 'not-found' };

  // Atomic manual-lock guard: fallback/auto updates MUST NEVER overwrite manual renames.
  if (titleSource !== 'manual' && session.titleSource === 'manual') {
    return { updated: false, reason: 'locked-manual' };
  }
  if (titleSource === 'auto' && session.titleSource === 'auto' && !options?.allowOverwriteAuto) {
    return { updated: false, reason: 'already-auto' };
  }
  if (
    titleSource === 'fallback' &&
    (session.titleSource === 'auto' || session.titleSource === 'fallback')
  ) {
    return { updated: false, reason: 'already-titled' };
  }

  session.title = cleaned;
  session.titleSource = titleSource;
  session.updatedAt = Date.now();
  if (options?.persist !== false && !isNativeEphemeralSession(session)) {
    persistSession(session, cleaned);
  }
  return { updated: true, title: cleaned, titleSource, session };
}
