import { beforeEach, beforeAll, describe, expect, it, vi } from 'vitest';

const { handle, runtimeStub, warn, info, setNativeWorkbenchMode } = vi.hoisted(() => ({
  handle: vi.fn(),
  // createWorkflowRuntime stub：只挂 handler 会话生命周期会触到的方法（注册期不调）。
  runtimeStub: {
    getSession: vi.fn(),
    createSession: vi.fn(),
    refreshWorkbenchAuthority: vi.fn(),
    // 真 runtime 的 setter 同步返回 boolean——stub 同形态（async 会让 handler 包出 Promise）。
    setSessionCreationMode: vi.fn(() => true),
    setSessionPermissionMode: vi.fn((_id: string, _mode: string) => true),
  },
  warn: vi.fn(),
  info: vi.fn(),
  setNativeWorkbenchMode: vi.fn(),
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

vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn, info }) }));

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
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    nativeDialoguePorts: {
      ...actual.nativeDialoguePorts,
      setNativeWorkbenchMode,
    },
  };
});
vi.mock('../main/ipc/dualTrackShellHelpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/dualTrackShellHelpers')>();
  return {
    ...actual,
    coerceCreateSessionInputTrackScope: <T extends Record<string, unknown>>(input: T) => ({
      ...input,
      trackScope: 'public' as const,
    }),
  };
});
vi.mock('@closure/shell-core/core/pathGuard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/shell-core/core/pathGuard')>();
  return {
    ...actual,
    assertWritableSafePath: vi.fn(),
  };
});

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

describe('agent:create-session execution bootstrap and Fail-Closed guards', () => {
  let createHandler: (
    event: unknown,
    input: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;

  beforeAll(() => {
    const call = handle.mock.calls.find(([channel]) => channel === 'agent:create-session');
    if (!call) throw new Error('agent:create-session handler not registered');
    const rawHandler = call[1] as typeof createHandler;
    const mainFrame = { isDestroyed: () => false };
    createHandler = (_ev, input) =>
      rawHandler(
        { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame },
        input,
      );
  });

  beforeEach(() => {
    setNativeWorkbenchMode.mockReset();
    runtimeStub.createSession.mockReset();
    runtimeStub.refreshWorkbenchAuthority.mockReset();
    runtimeStub.getSession.mockReset();
    runtimeStub.setSessionPermissionMode.mockReset();
  });

  it('persists execution mode and refreshes runtime session when caller requests permissionMode=execution even if createSession folded to discussion', async () => {
    const baseSession = {
      id: 'sess-exec-1',
      projectPath: 'C:/projects/demo',
      permissionMode: 'discussion',
      capabilityMode: 'interactive',
      trackScope: 'public',
    };
    const refreshedSession = {
      ...baseSession,
      permissionMode: 'execution',
      capabilityMode: 'execution',
    };
    runtimeStub.createSession.mockReturnValue(baseSession);
    setNativeWorkbenchMode.mockResolvedValue({ state: 'execution', revision: 1 });
    runtimeStub.refreshWorkbenchAuthority.mockResolvedValue({ state: 'execution', revision: 1 });
    runtimeStub.getSession.mockReturnValue(refreshedSession);

    const result = await createHandler(
      {},
      {
        projectPath: 'C:/projects/demo',
        agentName: 'leader',
        permissionMode: 'execution',
      },
    );

    expect(setNativeWorkbenchMode).toHaveBeenCalledExactlyOnceWith({
      projectPath: 'C:/projects/demo',
      sessionId: 'sess-exec-1',
      state: 'execution',
    });
    expect(runtimeStub.refreshWorkbenchAuthority).toHaveBeenCalledExactlyOnceWith('sess-exec-1');
    expect(result.permissionMode).toBe('execution');
    expect(result.capabilityMode).toBe('execution');
  });

  it('falls back to setSessionPermissionMode when refreshWorkbenchAuthority throws after execution mode persisted', async () => {
    const session: Record<string, unknown> = {
      id: 'sess-exec-fallback',
      projectPath: 'C:/projects/demo',
      permissionMode: 'discussion',
      capabilityMode: 'interactive',
      trackScope: 'public',
    };
    runtimeStub.createSession.mockReturnValue(session);
    setNativeWorkbenchMode.mockResolvedValue({ state: 'execution', revision: 1 });
    runtimeStub.refreshWorkbenchAuthority.mockRejectedValue(
      new Error('workbench-authority-projection-unavailable'),
    );
    runtimeStub.setSessionPermissionMode.mockImplementation((_id: string, mode: string) => {
      session.permissionMode = mode;
      session.capabilityMode = mode;
      return true;
    });
    runtimeStub.getSession.mockReturnValue(session);

    const result = await createHandler(
      {},
      {
        projectPath: 'C:/projects/demo',
        agentName: 'leader',
        permissionMode: 'execution',
      },
    );

    expect(setNativeWorkbenchMode).toHaveBeenCalledExactlyOnceWith({
      projectPath: 'C:/projects/demo',
      sessionId: 'sess-exec-fallback',
      state: 'execution',
    });
    expect(runtimeStub.refreshWorkbenchAuthority).toHaveBeenCalledExactlyOnceWith(
      'sess-exec-fallback',
    );
    expect(runtimeStub.setSessionPermissionMode).toHaveBeenCalledExactlyOnceWith(
      'sess-exec-fallback',
      'execution',
    );
    expect(result.permissionMode).toBe('execution');
    expect(result.capabilityMode).toBe('execution');
  });

  it('never escalates readonly, discuss, plan, or 00000 showcase sandbox sessions to execution', async () => {
    for (const restricted of [
      { permissionMode: 'readonly', capabilityMode: 'readonly' },
      { permissionMode: 'discussion', capabilityMode: 'discuss' },
      { permissionMode: 'discussion', capabilityMode: 'plan' },
    ]) {
      runtimeStub.createSession.mockReturnValueOnce({
        id: `sess-${restricted.capabilityMode}`,
        projectPath: 'C:/projects/demo',
        trackScope: 'public',
        ...restricted,
      });
      await createHandler(
        {},
        {
          projectPath: 'C:/projects/demo',
          agentName: 'leader',
          permissionMode: 'execution',
        },
      );
    }
    expect(setNativeWorkbenchMode).not.toHaveBeenCalled();

    await expect(
      createHandler(
        {},
        {
          projectPath: 'C:/tmp/showcase-sandbox/magical-girl-rice-shower',
          agentName: 'leader',
          permissionMode: 'execution',
        },
      ),
    ).rejects.toThrow('showcase-sandbox-readonly');
    expect(setNativeWorkbenchMode).not.toHaveBeenCalled();
  });
});
