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
} from './codeModeFixture';
import type { CodeModeTestDb } from './codeModeFixture';

// ── M5 冒烟：真 Worker/WASM + 真 gateway + 真 layer 的端到端正控 ──
//
// 这是后续三个并行 leaf（VM/资源、MCP/权限负控、store/审计/late facts）的
// 接口冻结基线：脚本经 pinned pi-codemode worker 真执行，每个 nested call 过
// 真 PiGatewayServices 三明治，事实落 closure_codemode 层。失败 = 冻结接口
// 有误，先修接口再放 leaf。

const dir = makeTempDir('codemode-smoke-');
afterAll(() => rmBestEffort(dir));

async function runScript(
  db: CodeModeTestDb,
  script: string,
  options: { tools?: Parameters<typeof seedTools>[1]; budgets?: Record<string, number> } = {},
): Promise<CodeModeRunResult> {
  const echo = echoTool();
  seedTools(db, [
    { toolId: echo.toolId, revision: echo.manifestRevision },
    ...(options.tools ?? []),
  ]);
  seedCodeModeManifests(db, [echo]);
  // 真实批准面：本地工具默认 requiresConfirmation（生产合同），正控签发
  // 真实 decision（锚定 canonical args），不走免确认旁路。
  approveToolCall(db, echo.toolId, { x: 1 });
  return runCodeModeScript({
    services: db.services,
    layer: db.layer,
    conversationId: db.sessionId,
    callId: nextCallId(),
    projectPath: CODEMODE_TEST_PROJECT,
    actor: CODEMODE_TEST_ACTOR,
    script,
    scriptVersion: 'smoke-1',
    localTools: [echo],
    ...(options.budgets === undefined ? {} : { budgets: options.budgets }),
  });
}

describe('codemode end-to-end smoke (real worker + real gateway + real layer)', () => {
  it('executes a pure script in a real QuickJS worker and returns its value', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'pure.sqlite') });
    try {
      const result = await runScript(db, 'return 1 + 1');
      expect(result.status).toBe('completed');
      expect(result.resultKind).toBe('value');
      expect(result.value).toBe(2);
      expect(result.partial).toBeUndefined();
      expect(db.layer.listLeafAudits(result.runKey)).toHaveLength(0);
      // run 行完整落库：脚本原文不可截断（MR-5-AC-06）。
      expect(result.run.script_source).toBe('return 1 + 1');
      expect(result.run.status).toBe('completed');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('routes a nested tool call through the real leaf gateway sandwich', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'leaf.sqlite') });
    try {
      const result = await runScript(db, 'const r = await tools.echo({ x: 1 }); return r;');
      expect(result.status).toBe('completed');
      expect(result.value).toEqual({ echoed: { x: 1 }, n: 1 });
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.name).toBe('echo');
      expect(audits[0]!.status).toBe('confirmed');
      expect(audits[0]!.dispatched).toBe(1);
      // 真 gateway occurrence 同步确认（codemode|<runKey>|… 键形态）。
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)?.status).toBe('confirmed');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('store_value/load_value are host-committed durable facts, not a memory snapshot', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'store.sqlite') });
    try {
      const script =
        'await tools.store_value({ key: "k1", value: { a: 1 } });\n' +
        'return await tools.load_value({ key: "k1" });';
      const result = await runScript(db, script);
      expect(result.status).toBe('completed');
      expect(result.value).toMatchObject({ found: true, key: 'k1', version: 1, value: { a: 1 } });
      // 宿主层行真实存在（持久 ACK；与 VM 快照无关）。
      const entry = db.layer.readStoreEntry(result.runKey, 'k1');
      expect(entry).toBeDefined();
      expect(JSON.parse(entry!.valueJson)).toEqual({ a: 1 });
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits.map((row) => `${row.name}:${row.status}`).sort()).toEqual([
        'load_value:confirmed',
        'store_value:confirmed',
      ]);
    } finally {
      await db.close();
    }
  }, 30_000);
});
