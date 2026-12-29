import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  canonical,
  relationshipEdgeSchema,
  relationshipGraphSchema,
  relationshipNodeSchema,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import {
  applyGraphLockInverseCore,
  assertGraphEdgeLockState,
  graphLockDeltaSchema,
  isFullCardLocked,
  planGraphLockDeltaCore,
  type GraphLockDelta,
} from './lockCommands';
export { graphLockDeltaSchema, type GraphLockDelta } from './lockCommands';
import type {
  CardRelationCommand,
  CardRelationMutationRequest,
  CardRelationUndoCommand,
  GraphAuthority,
  GraphContext,
  GraphDelta,
  GraphLayout,
  GraphLayoutCommand,
  GraphLayoutReconcileResult,
  GraphLayoutResult,
  GraphMutationRequest,
  GraphReconcileResult,
  GraphSemanticCommand,
  GraphUndoCommand,
  GraphWriteInspection,
  GraphWritePort,
  GraphWriteResult,
} from '@closure/shared-contracts/contracts/character-graph';
import type {
  GraphCharacterAdmissionCommand,
  CardRelationsReadResult,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { reindexRelationGraph } from '../db/relationIndexer';
import { getLogger } from '@closure/shell-core/logger';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { assertSafePath, normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { BYTE_LIMIT } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { readCharacterGraphProjectDoc } from './readonlyLenientDocCache';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  nativeChapterSourceMutationSchema,
  observeNativeChapterCreativeSource,
} from '../runtime/nativeChapterSourceReceipt';
import {
  currentNativeToolOccurrence,
  nativeToolSessionId,
  parseNativeToolProducer,
  NATIVE_TOOL_PRODUCER_REVISION,
  type NativeToolProducer,
} from '../runtime/piDurable/nativeOperationTool';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { filterCardsAndGraphForRatingTrack, graphProjectSourceRevision } from './context';
import {
  createDefaultGraphLayout,
  readCharacterGraphIdentityState,
} from '@closure/creative-domains/characterGraph/readonlyGraphState';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

const id = z.string().min(1).max(256);
const revision = z.number().int().nonnegative();
export const graphContextSchema = z
  .object({
    projectId: id,
    mode: z.enum(['authored', 'history', 'belief']),
    horizonRef: id,
    storyTimeRef: id,
    povRef: id,
    sourceRevision: id,
    projectionRevision: id,
    semanticRevision: revision,
  })
  .strict();
const authoritySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), actionId: id }).strict(),
  z.object({ kind: z.literal('ai-execution'), grantId: id }).strict(),
  z.object({ kind: z.literal('ai-discussion') }).strict(),
]);
const actualitySchema = z.enum(['established', 'planned', 'unknown']);
const patchSchema = z
  .object({
    relationType: relationshipEdgeSchema.shape.relationType.optional(),
    label: z.string().nullable().optional(),
    strength: relationshipEdgeSchema.shape.strength.nullable(),
    polarity: relationshipEdgeSchema.shape.polarity.nullable(),
    visibility: relationshipEdgeSchema.shape.visibility.nullable(),
    sourceRefs: z.array(z.string()).optional(),
    actuality: actualitySchema.optional(),
    originalRelationType: z.string().nullable().optional(),
    direction: relationshipEdgeSchema.shape.direction.nullable(),
    assertionKind: relationshipEdgeSchema.shape.assertionKind.nullable(),
    perspectiveCardId: z.string().min(1).nullable().optional(),
  })
  .strict();
const restorePatchSchema = patchSchema.extend({ actuality: actualitySchema.nullable().optional() });
export const graphSemanticCommandSchema = z
  .object({
    operationId: id,
    context: graphContextSchema,
    expectedSemanticRevision: revision,
    authority: authoritySchema,
    delta: z.discriminatedUnion('op', [
      z
        .object({
          op: z.literal('add-edge'),
          edge: relationshipEdgeSchema.extend({ actuality: actualitySchema }).strict(),
        })
        .strict(),
      z.object({ op: z.literal('update-edge'), edgeId: id, patch: patchSchema }).strict(),
      z.object({ op: z.literal('remove-edge'), edgeId: id }).strict(),
    ]),
  })
  .strict();
export const graphLockCommandSchema = z
  .object({
    operationId: id,
    context: graphContextSchema,
    expectedSemanticRevision: revision,
    authority: authoritySchema,
    delta: graphLockDeltaSchema,
  })
  .strict();
export type GraphLockCommand = z.infer<typeof graphLockCommandSchema>;

export const graphUndoCommandSchema = z
  .object({
    operationId: id,
    projectId: id,
    originalOperationId: id,
    expectedSemanticRevision: revision,
    authority: authoritySchema,
    undoToken: id,
  })
  .strict();
export const cardRelationCommandSchema = z
  .object({
    surface: z.literal('card-relations'),
    operationId: id,
    context: graphContextSchema,
    expectedSemanticRevision: revision,
    authority: z.object({ kind: z.literal('user'), actionId: id }).strict(),
    delta: z.discriminatedUnion('op', [
      z
        .object({
          op: z.literal('add-relation'),
          edgeId: id,
          fromCardId: id,
          toCardId: id,
          relation: patchSchema.extend({ relationType: relationshipEdgeSchema.shape.relationType }),
        })
        .strict(),
      z.object({ op: z.literal('update-relation'), edgeId: id, patch: patchSchema }).strict(),
      z.object({ op: z.literal('remove-relation'), edgeId: id }).strict(),
    ]),
  })
  .strict();
export const cardRelationUndoCommandSchema = graphUndoCommandSchema.extend({
  surface: z.literal('card-relations'),
  authority: z.object({ kind: z.literal('user'), actionId: id }).strict(),
});
const point = z
  .object({ x: z.number().finite(), y: z.number().finite(), pinned: z.boolean().optional() })
  .strict();
const viewport = z
  .object({ x: z.number().finite(), y: z.number().finite(), zoom: z.number().positive().finite() })
  .strict();
const setDelta = z.object({ add: z.array(id), remove: z.array(id) }).strict();
export const graphLayoutCommandSchema = z
  .object({
    operationId: id,
    projectId: id,
    expectedLayoutRevision: revision,
    delta: z
      .object({
        positions: z.record(id, point).optional(),
        collapsedNodeIds: setDelta.optional(),
        hiddenNodeIds: setDelta.optional(),
        viewport: viewport.optional(),
      })
      .strict(),
  })
  .strict();
export const graphCharacterAdmissionSchema = z
  .object({
    operationId: id,
    context: graphContextSchema,
    expectedSemanticRevision: revision,
    authority: z.object({ kind: z.literal('user'), actionId: id }).strict(),
    assetCardIds: z.array(id).min(1).max(8),
  })
  .strict();
const layoutSchema = z
  .object({
    version: z.literal(1),
    projectId: id,
    revision,
    positions: z.record(id, point),
    collapsedNodeIds: z.array(id),
    hiddenNodeIds: z.array(id),
    viewport,
  })
  .strict();
const resultBase = { projectId: id, operationId: id };
export const writeResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      ...resultBase,
      status: z.literal('applied'),
      semanticRevision: revision,
      undoToken: id.optional(),
    })
    .strict(),
  z
    .object({
      ...resultBase,
      status: z.literal('conflict'),
      semanticRevision: revision,
      message: z.string(),
    })
    .strict(),
  z
    .object({ ...resultBase, status: z.enum(['rejected', 'unknown']), message: z.string() })
    .strict(),
]);
export const layoutResultSchema = z.discriminatedUnion('status', [
  z.object({ ...resultBase, status: z.literal('saved'), layoutRevision: revision }).strict(),
  z
    .object({
      ...resultBase,
      status: z.literal('conflict'),
      layoutRevision: revision,
      message: z.string(),
    })
    .strict(),
  z.object({ ...resultBase, status: z.enum(['error', 'unknown']), message: z.string() }).strict(),
]);
// Removed edges are restored at their original index; updates restore only the touched fields.
const inverseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('remove-added'), edge: relationshipEdgeSchema }).strict(),
  z
    .object({ kind: z.literal('restore-removed'), edge: relationshipEdgeSchema, index: revision })
    .strict(),
  z
    .object({
      kind: z.literal('fields'),
      edgeId: id,
      before: restorePatchSchema,
      after: restorePatchSchema,
    })
    .strict(),
  z
    .object({ kind: z.literal('node-lock'), nodeId: id, before: z.boolean(), after: z.boolean() })
    .strict(),
  z
    .object({ kind: z.literal('edge-lock'), edgeId: id, before: z.boolean(), after: z.boolean() })
    .strict(),
]);
export type GraphInverse = z.infer<typeof inverseSchema>;
const receiptSchema = z
  .object({
    version: z.literal(1),
    kind: z.enum(['semantic', 'layout']),
    requestHash: id,
    request: z.union([
      graphSemanticCommandSchema,
      graphLockCommandSchema,
      graphUndoCommandSchema,
      graphLayoutCommandSchema,
      graphCharacterAdmissionSchema,
      cardRelationCommandSchema,
      cardRelationUndoCommandSchema,
    ]),
    result: z.union([writeResultSchema, layoutResultSchema]),
    inverse: inverseSchema.optional(),
  })
  .strict();
export type NativeGraphReceipt = z.infer<typeof receiptSchema>;
export type NativeGraphRequest =
  | GraphMutationRequest
  | GraphLockCommand
  | GraphLayoutCommand
  | GraphCharacterAdmissionCommand
  | CardRelationMutationRequest;
export type GraphCommandKind = 'semantic' | 'layout';
export const CHARACTER_GRAPH_TOOLS = {
  apply: 'relationship_graph_apply',
  undo: 'relationship_graph_undo',
  layout: 'relationship_graph_layout',
} as const;

/** Required main-only integration with the existing native author/operation owner.
 * No default grant, write dispatcher, original reader or read-context issuer exists here.
 * run must use the native occurrence wrapper; its return value is never accepted as a receipt.
 */
export interface NativeCharacterGraphOwner {
  readonly signal?: AbortSignal;
  assertCurrent(): Promise<void>;
  resolveContext(projectId: string): Promise<GraphContext>;
  /** Actual current author action/execution qualification; renderer authority is only a locator. */
  inspectAuthority(
    request: GraphMutationRequest | GraphLockCommand | CardRelationMutationRequest,
  ): Promise<GraphAuthority>;
  run(
    toolId: string,
    request: NativeGraphRequest,
    effect: () => Promise<unknown>,
  ): Promise<unknown>;
  /** Qualify the actual original action/tool in this readonly native snapshot, including actor/work. */
  qualifyOriginalInTx(
    tx: BetterSqliteTransactionContext,
    producer: NativeToolProducer,
  ): GraphAuthority;
  /** Must check the original admission too: no occurrence alone never proves not-found. */
  assertNotStartedInTx(
    tx: BetterSqliteTransactionContext,
    projectId: string,
    operationId: string,
    kind: GraphCommandKind,
  ): void;
}

class GraphCommandError extends Error {}
function requireGraph(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new GraphCommandError(`character-graph:${reason}`);
}
const projectOf = (request: NativeGraphRequest) =>
  'context' in request ? request.context.projectId : request.projectId;
const toolOf = (request: NativeGraphRequest) =>
  'expectedLayoutRevision' in request
    ? CHARACTER_GRAPH_TOOLS.layout
    : 'originalOperationId' in request
      ? CHARACTER_GRAPH_TOOLS.undo
      : CHARACTER_GRAPH_TOOLS.apply;

/** Registered original document only; no quarantine/bootstrap or renderer path authority. */
export function readCharacterGraphWriteState(projectId: string, readonly = false) {
  const registered = getProjectById(projectId);
  requireGraph(
    registered?.path && !registered.deletedAt && !registered.identityBackfillPending,
    'registered-project-unavailable',
  );
  const projectPath = registered.path;
  assertSafePath(projectPath);
  const identity = resolveProjectWorkIdentity(projectPath);
  requireGraph(
    identity.ok && identity.identity.registryId === projectId,
    'registered-work-unavailable',
  );
  const { raw, document } = readCharacterGraphProjectDoc(projectPath, readonly);
  requireGraph(document.meta.id === identity.identity.workId, 'registered-work-changed');
  const graph = document.relationship_graph ?? relationshipGraphSchema.parse({});
  const uniq = (items: ReadonlyArray<{ id: string }>) =>
    new Set(items.map((x) => x.id)).size === items.length;
  requireGraph(uniq(graph.edges), 'ambiguous-edge-id');
  requireGraph(uniq(graph.nodes), 'ambiguous-node-id');
  return {
    projectId,
    projectPath,
    raw,
    document,
    graph,
    semanticRevision: document.field_metadata?.relationship_graph?.version ?? 0,
  };
}
export type CharacterGraphWriteState = ReturnType<typeof readCharacterGraphWriteState>;
function assertLockedState(
  state: CharacterGraphWriteState,
  edge: RelationshipGraph['edges'][number],
  allCardTypes = false,
  isRemoveEdge = false,
  authorityKind: GraphAuthority['kind'] = 'user',
): void {
  assertGraphEdgeLockState(state, edge, requireGraph, allCardTypes, isRemoveEdge, authorityKind);
}
function assertActualitySupported(value: unknown): void {
  if (value && typeof value === 'object' && Object.hasOwn(value, 'actuality')) {
    requireGraph('actuality' in relationshipEdgeSchema.shape, 'actuality-schema-unavailable');
  }
}
function patchedEdge(
  edge: RelationshipGraph['edges'][number],
  patch: z.infer<typeof restorePatchSchema>,
) {
  assertActualitySupported(patch);
  const next = { ...edge };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) Reflect.deleteProperty(next, key);
    else Reflect.set(next, key, structuredClone(value));
  }
  if (patch.relationType !== undefined && patch.relationType !== 'custom')
    delete next.originalRelationType;
  return relationshipEdgeSchema.parse(next);
}
function pickedFields(edge: RelationshipGraph['edges'][number], keys: string[]) {
  return restorePatchSchema.parse(
    Object.fromEntries(keys.map((key) => [key, Reflect.get(edge, key) ?? null])),
  );
}

/** Delta calculation is shared by the real native writer and focused source fixtures.
 * It never accepts a projected collection as the full field, and does not write by itself. */
function planGraphDelta(
  state: CharacterGraphWriteState,
  delta: GraphDelta,
  allCardTypes: boolean,
  authorityKind: GraphAuthority['kind'] = 'user',
): { graph: RelationshipGraph; inverse: GraphInverse } {
  const graph = structuredClone(state.graph);
  if (delta.op === 'add-edge') {
    assertActualitySupported(delta.edge);
    const edge = relationshipEdgeSchema.parse(delta.edge);
    requireGraph(!graph.edges.some((item) => item.id === edge.id), 'edge-already-exists');
    assertLockedState(state, edge, allCardTypes, false, authorityKind);
    graph.edges.push(edge);
    return { graph, inverse: { kind: 'remove-added', edge: structuredClone(edge) } };
  }
  const index = graph.edges.findIndex((edge) => edge.id === delta.edgeId);
  requireGraph(index >= 0, 'edge-missing');
  const edge = graph.edges[index];
  if (delta.op === 'remove-edge') {
    assertLockedState(state, edge, allCardTypes, true, authorityKind);
    graph.edges.splice(index, 1);
    return { graph, inverse: { kind: 'restore-removed', edge: structuredClone(edge), index } };
  }
  assertLockedState(state, edge, allCardTypes, false, authorityKind);
  const keys = Object.keys(delta.patch);
  requireGraph(keys.length > 0, 'empty-patch');
  const next = patchedEdge(edge, delta.patch);
  if (
    next.originalRelationType !== edge.originalRelationType &&
    !keys.includes('originalRelationType')
  )
    keys.push('originalRelationType');
  assertLockedState(state, next, allCardTypes, false, authorityKind);
  graph.edges[index] = next;
  return {
    graph,
    inverse: {
      kind: 'fields',
      edgeId: edge.id,
      before: pickedFields(edge, keys),
      after: pickedFields(next, keys),
    },
  };
}

export function planCharacterGraphDelta(
  state: CharacterGraphWriteState,
  delta: GraphDelta,
  authorityKind: GraphAuthority['kind'] = 'user',
) {
  return planGraphDelta(state, delta, false, authorityKind);
}

/** Author-only node/edge lock toggle; AI authorities are unconditionally refused. */
export function planCharacterGraphLockDelta(
  state: CharacterGraphWriteState,
  delta: GraphLockDelta,
  authority: GraphAuthority,
): { graph: RelationshipGraph; inverse: GraphInverse } {
  return planGraphLockDeltaCore(state, delta, authority, requireGraph);
}

/** Card IDs resolve only through persistent graph node mappings. New mappings
 * are authored in the same relationship_graph write, never guessed on reads. */
export function planCardRelationDelta(
  state: CharacterGraphWriteState,
  input: CardRelationCommand['delta'],
  authorityKind: GraphAuthority['kind'] = 'user',
) {
  requireGraph(state.document.narrative_domain?.version === 1, 'domain-upgrade-required');
  if (input.op !== 'add-relation')
    return planGraphDelta(
      state,
      input.op === 'remove-relation'
        ? { op: 'remove-edge', edgeId: input.edgeId }
        : { op: 'update-edge', edgeId: input.edgeId, patch: input.patch },
      true,
      authorityKind,
    );
  const isUser = authorityKind === 'user';
  const graph = structuredClone(state.graph);
  const resolve = (cardId: string) => {
    const cards = (state.document.asset_cards ?? []).filter((card) => card.id === cardId);
    requireGraph(
      cards.length === 1 && cards[0].status !== 'deprecated',
      'endpoint-card-unavailable',
    );
    if (!isUser) {
      requireGraph(
        !isFullCardLocked(cards[0]) && !state.document.field_metadata?.asset_cards?.locked,
        'endpoint-locked',
      );
    }
    const nodes = graph.nodes.filter((node) => node.assetCardId === cardId);
    requireGraph(nodes.length <= 1, 'endpoint-node-mapping-ambiguous');
    if (nodes[0]) {
      requireGraph(nodes[0].type === cards[0].type, 'endpoint-card-unavailable');
      if (!isUser) requireGraph(!nodes[0].locked, 'endpoint-locked');
      return nodes[0].id;
    }
    const node = relationshipNodeSchema.parse({
      id: randomUUID(),
      assetCardId: cardId,
      label: cards[0].name,
      type: cards[0].type,
      locked: false,
    });
    graph.nodes.push(node);
    return node.id;
  };
  const from = resolve(input.fromCardId),
    to = resolve(input.toCardId);
  const edge = relationshipEdgeSchema.parse({
    id: input.edgeId,
    from,
    to,
    relationType: input.relation.relationType,
    sourceRefs: [],
    actuality: 'unknown',
    direction: 'unknown',
    assertionKind: 'unknown',
  });
  const proposed = patchedEdge(edge, input.relation);
  return planGraphDelta(
    { ...state, graph },
    { op: 'add-edge', edge: { ...proposed, actuality: proposed.actuality ?? 'unknown' } },
    true,
    authorityKind,
  );
}

/** Explicit author action. IDs are allocated only here, never inferred in a read. */
export function planCharacterGraphCharacterAdmission(
  state: CharacterGraphWriteState,
  input: GraphCharacterAdmissionCommand,
): RelationshipGraph {
  const command = graphCharacterAdmissionSchema.parse(input);
  requireGraph(
    new Set(command.assetCardIds).size === command.assetCardIds.length,
    'duplicate-character-admission',
  );
  requireGraph(!state.document.field_metadata?.relationship_graph?.locked, 'field-locked');
  const graph = structuredClone(state.graph);
  let added = false;
  for (const cardId of command.assetCardIds) {
    const cards = (state.document.asset_cards ?? []).filter((card) => card.id === cardId);
    requireGraph(
      cards.length === 1 && cards[0].type === 'character' && cards[0].status !== 'deprecated',
      'endpoint-card-unavailable',
    );
    const card = cards[0];
    const existing = graph.nodes.filter((node) => node.assetCardId === cardId);
    requireGraph(existing.length <= 1, 'character-node-mapping-ambiguous');
    if (existing.length) {
      requireGraph(existing[0].type === 'character', 'endpoint-card-unavailable');
    } else {
      graph.nodes.push(
        relationshipNodeSchema.parse({
          id: randomUUID(),
          assetCardId: card.id,
          label: card.name,
          type: card.type,
          locked: false,
        }),
      );
      added = true;
    }
  }
  requireGraph(added, 'character-nodes-already-admitted');
  return graph;
}

function planGraphInverse(
  state: CharacterGraphWriteState,
  input: GraphInverse,
  allCardTypes: boolean,
  authorityKind: GraphAuthority['kind'] = 'user',
): RelationshipGraph {
  const inverse = inverseSchema.parse(input);
  if (inverse.kind === 'node-lock' || inverse.kind === 'edge-lock') {
    return applyGraphLockInverseCore(state, inverse, authorityKind, requireGraph);
  }
  const graph = structuredClone(state.graph);
  if (inverse.kind === 'restore-removed') {
    requireGraph(
      !graph.edges.some((edge) => edge.id === inverse.edge.id),
      'undo-edge-already-exists',
    );
    assertLockedState(state, inverse.edge, allCardTypes, false, authorityKind);
    graph.edges.splice(Math.min(inverse.index, graph.edges.length), 0, inverse.edge);
  } else {
    const index = graph.edges.findIndex(
      (edge) => edge.id === (inverse.kind === 'fields' ? inverse.edgeId : inverse.edge.id),
    );
    requireGraph(index >= 0, 'undo-edge-missing');
    const edge = graph.edges[index];
    assertLockedState(state, edge, allCardTypes, inverse.kind === 'remove-added', authorityKind);
    if (inverse.kind === 'remove-added') {
      requireGraph(canonical(edge) === canonical(inverse.edge), 'undo-target-changed');
      graph.edges.splice(index, 1);
    } else {
      requireGraph(
        canonical(pickedFields(edge, Object.keys(inverse.after))) === canonical(inverse.after),
        'undo-fields-changed',
      );
      const restored = patchedEdge(edge, inverse.before);
      assertLockedState(state, restored, allCardTypes, false, authorityKind);
      graph.edges[index] = restored;
    }
  }
  return graph;
}
export function planCharacterGraphInverse(
  state: CharacterGraphWriteState,
  input: GraphInverse,
  authorityKind: GraphAuthority['kind'] = 'user',
): RelationshipGraph {
  return planGraphInverse(state, input, false, authorityKind);
}

export function readCharacterGraphLayout(
  state: Pick<CharacterGraphWriteState, 'projectId' | 'graph'>,
): GraphLayout {
  const stored = state.graph.layout?.characterGraph;
  const layout =
    stored === undefined ? createDefaultGraphLayout(state.projectId) : layoutSchema.parse(stored);
  requireGraph(layout.projectId === state.projectId, 'layout-project-mismatch');
  return layout;
}
export function planCharacterGraphLayout(
  state: CharacterGraphWriteState,
  input: GraphLayoutCommand,
): GraphLayout {
  const command = graphLayoutCommandSchema.parse(input),
    current = readCharacterGraphLayout(state);
  requireGraph(command.projectId === state.projectId, 'layout-project-mismatch');
  requireGraph(current.revision === command.expectedLayoutRevision, 'layout-revision-conflict');
  // Layout keys also include qualified history/belief subject IDs and nodes hidden
  // from today's authored graph. They are inert display data, never fact/path grants.
  const merge = (
    before: readonly string[],
    delta?: { add: readonly string[]; remove: readonly string[] },
  ) => {
    if (!delta) return [...before];
    requireGraph(!delta.add.some((nodeId) => delta.remove.includes(nodeId)), 'layout-set-overlap');
    return [
      ...new Set([...before.filter((nodeId) => !delta.remove.includes(nodeId)), ...delta.add]),
    ];
  };
  return layoutSchema.parse({
    ...current,
    revision: current.revision + 1,
    positions: { ...current.positions, ...command.delta.positions },
    collapsedNodeIds: merge(current.collapsedNodeIds, command.delta.collapsedNodeIds),
    hiddenNodeIds: merge(current.hiddenNodeIds, command.delta.hiddenNodeIds),
    viewport: command.delta.viewport ?? current.viewport,
  });
}

type OccurrenceRow = {
  occurrence_key: string;
  tool_id: string;
  params_hash: string;
  manifest_revision: string;
  status: string;
  authority_json: string;
  result_json: string | null;
  evidence_json: string | null;
};

function qualifyOccurrenceProducer(
  owner: NativeCharacterGraphOwner,
  tx: BetterSqliteTransactionContext,
  state: Pick<CharacterGraphWriteState, 'projectPath'>,
  row: OccurrenceRow,
) {
  const authority = z
    .object({ revisions: z.record(z.string(), z.string()) })
    .passthrough()
    .parse(JSON.parse(row.authority_json));
  const producer = parseNativeToolProducer(authority.revisions[NATIVE_TOOL_PRODUCER_REVISION]);
  requireGraph(
    normalizeProjectKey(producer.operation.projectPath) ===
      normalizeProjectKey(state.projectPath) &&
      row.occurrence_key === `${nativeToolSessionId(producer)}:leaf` &&
      producer.toolId === row.tool_id &&
      producer.paramsHash === row.params_hash &&
      producer.manifestRevision === row.manifest_revision &&
      producer.paramsHash === nativeSourceHash(producer.params),
    'receipt-producer-mismatch',
  );
  return { producer, authority: owner.qualifyOriginalInTx(tx, producer) };
}

/** Existing native occurrence is the sole receipt store; an unqualified/missing original
 * never becomes an applied receipt or a definitive not-found. */
export function readNativeCharacterGraphReceipt(
  owner: NativeCharacterGraphOwner,
  projectId: string,
  operationId: string,
  kind: GraphCommandKind,
): NativeGraphReceipt | { status: 'not-found' | 'unknown' } {
  const state = readCharacterGraphIdentityState(projectId, resolveProjectWorkIdentity);
  return withNativeReadonlySnapshot(state.projectPath, (tx) => {
    const tools =
      kind === 'layout'
        ? [CHARACTER_GRAPH_TOOLS.layout]
        : [CHARACTER_GRAPH_TOOLS.apply, CHARACTER_GRAPH_TOOLS.undo];
    const rows = tx.allSync<OccurrenceRow>(
      `SELECT occurrence_key,tool_id,params_hash,manifest_revision,status,authority_json,result_json,evidence_json
      FROM closure_pi_occurrences WHERE origin='native-operation-tool' AND tool_id IN (${tools.map(() => '?').join(',')})
      AND json_extract(authority_json,'$.revisions."closure.native-tool-producer"') IS NOT NULL
      AND json_extract(json_extract(authority_json,'$.revisions."closure.native-tool-producer"'),'$.params.operationId')=? LIMIT 2`,
      ...tools,
      operationId,
    );
    if (!rows.length) {
      owner.assertNotStartedInTx(tx, projectId, operationId, kind);
      return { status: 'not-found' };
    }
    requireGraph(rows.length === 1, 'receipt-operation-ambiguous');
    const row = rows[0];
    const { producer, authority: originalAuthority } = qualifyOccurrenceProducer(
      owner,
      tx,
      state,
      row,
    );
    if (!['confirmed', 'failed-no-effect'].includes(row.status)) return { status: 'unknown' };
    const saved = z
      .object({
        metadata: z
          .object({
            nativeCharacterGraph: receiptSchema,
            nativeLeafDisposition: z.object({ status: z.string() }).passthrough(),
          })
          .passthrough(),
      })
      .passthrough()
      .parse(JSON.parse(row.result_json ?? 'null'));
    const receipt = saved.metadata.nativeCharacterGraph;
    requireGraph(
      receipt.kind === kind &&
        projectOf(receipt.request) === projectId &&
        receipt.request.operationId === operationId &&
        receipt.requestHash === nativeSourceHash(receipt.request) &&
        receipt.requestHash === producer.paramsHash &&
        toolOf(receipt.request) === producer.toolId &&
        originalAuthority.kind !== 'ai-discussion' &&
        (!('authority' in receipt.request) ||
          canonical(receipt.request.authority) === canonical(originalAuthority)) &&
        receipt.result.projectId === projectId &&
        receipt.result.operationId === operationId,
      'receipt-request-mismatch',
    );
    const applied = receipt.result.status === 'applied' || receipt.result.status === 'saved';
    requireGraph(
      saved.metadata.nativeLeafDisposition.status ===
        (applied ? 'confirmed' : 'failed-no-effect') &&
        row.status === (applied ? 'confirmed' : 'failed-no-effect'),
      'receipt-disposition-mismatch',
    );
    if (applied) {
      const evidence = z
        .object({
          kind: z.literal('native-chapter-source-mutation'),
          version: z.literal(1),
          operation: z.unknown(),
          occurrenceKey: z.string(),
          toolId: z.string(),
          paramsHash: z.string(),
          manifestRevision: z.string(),
          mutation: nativeChapterSourceMutationSchema,
        })
        .strict()
        .parse(JSON.parse(row.evidence_json ?? 'null'));
      requireGraph(
        evidence.occurrenceKey === row.occurrence_key &&
          evidence.toolId === producer.toolId &&
          evidence.paramsHash === producer.paramsHash &&
          evidence.manifestRevision === producer.manifestRevision &&
          nativeSourceHash(evidence.operation) === nativeSourceHash(producer.operation),
        'receipt-effect-mismatch',
      );
      const field = evidence.mutation.targets.find(
        (target) => target.kind === 'creative-field' && target.field === 'relationship_graph',
      );
      requireGraph(
        field?.kind === 'creative-field' &&
          evidence.mutation.targets.some((target) => target.kind === 'project-document'),
        'receipt-source-proof-missing',
      );
      if (receipt.result.status === 'applied')
        requireGraph(
          field.after.fieldVersion === receipt.result.semanticRevision &&
            field.after.fieldVersion === field.before.fieldVersion + 1,
          'receipt-revision-mismatch',
        );
      if (receipt.result.status === 'saved')
        requireGraph(
          field.after.fieldVersion === field.before.fieldVersion,
          'layout-receipt-semantic-change',
        );
    }
    return receipt;
  });
}

function assertSameState(before: CharacterGraphWriteState): void {
  const current = readCharacterGraphWriteState(before.projectId);
  requireGraph(
    normalizeProjectKey(current.projectPath) === normalizeProjectKey(before.projectPath) &&
      canonical(current.raw.source) === canonical(before.raw.source),
    'source-changed',
  );
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Synchronously refresh the derived `closure_relation` index while still holding `withProjectLock`
 * so an immediate post-save graph query never hits a stale watcher basis (`relation-source-file-changed`). */
function syncRelationGraphIndexAfterCommit(graph: RelationshipGraph, projectId: string): void {
  try {
    reindexRelationGraph(graph, projectId);
  } catch (error) {
    getLogger().warn(
      { err: message(error), projectId },
      'character-graph: synchronous relation index sync failed after commit',
    );
  }
}

/** Runs only INSIDE the existing native operation callback. No request flag can issue that context. */
export async function executeCharacterGraphCommand(
  owner: NativeCharacterGraphOwner,
  input: NativeGraphRequest,
) {
  const request =
    'surface' in input
      ? 'originalOperationId' in input
        ? cardRelationUndoCommandSchema.parse(input)
        : cardRelationCommandSchema.parse(input)
      : 'assetCardIds' in input
        ? graphCharacterAdmissionSchema.parse(input)
        : 'expectedLayoutRevision' in input
          ? graphLayoutCommandSchema.parse(input)
          : 'originalOperationId' in input
            ? graphUndoCommandSchema.parse(input)
            : 'delta' in input &&
                (input.delta.op === 'set-node-lock' || input.delta.op === 'set-edge-lock')
              ? graphLockCommandSchema.parse(input)
              : graphSemanticCommandSchema.parse(input);
  const projectId = projectOf(request),
    kind = 'expectedLayoutRevision' in request ? 'layout' : 'semantic';
  let writing = false;
  const failure = (error: unknown): GraphWriteResult | GraphLayoutResult => ({
    status: writing ? 'unknown' : kind === 'layout' ? 'error' : 'rejected',
    projectId,
    operationId: request.operationId,
    message: message(error),
  });
  let inverse: GraphInverse | undefined;
  let result: GraphWriteResult | GraphLayoutResult;
  let mutation: z.infer<typeof nativeChapterSourceMutationSchema> | undefined;
  try {
    const initial = readCharacterGraphWriteState(projectId);
    result = await withProjectLock(
      initial.projectPath,
      async (): Promise<GraphWriteResult | GraphLayoutResult> => {
        owner.signal?.throwIfAborted();
        await owner.assertCurrent();
        const sync = await import('../sync');
        const native = await assertNativeChapterSourceCurrent(initial.projectPath);
        requireGraph(
          native && native === currentNativeToolOccurrence(),
          'native-occurrence-unavailable',
        );
        requireGraph(
          native.toolId === toolOf(request) && native.paramsHash === nativeSourceHash(request),
          'native-command-mismatch',
        );
        const authority = withNativeReadonlySnapshot(initial.projectPath, (tx) => {
          const row = tx.getSync<OccurrenceRow>(
            'SELECT occurrence_key,tool_id,params_hash,manifest_revision,status,authority_json,result_json,evidence_json FROM closure_pi_occurrences WHERE occurrence_key=?',
            native.occurrenceKey,
          );
          requireGraph(row && row.status === 'dispatching', 'native-dispatch-unavailable');
          const qualified = qualifyOccurrenceProducer(owner, tx, initial, row);
          requireGraph(
            nativeSourceHash(qualified.producer.operation) === nativeSourceHash(native.operation),
            'native-original-mismatch',
          );
          return qualified.authority;
        });
        requireGraph(authority.kind !== 'ai-discussion', 'discussion-readonly');
        if ('authority' in request)
          requireGraph(
            canonical(authority) === canonical(request.authority),
            'authority-locator-mismatch',
          );
        const context = await owner.resolveContext(projectId);
        requireGraph(context.projectId === projectId, 'context-project-mismatch');
        await owner.assertCurrent();
        await native.assertCurrent();
        owner.signal?.throwIfAborted();
        const state = readCharacterGraphWriteState(projectId);
        requireGraph(
          normalizeProjectKey(state.projectPath) === normalizeProjectKey(initial.projectPath),
          'registration-changed',
        );
        const base = { projectId, operationId: request.operationId };
        if ('expectedLayoutRevision' in request) {
          const current = readCharacterGraphLayout(state);
          if (current.revision !== request.expectedLayoutRevision)
            return {
              ...base,
              status: 'conflict',
              layoutRevision: current.revision,
              message: 'Layout revision changed',
            };
          const layout = planCharacterGraphLayout(state, request);
          const document = structuredClone(state.document);
          document.relationship_graph = {
            ...state.graph,
            layout: { ...state.graph.layout, characterGraph: layout },
          };
          document.meta.version += 1;
          document.meta.updated_at = new Date().toISOString();
          const prepared = sync.prepareProjectSave(state.projectPath, document);
          requireGraph(prepared.byteLength <= BYTE_LIMIT, 'project-byte-limit');
          assertSameState(state);
          native.markEffectStarted();
          writing = true;
          prepared.commit();
          const after = readCharacterGraphWriteState(projectId);
          requireGraph(
            after.semanticRevision === state.semanticRevision &&
              canonical(after.document.field_metadata) === canonical(state.document.field_metadata),
            'layout-semantic-revision-changed',
          );
          mutation = nativeChapterSourceMutationSchema.parse({
            version: 1,
            targets: [
              {
                kind: 'creative-field',
                field: 'relationship_graph',
                before: observeNativeChapterCreativeSource(state.raw.doc, 'relationship_graph'),
                after: observeNativeChapterCreativeSource(after.raw.doc, 'relationship_graph'),
              },
              { kind: 'project-document', before: state.raw.source, after: after.raw.source },
            ],
          });
          await native.recordSourceMutation(mutation);
          syncRelationGraphIndexAfterCommit(after.graph, projectId);
          return { ...base, status: 'saved', layoutRevision: layout.revision };
        }
        requireGraph(context.mode === 'authored', 'authored-context-unavailable');
        if (state.semanticRevision !== request.expectedSemanticRevision)
          return {
            ...base,
            status: 'conflict',
            semanticRevision: state.semanticRevision,
            message: 'Semantic field revision changed',
          };
        if ('context' in request)
          requireGraph(canonical(context) === canonical(request.context), 'context-changed');
        requireGraph(
          context.semanticRevision === state.semanticRevision,
          'producer-semantic-revision-mismatch',
        );
        let graph: RelationshipGraph;
        if ('assetCardIds' in request) {
          graph = planCharacterGraphCharacterAdmission(state, request);
        } else if ('originalOperationId' in request) {
          const original = readNativeCharacterGraphReceipt(
            owner,
            projectId,
            request.originalOperationId,
            'semantic',
          );
          requireGraph(
            'result' in original &&
              original.result.status === 'applied' &&
              original.result.undoToken === request.undoToken &&
              original.inverse &&
              'context' in original.request,
            'undo-original-unavailable',
          );
          requireGraph(
            'surface' in request === 'surface' in original.request,
            'undo-surface-mismatch',
          );
          graph = planGraphInverse(state, original.inverse, 'surface' in request, authority.kind);
        } else if ('surface' in request) {
          ({ graph, inverse } = planCardRelationDelta(state, request.delta, authority.kind));
        } else if (request.delta.op === 'set-node-lock' || request.delta.op === 'set-edge-lock') {
          ({ graph, inverse } = planCharacterGraphLockDelta(state, request.delta, authority));
        } else {
          ({ graph, inverse } = planCharacterGraphDelta(state, request.delta, authority.kind));
        }
        assertSameState(state);
        const editOpts = {
          source: (authority.kind === 'user' ? 'user' : 'agent') as 'user' | 'agent',
          reason: 'Character graph command',
        };
        // Preflight domain/lock/schema/save before markEffectStarted so rejections settle failed-no-effect.
        const prepared =
          'prepareOnFieldEdited' in sync && typeof sync.prepareOnFieldEdited === 'function'
            ? sync.prepareOnFieldEdited(state.projectPath, 'relationship_graph', graph, editOpts)
            : undefined;
        native.markEffectStarted();

        writing = true;
        if (prepared) prepared.commit();
        else sync.onFieldEdited(state.projectPath, 'relationship_graph', graph, editOpts);
        const after = readCharacterGraphWriteState(projectId);
        requireGraph(
          after.semanticRevision === state.semanticRevision + 1,
          'field-revision-unproved',
        );
        mutation = nativeChapterCreativeMutations(
          'relationship_graph',
          state.raw.doc,
          after.raw.doc,
          { before: state.raw, after: after.raw },
        );
        await native.recordSourceMutation(mutation);
        syncRelationGraphIndexAfterCommit(after.graph, projectId);
        return {
          ...base,
          status: 'applied',
          semanticRevision: after.semanticRevision,
          ...(inverse ? { undoToken: randomUUID() } : {}),
        };
      },
    );
  } catch (error) {
    result = failure(error);
  }
  const receipt: NativeGraphReceipt = receiptSchema.parse({
    version: 1,
    kind,
    requestHash: nativeSourceHash(request),
    request,
    result,
    ...(result.status === 'applied' && inverse ? { inverse } : {}),
  });
  const native = currentNativeToolOccurrence();
  const evidence =
    mutation && native
      ? {
          kind: 'native-chapter-source-mutation',
          version: 1,
          operation: native.operation,
          occurrenceKey: native.occurrenceKey,
          toolId: native.toolId,
          paramsHash: native.paramsHash,
          manifestRevision: native.manifestRevision,
          mutation,
        }
      : undefined;
  return {
    metadata: {
      nativeCharacterGraph: receipt,
      ...(mutation ? { nativeChapterSourceMutation: mutation } : {}),
      nativeLeafDisposition:
        result.status === 'applied' || result.status === 'saved'
          ? { status: 'confirmed', evidence }
          : { status: writing ? 'unknown' : 'failed-no-effect' },
    },
  };
}

/** The same actual native owner and receipt path, exposed through a separate
 * author-card surface. No renderer flags can widen a character command. */
export function createCardRelationsPort(owner: NativeCharacterGraphOwner) {
  const reconcile = async (input: {
    projectId: string;
    operationId: string;
  }): Promise<GraphReconcileResult> => {
    await owner.assertCurrent();
    const saved = readNativeCharacterGraphReceipt(
      owner,
      input.projectId,
      input.operationId,
      'semantic',
    );
    if ('result' in saved) {
      requireGraph(
        'surface' in saved.request && saved.request.surface === 'card-relations',
        'not-card-relation-operation',
      );
      return writeResultSchema.parse(saved.result);
    }
    return saved.status === 'not-found'
      ? { ...input, status: 'not-found' }
      : { ...input, status: 'unknown', message: 'Native card relation operation has not settled' };
  };
  return {
    async read(projectId: string): Promise<CardRelationsReadResult> {
      try {
        await owner.assertCurrent();
        const context = await owner.resolveContext(projectId);
        requireGraph(
          context.mode === 'authored' && context.projectId === projectId,
          'authored-context-unavailable',
        );
        await owner.assertCurrent();
        const state = readCharacterGraphWriteState(projectId, true);
        requireGraph(state.document.narrative_domain?.version === 1, 'domain-upgrade-required');
        requireGraph(
          context.semanticRevision === state.semanticRevision &&
            context.sourceRevision === graphProjectSourceRevision(state.raw.source),
          'context-changed',
        );
        const allowAdult =
          !isShowcaseSandboxTarget({ projectId, projectPath: state.projectPath }) &&
          resolveProjectEffectiveRatingTrack(state.projectPath).allowAdult;
        const filtered = filterCardsAndGraphForRatingTrack({
          projectPath: state.projectPath,
          allowAdult,
          cards: state.document.asset_cards ?? [],
          rawAssetCards: state.raw.doc.asset_cards,
          graph: state.graph,
          rawRelationshipGraph: state.raw.doc.relationship_graph,
        });
        return {
          status: 'ready',
          projectId,
          context,
          graph: filtered.graph ?? state.graph,
          fieldLocked: state.document.field_metadata?.relationship_graph?.locked ?? false,
          cardsLocked: state.document.field_metadata?.asset_cards?.locked ?? false,
          cards: filtered.cards.map(({ id, name, type, status, locked }) => ({
            id,
            name,
            type,
            status,
            locked,
          })),
        };
      } catch (error) {
        return {
          status:
            error instanceof GraphCommandError && message(error).endsWith('context-changed')
              ? 'stale'
              : 'unavailable',
          projectId,
          reason: message(error),
        };
      }
    },
    async apply(input: CardRelationCommand): Promise<GraphWriteResult> {
      const request = cardRelationCommandSchema.parse(input);
      await dispatchNativeGraphRequest(owner, request);
      const result = await reconcile({
        projectId: request.context.projectId,
        operationId: request.operationId,
      });
      return result.status === 'not-found'
        ? { ...result, status: 'unknown', message: 'Native card relation receipt was not written' }
        : result;
    },
    async undo(input: CardRelationUndoCommand): Promise<GraphWriteResult> {
      const request = cardRelationUndoCommandSchema.parse(input);
      await dispatchNativeGraphRequest(owner, request);
      const result = await reconcile(request);
      return result.status === 'not-found'
        ? {
            projectId: request.projectId,
            operationId: request.operationId,
            status: 'unknown',
            message: 'Native card relation receipt was not written',
          }
        : result;
    },
    reconcile,
  };
}

/** Callable adapter for GraphCommandController. Production registration still requires the real native owner. */
async function dispatchNativeGraphRequest(
  owner: NativeCharacterGraphOwner,
  request: NativeGraphRequest,
): Promise<void> {
  await owner.assertCurrent();
  const projectId = projectOf(request),
    kind = 'expectedLayoutRevision' in request ? 'layout' : 'semantic';
  const existing = readNativeCharacterGraphReceipt(owner, projectId, request.operationId, kind);
  if ('result' in existing) {
    requireGraph(existing.requestHash === nativeSourceHash(request), 'operation-id-conflict');
    return;
  }
  requireGraph(existing.status === 'not-found', 'operation-outcome-unknown');
  await owner.run(toolOf(request), request, () => executeCharacterGraphCommand(owner, request));
}

export function createCharacterGraphWritePort(owner: NativeCharacterGraphOwner): GraphWritePort {
  const read = (projectId: string, operationId: string, kind: GraphCommandKind) =>
    readNativeCharacterGraphReceipt(owner, projectId, operationId, kind);
  const reconcile = async (input: {
    projectId: string;
    operationId: string;
  }): Promise<GraphReconcileResult> => {
    await owner.assertCurrent();
    const saved = read(input.projectId, input.operationId, 'semantic');
    return 'result' in saved
      ? writeResultSchema.parse(saved.result)
      : saved.status === 'not-found'
        ? { ...input, status: 'not-found' }
        : { ...input, status: 'unknown', message: 'Native graph operation has not settled' };
  };
  const reconcileLayout = async (input: {
    projectId: string;
    operationId: string;
  }): Promise<GraphLayoutReconcileResult> => {
    await owner.assertCurrent();
    const saved = read(input.projectId, input.operationId, 'layout');
    return 'result' in saved
      ? layoutResultSchema.parse(saved.result)
      : saved.status === 'not-found'
        ? { ...input, status: 'not-found' }
        : { ...input, status: 'unknown', message: 'Native graph layout operation has not settled' };
  };
  const dispatch = (request: NativeGraphRequest) => dispatchNativeGraphRequest(owner, request);
  return {
    async inspect(request: GraphMutationRequest | GraphLockCommand): Promise<GraphWriteInspection> {
      await owner.assertCurrent();
      const projectId = projectOf(request),
        state = readCharacterGraphWriteState(projectId, true);
      const context = await owner.resolveContext(projectId);
      let reason: string | undefined;
      let authorized = false;
      try {
        const authority = await owner.inspectAuthority(request);
        authorized =
          authority.kind !== 'ai-discussion' &&
          canonical(authority) === canonical(request.authority);
        requireGraph(
          context.mode === 'authored' && context.projectId === projectId,
          'authored-context-unavailable',
        );
        if ('context' in request) {
          requireGraph(canonical(context) === canonical(request.context), 'context-changed');
          if (request.delta.op === 'set-node-lock' || request.delta.op === 'set-edge-lock') {
            planCharacterGraphLockDelta(state, request.delta, authority);
          } else {
            planCharacterGraphDelta(state, request.delta, authority.kind);
          }
        }
      } catch (error) {
        reason = message(error);
      }
      return {
        projectId,
        semanticRevision: state.semanticRevision,
        fieldLocked: state.document.field_metadata?.relationship_graph?.locked ?? false,
        blockedByLock: !!reason?.includes('locked') || !!reason?.includes('lock-mutation'),
        authorized: authorized && !reason,
        targetDomain: context.mode === 'authored' ? 'authored' : context.mode,
        ...(reason ? { reason } : {}),
      };
    },
    async apply(input: GraphSemanticCommand | GraphLockCommand) {
      const request = z.union([graphSemanticCommandSchema, graphLockCommandSchema]).parse(input);
      await dispatch(request);
      const result = await reconcile({
        projectId: request.context.projectId,
        operationId: request.operationId,
      });
      return result.status === 'not-found'
        ? { ...result, status: 'unknown', message: 'Native receipt was not written' }
        : result;
    },
    async undo(input: GraphUndoCommand) {
      const request = graphUndoCommandSchema.parse(input);
      await dispatch(request);
      const result = await reconcile(request);
      return result.status === 'not-found'
        ? {
            projectId: request.projectId,
            operationId: request.operationId,
            status: 'unknown',
            message: 'Native receipt was not written',
          }
        : result;
    },
    async saveLayout(input: GraphLayoutCommand) {
      const request = graphLayoutCommandSchema.parse(input);
      await dispatch(request);
      const result = await reconcileLayout(request);
      return result.status === 'not-found'
        ? {
            projectId: request.projectId,
            operationId: request.operationId,
            status: 'unknown',
            message: 'Native receipt was not written',
          }
        : result;
    },
    reconcile,
    reconcileLayout,
  };
}

/** Shares the original/CAS/source/receipt path; it does not add an inverse engine. */
export function createCharacterGraphCharacterAdmissionPort(owner: NativeCharacterGraphOwner) {
  return {
    async admit(input: GraphCharacterAdmissionCommand): Promise<GraphWriteResult> {
      const request = graphCharacterAdmissionSchema.parse(input),
        projectId = request.context.projectId;
      await dispatchNativeGraphRequest(owner, request);
      const result = await this.reconcile({ projectId, operationId: request.operationId });
      return result.status === 'not-found'
        ? { ...result, status: 'unknown', message: 'Native admission receipt was not written' }
        : result;
    },
    async reconcile(input: {
      projectId: string;
      operationId: string;
    }): Promise<GraphReconcileResult> {
      await owner.assertCurrent();
      const saved = readNativeCharacterGraphReceipt(
        owner,
        input.projectId,
        input.operationId,
        'semantic',
      );
      if ('result' in saved) {
        requireGraph('assetCardIds' in saved.request, 'not-character-admission');
        return writeResultSchema.parse(saved.result);
      }
      return saved.status === 'not-found'
        ? { ...input, status: 'not-found' }
        : { ...input, status: 'unknown', message: 'Native character admission has not settled' };
    },
  };
}
