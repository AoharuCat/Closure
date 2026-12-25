// ── MR-5 M5_CODEMODE 测试夹具（codeMode 专属；模式同源 piDurableFixture/
// bindingFixture，文件独立不跨 owner 耦合）──
//
// 纪律（testing-discipline）：
// - 隔离 temp DB：mkdtempSync(os.tmpdir()) 文件级根 + afterAll rmBestEffort。
// - 真实 PiGatewayServices + BetterSqliteAdapter（不用 mock gateway——负控必须
//   证真实 authority/occurrence 裁决，不证 double 的复述）。
// - 真 Worker/WASM（resolveCodeModeWorkerUrl/loadCodeModeWasm 解析 pinned
//   pi-codemode@1.3.0 / quickjs-wasi@3.6.3；private program ABI136 运行）。
// - 每测试唯一 callId（run 键 = conversationId|callId；beginRun 同键重入 typed 冲突）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  BetterSqliteAdapter,
  PiGatewayServices,
  applyClosurePiHostSchema,
} from '../../main/runtime/piDurable';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  applyClosureCodeModeSchema,
  openClosureCodeModeLayer,
  registerCodeModeManifests,
} from '@closure/pi-runtime-host/runtime/codeMode';
import type { ClosureCodeModeLayer, CodeModeLocalTool } from '@closure/pi-runtime-host/runtime/codeMode';
import type { BetterSqliteTransactionContext } from '../../main/runtime/piDurable';

export const CODEMODE_TEST_ACTOR = 'mr5-codemode-actor';
export const CODEMODE_TEST_PROJECT = 'C:/mr5-codemode-test-project';

export function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function rmBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 并行负载 EPERM：尽力清理，不阻断测试收尾。
  }
}

export function dbPathIn(dir: string, name = 'codemode.sqlite'): string {
  return path.join(dir, name);
}

let callSeq = 0;
/** 每测试唯一 callId（run 键冲突防护；同 conversation 串行场景自增即可）。 */
export function nextCallId(prefix = 'call'): string {
  callSeq += 1;
  return `${prefix}-${callSeq}`;
}

export interface CodeModeTestDb {
  readonly adapter: BetterSqliteAdapter;
  readonly services: PiGatewayServices;
  readonly layer: ClosureCodeModeLayer;
  /** leaf authority 域键（必须与 runCodeModeScript 的 conversationId 同值）。 */
  readonly sessionId: string;
  close(): Promise<void>;
}

export interface OpenCodeModeDbOptions {
  readonly dbPath: string;
  readonly sessionId?: string;
  readonly actor?: string;
  readonly projectPath?: string;
  /** 额外 session 域 permissions（`tool:<id>` 形态由 seedTool 便捷生成）。 */
  readonly permissions?: readonly string[];
  readonly now?: () => number;
}

/**
 * 双 schema 独立版本线（pi host schema 5 + closure_codemode v1）同一 adapter；
 * 真实 PiGatewayServices（session 域 authority 按 permissions 播种）。
 */
export function openCodeModeTestDb(options: OpenCodeModeDbOptions): CodeModeTestDb {
  const adapter = BetterSqliteAdapter.open(options.dbPath);
  const now = options.now ?? Date.now;
  adapter.transactionSync((tx: BetterSqliteTransactionContext) => applyClosurePiHostSchema(tx, 0));
  adapter.transactionSync((tx: BetterSqliteTransactionContext) =>
    applyClosureCodeModeSchema(tx, now()),
  );
  const actor = options.actor ?? CODEMODE_TEST_ACTOR;
  const services = new PiGatewayServices(adapter, { actor });
  const sessionId = options.sessionId ?? 'conv-codemode';
  services.authority.setAuthority({
    scope: 'session',
    scopeId: sessionId,
    actor,
    projectPath: options.projectPath ?? CODEMODE_TEST_PROJECT,
    permissions: [...(options.permissions ?? [])],
  });
  const layer = openClosureCodeModeLayer({
    adapter,
    projectPath: options.projectPath ?? CODEMODE_TEST_PROJECT,
    now,
  });
  return {
    adapter,
    services,
    layer,
    sessionId,
    async close() {
      await adapter.close();
    },
  };
}

/** 为一组工具登记 manifest + 补 `tool:<id>` 权限（真实 authority 面）。
 * store/load 恒定纳入（runner 的 store leaf 走同 gateway，权限不可缺省）。 */
export function seedTools(
  db: CodeModeTestDb,
  tools: ReadonlyArray<{ toolId: string; revision: string; requiresConfirmation?: boolean }>,
  sessionId = db.sessionId,
): void {
  const all = [
    ...tools,
    { toolId: 'codemode.store', revision: 'cm-1', requiresConfirmation: false },
    { toolId: 'codemode.load', revision: 'cm-1', requiresConfirmation: false },
  ];
  for (const tool of all) {
    db.services.authority.registerToolManifest({
      toolId: tool.toolId,
      revision: tool.revision,
      ...(tool.requiresConfirmation === undefined
        ? {}
        : { requiresConfirmation: tool.requiresConfirmation }),
    });
  }
  // 重新 setAuthority 追加 permissions（真实 authority 全量覆写语义）。
  db.services.authority.setAuthority({
    scope: 'session',
    scopeId: sessionId,
    actor: CODEMODE_TEST_ACTOR,
    projectPath: CODEMODE_TEST_PROJECT,
    permissions: all.map((tool) => `tool:${tool.toolId}`),
  });
}

/** 本地/global/store 工具全家 manifest 登记（store/load 免确认；outer 默认确认）。 */
export function seedCodeModeManifests(
  db: CodeModeTestDb,
  localTools?: readonly CodeModeLocalTool[],
): void {
  registerCodeModeManifests(db.services.authority, { localTools });
}

let decisionSeq = 0;
/**
 * 宿主签发工具调用批准（真实 recordDecision：锚定 canonical payload hash +
 * 签发时 manifest revision）。生产合同 = 本地/global 工具默认需确认
 * （registerCodeModeManifests），正控必须走真实批准，不走 requiresConfirmation
 * 旁路。`expiresAtMs` 供过期/漂移负控使用。
 */
export function approveToolCall(
  db: CodeModeTestDb,
  toolId: string,
  args: unknown,
  options: { sessionId?: string; actor?: string; expiresAtMs?: number } = {},
): void {
  decisionSeq += 1;
  db.services.authority.recordDecision({
    decisionId: `codemode-decision-${decisionSeq}`,
    scope: 'session',
    scopeId: options.sessionId ?? db.sessionId,
    toolId,
    payloadHash: canonicalJsonHash(args as never),
    actor: options.actor ?? CODEMODE_TEST_ACTOR,
    decision: 'approved',
    ...(options.expiresAtMs === undefined ? {} : { expiresAtMs: options.expiresAtMs }),
  });
}

// ── 确定性本地工具（零网络零凭据零真实副作用；执行计数可断言）──

export interface CountingTool extends CodeModeLocalTool {
  /** 实际执行次数（reused/拒绝不计——独立佐证零重复 I/O）。 */
  executions(): number;
}

export function echoTool(overrides: Partial<CodeModeLocalTool> = {}): CountingTool {
  let executions = 0;
  return {
    name: 'echo',
    toolId: 'codemode.local.echo',
    manifestRevision: 'local-1',
    description: 'deterministic echo fixture tool',
    ...overrides,
    async execute(args) {
      executions += 1;
      return { echoed: args, n: executions };
    },
    executions: () => executions,
  };
}

export function slowEchoTool(ms: number, overrides: Partial<CodeModeLocalTool> = {}): CountingTool {
  let executions = 0;
  return {
    name: 'slow_echo',
    toolId: 'codemode.local.slow_echo',
    manifestRevision: 'local-1',
    description: 'echo fixture that awaits ms (abort/wall probes)',
    ...overrides,
    async execute(args, context) {
      executions += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        context.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error(`slow_echo aborted after ${ms}ms`));
          },
          { once: true },
        );
      });
      return { echoed: args, n: executions };
    },
    executions: () => executions,
  };
}

export function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
