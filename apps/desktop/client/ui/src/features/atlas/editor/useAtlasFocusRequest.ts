import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import type {
  AtlasWorkspace,
  BaseImagePlacementV1,
  Camera2,
  CollectionName,
  Entity,
  HistoryEntry,
  MapDocument,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import {
  isBaseImagePlacement,
  isRecord,
  ownValue,
  resolveAtlasLinearHistoryStacks,
  stableStringify,
} from '@closure/shared-contracts/atlas';
import type { AtlasHorizonViewMode, WorldMapFocusRequest } from '../../../shared/store/panelsSlice';
import type { AtlasCameraStore } from '../atlasCameraStore';
import { visibleItems, type RenderItem } from '../editorModel';
import { fitCameraInSafeRect, type AtlasViewportInsets } from './atlasSafeViewport';
import { createDefaultBaseImagePlacement } from '../baseImageCornerDrag';
import type { AtlasOverlayVisibility, AtlasPaintRouteOverlay } from '../paintAtlas';
import type { TemporalChapterTick } from '../AtlasTemporalBar';
import type { AtlasProjectedMetricConfig, AtlasTranslateFn } from './atlasEditorTypes';
import type { AtlasCharacterRoleInfo } from './useAtlasEcosystemProjection';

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

export interface UseAtlasFocusRequestParams {
  focusRequest?: WorldMapFocusRequest;
  workspace: AtlasWorkspace | undefined;
  map: MapDocument | undefined;
  maps: readonly MapDocument[];
  items: RenderItem[];
  cameraStore: AtlasCameraStore;
  viewport: { width: number; height: number };
  imageSize: { width: number; height: number } | undefined;
  displayName?: (object: SpatialObject) => string;
  activeChapterId: string | null | undefined;
  temporalMode: 'baseline' | 'playback';
  asOfChapterOrdinal: number | undefined;
  temporalChapters: readonly TemporalChapterTick[];
  episodeOrdinalById: Map<string, number>;
  characterRoles: Map<string, AtlasCharacterRoleInfo>;
  storyUnitTitleById: Map<string, string>;
  setMapId: Dispatch<SetStateAction<string>>;
  setFloorId: Dispatch<SetStateAction<string>>;
  setCamera: Dispatch<SetStateAction<Camera2>>;
  setTemporalMode: Dispatch<SetStateAction<'baseline' | 'playback'>>;
  setAsOfChapterOrdinal: Dispatch<SetStateAction<number | undefined>>;
  setHorizonMode: Dispatch<SetStateAction<AtlasHorizonViewMode>>;
  setViewpointId: Dispatch<SetStateAction<string | undefined>>;
  setOverlays: Dispatch<SetStateAction<Required<AtlasOverlayVisibility>>>;
  setUnitFootprintOverlay: Dispatch<
    SetStateAction<(AtlasPaintRouteOverlay & { unitId?: string }) | null>
  >;
  setInquiryPreviewOverlay: Dispatch<SetStateAction<AtlasPaintRouteOverlay | null>>;
  setPhaseHighlightObjectIds: Dispatch<SetStateAction<ReadonlySet<string> | undefined>>;
  setProjectedMetricConfig: Dispatch<SetStateAction<AtlasProjectedMetricConfig | null>>;
  setCornerAlignPlacement: Dispatch<SetStateAction<BaseImagePlacementV1 | undefined>>;
  setCornerAlignActive: Dispatch<SetStateAction<boolean>>;
  choose: (ids: string[]) => void;
  selectObjectById: (objectId: string | null) => void;
  selectConnectionById: (connectionId: string | null) => void;
  onClearFocusRequest?: (requestId: number) => void;
  getFocusInsets?: () => AtlasViewportInsets;
  t: AtlasTranslateFn;
}

export function useAtlasFocusRequest({
  focusRequest,
  workspace,
  map,
  maps,
  items,
  cameraStore,
  viewport,
  imageSize,
  displayName,
  activeChapterId,
  temporalMode,
  asOfChapterOrdinal,
  temporalChapters,
  episodeOrdinalById,
  characterRoles,
  storyUnitTitleById,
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
  setCornerAlignPlacement,
  setCornerAlignActive,
  choose,
  selectObjectById,
  selectConnectionById,
  onClearFocusRequest,
  getFocusInsets,
  t,
}: UseAtlasFocusRequestParams) {
  const resolveFocusedPovChapterOrdinal = useCallback((): number => {
    if (asOfChapterOrdinal !== undefined) return asOfChapterOrdinal;
    if (activeChapterId) {
      const activeOrdinal =
        temporalChapters.find((c) => c.chapterId === activeChapterId)?.ordinal ??
        episodeOrdinalById.get(activeChapterId);
      if (activeOrdinal !== undefined) return activeOrdinal;
    }
    if (temporalChapters.length > 0) {
      let minOrd = temporalChapters[0]!.ordinal;
      for (const ch of temporalChapters) {
        if (ch.ordinal < minOrd) minOrd = ch.ordinal;
      }
      return minOrd;
    }
    return 0;
  }, [asOfChapterOrdinal, activeChapterId, temporalChapters, episodeOrdinalById]);

  const handleHorizonModeChange = useCallback(
    (nextHorizon: AtlasHorizonViewMode) => {
      setHorizonMode(nextHorizon);
      if (
        nextHorizon !== 'author' &&
        (temporalMode === 'baseline' || asOfChapterOrdinal === undefined)
      ) {
        setTemporalMode('playback');
        setAsOfChapterOrdinal(resolveFocusedPovChapterOrdinal());
      }
    },
    [
      temporalMode,
      asOfChapterOrdinal,
      resolveFocusedPovChapterOrdinal,
      setHorizonMode,
      setTemporalMode,
      setAsOfChapterOrdinal,
    ],
  );

  // Consume all 13 WorldMapFocusTarget variants from panelsSlice
  const consumedFocusIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!focusRequest || !workspace) return;
    if (consumedFocusIdRef.current === focusRequest.requestId) return;
    consumedFocusIdRef.current = focusRequest.requestId;

    if (focusRequest.asOfChapterOrdinal !== undefined) {
      setTemporalMode('playback');
      setAsOfChapterOrdinal(focusRequest.asOfChapterOrdinal);
    } else if (
      (focusRequest.horizonMode && focusRequest.horizonMode !== 'author') ||
      focusRequest.focus.kind === 'character-trail'
    ) {
      setTemporalMode('playback');
      setAsOfChapterOrdinal(resolveFocusedPovChapterOrdinal());
    }
    if (focusRequest.horizonMode) {
      setHorizonMode(focusRequest.horizonMode);
    }
    if (focusRequest.viewpointId) {
      setViewpointId(focusRequest.viewpointId);
    }

    const resolveObjectsFromRefs = (refs: readonly string[] | undefined): string[] => {
      if (!refs || refs.length === 0) return [];
      const found: string[] = [];
      const seen = new Set<string>();
      for (const ref of refs) {
        const clean = ref.trim();
        if (!clean) continue;
        const match =
          ownValue(workspace.objects, clean) ??
          Object.values(workspace.objects).find(
            (o) => o.locationId === clean || o.title.trim().toLowerCase() === clean.toLowerCase(),
          );
        if (match && !seen.has(match.objectId)) {
          seen.add(match.objectId);
          found.push(match.objectId);
        }
      }
      return found;
    };

    const fitObjectsOnCurrentMap = (
      targetObjectIds: readonly string[],
      preferredMapId?: string,
    ) => {
      if (targetObjectIds.length === 0) return;
      const targetSet = new Set(targetObjectIds);
      const firstFeature =
        Object.values(workspace.features).find(
          (f) =>
            f.objectId &&
            targetSet.has(f.objectId) &&
            (!preferredMapId || f.mapId === preferredMapId),
        ) ?? Object.values(workspace.features).find((f) => f.objectId && targetSet.has(f.objectId));
      const targetMapId = preferredMapId ?? firstFeature?.mapId ?? map?.mapId;
      if (targetMapId) {
        setMapId(targetMapId);
        const list = visibleItems(workspace, targetMapId, undefined, displayName).filter(
          (item) => item.object && targetSet.has(item.object.objectId),
        );
        if (list.length > 0) {
          setCamera(fitCameraInSafeRect(list, viewport, getFocusInsets?.()));
        }
      }
    };

    const f = focusRequest.focus;
    switch (f.kind) {
      case 'location-card': {
        const obj =
          Object.values(workspace.objects).find((o) => o.locationId === f.assetCardId) ??
          ownValue(workspace.objects, f.assetCardId);
        if (obj) {
          const feat = Object.values(workspace.features).find(
            (ft) => ft.objectId === obj.objectId && (!f.mapId || ft.mapId === f.mapId),
          );
          if (f.mapId ?? feat?.mapId) setMapId((f.mapId ?? feat?.mapId)!);
          if (feat) choose([feat.featureId]);
          else choose([`object:${obj.objectId}`]);
          fitObjectsOnCurrentMap([obj.objectId], f.mapId ?? feat?.mapId);
        }
        break;
      }
      case 'scene': {
        const binding = Object.values(workspace.bindings).find(
          (b) => b.targetKind === 'scene' && b.target.id === f.actualsceneId,
        );
        const objId = binding?.objectId;
        if (objId && ownValue(workspace.objects, objId)) {
          selectObjectById(objId);
          fitObjectsOnCurrentMap([objId]);
        }
        break;
      }
      case 'object': {
        const feat = Object.values(workspace.features).find(
          (ft) => ft.objectId === f.objectId && (!f.mapId || ft.mapId === f.mapId),
        );
        if (f.mapId ?? feat?.mapId) setMapId((f.mapId ?? feat?.mapId)!);
        if (f.floorId) setFloorId(f.floorId);
        if (feat) choose([feat.featureId]);
        else if (ownValue(workspace.objects, f.objectId)) choose([`object:${f.objectId}`]);
        fitObjectsOnCurrentMap([f.objectId], f.mapId ?? feat?.mapId);
        break;
      }
      case 'connection': {
        const conn = ownValue(workspace.connections, f.connectionId);
        if (f.mapId) setMapId(f.mapId);
        if (conn) {
          selectConnectionById(conn.connectionId);
          const endpoints = [
            conn.from.objectId,
            ...(conn.destination.kind === 'object' ? [conn.destination.objectId] : []),
          ];
          fitObjectsOnCurrentMap(endpoints, f.mapId);
        }
        break;
      }
      case 'story-unit-route': {
        const objIds = resolveObjectsFromRefs(f.locationRefs);
        if (objIds.length > 0) {
          const resolvedUnitTitle =
            storyUnitTitleById.get(f.unitId) ??
            (focusRequest.returnOrigin?.label?.trim() || undefined);
          setOverlays((old) => ({ ...old, unitFootprint: true }));
          setUnitFootprintOverlay({
            objectIds: objIds,
            kind: 'footprint',
            label: resolvedUnitTitle ?? t('atlas.overlays.unitFootprint'),
            unitId: f.unitId,
            numbered: true,
          });
          fitObjectsOnCurrentMap(objIds);
        }
        break;
      }
      case 'phase-stage': {
        const objIds = resolveObjectsFromRefs(f.locationRefs);
        if (objIds.length > 0) {
          setPhaseHighlightObjectIds(new Set(objIds));
          fitObjectsOnCurrentMap(objIds);
        }
        break;
      }
      case 'chapter-sandbox': {
        setTemporalMode('playback');
        const resolvedOrd =
          f.chapterOrdinal ??
          episodeOrdinalById.get(f.chapterId) ??
          temporalChapters.find((c) => c.chapterId === f.chapterId)?.ordinal;
        if (resolvedOrd !== undefined) setAsOfChapterOrdinal(resolvedOrd);
        setOverlays((old) => ({ ...old, pawns: true, rivalThreat: true }));
        break;
      }
      case 'character-trail': {
        setHorizonMode('character');
        setViewpointId(f.assetCardId);
        setOverlays((old) => ({ ...old, pawns: true, unitFootprint: true }));
        const charInfo = characterRoles.get(f.assetCardId);
        const trailRefs = charInfo?.locationRef ? [charInfo.locationRef] : [];
        const objIds = resolveObjectsFromRefs(trailRefs);
        if (objIds.length > 0) {
          setUnitFootprintOverlay({
            objectIds: objIds,
            kind: 'footprint',
            label: charInfo?.name ?? f.assetCardId,
            numbered: true,
          });
          fitObjectsOnCurrentMap(objIds);
        }
        break;
      }
      case 'faction-territory': {
        setOverlays((old) => ({ ...old, factionTerritory: true }));
        const matchedIds = Object.values(workspace.objects)
          .filter((o) => {
            const ext = o.extensions?.find((e) => e.namespace === 'closure:narrative-spatial');
            const extFaction =
              ext && isRecord(ext.payload) ? ext.payload.controllingFactionId : undefined;
            const propFaction = isRecord(o.properties)
              ? (o.properties.controllingFactionId ?? o.properties.factionId)
              : undefined;
            return extFaction === f.assetCardId || propFaction === f.assetCardId;
          })
          .map((o) => o.objectId);
        if (matchedIds.length > 0) {
          setPhaseHighlightObjectIds(new Set(matchedIds));
          fitObjectsOnCurrentMap(matchedIds);
        }
        break;
      }
      case 'inquiry-route-preview': {
        const validIds = f.objectIds.filter((id) => Boolean(ownValue(workspace.objects, id)));
        const resolvedIds = validIds.length > 0 ? validIds : resolveObjectsFromRefs(f.objectIds);
        if (resolvedIds.length > 0) {
          setInquiryPreviewOverlay({
            objectIds: resolvedIds,
            kind: 'inquiry-preview',
            label: f.label,
            numbered: true,
          });
          fitObjectsOnCurrentMap(resolvedIds);
        }
        break;
      }
      case 'system-table-metric': {
        const rawLabel =
          'label' in f && typeof (f as { label?: unknown }).label === 'string'
            ? (f as { label: string }).label.trim()
            : undefined;
        setProjectedMetricConfig({
          tableId: f.tableId,
          metricColumn: f.metricColumn,
          ...(rawLabel ? { metricLabel: rawLabel } : {}),
        });
        setOverlays((old) => ({ ...old, systemMetrics: true }));
        break;
      }
      case 'base-image-align': {
        if (f.mapId) setMapId(f.mapId);
        const targetMap = (f.mapId ? ownValue(workspace.maps, f.mapId) : map) ?? maps[0];
        if (targetMap?.frameId) {
          const initial = isBaseImagePlacement(targetMap.baseImagePlacement)
            ? targetMap.baseImagePlacement
            : createDefaultBaseImagePlacement(
                {
                  frameId: targetMap.frameId,
                  ...(targetMap.floorId ? { floorId: targetMap.floorId } : {}),
                },
                imageSize ?? { width: 1024, height: 768 },
                items,
                cameraStore.get(),
                viewport,
              );
          setCornerAlignPlacement(initial);
          setCornerAlignActive(true);
        }
        break;
      }
      case 'time-slice': {
        setTemporalMode('playback');
        if (focusRequest.asOfChapterOrdinal === undefined) {
          if (focusRequest.horizonMode && focusRequest.horizonMode !== 'author') {
            setAsOfChapterOrdinal(resolveFocusedPovChapterOrdinal());
          } else if (temporalChapters.length > 0) {
            setAsOfChapterOrdinal(temporalChapters[temporalChapters.length - 1]!.ordinal);
          } else {
            setAsOfChapterOrdinal(0);
          }
        }
        break;
      }
    }

    onClearFocusRequest?.(focusRequest.requestId);
  }, [
    focusRequest,
    workspace,
    map,
    maps,
    items,
    cameraStore,
    viewport,
    imageSize,
    displayName,
    episodeOrdinalById,
    temporalChapters,
    characterRoles,
    storyUnitTitleById,
    resolveFocusedPovChapterOrdinal,
    t,
    choose,
    selectObjectById,
    selectConnectionById,
    onClearFocusRequest,
    getFocusInsets,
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
    setCornerAlignPlacement,
    setCornerAlignActive,
  ]);

  return {
    resolveFocusedPovChapterOrdinal,
    handleHorizonModeChange,
  };
}
