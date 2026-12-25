import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import { beforeAll, beforeEach, afterEach, afterAll, describe, expect, it, vi } from 'vitest';

const { handle, warn, info, getSession } = vi.hoisted(() => ({
  handle: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  // D4 闸所需：sessionId → projectPath 解析（mirror stream-message / execute-skill 的
  // handler 既有形态）。默认 undefined（会话不在内存 → 不闸，seam 自身 false 路径覆盖）；
  // per-test 改返回值驱动「同项目占用 / 空闲」两态。返回类型显式标注（mirror
  // projectRunGate 的 session meta 最小 shape）——否则 vi.fn 推断返回 undefined 字面量，
  // mockReturnValue({...}) 过不了 typecheck。
  getSession: vi.fn(
    (): { id: string; projectPath: string; status: string; messages: unknown[] } | undefined =>
      undefined,
  ),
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

// Mutable stub runtime: agentIpc captures whatever createWorkflowRuntime returned
// at registration time in its module-level `runtime`, so per-test shape changes
// (add / delete manualCompactSession) exercise both seam states without
// re-registering (production registers once for the app lifetime — the
// `registered` guard).
const stubRuntime: Record<string, unknown> = { getSession };

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    createWorkflowRuntime: vi.fn(() => stubRuntime),
  };
});

// agentIpc only forwards tool executions through handleToolExecute — stub it so
// this file never pulls the full toolHandlers graph.
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));

import {
  registerAgentIpc,
  acquireProjectRun,
  getProjectActiveRuns,
  hasActiveStreamAbortController,
} from '../main/ipc/agentIpc';
import { sealProjectPersistence } from '@closure/desktop-agent';
import { allowPath, revokePath, normalizeProjectKey } from '../main/core/pathGuard';
import { _setModelConfigDirForTest } from '../main/ipc/configIpc';

type CompactOutcome = {
  ok: boolean;
  compactedCount?: number;
  reason?: string;
  detail?: string;
};
type CompactHandler = (event: unknown, sessionId: string) => Promise<CompactOutcome>;

let compactHandler: CompactHandler;

/** D4 用例的项目路径（normalizeProjectKey 纯词法归一，任意确定性路径即可）。 */
const PROJ = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'compact-gate-project-')));
allowPath(PROJ);
afterAll(() => {
  revokePath(PROJ);
  rmBestEffort(PROJ);
});

/** CR-005 用例的隔离模型目录（防读到真实 ~/.orison/model 的 sidecar）。 */
const TEST_MODEL_DIR = path.join(process.cwd(), 'test-tmp-compact-session');
const SIDECAR = () => path.join(TEST_MODEL_DIR, 'task-models.yaml');

// 08-25 thinking-controls S3：agent:compact-session 三处同步的 shell 侧——防御式
// runtime.manualCompactSession seam 调用（S4 定名 manualCompactSession，避开既有
// legacy 纯函数成员 compactSession 的同名冲突）：
// - 缺位（S4 未落地）→ false + warn（UI 可按 false 呈现「不可用」，不 throw）；
// - 落地 → sessionId 透传、boolean 结果透传；
// - 非 boolean 返回 / seam 抛错 → false（形态漂移守卫 + 模式 A，无 IPC rejection）。
describe('agent:compact-session handler (08-25 manual compaction entry)', () => {
  beforeAll(() => {
    registerAgentIpc(() => null);
    const registered = handle.mock.calls.find(([c]) => c === 'agent:compact-session');
    expect(registered).toBeDefined();
    const rawCompact = registered![1] as CompactHandler;
    const mainFrame = { isDestroyed: () => false };
    compactHandler = (ev: unknown, sid: string) => {
      const normalized =
        ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)
          ? ev
          : { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
      return rawCompact(normalized, sid);
    };
  });

  beforeEach(() => {
    warn.mockReset();
    info.mockReset();
    delete stubRuntime.manualCompactSession;
    delete stubRuntime.manualCompactSessionWithOutcome;
    getSession.mockReset();
    getSession.mockReturnValue(undefined); // 默认：会话不在内存 → 不闸
    // CR-005：handler 现读 task-models sidecar 解析窗口——模型目录指向空隔离目录
    //（缺省无 sidecar → opts 不传），防读到真实 ~/.orison/model 使断言环境相关。
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
    mkdirSync(path.join(TEST_MODEL_DIR, 'keys'), { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'keys', 'owned.yaml'),
      [
        'id: owned-compaction',
        'name: Owned compaction',
        'protocol: openai-compatible',
        'baseUrl: https://fixture.invalid/v1',
        'apiKey: synthetic-only',
        'models.0.id: offline',
        'models.0.alias: Owned responder',
        'models.0.capability: text',
        'models.0.enabled: true',
      ].join('\n'),
    );
    // 每测前清 D4 注册表（mirror projectRunGate.test 形态——生产只在启动空表，测试直驱
    // 需复位；断言中途失败时防租约泄漏到下一测）。
    for (const key of [...getProjectActiveRuns().keys()]) {
      (getProjectActiveRuns() as Map<string, unknown>).delete(key);
    }
  });

  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
  });

  it('runtime without manualCompactSession → structured error outcome + warn', async () => {
    await expect(compactHandler({}, 'sess-1')).resolves.toEqual({
      ok: false,
      reason: 'error',
      detail: 'manual-compaction-not-wired',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][1])).toContain('not wired');
  });

  it('wired manualCompactSessionWithOutcome → passthrough of structured outcome and failure detail', async () => {
    stubRuntime.manualCompactSessionWithOutcome = vi.fn(async () => ({
      ok: false,
      reason: 'native-compaction-refused',
      detail: 'cli-acp-input-transfer-unqualified',
    }));
    await expect(compactHandler({}, 'sess-42')).resolves.toEqual({
      ok: false,
      reason: 'native-compaction-refused',
      detail: 'cli-acp-input-transfer-unqualified',
    });
    expect(stubRuntime.manualCompactSessionWithOutcome).toHaveBeenCalledWith('sess-42', undefined);
    expect(warn).not.toHaveBeenCalled();

    stubRuntime.manualCompactSessionWithOutcome = vi.fn(async () => ({
      ok: true,
      compactedCount: 8,
    }));
    await expect(compactHandler({}, 'sess-42')).resolves.toEqual({
      ok: true,
      compactedCount: 8,
    });
  });

  it('wired legacy manualCompactSession → sessionId passthrough + boolean normalized to structured outcome', async () => {
    stubRuntime.manualCompactSession = vi.fn(async () => true);
    await expect(compactHandler({}, 'sess-42')).resolves.toEqual({ ok: true });
    // CR-005：第二参为窗口 opts——隔离目录无 sidecar → undefined（现行为）。
    expect(stubRuntime.manualCompactSession).toHaveBeenCalledWith('sess-42', undefined);
    expect(warn).not.toHaveBeenCalled();
  });

  it('wired legacy manualCompactSession returning false → { ok: false }, no warn', async () => {
    stubRuntime.manualCompactSession = vi.fn(async () => false);
    await expect(compactHandler({}, 'nope')).resolves.toEqual({ ok: false });
    expect(warn).not.toHaveBeenCalled();
  });

  it('an invalid return shape (shape drift guard) → structured error, never leaks the payload', async () => {
    stubRuntime.manualCompactSession = vi.fn(async () => ({ summary: 's' }));
    await expect(compactHandler({}, 'sess-1')).resolves.toEqual({
      ok: false,
      reason: 'error',
      detail: 'invalid-compaction-outcome',
    });
    expect(warn).toHaveBeenCalled();
  });

  it('a throwing seam → structured error with detail + warn, no IPC rejection', async () => {
    stubRuntime.manualCompactSession = vi.fn(() => {
      throw new Error('session not found');
    });
    await expect(compactHandler({}, 'ghost')).resolves.toEqual({
      ok: false,
      reason: 'error',
      detail: 'session not found',
    });
    expect(warn).toHaveBeenCalled();
  });

  it('an async-throwing seam → structured error with detail + warn, no IPC rejection', async () => {
    stubRuntime.manualCompactSession = vi.fn(async () => {
      throw new Error('compaction failed');
    });
    await expect(compactHandler({}, 'sess-1')).resolves.toEqual({
      ok: false,
      reason: 'error',
      detail: 'compaction failed',
    });
    expect(warn).toHaveBeenCalled();
  });

  it('running session → session-running without touching project gate or seam', async () => {
    stubRuntime.manualCompactSessionWithOutcome = vi.fn(async () => ({ ok: true }));
    getSession.mockReturnValue({
      id: 'sess-run',
      projectPath: PROJ,
      status: 'running',
      messages: [],
    });
    await expect(compactHandler({}, 'sess-run')).resolves.toEqual({
      ok: false,
      reason: 'session-running',
    });
    expect(stubRuntime.manualCompactSessionWithOutcome).not.toHaveBeenCalled();
  });

  it('D4: lease held by another session in the same project → project-busy + warn, seam never called', async () => {
    stubRuntime.manualCompactSession = vi.fn(async () => true);
    getSession.mockReturnValue({ id: 'sess-1', projectPath: PROJ, status: 'idle', messages: [] });
    // 他 session 同项目占住租约（模拟链/流/skill 在途）。
    const holder = acquireProjectRun(PROJ, 'sess-other');
    expect(holder.ok).toBe(true);

    await expect(compactHandler({}, 'sess-1')).resolves.toEqual({
      ok: false,
      reason: 'project-busy',
    });
    expect(stubRuntime.manualCompactSession).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][1])).toContain('another run active');

    if (holder.ok) holder.release();
    expect(getProjectActiveRuns().size).toBe(0);
  });

  it('D4: lease idle → call proceeds with the lease held, released in finally', async () => {
    // 在 seam 执行中观测注册表——钉「acquire 先于调用」而非只在前后各摸一次表。
    let refCountDuringCall = -1;
    stubRuntime.manualCompactSession = vi.fn(async () => {
      refCountDuringCall = getProjectActiveRuns().get(normalizeProjectKey(PROJ))?.refCount ?? 0;
      return true;
    });
    getSession.mockReturnValue({ id: 'sess-1', projectPath: PROJ, status: 'idle', messages: [] });

    expect(await compactHandler({}, 'sess-1'), JSON.stringify(warn.mock.calls)).toEqual({
      ok: true,
    });
    expect(stubRuntime.manualCompactSession).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({
        nativeCompact: expect.any(Function),
        validateSource: expect.any(Function),
        abort: expect.any(AbortSignal),
      }),
    );
    expect(refCountDuringCall).toBe(1); // 调用进行中租约确实持有
    expect(getProjectActiveRuns().size).toBe(0); // finally 释放（含本键）
    expect(warn).not.toHaveBeenCalled();
  });

  // ── CR-005（08-25 BMad CR）：窗口解析接线——dialogue 档 assignment（经既有 slot
  // resolver 单源 readTaskModelSlots）的 registry limits.contextWindow 传入 seam；
  // 无指派 / 未知模型（无 limits）→ 不传（= 现行为，seam 回落缺省目标）。删掉接线则
  // 态一断言变红（「窗口盲视」回归——固定 500K 目标治不了小窗模型）。──
  it('CR-005 态一：dialogue 档指派已知 limits 模型（glm-5.1）→ windowTokens = registry 窗口 204800', async () => {
    writeFileSync(
      SIDECAR(),
      ['dialogue.keyId: key_001', 'dialogue.modelId: glm-5.1'].join('\n') + '\n',
      'utf8',
    );
    stubRuntime.manualCompactSession = vi.fn(async () => true);

    await expect(compactHandler({}, 'sess-w1')).resolves.toEqual({ ok: true });
    expect(stubRuntime.manualCompactSession).toHaveBeenCalledWith('sess-w1', {
      windowTokens: 204_800,
    });
  });

  it('CR-005 态二变体：指派未知模型（qwen-max 无 limits）→ opts 同样不传', async () => {
    writeFileSync(
      SIDECAR(),
      ['dialogue.keyId: key_001', 'dialogue.modelId: qwen-max'].join('\n') + '\n',
      'utf8',
    );
    stubRuntime.manualCompactSession = vi.fn(async () => true);

    await expect(compactHandler({}, 'sess-w3')).resolves.toEqual({ ok: true });
    expect(stubRuntime.manualCompactSession).toHaveBeenCalledWith('sess-w3', undefined);
  });

  // ── Round 22 Micro P1-5: withProjectPersistenceAdmission 拒收时绝不泄漏租约与 AbortController ──
  it('P1-5: agent:compact-session rejected by withProjectPersistenceAdmission releases project lease and AbortController without deadlock', async () => {
    stubRuntime.manualCompactSession = vi.fn(async () => true);
    getSession.mockReturnValue({
      id: 'sess-p1-5-compact',
      projectPath: PROJ,
      status: 'idle',
      messages: [],
    });

    const hold = sealProjectPersistence(PROJ);
    try {
      await expect(compactHandler({}, 'sess-p1-5-compact')).rejects.toThrow(
        'project-restore-in-progress',
      );
      expect(stubRuntime.manualCompactSession).not.toHaveBeenCalled();
      expect(getProjectActiveRuns().size).toBe(0);
      expect(hasActiveStreamAbortController('sess-p1-5-compact')).toBe(false);
    } finally {
      hold.release();
    }

    // After restore seal is released, the next call acquires & releases cleanly (zero deadlock)
    await expect(compactHandler({}, 'sess-p1-5-compact')).resolves.toEqual({ ok: true });
    expect(getProjectActiveRuns().size).toBe(0);
    expect(hasActiveStreamAbortController('sess-p1-5-compact')).toBe(false);
  });

  it('P1-5: agent:stream-message rejected by withProjectPersistenceAdmission releases project lease and AbortController without deadlock', async () => {
    const streamReg = handle.mock.calls.find(([c]) => c === 'agent:stream-message');
    expect(streamReg).toBeDefined();
    const rawStream = streamReg![1] as (
      event: unknown,
      input: { sessionId: string; content: string },
    ) => Promise<unknown>;
    const mainFrame = { isDestroyed: () => false };
    const ev = { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };

    stubRuntime.streamMessage = vi.fn(async () => undefined);
    getSession.mockReturnValue({
      id: 'sess-p1-5-stream',
      projectPath: PROJ,
      status: 'idle',
      messages: [],
    });

    const hold = sealProjectPersistence(PROJ);
    try {
      await expect(
        rawStream(ev, { sessionId: 'sess-p1-5-stream', content: 'hello' }),
      ).rejects.toThrow('project-restore-in-progress');
      expect(stubRuntime.streamMessage).not.toHaveBeenCalled();
      expect(getProjectActiveRuns().size).toBe(0);
      expect(hasActiveStreamAbortController('sess-p1-5-stream')).toBe(false);
    } finally {
      hold.release();
    }

    // After restore seal is released, another session in the same project can acquire & stream normally
    getSession.mockReturnValue({
      id: 'sess-p1-5-next',
      projectPath: PROJ,
      status: 'idle',
      messages: [],
    });
    const res = await rawStream(ev, {
      sessionId: 'sess-p1-5-next',
      content: 'retry after restore',
    });
    expect(res).toMatchObject({ status: 'completed' });
    expect(getProjectActiveRuns().size).toBe(0);
    expect(hasActiveStreamAbortController('sess-p1-5-next')).toBe(false);
  });
});
