import { describe, expect, it, vi, beforeAll, beforeEach } from 'vitest';

const { handle, warn, info, notifyUI, getAllWindows } = vi.hoisted(() => ({
  handle: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  notifyUI: vi.fn(),
  // CR-3：投递前提探测——事件面只在有窗时消费单次旗（零窗口 = toast 必失，旗留下次）。
  getAllWindows: vi.fn(() => [{}]),
}));

// Dedicated sign-in registration has its own lifecycle/owner integration tests.
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle },
  BrowserWindow: { getAllWindows },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('../main/logger', () => ({ getLogger: () => ({ warn, info }) }));

// toolNotify partial mock：真实 ToolEvent union 保留（类型面），notifyUI 换 spy——降级
// 事件面（W4）经 console.warn 拦截推 { type: 'cli:text-agent-fallback' }，断言推送载荷
// 与单次旗（toolNotify 自身零逻辑改动）。
vi.mock('../main/core/toolNotify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/core/toolNotify')>();
  return {
    ...actual,
    notifyUI,
  };
});

// readModelConfigFromDisk 钉死零 key 确定性替身——resolver 的 key 门先决，断言零机器态
// 依赖（真实机器有/无 agy CLI key、agent 文件是否在位都不影响本测试）。
vi.mock('../main/ipc/configIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/configIpc')>();
  return {
    ...actual,
    readModelConfigFromDisk: () =>
      ({ keys: [] }) as ReturnType<typeof actual.readModelConfigFromDisk>,
  };
});

// Partial mock of the agent package: seam functions stay REAL; 只有重量级 runtime 工厂
// 被 stub（mirror agentIpcAgyBridgeWiring 先例——同形态并行文件，避免占用该在途文件）。
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    createWorkflowRuntime: vi.fn(() => ({ __stub: 'agentIpcTextAgentWiring' })),
  };
});

vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));

import {
  __isTextAgentDegradationFaceInstalledForTest,
  _resetTextAgentDegradationFaceForTest,
  installTextAgentDegradationEventFace,
  registerAgentIpc,
} from '../main/ipc/agentIpc';

// ── 09-19 CLI 白名单 W4 + 09-25 通道切换：降级事件面接线钉死 ──

const DEGRADED_WARN =
  "[antigravity-cli] text agent 'closure-text' lane produced a built-in tool step (the declarative agent declares tools: [] — agy 1.2.11 zeroes the built-in tool face, so this is strong evidence the agent did not load or fell back, except manage_task-like suspected force-injected built-ins whose injection under tools: [] is unverified) — retrying this turn without --agent (once); session stays on the no-agent lane key=k1 model=m1";

const WORKSPACE_WRITE_WARN =
  "[antigravity-cli] text agent 'closure-text' workspace write failed before spawn (TextAgentWorkspaceWriteError: failed to write the workspace agent file under <tmp>: boom) — retrying this turn without --agent (once); session stays on the no-agent lane (gamma hardening) key=k1 model=m1";

describe('agentIpc 文本 agent 降级事件面（09-19 白名单 W4）', () => {
  beforeAll(() => {
    registerAgentIpc(() => null);
  });

  beforeEach(() => {
    notifyUI.mockClear();
    _resetTextAgentDegradationFaceForTest();
    getAllWindows.mockReturnValue([{}]);
  });

  it('事件面已安装（装配行被删 = 探针 false → 红）', () => {
    expect(__isTextAgentDegradationFaceInstalledForTest()).toBe(true);
  });

  it('签名 warn → 推一次 cli:text-agent-fallback（进程级单次旗），原 warn 委托不丢', () => {
    const warnSpy = vi.spyOn(console, 'warn'); // passthrough 包裹已安装的拦截层
    console.warn(DEGRADED_WARN);
    expect(notifyUI).toHaveBeenCalledTimes(1);
    expect(notifyUI).toHaveBeenCalledWith({ type: 'cli:text-agent-fallback' });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    console.warn(DEGRADED_WARN);
    expect(notifyUI).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('非签名 warn（默认 57 工具面合法行为等）原样放行不触发', () => {
    console.warn('unrelated warn from elsewhere');
    console.warn('[antigravity-cli] text agent loaded fine');
    expect(notifyUI).not.toHaveBeenCalled();
  });

  it('CR-3 零窗口不消费单次旗：warn 照常委托不推送；窗口就位后同签名 warn 照推一次', () => {
    const warnSpy = vi.spyOn(console, 'warn');
    getAllWindows.mockReturnValue([]);
    console.warn(DEGRADED_WARN);
    expect(notifyUI).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    getAllWindows.mockReturnValue([{}]);
    console.warn(DEGRADED_WARN);
    expect(notifyUI).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('CR-3 幂等守卫：重复安装返回 no-op restore（console.warn 不堆叠 wrapper）', () => {
    const before = console.warn;
    const restore = installTextAgentDegradationEventFace(notifyUI);
    expect(console.warn).toBe(before);
    restore();
    expect(console.warn).toBe(before);
    console.warn(DEGRADED_WARN);
    expect(notifyUI).toHaveBeenCalledTimes(1);
  });

  it('第二 marker：workspace write failed warn → 推一次 cli:text-agent-workspace-write-failed；同族二次收敛 log-only', () => {
    const warnSpy = vi.spyOn(console, 'warn');
    console.warn(WORKSPACE_WRITE_WARN);
    expect(notifyUI).toHaveBeenCalledTimes(1);
    expect(notifyUI).toHaveBeenCalledWith({ type: 'cli:text-agent-workspace-write-failed' });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    console.warn(WORKSPACE_WRITE_WARN);
    expect(notifyUI).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('CR 拆旗：两族单次旗独立——workspace-write 与 sawToolStep 各族首现各 toast 一次（互不掩蔽）', () => {
    const warnSpy = vi.spyOn(console, 'warn');
    console.warn(WORKSPACE_WRITE_WARN);
    console.warn(DEGRADED_WARN);
    expect(notifyUI).toHaveBeenCalledTimes(2);
    expect(notifyUI).toHaveBeenNthCalledWith(1, { type: 'cli:text-agent-workspace-write-failed' });
    expect(notifyUI).toHaveBeenNthCalledWith(2, { type: 'cli:text-agent-fallback' });
    console.warn(WORKSPACE_WRITE_WARN);
    console.warn(DEGRADED_WARN);
    expect(notifyUI).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  it('第二 marker 近失不误触：prefix 对但 marker 不是 workspace write failed / built-in tool step → 放行不推', () => {
    console.warn("[antigravity-cli] text agent 'closure-text' workspace write succeeded, all fine");
    expect(notifyUI).not.toHaveBeenCalled();
  });
});
