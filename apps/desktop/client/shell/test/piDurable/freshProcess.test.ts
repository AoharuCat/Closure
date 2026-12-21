import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  BetterSqliteAdapter,
  FenceViolationError,
  ModelAdmissionDeniedError,
  OwnerFence,
  PiGatewayServices,
  applyClosurePiHostSchema,
  openClosurePiDurableRuntime,
} from '../../main/runtime/piDurable';
import {
  NO_RETRY_NO_COMPACTION,
  dbPathIn,
  makeFauxModels,
  makeTempDir,
  rmBestEffort,
} from './piDurableFixture';

// ── MR-3 D1 S-04（E-D02）：owner fence / takeover / fail-closed latch 的真实两进程证据 ──
//
// ownerFence.test.ts 覆盖单进程两连接（g1 矩阵 S-04 行的进程内等价：CAS/fence 状态
// 在 DB 行，不在进程内存）；本文件补矩阵要求的真实独立进程：父测试 spawn
// electron.exe（ELECTRON_RUN_AS_NODE）+ vitest.mjs 运行 freshProcessChild.test.ts
// （真第二 OS 进程），child 把观察写 JSON 后正常退出，父在 **child 结果 JSON + 自己
// 的 DB 复查** 双面断言。与 ownerFence.test.ts 互补不重复：那边断 CAS/续约/降级/重开
// 语义；这边断跨进程语义——① lease 有效期内第二进程 typed 拒（零写）；② lease 过期
// 后第二进程 takeover（epoch 严格递增），旧 owner 一切写路径（含 settleModelAttempt
// 迟到账）fence 拒零落盘，迟到事实仅经新 owner 登记为有来源 observation、不授予执行
// lease，新 owner 后续派发/写不受影响；③ 子进程闩上的 fail-closed latch 行跨进程
// （乃至跨 owner 接棒）水合仍拒绝准入（E-D09）。
//
// ABI 门：better-sqlite3 按 Electron ABI136 构建——父与子都必须经 Electron 二进制
// 跑（父命令形态见 D1 dispatch；child 由本文件 spawn 同一 electron.exe）。临时库一律
// makeTempDir(os.tmpdir())；child 结果 JSON 落本 worker 私有输出目录
// `.trellis/.runtime/mr3-d1-20261003/leaf-freshprocess/`。每用例恰好一个 child（vitest
// boot 数秒），串行 + spawnSync timeout 20s（包级 testTimeout 30s 内预算）。

const pkgDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const repoRoot = path.resolve(pkgDir, '..', '..', '..', '..');
const vitestCli = path.join(pkgDir, 'node_modules', 'vitest', 'vitest.mjs');
const CHILD_FILE = 'test/piDurable/freshProcessChild.test.ts';
const OUT_DIR = path.join(repoRoot, '.trellis', '.runtime', 'mr3-d1-20261003', 'leaf-freshprocess');

const PARENT_OWNER = 'fp-parent-a';
const CHILD_OWNER = 'fp-child-b';
const PARENT_LATCH_OWNER = 'fp-parent-latch';
const LATE_NOTE = 'late-usage-receipt-from-stale-owner';
const CHILD_LATCH_REASON = 'fresh-process critical save failure (child latched)';

/** 父运行形态即 Electron-as-Node（process.execPath = electron.exe）；留 .pnpm 兜底。 */
function resolveElectronExe(): string | undefined {
  if (process.env.ELECTRON_RUN_AS_NODE === '1' && /electron/i.test(process.execPath)) {
    return process.execPath;
  }
  const pnpmDir = path.join(repoRoot, 'node_modules', '.pnpm');
  try {
    const hit = readdirSync(pnpmDir).find((name) => {
      if (!/^electron@/.test(name)) return false;
      const exe = path.join(pnpmDir, name, 'node_modules', 'electron', 'dist', 'electron.exe');
      return existsSync(exe) ? exe : false;
    });
    return hit === undefined
      ? undefined
      : path.join(pnpmDir, hit, 'node_modules', 'electron', 'dist', 'electron.exe');
  } catch {
    return undefined;
  }
}

interface ConflictResult {
  pid: number;
  acquireRejected: boolean;
  errorName: string;
  reason: string;
  detail: { currentOwnerId: string; leaseExpiresAtMs: number } | null;
  unexpectedAcquireSucceeded: boolean;
  ownerRowAfter: { owner_id: string; owner_epoch: number } | null;
}

interface TakeoverResult {
  pid: number;
  acquired: boolean;
  epoch: number;
  ownerId: string;
  childWrite1: boolean;
  childWrite1Error: string;
  lateObservationRegistered: boolean;
  attemptAdmitted: boolean;
  attemptId: string;
  admissionError: string;
  childWrite2: boolean;
  childWrite2Error: string;
  ownerRowAfter: { owner_id: string; owner_epoch: number } | null;
}

interface LatchResult {
  pid: number;
  opened: boolean;
  epochAtOpen: number;
  latched: boolean;
  latchReason: string;
  deniedInChild: boolean;
  deniedMessage: string;
  closed: boolean;
}

function runChild(mode: 'conflict' | 'takeover' | 'latch', dbPath: string): unknown {
  const exe = resolveElectronExe();
  expect(exe, 'electron.exe not resolvable (parent must run via Electron-as-Node)').toBeTruthy();
  const outPath = path.join(OUT_DIR, `child-${process.pid}-${mode}.json`);
  const phasePath = `${outPath}.phases.jsonl`;
  rmSync(outPath, { force: true });
  rmSync(phasePath, { force: true });
  const spawned = spawnSync(
    exe!,
    [
      vitestCli,
      'run',
      CHILD_FILE,
      '--pool=forks',
      '--maxWorkers=1',
      ...(process.env.CLOSURE_PI_TEST_CONFIG
        ? ['--config', process.env.CLOSURE_PI_TEST_CONFIG]
        : []),
    ],
    {
      cwd: pkgDir,
      encoding: 'utf-8',
      timeout: 60_000,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        VITEST_MAX_WORKERS: '1',
        CLOSURE_TEST_LANE: 'heavy',
        FRESH_CHILD_DB: dbPath,
        FRESH_CHILD_MODE: mode,
        FRESH_CHILD_OUT: outPath,
        FRESH_CHILD_PHASE_OUT: phasePath,
      },
    },
  );
  if (spawned.error !== undefined || spawned.status !== 0 || !existsSync(outPath)) {
    const tail = (spawned.stdout ?? '').split('\n').slice(-40).join('\n').slice(-8000);
    const errTail = (spawned.stderr ?? '').split('\n').slice(-20).join('\n').slice(-6000);
    const phaseTail = existsSync(phasePath)
      ? readFileSync(phasePath, 'utf-8').slice(-6000)
      : '(no fixture phase recorded)';
    const failure = spawned.error as
      | (Error & { code?: string; errno?: number; syscall?: string })
      | undefined;
    throw new Error(
      `fresh-process child (${mode}) failed: runnerPid=${spawned.pid} status=${spawned.status} signal=${spawned.signal} ` +
        `spawnError=${JSON.stringify(
          failure
            ? {
                name: failure.name,
                code: failure.code,
                errno: failure.errno,
                syscall: failure.syscall,
                message: failure.message,
              }
            : null,
        )}\n` +
        `fixture phases:\n${phaseTail}\nstdout tail:\n${tail}\nstderr tail:\n${errTail}`,
    );
  }
  const result = JSON.parse(readFileSync(outPath, 'utf-8')) as { pid: number };
  const phases = readFileSync(phasePath, 'utf-8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { pid: number; mode: string; phase: string });
  expect(phases[0]).toMatchObject({ pid: result.pid, mode, phase: 'fixture-module-loaded' });
  expect(phases.every((phase) => phase.pid === result.pid && phase.mode === mode)).toBe(true);
  expect(phases.map((phase) => phase.phase)).toEqual([
    'fixture-module-loaded',
    'scenario-entered',
    ...(mode === 'latch'
      ? [
          'latch-importing',
          'latch-imports-ready',
          'latch-runtime-open',
          'latch-applied',
          'latch-runtime-closed',
        ]
      : [`${mode}-opening`]),
    'result-written',
  ]);
  return result;
}

const dir = makeTempDir('pi-durable-freshprocess-');
afterAll(() => rmBestEffort(dir));

function openParentStore(
  dbPath: string,
  leaseDurationMs: number,
): { adapter: BetterSqliteAdapter; fence: OwnerFence } {
  const adapter = BetterSqliteAdapter.open(dbPath);
  adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, Date.now()));
  const fence = OwnerFence.acquire(adapter, {
    ownerId: PARENT_OWNER,
    leaseDurationMs,
    now: Date.now,
  });
  adapter.setTransactionHooks({ fenceGuard: (tx) => fence.guard(tx) });
  return { adapter, fence };
}

function insertMarker(adapter: BetterSqliteAdapter, kind: string): void {
  adapter.transactionSync((tx) => {
    tx.runSync(
      `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms) VALUES ('fp', ?, 'proceed', ?)`,
      kind,
      Date.now(),
    );
  });
}

describe.skipIf(resolveElectronExe() === undefined)(
  'MR-3 D1 S-04 owner fence — 真实两进程（E-D02）',
  () => {
    it('lease 有效期内：第二真实进程 acquire 被 typed 拒（owner-conflict），owner 行与既有写零变化', async () => {
      mkdirSync(OUT_DIR, { recursive: true });
      const dbPath = dbPathIn(dir, 'conflict.sqlite');
      const { adapter: a } = openParentStore(dbPath, 60_000);
      try {
        insertMarker(a, 'parent-marker');
        const child = runChild('conflict', dbPath) as ConflictResult;

        // child 观察：typed OwnerRejectedError('owner-conflict')，指向父 owner。
        expect(child.pid).not.toBe(process.pid);
        expect(child.acquireRejected).toBe(true);
        expect(child.unexpectedAcquireSucceeded).toBe(false);
        expect(child.errorName).toBe('OwnerRejectedError');
        expect(child.reason).toBe('owner-conflict');
        expect(child.detail?.currentOwnerId).toBe(PARENT_OWNER);
        expect(child.ownerRowAfter).toMatchObject({ owner_id: PARENT_OWNER, owner_epoch: 1 });

        // 父侧复查（自己仍是 owner，guard 通过）：被拒 child 零写。
        const owner = a.transactionSync((tx) =>
          tx.getSync<{ owner_id: string; owner_epoch: number }>(
            'SELECT owner_id, owner_epoch FROM closure_pi_owner WHERE singleton = 1',
          ),
        );
        expect(owner).toMatchObject({ owner_id: PARENT_OWNER, owner_epoch: 1 });
        const rows = a.transactionSync((tx) =>
          tx.getSync<{ n: number }>('SELECT COUNT(*) AS n FROM closure_pi_boundary'),
        );
        expect(Number(rows?.n)).toBe(1);
      } finally {
        await a.close();
      }
    }, 90_000);

    it('lease 过期后：第二真实进程 takeover（epoch 2）；旧 owner 全写路 fence 拒零落盘（含迟到 settle），迟到事实仅 observation，新 owner 后续工作不受影响', async () => {
      mkdirSync(OUT_DIR, { recursive: true });
      const dbPath = dbPathIn(dir, 'takeover.sqlite');
      const { adapter: a, fence } = openParentStore(dbPath, 60_000);
      // 被取代前父进程正常持有服务实例并 admit 一笔 attempt（之后作为迟到事实尝试结算）。
      // G1-I01：attempt 准入同事务裁决 conversation authority——显式签发宿主资格。
      const services = new PiGatewayServices(a, { actor: 'fp-parent-actor' });
      services.authority.setAuthority({
        scope: 'conversation',
        scopeId: 'fp-conv',
        actor: 'fp-parent-actor',
        projectPath: 'fp-test',
      });
      const parentAttempt = services.beginModelAttempt({
        conversationId: 'fp-conv',
        task: 'fp-task',
        phase: 'generation',
        model: { provider: 'faux', modelId: 'faux-1' },
      });
      insertMarker(a, 'parent-marker');
      // 续约为 250ms 短租后放任过期（child vitest boot 数秒 ≫ 250ms）。
      const renewed = OwnerFence.acquire(a, {
        ownerId: PARENT_OWNER,
        leaseDurationMs: 250,
        now: Date.now,
      });
      expect(renewed.lease.epoch).toBe(1);

      const child = runChild('takeover', dbPath) as TakeoverResult;

      // child 观察：过期 lease 接棒，epoch 严格递增到 2；写/登记/派发全正常。
      expect(child.pid).not.toBe(process.pid);
      expect(child.acquired).toBe(true);
      expect(child.epoch).toBe(2);
      expect(child.ownerId).toBe(CHILD_OWNER);
      expect(child.childWrite1).toBe(true);
      expect(child.lateObservationRegistered).toBe(true);
      expect(child.attemptAdmitted).toBe(true);
      expect(child.attemptId).toBeTruthy();
      expect(child.childWrite2).toBe(true);
      expect(child.ownerRowAfter).toMatchObject({ owner_id: CHILD_OWNER, owner_epoch: 2 });

      // 父（旧 owner）侧：迟到 settle 账（settleModelAttempt）在 fence guard 前复核失败。
      let settleFence: FenceViolationError | undefined;
      try {
        services.settleModelAttempt(parentAttempt.attemptId, {
          status: 'settled',
          reason: 'stale-owner-late-settle',
        });
        expect.unreachable('stale owner settle must be fence-rejected');
      } catch (error) {
        if (error instanceof FenceViolationError) settleFence = error;
        else throw error;
      }
      expect(settleFence?.detail).toMatchObject({
        expectedOwnerId: PARENT_OWNER,
        expectedEpoch: 1,
        actualOwnerId: CHILD_OWNER,
        actualEpoch: 2,
      });
      // 旧 owner 直写路同样全拒（fence 失主 = 连接级零写，非按调用方区分）。
      expect(() =>
        a.transactionSync((tx) => {
          tx.runSync(
            `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms) VALUES ('fp', 'stale-write', 'proceed', 0)`,
          );
        }),
      ).toThrow(FenceViolationError);
      await a.close();

      // 父以无 guard 的全新连接复查落盘事实：只有当前 owner 与 observation 留痕。
      const reader = BetterSqliteAdapter.open(dbPath);
      try {
        const owner = reader.transactionSync((tx) =>
          tx.getSync<{ owner_id: string; owner_epoch: number }>(
            'SELECT owner_id, owner_epoch FROM closure_pi_owner WHERE singleton = 1',
          ),
        );
        expect(owner).toMatchObject({ owner_id: CHILD_OWNER, owner_epoch: 2 });
        const boundary = reader.transactionSync((tx) =>
          tx.allSync<{ seq: number; kind: string; action: string; reason: string | null }>(
            'SELECT seq, kind, action, reason FROM closure_pi_boundary ORDER BY seq',
          ),
        );
        expect(boundary.map((row) => row.kind)).toEqual([
          'parent-marker',
          'child-write-1',
          'late-fact',
          'child-write-2',
        ]);
        const late = boundary.find((row) => row.kind === 'late-fact');
        expect(late?.action).toBe('hold');
        expect(late?.reason).toBe(`${PARENT_OWNER}:${LATE_NOTE}`);
        // 迟到事实不进主账：父 attempt 停在 admitted（结算被 fence 拒后原行不变），
        // child attempt 正常 admitted——observation 不等于执行 lease，也不干扰新 owner。
        const attempts = reader.transactionSync((tx) =>
          tx.allSync<{ attempt_id: string; status: string }>(
            'SELECT attempt_id, status FROM closure_pi_attempts ORDER BY rowid',
          ),
        );
        expect(attempts).toHaveLength(2);
        expect(attempts[0]).toMatchObject({
          attempt_id: parentAttempt.attemptId,
          status: 'admitted',
        });
        expect(attempts[1]).toMatchObject({ attempt_id: child.attemptId, status: 'admitted' });
      } finally {
        await reader.close();
      }
    }, 90_000);

    it('跨进程 fail-closed latch（E-D09）：子进程闩上后退出；父全新 runtime 接棒（epoch 2）水合 latch 行，仍拒绝准入且零 attempt 行', async () => {
      mkdirSync(OUT_DIR, { recursive: true });
      const dbPath = dbPathIn(dir, 'latch.sqlite');
      const child = runChild('latch', dbPath) as LatchResult;

      // child 观察：完整 runtime 内闩上、本进程内即拒、优雅关闭退出。
      expect(child.pid).not.toBe(process.pid);
      expect(child.opened).toBe(true);
      expect(child.epochAtOpen).toBe(1);
      expect(child.latched).toBe(true);
      expect(child.latchReason).toBe(CHILD_LATCH_REASON);
      expect(child.deniedInChild).toBe(true);
      expect(child.deniedMessage).toContain('admission-latch');
      expect(child.closed).toBe(true);

      // child 的 200ms lease 早已过期（boot/退出耗时数秒）：父以不同 ownerId 开库
      // 走 takeover 接棒——fail-closed 行不随 owner 更替消失。
      await new Promise((resolve) => setTimeout(resolve, 250));
      const { models } = makeFauxModels();
      const runtime = await openClosurePiDurableRuntime({
        dbPath,
        openMode: 'existing-only',
        ownerId: PARENT_LATCH_OWNER,
        leaseDurationMs: 60_000,
        actor: 'fp-parent-actor',
        models,
        settings: { ...NO_RETRY_NO_COMPACTION },
        context: BACKGROUND_CONTEXT,
      });
      try {
        // Child opened at epoch 1 and cleanly relinquished (epoch -> 2), so parent acquires epoch 3.
        expect(runtime.owner.lease.epoch).toBe(3);
        expect(runtime.owner.lease.ownerId).toBe(PARENT_LATCH_OWNER);
        // 水合的 latch 行：新进程/新 owner 仍 fail-closed。
        expect(runtime.services.isLatched()).toBe(true);
        expect(runtime.services.latchReason()).toBe(CHILD_LATCH_REASON);
        let denied: ModelAdmissionDeniedError | undefined;
        try {
          runtime.services.beginModelAttempt({
            conversationId: 'fp-latch',
            task: 'fp-latch-task',
            phase: 'generation',
            model: { provider: 'faux', modelId: 'faux-1' },
          });
          expect.unreachable('latched admission must deny beginModelAttempt');
        } catch (error) {
          if (error instanceof ModelAdmissionDeniedError) denied = error;
          else throw error;
        }
        expect(denied?.message).toContain(`admission-latch: ${CHILD_LATCH_REASON}`);
        // latch 拒绝零入账（fail-closed：不写 denied 行、零派发）。
        const attempts = await runtime.adapter.all<{ attempt_id: string }>(
          'SELECT attempt_id FROM closure_pi_attempts',
        );
        expect(attempts).toHaveLength(0);
      } finally {
        await runtime.close();
      }
    }, 90_000);
  },
);
