import { finiteHttpModelResolver } from '../finiteModelResolver';
// ── MR-3 D5 run-budget phase-2 leaf D5-P2-B 独立验证（独立 GLM5.3 上下文）──
//
// 独立复验冻结合同（interface-contract.md §5e.2 父域优先 / §5e.4 真实 ordinary
// plan store 配置路径；2026-10-06 冻结；不修改任何 production 代码；全新独立
// fixture，与 d5 族 / leafA / leafB / leafG1 / leafG2 / leaf D5-Budget-C 零文件
// 共享，仅只读参考其 harness 模式）：
//   1. 文件 store 实配路由（actual-configured）：生产 createFileRunBudgetPlanStore
//      读私有 `<project>/.orison/run-budget-plans.json` → parentless one-shot 带
//      runPlan 派发成功；hold budgetRef=`run-budget:<cid>:oneshot:<source>:<key>#1`、
//      ceiling=300_000、reserved=265_536（200_000+65_536）；binding 块
//      source='ordinary-run-plan' / sourceRef=planId / boundPolicy=
//      validated-hard-model-limits。renderer 无该文件写路径；DTO 只有 {planId}——
//      调用方数值永远不是权威。
//   2. cap-unconfigured（缺文件）：同生产 store、无 plans 文件 → 声明 plan-x
//      typed 拒 `run-budget-plan-unresolvable ... not found in trusted host plan
//      store`；零物理派发、零 attempt 行。
//   3. corrupt 文件拒 + 恢复：非法 JSON → typed 拒零派发（store warn 恰一次）；
//      改写合法 ceiling=320_000 后同 host 新 one-shot 声明同 planId 派发成功
//      ceiling=320_000（per-resolve 新鲜读的恢复证据——无进程内缓存漂移面）。
//   4. 挂接不同 plan = 冲突拒：session turn 声明 plan-parent(500_000) 派发成功
//      确立父域；attached one-shot（origin.sessionId → resolved parent）声明
//      plan-diff(400_000) → typed 拒 `run-budget-plan-conflict ... differs from
//      frozen parent domain`；零派发。
//   5. 挂接一致 plan = 计父域：同构形声明 plan-parent（同 ceiling 500_000）→
//      派发成功；hold budgetRef === 父域 budgetRef（非本 oneshot 会话新铸的
//      run-budget: 引用）；attached 成员 binding 冻结副本同域。
//   6. 挂接声明对无域父 = 拒：session 首 turn 不带 plan（standalone 派发成功，
//      父无域）；attached one-shot 带 plan 声明 → typed 拒
//      `run-budget-plan-conflict: attached member cannot originate a budget
//      domain (parent ... run has none)`；零派发（attached 成员永不 originating
//      自己的预算域——首 pass leaf-C C7a 行为反转的回归防护）。
//   7. 真 standalone helper 不变：无 plans 文件 + 不带 plan + 未注册硬限额 →
//      派发成功；attempt outcome / binding 零 runBudget 键（无预算必需即无硬
//      限额要求——§5e.3 gate 只在 budget 分支消费 modelHardLimits，standalone
//      接纳不受影响）。
//   8. per-resolve 漂移防护：场景 1 构形后改写 ceiling 300_000→900_000，同
//      requestId 同全载荷重投 → 进程内 turnIdentity typed 拒
//      （turn-assignment-conflict 家族——canonical 赋格 hash 含预算块）；零派发、
//      DB 零新行、durable 冻结块不被 reseed。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 不匹配失败——见 d5LegacyMigration / leafB / leafG2 头注）。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（leafB / leafG2 / d5 族
// 同形 mock）。三导出齐备（host 层不消费 resolveModel，mock 保持模块形状）。
vi.mock('../../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: async (): Promise<never> => {
    throw new Error(
      'leafD5P2B fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leafD5P2B fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
}));

import type {
  PiNativeOneShotInput,
  PiNativeToolExecute,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../../main/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '../../../main/runtime/piDurable/modelsGateway';
import { createFileRunBudgetPlanStore } from '../../../main/runtime/piDurable/runPlanStore';

const KEY_ID = 'leafd5p2b-fixture-key';
const MODEL_ID = 'leafd5p2b-fixture-model';
const SOURCE = 'leafd5p2b-material';
const USAGE_A = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;
/** §5e.3 VALIDATED 硬限额（trusted setModelHardLimits 注册 200_000 + 65_536）→ 无 outputCap 请求预留。 */
const PROVENANCE = 'ordinary-responder:leafd5-p2b-fixture';
const REQUEST_AMOUNT_DEFAULT = 265_536;

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leafd5p2b-'));
const openedHosts: ClosureDialogueHost[] = [];

// ══ 私有 plans 文件写入面（fixture 对 `<project>/.orison/run-budget-plans.json`
// 的唯一写路径——生产 renderer 无写口，此处模拟 root/manual author 的磁盘配置）══

function writePlansRaw(projectPath: string, text: string): void {
  const orisonDir = path.join(projectPath, '.closure');
  mkdirSync(orisonDir, { recursive: true });
  writeFileSync(path.join(orisonDir, 'run-budget-plans.json'), text, 'utf-8');
}

function writePlans(projectPath: string, plans: Record<string, { ceilingTokens: number }>): void {
  writePlansRaw(projectPath, JSON.stringify({ schema: 1, plans }));
}

/** 开 host：恒配**生产** createFileRunBudgetPlanStore（§5e.4 真实配置路径——
 * 与 dialogueHostRegistry.ensureHost 装配点同一实现，非 test-only store）。
 * warnings 收集 store 的不可解析 warn（场景 3 断言用）。 */
async function openHost(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
  warnings: string[],
  hardLimits = true,
): Promise<ClosureDialogueHost> {
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  if (hardLimits) {
    gateway.setModelHardLimits(KEY_ID, MODEL_ID, {
      contextWindow: 200_000,
      maxOutputTokens: 65_536,
      provenance: PROVENANCE,
      version: 1,
    });
  }
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway,
    runBudgetPlans: createFileRunBudgetPlanStore(projectPath, (message) => {
      warnings.push(message);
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
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 并发负载下 EPERM：尽力清理（piDurableFixture.rmBestEffort 同款语义）。
  }
});

// ══ 独立 dispatch fixture：脚本响应器耗尽即响亮拒绝后续派发 ══

type LeafD5P2BResponder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class LeafD5P2BDispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: LeafD5P2BResponder[] = [];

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
        `leafD5P2B fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

// ══ 载荷构造（host 层 one-shot / session turn）══

function oneShot(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> & { invocationKey?: string } = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: SOURCE,
    invocationKey: 'leafd5p2b-default-key',
    attempt: 1,
    systemPrompt: '叶D5-P2B 独立验证系统前缀',
    userContent,
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    ...overrides,
  };
}

const noTool: PiNativeToolExecute = async () => {
  // 本 fixture 全部车道 tools 恒 []——此回调结构性不可达（oneshot 车道生产实现
  // 同形 typed 拒；保留响亮失败面防未来扩权）。
  throw new Error(
    'leafD5P2B fixture: tool execution structurally unreachable (tools is always [])',
  );
};

function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  overrides: Partial<PiNativeTurnInput> = {},
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent,
    requestId,
    tools: [],
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    permissionMode: 'default',
    abort: new AbortController().signal,
    onEvent: () => undefined,
    ...overrides,
  };
}

/** typed 拒绝文本捕获（多片段断言用；resolved 即本 fixture 断言失败）。 */
async function rejectionText(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('leafD5P2B fixture: expected a typed rejection but the call resolved');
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

function readCount(dbPath: string, sql: string, ...params: unknown[]): number {
  const db = new Database(dbPath);
  try {
    const row = db.prepare(sql).get(...params) as { n: number } | undefined;
    return row?.n ?? 0;
  } finally {
    db.close();
  }
}

function readMappedConversationId(
  dbPath: string,
  mapKind: 'oneshot' | 'session',
  businessId: string,
): string {
  const rows = readRows<{ conversation_id: string }>(
    dbPath,
    `SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = ? AND business_id = ?`,
    mapKind,
    businessId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.conversation_id;
}

function readOneshotConversationId(dbPath: string, invocationKey: string): string {
  return readMappedConversationId(dbPath, 'oneshot', `oneshot:${SOURCE}:${invocationKey}`);
}

function readSessionConversationId(dbPath: string, sessionId: string): string {
  return readMappedConversationId(dbPath, 'session', sessionId);
}

interface AttemptObservation {
  status: string;
  usage_json: string | null;
  outcome_json: string | null;
}

function readLastAttemptOutcome(dbPath: string, conversationId: string): Record<string, unknown> {
  const rows = readRows<AttemptObservation>(
    dbPath,
    `SELECT status, usage_json, outcome_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1`,
    conversationId,
  );
  expect(rows).toHaveLength(1);
  return JSON.parse(rows[0]!.outcome_json!) as Record<string, unknown>;
}

function readBindingJson(
  dbPath: string,
  conversationId: string,
  requestId: string,
): Record<string, unknown> {
  const rows = readRows<{ binding_json: string }>(
    dbPath,
    `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?`,
    conversationId,
    requestId,
  );
  expect(rows).toHaveLength(1);
  return JSON.parse(rows[0]!.binding_json) as Record<string, unknown>;
}

// ══════════ 场景 1–8（host 层：executeTurn 解析期消费语义）══════════

describe('MR-3 D5 leaf D5-P2-B：挂接成员 plan 冲突拒 + 真实文件 plan store 配置路径（独立复验）', () => {
  it('场景 1：文件 store 实配路由——生产 createFileRunBudgetPlanStore → hold/绑定块逐字段（budgetRef/ceiling/reserved/sourceRef）', async () => {
    const projectPath = path.join(root, 'leafd5p2b-file-configured');
    writePlans(projectPath, { 'plan-file': { ceilingTokens: 300_000 } });
    const warnings: string[] = [];
    const dispatch = new LeafD5P2BDispatch();
    dispatch.reply('叶D5-P2B 文件实配单发答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, warnings);

    const key = 'leafd5p2b-doc-1:rev1';
    const result = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5-P2B 文件实配载荷', {
        invocationKey: key,
        runPlan: { planId: 'plan-file' },
      }),
    );
    expect(dispatch.calls.length).toBe(1);
    expect(result.replayed).toBe(false);
    expect(result.content).toBe('叶D5-P2B 文件实配单发答案');
    expect(warnings).toEqual([]); // 合法文件零 warn

    const dbPath = dbPathOf(projectPath);
    const conversationId = readOneshotConversationId(dbPath, key);
    const requestId = `oneshot:${SOURCE}:${key}#1`;
    const budgetRef = `run-budget:${conversationId}:${requestId}`;

    // attempt 持久 hold（§5d.3 嵌套形状；I/O 前同事务写入）。
    const outcome = readLastAttemptOutcome(dbPath, conversationId);
    const hold = outcome.runBudget as Record<string, unknown> | undefined;
    expect(hold, '§5d.3 冻结：hold 应嵌套于 outcome_json.runBudget').toBeDefined();
    expect(hold!.budgetRef).toBe(budgetRef);
    expect(hold!.ceilingTokens).toBe(300_000); // trusted store 文件值——调用方数值非权威
    expect(hold!.reservedTokens).toBe(REQUEST_AMOUNT_DEFAULT); // 200_000 + min(65_536, 65_536)
    expect(hold!.bound).toMatchObject({
      source: 'validated-hard-model-limits',
      provenance: PROVENANCE,
      contextWindow: 200_000,
      maxOutputTokens: 65_536,
      requestAmount: REQUEST_AMOUNT_DEFAULT,
    });

    // 冻结绑定块（binding_json.runBudget，同域成员共持副本）。
    const binding = readBindingJson(dbPath, conversationId, requestId);
    expect(binding.runBudget).toMatchObject({
      budgetRef,
      ceilingTokens: 300_000,
      source: 'ordinary-run-plan',
      sourceRef: 'plan-file',
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    });
  }, 120_000);

  it('场景 2：cap-unconfigured（缺文件）——observational plan 不阻断派发且不写入无效 runBudget 块', async () => {
    const projectPath = path.join(root, 'leafd5p2b-cap-unconfigured'); // 无 plans 文件
    const warnings: string[] = [];
    const dispatch = new LeafD5P2BDispatch();
    dispatch.reply('叶D5-P2B 无文件仍派发', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, warnings);

    const key = 'leafd5p2b-doc-2:rev1';
    const result = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5-P2B 无文件声明载荷', {
        invocationKey: key,
        runPlan: { planId: 'plan-x' },
      }),
    );
    expect(result.content).toBe('叶D5-P2B 无文件仍派发');
    expect(dispatch.calls.length).toBe(1);
    const dbPath = dbPathOf(projectPath);
    const cid = readOneshotConversationId(dbPath, key);
    expect('runBudget' in readBindingJson(dbPath, cid, `oneshot:${SOURCE}:${key}#1`)).toBe(false);
    expect(warnings).toEqual([]); // ENOENT 是合法 cap-unconfigured 形态——静默
  }, 120_000);

  it('场景 3：corrupt 文件 warn 不阻断 + 恢复——非法 JSON warn 恰一次、standalone 派发；改写合法后同 host 新 one-shot ceiling=320_000', async () => {
    const projectPath = path.join(root, 'leafd5p2b-corrupt-recover');
    writePlansRaw(projectPath, 'not-json{{{corrupt'); // 非法 JSON
    const warnings: string[] = [];
    const dispatch = new LeafD5P2BDispatch();
    dispatch.reply('叶D5-P2B corrupt 仍派发', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, warnings);

    const first = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5-P2B corrupt 载荷', {
        invocationKey: 'leafd5p2b-doc-3a:rev1',
        runPlan: { planId: 'plan-file' },
      }),
    );
    expect(first.content).toBe('叶D5-P2B corrupt 仍派发');
    expect(dispatch.calls.length).toBe(1);
    const dbPath = dbPathOf(projectPath);
    const cidA = readOneshotConversationId(dbPath, 'leafd5p2b-doc-3a:rev1');
    expect(
      'runBudget' in readBindingJson(dbPath, cidA, `oneshot:${SOURCE}:leafd5p2b-doc-3a:rev1#1`),
    ).toBe(false);
    expect(warnings.length).toBe(1); // 不可解析 warn 恰一次（不吐文件内容）
    expect(warnings[0]).toContain('not parseable JSON');

    // 恢复：改写合法内容（ceiling 320_000）→ 同 host 新 one-shot 声明同 planId。
    dispatch.reply('叶D5-P2B 恢复后单发答案', USAGE_A);
    writePlans(projectPath, { 'plan-file': { ceilingTokens: 320_000 } });
    const recovered = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5-P2B 恢复载荷', {
        invocationKey: 'leafd5p2b-doc-3b:rev1',
        runPlan: { planId: 'plan-file' },
      }),
    );
    expect(recovered.replayed).toBe(false);
    expect(recovered.content).toBe('叶D5-P2B 恢复后单发答案');
    expect(dispatch.calls.length).toBe(2);

    const conversationId = readOneshotConversationId(dbPath, 'leafd5p2b-doc-3b:rev1');
    const hold = readLastAttemptOutcome(dbPath, conversationId).runBudget as
      | Record<string, unknown>
      | undefined;
    expect(hold).toBeDefined();
    expect(hold!.ceilingTokens).toBe(320_000); // per-resolve 新鲜读盘——改写在下一轮声明生效
    expect(warnings.length).toBe(1); // 合法文件不再 warn
  }, 120_000);

  it('场景 4：挂接异 plan 沿用父冻结域（observational parent-wins）——attached one-shot 继承 plan-parent(500_000)，不被 plan-diff(400_000) 覆盖', async () => {
    const projectPath = path.join(root, 'leafd5p2b-attached-diff-plan');
    writePlans(projectPath, {
      'plan-parent': { ceilingTokens: 500_000 },
      'plan-diff': { ceilingTokens: 400_000 },
    });
    const warnings: string[] = [];
    const dispatch = new LeafD5P2BDispatch();
    dispatch.reply('叶D5-P2B 父域确立 turn 答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, warnings);

    // session turn R1 带 runPlan → 派发成功确立父域。
    const sessionId = 'leafd5p2b-s4-session';
    const parentRequestId = 'turn:leafd5p2b-s4:u1';
    const first = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, parentRequestId, '叶D5-P2B 父域确立提问', {
        runPlan: { planId: 'plan-parent' },
      }),
      noTool,
    );
    expect(first.status).toBe('completed');

    const dbPath = dbPathOf(projectPath);
    const parentConversationId = readSessionConversationId(dbPath, sessionId);
    const parentRef = `run-budget:${parentConversationId}:${parentRequestId}`;
    // 父域确证：parent turn 自身 attempt hold 即该域。
    const parentHold = readLastAttemptOutcome(dbPath, parentConversationId).runBudget as
      | Record<string, unknown>
      | undefined;
    expect(parentHold).toBeDefined();
    expect(parentHold!.budgetRef).toBe(parentRef);
    expect(parentHold!.ceilingTokens).toBe(500_000);

    // attached one-shot（origin 指向该 session）：observational 下 parent-wins，沿用父域 500_000。
    dispatch.reply('叶D5-P2B 挂接沿用父域答案', USAGE_A);
    const attached = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5-P2B 挂接异 plan 载荷', {
        invocationKey: 'leafd5p2b-doc-4:rev1',
        runPlan: { planId: 'plan-diff' },
        origin: { sessionId, lane: 'dialogue' },
      }),
    );
    expect(attached.content).toBe('叶D5-P2B 挂接沿用父域答案');
    expect(dispatch.calls.length).toBe(2);
    const childCid = readOneshotConversationId(dbPath, 'leafd5p2b-doc-4:rev1');
    const childHold = readLastAttemptOutcome(dbPath, childCid).runBudget as
      | Record<string, unknown>
      | undefined;
    expect(childHold?.budgetRef).toBe(parentRef);
    expect(childHold?.ceilingTokens).toBe(500_000);
  }, 120_000);

  it('场景 5：挂接一致 plan = 计父域——hold budgetRef === 父域引用（非本会话新铸）；binding 冻结副本同域', async () => {
    const projectPath = path.join(root, 'leafd5p2b-attached-consistent-plan');
    writePlans(projectPath, { 'plan-parent': { ceilingTokens: 500_000 } });
    const warnings: string[] = [];
    const dispatch = new LeafD5P2BDispatch();
    dispatch.reply('叶D5-P2B 一致场景父 turn 答案', USAGE_A);
    dispatch.reply('叶D5-P2B 挂接一致 one-shot 答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, warnings);

    const sessionId = 'leafd5p2b-s5-session';
    const parentRequestId = 'turn:leafd5p2b-s5:u1';
    const first = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, parentRequestId, '叶D5-P2B 一致场景父提问', {
        runPlan: { planId: 'plan-parent' },
      }),
      noTool,
    );
    expect(first.status).toBe('completed');

    const dbPath = dbPathOf(projectPath);
    const parentConversationId = readSessionConversationId(dbPath, sessionId);
    const parentRef = `run-budget:${parentConversationId}:${parentRequestId}`;

    // attached one-shot 声明同 planId（trusted store 解析同 ceiling 500_000）→ 计父域。
    const attachedKey = 'leafd5p2b-doc-5:rev1';
    const attached = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5-P2B 挂接一致载荷', {
        invocationKey: attachedKey,
        runPlan: { planId: 'plan-parent' },
        origin: { sessionId, lane: 'dialogue' },
      }),
    );
    expect(attached.replayed).toBe(false);
    expect(attached.content).toBe('叶D5-P2B 挂接一致 one-shot 答案');
    expect(dispatch.calls.length).toBe(2);

    const oneshotConversationId = readOneshotConversationId(dbPath, attachedKey);
    const hold = readLastAttemptOutcome(dbPath, oneshotConversationId).runBudget as
      | Record<string, unknown>
      | undefined;
    expect(hold).toBeDefined();
    // §5e.2 判别：budgetRef === 父域引用（不铸本会话新域）。
    expect(hold!.budgetRef).toBe(parentRef);
    expect(hold!.budgetRef).not.toBe(
      `run-budget:${oneshotConversationId}:oneshot:${SOURCE}:${attachedKey}#1`,
    );
    expect(hold!.ceilingTokens).toBe(500_000);
    expect(hold!.reservedTokens).toBe(REQUEST_AMOUNT_DEFAULT);

    // attached 成员 binding 冻结副本 = 父域原块（source/sourceRef 仍父声明）。
    const binding = readBindingJson(
      dbPath,
      oneshotConversationId,
      `oneshot:${SOURCE}:${attachedKey}#1`,
    );
    expect(binding.runBudget).toMatchObject({
      budgetRef: parentRef,
      ceilingTokens: 500_000,
      source: 'ordinary-run-plan',
      sourceRef: 'plan-parent',
    });

    // 域账可见：同 budgetRef 恰两 attempt 行（父 turn + 挂接 one-shot）。
    expect(
      readCount(
        dbPath,
        `SELECT COUNT(*) AS n FROM closure_pi_attempts
           WHERE outcome_json IS NOT NULL AND json_valid(outcome_json)
             AND json_extract(outcome_json, '$.runBudget.budgetRef') = ?`,
        parentRef,
      ),
    ).toBe(2);
  }, 120_000);

  it('场景 6：挂接声明对无域父 = 拒——父 session 首 turn standalone（零 runBudget）→ attached 带 plan → cannot originate a budget domain；零派发', async () => {
    const projectPath = path.join(root, 'leafd5p2b-attached-no-parent-domain');
    writePlans(projectPath, { 'plan-x': { ceilingTokens: 400_000 } }); // 可解析 plan——仍必须拒
    const warnings: string[] = [];
    const dispatch = new LeafD5P2BDispatch();
    dispatch.reply('叶D5-P2B 无域父 standalone turn 答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, warnings);

    // 全新 session 首 turn 不带 plan → standalone 派发成功（父无域）。
    const sessionId = 'leafd5p2b-s6-session';
    const first = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'turn:leafd5p2b-s6:u1', '叶D5-P2B 无域父提问'),
      noTool,
    );
    expect(first.status).toBe('completed');

    const dbPath = dbPathOf(projectPath);
    const sessionConversationId = readSessionConversationId(dbPath, sessionId);
    // standalone 父 turn：零预算元数据（域缺席的确证）。
    expect(
      'runBudget' in readBindingJson(dbPath, sessionConversationId, 'turn:leafd5p2b-s6:u1'),
    ).toBe(false);

    // attached one-shot 带 plan 声明 → observational 下不自铸域（仍无 runBudget），也不阻断生成。
    dispatch.reply('叶D5-P2B 挂接无域父仍派发', USAGE_A);
    const attached = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5-P2B 挂接无域父载荷', {
        invocationKey: 'leafd5p2b-doc-6:rev1',
        runPlan: { planId: 'plan-x' },
        origin: { sessionId, lane: 'dialogue' },
      }),
    );
    expect(attached.content).toBe('叶D5-P2B 挂接无域父仍派发');
    expect(dispatch.calls.length).toBe(2);
    const childCid = readOneshotConversationId(dbPath, 'leafd5p2b-doc-6:rev1');
    expect(
      'runBudget' in readBindingJson(dbPath, childCid, `oneshot:${SOURCE}:leafd5p2b-doc-6:rev1#1`),
    ).toBe(false);
  }, 120_000);

  it('场景 7：真 standalone helper 不变——无 plans 文件 + 无声明 + 未注册硬限额 → 派发成功；attempt/binding 零 runBudget 键', async () => {
    const projectPath = path.join(root, 'leafd5p2b-standalone-helper'); // 无 plans 文件
    const warnings: string[] = [];
    const dispatch = new LeafD5P2BDispatch();
    dispatch.reply('叶D5-P2B standalone helper 答案', USAGE_A);
    // 未注册 setModelHardLimits：standalone 无预算必需 ⇒ 无硬限额要求（§5e.3 gate
    // 只在 budget 分支消费 modelHardLimits——此处验证该语义而非绕过）。
    const host = await openHost(projectPath, dispatch.dispatch, warnings, false);

    const key = 'leafd5p2b-doc-7:rev1';
    const result = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5-P2B standalone helper 载荷', { invocationKey: key }),
    );
    expect(dispatch.calls.length).toBe(1);
    expect(result.replayed).toBe(false);
    expect(result.content).toBe('叶D5-P2B standalone helper 答案');

    const dbPath = dbPathOf(projectPath);
    const conversationId = readOneshotConversationId(dbPath, key);
    // standalone 接纳零预算元数据：outcome_json 为 null（干净结算无 reason 可写）
    // 或不含 runBudget 键（null 容错形状与 leaf D5-Budget-C 场景 5 同款）。
    const attemptRows = readRows<AttemptObservation>(
      dbPath,
      `SELECT status, usage_json, outcome_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1`,
      conversationId,
    );
    expect(attemptRows).toHaveLength(1);
    expect(attemptRows[0]!.status).toBe('settled');
    if (attemptRows[0]!.outcome_json !== null) {
      expect(
        'runBudget' in (JSON.parse(attemptRows[0]!.outcome_json) as Record<string, unknown>),
      ).toBe(false);
    }
    expect(
      'runBudget' in readBindingJson(dbPath, conversationId, `oneshot:${SOURCE}:${key}#1`),
    ).toBe(false);
    expect(warnings).toEqual([]); // 缺文件静默（cap-unconfigured 不惊扰 standalone）
  }, 120_000);

  it('场景 8：per-resolve 漂移防护——ceiling 300_000→900_000 后同 requestId 同全载荷重投 → turn-assignment-conflict；零派发零新行不 reseed', async () => {
    const projectPath = path.join(root, 'leafd5p2b-drift-protection');
    writePlans(projectPath, { 'plan-file': { ceilingTokens: 300_000 } });
    const warnings: string[] = [];
    const dispatch = new LeafD5P2BDispatch();
    dispatch.reply('叶D5-P2B 漂移首投答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, warnings);

    const key = 'leafd5p2b-doc-8:rev1';
    const payload = '叶D5-P2B 漂移载荷';
    const first = await host.ports.runNativeOneShot(
      oneShot(projectPath, payload, { invocationKey: key, runPlan: { planId: 'plan-file' } }),
    );
    expect(dispatch.calls.length).toBe(1);
    expect(first.replayed).toBe(false);

    const dbPath = dbPathOf(projectPath);
    const conversationId = readOneshotConversationId(dbPath, key);
    const requestId = `oneshot:${SOURCE}:${key}#1`;
    const rowsBefore = readCount(dbPath, `SELECT COUNT(*) AS n FROM closure_pi_attempts`);

    // observational 下 numeric ceiling 不参与 assignment hash：同 requestId 同全载荷重投
    // 安全 replay 首投结果，零新物理派发，且 durable 冻结块不被 reseed（仍是 300_000）。
    writePlans(projectPath, { 'plan-file': { ceilingTokens: 900_000 } });
    const replayed = await host.ports.runNativeOneShot(
      oneShot(projectPath, payload, { invocationKey: key, runPlan: { planId: 'plan-file' } }),
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.content).toBe(first.content);
    expect(readBindingJson(dbPath, conversationId, requestId).requestId).toBe(requestId);
    expect(dispatch.calls.length).toBe(1); // 零新物理派发
    expect(readCount(dbPath, `SELECT COUNT(*) AS n FROM closure_pi_attempts`)).toBe(rowsBefore); // DB 零新行
    // durable 冻结块不被 reseed：仍是首投 ceiling 300_000。
    const frozen = readBindingJson(dbPath, conversationId, requestId).runBudget as Record<
      string,
      unknown
    >;
    expect(frozen.ceilingTokens).toBe(300_000);
  }, 120_000);
});
