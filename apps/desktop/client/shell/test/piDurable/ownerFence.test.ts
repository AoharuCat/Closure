import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BetterSqliteAdapter,
  ClosurePiStorageOpenError,
  FenceViolationError,
  OwnerFence,
  OwnerRejectedError,
  applyClosurePiHostSchema,
  openClosurePiStorage,
} from '../../main/runtime/piDurable';
import {
  DEFAULT_SINGLE_INSTANCE_LEASE_MS,
  hasInProcessOwner,
  withSingleInstanceOwnerLock,
} from '@closure/pi-runtime-host/runtime/piDurable/ownerFence';
import { dbPathIn, makeTempDir, rmBestEffort } from './piDurableFixture';

// ── MR-3 D1 S-02/S-04：owner CAS/lease/fence、existing-only、host schema 版本线 ──
//
// 单库两个连接模拟跨进程竞争（S-04 的进程内等价：两个独立 better-sqlite3 连接，
// CAS/fence 状态在 DB 行上，不在进程内存）。真实两进程 fresh-process 变体在 D1
// 私有输出以 Electron ABI136 runner 补充（delivery 记录执行方式与结果）。

const dir = makeTempDir('pi-durable-fence-');
afterAll(() => rmBestEffort(dir));

const FIXED_NOW = (): number => 1_000_000;

describe('owner fence CAS/lease/takeover', () => {
  it('first acquire inserts epoch 1; same-owner reacquire renews; second owner while leased is rejected', () => {
    const dbPath = dbPathIn(dir, 'cas.sqlite');
    const a = BetterSqliteAdapter.open(dbPath);
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, FIXED_NOW()));
      const fenceA = OwnerFence.acquire(a, {
        ownerId: 'owner-a',
        leaseDurationMs: 60_000,
        now: FIXED_NOW,
      });
      expect(fenceA.lease.epoch).toBe(1);
      expect(fenceA.lease.ownerId).toBe('owner-a');
      // 本人重取 = 续约（epoch 不变，lease 延长）。
      const renewed = OwnerFence.acquire(a, {
        ownerId: 'owner-a',
        leaseDurationMs: 60_000,
        now: () => FIXED_NOW() + 5_000,
      });
      expect(renewed.lease.epoch).toBe(1);
      expect(renewed.lease.leaseExpiresAtMs).toBe(FIXED_NOW() + 5_000 + 60_000);
    } finally {
      void a.close();
    }
    const b = BetterSqliteAdapter.open(dbPath);
    try {
      // lease 仍有效（续约至 +65s；b 在 +6s 到来）：typed owner-conflict。
      expect(() =>
        OwnerFence.acquire(b, {
          ownerId: 'owner-b',
          leaseDurationMs: 60_000,
          now: () => FIXED_NOW() + 6_000,
        }),
      ).toThrow(OwnerRejectedError);
    } finally {
      void b.close();
    }
  });

  it('expired lease takeover bumps epoch; stale owner writes are fence-rejected before COMMIT (zero-write)', () => {
    const dbPath = dbPathIn(dir, 'takeover.sqlite');
    const a = BetterSqliteAdapter.open(dbPath);
    a.transactionSync((tx) => applyClosurePiHostSchema(tx, FIXED_NOW()));
    const fenceA = OwnerFence.acquire(a, {
      ownerId: 'owner-a',
      leaseDurationMs: 10_000,
      now: FIXED_NOW,
    });
    // 时间前进越过 lease：owner-b 接棒，epoch 严格递增到 2。
    const b = BetterSqliteAdapter.open(dbPath);
    const fenceB = OwnerFence.acquire(b, {
      ownerId: 'owner-b',
      leaseDurationMs: 60_000,
      now: () => FIXED_NOW() + 11_000,
    });
    expect(fenceB.lease.epoch).toBe(2);
    expect(fenceB.lease.ownerId).toBe('owner-b');

    // 旧 owner 装上 fence guard 后：其连接上的一切事务（含纯读）在提交前复核失败。
    a.setTransactionHooks({ fenceGuard: (tx) => fenceA.guard(tx) });
    expect(() =>
      a.transactionSync((tx) => {
        tx.runSync(
          `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms) VALUES ('1', 'final', 'proceed', 0)`,
        );
      }),
    ).toThrow(FenceViolationError);
    // 零落盘：被拒事务没有留下任何行（经当前 owner 连接核对）。
    b.setTransactionHooks({ fenceGuard: (tx) => fenceB.guard(tx) });
    const rows = b.transactionSync((tx) =>
      tx.getSync<{ n: number }>('SELECT COUNT(*) AS n FROM closure_pi_boundary'),
    );
    expect(Number(rows?.n)).toBe(0);

    // 新 owner 写路径正常（guard 通过，同语句照常提交）。
    b.transactionSync((tx) => {
      tx.runSync(
        `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms) VALUES ('1', 'final', 'proceed', 0)`,
      );
    });
    const after = b.transactionSync((tx) =>
      tx.getSync<{ n: number }>('SELECT COUNT(*) AS n FROM closure_pi_boundary'),
    );
    expect(Number(after?.n)).toBe(1);
    void a.close();
    void b.close();
  });

  it('old-owner late observation is recorded with provenance but grants no execution lease', () => {
    const dbPath = dbPathIn(dir, 'late.sqlite');
    const a = BetterSqliteAdapter.open(dbPath);
    a.transactionSync((tx) => applyClosurePiHostSchema(tx, FIXED_NOW()));
    const fenceA = OwnerFence.acquire(a, {
      ownerId: 'owner-a',
      leaseDurationMs: 10_000,
      now: FIXED_NOW,
    });
    const observations: string[] = [];
    const b = BetterSqliteAdapter.open(dbPath);
    const fenceB = OwnerFence.acquire(b, {
      ownerId: 'owner-b',
      leaseDurationMs: 60_000,
      now: () => FIXED_NOW() + 11_000,
      recordLateObservation: (tx, fromOwnerId, note) => {
        observations.push(`${fromOwnerId}:${note}`);
        tx.runSync(
          `INSERT INTO closure_pi_boundary (conversation_id, kind, action, reason, decided_at_ms) VALUES ('1', 'late-fact', 'hold', ?, 0)`,
          note,
        );
      },
    });
    expect(fenceB.lease.epoch).toBe(2);
    // 迟到事实登记成功（有来源 observation 行）……
    const ok = fenceB.registerLateObservation(b, 'owner-a', 'late-usage-receipt');
    expect(ok).toBe(true);
    expect(observations).toEqual(['owner-a:late-usage-receipt']);
    // ……但 fenceA 仍是失主：其连接上的写路径照旧全拒（observation ≠ 执行 lease）。
    a.setTransactionHooks({ fenceGuard: (tx) => fenceA.guard(tx) });
    expect(() =>
      a.transactionSync((tx) =>
        tx.runSync('UPDATE closure_pi_owner SET owner_epoch = 99 WHERE singleton = 1'),
      ),
    ).toThrow(FenceViolationError);
    const owner = b.transactionSync((tx) =>
      tx.getSync<{ owner_epoch: number }>(
        'SELECT owner_epoch FROM closure_pi_owner WHERE singleton = 1',
      ),
    );
    expect(Number(owner?.owner_epoch)).toBe(2);
    const late = b.transactionSync((tx) =>
      tx.getSync<{ kind: string; action: string; reason: string }>(
        'SELECT kind, action, reason FROM closure_pi_boundary WHERE kind = ?',
        'late-fact',
      ),
    );
    expect(late?.action).toBe('hold');
    expect(late?.reason).toBe('late-usage-receipt');
    void a.close();
    void b.close();
  });
});

describe('existing-only open discipline and host schema version line', () => {
  it('missing store rejects with typed missing-store and creates no directory or database', async () => {
    const missing = `${dir}/never-created/runs.sqlite`;
    await expect(
      openClosurePiStorage({ dbPath: missing, openMode: 'existing-only', ownerId: 'owner-a' }),
    ).rejects.toMatchObject({ name: 'ClosurePiStorageOpenError', reason: 'missing-store' });
    // existing-only 不凭扫描建目录/建库（MR-1 纪律）。
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(`${dir}/never-created`)).toBe(false);
  });

  it('owner-conflict surfaces as typed reason and leaves no half-open connection', async () => {
    const dbPath = dbPathIn(dir, 'conflict.sqlite');
    const first = await openClosurePiStorage({
      dbPath,
      openMode: 'create',
      ownerId: 'owner-a',
      now: FIXED_NOW,
    });
    try {
      await expect(
        openClosurePiStorage({
          dbPath,
          openMode: 'existing-only',
          ownerId: 'owner-b',
          now: () => FIXED_NOW() + 1_000,
        }),
      ).rejects.toMatchObject({ name: 'ClosurePiStorageOpenError', reason: 'owner-conflict' });
    } finally {
      await first.adapter.close();
    }
  });

  it('host schema refuses downgrade when version row is newer than supported', () => {
    const dbPath = dbPathIn(dir, 'version.sqlite');
    const a = BetterSqliteAdapter.open(dbPath);
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, FIXED_NOW()));
      // 人为写入更高版本（模拟未来程序开过的库）。
      a.transactionSync((tx) =>
        tx.runSync('UPDATE closure_pi_host_schema SET version = 99 WHERE singleton = 1'),
      );
      expect(() => a.transactionSync((tx) => applyClosurePiHostSchema(tx, FIXED_NOW()))).toThrow(
        /newer than supported/,
      );
      // 版本行不被降级改写。
      const row = a.transactionSync((tx) =>
        tx.getSync<{ version: number }>(
          'SELECT version FROM closure_pi_host_schema WHERE singleton = 1',
        ),
      );
      expect(Number(row?.version)).toBe(99);
    } finally {
      void a.close();
    }
  });

  it('reopening with the same owner renews the lease (epoch stable across sessions)', async () => {
    const dbPath = dbPathIn(dir, 'reopen.sqlite');
    const first = await openClosurePiStorage({
      dbPath,
      openMode: 'create',
      ownerId: 'owner-a',
      now: FIXED_NOW,
      leaseDurationMs: 10_000,
    });
    expect(first.fence.lease.epoch).toBe(1);
    await first.adapter.close();
    const second = await openClosurePiStorage({
      dbPath,
      openMode: 'existing-only',
      ownerId: 'owner-a',
      now: () => FIXED_NOW() + 60_000,
      leaseDurationMs: 10_000,
    });
    // 同 owner 重开 = 续约，不是 takeover（epoch 不递增）。
    expect(second.fence.lease.epoch).toBe(1);
    await second.adapter.close();
  });

  it('defaults to single-instance process lifetime lease (no 60s expiry risk) and tracks in-process ownership', async () => {
    expect(DEFAULT_SINGLE_INSTANCE_LEASE_MS).toBeGreaterThanOrEqual(60 * 60 * 1000);
    const dbPath = dbPathIn(dir, 'single-instance.sqlite');
    const ownerId = 'single-instance-owner-test';
    const opened = await openClosurePiStorage({
      dbPath,
      openMode: 'create',
      ownerId,
      now: FIXED_NOW,
    });
    try {
      expect(opened.fence.leaseDurationMs).toBe(DEFAULT_SINGLE_INSTANCE_LEASE_MS);
      expect(hasInProcessOwner(ownerId)).toBe(true);
      const lockedValue = await withSingleInstanceOwnerLock(dir, () => 'serialized-ok');
      expect(lockedValue).toBe('serialized-ok');
      opened.adapter.transactionSync((tx) => opened.fence.relinquish(tx));
      expect(hasInProcessOwner(ownerId)).toBe(false);
    } finally {
      await opened.adapter.close();
    }
  });

  it('allows immediate takeover after ungraceful process crash when holder PID is dead (no 24h lockout)', async () => {
    const dbPath = dbPathIn(dir, 'crash-takeover.sqlite');
    const crashedOwnerId =
      'desktop-main:global-materials:999999:11111111-1111-4111-8111-111111111111';
    const restartedOwnerId =
      'desktop-main:global-materials:888888:22222222-2222-4222-8222-222222222222';
    const a = BetterSqliteAdapter.open(dbPath);
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, FIXED_NOW()));
      const fenceA = OwnerFence.acquire(a, {
        ownerId: crashedOwnerId,
        leaseDurationMs: DEFAULT_SINGLE_INSTANCE_LEASE_MS,
        now: FIXED_NOW,
      });
      expect(fenceA.lease.epoch).toBe(1);
      expect(fenceA.leaseDurationMs).toBe(DEFAULT_SINGLE_INSTANCE_LEASE_MS);
    } finally {
      // Simulate SIGKILL / hard crash: close without relinquish().
      await a.close();
    }

    const b = BetterSqliteAdapter.open(dbPath);
    try {
      // Only 5s later (well within 24h lease), dead PID owner must be taken over immediately.
      const fenceB = OwnerFence.acquire(b, {
        ownerId: restartedOwnerId,
        leaseDurationMs: DEFAULT_SINGLE_INSTANCE_LEASE_MS,
        now: () => FIXED_NOW() + 5_000,
        isProcessAlive: (pid) => pid === 888888,
      });
      expect(fenceB.lease.epoch).toBe(2);
      expect(fenceB.lease.ownerId).toBe(restartedOwnerId);
    } finally {
      await b.close();
    }

    // End-to-end openClosurePiStorage with a real exited child process PID (default OS probe).
    const exitedChild = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    expect(typeof exitedChild.pid).toBe('number');
    const deadPid = exitedChild.pid!;
    const realDbPath = dbPathIn(dir, 'crash-takeover-real-pid.sqlite');
    const first = await openClosurePiStorage({
      dbPath: realDbPath,
      openMode: 'create',
      ownerId: `desktop-main:global-materials:${deadPid}:33333333-3333-4333-8333-333333333333`,
      now: FIXED_NOW,
    });
    await first.adapter.close(); // no relinquish()

    const restarted = await openClosurePiStorage({
      dbPath: realDbPath,
      openMode: 'existing-only',
      ownerId: `desktop-main:global-materials:${process.pid}:44444444-4444-4444-8444-444444444444`,
      now: () => FIXED_NOW() + 5_000,
    });
    try {
      expect(restarted.fence.lease.epoch).toBe(2);
    } finally {
      await restarted.adapter.close();
    }
  });

  it('still rejects concurrent live multi-instance owner with OwnerRejectedError(owner-conflict)', async () => {
    const dbPath = dbPathIn(dir, 'live-conflict.sqlite');
    const liveOwnerA = `desktop-main:global-materials:${process.pid}:55555555-5555-4555-8555-555555555555`;
    const liveOwnerB = `desktop-main:global-materials:${process.pid}:66666666-6666-4666-8666-666666666666`;
    const first = await openClosurePiStorage({
      dbPath,
      openMode: 'create',
      ownerId: liveOwnerA,
      now: FIXED_NOW,
    });
    try {
      // Real OS probe sees process.pid is alive -> must reject concurrent second instance.
      await expect(
        openClosurePiStorage({
          dbPath,
          openMode: 'existing-only',
          ownerId: liveOwnerB,
          now: () => FIXED_NOW() + 5_000,
        }),
      ).rejects.toMatchObject({ name: 'ClosurePiStorageOpenError', reason: 'owner-conflict' });

      // Foreign live PID (mocked alive) also throws OwnerRejectedError.
      const foreignConn = BetterSqliteAdapter.open(dbPath);
      try {
        expect(() =>
          OwnerFence.acquire(foreignConn, {
            ownerId: 'desktop-main:global-materials:777777:77777777-7777-4777-8777-777777777777',
            leaseDurationMs: DEFAULT_SINGLE_INSTANCE_LEASE_MS,
            now: () => FIXED_NOW() + 5_000,
            isProcessAlive: () => true,
          }),
        ).toThrow(OwnerRejectedError);
      } finally {
        await foreignConn.close();
      }
    } finally {
      await first.adapter.close();
    }
  });
});
