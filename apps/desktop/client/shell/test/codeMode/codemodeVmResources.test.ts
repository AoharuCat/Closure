import { afterAll, describe, expect, it } from 'vitest';
import { runCodeModeScript } from '@closure/pi-runtime-host/runtime/codeMode';
import type { CodeModeRunResult } from '@closure/pi-runtime-host/runtime/codeMode';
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
import type { CodeModeTestDb, CountingTool } from './codeModeFixture';

// ── MR-5 M5_CODEMODE leaf A：VM 资源/能力负控（MR-5-AC-03/04）──
//
// 真 Worker/WASM（非 mock）：验证沙箱能力面（无 process/require/fetch/module）
// 与宿主侧硬预算执行——墙钟硬杀、内存上限、输出截断、调用数/并发 pre-dispatch
// 拒绝、outer abort 的 unknown claim 保留、never-settle promise 分类。
// 全部断言「宿主侧如实记账」而非「VM 自愿合作」：kill 走 interrupt SAB +
// worker.terminate()，超限 leaf 在 begin 之前拒绝（零 occurrence 零效果）。

const dir = makeTempDir('codemode-vmres-');
afterAll(() => rmBestEffort(dir));

interface RunVmOptions {
  readonly tools: readonly CountingTool[];
  /** 逐工具/args 真实批准（本地工具生产合同默认需确认）。 */
  readonly approvals?: ReadonlyArray<{ toolId: string; args: unknown }>;
  readonly budgets?: Record<string, number>;
  readonly signal?: AbortSignal;
}

async function runVmScript(
  db: CodeModeTestDb,
  script: string,
  options: RunVmOptions,
): Promise<CodeModeRunResult> {
  seedTools(
    db,
    options.tools.map((tool) => ({ toolId: tool.toolId, revision: tool.manifestRevision })),
  );
  seedCodeModeManifests(db, [...options.tools]);
  for (const approval of options.approvals ?? []) {
    approveToolCall(db, approval.toolId, approval.args);
  }
  return runCodeModeScript({
    services: db.services,
    layer: db.layer,
    conversationId: db.sessionId,
    callId: nextCallId(),
    projectPath: CODEMODE_TEST_PROJECT,
    actor: CODEMODE_TEST_ACTOR,
    script,
    scriptVersion: 'vmres-1',
    localTools: [...options.tools],
    ...(options.budgets === undefined ? {} : { budgets: options.budgets }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

describe('codemode VM resources and capability negatives (real worker + WASM)', () => {
  it('AC-04: sandbox exposes no process/require/fetch/module to the script', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'caps-neg.sqlite') });
    try {
      const script =
        'return {p: typeof process, r: typeof require, f: typeof fetch, m: typeof module, g: typeof globalThis};';
      const result = await runVmScript(db, script, {
        tools: [echoTool()],
        budgets: { wallMs: 10_000 },
      });
      expect(result.status).toBe('completed');
      expect(result.resultKind).toBe('value');
      // 宿主能力一律不可见；globalThis 是 QuickJS 自身全局（沙箱内唯一根）。
      expect(result.value).toEqual({
        p: 'undefined',
        r: 'undefined',
        f: 'undefined',
        m: 'undefined',
        g: 'object',
      });
      // 无 leaf 派发（纯探针脚本，零副作用）。
      expect(db.layer.listLeafAudits(result.runKey)).toHaveLength(0);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('AC-03: wall-clock hard kill terminates an infinite loop with timeout classification', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'wall-kill.sqlite') });
    try {
      // killGraceMs 是 host 级选项（runner 未从 budgets 转发，默认 1000ms）；
      // 墙钟 + 宽限 + 终止开销必须远小于断言上限——宿主硬回收，不等 VM 合作。
      const startedAt = Date.now();
      const result = await runVmScript(db, 'for(;;) {}', {
        tools: [echoTool()],
        budgets: { wallMs: 2_500 },
      });
      // 实测（2026-10-05）：interrupt SAB 置位后 VM 自亡（~2522ms ≈ 2500ms 墙钟
      // + 22ms），未走到 killGrace terminate 兜底——但兜底路径存在且不影响分类。
      const elapsedMs = Date.now() - startedAt;
      expect(result.resultKind).toBe('timeout');
      expect(result.status).toBe('failed');
      // 死循环从未派发 leaf：审计为空（零效果佐证）。
      expect(db.layer.listLeafAudits(result.runKey)).toHaveLength(0);
      // run 行如实落库终态。
      expect(result.run.status).toBe('failed');
      expect(result.run.result_kind).toBe('timeout');
      expect(elapsedMs).toBeLessThan(10_000);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('AC-03: memory limit kills a string bomb inside the VM and the worker is reclaimed', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'mem-limit.sqlite') });
    try {
      const script = "let s = 'x'; for (;;) { s = s + s; } return s.length;";
      const result = await runVmScript(db, script, {
        tools: [echoTool()],
        budgets: { memoryLimitBytes: 33_554_432 },
      });
      // 绝不可能 completed：VM 内部错误如实上报。实测（2026-10-05）：字符串
      // 倍增先触达 QuickJS JS_STRING_LENGTH_MAX → InternalError "string too long"
      // → script-error（32MB 墙内自亡，run resolve 即 worker 已回收）。
      expect(result.status).not.toBe('completed');
      expect(['crash', 'script-error']).toContain(result.resultKind);
      expect(db.layer.listLeafAudits(result.runKey)).toHaveLength(0);
      expect(result.run.status).not.toBe('completed');
      // worker 回收：run 已 resolve（await 到达此处即证明，不再悬挂）。
    } finally {
      await db.close();
    }
  }, 30_000);

  it('AC-03: output over budget is dropped and honestly counted, not amplified', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'output-bomb.sqlite') });
    try {
      const script = "for (let i = 0; i < 60; i++) console.log('A'.repeat(200)); return 'ok';";
      const result = await runVmScript(db, script, {
        tools: [echoTool()],
        budgets: { maxOutputBytes: 4_096 },
      });
      expect(result.status).toBe('completed');
      expect(result.resultKind).toBe('value');
      expect(result.value).toBe('ok');
      // 超预算项丢弃但如实计数（60×200B 中预算内 20 项保留、40 项截断）。
      expect(result.outputTruncatedBytes).toBeGreaterThan(0);
      const keptBytes = result.outputItems.reduce(
        (sum, item) =>
          sum + (item.type === 'text' ? Buffer.byteLength(item.text, 'utf8') : item.data.length),
        0,
      );
      expect(result.outputItems.length).toBeGreaterThan(0);
      expect(keptBytes).toBeLessThanOrEqual(4_096);
      // run 行截断计数与结果面一致（MR-5-AC-06 有界 finalOutput）。
      expect(result.run.output_truncated_bytes).toBe(result.outputTruncatedBytes);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('AC-03: call cap refuses the 4th call beyond maxCalls=3 as a zero-effect pre-dispatch rejection', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'call-cap.sqlite') });
    const echo = echoTool();
    try {
      const script = [
        'const out = [];',
        'for (let i = 0; i < 3; i++) out.push(await tools.echo({ x: 1 }));',
        "let err4 = '';",
        'try { await tools.echo({ x: 1 }); } catch (e) { err4 = e && e.message ? e.message : String(e); }',
        'return { okCount: out.length, err4 };',
      ].join('\n');
      const result = await runVmScript(db, script, {
        tools: [echo],
        approvals: [{ toolId: echo.toolId, args: { x: 1 } }],
        budgets: { maxCalls: 3 },
      });
      expect(result.status).toBe('completed');
      const value = result.value as { okCount: number; err4: string };
      expect(value.okCount).toBe(3);
      // 脚本可见拒绝消息 = 宿主 caps 文本（拒绝是 Error，脚本可捕获）。
      expect(value.err4).toContain('calls 4 > 3');
      // 审计：3 confirmed + 1 refused（refused 是 pre-dispatch，dispatched=0）。
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(4);
      expect(audits.filter((row) => row.status === 'confirmed')).toHaveLength(3);
      const refused = audits.filter((row) => row.status === 'refused');
      expect(refused).toHaveLength(1);
      expect(refused[0]!.dispatched).toBe(0);
      expect(refused[0]!.detail_json).toContain('calls 4 > 3');
      // 拒绝零效果：echo 只真正执行 3 次。
      expect(echo.executions()).toBe(3);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('AC-03: concurrency cap refuses the second in-flight leaf beyond maxConcurrent=1', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'concurrency.sqlite') });
    const slow = slowEchoTool(400);
    const echo = echoTool();
    try {
      const script = [
        'const a = tools.slow_echo({ i: 1 });',
        "let errB = '';",
        'try { await tools.echo({ x: 1 }); } catch (e) { errB = e && e.message ? e.message : String(e); }',
        'let valA;',
        'try { valA = await a; } catch (e) { valA = { caught: e && e.message ? e.message : String(e) }; }',
        'return { errB, valA };',
      ].join('\n');
      const result = await runVmScript(db, script, {
        tools: [slow, echo],
        approvals: [
          { toolId: slow.toolId, args: { i: 1 } },
          { toolId: echo.toolId, args: { x: 1 } },
        ],
        budgets: { maxConcurrent: 1, wallMs: 30_000 },
      });
      expect(result.status).toBe('completed');
      const value = result.value as { errB: string; valA: unknown };
      // 第二个在途 leaf 被 tryReserve 拒（不静默排队）：脚本可见 concurrency 拒绝。
      expect(value.errB).toContain('concurrency');
      // 先发出的 slow_echo 不受影响，正常确认返回。
      expect(value.valA).toEqual({ echoed: { i: 1 }, n: 1 });
      const audits = db.layer.listLeafAudits(result.runKey);
      const confirmedSlow = audits.filter(
        (row) => row.name === 'slow_echo' && row.status === 'confirmed',
      );
      expect(confirmedSlow).toHaveLength(1);
      const refusedEcho = audits.filter((row) => row.name === 'echo' && row.status === 'refused');
      expect(refusedEcho).toHaveLength(1);
      expect(refusedEcho[0]!.detail_json).toContain('in-flight leaves 1 >= 1');
      // 拒绝零效果：echo 从未执行；slow 恰一次。
      expect(echo.executions()).toBe(0);
      expect(slow.executions()).toBe(1);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('AC-03: outer abort mid-run classifies aborted and retains the dispatched leaf as an unknown claim', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'abort.sqlite') });
    const slow = slowEchoTool(8_000);
    try {
      const controller = new AbortController();
      const runPromise = runVmScript(db, 'const r = await tools.slow_echo({ i: 1 }); return r;', {
        tools: [slow],
        approvals: [{ toolId: slow.toolId, args: { i: 1 } }],
        budgets: { wallMs: 30_000 },
        signal: controller.signal,
      });
      // ~300ms 后中止：leaf 已派发、未结算 → unknown claim（不冒称零效果）。
      void waitMs(300).then(() => controller.abort());
      const result = await runPromise;
      expect(result.status).toBe('aborted');
      expect(result.resultKind).toBe('aborted');
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.name).toBe('slow_echo');
      expect(audits[0]!.status).toBe('unknown');
      expect(audits[0]!.dispatched).toBe(1);
      // gateway occurrence 同步保留 unknown claim（真实 authority 面）。
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)?.status).toBe('unknown');
      // 已派发恰一次（中止不等于零执行）。
      expect(slow.executions()).toBe(1);
      // run 行终态 aborted 持久化。
      expect(result.run.status).toBe('aborted');
      expect(result.run.result_kind).toBe('aborted');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('a never-settling promise is classified by the host, not left hanging', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'stalled.sqlite') });
    try {
      const result = await runVmScript(db, 'return new Promise(() => {});', {
        tools: [echoTool()],
        budgets: { wallMs: 15_000 },
      });
      // host.ts：VM 自检 done(false, "waiting on a promise that can never settle")
      // → stalled；若 VM 自检晚于墙钟（15s）则 wall timer 兜底 timeout。实测
      // （2026-10-05）：stalled——VM 即刻自报（远早于墙钟），status 'failed'。
      expect(['stalled', 'timeout']).toContain(result.resultKind);
      expect(result.status).toBe('failed');
      expect(db.layer.listLeafAudits(result.runKey)).toHaveLength(0);
    } finally {
      await db.close();
    }
  }, 30_000);
});
