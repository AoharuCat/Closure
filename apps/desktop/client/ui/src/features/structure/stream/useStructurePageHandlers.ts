import { useCallback, type RefObject } from 'react';
import { applyEpisodeActions } from '@closure/shared-contracts';
import type {
  EpisodeOutline,
  SceneGraph,
  SceneGraphAction,
} from '@closure/shared-contracts/renderer';
import { getDesktopNamespace } from '../../../shared/api/callDesktop';
import { useAppStore } from '../../../shared/store/appStore';
import { useSettingStore } from '../../../shared/store/settingStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../tour/sandboxGuard';
import {
  buildAddEdgeAction,
  buildAddLineAction,
  buildAddSceneAction,
  buildInsertChapterActions,
  nextStoryTime,
} from '../sceneGraphEditModel';
import {
  buildScheduledPlacementPatch,
  buildUnscheduledPlacementPatch,
  UNASSIGNED_LINE_ID,
} from './sceneGraphGuards';
import { setSpatialValidationEnabled, setUndercurrentOverlayEnabled } from './analysisLensModel';
import type { StructureActiveTab, StreamViewMode } from '../../../shared/store/structureStore';

export type UseStructurePageHandlersInput = {
  sceneGraph: SceneGraph | undefined;
  episodes: readonly EpisodeOutline[];
  currentProject: { path?: string } | null;
  resolvedLocale: string;
  linkSourceNodeId: string | null;
  setLinkSourceNodeId: (id: string | null) => void;
  setActiveTab: (tab: StructureActiveTab) => void;
  setStreamViewMode: (mode: StreamViewMode) => void;
  setActiveVolumeId: (volId: string | null) => void;
  setSelectedNodeId: (id: string | null) => void;
  setEditingLineId: (id: string | null) => void;
  setActivePage: (page: 'assets') => void;
  showSpatial: boolean;
  showUndercurrent: boolean;
  refreshAtlasContinuityIssues: (path: string) => Promise<unknown>;
  loadWorldSimDashboard: () => Promise<unknown>;
  toggleOverlay: (key: 'validation' | 'emotion' | 'pacing') => void;
  applyActions: (actions: SceneGraphAction[]) => Promise<boolean>;
  scrollRef: RefObject<HTMLDivElement | null>;
  t: (key: string, vars?: Record<string, string | number>) => string;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
};

export function useStructurePageHandlers(input: UseStructurePageHandlersInput) {
  const {
    sceneGraph,
    episodes,
    currentProject,
    resolvedLocale,
    linkSourceNodeId,
    setLinkSourceNodeId,
    setActiveTab,
    setStreamViewMode,
    setActiveVolumeId,
    setSelectedNodeId,
    setEditingLineId,
    setActivePage,
    showSpatial,
    showUndercurrent,
    refreshAtlasContinuityIssues,
    loadWorldSimDashboard,
    toggleOverlay,
    applyActions,
    scrollRef,
    t,
    tOr,
  } = input;

  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject as never);

  const guardEditable = useCallback(() => {
    if (!isSandboxShowcase) return true;
    notifySandboxReadonly(resolvedLocale as never);
    return false;
  }, [isSandboxShowcase, resolvedLocale]);

  const scrollToChapter = useCallback(
    (chapterIndex: number) => {
      requestAnimationFrame(() => {
        const target = scrollRef.current?.querySelector(`[data-stream-chapter="${chapterIndex}"]`);
        target?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      });
    },
    [scrollRef],
  );

  const handleJumpToStreamChapter = useCallback(
    (chapterIndex: number, volumeId?: string) => {
      setActiveTab('stream');
      setStreamViewMode('tracks');
      if (volumeId) setActiveVolumeId(volumeId);
      scrollToChapter(chapterIndex);
    },
    [setActiveTab, setStreamViewMode, setActiveVolumeId, scrollToChapter],
  );

  const handleJumpToSettingCard = useCallback(
    (cardId: string) => {
      if (cardId) useSettingStore.getState().selectSettingCard(cardId);
      setActivePage('assets');
    },
    [setActivePage],
  );

  const handleCreateLine = useCallback(async () => {
    if (!guardEditable()) return;
    const baseGraph: SceneGraph = sceneGraph ?? {
      version: 2,
      nodes: [],
      lines: [],
      edges: [],
      art_overrides: [],
      updatedBy: 'user',
    };
    const action = buildAddLineAction(baseGraph, t('structure.line.defaultName'), {
      isMainThread: baseGraph.lines.length === 0,
    });
    const saved = await applyActions([action]);
    if (saved && action.op === 'add_line') setEditingLineId(action.line.id);
  }, [guardEditable, sceneGraph, t, applyActions, setEditingLineId]);

  const handleQuickCreateScene = useCallback(
    (chapterIndex: number, lineId: string) => {
      if (!guardEditable() || !sceneGraph) return;
      const patch = buildScheduledPlacementPatch([chapterIndex], 0, episodes);
      const lineTags = lineId && lineId !== UNASSIGNED_LINE_ID ? [lineId] : [];
      const action = buildAddSceneAction(sceneGraph, {
        title: tOr('structure.v3.newSceneDefaultTitle', '新场次'),
        storyTime: nextStoryTime(sceneGraph),
        lineTags,
        presentationOrder: patch.presentationOrder,
        ...(patch.episodeId ? { episodeId: patch.episodeId } : {}),
        episodes,
      });
      if (action.op === 'add_scene') {
        const enriched: SceneGraphAction = {
          op: 'add_scene',
          scene: {
            ...action.scene,
            ...(patch.placement ? { placement: patch.placement } : {}),
            ...(patch.presentationSpans ? { presentationSpans: patch.presentationSpans } : {}),
          },
        };
        void applyActions([enriched]).then((ok) => {
          if (ok) setSelectedNodeId(action.scene.id);
        });
      }
    },
    [guardEditable, sceneGraph, episodes, tOr, applyActions, setSelectedNodeId],
  );

  const handleInsertChapterAfter = useCallback(
    (chapterIndex: number) => {
      if (!guardEditable() || !sceneGraph) return;
      const plan = buildInsertChapterActions(
        sceneGraph,
        episodes as EpisodeOutline[],
        chapterIndex + 1,
        tOr('structure.v3.newChapterDefaultTitle', '新章节'),
      );
      if (!plan) return;
      if (plan.episodeActions.length > 0) {
        const nextEpisodes = applyEpisodeActions(episodes as EpisodeOutline[], plan.episodeActions);
        void useAppStore.getState().updateField('episode_outlines', nextEpisodes);
      }
      if (plan.sceneActions.length > 0) void applyActions(plan.sceneActions);
    },
    [guardEditable, sceneGraph, episodes, tOr, applyActions],
  );

  const handleDropSceneToLane = useCallback(
    (nodeId: string, chapterIndex: number, lineId: string, nextPos: number) => {
      if (!guardEditable() || !sceneGraph) return;
      const node = sceneGraph.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const placementPatch = buildScheduledPlacementPatch([chapterIndex], nextPos, episodes);
      const nextLines =
        lineId === UNASSIGNED_LINE_ID
          ? []
          : node.lineTags.includes(lineId)
            ? node.lineTags
            : [lineId];
      void applyActions([
        {
          op: 'update_scene',
          scene: {
            id: node.id,
            lineTags: nextLines,
            ...(placementPatch.placement ? { placement: placementPatch.placement } : {}),
            episodeId: placementPatch.episodeId,
            presentationOrder: placementPatch.presentationOrder,
            ...(placementPatch.presentationSpans
              ? { presentationSpans: placementPatch.presentationSpans }
              : {}),
          },
        },
      ]);
    },
    [guardEditable, sceneGraph, episodes, applyActions],
  );

  const handleUnscheduleNode = useCallback(
    (nodeId: string) => {
      if (!guardEditable() || !sceneGraph) return;
      const unsched = buildUnscheduledPlacementPatch(0);
      void applyActions([
        {
          op: 'update_scene',
          scene: {
            id: nodeId,
            placement: unsched.placement,
            episodeId: unsched.episodeId,
            presentationOrder: unsched.presentationOrder,
            presentationSpans: unsched.presentationSpans,
          },
        },
      ]);
    },
    [guardEditable, sceneGraph, applyActions],
  );

  const handleCompleteLink = useCallback(
    (targetNodeId: string) => {
      if (!linkSourceNodeId || !sceneGraph || !guardEditable()) return;
      const action = buildAddEdgeAction(sceneGraph, {
        from: linkSourceNodeId,
        to: targetNodeId,
        type: 'CAUSAL',
      });
      setLinkSourceNodeId(null);
      if (action) void applyActions([action]);
    },
    [linkSourceNodeId, sceneGraph, guardEditable, applyActions, setLinkSourceNodeId],
  );

  const handleToggleOverlay = useCallback(
    (key: 'validation' | 'emotion' | 'pacing' | 'spatial' | 'undercurrent') => {
      if (key === 'spatial') {
        const next = !showSpatial;
        setSpatialValidationEnabled(next);
        if (next && currentProject?.path && getDesktopNamespace('atlas')) {
          void refreshAtlasContinuityIssues(currentProject.path);
        }
        return;
      }
      if (key === 'undercurrent') {
        const next = !showUndercurrent;
        setUndercurrentOverlayEnabled(next);
        if (next && currentProject?.path) void loadWorldSimDashboard();
        return;
      }
      toggleOverlay(key);
    },
    [
      showSpatial,
      showUndercurrent,
      currentProject?.path,
      refreshAtlasContinuityIssues,
      loadWorldSimDashboard,
      toggleOverlay,
    ],
  );

  return {
    isSandboxShowcase,
    guardEditable,
    scrollToChapter,
    handleJumpToStreamChapter,
    handleJumpToSettingCard,
    handleCreateLine,
    handleQuickCreateScene,
    handleInsertChapterAfter,
    handleDropSceneToLane,
    handleUnscheduleNode,
    handleCompleteLink,
    handleToggleOverlay,
  };
}
