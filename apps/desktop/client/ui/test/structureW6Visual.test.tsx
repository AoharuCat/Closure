/**
 * W6（design §12.2 / prd R10.2–R10.4）：叙事时间轴专项视觉的行为契约。
 *
 * 只锁「外壳与视觉」挂载点，不碰几何与编辑逻辑：
 *   - 泳道斑马底（奇数行 --alt；待编排钉右列不参与）；
 *   - 聚焦章节列头（选中场景主卡所在章，两区同口径）；
 *   - 落位反馈：drop 后在落点卡上闪一次（sceneFlash，只切类）；
 *   - chrome：工具条平铺命令条（W9）/ W10 小地图平铺细条 + 图例按钮 Popover（亚克力）
 *     / 右键菜单亚克力；
 *   - 空态改统一 EmptyState（根类与 data-* 契约不变）；
 *   - sceneFlash 纯工具：加类 → 兜底计时器移除；减少动态下定位滚动即时。
 *
 * Run: `cd apps/desktop/client/ui && npx vitest run test/structureW6Visual`
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { episodeOutlinesSchema, sceneGraphSchema } from '@closure/shared-contracts';
import type { SceneGraph } from '@closure/shared-contracts';
import { NarrativeTimelinePanel } from '../src/features/structure/NarrativeTimelinePanel';
import { StructurePage } from '../src/features/structure/StructurePage';
import { TimelineEmptyState } from '../src/features/structure/TimelineEmptyState';
import {
  SCENE_FLASH_CLEANUP_MS,
  flashSceneElement,
  locateScrollBehavior,
} from '../src/features/structure/sceneFlash';
import { PENDING_CHAPTER_SENTINEL } from '../src/features/structure/workbenchLayout';
import { useAppStore } from '../src/shared/store/appStore';

const EPISODES = () =>
  episodeOutlinesSchema.parse([
    { id: 'e0', index: 0, title: '第一章' },
    { id: 'e1', index: 1, title: '第二章' },
  ]);

/** 两条线：l_main（行 0）/ l_side（行 1）；s1、s2 在第 0 章，s3 在第 1 章，s4 待编排。 */
function graph(): SceneGraph {
  return sceneGraphSchema.parse({
    lines: [
      { id: 'l_main', name: '主线', topology_role: 'converging', is_main_thread: true },
      { id: 'l_side', name: '支线', topology_role: 'side' },
    ],
    nodes: [
      {
        id: 's1',
        lineTags: ['l_main'],
        storyTime: 1,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 0 },
      },
      {
        id: 's2',
        lineTags: ['l_side'],
        storyTime: 2,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 1 },
      },
      {
        id: 's3',
        lineTags: ['l_side'],
        storyTime: 3,
        role: 'normal',
        presentationOrder: { chapter: 1, pos: 0 },
      },
      {
        id: 's4',
        lineTags: ['l_side'],
        storyTime: 4,
        role: 'normal',
        presentationOrder: { chapter: PENDING_CHAPTER_SENTINEL, pos: 0 },
      },
    ],
    edges: [],
  });
}

function seed(extra: Record<string, unknown> = {}) {
  useAppStore.setState({
    creativeFields: { scene_graph: graph(), episode_outlines: EPISODES() },
    overlayToggles: {
      validation: false,
      displacement: false,
      visibility: false,
      emotion: false,
      pacing: false,
    },
    resolvedLocale: 'en-US',
    selectedNodeId: null,
    focusedLineId: null,
    focusIssueTargets: null,
    highlightNodeIds: [],
    pendingStructureHighlight: [],
    editingLineId: null,
    canvasZoom: 1,
    ...extra,
  } as never);
}

/** HTML5 DataTransfer 替身（useTimelineEdit.test 同款最小面）。 */
function makeDataTransfer(): DataTransfer {
  const store = new Map<string, string>();
  return {
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    setData: (mime: string, data: string) => {
      store.set(mime, data);
    },
    getData: (mime: string) => store.get(mime) ?? '',
    clearData: () => store.clear(),
    get types() {
      return [...store.keys()];
    },
  } as unknown as DataTransfer;
}

describe('W6 narrative timeline — lanes / headers / landing', () => {
  beforeEach(() => seed());
  afterEach(() => cleanup());

  it('zebra: odd lanes carry --alt on label + chapter stacks; the pinned pending column never does', () => {
    const { container } = render(<NarrativeTimelinePanel />);
    const main = container.querySelector('[data-lane-id="l_main"]') as HTMLElement;
    const side = container.querySelector('[data-lane-id="l_side"]') as HTMLElement;
    expect(main.classList.contains('narrative-timeline-row--alt')).toBe(false);
    expect(side.classList.contains('narrative-timeline-row--alt')).toBe(true);
    const altStacks = container.querySelectorAll(
      '.narrative-timeline-cell-stack.narrative-timeline-row--alt',
    );
    // 第二行两条章轨（含空轨）——待编排宿主不挂斑马。
    expect(altStacks).toHaveLength(2);
    altStacks.forEach((el) =>
      expect(el.classList.contains('narrative-timeline-cell-stack--pending')).toBe(false),
    );
  });

  it("focused chapter header follows the selected scene's primary card (pending scenes focus nothing)", () => {
    seed({ selectedNodeId: 's3' });
    const { container, rerender } = render(<NarrativeTimelinePanel />);
    const focused = container.querySelectorAll('.narrative-timeline-col-header--focused');
    expect(focused).toHaveLength(1);
    expect((focused[0] as HTMLElement).dataset.colValue).toBe('1');

    act(() => {
      useAppStore.setState({ selectedNodeId: 's4' } as never);
    });
    rerender(<NarrativeTimelinePanel />);
    expect(container.querySelectorAll('.narrative-timeline-col-header--focused')).toHaveLength(0);
  });

  it('drop flashes the landed card once (class only — drag hooks untouched)', () => {
    const queue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queue.push(cb);
      return queue.length;
    });
    try {
      const { container } = render(<NarrativeTimelinePanel />);
      const card = container.querySelector('.scene-card[data-node-id="s1"]') as HTMLElement;
      const target = container.querySelector(
        '[data-lane-id="l_main"] ~ .narrative-timeline-cell-stack[data-chapter="1"]',
      ) as HTMLElement;
      expect(target).not.toBeNull();
      const dt = makeDataTransfer();
      fireEvent.dragStart(card, { dataTransfer: dt });
      fireEvent.dragOver(target, { dataTransfer: dt });
      fireEvent.drop(target, { dataTransfer: dt });
      act(() => {
        queue.splice(0).forEach((cb) => cb(0));
      });
      const landed = container.querySelector('.scene-card[data-node-id="s1"]') as HTMLElement;
      expect(landed.classList.contains('closure-scene-flash--land')).toBe(true);
    } finally {
      rafSpy.mockRestore();
    }
  });
});

describe('W6 floating chrome + overlays', () => {
  beforeEach(() => seed());
  afterEach(() => cleanup());

  it('toolbar controls sit directly on the flat command bar (W9: no glass capsule); W10: minimap is a flat strip, legend lives in an acrylic popover', () => {
    const { container } = render(<StructurePage />);
    const capsule = container.querySelector('.structure-zoombar > .structure-toolbar-capsule');
    expect(capsule?.classList.contains('closure-glass')).toBe(false);
    expect(capsule?.querySelector('[data-zoom-action="in"]')).not.toBeNull();
    // W10 §15.6：命令条按钮 = Fluent subtle（平铺，无描边底）。
    expect(capsule?.querySelector('[data-zoom-action="in"]')?.className).toMatch(/fui-Button/);
    expect(
      container.querySelector('.timeline-minimap')?.classList.contains('closure-acrylic'),
    ).toBe(false);
    // 图例行退役：页面内无常驻图例；按钮开出的 Popover 走共享亚克力。
    expect(container.querySelector('[data-structure-legend]')).toBeNull();
    act(() => {
      fireEvent.click(container.querySelector('[data-toolbar-action="legend"]')!);
    });
    const surface = document.body.querySelector('.structure-legend-popover');
    expect(surface?.classList.contains('closure-acrylic')).toBe(true);
    expect(surface?.querySelector('[data-structure-legend]')).not.toBeNull();
  });

  it('context menu joins the shared floating visual (Fluent MenuPopover acrylic)', () => {
    const { container, getByTestId } = render(<NarrativeTimelinePanel />);
    const card = container.querySelector('.scene-card[data-node-id="s1"]') as HTMLElement;
    fireEvent.contextMenu(card, { clientX: 10, clientY: 10 });
    const menu = getByTestId('timeline-ctx-menu');
    expect(menu.classList.contains('closure-acrylic')).toBe(true);
    expect(menu.classList.contains('fui-MenuPopover')).toBe(true);
  });

  it('overlay carriers fade in via a closure- class (reduced-motion blanket covers them)', () => {
    seed({
      overlayToggles: {
        validation: true,
        displacement: false,
        visibility: false,
        emotion: false,
        pacing: false,
      },
    });
    const { container } = render(<NarrativeTimelinePanel />);
    const badges = container.querySelectorAll('.validation-badges');
    expect(badges.length).toBeGreaterThan(0);
    badges.forEach((b) => expect(b.classList.contains('closure-structure-overlay-in')).toBe(true));
  });
});

describe('W6 empty state → shared EmptyState', () => {
  beforeEach(() => {
    useAppStore.setState({
      creativeFields: {},
      resolvedLocale: 'en-US',
      setAgentPanelOpen: vi.fn(),
      setActivePage: vi.fn(),
    } as never);
  });
  afterEach(() => cleanup());

  it('renders the unified EmptyState while keeping the structure-empty root contract', () => {
    const { container, getByRole } = render(<TimelineEmptyState />);
    const root = container.querySelector('.structure-empty') as HTMLElement;
    expect(root.classList.contains('closure-empty-state')).toBe(true);
    expect(root.getAttribute('data-empty-variant')).toBe('none');
    expect(getByRole('group', { name: 'No narrative structure yet' })).toBe(root);
    expect(root.querySelector('[data-empty-action="open-agent"]')).not.toBeNull();
  });
});

describe('W6 sceneFlash helper', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete document.documentElement.dataset.motion;
  });

  it('adds the flash class, swaps kinds, and clears via the fallback timer', () => {
    vi.useFakeTimers();
    const el = document.createElement('div');
    flashSceneElement(el, 'land');
    expect(el.classList.contains('closure-scene-flash--land')).toBe(true);
    flashSceneElement(el, 'locate');
    expect(el.classList.contains('closure-scene-flash--land')).toBe(false);
    expect(el.classList.contains('closure-scene-flash--locate')).toBe(true);
    vi.advanceTimersByTime(SCENE_FLASH_CLEANUP_MS);
    expect(el.classList.contains('closure-scene-flash--locate')).toBe(false);
  });

  it('missing targets are a no-op', () => {
    expect(() => flashSceneElement(null, 'land')).not.toThrow();
  });

  it('locate scroll is smooth by default and instant under reduced motion', () => {
    expect(locateScrollBehavior()).toBe('smooth');
    document.documentElement.dataset.motion = 'reduced';
    expect(locateScrollBehavior()).toBe('auto');
  });
});
