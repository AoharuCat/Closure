/**
 * 9.5 LLM 动态选方法论（task 09-24-e9-5 W3 / design §4 D5）：`agent:get-methodology-recommendation`
 * 通道四段桥的 shell 侧——handler 装配 + 契约行为：
 *
 * - projectPath 透传 runtime.getMethodologyRecommendation，载荷 verbatim 回传（无信封包装）；
 * - null = 未判定过 / 判定降级（D6：agent 包 per-project map 只存成功态——降级不暴露给
 *   UI，Picker 推荐位零占位）原样回传，不包装不抛；
 * - 载荷结构锚：fingerprint / items[{name, reason}] / generatedAt 全字段在位（拉取侧
 *   只读——handler 不触发判定，判定挂 leader turn 装配）。
 *
 * harness mirror agentIpcQuestionChannel.test.ts（stub runtime + electron ipcMain.handle 捕获）。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { handle, warn, info, getSession } = vi.hoisted(() => ({
  handle: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  getSession: vi.fn(
    (): { id: string; projectPath: string; status: string } | undefined => undefined,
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

// Mutable stub runtime（mirror question-channel 测试——agentIpc 注册期捕获 createWorkflowRuntime
// 返回值进模块级 runtime，per-test 改 shape 免重注册）。
const stubRuntime: Record<string, unknown> = { getSession };

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    createWorkflowRuntime: vi.fn(() => stubRuntime),
  };
});

vi.mock('../main/ipc/projectIpc', () => ({
  setUnwatchProjectRunChecker: vi.fn(),
  getSenderWatchedProjectDir: (id: number) =>
    ({ 17: '/proj-a', 18: '/proj-b', 19: '/proj-c' })[id as 17 | 18 | 19],
}));

vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));

import { registerAgentIpc } from '../main/ipc/agentIpc';

type Handler = (event: unknown, projectPath: string) => Promise<unknown>;

let handler: Handler;

beforeAll(() => {
  registerAgentIpc(() => null);
  const registered = handle.mock.calls.find(
    ([channel]) => channel === 'agent:get-methodology-recommendation',
  );
  expect(registered).toBeDefined();
  const rawHandler = registered![1] as Handler;
  handler = (ev: unknown, projectPath: string) => {
    const mainFrame = { isDestroyed: () => false };
    const senderId = (ev as { sender?: { id?: number } } | null | undefined)?.sender?.id ?? 1;
    const normalized =
      ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)
        ? ev
        : { sender: { id: senderId, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
    return rawHandler(normalized, projectPath);
  };
});

beforeEach(() => {
  warn.mockReset();
  info.mockReset();
  getSession.mockReset();
  getSession.mockReturnValue(undefined);
  delete stubRuntime.getMethodologyRecommendation;
});

describe('agent:get-methodology-recommendation handler (9.5 W3 推荐拉取)', () => {
  it('成功载荷 verbatim 透传：projectPath 同参 + fingerprint/items/generatedAt 原样回传（无信封）', async () => {
    const payload = {
      fingerprint: 'sha256-abc',
      items: [
        { name: 'four-causes-method', reason: '灵感刚记下，先立故事根基' },
        { name: 'six-step-method', reason: '场景结构空，适合六步法起步' },
      ],
      generatedAt: 1_728_000_000_000,
    };
    const getMethodologyRecommendation = vi.fn(() => payload);
    stubRuntime.getMethodologyRecommendation = getMethodologyRecommendation;

    await expect(handler({ sender: { id: 17 } }, '/proj-a')).resolves.toEqual(payload);
    expect(getMethodologyRecommendation).toHaveBeenCalledTimes(1);
    expect(getMethodologyRecommendation).toHaveBeenCalledWith('/proj-a');
  });

  it('null（未判定过 / 判定降级——D6 只存成功态）原样回传，不包装不抛', async () => {
    const getMethodologyRecommendation = vi.fn(() => null);
    stubRuntime.getMethodologyRecommendation = getMethodologyRecommendation;

    await expect(handler({ sender: { id: 18 } }, '/proj-b')).resolves.toBeNull();
    expect(getMethodologyRecommendation).toHaveBeenCalledWith('/proj-b');
  });

  it('只读拉取面：handler 不触碰 runtime 其他方法（判定挂 leader turn 装配，本通道不触发）', async () => {
    stubRuntime.getMethodologyRecommendation = vi.fn(() => null);

    await handler({ sender: { id: 19 } }, '/proj-c');

    // getSession 等 stub runtime 既有方法零调用——通道语义是纯转发。
    expect(getSession).not.toHaveBeenCalled();
  });
});
