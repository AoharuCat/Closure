import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WRITING_RULES_CONFIG,
  type AtlasProjectSnapshot,
  type EpisodeOutline,
  type OutlinePhase,
  type SpatialContinuityIssue,
  type StoryUnit,
} from '@closure/shared-contracts';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import { resetActivePhaseTracking } from '../src/features/editor/outlinePanelModel';
import { PhaseCard } from '../src/features/outline/PhaseCard';
import { PhaseDetailPane } from '../src/features/outline/PhaseDetailPane';
import { phaseDetailPaneStore } from '../src/features/outline/phaseDetailPaneState';
import { StoryUnitsSection } from '../src/features/outline/StoryUnitsSection';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { MapTransitionPrecursorsBar } from '../src/features/overview/MapTransitionPrecursorsBar';
import { ChapterRuleCapsuleBar } from '../src/features/writing/ChapterRuleCapsuleBar';
import { SpatialMiniRadarCard } from '../src/features/writing/referenceDrawer/SpatialMiniRadarCard';
import type {
  ChapterAlignedReferenceResult,
  ExtendedNovelChapterMeta,
} from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { buildAtlasSnapshotScopeKey } from '../src/shared/store/atlasEcosystemSlice';
import { useToastStore } from '../src/shared/store/toastStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { loadYamlDocument as parseYaml } from '../src/shared/utils/yaml';

vi.mock('../src/shared/api/git', () => ({
  gitIsRepo: vi.fn(async () => false),
  gitLog: vi.fn(async () => []),
  gitCreateNode: vi.fn(async () => undefined),
  gitStatusCount: vi.fn(async () => 0),
}));

const PROJECT_PATH = '/w8b-writ-plt-project';
const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function makeSampleSnapshot(overrides: Partial<AtlasProjectSnapshot> = {}): AtlasProjectSnapshot {
  return {
    hasAtlas: true,
    revision: 3,
    projectId: 'proj-w8b',
    asOfChapterOrdinal: 12,
    domains: [
      { domainId: 'dom-north', title: '北境疆域', geometryKind: 'plane', mapIds: ['map-north'] },
    ],
    maps: [
      {
        mapId: 'map-north',
        title: '北境大地图',
        domainId: 'dom-north',
        viewKind: 'region',
        hasBaseImage: false,
        objectCount: 3,
        connectionCount: 2,
      },
    ],
    locationBindings: [
      {
        objectId: 'obj-frost',
        locationId: 'loc-frost',
        title: '寒霜城',
        kind: 'settlement',
        domainId: 'dom-north',
        mapId: 'map-north',
        mapTitle: '北境大地图',
        hierarchyPath: ['北境疆域', '寒霜城'],
        position: { x: 100, y: 100 },
        storyState: 'damaged',
        damageSummary: '北门箭楼在上一章火攻中坍塌',
        controllingFactionId: 'fac-iron',
        controlStatus: 'contested',
        powerCeilingLabel: '金丹中期',
        fogVisibility: 'public',
        sceneIds: ['sc-12'],
        neighborCount: 2,
        neighbors: [
          {
            connectionId: 'conn-1',
            objectId: 'obj-qingniu',
            locationId: 'loc-qingniu',
            title: '青牛镇',
            passageKind: 'road',
            direction: 'bidirectional',
            passableStatus: 'open',
            distanceLabel: '30里',
            durationLabel: '半日',
            position: { x: 180, y: 80 },
          },
          {
            connectionId: 'conn-2',
            objectId: 'obj-pass',
            locationId: 'loc-pass',
            title: '断魂关',
            passageKind: 'bridge',
            direction: 'bidirectional',
            passableStatus: 'blocked',
            distanceLabel: '50里',
            durationLabel: '1日',
            position: { x: 40, y: 150 },
          },
        ],
      },
      {
        objectId: 'obj-qingniu',
        locationId: 'loc-qingniu',
        title: '青牛镇',
        kind: 'settlement',
        domainId: 'dom-north',
        mapId: 'map-north',
        mapTitle: '北境大地图',
        hierarchyPath: ['北境疆域', '青牛镇'],
        fogVisibility: 'public',
        sceneIds: ['sc-1'],
        neighborCount: 1,
        neighbors: [],
      },
    ],
    unmappedLocations: [
      {
        locationId: 'loc-ruins',
        name: '幽冥遗迹',
        region: '极北深渊',
        levelRange: '元婴初期',
        ceilingLimit: '元婴后期',
      },
    ],
    characterPlacements: [
      {
        characterId: 'char-hero',
        name: '林澈',
        role: 'protagonist',
        objectId: 'obj-frost',
        locationId: 'loc-frost',
        locationTitle: '寒霜城',
        mapId: 'map-north',
        trailObjectIds: ['obj-qingniu', 'obj-frost'],
        trailLocationTitles: ['青牛镇', '寒霜城'],
      },
      {
        characterId: 'char-rival',
        name: '铁面督军',
        role: 'rival',
        objectId: 'obj-qingniu',
        locationId: 'loc-qingniu',
        locationTitle: '青牛镇',
        mapId: 'map-north',
        trailObjectIds: ['obj-qingniu'],
        trailLocationTitles: ['青牛镇'],
      },
    ],
    collisionAlerts: [
      {
        id: 'col-1',
        characterAId: 'char-hero',
        characterAName: '林澈',
        characterAObjectId: 'obj-frost',
        characterALocationTitle: '寒霜城',
        characterBId: 'char-rival',
        characterBName: '铁面督军',
        characterBObjectId: 'obj-qingniu',
        characterBLocationTitle: '青牛镇',
        hops: 1,
        relationType: '追杀',
        relationTension: 'hostile',
        durationLabel: '半日',
        summary: '宿敌铁面督军驻扎在1跳外的青牛镇，距寒霜城仅半日路程。',
        severity: 'warning',
      },
    ],
    territoryOverlays: [],
    fogBindings: [],
    customTableLocationMetrics: [],
    syncInboxCount: 0,
    ...overrides,
  };
}

function makeSampleChapter(): ExtendedNovelChapterMeta {
  return {
    id: 'ch-12',
    title: '第12章 寒霜夜围',
    sortOrder: 11,
    status: 'draft',
    episodeId: 'ep-12',
    sections: [{ id: 'sec-12', title: '第12章', sortOrder: 0, contentFile: 'chapters/ch-12.md' }],
  };
}

function makeAlignedReference(): ChapterAlignedReferenceResult {
  return {
    hasActiveChapter: true,
    chapterInfo: {
      chapterId: 'ch-12',
      mainlineOrdinal: 12,
      timelinePosition: 12,
      displayNumber: '12',
      chapterKind: 'mainline',
      distributionMode: 'serial_free',
      canonMemoryPolicy: 'canon_mainline',
    },
    horizonMode: 'include_current_chapter',
    setHorizonMode: vi.fn(),
    maxChapterOrdinal: 12,
    maxTimelinePosition: 12,
    dualTrackSanitizedActive: false,
    fullCanonMergeActive: false,
    inSceneCount: 1,
    alignedCharacters: [],
    alignedRelationships: [],
    activeSuppressions: [],
    alignedPropsAndLocations: [
      {
        id: 'loc-frost',
        name: '寒霜城',
        cardType: 'location',
        inText: true,
        inOutline: true,
        stateSummary: '北境重镇，风雪封城',
      },
    ],
    pendingPromises: [],
    activeGuardrails: [],
    writingRules: DEFAULT_WRITING_RULES_CONFIG,
    chapterOverrides: {},
    pinnedCardIds: [],
    pinnedPromiseIds: [],
    effectiveRulesSummary: {
      povMode: 'single_third_limited',
      povModeLabel: '单主角第三人称',
      cameraDistance: 'close',
      cameraDistanceLabel: '贴身视角',
      endingDiscipline: 'hook_required',
      endingDisciplineLabel: '章末留钩',
      pacingSpeed: 'steady',
      pacingSpeedLabel: '稳步推进',
      pacingExpansionMode: 'standard',
      pacingExpansionLabel: '常规展开',
      wordCountRange: [2500, 3500],
      bookDistributionProfile: 'dual_track_hybrid',
      bookDistributionLabel: '免费+付费双轨',
      isOverrideActive: false,
      activeFiveStageSlots: [],
    } as unknown as ChapterAlignedReferenceResult['effectiveRulesSummary'],
    updateChapterOverrides: vi.fn(async () => undefined),
    togglePinnedCard: vi.fn(async () => undefined),
    togglePinnedPromise: vi.fn(async () => undefined),
    reloadWritingRules: vi.fn(async () => undefined),
  };
}

function flattenYamlKeys(obj: unknown, prefix = ''): Map<string, string> {
  const result = new Map<string, string>();
  if (!obj || typeof obj !== 'object') return result;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      result.set(full, v);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [ck, cv] of flattenYamlKeys(v, full)) {
        result.set(ck, cv);
      }
    }
  }
  return result;
}

function extractPlaceholders(text: string): string[] {
  return Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]!).sort();
}

describe('Wave 8B Batch 8B.2: 写作页 × 总览页 × 大纲页 Atlas 空间微锚点渗透 UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    phaseDetailPaneStore.reset();
    resetActivePhaseTracking();
    useToastStore.setState({ toasts: [] });

    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: {
        readFile: vi.fn(async () => null),
        writeFile: vi.fn(async () => true),
        createEntry: vi.fn(async () => true),
      },
      setting: { syncField: vi.fn(async () => undefined) },
      project: { syncChaptersMeta: vi.fn(async () => ({ ok: true })) },
      chapter: { chapterDerivationStatus: vi.fn(async () => ({ byChapter: {} })) },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      activePage: 'writing',
      currentProject: {
        projectId: 'proj-w8b',
        name: '北境霜刃',
        path: PROJECT_PATH,
        type: 'novel',
      },
      projectDocumentHydrated: true,
      creativeFields: {
        writing_rules: DEFAULT_WRITING_RULES_CONFIG,
        asset_cards: [
          {
            id: 'loc-qingniu',
            type: 'location',
            name: '青牛镇',
            environment: '偏远边陲山镇，灵气稀薄',
            progressionTier: { levelRange: '炼气初期–炼气圆满', ceilingLimit: '筑基初期' },
            basics: { aliases: ['青牛村'] },
          },
          {
            id: 'loc-frost',
            type: 'location',
            name: '寒霜城',
            environment: '终年积雪的北境军镇，暗流涌动',
            progressionTier: { levelRange: '筑基中期–金丹初期', ceilingLimit: '金丹中期' },
            basics: { aliases: ['霜城'] },
          },
          {
            id: 'loc-ruins',
            type: 'location',
            name: '幽冥遗迹',
            environment: '封印千年的古修秘境',
            progressionTier: { levelRange: '金丹后期–元婴初期', ceilingLimit: '元婴后期' },
          },
        ],
        scene_graph: {
          lines: [{ id: 'line-main', name: '主线', phase_ref: 'phase-1' }],
          nodes: [
            {
              id: 'sc-1',
              title: '第一章 霜夜启程',
              storyTime: 1,
              lineTags: ['line-main'],
              presentationOrder: { chapter: 0, pos: 0 },
              location_refs: ['loc-qingniu'],
            },
            {
              id: 'sc-12',
              title: '第十二章 寒霜城围猎',
              storyTime: 12,
              lineTags: ['line-main'],
              presentationOrder: { chapter: 11, pos: 0 },
              location_refs: ['loc-frost'],
            },
          ],
          edges: [],
          art_overrides: [],
        },
        outline: {
          phases: [
            {
              id: 'phase-1',
              title: '第一卷 青牛出山',
              estimated_chapters: 30,
              map_location_refs: ['loc-qingniu'],
              protagonist_tier_identity: '炼气七层外门杂役',
              story_units: [
                {
                  id: 'unit-1',
                  phase_ref: 'phase-1',
                  title: '北上押镖',
                  estimated_episodes: 6,
                  spatial_trajectory: {
                    originObjectId: 'loc-qingniu',
                    destinationObjectId: 'obj-frost',
                  },
                },
              ],
            },
            {
              id: 'phase-2',
              title: '第二卷 寒霜血战',
              estimated_chapters: 40,
              map_location_refs: ['loc-frost'],
              protagonist_tier_identity: '筑基中期铁衣客卿',
              map_transition_trigger: '青牛镇惨案线索直指北境寒霜城军械库',
              map_change_precursors: {
                next_map_hint: '商队带来寒霜城铁令消息',
                current_map_exhausted: '青牛镇丹药与敌手已无历练价值',
              },
            },
          ],
        },
        episode_outlines: [
          {
            id: 'ep-1',
            index: 0,
            title: '雪夜启程',
            phase_ref: 'phase-1',
            unit_ref: 'unit-1',
            status: 'planned',
            character_progressions: [],
            emotional_beats: [],
            pacing_beats: [],
            foreshadowing: [],
            payoffs: [],
            dependsOn: [],
          },
        ],
      },
      fieldMetadata: {},
      novelChapters: [makeSampleChapter()],
      atlasSnapshot: null,
      atlasSnapshotProjectPath: null,
      atlasSnapshotViewpoint: null,
      atlasSnapshotAsOfChapterOrdinal: null,
      atlasSnapshotsByScope: {},
      atlasContinuityIssues: [],
      focusWorldMap: vi.fn(),
      setActivePage: vi.fn(),
      updateField: vi.fn((key, value) => {
        useAppStore.setState((s) => ({
          creativeFields: { ...s.creativeFields, [key]: value },
        }));
      }),
    });
  });

  afterEach(() => {
    cleanup();
  });

  // ── 1. 写作页：SpatialMiniRadarCard ──
  it('SpatialMiniRadarCard：0 地图静默 1 行轻引导；有地图默认折叠 1 行状态胶囊，展开含 1 跳邻接/敌友碰撞与世界图册深链', () => {
    const focusWorldMap = vi.fn();
    const setActivePage = vi.fn();
    useAppStore.setState({ atlasSnapshot: null, focusWorldMap, setActivePage });

    const { rerender } = render(
      <ClosureFluentProvider>
        <SpatialMiniRadarCard
          reference={makeAlignedReference()}
          chapterId="ch-12"
          chapterTitle="第12章 寒霜夜围"
        />
      </ClosureFluentProvider>,
    );

    // 0 地图：仅静默 1 行轻引导
    expect(screen.getByTestId('spatial-mini-radar').getAttribute('data-radar-state')).toBe('empty');
    expect(screen.queryByTestId('spatial-mini-radar-body')).toBeNull();
    fireEvent.click(screen.getByTestId('spatial-mini-radar-empty-open'));
    expect(focusWorldMap).toHaveBeenCalledWith(
      PROJECT_PATH,
      { kind: 'chapter-sandbox', chapterId: 'ch-12', chapterOrdinal: 12 },
      expect.objectContaining({
        asOfChapterOrdinal: 12,
        returnOrigin: expect.objectContaining({ page: 'writing', contextId: 'ch-12' }),
      }),
    );

    // 有地图：默认折叠为 1 行状态胶囊
    focusWorldMap.mockClear();
    useAppStore.setState({
      atlasSnapshot: makeSampleSnapshot(),
      atlasSnapshotProjectPath: PROJECT_PATH,
    });
    rerender(
      <ClosureFluentProvider>
        <SpatialMiniRadarCard
          reference={makeAlignedReference()}
          chapterId="ch-12"
          chapterTitle="第12章 寒霜夜围"
        />
      </ClosureFluentProvider>,
    );

    const toggle = screen.getByTestId('spatial-mini-radar-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('寒霜城');
    expect(screen.queryByTestId('spatial-mini-radar-body')).toBeNull();

    // 展开：SVG 雷达 + 1 跳通道 + 敌友雷达 + 碰撞预警 + [在世界图册查看]
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('spatial-mini-radar-svg')).toBeTruthy();
    expect(screen.getAllByText('断魂关').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId('spatial-mini-radar-routes').textContent).toContain('已封锁');
    expect(screen.getByTestId('spatial-mini-radar-characters').textContent).toContain('铁面督军');
    expect(screen.getByTestId('spatial-mini-radar-characters').textContent).toContain('逼近提醒');

    fireEvent.click(screen.getByTestId('spatial-mini-radar-open-atlas'));
    expect(focusWorldMap).toHaveBeenCalledWith(
      PROJECT_PATH,
      { kind: 'object', objectId: 'obj-frost', mapId: 'map-north' },
      expect.objectContaining({
        asOfChapterOrdinal: 12,
        returnOrigin: expect.objectContaining({ page: 'writing', contextId: 'ch-12' }),
      }),
    );
  });

  // ── 2. 写作页：ChapterRuleCapsuleBar 行程跨度异常按需胶囊 + 忽略持久化 ──
  it('ChapterRuleCapsuleBar：无空间异常时零噪音；存在行程跨度异常时按需显示胶囊并支持「已用文字交代 / 刻意跳切」忽略落盘', () => {
    const chapter = makeSampleChapter();
    const reference = makeAlignedReference();
    const issue: SpatialContinuityIssue = {
      id: 'issue-travel-12',
      issueCode: 'spatial-travel-conflict',
      severity: 'warning',
      sceneId: 'sc-12',
      chapterOrdinal: 12,
      objectId: 'obj-frost',
      locationId: 'loc-frost',
      fromTitle: '青牛镇',
      toTitle: '寒霜城',
      routeSummary: '青牛镇 → 寒霜城（约 3 日）',
      title: '行程跨度提示：青牛镇 → 寒霜城',
      message: '上一场仍在青牛镇，本章直接切入寒霜城，按图册路径需跨越约 3 日行程。',
      exempted: false,
      overrideCheckKey: 'spatial-travel-conflict',
      overrideScope: 'sc-12',
    };

    const { rerender } = render(
      <ClosureFluentProvider>
        <ChapterRuleCapsuleBar
          chapter={chapter}
          manuscriptPath="/w8b-writ-plt-project/chapters/ch-12.md"
          reference={reference}
        />
      </ClosureFluentProvider>,
    );

    // 0 异常：完全不显示空间胶囊
    expect(screen.queryByTestId('spatial-conflict-capsule-trigger')).toBeNull();

    // 注入当前章空间异常
    act(() => {
      useAppStore.setState({ atlasContinuityIssues: [issue] });
    });
    rerender(
      <ClosureFluentProvider>
        <ChapterRuleCapsuleBar
          chapter={chapter}
          manuscriptPath="/w8b-writ-plt-project/chapters/ch-12.md"
          reference={reference}
        />
      </ClosureFluentProvider>,
    );

    const pill = screen.getByTestId('spatial-conflict-capsule-trigger');
    expect(pill).toBeTruthy();
    fireEvent.click(pill);

    expect(screen.getByTestId('spatial-conflict-popover')).toBeTruthy();
    expect(screen.getAllByText(/青牛镇 → 寒霜城/).length).toBeGreaterThanOrEqual(1);

    // 点击「已用文字交代 / 刻意跳切」忽略
    fireEvent.click(screen.getByTestId('spatial-conflict-dismiss-issue-travel-12'));
    expect(screen.queryByTestId('spatial-conflict-capsule-trigger')).toBeNull();

    // 已写入 scene_graph.art_overrides
    const sg = useAppStore.getState().creativeFields.scene_graph as {
      art_overrides?: Array<{ check: string; scope?: string; reason?: string }>;
    };
    expect(
      sg.art_overrides?.some((o) => o.check === 'spatial-travel-conflict' && o.scope === 'sc-12'),
    ).toBe(true);

    // 回归锁（CDP QA #654/#656）：仅带 sceneId（缺 episodeId 与 chapterOrdinal）时仍能通过 scene_graph.nodes[].presentationOrder.chapter 匹配当前章触发胶囊
    const sceneOnlyIssue: SpatialContinuityIssue = {
      id: 'issue-travel-scene-only-12',
      issueCode: 'spatial-travel-conflict',
      severity: 'warning',
      sceneId: 'sc-12',
      objectId: 'obj-frost',
      title: '行程跨度冲突：青牛镇 → 寒霜城',
      message: '无 episodeId 场景也可通过 presentationOrder.chapter 命中第12章。',
      exempted: false,
      overrideCheckKey: 'spatial-travel-conflict',
      overrideScope: 'sc-12',
    };
    act(() => {
      useAppStore.setState({ atlasContinuityIssues: [sceneOnlyIssue] });
    });
    rerender(
      <ClosureFluentProvider>
        <ChapterRuleCapsuleBar
          chapter={chapter}
          manuscriptPath="/w8b-writ-plt-project/chapters/ch-12.md"
          reference={reference}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('spatial-conflict-capsule-trigger')).toBeTruthy();
  });

  // ── 3. 编辑器红线：TiptapEditor 默认正文 100% 零装饰 + 划词右键 + opt-in 开关 ──
  it('TiptapEditor：默认正文 100% 零下划线/底纹/悬浮按钮；划词右键「查看地点卡片」及 opt-in 开关可唤出 .closure-acrylic 轻卡', async () => {
    const focusWorldMap = vi.fn();
    useAppStore.setState({
      atlasSnapshot: makeSampleSnapshot(),
      atlasSnapshotProjectPath: PROJECT_PATH,
      focusWorldMap,
    });

    const { container } = render(
      <ClosureFluentProvider>
        <TiptapEditor
          content="夜雪压城，林澈孤身踏入寒霜城北门，风声呼啸。"
          onChange={vi.fn()}
          onSave={vi.fn()}
        />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('.ProseMirror')).toBeTruthy();
    });

    const prose = container.querySelector('.ProseMirror')!;
    // 绝对红线：默认状态下正文 DOM 内 0 mark / 0 button / 0 地点装饰节点
    expect(prose.querySelector('mark')).toBeNull();
    expect(prose.querySelector('button')).toBeNull();
    expect(prose.querySelector('[data-location-decoration]')).toBeNull();
    expect(screen.queryByTestId('editor-location-popover')).toBeNull();

    // opt-in 开关默认关闭
    const hintsToggle = screen.getByTestId('tiptap-location-hints-toggle');
    expect(hintsToggle.getAttribute('aria-pressed')).toBe('false');

    // 模拟用户划词选中「寒霜城」后右键菜单
    const origGetSelection = window.getSelection;
    window.getSelection = (() => ({
      toString: () => '寒霜城',
    })) as unknown as typeof window.getSelection;
    try {
      fireEvent.contextMenu(prose, { clientX: 160, clientY: 180 });
      const locMenuItem = screen.getByText(/查看地点卡片：「寒霜城」/);
      expect(locMenuItem).toBeTruthy();
      fireEvent.click(locMenuItem);
    } finally {
      window.getSelection = origGetSelection;
    }

    const popover = screen.getByTestId('editor-location-popover');
    expect(popover.className).toContain('closure-acrylic');
    expect(popover.textContent).toContain('寒霜城');

    // 点击 [在世界图册定位] 调 focusWorldMap
    fireEvent.click(screen.getByTestId('editor-location-focus-atlas'));
    expect(focusWorldMap).toHaveBeenCalledWith(
      PROJECT_PATH,
      { kind: 'object', objectId: 'obj-frost', mapId: 'map-north' },
      expect.objectContaining({
        returnOrigin: expect.objectContaining({ page: 'writing' }),
      }),
    );

    // 主动开启 opt-in 开关后正文依旧零装饰
    fireEvent.click(hintsToggle);
    expect(hintsToggle.getAttribute('aria-pressed')).toBe('true');
    expect(prose.querySelector('mark')).toBeNull();
    expect(prose.querySelector('button')).toBeNull();
  });

  // ── 4. 总览页：MapTransitionPrecursorsBar + 世界图册快捷入口 + 已落图比例 ──
  it('OverviewPage & MapTransitionPrecursorsBar：少于2卷隐藏；>=2卷默认折叠1行，展开对比上卷→本卷舞台/战力阶层/换图契机并支持直跳世界图册', () => {
    const focusWorldMap = vi.fn();
    useAppStore.setState({
      activePage: 'overview',
      atlasSnapshot: makeSampleSnapshot(),
      atlasSnapshotProjectPath: PROJECT_PATH,
      focusWorldMap,
    });

    // < 2 卷时不渲染
    const singleRender = render(
      <ClosureFluentProvider>
        <MapTransitionPrecursorsBar
          phases={[{ id: 'p-only', title: '单卷' }]}
          locationCards={[]}
          projectPath={PROJECT_PATH}
          outlineLocked={false}
          isSandboxShowcase={false}
          onUpdateTransitionTrigger={vi.fn()}
          onFocusPhaseAtlas={vi.fn()}
          t={t}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('map-transition-precursors-bar')).toBeNull();
    singleRender.unmount();

    // 完整 OverviewPage (>= 2 卷)
    render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    // 快捷动作区包含「世界图册」入口
    const openAtlasBtn = screen.getByTestId('overview-open-atlas-btn');
    fireEvent.click(openAtlasBtn);
    expect(focusWorldMap).toHaveBeenCalledWith(
      PROJECT_PATH,
      { kind: 'time-slice' },
      expect.objectContaining({ returnOrigin: expect.objectContaining({ page: 'overview' }) }),
    );

    // 地点统计卡显示已落图比例（loc-frost & loc-qingniu 已落图，loc-ruins 待落图 => 2/3）
    expect(screen.getByTestId('overview-locations-mapped-sub').textContent).toContain('2/3');

    // 换图三前兆对比条默认折叠 1 行
    const bar = screen.getByTestId('map-transition-precursors-bar');
    expect(bar).toBeTruthy();
    expect(screen.queryByTestId('map-transition-precursors-body')).toBeNull();

    // 展开对比「青牛镇 → 寒霜城」及主角阶层 vs progressionTier.levelRange
    fireEvent.click(screen.getByTestId('map-transition-precursors-toggle'));
    const body = screen.getByTestId('map-transition-precursors-body');
    expect(body).toBeTruthy();
    expect(body.textContent).toContain('青牛镇');
    expect(body.textContent).toContain('寒霜城');
    expect(screen.getByTestId('precursors-level-range-phase-2').textContent).toContain(
      '筑基中期–金丹初期',
    );

    // 行内编辑换图契机写回 outline
    const triggerInput = screen.getByTestId('precursors-trigger-input-phase-2') as HTMLInputElement;
    fireEvent.change(triggerInput, { target: { value: '铁令密诏曝光，被迫北迁寒霜城' } });
    const updatedOutline = useAppStore.getState().creativeFields.outline as {
      phases: OutlinePhase[];
    };
    expect(updatedOutline.phases[1]?.map_transition_trigger).toBe('铁令密诏曝光，被迫北迁寒霜城');

    // 点击对比行的「在世界图册查看」跳入 phase-stage
    focusWorldMap.mockClear();
    fireEvent.click(screen.getByTestId('precursors-atlas-jump-phase-2'));
    expect(focusWorldMap).toHaveBeenCalledWith(
      PROJECT_PATH,
      expect.objectContaining({
        kind: 'phase-stage',
        phaseId: 'phase-2',
      }),
      expect.objectContaining({ returnOrigin: expect.objectContaining({ page: 'overview' }) }),
    );
  });

  // ── 5. 大纲页：PhaseCard / PhaseDetailPane / StoryUnitsSection / PhaseEpisodes / OutlineSandboxView ──
  it('大纲页：PhaseCard 地点微胶囊、PhaseDetailPane 折叠空间区、StoryUnit 路线跨度胶囊与「查看单元行进路线」、安全挂载章节地点且严保 .outline-ep-form 零 button', () => {
    const focusWorldMap = vi.fn();
    useAppStore.setState({
      activePage: 'outline',
      atlasSnapshot: makeSampleSnapshot(),
      atlasSnapshotProjectPath: PROJECT_PATH,
      focusWorldMap,
    });

    const phases = (useAppStore.getState().creativeFields.outline as { phases: OutlinePhase[] })
      .phases;
    const phase1 = phases[0]!;
    const unit1 = phase1.story_units![0] as StoryUnit;
    const ep1 = (useAppStore.getState().creativeFields.episode_outlines as EpisodeOutline[])[0]!;

    // 5a. PhaseCard：有地点显示胶囊，无地点不渲染
    const cardView = render(
      <ClosureFluentProvider>
        <PhaseCard
          phase={phase1}
          index={0}
          selected={false}
          sceneCount={1}
          episodes={[ep1]}
          pulse={false}
          locked={false}
          onSelect={vi.fn()}
          onRemove={vi.fn()}
          onDragStart={vi.fn()}
          onDragOver={vi.fn()}
          onDragEnd={vi.fn()}
          moveMenu={{ prevTitle: null, nextTitle: null, onMoveTo: vi.fn() }}
          t={t}
        />
        <PhaseCard
          phase={{ id: 'phase-empty', title: '无地点卷' }}
          index={1}
          selected={false}
          sceneCount={0}
          episodes={[]}
          pulse={false}
          locked={false}
          onSelect={vi.fn()}
          onRemove={vi.fn()}
          onDragStart={vi.fn()}
          onDragOver={vi.fn()}
          onDragEnd={vi.fn()}
          moveMenu={{ prevTitle: null, nextTitle: null, onMoveTo: vi.fn() }}
          t={t}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('phase-card-locations-phase-1').textContent).toContain('青牛镇');
    expect(screen.queryByTestId('phase-card-locations-phase-empty')).toBeNull();
    cardView.unmount();

    // 5b. StoryUnitsSection：路线跨度胶囊 + [查看单元行进路线]
    const unitsView = render(
      <ClosureFluentProvider>
        <StoryUnitsSection
          phaseId={phase1.id}
          units={[unit1]}
          phaseLocationRefs={phase1.map_location_refs}
          locked={false}
          isSkeletonMode={false}
          onChangeUnits={vi.fn()}
          t={t}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('unit-route-span-unit-1').textContent).toContain('青牛镇 → 寒霜城');
    fireEvent.click(screen.getByTestId('unit-view-atlas-route-unit-1'));
    expect(focusWorldMap).toHaveBeenCalledWith(
      PROJECT_PATH,
      {
        kind: 'story-unit-route',
        phaseId: 'phase-1',
        unitId: 'unit-1',
        locationRefs: ['loc-qingniu', 'obj-frost'],
      },
      expect.objectContaining({
        returnOrigin: expect.objectContaining({ page: 'outline', contextId: 'unit-1' }),
      }),
    );
    unitsView.unmount();

    // 5c. PhaseDetailPane：折叠「本卷舞台与换图三前兆」+ 集纲页安全挂载地点 & 严保 .outline-ep-form 零 <button>
    const onUpdatePhase = vi.fn();
    const onUpdateEpisode = vi.fn();
    const paneView = render(
      <ClosureFluentProvider>
        <PhaseDetailPane
          phase={phase1}
          index={0}
          open={true}
          onExited={vi.fn()}
          onClose={vi.fn()}
          prevTitle={null}
          nextTitle={null}
          onMoveTo={vi.fn()}
          onRemove={vi.fn()}
          onUpdate={onUpdatePhase}
          onPolishField={vi.fn()}
          sceneGraph={useAppStore.getState().creativeFields.scene_graph}
          sceneCount={1}
          episodes={[ep1]}
          storyUnits={phase1.story_units}
          turningPoints={[]}
          turningPointAnchors={[]}
          onJumpToScene={vi.fn()}
          onGoStructure={vi.fn()}
          outlineLocked={false}
          episodesLocked={false}
          aiDisabled={false}
          focusTitleRequest={false}
          onTitleFocused={vi.fn()}
          episodeHandlers={{
            onUpdateEpisode,
            onAddEpisode: vi.fn(),
            onRemoveEpisode: vi.fn(),
            onRefineEpisodes: vi.fn(),
            episodeStructure: { canResolve: () => true, onView: vi.fn() },
            onDiscussEpisode: vi.fn(),
          }}
          t={t}
        />
      </ClosureFluentProvider>,
    );

    // 概要页空间区默认折叠
    expect(screen.queryByTestId('phase-pane-spatial-body')).toBeNull();
    fireEvent.click(screen.getByTestId('phase-pane-spatial-toggle'));
    expect(screen.getByTestId('phase-pane-spatial-body')).toBeTruthy();

    // 切到集纲页：检查 .outline-ep-form 零 <button> 不变量 + 章节地点 Popover 同步 scene_graph.nodes[].location_refs
    act(() => {
      phaseDetailPaneStore.setTab('episodes');
    });
    const editBtn = document.querySelector('.outline-ep-edit') as HTMLButtonElement;
    fireEvent.click(editBtn);
    const epForm = document.querySelector('.outline-ep-form');
    expect(epForm).toBeTruthy();
    expect(epForm!.querySelector('button')).toBeNull();

    // 地点标签在行头（表单外），点击可更改并同步写入同章首场景 location_refs
    const locChip = screen.getByTestId('ep-location-chip-ep-1');
    expect(locChip.textContent).toContain('青牛镇');
    fireEvent.click(locChip);
    fireEvent.change(screen.getByTestId('ep-location-select-ep-1'), {
      target: { value: 'loc-frost' },
    });
    const nextSg = useAppStore.getState().creativeFields.scene_graph as {
      nodes: Array<{ id: string; location_refs?: string[] }>;
    };
    expect(nextSg.nodes.find((n) => n.id === 'sc-1')?.location_refs).toEqual(['loc-frost']);

    // 展开工艺卡修改 schema 原生 spatialTransition.mode
    fireEvent.click(screen.getByTestId('toggle-ep-craft-ep-1'));
    fireEvent.change(screen.getByTestId('ep-spatial-transition-select-ep-1'), {
      target: { value: 'montage_skip' },
    });
    expect(onUpdateEpisode).toHaveBeenCalledWith('ep-1', {
      spatialTransition: { mode: 'montage_skip' },
    });
    paneView.unmount();

    // 5d. OutlineSandboxView（在 OutlineEditor 默认沙盘视图内）：泳道路线胶囊 + [查看单元行进路线] + 单章地点芯片
    focusWorldMap.mockClear();
    useAppStore.setState({
      outlineView: {
        viewMode: 'sandbox',
        selectedPhaseId: 'phase-1',
        detailOpen: false,
        inspectorTarget: null,
        draftsOpen: { characters: false, arc: false, pacing: false },
      },
      outlineViewHydratedPath: PROJECT_PATH,
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );

    // 1A 渐进式披露：单元战术诊断区默认折叠，展开后露出路线胶囊与「查看单元行进路线」
    fireEvent.click(screen.getByTestId('unit-tactical-toggle-unit-1'));
    expect(screen.getByTestId('sandbox-unit-route-capsule-unit-1').textContent).toContain('青牛镇');
    expect(screen.getByTestId('sandbox-ep-location-chip-ep-1')).toBeTruthy();
    // P2 #10a 回归锁：PhaseMapReliefBar 右上按钮在中文界面显示「世界图册」而非硬编码英文「Atlas」
    expect(screen.getByTestId('phase-map-relief-atlas-btn').textContent).toContain('世界图册');
    expect(screen.getByTestId('phase-map-relief-atlas-btn').textContent).not.toContain('Atlas');
    // 1A 渐进式披露：单元路线按钮已收纳至泳道头「更多」菜单
    const unitSection = document.querySelector<HTMLElement>('[data-sandbox-unit-id="unit-1"]')!;
    fireEvent.click(unitSection.querySelector<HTMLElement>('.outline-move-btn')!);
    fireEvent.click(screen.getByTestId('unit-atlas-route-unit-1'));
    expect(focusWorldMap).toHaveBeenCalledWith(
      PROJECT_PATH,
      expect.objectContaining({
        kind: 'story-unit-route',
        phaseId: 'phase-1',
        unitId: 'unit-1',
      }),
      expect.objectContaining({
        returnOrigin: expect.objectContaining({ page: 'outline', contextId: 'unit-1' }),
      }),
    );
  });

  // ── 6. i18n 1:1 键/占位符对称性与 CSS >=12px / 零裸色守卫 ──
  it('i18n YAML (writing/outline) 1:1 键与占位符完全对称，新增 CSS 无裸色与 <12px 字号', () => {
    const namespaces = ['writing', 'outline'] as const;
    for (const ns of namespaces) {
      const zhRaw = readFileSync(
        resolve(__dirname, `../src/shared/i18n/zh-CN/${ns}.yaml`),
        'utf-8',
      );
      const enRaw = readFileSync(
        resolve(__dirname, `../src/shared/i18n/en-US/${ns}.yaml`),
        'utf-8',
      );
      const zhMap = flattenYamlKeys(parseYaml(zhRaw));
      const enMap = flattenYamlKeys(parseYaml(enRaw));

      expect([...zhMap.keys()].sort()).toEqual([...enMap.keys()].sort());
      for (const [k, zhVal] of zhMap) {
        const enVal = enMap.get(k)!;
        expect(zhVal.trim().length, `zh-CN ${ns}.${k}`).toBeGreaterThan(0);
        expect(enVal.trim().length, `en-US ${ns}.${k}`).toBeGreaterThan(0);
        expect(extractPlaceholders(zhVal), `placeholders ${ns}.${k}`).toEqual(
          extractPlaceholders(enVal),
        );
      }
    }

    // 校验新增 Wave 8B CSS 块不含裸 hex/rgba、backdrop-filter 或 <12px font-size，且防 Flex 压扁守卫生效
    const writingCss = readFileSync(
      resolve(__dirname, '../src/features/writing/writing.css'),
      'utf-8',
    );
    const overviewCss = readFileSync(
      resolve(__dirname, '../src/features/overview/overviewSetup.css'),
      'utf-8',
    );
    const precursorsTsx = readFileSync(
      resolve(__dirname, '../src/features/overview/MapTransitionPrecursorsBar.tsx'),
      'utf-8',
    );
    expect(writingCss).toMatch(/\.writing-ref-scroll\s*>\s*\*\s*\{[^}]*flex-shrink\s*:\s*0/s);
    expect(writingCss).toMatch(/\.writing-spatial-radar\s*\{[^}]*flex-shrink\s*:\s*0/s);
    // P1 #4 回归锁：前兆完成度徽章禁止使用浅底白字 outline/subtle 低对比组合
    expect(precursorsTsx).not.toMatch(/appearance="outline"\s+color="subtle"/);
    // P2 #10a 回归锁：zh-CN 与 en-US 的 mapReliefAtlasBtn 1:1 对称本地化
    expect(translate('zh-CN', 'outlinePage.v3.mapReliefAtlasBtn')).toBe('世界图册');
    expect(translate('en-US', 'outlinePage.v3.mapReliefAtlasBtn')).toBe('Atlas');

    const w8bWritingBlock = writingCss.slice(writingCss.indexOf('/* ── Wave 8B:'));
    const w8bOverviewBlock = overviewCss.slice(overviewCss.indexOf('/* ── Wave 8B:'));
    for (const block of [w8bWritingBlock, w8bOverviewBlock]) {
      expect(block.length).toBeGreaterThan(100);
      expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(block).not.toMatch(/\brgba?\s*\(/i);
      expect(block).not.toMatch(/backdrop-filter\s*:/i);
      const fontSizes = Array.from(block.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi), (m) =>
        Number(m[1]),
      );
      for (const px of fontSizes) {
        expect(px).toBeGreaterThanOrEqual(12);
      }
    }
  });

  // ── 7. Minor-2：SpatialMiniRadarCard 视角隔离与作用域快照缓存防污染 ──
  it('SpatialMiniRadarCard (Minor-2)：pre_chapter_baseline 显式透传 viewpoint=reader 并隔离作用域快照缓存，不污染全局作者快照', async () => {
    const authorSnapshot = makeSampleSnapshot({
      asOfChapterOrdinal: undefined,
      viewpoint: 'author',
      locationBindings: [
        {
          objectId: 'obj-secret',
          locationId: 'loc-frost',
          title: '暗影总坛',
          kind: 'room',
          domainId: 'dom-north',
          mapId: 'map-north',
          mapTitle: '北境大地图',
          hierarchyPath: ['北境疆域', '暗影总坛'],
          fogVisibility: 'secret_author_only',
          sceneIds: ['sc-12'],
          neighborCount: 0,
          neighbors: [],
        },
      ],
    });
    const readerSnapshot = makeSampleSnapshot({
      asOfChapterOrdinal: 11,
      viewpoint: 'reader',
      locationBindings: [
        {
          objectId: 'obj-secret',
          locationId: 'loc-frost',
          title: '荒废客栈',
          kind: 'building',
          domainId: 'dom-north',
          mapId: 'map-north',
          mapTitle: '北境大地图',
          hierarchyPath: ['北境疆域', '荒废客栈'],
          fogVisibility: 'rumored',
          surfaceFacadeTitle: '荒废客栈',
          sceneIds: ['sc-12'],
          neighborCount: 0,
          neighbors: [],
        },
      ],
    });
    const chapterAuthorSnapshot = makeSampleSnapshot({
      asOfChapterOrdinal: 12,
      viewpoint: 'author',
      locationBindings: authorSnapshot.locationBindings,
    });

    const getSnapshot = vi.fn(
      async (input: { projectPath: string; asOfChapterOrdinal?: number; viewpoint?: string }) => {
        if (input.viewpoint === 'reader') return readerSnapshot;
        return chapterAuthorSnapshot;
      },
    );
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      ...((window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop ?? {}),
      atlas: {
        getSnapshot,
        bootstrapFromProject: vi.fn(),
        computeContinuityIssues: vi.fn(async () => []),
        adoptAssetAsBaseImage: vi.fn(),
      },
    };

    // 全局先缓存作者全知基线快照
    useAppStore.setState({
      atlasSnapshot: authorSnapshot,
      atlasSnapshotProjectPath: PROJECT_PATH,
      atlasSnapshotViewpoint: 'author',
      atlasSnapshotAsOfChapterOrdinal: null,
      atlasSnapshotsByScope: {},
    });

    const preChapterRef: ChapterAlignedReferenceResult = {
      ...makeAlignedReference(),
      horizonMode: 'pre_chapter_baseline',
      maxChapterOrdinal: 11,
      maxTimelinePosition: 11.999,
    };

    const { rerender } = render(
      <ClosureFluentProvider>
        <SpatialMiniRadarCard
          reference={preChapterRef}
          chapterId="ch-12"
          chapterTitle="第12章 寒霜夜围"
        />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(getSnapshot).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        asOfChapterOrdinal: 11,
        viewpoint: 'reader',
      });
    });

    // 读者视角下展示伪装表象「荒废客栈」，绝不泄露作者视角的「暗影总坛」
    const toggle = await screen.findByTestId('spatial-mini-radar-toggle');
    expect(toggle.textContent).toContain('荒废客栈');
    expect(toggle.textContent).not.toContain('暗影总坛');

    // 全局作者基线快照未被 reader 视角快照污染覆盖，而 reader 快照落在独立作用域缓存键下
    const stateAfterReader = useAppStore.getState();
    expect(stateAfterReader.atlasSnapshot).toBe(authorSnapshot);
    expect(stateAfterReader.atlasSnapshot?.locationBindings[0]?.title).toBe('暗影总坛');
    const readerKey = buildAtlasSnapshotScopeKey(PROJECT_PATH, {
      asOfChapterOrdinal: 11,
      viewpoint: 'reader',
    });
    expect(stateAfterReader.atlasSnapshotsByScope[readerKey]?.snapshot).toBe(readerSnapshot);

    // 切回 include_current_chapter（作者视角第 12 章）应独立拉取 viewpoint=author，且保留两个作用域缓存不互相污染
    const currentChapterRef: ChapterAlignedReferenceResult = {
      ...makeAlignedReference(),
      horizonMode: 'include_current_chapter',
      maxChapterOrdinal: 12,
    };
    rerender(
      <ClosureFluentProvider>
        <SpatialMiniRadarCard
          reference={currentChapterRef}
          chapterId="ch-12"
          chapterTitle="第12章 寒霜夜围"
        />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(getSnapshot).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        asOfChapterOrdinal: 12,
        viewpoint: 'author',
      });
    });
    expect(screen.getByTestId('spatial-mini-radar-toggle').textContent).toContain('暗影总坛');
    const authorCh12Key = buildAtlasSnapshotScopeKey(PROJECT_PATH, {
      asOfChapterOrdinal: 12,
      viewpoint: 'author',
    });
    expect(useAppStore.getState().atlasSnapshotsByScope[authorCh12Key]?.snapshot).toBe(
      chapterAuthorSnapshot,
    );
    expect(useAppStore.getState().atlasSnapshotsByScope[readerKey]?.snapshot).toBe(readerSnapshot);
    // 全局作者基线快照仍保持原样（不被单章切片覆写）
    expect(useAppStore.getState().atlasSnapshot).toBe(authorSnapshot);
  });

  // ── 8. Minor-3：PhaseDetailPane 0 地图且无空间锚点/前兆数据时完全隐身 ──
  it('PhaseDetailPane (Minor-3)：0 地图且当前分卷无空间锚点/前兆数据时隐藏空折叠行；有地图或有数据时显示', () => {
    const emptyPhase: OutlinePhase = {
      id: 'phase-plain',
      title: '纯文本卷',
      estimated_chapters: 10,
    };
    const renderPane = (phase: OutlinePhase) =>
      render(
        <ClosureFluentProvider>
          <PhaseDetailPane
            phase={phase}
            index={0}
            open={true}
            onExited={vi.fn()}
            onClose={vi.fn()}
            prevTitle={null}
            nextTitle={null}
            onMoveTo={vi.fn()}
            onRemove={vi.fn()}
            onUpdate={vi.fn()}
            onPolishField={vi.fn()}
            sceneGraph={null}
            sceneCount={0}
            episodes={[]}
            storyUnits={[]}
            turningPoints={[]}
            turningPointAnchors={[]}
            onJumpToScene={vi.fn()}
            onGoStructure={vi.fn()}
            outlineLocked={false}
            episodesLocked={false}
            aiDisabled={false}
            focusTitleRequest={false}
            onTitleFocused={vi.fn()}
            episodeHandlers={{
              onUpdateEpisode: vi.fn(),
              onAddEpisode: vi.fn(),
              onRemoveEpisode: vi.fn(),
              onRefineEpisodes: vi.fn(),
              episodeStructure: { canResolve: () => false, onView: vi.fn() },
              onDiscussEpisode: vi.fn(),
            }}
            t={t}
          />
        </ClosureFluentProvider>,
      );

    // 1. atlasSnapshot === null 且空分卷 -> 完全隐身
    useAppStore.setState({ atlasSnapshot: null, atlasSnapshotProjectPath: null });
    const v1 = renderPane(emptyPhase);
    expect(screen.queryByTestId('phase-pane-spatial-section')).toBeNull();
    v1.unmount();

    // 2. atlasSnapshot.hasAtlas === false 且空分卷 -> 完全隐身
    useAppStore.setState({
      atlasSnapshot: makeSampleSnapshot({ hasAtlas: false, maps: [], locationBindings: [] }),
      atlasSnapshotProjectPath: PROJECT_PATH,
    });
    const v2 = renderPane(emptyPhase);
    expect(screen.queryByTestId('phase-pane-spatial-section')).toBeNull();
    v2.unmount();

    // 3. 0 地图但分卷已有前兆触发数据 -> 显示折叠行（不丢失已有设定）
    const v3 = renderPane({
      ...emptyPhase,
      map_transition_trigger: '宗门试炼开启，前往外域',
    });
    expect(screen.getByTestId('phase-pane-spatial-section')).toBeTruthy();
    expect(screen.queryByTestId('phase-pane-spatial-body')).toBeNull();
    v3.unmount();

    // 4. 项目存在地图（hasAtlas: true）即使当前分卷尚无锚点 -> 显示折叠行以便绑定
    useAppStore.setState({
      atlasSnapshot: makeSampleSnapshot({ hasAtlas: true }),
      atlasSnapshotProjectPath: PROJECT_PATH,
    });
    const v4 = renderPane(emptyPhase);
    expect(screen.getByTestId('phase-pane-spatial-section')).toBeTruthy();
    v4.unmount();
  });
});
