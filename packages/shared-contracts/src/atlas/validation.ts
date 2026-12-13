import { isFiniteAtlasImagePlane, validateGeometry as validateGeometryTopology } from './geometry';
import type {
  AtlasWorkspace,
  BaseImagePlacementV1,
  CollectionName,
  Diagnostic,
  Entity,
  Geometry2,
  JsonValue,
  MapDocument,
  Point2,
  SpatialObject,
  StoryPatch,
} from './types';
import { isPlainRecord } from '../utils/pureHelpers';

export const collectionNames = [
  'domains',
  'frames',
  'floors',
  'objects',
  'connections',
  'maps',
  'layers',
  'features',
  'bindings',
  'assets',
] as const;
export const idFields: Record<CollectionName, string> = {
  domains: 'domainId',
  frames: 'frameId',
  floors: 'floorId',
  objects: 'objectId',
  connections: 'connectionId',
  maps: 'mapId',
  layers: 'layerId',
  features: 'featureId',
  bindings: 'bindingId',
  assets: 'assetId',
};
export const isRecord = isPlainRecord;
/** Safe dictionary lookup: legal IDs may match Object.prototype method names. */
export function ownValue<T>(record: Readonly<Record<string, T>>, id: string): T | undefined {
  return Object.hasOwn(record, id) ? record[id] : undefined;
}
export const isId = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(v) &&
  !['__proto__', 'prototype', 'constructor'].includes(v);
export const isDecimal = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 512 && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v);
export function isGenerationAdoption(value: unknown): boolean {
  return (
    isRecord(value) &&
    isId(value.candidateId) &&
    typeof value.generatorVersion === 'string' &&
    value.generatorVersion.length > 0 &&
    value.generatorVersion.length <= 128 &&
    typeof value.seed === 'string' &&
    value.seed.length <= 256
  );
}
export const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
export function isBaseImagePlacement(v: unknown): v is BaseImagePlacementV1 {
  if (
    !isRecord(v) ||
    v.schemaVersion !== 1 ||
    !isId(v.frameId) ||
    (v.floorId !== undefined && !isId(v.floorId))
  )
    return false;
  const point = (p: unknown): p is Point2 => isRecord(p) && finite(p.x) && finite(p.y);
  return (
    point(v.origin) &&
    point(v.xAxis) &&
    point(v.yAxis) &&
    isFiniteAtlasImagePlane({ origin: v.origin, xAxis: v.xAxis, yAxis: v.yAxis })
  );
}
function mapImagePlacementMatches(v: Record<string, unknown>): boolean {
  const placement = v.baseImagePlacement;
  return (
    isBaseImagePlacement(placement) &&
    isId(v.baseImageRef) &&
    isId(v.domainId) &&
    v.frameId === placement.frameId &&
    v.floorId === placement.floorId
  );
}
export function jsonDiagnostics(value: unknown): Diagnostic[] {
  let nodes = 0,
    characters = 0;
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): boolean => {
    if (++nodes > 500_000 || depth > 64) return false;
    if (v === null || typeof v === 'boolean') return true;
    if (typeof v === 'number') return Number.isFinite(v);
    if (typeof v === 'string') {
      characters += v.length;
      return characters <= 16 * 1024 * 1024;
    }
    if (typeof v !== 'object' || seen.has(v)) return false;
    seen.add(v);
    if (!Array.isArray(v)) {
      for (const key of Object.keys(v)) characters += key.length;
      if (characters > 16 * 1024 * 1024) return false;
    }
    let valid = true;
    if (Array.isArray(v)) {
      if (v.length > 500_000 - nodes) valid = false;
      else
        for (let i = 0; i < v.length; i++)
          if (!Object.hasOwn(v, i) || !walk(v[i], depth + 1)) {
            valid = false;
            break;
          }
    } else valid = Object.values(v).every((x) => x === undefined || walk(x, depth + 1));
    seen.delete(v);
    return valid;
  };
  return walk(value, 0)
    ? []
    : [
        {
          code: 'invalid-json',
          message: 'JSON must be finite, acyclic and within bounded depth and size.',
        },
      ];
}
export function stableStringify(value: unknown): string {
  const issues = jsonDiagnostics(value);
  if (issues.length) throw new Error(issues[0].message);
  const render = (v: unknown): string => {
    if (Array.isArray(v)) return '[' + v.map(render).join(',') + ']';
    if (isRecord(v))
      return (
        '{' +
        Object.keys(v)
          .filter((k) => v[k] !== undefined)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + render(v[k]))
          .join(',') +
        '}'
      );
    return JSON.stringify(v) as string;
  };
  return render(value);
}
export const cloneJson = <T>(value: T): T => JSON.parse(stableStringify(value)) as T;
export function createEmptyAtlas(projectId: string): AtlasWorkspace {
  if (!isId(projectId)) throw new Error('Invalid project identity.');
  return {
    schemaVersion: 1,
    projectId,
    revision: 0,
    domains: {},
    frames: {},
    floors: {},
    objects: {},
    connections: {},
    maps: {},
    layers: {},
    features: {},
    bindings: {},
    assets: {},
    history: [],
    receipts: {},
  };
}
export function validateGeometryShape(value: unknown, path = 'geometry'): Diagnostic[] {
  const bad = (message: string): Diagnostic[] => [{ code: 'invalid-geometry', message, path }];
  if (!isRecord(value)) return bad('Geometry must be an object.');
  const point = (p: unknown) =>
    isRecord(p) && finite(p.x) && finite(p.y) && Math.abs(p.x) <= 1e9 && Math.abs(p.y) <= 1e9;
  const points = (p: unknown, min: number) =>
    Array.isArray(p) && p.length >= min && p.length <= 2_048 && p.every(point);
  const topology = () =>
    validateGeometryTopology(value as unknown as Geometry2).map((d) => ({ ...d, path }));
  switch (value.type) {
    case 'point':
      return point(value.point) ? topology() : bad('Point must have finite local coordinates.');
    case 'polyline':
      return points(value.points, 2)
        ? topology()
        : bad('Polyline requires at least two finite points.');
    case 'polygon':
      return points(value.exterior, 3) &&
        Array.isArray(value.holes) &&
        value.holes.length <= 1_000 &&
        value.holes.every((h) => points(h, 3))
        ? topology()
        : bad('Polygon requires an exterior and explicit valid hole rings.');
    case 'terrain':
      return integer(value.width) &&
        integer(value.height) &&
        value.width >= 1 &&
        value.height >= 1 &&
        value.width * value.height <= 262_144 &&
        point(value.origin) &&
        finite(value.cellSize) &&
        value.cellSize > 0 &&
        Array.isArray(value.values) &&
        value.values.length === value.width * value.height &&
        value.values.every(finite) &&
        (value.waterLevel === undefined || finite(value.waterLevel))
        ? topology()
        : bad('Terrain dimensions and finite sample count must agree.');
    default:
      return bad('Unsupported geometry discriminator.');
  }
}
/** Namespace alone is enough to deny execution, including forged data locators. */
export function isArchiveUnboundRef(v: unknown): boolean {
  return isRecord(v) && v.authority === 'closure:atlas-archive-unbound';
}
export function isArchiveAdoption(v: unknown): boolean {
  return (
    isRecord(v) &&
    Object.keys(v).every((k) =>
      [
        'schemaVersion',
        'operationId',
        'zipSha256',
        'sourceProjectId',
        'sourceRevision',
        'deltaDigest',
        'metadataDigest',
      ].includes(k),
    ) &&
    v.schemaVersion === 1 &&
    isId(v.operationId) &&
    isId(v.sourceProjectId) &&
    integer(v.sourceRevision) &&
    ['zipSha256', 'deltaDigest', 'metadataDigest'].every(
      (k) => typeof v[k] === 'string' && /^[a-f0-9]{64}$/.test(v[k] as string),
    )
  );
}
export function isWorkspaceExtensionChanges(v: unknown): boolean {
  if (!Array.isArray(v) || !v.length || v.length > 256) return false;
  const keys = new Set<string>();
  return v.every((c) => {
    if (
      !isRecord(c) ||
      Object.keys(c).some((k) => !['namespace', 'schemaVersion', 'before', 'after'].includes(k)) ||
      typeof c.namespace !== 'string' ||
      !integer(c.schemaVersion) ||
      c.schemaVersion < 1 ||
      !Object.hasOwn(c, 'before') ||
      !Object.hasOwn(c, 'after') ||
      (c.before === null && c.after === null)
    )
      return false;
    const key = stableStringify([c.namespace, c.schemaVersion]);
    if (keys.has(key)) return false;
    keys.add(key);
    return (
      [c.before, c.after].every(
        (e) =>
          e === null ||
          (extensions([e]) &&
            isRecord(e) &&
            e.namespace === c.namespace &&
            e.schemaVersion === c.schemaVersion),
      ) && stableStringify(c.before) !== stableStringify(c.after)
    );
  });
}
function isWorkspaceExtensionTouches(v: unknown): boolean {
  return (
    Array.isArray(v) &&
    v.length > 0 &&
    v.length <= 256 &&
    new Set(v.map((c) => (isRecord(c) ? stableStringify([c.namespace, c.schemaVersion]) : '')))
      .size === v.length &&
    v.every(
      (c) =>
        isRecord(c) &&
        Object.keys(c).every((k) => k === 'namespace' || k === 'schemaVersion') &&
        typeof c.namespace === 'string' &&
        /^[a-z][a-z0-9.-]*:[A-Za-z0-9_.:-]+$/.test(c.namespace) &&
        integer(c.schemaVersion) &&
        c.schemaVersion > 0,
    )
  );
}
export function isAuthorityRef(v: unknown): boolean {
  return (
    isRecord(v) &&
    typeof v.authority === 'string' &&
    v.authority.length > 0 &&
    typeof v.id === 'string' &&
    v.id.length > 0 &&
    (v.revision === undefined || typeof v.revision === 'string')
  );
}
export function isAuthorityRefs(v: unknown): boolean {
  return Array.isArray(v) && v.length <= 1_000 && Array.from(v).every(isAuthorityRef);
}
const storyFields = {
  objects: ['title', 'geometry', 'placement', 'floorId', 'parentObjectId'],
  connections: [
    'from',
    'destination',
    'direction',
    'passageKind',
    'condition',
    'distance',
    'duration',
    'cost',
  ],
} as const;
export function isStoryPatches(value: unknown): value is StoryPatch[] {
  if (!Array.isArray(value) || !value.length || value.length > 128) return false;
  const targets = new Set<string>();
  const changes = (value: unknown, fields?: readonly string[]) =>
    isRecord(value) &&
    Object.keys(value).length <= 32 &&
    Object.entries(value).every(
      ([key, change]) =>
        isId(key) &&
        (!fields || fields.includes(key)) &&
        isRecord(change) &&
        Object.keys(change).every(
          (k) => (k === 'before' || k === 'after') && change[k] !== undefined,
        ) &&
        Object.keys(change).length > 0 &&
        jsonDiagnostics(change).length === 0 &&
        stableStringify({ value: change.before }) !== stableStringify({ value: change.after }),
    );
  return value.every((patch) => {
    if (
      !isRecord(patch) ||
      !['objects', 'connections'].includes(patch.collection as string) ||
      !isId(patch.id) ||
      !integer(patch.version) ||
      Object.keys(patch).some(
        (key) => !['collection', 'id', 'version', 'fields', 'properties'].includes(key),
      )
    )
      return false;
    const collection = patch.collection as StoryPatch['collection'],
      key = collection + ':' + patch.id;
    if (
      targets.has(key) ||
      !changes(patch.fields, storyFields[collection]) ||
      (patch.properties !== undefined &&
        (collection !== 'objects' || !changes(patch.properties))) ||
      Object.keys(patch.fields as object).length + Object.keys(patch.properties ?? {}).length === 0
    )
      return false;
    targets.add(key);
    return true;
  });
}
/** Only own bounded fields/property keys participate; unrelated authored fields survive. */
export function applyStoryPatch(target: Entity, patch: StoryPatch): Entity | undefined {
  const next = cloneJson(target) as unknown as Record<string, JsonValue>;
  const update = (record: Record<string, JsonValue>, changes: StoryPatch['fields']) => {
    for (const [key, change] of Object.entries(changes)) {
      if (
        Object.hasOwn(record, key) !== Object.hasOwn(change, 'before') ||
        (Object.hasOwn(change, 'before') &&
          stableStringify(record[key]) !== stableStringify(change.before))
      )
        return false;
    }
    for (const [key, change] of Object.entries(changes)) {
      if (Object.hasOwn(change, 'after')) record[key] = cloneJson(change.after!);
      else delete record[key];
    }
    return true;
  };
  if (!update(next, patch.fields)) return undefined;
  if (patch.properties) {
    const properties = isRecord(next.properties) ? { ...next.properties } : {};
    if (!update(properties, patch.properties)) return undefined;
    next.properties = properties;
  }
  return next as unknown as Entity;
}
/** Floor-local frames remain valid instances in a multi-floor map; unrelated frames do not. */
export function isMapObjectCompatible(
  map: MapDocument,
  object: SpatialObject,
  workspace: Pick<AtlasWorkspace, 'floors'>,
): boolean {
  if (map.domainId !== object.domainId) return false;
  if (object.floorId !== undefined) {
    const floor = ownValue(workspace.floors, object.floorId);
    return (
      !!floor &&
      floor.domainId === map.domainId &&
      (object.frameId === undefined || object.frameId === floor.frameId)
    );
  }
  return object.frameId === map.frameId;
}
function validDiagnostic(v: unknown): boolean {
  return (
    isRecord(v) &&
    typeof v.code === 'string' &&
    v.code.length > 0 &&
    typeof v.message === 'string' &&
    (v.path === undefined || typeof v.path === 'string') &&
    (v.ids === undefined || (Array.isArray(v.ids) && v.ids.every(isId)))
  );
}
function validAppliedChange(v: unknown): boolean {
  const version = (n: unknown) => n === null || integer(n);
  return (
    isRecord(v) &&
    collectionNames.includes(v.collection as CollectionName) &&
    isId(v.id) &&
    version(v.beforeVersion) &&
    version(v.afterVersion) &&
    !(v.beforeVersion === null && v.afterVersion === null)
  );
}
function authorityMetadata(v: Record<string, unknown>): boolean {
  return (
    (v.sourceScope === undefined || isAuthorityRefs(v.sourceScope)) &&
    ['eventRef', 'qualificationRef', 'validityRef', 'timeRef'].every(
      (k) => v[k] === undefined || isAuthorityRef(v[k]),
    ) &&
    (v.sourceRefs === undefined || isAuthorityRefs(v.sourceRefs))
  );
}
function extensions(v: unknown): boolean {
  if (v === undefined) return true;
  return (
    Array.isArray(v) &&
    v.length <= 256 &&
    v.every((e) => {
      if (
        !isRecord(e) ||
        typeof e.namespace !== 'string' ||
        !/^[a-z][a-z0-9.-]*:[A-Za-z0-9_.:-]+$/.test(e.namespace) ||
        !integer(e.schemaVersion) ||
        e.schemaVersion < 1 ||
        !Object.hasOwn(e, 'payload')
      )
        return false;
      if (e.namespace === 'closure:terrain-derived' && e.schemaVersion === 1)
        return (
          isRecord(e.payload) &&
          isId(e.payload.terrainObjectId) &&
          typeof e.payload.terrainFingerprint === 'string' &&
          e.payload.terrainFingerprint.length > 0 &&
          e.payload.terrainFingerprint.length <= 256
        );
      if (e.namespace === 'closure:star' && e.schemaVersion === 1) {
        if (!isRecord(e.payload)) return false;
        return (
          ['trajectoryRef', 'dockingRef', 'communicationRuleRef'].every(
            (k) =>
              e.payload !== null &&
              isRecord(e.payload) &&
              (e.payload[k] === undefined || isAuthorityRef(e.payload[k])),
          ) &&
          (e.payload.localFrameId === undefined || isId(e.payload.localFrameId))
        );
      }
      if (e.namespace === 'closure:backroom' && e.schemaVersion === 1) {
        const p = e.payload;
        if (
          !isRecord(p) ||
          typeof p.reversible !== 'boolean' ||
          ['entryRuleRef', 'stateRuleRef'].some((k) => p[k] !== undefined && !isAuthorityRef(p[k]))
        )
          return false;
        if (
          p.transition !== undefined &&
          (!isRecord(p.transition) ||
            ['rotationDegrees', 'scale'].some(
              (k) =>
                isRecord(p.transition) &&
                p.transition[k] !== undefined &&
                !isDecimal(p.transition[k]),
            ) ||
            (p.transition.destinationRuleRef !== undefined &&
              !isAuthorityRef(p.transition.destinationRuleRef)))
        )
          return false;
      }
      return true;
    })
  );
}
export function validateCondition(v: unknown, depth = 0): boolean {
  if (!isRecord(v) || depth > 32) return false;
  switch (v.kind) {
    case 'constant':
      return ['true', 'false', 'unknown'].includes(v.value as string);
    case 'predicate':
      return typeof v.key === 'string' && v.key.length > 0 && Object.hasOwn(v, 'expected');
    case 'all':
    case 'any':
      return (
        Array.isArray(v.conditions) &&
        v.conditions.length > 0 &&
        v.conditions.length <= 256 &&
        v.conditions.every((x) => validateCondition(x, depth + 1))
      );
    case 'not':
      return validateCondition(v.condition, depth + 1);
    case 'authority':
      return isAuthorityRef(v.ref);
    case 'unsupported':
      return typeof v.rule === 'string' && (v.ref === undefined || isAuthorityRef(v.ref));
    default:
      return false;
  }
}
export function validateAtlasWorkspace(input: unknown): Diagnostic[] {
  const diagnostics = jsonDiagnostics(input);
  const fail = (path: string, message: string, code = 'invalid-schema') => {
    diagnostics.push({ code, path, message });
  };
  if (diagnostics.length || !isRecord(input))
    return diagnostics.length
      ? diagnostics
      : [{ code: 'invalid-schema', message: 'Atlas must be an object.' }];
  if (
    input.schemaVersion !== 1 ||
    !isId(input.projectId) ||
    !integer(input.revision) ||
    !Array.isArray(input.history) ||
    !isRecord(input.receipts)
  )
    fail('header', 'Atlas version, project, revision, history and receipts are required.');
  for (const collection of collectionNames) {
    if (!isRecord(input[collection])) {
      fail(collection, 'Collection must be an id-keyed record.');
      continue;
    }
    const entries = Object.entries(input[collection] as Record<string, unknown>);
    if (entries.length > 100_000) fail(collection, 'Collection exceeds bounded entity count.');
    for (const [id, v] of entries) {
      const p = `${collection}.${id}`;
      if (!isId(id) || !isRecord(v) || v[idFields[collection]] !== id || !integer(v.version)) {
        fail(p, 'Entity identity/key/version mismatch.');
        continue;
      }
      if (!extensions(v.extensions))
        fail(p + '.extensions', 'Invalid known extension or namespaced extension envelope.');
      for (const k of ['validityRef', 'eventRef'])
        if (v[k] !== undefined && !isAuthorityRef(v[k]))
          fail(p + '.' + k, 'Invalid host authority reference.');
      if (v.authored !== undefined && typeof v.authored !== 'boolean')
        fail(p + '.authored', 'Authored marker must be boolean.');
      if (v.properties !== undefined && !isRecord(v.properties))
        fail(p + '.properties', 'Properties must be a JSON record.');
      if (v.locationId !== undefined && !isId(v.locationId))
        fail(p + '.locationId', 'Location identity must be a safe host identity.');
      if (
        v.locks !== undefined &&
        (!Array.isArray(v.locks) ||
          !v.locks.every((l) => isRecord(l) && isId(l.ownerId) && typeof l.reason === 'string'))
      )
        fail(p + '.locks', 'Locks require owner and reason.');
      const req = (...keys: string[]) =>
        keys.forEach((k) => {
          if (typeof v[k] !== 'string' || !(v[k] as string).length)
            fail(p + '.' + k, 'Required nonempty text field.');
        });
      const foreign = (field: string, target: CollectionName, optional = false) => {
        if (v[field] === undefined && optional) return;
        if (
          !isId(v[field]) ||
          !isRecord(input[target]) ||
          !Object.hasOwn(input[target] as object, v[field] as string)
        )
          fail(p + '.' + field, 'Missing referenced entity.', 'dangling-reference');
      };
      switch (collection) {
        case 'domains': {
          req('title');
          if (
            !['plane', 'local3d', 'topology'].includes(v.geometryKind as string) ||
            ![2, 3].includes(v.dimension as number) ||
            !isAuthorityRefs(v.ruleRefs) ||
            !isRecord(v.capabilities) ||
            ['read', 'write'].some(
              (k) => typeof (v.capabilities as Record<string, unknown>)[k] !== 'boolean',
            ) ||
            ['compute', 'generate', 'render'].some(
              (k) =>
                !Array.isArray((v.capabilities as Record<string, unknown>)[k]) ||
                !((v.capabilities as Record<string, unknown>)[k] as unknown[]).every(
                  (x) => typeof x === 'string',
                ),
            )
          )
            fail(p, 'Invalid domain capabilities or dimension.');
          break;
        }
        case 'frames': {
          foreign('domainId', 'domains');
          foreign('parentFrameId', 'frames', true);
          req('precision');
          const parentFrame =
            isRecord(input.frames) && typeof v.parentFrameId === 'string'
              ? ownValue(input.frames, v.parentFrameId)
              : undefined;
          if (isRecord(parentFrame) && parentFrame.domainId !== v.domainId)
            fail(p + '.parentFrameId', 'Parent frame belongs to a different spatial domain.');
          if (
            !['schematic', 'image-pixels', 'metric'].includes(v.spaceKind as string) ||
            !(v.unit === null || typeof v.unit === 'string')
          )
            fail(p, 'Invalid frame coordinate qualification.');
          if (
            v.transform !== undefined &&
            (!isRecord(v.transform) ||
              v.transform.schemaVersion !== 1 ||
              ['translation', 'rotation', 'scale'].some(
                (k) =>
                  !Array.isArray((v.transform as Record<string, unknown>)[k]) ||
                  ((v.transform as Record<string, unknown>)[k] as unknown[]).length !== 3 ||
                  !((v.transform as Record<string, unknown>)[k] as unknown[]).every(isDecimal),
              ))
          )
            fail(p + '.transform', 'Static transforms require decimal triples.');
          for (const k of ['trajectoryRef', 'timeRef'])
            if (v[k] !== undefined && !isAuthorityRef(v[k]))
              fail(p + '.' + k, 'Invalid opaque authority reference.');
          break;
        }
        case 'floors':
          req('title');
          foreign('domainId', 'domains');
          foreign('frameId', 'frames');
          foreign('buildingObjectId', 'objects', true);
          if (!finite(v.order)) fail(p, 'Invalid floor order.');
          break;
        case 'objects': {
          req('title');
          foreign('domainId', 'domains');
          foreign('frameId', 'frames', true);
          foreign('floorId', 'floors', true);
          foreign('parentObjectId', 'objects', true);
          if (
            ![
              'region',
              'terrain',
              'water',
              'river',
              'road',
              'settlement',
              'building',
              'room',
              'door',
              'stairs',
              'landmark',
              'annotation',
            ].includes(v.kind as string) ||
            !['adopted', 'candidate', 'plan', 'story_change'].includes(v.adoption as string) ||
            !isAuthorityRefs(v.sourceRefs)
          )
            fail(p, 'Invalid object kind, adoption or source references.');
          if (v.geometry !== undefined)
            diagnostics.push(...validateGeometryShape(v.geometry, p + '.geometry'));
          if (
            v.placement !== undefined &&
            (!isRecord(v.placement) ||
              !Array.isArray(v.placement.components) ||
              v.placement.components.length !== 3 ||
              !v.placement.components.every(isDecimal) ||
              !isId(v.placement.frameId) ||
              !isId(v.placement.domainId) ||
              typeof v.placement.unit !== 'string' ||
              typeof v.placement.precision !== 'string')
          )
            fail(
              p + '.placement',
              'Placement must preserve three decimal strings and qualification.',
            );
          if (isRecord(v.placement)) {
            const placementFrame =
              isRecord(input.frames) && typeof v.placement.frameId === 'string'
                ? ownValue(input.frames, v.placement.frameId)
                : undefined;
            if (
              v.placement.domainId !== v.domainId ||
              !isRecord(placementFrame) ||
              placementFrame.domainId !== v.domainId ||
              (v.frameId !== undefined && v.frameId !== v.placement.frameId)
            )
              fail(p + '.placement', 'Placement frame/domain mismatch.');
            if (v.placement.timeRef !== undefined && !isAuthorityRef(v.placement.timeRef))
              fail(p + '.placement.timeRef', 'Invalid placement time authority reference.');
          }
          break;
        }
        case 'connections': {
          if (
            !isRecord(v.from) ||
            !isId(v.from.objectId) ||
            !isRecord(input.objects) ||
            !Object.hasOwn(input.objects, v.from.objectId as string)
          )
            fail(p + '.from', 'Missing connection origin.');
          if (
            !isRecord(v.destination) ||
            !['object', 'unknown', 'rule'].includes(v.destination.kind as string) ||
            (v.destination.kind === 'object' &&
              (!isId(v.destination.objectId) ||
                !isRecord(input.objects) ||
                !Object.hasOwn(input.objects, v.destination.objectId as string))) ||
            (v.destination.kind === 'rule' && !isAuthorityRef(v.destination.ref))
          )
            fail(p + '.destination', 'Invalid connection destination.');
          if (
            !['forward', 'bidirectional'].includes(v.direction as string) ||
            !['door', 'stairs', 'road', 'path', 'teleport', 'portal'].includes(
              v.passageKind as string,
            ) ||
            !['adopted', 'candidate', 'plan', 'story_change'].includes(v.adoption as string) ||
            !isAuthorityRefs(v.sourceRefs)
          )
            fail(p, 'Invalid passage qualification.');
          if (v.condition !== undefined && !validateCondition(v.condition))
            fail(p + '.condition', 'Invalid or empty condition.');
          for (const k of ['distance', 'duration', 'cost'])
            if (
              v[k] !== undefined &&
              (!isRecord(v[k]) ||
                !finite(v[k].value) ||
                v[k].value < 0 ||
                typeof v[k].unit !== 'string' ||
                !v[k].unit)
            )
              fail(p + '.' + k, 'Quantity must be nonnegative with an explicit unit.');
          break;
        }
        case 'maps': {
          req('title');
          foreign('domainId', 'domains');
          foreign('frameId', 'frames', true);
          foreign('floorId', 'floors', true);
          foreign('baseImageRef', 'assets', true);
          if (
            !['region', 'floor', 'topology'].includes(v.viewKind as string) ||
            !Array.isArray(v.submapLinks) ||
            !v.submapLinks.every(
              (l) =>
                isRecord(l) &&
                isId(l.mapId) &&
                isId(l.objectId) &&
                isRecord(input.maps) &&
                Object.hasOwn(input.maps, l.mapId as string) &&
                isRecord(input.objects) &&
                Object.hasOwn(input.objects, l.objectId as string),
            )
          )
            fail(p, 'Invalid map view or submap reference.');
          if (v.baseImagePlacement !== undefined && !mapImagePlacementMatches(v))
            fail(
              p + '.baseImagePlacement',
              'Image placement must have finite nondegenerate axes and match the map base asset, frame and floor.',
            );
          break;
        }
        case 'layers':
          req('title');
          foreign('mapId', 'maps');
          if (!finite(v.order) || typeof v.visible !== 'boolean' || typeof v.locked !== 'boolean')
            fail(p, 'Invalid layer state.');
          break;
        case 'features': {
          foreign('mapId', 'maps');
          foreign('layerId', 'layers');
          foreign('objectId', 'objects', true);
          foreign('floorId', 'floors', true);
          if (v.annotation !== undefined && typeof v.annotation !== 'string')
            fail(p + '.annotation', 'Annotation must be text.');
          const presentation = v.presentation;
          if (!isRecord(presentation)) fail(p, 'Feature presentation is required.');
          else {
            if (presentation.geometry !== undefined)
              diagnostics.push(
                ...validateGeometryShape(presentation.geometry, p + '.presentation.geometry'),
              );
            const position = presentation.position;
            if (
              position !== undefined &&
              (!isRecord(position) || !finite(position.x) || !finite(position.y))
            )
              fail(p + '.presentation.position', 'Feature position must be a finite point.');
            for (const k of ['color', 'label'])
              if (presentation[k] !== undefined && typeof presentation[k] !== 'string')
                fail(p + '.presentation.' + k, 'Presentation text must be string.');
            if (presentation.hidden !== undefined && typeof presentation.hidden !== 'boolean')
              fail(p, 'Hidden state must be boolean.');
          }
          const layer =
            isRecord(input.layers) && typeof v.layerId === 'string'
              ? ownValue(input.layers, v.layerId)
              : undefined;
          if (isRecord(layer) && layer.mapId !== v.mapId)
            fail(p, 'Feature layer belongs to a different map.');
          const map =
            isRecord(input.maps) && typeof v.mapId === 'string'
              ? ownValue(input.maps, v.mapId)
              : undefined;
          const object =
            isRecord(input.objects) && typeof v.objectId === 'string'
              ? ownValue(input.objects, v.objectId)
              : undefined;
          if (
            isRecord(map) &&
            isRecord(object) &&
            isRecord(input.floors) &&
            !isMapObjectCompatible(
              map as unknown as MapDocument,
              object as unknown as SpatialObject,
              { floors: input.floors as AtlasWorkspace['floors'] },
            )
          )
            fail(p, 'Feature object has an incompatible domain or coordinate frame.');
          const featureFloorId =
            v.floorId ??
            (isRecord(object) ? object.floorId : isRecord(map) ? map.floorId : undefined);
          const featureFloor =
            isRecord(input.floors) && typeof featureFloorId === 'string'
              ? ownValue(input.floors, featureFloorId)
              : undefined;
          if (isRecord(map) && isRecord(featureFloor) && featureFloor.domainId !== map.domainId)
            fail(p + '.floorId', 'Annotation floor belongs to another domain.');
          if (isRecord(object) && v.floorId !== undefined && v.floorId !== object.floorId)
            fail(p + '.floorId', 'Object-backed presentation must retain its object floor.');
          break;
        }
        case 'bindings':
          foreign('objectId', 'objects');
          req('relationKind');
          if (
            !['location', 'scene', 'source', 'setting', 'event', 'relation'].includes(
              v.targetKind as string,
            ) ||
            !isAuthorityRef(v.target)
          )
            fail(p, 'Binding requires a host authority reference.');
          break;
        case 'assets':
          req('relativePath', 'contentDigest', 'origin');
          if (
            !['image/png', 'image/jpeg'].includes(v.mediaType as string) ||
            !integer(v.byteSize) ||
            !isSafeArchivePath(v.relativePath as string)
          )
            fail(p, 'Asset path, media type or size is unsafe.');
          break;
      }
      const frame =
        isRecord(input.frames) && typeof v.frameId === 'string'
          ? ownValue(input.frames, v.frameId)
          : undefined;
      if (typeof v.domainId === 'string' && isRecord(frame) && frame.domainId !== v.domainId)
        fail(p, 'Frame and entity domain differ.');
      const floor =
        isRecord(input.floors) && typeof v.floorId === 'string'
          ? ownValue(input.floors, v.floorId)
          : undefined;
      if (
        isRecord(floor) &&
        typeof v.domainId === 'string' &&
        (floor.domainId !== v.domainId || (v.frameId !== undefined && floor.frameId !== v.frameId))
      )
        fail(p, 'Floor and entity coordinate frame differ.');
    }
  }
  for (const [collection, field] of [
    ['frames', 'parentFrameId'],
    ['objects', 'parentObjectId'],
  ] as const) {
    const records = input[collection];
    if (!isRecord(records)) continue;
    const completed = new Set<string>();
    for (const start of Object.keys(records)) {
      if (completed.has(start)) continue;
      const chain = new Set<string>();
      let id: string | undefined = start;
      while (id && !completed.has(id)) {
        const candidate: unknown = ownValue(records, id);
        if (!isRecord(candidate)) break;
        const current: Record<string, unknown> = candidate;
        if (chain.has(id)) {
          fail(`${collection}.${start}`, 'Parent chain contains a cycle.', 'parent-cycle');
          break;
        }
        chain.add(id);
        const parent: string | undefined =
          typeof current[field] === 'string' ? (current[field] as string) : undefined;
        id = parent;
      }
      for (const id of chain) completed.add(id);
    }
  }
  if (Array.isArray(input.history)) {
    if (input.history.length > 100_000) fail('history', 'History exceeds bounded entry count.');
    let lastRevision = 0;
    const operations = new Set<string>();
    for (const h of input.history) {
      if (
        !isRecord(h) ||
        !isId(h.operationId) ||
        h.historyId !== h.operationId ||
        !integer(h.revision) ||
        h.revision <= lastRevision ||
        h.revision > (input.revision as number) ||
        operations.has(h.operationId) ||
        !isRecord(h.actor) ||
        !isId(h.actor.id) ||
        !['author', 'ai', 'generator', 'import'].includes(h.actor.kind as string) ||
        !['design_revision', 'story_change', 'plan', 'candidate'].includes(h.intent as string) ||
        !Array.isArray(h.deltas) ||
        (!h.deltas.length && !h.storyPatches && !h.extensionChanges) ||
        h.deltas.length > 16_384
      ) {
        fail('history', 'Invalid history envelope, sequence or identity.');
        continue;
      }
      if (
        h.storyPatches !== undefined &&
        (h.intent !== 'story_change' ||
          !isStoryPatches(h.storyPatches) ||
          !h.eventRef ||
          !h.qualificationRef)
      )
        fail(
          'history.storyPatches',
          'Story patches require explicit original targets and event/time authority.',
        );
      if (
        ['undoOf', 'redoOf'].some((k) => h[k] !== undefined && !isId(h[k])) ||
        (h.undoOf !== undefined && h.redoOf !== undefined)
      )
        fail('history.operation', 'Invalid historical undo/redo identity.');
      if (!authorityMetadata(h))
        fail('history.authority', 'Invalid historical source/event/qualification references.');
      if (h.archiveAdoption !== undefined && !isArchiveAdoption(h.archiveAdoption))
        fail('history.archiveAdoption', 'Invalid archive adoption annotation.');
      if (
        h.extensionChanges !== undefined &&
        (!h.archiveAdoption || !isWorkspaceExtensionChanges(h.extensionChanges))
      )
        fail(
          'history.extensionChanges',
          'Archive namespace history requires valid closed changes and its annotation.',
        );
      if (h.generationAdoption !== undefined && !isGenerationAdoption(h.generationAdoption))
        fail('history.generationAdoption', 'Invalid bounded generation adoption metadata.');
      operations.add(h.operationId);
      lastRevision = h.revision;
      for (const d of h.deltas) {
        if (
          !isRecord(d) ||
          !collectionNames.includes(d.collection as CollectionName) ||
          !isId(d.id) ||
          !Object.hasOwn(d, 'before') ||
          !Object.hasOwn(d, 'after')
        ) {
          fail('history.deltas', 'Invalid historical delta.');
          continue;
        }
        for (const k of ['before', 'after']) {
          const entity = d[k];
          if (entity === null) continue;
          if (
            !isRecord(entity) ||
            !integer(entity.version) ||
            entity[idFields[d.collection as CollectionName]] !== d.id
          ) {
            fail('history.deltas.' + k, 'Invalid historical entity identity/version.');
            continue;
          }
          if (!extensions(entity.extensions))
            fail('history.deltas.' + k, 'Invalid historical extension envelope.');
          if (!authorityMetadata(entity))
            fail('history.deltas.' + k, 'Invalid historical authority reference metadata.');
          if (
            d.collection === 'maps' &&
            entity.baseImagePlacement !== undefined &&
            !mapImagePlacementMatches(entity)
          )
            fail(
              'history.deltas.' + k + '.baseImagePlacement',
              'Invalid historical image placement or map association.',
            );
          if (entity.annotation !== undefined && typeof entity.annotation !== 'string')
            fail('history.deltas.' + k, 'Historical annotation must be text.');
          if (
            d.collection === 'connections' &&
            (!isRecord(entity.from) ||
              !isId(entity.from.objectId) ||
              !isRecord(entity.destination) ||
              !['object', 'unknown', 'rule'].includes(entity.destination.kind as string) ||
              (entity.destination.kind === 'object' && !isId(entity.destination.objectId)) ||
              (entity.destination.kind === 'rule' && !isAuthorityRef(entity.destination.ref)))
          )
            fail('history.deltas.' + k, 'Invalid historical passage endpoint identity.');
        }
      }
    }
  }
  if (isRecord(input.receipts) && Object.keys(input.receipts).length > 100_000)
    fail('receipts', 'Receipt count exceeds bounded storage.');
  if (isRecord(input.receipts))
    for (const [key, stored] of Object.entries(input.receipts)) {
      if (
        !isId(key) ||
        !isRecord(stored) ||
        typeof stored.fingerprint !== 'string' ||
        !isRecord(stored.receipt)
      ) {
        fail('receipts', 'Invalid durable receipt.');
        continue;
      }
      const r = stored.receipt;
      if (
        r.operationId !== key ||
        r.projectId !== input.projectId ||
        ![
          'applied',
          'no-op',
          'conflict',
          'rejected',
          'cancelled',
          'failed',
          'pending_external',
        ].includes(r.status as string) ||
        !integer(r.baseRevision) ||
        !integer(r.revision) ||
        r.revision > (input.revision as number) ||
        !Array.isArray(r.changes) ||
        !r.changes.every(validAppliedChange) ||
        (r.status === 'applied' &&
          r.changes.length === 0 &&
          !isWorkspaceExtensionTouches(r.extensionChanges)) ||
        !Array.isArray(r.diagnostics) ||
        !r.diagnostics.every(validDiagnostic) ||
        (r.historyId !== undefined && !isId(r.historyId)) ||
        (r.status === 'applied' && r.historyId !== r.operationId) ||
        (r.extensionChanges !== undefined &&
          (r.status !== 'applied' || !isWorkspaceExtensionTouches(r.extensionChanges))) ||
        (r.status !== 'applied' &&
          (r.historyId !== undefined || (Array.isArray(r.changes) && r.changes.length > 0)))
      )
        fail('receipts.' + key, 'Invalid receipt identity, state, changes or diagnostics.');
    }
  if (!extensions(input.extensions)) fail('extensions', 'Invalid workspace extension envelope.');
  return diagnostics;
}
/** Portable entries only; host ZIP decoding must enforce compressed/uncompressed limits too. */
export function isSafeArchivePath(path: string): boolean {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= 240 &&
    !path.includes('\\') &&
    !/[:<>"|?*%]/.test(path) &&
    !Array.from(path).some((character) => character.charCodeAt(0) < 32) &&
    !path.startsWith('/') &&
    path
      .split('/')
      .every(
        (p) =>
          p !== '' &&
          p !== '.' &&
          p !== '..' &&
          !/[. ]$/.test(p) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  );
}
export type { Geometry2, JsonValue, MapDocument, SpatialObject };
