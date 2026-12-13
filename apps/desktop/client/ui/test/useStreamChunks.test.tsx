/**
 * 09-29 UI 美化 W3（design §10 / PRD R7）：流式尾轨分片 useStreamChunks。
 *
 * 覆盖（implement.md W3「单测：切分、key 稳定、上限、reduced、直出」）：
 * - 纯函数 advance/slice：新字成 fresh 片段、50ms 窗内并入、超窗另起；拼接恒等于尾轨原文；
 * - key 稳定：片段 key = 绝对偏移；头部吸收（tailStart 前移）时 key 不变、文字收窄，整段吸收即移除；
 * - 过期转 settled、单条消息 fresh ≤ 12（最旧提前 settled）；文字回退整体重置；
 * - hook：挂载不重放；特效「无」/ 减少动态（data-motion=reduced）/ 直出 / 非活跃 → 单个 settled 片段；
 * - 并行上限：第 4 路开始的消息降为纯淡入 fade；推理区（track:false）不占名额；卸载归还名额；
 * - AgentMessageItem 集成：流式尾轨带 closure-stream-tail + data-effect，fresh 片段为
 *   span.stream-chunk.is-fresh，textContent 与原文一致；特效「无」时无片段 span。
 */
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  STREAM_CHUNK_MAX_FRESH,
  STREAM_PARALLEL_LIMIT,
  __resetStreamChunkCounter,
  activeStreamChunkCount,
  advanceStreamChunks,
  createStreamChunkState,
  sliceStreamChunks,
  useStreamChunks,
  type StreamChunkEffect,
} from '../src/features/agent-panel/useStreamChunks';
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';

const LIFE = { lifetimeMs: 360 };
const joined = (chunks: { text: string }[]) => chunks.map((c) => c.text).join('');

afterEach(() => {
  cleanup();
  __resetStreamChunkCounter();
  delete document.documentElement.dataset.motion;
});

describe('advanceStreamChunks / sliceStreamChunks（纯函数）', () => {
  it('新字成 fresh 片段；50ms 窗内并入末片段，超窗另起；拼接恒等于尾轨原文', () => {
    let state = createStreamChunkState(5); // 挂载时已有 5 字 = settled
    state = advanceStreamChunks(state, 0, 8, 1000, LIFE);
    expect(state.fresh).toEqual([{ start: 5, bornAt: 1000 }]);
    state = advanceStreamChunks(state, 0, 10, 1030, LIFE); // 窗内：并入
    expect(state.fresh).toHaveLength(1);
    state = advanceStreamChunks(state, 0, 13, 1060, LIFE); // 超窗：新片段
    expect(state.fresh.map((f) => f.start)).toEqual([5, 10]);

    const tail = 'abcdefghijklm';
    const chunks = sliceStreamChunks(state, tail, 0);
    expect(joined(chunks)).toBe(tail);
    expect(chunks).toEqual([
      { key: 0, text: 'abcde', fresh: false },
      { key: 5, text: 'fghij', fresh: true },
      { key: 10, text: 'klm', fresh: true },
    ]);
  });

  it('key 稳定：头部吸收（tailStart 前移）时片段 key 不变、只收窄文字；整段吸收即移除', () => {
    let state = createStreamChunkState(0);
    state = advanceStreamChunks(state, 0, 4, 0, LIFE);
    state = advanceStreamChunks(state, 0, 8, 100, LIFE);
    const full = 'ABCDEFGH';
    expect(sliceStreamChunks(state, full, 0).map((c) => c.key)).toEqual([0, 4]);

    // 头部吸收到偏移 2：首片段 key 仍为 0（React 不重挂载 → 不重放），文字只剩 CD。
    state = advanceStreamChunks(state, 2, 8, 120, LIFE);
    const partly = sliceStreamChunks(state, full.slice(2), 2);
    expect(partly).toEqual([
      { key: 0, text: 'CD', fresh: true },
      { key: 4, text: 'EFGH', fresh: true },
    ]);
    expect(joined(partly)).toBe('CDEFGH');

    // 头部吸收到偏移 5：首片段整段并入头部 → 移除；次片段 key 4 不变。
    state = advanceStreamChunks(state, 5, 8, 140, LIFE);
    const absorbed = sliceStreamChunks(state, full.slice(5), 5);
    expect(absorbed).toEqual([{ key: 4, text: 'FGH', fresh: true }]);
  });

  it('片段诞生超过 lifetime 转 settled（与前面的 settled 合并为一个文本片段）', () => {
    let state = createStreamChunkState(0);
    state = advanceStreamChunks(state, 0, 3, 0, LIFE);
    state = advanceStreamChunks(state, 0, 6, 200, LIFE);
    state = advanceStreamChunks(state, 0, 6, 400, LIFE); // 首片段 400ms ≥ 360 过期
    const chunks = sliceStreamChunks(state, 'abcdef', 0);
    expect(chunks).toEqual([
      { key: 0, text: 'abc', fresh: false },
      { key: 3, text: 'def', fresh: true },
    ]);
  });

  it(`单条消息 fresh 片段 ≤ ${STREAM_CHUNK_MAX_FRESH}：超出时最旧的提前转 settled`, () => {
    let state = createStreamChunkState(0);
    for (let i = 1; i <= STREAM_CHUNK_MAX_FRESH + 5; i++) {
      state = advanceStreamChunks(state, 0, i, i * 60, { lifetimeMs: 100_000 });
    }
    expect(state.fresh).toHaveLength(STREAM_CHUNK_MAX_FRESH);
    const text = 'x'.repeat(STREAM_CHUNK_MAX_FRESH + 5);
    const chunks = sliceStreamChunks(state, text, 0);
    expect(chunks.filter((c) => c.fresh)).toHaveLength(STREAM_CHUNK_MAX_FRESH);
    expect(chunks[0]).toEqual({ key: 0, text: 'xxxxx', fresh: false });
    expect(joined(chunks)).toBe(text);
  });

  it('文字回退（append-only 被破坏）→ 全部 settled 重新起算，不越界', () => {
    let state = createStreamChunkState(0);
    state = advanceStreamChunks(state, 0, 10, 0, LIFE);
    state = advanceStreamChunks(state, 0, 4, 10, LIFE);
    expect(state).toEqual({ lastEnd: 4, fresh: [] });
    expect(sliceStreamChunks(state, 'abcd', 0)).toEqual([{ key: 0, text: 'abcd', fresh: false }]);
  });
});

type HookProps = {
  tail: string;
  start: number;
  effect: StreamChunkEffect;
  active: boolean;
  revealed?: boolean;
  track?: boolean;
};

describe('useStreamChunks（hook）', () => {
  let clock = 0;
  const now = () => clock;
  const renderChunks = (initialProps: HookProps) =>
    renderHook(
      ({ tail, start, effect, active, revealed, track }: HookProps) =>
        useStreamChunks(tail, start, { effect, active, revealed, track, now }),
      { initialProps },
    );

  beforeEach(() => {
    clock = 0;
  });

  it('挂载不重放：挂载时已有文字全部 settled；之后新增的才是 fresh', () => {
    const { result, rerender } = renderChunks({
      tail: 'hello',
      start: 0,
      effect: 'glow',
      active: true,
    });
    expect(result.current.effect).toBe('glow');
    expect(result.current.chunks).toEqual([{ key: 0, text: 'hello', fresh: false }]);
    clock = 100;
    rerender({ tail: 'hello world', start: 0, effect: 'glow', active: true });
    expect(result.current.chunks).toEqual([
      { key: 0, text: 'hello', fresh: false },
      { key: 5, text: ' world', fresh: true },
    ]);
  });

  it.each([
    ['特效「无」', { effect: 'none' as const, active: true }],
    ['非活跃（终帧 / 非流式）', { effect: 'glow' as const, active: false }],
    ['直出', { effect: 'stardust' as const, active: true, revealed: true }],
  ])('%s → 单个 settled 片段 + data-effect none', (_label, opts) => {
    const { result, rerender } = renderChunks({ tail: 'abc', start: 2, ...opts });
    clock = 100;
    rerender({ tail: 'abcdef', start: 2, ...opts });
    expect(result.current.effect).toBe('none');
    expect(result.current.chunks).toEqual([{ key: 2, text: 'abcdef', fresh: false }]);
  });

  it('减少动态效果（html[data-motion=reduced]）→ 退化为单个 settled 片段', () => {
    document.documentElement.dataset.motion = 'reduced';
    const { result, rerender } = renderChunks({
      tail: 'abc',
      start: 0,
      effect: 'ink',
      active: true,
    });
    clock = 100;
    rerender({ tail: 'abcdef', start: 0, effect: 'ink', active: true });
    expect(result.current.effect).toBe('none');
    expect(result.current.chunks).toEqual([{ key: 0, text: 'abcdef', fresh: false }]);
  });

  it('直出后恢复不补播：退化期间 lastEnd 持续同步', () => {
    const { result, rerender } = renderChunks({
      tail: 'ab',
      start: 0,
      effect: 'glow',
      active: true,
      revealed: true,
    });
    clock = 50;
    rerender({ tail: 'abcdef', start: 0, effect: 'glow', active: true, revealed: true });
    clock = 100;
    rerender({ tail: 'abcdef', start: 0, effect: 'glow', active: true, revealed: false });
    expect(result.current.chunks.every((c) => !c.fresh)).toBe(true);
  });

  it(`并行上限：同时在播 ${STREAM_PARALLEL_LIMIT} 路后开始的消息降为纯淡入（fade）；卸载归还名额`, () => {
    const hooks = Array.from({ length: STREAM_PARALLEL_LIMIT }, () =>
      renderChunks({ tail: 'x', start: 0, effect: 'glow', active: true }),
    );
    expect(activeStreamChunkCount()).toBe(STREAM_PARALLEL_LIMIT);
    hooks.forEach((h) => expect(h.result.current.effect).toBe('glow'));

    const late = renderChunks({ tail: 'x', start: 0, effect: 'glow', active: true });
    expect(late.result.current.effect).toBe('fade');

    // 推理区不占名额，但超限时同样退为纯淡入。
    const reasoning = renderChunks({
      tail: 'y',
      start: 0,
      effect: 'glow-soft',
      active: true,
      track: false,
    });
    expect(reasoning.result.current.effect).toBe('fade');
    expect(activeStreamChunkCount()).toBe(STREAM_PARALLEL_LIMIT + 1);

    hooks.forEach((h) => h.unmount());
    late.unmount();
    expect(activeStreamChunkCount()).toBe(0);
    const fresh = renderChunks({ tail: 'z', start: 0, effect: 'ink', active: true });
    expect(fresh.result.current.effect).toBe('ink');
  });

  it('流式结束（active → false）立即归还名额', () => {
    const { rerender } = renderChunks({ tail: 'x', start: 0, effect: 'glow', active: true });
    expect(activeStreamChunkCount()).toBe(1);
    rerender({ tail: 'x', start: 0, effect: 'glow', active: false });
    expect(activeStreamChunkCount()).toBe(0);
  });
});

// ── AgentMessageItem 集成：Wave 15 活跃块内联柔和弹出 + 行尾锚点（零外部 sibling 尾轨）──
describe('AgentMessageItem 流式活跃块分片（Wave 15 DOM 契约）', () => {
  let queue: FrameRequestCallback[] = [];
  const originalRaf = window.requestAnimationFrame;
  const originalCancel = window.cancelAnimationFrame;
  const fireFrame = (time: number) => {
    const frames = queue;
    queue = [];
    for (const cb of frames) cb(time);
  };
  const msg = (content: string, streaming = true): AgentMessage =>
    ({
      id: 'a1',
      role: 'assistant',
      content,
      streaming,
      createdAt: 1700000000,
    }) as AgentMessage;

  beforeEach(() => {
    queue = [];
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queue.push(cb);
      return queue.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = (() => {}) as typeof window.cancelAnimationFrame;
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      streamTextEffect: 'glow',
      streamCursorBlink: true,
    } as never);
  });

  afterEach(() => {
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancel;
  });

  function streamGrowth(effect: 'glow' | 'none') {
    useAppStore.setState({ streamTextEffect: effect } as never);
    const base = '第一段已经到达。';
    const { container, rerender } = render(<AgentMessageItem message={msg(base)} isLatest />);
    const grown = `${base}第二段正在流式生长中`;
    rerender(<AgentMessageItem message={msg(grown)} isLatest />);
    act(() => fireFrame(100));
    act(() => fireFrame(140));
    act(() => fireFrame(260));
    return { container, rerender, base, grown };
  }

  it('glow：零外部 sibling .agent-stream-tail，活跃块内联注入 caret anchor 与 .stream-chunk.is-fresh，文字不变', () => {
    const { container, rerender, grown } = streamGrowth('glow');
    expect(container.querySelector('.agent-stream-tail')).toBeNull();
    const md = container.querySelector('.agent-msg-md--streaming') as HTMLElement;
    expect(md).not.toBeNull();
    expect(md.getAttribute('data-effect')).toBe('glow');
    const active = md.querySelector('.agent-msg-md-active') as HTMLElement;
    expect(active).not.toBeNull();
    expect(active.querySelectorAll('.stream-chunk.is-fresh').length).toBeGreaterThan(0);
    // 零宽行尾锚点落在活跃块段落内部，绝不另起新行。
    const anchor = active.querySelector('p > [data-stream-caret-anchor="true"]');
    expect(anchor).not.toBeNull();
    expect(grown.startsWith((md.textContent ?? '').replace(/\s+/g, ''))).toBe(true);

    // 流式结束后转为纯静态 DOM：无 streaming class、无 anchor、无 .stream-chunk。
    rerender(<AgentMessageItem message={msg(grown, false)} isLatest />);
    expect(container.querySelector('.agent-msg-md--streaming')).toBeNull();
    expect(container.querySelector('[data-stream-caret-anchor="true"]')).toBeNull();
    expect(container.querySelector('.stream-chunk')).toBeNull();
    expect(container.querySelector('.agent-msg-md')?.textContent?.trim()).toBe(grown);
  });

  it('特效「无」：活跃块 data-effect=none，无 .stream-chunk span', () => {
    const { container } = streamGrowth('none');
    expect(container.querySelector('.agent-stream-tail')).toBeNull();
    const active = container.querySelector('.agent-msg-md-active') as HTMLElement;
    expect(active).not.toBeNull();
    expect(active.getAttribute('data-effect')).toBe('none');
    expect(active.querySelector('.stream-chunk')).toBeNull();
  });
});
