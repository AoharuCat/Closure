import { afterAll, describe, expect, it } from 'vitest';
import { runCodeModeScript } from '@closure/pi-runtime-host/runtime/codeMode';
import { CodeModeLeafRouter } from '@closure/pi-runtime-host/runtime/codeMode';
import { codeModeOccurrenceKey, resolveCodeModeBudgets } from '@closure/pi-runtime-host/runtime/codeMode';
import type { CodeModeLocalTool, CodeModeRunResult } from '@closure/pi-runtime-host/runtime/codeMode';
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
} from './codeModeFixture';
import type { CodeModeTestDb, CountingTool } from './codeModeFixture';

// ── M5 负控（AC-02）：outer 准入不是永久 leaf 权限 ──
//
// 每个 leaf 调用独立过 begin/dispatch 两侧同事务资格裁决：批准绑定 canonical
// payload hash + 签发时 manifest revision + actor/basis epoch；args 漂移/运行中
// 权限收紧/过期/异 actor/manifest 换版全部 fail-closed 拒绝（零执行零 occurrence）。
// 同 identity 冲突 = typed conflict reply（不改判、不重执行）；已派发失败 = unknown
// + claim 保留（不自动重放）。路由器直连用例证 CodeModeLeafRouter 的冲突 reply
// 形状（failure:'conflict' 必带 conflictReason/ordinal/occurrenceKey）。

const dir = makeTempDir('codemode-gateway-neg-');
afterAll(() => rmBestEffort(dir));

function run(
  db: CodeModeTestDb,
  script: string,
  localTools: readonly CodeModeLocalTool[],
): Promise<CodeModeRunResult> {
  return runCodeModeScript({
    services: db.services,
    layer: db.layer,
    conversationId: db.sessionId,
    callId: nextCallId(),
    projectPath: CODEMODE_TEST_PROJECT,
    actor: CODEMODE_TEST_ACTOR,
    script,
    scriptVersion: 'gateway-neg-1',
    localTools,
  });
}

/** echo + 可选同伴工具的通用负控播种 + 真实批准签发（顺序：manifest → 权限 → 决定）。 */
async function runEchoNegative(
  db: CodeModeTestDb,
  script: string,
  approve: (db: CodeModeTestDb, echo: CountingTool) => void,
  extraTools: readonly CodeModeLocalTool[] = [],
): Promise<{ result: CodeModeRunResult; echo: CountingTool }> {
  const echo = echoTool();
  const all = [echo as CodeModeLocalTool, ...extraTools];
  seedTools(
    db,
    all.map((tool) => ({ toolId: tool.toolId, revision: tool.manifestRevision })),
  );
  seedCodeModeManifests(db, all);
  approve(db, echo);
  const result = await run(db, script, all);
  return { result, echo };
}

/** 拒绝型 leaf 的通用断言：audit 唯一且 refused/dispatched=0，occurrence 未落盘。 */
function expectRefusedZeroEffect(
  db: CodeModeTestDb,
  result: CodeModeRunResult,
  expectedCode: string,
): void {
  const audits = db.layer.listLeafAudits(result.runKey);
  expect(audits).toHaveLength(1);
  expect(audits[0]!.name).toBe('echo');
  expect(audits[0]!.status).toBe('refused');
  expect(audits[0]!.dispatched).toBe(0);
  expect(audits[0]!.detail_json).toContain(expectedCode);
  // begin 拒绝 = occurrence 不落盘（零效果事实，不是 unknown claim）。
  expect(db.services.readOccurrence(audits[0]!.occurrence_key)).toBeUndefined();
}

describe('codemode gateway negatives (outer admission is NOT permanent leaf permission)', () => {
  it('args 漂移：对 {x:1} 的批准不能授权 {x:2} → decision-required 拒绝，零执行零 occurrence', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'args-drift.sqlite') });
    try {
      const { result, echo } = await runEchoNegative(
        db,
        'try { await tools.echo({ x: 2 }); return "called"; } catch (e) { return e.message; }',
        (d, tool) => approveToolCall(d, tool.toolId, { x: 1 }),
      );
      expect(result.resultKind).toBe('value');
      expect(result.value).toContain('decision-required');
      expect(echo.executions()).toBe(0);
      expectRefusedZeroEffect(db, result, 'decision-required');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('运行中父权限收紧：gate 执行时移除 echo 权限 → echo begin 即拒（policy-denied），零执行', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'tighten.sqlite') });
    try {
      let gateRuns = 0;
      const gate: CodeModeLocalTool = {
        name: 'gate',
        toolId: 'codemode.local.gate',
        manifestRevision: 'local-1',
        description: 'mid-run authority tightening probe',
        async execute() {
          gateRuns += 1;
          // 同 session 重签 authority，唯独去掉 tool:codemode.local.echo。
          db.services.authority.setAuthority({
            scope: 'session',
            scopeId: db.sessionId,
            actor: CODEMODE_TEST_ACTOR,
            projectPath: CODEMODE_TEST_PROJECT,
            permissions: ['tool:codemode.local.gate', 'tool:codemode.store', 'tool:codemode.load'],
          });
          return { tightened: true };
        },
      };
      const { result, echo } = await runEchoNegative(
        db,
        'await tools.gate({});\ntry { await tools.echo({ x: 1 }); return "echo-ok"; } catch (e) { return e.message; }',
        (d, tool) => {
          approveToolCall(d, tool.toolId, { x: 1 });
          approveToolCall(d, 'codemode.local.gate', {});
        },
        [gate],
      );
      // 实际拒绝码：权限检查先于决定检查 → policy-denied（missing permission
      // tool:codemode.local.echo）；旧批准同时因 basis epoch 递增失效，但权限
      // 缺失先命中——收紧语义不变（begin 侧 fail-closed）。
      expect(result.value).toContain('tool refused: policy-denied');
      expect(gateRuns).toBe(1);
      expect(echo.executions()).toBe(0);
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits.map((row) => `${row.name}:${row.status}:${row.dispatched}`)).toEqual([
        'gate:confirmed:1',
        'echo:refused:0',
      ]);
      expect(db.services.readOccurrence(audits[1]!.occurrence_key)).toBeUndefined();
    } finally {
      await db.close();
    }
  }, 30_000);

  it('过期批准：expiresAtMs 已过 → decision-invalid 拒绝', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'expired.sqlite') });
    try {
      const { result, echo } = await runEchoNegative(
        db,
        'try { await tools.echo({ x: 1 }); return "called"; } catch (e) { return e.message; }',
        (d, tool) =>
          approveToolCall(d, tool.toolId, { x: 1 }, { expiresAtMs: Date.now() - 60_000 }),
      );
      expect(result.value).toContain('decision-invalid');
      expect(echo.executions()).toBe(0);
      expectRefusedZeroEffect(db, result, 'decision-invalid');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('异 actor 批准：决定授予他人 → decision-invalid 拒绝', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'wrong-actor.sqlite') });
    try {
      const { result, echo } = await runEchoNegative(
        db,
        'try { await tools.echo({ x: 1 }); return "called"; } catch (e) { return e.message; }',
        (d, tool) => approveToolCall(d, tool.toolId, { x: 1 }, { actor: 'other-actor' }),
      );
      expect(result.value).toContain('decision-invalid');
      expect(echo.executions()).toBe(0);
      expectRefusedZeroEffect(db, result, 'decision-invalid');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('manifest 换版漂移：local-1 签发的批准不覆盖 local-2 请求 → stale-decision 拒绝', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'manifest-drift.sqlite') });
    try {
      // 目录先在 local-1（批准锚定 granted_tool_revision=local-1），再换版 local-2；
      // 工具按当前目录声明 local-2 → manifest 匹配通过，决定锚定 revision 不匹配
      // → stale-decision（R01：目录换版后旧批准 fail-closed）。
      seedTools(db, [{ toolId: 'codemode.local.echo', revision: 'local-1' }]);
      approveToolCall(db, 'codemode.local.echo', { x: 1 });
      db.services.authority.registerToolManifest({
        toolId: 'codemode.local.echo',
        revision: 'local-2',
        requiresConfirmation: true,
      });
      const echo = echoTool({ manifestRevision: 'local-2' });
      const result = await run(
        db,
        'try { await tools.echo({ x: 1 }); return "called"; } catch (e) { return e.message; }',
        [echo],
      );
      expect(result.value).toContain('stale-decision');
      expect(echo.executions()).toBe(0);
      expectRefusedZeroEffect(db, result, 'stale-decision');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('router 直连：同 identity 异 args → typed conflict reply（args-mismatch），execute 不重跑', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'conflict-reply.sqlite') });
    try {
      seedTools(db, [{ toolId: 'codemode.local.echo', revision: 'local-1' }]);
      const occurrenceKey = codeModeOccurrenceKey({
        outerKey: 'rk-b1',
        bindingDigest: 'bd-b1',
        ordinal: 1,
      });
      // 预铸同 identity occurrence（params {x:'other'}）：宿主 begin 资格裁决通过
      // 后落行 prepared——代表「宿主侧已先行 begin 的同键调用」。
      db.services.beginLeafOccurrence({
        occurrenceKey,
        toolId: 'codemode.local.echo',
        origin: 'shell.codemode',
        sessionId: db.sessionId,
        params: { x: 'other' },
        manifestRevision: 'local-1',
      });
      expect(db.services.readOccurrence(occurrenceKey)?.status).toBe('prepared');
      const router = new CodeModeLeafRouter({
        services: db.services,
        layer: db.layer,
        sessionId: db.sessionId,
        runKey: 'rk-b1',
        bindingDigest: 'bd-b1',
        budgets: resolveCodeModeBudgets(),
      });
      let executions = 0;
      const reply = await router.dispatch({
        leafKind: 'tool',
        name: 'echo',
        toolId: 'codemode.local.echo',
        manifestRevision: 'local-1',
        args: { x: 1 },
        execute: async () => {
          executions += 1;
          return null;
        },
      });
      expect(reply).toEqual({
        ok: false,
        message: 'operation conflict: args-mismatch',
        failure: 'conflict',
        conflictReason: 'args-mismatch',
        ordinal: 1,
        occurrenceKey,
      });
      expect(executions).toBe(0);
      const audits = db.layer.listLeafAudits('rk-b1');
      expect(audits).toHaveLength(1);
      expect(audits[0]!.status).toBe('conflict');
      expect(audits[0]!.dispatched).toBe(0);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('unknown claim 保留：execute 抛错 → unknown + claim；同 identity 在途再入 → in-flight 冲突不重执行', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'unknown-claim.sqlite') });
    try {
      seedTools(db, [{ toolId: 'codemode.local.echo', revision: 'local-1' }]);
      // 预铸 ordinal 2 的在途 occurrence（params 与后续 dispatch 一致）——代表
      // 「上一代 router 已 begin 未结算」的同 identity leaf。审计表 PK (run_key,
      // ordinal) 使同 run 同 ordinal 的第二次 startLeafAudit 不可达（真实同键
      // 重入在 run 层已被 beginRun typed 冲突守卫），in-flight 路径经此预铸直证。
      const inFlightKey = codeModeOccurrenceKey({
        outerKey: 'rk-b1',
        bindingDigest: 'bd-b1',
        ordinal: 2,
      });
      db.services.beginLeafOccurrence({
        occurrenceKey: inFlightKey,
        toolId: 'codemode.local.echo',
        origin: 'shell.codemode',
        sessionId: db.sessionId,
        params: { x: 1 },
        manifestRevision: 'local-1',
      });
      const router = new CodeModeLeafRouter({
        services: db.services,
        layer: db.layer,
        sessionId: db.sessionId,
        runKey: 'rk-b1',
        bindingDigest: 'bd-b1',
        budgets: resolveCodeModeBudgets(),
      });
      const unknownKey = codeModeOccurrenceKey({
        outerKey: 'rk-b1',
        bindingDigest: 'bd-b1',
        ordinal: 1,
      });
      const reply1 = await router.dispatch({
        leafKind: 'tool',
        name: 'echo',
        toolId: 'codemode.local.echo',
        manifestRevision: 'local-1',
        args: { x: 1 },
        execute: async () => {
          throw new Error('boom');
        },
      });
      expect(reply1).toMatchObject({
        ok: false,
        failure: 'unknown',
        message: 'tool failed (tool-error): boom',
      });
      expect(db.services.readOccurrence(unknownKey)?.status).toBe('unknown');
      const claimRow = db.adapter.transactionSync((tx) =>
        tx.getSync<{ claim_json: string | null }>(
          'SELECT claim_json FROM closure_pi_occurrences WHERE occurrence_key = ?',
          unknownKey,
        ),
      );
      expect(claimRow?.claim_json).toContain('tool-error');
      // 同 identity（同 args/manifest）在途再入 → typed in-flight 冲突；execute 不重跑。
      let reruns = 0;
      const reply2 = await router.dispatch({
        leafKind: 'tool',
        name: 'echo',
        toolId: 'codemode.local.echo',
        manifestRevision: 'local-1',
        args: { x: 1 },
        execute: async () => {
          reruns += 1;
          return { again: true };
        },
      });
      expect(reply2).toEqual({
        ok: false,
        message: 'operation conflict: in-flight',
        failure: 'conflict',
        conflictReason: 'in-flight',
        ordinal: 2,
        occurrenceKey: inFlightKey,
      });
      expect(reruns).toBe(0);
      // 首个 unknown claim 不被冲突路径触碰（不改判、不清除）。
      expect(db.services.readOccurrence(unknownKey)?.status).toBe('unknown');
      const audits = db.layer.listLeafAudits('rk-b1');
      expect(audits.map((row) => `${row.ordinal}:${row.status}`)).toEqual([
        '1:unknown',
        '2:conflict',
      ]);
    } finally {
      await db.close();
    }
  }, 30_000);
});
