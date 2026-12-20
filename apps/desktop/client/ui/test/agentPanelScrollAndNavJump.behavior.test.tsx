import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { MotionProvider } from '../src/shared/components/motion';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';

function makeTurnMessages(turnCount: number, idPrefix = ''): AgentMessage[] {
  const out: AgentMessage[] = [];
  for (let i = 0; i < turnCount; i += 1) {
    out.push({
      id: `${idPrefix}u-${i}`,
      role: 'user',
      content: `第 ${i + 1} 轮作者指令`,
      createdAt: 1700000000 + i * 2,
    } as AgentMessage);
    out.push({
      id: `${idPrefix}a-${i}`,
      role: 'assistant',
      content: `第 ${i + 1} 轮助手回复正文内容`,
      createdAt: 1700000001 + i * 2,
    } as AgentMessage);
  }
  return out;
}

type ScrollRig = {
  el: HTMLElement;
  getScrollTop: () => number;
  setScrollTopValue: (v: number) => void;
  scrollTopSetter: ReturnType<typeof vi.fn>;
  scrollToSpy: ReturnType<typeof vi.fn>;
};

function installScrollRig(
  el: HTMLElement,
  opts: { scrollHeight: number; clientHeight: number; initialScrollTop: number },
): ScrollRig {
  let currentScrollTop = opts.initialScrollTop;
  const scrollTopSetter = vi.fn((val: number) => {
    currentScrollTop = Math.max(0, Math.min(opts.scrollHeight, val));
  });
  const scrollToSpy = vi.fn((arg?: ScrollToOptions | number, y?: number) => {
    const next = typeof arg === 'number' ? (y ?? arg) : (arg?.top ?? currentScrollTop);
    scrollTopSetter(next);
    el.dispatchEvent(new Event('scroll'));
  });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => opts.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => opts.clientHeight });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => currentScrollTop,
    set: (v: number) => scrollTopSetter(v),
  });
  Object.defineProperty(el, 'scrollTo', { configurable: true, value: scrollToSpy });
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top: 100,
      bottom: 100 + opts.clientHeight,
      left: 0,
      right: 800,
      width: 800,
      height: opts.clientHeight,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    }),
  });
  return {
    el,
    getScrollTop: () => currentScrollTop,
    setScrollTopValue: (v: number) => {
      currentScrollTop = v;
    },
    scrollTopSetter,
    scrollToSpy,
  };
}

async function flushFrames(ms = 60): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

function renderPanel(panelVisible = true) {
  return render(
    <FluentProvider theme={webLightTheme}>
      <MotionProvider>
        <AgentPanel panelVisible={panelVisible} />
      </MotionProvider>
    </FluentProvider>,
  );
}

describe('Dialogue return-to-bottom & conversation navigator jump', () => {
  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'p-scroll',
        name: 'ScrollTest',
        path: 'C:/books/scroll-test',
        type: 'novel',
      } as never,
      projectWritingRulesByPath: {},
      agentSessionId: 'sess-scroll-1',
      agentSessions: [{ id: 'sess-scroll-1', title: '长对话', updatedAt: 1700000100 } as never],
      agentMessages: makeTurnMessages(5),
      activeSessionRunning: false,
      agentError: null,
      agentExpanded: true,
      agentPanelOpen: true,
      agentViewReadonly: false,
      agentRunStates: {},
      pendingQuestionsBySession: {},
      modelFallbackNotices: {},
      modelSelectionNotices: {},
      bridgeNoticesBySession: {},
      runOutcomeBySession: {},
      modelRetryBySession: {},
      runtimeIncidentCards: [],
      diRuns: [],
      loadAgentSessions: vi.fn(),
      loadAgentSkills: vi.fn(async () => {}),
      loadAgentBgTasks: vi.fn(async () => {}),
      loadInterruptedWork: vi.fn(async () => {}),
      loadLeaderPersonaSettings: vi.fn(async () => {}),
      diLoadRuns: vi.fn(async () => {}),
      diLoadReadingSessions: vi.fn(async () => {}),
      sendAgentMessage: vi.fn(async () => true),
      truncateAgentMessages: vi.fn(async () => ({ ok: true })),
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete document.documentElement.dataset.motion;
  });

  it('preserves scrolled-up position when returning from workbench sub-tabs (方法论 / 草案) and settles to bottom when pinned', async () => {
    renderPanel(true);
    const container = document.querySelector('.agent-messages') as HTMLElement;
    const rig = installScrollRig(container, {
      scrollHeight: 4800,
      clientHeight: 500,
      initialScrollTop: 4300,
    });
    // Initially pinned at bottom: returning from 方法论 must settle to bottom (4800).
    container.dispatchEvent(new Event('scroll'));
    fireEvent.click(screen.getByRole('tab', { name: '方法论' }));
    rig.setScrollTopValue(0);
    rig.scrollTopSetter.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: '对话' }));
    await flushFrames();
    expect(rig.getScrollTop()).toBe(4800);

    // Author manually scrolls far up before switching away.
    fireEvent.wheel(container, { deltaY: -300 });
    rig.setScrollTopValue(200);
    container.dispatchEvent(new Event('scroll'));

    // Switch away to 草案 (simulates display:none resetting scrollTop -> 0).
    fireEvent.click(screen.getByRole('tab', { name: '草案' }));
    rig.setScrollTopValue(0);
    rig.scrollTopSetter.mockClear();

    // Return to 对话 -> must restore saved position (200), neither jumping to 0 nor yanking to 4800.
    fireEvent.click(screen.getByRole('tab', { name: '对话' }));
    await flushFrames();
    expect(rig.getScrollTop()).toBe(200);

    // Incoming assistant output while unpinned must NOT yank back down.
    rig.scrollTopSetter.mockClear();
    act(() => {
      useAppStore.setState({
        agentMessages: [
          ...useAppStore.getState().agentMessages,
          {
            id: 'a-after-return',
            role: 'assistant',
            content: '新回复到达',
            createdAt: 1700000999,
          } as AgentMessage,
        ],
      });
    });
    await flushFrames();
    expect(rig.scrollTopSetter).not.toHaveBeenCalled();
    expect(document.querySelector('.agent-new-content-pill')).not.toBeNull();
  });

  it('preserves scrolled-up position on top-level page switches (panelVisible false->true & agentExpanded false->true) and settles to bottom when pinned', async () => {
    const view = renderPanel(true);
    const container = document.querySelector('.agent-messages') as HTMLElement;
    const rig = installScrollRig(container, {
      scrollHeight: 5200,
      clientHeight: 500,
      initialScrollTop: 4700,
    });
    container.dispatchEvent(new Event('scroll'));

    // 1) Pinned at bottom -> workbench hidden resets scrollTop to 0 -> re-shown settles to bottom.
    view.rerender(
      <FluentProvider theme={webLightTheme}>
        <MotionProvider>
          <AgentPanel panelVisible={false} />
        </MotionProvider>
      </FluentProvider>,
    );
    rig.setScrollTopValue(0);
    rig.scrollTopSetter.mockClear();

    view.rerender(
      <FluentProvider theme={webLightTheme}>
        <MotionProvider>
          <AgentPanel panelVisible={true} />
        </MotionProvider>
      </FluentProvider>,
    );
    await flushFrames();
    expect(rig.getScrollTop()).toBe(5200);

    // 2) Manually scrolled up before collapsing -> preserves exact position on reopen.
    fireEvent.wheel(container, { deltaY: -300 });
    rig.setScrollTopValue(150);
    container.dispatchEvent(new Event('scroll'));

    view.rerender(
      <FluentProvider theme={webLightTheme}>
        <MotionProvider>
          <AgentPanel panelVisible={false} />
        </MotionProvider>
      </FluentProvider>,
    );
    rig.setScrollTopValue(0);
    rig.scrollTopSetter.mockClear();

    view.rerender(
      <FluentProvider theme={webLightTheme}>
        <MotionProvider>
          <AgentPanel panelVisible={true} />
        </MotionProvider>
      </FluentProvider>,
    );
    await flushFrames();
    expect(rig.getScrollTop()).toBe(150);

    // 3) Full-screen workbench -> left-sidebar page (agentExpanded: false, scrolled up to 120) -> back to full-screen workbench (agentExpanded: true) preserves 120.
    act(() => {
      useAppStore.setState({ agentExpanded: false });
    });
    rig.setScrollTopValue(120);
    container.dispatchEvent(new Event('scroll'));
    rig.scrollTopSetter.mockClear();

    act(() => {
      useAppStore.setState({ agentExpanded: true });
    });
    await flushFrames();
    expect(rig.getScrollTop()).toBe(120);
  });

  it('jumps to a mounted turn when clicking a scrubber dot, unpins sticky bottom, and never snaps back down on new content', async () => {
    renderPanel(true);
    const container = document.querySelector('.agent-messages') as HTMLElement;
    const rig = installScrollRig(container, {
      scrollHeight: 4800,
      clientHeight: 500,
      initialScrollTop: 4300,
    });
    const targetNode = container.querySelector('[data-turn-msg-id="u-1"]') as HTMLElement;
    expect(targetNode).not.toBeNull();
    Object.defineProperty(targetNode, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        top: -2900,
        bottom: -2820,
        left: 0,
        right: 760,
        width: 760,
        height: 80,
        x: 0,
        y: -2900,
        toJSON: () => ({}),
      }),
    });

    const btn = screen.getByTestId('agent-turn-scrubber-btn-u-1');
    fireEvent.click(btn);
    // Expected targetTop = 4300 + (-2900 - 100) - 12 = 1288
    expect(rig.getScrollTop()).toBe(1288);
    expect(btn.closest('.agent-turn-scrubber-slot')).toHaveClass('is-active');

    // Subsequent assistant message must NOT snap scrollTop back to 4800.
    rig.scrollTopSetter.mockClear();
    act(() => {
      useAppStore.setState({
        agentMessages: [
          ...useAppStore.getState().agentMessages,
          {
            id: 'a-no-snap',
            role: 'assistant',
            content: '不拉回底部',
            createdAt: 1700001000,
          } as AgentMessage,
        ],
      });
    });
    await flushFrames();
    expect(rig.scrollTopSetter).not.toHaveBeenCalled();
    expect(rig.getScrollTop()).toBe(1288);
  });

  it('jumps accurately to an OFF-SCREEN VIRTUALIZED turn (>= 40 blocks) and mounts it without snapping back to bottom', async () => {
    // 30 turns = 60 VirtualList blocks (exceeds threshold=40).
    useAppStore.setState({ agentMessages: makeTurnMessages(30) });

    // Trigger VirtualList virtualization by providing non-zero viewport height during mount.
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList?.contains('agent-messages')) {
        return {
          top: 0,
          bottom: 500,
          left: 0,
          right: 800,
          width: 800,
          height: 500,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetRect.call(this);
    });

    renderPanel(true);
    const container = document.querySelector('.agent-messages') as HTMLElement;
    let currentScrollTop = 8400;
    const scrollToSpy = vi.fn((arg?: ScrollToOptions | number, y?: number) => {
      const next = typeof arg === 'number' ? (y ?? arg) : (arg?.top ?? currentScrollTop);
      currentScrollTop = Math.max(0, next);
      container.dispatchEvent(new Event('scroll'));
    });
    Object.defineProperty(container, 'scrollHeight', { configurable: true, get: () => 9000 });
    Object.defineProperty(container, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      get: () => currentScrollTop,
      set: (v: number) => {
        currentScrollTop = Math.max(0, v);
      },
    });
    Object.defineProperty(container, 'scrollTo', { configurable: true, value: scrollToSpy });

    // Trigger ResizeObserver / scroll sync so VirtualList switches into virtualized window near bottom.
    act(() => {
      container.dispatchEvent(new Event('scroll'));
    });
    await flushFrames(80);

    // Confirm u-1 is genuinely virtualized off-screen before clicking!
    expect(container.querySelector('[data-turn-msg-id="u-1"]')).toBeNull();

    // Click scrubber dot for off-screen turn u-1.
    fireEvent.click(screen.getByTestId('agent-turn-scrubber-btn-u-1'));
    await flushFrames(120);

    // Scroll position jumped upward near top and u-1 is now mounted in DOM!
    expect(currentScrollTop).toBeLessThan(2000);
    expect(container.querySelector('[data-turn-msg-id="u-1"]')).not.toBeNull();

    // Streaming update afterwards must NOT snap back to bottom!
    const jumpedPos = currentScrollTop;
    act(() => {
      useAppStore.setState({
        agentMessages: [
          ...useAppStore.getState().agentMessages,
          {
            id: 'a-stream-tail',
            role: 'assistant',
            content: '后台续流',
            streaming: true,
            createdAt: 1700002000,
          } as AgentMessage,
        ],
      });
    });
    await flushFrames(80);
    expect(currentScrollTop).toBe(jumpedPos);
  });

  it('handles special characters in turn message IDs safely without CSS selector errors', () => {
    const specialId = 'msg:user/1.0"quoted\'[0]';
    useAppStore.setState({
      agentMessages: [
        { id: specialId, role: 'user', content: '特殊标识测试', createdAt: 1700000010 },
        { id: 'a-special', role: 'assistant', content: '收到', createdAt: 1700000011 },
      ] as AgentMessage[],
    });
    renderPanel(true);
    const scrollIntoViewSpy = vi.fn();
    const targetNode = document.querySelector('.agent-msg-user') as HTMLElement;
    expect(targetNode?.dataset.turnMsgId).toBe(specialId);
    targetNode.scrollIntoView = scrollIntoViewSpy;

    expect(() => {
      fireEvent.click(screen.getByTestId(`agent-turn-scrubber-btn-${specialId}`));
    }).not.toThrow();
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
  });
});
