/**
 * F6（2026-09-28 Fluent 2 迁移·结构片）：页级工具条 StructureToolbar 行为测试。
 *
 * 覆盖面（§7.4）：
 *   - 卷范围（仅本卷/全部）：选项来自 volumeBandsFromEpisodes 同源数据；无卷
 *     数据不渲染范围控件（诚实空态纪律）；选卷 → 滚到该卷首列 + 如实范围/
 *     数量摘要（含范围外计数——「不能让作者误以为内容丢失」）。
 *   - 定位选中：无选中禁用不隐匿；选中后滚动到首个实例。
 *   - 显示选项菜单的开关行为面在 curveOverlays/ValidationOverlay（本文件不重复）。
 *
 * Run: `cd apps/desktop/client/ui && pnpm test structureToolbar`
 * (never repo-root npx vitest — jsdom env lost — testing-discipline)
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  episodeOutlinesSchema,
  sceneGraphSchema,
  type SceneGraph,
} from '@closure/shared-contracts';
import { authorGraph } from '../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';
import { StructurePage } from '../src/features/structure/StructurePage';
import { useTourStore } from '../src/features/tour/tourStore';
import { useAppStore } from '../src/shared/store/appStore';

/** 两卷：ph1 → 章 0–3（4 章 2 场景），ph2 → 章 4–7（4 章 1 场景）。 */
const EPISODES = () =>
  episodeOutlinesSchema.parse(
    Array.from({ length: 8 }, (_, i) => ({
      id: `e${i}`,
      index: i,
      title: `第${i + 1}章`,
      phase_ref: i < 4 ? 'ph1' : 'ph2',
    })),
  );

function graph(): SceneGraph {
  return sceneGraphSchema.parse({
    lines: [{ id: 'l1', name: '主线', topology_role: 'converging', is_main_thread: true }],
    nodes: [
      // 卷一（章 0/1）两场景 + 卷二（章 5）一场景。
      {
        id: 's1',
        lineTags: ['l1'],
        storyTime: 1,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 0 },
      },
      {
        id: 's2',
        lineTags: ['l1'],
        storyTime: 2,
        role: 'normal',
        presentationOrder: { chapter: 1, pos: 0 },
      },
      {
        id: 's3',
        lineTags: ['l1'],
        storyTime: 3,
        role: 'normal',
        presentationOrder: { chapter: 5, pos: 0 },
      },
    ],
    edges: [],
  });
}

const OUTLINE = {
  phases: [
    { id: 'ph1', title: 'Volume 1' },
    { id: 'ph2', title: 'Volume 2' },
  ],
};

function seed(over: Record<string, unknown> = {}) {
  useTourStore.setState({ active: false, stepIndex: 0 });
  useAppStore.setState({
    creativeFields: {
      scene_graph: graph(),
      episode_outlines: EPISODES(),
      outline: OUTLINE,
    },
    resolvedLocale: 'en-US',
    structureOrder: 'chapter',
    canvasZoom: 1,
    selectedNodeId: null,
    ...over,
  } as any);
}

/** Fluent Dropdown 根是包裹 div（className 落根），触发钮是其内 button[role=combobox]。 */
function scopeTrigger(container: HTMLElement): HTMLButtonElement {
  const trigger = container.querySelector(
    '.structure-toolbar-scope button[role="combobox"]',
  ) as HTMLButtonElement | null;
  expect(trigger, 'scope dropdown trigger present').not.toBeNull();
  return trigger!;
}

/** jsdom 无布局——scrollIntoView 在 setup.ts 已 stub；以 **元素级 own-property spy**
 * 断言滚动语义（Fluent/Tabster 运行时会重排 prototype 的 scrollIntoView——文件级
 * prototype spy 会被顶掉漏记，per-element mock 免疫该重排）。 */
function spyScrollIntoView(el: HTMLElement) {
  return vi.spyOn(el, 'scrollIntoView');
}

/** nwsapi 属性选择器在 Fluent portal 变更后有缓存失真（',data-x,,' 报错）——
 * 以 tag 扫 + hasAttribute 兜底（语义同 [data-…]）。 */
function byAttr(root: ParentNode, attr: string): HTMLElement | null {
  return Array.from(root.querySelectorAll('span')).find((el) => el.hasAttribute(attr)) ?? null;
}

describe('F6 StructureToolbar — volume scope (view/range)', () => {
  beforeEach(() => seed());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders the scope dropdown with All + one option per volume (band-derived)', () => {
    const { container } = render(<StructurePage />);
    fireEvent.click(scopeTrigger(container));
    // 选项 = 全部 + 两卷（portal 挂 body）。
    const options = Array.from(document.body.querySelectorAll('[role="option"]'));
    expect(options.map((o) => o.textContent)).toEqual(['All', 'Volume 1', 'Volume 2']);
  });

  it('selecting a volume scrolls to its first chapter column and shows an honest summary', () => {
    const { container } = render(<StructurePage />);
    // 滚动目标元素先取（React 就地更新节点——own-property spy 跨 rerender 稳定）。
    const colHeader = container.querySelector('[data-col-value="4"]') as HTMLElement;
    expect(colHeader).not.toBeNull();
    const spy = spyScrollIntoView(colHeader);
    fireEvent.click(scopeTrigger(container));
    fireEvent.click(document.body.querySelectorAll('[role="option"]')[2]); // Volume 2
    // 滚动语义：卷二首列（章 4 因果列头），inline 锚定 start（§7.4「仅本卷」导航面）。
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ block: 'nearest', inline: 'start' });
    // 摘要（CR-8 措辞定稿）：聚焦开头 + 明示「导航聚焦，未隐藏内容」；卷二 4 章 1 场景
    // + 范围外 4 章 2 场景（s1/s2 在卷一——如实标注，不假装内容消失）。
    const summary = byAttr(container, 'data-scope-summary');
    expect(summary?.textContent).toContain('Focused on “Volume 2”');
    expect(summary?.textContent).toContain('nothing hidden');
    expect(summary?.textContent).toContain('4 ch / 2 scenes outside');
    expect(summary?.textContent).toContain('1 scenes');
  });

  it('no volume data (no phases) → no scope control on the bar (honest absence)', () => {
    useAppStore.setState({
      creativeFields: {
        scene_graph: graph(),
        episode_outlines: EPISODES(),
        outline: { phases: [] },
      },
    } as any);
    const { container } = render(<StructurePage />);
    expect(container.querySelector('.structure-toolbar-scope')).toBeNull();
  });

  it('stale scope (phase removed from outline) degrades to All — no ghost selection', () => {
    const { container } = render(<StructurePage />);
    fireEvent.click(scopeTrigger(container));
    fireEvent.click(document.body.querySelectorAll('[role="option"]')[2]); // Volume 2
    expect(byAttr(container, 'data-scope-summary')).not.toBeNull();
    // 大纲演进：ph2 被删 → scope 悬空归 All（摘要消失、选项只剩 All + Volume 1）。
    // act 包裹：store 写在 fireEvent 之外，React 渲染需显式冲刷（防断言先于 rerender）。
    act(() => {
      useAppStore.setState({
        creativeFields: {
          scene_graph: graph(),
          episode_outlines: EPISODES(),
          outline: { phases: [{ id: 'ph1', title: 'Volume 1' }] },
        },
      } as any);
    });
    expect(byAttr(container, 'data-scope-summary')).toBeNull();
    // CR-7（F6 三层 CR）：降级不只摘要消失——选项列表也收缩为「All + 存留卷」，
    // 幽灵 Volume 2 选项回归时本断言红（注释声称的验证至此有实际断言）。
    fireEvent.click(scopeTrigger(container));
    expect(
      Array.from(document.body.querySelectorAll('[role="option"]')).map((o) => o.textContent),
    ).toEqual(['All', 'Volume 1']);
  });
});

describe('F6 StructureToolbar — locate selected (§7.4)', () => {
  beforeEach(() => seed());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('disabled without a selection; stays visible (不隐匿)', () => {
    const { container } = render(<StructurePage />);
    const locate = container.querySelector('[data-toolbar-action="locate"]') as HTMLButtonElement;
    expect(locate).not.toBeNull();
    expect(locate.disabled).toBe(true);
  });

  it('with a selection: scrolls the first instance of the scene into view (popover outside-click must not eat the selection first)', () => {
    seed({ selectedNodeId: 's3' });
    const { container } = render(<StructurePage />);
    // s3 的卡（causal 侧文档序首个实例）先取、元素级 spy（见 helper 注）。
    const card = container.querySelector('[data-node-id="s3"]') as HTMLElement;
    expect(card).not.toBeNull();
    const spy = spyScrollIntoView(card);
    const locate = container.querySelector('[data-toolbar-action="locate"]') as HTMLButtonElement;
    expect(locate.disabled).toBe(false);
    fireEvent.click(locate);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); // W6：定位平滑滚动
    // 定位不清选中（外点关闭豁免——见 SceneEditPopover onClick 注）。
    expect(useAppStore.getState().selectedNodeId).toBe('s3');
  });
});

describe('WP-1 anti-stacking unified toolbar, StoryTime diagnostics & Chapter 4 centering', () => {
  beforeEach(() => seed());
  afterEach(() => {
    cleanup();
    useTourStore.setState({ active: false, stepIndex: 0 });
    vi.restoreAllMocks();
  });

  it('renders a single unified primary TabList (Chapter order | Story time | Foreshadowing) and enables Foreshadowing in Display options', () => {
    const { container } = render(<StructurePage />);
    const headerTabLists = container.querySelectorAll('.structure-header [role="tablist"]');
    expect(headerTabLists).toHaveLength(1);
    expect(screen.getByRole('tab', { name: 'Chapter order' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Story time' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Foreshadowing' })).toBeTruthy();

    const overlaysBtn = container.querySelector(
      '[data-toolbar-action="display-options"]',
    ) as HTMLButtonElement;
    expect(overlaysBtn).not.toBeNull();
    fireEvent.click(overlaysBtn);
    const foreshadowItem = document.body.querySelector(
      '[data-overlay-key="foreshadow"]',
    ) as HTMLElement | null;
    expect(foreshadowItem).not.toBeNull();
    expect(foreshadowItem!.getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(foreshadowItem!);

    const authorView = container.querySelector(
      '.closure-foreshadow-structure__author',
    ) as HTMLElement | null;
    expect(authorView).not.toBeNull();
    expect(authorView!.hidden).toBe(false);
  });

  it('merges StoryTime filters into the unified top toolbar and hides raw calendarId/domainId/revision behind a diagnostic trigger', () => {
    const raw = authorGraph();
    raw.narrativeTime!.anchors.forEach((a) => {
      a.original.precision =
        a.value.kind === 'approximate'
          ? 'approximate'
          : a.value.kind === 'unknown'
            ? 'unknown'
            : 'day';
    });
    raw.narrativeTime!.plans[0].original.precision = 'subday';
    raw.narrativeTime!.anchors[0].original.precision = 'subday';
    raw.narrativeTime!.anchors[0].original.unit = 'hour';
    raw.narrativeTime!.anchors[0].value = { kind: 'exact', tick: '0', quantum: '100' };
    const g = sceneGraphSchema.parse(raw);
    const source = {
      work: { namespace: 'project' as const, workId: 'w1', registryId: '10001' },
      domain: 'project-document' as const,
      sourceId: 'project.yaml',
      clock: 'project-document-version' as const,
      revision: '9',
      contentHash: 'a'.repeat(64),
    };
    seed({
      structureOrder: 'story',
      creativeFields: { scene_graph: g, episode_outlines: EPISODES(), outline: OUTLINE },
      sceneGraphCommitted: { graph: g, source },
      sceneGraphDraft: null,
    });

    const { container } = render(<StructurePage />);
    expect(container.querySelector('[data-story-time-toolbar]')).not.toBeNull();
    expect(container.querySelector('.closure-story-time__toolbar')).toBeNull();

    const domainHeadings = Array.from(
      container.querySelectorAll('.closure-story-time__domain-title h3'),
    );
    expect(domainHeadings.length).toBeGreaterThan(0);
    for (const h of domainHeadings) {
      expect(h.textContent).not.toContain('domain-');
      expect(h.textContent).not.toContain('revision');
    }
    expect(
      container.querySelector(
        '.closure-story-time__domain .closure-story-time__diagnostic-trigger',
      ),
    ).not.toBeNull();
  });

  it('centers the selected chapter node horizontally in .structure-scroll when SceneDetailPane opens and centers Chapter 4 on Tour Stop 2', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });

    const { container } = render(<StructurePage />);
    const page = container.querySelector('.structure-page.structure-scroll') as HTMLElement;
    expect(page).not.toBeNull();
    expect(
      container.querySelector('[data-tour-target="tour-structure-ch4-anchor"]'),
    ).not.toBeNull();

    Object.defineProperty(page, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(page, 'scrollWidth', { value: 2400, configurable: true });
    Object.defineProperty(page, 'scrollLeft', { value: 0, configurable: true, writable: true });
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 800,
      height: 600,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    const s3Card = container.querySelector(
      '[data-skeleton="causal"] [data-node-id="s3"]',
    ) as HTMLElement;
    vi.spyOn(s3Card, 'getBoundingClientRect').mockReturnValue({
      left: 720,
      top: 100,
      width: 160,
      height: 60,
      right: 880,
      bottom: 160,
      x: 720,
      y: 100,
      toJSON: () => ({}),
    } as DOMRect);

    act(() => {
      useAppStore.setState({ selectedNodeId: 's3' } as any);
    });
    act(() => {
      while (rafCallbacks.length > 0) rafCallbacks.shift()!(16);
    });
    // Target center (720 + 80 = 800) - page center (400) = +400 horizontal centering shift.
    expect(page.scrollLeft).toBe(400);

    const ch4Anchor = container.querySelector(
      '[data-tour-target="tour-structure-ch4-anchor"]',
    ) as HTMLElement;
    const ch4Spy = spyScrollIntoView(ch4Anchor);
    act(() => {
      useTourStore.setState({ active: true, stepIndex: 1 });
    });
    expect(ch4Spy).toHaveBeenCalledWith({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  });
});
