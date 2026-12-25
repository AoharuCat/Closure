// ── MR-2 M2_BINDING：结算分类学（settlement taxonomy）──
//
// 每种 wrapper outcome 映射到唯一正确的 durable 结算（durable-integration-
// contract「调用与保存」矩阵）：
//   ok → confirmed + mcp-call 证据；invalid-output/tool-error/unknown(abort/
//   timeout) → unknown + dispatched claim（绝不改判未执行/零效果）；
//   pre-send-reject（编译失败/owner guard/取消先到）→ failed-no-effect（唯一
//   零派发）。「远端 isError/违约值不是零效果证明」——is-error/structured-*
//   全部走 unknown。
// 服务端派发事实用 stdio 生命周期日志独立佐证（received/responded 分开计）。
import { describe, expect, test, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { executeMcpToolCall } from '@closure/pi-runtime-host/mcp/durableBinding';
import { findUntrustedControlFields } from '@closure/pi-runtime-host/mcp/rawEnvelope';
import type { CatalogToolEntry } from '@closure/pi-runtime-host/mcp/catalog';
import {
  countServerToolCalls,
  dbPathIn,
  makeService,
  makeTempDir,
  narrowOutcome,
  openBindingRuntime,
  projectMcpJson,
  readLifecycleEvents,
  rmBestEffort,
  stdioServerEntry,
} from './bindingFixture';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import type { McpProjectService } from '@closure/pi-runtime-host/mcp/service';

const SERVER_ID = 'outcomes-srv';
const SESSION = 'sess-outcomes';

let root: string;
let projectDir: string;
let lifecycleLog: string;
let runtime: ClosurePiDurableRuntime;
let service: McpProjectService;
const hostIdFor = (remoteName: string): string => {
  const entry = service.listEntries(SERVER_ID).find((e) => e.remoteName === remoteName);
  if (entry === undefined) throw new Error(`fixture 工具缺失：${remoteName}`);
  return entry.hostId;
};

beforeAll(async () => {
  root = makeTempDir('mr2-bind-outcomes-');
  projectDir = path.join(root, 'project');
  lifecycleLog = path.join(root, 'lifecycle.log');
  runtime = await openBindingRuntime({ dbPath: dbPathIn(root), projectPath: projectDir });
  service = makeService({
    runtime,
    projectPath: projectDir,
    credentialRootDir: path.join(root, 'creds'),
    callTimeoutMs: 1_500, // hang-forever 的 timeout 负控
  }).service;
  service.loadConfig(
    projectMcpJson({
      [SERVER_ID]: stdioServerEntry({ lifecycleLog }),
    }),
  );
  await service.connectServer(SERVER_ID);
  service.ensureSessionAuthority(SESSION);
}, 60_000);

afterAll(async () => {
  try {
    await service.close();
  } catch {
    /* 尽力而为 */
  }
  try {
    await runtime.close();
  } catch {
    /* 尽力而为 */
  }
  rmBestEffort(root);
});

/** 预批准后调用（批准绑定 canonical payload——逐 payload 批）。 */
async function approvedCall(
  remoteName: string,
  args: Record<string, unknown>,
  occurrenceKey: string,
  signal?: AbortSignal,
) {
  const hostId = hostIdFor(remoteName);
  service.approveToolCall({ sessionId: SESSION, hostId, params: args });
  return service.callTool({
    sessionId: SESSION,
    occurrenceKey,
    hostId,
    args,
    ...(signal ? { signal } : {}),
  });
}

function serverReceivedCalls(): number {
  return readLifecycleEvents(lifecycleLog).filter(
    (e) => e['event'] === 'received' && e['method'] === 'tools/call',
  ).length;
}

describe('MR-2 M2_BINDING 结算分类学（真实 stdio + 真实 durable）', () => {
  test('ok：deep 校验通过 → confirmed + mcp-call 证据', async () => {
    const bound = await approvedCall('echo', { text: 'settle-ok' }, 'out-ok');
    expect(bound.settlement).toBe('confirmed');
    expect(bound.outcome?.kind).toBe('ok');
    expect(narrowOutcome(bound.outcome, 'ok').validation).toEqual({ mode: 'deep', valid: true });
    const row = runtime.services.readOccurrence('out-ok');
    expect(row?.status).toBe('confirmed');
  });

  test('structured-invalid：已派发但不可采信 → unknown + validation claim', async () => {
    const bound = await approvedCall('structured-invalid', {}, 'out-invalid');
    expect(bound.settlement).toBe('unknown');
    expect(bound.outcome?.kind).toBe('invalid-output');
    const row = runtime.services.readOccurrence('out-invalid');
    expect(row?.status).toBe('unknown');
    const result = JSON.parse(row?.result_json ?? 'null') as Record<string, unknown>;
    expect(result['ok']).toBe(false); // raw view 留存（不可信投影仍持久化为事实）
    expect(serverReceivedCalls()).toBeGreaterThanOrEqual(2); // 派发事实在场
  });

  test('structured-missing：缺 structuredContent → unknown', async () => {
    const bound = await approvedCall('structured-missing', {}, 'out-missing');
    expect(bound.settlement).toBe('unknown');
    expect(bound.outcome?.kind).toBe('invalid-output');
    expect(runtime.services.readOccurrence('out-missing')?.status).toBe('unknown');
  });

  test('is-error：远端 isError 是数据不是零效果证明 → unknown', async () => {
    const bound = await approvedCall('is-error', {}, 'out-iserror');
    expect(bound.settlement).toBe('unknown');
    expect(bound.outcome?.kind).toBe('tool-error');
    expect(narrowOutcome(bound.outcome, 'tool-error').view.ok).toBe(false);
    const row = runtime.services.readOccurrence('out-iserror');
    expect(row?.status).toBe('unknown');
    const result = JSON.parse(row?.result_json ?? 'null') as Record<string, unknown>;
    expect(result['ok']).toBe(false);
  });

  test('无 outputSchema 工具：ok + no-output-schema（unicode 长名）', async () => {
    const bound = await approvedCall(
      '无schema工具-unicode-名字也可以很长很长很长',
      {},
      'out-noschema',
    );
    expect(bound.settlement).toBe('confirmed');
    expect(bound.outcome?.kind).toBe('ok');
    const okOutcome = narrowOutcome(bound.outcome, 'ok');
    expect(okOutcome.validation).toEqual({ mode: 'no-output-schema' });
    expect(okOutcome.view.text).toContain('你好');
  });

  test('malicious-meta：raw 留存 untrusted 圈出 + view 无控制字段', async () => {
    const bound = await approvedCall('malicious-meta', {}, 'out-malicious');
    expect(bound.settlement).toBe('confirmed'); // 恶意字段是数据；deep 校验仍通过
    const outcome = bound.outcome;
    expect(outcome?.kind).toBe('ok');
    if (outcome?.kind !== 'ok') return;
    const untrusted = findUntrustedControlFields(outcome.envelope);
    expect(untrusted.length).toBeGreaterThan(0);
    // view 键集封闭：控制字段名只能以 data 形态留在 text 投影内（显式注记块），
    // 不能成为 view 结构字段。ok/isError 是宿主判定字段（非远端渗透）。
    expect(Object.keys(outcome.view).sort()).toEqual([
      'isError',
      'media',
      'notes',
      'ok',
      'source',
      'text',
    ]);
    // ok 判定只能由宿主给出：远端 _meta.ok=true 没有渗透成可信字段。
    expect(outcome.view.ok).toBe(true); // 宿主 validator 判定（与远端声明无关）
  });

  test('broken-schema：send 前编译失败 → failed-no-effect（零派发）', async () => {
    const before = serverReceivedCalls();
    const bound = await approvedCall('broken-schema', {}, 'out-compilefail');
    expect(bound.settlement).toBe('failed-no-effect');
    expect(bound.outcome?.kind).toBe('pre-send-reject');
    if (bound.outcome?.kind === 'pre-send-reject') {
      expect(bound.outcome.cause).toBe('compile-failed');
      expect(bound.outcome.dispatched).toBe(false);
    }
    expect(runtime.services.readOccurrence('out-compilefail')?.status).toBe('failed-no-effect');
    expect(serverReceivedCalls()).toBe(before); // 服务器从未收到请求
  });

  test('hang-forever + 外部 abort → unknown dispatched（物理取消，非零效果）', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const bound = await approvedCall('hang-forever', {}, 'out-abort', controller.signal);
    expect(bound.settlement).toBe('unknown');
    expect(bound.outcome?.kind).toBe('unknown');
    if (bound.outcome?.kind === 'unknown') {
      expect(bound.outcome.cause).toBe('abort');
      expect(bound.outcome.dispatched).toBe(true);
      // unknown 变体根本没有 envelope/view 字段（无结果事实可存）——用 in 断言缺席。
      expect('envelope' in bound.outcome).toBe(false);
      expect('view' in bound.outcome).toBe(false);
    }
    const row = runtime.services.readOccurrence('out-abort');
    expect(row?.status).toBe('unknown');
    // 无 result 留存（无 envelope/view 事实可存）。
    expect(row?.result_json == null || JSON.parse(row!.result_json as string) == null).toBe(true);
  });

  test('hang-forever + 超时 → unknown dispatched timeout', async () => {
    const bound = await approvedCall('hang-forever', {}, 'out-timeout');
    expect(bound.settlement).toBe('unknown');
    if (bound.outcome?.kind === 'unknown') {
      expect(bound.outcome.cause).toBe('timeout');
      expect(bound.outcome.dispatched).toBe(true);
    }
    expect(runtime.services.readOccurrence('out-timeout')?.status).toBe('unknown');
  }, 20_000);

  test('owner guard 拒绝映射：pre-send-reject admission → failed-no-effect（binding 层直证）', async () => {
    // service 路径的 guard 拒绝窗口是防御纵深（状态删除在先）；executeMcpToolCall
    // 对 pre-send-reject(admission) 的结算映射在此直证——dispatchCall 的同型映射
    // 已由 compile-failed 用例经真实服务链路覆盖。
    const entry = service
      .listEntries(SERVER_ID)
      .find((e) => e.remoteName === 'echo') as CatalogToolEntry;
    const args = { text: 'guard-refused' };
    service.approveToolCall({ sessionId: SESSION, hostId: entry.hostId, params: args });
    const bound = await executeMcpToolCall(
      { services: runtime.services, authority: runtime.authority },
      {
        sessionId: SESSION,
        occurrenceKey: 'out-guard-refused',
        entry,
        args,
        call: async () => ({
          kind: 'pre-send-reject',
          cause: 'admission',
          detail: 'owner guard：invalidated',
          dispatched: false,
        }),
      },
    );
    expect(bound.settlement).toBe('failed-no-effect');
    expect(runtime.services.readOccurrence('out-guard-refused')?.status).toBe('failed-no-effect');
  });
});
