import { beforeEach, beforeAll, describe, expect, it, vi } from 'vitest';

const { handle, runtimeStub, warn, info } = vi.hoisted(() => ({
  handle: vi.fn(),
  // createWorkflowRuntime stub：只挂 handler 会话生命周期会触到的方法（注册期不调）。
  runtimeStub: {
    getSession: vi.fn(),
    // 真 runtime 的 setter 同步返回 boolean——stub 同形态（async 会让 handler 包出 Promise）。
    setSessionCreationMode: vi.fn(() => true),
  },
  warn: vi.fn(),
  info: vi.fn(),
}));

// Dedicated sign-in registration has its own lifecycle/owner integration tests.
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('../main/logger', () => ({ getLogger: () => ({ warn, info }) }));

// Partial mock of the agent package（mirror agentIpcTaskSlotWiring 的形态）：seam
// 函数保持真实现，仅 runtime 工厂换成上述 stub。
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    createWorkflowRuntime: vi.fn(() => runtimeStub),
  };
});

// agentIpc 只经 handleToolExecute 转发工具执行——stub 掉免拉全量 toolHandlers 图。
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));

import { registerAgentIpc } from '../main/ipc/agentIpc';

// ─────────────────────────────────────────────────────────────────────────────
// CR-09-23-e9-8-10：agent:set-session-creation-mode 的 IPC 边界校验补全。此前只
// 校验 creationMode（CR-003 教训的半途形态）——TS 注解运行时擦除，垃圾 sessionId/
// projectPath 会直达 runtime 查询。本文件钉：三类垃圾参数在触碰 runtime 前一律
// {ok:false}，合法参数（含 projectPath=undefined 的全局会话形态）照常穿透。
// ─────────────────────────────────────────────────────────────────────────────

type CreationModeHandler = (
  event: unknown,
  sessionId: unknown,
  projectPath: unknown,
  creationMode: unknown,
) => Promise<{ ok: boolean }>;

describe('agent:set-session-creation-mode boundary validation (CR-09-23-e9-8-10)', () => {
  let handler: CreationModeHandler;

  beforeAll(() => {
    registerAgentIpc(() => null);
    const call = handle.mock.calls.find(
      ([channel]) => channel === 'agent:set-session-creation-mode',
    );
    if (!call) throw new Error('agent:set-session-creation-mode handler not registered');
    const rawHandler = call[1] as CreationModeHandler;
    const mainFrame = { isDestroyed: () => false };
    handler = (ev, sessionId, projectPath, creationMode) => {
      const normalized =
        ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)
          ? ev
          : { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
      return rawHandler(normalized, sessionId, projectPath, creationMode);
    };
  });

  beforeEach(() => {
    runtimeStub.getSession.mockReset();
    runtimeStub.getSession.mockResolvedValue({ id: 'session-1' });
    runtimeStub.setSessionCreationMode.mockReset();
    runtimeStub.setSessionCreationMode.mockReturnValue(true);
  });

  it('垃圾 sessionId（number / 空串 / 纯空白）在 runtime 查询前 {ok:false} 拒绝', async () => {
    await expect(handler({}, 123, 'C:\\p', true)).resolves.toEqual({ ok: false });
    await expect(handler({}, '', 'C:\\p', true)).resolves.toEqual({ ok: false });
    await expect(handler({}, '   ', 'C:\\p', true)).resolves.toEqual({ ok: false });
    expect(runtimeStub.getSession).not.toHaveBeenCalled();
  });

  it('垃圾 projectPath（number / 空串）拒绝；undefined（全局会话）合法照常穿透', async () => {
    await expect(handler({}, 'session-1', 42, true)).resolves.toEqual({ ok: false });
    await expect(handler({}, 'session-1', '', true)).resolves.toEqual({ ok: false });
    expect(runtimeStub.getSession).not.toHaveBeenCalled();
    await expect(handler({}, 'session-1', undefined, true)).resolves.toEqual({ ok: true });
    expect(runtimeStub.getSession).toHaveBeenCalledWith('session-1', undefined);
    expect(runtimeStub.setSessionCreationMode).toHaveBeenCalledWith('session-1', true);
  });

  it('非 boolean creationMode 仍拒（既有半途校验保留）', async () => {
    await expect(handler({}, 'session-1', 'C:\\p', 'yes')).resolves.toEqual({ ok: false });
    await expect(handler({}, 'session-1', 'C:\\p', 1)).resolves.toEqual({ ok: false });
    expect(runtimeStub.getSession).not.toHaveBeenCalled();
  });
});
