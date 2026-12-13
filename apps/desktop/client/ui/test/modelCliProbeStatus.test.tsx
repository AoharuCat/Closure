import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useToolEvents } from '../src/shared/hooks/useToolEvents';
import { useToastStore } from '../src/shared/store/toastStore';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: (locale: string) => ({
    t: (key: string) => key,
    tArray: () => [],
    ready: true,
  }),
  // 带变量的 translate：把插值实参编码进文本，断言 {keyName} 确实传给了翻译层。
  translate: (locale: string, key: string, vars?: Record<string, string | number>) =>
    vars && Object.keys(vars).length > 0 ? `${key}|${JSON.stringify(vars)}` : key,
  detectSystemLocale: () => 'zh-CN',
  availableLocales: ['zh-CN', 'en-US'],
}));

/** useToolEvents 挂载壳：把 onToolEvent 注册的 callback 捕出来手工派发事件。 */
let dispatchToolEvent: ((event: { type: string; [key: string]: unknown }) => void) | null = null;

function ToolEventsHarness() {
  useToolEvents();
  return null;
}

beforeEach(() => {
  useToastStore.setState({ toasts: [] });
  dispatchToolEvent = null;
  (window as unknown as { closureDesktop: unknown }).closureDesktop = {
    agent: {
      onToolEvent: vi.fn((cb: (event: { type: string }) => void) => {
        dispatchToolEvent = cb;
        return () => {};
      }),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useToastStore.setState({ toasts: [] });
});

describe('retired probe notifications do not masquerade as authentication facts', () => {
  it('ignores the retired machine-level authentication push, including old multi-key payloads', () => {
    render(<ToolEventsHarness />);
    expect(dispatchToolEvent).not.toBeNull();
    act(() =>
      dispatchToolEvent!({
        type: 'cli:auth-dead',
        keys: [
          { keyId: 'old-a', keyName: 'Old A' },
          { keyId: 'old-b', keyName: 'Old B' },
        ],
      }),
    );
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
  it('retains the unrelated text-agent fallback warning and duration', () => {
    render(<ToolEventsHarness />);
    act(() => dispatchToolEvent!({ type: 'cli:text-agent-fallback' }));
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({
        level: 'warning',
        message: 'notifications.cliTextAgentFallback',
        duration: 15_000,
      }),
    ]);
  });
});
