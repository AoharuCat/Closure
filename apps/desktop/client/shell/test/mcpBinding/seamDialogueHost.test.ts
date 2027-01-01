// ── MR-2 M2_BINDING：MR3 已应用接缝（dialogueHost mcp lane）实测 ──
//
// 只读消费 MR3 在 main/runtime/piDurable/dialogueHost.ts 的实际装配：
//   Seam A：lane.connectServer → buildMcpToolExtension 产物以
//           `closure.mcp.<serverId>` install 进本 host 的真实 runtime registry；
//           disconnectServer → uninstall；重连 → 同名原位替换。registry 级
//           install/uninstall 解析证据在 registryExtension.test（真实 registry）。
//   Seam B：service 与 host runtime 共享 actor/projectPath——extension execute
//           的 beginLeafOccurrence 在 host 自己的 services/authority 上落账
//           （registryExtension.test 同款 extension 对象直证）。
//   native-turn 端口曝光契约：executeTurn 恒以 configure({tools: input.tools…})
//           折成**名字过滤表**（applyAgentChange 契约）——tools:[] = 显式空过滤
//           表 → 模型 wire 零工具。installed MCP extension 不会隐式进入 native
//           turn 的模型面（无新的默认启用产品行为；MCP 工具只能由 D3 消费者经
//           input.tools 显式准入或由 extension-selection 会话显式选择）。
import { describe, expect, test, beforeAll, afterAll, vi } from 'vitest';
import { join } from 'node:path';
import {
  createFullLoadPhaseDiagnostics,
  phaseErrorClass,
} from '../fixtures/fullLoadPhaseDiagnostics';

const phases = createFullLoadPhaseDiagnostics('mcp-seam');

// dialogueHost → modelsGateway → modelGatewayIpc 会拉 electron/db 单例；mock 掉
// （piDurable 测试族零 electron 依赖纪律，d2DialogueLanes.test 同形）。
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (importOriginal) => {
  const { mirrorModelMock } = await import('../piDurable/fixtures/mockModelPort');
  const config = {
    keys: [
      {
        id: 'mcp-seam-key',
        name: 'Owned native responder',
        protocol: 'openai-compatible' as const,
        baseUrl: 'https://fixture.invalid/v1',
        apiKey: 'synthetic',
        models: [
          {
            id: 'mcp-seam-model',
            alias: 'Owned responder',
            capability: 'text' as const,
            enabled: true,
          },
        ],
      },
    ],
  };
  return mirrorModelMock(importOriginal, async (imp) => {
    const actual =
      await imp<typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution')>();
    return {
      resolveModel: (ref: { keyId: string; modelId: string }) => actual.resolveModel(ref, config),
      handleGenerateText: async (): Promise<never> => {
        throw new Error(
          'mcpBinding seam fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
        );
      },
      handleGenerateTextStream: async (): Promise<never> => {
        throw new Error(
          'mcpBinding seam fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
        );
      },
    };
  });
});

import '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';

import type {
  PiNativeTurnEvent,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  countServerToolCalls,
  makeTempDir,
  projectMcpJson,
  readLifecycleEvents,
  rmBestEffort,
  stdioServerEntry,
  waitForPidExit,
} from './bindingFixture';

const MODEL_KEY_ID = 'mcp-seam-key';
const MODEL_ID = 'mcp-seam-model';
const MODEL_USAGE = { promptTokens: 9, completionTokens: 4, totalTokens: 13 } as const;
const SERVER_ID = 'seam-srv';

/** 逐调用脚本化 gateway 派发（d2DialogueLanes DispatchScript 同形，最小化）。 */
class DispatchScript {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly handlers: ((call: GatewayDispatchCall) => Promise<TextGenerationResponse>)[] =
    [];

  push(handler: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>): void {
    this.handlers.push(handler);
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const handler = this.handlers.shift();
    if (handler === undefined) {
      throw new Error(
        `mcp seam fixture: unexpected gateway dispatch #${this.calls.length} (script exhausted)`,
      );
    }
    return handler(call);
  };
}

function textResponse(text: string): TextGenerationResponse {
  return { model: MODEL_ID, text, finishReason: 'stop', usage: { ...MODEL_USAGE } };
}

/** wire 请求上的 function 工具名集合（接缝证据：installed extension 到达模型面）。 */
function wireToolNames(call: GatewayDispatchCall): string[] {
  const request = call.payload.request as { tools?: { function?: { name?: string } }[] };
  return (request.tools ?? [])
    .map((tool) => tool.function?.name ?? '')
    .filter((name) => name.length > 0);
}

let root: string;
let projectDir: string;
let lifecycleLog: string;
let script: DispatchScript;
let host: ClosureDialogueHost;
let echoSafeName: string;
let echoHostId: string;
const childPids: number[] = [];

beforeAll(async () => {
  phases.record('before-all-start');
  root = makeTempDir('mr2-bind-seam-');
  projectDir = join(root, 'project');
  lifecycleLog = join(root, 'lifecycle.log');
  script = new DispatchScript();
  phases.record('host-open-start');
  host = await openClosureDialogueHost({
    projectPath: projectDir,
    gateway: createGatewayModels({ gatewayDispatch: script.dispatch }),
  });
  phases.record('host-open-complete');
  await host.mcp.loadConfig(
    projectMcpJson({
      [SERVER_ID]: stdioServerEntry({ lifecycleLog }),
    }),
  );
  phases.record('initial-connect-start');
  const connected = await host.mcp.connectServer(SERVER_ID);
  phases.record('initial-connect-complete', { childPid: connected.status.childPid });
  expect(connected.extensionName).toBe(`closure.mcp.${SERVER_ID}`);
  expect(connected.status.state).toBe('connected');
  childPids.push(connected.status.childPid!);
  const echo = connected.entries.find((e) => e.remoteName === 'echo');
  if (echo === undefined) throw new Error('seam fixture: echo tool missing from connected entries');
  echoSafeName = echo.providerSafeName;
  echoHostId = echo.hostId;
  phases.record('before-all-complete');
}, 60_000);

afterAll(async () => {
  phases.record('after-all-start');
  try {
    try {
      phases.record('host-close-start');
      await host.close();
      phases.record('host-close-complete');
    } catch (error) {
      phases.record('host-close-error', { errorClass: phaseErrorClass(error) });
      /* 幂等/尽力而为：保留原 hook 的 catch 语义。 */
    }
    for (const [index, pid] of childPids.entries()) {
      phases.record('pid-wait-start', { index, childPid: pid });
      try {
        const exited = await waitForPidExit(pid);
        phases.record('pid-wait-complete', { index, childPid: pid, exited });
      } catch (error) {
        phases.record('pid-wait-error', {
          index,
          childPid: pid,
          errorClass: phaseErrorClass(error),
        });
        throw error;
      }
    }
    phases.record('cleanup-start');
    try {
      rmBestEffort(root);
      phases.record('cleanup-returned');
    } catch (error) {
      phases.record('cleanup-error', { errorClass: phaseErrorClass(error) });
      throw error;
    }
    phases.record('after-all-complete');
  } finally {
    phases.close();
  }
});

/** 一次 native turn（无 host 工具——MCP extension 不经 input.tools 隐式进入）。 */
async function runTurn(sessionId: string, requestId: string, events: PiNativeTurnEvent[]) {
  const input: PiNativeTurnInput = {
    sessionId,
    projectPath: projectDir,
    userContent: 'please call the echo tool',
    requestId,
    tools: [],
    modelRef: { keyId: MODEL_KEY_ID, modelId: MODEL_ID },
    permissionMode: 'default',
    abort: new AbortController().signal,
    onEvent: (event) => {
      events.push(event);
    },
  };
  return host.ports.runNativeTurn(input, async () => {
    throw new Error('seam fixture: input.tools executeTool reached (expected none)');
  });
}

describe('MR-2 M2_BINDING × MR3 已应用接缝（dialogueHost.mcp lane）', () => {
  test('connect：extension 名冻结 + 条目登记 + 生产 lane 状态', () => {
    expect(echoHostId.startsWith(`mcp:${SERVER_ID}:`)).toBe(true);
    const servers = host.mcp.listServers();
    const seam = servers.find((s) => s.serverId === SERVER_ID);
    expect(seam).toBeDefined();
    expect(seam?.connected).toBe(true);
  });

  test('native-turn 端口：tools:[] = 显式空过滤表，installed extension 不隐式进入 wire', async () => {
    // executeTurn 契约：configure({tools: input.tools…}) 被 applyAgentChange 折成
    // 名字过滤表；[] 是数组（非 undefined）→ 空过滤 → 模型面零工具。installed
    // MCP extension 不隐式曝光（无新的默认启用行为——MCP 工具须经 D3 消费者
    // 显式准入）。turn 事件里也不得出现工具执行。
    const events: PiNativeTurnEvent[] = [];
    let round1Tools: string[] | undefined;
    script.push(async (call) => {
      round1Tools = wireToolNames(call);
      return textResponse('no tools offered this turn');
    });
    const result = await runTurn('sess-seam', 'turn:sess-seam:u1', events);
    expect(result.status).toBe('completed');
    expect(round1Tools).toEqual([]);
    expect(events.some((event) => event.kind === 'tool')).toBe(false);
    // 零服务端派发（模型没拿到工具，也无执行）。
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(0);
  }, 30_000);

  test('disconnect → lane 摘除；重连 → 同名 extension 原位替换 + 新 generation', async () => {
    await host.mcp.disconnectServer(SERVER_ID, 'seam-test-done');
    const seam = host.mcp.listServers().find((s) => s.serverId === SERVER_ID);
    expect(seam?.connected).not.toBe(true);

    // 重连经 lane：install 按名原位替换（Seam A 重连语义）。disconnect 已整体
    // 摘除 owner（决定/权限联动撤销在 durableLifecycle 直证）；fresh owner 的
    // generation 从 1 起算——不假设跨 owner 单调。
    const reconnected = await host.mcp.connectServer(SERVER_ID);
    expect(reconnected.extensionName).toBe(`closure.mcp.${SERVER_ID}`);
    expect(reconnected.status.state).toBe('connected');
    expect(reconnected.status.connectionGeneration).toBeGreaterThanOrEqual(1);
    childPids.push(reconnected.status.childPid!);
    const echoAgain = reconnected.entries.find((e) => e.remoteName === 'echo');
    expect(echoAgain?.providerSafeName).toBe(echoSafeName);

    // 新会话 native turn 仍是精确选择：重装后的 extension 同样不隐式进入 wire。
    const events: PiNativeTurnEvent[] = [];
    let round1Tools: string[] | undefined;
    script.push(async (call) => {
      round1Tools = wireToolNames(call);
      return textResponse('still exact per-turn selection');
    });
    const result = await runTurn('sess-seam-after-dc', 'turn:sess-seam-after-dc:u1', events);
    expect(result.status).toBe('completed');
    expect(round1Tools).toEqual([]);
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(0);
  }, 30_000);
});
