import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { z } from 'zod';
import type { SceneGraph } from '@closure/shared-contracts';
import {
  collectAllStoryUnits,
  episodeOutlineSchema,
  outlineV2Schema,
  sceneGraphSchema,
} from '@closure/shared-contracts';
import { Button, FluentIcon, controlSize } from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { isZoomWheelMod } from '../../shared/platform/macosShortcuts';
import { fitCanvasZoom, zoomFromWheel, useStructureStore } from '../../shared/store/structureStore';
import { TimelineEmptyState } from './TimelineEmptyState';
import { NarrativeTimelinePanel } from './NarrativeTimelinePanel';
import { StoryTimeCanvas, type StoryTimeFilterState } from './StoryTimeCanvas';
import { CalendarRulesDialog } from './CalendarRulesDialog';
import { CreateSceneDialog } from './CreateSceneDialog';
import { SceneDetailPane, escapeSelector } from './SceneDetailPane';
import { StructureToolbar } from './StructureToolbar';
import { preferVisibleInstance, revealStructureTarget } from './structureZones';
import { ChapterWorkbench, SceneGraphSaveStatus } from './ChapterWorkbench';
import { AssocLayer } from './AssocLayer';
import { StoryUnitSubBand } from './StoryUnitSubBand';
import { EmotionalReservoirBand } from './EmotionalReservoirBand';
import { ForeshadowRadarBand } from './ForeshadowRadarBand';
import { jumpToOutlineFromStructure, resolveOutlineJumpFromFocus } from './outlineJumpBridge';
import { applyLineHover, resolveHoverLine } from './lineHover';
import { isSceneGraphLike } from './layout';
import {
  deriveWorkbenchLayout,
  episodeTrackCountOf,
  PENDING_COLUMN_SENTINEL,
  pendingColumnWidthFor,
  pendingSceneCountOf,
} from './workbenchLayout';
import { volumeBandsFromEpisodes, type OutlinePhase } from './volumeBands';
import { TimelineMinimap } from './TimelineMinimap';
import { sharedColumnTracks, sharedTrackCount, TIMELINE_GEOMETRY } from './timelineGeometry';
import { flashSceneElement, locateScrollBehavior } from './sceneFlash';
import { buildAddLineAction } from './sceneGraphEditModel';
import { useSceneGraphEdit } from './useSceneGraphEdit';
import {
  ForeshadowAuthorPanel,
  useForeshadowStructureBridge,
} from '../foreshadow/ForeshadowAuthorPanel';
import { useTourStore } from '../tour/tourStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';

type EpisodeOutline = z.infer<typeof episodeOutlineSchema>;

/** D2 新增高亮 TTL（详设三节：绿框脉冲 3s 后清）。 */
const HIGHLIGHT_TTL_MS = 3000;

/**
 * 将目标元素（选中节点卡或章锚点列头）在横向滚动容器 `.structure-page` 内平滑居中，
 * 防止右侧 `SceneDetailPane` 停靠展开后把第 4 章等活跃列裁成不可读的窄缝。
 * 不改动纵向 scrollTop，也不触发全局 prototype scrollIntoView。
 */
function centerElementHorizontallyInPage(page: HTMLElement, target: Element | null | undefined) {
  if (!target) return;
  const pageRect = page.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (pageRect.width <= 0 || targetRect.width <= 0) return;
  const delta = targetRect.left + targetRect.width / 2 - (pageRect.left + pageRect.width / 2);
  const maxScroll = Math.max(0, page.scrollWidth - page.clientWidth);
  const next = Math.max(0, Math.min(maxScroll, Math.round(page.scrollLeft + delta)));
  if (Math.abs(next - page.scrollLeft) < 1) return;
  const behavior = locateScrollBehavior();
  if (behavior === 'smooth' && typeof page.scrollTo === 'function') {
    const before = page.scrollLeft;
    page.scrollTo({ left: next, behavior });
    if (
      page.scrollLeft === before &&
      typeof navigator !== 'undefined' &&
      navigator.userAgent.includes('jsdom')
    ) {
      page.scrollLeft = next;
    }
  } else {
    page.scrollLeft = next;
  }
}

export function StructurePage() {
  return (
    <ForeshadowAuthorPanel>
      <StructurePageBody />
    </ForeshadowAuthorPanel>
  );
}

function StructurePageBody() {
  const foreshadowBridge = useForeshadowStructureBridge();
  const isPromisesOpen = Boolean(foreshadowBridge?.open);
  const order = useStructureStore((s) => s.structureOrder);
  const sceneGraphEpoch = useAppStore((s) => s.sceneGraphEpoch);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [createSceneOpen, setCreateSceneOpen] = useState(false);
  const [minimapOpen, setMinimapOpen] = useState(false);

  const [storyTimeState, setStoryTimeState] = useState<{
    epoch: number;
    line: string;
    asset: string;
    promiseId: string;
    error: string;
  }>(() => ({ epoch: sceneGraphEpoch, line: '', asset: '', promiseId: '', error: '' }));

  const effectiveStoryTime =
    storyTimeState.epoch === sceneGraphEpoch
      ? storyTimeState
      : { epoch: sceneGraphEpoch, line: '', asset: '', promiseId: '', error: '' };

  const storyTimeFilters = useMemo<StoryTimeFilterState>(
    () => ({
      line: effectiveStoryTime.line,
      setLine: (line) =>
        setStoryTimeState((prev) => ({
          ...(prev.epoch === sceneGraphEpoch
            ? prev
            : { epoch: sceneGraphEpoch, line: '', asset: '', promiseId: '', error: '' }),
          line,
        })),
      asset: effectiveStoryTime.asset,
      setAsset: (asset) =>
        setStoryTimeState((prev) => ({
          ...(prev.epoch === sceneGraphEpoch
            ? prev
            : { epoch: sceneGraphEpoch, line: '', asset: '', promiseId: '', error: '' }),
          asset,
        })),
      promiseId: effectiveStoryTime.promiseId,
      setPromiseId: (promiseId) =>
        setStoryTimeState((prev) => ({
          ...(prev.epoch === sceneGraphEpoch
            ? prev
            : { epoch: sceneGraphEpoch, line: '', asset: '', promiseId: '', error: '' }),
          promiseId,
        })),
      error: effectiveStoryTime.error,
      setError: (error) =>
        setStoryTimeState((prev) => ({
          ...(prev.epoch === sceneGraphEpoch
            ? prev
            : { epoch: sceneGraphEpoch, line: '', asset: '', promiseId: '', error: '' }),
          error,
        })),
    }),
    [
      effectiveStoryTime.asset,
      effectiveStoryTime.error,
      effectiveStoryTime.line,
      effectiveStoryTime.promiseId,
      sceneGraphEpoch,
    ],
  );

  // CR-001: shape-guard the store cast — a partial/malformed scene_graph (e.g.
  // `.nodes` undefined under mid-patch hydration) coerces to undefined so the
  // downstream `hasGraph` check + layout derivations never crash on a
  // `.nodes.length` / `.lines` access. Mirrors OutlineEditor `?? []` defense.
  const rawSceneGraph = useAppStore(
    useShallow((s) => s.creativeFields.scene_graph as SceneGraph | undefined),
  );
  const sceneGraph = isSceneGraphLike(rawSceneGraph) ? rawSceneGraph : undefined;
  const rawEpisodes = useAppStore((s) => s.creativeFields.episode_outlines) as
    | EpisodeOutline[]
    | undefined;
  const rawOutline = useAppStore((s) => s.creativeFields.outline);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const { applyActions } = useSceneGraphEdit();

  const currentProject = useAppStore((s) => s.currentProject);
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const focusedLineId = useStructureStore((s) => s.focusedLineId);
  const hasGraph = !!sceneGraph && (sceneGraph.lines.length > 0 || sceneGraph.nodes.length > 0);

  // D2：agent 落盘高亮——消费 applySelectedPatches 存下的待消费新增集。
  const setHighlightNodeIds = useStructureStore((s) => s.setHighlightNodeIds);
  const highlightNodeIds = useStructureStore((s) => s.highlightNodeIds);
  const pendingStructureHighlight = useAppStore((s) => s.pendingStructureHighlight);
  const consumePendingStructureHighlight = useAppStore((s) => s.consumePendingStructureHighlight);

  // ── 08-26 结构页重构 批 1（R4）：画布缩放 + 横向导航 ──
  const canvasZoom = useStructureStore((s) => s.canvasZoom);
  const setCanvasZoom = useStructureStore((s) => s.setCanvasZoom);
  const pageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const causalBodyId = useId();
  const zonesCollapsed = useStructureStore((s) => s.structureZonesCollapsed);
  const anyZoneCollapsed = zonesCollapsed.causal || zonesCollapsed.workbench;

  useEffect(() => {
    const page = pageRef.current;
    if (!page) return;
    const onWheel = (e: WheelEvent) => {
      if (isZoomWheelMod(e)) {
        e.preventDefault();
        if (useStructureStore.getState().structureOrder === 'story') return;
        const unit = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        setCanvasZoom(zoomFromWheel(useStructureStore.getState().canvasZoom, unit));
      } else if (e.shiftKey && e.deltaY !== 0) {
        e.preventDefault();
        page.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      }
    };
    page.addEventListener('wheel', onWheel, { passive: false });
    return () => page.removeEventListener('wheel', onWheel);
  }, [setCanvasZoom, hasGraph]);

  useEffect(() => {
    const page = pageRef.current;
    if (!page) return;
    let hovered: string | null = null;
    const applyNext = (next: string | null) => {
      if (next === hovered) return;
      hovered = next;
      applyLineHover(page, next);
    };
    const onOver = (e: MouseEvent) => {
      const related = e.relatedTarget;
      if (related instanceof Node && !page.contains(related)) {
        applyNext(null);
        return;
      }
      applyNext(resolveHoverLine(e.target));
    };
    const onLeave = () => {
      applyNext(null);
    };
    page.addEventListener('mouseover', onOver);
    page.addEventListener('mouseleave', onLeave);
    const header = headerRef.current;
    header?.addEventListener('mouseover', onLeave);
    return () => {
      page.removeEventListener('mouseover', onOver);
      page.removeEventListener('mouseleave', onLeave);
      header?.removeEventListener('mouseover', onLeave);
      applyLineHover(page, null);
    };
  }, [hasGraph]);

  // Wave 8A: keep `.structure-subgrid-band__sticky-header` constrained to the real visible
  // scrollport width (accounting for sidebar, detail drawer & CSS zoom) without extra React renders.
  useEffect(() => {
    const page = pageRef.current;
    const canvas = canvasRef.current;
    if (!page || !canvas) return;
    const syncViewportVar = () => {
      const z = canvasZoom > 0 && Number.isFinite(canvasZoom) ? canvasZoom : 1;
      const visible = Math.floor(
        page.clientWidth / z - 2 * TIMELINE_GEOMETRY.timelineScrollPadding,
      );
      if (visible > 0) {
        canvas.style.setProperty('--structure-viewport-w', `${Math.max(320, visible)}px`);
      }
    };
    syncViewportVar();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(syncViewportVar);
    ro.observe(page);
    return () => ro.disconnect();
  }, [canvasZoom, hasGraph, order, isPromisesOpen]);

  const fitWidth = useCallback(() => {
    const page = pageRef.current;
    if (!page) return;
    setCanvasZoom(
      fitCanvasZoom(useStructureStore.getState().canvasZoom, page.clientWidth, page.scrollWidth),
    );
  }, [setCanvasZoom]);

  const chapterTrackCount = useMemo(() => episodeTrackCountOf(rawEpisodes), [rawEpisodes]);
  const trackTotal = useMemo(() => sharedTrackCount(chapterTrackCount), [chapterTrackCount]);

  const pageLayout = useMemo(
    () => (sceneGraph ? deriveWorkbenchLayout(sceneGraph, rawEpisodes) : null),
    [sceneGraph, rawEpisodes],
  );
  const pendingSceneCount = useMemo(() => pendingSceneCountOf(pageLayout), [pageLayout]);
  const pendingWidth = pendingColumnWidthFor(pendingSceneCount);
  const sharedTemplate = useMemo(
    () => sharedColumnTracks(chapterTrackCount, pendingWidth),
    [chapterTrackCount, pendingWidth],
  );
  const pageOutlinePhases = useMemo<OutlinePhase[]>(() => {
    const parsed = outlineV2Schema.safeParse(rawOutline);
    return parsed.success ? parsed.data.phases : [];
  }, [rawOutline]);
  const pageStoryUnits = useMemo(() => {
    const parsed = outlineV2Schema.safeParse(rawOutline);
    return parsed.success ? collectAllStoryUnits(parsed.data) : [];
  }, [rawOutline]);
  const bandToggles = useStructureStore((s) => s.bandToggles);
  const structureChapterFocus = useStructureStore((s) => s.structureChapterFocus);
  const clearStructureChapterFocus = useStructureStore((s) => s.clearStructureChapterFocus);
  const setStructureOrder = useStructureStore((s) => s.setStructureOrder);
  const minimapColIndex = useMemo(() => {
    const m = new Map<number, number>();
    for (let c = 0; c < chapterTrackCount; c++) m.set(c, c);
    m.set(PENDING_COLUMN_SENTINEL, chapterTrackCount);
    return m;
  }, [chapterTrackCount]);
  const minimapBands = useMemo(
    () =>
      pageOutlinePhases.length === 0
        ? []
        : volumeBandsFromEpisodes(rawEpisodes ?? [], pageOutlinePhases),
    [rawEpisodes, pageOutlinePhases],
  );

  const [scopePhaseId, setScopePhaseId] = useState<string | null>(null);
  const scopeOptions = useMemo(() => {
    const byPhase = new Map<string, { id: string; title: string; from: number; to: number }>();
    for (const band of minimapBands) {
      if (band.phaseId === null) continue;
      const phase = pageOutlinePhases.find((p) => p.id === band.phaseId);
      const title = phase?.title ?? band.title ?? band.phaseId;
      const prev = byPhase.get(band.phaseId);
      byPhase.set(band.phaseId, {
        id: band.phaseId,
        title,
        from: Math.min(prev?.from ?? band.fromCol, band.fromCol),
        to: Math.max(prev?.to ?? band.toCol, band.toCol),
      });
    }
    return [...byPhase.values()];
  }, [minimapBands, pageOutlinePhases]);
  const effectiveScopeId =
    scopePhaseId !== null && scopeOptions.some((o) => o.id === scopePhaseId) ? scopePhaseId : null;

  const effectiveScope =
    effectiveScopeId !== null
      ? (scopeOptions.find((o) => o.id === effectiveScopeId) ?? null)
      : null;
  const scopeSummary = useMemo(() => {
    if (!effectiveScope || !sceneGraph) return null;
    const episodesInScope = (rawEpisodes ?? []).filter((ep) => {
      const idx = ep.index ?? -1;
      return idx >= effectiveScope.from && idx <= effectiveScope.to;
    }).length;
    const totalEpisodes = Array.isArray(rawEpisodes) ? rawEpisodes.length : 0;
    const scenesInScope = sceneGraph.nodes.filter((n) => {
      const ch = n.presentationOrder?.chapter;
      return typeof ch === 'number' && ch >= effectiveScope.from && ch <= effectiveScope.to;
    }).length;
    const totalScenes = sceneGraph.nodes.length;
    return t('structure.toolbar.scopeSummary', {
      title: effectiveScope.title,
      from: effectiveScope.from + 1,
      to: effectiveScope.to + 1,
      chapters: episodesInScope,
      scenes: scenesInScope,
      restChapters: Math.max(0, totalEpisodes - episodesInScope),
      restScenes: Math.max(0, totalScenes - scenesInScope),
    });
  }, [effectiveScope, sceneGraph, rawEpisodes, t]);

  const handleScopeChange = useCallback(
    (phaseId: string | null) => {
      setScopePhaseId(phaseId);
      if (phaseId === null) return;
      const opt = scopeOptions.find((o) => o.id === phaseId);
      if (!opt) return;
      const page = pageRef.current;
      if (!page) return;
      const target = preferVisibleInstance(
        [
          page.querySelector(`[data-col-value="${opt.from}"]`),
          page.querySelector(`.workbench-col-header[data-col-index="${opt.from}"]`),
        ].filter((el): el is Element => el !== null),
      );
      target?.scrollIntoView?.({ block: 'nearest', inline: 'start' });
    },
    [scopeOptions],
  );

  const selectedNodeId = useStructureStore((s) => s.selectedNodeId);

  const handleLocateSelected = useCallback(() => {
    const id = useStructureStore.getState().selectedNodeId;
    if (id === null) return;
    const target = preferVisibleInstance(
      pageRef.current?.querySelectorAll(`[data-node-id="${escapeSelector(id)}"]`) ?? [],
    );
    revealStructureTarget(target, (el) => {
      el.scrollIntoView?.({
        block: 'nearest',
        inline: 'nearest',
        behavior: locateScrollBehavior(),
      });
      flashSceneElement(el, 'locate');
    });
  }, []);

  const defaultCreateSceneChapter = useMemo(() => {
    const selectedCol =
      selectedNodeId !== null
        ? pageLayout?.primaryCellByNode.get(selectedNodeId)?.colValue
        : undefined;
    if (selectedCol !== undefined && selectedCol !== PENDING_COLUMN_SENTINEL) {
      return selectedCol;
    }
    if (effectiveScope) return effectiveScope.from;
    if (Array.isArray(rawEpisodes) && rawEpisodes.length > 0) {
      return Math.max(
        0,
        Math.min(
          ...rawEpisodes.map((ep) =>
            typeof ep.index === 'number' && ep.index >= 0 ? ep.index : 0,
          ),
        ),
      );
    }
    return undefined;
  }, [effectiveScope, pageLayout, rawEpisodes, selectedNodeId]);

  const handleOpenCreateScene = useCallback(() => {
    const state = useAppStore.getState();
    if (isSandboxShowcaseMeta(state.currentProject)) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (foreshadowBridge?.open) {
      foreshadowBridge.setOpen(false);
    }
    setCreateSceneOpen(true);
  }, [foreshadowBridge, resolvedLocale]);

  const handleCreateLine = useCallback(async () => {
    const state = useAppStore.getState();
    if (isSandboxShowcaseMeta(state.currentProject)) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (foreshadowBridge?.open) {
      foreshadowBridge.setOpen(false);
    }
    const baseGraph: SceneGraph =
      sceneGraph ?? sceneGraphSchema.parse({ version: 2, nodes: [], lines: [], edges: [] });
    const scope = state.sceneGraphEpoch;
    const editing = useStructureStore.getState().editingLineId;
    const action = buildAddLineAction(baseGraph, t('structure.line.defaultName'), {
      isMainThread: baseGraph.lines.length === 0,
    });
    const saved = await applyActions([action]);
    const latest = useAppStore.getState();
    if (
      !saved ||
      latest.sceneGraphEpoch !== scope ||
      useStructureStore.getState().editingLineId !== editing
    )
      return;
    if (action.op === 'add_line') {
      useStructureStore.getState().setEditingLineId(action.line.id);
    }
  }, [applyActions, foreshadowBridge, resolvedLocale, sceneGraph, t]);

  useEffect(() => {
    if (pendingStructureHighlight.length === 0) return;
    const ids = consumePendingStructureHighlight();
    if (ids.length > 0) setHighlightNodeIds(ids);
  }, [pendingStructureHighlight, consumePendingStructureHighlight, setHighlightNodeIds]);

  useEffect(() => {
    if (highlightNodeIds.length === 0) return undefined;
    const timer = setTimeout(() => setHighlightNodeIds([]), HIGHLIGHT_TTL_MS);
    return () => clearTimeout(timer);
  }, [highlightNodeIds, setHighlightNodeIds]);

  useEffect(
    () => () => {
      setHighlightNodeIds([]);
    },
    [setHighlightNodeIds],
  );

  // Onboarding v2 第 2 站：自动标记示范工程第 4 章交汇节点，便于聚光灯精准定焦（不改变业务状态）。
  useEffect(() => {
    const page = pageRef.current;
    if (!page || !hasGraph) return;
    const ch04Node = page.querySelector<HTMLElement>('[data-node-id="node-ch04-belltower"]');
    if (ch04Node) {
      ch04Node.setAttribute('data-tour-target', 'tour-structure-ch04-node');
    }
  }, [hasGraph, sceneGraph]);

  const tourActive = useTourStore((s) => s.active);
  const tourStepIndex = useTourStore((s) => s.stepIndex);

  useEffect(() => {
    if (!tourActive || tourStepIndex !== 1 || !hasGraph) return undefined;
    if (foreshadowBridge?.open) {
      foreshadowBridge.setOpen(false);
    }
    const state = useAppStore.getState();
    if (useStructureStore.getState().structureOrder !== 'chapter') {
      useStructureStore.getState().setStructureOrder('chapter');
    }
    if (useStructureStore.getState().selectedNodeId !== null) {
      useStructureStore.getState().setSelectedNodeId(null);
    }
    useStructureStore.getState().setHighlightNodeIds(['node-ch04-belltower']);

    const page = pageRef.current;
    const resolveAnchor = () =>
      page?.querySelector('[data-tour-target="tour-structure-ch04-node"]') ??
      page?.querySelector('[data-tour-target="tour-structure-ch4-anchor"]');

    const immediateAnchor = resolveAnchor();
    immediateAnchor?.scrollIntoView?.({
      block: 'nearest',
      inline: 'center',
      behavior: locateScrollBehavior(),
    });
    const rafId = requestAnimationFrame(() => {
      if (pageRef.current) {
        centerElementHorizontallyInPage(pageRef.current, resolveAnchor());
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [foreshadowBridge, tourActive, tourStepIndex, hasGraph]);

  // Wave 8A: structureChapterFocus auto-scroll (even onto empty chapter slots without SceneNodes)
  useEffect(() => {
    if (!hasGraph || !structureChapterFocus) return undefined;
    if (foreshadowBridge?.open) {
      foreshadowBridge.setOpen(false);
    }
    if (order !== 'chapter') {
      setStructureOrder('chapter');
    }
    const resolveTarget = (page: HTMLElement) => {
      const ch = structureChapterFocus.chapterFrom;
      return (
        preferVisibleInstance(
          [
            page.querySelector(`[data-col-value="${ch}"]`),
            page.querySelector(`.workbench-col-header[data-col-index="${ch}"]`),
            page.querySelector(`[data-grid-col="${ch}"]`),
            page.querySelector(`[data-chapter="${ch}"]`),
          ].filter((el): el is Element => el !== null),
        ) ??
        page.querySelector(`[data-col-value="${ch}"]`) ??
        page.querySelector(`[data-grid-col="${ch}"]`) ??
        page.querySelector(`[data-chapter="${ch}"]`)
      );
    };
    const scrollToFocus = () => {
      const page = pageRef.current;
      if (!page) return;
      const target = resolveTarget(page);
      target?.scrollIntoView?.({
        block: 'nearest',
        inline: 'center',
        behavior: locateScrollBehavior(),
      });
      centerElementHorizontallyInPage(page, target);
    };
    scrollToFocus();
    const rafId = requestAnimationFrame(scrollToFocus);
    return () => cancelAnimationFrame(rafId);
  }, [foreshadowBridge, hasGraph, order, setStructureOrder, structureChapterFocus]);

  // 右侧 SceneDetailPane 打开或切换选中节点时：等停靠栏占好横向空间后将活跃节点/所属章列居中，
  // 防止第 4 章等靠右列被右侧详情栏挤成不可读细条。
  useEffect(() => {
    if (
      !hasGraph ||
      isPromisesOpen ||
      tourActive ||
      order !== 'chapter' ||
      selectedNodeId === null
    ) {
      return undefined;
    }
    const rafId = requestAnimationFrame(() => {
      const page = pageRef.current;
      if (!page) return;
      const nodeEl = preferVisibleInstance(
        page.querySelectorAll(`[data-node-id="${escapeSelector(selectedNodeId)}"]`),
      );
      const primaryCol = pageLayout?.primaryCellByNode.get(selectedNodeId)?.colValue;
      const colEl =
        primaryCol !== undefined && primaryCol !== PENDING_COLUMN_SENTINEL
          ? page.querySelector(`[data-col-value="${primaryCol}"]`)
          : null;
      centerElementHorizontallyInPage(page, nodeEl ?? colEl);
    });
    return () => cancelAnimationFrame(rafId);
  }, [hasGraph, isPromisesOpen, order, pageLayout, selectedNodeId, tourActive]);

  return (
    <div className="structure-layout closure-detail-host" data-structure-layout>
      <div className="structure-main" data-tour-target="tour-structure-cockpit">
        <div className="structure-header" data-structure-header ref={headerRef}>
          <SceneGraphSaveStatus />
          <StructureToolbar
            hasGraph={hasGraph}
            scopeOptions={scopeOptions}
            scopeId={effectiveScopeId}
            scopeSummary={scopeSummary}
            onScopeChange={handleScopeChange}
            canLocate={selectedNodeId !== null}
            onLocate={handleLocateSelected}
            onFitWidth={fitWidth}
            lines={sceneGraph?.lines ?? []}
            minimapOpen={minimapOpen}
            onToggleMinimap={() => setMinimapOpen((v) => !v)}
            storyTimeFilters={storyTimeFilters}
            onCreateScene={handleOpenCreateScene}
            onCreateLine={() => {
              void handleCreateLine();
            }}
            onManageCalendars={() => setCalendarOpen(true)}
          />

          {!isPromisesOpen && order === 'chapter' && hasGraph && structureChapterFocus !== null && (
            <div
              className="structure-focus-banner"
              data-structure-focus-banner="true"
              data-focus-from={structureChapterFocus.chapterFrom}
              data-focus-to={structureChapterFocus.chapterTo}
              role="status"
            >
              <span className="structure-focus-banner__label">
                {structureChapterFocus.chapterFrom === structureChapterFocus.chapterTo
                  ? t('structure.focus.singleChapter', {
                      n: structureChapterFocus.chapterFrom + 1,
                      label: structureChapterFocus.label ? ` · ${structureChapterFocus.label}` : '',
                    })
                  : t('structure.focus.chapterRange', {
                      from: structureChapterFocus.chapterFrom + 1,
                      to: structureChapterFocus.chapterTo + 1,
                      label: structureChapterFocus.label ? ` · ${structureChapterFocus.label}` : '',
                    })}
              </span>
              <div className="structure-focus-banner__actions">
                <Button
                  size={controlSize.compact}
                  appearance="subtle"
                  data-focus-action="return-outline"
                  onClick={() =>
                    jumpToOutlineFromStructure(
                      resolveOutlineJumpFromFocus(
                        structureChapterFocus,
                        rawEpisodes ?? [],
                        pageStoryUnits,
                      ),
                    )
                  }
                >
                  {t('structure.focus.returnOutline')}
                </Button>
                <Button
                  size={controlSize.compact}
                  appearance="subtle"
                  icon={<FluentIcon name="close" width={12} height={12} />}
                  data-focus-action="clear-focus"
                  onClick={clearStructureChapterFocus}
                >
                  {t('structure.focus.clearFocus')}
                </Button>
              </div>
            </div>
          )}

          {!isPromisesOpen && order === 'chapter' && hasGraph && sceneGraph && (
            <TimelineMinimap
              hidden={!minimapOpen}
              cells={
                pageLayout
                  ? [...pageLayout.causalSlots.values()]
                      .flat()
                      .concat([...pageLayout.causalPending.values()].flat())
                  : []
              }
              lines={sceneGraph.lines}
              laneOrder={pageLayout ? pageLayout.rows.map((r) => r.lineId) : []}
              bands={minimapBands}
              columnCount={trackTotal}
              colIndex={minimapColIndex}
              ariaLabel={t('structure.minimap.label')}
              seekHint={t('structure.minimap.seekHint')}
              containerTitle={t('structure.minimap.title')}
              scrollContainerRef={pageRef}
              pendingColumnWidth={pendingWidth}
            />
          )}
        </div>

        {hasGraph && sceneGraph ? (
          <div
            className="structure-page structure-scroll"
            data-page="structure"
            ref={pageRef}
            hidden={isPromisesOpen}
            inert={isPromisesOpen || undefined}
          >
            <div
              className={`structure-canvas${order === 'story' ? ' structure-canvas--story' : ''}`}
              data-structure-canvas
              ref={canvasRef}
              style={{
                zoom: order === 'story' ? 1 : canvasZoom,
                display: 'grid',
                gridTemplateColumns: order === 'story' ? 'minmax(0, 1fr)' : sharedTemplate,
              }}
              data-shared-track-count={trackTotal}
              data-pending-width={pendingWidth}
            >
              {order === 'story' ? (
                <StoryTimeCanvas key={sceneGraphEpoch} hostedFilters={storyTimeFilters} />
              ) : (
                <>
                  {bandToggles.storyUnits && (
                    <StoryUnitSubBand chapterTrackCount={chapterTrackCount} />
                  )}

                  <section className="structure-skeleton" data-skeleton="causal">
                    <div
                      id={causalBodyId}
                      className="structure-zone-body"
                      data-zone-body="causal"
                      data-collapsed={zonesCollapsed.causal ? 'true' : 'false'}
                      inert={zonesCollapsed.causal}
                    >
                      <NarrativeTimelinePanel />
                    </div>
                  </section>

                  <div
                    className="structure-skeleton-gap"
                    data-skeleton-gap
                    aria-hidden="true"
                    hidden={anyZoneCollapsed}
                  />

                  <section className="structure-skeleton" data-skeleton="workbench">
                    <ChapterWorkbench />
                  </section>

                  {bandToggles.reservoir && (
                    <EmotionalReservoirBand chapterTrackCount={chapterTrackCount} />
                  )}

                  {bandToggles.foreshadowRadar && (
                    <ForeshadowRadarBand chapterTrackCount={chapterTrackCount} />
                  )}

                  {!anyZoneCollapsed && <AssocLayer />}
                </>
              )}
            </div>
          </div>
        ) : (
          <div
            className="structure-empty-host"
            hidden={isPromisesOpen}
            inert={isPromisesOpen || undefined}
          >
            <TimelineEmptyState
              onCreateScene={isSandboxShowcase ? undefined : handleOpenCreateScene}
            />
          </div>
        )}

        {foreshadowBridge?.renderAuthorView()}
      </div>
      {!isPromisesOpen && hasGraph && <SceneDetailPane />}
      <CreateSceneDialog
        open={createSceneOpen}
        onOpenChange={setCreateSceneOpen}
        sceneGraph={sceneGraph}
        episodes={rawEpisodes}
        defaultChapter={defaultCreateSceneChapter}
        focusedLineId={focusedLineId}
        onCreated={(sceneId) => {
          useStructureStore.getState().setSelectedNodeId(sceneId);
        }}
      />
      <CalendarRulesDialog open={calendarOpen} onOpenChange={setCalendarOpen} />
    </div>
  );
}
