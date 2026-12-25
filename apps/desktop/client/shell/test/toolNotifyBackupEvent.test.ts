/**
 * C4.2 CR-9 / CR-10（toolNotify 事件面簿记）：
 * - CR-9：`backup:auto` union 成员的 projectPath 定型消费面——字段由外层 project-scoped
 *   cross 统一携带（发射点 backupScheduler notifyUI 已带）。本测试以「构造带 projectPath
 *   的合法 ToolEvent + 读取该字段」钉类型面（成员若被移出 cross，构造/读取即 TS 红），
 *   运行时 fan-out 保真为第二道。
 * - CR-10：notifyUI 内部 listener 抛错走 getLogger（不 console 直呼——绕过 pino 落盘）且
 *   不影响其余订阅者与 renderer 推送（旁路语义——mirror subscribeProjectSaved）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loggerWarn, send } = vi.hoisted(() => ({
  loggerWarn: vi.fn(),
  send: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ webContents: { send } }] },
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: loggerWarn, info: vi.fn(), error: vi.fn(), fatal: vi.fn() }),
}));

import {
  notifyUI,
  subscribeToolEventsInternal,
  type ToolEvent,
} from '@closure/shell-core/core/toolNotify';

describe('backup:auto 事件面（C4.2 CR-9 / CR-10）', () => {
  // send / loggerWarn 是文件级共享 mock——per-test 清计数（本文件两用例各自断言次数）。
  beforeEach(() => {
    send.mockClear();
    loggerWarn.mockClear();
  });

  it('CR-9：union 成员携带 projectPath（renderer 定型消费面）——类型面 + fan-out 保真双钉', () => {
    // 类型面钉：projectPath 在 project-scoped cross 上（构造处缺字段 / 成员移出 cross 即 TS 红）。
    const event: ToolEvent = {
      type: 'backup:auto',
      projectPath: 'C:/proj',
      status: 'committed',
      files: 3,
      tagged: true,
      reason: 'debounce',
    };
    const projectPath: string = event.projectPath;
    expect(projectPath).toBe('C:/proj');

    notifyUI(event);
    expect(send).toHaveBeenCalledWith('tool:event', event);
  });

  it('CR-10：内部 listener 抛错 → getLogger 记账（不 console.warn）且不阻断其余订阅者与 renderer 推送', () => {
    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const second = vi.fn();
    const unsubFirst = subscribeToolEventsInternal(() => {
      throw new Error('boom');
    });
    const unsubSecond = subscribeToolEventsInternal(second);
    try {
      expect(() =>
        notifyUI({
          type: 'backup:auto',
          projectPath: 'C:/p',
          status: 'failed',
          files: 0,
          tagged: false,
          reason: 'close',
          message: 'x',
        }),
      ).not.toThrow();
      expect(loggerWarn).toHaveBeenCalledTimes(1);
      expect(consoleSpy).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1); // 抛错 listener 不阻断后续订阅者
      expect(send).toHaveBeenCalledTimes(1); // renderer 推送不受影响
    } finally {
      unsubFirst();
      unsubSecond();
      consoleSpy.mockRestore();
    }
  });
});
