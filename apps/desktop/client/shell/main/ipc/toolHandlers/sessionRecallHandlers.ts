/** Internal read-only cross-session history recall handler (same-project + dual-track isolated). */
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  getAgentSession,
  isRealUserMessage,
  listSessions,
  loadContinuations,
  loadMessagesFromFile,
  loadSessionMeta,
  sanitizeFallbackSessionTitle,
  stripStructuredRestrictedBlocks,
  type PersistedContinuationRecord,
  type SessionMessage,
  type SessionMeta,
} from '@closure/desktop-agent';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
  foldPathForDenyOrKey,
  sessionHistoryReadInputSchema,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { sanitizeLcmFtsTerm, summarySuppressionState } from '@closure/pi-runtime-host/runtime/lcm';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { previewWorkbenchDraftsForSessions } from '../../runtime/piDurable/workbenchDrafts';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { isAdultScopedSessionMeta, resolveSessionTrackScope } from '../dualTrackShellHelpers';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import type { ToolExecuteResponse, ToolHandler } from './types';

const STUB_CHAIN_AGENT_NAMES = new Set(['chapter-chain-dogfood', 'chapter-reextract']);
const SYSTEM_SKIP_MESSAGE_KINDS = new Set([
  'session_state_note',
  'intent_restate',
  'chain_completed_event',
  'bg_completed_event',
  'methodology_nudge',
]);

const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_SEARCH_LIMIT = 20;
const DEFAULT_RECENT_TURNS = 12;
const DEFAULT_FULL_LIMIT = 30;
const MAX_PREVIEW_CHARS = 80;
const MAX_DIGEST_CHARS_PER_SESSION = 6_000;
const MAX_DIGEST_TOTAL_CHARS = 24_000;
const MAX_RECENT_TOTAL_CHARS = 24_000;
const MAX_FULL_TOTAL_CHARS = 36_000;
const MAX_ATTACHMENT_DIGEST_PER_SESSION = 2_400;
const MAX_ATTACHMENT_DIGEST_TOTAL = 7_500;
const MAX_SESSION_ATTACHMENTS_EXPANDED = 10;
const SOURCE_CHANGED_REASON = 'read-context-unavailable:source-changed';
const SOURCE_CHANGED_GUIDANCE =
  '项目元数据已更新，当前旧会话的阅读范围已作废；请勿继续并行重试其他读工具，立即调用 ask_author（传 readContextChoices）重新确认阅读范围。';

export function isValidCrossSessionId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (trimmed === '.' || trimmed === '..') return false;
  if (/[\\/\x00-\x1f\x7f]|\.\./.test(trimmed)) return false;
  return true;
}

function isSessionDeletedOnDisk(projectDir: string, sessionId: string): boolean {
  if (!isValidCrossSessionId(sessionId)) return true;
  const root = path.resolve(projectDir);
  for (const dirName of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    const tombstone = path.join(root, dirName, 'sessions', `${sessionId}.jsonl.deleted`);
    try {
      assertWithinProject(root, tombstone);
      if (existsSync(tombstone)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function isChildOrStubSession(meta: Pick<SessionMeta, 'sessionRole' | 'agentName'>): boolean {
  if (meta.sessionRole === 'child') return true;
  return STUB_CHAIN_AGENT_NAMES.has(meta.agentName);
}

function belongsToProject(projectDir: string, candidateProjectPath: string | undefined): boolean {
  if (!candidateProjectPath || !candidateProjectPath.trim()) return true;
  return (
    foldPathForDenyOrKey(path.resolve(candidateProjectPath)) ===
    foldPathForDenyOrKey(path.resolve(projectDir))
  );
}

function belongsToProjectStrict(
  projectDir: string,
  candidateProjectPath: string | undefined,
): boolean {
  if (!candidateProjectPath || !candidateProjectPath.trim()) return false;
  return (
    foldPathForDenyOrKey(path.resolve(candidateProjectPath)) ===
    foldPathForDenyOrKey(path.resolve(projectDir))
  );
}

function sanitizeCrossSessionText(text: string, stripAdultOnly: boolean): string {
  if (!text) return '';
  if (!stripAdultOnly) return text;
  const pass1 = stripStructuredRestrictedBlocks(text, {
    stripAuthorOnly: false,
    stripAdultOnly: true,
  });
  return stripRestrictedTextBlocks(pass1, {
    stripAuthorOnly: false,
    stripAdultOnly: true,
  });
}

function resolveAllowAdultForSessionRecall(
  projectDir: string,
  readContext: NativeReadContext | undefined,
  currentSessionId?: string,
): boolean {
  if (isShowcaseSandboxTarget({ projectDir })) return false;
  const effectiveRc = readContext && readContext.h.kind !== 'unavailable' ? readContext : undefined;
  const { trackScope: sessionTrackScope } = resolveSessionTrackScope(projectDir, currentSessionId);
  return resolveProjectEffectiveRatingTrack(projectDir, {
    readContext: effectiveRc,
    ...(sessionTrackScope ? { sessionTrackScope } : {}),
  }).allowAdult;
}

function formatRelativeTime(epochMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '未知时间';
  const diffMs = Math.max(0, nowMs - epochMs);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(epochMs).toISOString().slice(0, 10);
}

function formatIsoShort(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return 'unknown';
  return new Date(epochMs).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}

function truncateChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

function collapseSingleLine(text: string): string {
  return text
    .replace(/<session_state\b[^>]*>[\s\S]*?<\/session_state>/gi, ' ')
    .replace(/\[session state note[^\]]*\]/gi, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function stripInjectedAttachmentHeaders(content: string): string {
  // User messages with attachments are formatted as "<blocks>\n---\n<user text>".
  const sepIdx = content.indexOf('\n---\n');
  if (
    sepIdx >= 0 &&
    /^\s*\[(选段引用|引用章节|结构 pattern|引用参考材料|引用手艺指南|引用手艺卡|引用文件|图片引用|引用历史会话)/.test(
      content,
    )
  ) {
    const tail = content.slice(sepIdx + 5).trim();
    if (tail.length > 0) return tail;
  }
  return content;
}

function extractLightweightUserPreview(
  messages: readonly SessionMessage[],
  stripAdultOnly: boolean,
): string {
  const realUsers = messages.filter(
    (m) => isRealUserMessage(m) && typeof m.content === 'string' && m.content.trim().length > 0,
  );
  if (realUsers.length === 0) return '';
  const cleanOne = (raw: string): string => {
    const body = stripInjectedAttachmentHeaders(raw);
    const safe = sanitizeCrossSessionText(body, stripAdultOnly);
    const fallback = sanitizeFallbackSessionTitle(safe, MAX_PREVIEW_CHARS);
    return fallback || truncateChars(collapseSingleLine(safe), MAX_PREVIEW_CHARS);
  };
  const firstPreview = cleanOne(realUsers[0]!.content);
  if (realUsers.length === 1) {
    return truncateChars(firstPreview, MAX_PREVIEW_CHARS);
  }
  const lastPreview = cleanOne(realUsers[realUsers.length - 1]!.content);
  if (!lastPreview || lastPreview === firstPreview) {
    return truncateChars(firstPreview, MAX_PREVIEW_CHARS);
  }
  const half = Math.floor((MAX_PREVIEW_CHARS - 7) / 2);
  return truncateChars(
    `首:${truncateChars(firstPreview, half)} | 近:${truncateChars(lastPreview, half)}`,
    MAX_PREVIEW_CHARS,
  );
}

function resolveLiveStatus(projectDir: string, meta: SessionMeta): string {
  const live = getAgentSession(meta.id);
  if (live && belongsToProjectStrict(projectDir, live.projectPath)) {
    return live.status;
  }
  return meta.status || 'idle';
}

function loadEligibleSessions(
  projectDir: string,
  includeChildren: boolean,
  allowAdult = false,
): SessionMeta[] {
  const raw = listSessions(projectDir);
  const out: SessionMeta[] = [];
  for (const s of raw) {
    if (!isValidCrossSessionId(s.id)) continue;
    if (!belongsToProject(projectDir, s.projectPath)) continue;
    if (isSessionDeletedOnDisk(projectDir, s.id)) continue;
    if (!includeChildren && isChildOrStubSession(s)) continue;
    if (!allowAdult && isAdultScopedSessionMeta(projectDir, s)) continue;
    out.push(s);
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return out;
}

function loadSessionMessagesSafe(projectDir: string, sessionId: string): SessionMessage[] {
  const live = getAgentSession(sessionId);
  if (
    live &&
    belongsToProjectStrict(projectDir, live.projectPath) &&
    Array.isArray(live.messages) &&
    live.messages.length > 0
  ) {
    return live.messages;
  }
  try {
    return loadMessagesFromFile(projectDir, sessionId);
  } catch {
    return [];
  }
}

function projectSessionMeta(
  src: Omit<SessionMeta, 'title' | 'children' | 'messageCount'> & {
    title?: string;
    children?: string[];
  },
  messageCount: number,
): SessionMeta {
  return {
    id: src.id,
    title: src.title?.trim() || src.id,
    ...(src.titleSource ? { titleSource: src.titleSource } : {}),
    agentName: src.agentName,
    projectPath: src.projectPath,
    status: src.status,
    ...(src.parentId ? { parentId: src.parentId } : {}),
    ...(src.sessionRole ? { sessionRole: src.sessionRole } : {}),
    ...(src.branchFromMessageId ? { branchFromMessageId: src.branchFromMessageId } : {}),
    ...(src.trackScope ? { trackScope: src.trackScope } : {}),
    ...(src.boundChapterId ? { boundChapterId: src.boundChapterId } : {}),
    children: src.children ?? [],
    messageCount,
    createdAt: src.createdAt,
    updatedAt: src.updatedAt,
  };
}

function resolveSessionMetaSafe(projectDir: string, sessionId: string): SessionMeta | null {
  if (!isValidCrossSessionId(sessionId)) return null;
  if (isSessionDeletedOnDisk(projectDir, sessionId)) return null;

  const listed = listSessions(projectDir).find((s) => s.id === sessionId);
  if (listed) return belongsToProject(projectDir, listed.projectPath) ? listed : null;

  const diskMeta = loadSessionMeta(projectDir, sessionId);
  if (diskMeta) {
    if (!belongsToProject(projectDir, diskMeta.projectPath)) return null;
    return projectSessionMeta(diskMeta, loadSessionMessagesSafe(projectDir, sessionId).length);
  }

  const live = getAgentSession(sessionId);
  if (live && belongsToProjectStrict(projectDir, live.projectPath)) {
    return projectSessionMeta(live, live.messages.length);
  }

  return null;
}

interface CleanedDialogueTurn {
  readonly role: 'user' | 'assistant' | 'tool';
  readonly createdAt: number;
  readonly text: string;
}

function foldToolMessage(msg: SessionMessage, stripAdultOnly: boolean): string {
  const results = msg.toolResults ?? [];
  if (results.length > 0) {
    return results
      .map((r) => {
        const len = typeof r.output === 'string' ? r.output.length : 0;
        const preview =
          typeof r.output === 'string' && r.output.trim().length > 0
            ? truncateChars(
                collapseSingleLine(sanitizeCrossSessionText(r.output, stripAdultOnly)),
                80,
              )
            : '';
        return `[工具结果: ${r.toolName} (${len} chars)${preview ? ` — ${preview}` : ''}]`;
      })
      .join(' ');
  }
  const len = typeof msg.content === 'string' ? msg.content.length : 0;
  return `[工具结果 (${len} chars)]`;
}

function cleanSessionMessages(
  messages: readonly SessionMessage[],
  stripAdultOnly: boolean,
  includeFoldedTools: boolean,
): CleanedDialogueTurn[] {
  const out: CleanedDialogueTurn[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.kind && SYSTEM_SKIP_MESSAGE_KINDS.has(msg.kind)) continue;
    if (msg.role === 'system') continue;

    if (msg.role === 'user') {
      if (!isRealUserMessage(msg)) continue;
      const safe = sanitizeCrossSessionText(msg.content ?? '', stripAdultOnly).trim();
      if (!safe) continue;
      out.push({ role: 'user', createdAt: msg.createdAt ?? 0, text: safe });
      continue;
    }

    if (msg.role === 'assistant') {
      const safeBody = sanitizeCrossSessionText(msg.content ?? '', stripAdultOnly).trim();
      const toolNames = Array.isArray(msg.toolCalls)
        ? msg.toolCalls
            .map((c) => c?.name)
            .filter((n): n is string => typeof n === 'string' && n.length > 0)
        : [];
      const toolSuffix = toolNames.length > 0 ? `[调用工具: ${toolNames.join(', ')}]` : '';
      const combined =
        safeBody && toolSuffix ? `${safeBody}\n${toolSuffix}` : safeBody || toolSuffix;
      if (!combined) continue;
      out.push({ role: 'assistant', createdAt: msg.createdAt ?? 0, text: combined });
      continue;
    }

    if (msg.role === 'tool' && includeFoldedTools) {
      out.push({
        role: 'tool',
        createdAt: msg.createdAt ?? 0,
        text: foldToolMessage(msg, stripAdultOnly),
      });
    }
  }
  return out;
}

interface LcmArchiveExcerpt {
  readonly sessionId: string;
  readonly sourceKind: string;
  readonly role: string;
  readonly text: string;
  readonly indexedAtMs: number;
  readonly source?: string;
  readonly agentRole?: string;
  readonly toolName?: string;
  readonly messageTimestampMs?: number;
}

interface LcmFtsSearchQueryResult {
  readonly available: boolean;
  readonly hits: LcmArchiveExcerpt[];
}

function resolvePiDurableSqlitePath(projectDir: string): string | undefined {
  const root = path.resolve(projectDir);
  for (const dirName of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    const candidate = path.join(root, dirName, 'runtime', 'pi-durable.sqlite');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function createReadonlyTxShim(
  db: ReturnType<typeof openManagedSqliteDatabase>,
): BetterSqliteTransactionContext {
  const denyWrite = (): never => {
    throw new Error('sessionRecallHandlers: write forbidden on pure read-only LCM query');
  };
  return {
    exec: async () => denyWrite(),
    run: async () => denyWrite(),
    runCounted: async () => denyWrite(),
    get: async <T extends object>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: async <T extends object>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    execSync: () => denyWrite(),
    runSync: () => denyWrite(),
    getSync: <T extends object>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    allSync: <T extends object>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
  };
}

function hasSummarySuppressionTables(db: ReturnType<typeof openManagedSqliteDatabase>): boolean {
  const countRow = db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='table' AND name IN ('closure_lcm_summary_nodes', 'closure_lcm_summary_edges', 'closure_lcm_revocations')",
    )
    .get() as { cnt: number } | undefined;
  return (countRow?.cnt ?? 0) === 3;
}

/**
 * Pure read-only FTS5 search against `pi-durable.sqlite` LCM full retrieval index.
 * Returns `{ available: false, hits: [] }` when DB or FTS5 table is absent so callers
 * smoothly fall back to pure read-only `.jsonl` scanning.
 */
function queryLcmFtsSearchReadonly(
  projectDir: string,
  query: string,
  allowedSessionIds: ReadonlySet<string>,
  options?: { readonly limit?: number },
): LcmFtsSearchQueryResult {
  if (allowedSessionIds.size === 0 || !query.trim()) return { available: false, hits: [] };
  const dbPath = resolvePiDurableSqlitePath(projectDir);
  if (!dbPath) return { available: false, hits: [] };
  let db: ReturnType<typeof openManagedSqliteDatabase> | undefined;
  try {
    db = openManagedSqliteDatabase(dbPath, { readonly: true });
    const hasItemsTable = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_lcm_retrieval_items'",
        )
        .get(),
    );
    const hasFtsTable = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_lcm_retrieval_fts'",
        )
        .get(),
    );
    if (!hasItemsTable || !hasFtsTable) return { available: false, hits: [] };

    const cols = db.prepare('PRAGMA table_info(closure_lcm_retrieval_items)').all() as Array<{
      name: string;
    }>;
    const colNames = new Set(cols.map((c) => c.name));
    const hasV2Cols = colNames.has('source') && colNames.has('agent_role');
    const hasToolName = colNames.has('tool_name');
    const hasMsgTs = colNames.has('message_timestamp_ms');
    const hasMsgIdx = colNames.has('message_index');
    const hasPartIdx = colNames.has('part_index');

    const hasSessionMap = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_pi_session_map'",
        )
        .get(),
    );
    const convToSession = new Map<string, string>();
    const targetProjectKey = foldPathForDenyOrKey(path.resolve(projectDir));
    if (hasSessionMap) {
      const mapRows = db
        .prepare(
          "SELECT conversation_id, business_id, project_path FROM closure_pi_session_map WHERE map_kind IN ('session','child')",
        )
        .all() as Array<{ conversation_id: string; business_id: string; project_path: string }>;
      for (const row of mapRows) {
        if (!row.business_id || !allowedSessionIds.has(row.business_id)) continue;
        if (
          row.project_path &&
          foldPathForDenyOrKey(path.resolve(row.project_path)) !== targetProjectKey
        )
          continue;
        convToSession.set(String(row.conversation_id), row.business_id);
      }
    }

    const hasRevocations = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_lcm_revocations'",
        )
        .get(),
    );
    const revokedRefs = new Set<string>();
    if (hasRevocations) {
      const revRows = db
        .prepare('SELECT scope, target_ref FROM closure_lcm_revocations')
        .all() as Array<{ scope: string; target_ref: string }>;
      for (const r of revRows) {
        revokedRefs.add(`${r.scope}:${r.target_ref}`);
      }
    }
    const canCheckSummarySuppression = hasSummarySuppressionTables(db);
    const readonlyTx = canCheckSummarySuppression ? createReadonlyTxShim(db) : undefined;

    const maxResults = Math.max(1, Math.min(options?.limit ?? 300, 500));
    const rawTerms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hasShortTerm = rawTerms.some((t) => Array.from(t).length < 3);
    const sanitized = sanitizeLcmFtsTerm(query);
    let candidateIds: string[] = [];
    if (sanitized.length > 0) {
      try {
        const ftsRows = db
          .prepare(
            `SELECT item_id FROM closure_lcm_retrieval_fts WHERE closure_lcm_retrieval_fts MATCH ?
             ORDER BY rank LIMIT ?`,
          )
          .all(sanitized, maxResults * 2) as Array<{ item_id: string }>;
        candidateIds = ftsRows.map((r) => r.item_id);
      } catch {
        candidateIds = [];
      }
    }

    const selectCols = [
      'item_id',
      'conversation_id',
      'project_path',
      'source_kind',
      'entry_id',
      hasMsgIdx ? 'message_index' : 'NULL AS message_index',
      hasPartIdx ? 'part_index' : 'NULL AS part_index',
      'role',
      'text_excerpt',
      'indexed_at_ms',
      hasV2Cols ? 'source' : 'NULL AS source',
      hasV2Cols ? 'agent_role' : 'NULL AS agent_role',
      hasToolName ? 'tool_name' : 'NULL AS tool_name',
      hasMsgTs ? 'message_timestamp_ms' : 'NULL AS message_timestamp_ms',
    ].join(', ');

    type RawRow = {
      item_id: string;
      conversation_id: string;
      project_path: string;
      source_kind: string;
      entry_id: string | null;
      message_index: number | null;
      part_index: number | null;
      role: string;
      text_excerpt: string;
      indexed_at_ms: number;
      source: string | null;
      agent_role: string | null;
      tool_name: string | null;
      message_timestamp_ms: number | null;
    };

    const rawRows: RawRow[] = [];
    if (candidateIds.length > 0) {
      const rankOrder = new Map<string, number>();
      candidateIds.forEach((id, idx) => rankOrder.set(id, idx));
      const CHUNK = 400;
      for (let i = 0; i < candidateIds.length; i += CHUNK) {
        const chunk = candidateIds.slice(i, i + CHUNK);
        const ph = chunk.map(() => '?').join(',');
        const rows = db
          .prepare(
            `SELECT ${selectCols}
             FROM closure_lcm_retrieval_items
             WHERE scope = 'conversation-archive' AND item_id IN (${ph})`,
          )
          .all(...chunk) as RawRow[];
        rawRows.push(...rows);
      }
      const rankOf = (id: string) => rankOrder.get(id) ?? Number.MAX_SAFE_INTEGER;
      rawRows.sort((a, b) => rankOf(a.item_id) - rankOf(b.item_id));
    } else if (hasShortTerm && rawTerms.length > 0) {
      const targetConversationIds = [
        ...new Set<string>([...convToSession.keys(), ...allowedSessionIds]),
      ];
      const CHUNK = 400;
      for (let i = 0; i < targetConversationIds.length; i += CHUNK) {
        const chunk = targetConversationIds.slice(i, i + CHUNK);
        const ph = chunk.map(() => '?').join(',');
        const rows = db
          .prepare(
            `SELECT ${selectCols}
             FROM closure_lcm_retrieval_items
             WHERE scope = 'conversation-archive' AND conversation_id IN (${ph})
             ORDER BY indexed_at_ms DESC LIMIT ?`,
          )
          .all(...chunk, maxResults * 2) as RawRow[];
        for (const r of rows) {
          const lower = (r.text_excerpt ?? '').toLowerCase();
          if (rawTerms.every((t) => lower.includes(t))) {
            rawRows.push(r);
          }
        }
      }
    }

    const hits: LcmArchiveExcerpt[] = [];
    for (const row of rawRows) {
      if (
        row.project_path &&
        foldPathForDenyOrKey(path.resolve(row.project_path)) !== targetProjectKey
      )
        continue;
      const mappedSessionId =
        convToSession.get(String(row.conversation_id)) ??
        (allowedSessionIds.has(String(row.conversation_id))
          ? String(row.conversation_id)
          : undefined);
      if (!mappedSessionId) continue;
      if (revokedRefs.has(`project:${row.project_path}`)) continue;
      if (revokedRefs.has(`conversation:${row.conversation_id}`)) continue;
      if (row.entry_id && revokedRefs.has(`entry:${row.conversation_id}:${row.entry_id}`)) continue;
      if (
        row.entry_id &&
        row.message_index !== null &&
        row.part_index !== null &&
        revokedRefs.has(
          `part:${row.conversation_id}:${row.entry_id}:${row.message_index}:${row.part_index}`,
        )
      ) {
        continue;
      }
      // P1-1: Enforce transitive DAG source revocation suppression on summary items
      if (readonlyTx && row.source_kind === 'summary' && row.entry_id) {
        if (
          summarySuppressionState(
            readonlyTx,
            String(row.conversation_id),
            row.entry_id,
            row.project_path,
          ).suppressed
        ) {
          continue;
        }
      }
      if (typeof row.text_excerpt !== 'string' || !row.text_excerpt.trim()) continue;
      // P1-1: When query contains any <3 char term, verify exact presence of ALL terms on FTS5 hits
      if (hasShortTerm && rawTerms.length > 0) {
        const lower = row.text_excerpt.toLowerCase();
        if (!rawTerms.every((t) => lower.includes(t))) continue;
      }
      hits.push({
        sessionId: mappedSessionId,
        sourceKind: row.source_kind,
        role: row.role || 'summary',
        text: row.text_excerpt,
        indexedAtMs: row.indexed_at_ms ?? 0,
        ...(row.source ? { source: row.source } : {}),
        ...(row.agent_role ? { agentRole: row.agent_role } : {}),
        ...(row.tool_name ? { toolName: row.tool_name } : {}),
        ...(typeof row.message_timestamp_ms === 'number'
          ? { messageTimestampMs: row.message_timestamp_ms }
          : {}),
      });
      if (hits.length >= maxResults) break;
    }

    return { available: true, hits };
  } catch {
    return { available: false, hits: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Pure read-only query against `pi-durable.sqlite` LCM `conversation-archive` table
 * (never lazily creates a DB, always closes handle in `finally`).
 */
function queryLcmConversationArchiveReadonly(
  projectDir: string,
  allowedSessionIds: ReadonlySet<string>,
  options?: { readonly summaryOnly?: boolean; readonly limit?: number },
): LcmArchiveExcerpt[] {
  if (allowedSessionIds.size === 0) return [];
  const dbPath = resolvePiDurableSqlitePath(projectDir);
  if (!dbPath) return [];
  let db: ReturnType<typeof openManagedSqliteDatabase> | undefined;
  try {
    db = openManagedSqliteDatabase(dbPath, { readonly: true });
    const hasItemsTable = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_lcm_retrieval_items'",
        )
        .get(),
    );
    if (!hasItemsTable) return [];

    const hasSessionMap = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_pi_session_map'",
        )
        .get(),
    );
    const convToSession = new Map<string, string>();
    const targetProjectKey = foldPathForDenyOrKey(path.resolve(projectDir));

    if (hasSessionMap) {
      const mapRows = db
        .prepare(
          "SELECT conversation_id, business_id, project_path FROM closure_pi_session_map WHERE map_kind IN ('session','child')",
        )
        .all() as Array<{ conversation_id: string; business_id: string; project_path: string }>;
      for (const row of mapRows) {
        if (!row.business_id || !allowedSessionIds.has(row.business_id)) continue;
        if (
          row.project_path &&
          foldPathForDenyOrKey(path.resolve(row.project_path)) !== targetProjectKey
        )
          continue;
        convToSession.set(String(row.conversation_id), row.business_id);
      }
    }

    const hasRevocations = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_lcm_revocations'",
        )
        .get(),
    );
    const revokedRefs = new Set<string>();
    if (hasRevocations) {
      const revRows = db
        .prepare('SELECT scope, target_ref FROM closure_lcm_revocations')
        .all() as Array<{ scope: string; target_ref: string }>;
      for (const r of revRows) {
        revokedRefs.add(`${r.scope}:${r.target_ref}`);
      }
    }

    const targetConversationIds = [
      ...new Set<string>([...convToSession.keys(), ...allowedSessionIds]),
    ];
    if (targetConversationIds.length === 0) return [];

    const summaryClause = options?.summaryOnly ? " AND source_kind = 'summary'" : '';
    const maxResults = Math.max(1, Math.min(options?.limit ?? 500, 500));
    const CHUNK_SIZE = 500;
    const rawRows: Array<{
      conversation_id: string;
      project_path: string;
      source_kind: string;
      entry_id: string | null;
      role: string;
      text_excerpt: string;
      indexed_at_ms: number;
    }> = [];

    for (let i = 0; i < targetConversationIds.length; i += CHUNK_SIZE) {
      const chunk = targetConversationIds.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const chunkRows = db
        .prepare(
          `SELECT conversation_id, project_path, source_kind, entry_id, role, text_excerpt, indexed_at_ms
           FROM closure_lcm_retrieval_items
           WHERE scope = 'conversation-archive'${summaryClause}
             AND conversation_id IN (${placeholders})
           ORDER BY indexed_at_ms DESC`,
        )
        .all(...chunk) as typeof rawRows;
      rawRows.push(...chunkRows);
    }

    if (targetConversationIds.length > CHUNK_SIZE) {
      rawRows.sort((a, b) => (b.indexed_at_ms ?? 0) - (a.indexed_at_ms ?? 0));
    }

    const results: LcmArchiveExcerpt[] = [];
    for (const row of rawRows) {
      if (
        row.project_path &&
        foldPathForDenyOrKey(path.resolve(row.project_path)) !== targetProjectKey
      )
        continue;
      const mappedSessionId =
        convToSession.get(String(row.conversation_id)) ??
        (allowedSessionIds.has(String(row.conversation_id))
          ? String(row.conversation_id)
          : undefined);
      if (!mappedSessionId) continue;
      if (revokedRefs.has(`conversation:${row.conversation_id}`)) continue;
      if (row.entry_id && revokedRefs.has(`entry:${row.conversation_id}:${row.entry_id}`)) continue;
      if (typeof row.text_excerpt !== 'string' || !row.text_excerpt.trim()) continue;
      results.push({
        sessionId: mappedSessionId,
        sourceKind: row.source_kind,
        role: row.role || 'summary',
        text: row.text_excerpt,
        indexedAtMs: row.indexed_at_ms ?? 0,
      });
      if (results.length >= maxResults) break;
    }
    return results;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

function buildSearchSnippet(text: string, terms: readonly string[], maxLen = 200): string {
  const collapsed = collapseSingleLine(text);
  const lower = collapsed.toLowerCase();
  let hitPos = -1;
  for (const t of terms) {
    const idx = lower.indexOf(t);
    if (idx >= 0 && (hitPos < 0 || idx < hitPos)) hitPos = idx;
  }
  if (hitPos < 0) return truncateChars(collapsed, maxLen);
  const start = Math.max(0, hitPos - 60);
  const end = Math.min(collapsed.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < collapsed.length ? '…' : '';
  return `${prefix}${collapsed.slice(start, end)}${suffix}`;
}

function matchesSearchTerms(text: string, terms: readonly string[]): boolean {
  if (!text || terms.length === 0) return false;
  const lower = text.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

function buildSingleSessionDigest(
  projectDir: string,
  meta: SessionMeta,
  options: {
    readonly currentSessionId?: string;
    readonly stripAdultOnly: boolean;
    readonly maxChars: number;
    readonly recentTurns?: number;
  },
): string {
  const { currentSessionId, stripAdultOnly, maxChars } = options;
  const recentTurnCount = Math.max(2, Math.min(options.recentTurns ?? 6, 20));
  const liveStatus = resolveLiveStatus(projectDir, meta);
  const isCurrent = currentSessionId === meta.id;
  const messages = loadSessionMessagesSafe(projectDir, meta.id);
  const cleaned = cleanSessionMessages(messages, stripAdultOnly, false);
  const continuations: PersistedContinuationRecord[] = loadContinuations(projectDir, meta.id);
  const draftPreview = previewWorkbenchDraftsForSessions(projectDir, [meta.id]);
  const lcmSummaries = queryLcmConversationArchiveReadonly(projectDir, new Set([meta.id]), {
    summaryOnly: true,
    limit: 3,
  });

  const safeTitle = sanitizeCrossSessionText(meta.title || meta.id, stripAdultOnly) || meta.id;
  const headerLines = [
    `### ${safeTitle}${isCurrent ? ' [current]' : ''}`,
    `- sessionId: \`${meta.id}\` | 状态: ${liveStatus} | 角色: ${meta.sessionRole ?? 'primary'} | 消息数: ${Math.max(meta.messageCount, messages.length)} | 更新: ${formatIsoShort(meta.updatedAt)} (${formatRelativeTime(meta.updatedAt)})`,
  ];
  if (draftPreview.draftTitles.length > 0) {
    const safeDrafts = draftPreview.draftTitles
      .slice(0, 8)
      .map((t) => sanitizeCrossSessionText(t, stripAdultOnly))
      .filter(Boolean);
    if (safeDrafts.length > 0) {
      headerLines.push(`- 关联工作台草稿 (${draftPreview.draftCount}): ${safeDrafts.join('、')}`);
    }
  }

  const sections: string[] = [headerLines.join('\n')];

  const latestContSummary = continuations[0]?.snapshot?.compacted?.summary?.trim();
  if (latestContSummary) {
    const safeSummary = sanitizeCrossSessionText(latestContSummary, stripAdultOnly);
    if (safeSummary) {
      sections.push(
        `**压缩摘要**\n${truncateChars(safeSummary, Math.min(1_500, Math.floor(maxChars * 0.35)))}`,
      );
    }
  } else if (lcmSummaries.length > 0) {
    const safeSummary = sanitizeCrossSessionText(lcmSummaries[0]!.text, stripAdultOnly);
    if (safeSummary) {
      sections.push(
        `**归档压缩摘要**\n${truncateChars(safeSummary, Math.min(1_500, Math.floor(maxChars * 0.35)))}`,
      );
    }
  }

  if (cleaned.length === 0) {
    sections.push('（该会话暂无有效对话正文）');
    return truncateChars(sections.join('\n\n'), maxChars);
  }

  // First user intent + recent K turns (deduped if session is short).
  const firstUserIdx = cleaned.findIndex((t) => t.role === 'user');
  const recentStartIdx = Math.max(0, cleaned.length - recentTurnCount);

  if (firstUserIdx >= 0 && firstUserIdx < recentStartIdx) {
    const firstTurn = cleaned[firstUserIdx]!;
    sections.push(
      `**首轮意图**\n[用户] ${truncateChars(firstTurn.text, Math.min(600, Math.floor(maxChars * 0.18)))}`,
    );
  }

  const recentSlice = cleaned.slice(recentStartIdx);
  const perTurnBudget = Math.max(
    240,
    Math.floor((maxChars - sections.join('\n\n').length - 200) / Math.max(1, recentSlice.length)),
  );
  const turnLines = recentSlice.map((t) => {
    const roleLabel = t.role === 'user' ? '用户' : '助手';
    return `[${roleLabel}] ${truncateChars(t.text, perTurnBudget)}`;
  });
  sections.push(
    `**近期关键对话（最近 ${recentSlice.length}/${cleaned.length} 条）**\n${turnLines.join('\n\n')}`,
  );

  return truncateChars(sections.join('\n\n'), maxChars);
}

/**
 * Shell-side verification & bounded digest enrichment for user-attached `SessionAttachment`s.
 * Always validates same-project membership and strips any renderer-supplied `resolvedDigest`
 * (even when `projectDir` is absent). Caps expanded attachments to `MAX_SESSION_ATTACHMENTS_EXPANDED`
 * (10) and strictly enforces `MAX_ATTACHMENT_DIGEST_TOTAL` (7,500 chars) without exceeding budget.
 */
export function resolveSessionAttachmentsForMessage(
  projectDir: string | undefined,
  attachments: readonly unknown[] | undefined,
  options?: { readonly currentSessionId?: string; readonly readContext?: NativeReadContext },
): unknown[] | undefined {
  if (!attachments || attachments.length === 0) return attachments ? [...attachments] : undefined;
  const hasSessionAtt = attachments.some(
    (item) =>
      item !== null && typeof item === 'object' && (item as { type?: unknown }).type === 'session',
  );
  if (!hasSessionAtt) return [...attachments];

  // Unconditionally strip any renderer-supplied `resolvedDigest` when projectDir is missing.
  if (typeof projectDir !== 'string' || !projectDir.trim()) {
    return attachments.map((raw) => {
      if (!raw || typeof raw !== 'object' || (raw as { type?: unknown }).type !== 'session') {
        return raw;
      }
      const rec = raw as Record<string, unknown>;
      const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
      const rawLabel = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : rawId;
      return {
        type: 'session',
        id: rawId,
        label: rawLabel,
        ...(typeof rec.messageCount === 'number' && Number.isFinite(rec.messageCount)
          ? { messageCount: rec.messageCount }
          : {}),
        ...(typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
          ? { updatedAt: rec.updatedAt }
          : {}),
      };
    });
  }

  assertSafePath(projectDir);
  const allowAdult = resolveAllowAdultForSessionRecall(
    projectDir,
    options?.readContext,
    options?.currentSessionId,
  );
  const stripAdultOnly = !allowAdult;

  const sessionAttCount = attachments.filter(
    (item) =>
      item !== null && typeof item === 'object' && (item as { type?: unknown }).type === 'session',
  ).length;
  const cappedCount = Math.min(sessionAttCount, MAX_SESSION_ATTACHMENTS_EXPANDED);
  const perSessionBudget = Math.min(
    MAX_ATTACHMENT_DIGEST_PER_SESSION,
    Math.floor(MAX_ATTACHMENT_DIGEST_TOTAL / Math.max(1, cappedCount)),
  );

  let remainingTotal = MAX_ATTACHMENT_DIGEST_TOTAL;
  let expandedCount = 0;
  const out: unknown[] = [];
  for (const raw of attachments) {
    if (!raw || typeof raw !== 'object' || (raw as { type?: unknown }).type !== 'session') {
      out.push(raw);
      continue;
    }
    const rec = raw as Record<string, unknown>;
    const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
    const rawLabel = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : rawId;
    const base: Record<string, unknown> = {
      type: 'session',
      id: rawId,
      label: sanitizeCrossSessionText(rawLabel, stripAdultOnly) || rawId,
      ...(typeof rec.messageCount === 'number' && Number.isFinite(rec.messageCount)
        ? { messageCount: rec.messageCount }
        : {}),
      ...(typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
        ? { updatedAt: rec.updatedAt }
        : {}),
    };
    if (expandedCount >= MAX_SESSION_ATTACHMENTS_EXPANDED || remainingTotal <= 0) {
      out.push(base);
      continue;
    }
    const rawMeta = resolveSessionMetaSafe(projectDir, rawId);
    const meta =
      rawMeta && (!allowAdult && isAdultScopedSessionMeta(projectDir, rawMeta) ? null : rawMeta);
    if (!meta) {
      const missingNote = truncateChars(
        '（该会话不存在、已删除或不属于当前项目，无法读取内容）',
        remainingTotal,
      );
      if (missingNote.length > 0) {
        base.resolvedDigest = missingNote;
        remainingTotal = Math.max(0, remainingTotal - missingNote.length);
      }
      expandedCount += 1;
      out.push(base);
      continue;
    }
    const budget = Math.min(perSessionBudget, remainingTotal);
    const digest = truncateChars(
      buildSingleSessionDigest(projectDir, meta, {
        currentSessionId: options?.currentSessionId,
        stripAdultOnly,
        maxChars: budget,
        recentTurns: 4,
      }),
      budget,
    );
    remainingTotal = Math.max(0, remainingTotal - digest.length);
    expandedCount += 1;
    base.label = sanitizeCrossSessionText(meta.title || rawLabel, stripAdultOnly) || meta.id;
    base.messageCount = meta.messageCount;
    base.updatedAt = meta.updatedAt;
    if (digest.length > 0) {
      base.resolvedDigest = digest;
    }
    out.push(base);
  }
  return out;
}

export const sessionHistoryReadHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId: currentSessionId,
  readContext,
}): Promise<ToolExecuteResponse> => {
  assertSafePath(projectDir);

  const parsed = sessionHistoryReadInputSchema.safeParse(params ?? {});
  if (!parsed.success) {
    return {
      title: 'session_history_read',
      output: `参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, reason: 'invalid-params' },
    };
  }

  // Gate 1: readContext drift / POV enforcement (cold-start 0 chapters allowed; source-changed forwarded; character/reader refused)
  if (readContext?.h.kind === 'unavailable') {
    const rawReason = readContext.h.reason ?? '';
    if (rawReason.includes('source-changed')) {
      return {
        title: 'session_history_read',
        output: SOURCE_CHANGED_GUIDANCE,
        metadata: {
          ok: false,
          reason: SOURCE_CHANGED_REASON,
          readContextStatus: 'unavailable',
          sourceChanged: true,
          actionRequired: 'ask_author_read_context',
        },
      };
    }
  }
  if (
    readContext &&
    readContext.h.kind !== 'unavailable' &&
    (readContext.pov.kind === 'character' || readContext.pov.kind === 'reader')
  ) {
    return {
      title: 'session_history_read',
      output: `当前视角为「${readContext.pov.kind}」，无权跨会话读取作者历史讨论。请切换为作者视角后再试。`,
      metadata: {
        ok: false,
        reason: 'read-context-pov-restricted',
        readContextStatus: 'restricted',
        pov: readContext.pov.kind,
      },
    };
  }

  const input = parsed.data;
  const allowAdult = resolveAllowAdultForSessionRecall(projectDir, readContext, currentSessionId);
  const stripAdultOnly = !allowAdult;
  const includeChildren = input.includeChildren === true;

  const targetReadIds: string[] = [];
  if (input.sessionId) targetReadIds.push(input.sessionId.trim());
  if (input.sessionIds) {
    for (const id of input.sessionIds) {
      const t = id.trim();
      if (t && !targetReadIds.includes(t)) targetReadIds.push(t);
    }
  }

  const inferredAction: 'list' | 'search' | 'read' =
    input.sessionAction ??
    (targetReadIds.length > 0
      ? 'read'
      : input.query && input.query.trim().length > 0
        ? 'search'
        : 'list');

  // ── Action 1: LIST ──
  if (inferredAction === 'list') {
    const eligible = loadEligibleSessions(projectDir, includeChildren, allowAdult);
    const offset = input.offset ?? 0;
    const limit = Math.min(input.limit ?? DEFAULT_LIST_LIMIT, 100);
    const page = eligible.slice(offset, offset + limit);

    if (eligible.length === 0) {
      return {
        title: 'recall_story(sessions:list)',
        output: '当前项目暂无可读取的持久会话记录。',
        metadata: {
          ok: true,
          action: 'list',
          total: 0,
          count: 0,
          offset,
          limit,
          allowAdult,
          sessions: [],
        },
      };
    }

    const lines: string[] = [
      `## 本项目会话清单（共 ${eligible.length} 个${includeChildren ? '，含子会话' : '主/分叉会话'}，当前展示 ${offset + 1}-${offset + page.length}）`,
      '',
    ];
    const itemsMeta: Array<Record<string, unknown>> = [];

    for (const s of page) {
      const isCurrent = s.id === currentSessionId;
      const liveStatus = resolveLiveStatus(projectDir, s);
      const msgs = loadSessionMessagesSafe(projectDir, s.id);
      const msgCount = Math.max(s.messageCount, msgs.length);
      const preview = extractLightweightUserPreview(msgs, stripAdultOnly);
      const safeTitle = sanitizeCrossSessionText(s.title || s.id, stripAdultOnly) || s.id;
      const roleTag = s.sessionRole && s.sessionRole !== 'primary' ? ` [${s.sessionRole}]` : '';
      const currentTag = isCurrent ? ' [current]' : '';
      lines.push(
        `- **${safeTitle}**${currentTag}${roleTag} (\`${s.id}\`) — ${liveStatus} · ${msgCount} 条消息 · ${formatRelativeTime(s.updatedAt)} (${formatIsoShort(s.updatedAt)})${preview ? `\n  预览: ${preview}` : ''}`,
      );
      itemsMeta.push({
        sessionId: s.id,
        title: safeTitle,
        current: isCurrent,
        status: liveStatus,
        role: s.sessionRole ?? 'primary',
        messageCount: msgCount,
        updatedAt: s.updatedAt,
        preview,
      });
    }

    if (offset + page.length < eligible.length) {
      lines.push(
        '',
        `_还有 ${eligible.length - offset - page.length} 个会话，可传 offset=${offset + page.length} 继续翻页。_`,
      );
    }

    return {
      title: 'recall_story(sessions:list)',
      output: lines.join('\n'),
      metadata: {
        ok: true,
        action: 'list',
        total: eligible.length,
        count: page.length,
        offset,
        limit,
        currentSessionId,
        allowAdult,
        sessions: itemsMeta,
      },
    };
  }

  // ── Action 2: SEARCH ──
  if (inferredAction === 'search') {
    const rawQuery = (input.query ?? '').trim();
    if (!rawQuery) {
      return {
        title: 'recall_story(sessions:search)',
        output:
          'sessions(search) 需要提供非空 query 检索词；若想查看项目会话清单，请改用 sessionAction="list"。',
        metadata: { ok: false, action: 'search', reason: 'missing-query' },
      };
    }

    const terms = rawQuery
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const eligible = loadEligibleSessions(projectDir, includeChildren, allowAdult);
    const eligibleMap = new Map(eligible.map((s) => [s.id, s]));
    const allowedSessionIdSet = new Set(eligible.map((s) => s.id));

    interface SearchHit {
      sessionId: string;
      title: string;
      timestamp: number;
      role: 'user' | 'assistant' | 'compaction_summary' | 'lcm_archive' | 'tool_call';
      snippet: string;
      source?: string;
      agentRole?: string;
      toolName?: string;
    }

    const hits: SearchHit[] = [];
    const seenKeys = new Set<string>();

    // P1-1: `sessionHistoryReadHandler` is strictly 100% pure read-only (zero disk writes, zero DB creation,
    // zero wal_checkpoint). Incremental self-healing runs only in non-readonly write/open lifecycle paths.
    const isSandbox = isShowcaseSandboxTarget({ projectDir });

    // Priority 1: Pure read-only LCM FTS5 full index search (with provenance + revocation suppression)
    const ftsQuery = !isSandbox
      ? queryLcmFtsSearchReadonly(projectDir, rawQuery, allowedSessionIdSet, { limit: 300 })
      : { available: false, hits: [] as LcmArchiveExcerpt[] };
    const searchBackend: 'lcm-fts5' | 'jsonl-fallback' = ftsQuery.available
      ? 'lcm-fts5'
      : 'jsonl-fallback';

    if (ftsQuery.available) {
      for (const item of ftsQuery.hits) {
        const meta = eligibleMap.get(item.sessionId);
        if (!meta) continue;
        const safeText = sanitizeCrossSessionText(item.text, stripAdultOnly);
        if (!matchesSearchTerms(safeText, terms)) continue;
        const snippet = buildSearchSnippet(safeText, terms, 220);
        const mappedRole: SearchHit['role'] =
          item.sourceKind === 'summary'
            ? 'lcm_archive'
            : item.role === 'user'
              ? 'user'
              : item.role === 'assistant'
                ? 'assistant'
                : item.role.startsWith('tool_call:')
                  ? 'tool_call'
                  : 'lcm_archive';
        const dedupeKey = `${item.sessionId}:${mappedRole}:${snippet.slice(0, 60)}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        const safeTitle =
          sanitizeCrossSessionText(meta.title || meta.id, stripAdultOnly) || meta.id;
        hits.push({
          sessionId: item.sessionId,
          title: safeTitle,
          timestamp: item.messageTimestampMs || item.indexedAtMs || meta.updatedAt,
          role: mappedRole,
          snippet,
          ...(item.source ? { source: item.source } : {}),
          ...(item.agentRole ? { agentRole: item.agentRole } : {}),
          ...(item.toolName ? { toolName: item.toolName } : {}),
        });
      }
    }

    // Pure read-only `.jsonl` + `continuations.json` supplement (handles 00000 sandbox, unindexed fresh turns,
    // un-chunked legacy rows, and live in-memory turns without performing any DB write!)
    for (const s of eligible) {
      const safeTitle = sanitizeCrossSessionText(s.title || s.id, stripAdultOnly) || s.id;
      const msgs = loadSessionMessagesSafe(projectDir, s.id);
      const cleaned = cleanSessionMessages(msgs, stripAdultOnly, false);
      const fallbackRole = s.sessionRole ?? s.agentName ?? 'primary';

      for (let i = cleaned.length - 1; i >= 0; i -= 1) {
        const turn = cleaned[i]!;
        if (turn.role !== 'user' && turn.role !== 'assistant') continue;
        if (!matchesSearchTerms(turn.text, terms)) continue;
        const snippet = buildSearchSnippet(turn.text, terms, 220);
        const dedupeKey = `${s.id}:${turn.role}:${snippet.slice(0, 60)}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        hits.push({
          sessionId: s.id,
          title: safeTitle,
          timestamp: turn.createdAt || s.updatedAt,
          role: turn.role,
          snippet,
          source: `session:${s.id}`,
          agentRole: fallbackRole,
        });
      }

      const continuations = loadContinuations(projectDir, s.id);
      for (const cont of continuations) {
        const rawSummary = cont.snapshot?.compacted?.summary ?? '';
        if (!rawSummary.trim()) continue;
        const safeSummary = sanitizeCrossSessionText(rawSummary, stripAdultOnly);
        if (!matchesSearchTerms(safeSummary, terms)) continue;
        const snippet = buildSearchSnippet(safeSummary, terms, 220);
        const dedupeKey = `${s.id}:cont:${snippet.slice(0, 60)}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        hits.push({
          sessionId: s.id,
          title: safeTitle,
          timestamp: cont.createdAt || s.updatedAt,
          role: 'compaction_summary',
          snippet,
          source: `session:${s.id}`,
          agentRole: 'summary',
        });
      }
    }

    // Legacy LCM archive fallback when FTS5 table is absent (e.g. minimal v1 DB without FTS5)
    if (!ftsQuery.available) {
      const lcmExcerpts = queryLcmConversationArchiveReadonly(projectDir, allowedSessionIdSet, {
        limit: 300,
      });
      for (const item of lcmExcerpts) {
        const meta = eligibleMap.get(item.sessionId);
        if (!meta) continue;
        const safeText = sanitizeCrossSessionText(item.text, stripAdultOnly);
        if (!matchesSearchTerms(safeText, terms)) continue;
        const snippet = buildSearchSnippet(safeText, terms, 220);
        const dedupeKey = `${item.sessionId}:lcm:${snippet.slice(0, 60)}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        const safeTitle =
          sanitizeCrossSessionText(meta.title || meta.id, stripAdultOnly) || meta.id;
        hits.push({
          sessionId: item.sessionId,
          title: safeTitle,
          timestamp: item.indexedAtMs || meta.updatedAt,
          role: 'lcm_archive',
          snippet,
          ...(item.source ? { source: item.source } : {}),
          ...(item.agentRole ? { agentRole: item.agentRole } : {}),
          ...(item.toolName ? { toolName: item.toolName } : {}),
        });
      }
    }

    hits.sort((a, b) => b.timestamp - a.timestamp);
    const offset = input.offset ?? 0;
    const limit = Math.min(input.limit ?? DEFAULT_SEARCH_LIMIT, 100);
    const page = hits.slice(offset, offset + limit);

    if (hits.length === 0) {
      return {
        title: 'recall_story(sessions:search)',
        output: `已在当前项目 ${eligible.length} 个会话（含压缩摘要与归档）中检索 "${rawQuery}"，未找到匹配记录。可尝试放宽关键词或调用 recall_story(mode="sessions", sessionAction="list") 查看全部会话。`,
        metadata: {
          ok: true,
          action: 'search',
          query: rawQuery,
          searchBackend,
          searchedSessions: eligible.length,
          total: 0,
          count: 0,
          allowAdult,
        },
      };
    }

    const lines: string[] = [
      `## 跨会话搜索结果："${rawQuery}"（命中 ${hits.length} 条，覆盖 ${eligible.length} 个会话，当前展示 ${offset + 1}-${offset + page.length}）`,
      '',
    ];
    for (const h of page) {
      const currentTag = h.sessionId === currentSessionId ? ' [current]' : '';
      const provenanceParts: string[] = [];
      if (h.source) provenanceParts.push(`来源: ${h.source}`);
      if (h.agentRole) provenanceParts.push(`角色: ${h.agentRole}`);
      if (h.toolName) provenanceParts.push(`工具: ${h.toolName}`);
      const provenanceSuffix =
        provenanceParts.length > 0 ? ` · ${provenanceParts.join(' · ')}` : '';
      lines.push(
        `- **${h.title}**${currentTag} (\`${h.sessionId}\`) · ${formatIsoShort(h.timestamp)} · [${h.role}]${provenanceSuffix}\n  ${h.snippet}`,
      );
    }

    return {
      title: 'recall_story(sessions:search)',
      output: lines.join('\n'),
      metadata: {
        ok: true,
        action: 'search',
        query: rawQuery,
        searchBackend,
        searchedSessions: eligible.length,
        total: hits.length,
        count: page.length,
        offset,
        limit,
        allowAdult,
        hits: page,
      },
    };
  }

  // ── Action 3: READ ──
  if (targetReadIds.length === 0) {
    return {
      title: 'recall_story(sessions:read)',
      output:
        'sessions(read) 需要指定 sessionId 或 sessionIds（1..10 个同项目会话 ID）。可先调用 sessionAction="list" 获取会话 ID。',
      metadata: { ok: false, action: 'read', reason: 'missing-session-id' },
    };
  }
  if (targetReadIds.length > 10) {
    return {
      title: 'recall_story(sessions:read)',
      output: `单次最多批量读取 10 个会话，收到 ${targetReadIds.length} 个。请分批读取。`,
      metadata: { ok: false, action: 'read', reason: 'too-many-sessions' },
    };
  }

  const invalidIds = targetReadIds.filter((id) => !isValidCrossSessionId(id));
  if (invalidIds.length > 0) {
    return {
      title: 'recall_story(sessions:read)',
      output: `存在非法 sessionId（禁止路径字符或越界标识）：${invalidIds.join(', ')}`,
      metadata: { ok: false, action: 'read', reason: 'invalid-session-id', invalidIds },
    };
  }

  const view: 'digest' | 'recent' | 'full' = input.sessionView ?? 'digest';
  const resolvedMetas: Array<{ id: string; meta: SessionMeta | null }> = targetReadIds.map((id) => {
    const m = resolveSessionMetaSafe(projectDir, id);
    return { id, meta: m && (!allowAdult && isAdultScopedSessionMeta(projectDir, m) ? null : m) };
  });

  const foundMetas = resolvedMetas.filter(
    (entry): entry is { id: string; meta: SessionMeta } => entry.meta !== null,
  );
  const missingIds = resolvedMetas.filter((entry) => entry.meta === null).map((entry) => entry.id);

  if (foundMetas.length === 0) {
    return {
      title: 'recall_story(sessions:read)',
      output: `未在当前项目中找到目标会话（可能不存在、已删除或属于其他项目）：${missingIds.join(', ')}`,
      metadata: {
        ok: false,
        action: 'read',
        view,
        reason: 'session-not-found',
        missingIds,
        allowAdult,
      },
    };
  }

  const blocks: string[] = [];
  if (missingIds.length > 0) {
    blocks.push(`> 提示：以下会话未在当前项目找到或已删除，已跳过：${missingIds.join(', ')}`);
  }

  if (view === 'digest') {
    const perSessionBudget = Math.min(
      MAX_DIGEST_CHARS_PER_SESSION,
      Math.floor(MAX_DIGEST_TOTAL_CHARS / foundMetas.length),
    );
    for (const { meta } of foundMetas) {
      blocks.push(
        buildSingleSessionDigest(projectDir, meta, {
          currentSessionId,
          stripAdultOnly,
          maxChars: perSessionBudget,
          recentTurns: input.limit,
        }),
      );
    }
    const output = truncateChars(blocks.join('\n\n---\n\n'), MAX_DIGEST_TOTAL_CHARS);
    return {
      title: `recall_story(sessions:read:${view})`,
      output,
      metadata: {
        ok: true,
        action: 'read',
        view,
        count: foundMetas.length,
        sessionIds: foundMetas.map((f) => f.id),
        ...(missingIds.length > 0 ? { missingIds } : {}),
        allowAdult,
      },
    };
  }

  if (view === 'recent') {
    const recentLimit = Math.min(input.limit ?? DEFAULT_RECENT_TURNS, 100);
    const perSessionBudget = Math.floor(MAX_RECENT_TOTAL_CHARS / foundMetas.length);

    for (const { meta } of foundMetas) {
      const safeTitle = sanitizeCrossSessionText(meta.title || meta.id, stripAdultOnly) || meta.id;
      const messages = loadSessionMessagesSafe(projectDir, meta.id);
      const cleaned = cleanSessionMessages(messages, stripAdultOnly, true);
      const slice = cleaned.slice(-recentLimit);
      const isCurrent = meta.id === currentSessionId;
      const lines = [
        `### ${safeTitle}${isCurrent ? ' [current]' : ''} (\`${meta.id}\`)`,
        `- 展示最近 ${slice.length}/${cleaned.length} 条清洗后记录（状态: ${resolveLiveStatus(projectDir, meta)} · 更新: ${formatIsoShort(meta.updatedAt)}）`,
        '',
        ...slice.map((t) => {
          const label = t.role === 'user' ? '用户' : t.role === 'assistant' ? '助手' : '工具';
          return `[${label} · ${formatIsoShort(t.createdAt)}]\n${t.text}`;
        }),
      ];
      blocks.push(truncateChars(lines.join('\n\n'), perSessionBudget));
    }
    const output = truncateChars(blocks.join('\n\n---\n\n'), MAX_RECENT_TOTAL_CHARS);
    return {
      title: `recall_story(sessions:read:${view})`,
      output,
      metadata: {
        ok: true,
        action: 'read',
        view,
        count: foundMetas.length,
        limit: recentLimit,
        sessionIds: foundMetas.map((f) => f.id),
        ...(missingIds.length > 0 ? { missingIds } : {}),
        allowAdult,
      },
    };
  }

  // view === 'full'
  const offset = input.offset ?? 0;
  const limit = Math.min(input.limit ?? DEFAULT_FULL_LIMIT, 100);
  const perSessionBudget = Math.floor(MAX_FULL_TOTAL_CHARS / foundMetas.length);

  for (const { meta } of foundMetas) {
    const safeTitle = sanitizeCrossSessionText(meta.title || meta.id, stripAdultOnly) || meta.id;
    const messages = loadSessionMessagesSafe(projectDir, meta.id);
    const cleaned = cleanSessionMessages(messages, stripAdultOnly, true);
    const slice = cleaned.slice(offset, offset + limit);
    const isCurrent = meta.id === currentSessionId;
    const lines = [
      `### ${safeTitle}${isCurrent ? ' [current]' : ''} (\`${meta.id}\`)`,
      `- 原文分页：第 ${offset + 1}-${offset + slice.length} 条 / 共 ${cleaned.length} 条（状态: ${resolveLiveStatus(projectDir, meta)}）`,
      '',
      ...slice.map((t, idx) => {
        const label = t.role === 'user' ? '用户' : t.role === 'assistant' ? '助手' : '工具';
        return `#${offset + idx + 1} [${label} · ${formatIsoShort(t.createdAt)}]\n${t.text}`;
      }),
    ];
    if (offset + slice.length < cleaned.length) {
      lines.push(
        `_还有 ${cleaned.length - offset - slice.length} 条记录，可传 offset=${offset + slice.length} 继续分页回看。_`,
      );
    }
    blocks.push(truncateChars(lines.join('\n\n'), perSessionBudget));
  }

  const output = truncateChars(blocks.join('\n\n---\n\n'), MAX_FULL_TOTAL_CHARS);
  return {
    title: `recall_story(sessions:read:${view})`,
    output,
    metadata: {
      ok: true,
      action: 'read',
      view,
      count: foundMetas.length,
      offset,
      limit,
      sessionIds: foundMetas.map((f) => f.id),
      ...(missingIds.length > 0 ? { missingIds } : {}),
      allowAdult,
    },
  };
};
