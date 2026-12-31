// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SceneGraph } from '@closure/shared-contracts';
import { MotionProvider } from '../src/shared/components/motion';
import { useAppStore } from '../src/shared/store/appStore';
import { DEFAULT_STREAM_FILTERS, useStructureStore } from '../src/shared/store/structureStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { buildStreamModel } from '../src/features/structure/stream/streamModel';
import {
  buildScheduledPlacementPatch,
  buildUnscheduledPlacementPatch,
  PENDING_CHAPTER_SENTINEL,
} from '../src/features/structure/stream/sceneGraphGuards';
import { StructurePage } from '../src/features/structure/StructurePage';
import { SceneDetailCraftTab } from '../src/features/structure/SceneDetailCraftTab';
import { routeEdge } from '../src/features/structure/stream/StreamCausalOverlay';

const makeLine = (id: string, name: string, isMain = false) => ({
  id,
  name,
  topology_role: 'converging' as const,
  displacement: 'none' as const,
  visibility: { status: 'open' as const },
  is_main_thread: isMain,
});

const makeGraph = (): SceneGraph => ({
  version: 2,
  lines: [
    makeLine('l1', '主线', true),
    makeLine('l2', '暗线', false),
    makeLine('l3', '感情线', false),
  ],
  nodes: [
    {
      id: 's-ch0',
      title: '首章开局',
      summary: '序幕冲突',
      storyTime: 1,
      role: 'core-anchor',
      lineTags: ['l1'],
      placement: { status: 'scheduled', episodeIds: ['ep-0'], orderInChapter: 0 },
      presentationOrder: { chapter: 0, pos: 0 },
      assetRefs: [],
    },
    {
      id: 's-conv',
      title: '双线交汇',
      summary: '主暗合流',
      storyTime: 2,
      role: 'normal',
      lineTags: ['l1', 'l2'],
      placement: { status: 'scheduled', episodeIds: ['ep-0'], orderInChapter: 1 },
      presentationOrder: { chapter: 0, pos: 1 },
      assetRefs: [],
    },
    {
      id: 's-nonadj',
      title: '非相邻合流',
      summary: '主线与感情线同场',
      storyTime: 3,
      role: 'normal',
      lineTags: ['l1', 'l3'],
      placement: { status: 'scheduled', episodeIds: ['ep-1'], orderInChapter: 0 },
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: [],
    },
    {
      id: 's-cross',
      title: '跨章大战',
      summary: '横跨两章',
      storyTime: 4,
      role: 'normal',
      lineTags: ['l2'],
      placement: { status: 'scheduled', episodeIds: ['ep-0', 'ep-1'], orderInChapter: 2 },
      presentationOrder: { chapter: 0, pos: 2 },
      assetRefs: [],
    },
    {
      id: 's-pending',
      title: '待编排灵感',
      summary: '暂未落章',
      storyTime: 5,
      role: 'normal',
      lineTags: ['l1'],
      placement: { status: 'unscheduled' },
      presentationOrder: { chapter: PENDING_CHAPTER_SENTINEL, pos: 0 },
      assetRefs: [],
    },
    {
      id: 's-600',
      title: '超512章远期高潮',
      summary: '验证无512上限截断',
      storyTime: 600,
      role: 'normal',
      lineTags: ['l1'],
      placement: { status: 'scheduled', episodeIds: ['ep-600'], orderInChapter: 0 },
      presentationOrder: { chapter: 600, pos: 0 },
      assetRefs: [],
    },
  ] as SceneGraph['nodes'],
  edges: [{ id: 'e1', from: 's-ch0', to: 's-conv', type: 'CAUSAL' }],
});

describe('StructurePage v3 stream architecture', () => {
  const initialApp = useAppStore.getState();

  beforeEach(() => {
    useAppStore.setState(initialApp, true);
    runProjectResets();
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(initialApp, true);
    runProjectResets();
  });

  it('syncs v3 activeTab with backward-compatible structureOrder and resets cleanly', () => {
    const st = useStructureStore.getState();
    expect(st.activeTab).toBe('stream');
    expect(st.streamViewMode).toBe('tracks');
    expect(st.macroReviewOpen).toBe(false);

    st.setActiveTab('time');
    expect(useStructureStore.getState().structureOrder).toBe('story');

    st.setStructureOrder('chapter');
    expect(useStructureStore.getState().activeTab).toBe('stream');

    st.setMacroReviewOpen(true);
    st.toggleStreamLineHidden('l2');
    runProjectResets();

    const after = useStructureStore.getState();
    expect(after.activeTab).toBe('stream');
    expect(after.macroReviewOpen).toBe(false);
    expect(after.streamFilters.hiddenLineIds).toEqual([]);
  });

  it('classifies convergence, echo, cross-chapter continuation, pending, and >512 chapters', () => {
    const sceneGraph = makeGraph();
    const episodes = [
      { id: 'ep-0', index: 0, title: '第一章' },
      { id: 'ep-1', index: 1, title: '第二章' },
      { id: 'ep-600', index: 600, title: '第601章' },
    ] as never[];

    const model = buildStreamModel({
      sceneGraph,
      episodes,
      rawOutline: undefined,
      rawEmotionCurve: undefined,
      rawPacingCurve: undefined,
      rawAssetCards: [],
      rawPromiseRegistry: undefined,
      rawInfoReleaseMap: undefined,
      novelChapters: [],
      filters: DEFAULT_STREAM_FILTERS,
      activeVolumeId: null,
    });

    expect(model.chapterCount).toBe(601);
    expect(model.pendingNodes.map((n) => n.id)).toEqual(['s-pending']);

    const ch0 = model.allRows[0]!;
    expect(ch0.convergenceItems.some((c) => c.node.id === 's-conv' && c.colSpan === 2)).toBe(true);
    const ch0L2 = ch0.laneItems.get(1) ?? [];
    expect(ch0L2.some((c) => c.node.id === 's-cross' && c.isCrossChapter)).toBe(true);

    const ch1 = model.allRows[1]!;
    const ch1L1 = ch1.laneItems.get(0) ?? [];
    const ch1L2 = ch1.laneItems.get(1) ?? [];
    const ch1L3 = ch1.laneItems.get(2) ?? [];
    expect(ch1L1.some((c) => c.node.id === 's-nonadj' && c.kind === 'primary')).toBe(true);
    expect(ch1L3.some((c) => c.node.id === 's-nonadj' && c.kind === 'echo')).toBe(true);
    expect(ch1L2.some((c) => c.node.id === 's-cross' && c.kind === 'continuation')).toBe(true);

    const ch600 = model.allRows[600]!;
    expect((ch600.laneItems.get(0) ?? []).some((c) => c.node.id === 's-600')).toBe(true);
  });

  it('activates single-line golden dual-stream mode and surfaces hidden line counts', () => {
    const model = buildStreamModel({
      sceneGraph: makeGraph(),
      episodes: [
        { id: 'ep-0', index: 0, title: '第一章' },
        { id: 'ep-1', index: 1, title: '第二章' },
      ] as never[],
      rawOutline: undefined,
      rawEmotionCurve: undefined,
      rawPacingCurve: undefined,
      rawAssetCards: [],
      rawPromiseRegistry: undefined,
      rawInfoReleaseMap: undefined,
      novelChapters: [],
      filters: { ...DEFAULT_STREAM_FILTERS, hiddenLineIds: ['l2', 'l3'] },
      activeVolumeId: null,
    });

    expect(model.isSingleLineMode).toBe(true);
    expect(model.visibleLines).toHaveLength(1);
    expect(model.allRows[0]!.hiddenLineCount).toBeGreaterThan(0);
  });

  it('builds synchronized placement + compatibility patches without hardcoding 512 caps', () => {
    const scheduled = buildScheduledPlacementPatch([540, 541], 2, [
      { id: 'ep-540', index: 540 },
      { id: 'ep-541', index: 541 },
    ]);
    expect(scheduled.placement).toEqual({
      status: 'scheduled',
      episodeIds: ['ep-540', 'ep-541'],
      orderInChapter: 2,
    });
    expect(scheduled.presentationOrder).toEqual({ chapter: 540, pos: 2 });

    const bare = buildScheduledPlacementPatch([5], 1, []);
    expect(bare.placement).toBeUndefined();
    expect(bare.presentationOrder).toEqual({ chapter: 5, pos: 1 });

    const unsched = buildUnscheduledPlacementPatch(0);
    expect(unsched.placement.status).toBe('unscheduled');
    expect(unsched.presentationOrder.chapter).toBe(PENDING_CHAPTER_SENTINEL);
  });

  it('filters adult & malformed-meta records in public_only mode and keeps allVolumes unfiltered', () => {
    const model = buildStreamModel({
      sceneGraph: makeGraph(),
      episodes: [
        { id: 'ep-0', index: 0, title: '第一章', phase_ref: 'ph1' },
        { id: 'ep-1', index: 1, title: '第二章', phase_ref: 'ph2' },
      ] as never[],
      rawOutline: {
        phases: [
          { id: 'ph1', title: '卷一' },
          { id: 'ph2', title: '卷二' },
        ],
      },
      rawEmotionCurve: undefined,
      rawPacingCurve: undefined,
      rawAssetCards: [
        { id: 'c-pub', type: 'character', name: '公开角色', ratingScope: 'general' },
        { id: 'c-adult', type: 'character', name: '成人角色', rating_scope: 'adult_only' },
        {
          id: 'c-split-bypass',
          type: 'character',
          name: '双字段绕过角色',
          ratingScope: 'general',
          rating_scope: 'adult_only',
        },
        { id: 'c-unknown', type: 'character', name: '未知分级角色', ratingScope: 'mystery' },
        { id: 'loc-pub', type: 'location', name: '钟楼' },
        { id: 'loc-adult', type: 'location', name: '密室', adult_only: true },
      ],
      rawPromiseRegistry: {
        promises: [
          {
            id: 'p-pub',
            title: '公开伏笔',
            notes: '<!-- closure-foreshadow-meta {"ratingScope":"general"} -->',
            milestones: [{ chapterIndex: 0 }],
          },
          {
            id: 'p-adult',
            title: '成人伏笔',
            rail: 'adult_only',
            milestones: [{ chapterIndex: 0 }],
          },
          {
            id: 'p-meta',
            title: '畸形注释伏笔',
            summary: '<!-- closure-foreshadow-meta {bad json',
            milestones: [{ chapterIndex: 0 }],
          },
          {
            id: 'p-notes-adult',
            title: '备注成人伏笔',
            notes: '<!-- CLOSURE-FORESHADOW-META: {"adultOnly":true} -->',
            milestones: [{ chapterIndex: 0 }],
          },
          {
            id: 'p-notes-unclosed',
            title: '备注未闭合注释伏笔',
            notes:
              '<!-- closure-foreshadow-meta {"ratingScope":"general"} --> <!-- closure-foreshadow-meta {"adultOnly":true}',
            milestones: [{ chapterIndex: 0 }],
          },
          {
            id: 'p-notes-dual',
            title: '双注释先公开后成人伏笔',
            notes:
              '<!-- closure-foreshadow-meta {"ratingScope":"general"} --> 正文 <!-- closure-foreshadow-meta {"rating_scope":"adult_only"} -->',
            milestones: [{ chapterIndex: 0 }],
          },
          {
            id: 'p-split-scope',
            title: '双作用域字段绕过伏笔',
            ratingScope: 'general',
            rating_scope: 'adult_only',
            milestones: [{ chapterIndex: 0 }],
          },
          {
            id: 'p-notes-split-scope',
            title: '注释双作用域绕过伏笔',
            notes:
              '<!-- closure-foreshadow-meta {"ratingScope":"general","rating_scope":"adult_only"} -->',
            milestones: [{ chapterIndex: 0 }],
          },
        ],
      },
      rawInfoReleaseMap: undefined,
      novelChapters: [],
      filters: DEFAULT_STREAM_FILTERS,
      activeVolumeId: 'ph1',
      allowAdult: false,
    });

    expect(model.filterOptions.characters.map((c) => c.id)).toEqual(['c-pub']);
    expect(model.filterOptions.locations.map((l) => l.id)).toEqual(['loc-pub']);
    expect(model.filterOptions.promises.map((p) => p.id)).toEqual(['p-pub']);
    expect(model.allRows[0]!.foreshadowLabels).toEqual(['公开伏笔']);
    expect(model.allRows[0]!.insight.promiseLabels).toEqual(['公开伏笔']);
    expect(model.volumes.map((v) => v.id)).toEqual(['ph1']);
    expect(model.allVolumes.map((v) => v.id)).toEqual(['ph1', 'ph2']);
  });

  it('localizes synthetic stream labels via translator without hardcoded Chinese in non-Chinese locales', () => {
    const graphWithUnassigned: SceneGraph = {
      version: 2,
      lines: [makeLine('l1', 'Main', true)],
      nodes: [
        {
          id: 's-u',
          title: 'Loose scene',
          summary: '',
          storyTime: 1,
          role: 'normal',
          lineTags: [],
          placement: { status: 'scheduled', episodeIds: ['ep-0'], orderInChapter: 0 },
          presentationOrder: { chapter: 0, pos: 0 },
          assetRefs: [],
        },
        {
          id: 's-v',
          title: 'Second scene',
          summary: '',
          storyTime: 2,
          role: 'normal',
          lineTags: ['l1'],
          placement: { status: 'scheduled', episodeIds: ['ep-1'], orderInChapter: 0 },
          presentationOrder: { chapter: 1, pos: 0 },
          assetRefs: [],
        },
      ] as SceneGraph['nodes'],
      edges: [],
    };
    const enDict: Record<string, string> = {
      'sceneDetail.identityNoLines': 'No story line',
      'structure.v3.allVolumes': 'All volumes',
      'structure.v3.unset': 'Not set',
    };
    const tEn = (key: string, vars?: Record<string, string | number>) =>
      key === 'structure.v3.chapterNum' ? `Ch. ${vars?.n}` : (enDict[key] ?? key);

    const noPhaseModel = buildStreamModel({
      sceneGraph: graphWithUnassigned,
      episodes: [{ id: 'ep-0', index: 0, title: '' }] as never[],
      rawOutline: undefined,
      rawEmotionCurve: undefined,
      rawPacingCurve: undefined,
      rawAssetCards: [],
      rawPromiseRegistry: undefined,
      rawInfoReleaseMap: undefined,
      novelChapters: [],
      filters: DEFAULT_STREAM_FILTERS,
      activeVolumeId: null,
      t: tEn,
    });
    expect(noPhaseModel.allLines.map((l) => l.name)).toEqual(['Main', 'No story line']);
    expect(noPhaseModel.allRows[0]!.title).toBe('Ch. 1');
    expect(noPhaseModel.allVolumes[0]!.title).toBe('All volumes');

    const withUnassignedVol = buildStreamModel({
      sceneGraph: graphWithUnassigned,
      episodes: [
        { id: 'ep-0', index: 0, title: '', phase_ref: 'ph1' },
        { id: 'ep-1', index: 1, title: '' },
      ] as never[],
      rawOutline: { phases: [{ id: 'ph1', title: 'Vol 1' }] },
      rawEmotionCurve: undefined,
      rawPacingCurve: undefined,
      rawAssetCards: [],
      rawPromiseRegistry: undefined,
      rawInfoReleaseMap: undefined,
      novelChapters: [],
      filters: DEFAULT_STREAM_FILTERS,
      activeVolumeId: null,
      t: tEn,
    });
    expect(withUnassignedVol.allVolumes.map((v) => v.title)).toEqual(['Vol 1', 'Not set']);
  });

  it('renders 4-Tab header, keeps closed MacroReviewDrawer inert, and switches to ribbon view', () => {
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        scene_graph: makeGraph(),
        episode_outlines: [
          { id: 'ep-0', index: 0, title: '第一章' },
          { id: 'ep-1', index: 1, title: '第二章' },
        ],
      },
    } as never);

    const { container } = render(
      <MotionProvider>
        <StructurePage />
      </MotionProvider>,
    );

    expect(container.querySelector('[data-structure-tab="stream"]')).not.toBeNull();
    expect(container.querySelector('[data-structure-tab="flow"]')).not.toBeNull();
    expect(container.querySelector('[data-structure-tab="time"]')).not.toBeNull();
    expect(container.querySelector('[data-structure-tab="promises"]')).not.toBeNull();

    // Header stays full-width above the split detail host so SceneDetailPane never clips it.
    const header = container.querySelector('[data-testid="structure-v3-header"]');
    const workspace = container.querySelector('.structure-v3-workspace.closure-detail-host');
    expect(header).not.toBeNull();
    expect(workspace).not.toBeNull();
    expect(workspace?.contains(header!)).toBe(false);

    const drawerHost = container.querySelector('.structure-v3-macro-drawer-host');
    expect(drawerHost?.getAttribute('data-open')).toBe('false');
    expect(drawerHost?.hasAttribute('inert')).toBe(true);

    const ribbonBtn = container.querySelector('[data-stream-mode="ribbon"]') as HTMLElement;
    fireEvent.click(ribbonBtn);
    const ribbonView = screen.getByTestId('stream-ribbon-view');
    expect(ribbonView).toBeTruthy();
    expect(ribbonView.querySelectorAll('.ribbon-tick').length).toBeGreaterThanOrEqual(2);
    expect(ribbonView.querySelectorAll('.ribbon-bar-slot').length).toBeGreaterThan(0);
  });

  it('exposes relationAdvanceCap 4-tier selector inside SceneDetailCraftTab', () => {
    const onWriteScenePatch = vi.fn();
    const node = makeGraph().nodes[0]!;
    render(
      <MotionProvider>
        <SceneDetailCraftTab
          node={node}
          isSandboxShowcase={false}
          resolvedLocale="zh-CN"
          swallowEscape={() => {}}
          onWriteScenePatch={onWriteScenePatch}
          fieldId={(name) => `f-${name}`}
          t={(key) => key}
        />
      </MotionProvider>,
    );

    const select = screen.getByTestId('scene-craft-relation-cap').querySelector('select')!;
    fireEvent.change(select, { target: { value: 'probe_only' } });
    expect(onWriteScenePatch).toHaveBeenCalledTimes(1);
    const payload = onWriteScenePatch.mock.calls[0]![0] as {
      craftBlueprint: { relationAdvanceCap?: string };
    };
    expect(payload.craftBlueprint.relationAdvanceCap).toBe('probe_only');
  });

  it('keeps reverse convergence-to-lane SVG edges to the right of the sticky gutter boundary on narrow stages', () => {
    const minLaneX = 225;
    const convergenceCard = { left: 231, right: 533, top: 240, bottom: 340, cx: 382, cy: 290 };
    const lane2CardAbove = { left: 391, right: 533, top: 110, bottom: 210, cx: 462, cy: 160 };

    for (const stageWidth of [536, 540, 702]) {
      const d = routeEdge(convergenceCard, lane2CardAbove, stageWidth, 420, 1, minLaneX);
      expect(d.length).toBeGreaterThan(0);
      const coords = [...d.matchAll(/[MLQ]\s*([0-9.]+)\s+([0-9.]+)/g)].map((m) => Number(m[1]));
      expect(coords.length).toBeGreaterThan(0);
      for (const x of coords) {
        expect(x).toBeGreaterThanOrEqual(minLaneX);
      }
    }
  });

  it('expands the 18-row window automatically when jumping to or selecting a chapter >= 20', async () => {
    const episodes = Array.from({ length: 30 }, (_, i) => ({
      id: `ep-${i}`,
      index: i,
      title: `第${i + 1}章`,
    }));
    const sceneGraph: SceneGraph = {
      version: 2,
      lines: [makeLine('l1', '主线', true)],
      nodes: [
        {
          id: 's-ch0',
          title: '首章开局',
          summary: '',
          storyTime: 1,
          role: 'normal',
          lineTags: ['l1'],
          placement: { status: 'scheduled', episodeIds: ['ep-0'], orderInChapter: 0 },
          presentationOrder: { chapter: 0, pos: 0 },
          assetRefs: [],
        },
        {
          id: 's-ch25',
          title: '第26章远期场景',
          summary: '',
          storyTime: 26,
          role: 'normal',
          lineTags: ['l1'],
          placement: { status: 'scheduled', episodeIds: ['ep-25'], orderInChapter: 0 },
          presentationOrder: { chapter: 25, pos: 0 },
          assetRefs: [],
        },
      ] as SceneGraph['nodes'],
      edges: [],
    };
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        scene_graph: sceneGraph,
        episode_outlines: episodes,
      },
    } as never);
    useStructureStore.getState().setSelectedNodeId(null);
    useStructureStore.getState().setStructureChapterFocus(null);

    const { container } = render(
      <MotionProvider>
        <StructurePage />
      </MotionProvider>,
    );

    // Initially capped at 18 rows; chapter 25 is not yet mounted.
    expect(container.querySelector('[data-stream-chapter="25"]')).toBeNull();

    // Focusing/selecting chapter 25 expands the window so the target row renders.
    useStructureStore.getState().setSelectedNodeId('s-ch25');
    expect(await screen.findByText('第26章远期场景')).toBeTruthy();
    expect(container.querySelector('[data-stream-chapter="25"]')).not.toBeNull();
  });
});
