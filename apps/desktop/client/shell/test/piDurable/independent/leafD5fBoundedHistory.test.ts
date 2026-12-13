import { finiteHttpModelResolver } from '../finiteModelResolver';
// ── MR-3 D5 §5f.2 有界史完整性 leaf 5f-B 独立验证（独立 GLM5.3 上下文）──
//
// 独立复验冻结合同 interface-contract.md §5f.2（2026-10-07 root original-contract
// corrections；不修改任何 production 代码；全新独立 fixture，与 d5 族 / leafA /
// leafB / leafG1 / leafG2 / leafD5RunBudget{Domain,Settlement,OrdinaryPlan,
// PlanConflict,ExactOrigin} / 主线 smoke（d5fMainSmoke）零文件共享，仅只读参考其
// harness 模式）。核心命题：task-hold 16 行 / binding 64 行前缀窗**不能**证明完整
// 历史——pre-window 预算域不得被判 none / sole-newer-domain / unbudgeted-dispatch /
// new-mint；饱和/不可证 → typed 拒（scan-exhausted 家族）；有界分页可达完整。
// 运行红 = 实现缺陷定位证据（合法产出，不修码），报告见
// .trellis/.runtime/mr3-d5-normal-consumer-20261006/leaves/5f-b-report.md。
// 〔场景 1 断言更新注记，2026-10-07〕leaf 首跑发现的 unknownPresent 永久 hold 缺陷
// 已由 main 修复（场景 1 内注记）；场景 1 尾部改验修复后固定语义，原始缺陷证据
// （30s hang 转储 + 重启恢复路径 + 定位行号）保留于 5f-b-report.md / validation.json。
//
// 六场景（6 test）：
//   1. 同 task >16 行 keyset 分页至完整：真实端口构 18 行同域 task 史（1 声明 +
//      17 未声明继承，全部 settled）+ 失败轮（unknown 落账 hold 保持）+ 同 requestId
//      重投 fail-closed（submission-payload-conflict）+ 新轮派发成功仍归原域（不铸
//      新域）；DB 合并 task 后（leafD5RunBudgetExactOrigin 场景 6 同款 UPDATE 变异）
//      经【mirror 探针】驱动 §5f.2 缝：18 行全同 ref → admitted 且 hold === 原域；
//      再把更老行（异域 R0）并入同 task → keyset 全量读出 R0 → ambiguous fail-closed
//      （旧 16 前缀窗对照会误判 exact——伪唯一判别证据）。
//   2. 精确 ID 反查不受 64 前缀限制：71 binding 行多域会话（1 声明 + 70 独立声明各
//      铸各域）→ fresh host 重投 u1（同载荷）→ replay 原结果零新派发（turn 侧
//      (cid, requestId) 精确行读命中**最老**行——窗外）；未声明新 turn → typed 拒
//      run-budget-origin-ambiguous（多域窗歧义按 §5f.2 合同不被 exhausted 覆盖——
//      简报字面 scan-exhausted 在多域构形结构性不可达，见报告 §1）；【mirror 探针】
//      实源缝 ordinary ref 精确行读越窗命中 u1 域 → admitted（饱和不拒可证身份）。
//   3. 单域饱和窗（真缝·turn 车道）：1 声明 + 64 未声明继承 = 65 行单域 → fresh
//      host 未声明新 turn → typed 拒 run-budget-scan-exhausted + window saturated
//      （窗内唯一 ≠ 全史唯一）；零行增删零派发；同 host 声明新 turn → 成功铸新域，
//      既有 65 行原样保留。
//   4. 解析器单元（直接调生产导出）：scanConversationRunBudgetDomains /
//      resolveSameTaskBudgetRef 的 windowLimit 饱和语义——超限 + 窗内 none/single/
//      exact → exhausted；超限 + 2 域 → ambiguous（不被覆盖）；恰等限值 → 旧语义；
//      限值缺省 → 旧行为；corrupt 恒 fail-closed（不被 exhausted 覆盖）。
//   5. 零重放/零释放：fresh host 同载荷 replay → DB attempt/binding 原文字节不变、
//      hold reservedTokens 不被改写、answerEntryId 同一、派发计数不变（响应器耗尽
//      自证——任何派发会响亮失败）。
//   6. 非 ordinary ref 窗饱和 typed 拒【mirror·显式 qualify】：65 行单域会话 + 变异
//      u1 hold budgetRef → research-run:…（非 ordinary 格式）→ mirror 探针 → 拒
//      scan-exhausted: binding-history window saturated（非 none / 非新铸）；denied
//      行 outcome_json NULL（零 hold 铸写）。≤64 窗对照变体 → origin-ambiguous
//      （not present among conversation binding rows——饱和是翻转拒绝类别的判据）。
//
// 【mirror 边界总声明】host 公开面（ClosureDialogueHost）仅暴露 ports/mcp/research/
// materials/close——attemptRunBudget 恢复窗路径（dialogueHost.ts:654-768）经端口在
// 单进程测试流结构性不可达：端口驱动的轮恒走 inFlight 分支（:650-653）；失败后同
// requestId 重投被 submission fail-closed 拦；fresh host 重驱被 unknown-residue 守卫
// 拦（gatewayServices.ts:324-332）。故场景 1/2/6 的缝级断言经真实 PiGatewayServices
// 探针 + 本文件 boundedHistorySeam（§5f.2 生产实现逐分支同序复刻，见其声明块）驱动；
// 场景 3/5 及场景 1/2 的全部构形与 turn 侧断言走真实端口。mirror 局限在报告显式
// 标注（mirror 测的是缝逻辑副本——若生产漂移，以生产源码行号为准）。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 127≠136 失败——见 leafD5 族头注）：
//   cd apps/desktop/client/shell && ORISON_PI_DIALOGUE= ELECTRON_RUN_AS_NODE=1 \
//     ./node_modules/electron/dist/electron.exe ./node_modules/vitest/vitest.mjs run \
//     --root . test/piDurable/independent/leafD5fBoundedHistory.test.ts

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（leafD5 族同形 mock——
// piDurable 测试族零 electron 依赖）。三导出齐备（mock 保持模块形状）。
vi.mock('../../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: async (): Promise<never> => {
    throw new Error(
      'leafD5fB fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leafD5fB fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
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
import { createFileRunBudgetPlanStore } from '../../../main/runtime/piDurable/runPlanStore';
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
const KEY_ID = 'leafd5fb-fixture-key';
const MODEL_ID = 'leafd5fb-fixture-model';
const USAGE_A = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;
const FIXTURE_HARD_LIMITS = {
  contextWindow: 200_000,
  maxOutputTokens: 65_536,
  provenance: 'ordinary-responder:leafd5fb-fixture',
  version: 1 as const,
};
const REQUEST_NO_CAP = 200_000 + 65_536; // 265_536
const PLAN_HUGE = 'plan-huge'; // 10_000_000：容 20+ 轮预留/结算不触顶
const PLAN_ALT = 'plan-alt'; // 400_000：异域 R0 用
const PLAN_CEILINGS = { [PLAN_HUGE]: 10_000_000, [PLAN_ALT]: 400_000 } as const;

const PROBE_ACTOR = 'leafd5fb-probe-actor';
const PROBE_PROJECT = 'leafd5fb-probe-project';
const PROBE_PROVIDER = 'leafd5fb-probe-provider';
const PROBE_MODEL = 'leafd5fb-probe-model';

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leafd5fb-'));
const openedHosts: ClosureDialogueHost[] = [];
const openedProbeClosers: Array<() => Promise<void>> = [];

// ══ 私有 plans 文件写入面（fixture 对 `<project>/.orison/run-budget-plans.json`
//    的唯一写路径——生产 renderer 无写口，模拟 root/manual author 磁盘配置）══

function writePlans(projectPath: string, plans: Record<string, { ceilingTokens: number }>): void {
  const orisonDir = path.join(projectPath, '.closure');
  mkdirSync(orisonDir, { recursive: true });
  writeFileSync(
    path.join(orisonDir, 'run-budget-plans.json'),
    JSON.stringify({ schema: 1, plans }),
    'utf-8',
  );
}

/** 开 host：恒配**生产** createFileRunBudgetPlanStore（§5e.4 真实配置路径）+ 注册
 * VALIDATED 硬限额（未注册则 budget-required 派发 typed 拒——非本叶验证面）。 */
async function openHost(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
): Promise<ClosureDialogueHost> {
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  gateway.setModelHardLimits(KEY_ID, MODEL_ID, FIXTURE_HARD_LIMITS);
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway,
    runBudgetPlans: createFileRunBudgetPlanStore(projectPath, () => undefined),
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
    // Windows 并发负载下 EPERM：尽力清理（leafD5 族同款语义）。
  }
});

// ══ 独立 dispatch fixture：脚本响应器耗尽即响亮拒绝后续派发 ══

type LeafD5fBResponder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class LeafD5fBDispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: LeafD5fBResponder[] = [];

  reply(text: string): void {
    this.responders.push(async () => ({
      model: MODEL_ID,
      text,
      finishReason: 'stop' as const,
      usage: { ...USAGE_A },
    }));
  }

  /** 抛非 retryable provider 错误（消息不含 RETRYABLE_PROVIDER_ERROR_PATTERN 词——
   * 单轮失败即终局，不触发 stock retry 链）。 */
  fail(message: string): void {
    this.responders.push(async () => {
      throw new Error(message);
    });
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `leafD5fB fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

// ══ 载荷构造（session turn 车道；tools 恒 []）══

const noTool: PiNativeToolExecute = async () => {
  throw new Error('leafD5fB fixture: tool execution structurally unreachable (tools is always [])');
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

async function driveCompletedTurn(
  host: ClosureDialogueHost,
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  runPlan?: { planId: string },
): Promise<void> {
  const turn = await host.ports.runNativeTurn(
    turnInput(projectPath, sessionId, requestId, userContent, runPlan),
    noTool,
  );
  if (turn.status !== 'completed') {
    const detail = turn.status === 'error' ? `: ${turn.error}` : '';
    throw new Error(
      `leafD5fB fixture: turn ${requestId} expected completed, got ${turn.status}${detail}`,
    );
  }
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

function attemptHoldRef(dbPath: string, attemptId: string): string | undefined {
  const rows = readRows<AttemptRow>(
    dbPath,
    'SELECT attempt_id, task_id, status, outcome_json, denial_reason FROM closure_pi_attempts WHERE attempt_id = ?',
    attemptId,
  );
  const ref = rows[0] === undefined ? undefined : holdOf(rows[0])?.['budgetRef'];
  return typeof ref === 'string' ? ref : undefined;
}

function bindingCount(dbPath: string, conversationId: string): number {
  return readCount(
    dbPath,
    'SELECT COUNT(*) AS n FROM closure_pi_bindings WHERE conversation_id = ?',
    conversationId,
  );
}

function distinctDomainCount(dbPath: string, conversationId: string): number {
  return readCount(
    dbPath,
    `SELECT COUNT(DISTINCT json_extract(binding_json, '$.runBudget.budgetRef')) AS n
     FROM closure_pi_bindings WHERE conversation_id = ?`,
    conversationId,
  );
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

/** 生产域扫描助手的真 DB 直证（LIMIT+1 饱和探针 + windowLimit，与生产调用方同形）。 */
function scanDomainsBounded(dbPath: string, conversationId: string) {
  const rows = readRows<{ binding_json: string | null }>(
    dbPath,
    `SELECT binding_json FROM closure_pi_bindings
     WHERE conversation_id = ?
     ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
    conversationId,
  );
  return scanConversationRunBudgetDomains(
    rows.map((row) => row.binding_json),
    RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  );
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
      throw new Error(`leafD5fB fixture: ${label} did not converge within ${ms}ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** 私有 fixture DB 的合法变异面（better-sqlite3 第二连接写事务；leafD5-P2-A 场景 5/6 同款先例）。 */
function mutateDb(dbPath: string, fn: (db: InstanceType<typeof Database>) => void): void {
  const db = new Database(dbPath);
  try {
    db.transaction(() => fn(db))();
  } finally {
    db.close();
  }
}

// ══ services 层直驱探针（真实 PiGatewayServices.beginModelAttempt；seam 注入
//    §5f.2 镜像解析——见文件头【mirror 边界总声明】）══

type ProbeOutcome = { ok: true; attemptId: string } | { ok: false; denialReason: string };

const fmtProbe = (outcome: ProbeOutcome): string =>
  outcome.ok ? `admitted ${outcome.attemptId}` : `denied: ${outcome.denialReason}`;

type AdmissionSeam = (
  tx: BetterSqliteTransactionContext,
  carrier: PiInvocationCarrier,
) => PiAttemptRunBudgetResolution;

/**
 * 【mirror 边界声明】dialogueHost.ts attemptRunBudget 缝（§5f.2 实现，
 * 643-769 行）逐分支同序复刻，调用生产导出助手、SQL 形状同源：
 *   keyset 分页（页大小 16+1 饱和探针，循环至短页——完整读出后 resolveSameTask
 *   不传 windowLimit）→ corrupt/ambiguous typed 拒 → binding 史 LIMIT 64+1 →
 *   exact：ordinary ref（`run-budget:<cid>:<rid>`）走 (conversation, request)
 *   精确行读（无 LIMIT——不受 64 前缀窗限制）；非 ordinary 走窗内反查 + 窗饱和
 *   scan-exhausted typed 拒 → none：域扫描（windowLimit 64）+ exhausted typed 拒。
 * 边界：探针为第二连接 durable 恢复窗视角，不含 host 进程内 hostState/closed 与
 * 在途轮分支（dialogueHost.ts:647-653——物理 attempt 与在途轮同进程时才可达）。
 * 本镜像若与生产代码漂移，以生产源码行号为准（报告显式标注）。
 */
function boundedHistorySeam(
  tx: BetterSqliteTransactionContext,
  carrier: PiInvocationCarrier,
): PiAttemptRunBudgetResolution {
  const conversationId = String(carrier.conversationId);
  // 恢复窗①（§5f.2）：同 task 既有 holds 的精确原域引用——keyset 分页至完整。
  const taskHoldRows: Array<{ outcome_json: string | null }> = [];
  {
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
  }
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
     ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
    conversationId,
  );
  if (sameTask.kind === 'exact') {
    const ordinaryRefPrefix = `run-budget:${conversationId}:`;
    if (sameTask.budgetRef.startsWith(ordinaryRefPrefix)) {
      const rid = sameTask.budgetRef.slice(ordinaryRefPrefix.length);
      const ownRows = tx.allSync<{ binding_json: string | null }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ? ORDER BY rowid DESC',
        conversationId,
        rid,
      );
      for (const row of ownRows) {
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
        reason: `origin-ambiguous: task ${carrier.task} original domain ${sameTask.budgetRef} has no binding row at its exact (conversation, request) identity`,
      };
    }
    // 非 ordinary 格式 ref（research-run 等）：有界窗反查；窗饱和未命中 = 不可证缺席。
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
    if (bindingRows.length > RUN_BUDGET_DOMAIN_SCAN_LIMIT) {
      return {
        kind: 'refused',
        reason: `scan-exhausted: conversation ${conversationId} binding-history window saturated (${RUN_BUDGET_DOMAIN_SCAN_LIMIT}+ rows); original domain ${sameTask.budgetRef} not provable within bounded window`,
      };
    }
    return {
      kind: 'refused',
      reason: `origin-ambiguous: task ${carrier.task} original domain ${sameTask.budgetRef} not present among conversation ${conversationId} binding rows`,
    };
  }
  // 恢复窗②（sameTask = none）：distinct 域扫描——窗饱和时 none/single 均不可证。
  const scan = scanConversationRunBudgetDomains(
    bindingRows.map((row) => row.binding_json),
    RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  );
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
  if (scan.kind === 'exhausted') {
    return {
      kind: 'refused',
      reason: `scan-exhausted: conversation ${conversationId} binding-history window saturated (${scan.windowLimit}+ rows); ${carrier.task} has no same-task hold and domain history cannot be proven complete within the bounded window`,
    };
  }
  if (scan.kind === 'none') return { kind: 'none' };
  return { kind: 'budget', binding: scan.block };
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
  // 先例同形：探针自签 conversation 权威行（单调 upsert；探针恒在该会话全部 host
  // 轮之后运行，不再回驱 host 轮次）。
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

// ══ 场景 4 数据构造（生产 hold/binding 块形状；纯函数单元输入）══

function bindingJsonWith(
  budgetRef: string,
  ceilingTokens = 500_000,
  sourceRef = 'plan-unit',
): string {
  return JSON.stringify({
    runBudget: {
      budgetRef,
      version: 1,
      unit: 'total-tokens',
      ceilingTokens,
      source: 'ordinary-run-plan',
      sourceRef,
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    },
  });
}

const BINDING_JSON_ABSENT = JSON.stringify({
  role: 'user',
  content: 'legacy row without budget metadata',
});
const BINDING_JSON_CORRUPT = JSON.stringify({
  runBudget: { budgetRef: 'corrupt-block', version: 9 },
});

function outcomeJsonWithHold(budgetRef: string, reservedTokens = 265_536): string {
  return JSON.stringify({
    runBudget: {
      budgetRef,
      version: 1,
      unit: 'total-tokens',
      ceilingTokens: 10_000_000,
      reservedTokens,
      bound: {
        source: 'validated-hard-model-limits',
        provenance: 'unit:leafd5fb',
        contextWindow: 200_000,
        maxOutputTokens: 65_536,
        requestAmount: reservedTokens,
      },
    },
  });
}

const OUTCOME_JSON_NO_HOLD = JSON.stringify({ reason: 'legacy attempt without runBudget hold' });
const OUTCOME_JSON_CORRUPT_HOLD = JSON.stringify({
  runBudget: { budgetRef: 'corrupt-hold', version: 7 },
});

function repeated<T>(value: T, count: number): T[] {
  return Array.from({ length: count }, () => value);
}

// ══════════ suite ══════════

describe('MR-3 D5 leaf 5f-B：§5f.2 有界史完整性独立复验（keyset 分页/精确反查越窗/单域饱和/解析器单元/零重放/非 ordinary 饱和）', () => {
  it('场景1：同 task >16 行 keyset 分页至完整——真实端口构 18 行同域 + 失败轮 unknown hold 保持 + 重投 fail-closed + 新轮归原域；mirror 探针 18 行全同 ref 准入、更老异域行并入后 ambiguous fail-closed（旧 16 前缀窗对照误判 exact）', async () => {
    const projectPath = path.join(root, 'd5fb-keyset');
    writePlans(projectPath, {
      [PLAN_HUGE]: { ceilingTokens: PLAN_CEILINGS[PLAN_HUGE] },
      [PLAN_ALT]: { ceilingTokens: PLAN_CEILINGS[PLAN_ALT] },
    });
    const dispatch = new LeafD5fBDispatch();
    // z0 异域轮先行（rowid 全局最小 = 判别构形的「更老异域行」真实时序来源）。
    dispatch.reply('叶5f-B 场景1 z0 异域答案');
    dispatch.reply('叶5f-B 场景1 u1 声明答案');
    for (let i = 2; i <= 18; i += 1) dispatch.reply(`叶5f-B 场景1 未声明继承答案 u${i}`);
    dispatch.fail('leafD5fB fixture: deliberate non-retryable provider refusal for k:f1');
    dispatch.reply('叶5f-B 场景1 f2 重投成功答案');
    const host = await openHost(projectPath, dispatch.dispatch);
    console.log('[leafD5fB-diag 场景1] host open');

    // 异域 R0（另一会话，plan-alt；先于主会话一切轮驱动 → r0 行 rowid 全局最小）：
    // 判别构形「更老异域行」的时序来源——旧 16 前缀窗（DESC）结构性读不到它。
    const altSessionId = 'd5fb-s1-alt-session';
    await driveCompletedTurn(host, projectPath, altSessionId, 'z:u0', '叶5f-B 场景1 异域声明载荷', {
      planId: PLAN_ALT,
    });
    const altCid = readSessionCid(dbPathOf(projectPath), projectPath, altSessionId);
    console.log('[leafD5fB-diag 场景1] z0 done（先行异域轮）');

    const sessionId = 'd5fb-s1-session';
    const u1Content = '叶5f-B 场景1 u1 声明载荷（plan-huge）';
    await driveCompletedTurn(host, projectPath, sessionId, 'k:u1', u1Content, {
      planId: PLAN_HUGE,
    });
    console.log('[leafD5fB-diag 场景1] u1 done');
    for (let i = 2; i <= 18; i += 1) {
      await driveCompletedTurn(
        host,
        projectPath,
        sessionId,
        `k:u${i}`,
        `叶5f-B 场景1 未声明载荷 u${i}`,
      );
    }
    console.log('[leafD5fB-diag 场景1] u2..u18 done');

    // 失败轮（未声明继承原域）：attempt 落 unknown、hold 保持（runBudget 不因失败抹除）。
    console.log('[leafD5fB-diag 场景1] f1 turn start');
    const f1Turn = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'k:f1', '叶5f-B 场景1 失败轮载荷'),
      noTool,
    );
    console.log(
      `[leafD5fB-diag 场景1] f1 turn resolved: ${f1Turn.status}${f1Turn.status === 'error' ? `: ${f1Turn.error}` : ''}`,
    );
    expect(f1Turn.status).toBe('error');
    if (f1Turn.status !== 'error') throw new Error('场景1: f1 expected error status');
    expect(f1Turn.error).toContain('unanswered');

    // 同 requestId 同载荷重投：D-PORT-02 fail-closed——submission-payload-conflict
    // （简报字面「×17 同 task 重投」机制结构性不可达；一次重投即证该守卫语义）。
    console.log('[leafD5fB-diag 场景1] f1Retry turn start');
    const f1Retry = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'k:f1', '叶5f-B 场景1 失败轮载荷'),
      noTool,
    );
    console.log(
      `[leafD5fB-diag 场景1] f1Retry turn resolved: ${f1Retry.status}${f1Retry.status === 'error' ? `: ${f1Retry.error}` : ''}`,
    );
    expect(f1Retry.status).toBe('error');
    if (f1Retry.status !== 'error') throw new Error('场景1: f1Retry expected error status');
    expect(f1Retry.error).toContain('submission-conflict');
    expect(f1Retry.error).toContain('submission-payload-conflict');
    expect(dispatch.calls.length).toBe(20); // z0 + u1..u18 + f1（重投零派发）
    console.log(
      `[leafD5fB-diag 场景1] f1Retry assertions done, dispatch.calls=${dispatch.calls.length}`,
    );

    // 新轮（新 requestId、成功响应器）：域史仍单域 → 继承原域 D1，attempt hold
    // budgetRef === 原域（不铸新域）——失败后新轮归原域的端口级证明。
    // 〔缺陷已修复·断言更新注记〕本 leaf 独立验证首跑（2026-10-07）发现缺陷：
    // provider 失败轮 settleFailure 落 attempt='unknown' 并 markUnknownPresent
    // （models.ts:257）后，域门 trustedBlock（boundary.ts:271-273）对同会话一切
    // 后续 admission hold（unknown-effect-pending），而 clearUnknownPresent
    // （gatewayServices.ts:832）全仓库无生产调用方——同进程内不可恢复。原始缺陷
    // 证据（30s hang 转储 + 重启恢复路径）见 5f-b-report.md / validation.json，
    // 不在此重述。main 同日修复：models wrapper 三处 settled 成功点 + executeTurn
    // 终局 error/aborted 返回点 clearUnknownPresent（护照语义不弱化——同 task
    // 再驱仍被 unknownResidue DB 守卫 typed 拒，见上 f1Retry 与 leaf 5f-B2）。
    // 本断言为修复后固定语义：f2 同进程内完成（无需重启）、恰 1 次物理派发、
    // f1 unknown 轮保守账原样（hold 保持原域、下方行断言覆盖）。
    const dbPath = dbPathOf(projectPath);
    const cid = readSessionCid(dbPath, projectPath, sessionId);
    const f2Turn = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'k:f2', '叶5f-B 场景1 f2 新轮载荷'),
      noTool,
    );
    expect(f2Turn.status).toBe('completed');
    if (f2Turn.status !== 'completed') throw new Error('场景1: f2 expected completed');
    console.log('[leafD5fB-diag 场景1] f2 done（修复后：失败轮后同进程新轮直接放行）');

    // z0 已先行（见上）——此处无后置异域轮。

    const d1 = `run-budget:${cid}:k:u1`;
    const r0 = `run-budget:${altCid}:z:u0`;

    // 计数：20 attempt 行（u1..u18 + f1 + f2，f2 修复后直接完成）+ 20 binding 行
    // （每轮各一）。缺陷路径（+重启 drain/+k:f2b）已随修复移除。
    const expectedRows = 20;
    const rows = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) =>
        rs.length === expectedRows &&
        rs[18]!.status === 'unknown' &&
        rs.at(-1)!.status === 'settled',
      `场景1 attempts settled (${expectedRows} rows, f1 unknown, last settled)`,
    );
    console.log('[leafD5fB-diag 场景1] poll done');
    expect(dispatch.calls.length).toBe(21); // z0+u1..u18+f1=20；+f2（恰 1 次，无重启派发）
    expect(holdOf(rows[18]!)?.['budgetRef']).toBe(d1); // unknown 轮 hold 保持原域
    expect(rows.at(-1)!.status).toBe('settled');
    expect(holdOf(rows.at(-1)!)?.['budgetRef']).toBe(d1); // 新轮归原域（不铸新域）
    for (const row of rows) expect(holdOf(row)?.['budgetRef']).toBe(d1);
    expect(bindingCount(dbPath, cid)).toBe(20);
    expect(domainAttemptCount(dbPath, d1)).toBe(expectedRows);

    const altRows = readAttempts(dbPath, altCid);
    expect(altRows).toHaveLength(1);
    expect(altRows[0]!.status).toBe('settled');
    expect(holdOf(altRows[0]!)?.['budgetRef']).toBe(r0);
    expect(domainAttemptCount(dbPath, r0)).toBe(1);

    // ── DB 合并变异（私有 fixture 合法变异；leafD5-P2-A 场景 6 同款 UPDATE）：
    //    u2..u18 的 attempt 行并入 u1 的 task → 同 task 18 行全部同 budgetRef。
    const t1 = rows[0]!.task_id;
    mutateDb(dbPath, (db) => {
      const stmt = db.prepare('UPDATE closure_pi_attempts SET task_id = ? WHERE attempt_id = ?');
      for (const row of rows.slice(1, 18)) stmt.run(t1, row.attempt_id);
    });
    console.log('[leafD5fB-diag 场景1] coalesce mutate done');
    const taskRowTexts = readRows<{ outcome_json: string | null }>(
      dbPath,
      `SELECT outcome_json FROM closure_pi_attempts
         WHERE task_id = ? AND outcome_json IS NOT NULL ORDER BY rowid`,
      t1,
    );
    expect(taskRowTexts).toHaveLength(18); // ≥18 同 task 行（简报计数达成）
    expect(resolveSameTaskBudgetRef(taskRowTexts.map((row) => row.outcome_json))).toEqual({
      kind: 'exact',
      budgetRef: d1,
    });

    // ──【mirror 探针·场景 1】§5f.2 缝：keyset 分页读全 18 行 → exact(d1) → ordinary
    //    ref 精确行读 → admitted 且 hold === 原域（>16 行不因前缀窗误判/误拒）。
    const probe = openAdmissionProbe(dbPath, cid, boundedHistorySeam);
    const positive = probe.attempt(t1);
    console.log(`[leafD5fB-diag 场景1-positive] 18 行同域 mirror 探针: ${fmtProbe(positive)}`);
    if (!positive.ok) {
      throw new Error(
        `场景1 §5f.2 同 task keyset 恢复窗被证伪：18 行全同 ref 的任务应 admitted，实际 denied: ${positive.denialReason}`,
      );
    }
    expect(attemptHoldRef(dbPath, positive.attemptId)).toBe(d1);
    expect(attemptHoldRef(dbPath, positive.attemptId)).not.toBe(r0);
    expect(domainAttemptCount(dbPath, d1)).toBe(expectedRows + 1); // 全部真实行 + 探针恢复 hold

    // 旧 16 前缀窗对照（生产助手 + 截断行集）：同构形旧语义亦 exact——分页的价值
    // 由下方判别构形证明（旧窗会漏读更老异域行制造伪唯一）。
    const oldWindowPositive = resolveSameTaskBudgetRef(
      readRows<{ outcome_json: string | null }>(
        dbPath,
        `SELECT outcome_json FROM closure_pi_attempts
           WHERE task_id = ? AND outcome_json IS NOT NULL ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT}`,
        t1,
      ).map((row) => row.outcome_json),
    );
    expect(oldWindowPositive).toEqual({ kind: 'exact', budgetRef: d1 });

    // ── 判别构形：把更老的异域行（R0）并入同 task（rowid 最小 = 分页最后一页才
    //    读到）。§5f.2 keyset 必须读全 → ambiguous fail-closed；旧 16 前缀窗只见
    //    最新 16 行（全 d1）→ exact（伪唯一——会把该任务误并入 d1 域）。
    mutateDb(dbPath, (db) => {
      db.prepare('UPDATE closure_pi_attempts SET task_id = ? WHERE attempt_id = ?').run(
        t1,
        altRows[0]!.attempt_id,
      );
    });
    const discriminated = probe.attempt(t1);
    console.log(
      `[leafD5fB-diag 场景1-discriminating] 更老异域行并入后 mirror 探针: ${fmtProbe(discriminated)}`,
    );
    if (discriminated.ok) {
      throw new Error(
        `场景1 判别构形被证伪：同 task 持 2 个 distinct budgetRef（d1 + 更老 r0）应 ambiguous fail-closed，实际 admitted ${discriminated.attemptId}（keyset 未读全 / 伪唯一）`,
      );
    }
    expect(discriminated.denialReason).toContain('origin-ambiguous');
    expect(discriminated.denialReason).toContain('distinct budget domains');
    expect(discriminated.denialReason).toContain(t1);
    // 旧前缀窗对照实证伪唯一：只见最新 16 行（全 d1）→ exact——若生产仍用前缀窗，
    // 上面的 denial 不会发生而这里会成立；两断言并存 = keyset 完整性的判别证据。
    const oldWindowDiscriminated = resolveSameTaskBudgetRef(
      readRows<{ outcome_json: string | null }>(
        dbPath,
        `SELECT outcome_json FROM closure_pi_attempts
           WHERE task_id = ? AND outcome_json IS NOT NULL ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT}`,
        t1,
      ).map((row) => row.outcome_json),
    );
    console.log(
      `[leafD5fB-diag 场景1-discriminating] 旧 16 前缀窗解析（伪唯一基线）: ${JSON.stringify(oldWindowDiscriminated)}`,
    );
    expect(oldWindowDiscriminated).toEqual({ kind: 'exact', budgetRef: d1 });
  }, 240_000);

  it('场景2：精确 ID 反查不受 64 前缀限制——71 binding 行多域会话 fresh host 重投 u1 同载荷 → replay 原结果零新派发；未声明新 turn → origin-ambiguous（多域窗歧义不被 exhausted 覆盖）；mirror 探针 ordinary ref 越窗精确行读 → admitted', async () => {
    const projectPath = path.join(root, 'd5fb-exact-beyond-window');
    writePlans(projectPath, { [PLAN_HUGE]: { ceilingTokens: PLAN_CEILINGS[PLAN_HUGE] } });
    const dispatch = new LeafD5fBDispatch();
    dispatch.reply('叶5f-B 场景2 u1 声明答案');
    for (let i = 2; i <= 71; i += 1) dispatch.reply(`叶5f-B 场景2 独立声明答案 d${i}`);
    let host = await openHost(projectPath, dispatch.dispatch);

    const sessionId = 'd5fb-s2-session';
    const u1Content = '叶5f-B 场景2 u1 声明载荷（plan-huge）';
    const first = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'm:u1', u1Content, { planId: PLAN_HUGE }),
      noTool,
    );
    expect(first.status).toBe('completed');
    if (first.status !== 'completed') throw new Error('场景2: u1 expected completed');
    for (let i = 2; i <= 71; i += 1) {
      await driveCompletedTurn(
        host,
        projectPath,
        sessionId,
        `m:d${i}`,
        `叶5f-B 场景2 独立声明载荷 d${i}`,
        { planId: PLAN_HUGE },
      );
    }

    const dbPath = dbPathOf(projectPath);
    const cid = readSessionCid(dbPath, projectPath, sessionId);
    const d1 = `run-budget:${cid}:m:u1`;
    expect(dispatch.calls.length).toBe(71);
    expect(readAttempts(dbPath, cid)).toHaveLength(71);
    expect(bindingCount(dbPath, cid)).toBe(71);
    expect(distinctDomainCount(dbPath, cid)).toBe(71); // u1 + 70 独立声明各铸各域
    // 64 行前缀窗（生产 LIMIT+1 探针）饱和：u1 的域行（rowid 最老）在窗外。
    expect(
      readRows<{ binding_json: string | null }>(
        dbPath,
        `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
        cid,
      ),
    ).toHaveLength(65);

    // ── fresh host（关旧开新；响应器耗尽——任何派发响亮失败）。
    await closeHost(host);
    host = await openHost(projectPath, dispatch.dispatch);

    // 同载荷重投 u1：turn 侧 (cid, 'm:u1') 精确行读命中**最老**行（64 前缀窗外）
    // → replay 原结果零新派发。若精确读受前缀窗限制，解析会落入域扫描 → 多域
    // ambiguous typed 拒 → replay 失败——本断言即「精确反查不受前缀限制」的端口级
    // 判别证据。
    const replay = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'm:u1', u1Content, { planId: PLAN_HUGE }),
      noTool,
    );
    expect(replay.status).toBe('completed');
    if (replay.status !== 'completed') throw new Error('场景2: replay expected completed');
    expect(replay.answerEntryId).toBe(first.answerEntryId); // 同一冻结答案
    expect(dispatch.calls.length).toBe(71);
    expect(readAttempts(dbPath, cid)).toHaveLength(71);
    expect(bindingCount(dbPath, cid)).toBe(71);

    // 未声明新 turn：多域窗下 observational resolveTurnRunBudget 保持未知（不误挂任一旧域，也不阻断新生成）。
    dispatch.reply('叶5f-B 场景2 未声明新轮答案');
    const undeclared = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'm:u99', '叶5f-B 场景2 未声明新轮载荷'),
      noTool,
    );
    expect(undeclared.status).toBe('completed');
    expect(dispatch.calls.length).toBe(72);
    const afterUndeclared = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 72 && rs[71]!.status === 'settled',
      '场景2 u99 settled',
    );
    expect(holdOf(afterUndeclared[71]!)).toBeUndefined();
    expect(bindingCount(dbPath, cid)).toBe(72);

    // ──【mirror 探针·场景 2】§5f.2 缝 ordinary 分支：u1 真实 task（1 行 hold、
    //    settled）→ sameTask exact(d1) → `run-budget:<cid>:m:u1` → (cid, 'm:u1')
    //    精确行读（无 LIMIT）越窗命中最老行 → admitted、hold === d1。若缝的
    //    ordinary 反查被 64 前缀窗限制，d1 行在窗外 → 拒绝（scan-exhausted）——
    //    admitted 即缝级判别证据（饱和窗不拒可证身份）。
    const u1Row = readAttempts(dbPath, cid)[0]!;
    expect(holdOf(u1Row)?.['budgetRef']).toBe(d1);
    const probe = openAdmissionProbe(dbPath, cid, boundedHistorySeam);
    const outcome = probe.attempt(u1Row.task_id);
    console.log(
      `[leafD5fB-diag 场景2] ordinary ref 越窗精确行读 mirror 探针: ${fmtProbe(outcome)}`,
    );
    if (!outcome.ok) {
      throw new Error(
        `场景2 §5f.2 ordinary 精确反查越窗被证伪：u1 域行在 64 前缀窗外，(conversation, request) 精确行读应命中并 admitted，实际 denied: ${outcome.denialReason}`,
      );
    }
    expect(attemptHoldRef(dbPath, outcome.attemptId)).toBe(d1);
    expect(readAttempts(dbPath, cid)).toHaveLength(73); // u99 + 探针恢复 hold
    expect(bindingCount(dbPath, cid)).toBe(72); // 探针零新 binding 行
  }, 360_000);

  it('场景3：单域饱和窗（真缝·turn 车道）——65 行单域 fresh host 未声明新 turn → run-budget-scan-exhausted + window saturated、零行增删零派发；同 host 声明新 turn → 成功铸新域、既有 65 行原样保留', async () => {
    const projectPath = path.join(root, 'd5fb-single-domain-saturation');
    writePlans(projectPath, { [PLAN_HUGE]: { ceilingTokens: PLAN_CEILINGS[PLAN_HUGE] } });
    const dispatch = new LeafD5fBDispatch();
    dispatch.reply('叶5f-B 场景3 u1 声明答案');
    for (let i = 2; i <= 65; i += 1) dispatch.reply(`叶5f-B 场景3 未声明继承答案 u${i}`);
    dispatch.reply('叶5f-B 场景3 u67 新域声明答案');
    let host = await openHost(projectPath, dispatch.dispatch);

    const sessionId = 'd5fb-s3-session';
    await driveCompletedTurn(host, projectPath, sessionId, 'w:u1', '叶5f-B 场景3 u1 声明载荷', {
      planId: PLAN_HUGE,
    });
    for (let i = 2; i <= 65; i += 1) {
      await driveCompletedTurn(
        host,
        projectPath,
        sessionId,
        `w:u${i}`,
        `叶5f-B 场景3 未声明载荷 u${i}`,
      );
    }

    const dbPath = dbPathOf(projectPath);
    const cid = readSessionCid(dbPath, projectPath, sessionId);
    const d1 = `run-budget:${cid}:w:u1`;
    expect(dispatch.calls.length).toBe(65);
    const rows = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 65 && rs.every((r) => r.status === 'settled'),
      '场景3 65 attempts settled',
    );
    expect(bindingCount(dbPath, cid)).toBe(65);
    expect(distinctDomainCount(dbPath, cid)).toBe(1); // 单域（65 行同 budgetRef）
    for (const row of rows) expect(holdOf(row)?.['budgetRef']).toBe(d1);
    // 生产助手直证：65 行 + LIMIT+1 探针 + windowLimit 64 → exhausted（真 DB 行）。
    expect(scanDomainsBounded(dbPath, cid)).toEqual({
      kind: 'exhausted',
      windowLimit: RUN_BUDGET_DOMAIN_SCAN_LIMIT,
    });

    // ── fresh host：饱和窗下 observational 未声明 turn 不盲猜 d1 也不阻断新生成。
    await closeHost(host);
    host = await openHost(projectPath, dispatch.dispatch);

    dispatch.reply('叶5f-B 场景3 u66 未声明饱和窗答案');
    const unattached = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'w:u66', '叶5f-B 场景3 未声明新轮载荷'),
      noTool,
    );
    expect(unattached.status).toBe('completed');
    expect(dispatch.calls.length).toBe(66);
    const afterU66 = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 66 && rs[65]!.status === 'settled',
      '场景3 u66 attempt settled',
    );
    expect(holdOf(afterU66[65]!)).toBeUndefined();
    expect(bindingCount(dbPath, cid)).toBe(66);
    expect(domainAttemptCount(dbPath, d1)).toBe(65); // 既有 65 行原样保留，未误挂 d1

    // 同 host 声明同 plan 新 turn → 成功铸**新**域（窗饱和不阻断显式声明）。
    const declared = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'w:u67', '叶5f-B 场景3 u67 新域声明载荷', {
        planId: PLAN_HUGE,
      }),
      noTool,
    );
    expect(declared.status).toBe('completed');
    expect(dispatch.calls.length).toBe(67);
    const d67 = `run-budget:${cid}:w:u67`;
    const after = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 67 && rs[66]!.status === 'settled',
      '场景3 u67 attempt settled',
    );
    expect(holdOf(after[66]!)?.['budgetRef']).toBe(d67);
    expect(bindingCount(dbPath, cid)).toBe(67);
    expect(distinctDomainCount(dbPath, cid)).toBe(2);
    expect(domainAttemptCount(dbPath, d1)).toBe(65); // 原域 65 行原样保留
    expect(domainAttemptCount(dbPath, d67)).toBe(1);
  }, 300_000);

  it('场景4：解析器单元（直接调生产导出）——windowLimit 饱和限定：超限+单域/零域 → exhausted；超限+多域 → ambiguous（不被覆盖）；恰等限值 → 旧语义；限值缺省 → 旧行为；corrupt 恒 fail-closed', () => {
    const d1Block = bindingJsonWith('run-budget:unit:d1');
    const d2Block = bindingJsonWith('run-budget:unit:d2', 600_000, 'plan-unit-b');

    // ── scanConversationRunBudgetDomains ──
    // (a) 超限 + 单域 → exhausted（窗内唯一不得充当全史唯一）。
    expect(
      scanConversationRunBudgetDomains(repeated(d1Block, 65), RUN_BUDGET_DOMAIN_SCAN_LIMIT),
    ).toEqual({
      kind: 'exhausted',
      windowLimit: RUN_BUDGET_DOMAIN_SCAN_LIMIT,
    });
    // (b) 超限 + 零域（全 absent 行）→ exhausted（前缀缺席不得充当已证缺席）。
    expect(
      scanConversationRunBudgetDomains(
        repeated(BINDING_JSON_ABSENT, 65),
        RUN_BUDGET_DOMAIN_SCAN_LIMIT,
      ),
    ).toEqual({
      kind: 'exhausted',
      windowLimit: RUN_BUDGET_DOMAIN_SCAN_LIMIT,
    });
    // (c) 超限 + 2 域 → ambiguous（§5f.2：corrupt/ambiguous 不受饱和限定影响）。
    expect(
      scanConversationRunBudgetDomains(
        [...repeated(d1Block, 32), ...repeated(d2Block, 33)],
        RUN_BUDGET_DOMAIN_SCAN_LIMIT,
      ),
    ).toEqual({ kind: 'ambiguous', distinctDomains: 2 });
    // (d) 恰等限值（64 行）+ 单域 → single（限值边界：等于限值不饱和）。
    expect(
      scanConversationRunBudgetDomains(repeated(d1Block, 64), RUN_BUDGET_DOMAIN_SCAN_LIMIT),
    ).toEqual({
      kind: 'single',
      block: {
        budgetRef: 'run-budget:unit:d1',
        version: 1,
        unit: 'total-tokens',
        ceilingTokens: 500_000,
        source: 'ordinary-run-plan',
        sourceRef: 'plan-unit',
        boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
      },
    });
    // (e) 限值缺省 + 65 行单域 → single（旧行为——既有调用语义不变）。
    expect(scanConversationRunBudgetDomains(repeated(d1Block, 65))).toMatchObject({
      kind: 'single',
    });
    // (f) 限值缺省 + 多域 → ambiguous（旧行为）。
    expect(
      scanConversationRunBudgetDomains([...repeated(d1Block, 32), ...repeated(d2Block, 33)]),
    ).toEqual({
      kind: 'ambiguous',
      distinctDomains: 2,
    });
    // (g) 超限 + corrupt 行 → corrupt（fail-closed 优先于饱和限定）。
    expect(
      scanConversationRunBudgetDomains(
        [...repeated(d1Block, 32), BINDING_JSON_CORRUPT, ...repeated(d1Block, 32)],
        RUN_BUDGET_DOMAIN_SCAN_LIMIT,
      ),
    ).toEqual({ kind: 'corrupt' });
    // 零域 + 限值缺省 → none（旧行为）。
    expect(scanConversationRunBudgetDomains(repeated(BINDING_JSON_ABSENT, 16))).toEqual({
      kind: 'none',
    });

    // ── resolveSameTaskBudgetRef ──
    const d1Hold = outcomeJsonWithHold('run-budget:unit:d1');
    const d2Hold = outcomeJsonWithHold('run-budget:unit:d2');
    // (a) 超限 + 1 ref → exhausted。
    expect(resolveSameTaskBudgetRef(repeated(d1Hold, 17), RUN_BUDGET_TASK_HOLD_SCAN_LIMIT)).toEqual(
      {
        kind: 'exhausted',
        windowLimit: RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
      },
    );
    // (b) 超限 + 0 ref（全无 hold 行）→ exhausted（非 none）。
    expect(
      resolveSameTaskBudgetRef(repeated(OUTCOME_JSON_NO_HOLD, 17), RUN_BUDGET_TASK_HOLD_SCAN_LIMIT),
    ).toEqual({
      kind: 'exhausted',
      windowLimit: RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
    });
    // (c) 超限 + 2 refs → ambiguous（不被 exhausted 覆盖）。
    expect(
      resolveSameTaskBudgetRef(
        [...repeated(d1Hold, 9), ...repeated(d2Hold, 8)],
        RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
      ),
    ).toEqual({ kind: 'ambiguous', distinctRefs: 2 });
    // (d) 恰等限值（16 行）+ 1 ref → exact。
    expect(resolveSameTaskBudgetRef(repeated(d1Hold, 16), RUN_BUDGET_TASK_HOLD_SCAN_LIMIT)).toEqual(
      {
        kind: 'exact',
        budgetRef: 'run-budget:unit:d1',
      },
    );
    // (e) 限值缺省 + 17 行 1 ref → exact（旧行为）。
    expect(resolveSameTaskBudgetRef(repeated(d1Hold, 17))).toEqual({
      kind: 'exact',
      budgetRef: 'run-budget:unit:d1',
    });
    // (f) 限值缺省 + 16 行 0 ref → none（旧行为）。
    expect(resolveSameTaskBudgetRef(repeated(OUTCOME_JSON_NO_HOLD, 16))).toEqual({ kind: 'none' });
    // (g) 超限 + corrupt hold → corrupt（fail-closed 优先）。
    expect(
      resolveSameTaskBudgetRef(
        [...repeated(d1Hold, 3), OUTCOME_JSON_CORRUPT_HOLD, ...repeated(d1Hold, 13)],
        RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
      ),
    ).toEqual({ kind: 'corrupt' });
  }, 30_000);

  it('场景5：零重放/零释放——fresh host 同载荷 replay → answerEntryId 同一、DB attempt/binding 原文字节不变、hold reserved/settledTokens 不被改写、零新派发（响应器耗尽自证）', async () => {
    const projectPath = path.join(root, 'd5fb-zero-replay');
    writePlans(projectPath, { [PLAN_HUGE]: { ceilingTokens: PLAN_CEILINGS[PLAN_HUGE] } });
    const dispatch = new LeafD5fBDispatch();
    dispatch.reply('叶5f-B 场景5 u1 声明答案');
    dispatch.reply('叶5f-B 场景5 u2 未声明答案');
    let host = await openHost(projectPath, dispatch.dispatch);

    const sessionId = 'd5fb-s5-session';
    const u1Content = '叶5f-B 场景5 u1 声明载荷（plan-huge）';
    const first = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'r:u1', u1Content, { planId: PLAN_HUGE }),
      noTool,
    );
    expect(first.status).toBe('completed');
    if (first.status !== 'completed') throw new Error('场景5: u1 expected completed');
    const second = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'r:u2', '叶5f-B 场景5 u2 未声明载荷'),
      noTool,
    );
    expect(second.status).toBe('completed');

    const dbPath = dbPathOf(projectPath);
    const cid = readSessionCid(dbPath, projectPath, sessionId);
    const d1 = `run-budget:${cid}:r:u1`;
    const rows = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) =>
        rs.length === 2 &&
        rs.every(
          (r) => r.status === 'settled' && holdOf(r)?.['settledTokens'] === USAGE_A.totalTokens,
        ),
      '场景5 attempts settled',
    );
    expect(dispatch.calls.length).toBe(2);
    // 快照：attempt outcome / binding 原文（字节级）。
    const attemptsBefore = readRows<{ outcome_json: string | null }>(
      dbPath,
      'SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid',
      cid,
    );
    const bindingsBefore = readRows<{ binding_json: string | null }>(
      dbPath,
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? ORDER BY rowid',
      cid,
    );
    for (const row of rows) {
      const hold = holdOf(row);
      expect(hold?.['budgetRef']).toBe(d1);
      expect(hold?.['reservedTokens']).toBe(REQUEST_NO_CAP); // 预留不被改写（基线）
      expect(hold?.['settledTokens']).toBe(USAGE_A.totalTokens);
    }

    // ── fresh host 同载荷 replay（响应器已耗尽——任何派发响亮失败）。
    await closeHost(host);
    host = await openHost(projectPath, dispatch.dispatch);

    const replay = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'r:u1', u1Content, { planId: PLAN_HUGE }),
      noTool,
    );
    expect(replay.status).toBe('completed');
    if (replay.status !== 'completed') throw new Error('场景5: replay expected completed');
    expect(replay.answerEntryId).toBe(first.answerEntryId); // 同一冻结答案（零重放）

    // 零释放/零改写/零新行：attempt/binding 原文字节全等、域账不变、零派发。
    expect(dispatch.calls.length).toBe(2);
    expect(readAttempts(dbPath, cid)).toHaveLength(2);
    expect(
      readRows<{ outcome_json: string | null }>(
        dbPath,
        'SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid',
        cid,
      ),
    ).toEqual(attemptsBefore);
    expect(
      readRows<{ binding_json: string | null }>(
        dbPath,
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? ORDER BY rowid',
        cid,
      ),
    ).toEqual(bindingsBefore);
    expect(bindingCount(dbPath, cid)).toBe(2);
    expect(distinctDomainCount(dbPath, cid)).toBe(1);
    expect(domainAttemptCount(dbPath, d1)).toBe(2);
  }, 120_000);

  it('场景6：非 ordinary ref 窗饱和 typed 拒【mirror·显式 qualify】——65 行单域 + 变异 u1 hold → research-run:… → scan-exhausted: binding-history window saturated（非 none/非新铸）、denied 行零 hold 铸写；≤64 窗对照 → origin-ambiguous', async () => {
    const projectPath = path.join(root, 'd5fb-nonordinary-saturation');
    writePlans(projectPath, { [PLAN_HUGE]: { ceilingTokens: PLAN_CEILINGS[PLAN_HUGE] } });
    const dispatch = new LeafD5fBDispatch();
    dispatch.reply('叶5f-B 场景6 u1 声明答案');
    for (let i = 2; i <= 65; i += 1) dispatch.reply(`叶5f-B 场景6 未声明继承答案 u${i}`);
    dispatch.reply('叶5f-B 场景6 对照会话声明答案');
    const host = await openHost(projectPath, dispatch.dispatch);

    const sessionId = 'd5fb-s6-session';
    await driveCompletedTurn(host, projectPath, sessionId, 'n:u1', '叶5f-B 场景6 u1 声明载荷', {
      planId: PLAN_HUGE,
    });
    for (let i = 2; i <= 65; i += 1) {
      await driveCompletedTurn(
        host,
        projectPath,
        sessionId,
        `n:u${i}`,
        `叶5f-B 场景6 未声明载荷 u${i}`,
      );
    }
    // ≤64 窗对照会话（1 binding 行）：非 ordinary ref 未命中 → 不饱和分支。
    const controlSessionId = 'd5fb-s6-control-session';
    await driveCompletedTurn(
      host,
      projectPath,
      controlSessionId,
      'n:c1',
      '叶5f-B 场景6 对照声明载荷',
      { planId: PLAN_HUGE },
    );

    const dbPath = dbPathOf(projectPath);
    const cid = readSessionCid(dbPath, projectPath, sessionId);
    const controlCid = readSessionCid(dbPath, projectPath, controlSessionId);
    expect(bindingCount(dbPath, cid)).toBe(65);
    expect(distinctDomainCount(dbPath, cid)).toBe(1);

    // 私有 fixture DB 合法变异：u1 attempt hold budgetRef → 非 ordinary 格式
    // research-run ref（生产 research 车道冻结形状；不在会话 bindings 中）。
    const researchRef = 'research-run:leaf5fb-probe-run';
    const rows = readAttempts(dbPath, cid);
    const u1Row = rows[0]!;
    const tn = u1Row.task_id;
    mutateDb(dbPath, (db) => {
      const row = db
        .prepare('SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?')
        .get(u1Row.attempt_id) as { outcome_json: string };
      const outcome = JSON.parse(row.outcome_json) as { runBudget: { budgetRef: string } };
      outcome.runBudget.budgetRef = researchRef;
      db.prepare('UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?').run(
        JSON.stringify(outcome),
        u1Row.attempt_id,
      );
    });
    // 前置直证（生产助手）：该 task 恰 1 hold → exact(research-run ref)。
    expect(
      resolveSameTaskBudgetRef(
        readRows<{ outcome_json: string | null }>(
          dbPath,
          `SELECT outcome_json FROM closure_pi_attempts
             WHERE task_id = ? AND outcome_json IS NOT NULL ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
          tn,
        ).map((row) => row.outcome_json),
      ),
    ).toEqual({ kind: 'exact', budgetRef: researchRef });

    // ──【mirror 探针·场景 6】非 ordinary 分支 + 窗饱和（65 行 > 64 且 ref 未命中）
    //    → scan-exhausted typed 拒（非 none / 非新铸 / 非取域史最新块）。
    const probe = openAdmissionProbe(dbPath, cid, boundedHistorySeam);
    const outcome = probe.attempt(tn);
    console.log(`[leafD5fB-diag 场景6] 非 ordinary ref 窗饱和 mirror 探针: ${fmtProbe(outcome)}`);
    if (outcome.ok) {
      throw new Error(
        `场景6 非 ordinary ref 窗饱和应 typed 拒（窗外缺席不可证 → scan-exhausted），实际 admitted ${outcome.attemptId}（把窗内缺席当已证缺席 / 铸了新 hold）`,
      );
    }
    expect(outcome.denialReason).toContain('run-budget-scan-exhausted');
    expect(outcome.denialReason).toContain('binding-history window saturated');
    expect(outcome.denialReason).toContain(researchRef);
    // denied 行落账：status='denied'、outcome_json NULL（零 hold 铸写/零释放）。
    const deniedRows = readRows<{
      status: string;
      outcome_json: string | null;
      denial_reason: string | null;
    }>(
      dbPath,
      `SELECT status, outcome_json, denial_reason FROM closure_pi_attempts
         WHERE task_id = ? ORDER BY rowid DESC LIMIT 1`,
      tn,
    );
    expect(deniedRows).toHaveLength(1);
    expect(deniedRows[0]!.status).toBe('denied');
    expect(deniedRows[0]!.outcome_json).toBeNull();
    expect(deniedRows[0]!.denial_reason).toContain('run-budget-scan-exhausted');

    // ── ≤64 窗对照变体（判别证据：饱和是翻转拒绝类别的条件）：对照会话仅 1 行
    //    binding（窗远未饱和），同样变异 → 非 ordinary ref 未命中 →
    //    origin-ambiguous（not present among conversation binding rows）而非
    //    scan-exhausted——证饱和限定确实按窗长度门控。
    const controlResearchRef = 'research-run:leaf5fb-control-run';
    const controlRows = readAttempts(dbPath, controlCid);
    const controlTask = controlRows[0]!.task_id;
    mutateDb(dbPath, (db) => {
      const row = db
        .prepare('SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?')
        .get(controlRows[0]!.attempt_id) as { outcome_json: string };
      const controlOutcome = JSON.parse(row.outcome_json) as { runBudget: { budgetRef: string } };
      controlOutcome.runBudget.budgetRef = controlResearchRef;
      db.prepare('UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?').run(
        JSON.stringify(controlOutcome),
        controlRows[0]!.attempt_id,
      );
    });
    const controlProbe = openAdmissionProbe(dbPath, controlCid, boundedHistorySeam);
    const controlOutcome = controlProbe.attempt(controlTask);
    console.log(
      `[leafD5fB-diag 场景6-control] ≤64 窗对照 mirror 探针: ${fmtProbe(controlOutcome)}`,
    );
    if (controlOutcome.ok) {
      throw new Error(
        `场景6 对照（≤64 窗）非 ordinary ref 未命中应 typed 拒，实际 admitted ${controlOutcome.attemptId}`,
      );
    }
    expect(controlOutcome.denialReason).toContain('origin-ambiguous');
    // 实际文案为 "not present among conversation <cid> binding rows"（cid 夹在中间）——拆两段断言。
    expect(controlOutcome.denialReason).toContain('not present among conversation');
    expect(controlOutcome.denialReason).toContain('binding rows');
    expect(controlOutcome.denialReason).not.toContain('scan-exhausted');
  }, 300_000);
});
