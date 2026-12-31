// ── MR-2 M2_BINDING：pi-durable Registry 装配（E09 native registry 面）──
//
// 真实 registry 三层：
// 1. connectServer 产出的 Extension 装进**真实 runtime registry**（install →
//    snapshot().extension 解析 → uninstall 移除）——MR-3 集成接缝的实际形态。
// 2. extension 工具 execute 经合成 ToolExecutionApi（只供 conversationId/
//    callId/output/diagnostic——本 extension 的实际消费面）驱动真实
//    begin/executeMcpToolCall/settle SQLite 落账。
// 3. 完整 harness 模型 turn：ownerless conversation + faux 模型 emit
//    fauxToolCall → native 工具执行 → 确认后真实派发（E01/E09 端到端）。
import { describe, expect, test, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Extension, ToolExecutionApi } from '@earendil-works/pi-durable';
import { extensionOccurrenceKey } from '@closure/pi-runtime-host/mcp/durableBinding';
import {
  countServerToolCalls,
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeService,
  makeTempDir,
  openBindingRuntime,
  projectMcpJson,
  readLifecycleEvents,
  rmBestEffort,
  stdioServerEntry,
} from './bindingFixture';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import type { McpProjectService } from '@closure/pi-runtime-host/mcp/service';

const SERVER_ID = 'reg-srv';
const EXTENSION_NAME = `closure.mcp.${SERVER_ID}`;

let root: string;
let projectDir: string;
let lifecycleLog: string;
let runtime: ClosurePiDurableRuntime;
let service: McpProjectService;
let faux: ReturnType<typeof makeFauxModels>['faux'];
let extension: Extension;
let echoHostId: string;
let echoSafeName: string;

beforeAll(async () => {
  root = makeTempDir('mr2-bind-registry-');
  projectDir = path.join(root, 'project');
  lifecycleLog = path.join(root, 'lifecycle.log');
  const made = makeFauxModels();
  faux = made.faux;
  runtime = await openBindingRuntime({
    dbPath: dbPathIn(root),
    projectPath: projectDir,
    models: made.models,
  });
  service = makeService({
    runtime,
    projectPath: projectDir,
    credentialRootDir: path.join(root, 'creds'),
  }).service;
  service.loadConfig(
    projectMcpJson({
      [SERVER_ID]: stdioServerEntry({ lifecycleLog }),
    }),
  );
  const connected = await service.connectServer(SERVER_ID);
  extension = connected.extension;
  const echo = connected.entries.find((e) => e.remoteName === 'echo')!;
  echoHostId = echo.hostId;
  echoSafeName = echo.providerSafeName;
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

/** 合成 ToolExecutionApi：只提供本 extension 实际消费的面（output/diagnostic/
 * conversationId/callId），其余接口不在消费路径上。 */
function syntheticApi(conversationId: number, callId: string): ToolExecutionApi {
  return {
    conversationId: conversationId as ToolExecutionApi['conversationId'],
    callId,
    output: () => undefined,
    diagnostic: () => undefined,
  } as unknown as ToolExecutionApi;
}

function registryTool() {
  const resolved = runtime.registry.snapshot().extension(EXTENSION_NAME);
  expect(resolved).toBeDefined();
  const tool = (resolved?.tools ?? []).find((t) => t.name === echoSafeName);
  expect(tool).toBeDefined();
  return tool!;
}

describe('MR-2 M2_BINDING registry 装配（真实 runtime registry）', () => {
  test('未 install 前 snapshot 不解析；install 后按名解析（E09）', () => {
    expect(runtime.registry).toBeDefined();
    expect(runtime.registry.snapshot().extension(EXTENSION_NAME)).toBeUndefined();
    runtime.registry.install(extension);
    const resolved = runtime.registry.snapshot().extension(EXTENSION_NAME);
    expect(resolved?.name).toBe(EXTENSION_NAME);
  });

  test('execute → 真实准入/派发/结算落账（SQLite occurrence）', async () => {
    const conversationId = 42;
    const sessionId = String(conversationId);
    service.ensureSessionAuthority(sessionId);
    const args = { text: 'via-registry' };
    service.approveToolCall({ sessionId, hostId: echoHostId, params: args });

    const tool = registryTool();
    const result = await tool.execute(
      args as Record<string, unknown>,
      syntheticApi(conversationId, 'call-alpha'),
      BACKGROUND_CONTEXT as never,
    );
    const details = result['details'] as Record<string, unknown>;
    expect(details['settlement']).toBe('confirmed');
    expect(details['ok']).toBe(true);

    const key = extensionOccurrenceKey(sessionId, echoHostId, 'call-alpha');
    expect(runtime.services.readOccurrence(key)?.status).toBe('confirmed');
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(1);
  });

  test('同 callId 重复 execute → occurrence reused 幂等（零新派发）', async () => {
    const tool = registryTool();
    const args = { text: 'via-registry' };
    const result = await tool.execute(
      args as Record<string, unknown>,
      syntheticApi(42, 'call-alpha'),
      BACKGROUND_CONTEXT as never,
    );
    const details = result['details'] as Record<string, unknown>;
    expect(details['reused']).toBe(true);
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(1);
  });

  test('无决定 → fail closed isError（模型可见面是宿主闸门事实）', async () => {
    service.ensureSessionAuthority('43');
    const before = countServerToolCalls(readLifecycleEvents(lifecycleLog));
    const tool = registryTool();
    const result = await tool.execute(
      { text: 'refused' } as Record<string, unknown>,
      syntheticApi(43, 'call-refused'),
      BACKGROUND_CONTEXT as never,
    );
    expect(result['isError']).toBe(true);
    const details = result['details'] as Record<string, unknown>;
    expect((details['refusal'] as Record<string, unknown>)['code']).toBe('decision-required');
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(before);
  });

  test('uninstall → registry 解析移除（失效联动接缝）', () => {
    registryTool(); // 仍在
    // uninstall 按对象收（registry 以 extension.name 匹配，无论哪个对象实例）。
    runtime.registry.uninstall(extension);
    expect(runtime.registry.snapshot().extension(EXTENSION_NAME)).toBeUndefined();
  });

  test('完整 harness 模型 turn：faux toolCall → MCP 工具 → confirmed（E01/E09 端到端）', async () => {
    // 重装同一 extension（dispatch 闭包仍指向已连接 server）。
    runtime.registry.install(extension);

    const conversation = await runtime.harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        // AgentChange.extensions 在 creating commit 收对象（AgentState 存名字）。
        agent: { model: fauxModelRef(faux), extensions: [extension] },
      },
      BACKGROUND_CONTEXT,
    );
    const sessionId = String(conversation.id);
    service.ensureSessionAuthority(sessionId);
    const args = { text: 'harness-turn' };
    service.approveToolCall({ sessionId, hostId: echoHostId, params: args });

    const before = countServerToolCalls(readLifecycleEvents(lifecycleLog));
    // 工具调用须带显式 id + stopReason 'toolUse'，harness 才进入工具轮执行
    // （无 stopReason 的 toolCall part 不触发派发——lcm 测试同款形态）。
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall(echoSafeName, args, { id: 'call-harness-1' })], {
        stopReason: 'toolUse',
        responseId: 'r-tool-call',
      }),
      fauxAssistantMessage('工具结果收到，结束', { responseId: 'r-tool-done' }),
    ]);
    const submission = await conversation.submit(
      { type: 'input', content: '请调用 echo 工具' },
      BACKGROUND_CONTEXT,
    );
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    expect(settled.status).toBe('done');
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(before + 1);
  }, 30_000);
});
