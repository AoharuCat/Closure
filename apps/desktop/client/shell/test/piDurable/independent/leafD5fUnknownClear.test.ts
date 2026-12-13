import { finiteHttpModelResolver } from '../finiteModelResolver';
// ── MR-3 D5 leaf 5f-B2 独立验证：unknownPresent 会话级 admission hold 修复（GLM5.3 独立上下文）──
//
// 验证对象 = main 已落的修复（本 leaf 只验证不改码；原始缺陷由另一独立 leaf 5f-B
// 首跑发现并如实红报告，证据见 .trellis/.runtime/mr3-d5-normal-consumer-20261006/
// leaves/5f-b-report.md §3，只读参考）：
//   1. models.ts wrapper 三处 settled 成功点后 clearUnknownPresent（streamSimple
//      done 事件 :374 / completeSimple resolve :470 / fetchDeferred resolve :505）。
//   2. dialogueHost.ts executeTurn 终局块（:2283）——settled.status !== 'done' 的
//      error/aborted 返回前 clearUnknownPresent（done 分支在 :2273 提前 return，
//      结构性不经过本清——wrapper 侧清是成功轮的唯一恢复路径，S3 由此隔离验证）。
//   语义边界（本 leaf 验证面）：清的只是**会话级 admission hold**（进程内 Set）；
//   unknownResidue「护照」不弱化——同 task 再驱仍被 gatewayServices.ts:324-332
//   DB 守卫 typed 拒（unknown-replay-refused 前缀；进程内 stock-retry 窗内除外）；
//   unknown attempt 的预算 held 预留不动（保守账）。
//
// 【观测面声明】host 公开面（ClosureDialogueHost）仅暴露 ports/mcp/research/
// materials/authorApplication/close——进程内 unknownPresent Set（PiGatewayServices
// 私有镜像）无公开读取口（research lane 的 runtime() 亦 private）。故标记态的
// 观测全部走**行为判别 + DB 证据**：
//   - 标记在场（进程内 Set 含该会话）⟺ 同 task unknownResidue DB 守卫放行——
//     守卫条件为 `残迹在场 && !镜像含会话` 才拒；S3 的 stock-retry attempt 行
//     在同 task unknown 行在场时被 admitted，即镜像含会话的直接 DB 证据。
//   - 标记缺席 ⟺ 新 turn 的 submission admission 不被 hold——被 hold 的 admission
//     落 closure_pi_boundary 行 (kind='admission', action='hold', reason=
//     'unknown-effect-pending') 且 submission 永久 queued（原始缺陷形态）。
//   - 修复判别式：修复前 S1 的 f2 / S3 的 u3 会永久 queued（turn 永挂，唯一恢复
//     = 进程重启）；修复后必须 completed 且零 unknown-effect-pending boundary 行。
//
// 五场景（5 test，全部全新私有 fixture，与任何既有 leaf/夹具零文件共享；仅只读
// 参考 leafD5fBoundedHistory.test.ts 的 harness 模式——复制构造，不 import）：
//   S1 修复主语义（turn 车道·真端口）：同会话 u1 声明轮完成 → 失败轮 f1（非 abort
//      provider 错误，非 retryable——单轮终局）→ 同进程新 turn f2（新 requestId）
//      必须 completed（修复前永久 queued）→ f2 attempt hold budgetRef === u1 原域
//      （不铸新域）→ f1 行 status='unknown' 且 hold 保持 → dispatch 计数恰 3 →
//      全程零 unknown-effect-pending boundary 行。
//   S2 护照不弱化·同 task 再驱：S1 构形（u1→f1→f2）之后，经【mirror 探针】
//      （真实 PiGatewayServices + BetterSqliteAdapter 第二连接，leaf 5f-B
//      openAdmissionProbe 同款构造；qualify：探针自身镜像恒空——验证的是 DB 残迹
//      守卫路径，进程内镜像已清由 S1 的 f2 完成行为证得）对 f1 的 task 直接
//      beginModelAttempt → 必须 typed 拒且 denialReason 含 'unknown-replay-refused'
//      并指认 f1 残迹行；denied 行落账 outcome_json NULL（零 hold 铸写）；同会话
//      后续 turn 照常完成（会话级放行与 task 级护照的边界）。
//   S3 settled 成功清（wrapper 侧·真端口）：u1 成功轮后无 hold 残留；r1 轮首
//      attempt 以 **retryable** provider 错误失败（503/overloaded——触发 harness
//      stock retry：同 task attempt+1，DEFAULT_RETRY_POLICY maxRetries 3 /
//      baseDelayMs 2000）→ retry attempt 行被 admitted（同 task unknown 残迹在场
//      而未拒 = 进程内护照窗开放的直接证据）→ retry 成功 → turn completed（done
//      分支 :2273 提前 return，不经过 :2283 turn-lane 清）→ 后续新 turn u3 必须
//      completed——标记只能已被 **wrapper settled 成功点**清除（若 wrapper 清缺失，
//      u3 永久 queued——这正是只修 turn-lane 清时会漏的洞）。
//   S4 abort 路径清：r1 轮 retryable 失败（标记已随 settleFailure 落下）→ 退避
//      等待中 controller.abort() → 轮终局 aborted → 后续新 turn u2 必须 completed
//      （本构形无任何成功结算，:2283 abort 终局清是唯一恢复点；r1 unknown 行
//      原样保持）。
//   S5 零预算侵蚀：失败轮 f1 的 unknown attempt 行 hold（outcome_json.runBudget：
//      budgetRef/reservedTokens/ceilingTokens 全量）**字节级**原样保持、预算域
//      计数恰 +1（仅成功轮自身行）——成功清不抹 unknown 账（清的是进程内 Set，
//      DB 残迹与保守账不动）。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 127≠136 失败——见 leafD5 族头注）：
//   cd apps/desktop/client/shell && ORISON_PI_DIALOGUE= ELECTRON_RUN_AS_NODE=1 \
//     ./node_modules/electron/dist/electron.exe ./node_modules/vitest/vitest.mjs run \
//     --root . test/piDurable/independent/leafD5fUnknownClear.test.ts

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
      'leafD5fB2 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leafD5fB2 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
}));

import type {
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

// ── 常量（§5e.3 VALIDATED 硬限额：contextWindow=200_000 / maxOutputTokens=65_536
//    （trusted setModelHardLimits 注册）→ 无 outputCap 的请求预留 = 265_536）──
const KEY_ID = 'leafd5fb2-fixture-key';
const MODEL_ID = 'leafd5fb2-fixture-model';
const USAGE_A = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;
const FIXTURE_HARD_LIMITS = {
  contextWindow: 200_000,
  maxOutputTokens: 65_536,
  provenance: 'ordinary-responder:leafd5fb2-fixture',
  version: 1 as const,
};
const REQUEST_NO_CAP = 200_000 + 65_536; // 265_536
const PLAN_HUGE = 'plan-huge'; // 10_000_000：容多轮预留/结算不触顶
const PLAN_CEILINGS = { [PLAN_HUGE]: 10_000_000 } as const;

const PROBE_ACTOR = 'leafd5fb2-probe-actor';
const PROBE_PROJECT = 'leafd5fb2-probe-project';

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leafd5fb2-'));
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

type LeafD5fB2Responder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class LeafD5fB2Dispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: LeafD5fB2Responder[] = [];

  reply(text: string): void {
    this.responders.push(async () => ({
      model: MODEL_ID,
      text,
      finishReason: 'stop' as const,
      usage: { ...USAGE_A },
    }));
  }

  /** 抛非 retryable provider 错误（消息不含 pi-ai RETRYABLE_PROVIDER_ERROR_PATTERN
   * 词——单轮失败即终局，不触发 harness stock retry；leaf 5f-B 同款语义）。 */
  fail(message: string): void {
    this.responders.push(async () => {
      throw new Error(message);
    });
  }

  /** 抛 **retryable** provider 错误（命中 pi-ai RETRYABLE_PROVIDER_ERROR_PATTERN
   * 的 '503'/'overloaded'，避开 NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN 词）——
   * harness 对 error-stopped assistant 以同 task attempt+1 stock retry
   * （DEFAULT_RETRY_POLICY：maxRetries 3 / baseDelayMs 2000）。退避窗即 S3/S4 的
   * 时序锚（标记已落、retry 未派发）。 */
  failRetryable(): void {
    this.responders.push(async () => {
      throw new Error(
        'leafD5fB2 fixture: deliberate retryable provider failure (503 service overloaded)',
      );
    });
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `leafD5fB2 fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

// ══ 载荷构造（session turn 车道；tools 恒 []）══

const noTool: PiNativeToolExecute = async () => {
  throw new Error(
    'leafD5fB2 fixture: tool execution structurally unreachable (tools is always [])',
  );
};

function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  runPlan?: { planId: string },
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
    ...(runPlan !== undefined ? { runPlan } : {}),
    abort: abort ?? new AbortController().signal, // 合同必填：缺省给全新未中止 signal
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
      `leafD5fB2 fixture: turn ${requestId} expected completed, got ${turn.status}${detail}`,
    );
  }
}

/** 有界等待 turn 终局（修复判别式核心：被 hold 的 turn 永不返回——修复前这里会
 * 一直挂到 it 超时；有界 race 把「永久 queued」显式化为可读失败而非裸超时）。 */
async function awaitTurnBounded(
  promise: Promise<{ status: string; error?: string }>,
  label: string,
  ms = 45_000,
): Promise<{ status: string; error?: string }> {
  const timeout = new Promise<never>((_, reject) => {
    setTimeout(
      () =>
        reject(
          new Error(
            `leafD5fB2 fixture: ${label} did not resolve within ${ms}ms — submission 疑似被 unknown-effect-pending hold 永久排队（修复缺失形态）`,
          ),
        ),
      ms,
    ).unref?.();
  });
  return Promise.race([promise, timeout]);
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
  phase: string;
  model_provider: string;
  model_id: string;
  carrier_attempt: number | null;
  status: string;
  outcome_json: string | null;
  denial_reason: string | null;
}

function readAttempts(dbPath: string, conversationId: string): AttemptRow[] {
  return readRows<AttemptRow>(
    dbPath,
    `SELECT attempt_id, task_id, phase, model_provider, model_id, carrier_attempt, status, outcome_json, denial_reason
     FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid`,
    conversationId,
  );
}

function holdOf(row: AttemptRow): Record<string, unknown> | undefined {
  if (row.outcome_json === null) return undefined;
  return (JSON.parse(row.outcome_json) as { runBudget?: Record<string, unknown> }).runBudget;
}

function bindingCount(dbPath: string, conversationId: string): number {
  return readCount(
    dbPath,
    'SELECT COUNT(*) AS n FROM closure_pi_bindings WHERE conversation_id = ?',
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

/** 会话级 admission hold 的 DB 痕迹计数（被 hold 的 admission 落 boundary 行
 * kind='admission' / action='hold' / reason='unknown-effect-pending'——原始缺陷
 * 的持久证据形态；修复后正常流应为零）。 */
function unknownHoldBoundaryCount(dbPath: string, conversationId: string): number {
  return readCount(
    dbPath,
    `SELECT COUNT(*) AS n FROM closure_pi_boundary
     WHERE conversation_id = ? AND kind = 'admission' AND action = 'hold' AND reason = 'unknown-effect-pending'`,
    conversationId,
  );
}

/** 有界等待 DB 状态收敛（settle/hold 落账在 turn 完成路径上同步提交；界值纯余量）。 */
async function pollUntil<T>(
  read: () => T,
  ok: (value: T) => boolean,
  label: string,
  ms = 15_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() >= deadline)
      throw new Error(`leafD5fB2 fixture: ${label} did not converge within ${ms}ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// ══ services 层直驱探针【mirror·显式 qualify】（真实 PiGatewayServices +
//    BetterSqliteAdapter 第二连接，leaf 5f-B openAdmissionProbe 同款构造）══
//    边界：探针自身 unknownPresent 镜像恒空——它验证的是 **DB 残迹守卫路径**
//    （修复不得清 DB）；「宿主进程内镜像已被修复清空」由 S1/S3/S4 的真端口行为
//    （后续 turn admission 不被 hold）证得。attemptRunBudget seam 不配置：被验证
//    的 unknownResidue 守卫（gatewayServices.ts:324-332）先于 runBudget 解析
//    （:346+）触发，seam 不应被触达；若守卫缺失导致 admitted，下方断言会如实红。

function openAdmissionProbe(
  dbPath: string,
  conversationId: string,
): {
  attempt: (
    carrier: PiInvocationCarrier,
  ) => { ok: true; attemptId: string } | { ok: false; denialReason: string };
} {
  const adapter = BetterSqliteAdapter.open(dbPath, { busyTimeoutMs: 10_000 });
  openedProbeClosers.push(async () => {
    await adapter.close();
  });
  const services = new PiGatewayServices(adapter, { actor: PROBE_ACTOR });
  // 探针自签 conversation 权威行（单调 upsert；leaf 5f-B 先例同形——探针恒在该
  // 会话全部 host 轮之后运行，不再回驱 host 轮次）。
  services.authority.setAuthority({
    scope: 'conversation',
    scopeId: conversationId,
    actor: PROBE_ACTOR,
    projectPath: PROBE_PROJECT,
  });
  return {
    attempt: (carrier) => {
      try {
        const admission = services.beginModelAttempt(carrier);
        return { ok: true, attemptId: admission.attemptId };
      } catch (error) {
        if (error instanceof ModelAdmissionDeniedError)
          return { ok: false, denialReason: error.denialReason };
        throw error;
      }
    },
  };
}

// ══════════ suite ══════════

describe('MR-3 D5 leaf 5f-B2：unknownPresent 会话级 admission hold 修复独立复验（turn 车道恢复/护照不弱化/wrapper 成功清/abort 终局清/零预算侵蚀）', () => {
  it('S1：修复主语义（turn 车道·真端口）——u1 声明完成 → f1 非 abort provider 失败 → 同进程新 turn f2（新 requestId）completed、hold 归 u1 原域、f1 unknown 行 hold 保持、dispatch 恰 3、零 unknown-effect-pending hold 行', async () => {
    const projectPath = path.join(root, 'd5fb2-main-recovery');
    writePlans(projectPath, { [PLAN_HUGE]: { ceilingTokens: PLAN_CEILINGS[PLAN_HUGE] } });
    const dispatch = new LeafD5fB2Dispatch();
    dispatch.reply('叶5f-B2 S1 u1 声明答案');
    dispatch.fail('leafD5fB2 fixture: deliberate non-retryable provider refusal for c:f1');
    dispatch.reply('叶5f-B2 S1 f2 新轮答案');
    const host = await openHost(projectPath, dispatch.dispatch);

    const sessionId = 'd5fb2-s1-session';
    await driveCompletedTurn(
      host,
      projectPath,
      sessionId,
      'c:u1',
      '叶5f-B2 S1 u1 声明载荷（plan-huge）',
      {
        planId: PLAN_HUGE,
      },
    );
    const dbPath = dbPathOf(projectPath);
    const cid = readSessionCid(dbPath, projectPath, sessionId);
    const d1 = `run-budget:${cid}:c:u1`;

    // 失败轮（未声明继承原域）：非 abort provider 错误 → wrapper settleFailure 落
    // attempt='unknown' + markUnknownPresent；turn 终局 error 返回前
    // executeTurn:2283 清会话级 hold（修复点 2）。
    const f1 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'c:f1', '叶5f-B2 S1 失败轮载荷'),
      noTool,
    );
    expect(f1.status).toBe('error');
    if (f1.status !== 'error') throw new Error('S1: f1 expected error status');
    expect(f1.error).toContain('unanswered');

    // 修复主断言：同进程新 turn（新 requestId）必须 completed——修复前该 submission
    // 永久 queued（unknown-effect-pending hold）、executeTurn 的 submission.wait
    // 永挂，唯一恢复 = 进程重启（原始证据 5f-b-report.md §3）。
    const f2 = await awaitTurnBounded(
      host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'c:f2', '叶5f-B2 S1 f2 新轮载荷'),
        noTool,
      ),
      'S1 f2 新 turn（修复主判别式）',
    );
    expect(f2.status).toBe('completed');
    if (f2.status !== 'completed') throw new Error('S1: f2 expected completed');

    // 行级断言：3 attempt 行（u1 settled / f1 unknown / f2 settled）、f2 hold 归
    // u1 原域 d1（不铸新域）、f1 unknown 行 hold 保持原域。
    const rows = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 3 && rs[1]!.status === 'unknown' && rs[2]!.status === 'settled',
      'S1 attempts 收敛（3 行：u1 settled / f1 unknown / f2 settled）',
    );
    expect(dispatch.calls.length).toBe(3); // u1 + f1 + f2 恰 3 次物理派发
    expect(rows[0]!.status).toBe('settled');
    expect(holdOf(rows[0]!)?.['budgetRef']).toBe(d1);
    expect(rows[1]!.status).toBe('unknown'); // 失败轮保守账：status 原样
    expect(holdOf(rows[1]!)?.['budgetRef']).toBe(d1); // hold 保持原域（不因失败抹除）
    expect(rows[2]!.status).toBe('settled');
    expect(holdOf(rows[2]!)?.['budgetRef']).toBe(d1); // 新轮归原域（不铸新域）
    expect(bindingCount(dbPath, cid)).toBe(3); // 每轮各一 binding
    expect(domainAttemptCount(dbPath, d1)).toBe(3); // 域账 3 行原样（含 unknown 轮）
    expect(unknownHoldBoundaryCount(dbPath, cid)).toBe(0); // 零会话级 hold 痕迹
  }, 180_000);

  it('S2：护照不弱化·同 task 再驱【mirror 探针·显式 qualify】——S1 构形后对 f1 task beginModelAttempt → typed 拒 unknown-replay-refused（指认残迹行）、denied 行零 hold 铸写、零派发、同会话后续 turn 照常完成', async () => {
    const projectPath = path.join(root, 'd5fb2-passport');
    writePlans(projectPath, { [PLAN_HUGE]: { ceilingTokens: PLAN_CEILINGS[PLAN_HUGE] } });
    const dispatch = new LeafD5fB2Dispatch();
    dispatch.reply('叶5f-B2 S2 u1 声明答案');
    dispatch.fail('leafD5fB2 fixture: deliberate non-retryable provider refusal for p:f1');
    dispatch.reply('叶5f-B2 S2 f2 新轮答案');
    dispatch.reply('叶5f-B2 S2 u3 后续轮答案');
    const host = await openHost(projectPath, dispatch.dispatch);

    const sessionId = 'd5fb2-s2-session';
    await driveCompletedTurn(
      host,
      projectPath,
      sessionId,
      'p:u1',
      '叶5f-B2 S2 u1 声明载荷（plan-huge）',
      {
        planId: PLAN_HUGE,
      },
    );
    const f1 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'p:f1', '叶5f-B2 S2 失败轮载荷'),
      noTool,
    );
    expect(f1.status).toBe('error');
    const f2 = await awaitTurnBounded(
      host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'p:f2', '叶5f-B2 S2 f2 新轮载荷'),
        noTool,
      ),
      'S2 f2 新 turn',
    );
    expect(f2.status).toBe('completed');

    const dbPath = dbPathOf(projectPath);
    const cid = readSessionCid(dbPath, projectPath, sessionId);
    const d1 = `run-budget:${cid}:p:u1`;
    const rows = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 3 && rs[1]!.status === 'unknown' && rs[2]!.status === 'settled',
      'S2 attempts 收敛（3 行）',
    );
    const f1Row = rows[1]!;
    const f1Task = f1Row.task_id;
    expect(typeof f1Task).toBe('string');
    expect(f1Task!.length).toBeGreaterThan(0);

    // ── 同 task 再驱（mirror 探针：真实 PiGatewayServices + 第二连接 DB；探针
    //    镜像恒空 → 守卫「本进程亲历」护照缺失 → 按 same-task unknown residue
    //    fail-closed。若修复错误地清了 DB 残迹（或守卫被弱化），此处会被
    //    admitted）。model 身份逐字段回读 f1 残迹行（authority model 锚一致）。
    const probe = openAdmissionProbe(dbPath, cid);
    const outcome = probe.attempt({
      conversationId: String(cid),
      task: f1Task!,
      phase: 'generation',
      model: { provider: f1Row.model_provider, modelId: f1Row.model_id },
      modelHardLimits: { ...FIXTURE_HARD_LIMITS },
    });
    if (outcome.ok) {
      throw new Error(
        `S2 护照被证伪：同 task 再驱应被 unknownResidue DB 守卫 typed 拒，实际 admitted ${outcome.attemptId}（DB 残迹被清 / 守卫弱化）`,
      );
    }
    expect(outcome.denialReason).toContain('unknown-replay-refused');
    expect(outcome.denialReason).toContain(f1Row.attempt_id); // 指认具体 unknown 残迹行
    expect(outcome.denialReason).toContain(f1Task!);

    // denied 行落账：status='denied'、outcome_json NULL（零 hold 铸写）、task 指向
    // f1（task 级精确身份，非会话级盲拦）。
    const after = readAttempts(dbPath, cid);
    expect(after).toHaveLength(4);
    const deniedRow = after[3]!;
    expect(deniedRow.status).toBe('denied');
    expect(deniedRow.outcome_json).toBeNull();
    expect(deniedRow.task_id).toBe(f1Task);
    expect(deniedRow.denial_reason).toContain('unknown-replay-refused');
    expect(dispatch.calls.length).toBe(3); // services 级 typed 拒：零物理派发

    // 会话级放行与 task 级护照的边界：同会话新 turn（无关 task）照常完成。
    const u3 = await awaitTurnBounded(
      host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'p:u3', '叶5f-B2 S2 u3 后续轮载荷'),
        noTool,
      ),
      'S2 u3 后续 turn',
    );
    expect(u3.status).toBe('completed');
    expect(dispatch.calls.length).toBe(4);
    expect(domainAttemptCount(dbPath, d1)).toBe(4); // u1+f1+f2+u3（denied 行无 hold 不计）
    expect(unknownHoldBoundaryCount(dbPath, cid)).toBe(0);
  }, 180_000);

  it('S3：settled 成功清（wrapper 侧·真端口）——r1 首 attempt retryable 失败 → 同 task stock retry 被 admitted（护照窗开放的 DB 证据）并成功 → turn completed（done 分支不经过 turn-lane 清）→ 后续新 turn u3 必须 completed（wrapper 清是唯一恢复点）', async () => {
    const projectPath = path.join(root, 'd5fb2-wrapper-clear');
    writePlans(projectPath, { [PLAN_HUGE]: { ceilingTokens: PLAN_CEILINGS[PLAN_HUGE] } });
    const dispatch = new LeafD5fB2Dispatch();
    dispatch.reply('叶5f-B2 S3 u1 声明答案');
    dispatch.failRetryable();
    dispatch.reply('叶5f-B2 S3 r1 stock-retry 成功答案');
    dispatch.reply('叶5f-B2 S3 u3 后续轮答案');
    const host = await openHost(projectPath, dispatch.dispatch);

    const sessionId = 'd5fb2-s3-session';
    await driveCompletedTurn(
      host,
      projectPath,
      sessionId,
      'w:u1',
      '叶5f-B2 S3 u1 声明载荷（plan-huge）',
      {
        planId: PLAN_HUGE,
      },
    );
    const dbPath = dbPathOf(projectPath);
    const cid = readSessionCid(dbPath, projectPath, sessionId);
    const d1 = `run-budget:${cid}:w:u1`;

    // r1：首 attempt retryable 失败 → wrapper settleFailure 落 unknown + 标记 →
    // harness 同 task attempt+1 stock retry（护照窗：镜像含该会话，DB 守卫放行）
    // → retry 成功 → wrapper settled 成功点清标记（修复点 1）→ turn done。
    const retryEvents: unknown[] = [];
    const retryInput: PiNativeTurnInput = {
      ...turnInput(projectPath, sessionId, 'w:r1', '叶5f-B2 S3 retryable 失败轮载荷'),
      onEvent: (event) => retryEvents.push(event),
    };
    const r1 = await awaitTurnBounded(
      host.ports.runNativeTurn(retryInput, noTool),
      'S3 r1 turn（stock retry 后应完成）',
    ).catch((error) => {
      console.error(
        'S3 retained diagnostic',
        JSON.stringify({
          retryEvents,
          attempts: readAttempts(dbPath, cid),
          tasks: readRows<{ record: string }>(dbPath, 'SELECT record FROM tasks').map(
            (row) => JSON.parse(row.record).state,
          ),
        }),
      );
      throw error;
    });
    expect(r1.status).toBe('completed');
    if (r1.status !== 'completed') throw new Error('S3: r1 expected completed');

    // 行级：r1 两 attempt 同 task（attempt 1→2）、首 unknown / retry settled——
    // **retry attempt 行被 admitted 本身即护照窗证据**：同 task unknown 残迹在场
    // 时，唯一放行条件是进程内镜像含该会话（否则 unknown-replay-refused 拒行）。
    const rows = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) =>
        rs.length === 3 &&
        rs[1]!.status === 'unknown' &&
        rs[2]!.status === 'settled' &&
        rs[1]!.task_id === rs[2]!.task_id,
      'S3 attempts 收敛（u1 settled / r1-1 unknown / r1-2 settled 同 task）',
    );
    expect(dispatch.calls.length).toBe(3); // u1 + r1 首失败 + r1 stock retry
    expect(rows[1]!.carrier_attempt).toBe(1);
    expect(rows[2]!.carrier_attempt).toBe(2); // stock retry attempt+1（同 task）
    expect(rows[2]!.denial_reason).toBeNull(); // admitted 非 denied（护照窗放行）
    expect(holdOf(rows[1]!)?.['budgetRef']).toBe(d1); // unknown attempt hold 保持
    expect(holdOf(rows[2]!)?.['budgetRef']).toBe(d1); // retry attempt 归原域
    expect(domainAttemptCount(dbPath, d1)).toBe(3);

    // wrapper 侧清的判别点：done 分支在 dialogueHost.ts:2273 提前 return，不经过
    // :2283 的 turn-lane 清——此后新 turn 的 admission 不被 hold 只能归因于
    // models.ts wrapper 的 settled 成功点 clearUnknownPresent。若 wrapper 清缺失
    // （只修 turn-lane 清的半吊子修复形态），u3 将永久 queued。
    const u3 = await awaitTurnBounded(
      host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'w:u3', '叶5f-B2 S3 u3 后续轮载荷'),
        noTool,
      ),
      'S3 u3 后续 turn（wrapper 清判别式）',
    );
    expect(u3.status).toBe('completed');
    expect(dispatch.calls.length).toBe(4);
    const finalRows = readAttempts(dbPath, cid);
    expect(finalRows).toHaveLength(4); // u1 / r1-1 / r1-2 / u3
    expect(finalRows[3]!.status).toBe('settled');
    expect(holdOf(finalRows[3]!)?.['budgetRef']).toBe(d1);
    expect(unknownHoldBoundaryCount(dbPath, cid)).toBe(0); // 零会话级 hold 痕迹
  }, 180_000);

  it('S4：abort 路径清——r1 retryable 失败（标记已随 settleFailure 落下）→ 退避等待中 abort → 轮终局 aborted（无任何成功结算，:2283 abort 终局清是唯一恢复点）→ 同会话新 turn u2 必须 completed、r1 unknown 行原样保持', async () => {
    const projectPath = path.join(root, 'd5fb2-abort-clear');
    writePlans(projectPath, { [PLAN_HUGE]: { ceilingTokens: PLAN_CEILINGS[PLAN_HUGE] } });
    const dispatch = new LeafD5fB2Dispatch();
    dispatch.reply('叶5f-B2 S4 u1 声明答案');
    dispatch.failRetryable();
    dispatch.reply('叶5f-B2 S4 u2 后续轮答案');
    const host = await openHost(projectPath, dispatch.dispatch);

    const sessionId = 'd5fb2-s4-session';
    await driveCompletedTurn(
      host,
      projectPath,
      sessionId,
      'b:u1',
      '叶5f-B2 S4 u1 声明载荷（plan-huge）',
      {
        planId: PLAN_HUGE,
      },
    );
    const dbPath = dbPathOf(projectPath);
    const cid = readSessionCid(dbPath, projectPath, sessionId);

    // r1：retryable 失败已派发（calls=1；失败结算+标记随之落下）→ 退避等待中
    // abort（baseDelayMs 2000 的窗内，retry 尚未派发）。
    const controller = new AbortController();
    const r1Promise = host.ports.runNativeTurn(
      turnInput(
        projectPath,
        sessionId,
        'b:r1',
        '叶5f-B2 S4 retryable 失败轮载荷',
        undefined,
        controller.signal,
      ),
      noTool,
    );
    await pollUntil(
      () => dispatch.calls.length,
      (n) => n === 1,
      'S4 首 attempt 已派发',
    );
    await new Promise((resolve) => setTimeout(resolve, 200)); // 失败结算+标记落下（余量）
    controller.abort();
    const r1 = await awaitTurnBounded(r1Promise, 'S4 r1 aborted 终局');
    expect(r1.status).toBe('aborted');
    if (r1.status !== 'aborted') {
      throw new Error(
        `S4: r1 expected aborted, got ${r1.status}${r1.status === 'error' ? `: ${r1.error}` : ''}`,
      );
    }

    // r1 唯一物理 attempt 保持 unknown 保守账（settleFailure 先于 abort）。
    const rows = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 2 && rs[1]!.status === 'unknown',
      'S4 attempts 收敛（u1 settled / r1 unknown）',
    );
    expect(dispatch.calls.length).toBe(2); // u1 + r1 首失败（retry 未派发即 abort）

    // abort 终局清的判别点：本 turn 无任何成功结算（wrapper 清点全在 settled
    // 成功路径）——此后新 turn 的 admission 不被 hold 只能归因于 executeTurn:2283
    // 对 aborted 终局的清。若缺失，u2 将永久 queued（原始缺陷的 abort 变体）。
    const u2 = await awaitTurnBounded(
      host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'b:u2', '叶5f-B2 S4 u2 后续轮载荷'),
        noTool,
      ),
      'S4 u2 后续 turn（abort 终局清判别式）',
    );
    expect(u2.status).toBe('completed');
    expect(dispatch.calls.length).toBe(3);
    expect(rows[1]!.status).toBe('unknown'); // abort 后 unknown 行原样（不被 abort 抹账）
    expect(readAttempts(dbPath, cid)[1]!.status).toBe('unknown');
    expect(unknownHoldBoundaryCount(dbPath, cid)).toBe(0); // 零会话级 hold 痕迹
  }, 180_000);

  it('S5：零预算侵蚀——失败轮 unknown attempt 行 hold（budgetRef/reservedTokens/全 outcome_json）字节级原样、预算域计数恰 +1（仅成功轮自身行）、成功清不抹 unknown 账', async () => {
    const projectPath = path.join(root, 'd5fb2-zero-erosion');
    writePlans(projectPath, { [PLAN_HUGE]: { ceilingTokens: PLAN_CEILINGS[PLAN_HUGE] } });
    const dispatch = new LeafD5fB2Dispatch();
    dispatch.reply('叶5f-B2 S5 u1 声明答案');
    dispatch.fail('leafD5fB2 fixture: deliberate non-retryable provider refusal for z:f1');
    dispatch.reply('叶5f-B2 S5 f2 成功轮答案');
    const host = await openHost(projectPath, dispatch.dispatch);

    const sessionId = 'd5fb2-s5-session';
    await driveCompletedTurn(
      host,
      projectPath,
      sessionId,
      'z:u1',
      '叶5f-B2 S5 u1 声明载荷（plan-huge）',
      {
        planId: PLAN_HUGE,
      },
    );
    const f1 = await host.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'z:f1', '叶5f-B2 S5 失败轮载荷'),
      noTool,
    );
    expect(f1.status).toBe('error');

    const dbPath = dbPathOf(projectPath);
    const cid = readSessionCid(dbPath, projectPath, sessionId);
    const d1 = `run-budget:${cid}:z:u1`;
    const before = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 2 && rs[1]!.status === 'unknown',
      'S5 失败轮落账收敛（u1 settled / f1 unknown）',
    );
    // 快照（成功清发生前）：f1 行 outcome_json 原文（字节级）+ 域账/binding 计数。
    const f1Before = before[1]!;
    const f1OutcomeBefore = f1Before.outcome_json!;
    const domainBefore = domainAttemptCount(dbPath, d1);
    const bindingBefore = bindingCount(dbPath, cid);
    expect(domainBefore).toBe(2); // u1 + f1（unknown 行 hold 计入保守账）
    expect(bindingBefore).toBe(2);
    const holdBefore = holdOf(f1Before);
    expect(holdBefore?.['budgetRef']).toBe(d1);
    expect(holdBefore?.['reservedTokens']).toBe(REQUEST_NO_CAP); // 预留不被改写
    expect(holdBefore?.['ceilingTokens']).toBe(PLAN_CEILINGS[PLAN_HUGE]);

    // 成功轮（wrapper settled 成功点 + turn-lane 双清路径均触达）。
    const f2 = await awaitTurnBounded(
      host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, 'z:f2', '叶5f-B2 S5 f2 成功轮载荷'),
        noTool,
      ),
      'S5 f2 成功轮',
    );
    expect(f2.status).toBe('completed');

    // 零侵蚀断言：f1 行 outcome_json 字节级全等（成功清只动进程内 Set，不动 DB）；
    // 域账恰 +1（f2 自身行）、binding 恰 +1；f1 status/hold 原样。
    const after = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 3 && rs[2]!.status === 'settled',
      'S5 成功轮落账收敛（3 行）',
    );
    expect(dispatch.calls.length).toBe(3);
    const f1After = after[1]!;
    expect(f1After.status).toBe('unknown'); // 保守账 status 不变
    expect(f1After.outcome_json).toBe(f1OutcomeBefore); // 字节级原样
    expect(holdOf(f1After)).toEqual(holdBefore); // hold 全量字段不变
    expect(domainAttemptCount(dbPath, d1)).toBe(domainBefore + 1); // 恰 +1（仅 f2 行）
    expect(bindingCount(dbPath, cid)).toBe(bindingBefore + 1);
    expect(holdOf(after[2]!)?.['budgetRef']).toBe(d1);
    expect(holdOf(after[2]!)?.['reservedTokens']).toBe(REQUEST_NO_CAP);
  }, 180_000);
});
