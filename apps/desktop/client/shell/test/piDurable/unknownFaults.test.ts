import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openClosurePiDurableRuntime, BetterSqliteAdapter } from '../../main/runtime/piDurable';
import {
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  NO_RETRY_NO_COMPACTION,
  openRuntimeFixture,
  rmBestEffort,
  scriptAnswer,
} from './piDurableFixture';

// ── MR-3 D1 G1-I03（S-05 补齐）：确定性 commit 故障注入的两窗证据 ──
//
// 真实 unknown 存储结果的两个窗口，用 CommitFaultInjector 确定性构造（非真实
// power loss——E-D24 的实际断电仍在 MR-7）：
// - **actually-committed 窗**：COMMIT 已 durable 后向调用方伪造失败 →
//   onCriticalFailure('commit') 先经 direct 短事务落 fail-closed latch 行再
//   throw。数据真实落盘（attempt 行 admitted）、闩激活（本进程拒新 model/leaf/
//   publication）、fresh reopen 按真实 committed state 水合（闩 + attempt + entries
//   原样）、迟到 usage 补账不翻转状态不归零（late facts 长寿命）。
// - **actually-not-committed 窗（known rejection）**：COMMIT 前回调抛错 → 整批
//   ROLLBACK 零写、原样重抛同一错误、**不闩库**（已知拒绝 ≠ critical，可重试）。
// - **commit 阶段失败窗（UNKNOWN-to-caller + 真实零写，follow-up 补齐）**：
//   beforeCommit 钩子已跑、COMMIT **尚未执行**时故障 → ROLLBACK 真实回滚（本批
//   零 durable 写，区别于 post-COMMIT 注入的 actually-committed 窗）→ 调用方
//   收到 unknown 提交结果：fail-closed latch 阻断新 model/tool/publication，
//   fresh reopen 恢复零实际状态（失败批未落盘）、不自动重放/不释放费用。
//
// 已有证据（复用不重复）：sameCommit.test.ts 证 beforeCommit 断言失败整批零写；
// freshProcess.test.ts 证 latch 行跨进程/跨 owner 水合；modelsAdmission.test.ts
// 证 error 终止 → unknown 不自动重放、unknown ≠ 0 补账；gatewayLeaf.test.ts 证
// unknown 保 claim / in-flight 拒绝。

const dir = makeTempDir('pi-durable-unknown-faults-');
afterAll(() => rmBestEffort(dir));

async function countOf(adapter: BetterSqliteAdapter, sql: string): Promise<number> {
  const row = await adapter.get<{ n: number }>(sql);
  return Number(row?.n ?? 0);
}

describe('deterministic commit-fault windows (G1-I03)', () => {
  it('actually-committed: post-COMMIT fault latches, data is durable, reopen reads real state, late usage lands', async () => {
    const { models, faux } = makeFauxModels();
    const dbPath = dbPathIn(dir, 'committed.sqlite');
    const rt = await openRuntimeFixture({ dbPath, models });
    try {
      const ctx = BACKGROUND_CONTEXT;
      const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(faux) } });
      const conversationId = String(conv.id);
      // 健康首轮：真实 settled attempt + entry。
      scriptAnswer(faux, 'first answer', 'r-1');
      const first = await conv.submit({ type: 'input', content: 'q1', requestId: 'pre-1' }, ctx);
      await first.wait(ctx);
      const attemptsBefore = await countOf(
        rt.adapter,
        'SELECT COUNT(*) AS n FROM closure_pi_attempts',
      );
      expect(attemptsBefore).toBeGreaterThanOrEqual(1);

      // 单发故障注入：下一次 durable COMMIT 之后伪造失败（真实 unknown 的
      // actually-committed 窗——调用方看到的是 admission 调用的 throw）。
      let armed = true;
      rt.adapter.setCommitFaultInjector(() =>
        armed ? ((armed = false), new Error('simulated post-commit fault')) : undefined,
      );
      let fault: unknown;
      try {
        rt.services.beginModelAttempt({
          conversationId,
          task: '9',
          phase: 'generation',
          model: { provider: 'faux', modelId: 'faux-1' },
        });
        expect.unreachable('injected fault must surface');
      } catch (error) {
        fault = error;
      }
      expect((fault as Error).message).toBe('simulated post-commit fault');

      // 数据真实落盘：被报告失败的 attempt 行 admitted（durable），usage 未到。
      const admitted = await rt.adapter.all<{ attempt_id: string }>(
        "SELECT attempt_id FROM closure_pi_attempts WHERE status = 'admitted' AND task_id = '9'",
      );
      expect(admitted).toHaveLength(1);
      const attemptId = String(admitted[0]?.attempt_id);

      // fail-closed：闩激活（镜像先行 + direct 短事务行），reason 携带故障出处。
      expect(rt.services.isLatched()).toBe(true);
      expect(rt.services.latchReason()).toBe(
        'critical-save-failed(commit): simulated post-commit fault',
      );

      // poison 阻断一切新 admission（model / leaf）——effects 0。
      expect(() =>
        rt.services.beginModelAttempt({
          conversationId,
          task: '10',
          phase: 'generation',
          model: { provider: 'faux', modelId: 'faux-1' },
        }),
      ).toThrow(/admission-latch: critical-save-failed\(commit\)/);
      expect(() =>
        rt.services.beginLeafOccurrence({
          occurrenceKey: 'fault-leaf',
          toolId: 'write_chapter',
          origin: 'model',
          sessionId: 'sess-x',
          params: { chapter: 1 },
          manifestRevision: 'rev-1',
        }),
      ).toThrow(/admission-latch/);

      // publication 屏障：新提交被 hold（queued），零新 generation、零 provider 消费。
      scriptAnswer(faux, 'never consumed', 'r-2');
      const held = await conv.submit({ type: 'input', content: 'q2', requestId: 'held-1' }, ctx);
      const heldRecord = await held.status(ctx);
      expect(heldRecord.status).toBe('queued');
      expect(faux.getPendingResponseCount()).toBe(1);
      const attemptsAfterHold = await countOf(
        rt.adapter,
        'SELECT COUNT(*) AS n FROM closure_pi_attempts',
      );
      expect(attemptsAfterHold).toBe(attemptsBefore + 1); // 只有故障窗那一笔 admitted

      const entriesAtClose = await countOf(rt.adapter, 'SELECT COUNT(*) AS n FROM entries');
      const submissionsAtClose = await countOf(rt.adapter, 'SELECT COUNT(*) AS n FROM submissions');
      expect(submissionsAtClose).toBeGreaterThanOrEqual(2); // pre-1 已 settle + held-1 排队
      await rt.close();

      // fresh reopen（同 owner 合法续约）：按真实 committed state 水合——闩仍在、
      // 数据原样（未被回滚/未丢）、attempt 仍 admitted 且无 usage。
      const rt2 = await openClosurePiDurableRuntime({
        dbPath,
        openMode: 'existing-only',
        ownerId: 'test-owner-a',
        actor: 'test-actor',
        models,
        settings: { ...NO_RETRY_NO_COMPACTION },
        context: ctx,
      });
      try {
        expect(rt2.services.isLatched()).toBe(true);
        expect(rt2.services.latchReason()).toBe(
          'critical-save-failed(commit): simulated post-commit fault',
        );
        expect(await countOf(rt2.adapter, 'SELECT COUNT(*) AS n FROM entries')).toBe(
          entriesAtClose,
        );
        expect(await countOf(rt2.adapter, 'SELECT COUNT(*) AS n FROM submissions')).toBe(
          submissionsAtClose,
        );
        const row = rt2.services.readAttempt(attemptId);
        expect(row?.status).toBe('admitted');
        expect(row?.usage_json).toBeNull();

        // 迟到 usage 只补账：状态不翻转、费用不归零（late facts 长寿命）。
        rt2.services.updateAttemptUsage(attemptId, {
          input: 11,
          output: 4,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0.11, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.15 },
        });
        const late = rt2.services.readAttempt(attemptId);
        expect(late?.status).toBe('admitted');
        expect(JSON.parse(late?.usage_json ?? 'null')).toMatchObject({
          input: 11,
          output: 4,
          totalTokens: 15,
        });
        // 重开后闩仍拒新 admission（不自动解除、不自动重跑）。
        expect(() =>
          rt2.services.beginModelAttempt({
            conversationId,
            task: '11',
            phase: 'generation',
            model: { provider: 'faux', modelId: 'faux-1' },
          }),
        ).toThrow(/admission-latch/);
      } finally {
        await rt2.close();
      }
    } finally {
      await rt.close().catch(() => undefined);
    }
  });

  it('known rejection (pre-COMMIT throw) proves zero-write, rethrows the same error, and does not latch (retryable)', async () => {
    const { models, faux } = makeFauxModels();
    const rt = await openRuntimeFixture({ dbPath: dbPathIn(dir, 'known-reject.sqlite'), models });
    try {
      const ctx = BACKGROUND_CONTEXT;
      const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(faux) } });
      scriptAnswer(faux, 'ok', 'r-k1');
      const first = await conv.submit({ type: 'input', content: 'q', requestId: 'k-1' }, ctx);
      await first.wait(ctx);

      // COMIT 前回调抛错：整批 ROLLBACK，同一错误实例重抛（known StorageRejected
      // 家族——调用方知道零写，可重试）。
      const marker = new Error('callback rejected before commit');
      let caught: unknown;
      try {
        rt.adapter.transactionSync((tx) => {
          tx.runSync(
            `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms) VALUES ('kf', 'probe-write', 'proceed', 0)`,
          );
          throw marker;
        });
        expect.unreachable('callback throw must surface');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(marker);
      const probe = await countOf(
        rt.adapter,
        "SELECT COUNT(*) AS n FROM closure_pi_boundary WHERE kind = 'probe-write'",
      );
      expect(probe).toBe(0);

      // 已知拒绝不闩库：后续 admission 照常（fail-closed 只属于 unknown 存储窗）。
      expect(rt.services.isLatched()).toBe(false);
      const retried = rt.services.beginModelAttempt({
        conversationId: String(conv.id),
        task: '12',
        phase: 'generation',
        model: { provider: 'faux', modelId: 'faux-1' },
      });
      expect(retried.attemptId).toBeTruthy();
    } finally {
      await rt.close();
    }
  });

  it('commit-phase fault: UNKNOWN-to-caller with actual zero durable write (ROLLBACK real), latch blocks admission/publication, fresh reopen recovers zero state without replay', async () => {
    const { models, faux } = makeFauxModels();
    const dbPath = dbPathIn(dir, 'commit-phase.sqlite');
    const rt = await openRuntimeFixture({ dbPath, models });
    try {
      const ctx = BACKGROUND_CONTEXT;
      const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(faux) } });
      const conversationId = String(conv.id);
      // 健康首轮基线（settled attempt + entry + submission 落盘）。
      scriptAnswer(faux, 'baseline answer', 'r-c0');
      const first = await conv.submit({ type: 'input', content: 'q0', requestId: 'c-0' }, ctx);
      await first.wait(ctx);
      const attemptsBefore = await countOf(
        rt.adapter,
        'SELECT COUNT(*) AS n FROM closure_pi_attempts',
      );
      const entriesBefore = await countOf(rt.adapter, 'SELECT COUNT(*) AS n FROM entries');
      const submissionsBefore = await countOf(rt.adapter, 'SELECT COUNT(*) AS n FROM submissions');
      expect(attemptsBefore).toBeGreaterThanOrEqual(1);

      // 单发 commit 阶段故障：beforeCommit 钩子已跑、COMMIT 尚未执行 → ROLLBACK
      // 真实回滚（本批零 durable 写），调用方收到 unknown 提交结果（fault 原样
      // 重抛）——区别于 post-COMMIT 注入的 actually-committed 窗。
      let armed = true;
      rt.adapter.setCommitPhaseFaultInjector(() =>
        armed ? ((armed = false), new Error('simulated commit-phase fault')) : undefined,
      );
      let fault: unknown;
      try {
        rt.services.beginModelAttempt({
          conversationId,
          task: '20',
          phase: 'generation',
          model: { provider: 'faux', modelId: 'faux-1' },
        });
        expect.unreachable('commit-phase fault must surface to the caller');
      } catch (error) {
        fault = error;
      }
      expect((fault as Error).message).toBe('simulated commit-phase fault');

      // 真实零写：失败批内的 attempt 行不存在；全部 durable 计数与基线一致
      // （ROLLBACK 确实执行，不是 known 回调拒绝、也不是伪造失败）。
      const lostAttempt = await countOf(
        rt.adapter,
        "SELECT COUNT(*) AS n FROM closure_pi_attempts WHERE task_id = '20'",
      );
      expect(lostAttempt).toBe(0);
      expect(await countOf(rt.adapter, 'SELECT COUNT(*) AS n FROM closure_pi_attempts')).toBe(
        attemptsBefore,
      );
      expect(await countOf(rt.adapter, 'SELECT COUNT(*) AS n FROM entries')).toBe(entriesBefore);
      expect(await countOf(rt.adapter, 'SELECT COUNT(*) AS n FROM submissions')).toBe(
        submissionsBefore,
      );

      // fail-closed latch：criticalFailureHook 经 ROLLBACK 后的 direct 短事务落
      // 持久行（该行本身 durable），本进程新 model/leaf admission 全拒。
      expect(rt.services.isLatched()).toBe(true);
      expect(rt.services.latchReason()).toBe(
        'critical-save-failed(commit): simulated commit-phase fault',
      );
      expect(() =>
        rt.services.beginModelAttempt({
          conversationId,
          task: '21',
          phase: 'generation',
          model: { provider: 'faux', modelId: 'faux-1' },
        }),
      ).toThrow(/admission-latch: critical-save-failed\(commit\)/);
      expect(() =>
        rt.services.beginLeafOccurrence({
          occurrenceKey: 'phase-fault-leaf',
          toolId: 'write_chapter',
          origin: 'model',
          sessionId: 'sess-y',
          params: { chapter: 1 },
          manifestRevision: 'rev-1',
        }),
      ).toThrow(/admission-latch/);

      // publication 屏障：新提交 hold（queued），零新 generation、零 provider 消费、
      // 零新 attempt 账——不自动重放失败批、不绕过闩。
      scriptAnswer(faux, 'never consumed either', 'r-c1');
      const held = await conv.submit({ type: 'input', content: 'q1', requestId: 'c-held-1' }, ctx);
      const heldRecord = await held.status(ctx);
      expect(heldRecord.status).toBe('queued');
      expect(faux.getPendingResponseCount()).toBe(1);
      expect(await countOf(rt.adapter, 'SELECT COUNT(*) AS n FROM closure_pi_attempts')).toBe(
        attemptsBefore,
      );
      const submissionsAtClose = await countOf(rt.adapter, 'SELECT COUNT(*) AS n FROM submissions');
      expect(submissionsAtClose).toBe(submissionsBefore + 1); // 只有 held 排队行
      await rt.close();

      // fresh reopen：按真实 committed state 水合——闩仍在（direct 短事务行）、
      // 失败批零状态（attempt/entries 与基线一致）、不自动重放（无新 attempt）、
      // 迟到事实通道仍可用（late facts 长寿命，费用不因零写释放/清零——本窗
      // 无费用发生，不存在 unknown 预留可释放）。
      const rt2 = await openClosurePiDurableRuntime({
        dbPath,
        openMode: 'existing-only',
        ownerId: 'test-owner-a',
        actor: 'test-actor',
        models,
        settings: { ...NO_RETRY_NO_COMPACTION },
        context: ctx,
      });
      try {
        expect(rt2.services.isLatched()).toBe(true);
        expect(rt2.services.latchReason()).toBe(
          'critical-save-failed(commit): simulated commit-phase fault',
        );
        expect(await countOf(rt2.adapter, 'SELECT COUNT(*) AS n FROM closure_pi_attempts')).toBe(
          attemptsBefore,
        );
        expect(await countOf(rt2.adapter, 'SELECT COUNT(*) AS n FROM entries')).toBe(entriesBefore);
        expect(await countOf(rt2.adapter, 'SELECT COUNT(*) AS n FROM submissions')).toBe(
          submissionsAtClose,
        );
        expect(
          await countOf(
            rt2.adapter,
            "SELECT COUNT(*) AS n FROM closure_pi_attempts WHERE task_id = '20'",
          ),
        ).toBe(0);
        // 闩跨重开仍拒新 admission：不自动重跑失败批、不静默恢复。
        expect(() =>
          rt2.services.beginModelAttempt({
            conversationId,
            task: '22',
            phase: 'generation',
            model: { provider: 'faux', modelId: 'faux-1' },
          }),
        ).toThrow(/admission-latch/);
      } finally {
        await rt2.close();
      }
    } finally {
      await rt.close().catch(() => undefined);
    }
  });
});
