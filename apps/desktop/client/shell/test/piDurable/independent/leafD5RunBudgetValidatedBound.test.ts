import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
// ── MR-3 D5 leaf D5-P2-C 独立验证（GLM5.3 独立上下文）：VALIDATED 硬限额资格 +
//    native 硬限额/hold/拒绝合同（§5e.3，2026-10-07）──
//
// 独立复验语义（不修改任何 production 代码；全新独立 fixture，与 d5 族 /
// leafA / leafB / leafG1 / leafG2 / leafD5RunBudgetSettlement /
// leafD5RunBudgetOrdinaryPlan 零文件共享，仅只读参考其 harness 模式）：
//   1. 未注册硬限额 = 估计值拒：plan 声明在场但 carrier.modelHardLimits 缺失 →
//      typed 拒 `run-budget-no-justifiable-request-bound`（错误文本含
//      `catalog estimates are not authority`）；零物理派发；denied 审计行随事务
//      落账（gatewayServices.ts insertDeniedAttempt——inspectable 金额面）。
//   2. VALIDATED 注册（setModelHardLimits trusted 面）→ 派发成功；attempt hold
//      bound 逐字段 {source/provenance/contextWindow/maxOutputTokens/requestAmount}
//      = 180_000 + 32_000 = 212_000；binding boundPolicy={source:
//      'validated-hard-model-limits', version:1}。
//   3. outputCap 精确压 min：maxOutputTokens=5_000 → requestAmount =
//      contextWindow + min(maxOutputTokens, cap) = 185_000；binding 块
//      outputCapTokens=5_000（bound.maxOutputTokens 保持硬限额原值 32_000）。
//   4. 非法注册被忽略：version≠1 / contextWindow=NaN / provenance='' 三变体经
//      setModelHardLimits 后 registry 仍空 → 同 typed 拒（非法登记不进 registry，
//      受影响 provider 目录零重建）。
//   5. 估计时代 era 门：场景 2 完成后（同项目 P）用 better-sqlite3 把该会话 binding
//      行 boundPolicy 改成 {"source":"model-maxima"}（私有 fixture DB 合法——模拟
//      首 pass 估计时代冻结绑定；readable 不改写语义）；同会话 undeclared 新子调用
//      （同 invocationKey attempt 递增 = 新 requestId；§5e.1 单域扫描取到该块）→
//      typed 拒 `run-budget-binding-unsupported`（含 `estimate-era binding
//      (model-maxima)`）；零派发；原行字节不被改写。
//      （简报建议 runNativeTurn 载体；实源两车道共用 executeTurn→resolveTurnRunBudget
//      同一解析序，此处取 one-shot 同族 attempt 递增构形——与 leafD5RunBudgetSettlement
//      S2-increment 同机制，报告注明差异。）
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 不匹配失败——见 leafB / leafG2 头注）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（leafD5 族同形 mock——
// 三导出齐备：路由层只消费 resolveModel，双 handle* 显式响亮拒绝兜底）。
vi.mock('../../../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ apiKeys: [] }),
}));

vi.mock('../../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: async (): Promise<never> => {
    throw new Error(
      'leafD5P2C fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leafD5P2C fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
}));

import type { PiNativeOneShotInput, TextGenerationResponse } from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../../main/runtime/piDurable/modelsGateway';
import type {
  GatewayDispatchCall,
  GatewayModelHardLimits,
} from '../../../main/runtime/piDurable/modelsGateway';
import { parseAttemptRunBudgetHold } from '../../../main/runtime/piDurable/runBudget';

const KEY_ID = 'leafd5p2c-fixture-key';
const MODEL_ID = 'leafd5p2c-fixture-model';
const SOURCE = 'leafd5p2c-material';
const USAGE_A = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;
/** §5e.3 VALIDATED 硬限额（trusted setModelHardLimits 注册 180_000 + 32_000）。 */
const VALIDATED_LIMITS: GatewayModelHardLimits = {
  contextWindow: 180_000,
  maxOutputTokens: 32_000,
  provenance: 'ordinary-responder:leafd5-p2c-fixture',
  version: 1,
};
const REQUEST_AMOUNT_DEFAULT = 212_000; // 180_000 + 32_000（无 outputCap）
const PLAN_ID = 'plan-v';
const PLAN_CEILING = 300_000;

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leafd5p2c-'));
const openedHosts: ClosureDialogueHost[] = [];

type PlanStore = { resolve(planId: string): { readonly ceilingTokens: number } | undefined };

const planStore: PlanStore = {
  resolve: (planId) => (planId === PLAN_ID ? { ceilingTokens: PLAN_CEILING } : undefined),
};

async function openHost(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
  extra: { runBudgetPlans?: PlanStore; hardLimits?: GatewayModelHardLimits | null } = {},
): Promise<ClosureDialogueHost> {
  // §5e.3：fixture 的 VALIDATED 硬限额登记（setModelHardLimits trusted 面）；
  // hardLimits: null = 刻意不注册（场景 1/4：估计值资格 / standalone 验证）。
  const limits = extra.hardLimits === undefined ? VALIDATED_LIMITS : extra.hardLimits;
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  if (limits !== null) gateway.setModelHardLimits(KEY_ID, MODEL_ID, limits);
  const host = await openClosureDialogueHost({
    resolveExternalModel: (ref) =>
      ({
        ...ref,
        protocol: 'openai-compatible',
      }) as import('@closure/shared-contracts').ResolvedModel,
    projectPath,
    gateway,
    ...(extra.runBudgetPlans !== undefined ? { runBudgetPlans: extra.runBudgetPlans } : {}),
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
    // Windows 并发负载下 EPERM：尽力清理（piDurableFixture.rmBestEffort 同款语义）。
  }
});

// ══ 独立 dispatch fixture：脚本响应器耗尽即响亮拒绝后续派发 ══

type LeafD5P2CResponder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class LeafD5P2CDispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: LeafD5P2CResponder[] = [];

  reply(
    text: string,
    usage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined,
  ): void {
    this.responders.push(async () => ({
      model: MODEL_ID,
      text,
      finishReason: 'stop' as const,
      ...(usage !== undefined ? { usage: { ...usage } } : {}),
    }));
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `leafD5P2C fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

// ══ 载荷构造（one-shot 车道）══

function oneShot(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> & { invocationKey?: string } = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: SOURCE,
    invocationKey: 'leafd5p2c-default-key',
    attempt: 1,
    systemPrompt: '叶D5-P2-C 独立验证系统前缀',
    userContent,
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    ...overrides,
  };
}

// ══ DB 观察面（第二连接；场景 5 经简报授权做私有 fixture UPDATE）══

function dbPathOf(projectPath: string): string {
  return path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
}

function withDb<T>(dbPath: string, fn: (db: Database.Database) => T): T {
  const db = new Database(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function readRows<T>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  return withDb(dbPath, (db) => db.prepare(sql).all(...params) as T[]);
}

function readCount(dbPath: string, sql: string, ...params: unknown[]): number {
  return withDb(dbPath, (db) => {
    const row = db.prepare(sql).get(...params) as { n: number } | undefined;
    return row?.n ?? 0;
  });
}

function readOneshotConversationId(dbPath: string, invocationKey: string): string {
  const rows = readRows<{ conversation_id: string }>(
    dbPath,
    `SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = 'oneshot' AND business_id = ?`,
    `oneshot:${SOURCE}:${invocationKey}`,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.conversation_id;
}

function readLastAttempt(
  dbPath: string,
  conversationId: string,
): { status: string; task_id: string; outcome_json: string | null; denial_reason: string | null } {
  const rows = readRows<{
    status: string;
    task_id: string;
    outcome_json: string | null;
    denial_reason: string | null;
  }>(
    dbPath,
    `SELECT status, task_id, outcome_json, denial_reason FROM closure_pi_attempts
     WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1`,
    conversationId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

function readBindingJsonText(dbPath: string, conversationId: string, requestId: string): string {
  const rows = readRows<{ binding_json: string }>(
    dbPath,
    `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?`,
    conversationId,
    requestId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.binding_json;
}

/** 场景 5：把某 binding 行 boundPolicy 造成首 pass 估计时代形状（readable 双时代
 * 语义的私有 fixture 写——模拟 model-maxima 冻结绑定；返回改后原文供字节保持断言）。 */
function rewriteBoundPolicyToModelMaxima(
  dbPath: string,
  conversationId: string,
  requestId: string,
): string {
  return withDb(dbPath, (db) => {
    db.prepare(
      `UPDATE closure_pi_bindings
       SET binding_json = json_set(binding_json, '$.runBudget.boundPolicy', json('{"source":"model-maxima"}'))
       WHERE conversation_id = ? AND request_id = ?`,
    ).run(conversationId, requestId);
    const row = db
      .prepare(
        `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?`,
      )
      .get(conversationId, requestId) as { binding_json: string };
    expect(row, 'boundPolicy 重写后行仍在').toBeDefined();
    return row.binding_json;
  });
}

/** 捕获 one-shot typed 拒绝的完整错误文本（wrapper 前缀 `pi one-shot: unanswered: …`
 * 不确定——按子串断言，不绑死包装形状）。 */
async function captureRejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('leafD5P2C fixture: expected typed rejection but the call resolved');
}

// ══════════ 场景 1–5 ══════════

describe('Native reservation estimates are observational', () => {
  const projectP = path.join(root, 'leafd5p2c-validated');
  const scenario2Key = 'leafd5p2c-doc-2:rev1';
  it('generates without a justifiable reservation and records the uncertainty', async () => {
    const projectPath = path.join(root, 'unregistered-observation'),
      dispatch = new LeafD5P2CDispatch();
    dispatch.reply('Unbounded observation is not refused.', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, {
      runBudgetPlans: planStore,
      hardLimits: null,
    });
    const result = await host.ports.runNativeOneShot(
      oneShot(projectPath, 'Actual request', {
        invocationKey: 'no-bound',
        runPlan: { planId: PLAN_ID },
      }),
    );
    expect(result.content).toBe('Unbounded observation is not refused.');
    expect(dispatch.calls).toHaveLength(1);
    const rows = readRows<{ status: string; outcome_json: string }>(
      dbPathOf(projectPath),
      'SELECT status,outcome_json FROM closure_pi_attempts',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('settled');
    expect(JSON.parse(rows[0].outcome_json)).toMatchObject({
      runBudgetObservation: { reason: 'request-bound-unavailable' },
    });
    expect(JSON.parse(rows[0].outcome_json).runBudget).toBeUndefined();
  });
  it('场景 2：VALIDATED 注册 → 派发成功 + hold.bound 逐字段冻结 + binding boundPolicy version:1', async () => {
    const dispatch = new LeafD5P2CDispatch();
    dispatch.reply('叶D5P2C validated 单发答案', USAGE_A);
    const host = await openHost(projectP, dispatch.dispatch, { runBudgetPlans: planStore });

    const result = await host.ports.runNativeOneShot(
      oneShot(projectP, '叶D5P2C validated 载荷', {
        invocationKey: scenario2Key,
        runPlan: { planId: PLAN_ID },
      }),
    );
    expect(dispatch.calls.length).toBe(1);
    expect(result.replayed).toBe(false);
    expect(result.content).toBe('叶D5P2C validated 单发答案');

    const dbPath = dbPathOf(projectP);
    const conversationId = readOneshotConversationId(dbPath, scenario2Key);
    const requestId = `oneshot:${SOURCE}:${scenario2Key}#1`;
    const budgetRef = `run-budget:${conversationId}:${requestId}`;

    // attempt 持久 hold：bound 逐字段（§5e.3 五字段恰等——requestAmount =
    // contextWindow + maxOutputTokens，无 outputCap）。
    const attempt = readLastAttempt(dbPath, conversationId);
    expect(attempt.status).toBe('settled');
    const outcome = JSON.parse(attempt.outcome_json!) as Record<string, unknown>;
    const hold = outcome.runBudget as Record<string, unknown> | undefined;
    expect(hold, 'hold 嵌套于 outcome_json.runBudget（§5d.3 形状）').toBeDefined();
    expect(hold!.budgetRef).toBe(budgetRef);
    expect(hold!.ceilingTokens).toBe(PLAN_CEILING);
    expect(hold!.reservedTokens).toBe(REQUEST_AMOUNT_DEFAULT);
    expect(hold!.bound).toEqual({
      source: 'validated-hard-model-limits',
      provenance: 'ordinary-responder:leafd5-p2c-fixture',
      contextWindow: 180_000,
      maxOutputTokens: 32_000,
      requestAmount: REQUEST_AMOUNT_DEFAULT,
    });
    // 生产解析器回读（回归防护：leafD5-Budget-A 缺陷#3 家族）。
    expect(parseAttemptRunBudgetHold(outcome.runBudget)).toBeDefined();

    // 冻结绑定块：boundPolicy 逐字段 + 无 outputCapTokens（场景 3 对照）。
    const binding = JSON.parse(readBindingJsonText(dbPath, conversationId, requestId)) as Record<
      string,
      unknown
    >;
    expect(binding.runBudget).toMatchObject({
      budgetRef,
      version: 1,
      unit: 'total-tokens',
      ceilingTokens: PLAN_CEILING,
      source: 'ordinary-run-plan',
      sourceRef: PLAN_ID,
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    });
    expect((binding.runBudget as Record<string, unknown>).outputCapTokens).toBeUndefined();
  }, 120_000);

  it('场景 3：outputCap 精确压 min——maxOutputTokens=5_000 → requestAmount=185_000；binding outputCapTokens=5_000', async () => {
    const projectPath = path.join(root, 'leafd5p2c-outputcap');
    const dispatch = new LeafD5P2CDispatch();
    dispatch.reply('叶D5P2C outputCap 单发答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, { runBudgetPlans: planStore });

    const key = 'leafd5p2c-doc-3:rev1';
    const result = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5P2C outputCap 载荷', {
        invocationKey: key,
        runPlan: { planId: PLAN_ID },
        maxOutputTokens: 5_000,
      }),
    );
    expect(result.replayed).toBe(false);
    expect(dispatch.calls.length).toBe(1);

    const dbPath = dbPathOf(projectPath);
    const conversationId = readOneshotConversationId(dbPath, key);
    const requestId = `oneshot:${SOURCE}:${key}#1`;

    // requestAmount = 180_000 + min(32_000, 5_000) = 185_000；bound.maxOutputTokens
    // 保持硬限额原值（cap 只进 effectiveCap，不改写登记值）。
    const attempt = readLastAttempt(dbPath, conversationId);
    expect(attempt.status).toBe('settled');
    const hold = (JSON.parse(attempt.outcome_json!) as Record<string, unknown>).runBudget as Record<
      string,
      unknown
    >;
    expect(hold.reservedTokens).toBe(185_000);
    expect(hold.bound).toEqual({
      source: 'validated-hard-model-limits',
      provenance: 'ordinary-responder:leafd5-p2c-fixture',
      contextWindow: 180_000,
      maxOutputTokens: 32_000,
      requestAmount: 185_000,
    });

    const binding = JSON.parse(readBindingJsonText(dbPath, conversationId, requestId)) as Record<
      string,
      unknown
    >;
    const block = binding.runBudget as Record<string, unknown>;
    expect(block.outputCapTokens).toBe(5_000);
    expect(block.boundPolicy).toEqual({ source: 'validated-hard-model-limits', version: 1 });
  }, 120_000);

  it('ignored invalid limit registrations do not deny valid generation', async () => {
    const projectPath = path.join(root, 'invalid-observation'),
      dispatch = new LeafD5P2CDispatch();
    dispatch.reply('Still delivered.', USAGE_A);
    const gateway = createGatewayModels({ gatewayDispatch: dispatch.dispatch });
    for (const limits of [
      { ...VALIDATED_LIMITS, version: 2 },
      { ...VALIDATED_LIMITS, contextWindow: Number.NaN },
      { ...VALIDATED_LIMITS, provenance: '' },
    ])
      gateway.setModelHardLimits(KEY_ID, MODEL_ID, limits as GatewayModelHardLimits);
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      runBudgetPlans: planStore,
      resolveExternalModel: (ref) =>
        ({
          ...ref,
          protocol: 'openai-compatible',
        }) as import('@closure/shared-contracts').ResolvedModel,
    });
    openedHosts.push(host);
    expect(
      (
        await host.ports.runNativeOneShot(
          oneShot(projectPath, 'Actual request', {
            invocationKey: 'invalid-bound',
            runPlan: { planId: PLAN_ID },
          }),
        )
      ).content,
    ).toBe('Still delivered.');
    expect(dispatch.calls).toHaveLength(1);
  });
  it('retains estimate-era history while allowing a later request', async () => {
    const dispatch = new LeafD5P2CDispatch();
    dispatch.reply('Later request delivered.', USAGE_A);
    const host = await openHost(projectP, dispatch.dispatch, { runBudgetPlans: planStore });
    const dbPath = dbPathOf(projectP),
      cid = readOneshotConversationId(dbPath, scenario2Key),
      requestId = `oneshot:${SOURCE}:${scenario2Key}#1`;
    const original = rewriteBoundPolicyToModelMaxima(dbPath, cid, requestId);
    expect(
      (
        await host.ports.runNativeOneShot(
          oneShot(projectP, 'Later request', { invocationKey: scenario2Key, attempt: 2 }),
        )
      ).content,
    ).toBe('Later request delivered.');
    expect(dispatch.calls).toHaveLength(1);
    expect(readBindingJsonText(dbPath, cid, requestId)).toBe(original);
  });
});
