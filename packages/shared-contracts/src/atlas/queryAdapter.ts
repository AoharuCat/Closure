import type { AtlasWorkspace, EvaluationStatus, Geometry2, JsonValue, ReadScope } from './types';
import type {
  AtlasQueryContext,
  AtlasQueryPort,
  QueryRequestRejection,
  AtlasQueryExecutionControl,
} from './service';
import { queryRoute, type RouteRequest } from './route';
import {
  cloneJson,
  isId,
  isRecord,
  jsonDiagnostics,
  ownValue,
  stableStringify,
  validateAtlasWorkspace,
  validateGeometryShape,
} from './validation';

/** Public JSON requests carry work parameters only, never qualification or graph coverage. */
export interface FiniteRouteQuery {
  fromObjectId: string;
  toObjectId: string;
  metric: RouteRequest['metric'];
  unit?: string;
  maxNodes?: number;
  maxEdges?: number;
  maxSettled?: number;
  searchKind?: 'static' | 'dynamic' | 'resource' | 'infinite';
}
export interface ObjectGeometryProposal {
  kind: 'object-geometry';
  baseRevision: number;
  changes: { objectId: string; baseVersion: number; geometry: Geometry2 | null }[];
}
const issue = (code: string, message: string) => ({ code, message });
const keysOnly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const has = (value: object, key: string) => Object.hasOwn(value, key);
const version = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const boundedInteger = (value: unknown, maximum: number) =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= maximum;
function strictPoint(value: unknown): boolean {
  return (
    isRecord(value) &&
    keysOnly(value, ['x', 'y']) &&
    typeof value.x === 'number' &&
    typeof value.y === 'number'
  );
}
/** Shape fields are strict here; the common validator remains the topology authority. */
function strictGeometry(value: unknown): value is Geometry2 {
  if (!isRecord(value)) return false;
  const points = (v: unknown) => Array.isArray(v) && v.length <= 2_048 && v.every(strictPoint);
  if (value.type === 'point') return keysOnly(value, ['type', 'point']) && strictPoint(value.point);
  if (value.type === 'polyline') return keysOnly(value, ['type', 'points']) && points(value.points);
  if (value.type === 'polygon')
    return (
      keysOnly(value, ['type', 'exterior', 'holes']) &&
      points(value.exterior) &&
      Array.isArray(value.holes) &&
      value.holes.length <= 128 &&
      value.holes.every(points)
    );
  if (value.type === 'terrain')
    return (
      keysOnly(value, ['type', 'width', 'height', 'origin', 'cellSize', 'values', 'waterLevel']) &&
      version(value.width) &&
      version(value.height) &&
      strictPoint(value.origin) &&
      typeof value.cellSize === 'number' &&
      Array.isArray(value.values) &&
      value.values.length <= 16_384 &&
      value.values.every((v) => typeof v === 'number') &&
      (!has(value, 'waterLevel') || typeof value.waterLevel === 'number')
    );
  return false;
}
/** Prevent repeated quadratic polygon checks from multiplying an otherwise bounded JSON input. */
function geometryWork(geometries: (Geometry2 | undefined)[]): boolean {
  let samples = 0,
    comparisons = 0;
  for (const geometry of geometries) {
    if (!geometry) continue;
    const count =
      geometry.type === 'point'
        ? 1
        : geometry.type === 'terrain'
          ? geometry.values.length
          : geometry.type === 'polyline'
            ? geometry.points.length
            : geometry.exterior.length + geometry.holes.reduce((n, ring) => n + ring.length, 0);
    samples += count;
    if (geometry.type === 'polygon') comparisons += count * count;
    if (samples > 32_768 || comparisons > 4_194_304) return false;
  }
  return true;
}
function parseRoute(input: Record<string, unknown>): FiniteRouteQuery | undefined {
  if (
    !keysOnly(input, [
      'fromObjectId',
      'toObjectId',
      'metric',
      'unit',
      'maxNodes',
      'maxEdges',
      'maxSettled',
      'searchKind',
    ]) ||
    !isId(input.fromObjectId) ||
    !isId(input.toObjectId) ||
    !['hops', 'distance', 'duration', 'cost'].includes(input.metric as string)
  )
    return undefined;
  for (const [key, bound] of [
    ['maxNodes', 500],
    ['maxEdges', 10_000],
    ['maxSettled', 500],
  ] as const)
    if (has(input, key) && !boundedInteger(input[key], bound)) return undefined;
  if (
    has(input, 'searchKind') &&
    !['static', 'dynamic', 'resource', 'infinite'].includes(input.searchKind as string)
  )
    return undefined;
  if (has(input, 'unit')) {
    if (typeof input.unit !== 'string') return undefined;
    if (input.metric === 'hops' && input.unit !== 'hop') return undefined;
    if (input.metric === 'distance' && !['mm', 'cm', 'm', 'km'].includes(input.unit))
      return undefined;
    if (input.metric === 'duration' && !['ms', 's', 'min', 'h'].includes(input.unit))
      return undefined;
    if (input.metric === 'cost' && !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(input.unit))
      return undefined;
  }
  if (input.metric === 'cost' && !has(input, 'unit')) return undefined;
  return input as unknown as FiniteRouteQuery;
}
function parseProposal(input: Record<string, unknown>): ObjectGeometryProposal | undefined {
  if (
    !keysOnly(input, ['kind', 'baseRevision', 'changes']) ||
    input.kind !== 'object-geometry' ||
    !version(input.baseRevision) ||
    !Array.isArray(input.changes) ||
    !input.changes.length ||
    input.changes.length > 32
  )
    return undefined;
  const seen = new Set<string>();
  for (const change of input.changes) {
    if (
      !isRecord(change) ||
      !keysOnly(change, ['objectId', 'baseVersion', 'geometry']) ||
      !isId(change.objectId) ||
      !version(change.baseVersion) ||
      !has(change, 'geometry') ||
      (change.geometry !== null && !strictGeometry(change.geometry)) ||
      seen.has(change.objectId)
    )
      return undefined;
    seen.add(change.objectId);
  }
  return input as unknown as ObjectGeometryProposal;
}
/** Concrete finite core adapter. Construct it at the host seam and inject into AtlasService.
 * The context comes only from successful qualifications in that service request. */
export class FiniteAtlasQueryAdapter implements AtlasQueryPort {
  validateRequest(
    kind: 'route' | 'check',
    scope: ReadScope,
    input: JsonValue,
    context?: AtlasQueryContext,
  ): QueryRequestRejection | undefined {
    const reject = (
      status: QueryRequestRejection['status'],
      code: string,
      message: string,
    ): QueryRequestRejection => ({ status, diagnostics: [issue(code, message)] });
    if (jsonDiagnostics(input).length || stableStringify(input).length > 65_536 || !isRecord(input))
      return reject('conflict', 'invalid-query', 'A bounded query object is required.');
    if (
      (scope.storyCut || scope.chapterCut) &&
      (!context?.storyProjected ||
        context.projectId !== scope.projectId ||
        stableStringify(context.evaluatedScope) !== stableStringify(scope))
    )
      return reject(
        'unsupported',
        'historical-projection-unsupported',
        'Historical computation requires the matching service-owned projected capture.',
      );
    if (kind === 'route') {
      const request = parseRoute(input);
      if (!request)
        return reject(
          'conflict',
          'invalid-route-query',
          'Route queries require endpoint IDs, a supported metric/unit and bounded work options only.',
        );
      if (scope.includePlans)
        return reject(
          'unsupported',
          'planned-route-unsupported',
          'Planned and historical changes are not a projected static route graph.',
        );
      if (request.searchKind && request.searchKind !== 'static')
        return reject(
          'unsupported',
          'unsupported-search',
          'Only bounded static route search is supported.',
        );
      return undefined;
    }
    if (kind !== 'check')
      return reject(
        'unsupported',
        'unsupported-query',
        'This adapter implements finite routes and structural geometry proposals only.',
      );
    if (typeof input.kind === 'string' && input.kind !== 'object-geometry')
      return reject(
        'unsupported',
        'unsupported-check-family',
        'Only geometry replacement/removal on existing qualified objects is supported.',
      );
    if (!parseProposal(input))
      return reject(
        'conflict',
        'invalid-check-query',
        'Geometry proposals require a base revision and distinct existing-object versioned changes with strict geometry fields.',
      );
    return undefined;
  }
  async query(
    kind: 'route' | 'check',
    workspace: AtlasWorkspace,
    scope: ReadScope,
    input: JsonValue,
    context?: AtlasQueryContext,
    execution?: AtlasQueryExecutionControl,
  ): Promise<JsonValue> {
    if (
      !context ||
      context.projectId !== workspace.projectId ||
      context.projectId !== scope.projectId ||
      context.revision !== workspace.revision ||
      stableStringify(context.evaluatedScope) !== stableStringify(scope)
    )
      return {
        status: 'unknown',
        diagnostics: [
          issue(
            'query-context-unavailable',
            'A matching service-owned qualification capture is required.',
          ),
        ],
      };
    const envelope = {
      revision: workspace.revision,
      evaluatedScope: cloneJson(scope),
      sourceVersions: cloneJson(context.sourceVersions),
      completeness: context.graphComplete ? 'complete' : 'incomplete',
    };
    // The service checks the combined output budget before its final delivery clone.
    const reply = (value: object): JsonValue => ({ ...envelope, ...value }) as unknown as JsonValue;
    const fail = (status: EvaluationStatus, code: string, message: string) =>
      reply({ status, diagnostics: [issue(code, message)] });
    if (execution?.cancelled())
      return fail('incomplete', 'cancelled', 'Query computation was cancelled before evaluation.');
    const rejected = this.validateRequest(kind, scope, input, context);
    if (rejected) return reply(rejected);
    // The strict preflight above has established the input object and family.
    if (!isRecord(input))
      return fail('conflict', 'invalid-query', 'A bounded query object is required.');
    if (kind === 'route') {
      const request = parseRoute(input);
      if (!request)
        return fail(
          'conflict',
          'invalid-route-query',
          'Route queries require endpoint IDs, a supported metric/unit and bounded work options only.',
        );
      if (scope.includePlans)
        return fail(
          'unsupported',
          'planned-route-unsupported',
          'Planned and historical changes are not a projected static route graph.',
        );
      const evidence = new Set(context.sourceVersions.map((ref) => stableStringify(ref)));
      const conditions = new Map(
        context.conditionValues.map((value) => [stableStringify(value.ref), value.value]),
      );
      // Visibility is not source/time validity. The service has checked the entire
      // dependency closure, including ancestor frames and out-of-scope parents.
      const excluded = [...context.unprovenRecords, ...context.unsupportedRecords];
      const excludedObjects = new Set(
        excluded.filter((record) => record.collection === 'objects').map((record) => record.id),
      );
      const excludedConnections = new Set(
        excluded.filter((record) => record.collection === 'connections').map((record) => record.id),
      );
      const graphComplete = context.graphComplete && excluded.length === 0;
      const graph = {
        ...workspace,
        objects: Object.fromEntries(
          Object.entries(workspace.objects).filter(([id]) => !excludedObjects.has(id)),
        ),
        connections: Object.fromEntries(
          Object.entries(workspace.connections).filter(([id]) => !excludedConnections.has(id)),
        ),
      };
      const result = queryRoute(graph, {
        ...request,
        graphComplete,
        includeCandidates: scope.includeCandidates,
        cancelled: () => execution?.cancelled() ?? false,
        qualify: (ref) => (evidence.has(stableStringify(ref)) ? 'true' : 'unknown'),
        context: { resolveAuthority: (ref) => conditions.get(stableStringify(ref)) ?? 'unknown' },
      });
      const { total, ...route } = result;
      // Partial/unknown duration is a known path only, never an exact travel-time claim.
      const preciseTotal =
        request.metric !== 'duration' ||
        (result.status === 'satisfied' && result.optimal && result.completeness === 'complete');
      const unsupported = context.unsupportedRecords.length > 0;
      const unsupportedResult =
        unsupported &&
        result.reachable !== 'true' &&
        result.diagnostics.some(
          (d) => d.code === 'missing-endpoint' || d.code === 'incomplete-graph',
        );
      return reply({
        ...route,
        ...(unsupportedResult
          ? { status: 'unsupported', reachable: 'unknown', optimal: false }
          : {}),
        completeness: graphComplete ? route.completeness : 'incomplete',
        ...(total !== undefined && preciseTotal ? { total } : {}),
        ...(request.metric === 'duration'
          ? {
              durationQualification:
                preciseTotal && total !== undefined ? 'explicit-known-weights' : 'unresolved',
            }
          : {}),
        diagnostics: [
          ...context.diagnostics,
          ...(context.unprovenRecords.length
            ? [
                issue(
                  'query-claims-unproven',
                  'Visible records with unresolved source/time dependency claims cannot prove traversal or unreachable/optimal conclusions.',
                ),
              ]
            : []),
          ...(unsupported
            ? [
                issue(
                  'query-dependencies-unsupported',
                  'Some qualified spatial dependencies require a dynamic, reserved or unavailable route evaluator; exclusion does not prove unreachable or optimality.',
                ),
              ]
            : []),
          ...result.diagnostics,
        ],
      });
    }
    if (kind !== 'check')
      return fail(
        'unsupported',
        'unsupported-query',
        'This adapter implements finite routes and structural geometry proposals only.',
      );
    if (typeof input.kind === 'string' && input.kind !== 'object-geometry')
      return fail(
        'unsupported',
        'unsupported-check-family',
        'Only geometry replacement/removal on existing qualified objects is supported.',
      );
    const proposal = parseProposal(input);
    if (!proposal)
      return fail(
        'conflict',
        'invalid-check-query',
        'Geometry proposals require a base revision and distinct existing-object versioned changes with strict geometry fields.',
      );
    if (proposal.baseRevision !== workspace.revision)
      return fail(
        'stale',
        'check-revision',
        'Proposal base revision no longer matches the evaluated atlas.',
      );
    for (const change of proposal.changes) {
      const object = ownValue(workspace.objects, change.objectId);
      if (!object)
        return fail(
          'unknown',
          'check-target-unavailable',
          'A proposal target is unavailable in the qualified scope.',
        );
      if (object.version !== change.baseVersion)
        return fail(
          'stale',
          'check-entity-version',
          'A proposal target version no longer matches the evaluated record.',
        );
    }
    if (
      !geometryWork([
        ...Object.values(workspace.objects).map((o) => o.geometry),
        ...proposal.changes.map((c) => c.geometry ?? undefined),
      ])
    )
      return fail(
        'incomplete',
        'check-geometry-budget',
        'Structural geometry work exceeds the finite query budget.',
      );
    const next = cloneJson(workspace);
    for (const change of proposal.changes) {
      if (change.geometry === null) delete next.objects[change.objectId]!.geometry;
      else next.objects[change.objectId]!.geometry = cloneJson(change.geometry);
    }
    const geometryFindings = proposal.changes.flatMap((change) =>
      change.geometry === null
        ? []
        : validateGeometryShape(change.geometry, 'changes.' + change.objectId + '.geometry'),
    );
    // Validate the real projected document, with no command/transaction/history/receipt creation.
    if (execution?.cancelled())
      return fail(
        'incomplete',
        'cancelled',
        'Structural computation was cancelled before validation.',
      );
    const baseline = validateAtlasWorkspace(workspace);
    const before = new Set(baseline.map((d) => stableStringify(d)));
    const newFindings = validateAtlasWorkspace(next).filter((d) => !before.has(stableStringify(d)));
    if (execution?.cancelled())
      return fail(
        'incomplete',
        'cancelled',
        'Structural computation was cancelled before publication.',
      );
    const findings = [...geometryFindings, ...newFindings]
      .filter(
        (d, i, all) =>
          all.findIndex((other) => other.code === d.code && other.path === d.path) === i,
      )
      .slice(0, 64);
    const conflict = findings.length > 0;
    // Display/binding/source/plot dependencies are intentionally absent from the reduced capture.
    const structuralComplete = context.structuralComplete && baseline.length === 0;
    return reply({
      status: conflict ? 'conflict' : 'incomplete',
      completeness: 'incomplete',
      structural: {
        status: conflict ? 'conflict' : structuralComplete ? 'satisfied' : 'incomplete',
        geometryStatus: geometryFindings.length ? 'conflict' : 'satisfied',
        findings,
        dependencyCoverage: structuralComplete ? 'complete' : 'incomplete',
      },
      semanticImpact: {
        status: 'unknown',
        diagnostics: [
          issue(
            'semantic-impact-unresolved',
            'Old-plot, author intent and source impact require the existing host semantic authority.',
          ),
        ],
      },
      diagnostics: [
        ...context.diagnostics,
        ...(!structuralComplete
          ? [
              issue(
                'structural-scope-incomplete',
                'Only qualified spatial records were checked; omitted dependants cannot establish full structural consistency.',
              ),
            ]
          : []),
      ],
    });
  }
}
