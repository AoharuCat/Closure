import { finiteHttpModelResolver } from './finiteModelResolver';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  addMessageAwaited,
  createWorkflowRuntime,
  type SessionMessage,
} from '@closure/desktop-agent';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { captureNativeOperationForAuthor } from '../../main/runtime/piDurable/dialogueHostRegistry';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；本文件
// 恒经 createGatewayModels({ gatewayDispatch }) 注入脚本响应，真 gateway 派发在
// D2 fixture 中不可达——mock 掉整模块，保持 piDurable 测试族零 electron 依赖的
// 既有纪律（先例：agentIpcBgLane.test.ts 的同形 mock）。
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'd2 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'd2 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    resolveModel: () => ({
      keyId: 'd2-fixture-key',
      modelId: 'd2-fixture-model',
      protocol: 'openai-compatible',
      capability: 'text',
    }),
    resolveSummaryModel: () => ({
      keyId: 'd2-fixture-key',
      modelId: 'd2-fixture-model',
      protocol: 'openai-compatible',
      capability: 'text',
    }),
  })),
);
import type {
  PiNativeToolCall,
  PiNativeToolSpec,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
// ── MR-3 D2 fixture leaf：dialogue/event lanes（V-matrix 投影面）──
//
// 经 openClosureDialogueHost({ resolveExternalModel: finiteHttpModelResolver([{ keyId: MODEL_KEY_ID, modelId: MODEL_ID }]), gateway: createGatewayModels({ gatewayDispatch }) })
// 的进程内注入缝驱动生产 dialogueHost.runNativeTurn / recordExternalTurn：
// 零网络、零凭据、每用例隔离 projectPath（独立 .orison/runtime/pi-durable.sqlite）。
// 覆盖：带工具调用的完整 native turn + 已提交历史读回、D-PORT-02 同 key 幂等
// 复用 / 异载荷 typed conflict、turn 中途 abort、外部桥回写对后续 native turn
// 的可见性、混合工具批 any-trusted-terminal（E-D13 切片）。
//
// 两条原 STOPPED 断言已于 2026-10-04 解 skip（src 修复后恢复为活动断言）：
// ① 事件投影顺序：原缺陷 = message_end 投影缺 role 门（user entry 的 provider
//    undefined → realKeyIdOf 抛 TypeError → CommittedWatch listener_error 静默
//    终止，本轮后续 assistant/tool/delta 事件全丢）。已由 message.role !==
//    'assistant' 早退 + 监听器逐事件 try/catch 修复。
// ② 预中止 signal：原缺陷 = idle 会话上 conversation.abort() 是 no-op，submit
//    照跑整轮。已由 executeTurn 提交前 abort 短路（零 dispatch）修复。详 leaf
//    报告与本轮 delivery §4 复验。
const MODEL_KEY_ID = 'd2-fixture-key';
const MODEL_ID = 'd2-fixture-model';
const MODEL_USAGE = { promptTokens: 12, completionTokens: 6, totalTokens: 18 } as const;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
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
        `d2 fixture: unexpected gateway dispatch #${this.calls.length} (script exhausted)`,
      );
    }
    return handler(call);
  };
}

function textResponse(text: string): TextGenerationResponse {
  return { model: MODEL_ID, text, finishReason: 'stop', usage: { ...MODEL_USAGE } };
}

function toolResponse(
  toolCalls: { id: string; name: string; arguments: string }[],
): TextGenerationResponse {
  return {
    model: MODEL_ID,
    text: '',
    finishReason: 'tool_use',
    toolCalls,
    usage: { ...MODEL_USAGE },
  };
}

function toolSpec(id: string): PiNativeToolSpec {
  return {
    id,
    description: `d2 fixture tool ${id}`,
    parametersJson: {
      type: 'object',
      properties: { note: { type: 'string' } },
      additionalProperties: true,
    },
  };
}

function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  events: PiNativeTurnEvent[],
  options: { tools?: readonly PiNativeToolSpec[]; abort?: AbortSignal } = {},
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent,
    requestId,
    tools: options.tools ?? [],
    modelRef: { keyId: MODEL_KEY_ID, modelId: MODEL_ID },
    permissionMode: 'default',
    abort: options.abort ?? new AbortController().signal,
    onEvent: (event) => {
      events.push(event);
    },
  };
}

function ofKind<K extends PiNativeTurnEvent['kind']>(
  events: readonly PiNativeTurnEvent[],
  kind: K,
): Extract<PiNativeTurnEvent, { kind: K }>[] {
  return events.filter(
    (event): event is Extract<PiNativeTurnEvent, { kind: K }> => event.kind === kind,
  );
}

/** wire 消息的最小检视投影（role/content/toolCallId/toolCalls）。 */
interface WireInspection {
  readonly role: string;
  readonly content?: unknown;
  readonly toolCallId?: string;
  readonly toolCalls?: { id: string; name: string; arguments: string }[];
}

function inspectWire(messages: readonly unknown[]): WireInspection[] {
  return messages.map((message) => message as WireInspection);
}

const root = mkdtempSync(join(tmpdir(), 'mr3-d2-dialogue-'));
const openedHosts: ClosureDialogueHost[] = [];

// hermetic 模型配置（10-17 依赖现代化）：native vision intake 的
// readModelConfigFromDisk 默认读真实 ~/.orison/model——开发机存 safeStorage v10
// 密钥时 Electron-as-Node 车道无 safeStorage，decrypt 抛 SecretDecryptionError
// （结果对机器状态敏感，违背本文件「零网络零凭据」纪律）。重定向到空 temp 模型
// 目录；sidecar 全走 getModelDir()，一处覆盖全部读路径（空目录 = 夹具预期态）。
const modelConfigDir = mkdtempSync(join(tmpdir(), 'mr3-d2-dialogue-modelcfg-'));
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

afterEach(async () => {
  while (openedHosts.length > 0) {
    const host = openedHosts.pop();
    if (host !== undefined) await host.close();
  }
});

afterAll(() => {
  _setModelConfigDirForTest(null);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    rmSync(modelConfigDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 并行负载下 EPERM：尽力清理（piDurableFixture.rmBestEffort 同款语义）。
  }
});

describe('MR-3 D2 dialogue lanes (openClosureDialogueHost.runNativeTurn)', () => {
  it('native turn with one tool call: tool-round pairing on the wire, committed history read back by a follow-up turn', async () => {
    const projectPath = join(root, 'happy');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    const sessionId = 'sess-happy';
    const events: PiNativeTurnEvent[] = [];
    const toolExecutions: PiNativeToolCall[] = [];
    const wires: unknown[][] = [];

    // 第 1 轮：用户提问 → assistant 发起一次工具调用。
    script.push(async (call) => {
      wires.push(call.payload.request.messages);
      return toolResponse([
        { id: 'call-tool-1', name: 'write_note', arguments: JSON.stringify({ note: 'hello' }) },
      ]);
    });
    // 第 2 轮：工具结果在 wire 末位 → 定稿文本。
    script.push(async (call) => {
      wires.push(call.payload.request.messages);
      return textResponse('final answer');
    });

    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'turn:sess-happy:u1', 'q1', events, {
        tools: [toolSpec('write_note')],
      }),
      async (call) => {
        toolExecutions.push(call);
        return { output: 'note saved: hello', isError: false };
      },
    );

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    expect(result.answerEntryId).toMatch(/^\d+$/);
    // 恰好两轮物理模型请求（工具轮 + 定稿轮）。
    expect(script.calls.length).toBe(2);

    // executeTool 回调合同：callId/sourceMessageId/callIndex/args。
    expect(toolExecutions.length).toBe(1);
    const executed = toolExecutions[0]!;
    expect(executed.callId).toBe('call-tool-1');
    expect(executed.toolName).toBe('write_note');
    expect(executed.args).toEqual({ note: 'hello' });
    expect(executed.callIndex).toBe(0);
    expect(executed.sourceMessageId).toMatch(/^pi@\d+$/);

    // 第 2 轮 wire 末位是已提交的工具结果（工具配对真实到达模型请求）。
    const round2Wire = inspectWire(wires[1]!);
    const round2Tool = round2Wire.filter((message) => message.role === 'tool');
    expect(round2Tool.length).toBe(1);
    expect(round2Tool[0]).toMatchObject({
      role: 'tool',
      toolCallId: 'call-tool-1',
      content: 'note saved: hello',
    });

    // 已提交历史读回：同会话后续 native turn 的模型请求 wire 按序包含
    // user(q1) → assistant(原始 toolCalls) → tool(结果) → assistant(定稿) → user(q2)。
    script.push(async (call) => {
      wires.push(call.payload.request.messages);
      return textResponse('follow-up answer');
    });
    const follow = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'turn:sess-happy:u2', 'q2', [], {
        tools: [toolSpec('write_note')],
      }),
      async () => {
        throw new Error('follow-up turn must not execute tools');
      },
    );
    expect(follow.status).toBe('completed');
    expect(script.calls.length).toBe(3);
    const history = inspectWire(wires[2]!).filter((message) => message.role !== 'system');
    expect(history.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
    expect(history[0]).toMatchObject({ role: 'user', content: 'q1' });
    expect(history[1]).toMatchObject({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call-tool-1', name: 'write_note', arguments: '{"note":"hello"}' }],
    });
    expect(history[2]).toMatchObject({
      role: 'tool',
      toolCallId: 'call-tool-1',
      content: 'note saved: hello',
    });
    expect(history[3]).toMatchObject({ role: 'assistant', content: 'final answer' });
    expect(history[4]).toMatchObject({ role: 'user', content: 'q2' });
  });

  // STOPPED（src 缺陷，勿 weaken）：文档契约断言逐字保留，src 修复后移除 .skip 即验。
  // 缺陷：translate 对任意 role 的 entry 都发 message_start/message_end（含本轮
  // user entry 与 configure system entry）；dialogueHost.ts:429-461 的 message_end
  // 分支无 role 门，对 user 消息取 message.provider=undefined → :396-399
  // projectionModelRef → modelsGateway.ts:72 realKeyIdOf(undefined) 抛
  // TypeError('endsWith' of undefined) → 异步 listener 拒绝 → CommittedWatch 以
  // listener_error 终止 → 本轮全部 assistant/tool/delta 事件不可达；业务看到的
  // 唯一 assistant_start 实为 user entry 的 message_start（错归因）。裸
  // watchEvents 探针（本 leaf 运行记录）证实库层批序完好。
  it('event projection order: deltas then assistant then tool then final assistant', async () => {
    const projectPath = join(root, 'events');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    const events: PiNativeTurnEvent[] = [];

    script.push(async () =>
      toolResponse([
        { id: 'call-tool-1', name: 'write_note', arguments: JSON.stringify({ note: 'hello' }) },
      ]),
    );
    script.push(async (call) => {
      // 两段流式 delta，间隔 > pi 100ms partial 节流，强制 partial 提交。
      call.onDelta?.({ type: 'text', delta: 'final ' });
      await sleep(200);
      call.onDelta?.({ type: 'text', delta: 'answer' });
      await sleep(200);
      return textResponse('final answer');
    });

    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-events', 'turn:sess-events:u1', 'q1', events, {
        tools: [toolSpec('write_note')],
      }),
      async () => ({ output: 'note saved: hello', isError: false }),
    );
    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;

    expect(ofKind(events, 'model_selected')).toEqual([
      { kind: 'model_selected', modelRef: { keyId: MODEL_KEY_ID, modelId: MODEL_ID } },
    ]);
    const messageEvents = events.filter(
      (event) => event.kind !== 'model_selected' && event.kind !== 'context_usage',
    );
    expect(messageEvents[0]?.kind).toBe('assistant_start');
    const assistants = ofKind(events, 'assistant');
    expect(assistants.length).toBe(2);
    const toolEvents = ofKind(events, 'tool');
    expect(toolEvents.length).toBe(1);
    const deltas = ofKind(events, 'delta');
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    expect(events[events.length - 1]?.kind).toBe('assistant');

    const toolAssistant = assistants[0]!;
    expect(toolAssistant.messageId).toBe(`pi@${toolAssistant.nativeEntryId}`);
    expect(toolAssistant.toolCalls).toEqual([
      { id: 'call-tool-1', name: 'write_note', arguments: '{"note":"hello"}' },
    ]);
    expect(toolAssistant.modelRef).toEqual({ keyId: MODEL_KEY_ID, modelId: MODEL_ID });

    const toolEvent = toolEvents[0]!;
    expect(toolEvent.callId).toBe('call-tool-1');
    expect(toolEvent.toolName).toBe('write_note');
    expect(toolEvent.output).toBe('note saved: hello');
    expect(toolEvent.isError).toBe(false);
    expect(toolEvent.messageId).toBe(toolAssistant.messageId);

    const starts = ofKind(events, 'assistant_start');
    expect(starts.length).toBe(2);
    for (const delta of deltas) {
      expect(delta.field).toBe('text');
      expect(delta.messageId).toBe(starts[1]!.messageId);
      expect(delta.messageId).toMatch(/^pi-stream-/);
      expect(events.indexOf(delta)).toBeGreaterThan(events.indexOf(starts[1]!));
      expect(events.indexOf(delta)).toBeLessThan(events.indexOf(assistants[1]!));
    }

    const finalAssistant = assistants[1]!;
    expect(finalAssistant.text).toBe('final answer');
    expect(finalAssistant.toolCalls).toEqual([]);
    expect(finalAssistant.usage).toMatchObject({
      promptTokens: 12,
      completionTokens: 6,
      totalTokens: 18,
    });
    expect(finalAssistant.nativeEntryId).toBe(result.answerEntryId);
  });

  it('same requestId reuses the committed turn for identical payload and rejects changed payload as a typed conflict', async () => {
    const projectPath = join(root, 'dedup');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    script.push(async () => textResponse('original answer'));

    const submit = (userContent: string) =>
      host.ports.runNativeTurn(
        turnInput(projectPath, 'sess-dedup', 'dup-1', userContent, []),
        async () => {
          throw new Error('dedup lane must not execute tools');
        },
      );

    const first = await submit('same content');
    expect(first).toEqual({ status: 'completed', answerEntryId: expect.any(String) });

    // 同 requestId + 全载荷逐字节一致：幂等复用——零新 generation、同一 committed 结果。
    const second = await submit('same content');
    expect(second).toEqual(first);
    expect(script.calls.length).toBe(1);

    // 同 requestId + 载荷变更：typed conflict（admission 即拒、零新 generation）。
    // 注：实际错误串来自 pi 原生 requestId 复用检查（先于 Closure 域闸）：
    // 'submission-payload-conflict: request ... with a different payload'——
    // 非 PiSubmissionConflictError 的 'submission-conflict:' 前缀（分层事实见
    // leaf 报告）；此处断言两态共有的 conflict 族。
    const conflict = await submit('changed content');
    expect(conflict.status).toBe('error');
    if (conflict.status === 'error') {
      expect(conflict.error).toMatch(/conflict/);
    }
    expect(script.calls.length).toBe(1);
  });

  it('aborting mid-turn returns the typed aborted result and executes no tool', async () => {
    const projectPath = join(root, 'abort');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);

    let signalEntered: () => void;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    // 第 1 轮：挂起直到运行时 abort 信号触发，然后以 provider 中断形态失败。
    script.push((call) => {
      signalEntered!();
      return new Promise<never>((_, reject) => {
        const signal = call.signal;
        if (signal?.aborted) {
          reject(new Error('scripted provider aborted'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new Error('scripted provider aborted')), {
          once: true,
        });
      });
    });

    const controller = new AbortController();
    const events: PiNativeTurnEvent[] = [];
    let toolExecutions = 0;
    const pending = host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-abort', 'turn:sess-abort:u1', 'q-abort', events, {
        tools: [toolSpec('write_note')],
        abort: controller.signal,
      }),
      async () => {
        toolExecutions += 1;
        return { output: 'never reached', isError: false };
      },
    );
    await entered;
    controller.abort();
    const result = await pending;

    expect(result).toEqual({ status: 'aborted' });
    // 只派发过一次模型请求；abort 点之后零工具执行。
    expect(script.calls.length).toBe(1);
    expect(toolExecutions).toBe(0);
  });

  // STOPPED（src 缺陷，勿 weaken）：文档承诺预中止 signal → typed aborted；实测
  // {status:'completed', answerEntryId}（dispatch 照常发生）。根因：dialogueHost.ts
  // :709 对已 aborted 的 input 先 onAbort()→conversation.abort()——对 idle 会话是
  // no-op（scheduler.js abortConversation 只标 LIVE 任务/撤 QUEUED 输入），随后
  // submit 正常放置并跑完整轮。src 修复（如 submit 前 signal.throwIfAborted 或
  // aborted 检查门）后移除 .skip 即验。
  it('already-aborted signal returns the typed aborted result without dispatching', async () => {
    const projectPath = join(root, 'pre-abort');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    script.push(async () => textResponse('should not be produced'));

    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-pre-abort', 'turn:sess-pre-abort:u1', 'q-pre', [], {
        abort: AbortSignal.abort('cancelled before submit'),
      }),
      async () => {
        throw new Error('pre-aborted turn must not execute tools');
      },
    );
    expect(result).toEqual({ status: 'aborted' });
    expect(script.calls.length).toBe(0);
  });

  it('recordExternalTurn bridge facts: user/assistant visible in order to the next native turn; unpaired tool fact is not wire-visible', async () => {
    const projectPath = join(root, 'bridge');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);

    await host.ports.recordExternalTurn({
      sessionId: 'sess-bridge',
      projectPath,
      role: 'user',
      content: 'bridge-q',
    });
    await host.ports.recordExternalTurn({
      sessionId: 'sess-bridge',
      projectPath,
      role: 'assistant',
      content: 'bridge-a',
    });
    await host.ports.recordExternalTurn({
      sessionId: 'sess-bridge',
      projectPath,
      role: 'tool',
      content: 'bridge-tool-out',
      toolName: 'bridge_tool',
      callId: 'bridge-call-1',
    });

    const wires: unknown[][] = [];
    script.push(async (call) => {
      wires.push(call.payload.request.messages);
      return textResponse('native answer');
    });
    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-bridge', 'turn:sess-bridge:n1', 'native-q', []),
      async () => {
        throw new Error('bridge lane must not execute tools');
      },
    );
    expect(result.status).toBe('completed');

    const wire = inspectWire(wires[0]!);
    const ordered = wire.filter((message) => message.role !== 'system');
    expect(ordered.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(ordered[0]).toMatchObject({ role: 'user', content: 'bridge-q' });
    expect(ordered[1]).toMatchObject({ role: 'assistant', content: 'bridge-a' });
    expect(ordered[2]).toMatchObject({ role: 'user', content: 'native-q' });
    // 桥事实只回写一次：无重复投影。
    expect(wire.filter((message) => message.content === 'bridge-q').length).toBe(1);
    expect(wire.filter((message) => message.content === 'bridge-a').length).toBe(1);
    // 桥 tool 事实：recordExternalTurn 已落账（resolve 无错），但 wire 不可见——
    // pi transcript 组装 orderToolResults 丢弃无配对 assistant toolCall 的
    // toolResult（pi-durable context.js：unmatched results are dropped）；且
    // PiNativeBridgeTurnInput 的 assistant 角色无法携带 toolCalls，经此端口
    // 永远无法配对（分层事实见 leaf 报告）。如实断言实际语义。
    expect(wire.filter((message) => message.role === 'tool').length).toBe(0);
  });

  it('mixed tool batch: any trusted terminal ends the run after full pairing, with no successor generation', async () => {
    const projectPath = join(root, 'any-terminal');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    const wires: unknown[][] = [];
    // 单批两条工具调用；executeTool 对 call-a 回 trusted terminal，call-b 普通结果。
    script.push(async (call) => {
      wires.push(call.payload.request.messages);
      return toolResponse([
        { id: 'call-a', name: 'dual_probe', arguments: JSON.stringify({ k: 'a' }) },
        { id: 'call-b', name: 'dual_probe', arguments: JSON.stringify({ k: 'b' }) },
      ]);
    });

    const toolExecutions: PiNativeToolCall[] = [];
    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-term', 'turn:sess-term:u1', 'q-term', [], {
        tools: [toolSpec('dual_probe')],
      }),
      async (call) => {
        toolExecutions.push(call);
        return call.callId === 'call-a'
          ? { output: 'terminal result', isError: false, terminal: true }
          : { output: 'plain result', isError: false };
      },
    );

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    expect(result.answerEntryId).toMatch(/^\d+$/);

    // 完整配对：批内两条调用都执行（无截断），occurrence 同源。
    expect(toolExecutions.length).toBe(2);
    const byId = new Map(toolExecutions.map((call) => [call.callId, call]));
    expect([...byId.keys()].sort()).toEqual(['call-a', 'call-b']);
    expect(byId.get('call-a')).toMatchObject({
      toolName: 'dual_probe',
      callIndex: 0,
      args: { k: 'a' },
    });
    expect(byId.get('call-b')).toMatchObject({
      toolName: 'dual_probe',
      callIndex: 1,
      args: { k: 'b' },
    });
    expect(new Set(toolExecutions.map((call) => call.sourceMessageId)).size).toBe(1);

    // run 在 tools 屏障被 anyTerminal 策略结束：零第二条模型请求（无后继
    // generation 派发）。
    expect(script.calls.length).toBe(1);

    // 负控制：同会话下一轮普通（非 terminal）工具结果 → 继续到定稿 generation。
    script.push(async (call) => {
      wires.push(call.payload.request.messages);
      return toolResponse([
        { id: 'call-c', name: 'dual_probe', arguments: JSON.stringify({ k: 'c' }) },
      ]);
    });
    script.push(async (call) => {
      wires.push(call.payload.request.messages);
      return textResponse('settled after plain tool round');
    });
    const plainExecutions: PiNativeToolCall[] = [];
    const follow = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-term', 'turn:sess-term:u2', 'q-plain', [], {
        tools: [toolSpec('dual_probe')],
      }),
      async (call) => {
        plainExecutions.push(call);
        return { output: `plain-${call.callId}`, isError: false };
      },
    );
    expect(follow.status).toBe('completed');
    expect(plainExecutions.map((call) => call.callId)).toEqual(['call-c']);
    expect(script.calls.length).toBe(3); // terminal 轮 1 次 + 普通轮 2 次

    // 终局历史读回：terminal 轮提交了 assistant(双 toolCalls) + 两条 tool 结果
    // （完整批配对、无定稿 assistant——run 在屏障结束）；普通轮照常定稿。
    script.push(async (call) => {
      wires.push(call.payload.request.messages);
      return textResponse('history read');
    });
    const historyTurn = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-term', 'turn:sess-term:u3', 'q-history', [], {
        tools: [toolSpec('dual_probe')],
      }),
      async () => {
        throw new Error('history read turn must not execute tools');
      },
    );
    expect(historyTurn.status).toBe('completed');
    const history = inspectWire(wires[3]!).filter((message) => message.role !== 'system');
    expect(history.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
    expect(history[1]).toMatchObject({
      role: 'assistant',
      toolCalls: [
        { id: 'call-a', name: 'dual_probe', arguments: '{"k":"a"}' },
        { id: 'call-b', name: 'dual_probe', arguments: '{"k":"b"}' },
      ],
    });
    expect(history[2]).toMatchObject({
      role: 'tool',
      toolCallId: 'call-a',
      content: 'terminal result',
    });
    expect(history[3]).toMatchObject({
      role: 'tool',
      toolCallId: 'call-b',
      content: 'plain result',
    });
    expect(history[5]).toMatchObject({
      role: 'assistant',
      toolCalls: [{ id: 'call-c', name: 'dual_probe', arguments: '{"k":"c"}' }],
    });
    expect(history[6]).toMatchObject({
      role: 'tool',
      toolCallId: 'call-c',
      content: 'plain-call-c',
    });
    expect(history[7]).toMatchObject({
      role: 'assistant',
      content: 'settled after plain tool round',
    });
  });

  it('Wave 8B P0-5/#650: PiDurable native compaction preserves active methodology in instructions and injects [Active Methodology Keep-Alive] on post-compaction turns until end_methodology', async () => {
    const projectPath = join(root, 'method-compaction-keepalive');
    allowPath(projectPath);
    try {
      mkdirSync(join(projectPath, WORKSPACE_DIRECTORY_NAME), { recursive: true });
      writeFileSync(
        join(projectPath, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
        JSON.stringify({
          schema: 1,
          defaultPlanId: 'p1',
          plans: { p1: { ceilingTokens: 300_000 } },
        }),
      );
      const script = new DispatchScript();
      const gateway = createGatewayModels({ gatewayDispatch: script.dispatch });
      gateway.setModelHardLimits(MODEL_KEY_ID, MODEL_ID, {
        version: 1,
        provenance: 'owned-manual-http',
        contextWindow: 200_000,
        maxOutputTokens: 8192,
      });
      const host = await openClosureDialogueHost({
        projectPath,
        gateway,
        runBudgetPlans: createFileRunBudgetPlanStore(projectPath, () => undefined),
        resolveExternalModel: finiteHttpModelResolver([{ keyId: MODEL_KEY_ID, modelId: MODEL_ID }]),
      });
      openedHosts.push(host);

      const sessionId = 'sess-method-keepalive';

      // Turn 1: Load active methodology via `skill` tool
      script.push(async () =>
        toolResponse([
          {
            id: 'call-skill-1',
            name: 'skill',
            arguments: JSON.stringify({ name: 'four-causes-method' }),
          },
        ]),
      );
      script.push(async () => textResponse('已激活四因说方法论，开始提问。'));

      const t1 = await host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'turn:mk:u1', '用四因说帮我构思新书', [], {
          tools: [toolSpec('skill'), toolSpec('end_methodology')],
        }),
        async () => ({
          output:
            '# Skill: four-causes-method\n核心规则：必须先问后写，一问一停。\n\n【装载后第一步】本方法论已进入提问程序：回路尚未发出首个提问时，先经 ask_author 工具发出首个提问。',
          isError: false,
        }),
      );
      expect(t1.status).toBe('completed');

      // Add enough history turns so PiDurable native compaction compacts past the skill entry (> keepRecentTokens)
      for (let i = 0; i < 10; i += 1) {
        script.push(async () =>
          textResponse(`讨论回复 ${i}：` + 'brass clock narrative '.repeat(1600)),
        );
        const tr = await host.ports.runNativeTurn(
          turnInput(
            projectPath,
            sessionId,
            `turn:mk:filler:${i}`,
            `讨论问题 ${i}：` + 'story context detail '.repeat(1600),
            [],
            {
              tools: [toolSpec('skill'), toolSpec('end_methodology')],
            },
          ),
          async () => ({ output: 'unused', isError: false }),
        );
        expect(tr.status).toBe('completed');
      }

      // Run real PiDurable native compaction and verify instructions preserve active methodology
      let compactionWireText = '';
      script.push(async (call) => {
        compactionWireText = JSON.stringify(call.payload.request);
        return textResponse('## 摘要\n- 当前正在执行 four-causes-method 方法论。');
      });
      const capture = captureNativeOperationForAuthor({
        projectPath,
        runPlan: { planId: 'p1' },
        roles: {
          contextSummary: {
            slot: 'configured-default',
            toolCandidates: [],
            permissionMode: 'readonly',
            maxRounds: 1,
          },
        },
      });
      const compacted = await host.ports.runNativeSessionCompaction!({
        projectPath,
        sessionId,
        requestId: 'compact:mk:1',
        capture,
        instructions: '保留关键设定决策',
        validateSource: () => undefined,
        abort: new AbortController().signal,
      });
      expect(compacted.status).toBe('completed');
      if (compacted.status === 'completed') expect(compacted.changed).toBe(true);
      expect(compactionWireText).toContain('four-causes-method');
      expect(compactionWireText).toContain('必须保留活跃方法论状态');

      // Turn after compaction: active system prompt MUST carry [Active Methodology Keep-Alive] with four-causes-method!
      let postCompactSystem = '';
      script.push(async (call) => {
        const latestSystem = inspectWire(call.payload.request.messages)
          .filter((m) => m.role === 'system')
          .at(-1);
        postCompactSystem =
          typeof latestSystem?.content === 'string'
            ? latestSystem.content
            : JSON.stringify(latestSystem ?? '');
        return toolResponse([{ id: 'call-end-1', name: 'end_methodology', arguments: '{}' }]);
      });
      script.push(async () => textResponse('已退出方法论。'));

      const postCompactTurn = await host.ports.runNativeTurn(
        {
          ...turnInput(projectPath, sessionId, 'turn:mk:after-compact', '继续并结束方法论', [], {
            tools: [toolSpec('skill'), toolSpec('end_methodology')],
          }),
          systemPrompt: 'Base system prompt',
        },
        async () => ({
          output:
            '当前技能/方法论提问回路（four-causes-method）已结束：本会话回到普通对话模式，技能限制与提问义务已解除。',
          isError: false,
        }),
      );
      expect(postCompactTurn.status).toBe('completed');
      expect(postCompactSystem).toContain('[Active Methodology Keep-Alive]');
      expect(postCompactSystem).toContain('four-causes-method');

      // Final turn after end_methodology: active system prompt MUST revert to plain base prompt without keep-alive!
      let afterEndSystem = '';
      script.push(async (call) => {
        const latestSystem = inspectWire(call.payload.request.messages)
          .filter((m) => m.role === 'system')
          .at(-1);
        afterEndSystem =
          typeof latestSystem?.content === 'string'
            ? latestSystem.content
            : JSON.stringify(latestSystem ?? '');
        return textResponse('普通自由对话。');
      });
      const afterEndTurn = await host.ports.runNativeTurn(
        {
          ...turnInput(projectPath, sessionId, 'turn:mk:after-end', '现在自由聊一聊', [], {
            tools: [toolSpec('skill'), toolSpec('end_methodology')],
          }),
          systemPrompt: 'Base system prompt',
        },
        async () => ({ output: 'unused', isError: false }),
      );
      expect(afterEndTurn.status).toBe('completed');
      expect(afterEndSystem).not.toContain('[Active Methodology Keep-Alive]');
    } finally {
      revokePath(projectPath);
    }
  });

  it('Wave 8B #691 Blocker-2: exitedKind="overlay" after overlay compaction preserves active methodology, and cold entries reset hasEntryOverlay across ordinary user turns', async () => {
    // ── Subcase A: business session has active methodology + orphaned end_methodology(exitedKind='overlay') ──
    const projectPathA = join(root, 'blocker2-overlay-end');
    allowPath(projectPathA);
    try {
      mkdirSync(join(projectPathA, WORKSPACE_DIRECTORY_NAME), { recursive: true });
      writeFileSync(
        join(projectPathA, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
        JSON.stringify({
          schema: 1,
          defaultPlanId: 'p1',
          plans: { p1: { ceilingTokens: 300_000 } },
        }),
      );
      const scriptA = new DispatchScript();
      const gatewayA = createGatewayModels({ gatewayDispatch: scriptA.dispatch });
      gatewayA.setModelHardLimits(MODEL_KEY_ID, MODEL_ID, {
        version: 1,
        provenance: 'owned-manual-http',
        contextWindow: 200_000,
        maxOutputTokens: 8192,
      });
      const hostA = await openClosureDialogueHost({
        projectPath: projectPathA,
        gateway: gatewayA,
        runBudgetPlans: createFileRunBudgetPlanStore(projectPathA, () => undefined),
        resolveExternalModel: finiteHttpModelResolver([{ keyId: MODEL_KEY_ID, modelId: MODEL_ID }]),
      });
      openedHosts.push(hostA);

      // Seed real business session where overlay load was already compacted away, leaving ONLY
      // the underlying methodology and an `end_methodology` result marked `exitedKind: 'overlay'`.
      const agentRuntime = createWorkflowRuntime();
      const bizSession = agentRuntime.createSession({
        projectPath: projectPathA,
        agentName: 'writer',
      });
      await addMessageAwaited(bizSession.id, {
        id: 'b2-method',
        role: 'tool',
        content: '# Skill: four-causes-method\n核心规则：一问一停',
        createdAt: 1,
        toolResults: [
          {
            toolCallId: 'tc-b2-m',
            toolName: 'skill',
            output: '# Skill: four-causes-method\n核心规则：一问一停',
            metadata: {
              activeSkill: {
                name: 'four-causes-method',
                kind: 'methodology',
                produces: 'story-premise',
              },
            },
          },
        ],
      } as SessionMessage);
      await addMessageAwaited(bizSession.id, {
        id: 'b2-end-overlay',
        role: 'tool',
        content:
          '已退出临时叠加层技能「character-naming」，并自动恢复底层方法论「four-causes-method」',
        createdAt: 2,
        toolResults: [
          {
            toolCallId: 'tc-b2-end-ov',
            toolName: 'end_methodology',
            output:
              '已退出临时叠加层技能「character-naming」，并自动恢复底层方法论「four-causes-method」',
            metadata: {
              activeSkillEnd: true,
              exitedKind: 'overlay',
              restoredMethodology: 'four-causes-method',
            },
          },
        ],
      } as SessionMessage);

      // Seed PiDurable conversation with enough turns + real compaction so `compactedAfterLoad === true`
      for (let i = 0; i < 10; i += 1) {
        scriptA.push(async () =>
          textResponse(`回复 ${i}：` + 'brass clock narrative '.repeat(1600)),
        );
        const tr = await hostA.ports.runNativeTurn(
          turnInput(
            projectPathA,
            bizSession.id,
            `turn:b2a:f:${i}`,
            `问题 ${i}：` + 'story context detail '.repeat(1600),
            [],
          ),
          async () => ({ output: 'unused', isError: false }),
        );
        expect(tr.status).toBe('completed');
      }
      let compactionReqText = '';
      scriptA.push(async (call) => {
        compactionReqText = JSON.stringify(call.payload.request);
        return textResponse('## 摘要\n- 保留 four-causes-method');
      });
      const captureA = captureNativeOperationForAuthor({
        projectPath: projectPathA,
        runPlan: { planId: 'p1' },
        roles: {
          contextSummary: {
            slot: 'configured-default',
            toolCandidates: [],
            permissionMode: 'readonly',
            maxRounds: 1,
          },
        },
      });
      const compResA = await hostA.ports.runNativeSessionCompaction!({
        projectPath: projectPathA,
        sessionId: bizSession.id,
        requestId: 'compact:b2a:1',
        capture: captureA,
        validateSource: () => undefined,
        abort: new AbortController().signal,
      });
      expect(compResA.status).toBe('completed');
      expect(compactionReqText).toContain('four-causes-method');

      let postSystemA = '';
      scriptA.push(async (call) => {
        const latestSys = inspectWire(call.payload.request.messages)
          .filter((m) => m.role === 'system')
          .at(-1);
        postSystemA =
          typeof latestSys?.content === 'string'
            ? latestSys.content
            : JSON.stringify(latestSys ?? '');
        return textResponse('继续四因说');
      });
      const postTurnA = await hostA.ports.runNativeTurn(
        {
          ...turnInput(projectPathA, bizSession.id, 'turn:b2a:after', '继续方法论提问', []),
          systemPrompt: 'Base prompt A',
        },
        async () => ({ output: 'unused', isError: false }),
      );
      expect(postTurnA.status).toBe('completed');
      expect(postSystemA).toContain('[Active Methodology Keep-Alive]');
      expect(postSystemA).toContain('four-causes-method');
    } finally {
      revokePath(projectPathA);
    }

    // ── Subcase B: cold entries fallback resets hasEntryOverlay across ordinary user turns ──
    const projectPathB = join(root, 'blocker2-cold-user-reset');
    allowPath(projectPathB);
    try {
      mkdirSync(join(projectPathB, WORKSPACE_DIRECTORY_NAME), { recursive: true });
      writeFileSync(
        join(projectPathB, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
        JSON.stringify({
          schema: 1,
          defaultPlanId: 'p1',
          plans: { p1: { ceilingTokens: 300_000 } },
        }),
      );
      const scriptB = new DispatchScript();
      const gatewayB = createGatewayModels({ gatewayDispatch: scriptB.dispatch });
      gatewayB.setModelHardLimits(MODEL_KEY_ID, MODEL_ID, {
        version: 1,
        provenance: 'owned-manual-http',
        contextWindow: 200_000,
        maxOutputTokens: 8192,
      });
      const hostB = await openClosureDialogueHost({
        projectPath: projectPathB,
        gateway: gatewayB,
        runBudgetPlans: createFileRunBudgetPlanStore(projectPathB, () => undefined),
        resolveExternalModel: finiteHttpModelResolver([{ keyId: MODEL_KEY_ID, modelId: MODEL_ID }]),
      });
      openedHosts.push(hostB);

      // No in-memory agent session -> forces cold durable `entries` fallback!
      const coldSessionId = 'sess-cold-user-reset-no-mem';

      // Turn 1: Load methodology
      scriptB.push(async () =>
        toolResponse([{ id: 'c-m1', name: 'skill', arguments: '{"name":"four-causes-method"}' }]),
      );
      scriptB.push(async () => textResponse('方法论已加载'));
      expect(
        (
          await hostB.ports.runNativeTurn(
            turnInput(projectPathB, coldSessionId, 'turn:b2b:1', '启动四因说', [], {
              tools: [toolSpec('skill'), toolSpec('end_methodology')],
            }),
            async () => ({
              output: '# Skill: four-causes-method\n【装载后第一步】本方法论已进入提问程序',
              isError: false,
            }),
          )
        ).status,
      ).toBe('completed');

      // Turn 2: Load single-turn overlay WITHOUT calling end_methodology
      scriptB.push(async () =>
        toolResponse([{ id: 'c-o1', name: 'skill', arguments: '{"name":"character-naming"}' }]),
      );
      scriptB.push(async () => textResponse('起名完毕'));
      expect(
        (
          await hostB.ports.runNativeTurn(
            turnInput(projectPathB, coldSessionId, 'turn:b2b:2', '给主角起个名', [], {
              tools: [toolSpec('skill'), toolSpec('end_methodology')],
            }),
            async () => ({
              output: '# Skill: character-naming\n单轮命名规则',
              isError: false,
            }),
          )
        ).status,
      ).toBe('completed');

      // Turn 3: New ordinary user turn (MUST reset hasEntryOverlay=false!) calls legacy `end_methodology`
      // whose output lacks the new Chinese normal-mode phrase — must STILL exit underlying methodology!
      scriptB.push(async () =>
        toolResponse([{ id: 'c-end-legacy', name: 'end_methodology', arguments: '{}' }]),
      );
      scriptB.push(async () => textResponse('已退出'));
      expect(
        (
          await hostB.ports.runNativeTurn(
            turnInput(projectPathB, coldSessionId, 'turn:b2b:3', '我不做方法论了，退出吧', [], {
              tools: [toolSpec('skill'), toolSpec('end_methodology')],
            }),
            async () => ({
              output: 'Legacy methodology exited.',
              isError: false,
            }),
          )
        ).status,
      ).toBe('completed');

      // Compact history and verify Turn 4 does NOT resurrect `four-causes-method`!
      for (let i = 0; i < 10; i += 1) {
        scriptB.push(async () =>
          textResponse(`自由聊天回复 ${i}：` + 'brass clock narrative '.repeat(1600)),
        );
        expect(
          (
            await hostB.ports.runNativeTurn(
              turnInput(
                projectPathB,
                coldSessionId,
                `turn:b2b:f:${i}`,
                `自由聊天 ${i}：` + 'story context detail '.repeat(1600),
                [],
              ),
              async () => ({ output: 'unused', isError: false }),
            )
          ).status,
        ).toBe('completed');
      }
      let compactionWireB = '';
      scriptB.push(async (call) => {
        compactionWireB = JSON.stringify(call.payload.request);
        return textResponse('## 摘要\n- 普通聊天');
      });
      const captureB = captureNativeOperationForAuthor({
        projectPath: projectPathB,
        runPlan: { planId: 'p1' },
        roles: {
          contextSummary: {
            slot: 'configured-default',
            toolCandidates: [],
            permissionMode: 'readonly',
            maxRounds: 1,
          },
        },
      });
      const compResB = await hostB.ports.runNativeSessionCompaction!({
        projectPath: projectPathB,
        sessionId: coldSessionId,
        requestId: 'compact:b2b:1',
        capture: captureB,
        validateSource: () => undefined,
        abort: new AbortController().signal,
      });
      expect(compResB.status).toBe('completed');
      expect(compactionWireB).not.toContain('必须保留活跃方法论状态');

      let postSystemB = '';
      scriptB.push(async (call) => {
        const latestSys = inspectWire(call.payload.request.messages)
          .filter((m) => m.role === 'system')
          .at(-1);
        postSystemB =
          typeof latestSys?.content === 'string'
            ? latestSys.content
            : JSON.stringify(latestSys ?? '');
        return textResponse('正常普通模式回复');
      });
      const postTurnB = await hostB.ports.runNativeTurn(
        {
          ...turnInput(projectPathB, coldSessionId, 'turn:b2b:after', '继续普通聊天', []),
          systemPrompt: 'Base prompt B',
        },
        async () => ({ output: 'unused', isError: false }),
      );
      expect(postTurnB.status).toBe('completed');
      expect(postSystemB).not.toContain('[Active Methodology Keep-Alive]');
    } finally {
      revokePath(projectPathB);
    }
  });
});
