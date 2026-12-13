import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
/**
 * Session persistence — stores sessions in {projectPath}/.orison/sessions/
 *
 * - SQLite `index.db` for fast listing/searching (graceful per-project fallback if unavailable/corrupt)
 * - JSONL files for full message history
 * - JSON metadata files for session tree and recovery metadata
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type {
  SessionState,
  SessionMessage,
  PendingQuestionState,
  SessionTitleSource,
} from '../types';
import {
  isRealUserMessage,
  normalizeSessionTitleSource,
  sanitizeFallbackSessionTitle,
} from './sessionAutoTitle';
import type { ContinuationSnapshot } from '../context/continuation';
import type { SerializedSkillRunState } from '../runtime/skillRunState';
import type { ContextState } from '../context/contextManager';
import type { PinnedContextItem } from '../context/pinnedContext';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { logger } from '../logger';
import {
  getSessionTranscriptSink,
  assertProjectPersistenceWritable,
  isProjectPersistenceSealed,
  projectPersistenceKey,
  sealProjectTranscriptResources,
  type ProjectPersistenceHold,
} from './sessionTranscriptSink';
export {
  withProjectPersistenceAdmission,
  assertProjectPersistenceWritable,
} from './sessionTranscriptSink';
export type { ProjectPersistenceHold } from './sessionTranscriptSink';
import { normalizeChainModelHistory } from '../runtime/chainModelHistory';
import type { SessionPermissionMode } from '../runtime/toolPolicy';
import {
  resolveAgentCapabilityMode,
  type AgentBehaviorMode,
  type AgentCapabilityMode,
  type BalancedAskCategory,
  type ParticipationGear,
  type SessionTrackScope,
} from '@closure/shared-contracts';
import {
  ensureSessionTableSchema,
  normalizeBoundChapterId,
  normalizeSessionTrackScope,
} from './sessionTrackScopeGuard';

let SqliteDatabaseCtor: any = null;
try {
  const require = createRequire(import.meta.url);
  SqliteDatabaseCtor = require('better-sqlite3');
} catch {
  // Native module not available — SQLite index disabled, JSONL-only mode.
}

const SESSION_SQLITE_BUSY_TIMEOUT_MS = 5000;
const SESSION_SQLITE_DEGRADED_BASE_BACKOFF_MS = 1000;
const SESSION_SQLITE_DEGRADED_MAX_BACKOFF_MS = 30_000;

export type SessionIndexHealth = 'healthy' | 'degraded-jsonl' | 'corrupt';

export interface SessionIndexHandle {
  readonly dbPath: string;
  readonly projectKey: string;
  db: any | null;
  health: SessionIndexHealth;
  lastError?: string;
  failedAttempts: number;
  retryAfterMs?: number;
}

export interface SessionIndexHealthSnapshot {
  readonly dbPath: string;
  readonly health: SessionIndexHealth;
  readonly lastError?: string;
  readonly failedAttempts: number;
}

function sessionsDir(projectPath: string, create = false): string {
  const dir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions');
  if (create && !existsSync(dir)) {
    assertProjectPersistenceWritable(projectPath);
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

const sessionHandles = new Map<string, SessionIndexHandle>();

function classifySqliteErrorHealth(err: unknown): 'degraded-jsonl' | 'corrupt' {
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
  if (
    code === 'SQLITE_CORRUPT' ||
    code === 'SQLITE_NOTADB' ||
    /database disk image is malformed|file is not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(
      msg,
    )
  ) {
    return 'corrupt';
  }
  return 'degraded-jsonl';
}

function markHandleDegraded(
  projectPath: string,
  dbPath: string,
  err: unknown,
  openedDb?: any,
): SessionIndexHandle {
  const projectKey = projectPersistenceKey(projectPath);
  const existing = sessionHandles.get(projectKey);
  const targetDb = openedDb ?? existing?.db;
  if (targetDb) {
    try {
      targetDb.close();
    } catch {
      /* best effort — avoid Windows handle leak */
    }
  }
  const health = classifySqliteErrorHealth(err);
  const message = err instanceof Error ? err.message : String(err);
  const failedAttempts = (existing?.failedAttempts ?? 0) + 1;
  const backoffMs = Math.min(
    SESSION_SQLITE_DEGRADED_MAX_BACKOFF_MS,
    SESSION_SQLITE_DEGRADED_BASE_BACKOFF_MS * Math.pow(2, Math.min(failedAttempts - 1, 5)),
  );
  const next: SessionIndexHandle = {
    dbPath,
    projectKey,
    db: null,
    health,
    lastError: message,
    failedAttempts,
    ...(health === 'degraded-jsonl' ? { retryAfterMs: Date.now() + backoffMs } : {}),
  };
  sessionHandles.set(projectKey, next);
  return next;
}

export function getSessionIndexHealth(projectPath: string): SessionIndexHealthSnapshot {
  const dbPath = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions', 'index.db');
  const projectKey = projectPersistenceKey(projectPath);
  const handle = sessionHandles.get(projectKey);
  if (!handle) {
    return {
      dbPath,
      health: SqliteDatabaseCtor ? 'healthy' : 'degraded-jsonl',
      failedAttempts: 0,
    };
  }
  return {
    dbPath: handle.dbPath,
    health: handle.health,
    ...(handle.lastError ? { lastError: handle.lastError } : {}),
    failedAttempts: handle.failedAttempts,
  };
}

function getDb(projectPath: string, write = false): any | null {
  if (write) assertProjectPersistenceWritable(projectPath);
  if (!SqliteDatabaseCtor) return null;
  const projectKey = projectPersistenceKey(projectPath);
  if (!write && isProjectPersistenceSealed(projectPath)) {
    const sealedHandle = sessionHandles.get(projectKey);
    return sealedHandle?.health === 'healthy' && sealedHandle.db && sealedHandle.db.open !== false
      ? sealedHandle.db
      : null;
  }
  const existing = sessionHandles.get(projectKey);
  if (existing) {
    if (existing.health === 'healthy' && existing.db) {
      if (existing.db.open !== false) return existing.db;
      sessionHandles.delete(projectKey);
    } else if (existing.health === 'corrupt') {
      return null;
    } else if (
      existing.health === 'degraded-jsonl' &&
      existing.retryAfterMs &&
      Date.now() < existing.retryAfterMs
    ) {
      return null;
    }
  }
  // Strictly readonly when write=false: never mkdirSync or create an empty index.db/WAL or cache a handle if absent.
  const dir = sessionsDir(projectPath, write);
  const dbPath = path.join(dir, 'index.db');
  if (!write && !existsSync(dbPath)) {
    return null;
  }
  let openedDb: any = null;
  try {
    openedDb = new SqliteDatabaseCtor(dbPath);
    openedDb.pragma(`busy_timeout = ${SESSION_SQLITE_BUSY_TIMEOUT_MS}`);
    openedDb.pragma('journal_mode = WAL');
    openedDb.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        title_source TEXT,
        agent_name TEXT NOT NULL,
        project_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        parent_id TEXT,
        session_role TEXT,
        branch_from_message_id TEXT,
        children_json TEXT NOT NULL DEFAULT '[]',
        track_scope TEXT NOT NULL DEFAULT 'public',
        bound_chapter_id TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    ensureSessionTableSchema(openedDb);
    sessionHandles.set(projectKey, {
      dbPath,
      projectKey,
      db: openedDb,
      health: 'healthy',
      failedAttempts: 0,
    });
    return openedDb;
  } catch (err) {
    // M-P0-08 根治：仅关闭并降级当前项目的 SessionIndexHandle，严禁置空全局 SqliteDatabaseCtor！
    const degraded = markHandleDegraded(projectPath, dbPath, err, openedDb);
    logger.warn(
      {
        projectPath,
        dbPath,
        health: degraded.health,
        failedAttempts: degraded.failedAttempts,
        err: degraded.lastError,
      },
      'session index SQLite open failed; isolated project handle degraded to JSONL fallback',
    );
    return null;
  }
}

export function closeAllDbs(): void {
  for (const handle of sessionHandles.values()) {
    if (!handle.db) continue;
    try {
      handle.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      /* best effort */
    }
    try {
      handle.db.close();
    } catch {
      /* best effort */
    }
  }
  sessionHandles.clear();
}

export function closeDb(projectPath: string): void {
  const key = projectPersistenceKey(projectPath);
  for (const [handleKey, handle] of sessionHandles) {
    const root = path.dirname(path.dirname(path.dirname(handle.dbPath)));
    if (handleKey !== key && handle.projectKey !== key && projectPersistenceKey(root) !== key)
      continue;
    if (handle.db) {
      try {
        handle.db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        /* best effort */
      }
      try {
        handle.db.close();
      } catch {
        /* best effort */
      }
    }
    sessionHandles.delete(handleKey);
  }
}

export { closeDb as closeProjectSessionDb };

export function persistSession(session: SessionState, title?: string): void {
  assertProjectPersistenceWritable(session.projectPath);
  persistSessionMeta(session);
  const db = getDb(session.projectPath, true);
  if (!db) return;
  const explicitTitle =
    typeof title === 'string' && title.trim().length > 0 ? title.trim() : undefined;
  const sessionTitle =
    typeof session.title === 'string' && session.title.trim().length > 0
      ? session.title.trim()
      : undefined;
  const resolvedTitle = explicitTitle ?? sessionTitle ?? deriveTitle(session);
  try {
    db.prepare(`
      INSERT OR REPLACE INTO sessions (
        id, title, title_source, agent_name, project_path, status, parent_id, session_role,
        branch_from_message_id, children_json, track_scope, bound_chapter_id,
        message_count, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      session.id,
      resolvedTitle,
      session.titleSource ?? null,
      session.agentName,
      session.projectPath,
      session.status,
      session.parentId ?? null,
      session.sessionRole ?? null,
      session.branchFromMessageId ?? null,
      JSON.stringify(session.children ?? []),
      normalizeSessionTrackScope(session.trackScope),
      normalizeBoundChapterId(session.boundChapterId) ?? null,
      session.messages.length,
      session.createdAt,
      session.updatedAt,
    );
  } catch (err) {
    const dbPath = path.join(session.projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions', 'index.db');
    const degraded = markHandleDegraded(session.projectPath, dbPath, err);
    logger.warn(
      {
        sessionId: session.id,
        projectPath: session.projectPath,
        health: degraded.health,
        err: degraded.lastError,
      },
      'session index SQLite write failed; JSONL/meta remains authoritative store',
    );
  }
}

/**
 * MR-1（mr1-transcript）：JSONL append 经 SessionTranscriptSink 单一权威——写即耐久
 * （write+fsync 同步完成）、尾部损坏在 sink attach 时修复（不黏新行到破 JSON 后）、与
 * rewrite/delete 同序提交。签名与同步可见性行为不变；I/O 失败照旧同步 throw（legacy
 * appendFileSync 失败面保持）。逻辑失败（tombstone 拒写）仅 warn——legacy 无此状态。
 */
export function appendMessageToFile(
  projectPath: string,
  sessionId: string,
  message: SessionMessage,
): void {
  const outcome = getSessionTranscriptSink(projectPath, sessionId).appendMessageSync(message);
  if (!outcome.ok) {
    logger.warn(
      { sessionId, messageId: message.id, reason: outcome.reason },
      'transcript append rejected',
    );
  }
}

/**
 * MR-1（mr1-transcript）：全文件原子重写（truncate/compaction/fork restore）经同一 sink
 * 权威，重写后 sink 索引/配对状态按 messages 重建。tombstone 后拒绝（防复活已删会话），
 * 其余行为与 I/O 失败面同 legacy。
 */
export function overwriteMessagesFile(
  projectPath: string,
  sessionId: string,
  messages: SessionMessage[],
): void {
  const outcome = getSessionTranscriptSink(projectPath, sessionId).rewriteMessagesSync(messages);
  if (!outcome.ok) {
    logger.warn({ sessionId, reason: outcome.reason }, 'transcript rewrite rejected');
  }
}

export function loadMessagesFromFile(projectPath: string, sessionId: string): SessionMessage[] {
  const dir = sessionsDir(projectPath);
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  if (!existsSync(filePath)) return [];
  const lines = readFileSync(filePath, 'utf-8').trim().split('\n').filter(Boolean);
  // dogfood T1 Stage 4（design §8 / r3）：per-line 容错——坏行 skip + warn 不再整体 throw。
  // appendFileSync 非原子（进程崩溃可留半行），abort 高频化放大此风险；一行坏不再拖垮整个
  // 会话加载（旧行为：loadSession 直接抛 → agent:get-session IPC 异常）。
  const messages: SessionMessage[] = [];
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      logger.warn(
        {
          sessionId,
          line: line.slice(0, 120),
          err: err instanceof Error ? err.message : String(err),
        },
        'malformed JSONL line skipped',
      );
      continue;
    }
    // 半行截断可能 parse 成标量（"12" 等）——形态守卫：非对象即 skip。
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      !('role' in (parsed as Record<string, unknown>))
    ) {
      logger.warn({ sessionId }, 'non-message JSONL line skipped');
      continue;
    }
    messages.push(parsed as SessionMessage);
  }
  return messages;
}

export interface SessionMeta {
  id: string;
  title: string;
  titleSource?: SessionTitleSource;
  agentName: string;
  projectPath: string;
  status: string;
  parentId?: string;
  sessionRole?: 'primary' | 'child' | 'fork';
  branchFromMessageId?: string;
  children?: string[];
  trackScope?: SessionTrackScope;
  boundChapterId?: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export function listSessions(projectPath: string): SessionMeta[] {
  const dir = sessionsDir(projectPath, false);
  if (!existsSync(dir)) return [];
  const dbPath = path.join(dir, 'index.db');
  if (existsSync(dbPath)) {
    const db = getDb(projectPath, false);
    if (db) {
      try {
        const rows = db
          .prepare(`
          SELECT id, title, title_source as titleSource, agent_name as agentName, project_path as projectPath,
                 status, parent_id as parentId, session_role as sessionRole,
                 branch_from_message_id as branchFromMessageId, children_json as childrenJson,
                 track_scope as trackScope, bound_chapter_id as boundChapterId,
                 message_count as messageCount, created_at as createdAt, updated_at as updatedAt
          FROM sessions
          ORDER BY updated_at DESC
        `)
          .all() as Array<SessionMeta & { childrenJson?: string; titleSource?: unknown }>;
        return rows.map((row) => {
          const titleSource = normalizeSessionTitleSource(row.titleSource);
          const boundChapterId = normalizeBoundChapterId(row.boundChapterId);
          return {
            ...row,
            ...(titleSource !== undefined ? { titleSource } : { titleSource: undefined }),
            trackScope: normalizeSessionTrackScope(row.trackScope),
            ...(boundChapterId ? { boundChapterId } : { boundChapterId: undefined }),
            children: parseChildrenJson(row.childrenJson),
          };
        });
      } catch (err) {
        // M-P0-08 根治：SQLite 查询报错时隔离降级当前项目句柄并回退到 JSONL/meta 扫描，严禁返回空数组造成“会话全部消失”假象！
        const degraded = markHandleDegraded(projectPath, dbPath, err);
        logger.warn(
          { projectPath, dbPath, health: degraded.health, err: degraded.lastError },
          'session index SQLite query failed; falling back to JSONL/meta directory scan',
        );
      }
    }
  }
  // Fallback: list from JSONL / .meta.json files (zero DB creation / zero disk writes)
  const sessionIds = new Set(
    readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl') || f.endsWith('.meta.json'))
      .map((f) => f.replace(/(\.meta\.json|\.jsonl)$/, '')),
  );
  return [...sessionIds]
    .map((id) => {
      let meta: SessionMetaState | undefined;
      try {
        meta = loadSessionMeta(projectPath, id);
      } catch (err) {
        logger.warn(
          { projectPath, sessionId: id, err: err instanceof Error ? err.message : String(err) },
          'malformed session meta skipped during fallback scan',
        );
      }
      const titleSource = normalizeSessionTitleSource(meta?.titleSource);
      const boundChapterId = normalizeBoundChapterId(meta?.boundChapterId);
      return {
        id,
        title:
          typeof meta?.title === 'string' && meta.title.trim().length > 0 ? meta.title.trim() : id,
        ...(titleSource !== undefined ? { titleSource } : {}),
        agentName: meta?.agentName ?? 'writer',
        projectPath,
        status: meta?.status ?? 'idle',
        parentId: meta?.parentId,
        sessionRole: meta?.sessionRole,
        branchFromMessageId: meta?.branchFromMessageId,
        children: meta?.children ?? [],
        trackScope: normalizeSessionTrackScope(meta?.trackScope),
        ...(boundChapterId ? { boundChapterId } : {}),
        messageCount: 0,
        createdAt: meta?.createdAt ?? 0,
        updatedAt: meta?.updatedAt ?? 0,
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function deletePersistedSession(projectPath: string, sessionId: string): void {
  assertProjectPersistenceWritable(projectPath);
  const db = getDb(projectPath, true);
  if (db) {
    try {
      db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    } catch (err) {
      const dbPath = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions', 'index.db');
      const degraded = markHandleDegraded(projectPath, dbPath, err);
      logger.warn(
        { sessionId, projectPath, health: degraded.health, err: degraded.lastError },
        'session index SQLite delete failed; continuing with JSONL/meta delete',
      );
    }
  }
  getSessionTranscriptSink(projectPath, sessionId).deleteTranscriptSync();
  const dir = sessionsDir(projectPath);
  const metaPath = path.join(dir, `${sessionId}.meta.json`);
  if (existsSync(metaPath)) unlinkSync(metaPath);
  const continuationsPath = path.join(dir, `${sessionId}.continuations.json`);
  try {
    if (existsSync(continuationsPath)) unlinkSync(continuationsPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
}

export interface SessionMetaState {
  chainModelHistory?: import('@closure/shared-contracts').ChainModelHistory[];
  id: string;
  title?: string;
  titleSource?: SessionTitleSource;
  agentName: string;
  projectPath: string;
  status: SessionState['status'];
  permissionMode?: SessionPermissionMode;
  capabilityMode?: AgentCapabilityMode;
  trackScope?: SessionTrackScope;
  boundChapterId?: string;
  behaviorMode?: AgentBehaviorMode;
  /** 9.8 创作模式（design D1，additive optional，旧 meta 无字段 → loadSession 缺省 off）。 */
  creationMode?: boolean;
  /** Story 3.5: 参与档位（additive optional，旧 meta 无字段 → loadSession 缺省 'smart'）。 */
  participationGear?: ParticipationGear;
  balancedAskCategories?: BalancedAskCategory[];
  trustAdjudication?: boolean;
  /** 渐次披露 Level-2 工具展开集（additive optional，跨进程与 LRU 淘汰持久化）。 */
  expandedDisclosureTools?: string[];
  parentId?: string;
  children: string[];
  branchFromMessageId?: string;
  sessionRole?: 'primary' | 'child' | 'fork';
  createdAt: number;
  updatedAt: number;
  error?: string;
  skillRunState?: SerializedSkillRunState;
  /** 9.3 强制选择（W2 / D10）：待答提问镜像（注册/解除/中止三写点清写；空态 = undefined 不落键）。 */
  pendingQuestions?: PendingQuestionState[];
  /** 9.5 动态选方法论（W2 / D4，additive optional）：克制指纹（同指纹不重提，跨重启持久）。 */
  methodologyRecFingerprint?: string;
  /** 9.6 研究真实性（W4 / D4.2，additive optional）：真实性预检克制指纹（同指纹不重提，跨重启持久）。 */
  researchRecFingerprint?: string;
  contextState?: ContextState;
  pinnedContext?: PinnedContextItem[];
}

export interface PersistedContinuationRecord {
  continuationId: string;
  sessionId: string;
  createdAt: number;
  snapshot: ContinuationSnapshot;
}

function persistSessionMeta(session: SessionState): void {
  const metaPath = path.join(sessionsDir(session.projectPath, true), `${session.id}.meta.json`);
  const meta: SessionMetaState = {
    id: session.id,
    title: session.title,
    titleSource: session.titleSource,
    agentName: session.agentName,
    projectPath: session.projectPath,
    status: session.status,
    permissionMode: session.permissionMode,
    capabilityMode:
      session.capabilityMode ??
      resolveAgentCapabilityMode({
        permissionMode: session.permissionMode,
        behaviorMode: session.behaviorMode,
        hasActiveExecutionGrant: session.permissionMode === 'execution',
      }),
    trackScope: normalizeSessionTrackScope(session.trackScope),
    boundChapterId: normalizeBoundChapterId(session.boundChapterId),
    behaviorMode: session.behaviorMode,
    // 9.8 创作模式：持久化（mirror behaviorMode）。
    creationMode: session.creationMode,
    participationGear: session.participationGear,
    balancedAskCategories: session.balancedAskCategories,
    trustAdjudication: session.trustAdjudication,
    expandedDisclosureTools: session.expandedDisclosureTools,
    parentId: session.parentId,
    children: session.children ?? [],
    branchFromMessageId: session.branchFromMessageId,
    sessionRole: session.sessionRole,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    error: session.error,
    skillRunState: session.skillRunState,
    pendingQuestions: session.pendingQuestions,
    // 9.5 动态选方法论：克制指纹持久化（mirror pendingQuestions——手工字段映射，漏写即不落盘）。
    methodologyRecFingerprint: session.methodologyRecFingerprint,
    // 9.6 研究真实性：预检克制指纹持久化（mirror 上行——手工字段映射，漏写即不落盘）。
    researchRecFingerprint: session.researchRecFingerprint,
    contextState: session.contextState,
    pinnedContext: session.pinnedContext,
    chainModelHistory: normalizeChainModelHistory(session.chainModelHistory, {
      projectPath: session.projectPath,
      sessionId: session.id,
    }),
  };
  atomicWriteFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
}

export function loadSessionMeta(
  projectPath: string,
  sessionId: string,
): SessionMetaState | undefined {
  const metaPath = path.join(sessionsDir(projectPath), `${sessionId}.meta.json`);
  if (!existsSync(metaPath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(metaPath, 'utf-8')) as unknown;
  } catch (err) {
    logger.warn(
      { projectPath, sessionId, metaPath, err: err instanceof Error ? err.message : String(err) },
      'malformed session meta JSON ignored; falling back to transcript history',
    );
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    logger.warn(
      { projectPath, sessionId, metaPath },
      'non-object session meta JSON ignored; falling back to transcript history',
    );
    return undefined;
  }
  return parsed as SessionMetaState;
}

export function persistContinuation(
  projectPath: string,
  record: PersistedContinuationRecord,
): void {
  assertProjectPersistenceWritable(projectPath);
  const filePath = path.join(
    sessionsDir(projectPath, true),
    `${record.sessionId}.continuations.json`,
  );
  const existing = loadContinuations(projectPath, record.sessionId);
  const next = [
    record,
    ...existing.filter((item) => item.continuationId !== record.continuationId),
  ].slice(0, 20);
  atomicWriteFileSync(filePath, JSON.stringify(next, null, 2), 'utf-8');
}

export function loadContinuations(
  projectPath: string,
  sessionId: string,
): PersistedContinuationRecord[] {
  const filePath = path.join(sessionsDir(projectPath), `${sessionId}.continuations.json`);
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
    return Array.isArray(parsed) ? (parsed as PersistedContinuationRecord[]) : [];
  } catch {
    return [];
  }
}

export function loadContinuationById(
  projectPath: string,
  sessionId: string,
  continuationId: string,
): PersistedContinuationRecord | undefined {
  return loadContinuations(projectPath, sessionId).find(
    (item) => item.continuationId === continuationId,
  );
}

function deriveTitle(session: SessionState): string {
  const firstUser = session.messages.find((m) => isRealUserMessage(m));
  if (!firstUser) return 'New conversation';
  const cleaned = sanitizeFallbackSessionTitle(firstUser.content);
  return cleaned || 'New conversation';
}

function parseChildrenJson(value: string | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

/** Seal synchronously; real accepted runs/outbox writes settle before project-only SQLite checkpoint/close. */
export function sealProjectPersistence(projectPath: string): ProjectPersistenceHold {
  const sinkHold = sealProjectTranscriptResources(projectPath);
  const key = projectPersistenceKey(projectPath, true);
  return {
    assertSealed: sinkHold.assertSealed,
    async drain() {
      await sinkHold.drain();
      for (const [handleKey, handle] of sessionHandles) {
        let matches = handleKey === key || handle.projectKey === key;
        if (!matches) {
          const root = path.dirname(path.dirname(path.dirname(handle.dbPath)));
          try {
            matches = projectPersistenceKey(root, true) === key;
          } catch {
            matches = false;
          }
        }
        if (!matches) continue;
        if (handle.db) {
          const checkpoint: unknown = handle.db.pragma('wal_checkpoint(FULL)');
          if (
            !Array.isArray(checkpoint) ||
            checkpoint.some(
              (row) => !row || typeof row !== 'object' || !('busy' in row) || row.busy !== 0,
            )
          )
            throw new Error('restore-session-index-checkpoint-unsettled');
          handle.db.close();
        }
        sessionHandles.delete(handleKey);
      }
      sinkHold.assertSealed();
    },
    release: sinkHold.release,
  };
}
