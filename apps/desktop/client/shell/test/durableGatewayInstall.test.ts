import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─────────────────────────────────────────────────────────────────────────────
// MR-1 S3/S4/S5/S6 装配测试（mirror toolGatewayInstall.test.ts 形态）：真 installer
//（installDurableGatewayShellCore）→ agent 侧 seam 状态（gateway services 的 durable 钩 /
// durableRunBridge / transcriptOutboxSource）→ main/index.ts 生产接线钉（CR-001 姿态：
// 删 whenReady 装配行 → 静态钉红）。
//
// - off（缺省）→ 零动作：services 保持 S1 装配原样、bridge/outbox source 均 null。
// - record → run-frozen 窗口内重装配：durable 钩 = facade 实现本体（身份断言非 mock），
//   bridge = durableRunBridgeImpl，outbox source = durableTranscriptOutboxSource。
// - 时序防御：gateway services 未装 → 响亮报返回 false，不崩不静默。
//
// 本测试不触发任何 store 打开（装配纯接线，效果路径懒开）——native 无关，plain-Node
// 可跑（静态 import better-sqlite3 图安全：仅实例化才触 ABI，见 durableStoreTestHarness 门）。
// ─────────────────────────────────────────────────────────────────────────────

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() +
    (process.platform === 'win32' ? '\\' : '/') +
    'test-tmp-durable-gateway-install',
);

const { handle, safeStorage } = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  dialog: {},
  app: { getPath: (_: string) => TEST_HOME, isPackaged: false },
}));

import {
  __clearDurableRunBridgeForTest,
  __clearGatewayServicesForTest,
  getDurableRunBridge,
  getGatewayServices,
  getTranscriptOutboxSource,
  setTranscriptOutboxSource,
} from '@closure/desktop-agent';
import { installToolGatewayShellCore } from '../main/ipc/toolGatewayInstall';
import {
  installDurableGatewayShellCore,
  runDurableStartupRecovery,
} from '../main/ipc/durableGatewayInstall';
import {
  __resetDurableGatewayFacadeForTest,
  durableRecordEffectIntent,
  durableRunBridgeImpl,
  durableSettleEffect,
  durableTranscriptOutboxSource,
} from '../main/runtime/durableGatewayFacade';
import { rmBestEffort } from './rmBestEffort';
import { sqliteUsable } from './durableStoreTestHarness';

function clearDurableEnv(): void {
  delete process.env.ORISON_DURABLE_RUNS;
}

beforeEach(() => {
  __clearGatewayServicesForTest();
  __clearDurableRunBridgeForTest();
  setTranscriptOutboxSource(null);
  __resetDurableGatewayFacadeForTest();
  clearDurableEnv();
});

afterEach(() => {
  __clearGatewayServicesForTest();
  __clearDurableRunBridgeForTest();
  setTranscriptOutboxSource(null);
  __resetDurableGatewayFacadeForTest();
  clearDurableEnv();
});

describe('installDurableGatewayShellCore（MR-1 durable 生产装配）', () => {
  it('显式 off → 零动作：S1 services 原样、bridge / outbox source 均 null（显式关闭档保持）', () => {
    process.env.ORISON_DURABLE_RUNS = 'off';
    installToolGatewayShellCore();
    const before = getGatewayServices();
    expect(before?.durableMode).toBe('off');
    expect(before?.recordEffectIntent).toBeUndefined();

    expect(installDurableGatewayShellCore()).toBe(false);
    const after = getGatewayServices();
    expect(after?.durableMode).toBe('off');
    expect(after?.recordEffectIntent).toBeUndefined();
    expect(getDurableRunBridge()).toBeNull();
    expect(getTranscriptOutboxSource()).toBeNull();
  });

  it('record → run-frozen 重装配：durable 钩 / bridge / outbox source 接的是 facade 实现本体', () => {
    // 生产时序：S1 installer 先行（同 whenReady 顺序）。
    process.env.ORISON_TOOL_GATEWAY = 'compat';
    installToolGatewayShellCore();
    const s1 = getGatewayServices();
    const shellToolIds = s1?.shellToolIds;

    process.env.ORISON_DURABLE_RUNS = 'record';
    expect(installDurableGatewayShellCore()).toBe(true);
    const services = getGatewayServices();
    expect(services).not.toBeNull();
    expect(services?.durableMode).toBe('record');
    // gatewayMode / shellToolIds 保持 S1 装配值（重装配不丢既有缝）。
    expect(services?.gatewayMode).toBe('compat');
    if (shellToolIds) expect(services?.shellToolIds).toBe(shellToolIds);
    // durable 钩 = shell facade 实现本体（身份断言——非行为 mock）。
    expect(services?.recordEffectIntent).toBe(durableRecordEffectIntent);
    expect(services?.settleEffect).toBe(durableSettleEffect);
    expect(getDurableRunBridge()).toBe(durableRunBridgeImpl);
    expect(getTranscriptOutboxSource()).toBe(durableTranscriptOutboxSource);
    expect(durableRunBridgeImpl.mode).toBe('record');
  });

  it('时序防御：gateway services 未装（S1 installer 未跑）→ 响亮报返回 false，不重置已冻结状态', () => {
    process.env.ORISON_DURABLE_RUNS = 'record';
    expect(installDurableGatewayShellCore()).toBe(false);
    expect(getGatewayServices()).toBeNull();
    expect(getDurableRunBridge()).toBeNull();
  });

  it('main/index.ts 生产接线钉：whenReady 装配 + 启动恢复 + will-quit 清理三线在场', () => {
    const source = readFileSync(path.resolve(process.cwd(), 'main/index.ts'), 'utf8');
    expect(source).toContain('installDurableGatewayShellCore(');
    expect(source).toContain('runDurableStartupRecovery()');
    expect(source).toContain('closeDurableGatewayOnQuit');
  });

  // 启动恢复真实路径（触 registry db 的 native 实例化——ABI 门同 durableStoreCore）：
  // 空注册表（mock home 下 temp projects.db）→ record 档恢复扫描 no-crash 收敛。
  // outbox drain / planRecovery 的实质语义由 durableGatewayFacade.test.ts（真 store）与
  // mr1-store 套件分别钉住；此处只钉生产入口的可执行性。
  it.skipIf(!sqliteUsable)('runDurableStartupRecovery：空注册表下 record 档收敛不崩', async () => {
    process.env.ORISON_DURABLE_RUNS = 'record';
    installToolGatewayShellCore();
    expect(installDurableGatewayShellCore()).toBe(true);
    await expect(runDurableStartupRecovery()).resolves.toBeUndefined();
  });
});

afterAll(() => {
  rmBestEffort(TEST_HOME);
});
