import type {
  GraphBudget,
  GraphContext,
  GraphDiagnostic,
  GraphEdge,
  GraphEvidence,
  GraphNode,
  GraphProducerPort,
  GraphQuerySession,
  GraphQuerySnapshot,
  GraphRequest,
  QualifiedGraphResult,
} from './types';
import type { GraphNodeAvatar } from '@closure/shared-contracts/contracts/character-graph';

export class GraphValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GraphValidationError';
  }
}

function fail(code: string): never {
  throw new GraphValidationError(code, `Invalid qualified graph response (${code}).`);
}
function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('object-required');
  return value as Record<string, unknown>;
}
function text(value: unknown, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > 32_768)
    fail('invalid-text');
  return value;
}
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    fail('invalid-integer');
  return value;
}
function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') fail('invalid-boolean');
  return value;
}
function oneOf<T extends string>(value: unknown, choices: readonly T[]): T {
  if (!choices.includes(value as T)) fail('invalid-enum');
  return value as T;
}
function array(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) fail('array-budget');
  return value;
}
type ReadText = (value: unknown, maximum?: number, allowEmpty?: boolean) => string;
function strings(value: unknown, maximum = 128, read: ReadText = (item) => text(item)): string[] {
  return array(value, maximum).map((item) => read(item, 1024));
}

export function freezeGraphValue<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeGraphValue(child);
    Object.freeze(value);
  }
  return value;
}

export function graphContextKey(context: GraphContext): string {
  return JSON.stringify([
    context.projectId,
    context.mode,
    context.horizonRef,
    context.storyTimeRef,
    context.povRef,
    context.sourceRevision,
    context.projectionRevision,
    context.semanticRevision,
  ]);
}

export function validateGraphContext(value: unknown): GraphContext {
  const c = record(value);
  const ref = (raw: unknown) => {
    const result = text(raw);
    if (result.length > 1024) fail('context-ref');
    return result;
  };
  return {
    projectId: ref(c.projectId),
    mode: oneOf(c.mode, ['authored', 'history', 'belief']),
    horizonRef: ref(c.horizonRef),
    storyTimeRef: ref(c.storyTimeRef),
    povRef: ref(c.povRef),
    sourceRevision: ref(c.sourceRevision),
    projectionRevision: ref(c.projectionRevision),
    semanticRevision: integer(c.semanticRevision),
  };
}

export function validateGraphBudget(value: unknown): GraphBudget {
  const b = record(value);
  const budget = {
    maxNodes: integer(b.maxNodes),
    maxEdges: integer(b.maxEdges),
    maxDepth: integer(b.maxDepth),
    maxWork: integer(b.maxWork),
  };
  if (
    budget.maxNodes < 1 ||
    budget.maxNodes > 10_000 ||
    budget.maxEdges > 50_000 ||
    budget.maxDepth > 32 ||
    budget.maxWork < 1 ||
    budget.maxWork > 250_000
  )
    fail('request-budget');
  return budget;
}

export function validateGraphRequest(value: unknown): GraphRequest {
  const r = record(value);
  const focusNodeIds = strings(r.focusNodeIds, 8);
  if (focusNodeIds.length === 0 || new Set(focusNodeIds).size !== focusNodeIds.length)
    fail('focus-required');
  return {
    requestId: text(r.requestId),
    context: validateGraphContext(r.context),
    focusNodeIds,
    budget: validateGraphBudget(r.budget),
    direction: oneOf(r.direction, ['outgoing', 'incoming', 'both']),
    ...(r.cursor === undefined ? {} : { cursor: text(r.cursor) }),
  };
}

// A malformed optional image never replaces a valid semantic node with an error.
function avatar(value: unknown, read: ReadText): GraphNodeAvatar | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  const a = value as Record<string, unknown>;
  if (
    typeof a.assetId !== 'string' ||
    !a.assetId ||
    a.assetId.length > 200 ||
    typeof a.version !== 'number' ||
    !Number.isSafeInteger(a.version) ||
    a.version < 1 ||
    typeof a.useRevision !== 'number' ||
    !Number.isSafeInteger(a.useRevision) ||
    a.useRevision < 1 ||
    typeof a.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(a.sha256) ||
    typeof a.relativePath !== 'string' ||
    !/^assets\/images\/studio-[a-f0-9]{64}\.(png|jpg|webp)$/.test(a.relativePath) ||
    !a.relativePath.startsWith(`assets/images/studio-${a.sha256}.`)
  )
    return;
  return {
    assetId: read(a.assetId, 200),
    version: a.version,
    useRevision: a.useRevision,
    relativePath: read(a.relativePath, 200),
    sha256: read(a.sha256, 64),
  };
}
function node(value: unknown, key: string, read: ReadText, authored: boolean): GraphNode {
  const n = record(value);
  if (read(n.qualificationKey, 8192) !== key) fail('node-qualification');
  const result: GraphNode = {
    id: read(n.id, 1024),
    assetCardId: read(n.assetCardId, 1024),
    label: read(n.label, 2048, true),
    type: oneOf(n.type, [
      'character',
      'location',
      'prop',
      'organization',
      'rule',
      'visual_motif',
      'lore',
      'golden_finger',
    ]),
    aliases: strings(n.aliases, 32, read),
    status: oneOf(n.status, ['available', 'missing-card', 'ambiguous', 'deprecated']),
    locked: bool(n.locked),
    qualificationKey: key,
    ...(n.subjectId === undefined ? {} : { subjectId: read(n.subjectId, 1024) }),
  };
  if (authored && result.type === 'character' && result.status === 'available') {
    const image = avatar(n.avatar, read);
    if (image) result.avatar = image;
  }
  return result;
}
function evidence(value: unknown, key: string, read: ReadText): GraphEvidence {
  const e = record(value);
  if (read(e.qualificationKey, 8192) !== key) fail('evidence-qualification');
  const result: GraphEvidence = {
    id: read(e.id, 1024),
    sourceRef: read(e.sourceRef, 1024),
    sourceRevision: read(e.sourceRevision, 1024),
    qualificationKey: key,
    role: oneOf(e.role, ['support', 'counterevidence', 'context']),
    status: oneOf(e.status, ['current', 'historical', 'stale', 'missing']),
    ...(e.excerpt === undefined ? {} : { excerpt: read(e.excerpt, 8192, true) }),
    ...(e.reason === undefined ? {} : { reason: read(e.reason, 4096, true) }),
  };
  if (e.navigationRef !== undefined) {
    if (result.status === 'missing' || result.status === 'stale') fail('invalid-navigation');
    result.navigationRef = read(e.navigationRef, 1024);
  }
  return result;
}
function edge(value: unknown, key: string, read: ReadText, consumeEvidence: () => void): GraphEdge {
  const e = record(value);
  if (read(e.qualificationKey, 8192) !== key) fail('edge-qualification');
  const strength = e.strength;
  if (
    strength !== undefined &&
    (typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0 || strength > 10)
  )
    fail('invalid-strength');
  const result: GraphEdge = {
    id: read(e.id, 1024),
    from: read(e.from, 1024),
    to: read(e.to, 1024),
    relationType: oneOf(e.relationType, [
      'family',
      'alliance',
      'romance',
      'rivalry',
      'mentor',
      'secret',
      'debt',
      'organization',
      'custom',
    ]),
    sourceRefs: strings(e.sourceRefs, 128, read),
    locked: bool(e.locked),
    qualificationKey: key,
    domain: oneOf(e.domain, ['authored', 'history', 'belief', 'suggestion']),
    actuality: oneOf(e.actuality, ['established', 'planned', 'unknown']),
    evidenceState: oneOf(e.evidenceState, ['supported', 'conflicting', 'unknown', 'stale']),
    evidence: array(e.evidence, 32).map((item) => {
      consumeEvidence();
      return evidence(item, key, read);
    }),
    ...(e.label === undefined ? {} : { label: read(e.label, 2048, true) }),
    ...(strength === undefined ? {} : { strength: strength as number }),
    ...(e.polarity === undefined
      ? {}
      : {
          polarity: oneOf(e.polarity, ['positive', 'negative', 'neutral', 'ambivalent'] as const),
        }),
    ...(e.visibility === undefined
      ? {}
      : { visibility: oneOf(e.visibility, ['public', 'secret', 'one_sided'] as const) }),
  };
  if (e.change !== undefined) {
    const c = record(e.change);
    result.change = {
      kind: oneOf(c.kind, [
        'added',
        'changed',
        'removed',
        'source-invalidated',
        'qualification-changed',
      ]),
      reason: read(c.reason, 4096, true),
    };
  }
  if (new Set(result.evidence.map((item) => item.id)).size !== result.evidence.length)
    fail('duplicate-evidence-id');
  return result;
}

/** Validates a producer-qualified envelope; never recomputes H/T/POV eligibility in the renderer. */
export function validateGraphResult(request: GraphRequest, value: unknown): QualifiedGraphResult {
  const req = validateGraphRequest(request);
  const r = record(value);
  const context = validateGraphContext(r.context);
  const key = graphContextKey(req.context);
  const qualification = record(r.qualification);
  if (
    graphContextKey(context) !== key ||
    text(r.requestId) !== req.requestId ||
    qualification.kind !== 'producer-qualified' ||
    qualification.contextKey !== key
  )
    fail('context-mismatch');
  const scope = record(r.scope);
  const focusNodeIds = strings(scope.focusNodeIds, 8);
  if (scope.kind !== 'local' || JSON.stringify(focusNodeIds) !== JSON.stringify(req.focusNodeIds))
    fail('scope-mismatch');
  const depth = integer(scope.depth);
  if (depth > req.budget.maxDepth) fail('depth-budget');
  const work = record(r.work);
  const visitedNodes = integer(work.visitedNodes);
  const examinedEdges = integer(work.examinedEdges);
  const sourceReads = integer(work.sourceReads);
  if (visitedNodes + examinedEdges + sourceReads > req.budget.maxWork) fail('work-budget');
  let characters = key.length;
  let evidenceCount = 0;
  const read: ReadText = (raw, maximum = 2048, allowEmpty = false) => {
    const value = text(raw, allowEmpty);
    characters += value.length;
    if (value.length > maximum || characters > 1_048_576) fail('text-budget');
    return value;
  };
  const consumeEvidence = () => {
    if (++evidenceCount > 2048) fail('evidence-budget');
  };
  const nodes = array(r.nodes, req.budget.maxNodes).map((item) =>
    node(item, key, read, req.context.mode === 'authored'),
  );
  const edges = array(r.edges, req.budget.maxEdges).map((item) =>
    edge(item, key, read, consumeEvidence),
  );
  if (visitedNodes < nodes.length || examinedEdges < edges.length) fail('work-underreported');
  const nodeIds = new Set(nodes.map((item) => item.id));
  if (nodeIds.size !== nodes.length || new Set(edges.map((item) => item.id)).size !== edges.length)
    fail('duplicate-identity');
  const diagnostics: GraphDiagnostic[] = array(r.diagnostics, 512).map((item) => {
    const d = record(item);
    return {
      code: read(d.code, 128),
      message: read(d.message, 4096, true),
      ...(d.nodeId === undefined ? {} : { nodeId: read(d.nodeId, 1024) }),
      ...(d.edgeId === undefined ? {} : { edgeId: read(d.edgeId, 1024) }),
    };
  });
  let unresolved = false;
  const diagnosticKeys = new Set(
    diagnostics.map((d) => JSON.stringify([d.code, d.nodeId, d.edgeId])),
  );
  const diagnose = (diagnostic: GraphDiagnostic) => {
    const id = JSON.stringify([diagnostic.code, diagnostic.nodeId, diagnostic.edgeId]);
    if (diagnostics.length < 512 && !diagnosticKeys.has(id)) {
      diagnosticKeys.add(id);
      diagnostics.push(diagnostic);
    }
  };
  for (const item of nodes) {
    if (item.status !== 'available')
      diagnose({
        code: item.status,
        message: 'Entity reference requires attention.',
        nodeId: item.id,
      });
    if (item.status === 'missing-card' || item.status === 'ambiguous') unresolved = true;
  }
  for (const item of edges) {
    for (const endpoint of [item.from, item.to]) {
      if (!nodeIds.has(endpoint)) {
        unresolved = true;
        diagnose({
          code: 'orphan-endpoint',
          message: 'Relationship endpoint is unavailable in this qualified projection.',
          edgeId: item.id,
          nodeId: endpoint,
        });
      }
    }
  }
  const completeness = oneOf(r.completeness, [
    'complete',
    'partial',
    'truncated',
    'not-extracted',
    'stale',
  ]);
  return freezeGraphValue<QualifiedGraphResult>({
    requestId: req.requestId,
    context,
    qualification: { kind: 'producer-qualified', contextKey: key },
    scope: {
      kind: 'local',
      focusNodeIds,
      depth,
      ...(scope.continuation === undefined ? {} : { continuation: text(scope.continuation) }),
    },
    completeness: unresolved && completeness === 'complete' ? 'partial' : completeness,
    nodes,
    edges,
    diagnostics,
    work: { visitedNodes, examinedEdges, sourceReads },
  });
}

export function createGraphQuerySession(port: GraphProducerPort): GraphQuerySession {
  let snapshot: GraphQuerySnapshot = { status: 'idle' };
  let generation = 0;
  let controller: AbortController | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: GraphQuerySnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return {
    async load(input) {
      const ownGeneration = ++generation;
      controller?.abort();
      controller = new AbortController();
      const ownController = controller;
      // Clear old context before validation or awaiting the producer, including invalid requests.
      publish({ status: 'loading' });
      try {
        const request = freezeGraphValue(validateGraphRequest(input));
        publish({ status: 'loading', request });
        const value = await port.query(request, { signal: ownController.signal });
        if (generation !== ownGeneration || ownController.signal.aborted) return undefined;
        const result = validateGraphResult(request, value);
        publish({ status: 'ready', request, result });
        return result;
      } catch (error) {
        if (generation !== ownGeneration || ownController.signal.aborted) return undefined;
        publish({
          status: 'error',
          error:
            error instanceof GraphValidationError
              ? error.message
              : 'The graph query failed. Retry this context.',
        });
        return undefined;
      }
    },
    cancel() {
      ++generation;
      controller?.abort();
      controller = undefined;
      publish({ status: 'idle' });
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
