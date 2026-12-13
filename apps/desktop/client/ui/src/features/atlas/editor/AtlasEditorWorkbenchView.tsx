import {
  memo,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ownValue,
  type AtlasCommand,
  type AtlasDelta,
  type Camera2,
} from '@closure/shared-contracts/atlas';
import type { AtlasEntryMatch } from '@closure/shared-contracts/contracts/atlas-workspace';
import { Tab, TabList } from '../../../shared/components/fluent';
import type { AtlasCameraStore } from '../atlasCameraStore';
import { AtlasCanvas } from '../AtlasCanvas';
import { AtlasFilesFeedback } from '../AtlasFilesPanel';
import { AtlasEntryPanel } from '../AtlasEntryPanel';
import { AtlasInspectorDrawer, type AtlasRouteResult } from '../AtlasInspectorDrawer';
import { AtlasTemporalBar } from '../AtlasTemporalBar';
import {
  AtlasOnboardingGuide,
  AtlasUnmappedPlacesPill,
  type BookGrowthDraft,
} from '../AtlasOnboardingGuide';
import type { AtlasHorizonViewMode, WorldMapTarget } from '../../../shared/store/panelsSlice';
import {
  fitCamera,
  geometryDeltas,
  projectEditPreviews,
  TOOLS,
  type EditorTool,
} from '../editorModel';
import type { AtlasOverlayVisibility, AtlasPaintRouteOverlay } from '../paintAtlas';
import type { AtlasLocale, useAtlasMessages } from '../messages';
import type { AtlasEditorPort, AtlasFilePort } from '../ports';
import type { useAtlasSession } from '../useAtlasSession';
import { TOPOLOGY_TOOLS, type AtlasProjectedMetricConfig } from './atlasEditorTypes';
import type { useAtlasEcosystemProjection } from './useAtlasEcosystemProjection';
import type { useAtlasPaintScene } from './useAtlasPaintScene';
import type { useAtlasBaseImage } from './useAtlasBaseImage';
import type { useAtlasGeometryEditing } from './useAtlasGeometryEditing';
import type { useAtlasTerrainGeneration } from './useAtlasTerrainGeneration';
import type { useAtlasAuthoringActions } from './useAtlasAuthoringActions';
import type { useAtlasFileBridge } from './useAtlasFileBridge';
import { AtlasEditorHeaderControls } from './AtlasEditorHeaderControls';
import { AtlasEditorCanvasOverlays } from './AtlasEditorCanvasOverlays';
import { AtlasTerrainGeneratorDrawer } from './AtlasTerrainGeneratorDrawer';
import { AtlasBaseImagePrecisionDrawer } from './AtlasBaseImagePrecisionDrawer';
import { AtlasSessionDiagnostics } from './AtlasSessionDiagnostics';
import { AtlasEditorHierarchyPane } from './AtlasEditorHierarchyPane';
import { AtlasEditorToolstrip } from './AtlasEditorToolstrip';
import { AtlasEditorDrawStrip } from './AtlasEditorDrawStrip';

type PaintScene = ReturnType<typeof useAtlasPaintScene>;
type AtlasFileBridge = ReturnType<typeof useAtlasFileBridge>;
type AtlasWorkspaceDoc = NonNullable<ReturnType<typeof useAtlasSession>['workspace']>;
type AtlasHistoryEntry = AtlasWorkspaceDoc['history'][number];

export interface AtlasEditorWorkbenchViewProps {
  editorRootRef: RefObject<HTMLDivElement | null>;
  userToggledDirectoryRef: MutableRefObject<boolean>;
  panel: string;
  setPanel: Dispatch<SetStateAction<string>>;
  helpId: string;
  embeddedInWorkspace: boolean;
  embeddedHeaderSlot: HTMLElement | null;
  modeTabs: ReactNode;
  workspace: AtlasWorkspaceDoc;
  effectiveWorkspace: AtlasWorkspaceDoc;
  displayWorkspace: AtlasWorkspaceDoc | undefined;
  scene: PaintScene;
  floorId: string;
  setMapId: Dispatch<SetStateAction<string>>;
  setLayerId: Dispatch<SetStateAction<string>>;
  directoryOpen: boolean;
  setDirectoryOpen: Dispatch<SetStateAction<boolean>>;
  inspectorOpen: boolean;
  setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  selection: string[];
  selectedConnectionId: string | null;
  multi: boolean;
  setMulti: Dispatch<SetStateAction<boolean>>;
  viewport: { width: number; height: number };
  setViewport: Dispatch<SetStateAction<{ width: number; height: number }>>;
  overlays: Required<AtlasOverlayVisibility>;
  setOverlays: Dispatch<SetStateAction<Required<AtlasOverlayVisibility>>>;
  overlayMenuOpen: boolean;
  setOverlayMenuOpen: Dispatch<SetStateAction<boolean>>;
  layoutMenuOpen: boolean;
  setLayoutMenuOpen: Dispatch<SetStateAction<boolean>>;
  temporalMode: 'baseline' | 'playback';
  setTemporalMode: Dispatch<SetStateAction<'baseline' | 'playback'>>;
  asOfChapterOrdinal: number | undefined;
  setAsOfChapterOrdinal: Dispatch<SetStateAction<number | undefined>>;
  resolveFocusedPovChapterOrdinal: () => number | undefined;
  horizonMode: AtlasHorizonViewMode;
  handleHorizonModeChange: (next: AtlasHorizonViewMode) => void;
  viewpointId: string | undefined;
  setViewpointId: Dispatch<SetStateAction<string | undefined>>;
  showLockedOutline: boolean;
  setShowLockedOutline: Dispatch<SetStateAction<boolean>>;
  onOpenQualifiedAudit?: () => void;
  playbackLocked: boolean;
  playbackDragHintVisible: boolean;
  setPlaybackDragHintVisible: Dispatch<SetStateAction<boolean>>;
  undercurrentOpen: boolean;
  handleToggleUndercurrent: () => void;
  activeRouteResult: AtlasRouteResult | null;
  setActiveRouteResult: Dispatch<SetStateAction<AtlasRouteResult | null>>;
  unitFootprintOverlay: (AtlasPaintRouteOverlay & { unitId?: string }) | null;
  setUnitFootprintOverlay: Dispatch<
    SetStateAction<(AtlasPaintRouteOverlay & { unitId?: string }) | null>
  >;
  inquiryPreviewOverlay: AtlasPaintRouteOverlay | null;
  setInquiryPreviewOverlay: Dispatch<SetStateAction<AtlasPaintRouteOverlay | null>>;
  phaseHighlightObjectIds: ReadonlySet<string> | undefined;
  setPhaseHighlightObjectIds: Dispatch<SetStateAction<ReadonlySet<string> | undefined>>;
  projectedMetricConfig: AtlasProjectedMetricConfig | null;
  setProjectedMetricConfig: Dispatch<SetStateAction<AtlasProjectedMetricConfig | null>>;
  onboardingDraft: BookGrowthDraft | null;
  setOnboardingDraft: Dispatch<SetStateAction<BookGrowthDraft | null>>;
  readOnly: boolean;
  demoReadOnly: boolean;
  blocked: boolean;
  retryBlocked: boolean;
  editable: boolean;
  canDraw: boolean;
  contextAvailable: boolean;
  candidateStale: boolean;
  undoTarget: AtlasHistoryEntry | undefined;
  redoTarget: AtlasHistoryEntry | undefined;
  onRetryLastEdit: () => void;
  cameraStore: AtlasCameraStore;
  handleSetCamera: Dispatch<SetStateAction<Camera2>>;
  retainCanvas: AtlasFileBridge['retainCanvas'];
  trackedFilePort: AtlasFilePort | undefined;
  filesController: AtlasFileBridge['filesController'];
  effectiveHost: AtlasFileBridge['effectiveHost'];
  choose: (ids: string[]) => void;
  selectObjectById: (objectId: string | null) => void;
  selectConnectionById: (connectionId: string | null) => void;
  focusEntry: (match: AtlasEntryMatch) => void;
  run: (
    deltas: AtlasDelta[],
    after?: () => void,
    editIntent?: AtlasCommand['intent'],
  ) => Promise<void>;
  port: AtlasEditorPort;
  projectPath: string;
  entry?: WorldMapTarget;
  locale?: AtlasLocale;
  session: ReturnType<typeof useAtlasSession>;
  ecosystem: ReturnType<typeof useAtlasEcosystemProjection>;
  geo: ReturnType<typeof useAtlasGeometryEditing>;
  baseImage: ReturnType<typeof useAtlasBaseImage>;
  terrainGen: ReturnType<typeof useAtlasTerrainGeneration>;
  authoring: ReturnType<typeof useAtlasAuthoringActions>;
  m: ReturnType<typeof useAtlasMessages>;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Memoized visual workbench body for AtlasEditor (W4A god-file thinning).
 * Isolates header/temporal/drawer/canvas/inspector rendering from orchestration hooks.
 */
export const AtlasEditorWorkbenchView = memo(function AtlasEditorWorkbenchView({
  editorRootRef,
  userToggledDirectoryRef,
  panel,
  setPanel,
  helpId,
  embeddedInWorkspace,
  embeddedHeaderSlot,
  modeTabs,
  workspace,
  effectiveWorkspace,
  displayWorkspace,
  scene,
  floorId,
  setMapId,
  setLayerId,
  directoryOpen,
  setDirectoryOpen,
  inspectorOpen,
  setInspectorOpen,
  selection,
  selectedConnectionId,
  multi,
  setMulti,
  viewport,
  setViewport,
  overlays,
  setOverlays,
  overlayMenuOpen,
  setOverlayMenuOpen,
  layoutMenuOpen,
  setLayoutMenuOpen,
  temporalMode,
  setTemporalMode,
  asOfChapterOrdinal,
  setAsOfChapterOrdinal,
  resolveFocusedPovChapterOrdinal,
  horizonMode,
  handleHorizonModeChange,
  viewpointId,
  setViewpointId,
  showLockedOutline,
  setShowLockedOutline,
  onOpenQualifiedAudit,
  playbackLocked,
  playbackDragHintVisible,
  setPlaybackDragHintVisible,
  undercurrentOpen,
  handleToggleUndercurrent,
  activeRouteResult,
  setActiveRouteResult,
  unitFootprintOverlay,
  setUnitFootprintOverlay,
  inquiryPreviewOverlay,
  setInquiryPreviewOverlay,
  phaseHighlightObjectIds,
  setPhaseHighlightObjectIds,
  projectedMetricConfig,
  setProjectedMetricConfig,
  onboardingDraft,
  setOnboardingDraft,
  readOnly,
  demoReadOnly,
  blocked,
  retryBlocked,
  editable,
  canDraw,
  contextAvailable,
  candidateStale,
  undoTarget,
  redoTarget,
  onRetryLastEdit,
  cameraStore,
  handleSetCamera,
  retainCanvas,
  trackedFilePort,
  filesController,
  effectiveHost,
  choose,
  selectObjectById,
  selectConnectionById,
  focusEntry,
  run,
  port,
  projectPath,
  entry,
  locale,
  session,
  ecosystem,
  geo,
  baseImage,
  terrainGen,
  authoring,
  m,
  t,
}: AtlasEditorWorkbenchViewProps) {
  const {
    momentProjection,
    maps,
    map,
    layers,
    layer,
    mapFloors,
    activeFloor,
    activeFrame,
    viewMode,
    selectedObject,
    items,
    mapConnections,
    hiddenConnectionIds,
    undercurrentHasData,
    memoPaintOptions,
    unmappedPlaces,
  } = scene;

  const mapObjects = Object.values(effectiveWorkspace.objects).filter(
    (object) =>
      object.domainId === map?.domainId &&
      object.floorId === activeFloor &&
      (!activeFrame ||
        (object.frameId ??
          (object.floorId
            ? ownValue(effectiveWorkspace.floors, object.floorId)?.frameId
            : undefined)) === activeFrame),
  );
  const features = Object.values(effectiveWorkspace.features).filter(
    (feature) =>
      feature.mapId === map?.mapId &&
      (feature.objectId || (feature.floorId ?? map?.floorId) === activeFloor),
  );

  const visibleTools = demoReadOnly
    ? (['select', 'pan'] as const)
    : viewMode === 'topology' || viewMode === 'floor'
      ? TOPOLOGY_TOOLS
      : TOOLS;

  const toolDisplayLabel = (toolEntry: EditorTool): string => {
    if (viewMode === 'topology' || viewMode === 'floor') {
      if (toolEntry === 'point') return t('atlas.viewMode.addPlaceCard');
      if (toolEntry === 'polyline') return t('atlas.viewMode.connectPassage');
      if (toolEntry === 'polygon') return t('atlas.viewMode.drawZoneFrame');
      if (toolEntry === 'label') return t('atlas.viewMode.annotate');
    }
    return m.tool[toolEntry];
  };

  const activeFrameDoc = activeFrame ? ownValue(effectiveWorkspace.frames, activeFrame) : undefined;
  const scaleChipText =
    activeFrameDoc?.spaceKind === 'metric' && activeFrameDoc.unit
      ? `${m.scaleKnown}: ${activeFrameDoc.unit}`
      : m.scaleUnknown;

  const editorHeaderControls = (
    <AtlasEditorHeaderControls
      workspace={workspace}
      maps={maps}
      map={map}
      embeddedInWorkspace={embeddedInWorkspace}
      readOnly={readOnly}
      demoReadOnly={demoReadOnly}
      blocked={blocked}
      retryBlocked={retryBlocked}
      hasUnsubmittedGeometry={geo.hasUnsubmittedGeometry}
      hasCandidate={Boolean(session.candidate)}
      hasGeneratePort={Boolean(port.generate)}
      generationCompatible={terrainGen.generationCompatible}
      template={terrainGen.template}
      selectionCount={selection.length}
      cameraStore={cameraStore}
      busy={session.busy}
      receipt={session.receipt}
      canRetry={session.canRetry}
      recoveryKind={session.recovery?.kind}
      managedImagePending={session.managedImagePending}
      canReplayManagedImage={session.canReplayManagedImage}
      archivePending={session.archivePending}
      canReplayArchive={session.canReplayArchive}
      undoTarget={undoTarget}
      redoTarget={redoTarget}
      genrePresetOpen={terrainGen.genrePresetOpen}
      setGenrePresetOpen={terrainGen.setGenrePresetOpen}
      activeGenrePreset={terrainGen.activeGenrePreset}
      activeGenrePresetId={terrainGen.activeGenrePresetId}
      recommendedAtlasPreset={ecosystem.recommendedAtlasPreset}
      rankedAtlasPresets={ecosystem.rankedAtlasPresets}
      onApplyGenrePreset={terrainGen.handleApplyGenrePreset}
      genPopoverOpen={terrainGen.genPopoverOpen}
      setGenPopoverOpen={terrainGen.setGenPopoverOpen}
      onSwitchMap={(nextMapId) => void authoring.switchMap(nextMapId)}
      onRetryLastEdit={onRetryLastEdit}
      onReload={() => void session.reload()}
      onUndo={(opId) => void session.restore('undo', opId)}
      onRedo={(undoOf) => void session.restore('redo', undoOf)}
      onRequestGeneration={() => void terrainGen.requestGeneration()}
      filesController={trackedFilePort ? filesController : undefined}
      m={m}
      t={t}
    />
  );

  const hasCanvasTopOverlay = Boolean(
    onboardingDraft ||
      (baseImage.cornerAlignActive && baseImage.cornerAlignPlacement) ||
      inquiryPreviewOverlay ||
      unitFootprintOverlay ||
      activeRouteResult ||
      (phaseHighlightObjectIds && phaseHighlightObjectIds.size > 0) ||
      projectedMetricConfig ||
      (playbackDragHintVisible && playbackLocked),
  );

  const canvasTopOverlay = (
    <AtlasEditorCanvasOverlays
      undercurrentOpen={undercurrentOpen}
      undercurrentHasData={undercurrentHasData}
      onboardingDraft={onboardingDraft}
      blocked={blocked}
      onAdoptOnboardingDraft={authoring.adoptOnboardingDraft}
      onDiscardOnboardingDraft={() => {
        setOnboardingDraft(null);
        setMapId('');
      }}
      cornerAlignActive={baseImage.cornerAlignActive}
      cornerAlignPlacement={baseImage.cornerAlignPlacement}
      setCornerAlignPlacement={baseImage.setCornerAlignPlacement}
      authorImage={baseImage.authorImage}
      imageSize={baseImage.imageSize}
      items={items}
      cameraStore={cameraStore}
      viewport={viewport}
      precisionBaseImageOpen={baseImage.precisionBaseImageOpen}
      onTogglePrecisionBaseImage={() => {
        baseImage.syncCornerAlignToPrecisionPoints();
        baseImage.setPrecisionBaseImageOpen((v) => !v);
      }}
      onCommitCornerAlign={baseImage.commitCornerAlign}
      onCancelCornerAlign={baseImage.cancelCornerAlign}
      inquiryPreviewOverlay={inquiryPreviewOverlay}
      onClearInquiryPreview={() => setInquiryPreviewOverlay(null)}
      unitFootprintOverlay={unitFootprintOverlay}
      storyUnitTitleById={ecosystem.storyUnitTitleById}
      onClearUnitFootprint={() => setUnitFootprintOverlay(null)}
      activeRouteResult={activeRouteResult}
      onClearActiveRoute={() => setActiveRouteResult(null)}
      phaseHighlightObjectIds={phaseHighlightObjectIds}
      onClearPhaseHighlight={() => setPhaseHighlightObjectIds(undefined)}
      projectedMetricConfig={projectedMetricConfig}
      resolvedProjectedMetricLabel={ecosystem.resolvedProjectedMetric?.label}
      onClearProjectedMetric={() => setProjectedMetricConfig(null)}
      playbackDragHintVisible={playbackDragHintVisible}
      playbackLocked={playbackLocked}
      onBackToBaseline={() => {
        setTemporalMode('baseline');
        setPlaybackDragHintVisible(false);
      }}
      onDismissPlaybackDragHint={() => setPlaybackDragHintVisible(false)}
      t={t}
    />
  );

  const canvasBottomLeftOverlay =
    maps.length > 0 && !demoReadOnly && !onboardingDraft && unmappedPlaces.length > 0 ? (
      <AtlasUnmappedPlacesPill
        unmappedPlaces={unmappedPlaces}
        disabled={blocked || playbackLocked}
        onPlaceSingle={(place) => authoring.placeBookPlacesOnMap([place])}
        onPlaceAllOnEdge={(places) => authoring.placeBookPlacesOnMap(places)}
        locale={locale}
      />
    ) : undefined;

  return (
    <div
      ref={editorRootRef}
      className="atlas-editor"
      data-panel={panel}
      data-view-mode={viewMode}
      onKeyDown={geo.keyDown}
    >
      {embeddedInWorkspace ? (
        embeddedHeaderSlot ? (
          createPortal(editorHeaderControls, embeddedHeaderSlot)
        ) : null
      ) : (
        <header className="atlas-header">
          <div className="atlas-header-primary">
            <h1>
              {m.title}
              {map && maps.length <= 1 && map.title.trim() && map.title.trim() !== m.title.trim()
                ? ` · ${map.title}`
                : ''}
            </h1>
            {modeTabs}
          </div>
          {editorHeaderControls}
        </header>
      )}

      {/* Unified Live Temporal + Dual Fog-of-War Control Bar */}
      <AtlasTemporalBar
        mode={temporalMode}
        onModeChange={(next) => {
          setTemporalMode(next);
          if (next === 'baseline') {
            setPlaybackDragHintVisible(false);
          } else if (asOfChapterOrdinal === undefined) {
            setAsOfChapterOrdinal(resolveFocusedPovChapterOrdinal());
          }
        }}
        chapters={ecosystem.temporalChapters}
        volumes={ecosystem.temporalVolumes}
        eventTicks={momentProjection?.eventTicks ?? []}
        asOfChapterOrdinal={asOfChapterOrdinal}
        onAsOfChapterChange={setAsOfChapterOrdinal}
        horizonMode={horizonMode}
        onHorizonModeChange={handleHorizonModeChange}
        viewpointId={viewpointId}
        onViewpointChange={setViewpointId}
        characters={ecosystem.bookCharacters}
        showLockedOutline={showLockedOutline}
        onShowLockedOutlineChange={setShowLockedOutline}
        onOpenQualifiedAudit={onOpenQualifiedAudit}
        locale={locale}
        disabled={session.loading}
      />

      {!demoReadOnly && trackedFilePort && <AtlasFilesFeedback controller={filesController} />}

      {!demoReadOnly && (
        <AtlasTerrainGeneratorDrawer
          terrainGen={terrainGen}
          blocked={blocked}
          hasCandidate={Boolean(session.candidate)}
          hasGeneratePort={Boolean(port.generate)}
          hasUnsubmittedGeometry={geo.hasUnsubmittedGeometry}
          selectedObject={selectedObject}
          m={m}
          t={t}
        />
      )}

      {!demoReadOnly && map?.baseImageRef && (
        <AtlasBaseImagePrecisionDrawer
          map={map}
          baseImage={baseImage}
          blocked={blocked}
          busy={session.busy}
          hasCandidate={Boolean(session.candidate)}
          m={m}
        />
      )}

      {entry && (
        <AtlasEntryPanel
          entry={entry}
          workspace={workspace}
          port={port}
          messages={m}
          disabled={!contextAvailable || session.loading || session.busy}
          onFocus={focusEntry}
        />
      )}

      <AtlasSessionDiagnostics
        session={session}
        workspace={workspace}
        previews={geo.previews}
        geometryStale={geo.geometryStale}
        candidateStale={candidateStale}
        blocked={blocked}
        retryBlocked={retryBlocked}
        hasAdoptGenerationPort={Boolean(port.adoptGeneration)}
        onRebaseGeometry={geo.rebasePreviews}
        m={m}
      />

      <TabList
        size="small"
        className="atlas-panel-tabs"
        selectedValue={panel}
        onTabSelect={(_, data) => setPanel(String(data.value))}
        aria-label={m.title}
      >
        <Tab value="map">{m.map}</Tab>
        <Tab value="objects">{m.objects}</Tab>
      </TabList>

      {/* Main Flex Sandbox Body: Left Collapsible Hierarchy + Center Adaptive Canvas + Single-Layer Right AtlasInspectorDrawer */}
      <div className="atlas-body closure-detail-host">
        {directoryOpen && (
          <AtlasEditorHierarchyPane
            workspace={workspace}
            maps={maps}
            map={map}
            mapFloors={mapFloors}
            floorId={floorId}
            layers={layers}
            layer={layer}
            mapObjects={mapObjects}
            features={features}
            momentProjection={momentProjection}
            overlays={overlays}
            selection={selection}
            multi={multi}
            setMulti={setMulti}
            addingSection={authoring.addingSection}
            setAddingSection={authoring.setAddingSection}
            newMap={authoring.newMap}
            setNewMap={authoring.setNewMap}
            newFloor={authoring.newFloor}
            setNewFloor={authoring.setNewFloor}
            newLayer={authoring.newLayer}
            setNewLayer={authoring.setNewLayer}
            demoReadOnly={demoReadOnly}
            blocked={blocked}
            displayName={port.displayName}
            onSubmitNewMap={authoring.submitNewMap}
            onSubmitNewFloor={authoring.submitNewFloor}
            onSubmitNewLayer={authoring.submitNewLayer}
            onSwitchMap={(nextMapId) => void authoring.switchMap(nextMapId)}
            onSwitchFloor={authoring.switchFloor}
            onSelectLayer={setLayerId}
            onToggleLayerVisible={(entryItem, visible) =>
              void run(
                [
                  {
                    op: 'put',
                    collection: 'layers',
                    id: entryItem.layerId,
                    value: { ...entryItem, visible },
                  },
                ],
                undefined,
                'design_revision',
              )
            }
            onToggleLayerLocked={(entryItem, locked) =>
              void run(
                [
                  {
                    op: 'put',
                    collection: 'layers',
                    id: entryItem.layerId,
                    value: { ...entryItem, locked },
                  },
                ],
                undefined,
                'design_revision',
              )
            }
            onChoose={choose}
            onInitializeRegion={() => authoring.initializeWithKind('region')}
            m={m}
            t={t}
          />
        )}

        <section className="atlas-map-area" aria-label={m.map}>
          <AtlasEditorToolstrip
            directoryOpen={directoryOpen}
            onToggleDirectory={() => {
              userToggledDirectoryRef.current = true;
              setDirectoryOpen((v) => !v);
            }}
            visibleTools={visibleTools}
            tool={geo.tool}
            onSelectTool={(entryTool) => {
              geo.setTool(entryTool);
              geo.setDrawing([]);
              geo.setDrawingInput(undefined);
            }}
            toolDisplayLabel={toolDisplayLabel}
            canDraw={canDraw}
            demoReadOnly={demoReadOnly}
            viewMode={viewMode}
            mapsCount={maps.length}
            map={map}
            mapFloors={mapFloors}
            floorId={floorId}
            layoutMenuOpen={layoutMenuOpen}
            setLayoutMenuOpen={setLayoutMenuOpen}
            onApplyAutoLayout={authoring.applyAutoLayout}
            onSwitchMapViewKind={authoring.switchMapViewKind}
            onSwitchFloor={authoring.switchFloor}
            cornerAlignActive={baseImage.cornerAlignActive}
            hasAuthorImage={Boolean(baseImage.authorImage)}
            onToggleCornerAlign={() =>
              baseImage.cornerAlignActive
                ? baseImage.cancelCornerAlign()
                : baseImage.enterCornerAlign()
            }
            showGestureActions={
              !session.candidate && !onboardingDraft && Object.keys(geo.previews).length > 0
            }
            blocked={blocked}
            playbackLocked={playbackLocked}
            busy={session.busy}
            geometryStale={geo.geometryStale}
            onApplyPreviews={() => {
              const submittedIds = Object.keys(geo.previews);
              void run(geometryDeltas(workspace, geo.previews), () =>
                geo.clearSubmittedPreviews(submittedIds),
              );
            }}
            onClearPreviews={() => geo.clearSubmittedPreviews()}
            undercurrentOpen={undercurrentOpen}
            onToggleUndercurrent={handleToggleUndercurrent}
            overlayMenuOpen={overlayMenuOpen}
            setOverlayMenuOpen={setOverlayMenuOpen}
            overlays={overlays}
            setOverlays={setOverlays}
            cameraStore={cameraStore}
            onSetCamera={handleSetCamera}
            onFitAll={() =>
              handleSetCamera(
                fitCamera(
                  projectEditPreviews(items, session.candidate ? {} : geo.previews),
                  viewport.width,
                  viewport.height,
                ),
              )
            }
            onLocateSelection={() =>
              handleSetCamera(
                fitCamera(
                  projectEditPreviews(items, session.candidate ? {} : geo.previews).filter(
                    (entryItem) => selection.includes(entryItem.feature.featureId),
                  ),
                  viewport.width,
                  viewport.height,
                ),
              )
            }
            hasSelection={selection.length > 0}
            inspectorOpen={inspectorOpen}
            onToggleInspector={() => setInspectorOpen((v) => !v)}
            scaleChipText={scaleChipText}
            m={m}
            t={t}
          />

          {!demoReadOnly && geo.tool !== 'select' && geo.tool !== 'pan' && (
            <AtlasEditorDrawStrip
              geo={geo}
              toolLabel={toolDisplayLabel(geo.tool)}
              blocked={blocked}
              editable={editable}
              canDraw={canDraw}
              busy={session.busy}
              m={m}
            />
          )}

          {!maps.length && !demoReadOnly && !onboardingDraft && (
            <AtlasOnboardingGuide
              detected={ecosystem.detectedBook}
              disabled={blocked}
              onGrowFromBook={authoring.startGrowFromBook}
              onCreateBlankTopology={() => authoring.initializeWithKind('topology')}
              onCreateBlankRegion={() => authoring.initializeWithKind('region')}
              onOpenTerrainGenerator={() => {
                terrainGen.setGenPopoverOpen(true);
                terrainGen.setGenParamsOpen(true);
                if (!terrainGen.template) terrainGen.setTemplate('fantasy');
              }}
              locale={locale}
            />
          )}

          <AtlasCanvas
            onCanvas={retainCanvas}
            authorImage={baseImage.authorImage}
            imageMessages={m}
            onImageState={baseImage.retainImageState}
            items={items}
            cameraStore={cameraStore}
            setCamera={handleSetCamera}
            tool={geo.tool}
            disabled={
              blocked ||
              playbackLocked ||
              Boolean(session.candidate) ||
              Boolean(onboardingDraft) ||
              geo.geometryStale
            }
            selection={selection}
            select={choose}
            previews={session.candidate || onboardingDraft ? {} : geo.previews}
            preview={geo.changePreviews}
            drawing={session.candidate || onboardingDraft ? [] : geo.drawing}
            draw={(points) => {
              geo.setDrawing(points);
              geo.setDrawingInput(undefined);
            }}
            onSize={setViewport}
            brush={geo.brushAt}
            label={m.canvas}
            descriptionId={helpId}
            viewMode={viewMode}
            connections={mapConnections}
            hiddenConnectionIds={hiddenConnectionIds}
            selectedConnectionId={selectedConnectionId}
            onSelectConnection={selectConnectionById}
            onShiftSelectObject={authoring.handleShiftSelectObject}
            onDoubleClickObject={authoring.handleDoubleClickObject}
            cornerAlignActive={baseImage.cornerAlignActive}
            cornerAlignPlacement={baseImage.cornerAlignPlacement}
            onCornerAlignChange={baseImage.setCornerAlignPlacement}
            playbackLocked={playbackLocked}
            onPlaybackDragAttempt={() => setPlaybackDragHintVisible(true)}
            paintOptions={memoPaintOptions}
            topOverlay={hasCanvasTopOverlay ? canvasTopOverlay : undefined}
            bottomLeftOverlay={canvasBottomLeftOverlay}
          />
        </section>

        {/* Single-Layer Right Inspector Drawer (owned by w8b-ui-detail, zero nested PanelShell!) */}
        <AtlasInspectorDrawer
          open={inspectorOpen}
          onClose={() => setInspectorOpen(false)}
          workspace={displayWorkspace ?? workspace}
          projectedWorkspace={momentProjection?.projectedWorkspace}
          selectedObjectId={selectedObject?.objectId ?? null}
          selectedConnectionId={selectedConnectionId}
          routeResult={activeRouteResult}
          onRouteResultChange={setActiveRouteResult}
          asOfChapterOrdinal={temporalMode === 'playback' ? asOfChapterOrdinal : undefined}
          horizonMode={horizonMode}
          viewpointId={viewpointId}
          projectPath={projectPath}
          host={effectiveHost}
          onSelectObject={selectObjectById}
          onSelectConnection={selectConnectionById}
          onWorkspaceUpdated={() => void session.reload()}
          onEnterCornerAlign={
            map?.baseImageRef && baseImage.authorImage ? baseImage.enterCornerAlign : undefined
          }
        />
      </div>

      <span id={helpId} className="atlas-help">
        {m.help}
      </span>
    </div>
  );
});
