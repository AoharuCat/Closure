/**
 * W10（design §15.4 / §15.5）：结构页两区可折叠 + 待编排列收窄——集成行为锁。
 *
 * 两区可折叠（§15.4）：
 *   - 区头 = h3.structure-skeleton-title 宿主里的按钮（aria-expanded / aria-controls
 *     / chevron / 标题 + 摘要「N 条线 · M 章」）；收起态存 structureSlice（会话级）。
 *   - **收起 = 裁切不卸载**：区主体 data-collapsed + inert，内容仍在 DOM（共享列宽 /
 *     卷范围跳转 / 小地图内容宽照常）；宿主共享模板不变。
 *   - 任一区收起：AssocLayer 不渲染、46px 关联线带 hidden。
 *   - 「定位选中」/ 校验跳转命中收起区 → 先展开再（下一帧）滚动；同一场景另一区可见
 *     时直接滚可见实例、不动收起态。
 *
 * 待编排列收窄（§15.5）：全书零待编排 → 宿主模板末轨 56px + 两区列头竖排「待编排」
 * + 计数 0（泳道格仍是拖放目标）；有待编排即恢复 220 与横排标签。
 *
 * Run: `cd apps/desktop/client/ui && npx vitest run structureZonesW10`
 * (never repo-root npx vitest — jsdom env lost — testing-discipline)
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  episodeOutlinesSchema,
  sceneGraphSchema,
  type SceneGraph,
} from '@closure/shared-contracts';
import { StructurePage } from '../src/features/structure/StructurePage';
import { sharedColumnTracks } from '../src/features/structure/timelineGeometry';
import {
  PENDING_CHAPTER_SENTINEL,
  WORKBENCH_GEOMETRY,
} from '../src/features/structure/workbenchLayout';
import { useAppStore } from '../src/shared/store/appStore';

const EPISODES = () =>
  episodeOutlinesSchema.parse([
    { id: 'e0', index: 0, title: '第一章' },
    { id: 'e1', index: 1, title: '第二章' },
    { id: 'e2', index: 2, title: '第三章' },
  ]);

/** 两线三章，全部场景已归章（零待编排）。 */
function scheduledGraph(): SceneGraph {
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
        presentationOrder: { chapter: 1, pos: 0 },
      },
      {
        id: 's3',
        lineTags: ['l_main'],
        storyTime: 3,
        role: 'normal',
        presentationOrder: { chapter: 2, pos: 0 },
      },
    ],
    edges: [],
  });
}

/** 同上 + 一枚待编排场景。 */
function graphWithPending(): SceneGraph {
  const g = scheduledGraph();
  return sceneGraphSchema.parse({
    ...g,
    nodes: [
      ...g.nodes,
      {
        id: 'p1',
        lineTags: ['l_side'],
        storyTime: 4,
        role: 'normal',
        presentationOrder: { chapter: PENDING_CHAPTER_SENTINEL, pos: 0 },
      },
    ],
  });
}

function seed(graph: SceneGraph = scheduledGraph(), extra: Record<string, unknown> = {}) {
  useAppStore.setState({
    creativeFields: { scene_graph: graph, episode_outlines: EPISODES() },
    overlayToggles: {
      validation: false,
      displacement: true,
      visibility: true,
      emotion: false,
      pacing: false,
    },
    resolvedLocale: 'en-US',
    selectedNodeId: null,
    focusedLineId: null,
    focusIssueTargets: null,
    highlightNodeIds: [],
    pendingStructureHighlight: [],
    canvasZoom: 1,
    structureZonesCollapsed: { causal: false, workbench: false },
    ...extra,
  } as never);
}

function toggleZone(zone: 'causal' | 'workbench') {
  act(() => {
    useAppStore.getState().toggleStructureZone(zone);
  });
}

function body(container: HTMLElement, zone: 'causal' | 'workbench'): HTMLElement {
  const el = container.querySelector(`[data-zone-body="${zone}"]`) as HTMLElement | null;
  expect(el, `${zone} zone body`).not.toBeNull();
  return el!;
}

describe('W10 §15.4 / WP-1 anti-stacking zone headers & clip-preserving collapse', () => {
  beforeEach(() => seed());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAppStore.setState({ structureZonesCollapsed: { causal: false, workbench: false } } as never);
  });

  it('zone headers: zero raw collapsible <button> bars; causal label lives in grid corner, workbench uses lightweight static h3', () => {
    const { container } = render(<StructurePage />);
    expect(container.querySelectorAll('[data-zone-toggle]')).toHaveLength(0);
    expect(container.querySelectorAll('button.structure-zone-toggle')).toHaveLength(0);

    const causalCorner = container.querySelector(
      '.narrative-timeline-corner[data-zone-header="causal"]',
    ) as HTMLElement | null;
    expect(causalCorner).not.toBeNull();
    expect(causalCorner!.textContent).toContain('Causal skeleton');

    const benchHeader = container.querySelector(
      '[data-skeleton="workbench"] h3.structure-skeleton-title[data-zone-header="workbench"]',
    ) as HTMLElement | null;
    expect(benchHeader).not.toBeNull();
    expect(benchHeader!.querySelector('button.structure-zone-toggle')).toBeNull();
    expect(benchHeader!.textContent).toContain('Chapter planning workbench');
    expect(benchHeader!.querySelector('[data-zone-summary]')?.textContent).toBe('3 ch · 3 scenes');
  });

  it('collapse = clip, NOT unmount: body flagged + inert, its content stays in the DOM; shared template untouched', () => {
    const { container } = render(<StructurePage />);
    const canvas = container.querySelector('[data-structure-canvas]') as HTMLElement;
    const templateBefore = canvas.style.gridTemplateColumns;
    const causalCard = container.querySelector(
      '[data-skeleton="causal"] .scene-card[data-node-id="s1"]',
    );
    expect(causalCard).not.toBeNull();

    toggleZone('causal');
    expect(useAppStore.getState().structureZonesCollapsed).toEqual({
      causal: true,
      workbench: false,
    });
    const b = body(container, 'causal');
    expect(b.getAttribute('data-collapsed')).toBe('true');
    expect(b.hasAttribute('inert')).toBe(true);
    // 内容仍挂载（同一节点——不是卸载后重建）：列头（卷范围跳转锚）+ 卡片。
    expect(causalCard!.isConnected).toBe(true);
    expect(b.querySelector('[data-col-value="0"]')).not.toBeNull();
    expect(b.querySelector('.narrative-timeline-grid')).not.toBeNull();
    // 共享列宽单源不受折叠影响。
    expect(canvas.style.gridTemplateColumns).toBe(templateBefore);
    // 工作台未受影响。
    expect(body(container, 'workbench').getAttribute('data-collapsed')).toBe('false');
    expect(body(container, 'workbench').hasAttribute('inert')).toBe(false);

    // 展开回来。
    toggleZone('causal');
    expect(body(container, 'causal').hasAttribute('inert')).toBe(false);
  });

  it('workbench collapse hides its empty-cell hint but keeps the grid mounted', () => {
    const { container } = render(<StructurePage />);
    expect(container.querySelector('.workbench-empty-hint')).not.toBeNull();
    toggleZone('workbench');
    expect(container.querySelector('.workbench-empty-hint')).toBeNull();
    expect(body(container, 'workbench').querySelector('.workbench-grid')).not.toBeNull();
  });

  it('either zone collapsed → AssocLayer not rendered and the 46px gap is hidden; both expanded → back', () => {
    const { container } = render(<StructurePage />);
    const gap = container.querySelector('[data-skeleton-gap]') as HTMLElement;
    expect(container.querySelector('[data-assoc-layer]')).not.toBeNull();
    expect(gap.hidden).toBe(false);

    toggleZone('workbench');
    expect(container.querySelector('[data-assoc-layer]')).toBeNull();
    expect((container.querySelector('[data-skeleton-gap]') as HTMLElement).hidden).toBe(true);

    toggleZone('causal');
    expect(container.querySelector('[data-assoc-layer]')).toBeNull();

    toggleZone('causal');
    toggleZone('workbench');
    expect(container.querySelector('[data-assoc-layer]')).not.toBeNull();
    expect((container.querySelector('[data-skeleton-gap]') as HTMLElement).hidden).toBe(false);
  });

  it('collapse state is session-scoped: survives an unmount → remount of the page', () => {
    const first = render(<StructurePage />);
    toggleZone('causal');
    first.unmount();
    const second = render(<StructurePage />);
    expect(body(second.container, 'causal').getAttribute('data-collapsed')).toBe('true');
    expect(body(second.container, 'causal').hasAttribute('inert')).toBe(true);
  });

  it('toolbar 「定位选中」 into a collapsed zone expands it first, then scrolls (next frame)', async () => {
    seed(scheduledGraph(), {
      selectedNodeId: 's1',
      structureZonesCollapsed: { causal: true, workbench: true },
    });
    const { container } = render(<StructurePage />);
    const card = container.querySelector(
      '[data-skeleton="causal"] [data-node-id="s1"]',
    ) as HTMLElement;
    const spy = vi.spyOn(card, 'scrollIntoView');
    act(() => {
      fireEvent.click(container.querySelector('[data-toolbar-action="locate"]')!);
    });
    // 全部实例都在收起区 → 取文档序首个（因果卡）并展开其区；工作台保持收起。
    expect(useAppStore.getState().structureZonesCollapsed).toEqual({
      causal: false,
      workbench: true,
    });
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    expect(body(container, 'causal').hasAttribute('inert')).toBe(false);
  });

  it('「定位选中」 prefers the instance in an EXPANDED zone (no needless expand)', () => {
    seed(scheduledGraph(), {
      selectedNodeId: 's1',
      structureZonesCollapsed: { causal: true, workbench: false },
    });
    const { container } = render(<StructurePage />);
    const chip = container.querySelector(
      '[data-skeleton="workbench"] [data-node-id="s1"]',
    ) as HTMLElement;
    expect(chip).not.toBeNull();
    const spy = vi.spyOn(chip, 'scrollIntoView');
    fireEvent.click(container.querySelector('[data-toolbar-action="locate"]')!);
    expect(spy).toHaveBeenCalledTimes(1); // 立即滚（可见实例无需等一帧）
    expect(useAppStore.getState().structureZonesCollapsed).toEqual({
      causal: true,
      workbench: false,
    });
  });

  it('校验跳转（focusIssueTargets）into the collapsed causal zone expands it, then scrolls', async () => {
    seed(scheduledGraph(), { structureZonesCollapsed: { causal: true, workbench: false } });
    const { container } = render(<StructurePage />);
    const card = container.querySelector(
      '[data-skeleton="causal"] [data-node-id="s2"]',
    ) as HTMLElement;
    const spy = vi.spyOn(card, 'scrollIntoView');
    act(() => {
      useAppStore.setState({ focusIssueTargets: [{ kind: 'node', id: 's2' }] } as never);
    });
    expect(useAppStore.getState().selectedNodeId).toBe('s2');
    expect(useAppStore.getState().structureZonesCollapsed.causal).toBe(false);
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
  });

  it('详情栏「定位」 prefers the expanded-zone instance; all collapsed → expands the first one, then scrolls', async () => {
    seed(scheduledGraph(), {
      selectedNodeId: 's1',
      structureZonesCollapsed: { causal: true, workbench: false },
    });
    const { container } = render(<StructurePage />);
    const chip = container.querySelector(
      '[data-skeleton="workbench"] [data-node-id="s1"]',
    ) as HTMLElement;
    const chipSpy = vi.spyOn(chip, 'scrollIntoView');
    fireEvent.click(container.querySelector('[data-scene-detail] [data-action="locate"]')!);
    expect(chipSpy).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().structureZonesCollapsed).toEqual({
      causal: true,
      workbench: false,
    });

    act(() => {
      useAppStore.setState({ structureZonesCollapsed: { causal: true, workbench: true } } as never);
    });
    const card = container.querySelector(
      '[data-skeleton="causal"] [data-node-id="s1"]',
    ) as HTMLElement;
    const cardSpy = vi.spyOn(card, 'scrollIntoView');
    act(() => {
      fireEvent.click(container.querySelector('[data-scene-detail] [data-action="locate"]')!);
    });
    expect(useAppStore.getState().structureZonesCollapsed).toEqual({
      causal: false,
      workbench: true,
    });
    await waitFor(() => expect(cardSpy).toHaveBeenCalledTimes(1));
  });
});

describe('W10 §15.5 pending column narrowing', () => {
  afterEach(() => {
    cleanup();
  });

  it('zero pending scenes → 56px track + vertical 「待编排」 + count 0 on BOTH zone headers; lane cells stay drop targets', () => {
    seed(scheduledGraph());
    const { container } = render(<StructurePage />);
    const canvas = container.querySelector('[data-structure-canvas]') as HTMLElement;
    expect(canvas.getAttribute('data-pending-width')).toBe(
      String(WORKBENCH_GEOMETRY.pendingColumnCollapsedWidth),
    );
    expect(canvas.style.gridTemplateColumns).toBe(
      sharedColumnTracks(3, WORKBENCH_GEOMETRY.pendingColumnCollapsedWidth),
    );
    expect(canvas.style.gridTemplateColumns.endsWith(' 56px')).toBe(true);

    const causalHead = container.querySelector(
      '.narrative-timeline-col-header--pending',
    ) as HTMLElement;
    const benchHead = container.querySelector('.workbench-col-header--pending') as HTMLElement;
    for (const head of [causalHead, benchHead]) {
      expect(head.classList.contains('structure-pending-header--narrow')).toBe(true);
      expect(head.classList.contains('structure-pin-right')).toBe(true);
      expect(head.getAttribute('data-pending-narrow')).toBe('true');
      expect(head.querySelector('.structure-pending-vertical')?.textContent).toContain(
        'Unscheduled',
      );
      expect(head.querySelector('[data-pending-count]')?.textContent).toBe('0');
      expect(head.getAttribute('title')).toMatch(/No unscheduled scenes/);
    }
    // 泳道待编排格仍渲染、仍是拖放目标（每线一格，两区各一组）。
    const causalCells = container.querySelectorAll(
      '[data-skeleton="causal"] [data-chapter="pending"]',
    );
    const benchCells = container.querySelectorAll(
      '[data-skeleton="workbench"] [data-chapter="pending"]',
    );
    expect(causalCells).toHaveLength(2);
    expect(benchCells).toHaveLength(2);
    expect(causalCells[0]!.classList.contains('narrative-timeline-drop-target')).toBe(true);
  });

  it('pending scenes present → 220px track + horizontal label, no count chip; narrowing returns when they are scheduled', () => {
    seed(graphWithPending());
    const { container } = render(<StructurePage />);
    const canvas = container.querySelector('[data-structure-canvas]') as HTMLElement;
    expect(canvas.getAttribute('data-pending-width')).toBe(
      String(WORKBENCH_GEOMETRY.pendingColumnWidth),
    );
    expect(canvas.style.gridTemplateColumns).toBe(
      sharedColumnTracks(3, WORKBENCH_GEOMETRY.pendingColumnWidth),
    );
    for (const sel of [
      '.narrative-timeline-col-header--pending',
      '.workbench-col-header--pending',
    ]) {
      const head = container.querySelector(sel) as HTMLElement;
      expect(head.classList.contains('structure-pending-header--narrow')).toBe(false);
      expect(head.hasAttribute('data-pending-narrow')).toBe(false);
      expect(head.querySelector('[data-pending-count]')).toBeNull();
      expect(head.textContent).toContain('Unscheduled');
    }
    // 该场景归章后 → 回到收窄态（同一挂载内随数据切换）。
    act(() => {
      useAppStore.setState({
        creativeFields: { scene_graph: scheduledGraph(), episode_outlines: EPISODES() },
      } as never);
    });
    expect(canvas.getAttribute('data-pending-width')).toBe('56');
    expect(
      container
        .querySelector('.workbench-col-header--pending')!
        .classList.contains('structure-pending-header--narrow'),
    ).toBe(true);
  });
});
