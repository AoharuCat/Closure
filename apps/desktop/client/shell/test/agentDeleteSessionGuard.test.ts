// U-501 W2（task 09-25 / design §3）：agent:delete-session 链 stub 拒删守卫（双分支）+
// 级联整体拒 + cascade 透传对拍。守卫判据（agentIpc projectActiveRuns 租约）：
// ① lease.stubSessionId 回填位（run / re-extract 入口 createSession 后 setChainRunStubSession）；
// ② lease.sessionId 直等 ∧ agentName ∈ 链 stub 词表（resume 形态——resume-chapter-chain 刻意
//    用真实 sessionId acquire，分支①够不到）。
// 级联请求时守卫单覆盖目标 + runtime.listChildDescendants 全部后代，任一命中整体拒（无半删态）。
// dialogue leader 运行中删除维持现行为（design §3 显式非目标——本守卫只守链 stub）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { getProjectsRoot } from '@closure/shell-core/core/pathGuard';

const {
  handle,
  warn,
  info,
  error,
  send,
  runtimeDeleteSession,
  runtimeListChildDescendants,
  runtimeState,
} = vi.hoisted(() => ({
  handle: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  send: vi.fn(),
  runtimeDeleteSession: vi.fn((_id: string): { deleted: string[] } => ({ deleted: [] })),
  runtimeListChildDescendants: vi.fn((): string[] => []),
  runtimeState: {
    sessions: [] as Array<{ id: string; agentName: string; sessionRole?: string }>,
  },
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

vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn, info, error }) }));

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    createWorkflowRuntime: vi.fn(() => ({
      getSession: vi.fn(() => undefined),
      listSessions: vi.fn(() => ({ sessions: runtimeState.sessions })),
      listChildDescendants: runtimeListChildDescendants,
      deleteSession: runtimeDeleteSession,
      streamMessage: vi.fn(async () => {}),
      abortRun: vi.fn(() => true),
    })),
  };
});

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  listProjects: vi.fn(() => []),
  getProject: vi.fn(() => undefined),
}));

vi.mock('../main/sync', () => ({ loadProject: vi.fn(), acceptChapterCandidate: vi.fn() }));

vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
  resolveModel: vi.fn(),
}));
vi.mock('@closure/shell-core/config/taskModelSlots', () => ({
  readTaskModelSlots: vi.fn(() => undefined),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: vi.fn(() => ({ keys: [] })),
}));

import { registerAgentIpc } from '../main/ipc/agentIpc';
import {
  acquireProjectRun,
  setChainRunStubSession,
  getProjectActiveRuns,
} from '../main/ipc/agentIpc/runLeaseRegistry';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';

function makeMainFrameEvent(senderId = 1) {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}

// Production registers once for the app lifetime（mirror projectRunGate.test.ts 形态）。
registerAgentIpc(() => ({ webContents: { send } }) as unknown as BrowserWindow);

type DeleteSessionResult = { ok: boolean; deleted?: string[]; reason?: string };

function getDeleteHandler() {
  const registration = handle.mock.calls.find(([c]) => c === 'agent:delete-session');
  expect(registration).toBeDefined();
  return registration![1] as (
    _event: unknown,
    id: string,
    projectPath?: string,
    opts?: { cascade?: boolean },
  ) => Promise<DeleteSessionResult>;
}

const PROJ = `${getProjectsRoot().replace(/\\/g, '/')}/delete-guard-proj`;

beforeEach(() => {
  send.mockReset();
  warn.mockClear();
  info.mockClear();
  error.mockClear();
  runtimeState.sessions = [];
  runtimeDeleteSession.mockReset();
  runtimeDeleteSession.mockImplementation((id: string) => ({ deleted: [id] }));
  runtimeListChildDescendants.mockReset();
  runtimeListChildDescendants.mockReturnValue([]);
  // 每测前清注册表（生产只在启动空表——测试直驱各入口需复位）。
  for (const key of [...getProjectActiveRuns().keys()]) {
    (getProjectActiveRuns() as Map<string, unknown>).delete(key);
  }
});

describe('U-501 W2 delete-session 链 stub 守卫（design §3 双分支 + 级联整体拒）', () => {
  it('① 回填分支：lease.stubSessionId 命中 → {ok:false, reason:"chain-run-active"} + runtime 零调用', async () => {
    const gate = acquireProjectRun(PROJ, 'chain-run:closure:uuid-1'); // run 入口形态（唯一租约 id）
    expect(gate.ok).toBe(true);
    setChainRunStubSession(PROJ, 'chain-run:closure:uuid-1', 'stub-run-1');
    // setter 落点对拍：在途租约条目带上回填位。
    expect(getProjectActiveRuns().get(projectWriteKey(PROJ))?.lease?.stubSessionId).toBe(
      'stub-run-1',
    );

    const result = await getDeleteHandler()(makeMainFrameEvent(), 'stub-run-1', PROJ);
    expect(result).toEqual({ ok: false, reason: 'chain-run-active' });
    expect(runtimeDeleteSession).not.toHaveBeenCalled();

    if (gate.ok) gate.release();
  });

  it('② resume 词表分支：lease.sessionId = stub id ∧ agentName ∈ 词表（无回填）→ 拒', async () => {
    runtimeState.sessions = [{ id: 'stub-resume', agentName: 'chapter-chain-dogfood' }];
    const gate = acquireProjectRun(PROJ, 'stub-resume'); // resume 形态：真实 sessionId acquire
    expect(gate.ok).toBe(true);

    const result = await getDeleteHandler()(makeMainFrameEvent(), 'stub-resume', PROJ);
    expect(result).toEqual({ ok: false, reason: 'chain-run-active' });
    expect(runtimeDeleteSession).not.toHaveBeenCalled();

    if (gate.ok) gate.release();
  });

  it('②b dialogue leader 运行中删除维持现行为：lease.sessionId 命中但 agentName 非 stub 词表 → 放行', async () => {
    runtimeState.sessions = [{ id: 'lead-1', agentName: 'writer' }];
    const gate = acquireProjectRun(PROJ, 'lead-1'); // leader stream-message 占项目形态
    expect(gate.ok).toBe(true);

    const result = await getDeleteHandler()(makeMainFrameEvent(), 'lead-1', PROJ);
    expect(result).toEqual({ ok: true, deleted: ['lead-1'] });
    expect(runtimeDeleteSession).toHaveBeenCalledWith('lead-1', PROJ, {
      cascadeChildren: undefined,
    });

    if (gate.ok) gate.release();
  });

  it('③ 无租约放行：typed result 形态 {ok:true, deleted} + 缺省参透传（cascadeChildren: undefined）', async () => {
    // AC5 尾句：无租约的链 stub 正常可删（守卫只拒「在途」）。
    runtimeState.sessions = [{ id: 'stub-idle', agentName: 'chapter-reextract' }];

    const result = await getDeleteHandler()(makeMainFrameEvent(), 'stub-idle', PROJ);
    expect(result).toEqual({ ok: true, deleted: ['stub-idle'] });
    expect(runtimeDeleteSession).toHaveBeenCalledWith('stub-idle', PROJ, {
      cascadeChildren: undefined,
    });
  });

  it('③b projectPath 缺席：不查守卫直接透传（跨项目/直调形态零变）', async () => {
    const result = await getDeleteHandler()(makeMainFrameEvent(), 'sess-x');
    expect(result).toEqual({ ok: true, deleted: ['sess-x'] });
    expect(runtimeDeleteSession).toHaveBeenCalledWith('sess-x', undefined, {
      cascadeChildren: undefined,
    });
  });

  it('④ 级联整体拒：目标自身非 stub，但级联后代含在途链 stub → 整体拒（runtime 零调用，无半删态）', async () => {
    runtimeListChildDescendants.mockReturnValue(['child-a', 'stub-x']);
    runtimeState.sessions = [{ id: 'child-a', agentName: 'researcher', sessionRole: 'child' }];
    const gate = acquireProjectRun(PROJ, 'chain-run:closure:uuid-2');
    expect(gate.ok).toBe(true);
    setChainRunStubSession(PROJ, 'chain-run:closure:uuid-2', 'stub-x');

    const result = await getDeleteHandler()(makeMainFrameEvent(), 'lead-1', PROJ, {
      cascade: true,
    });
    expect(result).toEqual({ ok: false, reason: 'chain-run-active' });
    expect(runtimeListChildDescendants).toHaveBeenCalledWith('lead-1', PROJ);
    expect(runtimeDeleteSession).not.toHaveBeenCalled();

    if (gate.ok) gate.release();
  });

  it('⑤ cascade 透传对拍：opts.cascade → runtime.deleteSession 第三参 {cascadeChildren:true} + deleted 全集回传', async () => {
    runtimeListChildDescendants.mockReturnValue(['child-a']);
    runtimeDeleteSession.mockImplementation(() => ({ deleted: ['lead-1', 'child-a'] }));

    const result = await getDeleteHandler()(makeMainFrameEvent(), 'lead-1', PROJ, {
      cascade: true,
    });
    expect(result).toEqual({ ok: true, deleted: ['lead-1', 'child-a'] });
    expect(runtimeDeleteSession).toHaveBeenCalledWith('lead-1', PROJ, { cascadeChildren: true });
  });

  it('⑤b 显式 cascade:false → {cascadeChildren:false} 且不枚举后代（非级联缺省路径对拍）', async () => {
    const result = await getDeleteHandler()(makeMainFrameEvent(), 'lead-1', PROJ, {
      cascade: false,
    });
    expect(result).toEqual({ ok: true, deleted: ['lead-1'] });
    expect(runtimeDeleteSession).toHaveBeenCalledWith('lead-1', PROJ, { cascadeChildren: false });
    expect(runtimeListChildDescendants).not.toHaveBeenCalled(); // 非 cascade 只查目标自身
  });

  // ── 三层 CR（2026-09-26）：CR-8 cascade 无 projectPath 定谳 + CR-9 守卫可听性 ──

  it('⑥ CR-9 守卫可听性：sessionId 直等命中但会话不可解析（agentName 查不到）→ warn 记档 + fail-open 放行', async () => {
    // 会话行不在磁盘列表——分支② 的 agentName 查询落空（租约仍被该 id 持有）。
    runtimeState.sessions = [];
    const gate = acquireProjectRun(PROJ, 'unresolvable-holder');
    expect(gate.ok).toBe(true);

    const result = await getDeleteHandler()(makeMainFrameEvent(), 'unresolvable-holder', PROJ);

    // fail-open（守卫返 false 放行）+ 可听性：warn 落档含 sessionId/projectPath。
    expect(result).toEqual({ ok: true, deleted: ['unresolvable-holder'] });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'unresolvable-holder', projectPath: PROJ }),
      expect.stringContaining('fail-open'),
    );

    if (gate.ok) gate.release();
  });

  it('⑦ CR-8 cascade 无 projectPath：warn 记档（降级单删定谳）+ 透传不篡改 + 不拒', async () => {
    const result = await getDeleteHandler()(makeMainFrameEvent(), 'sess-x', undefined, {
      cascade: true,
    });

    // 不拒——降级发生在 runtime 级联分支的 projectPath 门（内存态删除无项目面），shell 侧
    // 只 warn 记档 + 原样透传（cascadeChildren: true）。
    expect(result).toEqual({ ok: true, deleted: ['sess-x'] });
    expect(runtimeDeleteSession).toHaveBeenCalledWith('sess-x', undefined, {
      cascadeChildren: true,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-x', cascade: true }),
      expect.stringContaining('degrading to single delete'),
    );
  });

  it('⑧ 安全守卫：拒绝非主帧与 00000 示范书沙盒删会话请求', async () => {
    const mainFrame = { isDestroyed: () => false };
    const childFrame = { isDestroyed: () => false };
    await expect(
      getDeleteHandler()(
        { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: childFrame },
        'sess-x',
        PROJ,
      ),
    ).rejects.toThrow('native IPC: untrusted-frame');
    await expect(getDeleteHandler()(makeMainFrameEvent(), 'sess-x', '00000')).rejects.toThrow(
      'showcase-sandbox-readonly',
    );
    expect(runtimeDeleteSession).not.toHaveBeenCalled();
  });
});
