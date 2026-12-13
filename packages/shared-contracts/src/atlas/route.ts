import type {
  AtlasWorkspace,
  AuthorityRef,
  Condition,
  Connection,
  Diagnostic,
  EvaluationStatus,
  JsonValue,
  NamespacedExtension,
  Quantity,
  SpatialObject,
  TruthValue,
} from './types';
import { terrainFingerprint } from './geometry';
import { ownValue, isArchiveUnboundRef } from './validation';
import { finiteDijkstra, type WeightedArc } from './geography-dijkstra';

export interface ConditionContext {
  facts?: Readonly<Record<string, JsonValue>>;
  resolveAuthority?: (ref: AuthorityRef) => TruthValue;
}
export interface ConditionEvaluation {
  value: TruthValue;
  unsupported: boolean;
}
function equalJson(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return false;
  const aKeys = Object.keys(a).sort(),
    bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length || aKeys.some((k, i) => k !== bKeys[i])) return false;
  return aKeys.every((k) =>
    equalJson((a as Record<string, JsonValue>)[k]!, (b as Record<string, JsonValue>)[k]!),
  );
}
export function evaluateCondition(
  condition: Condition | undefined,
  context: ConditionContext = {},
  maxDepth = 32,
): ConditionEvaluation {
  let remaining = 1024;
  const visit = (c: Condition | undefined, depth: number): ConditionEvaluation => {
    if (!c) return { value: 'true', unsupported: false };
    if (depth > maxDepth || --remaining < 0) return { value: 'unknown', unsupported: true };
    if (c.kind === 'constant') return { value: c.value, unsupported: false };
    if (c.kind === 'predicate')
      return {
        value:
          context.facts && Object.hasOwn(context.facts, c.key)
            ? equalJson(context.facts[c.key]!, c.expected)
              ? 'true'
              : 'false'
            : 'unknown',
        unsupported: false,
      };
    if (c.kind === 'authority')
      return isArchiveUnboundRef(c.ref)
        ? { value: 'unknown', unsupported: true }
        : { value: context.resolveAuthority?.(c.ref) ?? 'unknown', unsupported: false };
    if (c.kind === 'unsupported') return { value: 'unknown', unsupported: true };
    if (c.kind === 'not') {
      const v = visit(c.condition, depth + 1);
      return {
        ...v,
        value: v.value === 'unknown' ? 'unknown' : v.value === 'true' ? 'false' : 'true',
      };
    }
    if (c.conditions.length > 1024) return { value: 'unknown', unsupported: true };
    if (c.conditions.length === 0) return { value: 'unknown', unsupported: false };
    const values = c.conditions.map((child) => visit(child, depth + 1));
    const value: TruthValue =
      c.kind === 'all'
        ? values.some((v) => v.value === 'false')
          ? 'false'
          : values.some((v) => v.value === 'unknown')
            ? 'unknown'
            : 'true'
        : values.some((v) => v.value === 'true')
          ? 'true'
          : values.some((v) => v.value === 'unknown')
            ? 'unknown'
            : 'false';
    return { value, unsupported: value === 'unknown' && values.some((v) => v.unsupported) };
  };
  return visit(condition, 0);
}
export interface RouteRequest {
  fromObjectId: string;
  toObjectId: string;
  metric: 'hops' | 'distance' | 'duration' | 'cost';
  unit?: string;
  context?: ConditionContext;
  graphComplete: boolean;
  objectIds?: readonly string[];
  includeCandidates?: boolean;
  maxNodes?: number;
  maxEdges?: number;
  maxSettled?: number;
  cancelled?: () => boolean;
  searchKind?: 'static' | 'dynamic' | 'resource' | 'infinite';
  /** Source/time/POV validity is host-owned. Referenced claims without a resolver stay unknown. */
  qualify?: (ref: AuthorityRef) => TruthValue;
}
export interface RouteResult {
  status: EvaluationStatus;
  reachable: TruthValue;
  revision: number;
  metric: RouteRequest['metric'];
  unit?: string;
  objectIds: string[];
  connectionIds: string[];
  total?: number;
  optimal: boolean;
  completeness: 'complete' | 'incomplete';
  settled: number;
  diagnostics: Diagnostic[];
}
const LENGTH: Record<string, number> = { mm: 0.001, cm: 0.01, m: 1, km: 1000 };
const TIME: Record<string, number> = { ms: 0.001, s: 1, min: 60, h: 3600 };
function weight(
  connection: Connection,
  metric: RouteRequest['metric'],
  unit: string | undefined,
): { value?: number; unsupported: boolean } {
  if (metric === 'hops') return { value: 1, unsupported: false };
  const q: Quantity | undefined = connection[metric];
  if (!q) return { unsupported: false };
  if (!Number.isFinite(q.value) || q.value < 0) return { unsupported: true };
  const table = metric === 'distance' ? LENGTH : metric === 'duration' ? TIME : undefined;
  if (!table)
    return q.unit === unit ? { value: q.value, unsupported: false } : { unsupported: false };
  if (!unit || !Object.hasOwn(table, unit) || !Object.hasOwn(table, q.unit))
    return { unsupported: false };
  const value = (q.value * table[q.unit]!) / table[unit]!;
  return Number.isFinite(value) ? { value, unsupported: false } : { unsupported: true };
}
function combine(values: TruthValue[]): TruthValue {
  return values.includes('false') ? 'false' : values.includes('unknown') ? 'unknown' : 'true';
}
function recordPayload(payload: JsonValue): Record<string, JsonValue> | undefined {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? payload
    : undefined;
}
export function reservedRoutingRule(extensions: NamespacedExtension[] | undefined): boolean {
  return (extensions ?? []).some((extension) => {
    if (extension.namespace !== 'closure:backroom' && extension.namespace !== 'closure:star')
      return false;
    const payload = recordPayload(extension.payload);
    if (extension.schemaVersion !== 1 || !payload) return true;
    if (extension.namespace === 'closure:star')
      return payload.trajectoryRef !== undefined || payload.dockingRef !== undefined;
    const transition =
      payload.transition === undefined ? undefined : recordPayload(payload.transition);
    return (
      payload.entryRuleRef !== undefined ||
      payload.stateRuleRef !== undefined ||
      transition?.destinationRuleRef !== undefined
    );
  });
}
/** A derived fingerprint only invalidates stale data; it confers no rule/source authority. */
export function terrainDerivationDiagnostics(
  workspace: AtlasWorkspace,
  entity: SpatialObject | Connection,
  fingerprints = new Map<string, string>(),
): Diagnostic[] {
  const references: {
    terrainObjectId: JsonValue | undefined;
    terrainFingerprint: JsonValue | undefined;
  }[] = [];
  if (
    'properties' in entity &&
    entity.properties?.generatorFamily !== undefined &&
    ['water', 'river', 'road', 'region'].includes(entity.kind) &&
    entity.properties.terrainObjectId === undefined
  )
    return [
      {
        code: 'stale-terrain-derivative',
        message:
          'Legacy generated geography has no bound terrain fingerprint; rebuild before using it as current.',
      },
    ];
  if (
    'connectionId' in entity &&
    !entity.authored &&
    !(entity.extensions ?? []).some(
      (extension) => extension.namespace === 'closure:terrain-derived',
    )
  ) {
    const road = entity.connectionId.endsWith(':passage')
      ? ownValue(workspace.objects, entity.connectionId.slice(0, -':passage'.length))
      : undefined;
    if (road?.properties?.generatorFamily !== undefined)
      return [
        {
          code: 'stale-terrain-derivative',
          message:
            'Generated passage has no bound terrain fingerprint; rebuild before using its topology or weights.',
        },
      ];
  }
  if ('properties' in entity && entity.properties?.terrainObjectId !== undefined)
    references.push({
      terrainObjectId: entity.properties.terrainObjectId,
      terrainFingerprint: entity.properties.terrainFingerprint,
    });
  for (const extension of entity.extensions ?? [])
    if (extension.namespace === 'closure:terrain-derived') {
      const payload = recordPayload(extension.payload);
      references.push({
        terrainObjectId: payload?.terrainObjectId,
        terrainFingerprint: extension.schemaVersion === 1 ? payload?.terrainFingerprint : undefined,
      });
    }
  for (const reference of references) {
    const terrain =
      typeof reference.terrainObjectId === 'string'
        ? ownValue(workspace.objects, reference.terrainObjectId)
        : undefined;
    if (
      !terrain ||
      terrain.geometry?.type !== 'terrain' ||
      typeof reference.terrainFingerprint !== 'string' ||
      (fingerprints.get(terrain.objectId) ??
        (() => {
          const fingerprint = terrainFingerprint(
            terrain.geometry as Extract<SpatialObject['geometry'], { type: 'terrain' }>,
          );
          fingerprints.set(terrain.objectId, fingerprint);
          return fingerprint;
        })()) !== reference.terrainFingerprint
    )
      return [
        {
          code: 'stale-terrain-derivative',
          message:
            'Generated geography no longer matches its saved terrain field; rebuild derivatives before using it as current.',
          ids:
            typeof reference.terrainObjectId === 'string' ? [reference.terrainObjectId] : undefined,
        },
      ];
  }
  return [];
}
/** Only explicit connection endpoints connect objects; geometry intersections and floor overlap do not. */
export function queryRoute(workspace: AtlasWorkspace, request: RouteRequest): RouteResult {
  const unit =
    request.metric === 'hops'
      ? 'hop'
      : (request.unit ??
        (request.metric === 'distance' ? 'm' : request.metric === 'duration' ? 's' : undefined));
  const base: RouteResult = {
    status: 'unknown',
    reachable: 'unknown',
    revision: workspace.revision,
    metric: request.metric,
    ...(unit ? { unit } : {}),
    objectIds: [],
    connectionIds: [],
    optimal: false,
    completeness: 'complete',
    settled: 0,
    diagnostics: [],
  };
  const fail = (status: EvaluationStatus, code: string, message: string): RouteResult => ({
    ...base,
    status,
    diagnostics: [{ code, message }],
    completeness: status === 'incomplete' ? 'incomplete' : 'complete',
  });
  if (request.searchKind && request.searchKind !== 'static')
    return fail(
      'unsupported',
      'unsupported-search',
      'Only bounded static conditions are evaluated; dynamic/resource/infinite search remains structural data.',
    );
  const maxNodes = request.maxNodes ?? 10000,
    maxEdges = request.maxEdges ?? 30000,
    maxSettled = request.maxSettled ?? 10000;
  if (![maxNodes, maxEdges, maxSettled].every((v) => Number.isInteger(v) && v >= 1 && v <= 100000))
    return fail('conflict', 'invalid-budget', 'Route budgets must be positive bounded integers.');
  if (request.cancelled?.())
    return fail(
      'incomplete',
      'cancelled',
      'Route search was cancelled before a result was proven.',
    );
  const scopeIds = request.objectIds ? new Set(request.objectIds) : undefined;
  const eligible = (adoption: string) =>
    adoption === 'adopted' || (request.includeCandidates && adoption === 'candidate');
  const nodes = Object.values(workspace.objects).filter(
    (o) => eligible(o.adoption) && (!scopeIds || scopeIds.has(o.objectId)),
  );
  if (nodes.length > maxNodes)
    return fail(
      'incomplete',
      'node-budget',
      'Node scope exceeds the admitted budget; no unreachable conclusion was made.',
    );
  const nodeIds = new Set(nodes.map((o) => o.objectId));
  if (!nodeIds.has(request.fromObjectId) || !nodeIds.has(request.toObjectId))
    return fail(
      'unknown',
      'missing-endpoint',
      'Route endpoints are absent from this adopted, selected scope.',
    );
  const refTruth = (refs: AuthorityRef[]) =>
    combine(
      refs.map((ref) =>
        isArchiveUnboundRef(ref) ? 'unknown' : (request.qualify?.(ref) ?? 'unknown'),
      ),
    );
  const unsupportedNodes = new Set(
    nodes
      .filter((o) => {
        const domain = ownValue(workspace.domains, o.domainId);
        const frame = o.frameId ? ownValue(workspace.frames, o.frameId) : undefined;
        return (
          !domain ||
          !domain.capabilities.compute.some(
            (capability) => capability === 'route' || capability === 'finite-route',
          ) ||
          domain.ruleRefs.length > 0 ||
          reservedRoutingRule(domain.extensions) ||
          reservedRoutingRule(o.extensions) ||
          reservedRoutingRule(frame?.extensions) ||
          !!frame?.trajectoryRef
        );
      })
      .map((o) => o.objectId),
  );
  if (unsupportedNodes.has(request.fromObjectId) || unsupportedNodes.has(request.toObjectId))
    return fail(
      'unsupported',
      'unsupported-domain-rule',
      'The endpoint domain/capabilities or reserved state/trajectory rules have no supported static route evaluator.',
    );
  const fingerprints = new Map<string, string>();
  const nodeTruth = new Map(
    nodes.map((o) => [
      o.objectId,
      terrainDerivationDiagnostics(workspace, o, fingerprints).length
        ? ('unknown' as const)
        : refTruth([
            ...o.sourceRefs,
            ...(o.validityRef ? [o.validityRef] : []),
            ...(o.frameId && ownValue(workspace.frames, o.frameId)?.timeRef
              ? [ownValue(workspace.frames, o.frameId)!.timeRef!]
              : []),
            ...(o.placement?.timeRef ? [o.placement.timeRef] : []),
          ]),
    ]),
  );
  if (
    nodeTruth.get(request.fromObjectId) !== 'true' ||
    nodeTruth.get(request.toObjectId) !== 'true'
  )
    return fail(
      'unknown',
      'endpoint-qualification',
      'An endpoint is not qualified for the requested source/time/viewpoint.',
    );
  const connections = Object.values(workspace.connections)
    .filter((c) => eligible(c.adoption) && nodeIds.has(c.from.objectId))
    .sort((a, b) =>
      a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0,
    );
  if (connections.length > maxEdges)
    return fail('incomplete', 'edge-budget', 'Connection scope exceeds the admitted budget.');
  const known = new Map<string, WeightedArc[]>(),
    possible = new Map<string, string[]>();
  const uncertain = new Set<string>(),
    unsupported = new Set<string>();
  let omitted = !request.graphComplete || !!scopeIds;
  const addKnown = (from: string, to: string, c: Connection, value: number) => {
    const arcs = known.get(from) ?? [];
    arcs.push({ to, edgeId: c.connectionId, weight: value });
    known.set(from, arcs);
  };
  const addPossible = (from: string, to: string) => {
    const list = possible.get(from) ?? [];
    list.push(to);
    possible.set(from, list);
  };
  for (const c of connections) {
    if (request.cancelled?.())
      return fail('incomplete', 'cancelled', 'Route preprocessing was cancelled.');
    const condition = evaluateCondition(c.condition, request.context);
    const qualification = refTruth([...c.sourceRefs, ...(c.validityRef ? [c.validityRef] : [])]);
    const unsupportedRule =
      unsupportedNodes.has(c.from.objectId) ||
      (c.destination.kind === 'object' && unsupportedNodes.has(c.destination.objectId)) ||
      reservedRoutingRule(c.extensions);
    const staleDerivative = terrainDerivationDiagnostics(workspace, c, fingerprints).length > 0;
    const truth = combine([
      condition.value,
      qualification,
      nodeTruth.get(c.from.objectId) ?? 'unknown',
      unsupportedRule || staleDerivative ? 'unknown' : 'true',
    ]);
    if (truth === 'false') continue;
    if (c.destination.kind !== 'object') {
      uncertain.add(c.from.objectId);
      if (c.destination.kind === 'rule' || condition.unsupported || unsupportedRule)
        unsupported.add(c.from.objectId);
      continue;
    }
    const to = c.destination.objectId;
    if (!nodeIds.has(to)) {
      uncertain.add(c.from.objectId);
      omitted = true;
      continue;
    }
    const destinationTruth = nodeTruth.get(to) ?? 'unknown';
    if (destinationTruth === 'false') continue;
    const w = weight(c, request.metric, unit);
    addPossible(c.from.objectId, to);
    if (c.direction === 'bidirectional') addPossible(to, c.from.objectId);
    if (truth === 'true' && destinationTruth === 'true' && w.value !== undefined) {
      addKnown(c.from.objectId, to, c, w.value);
      if (c.direction === 'bidirectional') addKnown(to, c.from.objectId, c, w.value);
    } else {
      uncertain.add(c.from.objectId);
      if (c.direction === 'bidirectional') uncertain.add(to);
      if (condition.unsupported || w.unsupported || unsupportedRule) {
        unsupported.add(c.from.objectId);
        if (c.direction === 'bidirectional') unsupported.add(to);
      }
    }
  }
  // Explore the finite optimistic graph to retain uncertainty only in the reachable scope.
  const possibleSeen = new Set<string>([request.fromObjectId]),
    queue = [request.fromObjectId];
  for (let i = 0; i < queue.length; i++) {
    if (request.cancelled?.())
      return fail('incomplete', 'cancelled', 'Route coverage traversal was cancelled.');
    for (const next of possible.get(queue[i]!) ?? [])
      if (!possibleSeen.has(next)) {
        possibleSeen.add(next);
        queue.push(next);
      }
  }
  const hasUnknown = [...uncertain].some((id) => possibleSeen.has(id));
  const hasUnsupported = [...unsupported].some((id) => possibleSeen.has(id));
  let result: ReturnType<typeof finiteDijkstra>;
  try {
    result = finiteDijkstra(
      request.fromObjectId,
      request.toObjectId,
      known,
      maxSettled,
      request.cancelled,
    );
  } catch (error) {
    if (error instanceof RangeError)
      return fail(
        'unsupported',
        'invalid-weight-sum',
        'Weights exceed the finite numeric range supported by this query.',
      );
    throw error;
  }
  if (result.incomplete)
    return {
      ...fail(
        'incomplete',
        result.cancelled ? 'cancelled' : 'search-budget',
        'Search ended before its bounded result was proven.',
      ),
      settled: result.settled,
    };
  if (result.path) {
    const optimal = !hasUnknown && !omitted;
    return {
      ...base,
      status: omitted ? 'incomplete' : hasUnknown ? 'unknown' : 'satisfied',
      reachable: 'true',
      total: result.path.total,
      objectIds: result.path.nodes,
      connectionIds: result.path.edges,
      optimal,
      completeness: omitted ? 'incomplete' : 'complete',
      settled: result.settled,
      diagnostics: optimal
        ? []
        : [
            {
              code: 'partial-optimality',
              message:
                'This known traversable route is shortest only in the evaluated known-weight graph; unknown or omitted alternatives remain.',
            },
          ],
    };
  }
  if (omitted)
    return {
      ...fail(
        'incomplete',
        'incomplete-graph',
        'No known path was found in an incomplete scope; this is not proof of unreachable.',
      ),
      settled: result.settled,
    };
  if (hasUnknown)
    return {
      ...fail(
        hasUnsupported ? 'unsupported' : 'unknown',
        hasUnsupported ? 'unsupported-rule' : 'unknown-edge',
        'Unknown conditions, endpoints or weights prevent an unreachable proof.',
      ),
      settled: result.settled,
    };
  return {
    ...base,
    status: 'satisfied',
    reachable: 'false',
    optimal: true,
    settled: result.settled,
  };
}
