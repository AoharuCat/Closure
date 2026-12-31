import { afterAll, describe, expect, it } from 'vitest';
import {
  CodeModeLayerError,
  applyClosureCodeModeSchema,
  openClosureCodeModeLayer,
  readCodeModeRun,
  runCodeModeScript,
} from '@closure/pi-runtime-host/runtime/codeMode';
import type { CodeModeRunFinalRecord, CodeModeRunStartRecord } from '@closure/pi-runtime-host/runtime/codeMode';
import {
  CODEMODE_TEST_ACTOR,
  CODEMODE_TEST_PROJECT,
  dbPathIn,
  makeTempDir,
  nextCallId,
  openCodeModeTestDb,
  rmBestEffort,
  seedTools,
} from './codeModeFixture';

// ── MR-5 leaf C·其一：closure_codemode 持久层契约（生命周期 / run-key 唯一
// 性与跨项目隔离 / store 版本语义与预算 / retention purge / 进程重启持久性）。
// 直连 layer 的用例走真 adapter + 真 schema；带脚本的用例走真 QuickJS worker
// （smoke 基线同源）——持久层事实必须由真实落库行证明，不证 mock 复述。 ──

const dir = makeTempDir('codemode-leafc-store-');
afterAll(() => rmBestEffort(dir));

/** 第二项目路径（同 adapter 双 layer 的隔离负控）。 */
const PROJECT_B = 'C:/mr5-codemode-test-project-b';

function runStart(runKey: string, projectPath = CODEMODE_TEST_PROJECT): CodeModeRunStartRecord {
  return {
    runKey,
    conversationId: 'conv-leafc-layer',
    callId: runKey,
    projectPath,
    actor: CODEMODE_TEST_ACTOR,
    scriptDigest: `digest-${runKey}`,
    scriptVersion: 'leafc-1',
    scriptSource: 'return 1',
    bindingJson: '{}',
    budgetsJson: '{}',
  };
}

const runFinal = (): CodeModeRunFinalRecord => ({
  status: 'completed',
  resultKind: 'value',
  outputTruncatedBytes: 0,
});

/** 只用 store/load 的脚本 run（免批准面；seedTools 恒定登记 store/load）。 */
async function runStoreScript(
  script: string,
  db: ReturnType<typeof openCodeModeTestDb>,
  options: { budgets?: Record<string, number>; callId?: string } = {},
) {
  seedTools(db, []);
  return runCodeModeScript({
    services: db.services,
    layer: db.layer,
    conversationId: db.sessionId,
    callId: options.callId ?? nextCallId(),
    projectPath: CODEMODE_TEST_PROJECT,
    actor: CODEMODE_TEST_ACTOR,
    script,
    scriptVersion: 'leafc-1',
    ...(options.budgets === undefined ? {} : { budgets: options.budgets }),
  });
}

describe('codemode store/audit persistence layer (leaf C)', () => {
  it('layer lifecycle: schema idempotent; begin→running; finalize→completed; terminal re-entry is a typed run-completed conflict', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'lifecycle.sqlite') });
    try {
      // schema 幂等：open 已 apply 一次，再连 apply 两次零损（独立版本线自记）。
      expect(() =>
        db.adapter.transactionSync((tx) => applyClosureCodeModeSchema(tx, Date.now())),
      ).not.toThrow();
      expect(() =>
        db.adapter.transactionSync((tx) => applyClosureCodeModeSchema(tx, Date.now())),
      ).not.toThrow();

      const layer = db.layer;
      layer.beginRun(runStart('rk-life-1'));
      expect(layer.readRun('rk-life-1')?.status).toBe('running');
      // running 重入 = typed in-flight 冲突（不静默续跑）。
      try {
        layer.beginRun(runStart('rk-life-1'));
        expect.unreachable('beginRun on a running run must conflict');
      } catch (error) {
        expect(error).toBeInstanceOf(CodeModeLayerError);
        expect((error as CodeModeLayerError).reason).toBe('run-in-flight');
      }

      layer.finalizeRun('rk-life-1', runFinal());
      const done = layer.readRun('rk-life-1');
      expect(done?.status).toBe('completed');
      expect(done?.ended_at_ms).not.toBeNull();
      expect(done?.result_kind).toBe('value');

      // 二次 finalizeRun = typed run-completed 冲突（终态行不可再写；模块修复
      // 后与 beginRun 终态纪律一致——迟到写者不得误以为落了自己的事实）。
      try {
        layer.finalizeRun('rk-life-1', runFinal());
        expect.unreachable('finalizeRun on a terminal run must conflict');
      } catch (error) {
        expect(error).toBeInstanceOf(CodeModeLayerError);
        expect((error as CodeModeLayerError).reason).toBe('run-completed');
      }
      expect(layer.readRun('rk-life-1')?.status).toBe('completed');

      // terminal 后同键 begin = run-completed（绝不静默重跑；新作者重试=新键）。
      try {
        layer.beginRun(runStart('rk-life-1'));
        expect.unreachable('beginRun on a terminal run must conflict');
      } catch (error) {
        expect(error).toBeInstanceOf(CodeModeLayerError);
        expect((error as CodeModeLayerError).reason).toBe('run-completed');
        expect((error as CodeModeLayerError).message).toContain('completed');
      }
    } finally {
      await db.close();
    }
  }, 20_000);

  it('run-key isolation: store rows are per-project, but the runs table PK is run_key alone (cross-project same-key begin conflicts)', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'isolation.sqlite') });
    const layerB = openClosureCodeModeLayer({ adapter: db.adapter, projectPath: PROJECT_B });
    try {
      // store 行主键 (project_path, run_key, key)：同 runKey 跨项目互不可见。
      const a1 = db.layer.writeStoreEntry('rk-iso', 'k', '"A"', 3_600_000);
      expect(a1?.version).toBe(1);
      expect(layerB.readStoreEntry('rk-iso', 'k')).toBeUndefined();
      const b1 = layerB.writeStoreEntry('rk-iso', 'k', '"B"', 3_600_000);
      expect(b1?.version).toBe(1);
      expect(db.layer.readStoreEntry('rk-iso', 'k')?.valueJson).toBe('"A"');
      expect(layerB.readStoreEntry('rk-iso', 'k')?.valueJson).toBe('"B"');
      expect(db.layer.countStoreChars('rk-iso')).toBe(3);
      expect(layerB.countStoreChars('rk-iso')).toBe(3);

      // runs 表 PK = run_key 单列：同键跨项目 begin 直接撞既有行（in-flight
      // 冲突）——不存在 per-project run 命名空间，runKey 必须库内唯一。
      db.layer.beginRun(runStart('rk-iso-run'));
      try {
        layerB.beginRun(runStart('rk-iso-run', PROJECT_B));
        expect.unreachable('same runKey across projects must conflict on the runs PK');
      } catch (error) {
        expect(error).toBeInstanceOf(CodeModeLayerError);
        expect((error as CodeModeLayerError).reason).toBe('run-in-flight');
      }
      // B 侧冲突未覆盖 A 的原行（事务回滚，project_path 仍是 A 的）。
      expect(db.layer.readRun('rk-iso-run')?.project_path).toBe(CODEMODE_TEST_PROJECT);
    } finally {
      await db.close();
    }
  }, 20_000);

  it('store semantics via a real run: upsert version+1, digest changes, load returns latest, count reflects current values only', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'versions.sqlite') });
    try {
      const script =
        'const r1 = await tools.store_value({ key: "k1", value: "aaa" });\n' +
        'const r2 = await tools.store_value({ key: "k1", value: "bbbbbbbb" });\n' +
        'const l = await tools.load_value({ key: "k1" });\n' +
        'return { r1, r2, l };';
      const result = await runStoreScript(script, db);
      expect(result.status).toBe('completed');
      const value = result.value as {
        r1: { version: number; digest: string; chars: number };
        r2: { version: number; digest: string; chars: number };
        l: { found: boolean; key: string; version: number; digest: string; value: string };
      };
      expect(value.r1.version).toBe(1);
      expect(value.r1.chars).toBe(5);
      expect(value.r2.version).toBe(2);
      expect(value.r2.chars).toBe(10);
      expect(value.r2.digest === value.r1.digest).toBe(false);
      expect(value.l).toMatchObject({
        found: true,
        key: 'k1',
        version: 2,
        digest: value.r2.digest,
        value: 'bbbbbbbb',
      });
      // 宿主行 = 最新版本；count 只算当前值（历史累计会是 15，当前是 10）。
      const entry = db.layer.readStoreEntry(result.runKey, 'k1');
      expect(entry?.version).toBe(2);
      expect(entry?.digest).toBe(value.r2.digest);
      expect(db.layer.countStoreChars(result.runKey)).toBe(10);
    } finally {
      await db.close();
    }
  }, 60_000);

  it('store budgets: oversized single value refuses with store-value, total overflow with store-total; refusals are audited and write zero rows', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'budgets.sqlite') });
    try {
      const script =
        'let e1 = "";\n' +
        'try { await tools.store_value({ key: "big", value: "x".repeat(80) }); } catch (e) { e1 = String(e); }\n' +
        'await tools.store_value({ key: "s1", value: "y".repeat(62) });\n' +
        'await tools.store_value({ key: "s2", value: "w".repeat(62) });\n' +
        'let e2 = "";\n' +
        'try { await tools.store_value({ key: "s3", value: "v".repeat(10) }); } catch (e) { e2 = String(e); }\n' +
        'return { e1, e2 };';
      const result = await runStoreScript(script, db, {
        budgets: { storeValueMaxChars: 64, storeTotalChars: 128 },
      });
      expect(result.status).toBe('completed');
      const value = result.value as { e1: string; e2: string };
      // 宿主签发的 refusal 文案携带 budget kind（脚本可见 Error 面）。
      expect(value.e1).toContain('store-value');
      expect(value.e2).toContain('store-total');
      // 拒绝 = pre-dispatch：零行落库，但审计如实记 refused（dispatched=0）。
      expect(db.layer.readStoreEntry(result.runKey, 'big')).toBeUndefined();
      expect(db.layer.readStoreEntry(result.runKey, 's3')).toBeUndefined();
      expect(db.layer.readStoreEntry(result.runKey, 's1')?.version).toBe(1);
      expect(db.layer.readStoreEntry(result.runKey, 's2')?.version).toBe(1);
      expect(db.layer.countStoreChars(result.runKey)).toBe(128);
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits.map((row) => `${row.name}:${row.status}`)).toEqual([
        'store_value:refused',
        'store_value:confirmed',
        'store_value:confirmed',
        'store_value:refused',
      ]);
      expect(
        audits.filter((row) => row.status === 'refused').every((row) => row.dispatched === 0),
      ).toBe(true);
    } finally {
      await db.close();
    }
  }, 60_000);

  it('retention purge: expired rows go, fresh rows stay, and any unknown leaf audit shields the whole run until it settles', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'purge.sqlite') });
    const layer = db.layer;
    try {
      const t0 = Date.now();
      layer.writeStoreEntry('rk-purge-a', 'eph', '"x"', 1); // t0+1 即过期
      layer.writeStoreEntry('rk-purge-a', 'fresh', '"y"', 3_600_000); // 长存
      // rk-purge-b：过期行 + 一条 unknown leaf 审计 → 整 run 数据不得随清理删除。
      layer.writeStoreEntry('rk-purge-b', 'k', '"z"', 1);
      layer.startLeafAudit({
        runKey: 'rk-purge-b',
        ordinal: 1,
        occurrenceKey: 'codemode|rk-purge-b|bb160000|1',
        leafKind: 'tool',
        name: 'stuck',
        targetJson: '{}',
        startedAtMs: t0,
      });
      layer.settleLeafAudit('rk-purge-b', 1, {
        status: 'unknown',
        dispatched: true,
        resultTruncated: false,
        late: false,
        settledAtMs: t0,
      });

      // 实际契约（layer.purgeExpiredStore）：仅删「已过期 且 所在 run 无任何
      // unknown 状态 leaf 审计」的行，按 run 整批删除，返回删除行数。
      const purged = layer.purgeExpiredStore(Date.now() + 10);
      expect(purged).toBe(1); // 只删了 rk-purge-a 的过期行
      expect(layer.readStoreEntry('rk-purge-a', 'eph')).toBeUndefined();
      expect(layer.readStoreEntry('rk-purge-a', 'fresh')).toBeDefined();
      expect(layer.readStoreEntry('rk-purge-b', 'k')).toBeDefined(); // unknown 保护

      // unknown 结清（迟到事实到达）后，同批过期行才可清。
      layer.settleLeafAudit('rk-purge-b', 1, {
        status: 'confirmed',
        dispatched: true,
        resultTruncated: false,
        late: true,
        settledAtMs: Date.now(),
      });
      const purged2 = layer.purgeExpiredStore(Date.now() + 10);
      expect(purged2).toBe(1);
      expect(layer.readStoreEntry('rk-purge-b', 'k')).toBeUndefined();
    } finally {
      await db.close();
    }
  }, 20_000);

  it('durable reopen: run/store/audit facts survive adapter close+reopen on the same DB file; store rows are run-scoped for loads', async () => {
    const dbPath = dbPathIn(dir, 'reopen.sqlite');
    const callId1 = nextCallId('reopen');
    const db1 = openCodeModeTestDb({ dbPath });
    let runKey1: string;
    try {
      const result = await runStoreScript(
        'await tools.store_value({ key: "k1", value: { a: 1 } });\nreturn "stored";',
        db1,
        { callId: callId1 },
      );
      expect(result.status).toBe('completed');
      expect(result.value).toBe('stored');
      runKey1 = result.runKey;
    } finally {
      await db1.close();
    }

    // 进程「重启」：全新 adapter + layer 打开同一 DB 文件，全部事实仍在。
    const db2 = openCodeModeTestDb({ dbPath });
    try {
      expect(readCodeModeRun(db2.layer, db2.sessionId, callId1)?.status).toBe('completed');
      expect(db2.layer.readRun(runKey1)?.status).toBe('completed');
      const entry = db2.layer.readStoreEntry(runKey1, 'k1');
      expect(entry?.version).toBe(1);
      expect(JSON.parse(entry!.valueJson)).toEqual({ a: 1 });
      expect(db2.layer.listLeafAudits(runKey1).map((row) => row.name)).toEqual(['store_value']);

      // 新 run（不同 callId）load k1 → run 作用域：上一 run 的行不可见。
      const result2 = await runStoreScript('return await tools.load_value({ key: "k1" });', db2);
      expect(result2.status).toBe('completed');
      expect(result2.value).toEqual({ found: false, key: 'k1' });
      // 旧 run 行未被新 run 触碰。
      expect(db2.layer.readStoreEntry(runKey1, 'k1')?.version).toBe(1);
    } finally {
      await db2.close();
    }
  }, 60_000);
});
