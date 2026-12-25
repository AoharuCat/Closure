// Native-default one-shot qualification, request identity and projection.

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GenerateFallbackEntry,
  NativeDialoguePorts,
  PiNativeOneShotInput,
  PiNativeOneShotResult,
  TextGenerationRequest,
  ThinkingControl,
} from '@closure/shared-contracts';

const { handle, senderProject } = vi.hoisted(() => ({ handle: vi.fn(), senderProject: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle } }));
vi.mock('../../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../main/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: senderProject,
}));
vi.mock('../../main/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: vi.fn(),
  })),
);

import { resolveModel } from '../../main/runtime/modelGateway/modelResolution';
import {
  __setNativeRoutingPortsForTest,
  deriveOneShotRequestId,
  extractOneShotPayload,
  mapThinkingControlToNative,
  oneShotResultToTextResponse,
  runRoutedNativeOneShot,
} from '../../main/runtime/piDurable/nativeOneShotRouting';

const resolveModelMock = vi.mocked(resolveModel);

// ══ fixture ══

function makePortsResult(overrides: Partial<PiNativeOneShotResult> = {}): PiNativeOneShotResult {
  return {
    content: 'NATIVE_ONESHOT_TEXT',
    modelRef: { keyId: 'key-a', modelId: 'model-x' },
    nativeEntryId: 'entry-42',
    replayed: false,
    ...overrides,
  };
}

/** 端口桩：只实现路由触及的两面；捕获 runNativeOneShot 入参。 */
function makeRoutingPorts(opts: {
  supports: boolean;
  result?: PiNativeOneShotResult;
  error?: Error;
}) {
  const oneShotInputs: PiNativeOneShotInput[] = [];
  const supportsNativeModel = vi.fn(async () => opts.supports);
  const runNativeOneShot = vi.fn(async (input: PiNativeOneShotInput) => {
    oneShotInputs.push(input);
    if (opts.error) throw opts.error;
    return opts.result ?? makePortsResult();
  });
  const ports = { supportsNativeModel, runNativeOneShot } as unknown as NativeDialoguePorts;
  __setNativeRoutingPortsForTest(ports);
  return { supportsNativeModel, runNativeOneShot, oneShotInputs };
}

const BASE_PARAMS = {
  projectPath: 'X:/proj/d5-route', // 仅作键传递（真实门用下面 tmp 目录另测）
  source: 'material-generate',
  invocationKey: 'mat-1:abc000',
  attempt: 1,
  modelRef: { keyId: 'default', modelId: 'default' } as const,
  system: '系统前缀',
  history: undefined,
  user: '把这段素材总结成条目',
  thinkingLevel: undefined,
  fallbacks: undefined,
  maxOutputTokens: undefined,
  onDelta: undefined,
  origin: undefined,
  abortSignal: undefined,
} as const;

describe('D5 nativeOneShotRouting — eligibility 链（收口顺序 + 短路）', () => {
  let projectPath = '';
  const prevEnv = process.env.ORISON_PI_DIALOGUE;

  beforeEach(async () => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-d5-route-'));
    delete process.env.ORISON_PI_DIALOGUE;
    resolveModelMock.mockReturnValue({
      keyId: 'key-a',
      modelId: 'model-x',
      protocol: 'anthropic',
    } as unknown as ReturnType<typeof resolveModel>);
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.ORISON_PI_DIALOGUE;
    else process.env.ORISON_PI_DIALOGUE = prevEnv;
    __setNativeRoutingPortsForTest(undefined);
    resolveModelMock.mockReset();
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('全门通过 → runNativeOneShot 恰一次：全载荷投影 + requestId 身份确定性 + 哨兵 ref 落成具体档', async () => {
    const { runNativeOneShot, oneShotInputs, supportsNativeModel } = makeRoutingPorts({
      supports: true,
    });
    const result = await runRoutedNativeOneShot({ ...BASE_PARAMS, projectPath });

    expect(result).toEqual(makePortsResult());
    expect(runNativeOneShot).toHaveBeenCalledTimes(1);
    expect(supportsNativeModel).toHaveBeenCalledTimes(1);
    // 哨兵 {default,default} → resolveModel 产物落成具体 {keyId,modelId}（protocol 剥离）。
    expect(supportsNativeModel).toHaveBeenCalledWith({ keyId: 'key-a', modelId: 'model-x' });

    const input = oneShotInputs[0];
    expect(input.projectPath).toBe(projectPath);
    expect(input.source).toBe('material-generate');
    expect(input.invocationKey).toBe('mat-1:abc000');
    expect(input.attempt).toBe(1);
    expect(input.systemPrompt).toBe('系统前缀');
    expect(input.userContent).toBe('把这段素材总结成条目');
    expect(input.modelRef).toEqual({ keyId: 'key-a', modelId: 'model-x' });
    // thinkingLevel / fallbacks / abort / history / maxOutputTokens / onDelta / origin
    // 全 undefined → 键缺席（非显式 undefined）。
    expect('thinkingLevel' in input).toBe(false);
    expect('fallbacks' in input).toBe(false);
    expect('abort' in input).toBe(false);
    expect('history' in input).toBe(false);
    expect('maxOutputTokens' in input).toBe(false);
    expect('onDelta' in input).toBe(false);
    expect('origin' in input).toBe(false);
    // D-PORT-02（修正语义）：requestId 不在端口输入上——host（dialogueHost
    // runNativeOneShot）由逻辑身份（source+invocationKey+attempt）派生，与载荷无关、
    // 跨进程稳定；载荷漂移同 id ⇒ host typed conflict（可达且正确）。此处断言派生
    // 函数对同一身份三元产出该 id（host 与路由共用 deriveOneShotRequestId 单源）。
    expect(
      deriveOneShotRequestId({
        source: 'material-generate',
        invocationKey: 'mat-1:abc000',
        attempt: 1,
      }),
    ).toBe('oneshot:material-generate:mat-1:abc000#1');
  });

  it('可选字段有值时如实投影（thinkingLevel / 非空 fallbacks / abort / history / maxOutputTokens / onDelta / origin）；空 fallbacks 键缺席', async () => {
    const { oneShotInputs } = makeRoutingPorts({ supports: true });
    const abort = new AbortController().signal;
    const fallbacks = [
      { keyId: 'key-b', modelId: 'model-y' },
    ] as unknown as readonly GenerateFallbackEntry[];
    const history = [{ role: 'user', content: '第一轮输入' }] as const;
    const onDelta = (text: string): void => {
      void text;
    };
    await runRoutedNativeOneShot({
      ...BASE_PARAMS,
      projectPath,
      thinkingLevel: 'high',
      fallbacks,
      abortSignal: abort,
      history,
      maxOutputTokens: 4096,
      onDelta,
      origin: { sessionId: 'sess-7' },
    });
    expect(oneShotInputs[0].thinkingLevel).toBe('high');
    expect(oneShotInputs[0].fallbacks).toBe(fallbacks);
    expect(oneShotInputs[0].abort).toBe(abort);
    expect(oneShotInputs[0].history).toBe(history);
    expect(oneShotInputs[0].maxOutputTokens).toBe(4096);
    expect(oneShotInputs[0].onDelta).toBe(onDelta);
    expect(oneShotInputs[0].origin).toEqual({ sessionId: 'sess-7' });
    // 修正 A4/A5 通道齐备：attempt 2（刻意重调用）投影如数（host 由身份派生
    // requestId=…#2——派生单源见 deriveOneShotRequestId 窗）。
    const { oneShotInputs: attemptInputs } = makeRoutingPorts({ supports: true });
    await runRoutedNativeOneShot({ ...BASE_PARAMS, projectPath, attempt: 2 });
    expect(attemptInputs[0].attempt).toBe(2);

    // 空链 = 缺省无链（gateway 快径）——键缺席，不传空数组。
    const { oneShotInputs: emptyChainInputs } = makeRoutingPorts({ supports: true });
    await runRoutedNativeOneShot({ ...BASE_PARAMS, projectPath, fallbacks: [] });
    expect('fallbacks' in emptyChainInputs[0]).toBe(false);
  });

  it.each([undefined, 'native', 'legacy', 'off', 'unknown'])(
    'selector %s still uses native without an activation marker',
    async (selector) => {
      if (selector === undefined) delete process.env.ORISON_PI_DIALOGUE;
      else process.env.ORISON_PI_DIALOGUE = selector;
      const { supportsNativeModel, runNativeOneShot } = makeRoutingPorts({ supports: true });
      await expect(runRoutedNativeOneShot({ ...BASE_PARAMS, projectPath })).resolves.toEqual(
        makePortsResult(),
      );
      expect(supportsNativeModel).toHaveBeenCalledOnce();
      expect(runNativeOneShot).toHaveBeenCalledOnce();
    },
  );

  it.each(['{"schema":1,"engine":"legacy"}', '{not-json', '{"schema":99,"engine":"old"}'])(
    'historical record %s is ignored without rewriting it',
    async (raw) => {
      mkdirSync(path.join(projectPath, '.closure'), { recursive: true });
      const record = path.join(projectPath, '.closure', 'native-activation.json');
      writeFileSync(record, raw, 'utf-8');
      const { runNativeOneShot } = makeRoutingPorts({ supports: true });
      await expect(runRoutedNativeOneShot({ ...BASE_PARAMS, projectPath })).resolves.toEqual(
        makePortsResult(),
      );
      expect(runNativeOneShot).toHaveBeenCalledOnce();
      expect(readFileSync(record, 'utf-8')).toBe(raw);
    },
  );

  it('model resolution failure propagates before native or provider dispatch', async () => {
    const error = new Error('ModelResolutionError: no enabled keys');
    resolveModelMock.mockImplementation(() => {
      throw error;
    });
    const { supportsNativeModel, runNativeOneShot } = makeRoutingPorts({ supports: true });
    await expect(runRoutedNativeOneShot({ ...BASE_PARAMS, projectPath })).rejects.toBe(error);
    expect(supportsNativeModel).not.toHaveBeenCalled();
    expect(runNativeOneShot).not.toHaveBeenCalled();
  });

  it('qualified CLI ref reaches the same native one-shot host without an HTTP support bypass', async () => {
    resolveModelMock.mockReturnValue({
      keyId: 'key-cli',
      modelId: 'model-cli',
      protocol: 'antigravity-cli',
    } as ReturnType<typeof resolveModel>);
    const { supportsNativeModel, runNativeOneShot } = makeRoutingPorts({ supports: false });
    const supportsExternalModel = vi.fn(async () => true);
    __setNativeRoutingPortsForTest({
      supportsNativeModel,
      supportsExternalModel,
      runNativeOneShot,
    } as unknown as NativeDialoguePorts);
    await runRoutedNativeOneShot({ ...BASE_PARAMS, projectPath });
    expect(supportsNativeModel).not.toHaveBeenCalled();
    expect(supportsExternalModel).toHaveBeenCalledOnce();
    expect(runNativeOneShot).toHaveBeenCalledOnce();
  });

  it('unsupported capability refuses before native dispatch', async () => {
    const { runNativeOneShot } = makeRoutingPorts({ supports: false });
    await expect(runRoutedNativeOneShot({ ...BASE_PARAMS, projectPath })).rejects.toMatchObject({
      name: 'ProtocolNotImplementedError',
      message: 'pi one-shot: model-unsupported',
    });
    expect(runNativeOneShot).not.toHaveBeenCalled();
  });
  it('native 失败 = typed throw 原样上抛（无 legacy 回落重发/吞错）', async () => {
    const boom = new Error('PiNativeOneShotFailed: provider 502');
    makeRoutingPorts({ supports: true, error: boom });
    await expect(runRoutedNativeOneShot({ ...BASE_PARAMS, projectPath })).rejects.toBe(boom);
  });

  it('replayed:true 结果原样透传（零物理调用复用指示不打折不转换）', async () => {
    makeRoutingPorts({
      supports: true,
      result: makePortsResult({ replayed: true, content: 'REPLAY_SAME_BYTES' }),
    });
    await expect(runRoutedNativeOneShot({ ...BASE_PARAMS, projectPath })).resolves.toEqual(
      makePortsResult({ replayed: true, content: 'REPLAY_SAME_BYTES' }),
    );
  });
});

describe('D5 registered renderer generation lane', () => {
  beforeEach(async () => {
    handle.mockClear();
    senderProject
      .mockReset()
      .mockImplementation((id: number) => (id === 17 ? 'qualified-project' : undefined));
    resolveModelMock.mockReturnValue({
      keyId: 'key-a',
      modelId: 'model-x',
      protocol: 'anthropic-compatible',
      baseUrl: 'https://scripted.invalid',
      apiKey: 'scripted-key',
      capability: 'text',
    });
    const { registerModelGatewayIpc } = await vi.importActual<
      typeof import('../../main/ipc/modelGatewayIpc')
    >('../../main/ipc/modelGatewayIpc');
    registerModelGatewayIpc();
  });

  afterEach(() => {
    __setNativeRoutingPortsForTest(undefined);
    resolveModelMock.mockReset();
  });

  it.each([
    [undefined, undefined],
    ['dialogue', undefined],
    ['background', undefined],
    [undefined, 'session-7'],
    ['dialogue', 'session-7'],
    ['background', 'session-7'],
  ] as const)(
    'renderer lane %s with session %s preserves the default without minting origin authority',
    async (lane, sessionId) => {
      const { oneShotInputs, runNativeOneShot } = makeRoutingPorts({ supports: true });
      const handler = handle.mock.calls.find(([channel]) => channel === 'model:generate-text')![1];
      const mainFrame = {};
      await handler(
        { sender: { id: 17, isDestroyed: () => false, mainFrame }, senderFrame: mainFrame },
        {
          ref: { keyId: 'key-a', modelId: 'model-x' },
          request: {
            model: 'model-x',
            messages: [{ role: 'user', content: 'renderer question' }],
            ...(lane !== undefined ? { lane } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
            origin: { sessionId: 'forged-session', requireNativeParent: true },
            runPlan: { planId: 'forged-plan' },
            projectPath: 'forged-project',
          },
        },
      );
      expect(runNativeOneShot).toHaveBeenCalledOnce();
      expect(senderProject).toHaveBeenCalledWith(17);
      expect(oneShotInputs[0]).toMatchObject({
        projectPath: 'qualified-project',
        source: 'renderer-generate',
      });
      expect(oneShotInputs[0].origin).toEqual({
        ...(sessionId !== undefined ? { sessionId } : {}),
        lane: lane ?? 'dialogue',
      });
      expect(oneShotInputs[0]).not.toHaveProperty('runPlan');
    },
  );

  it('an unregistered renderer cannot claim a project through session or lane fields', async () => {
    const { supportsNativeModel, runNativeOneShot } = makeRoutingPorts({ supports: true });
    const handler = handle.mock.calls.find(([channel]) => channel === 'model:generate-text')![1];
    const mainFrame = {};
    await expect(
      handler(
        { sender: { id: 18, isDestroyed: () => false, mainFrame }, senderFrame: mainFrame },
        {
          ref: { keyId: 'key-a', modelId: 'model-x' },
          request: {
            model: 'model-x',
            messages: [{ role: 'user', content: 'hello' }],
            sessionId: 'session-7',
            lane: 'background',
            projectPath: 'qualified-project',
          },
        },
      ),
    ).rejects.toThrow('no trusted sender/project host context');
    expect(supportsNativeModel).not.toHaveBeenCalled();
    expect(runNativeOneShot).not.toHaveBeenCalled();
  });

  it('getSoleWatchedProjectDir global watch helper remains removed from projectIpc exports', () => {
    const src = readFileSync(path.resolve(__dirname, '../../main/ipc/projectIpc.ts'), 'utf-8');
    expect(src).not.toMatch(/export\s+(?:function|const|let|var)\s+getSoleWatchedProjectDir\b/);
  });
});

// ══ D-PORT-02（修正语义）：requestId 逻辑身份确定性 ══

describe('D5 deriveOneShotRequestId — 逻辑身份派生（与载荷无关）', () => {
  const IDENTITY = {
    source: 'lint-classify',
    invocationKey: 'lint:issue-9',
    attempt: 1,
  };

  it('同身份 → 同 id（纯函数确定性：跨进程 durable replay 的前提）', () => {
    expect(deriveOneShotRequestId(IDENTITY)).toBe(
      deriveOneShotRequestId({
        source: 'lint-classify',
        invocationKey: 'lint:issue-9',
        attempt: 1,
      }),
    );
    expect(deriveOneShotRequestId(IDENTITY)).toBe('oneshot:lint-classify:lint:issue-9#1');
  });

  it('身份任一分量变化 → id 变化（source / invocationKey / attempt 递增）', () => {
    const base = deriveOneShotRequestId(IDENTITY);
    expect(deriveOneShotRequestId({ ...IDENTITY, source: 'material-generate' })).not.toBe(base);
    expect(deriveOneShotRequestId({ ...IDENTITY, invocationKey: 'lint:issue-10' })).not.toBe(base);
    expect(deriveOneShotRequestId({ ...IDENTITY, attempt: 2 })).not.toBe(base);
  });

  it('载荷不参与 id（root 修正 A1）：同逻辑调用 + 载荷意外漂移保持同 id → host typed conflict 可达；刻意新调用换 key/递增 attempt 不塌缩', () => {
    // requestId 是身份派生串——不存在把 model/system/user 塞进 id 的通道：设计上
    // 「同 id 异载荷」由 host admission 的 turnAssignment/submission conflict 承接
    //（d5OneShotHost.test.ts 冲突窗），此处断言派生函数对身份三元的完备性。
    const byIdentity = new Set(
      [{ ...IDENTITY }, { ...IDENTITY, attempt: 1 }, { ...IDENTITY, source: 'lint-classify' }].map(
        (v) => deriveOneShotRequestId(v),
      ),
    );
    expect(byIdentity.size).toBe(1);
  });

  it('attempt 非法值（<1 / 非整数）→ 规范化为 1（防御，不产生漂移 id）', () => {
    expect(deriveOneShotRequestId({ source: 's', invocationKey: 'k', attempt: 0 })).toBe(
      'oneshot:s:k#1',
    );
    expect(deriveOneShotRequestId({ source: 's', invocationKey: 'k', attempt: 1.5 })).toBe(
      'oneshot:s:k#1',
    );
  });
});

// ══ one-shot 形状判据 + thinking 映射 + 结果投影 ══

function msg(role: string, content: unknown): { role: string; content: unknown } {
  return { role, content };
}

describe('D5 extractOneShotPayload — 严格单发形状', () => {
  const asReq = (messages: Array<{ role: string; content: unknown }>) =>
    ({ messages }) as unknown as TextGenerationRequest;

  it('system + user 纯 string → 提取（history 为空数组）', () => {
    expect(extractOneShotPayload(asReq([msg('system', 'S'), msg('user', 'U')]))).toEqual({
      system: 'S',
      history: [],
      user: 'U',
    });
  });

  it('仅 user（无 system）→ { system: undefined, history: [], user }', () => {
    expect(extractOneShotPayload(asReq([msg('user', 'U')]))).toEqual({
      system: undefined,
      history: [],
      user: 'U',
    });
  });

  it('修正 A2：多 user / user+assistant 在先轮次 → history 承载，末条 user 为本轮输入', () => {
    // repair（CR-5 追加修复指令）与多轮文本载荷在 native 接纳上承载——不是
    // one-user-only 回落。
    expect(extractOneShotPayload(asReq([msg('user', 'U1'), msg('user', 'U2')]))).toEqual({
      system: undefined,
      history: [{ role: 'user', content: 'U1' }],
      user: 'U2',
    });
    expect(
      extractOneShotPayload(asReq([msg('user', 'U1'), msg('assistant', 'A1'), msg('user', 'U2')])),
    ).toEqual({
      system: undefined,
      history: [
        { role: 'user', content: 'U1' },
        { role: 'assistant', content: 'A1' },
      ],
      user: 'U2',
    });
    expect(
      extractOneShotPayload(asReq([msg('system', 'S'), msg('user', 'U1'), msg('user', 'U2')])),
    ).toEqual({
      system: 'S',
      history: [{ role: 'user', content: 'U1' }],
      user: 'U2',
    });
  });

  it('malformed or empty content, tool messages and missing final user refuse extraction', () => {
    // user 后跟 assistant（末条 assistant）→ 无本轮输入，不路由。
    expect(extractOneShotPayload(asReq([msg('user', 'U'), msg('assistant', 'A')]))).toBeUndefined();
    expect(
      extractOneShotPayload(asReq([msg('system', 'S'), msg('user', 'U1'), msg('assistant', 'A1')])),
    ).toBeUndefined();
    expect(
      extractOneShotPayload(asReq([msg('user', [{ type: 'text', text: '' }])])),
    ).toBeUndefined();
    expect(extractOneShotPayload(asReq([msg('user', []), msg('user', 'U')]))).toBeUndefined();
    expect(extractOneShotPayload(asReq([msg('system', 'S')]))).toBeUndefined();
    expect(extractOneShotPayload(asReq([]))).toBeUndefined();
    expect(extractOneShotPayload(asReq([msg('tool', 'T')]) as never)).toBeUndefined();
  });
});

describe('D5 mapThinkingControlToNative', () => {
  it('custom travels in generation controls; named tiers retain their native mapping', () => {
    expect(mapThinkingControlToNative(undefined)).toBeUndefined();
    expect(mapThinkingControlToNative({ level: 'custom', custom: '1024' } as ThinkingControl)).toBe(
      undefined,
    );
    expect(mapThinkingControlToNative({ level: 'high' } as ThinkingControl)).toBe('high');
  });
});

describe('D5 oneShotResultToTextResponse — 消费方零适配投影', () => {
  it('全字段：model/text/finishReason/usage 三计数', () => {
    const mapped = oneShotResultToTextResponse(
      makePortsResult({
        content: '正文',
        finishReason: 'length',
        usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
      }),
    );
    expect(mapped).toEqual({
      model: 'model-x',
      text: '正文',
      finishReason: 'length',
      usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    });
  });

  it('最小结果：仅 model/text（usage/finishReason 键缺席，非显式 undefined）', () => {
    const mapped = oneShotResultToTextResponse(makePortsResult());
    expect(mapped).toEqual({ model: 'model-x', text: 'NATIVE_ONESHOT_TEXT' });
    expect('usage' in mapped).toBe(false);
    expect('finishReason' in mapped).toBe(false);
  });
});
