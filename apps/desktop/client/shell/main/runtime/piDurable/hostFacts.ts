import type { BetterSqliteTransactionContext } from './sqliteAdapter';

// ── MR-3 D1：宿主事实与 durable 写同一原子批（S-03 / E-D04/E-D13）──
//
// 两条写路径：
// 1. **buffered**：mutation line 上的同步钩子（领域 gate admission、boundary 决定）
//    只 stage 语句；适配器 beforeCommit 钩子在本事务 COMMIT 前同步执行——与 durable
//    记录同一 SQLite 事务。任何一条失败整批回滚（native 写后安全拒、安全写后
//    native 拒都零落盘）。drain 在事务内读本事务未提交写入（同批可见性），这是
//    有意的同批语义，不是跨连接读锁。
// 2. **direct**：mutation line 之外的短 fence 事务（`adapter.transactionSync`，
//    模型物理 attempt 准入/结算、gateway leaf occurrence）——intent-before-IO：
//    FULL fsync 提交后才允许派发。

import type { SqliteValue } from '@earendil-works/pi-durable/storage/sqlite';

/** 单条宿主事实写（SQL + 绑定参数）。 */
export interface HostFactStatement {
  readonly sql: string;
  readonly params: readonly SqliteValue[];
}

/**
 * 同事务资格重验断言（G1-I01）：mutation line 上以镜像初判放行的 admission，在
 * drain 时于同一 native 批内对 DB 行重验当前 actor/input/cancel/policy——跨进程
 * authority 变更到 intent 提交窗被此断言堵死；断言失败 → typed throw → 整批零写。
 */
export type HostFactAssertion = (tx: BetterSqliteTransactionContext) => void;

/** mutation line 事务内 staged 事实的缓冲；由适配器 beforeCommit 在同事务 drain。 */
export class HostFactBuffer {
  private staged: HostFactStatement[] = [];
  private assertions: HostFactAssertion[] = [];

  stage(sql: string, ...params: readonly SqliteValue[]): void {
    this.staged.push({ sql, params: [...params] });
  }

  /** 阶段资格重验断言（drain 时最先执行；见 HostFactAssertion）。 */
  stageAssertion(assertion: HostFactAssertion): void {
    this.assertions.push(assertion);
  }

  get size(): number {
    return this.staged.length;
  }

  /** beforeCommit 内调用：先执行断言再执行 staged 语句；任何失败→整批回滚。 */
  drain(tx: BetterSqliteTransactionContext): void {
    const assertions = this.assertions;
    const facts = this.staged;
    this.assertions = [];
    this.staged = [];
    for (const assertion of assertions) assertion(tx);
    for (const fact of facts) {
      tx.runSync(fact.sql, ...fact.params);
    }
  }

  /** 事务回滚后丢弃未 drain 的 staged 语句与断言（防止跨事务泄漏）。 */
  discard(): void {
    this.staged = [];
    this.assertions = [];
  }
}

interface MetadataRow {
  next_seq: number;
}

export interface CommitSeqEntryRow {
  id: number;
  conversation_id: number;
  record: string;
}

/** 本事务的 commit 序号（beforeCommit 时 next_seq 尚未推进 → 本批 = next_seq - 1）。 */
export function currentCommitSeq(tx: BetterSqliteTransactionContext): number | undefined {
  const row = tx.getSync<MetadataRow>('SELECT next_seq FROM durable_metadata WHERE singleton = 1');
  return row === undefined ? undefined : Number(row.next_seq) - 1;
}

/** 本事务写入、位于指定 seq 的 entries（同批可见性；compaction 关联用）。 */
export function entriesAtCommitSeq(
  tx: BetterSqliteTransactionContext,
  seq: number,
): CommitSeqEntryRow[] {
  return tx.allSync<CommitSeqEntryRow>(
    'SELECT id, conversation_id, record FROM entries WHERE commit_seq = ?',
    seq,
  );
}
