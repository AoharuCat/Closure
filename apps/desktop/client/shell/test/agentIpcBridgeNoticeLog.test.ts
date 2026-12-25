import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { rmBestEffort } from './rmBestEffort';

const { handle, warn, info, error, send, runtimeState } = vi.hoisted(() => ({
  handle: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  send: vi.fn(),
  runtimeState: {
    session: undefined as { id: string; projectPath: string } | undefined,
    // W5 测试驱动面：streamMessage 依次经 sendEvent 发出的事件（各用例自定）；
    // onRuntimeEvent = createWorkflowRuntime 装配时捕获的运行时级广播泵（直调驱动）。
    sentEvents: [] as unknown[],
    onRuntimeEvent: null as ((sessionId: string, event: unknown) => void) | null,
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

vi.mock('../main/logger', () => ({ getLogger: () => ({ warn, info, error }) }));

// Fake runtime：捕获 onRuntimeEvent 泵 + 按 sentEvents 驱动 sendEvent
// （mirror agentIpcStreamEventPayload mock 形态；其余 seam 走真实 agent 包）。
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    createWorkflowRuntime: vi.fn(
      (options: { onRuntimeEvent?: (sessionId: string, event: unknown) => void }) => {
        runtimeState.onRuntimeEvent = options.onRuntimeEvent ?? null;
        return {
          getSession: vi.fn(() => runtimeState.session),
          streamMessage: vi.fn(async (input: { sendEvent: (event: unknown) => void }) => {
            for (const event of runtimeState.sentEvents) {
              input.sendEvent(event);
            }
          }),
        };
      },
    ),
  };
});

vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
  resolveModel: vi.fn(),
}));
vi.mock('../main/ipc/configIpc', () => ({
  readTaskModelSlots: vi.fn(() => undefined),
  readModelConfigFromDisk: vi.fn(() => ({ keys: [] })),
}));

import { registerAgentIpc } from '../main/ipc/agentIpc';

// Exercise real finite main intake on an owned project; runtime event generation remains the unit boundary.
const UNIT_PROJECT = mkdtempSync(join(tmpdir(), 'agent-event-forwarding-'));
allowPath(UNIT_PROJECT);
afterAll(() => {
  revokePath(UNIT_PROJECT);
  rmBestEffort(UNIT_PROJECT);
});

// ─────────────────────────────────────────────────────────────────────────────
// W5（task 09-25 agy 内置纪律强化）：桥 notice 宿主日志留痕——agentIpc 两过滤点
// （sendEvent 闭包 + onRuntimeEvent 泵）遇 bridge-notice 事件落 getLogger 一行
// （warn 档 = 拒绝/失败类；info 档 = 流程提示类；未知 kind 按 warn 保守）。此前
// notice 只发 IPC 到 UI、主进程日志零留痕（dogfood R5 F-505 取证盲区）。删任一
// 过滤点的 logBridgeNotice 调用必须让本文件变红。
// ─────────────────────────────────────────────────────────────────────────────

// Production registers once for the app lifetime (module `registered` guard) —
// mirror agentIpcStreamEventPayload: register once, then drive the captured handler.
registerAgentIpc(() => ({ webContents: { send } }) as unknown as BrowserWindow);

function getStreamMessageHandler() {
  const registration = handle.mock.calls.find(([channel]) => channel === 'agent:stream-message');
  expect(registration).toBeDefined();
  const fn = registration![1] as (
    _event: unknown,
    input: { sessionId: string; content: string },
  ) => Promise<{ status: string }>;
  const mainFrame = { isDestroyed: () => false };
  return (ev: unknown, input: { sessionId: string; content: string }) => {
    const normalized =
      ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)
        ? ev
        : { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
    return fn(normalized, input);
  };
}

function bridgeNoticeEvent(notice: string, toolName?: string): unknown {
  return {
    type: 'bridge-notice',
    data: { notice, ...(toolName !== undefined ? { toolName } : {}) },
  };
}

describe('agentIpc bridge-notice 宿主日志留痕（W5 两过滤点）', () => {
  beforeEach(() => {
    send.mockReset();
    warn.mockClear();
    info.mockClear();
    error.mockClear();
    runtimeState.session = { id: 's-bn', projectPath: UNIT_PROJECT };
    runtimeState.sentEvents = [];
    // onRuntimeEvent 不重置——registerAgentIpc 模块顶层装配恰一次，泵捕获在 beforeEach 之前。
  });

  it('sendEvent 闭包：warn 档三种合一（builtin-tool-denied / soft-denied / stall-nudged），零 info', async () => {
    runtimeState.sentEvents = [
      bridgeNoticeEvent('builtin-tool-denied', 'view_file'),
      bridgeNoticeEvent('soft-denied'),
      bridgeNoticeEvent('stall-nudged'),
    ];

    const result = await getStreamMessageHandler()({}, { sessionId: 's-bn', content: 'hi' });

    expect(result).toEqual({ status: 'completed' });
    expect(warn).toHaveBeenCalledTimes(3);
    const bridgeInfoCalls = info.mock.calls.filter(
      ([meta]) => (meta as { component?: string } | undefined)?.component === 'agy-bridge',
    );
    expect(bridgeInfoCalls).toHaveLength(0);
    // 结构化字段惯例（mirror agyBridge 闸拒绝留痕）：component/sessionId/kind/tool + 中文 msg。
    expect(warn).toHaveBeenNthCalledWith(
      1,
      {
        component: 'agy-bridge',
        sessionId: 's-bn',
        kind: 'builtin-tool-denied',
        tool: 'view_file',
      },
      expect.stringContaining(
        '[agy-bridge] 桥车道通知：内置工具调用被权限系统拦下（工具 view_file）',
      ),
    );
    expect(warn).toHaveBeenNthCalledWith(
      2,
      { component: 'agy-bridge', sessionId: 's-bn', kind: 'soft-denied' },
      expect.stringContaining('[agy-bridge] 桥车道通知：'),
    );
    expect(warn).toHaveBeenNthCalledWith(
      3,
      { component: 'agy-bridge', sessionId: 's-bn', kind: 'stall-nudged' },
      expect.stringContaining('[agy-bridge] 桥车道通知：合规停摆'),
    );
    // 留痕不破转发：三条事件照常进 agent:stream-event（不含流末尾的终态 done 合成事件）。
    const bridgeNoticeCalls = send.mock.calls.filter(
      ([channel, payload]) =>
        channel === 'agent:stream-event' &&
        (payload as { type?: string } | undefined)?.type === 'bridge-notice',
    );
    expect(bridgeNoticeCalls).toHaveLength(3);
    expect(bridgeNoticeCalls[2]).toEqual([
      'agent:stream-event',
      expect.objectContaining({
        type: 'bridge-notice',
        sessionId: 's-bn',
        projectPath: UNIT_PROJECT,
      }),
    ]);
  });

  it('sendEvent 闭包：info 档代表（sendback——流程提示非失败），tool 字段不出现', async () => {
    runtimeState.sentEvents = [bridgeNoticeEvent('sendback')];

    await getStreamMessageHandler()({}, { sessionId: 's-bn', content: 'hi' });

    expect(info).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      { component: 'agy-bridge', sessionId: 's-bn', kind: 'sendback' },
      expect.stringContaining('[agy-bridge] 桥车道通知：present_result 打回'),
    );
  });

  it('sendEvent 闭包：未知 kind 按 warn 保守（取证盲区优先）', async () => {
    runtimeState.sentEvents = [bridgeNoticeEvent('some-future-kind', 'mystery_tool')];

    await getStreamMessageHandler()({}, { sessionId: 's-bn', content: 'hi' });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      {
        component: 'agy-bridge',
        sessionId: 's-bn',
        kind: 'some-future-kind',
        tool: 'mystery_tool',
      },
      expect.stringContaining('[agy-bridge] 桥车道通知：未知通知（some-future-kind）'),
    );
  });

  it('sendEvent 闭包：非 bridge-notice 事件零日志（转发照常）', async () => {
    runtimeState.sentEvents = [
      { type: 'done', data: { status: 'completed' } },
      { type: 'compaction', data: { compactedCount: 3 } },
    ];

    await getStreamMessageHandler()({}, { sessionId: 's-bn', content: 'hi' });

    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('onRuntimeEvent 泵：bridge-notice warn 档留痕 + 载荷照常广播', () => {
    expect(runtimeState.onRuntimeEvent).toBeTypeOf('function');
    runtimeState.onRuntimeEvent!('s-bn', bridgeNoticeEvent('builtin-tool-denied', 'view_file'));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      {
        component: 'agy-bridge',
        sessionId: 's-bn',
        kind: 'builtin-tool-denied',
        tool: 'view_file',
      },
      expect.stringContaining('[agy-bridge] 桥车道通知：内置工具调用被权限系统拦下'),
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      'agent:stream-event',
      expect.objectContaining({
        type: 'bridge-notice',
        sessionId: 's-bn',
        projectPath: UNIT_PROJECT,
        data: { notice: 'builtin-tool-denied', toolName: 'view_file' },
      }),
    );
  });

  it('onRuntimeEvent 泵：非 bridge-notice 事件零日志', () => {
    runtimeState.onRuntimeEvent!('s-bn', { type: 'compaction', data: { compactedCount: 3 } });
    runtimeState.onRuntimeEvent!('s-bn', {
      type: 'bg-update',
      data: { childSessionId: 'child-1', status: 'completed' },
    });

    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });
});
