import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';

function msg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000, ...partial } as AgentMessage;
}

function makeMessages(count = 6): AgentMessage[] {
  const out: AgentMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(msg({ id: `u-${i}`, role: 'user', content: `提问 ${i}` }));
    out.push(msg({ id: `a-${i}`, role: 'assistant', content: `回复 ${i}` }));
  }
  return out;
}

interface DynamicScrollRig {
  el: HTMLElement;
  setGeometry: (scrollHeight: number, clientHeight: number, scrollTop?: number) => void;
  getScrollTop: () => number;
  scrollTopSetter: ReturnType<typeof vi.fn>;
}

function attachDynamicRig(
  el: HTMLElement,
  initial: { scrollHeight: number; clientHeight: number; scrollTop: number },
): DynamicScrollRig {
  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;
  let scrollTop = initial.scrollTop;
  const scrollTopSetter = vi.fn((val: number) => {
    scrollTop = Math.max(0, Math.min(scrollHeight, val));
  });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => clientHeight });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => scrollTopSetter(v),
  });
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top: 100,
      bottom: 100 + clientHeight,
      left: 0,
      right: 800,
      width: 800,
      height: clientHeight,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    }),
  });
  return {
    el,
    setGeometry: (sh, ch, st) => {
      scrollHeight = sh;
      clientHeight = ch;
      if (st !== undefined) scrollTop = st;
    },
    getScrollTop: () => scrollTop,
    scrollTopSetter,
  };
}

async function flushFrames(ms = 120): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

let scrollIntoView: ReturnType<typeof vi.fn>;
let originalScrollIntoView: unknown;

beforeEach(() => {
  scrollIntoView = vi.fn();
  originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  (HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView =
    scrollIntoView;
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    activeSessionRunning: false,
    agentRunStates: {},
    agentSessionId: 'sess-return-1',
    sendAgentMessage: vi.fn(),
    truncateAgentMessages: vi.fn(),
    pendingQuestionsBySession: {},
  } as never);
});

afterEach(() => {
  cleanup();
  (HTMLElement.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView =
    originalScrollIntoView;
  vi.restoreAllMocks();
});

describe('AgentMessages return-to-chat scroll preservation & settle', () => {
  it('settles firmly to bottom on return even with delayed display:none->flex layout and synthetic intermediate scroll events', async () => {
    const messages = makeMessages();
    const { rerender } = render(
      <AgentMessages messages={messages} loading={false} error={null} active />,
    );
    const el = document.querySelector('.agent-messages') as HTMLElement;
    const rig = attachDynamicRig(el, { scrollHeight: 4800, clientHeight: 500, scrollTop: 4300 });
    await flushFrames(60);
    el.dispatchEvent(new Event('scroll'));

    // Hide surface (Chromium collapses layout and resets scrollTop to 0).
    rerender(<AgentMessages messages={messages} loading={false} error={null} active={false} />);
    rig.setGeometry(0, 0, 0);
    el.dispatchEvent(new Event('scroll'));

    // Re-show surface while layout is still 0x0 on frame 0.
    rerender(<AgentMessages messages={messages} loading={false} error={null} active />);

    // Next ticks: layout partially appears with synthetic scroll event resetting to 0, then expands to full height.
    await act(async () => {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    });
    rig.setGeometry(2200, 500, 0);
    el.dispatchEvent(new Event('scroll'));
    await act(async () => {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    });
    rig.setGeometry(5400, 500, 0);
    el.dispatchEvent(new Event('scroll'));
    await flushFrames(120);

    expect(rig.getScrollTop()).toBe(5400);
  });

  it('restores exact scrolled-up position when returning after display:none collapses scrollTop and ignores zero-layout scroll events', async () => {
    const messages = makeMessages();
    const { rerender } = render(
      <AgentMessages messages={messages} loading={false} error={null} active />,
    );
    const el = document.querySelector('.agent-messages') as HTMLElement;
    const rig = attachDynamicRig(el, { scrollHeight: 4800, clientHeight: 500, scrollTop: 1200 });
    await flushFrames(60);

    // Author scrolls to middle position (1200) after initial mount settles to bottom.
    rig.setGeometry(4800, 500, 1200);
    fireEvent.wheel(el, { deltaY: -400 });
    el.dispatchEvent(new Event('scroll'));

    // Switch away to 草案 (layout collapses to 0 and emits synthetic scrollTop=0).
    rerender(<AgentMessages messages={messages} loading={false} error={null} active={false} />);
    rig.setGeometry(0, 0, 0);
    el.dispatchEvent(new Event('scroll'));

    // Return to 对话 with delayed layout restoration.
    rerender(<AgentMessages messages={messages} loading={false} error={null} active />);
    await act(async () => {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    });
    rig.setGeometry(4800, 500, 0);
    el.dispatchEvent(new Event('scroll'));
    await flushFrames(120);

    expect(rig.getScrollTop()).toBe(1200);
    expect(document.querySelector('.agent-new-content-pill')).toBeNull();
  });

  it('shows unread hint pill without yanking scroll when new message arrives while unpinned, and scrolls to bottom on pill click or user send', async () => {
    const messages = makeMessages();
    const { rerender } = render(
      <AgentMessages messages={messages} loading={false} error={null} active />,
    );
    const el = document.querySelector('.agent-messages') as HTMLElement;
    const rig = attachDynamicRig(el, { scrollHeight: 4800, clientHeight: 500, scrollTop: 1500 });
    await flushFrames(60);

    // Author scrolls up to 1500 after initial mount settles, then switches away to 草案.
    rig.setGeometry(4800, 500, 1500);
    fireEvent.wheel(el, { deltaY: -300 });
    el.dispatchEvent(new Event('scroll'));
    rerender(<AgentMessages messages={messages} loading={false} error={null} active={false} />);
    rig.setGeometry(0, 0, 0);

    // New assistant message arrives while user is viewing 草案.
    const withAssistant = [
      ...messages,
      msg({ id: 'a-bg', role: 'assistant', content: '后台回复' }),
    ];
    rerender(
      <AgentMessages messages={withAssistant} loading={false} error={null} active={false} />,
    );

    // Return to 对话 -> keeps scrollTop 1500 and displays unread hint pill.
    rig.setGeometry(5000, 500, 0);
    rerender(<AgentMessages messages={withAssistant} loading={false} error={null} active />);
    await flushFrames(120);

    expect(rig.getScrollTop()).toBe(1500);
    const pill = document.querySelector('.agent-new-content-pill') as HTMLButtonElement;
    expect(pill).not.toBeNull();

    // Clicking the unread pill settles to bottom and clears pill.
    fireEvent.click(pill);
    await flushFrames(80);
    expect(rig.getScrollTop()).toBe(5000);
    expect(document.querySelector('.agent-new-content-pill')).toBeNull();

    // Scrolling up again and sending a new author message forces scroll to bottom.
    rig.setGeometry(5200, 500, 1000);
    fireEvent.wheel(el, { deltaY: -300 });
    el.dispatchEvent(new Event('scroll'));
    const baseline = scrollIntoView.mock.calls.length;
    rerender(
      <AgentMessages
        messages={[...withAssistant, msg({ id: 'u-send', role: 'user', content: '新指令' })]}
        loading={false}
        error={null}
        active
      />,
    );
    expect(scrollIntoView.mock.calls.length).toBe(baseline + 1);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'smooth' });
  });

  it('restores anchor message offset when earlier message height shifts while away on another tab', async () => {
    const messages = makeMessages();
    const { rerender } = render(
      <AgentMessages messages={messages} loading={false} error={null} active />,
    );
    const el = document.querySelector('.agent-messages') as HTMLElement;
    let currentScrollTop = 1000;
    let anchorDocTop = 1150;
    const anchorNode = el.querySelector('[data-turn-msg-id="u-2"]') as HTMLElement;
    expect(anchorNode).not.toBeNull();
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 5000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => currentScrollTop,
      set: (v: number) => {
        currentScrollTop = Math.max(0, Math.min(4500, v));
      },
    });
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        top: 100,
        bottom: 600,
        left: 0,
        right: 800,
        width: 800,
        height: 500,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      }),
    });
    Object.defineProperty(anchorNode, 'getBoundingClientRect', {
      configurable: true,
      value: () => {
        const top = 100 + (anchorDocTop - currentScrollTop);
        return {
          top,
          bottom: top + 80,
          left: 0,
          right: 760,
          width: 760,
          height: 80,
          x: 0,
          y: top,
          toJSON: () => ({}),
        };
      },
    });

    await flushFrames(60);
    // Author scrolls to 1000 where anchor u-2 sits at offset 150px below container top (1150 - 1000 = 150).
    currentScrollTop = 1000;
    fireEvent.wheel(el, { deltaY: -300 });
    el.dispatchEvent(new Event('scroll'));

    // Switch away; earlier content grows by 120px so anchor shifts to docTop 1270, scrollTop resets to 0.
    rerender(<AgentMessages messages={messages} loading={false} error={null} active={false} />);
    anchorDocTop = 1270;
    currentScrollTop = 0;

    // Return to 对话 -> adjusts scrollTop from 1000 to 1120 so u-2 remains at offset 150px.
    rerender(<AgentMessages messages={messages} loading={false} error={null} active />);
    await flushFrames(120);
    expect(currentScrollTop).toBe(1120);
  });

  it('still defaults to bottom when switching to another session even if previous session was scrolled up', async () => {
    const messages = makeMessages();
    const { rerender } = render(
      <AgentMessages messages={messages} loading={false} error={null} active />,
    );
    const el = document.querySelector('.agent-messages') as HTMLElement;
    const rig = attachDynamicRig(el, { scrollHeight: 4800, clientHeight: 500, scrollTop: 900 });
    await flushFrames(60);

    // Scrolled up in session 1.
    fireEvent.wheel(el, { deltaY: -300 });
    el.dispatchEvent(new Event('scroll'));

    // Switch to session 2 -> must jump to bottom (4800).
    act(() => {
      useAppStore.setState({ agentSessionId: 'sess-return-2' } as never);
      rerender(<AgentMessages messages={makeMessages(4)} loading={false} error={null} active />);
    });
    await flushFrames(80);
    expect(rig.getScrollTop()).toBe(4800);
  });

  it('allows real user wheel interaction to cancel an in-flight restore task immediately', async () => {
    const messages = makeMessages();
    const { rerender } = render(
      <AgentMessages messages={messages} loading={false} error={null} active />,
    );
    const el = document.querySelector('.agent-messages') as HTMLElement;
    const rig = attachDynamicRig(el, { scrollHeight: 4800, clientHeight: 500, scrollTop: 1400 });
    await flushFrames(60);
    el.dispatchEvent(new Event('scroll'));

    rerender(<AgentMessages messages={messages} loading={false} error={null} active={false} />);
    rig.setGeometry(0, 0, 0);

    // Start returning while layout is still 0x0.
    rerender(<AgentMessages messages={messages} loading={false} error={null} active />);
    rig.setGeometry(4800, 500, 2600);
    // User immediately wheels to 2600 -> cancels restore task; must stay at 2600.
    fireEvent.wheel(el, { deltaY: 200 });
    el.dispatchEvent(new Event('scroll'));
    await flushFrames(120);

    expect(rig.getScrollTop()).toBe(2600);
  });
});
