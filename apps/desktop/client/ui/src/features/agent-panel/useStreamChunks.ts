import { useLayoutEffect, useRef, useState } from 'react';
import type { StreamTextEffect } from '@closure/shared-contracts';
import { useReducedMotion } from '../../shared/components/motion';

/**
 * 09-29 UI 美化 W3（design §10 / PRD R7）：流式尾轨分片——出字特效的数据面。
 *
 * **不改 `useSmoothReveal`、不改头部 Markdown 轨**：AgentMessageItem 的流式正文仍是
 * 「头部 250ms 节流 MD 块 + 尾部逐字生长纯文本」两层；本 hook 只把尾部纯文本切成
 * 「settled 文本 + 若干 fresh 片段」，fresh 片段由 CSS（motion.css，读 `data-effect`）
 * 播出字动画。拼接后的文字与尾轨原文逐字相同（读屏/复制/测试的 textContent 不变）。
 *
 * 片段契约：
 * - key = 片段起点的**绝对偏移**（`tailStart + 片段在尾轨内的起点`）。头部吸收一段文字、
 *   尾轨起点前移时，片段 key 不变——React 只改该 span 的文字，不重挂载，动画不重放。
 * - 时间窗归并：上一个 fresh 片段诞生后 `STREAM_CHUNK_WINDOW_MS` 内到达的新字并入它
 *   （避免每帧一个 span）；超窗另起新片段。
 * - 片段诞生 `lifetimeMs`（按特效）后转 settled，与前面的 settled 文本合成一个纯文本
 *   节点；fresh 永远是尾部的连续后缀。
 * - 单条消息 fresh 片段 ≤ `STREAM_CHUNK_MAX_FRESH`，超出时最旧的提前转 settled。
 * - 挂载即把当时的全部文字视为 settled（流式中途挂载 / 切回视图不重放，r4 不变式同款）。
 *
 * 退化路径（返回单个 settled 片段，DOM 与原先的纯文本尾轨等价）：
 * `active=false`（非流式/非回放）、`revealed`（直出）、特效 `none`、减少动态效果
 *（`data-motion="reduced"` 或系统设置）。退化期间持续同步 lastEnd，恢复后不补播。
 *
 * 并行上限（R7.5）：模块级计数器记录「正在播特效」的消息数；某条消息开始流式时若已有
 * ≥ `STREAM_PARALLEL_LIMIT` 条在播，它整条流式期间降为纯淡入（`fade`）。计数器不进
 * store（纯渲染侧节流，无业务语义）。推理折叠区（`track: false`）不占名额，只在超限时
 * 同样退为纯淡入。
 */

/** 尾轨上可出现的 `data-effect` 值：用户四选一 + 推理区弱化版 + 并行超限的纯淡入。 */
export type StreamChunkEffect = StreamTextEffect | 'glow-soft' | 'fade';

export type StreamChunk = {
  /** 片段起点的绝对偏移（settled 片段 = 当时尾轨起点）。 */
  key: number;
  text: string;
  fresh: boolean;
};

export const STREAM_CHUNK_WINDOW_MS = 50;
export const STREAM_CHUNK_MAX_FRESH = 12;
export const STREAM_PARALLEL_LIMIT = 3;

/** 片段保持 fresh 的时长（≥ 对应 CSS 动画时长：glow/stardust 320ms、ink 450ms）。 */
export const STREAM_CHUNK_LIFETIME_MS: Record<StreamChunkEffect, number> = {
  glow: 360,
  ink: 480,
  stardust: 520,
  'glow-soft': 320,
  fade: 320,
  none: 0,
};

/** 内部状态：fresh 片段只记起点与诞生时间；片段终点 = 下一片段起点（末片段 = lastEnd）。 */
export type StreamChunkState = {
  lastEnd: number;
  fresh: Array<{ start: number; bornAt: number }>;
};

export type AdvanceOptions = {
  windowMs?: number;
  lifetimeMs: number;
  maxFresh?: number;
};

export function createStreamChunkState(end: number): StreamChunkState {
  return { lastEnd: end, fresh: [] };
}

/**
 * 纯函数：按新的尾轨位置推进片段状态（返回新对象，入参不变——StrictMode 双调用安全）。
 * `tailStart` = 尾轨绝对起点（头部 MD 已吸收的长度），`end` = 尾轨绝对终点（displayLen）。
 */
export function advanceStreamChunks(
  state: StreamChunkState,
  tailStart: number,
  end: number,
  now: number,
  {
    windowMs = STREAM_CHUNK_WINDOW_MS,
    lifetimeMs,
    maxFresh = STREAM_CHUNK_MAX_FRESH,
  }: AdvanceOptions,
): StreamChunkState {
  // 文字回退（append-only 假设被破坏 / 换了一条文本）→ 全部视为 settled 重新起算。
  if (end < state.lastEnd) return createStreamChunkState(end);
  let fresh = state.fresh;
  if (end > state.lastEnd) {
    const last = fresh[fresh.length - 1];
    if (last === undefined || now - last.bornAt >= windowMs) {
      fresh = [...fresh, { start: state.lastEnd, bornAt: now }];
    }
    // 窗内：新字并入末片段（末片段终点 = lastEnd，随下方 lastEnd 前移自然延长）。
  }
  const lastEnd = end;
  // 过期（诞生序即数组序，只可能从头部过期）。
  let drop = 0;
  while (drop < fresh.length && now - fresh[drop].bornAt >= lifetimeMs) drop += 1;
  // 上限：最旧的提前转 settled。
  drop = Math.max(drop, fresh.length - maxFresh);
  // 头部吸收：终点 ≤ tailStart 的片段已整段并入头部 MD，没有可渲染的尾轨文字。
  while (drop < fresh.length) {
    const chunkEnd = drop + 1 < fresh.length ? fresh[drop + 1].start : lastEnd;
    if (chunkEnd > tailStart) break;
    drop += 1;
  }
  if (drop > 0) fresh = fresh.slice(drop);
  if (fresh === state.fresh && lastEnd === state.lastEnd) return state;
  return { lastEnd, fresh };
}

/** 纯函数：把尾轨文字按状态切成 settled + fresh 片段（拼接恒等于 `tailText`）。 */
export function sliceStreamChunks(
  state: StreamChunkState,
  tailText: string,
  tailStart: number,
): StreamChunk[] {
  if (tailText.length === 0) return [];
  const end = tailStart + tailText.length;
  const chunks: StreamChunk[] = [];
  const firstFresh = state.fresh.length > 0 ? Math.max(state.fresh[0].start, tailStart) : end;
  const settledEnd = Math.min(firstFresh, end);
  if (settledEnd > tailStart) {
    chunks.push({ key: tailStart, text: tailText.slice(0, settledEnd - tailStart), fresh: false });
  }
  for (let i = 0; i < state.fresh.length; i++) {
    const start = Math.max(state.fresh[i].start, tailStart);
    const chunkEnd = Math.min(
      i + 1 < state.fresh.length ? state.fresh[i + 1].start : state.lastEnd,
      end,
    );
    if (chunkEnd <= start) continue;
    chunks.push({
      key: state.fresh[i].start,
      text: tailText.slice(start - tailStart, chunkEnd - tailStart),
      fresh: true,
    });
  }
  return chunks;
}

// ── 并行流式计数（模块级，不进 store）──
let activeStreams = 0;

/** 测试辅助：当前占名额的流式消息数。 */
export function activeStreamChunkCount(): number {
  return activeStreams;
}

/** 测试辅助：清零计数（每个测试文件自清，防跨测残留）。 */
export function __resetStreamChunkCounter(): void {
  activeStreams = 0;
}

export type UseStreamChunksOptions = {
  /** 用户选的出字特效（store `streamTextEffect`），推理区传 'glow-soft'。 */
  effect: StreamChunkEffect;
  /** 尾轨动画轨活跃（AgentMessageItem 的 snapshotActive / ReasoningFold 的 streaming）。 */
  active: boolean;
  /** 直出：全部片段立即 settled。 */
  revealed?: boolean;
  /** 是否占并行名额（正文 true；推理区 false，只读超限状态）。 */
  track?: boolean;
  /** 时钟注入（测试）。 */
  now?: () => number;
};

export type StreamFreshTiming = {
  key: number;
  text: string;
  bornAt: number;
  elapsedMs: number;
};

export type UseStreamChunksResult = {
  chunks: StreamChunk[];
  /** 实际写到 `data-effect` 的值（退化时为 'none'，并行超限时为 'fade'）。 */
  effect: StreamChunkEffect;
  /** 仍存活的 fresh 片段时间元数据（供活跃块结构重建时以负 animation-delay 无缝续播）。 */
  freshTimings?: StreamFreshTiming[];
  /** 当前渲染推进时刻（ms）。 */
  nowMs?: number;
};

const defaultNow = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

export function useStreamChunks(
  tailText: string,
  tailStart: number,
  options: UseStreamChunksOptions,
): UseStreamChunksResult {
  const { effect, active, revealed = false, track = true, now = defaultNow } = options;
  const reduced = useReducedMotion();
  const animating = active && !revealed && !reduced && effect !== 'none';
  const end = tailStart + tailText.length;

  // 并行名额：开始播特效时按「已在播的消息数」决定本条是否降级；本条流式期间不变。
  const participating = animating && track;
  const [overLimit, setOverLimit] = useState(false);
  // layout effect：降级判定在首帧绘制前落定（激活帧尚无 fresh 片段，不会出现先全特效后降级的重播）。
  useLayoutEffect(() => {
    if (!animating) {
      setOverLimit(false);
      return;
    }
    if (!participating) {
      setOverLimit(activeStreams >= STREAM_PARALLEL_LIMIT);
      return;
    }
    const rank = activeStreams;
    activeStreams += 1;
    setOverLimit(rank >= STREAM_PARALLEL_LIMIT);
    return () => {
      activeStreams = Math.max(0, activeStreams - 1);
    };
  }, [animating, participating]);

  const resolvedEffect: StreamChunkEffect = !animating ? 'none' : overLimit ? 'fade' : effect;

  // 片段状态：渲染期按输入推进（纯函数 + ref 缓存，同一输入重复推进结果不变）。
  const currentNow = now();
  const stateRef = useRef<StreamChunkState | null>(null);
  if (stateRef.current === null || !animating) {
    stateRef.current = createStreamChunkState(end);
  } else {
    stateRef.current = advanceStreamChunks(stateRef.current, tailStart, end, currentNow, {
      lifetimeMs: STREAM_CHUNK_LIFETIME_MS[resolvedEffect],
    });
  }

  if (!animating) {
    return {
      chunks: tailText.length > 0 ? [{ key: tailStart, text: tailText, fresh: false }] : [],
      effect: 'none',
      freshTimings: [],
      nowMs: currentNow,
    };
  }
  const chunks = sliceStreamChunks(stateRef.current, tailText, tailStart);
  const bornByStart = new Map<number, number>();
  for (const entry of stateRef.current.fresh) {
    bornByStart.set(entry.start, entry.bornAt);
  }
  const freshTimings: StreamFreshTiming[] = [];
  for (const chunk of chunks) {
    if (!chunk.fresh) continue;
    const bornAt = bornByStart.get(chunk.key) ?? currentNow;
    freshTimings.push({
      key: chunk.key,
      text: chunk.text,
      bornAt,
      elapsedMs: Math.max(0, currentNow - bornAt),
    });
  }
  return { chunks, effect: resolvedEffect, freshTimings, nowMs: currentNow };
}
