import { afterAll, describe, expect, it } from 'vitest';
import type { ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable';
import {
  CODEMODE_EXTENSION_NAME,
  CODEMODE_TOOL_NAME,
  buildCodeModeExtension,
  readCodeModeRun,
} from '@closure/pi-runtime-host/runtime/codeMode';
import type { Extension } from '@earendil-works/pi-durable';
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

// ── M5 C16：Durable registry outer extension 面（closure.codemode/code_mode）──
//
// 覆盖：persistent critical latch 期间 outer fail-closed（D-PORT-03 同语义：
// 闩上即无新 outer run，不是静默降级）；typed 参数拒收（空脚本/未知 toolNames
// = 零 run 行）；正常路径经 runner 落 run 行 + 有界最终输出进 api.output；
// toolNames 子集只收窄目录（store 未选即不在 tools 命名空间）。
// 真 registry/harness 端到端 dispatch = MR3 factory 接线缝（boundary
// proposal P2）后续义务，此处以最小 ToolExecutionApi double 驱动 execute，
// 不冒充公开装配通过。

const dir = makeTempDir('codemode-outer-');
afterAll(() => rmBestEffort(dir));

interface ApiDouble {
  conversationId: string;
  callId: string;
  taskId?: string;
  outputs: string[];
  diagnostics: Array<{ severity: string; message: string; code?: string }>;
}

function makeApi(conversationId: string, callId: string): ApiDouble & ToolExecutionApi {
  const double: ApiDouble = {
    conversationId,
    callId,
    outputs: [],
    diagnostics: [],
  };
  return {
    ...double,
    output(chunk: string) {
      double.outputs.push(chunk);
    },
    diagnostic(diagnostic: { severity: string; message: string; code?: string }) {
      double.diagnostics.push(diagnostic);
    },
  } as ApiDouble & ToolExecutionApi;
}

function outerTool(
  db: CodeModeTestDb,
  localTools: Parameters<typeof buildCodeModeExtension>[0]['localTools'],
) {
  const extension: Extension = buildCodeModeExtension({
    deps: { services: db.services },
    layer: db.layer,
    projectPath: CODEMODE_TEST_PROJECT,
    actor: CODEMODE_TEST_ACTOR,
    localTools,
  });
  expect(extension.name).toBe(CODEMODE_EXTENSION_NAME);
  const tool = extension.tools?.[0] as ToolRegistration | undefined;
  expect(tool?.name).toBe(CODEMODE_TOOL_NAME);
  return tool!;
}

async function callOuter(
  db: CodeModeTestDb,
  args: Record<string, unknown>,
  options: { localTools?: Parameters<typeof buildCodeModeExtension>[0]['localTools'] } = {},
): Promise<{ result: { isError?: boolean; details?: unknown }; api: ApiDouble; callId: string }> {
  const callId = nextCallId('outer');
  const api = makeApi(db.sessionId, callId);
  const tool = outerTool(db, options.localTools);
  const result = await tool.execute(args as never, api, undefined as never);
  return { result, api, callId };
}

describe('codemode outer extension (closure.codemode / code_mode)', () => {
  it('fails closed with zero runs while the durable admission latch is set', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'latch.sqlite') });
    try {
      db.services.latchAdmission('test critical save failed');
      const { result, api, callId } = await callOuter(db, { script: 'return 1' });
      expect(result.isError).toBe(true);
      expect(api.outputs.join('')).toContain('[code_mode refused: durable admission latch is set]');
      expect(api.diagnostics.some((entry) => entry.code === 'latched')).toBe(true);
      expect((result.details as { refusal: string }).refusal).toBe('latched');
      // 闩上 = 无新 run 行、无 leaf 审计（不产生任何待收账事实）。
      expect(readCodeModeRun(db.layer, db.sessionId, callId)).toBeUndefined();
      expect(db.services.isLatched()).toBe(true);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('rejects an empty script and an unknown toolNames entry without creating a run', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'refusals.sqlite') });
    try {
      const empty = await callOuter(db, { script: '' });
      expect(empty.result.isError).toBe(true);
      expect((empty.result.details as { refusal: string }).refusal).toBe('invalid-script');
      expect(readCodeModeRun(db.layer, db.sessionId, empty.callId)).toBeUndefined();

      const unknown = await callOuter(db, { script: 'return 1', toolNames: ['not_in_catalog'] });
      expect(unknown.result.isError).toBe(true);
      expect(unknown.result.details as { refusal: string; name: string }).toMatchObject({
        refusal: 'unknown-tool-name',
        name: 'not_in_catalog',
      });
      expect(readCodeModeRun(db.layer, db.sessionId, unknown.callId)).toBeUndefined();
    } finally {
      await db.close();
    }
  }, 30_000);

  it('runs a pure script through the extension with bounded final output and a durable run row', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'pure.sqlite') });
    try {
      const { result, api, callId } = await callOuter(db, { script: 'return 40 + 2' });
      expect(result.isError).toBeUndefined();
      const details = result.details as { status: string; resultKind: string; runKey: string };
      expect(details.status).toBe('completed');
      expect(details.resultKind).toBe('value');
      expect(api.outputs.join('')).toBe('42');
      const run = readCodeModeRun(db.layer, db.sessionId, callId);
      expect(run?.status).toBe('completed');
      expect(run?.script_source).toBe('return 40 + 2');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('narrows the catalog with toolNames: unselected store leaves are absent, selected tools still work', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'subset.sqlite') });
    try {
      const echo = echoTool();
      seedTools(db, [{ toolId: echo.toolId, revision: echo.manifestRevision }]);
      seedCodeModeManifests(db, [echo]);
      approveToolCall(db, echo.toolId, { x: 5 });

      const script =
        'const n = (await tools.echo({ x: 5 })).n; return ALL_TOOLS.map((t) => t.name).sort().join(",") + "/" + n;';
      const { result, api } = await callOuter(
        db,
        { script, toolNames: ['echo'] },
        { localTools: [echo] },
      );
      expect(result.isError).toBeUndefined();
      // 子集只收窄：脚本可见目录恰为 echo（store_value/load_value 未被选择
      // 即不在 tools/ALL_TOOLS 面；stock proxy 对缺席成员是 typed 缺席）。
      expect(api.outputs.join('')).toBe('echo/1');
      // 子集只收窄：echo leaf 正常过 gateway；store leaf 未被选择即不存在。
      const details = result.details as { runKey: string };
      const rows = db.layer.listLeafAudits(details.runKey);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.name).toBe('echo');
      expect(rows[0]!.status).toBe('confirmed');
      expect(echo.executions()).toBe(1);
    } finally {
      await db.close();
    }
  }, 30_000);
});
