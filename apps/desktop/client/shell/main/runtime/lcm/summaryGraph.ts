import { createHash } from 'node:crypto';
import type { BetterSqliteTransactionContext } from '../piDurable/sqliteAdapter';
import {
  projectEntries,
  registerBlobRefs,
  type LcmEntryCoverage,
  type LcmPartProjection,
} from './partCoverage';

// ── MR-4 LCM：摘要 DAG（closure_lcm_summary_nodes / _edges 的派生与查询）──
//
// DAG 的唯一事实源：committed `closure_pi_compaction` 行（MR3 D-PORT-04 同事务
// placement/provenance）+ 不可变 source entries。本模块把 entry-id 级 provenance
// 富化为 part 级投影 + 显式边表：
//
// - 边 = child summary → parent source entry（保 ordinal = source 顺序；**身份
//   去重**靠 PK，同 child 重复 source 只一条边——body 相等绝不合并不同 entry）。
// - depth 派生：源全是普通 entry → 0（leaf）；源含先前 summary entry（其自身
//   placement 已入 DAG）→ max(parent depth) + 1（condensed）。「凝聚跟随源摘要，
//   不跟随更新的派生后代」（上游 summary_parents 语义，L04）。
// - 一切行可重建（AC-06 `rebuild`：drop + 全量重派生；索引故障不抹事实）。

/** 上游 envelope 镜像（与 MR3 compaction.ts 同常量；上游升级漂移 → 两处同检）。 */
const SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const SUMMARY_SUFFIX = '\n</summary>';

/** M4 摘要算法标识（provenance 的 algorithm_id；区别于未来宿主策略变更）。 */
export const LCM_SUMMARY_ALGORITHM_ID = 'closure-lcm/native-stock-compaction@1';

export interface PiCompactionRow {
  readonly summary_entry_id: string;
  readonly conversation_id: string;
  readonly first_kept: string;
  readonly reason: string;
  readonly source_entry_ids_json: string;
  readonly source_head: string | null;
  readonly summary_sha256: string;
  readonly attempt_id: string | null;
  readonly committed_at_ms: number;
}

export interface LcmSummaryNodeRow {
  readonly summary_entry_id: string;
  readonly conversation_id: string;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly first_kept: string;
  readonly reason: string;
  readonly depth: number;
  readonly source_entry_ids_json: string;
  readonly part_coverage_json: string;
  readonly source_head: string | null;
  readonly summary_sha256: string;
  readonly inner_sha256: string | null;
  readonly algorithm_id: string;
  readonly committed_at_ms: number;
  readonly indexed_at_ms: number;
  readonly gap_reason: string | null;
}

interface EntryRecordLike {
  readonly kind?: unknown;
  readonly model?: unknown;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** entry record 的 kind（不可解析/缺 kind → undefined）。 */
export function entryKindOf(recordJson: string): string | undefined {
  const parsed = safeParse(recordJson) as EntryRecordLike | undefined;
  if (parsed === undefined || parsed === null || typeof parsed !== 'object') return undefined;
  return typeof parsed.kind === 'string' ? parsed.kind : undefined;
}

/** CompactionEntry.model[0] user text（与 MR3 readSummaryText 同形态）。 */
function readUserTextOf(recordJson: string): string | undefined {
  const parsed = safeParse(recordJson) as EntryRecordLike | undefined;
  if (parsed === undefined || !Array.isArray(parsed.model)) return undefined;
  const first = parsed.model[0] as { content?: unknown } | undefined;
  if (first === undefined) return undefined;
  const content = first.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const part = content[0] as { text?: unknown } | undefined;
    return typeof part?.text === 'string' ? part.text : undefined;
  }
  return undefined;
}

/** 位置剥 envelope（PREFIX/SUFFIX 互不为前后缀 → 剥离唯一；不符 → undefined）。 */
export function stripLcmSummaryEnvelope(full: string): string | undefined {
  if (full.length < SUMMARY_PREFIX.length + SUMMARY_SUFFIX.length) return undefined;
  if (!full.startsWith(SUMMARY_PREFIX) || !full.endsWith(SUMMARY_SUFFIX)) return undefined;
  return full.slice(SUMMARY_PREFIX.length, full.length - SUMMARY_SUFFIX.length);
}

export interface WriteNodeResult {
  readonly summaryEntryId: string;
  readonly depth: number;
  readonly sourceCount: number;
  readonly blobIds: readonly string[];
}

export interface WriteNodeOptions {
  /** blob 登记字节阈值（宿主预算；缺省 16KiB）。 */
  readonly blobByteThreshold?: number;
  /** 派生失败处置：fail-closed 抛错（同事务集成路径）或显式 gap 行（sync 路径）。 */
  readonly onGap: 'throw' | 'record';
  /** part 正文提取器（blob 登记需原文 digest——与投影 digest 同源）。 */
  readonly partTextOf: (
    entryId: string,
    messageIndex: number,
    partIndex: number,
  ) => string | undefined;
  /** 可选 task id 富化（observeCompact 侧供给；缺省 NULL——attempt_id 是强锚）。 */
  readonly taskIdOf?: (row: PiCompactionRow) => string | undefined;
}

interface PartCoverageJson {
  readonly entryId: string;
  readonly kind: string;
  readonly isSummarySource: boolean;
  readonly parts: readonly {
    readonly messageIndex: number;
    readonly role: string;
    readonly kind: string;
    readonly digest: string;
    readonly byteLength: number;
    readonly toolCallId?: string;
    readonly callId?: string;
    readonly hasSignature: boolean;
  }[];
}

function toCoverageJson(
  coverage: readonly LcmEntryCoverage[],
  summarySourceIds: ReadonlySet<string>,
): string {
  const shape: PartCoverageJson[] = coverage.map((entry) => ({
    entryId: entry.entryId,
    kind: entry.kind,
    isSummarySource: summarySourceIds.has(entry.entryId),
    parts: entry.parts.map((part: LcmPartProjection) => ({
      messageIndex: part.messageIndex,
      role: part.role,
      kind: part.kind,
      digest: part.digest,
      byteLength: part.byteLength,
      ...(part.toolCallId !== undefined ? { toolCallId: part.toolCallId } : {}),
      ...(part.callId !== undefined ? { callId: part.callId } : {}),
      hasSignature: part.hasSignature,
    })),
  }));
  return JSON.stringify(shape);
}

/**
 * 从 committed provenance 行 + 不可变 entries 派生一个 LCM 摘要节点（节点 +
 * 边 + blob 引用，同事务写入）。幂等：已存在且无 gap → 跳过（重扫安全）。
 *
 * 失败处置（`onGap`）：
 * - `throw`（集成同事务路径）：源缺失/malformed → `LcmIndexGapError` 整批回滚
 *   （与 D-PORT-04 纪律一致：派生行绝不半提交；correlate 已验存在，此处失败
 *   是基础设施异常）。
 * - `record`（standalone sync 路径）：写 gap_reason 行显式留痕，等 resync——
 *   索引可重建，事实不丢。
 */
export function writeSummaryNodeFromCommitted(
  tx: BetterSqliteTransactionContext,
  row: PiCompactionRow,
  nowMs: number,
  options: WriteNodeOptions,
): WriteNodeResult | undefined {
  const existing = tx.getSync<{ gap_reason: string | null }>(
    'SELECT gap_reason FROM closure_lcm_summary_nodes WHERE summary_entry_id = ?',
    row.summary_entry_id,
  );
  if (existing !== undefined && existing.gap_reason === null) return undefined; // 幂等重扫。

  const resolvedTaskId = options.taskIdOf?.(row);
  const sourceIds = JSON.parse(row.source_entry_ids_json) as string[];
  const projected = projectEntries(tx, row.conversation_id, sourceIds);
  if (projected.missing.length > 0 || projected.malformed.length > 0) {
    const gapReason = `missing:[${projected.missing.join(',')}]; malformed:[${projected.malformed.join(',')}]`;
    if (options.onGap === 'throw') {
      throw new LcmIndexGapError(row.conversation_id, row.summary_entry_id, gapReason);
    }
    writeNodeRow(tx, row, nowMs, 0, '[]', resolvedTaskId ?? null, gapReason);
    return undefined;
  }

  // 摘要正文/envelope：placement entry 自身的 record（不可变）。
  const entryRow = tx.getSync<{ record: string }>(
    'SELECT record FROM entries WHERE conversation_id = ? AND id = ?',
    Number(row.conversation_id),
    Number(row.summary_entry_id),
  );
  const placedText = entryRow === undefined ? undefined : readUserTextOf(entryRow.record);
  const inner = placedText === undefined ? undefined : stripLcmSummaryEnvelope(placedText);

  // depth：源中先前 summary（其 placement 已在表内）→ condensed 层。
  const summarySourceIds = new Set<string>();
  let depth = 0;
  for (const entry of projected.coverage) {
    if (entry.kind !== 'pi.compaction') continue;
    const parent = tx.getSync<{ depth: number; gap_reason: string | null }>(
      'SELECT depth, gap_reason FROM closure_lcm_summary_nodes WHERE summary_entry_id = ?',
      entry.entryId,
    );
    // 源摘要尚未派生（乱序 rescan）→ gap 行先登记，本轮不派生 child。
    if (parent === undefined || parent.gap_reason !== null) {
      const gapReason = `parent-summary-unindexed:${entry.entryId}`;
      if (options.onGap === 'throw') {
        throw new LcmIndexGapError(row.conversation_id, row.summary_entry_id, gapReason);
      }
      writeNodeRow(tx, row, nowMs, 0, '[]', resolvedTaskId ?? null, gapReason);
      return undefined;
    }
    summarySourceIds.add(entry.entryId);
    depth = Math.max(depth, parent.depth + 1);
  }

  const blobIds = registerBlobRefs(
    tx,
    row.conversation_id,
    projected.coverage,
    options.blobByteThreshold ?? 16_384,
    options.partTextOf,
    nowMs,
  );

  writeNodeRow(
    tx,
    row,
    nowMs,
    depth,
    toCoverageJson(projected.coverage, summarySourceIds),
    resolvedTaskId ?? null,
    null,
    inner === undefined ? null : sha256Hex(inner),
  );

  // 边：child → parent source（保 ordinal；identity PK 去重）。
  for (let ordinal = 0; ordinal < sourceIds.length; ordinal += 1) {
    const parentEntryId = sourceIds[ordinal]!;
    tx.runSync(
      `INSERT OR IGNORE INTO closure_lcm_summary_edges (child_entry_id, parent_entry_id, ordinal, parent_kind)
       VALUES (?, ?, ?, ?)`,
      row.summary_entry_id,
      parentEntryId,
      ordinal,
      summarySourceIds.has(parentEntryId) ? 'summary' : 'entry',
    );
  }

  return { summaryEntryId: row.summary_entry_id, depth, sourceCount: sourceIds.length, blobIds };
}

function writeNodeRow(
  tx: BetterSqliteTransactionContext,
  row: PiCompactionRow,
  nowMs: number,
  depth: number,
  partCoverageJson: string,
  taskId: string | null,
  gapReason: string | null,
  innerSha256: string | null = null,
): void {
  tx.runSync(
    `INSERT OR REPLACE INTO closure_lcm_summary_nodes
     (summary_entry_id, conversation_id, task_id, attempt_id, first_kept, reason, depth,
      source_entry_ids_json, part_coverage_json, source_head, summary_sha256, inner_sha256,
      algorithm_id, committed_at_ms, indexed_at_ms, gap_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.summary_entry_id,
    row.conversation_id,
    taskId,
    row.attempt_id,
    row.first_kept,
    row.reason,
    depth,
    row.source_entry_ids_json,
    partCoverageJson,
    row.source_head,
    row.summary_sha256,
    innerSha256,
    LCM_SUMMARY_ALGORITHM_ID,
    row.committed_at_ms,
    nowMs,
    gapReason,
  );
}

/** 索引派生失败（fail-closed 路径的 typed 错误；整批零写纪律）。 */
export class LcmIndexGapError extends Error {
  constructor(
    readonly conversationId: string,
    readonly summaryEntryId: string,
    readonly gapReason: string,
  ) {
    super(
      `lcm index gap (${gapReason}): conversation ${conversationId} summary entry ${summaryEntryId}`,
    );
    this.name = 'LcmIndexGapError';
  }
}

export interface LcmEdgeRow {
  readonly child_entry_id: string;
  readonly parent_entry_id: string;
  readonly ordinal: number;
  readonly parent_kind: 'entry' | 'summary';
}

export function edgesOfChild(
  tx: BetterSqliteTransactionContext,
  childEntryId: string,
): LcmEdgeRow[] {
  return tx.allSync<LcmEdgeRow>(
    'SELECT child_entry_id, parent_entry_id, ordinal, parent_kind FROM closure_lcm_summary_edges WHERE child_entry_id = ? ORDER BY ordinal',
    childEntryId,
  );
}

export function nodeOf(
  tx: BetterSqliteTransactionContext,
  summaryEntryId: string,
): LcmSummaryNodeRow | undefined {
  return tx.getSync<LcmSummaryNodeRow>(
    'SELECT * FROM closure_lcm_summary_nodes WHERE summary_entry_id = ?',
    summaryEntryId,
  );
}

/**
 * 祖先闭包（visited-set 终止共享祖先/环——上游 expandRecursive 无此防护，
 * 本地适配补齐，L04）。返回按拓扑层展开的层序边序列与检出的环。
 */
export function ancestorClosure(
  tx: BetterSqliteTransactionContext,
  rootEntryId: string,
): { order: LcmEdgeRow[]; cycleDetected: boolean } {
  const visited = new Set<string>([rootEntryId]);
  const order: LcmEdgeRow[] = [];
  let cycleDetected = false;
  const queue: string[] = [rootEntryId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of edgesOfChild(tx, current)) {
      order.push(edge);
      if (edge.parent_kind !== 'summary') continue;
      if (visited.has(edge.parent_entry_id)) {
        cycleDetected = true;
        continue;
      }
      visited.add(edge.parent_entry_id);
      queue.push(edge.parent_entry_id);
    }
  }
  return { order, cycleDetected };
}

/** 重建入口（AC-06）：清空派生行后全量重派生（由 lcmLayer.maintenance 调用）。 */
export function clearDerivedNodes(tx: BetterSqliteTransactionContext): void {
  tx.execSync('DELETE FROM closure_lcm_summary_edges');
  tx.execSync('DELETE FROM closure_lcm_summary_nodes');
  tx.execSync('DELETE FROM closure_lcm_blob_refs');
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
