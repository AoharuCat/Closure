import type {
  AtlasCommand,
  AtlasWorkspace,
  AuthorityRef,
  CollectionName,
  CommandReceipt,
  Connection,
  Diagnostic,
  Entity,
  HistoryEntry,
  JsonValue,
  ReadPage,
  ReadScope,
  SpatialObject,
  TruthValue,
} from './types';
import { reservedRoutingRule, terrainDerivationDiagnostics } from './route';
import { applyAtlasCommand, redoAtlasCommand, undoAtlasCommand } from './commands';
import type { CommandIdentity, CommandPolicy, CommandResult } from './commands';
import {
  cloneJson,
  collectionNames,
  createEmptyAtlas,
  isId,
  isRecord,
  jsonDiagnostics,
  ownValue,
  idFields,
  isAuthorityRef,
  isAuthorityRefs,
  stableStringify,
} from './validation';

export interface RepositoryDelivery {
  receipt: CommandReceipt;
  warnings: Diagnostic[];
}
export interface AtlasRepositoryPort {
  read(projectId: string): Promise<AtlasWorkspace>;
  transact(
    projectId: string,
    project: (workspace: AtlasWorkspace) => CommandResult,
    signal?: AbortSignal,
  ): Promise<RepositoryDelivery>;
}
/** conditionValues are explicit host truth, separate from permission to see a record. */
export interface AuthorityConditionValue {
  ref: AuthorityRef;
  value: TruthValue;
}
export interface Qualification {
  status: 'allowed' | 'denied' | 'unknown' | 'stale';
  sourceVersions: AuthorityRef[];
  diagnostics: Diagnostic[];
  conditionValues?: AuthorityConditionValue[];
}
/** Adapt the actual source/H/T/POV authority. This interface does not create another authority. */
export interface QualificationPort {
  qualify(entity: Entity, scope: ReadScope, mapRevision: number): Promise<Qualification>;
  locationTitle?(locationId: string, scope: ReadScope): Promise<string | undefined>;
  projectStory?(
    workspace: AtlasWorkspace,
    scope: ReadScope,
    execution?: AtlasQueryExecutionControl,
  ): Promise<AtlasStoryProjection>;
  assertCurrent?(): Promise<void>;
}
/** Main-only read capture with its actual native/source final bookend. */
export interface AtlasStoryProjection {
  workspace: AtlasWorkspace;
  sourceVersions: AuthorityRef[];
  diagnostics: Diagnostic[];
  completeness: 'complete' | 'incomplete';
  assertCurrent(): Promise<void>;
}
/** Internal, same-capture evidence. Never accepted from the machine request JSON. */
export interface AtlasQueryContext {
  projectId: string;
  revision: number;
  evaluatedScope: ReadScope;
  graphComplete: boolean;
  structuralComplete: boolean;
  sourceVersions: AuthorityRef[];
  conditionValues: AuthorityConditionValue[];
  unprovenRecords: { collection: CollectionName; id: string }[];
  unsupportedRecords: { collection: CollectionName; id: string }[];
  diagnostics: Diagnostic[];
  storyProjected?: boolean;
}
/** Service-owned cooperative control, separate from JSON request/context data. */
export interface AtlasQueryExecutionControl {
  readonly signal: AbortSignal;
  readonly deadline: number;
  cancelled(): boolean;
}
export interface QueryRequestRejection {
  status: 'conflict' | 'unsupported';
  diagnostics: Diagnostic[];
}
export interface AtlasQueryPort {
  validateRequest?(
    kind: 'route' | 'check',
    scope: ReadScope,
    input: JsonValue,
    context?: AtlasQueryContext,
  ): QueryRequestRejection | undefined;
  query(
    kind: 'route' | 'check',
    workspace: AtlasWorkspace,
    scope: ReadScope,
    input: JsonValue,
    context?: AtlasQueryContext,
    execution?: AtlasQueryExecutionControl,
  ): Promise<JsonValue>;
}
type RelatedQualification = Qualification & { unproven?: boolean; unsupported?: boolean };
class QueryCaptureLimit extends Error {}
interface QueryCaptureBudget {
  assertCurrent(): void;
  visits: number;
  qualifications: Map<string, { entity: Entity; qualification: Qualification }>;
  execution: AtlasQueryExecutionControl;
  fingerprints: Map<string, string>;
}
const QUERY_OUTPUT_LIMIT = 262_144;
function boundedQueryDelivery(value: unknown): JsonValue {
  if (jsonDiagnostics(value).length || stableStringify(value).length > QUERY_OUTPUT_LIMIT)
    throw new QueryCaptureLimit();
  return cloneJson(value) as JsonValue;
}
function queryFailure(
  status: 'stale' | 'incomplete' | 'conflict' | 'unsupported',
  scope: ReadScope,
  code: string,
  message: string,
  revision?: number,
): JsonValue {
  return boundedQueryDelivery({
    status,
    ...(revision === undefined ? {} : { revision }),
    evaluatedScope: scope,
    sourceVersions: [],
    completeness: 'incomplete',
    diagnostics: [{ code, message }],
  });
}
function checkedQualification(value: unknown): Qualification {
  if (
    jsonDiagnostics(value).length ||
    !isRecord(value) ||
    !['allowed', 'denied', 'unknown', 'stale'].includes(value.status as string) ||
    !isAuthorityRefs(value.sourceVersions) ||
    (value.conditionValues !== undefined &&
      (!Array.isArray(value.conditionValues) ||
        value.conditionValues.length > 1_000 ||
        !value.conditionValues.every(
          (v) =>
            isRecord(v) &&
            isAuthorityRef(v.ref) &&
            ['true', 'false', 'unknown'].includes(v.value as string),
        )))
  )
    throw new QueryCaptureLimit();
  // Host diagnostics are not evidence and cannot enter a query publication.
  return cloneJson({
    status: value.status,
    sourceVersions: value.status === 'allowed' ? value.sourceVersions : [],
    ...(value.status !== 'allowed' || value.conditionValues === undefined
      ? {}
      : { conditionValues: value.conditionValues }),
    diagnostics: [],
  }) as unknown as Qualification;
}
function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, i) => value === right[i]);
}
function sameQualification(left: Qualification, right: Qualification): boolean {
  const proofs = (value: Qualification) =>
    [...new Set(value.sourceVersions.map((ref) => stableStringify(ref)))].sort();
  const conditions = (value: Qualification) =>
    [...new Set((value.conditionValues ?? []).map((v) => stableStringify(v)))].sort();
  return (
    left.status === right.status &&
    sameStrings(proofs(left), proofs(right)) &&
    sameStrings(conditions(left), conditions(right))
  );
}
const safeQueryMessages: Readonly<Record<string, string>> = {
  'invalid-query': 'Query input must be a bounded JSON object.',
  'invalid-route-query': 'Route endpoint, metric, unit or work options are invalid.',
  'invalid-check-query': 'The structural proposal schema or versions are invalid.',
  'historical-projection-unsupported': 'Historical chapter/story projection is not implemented.',
  'planned-route-unsupported': 'Planned routes are not a projected static graph.',
  'unsupported-search': 'Only bounded static route search is supported.',
  'unsupported-query': 'The requested query family is unsupported.',
  'unsupported-check-family': 'Only existing-object geometry proposals are supported.',
  'query-context-unavailable': 'A matching service-owned qualification capture is required.',
  'check-revision': 'The proposal base revision is stale.',
  'check-entity-version': 'A proposal target version is stale.',
  'check-target-unavailable': 'A proposal target is unavailable in the qualified scope.',
  'check-geometry-budget': 'Structural geometry work exceeds the finite query budget.',
  'structural-scope-incomplete':
    'Omitted structural dependencies prevent full consistency validation.',
  'query-withheld': 'Some requested context could not be qualified; coverage is incomplete.',
  'query-pagination': 'Object scope requires additional pages; coverage is incomplete.',
  'query-context': 'Coordinate dependencies are unavailable in this capture.',
  'query-boundary': 'Applicable passages leave the evaluated scope.',
  'query-claims-unproven':
    'Unproved source/time dependencies prevent complete traversal and optimality conclusions.',
  'query-dependencies-unsupported': 'Some dependencies require an unsupported route evaluator.',
  'query-coverage': 'Coverage outside the evaluated known graph is unresolved.',
  'invalid-budget': 'Route work limits are invalid.',
  'node-budget': 'Node scope exceeds the admitted work budget.',
  'edge-budget': 'Connection scope exceeds the admitted work budget.',
  'search-budget': 'Route search stopped before its bounded result was proven.',
  cancelled: 'Route computation stopped after cancellation or its deadline.',
  'missing-endpoint': 'An endpoint is unavailable in the evaluated scope.',
  'endpoint-qualification': 'Endpoint source/time qualification is unresolved.',
  'unsupported-domain-rule': 'The endpoint requires an unsupported route evaluator.',
  'unsupported-rule': 'A reachable rule has no supported finite evaluator.',
  'unknown-edge': 'Unknown conditions, endpoints or weights prevent an unreachable proof.',
  'incomplete-graph': 'The evaluated graph cannot prove unreachable.',
  'partial-optimality': 'Unknown or omitted alternatives prevent global optimality.',
  'invalid-weight-sum': 'Route weights exceed the supported finite range.',
};
function safeQueryDiagnostics(value: unknown): Diagnostic[] {
  if (!Array.isArray(value)) return [];
  const result: Diagnostic[] = [];
  for (const diagnostic of value.slice(0, 64)) {
    const message =
      isRecord(diagnostic) && typeof diagnostic.code === 'string'
        ? ownValue(safeQueryMessages, diagnostic.code)
        : undefined;
    if (
      message &&
      isRecord(diagnostic) &&
      typeof diagnostic.code === 'string' &&
      !result.some((d) => d.code === diagnostic.code)
    )
      result.push({ code: diagnostic.code, message });
  }
  return result;
}
const queryScopeKeys = new Set([
  'projectId',
  'mapId',
  'domainId',
  'floorId',
  'objectIds',
  'includeCandidates',
  'includePlans',
  'sourceScope',
  'storyCut',
  'chapterCut',
  'viewpoint',
]);
export interface SceneReadback extends ReadPage<SpatialObject> {
  mapRevision: number;
  passages: AtlasWorkspace['connections'][string][];
  unknowns: Diagnostic[];
  usedRefs: AuthorityRef[];
  characterKnowledge: 'qualified' | 'unknown' | 'author-view';
}
export interface ReadOptions {
  limit?: number;
  cursor?: string;
  raw?: boolean;
}
const issue = (code: string, message: string) => ({ code, message });
function claimRefs(entity: Entity): AuthorityRef[] {
  return [
    ...('sourceRefs' in entity ? entity.sourceRefs : []),
    ...('validityRef' in entity && entity.validityRef ? [entity.validityRef] : []),
    ...('timeRef' in entity && entity.timeRef ? [entity.timeRef] : []),
    ...('placement' in entity && entity.placement?.timeRef ? [entity.placement.timeRef] : []),
  ];
}
function queryTransport(value: unknown): boolean {
  return (
    !value ||
    typeof value !== 'object' ||
    Object.values(value).every((child) => child !== undefined && queryTransport(child))
  );
}
export function validateReadScope(scope: unknown): Diagnostic[] {
  if (jsonDiagnostics(scope).length || !isRecord(scope) || !isId(scope.projectId))
    return [
      issue('invalid-scope', 'Read scope must be bounded JSON with a valid project identity.'),
    ];
  for (const key of ['mapId', 'domainId', 'floorId'])
    if (scope[key] !== undefined && !isId(scope[key]))
      return [issue('invalid-scope', 'Scope entity identities must be explicit valid ids.')];
  for (const key of ['includeCandidates', 'includePlans'])
    if (scope[key] !== undefined && typeof scope[key] !== 'boolean')
      return [issue('invalid-scope', 'Scope inclusion flags must be boolean.')];
  if (
    scope.objectIds !== undefined &&
    (!Array.isArray(scope.objectIds) ||
      scope.objectIds.length > 5_000 ||
      !scope.objectIds.every(isId))
  )
    return [issue('invalid-scope', 'Object scope must be a bounded list of valid identities.')];
  for (const key of ['storyCut', 'chapterCut', 'viewpoint'])
    if (scope[key] !== undefined && !isAuthorityRef(scope[key]))
      return [
        issue(
          'invalid-scope',
          'Cut and viewpoint references must come from explicit host authorities.',
        ),
      ];
  if (scope.sourceScope !== undefined && !isAuthorityRefs(scope.sourceScope))
    return [issue('invalid-scope', 'Source scope must contain bounded host references.')];
  return stableStringify(scope).length > 65_536
    ? [issue('scope-budget', 'Read scope exceeds its transport budget.')]
    : [];
}
function failedRead<T>(scope: unknown, diagnostics: Diagnostic[]): ReadPage<T> {
  return {
    revision: 0,
    evaluatedScope: {
      projectId:
        isRecord(scope) && typeof scope.projectId === 'string' ? scope.projectId.slice(0, 200) : '',
    },
    items: [],
    completeness: 'incomplete',
    diagnostics,
    sourceVersions: [],
  };
}
function scopeMatch(
  entity: Entity,
  collection: CollectionName,
  scope: ReadScope,
  w: AtlasWorkspace,
): boolean {
  const eligible = (value: Entity) =>
    !('adoption' in value) ||
    !(
      (value.adoption === 'candidate' && !scope.includeCandidates) ||
      (value.adoption === 'plan' && !scope.includePlans)
    );
  if (!eligible(entity)) return false;
  const objectIds =
    'from' in entity
      ? [
          entity.from.objectId,
          ...(entity.destination.kind === 'object' ? [entity.destination.objectId] : []),
        ]
      : 'objectId' in entity && typeof entity.objectId === 'string'
        ? [entity.objectId]
        : [];
  const objects = objectIds.flatMap((id) => {
    const object = ownValue(w.objects, id);
    return object ? [object] : [];
  });
  if (objects.some((object) => !eligible(object))) return false;
  const mapIds = new Set<string>('mapId' in entity ? [entity.mapId] : []);
  if (scope.mapId && !('mapId' in entity))
    for (const feature of Object.values(w.features))
      if (feature.objectId && objectIds.includes(feature.objectId)) mapIds.add(feature.mapId);
  if (collection === 'assets' && 'assetId' in entity)
    for (const map of Object.values(w.maps))
      if (map.baseImageRef === entity.assetId) mapIds.add(map.mapId);
  if (scope.domainId) {
    const matches =
      'domainId' in entity
        ? entity.domainId === scope.domainId
        : objects.length
          ? objects.some((object) => object.domainId === scope.domainId)
          : [...mapIds].some((id) => ownValue(w.maps, id)?.domainId === scope.domainId);
    if (!matches) return false;
  }
  const floorId =
    scope.floorId ?? (scope.mapId ? ownValue(w.maps, scope.mapId)?.floorId : undefined);
  if (floorId) {
    const floor = ownValue(w.floors, floorId);
    const matches =
      collection === 'features' && 'featureId' in entity && !entity.objectId
        ? (entity.floorId ?? ownValue(w.maps, entity.mapId)?.floorId) === floorId
        : collection === 'objects'
          ? objects.some((object) => object.floorId === floorId)
          : objects.length
            ? objects.some((object) => object.floorId === floorId)
            : 'floorId' in entity
              ? entity.floorId === floorId
              : collection === 'frames' && 'frameId' in entity
                ? entity.frameId === floor?.frameId
                : collection === 'domains' && 'domainId' in entity
                  ? entity.domainId === floor?.domainId
                  : [...mapIds].some((id) => ownValue(w.maps, id)?.floorId === floorId);
    if (!matches) return false;
  }
  if (scope.objectIds && !objectIds.some((id) => scope.objectIds!.includes(id))) return false;
  if (scope.mapId) {
    const map = ownValue(w.maps, scope.mapId);
    const matches =
      mapIds.has(scope.mapId) ||
      (collection === 'domains' && 'domainId' in entity && entity.domainId === map?.domainId) ||
      (collection === 'frames' && 'frameId' in entity && entity.frameId === map?.frameId) ||
      (collection === 'floors' && 'floorId' in entity && entity.floorId === map?.floorId);
    if (!matches) return false;
  }
  return true;
}
function relatedEntities(entity: Entity, collection: CollectionName): [CollectionName, string][] {
  const related: [CollectionName, string][] = [];
  const add = (target: CollectionName, id: string | undefined) => {
    if (id !== undefined) related.push([target, id]);
  };
  if ('domainId' in entity && collection !== 'domains') add('domains', entity.domainId);
  if ('frameId' in entity && collection !== 'frames') add('frames', entity.frameId);
  if ('floorId' in entity && collection !== 'floors') add('floors', entity.floorId);
  if ('parentFrameId' in entity) add('frames', entity.parentFrameId);
  if ('parentObjectId' in entity) add('objects', entity.parentObjectId);
  if ('placement' in entity && entity.placement) add('frames', entity.placement.frameId);
  if ('buildingObjectId' in entity) add('objects', entity.buildingObjectId);
  if ('properties' in entity && typeof entity.properties?.terrainObjectId === 'string')
    add('objects', entity.properties.terrainObjectId);
  if ('objectId' in entity && collection !== 'objects') add('objects', entity.objectId);
  if ('mapId' in entity && collection !== 'maps') add('maps', entity.mapId);
  if ('layerId' in entity && collection !== 'layers') add('layers', entity.layerId);
  if ('from' in entity) {
    add('objects', entity.from.objectId);
    if (entity.destination.kind === 'object') add('objects', entity.destination.objectId);
  }
  if ('submapLinks' in entity)
    for (const link of entity.submapLinks) {
      add('objects', link.objectId);
      add('maps', link.mapId);
    }
  for (const extension of entity.extensions ?? []) {
    if (!isRecord(extension.payload) || extension.schemaVersion !== 1) continue;
    if (
      extension.namespace === 'closure:star' &&
      typeof extension.payload.localFrameId === 'string'
    )
      add('frames', extension.payload.localFrameId);
    if (
      extension.namespace === 'closure:terrain-derived' &&
      typeof extension.payload.terrainObjectId === 'string'
    )
      add('objects', extension.payload.terrainObjectId);
  }
  return related;
}
function beforeHistory(workspace: AtlasWorkspace, history: HistoryEntry): AtlasWorkspace {
  const before = { ...workspace };
  const copied = new Set<CollectionName>();
  for (const delta of history.deltas) {
    if (!copied.has(delta.collection)) {
      Object.assign(before, { [delta.collection]: { ...before[delta.collection] } });
      copied.add(delta.collection);
    }
    const record = before[delta.collection] as Record<string, Entity>;
    if (delta.before) record[delta.id] = delta.before;
    else delete record[delta.id];
  }
  return before;
}
export class AtlasService {
  constructor(
    private readonly repository: AtlasRepositoryPort,
    private readonly qualification?: QualificationPort,
    private readonly policy?: CommandPolicy,
    private readonly queries?: AtlasQueryPort,
  ) {}
  private async storyRead(
    workspace: AtlasWorkspace,
    scope: ReadScope,
    execution?: AtlasQueryExecutionControl,
  ): Promise<AtlasStoryProjection | undefined> {
    if (!scope.storyCut && !scope.chapterCut) return undefined;
    if (!this.qualification?.projectStory) return undefined;
    const projected = await this.qualification.projectStory(workspace, cloneJson(scope), execution);
    if (
      projected.workspace.projectId !== workspace.projectId ||
      projected.workspace.revision !== workspace.revision
    )
      throw new Error('atlas-story-capture-mismatch');
    return projected;
  }
  discover() {
    return {
      schemaVersion: 1,
      collections: [...collectionNames],
      operations: [
        'read',
        'readHistory',
        'describeScene',
        'queryRelations',
        'queryRoute',
        'checkChange',
        'edit',
        'undo',
        'redo',
      ],
      geometry: ['point', 'polyline', 'polygon-with-holes', 'terrain'],
      capabilities: {
        ordinary: {
          read: true,
          write: true,
          compute: this.queries
            ? ['finite-route', 'geometry-check', 'explicit-relations']
            : ['explicit-relations'],
          generate: [],
          render: ['canvas-via-editor'],
        },
        reserved: { read: true, write: true, compute: [], generate: [], render: [] },
      },
      hostSeams: [
        'source/time/viewpoint',
        'canonical-location-lifecycle',
        'atomic-repository',
        'route/check-adapter',
        'zip/assets',
        'writer/native-registration',
      ],
    };
  }
  private async qualify(
    entity: Entity,
    scope: ReadScope,
    revision: number,
    raw: boolean,
  ): Promise<Qualification> {
    if (
      raw &&
      !scope.viewpoint &&
      !scope.storyCut &&
      !scope.chapterCut &&
      !scope.sourceScope?.length
    )
      return { status: 'allowed', sourceVersions: [], diagnostics: [] };
    if (this.qualification)
      return this.qualification.qualify(cloneJson(entity), cloneJson(scope), revision);
    const sourceBearing = 'sourceRefs' in entity && entity.sourceRefs.length > 0;
    const authorityBearing =
      'target' in entity ||
      ('ruleRefs' in entity && entity.ruleRefs.length > 0) ||
      ('trajectoryRef' in entity && entity.trajectoryRef !== undefined) ||
      ('timeRef' in entity && entity.timeRef !== undefined) ||
      ('validityRef' in entity && entity.validityRef !== undefined) ||
      ('placement' in entity && entity.placement?.timeRef !== undefined);
    const eventBearing = 'adoption' in entity && entity.adoption === 'story_change';
    if (
      scope.viewpoint ||
      scope.storyCut ||
      scope.chapterCut ||
      sourceBearing ||
      authorityBearing ||
      eventBearing ||
      scope.sourceScope?.length
    )
      return {
        status: 'unknown',
        sourceVersions: [],
        diagnostics: [
          issue(
            'authority-unavailable',
            'Source, story cut or character knowledge requires the host qualification authority.',
          ),
        ],
      };
    return { status: 'allowed', sourceVersions: [], diagnostics: [] };
  }
  private async qualifyRelated(
    entity: Entity,
    collection: CollectionName,
    workspace: AtlasWorkspace,
    scope: ReadScope,
    raw: boolean,
    capture?: QueryCaptureBudget,
  ): Promise<RelatedQualification> {
    const queue: { entity: Entity; collection: CollectionName }[] = [{ entity, collection }];
    const visited = new Set<string>();
    const sourceVersions: AuthorityRef[] = [];
    const conditionValues: AuthorityConditionValue[] = [];
    for (let i = 0; i < queue.length; i++) {
      capture?.assertCurrent();
      if (capture && ++capture.visits > 30_000) throw new QueryCaptureLimit();
      const item = queue[i]!;
      const id = (item.entity as unknown as Record<string, unknown>)[idFields[item.collection]];
      const key = item.collection + ':' + String(id);
      if (visited.has(key)) continue;
      visited.add(key);
      if (visited.size > 10_000)
        return {
          status: 'unknown',
          sourceVersions: [],
          diagnostics: [
            issue('qualification-budget', 'Reference qualification exceeded its bounded scope.'),
          ],
        };
      if (
        !raw &&
        'adoption' in item.entity &&
        ((item.entity.adoption === 'candidate' && !scope.includeCandidates) ||
          (item.entity.adoption === 'plan' && !scope.includePlans))
      )
        return { status: 'denied', sourceVersions: [], diagnostics: [] };
      let q: Qualification;
      try {
        q =
          capture?.qualifications.get(key)?.qualification ??
          (await this.qualify(item.entity, scope, workspace.revision, raw));
      } catch (error) {
        if (!capture || error instanceof QueryCaptureLimit) throw error;
        capture.assertCurrent();
        return {
          status: 'unknown',
          sourceVersions: [],
          diagnostics: [
            issue('qualification-unavailable', 'Host qualification could not be completed.'),
          ],
        };
      }
      capture?.assertCurrent();
      if (capture) {
        q = checkedQualification(q);
        if (!capture.qualifications.has(key))
          capture.qualifications.set(key, { entity: cloneJson(item.entity), qualification: q });
      }
      if (q.status !== 'allowed')
        return i === 0
          ? q
          : {
              status: q.status,
              sourceVersions: [],
              diagnostics:
                q.status === 'denied'
                  ? []
                  : [
                      issue(
                        'related-qualification',
                        'A referenced record could not be qualified for this scope.',
                      ),
                    ],
            };
      sourceVersions.push(...q.sourceVersions);
      conditionValues.push(...(q.conditionValues ?? []));
      if (capture && sourceVersions.length + conditionValues.length > 4_096)
        throw new QueryCaptureLimit();
      for (const [target, targetId] of relatedEntities(item.entity, item.collection)) {
        const linked = ownValue(workspace[target] as Record<string, Entity>, targetId);
        if (!linked)
          return {
            status: 'unknown',
            sourceVersions: [],
            diagnostics: [issue('related-reference', 'A referenced record is unavailable.')],
          };
        if (capture && queue.length >= 10_000) throw new QueryCaptureLimit();
        queue.push({ entity: linked, collection: target });
      }
    }
    if (!raw) {
      const fingerprints = capture?.fingerprints ?? new Map<string, string>();
      for (const item of queue)
        if (item.collection === 'objects' || item.collection === 'connections') {
          const stale = terrainDerivationDiagnostics(
            workspace,
            item.entity as SpatialObject | Connection,
            fingerprints,
          );
          if (stale.length)
            return {
              status: 'stale',
              sourceVersions: [],
              diagnostics: stale.map((d) => ({ code: d.code, message: d.message })),
            };
        }
    }
    const proofs = capture ? new Set(sourceVersions.map((ref) => stableStringify(ref))) : undefined;
    const unproven =
      proofs &&
      queue.some((item) => claimRefs(item.entity).some((ref) => !proofs.has(stableStringify(ref))));
    const unsupported =
      capture &&
      queue.some(
        (item) =>
          reservedRoutingRule(item.entity.extensions) ||
          ('trajectoryRef' in item.entity && !!item.entity.trajectoryRef) ||
          (item.collection === 'domains' &&
            'ruleRefs' in item.entity &&
            (item.entity.ruleRefs.length > 0 ||
              !item.entity.capabilities.compute.some(
                (capability) => capability === 'route' || capability === 'finite-route',
              ))),
      );
    return {
      status: 'allowed',
      sourceVersions,
      diagnostics: [],
      ...(conditionValues.length ? { conditionValues } : {}),
      ...(unproven ? { unproven: true } : {}),
      ...(unsupported ? { unsupported: true } : {}),
    };
  }
  async read<K extends CollectionName>(
    collection: K,
    scope: ReadScope,
    options: ReadOptions = {},
  ): Promise<ReadPage<AtlasWorkspace[K][string]>> {
    const invalidScope = validateReadScope(scope);
    if (invalidScope.length) return failedRead(scope, invalidScope);
    scope = cloneJson(scope);
    const read = await this.repository.read(scope.projectId);
    const projection = await this.storyRead(read, scope);
    const w = projection?.workspace ?? read;
    return this.readCaptured(collection, scope, options, w, projection);
  }
  private async readCaptured<K extends CollectionName>(
    collection: K,
    scope: ReadScope,
    options: ReadOptions,
    w: AtlasWorkspace,
    projection: AtlasStoryProjection | undefined,
  ): Promise<ReadPage<AtlasWorkspace[K][string]>> {
    const limit = options.limit ?? 100;
    const empty = (diagnostics: Diagnostic[]): ReadPage<AtlasWorkspace[K][string]> => ({
      revision: w.revision,
      evaluatedScope: cloneJson(scope),
      items: [],
      completeness: 'incomplete',
      diagnostics,
      sourceVersions: [],
    });
    if (!collectionNames.includes(collection) || w.projectId !== scope.projectId)
      return empty([issue('invalid-scope', 'Unknown collection or project scope.')]);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      return empty([issue('invalid-limit', 'Page size must be between 1 and 500.')]);
    if (
      (scope.mapId && !ownValue(w.maps, scope.mapId)) ||
      (scope.floorId && !ownValue(w.floors, scope.floorId)) ||
      (scope.domainId && !ownValue(w.domains, scope.domainId))
    )
      return empty([issue('invalid-scope', 'Requested scope does not exist.')]);
    if (
      options.raw &&
      (scope.viewpoint || scope.storyCut || scope.chapterCut || scope.sourceScope?.length)
    )
      return empty([
        issue('raw-scope-conflict', 'Raw author access cannot bypass a qualified scene scope.'),
      ]);
    const scopeKey = stableStringify({ collection, scope, raw: options.raw === true });
    let afterId = '';
    if (options.cursor) {
      if (options.cursor.length > 262_144)
        return empty([issue('invalid-cursor', 'Cursor exceeds its transport budget.')]);
      try {
        const cursor: unknown = JSON.parse(decodeURIComponent(options.cursor));
        if (
          !isRecord(cursor) ||
          cursor.revision !== w.revision ||
          cursor.scopeKey !== scopeKey ||
          typeof cursor.afterId !== 'string'
        )
          return empty([
            issue('stale-cursor', 'Cursor belongs to another revision or query scope.'),
          ]);
        afterId = cursor.afterId;
      } catch {
        return empty([issue('invalid-cursor', 'Cursor is malformed.')]);
      }
    }
    const entries = Object.entries(w[collection]) as [string, AtlasWorkspace[K][string]][];
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const selected: {
      id: string;
      value: AtlasWorkspace[K][string];
      sourceVersions: AuthorityRef[];
    }[] = [];
    const diagnostics: Diagnostic[] = [...(projection?.diagnostics ?? [])];
    for (const [id, entity] of entries) {
      if (id <= afterId || !scopeMatch(entity as Entity, collection, scope, w)) continue;
      const qualification = await this.qualifyRelated(
        entity as Entity,
        collection,
        w,
        scope,
        options.raw === true,
      );
      if (qualification.status !== 'allowed') {
        if (qualification.status !== 'denied')
          diagnostics.push(
            ...qualification.diagnostics,
            issue(
              'qualification-' + qualification.status,
              'An item was withheld because qualification was not established.',
            ),
          );
        continue;
      }
      selected.push({
        id,
        value: cloneJson(entity),
        sourceVersions: cloneJson(qualification.sourceVersions),
      });
      if (selected.length > limit) break;
    }
    const hasMore = selected.length > limit;
    const page = selected.slice(0, limit);
    await projection?.assertCurrent();
    await this.qualification?.assertCurrent?.();
    const final = await this.repository.read(scope.projectId);
    if (final.projectId !== w.projectId || final.revision !== w.revision)
      return empty([issue('read-race', 'Atlas changed before read publication.')]);
    await this.qualification?.assertCurrent?.();
    return {
      revision: w.revision,
      evaluatedScope: cloneJson(scope),
      items: page.map((x) => x.value),
      ...(hasMore
        ? {
            nextCursor: encodeURIComponent(
              stableStringify({
                revision: w.revision,
                scopeKey,
                afterId: page[page.length - 1].id,
              }),
            ),
          }
        : {}),
      completeness:
        hasMore || diagnostics.length || projection?.completeness === 'incomplete'
          ? 'incomplete'
          : 'complete',
      diagnostics,
      sourceVersions: [
        ...(projection?.sourceVersions ?? []),
        ...page.flatMap((x) => x.sourceVersions),
      ],
    };
  }
  async describeScene(scope: ReadScope, options: ReadOptions = {}): Promise<SceneReadback> {
    const invalidScope = validateReadScope(scope);
    if (invalidScope.length)
      return {
        ...failedRead<SpatialObject>(scope, invalidScope),
        mapRevision: 0,
        passages: [],
        unknowns: invalidScope,
        usedRefs: [],
        characterKnowledge: 'unknown',
      };
    scope = cloneJson(scope);
    const read = await this.repository.read(scope.projectId);
    const projection = await this.storyRead(read, scope);
    const w = projection?.workspace ?? read;
    const objects = await this.readCaptured(
      'objects',
      scope,
      { ...options, raw: false },
      w,
      projection,
    );
    const current = await this.repository.read(scope.projectId);
    if (current.revision !== objects.revision)
      return {
        ...objects,
        items: [],
        completeness: 'incomplete',
        diagnostics: [
          ...objects.diagnostics,
          issue('read-race', 'Atlas changed while preparing the scene; read again.'),
        ],
        mapRevision: current.revision,
        passages: [],
        unknowns: [issue('read-race', 'Scene readback is stale.')],
        usedRefs: [],
        characterKnowledge: scope.viewpoint ? 'unknown' : 'author-view',
      };
    const ids = new Set(objects.items.map((o) => o.objectId));
    const passages: SceneReadback['passages'] = [],
      unknowns = [...objects.diagnostics],
      usedRefs: AuthorityRef[] = [...objects.sourceVersions];
    for (const c of Object.values(w.connections).sort((a, b) =>
      a.connectionId < b.connectionId ? -1 : 1,
    )) {
      const fromVisible = ids.has(c.from.objectId);
      const toVisible = c.destination.kind === 'object' && ids.has(c.destination.objectId);
      if (
        (!fromVisible && !(c.direction === 'bidirectional' && toVisible)) ||
        !scopeMatch(c, 'connections', scope, w)
      )
        continue;
      const q = await this.qualifyRelated(c, 'connections', w, scope, false);
      if (q.status === 'allowed') {
        if (!fromVisible || (c.destination.kind === 'object' && !toVisible))
          unknowns.push(
            issue(
              'scene-boundary',
              'An applicable passage leaves the qualified object scope; this scene is not a complete route graph.',
            ),
          );
        else {
          passages.push(cloneJson(c));
          usedRefs.push(...q.sourceVersions);
        }
      } else if (q.status !== 'denied')
        unknowns.push(
          ...q.diagnostics,
          issue(
            'passage-qualification-' + q.status,
            'Passage was withheld until host qualification is available.',
          ),
        );
    }
    for (const o of objects.items)
      if (o.locationId) {
        const canonical = await this.qualification?.locationTitle?.(o.locationId, scope);
        if (canonical !== undefined) o.title = canonical;
        else
          unknowns.push(
            issue(
              'location-authority-unavailable',
              'Canonical location display requires the existing novel location authority.',
            ),
          );
      }
    await projection?.assertCurrent();
    await this.qualification?.assertCurrent?.();
    const final = await this.repository.read(scope.projectId);
    if (final.projectId !== w.projectId || final.revision !== w.revision)
      return {
        ...objects,
        items: [],
        completeness: 'incomplete',
        mapRevision: final.revision,
        passages: [],
        unknowns: [issue('read-race', 'Atlas changed before scene publication.')],
        usedRefs: [],
        characterKnowledge: 'unknown',
      };
    await this.qualification?.assertCurrent?.();
    return {
      ...objects,
      completeness:
        objects.completeness === 'incomplete' || unknowns.length ? 'incomplete' : 'complete',
      mapRevision: w.revision,
      passages,
      unknowns,
      usedRefs,
      characterKnowledge: scope.viewpoint
        ? unknowns.length
          ? 'unknown'
          : 'qualified'
        : 'author-view',
    };
  }
  async queryRelations(scope: ReadScope, options: ReadOptions = {}) {
    const scene = await this.describeScene(scope, options);
    const ids = new Set(scene.items.map((x) => x.objectId));
    return {
      revision: scene.revision,
      evaluatedScope: scene.evaluatedScope,
      completeness: scene.completeness,
      diagnostics: scene.unknowns,
      containment: scene.items
        .filter((o) => o.parentObjectId && ids.has(o.parentObjectId))
        .map((o) => ({ childId: o.objectId, parentId: o.parentObjectId! })),
      passages: scene.passages,
    };
  }
  async query(
    kind: 'route' | 'check',
    scope: ReadScope,
    input: JsonValue,
    signal?: AbortSignal,
  ): Promise<JsonValue> {
    if (
      validateReadScope(scope).length ||
      Object.keys(scope).some((key) => !queryScopeKeys.has(key)) ||
      !queryTransport(scope) ||
      jsonDiagnostics(input).length ||
      !queryTransport(input) ||
      stableStringify(input).length > 65_536 ||
      !['route', 'check'].includes(kind)
    )
      return boundedQueryDelivery({
        status: 'conflict',
        sourceVersions: [],
        completeness: 'incomplete',
        diagnostics: [
          issue('invalid-query', 'Query scope, input and kind must be bounded and valid.'),
        ],
      });
    // Clone before the first await: a caller cannot change project, scope or input mid-capture.
    const capturedScope = cloneJson(scope),
      capturedInput = cloneJson(input);
    if (!this.queries)
      return queryFailure(
        'unsupported',
        capturedScope,
        'query-adapter-unavailable',
        'Finite route/geometry adapter is not attached.',
      );
    let closed = false;
    const deadline = Date.now() + 5_000,
      controller = new AbortController();
    const cancelled = () => {
      if (closed || Date.now() >= deadline) controller.abort();
      return controller.signal.aborted;
    };
    const execution: AtlasQueryExecutionControl = Object.freeze({
      signal: controller.signal,
      deadline,
      cancelled,
    });
    const capture: QueryCaptureBudget = {
      visits: 0,
      qualifications: new Map(),
      fingerprints: new Map(),
      execution,
      assertCurrent() {
        if (cancelled()) throw new QueryCaptureLimit();
      },
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      const stop = () => {
        controller.abort();
        reject(new QueryCaptureLimit());
      };
      timer = setTimeout(stop, 5_000);
      onAbort = stop;
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
    });
    try {
      capture.assertCurrent();
      const rejected =
        !capturedScope.storyCut && !capturedScope.chapterCut
          ? this.queries.validateRequest?.(kind, cloneJson(capturedScope), cloneJson(capturedInput))
          : undefined;
      capture.assertCurrent();
      if (rejected) {
        if (
          jsonDiagnostics(rejected).length ||
          !isRecord(rejected) ||
          Object.keys(rejected).some((key) => key !== 'status' && key !== 'diagnostics') ||
          !['conflict', 'unsupported'].includes(rejected.status)
        )
          throw new QueryCaptureLimit();
        return boundedQueryDelivery({
          status: rejected.status,
          evaluatedScope: capturedScope,
          sourceVersions: [],
          completeness: 'incomplete',
          diagnostics: safeQueryDiagnostics(rejected.diagnostics),
        });
      }
      if ((capturedScope.storyCut || capturedScope.chapterCut) && !this.qualification?.projectStory)
        return queryFailure(
          'unsupported',
          capturedScope,
          'historical-projection-unsupported',
          'Historical chapter/story projection has no attached evaluator.',
        );
      return await Promise.race([
        this.queryCaptured(kind, capturedScope, capturedInput, capture),
        stopped,
      ]);
    } catch (error) {
      if (!(error instanceof QueryCaptureLimit)) throw error;
      return queryFailure(
        'incomplete',
        capturedScope,
        signal?.aborted ? 'query-cancelled' : 'query-budget',
        signal?.aborted
          ? 'Query was cancelled before a current result could be published.'
          : 'Query capture exceeded its bounded work or continuation budget.',
      );
    } finally {
      closed = true;
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      // An already-aborted host signal may stop a request before Promise.race is entered.
      void stopped.catch(() => undefined);
    }
  }
  private async revalidateQueryQualifications(
    scope: ReadScope,
    revision: number,
    capture: QueryCaptureBudget,
  ): Promise<'stale' | 'incomplete' | undefined> {
    if (!this.qualification) return undefined;
    for (const record of capture.qualifications.values()) {
      capture.assertCurrent();
      if (++capture.visits > 30_000) throw new QueryCaptureLimit();
      let current: Qualification;
      try {
        current = await this.qualify(record.entity, scope, revision, false);
      } catch (error) {
        if (error instanceof QueryCaptureLimit) throw error;
        capture.assertCurrent();
        return 'incomplete';
      }
      capture.assertCurrent();
      current = checkedQualification(current);
      if (!sameQualification(current, record.qualification))
        return current.status === 'unknown' ? 'incomplete' : 'stale';
    }
    return undefined;
  }
  private async queryCaptured(
    kind: 'route' | 'check',
    scope: ReadScope,
    input: JsonValue,
    capture: QueryCaptureBudget,
  ): Promise<JsonValue> {
    const read = await this.repository.read(scope.projectId);
    capture.assertCurrent();
    const projection = await this.storyRead(read, scope, capture.execution);
    capture.assertCurrent();
    const projected = projection?.workspace ?? read;
    if (read.projectId !== scope.projectId)
      return queryFailure(
        'conflict',
        scope,
        'invalid-scope',
        'Repository project does not match the requested project.',
      );
    // Bound before sorting/qualifying; omit durable history/receipts from this read-only capture.
    const snapshot = createEmptyAtlas(read.projectId);
    snapshot.revision = read.revision;
    let records = 0;
    for (const collection of collectionNames) {
      records += Object.keys(projected[collection]).length;
      if (records > 10_000) throw new QueryCaptureLimit();
      Object.assign(snapshot, { [collection]: projected[collection] });
    }
    if (jsonDiagnostics(snapshot).length) throw new QueryCaptureLimit();
    const w = cloneJson(snapshot);
    if (
      (scope.mapId && !ownValue(w.maps, scope.mapId)) ||
      (scope.floorId && !ownValue(w.floors, scope.floorId)) ||
      (scope.domainId && !ownValue(w.domains, scope.domainId))
    )
      return queryFailure(
        'conflict',
        scope,
        'invalid-scope',
        'Requested scope does not exist.',
        w.revision,
      );
    const qualified = createEmptyAtlas(w.projectId);
    qualified.revision = w.revision;
    let complete =
      !(scope.mapId || scope.domainId || scope.floorId || scope.objectIds) &&
      projection?.completeness !== 'incomplete';
    const diagnostics: Diagnostic[] = [...(projection?.diagnostics ?? [])];
    const note = (code: string, message: string) => {
      complete = false;
      if (!diagnostics.some((d) => d.code === code)) diagnostics.push(issue(code, message));
    };
    const refs = new Map<string, AuthorityRef>(),
      conditions = new Map<string, AuthorityConditionValue>();
    for (const ref of projection?.sourceVersions ?? [])
      refs.set(stableStringify(ref), cloneJson(ref));
    const unprovenRecords: AtlasQueryContext['unprovenRecords'] = [],
      unsupportedRecords: AtlasQueryContext['unsupportedRecords'] = [];
    const evidence = (q: Qualification) => {
      for (const ref of q.sourceVersions) refs.set(stableStringify(ref), cloneJson(ref));
      for (const value of q.conditionValues ?? []) {
        const key = stableStringify(value.ref),
          previous = conditions.get(key);
        conditions.set(key, {
          ref: cloneJson(value.ref),
          value: previous && previous.value !== value.value ? 'unknown' : value.value,
        });
      }
      if (refs.size + conditions.size > 2_048) throw new QueryCaptureLimit();
    };
    const captureEntity = async (
      collection: CollectionName,
      id: string,
      entity: Entity,
    ): Promise<boolean> => {
      const q = await this.qualifyRelated(entity, collection, w, scope, false, capture);
      capture.assertCurrent();
      if (q.status !== 'allowed') {
        note(
          'query-withheld',
          'Some requested context could not be qualified; coverage is incomplete.',
        );
        return false;
      }
      (qualified[collection] as Record<string, Entity>)[id] = cloneJson(entity);
      evidence(q);
      if (q.unproven) {
        unprovenRecords.push({ collection, id });
        note(
          'query-claims-unproven',
          'Unproved source/time dependencies prevent complete route conclusions.',
        );
      }
      if (q.unsupported) {
        unsupportedRecords.push({ collection, id });
        note(
          'query-dependencies-unsupported',
          'Some dependencies require an unsupported route evaluator.',
        );
      }
      return true;
    };
    for (const [id, object] of Object.entries(w.objects).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      capture.assertCurrent();
      if (!scopeMatch(object, 'objects', scope, w)) continue;
      if (Object.keys(qualified.objects).length >= 500) {
        note(
          'query-pagination',
          'Object scope requires additional pages; evaluated coverage is incomplete.',
        );
        break;
      }
      await captureEntity('objects', id, object);
    }
    // Context only follows successfully qualified records; no hidden raw fallback.
    for (const [collection, records] of [['objects', qualified.objects]] as const)
      for (const entity of Object.values(records)) {
        const queue = relatedEntities(entity, collection);
        for (let i = 0; i < queue.length; i++) {
          capture.assertCurrent();
          if (++capture.visits > 30_000 || queue.length > 10_000) throw new QueryCaptureLimit();
          const [target, id] = queue[i]!;
          if (
            !['domains', 'frames', 'floors'].includes(target) ||
            ownValue(qualified[target] as Record<string, Entity>, id)
          )
            continue;
          const linked = ownValue(w[target] as Record<string, Entity>, id);
          if (!linked || !(await captureEntity(target, id, linked))) {
            note('query-context', 'Coordinate dependencies are unavailable in this capture.');
            continue;
          }
          queue.push(...relatedEntities(linked, target));
        }
      }
    for (const [id, connection] of Object.entries(w.connections).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      capture.assertCurrent();
      const from = !!ownValue(qualified.objects, connection.from.objectId);
      const to =
        connection.destination.kind === 'object' &&
        !!ownValue(qualified.objects, connection.destination.objectId);
      if (!from && !(connection.direction === 'bidirectional' && to)) continue;
      if (!scopeMatch(connection, 'connections', scope, w)) continue;
      const q = await this.qualifyRelated(connection, 'connections', w, scope, false, capture);
      capture.assertCurrent();
      if (q.status !== 'allowed') {
        note(
          'query-withheld',
          'Some requested context could not be qualified; coverage is incomplete.',
        );
        continue;
      }
      if (!from || (connection.destination.kind === 'object' && !to)) {
        note(
          'query-boundary',
          'Applicable passages leave the evaluated scope; coverage is incomplete.',
        );
        continue;
      }
      qualified.connections[id] = cloneJson(connection);
      evidence(q);
      if (q.unproven) {
        unprovenRecords.push({ collection: 'connections', id });
        note(
          'query-claims-unproven',
          'Unproved source/time dependencies prevent complete route conclusions.',
        );
      }
      if (q.unsupported) {
        unsupportedRecords.push({ collection: 'connections', id });
        note(
          'query-dependencies-unsupported',
          'Some dependencies require an unsupported route evaluator.',
        );
      }
    }
    const envelope = {
      revision: w.revision,
      evaluatedScope: cloneJson(scope),
      sourceVersions: [...refs.values()],
      completeness: complete ? 'complete' : 'incomplete',
    };
    const fresh = await this.repository.read(scope.projectId);
    capture.assertCurrent();
    if (fresh.projectId !== scope.projectId || fresh.revision !== w.revision)
      return queryFailure(
        'stale',
        scope,
        'query-stale',
        'Atlas changed during query capture; read again.',
        fresh.projectId === scope.projectId ? fresh.revision : undefined,
      );
    const empty = !Object.keys(qualified.objects).length && !complete;
    const context: AtlasQueryContext = {
      projectId: w.projectId,
      revision: w.revision,
      evaluatedScope: cloneJson(scope),
      graphComplete: complete,
      structuralComplete: false,
      sourceVersions: [...refs.values()],
      conditionValues: [...conditions.values()],
      unprovenRecords,
      unsupportedRecords,
      diagnostics,
    };
    if (projection) context.storyProjected = true;
    // Individual host replies need not fit when combined; reject before JSON cloning.
    if (jsonDiagnostics(context).length) throw new QueryCaptureLimit();
    const adapterResult = empty
      ? { status: 'incomplete', diagnostics }
      : await this.queries!.query(
          kind,
          qualified,
          cloneJson(scope),
          cloneJson(input),
          cloneJson(context),
          capture.execution,
        );
    capture.assertCurrent();
    // Snapshot the bounded reply before revalidation awaits can change a port-owned cache.
    const result = boundedQueryDelivery(adapterResult);
    if (!isRecord(result)) throw new QueryCaptureLimit();
    capture.assertCurrent();
    // This is a bounded recheck through the same authority, not a source/time ledger.
    const changed = await this.revalidateQueryQualifications(scope, w.revision, capture);
    capture.assertCurrent();
    const after = await this.repository.read(scope.projectId);
    capture.assertCurrent();
    if (after.projectId !== scope.projectId || after.revision !== w.revision)
      return queryFailure(
        'stale',
        scope,
        'query-stale',
        'Atlas changed before the query result could be published; read again.',
        after.projectId === scope.projectId ? after.revision : undefined,
      );
    if (changed)
      return queryFailure(
        changed,
        scope,
        'query-authority-changed',
        'Host qualification changed or could not be re-established before publication.',
        w.revision,
      );
    await projection?.assertCurrent();
    await this.qualification?.assertCurrent?.();
    capture.assertCurrent();
    const sameSources = (value: unknown) =>
      Array.isArray(value) &&
      value.length <= 2_048 &&
      value.every(isAuthorityRef) &&
      sameStrings(
        [...new Set((value as AuthorityRef[]).map((ref) => stableStringify(ref)))].sort(),
        [...refs.keys()].sort(),
      );
    if (
      (Object.hasOwn(result, 'revision') && result.revision !== w.revision) ||
      (Object.hasOwn(result, 'projectId') && result.projectId !== w.projectId) ||
      (Object.hasOwn(result, 'evaluatedScope') &&
        (validateReadScope(result.evaluatedScope).length > 0 ||
          stableStringify(result.evaluatedScope) !== stableStringify(scope))) ||
      (Object.hasOwn(result, 'sourceVersions') && !sameSources(result.sourceVersions))
    )
      return queryFailure(
        'stale',
        scope,
        'query-envelope-mismatch',
        'Adapter output belongs to another revision, scope or qualification capture.',
        w.revision,
      );
    if (result.status === 'stale')
      return queryFailure(
        'stale',
        scope,
        'query-adapter-stale',
        'The adapter could not establish a current result.',
        w.revision,
      );
    if (
      Object.hasOwn(result, 'completeness') &&
      !['complete', 'incomplete'].includes(result.completeness as string)
    )
      throw new QueryCaptureLimit();
    const incomplete =
      !complete || result.completeness === 'incomplete' || result.status === 'incomplete';
    const delivery: Record<string, unknown> = {
      ...result,
      ...envelope,
      completeness: incomplete ? 'incomplete' : 'complete',
    };
    const adapterDiagnostics = safeQueryDiagnostics(result.diagnostics);
    if (kind === 'route' && incomplete && 'reachable' in result) {
      const retained = ['conflict', 'unsupported'].includes(result.status as string);
      Object.assign(delivery, {
        status: retained ? result.status : 'incomplete',
        reachable: result.reachable === 'false' ? 'unknown' : result.reachable,
        optimal: false,
      });
      const merged = [
        ...adapterDiagnostics,
        ...safeQueryDiagnostics(diagnostics),
        issue('query-coverage', safeQueryMessages['query-coverage']!),
      ];
      delivery.diagnostics = merged
        .filter((d, i) => merged.findIndex((other) => other.code === d.code) === i)
        .slice(0, 64);
      if (result.reachable !== 'true') delete delivery.total;
    } else if (result.diagnostics !== undefined) delivery.diagnostics = adapterDiagnostics;
    const duration =
      kind === 'route' &&
      ((isRecord(input) && input.metric === 'duration') || result.metric === 'duration');
    if (duration && (incomplete || result.status !== 'satisfied' || result.optimal !== true)) {
      delete delivery.total;
      delivery.durationQualification = 'unresolved';
    }
    const published = boundedQueryDelivery(delivery);
    capture.assertCurrent();
    return published;
  }
  async readHistory(scope: ReadScope, options: ReadOptions = {}): Promise<ReadPage<HistoryEntry>> {
    const invalidScope = validateReadScope(scope);
    if (invalidScope.length) return failedRead(scope, invalidScope);
    const w = await this.repository.read(scope.projectId);
    const limit = options.limit ?? 100;
    const empty = (code: string): ReadPage<HistoryEntry> => ({
      revision: w.revision,
      evaluatedScope: cloneJson(scope),
      items: [],
      completeness: 'incomplete',
      diagnostics: [
        issue(
          code,
          'History access requires unqualified author scope and a matching bounded cursor.',
        ),
      ],
      sourceVersions: [],
    });
    if (scope.viewpoint || scope.storyCut || scope.chapterCut || scope.sourceScope?.length)
      return empty('history-author-scope');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) return empty('invalid-limit');
    const key = stableStringify(scope);
    let offset = 0;
    if (options.cursor) {
      if (options.cursor.length > 262_144) return empty('invalid-cursor');
      try {
        const p: unknown = JSON.parse(decodeURIComponent(options.cursor));
        if (
          !isRecord(p) ||
          p.revision !== w.revision ||
          p.scopeKey !== key ||
          !Number.isSafeInteger(p.offset) ||
          (p.offset as number) < 0
        )
          return empty('stale-cursor');
        offset = p.offset as number;
      } catch {
        return empty('invalid-cursor');
      }
    }
    const narrowed = !!(scope.mapId || scope.domainId || scope.floorId || scope.objectIds);
    const entries: HistoryEntry[] = [];
    let at = w;
    for (const h of [...w.history].reverse()) {
      const before = beforeHistory(at, h);
      const deltas = h.deltas.filter(
        (d) =>
          (scope.objectIds === undefined ||
            (d.collection === 'objects' && scope.objectIds.includes(d.id))) &&
          ((d.after && scopeMatch(d.after, d.collection, scope, at)) ||
            (d.before && scopeMatch(d.before, d.collection, scope, before))),
      );
      if (deltas.length) {
        if (narrowed) {
          const {
            sourceScope: _sources,
            qualificationRef: _qualification,
            eventRef: _event,
            generationAdoption: _generation,
            ...publicHistory
          } = h;
          entries.push({ ...publicHistory, deltas });
        } else entries.push({ ...h, deltas });
      }
      at = before;
    }
    entries.reverse();
    const items = cloneJson(entries.slice(offset, offset + limit));
    const hasMore = offset + limit < entries.length;
    return {
      revision: w.revision,
      evaluatedScope: cloneJson(scope),
      items,
      ...(hasMore
        ? {
            nextCursor: encodeURIComponent(
              stableStringify({ revision: w.revision, scopeKey: key, offset: offset + limit }),
            ),
          }
        : {}),
      completeness: hasMore ? 'incomplete' : 'complete',
      diagnostics: [],
      sourceVersions: [],
    };
  }
  edit(command: AtlasCommand, signal?: AbortSignal): Promise<RepositoryDelivery> {
    return this.repository.transact(
      command.projectId,
      (w) => applyAtlasCommand(w, command, this.policy),
      signal,
    );
  }
  undo(
    targetOperationId: string,
    identity: CommandIdentity,
    signal?: AbortSignal,
  ): Promise<RepositoryDelivery> {
    return this.repository.transact(
      identity.projectId,
      (w) => undoAtlasCommand(w, targetOperationId, identity, this.policy),
      signal,
    );
  }
  redo(
    targetOperationId: string,
    identity: CommandIdentity,
    signal?: AbortSignal,
  ): Promise<RepositoryDelivery> {
    return this.repository.transact(
      identity.projectId,
      (w) => redoAtlasCommand(w, targetOperationId, identity, this.policy),
      signal,
    );
  }
}
