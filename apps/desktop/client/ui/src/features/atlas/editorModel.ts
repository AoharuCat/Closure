import type {
  AtlasCommand,
  AtlasDelta,
  AtlasWorkspace,
  Camera2,
  Connection,
  Geometry2,
  MapFeature,
  Point2,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import {
  applyStoryPatch,
  cloneJson,
  geometryBounds,
  hitTestGeometry,
  isMapObjectCompatible,
  isRecord,
  makeAtlasCommand,
  ownValue,
  screenToWorld,
  validateGeometryShape,
  worldToScreen,
} from '@closure/shared-contracts/atlas';
import type { AtlasHorizonViewMode } from '../../shared/store/panelsSlice';
import {
  buildCardBox,
  computeQuadraticEdgeControlPoint,
  isTopologyView,
  pointToQuadraticDistance,
  synthesizeTopologyPositionsForItems,
} from './topologyLayout';

export interface RenderItem {
  feature: MapFeature;
  object?: SpatialObject;
  geometry: Geometry2;
  editable: boolean;
  label?: string;
  syntheticPosition?: boolean;
}

export type EditorTool =
  | 'select'
  | 'pan'
  | 'point'
  | 'polyline'
  | 'polygon'
  | 'hole'
  | 'vertex'
  | 'terrain'
  | 'label'
  | 'stroke';
export const TOOLS: EditorTool[] = [
  'select',
  'pan',
  'point',
  'polyline',
  'polygon',
  'hole',
  'vertex',
  'terrain',
  'label',
  'stroke',
];

export type ConnectionVisualStatus = 'open' | 'conditional' | 'blocked' | 'secret';

export interface SpatialFogInfo {
  state: 'public' | 'rumored' | 'secret-hidden' | 'secret-author-badge';
  facadeTitle?: string;
  misbeliefNote?: string;
  linkedPromiseId?: string;
  unlockedAtOrdinal?: number;
}

export interface ProjectedObjectMeta {
  damageState?:
    | 'damaged'
    | 'destroyed'
    | 'sealed'
    | 'occupied'
    | 'contested'
    | 'besieged'
    | 'fallen'
    | 'ruins';
  damageLabel?: string;
  factionId?: string;
  factionIndex?: number;
  factionLabel?: string;
  fog?: SpatialFogInfo;
  metricBadge?: string;
  highlighted?: boolean;
}

export interface ProjectedConnectionMeta {
  status: ConnectionVisualStatus;
  hiddenByFog: boolean;
  isSecret: boolean;
  durationLabel?: string;
}

export interface SpatialEventTick {
  ordinal: number;
  summary: string;
}

export interface WorkspaceMomentProjection {
  projectedWorkspace: AtlasWorkspace;
  objectMeta: Record<string, ProjectedObjectMeta>;
  connectionMeta: Record<string, ProjectedConnectionMeta>;
  eventTicks: SpatialEventTick[];
}

export function visibleItems(
  workspace: AtlasWorkspace,
  mapId: string,
  floorId?: string,
  displayName?: (object: SpatialObject) => string,
): RenderItem[] {
  const map = ownValue(workspace.maps, mapId);
  if (!map) return [];
  const activeFloor = floorId ?? map.floorId;
  const activeFrame = activeFloor
    ? (ownValue(workspace.floors, activeFloor)?.frameId ?? map.frameId)
    : map.frameId;
  const topologyMode = isTopologyView(workspace, map);
  const fallbackPositions = topologyMode
    ? synthesizeTopologyPositionsForItems(workspace, mapId, activeFloor)
    : {};

  const semanticOrder = (feature: MapFeature): number => {
    const object = feature.objectId ? ownValue(workspace.objects, feature.objectId) : undefined;
    const geometry = object?.geometry ?? feature.presentation.geometry;
    if (geometry?.type === 'terrain') return 0;
    if (feature.annotation !== undefined || !feature.objectId) return 60;
    if (object?.kind === 'water') return 10;
    if (geometry?.type === 'polygon') return 20;
    if (geometry?.type === 'polyline') return 30;
    return 40;
  };
  return Object.values(workspace.features)
    .filter((feature) => {
      const layer = ownValue(workspace.layers, feature.layerId);
      const object = feature.objectId ? ownValue(workspace.objects, feature.objectId) : undefined;
      return (
        feature.mapId === mapId &&
        layer?.mapId === mapId &&
        layer.visible &&
        !feature.presentation.hidden &&
        ((!object && (feature.floorId ?? map.floorId) === activeFloor) ||
          (object &&
            isMapObjectCompatible(map, object, workspace) &&
            object.floorId === activeFloor &&
            (!activeFrame ||
              (object.frameId ??
                (object.floorId
                  ? ownValue(workspace.floors, object.floorId)?.frameId
                  : undefined)) === activeFrame)))
      );
    })
    .sort(
      (a, b) =>
        (ownValue(workspace.layers, a.layerId)?.order ?? 0) -
          (ownValue(workspace.layers, b.layerId)?.order ?? 0) ||
        semanticOrder(a) - semanticOrder(b) ||
        a.featureId.localeCompare(b.featureId),
    )
    .flatMap((feature) => {
      const object = feature.objectId ? ownValue(workspace.objects, feature.objectId) : undefined;
      const explicitGeometry =
        object?.geometry ??
        feature.presentation.geometry ??
        (feature.presentation.position
          ? { type: 'point' as const, point: feature.presentation.position }
          : undefined);
      const syntheticPoint =
        !explicitGeometry && object ? ownValue(fallbackPositions, object.objectId) : undefined;
      const geometry: Geometry2 | undefined =
        explicitGeometry ??
        (syntheticPoint ? { type: 'point' as const, point: syntheticPoint } : undefined);
      return geometry
        ? [
            {
              feature,
              object,
              geometry,
              label:
                feature.presentation.label ??
                (object ? (displayName?.(object) ?? object.title) : feature.annotation),
              editable:
                !ownValue(workspace.layers, feature.layerId)?.locked && !object?.locks?.length,
              ...(syntheticPoint ? { syntheticPosition: true } : {}),
            },
          ]
        : [];
    });
}

export function extractGeometryAnchor(geometry: Geometry2): Point2 | undefined {
  if (geometry.type === 'point') return geometry.point;
  if (geometry.type === 'polyline' && geometry.points.length >= 2) {
    const mid = Math.floor(geometry.points.length / 2);
    return geometry.points[mid];
  }
  if (geometry.type === 'polygon' && geometry.exterior.length > 0) {
    let sx = 0;
    let sy = 0;
    for (const p of geometry.exterior) {
      sx += p.x;
      sy += p.y;
    }
    return { x: sx / geometry.exterior.length, y: sy / geometry.exterior.length };
  }
  if (geometry.type === 'terrain') {
    return {
      x: geometry.origin.x + (geometry.width * geometry.cellSize) / 2,
      y: geometry.origin.y + (geometry.height * geometry.cellSize) / 2,
    };
  }
  return geometryPoints(geometry)[0]?.[0];
}

export function pickItem(
  items: RenderItem[],
  screen: Point2,
  camera: Camera2,
  viewMode: 'region' | 'topology' | 'floor' = 'region',
): RenderItem | undefined {
  if (viewMode === 'topology' || viewMode === 'floor') {
    const cardHit = [...items].reverse().find((item) => {
      if (item.geometry.type !== 'point') return false;
      const center = worldToScreen(item.geometry.point, camera);
      const box = buildCardBox(center, camera.zoom);
      return (
        screen.x >= box.left &&
        screen.x <= box.right &&
        screen.y >= box.top &&
        screen.y <= box.bottom
      );
    });
    if (cardHit) return cardHit;
  }
  const world = screenToWorld(screen, camera);
  return [...items]
    .reverse()
    .find((item) => hitTestGeometry(world, item.geometry, 7 / camera.zoom));
}

/** Hit-tests rendered passage connections in screen space (handles parallel curved edges). */
export function pickConnection(
  connections: readonly Connection[],
  items: readonly RenderItem[],
  screen: Point2,
  camera: Camera2,
  hiddenConnectionIds?: ReadonlySet<string>,
  tolerancePx = 8,
): Connection | undefined {
  const anchorByObjectId = new Map<string, Point2>();
  for (const item of items) {
    if (!item.object) continue;
    const anchor = extractGeometryAnchor(item.geometry);
    if (anchor) anchorByObjectId.set(item.object.objectId, worldToScreen(anchor, camera));
  }

  const pairCounts = new Map<string, number>();
  const pairSeen = new Map<string, number>();
  const visibleConnections: Connection[] = [];
  for (const conn of connections) {
    if (hiddenConnectionIds?.has(conn.connectionId)) continue;
    if (conn.destination.kind !== 'object') continue;
    if (
      !anchorByObjectId.has(conn.from.objectId) ||
      !anchorByObjectId.has(conn.destination.objectId)
    )
      continue;
    visibleConnections.push(conn);
    const key = [conn.from.objectId, conn.destination.objectId].sort().join('::');
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
  }

  let best: { connection: Connection; dist: number } | undefined;
  for (const conn of visibleConnections) {
    if (conn.destination.kind !== 'object') continue;
    const fromScreen = anchorByObjectId.get(conn.from.objectId)!;
    const toScreen = anchorByObjectId.get(conn.destination.objectId)!;
    const key = [conn.from.objectId, conn.destination.objectId].sort().join('::');
    const idx = pairSeen.get(key) ?? 0;
    pairSeen.set(key, idx + 1);
    const total = pairCounts.get(key) ?? 1;
    const control = computeQuadraticEdgeControlPoint(fromScreen, toScreen, idx, total);
    const dist = pointToQuadraticDistance(screen, fromScreen, control, toScreen);
    if (dist <= tolerancePx && (!best || dist < best.dist)) {
      best = { connection: conn, dist };
    }
  }
  return best?.connection;
}

export function geometryPoints(geometry: Geometry2): Point2[][] {
  switch (geometry.type) {
    case 'point':
      return [[geometry.point]];
    case 'polyline':
      return [geometry.points];
    case 'polygon':
      return [geometry.exterior, ...geometry.holes];
    case 'terrain':
      return [
        [
          geometry.origin,
          {
            x: geometry.origin.x + geometry.width * geometry.cellSize,
            y: geometry.origin.y + geometry.height * geometry.cellSize,
          },
        ],
      ];
  }
}

export function translateGeometry(geometry: Geometry2, delta: Point2): Geometry2 {
  const move = (point: Point2) => ({ x: point.x + delta.x, y: point.y + delta.y });
  switch (geometry.type) {
    case 'point':
      return { ...geometry, point: move(geometry.point) };
    case 'polyline':
      return { ...geometry, points: geometry.points.map(move) };
    case 'polygon':
      return {
        ...geometry,
        exterior: geometry.exterior.map(move),
        holes: geometry.holes.map((ring) => ring.map(move)),
      };
    case 'terrain':
      return { ...geometry, origin: move(geometry.origin) };
  }
}

export function replaceVertex(
  geometry: Geometry2,
  ringIndex: number,
  vertexIndex: number,
  point: Point2,
): Geometry2 {
  if (
    !Number.isInteger(ringIndex) ||
    !Number.isInteger(vertexIndex) ||
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y)
  )
    throw new Error('Invalid vertex');
  const rings = geometryPoints(geometry);
  if (geometry.type === 'terrain' || !rings[ringIndex]?.[vertexIndex])
    throw new Error('Invalid vertex');
  const ring = rings[ringIndex]!;
  const first = ring[0]!,
    last = ring[ring.length - 1]!;
  const closed = geometry.type === 'polygon' && first.x === last.x && first.y === last.y;
  const endpoint = closed && (vertexIndex === 0 || vertexIndex === ring.length - 1);
  const changed = ring.map((old, index) =>
    index === vertexIndex || (endpoint && (index === 0 || index === ring.length - 1))
      ? { ...point }
      : old,
  );
  if (geometry.type === 'point') return { ...geometry, point };
  if (geometry.type === 'polyline') return { ...geometry, points: changed };
  return {
    ...geometry,
    exterior: ringIndex === 0 ? changed : geometry.exterior,
    holes: geometry.holes.map((ring, index) => (index + 1 === ringIndex ? changed : ring)),
  };
}

export function nearestVertex(
  geometry: Geometry2,
  screen: Point2,
  camera: Camera2,
): { ring: number; vertex: number } | undefined {
  if (geometry.type === 'terrain') return undefined;
  let best: { ring: number; vertex: number; distance: number } | undefined;
  geometryPoints(geometry).forEach((points, ring) =>
    points.forEach((point, vertex) => {
      const pixel = worldToScreen(point, camera);
      const distance = Math.hypot(pixel.x - screen.x, pixel.y - screen.y);
      if (distance <= 10 && (!best || distance < best.distance)) best = { ring, vertex, distance };
    }),
  );
  return best;
}

export function geometryDeltas(
  workspace: AtlasWorkspace,
  previews: Record<string, Geometry2>,
): AtlasDelta[] {
  const objects = new Set<string>();
  return Object.entries(previews).flatMap(([featureId, geometry]): AtlasDelta[] => {
    const feature = ownValue(workspace.features, featureId);
    if (!feature || ownValue(workspace.layers, feature.layerId)?.locked) return [];
    if (feature.objectId) {
      const object = ownValue(workspace.objects, feature.objectId);
      if (!object || object.locks?.length || objects.has(object.objectId)) return [];
      objects.add(object.objectId);
      return [
        {
          op: 'put',
          collection: 'objects',
          id: object.objectId,
          value: { ...object, geometry, authored: true },
        },
      ];
    }
    return [
      {
        op: 'put',
        collection: 'features',
        id: featureId,
        value: { ...feature, presentation: { ...feature.presentation, geometry } },
      },
    ];
  });
}

export function commandForDeltas(
  workspace: AtlasWorkspace,
  deltas: AtlasDelta[],
  operationId: string,
  actorId: string,
  intent: AtlasCommand['intent'] = 'design_revision',
): AtlasCommand {
  return makeAtlasCommand(
    workspace,
    { operationId, projectId: workspace.projectId, actor: { id: actorId, kind: 'author' } },
    deltas,
    intent,
  );
}

export function parseGeometry(text: string): Geometry2 {
  const value: unknown = JSON.parse(text);
  if (validateGeometryShape(value).length) throw new Error('Invalid geometry');
  return value as Geometry2;
}

/** A display-only projection; adoption still passes all deltas through the real command service. */
export function previewCandidate(workspace: AtlasWorkspace, deltas: AtlasDelta[]): AtlasWorkspace {
  const next = { ...workspace };
  for (const delta of deltas) {
    const collection = { ...next[delta.collection] } as Record<string, unknown>;
    if (delta.op === 'put') collection[delta.id] = delta.value;
    else delete collection[delta.id];
    Object.assign(next, { [delta.collection]: collection });
  }
  return next;
}

export function fitCamera(items: RenderItem[], width: number, height: number): Camera2 {
  const bounds = items
    .map((item) => geometryBounds(item.geometry))
    .filter((item) => item !== undefined);
  if (!bounds.length) return { x: 48, y: 48, zoom: 1, rotation: 0 };
  const minX = Math.min(...bounds.map((item) => item.minX));
  const minY = Math.min(...bounds.map((item) => item.minY));
  const maxX = Math.max(...bounds.map((item) => item.maxX));
  const maxY = Math.max(...bounds.map((item) => item.maxY));
  const zoom = Math.min(
    8,
    Math.max(
      0.05,
      Math.min((width - 64) / Math.max(maxX - minX, 1), (height - 64) / Math.max(maxY - minY, 1)),
    ),
  );
  return {
    x: width / 2 - ((minX + maxX) / 2) * zoom,
    y: height / 2 - ((minY + maxY) / 2) * zoom,
    zoom,
    rotation: 0,
  };
}

export function parseDrawingPoints(text: string): Point2[] {
  const value: unknown = JSON.parse(text);
  if (
    !Array.isArray(value) ||
    value.length > 2048 ||
    !value.every(
      (point: unknown) =>
        point !== null &&
        typeof point === 'object' &&
        'x' in point &&
        'y' in point &&
        typeof point.x === 'number' &&
        Number.isFinite(point.x) &&
        typeof point.y === 'number' &&
        Number.isFinite(point.y),
    )
  )
    throw new Error('Invalid coordinates');
  return value as Point2[];
}

/** One projection is shared by paint, minimap, hit testing and gesture starts. */
export function projectEditPreviews(
  items: RenderItem[],
  previews: Record<string, Geometry2>,
): RenderItem[] {
  return items.map((item) => ({
    ...item,
    geometry: ownValue(previews, item.feature.featureId) ?? item.geometry,
  }));
}

// ── Wave 8B Live Sandbox as-of-T + SpatialFog + POV Projection ──

interface ParsedFogPayload {
  defaultVisibility: 'public' | 'rumored' | 'secret_author_only';
  discoveredByCharacterIds: string[];
  readerUnlockedAtEpisodeId?: string;
  readerUnlockedAtOrdinal?: number;
  surfaceFacadeTitle?: string;
  surfaceFacadeNote?: string;
  linkedPromiseId?: string;
}

function readSpatialFog(
  entity: Pick<SpatialObject | Connection, 'extensions'> & { properties?: Record<string, unknown> },
): ParsedFogPayload | undefined {
  const ext = entity.extensions?.find(
    (e) => e.namespace === 'closure:spatial-fog' && e.schemaVersion === 1,
  );
  if (ext && isRecord(ext.payload)) {
    const p = ext.payload;
    const vis = p.defaultVisibility;
    const normalizedVis =
      vis === 'public'
        ? 'public'
        : vis === 'rumored'
          ? 'rumored'
          : vis === 'secret_author_only' || vis === 'hidden' || vis === 'secret' || vis === 'masked'
            ? 'secret_author_only'
            : undefined;
    if (normalizedVis) {
      return {
        defaultVisibility: normalizedVis,
        discoveredByCharacterIds: Array.isArray(p.discoveredByCharacterIds)
          ? p.discoveredByCharacterIds.filter((v): v is string => typeof v === 'string')
          : [],
        ...(typeof p.readerUnlockedAtEpisodeId === 'string'
          ? { readerUnlockedAtEpisodeId: p.readerUnlockedAtEpisodeId }
          : {}),
        ...(typeof p.readerUnlockedAtOrdinal === 'number' &&
        Number.isFinite(p.readerUnlockedAtOrdinal)
          ? { readerUnlockedAtOrdinal: p.readerUnlockedAtOrdinal }
          : {}),
        ...(typeof p.surfaceFacadeTitle === 'string' && p.surfaceFacadeTitle.trim()
          ? { surfaceFacadeTitle: p.surfaceFacadeTitle.trim() }
          : {}),
        ...(typeof p.surfaceFacadeNote === 'string' && p.surfaceFacadeNote.trim()
          ? { surfaceFacadeNote: p.surfaceFacadeNote.trim() }
          : {}),
        ...(typeof p.linkedPromiseId === 'string' && p.linkedPromiseId.trim()
          ? { linkedPromiseId: p.linkedPromiseId.trim() }
          : {}),
      };
    }
  }
  const props = entity.properties;
  if (props && isRecord(props)) {
    const rawVis = props.defaultVisibility ?? props.visibility;
    if (rawVis === 'rumored' || rawVis === 'secret_author_only' || rawVis === 'secret') {
      return {
        defaultVisibility: rawVis === 'rumored' ? 'rumored' : 'secret_author_only',
        discoveredByCharacterIds: Array.isArray(props.discoveredByCharacterIds)
          ? props.discoveredByCharacterIds.filter((v): v is string => typeof v === 'string')
          : [],
        ...(typeof props.readerUnlockedAtEpisodeId === 'string'
          ? { readerUnlockedAtEpisodeId: props.readerUnlockedAtEpisodeId }
          : {}),
        ...(typeof props.readerUnlockedAtOrdinal === 'number' &&
        Number.isFinite(props.readerUnlockedAtOrdinal)
          ? { readerUnlockedAtOrdinal: props.readerUnlockedAtOrdinal }
          : {}),
        ...(typeof props.surfaceFacadeTitle === 'string' && props.surfaceFacadeTitle.trim()
          ? { surfaceFacadeTitle: props.surfaceFacadeTitle.trim() }
          : {}),
        ...(typeof props.surfaceFacadeNote === 'string' && props.surfaceFacadeNote.trim()
          ? { surfaceFacadeNote: props.surfaceFacadeNote.trim() }
          : {}),
        ...(typeof props.secretPromiseId === 'string' && props.secretPromiseId.trim()
          ? { linkedPromiseId: props.secretPromiseId.trim() }
          : {}),
      };
    }
  }
  return undefined;
}

function readNarrativeSpatial(object: SpatialObject): {
  controllingFactionId?: string;
  controlStatus?: ProjectedObjectMeta['damageState'];
  damageSummary?: string;
} {
  const result: {
    controllingFactionId?: string;
    controlStatus?: ProjectedObjectMeta['damageState'];
    damageSummary?: string;
  } = {};
  const ext = object.extensions?.find(
    (e) => e.namespace === 'closure:narrative-spatial' && e.schemaVersion === 1,
  );
  if (ext && isRecord(ext.payload)) {
    if (typeof ext.payload.controllingFactionId === 'string' && ext.payload.controllingFactionId) {
      result.controllingFactionId = ext.payload.controllingFactionId;
    }
    if (typeof ext.payload.controlStatus === 'string') {
      const s = ext.payload.controlStatus;
      if (s === 'contested' || s === 'besieged' || s === 'fallen' || s === 'ruins') {
        result.controlStatus = s;
      }
    }
    if (typeof ext.payload.damageSummary === 'string' && ext.payload.damageSummary.trim()) {
      result.damageSummary = ext.payload.damageSummary.trim();
    }
  }
  const props = object.properties;
  if (props && isRecord(props)) {
    if (typeof props.controllingFactionId === 'string' && props.controllingFactionId) {
      result.controllingFactionId = props.controllingFactionId;
    } else if (typeof props.factionId === 'string' && props.factionId) {
      result.controllingFactionId = props.factionId;
    }
    const rawState = props.storyState ?? props.controlStatus;
    if (
      rawState === 'damaged' ||
      rawState === 'destroyed' ||
      rawState === 'sealed' ||
      rawState === 'occupied' ||
      rawState === 'contested' ||
      rawState === 'besieged' ||
      rawState === 'fallen' ||
      rawState === 'ruins'
    ) {
      result.controlStatus = rawState;
    }
    if (typeof props.sealReason === 'string' && props.sealReason.trim()) {
      result.damageSummary = props.sealReason.trim();
    } else if (typeof props.damageSummary === 'string' && props.damageSummary.trim()) {
      result.damageSummary = props.damageSummary.trim();
    }
  }
  return result;
}

function stableFactionIndex(factionId: string, existingOrder: Map<string, number>): number {
  const existing = existingOrder.get(factionId);
  if (existing !== undefined) return existing;
  let hash = 0;
  for (let i = 0; i < factionId.length; i++) {
    hash = (hash * 31 + factionId.charCodeAt(i)) >>> 0;
  }
  const idx = hash % 6;
  existingOrder.set(factionId, idx);
  return idx;
}

export function classifyConnectionStatus(
  connection: Connection,
  isSecret = false,
): ConnectionVisualStatus {
  const cond = connection.condition;
  if (cond?.kind === 'constant' && cond.value === 'false') return 'blocked';
  if (isSecret) return 'secret';
  if (cond) {
    if (
      cond.kind === 'predicate' ||
      cond.kind === 'authority' ||
      cond.kind === 'all' ||
      cond.kind === 'any' ||
      cond.kind === 'not'
    ) {
      return 'conditional';
    }
    if (cond.kind === 'constant' && cond.value === 'unknown') return 'open';
  }
  return 'open';
}

function formatQuantity(q?: { value: number; unit: string }): string | undefined {
  if (!q || !Number.isFinite(q.value)) return undefined;
  return `${q.value} ${q.unit}`;
}

function extractEntryOrdinal(
  entry: AtlasWorkspace['history'][number],
  episodeOrdinalById?: ReadonlyMap<string, number>,
): number | undefined {
  const candidates: Array<unknown> = [entry.eventRef?.payload, entry.qualificationRef?.payload];
  for (const payload of candidates) {
    if (!isRecord(payload)) continue;
    if (typeof payload.chapterOrdinal === 'number' && Number.isFinite(payload.chapterOrdinal)) {
      return payload.chapterOrdinal;
    }
    if (typeof payload.ordinal === 'number' && Number.isFinite(payload.ordinal)) {
      return payload.ordinal;
    }
    if (typeof payload.episodeId === 'string' && episodeOrdinalById?.has(payload.episodeId)) {
      return episodeOrdinalById.get(payload.episodeId);
    }
    if (typeof payload.chapterId === 'string' && episodeOrdinalById?.has(payload.chapterId)) {
      return episodeOrdinalById.get(payload.chapterId);
    }
  }
  const refId = entry.eventRef?.id;
  if (refId && episodeOrdinalById?.has(refId)) return episodeOrdinalById.get(refId);
  if (refId) {
    const match = /(?:ch|chapter|ep|episode)[-_:]?(\d+)/i.exec(refId);
    if (match) return Number(match[1]);
  }
  return undefined;
}

export interface ProjectWorkspaceMomentOptions {
  mode: 'baseline' | 'playback';
  asOfChapterOrdinal?: number;
  horizonMode: AtlasHorizonViewMode;
  viewpointId?: string;
  episodeOrdinalById?: ReadonlyMap<string, number>;
  /** Map from promiseId -> chapter ordinal where it was paid off/revealed (undefined if still unresolved). */
  promiseRevealOrdinalById?: ReadonlyMap<string, number | undefined>;
  factionLabelsById?: ReadonlyMap<string, string>;
  metricByEntityId?: ReadonlyMap<string, string>;
  highlightedObjectIds?: ReadonlySet<string>;
}

/**
 * Projects an AtlasWorkspace to a live moment (as-of-T) + horizon/POV (author / reader / character)
 * without mutating the underlying saved baseline workspace.
 */
export function projectWorkspaceAtMoment(
  workspace: AtlasWorkspace,
  options: ProjectWorkspaceMomentOptions,
): WorkspaceMomentProjection {
  const {
    mode,
    asOfChapterOrdinal,
    horizonMode,
    viewpointId,
    episodeOrdinalById,
    promiseRevealOrdinalById,
    factionLabelsById,
    metricByEntityId,
    highlightedObjectIds,
  } = options;

  const eventTicks: SpatialEventTick[] = [];
  const undoneOps = new Set(workspace.history.filter((h) => h.undoOf).map((h) => h.undoOf));
  const activeHistory = workspace.history.filter((h) => !h.undoOf && !undoneOps.has(h.operationId));

  // Build projected workspace by selectively folding story_change patches up to asOfChapterOrdinal.
  const projectedObjects: Record<string, SpatialObject> = {};
  for (const [id, obj] of Object.entries(workspace.objects)) {
    projectedObjects[id] = obj;
  }
  const projectedConnections: Record<string, Connection> = {};
  for (const [id, conn] of Object.entries(workspace.connections)) {
    projectedConnections[id] = conn;
  }

  for (const entry of activeHistory) {
    if (entry.intent !== 'story_change' || !entry.storyPatches?.length) continue;
    const entryOrdinal = extractEntryOrdinal(entry, episodeOrdinalById);
    if (entryOrdinal !== undefined) {
      const targetNames = entry.storyPatches
        .map((p) =>
          p.collection === 'objects' ? (ownValue(workspace.objects, p.id)?.title ?? p.id) : p.id,
        )
        .slice(0, 2)
        .join('、');
      eventTicks.push({ ordinal: entryOrdinal, summary: targetNames });
    }
    const shouldApply =
      mode === 'playback' &&
      (asOfChapterOrdinal === undefined ||
        entryOrdinal === undefined ||
        entryOrdinal <= asOfChapterOrdinal);
    if (!shouldApply) continue;
    for (const patch of entry.storyPatches) {
      if (patch.collection === 'objects') {
        const current = ownValue(projectedObjects, patch.id);
        if (!current) continue;
        const patched = applyStoryPatch(current, patch);
        if (patched) projectedObjects[patch.id] = patched as SpatialObject;
      } else {
        const current = ownValue(projectedConnections, patch.id);
        if (!current) continue;
        const patched = applyStoryPatch(current, patch);
        if (patched) projectedConnections[patch.id] = patched as Connection;
      }
    }
  }

  // Also collect event ticks declared on entity properties/fog unlocks
  for (const obj of Object.values(workspace.objects)) {
    const changedAt =
      obj.properties && isRecord(obj.properties)
        ? obj.properties.changedAtChapterOrdinal
        : undefined;
    if (typeof changedAt === 'number' && Number.isFinite(changedAt)) {
      eventTicks.push({ ordinal: changedAt, summary: obj.title });
    }
    const fog = readSpatialFog(obj);
    if (fog) {
      const unlockOrd =
        fog.readerUnlockedAtOrdinal ??
        (fog.readerUnlockedAtEpisodeId
          ? episodeOrdinalById?.get(fog.readerUnlockedAtEpisodeId)
          : undefined) ??
        (fog.linkedPromiseId ? promiseRevealOrdinalById?.get(fog.linkedPromiseId) : undefined);
      if (unlockOrd !== undefined) {
        eventTicks.push({ ordinal: unlockOrd, summary: obj.title });
      }
    }
  }

  const factionOrder = new Map<string, number>();
  const objectMeta: Record<string, ProjectedObjectMeta> = {};
  const connectionMeta: Record<string, ProjectedConnectionMeta> = {};

  const resolveFog = (
    fog: ParsedFogPayload | undefined,
  ): { state: SpatialFogInfo['state']; unlockedAt?: number } => {
    if (!fog || fog.defaultVisibility === 'public') return { state: 'public' };
    const unlockedAt =
      fog.readerUnlockedAtOrdinal ??
      (fog.readerUnlockedAtEpisodeId
        ? episodeOrdinalById?.get(fog.readerUnlockedAtEpisodeId)
        : undefined) ??
      (fog.linkedPromiseId ? promiseRevealOrdinalById?.get(fog.linkedPromiseId) : undefined);

    const unlockedForReader =
      unlockedAt !== undefined &&
      asOfChapterOrdinal !== undefined &&
      unlockedAt <= asOfChapterOrdinal;

    if (horizonMode === 'author') {
      return { state: unlockedForReader ? 'public' : 'secret-author-badge', unlockedAt };
    }
    if (horizonMode === 'character') {
      const charKnown = Boolean(viewpointId && fog.discoveredByCharacterIds.includes(viewpointId));
      if (charKnown || unlockedForReader) return { state: 'public', unlockedAt };
      return {
        state: fog.defaultVisibility === 'rumored' ? 'rumored' : 'secret-hidden',
        unlockedAt,
      };
    }
    // horizonMode === 'reader'
    if (unlockedForReader) return { state: 'public', unlockedAt };
    return { state: fog.defaultVisibility === 'rumored' ? 'rumored' : 'secret-hidden', unlockedAt };
  };

  for (const [id, rawObj] of Object.entries(projectedObjects)) {
    let obj = rawObj;
    // In playback mode, respect changedAtChapterOrdinal property gating for baseline-embedded story states
    const changedAt =
      obj.properties && isRecord(obj.properties)
        ? obj.properties.changedAtChapterOrdinal
        : undefined;
    const storyStateActive =
      mode === 'baseline' ||
      asOfChapterOrdinal === undefined ||
      typeof changedAt !== 'number' ||
      changedAt <= asOfChapterOrdinal;

    if (!storyStateActive && obj.properties && isRecord(obj.properties)) {
      const cleaned = cloneJson(obj);
      if (cleaned.properties) {
        delete cleaned.properties.storyState;
        delete cleaned.properties.sealReason;
      }
      obj = cleaned;
      projectedObjects[id] = obj;
    }

    const narrative = readNarrativeSpatial(obj);
    const fogPayload = readSpatialFog(obj);
    const fogResolved = resolveFog(fogPayload);

    const meta: ProjectedObjectMeta = {};
    const maskedByFog =
      horizonMode !== 'author' &&
      (fogResolved.state === 'secret-hidden' || fogResolved.state === 'rumored');
    if (!maskedByFog) {
      if (storyStateActive && narrative.controlStatus) {
        meta.damageState = narrative.controlStatus;
        if (narrative.damageSummary) meta.damageLabel = narrative.damageSummary;
      }
      if (narrative.controllingFactionId) {
        meta.factionId = narrative.controllingFactionId;
        meta.factionIndex = stableFactionIndex(narrative.controllingFactionId, factionOrder);
        meta.factionLabel =
          factionLabelsById?.get(narrative.controllingFactionId) ?? narrative.controllingFactionId;
      }
    }
    if (fogPayload && fogResolved.state !== 'public') {
      meta.fog = {
        state: fogResolved.state,
        ...(fogPayload.surfaceFacadeTitle ? { facadeTitle: fogPayload.surfaceFacadeTitle } : {}),
        ...(fogPayload.surfaceFacadeNote && horizonMode === 'character'
          ? { misbeliefNote: fogPayload.surfaceFacadeNote }
          : {}),
        ...(fogPayload.linkedPromiseId ? { linkedPromiseId: fogPayload.linkedPromiseId } : {}),
        ...(fogResolved.unlockedAt !== undefined
          ? { unlockedAtOrdinal: fogResolved.unlockedAt }
          : {}),
      };
    }
    const metric = maskedByFog
      ? undefined
      : (metricByEntityId?.get(id) ??
        (obj.locationId ? metricByEntityId?.get(obj.locationId) : undefined));
    if (metric) meta.metricBadge = metric;
    if (
      highlightedObjectIds?.has(id) ||
      (obj.locationId && highlightedObjectIds?.has(obj.locationId))
    ) {
      meta.highlighted = true;
    }
    if (Object.keys(meta).length > 0) objectMeta[id] = meta;
  }

  for (const [id, conn] of Object.entries(projectedConnections)) {
    const fogPayload = readSpatialFog(conn);
    const fogResolved = resolveFog(fogPayload);
    const isSecret = Boolean(fogPayload && fogPayload.defaultVisibility !== 'public');
    const hiddenByFog = fogResolved.state === 'secret-hidden';
    const status = classifyConnectionStatus(conn, isSecret);
    connectionMeta[id] = {
      status,
      hiddenByFog,
      isSecret,
      durationLabel: formatQuantity(conn.duration) ?? formatQuantity(conn.distance),
    };
  }

  const projectedWorkspace: AtlasWorkspace = {
    ...workspace,
    objects: projectedObjects,
    connections: projectedConnections,
  };

  // Deduplicate event ticks per ordinal
  const tickByOrdinal = new Map<number, string[]>();
  for (const tick of eventTicks) {
    const list = tickByOrdinal.get(tick.ordinal) ?? [];
    if (tick.summary && !list.includes(tick.summary)) list.push(tick.summary);
    tickByOrdinal.set(tick.ordinal, list);
  }
  const dedupedTicks = [...tickByOrdinal.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ordinal, summaries]) => ({ ordinal, summary: summaries.join('、') }));

  return {
    projectedWorkspace,
    objectMeta,
    connectionMeta,
    eventTicks: dedupedTicks,
  };
}
