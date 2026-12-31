import { finiteHttpModelResolver } from './finiteModelResolver';
// ── MR-3 D5 §5f 主线 smoke（main 自有；2026-10-07 original-contract corrections）──
//
// 当前 native 安全合同的主线冒烟（独立 GLM5.3 leaves 另行覆盖深场景/mirror 面）：
//   S1 runPlanStore.resolveDefaultPlanId（§5f.1 普通入口 default plan 读取）：
//      缺文件/corrupt/schema≠1/非 string/漂移后 fresh 读 → undefined；合法 → {planId}。
//   S2 applyModelHardLimitsConfig（§5f.1 硬限额配置消费点）：文件 → 既有
//      setModelHardLimits 登记（key 级通配 + per-model 细分 + 坏条目跳过）；
//      真 host one-shot 声明 plan → reservedTokens = **文件值**之和（链路证明：
//      config → registry → ensureModel → hardLimitsOf → 请求预留）。
//   S3 dialogueHostRegistry.resolveOrdinaryRunPlan（§5f.1 普通生产装配面）。
//   S4 真 host 饱和窗（§5f.2）：1 声明 turn + 64 继承 turn = 65 行单域 →
//      未声明 turn#66 typed 拒 `run-budget-scan-exhausted`（窗口饱和 ≠ sole-domain
//      推断）；声明 turn#67 铸新域成功；同载荷重投（fresh host）= 零新派发 replay。
//   S6 privateProfile §5f.4 效应前校验：junction 祖先 typed 拒、logdir 越根拒。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native）。

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（d5 族同形 mock）。
vi.mock('electron', () => ({
  app: { isPackaged: false, getName: () => 'closure', getPath: () => tmpdir() },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: vi.fn(),
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'd5f smoke fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'd5f smoke fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
  })),
);

import type {
  PiNativeOneShotInput,
  PiNativeToolExecute,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { applyModelHardLimitsConfig } from '@closure/pi-runtime-host/runtime/piDurable/modelHardLimitsConfig';
import { resolveOrdinaryRunPlan } from '../../main/runtime/piDurable/dialogueHostRegistry';
import {
  validatePrivateProfileLogDir,
  validatePrivateProfileRoot,
} from '../../main/bootstrap/privateProfile';

const SOURCE = 'd5f-smoke-material';
const USAGE = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;

const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-smoke-'));

// hermetic 模型配置（10-17 依赖现代化）：readModelConfigFromDisk 默认读真实
// ~/.orison/model——开发机存 safeStorage v10 密钥时 Electron-as-Node 车道无
// safeStorage，decrypt 抛 SecretDecryptionError。重定向到空 temp 模型目录
// （sidecar 全走 getModelDir()，空目录 = 夹具预期「零凭据」态）。
const modelConfigDir = mkdtempSync(path.join(tmpdir(), 'mr3-d5-smoke-modelcfg-'));
_setModelConfigDirForTest(modelConfigDir);

afterAll(() => {
  _setModelConfigDirForTest(null);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    rmSync(modelConfigDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows EPERM：尽力清理（piDurableFixture 同款语义）。
  }
});

// ══ 载荷/观察面 helpers ══

function writePlansRaw(projectPath: string, text: string): void {
  const orisonDir = path.join(projectPath, '.closure');
  mkdirSync(orisonDir, { recursive: true });
  writeFileSync(path.join(orisonDir, 'run-budget-plans.json'), text, 'utf-8');
}

function writePlans(
  projectPath: string,
  plans: Record<string, { ceilingTokens: number }>,
  defaultPlanId?: string,
): void {
  writePlansRaw(
    projectPath,
    JSON.stringify({ schema: 1, ...(defaultPlanId !== undefined ? { defaultPlanId } : {}), plans }),
  );
}

function writeHardLimits(projectPath: string, models: Record<string, unknown>): void {
  const orisonDir = path.join(projectPath, '.closure');
  mkdirSync(orisonDir, { recursive: true });
  writeFileSync(
    path.join(orisonDir, 'model-hard-limits.json'),
    JSON.stringify({ schemaVersion: 1, models }),
    'utf-8',
  );
}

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

function readSessionConversationId(dbPath: string, sessionId: string): string {
  const rows = readRows<{ conversation_id: string }>(
    dbPath,
    `SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = 'session' AND business_id = ?`,
    sessionId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.conversation_id;
}

function readLastAttemptOutcome(dbPath: string, conversationId: string): Record<string, unknown> {
  const rows = readRows<{ outcome_json: string | null }>(
    dbPath,
    `SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1`,
    conversationId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.outcome_json === null
    ? {}
    : (JSON.parse(rows[0]!.outcome_json) as Record<string, unknown>);
}

class SmokeDispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: Array<() => Promise<TextGenerationResponse>> = [];

  reply(text: string): void {
    this.responders.push(async () => ({
      model: 'd5f-smoke-model',
      text,
      finishReason: 'stop' as const,
      usage: { ...USAGE },
    }));
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `d5f smoke fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder();
  };
}

async function openHost(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
  options: { hardLimitsConfig?: boolean } = {},
): Promise<ClosureDialogueHost> {
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  if (options.hardLimitsConfig) {
    // 与 dialogueHostRegistry.ensureHost 生产装配点同一调用（§5f.1 消费链证明）。
    applyModelHardLimitsConfig(projectPath, gateway, () => undefined);
  }
  return openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([
      { keyId: 'd5f-smoke-key', modelId: 'd5f-smoke-model' },
      { keyId: 's2-key-wild', modelId: 's2-model-any' },
      { keyId: 's2-key-models', modelId: 's2-model-exact' },
    ]),
    projectPath,
    gateway,
    runBudgetPlans: createFileRunBudgetPlanStore(projectPath, () => undefined),
  });
}

function oneShot(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: SOURCE,
    invocationKey: 'd5f-smoke-default-key',
    attempt: 1,
    systemPrompt: 'D5f 主线 smoke 系统前缀',
    userContent,
    modelRef: { keyId: 'd5f-smoke-key', modelId: 'd5f-smoke-model' },
    ...overrides,
  };
}

const noTool: PiNativeToolExecute = async () => {
  throw new Error(
    'd5f smoke fixture: tool execution structurally unreachable (tools is always [])',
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
    modelRef: { keyId: 'd5f-smoke-key', modelId: 'd5f-smoke-model' },
    permissionMode: 'default',
    abort: new AbortController().signal,
    onEvent: () => undefined,
    ...overrides,
  };
}

async function rejectionText(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('d5f smoke fixture: expected a typed rejection but the call resolved');
}

// ══ S1 + S3：default plan 读取（store 直测 + 生产装配面）══

describe('D5f §5f.1 default plan 与硬限额配置消费', () => {
  it('S1 resolveDefaultPlanId：合法/corrupt/schema/非 string/漂移 fresh 读', () => {
    const projectPath = path.join(root, 's1-plan-store');
    const warnings: string[] = [];
    const store = createFileRunBudgetPlanStore(projectPath, (m: string) => warnings.push(m));

    expect(store.resolveDefaultPlanId()).toBeUndefined(); // 缺文件 = 未配置
    expect(warnings).toHaveLength(0);

    writePlans(projectPath, { 'plan-x': { ceilingTokens: 300_000 } }, 'plan-x');
    expect(store.resolveDefaultPlanId()).toEqual({ planId: 'plan-x' });
    expect(store.resolve('plan-x')?.ceilingTokens).toBe(300_000);

    // 漂移：去掉 defaultPlanId 重写 → 同 store 实例 fresh 读盘 → undefined。
    writePlans(projectPath, { 'plan-x': { ceilingTokens: 300_000 } });
    expect(store.resolveDefaultPlanId()).toBeUndefined();

    writePlansRaw(projectPath, '{corrupt');
    expect(store.resolveDefaultPlanId()).toBeUndefined();
    expect(warnings).toHaveLength(1); // 不可解析 warn 恰一次

    writePlansRaw(projectPath, JSON.stringify({ schema: 2, defaultPlanId: 'plan-x' }));
    expect(store.resolveDefaultPlanId()).toBeUndefined();

    writePlansRaw(projectPath, JSON.stringify({ schema: 1, defaultPlanId: 7 }));
    expect(store.resolveDefaultPlanId()).toBeUndefined();
  });

  it('S3 resolveOrdinaryRunPlan：registry 生产装配面的 default plan 解析', () => {
    const projectPath = path.join(root, 's3-registry-plan');
    expect(resolveOrdinaryRunPlan(projectPath)).toBeUndefined();
    writePlans(projectPath, { 'plan-default': { ceilingTokens: 640_000 } }, 'plan-default');
    expect(resolveOrdinaryRunPlan(projectPath)).toEqual({ planId: 'plan-default' });
    writePlans(projectPath, { 'plan-default': { ceilingTokens: 640_000 } });
    expect(resolveOrdinaryRunPlan(projectPath)).toBeUndefined();
  });

  it('S2 applyModelHardLimitsConfig：登记面 + 真 host 预留链路（文件值即 reserved）', async () => {
    const projectPath = path.join(root, 's2-hard-limits');
    const gatewayProbe = createGatewayModels({ gatewayDispatch: new SmokeDispatch().dispatch });

    // 缺文件 = 未配置（不注册、不报错）。
    expect(
      applyModelHardLimitsConfig(path.join(root, 's2-absent'), gatewayProbe, () => undefined),
    ).toEqual({
      present: false,
      registeredKeys: [],
      invalid: [],
    });

    writeHardLimits(projectPath, {
      's2-key-wild': {
        contextWindow: 111_000,
        maxOutputTokens: 22_222,
        provenance: 'd5f-smoke-hard-limits',
        version: 1,
      },
      's2-key-models': {
        models: {
          's2-model-exact': {
            contextWindow: 100_000,
            maxOutputTokens: 44_444,
            provenance: 'd5f-smoke-hard-limits',
            version: 1,
          },
        },
      },
      's2-key-bad': { contextWindow: -5 },
    });
    writePlans(projectPath, { 'plan-cfg': { ceilingTokens: 900_000 } });

    const dispatch = new SmokeDispatch();
    dispatch.reply('S2 通配模型答案');
    dispatch.reply('S2 精确模型答案');
    const host = await openHost(projectPath, dispatch.dispatch, { hardLimitsConfig: true });

    const dbPath = dbPathOf(projectPath);
    try {
      // 通配（key 级条目 → '*' 注册）：reserved = 111_000 + 22_222（文件值）。
      const wild = await host.ports.runNativeOneShot(
        oneShot(projectPath, 'S2 通配硬限额载荷', {
          invocationKey: 's2-wild:rev1',
          runPlan: { planId: 'plan-cfg' },
          modelRef: { keyId: 's2-key-wild', modelId: 's2-model-any' },
        }),
      );
      expect(wild.replayed).toBe(false);
      const wildHold = readLastAttemptOutcome(
        dbPath,
        readRows<{ conversation_id: string }>(
          dbPath,
          `SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = 'oneshot' AND business_id = ?`,
          `oneshot:${SOURCE}:s2-wild:rev1`,
        )[0]!.conversation_id,
      ).runBudget as Record<string, unknown>;
      expect(wildHold).toMatchObject({
        ceilingTokens: 900_000,
        reservedTokens: 133_222,
        bound: { source: 'validated-hard-model-limits' },
      });

      // per-model 细分条目：reserved = 100_000 + 44_444（文件值）。
      const exact = await host.ports.runNativeOneShot(
        oneShot(projectPath, 'S2 精确硬限额载荷', {
          invocationKey: 's2-exact:rev1',
          runPlan: { planId: 'plan-cfg' },
          modelRef: { keyId: 's2-key-models', modelId: 's2-model-exact' },
        }),
      );
      expect(exact.replayed).toBe(false);
      const exactHold = readLastAttemptOutcome(
        dbPath,
        readRows<{ conversation_id: string }>(
          dbPath,
          `SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = 'oneshot' AND business_id = ?`,
          `oneshot:${SOURCE}:s2-exact:rev1`,
        )[0]!.conversation_id,
      ).runBudget as Record<string, unknown>;
      expect(exactHold).toMatchObject({ reservedTokens: 144_444 });
    } finally {
      await host.close();
    }

    // 登记面断言（独立 gateway 重放配置）：坏条目跳过 + 两个 key 注册。
    const gatewayCheck = createGatewayModels({ gatewayDispatch: dispatch.dispatch });
    const result = applyModelHardLimitsConfig(projectPath, gatewayCheck, () => undefined);
    expect(result.present).toBe(true);
    expect([...result.registeredKeys].sort()).toEqual(['s2-key-models', 's2-key-wild']);
    expect(result.invalid).toEqual([
      { keyId: 's2-key-bad', reason: 'entry missing/invalid hard limits fields' },
    ]);
  });
});

// ══ S4 + S5：真 host 饱和窗 + 反向迁移/真实旧 reader ══

describe('D5f §5f.2 饱和窗与 native replay', () => {
  it('S4 65 行单域饱和 → 未声明 typed 拒 scan-exhausted；声明续铸新域；replay 零派发', async () => {
    const projectPath = path.join(root, 's4-saturation');
    writePlans(projectPath, { 'plan-parent': { ceilingTokens: 500_000 } });
    // 声明 plan 的 budget 分支要求 VALIDATED 硬限额（§5e.3 gate：catalog 估计
    // 不是权威）——经新配置消费点登记（d5f-smoke-key 通配）。
    writeHardLimits(projectPath, {
      'd5f-smoke-key': {
        contextWindow: 200_000,
        maxOutputTokens: 65_536,
        provenance: 'd5f-smoke-hard-limits',
        version: 1,
      },
    });
    const dispatch = new SmokeDispatch();
    for (let i = 1; i <= 67; i++) dispatch.reply(`S4 turn ${i} 答案`);
    const host = await openHost(projectPath, dispatch.dispatch, { hardLimitsConfig: true });

    const sessionId = 'd5f-smoke-session';
    const firstInput = turnInput(projectPath, sessionId, 'turn:d5f:u1', 'S4 父域确立提问', {
      runPlan: { planId: 'plan-parent' },
    });
    const first = await host.ports.runNativeTurn(firstInput, noTool);
    expect(first.status).toBe('completed');

    const dbPath = dbPathOf(projectPath);
    const convId = readSessionConversationId(dbPath, sessionId);
    const parentRef = `run-budget:${convId}:turn:d5f:u1`;

    // turns 2..65：未声明继承（各冻结同域 binding 行；rows=65 / distinct=1）。
    for (let i = 2; i <= 65; i++) {
      const r = await host.ports.runNativeTurn(
        turnInput(projectPath, sessionId, `turn:d5f:u${i}`, `S4 继承提问 ${i}`),
        noTool,
      );
      expect(r.status).toBe('completed');
    }
    const budgetBindingSql = `SELECT COUNT(*) AS n FROM closure_pi_bindings
        WHERE conversation_id = ? AND binding_json IS NOT NULL AND json_valid(binding_json)
          AND json_extract(binding_json, '$.runBudget') IS NOT NULL`;
    expect(readCount(dbPath, budgetBindingSql, convId)).toBe(65);
    expect(
      readCount(
        dbPath,
        `SELECT COUNT(DISTINCT json_extract(binding_json, '$.runBudget.budgetRef')) AS n
           FROM closure_pi_bindings WHERE conversation_id = ? AND json_extract(binding_json, '$.runBudget') IS NOT NULL`,
        convId,
      ),
    ).toBe(1);
    expect(readCount(dbPath, `SELECT COUNT(*) AS n FROM closure_pi_attempts`)).toBe(65);

    // 进程内后续 turn 走 in-flight 镜像延续（合法恢复窗语义）；饱和窗的
    // none/single 不可证面在**跨进程**（fresh host 镜像为空）——关 host 模拟。
    await host.close();
    const host2 = await openHost(projectPath, dispatch.dispatch, { hardLimitsConfig: true });

    // turn 66 未声明（fresh host）：1f06a0fa 起普通观测预算不再扫描旧绑定表恢复预算，
    // 未声明轮次不阻断；声明 turn 67 仍铸新域成功，同载荷重投 turn 1 仍零新派发 replay。
    const turn66 = await host2.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'turn:d5f:u66', 'S4 饱和后未声明提问'),
      noTool,
    );
    expect(turn66.status).toBe('completed');
    expect(dispatch.calls.length).toBe(66);

    // turn 67 声明（fresh host）→ 铸新域成功（饱和窗不阻断显式 originating run）。
    const r67 = await host2.ports.runNativeTurn(
      turnInput(projectPath, sessionId, 'turn:d5f:u67', 'S4 饱和后声明提问', {
        runPlan: { planId: 'plan-parent' },
      }),
      noTool,
    );
    expect(r67.status).toBe('completed');
    expect(dispatch.calls.length).toBe(67);
    expect(readCount(dbPath, budgetBindingSql, convId)).toBe(66);

    // 同载荷重投 turn 1 → replay 原结果，零新派发。
    const replay = await host2.ports.runNativeTurn(firstInput, noTool);
    expect(replay.status).toBe('completed');
    expect(dispatch.calls.length).toBe(67); // responders 已耗尽——任何派发即响亮失败
    await host2.close();
  }, 240_000);
});

// ══ S6：privateProfile §5f.4 效应前校验 ══

describe('D5f §5f.4 privateProfile 效应前校验', () => {
  it('S6 junction 祖先拒 / logdir 越根拒 / 真根与 within 放行', () => {
    // 真根：预 realpath（tmpdir 可能含 8.3 短名段——词法=realpath 才是校验语义本身）。
    const realRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'mr3-d5-smoke-root-')));
    expect(() => validatePrivateProfileRoot(realRoot)).not.toThrow();
    expect(validatePrivateProfileLogDir(realRoot, undefined)).toBe('unset');
    expect(validatePrivateProfileLogDir(realRoot, path.join(realRoot, 'logs'))).toBe('within');

    // junction 祖先：最近既有祖先 realpath ≠ 词法 → typed 拒（零效应）。
    const junctionPoint = path.join(path.dirname(realRoot), 'mr3-d5-smoke-junction');
    symlinkSync(realRoot, junctionPoint, 'junction');
    try {
      const refusal = validatePrivateProfileRoot.bind(
        undefined,
        path.join(junctionPoint, 'nested'),
      );
      expect(refusal).toThrow(/closure-private-profile: root .* fails realpath containment/);
    } finally {
      rmSync(junctionPoint, { force: true, recursive: true });
    }

    // CLOSURE_LOG_DIR 指向根外（其 logger 优先级高于重定向 homedir）→ typed 拒。
    expect(() =>
      validatePrivateProfileLogDir(realRoot, path.join(path.dirname(realRoot), 'outside-logs')),
    ).toThrow(
      /closure-private-profile: (?:CLOSURE|ORISON)_LOG_DIR .* resolves outside the private root/,
    );
  });
});
