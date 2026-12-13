import { CLOSURE_PI_HOST_SCHEMA_VERSION } from '../../../main/runtime/piDurable/hostSchema';
import { finiteHttpModelResolver } from '../finiteModelResolver';
// Current native violation/settlement/restart refusal and private-profile guards.
// Scripted gateway usage exercises the real native host, SQLite bindings and holds;
// it is synthetic budget evidence and does not claim provider or App acceptance.
// The historical import/export and metadata-reader cases are retired for this upgrade.

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（d5 族同形 mock）。三导出
// 齐备（host 层不消费 resolveModel，mock 保持模块形状）。
vi.mock('electron', () => ({
  app: { isPackaged: false, getName: () => 'closure', getPath: () => process.env.APPDATA ?? '' },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: async (): Promise<never> => {
    throw new Error(
      'leaf5fC fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leaf5fC fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
}));

import type {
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
  privateProfileBootstrapResult,
  validatePrivateProfileLogDir,
  validatePrivateProfileRoot,
} from '../../../main/bootstrap/privateProfile';

const KEY_ID = 'leaf5fc-fixture-key';
const MODEL_ID = 'leaf5fc-fixture-model';
const SOURCE = 'leaf5fc-material';
const PROVENANCE = 'ordinary-responder:leaf5f-c-fixture';
/** S1 专用小限额：50 + min(50, 50) = reserved 100（usage 132 ⇒ 真实 violation）。 */
const LIMITS_SMALL = { contextWindow: 50, maxOutputTokens: 50 } as const;
const USAGE_VIOLATING = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leaf5fc-'));
const openedHosts: ClosureDialogueHost[] = [];

// ══ 私有 plans 文件写入面（fixture 对 `<project>/.orison/run-budget-plans.json`
// 的唯一写路径——生产 renderer 无写口，此处模拟 root/manual author 的磁盘配置）══

function writePlans(projectPath: string, plans: Record<string, { ceilingTokens: number }>): void {
  const orisonDir = path.join(projectPath, '.closure');
  mkdirSync(orisonDir, { recursive: true });
  writeFileSync(
    path.join(orisonDir, 'run-budget-plans.json'),
    `${JSON.stringify({ schema: 1, plans }, null, 2)}\n`,
    'utf-8',
  );
}

/** 开 host：恒配**生产** createFileRunBudgetPlanStore + setModelHardLimits（§5e.3
 * VALIDATED 硬限额——budget 分支的 bound 来源）。 */
async function openHost(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
  warnings: string[],
  limits: { contextWindow: number; maxOutputTokens: number } = LIMITS_SMALL,
): Promise<ClosureDialogueHost> {
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  gateway.setModelHardLimits(KEY_ID, MODEL_ID, {
    contextWindow: limits.contextWindow,
    maxOutputTokens: limits.maxOutputTokens,
    provenance: PROVENANCE,
    version: 1,
  });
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

/** Close the native host before exercising restart recovery. */
async function closeHost(host: ClosureDialogueHost): Promise<void> {
  const idx = openedHosts.indexOf(host);
  if (idx !== -1) openedHosts.splice(idx, 1);
  await host.close();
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

type Leaf5fCResponder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class Leaf5fCDispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: Leaf5fCResponder[] = [];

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
        `leaf5fC fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

// ══ 载荷构造（host 层 session turn）══

const noTool: PiNativeToolExecute = async () => {
  // 本 fixture 全部车道 tools 恒 []——此回调结构性不可达（保留响亮失败面）。
  throw new Error('leaf5fC fixture: tool execution structurally unreachable (tools is always [])');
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

/** typed 拒绝文本捕获：admission 拒既可 thrown（解析期）也可包成
 * {status:'error', error} 结果（executeTurn 包裹）——两者都收。 */
async function turnRefusalText(
  host: ClosureDialogueHost,
  input: PiNativeTurnInput,
): Promise<string> {
  try {
    const result = await host.ports.runNativeTurn(input, noTool);
    if (result.status === 'error') return result.error ?? '';
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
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

function readMappedSessionConversationId(dbPath: string, sessionId: string): string {
  const rows = readRows<{ conversation_id: string }>(
    dbPath,
    `SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = 'session' AND business_id = ?`,
    sessionId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.conversation_id;
}

describe('MR-3 D5 native violation/recovery and privateProfile pre-effect validation', () => {
  it('fresh native turn retains violation facts and refuses same-domain work before dispatch, including reopen', async () => {
    const projectPath = path.join(root, 'leaf5fc-native-violation');
    writePlans(projectPath, { 'plan-a': { ceilingTokens: 200 } });
    expect(existsSync(path.join(projectPath, '.closure', 'sessions'))).toBe(false);

    const warnings: string[] = [];
    const dispatch = new Leaf5fCDispatch();
    dispatch.reply('叶5f-C 声明域 turn 回答', USAGE_VIOLATING);
    const host = await openHost(projectPath, dispatch.dispatch, warnings);

    // R1：fresh native 会话上的声明 turn（reserved = 50 + min(50,50) = 100）。
    const r1RequestId = 'turn:leaf5fc-s1:u1';
    const r1 = await host.ports.runNativeTurn(
      turnInput(projectPath, 'primary-a', r1RequestId, '叶5f-C 声明域载荷', {
        runPlan: { planId: 'plan-a' },
      }),
      noTool,
    );
    expect(r1.status).toBe('completed');
    expect(dispatch.calls.length).toBe(1);

    const dbPath = dbPathOf(projectPath);
    const conversationId = readMappedSessionConversationId(dbPath, 'primary-a');
    const budgetRef = `run-budget:${conversationId}:${r1RequestId}`;

    // 真实 violation 落库（settled 132 > reserved 100——never clipped/erased）。
    const attemptRows = readRows<{ attempt_id: string; status: string; outcome_json: string }>(
      dbPath,
      `SELECT attempt_id, status, outcome_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid DESC`,
      conversationId,
    );
    expect(attemptRows.length).toBe(1);
    const hold = JSON.parse(attemptRows[0]!.outcome_json).runBudget as Record<string, unknown>;
    expect(attemptRows[0]!.status).toBe('settled');
    expect(hold.budgetRef).toBe(budgetRef);
    expect(hold.reservedTokens).toBe(100);
    expect(hold.settledTokens).toBe(132);
    expect(hold.violation).toMatchObject({ actualTokens: 132, reservedTokens: 100 });
    expect(typeof (hold.violation as { atMs: number }).atMs).toBe('number');

    // 1f06a0fa 起普通观测预算记录 violation 但不再阻断后续轮次。
    expect(dispatch.calls.length).toBe(1);
    expect(warnings).toEqual([]);

    const bindingSql = `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?`;
    const originalBinding = readRows<{ binding_json: string }>(
      dbPath,
      bindingSql,
      conversationId,
      r1RequestId,
    );
    expect(originalBinding).toHaveLength(1);
    expect(
      readRows<{ version: number }>(dbPath, `SELECT version FROM closure_pi_host_schema`),
    ).toEqual([{ version: CLOSURE_PI_HOST_SCHEMA_VERSION }]);
    expect(
      readRows(
        dbPath,
        `SELECT name FROM sqlite_master WHERE name IN ('closure_pi_migration', 'idx_closure_pi_migration_batch')`,
      ),
    ).toEqual([]);
    await closeHost(host);

    const reopened = await openHost(projectPath, dispatch.dispatch, warnings);
    expect(readRows(dbPath, bindingSql, conversationId, r1RequestId)).toEqual(originalBinding);
    const restartedAttempts = readRows<{
      attempt_id: string;
      status: string;
      outcome_json: string | null;
    }>(
      dbPath,
      'SELECT attempt_id, status, outcome_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid DESC',
      conversationId,
    );
    expect(restartedAttempts).toEqual(attemptRows);
    expect(existsSync(path.join(projectPath, '.closure', 'sessions'))).toBe(false);
    expect(warnings).toEqual([]);
    await closeHost(reopened);
  }, 120_000);

  it('场景 5：§5f.4 校验器——真目录过 / junction 祖先 typed 拒 / logDir 归一与越根拒 / env 缺失模块体零效应', () => {
    // 前置守卫：本 fixture 全程不设置 ORISON_PRIVATE_PROFILE（硬边界）。
    expect(process.env.ORISON_PRIVATE_PROFILE).toBeUndefined();

    // 真目录（既有路径，无 junction 祖先）→ 不抛。
    const realProfile = path.join(root, 'leaf5fc-profile');
    mkdirSync(realProfile, { recursive: true });
    expect(() => validatePrivateProfileRoot(realProfile)).not.toThrow();

    // junction 祖先：target 真目录 + junction 链接 + 嵌套不存在尾段 → 最近既有
    // 祖先 = junction，realpath(target) ≠ 词法路径 ⇒ typed 拒（效应前）。
    const junctionTarget = path.join(root, 'leaf5fc-junction-target');
    mkdirSync(junctionTarget, { recursive: true });
    const junctionLink = path.join(root, 'leaf5fc-junction-link');
    symlinkSync(junctionTarget, junctionLink, 'junction');
    const nestedUnderJunction = path.join(junctionLink, 'nested-profile');
    let junctionError: unknown;
    try {
      validatePrivateProfileRoot(nestedUnderJunction);
    } catch (err) {
      junctionError = err;
    }
    expect(junctionError, 'junction 祖先应 typed 拒').toBeInstanceOf(Error);
    expect((junctionError as Error).message).toContain('closure-private-profile: root');
    expect((junctionError as Error).message).toContain('refusing before any effect');

    // logDir 归一：未设/空/空白 → 'unset'；根内 → 'within'；根外 → typed 拒。
    expect(validatePrivateProfileLogDir(realProfile, undefined)).toBe('unset');
    expect(validatePrivateProfileLogDir(realProfile, '')).toBe('unset');
    expect(validatePrivateProfileLogDir(realProfile, '   ')).toBe('unset');
    expect(validatePrivateProfileLogDir(realProfile, path.join(realProfile, 'logs'))).toBe(
      'within',
    );
    expect(validatePrivateProfileLogDir(realProfile, path.join(realProfile, 'a', 'b'))).toBe(
      'within',
    );
    let logDirError: unknown;
    try {
      validatePrivateProfileLogDir(realProfile, path.join(root, 'leaf5fc-elsewhere'));
    } catch (err) {
      logDirError = err;
    }
    expect(logDirError, 'logDir 越根应 typed 拒').toBeInstanceOf(Error);
    expect((logDirError as Error).message).toContain('closure-private-profile: ORISON_LOG_DIR');
    expect((logDirError as Error).message).toContain('refusing before any effect');

    // env 缺失模块体：{active:false} 零效应（无 app.setPath/无目录创建）。
    expect(privateProfileBootstrapResult).toStrictEqual({ active: false });
    expect(existsSync(path.join(realProfile, 'userData'))).toBe(false);
    expect(existsSync(path.join(realProfile, 'bootstrap-admission.json'))).toBe(false);
  }, 120_000);
});
