import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { Button, FluentIcon, Tab, TabList } from '../../shared/components/fluent';
import { createAtlasCameraStore, type AtlasCameraStore } from './atlasCameraStore';
import type {
  AtlasCommand,
  AtlasDelta,
  AtlasWorkspace,
  Camera2,
  CollectionName,
  Entity,
  HistoryEntry,
} from '@closure/shared-contracts/atlas';
import {
  ownValue,
  resolveAtlasLinearHistoryStacks,
  stableStringify,
} from '@closure/shared-contracts/atlas';
import {
  PanelBody,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import type { AtlasRouteResult } from './AtlasInspectorDrawer';
import type { BookGrowthDraft } from './AtlasOnboardingGuide';
import type { AtlasEntryMatch } from '@closure/shared-contracts/contracts/atlas-workspace';
import type {
  AtlasHorizonViewMode,
  WorldMapFocusRequest,
  WorldMapTarget,
} from '../../shared/store/panelsSlice';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { fitCamera, previewCandidate, visibleItems } from './editorModel';
import type { AtlasOverlayVisibility, AtlasPaintRouteOverlay } from './paintAtlas';
import { useAtlasMessages, type AtlasLocale } from './messages';
import type { AtlasEditorPort, AtlasFilePort } from './ports';
import type { AtlasWorkspaceHost } from './atlasWorkspaceHost';
import { useAtlasSession } from './useAtlasSession';
import {
  advanceOwnedBase,
  DEFAULT_OVERLAYS,
  type AtlasProjectedMetricConfig,
  type InputBase,
} from './editor/atlasEditorTypes';
import { useAtlasEcosystemProjection } from './editor/useAtlasEcosystemProjection';
import { useAtlasPaintScene } from './editor/useAtlasPaintScene';
import { useAtlasBaseImage } from './editor/useAtlasBaseImage';
import { useAtlasFocusRequest } from './editor/useAtlasFocusRequest';
import { useAtlasGeometryEditing } from './editor/useAtlasGeometryEditing';
import { useAtlasTerrainGeneration } from './editor/useAtlasTerrainGeneration';
import { useAtlasAuthoringActions } from './editor/useAtlasAuthoringActions';
import { useAtlasFileBridge } from './editor/useAtlasFileBridge';
import { AtlasEditorWorkbenchView } from './editor/AtlasEditorWorkbenchView';

export interface AtlasWorkspaceModeSwitch {
  value: 'author' | 'reading';
  label: string;
  authoredLabel: string;
  readingLabel: string;
  onSelect(mode: 'author' | 'reading'): void;
}

export interface AtlasEditorProps {
  projectId: string;
  projectEpoch: string | number;
  actorId: string;
  port: AtlasEditorPort;
  filePort?: AtlasFilePort;
  host?: AtlasWorkspaceHost;
  projectPath?: string;
  invalidationToken?: number;
  readOnly?: boolean;
  demoReadOnly?: boolean;
  locale?: AtlasLocale;
  refreshToken?: number;
  contextAvailable?: boolean;
  entry?: WorldMapTarget;
  focusRequest?: WorldMapFocusRequest;
  onClearFocusRequest?: (requestId: number) => void;
  onOpenQualifiedAudit?: () => void;
  undercurrentOverlayOpen?: boolean;
  onToggleUndercurrentOverlay?: (next: boolean) => void;
  workspaceMode?: AtlasWorkspaceModeSwitch;
  embeddedInWorkspace?: boolean;
  embeddedHeaderSlot?: HTMLElement | null;
}

function equalEntityBody(a: Entity | null, b: Entity | null): boolean {
  try {
    const strip = (e: Entity | null) => {
      if (!e) return null;
      const { version: _v, ...rest } = e;
      return rest;
    };
    return stableStringify(strip(a)) === stableStringify(strip(b));
  } catch {
    return false;
  }
}

/** Aligns Undo/Redo buttons with the classic linear history stacks in `commands.ts`. */
export function selectReplayableAtlasHistoryTargets(workspace: AtlasWorkspace | undefined): {
  undoTarget: HistoryEntry | undefined;
  redoTarget: HistoryEntry | undefined;
} {
  if (!workspace?.history.length) return { undoTarget: undefined, redoTarget: undefined };
  const { undoTarget, redoTarget } = resolveAtlasLinearHistoryStacks(workspace);
  const canApply = (target: HistoryEntry | undefined): HistoryEntry | undefined => {
    if (!target) return undefined;
    for (const d of target.extensionChanges ?? []) {
      const actual = (workspace.extensions ?? []).filter(
        (e) => e.namespace === d.namespace && e.schemaVersion === d.schemaVersion,
      );
      try {
        if (actual.length > 1 || stableStringify(actual[0] ?? null) !== stableStringify(d.after))
          return undefined;
      } catch {
        return undefined;
      }
    }
    for (const d of target.deltas) {
      const actual =
        ownValue(workspace[d.collection as CollectionName] as Record<string, Entity>, d.id) ?? null;
      if (!equalEntityBody(actual, d.after)) return undefined;
    }
    return target;
  };
  return { undoTarget: canApply(undoTarget), redoTarget: canApply(redoTarget) };
}

/** Host supplies a stable port and a fresh epoch for every project open. */
export function AtlasEditor(props: AtlasEditorProps) {
  return <AtlasEditorSession key={`${props.projectId}:${props.projectEpoch}`} {...props} />;
}

function AtlasEditorSession({
  projectId,
  actorId,
  port,
  filePort,
  host,
  projectPath = '',
  invalidationToken = 0,
  readOnly = false,
  demoReadOnly = false,
  locale,
  refreshToken,
  contextAvailable = true,
  entry,
  focusRequest,
  onClearFocusRequest,
  onOpenQualifiedAudit,
  undercurrentOverlayOpen: controlledUndercurrentOpen,
  onToggleUndercurrentOverlay,
  workspaceMode,
  embeddedInWorkspace = false,
  embeddedHeaderSlot = null,
}: AtlasEditorProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale ?? resolvedLocale);
  const m = useAtlasMessages(locale);
  const session = useAtlasSession(projectId, port, actorId, refreshToken);
  const workspace = session.workspace;

  const [projectedMetricConfig, setProjectedMetricConfig] =
    useState<AtlasProjectedMetricConfig | null>(null);
  const ecosystem = useAtlasEcosystemProjection(projectedMetricConfig);

  const [localUndercurrentOpen, setLocalUndercurrentOpen] = useState(false);
  const undercurrentOpen = controlledUndercurrentOpen ?? localUndercurrentOpen;
  const handleToggleUndercurrent = useCallback(() => {
    const next = !undercurrentOpen;
    if (onToggleUndercurrentOverlay) {
      onToggleUndercurrentOverlay(next);
    } else {
      setLocalUndercurrentOpen(next);
      if (next) void ecosystem.loadWorldSimDashboard();
    }
  }, [undercurrentOpen, onToggleUndercurrentOverlay, ecosystem.loadWorldSimDashboard]);

  // Core map / selection / camera state
  const editorRootRef = useRef<HTMLDivElement | null>(null);
  const userToggledDirectoryRef = useRef(false);
  const [mapId, setMapId] = useState('');
  const [floorId, setFloorId] = useState('');
  const [layerId, setLayerId] = useState('');
  const [panel, setPanel] = useState('map');
  const [directoryOpen, setDirectoryOpen] = useState(true);
  const [selection, setSelection] = useState<string[]>([]);
  const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [multi, setMulti] = useState(false);
  const [viewport, setViewport] = useState({ width: 700, height: 480 });
  const [intent, setIntent] = useState<AtlasCommand['intent']>('design_revision');
  const previewBase = useRef<InputBase | undefined>(undefined);
  const latestRevisionRef = useRef<number>(workspace?.revision ?? 0);
  if (workspace) latestRevisionRef.current = workspace.revision;
  const inputSnapshot = useRef('');
  const helpId = useId();

  const cameraStoreRef = useRef<AtlasCameraStore | null>(null);
  if (!cameraStoreRef.current) {
    cameraStoreRef.current = createAtlasCameraStore({ x: 48, y: 48, zoom: 1, rotation: 0 });
  }
  const cameraStore = cameraStoreRef.current;
  const setCamera = useCallback<Dispatch<SetStateAction<Camera2>>>(
    (next) => {
      cameraStore.set(next);
    },
    [cameraStore],
  );
  const userAdjustedCamera = useRef(false);
  const handleSetCamera = useCallback<Dispatch<SetStateAction<Camera2>>>(
    (next) => {
      userAdjustedCamera.current = true;
      cameraStore.set(next);
    },
    [cameraStore],
  );

  // Canvas-First narrow viewport behavior: auto-collapse left directory <= 1180px (preserves jsdom width===0 tests)
  useEffect(() => {
    const el = editorRootRef.current;
    if (!el) return;
    const syncNarrowLayout = () => {
      const w = el.clientWidth;
      if (w <= 0) return;
      if (w <= 1180 && !userToggledDirectoryRef.current) {
        setDirectoryOpen(false);
      } else if (w > 1180 && !userToggledDirectoryRef.current) {
        setDirectoryOpen(true);
      }
    };
    syncNarrowLayout();
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(syncNarrowLayout);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // On narrow viewports, opening the right inspector collapses left directory so canvas never shrinks to ~280px
  useEffect(() => {
    if (!inspectorOpen) return;
    const w = editorRootRef.current?.clientWidth ?? 0;
    if (w > 0 && w <= 1180) {
      setDirectoryOpen(false);
    }
  }, [inspectorOpen]);

  // Wave 8B live temporal + fog + overlays + onboarding states
  const [temporalMode, setTemporalMode] = useState<'baseline' | 'playback'>('baseline');
  const [asOfChapterOrdinal, setAsOfChapterOrdinal] = useState<number | undefined>(undefined);
  const [horizonMode, setHorizonMode] = useState<AtlasHorizonViewMode>('author');
  const [viewpointId, setViewpointId] = useState<string | undefined>(undefined);
  const [showLockedOutline, setShowLockedOutline] = useState(false);
  const [overlays, setOverlays] = useState<Required<AtlasOverlayVisibility>>(DEFAULT_OVERLAYS);
  const [overlayMenuOpen, setOverlayMenuOpen] = useState(false);
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const [activeRouteResult, setActiveRouteResult] = useState<AtlasRouteResult | null>(null);
  const [unitFootprintOverlay, setUnitFootprintOverlay] = useState<
    (AtlasPaintRouteOverlay & { unitId?: string }) | null
  >(null);
  const [inquiryPreviewOverlay, setInquiryPreviewOverlay] = useState<AtlasPaintRouteOverlay | null>(
    null,
  );
  const [phaseHighlightObjectIds, setPhaseHighlightObjectIds] = useState<
    ReadonlySet<string> | undefined
  >(undefined);
  const [onboardingDraft, setOnboardingDraft] = useState<BookGrowthDraft | null>(null);
  const [playbackDragHintVisible, setPlaybackDragHintVisible] = useState(false);

  // Combine workspace + generation candidate / onboarding draft preview
  const candidateStale = Boolean(
    session.candidate &&
      (session.candidate.baseRevision !== workspace?.revision ||
        session.candidate.sourceInvalidated),
  );
  const displayWorkspace = useMemo(() => {
    if (!workspace) return undefined;
    if (session.candidate && !candidateStale)
      return previewCandidate(workspace, session.candidate.deltas);
    if (onboardingDraft) return previewCandidate(workspace, onboardingDraft.deltas);
    return workspace;
  }, [workspace, session.candidate, candidateStale, onboardingDraft]);

  const scene = useAtlasPaintScene({
    displayWorkspace,
    temporalMode,
    asOfChapterOrdinal,
    horizonMode,
    viewpointId,
    showLockedOutline,
    episodeOrdinalById: ecosystem.episodeOrdinalById,
    promiseRevealOrdinalById: ecosystem.promiseRevealOrdinalById,
    factionLabelsById: ecosystem.factionLabelsById,
    metricByEntityId: ecosystem.metricByEntityId,
    phaseHighlightObjectIds,
    mapId,
    floorId,
    layerId,
    selection,
    selectedConnectionId,
    overlays,
    undercurrentOpen,
    worldSimDashboard: ecosystem.worldSimDashboard,
    worldSliceDetail: ecosystem.worldSliceDetail,
    characterRoles: ecosystem.characterRoles,
    unitFootprintOverlay,
    inquiryPreviewOverlay,
    activeRouteResult,
    detectedPlaces: ecosystem.detectedBook.places,
    displayName: port.displayName,
    t,
  });

  const {
    momentProjection,
    effectiveWorkspace,
    maps,
    map,
    layers,
    layer,
    activeFloor,
    activeFrame,
    viewMode,
    selectedFeature,
    selectedObject,
    items,
    mapConnections,
  } = scene;

  const retryBlocked = readOnly || session.busy || session.loading;
  const imageReadBlocked =
    session.busy ||
    session.loading ||
    Boolean(session.recovery) ||
    Boolean(session.generationRecovery) ||
    session.managedImagePending ||
    Boolean(session.managedImageStorageError) ||
    session.storyPending ||
    Boolean(session.storyStorageError) ||
    session.archivePending ||
    Boolean(session.archiveStorageError);
  const blocked = readOnly || imageReadBlocked;
  const playbackLocked = temporalMode === 'playback';

  const runWithOutcome = async (
    deltas: AtlasDelta[],
    after?: () => void,
    editIntent = intent,
  ): Promise<boolean> => {
    if (blocked) return false;
    return await session.edit(deltas, editIntent, (next, result) => {
      latestRevisionRef.current = next.revision;
      after?.();
      if (previewBase.current)
        previewBase.current = advanceOwnedBase(previewBase.current, next, result);
    });
  };

  const run = async (
    deltas: AtlasDelta[],
    after?: () => void,
    editIntent = intent,
  ): Promise<void> => {
    await runWithOutcome(deltas, after, editIntent);
  };

  const baseImage = useAtlasBaseImage({
    workspace,
    map,
    mapId,
    activeFrame,
    activeFloor,
    filePort,
    contextAvailable,
    imageReadBlocked,
    blocked,
    hasCandidate: Boolean(session.candidate),
    invalidationToken,
    items,
    cameraStore,
    viewport,
    run,
  });

  const selectedLocked = Boolean(
    selectedObject?.locks?.length ||
      (selectedFeature && ownValue(workspace?.layers ?? {}, selectedFeature.layerId)?.locked),
  );
  const editable =
    !blocked && !playbackLocked && !selectedLocked && !session.candidate && !onboardingDraft;
  const plane = Boolean(
    map && ownValue(effectiveWorkspace?.domains ?? {}, map.domainId)?.geometryKind === 'plane',
  );
  const canDraw = Boolean(
    !blocked &&
      !playbackLocked &&
      plane &&
      layer &&
      !layer.locked &&
      !session.candidate &&
      !onboardingDraft,
  );

  const { trackedFilePort, effectiveHost, retainCanvas, filesController } = useAtlasFileBridge({
    projectId,
    invalidationToken,
    port,
    filePort,
    host,
    workspace,
    map,
    plane,
    activeFrame,
    activeFloor,
    authorImage: baseImage.authorImage,
    imagePainted: baseImage.imagePainted,
    demoReadOnly,
    blocked,
    contextAvailable,
    hasOnboardingDraft: Boolean(onboardingDraft),
    session,
    previewBase,
    m,
  });

  // Demo showcase initial focus
  const demoSelectedOnce = useRef(false);
  useEffect(() => {
    if (!demoReadOnly || !map || !items.length || entry || focusRequest) return;
    if (!userAdjustedCamera.current && viewport.width > 120 && viewport.height > 120) {
      setCamera(fitCamera(items, viewport.width, viewport.height));
    }
    if (!demoSelectedOnce.current && workspace && ownValue(workspace.features, 'feat-belltower')) {
      demoSelectedOnce.current = true;
      setSelection(['feat-belltower']);
    }
  }, [
    demoReadOnly,
    map,
    items,
    viewport.width,
    viewport.height,
    entry,
    focusRequest,
    workspace,
    setCamera,
  ]);

  const { undoTarget, redoTarget } = useMemo(
    () => selectReplayableAtlasHistoryTargets(workspace),
    [workspace],
  );

  const choose = useCallback(
    (ids: string[]) => {
      setSelection(ids);
      if (ids.length > 0) {
        setSelectedConnectionId(null);
        setInspectorOpen(true);
      }
      const feature = ownValue(workspace?.features ?? {}, ids[0] ?? '');
      const object = feature?.objectId
        ? ownValue(workspace?.objects ?? {}, feature.objectId)
        : ownValue(workspace?.objects ?? {}, (ids[0] ?? '').replace(/^object:/, ''));
      setIntent(object && object.adoption !== 'adopted' ? object.adoption : 'design_revision');
    },
    [workspace],
  );

  const selectObjectById = useCallback(
    (objectId: string | null) => {
      if (!objectId) {
        setSelection([]);
        return;
      }
      const feat =
        Object.values(effectiveWorkspace?.features ?? {}).find(
          (f) => f.objectId === objectId && (!map || f.mapId === map.mapId),
        ) ?? Object.values(effectiveWorkspace?.features ?? {}).find((f) => f.objectId === objectId);
      if (feat) {
        if (map && feat.mapId !== map.mapId) setMapId(feat.mapId);
        choose([feat.featureId]);
      } else {
        choose([`object:${objectId}`]);
      }
    },
    [effectiveWorkspace, map, choose],
  );

  const selectConnectionById = useCallback((connectionId: string | null) => {
    setSelectedConnectionId(connectionId);
    if (connectionId) {
      setSelection([]);
      setInspectorOpen(true);
    }
  }, []);

  const focusEntry = (match: AtlasEntryMatch) => {
    if (!workspace) return;
    const feature = ownValue(workspace.features, match.featureId);
    if (!feature || feature.mapId !== match.mapId || feature.objectId !== match.objectId) return;
    setMapId(match.mapId);
    setFloorId(match.floorId ?? '');
    setLayerId(feature.layerId);
    choose([match.featureId]);
    setPanel('map');
    const focused = visibleItems(workspace, match.mapId, match.floorId, port.displayName).filter(
      (item) => item.feature.featureId === match.featureId,
    );
    if (focused.length) setCamera(fitCamera(focused, viewport.width, viewport.height));
  };

  const { resolveFocusedPovChapterOrdinal, handleHorizonModeChange } = useAtlasFocusRequest({
    focusRequest,
    workspace,
    map,
    maps,
    items,
    cameraStore,
    viewport,
    imageSize: baseImage.imageSize,
    displayName: port.displayName,
    activeChapterId: ecosystem.activeChapterId,
    temporalMode,
    asOfChapterOrdinal,
    temporalChapters: ecosystem.temporalChapters,
    episodeOrdinalById: ecosystem.episodeOrdinalById,
    characterRoles: ecosystem.characterRoles,
    storyUnitTitleById: ecosystem.storyUnitTitleById,
    setMapId,
    setFloorId,
    setCamera,
    setTemporalMode,
    setAsOfChapterOrdinal,
    setHorizonMode,
    setViewpointId,
    setOverlays,
    setUnitFootprintOverlay,
    setInquiryPreviewOverlay,
    setPhaseHighlightObjectIds,
    setProjectedMetricConfig,
    setCornerAlignPlacement: baseImage.setCornerAlignPlacement,
    setCornerAlignActive: baseImage.setCornerAlignActive,
    choose,
    selectObjectById,
    selectConnectionById,
    onClearFocusRequest,
    t,
  });

  const geo = useAtlasGeometryEditing({
    editorRootRef,
    workspace,
    map,
    layer,
    items,
    selectedFeature,
    selectedObject,
    activeFloor,
    activeFrame,
    viewMode,
    selection,
    intent,
    readOnly,
    demoReadOnly,
    blocked,
    playbackLocked,
    editable,
    canDraw,
    hasCandidate: Boolean(session.candidate),
    hasOnboardingDraft: Boolean(onboardingDraft),
    undoTarget,
    redoTarget,
    actorId,
    port,
    previewBase,
    setCamera,
    runWithOutcome,
    run,
    onRestore: session.restore,
    onInvalid: session.invalid,
    m,
  });

  const terrainGen = useAtlasTerrainGeneration({
    projectId,
    projectPath,
    workspace,
    map,
    layer,
    activeFrame,
    activeFloor,
    selectedObject,
    blocked,
    hasUnsubmittedGeometry: geo.hasUnsubmittedGeometry,
    hasCandidate: Boolean(session.candidate),
    onGenerate: session.generate,
    onInvalid: session.invalid,
  });

  const authoring = useAtlasAuthoringActions({
    projectId,
    workspace,
    effectiveWorkspace,
    momentProjection,
    map,
    mapId,
    floorId,
    layers,
    layer,
    activeFrame,
    activeFloor,
    items,
    mapConnections,
    selectedObject,
    multi,
    blocked,
    playbackLocked,
    hasCandidate: Boolean(session.candidate),
    onboardingDraft,
    setOnboardingDraft,
    detectedBook: ecosystem.detectedBook,
    resolvedLocale,
    locale,
    viewport,
    hasUnsubmittedGeometry: geo.hasUnsubmittedGeometry,
    flushUnsubmittedBeforeLeave: geo.flushUnsubmittedBeforeLeave,
    resetUnsavedGeometry: geo.resetUnsavedGeometry,
    resetCornerAlignState: baseImage.resetCornerAlignState,
    getCurrentInputSnapshot: () => inputSnapshot.current,
    getLatestRevision: () => latestRevisionRef.current,
    setMapId,
    setFloorId,
    setLayerId,
    setPanel,
    setSelection,
    setSelectedConnectionId,
    setInspectorOpen,
    setLayoutMenuOpen,
    setActiveRouteResult,
    setCamera,
    choose,
    selectObjectById,
    run,
    onNavigate: session.navigate,
    port,
    m,
  });

  inputSnapshot.current = JSON.stringify({
    previews: geo.previews,
    drawing: geo.drawing,
    drawingInput: geo.drawingInput,
    selection,
    newMap: authoring.newMap,
    newLayer: authoring.newLayer,
    newFloor: authoring.newFloor,
    text: geo.text,
    coordinate: geo.coordinate,
    candidateId: session.candidate?.candidateId,
  });

  const retryLastEdit = async () => {
    if (!retryBlocked) await session.retryEdit();
  };

  const modeTabs = workspaceMode ? (
    <TabList
      size="small"
      className="atlas-mode-tabs"
      selectedValue={workspaceMode.value}
      onTabSelect={(_, data) => {
        const nextMode = data.value as 'author' | 'reading';
        if (nextMode === workspaceMode.value) return;
        if (!geo.hasUnsubmittedGeometry) {
          workspaceMode.onSelect(nextMode);
          return;
        }
        void (async () => {
          const ok = await geo.flushUnsubmittedBeforeLeave();
          if (!ok) return;
          workspaceMode.onSelect(nextMode);
        })();
      }}
      aria-label={workspaceMode.label}
    >
      <Tab value="author" icon={<FluentIcon name="edit" />}>
        {workspaceMode.authoredLabel}
      </Tab>
      <Tab value="reading" icon={<FluentIcon name="book" />}>
        {workspaceMode.readingLabel}
      </Tab>
    </TabList>
  ) : null;

  if (!workspace || !effectiveWorkspace) {
    return (
      <PanelShell surface="chrome" aria-label={m.title}>
        {!embeddedInWorkspace && <PanelHeader title={m.title} extra={modeTabs} />}
        <PanelBody stateKey={session.error ? 'error' : 'loading'}>
          {session.error ? (
            <PanelError
              title={m.error}
              onRetry={() => void session.reload()}
              retryLabel={m.retry}
            />
          ) : (
            <>
              <PanelLoading label={m.loading} />
              <Button onClick={() => void session.reload()}>{m.retry}</Button>
            </>
          )}
        </PanelBody>
      </PanelShell>
    );
  }

  return (
    <AtlasEditorWorkbenchView
      editorRootRef={editorRootRef}
      userToggledDirectoryRef={userToggledDirectoryRef}
      panel={panel}
      setPanel={setPanel}
      helpId={helpId}
      embeddedInWorkspace={embeddedInWorkspace}
      embeddedHeaderSlot={embeddedHeaderSlot}
      modeTabs={modeTabs}
      workspace={workspace}
      effectiveWorkspace={effectiveWorkspace}
      displayWorkspace={displayWorkspace}
      scene={scene}
      floorId={floorId}
      setMapId={setMapId}
      setLayerId={setLayerId}
      directoryOpen={directoryOpen}
      setDirectoryOpen={setDirectoryOpen}
      inspectorOpen={inspectorOpen}
      setInspectorOpen={setInspectorOpen}
      selection={selection}
      selectedConnectionId={selectedConnectionId}
      multi={multi}
      setMulti={setMulti}
      viewport={viewport}
      setViewport={setViewport}
      overlays={overlays}
      setOverlays={setOverlays}
      overlayMenuOpen={overlayMenuOpen}
      setOverlayMenuOpen={setOverlayMenuOpen}
      layoutMenuOpen={layoutMenuOpen}
      setLayoutMenuOpen={setLayoutMenuOpen}
      temporalMode={temporalMode}
      setTemporalMode={setTemporalMode}
      asOfChapterOrdinal={asOfChapterOrdinal}
      setAsOfChapterOrdinal={setAsOfChapterOrdinal}
      resolveFocusedPovChapterOrdinal={resolveFocusedPovChapterOrdinal}
      horizonMode={horizonMode}
      handleHorizonModeChange={handleHorizonModeChange}
      viewpointId={viewpointId}
      setViewpointId={setViewpointId}
      showLockedOutline={showLockedOutline}
      setShowLockedOutline={setShowLockedOutline}
      onOpenQualifiedAudit={onOpenQualifiedAudit}
      playbackLocked={playbackLocked}
      playbackDragHintVisible={playbackDragHintVisible}
      setPlaybackDragHintVisible={setPlaybackDragHintVisible}
      undercurrentOpen={undercurrentOpen}
      handleToggleUndercurrent={handleToggleUndercurrent}
      activeRouteResult={activeRouteResult}
      setActiveRouteResult={setActiveRouteResult}
      unitFootprintOverlay={unitFootprintOverlay}
      setUnitFootprintOverlay={setUnitFootprintOverlay}
      inquiryPreviewOverlay={inquiryPreviewOverlay}
      setInquiryPreviewOverlay={setInquiryPreviewOverlay}
      phaseHighlightObjectIds={phaseHighlightObjectIds}
      setPhaseHighlightObjectIds={setPhaseHighlightObjectIds}
      projectedMetricConfig={projectedMetricConfig}
      setProjectedMetricConfig={setProjectedMetricConfig}
      onboardingDraft={onboardingDraft}
      setOnboardingDraft={setOnboardingDraft}
      readOnly={readOnly}
      demoReadOnly={demoReadOnly}
      blocked={blocked}
      retryBlocked={retryBlocked}
      editable={editable}
      canDraw={canDraw}
      contextAvailable={contextAvailable}
      candidateStale={candidateStale}
      undoTarget={undoTarget}
      redoTarget={redoTarget}
      onRetryLastEdit={() => void retryLastEdit()}
      cameraStore={cameraStore}
      handleSetCamera={handleSetCamera}
      retainCanvas={retainCanvas}
      trackedFilePort={trackedFilePort}
      filesController={filesController}
      effectiveHost={effectiveHost}
      choose={choose}
      selectObjectById={selectObjectById}
      selectConnectionById={selectConnectionById}
      focusEntry={focusEntry}
      run={run}
      port={port}
      projectPath={projectPath}
      entry={entry}
      locale={locale}
      session={session}
      ecosystem={ecosystem}
      geo={geo}
      baseImage={baseImage}
      terrainGen={terrainGen}
      authoring={authoring}
      m={m}
      t={t}
    />
  );
}
