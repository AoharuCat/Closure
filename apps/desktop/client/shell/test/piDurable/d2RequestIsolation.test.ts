import { finiteHttpModelResolver } from './finiteModelResolver';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；本文件
// 恒经 createGatewayModels({ gatewayDispatch }) 注入脚本响应，真 gateway 派发在
// D2 fixture 中不可达——mock 掉整模块（先例：d2DialogueLanes.test.ts 同形 mock）。
// 注：注入缝下 stub 即网关——payload.fallbacks + onFallback 是 GatewayDispatchFn
// 的合同面（mirror handleGenerateTextStream 的链回退环；modelGatewayIpc.ts:826-846
// 的 eligible-failure 推进语义由 stub 忠实模拟）。
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'd2-iso fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'd2-iso fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
  })),
);
import type {
  GenerateFallbackEntry,
  GenerateTextPayload,
  ModelFallbackSwitchEvent,
  PiNativeChildInput,
  PiNativeChildResult,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type {
  GatewayDispatchCall,
  GatewayDispatchFn,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';

// ── MR-3 D2 fixture leaf：request isolation（I02 admission-before-mutation +
//    per-turn executor/model/fallback/abort 隔离）──
//
// 经 openClosureDialogueHost({ resolveExternalModel: finiteHttpModelResolver([MAIN_MODEL_ID, 'd2-iso-fb-a1', 'd2-iso-fb-b1', 'd2-iso-fb-b2', 'd2-iso-ff-x1', 'd2-iso-ff-y1', 'd2-iso-ff-y2'].map(modelId => ({ keyId: KEY_ID, modelId }))), gateway: createGatewayModels({ gatewayDispatch, log }) })
// 的进程内注入缝驱动生产 dialogueHost.executeTurn 接纳序（零网络/零凭据，每用例独立
// projectPath）。守卫与断言映射：
// 1. busy：同 conversation 在途时第二 turn → typed 'conversation-busy' 于任何共享态
//    变更之前（零新 dispatch；在途轮照常完成；无 stale latch——后续合法轮成功）。
//    守卫：dialogueHost.ts:977-979（token :990，令牌化清理 :1114-1122）。
// 2. canonical identity：`${conversationId}\u0000${requestId` → 全赋格 hash 进程
//    生命周期保留；首轮完成后同 requestId 异赋格（fallbacks / permissionMode /
//    role）→ typed turn-assignment-conflict，零新 dispatch。同 payload 幂等复用已由
//    d2DialogueLanes:314 覆盖，此处不重复。守卫：dialogueHost.ts:980-988（hash
//    :911-944，保留 :991-994）。
// 3. per-conversation 隔离：同 project 两个 sessionId（runNativeTurn）+ 一个
//    childSessionId（runNativeChild），gates 下同时在途：独立完成、各自 transcript
//    无串扰；abort 一个 turn 的 AbortSignal → 该轮 typed aborted，其余照常完成
//    （abort 作用域 dialogueHost.ts:1065-1077 只 abort 自己的 conversation）。
// 4. assignment/fallback 冻结：同 keyId 不同 fallbacks 链的两个 conversation 并发
//    → 每次派发携带自己 provider 的冻结链（payload.fallbacks），::fb<hash>
//    assignment provider 各自注册（gateway log 直接观察），互不交换；无链
//    conversation 的派发不受污染（payload.fallbacks undefined）；同 requestId 跨
//    conversation 不冲突（identity key 含 conversationId）。守卫：
//    dialogueHost.ts:996-1012 + modelsGateway.ts:89-98 / :684-689 / :739-741。
// 5. forced fallback：stub 模拟网关链回退环（primary 以 retryable provider error
//    失败 → onFallback → 沿本次派发 payload.fallbacks[0] 重试）——回退目标恒取自
//    本 conversation 的冻结链（非对方链、非共享 lane 缺省），model_fallback 事件按
//    会话精确投影（dialogueHost.ts:722-741；diagnostics 终帧锚定
//    modelsGateway.ts:313-324/:719）。
// 6. 三路同时提交 burst（勿 weaken/勿 skip）：合同的最强读法——两个 dialogue
//    turn + 一个 child 同一微任务内同时提交、全部独立完成。leaf 曾确定性复现
//    生产不满足：最早 turn 的模型准入 transactionSync（gatewayServices 经
//    models.ts beginModelAttempt）与兄弟会话在途 facade 事务撞车，
//    sqliteAdapter 抛 'better-sqlite-adapter would-block: transaction queue
//    is busy' → 该轮 pi.generation task faulted、submission unanswered、
//    runNativeTurn 返回 error 'unanswered: faulted…'。【已修 2026-10-04，集成
//    owner】adapter 增 typed SqliteQueueBusyError + transactionSyncQueued（FIFO
//    排队版短事务，fence/hook/commit 阶段完整），模型 attempt 生命周期
//    （准入/派发标记/结算）busy 时排队重试、空闲时仍同步（D1 语义不变），
//    intent-before-IO 保持（排队准入仍在 provider I/O 前提交）。断言按原合同
//    （三方独立完成）现全绿，详见 leaf 报告 + delivery.md Phase-2 修复 C。
//
// 观察面事实（fixture 诚实记录，非 src 缺陷）：modelsGateway.ts:390 的
// payload.ref.keyId = realKeyIdOf(providerId)（:76-82 剥 ::bg 与 ::fb<hash>）——
// wire ref 恒为真实 keyId；::fb assignment provider id 的直接观察面是 gateway
// 注册日志（modelsGateway.ts:673 `pi gateway provider <id>: registered model …`，
// 经 createGatewayModels({log}) 捕获），链冻结的观察面是 payload.fallbacks。
//
// 并发提交节律说明：修复前同时提交的 burst 规模 ≥3 会确定性触发 would-block
// fault（规模 2 稳定）；守卫断言（测试 3/4）采用 2-burst + 第三会话在双 gate
// 进入后再提交（三方仍在途并发——隔离语义不受影响）；burst 行为本身由测试 6
// 独立断言（修复后三方全绿）。

// ── 内联夹具（本文件私有；不改 piDurableFixture.ts / 其他 leaf 文件）──

const KEY_ID = 'd2-iso-key';
const MAIN_MODEL_ID = 'd2-iso-main';

/** assignment provider 指纹（镜像 modelsGateway.resolveAssignmentProviderId 公式）。 */
const assignmentProviderId = (keyId: string, fallbacks: readonly GenerateFallbackEntry[]): string =>
  `${keyId}::fb${createHash('sha256').update(JSON.stringify(fallbacks)).digest('hex').slice(0, 8)}`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface DeferredVoid {
  readonly promise: Promise<void>;
  readonly resolve: (value: void) => void;
}

function deferred(): DeferredVoid {
  let resolve!: (value: void) => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function raceAbort(pending: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void =>
      reject(new Error('d2-iso fixture: dispatch aborted by runtime signal'));
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    if (signal?.aborted === true) {
      reject(new Error('d2-iso fixture: dispatch aborted by runtime signal'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    pending.then(
      () => {
        cleanup();
        resolve();
      },
      (error: unknown) => {
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** 慢派发闸：dispatch 抵达即放开 entered；release（或 runtime signal abort）放行/打断。 */
interface SlowGate {
  readonly entered: Promise<void>;
  release(): void;
}

/** 一次 gateway 派发的捕获面（断言用）。 */
interface IsoObservation {
  /** 末条 user 消息文本中的命令标记（`[iso-…]`；识别 conversation）。 */
  readonly marker: string | undefined;
  readonly lastUser: string;
  /** 全部 wire 消息内容拼接（跨会话泄漏检测）。 */
  readonly transcript: string;
  /** payload.ref.keyId（realKeyIdOf 已剥 ::bg/::fb——wire 恒真实 keyId）。 */
  readonly keyId: string;
  readonly modelId: string;
  /** request.lane（dialogue | background）。 */
  readonly lane: string | undefined;
  /** 本派发携带的冻结 fallback 链快照（无链 = undefined，共享 lane 缺省不污染）。 */
  readonly fallbacks: readonly GenerateFallbackEntry[] | undefined;
  readonly payload: GenerateTextPayload;
}

type IsoResponder = (
  obs: IsoObservation,
  call: GatewayDispatchCall,
) => TextGenerationResponse | Promise<TextGenerationResponse>;

const MARKER_RE = /\[(iso-[a-z0-9-]+)\]/;

/** 按标记路由 + 全量派发捕获的脚本化 gatewayDispatch（25ms 最小真实延迟，家族约定）。 */
function makeIsoScript(): {
  readonly dispatch: GatewayDispatchFn;
  readonly calls: IsoObservation[];
  readonly gatewayLog: string[];
  route(marker: string, responder: IsoResponder): void;
  gateFor(marker: string): SlowGate;
} {
  const calls: IsoObservation[] = [];
  const routes = new Map<string, IsoResponder>();
  const gates = new Map<string, { entered: DeferredVoid; done: DeferredVoid }>();
  const gatewayLog: string[] = [];
  const dispatch: GatewayDispatchFn = async (call) => {
    await sleep(25);
    const messages = call.payload.request.messages;
    let lastUser = '';
    for (const message of messages) {
      if (message.role === 'user' && typeof message.content === 'string')
        lastUser = message.content;
    }
    const marker = MARKER_RE.exec(lastUser)?.[1];
    const obs: IsoObservation = {
      marker,
      lastUser,
      transcript: messages
        .map((message) =>
          typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
        )
        .join('\n'),
      keyId: call.payload.ref.keyId,
      modelId: call.payload.ref.modelId,
      lane: call.payload.request.lane,
      fallbacks: call.payload.fallbacks,
      payload: call.payload,
    };
    calls.push(obs);
    const gate = marker !== undefined ? gates.get(marker) : undefined;
    if (gate !== undefined) {
      gate.entered.resolve();
      await raceAbort(gate.done.promise, call.signal);
    }
    const responder = marker !== undefined ? routes.get(marker) : undefined;
    if (responder === undefined) {
      throw new Error(`d2-iso fixture: unscripted dispatch (marker=${JSON.stringify(marker)})`);
    }
    return await responder(obs, call);
  };
  return {
    dispatch,
    calls,
    gatewayLog,
    route(marker: string, responder: IsoResponder): void {
      routes.set(marker, responder);
    },
    gateFor(marker: string): SlowGate {
      const gate = { entered: deferred(), done: deferred() };
      gates.set(marker, gate);
      return { entered: gate.entered.promise, release: () => gate.done.resolve() };
    },
  };
}

const textResponse = (text: string, model: string = MAIN_MODEL_ID): TextGenerationResponse => ({
  model,
  text,
  finishReason: 'stop',
});

const refuseTools = async (): Promise<never> => {
  throw new Error('d2-iso fixture: no tools declared — tool execution must not be reached');
};

interface TurnOptions {
  readonly fallbacks?: readonly GenerateFallbackEntry[];
  readonly abort?: AbortSignal;
  readonly permissionMode?: string;
  readonly role?: string;
}

function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  events: PiNativeTurnEvent[],
  options: TurnOptions = {},
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent,
    requestId,
    tools: [],
    modelRef: { keyId: KEY_ID, modelId: MAIN_MODEL_ID },
    permissionMode: options.permissionMode ?? 'default',
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.fallbacks !== undefined ? { fallbacks: options.fallbacks } : {}),
    abort: options.abort ?? new AbortController().signal,
    onEvent: (event) => {
      events.push(event);
    },
  };
}

function childInput(
  projectPath: string,
  overrides: {
    childSessionId: string;
    taskPrompt: string;
    requestId: string;
    abort?: AbortSignal;
  } & Partial<Omit<PiNativeChildInput, 'childSessionId' | 'taskPrompt' | 'requestId'>>,
): PiNativeChildInput {
  return {
    // 幽灵父 id（无 native 映射）：dialogueHost.ts:1398-1400 不伪造阻断，避免父会话
    // 权威态与本 leaf 的 abort 语义耦合。
    parentSessionId: 'd2-iso-phantom-parent',
    projectPath,
    role: 'researcher',
    systemPrompt: 'd2-iso child system',
    tools: [],
    modelRef: { keyId: KEY_ID, modelId: MAIN_MODEL_ID },
    permissionMode: 'edit',
    abort: new AbortController().signal,
    ...overrides,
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

const root = mkdtempSync(join(tmpdir(), 'mr3-d2-iso-'));

// hermetic 模型配置（10-17 依赖现代化）：readModelConfigFromDisk 默认读真实
// ~/.orison/model——开发机存 safeStorage v10 密钥时 Electron-as-Node 车道无
// safeStorage，decrypt 抛 SecretDecryptionError。重定向到空 temp 模型目录
// （sidecar 全走 getModelDir()，空目录 = 夹具预期「零凭据」态）。
const modelConfigDir = mkdtempSync(join(tmpdir(), 'mr3-d2-iso-modelcfg-'));
_setModelConfigDirForTest(modelConfigDir);
const openedHosts: ClosureDialogueHost[] = [];

async function openHost(
  projectPath: string,
  script: ReturnType<typeof makeIsoScript>,
): Promise<ClosureDialogueHost> {
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver(
      [
        MAIN_MODEL_ID,
        'd2-iso-fb-a1',
        'd2-iso-fb-b1',
        'd2-iso-fb-b2',
        'd2-iso-ff-x1',
        'd2-iso-ff-y1',
        'd2-iso-ff-y2',
      ].map((modelId) => ({ keyId: KEY_ID, modelId })),
    ),
    projectPath,
    gateway: createGatewayModels({
      gatewayDispatch: script.dispatch,
      log: (message) => script.gatewayLog.push(message),
    }),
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
    // Windows 并行负载下 EPERM：尽力清理（家族同款语义）。
  }
});

// ── 测试 ──

describe('MR-3 D2 request isolation (admission-before-mutation + per-turn assignment/abort)', () => {
  it('busy: second turn on an in-flight conversation is typed conversation-busy before any mutation; in-flight turn completes; no stale latch', async () => {
    const projectPath = join(root, 'busy');
    const script = makeIsoScript();
    const host = await openHost(projectPath, script);
    const gate = script.gateFor('iso-busy-1');
    script.route('iso-busy-1', () => textResponse('busy answer one'));

    // 在途轮：dispatch 抵达闸（conversation 确为 busy——activeTurns 已持有令牌）。
    const slow = host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-busy', 'busy-1', 'busy one [iso-busy-1]', []),
      refuseTools,
    );
    await gate.entered;

    // 同 conversation 第二 turn：typed busy，接纳即拒（dialogueHost.ts:977-979，
    // 先于 authority/configure/submit 等一切共享态变更）。
    const rejected = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-busy', 'busy-2', 'busy two [iso-busy-2]', []),
      refuseTools,
    );
    expect(rejected.status).toBe('error');
    if (rejected.status === 'error') {
      expect(rejected.error).toBe('conversation-busy');
    }
    // 零新 dispatch：拒绝没有触达模型面。
    expect(script.calls.length).toBe(1);

    // 在途轮不受拒绝影响：放行后照常完成。
    gate.release();
    const first = await slow;
    expect(first.status).toBe('completed');
    if (first.status === 'completed') {
      expect(first.answerEntryId).toMatch(/^\d+$/);
    }
    expect(script.calls.length).toBe(1);

    // 无 stale latch：busy 令牌已随轮次清理（dialogueHost.ts:1114-1122），该
    // conversation 的后续合法轮正常接纳并完成。
    script.route('iso-busy-3', () => textResponse('busy answer three'));
    const third = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-busy', 'busy-3', 'busy three [iso-busy-3]', []),
      refuseTools,
    );
    expect(third.status).toBe('completed');
    expect(script.calls.length).toBe(2);
  });

  it('canonical identity: after completion, same requestId with a changed assignment is a typed turn-assignment-conflict with zero new dispatch', async () => {
    const projectPath = join(root, 'identity');
    const script = makeIsoScript();
    const host = await openHost(projectPath, script);
    const chainA: readonly GenerateFallbackEntry[] = [
      { ref: { keyId: KEY_ID, modelId: 'd2-iso-fb-a1' } },
    ];
    const chainB: readonly GenerateFallbackEntry[] = [
      { ref: { keyId: KEY_ID, modelId: 'd2-iso-fb-b1' }, thinking: { level: 'low' } },
      { ref: { keyId: KEY_ID, modelId: 'd2-iso-fb-b2' } },
    ];
    script.route('iso-id-1', () => textResponse('identity answer'));

    // 首轮（role 'writer' + permissionMode 'default' + fallbacks chainA）完成；
    // 身份条目进程生命周期保留（dialogueHost.ts:991-994）。
    const first = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-ident', 'ident-key', 'same question [iso-id-1]', [], {
        role: 'writer',
        fallbacks: chainA,
      }),
      refuseTools,
    );
    expect(first.status).toBe('completed');
    expect(script.calls.length).toBe(1);

    const expectConflict = async (options: TurnOptions): Promise<void> => {
      const replay = await host.ports.runNativeTurn(
        turnInput(projectPath, 'sess-ident', 'ident-key', 'same question [iso-id-1]', [], options),
        refuseTools,
      );
      expect(replay.status).toBe('error');
      if (replay.status === 'error') {
        expect(replay.error).toBe(
          'turn-assignment-conflict: original frozen assignment missing, damaged or different',
        );
      }
    };

    // 变体 a：fallbacks 链变更。
    await expectConflict({ role: 'writer', fallbacks: chainB });
    expect(script.calls.length).toBe(1);
    // 变体 b：permissionMode 变更。
    await expectConflict({ role: 'writer', fallbacks: chainA, permissionMode: 'edit' });
    expect(script.calls.length).toBe(1);
    // 变体 c：role 变更。
    await expectConflict({ role: 'editor', fallbacks: chainA });
    // 三次异赋格重放全部零新 dispatch（接纳即拒，native submit 未触达）。
    expect(script.calls.length).toBe(1);
  });

  it('per-conversation isolation: two sessions + one child concurrently in flight; aborting one turn aborts only that conversation', async () => {
    const projectPath = join(root, 'concurrent');
    const script = makeIsoScript();
    const host = await openHost(projectPath, script);
    const gateA = script.gateFor('iso-c-a');
    const gateB = script.gateFor('iso-c-b');
    const gateC = script.gateFor('iso-c-c');
    script.route('iso-c-a', () => textResponse('aborted lane answer'));
    script.route('iso-c-b', () => textResponse('answer-b'));
    script.route('iso-c-c', () => textResponse('answer-child-c'));

    // A/B 同 burst 提交（规模 2，稳定域）；child C 在双 gate 进入后加入——三方
    // 仍在途并发（隔离语义不变；同 burst 提交行为由「三路同时提交」用例独立断言）。
    const controllerA = new AbortController();
    const runA = host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-conc-a', 'conc-a-1', 'question A [iso-c-a]', [], {
        abort: controllerA.signal,
      }),
      refuseTools,
    );
    const eventsB: PiNativeTurnEvent[] = [];
    const runB = host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-conc-b', 'conc-b-1', 'question B [iso-c-b]', eventsB),
      refuseTools,
    );
    await Promise.all([gateA.entered, gateB.entered]);

    const childEvents: PiNativeTurnEvent[] = [];
    const runC = host.ports.runNativeChild(
      childInput(projectPath, {
        childSessionId: 'child-conc-c',
        taskPrompt: 'child task [iso-c-c]',
        requestId: 'conc-c-1',
        onEvent: (event) => childEvents.push(event),
      }),
      refuseTools,
    );
    await gateC.entered;

    // abort 作用域：A 的 AbortSignal → 仅 A 的 conversation 被 abort
    // （dialogueHost.ts:1065-1077，conversation.abort 只作用于本会话）。
    controllerA.abort();
    const aResult = await runA;
    expect(aResult).toEqual({ status: 'aborted' });

    // B / C 不受波及：放行后各自独立完成、各自拿到自己的答案。
    gateB.release();
    gateC.release();
    const bResult = await runB;
    expect(bResult.status).toBe('completed');
    const cResult: PiNativeChildResult = await runC;
    expect(cResult.status).toBe('completed');
    if (cResult.status === 'completed') {
      expect(cResult.content).toBe('answer-child-c');
      expect(cResult.nativeConversationId).toMatch(/^\d+$/);
    }

    // 每条恰好一次派发；wire transcript 无跨会话串扰（同 project、同 host）。
    expect(script.calls.length).toBe(3);
    const obsByMarker = new Map(script.calls.map((obs) => [obs.marker, obs]));
    const obsA = obsByMarker.get('iso-c-a');
    const obsB = obsByMarker.get('iso-c-b');
    const obsC = obsByMarker.get('iso-c-c');
    expect(obsA).toBeDefined();
    expect(obsB).toBeDefined();
    expect(obsC).toBeDefined();
    for (const obs of [obsA, obsB, obsC]) {
      expect(obs?.keyId).toBe(KEY_ID);
      expect(obs?.modelId).toBe(MAIN_MODEL_ID);
    }
    expect(obsA?.lane).toBe('dialogue');
    expect(obsB?.lane).toBe('dialogue');
    // child 车道走 ::bg 后台孪生（wire 侧 ref 已剥、lane=background——家族先例
    // d2ChildLanes:296-302）。
    expect(obsC?.lane).toBe('background');
    // 隔离：B/C 的 transcript 只含自己的 prompt/system，不见其他会话内容。
    expect(obsB?.transcript).toContain('question B');
    expect(obsB?.transcript).not.toContain('question A');
    expect(obsB?.transcript).not.toContain('child task');
    expect(obsC?.transcript).toContain('child task');
    expect(obsC?.transcript).not.toContain('question A');
    expect(obsC?.transcript).not.toContain('question B');
    expect(obsC?.transcript).toContain('d2-iso child system');
    // 完成轮各自拿到 assistant 定稿事件（独立事件流）。
    expect(ofKind(eventsB, 'assistant').length).toBe(1);
    expect(ofKind(childEvents, 'assistant').length).toBe(1);
  });

  it('assignment freeze: same keyId with different fallback chains dispatches each conversation its own frozen ::fb provider chain; no exchange, lane default unpolluted, shared requestId namespaced per conversation', async () => {
    const projectPath = join(root, 'assignment');
    const script = makeIsoScript();
    const host = await openHost(projectPath, script);
    const chainA: readonly GenerateFallbackEntry[] = [
      { ref: { keyId: KEY_ID, modelId: 'd2-iso-fb-a1' } },
    ];
    const chainB: readonly GenerateFallbackEntry[] = [
      { ref: { keyId: KEY_ID, modelId: 'd2-iso-fb-b1' }, thinking: { level: 'low' } },
      { ref: { keyId: KEY_ID, modelId: 'd2-iso-fb-b2' } },
    ];
    const providerA = assignmentProviderId(KEY_ID, chainA);
    const providerB = assignmentProviderId(KEY_ID, chainB);
    // 前置 sanity：两条链的 assignment 指纹确不相同。
    expect(providerA).not.toBe(providerB);
    expect(providerA).toMatch(/^d2-iso-key::fb[0-9a-f]{8}$/);
    expect(providerB).toMatch(/^d2-iso-key::fb[0-9a-f]{8}$/);

    const gateA = script.gateFor('iso-fb-a');
    const gateB = script.gateFor('iso-fb-b');
    const gatePlain = script.gateFor('iso-fb-plain');
    script.route('iso-fb-a', () => textResponse('fb answer a'));
    script.route('iso-fb-b', () => textResponse('fb answer b'));
    script.route('iso-fb-plain', () => textResponse('plain answer'));

    // A/B 同 burst 提交（规模 2，稳定域）；无链第三会话在双 gate 进入后加入
    // （三方同时在途；lane 缺省污染检测不受加入时序影响）。
    // A 与 B 用同一个 requestId、不同 assignment（不同链）——canonical identity 键
    // 含 conversationId（dialogueHost.ts:980），跨 conversation 不得误判 conflict。
    const SHARED_REQUEST_ID = 'iso-shared-req';
    const runA = host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-fb-a', SHARED_REQUEST_ID, 'for A [iso-fb-a]', [], {
        fallbacks: chainA,
      }),
      refuseTools,
    );
    const runB = host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-fb-b', SHARED_REQUEST_ID, 'for B [iso-fb-b]', [], {
        fallbacks: chainB,
      }),
      refuseTools,
    );
    await Promise.all([gateA.entered, gateB.entered]);

    // 同 keyId 无链第三会话：共享 lane 缺省路径（不得被 A/B 的链污染）。
    const runPlain = host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-fb-plain', 'iso-plain-req', 'plain [iso-fb-plain]', []),
      refuseTools,
    );
    await gatePlain.entered;

    gateA.release();
    gateB.release();
    gatePlain.release();

    const [resultA, resultB, resultPlain] = await Promise.all([runA, runB, runPlain]);
    expect(resultA.status).toBe('completed');
    expect(resultB.status).toBe('completed');
    expect(resultPlain.status).toBe('completed');

    // 每次派发携带自己 provider 的冻结链（modelsGateway.ts:684-689 派发时刻快照）。
    expect(script.calls.length).toBe(3);
    const obsByMarker = new Map(script.calls.map((obs) => [obs.marker, obs]));
    const obsA = obsByMarker.get('iso-fb-a');
    const obsB = obsByMarker.get('iso-fb-b');
    const obsPlain = obsByMarker.get('iso-fb-plain');
    expect(obsA).toBeDefined();
    expect(obsB).toBeDefined();
    expect(obsPlain).toBeDefined();
    // A 的派发只携带 A 的链；B 只携带 B 的链——并发在途互不交换。
    expect(obsA?.fallbacks).toEqual([...chainA]);
    expect(obsB?.fallbacks).toEqual([...chainB]);
    const chainBModelIds = chainB.map((entry) => entry.ref.modelId);
    for (const entry of obsA?.fallbacks ?? []) {
      expect(chainBModelIds).not.toContain(entry.ref.modelId);
    }
    for (const entry of obsB?.fallbacks ?? []) {
      expect(entry.ref.modelId).not.toBe('d2-iso-fb-a1');
    }
    // 无链会话：payload.fallbacks undefined（共享 lane 缺省未被污染）。
    expect(obsPlain?.fallbacks).toBeUndefined();
    // wire ref 恒真实 keyId（modelsGateway.ts:390 realKeyIdOf 剥 ::fb——观察面事实）。
    for (const obs of [obsA, obsB, obsPlain]) {
      expect(obs?.keyId).toBe(KEY_ID);
      expect(obs?.keyId.includes('::fb')).toBe(false);
      expect(obs?.lane).toBe('dialogue');
    }

    // ::fb assignment provider 各自注册（modelsGateway.ts:673 注册日志的直接观察面）：
    // 两条链两个不同 ::fb id，且 KEY_ID 名下没有其他 ::fb 注册。
    expect(script.gatewayLog).toContain(
      `pi gateway provider ${providerA}: registered model ${MAIN_MODEL_ID}`,
    );
    expect(script.gatewayLog).toContain(
      `pi gateway provider ${providerB}: registered model ${MAIN_MODEL_ID}`,
    );
    const fbRegistrations = script.gatewayLog.filter(
      (line) => line.includes('registered model') && line.includes(`${KEY_ID}::fb`),
    );
    expect(fbRegistrations.length).toBe(2);
  });

  it('forced fallback: a retryable provider failure advances along the dispatching conversation own frozen chain and projects model_fallback per conversation', async () => {
    const projectPath = join(root, 'forced-fb');
    const script = makeIsoScript();
    const host = await openHost(projectPath, script);
    const chainX: readonly GenerateFallbackEntry[] = [
      { ref: { keyId: KEY_ID, modelId: 'd2-iso-ff-x1' } },
    ];
    const chainY: readonly GenerateFallbackEntry[] = [
      { ref: { keyId: KEY_ID, modelId: 'd2-iso-ff-y1' } },
      { ref: { keyId: KEY_ID, modelId: 'd2-iso-ff-y2' } },
    ];

    // stub = 网关链回退环（注入缝合同：GatewayDispatchFn 收 payload.fallbacks +
    // onFallback，mirror handleGenerateTextStream；真实环在 modelGatewayIpc.ts:826-846
    // ——classifyGenerationFailure eligible 失败推进链，全程在单次派发内完成）。
    // 主模型以 retryable provider error 失败 → 沿「本次派发自己的」冻结链第 1 条重试。
    const forcedFallbackResponder = (answerText: string): IsoResponder => {
      return (obs, call) => {
        const chain = obs.fallbacks;
        if (chain === undefined || chain.length === 0) {
          throw new Error('d2-iso fixture: forced-fallback dispatch carried no frozen chain');
        }
        const next = chain[0]!;
        call.onFallback({
          from: { keyId: obs.keyId, modelId: obs.modelId },
          to: { keyId: next.ref.keyId, modelId: next.ref.modelId },
          reason: 'provider 5xx: simulated fallback-eligible failure',
          attempt: 1,
        } satisfies ModelFallbackSwitchEvent);
        // 回退模型的应答（model 字段 = 接管条目）。
        return textResponse(answerText, next.ref.modelId);
      };
    };
    script.route('iso-ff-a', forcedFallbackResponder('fb-answer-a'));
    script.route('iso-ff-b', forcedFallbackResponder('fb-answer-b'));

    const eventsA: PiNativeTurnEvent[] = [];
    const eventsB: PiNativeTurnEvent[] = [];
    const runA = host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-ff-a', 'ff-a-1', 'force A [iso-ff-a]', eventsA, {
        fallbacks: chainX,
      }),
      refuseTools,
    );
    const runB = host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-ff-b', 'ff-b-1', 'force B [iso-ff-b]', eventsB, {
        fallbacks: chainY,
      }),
      refuseTools,
    );
    const [resultA, resultB] = await Promise.all([runA, runB]);
    expect(resultA.status).toBe('completed');
    expect(resultB.status).toBe('completed');

    // 回退重试读取的是本 conversation 派发载荷里的冻结链（非对方链、非共享缺省）。
    expect(script.calls.length).toBe(2);
    const obsByMarker = new Map(script.calls.map((obs) => [obs.marker, obs]));
    const obsA = obsByMarker.get('iso-ff-a');
    const obsB = obsByMarker.get('iso-ff-b');
    expect(obsA).toBeDefined();
    expect(obsB).toBeDefined();
    expect(obsA?.fallbacks).toEqual([...chainX]);
    expect(obsB?.fallbacks).toEqual([...chainY]);

    // model_fallback 按会话精确投影（dialogueHost.ts:722-741；diagnostics 终帧锚定
    // ——provider 共享于并发会话，事件不得串会话）。
    const fallbacksA = ofKind(eventsA, 'model_fallback');
    const fallbacksB = ofKind(eventsB, 'model_fallback');
    expect(fallbacksA.length).toBe(1);
    expect(fallbacksB.length).toBe(1);
    const fbA = fallbacksA[0]!;
    const fbB = fallbacksB[0]!;
    expect(fbA.from).toEqual({ keyId: KEY_ID, modelId: MAIN_MODEL_ID });
    expect(fbA.to).toEqual({ keyId: KEY_ID, modelId: 'd2-iso-ff-x1' });
    expect(fbA.reason).toBe('provider 5xx: simulated fallback-eligible failure');
    expect(fbA.attempt).toBe(1);
    expect(fbB.from).toEqual({ keyId: KEY_ID, modelId: MAIN_MODEL_ID });
    // B 沿 B 自己的链推进到 y1（非 A 的 x1、非共享缺省）。
    expect(fbB.to).toEqual({ keyId: KEY_ID, modelId: 'd2-iso-ff-y1' });
    expect(fbB.to.modelId).not.toBe(fbA.to.modelId);

    // 事件序：fallback 信号在 assistant 定稿之后（diagnostics 随终帧投影）。
    const assistantsA = ofKind(eventsA, 'assistant');
    expect(assistantsA.length).toBe(1);
    expect(assistantsA[0]!.text).toBe('fb-answer-a');
    expect(eventsA.indexOf(fbA)).toBeGreaterThan(eventsA.indexOf(assistantsA[0]!));
  });

  // 【已修 2026-10-04，集成 owner；勿 weaken / 勿 skip】leaf 发现 A：三路同一 burst
  // 提交（两 dialogue turn + 一 child）时，最早 turn 的模型准入 direct fence
  // （gatewayServices.beginModelAttempt → sqliteAdapter.transactionSync）与兄弟会话
  // 在途 facade 事务在同一 SerialOperationQueue 上撞车：sqliteAdapter 曾抛
  // 'better-sqlite-adapter would-block: transaction queue is busy' → 该轮
  // pi.generation task faulted / submission unanswered。修复：adapter 增 typed
  // SqliteQueueBusyError + transactionSyncQueued（FIFO 排队短事务），模型 attempt
  // 生命周期 busy 时排队重试。合同要求三方独立完成——断言按原合同全绿。
  it('three-way simultaneous submission burst: all conversations must complete independently (fixed 2026-10-04: attempt lifecycle queues on busy adapter)', async () => {
    const projectPath = join(root, 'burst');
    const script = makeIsoScript();
    const host = await openHost(projectPath, script);
    script.route('iso-burst-a', () => textResponse('burst answer a'));
    script.route('iso-burst-b', () => textResponse('burst answer b'));
    script.route('iso-burst-c', () => textResponse('burst answer c'));

    // 三方同一微任务 burst 提交（无 gates——被拒/失败轮不进 dispatch，gates 会悬挂）。
    // settle 展平 detail（error / answerEntryId / content）——失败 diff 直接携带
    // 生产故障原文（would-block 错误串），leaf 报告引用该原始输出。
    const settle = (
      promise: Promise<{
        status: string;
        error?: string;
        content?: string;
        answerEntryId?: string;
      }>,
    ): Promise<{ status: string; detail: string }> =>
      promise.then(
        (result) => ({
          status: result.status,
          detail: String(result.error ?? result.answerEntryId ?? result.content ?? ''),
        }),
        (error: unknown) => ({ status: `thrown:${String(error)}`, detail: '' }),
      );
    const eventsBurstA: PiNativeTurnEvent[] = [];
    const eventsBurstB: PiNativeTurnEvent[] = [];
    const all = await Promise.all([
      settle(
        host.ports.runNativeTurn(
          turnInput(
            projectPath,
            'sess-burst-a',
            'burst-a-1',
            'burst A [iso-burst-a]',
            eventsBurstA,
          ),
          refuseTools,
        ),
      ),
      settle(
        host.ports.runNativeTurn(
          turnInput(
            projectPath,
            'sess-burst-b',
            'burst-b-1',
            'burst B [iso-burst-b]',
            eventsBurstB,
          ),
          refuseTools,
        ),
      ),
      settle(
        host.ports.runNativeChild(
          childInput(projectPath, {
            childSessionId: 'child-burst-c',
            taskPrompt: 'burst child [iso-burst-c]',
            requestId: 'burst-c-1',
          }),
          refuseTools,
        ),
      ),
    ]);

    // 合同断言（不弱化）：三方独立完成、各自拿到自己的答案。前两条为派生串断言——
    // 谓词等价 status==='completed'（green ⟺ completed），但失败时 received 侧内嵌
    // 完整结果 JSON（detail 携带生产故障原文），vitest 原始输出即自证机制。
    expect(
      all[0]!.status === 'completed'
        ? 'completed'
        : `completed ← received ${JSON.stringify(all[0])}`,
    ).toBe('completed');
    expect(
      all[1]!.status === 'completed'
        ? 'completed'
        : `completed ← received ${JSON.stringify(all[1])}`,
    ).toBe('completed');
    expect(all[2]).toEqual({ status: 'completed', detail: 'burst answer c' });
    expect(ofKind(eventsBurstA, 'assistant').map((event) => event.text)).toEqual([
      'burst answer a',
    ]);
    expect(ofKind(eventsBurstB, 'assistant').map((event) => event.text)).toEqual([
      'burst answer b',
    ]);
    // 三次派发全部到达模型面。
    expect(script.calls.length).toBe(3);
  });
});
