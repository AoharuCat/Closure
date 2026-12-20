import {
  analyzeFiveFamilyPlotLines,
  applySceneGraphActions,
  collectAllStoryUnits,
  creativeBriefSchema,
} from '@closure/shared-contracts';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DragEvent, MouseEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { z } from 'zod';
import type {
  FiveFamilyLineBucket,
  SceneGraph,
  SceneGraphIssue,
  SceneLine,
} from '@closure/shared-contracts';
import type { EmotionPoint } from '@closure/shared-contracts';
import { outlineV2Schema, validateSceneGraph } from '@closure/shared-contracts';
import { applyEpisodeActions, episodeOutlineSchema } from '@closure/shared-contracts';
import { FluentIcon } from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { setHoveredTimelineLineId, useHoveredTimelineLineId } from './nodeSharedState';
import { isSceneGraphLike } from './layout';
import {
  TIMELINE_GEOMETRY,
  colIndexAtX,
  collectStackBands,
  computeColOffsets,
  computeRowOffsets,
  nominalChapterWidths,
  resolveEndpointPixel,
  stackBandsEqual,
  type MeasuredCardBand,
  type PixelPoint,
  type StackBandTable,
} from './timelineGeometry';
import {
  deriveWorkbenchLayout,
  PENDING_COLUMN_SENTINEL,
  pendingColumnWidthFor,
  pendingSceneCountOf,
  UNASSIGNED_LINE_ID,
  WORKBENCH_GEOMETRY,
  type CausalCardData,
  type WorkbenchLayout,
} from './workbenchLayout';
import { revealStructureTarget } from './structureZones';
import { useGridGeometry, useGridColumnWidths } from './useGridGeometry';
import { lineHueIndex } from './linePalette';
import { SceneCard } from './SceneCard';
import { EdgeLayer, type ResolvedEdge } from './EdgeLayer';
import {
  groupRowsByFiveFamilies,
  normalizeSupplyTargetIds,
  resolveSupplyEdges,
  shortLineFunctionLabel,
  shouldShowSupplyEdge,
  type FiveFamilyRowGroup,
  type ResolvedSupplyEdge,
  type WorkbenchRow,
} from './fiveFamilyModel';
import { LineFamilyEditDialog } from './LineFamilyEditDialog';
import { buildTwistFairnessIssues } from './twistFairnessModel';
import { indexIssuesByTarget, ValidationBadges } from './ValidationOverlay';
import {
  deriveEmotionTint,
  resolveEmotionCurve,
  resolveEmotionPointsForTimeline,
} from './EmotionOverlay';
import { PacingOverlay, resolvePacingCurve } from './PacingOverlay';
import { volumeBandsFromEpisodes, type OutlinePhase } from './volumeBands';
import { VolumeBandStrip, VolumeBandTint } from './VolumeBand';
import { useTimelineEdit } from './useTimelineEdit';
import { useSceneGraphEdit } from './useSceneGraphEdit';
import {
  buildAddLineAction,
  buildInsertChapterActions,
  buildNewSceneAtChapterAction,
  buildRemoveLineActions,
  buildRemoveSceneActions,
  countScenesOnLine,
  edgesTouchingNode,
} from './sceneGraphEditModel';
import {
  clampContextMenuPosition,
  CONTEXT_MENU_WIDTH_ESTIMATE,
  TimelineContextMenu,
  type ContextMenuItem,
} from './TimelineContextMenu';
import { DeleteConfirmDialog } from '../model-settings/DeleteConfirmDialog';
import { flashSceneElement, locateScrollBehavior } from './sceneFlash';
import { escapeSelector } from './SceneDetailPane';
import { useTourStore } from '../tour/tourStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';

type EpisodeOutline = z.infer<typeof episodeOutlineSchema>;

/**
 * ── F6（2026-09-28 Fluent 2 迁移·结构片）──
 * 原面板内叠层开关工具栏（.narrative-timeline-toolbar，两组 checkbox + 伏笔禁用
 * 占位）整条退役：§7.4/UI-15 拍板「次级选项移入『显示选项』」——开关迁至页级
 * 工具条 StructureToolbar 的 Fluent 菜单（store 单源 overlayToggles 不变；曲线
 * 数据缺失禁用诚实面随迁）。本组件只保留叠层**消费**（门控读 overlayToggles）。
 */

/** 线级 topology_role / displacement 菜单五值（closed enum——机械，纯代码 dispatch 用）。 */
const LINE_TOPOLOGY_ROLES = [
  'converging',
  'parallel-worldview',
  'offline',
  'if-branch',
  'side',
] as const;
const LINE_DISPLACEMENTS = ['none', 'prologue', 'epilogue', 'flashback', 'distant'] as const;

/** role 值 → i18n 键（structure.role.*，与抽屉 role select 同源标签）。 */
const ROLE_LABEL_KEYS: Record<
  'normal' | 'core-anchor' | 'secondary-anchor' | 'fork-point',
  string
> = {
  normal: 'structure.role.normal',
  'core-anchor': 'structure.role.coreAnchor',
  'secondary-anchor': 'structure.role.secondaryAnchor',
  'fork-point': 'structure.role.forkPoint',
};

/**
 * Null-layout fallback (no graph → nothing to derive). Module-level so the
 * `useMemo` fallback returns a stable reference (no per-render allocation).
 */
const EMPTY_LAYOUT: WorkbenchLayout = {
  rows: [],
  cols: [],
  chapterTrackCount: 0,
  slots: new Map(),
  pendingByLine: new Map(),
  causalSlots: new Map(),
  causalPending: new Map(),
  primaryCellByNode: new Map(),
  edges: [],
};

/**
 * dogfood R2 批次 A（SP-1/SP-3）：右键菜单态（格上/线标签/列头·空白/线可见度目标输入）。
 * 「column」的 colValue 在批 7 后是**章 index**（章轴换轴——待编排列不产生 column 菜单）。
 */
type CtxMenuState =
  | { kind: 'scene'; nodeId: string; x: number; y: number }
  | { kind: 'line'; lineId: string; x: number; y: number }
  | { kind: 'column'; colValue: number; x: number; y: number }
  | { kind: 'line-visibility'; lineId: string; x: number; y: number };

/** SP-1/SP-3 删除确认目标（场景带边数文案 / 线带场景数文案——数据实，非预告）。 */
type DeleteTarget = { kind: 'scene'; nodeId: string } | { kind: 'line'; lineId: string };

/**
 * Story 1.5 Phase D (design §1.1 / §2.1 / §3): the scene_graph's first real UI
 * consumer — the **causal skeleton**, now on the chapter axis.
 *
 * ── 08-26 结构页重构 批 7（design §11「同构锁步」定案 1-3）──
 * 因果骨架横轴从 storyTime 等距桶换为 **presentationOrder.chapter（章轴）**：
 *   - 列集合与工作台同一 episode 序（含 gap 章：诚实空轨——轨道存在、无列头）；
 *   - 派生单源 = `deriveWorkbenchLayout`（两区共用行序/章归属/pending 镜像/边锚定
 *     ——subgrid 锁步的前提就是数据面单源）；storyTime 分桶推导链退役删除；
 *   - 跨章 span 场景卡**只落起始章一格**——不复刻 chip 的 span 渲染（左直角右圆 +
 *     续到 marker），两区密度差即视图价值差（design §11 定案 1，注释钉住）；
 *   - dangling 场景镜像进末位**待编排虚拟列**（灰态卡，哨兵 colValue → 列 index =
 *     chapterTrackCount）；「倒叙」不再由位置跳跃表达，由既有钢蓝类 + 时序位移高亮
 *     承接；gap 章无数据即空，事件为诚实留白；
 *   - 新建/拖拽手势的列语义同步换轴：＋/右键建场景写 presentationOrder.chapter，
 *     drop 写章归属（useTimelineEdit.applyChapterDrop）；空白右键按实测列宽查表反
 *     推列（colIndexAtX——自适应列宽下的等距除法替身）；
 *   - 卷带：dogfood R2 #80 起章轴消费方走集映射（volumeBandsFromEpisodes——
 *     episode.phase_ref 直接定卷，与工作台/minimap 同一映射）；场景投币
 *     （deriveVolumeBands）退役至无集概念的 storyTime 轴消费方（现无——批 3/7
 *     换轴后本面板列轴即章轴）。
 *
 * Render scope:
 *   - Cells + edges + lane/axis labels + displacement / visibility visual encoding。
 *   - Validation badges via `indexIssuesByTarget`（validation toggle 总闸）。
 *   - （F6：原 Overlay toolbar 已退役——开关在页级 StructureToolbar 的「显示选项」
 *     菜单；见文件头 F6 注。）band strip / band tint 同批 2/3 架构（strip/tint 均与网格
 *     共享宿主轨道，x 定位走 colOffsets 查表；minimap 批 8.7 起升页级 chrome，
 *     自本组件摘出）。
 *
 * Placement strategy:
 *   - Cells: CSS Grid via subgrid tracks（`.narrative-timeline-grid` 类声明
 *     grid-template-columns: subgrid + grid-column: 1/-1——模板由 StructurePage 的
 *     宿主 inline style 单源产出，本组件不再自算列宽字符串）。碰撞堆 = 同格多卡
 *     纵向平铺（cell-stack flex-column），行高随最高卡 auto。
 *   - Edges: SVG overlay sized to the grid; endpoints resolved via 双查表
 *     （rowOffsets + colOffsets——jsdom 回退名义表，确定性可测）。
 *
 * Defensive: nodes-without-lines renders rulers above an empty body；
 * layout===null（graph 缺失的独立挂载测试形态）→ EMPTY_LAYOUT 兜底零渲染面。
 *
 * ── dogfood R2 批次 A/B 遗产（保留的手势/叠层/导航语义）──
 * 场景建/删/右键菜单/线管理/D2 高亮/focusIssueTargets scrollIntoView、情绪卡内条/
 * 节奏细条叠层、卷带 strip+tint —— 逐一原样保留；仅列值语义换轴（minimap seek
 * 批 8.7 起随组件升页级 chrome 移出）。
 */
export function NarrativeTimelinePanel() {
  const selected = useAppStore(
    useShallow((s) => ({
      // CR-001: shape-guard the store cast — partial/malformed scene_graph coerces
      // to undefined here so the derivation never receives a graph it can't map over.
      sceneGraph: isSceneGraphLike(s.creativeFields.scene_graph)
        ? (s.creativeFields.scene_graph as SceneGraph)
        : undefined,
      // 卷带 + 两区单源派生的 episode 数据源（unknown 原样取引用，derive 内防御）。
      rawEpisodes: s.creativeFields.episode_outlines as EpisodeOutline[] | undefined,
      overlayToggles: s.overlayToggles,
      setOverlayToggles: s.setOverlayToggles,
      resolvedLocale: s.resolvedLocale,
      selectedNodeId: s.selectedNodeId,
      setSelectedNodeId: s.setSelectedNodeId,
      focusedLineId: s.focusedLineId,
      setFocusedLineId: s.setFocusedLineId,
      // Story 3.3 线 A：从 chat「在时间线修复」跳转传入的 issue targets（聚焦定位）。
      focusIssueTargets: s.focusIssueTargets,
      setFocusIssueTargets: s.setFocusIssueTargets,
      // dogfood R2 批次 D2：agent 落盘新增节点高亮集（✦ 角标脉冲）。
      highlightNodeIds: s.highlightNodeIds,
      // dogfood R2 批次 A（SP-3）：线改名 inline 态。
      editingLineId: s.editingLineId,
      setEditingLineId: s.setEditingLineId,
      // dogfood R2 批次 A（SP-1）：建场景/右键改名 → 抽屉聚焦标题的一次性旗标。
      setDrawerTitleFocus: s.setDrawerTitleFocus,
      // dogfood R2 批次 B（SP-4/SP-5）：曲线叠层 + 卷带数据源（unknown 原样取引用，
      // memo 内 safeParse 归一——useShallow 只比引用，patch 落盘换引用才重算）。
      rawEmotionCurve: s.creativeFields.emotion_curve,
      rawPacingCurve: s.creativeFields.pacing_curve,
      rawOutline: s.creativeFields.outline,
      rawAssetCards: s.creativeFields.asset_cards,
      rawPromiseRegistry: s.creativeFields.promise_registry,
      rawCreativeBrief: s.creativeFields.creative_brief,
      lineGroupingMode: s.lineGroupingMode,
      bandToggles: s.bandToggles,
      structureChapterFocus: s.structureChapterFocus,
      // CR 组 5：空白右键的屏坐标 → 自然量纲归一因子（colIndexAtX 查表是自然 px）。
      canvasZoom: s.canvasZoom,
      isSandboxShowcase: isSandboxShowcaseMeta(s.currentProject),
    })),
  );
  const sceneGraph = selected.sceneGraph;
  const {
    overlayToggles,
    setOverlayToggles,
    resolvedLocale,
    selectedNodeId,
    setSelectedNodeId,
    focusedLineId,
    setFocusedLineId,
    focusIssueTargets,
    setFocusIssueTargets,
    highlightNodeIds,
    editingLineId,
    setEditingLineId,
    setDrawerTitleFocus,
    canvasZoom,
    isSandboxShowcase,
    lineGroupingMode,
    bandToggles,
    structureChapterFocus,
  } = selected;
  const tourActive = useTourStore((s) => s.active);
  const { t } = useI18n(resolvedLocale);
  const handleSceneClick = (nodeId: string | null) => {
    if (tourActive) {
      useAppStore.getState().setHighlightNodeIds(nodeId ? [nodeId] : []);
      return;
    }
    setSelectedNodeId(nodeId);
  };
  const blockSandboxContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    notifySandboxReadonly(resolvedLocale);
  };
  const blockSandboxDragStart = (_nodeId: string) => (e: DragEvent) => {
    e.preventDefault();
    notifySandboxReadonly(resolvedLocale);
  };

  // Phase E3-drag: 因果 drags 写章归属（08-26 批 7 换轴——applyChapterDrop）。
  const drag = useTimelineEdit();

  // ── SP-1/SP-3 场景/线生命周期（写通道：useSceneGraphEdit → 同一投影器）──
  const { applyActions } = useSceneGraphEdit();
  const [menu, setMenu] = useState<CtxMenuState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [visibilityTarget, setVisibilityTarget] = useState('');
  const [collapsedFamilies, setCollapsedFamilies] = useState<Record<string, boolean>>({});
  const [editingFamilyLineId, setEditingFamilyLineId] = useState<string | null>(null);
  const [viewportWindow, setViewportWindow] = useState({
    scrollLeft: 0,
    scrollTop: 0,
    clientWidth: 0,
    clientHeight: 0,
  });
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const rootEl = rootRef.current;
    const scroller = rootEl?.closest('.structure-page') as HTMLElement | null;
    if (!scroller) return;

    let rafId = 0;
    const syncViewport = () => {
      rafId = 0;
      const nextLeft = scroller.scrollLeft;
      const nextTop = scroller.scrollTop;
      const nextWidth = scroller.clientWidth;
      const nextHeight = scroller.clientHeight;
      setViewportWindow((prev) => {
        if (
          prev.clientWidth === nextWidth &&
          prev.clientHeight === nextHeight &&
          Math.abs(prev.scrollLeft - nextLeft) < 48 &&
          Math.abs(prev.scrollTop - nextTop) < 32
        ) {
          return prev;
        }
        return {
          scrollLeft: nextLeft,
          scrollTop: nextTop,
          clientWidth: nextWidth,
          clientHeight: nextHeight,
        };
      });
    };

    const scheduleSync = () => {
      if (rafId !== 0) return;
      rafId = requestAnimationFrame(syncViewport);
    };

    syncViewport();
    scroller.addEventListener('scroll', scheduleSync, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(scheduleSync);
      ro.observe(scroller);
    }
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      scroller.removeEventListener('scroll', scheduleSync);
      ro?.disconnect();
      setHoveredTimelineLineId(null);
    };
  }, []);

  const handleGridMouseOver = useCallback((e: MouseEvent<HTMLDivElement>) => {
    const hit =
      e.target instanceof Element ? e.target.closest('[data-lane-id], [data-hover-lane]') : null;
    const nextId =
      hit?.getAttribute('data-lane-id') ?? hit?.getAttribute('data-hover-lane') ?? null;
    const gridEl = gridRef.current;
    if (gridEl) {
      if (nextId) gridEl.dataset.hoveredLane = nextId;
      else delete gridEl.dataset.hoveredLane;
    }
    setHoveredTimelineLineId(nextId);
  }, []);

  const handleGridMouseLeave = useCallback(() => {
    const gridEl = gridRef.current;
    if (gridEl) delete gridEl.dataset.hoveredLane;
    setHoveredTimelineLineId(null);
  }, []);

  // W6（design §12.2「落位回弹」）：根节点 capture 阶段记下被拖的卡（nodeId + lineId），
  // drop 后等 React 提交完再在落点卡上闪一次（sceneFlash，只动 box-shadow）。纯旁听：
  // 不读写拖拽载荷、不改 useTimelineEdit 的任何判定。
  const landingRef = useRef<{ nodeId: string; lineId: string } | null>(null);
  const rememberDraggedCard = (e: DragEvent) => {
    const card = e.target instanceof Element ? e.target.closest('.scene-card') : null;
    const nodeId = card?.getAttribute('data-node-id');
    const lineId = card?.getAttribute('data-line-id');
    landingRef.current = nodeId && lineId ? { nodeId, lineId } : null;
  };
  const flashLandedCard = () => {
    const landed = landingRef.current;
    landingRef.current = null;
    if (!landed) return;
    requestAnimationFrame(() => {
      const root = rootRef.current;
      const selector = `.scene-card[data-node-id="${escapeSelector(landed.nodeId)}"]`;
      flashSceneElement(
        root?.querySelector(`${selector}[data-line-id="${escapeSelector(landed.lineId)}"]`) ??
          root?.querySelector(selector),
        'land',
      );
    });
  };

  const layout = useMemo<WorkbenchLayout>(
    () => (sceneGraph ? deriveWorkbenchLayout(sceneGraph, selected.rawEpisodes) : EMPTY_LAYOUT),
    [sceneGraph, selected.rawEpisodes],
  );
  const { rows, cols, chapterTrackCount, causalSlots, causalPending, edges } = layout;

  // W6（design §12.2）：聚焦章节 = 当前选中场景的主卡所在章（待编排哨兵不算）——
  // 列头下方画强调色下划线（inset 阴影，不占几何）。只读派生，不写任何状态。
  const focusedChapter = (() => {
    if (selectedNodeId === null) return null;
    const col = layout.primaryCellByNode.get(selectedNodeId)?.colValue;
    return col === undefined || col === PENDING_COLUMN_SENTINEL ? null : col;
  })();

  // 真实存在的章 index 集（CR 组 2a gap 守卫）：gap 章轨不接 drop、空白菜单不在
  // gap 列开——写 gap 章 =「归入此章」承诺被解析序静默改判成 pending，不可兑现。
  const episodeIndexSet = useMemo(() => new Set(cols.map((c) => c.index)), [cols]);

  // ── SP-1 新建场景：add_scene（id 自动 / 章归属=列 / pos 追加到章尾 /
  //    storyTime=全图 max+1 中性默认 / 默认线=聚焦线∥主线）→ 建后开浮层聚焦标题。
  //    R11：action 构造收口到 buildNewSceneAtChapterAction 单源——与工作台槽位新建
  //    钮完全同源（R8/R11 的「两区同语义」由构造层保证）。──
  const addSceneAtColumn = async (chapterIdx: number) => {
    if (!sceneGraph) return;
    const scope = useAppStore.getState().sceneGraphEpoch;
    const selection = useAppStore.getState().selectedNodeId;
    const action = buildNewSceneAtChapterAction(sceneGraph, chapterIdx, {
      episodes: selected.rawEpisodes,
      focusedLineId,
    });
    const saved = await applyActions([action]);
    if (
      !saved ||
      useAppStore.getState().sceneGraphEpoch !== scope ||
      useAppStore.getState().selectedNodeId !== selection
    )
      return;
    // 落选前置校验（CR3 edge ghost drawer）：投影器拒收（图缺/形状坏/写通道 no-op）时
    // 节点未落图——不选 ghost、不开抽屉（与 ChapterWorkbench.addSceneInChapter 同款）。
    const raw = useAppStore.getState().creativeFields.scene_graph;
    if (!isSceneGraphLike(raw) || !raw.nodes.some((n) => n.id === action.scene.id)) return;
    setSelectedNodeId(action.scene.id);
    setDrawerTitleFocus(true);
  };

  // ── R11 批3：在 index k 左侧插入新章（两区列头同口径；episode 章表 + 场景裸章号
  //    双字段投影——spans 按 episodeId 引用天然安全漂移，构造单源见
  //    buildInsertChapterActions）。章表先行（结构）、场景裸章号随后（同章号空间的
  //    依赖面）；sceneActions 空 = 无位移场景 → 跳过 scene_graph 写（引用级 no-op：
  //    无变更字段不 bump 版本/不进 undo 栈）。──
  const insertChapterAt = (chapterIdx: number) => {
    const { creativeFields: raw, saveSceneGraphChapterInsertion } = useAppStore.getState();
    if (!isSceneGraphLike(raw.scene_graph) || !Array.isArray(raw.episode_outlines)) return;
    const plan = buildInsertChapterActions(
      raw.scene_graph,
      raw.episode_outlines as EpisodeOutline[],
      chapterIdx,
      t('structure.ctx.insertChapterTitle'),
    );
    if (!plan) return;
    void saveSceneGraphChapterInsertion(
      applyEpisodeActions(raw.episode_outlines as EpisodeOutline[], plan.episodeActions),
      applySceneGraphActions(raw.scene_graph, plan.sceneActions),
    );
  };

  // ── SP-3 新增线：add_line（默认名 → 立即 inline 改名态）。causal 侧入口。──
  const addLine = async () => {
    if (!sceneGraph) return;
    const scope = useAppStore.getState().sceneGraphEpoch;
    const editing = useAppStore.getState().editingLineId;
    const action = buildAddLineAction(sceneGraph, t('structure.line.defaultName'));
    if (
      !(await applyActions([action])) ||
      useAppStore.getState().sceneGraphEpoch !== scope ||
      useAppStore.getState().editingLineId !== editing
    )
      return;
    if (action.op === 'add_line') setEditingLineId(action.line.id);
  };

  const stageLineRename = (lineId: string, name: string) => {
    if (!name.trim()) return;
    const state = useAppStore.getState();
    const graph = state.sceneGraphDraft?.graph ?? state.sceneGraphCommitted?.graph;
    if (graph)
      state.stageSceneGraph(
        applySceneGraphActions(graph, [
          { op: 'update_line', line: { id: lineId, name: name.trim() } },
        ]),
      );
  };
  const commitLineRename = async (lineId: string, name: string): Promise<boolean> => {
    const scope = useAppStore.getState().sceneGraphEpoch;
    const trimmed = name.trim();
    if (!trimmed) return false;
    try {
      const saved = await applyActions([
        { op: 'update_line', line: { id: lineId, name: trimmed } },
      ]);
      const latest = useAppStore.getState();
      return (
        saved &&
        latest.sceneGraphEpoch === scope &&
        latest.editingLineId === lineId &&
        !latest.sceneGraphDraft
      );
    } catch (error) {
      if (useAppStore.getState().sceneGraphEpoch === scope) {
        useAppStore.setState({
          sceneGraphSaveError: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    }
  };

  const copyNodeId = (nodeId: string) => {
    // jsdom / 无剪贴板权限环境无 navigator.clipboard——optional chain 静默降级。
    void navigator.clipboard?.writeText(nodeId);
  };

  // ── 右键入口（SP-1/SP-3）：stopPropagation 防冒泡到 grid 空白菜单 + 防浏览器默认。──
  const openSceneMenu = (nodeId: string, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ kind: 'scene', nodeId, x: e.clientX, y: e.clientY });
  };
  const openLineMenu = (lineId: string, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ kind: 'line', lineId, x: e.clientX, y: e.clientY });
  };
  /** 列头/格上的右键菜单。colValue = 章 index（待编排列无菜单入口——不可建场景）。 */
  const openColumnMenu = (colValue: number, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ kind: 'column', colValue, x: e.clientX, y: e.clientY });
  };
  // 空白右键（E2 取证整改「canvas 内任意空白 contextmenu 必有菜单」）：光标 x 经
  // 实测列宽查表反推章 index（colIndexAtX 二分）。getBoundingClientRect 已含滚动位
  // 移与 zoom——屏 px ÷ canvasZoom 归一到自然量纲再进查表（CR 组 5 惯例）。
  //
  // R8/R11 失效根因修复：旧版两道静默 return（e.target 守卫把**每个格栈内部**都挡成
  // 死区——栈包裹层恒渲染，真实光标几乎永远踩不到裸网格面；gap/pending 又直接拒绝）
  // 叠出「右键偶发零响应」。现改为：内层语义件（卡/线标签/列头）自带 stopPropagation
  // 不会被穿透；其余一切空白（含格栈间隙、gap 轨、待编排带）一律弹菜单——gap/pending
  // 的「在此章新建」项**置灰**而非消失（E2 整改方向：「非法目标项置灰而非消失」，
  // 写通道不承诺不可兑现的归章）。
  const openBlankMenu = (e: MouseEvent<HTMLElement>) => {
    if (chapterTrackCount === 0 || e.defaultPrevented) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const zoomSafe = canvasZoom > 0 ? canvasZoom : 1;
    const local = (e.clientX - rect.left) / zoomSafe - TIMELINE_GEOMETRY.laneLabelWidth;
    // 首列左侧（local<0：泳道标签带/角格——CR3 edge）不锚菜单：colIndexAtX 的二分
    // 会钳回章 0，在标签带右键弹出「在第 1 章新建」是错位承诺。早退交还浏览器默认
    // （preventDefault 移到判定后——无菜单时不吞原生菜单）。
    if (local < 0) return;
    e.preventDefault();
    e.stopPropagation();
    const idx = colIndexAtX(effectiveColOffsets, local);
    setMenu({ kind: 'column', colValue: idx, x: e.clientX, y: e.clientY });
  };

  // ── 菜单 items 构造（i18n 标签；动作 = ops 写通道）──
  const buildMenuItems = (m: CtxMenuState): ContextMenuItem[] => {
    if (m.kind === 'scene') {
      const node = sceneGraph?.nodes.find((n) => n.id === m.nodeId);
      if (!node) return [];
      const edgeCount = sceneGraph ? edgesTouchingNode(sceneGraph, node.id).length : 0;
      return [
        {
          kind: 'action',
          key: 'rename',
          label: t('structure.ctx.rename'),
          onPick: () => {
            setSelectedNodeId(node.id);
            setDrawerTitleFocus(true);
          },
        },
        { kind: 'separator', key: 'sep-role' },
        ...(['normal', 'core-anchor', 'secondary-anchor', 'fork-point'] as const).map((role) => ({
          kind: 'action' as const,
          key: `role-${role}`,
          label: t('structure.ctx.setRole', { role: t(ROLE_LABEL_KEYS[role]) }),
          // CR-11 no-op 写守卫：同值直选不写（免版本 bump + undo 入栈 + source 翻转）。
          onPick: () => {
            if (node.role !== role)
              applyActions([{ op: 'update_scene', scene: { id: node.id, role } }]);
          },
        })),
        { kind: 'separator', key: 'sep-utils' },
        {
          kind: 'action',
          key: 'copy-id',
          label: t('structure.ctx.copyId'),
          onPick: () => copyNodeId(node.id),
        },
        {
          kind: 'action',
          key: 'delete',
          danger: true,
          label: t('structure.ctx.deleteScene'),
          hint: edgeCount > 0 ? t('structure.ctx.deleteSceneHint', { n: edgeCount }) : undefined,
          onPick: () => setDeleteTarget({ kind: 'scene', nodeId: node.id }),
        },
      ];
    }
    if (m.kind === 'line') {
      const line = sceneGraph?.lines.find((l) => l.id === m.lineId);
      if (!line) return [];
      const sceneCount = sceneGraph ? countScenesOnLine(sceneGraph, line.id) : 0;
      return [
        {
          kind: 'action',
          key: 'rename',
          label: t('structure.ctx.renameLine'),
          onPick: () => setEditingLineId(line.id),
        },
        {
          kind: 'action',
          key: 'edit-family',
          label: t('structure.ctx.editLineFamily'),
          onPick: () => setEditingFamilyLineId(line.id),
        },
        { kind: 'separator', key: 'sep-topo' },
        ...LINE_TOPOLOGY_ROLES.map((role) => ({
          kind: 'action' as const,
          key: `topology-${role}`,
          label: t('structure.ctx.setTopology', { role: t(`structure.lineTopology.${role}`) }),
          // CR-11 no-op 写守卫：同值直选不写。
          onPick: () => {
            if (line.topology_role !== role) {
              applyActions([{ op: 'update_line', line: { id: line.id, topology_role: role } }]);
            }
          },
        })),
        { kind: 'separator', key: 'sep-disp' },
        ...LINE_DISPLACEMENTS.map((d) => ({
          kind: 'action' as const,
          key: `disp-${d}`,
          label: t('structure.ctx.setDisplacement', { d: t(`structure.lineDisplacement.${d}`) }),
          // CR-11 no-op 写守卫：同值直选不写。
          onPick: () => {
            if ((line.displacement ?? 'none') !== d) {
              applyActions([{ op: 'update_line', line: { id: line.id, displacement: d } }]);
            }
          },
        })),
        { kind: 'separator', key: 'sep-vis' },
        {
          kind: 'action',
          key: 'vis-open',
          label: t('structure.ctx.setVisibilityOpen'),
          onPick: () =>
            applyActions([
              { op: 'update_line', line: { id: line.id, visibility: { status: 'open' } } },
            ]),
        },
        {
          kind: 'action',
          key: 'vis-hidden',
          label: t('structure.ctx.setVisibilityHidden'),
          onPick: () => {
            setVisibilityTarget('');
            setMenu({ kind: 'line-visibility', lineId: line.id, x: m.x, y: m.y });
          },
        },
        { kind: 'separator', key: 'sep-del' },
        {
          kind: 'action',
          key: 'delete',
          danger: true,
          label: t('structure.ctx.deleteLine'),
          hint: sceneCount > 0 ? t('structure.ctx.deleteLineHint', { m: sceneCount }) : undefined,
          onPick: () => setDeleteTarget({ kind: 'line', lineId: line.id }),
        },
      ];
    }
    // column：在此章新建场景 + 在左侧插入新章（R11 批3；章轴语义——章号人读 =
    // index+1）。gap 章 / 待编排带命中时两项**置灰**（R8：非法目标项置灰而非菜单
    // 消失；写通道不写不可兑现的归章——插入锚定真实列头，gap/pending 无「左侧」语义）。
    if (m.kind === 'column') {
      const droppableCol = episodeIndexSet.has(m.colValue);
      return [
        {
          kind: 'action',
          key: 'add-scene',
          label: droppableCol
            ? t('structure.ctx.addSceneAt', { col: m.colValue + 1 })
            : t('structure.ctx.addSceneBlocked'),
          disabled: !droppableCol,
          onPick: () => {
            if (droppableCol) addSceneAtColumn(m.colValue);
          },
        },
        {
          kind: 'action',
          key: 'insert-chapter',
          label: droppableCol
            ? t('structure.ctx.insertChapterLeft', { n: m.colValue + 1 })
            : t('structure.ctx.insertChapterBlocked'),
          disabled: !droppableCol,
          onPick: () => {
            if (droppableCol) insertChapterAt(m.colValue);
          },
        },
      ];
    }
    return [];
  };

  // ── 删除确认文案（数据实：投影器不级联 → action 数组补齐——「断开/移除归属」即最终行为）──
  const deleteDesc = (() => {
    if (!deleteTarget || !sceneGraph) return '';
    if (deleteTarget.kind === 'scene') {
      const n = edgesTouchingNode(sceneGraph, deleteTarget.nodeId).length;
      return n > 0
        ? t('structure.ctx.deleteSceneConfirm', { n })
        : t('structure.ctx.deleteSceneConfirmPlain');
    }
    const m = countScenesOnLine(sceneGraph, deleteTarget.lineId);
    return m > 0
      ? t('structure.ctx.deleteLineConfirm', { m })
      : t('structure.ctx.deleteLineConfirmPlain');
  })();

  const confirmDelete = async () => {
    if (!deleteTarget || !sceneGraph) {
      setDeleteTarget(null);
      return;
    }
    const scope = useAppStore.getState().sceneGraphEpoch;
    if (deleteTarget.kind === 'scene') {
      if (
        !(await applyActions(buildRemoveSceneActions(sceneGraph, deleteTarget.nodeId))) ||
        useAppStore.getState().sceneGraphEpoch !== scope
      )
        return;
      if (useAppStore.getState().selectedNodeId === deleteTarget.nodeId) setSelectedNodeId(null);
    } else {
      if (
        !(await applyActions(buildRemoveLineActions(sceneGraph, deleteTarget.lineId))) ||
        useAppStore.getState().sceneGraphEpoch !== scope
      )
        return;
      if (useAppStore.getState().focusedLineId === deleteTarget.lineId) setFocusedLineId(null);
      if (useAppStore.getState().editingLineId === deleteTarget.lineId) setEditingLineId(null);
    }
    setDeleteTarget((current) => (current === deleteTarget ? null : current));
  };

  // ── validation issues → per-target lookup (Phase D-overlay D4 + Wave 8A twist fairness) ──
  // Toggle off → memo 返回空查表，每张卡/每条边零徽标。整体开关的单闸。
  const issueLookup = useMemo(() => {
    if (!sceneGraph || !overlayToggles.validation) {
      return { node: new Map(), edge: new Map(), line: new Map() };
    }
    const baseIssues = validateSceneGraph(sceneGraph);
    const twistIssues = buildTwistFairnessIssues({
      sceneGraph,
      rawEpisodes: selected.rawEpisodes,
      rawOutline: selected.rawOutline,
      rawAssetCards: selected.rawAssetCards,
      rawPromiseRegistry: selected.rawPromiseRegistry,
    });
    return indexIssuesByTarget([...baseIssues, ...twistIssues]);
  }, [
    sceneGraph,
    overlayToggles.validation,
    selected.rawEpisodes,
    selected.rawOutline,
    selected.rawAssetCards,
    selected.rawPromiseRegistry,
  ]);

  // ── dogfood R2 批次 B（SP-4/SP-5）：曲线叠层 + 卷带数据归一 ──
  // safeParse 静默降级（残缺数据 → undefined → 对应叠层不渲染），同 issueLookup
  // 的「toggle 即总闸」模式。
  const emotionCurve = useMemo(
    () => resolveEmotionCurve(selected.rawEmotionCurve),
    [selected.rawEmotionCurve],
  );
  const pacingCurve = useMemo(
    () => resolvePacingCurve(selected.rawPacingCurve),
    [selected.rawPacingCurve],
  );
  // （叠层开关的曲线数据可得性判断随 F6 工具栏迁移至 StructureToolbar——数据
  // 解析单源 resolveEmotionCurve/resolvePacingCurve 共用，本组件只按 toggle 门控
  // 消费曲线本体。）
  // outline（store key 'outline' → 文档键 outline_v2）：只取 phases（卷带需要
  // 卷名 + tie-break 序）。无 outline / 无 phases → 不渲染卷带（整条灰带是噪音）。
  const outlinePhases = useMemo<OutlinePhase[]>(() => {
    const parsed = outlineV2Schema.safeParse(selected.rawOutline);
    return parsed.success ? parsed.data.phases : [];
  }, [selected.rawOutline]);

  // ── dogfood R2 #80：卷带切集映射——章轴权威源 = episode.phase_ref（批 3/7 换轴
  // 后本面板列轴即章轴，与工作台/minimap 同一映射，subgrid 锁步下两区卷带不再有
  // 第二种口径）。旧伪 cell 投币推导随之退役（deriveVolumeBands 保留给 storyTime
  // 轴）。无 phases → 不渲染卷带（整条灰带是噪音——口径不变）。
  const volumeBands = useMemo(
    () =>
      outlinePhases.length === 0
        ? []
        : volumeBandsFromEpisodes(selected.rawEpisodes ?? [], outlinePhases),
    [selected.rawEpisodes, outlinePhases],
  );

  const resolvedEmotions = useMemo(() => {
    // 08-26 批 2 + Wave 8 P0-10b：情绪底条支持 scene / episode / chapter / act 全粒度
    // 投影（toggle 即总闸：关 → undefined → 卡与列头均不渲染）。
    if (!overlayToggles.emotion || !emotionCurve) return undefined;
    return resolveEmotionPointsForTimeline(
      emotionCurve,
      sceneGraph?.nodes,
      selected.rawEpisodes,
      outlinePhases,
    );
  }, [
    overlayToggles.emotion,
    emotionCurve,
    sceneGraph?.nodes,
    selected.rawEpisodes,
    outlinePhases,
  ]);
  const emotionByNode = resolvedEmotions?.byNode;
  const emotionByChapter = resolvedEmotions?.byChapter;

  const intensityByNode = useMemo(() => {
    if (!overlayToggles.pacing || !pacingCurve) return undefined;
    const m = new Map<string, number>();
    for (const p of pacingCurve.points) m.set(p.refId, p.intensity);
    return m;
  }, [overlayToggles.pacing, pacingCurve]);

  // Story 3.3 线 A：从 chat「在时间线修复」跳转定位——focusIssueTargets 非空时，聚焦首个 target
  // （node→selectedNodeId / line→focusedLineId，复用既有高亮机制）+ 确保 validation overlay 开启（让
  // issue badge 可见）。定位后清空 focusIssueTargets（一次性，非持续聚焦）。
  // dogfood R2 批次 D2：命中 node/line 时 scrollIntoView(nearest)。jsdom 下 setup.ts
  // stub 为 no-op（测试以 spy 断言）。
  useEffect(() => {
    if (!focusIssueTargets || focusIssueTargets.length === 0) return;
    if (!overlayToggles.validation) {
      setOverlayToggles({ validation: true });
    }
    const firstNode = focusIssueTargets.find((tgt) => tgt.kind === 'node');
    const firstLine = focusIssueTargets.find((tgt) => tgt.kind === 'line');
    // W6：滚动平滑（减少动态下即时）+ 目标闪一次高亮环；命中解析不变。
    // W10（design §15.4）：目标在收起的因果区里 → 先展开该区，下一帧再滚动。
    const reveal = (el: Element) => {
      el.scrollIntoView?.({
        block: 'nearest',
        inline: 'nearest',
        behavior: locateScrollBehavior(),
      });
      flashSceneElement(el, 'locate');
    };
    if (firstNode) {
      setSelectedNodeId(firstNode.id);
      revealStructureTarget(
        rootRef.current?.querySelector(`[data-node-id="${firstNode.id}"]`),
        reveal,
      );
    } else if (firstLine) {
      setFocusedLineId(firstLine.id);
      revealStructureTarget(
        rootRef.current?.querySelector(`[data-lane-id="${firstLine.id}"]`),
        reveal,
      );
    }
    // edge target：无独立聚焦态，仅靠 overlay badge 可见（已上方确保开）。
    setFocusIssueTargets(null);
  }, [
    focusIssueTargets,
    overlayToggles.validation,
    setOverlayToggles,
    setSelectedNodeId,
    setFocusedLineId,
    setFocusIssueTargets,
  ]);

  const lineById = useMemo(() => {
    const m = new Map<string, SceneLine>();
    sceneGraph?.lines.forEach((l) => m.set(l.id, l));
    return m;
  }, [sceneGraph?.lines]);

  // ── group cards by grid position (lineId, colValue) for the stack render ──
  // （derived buckets 已按故事时序排序 + 顺序 subIndex——渲染直接平铺数组即可。）
  const cellStacks = causalSlots;
  /** 待编排哨兵桶键（与派生单源同形：`${lineId}|${PENDING_COLUMN_SENTINEL}`）。 */
  const pendingBucketKey = (lineId: string) => `${lineId}|${PENDING_COLUMN_SENTINEL}`;

  // 节奏叠层的卡盒集合（已编排 + 待编排镜像；CR 组 3a：大数组 memo 化，不再每次
  // 渲染重展开。CR 组 2a parity：待编排卡此前缺席热度条——情绪条却显示的不对称）。
  const pacingCells = useMemo<CausalCardData[]>(
    () => [...cellStacks.values(), ...causalPending.values()].flat(),
    [cellStacks, causalPending],
  );

  const stackSizeAt = (lineId: string, colValue: number): number =>
    cellStacks.get(`${lineId}|${colValue}`)?.length ??
    causalPending.get(pendingBucketKey(lineId))?.length ??
    1;

  // ── 泳道场景数（已编排 + 待编排——与工作台泳道同口径，P3 一致性对拍锚）。──
  const sceneCountByLine = useMemo(() => {
    const m = new Map<string, number>();
    for (const arr of cellStacks.values())
      for (const c of arr) m.set(c.lineId, (m.get(c.lineId) ?? 0) + 1);
    for (const arr of causalPending.values())
      for (const c of arr) m.set(c.lineId, (m.get(c.lineId) ?? 0) + 1);
    return m;
  }, [cellStacks, causalPending]);

  // ── Wave 8A 五族 22 子型正交分析与分组泳道 ──
  const parsedOutlineObj = useMemo(() => {
    const p = outlineV2Schema.safeParse(selected.rawOutline);
    return p.success ? p.data : undefined;
  }, [selected.rawOutline]);
  const storyUnits = useMemo(
    () => (parsedOutlineObj ? collectAllStoryUnits(parsedOutlineObj) : []),
    [parsedOutlineObj],
  );
  const structureStrictness = useMemo(() => {
    const p = creativeBriefSchema.safeParse(selected.rawCreativeBrief);
    return p.success ? p.data.structure_strictness : undefined;
  }, [selected.rawCreativeBrief]);
  const fiveFamilyAnalysis = useMemo(() => {
    if (!sceneGraph) return null;
    return analyzeFiveFamilyPlotLines({
      graph: sceneGraph,
      episodes: selected.rawEpisodes ?? [],
      outline: parsedOutlineObj,
      structureStrictness,
    });
  }, [sceneGraph, selected.rawEpisodes, parsedOutlineObj, structureStrictness]);

  const fiveFamilyGroups = useMemo<FiveFamilyRowGroup[]>(
    () =>
      lineGroupingMode === 'five-families'
        ? groupRowsByFiveFamilies(rows, lineById, fiveFamilyAnalysis, sceneCountByLine)
        : [],
    [lineGroupingMode, rows, lineById, fiveFamilyAnalysis, sceneCountByLine],
  );

  type RenderedGridRow =
    | { kind: 'family'; family: FiveFamilyLineBucket; group: FiveFamilyRowGroup }
    | { kind: 'lane'; row: WorkbenchRow; laneOrderIndex: number };

  const renderedGridRows = useMemo<RenderedGridRow[]>(() => {
    if (lineGroupingMode !== 'five-families') {
      return rows.map((row, idx) => ({ kind: 'lane', row, laneOrderIndex: idx }));
    }
    const out: RenderedGridRow[] = [];
    let laneIdx = 0;
    for (const group of fiveFamilyGroups) {
      out.push({ kind: 'family', family: group.family, group });
      if (!collapsedFamilies[group.family]) {
        for (const row of group.rows) {
          out.push({ kind: 'lane', row, laneOrderIndex: laneIdx++ });
        }
      }
    }
    return out;
  }, [lineGroupingMode, rows, fiveFamilyGroups, collapsedFamilies]);

  // ── index maps: row/col positions + line attrs ──
  const rowIndex = useMemo(() => {
    const m = new Map<string, number>();
    renderedGridRows.forEach((item, i) => {
      if (item.kind === 'lane') m.set(item.row.lineId, i);
    });
    return m;
  }, [renderedGridRows]);

  // 章轴 colIndex（批 7）：稠密轨道 identity（含 gap——chapterTrackCount 覆盖）+
  // 待编排哨兵 → 末位轨道 index。
  const colIndex = useMemo(() => {
    const m = new Map<number, number>();
    for (let c = 0; c < chapterTrackCount; c++) m.set(c, c);
    m.set(PENDING_COLUMN_SENTINEL, chapterTrackCount);
    return m;
  }, [chapterTrackCount]);

  // ── 行高实测（批 2 方案沿用）：gridTemplateRows auto + 查表回退 rowHeight。 ──
  const FAMILY_HEADER_NOMINAL_HEIGHT = 28;
  const gridRef = useRef<HTMLDivElement>(null);
  const rowMeasureKey = useMemo(
    () =>
      [
        lineGroupingMode,
        renderedGridRows
          .map((item) =>
            item.kind === 'family'
              ? `F:${item.family}:${collapsedFamilies[item.family] ? 1 : 0}`
              : `L:${item.row.lineId}`,
          )
          .join(','),
      ].join('|'),
    [lineGroupingMode, renderedGridRows, collapsedFamilies],
  );
  const { rowHeights } = useGridGeometry(
    gridRef,
    renderedGridRows.length,
    '[data-grid-row]',
    rowMeasureKey,
  );
  const effectiveRowHeights = useMemo(
    () =>
      rowHeights.map((h, i) => {
        if (h > 0) return h;
        return renderedGridRows[i]?.kind === 'family'
          ? FAMILY_HEADER_NOMINAL_HEIGHT
          : TIMELINE_GEOMETRY.rowHeight;
      }),
    [rowHeights, renderedGridRows],
  );
  const rowOffsets = useMemo(() => computeRowOffsets(effectiveRowHeights), [effectiveRowHeights]);

  // ── 列宽实测（批 7）：章轴自适应 → 按 data-grid-col 标记索引回填；jsdom 全 0
  //    → 名义表兜底（nominalChapterWidths——真实模板逐列镜像）。 ├──
  const gridColumnCount = chapterTrackCount + 1; // + 待编排虚拟列
  // W10（design §15.5）：待编排列当前宽（全书零待编排收窄）——与宿主模板同一判据，
  // 名义回退表末项随之同步（EdgeLayer/PacingOverlay x 查表不漂）。
  const pendingSceneCount = pendingSceneCountOf(layout);
  const pendingNarrow = pendingSceneCount === 0;
  const pendingWidth = pendingColumnWidthFor(pendingSceneCount);
  const { colWidths } = useGridColumnWidths(gridRef, gridColumnCount);
  // every（CR 组 2a）：部分列实测为 0 时不能拿「有值」当真——零宽列会折叠错位，
  // 全列就绪才采实测，否则整表回退名义。
  const effectiveColWidths = useMemo(
    () =>
      colWidths.length > 0 && colWidths.every((w) => w > 0)
        ? colWidths
        : nominalChapterWidths(chapterTrackCount, pendingWidth),
    [colWidths, chapterTrackCount, pendingWidth],
  );
  const effectiveColOffsets = useMemo(
    () => computeColOffsets(effectiveColWidths),
    [effectiveColWidths],
  );

  // ── CR 组1 #119（裁决 1A）：cell-stack 实测纵带（边锚点 y 分位 / 节奏细条贴真
  //    实卡缘的数据源）+ 行实测纵带（五族模式含族头行时与 stackBands 同坐标零漂移）。 ──
  const [stackBands, setStackBands] = useState<StackBandTable>(() => new Map());
  const [measuredRowBands, setMeasuredRowBands] = useState<ReadonlyMap<number, MeasuredCardBand>>(
    () => new Map(),
  );
  const [measuredGridHeight, setMeasuredGridHeight] = useState<number>(0);
  const bandMeasureKey = useMemo(
    () =>
      [
        renderedGridRows.length,
        rowMeasureKey,
        chapterTrackCount,
        canvasZoom,
        pacingCells.map((c) => `${c.nodeId}@${c.lineId}@${c.colValue}@${c.subIndex}`).join(','),
        effectiveRowHeights.join(','),
        effectiveColWidths.join(','),
      ].join('|'),
    [
      renderedGridRows.length,
      rowMeasureKey,
      chapterTrackCount,
      canvasZoom,
      pacingCells,
      effectiveRowHeights,
      effectiveColWidths,
    ],
  );
  useLayoutEffect(() => {
    const gridEl = gridRef.current;
    const next = collectStackBands(gridEl, canvasZoom);
    // 恒等表保持引用稳定（换新 Map 会白白多一轮渲染）。
    setStackBands((prev) => (stackBandsEqual(prev, next) ? prev : next));

    const nextRows = new Map<number, MeasuredCardBand>();
    let nextGridH = 0;
    if (gridEl && typeof gridEl.querySelectorAll === 'function') {
      const zoom = Number.isFinite(canvasZoom) && canvasZoom > 0 ? canvasZoom : 1;
      const base = gridEl.getBoundingClientRect();
      if (base.width > 0 && base.height > 0) {
        nextGridH = base.height / zoom;
        for (const el of Array.from(gridEl.querySelectorAll<HTMLElement>('[data-grid-row]'))) {
          const idxRaw = el.getAttribute('data-grid-row');
          if (idxRaw === null || idxRaw === '') continue;
          const idx = Number(idxRaw);
          if (!Number.isInteger(idx) || idx < 0) continue;
          const r = el.getBoundingClientRect();
          if (r.height > 0) {
            nextRows.set(idx, {
              top: (r.top - base.top) / zoom,
              height: r.height / zoom,
            });
          }
        }
      }
    }
    setMeasuredRowBands((prev) => {
      if (prev.size !== nextRows.size) return nextRows;
      for (const [k, v] of nextRows) {
        const old = prev.get(k);
        if (!old || old.top !== v.top || old.height !== v.height) return nextRows;
      }
      return prev;
    });
    setMeasuredGridHeight((prev) => (Math.abs(prev - nextGridH) < 0.5 ? prev : nextGridH));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 触发键为几何签名，处理体内现读最新 refs
  }, [bandMeasureKey]);

  // ── resolve edges to pixel coords (skip any endpoint whose line/col vanished) ──
  // 批 7：x 查表（colOffsets——章列自适应）、y 查表（rowOffsets）；线色 = from 端线相。
  // CR 组1 #123：查表越界（右缘缺项）返回 null——与悬空边同策略整边跳过，不再
  // 合成 0 尺寸假出点。CR 组1 #119：stackBands 有效时 y 取真实卡带垂直中心。
  const resolvedEdges = useMemo<ResolvedEdge[]>(() => {
    const resolve = (ep: {
      lineId: string;
      colValue: number;
      subIndex: number;
    }): PixelPoint | null => {
      const rIdx = rowIndex.get(ep.lineId);
      const cIdx = colIndex.get(ep.colValue);
      if (rIdx === undefined || cIdx === undefined) return null;
      return resolveEndpointPixel(
        ep,
        {
          rowIndex: rIdx,
          colIndex: cIdx,
          stackSize: stackSizeAt(ep.lineId, ep.colValue),
          rowOffsets,
          colOffsets: effectiveColOffsets,
        },
        stackBands,
      );
    };
    const out: ResolvedEdge[] = [];
    for (const edge of edges) {
      // T7（发现批4·深夜二轮视觉终审）：任一端点为待编排场景（哨兵列）的因果边
      // **零渲染**——T4「指向待编排列的线无论如何都不显示」的用户拍板对锚弧族的
      // 延伸（真机坐标换算证实 T4 后残留线＝汇入待编排列的弧族；关联线族已滤零，
      // 剩余汇入者即因果边）。无选中豁免——选中态救不出 pending 方向的线。数据面
      // （layout.edges）不动：渲染滤除不影响派生/校验（dangling-edge-endpoint 只旗
      // 「端点节点不存在」，pending 场景节点在场，无角标随边消失）。
      if (
        edge.from.colValue === PENDING_COLUMN_SENTINEL ||
        edge.to.colValue === PENDING_COLUMN_SENTINEL
      ) {
        continue;
      }
      const from = resolve(edge.from);
      const to = resolve(edge.to);
      if (!from || !to) continue; // dangling endpoint → skip (validateSceneGraph flags it)
      out.push({
        edgeId: edge.edgeId,
        type: edge.type,
        from,
        to,
        lineId: edge.from.lineId,
        hueIndex: lineHueIndex(edge.from.lineId),
        // #75/W3 收口：目标线色相——异线因果边（红卡↔绿卡）喂给 EdgeLayer 的
        // resolveAssocPaint 渐变轴；同线时与 hueIndex 相等→纯色零开销退化。
        toHueIndex: lineHueIndex(edge.to.lineId),
      });
    }
    return out;
  }, [
    edges,
    rowIndex,
    colIndex,
    cellStacks,
    causalPending,
    rowOffsets,
    effectiveColOffsets,
    stackBands,
  ]);

  // Wave 8A 前提线供能有向连线（仅勾选 supplyEdges 或悬停/聚焦/选中关联泳道或目标节点时显示）
  const selectedNodeLineIds = useMemo(() => {
    const s = new Set<string>();
    if (!selectedNodeId || !sceneGraph) return s;
    const node = sceneGraph.nodes.find((n) => n.id === selectedNodeId);
    for (const tag of node?.lineTags ?? []) s.add(tag);
    return s;
  }, [selectedNodeId, sceneGraph]);

  const allSupplyEdges = useMemo(() => {
    if (!sceneGraph) return [];
    return resolveSupplyEdges({
      graph: sceneGraph,
      layout,
      analysis: fiveFamilyAnalysis,
      episodes: selected.rawEpisodes ?? [],
      units: storyUnits,
      rowIndex,
      colIndex,
      rowOffsets,
      colOffsets: effectiveColOffsets,
      stackBands,
      measuredRowBands,
      stackSizeAt,
    });
  }, [
    sceneGraph,
    layout,
    fiveFamilyAnalysis,
    selected.rawEpisodes,
    storyUnits,
    rowIndex,
    colIndex,
    rowOffsets,
    effectiveColOffsets,
    stackBands,
    measuredRowBands,
  ]);

  // ── 大矩阵二维视口虚拟化（>32 章横向列裁剪 + >24 行纵向行裁剪；小书与 jsdom 全量渲染零回归）──
  const VIRTUAL_COL_THRESHOLD = 32;
  const VIRTUAL_ROW_THRESHOLD = 24;
  const OVERSCAN_COLS = 6;
  const OVERSCAN_ROWS = 4;

  const pinnedColIndices = useMemo(() => {
    const pinned = new Set<number>();
    if (focusedChapter !== null && focusedChapter >= 0 && focusedChapter < chapterTrackCount) {
      pinned.add(focusedChapter);
    }
    if (structureChapterFocus) {
      const from = Math.max(0, Math.min(chapterTrackCount - 1, structureChapterFocus.chapterFrom));
      const to = Math.max(0, Math.min(chapterTrackCount - 1, structureChapterFocus.chapterTo));
      if (from <= to) {
        pinned.add(from);
        pinned.add(to);
      }
    }
    if (selectedNodeId && sceneGraph) {
      const node = sceneGraph.nodes.find((n) => n.id === selectedNodeId);
      const ch = node?.presentationOrder?.chapter;
      if (typeof ch === 'number' && ch >= 0 && ch < chapterTrackCount) pinned.add(ch);
    }
    if (highlightNodeIds.length > 0 && sceneGraph) {
      const hlSet = new Set(highlightNodeIds);
      for (const node of sceneGraph.nodes) {
        if (hlSet.has(node.id)) {
          const ch = node.presentationOrder?.chapter;
          if (typeof ch === 'number' && ch >= 0 && ch < chapterTrackCount) pinned.add(ch);
        }
      }
    }
    return pinned;
  }, [
    focusedChapter,
    structureChapterFocus,
    selectedNodeId,
    highlightNodeIds,
    sceneGraph,
    chapterTrackCount,
  ]);

  const visibleColRange = useMemo<{
    indices: number[] | null;
    pixelLeft: number;
    pixelRight: number;
  }>(() => {
    if (chapterTrackCount <= VIRTUAL_COL_THRESHOLD || viewportWindow.clientWidth <= 0) {
      return { indices: null, pixelLeft: -Infinity, pixelRight: Infinity };
    }
    const zoom = Number.isFinite(canvasZoom) && canvasZoom > 0 ? canvasZoom : 1;
    const contentLeft = Math.max(
      0,
      viewportWindow.scrollLeft / zoom - TIMELINE_GEOMETRY.laneLabelWidth,
    );
    const contentRight =
      (viewportWindow.scrollLeft + viewportWindow.clientWidth) / zoom -
      TIMELINE_GEOMETRY.laneLabelWidth;

    let start = 0;
    while (start < chapterTrackCount && (effectiveColOffsets[start + 1] ?? 0) < contentLeft) {
      start += 1;
    }
    let end = start;
    while (end < chapterTrackCount && (effectiveColOffsets[end] ?? 0) <= contentRight) {
      end += 1;
    }
    const clampedStart = Math.max(0, start - OVERSCAN_COLS);
    const clampedEnd = Math.min(chapterTrackCount - 1, Math.max(clampedStart, end + OVERSCAN_COLS));

    const outSet = new Set<number>();
    for (let c = clampedStart; c <= clampedEnd; c++) outSet.add(c);
    for (const c of pinnedColIndices) outSet.add(c);
    const indices = [...outSet].sort((a, b) => a - b);
    const pixelLeft =
      TIMELINE_GEOMETRY.laneLabelWidth + (effectiveColOffsets[clampedStart] ?? 0) - 240;
    const pixelRight =
      TIMELINE_GEOMETRY.laneLabelWidth +
      (effectiveColOffsets[clampedEnd + 1] ?? effectiveColOffsets[chapterTrackCount] ?? 0) +
      240;
    return { indices, pixelLeft, pixelRight };
  }, [
    chapterTrackCount,
    viewportWindow.clientWidth,
    viewportWindow.scrollLeft,
    canvasZoom,
    effectiveColOffsets,
    pinnedColIndices,
  ]);

  const visibleRowIndices = useMemo<ReadonlySet<number> | null>(() => {
    if (renderedGridRows.length <= VIRTUAL_ROW_THRESHOLD || viewportWindow.clientHeight <= 0) {
      return null;
    }
    const zoom = Number.isFinite(canvasZoom) && canvasZoom > 0 ? canvasZoom : 1;
    const viewTop = Math.max(0, viewportWindow.scrollTop / zoom - TIMELINE_GEOMETRY.headerHeight);
    const viewBottom = (viewportWindow.scrollTop + viewportWindow.clientHeight) / zoom;

    let start = 0;
    while (start < renderedGridRows.length && (rowOffsets[start + 1] ?? Infinity) < viewTop) {
      start += 1;
    }
    let end = start;
    while (end < renderedGridRows.length && (rowOffsets[end] ?? 0) <= viewBottom) {
      end += 1;
    }
    const clampedStart = Math.max(0, start - OVERSCAN_ROWS);
    const clampedEnd = Math.min(
      renderedGridRows.length - 1,
      Math.max(clampedStart, end + OVERSCAN_ROWS),
    );

    const visible = new Set<number>();
    for (let i = clampedStart; i <= clampedEnd; i++) visible.add(i);
    renderedGridRows.forEach((entry, i) => {
      if (entry.kind === 'family') {
        visible.add(i);
        return;
      }
      const id = entry.row.lineId;
      if (id === focusedLineId || id === editingLineId || selectedNodeLineIds.has(id)) {
        visible.add(i);
      }
    });
    return visible;
  }, [
    renderedGridRows,
    viewportWindow.clientHeight,
    viewportWindow.scrollTop,
    canvasZoom,
    rowOffsets,
    focusedLineId,
    editingLineId,
    selectedNodeLineIds,
  ]);

  const visibleResolvedEdges = useMemo(() => {
    if (visibleColRange.indices === null) return resolvedEdges;
    return resolvedEdges.filter((edge) => {
      const minX = Math.min(edge.from.x, edge.to.x);
      const maxX = Math.max(edge.from.x, edge.to.x);
      return maxX >= visibleColRange.pixelLeft && minX <= visibleColRange.pixelRight;
    });
  }, [resolvedEdges, visibleColRange]);

  const { headerHeight } = TIMELINE_GEOMETRY;
  // 行高自适应：体高 = 实测网格总高与表头+行高累计之较大者（五族含族头行不裁底）。
  const computedGridHeight =
    headerHeight +
    (rowOffsets[renderedGridRows.length] ?? renderedGridRows.length * TIMELINE_GEOMETRY.rowHeight);
  const gridHeight = Math.max(computedGridHeight, measuredGridHeight);
  // SVG 坐标空间总宽 = laneLabel 基准 + 列偏移终点（与端点 x 数学同一基准——svg
  // viewBox 与坐标 1:1，EdgeLayer 定位不漂）。
  const gridWidth = TIMELINE_GEOMETRY.laneLabelWidth + (effectiveColOffsets[gridColumnCount] ?? 0);

  // 行模板：表头 + 泳道 auto（纵向虚拟化未挂载行锁定缓存像素高以防滚动条跳动）。
  const laneRowsTemplate =
    renderedGridRows.length === 0
      ? ''
      : visibleRowIndices === null
        ? ` repeat(${renderedGridRows.length}, auto)`
        : ` ${renderedGridRows
            .map((_, i) =>
              visibleRowIndices.has(i)
                ? 'auto'
                : `${effectiveRowHeights[i] ?? TIMELINE_GEOMETRY.rowHeight}px`,
            )
            .join(' ')}`;
  const gridTemplateRows = `${headerHeight}px${laneRowsTemplate}`;
  // 待编排虚拟列的 grid column 号（1-based；章轨道之后）。
  const pendingColumn = chapterTrackCount + 2;

  const showDisplacement = overlayToggles.displacement;
  const showVisibility = overlayToggles.visibility;
  const editingFamilyLine = editingFamilyLineId
    ? (lineById.get(editingFamilyLineId) ?? null)
    : null;

  return (
    <div
      ref={rootRef}
      className="narrative-timeline narrative-timeline--causal"
      aria-label={t('structure.skeleton.causal')}
      onDragStartCapture={rememberDraggedCard}
      onDropCapture={flashLandedCard}
      onDragEndCapture={() => {
        landingRef.current = null;
      }}
    >
      {/* （原 Overlay toggle toolbar 已随 F6 迁移退役——开关在页级 StructureToolbar
          的「显示选项」菜单；见文件头 F6 注。） */}

      {/* 批 8（implement 8.7）：minimap 升格页级恒驻（StructurePage chrome 带位，
          sticky top+left 双轴）——原面板内占位行随之回收。本组件不再挂 minimap；
          其数据面在 StructurePage 走同一派生单源（deriveWorkbenchLayout）。 */}

      <div className="narrative-timeline-scroll">
        {/* SP-5 卷背景带第二表头行：批 7 起 subgrid 接轨宿主（CSS 类声明），组件
            只管 band 格跨列——与两区内网格同解一次轨道宽度。高度恒占最小 22px。 */}
        <VolumeBandStrip
          bands={volumeBands}
          phases={outlinePhases}
          unassignedText={t('structure.volumeBand.unassigned')}
          cornerLabel={t('structure.volumeBand.label')}
        />
        <div
          ref={gridRef}
          className={`narrative-timeline-grid${focusedLineId !== null ? ' narrative-timeline-grid--has-focus' : ''}`}
          style={{ gridTemplateColumns: 'subgrid', gridColumn: '1 / -1', gridTemplateRows }}
          onContextMenu={isSandboxShowcase ? blockSandboxContextMenu : openBlankMenu}
          onMouseOver={handleGridMouseOver}
          onMouseLeave={handleGridMouseLeave}
        >
          {/* Header row: corner + chapter rulers（实际存在的 episode——gapped index
              不造头，空轨诚实留白）。批 7：drop/menu/＋ 的列语义 = 章归属；
              data-grid-col 供列宽实测（按索引回填，gap 孔洞安全）。 */}
          <div
            className="narrative-timeline-corner"
            data-zone-header="causal"
            style={{ gridColumn: 1, gridRow: 1 }}
          >
            <span className="structure-zone-title">{t('structure.skeleton.causal')}</span>
          </div>
          {cols.map((col) => {
            const chapterEmotion = emotionByChapter?.get(col.index);
            const chapterTint = chapterEmotion ? deriveEmotionTint(chapterEmotion) : undefined;
            const inFocusRange =
              structureChapterFocus !== null &&
              col.index >= structureChapterFocus.chapterFrom &&
              col.index <= structureChapterFocus.chapterTo;
            return (
              <div
                key={`col-${col.index}`}
                className={`narrative-timeline-col-header narrative-timeline-drop-target${focusedChapter === col.index ? ' narrative-timeline-col-header--focused' : ''}${inFocusRange ? ' narrative-timeline-col-header--range-focused' : ''}`}
                style={{ gridColumn: col.index + 2, gridRow: 1 }}
                data-col-value={col.index}
                data-grid-col={col.index}
                data-drop-col={col.index}
                data-focus-range={inFocusRange ? 'true' : undefined}
                data-emo-polarity={chapterTint?.polarity}
                data-tour-target={col.index === 3 ? 'tour-structure-ch4-anchor' : undefined}
                title={col.title || undefined}
                onDragOver={isSandboxShowcase ? undefined : drag.onDragOver}
                onDrop={isSandboxShowcase ? undefined : drag.onDrop(col.index)}
                onContextMenu={
                  isSandboxShowcase ? blockSandboxContextMenu : (e) => openColumnMenu(col.index, e)
                }
              >
                <span className="narrative-timeline-col-value">
                  {t('structure.workbench.chapterColumn', { n: col.index + 1 })}
                </span>
                {chapterTint && (
                  <span
                    className={`emotion-chapter-bar emotion-chapter-bar--${chapterTint.tier} closure-structure-overlay-in`}
                    style={{ opacity: chapterTint.opacity }}
                    data-emo-chapter={col.index}
                    data-emo-polarity={chapterTint.polarity}
                    title={chapterTint.title}
                  />
                )}
                {!isSandboxShowcase && (
                  <button
                    type="button"
                    className="narrative-timeline-col-add"
                    data-action="add-scene"
                    onClick={() => addSceneAtColumn(col.index)}
                    aria-label={t('structure.ctx.addSceneAt', { col: col.index + 1 })}
                    title={t('structure.ctx.addSceneAt', { col: col.index + 1 })}
                  >
                    ＋
                  </button>
                )}
              </div>
            );
          })}
          {/* 待编排虚拟列头（dangling 镜像收纳——灰态；非 episode，纯渲染聚合）。
              无菜单/无 ＋（没有「在此新建场景」的章语义）。批 8（8.2）：挂
              structure-pin-right——页级横滚时恒驻视口右缘。 */}
          <div
            className={`narrative-timeline-col-header narrative-timeline-col-header--pending structure-pin-right${pendingNarrow ? ' structure-pending-header--narrow' : ''}`}
            style={{ gridColumn: pendingColumn, gridRow: 1 }}
            data-col-value="pending"
            data-grid-col={chapterTrackCount}
            data-pending-narrow={pendingNarrow ? 'true' : undefined}
            title={t(
              pendingNarrow
                ? 'structure.workbench.pendingEmptyHint'
                : 'structure.workbench.pendingHint',
            )}
          >
            {/* W10（design §15.5）：收窄态列头竖排「待编排」+ 计数 0（各泳道格仍是
                拖放目标——可把场景拖进来）。竖排块脱流（不撑高表头行）。 */}
            {pendingNarrow ? (
              <span className="structure-pending-vertical">
                <span className="narrative-timeline-col-value">
                  {t('structure.workbench.pendingColumn')}
                </span>
                <span className="structure-pending-count" data-pending-count={pendingSceneCount}>
                  {pendingSceneCount}
                </span>
              </span>
            ) : (
              <span className="narrative-timeline-col-value">
                {t('structure.workbench.pendingColumn')}
              </span>
            )}
          </div>

          {/* Lane rows (or collapsible five-family groups + lane rows) */}
          {renderedGridRows.map((entry, gridRowIdx) => {
            if (visibleRowIndices !== null && !visibleRowIndices.has(gridRowIdx)) {
              return null;
            }
            if (entry.kind === 'family') {
              const { family, group } = entry;
              const isCollapsed = Boolean(collapsedFamilies[family]);
              return (
                <Fragment key={`family-${family}`}>
                  <div
                    className={`narrative-timeline-family-header narrative-timeline-family-header--${family}`}
                    style={{ gridColumn: `1 / ${pendingColumn}`, gridRow: gridRowIdx + 2 }}
                    data-family-group={family}
                    data-family-collapsed={isCollapsed ? 'true' : 'false'}
                    data-grid-row={gridRowIdx}
                  >
                    <button
                      type="button"
                      className="narrative-timeline-family-toggle"
                      data-family-toggle={family}
                      aria-expanded={!isCollapsed}
                      onClick={() =>
                        setCollapsedFamilies((prev) => ({ ...prev, [family]: !prev[family] }))
                      }
                    >
                      <span className="narrative-timeline-family-chevron" aria-hidden="true">
                        {isCollapsed ? '▸' : '▾'}
                      </span>
                      <span className="narrative-timeline-family-emoji" aria-hidden="true">
                        <FluentIcon name={group.meta.icon} width={13} height={13} />
                      </span>
                      <span className="narrative-timeline-family-name">
                        {t(group.meta.labelKey)}
                      </span>
                      <span className="narrative-timeline-family-meta">
                        {t('structure.fiveFamily.groupSummary', {
                          lines: group.rows.length,
                          scenes: group.totalScenes,
                        })}
                      </span>
                      {group.issueCount > 0 && (
                        <span className="narrative-timeline-family-issue-badge">
                          {group.issueCount}
                        </span>
                      )}
                    </button>
                  </div>
                  <div
                    className="narrative-timeline-family-pending-spacer structure-pin-right"
                    style={{ gridColumn: pendingColumn, gridRow: gridRowIdx + 2 }}
                    aria-hidden="true"
                  />
                </Fragment>
              );
            }

            const { row, laneOrderIndex } = entry;
            const isSyntheticUnassigned = row.lineId === UNASSIGNED_LINE_ID;
            const displayRowName = isSyntheticUnassigned
              ? t('structure.line.unassigned')
              : row.name;
            return (
              <LaneRow
                key={row.lineId}
                lineId={row.lineId}
                name={displayRowName}
                rowIndex={gridRowIdx}
                altIndex={laneOrderIndex}
                trackCount={chapterTrackCount}
                visibleCols={visibleColRange.indices}
                pendingColumn={pendingColumn}
                cells={cellStacks}
                pendingCards={causalPending.get(pendingBucketKey(row.lineId)) ?? []}
                sceneCount={sceneCountByLine.get(row.lineId) ?? 0}
                sceneCountText={t('structure.lane.scenes', {
                  n: sceneCountByLine.get(row.lineId) ?? 0,
                })}
                episodeIndexes={episodeIndexSet}
                line={lineById.get(row.lineId)}
                showDisplacement={showDisplacement}
                showVisibility={showVisibility}
                nodeIssuesByLine={issueLookup.node}
                lineIssues={issueLookup.line.get(row.lineId)}
                emotionByNode={emotionByNode}
                onSceneDragStart={isSandboxShowcase ? blockSandboxDragStart : drag.onDragStart}
                onCellStackDragOver={isSandboxShowcase ? () => undefined : drag.onDragOver}
                onBlockedDragOver={drag.onBlockedDragOver}
                onCellStackDrop={isSandboxShowcase ? () => () => undefined : drag.onDrop}
                onPendingStackDrop={isSandboxShowcase ? () => undefined : drag.onPendingDrop}
                onSceneClick={handleSceneClick}
                focusedLineId={focusedLineId}
                onLaneClick={isSyntheticUnassigned ? () => undefined : setFocusedLineId}
                selectedNodeId={selectedNodeId}
                onSceneContextMenu={
                  isSandboxShowcase ? (_id, e) => blockSandboxContextMenu(e) : openSceneMenu
                }
                onLaneContextMenu={
                  isSandboxShowcase
                    ? (_id, e) => blockSandboxContextMenu(e)
                    : isSyntheticUnassigned
                      ? (_id, e) => {
                          e.preventDefault();
                        }
                      : openLineMenu
                }
                onEditLineFamily={
                  isSandboxShowcase || isSyntheticUnassigned
                    ? undefined
                    : (id) => setEditingFamilyLineId(id)
                }
                focusChapterRange={
                  structureChapterFocus
                    ? {
                        from: structureChapterFocus.chapterFrom,
                        to: structureChapterFocus.chapterTo,
                      }
                    : null
                }
                fiveFamilyMode={lineGroupingMode === 'five-families'}
                editingLineId={editingLineId}
                onStageLineRename={stageLineRename}
                onCommitLineRename={commitLineRename}
                onCancelLineRename={() => setEditingLineId(null)}
                highlightNodeIds={highlightNodeIds}
                pendingCounterLabel={(n) => t('structure.lane.pendingCount', { n })}
                editFamilyLabel={t('structure.ctx.editLineFamily')}
              />
            );
          })}

          {/* SP-3 线管理入口：泳道列表底部「＋ 新增线」。 */}
          {!isSandboxShowcase && (
            <div
              className="narrative-timeline-add-line"
              style={{
                gridColumn: `1 / ${gridColumnCount + 2}`,
                gridRow: renderedGridRows.length + 2,
              }}
            >
              <button
                type="button"
                className="narrative-timeline-add-line-btn"
                data-action="add-line"
                onClick={addLine}
              >
                ＋ {t('structure.line.add')}
              </button>
              <span className="narrative-timeline-add-line-hint">
                {t('structure.line.menuHint')}
              </span>
            </div>
          )}

          {/* Edges overlay (absolute, pointer-events:none) — 局部订阅悬停泳道，零全表 React 重绘 */}
          <SupplyAwareEdgeLayer
            edges={visibleResolvedEdges}
            width={gridWidth}
            height={gridHeight}
            edgeIssues={issueLookup.edge}
            allSupplyEdges={allSupplyEdges}
            showAllSupplyEdges={bandToggles.supplyEdges}
            focusedLineId={focusedLineId}
            selectedNodeId={selectedNodeId}
            selectedNodeLineIds={selectedNodeLineIds}
          />

          {/* SP-5 卷背景带体色：绝对定位分段 overlay（x 改 colOffsets 查表，批 7）。 */}
          <VolumeBandTint
            bands={volumeBands}
            phases={outlinePhases}
            colOffsets={effectiveColOffsets}
          />

          {/* SP-4 节奏叠层：格顶细条热度。cells 含待编排镜像桶（CR 组 2a parity：
              情绪条已出、热度条缺席的不对称由此补齐）；哨兵列经 colIndex 哨兵映射
              定位末位轨道。数组进 memo；#119 实测纵带下传——有效时贴真实卡缘，
              jsdom 回退双查表公式。 */}
          <PacingOverlay
            cells={pacingCells}
            rowIndex={rowIndex}
            colIndex={colIndex}
            stackSizeAt={stackSizeAt}
            rowOffsets={rowOffsets}
            colOffsets={effectiveColOffsets}
            intensityByNode={intensityByNode}
            measuredBands={stackBands}
          />

          {/* Defensive: episodes exist (→ tracks) but no lines resolved (→ no rows) */}
          {rows.length === 0 && cols.length > 0 && (
            <div
              className="narrative-timeline-empty-body"
              style={{ gridColumn: `1 / ${gridColumnCount + 2}`, gridRow: 2 }}
            >
              {t('structure.noLines')}
            </div>
          )}
        </div>
      </div>

      {/* SP-1/SP-3 右键菜单（格上/线/列头）。items 在 render 期构造——菜单是短命
          浮层，菜单开着时图若变了（并发 patch）下一帧重建 items，无 stale 问题。 */}
      {menu && menu.kind !== 'line-visibility' && (
        <TimelineContextMenu
          x={menu.x}
          y={menu.y}
          items={buildMenuItems(menu)}
          onClose={() => setMenu(null)}
          ariaLabel={t('structure.ctx.menuLabel')}
        />
      )}

      {/* 线可见度「隐藏直到」目标输入（SP-3 visibility：open/hidden-until target）。 */}
      {menu &&
        menu.kind === 'line-visibility' &&
        (() => {
          const clampedVisPos = clampContextMenuPosition(
            menu.x,
            menu.y,
            CONTEXT_MENU_WIDTH_ESTIMATE,
            84,
            window.innerWidth,
            window.innerHeight,
          );
          return (
            <>
              <div
                className="timeline-ctx-backdrop"
                onClick={() => setMenu(null)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu(null);
                }}
                data-testid="timeline-ctx-backdrop"
              />
              <div
                className="timeline-ctx-menu timeline-ctx-visibility closure-acrylic closure-structure-popup"
                style={{ left: clampedVisPos.left, top: clampedVisPos.top }}
                data-testid="timeline-visibility-input"
              >
                <span className="timeline-ctx-visibility-label">
                  {t('structure.ctx.visibilityTargetLabel')}
                </span>
                <input
                  type="text"
                  autoFocus
                  value={visibilityTarget}
                  onChange={(e) => setVisibilityTarget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') {
                      const target = visibilityTarget.trim();
                      if (target && menu.kind === 'line-visibility') {
                        applyActions([
                          {
                            op: 'update_line',
                            line: {
                              id: menu.lineId,
                              visibility: { status: 'hidden-until', target },
                            },
                          },
                        ]);
                      }
                      setMenu(null);
                    }
                    if (e.key === 'Escape') setMenu(null);
                  }}
                  placeholder={t('structure.ctx.visibilityTargetPlaceholder')}
                  data-field="visibility-target"
                />
              </div>
            </>
          );
        })()}

      {/* SP-1/SP-3 删除确认（复用 model-settings DeleteConfirmDialog）。文案数据实
          （边/场景计数来自当前图；级联在 action 数组层补齐——见 sceneGraphEditModel）。 */}
      <DeleteConfirmDialog
        open={deleteTarget !== null}
        title={
          deleteTarget?.kind === 'line'
            ? t('structure.ctx.deleteLineTitle')
            : t('structure.ctx.deleteSceneTitle')
        }
        description={deleteDesc}
        confirmLabel={t('structure.ctx.deleteConfirm')}
        cancelLabel={t('structure.ctx.deleteCancel')}
        onConfirm={confirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />

      <LineFamilyEditDialog
        line={editingFamilyLine}
        sceneGraph={sceneGraph}
        open={editingFamilyLine !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setEditingFamilyLineId(null);
        }}
      />
    </div>
  );
}

type SupplyAwareEdgeLayerProps = {
  edges: ResolvedEdge[];
  width: number;
  height: number;
  edgeIssues?: Map<string, SceneGraphIssue[]>;
  allSupplyEdges: ResolvedSupplyEdge[];
  showAllSupplyEdges: boolean;
  focusedLineId: string | null;
  selectedNodeId: string | null;
  selectedNodeLineIds: ReadonlySet<string>;
};

const SupplyAwareEdgeLayer = memo(function SupplyAwareEdgeLayer({
  edges,
  width,
  height,
  edgeIssues,
  allSupplyEdges,
  showAllSupplyEdges,
  focusedLineId,
  selectedNodeId,
  selectedNodeLineIds,
}: SupplyAwareEdgeLayerProps) {
  const hoveredLineId = useHoveredTimelineLineId();
  const visibleSupplyEdges = useMemo(
    () =>
      allSupplyEdges.filter((se) =>
        shouldShowSupplyEdge(se, {
          showAll: showAllSupplyEdges,
          hoveredLineId,
          focusedLineId,
          selectedNodeId,
          selectedNodeLineIds,
        }),
      ),
    [
      allSupplyEdges,
      showAllSupplyEdges,
      hoveredLineId,
      focusedLineId,
      selectedNodeId,
      selectedNodeLineIds,
    ],
  );
  return (
    <EdgeLayer
      edges={edges}
      width={width}
      height={height}
      edgeIssues={edgeIssues}
      supplyEdges={visibleSupplyEdges}
    />
  );
});

/**
 * One lane row: the label cell + visible chapter cell-stack wrappers + the
 * 待编排 mirror column. Memoized so unrelated panel state updates never
 * reconcile unaffected lanes, and supports horizontal column windowing on
 * large books (>32 chapters).
 */
type LaneRowProps = {
  lineId: string;
  name: string;
  rowIndex: number;
  /** Zebra striping index over visible lanes (separate from gridRow index when family headers exist). */
  altIndex: number;
  /** 该泳道场景数（data-lane-count 数值口径 attr——locale 文案不再是断言锚）。 */
  sceneCount: number;
  /** 泳道场景数文案（面板以 t('structure.lane.scenes') 格式化传入）。 */
  sceneCountText: string;
  line: SceneLine | undefined;
  /** 稠密章轨道数（含 gap——每轨一个栈包裹层）。 */
  trackCount: number;
  /** 横向虚拟化窗口列索引；null 时渲染全量 0..trackCount-1。 */
  visibleCols: readonly number[] | null;
  /** 待编排虚拟列的 grid column 号（1-based）。 */
  pendingColumn: number;
  /** 真实存在的章 index 集（gap 轨道拒收 drop 的守卫源——CR 组 2a）。 */
  episodeIndexes: Set<number>;
  /** `${lineId}|${chapterIdx}` → 该格场景卡（故事时序升序，subIndex 平铺序）。 */
  cells: Map<string, CausalCardData[]>;
  /** 本线待编排镜像卡（哨兵列，灰态）。 */
  pendingCards: CausalCardData[];
  showDisplacement: boolean;
  showVisibility: boolean;
  /** all node issues — cards look up their own nodeId (multi-line nodes share badges) */
  nodeIssuesByLine: Map<string, SceneGraphIssue[]>;
  /** issues targeting this lane's line — for the lane-label badge */
  lineIssues?: SceneGraphIssue[];
  /** 08-26 批 2：nodeId → emotion point（情绪叠层开时下传，卡内渲染底条）。 */
  emotionByNode?: Map<string, EmotionPoint>;
  /** Phase E3-drag: bound dragstart factory (useTimelineEdit). Card → draggable. */
  onSceneDragStart?: (nodeId: string) => (e: DragEvent) => void;
  /** Phase E3-drag: dragover handler shared by every cell-stack drop target. */
  onCellStackDragOver?: (e: DragEvent) => void;
  /** 拒收面（gap 轨）的 dragover：阻断光标、不放行 drop。 */
  onBlockedDragOver?: (e: DragEvent) => void;
  /** Phase E3-drag: drop-handler factory; takes the chapter index the stack sits at. */
  onCellStackDrop?: (chapterIdx: number) => (e: DragEvent) => void;
  /** #63：待编排镜像列落点（拖回待编排 = 撤章归属）。 */
  onPendingStackDrop?: (e: DragEvent) => void;
  /**
   * Phase E3-interact: card-click → select (opens SceneEditPopover). Bound to
   * `setSelectedNodeId`. HTML5 DnD keeps click vs drag distinct (no-movement
   * click never fires dragstart), so this coexists with `onSceneDragStart`.
   */
  onSceneClick?: (nodeId: string) => void;
  focusedLineId: string | null;
  /** Phase E3-interact: lane-label click → toggle focus (set or clear). */
  onLaneClick?: (lineId: string | null) => void;
  selectedNodeId: string | null;
  /** dogfood R2 批次 A（SP-1）：格上右键菜单入口（面板层绑定）。 */
  onSceneContextMenu?: (nodeId: string, e: MouseEvent) => void;
  /** dogfood R2 批次 A（SP-3）：线标签右键菜单入口。 */
  onLaneContextMenu?: (lineId: string, e: MouseEvent) => void;
  /** Wave 8A: open LineFamilyEditDialog from sticky lane header. */
  onEditLineFamily?: (lineId: string) => void;
  /** Wave 8A: focused chapter range from `structureChapterFocus`. */
  focusChapterRange?: { from: number; to: number } | null;
  /** Wave 8A: whether the timeline is currently grouped by the five web-novel families. */
  fiveFamilyMode?: boolean;
  /** dogfood R2 批次 A（SP-3）：inline 改名中的线 id（null = 无）。 */
  editingLineId: string | null;
  onStageLineRename: (lineId: string, name: string) => void;
  onCommitLineRename: (lineId: string, name: string) => Promise<boolean>;
  onCancelLineRename: () => void;
  /** dogfood R2 批次 D2：agent 落盘新增节点高亮集。 */
  highlightNodeIds: string[];
  /**
   * 每线待编排计数器的文案格式化（R7 计数器化；i18n 在面板层闭包——
   * LaneRow 保持 dumb，入参 total = 该线未编排场景总数）。
   */
  pendingCounterLabel?: (total: number) => string;
  editFamilyLabel?: string;
};

const NEUTRAL_DISPLACEMENT: SceneLine['displacement'] = 'none';
const NEUTRAL_VISIBILITY: SceneLine['visibility'] = { status: 'open' };

const LaneRow = memo(function LaneRow({
  lineId,
  name,
  rowIndex,
  altIndex,
  sceneCount,
  sceneCountText,
  line,
  trackCount,
  visibleCols,
  pendingColumn,
  episodeIndexes,
  cells,
  pendingCards,
  showDisplacement,
  showVisibility,
  nodeIssuesByLine,
  lineIssues,
  emotionByNode,
  onSceneDragStart,
  onCellStackDragOver,
  onBlockedDragOver,
  onCellStackDrop,
  onPendingStackDrop,
  onSceneClick,
  focusedLineId,
  onLaneClick,
  selectedNodeId,
  onSceneContextMenu,
  onLaneContextMenu,
  onEditLineFamily,
  focusChapterRange,
  fiveFamilyMode,
  editingLineId,
  onStageLineRename,
  onCommitLineRename,
  onCancelLineRename,
  highlightNodeIds,
  pendingCounterLabel,
  editFamilyLabel,
}: LaneRowProps) {
  const displacement = line?.displacement ?? NEUTRAL_DISPLACEMENT;
  const visibility = line?.visibility ?? NEUTRAL_VISIBILITY;

  // Phase E3-interact line-focus: dim rows outside the focused line (visual only).
  const dimmed = focusedLineId !== null && focusedLineId !== lineId;
  const handleLaneClick = onLaneClick
    ? () => onLaneClick(focusedLineId === lineId ? null : lineId)
    : undefined;

  const editing = editingLineId === lineId;
  // W6（design §12.2）：泳道斑马底——奇数行挂 --alt（只是极淡底色，不占几何）。
  const altRow = altIndex % 2 === 1 ? ' narrative-timeline-row--alt' : '';

  const subtypeShort = shortLineFunctionLabel(line?.line_function);
  const miceLabel = line?.mice_type?.trim();
  const hasSupplyTargets =
    normalizeSupplyTargetIds(line?.supplies_prerequisite_for).length > 0 ||
    normalizeSupplyTargetIds(line?.payoff_prerequisite_for_units).length > 0;

  const editScope = useAppStore((state) => state.sceneGraphEpoch);
  const [renameText, setRenameText] = useState(name);
  const renameGeneration = useRef(0);
  const renameProjectOwned = useRef(false);
  const renamePending = useRef<object | null>(null);
  useEffect(() => {
    renameGeneration.current += 1;
    renameProjectOwned.current = false;
    renamePending.current = null;
    if (editing) setRenameText(name);
    // A staged name echo does not start a new editing session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, editScope]);
  const commitRename = (value: string) => {
    if (renamePending.current || !editing) return;
    const request = {};
    const sentGeneration = renameGeneration.current;
    renamePending.current = request;
    renameProjectOwned.current = true;
    void onCommitLineRename(lineId, value)
      .then((saved) => {
        const current = useAppStore.getState();
        if (
          saved &&
          current.sceneGraphEpoch === editScope &&
          current.editingLineId === lineId &&
          renamePending.current === request &&
          renameGeneration.current === sentGeneration
        )
          onCancelLineRename();
      })
      .catch(() => {
        /* Keep the editor open when its save cannot be confirmed. */
      })
      .finally(() => {
        if (renamePending.current === request) renamePending.current = null;
      });
  };
  const cancelRename = () => {
    const current = useAppStore.getState();
    if (current.sceneGraphEpoch !== editScope || current.editingLineId !== lineId) return;
    renameGeneration.current += 1;
    renamePending.current = {}; // Suppress a removal blur after Escape as well.
    onCancelLineRename();
  };

  const pendingOverflow = pendingCards.length > WORKBENCH_GEOMETRY.pendingStackVisibleCount;
  const colsToRender = useMemo(
    () => (visibleCols !== null ? visibleCols : Array.from({ length: trackCount }, (_, c) => c)),
    [visibleCols, trackCount],
  );

  return (
    <>
      {/* 160px 粘性泳道头双行紧凑排版（字号 >= 12px），保留既有 MICE 4 微标与 12 泳道色相。 */}
      <div
        className={`narrative-timeline-lane-label lane-hue--c${lineHueIndex(lineId)}${altRow}${dimmed ? ' narrative-timeline-lane-label--dimmed' : ''}${focusedLineId === lineId ? ' narrative-timeline-lane-label--focused' : ''}`}
        style={{ gridColumn: 1, gridRow: rowIndex + 2 }}
        role={editing ? undefined : 'button'}
        tabIndex={editing ? undefined : 0}
        data-lane-id={lineId}
        data-lane-focused={focusedLineId === lineId ? 'true' : 'false'}
        data-grid-row={rowIndex}
        onClick={editing ? undefined : handleLaneClick}
        onKeyDown={
          editing || !handleLaneClick
            ? undefined
            : (e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleLaneClick();
                }
              }
        }
        onContextMenu={onLaneContextMenu ? (e) => onLaneContextMenu(lineId, e) : undefined}
        title={subtypeShort ? `${name} · ${line?.line_function}` : name}
      >
        <span className="narrative-timeline-lane-bar" aria-hidden="true" />
        <div className="narrative-timeline-lane-text">
          <div className="narrative-timeline-lane-top">
            {editing ? (
              <input
                type="text"
                className="narrative-timeline-lane-edit"
                data-lane-edit={lineId}
                value={renameText}
                onChange={(e) => {
                  renameGeneration.current += 1;
                  setRenameText(e.currentTarget.value);
                  if (renameProjectOwned.current || useAppStore.getState().sceneGraphWritePending) {
                    renameProjectOwned.current = true;
                    onStageLineRename(lineId, e.currentTarget.value);
                  }
                }}
                autoFocus
                onClick={(e) => e.stopPropagation()}
                onContextMenu={(e) => e.stopPropagation()}
                onBlur={(e) => commitRename(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') commitRename(e.currentTarget.value);
                  if (e.key === 'Escape') cancelRename();
                }}
              />
            ) : (
              <span className="narrative-timeline-lane-name">{name}</span>
            )}
            {miceLabel && (
              <span
                className="narrative-timeline-lane-mice"
                data-mice-type={miceLabel}
                title={`MICE · ${miceLabel}`}
              >
                {miceLabel.slice(0, 1)}
              </span>
            )}
            {hasSupplyTargets && (
              <span
                className="narrative-timeline-lane-supply-mark"
                data-lane-supplies="true"
                aria-hidden="true"
              >
                <FluentIcon name="key" width={12} height={12} />
              </span>
            )}
          </div>
          <div className="narrative-timeline-lane-sub">
            <span className="narrative-timeline-lane-count" data-lane-count={sceneCount}>
              {sceneCountText}
            </span>
            {subtypeShort && (
              <span
                className={`narrative-timeline-lane-subtype${fiveFamilyMode ? ' narrative-timeline-lane-subtype--emphasized' : ''}`}
                data-lane-subtype={subtypeShort}
                title={line?.line_function}
              >
                {subtypeShort}
              </span>
            )}
            {line?.freeform_override && (
              <span className="narrative-timeline-lane-freeform" aria-hidden="true">
                <FluentIcon name="sparkle" width={12} height={12} />
              </span>
            )}
          </div>
        </div>
        {onEditLineFamily && !editing && (
          <button
            type="button"
            className="narrative-timeline-lane-config-btn"
            data-action="edit-line-family"
            data-lane-config={lineId}
            aria-label={editFamilyLabel}
            title={editFamilyLabel}
            onClick={(e) => {
              e.stopPropagation();
              onEditLineFamily(lineId);
            }}
          >
            <FluentIcon name="settings" width={13} height={13} />
          </button>
        )}
        <ValidationBadges issues={lineIssues} />
      </div>

      {/* 章轨道栈：小书全量渲染；>32 章按视口列窗口虚拟化渲染，零单元格悬停 state 重绘。 */}
      {colsToRender.map((c) => {
        const stack = cells.get(`${lineId}|${c}`);
        const droppable = episodeIndexes.has(c);
        const inFocusRange =
          focusChapterRange !== null &&
          focusChapterRange !== undefined &&
          c >= focusChapterRange.from &&
          c <= focusChapterRange.to;
        return (
          <div
            key={`stack-${lineId}-${c}`}
            className={`narrative-timeline-cell-stack${altRow}${droppable ? ' narrative-timeline-drop-target' : ''}${dimmed ? ' narrative-timeline-cell-stack--dimmed' : ''}${inFocusRange ? ' narrative-timeline-cell-stack--range-focused' : ''}`}
            style={{ gridColumn: c + 2, gridRow: rowIndex + 2 }}
            data-grid-col={c}
            data-chapter={c}
            data-hover-lane={lineId}
            data-focus-range={inFocusRange ? 'true' : undefined}
            data-drop-col={droppable ? c : undefined}
            onDragOver={droppable ? onCellStackDragOver : onBlockedDragOver}
            onDrop={droppable ? onCellStackDrop?.(c) : undefined}
          >
            {(stack ?? []).map((cell) => (
              <SceneCard
                key={`${cell.nodeId}|${cell.lineId}|${cell.subIndex}`}
                cell={cell}
                displacement={displacement}
                visibility={visibility}
                showDisplacement={showDisplacement}
                showVisibility={showVisibility}
                nodeIssues={nodeIssuesByLine.get(cell.nodeId)}
                emotionPoint={emotionByNode?.get(cell.nodeId)}
                onSceneDragStart={onSceneDragStart?.(cell.nodeId)}
                onSceneClick={onSceneClick}
                selectedNodeId={selectedNodeId}
                onSceneContextMenu={onSceneContextMenu}
                highlighted={highlightNodeIds.includes(cell.nodeId)}
              />
            ))}
          </div>
        );
      })}

      {/* 待编排镜像列 */}
      <div
        className={`narrative-timeline-cell-stack narrative-timeline-cell-stack--pending narrative-timeline-drop-target structure-pin-right${dimmed ? ' narrative-timeline-cell-stack--dimmed' : ''}`}
        style={{ gridColumn: pendingColumn, gridRow: rowIndex + 2 }}
        data-chapter="pending"
        data-hover-lane={lineId}
        onDragOver={onCellStackDragOver}
        onDrop={onPendingStackDrop}
      >
        {pendingCards.length > 0 && (
          <span
            className="lane-pending-counter"
            data-pending-total={pendingCards.length}
            aria-label={pendingCounterLabel ? pendingCounterLabel(pendingCards.length) : undefined}
            title={pendingCounterLabel ? pendingCounterLabel(pendingCards.length) : undefined}
          >
            {pendingCards.length}
          </span>
        )}
        <div
          className={`narrative-timeline-pending-stack${pendingOverflow ? ' pending-overflow' : ''}`}
        >
          {pendingCards.map((cell) => (
            <SceneCard
              key={`${cell.nodeId}|${cell.lineId}|${cell.subIndex}`}
              cell={cell}
              displacement={displacement}
              visibility={visibility}
              showDisplacement={showDisplacement}
              showVisibility={showVisibility}
              nodeIssues={nodeIssuesByLine.get(cell.nodeId)}
              emotionPoint={emotionByNode?.get(cell.nodeId)}
              onSceneDragStart={onSceneDragStart?.(cell.nodeId)}
              onSceneClick={onSceneClick}
              selectedNodeId={selectedNodeId}
              onSceneContextMenu={onSceneContextMenu}
              highlighted={highlightNodeIds.includes(cell.nodeId)}
              pending
            />
          ))}
        </div>
      </div>
    </>
  );
});
