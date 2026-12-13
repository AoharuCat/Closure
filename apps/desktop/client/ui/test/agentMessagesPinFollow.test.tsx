/**
 * F-504 复查（dogfood R5 真机五问循环）：贴底跟随重做为 pin/unpin 意图状态机。
 *
 * 真机实录：五问循环期间每 ~40s 追加一段（流式正文/工具卡/新提问卡），视图不跟随。
 * 旧机制两根因（file:line 见任务台账）：
 * ①位置制判定——effect 运行时「离底 > 阈值」一律当用户上滚；工具卡/提问触发的助手
 *   消息等大卡挂载把 scrollHeight 顶过阈值后，下一次检查误判，跟随永久关死。
 * ②触发面漏原地增长——toolResults 并入同一条消息（messages.length 不变）、通知条/
 *   链卡挂载等 scrollHeight 变化根本不进旧依赖（messages.length / streamingCursor
 *   不变），effect 不跑。
 * 新语义（用户拍板）：新内容追加默认跟随到底部；仅用户明显主动上滚读历史时让位。
 * pin 态以容器 scroll 事件为单源：离底 ≤160px → pinned；> 160px → unpinned；内容
 * 追加只增 scrollHeight、不动 scrollTop、不发 scroll 事件——结构性不误伤 pin 态。
 * 强制滚底两场景（用户发送/提问卡挂载）与会话切换执行时重置 pinned=true。
 *
 * jsdom 无布局——容器 scrollHeight/clientHeight/scrollTop 用 defineProperty 装
 * 定值 getter + spy setter（mirror agentMessagesSessionScroll.test.tsx 形态）；
 * pin 状态机经手动 dispatchEvent(new Event('scroll')) 驱动。
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { useAppStore } from '../src/shared/store/appStore';
import type { ModelFallbackNotice } from '../src/shared/store/agentEvents';
import type { AgentMessage } from '../src/shared/store/agentSlice';

let scrollIntoView: ReturnType<typeof vi.fn>;
let originalScrollIntoView: unknown;

function msg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000, ...partial } as AgentMessage;
}

function baseMessages(): AgentMessage[] {
  return [
    msg({ id: 'u1', role: 'user', content: '开场' }),
    msg({ id: 'a1', role: 'assistant', content: '回复' }),
  ];
}

/**
 * 在滚动容器上装几何 mock：scrollHeight 5000 / clientHeight 400（定值）、scrollTop
 * 定值 getter + spy setter。离底距离 = 4600 - scrollTop。可重复调用重定义（re-pin
 * 场景模拟滚动位置变化）。
 */
function installGeometry(setScrollTop: (v: number) => void, scrollTop: number): HTMLElement {
  const el = document.querySelector('.agent-messages') as HTMLElement;
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 5000 });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: setScrollTop,
  });
  return el;
}

const atBottomScrollTop = 4600; // 离底 0
const farScrollTop = 0; // 离底 4600

beforeEach(() => {
  scrollIntoView = vi.fn();
  // setup.ts 在 HTMLElement.prototype 装了 no-op scrollIntoView（jsdom 未实现）——mock
  // 必须盖在同一层，afterEach 还原（mirror agentMessagesForceScroll.test.tsx）。
  originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  (HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView =
    scrollIntoView;
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    activeSessionRunning: false,
    agentRunStates: {},
    agentSessionId: 'session-1',
    sendAgentMessage: vi.fn(),
    truncateAgentMessages: vi.fn(),
    pendingQuestionsBySession: {},
  } as any);
});

afterEach(() => {
  cleanup();
  (HTMLElement.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView =
    originalScrollIntoView;
  vi.restoreAllMocks();
});

describe('F-504 pin/unpin 贴底跟随：追加默认跟随（pinned）', () => {
  it('pinned 初态：同会话追加 assistant 消息 → scrollTop 落到 scrollHeight', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    installGeometry(setScrollTop, atBottomScrollTop);
    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).toHaveBeenCalledWith(5000);
  });

  it('流式原地增长（同一条消息 content 增长、条数不变）→ 跟随', () => {
    const streaming = () => [
      msg({ id: 'u1', role: 'user', content: '开场' }),
      msg({ id: 'a1', role: 'assistant', content: 'abc', streaming: true }),
    ];
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={streaming()} loading={false} error={null} />,
    );
    installGeometry(setScrollTop, atBottomScrollTop);
    rerender(
      <AgentMessages
        messages={[
          msg({ id: 'u1', role: 'user', content: '开场' }),
          msg({ id: 'a1', role: 'assistant', content: 'abc 追加的流式正文', streaming: true }),
        ]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).toHaveBeenCalledWith(5000);
  });

  it('工具卡原地并入（既有消息追加 toolResults、条数不变）→ 跟随（旧机制零触发的形态）', () => {
    const withToolResults = (results: AgentMessage['toolResults']): AgentMessage[] => [
      msg({ id: 'u1', role: 'user', content: '开场' }),
      {
        ...msg({ id: 'a1', role: 'assistant', content: '好的' }),
        toolCalls: [{ id: 'tc1', name: 'scene_graph_update', input: {} }],
        toolResults: results,
      },
    ];
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={withToolResults([])} loading={false} error={null} />,
    );
    installGeometry(setScrollTop, atBottomScrollTop);
    rerender(
      <AgentMessages
        messages={withToolResults([
          { toolCallId: 'tc1', toolName: 'scene_graph_update', output: 'ok' },
        ])}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).toHaveBeenCalledWith(5000);
  });

  it('通知条挂载（modelFallbackNotices 0→1，不在 messages 里）→ 跟随', () => {
    const notice: ModelFallbackNotice = {
      id: 'n1',
      from: { keyId: 'k1', modelId: 'm-a' },
      to: { keyId: 'k1', modelId: 'm-b' },
      reason: 'quota: 429',
      attempt: 1,
      at: 1,
    };
    const setScrollTop = vi.fn();
    render(<AgentMessages messages={baseMessages()} loading={false} error={null} />);
    installGeometry(setScrollTop, atBottomScrollTop);
    act(() => {
      useAppStore.setState({ modelFallbackNotices: { 'session-1': [notice] } } as any);
    });
    expect(setScrollTop).toHaveBeenCalledWith(5000);
  });
});

describe('F-504 pin/unpin 贴底跟随：上滚让位与滚回重钉', () => {
  it('用户上滚让位：离底超阈的 scroll 事件 → unpinned，此后追加不跟随', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    const el = installGeometry(setScrollTop, farScrollTop);
    el.dispatchEvent(new Event('scroll'));
    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).not.toHaveBeenCalled();
  });

  it('滚回底部 re-pin：离底归零的 scroll 事件后，追加恢复跟随', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    const el = installGeometry(setScrollTop, farScrollTop);
    el.dispatchEvent(new Event('scroll')); // unpinned
    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).not.toHaveBeenCalled();

    installGeometry(setScrollTop, atBottomScrollTop);
    el.dispatchEvent(new Event('scroll')); // 滚回底部 → re-pinned
    rerender(
      <AgentMessages
        messages={[
          ...baseMessages(),
          msg({ id: 'a2', role: 'assistant', content: '续写' }),
          msg({ id: 'a3', role: 'assistant', content: '再续' }),
        ]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).toHaveBeenCalledWith(5000);
  });

  it('判定带边界：离底恰 160px（带内）→ pinned，追加跟随', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    // 5000 - scrollTop - 400 = 160 → scrollTop = 4440。
    const el = installGeometry(setScrollTop, 4440);
    el.dispatchEvent(new Event('scroll'));
    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).toHaveBeenCalledWith(5000);
  });

  it('判定带边界：离底 161px（超带）→ unpinned，追加不跟随', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    // 5000 - scrollTop - 400 = 161 → scrollTop = 4439。
    const el = installGeometry(setScrollTop, 4439);
    el.dispatchEvent(new Event('scroll'));
    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).not.toHaveBeenCalled();
  });
});

describe('F-504 pin/unpin 贴底跟随：强制滚底与会话切换重置 pin', () => {
  it('强制滚底重置 pin：上滚让位后发送消息（强制滚底）→ 后续 assistant 追加恢复跟随', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    const el = installGeometry(setScrollTop, farScrollTop);
    el.dispatchEvent(new Event('scroll')); // unpinned
    const baseline = scrollIntoView.mock.calls.length;

    const withUserSend = [...baseMessages(), msg({ id: 'u2', role: 'user', content: '下一句' })];
    rerender(<AgentMessages messages={withUserSend} loading={false} error={null} />);
    // 强制通道滚底（smooth），无视 unpinned。
    expect(scrollIntoView.mock.calls.length).toBe(baseline + 1);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'smooth' });

    // 强制场景重置了 pinned → 后续 assistant 追加恢复贴底跟随。
    rerender(
      <AgentMessages
        messages={[...withUserSend, msg({ id: 'a2', role: 'assistant', content: '回复' })]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).toHaveBeenCalledWith(5000);
  });

  it('提问卡挂载（强制滚底）重置 pin：后续 assistant 追加恢复跟随', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    const el = installGeometry(setScrollTop, farScrollTop);
    el.dispatchEvent(new Event('scroll')); // unpinned
    act(() => {
      useAppStore.setState({
        pendingQuestionsBySession: {
          'session-1': [
            {
              questionId: 'q1',
              question: '这场戏用哪种信息差方向？',
              candidates: [{ headline: '读者知角色不知' }, { headline: '角色知读者不知' }],
              createdAt: 1700000000,
            },
          ],
        },
      } as any);
    });
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'smooth' });

    // 强制场景重置了 pinned → 后续追加恢复贴底跟随。
    rerender(
      <AgentMessages
        messages={[
          ...baseMessages(),
          msg({ id: 'a2', role: 'assistant', content: '提问语境消息' }),
        ]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).toHaveBeenCalledWith(5000);
  });

  it('会话切换重置 pin：上滚让位 → 切会话落底 → 新会话追加跟随', async () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    const el = installGeometry(setScrollTop, farScrollTop);
    el.dispatchEvent(new Event('scroll')); // unpinned

    const sessionB = [
      msg({ id: 'b1', role: 'user', content: 'B 开场' }),
      msg({ id: 'b2', role: 'assistant', content: 'B 回复' }),
    ];
    // mirror 真实 switchAgentSession：sid 与 messages 同一 act（单提交）。
    act(() => {
      useAppStore.setState({ agentSessionId: 'session-2' } as any);
      rerender(<AgentMessages messages={sessionB} loading={false} error={null} />);
    });
    // 会话切换跳底（同步首跳 + rAF settle；R2 #50 契约，见 agentMessagesSessionScroll）。
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    const callsAfterSwitch = setScrollTop.mock.calls.length;
    expect(callsAfterSwitch).toBeGreaterThanOrEqual(1);

    // 新会话追加恢复贴底跟随（pin 已被会话切换重置）。
    rerender(
      <AgentMessages
        messages={[...sessionB, msg({ id: 'b3', role: 'assistant', content: 'B 续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop.mock.calls.length).toBeGreaterThan(callsAfterSwitch);
    expect(setScrollTop).toHaveBeenLastCalledWith(5000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// CR-09-27-fluent2-workbench-4（§7.6 后半）：上滚读历史期间新内容到达 →「有新内容」
// 提示 pill。§7.6 前半（上滚让位不拉回）由上方 F-504 套件锁定；此处锁后半：
// unpinned + 新内容 → pill 出现（阅读位置不被拉回）；点击 → 落底 + 复 pin + pill 消失；
// 滚回贴底 → pill 消失；pinned 期间永不出；挂载不抢焦点；会话切换清除。
// ─────────────────────────────────────────────────────────────────────────────
describe('CR-09-27-fluent2-workbench-4：「有新内容」提示 pill', () => {
  it('pinned（默认贴底）期间新内容追加 → 不出提示（跟随即「已读」）', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    installGeometry(setScrollTop, atBottomScrollTop);
    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).toHaveBeenCalledWith(5000);
    expect(document.querySelector('.agent-new-content-pill')).toBeNull();
  });

  it('unpinned 后新内容追加 → 提示出现，且阅读位置不被拉回（scrollTop 零写入）', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    const el = installGeometry(setScrollTop, farScrollTop);
    el.dispatchEvent(new Event('scroll')); // unpinned
    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    const pill = document.querySelector('.agent-new-content-pill');
    expect(pill).not.toBeNull();
    expect(pill!.textContent).toContain('有新内容');
    expect(setScrollTop).not.toHaveBeenCalled(); // §7.6：不自动拉回
  });

  it('点击提示 → 落底（scrollTop=scrollHeight）+ 提示消失 + pin 复位（后续追加恢复跟随）', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    const el = installGeometry(setScrollTop, farScrollTop);
    el.dispatchEvent(new Event('scroll')); // unpinned
    const withNew = [...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })];
    rerender(<AgentMessages messages={withNew} loading={false} error={null} />);
    const pill = document.querySelector('.agent-new-content-pill') as HTMLButtonElement;
    expect(pill).not.toBeNull();

    fireEvent.click(pill);
    expect(setScrollTop).toHaveBeenCalledWith(5000);
    expect(document.querySelector('.agent-new-content-pill')).toBeNull();

    // pin 已被点击复回 → 后续追加恢复自动跟随（非只消失一次的死提示）。
    rerender(
      <AgentMessages
        messages={[...withNew, msg({ id: 'a3', role: 'assistant', content: '再续' })]}
        loading={false}
        error={null}
      />,
    );
    expect(setScrollTop).toHaveBeenLastCalledWith(5000);
  });

  it('滚回贴底（判定带内 scroll 事件）→ 提示消失（不点击也清）', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    const el = installGeometry(setScrollTop, farScrollTop);
    el.dispatchEvent(new Event('scroll')); // unpinned
    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(document.querySelector('.agent-new-content-pill')).not.toBeNull();

    installGeometry(setScrollTop, atBottomScrollTop);
    // 提示在场时滚回底部触发真实 setState——act 包裹（scroll 事件驱动状态收敛）。
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });
    expect(document.querySelector('.agent-new-content-pill')).toBeNull();
  });

  it('提示挂载不抢焦点（activeElement 保持 body——§7.6 提示条不打扰输入）', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    const el = installGeometry(setScrollTop, farScrollTop);
    el.dispatchEvent(new Event('scroll'));
    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(document.querySelector('.agent-new-content-pill')).not.toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it('会话切换清除未读提示（显式导航，提示不跨会话驻留）', () => {
    const setScrollTop = vi.fn();
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    const el = installGeometry(setScrollTop, farScrollTop);
    el.dispatchEvent(new Event('scroll'));
    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(document.querySelector('.agent-new-content-pill')).not.toBeNull();

    act(() => {
      useAppStore.setState({ agentSessionId: 'session-2' } as any);
    });
    expect(document.querySelector('.agent-new-content-pill')).toBeNull();
  });
});
