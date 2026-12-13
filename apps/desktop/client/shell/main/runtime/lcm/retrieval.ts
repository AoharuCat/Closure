import { createHash } from 'node:crypto';
import type { BetterSqliteTransactionContext } from '../piDurable/sqliteAdapter';
import { estimateLcmTokens, type LcmFactStatus, type LcmRetrievalScope } from './identity';
import { ensureLcmRetrievalV2Columns } from './lcmSchema';
import { checkLcmRevocation, summarySuppressionState } from './revocation';

// ── MR-4 LCM：检索投影 + 混合检索 + token EMA（AC-04）──
//
// 作用域分离（L10）：project-kb / research-evidence / conversation-archive 三域
// 各自独立命中——同中文词跨域不串。conversation-archive 域的 trigram FTS5 +
// RRF 混合是 shell `closureRetrieval`（projects.db closure-*）的**镜像模式**
// （零 import ≠ 零同步：sanitize/RRF 判据演进须同检）。project-kb 域经注入
// port 委托现有 searchClosure——本模块不绑死 projects.db 单例。
//
// 事实状态纪律：item 的 fact_status 只从源显式传播（缺省 unclassified ≠ fact）；
// 检索/摘要永不升级 hypothesis/fiction → fact。
//
// 撤销纪律：被撤销源在打分/回包**之前**过滤——不泄露文本、计数或 id。

export const LCM_RRF_K = 60;

/** trigram FTS 查询词消毒（closureRetrieval.sanitizeFtsTerm 的镜像判据）。 */
export function sanitizeLcmFtsTerm(term: string): string {
  let sanitized = term.replace(/["'^-]/g, ' ').trim();
  sanitized = sanitized.replace(/\s+/g, ' ');
  if (sanitized.length === 0) return '';
  // 每段引号包裹作短语（短段 <3 字符 trigram 无效，短语匹配兜底不炸 MATCH）。
  return sanitized
    .split(' ')
    .map((segment) => `"${segment}"`)
    .join(' ');
}

export interface LcmRetrievalItemInput {
  readonly projectPath: string;
  readonly conversationId: string;
  readonly scope: LcmRetrievalScope;
  readonly sourceKind: 'entry-part' | 'summary' | 'blob';
  readonly entryId?: string;
  readonly messageIndex?: number;
  readonly partIndex?: number;
  readonly role: string;
  readonly factStatus: LcmFactStatus;
  readonly text: string;
  /** 溯源来源标识（如 `leader@<nodeId>` / `<sister>@<cardId>` / `session:<id>`）。 */
  readonly source?: string;
  /** 产出该条目的角色（如 `leader` / `sister` / `writer` / `primary` / `child`）。 */
  readonly agentRole?: string;
  /** 结构化 toolCall 时的工具名称。 */
  readonly toolName?: string;
  /** 原始消息时间戳（毫秒）。 */
  readonly messageTimestampMs?: number;
}

export interface LcmRetrievalItemRow {
  readonly item_id: string;
  readonly project_path: string;
  readonly conversation_id: string;
  readonly scope: LcmRetrievalScope;
  readonly source_kind: string;
  readonly entry_id: string | null;
  readonly message_index: number | null;
  readonly part_index: number | null;
  readonly role: string;
  readonly fact_status: LcmFactStatus;
  readonly text_sha256: string;
  readonly text_excerpt: string;
  readonly token_estimate: number;
  readonly indexed_at_ms: number;
  readonly source: string | null;
  readonly agent_role: string | null;
  readonly tool_name: string | null;
  readonly message_timestamp_ms: number | null;
}

const SKIP_RAW_MESSAGE_KINDS = new Set([
  'session_state_note',
  'intent_restate',
  'chain_completed_event',
  'bg_completed_event',
  'methodology_nudge',
]);

export interface LcmRawToolCallRecord {
  readonly id?: string;
  readonly name: string;
  readonly arguments?: unknown;
}

export interface LcmRawMessageRecord {
  readonly id?: string;
  readonly messageId?: string;
  readonly role: string;
  readonly content?: string;
  readonly kind?: string;
  readonly createdAt?: number;
  readonly source?: string;
  readonly agentRole?: string;
  readonly toolCalls?: readonly LcmRawToolCallRecord[];
}

export interface LcmIndexSessionMessagesInput {
  readonly projectPath: string;
  readonly conversationId: string;
  readonly messages: readonly LcmRawMessageRecord[];
  readonly defaultSource?: string;
  readonly defaultAgentRole?: string;
  readonly startIndex?: number;
  readonly nowMs: number;
  readonly excerptMaxChars?: number;
}

export interface LcmIndexSessionMessagesResult {
  readonly indexedItems: number;
  readonly indexedMessages: number;
  readonly indexedToolCalls: number;
  readonly lastMessageIndex: number;
}

export interface LcmFtsRepairResult {
  readonly missingRestored: number;
  readonly orphansRemoved: number;
  readonly repaired: boolean;
}

function itemIdOf(item: LcmRetrievalItemInput): string {
  const identity = [
    item.projectPath,
    item.scope,
    item.sourceKind,
    item.conversationId,
    item.entryId ?? '-',
    item.messageIndex ?? -1,
    item.partIndex ?? -1,
  ].join('\u0000');
  return createHash('sha256').update(identity).digest('hex');
}

function excerptOf(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join('');
}

function serializeToolCallArgs(args: unknown): string {
  if (typeof args === 'string') return args;
  if (args === undefined || args === null) return '';
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

/**
 * 索引检索项（幂等：item_id 身份键去重；重索引刷新 excerpt 与溯源字段）。excerpt 是可重建
 * 的 bounded 投影；正文真相在不可变 native entry / 会话 JSONL。
 */
export function indexLcmRetrievalItems(
  tx: BetterSqliteTransactionContext,
  items: readonly LcmRetrievalItemInput[],
  nowMs: number,
  excerptMaxChars = 600,
): number {
  let count = 0;
  for (const item of items) {
    const itemId = itemIdOf(item);
    const excerpt = excerptOf(item.text, excerptMaxChars);
    const textSha = createHash('sha256').update(item.text).digest('hex');
    const existing = tx.getSync<{ item_id: string }>(
      'SELECT item_id FROM closure_lcm_retrieval_items WHERE item_id = ?',
      itemId,
    );
    tx.runSync('DELETE FROM closure_lcm_retrieval_fts WHERE item_id = ?', itemId);
    if (existing !== undefined) {
      tx.runSync('DELETE FROM closure_lcm_retrieval_items WHERE item_id = ?', itemId);
    }
    tx.runSync(
      `INSERT INTO closure_lcm_retrieval_items
       (item_id, project_path, conversation_id, scope, source_kind, entry_id, message_index, part_index,
        role, fact_status, text_sha256, text_excerpt, token_estimate, indexed_at_ms,
        source, agent_role, tool_name, message_timestamp_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      itemId,
      item.projectPath,
      item.conversationId,
      item.scope,
      item.sourceKind,
      item.entryId ?? null,
      item.messageIndex ?? null,
      item.partIndex ?? null,
      item.role,
      item.factStatus,
      textSha,
      excerpt,
      estimateLcmTokens(excerpt),
      nowMs,
      item.source ?? null,
      item.agentRole ?? null,
      item.toolName ?? null,
      item.messageTimestampMs ?? null,
    );
    tx.runSync(
      'INSERT INTO closure_lcm_retrieval_fts (text_excerpt, item_id) VALUES (?, ?)',
      excerpt,
      itemId,
    );
    count += 1;
  }
  return count;
}

const DEFAULT_SESSION_CHUNK_CHARS = 600;
const SESSION_CHUNK_OVERLAP_CHARS = 60;
const MAX_CHUNKS_PER_MESSAGE = 64;
const TOOL_CALL_PART_INDEX_BASE = 1_000;

function splitMessageIntoBoundedChunks(text: string, chunkChars: number): string[] {
  const safeChunk = Math.max(120, chunkChars);
  const chars = Array.from(text);
  if (chars.length <= safeChunk) return [text];
  const overlap = Math.min(SESSION_CHUNK_OVERLAP_CHARS, Math.floor(safeChunk / 4));
  const step = Math.max(1, safeChunk - overlap);
  const chunks: string[] = [];
  for (
    let start = 0;
    start < chars.length && chunks.length < MAX_CHUNKS_PER_MESSAGE;
    start += step
  ) {
    const end = Math.min(chars.length, start + safeChunk);
    const slice = chars.slice(start, end).join('');
    if (slice.trim().length > 0) chunks.push(slice);
    if (end >= chars.length) break;
  }
  return chunks.length > 0 ? chunks : [text.slice(0, safeChunk)];
}

/**
 * 幂等索引全量未压缩普通 `user`/`assistant` 对话消息与结构化 `toolCall` 记录，
 * 完整携带 `source`（如 `leader@<nodeId>` / `<sister>@<cardId>` / `session:<id>`）与 `agentRole` 溯源。
 * 超长消息按有界滑动窗口分块入库，确保尾段关键词不被截断漏召回。
 */
export function indexUncompressedSessionMessages(
  tx: BetterSqliteTransactionContext,
  input: LcmIndexSessionMessagesInput,
): LcmIndexSessionMessagesResult {
  const startIndex = Math.max(0, input.startIndex ?? 0);
  const chunkChars = input.excerptMaxChars ?? DEFAULT_SESSION_CHUNK_CHARS;
  const defaultSource = input.defaultSource ?? `session:${input.conversationId}`;
  const defaultAgentRole = input.defaultAgentRole ?? 'primary';
  const items: LcmRetrievalItemInput[] = [];
  let indexedMessages = 0;
  let indexedToolCalls = 0;
  let lastMessageIndex = startIndex - 1;

  for (let i = startIndex; i < input.messages.length; i += 1) {
    lastMessageIndex = i;
    const msg = input.messages[i];
    if (!msg || typeof msg !== 'object') continue;
    if (msg.kind && SKIP_RAW_MESSAGE_KINDS.has(msg.kind)) continue;
    if (msg.role === 'system') continue;

    const entryId =
      typeof msg.messageId === 'string' && msg.messageId.trim()
        ? msg.messageId.trim()
        : typeof msg.id === 'string' && msg.id.trim()
          ? msg.id.trim()
          : `msg:${i}`;
    const source =
      typeof msg.source === 'string' && msg.source.trim() ? msg.source.trim() : defaultSource;
    const agentRole =
      typeof msg.agentRole === 'string' && msg.agentRole.trim()
        ? msg.agentRole.trim()
        : defaultAgentRole;
    const messageTimestampMs =
      typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt)
        ? msg.createdAt
        : input.nowMs;

    if (msg.role === 'user' || msg.role === 'assistant') {
      const content = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (content.length > 0) {
        const chunks = splitMessageIntoBoundedChunks(content, chunkChars);
        for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx += 1) {
          items.push({
            projectPath: input.projectPath,
            conversationId: input.conversationId,
            scope: 'conversation-archive',
            sourceKind: 'entry-part',
            entryId,
            messageIndex: i,
            partIndex: chunkIdx,
            role: msg.role,
            factStatus: 'unclassified',
            text: chunks[chunkIdx]!,
            source,
            agentRole,
            messageTimestampMs,
          });
        }
        indexedMessages += 1;
      }
    }

    if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      for (let tcIdx = 0; tcIdx < msg.toolCalls.length; tcIdx += 1) {
        const tc = msg.toolCalls[tcIdx];
        if (!tc || typeof tc.name !== 'string' || !tc.name.trim()) continue;
        const toolName = tc.name.trim();
        const serializedArgs = serializeToolCallArgs(tc.arguments).slice(0, 512);
        const callIdPart = typeof tc.id === 'string' && tc.id.trim() ? ` id=${tc.id.trim()}` : '';
        items.push({
          projectPath: input.projectPath,
          conversationId: input.conversationId,
          scope: 'conversation-archive',
          sourceKind: 'entry-part',
          entryId,
          messageIndex: i,
          partIndex: TOOL_CALL_PART_INDEX_BASE + tcIdx,
          role: `tool_call:${toolName}`,
          factStatus: 'unclassified',
          text: `[toolCall:${toolName}${callIdPart}] ${serializedArgs}`.trim(),
          source,
          agentRole,
          toolName,
          messageTimestampMs,
        });
        indexedToolCalls += 1;
      }
    }
  }

  const indexedItems =
    items.length > 0 ? indexLcmRetrievalItems(tx, items, input.nowMs, chunkChars) : 0;
  return {
    indexedItems,
    indexedMessages,
    indexedToolCalls,
    lastMessageIndex,
  };
}

/**
 * 自动检测并修复 `closure_lcm_retrieval_fts` 与 `closure_lcm_retrieval_items` 的缺失/孤儿漂移。
 */
export function repairLcmRetrievalFts(
  tx: BetterSqliteTransactionContext,
  projectPath?: string,
): LcmFtsRepairResult {
  ensureLcmRetrievalV2Columns(tx);
  const ftsExists = tx.getSync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_lcm_retrieval_fts'",
  );
  if (ftsExists === undefined) {
    tx.execSync(
      `CREATE VIRTUAL TABLE IF NOT EXISTS closure_lcm_retrieval_fts USING fts5(
        text_excerpt,
        item_id UNINDEXED,
        tokenize = 'trigram'
      )`,
    );
  }

  const missingRows =
    projectPath !== undefined
      ? tx.allSync<{ item_id: string; text_excerpt: string }>(
          `SELECT r.item_id, r.text_excerpt
         FROM closure_lcm_retrieval_items r
         WHERE r.project_path = ?
           AND NOT EXISTS (
             SELECT 1 FROM closure_lcm_retrieval_fts f WHERE f.item_id = r.item_id
           )`,
          projectPath,
        )
      : tx.allSync<{ item_id: string; text_excerpt: string }>(
          `SELECT r.item_id, r.text_excerpt
         FROM closure_lcm_retrieval_items r
         WHERE NOT EXISTS (
           SELECT 1 FROM closure_lcm_retrieval_fts f WHERE f.item_id = r.item_id
         )`,
        );

  for (const row of missingRows) {
    tx.runSync(
      'INSERT INTO closure_lcm_retrieval_fts (text_excerpt, item_id) VALUES (?, ?)',
      row.text_excerpt,
      row.item_id,
    );
  }

  const orphanRows = tx.allSync<{ item_id: string }>(
    `SELECT f.item_id
     FROM closure_lcm_retrieval_fts f
     WHERE NOT EXISTS (
       SELECT 1 FROM closure_lcm_retrieval_items r WHERE r.item_id = f.item_id
     )`,
  );
  for (const row of orphanRows) {
    tx.runSync('DELETE FROM closure_lcm_retrieval_fts WHERE item_id = ?', row.item_id);
  }

  return {
    missingRestored: missingRows.length,
    orphansRemoved: orphanRows.length,
    repaired: missingRows.length > 0 || orphanRows.length > 0,
  };
}

export interface LcmSearchResult {
  readonly itemId: string;
  readonly conversationId: string;
  readonly scope: LcmRetrievalScope;
  readonly sourceKind: string;
  readonly entryId: string | null;
  readonly messageIndex: number | null;
  readonly partIndex: number | null;
  readonly role: string;
  readonly factStatus: LcmFactStatus;
  readonly textExcerpt: string;
  readonly score: number;
  readonly source: string | null;
  readonly agentRole: string | null;
  readonly toolName: string | null;
  readonly messageTimestampMs: number | null;
}

export interface LcmSearchOptions {
  readonly projectPath: string;
  readonly query: string;
  readonly scopes?: readonly LcmRetrievalScope[];
  readonly limit?: number;
  /** LCM v3: optional role prefix filter for sister/blackboard isolation (e.g. 'sister:worldbuilder' or 'tool_call:'). */
  readonly rolePrefix?: string;
  /** LCM v3: optional conversationId whitelist for multi-agent blackboard isolation. */
  readonly conversationIds?: readonly string[];
  /** Wave 18C: optional source prefix filter (e.g. 'leader@' / 'session:'). */
  readonly sourcePrefix?: string;
  /** Wave 18C: optional agentRole whitelist filter (e.g. ['leader', 'sister']). */
  readonly agentRoles?: readonly string[];
  /** Wave 18C: whether to include structured toolCall entries (default true). */
  readonly includeToolCalls?: boolean;
}

interface FtsRow {
  readonly item_id: string;
}

/**
 * conversation-archive 域词法检索（trigram FTS5，短语消毒 + <3 字符短词安全 LIKE 兜底）。
 * 撤销项在打分前过滤（零泄露）。向量/重排融合在 lcmLayer 层组合（embed/rerank 是异步注入
 * 端口，本函数保持同步可测）。
 */
export function searchLcmArchive(
  tx: BetterSqliteTransactionContext,
  options: LcmSearchOptions,
): { results: LcmSearchResult[]; lexicalHits: number; vectorHits: number } {
  const limit = options.limit ?? 10;
  const scopes = options.scopes ?? ['conversation-archive'];
  const placeholders = scopes.map(() => '?').join(', ');
  const allowedConversations =
    options.conversationIds !== undefined ? new Set(options.conversationIds) : undefined;
  const allowedAgentRoles =
    options.agentRoles !== undefined ? new Set(options.agentRoles) : undefined;

  const allItems = tx.allSync<LcmRetrievalItemRow>(
    `SELECT item_id, project_path, conversation_id, scope, source_kind, entry_id, message_index, part_index,
            role, fact_status, text_sha256, text_excerpt, token_estimate, indexed_at_ms,
            source, agent_role, tool_name, message_timestamp_ms
     FROM closure_lcm_retrieval_items WHERE project_path = ? AND scope IN (${placeholders})`,
    options.projectPath,
    ...scopes,
  );

  // 撤销过滤与 LCM v3/18C 角色/溯源/会话黑板隔离（打分前；denied/异域不进任何列表）。
  const eligible = allItems.filter((item) => {
    if (allowedConversations !== undefined && !allowedConversations.has(item.conversation_id)) {
      return false;
    }
    if (options.rolePrefix !== undefined && !item.role.startsWith(options.rolePrefix)) {
      return false;
    }
    if (options.includeToolCalls === false && item.role.startsWith('tool_call:')) {
      return false;
    }
    if (
      options.sourcePrefix !== undefined &&
      !(item.source ?? '').startsWith(options.sourcePrefix)
    ) {
      return false;
    }
    if (
      allowedAgentRoles !== undefined &&
      (!item.agent_role || !allowedAgentRoles.has(item.agent_role))
    ) {
      return false;
    }
    if (item.entry_id !== null && item.source_kind === 'summary') {
      return !summarySuppressionState(tx, item.conversation_id, item.entry_id, item.project_path)
        .suppressed;
    }
    if (item.entry_id === null) {
      return !checkLcmRevocation(tx, {
        projectPath: item.project_path,
        conversationId: item.conversation_id,
      }).revoked;
    }
    return !checkLcmRevocation(tx, {
      projectPath: item.project_path,
      conversationId: item.conversation_id,
      entryId: item.entry_id,
      ...(item.message_index !== null ? { messageIndex: item.message_index } : {}),
      ...(item.part_index !== null ? { partIndex: item.part_index } : {}),
    }).revoked;
  });

  const byId = new Map(eligible.map((item) => [item.item_id, item]));
  const lexicalRank = new Map<string, number>();
  const sanitized = sanitizeLcmFtsTerm(options.query);
  if (sanitized.length > 0) {
    try {
      const ftsRows = tx.allSync<FtsRow>(
        `SELECT item_id FROM closure_lcm_retrieval_fts WHERE closure_lcm_retrieval_fts MATCH ?
         ORDER BY rank LIMIT ${Math.max(limit * 4, 40)}`,
        sanitized,
      );
      ftsRows.forEach((row, index) => lexicalRank.set(row.item_id, index + 1));
    } catch {
      // MATCH 语法失败（畸形词）→ 词法路空手而归，不炸整个检索。
    }
    // P1-1: Trigram FTS5 ignores <3 char terms (e.g. "北 琥珀星盘").
    // Whenever any term has <3 chars:
    //  1) Verify every FTS5 candidate actually contains ALL rawTerms (eliminates false positives), and
    //  2) If FTS5 yielded 0 raw hits (purely short-term query), fall back to exact substring scan over eligible items.
    const rawTerms = options.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hasShortTerm = rawTerms.some((t) => Array.from(t).length < 3);
    if (hasShortTerm && rawTerms.length > 0) {
      if (lexicalRank.size > 0) {
        const verified = new Map<string, number>();
        let nextRank = 1;
        for (const [itemId] of lexicalRank) {
          const candidate = byId.get(itemId);
          if (!candidate) continue;
          const lower = candidate.text_excerpt.toLowerCase();
          if (rawTerms.every((term) => lower.includes(term))) {
            verified.set(itemId, nextRank);
            nextRank += 1;
          }
        }
        lexicalRank.clear();
        for (const [itemId, r] of verified) lexicalRank.set(itemId, r);
      } else {
        let rank = 1;
        for (const item of eligible) {
          const lower = item.text_excerpt.toLowerCase();
          if (rawTerms.every((term) => lower.includes(term))) {
            lexicalRank.set(item.item_id, rank);
            rank += 1;
          }
        }
      }
    }
  }

  const scores = new Map<string, number>();
  for (const [itemId, rank] of lexicalRank) {
    if (!byId.has(itemId)) continue;
    scores.set(itemId, 1 / (LCM_RRF_K + rank));
  }
  // 注意向量路留待异步 embed 的统一入口（searchUnified）；本同步函数只做词法 +
  // 存量分数。向量融合在 lcmLayer 层组合（deps.embed 是异步端口）。

  const ranked = [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([itemId, score]) => {
      const item = byId.get(itemId)!;
      return {
        itemId,
        conversationId: item.conversation_id,
        scope: item.scope,
        sourceKind: item.source_kind,
        entryId: item.entry_id,
        messageIndex: item.message_index,
        partIndex: item.part_index,
        role: item.role,
        factStatus: item.fact_status,
        textExcerpt: item.text_excerpt,
        score,
        source: item.source ?? null,
        agentRole: item.agent_role ?? null,
        toolName: item.tool_name ?? null,
        messageTimestampMs: item.message_timestamp_ms ?? null,
      } satisfies LcmSearchResult;
    });

  return { results: ranked, lexicalHits: lexicalRank.size, vectorHits: 0 };
}

/** RRF 融合（多路 rank → 单一得分；k=60 镜像 closureRetrieval）。 */
export function fuseLcmRrf(
  ranksByItemId: ReadonlyMap<string, readonly number[]>,
): Map<string, number> {
  const fused = new Map<string, number>();
  for (const [itemId, ranks] of ranksByItemId) {
    let score = 0;
    for (const rank of ranks) score += 1 / (LCM_RRF_K + rank);
    fused.set(itemId, score);
  }
  return fused;
}

export interface LcmTokenCalibrationRow {
  readonly scope: string;
  readonly ema_ratio: number;
  readonly samples: number;
  readonly updated_at_ms: number;
}

/**
 * token EMA 校准（agent contextManager 镜像：0.8 旧 + 0.2 观测；ratio =
 * actual/estimated）。观测源 = native attempt usage 的实际 prompt tokens。
 */
export function updateLcmTokenCalibration(
  tx: BetterSqliteTransactionContext,
  scope: string,
  estimatedTokens: number,
  actualTokens: number,
  nowMs: number,
): LcmTokenCalibrationRow {
  if (estimatedTokens <= 0 || actualTokens < 0) {
    throw new Error(
      `lcm token calibration: invalid observation estimated=${estimatedTokens} actual=${actualTokens}`,
    );
  }
  const row = tx.getSync<LcmTokenCalibrationRow>(
    'SELECT scope, ema_ratio, samples, updated_at_ms FROM closure_lcm_token_calibration WHERE scope = ?',
    scope,
  );
  const observed = actualTokens / estimatedTokens;
  if (row === undefined || row.samples <= 0) {
    const fresh = { scope, ema_ratio: observed, samples: 1, updated_at_ms: nowMs };
    tx.runSync(
      'INSERT OR REPLACE INTO closure_lcm_token_calibration (scope, ema_ratio, samples, updated_at_ms) VALUES (?, ?, ?, ?)',
      scope,
      fresh.ema_ratio,
      fresh.samples,
      fresh.updated_at_ms,
    );
    return fresh;
  }
  const next = {
    scope,
    ema_ratio: 0.8 * row.ema_ratio + 0.2 * observed,
    samples: row.samples + 1,
    updated_at_ms: nowMs,
  };
  tx.runSync(
    'UPDATE closure_lcm_token_calibration SET ema_ratio = ?, samples = ?, updated_at_ms = ? WHERE scope = ?',
    next.ema_ratio,
    next.samples,
    next.updated_at_ms,
    scope,
  );
  return next;
}

export function readLcmTokenCalibration(
  tx: BetterSqliteTransactionContext,
  scope: string,
): LcmTokenCalibrationRow | undefined {
  return tx.getSync<LcmTokenCalibrationRow>(
    'SELECT scope, ema_ratio, samples, updated_at_ms FROM closure_lcm_token_calibration WHERE scope = ?',
    scope,
  );
}
