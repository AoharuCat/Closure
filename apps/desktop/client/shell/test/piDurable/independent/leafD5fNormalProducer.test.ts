import { finiteHttpModelResolver } from '../finiteModelResolver';
// ── MR-3 D5 §5f.1 leaf 5f-A 独立验证（独立 GLM5.3 上下文，收到模型名 glm-5.3）──
//
// 独立复验冻结合同（interface-contract.md §5f.1「normal issuing producer」，root
// 2026-10-07 冻结；不修改任何 production 代码；全新独立 fixture，与 d5 族 /
// leafA / leafB / leafD5* / leafG1 / leafG2 / d5fMainSmoke 零文件共享，仅只读参考
// leafD5RunBudgetPlanConflict（真 host 流）与 agentIpcAgyBridgeWiring（agentIpc 真
// handler 缝）两文件的 harness 模式，场景全新）：
//   1. agent:stream-message 缺省计划附着（真 handler 缝）：项目 plans 文件带
//      defaultPlanId → streamMessage 输入 additive 附着 runPlan:{planId}；缺文件
//      重放 → 零附着；renderer 伪造 planId 不进 streamMessage（main-process
//      单源选择，caller 数值不是权威）。
//   2. agent:abort-run 消费 durable cancel-basis（真 handler 缝）：native 激活项目
//      stop → cancelNativeRun 恰一次、参数 {projectPath, sessionId,
//      reason:'ui-stop'}；未激活直跳；探测 reject 不破 stop（best-effort）；
//      非驻留会话两端口零调用。
//   3. applyModelHardLimitsConfig 登记面（真函数 + 真 gateway）：缺文件 / key 级 +
//      models 细分 + 五种坏条目混排（坏条目不中断其余）/ models 非对象 /
//      schemaVersion≠1 / corrupt JSON；真 gateway observable（通配整键生效、细分
//      精确、无通配键其它 modelId 无限额）。
//   4. 配置 → 预留链路（真 host）：hard-limits 文件值 90_000/9_999 + plans ceiling
//      500_000 → 声明 plan 的 one-shot reservedTokens=99_999、bound.source=
//      'validated-hard-model-limits'（文件值即预留，非 catalog 缺省）。
//   5. 配置窗 per host-open：host 开着时改文件（90_000→80_000）同 host 仍取旧值；
//      close + 重开（新 gateway + 重新 apply）后取新值 89_999（无进程内缓存漂移面）。
//   6. resolveOrdinaryRunPlan 生产选择面（真 registry 函数）：合法 / 缺文件 /
//      漂移（重写去 defaultPlanId 后同缓存 store 再取 → undefined）/ schema≠1 /
//      非 string / corrupt。
//   7.（加分，qualified）ensureHost 装配面：真 pathGuard allowPath 授权 + 真
//      ensureHost 打开 host 并应用硬限额配置（warn 面观测 registered 1 key）。
//      ensureHost 自建 gateway 无 dispatch 注入口——真派发未达，如实限定为
//      「reviewed seam，未达真派发」。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 不匹配失败——见 d5LegacyMigration / leafB / leafG2 头注）。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

const {
  handle,
  loggerObj,
  loggerWarn,
  resolveModelMock,
  abortBridgeSessionMock,
  cancelNativeRunMock,
  isProjectNativeActiveMock,
  stubRuntime,
} = vi.hoisted(() => {
  // pino 形状 no-op logger（child 递归自返）——exercised 路径上的 debug/info/warn/
  // error 全覆盖；warn 另持引用供场景 7 断言 ensureHost 的配置应用横幅。
  const loggerObj: Record<string, unknown> = {};
  for (const method of ['debug', 'info', 'warn', 'error', 'fatal', 'trace']) {
    loggerObj[method] = vi.fn();
  }
  loggerObj.child = vi.fn(() => loggerObj);
  return {
    handle: vi.fn(),
    loggerWarn: loggerObj.warn as ReturnType<typeof vi.fn>,
    loggerObj,
    resolveModelMock: vi.fn(),
    abortBridgeSessionMock: vi.fn(() => false),
    cancelNativeRunMock: vi.fn(async () => ({ cancelledConversations: [] as string[] })),
    isProjectNativeActiveMock: vi.fn(async () => false),
    stubRuntime: {
      __stub: 'leafD5fNormalProducer',
      getSession: vi.fn(),
      streamMessage: vi.fn(async (_input: Record<string, unknown>) => undefined),
      abortRun: vi.fn(async () => true),
    },
  };
});

// Dedicated sign-in registration has its own lifecycle/owner integration tests.
vi.mock('../../../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => path.join(root, 'userData') },
  ipcMain: { handle },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('../../../main/logger', () => ({ getLogger: () => loggerObj }));

// 桥会话 abort 联动换确定性 spy（真实现单测在 agyBridge.test.ts；此处只钉 §5f.1
// durable cancel 消费面），其余导出保持真身。
vi.mock('../../../main/ipc/agyBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../main/ipc/agyBridge')>();
  return { ...actual, abortBridgeSession: abortBridgeSessionMock };
});

// 三导出钉死：host 链恒经 createGatewayModels({gatewayDispatch}) 注入脚本响应，裸
// gateway 派发即响亮失败；resolveModel 确定性替身（零机器态依赖）。其余导出真身
//（agentIpc 消费 enrichSlotAssignment / resolveDefaultNativeModelRef 等）。
vi.mock('../../../main/ipc/modelGatewayIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../main/ipc/modelGatewayIpc')>();
  return {
    ...actual,
    resolveModel: resolveModelMock as unknown as typeof actual.resolveModel,
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'leafD5fA fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'leafD5fA fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
  };
});

vi.mock('../../../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));

// agent 包 partial mock：仅 createWorkflowRuntime 换 stub（getSession/streamMessage/
// abortRun 可控可断言），其余导出（seam 注入函数 + 探针）保持真身。
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return { ...actual, createWorkflowRuntime: vi.fn(() => stubRuntime) };
});

// §5f.1 关键 partial mock：nativeDialoguePorts 两消费点（isProjectNativeActive /
// cancelNativeRun）换可控 spy；resolveOrdinaryRunPlan / ensureDialogueHost /
// closeDialogueHostsForProject 等保持真身（spread actual）——场景 1 的附着断言
// 走的就是生产 resolveOrdinaryRunPlan 真函数 + 真文件 fresh 读。
vi.mock('../../../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    nativeDialoguePorts: {
      ...actual.nativeDialoguePorts,
      cancelNativeRun: cancelNativeRunMock,
      isProjectNativeActive: isProjectNativeActiveMock,
    },
  };
});

import { registerAgentIpc } from '../../../main/ipc/agentIpc';
import { ensureProject } from '../../../main/db/projectRepository';
import { closeDb } from '../../../main/db/index';
import type { PiNativeOneShotInput, TextGenerationResponse } from '@closure/shared-contracts';
import { allowPath } from '../../../main/ipc/pathGuard';
import { applyModelHardLimitsConfig } from '../../../main/runtime/piDurable/modelHardLimitsConfig';
import { createGatewayModels } from '../../../main/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '../../../main/runtime/piDurable/modelsGateway';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../../main/runtime/piDurable/dialogueHost';
import { createFileRunBudgetPlanStore } from '../../../main/runtime/piDurable/runPlanStore';
import {
  closeDialogueHostsForProject,
  ensureDialogueHost,
  resolveOrdinaryRunPlan,
} from '../../../main/runtime/piDurable/dialogueHostRegistry';

const KEY_ID = 'leafd5fa-fixture-key';
const MODEL_ID = 'leafd5fa-fixture-model';
const SOURCE = 'leafd5fa-material';
const USAGE_A = { promptTokens: 111, completionTokens: 33, totalTokens: 144 } as const;

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leaf5fa-'));
const openedHosts: ClosureDialogueHost[] = [];

// ══ 私有配置文件写入面（模拟 root/manual author 的磁盘配置；renderer 无写口）══

function writeProjectFile(projectPath: string, name: string, text: string): void {
  const orisonDir = path.join(projectPath, '.closure');
  mkdirSync(orisonDir, { recursive: true });
  writeFileSync(path.join(orisonDir, name), text, 'utf-8');
}

function writePlansRaw(projectPath: string, text: string): void {
  writeProjectFile(projectPath, 'run-budget-plans.json', text);
}

function writePlans(projectPath: string, plans: Record<string, { ceilingTokens: number }>): void {
  writePlansRaw(projectPath, JSON.stringify({ schema: 1, plans }));
}

function writeHardLimitsRaw(projectPath: string, text: string): void {
  writeProjectFile(projectPath, 'model-hard-limits.json', text);
}

function writeHardLimits(projectPath: string, contextWindow: number, provenance: string): void {
  writeHardLimitsRaw(
    projectPath,
    JSON.stringify({
      schemaVersion: 1,
      models: {
        [KEY_ID]: { contextWindow, maxOutputTokens: 9_999, provenance, version: 1 },
      },
    }),
  );
}

/** 开 host：生产同序装配——先 createGatewayModels，再 applyModelHardLimitsConfig
 * （文件真读），后 openClosureDialogueHost（生产 createFileRunBudgetPlanStore）。 */
async function openHostWithConfig(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
): Promise<ClosureDialogueHost> {
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  const applied = applyModelHardLimitsConfig(projectPath, gateway, () => undefined);
  expect(applied.registeredKeys).toEqual([KEY_ID]); // 装配前置：配置文件被消费
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway,
    runBudgetPlans: createFileRunBudgetPlanStore(projectPath, () => undefined),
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
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 并发负载下 EPERM：尽力清理（leafD5P2B 同款语义）。
  }
});

// ══ 独立 dispatch fixture：脚本响应器耗尽即响亮拒绝后续派发 ══

class LeafD5fADispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: Array<
    (call: GatewayDispatchCall) => Promise<TextGenerationResponse>
  > = [];

  reply(
    text: string,
    usage: { promptTokens: number; completionTokens: number; totalTokens: number },
  ): void {
    this.responders.push(async () => ({
      model: MODEL_ID,
      text,
      finishReason: 'stop' as const,
      usage: { ...usage },
    }));
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `leafD5fA fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

// ══ 载荷构造（host 层 one-shot）══

function oneShot(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> & { invocationKey?: string } = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: SOURCE,
    invocationKey: 'leafd5fa-default-key',
    attempt: 1,
    systemPrompt: 'Leaf 5f-A 独立验证系统前缀',
    userContent,
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    ...overrides,
  };
}

// ══ 只读 DB 观察面（第二连接 plain SELECT；不动 fence）══

function dbPathOf(projectPath: string): string {
  return path.join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
}

function queryAll<T>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbPath);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function oneshotConversationId(dbPath: string, invocationKey: string): string {
  const rows = queryAll<{ conversation_id: string }>(
    dbPath,
    `SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = 'oneshot' AND business_id = ?`,
    `oneshot:${SOURCE}:${invocationKey}`,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.conversation_id;
}

/** 最近 attempt 的 outcome_json.runBudget（§5d.3 嵌套 hold 形状）。 */
function lastHold(dbPath: string, conversationId: string): Record<string, unknown> {
  const rows = queryAll<{ outcome_json: string | null }>(
    dbPath,
    `SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1`,
    conversationId,
  );
  expect(rows).toHaveLength(1);
  const outcome = JSON.parse(rows[0]!.outcome_json!);
  return outcome.runBudget as Record<string, unknown>;
}

function bindingRunBudget(
  dbPath: string,
  conversationId: string,
  requestId: string,
): Record<string, unknown> {
  const rows = queryAll<{ binding_json: string }>(
    dbPath,
    `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?`,
    conversationId,
    requestId,
  );
  expect(rows).toHaveLength(1);
  return (JSON.parse(rows[0]!.binding_json) as Record<string, unknown>).runBudget as Record<
    string,
    unknown
  >;
}

// ══════════ agentIpc 真 handler 缝（electron mock 捕获注册表）══════════

type StreamIpcInput = { sessionId: string; content: string; attachments?: unknown[] };
type StreamHandler = (_event: unknown, input: StreamIpcInput) => Promise<{ status: string }>;
type AbortHandler = (_event: unknown, sessionId: string) => Promise<boolean>;

let streamMessageHandler: StreamHandler;
let abortRunHandler: AbortHandler;

beforeAll(() => {
  registerAgentIpc(() => null);
  const streamEntry = handle.mock.calls.find(
    ([channel]) => channel === 'agent:stream-message',
  ) as unknown as [string, StreamHandler] | undefined;
  if (streamEntry === undefined)
    throw new Error('leafD5fA fixture: agent:stream-message handler 未注册');
  streamMessageHandler = streamEntry[1];
  const abortEntry = handle.mock.calls.find(
    ([channel]) => channel === 'agent:abort-run',
  ) as unknown as [string, AbortHandler] | undefined;
  if (abortEntry === undefined) throw new Error('leafD5fA fixture: agent:abort-run handler 未注册');
  abortRunHandler = abortEntry[1];
});

describe('MR-3 D5 leaf 5f-A：agentIpc 真 handler 缝（§5f.1 附着 / durable cancel）', () => {
  const makeMainFrameEvent = () => {
    const mainFrame = {};
    return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
  };
  it('场景 1：stream-message 缺省计划附着——有文件 additive 附着 runPlan；缺文件零附着；renderer 伪造 planId 非权威', async () => {
    const projectPath = path.join(root, 'leafd5fa-ipc-attach');
    allowPath(projectPath);
    writePlansRaw(
      projectPath,
      JSON.stringify({
        schema: 1,
        defaultPlanId: 'plan-default',
        plans: { 'plan-default': { ceilingTokens: 640_000 } },
      }),
    );
    stubRuntime.getSession.mockReset();
    stubRuntime.getSession.mockReturnValue({ projectPath });
    stubRuntime.streamMessage.mockClear();
    const ipcEvent = makeMainFrameEvent();

    const first = await streamMessageHandler(ipcEvent, {
      sessionId: 'leafd5fa-s1',
      content: '叶5f-A 附着场景第一节',
    });
    expect(first).toEqual({ status: 'completed' });
    expect(stubRuntime.streamMessage).toHaveBeenCalledTimes(1);
    const firstInput = stubRuntime.streamMessage.mock.calls[0]![0];
    // trusted 单源选择：main-process resolveOrdinaryRunPlan 产物进 streamMessage 输入。
    expect(firstInput.runPlan).toEqual({ planId: 'plan-default' });
    expect(typeof firstInput.sendEvent).toBe('function');
    expect(firstInput.sessionId).toBe('leafd5fa-s1');

    // Fresh explicit author intake creates the finite main default when no
    // policy exists; it does not accept a renderer-provided budget.
    rmSync(path.join(projectPath, '.closure', 'run-budget-plans.json'));
    stubRuntime.streamMessage.mockClear();
    const second = await streamMessageHandler(ipcEvent, {
      sessionId: 'leafd5fa-s1',
      content: '叶5f-A 附着场景第二节',
    });
    expect(second).toEqual({ status: 'completed' });
    const secondInput = stubRuntime.streamMessage.mock.calls[0]![0];
    expect(secondInput.runPlan).toEqual({ planId: 'ordinary-default-v1' });
    expect(resolveOrdinaryRunPlan(projectPath)).toEqual({ planId: 'ordinary-default-v1' });

    // renderer 伪造 planId 不进 streamMessage：IPC 输入多带 runPlan 字段也无从附着
    //（handler 自建输入对象，caller 字段不透传——零 renderer planId 权威）。
    stubRuntime.streamMessage.mockClear();
    const third = await streamMessageHandler(ipcEvent, {
      sessionId: 'leafd5fa-s1',
      content: '叶5f-A 附着场景第三节',
      runPlan: { planId: 'renderer-forged' },
    } as StreamIpcInput);
    expect(third).toEqual({ status: 'completed' });
    const thirdInput = stubRuntime.streamMessage.mock.calls[0]![0];
    expect(thirdInput.runPlan).toEqual(secondInput.runPlan);
    writePlansRaw(projectPath, '{"schema":1,"defaultPlanId":"missing","plans":{}}');
    const beforeInvalid = stubRuntime.streamMessage.mock.calls.length;
    expect(
      await streamMessageHandler(ipcEvent, {
        sessionId: 'leafd5fa-s1',
        content: 'invalid configured policy',
      }),
    ).toMatchObject({ status: 'error', message: 'native-operation-plan-unresolvable' });
    expect(stubRuntime.streamMessage).toHaveBeenCalledTimes(beforeInvalid);
  }, 60_000);

  it('场景 2：abort-run 消费 durable cancel——激活项目恰一调参数精确；未激活直跳；探测 reject 不破 stop；非驻留会话零调用', async () => {
    const projectPath = path.join(root, 'leafd5fa-ipc-abort');
    const ipcEvent = makeMainFrameEvent();

    // a) native 激活：cancelNativeRun 恰一次，参数 {projectPath, sessionId, reason:'ui-stop'}。
    stubRuntime.getSession.mockReset();
    stubRuntime.getSession.mockReturnValue({ projectPath });
    stubRuntime.abortRun.mockClear();
    cancelNativeRunMock.mockReset();
    cancelNativeRunMock.mockResolvedValue({ cancelledConversations: ['conv-leafd5fa'] });
    isProjectNativeActiveMock.mockReset();
    isProjectNativeActiveMock.mockResolvedValue(true);
    const a = await abortRunHandler(ipcEvent, 'leafd5fa-s2');
    expect(a).toBe(true);
    expect(isProjectNativeActiveMock).toHaveBeenCalledWith(projectPath);
    expect(cancelNativeRunMock).toHaveBeenCalledTimes(1);
    expect(cancelNativeRunMock).toHaveBeenCalledWith({
      projectPath,
      sessionId: 'leafd5fa-s2',
      reason: 'ui-stop',
    });
    expect(stubRuntime.abortRun).toHaveBeenCalledWith('leafd5fa-s2');

    // b) 未激活：零 host 构造直跳，不调 cancel。
    isProjectNativeActiveMock.mockReset();
    isProjectNativeActiveMock.mockResolvedValue(false);
    cancelNativeRunMock.mockClear();
    const b = await abortRunHandler(ipcEvent, 'leafd5fa-s2');
    expect(b).toBe(true);
    expect(cancelNativeRunMock).not.toHaveBeenCalled();

    // c) 探测 reject：best-effort——handler 仍 resolve（live abort 语义不被 durable 面破坏）。
    isProjectNativeActiveMock.mockReset();
    isProjectNativeActiveMock.mockRejectedValue(new Error('leafd5fa 模拟 native 探测故障'));
    cancelNativeRunMock.mockClear();
    const c = await abortRunHandler(ipcEvent, 'leafd5fa-s2');
    expect(c).toBe(true);
    expect(cancelNativeRunMock).not.toHaveBeenCalled();

    // d) 非驻留会话（getSession→undefined）：两端口零调用，abortRun 照常。
    stubRuntime.getSession.mockReset();
    stubRuntime.getSession.mockReturnValue(undefined);
    isProjectNativeActiveMock.mockClear();
    cancelNativeRunMock.mockClear();
    const d = await abortRunHandler(ipcEvent, 'leafd5fa-s2-ghost');
    expect(d).toBe(true);
    expect(isProjectNativeActiveMock).not.toHaveBeenCalled();
    expect(cancelNativeRunMock).not.toHaveBeenCalled();
    expect(stubRuntime.abortRun).toHaveBeenCalledWith('leafd5fa-s2-ghost');
  }, 60_000);
});

// ══════════ applyModelHardLimitsConfig 登记面（真函数 + 真 gateway）══════════

describe('MR-3 D5 leaf 5f-A：applyModelHardLimitsConfig 登记面', () => {
  it('场景 3：缺文件零登记；混排条目 registered/invalid 精确且坏条目不中断其余；真 gateway observable（通配/细分/无通配键）', () => {
    const warnings: string[] = [];

    // 缺文件 = 未配置（零登记，estimates regime）。
    const missing = path.join(root, 'leafd5fa-hl-missing');
    const missingResult = applyModelHardLimitsConfig(missing, createGatewayModels(), (m) =>
      warnings.push(m),
    );
    expect(missingResult).toEqual({ present: false, registeredKeys: [], invalid: [] });

    // 混排：key 级 + models 细分（一好一坏）+ 四种 key 级坏条目。
    const mixed = path.join(root, 'leafd5fa-hl-mixed');
    writeHardLimitsRaw(
      mixed,
      JSON.stringify({
        schemaVersion: 1,
        models: {
          'key-good': {
            contextWindow: 100_000,
            maxOutputTokens: 8_000,
            provenance: 'provider-contract:leafd5fa',
            version: 1,
          },
          'key-sub': {
            models: {
              'm-a': {
                contextWindow: 50_000,
                maxOutputTokens: 5_000,
                provenance: 'provider-contract:leafd5fa',
                version: 1,
              },
              'm-bad': {
                contextWindow: 50_000,
                maxOutputTokens: 5_000,
                provenance: 'x',
                version: 2,
              },
            },
          },
          'key-empty-provenance': {
            contextWindow: 1,
            maxOutputTokens: 1,
            provenance: '',
            version: 1,
          },
          'key-version-2': { contextWindow: 1, maxOutputTokens: 1, provenance: 'x', version: 2 },
          'key-zero-context': { contextWindow: 0, maxOutputTokens: 1, provenance: 'x', version: 1 },
          'key-not-object': 42,
        },
      }),
    );
    const gatewayMixed = createGatewayModels();
    const mixedResult = applyModelHardLimitsConfig(mixed, gatewayMixed, (m) => warnings.push(m));
    expect(mixedResult.present).toBe(true);
    // 坏条目不中断其余：好条目（key 级 + 含有效细分的 key）均登记。
    expect([...mixedResult.registeredKeys].sort()).toEqual(['key-good', 'key-sub']);
    expect(mixedResult.invalid).toHaveLength(5);
    const invalidByKey = new Map(mixedResult.invalid.map((entry) => [entry.keyId, entry.reason]));
    expect(invalidByKey.get('key-sub')).toBe('model m-bad entry invalid');
    expect(invalidByKey.get('key-empty-provenance')).toBe(
      'entry missing/invalid hard limits fields',
    );
    expect(invalidByKey.get('key-version-2')).toBe('entry missing/invalid hard limits fields');
    expect(invalidByKey.get('key-zero-context')).toBe('entry missing/invalid hard limits fields');
    expect(invalidByKey.get('key-not-object')).toBe('entry is not an object');

    // 真 gateway observable（非仅返回值自证）：
    // key 级条目注册为 (keyId, '*') 通配——该键任意 modelId 取到同一限额；
    type ModelWithLimits = { closureHardLimits?: { contextWindow?: number } };
    gatewayMixed.ensureModel({ keyId: 'key-good', modelId: 'm-any' });
    const wildcardModel = gatewayMixed.models.getModel('key-good', 'm-any') as
      | ModelWithLimits
      | undefined;
    expect(wildcardModel?.closureHardLimits?.contextWindow).toBe(100_000);
    // models 细分精确 (keyId, modelId)——仅声明的 modelId 取到；
    gatewayMixed.ensureModel({ keyId: 'key-sub', modelId: 'm-a' });
    const exactModel = gatewayMixed.models.getModel('key-sub', 'm-a') as
      | ModelWithLimits
      | undefined;
    expect(exactModel?.closureHardLimits?.contextWindow).toBe(50_000);
    // 细分键无通配——未声明的 modelId 零限额（缺省 estimates regime）。
    gatewayMixed.ensureModel({ keyId: 'key-sub', modelId: 'm-other' });
    const uncoveredModel = gatewayMixed.models.getModel('key-sub', 'm-other') as
      | ModelWithLimits
      | undefined;
    expect(uncoveredModel?.closureHardLimits).toBeUndefined();

    // models 非对象：条目级 invalid，不冒充 key 级。
    const badOverride = path.join(root, 'leafd5fa-hl-bad-override');
    writeHardLimitsRaw(
      badOverride,
      JSON.stringify({ schemaVersion: 1, models: { 'key-mm': { models: 'nope' } } }),
    );
    expect(applyModelHardLimitsConfig(badOverride, createGatewayModels(), () => undefined)).toEqual(
      {
        present: true,
        registeredKeys: [],
        invalid: [{ keyId: 'key-mm', reason: 'models override is not an object' }],
      },
    );

    // schemaVersion ≠ 1：整文件拒（零登记零 per-entry invalid）。
    const wrongSchema = path.join(root, 'leafd5fa-hl-wrong-schema');
    writeHardLimitsRaw(
      wrongSchema,
      JSON.stringify({
        schemaVersion: 2,
        models: { 'key-x': { contextWindow: 1, maxOutputTokens: 1, provenance: 'x', version: 1 } },
      }),
    );
    expect(applyModelHardLimitsConfig(wrongSchema, createGatewayModels(), () => undefined)).toEqual(
      {
        present: true,
        registeredKeys: [],
        invalid: [],
      },
    );

    // corrupt JSON：present + 零登记 + warn（不吐内容）。
    const corrupt = path.join(root, 'leafd5fa-hl-corrupt');
    writeHardLimitsRaw(corrupt, 'not-json{{{leafd5fa');
    const corruptWarnings: string[] = [];
    const corruptResult = applyModelHardLimitsConfig(corrupt, createGatewayModels(), (m) =>
      corruptWarnings.push(m),
    );
    expect(corruptResult).toEqual({ present: true, registeredKeys: [], invalid: [] });
    expect(corruptWarnings.join('\n')).toContain('not parseable JSON');
    expect(corruptWarnings.join('\n')).toContain('model-hard-limits.json');
  }, 60_000);
});

// ══════════ 真 host 流：配置 → 预留链路 + per host-open 配置窗 ══════════

describe('MR-3 D5 leaf 5f-A：真 host 配置 → 预留链路（§5f.1 硬限额消费）', () => {
  it('场景 4：hard-limits 文件值 90_000/9_999 + plans ceiling 500_000 → reservedTokens=99_999（文件值即预留，非 catalog 缺省）', async () => {
    const projectPath = path.join(root, 'leafd5fa-reserve');
    writePlans(projectPath, { 'plan-ordinary': { ceilingTokens: 500_000 } });
    writeHardLimits(projectPath, 90_000, 'provider-contract:leafd5fa-p4');
    const dispatch = new LeafD5fADispatch();
    dispatch.reply('叶5f-A 配置预留单发答案', USAGE_A);
    const host = await openHostWithConfig(projectPath, dispatch.dispatch);

    const key = 'leafd5fa-doc-4:rev1';
    const result = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶5f-A 配置预留载荷', {
        invocationKey: key,
        runPlan: { planId: 'plan-ordinary' },
      }),
    );
    expect(dispatch.calls.length).toBe(1);
    expect(result.replayed).toBe(false);
    expect(result.content).toBe('叶5f-A 配置预留单发答案');

    const dbPath = dbPathOf(projectPath);
    const conversationId = oneshotConversationId(dbPath, key);
    const requestId = `oneshot:${SOURCE}:${key}#1`;
    const hold = lastHold(dbPath, conversationId);
    expect(hold.ceilingTokens).toBe(500_000); // plans 文件值
    expect(hold.reservedTokens).toBe(99_999); // 90_000 + 9_999——配置文件值（非 200_000/65_536 catalog 缺省）
    expect(hold.bound).toMatchObject({
      source: 'validated-hard-model-limits',
      provenance: 'provider-contract:leafd5fa-p4',
      contextWindow: 90_000,
      maxOutputTokens: 9_999,
      requestAmount: 99_999,
    });
    expect(bindingRunBudget(dbPath, conversationId, requestId)).toMatchObject({
      budgetRef: `run-budget:${conversationId}:${requestId}`,
      ceilingTokens: 500_000,
      source: 'ordinary-run-plan',
      sourceRef: 'plan-ordinary',
    });
  }, 120_000);

  it('场景 5：per host-open 配置窗——host 开着改文件取旧值；close 重开取新值（无进程内缓存漂移面）', async () => {
    const projectPath = path.join(root, 'leafd5fa-window');
    writePlans(projectPath, { 'plan-ordinary': { ceilingTokens: 500_000 } });
    writeHardLimits(projectPath, 90_000, 'provider-contract:leafd5fa-p5');
    const dispatch = new LeafD5fADispatch();
    dispatch.reply('叶5f-A 配置窗首投答案', USAGE_A);
    dispatch.reply('叶5f-A 配置窗窗中答案', USAGE_A);
    dispatch.reply('叶5f-A 配置窗重开答案', USAGE_A);

    const host1 = await openHostWithConfig(projectPath, dispatch.dispatch);
    const dbPath = dbPathOf(projectPath);

    const k1 = 'leafd5fa-doc-5a:rev1';
    await host1.ports.runNativeOneShot(
      oneShot(projectPath, '叶5f-A 配置窗首投载荷', {
        invocationKey: k1,
        runPlan: { planId: 'plan-ordinary' },
      }),
    );
    expect(lastHold(dbPath, oneshotConversationId(dbPath, k1)).reservedTokens).toBe(99_999);

    // host1 仍开着时改配置（90_000→80_000）：同 host 窗内仍取旧值（下次 host 打开生效）。
    writeHardLimits(projectPath, 80_000, 'provider-contract:leafd5fa-p5');
    const k2 = 'leafd5fa-doc-5b:rev1';
    await host1.ports.runNativeOneShot(
      oneShot(projectPath, '叶5f-A 配置窗窗中载荷', {
        invocationKey: k2,
        runPlan: { planId: 'plan-ordinary' },
      }),
    );
    expect(lastHold(dbPath, oneshotConversationId(dbPath, k2)).reservedTokens).toBe(99_999);

    // close + 重开（新 gateway + 重新 apply——生产 ensureHost 同款装配序）→ 新值。
    await host1.close();
    const host2 = await openHostWithConfig(projectPath, dispatch.dispatch);
    const k3 = 'leafd5fa-doc-5c:rev1';
    const third = await host2.ports.runNativeOneShot(
      oneShot(projectPath, '叶5f-A 配置窗重开载荷', {
        invocationKey: k3,
        runPlan: { planId: 'plan-ordinary' },
      }),
    );
    expect(third.replayed).toBe(false);
    expect(dispatch.calls.length).toBe(3);
    expect(lastHold(dbPath, oneshotConversationId(dbPath, k3)).reservedTokens).toBe(89_999); // 80_000 + 9_999
  }, 120_000);
});

// ══════════ resolveOrdinaryRunPlan 生产选择面（真 registry 函数）══════════

describe('MR-3 D5 leaf 5f-A：resolveOrdinaryRunPlan 生产选择面', () => {
  it('场景 6：合法 → {planId}；缺文件/schema≠1/非 string/corrupt → undefined；漂移（同缓存 store 重写去 defaultPlanId → undefined）', () => {
    const projectPath = path.join(root, 'leafd5fa-ordinary-plan');
    // 缺文件 = 未配置（普通 turn 不声明，standalone 语义）。
    expect(resolveOrdinaryRunPlan(projectPath)).toBeUndefined();

    // 合法：schema 1 + 顶层非空 string defaultPlanId。
    writePlansRaw(
      projectPath,
      JSON.stringify({
        schema: 1,
        defaultPlanId: 'plan-default',
        plans: { 'plan-default': { ceilingTokens: 640_000 } },
      }),
    );
    expect(resolveOrdinaryRunPlan(projectPath)).toEqual({ planId: 'plan-default' });

    // 漂移：同项目（registry planStores 缓存同一 store 实例）重写去掉 defaultPlanId
    // → 再取 undefined——fresh 读盘，无进程内缓存漂移面。
    writePlansRaw(
      projectPath,
      JSON.stringify({ schema: 1, plans: { 'plan-default': { ceilingTokens: 640_000 } } }),
    );
    expect(resolveOrdinaryRunPlan(projectPath)).toBeUndefined();

    writePlansRaw(projectPath, JSON.stringify({ schema: 2, defaultPlanId: 'plan-default' }));
    expect(resolveOrdinaryRunPlan(projectPath)).toBeUndefined();

    writePlansRaw(projectPath, JSON.stringify({ schema: 1, defaultPlanId: 123 }));
    expect(resolveOrdinaryRunPlan(projectPath)).toBeUndefined();

    writePlansRaw(projectPath, 'not-json{{{leafd5fa');
    expect(resolveOrdinaryRunPlan(projectPath)).toBeUndefined();

    // 恢复合法后同 store 再取恢复（收尾自证 fresh 读双向有效）。
    writePlansRaw(
      projectPath,
      JSON.stringify({
        schema: 1,
        defaultPlanId: 'plan-default',
        plans: { 'plan-default': { ceilingTokens: 640_000 } },
      }),
    );
    expect(resolveOrdinaryRunPlan(projectPath)).toEqual({ planId: 'plan-default' });
  }, 60_000);
});

// ══════════ （加分）ensureHost 装配面——qualified：真派发未达 ══════════

describe('MR-3 D5 leaf 5f-A：ensureHost 装配面（qualified）', () => {
  it('场景 7（加分）：真 pathGuard 授权 + 真 ensureHost 应用硬限额配置（warn 面 registered 1 key）——真派发未达，如实限定', async () => {
    const projectPath = path.join(root, 'leafd5fa-ensure-host');
    writeHardLimits(projectPath, 70_000, 'provider-contract:leafd5fa-p7');
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      "meta:\n  id: leafd5fa-work-7\n  name: leafd5fa-ensure-host\n  type: novel\n  version: 1\n  created_at: '2026-01-01T00:00:00.000Z'\n  updated_at: '2026-01-01T00:00:00.000Z'\nstoryboard:\n  shots: []\n",
      'utf-8',
    );
    ensureProject({
      name: 'leafd5fa-ensure-host',
      type: 'novel',
      localFingerprint: path.resolve(projectPath),
      path: path.resolve(projectPath),
    });
    allowPath(projectPath); // 真守卫授权面（renderer 不能自我授权——root 资格门模拟）
    loggerWarn.mockClear();
    try {
      const host = await ensureDialogueHost(projectPath);
      expect(host).toBeTruthy();
      // 装配点消费证据：applyModelHardLimitsConfig 的完成横幅经 ensureHost 的 warn
      // 回调发出（registered 1 key + 配置路径；不吐条目内容）。
      const appliedLine = loggerWarn.mock.calls
        .map((call) => String(call[call.length - 1]))
        .find((text) => text.includes('model hard-limits config'));
      expect(appliedLine).toBeDefined();
      expect(appliedLine).toContain('registered 1 key(s)');
      expect(appliedLine).toContain(path.join(projectPath, '.closure', 'model-hard-limits.json'));
    } finally {
      await closeDialogueHostsForProject(projectPath);
      closeDb();
    }
  }, 120_000);
});
