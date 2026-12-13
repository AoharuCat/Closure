import { finiteHttpModelResolver } from '../finiteModelResolver';
// ── MR-3 D5 leaf D5g 独立验证（GLM5.3 独立上下文）：CR-48 generation-scoped
//    cancellation 的 stop/recovery 面（root disposition 2026-10-07 冻结合同
//    interface-contract.md §5h.1 + §5h.4 Leaf A）──
//
// 全新独立 fixture，与 d5 族 / leafA / leafB / leafD5RunBudgetDomain / leafG1 /
// leafG2 零文件共享（只读复用其 harness **模式**：openHost / 脚本响应器 / 在途闸 /
// 只读 DB 观察面 / trusted finite ordinary plan）。断言一律按冻结合同书写——运行红 =
// 实现缺陷定位证据，如实报告，绝不弱化断言迁就实现。不修改任何 production 代码。
//
// 五场景（§5h.4 Leaf A 冻结义务逐条对应）：
//   1. stop → 同 session 意图新 turn 可用：在途轮（dispatch 闸挂起）中
//      cancelNativeRun → durable 取消（cancelled=1 / cancel_generation+1 /
//      input_revision+1 / basis_epoch+1 直查 DB）；aborter.abort() 后在途轮非完成
//      态；随后同 session 新 turn 完成（cancelled=0、cancel_generation 不回退、
//      input_revision 再 +1）。
//   2. 新 turn 之前旧代附着工作的晚到结果/重试：(a) 晚到结果——被 stop 的在途
//      dispatch 在 abort 之后、新 turn 之前放行（携带 distinctive usage 240 的迟到
//      成功响应抵达已取消的 admitted attempt），其 hold 按自身域结算
//      （settledTokens=240 落旧 attempt 行），随后同 session 新 turn 完成且绝不计入
//      晚到结果的域账/结果（新代 hold 恒 settledTokens=132、答案文本为新代自己的）。
//      注：若 dispatch 永不响应（signal-ignoring 挂起 provider），生产对新 turn
//      typed 拒 conversation-busy（实测观察，见报告）——挂起 provider 病理不属
//      §5h.1(b) 晚到结果接受集，故不按其构造；
//      (b) 重放——父未取消且原 source 有效时精确 completed replay，零新派发/行；
//      父取消后旧 attached 请求拒绝 turn-assignment-conflict，原 committed 答案保留；
//      改载荷同请求亦 typed 拒，零派发/新事实。
//   3. detached/其他 scope 不被一刀切：另一 session（同 host）在 stop 前后
//      authority 行逐字段零变化（cancelled/cancel_generation/input_revision/
//      basis_epoch），其 turn 正常完成；已完成 oneshot 家族成员（parent_business_id
//      指向被 stop session）不被 stop 再取消（行不变）。
//   4. restart recovery：stop + 新 turn 后 close host → 以同 projectPath 重开 →
//      cancelled 历史仍在（cancel_generation 持久）、重开 host 上同 session 新 turn
//      可用且继承同一 ordinary run-budget 冻结域（ceiling 不变）；被 stop 轮的
//      held attempt 行（task_id + outcome_json.runBudget）跨重开逐字节存续——
//      即 same-task-hold 恢复窗（dialogueHost attemptRunBudget step 2 /
//      resolveSameTaskBudgetRef）消费的持久基底。
//   5. 原始 holds/facts 保留：被 stop 轮的 hold（reservedTokens=265_536、无
//      settledTokens）原样存续；stop 前既有 attempt 行快照逐字节不变（在途行按
//      §5h.1 设计走 settleAbort 终态：status 'aborted' + reason merge-preserve，
//      hold 块字段断言原样——状态过渡是设计不是字节违规）；生产 hold 形状中
//      frozenAuthority 键的存在性探测（读到的真实形状如实记录）。
//
// 诚实限定（构造不出的分支，精确说明、不臆造；详见 leaf 报告）：
//   - 「旧代 in-flight anchor 的 stale-input typed 拒」：§5h.1 已知残差——仓库中
//     不存在对已取消 one-shot 家族直接驱动下一 attempt 的 out-of-band caller，
//     普通端口（dialogue/oneshot/child）构造不出该分支；被合同改由 fixture scope
//     声明覆盖（本文件即该 scope 声明）。
//   - 「未 finalize run 的 crash-recovery 重驱」：重驱触发器在 research 恢复控制
//     面 / card-run executor 恢复窗（card-run-executor-absent 真死路径），不经普通
//     dialogue 端口；本 fixture 断言其消费的持久基底（same-task hold 行）跨重开
//     原样存续，触发器本身由 researchRecovery / researchReport 族既有套件覆盖。
//   - frozenAuthority.cancelGeneration：runBudget.ts parseAttemptRunBudgetHold
//     (50-73) 接受该键，但 buildAttemptRunBudgetHoldJson (225-247) 不写入——生产
//     hold 形状中该键缺席，按「若存在则断言」条款如实记录缺席事实。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 127≠136 失败——见 d5LegacyMigration / leafB / leafG2 头注）：
//   cd apps/desktop/client/shell && ORISON_PI_DIALOGUE= ELECTRON_RUN_AS_NODE=1 \
//     ./node_modules/electron/dist/electron.exe ./node_modules/vitest/vitest.mjs run \
//     --root . test/piDurable/independent/leafD5gStopRecovery.test.ts

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（leafD5RunBudgetDomain 同形
// mock——piDurable 测试族零 electron 依赖 / 零真实 provider）。双导出 mock 齐备。
vi.mock('../../../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: async (): Promise<never> => {
    throw new Error(
      'leafD5g fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leafD5g fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
}));

import type {
  PiNativeOneShotInput,
  PiNativeOneShotResult,
  PiNativeToolExecute,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import type {
  ClosureDialogueHost,
  ClosureDialogueHostOptions,
} from '../../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../../main/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '../../../main/runtime/piDurable/modelsGateway';
import { createFileRunBudgetPlanStore } from '../../../main/runtime/piDurable/runPlanStore';

const KEY_ID = 'leafd5g-fixture-key';
const MODEL_ID = 'leafd5g-fixture-model';
const SOURCE = 'leafd5g-stop-recover';
const USAGE_A = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;
const USAGE_B = { promptTokens: 60, completionTokens: 12, totalTokens: 72 } as const;
/** 晚到结果的 distinctive usage：只允许出现在旧代自己的 attempt 行，绝不许进新代账。 */
const USAGE_LATE = { promptTokens: 200, completionTokens: 40, totalTokens: 240 } as const;
/** §5e.3：fixture 注册的 VALIDATED 硬限额（trusted setModelHardLimits 面）。 */
const FIXTURE_HARD_LIMITS = {
  contextWindow: 200_000,
  maxOutputTokens: 65_536,
  provenance: 'ordinary-responder:leafd5g-fixture',
  version: 1 as const,
};
/** fixture VALIDATED 硬限额下无 outputCap 的保守请求上界。 */
const REQUEST_NO_CAP = 200_000 + 65_536;

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leafd5g-'));
const openedHosts: ClosureDialogueHost[] = [];

async function openHost(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
  options: { research?: true; plans?: ClosureDialogueHostOptions['runBudgetPlans'] } = {},
): Promise<ClosureDialogueHost> {
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  gateway.setModelHardLimits(KEY_ID, MODEL_ID, FIXTURE_HARD_LIMITS);
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway,
    ...(options.research !== undefined ? { research: options.research } : {}),
    ...(options.plans === undefined ? {} : { runBudgetPlans: options.plans }),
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
    // Windows 并发负载下 EPERM：尽力清理（家族同款语义）。
  }
});

// ══ 独立 dispatch fixture：脚本响应器 + 在途闸 ══
//
// 在途闸两种模式（各对应一种真实 provider 行为，确定性驱动）：
//   - abort-respecting（默认）：dispatch 尊重 AbortSignal——stop 的
//     conversation.abort/caller abort 传播到 call.signal，dispatch 以
//     AbortError 拒绝 → 生产 settleAbort 路径（attempt 行 'aborted'，hold
//     merge-preserve，settledTokens 保持缺席）。
//   - late-delivery：响应已在途（HTTP 响应不因 runtime 侧 signal abort 消失）
//     ——忽略 signal，只在 release 时返回晚到成功响应 → 生产按 §5h.1(b) 把
//     晚到结果结算到**自身** attempt 行/域 hold。
// 脚本响应器耗尽即响亮拒绝后续派发（零派发断言被违反时以「意外派发」失败）。

type LeafD5gResponder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

type GateMode = 'abort-respecting' | 'late-delivery';

interface InflightGateHandle {
  readonly entered: Promise<void>;
  release(): void;
}

function raceGate(gate: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void =>
      reject(new Error('leafD5g fixture: in-flight dispatch aborted by runtime signal'));
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    if (signal?.aborted === true) {
      reject(new Error('leafD5g fixture: in-flight dispatch aborted by runtime signal'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    gate.then(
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

class LeafD5gDispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: LeafD5gResponder[] = [];
  private readonly gates = new Map<
    string,
    { entered: () => void; gate: Promise<void>; late: TextGenerationResponse; mode: GateMode }
  >();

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

  gateMarker(
    marker: string,
    late: TextGenerationResponse,
    mode: GateMode = 'abort-respecting',
  ): InflightGateHandle {
    let resolveEntered!: () => void;
    let releaseGate!: () => void;
    const entered = new Promise<void>((resolve) => {
      resolveEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    this.gates.set(marker, { entered: resolveEntered, gate, late, mode });
    return { entered, release: () => releaseGate() };
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    let lastUser = '';
    for (const message of call.payload.request.messages) {
      if (message.role === 'user' && typeof message.content === 'string')
        lastUser = message.content;
    }
    const gatedMarker = [...this.gates.keys()].find((marker) => lastUser.includes(marker));
    this.calls.push(call);
    if (gatedMarker !== undefined) {
      const gate = this.gates.get(gatedMarker)!;
      gate.entered();
      if (gate.mode === 'late-delivery') {
        // 晚到结果模式：响应已在途——只等 release，忽略 runtime 侧 signal abort。
        await gate.gate;
        return gate.late;
      }
      try {
        await raceGate(gate.gate, call.signal);
      } catch {
        // abort-respecting 模式：真实 provider 尊重 signal——以 AbortError 拒绝
        //（走生产 settleAbort 错误路径；消费方 stream 包装器处理该 rejection）。
        const error = new Error('leafD5g fixture: in-flight dispatch aborted by runtime signal');
        error.name = 'AbortError';
        throw error;
      }
      return gate.late;
    }
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `leafD5g fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

// ══ 载荷构造（session / oneshot 车道）══

const noTool: PiNativeToolExecute = async () => {
  // 本 fixture 全部车道 tools 恒 []——此回调结构性不可达（oneshot 车道生产实现
  // 同形 typed 拒；保留响亮失败面防未来扩权）。
  throw new Error('leafD5g fixture: tool execution structurally unreachable (tools is always [])');
};

function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  events?: PiNativeTurnEvent[],
  abort?: AbortSignal,
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent,
    requestId,
    tools: [],
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    permissionMode: 'default',
    abort: abort ?? new AbortController().signal,
    onEvent: (event) => {
      events?.push(event);
    },
  };
}

function oneShot(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: SOURCE,
    invocationKey: 'leafd5g-default-key',
    attempt: 1,
    systemPrompt: '叶D5g 独立验证系统前缀',
    userContent,
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    ...overrides,
  };
}

// ══ 只读 DB 观察面（第二连接 plain SELECT；不动 fence）══

function dbPathOf(projectPath: string): string {
  return path.join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
}

function readRows<T>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbPath);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function readScalar(dbPath: string, sql: string, ...params: unknown[]): number {
  const db = new Database(dbPath);
  try {
    const row = db.prepare(sql).get(...params) as { value: number | null };
    return Number(row.value ?? 0);
  } finally {
    db.close();
  }
}

function readMappedConversationId(
  dbPath: string,
  projectPath: string,
  kind: 'session' | 'oneshot',
  businessId: string,
): string {
  const rows = readRows<{ conversation_id: string }>(
    dbPath,
    `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind = ? AND business_id = ?`,
    projectPath,
    kind,
    businessId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.conversation_id;
}

/** oneshot 车道 business key → conversation id（`oneshot:<source>:<invocationKey>`）。 */
function oneshotCid(dbPath: string, projectPath: string, invocationKey: string): string {
  return readMappedConversationId(
    dbPath,
    projectPath,
    'oneshot',
    `oneshot:${SOURCE}:${invocationKey}`,
  );
}

/** authority 行直查（§5h.1 四字段真值；缺行 = 响亮失败）。 */
interface AuthoritySnapshot {
  cancelled: number;
  cancel_generation: number;
  input_revision: number;
  basis_epoch: number;
}

function readAuthorityRow(dbPath: string, scopeId: string): AuthoritySnapshot {
  const rows = readRows<AuthoritySnapshot>(
    dbPath,
    `SELECT cancelled, cancel_generation, input_revision, basis_epoch
     FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?`,
    scopeId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

/** attempt 全行（逐字节快照 / 身份断言用）。 */
interface AttemptRowSnapshot {
  attempt_id: string;
  task_id: string;
  status: string;
  outcome_json: string | null;
  usage_json: string | null;
  denial_reason: string | null;
}

function readAttemptRows(dbPath: string, conversationId: string): AttemptRowSnapshot[] {
  return readRows<AttemptRowSnapshot>(
    dbPath,
    `SELECT attempt_id, task_id, status, outcome_json, usage_json, denial_reason
     FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid`,
    conversationId,
  );
}

/** 冻结绑定块（binding_json.runBudget）的观察形状。 */
interface RunBudgetBlockJson {
  budgetRef: string;
  version: number;
  unit: string;
  ceilingTokens: number;
  source: string;
  sourceRef: string;
  boundPolicy: { source: string };
  outputCapTokens?: number;
}

/** attempt 持久 hold（§5d.3 冻结形状：outcome_json.runBudget）的观察形状。 */
interface RunBudgetHoldJson extends RunBudgetBlockJson {
  reservedTokens: number;
  bound: {
    source: string;
    provenance?: string;
    contextWindow: number;
    maxOutputTokens?: number;
    maxTokens?: number;
    requestAmount: number;
  };
  settledTokens?: number;
  frozenAuthority?: { inputRevision?: unknown; cancelGeneration?: unknown };
}

function readBindingRunBudget(
  dbPath: string,
  conversationId: string,
  requestId: string,
): RunBudgetBlockJson | undefined {
  const rows = readRows<{ binding_json: string }>(
    dbPath,
    `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?`,
    conversationId,
    requestId,
  );
  expect(rows).toHaveLength(1);
  return (JSON.parse(rows[0]!.binding_json) as { runBudget?: RunBudgetBlockJson }).runBudget;
}

function readAttemptHolds(
  dbPath: string,
  conversationId: string,
): { attemptId: string; status: string; hold: RunBudgetHoldJson }[] {
  const holds: { attemptId: string; status: string; hold: RunBudgetHoldJson }[] = [];
  for (const row of readAttemptRows(dbPath, conversationId)) {
    if (row.outcome_json === null) continue;
    const parsed = JSON.parse(row.outcome_json) as { runBudget?: RunBudgetHoldJson };
    if (parsed.runBudget !== undefined)
      holds.push({ attemptId: row.attempt_id, status: row.status, hold: parsed.runBudget });
  }
  return holds;
}

/** 有界等待 DB 状态收敛（settle/hold 落账在 turn 完成路径上同步提交；界值纯余量）。 */
async function pollUntil<T>(
  read: () => T,
  ok: (value: T) => boolean,
  label: string,
  ms = 2000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() >= deadline)
      throw new Error(`leafD5g fixture: ${label} did not converge within ${ms}ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** 捕获 rejection 并逐 needle 断言文案（含「未拒绝即失败」的响亮面）。 */
async function expectRejection(promise: Promise<unknown>, ...needles: string[]): Promise<string> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  const text = caught === undefined ? '<resolved — expected rejection>' : errorText(caught);
  for (const needle of needles) expect(text).toContain(needle);
  return text;
}

/** The actual ordinary configuration surface; no default means u1 stays standalone. */
function finiteStopPlan(
  projectPath: string,
  planId: string,
): NonNullable<ClosureDialogueHostOptions['runBudgetPlans']> {
  const file = path.join(projectPath, '.closure/run-budget-plans.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ schema: 1, plans: { [planId]: { ceilingTokens: REQUEST_NO_CAP * 3 } } }),
    { flag: 'wx' },
  );
  return createFileRunBudgetPlanStore(projectPath, (message) => {
    throw new Error(message);
  });
}

type PendingFixtureTurn = ReturnType<ClosureDialogueHost['ports']['runNativeTurn']>;

/** Observe the original turn, never start a replacement. Admission refusal must
 * be visible immediately instead of hiding behind an unresolved dispatch gate. */
async function awaitPhysicalGate(
  gate: InflightGateHandle,
  pending: PendingFixtureTurn,
  label: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const terminal = pending.then(
    (outcome) => {
      throw new Error(
        `leafD5g fixture: ${label} original turn ended before physical gate: ${JSON.stringify(outcome)}`,
      );
    },
    (error) => {
      throw new Error(
        `leafD5g fixture: ${label} original turn rejected before physical gate: ${errorText(error)}`,
        { cause: error },
      );
    },
  );
  try {
    await Promise.race([
      gate.entered,
      terminal,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `leafD5g fixture: ${label} physical gate not entered within2000ms; original turn still pending`,
              ),
            ),
          2000,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Cleanup joins only work already started by this case. A primary assertion
 * retains its cause; cleanup rejection remains explicit and fails a clean body. */
async function closeFixtureWork(
  gate: InflightGateHandle,
  aborter: AbortController,
  pending: readonly Promise<unknown>[],
  bodyFailed: boolean,
  label: string,
): Promise<void> {
  aborter.abort();
  gate.release();
  const joined = await Promise.allSettled(pending);
  for (const result of joined)
    if (result.status === 'rejected') {
      if (!bodyFailed) throw result.reason;
      console.error(`[leafD5g-CLEANUP ${label}] ${errorText(result.reason)}`);
    }
}

/** pollUntil 失败时的证据 dump（attempts/bindings/authority 全行；只在失败路径触发）。 */
function debugDump(dbPath: string, label: string): void {
  const attempts = readRows<Record<string, unknown>>(
    dbPath,
    `SELECT attempt_id, conversation_id, task_id, phase, status, outcome_json, usage_json, denial_reason FROM closure_pi_attempts ORDER BY rowid`,
  );
  const bindings = readRows<Record<string, unknown>>(
    dbPath,
    `SELECT conversation_id, request_id, binding_json FROM closure_pi_bindings ORDER BY rowid`,
  );
  const authority = readRows<Record<string, unknown>>(
    dbPath,
    `SELECT scope, scope_id, cancelled, cancel_generation, input_revision, basis_epoch FROM closure_pi_authority ORDER BY scope_id`,
  );
  console.log(`[leafD5g-DIAG ${label}] attempts=${JSON.stringify(attempts)}`);
  console.log(`[leafD5g-DIAG ${label}] bindings=${JSON.stringify(bindings)}`);
  console.log(`[leafD5g-DIAG ${label}] authority=${JSON.stringify(authority)}`);
}

// ══════════ suite ══════════

describe('MR-3 D5 leaf D5g：CR-48 generation-scoped cancellation 独立复验（§5h.1 stop/recovery/detached/重启/保留）', () => {
  it('场景1：stop → 当前代 durable 取消（cancelled=1/gen+1/revision+1/epoch+1 直查）→ 同 session 意图新 turn 可用（新代 cancelled=0、gen 不回退、revision 再+1）', async () => {
    const projectPath = path.join(root, 'd5g-s1-stop-newturn');
    const dispatch = new LeafD5gDispatch();
    dispatch.reply('叶D5g 场景一轮一答案', USAGE_A);
    dispatch.reply('叶D5g 场景一新代轮答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch);
    const sessionId = 'd5g-s1-session';
    const dbPath = dbPathOf(projectPath);

    // 轮一：建立会话 + 首代 authority（种子 rev=1 → 轮签发 rev=2）。
    const turn1 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'turn:d5g-s1:u1', '叶D5g 场景一提问一'),
      noTool,
    );
    expect(turn1.status).toBe('completed');
    expect(dispatch.calls.length).toBe(1);
    const cid = readMappedConversationId(dbPath, projectPath, 'session', sessionId);
    const afterTurn1 = readAuthorityRow(dbPath, cid);
    // 合同冻结轴：cancelled/cancel_generation/input_revision 精确算术（种子
    // rev=1 → 轮签发 +1）。basis_epoch 合同只冻结「单调 + cancel 恒 +1」——
    // 轮签发路径的 epoch 增量（writeAuthorityRow upsert +1 与 issue UPDATE +1
    // 复合）非冻结精确值，按单调断言。
    expect(afterTurn1).toMatchObject({ cancelled: 0, cancel_generation: 0, input_revision: 2 });
    expect(afterTurn1.basis_epoch).toBeGreaterThan(1);

    // 在途轮：dispatch 抵闸（attempt 已落、authority 已按本轮签发 rev=3）。
    const gate = dispatch.gateMarker('【g5g闸一】', {
      model: MODEL_ID,
      text: '叶D5g 场景一在途晚到结果（本场景永不放行）',
      finishReason: 'stop',
      usage: { ...USAGE_LATE },
    });
    const aborter = new AbortController();
    const inFlight = host.ports.runNativeTurn(
      turnInput(
        projectPath,
        sessionId,
        'turn:d5g-s1:u2',
        '叶D5g 场景一提问二【g5g闸一】',
        [],
        aborter.signal,
      ),
      noTool,
    );
    await gate.entered;
    expect(dispatch.calls.length).toBe(2);
    const inFlightRow = readAuthorityRow(dbPath, cid);
    expect(inFlightRow).toMatchObject({ cancelled: 0, cancel_generation: 0, input_revision: 3 });
    expect(inFlightRow.basis_epoch).toBeGreaterThan(afterTurn1.basis_epoch);

    // 普通停止：durable 取消当前代（四字段直查 DB——§5h.1 cancelAuthority 全量）。
    const cancel = await host.ports.cancelNativeRun({
      projectPath,
      sessionId,
      reason: 'leafD5g fixture stop (scenario 1)',
    });
    expect(cancel.cancelledConversations).toEqual([cid]);
    const cancelledRow = readAuthorityRow(dbPath, cid);
    expect(cancelledRow).toEqual({
      cancelled: 1,
      cancel_generation: inFlightRow.cancel_generation + 1,
      input_revision: inFlightRow.input_revision + 1,
      basis_epoch: inFlightRow.basis_epoch + 1,
    });
    expect(cancelledRow).toMatchObject({ cancelled: 1, cancel_generation: 1, input_revision: 4 });
    // §5h.1 冻结：cancel 恒 basis_epoch+1（相对断言已验；此处绝对复核三冻结轴）。

    // 在途轮终局：caller abort 面 → 非完成态。
    aborter.abort();
    const inFlightResult = await inFlight;
    expect(inFlightResult.status).not.toBe('completed');

    // §5h.1 核心：同 session 意图新 turn 可用——issueTurnAuthorityQueued 开新代
    //（cancelled=0；cancel_generation 单调保留 = 取消历史不抹；input_revision 再 +1）。
    const newGen = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'turn:d5g-s1:u3', '叶D5g 场景一新代提问'),
      noTool,
    );
    expect(newGen.status).toBe('completed');
    expect(dispatch.calls.length).toBe(3);
    const newGenRow = readAuthorityRow(dbPath, cid);
    expect(newGenRow.cancelled).toBe(0);
    expect(newGenRow.cancel_generation).toBe(cancelledRow.cancel_generation); // 不回退
    expect(newGenRow.input_revision).toBe(cancelledRow.input_revision + 1); // 再 +1
    expect(newGenRow).toMatchObject({ cancelled: 0, cancel_generation: 1, input_revision: 5 });
    expect(newGenRow.basis_epoch).toBeGreaterThan(cancelledRow.basis_epoch); // 单调推进

    // existing-store 身份：三个 requestId 各恰一条 binding；轮一/新代轮 attempt
    // settled=2、被 stop 轮非 settled（cancel ≠ 完成态落账）。
    for (const requestId of ['turn:d5g-s1:u1', 'turn:d5g-s1:u2', 'turn:d5g-s1:u3']) {
      expect(
        readScalar(
          dbPath,
          'SELECT COUNT(*) AS value FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
          cid,
          requestId,
        ),
      ).toBe(1);
    }
    const attempts = await pollUntil(
      () => readAttemptRows(dbPath, cid),
      (rows) => rows.length === 3 && rows[1]!.status !== 'dispatching',
      'stopped attempt reaches terminal state',
    );
    expect(attempts).toHaveLength(3);
    expect(attempts.filter((row) => row.status === 'settled')).toHaveLength(2);
    expect(attempts[1]!.status).not.toBe('settled'); // 被 stop 的在途 attempt（cancel ≠ 完成态落账）
    expect(attempts[1]!.status).toBe('aborted'); // 设计终态：settleAbort（signal abort → AbortError 错误路径）
  }, 120_000);

  it('场景2：abort 后、新u3前释放旧代晚到240且只落旧row；父live时精确replay零I/O，父取消后旧attached/改载荷拒绝', async () => {
    const projectPath = path.join(root, 'd5g-s2-late-retry');
    const dispatch = new LeafD5gDispatch();
    dispatch.reply('叶D5g 场景二轮一答案', USAGE_A);
    dispatch.reply('叶D5g 场景二单发答案', USAGE_B);
    dispatch.reply('叶D5g 场景二新代轮答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, {
      plans: finiteStopPlan(projectPath, 'rb-late'),
    });
    const sessionId = 'd5g-s2-session';
    const dbPath = dbPathOf(projectPath);

    // 轮一（无声明）建立会话；u2 显式声明 ordinary rb-late（ceiling 3× 上界：在途 held
    // 265_536 + 新代预留 265_536 + oneshot 72 结算均容纳）。
    const turn1 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'turn:d5g-s2:u1', '叶D5g 场景二提问一'),
      noTool,
    );
    expect(turn1.status).toBe('completed');
    const cid = readMappedConversationId(dbPath, projectPath, 'session', sessionId);
    const REF = `run-budget:${cid}:turn:d5g-s2:u2`;
    expect(readBindingRunBudget(dbPath, cid, 'turn:d5g-s2:u1')).toBeUndefined();
    const firstRow = readAttemptRows(dbPath, cid);
    expect(firstRow).toHaveLength(1);
    expect(firstRow[0]!.status).toBe('settled');
    expect(JSON.parse(firstRow[0]!.usage_json!).totalTokens).toBe(USAGE_A.totalTokens);

    // 旧代附着工作一：被 stop 的在途轮（域内 held hold 在闸前已落）。late-delivery
    // 模式——响应已在途，runtime 侧 abort 不消灭它，等 release 才返回（§5h.1(b)
    // 晚到结果的确定性构造）。
    const gate = dispatch.gateMarker(
      '【g5g闸二】',
      {
        model: MODEL_ID,
        text: '叶D5g 场景二晚到结果',
        finishReason: 'stop',
        usage: { ...USAGE_LATE },
      },
      'late-delivery',
    );
    const aborter = new AbortController();
    const inFlight = host.ports.runNativeTurn(
      {
        ...turnInput(
          projectPath,
          sessionId,
          'turn:d5g-s2:u2',
          '叶D5g 场景二提问二【g5g闸二】',
          [],
          aborter.signal,
        ),
        runPlan: { planId: 'rb-late' },
      },
      noTool,
    );
    let cancelPromise: ReturnType<ClosureDialogueHost['ports']['cancelNativeRun']> | undefined;
    let bodyFailed = false;
    try {
      await awaitPhysicalGate(gate, inFlight, 'scenario2');
      expect(readBindingRunBudget(dbPath, cid, 'turn:d5g-s2:u2')).toMatchObject({
        budgetRef: REF,
        source: 'ordinary-run-plan',
        sourceRef: 'rb-late',
        ceilingTokens: REQUEST_NO_CAP * 3,
      });
      expect(dispatch.calls.length).toBe(2); // 轮一 + 在途（闸内记录）

      // 在途 hold：reserved 265_536、无 settledTokens、原域 ref。
      const heldAtEnter = readAttemptHolds(dbPath, cid).filter(
        (row) =>
          row.hold.budgetRef === REF &&
          row.hold.settledTokens === undefined &&
          row.hold.reservedTokens === REQUEST_NO_CAP,
      );
      expect(heldAtEnter).toHaveLength(1);
      const oldAttemptId = heldAtEnter[0]!.attemptId;

      // 旧代附着工作二：origin oneshot（完成，72 落域）——旧代家族成员。此刻父域
      // 已冻结（u2 在途 ordinary 原域）→ attached member 解析得同域
      // 块；父仍 live 时精确 replay 保留同块；取消后旧 attached 请求须拒绝，
      // 不能凭已完成答案恢复旧来源（若在父域冻结前 admit，也可能因预算块漂移拒绝
      // assignment conflict——同 requestId 异预算按 D5 root 合同即冲突，非 replay）。
      const oneshotKey = 'leafd5g-doc-2:rev1';
      const shotInput = oneShot(projectPath, '叶D5g 场景二单发载荷', {
        invocationKey: oneshotKey,
        origin: { sessionId, lane: 'dialogue' },
      });
      const shot = await host.ports.runNativeOneShot(shotInput);
      expect(shot.replayed).toBe(false);
      expect(shot.content).toBe('叶D5g 场景二单发答案');
      const shotCid = oneshotCid(dbPath, projectPath, oneshotKey);
      expect(dispatch.calls.length).toBe(3); // 轮一 + 在途（闸内） + oneshot

      // The actual parent remains live at this same u2 source; no new grant is minted by replay.
      const replayParent = readAuthorityRow(dbPath, cid);
      expect(replayParent.cancelled).toBe(0);
      const replayAttempts = readRows(
        dbPath,
        'SELECT * FROM closure_pi_attempts ORDER BY attempt_id',
      );
      const replayBindings = readRows(dbPath, 'SELECT * FROM closure_pi_bindings ORDER BY rowid');
      const replayEntries = readRows(dbPath, 'SELECT * FROM entries ORDER BY id');
      const replayCounts = ['tasks', 'submissions', 'closure_pi_session_map'].map((table) =>
        readScalar(dbPath, `SELECT COUNT(*) AS value FROM ${table}`),
      );
      const replay = await host.ports.runNativeOneShot(shotInput);
      expect(replay.replayed).toBe(true);
      expect(replay.content).toBe(shot.content);
      expect(dispatch.calls.length).toBe(3);
      expect(readAuthorityRow(dbPath, cid)).toEqual(replayParent);
      expect(readRows(dbPath, 'SELECT * FROM closure_pi_attempts ORDER BY attempt_id')).toEqual(
        replayAttempts,
      );
      expect(readRows(dbPath, 'SELECT * FROM closure_pi_bindings ORDER BY rowid')).toEqual(
        replayBindings,
      );
      expect(readRows(dbPath, 'SELECT * FROM entries ORDER BY id')).toEqual(replayEntries);
      expect(
        ['tasks', 'submissions', 'closure_pi_session_map'].map((table) =>
          readScalar(dbPath, `SELECT COUNT(*) AS value FROM ${table}`),
        ),
      ).toEqual(replayCounts);

      // stop：durable 取消（cancelAuthority 在 cancelNativeRun 内先于跨边界 abort
      // 等待同步提交）。在途流未终局时跨边界 abort 等待可能挂起——cancel promise
      // 不即时 await（晚到响应抵达后收口），以 authority 行轮询观察 durable 取消已落。
      const shotRowBefore = readAuthorityRow(dbPath, shotCid);
      cancelPromise = host.ports.cancelNativeRun({
        projectPath,
        sessionId,
        reason: 'leafD5g fixture stop (scenario 2)',
      });
      const cancelledRow = await pollUntil(
        () => readAuthorityRow(dbPath, cid),
        (row) => row.cancelled === 1 && row.cancel_generation === 1,
        'durable cancel committed (scenario 2)',
      );
      expect(cancelledRow.cancelled).toBe(1);
      expect(readAuthorityRow(dbPath, shotCid)).toEqual(shotRowBefore); // idle 家族成员零变化
      aborter.abort();
      // stop 记账不伪造 usage：晚到响应尚未抵达前，被 stop 的 attempt 行保持
      // dispatching/held（§5h.1(b) 的「already-admitted」面）。
      expect(
        readAttemptRows(dbPath, cid).find((row) => row.attempt_id === oldAttemptId)!.status,
      ).toBe('dispatching');

      // (a) 晚到结果：abort 之后、新代 turn 之前放行闸——携 distinctive usage 240 的
      // 迟到成功响应抵达**已被取消的在途 attempt**（真实 provider 语义：响应已在途，
      // 在 abort 竞争窗内抵达而非消失）。§5h.1(b)：结算到**自身** attempt 行/域 hold，
      // 随后旧代 wrapper 终局（非完成态）、会话被释放给新代 turn。
      //（诚实注记：若 dispatch 永不响应〔signal-ignoring 挂起 provider〕，生产对新
      // turn typed 拒 conversation-busy——本 fixture 观察到并以观察注记留档；该形态
      // 属挂起 provider 病理，不属 §5h.1(b) 晚到结果接受集，故不按其构造。）
      gate.release();
      const cancel = await cancelPromise;
      expect(cancel.cancelledConversations).toEqual([cid]);
      const inFlightResult = await inFlight;
      expect(inFlightResult.status).not.toBe('completed');
      const lateSettled = await pollUntil(
        () => readAttemptHolds(dbPath, cid).find((row) => row.attemptId === oldAttemptId),
        (row) =>
          row !== undefined &&
          row.status === 'settled' &&
          row.hold.settledTokens === USAGE_LATE.totalTokens,
        'late result settles to its OWN attempt row (240)',
        3000,
      ).catch(() => {
        debugDump(dbPath, 'scenario2-late-settle');
        return readAttemptHolds(dbPath, cid).find((row) => row.attemptId === oldAttemptId);
      });
      expect(lateSettled).toBeDefined();
      expect(lateSettled!.status).toBe('settled');
      expect(lateSettled!.hold.settledTokens).toBe(USAGE_LATE.totalTokens); // 240 落旧行
      // 旧行 hold 原域存续：budgetRef/ceiling/reserved/bound 不因晚到结算改写。
      expect(lateSettled!.hold.budgetRef).toBe(REF);
      expect(lateSettled!.hold.ceilingTokens).toBe(265_536 * 3);
      expect(lateSettled!.hold.reservedTokens).toBe(REQUEST_NO_CAP);
      expect(lateSettled!.hold.bound.provenance).toBe('ordinary-responder:leafd5g-fixture');

      // 新代 turn：完成、settled 132 落域、答案文本为自己的。
      const newGenEvents: PiNativeTurnEvent[] = [];
      const newGen = await host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'turn:d5g-s2:u3', '叶D5g 场景二新代提问', newGenEvents),
        noTool,
      );
      if (newGen.status !== 'completed') {
        console.log(`[leafD5g-OBSERVE] scenario2 new-gen turn outcome: ${JSON.stringify(newGen)}`);
      }
      expect(newGen.status).toBe('completed');
      expect(dispatch.calls.length).toBe(4);
      const newGenHolds = await pollUntil(
        () => readAttemptHolds(dbPath, cid),
        (rows) =>
          rows.some(
            (row) => row.hold.budgetRef === REF && row.hold.settledTokens === USAGE_A.totalTokens,
          ),
        'new-gen hold settled 132',
      ).catch(() => {
        debugDump(dbPath, 'scenario2-newgen-hold');
        return readAttemptHolds(dbPath, cid);
      });
      const newGenHold = newGenHolds.find(
        (row) => row.hold.budgetRef === REF && row.hold.settledTokens === USAGE_A.totalTokens,
      );
      expect(newGenHold).toBeDefined();
      const newGenAttemptId = newGenHold!.attemptId;
      const assistants = newGenEvents.filter(
        (event): event is Extract<PiNativeTurnEvent, { kind: 'assistant' }> =>
          event.kind === 'assistant',
      );
      expect(assistants.map((event) => event.text)).toEqual(['叶D5g 场景二新代轮答案']);

      // 稳态窗口后复核：新代 hold 恒 132——晚到结果绝不计入新代 turn 的域账/结果。
      await sleep(600);
      const holdsAfterLate = readAttemptHolds(dbPath, cid);
      const newGenAfterLate = holdsAfterLate.find((row) => row.attemptId === newGenAttemptId);
      expect(newGenAfterLate?.hold.settledTokens).toBe(USAGE_A.totalTokens);
      expect(
        holdsAfterLate.some(
          (row) => row.hold.settledTokens === USAGE_A.totalTokens + USAGE_LATE.totalTokens,
        ),
      ).toBe(false);
      expect(
        readAttemptRows(dbPath, shotCid).every((row) => {
          if (row.outcome_json === null) return true;
          const hold = (JSON.parse(row.outcome_json) as { runBudget?: { settledTokens?: number } })
            .runBudget;
          return hold?.settledTokens === undefined || hold.settledTokens === USAGE_B.totalTokens;
        }),
        'oneshot 家族成员账目不受晚到结果污染',
      ).toBe(true);

      // The original parent cancel generation is immutable. A completed answer
      // remains durable, but an old attached request cannot acquire a new grant.
      const attemptsBeforeReplay = readScalar(
        dbPath,
        'SELECT COUNT(*) AS value FROM closure_pi_attempts',
      );
      const bindingsBeforeReplay = readRows(
        dbPath,
        'SELECT * FROM closure_pi_bindings ORDER BY rowid',
      );
      const entriesBeforeReplay = readRows(dbPath, 'SELECT * FROM entries ORDER BY id');
      await expectRejection(
        host.ports.runNativeOneShot(
          oneShot(projectPath, '叶D5g 场景二单发载荷', {
            invocationKey: oneshotKey,
            origin: { sessionId, lane: 'dialogue' },
          }),
        ),
        'turn-assignment-conflict',
      );
      expect(readRows(dbPath, 'SELECT * FROM closure_pi_bindings ORDER BY rowid')).toEqual(
        bindingsBeforeReplay,
      );
      expect(readRows(dbPath, 'SELECT * FROM entries ORDER BY id')).toEqual(entriesBeforeReplay);
      expect(dispatch.calls.length).toBe(4); // 零新物理派发
      expect(
        readScalar(dbPath, 'SELECT COUNT(*) AS value FROM closure_pi_attempts'),
        '取消后拒绝不追加 attempt 行',
      ).toBe(attemptsBeforeReplay);
      expect(
        readScalar(
          dbPath,
          'SELECT COUNT(*) AS value FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
          shotCid,
          `oneshot:${SOURCE}:${oneshotKey}#1`,
        ),
        '取消后拒绝不追加 binding 行',
      ).toBe(1);

      // (b) 重试二：改载荷同 requestId → assignment 冲突族 typed 拒（零派发零新行）。
      const bindingsBeforeConflict = readScalar(
        dbPath,
        'SELECT COUNT(*) AS value FROM closure_pi_bindings',
      );
      await expectRejection(
        host.ports.runNativeOneShot(
          oneShot(projectPath, '叶D5g 场景二改载荷单发（冲突面）', {
            invocationKey: oneshotKey,
            origin: { sessionId, lane: 'dialogue' },
          }),
        ),
        'turn-assignment-conflict',
      );
      expect(dispatch.calls.length).toBe(4);
      expect(readScalar(dbPath, 'SELECT COUNT(*) AS value FROM closure_pi_attempts')).toBe(
        attemptsBeforeReplay,
      );
      expect(readScalar(dbPath, 'SELECT COUNT(*) AS value FROM closure_pi_bindings')).toBe(
        bindingsBeforeConflict,
      );

      // 终态 authority：session 新代 live 态（cancelled=0 / gen=1 保留）；oneshot
      // 成员从未被取消（gen=0），取消后拒绝不能借 completed 结果新增派发。
      const sessionFinal = readAuthorityRow(dbPath, cid);
      expect(sessionFinal).toMatchObject({ cancelled: 0, cancel_generation: 1, input_revision: 5 });
      expect(sessionFinal.basis_epoch).toBeGreaterThan(cancelledRow.basis_epoch); // 单调推进
      const shotFinal = readAuthorityRow(dbPath, shotCid);
      expect(shotFinal.cancelled).toBe(0);
      expect(shotFinal.cancel_generation).toBe(0);
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      await closeFixtureWork(
        gate,
        aborter,
        [inFlight, ...(cancelPromise === undefined ? [] : [cancelPromise])],
        bodyFailed,
        'scenario2',
      );
    }
  }, 120_000);

  it('场景3：detached/其他 scope 不被一刀切——另一 session stop 前后逐字段零变化且 turn 正常完成；已完成 oneshot 家族成员行不变', async () => {
    const projectPath = path.join(root, 'd5g-s3-detached');
    const dispatch = new LeafD5gDispatch();
    dispatch.reply('叶D5g 场景三A轮一答案', USAGE_A);
    dispatch.reply('叶D5g 场景三A单发答案', USAGE_B);
    dispatch.reply('叶D5g 场景三B轮一答案', USAGE_A);
    dispatch.reply('叶D5g 场景三B轮二答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch);
    const sessionA = 'd5g-s3-session-a';
    const sessionB = 'd5g-s3-session-b';
    const dbPath = dbPathOf(projectPath);

    // A 会话建立 + 旧代家族成员（origin oneshot，完成 = stop 时 idle）。
    const turnA1 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionA, 'turn:d5g-s3-a:u1', '叶D5g 场景三A提问一'),
      noTool,
    );
    expect(turnA1.status).toBe('completed');
    const cidA = readMappedConversationId(dbPath, projectPath, 'session', sessionA);
    const familyKey = 'leafd5g-doc-3:rev1';
    const shot = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5g 场景三A单发载荷', {
        invocationKey: familyKey,
        origin: { sessionId: sessionA, lane: 'dialogue' },
      }),
    );
    expect(shot.replayed).toBe(false);
    const familyCid = oneshotCid(dbPath, projectPath, familyKey);

    // detached 会话 B：完成一轮（stop 时 idle）。
    const turnB1 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionB, 'turn:d5g-s3-b:u1', '叶D5g 场景三B提问一'),
      noTool,
    );
    expect(turnB1.status).toBe('completed');
    const cidB = readMappedConversationId(dbPath, projectPath, 'session', sessionB);
    expect(dispatch.calls.length).toBe(3);

    // stop 前快照：B 与已完成 oneshot 家族成员的 authority 行逐字段真值。
    const rowBBefore = readAuthorityRow(dbPath, cidB);
    const rowFamilyBefore = readAuthorityRow(dbPath, familyCid);
    // 合同冻结轴精确值（种子 rev=1 → 各一轮签发 +1）；epoch 按单调（非冻结精确值）。
    expect(rowBBefore).toMatchObject({ cancelled: 0, cancel_generation: 0, input_revision: 2 });
    expect(rowBBefore.basis_epoch).toBeGreaterThan(1);
    expect(rowFamilyBefore).toMatchObject({
      cancelled: 0,
      cancel_generation: 0,
      input_revision: 2,
    });
    expect(rowFamilyBefore.basis_epoch).toBeGreaterThan(1);

    // A 在途轮（闸挂起）→ stop(A)。
    const gate = dispatch.gateMarker('【g5g闸三】', {
      model: MODEL_ID,
      text: '叶D5g 场景三晚到结果（本场景永不放行）',
      finishReason: 'stop',
      usage: { ...USAGE_LATE },
    });
    const aborter = new AbortController();
    const inFlight = host.ports.runNativeTurn(
      turnInput(
        projectPath,
        sessionA,
        'turn:d5g-s3-a:u2',
        '叶D5g 场景三A提问二【g5g闸三】',
        [],
        aborter.signal,
      ),
      noTool,
    );
    await gate.entered;
    expect(readAuthorityRow(dbPath, cidA)).toMatchObject({
      cancelled: 0,
      cancel_generation: 0,
      input_revision: 3,
    });

    const cancel = await host.ports.cancelNativeRun({
      projectPath,
      sessionId: sessionA,
      reason: 'leafD5g fixture stop (scenario 3)',
    });
    // §5h.1：只有 A 的 active conversation 被取消；B 与已完成 oneshot 不在列。
    expect(cancel.cancelledConversations).toEqual([cidA]);
    expect(readAuthorityRow(dbPath, cidA)).toMatchObject({
      cancelled: 1,
      cancel_generation: 1,
      input_revision: 4,
    });

    // detached/其他 scope 零变化：B 与 oneshot 家族成员逐字段不变（无 revision bump）。
    expect(readAuthorityRow(dbPath, cidB)).toEqual(rowBBefore);
    expect(readAuthorityRow(dbPath, familyCid)).toEqual(rowFamilyBefore);

    aborter.abort();
    const inFlightResult = await inFlight;
    expect(inFlightResult.status).not.toBe('completed');

    // B 的 turn 在 stop 后照常完成（自身签发推进 revision；cancelled/gen 不动）。
    const turnB2 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionB, 'turn:d5g-s3-b:u2', '叶D5g 场景三B提问二'),
      noTool,
    );
    expect(turnB2.status).toBe('completed');
    expect(dispatch.calls.length).toBe(5);
    const rowBAfter = readAuthorityRow(dbPath, cidB);
    expect(rowBAfter).toMatchObject({ cancelled: 0, cancel_generation: 0, input_revision: 3 });
    expect(rowBAfter.basis_epoch).toBeGreaterThanOrEqual(rowBBefore.basis_epoch);
    // oneshot 家族成员仍然零变化（stop 后也不再被补取消）。
    expect(readAuthorityRow(dbPath, familyCid)).toEqual(rowFamilyBefore);

    // existing-store 身份：B 两轮 + oneshot 各恰一条 binding；B 两个 attempt 均
    // settled（stop 未波及其车道）。
    for (const requestId of ['turn:d5g-s3-b:u1', 'turn:d5g-s3-b:u2']) {
      expect(
        readScalar(
          dbPath,
          'SELECT COUNT(*) AS value FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
          cidB,
          requestId,
        ),
      ).toBe(1);
    }
    expect(readAttemptRows(dbPath, cidB).map((row) => row.status)).toEqual(['settled', 'settled']);
    expect(readAttemptRows(dbPath, familyCid).map((row) => row.status)).toEqual(['settled']);
  }, 120_000);

  it('场景4：restart recovery——close 后同 projectPath 重开：取消历史持久（cancel_generation 保留）、重开 host 同 session 新 turn 可用且继承同域；被 stop 轮 attempt 行（same-task-hold 恢复窗基底：task_id+hold 块）跨重开存续', async () => {
    const projectPath = path.join(root, 'd5g-s4-restart');
    const dispatch1 = new LeafD5gDispatch();
    dispatch1.reply('叶D5g 场景四轮一答案', USAGE_A);
    dispatch1.reply('叶D5g 场景四新代轮答案', USAGE_A);
    const sessionId = 'd5g-s4-session';
    const dbPath = dbPathOf(projectPath);

    // host1：轮一（无声明）→ ordinary rb-restart 显式声明 → 在途轮 stop → 新代轮完成。
    const host1 = await openHost(projectPath, dispatch1.dispatch, {
      plans: finiteStopPlan(projectPath, 'rb-restart'),
    });
    const turn1 = await host1.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'turn:d5g-s4:u1', '叶D5g 场景四提问一'),
      noTool,
    );
    expect(turn1.status).toBe('completed');
    const cid = readMappedConversationId(dbPath, projectPath, 'session', sessionId);
    const REF = `run-budget:${cid}:turn:d5g-s4:u2`;
    expect(readBindingRunBudget(dbPath, cid, 'turn:d5g-s4:u1')).toBeUndefined();
    const firstRow = readAttemptRows(dbPath, cid);
    expect(firstRow).toHaveLength(1);
    expect(firstRow[0]!.status).toBe('settled');
    expect(JSON.parse(firstRow[0]!.usage_json!).totalTokens).toBe(USAGE_A.totalTokens);

    const gate = dispatch1.gateMarker('【g5g闸四】', {
      model: MODEL_ID,
      text: '叶D5g 场景四晚到结果（本场景永不放行）',
      finishReason: 'stop',
      usage: { ...USAGE_LATE },
    });
    const aborter = new AbortController();
    const inFlight = host1.ports.runNativeTurn(
      {
        ...turnInput(
          projectPath,
          sessionId,
          'turn:d5g-s4:u2',
          '叶D5g 场景四提问二【g5g闸四】',
          [],
          aborter.signal,
        ),
        runPlan: { planId: 'rb-restart' },
      },
      noTool,
    );
    let bodyFailed = false;
    try {
      await awaitPhysicalGate(gate, inFlight, 'scenario4');
      expect(readBindingRunBudget(dbPath, cid, 'turn:d5g-s4:u2')).toMatchObject({
        budgetRef: REF,
        source: 'ordinary-run-plan',
        sourceRef: 'rb-restart',
        ceilingTokens: REQUEST_NO_CAP * 3,
      });
      expect(
        readAttemptHolds(dbPath, cid).filter(
          (row) => row.hold.budgetRef === REF && row.hold.settledTokens === undefined,
        ),
      ).toHaveLength(1);
      const heldAttemptBeforeRestart = readAttemptRows(dbPath, cid).find((row) => {
        if (row.outcome_json === null) return false;
        const hold = (
          JSON.parse(row.outcome_json) as {
            runBudget?: { budgetRef?: string; settledTokens?: number };
          }
        ).runBudget;
        return hold?.budgetRef === REF && hold.settledTokens === undefined;
      });
      expect(heldAttemptBeforeRestart).toBeDefined();

      const cancel = await host1.ports.cancelNativeRun({
        projectPath,
        sessionId,
        reason: 'leafD5g fixture stop (scenario 4)',
      });
      expect(cancel.cancelledConversations).toEqual([cid]);
      aborter.abort();
      expect((await inFlight).status).not.toBe('completed');

      const newGen = await host1.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'turn:d5g-s4:u3', '叶D5g 场景四新代提问'),
        noTool,
      );
      expect(newGen.status).toBe('completed');
      expect(dispatch1.calls.length).toBe(3);
      await pollUntil(
        () => readAttemptHolds(dbPath, cid),
        (rows) =>
          rows.some(
            (row) => row.hold.budgetRef === REF && row.hold.settledTokens === USAGE_A.totalTokens,
          ),
        'pre-restart new-gen hold settled',
      ).catch(() => debugDump(dbPath, 'scenario4-newgen-hold'));
      const rowBeforeRestart = readAuthorityRow(dbPath, cid);
      expect(rowBeforeRestart).toMatchObject({
        cancelled: 0,
        cancel_generation: 1,
        input_revision: 5,
      });

      // same-task-hold 恢复窗基底（重启前快照）：abort-respecting 闸在 stop 时经
      // settleAbort 达终态（status 'aborted' + reason merge-preserve：hold 块原样、
      // settledTokens 保持缺席 = 域账仍按 held 计）——先收敛再取快照。
      const substrateBeforeRestart = await pollUntil(
        () =>
          readAttemptRows(dbPath, cid).find(
            (row) => row.attempt_id === heldAttemptBeforeRestart!.attempt_id,
          ),
        (row) => row !== undefined && row.status !== 'dispatching',
        'stopped attempt reaches terminal state (pre-restart)',
      );
      expect(substrateBeforeRestart!.status).toBe('aborted');
      const substrateHoldBefore = JSON.parse(substrateBeforeRestart!.outcome_json!) as {
        runBudget?: RunBudgetHoldJson;
      };
      expect(substrateHoldBefore.runBudget).toBeDefined();
      expect(substrateHoldBefore.runBudget!.settledTokens).toBeUndefined();

      // restart：close host1 → 同 projectPath 重开（全新 host/gateway 实例）。
      await host1.close();
      const dispatch2 = new LeafD5gDispatch();
      dispatch2.reply('叶D5g 场景四重开后轮答案', USAGE_A);
      const host2 = await openHost(projectPath, dispatch2.dispatch, {
        plans: createFileRunBudgetPlanStore(projectPath, (message) => {
          throw new Error(message);
        }),
      });

      // 取消历史持久：重开后 authority 行逐字段与关闭前一致（cancel_generation 保留）。
      expect(readAuthorityRow(dbPath, cid)).toEqual(rowBeforeRestart);

      // 基底跨重开存续：task_id 精确身份 + 终态 status + hold 块逐字段——
      // dialogueHost attemptRunBudget 恢复窗 / resolveSameTaskBudgetRef 消费的正是
      // 这些行的 task_id 精确身份与 outcome_json.runBudget 原域 ref。
      const substrateAfterRestart = readAttemptRows(dbPath, cid).find(
        (row) => row.attempt_id === substrateBeforeRestart!.attempt_id,
      );
      expect(substrateAfterRestart).toBeDefined();
      expect(substrateAfterRestart!.task_id).toBe(substrateBeforeRestart!.task_id);
      expect(substrateAfterRestart!.status).toBe(substrateBeforeRestart!.status);
      const substrateHoldAfter = JSON.parse(substrateAfterRestart!.outcome_json!) as {
        runBudget?: RunBudgetHoldJson;
      };
      expect(substrateHoldAfter.runBudget).toEqual(substrateHoldBefore.runBudget);
      expect(substrateHoldAfter.runBudget!.budgetRef).toBe(REF);

      // 重开 host 上同 session 新 turn 可用：完成 + 新代 live 态 + **继承同一冻结域**
      //（host2 无内存域注入——域连续性来自 durable binding 史 distinct 扫描）。
      const reopened = await host2.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'turn:d5g-s4:u4', '叶D5g 场景四重开后提问'),
        noTool,
      );
      expect(reopened.status).toBe('completed');
      expect(dispatch2.calls.length).toBe(1);
      const rowAfterReopenTurn = readAuthorityRow(dbPath, cid);
      expect(rowAfterReopenTurn).toMatchObject({
        cancelled: 0,
        cancel_generation: 1,
        input_revision: 6,
      });
      expect(rowAfterReopenTurn.basis_epoch).toBeGreaterThan(rowBeforeRestart.basis_epoch); // 自身签发推进
      const reopenedBinding = readBindingRunBudget(dbPath, cid, 'turn:d5g-s4:u4');
      expect(reopenedBinding).toBeDefined();
      expect(reopenedBinding!.budgetRef).toBe(REF);
      expect(reopenedBinding!.ceilingTokens).toBe(265_536 * 3);
      const reopenedHolds = await pollUntil(
        () => readAttemptHolds(dbPath, cid),
        (rows) =>
          rows.filter(
            (row) => row.hold.budgetRef === REF && row.hold.settledTokens === USAGE_A.totalTokens,
          ).length === 2,
        'reopened turn hold settled in inherited domain',
      ).catch(() => {
        debugDump(dbPath, 'scenario4-reopened-hold');
        return readAttemptHolds(dbPath, cid);
      });
      expect(
        reopenedHolds.filter(
          (row) => row.hold.budgetRef === REF && row.hold.settledTokens === USAGE_A.totalTokens,
        ),
      ).toHaveLength(2); // 重启前新代轮 + 重开后轮——同域可信结算
      expect(
        reopenedHolds.filter(
          (row) => row.hold.budgetRef === REF && row.hold.settledTokens === undefined,
        ),
      ).toHaveLength(1); // 被 stop 轮仍 held（跨重开不释放）

      // 诚实限定（§5h.1 边界段）：crash-recovery 的物理重驱触发器（research 恢复
      // 控制面 pause→resume / card-run executor 恢复窗 card-run-executor-absent）
      // 不经普通 dialogue 端口，本 fixture 不伪造——上述 held 行存续断言即其账务
      // 记原域（same-task-hold 恢复窗）所依赖的持久基底；触发器覆盖面见
      // test/researchRecovery / researchReport 族既有套件。
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      await closeFixtureWork(gate, aborter, [inFlight], bodyFailed, 'scenario4');
    }
  }, 120_000);

  it('场景5：原始 holds/facts 保留——被 stop 轮 hold（reservedTokens、无 settledTokens）原样存续；stop 前既有 attempt 行逐字节不变；frozenAuthority 生产形状探测', async () => {
    const projectPath = path.join(root, 'd5g-s5-preserve');
    const dispatch = new LeafD5gDispatch();
    dispatch.reply('叶D5g 场景五轮一答案', USAGE_A);
    dispatch.reply('叶D5g 场景五新代轮答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, {
      plans: finiteStopPlan(projectPath, 'rb-preserve'),
    });
    const sessionId = 'd5g-s5-session';
    const dbPath = dbPathOf(projectPath);

    // 轮一（域外，settled）→ ordinary rb-preserve 显式声明 → 在途轮（域内 held）。
    const turn1 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'turn:d5g-s5:u1', '叶D5g 场景五提问一'),
      noTool,
    );
    expect(turn1.status).toBe('completed');
    const cid = readMappedConversationId(dbPath, projectPath, 'session', sessionId);
    const REF = `run-budget:${cid}:turn:d5g-s5:u2`;
    expect(readBindingRunBudget(dbPath, cid, 'turn:d5g-s5:u1')).toBeUndefined();
    const firstRow = readAttemptRows(dbPath, cid);
    expect(firstRow).toHaveLength(1);
    expect(firstRow[0]!.status).toBe('settled');
    expect(JSON.parse(firstRow[0]!.usage_json!).totalTokens).toBe(USAGE_A.totalTokens);

    const gate = dispatch.gateMarker('【g5g闸五】', {
      model: MODEL_ID,
      text: '叶D5g 场景五晚到结果（本场景永不放行）',
      finishReason: 'stop',
      usage: { ...USAGE_LATE },
    });
    const aborter = new AbortController();
    const inFlight = host.ports.runNativeTurn(
      {
        ...turnInput(
          projectPath,
          sessionId,
          'turn:d5g-s5:u2',
          '叶D5g 场景五提问二【g5g闸五】',
          [],
          aborter.signal,
        ),
        runPlan: { planId: 'rb-preserve' },
      },
      noTool,
    );
    let bodyFailed = false;
    try {
      await awaitPhysicalGate(gate, inFlight, 'scenario5');
      expect(readBindingRunBudget(dbPath, cid, 'turn:d5g-s5:u2')).toMatchObject({
        budgetRef: REF,
        source: 'ordinary-run-plan',
        sourceRef: 'rb-preserve',
        ceilingTokens: REQUEST_NO_CAP * 3,
      });
      expect(
        readAttemptHolds(dbPath, cid).filter(
          (row) => row.hold.budgetRef === REF && row.hold.settledTokens === undefined,
        ),
      ).toHaveLength(1);

      // stop 前全量 attempt 快照（含在途行——闸内派发永不放行，本场景无晚到结果）。
      const snapshotBeforeStop = readAttemptRows(dbPath, cid);
      expect(snapshotBeforeStop).toHaveLength(2);
      const heldAttemptId = snapshotBeforeStop
        .filter((row) => row.outcome_json !== null)
        .map((row) => {
          const hold = (JSON.parse(row.outcome_json!) as { runBudget?: { budgetRef?: string } })
            .runBudget;
          return { attemptId: row.attempt_id, ref: hold?.budgetRef };
        })
        .find((entry) => entry.ref === REF)!.attemptId;

      // stop → 在途轮非完成 → 新代轮完成。
      const rowBeforeStop = readAuthorityRow(dbPath, cid);
      expect(rowBeforeStop).toMatchObject({
        cancelled: 0,
        cancel_generation: 0,
        input_revision: 3,
      });
      const cancel = await host.ports.cancelNativeRun({
        projectPath,
        sessionId,
        reason: 'leafD5g fixture stop (scenario 5)',
      });
      expect(cancel.cancelledConversations).toEqual([cid]);
      const cancelledRow = readAuthorityRow(dbPath, cid);
      expect(cancelledRow).toMatchObject({ cancelled: 1, cancel_generation: 1, input_revision: 4 });
      // §5h.1 冻结：cancel 恒四字段 +1（相对快照）。
      expect(cancelledRow).toEqual({
        cancelled: 1,
        cancel_generation: rowBeforeStop.cancel_generation + 1,
        input_revision: rowBeforeStop.input_revision + 1,
        basis_epoch: rowBeforeStop.basis_epoch + 1,
      });
      aborter.abort();
      expect((await inFlight).status).not.toBe('completed');
      const newGen = await host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'turn:d5g-s5:u3', '叶D5g 场景五新代提问'),
        noTool,
      );
      expect(newGen.status).toBe('completed');
      expect(dispatch.calls.length).toBe(3);

      // 既有 attempt 行保留：stop 前快照中**非在途**行逐字节不变（新行允许追加）。
      // 在途行按 §5h.1 设计走 settleAbort 终态（status 'aborted' + reason merge-
      // preserve）——其 hold 块按合同字段断言原样存续（下方），不把设计内的状态
      // 过渡误当字节违规。
      const stoppedFinal = await pollUntil(
        () => readAttemptRows(dbPath, cid).find((row) => row.attempt_id === heldAttemptId),
        (row) => row !== undefined && row.status !== 'dispatching',
        'stopped attempt reaches terminal state (scenario 5)',
      );
      expect(stoppedFinal!.status).toBe('aborted');
      const after = readAttemptRows(dbPath, cid);
      const afterById = new Map(after.map((row) => [row.attempt_id, row]));
      for (const row of snapshotBeforeStop) {
        if (row.attempt_id === heldAttemptId) continue; // 在途行单独按设计终态断言
        expect(afterById.get(row.attempt_id)).toEqual(row);
      }
      const stoppedBefore = snapshotBeforeStop.find((row) => row.attempt_id === heldAttemptId)!;
      expect(stoppedFinal!.task_id).toBe(stoppedBefore.task_id); // 物理任务身份不变

      // 被 stop 轮的 hold 原样存续：reserved 265_536、无 settledTokens、原域 ref。
      const holdsAfter = readAttemptHolds(dbPath, cid);
      const held = holdsAfter.find((row) => row.attemptId === heldAttemptId);
      if (held === undefined) debugDump(dbPath, 'scenario5-held-missing');
      expect(held).toBeDefined();
      expect(held!.hold.budgetRef).toBe(REF);
      expect(held!.hold.ceilingTokens).toBe(265_536 * 3);
      expect(held!.hold.reservedTokens).toBe(REQUEST_NO_CAP);
      expect(held!.hold.settledTokens).toBeUndefined();
      expect(held!.hold.bound.provenance).toBe('ordinary-responder:leafd5g-fixture');
      // 新代轮在域内可信结算（cancel ≠ 释放 held，两代各自独立落账）。
      expect(
        holdsAfter.filter(
          (row) => row.hold.budgetRef === REF && row.hold.settledTokens === USAGE_A.totalTokens,
        ),
      ).toHaveLength(1);

      // frozenAuthority 生产形状探测（§5h.1 (d)「若在生产 hold 形状中存在则断言」）：
      // 读到的真实形状如实记录——runBudget.ts buildAttemptRunBudgetHoldJson
      // (225-247) 不写该键（parseAttemptRunBudgetHold 50-73 接受但无写入方）。
      const heldRaw = readAttemptRows(dbPath, cid).find((row) => row.attempt_id === heldAttemptId)!;
      const heldOutcome = JSON.parse(heldRaw.outcome_json ?? '{}') as {
        runBudget?: { frozenAuthority?: unknown };
      };
      if (heldOutcome.runBudget?.frozenAuthority !== undefined) {
        // 存在则断言取消出处（取消代 gen=1 的历史印记）。
        const fa = heldOutcome.runBudget.frozenAuthority as { cancelGeneration?: unknown };
        expect(Number(fa.cancelGeneration)).toBe(1);
      } else {
        // 缺席事实如实留痕（报告引用本行输出）。
        console.log(
          '[leafD5g-OBSERVE] scenario5: production hold shape carries NO frozenAuthority key (writer: runBudget.ts buildAttemptRunBudgetHoldJson) — documented absence per contract conditional clause',
        );
      }

      // 终态 authority：新代 live 态 + 取消历史保留。
      const finalRow = readAuthorityRow(dbPath, cid);
      expect(finalRow).toMatchObject({ cancelled: 0, cancel_generation: 1, input_revision: 5 });
      expect(finalRow.basis_epoch).toBeGreaterThan(cancelledRow.basis_epoch); // 单调推进
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      await closeFixtureWork(gate, aborter, [inFlight], bodyFailed, 'scenario5');
    }
  }, 120_000);
});
