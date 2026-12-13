/**
 * dogfood R2 批次 B（SP-4）：情绪/节奏叠层 + 工具栏重组 测试。
 *
 * 三层：
 *   1. deriveEmotionTint / pacingHeatOpacity 纯函数（色相三档边界 / 多角色均值 /
 *      语义词-only 档 / 热度不透明度区间）。
 *   2. NarrativeTimelinePanel 集成（store setState 驱动——同 NarrativeTimelinePanel
 *      .test 约定）：色条渲染、toggle 门控、像素定位（常量换算，jsdom 可精确断言）、
 *      hover title 原始情绪词、粒度降级（refId 非场景 id → 零渲染）。
 *   3. StructurePage（08-26 批 3 单列堆叠）：因果骨架挂情绪叠层（阅读骨架退役）。
 *
 * Run: `cd apps/desktop/client/ui && pnpm test curveOverlays`
 * (never repo-root npx vitest — jsdom env lost — testing-discipline)
 */
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  sceneGraphSchema,
  episodeOutlinesSchema,
  type SceneGraph,
} from '@closure/shared-contracts';
import { NarrativeTimelinePanel } from '../src/features/structure/NarrativeTimelinePanel';
import { StructurePage } from '../src/features/structure/StructurePage';
import {
  deriveEmotionTint,
  resolveEmotionPointsForTimeline,
} from '../src/features/structure/EmotionOverlay';
import { pacingHeatOpacity } from '../src/features/structure/PacingOverlay';
import { WORKBENCH_GEOMETRY } from '../src/features/structure/workbenchLayout';
import { TIMELINE_GEOMETRY } from '../src/features/structure/timelineGeometry';
import { useAppStore } from '../src/shared/store/appStore';

function parseGraph(raw: unknown): SceneGraph {
  return sceneGraphSchema.parse(raw);
}

// 批 7 章轴：卡列位来自章归属——四章 pool 让 presentationOrder 解析命中真实轨道。
const EPISODES = () =>
  episodeOutlinesSchema.parse(
    Array.from({ length: 4 }, (_, i) => ({ id: `e${i}`, index: i, title: `第${i + 1}章` })),
  );

/**
 * Fixture：l1（主线）+ l2（副线）；s2 双线归属（情绪条应出 2 枚——每 cell 一枚）。
 * 批 7 章轴：全部场景 chapter=0 → 同（l1, 章0）格碰撞堆 4 张（storyTime 定纵向序）。
 *   s1@t1 pos（sceneVad v=0.8/a=1 → 满饱和绿条）
 *   s2@t2 neg（两角色 vad 均值 v=-0.3/a=0.25 → 红条）
 *   s3@t3 semantic-only（只有语义词，无 VAD → 中性 accent 条）
 *   s4@t4 无情绪点（无条）
 */
function graph(): SceneGraph {
  return parseGraph({
    lines: [
      { id: 'l1', name: '主线', topology_role: 'converging', is_main_thread: true },
      { id: 'l2', name: '副线', topology_role: 'side' },
    ],
    nodes: [
      {
        id: 's1',
        lineTags: ['l1'],
        storyTime: 1,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 0 },
      },
      {
        id: 's2',
        lineTags: ['l1', 'l2'],
        storyTime: 2,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 1 },
      },
      {
        id: 's3',
        lineTags: ['l1'],
        storyTime: 3,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 2 },
      },
      {
        id: 's4',
        lineTags: ['l1'],
        storyTime: 4,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 3 },
      },
    ],
    edges: [],
  });
}

function emotionCurve() {
  return {
    unit: 'scene' as const,
    points: [
      { refId: 's1', sceneMood: '昂扬', sceneVad: { v: 0.8, a: 1, d: 0 } },
      {
        refId: 's2',
        characters: [
          { characterId: 'c1', emotion: '平静', vad: { v: 0, a: 0, d: 0 } },
          { characterId: 'c2', emotion: '恐惧', vad: { v: -0.6, a: 0.5, d: 0 } },
        ],
      },
      { refId: 's3', characters: [{ characterId: 'c1', emotion: '期待', emotionEnd: '释然' }] },
      { refId: 'sX-unknown', sceneMood: '幽灵点（refId 不指向任何场景）' },
    ],
  };
}

function pacingCurve() {
  return {
    unit: 'scene' as const,
    points: [
      { refId: 's1', intensity: 0 },
      { refId: 's4', intensity: 10 },
      { refId: 'ch-1', intensity: 7 }, // 粒度污染守卫：非场景 refId 不应渲染
    ],
  };
}

const ALL_ON = {
  validation: true,
  displacement: true,
  visibility: true,
  emotion: true,
  pacing: true,
};

describe('deriveEmotionTint (pure)', () => {
  it('valence tiers: >+0.15 pos (rebound amber) / <-0.15 neg (compress indigo, never --error) / middle neutral', () => {
    const mk = (v: number) => ({ refId: 'x', sceneVad: { v, a: 0, d: 0 } });
    const pos = deriveEmotionTint(mk(0.16));
    const neg = deriveEmotionTint(mk(-0.16));
    const midHi = deriveEmotionTint(mk(0.15));
    const midLo = deriveEmotionTint(mk(-0.15));
    const midZero = deriveEmotionTint(mk(0));
    expect(pos.tier).toBe('pos');
    expect(pos.polarity).toBe('rebound');
    expect(pos.strokeVar).toBe('--plot-reservoir-rebound-stroke');
    expect(neg.tier).toBe('neg');
    expect(neg.polarity).toBe('compress');
    expect(neg.strokeVar).toBe('--plot-reservoir-compress-stroke');
    expect(neg.strokeVar).not.toContain('error');
    expect(midHi.tier).toBe('mid');
    expect(midHi.polarity).toBe('neutral');
    expect(midHi.strokeVar).toBe('--plot-reservoir-override-stroke');
    expect(midLo.tier).toBe('mid');
    expect(midZero.tier).toBe('mid');
  });

  it('arousal drives bar opacity: -1 → 0.4 floor, +1 → 1.0 ceiling', () => {
    const mk = (a: number) => ({ refId: 'x', sceneVad: { v: 0.5, a, d: 0 } });
    expect(deriveEmotionTint(mk(-1)).opacity).toBeCloseTo(0.4, 10);
    expect(deriveEmotionTint(mk(1)).opacity).toBeCloseTo(1.0, 10);
    expect(deriveEmotionTint(mk(0)).opacity).toBeCloseTo(0.7, 10);
  });

  it('out-of-range arousal clamps to [-1,1] before mapping (CR-13, mirror pacingHeatOpacity)', () => {
    const mk = (a: number) => ({ refId: 'x', sceneVad: { v: 0.5, a, d: 0 } });
    // 越界值（畸形 patch / 多角色均值溢出）不得破 0.4 底或超 1。
    expect(deriveEmotionTint(mk(5)).opacity).toBeCloseTo(1.0, 10);
    expect(deriveEmotionTint(mk(-7)).opacity).toBeCloseTo(0.4, 10);
    expect(deriveEmotionTint(mk(1.5)).opacity).toBeCloseTo(1.0, 10);
  });

  it('multi-character mean: opposing character VADs fold into the average (no first-line bias)', () => {
    const point = {
      refId: 'x',
      characters: [
        { characterId: 'c1', emotion: 'A', vad: { v: 0, a: 0, d: 0 } },
        { characterId: 'c2', emotion: 'B', vad: { v: -0.6, a: 0.5, d: 0 } },
      ],
    };
    const tint = deriveEmotionTint(point);
    expect(tint.tier).toBe('neg'); // mean v = -0.3
    expect(tint.opacity).toBeCloseTo(0.775, 10); // mean a = 0.25 → 0.4 + 0.3*1.25
  });

  it('semantic-only (no VAD anywhere) → arousal semantic token tier, fixed opacity, verbatim words in title', () => {
    const tint = deriveEmotionTint({
      refId: 'x',
      sceneMood: '忐忑',
      characters: [{ characterId: 'c1', emotion: '期待', emotionEnd: '释然' }],
    });
    expect(tint.tier).toBe('semantic');
    expect(tint.polarity).toBe('semantic');
    expect(tint.strokeVar).toBe('--plot-reservoir-arousal-stroke');
    expect(tint.opacity).toBe(0.8);
    expect(tint.title).toBe('忐忑 · 期待→释然');
  });

  it('pacing strip opacity maps intensity 0..10 → 0.4..1.0 (clamped; batch 5 strip carrier)', () => {
    // 批 5（R5）：载体改格顶 3px 细条（面积缩 ~10×）→ 映射自 0.06..0.25 上调。
    expect(pacingHeatOpacity(0)).toBeCloseTo(0.4, 10);
    expect(pacingHeatOpacity(10)).toBeCloseTo(1, 10);
    expect(pacingHeatOpacity(5)).toBeCloseTo(0.7, 10);
    expect(pacingHeatOpacity(-3)).toBeCloseTo(0.4, 10); // 越界裁剪
    expect(pacingHeatOpacity(99)).toBeCloseTo(1, 10);
  });
});

describe('curve overlays via NarrativeTimelinePanel (integration)', () => {
  beforeEach(() => {
    useAppStore.setState({
      creativeFields: {
        scene_graph: graph(),
        episode_outlines: EPISODES(),
        emotion_curve: emotionCurve(),
        pacing_curve: pacingCurve(),
      },
      overlayToggles: { ...ALL_ON },
      resolvedLocale: 'en-US',
    } as any);
  });

  afterEach(() => {
    cleanup();
  });

  it('renders one emotion bar per card whose node has an emotion point (multi-line node → 2 bars)', () => {
    const { container } = render(<NarrativeTimelinePanel />);
    const bars = container.querySelectorAll('.emotion-bar');
    // s1(1 卡) + s2(2 卡, 双线) + s3(1 卡) = 4；s4 无点；sX-unknown 不指向场景。
    expect(bars).toHaveLength(4);
    // 08-26 批 2：色条迁入卡内（原绝对定位叠层退役）——每枚都在 .scene-card 里。
    for (const bar of bars) {
      expect((bar as HTMLElement).closest('.scene-card')).not.toBeNull();
    }
  });

  it('tiers land as classes: pos green / neg red / semantic accent', () => {
    const { container } = render(<NarrativeTimelinePanel />);
    expect(container.querySelectorAll('.emotion-bar--pos')).toHaveLength(1); // s1
    expect(container.querySelectorAll('.emotion-bar--neg')).toHaveLength(2); // s2 的两枚卡
    expect(container.querySelectorAll('.emotion-bar--semantic')).toHaveLength(1); // s3
  });

  it('bar is CSS-positioned inside the card (in-card since 08-26 批 2) with arousal opacity inline', () => {
    const { container } = render(<NarrativeTimelinePanel />);
    const bar = container.querySelector('[data-emo-node="s1"]') as HTMLElement;
    expect(bar).not.toBeNull();
    // 定位交 CSS（.scene-card .emotion-bar 卡底 3px）——inline 只剩不透明度（arousal
    // 代理，s1 a=1 → 1.0）。旧常量坐标断言随叠层退役删除。
    expect(bar.style.left).toBe('');
    expect(bar.style.top).toBe('');
    expect(bar.style.opacity).toBe('1');
  });

  it('hover title carries the verbatim emotion words', () => {
    const { container } = render(<NarrativeTimelinePanel />);
    const s1 = container.querySelector('[data-emo-node="s1"]') as HTMLElement;
    expect(s1.getAttribute('title')).toBe('昂扬');
    const s3 = container.querySelector('[data-emo-node="s3"]') as HTMLElement;
    expect(s3.getAttribute('title')).toBe('期待→释然');
  });

  it('toggle off → no bars render and the retired absolute layer stays absent', () => {
    useAppStore.setState({ overlayToggles: { ...ALL_ON, emotion: false } } as any);
    const { container } = render(<NarrativeTimelinePanel />);
    expect(container.querySelectorAll('.emotion-bar')).toHaveLength(0);
    // 退役守卫：原 .emotion-overlay 绝对定位层不再挂载（批 2 迁入卡内）。
    expect(container.querySelector('.emotion-overlay')).toBeNull();
  });

  it('renders one pacing strip per matched card; intensity → strip opacity 0.4..1.0 (batch 5 strip carrier)', () => {
    const { container } = render(<NarrativeTimelinePanel />);
    const heats = container.querySelectorAll('.pacing-heat');
    // s1 + s4 各 1 卡；'ch-1'（非场景 refId）零命中。
    expect(heats).toHaveLength(2);
    const s1 = container.querySelector('[data-heat-node="s1"]') as HTMLElement;
    const s4 = container.querySelector('[data-heat-node="s4"]') as HTMLElement;
    // 批 5（R5）：整格铺色 → 格顶 3px 细条；载体面积缩 ~10× → 强度映射上调 0.4..1.0。
    expect(s1.style.opacity).toBe('0.4');
    expect(s4.style.opacity).toBe('1');
    // 定位：overlayCardBox 双查表卡盒（行高/列宽 jsdom 名义回退——height 固定 3px）。
    // 批 7 章轴：四章全落（l1, 章0）格碰撞堆 4 张——s4 故事时序最大 → subIndex 3。
    // row 高回退 64 → 每卡 16；col 宽名义 = chapterMinWidth 108。
    const { laneLabelWidth, cellStackPadding, headerHeight, rowHeight } = TIMELINE_GEOMETRY;
    const cardH = rowHeight / 4;
    expect(s4.style.left).toBe(`${laneLabelWidth + cellStackPadding}px`);
    expect(s4.style.top).toBe(`${headerHeight + cardH * 3 + cellStackPadding}px`);
    expect(s4.style.width).toBe(`${WORKBENCH_GEOMETRY.chapterMinWidth - 2 * cellStackPadding}px`);
    expect(s4.style.height).toBe('3px');
  });

  it('P0-10b full-granularity emotion overlay: chapter-unit projects onto chapter scenes & header while pacing degrades', () => {
    useAppStore.setState({
      creativeFields: {
        scene_graph: graph(),
        episode_outlines: EPISODES(),
        emotion_curve: {
          unit: 'chapter',
          points: [
            { refId: 'ch-1', sceneMood: '危机挤压蓄水', sceneVad: { v: -0.6, a: 0.7, d: -0.3 } },
            { refId: 'ch-3', sceneMood: '翻盘爽点峰', sceneVad: { v: 0.8, a: 0.9, d: 0.5 } },
          ],
        },
        pacing_curve: { unit: 'chapter', points: [{ refId: 'ch-1', intensity: 8 }] },
      },
    } as any);
    const { container } = render(<NarrativeTimelinePanel />);
    expect(container.querySelector('.pacing-overlay')).toBeNull();
    // ch-1 (chapter index 0) projects onto all 5 scene cards in chapter 0 (s1×1 + s2×2 + s3×1 + s4×1)
    expect(container.querySelectorAll('.emotion-bar--neg')).toHaveLength(5);
    // Chapter column headers render reservoir bars even on empty chapter 3 (index 2, zero scenes)
    const ch0Bar = container.querySelector(
      '.emotion-chapter-bar[data-emo-chapter="0"]',
    ) as HTMLElement | null;
    const ch2Bar = container.querySelector(
      '.emotion-chapter-bar[data-emo-chapter="2"]',
    ) as HTMLElement | null;
    expect(ch0Bar).not.toBeNull();
    expect(ch0Bar!.classList.contains('emotion-chapter-bar--neg')).toBe(true);
    expect(ch0Bar!.getAttribute('data-emo-polarity')).toBe('compress');
    expect(ch0Bar!.getAttribute('title')).toBe('危机挤压蓄水');
    expect(ch2Bar).not.toBeNull();
    expect(ch2Bar!.classList.contains('emotion-chapter-bar--pos')).toBe(true);
    expect(ch2Bar!.getAttribute('data-emo-polarity')).toBe('rebound');
    expect(ch2Bar!.getAttribute('title')).toBe('翻盘爽点峰');
  });

  it('P0-10b episode-unit & act-unit emotion curves resolve by episodeId / phaseId and respect emotion toggle', () => {
    useAppStore.setState({
      creativeFields: {
        scene_graph: graph(),
        episode_outlines: EPISODES().map((e, i) => ({
          ...e,
          phase_ref: i < 2 ? 'phase-1' : 'phase-2',
        })),
        outline: {
          phases: [
            { id: 'phase-1', title: '第一卷' },
            { id: 'phase-2', title: '第二卷' },
          ],
        },
        emotion_curve: {
          unit: 'episode',
          points: [
            { refId: 'e0', sceneMood: '首章蓄压', sceneVad: { v: -0.45, a: 0.4, d: -0.2 } },
            { refId: 'e1', sceneMood: '次章空列爆发', sceneVad: { v: 0.72, a: 0.8, d: 0.5 } },
          ],
        },
      },
    } as any);
    const { container, rerender } = render(<NarrativeTimelinePanel />);
    expect(container.querySelectorAll('.emotion-bar--neg')).toHaveLength(5);
    expect(
      container
        .querySelector('.emotion-chapter-bar[data-emo-chapter="0"]')
        ?.getAttribute('data-emo-polarity'),
    ).toBe('compress');
    expect(
      container
        .querySelector('.emotion-chapter-bar[data-emo-chapter="1"]')
        ?.getAttribute('data-emo-polarity'),
    ).toBe('rebound');

    // Toggle off hides both card bars and chapter header bars
    useAppStore.setState({ overlayToggles: { ...ALL_ON, emotion: false } } as any);
    rerender(<NarrativeTimelinePanel />);
    expect(container.querySelectorAll('.emotion-bar')).toHaveLength(0);
    expect(container.querySelectorAll('.emotion-chapter-bar')).toHaveLength(0);

    // Pure resolver check for act granularity
    const actResolved = resolveEmotionPointsForTimeline(
      {
        unit: 'act',
        points: [
          {
            refId: 'phase-1',
            sceneMood: '卷一压抑',
            sceneVad: { v: -0.5, a: 0.5, d: 0 },
            characters: [],
          },
        ],
        emotional_promises: [],
        catharsis_points: [],
      },
      graph().nodes,
      EPISODES().map((e, i) => ({ ...e, phase_ref: i < 2 ? 'phase-1' : 'phase-2' })),
      [
        { id: 'phase-1', title: '第一卷' },
        { id: 'phase-2', title: '第二卷' },
      ],
    );
    expect(actResolved.byChapter.has(0)).toBe(true);
    expect(actResolved.byChapter.has(1)).toBe(true);
    expect(actResolved.byChapter.has(2)).toBe(false);
    expect(actResolved.byNode.get('s1')?.sceneMood).toBe('卷一压抑');
  });

  it('malformed curve data degrades silently (no bars, no crash)', () => {
    useAppStore.setState({
      creativeFields: {
        scene_graph: graph(),
        emotion_curve: { nonsense: true },
        pacing_curve: null,
      },
    } as any);
    const { container } = render(<NarrativeTimelinePanel />);
    expect(container.querySelectorAll('.scene-card')).toHaveLength(5);
    expect(container.querySelectorAll('.emotion-bar')).toHaveLength(0);
    expect(container.querySelector('.pacing-overlay')).toBeNull();
  });

  it('F6：面板内叠层工具栏退役——开关迁至页级「显示选项」菜单（overlayToggles 仍是单源）', () => {
    const { container } = render(<NarrativeTimelinePanel />);
    // 原面板内工具栏（.narrative-timeline-toolbar）不再渲染（防回魂负断言）。
    expect(container.querySelector('.narrative-timeline-toolbar')).toBeNull();
    // 叠层消费不受迁移影响：emotion 开着 → 色条照常渲染（门控读 store）。
    expect(container.querySelectorAll('.emotion-bar')).toHaveLength(4);
  });
});

// ── F6（2026-09-28 §7.4/UI-15）：叠层开关面 = 页级工具条「显示选项」Fluent 菜单 ──
// 原 NTP 两组 checkbox 工具栏退役；菜单项经 portal 挂 document.body（Fluent
// mountNode 约定）——断言面从 container 转到 body。行为契约不降级：五开关
// checked 态、伏笔禁用占位、toggleOverlay 写通道、曲线缺失禁用诚实面全部保留。

describe('display-options menu on the page toolbar (F6 overlay toggle surface)', () => {
  beforeEach(() => {
    useAppStore.setState({
      creativeFields: {
        scene_graph: graph(),
        episode_outlines: EPISODES(),
        emotion_curve: emotionCurve(),
        pacing_curve: pacingCurve(),
      },
      overlayToggles: { ...ALL_ON },
      resolvedLocale: 'en-US',
    } as any);
  });

  afterEach(() => {
    cleanup();
  });

  /** 打开「显示选项」菜单（trigger 点击 → portal 内容挂 body），返回菜单项查询面。 */
  function openDisplayOptions(container: HTMLElement): HTMLElement {
    const trigger = container.querySelector(
      '[data-toolbar-action="display-options"]',
    ) as HTMLButtonElement | null;
    expect(trigger, 'display-options trigger present in the page toolbar').not.toBeNull();
    fireEvent.click(trigger!);
    return document.body;
  }

  function menuItemOf(scope: HTMLElement, key: string): HTMLElement {
    const item = scope.querySelector(`[data-overlay-key="${key}"]`) as HTMLElement | null;
    expect(item, `menu item data-overlay-key=${key} present`).not.toBeNull();
    return item!;
  }

  it('menu lists the five overlay toggles without the retired foreshadow placeholder', () => {
    const { container } = render(<StructurePage />);
    const body = openDisplayOptions(container);
    // 五开关 + 伏笔跳转项（WP-5 退役禁用 checkbox 占位，改为激活的 menuitem 快捷跳转）。
    for (const key of ['validation', 'displacement', 'visibility', 'emotion', 'pacing']) {
      expect(body.querySelector(`[data-overlay-key="${key}"]`)).not.toBeNull();
    }
    const foreshadow = body.querySelector('[data-overlay-key="foreshadow"]');
    expect(foreshadow).not.toBeNull();
    expect(foreshadow?.getAttribute('role')).toBe('menuitem');
    expect(foreshadow?.getAttribute('aria-disabled')).not.toBe('true');
    expect(body.textContent).not.toContain('reserved');
    expect(body.textContent).toContain('Emotion');
    expect(body.textContent).toContain('Pacing');
    // 开关项是 menuitemcheckbox，checked 态跟随 store（ALL_ON）。
    const emotion = menuItemOf(body, 'emotion');
    expect(emotion.getAttribute('aria-checked')).toBe('true');
  });

  it('clicking the emotion item flips overlayToggles.emotion (store stays the single source)', () => {
    const { container } = render(<StructurePage />);
    const body = openDisplayOptions(container);
    fireEvent.click(menuItemOf(body, 'emotion'));
    expect(useAppStore.getState().overlayToggles.emotion).toBe(false);
    // 曲线开关翻转后色条总闸立即生效（同一次渲染周期后的图已重新渲染）。
    const cards = container.querySelectorAll('.emotion-bar');
    expect(cards).toHaveLength(0);
  });
});

describe('curve overlays on the structure page (08-26 批 3 single-column stacking)', () => {
  beforeEach(() => {
    useAppStore.setState({
      creativeFields: {
        scene_graph: graph(),
        episode_outlines: EPISODES(),
        emotion_curve: emotionCurve(),
        pacing_curve: pacingCurve(),
      },
      overlayToggles: { ...ALL_ON },
      resolvedLocale: 'en-US',
    } as any);
  });

  afterEach(() => {
    cleanup();
  });

  it('emotion bars render on the causal skeleton（阅读骨架退役——工作台 chip 无情绪条）', () => {
    const { container } = render(<StructurePage />);
    const causalBars = container.querySelectorAll('[data-skeleton="causal"] .emotion-bar');
    expect(causalBars.length).toBe(4);
    // 阅读骨架渲染分支已删（批 3）——不存在第二副骨架。
    expect(container.querySelector('[data-skeleton="reading"]')).toBeNull();
  });

  it('volume band strip + minimap mount once (causal side; workbench bands are in-grid)', () => {
    const { container } = render(<StructurePage />);
    expect(container.querySelectorAll('[data-volume-band-strip]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-minimap-track]')).toHaveLength(1);
    // 无 outline 数据 → 卷带空派生（strip 空行恒占高、无 band 格；工作台 in-grid
    // band 同数据源亦空）。
    expect(container.querySelectorAll('[data-band-phase]')).toHaveLength(0);
  });
});

// ── 批 8（implement 8.4）：曲线数据缺失 → 开关禁用 + title 提示 ──
// 诊断定谳：接线完好（toggle 即总闸）但草稿项目无曲线数据 → 勾选无视觉的「假坏
// 死」。修法 = 缺数据的开关渲染为 disabled + 结构性说明，诚实零反馈。

describe('curve overlay toggles go honestly DISABLED while their data is missing (batch 8.4 → F6 menu surface)', () => {
  beforeEach(() => {
    useAppStore.setState({
      creativeFields: { scene_graph: graph(), episode_outlines: EPISODES() },
      overlayToggles: { ...ALL_ON },
      resolvedLocale: 'en-US',
    } as any);
  });
  afterEach(() => cleanup());

  function openMenu(container: HTMLElement): HTMLElement {
    fireEvent.click(container.querySelector('[data-toolbar-action="display-options"]')!);
    return document.body;
  }

  const itemOf = (scope: HTMLElement, key: string) =>
    scope.querySelector(`[data-overlay-key="${key}"]`) as HTMLElement;

  it('data present → both curve toggles stay enabled', () => {
    useAppStore.setState({
      creativeFields: {
        scene_graph: graph(),
        episode_outlines: EPISODES(),
        emotion_curve: emotionCurve(),
        pacing_curve: pacingCurve(),
      },
    } as any);
    const { container } = render(<StructurePage />);
    const body = openMenu(container);
    for (const key of ['emotion', 'pacing'] as const) {
      const item = itemOf(body, key);
      expect(item.getAttribute('aria-disabled')).not.toBe('true');
      // slice 态保留显示（数据补上后以上次偏好直接生效）。
      expect(item.getAttribute('aria-checked')).toBe('true');
    }
  });

  it('curves absent → disabled menu items whose titles explain the missing data (per-kind i18n)', () => {
    const { container } = render(<StructurePage />);
    const body = openMenu(container);
    const expected = { emotion: 'No emotion annotation', pacing: 'No pacing annotation' };
    for (const key of ['emotion', 'pacing'] as const) {
      const item = itemOf(body, key);
      expect(item.getAttribute('aria-disabled')).toBe('true');
      expect(item.getAttribute('title')).toContain(expected[key]);
    }
  });

  it('malformed or empty-points curves count as MISSING (zero visuals ⇒ not a live switch)', () => {
    useAppStore.setState({
      creativeFields: {
        scene_graph: graph(),
        episode_outlines: EPISODES(),
        emotion_curve: { nonsense: true },
        pacing_curve: { unit: 'scene', points: [] },
      },
    } as any);
    const { container } = render(<StructurePage />);
    const body = openMenu(container);
    expect(itemOf(body, 'emotion').getAttribute('aria-disabled')).toBe('true');
    expect(itemOf(body, 'pacing').getAttribute('aria-disabled')).toBe('true');
  });

  it('first-group toggles (validation/displacement/visibility) are untouched by curve availability', () => {
    const { container } = render(<StructurePage />);
    const body = openMenu(container);
    for (const key of ['validation', 'displacement', 'visibility']) {
      expect(itemOf(body, key).getAttribute('aria-disabled')).not.toBe('true');
    }
  });
});
