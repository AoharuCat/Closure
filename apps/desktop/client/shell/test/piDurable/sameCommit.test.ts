import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  BetterSqliteAdapter,
  HostFactBuffer,
  applyClosurePiHostSchema,
} from '../../main/runtime/piDurable';
import {
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  openRuntimeFixture,
  rmBestEffort,
  scriptAnswer,
} from './piDurableFixture';

// ── MR-3 D1 S-03：宿主事实与 durable 写同一原子批（一条提交线，无第二 DB/queue）──
//
// 单元层直接驱动 adapter 事务钩子（beforeCommit/onRollback）；e2e 层经完整 runtime
// 提交（admission 绑定与 native submission 同一 commit）。E-D04/E-D10 的 D1 部分。

const dir = makeTempDir('pi-durable-commit-');
afterAll(() => rmBestEffort(dir));

describe('adapter transaction hooks atomicity', () => {
  it('beforeCommit hook failure rolls back the whole batch (native + host facts, zero rows)', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'hooks-reject.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      await a.exec(
        'CREATE TABLE IF NOT EXISTS native_side (id INTEGER PRIMARY KEY, value TEXT) STRICT',
      );
      a.setTransactionHooks({
        beforeCommit: (tx) => {
          tx.runSync(
            `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms) VALUES ('1', 'test', 'proceed', 0)`,
          );
          throw new Error('host-fact-rejected');
        },
      });
      await expect(
        a.transaction(async (tx) => {
          await tx.run('INSERT INTO native_side (value) VALUES (?)', 'native-write');
        }),
      ).rejects.toThrow('host-fact-rejected');
      // 整批零落盘：native 行与宿主事实行都不存在。
      const native = await a.get<{ n: number }>('SELECT COUNT(*) AS n FROM native_side');
      expect(Number(native?.n)).toBe(0);
      const host = await a.get<{ n: number }>('SELECT COUNT(*) AS n FROM closure_pi_boundary');
      expect(Number(host?.n)).toBe(0);
    } finally {
      await a.close();
    }
  });

  it('native callback failure discards staged host facts (no cross-transaction leakage)', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'hooks-discard.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      await a.exec(
        'CREATE TABLE IF NOT EXISTS native_side (id INTEGER PRIMARY KEY, value TEXT) STRICT',
      );
      const facts = new HostFactBuffer();
      a.setTransactionHooks({
        beforeCommit: (tx) => facts.drain(tx),
        onRollback: () => facts.discard(),
      });
      facts.stage(
        `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms) VALUES ('1', 'test', 'proceed', 0)`,
      );
      expect(facts.size).toBe(1);
      await expect(
        a.transaction(async (tx) => {
          await tx.run('INSERT INTO native_side (value) VALUES (?)', 'native-write');
          throw new Error('native-failed');
        }),
      ).rejects.toThrow('native-failed');
      expect(facts.size).toBe(0);
      const native = await a.get<{ n: number }>('SELECT COUNT(*) AS n FROM native_side');
      expect(Number(native?.n)).toBe(0);
      const host = await a.get<{ n: number }>('SELECT COUNT(*) AS n FROM closure_pi_boundary');
      expect(Number(host?.n)).toBe(0);
    } finally {
      await a.close();
    }
  });

  it('happy path: staged host facts commit in the same SQLite transaction as native writes', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'hooks-ok.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      await a.exec(
        'CREATE TABLE IF NOT EXISTS native_side (id INTEGER PRIMARY KEY, value TEXT) STRICT',
      );
      const facts = new HostFactBuffer();
      a.setTransactionHooks({
        beforeCommit: (tx) => facts.drain(tx),
        onRollback: () => facts.discard(),
      });
      facts.stage(
        `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms) VALUES ('1', 'test', 'proceed', 0)`,
      );
      await a.transaction(async (tx) => {
        await tx.run('INSERT INTO native_side (value) VALUES (?)', 'native-write');
      });
      expect(facts.size).toBe(0);
      const native = await a.get<{ n: number }>('SELECT COUNT(*) AS n FROM native_side');
      expect(Number(native?.n)).toBe(1);
      const host = await a.get<{ n: number }>('SELECT COUNT(*) AS n FROM closure_pi_boundary');
      expect(Number(host?.n)).toBe(1);
    } finally {
      await a.close();
    }
  });
});

describe('e2e submission admission binding (D-PORT-02 same-transaction)', () => {
  it('binding row + native submission commit together; idempotent re-delivery; changed payload conflicts with zero writes', async () => {
    const { models, faux } = makeFauxModels();
    const rt = await openRuntimeFixture({ dbPath: dbPathIn(dir, 'e2e.sqlite'), models });
    try {
      const ctx = BACKGROUND_CONTEXT;
      const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(faux) } });
      scriptAnswer(faux, 'hello answer', 'resp-1');
      const submission = await conv.submit(
        { type: 'input', content: 'hello', requestId: 'req-1' },
        ctx,
      );
      await submission.wait(ctx);

      // native submission 行存在（request_id/status 落库；上游 storage 以 JSON 编码
      // 文本存 submission 值，读回解码断言）。
      const subs = await rt.adapter.all<{ id: number; request_id: string | null; status: string }>(
        'SELECT id, request_id, status FROM submissions WHERE conversation_id = ?',
        conv.id,
      );
      expect(subs.length).toBe(1);
      expect(subs[0]?.request_id).toBe('req-1');

      // 宿主绑定行在同一提交线落盘（payload hash = 全载荷 canonical hash）。
      const bindings = await rt.adapter.all<{ request_id: string; payload_hash: string }>(
        'SELECT request_id, payload_hash FROM closure_pi_bindings WHERE conversation_id = ?',
        String(conv.id),
      );
      expect(bindings.length).toBe(1);
      expect(bindings[0]?.request_id).toBe('req-1');
      const committedHash = bindings[0]?.payload_hash;
      expect(committedHash).toBeTruthy();

      // 幂等重投递：同 requestId + 同载荷 → 复用同一 native submission，无新行。
      const again = await conv.submit({ type: 'input', content: 'hello', requestId: 'req-1' }, ctx);
      expect(again.id).toBe(submission.id);
      await again.wait(ctx);
      const subsAfterReuse = await rt.adapter.all<{ id: number }>(
        'SELECT id FROM submissions WHERE conversation_id = ?',
        conv.id,
      );
      expect(subsAfterReuse.length).toBe(1);
      const bindingsAfterReuse = await rt.adapter.all<{ request_id: string; payload_hash: string }>(
        'SELECT request_id, payload_hash FROM closure_pi_bindings WHERE conversation_id = ?',
        String(conv.id),
      );
      expect(bindingsAfterReuse.length).toBe(1);

      // 同 requestId 异载荷：拒绝（gate 层 PiSubmissionConflictError 与上游补丁层
      // submission-payload-conflict 双层防御，先到者生效），零新增行。
      scriptAnswer(faux, 'should never be consumed', 'resp-conflict');
      let conflictError: unknown;
      try {
        await conv.submit({ type: 'input', content: 'DIFFERENT payload', requestId: 'req-1' }, ctx);
      } catch (error) {
        conflictError = error;
      }
      const conflictMessage =
        conflictError instanceof Error ? conflictError.message : String(conflictError);
      expect(conflictError).toBeDefined();
      expect(/pi submission conflict|submission-payload-conflict/.test(conflictMessage)).toBe(true);
      const subsAfterConflict = await rt.adapter.all<{ id: number; request_id: string | null }>(
        'SELECT id, request_id FROM submissions WHERE conversation_id = ?',
        conv.id,
      );
      expect(subsAfterConflict.length).toBe(1);
      const bindingsAfterConflict = await rt.adapter.all<{ payload_hash: string }>(
        'SELECT payload_hash FROM closure_pi_bindings WHERE conversation_id = ?',
        String(conv.id),
      );
      expect(bindingsAfterConflict.length).toBe(1);
      expect(bindingsAfterConflict[0]?.payload_hash).toBe(committedHash);
      // 冲突提交没有消费新脚本化模型响应（faux 队列里那条 conflict 响应仍在）。
      expect(faux.getPendingResponseCount()).toBe(1);
    } finally {
      await rt.close();
    }
  });
});

describe('critical save failure latches admission (E-D09/S-05, real factory wiring)', () => {
  it('host-fact rejection inside a commit latches and persists; reopen stays fail-closed', async () => {
    const dbPath = dbPathIn(dir, 'critical.sqlite');
    const { models } = makeFauxModels();
    const rt = await openRuntimeFixture({ dbPath, models });
    try {
      // 经真实 factory 装的 beforeCommit（compaction.correlate + facts.drain +
      // gate.commitFlushed）：staged 一条必然失败的宿主事实 → drain 在事务内抛出。
      rt.facts.stage("INSERT INTO no_such_host_table VALUES ('boom')");
      await expect(rt.adapter.transaction(async () => undefined)).rejects.toThrow(
        /no_such_host_table/,
      );

      // 镜像立即闩上：本进程后续 model admission 全拒（stock fail-open 被关闭）。
      expect(rt.services.isLatched()).toBe(true);
      expect(rt.services.latchReason()).toMatch(/^critical-save-failed\(hook\): /);
      expect(() =>
        rt.services.beginModelAttempt({
          conversationId: '1',
          task: '2',
          phase: 'generation',
          model: { provider: 'faux', modelId: 'faux-1' },
        }),
      ).toThrow(/admission-latch: critical-save-failed\(hook\)/);

      // 持久行经 ROLLBACK 后的 direct 短事务落库（不是只在本进程内存里闩）。
      const row = await rt.adapter.get<{ latched: number; reason: string }>(
        'SELECT latched, reason FROM closure_pi_admission_latch WHERE singleton = 1',
      );
      expect(Number(row?.latched)).toBe(1);
      expect(row?.reason).toMatch(/^critical-save-failed\(hook\): /);
    } finally {
      await rt.close();
    }

    // 重开（fresh runtime/新 services 实例）：latch 从持久行水合，仍 fail-closed。
    const { models: models2 } = makeFauxModels();
    const rt2 = await openRuntimeFixture({ dbPath, models: models2 });
    try {
      expect(rt2.services.isLatched()).toBe(true);
      expect(rt2.services.latchReason()).toMatch(/^critical-save-failed\(hook\): /);
    } finally {
      await rt2.close();
    }
  });

  it('callback-phase failure (caller logic) does NOT latch — only critical phases do', async () => {
    const { models } = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'callback-no-latch.sqlite'),
      models,
    });
    try {
      await expect(
        rt.adapter.transaction(async () => {
          throw new Error('caller-logic-failed');
        }),
      ).rejects.toThrow('caller-logic-failed');
      expect(rt.services.isLatched()).toBe(false);
      const row = await rt.adapter.get<{ latched: number }>(
        'SELECT latched FROM closure_pi_admission_latch WHERE singleton = 1',
      );
      expect(Number(row?.latched)).toBe(0);
    } finally {
      await rt.close();
    }
  });
});
