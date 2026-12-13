import { GraphValidationError, validateGraphBudget, validateGraphResult } from './projection';
import type {
  GraphBudget,
  GraphContext,
  GraphDirection,
  GraphEdge,
  GraphLayout,
  GraphNode,
  GraphProjectionExport,
  GraphRequest,
  QualifiedGraphResult,
} from './types';

/** Searches only the admitted local result. Matching aliases never merge stable identities. */
export function searchGraph(result: QualifiedGraphResult, text: string): readonly GraphNode[] {
  if (text.length > 2048 || result.nodes.length > 10_000)
    throw new GraphValidationError('search-budget', 'Graph search input exceeds the local budget.');
  const needle = text.trim().toLocaleLowerCase();
  const includes = (value: string) => value.toLocaleLowerCase().includes(needle);
  return result.nodes.filter(
    (n) => !needle || [n.label, n.assetCardId, ...n.aliases].some(includes),
  );
}

export interface GraphPathResult {
  status: 'found' | 'not-found' | 'incomplete';
  edgeIds: readonly string[];
  nodeIds: readonly string[];
  steps: readonly { edgeId: string; from: string; to: string; traversed: 'forward' | 'reverse' }[];
  work: number;
  reason?:
    | 'work-budget'
    | 'node-budget'
    | 'edge-budget'
    | 'depth-budget'
    | 'projection-incomplete'
    | 'unavailable-endpoint';
}

/** A bounded connectivity search, not an inference that a relationship is transitive. */
export function findGraphPath(
  result: QualifiedGraphResult,
  from: string,
  to: string,
  inputBudget: GraphBudget,
  direction: GraphDirection = 'outgoing',
): GraphPathResult {
  const budget = validateGraphBudget(inputBudget);
  if (
    !Array.isArray(result.nodes) ||
    !Array.isArray(result.edges) ||
    result.nodes.length > 10_000 ||
    result.edges.length > 50_000
  )
    throw new GraphValidationError('path-input', 'Graph path input exceeds the local budget.');
  if (!['outgoing', 'incoming', 'both'].includes(direction))
    throw new GraphValidationError('direction', 'Invalid graph path direction.');
  let work = 0;
  const outcome = (
    status: GraphPathResult['status'],
    reason?: GraphPathResult['reason'],
  ): GraphPathResult => ({
    status,
    edgeIds: [],
    nodeIds: [],
    steps: [],
    work,
    ...(reason ? { reason } : {}),
  });
  const charge = () => {
    if (work >= budget.maxWork) return false;
    work += 1;
    return true;
  };
  const nodes = new Set<string>();
  for (const n of result.nodes) {
    if (!charge()) return outcome('incomplete', 'work-budget');
    if (n.status === 'available' || n.status === 'deprecated') nodes.add(n.id);
  }
  if (!nodes.has(from) || !nodes.has(to)) return outcome('incomplete', 'unavailable-endpoint');
  if (from === to) return { status: 'found', edgeIds: [], nodeIds: [from], steps: [], work };
  type Hop = { edge: GraphEdge; next: string; reversed: boolean };
  const adjacency = new Map<string, Hop[]>();
  const append = (id: string, hop: Hop) => {
    const list = adjacency.get(id);
    if (list) list.push(hop);
    else adjacency.set(id, [hop]);
  };
  let indexed = 0;
  for (const edge of result.edges) {
    if (indexed >= budget.maxEdges) return outcome('incomplete', 'edge-budget');
    if (!charge()) return outcome('incomplete', 'work-budget');
    indexed += 1;
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    if (direction !== 'incoming') append(edge.from, { edge, next: edge.to, reversed: false });
    if (direction !== 'outgoing') append(edge.to, { edge, next: edge.from, reversed: true });
  }
  const queue: { id: string; depth: number }[] = [{ id: from, depth: 0 }];
  const parents = new Map<string, { previous: string; hop: Hop }>();
  const seen = new Set([from]);
  let depthLimited = false;
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    for (const hop of adjacency.get(current.id) ?? []) {
      if (!charge()) return outcome('incomplete', 'work-budget');
      if (seen.has(hop.next)) continue;
      if (current.depth >= budget.maxDepth) {
        depthLimited = true;
        continue;
      }
      if (seen.size >= budget.maxNodes) return outcome('incomplete', 'node-budget');
      seen.add(hop.next);
      parents.set(hop.next, { previous: current.id, hop });
      if (hop.next === to) {
        const nodeIds = [to];
        const steps: {
          edgeId: string;
          from: string;
          to: string;
          traversed: 'forward' | 'reverse';
        }[] = [];
        let id = to;
        while (id !== from) {
          const parent = parents.get(id)!;
          steps.push({
            edgeId: parent.hop.edge.id,
            from: parent.previous,
            to: id,
            traversed: parent.hop.reversed ? 'reverse' : 'forward',
          });
          id = parent.previous;
          nodeIds.push(id);
        }
        steps.reverse();
        return {
          status: 'found',
          edgeIds: steps.map((step) => step.edgeId),
          nodeIds: nodeIds.reverse(),
          steps,
          work,
        };
      }
      queue.push({ id: hop.next, depth: current.depth + 1 });
    }
  }
  if (depthLimited) return outcome('incomplete', 'depth-budget');
  return result.completeness === 'complete'
    ? outcome('not-found')
    : outcome('incomplete', 'projection-incomplete');
}

function requestFor(result: QualifiedGraphResult): GraphRequest {
  return {
    requestId: result.requestId,
    context: result.context,
    focusNodeIds: result.scope.focusNodeIds,
    direction: 'both',
    budget: {
      maxNodes: Math.max(1, result.nodes.length),
      maxEdges: result.edges.length,
      maxDepth: result.scope.depth,
      maxWork: Math.max(
        1,
        result.work.visitedNodes + result.work.examinedEdges + result.work.sourceReads,
      ),
    },
  };
}

/** No layout, hidden collection, or renderer-generated fact is added to AI reads. */
export function graphForAi(result: QualifiedGraphResult): QualifiedGraphResult {
  return validateGraphResult(requestFor(result), result);
}

export function validateGraphLayout(value: unknown, expectedProjectId: string): GraphLayout {
  const bad = (): never => {
    throw new GraphValidationError('layout', 'Invalid graph layout or project scope.');
  };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return bad();
  const l = value as Record<string, unknown>;
  if (
    l.version !== 1 ||
    l.projectId !== expectedProjectId ||
    !Number.isSafeInteger(l.revision) ||
    (l.revision as number) < 0
  )
    return bad();
  if (l.positions === null || typeof l.positions !== 'object' || Array.isArray(l.positions))
    return bad();
  const entries = Object.entries(l.positions);
  if (entries.length > 10_000) return bad();
  const positions: Record<string, { x: number; y: number; pinned?: boolean }> = Object.create(
    null,
  ) as Record<string, { x: number; y: number; pinned?: boolean }>;
  const finite = (x: unknown): x is number =>
    typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 1_000_000;
  for (const [id, raw] of entries) {
    if (
      !id.trim() ||
      id.length > 1024 ||
      raw === null ||
      typeof raw !== 'object' ||
      Array.isArray(raw)
    )
      return bad();
    const p = raw as Record<string, unknown>;
    if (!finite(p.x) || !finite(p.y) || (p.pinned !== undefined && typeof p.pinned !== 'boolean'))
      return bad();
    positions[id] = {
      x: p.x,
      y: p.y,
      ...(p.pinned === undefined ? {} : { pinned: p.pinned as boolean }),
    };
  }
  const ids = (raw: unknown): string[] => {
    if (
      !Array.isArray(raw) ||
      raw.length > 10_000 ||
      !raw.every((id) => typeof id === 'string' && !!id.trim() && id.length <= 1024)
    )
      return bad();
    return [...new Set(raw as string[])];
  };
  if (l.viewport === null || typeof l.viewport !== 'object' || Array.isArray(l.viewport))
    return bad();
  const v = l.viewport as Record<string, unknown>;
  if (!finite(v.x) || !finite(v.y) || !finite(v.zoom) || v.zoom <= 0 || v.zoom > 100) return bad();
  return {
    version: 1,
    projectId: expectedProjectId,
    revision: l.revision as number,
    positions,
    collapsedNodeIds: ids(l.collapsedNodeIds),
    hiddenNodeIds: ids(l.hiddenNodeIds),
    viewport: { x: v.x, y: v.y, zoom: v.zoom },
  };
}

/** Export contains exactly this qualified local scope, including its uncertainty and gaps. */
export function exportGraphProjection(
  result: QualifiedGraphResult,
  inputLayout: GraphLayout,
): GraphProjectionExport {
  const qualified = graphForAi(result);
  const layout = validateGraphLayout(inputLayout, qualified.context.projectId);
  const ids = new Set(qualified.nodes.map((n) => n.id));
  return {
    format: 'closure-character-graph-projection',
    version: 1,
    result: qualified,
    layout: {
      ...layout,
      positions: Object.fromEntries(Object.entries(layout.positions).filter(([id]) => ids.has(id))),
      collapsedNodeIds: layout.collapsedNodeIds.filter((id) => ids.has(id)),
      hiddenNodeIds: layout.hiddenNodeIds.filter((id) => ids.has(id)),
    },
  };
}

/** Reopening a snapshot never silently promotes old qualifications into the current context. */
export function restoreGraphProjection(
  value: unknown,
  expectedContext: GraphContext,
): GraphProjectionExport {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new GraphValidationError('export', 'Invalid graph projection export.');
  const artifact = value as Record<string, unknown>;
  if (artifact.format !== 'closure-character-graph-projection' || artifact.version !== 1)
    throw new GraphValidationError(
      'export-version',
      'Unsupported graph projection format or version. Keep the original file.',
    );
  const result = artifact.result as QualifiedGraphResult;
  // Validate the outer shape before deriving a request from a potentially untrusted file.
  if (
    !result ||
    !result.scope ||
    !result.work ||
    !Array.isArray(result.nodes) ||
    !Array.isArray(result.edges)
  )
    throw new GraphValidationError('export', 'Invalid graph projection export.');
  const request = { ...requestFor(result), context: expectedContext };
  const qualified = validateGraphResult(request, result);
  return exportGraphProjection(
    qualified,
    validateGraphLayout(artifact.layout, expectedContext.projectId),
  );
}
