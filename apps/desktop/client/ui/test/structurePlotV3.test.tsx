/**
 * Wave 8A Batch 8A.3 — Structure V3 UI verification suite:
 *  - Five-family 22-subtype lane grouping + collapsible family headers + MICE/hue preservation + supply edge gating
 *  - `structureChapterFocus` auto-scroll (including empty chapter slot), range highlight, clear & return-to-outline
 *  - Direct `.structure-canvas` subgrid child invariant for StoryUnitSubBand, EmotionalReservoirBand, ForeshadowRadarBand
 *  - Full-granularity (`chapter` / `episode` / `scene`) EmotionalReservoirBand + 4 diagnostic capsules + intentional variance override persistence
 *  - ForeshadowRadarBand activation, lifeline markers (`🌱`/`🌿`/`💥`), `🫏 断草 +N 章` overdue + 1-click feed beat
 *  - `🎭 反转公平性三件套` in SceneDetailPane, ValidationOverlay, PromiseDetailPane + 1-click forward-plant Fluent Dialog
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  episodeOutlinesSchema,
  outlineV2Schema,
  promiseRegistrySchema,
  sceneGraphSchema,
  type EpisodeOutline,
  type OutlineV2,
  type PromiseRegistry,
  type SceneGraph,
} from '@closure/shared-contracts';
import { StructurePage } from '../src/features/structure/StructurePage';
import { buildSupplyArrowhead, buildSupplyEdgePath } from '../src/features/structure/EdgeLayer';
import { buildReservoirBandModel } from '../src/features/structure/reservoirBandModel';
import { PromiseDetailPane } from '../src/features/foreshadow/PromiseDetailPane';
import { createPromiseDraftController } from '../src/features/foreshadow/promiseDraftState';
import { buildPromiseUiModel } from '../src/features/foreshadow/promiseUiModel';
import { promiseText } from '../src/features/foreshadow/promiseMessages';
import { sharedColumnTracks } from '../src/features/structure/timelineGeometry';
import { pendingColumnWidthFor } from '../src/features/structure/workbenchLayout';
import { useTourStore } from '../src/features/tour/tourStore';
import { useAppStore } from '../src/shared/store/appStore';
import { DEFAULT_BAND_TOGGLES } from '../src/shared/store/structureSlice';

function buildEpisodes(): EpisodeOutline[] {
  return episodeOutlinesSchema.parse([
    {
      id: 'ep-0',
      index: 0,
      title: '试炼初启',
      phase_ref: 'ph-1',
      unit_ref: 'u-1',
      unit_phase: 'setup',
      selling_point_beat: true,
    },
    {
      id: 'ep-1',
      index: 1,
      title: '暗流渐起',
      phase_ref: 'ph-1',
      unit_ref: 'u-1',
      unit_phase: 'escalate',
      selling_point_beat: true,
    },
    {
      // Empty of SceneNodes intentionally to test empty-slot focus scroll!
      id: 'ep-2',
      index: 2,
      title: '暴风雨前',
      phase_ref: 'ph-1',
      unit_ref: 'u-1',
      unit_phase: 'climax',
    },
    {
      id: 'ep-3',
      index: 3,
      title: '假面揭穿',
      phase_ref: 'ph-1',
      unit_ref: 'u-2',
      unit_phase: 'setup',
      conflict_chain: {
        twist_type: '人物反差·目的转折',
      },
    },
    {
      id: 'ep-4',
      index: 4,
      title: '无钩收尾',
      phase_ref: 'ph-1',
      unit_ref: 'u-2',
      unit_phase: 'climax',
    },
    {
      id: 'ep-5',
      index: 5,
      title: '余波断粮',
      phase_ref: 'ph-1',
      unit_ref: 'u-3',
      unit_phase: 'setup',
    },
    {
      id: 'ep-6',
      index: 6,
      title: '漫长平淡',
      phase_ref: 'ph-1',
      unit_ref: 'u-3',
      unit_phase: 'escalate',
    },
  ]);
}

function buildOutline(): OutlineV2 {
  return outlineV2Schema.parse({
    phases: [
      {
        id: 'ph-1',
        title: '第一卷 · 暗潮',
        story_units: [
          {
            id: 'u-1',
            phase_ref: 'ph-1',
            title: '宗门试炼',
            estimated_episodes: 3,
            plot_mode: '冲突对抗',
          },
          {
            id: 'u-2',
            phase_ref: 'ph-1',
            title: '假面博弈',
            estimated_episodes: 2,
            plot_mode: '冲突对抗',
          },
          {
            id: 'u-3',
            phase_ref: 'ph-1',
            title: '血脉觉醒',
            estimated_episodes: 2,
            plot_mode: '冲突对抗',
          },
        ],
      },
    ],
  });
}

function buildGraph(): SceneGraph {
  return sceneGraphSchema.parse({
    lines: [
      {
        id: 'l-main',
        name: '主角复仇线',
        topology_role: 'converging',
        is_main_thread: true,
        mice_type: '事件',
        line_family: 'continuous',
        line_function: '持续线·递进连续',
      },
      {
        id: 'l-prereq',
        name: '古剑寻宝线',
        topology_role: 'converging',
        mice_type: '物品',
        line_family: 'prerequisite',
        line_function: '前提线·工具前提',
        supplies_prerequisite_for: ['l-main', 's-twist'],
      },
      {
        id: 'l-delay',
        name: '榜单攀升线',
        topology_role: 'converging',
        line_family: 'delayed',
        line_function: '延时线·阶梯延迟',
      },
      {
        id: 'l-foreshadow',
        name: '黑手暗线',
        topology_role: 'converging',
        line_family: 'foreshadowing',
        line_function: '伏笔线·信息解决',
      },
      {
        id: 'l-side',
        name: '炼丹调剂线',
        topology_role: 'side',
        line_family: 'pacing_side',
        line_function: '支线·职业支线',
      },
    ],
    nodes: [
      {
        id: 's-1',
        title: '入宗立威',
        lineTags: ['l-main'],
        episodeId: 'ep-0',
        storyTime: 1,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 0 },
        assetRefs: ['char-disguiser'],
      },
      {
        id: 's-prereq-1',
        title: '秘境得剑',
        lineTags: ['l-prereq'],
        episodeId: 'ep-1',
        storyTime: 2,
        role: 'normal',
        presentationOrder: { chapter: 1, pos: 0 },
      },
      {
        id: 's-twist',
        title: '恩师撕破假面',
        lineTags: ['l-main', 'l-foreshadow'],
        episodeId: 'ep-3',
        storyTime: 4,
        role: 'core-anchor',
        outcomeType: '反转',
        presentationOrder: { chapter: 3, pos: 0 },
        assetRefs: ['char-disguiser'],
      },
      {
        id: 's-side-1',
        title: '丹房闲话',
        lineTags: ['l-side'],
        episodeId: 'ep-4',
        storyTime: 5,
        role: 'normal',
        pacingRole: '喘息',
        presentationOrder: { chapter: 4, pos: 0 },
      },
    ],
    edges: [{ id: 'e-1', from: 's-1', to: 's-twist', type: 'CAUSAL' }],
  });
}

function buildAssetCards() {
  return [
    {
      id: 'char-disguiser',
      type: 'character',
      name: '白衣长老',
      basics: { functionalRole: '伪装人物' },
      masqueradeIdentities: [
        {
          personaId: 'mask-1',
          codename: '慈和师尊',
          layer: 'surface_mundane',
          status: 'tightly_hidden',
        },
      ],
    },
    {
      id: 'char-unbound-mask',
      type: 'character',
      name: '黑市掌柜',
      basics: { functionalRole: '伪装人物' },
      masqueradeIdentities: [
        {
          personaId: 'mask-2',
          codename: '暗阁密使',
          layer: 'mid_alias',
          status: 'suspected_tension',
        },
      ],
    },
  ];
}

function buildPromises(): PromiseRegistry {
  return promiseRegistrySchema.parse({
    promises: [
      {
        id: 'p-overdue',
        title: '玉佩裂纹之谜',
        summary: '第一章出现的玉佩裂纹久未回响',
        status: 'open',
        statusOrigin: 'author',
        paused: false,
        importance: 0.9,
        cadenceChapters: 2,
      },
      {
        id: 'p-healthy',
        title: '宗门大比约定',
        summary: '中段推进中的约定',
        status: 'open',
        statusOrigin: 'author',
        paused: false,
        importance: 0.6,
        cadenceChapters: 4,
      },
      {
        id: 'p-extra',
        title: '丹炉残页',
        summary: '第三条用于测试折叠展开',
        status: 'open',
        statusOrigin: 'author',
        paused: false,
        importance: 0.4,
      },
    ],
    arrangements: [
      {
        id: 'arr-1',
        promiseId: 'p-overdue',
        episodeId: 'ep-0',
        kind: 'plant',
        note: '初次显现裂纹',
      },
      { id: 'arr-2', promiseId: 'p-healthy', episodeId: 'ep-1', kind: 'plant', note: '立下约战' },
      { id: 'arr-3', promiseId: 'p-healthy', episodeId: 'ep-4', kind: 'advance', note: '赛前挑衅' },
      { id: 'arr-4', promiseId: 'p-extra', episodeId: 'ep-1', kind: 'plant', note: '拾获残页' },
    ],
    beats: [],
    occurrences: [],
    version: 1,
    updatedBy: 'user',
  });
}

function seedStore(overrides: Record<string, unknown> = {}) {
  useTourStore.setState({ active: false, stepIndex: 0 });
  const graph = buildGraph();
  const episodes = buildEpisodes();
  const outline = buildOutline();

  // Set currentProject first so projectSubscription's reset fires before we seed creativeFields
  useAppStore.setState({
    currentProject: {
      name: 'V3测试作品',
      path: 'C:/mock/v3-project',
    },
  } as any);

  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    activePage: 'structure',
    structureOrder: 'chapter',
    canvasZoom: 1,
    selectedNodeId: null,
    focusedLineId: null,
    lineGroupingMode: 'topology',
    bandToggles: { ...DEFAULT_BAND_TOGGLES },
    structureChapterFocus: null,
    outlineJumpTarget: null,
    overlayToggles: {
      validation: false,
      displacement: true,
      visibility: true,
      emotion: false,
      pacing: false,
    },
    structureZonesCollapsed: { causal: false, workbench: false },
    creativeFields: {
      scene_graph: graph,
      episode_outlines: episodes,
      outline,
      asset_cards: buildAssetCards(),
      promise_registry: buildPromises(),
      creative_brief: {
        rawRequirement: '测试需求',
        structure_strictness: 'commercial_tight',
        core_selling_point: '越级反杀',
        primary_plot_modes: ['升级试炼'],
        plot_ruler_profile: {
          sellingPointMaxStarvationChapters: 2,
        },
      },
      emotion_curve: {
        unit: 'chapter',
        points: [
          { refId: 'ep-0', sceneMood: '平淡起手', sceneVad: { v: 0.05, a: 0.1, d: 0.0 } },
          // Rebound without prior deep dip -> triggers unearned_payoff!
          { refId: 'ep-1', sceneMood: '突兀大爽', sceneVad: { v: 0.85, a: 0.8, d: 0.75 } },
          { refId: 'ep-2', sceneMood: '深渊压迫', sceneVad: { v: -0.65, a: 0.6, d: -0.5 } },
          { refId: 'ep-3', sceneMood: '反转爆破', sceneVad: { v: 0.72, a: 0.9, d: 0.65 } },
        ],
      },
    },
    ...overrides,
  } as any);
}

describe('Wave 8A Batch 8A.3 — Structure V3 UI', () => {
  beforeEach(() => {
    seedStore();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('switches topology vs five-families grouping, preserves MICE/hues, collapses groups, and gates supply edges', () => {
    const { container } = render(<StructurePage />);

    // Single primary tablist invariant in header remains unbroken
    expect(container.querySelectorAll('.structure-header [role="tablist"]')).toHaveLength(1);

    // Default quiet entry: supply edges are NOT rendered when toggle is off and nothing hovered/selected
    expect(container.querySelectorAll('[data-supply-edge-id]')).toHaveLength(0);

    // Switch to five-families grouping via toolbar
    const fiveFamiliesBtn = container.querySelector(
      '[data-line-grouping="five-families"]',
    ) as HTMLButtonElement;
    expect(fiveFamiliesBtn).not.toBeNull();
    fireEvent.click(fiveFamiliesBtn);
    expect(useAppStore.getState().lineGroupingMode).toBe('five-families');

    // All 5 canonical family groups render with headers
    const familyHeaders = Array.from(container.querySelectorAll('[data-family-group]')).map((el) =>
      el.getAttribute('data-family-group'),
    );
    expect(familyHeaders).toEqual([
      'continuous',
      'prerequisite',
      'delayed',
      'foreshadowing',
      'pacing_side',
    ]);

    // MICE micro-badge & lane hue class preserved on 160px sticky header
    const mainLane = container.querySelector('[data-lane-id="l-main"]') as HTMLElement;
    expect(mainLane).not.toBeNull();
    expect(mainLane.className).toMatch(/lane-hue--c\d+/);
    expect(mainLane.querySelector('[data-mice-type="事件"]')).not.toBeNull();

    // Prerequisite lane shows 🔑 mark and subtype label
    const prereqLane = container.querySelector('[data-lane-id="l-prereq"]') as HTMLElement;
    expect(prereqLane.querySelector('[data-lane-supplies="true"]')).not.toBeNull();
    expect(prereqLane.querySelector('[data-lane-subtype="工具前提"]')).not.toBeNull();

    // Collapse the prerequisite family group -> hides its timeline lane row
    fireEvent.click(
      container.querySelector('[data-family-toggle="prerequisite"]') as HTMLButtonElement,
    );
    expect(
      container.querySelector('.narrative-timeline-lane-label[data-lane-id="l-prereq"]'),
    ).toBeNull();
    // Re-expand
    fireEvent.click(
      container.querySelector('[data-family-toggle="prerequisite"]') as HTMLButtonElement,
    );
    expect(
      container.querySelector('.narrative-timeline-lane-label[data-lane-id="l-prereq"]'),
    ).not.toBeNull();

    // Hovering prerequisite lane reveals its amber-gold supply edges + midpoint FluentIcon key
    fireEvent.mouseEnter(
      container.querySelector(
        '.narrative-timeline-lane-label[data-lane-id="l-prereq"]',
      ) as HTMLElement,
    );
    const hoveredSupplyEdges = container.querySelectorAll('[data-supply-edge-id]');
    expect(hoveredSupplyEdges.length).toBeGreaterThanOrEqual(1);
    const midpointKey = container.querySelector('[data-supply-midpoint="key"]');
    expect(midpointKey).not.toBeNull();
    expect(midpointKey?.querySelector('svg')).not.toBeNull();
    expect(midpointKey?.textContent).not.toContain('🔑');

    fireEvent.mouseLeave(
      container.querySelector(
        '.narrative-timeline-lane-label[data-lane-id="l-prereq"]',
      ) as HTMLElement,
    );
    expect(container.querySelectorAll('[data-supply-edge-id]')).toHaveLength(0);

    // Toggling bandToggles.supplyEdges on keeps supply edges visible globally
    act(() => {
      useAppStore.getState().toggleBand('supplyEdges');
    });
    expect(container.querySelectorAll('[data-supply-edge-id]').length).toBeGreaterThanOrEqual(1);
  });

  it('auto-scrolls structureChapterFocus even on empty chapter slots, highlights range, and jumps back to outline', () => {
    const { container } = render(<StructurePage />);

    // Chapter 2 (ep-2) intentionally has ZERO SceneNodes — verify column header exists and receives scrollIntoView
    const emptyColHeader = container.querySelector('[data-col-value="2"]') as HTMLElement;
    expect(emptyColHeader).not.toBeNull();
    const scrollSpy = vi.spyOn(emptyColHeader, 'scrollIntoView');

    act(() => {
      useAppStore.getState().setStructureChapterFocus({
        phaseId: 'ph-1',
        unitId: 'u-1',
        chapterFrom: 2,
        chapterTo: 3,
        label: '宗门试炼',
      });
    });

    expect(scrollSpy).toHaveBeenCalled();
    expect(container.querySelector('[data-structure-focus-banner="true"]')).not.toBeNull();
    expect(container.querySelector('[data-col-value="2"]')?.getAttribute('data-focus-range')).toBe(
      'true',
    );
    expect(container.querySelector('[data-col-value="3"]')?.getAttribute('data-focus-range')).toBe(
      'true',
    );
    expect(
      container.querySelector('[data-col-value="0"]')?.getAttribute('data-focus-range'),
    ).toBeNull();

    // Clicking [↩ 返回大纲] calls setOutlineJumpTarget + setActivePage('outline')
    fireEvent.click(
      container.querySelector('[data-focus-action="return-outline"]') as HTMLButtonElement,
    );
    expect(useAppStore.getState().activePage).toBe('outline');
    expect(useAppStore.getState().outlineJumpTarget).toEqual({
      section: 'storyUnit',
      phaseId: 'ph-1',
      unitId: 'u-1',
    });

    // Clicking [✕ 清除聚焦] clears structureChapterFocus
    fireEvent.click(
      container.querySelector('[data-focus-action="clear-focus"]') as HTMLButtonElement,
    );
    expect(useAppStore.getState().structureChapterFocus).toBeNull();
    expect(container.querySelector('[data-structure-focus-banner="true"]')).toBeNull();
  });

  it('mounts StoryUnitSubBand, EmotionalReservoirBand, and ForeshadowRadarBand as direct subgrid children of .structure-canvas without altering column tracks', () => {
    const { container } = render(<StructurePage />);
    const canvas = container.querySelector('[data-structure-canvas]') as HTMLElement;
    const expectedTemplate = sharedColumnTracks(7, pendingColumnWidthFor(0));
    expect(canvas.style.gridTemplateColumns).toBe(expectedTemplate);

    // Quiet first entry: all 3 bands off by default
    expect(canvas.querySelectorAll(':scope > [data-subgrid-band]')).toHaveLength(0);

    act(() => {
      useAppStore.getState().setBandToggles({
        storyUnits: true,
        reservoir: true,
        foreshadowRadar: true,
      });
    });

    const directBands = Array.from(canvas.querySelectorAll(':scope > [data-subgrid-band]')).map(
      (el) => el.getAttribute('data-subgrid-band'),
    );
    expect(directBands).toEqual(['storyUnits', 'reservoir', 'foreshadowRadar']);
    // Column track template stays strictly untouched
    expect(canvas.style.gridTemplateColumns).toBe(expectedTemplate);
  });

  it('renders EmotionalReservoirBand across chapter/episode/scene granularities, all 4 diagnostics, and persists intentional variance override', () => {
    act(() => {
      // Clear open high-importance (>= 0.75) promises & unclosed continuation lines so post_climax_void_risk triggers cleanly
      const baseGraph = buildGraph();
      const closedGraph = sceneGraphSchema.parse({
        ...baseGraph,
        lines: baseGraph.lines
          .filter((l) => l.id !== 'l-delay')
          .map((l) => (l.id === 'l-main' ? { ...l, convergence_target: 's-twist' } : l)),
      });
      useAppStore.setState((s) => ({
        bandToggles: { ...s.bandToggles, reservoir: true },
        creativeFields: {
          ...s.creativeFields,
          scene_graph: closedGraph,
          promise_registry: promiseRegistrySchema.parse({
            promises: [
              {
                id: 'p-settled',
                title: '已兑现的高权重目标',
                summary: '高潮兑现后缺少新悬念锚',
                status: 'fulfilled',
                statusOrigin: 'author',
                paused: false,
                importance: 0.9,
              },
            ],
            arrangements: [],
            beats: [],
            occurrences: [],
            version: 1,
            updatedBy: 'user',
          }),
        },
      }));
    });
    const { container } = render(<StructurePage />);

    // Bipolar compress (<0) and rebound (>0) cells + arousal dots render cleanly
    expect(
      container.querySelector('[data-reservoir-col="1"]')?.getAttribute('data-reservoir-polarity'),
    ).toBe('rebound');
    expect(
      container.querySelector('[data-reservoir-col="2"]')?.getAttribute('data-reservoir-polarity'),
    ).toBe('compress');
    expect(
      container.querySelector('[data-reservoir-col="2"] [data-reservoir-bar="compress"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-reservoir-col="1"] [data-reservoir-bar="rebound"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-reservoir-col="2"] [data-reservoir-arousal]'),
    ).not.toBeNull();

    // All 4 diagnostic capsules are present
    expect(container.querySelector('[data-reservoir-diag="unearned_payoff"]')).not.toBeNull();
    expect(container.querySelector('[data-reservoir-diag="post_climax_void"]')).not.toBeNull();
    expect(
      container.querySelector('[data-reservoir-diag="selling_point_starvation"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-reservoir-diag="anti_formulaic_monotony"]'),
    ).not.toBeNull();

    // Clicking [刻意为之 · 标记破格] persists freeform_override + intentional_variance_reason & lights up 🕊️ 刻意破格
    const markBtn = container.querySelector(
      '[data-action="mark-intentional-variance"]',
    ) as HTMLButtonElement;
    expect(markBtn).not.toBeNull();
    fireEvent.click(markBtn);

    const updatedOutline = useAppStore.getState().creativeFields.outline as OutlineV2;
    const units = updatedOutline.phases[0]?.story_units ?? [];
    expect(
      units.some((u) => u.freeform_override === true && Boolean(u.intentional_variance_reason)),
    ).toBe(true);
    expect(container.querySelector('[data-reservoir-diag="anti_formulaic_monotony"]')).toBeNull();
    expect(
      container.querySelectorAll('[data-reservoir-override-badge]').length,
    ).toBeGreaterThanOrEqual(1);

    // Scene-granularity emotion_curve is ALSO sampled per chapter (never blank!)
    act(() => {
      useAppStore.getState().updateField('emotion_curve', {
        unit: 'scene',
        points: [
          { refId: 's-1', sceneMood: '压抑起手', sceneVad: { v: -0.55, a: 0.4, d: -0.3 } },
          { refId: 's-twist', sceneMood: '爆燃反转', sceneVad: { v: 0.8, a: 0.9, d: 0.7 } },
        ],
      });
    });
    expect(
      container
        .querySelector('[data-subgrid-band="reservoir"]')
        ?.getAttribute('data-reservoir-granularity'),
    ).toBe('scene');
    expect(
      container.querySelector('[data-reservoir-col="0"]')?.getAttribute('data-reservoir-polarity'),
    ).toBe('compress');
    expect(
      container.querySelector('[data-reservoir-col="3"]')?.getAttribute('data-reservoir-polarity'),
    ).toBe('rebound');
  });

  it('activates ForeshadowRadarBand from toolbar, flags 🫏 断草 overdue, and supports 1-click feed beat & expand/collapse', () => {
    const { container } = render(<StructurePage />);

    const radarToggle = container.querySelector(
      '[data-toolbar-action="foreshadow-radar"]',
    ) as HTMLButtonElement;
    expect(radarToggle).not.toBeNull();
    fireEvent.click(radarToggle);
    expect(useAppStore.getState().bandToggles.foreshadowRadar).toBe(true);

    const band = container.querySelector('[data-subgrid-band="foreshadowRadar"]') as HTMLElement;
    expect(band).not.toBeNull();
    expect(band.classList.contains('structure-foreshadow-radar-band--compact')).toBe(true);

    // High-priority overdue item pinned first with 🫏 断草 +N 章 (ep-0 to horizon ep-6 = 6 > cadence 2 -> +4)
    const rows = band.querySelectorAll('[data-radar-promise-id]');
    expect(rows).toHaveLength(2); // capped to 2 in compact mode
    expect(rows[0]?.getAttribute('data-radar-promise-id')).toBe('p-overdue');
    const overdueBadge = band.querySelector('[data-radar-overdue-badge="p-overdue"]');
    expect(overdueBadge?.querySelector('svg')).not.toBeNull();
    expect(overdueBadge?.textContent).toContain('断草');
    expect(overdueBadge?.textContent).toContain('+4');

    // Expand shows the 3rd promise
    fireEvent.click(band.querySelector('[data-action="radar-toggle-expand"]') as HTMLButtonElement);
    expect(band.querySelectorAll('[data-radar-promise-id]')).toHaveLength(3);

    // 1-click [在第 N 章补喂草拍] writes an advance arrangement + beat into promise_registry
    const feedBtn = band.querySelector(
      '[data-action="radar-feed-beat"][data-promise-id="p-overdue"]',
    ) as HTMLButtonElement;
    expect(feedBtn).not.toBeNull();
    fireEvent.click(feedBtn);

    const updatedReg = useAppStore.getState().creativeFields.promise_registry as PromiseRegistry;
    const feedArrs = (updatedReg.arrangements ?? []).filter(
      (a) => a.promiseId === 'p-overdue' && a.kind === 'advance',
    );
    expect(feedArrs.length).toBeGreaterThanOrEqual(1);
  });

  it('renders 🎭 反转公平性三件套 in SceneDetailPane, ValidationOverlay, and PromiseDetailPane, and supports 1-click forward planting', () => {
    act(() => {
      useAppStore.getState().setOverlayToggles({ validation: true });
      useAppStore.getState().setSelectedNodeId('s-twist');
    });

    const { container } = render(<StructurePage />);

    // SceneDetailPane renders TwistFairnessCard on summary tab
    const card = container.querySelector('[data-twist-fairness-card="true"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.getAttribute('data-twist-fair')).toBe('false');
    expect(card.querySelector('[data-twist-disguiser-id="char-disguiser"]')).not.toBeNull();
    expect(card.querySelector('[data-twist-count-text="true"]')?.textContent).toContain('0');
    expect(card.querySelector('[data-twist-count-text="true"]')?.textContent).toContain('2');

    // Validation badge fires on the twist scene node (twist-insufficient-foreshadow)
    const twistCardEl = container.querySelector('[data-node-id="s-twist"]') as HTMLElement;
    expect(twistCardEl.querySelector('[data-validation-severity="warning"]')).not.toBeNull();

    // Open 1-click forward foreshadow Fluent Dialog
    fireEvent.click(
      card.querySelector('[data-action="open-forward-foreshadow"]') as HTMLButtonElement,
    );
    const dialog = document.body.querySelector(
      '[data-dialog="forward-foreshadow-plant"]',
    ) as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelectorAll('[data-plant-window-id]').length).toBeGreaterThanOrEqual(1);

    // Confirm forward plant -> writes new plant promise & immediately bumps prior count to 1
    fireEvent.click(
      dialog.querySelector('[data-action="confirm-forward-plant"]') as HTMLButtonElement,
    );
    const regAfter1 = useAppStore.getState().creativeFields.promise_registry as PromiseRegistry;
    const twistPromises = regAfter1.promises.filter((p) =>
      p.tags?.includes('twist-target:s-twist'),
    );
    expect(twistPromises).toHaveLength(1);
    expect(
      container
        .querySelector('[data-twist-fairness-card="true"]')
        ?.getAttribute('data-twist-prior-count'),
    ).toBe('1');

    // Second forward plant with jump to outline
    fireEvent.click(
      card.querySelector('[data-action="open-forward-foreshadow"]') as HTMLButtonElement,
    );
    const dialog2 = document.body.querySelector(
      '[data-dialog="forward-foreshadow-plant"]',
    ) as HTMLElement;
    fireEvent.click(
      dialog2.querySelector('[data-action="confirm-forward-plant-and-jump"]') as HTMLButtonElement,
    );

    expect(useAppStore.getState().activePage).toBe('outline');
    expect(useAppStore.getState().outlineJumpTarget?.section).toBe('episode');

    cleanup();

    // PromiseDetailPane also renders TwistFairnessCard when inspecting a twist-linked promise
    const regLatest = useAppStore.getState().creativeFields.promise_registry as PromiseRegistry;
    const twistPromise = regLatest.promises.find((p) => p.tags?.includes('twist-target:s-twist'))!;
    expect(twistPromise).toBeDefined();

    const read = {
      status: 'available' as const,
      authorPlans: true,
      registry: regLatest,
      chapters: buildEpisodes().map((e) => ({ id: e.id, title: e.title })),
      scenes: buildGraph().nodes.map((n) => ({
        id: n.id,
        title: n.title ?? n.id,
        episodeIds: n.episodeId ? [n.episodeId] : [],
      })),
    };
    const controller = createPromiseDraftController();
    controller.enterProject('C:/mock/v3-project', regLatest, 'stamp-1');
    controller.select(twistPromise.id);
    const project = controller.getSnapshot().project!;
    const uiModel = buildPromiseUiModel(read as any, project.preview, project.previewBaseline);
    const row = uiModel.rows.find((r) => r.id === twistPromise.id) ?? null;
    expect(row).not.toBeNull();

    const { container: promiseContainer } = render(
      <PromiseDetailPane
        row={row}
        model={uiModel}
        project={project}
        controller={controller}
        newId={() => 'new-arr-id'}
        t={promiseText('zh-CN')}
      />,
    );
    const promiseTwistCard = promiseContainer.querySelector('[data-twist-fairness-card="true"]');
    expect(promiseTwistCard).not.toBeNull();
    expect(promiseTwistCard?.getAttribute('data-twist-fair')).toBe('true');
    expect(promiseTwistCard?.getAttribute('data-twist-prior-count')).toBe('2');
  });

  it('Batch 8A.4 P1 polish: toolbar icon coverage, unbroken five-family pending rail, and non-boomerang supply paths', () => {
    act(() => {
      useAppStore.getState().setLineGroupingMode('five-families');
    });
    const { container } = render(<StructurePage />);

    // Narrow-width icon-only toolbar buttons always render real Fluent <svg> icons (never blank grey boxes)
    const minimapBtn = container.querySelector('[data-toolbar-action="minimap"]') as HTMLElement;
    const radarBtn = container.querySelector(
      '[data-toolbar-action="foreshadow-radar"]',
    ) as HTMLElement;
    expect(minimapBtn?.querySelector('svg')).not.toBeNull();
    expect(radarBtn?.querySelector('svg')).not.toBeNull();

    // Every five-family header row pairs with an opaque sticky-right pending spacer
    const familyHeaders = container.querySelectorAll('[data-family-group]');
    const pendingSpacers = container.querySelectorAll(
      '.narrative-timeline-family-pending-spacer.structure-pin-right',
    );
    expect(pendingSpacers).toHaveLength(familyHeaders.length);

    // Directional supply edge paths: backward edges pull control points inward (never boomerang overshoot)
    const backwardPath = buildSupplyEdgePath({ x: 800, y: 200 }, { x: 400, y: 100 });
    const match = backwardPath.match(/C\s+([\d.]+)\s+[\d.]+,\s+([\d.]+)\s+[\d.]+/);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeLessThan(800);
    expect(Number(match![2])).toBeGreaterThan(400);
    // Backward arrowhead points -x (base x > tip x)
    expect(buildSupplyArrowhead({ x: 800, y: 200 }, { x: 400, y: 100 })).toContain('M 408');

    // Near-vertical same-chapter supply edge bows gently outward without collapsing
    const verticalPath = buildSupplyEdgePath({ x: 400, y: 220 }, { x: 400, y: 100 });
    expect(verticalPath).toContain('M 400 220 C');
  });

  it('suppresses unearned_payoff under literary_freeform and chapter/unit/phase freeform_override without hiding other non-exempt chapters', () => {
    const baseCurve = {
      unit: 'chapter' as const,
      points: [
        { refId: 'ep-0', sceneMood: '平淡起手', sceneVad: { v: 0.05, a: 0.1, d: 0.0 } },
        // Under-compressed rebound at ch 1 (ep-1)
        { refId: 'ep-1', sceneMood: '突兀大爽', sceneVad: { v: 0.85, a: 0.8, d: 0.75 } },
      ],
    };
    const baseBrief = {
      rawRequirement: '测试需求',
      structure_strictness: 'commercial_tight' as const,
    };

    // Baseline: commercial_tight without override DOES emit unearned_payoff
    const baseline = buildReservoirBandModel({
      chapterTrackCount: 7,
      rawEmotionCurve: baseCurve,
      rawOutline: buildOutline(),
      rawEpisodes: buildEpisodes(),
      rawCreativeBrief: baseBrief,
    });
    expect(baseline.diagnostics.some((d) => d.kind === 'unearned_payoff')).toBe(true);

    // 1. literary_freeform mode must NOT bypass exemption via raw reboundEvents
    const literaryModel = buildReservoirBandModel({
      chapterTrackCount: 7,
      rawEmotionCurve: baseCurve,
      rawOutline: buildOutline(),
      rawEpisodes: buildEpisodes(),
      rawCreativeBrief: {
        ...baseBrief,
        structure_strictness: 'literary_freeform',
      },
    });
    expect(literaryModel.diagnostics.some((d) => d.kind === 'unearned_payoff')).toBe(false);

    // 2. Chapter-level freeform_override: true suppresses unearned_payoff for that chapter & records badge
    const epOverrideEpisodes = buildEpisodes().map((ep) =>
      ep.id === 'ep-1'
        ? { ...ep, freeform_override: true, intentional_variance_reason: '外门小比刻意轻蓄快爽' }
        : ep,
    );
    const epOverrideModel = buildReservoirBandModel({
      chapterTrackCount: 7,
      rawEmotionCurve: baseCurve,
      rawOutline: buildOutline(),
      rawEpisodes: epOverrideEpisodes,
      rawCreativeBrief: baseBrief,
    });
    expect(epOverrideModel.samples[1]?.freeformOverride).toBe(true);
    expect(epOverrideModel.samples[1]?.intentionalVarianceReason).toBe('外门小比刻意轻蓄快爽');
    expect(epOverrideModel.diagnostics.some((d) => d.kind === 'unearned_payoff')).toBe(false);
    expect(epOverrideModel.activeOverrides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          targetKind: 'episode',
          id: 'ep-1',
          reason: '外门小比刻意轻蓄快爽',
        }),
      ]),
    );

    // 3. StoryUnit-level freeform_override: true suppresses unearned_payoff for member chapters
    const unitOverrideOutline = buildOutline();
    unitOverrideOutline.phases[0]!.story_units![0]!.freeform_override = true;
    const unitOverrideModel = buildReservoirBandModel({
      chapterTrackCount: 7,
      rawEmotionCurve: baseCurve,
      rawOutline: unitOverrideOutline,
      rawEpisodes: buildEpisodes(),
      rawCreativeBrief: baseBrief,
    });
    expect(unitOverrideModel.samples[1]?.freeformOverride).toBe(true);
    expect(unitOverrideModel.diagnostics.some((d) => d.kind === 'unearned_payoff')).toBe(false);
    expect(unitOverrideModel.activeOverrides).toEqual(
      expect.arrayContaining([expect.objectContaining({ targetKind: 'unit', id: 'u-1' })]),
    );

    // 4. Phase-level freeform_override: true suppresses unearned_payoff (including episodes inheriting phase via unit.phase_ref)
    const phaseOverrideOutline = buildOutline();
    phaseOverrideOutline.phases[0]!.freeform_override = true;
    phaseOverrideOutline.phases[0]!.intentional_variance_reason = '第一卷慢热留白';
    const episodesViaUnitPhase = buildEpisodes().map((ep) =>
      ep.id === 'ep-1' ? { ...ep, phase_ref: undefined } : ep,
    );
    const phaseOverrideModel = buildReservoirBandModel({
      chapterTrackCount: 7,
      rawEmotionCurve: baseCurve,
      rawOutline: phaseOverrideOutline,
      rawEpisodes: episodesViaUnitPhase,
      rawCreativeBrief: baseBrief,
    });
    expect(phaseOverrideModel.samples[1]?.freeformOverride).toBe(true);
    expect(phaseOverrideModel.samples[1]?.intentionalVarianceReason).toBe('第一卷慢热留白');
    expect(phaseOverrideModel.diagnostics.some((d) => d.kind === 'unearned_payoff')).toBe(false);
    expect(phaseOverrideModel.activeOverrides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ targetKind: 'phase', id: 'ph-1', reason: '第一卷慢热留白' }),
      ]),
    );

    // 5. Partial exemption: exempting ch 1 filters only ch 1 while preserving alert on non-exempt ch 4
    const twoReboundsCurve = {
      unit: 'chapter' as const,
      points: [
        { refId: 'ep-0', sceneMood: '平淡起手', sceneVad: { v: 0.05, a: 0.1, d: 0.0 } },
        { refId: 'ep-1', sceneMood: '刻意快爽', sceneVad: { v: 0.85, a: 0.8, d: 0.75 } },
        { refId: 'ep-3', sceneMood: '日常过渡', sceneVad: { v: 0.02, a: 0.1, d: 0.0 } },
        { refId: 'ep-4', sceneMood: '未蓄势强爆', sceneVad: { v: 0.88, a: 0.85, d: 0.8 } },
      ],
    };
    const partialExemptModel = buildReservoirBandModel({
      chapterTrackCount: 7,
      rawEmotionCurve: twoReboundsCurve,
      rawOutline: buildOutline(),
      rawEpisodes: epOverrideEpisodes,
      rawCreativeBrief: baseBrief,
    });
    const remainingUnearned = partialExemptModel.diagnostics.find(
      (d) => d.kind === 'unearned_payoff',
    );
    expect(remainingUnearned).toBeDefined();
    expect(remainingUnearned?.chapterIndex).toBe(3);
    expect(remainingUnearned?.summary).toContain('第 5 章');

    // 6. Rendered EmotionalReservoirBand never shows red 🚨 unearned_payoff alongside peaceful 🕊️ override badge
    act(() => {
      useAppStore.setState((s) => ({
        bandToggles: { ...s.bandToggles, reservoir: true },
        creativeFields: {
          ...s.creativeFields,
          episode_outlines: epOverrideEpisodes,
          emotion_curve: baseCurve,
        },
      }));
    });
    const { container } = render(<StructurePage />);
    expect(container.querySelector('[data-reservoir-override-badge="ep-1"]')).not.toBeNull();
    expect(
      container
        .querySelector('[data-reservoir-col="1"]')
        ?.classList.contains('structure-reservoir-cell--override'),
    ).toBe(true);
    expect(container.querySelector('[data-reservoir-diag="unearned_payoff"]')).toBeNull();

    // Switching to literary_freeform (with non-overridden episodes) also keeps unearned_payoff hidden in DOM
    act(() => {
      useAppStore.setState((s) => ({
        creativeFields: {
          ...s.creativeFields,
          episode_outlines: buildEpisodes(),
          creative_brief: {
            ...(s.creativeFields.creative_brief as Record<string, unknown>),
            structure_strictness: 'literary_freeform',
          },
        },
      }));
    });
    expect(container.querySelector('[data-reservoir-diag="unearned_payoff"]')).toBeNull();
  });
});
