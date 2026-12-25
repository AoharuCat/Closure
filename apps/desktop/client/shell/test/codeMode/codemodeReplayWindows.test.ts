import { afterAll, describe, expect, it } from 'vitest';
import {
  CodeModeLayerError,
  CodeModeLeafRouter,
  codeModeOccurrenceKey,
  createCodeModeStoreLeaves,
  readCodeModeRun,
  resolveCodeModeBudgets,
  runCodeModeScript,
} from '@closure/pi-runtime-host/runtime/codeMode';
import type { CodeModeLeafReply } from '@closure/pi-runtime-host/runtime/codeMode';
import type { Json } from '@closure/shared-contracts';
import {
  CODEMODE_TEST_ACTOR,
  CODEMODE_TEST_PROJECT,
  approveToolCall,
  dbPathIn,
  echoTool,
  makeTempDir,
  nextCallId,
  openCodeModeTestDb,
  rmBestEffort,
  seedCodeModeManifests,
  seedTools,
  slowEchoTool,
  waitMs,
} from './codeModeFixture';
import type { CodeModeTestDb } from './codeModeFixture';

// ── MR-5 leaf C·其二：重放窗口契约（store.ts 崩溃窗 receipt 复用 / worker
// 中亡无脚本重放（AC-05）/ unawaited 调用完整审计与 late 事实（AC-06）/
// effect-先于-result 窗的 occurrence receipt 结算）。全部真 gateway + 真
// layer + 真 QuickJS worker（smoke 基线同源）。 ──

const dir = makeTempDir('codemode-leafc-replay-');
afterAll(() => rmBestEffort(dir));

interface CrashWindowOutcome {
  readonly reply: CodeModeLeafReply;
  readonly occurrenceKey: string;
  readonly committedDigest: string;
  readonly committedExpiresAtMs: number;
}

/**
 * 复现 store.ts 注释的崩溃窗：store 行已提交（宿主事务落库）、occurrence
 * 已 begin（prepared）但结算未达——同 identity 重投递必然撞 in-flight 冲突，
 * 随后由已提交行 digest 对账决定 receipt 复用或冲突如实上抛。
 */
async function replayCrashWindow(
  db: CodeModeTestDb,
  options: {
    readonly runKey: string;
    readonly bindingDigest: string;
    readonly committedJson: string;
    readonly args: { readonly key: string; readonly value: Json };
  },
): Promise<CrashWindowOutcome> {
  const budgets = resolveCodeModeBudgets();
  const router = new CodeModeLeafRouter({
    services: db.services,
    layer: db.layer,
    sessionId: db.sessionId,
    runKey: options.runKey,
    bindingDigest: options.bindingDigest,
    budgets,
  });
  const storeLeaves = createCodeModeStoreLeaves({
    layer: db.layer,
    router,
    budgets,
    runKey: options.runKey,
  });
  const occurrenceKey = codeModeOccurrenceKey({
    outerKey: options.runKey,
    bindingDigest: options.bindingDigest,
    ordinal: 1,
  });
  // 崩溃前已提交的 store 行（宿主事务先行）。
  const committed = db.layer.writeStoreEntry(
    options.runKey,
    options.args.key,
    options.committedJson,
    budgets.storeRetentionMs,
  );
  expect(committed).toBeDefined();
  // occurrence 停在 prepared（= 已 begin、结算未达的窗口态）。
  db.services.beginLeafOccurrence({
    occurrenceKey,
    toolId: 'codemode.store',
    origin: 'shell.codemode',
    sessionId: db.sessionId,
    params: options.args,
    manifestRevision: 'cm-1',
  });
  const reply = await storeLeaves.storeValue(options.args);
  return {
    reply,
    occurrenceKey,
    committedDigest: committed!.digest,
    committedExpiresAtMs: committed!.expiresAtMs,
  };
}

describe('codemode replay windows (leaf C)', () => {
  it('crash-window receipt reuse: in-flight conflict + matching committed digest settles from the receipt with zero duplicate writes', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'receipt.sqlite') });
    try {
      seedTools(db, []);
      const occurrenceKey = codeModeOccurrenceKey({
        outerKey: 'rk-c1',
        bindingDigest: 'bd-c1',
        ordinal: 1,
      });
      const { reply, committedDigest, committedExpiresAtMs } = await replayCrashWindow(db, {
        runKey: 'rk-c1',
        bindingDigest: 'bd-c1',
        committedJson: JSON.stringify({ a: 1 }),
        args: { key: 'k1', value: { a: 1 } },
      });
      expect(reply.ok).toBe(true);
      if (reply.ok) {
        expect(reply.reused).toBe(true);
        expect(reply.value).toMatchObject({
          stored: true,
          key: 'k1',
          version: 1,
          digest: committedDigest,
          chars: 7,
          expiresAtMs: committedExpiresAtMs,
        });
      }
      // 零重复写：行仍是崩溃前提交的 version 1（receipt 复用不重执行 execute）。
      const row = db.layer.readStoreEntry('rk-c1', 'k1');
      expect(row?.version).toBe(1);
      expect(row?.digest).toBe(committedDigest);
      // 审计如实：occurrence 键形态正确、以 confirmed 结清并标记 receiptReused。
      const audits = db.layer.listLeafAudits('rk-c1');
      expect(audits).toHaveLength(1);
      expect(audits[0]!.occurrence_key).toBe(occurrenceKey);
      expect(audits[0]!.status).toBe('confirmed');
      expect(audits[0]!.detail_json).toContain('receiptReused');
    } finally {
      await db.close();
    }
  }, 20_000);

  it('crash-window digest mismatch: the conflict is surfaced as-is (no rewrite, no reuse)', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'receipt-mismatch.sqlite') });
    try {
      seedTools(db, []);
      const { reply } = await replayCrashWindow(db, {
        runKey: 'rk-c2',
        bindingDigest: 'bd-c2',
        committedJson: JSON.stringify({ a: 2 }),
        args: { key: 'k1', value: { a: 1 } },
      });
      // digest 不一致 → 冲突如实上抛，不猜测、不改判、不重写。
      expect(reply.ok).toBe(false);
      if (!reply.ok) {
        expect(reply.failure).toBe('conflict');
        if (reply.failure === 'conflict') {
          expect(reply.conflictReason).toBe('in-flight');
          expect(reply.ordinal).toBe(1);
        }
      }
      const row = db.layer.readStoreEntry('rk-c2', 'k1');
      expect(row?.version).toBe(1);
      expect(row?.valueJson).toBe(JSON.stringify({ a: 2 }));
      const audits = db.layer.listLeafAudits('rk-c2');
      expect(audits).toHaveLength(1);
      expect(audits[0]!.status).toBe('conflict');
    } finally {
      await db.close();
    }
  }, 20_000);

  it('worker death mid-run leaves an aborted run row and a partial fact; re-delivery of the same conversation+call is refused with run-completed (no script replay, AC-05)', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'worker-death.sqlite') });
    const slow = slowEchoTool(8000);
    const callId = nextCallId('dead');
    try {
      seedTools(db, [{ toolId: slow.toolId, revision: slow.manifestRevision }]);
      seedCodeModeManifests(db, [slow]);
      approveToolCall(db, slow.toolId, { x: 1 });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      const result = await runCodeModeScript({
        services: db.services,
        layer: db.layer,
        conversationId: db.sessionId,
        callId,
        projectPath: CODEMODE_TEST_PROJECT,
        actor: CODEMODE_TEST_ACTOR,
        script: 'return await tools.slow_echo({ x: 1 });',
        scriptVersion: 'leafc-2',
        localTools: [slow],
        signal: controller.signal,
      });
      expect(result.status).toBe('aborted');
      expect(result.resultKind).toBe('aborted');
      // 已派发未证明零效果 → unknown leaf → partial 事实随 run 行落库。
      expect(result.run.partial_json).not.toBeNull();
      expect(result.partial?.unknownLeaves).toHaveLength(1);
      expect(result.partial?.unknownLeaves[0]?.name).toBe('slow_echo');

      // 同 conversation+call 重投递：beginRun 直接拒绝（terminal = run-completed），
      // 不存在脚本重放路径。
      let caught: unknown;
      try {
        await runCodeModeScript({
          services: db.services,
          layer: db.layer,
          conversationId: db.sessionId,
          callId,
          projectPath: CODEMODE_TEST_PROJECT,
          actor: CODEMODE_TEST_ACTOR,
          script: 'return 1',
          scriptVersion: 'leafc-2',
          localTools: [slow],
        });
        expect.unreachable('re-delivery of a terminal run must be refused');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CodeModeLayerError);
      expect((caught as CodeModeLayerError).reason).toBe('run-completed');
      expect((caught as CodeModeLayerError).message).toContain('aborted');
      expect(slow.executions()).toBe(1); // 重投递零重放（execute 只跑过一次）

      // 幂等读面：同键读回 aborted 行。
      const row = readCodeModeRun(db.layer, db.sessionId, callId);
      expect(row?.status).toBe('aborted');
      expect(row?.run_key).toBe(`cm|${db.sessionId}|${callId}`);
    } finally {
      await db.close();
    }
  }, 60_000);

  it('an unawaited tool call is still fully audited (bounded drain settles it inside the VM lifetime, not late)', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'unawaited.sqlite') });
    const echo = echoTool();
    try {
      seedTools(db, [{ toolId: echo.toolId, revision: echo.manifestRevision }]);
      seedCodeModeManifests(db, [echo]);
      approveToolCall(db, echo.toolId, { x: 1 });
      // 调用不 await：脚本立即返回（AC-06 对 stock 丢审计行为的收口）。
      const result = await runCodeModeScript({
        services: db.services,
        layer: db.layer,
        conversationId: db.sessionId,
        callId: nextCallId(),
        projectPath: CODEMODE_TEST_PROJECT,
        actor: CODEMODE_TEST_ACTOR,
        script: 'tools.echo({ x: 1 });\nreturn "done";',
        scriptVersion: 'leafc-2',
        localTools: [echo],
      });
      expect(result.status).toBe('completed');
      expect(result.value).toBe('done');
      expect(echo.executions()).toBe(1);
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.name).toBe('echo');
      expect(audits[0]!.status).toBe('confirmed');
      expect(audits[0]!.dispatched).toBe(1);
      // 宿主有界 drain 在 VM 生命线结束前收账 → 非 late 事实。
      expect(audits[0]!.late).toBe(0);
    } finally {
      await db.close();
    }
  }, 60_000);

  it('a settle that lands after markVmSettled is recorded as a late fact (late=1) in the audit and occurrence', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'late.sqlite') });
    try {
      seedTools(db, []);
      const router = new CodeModeLeafRouter({
        services: db.services,
        layer: db.layer,
        sessionId: db.sessionId,
        runKey: 'rk-late',
        bindingDigest: 'bd-late',
        budgets: resolveCodeModeBudgets(),
      });
      // dispatch 已发起但未 await：先 markVmSettled（VM 生命线结束），结算后到。
      const pending = router.dispatch({
        leafKind: 'tool',
        name: 'late_probe',
        toolId: 'codemode.store',
        manifestRevision: 'cm-1',
        args: { probe: 1 },
        execute: async () => {
          await waitMs(600);
          return { settled: true };
        },
      });
      router.markVmSettled();
      const reply = await pending;
      expect(reply.ok).toBe(true);
      const audits = db.layer.listLeafAudits('rk-late');
      expect(audits).toHaveLength(1);
      expect(audits[0]!.status).toBe('confirmed');
      expect(audits[0]!.late).toBe(1); // 结算发生于 VM 结束之后 → late 事实
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)?.status).toBe('confirmed');
    } finally {
      await db.close();
    }
  }, 20_000);

  it('effect-before-result window: after receipt reuse the occurrence itself is confirmed with the receipt fact (settled, not re-executed)', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'effect-window.sqlite') });
    try {
      seedTools(db, []);
      const { occurrenceKey, committedDigest } = await replayCrashWindow(db, {
        runKey: 'rk-c1',
        bindingDigest: 'bd-c1',
        committedJson: JSON.stringify({ a: 1 }),
        args: { key: 'k1', value: { a: 1 } },
      });
      // 行已提交（effect 先行）、result 未达——重投递按既有 receipt 结清
      // occurrence：confirmed + receipt 事实入库，而非重新执行。
      const occurrence = db.services.readOccurrence(occurrenceKey);
      expect(occurrence?.status).toBe('confirmed');
      expect(occurrence?.result_json).toBeDefined();
      const fact = JSON.parse(occurrence!.result_json!) as {
        stored: boolean;
        key: string;
        version: number;
        digest: string;
      };
      expect(fact).toMatchObject({ stored: true, key: 'k1', version: 1, digest: committedDigest });
      // 结算自 receipt：行版本仍为 1（无第二次写入）。
      expect(db.layer.readStoreEntry('rk-c1', 'k1')?.version).toBe(1);
    } finally {
      await db.close();
    }
  }, 20_000);
});
