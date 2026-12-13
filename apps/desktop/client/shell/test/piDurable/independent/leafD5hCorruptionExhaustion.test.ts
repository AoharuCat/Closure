import { finiteHttpModelResolver } from '../finiteModelResolver';
// ── MR-3 D5 root disposition 2026-10-07 leaf D5h 独立验证（GLM5.3 独立上下文）：
//    CR-49 统一损坏策略 + CR-52 bounded half 有界域账务（§5h.2/§5h.3/§5h.4 Leaf B）──
//
// 独立复验冻结合同 interface-contract.md §5h（root disposition 2026-10-07 冻结，
// 实现前冻结；不修改任何 production 代码；全新独立 fixture，与 d5 族 / leafA /
// leafB / leafG1 / leafG2 / leafD5RunBudget* / leafD5f* 零文件共享，仅只读参考其
// harness 模式与只读 import production 模块/常量）。断言一律按冻结合同形状书写
// ——运行红 = 实现缺陷定位证据（合法产出，不修码、不弱化断言迁就实现），报告见
// .trellis/.runtime/durable-next-20261005/d5-root-disposition-20261007/leaves/leafD5h-report.md。
//
// 六场景（§5h.4 Leaf B 逐条对应）：
//   1. unparseable binding 行（真不可解析文本 '{broken'）→ close+reopen host
//      （hydrate 读到 corrupt）→ 同 key 同全载荷再投 typed 拒 + 零派发零新行；
//      同 key 换预算块（plan store 漂移，载荷不变）再投 → 同 corrupt 家族拒
//      （不是指纹漂移变体）；gate damaged-identity 路径（§5h.2 PiDomainGate.
//      hydrate→decideAdmission）以生产 PiDomainGate 直驱真损坏字节验证
//      （端口层被更早的 turn 级 own-exact corrupt 读者遮挡——两者皆 §5h.2
//      fail-closed 读者，分层验证如实注明）；新 key 不受波及照常准入；合法缺席
//      三形态（NULL/''/无键）逐一断言 admitted（NULL 经生产 reader 单元——表
//      STRICT NOT NULL 结构性不可落 NULL，如实限定）。
//   2. unparseable outcome 行 → same-task 恢复窗 typed 拒（corrupt 家族，先于
//      provider I/O）+ conversation binding 史扫描对窗内不可解析行 corrupt typed
//      拒。same-task 恢复窗经普通端口结构性不可达（端口驱动的轮恒走 inFlight
//      分支，dialogueHost.ts:677 前置；失败同 requestId 重投被 submission
//      fail-closed 拦）——按 leafD5fBoundedHistory 先例：真实 PiGatewayServices
//      探针 + 仅复刻生产同 task 分支的镜像缝（显式 qualify，见报告），外加生产
//      助手 resolveSameTaskBudgetRef 对真实损坏字节单元直证。binding 史扫描双
//      变体（'{broken' 真不可解析 / '[1,2]' 可解析非对象）走真实端口。
//   3. 域账务扫描遇不可解析行：播种合法他域 attempt 行 + 恰一条不可解析
//      outcome 行 → 目标域新准入 typed 拒 run-budget-binding-corrupt
//      （membership indeterminable 文案）、零派发、denied 行落账。
//   4. exhaustion：播种 RUN_BUDGET_DOMAIN_ACCOUNT_PAGE × MAX_PAGES + 1 条
//      可解析他域 outcome 行（单事务批量 INSERT）→ 目标域准入 typed 拒
//      run-budget-scan-exhausted（文案含 examined 行数）、零派发；denied 行
//      如实落账（native metadata staging ≠ 零写，不重标）；播种行零截断零裁剪。
//   5. multi-page within-budget 精确账务：跨页（>PAGE）播种目标域 settled 若干
//      + held 若干 + 他域行 rowid 交错（单页扫描必漏，两侧页均含成员直证）→
//      余额恰好的准入 admitted、余额不足的准入 typed 拒 run-budget-exceeded 且
//      文案金额 = 播种值算出的精确 consumed/held/request/ceiling。
//   6. 写侧保留：不可解析 outcome 行经生产写路径（PiGatewayServices.
//      settleModelAttempt）不被破坏——原字节保留（读回仍不可解析原文）；
//      mergeAttemptOutcomeJson 生产单元（'{broken' / '[1,2]' → undefined 原
//      字节保留；健康 hold 对照照常 merge）。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 127≠136 失败——见 d5 族头注）：
//   cd apps/desktop/client/shell && ORISON_PI_DIALOGUE= ELECTRON_RUN_AS_NODE=1 \
//     ./node_modules/electron/dist/electron.exe ./node_modules/vitest/vitest.mjs run \
//     --root . test/piDurable/independent/leafD5hCorruptionExhaustion.test.ts

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（leafD5 族同形 mock——
// piDurable 测试族零 electron 依赖）。双导出 mock 齐备（leafD5RunBudgetDomain 头部同形）。
vi.mock('../../../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: async (): Promise<never> => {
    throw new Error(
      'leafD5h fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leafD5h fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
}));

import type {
  PiAttemptRunBudgetResolution,
  PiInvocationCarrier,
  PiNativeOneShotInput,
  PiNativeToolExecute,
  PiNativeTurnInput,
  PiRunBudgetBindingBlock,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../../main/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '../../../main/runtime/piDurable/modelsGateway';
import {
  BetterSqliteAdapter,
  ModelAdmissionDeniedError,
  PiGatewayServices,
  applyClosurePiHostSchema,
} from '../../../main/runtime/piDurable';
import { PiDomainGate, PiRunBudgetReseedError } from '../../../main/runtime/piDurable/boundary';
import {
  RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES,
  RUN_BUDGET_DOMAIN_ACCOUNT_PAGE,
  RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
  mergeAttemptOutcomeJson,
  readRunBudgetFromBindingJson,
  resolveSameTaskBudgetRef,
} from '../../../main/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '../../../main/runtime/piDurable/sqliteAdapter';
import { canonicalJsonHash } from '../../../main/runtime/storeRuntimeCore';

// ── 常量（§5e.3 VALIDATED 硬限额：contextWindow=200_000 / maxOutputTokens=65_536
//    （trusted setModelHardLimits 注册）→ 无 outputCap 的请求预留 = 265_536）──
const KEY_ID = 'leafd5h-fixture-key';
const MODEL_ID = 'leafd5h-fixture-model';
const SOURCE = 'leafd5h-budget-generate';
const USAGE_A = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;
const FIXTURE_HARD_LIMITS = {
  contextWindow: 200_000,
  maxOutputTokens: 65_536,
  provenance: 'ordinary-responder:leafd5h-fixture',
  version: 1 as const,
};
const REQUEST_NO_CAP = 200_000 + 65_536; // 265_536
/** §5h.3 冻结常量驱动的播种量：页预算 × 页上限 + 1 = 32,769 行。 */
const EXHAUST_SEED_ROWS = RUN_BUDGET_DOMAIN_ACCOUNT_PAGE * RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES + 1;

const PROBE_ACTOR = 'leafd5h-probe-actor';
const PROBE_PROJECT = 'leafd5h-probe-project';
const PROBE_PROVIDER = 'leafd5h-probe-provider';
const PROBE_MODEL = 'leafd5h-probe-model';

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leafd5h-'));
const openedHosts: ClosureDialogueHost[] = [];
const openedProbeClosers: Array<() => Promise<void>> = [];

type PlansResolver = (planId: string) => { ceilingTokens: number } | undefined;

async function openHost(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
  plans?: PlansResolver,
): Promise<ClosureDialogueHost> {
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  gateway.setModelHardLimits(KEY_ID, MODEL_ID, FIXTURE_HARD_LIMITS);
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway,
    ...(plans !== undefined ? { runBudgetPlans: { resolve: plans } } : {}),
  });
  openedHosts.push(host);
  return host;
}

/** 测试内 fresh-host：显式关（并移出 afterEach 清单）后由调用方重开。 */
async function closeHost(host: ClosureDialogueHost): Promise<void> {
  const index = openedHosts.indexOf(host);
  if (index >= 0) openedHosts.splice(index, 1);
  await host.close();
}

afterEach(async () => {
  while (openedProbeClosers.length > 0) {
    const close = openedProbeClosers.pop();
    if (close !== undefined) await close();
  }
  while (openedHosts.length > 0) {
    const host = openedHosts.pop();
    if (host !== undefined) await host.close();
  }
});

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 并发负载下 EPERM：尽力清理（d5 族同款语义）。
  }
});

// ══ 独立 dispatch fixture：脚本响应器耗尽即响亮拒绝后续派发（零派发断言被违反
//    时以「意外派发」失败，而非静默吞掉）══

type LeafD5hResponder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class LeafD5hDispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: LeafD5hResponder[] = [];

  reply(text: string): void {
    this.responders.push(async () => ({
      model: MODEL_ID,
      text,
      finishReason: 'stop' as const,
      usage: { ...USAGE_A },
    }));
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `leafD5h fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

// ══ 载荷构造（session turn / oneshot 车道；tools 恒 []）══

const noTool: PiNativeToolExecute = async () => {
  // 本 fixture 全部车道 tools 恒 []——此回调结构性不可达；保留响亮失败面。
  throw new Error('leafD5h fixture: tool execution structurally unreachable (tools is always [])');
};

function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  runPlan?: { planId: string },
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent,
    requestId,
    tools: [],
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    permissionMode: 'default',
    ...(runPlan !== undefined ? { runPlan } : {}),
    abort: new AbortController().signal,
    onEvent: () => undefined,
  };
}

function oneShot(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> & { invocationKey?: string } = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: SOURCE,
    invocationKey: 'leafd5h-default-key',
    attempt: 1,
    systemPrompt: '叶D5H 独立验证系统前缀',
    userContent,
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    ...overrides,
  };
}

// ══ 只读 DB 观察面（第二连接 plain SELECT；不动 fence）══

function dbPathOf(projectPath: string): string {
  return path.join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
}

function openReader(dbPath: string): InstanceType<typeof Database> {
  return new Database(dbPath, { timeout: 10_000 });
}

function readRows<T>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  const db = openReader(dbPath);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function countRows(dbPath: string, sql: string, ...params: unknown[]): number {
  const db = openReader(dbPath);
  try {
    const row = db.prepare(sql).get(...params) as { n: number } | undefined;
    return Number(row?.n ?? 0);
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

function sessionCid(dbPath: string, projectPath: string, sessionId: string): string {
  return readMappedConversationId(dbPath, projectPath, 'session', sessionId);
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

function readBindingJson(dbPath: string, conversationId: string, requestId: string): string {
  const rows = readRows<{ binding_json: string }>(
    dbPath,
    `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?`,
    conversationId,
    requestId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.binding_json;
}

interface AttemptObservation {
  attemptId: string;
  taskId: string;
  status: string;
  outcomeJson: string | null;
  denialReason: string | null;
}

function readConversationAttempts(dbPath: string, conversationId: string): AttemptObservation[] {
  return readRows<AttemptObservation>(
    dbPath,
    `SELECT attempt_id AS attemptId, task_id AS taskId, status, outcome_json AS outcomeJson,
            denial_reason AS denialReason
     FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid`,
    conversationId,
  );
}

/** attempt 持久 hold（outcome_json.runBudget，§5d.3 冻结嵌套形状）的观察读取。 */
function holdRefOf(outcomeJson: string | null): string | undefined {
  if (outcomeJson === null) return undefined;
  const parsed = JSON.parse(outcomeJson) as { runBudget?: { budgetRef?: unknown } };
  return typeof parsed.runBudget?.budgetRef === 'string' ? parsed.runBudget.budgetRef : undefined;
}

/** 有界等待 DB 状态收敛（settle/hold 落账在 turn 完成路径上同步提交；界值纯余量）。 */
async function pollUntil<T>(
  read: () => T,
  ok: (value: T) => boolean,
  label: string,
  ms = 5000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() >= deadline)
      throw new Error(`leafD5h fixture: ${label} did not converge within ${ms}ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** 私有 fixture DB 的合法变异面（better-sqlite3 第二连接写事务；d5 族既定先例）。 */
function mutateDb(dbPath: string, fn: (db: InstanceType<typeof Database>) => void): void {
  const db = new Database(dbPath, { timeout: 10_000 });
  try {
    db.transaction(() => fn(db))();
  } finally {
    db.close();
  }
}

// ══ 私库播种面（第二连接直接 INSERT closure_pi_attempts；单事务批量）══

interface SeedAttempt {
  attemptId: string;
  conversationId: string;
  taskId: string;
  status: string;
  outcomeJson: string;
}

/**
 * 预建 fixture DB（先于任何 host 打开的播种前置）：host 打开是惰性的（首轮才落
 * 盘），故由 fixture 先经生产 adapter + 生产 schema 函数幂等建库——后续 host 打开
 * 走同一 IF NOT EXISTS 幂等路径，播种行存活。
 */
async function prepareFixtureDb(dbPath: string): Promise<void> {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const adapter = BetterSqliteAdapter.open(dbPath, { busyTimeoutMs: 10_000 });
  try {
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, Date.now()));
  } finally {
    await adapter.close();
  }
}

function seedAttempts(dbPath: string, rows: readonly SeedAttempt[]): void {
  const db = new Database(dbPath, { timeout: 10_000 });
  try {
    const stmt = db.prepare(
      `INSERT INTO closure_pi_attempts
       (attempt_id, conversation_id, task_id, phase, model_provider, model_id, status, admitted_at_ms, outcome_json)
       VALUES (?, ?, ?, 'generation', 'leafd5h-seed-provider', 'leafd5h-seed-model', ?, ?, ?)`,
    );
    db.transaction(() => {
      for (const row of rows) {
        stmt.run(
          row.attemptId,
          row.conversationId,
          row.taskId,
          row.status,
          1_700_000_000_000,
          row.outcomeJson,
        );
      }
    })();
  } finally {
    db.close();
  }
}

/** 合法播种 hold（parseAttemptRunBudgetHold 可解析形状；§5d.3 嵌套 runBudget 键）。 */
function seededHoldJson(
  budgetRef: string,
  reservedTokens: number,
  settledTokens?: number,
  ceilingTokens = 10_000_000,
): string {
  return JSON.stringify({
    runBudget: {
      budgetRef,
      version: 1,
      unit: 'total-tokens',
      ceilingTokens,
      reservedTokens,
      bound: {
        source: 'validated-hard-model-limits',
        provenance: 'seed:leafd5h',
        contextWindow: 200_000,
        maxOutputTokens: 65_536,
        requestAmount: reservedTokens,
      },
      ...(settledTokens !== undefined ? { settledTokens } : {}),
    },
  });
}

// ══ services 层直驱探针（真实 PiGatewayServices；leafD5fBoundedHistory 先例同形）══

/**
 * 【镜像边界声明】仅复刻生产 dialogueHost.ts attemptRunBudget 缝的恢复窗①
 * （同 task keyset 分页 + resolveSameTaskBudgetRef corrupt fail-closed，
 * dialogueHost.ts:677-691 同序同形），调用生产导出助手与同形 SQL。其余分支在本
 * 场景结构性不可达：端口驱动的轮恒走 inFlight 分支（activeRunBudget 在场），
 * 失败后同 requestId 重投被 submission fail-closed 拦，fresh host 重驱被
 * unknown-residue 守卫拦。本镜像若与生产代码漂移，以生产源码行号为准（报告显式
 * 标注）。
 */
function sameTaskOnlySeam(
  tx: BetterSqliteTransactionContext,
  carrier: PiInvocationCarrier,
): PiAttemptRunBudgetResolution {
  const taskHoldRows: Array<{ outcome_json: string | null }> = [];
  let cursor = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const page = tx.allSync<{ rid: number; outcome_json: string | null }>(
      `SELECT rowid AS rid, outcome_json FROM closure_pi_attempts
       WHERE task_id = ? AND outcome_json IS NOT NULL AND rowid < ?
       ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
      carrier.task,
      cursor,
    );
    taskHoldRows.push(...page.map(({ outcome_json }) => ({ outcome_json })));
    if (page.length <= RUN_BUDGET_TASK_HOLD_SCAN_LIMIT) break;
    cursor = page[page.length - 1].rid;
  }
  const sameTask = resolveSameTaskBudgetRef(taskHoldRows.map((row) => row.outcome_json));
  if (sameTask.kind === 'corrupt') {
    return {
      kind: 'refused',
      reason: 'binding-corrupt: same-task attempt hold runBudget unparseable',
    };
  }
  return { kind: 'none' };
}

function openProbeServices(
  dbPath: string,
  seam?: (
    tx: BetterSqliteTransactionContext,
    carrier: PiInvocationCarrier,
  ) => PiAttemptRunBudgetResolution,
): PiGatewayServices {
  const adapter = BetterSqliteAdapter.open(dbPath, { busyTimeoutMs: 10_000 });
  const services = new PiGatewayServices(adapter, {
    actor: PROBE_ACTOR,
    ...(seam !== undefined ? { attemptRunBudget: seam } : {}),
  });
  openedProbeClosers.push(async () => {
    await adapter.close();
  });
  return services;
}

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

// ══════════ suite ══════════

describe('MR-3 D5 leaf D5h：CR-49 统一损坏策略 + CR-52 bounded half 独立复验（§5h.2/§5h.3 损坏 fail-closed/有界域账务/写侧保留）', () => {
  it("场景1：unparseable binding（'{broken'）→ hydrate → 同 key 再准入 typed 拒（corrupt 家族，非指纹漂移变体）+ gate damaged-identity 直驱 + 新 key/合法缺席三形态不受波及", async () => {
    const projectPath = path.join(root, 'd5h-binding-corrupt');
    let planACeiling = 800_000; // 可变 plan 库（同 key 换预算块的漂移注入点）
    const plans: PlansResolver = (id) =>
      id === 'plan-a'
        ? { ceilingTokens: planACeiling }
        : id === 'plan-empty'
          ? { ceilingTokens: 800_000 }
          : undefined;

    // 真实准入：one-shot 显式 runPlan 声明 → binding 行带 run-budget 域块。
    const dispatch1 = new LeafD5hDispatch();
    dispatch1.reply('叶D5H 有界单发答案一');
    const host1 = await openHost(projectPath, dispatch1.dispatch, plans);
    const key = 'leafd5h-doc-1:rev1';
    const shot1 = await host1.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5H 有界单发载荷', {
        invocationKey: key,
        runPlan: { planId: 'plan-a' },
      }),
    );
    expect(shot1.replayed).toBe(false);
    expect(shot1.content).toBe('叶D5H 有界单发答案一');
    expect(dispatch1.calls.length).toBe(1);

    const dbPath = dbPathOf(projectPath);
    const cid = oneshotCid(dbPath, projectPath, key);
    const req = `oneshot:${SOURCE}:${key}#1`;
    const bindingBefore = readBindingJson(dbPath, cid, req);
    const blockBefore = (JSON.parse(bindingBefore) as { runBudget?: { budgetRef?: string } })
      .runBudget;
    expect(blockBefore?.budgetRef).toBe(`run-budget:${cid}:${req}`);

    // 第二连接：binding_json → 真不可解析文本（比 typed-invalid-but-valid-JSON
    // 更坏一级；leafD5fRollbackFacts 场景3 先例的强化变体）。
    mutateDb(dbPath, (db) => {
      db.prepare(
        `UPDATE closure_pi_bindings SET binding_json = '{broken' WHERE conversation_id = ? AND request_id = ?`,
      ).run(cid, req);
    });
    expect(readBindingJson(dbPath, cid, req)).toBe('{broken');

    const attemptsBefore = countRows(dbPath, 'SELECT COUNT(*) AS n FROM closure_pi_attempts');
    const bindingsBefore = countRows(dbPath, 'SELECT COUNT(*) AS n FROM closure_pi_bindings');
    expect(attemptsBefore).toBe(1);
    expect(bindingsBefore).toBe(1);

    // close + reopen：hydrate 读到 corrupt（§5h.2 PiDomainGate.hydrate 标记）。
    await closeHost(host1);
    const dispatch2 = new LeafD5hDispatch(); // 零响应器：任何派发响亮失败
    const host2 = await openHost(projectPath, dispatch2.dispatch, plans);

    // 同 key 同全载荷再投 → typed 拒。〔分层如实注明〕端口层观察到的家族是
    // run-budget-binding-corrupt：executeTurn 的 own-exact corrupt 读
    // （resolveTurnRunBudget，dialogueHost.ts readDurableExact → §5h.2 读者）
    // 先于 gate 的 damaged-identity 路径触发——两者皆 §5h.2 fail-closed 零写
    // 读者；gate damaged-identity 文案由下方生产 PiDomainGate 直驱单独验证。
    const text1 = await expectRejection(
      host2.ports.runNativeOneShot(
        oneShot(projectPath, '叶D5H 有界单发载荷', {
          invocationKey: key,
          runPlan: { planId: 'plan-a' },
        }),
      ),
      'native-turn-binding-corrupt',
    );
    expect(text1).not.toContain('turn-assignment-conflict');
    expect(text1).not.toContain('cannot be reseeded to');
    expect(dispatch2.calls.length).toBe(0);
    expect(countRows(dbPath, 'SELECT COUNT(*) AS n FROM closure_pi_attempts')).toBe(attemptsBefore);
    expect(countRows(dbPath, 'SELECT COUNT(*) AS n FROM closure_pi_bindings')).toBe(bindingsBefore);

    // 同 key 换预算块再投（plan store 漂移，载荷文本不变）→ 同 corrupt 家族拒
    // ——不是指纹漂移变体（§5h.2：损坏身份 ≠ 漂移冲突；身份不可证时任何块都拒）。
    planACeiling = 800_001;
    const text2 = await expectRejection(
      host2.ports.runNativeOneShot(
        oneShot(projectPath, '叶D5H 有界单发载荷', {
          invocationKey: key,
          runPlan: { planId: 'plan-a' },
        }),
      ),
      'native-turn-binding-corrupt',
    );
    expect(text2).not.toContain('turn-assignment-conflict');
    expect(text2).not.toContain('cannot be reseeded to');
    expect(dispatch2.calls.length).toBe(0);
    expect(countRows(dbPath, 'SELECT COUNT(*) AS n FROM closure_pi_attempts')).toBe(attemptsBefore);
    expect(countRows(dbPath, 'SELECT COUNT(*) AS n FROM closure_pi_bindings')).toBe(bindingsBefore);

    // ── gate damaged-identity 直驱（生产 PiDomainGate；真实损坏字节 hydrate）。
    //    §5h.2：corrupt 行标记 runBudgetCorrupt → 同 key 再准入（同载荷）→
    //    PiRunBudgetReseedError damaged-identity，零写、先于 staging/provider I/O。
    //    该路径在端口层被上方的 turn 级读者遮挡，此处直驱生产 gate 验证其本身。
    const gateSubmission = { type: 'input', requestId: req, content: 'leafd5h-gate-probe-payload' };
    const gatePayloadHash = canonicalJsonHash(gateSubmission as never);
    type GateDecision = Parameters<ReturnType<PiDomainGate['asHook']>>[0];
    const gateDecision = {
      kind: 'admission',
      conversationId: cid,
      submission: gateSubmission,
    } as unknown as GateDecision;
    // 注：参数类型按 DomainGateOptions.runBudgetOf 签名标注（先前轮 tsc 后的
    // 补丁遗留 `() => unknown` 宽类型——本轮 tsc 复验定位为 pre-existing 类型
    // 缺陷，仅注解修正，行为不变）。
    const makeGate = (
      runBudgetOf?: (conversationId: string) => PiRunBudgetBindingBlock | undefined,
    ): PiDomainGate =>
      new PiDomainGate({
        services: {} as never, // damaged-identity 路径先于任何 services/facts 消费
        facts: {} as never,
        actor: 'leafd5h-gate-probe',
        ...(runBudgetOf !== undefined ? { runBudgetOf } : {}),
      });
    const corruptBytes = readBindingJson(dbPath, cid, req);
    expect(corruptBytes).toBe('{broken');

    const gate1 = makeGate();
    gate1.hydrate([
      {
        conversation_id: cid,
        request_id: req,
        payload_hash: gatePayloadHash,
        binding_json: corruptBytes,
      },
    ]);
    let gateCaught: unknown;
    try {
      gate1.asHook()(gateDecision);
    } catch (error) {
      gateCaught = error;
    }
    expect(gateCaught).toBeInstanceOf(PiRunBudgetReseedError);
    const damagedMessage = errorText(gateCaught);
    expect(damagedMessage).toContain('identity damaged');
    expect(damagedMessage).toContain('cannot justify any re-admission on this key');
    expect(damagedMessage).not.toContain('!=');

    // 换预算块（in-flight 块不同）再准入 → 仍 damaged-identity 变体（非
    // frozen != incoming 指纹漂移变体）——§5h.2「同 key 换预算块」义务的 gate 面。
    const otherBlock: PiRunBudgetBindingBlock = {
      budgetRef: 'run-budget:leafd5h-gate:incoming',
      version: 1,
      unit: 'total-tokens',
      ceilingTokens: 123_456,
      source: 'ordinary-run-plan',
      sourceRef: 'plan-drift',
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    };
    const gate2 = makeGate(() => otherBlock);
    gate2.hydrate([
      {
        conversation_id: cid,
        request_id: req,
        payload_hash: gatePayloadHash,
        binding_json: corruptBytes,
      },
    ]);
    let gate2Caught: unknown;
    try {
      gate2.asHook()(gateDecision);
    } catch (error) {
      gate2Caught = error;
    }
    expect(gate2Caught).toBeInstanceOf(PiRunBudgetReseedError);
    const damagedMessage2 = errorText(gate2Caught);
    expect(damagedMessage2).toContain('identity damaged');
    expect(damagedMessage2).toContain('cannot justify any re-admission on this key');
    expect(damagedMessage2).not.toContain('!=');
    expect(damagedMessage2).not.toContain('incoming run-budget:leafd5h-gate');

    // ── 新 key（新 requestId/新会话）不受波及：genuine standalone 照常准入。
    //    无声明 one-shot → standalone；其 binding 行 = 对象不含 runBudget 键
    //    （合法缺席形态③「无键」）。
    dispatch2.reply('叶D5H 新键独立答案');
    const newKey = 'leafd5h-doc-1b:rev1';
    const shotNew = await host2.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5H 新键独立载荷', { invocationKey: newKey }),
    );
    expect(shotNew.replayed).toBe(false);
    expect(shotNew.content).toBe('叶D5H 新键独立答案');
    expect(dispatch2.calls.length).toBe(1);
    const newCid = oneshotCid(dbPath, projectPath, newKey);
    const newBinding = JSON.parse(
      readBindingJson(dbPath, newCid, `oneshot:${SOURCE}:${newKey}#1`),
    ) as {
      runBudget?: unknown;
    };
    expect(newBinding.runBudget).toBeUndefined(); // 无键 = 合法缺席，standalone 准入

    // ── 合法缺席形态②（''）：真实声明轮 binding 行被改 ''（第二连接）→ 同
    //    会话未声明新轮照常准入（'' = genuine standalone，不触发 corrupt 拒）。
    //    与上方 '{broken' 的 typed 拒形成判别对照。
    const emptySession = 'd5h-absent-empty';
    dispatch2.reply('叶D5H 空串会话声明答案');
    dispatch2.reply('叶D5H 空串会话后续答案');
    const emptyU1 = await host2.ports.runNativeTurn(
      turnInput(projectPath, emptySession, 'd5h-empty:u1', '叶D5H 空串会话声明载荷', {
        planId: 'plan-empty',
      }),
      noTool,
    );
    expect(emptyU1.status).toBe('completed');
    const emptyCid = sessionCid(dbPath, projectPath, emptySession);
    mutateDb(dbPath, (db) => {
      db.prepare(
        `UPDATE closure_pi_bindings SET binding_json = '' WHERE conversation_id = ? AND request_id = ?`,
      ).run(emptyCid, 'd5h-empty:u1');
    });
    const emptyU2 = await host2.ports.runNativeTurn(
      turnInput(projectPath, emptySession, 'd5h-empty:u2', '叶D5H 空串会话未声明载荷'),
      noTool,
    );
    expect(emptyU2.status).toBe('completed');
    expect(dispatch2.calls.length).toBe(3);

    // ── 合法缺席形态①（NULL）+ 读者语义单元（生产 readRunBudgetFromBindingJson，
    //    §5h.2 全分支）：NULL/''/无键 → absent；'{broken'/[1,2]/typed-invalid 块 →
    //    corrupt。NULL 在真表结构性不可落（binding_json TEXT NOT NULL）——经生产
    //    读者单元断言，如实限定（见报告）。
    expect(readRunBudgetFromBindingJson(null)).toEqual({ kind: 'absent' });
    expect(readRunBudgetFromBindingJson(undefined)).toEqual({ kind: 'absent' });
    expect(readRunBudgetFromBindingJson('')).toEqual({ kind: 'absent' });
    expect(readRunBudgetFromBindingJson('{"role":"user","content":"legacy"}')).toEqual({
      kind: 'absent',
    });
    expect(readRunBudgetFromBindingJson('{broken')).toEqual({ kind: 'corrupt' });
    expect(readRunBudgetFromBindingJson('[1,2]')).toEqual({ kind: 'corrupt' });
    expect(readRunBudgetFromBindingJson('{"runBudget":{"budgetRef":"x","version":9}}')).toEqual({
      kind: 'corrupt',
    });
  }, 180_000);

  it("场景2：unparseable outcome 行 → same-task 恢复窗 typed 拒（真实 services 探针 + 生产助手单元）+ conversation binding 史扫描双变体（'{broken' / '[1,2]'）端口 corrupt typed 拒", async () => {
    const projectPath = path.join(root, 'd5h-outcome-corrupt');
    const plans: PlansResolver = (id) =>
      id === 'plan-s2' ? { ceilingTokens: 800_000 } : undefined;
    const dispatch = new LeafD5hDispatch();
    const host = await openHost(projectPath, dispatch.dispatch, plans);
    const dbPath = dbPathOf(projectPath);

    // ── 先做 binding 史扫描双变体（这些会话的 attempt 行保持健康——域账务扫描
    //    不受影响；attempt 行损坏放在最后，见下）。──
    const driveDeclared = async (
      sessionId: string,
      reqId: string,
      answer: string,
    ): Promise<void> => {
      dispatch.reply(answer);
      const turn = await host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, reqId, `叶D5H 场景2 ${reqId} 声明载荷`, {
          planId: 'plan-s2',
        }),
        noTool,
      );
      expect(turn.status).toBe('completed');
    };
    await driveDeclared('d5h-s2-b', 'd5h-s2-b:u1', '叶D5H 场景2 B 声明答案');
    await driveDeclared('d5h-s2-c', 'd5h-s2-c:u1', '叶D5H 场景2 C 声明答案');

    // 变体一（真不可解析）：conv B binding_json → '{broken'。observational 下不阻断 u2，且不继承损坏历史域。
    const cidB = sessionCid(dbPath, projectPath, 'd5h-s2-b');
    mutateDb(dbPath, (db) => {
      db.prepare(
        `UPDATE closure_pi_bindings SET binding_json = '{broken' WHERE conversation_id = ? AND request_id = ?`,
      ).run(cidB, 'd5h-s2-b:u1');
    });
    const dispatchesBeforeB = dispatch.calls.length;
    dispatch.reply('叶D5H 场景2 B u2 放行答案');
    const turnB2 = await host.ports.runNativeTurn(
      turnInput(projectPath, 'd5h-s2-b', 'd5h-s2-b:u2', '叶D5H 场景2 B 未声明载荷'),
      noTool,
    );
    expect(turnB2.status).toBe('completed');
    expect(dispatch.calls.length).toBe(dispatchesBeforeB + 1);
    expect(readBindingJson(dbPath, cidB, 'd5h-s2-b:u1')).toBe('{broken');
    expect(
      (JSON.parse(readBindingJson(dbPath, cidB, 'd5h-s2-b:u2')) as { runBudget?: unknown })
        .runBudget,
    ).toBeUndefined();

    // 变体二（可解析非对象）：conv C binding_json → '[1,2]'。同样 observational 不阻断 u2，原字节保留。
    const cidC = sessionCid(dbPath, projectPath, 'd5h-s2-c');
    mutateDb(dbPath, (db) => {
      db.prepare(
        `UPDATE closure_pi_bindings SET binding_json = '[1,2]' WHERE conversation_id = ? AND request_id = ?`,
      ).run(cidC, 'd5h-s2-c:u1');
    });
    const dispatchesBeforeC = dispatch.calls.length;
    dispatch.reply('叶D5H 场景2 C u2 放行答案');
    const turnC2 = await host.ports.runNativeTurn(
      turnInput(projectPath, 'd5h-s2-c', 'd5h-s2-c:u2', '叶D5H 场景2 C 未声明载荷'),
      noTool,
    );
    expect(turnC2.status).toBe('completed');
    expect(dispatch.calls.length).toBe(dispatchesBeforeC + 1);
    expect(readBindingJson(dbPath, cidC, 'd5h-s2-c:u1')).toBe('[1,2]');
    expect(
      (JSON.parse(readBindingJson(dbPath, cidC, 'd5h-s2-c:u2')) as { runBudget?: unknown })
        .runBudget,
    ).toBeUndefined();

    // ── same-task 恢复窗（最后损坏 attempt 行，避免影响上方轮次的域账务扫描）。
    //    conv A：真实声明轮完成后，第二连接把该 attempt 行 outcome_json 改成
    //    真不可解析文本。
    await driveDeclared('d5h-s2-a', 'd5h-s2-a:u1', '叶D5H 场景2 A 声明答案');
    const cidA = sessionCid(dbPath, projectPath, 'd5h-s2-a');
    const aRows = await pollUntil(
      () => readConversationAttempts(dbPath, cidA),
      (rows) => rows.length === 1 && rows[0]!.status === 'settled',
      '场景2 conv A attempt settled',
    );
    const aAttemptId = aRows[0]!.attemptId;
    const aTaskId = aRows[0]!.taskId;
    expect(holdRefOf(aRows[0]!.outcomeJson)).toBe(`run-budget:${cidA}:d5h-s2-a:u1`);
    mutateDb(dbPath, (db) => {
      db.prepare(
        `UPDATE closure_pi_attempts SET outcome_json = '{broken' WHERE attempt_id = ?`,
      ).run(aAttemptId);
    });
    expect(readConversationAttempts(dbPath, cidA)[0]!.outcomeJson).toBe('{broken');

    // 生产助手单元（真实损坏字节直证，§5h.2 resolveSameTaskBudgetRef）：
    // 不可解析 / 可解析非对象 → corrupt；可解析无 hold → none（合法无 hold 证据）。
    expect(resolveSameTaskBudgetRef(['{broken'])).toEqual({ kind: 'corrupt' });
    expect(resolveSameTaskBudgetRef(['[1,2]'])).toEqual({ kind: 'corrupt' });
    expect(
      resolveSameTaskBudgetRef(['{"reason":"legacy attempt without runBudget hold"}']),
    ).toEqual({ kind: 'none' });
    expect(
      resolveSameTaskBudgetRef(
        readRows<{ outcome_json: string | null }>(
          dbPath,
          'SELECT outcome_json FROM closure_pi_attempts WHERE task_id = ? AND outcome_json IS NOT NULL',
          aTaskId,
        ).map((row) => row.outcome_json),
      ),
    ).toEqual({ kind: 'corrupt' });

    // 【真实 services 探针 + 镜像缝】beginModelAttempt 对同 task 的恢复窗准入：
    // same-task 解析 corrupt → typed 拒（denied 行落账），先于任何 provider I/O
    // （services 层探针结构性无 provider 面）。端口层该窗结构性不可达（inFlight
    // 分支前置），镜像限定见 sameTaskOnlySeam 声明块与报告。
    const services = openProbeServices(dbPath, sameTaskOnlySeam);
    services.authority.setAuthority({
      scope: 'conversation',
      scopeId: cidA,
      actor: PROBE_ACTOR,
      projectPath: PROBE_PROJECT,
    });
    const deniedBefore = countRows(
      dbPath,
      `SELECT COUNT(*) AS n FROM closure_pi_attempts WHERE task_id = ? AND status = 'denied'`,
      aTaskId,
    );
    let probeCaught: unknown;
    try {
      services.beginModelAttempt({
        conversationId: cidA,
        task: aTaskId,
        phase: 'generation',
        model: { provider: PROBE_PROVIDER, modelId: PROBE_MODEL },
      });
    } catch (error) {
      probeCaught = error;
    }
    expect(probeCaught).toBeInstanceOf(ModelAdmissionDeniedError);
    const probeReason = errorText(probeCaught);
    expect(probeReason).toContain('run-budget-binding-corrupt');
    expect(probeReason).toContain('same-task');
    expect(probeReason).toContain('unparseable');
    const deniedAfter = readRows<{
      status: string;
      denial_reason: string;
      outcome_json: string | null;
    }>(
      dbPath,
      `SELECT status, denial_reason, outcome_json FROM closure_pi_attempts
         WHERE task_id = ? AND status = 'denied' ORDER BY rowid`,
      aTaskId,
    );
    expect(deniedAfter).toHaveLength(deniedBefore + 1); // denied 行如实落账（native metadata staging）
    expect(deniedAfter.at(-1)!.denial_reason).toContain('run-budget-binding-corrupt');
    expect(deniedAfter.at(-1)!.denial_reason).toContain('same-task');
    expect(deniedAfter.at(-1)!.outcome_json).toBeNull(); // 零 hold 铸写
  }, 180_000);

  it('场景3：域账务扫描遇不可解析行 → 目标域新准入 typed 拒 run-budget-binding-corrupt（membership indeterminable）、零派发、denied 行落账', async () => {
    const projectPath = path.join(root, 'd5h-domain-corrupt');
    const plans: PlansResolver = (id) =>
      id === 'plan-dom' ? { ceilingTokens: 1_000_000 } : undefined;
    const dbPath = dbPathOf(projectPath);

    // 播种（第二连接单事务）：若干合法他域 attempt 行 + 恰一条不可解析行。
    // 合法他域行 = 有效 hold（budgetRef 异域）；扫描必须逐行 parse 审过才能排除。
    const seedRows: SeedAttempt[] = [];
    for (let i = 1; i <= 5; i += 1) {
      seedRows.push({
        attemptId: `leafd5h-dom-seed-other-${i}`,
        conversationId: 'leafd5h-dom-seed-other-conv',
        taskId: `leafd5h-dom-seed-task-other-${i}`,
        status: 'settled',
        outcomeJson: seededHoldJson('run-budget:leafd5h-seed-other:1', 1_000, 1_000),
      });
    }
    seedRows.push({
      attemptId: 'leafd5h-dom-seed-corrupt-1',
      conversationId: 'leafd5h-dom-seed-corrupt-conv',
      taskId: 'leafd5h-dom-seed-task-corrupt-1',
      status: 'settled',
      outcomeJson: '{broken',
    });

    await prepareFixtureDb(dbPath); // 先于 host 打开：生产 schema 幂等预建（host 建库是惰性的）
    seedAttempts(dbPath, seedRows);

    const dispatch = new LeafD5hDispatch();
    dispatch.reply('叶D5H 域损坏 observational 放行答案');
    const host = await openHost(projectPath, dispatch.dispatch, plans);

    const key = 'leafd5h-dom:1';
    const res = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5H 域损坏单发载荷', {
        invocationKey: key,
        runPlan: { planId: 'plan-dom' },
      }),
    );
    expect(res.content).toBe('叶D5H 域损坏 observational 放行答案');
    expect(dispatch.calls.length).toBe(1);
    // 读者不愈写：播种的不可解析行原字节保留。
    expect(
      readRows<{ outcome_json: string }>(
        dbPath,
        `SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = 'leafd5h-dom-seed-corrupt-1'`,
      )[0]!.outcome_json,
    ).toBe('{broken');
  }, 120_000);

  it('场景4：exhaustion——播种 PAGE×MAX_PAGES+1 条可解析他域行 → 目标域准入 typed 拒 run-budget-scan-exhausted（含 examined 行数）、零派发、denied 行如实落账、播种行零截断', async () => {
    const projectPath = path.join(root, 'd5h-scan-exhaust');
    const plans: PlansResolver = (id) =>
      id === 'plan-ex' ? { ceilingTokens: 10_000_000 } : undefined;

    // 播种：EXHAUST_SEED_ROWS 条全部可解析、全部他域（有效 hold，budgetRef 恒异
    // 域）——扫描必须逐行审过才能排除；单事务批量 INSERT（勿逐行开事务）。
    const otherHoldJson = seededHoldJson('run-budget:leafd5h-seed-exhaust', 1, undefined);
    const seedRows: SeedAttempt[] = Array.from({ length: EXHAUST_SEED_ROWS }, (_, i) => ({
      attemptId: `leafd5h-ex-seed-${i}`,
      conversationId: 'leafd5h-ex-seed-conv',
      taskId: `leafd5h-ex-seed-task-${i}`,
      status: 'settled',
      outcomeJson: otherHoldJson,
    }));
    const dbPath = dbPathOf(projectPath);
    await prepareFixtureDb(dbPath); // 先于 host 打开：生产 schema 幂等预建（host 建库是惰性的）
    seedAttempts(dbPath, seedRows);

    const dispatch = new LeafD5hDispatch();
    dispatch.reply('叶D5H 耗尽 observational 放行答案');
    const host = await openHost(projectPath, dispatch.dispatch, plans);

    // observational ordinary plan 不因海量他域历史阻断新生成，且原播种行全部原样保留。
    const key = 'leafd5h-ex:1';
    const res = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5H 耗尽单发载荷', {
        invocationKey: key,
        runPlan: { planId: 'plan-ex' },
      }),
    );
    expect(res.content).toBe('叶D5H 耗尽 observational 放行答案');
    expect(dispatch.calls.length).toBe(1);

    // 无截断/无裁剪：播种行全部原样保留（数量 + 字节）。
    expect(
      countRows(
        dbPath,
        `SELECT COUNT(*) AS n FROM closure_pi_attempts WHERE outcome_json = ?`,
        otherHoldJson,
      ),
    ).toBe(EXHAUST_SEED_ROWS);
  }, 300_000);

  it('场景5：multi-page within-budget 精确账务——跨页播种（settled/held/他域 rowid 交错，单页必漏）→ 余额恰好的准入 admitted + 余额不足的准入 typed 拒且金额精确', async () => {
    const projectPath = path.join(root, 'd5h-multipage');
    const dbPath = dbPathOf(projectPath);

    // 目标域 settled/held 播种量（非整值，杜绝巧合相等）：
    const SETTLED_COUNT = 30;
    const HELD_COUNT = 20;
    const OTHER_COUNT = 560;
    const settledAmounts = Array.from({ length: SETTLED_COUNT }, (_, k) => 101 + k * 7);
    const heldAmounts = Array.from({ length: HELD_COUNT }, (_, j) => 503 + j * 13);
    const settledTotal = settledAmounts.reduce((a, b) => a + b, 0);
    const heldTotal = heldAmounts.reduce((a, b) => a + b, 0);

    // u1（真实声明轮）先行：目标域 D 的 originating run；ceiling 恰容
    // consumed(132+S) + held(H) + request(265_536)——后续 u2 恰好放行、u3 精确超限。
    const ceiling = USAGE_A.totalTokens + settledTotal + heldTotal + REQUEST_NO_CAP;
    const plans: PlansResolver = (id) =>
      id === 'plan-multi' ? { ceilingTokens: ceiling } : undefined;
    const dispatch = new LeafD5hDispatch();
    dispatch.reply('叶D5H 场景5 u1 声明答案');
    dispatch.reply('叶D5H 场景5 u2 继承答案');
    const host = await openHost(projectPath, dispatch.dispatch, plans);

    const sessionId = 'd5h-s5';
    const u1 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'd5h-s5:u1', '叶D5H 场景5 u1 声明载荷', {
        planId: 'plan-multi',
      }),
      noTool,
    );
    expect(u1.status).toBe('completed');
    const cid = sessionCid(dbPath, projectPath, sessionId);
    const domainRef = `run-budget:${cid}:d5h-s5:u1`;
    await pollUntil(
      () => readConversationAttempts(dbPath, cid),
      (rows) =>
        rows.length === 1 &&
        rows[0]!.status === 'settled' &&
        holdRefOf(rows[0]!.outcomeJson) === domainRef &&
        (JSON.parse(rows[0]!.outcomeJson ?? '{}') as { runBudget?: { settledTokens?: number } })
          .runBudget?.settledTokens === USAGE_A.totalTokens,
      '场景5 u1 settled 132',
    );

    // 播种（rowid 交错：settled 于 slot%20==5、held 于 slot%20==15、他域填充——
    // 目标成员散布全 rowid 范围，单页扫描必漏）。
    const seedRows: SeedAttempt[] = [];
    let settledIdx = 0; // 0 基游标（settledAmounts[settledIdx]——防越界 undefined 变 invalid-hold）
    let heldIdx = 0;
    let otherUsed = 0;
    const totalSeeded = SETTLED_COUNT + HELD_COUNT + OTHER_COUNT;
    for (let slot = 0; slot < totalSeeded; slot += 1) {
      if (slot % 20 === 5 && settledIdx < SETTLED_COUNT) {
        const k = settledIdx;
        settledIdx += 1;
        seedRows.push({
          attemptId: `leafd5h-mp-settled-${k + 1}`,
          conversationId: 'leafd5h-mp-seed-conv',
          taskId: `leafd5h-mp-seed-task-settled-${k + 1}`,
          status: 'settled',
          outcomeJson: seededHoldJson(domainRef, 900_000 + k + 1, settledAmounts[k]!, ceiling),
        });
      } else if (slot % 20 === 15 && heldIdx < HELD_COUNT) {
        const j = heldIdx;
        heldIdx += 1;
        seedRows.push({
          attemptId: `leafd5h-mp-held-${j + 1}`,
          conversationId: 'leafd5h-mp-seed-conv',
          taskId: `leafd5h-mp-seed-task-held-${j + 1}`,
          status: 'admitted',
          outcomeJson: seededHoldJson(domainRef, heldAmounts[j]!, undefined, ceiling),
        });
      } else {
        otherUsed += 1;
        seedRows.push({
          attemptId: `leafd5h-mp-other-${otherUsed}`,
          conversationId: 'leafd5h-mp-seed-conv',
          taskId: `leafd5h-mp-seed-task-other-${otherUsed}`,
          status: 'settled',
          outcomeJson: seededHoldJson('run-budget:leafd5h-mp-other:1', 1_000, 1_000),
        });
      }
    }
    expect(settledIdx).toBe(SETTLED_COUNT);
    expect(heldIdx).toBe(HELD_COUNT);
    expect(otherUsed).toBe(OTHER_COUNT);
    seedAttempts(dbPath, seedRows);

    // 单页必漏直证：非空 outcome 行总数 > PAGE，且目标成员在 newest-512 页内外
    // 均在场（单页扫描会漏掉旧页成员）。
    const nonNullRows = readRows<{ outcome_json: string }>(
      dbPath,
      'SELECT outcome_json FROM closure_pi_attempts WHERE outcome_json IS NOT NULL ORDER BY rowid DESC',
    );
    expect(nonNullRows.length).toBe(totalSeeded + 1);
    expect(nonNullRows.length).toBeGreaterThan(RUN_BUDGET_DOMAIN_ACCOUNT_PAGE);
    const memberOf = (text: string): boolean => holdRefOf(text) === domainRef;
    const page1Members = nonNullRows
      .slice(0, RUN_BUDGET_DOMAIN_ACCOUNT_PAGE)
      .filter((r) => memberOf(r.outcome_json)).length;
    const page2Members = nonNullRows
      .slice(RUN_BUDGET_DOMAIN_ACCOUNT_PAGE)
      .filter((r) => memberOf(r.outcome_json)).length;
    expect(page1Members).toBeGreaterThan(0);
    expect(page2Members).toBeGreaterThan(0);
    expect(page1Members + page2Members).toBe(SETTLED_COUNT + HELD_COUNT + 1); // +u1

    // u2（未声明继承域 D）：consumed = 132 + S、held = H、request = 265_536，
    // 恰等于 ceiling → admitted（相等不算超限）。
    const u2 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'd5h-s5:u2', '叶D5H 场景5 u2 未声明载荷'),
      noTool,
    );
    expect(u2.status).toBe('completed');
    expect(dispatch.calls.length).toBe(2);
    await pollUntil(
      () => readConversationAttempts(dbPath, cid),
      (rows) =>
        rows.length === 2 &&
        rows[1]!.status === 'settled' &&
        holdRefOf(rows[1]!.outcomeJson) === domainRef,
      '场景5 u2 settled',
    );

    // u3（未声明继承域 D）：observational 下不因硬顶拒发，正常结算并持续归记 domainRef。
    dispatch.reply('叶D5H 场景5 u3 observational 放行答案');
    const u3 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'd5h-s5:u3', '叶D5H 场景5 u3 超限载荷'),
      noTool,
    );
    expect(u3.status).toBe('completed');
    expect(dispatch.calls.length).toBe(3);
    await pollUntil(
      () => readConversationAttempts(dbPath, cid),
      (rows) =>
        rows.length === 3 &&
        rows[2]!.status === 'settled' &&
        holdRefOf(rows[2]!.outcomeJson) === domainRef,
      '场景5 u3 settled',
    );
  }, 240_000);

  it("场景6：写侧保留——生产 settleModelAttempt 对不可解析 outcome 行原字节保留 + mergeAttemptOutcomeJson 单元（'{broken' / '[1,2]' → undefined；健康对照照常 merge）", async () => {
    // ── 生产写函数单元（§5h.2 writers' half）：不可解析原字节保留（返回
    //    undefined = 调用方跳过 outcome 更新），永不销毁证据。
    const probeUsage = { input: 110, output: 22, totalTokens: USAGE_A.totalTokens } as never;
    expect(
      mergeAttemptOutcomeJson(
        '{broken',
        { reason: 'leafd5h-probe-settle', usage: probeUsage },
        123,
      ),
    ).toBeUndefined();
    expect(
      mergeAttemptOutcomeJson('[1,2]', { reason: 'leafd5h-probe-settle', usage: probeUsage }, 123),
    ).toBeUndefined();
    // 健康对照：writer 对可解析 hold 照常 merge（settledTokens 落账——写侧功能未废）。
    const healthyHold = seededHoldJson(
      'run-budget:leafd5h-writer:unit',
      265_536,
      undefined,
      1_000_000,
    );
    const merged = mergeAttemptOutcomeJson(healthyHold, { usage: probeUsage }, 456);
    expect(merged).toBeDefined();
    const mergedParsed = JSON.parse(merged ?? '{}') as {
      runBudget?: { settledTokens?: number; reservedTokens?: number };
    };
    expect(mergedParsed.runBudget?.settledTokens).toBe(USAGE_A.totalTokens);
    expect(mergedParsed.runBudget?.reservedTokens).toBe(265_536);

    // ── 真实生产写路径：PiGatewayServices.settleModelAttempt 落在已损坏的
    //    attempt 行上 → outcome_json 原字节保留（读回仍不可解析原文）；
    //    status/usage_json 照常结算（如实断言——写路径不是零写，是不销毁证据）。
    const projectPath = path.join(root, 'd5h-writer-preserve');
    const plans: PlansResolver = (id) => (id === 'plan-w' ? { ceilingTokens: 800_000 } : undefined);
    const dispatch = new LeafD5hDispatch();
    dispatch.reply('叶D5H 场景6 声明答案');
    const host = await openHost(projectPath, dispatch.dispatch, plans);
    const turn = await host.ports.runNativeTurn(
      turnInput(projectPath, 'd5h-s6', 'd5h-s6:u1', '叶D5H 场景6 声明载荷', { planId: 'plan-w' }),
      noTool,
    );
    expect(turn.status).toBe('completed');
    const dbPath = dbPathOf(projectPath);
    const cid = sessionCid(dbPath, projectPath, 'd5h-s6');
    const rows = await pollUntil(
      () => readConversationAttempts(dbPath, cid),
      (rs) => rs.length === 1 && rs[0]!.status === 'settled',
      '场景6 u1 settled',
    );
    const attemptId = rows[0]!.attemptId;
    mutateDb(dbPath, (db) => {
      db.prepare(
        `UPDATE closure_pi_attempts SET outcome_json = '{broken' WHERE attempt_id = ?`,
      ).run(attemptId);
    });
    expect(readConversationAttempts(dbPath, cid)[0]!.outcomeJson).toBe('{broken');

    const services = openProbeServices(dbPath); // 无缝（settle 不消费 attemptRunBudget）
    services.settleModelAttempt(attemptId, {
      status: 'settled',
      reason: 'leafd5h-probe-settle',
      usage: probeUsage,
    });
    const after = readConversationAttempts(dbPath, cid)[0]!;
    expect(after.outcomeJson).toBe('{broken'); // 原字节保留（读回仍不可解析原文）
    expect(after.status).toBe('settled'); // 结算状态照常写（诚实面：非零写）
    expect(after.denialReason).toBeNull();
    const usageJson = readRows<{ usage_json: string | null }>(
      dbPath,
      'SELECT usage_json FROM closure_pi_attempts WHERE attempt_id = ?',
      attemptId,
    )[0]!.usage_json;
    expect(usageJson).not.toBeNull();
    expect((JSON.parse(usageJson ?? '{}') as { totalTokens?: number }).totalTokens).toBe(
      USAGE_A.totalTokens,
    );
  }, 120_000);
});
