import { existsSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { OwnerFence, OwnerRejectedError } from '@closure/pi-runtime-host/runtime/piDurable/ownerFence';
import {
  ModelAdmissionDeniedError,
  PiGatewayServices,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';

// ── MR-3 D1 S-04（E-D02）：owner fence 真实两进程 child runner ──
//
// 本文件由 test/piDurable/freshProcess.test.ts（父）经 `spawn(electron.exe,
// vitest.mjs run …)` 独立真实进程驱动：FRESH_CHILD_DB / FRESH_CHILD_MODE /
// FRESH_CHILD_OUT 三环境变量缺一即整文件 skip（正常全量套件静默跳过）。child 只
// 执行场景并把观察（成功/被拒 + 精确 error name/reason/epoch）写进 FRESH_CHILD_OUT
// JSON 后正常退出——**断言全在父侧**（父同时以自己的连接复查 DB，mirror
// durableGatewayFreshProcessChild.test.ts 模式）。
//
// 与 ownerFence.test.ts 的分工：那边是单进程两连接（CAS 状态在 DB 行不在进程内存）
// 的进程内等价；本族补真实 OS 进程证据——child 进程 boot 后经 DB 行观察同样的
// CAS/fence/latch 状态，证明协议不依赖任何进程内共享内存。
//
// 模式：
// - conflict：lease 有效期内第二进程 acquire → 预期 typed OwnerRejectedError
//   （owner-conflict；零写）。
// - takeover：lease 过期后第二进程接棒（epoch 2）→ 新 owner 写路径正常 →
//   登记旧 owner 迟到事实（observation only）→ 之后新 owner 继续派发/写不受影响。
// - latch：完整 runtime 内 latchAdmission（fail-closed 持久行）后优雅退出——
//   父进程全新 runtime（takeover 接棒）水合同一行仍拒绝准入。

const MODE = process.env.FRESH_CHILD_MODE ?? '';
const DB = process.env.FRESH_CHILD_DB ?? '';
const OUT = process.env.FRESH_CHILD_OUT ?? '';
const PHASE_OUT = process.env.FRESH_CHILD_PHASE_OUT;

function recordPhase(phase: string): void {
  if (DB && OUT && PHASE_OUT) {
    writeFileSync(
      PHASE_OUT,
      JSON.stringify({ pid: process.pid, mode: MODE, phase, atMs: Date.now() }) + '\n',
      { flag: 'a' },
    );
  }
}
// Emitted only after real fixture imports finish; absence is not a dispatch receipt.
recordPhase('fixture-module-loaded');

const PARENT_OWNER = 'fp-parent-a';
const CHILD_OWNER = 'fp-child-b';
const CHILD_LATCH_OWNER = 'fp-child-latch';
const LATCH_REASON = 'fresh-process critical save failure (child latched)';
const LATE_NOTE = 'late-usage-receipt-from-stale-owner';

interface OwnerRow {
  owner_id: string;
  owner_epoch: number;
  lease_expires_at_ms: number;
}

function readOwnerRow(adapter: BetterSqliteAdapter): OwnerRow | undefined {
  return adapter.transactionSync((tx) =>
    tx.getSync<OwnerRow>(
      'SELECT owner_id, owner_epoch, lease_expires_at_ms FROM closure_pi_owner WHERE singleton = 1',
    ),
  );
}

function writeResult(result: Record<string, unknown>): void {
  writeFileSync(OUT, JSON.stringify(result), 'utf-8');
  recordPhase('result-written');
  expect(existsSync(OUT)).toBe(true);
}

const fauxCarrier = {
  conversationId: 'fp-conv',
  task: 'fp-task',
  phase: 'generation',
  model: { provider: 'faux', modelId: 'faux-1' },
} as const;

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : String(error);
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

describe.skipIf(!DB || !OUT)('pi-durable fresh-process child runner (S-04)', () => {
  it('执行场景并把观察 JSON 写到 FRESH_CHILD_OUT（断言全在父侧）', async () => {
    recordPhase('scenario-entered');
    if (MODE === 'conflict') {
      recordPhase('conflict-opening');
      const b = BetterSqliteAdapter.open(DB);
      try {
        let acquireRejected = false;
        let errorName = '';
        let reason = '';
        let detail: unknown = null;
        let unexpectedAcquireSucceeded = false;
        try {
          OwnerFence.acquire(b, { ownerId: CHILD_OWNER, leaseDurationMs: 60_000, now: Date.now });
          unexpectedAcquireSucceeded = true;
        } catch (error) {
          acquireRejected = true;
          if (error instanceof OwnerRejectedError) {
            errorName = error.name;
            reason = error.reason;
            detail = error.detail;
          } else {
            errorName = `${errorNameOf(error)}: ${errorMessageOf(error)}`;
          }
        }
        // 被拒后只读观察 owner 行（无 guard 裸连接上的短读事务），随后退出。
        writeResult({
          mode: MODE,
          pid: process.pid,
          acquireRejected,
          errorName,
          reason,
          detail,
          unexpectedAcquireSucceeded,
          ownerRowAfter: readOwnerRow(b),
        });
      } finally {
        await b.close();
      }
      return;
    }

    if (MODE === 'takeover') {
      recordPhase('takeover-opening');
      const b = BetterSqliteAdapter.open(DB);
      try {
        const fence = OwnerFence.acquire(b, {
          ownerId: CHILD_OWNER,
          leaseDurationMs: 60_000,
          now: Date.now,
          recordLateObservation: (tx, fromOwnerId, note) => {
            tx.runSync(
              `INSERT INTO closure_pi_boundary (conversation_id, kind, action, reason, decided_at_ms)
               VALUES ('fp-takeover', 'late-fact', 'hold', ?, ?)`,
              `${fromOwnerId}:${note}`,
              Date.now(),
            );
          },
        });
        b.setTransactionHooks({ fenceGuard: (tx) => fence.guard(tx) });
        // 新 owner 写路径正常（guard 通过）。
        let childWrite1 = false;
        let childWrite1Error = '';
        try {
          b.transactionSync((tx) => {
            tx.runSync(
              `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms)
               VALUES ('fp-takeover', 'child-write-1', 'proceed', ?)`,
              Date.now(),
            );
          });
          childWrite1 = true;
        } catch (error) {
          childWrite1Error = `${errorNameOf(error)}: ${errorMessageOf(error)}`;
        }
        // 旧 owner（父进程）的迟到事实：仅 observation 注记，不取得执行 lease。
        const lateObservationRegistered = fence.registerLateObservation(b, PARENT_OWNER, LATE_NOTE);
        // observation 登记之后：新 owner 的派发/写继续不受影响。
        // G1-I01：conversation authority 是已提交的宿主资格行（父进程以 actor
        // 'fp-parent-actor' 签发）——资格身份独立于 owner epoch，跨进程接棒后
        // 同 attribution 的 attempt 准入照常（wrong-actor 会拒，见 authority.test.ts）。
        const services = new PiGatewayServices(b, { actor: 'fp-parent-actor' });
        let attemptAdmitted = false;
        let attemptId = '';
        let admissionError = '';
        try {
          const admission = services.beginModelAttempt(fauxCarrier);
          attemptAdmitted = true;
          attemptId = admission.attemptId;
        } catch (error) {
          admissionError = `${errorNameOf(error)}: ${errorMessageOf(error)}`;
        }
        let childWrite2 = false;
        let childWrite2Error = '';
        try {
          b.transactionSync((tx) => {
            tx.runSync(
              `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms)
               VALUES ('fp-takeover', 'child-write-2', 'proceed', ?)`,
              Date.now(),
            );
          });
          childWrite2 = true;
        } catch (error) {
          childWrite2Error = `${errorNameOf(error)}: ${errorMessageOf(error)}`;
        }
        writeResult({
          mode: MODE,
          pid: process.pid,
          acquired: true,
          epoch: fence.lease.epoch,
          ownerId: fence.lease.ownerId,
          childWrite1,
          childWrite1Error,
          lateObservationRegistered,
          attemptAdmitted,
          attemptId,
          admissionError,
          childWrite2,
          childWrite2Error,
          ownerRowAfter: readOwnerRow(b),
        });
      } finally {
        await b.close();
      }
      return;
    }

    if (MODE === 'latch') {
      recordPhase('latch-importing');
      const [
        { openClosurePiDurableRuntime },
        { NO_RETRY_NO_COMPACTION, makeFauxModels },
        { BACKGROUND_CONTEXT },
      ] = await Promise.all([
        import('@closure/pi-runtime-host/runtime/piDurable/factory'),
        import('./piDurableFixture'),
        import('@earendil-works/chord/context'),
      ]);
      recordPhase('latch-imports-ready');
      const { models } = makeFauxModels();
      // 短 lease（200ms）：child 退出后父进程以不同 ownerId 开库走 takeover 接棒，
      // 证明 fail-closed latch 行跨进程（乃至跨 owner 更替）仍生效。
      const runtime = await openClosurePiDurableRuntime({
        dbPath: DB,
        openMode: 'create',
        ownerId: CHILD_LATCH_OWNER,
        leaseDurationMs: 200,
        actor: 'fp-child-actor',
        models,
        settings: { ...NO_RETRY_NO_COMPACTION },
        context: BACKGROUND_CONTEXT,
      });
      recordPhase('latch-runtime-open');
      const epochAtOpen = runtime.owner.lease.epoch;
      runtime.services.latchAdmission(LATCH_REASON);
      recordPhase('latch-applied');
      const latched = runtime.services.isLatched();
      let deniedInChild = false;
      let deniedMessage = '';
      try {
        runtime.services.beginModelAttempt(fauxCarrier);
      } catch (error) {
        deniedInChild = error instanceof ModelAdmissionDeniedError;
        deniedMessage = errorMessageOf(error);
      }
      await runtime.close();
      recordPhase('latch-runtime-closed');
      writeResult({
        mode: MODE,
        pid: process.pid,
        opened: true,
        epochAtOpen,
        latched,
        latchReason: LATCH_REASON,
        deniedInChild,
        deniedMessage,
        closed: true,
      });
      return;
    }

    throw new Error(`unknown FRESH_CHILD_MODE: ${MODE}`);
  });
});
