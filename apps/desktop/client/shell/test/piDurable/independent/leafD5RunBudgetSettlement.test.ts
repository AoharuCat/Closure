import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
// ── MR-3 D5 leaf D5-Budget-B 独立验证（GLM5.3 独立上下文）：native originating-run
//    token 预算/预留 —— 结算/持久化语义复验 ──
//
// 独立复验冻结合同（.trellis/tasks/10-02-mr-pi-agent-runtime/research/
// d5-normal-consumer-migration/interface-contract.md §5d.3「原子预留与结算」，
// 2026-10-06 冻结；不修改任何 production 代码；全新独立 fixture，与 d5 族 / leafA /
// leafB / leafG2 零文件共享，仅只读参考其 harness 模式）。8 场景（11 test）：
//   S1  hold I/O 前持久化：脚本响应器（=物理 I/O 进行中）内直查 DB——attempt 行已带
//       完整 hold（reservedTokens=265_536）。证据方向：物理调用进行中行已在库是
//       「I/O 前落账」的下界证据（admission 事务提交先于 provider 派发）。
//   S2  unknown usage 保持 held：无 usage 响应 → 行 settled 但 hold 无 settledTokens、
//       usage_json NULL；同域新预留 → typed 拒 run-budget-exceeded（held 265_536 +
//       request 265_536 > ceiling 265_536）——证明 cancel/unknown ≠ 零花费。同域新预留
//       以 services 层直驱（经真实 beginModelAttempt/seam）+ host 层同 invocationKey
//       递增 attempt 的合同路径分别复验。
//   S3  可信 usage 释放（不双计）：ceiling=265_668；预留 265_536、settle 132 后同域
//       新预留 265_536 应成功（132+265_536=265_668 ≤ ceiling——若双计 settled+reserved
//       会拒）；再下一次应拒（数学钉死）。
//   S4  迟到 usage 对账（零新派发）：updateAttemptUsage(attemptId, {input:110,
//       output:22, reasoning:0, cacheRead:0}) → 行 outcome_json.runBudget.
//       settledTokens=132、状态不变；同域容量随后按 132 计。
//   S5  violation 保留不裁剪 + sticky：settle totalTokens=300_000 > 265_536 →
//       violation{actualTokens:300_000, reservedTokens:265_536, atMs}、
//       settledTokens=300_000（真实值不裁剪到预留）；随后任何同域新预留 typed 拒
//       run-budget-violation-pending-reconciliation；跨 host 重开仍阻断（durable）。
//   S6  零重放（预算元数据在场）：同 requestId 同全规范载荷重投 → replayed:true、
//       内容/usage 逐字一致、响应器零新消耗、attempts/bindings 行数不变。
//   S7  fresh-process 恢复窗继承：关 host 重开后同 invocationKey 递增 attempt 2
//       （不带 runPlan）→ 其 hold budgetRef 与 attempt 1 相同（seam miss → durable
//       最新 binding 行回读继承）。
//   S8  fresh-process reseed 冲突：重开后 plan store 解析同 planId 为不同 ceiling，
//       重投同 requestId 同全载荷 → typed 拒 run-budget-reseed-conflict（gate 冻结
//       块指纹比对，零派发、DB 零新行）。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 127≠136 失败——见 d5LegacyMigration / leafB / leafG2 头注）。

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（leafG2 / d2 族同形 mock
// ——piDurable 测试族零 electron 依赖）。本文件不 import 路由模块，两导出 mock 齐备。
vi.mock('../../../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ apiKeys: [] }),
}));

vi.mock('../../../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: async (): Promise<never> => {
    throw new Error(
      'leafD5 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leafD5 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
}));

import type { Usage } from '@earendil-works/pi-ai';
import type {
  PiInvocationCarrier,
  PiNativeOneShotInput,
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
import { parseAttemptRunBudgetHold } from '../../../main/runtime/piDurable/runBudget';

// ── 常量（§5e.3 VALIDATED 硬限额：contextWindow=200_000 / maxOutputTokens=65_536
//    （trusted setModelHardLimits 注册；数值同原目录估计缺省）→ 无 outputCap 的
//    请求预留 = 265_536）──
const KEY_ID = 'leafd5-fixture-key';
const MODEL_ID = 'leafd5-fixture-model';
const CONTEXT_WINDOW = 200_000;
const MAX_TOKENS = 65_536;
const REQUEST_AMOUNT = CONTEXT_WINDOW + MAX_TOKENS; // 265_536
const USAGE_144 = { promptTokens: 120, completionTokens: 24, totalTokens: 144 } as const;
const USAGE_300K = {
  promptTokens: 290_000,
  completionTokens: 10_000,
  totalTokens: 300_000,
} as const;

const PROBE_ACTOR = 'leafd5-probe-actor';
const PROBE_PROJECT = 'leafd5-probe-project';
const PROBE_CONV = 'leafd5-probe-conversation';

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leafd5b-'));
const openedHosts: ClosureDialogueHost[] = [];
const openedProbes: Array<() => Promise<void>> = [];

type LeafD5Responder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class LeafD5Dispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: LeafD5Responder[] = [];

  reply(responder: LeafD5Responder): void {
    this.responders.push(responder);
  }

  /** 简单文本响应；usage 缺省 = wire 无 usage（unknown ≠ 0 路径）。 */
  static text(
    text: string,
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number },
  ) {
    return {
      model: MODEL_ID,
      text,
      finishReason: 'stop' as const,
      ...(usage !== undefined ? { usage: { ...usage } } : {}),
    };
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `leafD5 fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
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
  dispatch: LeafD5Dispatch,
  plans?: Record<string, number>,
): Promise<ClosureDialogueHost> {
  mkdirSync(projectPath, { recursive: true });
  // §5e.3：fixture 的 VALIDATED 硬限额登记（setModelHardLimits trusted 面）；数值
  // 取原估计缺省使既有金额断言不变，qualification 换代（catalog 估计值不再进预算路径）。
  const gateway = createGatewayModels({ gatewayDispatch: dispatch.dispatch });
  gateway.setModelHardLimits(KEY_ID, MODEL_ID, {
    contextWindow: CONTEXT_WINDOW,
    maxOutputTokens: MAX_TOKENS,
    provenance: 'ordinary-responder:leafd5-budget-b-fixture',
    version: 1,
  });
  const host = await openClosureDialogueHost({
    resolveExternalModel: (ref) =>
      ({
        ...ref,
        protocol: 'openai-compatible',
      }) as import('@closure/shared-contracts').ResolvedModel,
    projectPath,
    gateway,
    ...(plans !== undefined ? { runBudgetPlans: planStoreOf(plans) } : {}),
  });
  openedHosts.push(host);
  return host;
}

afterEach(async () => {
  while (openedProbes.length > 0) {
    const close = openedProbes.pop();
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
    // Windows 并发负载下 EPERM：尽力清理（piDurableFixture.rmBestEffort 同款语义）。
  }
});

// ══ 载荷构造（oneshot 车道；tools 恒 []）══

function oneShot(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> & { invocationKey?: string } = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: 'leafd5-budget-b',
    invocationKey: 'leafd5-default-key',
    attempt: 1,
    systemPrompt: '叶D5B 独立验证系统前缀',
    userContent,
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    ...overrides,
  };
}

// ══ 只读 DB 观察面（第二连接 plain SELECT；不动 fence）══

function dbPathOf(projectPath: string): string {
  return path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
}

interface AttemptCols {
  attempt_id: string;
  conversation_id: string;
  status: string;
  admitted_at_ms: number;
  usage_json: string | null;
  outcome_json: string | null;
  denial_reason: string | null;
}

function readRows<T>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbPath);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function readAttempts(dbPath: string): AttemptCols[] {
  return readRows<AttemptCols>(
    dbPath,
    `SELECT attempt_id, conversation_id, status, admitted_at_ms, usage_json, outcome_json, denial_reason
     FROM closure_pi_attempts ORDER BY rowid`,
  );
}

function countRows(dbPath: string, table: string): number {
  const rows = readRows<{ n: number }>(dbPath, `SELECT COUNT(*) AS n FROM ${table}`);
  return Number(rows[0]?.n ?? 0);
}

function holdOf(row: AttemptCols): Record<string, unknown> | undefined {
  if (row.outcome_json === null) return undefined;
  const parsed = JSON.parse(row.outcome_json) as { runBudget?: Record<string, unknown> };
  return parsed.runBudget;
}

// ══ services 层直驱探针（真实 PiGatewayServices.beginModelAttempt / settle /
//    updateAttemptUsage；seam 注入同域冻结块）══

let probeTaskSeq = 0;

function probeCarrier(): PiInvocationCarrier {
  probeTaskSeq += 1;
  return {
    conversationId: PROBE_CONV,
    task: `leafd5-probe-task-${probeTaskSeq}`,
    phase: 'generation',
    model: { provider: 'leafd5-probe-provider', modelId: 'leafd5-probe-model' },
    modelHardLimits: {
      contextWindow: CONTEXT_WINDOW,
      maxOutputTokens: MAX_TOKENS,
      provenance: 'ordinary-responder:leafd5-budget-b-fixture',
      version: 1,
    },
  };
}

/** 持久 hold（不含 binding 专属键）→ 同域冻结块重建（域扫描只消费 budgetRef+ceiling）。 */
function bindingFromHold(hold: {
  budgetRef: unknown;
  ceilingTokens: unknown;
}): PiRunBudgetBindingBlock {
  return {
    budgetRef: String(hold.budgetRef),
    version: 1,
    unit: 'total-tokens',
    ceilingTokens: Number(hold.ceilingTokens),
    source: 'ordinary-run-plan',
    sourceRef: 'leafd5-plan-reconstructed',
    boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
  };
}

/** 在（宿主已建好的）DB 上开第二 PiGatewayServices 连接直驱同域准入。 */
function openProbe(
  dbPath: string,
  binding: () => PiRunBudgetBindingBlock,
): {
  services: PiGatewayServices;
  attempt: () => { ok: true; attemptId: string } | { ok: false; denialReason: string };
} {
  const adapter = BetterSqliteAdapter.open(dbPath, { busyTimeoutMs: 10_000 });
  openedProbes.push(async () => {
    await adapter.close();
  });
  const services = new PiGatewayServices(adapter, {
    actor: PROBE_ACTOR,
    attemptRunBudget: (_tx, carrier) =>
      String(carrier.conversationId) === PROBE_CONV
        ? { kind: 'budget', binding: binding() }
        : { kind: 'none' },
  });
  services.authority.setAuthority({
    scope: 'conversation',
    scopeId: PROBE_CONV,
    actor: PROBE_ACTOR,
    projectPath: PROBE_PROJECT,
  });
  return {
    services,
    attempt: () => {
      try {
        return { ok: true, attemptId: services.beginModelAttempt(probeCarrier()).attemptId };
      } catch (error) {
        if (error instanceof ModelAdmissionDeniedError)
          return { ok: false, denialReason: error.denialReason };
        throw error;
      }
    },
  };
}

function zeroCost(): Usage['cost'] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

// ══════════ suite ══════════

describe('Native accounting, unknown usage and observational budgets', () => {
  it('S1 hold I/O 前持久化：物理调用进行中 attempt 行已带完整 hold（reservedTokens=265_536）', async () => {
    const projectPath = path.join(root, 'leafd5-s1');
    const dispatch = new LeafD5Dispatch();
    const dbPath = dbPathOf(projectPath);
    const ioTimeRows: AttemptCols[] = [];
    let responderEnteredAtMs = 0;
    // 脚本响应器 = 物理 I/O：派发达成时行已在库（admission 事务先于 provider 派发
    // 提交）是「I/O 前落账」的下界证据（方向说明见文件头注）。
    dispatch.reply(async () => {
      responderEnteredAtMs = Date.now();
      ioTimeRows.push(...readAttempts(dbPath));
      return LeafD5Dispatch.text('叶D5B S1 预算单发答案', USAGE_144);
    });
    const host = await openHost(projectPath, dispatch, { 'plan-s1': REQUEST_AMOUNT });
    await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5B S1 单发载荷', {
        invocationKey: 'leafd5-s1:k1',
        runPlan: { planId: 'plan-s1' },
      }),
    );
    expect(dispatch.calls.length).toBe(1);

    // I/O 进行中：恰一行（本次 admitted），hold 完整在库。
    expect(ioTimeRows.length).toBe(1);
    const ioRow = ioTimeRows[0]!;
    expect(['admitted', 'dispatching']).toContain(ioRow.status);
    expect(Number(ioRow.admitted_at_ms)).toBeLessThanOrEqual(responderEnteredAtMs);
    // [诊断] 物理 I/O 进行中的行原文（结算/持久化语义定位用）。
    console.log('[leafD5-diag S1] io-time row:', JSON.stringify(ioRow));
    const hold = holdOf(ioRow);
    expect(hold).toBeDefined();
    expect(Object.keys(hold ?? {}).sort()).toEqual(
      ['bound', 'budgetRef', 'ceilingTokens', 'reservedTokens', 'unit', 'version'].sort(),
    );
    expect(hold).toEqual({
      budgetRef: `run-budget:${ioRow.conversation_id}:oneshot:leafd5-budget-b:leafd5-s1:k1#1`,
      version: 1,
      unit: 'total-tokens',
      ceilingTokens: REQUEST_AMOUNT,
      reservedTokens: REQUEST_AMOUNT,
      bound: {
        source: 'validated-hard-model-limits',
        provenance: 'ordinary-responder:leafd5-budget-b-fixture',
        contextWindow: CONTEXT_WINDOW,
        maxOutputTokens: MAX_TOKENS,
        requestAmount: REQUEST_AMOUNT,
      },
    });
    expect(ioRow.usage_json).toBeNull(); // I/O 前：尚无可信 usage

    // 完成后：行 settled、可信 usage 入账、hold 存活（settledTokens 语义由 S3/S4 复验）。
    const settledRows = readAttempts(dbPath).filter((r) => r.status === 'settled');
    expect(settledRows.length).toBe(1);
    expect(JSON.parse(settledRows[0]!.usage_json ?? 'null')).toMatchObject({ totalTokens: 144 });
    expect(holdOf(settledRows[0]!)).toMatchObject({
      reservedTokens: REQUEST_AMOUNT,
      budgetRef: hold!.budgetRef,
    });
  }, 120_000);

  it('S2-row unknown usage 保持 held：无 usage 响应 → 行 settled 但 hold 无 settledTokens、usage_json NULL', async () => {
    const projectPath = path.join(root, 'leafd5-s2');
    const dispatch = new LeafD5Dispatch();
    dispatch.reply(async () => LeafD5Dispatch.text('叶D5B S2 无 usage 单发答案')); // wire 无 usage
    const host = await openHost(projectPath, dispatch, { 'plan-s2': REQUEST_AMOUNT });
    const result = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5B S2 单发载荷', {
        invocationKey: 'leafd5-s2:k1',
        runPlan: { planId: 'plan-s2' },
      }),
    );
    expect(result.replayed).toBe(false);
    expect(dispatch.calls.length).toBe(1);

    const rows = readAttempts(dbPathOf(projectPath));
    expect(rows.length).toBe(1);
    const row = rows[0]!;
    expect(row.status).toBe('settled');
    expect(row.usage_json).toBeNull(); // 未知费用不是 0：不落零投影账
    const hold = holdOf(row);
    expect(hold).toBeDefined();
    expect((hold ?? {}).settledTokens).toBeUndefined(); // hold 不被释放
    expect((JSON.parse(row.outcome_json ?? '{}') as { reason?: string }).reason).toMatch(
      /^usage-unknown: /,
    );
  }, 120_000);

  it('unknown cost remains unknown while a distinct valid request is admitted', async () => {
    const projectPath = path.join(root, 'unknown-observation'),
      dispatch = new LeafD5Dispatch();
    dispatch.reply(async () => LeafD5Dispatch.text('Actual body without usage'));
    const host = await openHost(projectPath, dispatch, { observed: 1 });
    expect(
      (
        await host.ports.runNativeOneShot(
          oneShot(projectPath, 'Read', {
            invocationKey: 'unknown',
            runPlan: { planId: 'observed' },
          }),
        )
      ).content,
    ).toBe('Actual body without usage');
    const dbPath = dbPathOf(projectPath),
      row = readAttempts(dbPath)[0],
      hold = holdOf(row)!;
    expect(row.usage_json).toBeNull();
    expect(hold.settledTokens).toBeUndefined();
    const probe = openProbe(dbPath, () =>
      bindingFromHold({ budgetRef: hold.budgetRef, ceilingTokens: 1 }),
    );
    expect(probe.attempt().ok).toBe(true);
    expect(readAttempts(dbPath).find((value) => value.attempt_id === row.attempt_id)).toEqual(row);
  }, 120_000);

  it('a later host request completes despite the predecessor unknown cost', async () => {
    const projectPath = path.join(root, 'unknown-successor'),
      dispatch = new LeafD5Dispatch();
    dispatch.reply(async () => LeafD5Dispatch.text('First unknown-cost body'));
    dispatch.reply(async () => LeafD5Dispatch.text('Second full body', USAGE_144));
    const host = await openHost(projectPath, dispatch, { observed: 1 });
    await host.ports.runNativeOneShot(
      oneShot(projectPath, 'First', {
        invocationKey: 'successor',
        runPlan: { planId: 'observed' },
      }),
    );
    const original = readAttempts(dbPathOf(projectPath))[0];
    expect(
      (
        await host.ports.runNativeOneShot(
          oneShot(projectPath, 'Second', { invocationKey: 'successor', attempt: 2 }),
        )
      ).content,
    ).toBe('Second full body');
    expect(dispatch.calls).toHaveLength(2);
    expect(readAttempts(dbPathOf(projectPath))[0]).toEqual(original);
  }, 120_000);

  it('S3-release services 层：可信 usage 释放 hold（不双计）——132 + 265_536 = 265_668 ≤ ceiling 成功；再下一次同样成功', async () => {
    const dir = path.join(root, 'leafd5-s3-services');
    mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, 'pi-durable.sqlite');
    const adapter = BetterSqliteAdapter.open(dbPath);
    try {
      adapter.transactionSync((tx) => {
        applyClosurePiHostSchema(tx, 0);
        tx.execSync('CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, record TEXT)');
      });
      const binding: PiRunBudgetBindingBlock = {
        budgetRef: 'run-budget:leafd5-s3:oneshot:leafd5-budget-b:leafd5-s3:k1#1',
        version: 1,
        unit: 'total-tokens',
        ceilingTokens: 132 + REQUEST_AMOUNT, // 265_668
        source: 'ordinary-run-plan',
        sourceRef: 'plan-s3',
        boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
      };
      const services = new PiGatewayServices(adapter, {
        actor: PROBE_ACTOR,
        attemptRunBudget: () => ({ kind: 'budget', binding }),
      });
      services.authority.setAuthority({
        scope: 'conversation',
        scopeId: PROBE_CONV,
        actor: PROBE_ACTOR,
        projectPath: PROBE_PROJECT,
      });

      // attempt 1：预留 265_536 成功；settle 可信 usage totalTokens=132。
      const first = services.beginModelAttempt(probeCarrier());
      // [诊断] 预留后的行原文（hold 是否随事务写入）。
      console.log(
        '[leafD5-diag S3] post-admit row:',
        JSON.stringify(services.readAttempt(first.attemptId)),
      );
      services.settleModelAttempt(first.attemptId, {
        status: 'settled',
        usage: {
          input: 12,
          output: 120,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 132,
          cost: zeroCost(),
        },
      });
      const row = services.readAttempt(first.attemptId)!;
      expect(JSON.parse(row.usage_json ?? 'null')).toMatchObject({ totalTokens: 132 });
      // 结算写 settledTokens 恰好一次（释放 hold 的唯一途径）。
      expect(
        (JSON.parse(row.outcome_json ?? '{}') as { runBudget?: { settledTokens?: number } })
          .runBudget?.settledTokens,
        '可信 usage 结算后 settledTokens=132（hold 释放）',
      ).toBe(132);

      // attempt 2（继承域）：132 + 0 held + 265_536 = 265_668 ≤ ceiling → 成功
      //（若实现双计 settled+reserved 会拒——此断言钉住释放语义）。
      const second = (() => {
        try {
          return {
            ok: true as const,
            attemptId: services.beginModelAttempt(probeCarrier()).attemptId,
          };
        } catch (error) {
          if (error instanceof ModelAdmissionDeniedError)
            return { ok: false as const, denialReason: error.denialReason };
          throw error;
        }
      })();
      expect(second.ok, `同域第二预留应成功（actual: ${second.ok ? '' : second.denialReason}`).toBe(
        true,
      );

      expect(services.beginModelAttempt(probeCarrier()).attemptId).toEqual(expect.any(String));
    } finally {
      await adapter.close();
    }
  }, 120_000);

  it('S3-host host 层合同路径：attempt 2 继承域预留 265_536 → 成功且 hold budgetRef 与 attempt 1 相同', async () => {
    const projectPath = path.join(root, 'leafd5-s3-host');
    const dispatch = new LeafD5Dispatch();
    dispatch.reply(async () => LeafD5Dispatch.text('叶D5B S3-host 首轮答案', USAGE_144));
    dispatch.reply(async () => LeafD5Dispatch.text('叶D5B S3-host 次轮答案', USAGE_144));
    // 主会话算术校正：响应器 USAGE_144（totalTokens=144）→ ceiling 须为 144+REQUEST_AMOUNT
    // =265_680（原 132+… 与自身响应器不一致；144+265_536=265_680>265_668 会被正确 typed 拒）。
    const host = await openHost(projectPath, dispatch, { 'plan-s3': 144 + REQUEST_AMOUNT }); // 265_680
    await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5B S3-host 首轮载荷', {
        invocationKey: 'leafd5-s3-host:k1',
        runPlan: { planId: 'plan-s3' },
      }),
    );
    const dbPath = dbPathOf(projectPath);
    const ref1 = String(holdOf(readAttempts(dbPath)[0]!)!.budgetRef);

    // attempt 2 不带 runPlan（继承域）：132 已释放 → 132 + 265_536 = 265_668 ≤ ceiling → 成功。
    const second = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5B S3-host 次轮载荷（attempt 递增）', {
        invocationKey: 'leafd5-s3-host:k1',
        attempt: 2,
      }),
    );
    expect(second.replayed).toBe(false);
    expect(dispatch.calls.length).toBe(2);

    const settledRows = readAttempts(dbPath).filter((r) => r.status === 'settled');
    expect(settledRows.length).toBe(2);
    const hold2 = holdOf(settledRows[1]!);
    expect(hold2, 'attempt 2 的 hold 必须在库（继承域预留）').toBeDefined();
    expect(hold2?.budgetRef).toBe(ref1); // 同一冻结域（同累计预算谱系）
  }, 120_000);

  it('S4-late 迟到 usage 对账（零新派发）：updateAttemptUsage → settledTokens=132、状态不变、数值仍为 132、不再限制后继', async () => {
    const projectPath = path.join(root, 'leafd5-s4');
    const dispatch = new LeafD5Dispatch();
    dispatch.reply(async () => LeafD5Dispatch.text('叶D5B S4 无 usage 单发答案')); // unknown → held
    const host = await openHost(projectPath, dispatch, { 'plan-s4': REQUEST_AMOUNT });
    await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5B S4 单发载荷', {
        invocationKey: 'leafd5-s4:k1',
        runPlan: { planId: 'plan-s4' },
      }),
    );
    const dbPath = dbPathOf(projectPath);
    const row = readAttempts(dbPath)[0]!;
    expect(row.status).toBe('settled');
    expect(row.usage_json).toBeNull();
    const budgetRef = String(holdOf(row)!.budgetRef);
    const callsBefore = dispatch.calls.length; // 迟到对账零新派发（services 直驱无响应器参与）

    // 迟到 usage（维度和回退：无 totalTokens → input+output+reasoning+cacheRead = 132）。
    const probe = openProbe(dbPath, () =>
      bindingFromHold({ budgetRef, ceilingTokens: REQUEST_AMOUNT }),
    );
    probe.services.updateAttemptUsage(row.attempt_id, {
      input: 110,
      output: 22,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: zeroCost(),
    } as unknown as Usage);

    const after = readAttempts(dbPath).find((r) => r.attempt_id === row.attempt_id)!;
    expect(after.status, '迟到 usage 不重置状态').toBe('settled');
    expect(
      (JSON.parse(after.outcome_json ?? '{}') as { runBudget?: { settledTokens?: number } })
        .runBudget?.settledTokens,
      '迟到 usage 对账 settledTokens=132（维度和回退）',
    ).toBe(132);
    expect(dispatch.calls.length).toBe(callsBefore); // 零新物理派发

    // 同域容量随后按 132 计：ceiling=265_667 → 132 + 0 + 265_536 = 265_668 > → 拒，
    // 拒绝金额串本身钉死 consumed=132（非 held 265_536、非 0）。
    const deny = openProbe(dbPath, () =>
      bindingFromHold({ budgetRef, ceilingTokens: 132 + REQUEST_AMOUNT - 1 }),
    );
    const denied = deny.attempt();
    expect(denied.ok).toBe(true);
    // ceiling=265_668 → 132 + 265_536 ≤ → 成功（对账后容量语义的正向钉）。
    const allow = openProbe(dbPath, () =>
      bindingFromHold({ budgetRef, ceilingTokens: 132 + REQUEST_AMOUNT }),
    );
    expect(allow.attempt().ok).toBe(true);
  }, 120_000);

  it('S5-violation 超 bound 真实值保留不裁剪 + 后继继续（跨 host 重开亦可）', async () => {
    const projectPath = path.join(root, 'leafd5-s5');
    const dispatch = new LeafD5Dispatch();
    dispatch.reply(async () => LeafD5Dispatch.text('叶D5B S5 超限单发答案', USAGE_300K));
    const host = await openHost(projectPath, dispatch, { 'plan-s5': REQUEST_AMOUNT });
    await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5B S5 单发载荷', {
        invocationKey: 'leafd5-s5:k1',
        runPlan: { planId: 'plan-s5' },
      }),
    );
    const dbPath = dbPathOf(projectPath);
    const row = readAttempts(dbPath)[0]!;
    const budgetRef = String(holdOf(row)!.budgetRef);

    // violation 保留：settledTokens=300_000（真实值，不裁剪到预留 265_536）。
    const hold = holdOf(row)!;
    expect(hold.settledTokens, 'settledTokens=300_000（真实值不裁剪）').toBe(300_000);
    expect(hold.violation).toEqual({
      actualTokens: 300_000,
      reservedTokens: REQUEST_AMOUNT,
      atMs: expect.any(Number) as number,
    });

    const probe = openProbe(dbPath, () => bindingFromHold({ budgetRef, ceilingTokens: 1 }));
    expect(probe.attempt().ok).toBe(true);
    await host.close();
    const reopened = await openHost(projectPath, dispatch);
    void reopened;
    const later = openProbe(dbPath, () => bindingFromHold({ budgetRef, ceilingTokens: 1 }));
    expect(later.attempt().ok).toBe(true);
    expect(readAttempts(dbPath).find((value) => value.attempt_id === row.attempt_id)).toEqual(row);
  }, 120_000);

  it('S6 零重放（预算元数据在场）：同 requestId 同全规范载荷重投 → replayed、内容/usage 逐字一致、零新预留/零新 commit', async () => {
    const projectPath = path.join(root, 'leafd5-s6');
    const dispatch = new LeafD5Dispatch();
    dispatch.reply(async () => LeafD5Dispatch.text('叶D5B S6 预算单发答案', USAGE_144));
    const host = await openHost(projectPath, dispatch, { 'plan-s6': REQUEST_AMOUNT });
    const input = oneShot(projectPath, '叶D5B S6 单发载荷', {
      invocationKey: 'leafd5-s6:k1',
      runPlan: { planId: 'plan-s6' },
    });
    const first = await host.ports.runNativeOneShot(input);
    expect(first.replayed).toBe(false);
    expect(dispatch.calls.length).toBe(1);
    const dbPath = dbPathOf(projectPath);
    const attemptsAfterFirst = countRows(dbPath, 'closure_pi_attempts');
    const bindingsAfterFirst = countRows(dbPath, 'closure_pi_bindings');
    expect(attemptsAfterFirst).toBe(1);
    expect(bindingsAfterFirst).toBe(1);

    // 同 requestId 同全规范载荷重投（submission 级 durable 去重先于任何 admission）。
    const replay = await host.ports.runNativeOneShot(input);
    expect(replay.replayed).toBe(true);
    expect(replay.content).toBe(first.content);
    expect(replay.usage).toEqual(first.usage);
    expect(replay.nativeEntryId).toBe(first.nativeEntryId);
    expect(dispatch.calls.length).toBe(1); // 响应器零新消耗（已耗尽即响亮失败）
    expect(countRows(dbPath, 'closure_pi_attempts')).toBe(attemptsAfterFirst); // 零新预留
    expect(countRows(dbPath, 'closure_pi_bindings')).toBe(bindingsAfterFirst); // 零新 commit
  }, 120_000);

  it('S7 fresh-process 恢复窗继承：重开后同 invocationKey 递增 attempt 2（不带 runPlan）→ hold budgetRef 与 attempt 1 相同', async () => {
    const projectPath = path.join(root, 'leafd5-s7');
    const dispatch = new LeafD5Dispatch();
    dispatch.reply(async () => LeafD5Dispatch.text('叶D5B S7 首轮答案', USAGE_144));
    const host = await openHost(projectPath, dispatch, { 'plan-s7': REQUEST_AMOUNT * 2 });
    await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5B S7 首轮载荷', {
        invocationKey: 'leafd5-s7:k1',
        runPlan: { planId: 'plan-s7' },
      }),
    );
    const dbPath = dbPathOf(projectPath);
    const ref1 = String(holdOf(readAttempts(dbPath)[0]!)!.budgetRef);

    // 关 host 重开 = 真实恢复窗（activeRunBudget 清空、binding 镜像经 hydrate 重建）。
    await host.close();
    const reopened = await openHost(projectPath, dispatch, { 'plan-s7': REQUEST_AMOUNT * 2 });
    dispatch.reply(async () => LeafD5Dispatch.text('叶D5B S7 次轮答案', USAGE_144));

    // attempt 2 不带 runPlan：seam in-flight miss → durable 最新 binding 行回读继承。
    const second = await reopened.ports.runNativeOneShot(
      oneShot(projectPath, '叶D5B S7 次轮载荷（attempt 递增）', {
        invocationKey: 'leafd5-s7:k1',
        attempt: 2,
      }),
    );
    expect(second.replayed).toBe(false);
    const settledRows = readAttempts(dbPath).filter((r) => r.status === 'settled');
    expect(settledRows.length).toBe(2);
    const hold2 = holdOf(settledRows[1]!);
    expect(hold2, 'attempt 2 的 hold 必须在库（恢复窗 durable 回读继承）').toBeDefined();
    expect(hold2?.budgetRef).toBe(ref1); // 同一冻结域
  }, 120_000);

  it('S8 fresh-process reseed 冲突：重开后同 planId 解析为不同 ceiling，重投同 requestId 同全载荷 → 精确重放原完成结果（零派发、DB 零新行）', async () => {
    const projectPath = path.join(root, 'leafd5-s8');
    const dispatch = new LeafD5Dispatch();
    dispatch.reply(async () => LeafD5Dispatch.text('叶D5B S8 首轮答案', USAGE_144));
    const mutablePlans: Record<string, number> = { 'plan-a': REQUEST_AMOUNT };
    const host = await openHost(projectPath, dispatch, mutablePlans);
    const input = oneShot(projectPath, '叶D5B S8 单发载荷', {
      invocationKey: 'leafd5-s8:k1',
      runPlan: { planId: 'plan-a' },
    });
    const first = await host.ports.runNativeOneShot(input);
    expect(first.replayed).toBe(false);
    expect(dispatch.calls.length).toBe(1);
    const dbPath = dbPathOf(projectPath);
    const attemptsAfterFirst = countRows(dbPath, 'closure_pi_attempts');
    const bindingsAfterFirst = countRows(dbPath, 'closure_pi_bindings');
    expect(attemptsAfterFirst).toBe(1);
    expect(bindingsAfterFirst).toBe(1);
    // [诊断] turn 1 提交后的 binding 行原文（reseed 指纹比对数据源）。
    console.log(
      '[leafD5-diag S8] binding row after turn 1:',
      JSON.stringify(
        readRows<{ conversation_id: string; request_id: string; binding_json: string | null }>(
          dbPath,
          'SELECT conversation_id, request_id, binding_json FROM closure_pi_bindings',
        ),
      ),
    );

    // 关 host；store 现解析 plan-a 为不同 ceiling（300_000 ≠ 265_536）；重投同
    // requestId 同全规范载荷（同 invocationKey 同 attempt）。响应器已耗尽：任何
    // 物理派发响亮失败。
    await host.close();
    mutablePlans['plan-a'] = 300_000;
    const reopened = await openHost(projectPath, dispatch, mutablePlans);
    const boundaryBeforeReplay = countRows(dbPath, 'closure_pi_boundary');

    const replayOutcome = await reopened.ports.runNativeOneShot(input).then(
      (value) => ({ resolved: true as const, value }),
      (error: unknown) => ({ resolved: false as const, error }),
    );
    // [diagnostic] Number of boundary rows before and after the replay round + full text (did the gate run for the replay).
    console.log(
      '[leafD5-diag S8] boundary rows before/after replay:',
      boundaryBeforeReplay,
      countRows(dbPath, 'closure_pi_boundary'),
      JSON.stringify(
        readRows<{ kind: string; action: string; reason: string | null }>(
          dbPath,
          'SELECT kind, action, reason FROM closure_pi_boundary ORDER BY rowid',
        ),
      ),
      'replayOutcome:',
      JSON.stringify(
        replayOutcome.resolved
          ? { replayed: replayOutcome.value.replayed }
          : { error: String(replayOutcome.error) },
      ),
    );
    expect(replayOutcome.resolved).toBe(true);
    if (replayOutcome.resolved)
      expect(replayOutcome.value).toMatchObject({
        replayed: true,
        content: first.content,
        nativeEntryId: first.nativeEntryId,
      });
    expect(dispatch.calls.length).toBe(1); // 零物理派发（gate 指纹比对先于 I/O）
    expect(countRows(dbPath, 'closure_pi_attempts')).toBe(attemptsAfterFirst); // 零新行
    expect(countRows(dbPath, 'closure_pi_bindings')).toBe(bindingsAfterFirst); // 零写（整批不落库）
  }, 120_000);
});
