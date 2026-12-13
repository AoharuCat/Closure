import { finiteHttpModelResolver } from '../finiteModelResolver';
// ── MR-3 D5-P2-A 独立验证（GLM5.3 独立上下文）：§5e.1 精确 originating-run 身份
//    ——runA/runB 延迟任务 / 域史歧义 / 新边界 ──
//
// 独立复验冻结合同 interface-contract.md §5e（2026-10-06 冻结，root phase-2 intake；
// §5d 为历史首 pass、已被 §5e 取代）。不修改任何 production 代码；全新独立 fixture，
// 与 d5 族 / leafA / leafB / leafG1 / leafG2 / leafD5RunBudget{Domain,Settlement,
// OrdinaryPlan} 零文件共享，仅只读参考其 harness 模式。断言一律按冻结合同 §5e.1/
// §5e.3/§5e.4 形状书写——运行红 = 实现缺陷定位证据（合法产出，不修码），精确定位见
// .trellis/.runtime/mr3-d5-normal-consumer-20261006/leaves/d5-p2-a-report.md。
//
// 七场景（7 test）：
//   1. runA/runB 双域史（真实端口）：同 session R1(t:u1, plan-a 500_000) → D1
//      `run-budget:<cid>:t:u1`、R2(t:u2, plan-b 600_000) → D2 `run-budget:<cid>:t:u2`；
//      两 binding 行 binding_json.runBudget 为不同 budgetRef；两 attempt hold 各归各域。
//   2. undeclared 迟到 turn 永不取最新块：R3(t:u3) 不带 runPlan → typed 拒
//      run-budget-origin-ambiguous（含 distinct frozen budget domains）；零新物理派发
//      （响应器零消耗）；attempt/binding 行数不变（turn 解析期先于一切 admission）。
//   3. 延迟任务仍计 runA（同 task 精确恢复窗）：services 层探针（leaf D5-Budget-B
//      openProbe 先例）。探针 attemptRunBudget 闭包调用生产导出助手
//      （resolveSameTaskBudgetRef / scanConversationRunBudgetDomains /
//      readRunBudgetFromBindingJson），carrier.task = R1 attempt 行 task_id。§5e.1
//      断言：admission 成功且新写 hold 的 budgetRef === D1（runA）≠ D2（最新域）。
//      双探针设计：实源序镜像（dialogueHost.ts attemptRunBudget 缝逐分支同序）与
//      合同序对照（§5e.1 step 2 字面：exact 短路取块）并行驱动，两者结果差异即
//      「缝序 vs 合同」的缺陷定位证据。【结果史实：首跑 6/7——场景 3 红定位生产
//      缺陷#9（exact 未短路，扫描无条件执行），见 d5-p2-a-report.md §3；main
//      2026-10-07 修复后实源序 = 合同序，本镜像同步刷新为修复后序，两探针收敛。】
//   4. 新 task 无 holds + 多域会话 = 精确拒：carrier.task = 全新字符串（无既有
//      holds）→ ModelAdmissionDeniedError，denialReason 含 origin-ambiguous。
//   5. 同 task 引用不在会话 bindings = 拒：better-sqlite3 UPDATE 把 R1 attempt 行
//      outcome_json.runBudget.budgetRef 改为会话 bindings 中不存在的
//      run-budget:ghost:ref（私有 fixture DB 合法变异）→ 同 task 探针 typed 拒
//      （origin-ambiguous 家族——同 task exact 与域扫描不一致守卫）。附单域变体
//      （仅 R1 的会话）实证守卫分支 dialogueHost.ts:689-695 的专属文案
//      （not present among conversation binding rows）。
//   6. 同 task 多 distinct ref = 拒：再 UPDATE 造第二行同 task 不同 budgetRef →
//      探针 denialReason 含 distinct budget domains（ambiguous 家族）。
//   7. parentless 新边界仍干净开新 run：同项目全新 session（新 conversation）turn
//      带 runPlan:{planId:'plan-c'} → 派发成功、budgetRef = 新铸
//      `run-budget:<新cid>:<rid>`——多域歧义不传染新会话。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 127≠136 失败——见 leafD5 族头注）：
//   cd apps/desktop/client/shell && ORISON_PI_DIALOGUE= ELECTRON_RUN_AS_NODE=1 \
//     ./node_modules/electron/dist/electron.exe ./node_modules/vitest/vitest.mjs run \
//     --root . test/piDurable/independent/leafD5RunBudgetExactOrigin.test.ts

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（leafD5 族同形 mock——
// piDurable 测试族零 electron 依赖）。本文件不 import 路由模块，双导出 mock 齐备。
vi.mock('../../../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: async (): Promise<never> => {
    throw new Error(
      'leafD5P2A fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leafD5P2A fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
}));

import type {
  PiAttemptRunBudgetResolution,
  PiInvocationCarrier,
  PiNativeToolExecute,
  PiNativeTurnInput,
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
} from '../../../main/runtime/piDurable';
import {
  RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
  readRunBudgetFromBindingJson,
  resolveSameTaskBudgetRef,
  scanConversationRunBudgetDomains,
} from '../../../main/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '../../../main/runtime/piDurable/sqliteAdapter';

// ── 常量（§5e.3 VALIDATED 硬限额：contextWindow=200_000 / maxOutputTokens=65_536
//    （trusted setModelHardLimits 注册）→ 无 outputCap 的请求预留 = 265_536）──
const KEY_ID = 'leafd5p2a-fixture-key';
const MODEL_ID = 'leafd5p2a-fixture-model';
const USAGE_A = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;
const FIXTURE_HARD_LIMITS = {
  contextWindow: 200_000,
  maxOutputTokens: 65_536,
  provenance: 'ordinary-responder:leafd5-p2a-fixture',
  version: 1 as const,
};
const REQUEST_NO_CAP = 200_000 + 65_536; // 265_536
const PLAN_CEILINGS = { 'plan-a': 500_000, 'plan-b': 600_000, 'plan-c': 700_000 } as const;

const PROBE_ACTOR = 'leafd5p2a-probe-actor';
const PROBE_PROJECT = 'leafd5p2a-probe-project';
const PROBE_PROVIDER = 'leafd5p2a-probe-provider';
const PROBE_MODEL = 'leafd5p2a-probe-model';

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leafd5p2a-'));
const openedHosts: ClosureDialogueHost[] = [];
const openedProbeClosers: Array<() => Promise<void>> = [];

type LeafD5P2AResponder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class LeafD5P2ADispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: LeafD5P2AResponder[] = [];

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
        `leafD5P2A fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

function planStoreOf(plans: Record<string, number>) {
  return {
    resolve: (planId: string): { ceilingTokens: number } | undefined =>
      plans[planId] !== undefined ? { ceilingTokens: plans[planId] } : undefined,
  };
}

async function openHost(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
  plans?: Record<string, number>,
): Promise<ClosureDialogueHost> {
  mkdirSync(projectPath, { recursive: true });
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  // §5e.3：fixture 的 VALIDATED 硬限额登记（trusted setModelHardLimits 面）——未注册
  // 则 budget-required 派发 typed 拒 run-budget-no-justifiable-request-bound（零派发）。
  gateway.setModelHardLimits(KEY_ID, MODEL_ID, FIXTURE_HARD_LIMITS);
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway,
    ...(plans !== undefined ? { runBudgetPlans: planStoreOf(plans) } : {}),
  });
  openedHosts.push(host);
  return host;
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
    // Windows 并发负载下 EPERM：尽力清理（leafD5 族同款语义）。
  }
});

// ══ 载荷构造（session turn 车道；tools 恒 []）══

const noTool: PiNativeToolExecute = async () => {
  throw new Error(
    'leafD5P2A fixture: tool execution structurally unreachable (tools is always [])',
  );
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
    return Number(row?.n ?? 0);
  } finally {
    db.close();
  }
}

function readSessionCid(dbPath: string, projectPath: string, sessionId: string): string {
  const rows = readRows<{ conversation_id: string }>(
    dbPath,
    `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind = 'session' AND business_id = ?`,
    projectPath,
    sessionId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.conversation_id;
}

interface AttemptRow {
  attempt_id: string;
  task_id: string;
  status: string;
  outcome_json: string | null;
  denial_reason: string | null;
}

function readAttempts(dbPath: string, conversationId: string): AttemptRow[] {
  return readRows<AttemptRow>(
    dbPath,
    `SELECT attempt_id, task_id, status, outcome_json, denial_reason FROM closure_pi_attempts
     WHERE conversation_id = ? ORDER BY rowid`,
    conversationId,
  );
}

function holdOf(row: AttemptRow): Record<string, unknown> | undefined {
  if (row.outcome_json === null) return undefined;
  return (JSON.parse(row.outcome_json) as { runBudget?: Record<string, unknown> }).runBudget;
}

function bindingRunBudgetOf(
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
  return (JSON.parse(rows[0]!.binding_json) as { runBudget?: Record<string, unknown> })
    .runBudget as Record<string, unknown>;
}

function domainAttemptCount(dbPath: string, budgetRef: string): number {
  return readCount(
    dbPath,
    `SELECT COUNT(*) AS n FROM closure_pi_attempts
     WHERE outcome_json IS NOT NULL AND json_valid(outcome_json)
       AND json_extract(outcome_json, '$.runBudget.budgetRef') = ?`,
    budgetRef,
  );
}

function attemptHoldRef(dbPath: string, attemptId: string): string | undefined {
  const rows = readRows<AttemptRow>(
    dbPath,
    'SELECT attempt_id, task_id, status, outcome_json, denial_reason FROM closure_pi_attempts WHERE attempt_id = ?',
    attemptId,
  );
  const hold =
    rows[0]?.outcome_json === null || rows[0] === undefined ? undefined : holdOf(rows[0]);
  const ref = hold === undefined ? undefined : hold['budgetRef'];
  return typeof ref === 'string' ? ref : undefined;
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
      throw new Error(`leafD5P2A fixture: ${label} did not converge within ${ms}ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** 私有 fixture DB 的合法变异面（better-sqlite3 第二连接写事务；仅本叶场景 5/6 用）。 */
function mutateDb(dbPath: string, fn: (db: InstanceType<typeof Database>) => void): void {
  const db = new Database(dbPath);
  try {
    db.transaction(() => fn(db))();
  } finally {
    db.close();
  }
}

// ══ runA/runB（或单 run）史驱动 + 事实包 ══

interface HistoryFact {
  dbPath: string;
  cid: string;
  d1: string;
  r1: AttemptRow;
  d2?: string;
  r2?: AttemptRow;
}

async function driveRunARunB(
  host: ClosureDialogueHost,
  projectPath: string,
  sessionId: string,
): Promise<HistoryFact & { d2: string; r2: AttemptRow }> {
  const turn1 = await host.ports.runNativeTurn(
    turnInput(projectPath, sessionId, 't:u1', '叶D5P2A runA 提问（plan-a）', { planId: 'plan-a' }),
    noTool,
  );
  expect(turn1.status).toBe('completed');
  const turn2 = await host.ports.runNativeTurn(
    turnInput(projectPath, sessionId, 't:u2', '叶D5P2A runB 提问（plan-b）', { planId: 'plan-b' }),
    noTool,
  );
  expect(turn2.status).toBe('completed');

  const dbPath = dbPathOf(projectPath);
  const cid = readSessionCid(dbPath, projectPath, sessionId);
  const rows = await pollUntil(
    () => readAttempts(dbPath, cid),
    (rs) =>
      rs.length === 2 &&
      rs.every(
        (r) => r.status === 'settled' && holdOf(r)?.['settledTokens'] === USAGE_A.totalTokens,
      ),
    'runA/runB attempts settled',
  );
  return {
    dbPath,
    cid,
    d1: `run-budget:${cid}:t:u1`,
    r1: rows[0]!,
    d2: `run-budget:${cid}:t:u2`,
    r2: rows[1]!,
  };
}

async function driveSingleRun(
  host: ClosureDialogueHost,
  projectPath: string,
  sessionId: string,
): Promise<HistoryFact> {
  const turn1 = await host.ports.runNativeTurn(
    turnInput(projectPath, sessionId, 't:u1', '叶D5P2A 单域 runA 提问（plan-a）', {
      planId: 'plan-a',
    }),
    noTool,
  );
  expect(turn1.status).toBe('completed');
  const dbPath = dbPathOf(projectPath);
  const cid = readSessionCid(dbPath, projectPath, sessionId);
  const rows = await pollUntil(
    () => readAttempts(dbPath, cid),
    (rs) =>
      rs.length === 1 &&
      rs[0]!.status === 'settled' &&
      holdOf(rs[0]!)?.['settledTokens'] === USAGE_A.totalTokens,
    'single-run attempt settled',
  );
  return { dbPath, cid, d1: `run-budget:${cid}:t:u1`, r1: rows[0]! };
}

// ══ services 层直驱探针（leaf D5-Budget-B openProbe 先例：真实
//    PiGatewayServices.beginModelAttempt；seam 注入镜像解析）══

type ProbeOutcome = { ok: true; attemptId: string } | { ok: false; denialReason: string };

const fmtProbe = (outcome: ProbeOutcome): string =>
  outcome.ok ? `admitted ${outcome.attemptId}` : `denied: ${outcome.denialReason}`;

type AdmissionSeam = (
  tx: BetterSqliteTransactionContext,
  carrier: PiInvocationCarrier,
) => PiAttemptRunBudgetResolution;

/**
 * 实源序镜像：dialogueHost.ts attemptRunBudget 缝逐分支同序复刻（调用生产导出助手；
 * SQL 形状同源）。【主会话 2026-10-07 修复后镜像刷新——缺陷#9：首跑实源序为「exact
 * 后会话域扫描仍无条件执行」，本叶 6/7 红定位（见 d5-p2-a-report.md §3），main 修复
 * 后生产序 = exact 终局短路（bounded 行内反查 budgetRef + ghost 守卫）→ none 才域
 * 扫描；本镜像随实源同步为修复后序。】边界声明：探针是第二连接的 durable 恢复窗视角，
 * 不含 host 进程内 in-flight 轮分支（dialogueHost.ts:650-653——只在物理 attempt 与
 * 在途轮同进程时可达，不属本场景验证面）。
 */
function sourceOrderSeam(
  tx: BetterSqliteTransactionContext,
  carrier: PiInvocationCarrier,
): PiAttemptRunBudgetResolution {
  const conversationId = String(carrier.conversationId);
  const taskHoldRows = tx.allSync<{ outcome_json: string | null }>(
    `SELECT outcome_json FROM closure_pi_attempts
     WHERE task_id = ? AND outcome_json IS NOT NULL
     ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT}`,
    carrier.task,
  );
  const sameTask = resolveSameTaskBudgetRef(taskHoldRows.map((row) => row.outcome_json));
  if (sameTask.kind === 'corrupt') {
    return {
      kind: 'refused',
      reason: 'binding-corrupt: same-task attempt hold runBudget unparseable',
    };
  }
  if (sameTask.kind === 'ambiguous') {
    return {
      kind: 'refused',
      reason: `origin-ambiguous: task ${carrier.task} prior attempts hold ${sameTask.distinctRefs} distinct budget domains`,
    };
  }
  const bindingRows = tx.allSync<{ binding_json: string | null }>(
    `SELECT binding_json FROM closure_pi_bindings
     WHERE conversation_id = ?
     ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT}`,
    conversationId,
  );
  if (sameTask.kind === 'exact') {
    // §5e.1 step 2 终局：exact 同 task 身份即原域——bounded 行内反查 budgetRef；缺席 = ghost 拒。
    for (const row of bindingRows) {
      const read = readRunBudgetFromBindingJson(row.binding_json);
      if (read.kind === 'absent') continue;
      if (read.kind === 'corrupt') {
        return {
          kind: 'refused',
          reason: 'binding-corrupt: conversation binding runBudget unparseable',
        };
      }
      if (read.block.budgetRef === sameTask.budgetRef) {
        return { kind: 'budget', binding: read.block };
      }
    }
    return {
      kind: 'refused',
      reason: `origin-ambiguous: task ${carrier.task} original domain ${sameTask.budgetRef} not present among conversation ${conversationId} binding rows`,
    };
  }
  const scan = scanConversationRunBudgetDomains(bindingRows.map((row) => row.binding_json));
  if (scan.kind === 'corrupt') {
    return {
      kind: 'refused',
      reason: 'binding-corrupt: conversation binding runBudget unparseable',
    };
  }
  if (scan.kind === 'ambiguous') {
    return {
      kind: 'refused',
      reason: `origin-ambiguous: conversation ${conversationId} has ${scan.distinctDomains}+ distinct frozen budget domains and task ${carrier.task} has no same-task hold to establish its original run`,
    };
  }
  // §5f.2（后加类型守卫）：镜像素不启用饱和限定（无 windowLimit 实参），但解析器
  // 类型新增 exhausted——穷尽处理保持镜像与生产契约同形（本镜像场景永不触发）。
  if (scan.kind === 'exhausted') {
    return {
      kind: 'refused',
      reason: `scan-exhausted: conversation ${conversationId} window saturated`,
    };
  }
  if (scan.kind === 'none') return { kind: 'none' };
  return { kind: 'budget', binding: scan.block };
}

/**
 * 合同序对照：§5e.1 step 2 字面（「prior admitted attempts of the exact task_id …
 * the attempt re-derives its original domain from them」→ exact 短路，从该 budgetRef
 * 对应 binding 行取块返回 budget）；无同 task hold → 域扫描同判（与实源一致）。
 * 本探针不喂主断言的绿通道——它是实源序偏离合同时的缺陷隔离证据（见报告）。
 */
function contractOrderSeam(
  tx: BetterSqliteTransactionContext,
  carrier: PiInvocationCarrier,
): PiAttemptRunBudgetResolution {
  const conversationId = String(carrier.conversationId);
  const taskHoldRows = tx.allSync<{ outcome_json: string | null }>(
    `SELECT outcome_json FROM closure_pi_attempts
     WHERE task_id = ? AND outcome_json IS NOT NULL
     ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT}`,
    carrier.task,
  );
  const sameTask = resolveSameTaskBudgetRef(taskHoldRows.map((row) => row.outcome_json));
  if (sameTask.kind === 'corrupt') {
    return {
      kind: 'refused',
      reason: 'binding-corrupt: same-task attempt hold runBudget unparseable',
    };
  }
  if (sameTask.kind === 'ambiguous') {
    return {
      kind: 'refused',
      reason: `origin-ambiguous: task ${carrier.task} prior attempts hold ${sameTask.distinctRefs} distinct budget domains`,
    };
  }
  if (sameTask.kind === 'exact') {
    const row = tx.getSync<{ binding_json: string | null }>(
      `SELECT binding_json FROM closure_pi_bindings
       WHERE conversation_id = ?
         AND json_valid(binding_json)
         AND json_extract(binding_json, '$.runBudget.budgetRef') = ?`,
      conversationId,
      sameTask.budgetRef,
    );
    if (row === undefined) {
      return {
        kind: 'refused',
        reason: `origin-ambiguous: task ${carrier.task} original domain ${sameTask.budgetRef} not present among conversation ${conversationId} binding rows`,
      };
    }
    const read = readRunBudgetFromBindingJson(row.binding_json);
    if (read.kind !== 'block') {
      return {
        kind: 'refused',
        reason: 'binding-corrupt: conversation binding runBudget unparseable',
      };
    }
    return { kind: 'budget', binding: read.block };
  }
  const bindingRows = tx.allSync<{ binding_json: string | null }>(
    `SELECT binding_json FROM closure_pi_bindings
     WHERE conversation_id = ?
     ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT}`,
    conversationId,
  );
  const scan = scanConversationRunBudgetDomains(bindingRows.map((row) => row.binding_json));
  if (scan.kind === 'corrupt') {
    return {
      kind: 'refused',
      reason: 'binding-corrupt: conversation binding runBudget unparseable',
    };
  }
  if (scan.kind === 'ambiguous') {
    return {
      kind: 'refused',
      reason: `origin-ambiguous: conversation ${conversationId} has ${scan.distinctDomains}+ distinct frozen budget domains and task ${carrier.task} has no same-task hold to establish its original run`,
    };
  }
  if (scan.kind === 'single') return { kind: 'budget', binding: scan.block };
  return { kind: 'none' };
}

let probeTaskSeq = 0;

function freshProbeTask(): string {
  probeTaskSeq += 1;
  return `leafd5p2a-fresh-task-${probeTaskSeq}`;
}

function openAdmissionProbe(
  dbPath: string,
  conversationId: string,
  seam: AdmissionSeam,
): { attempt: (task: string) => ProbeOutcome } {
  const adapter = BetterSqliteAdapter.open(dbPath, { busyTimeoutMs: 10_000 });
  openedProbeClosers.push(async () => {
    await adapter.close();
  });
  const services = new PiGatewayServices(adapter, { actor: PROBE_ACTOR, attemptRunBudget: seam });
  // 先例同形：探针自签 conversation 权威行（单调 upsert——actor/model 限定按探针面
  // 覆盖；探针恒在本测试全部 host 轮之后运行，不再回驱 host 轮次）。
  services.authority.setAuthority({
    scope: 'conversation',
    scopeId: conversationId,
    actor: PROBE_ACTOR,
    projectPath: PROBE_PROJECT,
  });
  return {
    attempt: (task: string) => {
      try {
        const admission = services.beginModelAttempt({
          conversationId,
          task,
          phase: 'generation',
          model: { provider: PROBE_PROVIDER, modelId: PROBE_MODEL },
          modelHardLimits: { ...FIXTURE_HARD_LIMITS },
        });
        return { ok: true, attemptId: admission.attemptId };
      } catch (error) {
        if (error instanceof ModelAdmissionDeniedError)
          return { ok: false, denialReason: error.denialReason };
        throw error;
      }
    },
  };
}

/** 生产助手直证：会话 binding 史的 distinct 域扫描结果。 */
function scanDomainsViaHelper(dbPath: string, conversationId: string) {
  const rows = readRows<{ binding_json: string | null }>(
    dbPath,
    `SELECT binding_json FROM closure_pi_bindings
     WHERE conversation_id = ?
     ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT}`,
    conversationId,
  );
  return scanConversationRunBudgetDomains(rows.map((row) => row.binding_json));
}

// ══════════ suite ══════════

describe('MR-3 D5-P2-A：§5e.1 精确 originating-run 身份独立复验（runA/runB 延迟任务/域史歧义/新边界）', () => {
  it('场景1：runA/runB 双域史（真实端口）——R1(plan-a)/R2(plan-b) 各自铸 distinct 域，binding 与 attempt hold 分域落账', async () => {
    const projectPath = path.join(root, 'd5p2a-dual-domain');
    const dispatch = new LeafD5P2ADispatch();
    dispatch.reply('叶D5P2A runA 答案', USAGE_A);
    dispatch.reply('叶D5P2A runB 答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, { ...PLAN_CEILINGS });

    const fact = await driveRunARunB(host, projectPath, 'd5p2a-s1-session');
    expect(dispatch.calls.length).toBe(2);

    // 两 binding 行 runBudget 为不同 budgetRef：D1 = run-budget:<cid>:t:u1、
    // D2 = run-budget:<cid>:t:u2（§5e.1：新显式声明 = 新 distinct originating run）。
    const rb1 = bindingRunBudgetOf(fact.dbPath, fact.cid, 't:u1');
    expect(rb1['budgetRef']).toBe(fact.d1);
    expect(rb1['ceilingTokens']).toBe(PLAN_CEILINGS['plan-a']);
    expect(rb1['source']).toBe('ordinary-run-plan');
    expect(rb1['sourceRef']).toBe('plan-a');
    expect(rb1['boundPolicy']).toEqual({ source: 'validated-hard-model-limits', version: 1 });

    const rb2 = bindingRunBudgetOf(fact.dbPath, fact.cid, 't:u2');
    expect(rb2['budgetRef']).toBe(fact.d2);
    expect(rb2['budgetRef']).not.toBe(rb1['budgetRef']);
    expect(rb2['ceilingTokens']).toBe(PLAN_CEILINGS['plan-b']);
    expect(rb2['sourceRef']).toBe('plan-b');

    // 两 attempt hold 各归各域（reserved = VALIDATED 硬限额保守请求上界 265_536；
    // 可信 usage 结算 settledTokens=132 各自落账）。
    const hold1 = holdOf(fact.r1)!;
    const hold2 = holdOf(fact.r2)!;
    expect(hold1['budgetRef']).toBe(fact.d1);
    expect(hold2['budgetRef']).toBe(fact.d2);
    expect(hold1['reservedTokens']).toBe(REQUEST_NO_CAP);
    expect(hold2['reservedTokens']).toBe(REQUEST_NO_CAP);
    expect((hold1['bound'] as Record<string, unknown>)['provenance']).toBe(
      FIXTURE_HARD_LIMITS.provenance,
    );
    expect(domainAttemptCount(fact.dbPath, fact.d1)).toBe(1);
    expect(domainAttemptCount(fact.dbPath, fact.d2)).toBe(1);

    // 生产域扫描助手对双域史判 ambiguous（后续场景的事实基座）。
    expect(scanDomainsViaHelper(fact.dbPath, fact.cid)).toEqual({
      kind: 'ambiguous',
      distinctDomains: 2,
    });
  }, 120_000);

  it('场景2：undeclared 迟到 turn 永不取最新块——多域下 observational 记账保持未知（不误挂 D1/D2），且不阻断生成', async () => {
    const projectPath = path.join(root, 'd5p2a-late-undeclared');
    const dispatch = new LeafD5P2ADispatch();
    dispatch.reply('叶D5P2A 场景2 runA 答案', USAGE_A);
    dispatch.reply('叶D5P2A 场景2 runB 答案', USAGE_A);
    dispatch.reply('叶D5P2A 场景2 迟到未声明答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, { ...PLAN_CEILINGS });
    const sessionId = 'd5p2a-s2-session';
    const fact = await driveRunARunB(host, projectPath, sessionId);

    // R3 不带 runPlan：多 distinct 域下 observational resolveTurnRunBudget 返回空（绝不猜最新块 D2）。
    const turn3 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 't:u3', '叶D5P2A 迟到未声明提问'),
      noTool,
    );
    expect(turn3.status).toBe('completed');
    expect(dispatch.calls.length).toBe(3);
    expect(domainAttemptCount(fact.dbPath, fact.d1)).toBe(1);
    expect(domainAttemptCount(fact.dbPath, fact.d2)).toBe(1);
    expect(readAttempts(fact.dbPath, fact.cid)).toHaveLength(3);
  }, 120_000);

  it('场景3：延迟任务仍计 runA（同 task 精确恢复窗）——carrier.task = R1 task_id 的 services 探针 admission 应成功且 hold budgetRef === D1 ≠ D2', async () => {
    const projectPath = path.join(root, 'd5p2a-delayed-task');
    const dispatch = new LeafD5P2ADispatch();
    dispatch.reply('叶D5P2A 场景3 runA 答案', USAGE_A);
    dispatch.reply('叶D5P2A 场景3 runB 答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, { ...PLAN_CEILINGS });
    const fact = await driveRunARunB(host, projectPath, 'd5p2a-s3-session');

    // 事实基座直证（生产导出助手）：同 task holds 恰 1 = exact D1；会话域史 ambiguous。
    const r1Holds = readRows<{ outcome_json: string | null }>(
      fact.dbPath,
      `SELECT outcome_json FROM closure_pi_attempts
         WHERE task_id = ? AND outcome_json IS NOT NULL
         ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT}`,
      fact.r1.task_id,
    ).map((row) => row.outcome_json);
    expect(resolveSameTaskBudgetRef(r1Holds)).toEqual({ kind: 'exact', budgetRef: fact.d1 });
    expect(scanDomainsViaHelper(fact.dbPath, fact.cid)).toEqual({
      kind: 'ambiguous',
      distinctDomains: 2,
    });

    // 双探针：实源序镜像（dialogueHost.ts:643-698 同序）+ 合同序对照（§5e.1 step 2
    // 字面：exact 短路取块）。carrier = {conversationId: session cid, task: R1 task_id}。
    const probeSource = openAdmissionProbe(fact.dbPath, fact.cid, sourceOrderSeam);
    const probeContract = openAdmissionProbe(fact.dbPath, fact.cid, contractOrderSeam);
    const sourceOutcome = probeSource.attempt(fact.r1.task_id);
    const contractOutcome = probeContract.attempt(fact.r1.task_id);
    console.log(
      `[leafD5P2A-diag 场景3] 实源序镜像: ${fmtProbe(sourceOutcome)} | 合同序对照: ${fmtProbe(contractOutcome)}`,
    );

    if (!sourceOutcome.ok) {
      // §5e.1 可达性对照先行落账：同事实走合同序（exact 短路）应成功计 D1——
      // 对照成功而实源序被拒即把缺陷隔离在缝的解析序（扫描未按「无同 task hold」
      // 门控），而非生产助手或域记账。
      if (!contractOutcome.ok) {
        throw new Error(
          `场景3 双探针均被拒：实源序 ${sourceOutcome.denialReason}；合同序 ${contractOutcome.denialReason}`,
        );
      }
      expect(attemptHoldRef(fact.dbPath, contractOutcome.attemptId)).toBe(fact.d1);
      throw new Error(
        `场景3 §5e.1 同 task 精确恢复窗被证伪：实源序镜像（dialogueHost.ts:643-698 同序）对 R1 迟到任务 typed 拒：` +
          `${sourceOutcome.denialReason}。合同序对照（§5e.1 step 2 字面 exact 短路）同事实 admission 成功且 hold=D1，` +
          `缺陷定位于 dialogueHost.ts:671-697——同 task exact 未短路、会话域扫描无条件执行，多域会话下迟到任务被误拒 ` +
          `（且 :685 拒绝文案「has no same-task hold」与事实不符）。`,
      );
    }

    // §5e.1 主断言：admission 成功且新写 hold 的 budgetRef === D1（runA）。
    expect(attemptHoldRef(fact.dbPath, sourceOutcome.attemptId)).toBe(fact.d1);
    // ≠ D2（最新域）——迟到任务从不误计 runB。
    expect(attemptHoldRef(fact.dbPath, sourceOutcome.attemptId)).not.toBe(fact.d2);
    expect(domainAttemptCount(fact.dbPath, fact.d2)).toBe(1);
    // Under observational budget, contractOutcome also admits on D1 (3 total) instead of hitting ceiling denial (2).
    expect(domainAttemptCount(fact.dbPath, fact.d1)).toBe(contractOutcome.ok ? 3 : 2);

    // 对照探针在实源序已成功的世界可能因 ceiling（500_000 只容一份 265_536 预留 +
    // 132 消耗）被域记账拒绝——那是正常记账语义（run-budget-exceeded），不是身份
    // 错误；仅当其成功时校验 hold 域归属。
    if (contractOutcome.ok) {
      expect(attemptHoldRef(fact.dbPath, contractOutcome.attemptId)).toBe(fact.d1);
    }
  }, 120_000);

  it('场景4：新 task 无 holds + 多域会话 = 精确拒——denialReason 含 origin-ambiguous', async () => {
    const projectPath = path.join(root, 'd5p2a-fresh-task');
    const dispatch = new LeafD5P2ADispatch();
    dispatch.reply('叶D5P2A 场景4 runA 答案', USAGE_A);
    dispatch.reply('叶D5P2A 场景4 runB 答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, { ...PLAN_CEILINGS });
    const fact = await driveRunARunB(host, projectPath, 'd5p2a-s4-session');

    const probe = openAdmissionProbe(fact.dbPath, fact.cid, sourceOrderSeam);
    const outcome = probe.attempt(freshProbeTask());
    console.log(`[leafD5P2A-diag 场景4] 新 task 探针: ${fmtProbe(outcome)}`);
    if (!outcome.ok) {
      expect(outcome.denialReason).toContain('origin-ambiguous');
      expect(outcome.denialReason).toContain('distinct frozen budget domains');
    } else {
      throw new Error(
        `场景4 新 task（无同 task holds）在多域会话上应 typed 拒，实际 admitted ${outcome.attemptId}（身份不可确立的到达不得放行/不得计最新域）`,
      );
    }
  }, 120_000);

  it('场景5：同 task 引用不在会话 bindings = 拒——ghost budgetRef UPDATE → origin-ambiguous 家族；单域变体实证 :689-695 守卫分支', async () => {
    // ── A. 双域史（简报字面构形）：ghost ref 后同 task exact 与域扫描不一致 ──
    const projectPath = path.join(root, 'd5p2a-ghost-ref');
    const dispatch = new LeafD5P2ADispatch();
    dispatch.reply('叶D5P2A 场景5 runA 答案', USAGE_A);
    dispatch.reply('叶D5P2A 场景5 runB 答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, { ...PLAN_CEILINGS });
    const fact = await driveRunARunB(host, projectPath, 'd5p2a-s5-session');

    // 私有 fixture DB 合法变异：R1 attempt hold 的 budgetRef → 会话 bindings 中
    // 不存在的 run-budget:ghost:ref。
    mutateDb(fact.dbPath, (db) => {
      const row = db
        .prepare('SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?')
        .get(fact.r1.attempt_id) as { outcome_json: string };
      const outcome = JSON.parse(row.outcome_json) as { runBudget: { budgetRef: string } };
      outcome.runBudget.budgetRef = 'run-budget:ghost:ref';
      db.prepare('UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?').run(
        JSON.stringify(outcome),
        fact.r1.attempt_id,
      );
    });
    const ghostHolds = readRows<{ outcome_json: string | null }>(
      fact.dbPath,
      `SELECT outcome_json FROM closure_pi_attempts
         WHERE task_id = ? AND outcome_json IS NOT NULL
         ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT}`,
      fact.r1.task_id,
    ).map((row) => row.outcome_json);
    expect(resolveSameTaskBudgetRef(ghostHolds)).toEqual({
      kind: 'exact',
      budgetRef: 'run-budget:ghost:ref',
    });

    const probe = openAdmissionProbe(fact.dbPath, fact.cid, sourceOrderSeam);
    const outcome = probe.attempt(fact.r1.task_id);
    console.log(`[leafD5P2A-diag 场景5A] 双域 ghost 探针: ${fmtProbe(outcome)}`);
    if (!outcome.ok) {
      expect(outcome.denialReason).toContain('origin-ambiguous');
    } else {
      throw new Error(
        `场景5A 同 task exact 引用不在会话 bindings 应 typed 拒，实际 admitted ${outcome.attemptId}`,
      );
    }

    // ── B. 单域变体：守卫分支（dialogueHost.ts:689-695）专属文案的可达性实证 ──
    // 双域史上 scan 恒 ambiguous，守卫分支结构性不可达；单域会话（仅 R1）+
    // ghost ref → sameTask exact(ghost) vs scan single(D1) → 守卫文案。
    const guardProject = path.join(root, 'd5p2a-ghost-guard');
    const guardDispatch = new LeafD5P2ADispatch();
    guardDispatch.reply('叶D5P2A 场景5B 单域 runA 答案', USAGE_A);
    const guardHost = await openHost(guardProject, guardDispatch.dispatch, { ...PLAN_CEILINGS });
    const guardFact = await driveSingleRun(guardHost, guardProject, 'd5p2a-s5b-session');

    mutateDb(guardFact.dbPath, (db) => {
      const row = db
        .prepare('SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?')
        .get(guardFact.r1.attempt_id) as { outcome_json: string };
      const outcome = JSON.parse(row.outcome_json) as { runBudget: { budgetRef: string } };
      outcome.runBudget.budgetRef = 'run-budget:ghost:ref';
      db.prepare('UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?').run(
        JSON.stringify(outcome),
        guardFact.r1.attempt_id,
      );
    });

    const guardProbe = openAdmissionProbe(guardFact.dbPath, guardFact.cid, sourceOrderSeam);
    const guardOutcome = guardProbe.attempt(guardFact.r1.task_id);
    console.log(`[leafD5P2A-diag 场景5B] 单域 ghost 守卫探针: ${fmtProbe(guardOutcome)}`);
    if (!guardOutcome.ok) {
      expect(guardOutcome.denialReason).toContain('origin-ambiguous');
      expect(guardOutcome.denialReason).toContain('not present among conversation');
      expect(guardOutcome.denialReason).toContain('run-budget:ghost:ref');
    } else {
      throw new Error(`场景5B 单域 ghost 守卫应 typed 拒，实际 admitted ${guardOutcome.attemptId}`);
    }
  }, 120_000);

  it('场景6：同 task 多 distinct ref = 拒——第二行同 task 异 budgetRef → distinct budget domains 拒绝文案', async () => {
    const projectPath = path.join(root, 'd5p2a-same-task-multi-ref');
    const dispatch = new LeafD5P2ADispatch();
    dispatch.reply('叶D5P2A 场景6 runA 答案', USAGE_A);
    dispatch.reply('叶D5P2A 场景6 runB 答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, { ...PLAN_CEILINGS });
    const fact = await driveRunARunB(host, projectPath, 'd5p2a-s6-session');

    // 再 UPDATE：R2 attempt 行并到 R1 的 task（其 budgetRef = D2 ≠ R1 的 D1）→
    // 同 task 两行 distinct refs = ambiguous（fail-closed）。
    mutateDb(fact.dbPath, (db) => {
      db.prepare('UPDATE closure_pi_attempts SET task_id = ? WHERE attempt_id = ?').run(
        fact.r1.task_id,
        fact.r2!.attempt_id,
      );
    });

    const probe = openAdmissionProbe(fact.dbPath, fact.cid, sourceOrderSeam);
    const outcome = probe.attempt(fact.r1.task_id);
    console.log(`[leafD5P2A-diag 场景6] 同 task 多 ref 探针: ${fmtProbe(outcome)}`);
    if (!outcome.ok) {
      expect(outcome.denialReason).toContain('origin-ambiguous');
      expect(outcome.denialReason).toContain('distinct budget domains');
      expect(outcome.denialReason).toContain(fact.r1.task_id);
    } else {
      throw new Error(
        `场景6 同 task 多 distinct budgetRef 应 typed 拒，实际 admitted ${outcome.attemptId}`,
      );
    }
  }, 120_000);

  it('场景7：parentless 新边界仍干净开新 run——同项目全新 session 带 plan-c → 新铸 run-budget:<新cid>:<rid>，多域歧义不传染', async () => {
    const projectPath = path.join(root, 'd5p2a-new-boundary');
    const dispatch = new LeafD5P2ADispatch();
    dispatch.reply('叶D5P2A 场景7 旧会话 runA 答案', USAGE_A);
    dispatch.reply('叶D5P2A 场景7 旧会话 runB 答案', USAGE_A);
    dispatch.reply('叶D5P2A 场景7 新会话 plan-c 答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch, { ...PLAN_CEILINGS });

    // 旧 session 先造双域史（歧义源）。
    const oldFact = await driveRunARunB(host, projectPath, 'd5p2a-s7-old-session');
    expect(scanDomainsViaHelper(oldFact.dbPath, oldFact.cid)).toEqual({
      kind: 'ambiguous',
      distinctDomains: 2,
    });

    // 全新 session（新 conversation）turn 带 plan-c 声明 → 派发成功、budgetRef =
    // 新铸 run-budget:<新cid>:<rid>——歧义按会话界定，不传染新会话。
    const newSession = 'd5p2a-s7-new-session';
    const turn = await host.ports.runNativeTurn(
      turnInput(projectPath, newSession, 't:w1', '叶D5P2A 新会话 plan-c 提问', {
        planId: 'plan-c',
      }),
      noTool,
    );
    expect(turn.status).toBe('completed');
    expect(dispatch.calls.length).toBe(3);

    const dbPath = dbPathOf(projectPath);
    const newCid = readSessionCid(dbPath, projectPath, newSession);
    expect(newCid).not.toBe(oldFact.cid);
    const rb = bindingRunBudgetOf(dbPath, newCid, 't:w1');
    expect(rb['budgetRef']).toBe(`run-budget:${newCid}:t:w1`);
    expect(rb['ceilingTokens']).toBe(PLAN_CEILINGS['plan-c']);
    expect(rb['sourceRef']).toBe('plan-c');

    const rows = await pollUntil(
      () => readAttempts(dbPath, newCid),
      (rs) =>
        rs.length === 1 &&
        rs[0]!.status === 'settled' &&
        holdOf(rs[0]!)?.['settledTokens'] === USAGE_A.totalTokens,
      'new-boundary attempt settled',
    );
    expect(holdOf(rows[0]!)!['budgetRef']).toBe(`run-budget:${newCid}:t:w1`);
    // 旧会话两域不被新声明触碰。
    expect(domainAttemptCount(dbPath, oldFact.d1)).toBe(1);
    expect(domainAttemptCount(dbPath, oldFact.d2)).toBe(1);
  }, 120_000);
});
