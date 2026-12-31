import { finiteHttpModelResolver } from './finiteModelResolver';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；本文件
// 恒经 createGatewayModels({ gatewayDispatch }) 注入脚本响应（d2DialogueLanes /
// d2ChildLanes 同款 mock + 注入纪律——piDurable 测试族零 electron 依赖）。
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'd3 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'd3 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
  })),
);

import type {
  PiNativeChildInput,
  PiNativeChildResult,
  PiNativeToolCall,
  PiNativeToolExecutionResult,
  PiNativeToolSpec,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';

// ── MR-3 D3 fixture leaf：宿主侧 stop markers 工具轮边界（writer/verifier 循环车道）──
//
// 经 openClosureDialogueHost({ resolveExternalModel: finiteHttpModelResolver([{ keyId: MODEL_KEY_ID, modelId: MODEL_ID }]), gateway: createGatewayModels({ gatewayDispatch }) }) 的
// 进程内注入缝驱动生产 dialogueHost.runNativeChild（child lane = D3 链段循环适配车道，
// makeChainNativeLoopFactory 的 runNativeDialogueTurn(lane:'child') 终点）。覆盖：
// 1. 标记出现在「工具轮之后的 assistant 消息」且该消息仍带 toolCalls → 工具结果
//    完整回填后本轮在 tools barrier 收束——无后继模型派发（派发计数钉死）。
// 2. 标记命中在正文中段（标记后还有正文）+ 同消息 toolCalls → 同一策略：工具执行、
//    轮收束、正文不截断（afterResponse 拼接全部 text parts 判命中）。
// 3. stopMarkers undefined → stock D2 语义回归锚：正文含标记子串也不触发边界，
//    模型继续到自然 turn_end。
// 4. stopMarkers 已登记但从未命中 → 自然 turn_end，最终正文全文不截断。
//
// 夹具纪律（d2 先例）：逐调用脚本化 DispatchScript（越界派发响亮失败——「无后继
// 派发」断言的失败形态即脚本耗尽错误）；每用例独立 tmp projectPath（独立
// .orison/runtime/pi-durable.sqlite）；每 host 必 close；零网络零凭据。

const MODEL_KEY_ID = 'd3sm-fixture-key';
const MODEL_ID = 'd3sm-fixture-model';
const MODEL_USAGE = { promptTokens: 10, completionTokens: 5, totalTokens: 15 } as const;
const STOP_MARKER = '<RESEARCH_BRIEF_READY>';

type DispatchHandler = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

/** 逐调用脚本化 gateway 派发；越界派发（脚本耗尽）显式失败。 */
class DispatchScript {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly handlers: DispatchHandler[] = [];

  push(handler: DispatchHandler): void {
    this.handlers.push(handler);
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const handler = this.handlers.shift();
    if (handler === undefined) {
      throw new Error(
        `d3sm fixture: unexpected gateway dispatch #${this.calls.length} (script exhausted)`,
      );
    }
    return handler(call);
  };
}

function textResponse(text: string): TextGenerationResponse {
  return { model: MODEL_ID, text, finishReason: 'stop', usage: { ...MODEL_USAGE } };
}

/** 文本 + 工具调用同帧（D3 核心形态：标记随带 toolCalls 的 assistant 消息出现）。 */
function mixedResponse(
  text: string,
  toolCalls: { id: string; name: string; arguments: string }[],
): TextGenerationResponse {
  return { model: MODEL_ID, text, finishReason: 'tool_use', toolCalls, usage: { ...MODEL_USAGE } };
}

function toolResponse(
  toolCalls: { id: string; name: string; arguments: string }[],
): TextGenerationResponse {
  return mixedResponse('', toolCalls);
}

function toolSpec(id: string): PiNativeToolSpec {
  return {
    id,
    description: `d3sm fixture tool ${id}`,
    parametersJson: {
      type: 'object',
      properties: { query: { type: 'string' } },
      additionalProperties: true,
    },
  };
}

function toolCall(
  id: string,
  args: Record<string, unknown> = { query: '林昭' },
): {
  id: string;
  name: string;
  arguments: string;
} {
  return { id, name: 'query_story', arguments: JSON.stringify(args) };
}

type ChildOverrides = {
  childSessionId: string;
  taskPrompt: string;
  requestId: string;
} & Partial<Omit<PiNativeChildInput, 'childSessionId' | 'taskPrompt' | 'requestId'>>;

function childInput(projectPath: string, overrides: ChildOverrides): PiNativeChildInput {
  return {
    parentSessionId: 'd3sm-parent',
    projectPath,
    role: 'draft-writer-agent',
    systemPrompt: 'd3sm fixture system prompt',
    tools: [toolSpec('query_story')],
    modelRef: { keyId: MODEL_KEY_ID, modelId: MODEL_ID },
    permissionMode: 'edit',
    abort: new AbortController().signal,
    ...overrides,
  };
}

function recordingExecute(
  log: PiNativeToolCall[],
): (call: PiNativeToolCall) => Promise<PiNativeToolExecutionResult> {
  return async (call) => {
    log.push(call);
    const result: PiNativeToolExecutionResult = {
      output: `d3sm-tool-out:${call.toolName}:${call.callId}`,
    };
    return result;
  };
}

async function expectCompleted(
  result: PiNativeChildResult,
): Promise<{ content: string; nativeConversationId: string }> {
  if (result.status !== 'completed') {
    throw new Error(`d3sm fixture: expected completed child result, got ${JSON.stringify(result)}`);
  }
  return result;
}

const openedHosts: ClosureDialogueHost[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rmBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows EPERM：尽力清理，不阻断收尾。
  }
}

afterEach(async () => {
  while (openedHosts.length > 0) {
    const host = openedHosts.pop();
    if (host !== undefined) await host.close();
  }
});

afterAll(() => {
  _setModelConfigDirForTest(null);
  for (const dir of tempDirs) rmBestEffort(dir);
});

// hermetic 模型配置（10-17 依赖现代化）：readModelConfigFromDisk 默认读真实
// ~/.orison/model——开发机存 safeStorage v10 密钥时 Electron-as-Node 车道无
// safeStorage，decrypt 抛 SecretDecryptionError。重定向到空 temp 模型目录
// （sidecar 全走 getModelDir()，空目录 = 夹具预期「零凭据」态）；makeTempDir
// 已注册 afterAll 清理。
const modelConfigDir = makeTempDir('mr3-d3-sm-modelcfg-');
_setModelConfigDirForTest(modelConfigDir);

async function openHost(projectPath: string, script: DispatchScript): Promise<ClosureDialogueHost> {
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: MODEL_KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: script.dispatch }),
  });
  openedHosts.push(host);
  return host;
}

/** 派发请求 wire 是否已含 tool 结果消息（工具轮回合判别）。 */
function hasToolResultMessage(call: GatewayDispatchCall): boolean {
  return call.payload.request.messages.some((message) => message.role === 'tool');
}

describe('D3 stop markers：child lane 工具轮边界（runNativeChild.stopMarkers）', () => {
  it('标记随「工具轮后的 assistant 消息」出现且该消息仍带 toolCalls → 工具回填后本轮收束，无后继派发', async () => {
    const dir = makeTempDir('mr3-d3-sm-1-');
    const script = new DispatchScript();
    const toolLog: PiNativeToolCall[] = [];
    // 第 1 派发：纯工具轮（无标记）。
    script.push((call) => Promise.resolve(toolResponse([toolCall('call-1')])));
    // 第 2 派发（transcript 已含 call-1 工具结果）：正文 + 标记 + 又一个 toolCall。
    // 无标记时 harness 会派发第 3 轮；标记命中 → tools barrier 收束（无第 3 派发）。
    script.push((call) => {
      expect(hasToolResultMessage(call)).toBe(true);
      return Promise.resolve(
        mixedResponse('{"plan":"先城门后入城"}\n' + STOP_MARKER, [toolCall('call-2')]),
      );
    });
    const host = await openHost(dir, script);

    const result = await expectCompleted(
      await host.ports.runNativeChild(
        childInput(dir, {
          childSessionId: 'd3sm-child-1',
          taskPrompt: 'd3sm-task-1',
          requestId: 'd3sm-req-1',
          stopMarkers: [STOP_MARKER],
        }),
        recordingExecute(toolLog),
      ),
    );

    // 无后继模型派发：恰好 2 次派发（工具轮 + 标记轮），第 3 次从未发生。
    expect(script.calls.length).toBe(2);
    // 工具结果完整回填后才收束：两个 toolCall 都执行了（含标记轮自带的 call-2）。
    expect(toolLog.length).toBe(2);
    expect(toolLog.map((c) => c.callId)).toEqual(['call-1', 'call-2']);
    // content = 最后 assistant 全文（含标记）——runNativeChild 末 assistant 文本投影。
    expect(result.content).toContain('{"plan":"先城门后入城"}');
    expect(result.content).toContain(STOP_MARKER);
    // nativeConversationId 形态（续轮/隔离锚）。
    expect(result.nativeConversationId).toMatch(/^\d+$/);
  });

  it('标记命中在正文中段（标记后仍有正文）+ 同消息 toolCalls → 同一策略：工具执行、轮收束、正文不截断', async () => {
    const dir = makeTempDir('mr3-d3-sm-2-');
    const script = new DispatchScript();
    const toolLog: PiNativeToolCall[] = [];
    const midContent = [
      '自查开始：先查人物卡。',
      STOP_MARKER,
      '标记之后的续文段落——命中判定拼接全部正文，本段不得被截断。',
    ].join('\n');
    // 唯一一次派发：正文（标记在中段）+ toolCall。无标记 → 必有第 2 派发（工具结果在
    // transcript 里）；标记命中 → 工具执行后收束（脚本只备 1 个 handler，越界即响亮失败）。
    script.push((call) => Promise.resolve(mixedResponse(midContent, [toolCall('call-1')])));
    const host = await openHost(dir, script);

    const result = await expectCompleted(
      await host.ports.runNativeChild(
        childInput(dir, {
          childSessionId: 'd3sm-child-2',
          taskPrompt: 'd3sm-task-2',
          requestId: 'd3sm-req-2',
          stopMarkers: [STOP_MARKER],
        }),
        recordingExecute(toolLog),
      ),
    );

    expect(script.calls.length).toBe(1);
    expect(toolLog.length).toBe(1);
    // 全文保真：标记前后正文都在，无任何截断。
    expect(result.content).toBe(midContent);
    expect(result.content).toContain('标记之后的续文段落');
  });

  it('stopMarkers undefined → stock D2 语义：正文含标记子串不触发边界，模型跑到自然 turn_end（回归锚）', async () => {
    const dir = makeTempDir('mr3-d3-sm-3-');
    const script = new DispatchScript();
    const toolLog: PiNativeToolCall[] = [];
    script.push((call) => Promise.resolve(toolResponse([toolCall('call-1')])));
    // 正文携带标记子串 + toolCalls，但本轮 stopMarkers 未登记 → 不收束，继续派发。
    script.push((call) =>
      Promise.resolve(mixedResponse('带标记子串的中间轮 ' + STOP_MARKER, [toolCall('call-2')])),
    );
    script.push((call) => Promise.resolve(textResponse('最终答复全文（自然收束轮）')));
    const host = await openHost(dir, script);

    const result = await expectCompleted(
      await host.ports.runNativeChild(
        childInput(dir, {
          childSessionId: 'd3sm-child-3',
          taskPrompt: 'd3sm-task-3',
          requestId: 'd3sm-req-3',
          // stopMarkers 故意不传。
        }),
        recordingExecute(toolLog),
      ),
    );

    // 未登记标记 → 无边界：三次派发全跑（工具轮 → 带标记子串的工具轮 → 自然终轮）。
    expect(script.calls.length).toBe(3);
    expect(toolLog.length).toBe(2);
    expect(result.content).toBe('最终答复全文（自然收束轮）');
  });

  it('stopMarkers 已登记但从未命中 → 自然 turn_end，最终正文全文不截断', async () => {
    const dir = makeTempDir('mr3-d3-sm-4-');
    const script = new DispatchScript();
    const toolLog: PiNativeToolCall[] = [];
    script.push((call) => Promise.resolve(toolResponse([toolCall('call-1')])));
    // 中间轮正文不含标记 + toolCalls → 不收束（标记未命中不得拦工具轮）。
    script.push((call) =>
      Promise.resolve(mixedResponse('中间轮正文，没有标记。', [toolCall('call-2')])),
    );
    script.push((call) =>
      Promise.resolve(textResponse('完整最终内容——无标记命中，全文交付不截断。')),
    );
    const host = await openHost(dir, script);

    const result = await expectCompleted(
      await host.ports.runNativeChild(
        childInput(dir, {
          childSessionId: 'd3sm-child-4',
          taskPrompt: 'd3sm-task-4',
          requestId: 'd3sm-req-4',
          stopMarkers: [STOP_MARKER, '<VERIFICATION_VERDICT_READY>'],
        }),
        recordingExecute(toolLog),
      ),
    );

    // 标记在场但未命中：不截断、不提前收束——三次派发，自然终轮。
    expect(script.calls.length).toBe(3);
    expect(toolLog.length).toBe(2);
    expect(result.content).toBe('完整最终内容——无标记命中，全文交付不截断。');
  });
});
