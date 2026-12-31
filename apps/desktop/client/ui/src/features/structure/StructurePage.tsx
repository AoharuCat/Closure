import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { validateSceneGraph } from '@closure/shared-contracts';
import type {
  EpisodeOutline,
  SceneGraphIssue,
  SceneLine,
} from '@closure/shared-contracts/renderer';
import { Button, FluentIcon, controlSize } from '../../shared/components/fluent';
import { SceneGraphLockBanner } from './SceneGraphLockBanner';
import { useAppStore } from '../../shared/store/appStore';
import { useMacroReviewStore } from '../../shared/store/macroReviewStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import { useStructureStore } from '../../shared/store/structureStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { resolveUiAllowAdult } from '../craft/craftHubNavigation';
import { StructureToolbar } from './StructureToolbar';
import { TimelineEmptyState } from './TimelineEmptyState';
import { SceneDetailPane } from './SceneDetailPane';
import { CreateSceneDialog } from './CreateSceneDialog';
import { jumpToOutlineFromStructure, resolveOutlineJumpFromFocus } from './outlineJumpBridge';
import { useSceneGraphEdit } from './useSceneGraphEdit';
import { buildTwistFairnessIssues } from './twistFairnessModel';
import { isSceneGraphLike } from './stream/sceneGraphGuards';
import {
  useSpatialValidationEnabled,
  useUndercurrentOverlayEnabled,
} from './stream/analysisLensModel';
import { buildStreamModel } from './stream/streamModel';
import { extractOutlinePhasesAndUnits } from './stream/streamModelHelpers';
import { StreamToolbar } from './stream/StreamToolbar';
import { StreamScoreView } from './stream/StreamScoreView';
import { BirdsEyeRibbonView } from './stream/BirdsEyeRibbonView';
import { StreamPlotlineDrawer } from './stream/StreamPlotlineDrawer';
import { StreamPendingTray } from './stream/StreamPendingTray';
import { StructureMacroReviewDrawer } from './stream/StructureMacroReviewDrawer';
import { useStructurePageHandlers } from './stream/useStructurePageHandlers';
import { FlowWorkbenchTab } from './tabs/FlowWorkbenchTab';
import { LiteraryTimeTab } from './tabs/LiteraryTimeTab';
import { PromisesAndArcsTab } from './tabs/PromisesAndArcsTab';
import './stream/stream.css';
import './stream/stream-cards.css';
import './stream/stream-panels.css';

export function StructurePage({ isActive = true }: { isActive?: boolean } = {}) {
  const {
    activeTab,
    setActiveTab,
    streamViewMode,
    setStreamViewMode,
    macroReviewOpen,
    setMacroReviewOpen,
    pendingTrayOpen,
    setPendingTrayOpen,
    streamFilters,
    setStreamFilters,
    resetStreamFilters,
    toggleStreamLineHidden,
    collapsedUnitIds,
    toggleUnitCollapsed,
    selectedNodeId,
    setSelectedNodeId,
    focusedLineId,
    editingLineId,
    setEditingLineId,
    overlayToggles,
    toggleOverlay,
    structureChapterFocus,
    clearStructureChapterFocus,
  } = useStructureStore(
    useShallow((s) => ({
      activeTab: s.activeTab,
      setActiveTab: s.setActiveTab,
      streamViewMode: s.streamViewMode,
      setStreamViewMode: s.setStreamViewMode,
      macroReviewOpen: s.macroReviewOpen,
      setMacroReviewOpen: s.setMacroReviewOpen,
      pendingTrayOpen: s.pendingTrayOpen,
      setPendingTrayOpen: s.setPendingTrayOpen,
      streamFilters: s.streamFilters,
      setStreamFilters: s.setStreamFilters,
      resetStreamFilters: s.resetStreamFilters,
      toggleStreamLineHidden: s.toggleStreamLineHidden,
      collapsedUnitIds: s.collapsedUnitIds,
      toggleUnitCollapsed: s.toggleUnitCollapsed,
      selectedNodeId: s.selectedNodeId,
      setSelectedNodeId: s.setSelectedNodeId,
      focusedLineId: s.focusedLineId,
      editingLineId: s.editingLineId,
      setEditingLineId: s.setEditingLineId,
      overlayToggles: s.overlayToggles,
      toggleOverlay: s.toggleOverlay,
      structureChapterFocus: s.structureChapterFocus,
      clearStructureChapterFocus: s.clearStructureChapterFocus,
    })),
  );

  const {
    rawSceneGraph,
    rawEpisodes,
    rawOutline,
    rawEmotionCurve,
    rawPacingCurve,
    rawAssetCards,
    rawPromiseRegistry,
    rawInfoReleaseMap,
    novelChapters,
    currentProject,
    projectWritingRulesByPath,
    resolvedLocale,
    setActivePage,
  } = useAppStore(
    useShallow((s) => ({
      rawSceneGraph: s.creativeFields.scene_graph,
      rawEpisodes: s.creativeFields.episode_outlines as EpisodeOutline[] | undefined,
      rawOutline: s.creativeFields.outline,
      rawEmotionCurve: s.creativeFields.emotion_curve,
      rawPacingCurve: s.creativeFields.pacing_curve,
      rawAssetCards: s.creativeFields.asset_cards,
      rawPromiseRegistry: s.creativeFields.promise_registry,
      rawInfoReleaseMap: s.creativeFields.info_release_map,
      novelChapters: s.novelChapters,
      currentProject: s.currentProject,
      projectWritingRulesByPath: s.projectWritingRulesByPath,
      resolvedLocale: s.resolvedLocale,
      setActivePage: s.setActivePage,
    })),
  );
  const allowAdult = useMemo(
    () => resolveUiAllowAdult(currentProject, projectWritingRulesByPath),
    [currentProject, projectWritingRulesByPath],
  );

  const macroAlertCount = useMacroReviewStore((s) => s.unreadCount);
  const atlasContinuityIssues = useAtlasEcosystemStore((s) => s.atlasContinuityIssues);
  const refreshAtlasContinuityIssues = useAtlasEcosystemStore(
    (s) => s.refreshAtlasContinuityIssues,
  );
  const worldSimDashboard = useWorldStateStore((s) => s.worldSimDashboard);
  const loadWorldSimDashboard = useWorldStateStore((s) => s.loadWorldSimDashboard);
  const showSpatial = useSpatialValidationEnabled();
  const showUndercurrent = useUndercurrentOverlayEnabled();

  const { t, tOr } = useI18n(resolvedLocale);
  const { applyActions } = useSceneGraphEdit();
  const sceneGraph = isSceneGraphLike(rawSceneGraph) ? rawSceneGraph : undefined;
  const hasGraph = Boolean(
    sceneGraph && (sceneGraph.lines.length > 0 || sceneGraph.nodes.length > 0),
  );
  const episodes = useMemo(() => (Array.isArray(rawEpisodes) ? rawEpisodes : []), [rawEpisodes]);

  const [activeVolumeId, setActiveVolumeId] = useState<string | null>(null);
  const [createSceneOpen, setCreateSceneOpen] = useState(false);
  const [linkSourceNodeId, setLinkSourceNodeId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const handlers = useStructurePageHandlers({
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
    selectedNodeId,
    focusChapterFrom: structureChapterFocus?.chapterFrom ?? null,
    t,
    tOr,
  });

  const streamModel = useMemo(
    () =>
      sceneGraph
        ? buildStreamModel({
            sceneGraph,
            episodes,
            rawOutline,
            rawEmotionCurve,
            rawPacingCurve,
            rawAssetCards,
            rawPromiseRegistry,
            rawInfoReleaseMap,
            novelChapters,
            filters: streamFilters,
            activeVolumeId,
            allowAdult,
            t,
          })
        : null,
    [
      sceneGraph,
      episodes,
      rawOutline,
      rawEmotionCurve,
      rawPacingCurve,
      rawAssetCards,
      rawPromiseRegistry,
      rawInfoReleaseMap,
      novelChapters,
      streamFilters,
      activeVolumeId,
      allowAdult,
      t,
    ],
  );

  const pageStoryUnits = useMemo(
    () => extractOutlinePhasesAndUnits(rawOutline).storyUnits,
    [rawOutline],
  );

  const graphIssues = useMemo<SceneGraphIssue[]>(
    () =>
      sceneGraph && overlayToggles.validation
        ? [
            ...validateSceneGraph(sceneGraph),
            ...buildTwistFairnessIssues({
              sceneGraph,
              rawEpisodes: episodes,
              rawOutline,
              rawAssetCards,
              rawPromiseRegistry,
            }),
          ]
        : [],
    [
      sceneGraph,
      overlayToggles.validation,
      episodes,
      rawOutline,
      rawAssetCards,
      rawPromiseRegistry,
    ],
  );

  const editingLine: SceneLine | null = useMemo(
    () =>
      editingLineId && sceneGraph
        ? (sceneGraph.lines.find((l) => l.id === editingLineId) ?? null)
        : null,
    [editingLineId, sceneGraph],
  );

  useEffect(() => {
    if (!isActive || !linkSourceNodeId) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setLinkSourceNodeId(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive, linkSourceNodeId]);

  const lineNameById = useMemo(
    () => new Map((sceneGraph?.lines ?? []).map((l) => [l.id, l.name] as const)),
    [sceneGraph?.lines],
  );

  return (
    <div className="structure-v3-shell" data-structure-layout="v3">
      <StructureToolbar
        activeTab={activeTab}
        macroAlertCount={macroAlertCount}
        isSandboxShowcase={handlers.isSandboxShowcase}
        onSelectTab={setActiveTab}
        onOpenMacroReview={() => setMacroReviewOpen(true)}
        onCreateScene={() => handlers.guardEditable() && setCreateSceneOpen(true)}
        onCreateLine={() => void handlers.handleCreateLine()}
        onCreatePromise={() => setActiveTab('promises')}
        tOr={tOr}
      />
      <SceneGraphLockBanner isSandboxShowcase={handlers.isSandboxShowcase} t={t} />
      {structureChapterFocus !== null && (
        <div className="structure-v3-focus-banner" data-structure-focus-banner="true">
          <span>
            {structureChapterFocus.chapterFrom === structureChapterFocus.chapterTo
              ? tOr('structure.v3.focusSingle', '聚焦第 {n} 章 {label}', {
                  n: structureChapterFocus.chapterFrom + 1,
                  label: structureChapterFocus.label ?? '',
                })
              : tOr('structure.v3.focusRange', '聚焦第 {from}–{to} 章 {label}', {
                  from: structureChapterFocus.chapterFrom + 1,
                  to: structureChapterFocus.chapterTo + 1,
                  label: structureChapterFocus.label ?? '',
                })}
          </span>
          <div className="structure-v3-focus-banner__actions">
            <Button
              size={controlSize.compact}
              appearance="subtle"
              onClick={() =>
                jumpToOutlineFromStructure(
                  resolveOutlineJumpFromFocus(structureChapterFocus, episodes, pageStoryUnits),
                )
              }
            >
              {tOr('structure.v3.returnOutline', '返回大纲')}
            </Button>
            <Button
              size={controlSize.compact}
              appearance="subtle"
              icon={<FluentIcon name="close" width={12} height={12} />}
              onClick={clearStructureChapterFocus}
            >
              {tOr('structure.v3.clearFocus', '清除')}
            </Button>
          </div>
        </div>
      )}

      <div className="structure-v3-workspace closure-detail-host">
        <div className="structure-v3-main">
          {activeTab === 'stream' && (
            <div className="structure-v3-body">
              {hasGraph && sceneGraph && streamModel ? (
                <>
                  <StreamToolbar
                    model={streamModel}
                    streamViewMode={streamViewMode}
                    activeVolumeId={activeVolumeId}
                    filters={streamFilters}
                    pendingCount={streamModel.pendingCount}
                    showValidation={overlayToggles.validation}
                    showEmotion={overlayToggles.emotion}
                    showPacing={overlayToggles.pacing}
                    showSpatial={showSpatial}
                    showUndercurrent={showUndercurrent}
                    onChangeViewMode={setStreamViewMode}
                    onSelectVolume={setActiveVolumeId}
                    onJumpToWrittenAnchor={() =>
                      streamModel.writtenChapterIndex !== null &&
                      handlers.scrollToChapter(streamModel.writtenChapterIndex)
                    }
                    onUpdateFilters={setStreamFilters}
                    onResetFilters={resetStreamFilters}
                    onToggleLineHidden={toggleStreamLineHidden}
                    onToggleOverlay={handlers.handleToggleOverlay}
                    onOpenPendingTray={() => setPendingTrayOpen(true)}
                    tOr={tOr}
                  />

                  {linkSourceNodeId && (
                    <div className="stream-link-bar" data-testid="stream-link-mode-bar">
                      <span>
                        {tOr(
                          'structure.v3.linkModeHint',
                          '正在连接因果边：请点击目标场次（按 Esc 取消）',
                        )}
                      </span>
                      <Button
                        size="small"
                        appearance="subtle"
                        onClick={() => setLinkSourceNodeId(null)}
                      >
                        {tOr('structure.v3.cancel', '取消')}
                      </Button>
                    </div>
                  )}

                  {streamViewMode === 'ribbon' ? (
                    <BirdsEyeRibbonView
                      model={streamModel}
                      onJumpToChapter={handlers.handleJumpToStreamChapter}
                      onSwitchToTracks={() => setStreamViewMode('tracks')}
                      tOr={tOr}
                    />
                  ) : (
                    <StreamScoreView
                      model={streamModel}
                      sceneGraph={sceneGraph}
                      selectedNodeId={selectedNodeId}
                      collapsedUnitIds={collapsedUnitIds}
                      showEmotion={overlayToggles.emotion}
                      showValidation={overlayToggles.validation}
                      showUndercurrent={showUndercurrent}
                      graphIssues={graphIssues}
                      spatialIssues={
                        showSpatial || overlayToggles.validation ? atlasContinuityIssues : []
                      }
                      worldSimDashboard={worldSimDashboard}
                      isSandboxShowcase={handlers.isSandboxShowcase}
                      linkSourceNodeId={linkSourceNodeId}
                      onSelectNode={setSelectedNodeId}
                      onStartLink={setLinkSourceNodeId}
                      onCompleteLink={handlers.handleCompleteLink}
                      onToggleUnit={toggleUnitCollapsed}
                      onOpenPlotlineDrawer={setEditingLineId}
                      onToggleLineHidden={toggleStreamLineHidden}
                      onQuickCreateScene={handlers.handleQuickCreateScene}
                      onInsertChapterAfter={handlers.handleInsertChapterAfter}
                      onDropSceneToLane={handlers.handleDropSceneToLane}
                      scrollRef={scrollRef}
                      targetChapterIndex={handlers.targetChapterIndex}
                      targetScrollSeq={handlers.targetScrollSeq}
                      tOr={tOr}
                    />
                  )}
                </>
              ) : (
                <TimelineEmptyState
                  onCreateScene={
                    handlers.isSandboxShowcase ? undefined : () => setCreateSceneOpen(true)
                  }
                />
              )}
            </div>
          )}

          {activeTab === 'flow' && (
            <div className="structure-v3-body">
              <FlowWorkbenchTab
                onSelectScene={(sceneId) => setSelectedNodeId(sceneId)}
                onJumpToStreamChapter={(chapterIndex) =>
                  handlers.handleJumpToStreamChapter(chapterIndex)
                }
              />
            </div>
          )}

          {activeTab === 'time' && (
            <div className="structure-v3-body">
              <LiteraryTimeTab onSelectScene={(sceneId) => setSelectedNodeId(sceneId)} />
            </div>
          )}

          {activeTab === 'promises' && (
            <div className="structure-v3-body">
              <PromisesAndArcsTab
                onSelectScene={(sceneId) => setSelectedNodeId(sceneId)}
                onJumpToSettingCard={handlers.handleJumpToSettingCard}
              />
            </div>
          )}
        </div>
        {hasGraph && <SceneDetailPane isActive={isActive} />}
      </div>

      <CreateSceneDialog
        open={createSceneOpen}
        onOpenChange={setCreateSceneOpen}
        sceneGraph={sceneGraph}
        episodes={episodes}
        focusedLineId={focusedLineId}
        onCreated={(sceneId) => setSelectedNodeId(sceneId)}
      />

      <StreamPlotlineDrawer
        line={editingLine}
        sceneGraph={sceneGraph}
        open={Boolean(editingLine)}
        readOnly={handlers.isSandboxShowcase}
        onClose={() => setEditingLineId(null)}
        onSave={async (patch) => {
          await applyActions([{ op: 'update_line', line: patch }]);
        }}
        tOr={tOr}
        t={t}
      />

      <StreamPendingTray
        open={pendingTrayOpen}
        pendingNodes={streamModel?.pendingNodes ?? []}
        lineNameById={lineNameById}
        readOnly={handlers.isSandboxShowcase}
        onClose={() => setPendingTrayOpen(false)}
        onSelectNode={(nodeId) => {
          setSelectedNodeId(nodeId);
          setPendingTrayOpen(false);
        }}
        onUnscheduleNode={handlers.handleUnscheduleNode}
        onAssignFirstChapter={(nodeId) => {
          const lineId = sceneGraph?.lines[0]?.id ?? '';
          if (lineId) handlers.handleDropSceneToLane(nodeId, 0, lineId, 0);
        }}
        tOr={tOr}
      />

      <StructureMacroReviewDrawer
        open={macroReviewOpen}
        readOnly={handlers.isSandboxShowcase}
        onClose={() => setMacroReviewOpen(false)}
        onNavigateChapter={(chapterId) => {
          const idx = episodes.find((e) => e.id === chapterId)?.index;
          if (typeof idx === 'number') handlers.handleJumpToStreamChapter(idx);
        }}
      />
    </div>
  );
}
