import type Database from 'better-sqlite3';
import type {
  SqliteDatabase,
  SqliteExecutor,
  SqliteValue,
} from '@earendil-works/pi-durable/storage/sqlite';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  registerPiBlobAdapter,
  setPiBlobReadonlyDbOpener,
  unregisterPiBlobAdapter,
} from './piBlobStore';

// ── MR-3 D1：pi-durable 正式 Storage 的 better-sqlite3 连接适配层 ──
//
// pi-durable 的 `SqliteStorage`（stock，未打补丁）通过公开 `SqliteDatabase` 异步门面
// 消费 SQL；本模块用 better-sqlite3 同步实现同一门面。pi-durable 上游 node:sqlite 适配
// （journal NORMAL、无跨进程 owner 锁）不满足 MR-1 FULL/CAS/lease/fence 合同，由本层替换。
//
// 关键纪律（design §4 / spec shell/durable-runtime）：
// - 禁止 `better-sqlite3.transaction(async callback)`：事务由本层显式
//   BEGIN IMMEDIATE … COMMIT/ROLLBACK 驱动；callback 内只允许同步 SQL（上游门面契约
//   本身要求全部操作经事务句柄，异步返回只是接口外壳）。
// - 串行队列照上游 node.js 语义移植：事务进行中（含跨 await 微任务窗），其它 facade
//   操作排队等待，不允许其它调用方在同连接事务间插入。
// - synchronous=FULL + WAL；提交即 fsync。宿主事实（MR-1 安全行）经 `beforeCommit`
//   钩子在同一 SQLite 事务内落盘——与 durable 记录同一原子批。
// - `fenceGuard` 在每次事务 COMMIT 前复核 owner epoch，失主后所有写路径原子拒绝。

/** 事务句柄失效后继续使用时抛出。 */
export class InactiveTransactionError extends Error {
  constructor() {
    super('better-sqlite3 transaction handle is no longer active');
    this.name = 'InactiveTransactionError';
  }
}

/**
 * `transactionSync` 在队列忙（在途/排队 async 操作）时抛出：调用方在能等待的上下文
 * 可改用 `transactionSyncQueued` 排队重试（D2-I02 burst 并发：同 host 多会话同时提交
 * 时，模型 attempt 生命周期短事务不再因撞上兄弟 facade 事务而整轮 fault）。
 */
export class SqliteQueueBusyError extends Error {
  constructor() {
    super('better-sqlite-adapter would-block: transaction queue is busy');
    this.name = 'SqliteQueueBusyError';
  }
}

/**
 * 按调用顺序串行执行操作的上游移植：异步操作进行期间（含 await 微任务窗）后续操作
 * 排队等待。同步操作在队列为空时立即执行、否则入队。
 */
class SerialOperationQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  /** 是否有在途异步操作（含排队项）；同步短事务据此拒绝交错。 */
  get busy(): boolean {
    return this.pending > 0;
  }

  run<T>(operation: () => T): Promise<T> {
    if (this.pending > 0) return this.release(this.tail.then(operation));
    try {
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  runAsync<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending > 0) return this.release(this.tail.then(operation));
    this.pending++;
    // 先发布屏障再启动操作：操作内同步发起的调用排在它后面。
    let releaseBarrier: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    this.tail = barrier;
    let started: Promise<T>;
    try {
      started = operation();
    } catch (error) {
      started = Promise.reject(error);
    }
    return started.finally(() => {
      this.pending--;
      releaseBarrier();
    });
  }

  private release<T>(operation: Promise<T>): Promise<T> {
    this.pending++;
    const settled = operation.finally(() => {
      this.pending--;
    });
    this.tail = settled.then(
      () => undefined,
      () => undefined,
    );
    return settled;
  }
}

const bindParam = (value: SqliteValue): SqliteValue => (value === undefined ? null : value);

/** 语句缓存单源（executor 与 adapter 共用同一缓存实例）。 */
function cachedStatement(
  db: Database.Database,
  cache: Map<string, Database.Statement>,
  sql: string,
): Database.Statement {
  let statement = cache.get(sql);
  if (statement === undefined) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}

/** COMMIT 前宿主钩子：与本事务同批写宿主事实；抛出则整批回滚。 */
export type BeforeCommitHook = (transaction: BetterSqliteTransactionContext) => void;
/** COMMIT 前 fence 复核：失主抛出则整批拒绝（零写）。 */
export type FenceGuardHook = (transaction: BetterSqliteTransactionContext) => void;
/** 哪个阶段失败导致回滚：fence=失主拒绝；callback=调用方写入逻辑；hook=宿主事实拒绝；commit=COMMIT 本身（durable 状态未知）。 */
export type RollbackPhase = 'fence' | 'callback' | 'hook' | 'commit';
/** 事务回滚后调用（best-effort，不抛）：按阶段清理 staged 宿主事实/镜像。 */
export type RollbackHook = (phase: RollbackPhase, error: unknown) => void;
/**
 * COMMIT 成功落盘后调用（best-effort，不抛、不触发回滚路径——COMMIT 已 durable）。
 * 供宿主消费“仅提交后才有意义”的状态（compaction staging 消费、authority seed 提交）。
 */
export type AfterCommitHook = () => void;
/**
 * 关键保存失败（`hook`/`commit` 阶段）且 ROLLBACK 成功后调用（此时连接空闲、串行
 * 队列仍持有地板）：`write` 在空闲连接上开无钩子 direct 短事务，供宿主落
 * fail-closed 事实（admission latch）。不抛（best-effort）；镜像应已在 hook 内先行置位。
 */
export type CriticalFailureHook = (
  phase: 'hook' | 'commit',
  error: unknown,
  write: (fn: (transaction: BetterSqliteTransactionContext) => void) => void,
) => void;
/**
 * G1-I03 确定性故障注入：COMMIT 已成功执行（durable）且 afterCommit 已跑后调用；
 * 返回 Error = 向调用方伪造提交失败（真实 unknown 的 actually-committed 窗）：
 * 经 onCriticalFailure 落 fail-closed 事实后 throw。测试专用；生产恒 undefined。
 */
export type CommitFaultInjector = () => Error | undefined;
/**
 * G1-I03 follow-up 确定性故障注入：COMMIT **尚未执行**（beforeCommit 钩子已跑）
 * 时调用；返回 Error = commit 阶段失败：ROLLBACK 真实回滚（本批**零 durable 写**），
 * 调用方收到 UNKNOWN 提交结果（commit 阶段按持久状态未知处理），onCriticalFailure
 * ('commit') 落 fail-closed 事实。与 CommitFaultInjector 的区别：那个是 COMMIT 已
 * durable 后伪造失败（actually-committed 窗）；这个是真实零写 + 对调用方未知。
 * 测试专用；生产恒 undefined。
 */
export type CommitPhaseFaultInjector = () => Error | undefined;

class BetterSqliteExecutor {
  constructor(
    protected readonly db: Database.Database,
    protected readonly statements: Map<string, Database.Statement>,
  ) {}

  statement(sql: string): Database.Statement {
    return cachedStatement(this.db, this.statements, sql);
  }
}

class BetterSqliteTransaction extends BetterSqliteExecutor implements SqliteExecutor {
  constructor(
    db: Database.Database,
    statements: Map<string, Database.Statement>,
    private readonly scope: { active: boolean },
  ) {
    super(db, statements);
  }

  protected guard(): void {
    if (!this.scope.active) throw new InactiveTransactionError();
  }

  exec(sql: string): Promise<void> {
    this.guard();
    this.db.exec(sql);
    return Promise.resolve();
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.guard();
    this.statement(sql).run(...params.map(bindParam));
    return Promise.resolve();
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    this.guard();
    return Promise.resolve(this.statement(sql).run(...params.map(bindParam)).changes);
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    this.guard();
    return Promise.resolve(this.statement(sql).get(...params.map(bindParam)) as T | undefined);
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    this.guard();
    return Promise.resolve(this.statement(sql).all(...params.map(bindParam)) as T[]);
  }
}

export interface BetterSqliteAdapterOptions {
  /** 额外 PRAGMA（如 busy_timeout 毫秒）；journal/synchronous/FK 由本层固定设置。 */
  readonly busyTimeoutMs?: number;
  readonly walAutoCheckpointPages?: number;
  /**
   * 测试注入的 better-sqlite3 模块（Electron ABI136 验证用 D0 私有二进制按绝对
   * 路径加载，只读复用；生产不传 = 走本包依赖的共享实例）。
   */
  readonly databaseModule?: typeof Database;
}

export interface BetterSqliteTransactionContext extends SqliteExecutor {
  /** 事务内同步执行（仅队列空闲时合法）；供 bootstrap/fence 短事务复用。 */
  execSync(sql: string): void;
  runSync(
    sql: string,
    ...params: SqliteValue[]
  ): { changes: number; lastInsertRowid: number | bigint };
  getSync<T extends object>(sql: string, ...params: SqliteValue[]): T | undefined;
  allSync<T extends object>(sql: string, ...params: SqliteValue[]): T[];
}

class SyncTransactionContext
  extends BetterSqliteTransaction
  implements BetterSqliteTransactionContext
{
  execSync(sql: string): void {
    this.guard();
    this.db.exec(sql);
  }

  runSync(
    sql: string,
    ...params: SqliteValue[]
  ): { changes: number; lastInsertRowid: number | bigint } {
    this.guard();
    const info = this.statement(sql).run(...params.map(bindParam));
    return { changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid) };
  }

  getSync<T extends object>(sql: string, ...params: SqliteValue[]): T | undefined {
    this.guard();
    return this.statement(sql).get(...params.map(bindParam)) as T | undefined;
  }

  allSync<T extends object>(sql: string, ...params: SqliteValue[]): T[] {
    this.guard();
    return this.statement(sql).all(...params.map(bindParam)) as T[];
  }
}

/** better-sqlite3 之上的 `SqliteDatabase` 公开门面实现（MR-3 D1 正式连接层）。 */
export class BetterSqliteAdapter implements SqliteDatabase {
  private readonly access = new SerialOperationQueue();
  private readonly statements = new Map<string, Database.Statement>();
  private closed = false;
  private closing: Promise<void> | undefined;
  private physicalClosing: Promise<void> | undefined;
  private deferPhysicalClose = false;
  private beforeCommitHook: BeforeCommitHook | undefined;
  private readonly beforeCommitSubscriptions = new Map<symbol, BeforeCommitHook>();
  private fenceGuardHook: FenceGuardHook | undefined;
  private rollbackHook: RollbackHook | undefined;
  private afterCommitHook: AfterCommitHook | undefined;
  private criticalFailureHook: CriticalFailureHook | undefined;
  private commitFaultInjector: CommitFaultInjector | undefined;
  private commitPhaseInjector: CommitPhaseFaultInjector | undefined;

  private constructor(private readonly db: Database.Database) {}

  static open(path: string, options: BetterSqliteAdapterOptions = {}): BetterSqliteAdapter {
    const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
    const db = options.databaseModule
      ? new options.databaseModule(path)
      : openManagedSqliteDatabase(path, { busyTimeoutMs, journalMode: 'KEEP' });
    const adapter = new BetterSqliteAdapter(db);
    try {
      // Wave 12: enable incremental auto-vacuum on brand-new empty DBs BEFORE WAL/schema writes (no-op on existing DBs).
      if (Number(db.pragma('page_count', { simple: true }) ?? 0) === 0) {
        db.pragma('auto_vacuum = INCREMENTAL');
      }
      // MR-1 合同：WAL + synchronous FULL（提交 fsync）+ FK；stock node:sqlite 的 NORMAL 不可用。
      db.pragma('journal_mode = WAL');
      if (options.databaseModule) {
        db.pragma('foreign_keys = ON');
        db.pragma(`busy_timeout = ${busyTimeoutMs}`);
      }
      db.pragma('synchronous = FULL');
      db.pragma(`wal_autocheckpoint = ${options.walAutoCheckpointPages ?? 1_000}`);
      setPiBlobReadonlyDbOpener((targetPath) =>
        openManagedSqliteDatabase(targetPath, { readonly: true, busyTimeoutMs: 2_000 }),
      );
      registerPiBlobAdapter(adapter);
      return adapter;
    } catch (error) {
      try {
        db.close();
      } catch {
        // 保留原始配置失败。
      }
      throw error;
    }
  }

  /** 装 COMMIT 前宿主事实钩子（同批写）、fence 复核钩子与回滚清理钩子。 */
  setTransactionHooks(hooks: {
    beforeCommit?: BeforeCommitHook;
    fenceGuard?: FenceGuardHook;
    onRollback?: RollbackHook;
    afterCommit?: AfterCommitHook;
    onCriticalFailure?: CriticalFailureHook;
  }): void {
    this.beforeCommitHook = hooks.beforeCommit;
    this.beforeCommitSubscriptions.clear();
    this.fenceGuardHook = hooks.fenceGuard;
    this.rollbackHook = hooks.onRollback;
    this.afterCommitHook = hooks.afterCommit;
    this.criticalFailureHook = hooks.onCriticalFailure;
  }

  /**
   * MR-6 R1：增量组合一个 beforeCommit 钩子（保留工厂已装钩子，新钩子在其后执行；
   * 任一抛出都使整批零落盘）。研究车道用它把接受复核放进与 native doc/task 写入
   * 相同的物理事务——不是第二套提交协议，是既有钩子面的加法组合。
   * Returned disposal removes only this registration; setTransactionHooks still
   * replaces the whole hook set, including registrations whose disposal is ignored.
   */
  appendBeforeCommitHook(hook: BeforeCommitHook): () => void {
    const key = Symbol();
    this.beforeCommitSubscriptions.set(key, hook);
    return () => {
      this.beforeCommitSubscriptions.delete(key);
    };
  }

  private runBeforeCommitHooks(tx: BetterSqliteTransactionContext): void {
    // Freeze this invocation as the old composed callback did. Registration or
    // replacement during a hook takes effect at the next commit-hook phase.
    const hooks = [...this.beforeCommitSubscriptions.values()];
    this.beforeCommitHook?.(tx);
    for (const hook of hooks) hook(tx);
  }

  /** 测试注入确定性 COMMIT 故障（G1-I03）；传 undefined 清除。生产代码不调用。 */
  setCommitFaultInjector(injector: CommitFaultInjector | undefined): void {
    this.commitFaultInjector = injector;
  }

  /** 测试注入确定性 commit-阶段故障（G1-I03 follow-up：零写 + UNKNOWN）；传 undefined 清除。生产代码不调用。 */
  setCommitPhaseFaultInjector(injector: CommitPhaseFaultInjector | undefined): void {
    this.commitPhaseInjector = injector;
  }

  /** commit 阶段注入点：COMMIT 执行前调用（两事务路径共用）。 */
  private commitPhaseFault(): void {
    const fault = this.commitPhaseInjector?.();
    if (fault !== undefined) throw fault;
  }

  /** 队列空闲时同步短事务；忙则抛 `SqliteQueueBusyError`（避免与在途事务同连接交错）。 */
  transactionSync<T>(fn: (tx: BetterSqliteTransactionContext) => T): T {
    if (this.closed) throw new Error('BetterSqliteAdapter is closed');
    if (this.access.busy) throw new SqliteQueueBusyError();
    return this.runSyncTransaction(fn);
  }

  /**
   * 排队版同步短事务：作为队列成员按 FIFO 执行（含全部 fence/hook/commit 阶段）。
   * 异步上下文里撞上在途 async facade 事务时用它排队，而不是把 would-block 当业务失败。
   */
  transactionSyncQueued<T>(fn: (tx: BetterSqliteTransactionContext) => T): Promise<T> {
    if (this.closed) return Promise.reject(new Error('BetterSqliteAdapter is closed'));
    return this.access.run(() => {
      this.assertOpen();
      return this.runSyncTransaction(fn);
    });
  }

  private runSyncTransaction<T>(fn: (tx: BetterSqliteTransactionContext) => T): T {
    const scope = { active: true };
    const tx = new SyncTransactionContext(this.db, this.statements, scope);
    this.db.exec('BEGIN IMMEDIATE');
    let phase: RollbackPhase = 'fence';
    let result: T;
    try {
      this.fenceGuardHook?.(tx);
      phase = 'callback';
      result = fn(tx);
      phase = 'hook';
      this.runBeforeCommitHooks(tx);
      phase = 'commit';
      this.commitPhaseFault();
      scope.active = false;
      this.db.exec('COMMIT');
    } catch (error) {
      scope.active = false;
      this.rollback(error, phase);
    }
    // COMMIT 已 durable：afterCommit 与故障注入的 throw 都在回滚路径之外（G1-I03）。
    this.afterCommitSequence();
    return result;
  }

  private rollback(error: unknown, phase: RollbackPhase): never {
    // 先清理宿主 staged 事实（best-effort），防止回滚批的语句泄漏进下一事务。
    if (this.rollbackHook !== undefined) {
      try {
        this.rollbackHook(phase, error);
      } catch {
        // 保留原始失败。
      }
    }
    let rollbackError: unknown;
    try {
      this.db.exec('ROLLBACK');
    } catch (caught) {
      rollbackError = caught;
    }
    // 关键保存失败（宿主事实拒绝 / COMMIT 失败=持久状态未知）：ROLLBACK 后连接空闲、
    // 串行队列仍持有地板——direct 短事务落 fail-closed 事实（admission latch）。
    if ((phase === 'hook' || phase === 'commit') && this.criticalFailureHook !== undefined) {
      try {
        this.criticalFailureHook(phase, error, (fn) => this.directShortTx(fn));
      } catch {
        // best-effort：宿主镜像应已先行闩上；保留原始失败。
      }
    }
    if (rollbackError !== undefined) {
      throw new AggregateError(
        [error, rollbackError],
        'SQLite transaction failed and rollback failed',
      );
    }
    throw error;
  }

  /** 无钩子 direct 短事务（仅 onCriticalFailure 回调内合法：队列地板在手、连接空闲）。 */
  private directShortTx(fn: (tx: BetterSqliteTransactionContext) => void): void {
    const scope = { active: true };
    const tx = new SyncTransactionContext(this.db, this.statements, scope);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn(tx);
      scope.active = false;
      this.db.exec('COMMIT');
    } catch (error) {
      scope.active = false;
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 保留原始失败。
      }
      throw error;
    }
  }

  /**
   * COMMIT 成功后的收尾（两事务路径共用，均在回滚路径之外调用）：
   * afterCommit（best-effort）→ 确定性故障注入（G1-I03：COMMIT 已 durable 但向
   * 调用方报告失败——真实 unknown 的 actually-committed 窗；先落 fail-closed 事实再 throw）。
   */
  private afterCommitSequence(): void {
    try {
      this.afterCommitHook?.();
    } catch {
      // best-effort：COMMIT 已 durable，这里的失败不得被误导入回滚路径。
    }
    const fault = this.commitFaultInjector?.();
    if (fault !== undefined) {
      try {
        this.criticalFailureHook?.('commit', fault, (fn) => this.directShortTx(fn));
      } catch {
        // best-effort：镜像闩应在 criticalFailureHook 内先行置位。
      }
      throw fault;
    }
  }

  exec(sql: string): Promise<void> {
    return this.access.run(() => {
      this.assertOpen();
      this.db.exec(sql);
    });
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.access.run(() => {
      this.assertOpen();
      this.cachedStatement(sql).run(...params.map(bindParam));
    });
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.access.run(() => {
      this.assertOpen();
      return this.cachedStatement(sql).run(...params.map(bindParam)).changes;
    });
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.access.run(() => {
      this.assertOpen();
      return this.cachedStatement(sql).get(...params.map(bindParam)) as T | undefined;
    });
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.access.run(() => {
      this.assertOpen();
      return this.cachedStatement(sql).all(...params.map(bindParam)) as T[];
    });
  }

  /** Synchronous read-only query helper for bounded startup maintenance (caller owns queue/open timing). */
  querySync<T extends object>(sql: string, ...params: SqliteValue[]): T[] {
    this.assertOpen();
    return this.cachedStatement(sql).all(...params.map(bindParam)) as T[];
  }

  /** Fast synchronous CAS blob lookup from `closure_pi_blobs` (safe inside or outside active tx). */
  getBlobPayloadSync(sha256: string): string | undefined {
    if (this.closed || !this.db.open) return undefined;
    try {
      const row = this.cachedStatement(
        'SELECT payload_json FROM closure_pi_blobs WHERE sha256 = ?',
      ).get(sha256) as { payload_json?: unknown } | undefined;
      return typeof row?.payload_json === 'string' ? row.payload_json : undefined;
    } catch {
      return undefined;
    }
  }

  /** Best-effort incremental page reclamation when `auto_vacuum = INCREMENTAL` (2) is active. */
  runIncrementalVacuumBestEffort(pages: number): void {
    if (this.closed || !this.db.open || !Number.isSafeInteger(pages) || pages <= 0) return;
    try {
      if (Number(this.db.pragma('auto_vacuum', { simple: true })) === 2) {
        this.db.pragma(`incremental_vacuum(${pages})`);
      }
    } catch {
      // best-effort reclamation must never fail normal operations
    }
  }

  private cachedStatement(sql: string): Database.Statement {
    return cachedStatement(this.db, this.statements, sql);
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.access.runAsync(async () => {
      this.assertOpen();
      this.db.exec('BEGIN IMMEDIATE');
      const scope = { active: true };
      const tx = new BetterSqliteTransaction(this.db, this.statements, scope);
      let phase: RollbackPhase = 'callback';
      let result: T;
      try {
        result = await callback(tx);
        // 宿主事实与 fence 复核在 callback 成功后、COMMIT 前执行：同一 SQLite 事务。
        // 钩子拿独立的同步句柄（同连接/同作用域/同语句缓存）；任何抛出都使整批零落盘。
        const hostTx = new SyncTransactionContext(this.db, this.statements, scope);
        phase = 'fence';
        this.fenceGuardHook?.(hostTx);
        phase = 'hook';
        this.runBeforeCommitHooks(hostTx);
        phase = 'commit';
        this.commitPhaseFault();
        scope.active = false;
        this.db.exec('COMMIT');
      } catch (error) {
        scope.active = false;
        this.rollback(error, phase);
      }
      // COMMIT 已 durable：afterCommit 与故障注入的 throw 都在回滚路径之外（G1-I03）。
      this.afterCommitSequence();
      return result;
    });
  }

  /** SqliteStorage closes before Harness.closed publishes its drain outcome.
   * The factory holds only physical closure until that public outcome is known;
   * facade close still drains the existing FIFO and rejects all later access. */
  deferCloseUntilDrained(): (
    relinquish?: (tx: BetterSqliteTransactionContext) => void,
  ) => Promise<void> {
    this.assertOpen();
    if (this.deferPhysicalClose) throw new Error('SQLite physical close already deferred');
    this.deferPhysicalClose = true;
    return async (relinquish) => {
      await this.close();
      return this.finishPhysicalClose(relinquish);
    };
  }

  close(): Promise<void> {
    return (this.closing ??= this.access.run(() => {
      this.closed = true;
      if (!this.deferPhysicalClose) this.closeDatabase();
    }));
  }

  private finishPhysicalClose(
    relinquish?: (tx: BetterSqliteTransactionContext) => void,
  ): Promise<void> {
    return (this.physicalClosing ??= this.access.run(() => this.closeDatabase(relinquish)));
  }

  private closeDatabase(relinquish?: (tx: BetterSqliteTransactionContext) => void): void {
    unregisterPiBlobAdapter(this);
    const errors: unknown[] = [];
    try {
      const checkpoint = this.db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[];
      if (checkpoint.some((row) => row.busy !== 0))
        throw new Error('SQLite close checkpoint incomplete');
      // Queue drained, facade sealed, checkpoint healthy. This transaction only
      // retires the exact lease; domain/final-write hooks must not run again.
      if (relinquish !== undefined) this.directShortTx(relinquish);
    } catch (error) {
      errors.push(error);
    }
    this.statements.clear();
    try {
      this.db.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) throw new AggregateError(errors, 'SQLite physical close failed');
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('BetterSqliteAdapter is closed');
  }
}
