import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─────────────────────────────────────────────────────────────────────────────
// MR-1 S1 装配测试（mirror usageLedgerWiring「生产装配真跑」形态）：真 installer
// （installToolGatewayShellCore）→ agent 侧 seam 状态（getGatewayServices）→ 检疫门
// 判据（manifestQuarantineError）。**行级端到端**（CR-001 姿态：删装配体
// installGatewayServices 调用 → services null → 全部断言红）。
//
// - 缺省环境 → legacy/off 固化（旧行为字节级保持：检疫门 null = 零新检查）。
// - compat → 未知 id 检疫；已知 builtin（shellToolIds 成员 / agent registry 本地件）放行；
//   外部 mcp: manifest 登记后放行（MR-2 消费面合同）。
// - 非法环境值 → fail-closed：装配方抛错中止启动（B6/A4 修复轮——显式非法值不得
//   回落 legacy/off，回落 = 操作者点名的管控档被静默解除）。
//
// toolExecution 真导入（不 mock）：shellToolIds 注入的是真 shell handler 注册表全集
//（含 parseDocumentHandlers 的 electron 依赖 → mock electron；home 单源重定向防真
// ~/.orison 触碰）。installer 不开 db / 不执行工具，ABI 无关——无需 Electron ABI gate。
// ─────────────────────────────────────────────────────────────────────────────

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-tool-gateway-install',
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
  __clearExternalManifestsForTest,
  __clearGatewayServicesForTest,
  getGatewayServices,
  manifestQuarantineError,
  registerBuiltinTools,
  registerExternalToolManifest,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import { installToolGatewayShellCore } from '../main/ipc/toolGatewayInstall';
import { rmBestEffort } from './rmBestEffort';

const UNKNOWN_TOOL_ID = 'definitely_not_a_registered_tool_xyz';

function clearGatewayEnv(): void {
  delete process.env.ORISON_TOOL_GATEWAY;
  delete process.env.ORISON_DURABLE_RUNS;
}

beforeEach(() => {
  __clearGatewayServicesForTest();
  __clearExternalManifestsForTest();
  clearGatewayEnv();
});

afterEach(() => {
  __clearGatewayServicesForTest();
  __clearExternalManifestsForTest();
  clearGatewayEnv();
});

afterAll(() => {
  rmBestEffort(TEST_HOME);
});

describe('installToolGatewayShellCore（MR-1 S1 生产装配）', () => {
  it('缺省环境 → legacy/record run-frozen 固化 + 真实 shellToolIds 注入', () => {
    installToolGatewayShellCore();
    const services = getGatewayServices();
    expect(services).not.toBeNull();
    expect(services?.gatewayMode).toBe('legacy');
    expect(services?.durableMode).toBe('record');
    expect(services?.applicationEvidenceAdapters).toEqual([SHELL_EFFECT_EVIDENCE_ADAPTER]);
    // shellToolIds = 真 shell handler 注册表全集（真导入链的成员断言，非 mock 清单）。
    expect(services?.shellToolIds).toContain('read_file');
    expect(services?.shellToolIds).toContain('write_file');
    expect(services?.shellToolIds).toContain('chapter_write');
    // legacy 档检疫门零启用——未知 id 也放行（旧行为字节级保持，靠下层 handler
    // 查表响亮报错兜底）。
    expect(manifestQuarantineError(UNKNOWN_TOOL_ID)).toBeNull();
  });

  it('compat 档 → 未知工具检疫；已知 builtin（shell handler / agent registry 本地件）放行', () => {
    process.env.ORISON_TOOL_GATEWAY = 'compat';
    // 生产时序对齐：agentIpc 在 registerAllIpc 期调 registerBuiltinTools 填 agent 侧
    // registry——isKnownBuiltinTool 判定是调用时点现查（非快照），此处先填再断言。
    registerBuiltinTools();
    installToolGatewayShellCore();
    expect(getGatewayServices()?.gatewayMode).toBe('compat');
    expect(getGatewayServices()?.applicationEvidenceAdapters).toEqual([
      SHELL_EFFECT_EVIDENCE_ADAPTER,
    ]);
    // 未知 id：不在 agent registry 也不在 shellToolIds → 检疫（AC-02：未知工具不得
    // 借面内命中获得执行）。
    const quarantined = manifestQuarantineError(UNKNOWN_TOOL_ID);
    expect(quarantined).not.toBeNull();
    expect(quarantined).toMatch(/no registered capability manifest/);
    // 已知 builtin：shell handler 代理件 + agent registry 本地件都放行。
    expect(manifestQuarantineError('read_file')).toBeNull();
    expect(manifestQuarantineError('skill')).toBeNull();
    expect(manifestQuarantineError('spawn_agent')).toBeNull();
  });

  it('外部 mcp: 工具：未登记检疫，登记 manifest 后放行（MR-2 消费面合同）', () => {
    process.env.ORISON_TOOL_GATEWAY = 'compat';
    installToolGatewayShellCore();
    const externalId = 'mcp:test-server:lookup';
    expect(manifestQuarantineError(externalId)).not.toBeNull();
    registerExternalToolManifest({
      id: externalId,
      revision: 'rev-1',
      effects: ['network-read'],
      allowedScope: 'remote-resource',
      inputSchema: { type: 'object' },
      replay: 'safe-read',
      concurrency: 'read-parallel',
      confirmation: 'host-grant',
      trustedPolicyMetadata: false,
    });
    expect(manifestQuarantineError(externalId)).toBeNull();
  });

  it('B6/A4 修复轮：显式非法环境值 → 装配方抛错中止（fail-closed，不回落不静默采纳）', () => {
    process.env.ORISON_TOOL_GATEWAY = 'bogus-mode';
    expect(() => installToolGatewayShellCore()).toThrow(
      /invalid CLOSURE_TOOL_GATEWAY="bogus-mode".*fail closed.*startup aborted/s,
    );
    // 抛错发生在 installGatewayServices 之前 → services 未装配（缺省回落被拒：
    // 操作者点名的管控档不得被静默解除）。
    expect(getGatewayServices()).toBeNull();

    process.env.ORISON_TOOL_GATEWAY = 'compat';
    process.env.ORISON_DURABLE_RUNS = 'nonsense';
    expect(() => installToolGatewayShellCore()).toThrow(/invalid CLOSURE_DURABLE_RUNS="nonsense"/);
    expect(getGatewayServices()).toBeNull();
  });

  it('重复装配 = 覆写（幂等装配面；run-frozen 语义靠生产只装配一次保证）', () => {
    process.env.ORISON_TOOL_GATEWAY = 'enforce';
    installToolGatewayShellCore();
    expect(getGatewayServices()?.gatewayMode).toBe('enforce');
    process.env.ORISON_TOOL_GATEWAY = 'legacy';
    installToolGatewayShellCore();
    expect(getGatewayServices()?.gatewayMode).toBe('legacy');
  });
});
