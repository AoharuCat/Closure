import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { MapRegular } from '@fluentui/react-icons';
import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  isAssetCardLocked,
  type AtlasSpatialWorldIssue,
  type WorldSubjectRow,
} from '@closure/shared-contracts';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { useSourceUpdatesStore } from '../../shared/store/sourceUpdatesStore';
import { useSettingStore } from '../../shared/store/settingStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import type { WorldMapFocusTarget } from '../../shared/store/panelsSlice';
import { Button, FluentIcon, Input, Tab, TabList, Tooltip } from '../../shared/components/fluent';
import { StatusIndicator, AlertBanner, InlineNotice } from '../../shared/components/feedback';
import {
  PanelEmpty,
  PanelHeader,
  PanelHeaderAction,
  PanelShell,
  PanelToolbar,
} from '../../shared/components/panel';
import { ContentTransition } from '../../shared/components/motion';
import { hasWorldSimV2Bridge } from '../../shared/api/worldSim';
import { openWriting } from '../editor/openWriting';
import { dispatchDeepCreativeHandoff } from '../../shared/utils/deepCreativeEntryBridge';
import { coerceAssetCards } from '../setting/cardList';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import {
  WORLD_AXES,
  type WorldPanelTab,
  type WorldSegment,
  useWorldStateStore,
} from '../../shared/store/worldStateStore';
import { makeSceneJumpResolver } from './worldSceneJump';
import {
  filterAnchors,
  groupSubjects,
  pickActiveSubjects,
  subjectDisplayName,
  timePointNamed,
} from './worldLabels';
import type { SceneJumpTarget, WorldValueContext } from './worldParts';
import { WorldTimeList, WorldSubjectList } from './WorldOverviewViews';
import { WorldSliceView } from './WorldSliceView';
import { WorldSubjectView, type SettingCardLink } from './WorldSubjectView';
import { WorldSystemTablesView } from './WorldSystemTablesView';
import { WorldUndercurrentView } from './WorldUndercurrentView';
import { ContentRatingBadge, EnhancedGoalStatusStrip } from '../../shared/components/enhanced';
import { useEnhancedGenerationRuntime } from '../../shared/hooks/useEnhancedGenerationRuntime';
import { getDesktopNamespace } from '../../shared/api/callDesktop';

/** 世界状态面板：演进轨迹（时点/主体）、自定义系统表与暗流时钟三视图。 */

// 模块级空数组：overview 未装时的稳定引用（useMemo dep 不逐渲染翻新）。
const EMPTY_SUBJECTS: WorldSubjectRow[] = [];
const EMPTY_TYPES: string[] = [];

const SEGMENTS: readonly WorldSegment[] = ['time', 'subject'];

export function WorldStatePanel({ docked = true }: { docked?: boolean } = {}) {
  const { selectSettingCard, setSettingTab, requestSettingDetailOpen } = useSettingStore(
    useShallow((s) => ({
      selectSettingCard: s.selectSettingCard,
      setSettingTab: s.setSettingTab,
      requestSettingDetailOpen: s.requestSettingDetailOpen,
    })),
  );
  const {
    currentProject,
    resolvedLocale,
    sceneGraph,
    episodeOutlines,
    novelChapters,
    assetCards,
    setActivePage,
    openCharacterGraph,
    activePage,
    focusWorldMap,
    atlasHostTarget,
    clearAtlasHostTarget,
  } = useAppStore(
    useShallow((s) => ({
      currentProject: s.currentProject,
      resolvedLocale: s.resolvedLocale,
      sceneGraph: s.creativeFields.scene_graph,
      episodeOutlines: s.creativeFields.episode_outlines,
      novelChapters: s.novelChapters,
      assetCards: s.creativeFields.asset_cards,
      setActivePage: s.setActivePage,
      openCharacterGraph: s.openCharacterGraph,
      activePage: s.activePage,
      focusWorldMap: s.focusWorldMap,
      atlasHostTarget: s.atlasHostTarget,
      clearAtlasHostTarget: s.clearAtlasHostTarget,
    })),
  );
  const {
    worldView,
    worldOverview,
    worldOverviewLoading,
    worldOverviewError,
    worldSliceDetail,
    worldSliceDetailT,
    worldSliceDetailError,
    worldSubjectDetail,
    worldSubjectDetailSubjectId,
    worldSubjectDetailError,
    goWorldOverview,
    goWorldSlice,
    goWorldSubject,
    setWorldAsOf,
    setWorldPathFilter,
    toggleWorldAxis,
    setWorldSegment,
    toggleWorldSubjectGroup,
    loadWorldDataForView,
    loadWorldOverview,
    loadWorldSliceDetail,
    loadWorldSubjectDetail,
    worldActiveTab,
    setWorldActiveTab,
    worldCustomTables,
    worldCustomTablesRadar,
    worldCustomTablesLoading,
    selectedCustomTableId,
    worldCustomTableAsOfT,
    loadWorldCustomTables,
    loadWorldCustomTableDetail,
    selectCustomWorldTable,
    worldSimDashboard,
    worldSimDashboardLoading,
    worldSimDashboardError,
    worldSimTickRunning,
    worldSimMutating,
    worldSimLastBlockedLogs,
    worldSimHasUnreadUpdates,
    loadWorldSimDashboard,
    setAutonomyMode,
    applyStarterPack,
    runManualTick,
    rollbackLastTick,
    overrideUndercurrentItem,
  } = useWorldStateStore(
    useShallow((s) => ({
      worldView: s.worldView,
      worldOverview: s.worldOverview,
      worldOverviewLoading: s.worldOverviewLoading,
      worldOverviewError: s.worldOverviewError,
      worldSliceDetail: s.worldSliceDetail,
      worldSliceDetailT: s.worldSliceDetailT,
      worldSliceDetailError: s.worldSliceDetailError,
      worldSubjectDetail: s.worldSubjectDetail,
      worldSubjectDetailSubjectId: s.worldSubjectDetailSubjectId,
      worldSubjectDetailError: s.worldSubjectDetailError,
      goWorldOverview: s.goWorldOverview,
      goWorldSlice: s.goWorldSlice,
      goWorldSubject: s.goWorldSubject,
      setWorldAsOf: s.setWorldAsOf,
      setWorldPathFilter: s.setWorldPathFilter,
      toggleWorldAxis: s.toggleWorldAxis,
      setWorldSegment: s.setWorldSegment,
      toggleWorldSubjectGroup: s.toggleWorldSubjectGroup,
      loadWorldDataForView: s.loadWorldDataForView,
      loadWorldOverview: s.loadWorldOverview,
      loadWorldSliceDetail: s.loadWorldSliceDetail,
      loadWorldSubjectDetail: s.loadWorldSubjectDetail,
      worldActiveTab: s.worldActiveTab,
      setWorldActiveTab: s.setWorldActiveTab,
      worldCustomTables: s.worldCustomTables,
      worldCustomTablesRadar: s.worldCustomTablesRadar,
      worldCustomTablesLoading: s.worldCustomTablesLoading,
      selectedCustomTableId: s.selectedCustomTableId,
      worldCustomTableAsOfT: s.worldCustomTableAsOfT,
      loadWorldCustomTables: s.loadWorldCustomTables,
      loadWorldCustomTableDetail: s.loadWorldCustomTableDetail,
      selectCustomWorldTable: s.selectCustomWorldTable,
      worldSimDashboard: s.worldSimDashboard,
      worldSimDashboardLoading: s.worldSimDashboardLoading,
      worldSimDashboardError: s.worldSimDashboardError,
      worldSimTickRunning: s.worldSimTickRunning,
      worldSimMutating: s.worldSimMutating,
      worldSimLastBlockedLogs: s.worldSimLastBlockedLogs,
      worldSimHasUnreadUpdates: s.worldSimHasUnreadUpdates,
      loadWorldSimDashboard: s.loadWorldSimDashboard,
      setAutonomyMode: s.setAutonomyMode,
      applyStarterPack: s.applyStarterPack,
      runManualTick: s.runManualTick,
      rollbackLastTick: s.rollbackLastTick,
      overrideUndercurrentItem: s.overrideUndercurrentItem,
    })),
  );
  const { sourceUpdatesOperation, showSourceUpdates } = useSourceUpdatesStore(
    useShallow((s) => ({
      sourceUpdatesOperation: s.sourceUpdatesView?.operation,
      showSourceUpdates: s.showSourceUpdates,
    })),
  );
  const { atlasSnapshot, atlasSnapshotProjectPath, atlasSnapshotLoading, refreshAtlasSnapshot } =
    useAtlasEcosystemStore(
      useShallow((s) => ({
        atlasSnapshot: s.atlasSnapshot,
        atlasSnapshotProjectPath: s.atlasSnapshotProjectPath,
        atlasSnapshotLoading: s.atlasSnapshotLoading,
        refreshAtlasSnapshot: s.refreshAtlasSnapshot,
      })),
    );

  const creativeBriefRaw = useAppStore((s) => s.creativeFields.creative_brief) as
    | { genre_tags?: unknown }
    | undefined;
  const projectGenreTags = useMemo(
    () =>
      Array.isArray(creativeBriefRaw?.genre_tags)
        ? creativeBriefRaw.genre_tags.filter(
            (tag): tag is string => typeof tag === 'string' && tag.trim().length > 0,
          )
        : [],
    [creativeBriefRaw?.genre_tags],
  );

  const enhancedWorldScope =
    currentProject?.path &&
    sourceUpdatesOperation &&
    sameProjectPath(sourceUpdatesOperation.projectPath, currentProject.path)
      ? { kind: 'operation' as const, operation: sourceUpdatesOperation }
      : null;
  const enhancedWorldRuntime = useEnhancedGenerationRuntime(enhancedWorldScope);
  const worldExtractionGoals = useMemo(
    () => enhancedWorldRuntime.goals.filter((item) => item.goal.family === 'world-extraction'),
    [enhancedWorldRuntime.goals],
  );

  const { t } = useI18n(resolvedLocale);
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const idBase = useId();
  const tabId = (segment: WorldSegment) => `${idBase}-tab-${segment}`;
  const modeTabId = (mode: WorldPanelTab) => `${idBase}-mode-${mode}`;
  const panelId = `${idBase}-panel`;
  const tablesPanelId = `${idBase}-tables-panel`;
  const undercurrentPanelId = `${idBase}-undercurrent-panel`;
  const activeMode: WorldPanelTab = worldActiveTab ?? 'state';
  const customTablesList = worldCustomTables ?? [];
  const [createTableTrigger, setCreateTableTrigger] = useState(0);

  // Wave 12 P2-2：点击世界提取紧凑态增强条的详情/预算入口，直达对应源更新操作的任务明细面。
  const handleOpenWorldExtractionDetails = useCallback(
    (entry: {
      goal: {
        ref: {
          operation: { projectPath: string; sessionId: string; originalRequestId: string };
        };
      };
    }) => {
      const targetOp = entry.goal.ref.operation;
      const store = useAppStore.getState();
      if (store.activePage !== 'writing') {
        setActivePage('writing');
      }
      showSourceUpdates('batch');
      useSourceUpdatesStore.setState({
        sourceUpdatesDetailOpen: true,
        sourceUpdatesChapterId: null,
      });
      const sameOp = (
        op?: { projectPath: string; sessionId: string; originalRequestId: string } | null,
      ) =>
        Boolean(
          op &&
            op.originalRequestId === targetOp.originalRequestId &&
            op.sessionId === targetOp.sessionId &&
            sameProjectPath(op.projectPath, targetOp.projectPath),
        );
      if (sameOp(useSourceUpdatesStore.getState().sourceUpdatesView?.operation)) {
        void useSourceUpdatesStore.getState().refreshSourceUpdate?.();
      } else {
        const matchedTask = (useSourceUpdatesStore.getState().sourceUpdatesTasks ?? []).find(
          (item) => sameOp(item.operation),
        );
        if (matchedTask) {
          void useSourceUpdatesStore.getState().viewSourceUpdate?.(matchedTask);
        } else {
          void useSourceUpdatesStore.getState().loadSourceUpdatesTasks?.();
        }
      }
    },
    [setActivePage, showSourceUpdates],
  );

  // 纯渲染 affordance（刷新不保）：两个分段各自的搜索词（切分段不互相污染）。
  const [searchBySegment, setSearchBySegment] = useState<Record<WorldSegment, string>>({
    time: '',
    subject: '',
  });

  const projectPath = currentProject?.path ?? null;

  // 打开即拉 + 项目切换换向（reset 清缓存后此处重进水合/重拉）。loadWorldDataForView
  // 幂等（加载中/已装跳过），StrictMode 双调无副作用。
  useEffect(() => {
    const world = useWorldStateStore.getState();
    world.subscribeWorldEvents();
    world.onWorldPanelVisibility(true);
    return () => {
      useWorldStateStore.getState().onWorldPanelVisibility(false);
    };
  }, []);

  useEffect(() => {
    loadWorldDataForView();
  }, [projectPath, loadWorldDataForView]);

  // 世界状态信息密度高于普通文件树：首次以停靠态呈现且窄于 320px 时单次放宽至 340px，避免浮层往返覆盖用户手动调宽。
  const dockedAutoWidenedRef = useRef(false);
  useEffect(() => {
    if (!docked || dockedAutoWidenedRef.current) return;
    dockedAutoWidenedRef.current = true;
    const store = useAppStore.getState();
    if (store.activeSidebarPanel === 'world' && store.projectTreeWidth < 320) {
      store.setProjectTreeWidth?.(340);
    }
  }, [docked]);

  // Wave 9A：切入「暗流时钟」标签时按需加载仪表盘（桥未就绪时零多余 IPC）。
  useEffect(() => {
    if (activeMode !== 'undercurrent' || !projectPath) return;
    if (!hasWorldSimV2Bridge()) return;
    void loadWorldSimDashboard();
  }, [activeMode, projectPath, loadWorldSimDashboard]);

  // Wave 8B: 按需惰性拉取 Atlas 空间快照（仅桥接就绪且当前项目未加载时触发，不增加世界状态主 IPC）。
  useEffect(() => {
    if (!projectPath) return;
    if (typeof window === 'undefined' || !getDesktopNamespace('atlas')) return;
    if (atlasSnapshotLoading || atlasSnapshotProjectPath === projectPath) return;
    void refreshAtlasSnapshot(projectPath);
  }, [projectPath, atlasSnapshotLoading, atlasSnapshotProjectPath, refreshAtlasSnapshot]);

  // 导航驱动的按视图拉数（「进视图」是三种 IPC 时机之一：导航 action 本身零 IPC，数据缺口
  // 由此处补拉；slice 内部幂等守卫防重复/防 StrictMode 双拉）。
  const view = worldView.view;
  const viewT = worldView.viewT;
  const selectedSubjectId = worldView.selectedSubjectId;
  const asOfT = worldView.asOfT;
  // 直种态（测试 seed / 旧内存态）可能缺 W11d 新字段——按 slice 读回同口径回落。
  const segment: WorldSegment = worldView.segment ?? (view === 'subject' ? 'subject' : 'time');
  const collapsedTypes = worldView.collapsedSubjectTypes ?? EMPTY_TYPES;
  useEffect(() => {
    if (view !== 'slice' || viewT === null) return;
    void loadWorldSliceDetail(viewT);
  }, [view, viewT, loadWorldSliceDetail]);
  useEffect(() => {
    if (view !== 'subject' || selectedSubjectId === null) return;
    void loadWorldSubjectDetail(selectedSubjectId);
    // asOfT 特意不进 deps：切线 = 本地 reduceSubject 重折叠，不因切线重拉（CR #4）。
  }, [view, selectedSubjectId, loadWorldSubjectDetail]);

  const subjects = useMemo(
    () => worldOverview?.subjects ?? EMPTY_SUBJECTS,
    [worldOverview?.subjects],
  );
  const subjectSearch = searchBySegment.subject;
  const timeSearch = searchBySegment.time;
  const groups = useMemo(
    () => groupSubjects(subjects, subjectSearch, t),
    [subjects, subjectSearch, t],
  );
  const activeChips = useMemo(
    () => pickActiveSubjects(subjects, worldOverview?.latestT ?? null),
    [subjects, worldOverview?.latestT],
  );
  // 契约：anchors 数据层升序；脊柱降序渲染（现在在上）。拷贝后排序，不动 store 引用。
  const anchorsDesc = useMemo(
    () => [...(worldOverview?.anchors ?? [])].sort((a, b) => b.t - a.t),
    [worldOverview?.anchors],
  );
  const anchorsShown = useMemo(
    () => filterAnchors(anchorsDesc, timeSearch),
    [anchorsDesc, timeSearch],
  );

  const subjectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of subjects) map.set(s.id, subjectDisplayName(s));
    return map;
  }, [subjects]);
  const resolveSubjectName = useCallback(
    (subjectId: string) => subjectNameById.get(subjectId),
    [subjectNameById],
  );
  // 已知分层键（objective/reader_perceived/vad）走 i18n；开放字典未知键回落原键（认知
  // topic 是中文自由短语——数据非文案；t 缺键回落裸键名的特性当探针）。
  const layerLabel = useCallback(
    (key: string) => {
      const i18nKey = `worldState.valueLayers.${key}`;
      const label = t(i18nKey);
      return label === i18nKey ? key : label;
    },
    [t],
  );

  // 跳场景映射（现成数据源三段链：scene_graph → episode_outlines → novelChapters，
  // 见 worldSceneJump.ts 头注）；解析器按 sceneId 记忆化。
  const sceneJump = useMemo(
    () => makeSceneJumpResolver({ sceneGraph, episodeOutlines, chapters: novelChapters }),
    [sceneGraph, episodeOutlines, novelChapters],
  );
  // #203 跳转出口 = openWriting（章未写正文的目标已在解析器前置置灰，不落大纲页 fallback）。
  const handleJumpScene = useCallback((target: SceneJumpTarget) => {
    void openWriting(target.chapter);
  }, []);

  const valueCtx = useMemo<WorldValueContext>(
    () => ({
      t,
      layerLabel,
      resolveSubjectName,
      onSubjectClick: goWorldSubject,
      resolveSceneChapter: sceneJump,
      onJumpScene: handleJumpScene,
    }),
    [t, layerLabel, resolveSubjectName, goWorldSubject, sceneJump, handleJumpScene],
  );

  // F7 设定卡链接（[D-15]）：L3 选中主体的 sourceCardId → 当前项目 asset_cards 精确解析
  // （coerceAssetCards 元素级守卫 + id 等值）。无 sourceCardId / 主体不在 overview → null
  // （不渲染入口）；卡已删 → exists=false（置灰 + 可见原因）。
  const settingCardLink = useMemo<SettingCardLink | null>(() => {
    if (view !== 'subject' || selectedSubjectId === null) return null;
    const cardId = subjects.find((s) => s.id === selectedSubjectId)?.sourceCardId;
    if (typeof cardId !== 'string' || cardId.length === 0) return null;
    const exists = coerceAssetCards(assetCards).some((c) => c.id === cardId);
    return { cardId, exists };
  }, [view, selectedSubjectId, subjects, assetCards]);

  // F7 设定卡链接（[D-15] + CR-1）：选中 + 切页之外请求设定页呈现详情面（窄窗单面模式下
  // detailOpenNarrow 是设定页局部态）；宽窗双面板恒显，请求无害。
  const handleOpenSettingCard = useCallback(
    (cardId: string) => {
      selectSettingCard(cardId);
      requestSettingDetailOpen();
      setActivePage('setting');
    },
    [selectSettingCard, requestSettingDetailOpen, setActivePage],
  );

  const handleOpenTablesWide = useCallback(() => {
    setSettingTab('tables');
    setActivePage('setting');
  }, [setSettingTab, setActivePage]);

  // Wave 9A：从当前资产卡集提取已加锁 / 已废弃角色 ID，用于活棋手区防改锁盾牌与过滤。
  const { lockedActorIds, deprecatedActorIds } = useMemo(() => {
    const locked = new Set<string>();
    const deprecated = new Set<string>();
    for (const row of coerceAssetCards(assetCards)) {
      if (row.type !== 'character') continue;
      const rawCard = row.raw;
      const cardLocked = isAssetCardLocked({
        locked: rawCard.locked === true,
        lockScope:
          rawCard.lockScope === 'full_card' || rawCard.lockScope === 'core_identity'
            ? rawCard.lockScope
            : undefined,
        status: typeof rawCard.status === 'string' ? rawCard.status : 'draft',
      } as Parameters<typeof isAssetCardLocked>[0]);
      if (cardLocked) locked.add(row.id);
      if (rawCard.status === 'deprecated') deprecated.add(row.id);
    }
    return { lockedActorIds: locked, deprecatedActorIds: deprecated };
  }, [assetCards]);

  // Wave 9A：章节 ID → 创作者母语展示名映射（绝不把原始 episodeId 裸露给界面；episode_outlines[].index 为 0-based）。
  const episodeLabelById = useMemo(() => {
    const map = new Map<string, string>();
    if (Array.isArray(episodeOutlines)) {
      episodeOutlines.forEach((ep, arrayIdx) => {
        if (!ep || typeof ep !== 'object') return;
        const rec = ep as Record<string, unknown>;
        const id =
          typeof rec.id === 'string'
            ? rec.id
            : typeof rec.episodeId === 'string'
              ? rec.episodeId
              : '';
        if (!id) return;
        const rawIdx =
          typeof rec.index === 'number' && Number.isFinite(rec.index)
            ? rec.index
            : typeof rec.sort_order === 'number' && Number.isFinite(rec.sort_order)
              ? rec.sort_order
              : arrayIdx;
        const chapterNo = rawIdx + 1;
        const title = typeof rec.title === 'string' ? rec.title.trim() : '';
        if (title) map.set(id, `第 ${chapterNo} 章 · ${title}`);
        else map.set(id, `第 ${chapterNo} 章`);
      });
    }
    for (const ch of novelChapters) {
      if (!ch?.id) continue;
      if (!map.has(ch.id)) {
        const ord =
          (ch.displayNumber != null ? String(ch.displayNumber).trim() : '') ||
          String(ch.sortOrder + 1);
        map.set(ch.id, ch.title?.trim() || `第 ${ord} 章`);
      }
    }
    return map;
  }, [episodeOutlines, novelChapters]);

  const resolveEpisodeLabel = useCallback(
    (episodeId?: string): string | null => {
      if (!episodeId) return null;
      return episodeLabelById.get(episodeId) ?? null;
    },
    [episodeLabelById],
  );

  const handleFocusActorOnGraph = useCallback(
    (actorId: string) => {
      if (projectPath) {
        openCharacterGraph(projectPath, actorId);
      } else {
        setActivePage('character_graph');
      }
    },
    [projectPath, openCharacterGraph, setActivePage],
  );

  const handleJumpToOutline = useCallback(
    (_episodeId?: string) => {
      setActivePage('outline');
    },
    [setActivePage],
  );

  const handleOpenSystemTableFromUndercurrent = useCallback(
    (tableId: string) => {
      selectCustomWorldTable(tableId);
      setWorldActiveTab('tables');
    },
    [selectCustomWorldTable, setWorldActiveTab],
  );

  const handleOpenAtlasNodeFromUndercurrent = useCallback(
    (atlasNodeId?: string) => {
      if (!projectPath) {
        setActivePage('world_map');
        return;
      }
      focusWorldMap(
        projectPath,
        atlasNodeId ? { kind: 'object', objectId: atlasNodeId } : { kind: 'time-slice' },
        {
          returnOrigin: {
            page: activePage,
            label: t('worldState.title'),
          },
        },
      );
    },
    [projectPath, focusWorldMap, activePage, setActivePage, t],
  );

  const sliceUndercurrentPatches = useMemo(() => {
    if (viewT === null || !worldSimDashboard?.recentPatches?.length) return undefined;
    const matched = worldSimDashboard.recentPatches.filter(
      (p) => p.status === 'active' && p.storyTime === viewT,
    );
    return matched.length > 0 ? matched : undefined;
  }, [viewT, worldSimDashboard?.recentPatches]);

  const subjectUndercurrentPatches = useMemo(() => {
    if (!selectedSubjectId || !worldSimDashboard?.recentPatches?.length) return undefined;
    const matched = worldSimDashboard.recentPatches.filter(
      (p) => p.status === 'active' && p.subjectId === selectedSubjectId,
    );
    return matched.length > 0 ? matched : undefined;
  }, [selectedSubjectId, worldSimDashboard?.recentPatches]);

  // Wave 8B：消费来自世界图册的反向跳转（切到对应系统表、主体或地点，并同步回放时点）。
  useEffect(() => {
    if (!atlasHostTarget || atlasHostTarget.target.host !== 'worldState') return;
    if (projectPath && atlasHostTarget.projectPath !== projectPath) return;
    const nav = atlasHostTarget.target;
    if (nav.tableId) {
      setWorldActiveTab('tables');
      selectCustomWorldTable(nav.tableId);
    } else {
      setWorldActiveTab('state');
      if (nav.subjectId) {
        goWorldSubject(nav.subjectId);
      } else if (nav.locationCardId) {
        const matched = subjects.find(
          (s) => s.sourceCardId === nav.locationCardId || s.id === nav.locationCardId,
        );
        if (matched) goWorldSubject(matched.id);
      }
      if (typeof nav.asOfStoryTime === 'number' && Number.isFinite(nav.asOfStoryTime)) {
        setWorldAsOf(nav.asOfStoryTime);
      }
    }
    clearAtlasHostTarget(atlasHostTarget.requestId);
  }, [
    atlasHostTarget,
    projectPath,
    subjects,
    setWorldActiveTab,
    selectCustomWorldTable,
    goWorldSubject,
    setWorldAsOf,
    clearAtlasHostTarget,
  ]);

  // Wave 8B：解析当前 L3 主体在世界图册上的定位目标（地点/角色行踪/势力版图）。
  const atlasLocateTarget = useMemo<WorldMapFocusTarget | null>(() => {
    if (view !== 'subject' || selectedSubjectId === null) return null;
    const subject = subjects.find((s) => s.id === selectedSubjectId);
    if (!subject) return null;
    const cardId =
      typeof subject.sourceCardId === 'string' && subject.sourceCardId.length > 0
        ? subject.sourceCardId
        : undefined;
    const displayName = subjectDisplayName(subject).trim().toLowerCase();

    if (subject.type === 'location') {
      const binding = atlasSnapshot?.locationBindings.find(
        (b) =>
          (cardId && b.locationId === cardId) ||
          b.locationId === subject.id ||
          b.objectId === subject.id ||
          b.title.trim().toLowerCase() === displayName,
      );
      if (binding) {
        if (binding.locationId) {
          return {
            kind: 'location-card',
            assetCardId: binding.locationId,
            ...(binding.mapId ? { mapId: binding.mapId } : {}),
          };
        }
        return {
          kind: 'object',
          objectId: binding.objectId,
          ...(binding.mapId ? { mapId: binding.mapId } : {}),
        };
      }
      if (cardId) {
        return { kind: 'location-card', assetCardId: cardId };
      }
      return null;
    }

    if (subject.type === 'character') {
      const placement = atlasSnapshot?.characterPlacements.find(
        (p) =>
          (cardId && p.sourceCardId === cardId) ||
          p.characterId === subject.id ||
          p.name.trim().toLowerCase() === displayName,
      );
      if (placement) {
        const refId = placement.sourceCardId ?? cardId ?? placement.characterId;
        if (refId) {
          return { kind: 'character-trail', assetCardId: refId };
        }
        return {
          kind: 'object',
          objectId: placement.objectId,
          ...(placement.mapId ? { mapId: placement.mapId } : {}),
        };
      }
      return null;
    }

    if (subject.type === 'organization' || subject.type === 'faction') {
      const territory = atlasSnapshot?.territoryOverlays.find(
        (ov) =>
          (cardId && ov.controllingFactionId === cardId) ||
          ov.controllingFactionId === subject.id ||
          (ov.factionName && ov.factionName.trim().toLowerCase() === displayName),
      );
      if (territory) {
        const refId = cardId ?? territory.controllingFactionId ?? subject.id;
        return { kind: 'faction-territory', assetCardId: refId };
      }
      return null;
    }

    const fallbackBinding = atlasSnapshot?.locationBindings.find(
      (b) => (cardId && b.locationId === cardId) || b.objectId === subject.id,
    );
    if (fallbackBinding) {
      return {
        kind: 'object',
        objectId: fallbackBinding.objectId,
        ...(fallbackBinding.mapId ? { mapId: fallbackBinding.mapId } : {}),
      };
    }
    return null;
  }, [view, selectedSubjectId, subjects, atlasSnapshot]);

  const handleLocateSubjectOnAtlas = useCallback(() => {
    if (!projectPath || !atlasLocateTarget) return;
    focusWorldMap(projectPath, atlasLocateTarget, {
      ...(asOfT !== null ? { asOfStoryTime: asOfT } : {}),
      returnOrigin: {
        page: activePage,
        label: t('worldState.title'),
        ...(selectedSubjectId ? { contextId: selectedSubjectId } : {}),
      },
    });
  }, [projectPath, atlasLocateTarget, focusWorldMap, asOfT, activePage, t, selectedSubjectId]);

  const handleOpenAtlasSync = useCallback(
    (issue: AtlasSpatialWorldIssue) => {
      if (!projectPath) return;
      const primaryTarget = issue.spatial.targets[0];
      let focus: WorldMapFocusTarget;
      if (primaryTarget?.collection === 'objects') {
        focus = { kind: 'object', objectId: primaryTarget.id };
      } else if (primaryTarget?.collection === 'connections') {
        focus = { kind: 'connection', connectionId: primaryTarget.id };
      } else if (atlasLocateTarget) {
        focus = atlasLocateTarget;
      } else {
        focus = { kind: 'time-slice' };
      }
      focusWorldMap(projectPath, focus, {
        ...(asOfT !== null ? { asOfStoryTime: asOfT } : {}),
        returnOrigin: {
          page: activePage,
          label: t('worldState.title'),
          ...(selectedSubjectId ? { contextId: selectedSubjectId } : {}),
        },
      });
    },
    [projectPath, atlasLocateTarget, focusWorldMap, asOfT, activePage, t, selectedSubjectId],
  );

  // 过滤空恢复（[D-14]）：L2 重开全部轴；L3 另清路径钻取——全部本地零 IPC。
  const resetAxisFilters = useCallback(() => {
    const axisNow = useWorldStateStore.getState().worldView.axisOn;
    for (const axis of WORLD_AXES) {
      if (axisNow[axis] === false) toggleWorldAxis(axis);
    }
  }, [toggleWorldAxis]);
  const handleResetFiltersSubject = useCallback(() => {
    resetAxisFilters();
    setWorldPathFilter(null);
  }, [resetAxisFilters, setWorldPathFilter]);

  // 新时点滑入（mockup .fresh）：重拉后出现的新 t 标记一次性入场动画。首挂（含
  // StrictMode 二跑——refs 保留）不标，只对「运行中出现」的时点生效。
  const prevAnchorTsRef = useRef<ReadonlySet<number> | null>(null);
  const [freshT, setFreshT] = useState<number | null>(null);
  // 跨项目防误触（#106）：项目切换清上一项目的锚点基线。声明序在下方对账 effect **之前**：
  // 同 commit 双变更（reset 清 overview + 新 overview 落地）时先清基线再对账。
  useEffect(() => {
    prevAnchorTsRef.current = null;
    setFreshT(null);
  }, [projectPath]);
  useEffect(() => {
    const ts = new Set((worldOverview?.anchors ?? []).map((a) => a.t));
    const prev = prevAnchorTsRef.current;
    if (prev !== null && prev.size > 0) {
      let newest: number | null = null;
      for (const at of ts) {
        if (!prev.has(at) && (newest === null || at > newest)) newest = at;
      }
      setFreshT(newest);
    }
    prevAnchorTsRef.current = ts;
  }, [worldOverview?.anchors]);

  if (!currentProject) {
    return (
      <PanelShell as="div" className="world-panel">
        <PanelHeader icon={<FluentIcon name="eye" />} title={t('worldState.title')} titleAs="div" />
        <PanelEmpty iconName="dataUsage" title={t('worldState.noProject')} />
      </PanelShell>
    );
  }

  const setSearch = (value: string) =>
    setSearchBySegment((prev) => ({ ...prev, [segment]: value }));
  const clearSearch = () => setSearch('');

  // 分段方向键漫游（Win11 SegmentedControl / Fluent TabList：←/→/Home/End 切换并聚焦）。
  const onSegmentKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const idx = SEGMENTS.indexOf(segment);
    const next =
      event.key === 'Home'
        ? SEGMENTS[0]
        : event.key === 'End'
          ? SEGMENTS[SEGMENTS.length - 1]
          : SEGMENTS[
              (idx + (event.key === 'ArrowRight' ? 1 : SEGMENTS.length - 1)) % SEGMENTS.length
            ];
    setWorldSegment(next);
    document.getElementById(tabId(next))?.focus();
  };

  const selectedSubject =
    view === 'subject' && selectedSubjectId !== null
      ? (subjects.find((s) => s.id === selectedSubjectId) ?? null)
      : null;

  // #202 stale chrome 防御：detail 只在 `worldSliceDetailT === viewT` 时消费；L2 位置 / chips
  // 计数 / 摘要行恒取 overview 锚点行按 viewT 查（overview 在手 IPC，与 viewT 恒同源）。
  const sliceDetailCurrent = worldSliceDetailT === viewT ? worldSliceDetail : null;
  const sliceReady = sliceDetailCurrent !== null;
  const subjectReady =
    worldSubjectDetail !== null && worldSubjectDetailSubjectId === selectedSubjectId;
  const sliceAnchor =
    viewT !== null ? (worldOverview?.anchors.find((a) => a.t === viewT) ?? null) : null;

  // ── 工具条：总览 = 分段 + 搜索；L2/L3 = 返回 + 当前位置（+ L3 设定卡钮）──
  const renderToolbar = () => {
    if (view === 'overview') {
      return (
        <PanelToolbar className="world-toolbar world-search">
          <TabList
            size="small"
            className="world-segments"
            aria-label={t('worldState.segmentLabel')}
            selectedValue={segment}
            onTabSelect={(_, data) => {
              if (data.value === 'time' || data.value === 'subject') {
                setWorldSegment(data.value);
              }
            }}
            onKeyDown={onSegmentKeyDown}
          >
            {SEGMENTS.map((seg) => (
              <Tab
                key={seg}
                id={tabId(seg)}
                value={seg}
                className={`world-segment${segment === seg ? ' is-active' : ''}`}
                aria-controls={panelId}
                data-world-segment={seg}
              >
                {seg === 'time' ? t('worldState.segmentTime') : t('worldState.segmentSubject')}
              </Tab>
            ))}
          </TabList>
          <Input
            size="small"
            className="world-search-input"
            type="text"
            contentBefore={<FluentIcon name="search" className="world-search-glyph" />}
            value={searchBySegment[segment]}
            placeholder={
              segment === 'time'
                ? t('worldState.searchTimePlaceholder')
                : t('worldState.searchPlaceholder')
            }
            aria-label={
              segment === 'time'
                ? t('worldState.searchTimePlaceholder')
                : t('worldState.searchPlaceholder')
            }
            onChange={(e) => setSearch(e.target.value)}
          />
        </PanelToolbar>
      );
    }
    const location =
      view === 'slice'
        ? timePointNamed(sliceAnchor?.label, viewT ?? 0, t)
        : selectedSubject
          ? subjectDisplayName(selectedSubject)
          : (selectedSubjectId ?? '');
    // 位置提示：L3 给主体原始标识（slug 只在提示里），L2 给全文（窄栏截断兜底）。
    const locationTitle =
      view === 'subject' && selectedSubjectId !== null
        ? t('worldState.rawHint', { raw: selectedSubjectId })
        : location;
    return (
      <PanelToolbar className="world-toolbar world-detailbar">
        <Tooltip
          label={segment === 'time' ? t('worldState.backToTime') : t('worldState.backToSubject')}
        >
          <Button
            appearance="subtle"
            size="small"
            className="world-back"
            icon={<FluentIcon name="back" />}
            onClick={goWorldOverview}
          >
            {t('worldState.back')}
          </Button>
        </Tooltip>
        <Tooltip label={locationTitle}>
          <span className="world-location">{location}</span>
        </Tooltip>
        {view === 'subject' && atlasLocateTarget !== null && (
          <Tooltip label={t('worldState.locateOnAtlas')}>
            <Button
              appearance="subtle"
              size="small"
              className="world-atlas-btn"
              icon={<MapRegular />}
              aria-label={t('worldState.locateOnAtlas')}
              data-world-locate-atlas={atlasLocateTarget.kind}
              onClick={handleLocateSubjectOnAtlas}
            />
          </Tooltip>
        )}
        {view === 'subject' && settingCardLink !== null && (
          // F7 设定卡链接（[D-15]）：显式独立动作——不改「点主体 = L3」语义；仅 sourceCardId
          // 主体渲染；卡已删置灰（原因见 L3 内容顶部可见文本，CR-6）。
          <Tooltip label={t('worldState.openSettingCard')}>
            <Button
              appearance="subtle"
              size="small"
              className="world-settingcard-btn"
              icon={<FluentIcon name="openInNew" />}
              aria-label={t('worldState.openSettingCard')}
              data-world-open-setting-card={settingCardLink.cardId}
              disabled={!settingCardLink.exists}
              onClick={
                settingCardLink.exists
                  ? () => handleOpenSettingCard(settingCardLink.cardId)
                  : undefined
              }
            />
          </Tooltip>
        )}
        <Tooltip label={t('worldState.deepInquiryGap')}>
          <Button
            appearance="subtle"
            size="small"
            className="world-deep-inquiry-btn"
            icon={<FluentIcon name="sparkle" />}
            aria-label={t('worldState.deepInquiryGap')}
            data-testid="world-deep-inquiry-gap-btn"
            onClick={() => {
              if (view === 'slice') {
                dispatchDeepCreativeHandoff({
                  target: 'leader_chat',
                  sourceLabel: location,
                  prompt: t('worldState.deepInquirySlicePrompt', { anchor: location }),
                });
                return;
              }
              const rawType = selectedSubject?.type ?? '';
              const typeKey = rawType ? `worldState.typeLabels.${rawType}` : '';
              const translatedType = typeKey ? t(typeKey) : '';
              const categoryLabel =
                translatedType && translatedType !== typeKey
                  ? translatedType
                  : rawType || t('worldState.segmentSubject');
              dispatchDeepCreativeHandoff({
                target: 'leader_chat',
                sourceLabel: `${categoryLabel} · ${location}`,
                prompt: t('worldState.deepInquirySubjectPrompt', {
                  category: categoryLabel,
                  name: location,
                }),
              });
            }}
          />
        </Tooltip>
      </PanelToolbar>
    );
  };

  const renderView = () => {
    if (view === 'slice') {
      return (
        <WorldSliceView
          key={`slice:${viewT}`}
          anchor={sliceAnchor}
          detail={sliceDetailCurrent}
          ready={sliceReady}
          error={worldSliceDetailError}
          axisOn={worldView.axisOn}
          onToggleAxis={toggleWorldAxis}
          onResetFilters={resetAxisFilters}
          onEnterSubject={goWorldSubject}
          onRetry={() => {
            if (viewT !== null) void loadWorldSliceDetail(viewT, true);
          }}
          undercurrentPatches={sliceUndercurrentPatches}
          ctx={valueCtx}
        />
      );
    }
    if (view === 'subject') {
      return (
        <WorldSubjectView
          key={`subject:${selectedSubjectId}`}
          subjectId={selectedSubjectId ?? ''}
          detail={worldSubjectDetail}
          ready={subjectReady}
          error={worldSubjectDetailError}
          asOfT={asOfT}
          pathFilter={worldView.pathFilter}
          axisOn={worldView.axisOn}
          anchors={anchorsDesc}
          onToggleAxis={toggleWorldAxis}
          settingCardLink={settingCardLink}
          onResetFilters={handleResetFiltersSubject}
          onEnterSlice={goWorldSlice}
          onRetry={() => {
            if (selectedSubjectId !== null) void loadWorldSubjectDetail(selectedSubjectId, true);
          }}
          onSetAsOf={setWorldAsOf}
          onSetPathFilter={setWorldPathFilter}
          onOpenAtlasSync={handleOpenAtlasSync}
          undercurrentPatches={subjectUndercurrentPatches}
          ctx={valueCtx}
        />
      );
    }
    const emptyGuidanceActions =
      isSandboxShowcase ||
      customTablesList.length > 0 ||
      (worldSimDashboard?.activeActorClocks.length ?? 0) > 0 ? (
        <div className="world-empty-actions" data-world-empty-jump-actions="true">
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="sparkle" />}
            onClick={() => setWorldActiveTab('undercurrent')}
          >
            {t('worldState.modeUndercurrent')}
          </Button>
          <Button
            size="small"
            appearance="outline"
            icon={<FluentIcon name="table" />}
            onClick={() => setWorldActiveTab('tables')}
          >
            {t('worldState.modeSystemTables')}
          </Button>
        </div>
      ) : undefined;
    if (segment === 'subject') {
      return (
        <WorldSubjectList
          overview={worldOverview}
          loading={worldOverviewLoading}
          error={worldOverviewError}
          groups={groups}
          collapsedTypes={collapsedTypes}
          search={subjectSearch}
          selectedSubjectId={selectedSubjectId}
          onToggleGroup={toggleWorldSubjectGroup}
          onEnterSubject={goWorldSubject}
          onRetry={() => {
            void loadWorldOverview(true);
          }}
          onClearSearch={clearSearch}
          t={t}
          panelId={panelId}
          labelledBy={tabId('subject')}
          emptyActions={emptyGuidanceActions}
        />
      );
    }
    return (
      <WorldTimeList
        overview={worldOverview}
        loading={worldOverviewLoading}
        error={worldOverviewError}
        anchors={anchorsShown}
        search={timeSearch}
        activeSubjects={activeChips}
        freshT={freshT}
        selectedT={viewT}
        onEnterSlice={goWorldSlice}
        onEnterSubject={goWorldSubject}
        onRetry={() => {
          void loadWorldOverview(true);
        }}
        onClearSearch={clearSearch}
        t={t}
        panelId={panelId}
        labelledBy={tabId('time')}
        emptyActions={emptyGuidanceActions}
      />
    );
  };

  const customTablesRowsTotal = customTablesList.reduce((acc, item) => acc + item.rowCount, 0);
  const activeSimActors = (worldSimDashboard?.activeActorClocks ?? []).filter(
    (c) =>
      (c.tier === 'S' || c.tier === 'A') &&
      !deprecatedActorIds.has(c.actorId) &&
      c.authorOverride !== 'ignored',
  );
  const incomingSimRipplesCount = (worldSimDashboard?.ripples ?? []).filter(
    (r) => r.status === 'in_transit' || r.status === 'arrived',
  ).length;
  const hasNearFlipAlert = activeSimActors.some(
    (c) =>
      c.flipThreshold.triggered ||
      c.flipThreshold.currentPressure >= ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  );
  const showUndercurrentDot = Boolean(
    worldSimHasUnreadUpdates || hasNearFlipAlert || worldSimLastBlockedLogs.length > 0,
  );
  const stateSubjectCount = worldOverview?.subjects.length ?? 0;
  const statePatchCount = worldOverview?.patchTotal ?? 0;
  const stateAnchorCount = worldOverview?.anchors.length ?? 0;
  // 空库时隐藏无意义的「0 个主体 · 0 项变更 · 0 个时点」等全 0 副标题，仅非零时展示。
  const panelSubtitle =
    activeMode === 'tables'
      ? customTablesList.length > 0 || customTablesRowsTotal > 0
        ? t('worldState.systemTables.tablesSubtitle', {
            tables: customTablesList.length,
            rows: customTablesRowsTotal,
          })
        : undefined
      : activeMode === 'undercurrent'
        ? activeSimActors.length > 0 || incomingSimRipplesCount > 0
          ? t('worldState.sim.subtitle', {
              actors: activeSimActors.length,
              ripples: incomingSimRipplesCount,
            })
          : undefined
        : stateSubjectCount > 0 || statePatchCount > 0 || stateAnchorCount > 0
          ? t('worldState.totalCounts', {
              subjects: stateSubjectCount,
              patches: statePatchCount,
              anchors: stateAnchorCount,
            })
          : undefined;

  return (
    // W2（design §11 / R9）：统一 PanelShell 外壳。className world-icon-btn 为纯语义 / 自动化锚。
    <PanelShell as="div" className="world-panel">
      <PanelHeader
        icon={<FluentIcon name="eye" />}
        title={t('worldState.title')}
        titleAs="div"
        subtitle={panelSubtitle}
        extra={
          activeMode === 'tables' ? (
            <>
              <PanelHeaderAction
                className="world-icon-btn"
                icon={<FluentIcon name="openInNew" />}
                label={t('worldState.systemTables.openWideEditor')}
                data-testid="world-tables-open-wide-header-btn"
                onClick={handleOpenTablesWide}
              />
              <PanelHeaderAction
                className="world-icon-btn"
                icon={<FluentIcon name="add" />}
                label={t('worldState.systemTables.createTable')}
                aria-disabled={isSandboxShowcase || undefined}
                onClick={() => {
                  if (isSandboxShowcase) {
                    notifySandboxReadonly(resolvedLocale);
                    return;
                  }
                  setCreateTableTrigger((n) => n + 1);
                }}
              />
              <PanelHeaderAction
                className="world-icon-btn"
                icon={<FluentIcon name="refresh" />}
                label={t('worldState.refresh')}
                onClick={() => {
                  void loadWorldCustomTables(true);
                  if (selectedCustomTableId) {
                    void loadWorldCustomTableDetail(
                      selectedCustomTableId,
                      worldCustomTableAsOfT,
                      true,
                    );
                  }
                }}
                disabled={worldCustomTablesLoading}
              />
            </>
          ) : activeMode === 'undercurrent' ? (
            <PanelHeaderAction
              className="world-icon-btn"
              icon={<FluentIcon name="refresh" />}
              label={t('worldState.refresh')}
              onClick={() => {
                void loadWorldSimDashboard(true);
              }}
              disabled={worldSimDashboardLoading || worldSimTickRunning}
            />
          ) : (
            <PanelHeaderAction
              className="world-icon-btn"
              icon={<FluentIcon name="refresh" />}
              label={t('worldState.refresh')}
              onClick={() => {
                void loadWorldOverview(true);
              }}
              disabled={worldOverviewLoading}
            />
          )
        }
      />

      <div className="world-mode-bar">
        <TabList
          size="small"
          className="world-mode-tabs"
          aria-label={t('worldState.modeLabel')}
          selectedValue={activeMode}
          onTabSelect={(_, data) => {
            if (
              data.value === 'state' ||
              data.value === 'tables' ||
              data.value === 'undercurrent'
            ) {
              setWorldActiveTab(data.value);
            }
          }}
        >
          <Tab
            id={modeTabId('state')}
            value="state"
            className={`world-mode-tab${activeMode === 'state' ? ' is-active' : ''}`}
            data-world-mode="state"
          >
            {t('worldState.modeStateStream')}
          </Tab>
          <Tab
            id={modeTabId('tables')}
            value="tables"
            className={`world-mode-tab${activeMode === 'tables' ? ' is-active' : ''}`}
            aria-controls={tablesPanelId}
            data-world-mode="tables"
          >
            {t('worldState.modeSystemTables')}
          </Tab>
          <Tab
            id={modeTabId('undercurrent')}
            value="undercurrent"
            className={`world-mode-tab${activeMode === 'undercurrent' ? ' is-active' : ''}`}
            aria-controls={undercurrentPanelId}
            data-world-mode="undercurrent"
          >
            <span className="world-mode-tab-label">
              <span>{t('worldState.modeUndercurrent')}</span>
              {showUndercurrentDot && (
                <StatusIndicator
                  status={
                    hasNearFlipAlert
                      ? 'error'
                      : worldSimLastBlockedLogs.length > 0
                        ? 'warning'
                        : 'pending'
                  }
                  className="world-mode-tab-status"
                  data-world-undercurrent-dot="true"
                  aria-hidden="true"
                />
              )}
            </span>
          </Tab>
        </TabList>
      </div>

      {isSandboxShowcase && (
        <AlertBanner
          intent="info"
          className="world-error-strip"
          data-testid="world-state-sandbox-readonly-banner"
        >
          {t('worldState.sandboxReadonlyBanner')}
        </AlertBanner>
      )}

      <ContentTransition transitionKey={activeMode} className="world-mode-transition">
        {activeMode === 'tables' ? (
          <>
            <div className="world-tables-wide-bar">
              <Tooltip label={t('worldState.systemTables.openWideEditorHint')}>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="openInNew" />}
                  data-testid="world-tables-open-wide-btn"
                  onClick={handleOpenTablesWide}
                >
                  {t('worldState.systemTables.openWideEditor')}
                </Button>
              </Tooltip>
            </div>
            <WorldSystemTablesView
              t={t}
              panelId={tablesPanelId}
              labelledBy={modeTabId('tables')}
              externalCreateTrigger={createTableTrigger}
              isSandboxShowcase={isSandboxShowcase}
              hideSandboxBanner
              locale={resolvedLocale}
            />
          </>
        ) : activeMode === 'undercurrent' ? (
          <>
            {worldSimTickRunning && (
              <InlineNotice
                intent="neutral"
                compact
                animated={false}
                className="world-live-bar"
                role="status"
                data-world-sim-live-bar="true"
              >
                <StatusIndicator status="running" label={t('worldState.sim.runningStatusBar')} />
              </InlineNotice>
            )}
            <WorldUndercurrentView
              dashboard={worldSimDashboard}
              loading={worldSimDashboardLoading}
              error={worldSimDashboardError}
              tickRunning={worldSimTickRunning}
              mutating={worldSimMutating}
              blockedAuditLogs={worldSimLastBlockedLogs}
              customTablesRadar={worldCustomTablesRadar}
              lockedActorIds={lockedActorIds}
              deprecatedActorIds={deprecatedActorIds}
              resolveEpisodeLabel={resolveEpisodeLabel}
              resolveSubjectName={resolveSubjectName}
              onRetry={() => {
                void loadWorldSimDashboard(true);
              }}
              onSetAutonomyMode={
                isSandboxShowcase
                  ? async () => (notifySandboxReadonly(resolvedLocale), { ok: false })
                  : setAutonomyMode
              }
              onApplyStarterPack={
                isSandboxShowcase
                  ? async () => (
                      notifySandboxReadonly(resolvedLocale),
                      { ok: false, error: 'sandbox-readonly' }
                    )
                  : applyStarterPack
              }
              onRunManualTick={
                isSandboxShowcase
                  ? async () => (notifySandboxReadonly(resolvedLocale), { ok: false })
                  : () => runManualTick()
              }
              onRollbackLastTick={
                isSandboxShowcase
                  ? async () => (notifySandboxReadonly(resolvedLocale), { ok: false })
                  : () => rollbackLastTick()
              }
              onOverrideItem={
                isSandboxShowcase
                  ? async () => (notifySandboxReadonly(resolvedLocale), { ok: false })
                  : overrideUndercurrentItem
              }
              onFocusActorOnGraph={handleFocusActorOnGraph}
              onOpenActorCard={handleOpenSettingCard}
              onJumpToOutline={handleJumpToOutline}
              onOpenSystemTable={handleOpenSystemTableFromUndercurrent}
              onOpenAtlasNode={handleOpenAtlasNodeFromUndercurrent}
              genreTags={projectGenreTags}
              projectPath={currentProject?.path}
              locale={resolvedLocale}
              isSandboxShowcase={isSandboxShowcase}
              hideSandboxBanner
              t={t}
              panelId={undercurrentPanelId}
              labelledBy={modeTabId('undercurrent')}
            />
          </>
        ) : (
          <>
            {renderToolbar()}

            {worldExtractionGoals.length > 0 && (
              <div className="enhanced-goal-strip-stack">
                {worldExtractionGoals.map((entry) => {
                  const sourceRatings =
                    entry.ratings?.status === 'available' ? entry.ratings.sources : [];
                  const candidateSummaries =
                    entry.ratings?.status === 'available' ? entry.ratings.candidateSummaries : [];
                  const candidateSummaryText =
                    candidateSummaries.length === 0
                      ? null
                      : candidateSummaries.some((item) => item.status === 'unknown')
                        ? t('enhancedRuntime.candidates.checking')
                        : candidateSummaries.some(
                              (item) => item.status === 'error' || item.status === 'stale',
                            )
                          ? t('enhancedRuntime.candidates.incomplete')
                          : candidateSummaries.some((item) => !item.complete)
                            ? t('enhancedRuntime.candidates.partial', {
                                count: candidateSummaries.length,
                              })
                            : t('enhancedRuntime.candidates.checked', {
                                count: candidateSummaries.length,
                              });
                  const isBudgetPaused =
                    entry.goal.reasonCode === 'budget-paused' ||
                    entry.goal.budget?.hasViolation === true;
                  const hasBudgetEntry = entry.goal.budget !== undefined || isBudgetPaused;
                  const showCompactSummary =
                    sourceRatings.length > 0 || candidateSummaryText !== null || hasBudgetEntry;

                  return (
                    <div
                      key={`${entry.goal.ref.operation.originalRequestId}:${entry.goal.ref.goalKey}`}
                      data-testid="world-enhanced-goal-item"
                    >
                      <EnhancedGoalStatusStrip
                        entry={entry}
                        locale={resolvedLocale}
                        compact
                        onOpenDetails={() => handleOpenWorldExtractionDetails(entry)}
                      />
                      {showCompactSummary && (
                        <div
                          className="enhanced-goal-strip__ratings-row"
                          data-testid="world-enhanced-compact-summary"
                          style={{ padding: '4px 10px 0' }}
                        >
                          {sourceRatings.map((obs) => (
                            <ContentRatingBadge
                              key={obs.observationId}
                              rating={obs}
                              density="header"
                              locale={resolvedLocale}
                            />
                          ))}
                          {candidateSummaryText !== null && (
                            <span className="enhanced-goal-strip__candidate-pill">
                              {candidateSummaryText}
                            </span>
                          )}
                          {hasBudgetEntry && (
                            <Button
                              type="button"
                              appearance="subtle"
                              size="small"
                              data-testid="world-enhanced-budget-details-btn"
                              onClick={() => handleOpenWorldExtractionDetails(entry)}
                            >
                              {isBudgetPaused
                                ? `${t('enhancedRuntime.budget.violationBadge')} · ${t('enhancedRuntime.budget.showAddAction')}`
                                : `${t('enhancedRuntime.budget.title')} · ${t('enhancedRuntime.actions.openDetails')}`}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {worldOverview?.extracting && (
              <InlineNotice
                intent="neutral"
                compact
                animated={false}
                className="world-live-bar"
                role="status"
              >
                <StatusIndicator status="running" label={t('worldState.extracting')} />
              </InlineNotice>
            )}

            <ContentTransition
              transitionKey={`${view}:${segment}`}
              className="world-mode-transition"
            >
              {renderView()}
            </ContentTransition>
          </>
        )}
      </ContentTransition>
    </PanelShell>
  );
}
