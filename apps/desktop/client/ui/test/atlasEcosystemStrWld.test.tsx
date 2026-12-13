/**
 * Wave 8B Batch 8B.2 — 结构页 × 设定页 × 世界状态与自定义系统表 Atlas 空间微锚点渗透 UI 测试。
 *
 * 覆盖：
 *   1. Structure：SceneCard 绑定地点单行微标（未绑零额外 DOM）、StructureToolbar 空间校验开关、
 *      ValidationOverlay 空间冲突徽标 + SpatialOverridePopover 一键「刻意破格 / 瞬间切镜」降级与撤销、
 *      SceneDetailPane summary 顶栏发生地点 + 在地图中定位（带 storyTime 与 returnOrigin）+ reference 锚点保留。
 *   2. Setting：LocationAtlasMiniCard（已落图 112x64 SVG + 1跳邻居 + secret_author_only 状态 + 定位/地标概念图；
 *      未落图一键摆上地图；character 驻留行踪条；organization 掌控版图条）、SettingCardList 12px 已落图微标。
 *   3. World State & System Tables：WorldStatePanel L3 顶栏定位地图钮 + 反向跳转消费、
 *      WorldSubjectView 友好渲染 AtlasSpatialWorldIssue（spatial-sync）与「去图册一键同步」、
 *      WorldTableDesignerDialog 可选 spatialBinding 配置、WorldSystemTablesView 表格/按地点聚合切换 +
 *      每组「投影到地图」单主指标预算（同屏限 1 个主指标）。
 *   4. i18n 1:1 对称校验（structure / sceneDetail / settingPage / worldState）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as loadYaml } from 'yaml';
import {
  sceneGraphSchema,
  type AssetCard,
  type AtlasSpatialWorldIssue,
  type CustomWorldTableDef,
  type CustomWorldTableDetail,
  type CustomWorldTableSummary,
  type WorldOverview,
  type WorldSubjectDetail,
} from '@closure/shared-contracts';
import type {
  AtlasProjectSnapshot,
  SpatialContinuityIssue,
} from '../src/shared/api/atlasEcosystem';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { SceneCard } from '../src/features/structure/SceneCard';
import { SceneDetailPane } from '../src/features/structure/SceneDetailPane';
import {
  resetSceneDetailPaneState,
  setSceneDetailPaneTab,
} from '../src/features/structure/sceneDetailPaneState';
import { StructureToolbar } from '../src/features/structure/StructureToolbar';
import {
  ValidationBadges,
  getSpatialValidationEnabled,
  resetSpatialValidationState,
  setSpatialValidationEnabled,
} from '../src/features/structure/ValidationOverlay';
import { CardForm } from '../src/features/setting/CardForm';
import { SettingCardList } from '../src/features/setting/SettingCardList';
import { coerceAssetCards, countByGroupKey, groupCards } from '../src/features/setting/cardList';
import { WorldStatePanel } from '../src/features/world-state/WorldStatePanel';
import { WorldSubjectView } from '../src/features/world-state/WorldSubjectView';
import { WorldTableDesignerDialog } from '../src/features/world-state/WorldTableDesignerDialog';
import { useI18n } from '../src/shared/i18n/useI18n';
import zhStructureRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enStructureRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhSceneDetailRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enSceneDetailRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhSettingRaw from '../src/shared/i18n/zh-CN/setting.yaml?raw';
import enSettingRaw from '../src/shared/i18n/en-US/setting.yaml?raw';
import zhWorldRaw from '../src/shared/i18n/zh-CN/world.yaml?raw';
import enWorldRaw from '../src/shared/i18n/en-US/world.yaml?raw';

const PROJECT = {
  projectId: 'proj-w8b-str-wld',
  name: '霜城编年史',
  path: '/private/w8b-str-wld',
  type: 'novel' as const,
};

const LOCATION_CARD_CLOCK: AssetCard = {
  id: 'loc-clocktower',
  name: '钟楼',
  type: 'location',
  status: 'draft',
  tags: ['地标'],
  relationships: [],
  sourceRefs: [],
};

const LOCATION_CARD_GATE: AssetCard = {
  id: 'loc-northgate',
  name: '北境关口',
  type: 'location',
  status: 'draft',
  tags: [],
  relationships: [],
  sourceRefs: [],
};

const LOCATION_CARD_UNMAPPED: AssetCard = {
  id: 'loc-crypt',
  name: '雾底密室',
  type: 'location',
  status: 'draft',
  tags: [],
  relationships: [],
  sourceRefs: [],
};

const CHARACTER_CARD_HERO: AssetCard = {
  id: 'char-lin',
  name: '林彻',
  type: 'character',
  status: 'draft',
  tags: [],
  relationships: [],
  sourceRefs: [],
};

const ORG_CARD_GUILD: AssetCard = {
  id: 'org-iron',
  name: '铁穹守望团',
  type: 'organization',
  status: 'draft',
  tags: [],
  relationships: [],
  sourceRefs: [],
};

const SNAPSHOT_FIXTURE: AtlasProjectSnapshot = {
  hasAtlas: true,
  revision: 4,
  projectId: PROJECT.projectId,
  domains: [{ domainId: 'dom-1', title: '北境大陆', geometryKind: 'plane', mapIds: ['map-1'] }],
  maps: [
    {
      mapId: 'map-1',
      title: '霜城全图',
      domainId: 'dom-1',
      viewKind: 'region',
      hasBaseImage: false,
      objectCount: 2,
      connectionCount: 1,
    },
  ],
  locationBindings: [
    {
      objectId: 'obj-clocktower',
      locationId: 'loc-clocktower',
      title: '钟楼',
      kind: 'building',
      domainId: 'dom-1',
      mapId: 'map-1',
      mapTitle: '霜城全图',
      hierarchyPath: ['北境大陆', '霜城全图', '钟楼'],
      position: { x: 100, y: 100 },
      storyState: 'damaged',
      damageSummary: '塔顶损毁',
      fogVisibility: 'public',
      sceneIds: ['scene-1'],
      neighborCount: 2,
      neighbors: [
        {
          connectionId: 'conn-1',
          objectId: 'obj-northgate',
          locationId: 'loc-northgate',
          title: '北境关口',
          passageKind: 'road',
          direction: 'bidirectional',
          passableStatus: 'open',
          distanceLabel: '12 km',
          durationLabel: '3 小时',
          position: { x: 180, y: 120 },
        },
        {
          connectionId: 'conn-2',
          objectId: 'obj-alley',
          title: '暗巷密道',
          passageKind: 'secret',
          direction: 'bidirectional',
          passableStatus: 'secret',
          position: { x: 40, y: 70 },
        },
      ],
    },
    {
      objectId: 'obj-northgate',
      locationId: 'loc-northgate',
      title: '北境关口',
      kind: 'site',
      domainId: 'dom-1',
      mapId: 'map-1',
      mapTitle: '霜城全图',
      hierarchyPath: ['北境大陆', '霜城全图', '北境关口'],
      position: { x: 180, y: 120 },
      fogVisibility: 'secret_author_only',
      sceneIds: ['scene-2'],
      neighborCount: 1,
      neighbors: [],
    },
  ],
  unmappedLocations: [{ locationId: 'loc-crypt', name: '雾底密室' }],
  characterPlacements: [
    {
      characterId: 'subj-lin',
      sourceCardId: 'char-lin',
      name: '林彻',
      role: 'protagonist',
      objectId: 'obj-clocktower',
      locationId: 'loc-clocktower',
      locationTitle: '钟楼',
      mapId: 'map-1',
      storyTime: 12,
      trailObjectIds: ['obj-northgate', 'obj-clocktower'],
      trailLocationTitles: ['北境关口', '钟楼'],
    },
  ],
  collisionAlerts: [],
  territoryOverlays: [
    {
      objectId: 'obj-clocktower',
      locationId: 'loc-clocktower',
      title: '钟楼',
      mapId: 'map-1',
      controllingFactionId: 'org-iron',
      factionName: '铁穹守望团',
      controlStatus: 'controlled',
    },
    {
      objectId: 'obj-northgate',
      locationId: 'loc-northgate',
      title: '北境关口',
      mapId: 'map-1',
      controllingFactionId: 'org-iron',
      factionName: '铁穹守望团',
      controlStatus: 'contested',
    },
  ],
  fogBindings: [],
  customTableLocationMetrics: [],
  syncInboxCount: 0,
  connections: [],
};

const SPATIAL_ISSUE_TRAVEL: SpatialContinuityIssue = {
  id: 'sp-issue-travel-1',
  issueCode: 'spatial-travel-conflict',
  severity: 'warning',
  sceneId: 'scene-1',
  fromSceneId: 'scene-0',
  fromObjectId: 'obj-clocktower',
  toObjectId: 'obj-northgate',
  fromTitle: '钟楼',
  toTitle: '北境关口',
  title: '钟楼 → 北境关口行程冲突',
  message: '从「钟楼」到「北境关口」预计需要 3 小时，但相邻场次间故事时间未留出行程。',
  suggestion: '调整场次间隔或标记为刻意破格切镜。',
  estimatedHours: 3,
  exempted: false,
  overrideCheckKey: 'spatial-travel-conflict',
  overrideScope: 'scene-1',
};

const SPATIAL_ISSUE_SECRET: SpatialContinuityIssue = {
  id: 'sp-issue-secret-1',
  issueCode: 'spatial-secret-leak',
  severity: 'warning',
  sceneId: 'scene-1',
  toObjectId: 'obj-northgate',
  toTitle: '北境关口',
  title: '秘密地点提前暴露',
  message: '当前场次过早暴露了尚未向读者揭晓的秘密地点「北境关口」。',
  exempted: false,
  overrideCheckKey: 'spatial-secret-leak',
  overrideScope: 'scene-1',
};

const SPATIAL_SYNC_ISSUE: AtlasSpatialWorldIssue = {
  code: 'spatial-sync',
  path: '/location/status',
  message: '世界状态已记录钟楼塔顶损毁，图册节点状态尚未同步。',
  spatial: {
    disposition: 'impact',
    commandSha256: 'a'.repeat(64),
    basisSha256: 'b'.repeat(64),
    mapRevision: 4,
    sourceRefs: [],
    targets: [{ collection: 'objects', id: 'obj-clocktower' }],
    evidence: {
      proposal: {
        kind: 'atlas-sync-proposal',
        native: {
          operation: {
            projectPath: PROJECT.path,
            sessionId: 'sess-1',
            originalRequestId: 'req-1',
          },
          conversationId: 'conv-1',
          requestId: 'req-1',
          occurrence: {
            kind: 'live-tool',
            sourceMessageId: 'pi@1',
            callId: 'call-1',
            callIndex: 0,
            toolName: 'atlas_sync_propose',
          },
          occurrenceKey: 'occ-1',
          toolResultEntryId: 'entry-1',
          paramsSha256: 'c'.repeat(64),
          resultSha256: 'd'.repeat(64),
        },
        commandSha256: 'a'.repeat(64),
        basisSha256: 'b'.repeat(64),
      },
    },
  },
};

function buildBaseGraph() {
  return sceneGraphSchema.parse({
    lines: [{ id: 'l1', name: '主线', topology_role: 'converging', is_main_thread: true }],
    nodes: [
      {
        id: 'scene-1',
        title: '钟楼夜谈',
        lineTags: ['l1'],
        storyTime: 10,
        role: 'normal',
        assetRefs: ['loc-clocktower'],
        presentationOrder: { chapter: 0, pos: 0 },
      },
      {
        id: 'scene-2',
        title: '关口遇袭',
        lineTags: ['l1'],
        storyTime: 11,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 1 },
      },
      {
        id: 'scene-unbound',
        title: '无地点独白',
        lineTags: ['l1'],
        storyTime: 12,
        role: 'normal',
        presentationOrder: { chapter: 1, pos: 0 },
      },
    ],
    edges: [],
  });
}

function mount(ui: React.ReactNode) {
  return render(<ClosureFluentProvider>{ui}</ClosureFluentProvider>);
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  useAppStore.setState({ currentProject: null });
  runProjectResets();
  resetSceneDetailPaneState();
  resetSpatialValidationState();
  // Set currentProject first so project-change reset listener fires before seeding state.
  useAppStore.setState({ currentProject: PROJECT });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    activePage: 'structure',
    mainView: 'page',
    worldMapTarget: null,
    worldMapFocusTarget: null,
    atlasHostTarget: null,
    atlasReturnOrigin: null,
    atlasSnapshot: SNAPSHOT_FIXTURE,
    atlasSnapshotProjectPath: PROJECT.path,
    atlasSnapshotLoading: false,
    atlasContinuityIssues: [SPATIAL_ISSUE_TRAVEL, SPATIAL_ISSUE_SECRET],
    creativeFields: {
      asset_cards: [
        LOCATION_CARD_CLOCK,
        LOCATION_CARD_GATE,
        LOCATION_CARD_UNMAPPED,
        CHARACTER_CARD_HERO,
        ORG_CARD_GUILD,
      ],
      scene_graph: buildBaseGraph(),
    },
    selectedNodeId: 'scene-1',
  } as any);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).closureDesktop;
});

describe('Wave 8B — Structure Page Atlas micro-anchors & spatial validation', () => {
  it('renders single-line location badge on bound SceneCard and omits it when unbound', () => {
    const boundCell = {
      nodeId: 'scene-1',
      lineId: 'l1',
      subIndex: 0,
      title: '钟楼夜谈',
      role: 'normal' as const,
      storyTime: 10,
      chapter: 0,
      pos: 0,
      col: 0,
      row: 0,
    };
    const unboundCell = {
      nodeId: 'scene-unbound',
      lineId: 'l1',
      subIndex: 0,
      title: '无地点独白',
      role: 'normal' as const,
      storyTime: 12,
      chapter: 1,
      pos: 0,
      col: 1,
      row: 0,
    };

    const { rerender, container } = mount(
      <SceneCard
        cell={boundCell}
        displacement={{ kind: 'none' }}
        visibility={{ kind: 'visible' }}
        showDisplacement={false}
        showVisibility={false}
      />,
    );

    const badge = container.querySelector('[data-scene-location-badge="loc-clocktower"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain('钟楼');
    // P1 #2 regression lock: title and location pill stack vertically inside .scene-card-body so narrow columns never squeeze title to 0px
    const body = container.querySelector('.scene-card-body');
    const title = body?.querySelector('.scene-card-title');
    expect(body).not.toBeNull();
    expect(title?.textContent).toBe('钟楼夜谈');
    expect(badge?.parentElement).toBe(body);
    expect(container.querySelector('.scene-card--has-location')).not.toBeNull();

    rerender(
      <ClosureFluentProvider>
        <SceneCard
          cell={unboundCell}
          displacement={{ kind: 'none' }}
          visibility={{ kind: 'visible' }}
          showDisplacement={false}
          showVisibility={false}
        />
      </ClosureFluentProvider>,
    );
    expect(container.querySelector('[data-scene-location-badge]')).toBeNull();
  });

  it('toggles spatialValidation in StructureToolbar Display Options and refreshes continuity issues', async () => {
    const computeContinuityIssues = vi.fn().mockResolvedValue([SPATIAL_ISSUE_TRAVEL]);
    (window as unknown as Record<string, unknown>).closureDesktop = {
      atlas: {
        getSnapshot: vi.fn().mockResolvedValue(SNAPSHOT_FIXTURE),
        bootstrapFromProject: vi.fn(),
        computeContinuityIssues,
        adoptAssetAsBaseImage: vi.fn(),
      },
    };

    mount(
      <StructureToolbar
        hasGraph={true}
        scopeOptions={[]}
        scopeId={null}
        scopeSummary={null}
        onScopeChange={vi.fn()}
        canLocate={false}
        onLocate={vi.fn()}
        onFitWidth={vi.fn()}
        lines={[{ id: 'l1', name: '主线' }]}
      />,
    );

    expect(getSpatialValidationEnabled()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '显示选项' }));
    const spatialItem = await screen.findByText('空间校验');
    fireEvent.click(spatialItem);

    expect(getSpatialValidationEnabled()).toBe(true);
    await waitFor(() => {
      expect(computeContinuityIssues).toHaveBeenCalledWith({ projectPath: PROJECT.path });
    });
  });

  it('renders spatial-travel-conflict & spatial-secret-leak in ValidationBadges and downgrades via 1-step literary override', async () => {
    const saveSceneGraph = vi.fn().mockResolvedValue(true);
    useAppStore.setState({ saveSceneGraph } as any);

    const rawEnumTravelIssue: SpatialContinuityIssue = {
      ...SPATIAL_ISSUE_TRAVEL,
      message: '当前无可用通路，需交代绕行或标记 freeform_override',
    };
    const { container, rerender } = mount(
      <ValidationBadges
        issues={[]}
        spatialIssues={[rawEnumTravelIssue, SPATIAL_ISSUE_SECRET]}
        artOverrides={[]}
      />,
    );

    const spatialBtn = container.querySelector(
      '[data-validation-spatial-badge="warning"]',
    ) as HTMLButtonElement | null;
    expect(spatialBtn).not.toBeNull();
    // P1 #5b regression lock: tooltip & popover must sanitize raw freeform_override into natural Chinese
    expect(spatialBtn?.getAttribute('title')).not.toContain('freeform_override');
    expect(spatialBtn?.getAttribute('title')).toContain('刻意破格');

    fireEvent.click(spatialBtn!);
    expect(await screen.findByText(/行程跨度提醒/)).toBeInTheDocument();
    expect(screen.getByText(/未揭晓秘密地点提醒/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('freeform_override');
    expect(document.body.textContent).toContain('刻意破格');

    const triggerBtns = document.body.querySelectorAll('[data-action="spatial-override-trigger"]');
    expect(triggerBtns.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(triggerBtns[0]!);

    const presetBtn = document.body.querySelector(
      '[data-spatial-override-reason="omit_travel"]',
    ) as HTMLButtonElement | null;
    expect(presetBtn).not.toBeNull();
    fireEvent.click(presetBtn!);

    await waitFor(() => {
      expect(saveSceneGraph).toHaveBeenCalledTimes(1);
    });
    const savedGraph = saveSceneGraph.mock.calls[0]![0];
    expect(savedGraph.art_overrides).toHaveLength(1);
    expect(savedGraph.art_overrides[0]).toMatchObject({
      check: 'spatial-travel-conflict',
      scope: 'scene-1',
      reason: '省略赶路',
    });

    // When both overrides are applied (including raw freeform_override reason), badge downgrades and leaks zero English schema keys
    rerender(
      <ClosureFluentProvider>
        <ValidationBadges
          issues={[]}
          spatialIssues={[rawEnumTravelIssue, SPATIAL_ISSUE_SECRET]}
          artOverrides={[
            { check: 'spatial-travel-conflict', scope: 'scene-1', reason: 'freeform_override' },
            { check: 'spatial-secret-leak', scope: 'scene-1', reason: '回忆插叙' },
          ]}
        />
      </ClosureFluentProvider>,
    );
    expect(container.querySelector('[data-validation-spatial-badge="override"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain('freeform_override');
  });

  it('promotes location & locate-in-atlas to SceneDetailPane summary top with storyTime and returnOrigin, while preserving reference tab & relations override', () => {
    setSpatialValidationEnabled(true);
    setSceneDetailPaneTab('summary');
    const saveSceneGraph = vi.fn().mockResolvedValue(true);
    useAppStore.setState({ saveSceneGraph } as any);

    const { container } = mount(<SceneDetailPane />);

    const locationBar = container.querySelector('[data-scene-location-bar="true"]');
    expect(locationBar).not.toBeNull();
    // Crucial lock: location bar must NOT carry data-section (sceneDetailPane.test.tsx exact list lock)
    expect(locationBar?.hasAttribute('data-section')).toBe(false);

    const locateBtn = container.querySelector(
      '[data-action="locate-scene-in-atlas"]',
    ) as HTMLButtonElement | null;
    expect(locateBtn).not.toBeNull();
    fireEvent.click(locateBtn!);

    const state = useAppStore.getState();
    expect(state.activePage).toBe('world_map');
    expect(state.worldMapFocusTarget).toMatchObject({
      projectPath: PROJECT.path,
      focus: { kind: 'scene', actualsceneId: 'scene-1' },
      asOfStoryTime: 10,
      returnOrigin: { page: 'structure' },
    });

    // Switch to relations tab and confirm spatial conflict cards + override trigger render
    useAppStore.setState({ activePage: 'structure' });
    fireEvent.click(screen.getByRole('tab', { name: /关系/ }));
    expect(container.querySelector('[data-issue-code="spatial-travel-conflict"]')).not.toBeNull();
    expect(container.querySelector('[data-action="spatial-override-trigger"]')).not.toBeNull();

    // Switch to reference tab and confirm legacy AtlasSceneEntry anchor remains intact
    const refTab = container.querySelector('[data-tab="reference"]') as HTMLButtonElement | null;
    expect(refTab).not.toBeNull();
    fireEvent.click(refTab!);
    expect(screen.getByRole('button', { name: '在地图中查看场景' })).toBeInTheDocument();
  });
});

describe('Wave 8B — Setting Page LocationAtlasMiniCard & SettingCardList pin', () => {
  it('renders mapped location 112x64 SVG mini-card with 1-hop neighbors, locate & landmark concept actions', () => {
    useAppStore.setState({ activePage: 'setting' });
    const { container } = mount(<CardForm card={LOCATION_CARD_CLOCK} onSave={vi.fn()} />);

    const cardEl = container.querySelector(
      '[data-atlas-mini-card="location"][data-atlas-mini-mapped="true"]',
    );
    expect(cardEl).not.toBeNull();

    const svg = container.querySelector('svg[data-atlas-mini-svg="mapped"]');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('width')).toBe('112');
    expect(svg?.getAttribute('height')).toBe('64');
    expect(svg?.querySelectorAll('.card-atlas-mini__svg-edge').length).toBe(2);
    expect(svg?.querySelectorAll('.card-atlas-mini__svg-neighbor').length).toBe(2);
    expect(cardEl?.textContent).toContain('霜城全图');
    expect(cardEl?.textContent).toContain('2 处邻接');

    fireEvent.click(screen.getByRole('button', { name: '在地图中查看' }));
    expect(useAppStore.getState().worldMapFocusTarget).toMatchObject({
      projectPath: PROJECT.path,
      focus: { kind: 'location-card', assetCardId: 'loc-clocktower', mapId: 'map-1' },
      returnOrigin: { page: 'setting' },
    });

    const generateArtBtn = container.querySelector(
      '[data-atlas-mini-generate-art="loc-clocktower"]',
    )!;
    // P2 #10b regression lock: Fluent icon already present, button text must not duplicate 🎨 emoji
    expect(generateArtBtn.textContent).toBe('生成地标概念图');
    expect(generateArtBtn.textContent).not.toContain('🎨');
    fireEvent.click(generateArtBtn);
    expect(useAppStore.getState().activePage).toBe('image_gen');
    expect(useAppStore.getState().atlasHostTarget?.target).toMatchObject({
      host: 'imageStudio',
      locationCardId: 'loc-clocktower',
      objectId: 'obj-clocktower',
      intent: 'generate-landmark',
    });
  });

  it('handles secret_author_only fog state and unmapped bootstrap action on location cards', async () => {
    const bootstrapFromProject = vi
      .fn()
      .mockResolvedValue({ ok: true, createdCount: 1, mapId: 'map-1' });
    const getSnapshot = vi.fn().mockResolvedValue(SNAPSHOT_FIXTURE);
    (window as unknown as Record<string, unknown>).closureDesktop = {
      atlas: {
        getSnapshot,
        bootstrapFromProject,
        computeContinuityIssues: vi.fn().mockResolvedValue([]),
        adoptAssetAsBaseImage: vi.fn(),
      },
    };

    const { rerender, container } = mount(<CardForm card={LOCATION_CARD_GATE} onSave={vi.fn()} />);
    expect(container.querySelector('[data-atlas-mini-state="fog"]')?.textContent).toContain(
      '秘密未揭晓',
    );

    rerender(
      <ClosureFluentProvider>
        <CardForm card={LOCATION_CARD_UNMAPPED} onSave={vi.fn()} />
      </ClosureFluentProvider>,
    );
    expect(container.querySelector('[data-atlas-mini-mapped="false"]')).not.toBeNull();
    const bootstrapBtn = container.querySelector(
      '[data-atlas-mini-bootstrap="loc-crypt"]',
    ) as HTMLButtonElement | null;
    expect(bootstrapBtn).not.toBeNull();
    expect(bootstrapBtn?.textContent).toBe('一键摆上地图');
    expect(bootstrapBtn?.textContent).not.toContain('✨');
    fireEvent.click(bootstrapBtn!);

    await waitFor(() => {
      expect(bootstrapFromProject).toHaveBeenCalledWith({
        projectPath: PROJECT.path,
        mode: 'topology',
        includeIds: ['loc-crypt'],
      });
    });
  });

  it('renders 1-line character residency trail strip & organization faction territory strip', () => {
    const { rerender, container } = mount(<CardForm card={CHARACTER_CARD_HERO} onSave={vi.fn()} />);
    const charStrip = container.querySelector('[data-atlas-mini-card="character"]');
    expect(charStrip).not.toBeNull();
    expect(charStrip?.textContent).toContain('钟楼');
    fireEvent.click(container.querySelector('[data-atlas-mini-character-trail="char-lin"]')!);
    expect(useAppStore.getState().worldMapFocusTarget?.focus).toEqual({
      kind: 'character-trail',
      assetCardId: 'char-lin',
    });

    rerender(
      <ClosureFluentProvider>
        <CardForm card={ORG_CARD_GUILD} onSave={vi.fn()} />
      </ClosureFluentProvider>,
    );
    const orgStrip = container.querySelector('[data-atlas-mini-card="organization"]');
    expect(orgStrip).not.toBeNull();
    expect(orgStrip?.textContent).toContain('2 处');
    fireEvent.click(container.querySelector('[data-atlas-mini-faction-territory="org-iron"]')!);
    expect(useAppStore.getState().worldMapFocusTarget?.focus).toEqual({
      kind: 'faction-territory',
      assetCardId: 'org-iron',
    });
  });

  it('shows faint 12px mapped pin in SettingCardList only for mapped location cards', () => {
    const rows = coerceAssetCards([
      LOCATION_CARD_CLOCK,
      LOCATION_CARD_UNMAPPED,
      CHARACTER_CARD_HERO,
    ]);
    const counts = countByGroupKey(rows);
    const groups = groupCards(rows, 'all', '');

    function ListHarness() {
      const { t } = useI18n('zh-CN');
      return (
        <SettingCardList
          rows={rows}
          filter="all"
          groups={groups}
          counts={counts}
          selectedId={null}
          search=""
          onSelect={vi.fn()}
          onFilter={vi.fn()}
          onClearFilters={vi.fn()}
          t={t}
        />
      );
    }

    const { container } = mount(<ListHarness />);
    const pins = container.querySelectorAll('[data-setting-card-atlas-mapped="true"]');
    expect(pins.length).toBe(1);
  });
});

describe('Wave 8B — WorldStatePanel, WorldSubjectView & Custom System Tables Atlas integration', () => {
  it('renders Locate on Atlas icon beside Open Setting Card in WorldStatePanel L3 bar and consumes reverse navigation', () => {
    const overview: WorldOverview = {
      subjects: [
        {
          id: 'subj-clocktower',
          type: 'location',
          displayName: '钟楼',
          sourceCardId: 'loc-clocktower',
          patchCount: 1,
          lastStoryTime: 10,
          axes: ['physical'],
        },
      ],
      anchors: [
        {
          t: 10,
          label: '钟楼之夜',
          subjectCount: 1,
          patchCount: 1,
          axisCounts: { physical: 1, cognitive: 0, emotional: 0, relational: 0, factional: 0 },
        },
      ],
      patchTotal: 1,
      latestT: 10,
    };
    const subjectDetail: WorldSubjectDetail = {
      patches: [
        {
          id: 'p-1',
          subjectId: 'subj-clocktower',
          axis: 'physical',
          path: '/status',
          op: 'replace',
          value: '损毁',
          storyTime: 10,
          summary: '塔顶损毁',
        },
      ],
    };

    useAppStore.setState({
      activePage: 'writing',
      worldActiveTab: 'state',
      worldOverview: overview,
      worldSubjectDetail: subjectDetail,
      worldSubjectDetailSubjectId: 'subj-clocktower',
      worldView: {
        view: 'subject',
        segment: 'subject',
        viewT: null,
        selectedSubjectId: 'subj-clocktower',
        asOfT: 10,
        pathFilter: null,
        axisOn: {
          physical: true,
          cognitive: true,
          emotional: true,
          relational: true,
          factional: true,
        },
        collapsedSubjectTypes: [],
      },
      loadWorldDataForView: vi.fn(),
      loadWorldSubjectDetail: vi.fn(),
    } as any);

    const { container } = mount(<WorldStatePanel />);

    const locateBtn = container.querySelector(
      '[data-world-locate-atlas="location-card"]',
    ) as HTMLButtonElement | null;
    const settingBtn = container.querySelector('[data-world-open-setting-card="loc-clocktower"]');
    expect(locateBtn).not.toBeNull();
    expect(settingBtn).not.toBeNull();

    fireEvent.click(locateBtn!);
    expect(useAppStore.getState().worldMapFocusTarget).toMatchObject({
      projectPath: PROJECT.path,
      focus: { kind: 'location-card', assetCardId: 'loc-clocktower', mapId: 'map-1' },
      asOfStoryTime: 10,
    });

    // Reverse navigation from Atlas -> WorldState system table
    act(() => {
      useAppStore.getState().navigateFromAtlas(PROJECT.path, {
        host: 'worldState',
        tableId: 'garrison_table',
      });
    });
    expect(useAppStore.getState().worldActiveTab).toBe('tables');
    expect(useAppStore.getState().selectedCustomTableId).toBe('garrison_table');
  });

  it('renders AtlasSpatialWorldIssue (spatial-sync) card in WorldSubjectView with one-click jump to Atlas', () => {
    const onOpenAtlasSync = vi.fn();
    function Harness() {
      const { t } = useI18n('zh-CN');
      return (
        <WorldSubjectView
          subjectId="subj-clocktower"
          detail={{ patches: [] }}
          ready={true}
          error={null}
          asOfT={null}
          pathFilter={null}
          axisOn={{
            physical: true,
            cognitive: true,
            emotional: true,
            relational: true,
            factional: true,
          }}
          anchors={[]}
          onToggleAxis={vi.fn()}
          settingCardLink={null}
          onResetFilters={vi.fn()}
          onEnterSlice={vi.fn()}
          onRetry={vi.fn()}
          onSetAsOf={vi.fn()}
          onSetPathFilter={vi.fn()}
          spatialSyncIssues={[SPATIAL_SYNC_ISSUE]}
          onOpenAtlasSync={onOpenAtlasSync}
          ctx={{
            t,
            layerLabel: (k) => k,
            resolveSubjectName: () => undefined,
            onSubjectClick: vi.fn(),
            resolveSceneChapter: () => null,
            onJumpScene: vi.fn(),
          }}
        />
      );
    }

    const { container } = mount(<Harness />);
    const syncCard = container.querySelector('[data-world-spatial-sync-card="true"]');
    expect(syncCard).not.toBeNull();
    expect(syncCard?.textContent).toContain('地图空间同步提醒');
    expect(syncCard?.textContent).toContain('待核对变更');
    expect(syncCard?.textContent).toContain('钟楼塔顶损毁');

    const syncBtn = container.querySelector(
      `[data-world-spatial-sync-jump="${SPATIAL_SYNC_ISSUE.spatial.commandSha256}"]`,
    ) as HTMLButtonElement | null;
    expect(syncBtn).not.toBeNull();
    fireEvent.click(syncBtn!);
    expect(onOpenAtlasSync).toHaveBeenCalledWith(SPATIAL_SYNC_ISSUE);
  });

  it('configures optional spatialBinding in WorldTableDesignerDialog and saves validated schema', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    const existingDef: CustomWorldTableDef = {
      tableId: 'garrison_table',
      schemaVersion: 1,
      name: '北境城防驻军表',
      category: 'faction_economy',
      mode: 'multi_row',
      primaryKeyColumn: 'id',
      promptTier: 'scene_brief',
      columns: [
        { key: 'loc_ref', label: '所属地点', type: 'text', overflowCarry: true },
        { key: 'garrison', label: '驻军', type: 'number', min: 0, unit: '人', overflowCarry: true },
        { key: 'tax_rate', label: '税率', type: 'number', min: 0, unit: '%', overflowCarry: true },
      ],
      invariants: [],
    };

    function DesignerHarness() {
      const { t } = useI18n('zh-CN');
      return (
        <WorldTableDesignerDialog
          open={true}
          initialDef={existingDef}
          onClose={onClose}
          onSave={onSave}
          t={t}
        />
      );
    }

    mount(<DesignerHarness />);
    const spatialSection = screen.getByTestId('designer-spatial-binding-section');
    const enableCheckbox = within(spatialSection).getByRole('checkbox');
    fireEvent.click(enableCheckbox);

    const locSelect =
      within(spatialSection).getByTestId('designer-spatial-location-col').querySelector('select') ??
      screen.getByLabelText('关联地点列');
    fireEvent.change(locSelect, { target: { value: 'loc_ref' } });

    const metricSelect =
      within(spatialSection)
        .getByTestId('designer-spatial-primary-metric')
        .querySelector('select') ?? screen.getByLabelText('地图角标主指标列');
    fireEvent.change(metricSelect, { target: { value: 'garrison' } });

    fireEvent.click(screen.getByTestId('designer-save-btn'));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    const savedDef = onSave.mock.calls[0]![0] as CustomWorldTableDef;
    expect(savedDef.spatialBinding).toEqual({
      enabled: true,
      locationColumnKey: 'loc_ref',
      primaryMetricKey: 'garrison',
    });
  });

  it('switches WorldSystemTablesView between Table and By-Location views and enforces single primary metric projection budget', () => {
    const def: CustomWorldTableDef = {
      tableId: 'garrison_table',
      schemaVersion: 1,
      name: '北境城防驻军表',
      category: 'faction_economy',
      mode: 'multi_row',
      primaryKeyColumn: 'id',
      promptTier: 'scene_brief',
      columns: [
        { key: 'loc_ref', label: '所属地点', type: 'text', overflowCarry: true },
        { key: 'garrison', label: '驻军', type: 'number', min: 0, unit: '人', overflowCarry: true },
      ],
      invariants: [],
      spatialBinding: {
        enabled: true,
        locationColumnKey: 'loc_ref',
        primaryMetricKey: 'garrison',
      },
    };
    const summary: CustomWorldTableSummary = {
      tableId: def.tableId,
      def,
      rowCount: 2,
      updatedAt: '2026-11-20T00:00:00Z',
    };
    const detail: CustomWorldTableDetail = {
      projectId: PROJECT.projectId,
      tableId: def.tableId,
      updatedAt: '2026-11-20T00:00:00Z',
      def,
      rows: [
        { rowKey: 'r1', values: { loc_ref: 'loc-clocktower', garrison: 350 } },
        { rowKey: 'r2', values: { loc_ref: 'loc-northgate', garrison: 1200 } },
      ],
      recentDeltas: [],
    };

    useAppStore.setState({
      activePage: 'writing',
      worldActiveTab: 'tables',
      worldCustomTables: [summary],
      selectedCustomTableId: def.tableId,
      worldCustomTableDetail: detail,
      worldCustomTableDetailTableId: def.tableId,
      worldCustomTableAsOfT: null,
      worldCustomTableDetailAsOfT: null,
      loadWorldDataForView: vi.fn(),
      loadWorldCustomTables: vi.fn(),
      loadWorldCustomTableDetail: vi.fn(),
    } as any);

    const { container } = mount(<WorldStatePanel />);
    expect(screen.getByTestId('world-sys-data-editor')).toBeInTheDocument();

    // Switch to By-Location view
    fireEvent.click(screen.getByTestId('world-sys-view-by-location'));
    expect(screen.getByTestId('world-sys-location-view')).toBeInTheDocument();

    const clockGroup = container.querySelector('[data-world-sys-location-group="loc-clocktower"]');
    const gateGroup = container.querySelector('[data-world-sys-location-group="loc-northgate"]');
    expect(clockGroup?.textContent).toContain('钟楼');
    expect(clockGroup?.textContent).toContain('350');
    expect(gateGroup?.textContent).toContain('北境关口');
    expect(gateGroup?.textContent).toContain('1200');

    // Toggle project to map on Group 1 -> focuses system-table-metric
    const projBtn1 = container.querySelector(
      '[data-world-sys-project-map="loc-clocktower"]',
    ) as HTMLButtonElement;
    const projBtn2 = container.querySelector(
      '[data-world-sys-project-map="loc-northgate"]',
    ) as HTMLButtonElement;
    fireEvent.click(projBtn1);

    expect(projBtn1.getAttribute('aria-pressed')).toBe('true');
    expect(projBtn2.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('world-sys-single-metric-banner')).toHaveTextContent('驻军');
    expect(useAppStore.getState().worldMapFocusTarget?.focus).toEqual({
      kind: 'system-table-metric',
      tableId: 'garrison_table',
      metricColumn: 'garrison',
      label: '驻军',
    });

    // Toggle project to map on Group 2 -> enforces single metric budget (replaces Group 1)
    fireEvent.click(projBtn2);
    expect(projBtn1.getAttribute('aria-pressed')).toBe('false');
    expect(projBtn2.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('Wave 8B — i18n zh-CN / en-US 1:1 key symmetry for touched YAML namespaces', () => {
  it.each([
    ['structure', zhStructureRaw, enStructureRaw],
    ['sceneDetail', zhSceneDetailRaw, enSceneDetailRaw],
    ['settingPage', zhSettingRaw, enSettingRaw],
    ['worldState', zhWorldRaw, enWorldRaw],
  ])('%s YAML has exact 1:1 leaf keys between zh-CN and en-US', (_name, zhRaw, enRaw) => {
    const zh = loadYaml(zhRaw);
    const en = loadYaml(enRaw);
    expect(collectLeafKeys(zh)).toEqual(collectLeafKeys(en));
  });
});
