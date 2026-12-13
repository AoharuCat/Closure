import type {
  AtlasDelta,
  AtlasWorkspace,
  AuthorityRef,
  Bounds2,
  Connection,
  Diagnostic,
  JsonValue,
  MapFeature,
  Point2,
  SpatialObject,
  VersionPrecondition,
} from './types';
import {
  finitePoint,
  geometryBounds,
  terrainFingerprint,
  validateGeometry,
  type Terrain2,
} from './geometry';
import { finiteDijkstra, type WeightedArc } from './geography-dijkstra';
import { cloneJson, ownValue, stableStringify, validateAtlasWorkspace } from './validation';

export const GEOGRAPHY_GENERATOR_VERSION = 'closure-grid-geography/1';
export type GenerationStage =
  | 'validate'
  | 'terrain'
  | 'water'
  | 'rivers'
  | 'settlements'
  | 'roads'
  | 'regions'
  | 'candidate';
export type GenerationConstraint =
  | {
      kind: 'height';
      cellX: number;
      cellY: number;
      min: number;
      max: number;
      strength: 'hard' | 'preference';
    }
  | {
      kind: 'settlement';
      objectId: string;
      at: Point2;
      title: string;
      strength: 'hard' | 'preference';
    }
  | { kind: 'forbidden'; bounds: Bounds2; strength: 'hard' | 'preference' }
  | { kind: 'road'; fromObjectId: string; toObjectId: string; strength: 'hard' | 'preference' }
  | { kind: 'unknown'; description: string; strength: 'hard' | 'preference' };
export interface GenerationRequest {
  generatorVersion: string;
  seed: string;
  baseRevision: number;
  mapId: string;
  layerId: string;
  domainId: string;
  frameId: string;
  idPrefix: string;
  width: number;
  height: number;
  cellSize: number;
  origin: Point2;
  waterLevel?: number;
  settlementCount?: number;
  riverCount?: number;
  regionCount?: number;
  template?: 'fantasy' | 'modern' | 'game';
  constraints?: GenerationConstraint[];
  sourceRefs?: AuthorityRef[];
  /** Optional immutable input height field, e.g. a terrain brush result, for rebuilding derivatives. */
  inputTerrain?: Terrain2;
  /** Regeneration replaces only own unmodified content fully contained by this rectangle. */
  regeneration?: { bounds: Bounds2 };
  /** Rebuild derivatives of an exact already-saved field; preserve settlement identity/positions. */
  rebuild?: { terrainObjectId: string; terrainVersion: number };
}
export interface GenerationControl {
  cancelled?: () => boolean;
  onStage?: (stage: GenerationStage) => void;
}
export interface GeographyCandidate {
  status: 'ready' | 'conflict' | 'unknown' | 'cancelled' | 'unsupported';
  generatorVersion: string;
  seed: string;
  baseRevision: number;
  deltas: AtlasDelta[];
  adoptionDeltas: AtlasDelta[];
  preconditions: VersionPrecondition[];
  diagnostics: Diagnostic[];
  stages: GenerationStage[];
  coverage: {
    terrain: boolean;
    water: boolean;
    rivers: boolean;
    settlements: boolean;
    roads: boolean;
    regions: boolean;
    physicalScale: 'known' | 'unknown';
  };
}
export interface TerrainBrush {
  center: Point2;
  radius: number;
  strength: number;
  mode: 'raise' | 'lower' | 'set';
  lockedCellIndices?: readonly number[];
}
const clamp = (n: number) => Math.max(0, Math.min(1, n));
const inside = (p: Point2, b: Bounds2) =>
  p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY;
const validBounds = (b: Bounds2) =>
  [b.minX, b.minY, b.maxX, b.maxY].every(Number.isFinite) && b.minX < b.maxX && b.minY < b.maxY;
const containsBounds = (a: Bounds2, b: Bounds2) =>
  a.minX <= b.minX && a.minY <= b.minY && a.maxX >= b.maxX && a.maxY >= b.maxY;
const intersectsBounds = (a: Bounds2, b: Bounds2) =>
  a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
const square = (
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): Extract<SpatialObject['geometry'], { type: 'polygon' }> => ({
  type: 'polygon',
  exterior: [
    { x: minX, y: minY },
    { x: maxX, y: minY },
    { x: maxX, y: maxY },
    { x: minX, y: maxY },
  ],
  holes: [],
});
/** Editing returns new values/origin; neither the source terrain nor lock list is mutated. */
export function applyTerrainBrush(terrain: Terrain2, brush: TerrainBrush): Terrain2 {
  if (
    validateGeometry(terrain).length ||
    !finitePoint(brush.center) ||
    !Number.isFinite(brush.radius) ||
    brush.radius <= 0 ||
    !Number.isFinite(brush.strength) ||
    brush.strength < 0 ||
    brush.strength > 1
  )
    throw new RangeError('Invalid terrain brush or source field.');
  const locks = new Set(brush.lockedCellIndices ?? []);
  const values = terrain.values.map((value, index) => {
    if (locks.has(index)) return value;
    const x = terrain.origin.x + ((index % terrain.width) + 0.5) * terrain.cellSize;
    const y = terrain.origin.y + (Math.floor(index / terrain.width) + 0.5) * terrain.cellSize;
    const d = Math.hypot(x - brush.center.x, y - brush.center.y);
    if (d > brush.radius) return value;
    const influence = 1 - d / brush.radius;
    return clamp(
      brush.mode === 'set'
        ? value + (brush.strength - value) * influence
        : value + influence * brush.strength * (brush.mode === 'raise' ? 1 : -1),
    );
  });
  return { ...terrain, origin: { ...terrain.origin }, values };
}
/** FNV-1a seed expansion and xorshift32 are fixed by generator version. */
function seededRandom(seed: string): () => number {
  let state = 2166136261;
  for (let i = 0; i < seed.length; i++)
    state = Math.imul(state ^ seed.charCodeAt(i), 16777619) >>> 0;
  if (!state) state = 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}
class GenerationCancelled extends Error {}
/** A bounded creative layout program, not a geology, climate, economy or world-rule simulator. */
export function generateGeography(
  workspace: AtlasWorkspace,
  request: GenerationRequest,
  control: GenerationControl = {},
): GeographyCandidate {
  const stages: GenerationStage[] = [],
    diagnostics: Diagnostic[] = [];
  const coverage: GeographyCandidate['coverage'] = {
    terrain: false,
    water: false,
    rivers: false,
    settlements: false,
    roads: false,
    regions: false,
    physicalScale: 'unknown',
  };
  const result = (
    status: GeographyCandidate['status'],
    deltas: AtlasDelta[] = [],
    adoptionDeltas: AtlasDelta[] = [],
    preconditions: VersionPrecondition[] = [],
  ): GeographyCandidate => ({
    status,
    generatorVersion: GEOGRAPHY_GENERATOR_VERSION,
    seed: request.seed,
    baseRevision: request.baseRevision,
    deltas,
    adoptionDeltas,
    preconditions,
    diagnostics,
    stages,
    coverage,
  });
  const issue = (code: string, message: string, ids?: string[]) =>
    diagnostics.push({ code, message, ...(ids ? { ids } : {}) });
  const checkCancel = () => {
    if (control.cancelled?.()) throw new GenerationCancelled();
  };
  const stage = (s: GenerationStage) => {
    checkCancel();
    stages.push(s);
    control.onStage?.(s);
    checkCancel();
  };
  try {
    stage('validate');
    if (request.generatorVersion !== GEOGRAPHY_GENERATOR_VERSION) {
      issue(
        'generator-version',
        'Unknown generator versions cannot silently replace adopted structure.',
      );
      return result('unsupported');
    }
    if (request.baseRevision !== workspace.revision) {
      issue('stale-generation', 'Generation base revision no longer matches the workspace.');
      return result('conflict');
    }
    const { width, height, cellSize, origin } = request;
    const template = request.template ?? 'fantasy';
    const preset =
      template === 'modern'
        ? { settlementCount: 8, separation: 2, slopeCost: 18 }
        : template === 'game'
          ? { settlementCount: 5, separation: 3, slopeCost: 8 }
          : { settlementCount: 6, separation: 2.5, slopeCost: 12 };
    const waterLevel = request.waterLevel ?? 0.35,
      settlementCount = request.settlementCount ?? preset.settlementCount,
      riverCount = request.riverCount ?? 3,
      regionCount = request.regionCount ?? 3;
    const map = ownValue(workspace.maps, request.mapId),
      layer = ownValue(workspace.layers, request.layerId),
      domain = ownValue(workspace.domains, request.domainId),
      frame = ownValue(workspace.frames, request.frameId);
    if (
      !map ||
      !layer ||
      !domain ||
      !frame ||
      layer.mapId !== map.mapId ||
      map.domainId !== domain.domainId ||
      frame.domainId !== domain.domainId ||
      (map.frameId !== undefined && map.frameId !== frame.frameId) ||
      map.floorId !== undefined ||
      map.viewKind !== 'region' ||
      layer.locked
    ) {
      issue(
        'generation-target',
        'Generation needs a compatible unlocked region map/layer and static planar frame.',
      );
      return result('conflict');
    }
    if (
      domain.geometryKind !== 'plane' ||
      domain.dimension !== 2 ||
      frame.trajectoryRef ||
      frame.transform
    ) {
      issue(
        'unsupported-generation-space',
        'Only a declared local static plane is generated; transformed/dynamic/3D domains remain editable records.',
      );
      return result('unsupported');
    }
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 8 ||
      height < 8 ||
      width > 96 ||
      height > 96 ||
      !finitePoint(origin) ||
      !Number.isFinite(cellSize) ||
      cellSize <= 0 ||
      !Number.isFinite(waterLevel) ||
      waterLevel <= 0 ||
      waterLevel >= 1 ||
      ![settlementCount, riverCount, regionCount].every(
        (n) => Number.isInteger(n) && n >= 0 && n <= 32,
      ) ||
      request.seed.length > 256 ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(request.idPrefix) ||
      (request.constraints?.length ?? 0) > 128 ||
      (request.sourceRefs?.length ?? 0) > 128
    ) {
      issue(
        'generation-bounds',
        'Generation parameters exceed finite dimension, count, seed or identity limits.',
      );
      return result('conflict');
    }
    const extent: Bounds2 = {
      minX: origin.x,
      minY: origin.y,
      maxX: origin.x + width * cellSize,
      maxY: origin.y + height * cellSize,
    };
    if (!finitePoint({ x: extent.maxX, y: extent.maxY })) {
      issue('generation-bounds', 'Terrain extent exceeds finite local coordinates.');
      return result('conflict');
    }
    const local = request.regeneration?.bounds;
    if (local && (!validBounds(local) || !containsBounds(extent, local))) {
      issue(
        'regeneration-bounds',
        'Local regeneration must be a finite rectangle wholly inside the terrain field.',
      );
      return result('conflict');
    }
    const constraints = request.constraints ?? [];
    for (const c of constraints) {
      if (
        c.kind === 'height' &&
        (!Number.isInteger(c.cellX) ||
          !Number.isInteger(c.cellY) ||
          c.cellX < 0 ||
          c.cellY < 0 ||
          c.cellX >= width ||
          c.cellY >= height ||
          !Number.isFinite(c.min) ||
          !Number.isFinite(c.max) ||
          c.min < 0 ||
          c.max > 1 ||
          c.min > c.max)
      ) {
        issue('invalid-height-constraint', 'Height constraint is outside the finite field.');
        return result('conflict');
      }
      if (
        c.kind === 'settlement' &&
        (!finitePoint(c.at) || !inside(c.at, extent) || !c.objectId || c.objectId.length > 128)
      ) {
        issue(
          'invalid-settlement-constraint',
          'Settlement constraint has invalid identity or coordinates.',
        );
        return result('conflict');
      }
      if (c.kind === 'forbidden' && !validBounds(c.bounds)) {
        issue('invalid-forbidden-constraint', 'Forbidden region is invalid.');
        return result('conflict');
      }
    }
    coverage.physicalScale =
      frame.spaceKind === 'metric' &&
      frame.unit !== null &&
      ['mm', 'cm', 'm', 'km'].includes(frame.unit)
        ? 'known'
        : 'unknown';
    const terrainId = `${request.idPrefix}:terrain`,
      family = request.idPrefix;
    const own = (o: SpatialObject) =>
      o.properties?.generatorFamily === family &&
      o.properties.generatorMapId === request.mapId &&
      o.domainId === request.domainId &&
      o.frameId === request.frameId;
    const protectedIds = new Set(
      Object.values(workspace.objects)
        .filter((o) => o.authored || (o.locks?.length ?? 0) > 0 || !own(o))
        .map((o) => o.objectId),
    );
    const protectedConnections = new Set(
      Object.values(workspace.connections)
        .filter((c) => c.authored || c.locks?.length)
        .map((c) => c.connectionId),
    );
    for (const c of Object.values(workspace.connections))
      if (protectedConnections.has(c.connectionId)) {
        protectedIds.add(c.from.objectId);
        if (c.destination.kind === 'object') protectedIds.add(c.destination.objectId);
        if (c.connectionId.startsWith(`${family}:road-`) && c.connectionId.endsWith(':passage'))
          protectedIds.add(c.connectionId.slice(0, -':passage'.length));
      }
    const existingTerrain = ownValue(workspace.objects, terrainId);
    if (
      existingTerrain &&
      (!own(existingTerrain) ||
        ((existingTerrain.authored || existingTerrain.locks?.length) &&
          (!request.inputTerrain ||
            stableStringify(existingTerrain.geometry) !== stableStringify(request.inputTerrain))))
    ) {
      issue(
        'locked-terrain',
        'Authored/locked terrain can be used unchanged to rebuild derivatives; regeneration cannot replace it.',
      );
      return result('conflict');
    }
    if (request.rebuild) {
      if (
        request.rebuild.terrainObjectId !== terrainId ||
        request.rebuild.terrainVersion !== existingTerrain?.version ||
        !request.inputTerrain ||
        existingTerrain?.geometry?.type !== 'terrain' ||
        stableStringify(existingTerrain.geometry) !== stableStringify(request.inputTerrain)
      ) {
        issue(
          'stale-terrain-rebuild',
          'Rebuild must bind to the exact saved terrain identity, version and field.',
        );
        return result('conflict');
      }
      for (const o of Object.values(workspace.objects))
        if (own(o) && o.kind === 'settlement') protectedIds.add(o.objectId);
    }
    // A corridor crossing the local boundary keeps both endpoint identities and its object geometry.
    if (local) {
      for (const o of Object.values(workspace.objects))
        if (
          o.geometry &&
          o.objectId !== terrainId &&
          !containsBounds(local, geometryBounds(o.geometry))
        )
          protectedIds.add(o.objectId);
      for (const c of Object.values(workspace.connections)) {
        if (c.destination.kind !== 'object') {
          protectedIds.add(c.from.objectId);
          continue;
        }
        if (
          protectedIds.has(c.from.objectId) ||
          protectedIds.has(c.destination.objectId) ||
          c.locks?.length
        ) {
          protectedIds.add(c.from.objectId);
          protectedIds.add(c.destination.objectId);
        }
      }
    }
    stage('terrain');
    const random = seededRandom(request.seed),
      n = width * height;
    const hills = Array.from({ length: 7 }, () => ({
      x: random() * width,
      y: random() * height,
      radius: 0.12 + random() * 0.32,
      amplitude: 0.22 + random() * 0.36,
    }));
    let values = Array.from({ length: n }, (_, i) => {
      const x = i % width,
        y = Math.floor(i / width);
      const edge = Math.min(
        x / (width - 1),
        y / (height - 1),
        1 - x / (width - 1),
        1 - y / (height - 1),
      );
      let v = 0.08 + edge * 0.5 + (random() - 0.5) * 0.055;
      for (const hill of hills) {
        const distance = Math.hypot((x - hill.x) / width, (y - hill.y) / height);
        v += Math.max(0, 1 - distance / hill.radius) * hill.amplitude;
      }
      return clamp(v);
    });
    const point = (i: number): Point2 => ({
      x: origin.x + ((i % width) + 0.5) * cellSize,
      y: origin.y + (Math.floor(i / width) + 0.5) * cellSize,
    });
    const cell = (p: Point2) =>
      Math.min(height - 1, Math.floor((p.y - origin.y) / cellSize)) * width +
      Math.min(width - 1, Math.floor((p.x - origin.x) / cellSize));
    if (request.inputTerrain) {
      const t = request.inputTerrain;
      if (
        validateGeometry(t).length ||
        t.width !== width ||
        t.height !== height ||
        t.cellSize !== cellSize ||
        t.origin.x !== origin.x ||
        t.origin.y !== origin.y
      ) {
        issue(
          'terrain-input',
          'Input terrain must have exactly the target field geometry and valid bounded heights.',
        );
        return result('conflict');
      }
      values = [...t.values];
    }
    if (local) {
      const t = existingTerrain?.geometry;
      if (
        !t ||
        t.type !== 'terrain' ||
        validateGeometry(t).length ||
        t.width !== width ||
        t.height !== height ||
        t.cellSize !== cellSize ||
        t.origin.x !== origin.x ||
        t.origin.y !== origin.y ||
        (t.waterLevel ?? waterLevel) !== waterLevel
      ) {
        issue(
          'regeneration-field',
          'Local regeneration requires the matching previously adopted height field and water level.',
        );
        return result('conflict');
      }
      values = values.map((v, i) => (inside(point(i), local) ? v : t.values[i]!));
    }
    // Combine hard intervals before applying them; contradictory declarations never silently win by order.
    const intervals = new Map<number, { min: number; max: number }>();
    for (const c of constraints)
      if (c.kind === 'height') {
        const i = c.cellY * width + c.cellX;
        if (c.strength === 'preference') {
          if (!local || inside(point(i), local))
            values[i] = Math.max(c.min, Math.min(c.max, values[i]!));
          continue;
        }
        const old = intervals.get(i) ?? { min: 0, max: 1 };
        const combined = { min: Math.max(old.min, c.min), max: Math.min(old.max, c.max) };
        if (combined.min > combined.max) {
          issue('height-conflict', 'Hard terrain intervals contradict each other.');
          return result('conflict');
        }
        intervals.set(i, combined);
      }
    for (const [i, c] of intervals) {
      if (local && !inside(point(i), local) && (values[i]! < c.min || values[i]! > c.max)) {
        issue(
          'constraint-outside-local',
          'A hard height change would alter terrain outside the local regeneration boundary.',
        );
        return result('conflict');
      }
      values[i] = Math.max(c.min, Math.min(c.max, values[i]!));
    }
    const oldField = existingTerrain?.geometry;
    const changedCells =
      oldField?.type === 'terrain' && oldField.values.length === values.length
        ? values.map((v, i) => (v !== oldField.values[i] ? i : -1)).filter((i) => i >= 0)
        : [];
    if (local && changedCells.length) {
      for (const o of Object.values(workspace.objects))
        if (
          own(o) &&
          protectedIds.has(o.objectId) &&
          o.objectId !== terrainId &&
          o.geometry &&
          intersectsBounds(geometryBounds(o.geometry), local) &&
          changedCells.some((i) => inside(point(i), geometryBounds(o.geometry!)))
        ) {
          issue(
            'regeneration-boundary-conflict',
            'Changed terrain affects retained crossing/authored geometry; expand the explicit regeneration scope or preserve the height field.',
            [o.objectId],
          );
          return result('conflict');
        }
    }
    const terrain: Terrain2 = {
      type: 'terrain',
      width,
      height,
      cellSize,
      origin: { ...origin },
      values,
      waterLevel,
    };
    if (
      existingTerrain &&
      protectedIds.has(terrainId) &&
      stableStringify(existingTerrain.geometry) !== stableStringify(terrain)
    ) {
      issue(
        'locked-terrain-constraint',
        'A hard constraint would alter the protected input height field.',
      );
      return result('conflict');
    }
    const fingerprint = terrainFingerprint(terrain);
    const objects: SpatialObject[] = [],
      connections: Connection[] = [];
    const generatorRef: AuthorityRef = {
      authority: 'atlas-generator',
      id: `${GEOGRAPHY_GENERATOR_VERSION}:${request.seed}`,
      revision: '1',
    };
    const sources = [generatorRef, ...(request.sourceRefs ?? [])];
    const makeObject = (
      id: string,
      kind: SpatialObject['kind'],
      title: string,
      geometry: NonNullable<SpatialObject['geometry']>,
    ): SpatialObject => ({
      objectId: id,
      kind,
      title,
      domainId: request.domainId,
      frameId: request.frameId,
      geometry,
      sourceRefs: sources,
      adoption: 'candidate',
      version: 0,
      properties: {
        generatorFamily: family,
        generatorMapId: request.mapId,
        generatorVersion: GEOGRAPHY_GENERATOR_VERSION,
        seed: request.seed,
        template: request.template ?? 'fantasy',
        ...(['water', 'river', 'road', 'region'].includes(kind)
          ? { terrainObjectId: terrainId, terrainFingerprint: fingerprint }
          : {}),
      },
    });
    const terrainObject = makeObject(terrainId, 'terrain', '地形', terrain);
    terrainObject.properties = {
      ...terrainObject.properties,
      parameters: {
        width,
        height,
        cellSize,
        origin: { ...origin },
        waterLevel,
        settlementCount,
        riverCount,
        regionCount,
        constraints: constraints as unknown as JsonValue,
      },
    };
    objects.push(terrainObject);
    coverage.terrain = true;
    const neighbors = (i: number): number[] => {
      const x = i % width,
        y = Math.floor(i / width);
      return [
        x > 0 ? i - 1 : -1,
        x < width - 1 ? i + 1 : -1,
        y > 0 ? i - width : -1,
        y < height - 1 ? i + width : -1,
      ].filter((j) => j >= 0);
    };
    stage('water');
    // Editable cell-row polygons have a bounded vertex count and preserve every water cell.
    for (let y = 0; y < height; y++) {
      checkCancel();
      for (let x = 0; x < width; ) {
        if (values[y * width + x]! > waterLevel) {
          x++;
          continue;
        }
        const start = x;
        while (x < width && values[y * width + x]! <= waterLevel) x++;
        objects.push(
          makeObject(
            `${family}:water-${y}-${start}`,
            'water',
            '水域',
            square(
              origin.x + start * cellSize,
              origin.y + y * cellSize,
              origin.x + x * cellSize,
              origin.y + (y + 1) * cellSize,
            ),
          ),
        );
      }
    }
    coverage.water = true;
    stage('rivers');
    // Drainage picks strictly lower neighbors, as in Azgaar's addDownhill; sinks are reported, not invented outlets.
    const high = values
      .map((v, i) => ({ v, i }))
      .filter(({ v }) => v > waterLevel + 0.12)
      .sort((a, b) => b.v - a.v || a.i - b.i);
    const riverCells = new Set<number>();
    let madeRivers = 0;
    for (const source of high) {
      checkCancel();
      if (madeRivers >= riverCount) break;
      if (riverCells.has(source.i)) continue;
      const path = [source.i];
      let current = source.i;
      while (path.length < n) {
        const next = neighbors(current).sort((a, b) => values[a]! - values[b]! || a - b)[0];
        if (next === undefined || values[next]! >= values[current]!) break;
        path.push(next);
        if (values[next]! <= waterLevel || riverCells.has(next)) break;
        current = next;
      }
      if (path.length < 3) continue;
      const mouth = path[path.length - 1]!;
      const river = makeObject(`${family}:river-${madeRivers++}`, 'river', '河流', {
        type: 'polyline',
        points: path.map(point),
      });
      river.properties = {
        ...river.properties,
        outlet:
          values[mouth]! <= waterLevel
            ? 'water'
            : riverCells.has(mouth)
              ? 'confluence'
              : 'local-sink',
      };
      objects.push(river);
      path.forEach((i) => riverCells.add(i));
    }
    if (madeRivers < riverCount)
      issue(
        'river-preference',
        `Only ${madeRivers} finite descending river paths exist under this height field.`,
      );
    coverage.rivers = true;
    stage('settlements');
    const forbidden = constraints.filter(
      (c): c is Extract<GenerationConstraint, { kind: 'forbidden' }> => c.kind === 'forbidden',
    );
    const blockedCell = (i: number) =>
      forbidden.some(
        (c) =>
          c.strength === 'hard' &&
          intersectsBounds(c.bounds, {
            minX: origin.x + (i % width) * cellSize,
            minY: origin.y + Math.floor(i / width) * cellSize,
            maxX: origin.x + ((i % width) + 1) * cellSize,
            maxY: origin.y + (Math.floor(i / width) + 1) * cellSize,
          }),
      );
    const settlements: SpatialObject[] = [];
    // Retained authored/locked/boundary settlements are anchors, never mutated or re-identified.
    for (const o of Object.values(workspace.objects))
      if (
        protectedIds.has(o.objectId) &&
        o.kind === 'settlement' &&
        o.domainId === request.domainId &&
        o.frameId === request.frameId &&
        o.floorId === undefined &&
        o.geometry?.type === 'point' &&
        inside(o.geometry.point, extent)
      )
        settlements.push(o);
    if (settlements.length > 128) {
      issue(
        'retained-settlement-budget',
        'The selected field contains too many retained settlement anchors for this finite job.',
      );
      return result('conflict');
    }
    for (const c of constraints)
      if (c.kind === 'settlement') {
        const existing = ownValue(workspace.objects, c.objectId);
        if (existing && protectedIds.has(c.objectId)) {
          if (
            existing.kind !== 'settlement' ||
            existing.geometry?.type !== 'point' ||
            existing.domainId !== request.domainId ||
            existing.frameId !== request.frameId ||
            existing.geometry.point.x !== c.at.x ||
            existing.geometry.point.y !== c.at.y
          ) {
            issue(
              'locked-settlement-constraint',
              'A constraint would relocate a retained authored or boundary settlement.',
              [c.objectId],
            );
            return result('conflict');
          }
          continue;
        }
        const i = cell(c.at);
        if (values[i]! <= waterLevel || blockedCell(i) || (local && !inside(c.at, local))) {
          issue(
            'settlement-constraint',
            'A requested settlement violates land, forbidden-area or local-boundary constraints.',
            [c.objectId],
          );
          if (c.strength === 'hard') return result('conflict');
          continue;
        }
        if (settlements.some((o) => o.objectId === c.objectId)) {
          issue('duplicate-settlement-constraint', 'Settlement constraints reuse an identity.', [
            c.objectId,
          ]);
          return result('conflict');
        }
        const settlement = makeObject(c.objectId, 'settlement', c.title, {
          type: 'point',
          point: { ...c.at },
        });
        objects.push(settlement);
        settlements.push(settlement);
      }
    if (settlements.length > 128) {
      issue(
        'settlement-budget',
        'Settlement anchors and constraints exceed the finite generation budget.',
      );
      return result('conflict');
    }
    for (const o of settlements)
      if (
        o.geometry?.type === 'point' &&
        (values[cell(o.geometry.point)]! <= waterLevel || blockedCell(cell(o.geometry.point)))
      ) {
        issue(
          'retained-settlement-terrain',
          'The height field or a hard forbidden region conflicts with a retained settlement.',
          [o.objectId],
        );
        return result('conflict');
      }
    const scores = values
      .map((v, i) => ({
        i,
        score:
          v > waterLevel && !blockedCell(i)
            ? 1 -
              Math.abs(v - (waterLevel + 0.17)) +
              random() * 0.08 -
              (forbidden.some((c) => c.strength === 'preference' && inside(point(i), c.bounds))
                ? 0.5
                : 0)
            : -Infinity,
      }))
      .sort((a, b) => b.score - a.score || a.i - b.i);
    let generatedCount = settlements.length,
      autoIndex = 0;
    for (const { i, score } of scores) {
      if (generatedCount >= settlementCount || score === -Infinity) break;
      const at = point(i);
      if (
        (local && !inside(at, local)) ||
        settlements.some(
          (o) =>
            o.geometry?.type === 'point' &&
            Math.hypot(o.geometry.point.x - at.x, o.geometry.point.y - at.y) <
              cellSize * preset.separation,
        )
      )
        continue;
      let id = `${family}:settlement-${autoIndex++}`;
      while (protectedIds.has(id) || settlements.some((o) => o.objectId === id))
        id = `${family}:settlement-${autoIndex++}`;
      const settlement = makeObject(id, 'settlement', `候选聚落 ${generatedCount + 1}`, {
        type: 'point',
        point: at,
      });
      objects.push(settlement);
      settlements.push(settlement);
      generatedCount++;
    }
    if (generatedCount < settlementCount)
      issue(
        'settlement-preference',
        `Only ${generatedCount} eligible, separated settlement sites exist.`,
      );
    coverage.settlements = true;
    stage('roads');
    const graph = new Map<string, WeightedArc[]>();
    for (let i = 0; i < n; i++) {
      checkCancel();
      if (values[i]! <= waterLevel || blockedCell(i) || (local && !inside(point(i), local)))
        continue;
      graph.set(
        String(i),
        neighbors(i)
          .filter(
            (j) =>
              values[j]! > waterLevel && !blockedCell(j) && (!local || inside(point(j), local)),
          )
          .map((j) => ({
            to: String(j),
            edgeId: `${i}-${j}`,
            weight:
              1 +
              Math.abs(values[i]! - values[j]!) * preset.slopeCost +
              (riverCells.has(j) ? 2 : 0) +
              (forbidden.some((c) => c.strength === 'preference' && inside(point(j), c.bounds))
                ? 10
                : 0),
          })),
      );
    }
    const pairs: { from: SpatialObject; to: SpatialObject; hard: boolean }[] = [];
    // A deterministic nearest-previous tree proposes a finite road network, without asserting unknown bridges.
    for (let i = 1; i < settlements.length; i++) {
      const to = settlements[i]!,
        p = (to.geometry as Extract<SpatialObject['geometry'], { type: 'point' }>).point;
      const from = settlements.slice(0, i).sort((a, b) => {
        const pa = (a.geometry as Extract<SpatialObject['geometry'], { type: 'point' }>).point,
          pb = (b.geometry as Extract<SpatialObject['geometry'], { type: 'point' }>).point;
        return (
          Math.hypot(pa.x - p.x, pa.y - p.y) - Math.hypot(pb.x - p.x, pb.y - p.y) ||
          (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0)
        );
      })[0]!;
      pairs.push({ from, to, hard: false });
    }
    for (const c of constraints)
      if (c.kind === 'road') {
        const from = settlements.find((o) => o.objectId === c.fromObjectId),
          to = settlements.find((o) => o.objectId === c.toObjectId);
        if (!from || !to) {
          issue(
            'road-endpoint-constraint',
            'Road constraint references absent settlement endpoints.',
          );
          if (c.strength === 'hard') return result('conflict');
          continue;
        }
        pairs.push({ from, to, hard: c.strength === 'hard' });
      }
    const madePairs = new Set<string>();
    let roadIndex = 0;
    for (const pair of pairs) {
      checkCancel();
      const pairKey = [pair.from.objectId, pair.to.objectId].sort().join('|');
      if (madePairs.has(pairKey)) continue;
      const a = (pair.from.geometry as Extract<SpatialObject['geometry'], { type: 'point' }>).point,
        b = (pair.to.geometry as Extract<SpatialObject['geometry'], { type: 'point' }>).point;
      const path = finiteDijkstra(String(cell(a)), String(cell(b)), graph, n, control.cancelled);
      if (path.cancelled) throw new GenerationCancelled();
      if (!path.path || (a.x === b.x && a.y === b.y)) {
        issue('road-disconnected', 'No bounded land route meets this requested connection.', [
          pair.from.objectId,
          pair.to.objectId,
        ]);
        if (pair.hard) return result('conflict');
        continue;
      }
      const points =
        path.path.nodes.length === 1
          ? [{ ...a }, { ...b }]
          : path.path.nodes.map((i) => point(Number(i)));
      points[0] = { ...a };
      points[points.length - 1] = { ...b };
      const roadId = `${family}:road-${roadIndex++}`,
        connectionId = `${roadId}:passage`;
      objects.push(makeObject(roadId, 'road', '道路', { type: 'polyline', points }));
      const connection: Connection = {
        connectionId,
        from: { objectId: pair.from.objectId },
        destination: { kind: 'object', objectId: pair.to.objectId },
        direction: 'bidirectional',
        passageKind: 'road',
        sourceRefs: sources,
        adoption: 'candidate',
        version: 0,
        extensions: [
          {
            namespace: 'closure:terrain-derived',
            schemaVersion: 1,
            payload: { terrainObjectId: terrainId, terrainFingerprint: fingerprint },
          },
        ],
      };
      if (coverage.physicalScale === 'known') {
        let length = 0;
        for (let i = 1; i < points.length; i++)
          length += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
        connection.distance = { value: length, unit: frame.unit! };
      }
      connections.push(connection);
      madePairs.add(pairKey);
    }
    coverage.roads = true;
    stage('regions');
    // Regions are editable planning bands; they do not invent political ownership or faction facts.
    const regionExtent = local ?? extent;
    for (let i = 0; i < regionCount; i++) {
      const x0 = regionExtent.minX + ((regionExtent.maxX - regionExtent.minX) * i) / regionCount,
        x1 = regionExtent.minX + ((regionExtent.maxX - regionExtent.minX) * (i + 1)) / regionCount;
      objects.push(
        makeObject(
          `${family}:region-${i}`,
          'region',
          `候选区域 ${i + 1}`,
          square(x0, regionExtent.minY, x1, regionExtent.maxY),
        ),
      );
    }
    coverage.regions = true;
    stage('candidate');
    if (
      new Set(objects.map((o) => o.objectId)).size !== objects.length ||
      new Set(connections.map((c) => c.connectionId)).size !== connections.length
    ) {
      issue(
        'generated-id-collision',
        'Requested settlement identities collide with other generated entities.',
      );
      return result('conflict');
    }
    for (const o of objects)
      if (o.geometry && validateGeometry(o.geometry).length) {
        issue('invalid-generated-geometry', 'A generated object failed deterministic validation.', [
          o.objectId,
        ]);
        return result('conflict');
      }
    // Conservative replacement: retained content and crossing geometries remain byte-for-byte untouched.
    const removals = new Set(
      Object.values(workspace.objects)
        .filter(
          (o) =>
            own(o) &&
            !protectedIds.has(o.objectId) &&
            (!local ||
              o.objectId === terrainId ||
              (o.geometry && containsBounds(local, geometryBounds(o.geometry)))),
        )
        .map((o) => o.objectId),
    );
    for (const c of Object.values(workspace.connections))
      if (
        c.destination.kind !== 'object' ||
        protectedConnections.has(c.connectionId) ||
        !c.connectionId.startsWith(`${family}:road-`)
      ) {
        removals.delete(c.from.objectId);
        if (c.destination.kind === 'object') removals.delete(c.destination.objectId);
      }
    for (const o of objects)
      if (
        protectedIds.has(o.objectId) &&
        ownValue(workspace.objects, o.objectId) &&
        !own(ownValue(workspace.objects, o.objectId)!)
      ) {
        issue(
          'foreign-id-collision',
          'A generated identity is already owned by unrelated content.',
          [o.objectId],
        );
        return result('conflict');
      }
    const accepted = objects.filter(
      (o) =>
        !protectedIds.has(o.objectId) &&
        (!local ||
          o.objectId === terrainId ||
          (o.geometry && containsBounds(local, geometryBounds(o.geometry)))),
    );
    const acceptedIds = new Set(accepted.map((o) => o.objectId));
    // An identity that survived the removal plan must not be silently replaced.
    for (const o of accepted)
      if (ownValue(workspace.objects, o.objectId) && !removals.has(o.objectId)) {
        issue('preserved-id-collision', 'A generated identity collides with retained content.', [
          o.objectId,
        ]);
        return result('conflict');
      }
    const deltas: AtlasDelta[] = [];
    for (const [id, c] of Object.entries(workspace.connections))
      if (
        (removals.has(c.from.objectId) ||
          (c.destination.kind === 'object' && removals.has(c.destination.objectId)) ||
          removals.has(c.connectionId.replace(':passage', ''))) &&
        !protectedConnections.has(c.connectionId) &&
        c.connectionId.startsWith(`${family}:road-`)
      )
        deltas.push({ op: 'remove', collection: 'connections', id });
    for (const f of Object.values(workspace.features))
      if (f.objectId && removals.has(f.objectId) && !acceptedIds.has(f.objectId)) {
        if (ownValue(workspace.layers, f.layerId)?.locked) {
          issue('locked-layer-content', 'A generated object is displayed by a locked layer.', [
            f.objectId,
          ]);
          return result('conflict');
        }
        deltas.push({ op: 'remove', collection: 'features', id: f.featureId });
      }
    for (const id of removals)
      if (!acceptedIds.has(id)) deltas.push({ op: 'remove', collection: 'objects', id });
    for (const o of accepted) {
      deltas.push({ op: 'put', collection: 'objects', id: o.objectId, value: o });
      const feature: MapFeature = {
        featureId: `${o.objectId}:feature`,
        mapId: request.mapId,
        layerId: request.layerId,
        objectId: o.objectId,
        presentation: {},
        version: 0,
      };
      const previous = ownValue(workspace.features, feature.featureId);
      if (
        previous &&
        (previous.objectId !== o.objectId || ownValue(workspace.layers, previous.layerId)?.locked)
      ) {
        issue(
          'feature-id-collision',
          'A generated presentation identity is already owned by unrelated or locked content.',
        );
        return result('conflict');
      }
      deltas.push({
        op: 'put',
        collection: 'features',
        id: feature.featureId,
        value: previous ? { ...previous } : feature,
      });
    }
    const available = (id: string) =>
      acceptedIds.has(id) || (!!ownValue(workspace.objects, id) && !removals.has(id));
    for (const c of connections) {
      if (
        !available(c.from.objectId) ||
        c.destination.kind !== 'object' ||
        !available(c.destination.objectId)
      )
        continue;
      const old = ownValue(workspace.connections, c.connectionId);
      if (old && protectedConnections.has(old.connectionId)) continue;
      if (
        old &&
        local &&
        (protectedIds.has(old.from.objectId) ||
          (old.destination.kind === 'object' && protectedIds.has(old.destination.objectId)) ||
          protectedIds.has(c.connectionId.replace(':passage', '')))
      )
        continue;
      if (
        old &&
        (old.locks?.length ||
          !own(
            ownValue(workspace.objects, c.connectionId.replace(':passage', '')) ??
              ({ properties: {} } as SpatialObject),
          ))
      ) {
        issue(
          'connection-id-collision',
          'Generated connection would replace locked or unrelated content.',
        );
        return result('conflict');
      }
      deltas.push({ op: 'put', collection: 'connections', id: c.connectionId, value: c });
    }
    // Normalize duplicate remove/put entries to one final delta per entity for the shared command engine.
    const unique = new Map<string, AtlasDelta>();
    for (const d of deltas) unique.set(`${d.collection}/${d.id}`, d);
    const normalized = [...unique.values()];
    const preconditions = normalized.map((d) => ({
      collection: d.collection,
      id: d.id,
      version:
        ownValue(workspace[d.collection] as Record<string, { version: number }>, d.id)?.version ??
        null,
    }));
    const unknownHard = constraints.some((c) => c.kind === 'unknown' && c.strength === 'hard');
    if (constraints.some((c) => c.kind === 'unknown'))
      issue(
        'unknown-constraints',
        'Unmodelled narrative constraints are retained as diagnostics and have not been verified.',
      );
    const adoptionDeltas: AtlasDelta[] = unknownHard
      ? []
      : normalized.map((d) =>
          d.op === 'put' && d.collection === 'objects'
            ? { ...d, value: { ...d.value, adoption: 'adopted' } }
            : d.op === 'put' && d.collection === 'connections'
              ? { ...d, value: { ...d.value, adoption: 'adopted' } }
              : d,
        );
    const projected = cloneJson(workspace);
    for (const d of normalized) {
      const collection = projected[d.collection] as Record<string, unknown>;
      if (d.op === 'put') collection[d.id] = cloneJson(d.value);
      else delete collection[d.id];
    }
    const invalid = validateAtlasWorkspace(projected);
    if (invalid.length) {
      diagnostics.push(...invalid);
      issue(
        'generation-reference-conflict',
        'Regeneration would invalidate retained references; preserve the current atlas and revise the candidate scope.',
      );
      return result('conflict');
    }
    checkCancel();
    return result(unknownHard ? 'unknown' : 'ready', normalized, adoptionDeltas, preconditions);
  } catch (error) {
    if (error instanceof GenerationCancelled) {
      issue('generation-cancelled', 'Generation ended without any candidate or adoption mutation.');
      return result('cancelled');
    }
    throw error;
  }
}

/** Build a full-field derivative request from saved generator metadata and the exact authored field. */
export function terrainRebuildRequest(
  workspace: AtlasWorkspace,
  terrainObjectId: string,
): GenerationRequest {
  const object = ownValue(workspace.objects, terrainObjectId);
  const properties = object?.properties,
    parameters = properties?.parameters;
  if (
    !object ||
    object.kind !== 'terrain' ||
    object.geometry?.type !== 'terrain' ||
    !properties ||
    properties.generatorVersion !== GEOGRAPHY_GENERATOR_VERSION ||
    typeof properties.generatorFamily !== 'string' ||
    typeof properties.generatorMapId !== 'string' ||
    typeof properties.seed !== 'string' ||
    !object.frameId ||
    !parameters ||
    Array.isArray(parameters) ||
    typeof parameters !== 'object' ||
    validateGeometry(object.geometry).length
  )
    throw new RangeError(
      'Saved generated terrain and parameters are required for rebuilding geography.',
    );
  const p = parameters as Record<string, JsonValue>;
  const field = cloneJson(object.geometry);
  const request: GenerationRequest = {
    generatorVersion: GEOGRAPHY_GENERATOR_VERSION,
    seed: properties.seed,
    baseRevision: workspace.revision,
    mapId: properties.generatorMapId,
    layerId: '',
    domainId: object.domainId,
    frameId: object.frameId,
    idPrefix: properties.generatorFamily,
    width: field.width,
    height: field.height,
    cellSize: field.cellSize,
    origin: { ...field.origin },
    inputTerrain: field,
    waterLevel: field.waterLevel,
    settlementCount: typeof p.settlementCount === 'number' ? p.settlementCount : undefined,
    riverCount: typeof p.riverCount === 'number' ? p.riverCount : undefined,
    regionCount: typeof p.regionCount === 'number' ? p.regionCount : undefined,
    template:
      properties.template === 'modern' || properties.template === 'game'
        ? properties.template
        : 'fantasy',
    constraints: Array.isArray(p.constraints)
      ? (cloneJson(p.constraints) as unknown as GenerationConstraint[])
      : [],
    sourceRefs: object.sourceRefs.filter((ref) => ref.authority !== 'atlas-generator'),
    rebuild: { terrainObjectId, terrainVersion: object.version },
  };
  const feature = Object.values(workspace.features).find(
    (f) => f.objectId === terrainObjectId && f.mapId === request.mapId,
  );
  if (
    !feature ||
    !ownValue(workspace.layers, feature.layerId) ||
    ownValue(workspace.layers, feature.layerId)?.locked
  )
    throw new RangeError(
      'Generated terrain needs its unlocked saved map/layer before derivatives can be rebuilt.',
    );
  request.layerId = feature.layerId;
  return request;
}
