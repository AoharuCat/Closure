import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
  foldPathForDenyOrKey,
} from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { BetterSqliteTransactionContext } from '../piDurable/sqliteAdapter';
import { currentCommitSeq, entriesAtCommitSeq } from '../piDurable/hostFacts';
import type { LcmEntryRef, LcmRetrievalScope } from './identity';
import { applyClosureLcmSchema, ensureLcmRetrievalV2Columns } from './lcmSchema';
import { projectEntries, projectEntry, readPartText } from './partCoverage';
import { assembleLcmView, type LcmAssembleOptions, type LcmAssembleResult } from './assemble';
import {
  expandLcmSummary,
  type LcmExpandLimits,
  type LcmExpandOptions,
  type LcmExpandResult,
} from './expand';
import {
  indexLcmRetrievalItems,
  indexUncompressedSessionMessages,
  repairLcmRetrievalFts,
  fuseLcmRrf,
  searchLcmArchive,
  updateLcmTokenCalibration,
  type LcmFtsRepairResult,
  type LcmIndexSessionMessagesInput,
  type LcmIndexSessionMessagesResult,
  type LcmRawMessageRecord,
  type LcmRetrievalItemInput,
  type LcmSearchOptions,
} from './retrieval';
import {
  listLcmRevocations,
  purgeRevokedRetrievalItems,
  revokeLcm,
  type LcmRevokeInput,
  type LcmRevocationRow,
} from './revocation';
import {
  clearDerivedNodes,
  entryKindOf,
  LcmIndexGapError,
  sha256Hex,
  stripLcmSummaryEnvelope,
  writeSummaryNodeFromCommitted,
  type PiCompactionRow,
} from './summaryGraph';

// ── MR-4 LCM：层工厂（standalone 现在可用 + 集成接线面供 MR3 应用）──
//
// 两种形态共用本层：
//
// 1. **standalone**（factory 未接线即可用）：`openClosureLcmLayer({adapter,...})`
//    + `sync()`——按 committed cursor 从 `closure_pi_compaction`（D-PORT-04 已
//    commit 的 placement/provenance）增量派生。真实 compaction 走原生
//    Harness/Session stock 路径（测试直接跑 `conv.compact()`），本层只消费
//    committed 结果——无第二 timer/queue/retry/recovery driver（L03）。
// 2. **集成**（MR3 在 factory.ts 应用提案接线）：
//    storage bootstrap 调 `applyClosureLcmSchema`；beforeCompact 调
//    `observeCompact`；beforeCommit（correlate 之后）调 `recordPlacements(tx,now)`
//    ——与 placement/provenance 同事务，任何 LcmIndexGapError 整批回滚；
//    afterCommit 调 `commitPlacements`；onRollback 调 `rollback`。
//
// 预算纪律：一切上限复用宿主现有预算/帽（pinned 128K、摘要 token 估算 3.5 字
// 符），请求值与宿主帽取 min——不发明新全局策略。

/** 层所需的最小 SQL seam（真实 BetterSqliteAdapter 结构满足；测试可替身）。 */
export interface LcmQueuedSqlitePort {
  transactionSyncQueued<T>(fn: (tx: BetterSqliteTransactionContext) => T): Promise<T>;
}

export interface LcmHostBudgets {
  /** pinned 前缀 token 预算（宿主 PINNED_CONTEXT_TOKEN_BUDGET；缺省 128_000）。 */
  readonly pinnedTokenBudget?: number;
  /**
   * 视图组装的最大模型上下文窗口上限（缺省回退 `pinnedTokenBudget` 以保独立调用后向兼容；
   * 生产宿主传入长上下文安全上限如 `DEFAULT_HOST_MAX_VIEW_TOKENS = 2_097_152`，并由请求侧按活动模型窗口钳制）。
   */
  readonly maxViewTokens?: number;
  readonly expandTokens?: number;
  readonly expandOutputBytes?: number;
  readonly expandItems?: number;
  readonly expandDepth?: number;
  readonly expandTimeMs?: number;
  readonly excerptMaxChars?: number;
  readonly syncBatch?: number;
  readonly blobByteThreshold?: number;
}

const DEFAULT_PINNED_TOKEN_BUDGET = 128_000;
/** 生产宿主视图组装安全红线（覆盖 Gemini 4 / Claude 5 / DeepSeek / Kimi K3 等 1M–2M 长上下文模型）。 */
export const DEFAULT_HOST_MAX_VIEW_TOKENS = 2_097_152;
const DEFAULT_EXPAND_OUTPUT_BYTES = 1_000_000;
const DEFAULT_EXPAND_ITEMS = 200;
const DEFAULT_EXPAND_DEPTH = 8;
const DEFAULT_EXPAND_TIME_MS = 5_000;
const DEFAULT_EXCERPT_CHARS = 2_000;
const DEFAULT_SYNC_BATCH = 500;
const DEFAULT_BLOB_BYTE_THRESHOLD = 16_384;

/** project-kb 域委托端口（现有 searchClosure 的注入形态；缺省关闭）。 */
export type LcmProjectKbPort = (
  query: string,
  opts: { readonly limit: number },
) => Promise<readonly { readonly id: string; readonly excerpt: string; readonly score?: number }[]>;

/** 重排端口（cross-encoder 注入；缺省关闭）。 */
export type LcmRerankPort = (
  query: string,
  candidates: readonly { readonly itemId: string; readonly text: string }[],
) => Promise<readonly string[]>;

export interface ClosureLcmLayerOptions {
  readonly adapter: LcmQueuedSqlitePort;
  readonly projectPath: string;
  readonly now?: () => number;
  readonly budgets?: LcmHostBudgets;
  readonly projectKbSearch?: LcmProjectKbPort;
  readonly rerank?: LcmRerankPort;
}

/** beforeCompact 观测（MR3 接线传入；task id 富化用，缺省可全空）。 */
export interface LcmObserveCompactInput {
  readonly conversationId: string;
  readonly taskId: string;
  readonly reason: string;
  readonly entryIds: readonly string[];
  readonly firstKept: string;
  readonly now: number;
}

export interface LcmPlacementRecording {
  readonly placedSummaries: readonly {
    readonly summaryEntryId: string;
    readonly depth: number | undefined;
    readonly sourceCount: number | undefined;
  }[];
}

export interface LcmSyncResult {
  readonly scanned: number;
  readonly nodesWritten: number;
  readonly gaps: number;
  readonly retrievalItemsIndexed: number;
}

export interface LcmUnifiedSearchResult {
  readonly results: readonly {
    readonly itemId: string;
    readonly scope: LcmRetrievalScope | 'project-kb-delegated';
    readonly conversationId: string | null;
    readonly entryId: string | null;
    readonly factStatus: string | null;
    readonly textExcerpt: string;
    readonly score: number;
    readonly role?: string | null;
    readonly sourceKind?: string | null;
    readonly source?: string | null;
    readonly agentRole?: string | null;
    readonly toolName?: string | null;
    readonly messageTimestampMs?: number | null;
  }[];
  readonly archiveHits: number;
  readonly projectKbHits: number;
  readonly reranked: boolean;
}

export interface LcmSelfHealOptions {
  readonly sessionsDir?: string;
  readonly includeNativeEntries?: boolean;
  readonly nowMs?: number;
  readonly excerptMaxChars?: number;
}

export interface LcmStandaloneSelfHealOptions extends LcmSelfHealOptions {
  /** Only allowed for non-sandbox projects when explicitly bootstrapping LCM DB. Default false (zero lazy DB creation). */
  readonly createIfMissing?: boolean;
}

export interface LcmSelfHealResult {
  readonly skippedReason?: 'showcase-sandbox-readonly' | 'db-not-found' | 'legacy-unmanaged-schema';
  readonly ftsRepair: LcmFtsRepairResult;
  readonly sessionsScanned: number;
  readonly sessionsHealed: number;
  readonly deletedSessionsPurged?: number;
  readonly messagesIndexed: number;
  readonly toolCallsIndexed: number;
  readonly continuationsIndexed: number;
  readonly nativeEntriesIndexed: number;
}

export interface LcmIndexNativeEntriesOptions {
  readonly conversationIds?: readonly string[];
  readonly defaultSource?: string;
  readonly defaultAgentRole?: string;
  readonly nowMs?: number;
}

export interface LcmIndexNativeEntriesResult {
  readonly scannedEntries: number;
  readonly indexedItems: number;
}

export interface LcmRebuildResult {
  readonly nodesCleared: boolean;
  readonly sync: LcmSyncResult;
  readonly purgedRetrievalItems: number;
}

interface Observation {
  readonly conversationId: string;
  readonly taskId: string;
  readonly firstKept: string;
  readonly atMs: number;
}

/** 层端口（factory 集成形态的类型锚；standalone 测试同面）。 */
export interface ClosureLcmLayer {
  bootstrap: () => Promise<void>;
  observeCompact: (input: LcmObserveCompactInput) => void;
  recordPlacements: (tx: BetterSqliteTransactionContext, nowMs: number) => LcmPlacementRecording;
  commitPlacements: () => void;
  rollback: () => void;
  sync: () => Promise<LcmSyncResult>;
  indexSessionMessages: (
    input: Omit<LcmIndexSessionMessagesInput, 'projectPath' | 'nowMs'> & {
      readonly nowMs?: number;
    },
  ) => Promise<LcmIndexSessionMessagesResult>;
  indexNativeEntries: (opts?: LcmIndexNativeEntriesOptions) => Promise<LcmIndexNativeEntriesResult>;
  selfHeal: (opts?: LcmSelfHealOptions) => Promise<LcmSelfHealResult>;
  expand: (root: LcmEntryRef, override?: Partial<LcmExpandOptions>) => Promise<LcmExpandResult>;
  assembleView: (
    conversationId: string,
    override?: Partial<LcmAssembleOptions>,
  ) => Promise<LcmAssembleResult>;
  search: (
    query: string,
    opts?: {
      readonly limit?: number;
      readonly scopes?: readonly LcmRetrievalScope[];
      readonly rolePrefix?: string;
      readonly conversationIds?: readonly string[];
      readonly sourcePrefix?: string;
      readonly agentRoles?: readonly string[];
      readonly includeToolCalls?: boolean;
    },
  ) => Promise<LcmUnifiedSearchResult>;
  observeUsage: (estimatedTokens: number, actualTokens: number, scope?: string) => Promise<void>;
  revoke: (input: LcmRevokeInput) => Promise<{
    alreadyRevoked: boolean;
    revocationId: number | undefined;
    purgedRetrievalItems: number;
  }>;
  revocations: () => Promise<LcmRevocationRow[]>;
  maintenance: {
    rebuild: () => Promise<LcmRebuildResult>;
    resyncGaps: () => Promise<LcmSyncResult>;
    purgeRevokedRetrieval: () => Promise<number>;
  };
  close: () => Promise<void>;
}

const EMPTY_FTS_REPAIR: LcmFtsRepairResult = {
  missingRestored: 0,
  orphansRemoved: 0,
  repaired: false,
};

function isShowcaseSandboxDir(projectDir: string): boolean {
  if (isShowcaseSandboxTarget({ projectDir })) return true;
  const resolved = path.resolve(projectDir);
  return path.basename(resolved) === '00000';
}

function resolveProjectSessionsDir(projectDir: string): string | undefined {
  const root = path.resolve(projectDir);
  for (const dirName of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    const candidate = path.join(root, dirName, 'sessions');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveProjectPiDurablePath(projectDir: string): string | undefined {
  const root = path.resolve(projectDir);
  for (const dirName of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    const candidate = path.join(root, dirName, 'runtime', 'pi-durable.sqlite');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function isSafeSessionFilenameId(sessionId: string): boolean {
  if (!sessionId || sessionId.length > 256) return false;
  if (sessionId === '.' || sessionId === '..') return false;
  return !/[\\/\x00-\x1f\x7f]|\.\./.test(sessionId);
}

interface JsonlCursorState {
  readonly lineCount: number;
  readonly byteSize: number;
  readonly mtimeMs: number;
}

interface SessionMetaLite {
  readonly projectPath?: string;
  readonly sessionRole?: string;
  readonly agentName?: string;
}

function readSessionMetaLite(sessionsDir: string, sessionId: string): SessionMetaLite | undefined {
  const metaPath = path.join(sessionsDir, `${sessionId}.meta.json`);
  if (!existsSync(metaPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as SessionMetaLite;
    }
  } catch {
    // Corrupt .meta.json degrades gracefully.
  }
  return undefined;
}

function readJsonlCursor(
  tx: BetterSqliteTransactionContext,
  scope: string,
): JsonlCursorState | undefined {
  const row = tx.getSync<{ last_value: string }>(
    'SELECT last_value FROM closure_lcm_ingest_cursor WHERE scope = ?',
    scope,
  );
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.last_value) as Partial<JsonlCursorState>;
    if (
      typeof parsed.lineCount === 'number' &&
      typeof parsed.byteSize === 'number' &&
      typeof parsed.mtimeMs === 'number'
    ) {
      return {
        lineCount: parsed.lineCount,
        byteSize: parsed.byteSize,
        mtimeMs: parsed.mtimeMs,
      };
    }
  } catch {
    // Corrupt cursor resets to full rescan.
  }
  return undefined;
}

function indexNativeEntriesInTx(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  nowMs: number,
  opts?: LcmIndexNativeEntriesOptions,
): LcmIndexNativeEntriesResult {
  const hasEntriesTable = tx.getSync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='entries'",
  );
  if (!hasEntriesTable) return { scannedEntries: 0, indexedItems: 0 };

  const cursorRow = tx.getSync<{ last_value: string }>(
    "SELECT last_value FROM closure_lcm_ingest_cursor WHERE scope = 'native_entries'",
  );
  let lastEntryId = 0;
  if (cursorRow !== undefined) {
    const parsed = Number(cursorRow.last_value);
    if (Number.isFinite(parsed) && parsed > 0) lastEntryId = parsed;
  }

  const allowedConvs =
    opts?.conversationIds !== undefined ? new Set(opts.conversationIds) : undefined;
  const rows = tx.allSync<{ id: number; conversation_id: number; record: string }>(
    'SELECT id, conversation_id, record FROM entries WHERE id > ? ORDER BY id ASC LIMIT 2000',
    lastEntryId,
  );
  if (rows.length === 0) return { scannedEntries: 0, indexedItems: 0 };

  const items: LcmRetrievalItemInput[] = [];
  let maxId = lastEntryId;
  for (const row of rows) {
    maxId = Math.max(maxId, Number(row.id));
    const convId = String(row.conversation_id);
    if (allowedConvs !== undefined && !allowedConvs.has(convId)) continue;
    const entryKind = entryKindOf(row.record);
    if (entryKind === 'pi.compaction') continue;
    const projected = projectEntry(String(row.id), row.record);
    if (!projected) continue;

    const source = opts?.defaultSource ?? `session:${convId}`;
    const agentRole = opts?.defaultAgentRole ?? 'primary';
    for (const part of projected.parts) {
      const text = readPartText(row.record, part.messageIndex, part.partIndex);
      if (!text || !text.trim()) continue;
      if (part.kind === 'toolCall') {
        const toolName = part.toolName ?? 'unknown';
        items.push({
          projectPath,
          conversationId: convId,
          scope: 'conversation-archive',
          sourceKind: 'entry-part',
          entryId: String(row.id),
          messageIndex: part.messageIndex,
          partIndex: part.partIndex,
          role: `tool_call:${toolName}`,
          factStatus: 'unclassified',
          text: `[toolCall:${toolName}] ${text.slice(0, 512)}`,
          source,
          agentRole: part.role || agentRole,
          toolName,
          messageTimestampMs: nowMs,
        });
      } else if (part.kind === 'text' && (part.role === 'user' || part.role === 'assistant')) {
        items.push({
          projectPath,
          conversationId: convId,
          scope: 'conversation-archive',
          sourceKind: 'entry-part',
          entryId: String(row.id),
          messageIndex: part.messageIndex,
          partIndex: part.partIndex,
          role: part.role,
          factStatus: 'unclassified',
          text,
          source,
          agentRole,
          messageTimestampMs: nowMs,
        });
      }
    }
  }

  const indexedItems = items.length > 0 ? indexLcmRetrievalItems(tx, items, nowMs, 600) : 0;
  if (allowedConvs === undefined && maxId > lastEntryId) {
    tx.runSync(
      `INSERT OR REPLACE INTO closure_lcm_ingest_cursor (scope, last_value, updated_at_ms)
       VALUES ('native_entries', ?, ?)`,
      String(maxId),
      nowMs,
    );
  }
  return { scannedEntries: rows.length, indexedItems };
}

function runLcmSelfHealInTx(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  nowMs: number,
  opts?: LcmSelfHealOptions,
): LcmSelfHealResult {
  applyClosureLcmSchema(tx, nowMs);
  ensureLcmRetrievalV2Columns(tx);
  const ftsRepair = repairLcmRetrievalFts(tx, projectPath);

  const sessionsDir = opts?.sessionsDir ?? resolveProjectSessionsDir(projectPath);
  const targetProjectKey = foldPathForDenyOrKey(path.resolve(projectPath));
  let sessionsScanned = 0;
  let sessionsHealed = 0;
  let deletedSessionsPurged = 0;
  let messagesIndexed = 0;
  let toolCallsIndexed = 0;
  let continuationsIndexed = 0;

  if (sessionsDir && existsSync(sessionsDir)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(sessionsDir);
    } catch {
      entries = [];
    }

    // P1-1: Purge stale indexed rows & cursors for any deleted session tombstone (`.jsonl.deleted`)
    const deletedSessionIds = new Set<string>();
    for (const fileName of entries) {
      if (!fileName.endsWith('.jsonl.deleted')) continue;
      const sid = fileName.slice(0, -'.jsonl.deleted'.length);
      if (isSafeSessionFilenameId(sid)) deletedSessionIds.add(sid);
    }
    for (const sid of deletedSessionIds) {
      const existingRows = tx.allSync<{ item_id: string }>(
        'SELECT item_id FROM closure_lcm_retrieval_items WHERE project_path = ? AND conversation_id = ?',
        projectPath,
        sid,
      );
      if (existingRows.length > 0) {
        for (const r of existingRows) {
          tx.runSync('DELETE FROM closure_lcm_retrieval_fts WHERE item_id = ?', r.item_id);
        }
        tx.runSync(
          'DELETE FROM closure_lcm_retrieval_items WHERE project_path = ? AND conversation_id = ?',
          projectPath,
          sid,
        );
        deletedSessionsPurged += 1;
      }
      tx.runSync('DELETE FROM closure_lcm_ingest_cursor WHERE scope = ?', `jsonl_session:${sid}`);
      tx.runSync('DELETE FROM closure_lcm_ingest_cursor WHERE scope = ?', `jsonl_cont:${sid}`);
    }

    for (const fileName of entries) {
      if (!fileName.endsWith('.jsonl')) continue;
      const sessionId = fileName.slice(0, -'.jsonl'.length);
      if (!isSafeSessionFilenameId(sessionId)) continue;
      if (
        deletedSessionIds.has(sessionId) ||
        existsSync(path.join(sessionsDir, `${sessionId}.jsonl.deleted`))
      ) {
        continue;
      }

      const meta = readSessionMetaLite(sessionsDir, sessionId);
      if (meta?.projectPath && meta.projectPath.trim()) {
        if (foldPathForDenyOrKey(path.resolve(meta.projectPath)) !== targetProjectKey) {
          continue;
        }
      }

      sessionsScanned += 1;
      const jsonlPath = path.join(sessionsDir, fileName);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(jsonlPath);
      } catch {
        continue;
      }

      const cursorScope = `jsonl_session:${sessionId}`;
      const cursor = readJsonlCursor(tx, cursorScope);
      const needsHeal =
        cursor === undefined ||
        st.size !== cursor.byteSize ||
        Math.floor(st.mtimeMs) !== Math.floor(cursor.mtimeMs);

      if (needsHeal) {
        let rawText = '';
        try {
          rawText = readFileSync(jsonlPath, 'utf8');
        } catch {
          continue;
        }
        const rawLines = rawText.split(/\r?\n/).filter((line) => line.trim().length > 0);
        const startIndex =
          cursor !== undefined && st.size >= cursor.byteSize && rawLines.length >= cursor.lineCount
            ? cursor.lineCount
            : 0;

        // P1-1: Never advance lineCount cursor past a trailing corrupt/partially-flushed JSONL line
        let trailingMalformedStart = rawLines.length;
        const parsedByIdx = new Map<number, LcmRawMessageRecord>();
        for (let i = startIndex; i < rawLines.length; i += 1) {
          try {
            const parsed = JSON.parse(rawLines[i]!) as unknown;
            if (parsed !== null && typeof parsed === 'object') {
              parsedByIdx.set(i, parsed as LcmRawMessageRecord);
              trailingMalformedStart = rawLines.length;
            } else if (trailingMalformedStart === rawLines.length) {
              trailingMalformedStart = i;
            }
          } catch {
            if (trailingMalformedStart === rawLines.length) {
              trailingMalformedStart = i;
            }
          }
        }

        const committedLineCount = Math.max(startIndex, trailingMalformedStart);
        if (committedLineCount > startIndex) {
          const sparseMessages: LcmRawMessageRecord[] = new Array(committedLineCount);
          for (let i = startIndex; i < committedLineCount; i += 1) {
            const rec = parsedByIdx.get(i);
            if (rec) sparseMessages[i] = rec;
          }
          const agentRole = meta?.sessionRole?.trim() || meta?.agentName?.trim() || 'primary';
          const res = indexUncompressedSessionMessages(tx, {
            projectPath,
            conversationId: sessionId,
            messages: sparseMessages,
            defaultSource: `session:${sessionId}`,
            defaultAgentRole: agentRole,
            startIndex,
            nowMs,
            excerptMaxChars: opts?.excerptMaxChars,
          });
          messagesIndexed += res.indexedMessages;
          toolCallsIndexed += res.indexedToolCalls;
          if (res.indexedItems > 0) {
            sessionsHealed += 1;
          }
        }

        const hasTrailingMalformed = committedLineCount < rawLines.length;
        const nextCursor: JsonlCursorState = {
          lineCount: committedLineCount,
          // Keep byteSize < st.size when trailing line is malformed so completing the write retriggers healing
          byteSize: hasTrailingMalformed ? Math.max(0, st.size - 1) : st.size,
          mtimeMs: hasTrailingMalformed
            ? Math.max(0, Math.floor(st.mtimeMs) - 1)
            : Math.floor(st.mtimeMs),
        };
        tx.runSync(
          `INSERT OR REPLACE INTO closure_lcm_ingest_cursor (scope, last_value, updated_at_ms)
           VALUES (?, ?, ?)`,
          cursorScope,
          JSON.stringify(nextCursor),
          nowMs,
        );
      }

      // Incrementally index continuations.json compaction summaries
      const contPath = path.join(sessionsDir, `${sessionId}.continuations.json`);
      if (existsSync(contPath)) {
        try {
          const contStat = statSync(contPath);
          const contScope = `jsonl_cont:${sessionId}`;
          const contCursor = readJsonlCursor(tx, contScope);
          if (
            contCursor === undefined ||
            contStat.size !== contCursor.byteSize ||
            Math.floor(contStat.mtimeMs) !== Math.floor(contCursor.mtimeMs)
          ) {
            const parsedCont = JSON.parse(readFileSync(contPath, 'utf8')) as unknown;
            if (Array.isArray(parsedCont)) {
              const contItems: LcmRetrievalItemInput[] = [];
              for (let cIdx = 0; cIdx < parsedCont.length; cIdx += 1) {
                const rec = parsedCont[cIdx] as {
                  continuationId?: unknown;
                  createdAt?: unknown;
                  snapshot?: { compacted?: { summary?: unknown } };
                };
                const summary = rec?.snapshot?.compacted?.summary;
                if (typeof summary !== 'string' || !summary.trim()) continue;
                contItems.push({
                  projectPath,
                  conversationId: sessionId,
                  scope: 'conversation-archive',
                  sourceKind: 'summary',
                  entryId:
                    typeof rec.continuationId === 'string' && rec.continuationId.trim()
                      ? `cont:${rec.continuationId.trim()}`
                      : `cont:${cIdx}`,
                  role: 'summary',
                  factStatus: 'unclassified',
                  text: summary.trim(),
                  source: `session:${sessionId}`,
                  agentRole: 'summary',
                  messageTimestampMs:
                    typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)
                      ? rec.createdAt
                      : nowMs,
                });
              }
              if (contItems.length > 0) {
                continuationsIndexed += indexLcmRetrievalItems(
                  tx,
                  contItems,
                  nowMs,
                  opts?.excerptMaxChars ?? 600,
                );
              }
            }
            tx.runSync(
              `INSERT OR REPLACE INTO closure_lcm_ingest_cursor (scope, last_value, updated_at_ms)
               VALUES (?, ?, ?)`,
              contScope,
              JSON.stringify({
                lineCount: 0,
                byteSize: contStat.size,
                mtimeMs: Math.floor(contStat.mtimeMs),
              } satisfies JsonlCursorState),
              nowMs,
            );
          }
        } catch {
          // Corrupt continuations.json degrades safely.
        }
      }
    }
  }

  let nativeEntriesIndexed = 0;
  if (opts?.includeNativeEntries === true) {
    nativeEntriesIndexed = indexNativeEntriesInTx(tx, projectPath, nowMs).indexedItems;
  }

  return {
    ftsRepair,
    sessionsScanned,
    sessionsHealed,
    deletedSessionsPurged,
    messagesIndexed,
    toolCallsIndexed,
    continuationsIndexed,
    nativeEntriesIndexed,
  };
}

function createDirectSyncTxContext(db: Database.Database): BetterSqliteTransactionContext {
  return {
    exec: async (sql) => {
      db.exec(sql);
    },
    run: async (sql, ...params) => {
      db.prepare(sql).run(...params);
    },
    runCounted: async (sql, ...params) => {
      const info = db.prepare(sql).run(...params);
      return info.changes;
    },
    get: async <T extends object>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: async <T extends object>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    execSync: (sql) => {
      db.exec(sql);
    },
    runSync: (sql, ...params) => {
      const info = db.prepare(sql).run(...params);
      return { changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid) };
    },
    getSync: <T extends object>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    allSync: <T extends object>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
  };
}

/**
 * 项目级独立增量自愈入口（用于 `sessionRecallHandlers` 等只读检索前自动按游标补齐增量与修复 FTS5）。
 * 严格遵守 `00000` 示范书沙盒零建库零写盘红线；缺库时默认不懒建库（仅 `createIfMissing: true` 且非沙盒时才创建）。
 */
export function selfHealProjectLcmIndex(
  projectDir: string,
  opts?: LcmStandaloneSelfHealOptions,
): LcmSelfHealResult {
  if (isShowcaseSandboxDir(projectDir)) {
    return {
      skippedReason: 'showcase-sandbox-readonly',
      ftsRepair: EMPTY_FTS_REPAIR,
      sessionsScanned: 0,
      sessionsHealed: 0,
      messagesIndexed: 0,
      toolCallsIndexed: 0,
      continuationsIndexed: 0,
      nativeEntriesIndexed: 0,
    };
  }

  let dbPath = resolveProjectPiDurablePath(projectDir);
  if (!dbPath) {
    if (!opts?.createIfMissing) {
      return {
        skippedReason: 'db-not-found',
        ftsRepair: EMPTY_FTS_REPAIR,
        sessionsScanned: 0,
        sessionsHealed: 0,
        messagesIndexed: 0,
        toolCallsIndexed: 0,
        continuationsIndexed: 0,
        nativeEntriesIndexed: 0,
      };
    }
    const runtimeDir = path.join(path.resolve(projectDir), WORKSPACE_DIRECTORY_NAME, 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    dbPath = path.join(runtimeDir, 'pi-durable.sqlite');
  }

  let db: ReturnType<typeof openManagedSqliteDatabase> | undefined;
  try {
    db = openManagedSqliteDatabase(dbPath);
    const hasSchemaTable = Boolean(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='closure_lcm_schema'")
        .get(),
    );
    const hasItemsTable = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_lcm_retrieval_items'",
        )
        .get(),
    );
    // Respect foreign/minimal synthetic fixtures that pre-created a reduced closure_lcm_retrieval_items table without LCM schema management.
    if (hasItemsTable && !hasSchemaTable) {
      return {
        skippedReason: 'legacy-unmanaged-schema',
        ftsRepair: EMPTY_FTS_REPAIR,
        sessionsScanned: 0,
        sessionsHealed: 0,
        messagesIndexed: 0,
        toolCallsIndexed: 0,
        continuationsIndexed: 0,
        nativeEntriesIndexed: 0,
      };
    }

    const nowMs = opts?.nowMs ?? Date.now();
    const txCtx = createDirectSyncTxContext(db);
    return db.transaction(() => runLcmSelfHealInTx(txCtx, path.resolve(projectDir), nowMs, opts))();
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }
}

export function openClosureLcmLayer(options: ClosureLcmLayerOptions): ClosureLcmLayer {
  const now = options.now ?? Date.now;
  const budgets = options.budgets ?? {};
  const pinnedTokenBudget = budgets.pinnedTokenBudget ?? DEFAULT_PINNED_TOKEN_BUDGET;
  const maxViewTokens = budgets.maxViewTokens ?? pinnedTokenBudget;
  const observations: Observation[] = [];
  let closed = false;

  function assertOpen(): void {
    if (closed) throw new Error('closure lcm layer is closed');
  }

  function clampExpandLimits(requested?: Partial<LcmExpandLimits>): LcmExpandLimits {
    const hostTokens = Math.min(budgets.expandTokens ?? pinnedTokenBudget, pinnedTokenBudget);
    return {
      maxDepth: Math.min(
        requested?.maxDepth ?? DEFAULT_EXPAND_DEPTH,
        budgets.expandDepth ?? DEFAULT_EXPAND_DEPTH,
      ),
      maxItems: Math.min(
        requested?.maxItems ?? DEFAULT_EXPAND_ITEMS,
        budgets.expandItems ?? DEFAULT_EXPAND_ITEMS,
      ),
      maxTokens: Math.min(requested?.maxTokens ?? hostTokens, hostTokens),
      maxOutputBytes: Math.min(
        requested?.maxOutputBytes ?? DEFAULT_EXPAND_OUTPUT_BYTES,
        budgets.expandOutputBytes ?? DEFAULT_EXPAND_OUTPUT_BYTES,
      ),
      timeMs: Math.min(
        requested?.timeMs ?? DEFAULT_EXPAND_TIME_MS,
        budgets.expandTimeMs ?? DEFAULT_EXPAND_TIME_MS,
      ),
    };
  }

  function partTextReader(tx: BetterSqliteTransactionContext, conversationId: string) {
    return (entryId: string, messageIndex: number, partIndex: number): string | undefined => {
      const row = tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE conversation_id = ? AND id = ?',
        Number(conversationId),
        Number(entryId),
      );
      return row === undefined ? undefined : readPartText(row.record, messageIndex, partIndex);
    };
  }

  function taskIdResolver(row: PiCompactionRow): string | undefined {
    const hit = observations.find(
      (observation) =>
        observation.conversationId === row.conversation_id &&
        observation.firstKept === row.first_kept,
    );
    return hit?.taskId;
  }

  /** 检索项投影：已派生 summary 的正文（压制判定后）入 conversation-archive 域。 */
  function indexSummaryRetrievalItem(
    tx: BetterSqliteTransactionContext,
    row: PiCompactionRow,
    nowMs: number,
  ): number {
    const entryRow = tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE conversation_id = ? AND id = ?',
      Number(row.conversation_id),
      Number(row.summary_entry_id),
    );
    if (entryRow === undefined) return 0;
    let inner: string | undefined;
    try {
      const parsed = JSON.parse(entryRow.record) as { model?: unknown };
      const first = Array.isArray(parsed.model)
        ? (parsed.model[0] as { content?: unknown } | undefined)
        : undefined;
      const content = first?.content;
      const full =
        typeof content === 'string'
          ? content
          : Array.isArray(content) &&
              typeof (content[0] as { text?: unknown } | undefined)?.text === 'string'
            ? (content[0] as { text: string }).text
            : undefined;
      inner = full === undefined ? undefined : stripLcmSummaryEnvelope(full);
    } catch {
      inner = undefined;
    }
    if (inner === undefined || inner.length === 0) return 0;
    const items: LcmRetrievalItemInput[] = [
      {
        projectPath: options.projectPath,
        conversationId: row.conversation_id,
        scope: 'conversation-archive',
        sourceKind: 'summary',
        entryId: row.summary_entry_id,
        role: 'summary',
        factStatus: 'unclassified', // 摘要永不升级事实状态（AC-04 纪律）。
        text: inner,
        source: `session:${row.conversation_id}`,
        agentRole: 'summary',
        messageTimestampMs: row.committed_at_ms,
      },
    ];

    // LCM v3：同步将已压缩源条目中的 toolCall 名称与参数摘要入库至 FTS5，
    // 普通无 toolCall 对话轮不额外增项，100% 保持既有计数与检索基线。
    try {
      const sourceEntryIds = JSON.parse(row.source_entry_ids_json) as unknown;
      if (Array.isArray(sourceEntryIds)) {
        const strIds = sourceEntryIds.filter((id): id is string => typeof id === 'string');
        const { coverage } = projectEntries(tx, row.conversation_id, strIds);
        const reader = partTextReader(tx, row.conversation_id);
        for (const entryCov of coverage) {
          for (const part of entryCov.parts) {
            if (part.kind !== 'toolCall') continue;
            const partText = reader(entryCov.entryId, part.messageIndex, part.partIndex) ?? '';
            const toolName = part.toolName ?? 'unknown';
            items.push({
              projectPath: options.projectPath,
              conversationId: row.conversation_id,
              scope: 'conversation-archive',
              sourceKind: 'entry-part',
              entryId: entryCov.entryId,
              messageIndex: part.messageIndex,
              partIndex: part.partIndex,
              role: `tool_call:${toolName}`,
              factStatus: 'unclassified',
              text: `[toolCall:${toolName}] ${partText.slice(0, 512)}`,
              source: `session:${row.conversation_id}`,
              agentRole: part.role || 'assistant',
              toolName,
              messageTimestampMs: row.committed_at_ms,
            });
          }
        }
      }
    } catch {
      // Malformed source_entry_ids_json skips optional toolCall indexing safely.
    }

    return indexLcmRetrievalItems(tx, items, nowMs);
  }

  return {
    async bootstrap(): Promise<void> {
      assertOpen();
      await options.adapter.transactionSyncQueued((tx) => {
        applyClosureLcmSchema(tx, now());
      });
    },

    observeCompact(input: LcmObserveCompactInput): void {
      assertOpen();
      observations.push({
        conversationId: input.conversationId,
        taskId: input.taskId,
        firstKept: input.firstKept,
        atMs: input.now,
      });
      // 有界环形（观测只作富化；老观测可弃——task_id 非强锚）。
      while (observations.length > 64) observations.shift();
    },

    recordPlacements(tx: BetterSqliteTransactionContext, nowMs: number): LcmPlacementRecording {
      assertOpen();
      // 本 commit 批 = 当前 commit seq 的 pi.compaction entries + 其同事务写入的
      // closure_pi_compaction 行（correlate 已在调用前完成——MR3 接线序）。
      const seq = currentCommitSeq(tx);
      const placed: {
        summaryEntryId: string;
        depth: number | undefined;
        sourceCount: number | undefined;
      }[] = [];
      if (seq === undefined) return { placedSummaries: placed };
      for (const entryRow of entriesAtCommitSeq(tx, seq)) {
        if (entryKindOf(entryRow.record) !== 'pi.compaction') continue;
        const provenance = tx.getSync<PiCompactionRow>(
          `SELECT summary_entry_id, conversation_id, first_kept, reason, source_entry_ids_json,
                  source_head, summary_sha256, attempt_id, committed_at_ms
           FROM closure_pi_compaction WHERE summary_entry_id = ?`,
          String(entryRow.id),
        );
        if (provenance === undefined) continue; // 无 provenance 的 compaction entry 不是 correlate 产物——不派生（诚实跳过）。
        const written = writeSummaryNodeFromCommitted(tx, provenance, nowMs, {
          onGap: 'throw',
          blobByteThreshold: budgets.blobByteThreshold ?? DEFAULT_BLOB_BYTE_THRESHOLD,
          partTextOf: partTextReader(tx, provenance.conversation_id),
          taskIdOf: taskIdResolver,
        });
        if (written !== undefined) {
          indexSummaryRetrievalItem(tx, provenance, nowMs);
          placed.push({
            summaryEntryId: written.summaryEntryId,
            depth: written.depth,
            sourceCount: written.sourceCount,
          });
        }
      }
      return { placedSummaries: placed };
    },

    commitPlacements(): void {
      // 同事务行已随宿主 COMMIT 生效——生命周期标记（接线完整性断言点）。
    },

    rollback(): void {
      // 同事务行已随宿主 ROLLBACK 消失——无需补偿（LCM 无第二存储）。
    },

    async sync(): Promise<LcmSyncResult> {
      assertOpen();
      const batch = Math.max(1, budgets.syncBatch ?? DEFAULT_SYNC_BATCH);
      let scanned = 0;
      let nodesWritten = 0;
      let gaps = 0;
      let retrievalIndexed = 0;
      await options.adapter.transactionSyncQueued((tx) => {
        applyClosureLcmSchema(tx, now()); // 幂等（standalone 首跑建表）。
        // cursor：(committed_at_ms, summary_entry_id) 字典序——REPLACE 不破坏。
        const cursorRow = tx.getSync<{ last_value: string }>(
          "SELECT last_value FROM closure_lcm_ingest_cursor WHERE scope = 'closure_pi_compaction'",
        );
        let cursorMs = 0;
        let cursorId = '';
        if (cursorRow !== undefined) {
          try {
            const parsed = JSON.parse(cursorRow.last_value) as [number, string];
            cursorMs = Number(parsed[0]);
            cursorId = String(parsed[1]);
          } catch {
            cursorMs = 0;
            cursorId = '';
          }
        }
        for (;;) {
          const rows = tx.allSync<PiCompactionRow>(
            `SELECT summary_entry_id, conversation_id, first_kept, reason, source_entry_ids_json,
                    source_head, summary_sha256, attempt_id, committed_at_ms
             FROM closure_pi_compaction
             WHERE committed_at_ms > ? OR (committed_at_ms = ? AND summary_entry_id > ?)
             ORDER BY committed_at_ms ASC, summary_entry_id ASC
             LIMIT ${batch}`,
            cursorMs,
            cursorMs,
            cursorId,
          );
          if (rows.length === 0) break;
          for (const row of rows) {
            scanned += 1;
            const before = tx.getSync<{ summary_entry_id: string; gap_reason: string | null }>(
              'SELECT summary_entry_id, gap_reason FROM closure_lcm_summary_nodes WHERE summary_entry_id = ?',
              row.summary_entry_id,
            );
            const written = writeSummaryNodeFromCommitted(tx, row, now(), {
              onGap: 'record',
              blobByteThreshold: budgets.blobByteThreshold ?? DEFAULT_BLOB_BYTE_THRESHOLD,
              partTextOf: partTextReader(tx, row.conversation_id),
              taskIdOf: taskIdResolver,
            });
            if (written !== undefined) {
              nodesWritten += 1;
              retrievalIndexed += indexSummaryRetrievalItem(tx, row, now());
            } else if (before === undefined || before.gap_reason !== null) {
              gaps += 1;
            }
            cursorMs = row.committed_at_ms;
            cursorId = row.summary_entry_id;
          }
          tx.runSync(
            `INSERT OR REPLACE INTO closure_lcm_ingest_cursor (scope, last_value, updated_at_ms)
             VALUES ('closure_pi_compaction', ?, ?)`,
            JSON.stringify([cursorMs, cursorId]),
            now(),
          );
          if (rows.length < batch) break;
        }
      });
      return { scanned, nodesWritten, gaps, retrievalItemsIndexed: retrievalIndexed };
    },

    async indexSessionMessages(
      input: Omit<LcmIndexSessionMessagesInput, 'projectPath' | 'nowMs'> & {
        readonly nowMs?: number;
      },
    ): Promise<LcmIndexSessionMessagesResult> {
      assertOpen();
      if (isShowcaseSandboxDir(options.projectPath)) {
        return {
          indexedItems: 0,
          indexedMessages: 0,
          indexedToolCalls: 0,
          lastMessageIndex: (input.startIndex ?? 0) - 1,
        };
      }
      const ts = input.nowMs ?? now();
      return options.adapter.transactionSyncQueued((tx) => {
        applyClosureLcmSchema(tx, ts);
        return indexUncompressedSessionMessages(tx, {
          ...input,
          projectPath: options.projectPath,
          nowMs: ts,
        });
      });
    },

    async indexNativeEntries(
      opts?: LcmIndexNativeEntriesOptions,
    ): Promise<LcmIndexNativeEntriesResult> {
      assertOpen();
      if (isShowcaseSandboxDir(options.projectPath)) {
        return { scannedEntries: 0, indexedItems: 0 };
      }
      const ts = opts?.nowMs ?? now();
      return options.adapter.transactionSyncQueued((tx) => {
        applyClosureLcmSchema(tx, ts);
        return indexNativeEntriesInTx(tx, options.projectPath, ts, opts);
      });
    },

    async selfHeal(opts?: LcmSelfHealOptions): Promise<LcmSelfHealResult> {
      assertOpen();
      if (isShowcaseSandboxDir(options.projectPath)) {
        return {
          skippedReason: 'showcase-sandbox-readonly',
          ftsRepair: EMPTY_FTS_REPAIR,
          sessionsScanned: 0,
          sessionsHealed: 0,
          messagesIndexed: 0,
          toolCallsIndexed: 0,
          continuationsIndexed: 0,
          nativeEntriesIndexed: 0,
        };
      }
      const ts = opts?.nowMs ?? now();
      return options.adapter.transactionSyncQueued((tx) =>
        runLcmSelfHealInTx(tx, options.projectPath, ts, opts),
      );
    },

    async expand(
      root: LcmEntryRef,
      override?: Partial<LcmExpandOptions>,
    ): Promise<LcmExpandResult> {
      assertOpen();
      // 读路径也走 queued 短事务（与宿主同 FIFO 连接队列——不旁路）。
      return options.adapter.transactionSyncQueued((tx) =>
        expandLcmSummary(tx, root, {
          projectPath: override?.projectPath ?? options.projectPath,
          limits: clampExpandLimits(override?.limits),
          signal: override?.signal,
          excerptMaxChars:
            override?.excerptMaxChars ?? budgets.excerptMaxChars ?? DEFAULT_EXCERPT_CHARS,
        }),
      );
    },

    async assembleView(
      conversationId: string,
      override?: Partial<LcmAssembleOptions>,
    ): Promise<LcmAssembleResult> {
      assertOpen();
      return options.adapter.transactionSyncQueued((tx) =>
        assembleLcmView(tx, conversationId, {
          projectPath: override?.projectPath ?? options.projectPath,
          limits: {
            maxTokens: Math.min(override?.limits?.maxTokens ?? maxViewTokens, maxViewTokens),
          },
          ...(override?.pinnedPrefix !== undefined ? { pinnedPrefix: override.pinnedPrefix } : {}),
          ...(override?.reservedPrefixTokens !== undefined
            ? { reservedPrefixTokens: override.reservedPrefixTokens }
            : {}),
          ...(override?.cutoffEntryId !== undefined
            ? { cutoffEntryId: override.cutoffEntryId }
            : {}),
          ...(override?.protectedToolNames !== undefined
            ? { protectedToolNames: override.protectedToolNames }
            : {}),
          ...(override?.overflowStrategy !== undefined
            ? { overflowStrategy: override.overflowStrategy }
            : {}),
        }),
      );
    },

    async search(
      query: string,
      opts?: {
        readonly limit?: number;
        readonly scopes?: readonly LcmRetrievalScope[];
        readonly rolePrefix?: string;
        readonly conversationIds?: readonly string[];
        readonly sourcePrefix?: string;
        readonly agentRoles?: readonly string[];
        readonly includeToolCalls?: boolean;
      },
    ): Promise<LcmUnifiedSearchResult> {
      assertOpen();
      const limit = opts?.limit ?? 10;
      const scopes = opts?.scopes ?? ['conversation-archive', 'research-evidence'];
      const searchOptions: LcmSearchOptions = {
        projectPath: options.projectPath,
        query,
        scopes,
        limit,
        ...(opts?.rolePrefix !== undefined ? { rolePrefix: opts.rolePrefix } : {}),
        ...(opts?.conversationIds !== undefined ? { conversationIds: opts.conversationIds } : {}),
        ...(opts?.sourcePrefix !== undefined ? { sourcePrefix: opts.sourcePrefix } : {}),
        ...(opts?.agentRoles !== undefined ? { agentRoles: opts.agentRoles } : {}),
        ...(opts?.includeToolCalls !== undefined
          ? { includeToolCalls: opts.includeToolCalls }
          : {}),
      };

      const archive = await options.adapter.transactionSyncQueued((tx) =>
        searchLcmArchive(tx, searchOptions),
      );
      const ranksByItemId = new Map<string, number[]>();
      const metaById = new Map<
        string,
        {
          scope: LcmRetrievalScope | 'project-kb-delegated';
          conversationId: string;
          entryId: string | null;
          factStatus: string;
          textExcerpt: string;
          role: string | null;
          sourceKind: string | null;
          source: string | null;
          agentRole: string | null;
          toolName: string | null;
          messageTimestampMs: number | null;
        }
      >();
      archive.results.forEach((result, index) => {
        ranksByItemId.set(result.itemId, [index + 1]);
        metaById.set(result.itemId, {
          scope: result.scope,
          conversationId: result.conversationId,
          entryId: result.entryId,
          factStatus: result.factStatus,
          textExcerpt: result.textExcerpt,
          role: result.role,
          sourceKind: result.sourceKind,
          source: result.source,
          agentRole: result.agentRole,
          toolName: result.toolName,
          messageTimestampMs: result.messageTimestampMs,
        });
      });

      let projectKbHits = 0;
      const restrictToBlackboard =
        opts?.rolePrefix !== undefined ||
        opts?.conversationIds !== undefined ||
        opts?.sourcePrefix !== undefined ||
        opts?.agentRoles !== undefined;
      if (options.projectKbSearch !== undefined && !restrictToBlackboard) {
        const kb = await options.projectKbSearch(query, { limit });
        projectKbHits = kb.length;
        kb.forEach((item, index) => {
          const itemId = `kb:${item.id}`;
          const ranks = ranksByItemId.get(itemId) ?? [];
          ranks.push(index + 1);
          ranksByItemId.set(itemId, ranks);
          metaById.set(itemId, {
            scope: 'project-kb-delegated',
            conversationId: '',
            entryId: null,
            factStatus: 'unclassified',
            textExcerpt: item.excerpt,
            role: null,
            sourceKind: null,
            source: null,
            agentRole: null,
            toolName: null,
            messageTimestampMs: null,
          });
        });
      }

      const fused = fuseLcmRrf(ranksByItemId);
      let ordered = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
      let reranked = false;
      if (options.rerank !== undefined && ordered.length > 1) {
        try {
          const rankedIds = await options.rerank(
            query,
            ordered.map(([itemId]) => ({ itemId, text: metaById.get(itemId)?.textExcerpt ?? '' })),
          );
          if (rankedIds.length > 0) {
            const scoreById = new Map(ordered);
            const rerankedOrdered = rankedIds
              .filter((itemId) => scoreById.has(itemId))
              .map((itemId) => [itemId, scoreById.get(itemId)!] as [string, number]);
            const seen = new Set(rerankedOrdered.map(([itemId]) => itemId));
            for (const entry of ordered) {
              if (!seen.has(entry[0])) rerankedOrdered.push(entry);
            }
            ordered = rerankedOrdered.slice(0, limit);
            reranked = true;
          }
        } catch {
          // 重排端口失败 → 融合序兜底（降级不炸检索）。
        }
      }

      return {
        results: ordered.map(([itemId, score]) => {
          const meta = metaById.get(itemId)!;
          return {
            itemId,
            scope: meta.scope,
            conversationId: meta.conversationId === '' ? null : meta.conversationId,
            entryId: meta.entryId,
            factStatus: meta.factStatus,
            textExcerpt: meta.textExcerpt,
            score,
            role: meta.role,
            sourceKind: meta.sourceKind,
            source: meta.source,
            agentRole: meta.agentRole,
            toolName: meta.toolName,
            messageTimestampMs: meta.messageTimestampMs,
          };
        }),
        archiveHits: archive.lexicalHits,
        projectKbHits,
        reranked,
      };
    },

    async observeUsage(
      estimatedTokens: number,
      actualTokens: number,
      scope = 'conversation',
    ): Promise<void> {
      assertOpen();
      await options.adapter.transactionSyncQueued((tx) => {
        updateLcmTokenCalibration(tx, scope, estimatedTokens, actualTokens, now());
      });
    },

    async revoke(input: LcmRevokeInput): Promise<{
      alreadyRevoked: boolean;
      revocationId: number | undefined;
      purgedRetrievalItems: number;
    }> {
      assertOpen();
      return options.adapter.transactionSyncQueued((tx) => {
        const result = revokeLcm(tx, input, now());
        const purged = purgeRevokedRetrievalItems(tx, options.projectPath);
        return { ...result, purgedRetrievalItems: purged };
      });
    },

    async revocations(): Promise<LcmRevocationRow[]> {
      assertOpen();
      return options.adapter.transactionSyncQueued((tx) => listLcmRevocations(tx));
    },

    maintenance: {
      async rebuild(): Promise<LcmRebuildResult> {
        assertOpen();
        const syncResult = await options.adapter.transactionSyncQueued((tx) => {
          clearDerivedNodes(tx);
          tx.runSync("DELETE FROM closure_lcm_ingest_cursor WHERE scope = 'closure_pi_compaction'");
          applyClosureLcmSchema(tx, now());
          const rows = tx.allSync<PiCompactionRow>(
            `SELECT summary_entry_id, conversation_id, first_kept, reason, source_entry_ids_json,
                    source_head, summary_sha256, attempt_id, committed_at_ms
             FROM closure_pi_compaction ORDER BY committed_at_ms ASC, summary_entry_id ASC`,
          );
          let nodes = 0;
          let retrieval = 0;
          for (const row of rows) {
            const written = writeSummaryNodeFromCommitted(tx, row, now(), {
              onGap: 'record',
              blobByteThreshold: budgets.blobByteThreshold ?? DEFAULT_BLOB_BYTE_THRESHOLD,
              partTextOf: partTextReader(tx, row.conversation_id),
              taskIdOf: taskIdResolver,
            });
            if (written !== undefined) {
              nodes += 1;
              retrieval += indexSummaryRetrievalItem(tx, row, now());
            }
          }
          const last = rows[rows.length - 1];
          if (last !== undefined) {
            tx.runSync(
              `INSERT OR REPLACE INTO closure_lcm_ingest_cursor (scope, last_value, updated_at_ms)
               VALUES ('closure_pi_compaction', ?, ?)`,
              JSON.stringify([last.committed_at_ms, last.summary_entry_id]),
              now(),
            );
          }
          return {
            scanned: rows.length,
            nodesWritten: nodes,
            gaps: rows.length - nodes,
            retrievalItemsIndexed: retrieval,
          };
        });
        const purged = await options.adapter.transactionSyncQueued((tx) =>
          purgeRevokedRetrievalItems(tx, options.projectPath),
        );
        return { nodesCleared: true, sync: syncResult, purgedRetrievalItems: purged };
      },

      async resyncGaps(): Promise<LcmSyncResult> {
        assertOpen();
        return options.adapter.transactionSyncQueued((tx) => {
          const gapRows = tx.allSync<{ summary_entry_id: string }>(
            'SELECT summary_entry_id FROM closure_lcm_summary_nodes WHERE gap_reason IS NOT NULL',
          );
          let nodes = 0;
          let retrieval = 0;
          for (const gap of gapRows) {
            const provenance = tx.getSync<PiCompactionRow>(
              `SELECT summary_entry_id, conversation_id, first_kept, reason, source_entry_ids_json,
                      source_head, summary_sha256, attempt_id, committed_at_ms
               FROM closure_pi_compaction WHERE summary_entry_id = ?`,
              gap.summary_entry_id,
            );
            if (provenance === undefined) continue;
            const written = writeSummaryNodeFromCommitted(tx, provenance, now(), {
              onGap: 'record',
              blobByteThreshold: budgets.blobByteThreshold ?? DEFAULT_BLOB_BYTE_THRESHOLD,
              partTextOf: partTextReader(tx, provenance.conversation_id),
              taskIdOf: taskIdResolver,
            });
            if (written !== undefined) {
              nodes += 1;
              retrieval += indexSummaryRetrievalItem(tx, provenance, now());
            }
          }
          return {
            scanned: gapRows.length,
            nodesWritten: nodes,
            gaps: gapRows.length - nodes,
            retrievalItemsIndexed: retrieval,
          };
        });
      },

      async purgeRevokedRetrieval(): Promise<number> {
        assertOpen();
        return options.adapter.transactionSyncQueued((tx) =>
          purgeRevokedRetrievalItems(tx, options.projectPath),
        );
      },
    },

    async close(): Promise<void> {
      closed = true; // 无自有资源（语句/连接由宿主 adapter 持有）。
    },
  };
}

/** recordPlacements 的 fail-closed 错误类再导出（接线侧 catch/instanceof 用）。 */
export { LcmIndexGapError };

/** 身份/投影工具再导出（测试与下游审计面单点取用）。 */
export { sha256Hex as lcmSha256Hex };
