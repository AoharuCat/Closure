import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { useAppStore } from '../src/shared/store/appStore';

// ─────────────────────────────────────────────────────────────────────────────
// F4（fluent2 §7.7 / design.md）：AgentInput Enter 发送的 composition 安全守卫。
//
// 旧 bug（implementation-map「R5 and current-source invariants」）：handleKeyDown
// 只查 shift——中文输入法组字期按 Enter（确认候选词/翻页）被当成发送，半截拼音
// 直接飞出去。修复 = F1 Composer 同款守卫语义（active composition ref /
// nativeEvent.isComposing / keyCode 229 / 修饰键 / key repeat 任一命中放行原生
// 行为不发送）。本文件锁行为：组字期 Enter 不发送；组字结束后的 Enter 正常发送。
// ─────────────────────────────────────────────────────────────────────────────

const sendAgentMessage = vi.fn(async () => true);

function seedStore(overrides: Record<string, unknown> = {}) {
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'Cold City', path: 'I:/echo/project', type: 'novel' },
  } as any);
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: 'session-1',
    activeSessionRunning: false,
    agentRunStates: {},
    agentError: null,
    chapters: [],
    openFiles: [],
    pendingAttachments: [],
    attachmentUploadStates: {},
    pendingToolConfirmBySession: {},
    pendingPassageResolveBySession: {},
    pendingQuestionsBySession: {},
    sendAgentMessage,
    ...overrides,
  } as any);
}

function textarea(): HTMLTextAreaElement {
  return screen.getByPlaceholderText(/Ask Closure/) as HTMLTextAreaElement;
}

/** dispatches a keydown with composition-shaped native event fields. */
function keyDown(
  el: HTMLElement,
  init: {
    key?: string;
    isComposing?: boolean;
    keyCode?: number;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    repeat?: boolean;
  } = {},
) {
  const { key = 'Enter', isComposing, keyCode, shiftKey, ctrlKey, repeat } = init;
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    shiftKey: shiftKey ?? false,
    ctrlKey: ctrlKey ?? false,
    altKey: false,
    metaKey: false,
    repeat: repeat ?? false,
  });
  // nativeEvent fields React reads for the guard: isComposing + legacy keyCode 229.
  Object.defineProperties(event, {
    isComposing: { value: isComposing ?? false },
    keyCode: { value: keyCode ?? 13 },
  });
  el.dispatchEvent(event);
}

describe('AgentInput Enter IME guard (F4 fluent2 §7.7)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sendAgentMessage.mockClear();
    localStorage.clear();
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
  });

  afterEach(() => {
    cleanup();
  });

  it('plain Enter sends the trimmed draft', async () => {
    seedStore();
    render(<AgentInput />);
    await userEvent.type(textarea(), '写第一章');
    sendAgentMessage.mockClear();

    keyDown(textarea());
    await vi.waitFor(() => {
      expect(sendAgentMessage).toHaveBeenCalledWith('写第一章');
    });
  });

  it('Enter during an active composition does NOT send (compositionStart/End pair)', async () => {
    seedStore();
    render(<AgentInput />);
    await userEvent.type(textarea(), '写');
    // IME 组字开始（用户开始输入拼音组合；bubbles 到 React 根委托监听）
    textarea().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    await userEvent.type(textarea(), 'di');
    // 组字期按 Enter（确认候选）——不得发送半截内容
    keyDown(textarea());
    expect(sendAgentMessage).not.toHaveBeenCalled();
    // 组字结束（候选词已上屏），后续 Enter 恢复正常发送语义
    textarea().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    keyDown(textarea());
    await vi.waitFor(() => {
      expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('blur resets the composition latch (stuck composing flag cannot disable send)', async () => {
    seedStore();
    render(<AgentInput />);
    await userEvent.type(textarea(), '写');
    textarea().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    // 组字未结束就 blur（点击别处）——F1 Composer 契约：blur 复位 composing。
    // React onBlur 走 focusout 根委托（blur 本身不冒泡）。
    textarea().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    keyDown(textarea());
    await vi.waitFor(() => {
      expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('Enter with native isComposing / keyCode 229 does NOT send (Safari fallback observation)', async () => {
    seedStore();
    render(<AgentInput />);
    await userEvent.type(textarea(), '你好');
    sendAgentMessage.mockClear();

    keyDown(textarea(), { isComposing: true });
    keyDown(textarea(), { keyCode: 229 });
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(textarea().value).toBe('你好');
  });

  it('modified / repeated Enter never sends (newline and hold-to-repeat stay native)', async () => {
    seedStore();
    render(<AgentInput />);
    await userEvent.type(textarea(), '你好');
    sendAgentMessage.mockClear();

    keyDown(textarea(), { shiftKey: true });
    keyDown(textarea(), { ctrlKey: true });
    keyDown(textarea(), { repeat: true });
    expect(sendAgentMessage).not.toHaveBeenCalled();
  });

  it('empty / whitespace draft never sends (no empty sends)', async () => {
    seedStore();
    render(<AgentInput />);
    keyDown(textarea());
    await userEvent.type(textarea(), '   ');
    keyDown(textarea());
    expect(sendAgentMessage).not.toHaveBeenCalled();
  });
});
