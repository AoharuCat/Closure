import { useEffect, useMemo, useRef, useState } from 'react';
import type { AtlasWorkspace, SpatialObject } from '@closure/shared-contracts/atlas';
import { isRecord, ownValue } from '@closure/shared-contracts/atlas';
import type { AtlasHorizonViewMode } from '../../../shared/store/panelsSlice';
import { useAppStore } from '../../../shared/store/appStore';
import { projectWorkspaceAtMoment, visibleItems } from '../editorModel';
import {
  projectAtlasUndercurrentLayer,
  readWorldSimCanvasColors,
  type AtlasOverlayVisibility,
  type AtlasPaintConnection,
  type AtlasPaintPawn,
  type AtlasPaintRouteOverlay,
  type AtlasPaintThreat,
} from '../paintAtlas';
import { isTopologyView } from '../topologyLayout';
import { filterUnmappedBookPlaces, type BookDetectedPlace } from '../AtlasOnboardingGuide';
import type { AtlasRouteResult } from '../AtlasInspectorDrawer';
import type { AtlasCharacterRoleInfo } from './useAtlasEcosystemProjection';
import type { AtlasTranslateFn } from './atlasEditorTypes';

export interface UseAtlasPaintSceneParams {
  displayWorkspace: AtlasWorkspace | undefined;
  temporalMode: 'baseline' | 'playback';
  asOfChapterOrdinal: number | undefined;
  horizonMode: AtlasHorizonViewMode;
  viewpointId: string | undefined;
  showLockedOutline: boolean;
  episodeOrdinalById: Map<string, number>;
  promiseRevealOrdinalById: Map<string, number | undefined>;
  factionLabelsById: Map<string, string>;
  metricByEntityId: Map<string, string>;
  phaseHighlightObjectIds: ReadonlySet<string> | undefined;
  mapId: string;
  floorId: string;
  layerId: string;
  selection: readonly string[];
  selectedConnectionId: string | null;
  overlays: Required<AtlasOverlayVisibility>;
  undercurrentOpen: boolean;
  worldSimDashboard: unknown;
  worldSliceDetail: unknown;
  characterRoles: Map<string, AtlasCharacterRoleInfo>;
  unitFootprintOverlay: (AtlasPaintRouteOverlay & { unitId?: string }) | null;
  inquiryPreviewOverlay: AtlasPaintRouteOverlay | null;
  activeRouteResult: AtlasRouteResult | null;
  detectedPlaces: readonly BookDetectedPlace[];
  displayName?: (object: SpatialObject) => string;
  t: AtlasTranslateFn;
}

export function useAtlasPaintScene({
  displayWorkspace,
  temporalMode,
  asOfChapterOrdinal,
  horizonMode,
  viewpointId,
  showLockedOutline,
  episodeOrdinalById,
  promiseRevealOrdinalById,
  factionLabelsById,
  metricByEntityId,
  phaseHighlightObjectIds,
  mapId,
  floorId,
  layerId,
  selection,
  selectedConnectionId,
  overlays,
  undercurrentOpen,
  worldSimDashboard,
  worldSliceDetail,
  characterRoles,
  unitFootprintOverlay,
  inquiryPreviewOverlay,
  activeRouteResult,
  detectedPlaces,
  displayName,
  t,
}: UseAtlasPaintSceneParams) {
  const appTheme = useAppStore((s) => s.theme);
  const appThemePalette = useAppStore((s) => s.themePalette);
  const [themeRevision, setThemeRevision] = useState(0);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
      setThemeRevision((n) => n + 1);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-palette', 'data-theme-palette', 'class'],
    });
    return () => observer.disconnect();
  }, []);

  const stableProjectedObjectsRef = useRef<Map<string, { json: string; value: SpatialObject }>>(
    new Map(),
  );
  const momentProjection = useMemo(() => {
    if (!displayWorkspace) return undefined;
    const raw = projectWorkspaceAtMoment(displayWorkspace, {
      mode: temporalMode,
      asOfChapterOrdinal: temporalMode === 'playback' ? asOfChapterOrdinal : undefined,
      horizonMode,
      viewpointId,
      episodeOrdinalById,
      promiseRevealOrdinalById,
      factionLabelsById,
      metricByEntityId,
      highlightedObjectIds: phaseHighlightObjectIds,
    });
    // Structural sharing for projected objects: unrelated workspace reloads keep
    // identical object references so inspector drafts are never clobbered on readback.
    const cache = stableProjectedObjectsRef.current;
    const nextObjects: Record<string, SpatialObject> = {};
    const liveIds = new Set<string>();
    for (const [id, obj] of Object.entries(raw.projectedWorkspace.objects)) {
      liveIds.add(id);
      const json = JSON.stringify(obj);
      const prev = cache.get(id);
      if (prev && prev.json === json) {
        nextObjects[id] = prev.value;
      } else {
        cache.set(id, { json, value: obj });
        nextObjects[id] = obj;
      }
    }
    for (const key of cache.keys()) {
      if (!liveIds.has(key)) cache.delete(key);
    }
    return {
      ...raw,
      projectedWorkspace: { ...raw.projectedWorkspace, objects: nextObjects },
    };
  }, [
    displayWorkspace,
    temporalMode,
    asOfChapterOrdinal,
    horizonMode,
    viewpointId,
    episodeOrdinalById,
    promiseRevealOrdinalById,
    factionLabelsById,
    metricByEntityId,
    phaseHighlightObjectIds,
  ]);

  const effectiveWorkspace = momentProjection?.projectedWorkspace ?? displayWorkspace;

  const maps = Object.values(effectiveWorkspace?.maps ?? {});
  const map = ownValue(effectiveWorkspace?.maps ?? {}, mapId) ?? maps[0];
  const layers = Object.values(effectiveWorkspace?.layers ?? {})
    .filter((entry) => entry.mapId === map?.mapId)
    .sort((a, b) => a.order - b.order);
  const layer =
    layers.find((entry) => entry.layerId === layerId) ??
    layers.find((entry) => !entry.locked) ??
    layers[0];
  const mapFloors = Object.values(effectiveWorkspace?.floors ?? {})
    .filter((entry) => entry.domainId === map?.domainId)
    .sort((a, b) => a.order - b.order);
  const activeFloor = floorId || map?.floorId;
  const activeFrame = activeFloor
    ? (ownValue(effectiveWorkspace?.floors ?? {}, activeFloor)?.frameId ?? map?.frameId)
    : map?.frameId;

  const viewMode: 'region' | 'topology' | 'floor' = useMemo(() => {
    if (!effectiveWorkspace || !map) return 'region';
    if (map.viewKind === 'floor' || Boolean(activeFloor)) return 'floor';
    if (isTopologyView(effectiveWorkspace, map)) return 'topology';
    return 'region';
  }, [effectiveWorkspace, map, activeFloor]);

  const selectedFeature = ownValue(effectiveWorkspace?.features ?? {}, selection[0] ?? '');
  const selectedObject = selectedFeature?.objectId
    ? ownValue(effectiveWorkspace?.objects ?? {}, selectedFeature.objectId)
    : selection[0]?.startsWith('object:')
      ? ownValue(effectiveWorkspace?.objects ?? {}, selection[0].slice(7))
      : undefined;

  const items = useMemo(
    () =>
      effectiveWorkspace && map
        ? visibleItems(effectiveWorkspace, map.mapId, activeFloor, displayName)
        : [],
    [effectiveWorkspace, map, activeFloor, displayName],
  );

  const mapConnections = useMemo(() => {
    if (!effectiveWorkspace) return [];
    const onMapObjectIds = new Set(
      items.map((item) => item.object?.objectId).filter((id): id is string => Boolean(id)),
    );
    return Object.values(effectiveWorkspace.connections).filter(
      (c) =>
        c.destination.kind === 'object' &&
        onMapObjectIds.has(c.from.objectId) &&
        onMapObjectIds.has(c.destination.objectId),
    );
  }, [effectiveWorkspace, items]);

  const paintConnections = useMemo<AtlasPaintConnection[]>(() => {
    if (!momentProjection) return [];
    return mapConnections.flatMap((conn): AtlasPaintConnection[] => {
      if (conn.destination.kind !== 'object') return [];
      const meta = momentProjection.connectionMeta[conn.connectionId];
      return [
        {
          connectionId: conn.connectionId,
          fromObjectId: conn.from.objectId,
          toObjectId: conn.destination.objectId,
          direction: conn.direction,
          passageKind: conn.passageKind,
          status: meta?.status ?? 'open',
          durationLabel: meta?.durationLabel,
          selected: selectedConnectionId === conn.connectionId,
          hiddenByFog: meta?.hiddenByFog ?? false,
          showLockedOutline,
          isCandidate: conn.adoption === 'candidate',
        },
      ];
    });
  }, [mapConnections, momentProjection, selectedConnectionId, showLockedOutline]);

  const hiddenConnectionIds = useMemo(() => {
    const set = new Set<string>();
    if (!momentProjection || !overlays.fogLayer || showLockedOutline) return set;
    for (const [id, meta] of Object.entries(momentProjection.connectionMeta)) {
      if (meta.hiddenByFog) set.add(id);
    }
    return set;
  }, [momentProjection, overlays.fogLayer, showLockedOutline]);

  const { pawns, threats } = useMemo(() => {
    const pawnList: AtlasPaintPawn[] = [];
    const threatList: AtlasPaintThreat[] = [];
    if (!effectiveWorkspace) return { pawns: pawnList, threats: threatList };

    const objByLocId = new Map<string, string>();
    const objByTitle = new Map<string, string>();
    for (const item of items) {
      if (!item.object) continue;
      if (item.object.locationId) objByLocId.set(item.object.locationId, item.object.objectId);
      objByTitle.set(item.object.title.trim().toLowerCase(), item.object.objectId);
    }
    const resolveObjectId = (ref: string | undefined): string | undefined => {
      if (!ref) return undefined;
      if (ownValue(effectiveWorkspace.objects, ref)) return ref;
      return objByLocId.get(ref) ?? objByTitle.get(ref.trim().toLowerCase());
    };

    const placedCharIds = new Set<string>();

    // 1. From live worldSliceDetail if available
    const rawSlice: unknown = worldSliceDetail;
    const sliceEntities: unknown[] = [];
    if (isRecord(rawSlice)) {
      if (Array.isArray(rawSlice.subjects)) sliceEntities.push(...rawSlice.subjects);
      if (Array.isArray(rawSlice.groups)) {
        for (const grp of rawSlice.groups) {
          if (isRecord(grp) && Array.isArray(grp.subjects)) sliceEntities.push(...grp.subjects);
          if (isRecord(grp) && Array.isArray(grp.items)) sliceEntities.push(...grp.items);
        }
      }
    }
    for (const subj of sliceEntities) {
      if (!isRecord(subj)) continue;
      const id =
        typeof subj.subjectId === 'string'
          ? subj.subjectId
          : typeof subj.id === 'string'
            ? subj.id
            : '';
      const name =
        typeof subj.name === 'string'
          ? subj.name
          : typeof subj.label === 'string'
            ? subj.label
            : '';
      const loc =
        typeof subj.locationId === 'string'
          ? subj.locationId
          : typeof subj.location === 'string'
            ? subj.location
            : undefined;
      const objId = resolveObjectId(loc);
      if (!id || !name || !objId) continue;
      const info = characterRoles.get(id);
      placedCharIds.add(id);
      pawnList.push({
        id,
        name: info?.name ?? name,
        initial: Array.from(info?.name ?? name)[0] ?? '?',
        objectId: objId,
        role: info?.role ?? 'ally',
      });
    }

    // 2. From character asset cards with explicit currentLocationId / locationId
    for (const [id, info] of characterRoles.entries()) {
      if (placedCharIds.has(id) || !info.locationRef) continue;
      const objId = resolveObjectId(info.locationRef);
      if (!objId) continue;
      placedCharIds.add(id);
      pawnList.push({
        id,
        name: info.name,
        initial: Array.from(info.name)[0] ?? '?',
        objectId: objId,
        role: info.role,
      });
    }

    // 2b. From object.properties.presentCharacterIds (aligned with AtlasOverviewTab)
    for (const item of items) {
      const obj = item.object;
      if (!obj || !isRecord(obj.properties) || !Array.isArray(obj.properties.presentCharacterIds))
        continue;
      for (const rawId of obj.properties.presentCharacterIds) {
        if (typeof rawId !== 'string' || !rawId.trim() || placedCharIds.has(rawId)) continue;
        const info = characterRoles.get(rawId);
        const displayNameVal = info?.name ?? rawId;
        placedCharIds.add(rawId);
        pawnList.push({
          id: rawId,
          name: displayNameVal,
          initial: Array.from(displayNameVal)[0] ?? '?',
          objectId: obj.objectId,
          role: info?.role ?? 'ally',
        });
      }
    }

    // 3. Rival approach threat alert (rival within <= 1 open hop of protagonist)
    const protagonists = pawnList.filter((p) => p.role === 'protagonist');
    const rivals = pawnList.filter((p) => p.role === 'rival');
    if (protagonists.length > 0 && rivals.length > 0) {
      for (const rival of rivals) {
        for (const hero of protagonists) {
          if (rival.objectId === hero.objectId) continue;
          const directEdge = mapConnections.find((conn) => {
            if (conn.destination.kind !== 'object') return false;
            const meta = momentProjection?.connectionMeta[conn.connectionId];
            if (meta?.status === 'blocked') return false;
            const forwardMatch =
              conn.from.objectId === rival.objectId && conn.destination.objectId === hero.objectId;
            const reverseMatch =
              conn.direction === 'bidirectional' &&
              conn.from.objectId === hero.objectId &&
              conn.destination.objectId === rival.objectId;
            return forwardMatch || reverseMatch;
          });
          if (directEdge) {
            const eta =
              momentProjection?.connectionMeta[directEdge.connectionId]?.durationLabel ?? '1 跳';
            threatList.push({
              fromObjectId: rival.objectId,
              toObjectId: hero.objectId,
              label: t('atlas.overlays.rivalApproachAlert', { eta }),
            });
          }
        }
      }
    }

    return { pawns: pawnList, threats: threatList };
  }, [
    effectiveWorkspace,
    items,
    worldSliceDetail,
    characterRoles,
    mapConnections,
    momentProjection,
    t,
  ]);

  const paintRoutes = useMemo<AtlasPaintRouteOverlay[]>(() => {
    const list: AtlasPaintRouteOverlay[] = [];
    if (unitFootprintOverlay) list.push(unitFootprintOverlay);
    if (inquiryPreviewOverlay) list.push(inquiryPreviewOverlay);
    if (activeRouteResult && activeRouteResult.objectIds.length >= 2) {
      list.push({
        objectIds: activeRouteResult.objectIds,
        connectionIds: activeRouteResult.connectionIds,
        kind: 'route',
        label: activeRouteResult.label,
        numbered: true,
      });
    }
    return list;
  }, [unitFootprintOverlay, inquiryPreviewOverlay, activeRouteResult]);

  const fogUnknownLabel = t('atlas.fog.unknownArea');
  const secretBadgeLabel = t('atlas.fog.secretUnrevealed');
  const paintStatusLabels = useMemo<Readonly<Record<string, string>>>(
    () => ({
      intact: t('atlasDetail.drawer.statusLabels.intact'),
      damaged: t('atlasDetail.drawer.statusLabels.damaged'),
      destroyed: t('atlasDetail.drawer.statusLabels.destroyed'),
      sealed: t('atlasDetail.drawer.statusLabels.sealed'),
      occupied: t('atlasDetail.drawer.statusLabels.occupied'),
      contested: t('atlasDetail.drawer.statusLabels.contested'),
      besieged: t('atlasDetail.drawer.statusLabels.besieged'),
      fallen: t('atlasDetail.drawer.statusLabels.fallen'),
      ruins: t('atlasDetail.drawer.statusLabels.ruins'),
      controlled: t('atlasDetail.drawer.statusLabels.controlled'),
    }),
    [t],
  );

  const undercurrentLayer = useMemo(() => {
    void appTheme;
    void appThemePalette;
    void themeRevision;
    return projectAtlasUndercurrentLayer(
      worldSimDashboard as Parameters<typeof projectAtlasUndercurrentLayer>[0],
      items,
      {
        enabled: undercurrentOpen,
        formatEtaChapter: (chapter) => t('atlas.undercurrent.etaChapter', { chapter }),
        colors: readWorldSimCanvasColors(),
      },
    );
  }, [worldSimDashboard, items, undercurrentOpen, t, appTheme, appThemePalette, themeRevision]);

  const undercurrentHasData = Boolean(
    undercurrentLayer &&
      (undercurrentLayer.pressureRings.length > 0 ||
        undercurrentLayer.actorBadges.length > 0 ||
        undercurrentLayer.rippleArrows.length > 0),
  );

  const memoPaintOptions = useMemo(
    () => ({
      connections: paintConnections,
      routes: paintRoutes,
      pawns,
      threats,
      objectMeta: momentProjection?.objectMeta,
      overlayVisibility: overlays,
      ...(undercurrentLayer ? { undercurrentLayer } : {}),
      fogUnknownLabel,
      secretBadgeLabel,
      statusLabels: paintStatusLabels,
    }),
    [
      paintConnections,
      paintRoutes,
      pawns,
      threats,
      momentProjection?.objectMeta,
      overlays,
      undercurrentLayer,
      fogUnknownLabel,
      secretBadgeLabel,
      paintStatusLabels,
    ],
  );

  const unmappedPlaces = useMemo(
    () => filterUnmappedBookPlaces(detectedPlaces, effectiveWorkspace),
    [detectedPlaces, effectiveWorkspace],
  );

  return {
    momentProjection,
    effectiveWorkspace,
    maps,
    map,
    layers,
    layer,
    mapFloors,
    activeFloor,
    activeFrame,
    viewMode,
    selectedFeature,
    selectedObject,
    items,
    mapConnections,
    paintConnections,
    hiddenConnectionIds,
    pawns,
    threats,
    paintRoutes,
    undercurrentLayer,
    undercurrentHasData,
    memoPaintOptions,
    unmappedPlaces,
  };
}
