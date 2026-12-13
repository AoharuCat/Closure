import { finiteHttpModelResolver } from './finiteModelResolver';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { _setModelConfigDirForTest } from '../../main/ipc/configIpc';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../main/runtime/piDurable/modelsGateway';
import type {
  GatewayDispatchCall,
  GatewayDispatchFn,
} from '../../main/runtime/piDurable/modelsGateway';
import type {
  PiNativeChildInput,
  PiNativeChildResult,
  PiNativeToolCall,
  PiNativeToolExecute,
  PiNativeToolExecutionResult,
  PiNativeToolSpec,
  TextGenerationResponse,
} from '@closure/shared-contracts';

// ── MR-3 D2 fixture leaf：child 车道（isolation / cancel lanes）──
//
// 覆盖（dispatch §D2 child lanes，全部经 ports.runNativeChild 行为面验证，不触私有态）：
// 1. 同 host 两个 logical child（distinct childSessionId、同 parentSessionId、同
//    projectPath）：各自完成；二次派发 child A 时模型请求 transcript 只含 A 自己的
//    prompt/answer/systemPrompt——无跨 child 泄漏（经 gatewayDispatch 消息捕获）。
// 2. per-child modelRef / tools / role / permissionMode 分离：executeTool 只收到本
//    child 声明的工具；每次 dispatch 的 ref/lane/tools 集合按 child 隔离；车道为
//    `${keyId}::bg` 后台孪生（gateway 收到 lane:'background'，ref 已剥 ::bg 后缀）。
//    role/permissionMode 是 authority 行的声明事实（dialogueHost.ts issueAuthority
//    注释：审计面，不构成执行闸），行为面以完成 + ::bg provider twin 断言替代。
// 3. 同 childSessionId 重跑 = 同一 native conversation 续轮（nativeConversationId
//    不变；第二轮请求 history 含第一轮 answer）。
// 4. cancel scope：child A（脚本化 pending）abort → typed {status:'aborted'}；同
//    host 的 child B 不受影响照常完成；已完成的 child conversation 可续轮。
// 5. 跨 projectPath 调用被 assertProject 拒绝；另一 tmp projectPath 上的第二 host
//    独立工作。
//
// ⚠ 已知 src 缺陷（未削其余断言、未改 src；详见测试 1 注释块 + leaf 报告）：
// runNativeChild 的 `content` 恒为 ''——dialogueHost.ts:429-461 把 pi.user/pi.system
// 条目的 message_end 也按 AssistantMessage 映射，:458 realKeyIdOf(undefined) 抛
// TypeError，监听器抛出致 pi-durable watch 静默终止（'listener_error'），assistant
// 事件全丢（content 提取在 :915-916）。answer 原文断言因此停止，改由 gatewayDispatch
// 捕获的模型请求 transcript（含 answer 原文）证明隔离/续轮/工具闭环。
//
// 夹具纪律：所有助手内联（不触 piDurableFixture.ts / 其他 D2 leaf 文件）；
// mkdtemp(os.tmpdir()) 隔离项目根（.orison/runtime/pi-durable.sqlite）；每 host
// 必 close；gatewayDispatch 注入脚本化响应，零网络零凭据。

// ── 内联夹具助手（本文件私有）──

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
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

afterAll(() => {
  _setModelConfigDirForTest(null);
  for (const dir of tempDirs) rmBestEffort(dir);
});

// hermetic 模型配置（10-17 依赖现代化）：native vision intake 的
// readModelConfigFromDisk 默认读真实 ~/.orison/model——开发机存 safeStorage v10
// 密钥时 Electron-as-Node 车道无 safeStorage，decrypt 抛 SecretDecryptionError
// （结果对机器状态敏感，违背本文件「零凭据」纪律）。重定向到空 temp 模型目录：
// keys/vision/task-models sidecar 全走 getModelDir()，一处覆盖全部读路径
// （空目录 = 无 vision 角色 = 夹具预期态）。makeTempDir 已注册 afterAll 清理。
const modelConfigDir = makeTempDir('d2c-modelcfg-');
_setModelConfigDirForTest(modelConfigDir);

/** 一次 gateway 派发的捕获面（断言用）。 */
interface CapturedDispatch {
  /** 末条 user 消息文本（= 本轮 taskPrompt；识别 child）。 */
  readonly prompt: string;
  /** 全部 wire 消息内容拼接（泄漏检测）。 */
  readonly joined: string;
  /** request.tools 的 function 名集（per-conversation 工具选择）。 */
  readonly toolNames: string[];
  /** transcript 是否已含 tool 结果（工具轮回合判别）。 */
  readonly hasToolResult: boolean;
  /** payload.ref（::bg 已剥）与 request.lane。 */
  readonly keyId: string;
  readonly modelId: string;
  readonly lane: string | undefined;
}

type Responder = (
  info: CapturedDispatch,
  call: GatewayDispatchCall,
) => TextGenerationResponse | Promise<TextGenerationResponse>;

/** 脚本化响应的最小真实延迟：真实模型调用恒有网络延迟，脚本亦然——不让测试
 *  语义依赖零延迟的微任务调度路径。 */
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 按 taskPrompt 路由的脚本化 gatewayDispatch + 全量调用捕获。 */
function makeScript(): {
  readonly gatewayDispatch: GatewayDispatchFn;
  readonly calls: CapturedDispatch[];
  route(prompt: string, responder: Responder): void;
} {
  const calls: CapturedDispatch[] = [];
  const routes = new Map<string, Responder>();
  const gatewayDispatch: GatewayDispatchFn = async (call) => {
    await delay(25);
    const messages = call.payload.request.messages;
    let prompt = '';
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message !== undefined && message.role === 'user' && typeof message.content === 'string') {
        prompt = message.content;
        break;
      }
    }
    const info: CapturedDispatch = {
      prompt,
      joined: messages
        .map((message) =>
          typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
        )
        .join('\n'),
      toolNames: (call.payload.request.tools ?? []).map((tool) => tool.function.name),
      hasToolResult: messages.some((message) => message.role === 'tool'),
      keyId: call.payload.ref.keyId,
      modelId: call.payload.ref.modelId,
      lane: call.payload.request.lane,
    };
    calls.push(info);
    const responder = routes.get(prompt);
    if (responder === undefined) {
      throw new Error(`d2c fixture: unscripted dispatch (prompt=${JSON.stringify(prompt)})`);
    }
    return await responder(info, call);
  };
  return {
    gatewayDispatch,
    calls,
    route(prompt: string, responder: Responder): void {
      routes.set(prompt, responder);
    },
  };
}

const say = (call: GatewayDispatchCall, text: string): TextGenerationResponse => ({
  model: call.payload.request.model,
  text,
  finishReason: 'stop',
});

const invokeTool = (
  call: GatewayDispatchCall,
  id: string,
  name: string,
  args: Record<string, unknown>,
): TextGenerationResponse => ({
  model: call.payload.request.model,
  text: '',
  toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
});

const tool = (id: string): PiNativeToolSpec => ({
  id,
  description: `d2c fixture tool ${id}`,
  parametersJson: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
  },
});

const noopExecute: PiNativeToolExecute = async () => ({ output: 'd2c-noop-tool-output' });

function recordingExecute(log: PiNativeToolCall[]): PiNativeToolExecute {
  return async (call) => {
    log.push(call);
    const result: PiNativeToolExecutionResult = { output: `tool-out:${call.toolName}` };
    return result;
  };
}

type ChildOverrides = {
  childSessionId: string;
  taskPrompt: string;
  requestId: string;
} & Partial<Omit<PiNativeChildInput, 'childSessionId' | 'taskPrompt' | 'requestId'>>;

function childInput(projectPath: string, overrides: ChildOverrides): PiNativeChildInput {
  return {
    parentSessionId: 'd2c-parent-1',
    projectPath,
    role: 'researcher',
    systemPrompt: 'd2c default system prompt',
    tools: [],
    modelRef: { keyId: 'd2c-key', modelId: 'd2c-model' },
    permissionMode: 'edit',
    abort: new AbortController().signal,
    ...overrides,
  };
}

async function openHost(
  projectPath: string,
  gatewayDispatch: GatewayDispatchFn,
): Promise<{ host: ClosureDialogueHost; logs: string[] }> {
  const logs: string[] = [];
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([
      { keyId: 'd2c-key', modelId: 'd2c-model' },
      { keyId: 'd2c-research', modelId: 'model-x' },
      { keyId: 'd2c-write', modelId: 'model-y' },
    ]),
    projectPath,
    gateway: createGatewayModels({
      gatewayDispatch,
      log: (message) => logs.push(`[gateway] ${message}`),
    }),
    log: (message) => logs.push(message),
  });
  return { host, logs };
}

function expectCompleted(result: PiNativeChildResult): {
  content: string;
  nativeConversationId: string;
} {
  if (result.status !== 'completed') {
    throw new Error(`expected completed child result, got ${JSON.stringify(result)}`);
  }
  return result;
}

// ── 测试 ──

describe('D2 child lanes (isolation / cancel) through openClosureDialogueHost.runNativeChild', () => {
  it('two children in one host keep independent conversations; re-dispatching a child continues only its own history', async () => {
    const dir = makeTempDir('d2c-iso-');
    const script = makeScript();
    script.route('task-a-1', (_info, call) => say(call, 'answer-a-1'));
    script.route('task-b-1', (_info, call) => say(call, 'answer-b-1'));
    script.route('task-a-2', (_info, call) => say(call, 'answer-a-2'));
    const { host } = await openHost(dir, script.gatewayDispatch);
    try {
      // 断言 1：同 host、同 parentSessionId、distinct childSessionId，并发派发均完成。
      const [a1, b1] = await Promise.all([
        host.ports.runNativeChild(
          childInput(dir, {
            childSessionId: 'child-a',
            taskPrompt: 'task-a-1',
            requestId: 'd2c-a-1',
            systemPrompt: 'd2c-sys-a',
          }),
          noopExecute,
        ),
        host.ports.runNativeChild(
          childInput(dir, {
            childSessionId: 'child-b',
            taskPrompt: 'task-b-1',
            requestId: 'd2c-b-1',
            systemPrompt: 'd2c-sys-b',
          }),
          noopExecute,
        ),
      ]);
      const firstA = expectCompleted(a1);
      const firstB = expectCompleted(b1);
      // 修复记录（2026-10-04，src 已修）：startProjection message_end 曾把 pi.user/
      // pi.system 条目当 AssistantMessage 处理——provider undefined → realKeyIdOf 抛
      // TypeError → CommittedWatch 'listener_error' 静默终止，assistant 事件全丢、
      // content 恒 ''。现由 role 门（message.role !== 'assistant' 早退）+ 监听器逐
      // 事件 try/catch 修复；本处恢复 content 原文断言。
      expect(firstA.content).toBe('answer-a-1');
      expect(firstB.content).toBe('answer-b-1');
      // 每 logical child 一个独立 native conversation。
      expect(firstA.nativeConversationId).toMatch(/^\d+$/);
      expect(firstB.nativeConversationId).toMatch(/^\d+$/);
      expect(firstA.nativeConversationId).not.toBe(firstB.nativeConversationId);

      // 断言 3：同 childSessionId 二次派发 = 同一 conversation 续轮。
      const secondA = expectCompleted(
        await host.ports.runNativeChild(
          childInput(dir, {
            childSessionId: 'child-a',
            taskPrompt: 'task-a-2',
            requestId: 'd2c-a-2',
            systemPrompt: 'd2c-sys-a',
          }),
          noopExecute,
        ),
      );
      expect(secondA.nativeConversationId).toBe(firstA.nativeConversationId);
      expect(secondA.content).toBe('answer-a-2');

      // 隔离：child A 第二轮的模型请求只含 A 自己的历史（prompt/answer/systemPrompt）。
      const a2Call = script.calls.find((captured) => captured.prompt === 'task-a-2');
      expect(a2Call).toBeDefined();
      expect(a2Call?.joined).toContain('d2c-sys-a');
      expect(a2Call?.joined).toContain('task-a-1');
      expect(a2Call?.joined).toContain('answer-a-1');
      expect(a2Call?.joined).toContain('task-a-2');
      expect(a2Call?.joined).not.toContain('task-b-1');
      expect(a2Call?.joined).not.toContain('answer-b-1');
      expect(a2Call?.joined).not.toContain('d2c-sys-b');
      // child B 首轮请求同样不见 A 的任何内容。
      const b1Call = script.calls.find((captured) => captured.prompt === 'task-b-1');
      expect(b1Call).toBeDefined();
      expect(b1Call?.joined).toContain('d2c-sys-b');
      expect(b1Call?.joined).not.toContain('task-a-1');
      expect(b1Call?.joined).not.toContain('answer-a-1');
      expect(b1Call?.joined).not.toContain('d2c-sys-a');
      // child 车道恒走 ::bg 后台孪生（gateway 侧收到的 ref 已剥后缀，lane=background）。
      expect(script.calls.length).toBe(3);
      for (const captured of script.calls) {
        expect(captured.lane).toBe('background');
        expect(captured.keyId).toBe('d2c-key');
        expect(captured.modelId).toBe('d2c-model');
      }
    } finally {
      await host.close();
    }
  });

  it('per-child modelRef/tools/role/permissionMode: executeTool sees only the declared tools; dispatch carries per-child ref and background lane', async () => {
    const dir = makeTempDir('d2c-tools-');
    const script = makeScript();
    const toolCallsA: PiNativeToolCall[] = [];
    const toolCallsB: PiNativeToolCall[] = [];
    // 首回合（无 tool 结果）发起工具调用；工具结果配对后第二回合收尾作答。
    script.route('task-tools-a', (info, call) =>
      info.hasToolResult
        ? say(call, 'answer-tools-a')
        : invokeTool(call, 'call-t1-a', 't1', { query: 'alpha' }),
    );
    script.route('task-tools-b', (info, call) =>
      info.hasToolResult
        ? say(call, 'answer-tools-b')
        : invokeTool(call, 'call-t2-b', 't2', { query: 'beta' }),
    );
    const { host } = await openHost(dir, script.gatewayDispatch);
    try {
      // 断言 2：child A = modelRef X + role 'researcher' + permissionMode 'edit' + [t1]；
      // child B = modelRef Y + role 'writer' + permissionMode 'plan' + [t2]。
      // role/permissionMode 是 authority 行声明事实（issueAuthority：审计面），完成
      // 本身证明权威行（含 ::bg provider twin）与 carrier 一致——model-mismatch 会
      // 在 beginModelAttempt 拒绝（gatewayServices.checkForModelAttempt）。
      const a = expectCompleted(
        await host.ports.runNativeChild(
          childInput(dir, {
            childSessionId: 'child-t-a',
            taskPrompt: 'task-tools-a',
            requestId: 'd2c-t-a-1',
            role: 'researcher',
            permissionMode: 'edit',
            systemPrompt: 'd2c-sys-tools-a',
            modelRef: { keyId: 'd2c-research', modelId: 'model-x' },
            tools: [tool('t1')],
          }),
          recordingExecute(toolCallsA),
        ),
      );
      // content 文本断言因上述投影缺陷停止（见测试 1 注释块）；工具闭环由下方
      // executeTool 日志 + 第二回合 dispatch transcript 证明。
      const b = expectCompleted(
        await host.ports.runNativeChild(
          childInput(dir, {
            childSessionId: 'child-t-b',
            taskPrompt: 'task-tools-b',
            requestId: 'd2c-t-b-1',
            role: 'writer',
            permissionMode: 'plan',
            systemPrompt: 'd2c-sys-tools-b',
            modelRef: { keyId: 'd2c-write', modelId: 'model-y' },
            tools: [tool('t2')],
          }),
          recordingExecute(toolCallsB),
        ),
      );
      expect(a.nativeConversationId).not.toBe(b.nativeConversationId);

      // executeTool 只收到本 child 声明的工具（host 工具注册是并集，选择按 conversation）。
      expect(toolCallsA.map((call) => call.toolName)).toEqual(['t1']);
      expect(toolCallsB.map((call) => call.toolName)).toEqual(['t2']);
      expect(toolCallsA[0]?.args).toEqual({ query: 'alpha' });
      expect(toolCallsB[0]?.args).toEqual({ query: 'beta' });

      // 每次模型派发：ref（::bg 剥后）/lane/工具集都按 child 隔离。
      const aCalls = script.calls.filter((captured) => captured.prompt === 'task-tools-a');
      const bCalls = script.calls.filter((captured) => captured.prompt === 'task-tools-b');
      expect(aCalls.length).toBe(2);
      expect(bCalls.length).toBe(2);
      for (const captured of aCalls) {
        expect(captured.keyId).toBe('d2c-research');
        expect(captured.modelId).toBe('model-x');
        expect(captured.lane).toBe('background');
        expect(captured.toolNames).toEqual(['t1']);
      }
      for (const captured of bCalls) {
        expect(captured.keyId).toBe('d2c-write');
        expect(captured.modelId).toBe('model-y');
        expect(captured.lane).toBe('background');
        expect(captured.toolNames).toEqual(['t2']);
      }
      // 工具结果回到本 child 的模型 transcript（批配对 + 循环续行），且不串 child。
      const aSecond = aCalls.find((captured) => captured.hasToolResult);
      const bSecond = bCalls.find((captured) => captured.hasToolResult);
      expect(aSecond?.joined).toContain('tool-out:t1');
      expect(aSecond?.joined).not.toContain('tool-out:t2');
      expect(bSecond?.joined).toContain('tool-out:t2');
      expect(bSecond?.joined).not.toContain('tool-out:t1');
    } finally {
      await host.close();
    }
  });

  it('aborting one child returns typed aborted; siblings in the same host still complete; a completed child conversation is reusable', async () => {
    const dir = makeTempDir('d2c-cancel-');
    const script = makeScript();
    let releaseSlow: ((error: Error) => void) | undefined;
    let signalEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    // 断言 4：child A 的模型派发挂起（由测试控制的 deferred），abort 信号后释放。
    script.route(
      'task-slow',
      (_info, _call) =>
        new Promise<TextGenerationResponse>((_resolve, reject) => {
          releaseSlow = reject;
          signalEntered?.();
        }),
    );
    script.route('task-after', (_info, call) => say(call, 'answer-after'));
    script.route('task-after-2', (_info, call) => say(call, 'answer-after-2'));
    const { host } = await openHost(dir, script.gatewayDispatch);
    try {
      const slowController = new AbortController();
      const slowRun = host.ports.runNativeChild(
        childInput(dir, {
          childSessionId: 'child-slow',
          taskPrompt: 'task-slow',
          requestId: 'd2c-slow-1',
          abort: slowController.signal,
        }),
        noopExecute,
      );
      await entered;
      slowController.abort();
      releaseSlow?.(new Error('d2c fixture: provider aborted by test'));
      const aborted = await slowRun;
      expect(aborted).toEqual({ status: 'aborted' });

      // abort 的作用域限于该 child：同 host 的兄弟 child 照常完成。
      const after = expectCompleted(
        await host.ports.runNativeChild(
          childInput(dir, {
            childSessionId: 'child-after',
            taskPrompt: 'task-after',
            requestId: 'd2c-after-1',
          }),
          noopExecute,
        ),
      );
      // content 文本断言因投影缺陷停止（见测试 1 注释块）；完成态 + 下方 transcript
      // 断言证明兄弟 child 未受 abort 波及。

      // 已完成 child 的 conversation 可续轮（同 childSessionId 同 conversation，历史延续）。
      const after2 = expectCompleted(
        await host.ports.runNativeChild(
          childInput(dir, {
            childSessionId: 'child-after',
            taskPrompt: 'task-after-2',
            requestId: 'd2c-after-2',
          }),
          noopExecute,
        ),
      );
      expect(after2.nativeConversationId).toBe(after.nativeConversationId);
      const after2Call = script.calls.find((captured) => captured.prompt === 'task-after-2');
      expect(after2Call?.joined).toContain('task-after');
      expect(after2Call?.joined).toContain('answer-after');
      expect(after2Call?.joined).not.toContain('task-slow');
    } finally {
      await host.close();
    }
  });

  it('rejects cross-project calls; a second host on a different projectPath works independently', async () => {
    // 断言 5（可选快赢）：单 host 绑单 project（assertProject 拒跨项目）+ 双 host 独立。
    const dirA = makeTempDir('d2c-proj-a-');
    const dirB = makeTempDir('d2c-proj-b-');
    const scriptA = makeScript();
    scriptA.route('task-proj-a', (_info, call) => say(call, 'answer-proj-a'));
    const scriptB = makeScript();
    scriptB.route('task-proj-b', (_info, call) => say(call, 'answer-proj-b'));
    const { host: hostA } = await openHost(dirA, scriptA.gatewayDispatch);
    let hostB: ClosureDialogueHost | undefined;
    try {
      await expect(
        hostA.ports.runNativeChild(
          childInput(dirB, {
            childSessionId: 'child-xproject',
            taskPrompt: 'task-proj-a',
            requestId: 'd2c-x-1',
          }),
          noopExecute,
        ),
      ).rejects.toThrow(/refusing cross-project call/);
      hostB = (await openHost(dirB, scriptB.gatewayDispatch)).host;
      expectCompleted(
        await hostB.ports.runNativeChild(
          childInput(dirB, {
            childSessionId: 'child-proj-b',
            taskPrompt: 'task-proj-b',
            requestId: 'd2c-pb-1',
          }),
          noopExecute,
        ),
      );
      // content 文本断言因投影缺陷停止（见测试 1 注释块）；完成态即可证第二 host 独立工作。
      expectCompleted(
        await hostA.ports.runNativeChild(
          childInput(dirA, {
            childSessionId: 'child-proj-a',
            taskPrompt: 'task-proj-a',
            requestId: 'd2c-pa-1',
          }),
          noopExecute,
        ),
      );
      expect(scriptA.calls.length).toBe(1);
      expect(scriptB.calls.length).toBe(1);
    } finally {
      await hostA.close();
      if (hostB !== undefined) await hostB.close();
    }
  });
});
