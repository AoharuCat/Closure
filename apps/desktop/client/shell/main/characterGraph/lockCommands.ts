import { z } from 'zod';
import {
  isAssetCardLocked,
  relationshipEdgeSchema,
  relationshipNodeSchema,
  resolveAssetCardLockScope,
  type AssetCard,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import type { GraphAuthority } from '@closure/shared-contracts/contracts/character-graph';

const id = z.string().min(1).max(256);

export const graphLockDeltaSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set-node-lock'), nodeId: id, locked: z.boolean() }).strict(),
  z.object({ op: z.literal('set-edge-lock'), edgeId: id, locked: z.boolean() }).strict(),
]);
export type GraphLockDelta = z.infer<typeof graphLockDeltaSchema>;

export function isGraphLockRequest(
  request: unknown,
): request is { readonly delta: GraphLockDelta } {
  if (!request || typeof request !== 'object' || !('delta' in request)) return false;
  const delta = (request as { delta?: unknown }).delta;
  if (!delta || typeof delta !== 'object' || !('op' in delta)) return false;
  const op = (delta as { op?: unknown }).op;
  return op === 'set-node-lock' || op === 'set-edge-lock';
}

export interface GraphLockStateLike {
  readonly document: {
    readonly asset_cards?: readonly AssetCard[];
    readonly field_metadata?: {
      readonly relationship_graph?: { readonly locked?: boolean };
      readonly asset_cards?: { readonly locked?: boolean };
    };
  };
  readonly graph: RelationshipGraph;
}

export function isFullCardLocked(
  card: Pick<AssetCard, 'locked' | 'status' | 'lockScope'>,
): boolean {
  return isAssetCardLocked(card) && resolveAssetCardLockScope(card) === 'full_card';
}

export function assertGraphEdgeLockState(
  state: GraphLockStateLike,
  edge: RelationshipGraph['edges'][number],
  requireGraph: (condition: unknown, reason: string) => asserts condition,
  allCardTypes = false,
  isRemoveEdge = false,
  authorityKind: GraphAuthority['kind'] = 'user',
): void {
  const isUser = authorityKind === 'user';
  requireGraph(!state.document.field_metadata?.relationship_graph?.locked, 'field-locked');
  if (!isUser) {
    requireGraph(!edge.locked, 'edge-locked');
  }
  for (const endpoint of [edge.from, edge.to]) {
    const node = state.graph.nodes.find((item) => item.id === endpoint);
    if (isRemoveEdge) {
      if (node && !isUser) {
        requireGraph(!node.locked, 'endpoint-locked');
        const cards = (state.document.asset_cards ?? []).filter(
          (card) => card.id === node.assetCardId,
        );
        if (cards.length === 1 && cards[0].status !== 'deprecated') {
          requireGraph(
            !state.document.field_metadata?.asset_cards?.locked && !isFullCardLocked(cards[0]),
            'endpoint-locked',
          );
        }
      }
      continue;
    }
    requireGraph(node, 'endpoint-missing');
    const cards = (state.document.asset_cards ?? []).filter((card) => card.id === node.assetCardId);
    requireGraph(
      cards.length === 1 &&
        (allCardTypes || cards[0].type === 'character') &&
        cards[0].type === node.type &&
        cards[0].status !== 'deprecated',
      'endpoint-card-unavailable',
    );
    requireGraph(
      state.graph.nodes.filter((item) => item.assetCardId === node.assetCardId).length === 1,
      'endpoint-node-mapping-ambiguous',
    );
    if (!isUser) {
      requireGraph(
        !node.locked &&
          !state.document.field_metadata?.asset_cards?.locked &&
          !isFullCardLocked(cards[0]),
        'endpoint-locked',
      );
    }
  }
  if (edge.perspectiveCardId) {
    const cards = (state.document.asset_cards ?? []).filter(
      (card) => card.id === edge.perspectiveCardId,
    );
    if (isRemoveEdge) {
      if (!isUser && cards.length === 1 && cards[0].status !== 'deprecated') {
        requireGraph(!isFullCardLocked(cards[0]), 'perspective-card-locked');
      }
    } else {
      requireGraph(
        cards.length === 1 && cards[0].status !== 'deprecated',
        'perspective-card-unavailable',
      );
      if (!isUser) {
        requireGraph(!isFullCardLocked(cards[0]), 'perspective-card-locked');
      }
    }
  }
}

export type GraphLockInverse =
  | { kind: 'node-lock'; nodeId: string; before: boolean; after: boolean }
  | { kind: 'edge-lock'; edgeId: string; before: boolean; after: boolean };

export function planGraphLockDeltaCore(
  state: GraphLockStateLike,
  delta: GraphLockDelta,
  authority: GraphAuthority,
  requireGraph: (condition: unknown, reason: string) => asserts condition,
): { graph: RelationshipGraph; inverse: GraphLockInverse } {
  requireGraph(authority.kind === 'user', 'lock-mutation-requires-user');
  requireGraph(!state.document.field_metadata?.relationship_graph?.locked, 'field-locked');
  const graph = structuredClone(state.graph);
  if (delta.op === 'set-node-lock') {
    const index = graph.nodes.findIndex((node) => node.id === delta.nodeId);
    requireGraph(index >= 0, 'endpoint-missing');
    const before = Boolean(graph.nodes[index]!.locked);
    graph.nodes[index] = relationshipNodeSchema.parse({
      ...graph.nodes[index]!,
      locked: delta.locked,
    });
    return {
      graph,
      inverse: { kind: 'node-lock', nodeId: delta.nodeId, before, after: delta.locked },
    };
  }
  const index = graph.edges.findIndex((edge) => edge.id === delta.edgeId);
  requireGraph(index >= 0, 'edge-missing');
  const before = Boolean(graph.edges[index]!.locked);
  graph.edges[index] = relationshipEdgeSchema.parse({
    ...graph.edges[index]!,
    locked: delta.locked,
  });
  return {
    graph,
    inverse: { kind: 'edge-lock', edgeId: delta.edgeId, before, after: delta.locked },
  };
}

export function applyGraphLockInverseCore(
  state: GraphLockStateLike,
  inverse: GraphLockInverse,
  authorityKind: GraphAuthority['kind'],
  requireGraph: (condition: unknown, reason: string) => asserts condition,
): RelationshipGraph {
  requireGraph(authorityKind === 'user', 'lock-mutation-requires-user');
  requireGraph(!state.document.field_metadata?.relationship_graph?.locked, 'field-locked');
  const graph = structuredClone(state.graph);
  if (inverse.kind === 'node-lock') {
    const index = graph.nodes.findIndex((node) => node.id === inverse.nodeId);
    requireGraph(index >= 0, 'undo-node-missing');
    requireGraph(Boolean(graph.nodes[index]!.locked) === inverse.after, 'undo-fields-changed');
    graph.nodes[index] = relationshipNodeSchema.parse({
      ...graph.nodes[index]!,
      locked: inverse.before,
    });
    return graph;
  }
  const index = graph.edges.findIndex((edge) => edge.id === inverse.edgeId);
  requireGraph(index >= 0, 'undo-edge-missing');
  requireGraph(Boolean(graph.edges[index]!.locked) === inverse.after, 'undo-fields-changed');
  graph.edges[index] = relationshipEdgeSchema.parse({
    ...graph.edges[index]!,
    locked: inverse.before,
  });
  return graph;
}
