import type { BetterSqliteTransactionContext } from '../piDurable/sqliteAdapter';
import { entryRefKey, partRefKey } from './identity';
import { ancestorClosure } from './summaryGraph';

// ── MR-4 LCM：撤销/删除/分叉保护（AC-06）──
//
// 墓碑（closure_lcm_revocations）是**当前态判断面**：视图组装、expand 的引用句
// 柄、检索项在读取时判当前撤销——历史 fork 读不到旧权限（fork 不复活撤销）。
// scope 级联：project → conversation → entry → part → blob（宽 scope 覆盖窄
// scope）。
//
// 关键纪律（L12）：撤销压制的是**摘要正文本身**（含被撤销材料的 summary 文本），
// 不只是 provenance id——消费面拿不到泄露源文本的摘要字符串。物理擦除 /
// archive / GC 是 D1/D5 商定的 store-owner 策略，不在本模块。

export type LcmRevocationScope = 'project' | 'conversation' | 'entry' | 'part' | 'blob';

export interface LcmRevokeInput {
  readonly scope: LcmRevocationScope;
  /**
   * target_ref 形态：project → projectPath；conversation → conversationId；
   * entry → entryRefKey（`<conversationId>:<entryId>`）；part → partRefKey；
   * blob → blobId。
   */
  readonly targetRef: string;
  readonly reason: string;
  readonly actor: string;
}

export interface LcmRevocationRow {
  readonly revocation_id: number;
  readonly scope: LcmRevocationScope;
  readonly target_ref: string;
  readonly reason: string;
  readonly actor: string;
  readonly revoked_at_ms: number;
}

export interface LcmRevocationCheckTarget {
  readonly projectPath?: string;
  readonly conversationId?: string;
  readonly entryId?: string;
  readonly messageIndex?: number;
  readonly partIndex?: number;
  readonly blobId?: string;
}

export interface LcmRevocationMatch {
  readonly scope: LcmRevocationScope;
  readonly target_ref: string;
  readonly reason: string;
  readonly actor: string;
  readonly revoked_at_ms: number;
}

export interface LcmRevocationView {
  readonly revoked: boolean;
  readonly match: LcmRevocationMatch | undefined;
}

interface RevocationQueryRow {
  readonly scope: LcmRevocationScope;
  readonly target_ref: string;
  readonly reason: string;
  readonly actor: string;
  readonly revoked_at_ms: number;
}

function selectRevocation(
  tx: BetterSqliteTransactionContext,
  scope: LcmRevocationScope,
  targetRef: string,
): RevocationQueryRow | undefined {
  return tx.getSync<RevocationQueryRow>(
    'SELECT scope, target_ref, reason, actor, revoked_at_ms FROM closure_lcm_revocations WHERE scope = ? AND target_ref = ?',
    scope,
    targetRef,
  );
}

/** 幂等撤销写入（queued 短事务内调用；UNIQUE(scope,target_ref) 去重）。 */
export function revokeLcm(
  tx: BetterSqliteTransactionContext,
  input: LcmRevokeInput,
  nowMs: number,
): { alreadyRevoked: boolean; revocationId: number | undefined; existing?: LcmRevocationMatch } {
  const existing = selectRevocation(tx, input.scope, input.targetRef);
  if (existing !== undefined) {
    return {
      alreadyRevoked: true,
      revocationId: undefined,
      existing,
    };
  }
  tx.runSync(
    `INSERT INTO closure_lcm_revocations (scope, target_ref, reason, actor, revoked_at_ms)
     VALUES (?, ?, ?, ?, ?)`,
    input.scope,
    input.targetRef,
    input.reason,
    input.actor,
    nowMs,
  );
  const rowId = tx.getSync<{ revocation_id: number }>(
    'SELECT revocation_id FROM closure_lcm_revocations WHERE scope = ? AND target_ref = ?',
    input.scope,
    input.targetRef,
  );
  return { alreadyRevoked: false, revocationId: rowId?.revocation_id };
}

/** 当前撤销态（级联判定：project > conversation > entry > part > blob）。 */
export function checkLcmRevocation(
  tx: BetterSqliteTransactionContext,
  target: LcmRevocationCheckTarget,
): LcmRevocationView {
  if (target.projectPath !== undefined) {
    const row = selectRevocation(tx, 'project', target.projectPath);
    if (row !== undefined) return { revoked: true, match: row };
  }
  if (target.conversationId !== undefined) {
    const row = selectRevocation(tx, 'conversation', target.conversationId);
    if (row !== undefined) return { revoked: true, match: row };
  }
  if (target.conversationId !== undefined && target.entryId !== undefined) {
    const row = selectRevocation(
      tx,
      'entry',
      entryRefKey({ conversationId: target.conversationId, entryId: target.entryId }),
    );
    if (row !== undefined) return { revoked: true, match: row };
  }
  if (
    target.conversationId !== undefined &&
    target.entryId !== undefined &&
    target.messageIndex !== undefined &&
    target.partIndex !== undefined
  ) {
    const row = selectRevocation(
      tx,
      'part',
      partRefKey({
        conversationId: target.conversationId,
        entryId: target.entryId,
        messageIndex: target.messageIndex,
        partIndex: target.partIndex,
      }),
    );
    if (row !== undefined) return { revoked: true, match: row };
  }
  if (target.blobId !== undefined) {
    const row = selectRevocation(tx, 'blob', target.blobId);
    if (row !== undefined) return { revoked: true, match: row };
  }
  return { revoked: false, match: undefined };
}

export interface LcmSummarySuppressionState {
  readonly suppressed: boolean;
  readonly match: LcmRevocationMatch | undefined;
  /** 触发压制的撤销源 entry（含 DAG 传递闭包内的撤销项）。 */
  readonly revokedSourceEntryIds: readonly string[];
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function selectAnyPartRevocationForEntry(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  entryId: string,
): RevocationQueryRow | undefined {
  const prefix = `${escapeSqlLike(entryRefKey({ conversationId, entryId }))}:%`;
  return tx.getSync<RevocationQueryRow>(
    "SELECT scope, target_ref, reason, actor, revoked_at_ms FROM closure_lcm_revocations WHERE scope = 'part' AND target_ref LIKE ? ESCAPE '\\' LIMIT 1",
    prefix,
  );
}

/**
 * 摘要压制判定（L12 核心守卫）：summary 的**正文**在其源 entry（DAG 传递闭包，
 * visited-set 终止；含源 entry 任意 part 级撤销）或自身被撤销时压制——不只遮 provenance id。
 * 宽 scope（project/conversation）撤销同样压制。
 */
export function summarySuppressionState(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  summaryEntryId: string,
  projectPath: string,
): LcmSummarySuppressionState {
  // 自身 + 宽 scope（project / conversation / entry / part）。
  const self = checkLcmRevocation(tx, { projectPath, conversationId, entryId: summaryEntryId });
  if (self.revoked) {
    return { suppressed: true, match: self.match, revokedSourceEntryIds: [summaryEntryId] };
  }
  const selfPartMatch = selectAnyPartRevocationForEntry(tx, conversationId, summaryEntryId);
  if (selfPartMatch !== undefined) {
    return { suppressed: true, match: selfPartMatch, revokedSourceEntryIds: [summaryEntryId] };
  }

  const { order } = ancestorClosure(tx, summaryEntryId);
  const revokedSourceEntryIds: string[] = [];
  for (const edge of order) {
    const view = checkLcmRevocation(tx, {
      projectPath,
      conversationId,
      entryId: edge.parent_entry_id,
    });
    if (view.revoked) {
      return { suppressed: true, match: view.match, revokedSourceEntryIds: [edge.parent_entry_id] };
    }
    const partMatch = selectAnyPartRevocationForEntry(tx, conversationId, edge.parent_entry_id);
    if (partMatch !== undefined) {
      return { suppressed: true, match: partMatch, revokedSourceEntryIds: [edge.parent_entry_id] };
    }
    revokedSourceEntryIds.push(edge.parent_entry_id);
  }
  return { suppressed: false, match: undefined, revokedSourceEntryIds };
}

/**
 * 删除收敛（AC-06 rebuild 面）：清除当前已撤销源的检索项投影（items + FTS）。
 * 两路：①entry-part 项的源 entry/part 直接判撤销（含 project/conversation/entry/part）；
 * ②summary 项判**压制态**（project/conversation/自身/源传递闭包内撤销 → 含被撤销材料的摘要正文项同时出索引）。
 * 原生 entries 不可变不删——物理擦除等 store-owner 策略。返回清除条数。
 */
export function purgeRevokedRetrievalItems(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
): number {
  const rows = tx.allSync<{
    item_id: string;
    conversation_id: string;
    entry_id: string | null;
    message_index: number | null;
    part_index: number | null;
    source_kind: string;
  }>(
    'SELECT item_id, conversation_id, entry_id, message_index, part_index, source_kind FROM closure_lcm_retrieval_items WHERE project_path = ?',
    projectPath,
  );
  let purged = 0;
  for (const row of rows) {
    let revoked = false;
    if (row.entry_id !== null && row.source_kind === 'summary') {
      revoked = summarySuppressionState(
        tx,
        row.conversation_id,
        row.entry_id,
        projectPath,
      ).suppressed;
    } else if (row.entry_id !== null) {
      revoked = checkLcmRevocation(tx, {
        projectPath,
        conversationId: row.conversation_id,
        entryId: row.entry_id,
        ...(row.message_index !== null ? { messageIndex: row.message_index } : {}),
        ...(row.part_index !== null ? { partIndex: row.part_index } : {}),
      }).revoked;
    } else {
      revoked = checkLcmRevocation(tx, {
        projectPath,
        conversationId: row.conversation_id,
      }).revoked;
    }
    if (!revoked) continue;
    tx.runSync('DELETE FROM closure_lcm_retrieval_fts WHERE item_id = ?', row.item_id);
    tx.runSync('DELETE FROM closure_lcm_retrieval_items WHERE item_id = ?', row.item_id);
    purged += 1;
  }
  return purged;
}

export function listLcmRevocations(tx: BetterSqliteTransactionContext): LcmRevocationRow[] {
  return tx.allSync<LcmRevocationRow>(
    'SELECT revocation_id, scope, target_ref, reason, actor, revoked_at_ms FROM closure_lcm_revocations ORDER BY revocation_id',
  );
}
