import { useState, type Dispatch, type SetStateAction } from 'react';
import { useI18n } from '../../../shared/i18n/useI18n';
import type {
  AtlasCommand,
  AtlasDelta,
  AtlasWorkspace,
  Camera2,
  MapDocument,
  MapLayer,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import { ownValue } from '@closure/shared-contracts/atlas';
import {
  buildBookGrowthDraft,
  type BookDetectedPlace,
  type BookDetectionResult,
  type BookGrowthDraft,
} from '../AtlasOnboardingGuide';
import type { AtlasRouteResult } from '../AtlasInspectorDrawer';
import {
  fitCamera,
  previewCandidate,
  visibleItems,
  type RenderItem,
  type WorkspaceMomentProjection,
} from '../editorModel';
import type { AtlasLocale, AtlasMessages } from '../messages';
import type { AtlasEditorPort } from '../ports';
import type { TopologyLayoutAlgorithm } from '../topologyLayout';
import { computeInstantRoute, newId } from './atlasEditorTypes';
import {
  buildAutoLayoutPlan,
  buildInitializeWorkspacePlan,
  buildPlaceBookPlacesPlan,
} from './atlasAuthoringDeltas';

export interface UseAtlasAuthoringActionsParams {
  projectId: string;
  workspace: AtlasWorkspace | undefined;
  effectiveWorkspace: AtlasWorkspace | undefined;
  momentProjection: WorkspaceMomentProjection | undefined;
  map: MapDocument | undefined;
  mapId: string;
  floorId: string;
  layers: readonly MapLayer[];
  layer: MapLayer | undefined;
  activeFrame: string | undefined;
  activeFloor: string | undefined;
  items: RenderItem[];
  mapConnections: AtlasWorkspace['connections'][string][];
  selectedObject: SpatialObject | undefined;
  multi: boolean;
  blocked: boolean;
  playbackLocked: boolean;
  hasCandidate: boolean;
  onboardingDraft: BookGrowthDraft | null;
  setOnboardingDraft: Dispatch<SetStateAction<BookGrowthDraft | null>>;
  detectedBook: BookDetectionResult;
  resolvedLocale: string;
  locale: AtlasLocale | undefined;
  viewport: { width: number; height: number };
  hasUnsubmittedGeometry: boolean;
  flushUnsubmittedBeforeLeave: () => Promise<boolean>;
  resetUnsavedGeometry: () => void;
  resetCornerAlignState: () => void;
  getCurrentInputSnapshot: () => string;
  getLatestRevision?: () => number;
  setMapId: Dispatch<SetStateAction<string>>;
  setFloorId: Dispatch<SetStateAction<string>>;
  setLayerId: Dispatch<SetStateAction<string>>;
  setPanel: Dispatch<SetStateAction<string>>;
  setSelection: Dispatch<SetStateAction<string[]>>;
  setSelectedConnectionId: Dispatch<SetStateAction<string | null>>;
  setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  setLayoutMenuOpen: Dispatch<SetStateAction<boolean>>;
  setActiveRouteResult: Dispatch<SetStateAction<AtlasRouteResult | null>>;
  setCamera: Dispatch<SetStateAction<Camera2>>;
  choose: (ids: string[]) => void;
  selectObjectById: (objectId: string | null) => void;
  run: (
    deltas: AtlasDelta[],
    after?: () => void,
    editIntent?: AtlasCommand['intent'],
  ) => Promise<void>;
  onNavigate: (invoke: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  port: AtlasEditorPort;
  m: AtlasMessages;
}

export function useAtlasAuthoringActions({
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
  hasCandidate,
  onboardingDraft,
  setOnboardingDraft,
  detectedBook,
  resolvedLocale,
  locale,
  viewport,
  hasUnsubmittedGeometry,
  flushUnsubmittedBeforeLeave,
  resetUnsavedGeometry,
  resetCornerAlignState,
  getCurrentInputSnapshot,
  getLatestRevision,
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
  onNavigate,
  port,
  m,
}: UseAtlasAuthoringActionsParams) {
  const { t } = useI18n(locale ?? resolvedLocale);
  const [newLayer, setNewLayer] = useState('');
  const [newMap, setNewMap] = useState('');
  const [newFloor, setNewFloor] = useState('');
  const [addingSection, setAddingSection] = useState<'map' | 'floor' | 'layer' | null>(null);

  const performSwitchMap = (value: string, initialLayerId = '') => {
    setMapId(value);
    setFloorId('');
    setLayerId(initialLayerId);
    setSelection([]);
    setSelectedConnectionId(null);
    resetUnsavedGeometry();
    resetCornerAlignState();
  };

  const switchMap = async (
    value: string,
    options?: { initialLayerId?: string },
  ): Promise<boolean> => {
    if (value === (map?.mapId ?? mapId)) {
      if (options?.initialLayerId !== undefined) setLayerId(options.initialLayerId);
      return true;
    }
    if (hasUnsubmittedGeometry) {
      const ok = await flushUnsubmittedBeforeLeave();
      if (!ok) return false;
    }
    performSwitchMap(value, options?.initialLayerId);
    return true;
  };

  const switchFloor = (value: string) => {
    if (value === floorId) return;
    const applyFloorReset = () => {
      setFloorId(value);
      setSelection([]);
      setSelectedConnectionId(null);
      resetUnsavedGeometry();
    };
    if (!hasUnsubmittedGeometry) {
      applyFloorReset();
      return;
    }
    void (async () => {
      const ok = await flushUnsubmittedBeforeLeave();
      if (!ok) return;
      applyFloorReset();
    })();
  };

  const openSubmap = async (id: string): Promise<boolean> => {
    if (!workspace) return false;
    const switched = await switchMap(id);
    if (!switched) return false;
    setPanel('map');
    if (port.openSubmap) {
      const revision = getLatestRevision ? getLatestRevision() : workspace.revision;
      void onNavigate((signal) => port.openSubmap!(id, { projectId, revision }, signal));
    }
    return true;
  };

  const handleDoubleClickObject = (objectId: string) => {
    if (!effectiveWorkspace) return;
    const submapTarget = map?.submapLinks.find((link) => link.objectId === objectId)?.mapId;
    if (submapTarget && ownValue(effectiveWorkspace.maps, submapTarget)) {
      void openSubmap(submapTarget);
    } else {
      selectObjectById(objectId);
      setInspectorOpen(true);
    }
  };

  const handleShiftSelectObject = (targetObjectId: string) => {
    if (!effectiveWorkspace || !selectedObject || multi) return;
    if (selectedObject.objectId === targetObjectId) return;
    const blockedIds = new Set<string>();
    for (const [id, meta] of Object.entries(momentProjection?.connectionMeta ?? {})) {
      if (meta.status === 'blocked' || meta.hiddenByFog) blockedIds.add(id);
    }
    const route = computeInstantRoute(
      effectiveWorkspace,
      selectedObject.objectId,
      targetObjectId,
      blockedIds,
    );
    if (route) {
      setActiveRouteResult(route);
    }
  };

  const applyAutoLayout = (algorithm: TopologyLayoutAlgorithm) => {
    if (!workspace || !map || blocked || playbackLocked || hasCandidate || onboardingDraft) return;
    const plan = buildAutoLayoutPlan(workspace, items, mapConnections, algorithm);
    if (!plan) return;
    setLayoutMenuOpen(false);
    if (plan.deltas.length > 0) {
      void run(
        plan.deltas,
        () => {
          const nextItems = items.map((item) =>
            item.object && plan.positions[item.object.objectId]
              ? {
                  ...item,
                  geometry: {
                    type: 'point' as const,
                    point: plan.positions[item.object.objectId]!,
                  },
                }
              : item,
          );
          setCamera(fitCamera(nextItems, viewport.width, viewport.height));
        },
        'design_revision',
      );
    }
  };

  const switchMapViewKind = (nextKind: MapDocument['viewKind']) => {
    if (!workspace || !map || blocked || playbackLocked || map.viewKind === nextKind) return;
    void run(
      [{ op: 'put', collection: 'maps', id: map.mapId, value: { ...map, viewKind: nextKind } }],
      undefined,
      'design_revision',
    );
  };

  const placeBookPlacesOnMap = (places: readonly BookDetectedPlace[]) => {
    if (!workspace || !map || !layer || blocked || playbackLocked || places.length === 0) return;
    const { deltas, firstFeatureId } = buildPlaceBookPlacesPlan(
      items,
      map,
      layer,
      activeFrame,
      activeFloor,
      places,
    );
    void run(
      deltas,
      () => {
        if (firstFeatureId) choose([firstFeatureId]);
      },
      'design_revision',
    );
  };

  const startGrowFromBook = (starterMode: 'topology' | 'region') => {
    if (!workspace || blocked) return;
    const fallbackNames: [string, string, string] = [
      t('atlas.onboarding.fallbackStart'),
      t('atlas.onboarding.fallbackHub'),
      t('atlas.onboarding.fallbackDestination'),
    ];
    const draft = buildBookGrowthDraft({
      workspace,
      starterMode,
      detected: detectedBook,
      mapTitle: newMap.trim() || m.title,
      layerTitle: m.layers,
      fallbackPlaceTitles: fallbackNames,
      newId,
    });
    setOnboardingDraft(draft);
    setMapId(draft.mapId);
    setLayerId(draft.layerId);
    const previewWs = previewCandidate(workspace, draft.deltas);
    const previewItems = visibleItems(previewWs, draft.mapId, undefined, port.displayName);
    if (previewItems.length > 0) {
      setCamera(fitCamera(previewItems, viewport.width, viewport.height));
    }
  };

  const adoptOnboardingDraft = () => {
    if (!workspace || !onboardingDraft || blocked) return;
    const adoptedDeltas: AtlasDelta[] = onboardingDraft.deltas.map((delta) => {
      if (delta.op === 'put' && delta.collection === 'objects') {
        return { ...delta, value: { ...delta.value, adoption: 'adopted' } };
      }
      if (delta.op === 'put' && delta.collection === 'connections') {
        return { ...delta, value: { ...delta.value, adoption: 'adopted' } };
      }
      return delta;
    });
    const targetMapId = onboardingDraft.mapId;
    const targetLayerId = onboardingDraft.layerId;
    void run(
      adoptedDeltas,
      () => {
        setOnboardingDraft(null);
        setMapId(targetMapId);
        setLayerId(targetLayerId);
      },
      'design_revision',
    );
  };

  const initializeWithKind = (viewKind: MapDocument['viewKind'] = 'region') => {
    if (!workspace || blocked) return;
    const renderedSnap = getCurrentInputSnapshot();
    const { deltas, createdMapId, createdLayerId } = buildInitializeWorkspacePlan(
      viewKind,
      newMap.trim() || m.title,
      m.title,
      m.layers,
    );
    let pendingAsyncSwitch = false;
    void run(
      deltas,
      () => {
        if (getCurrentInputSnapshot() === renderedSnap) {
          if (!hasUnsubmittedGeometry) {
            performSwitchMap(createdMapId, createdLayerId);
          } else {
            pendingAsyncSwitch = true;
          }
        }
        setNewMap((old) => (old === newMap ? '' : old));
      },
      'design_revision',
    ).then(() => {
      if (pendingAsyncSwitch) {
        void switchMap(createdMapId, { initialLayerId: createdLayerId });
      }
    });
  };

  const submitNewMap = () => {
    const trimmedTitle = newMap.trim();
    if (!workspace || blocked || !trimmedTitle || !Object.keys(workspace.domains).length) return;
    const renderedSnap = getCurrentInputSnapshot();
    const id = newId();
    const domain = map?.domainId ?? Object.keys(workspace.domains)[0]!;
    let pendingAsyncSwitch = false;
    void run(
      [
        {
          op: 'put',
          collection: 'maps',
          id,
          value: {
            mapId: id,
            version: 0,
            title: trimmedTitle,
            domainId: domain,
            ...(map?.frameId ? { frameId: map.frameId } : {}),
            viewKind: map?.viewKind ?? 'region',
            submapLinks: [],
          },
        },
      ],
      () => {
        if (getCurrentInputSnapshot() === renderedSnap) {
          if (!hasUnsubmittedGeometry) {
            performSwitchMap(id);
          } else {
            pendingAsyncSwitch = true;
          }
        }
        setNewMap((old) => (old === newMap ? '' : old));
        setAddingSection((old) => (old === 'map' ? null : old));
      },
      'design_revision',
    ).then(() => {
      if (pendingAsyncSwitch) {
        void switchMap(id);
      }
    });
  };

  const submitNewFloor = () => {
    const trimmedTitle = newFloor.trim();
    if (!workspace || blocked || !trimmedTitle || !map?.frameId) return;
    const renderedSnap = getCurrentInputSnapshot();
    const id = newId();
    let pendingAsyncSwitch = false;
    void run(
      [
        {
          op: 'put',
          collection: 'floors',
          id,
          value: {
            floorId: id,
            version: 0,
            title: trimmedTitle,
            domainId: map.domainId,
            frameId: map.frameId,
            order: Object.keys(workspace.floors).length,
          },
        },
      ],
      () => {
        if (getCurrentInputSnapshot() === renderedSnap) {
          if (!hasUnsubmittedGeometry) {
            setFloorId(id);
            setSelection([]);
            setSelectedConnectionId(null);
            resetUnsavedGeometry();
          } else {
            pendingAsyncSwitch = true;
          }
        }
        setNewFloor((old) => (old === newFloor ? '' : old));
        setAddingSection((old) => (old === 'floor' ? null : old));
      },
      'design_revision',
    ).then(() => {
      if (pendingAsyncSwitch) {
        switchFloor(id);
      }
    });
  };

  const submitNewLayer = () => {
    const trimmedTitle = newLayer.trim();
    if (!workspace || blocked || !map || !trimmedTitle) return;
    const renderedSnap = getCurrentInputSnapshot();
    const id = newId();
    void run(
      [
        {
          op: 'put',
          collection: 'layers',
          id,
          value: {
            layerId: id,
            version: 0,
            mapId: map.mapId,
            title: trimmedTitle,
            order: layers.length,
            visible: true,
            locked: false,
          },
        },
      ],
      () => {
        if (getCurrentInputSnapshot() === renderedSnap) setLayerId(id);
        setNewLayer((old) => (old === newLayer ? '' : old));
        setAddingSection((old) => (old === 'layer' ? null : old));
      },
      'design_revision',
    );
  };

  return {
    newLayer,
    setNewLayer,
    newMap,
    setNewMap,
    newFloor,
    setNewFloor,
    addingSection,
    setAddingSection,
    switchMap,
    switchFloor,
    openSubmap,
    handleDoubleClickObject,
    handleShiftSelectObject,
    applyAutoLayout,
    switchMapViewKind,
    placeBookPlacesOnMap,
    startGrowFromBook,
    adoptOnboardingDraft,
    initializeWithKind,
    submitNewMap,
    submitNewFloor,
    submitNewLayer,
  };
}
