import { z } from 'zod';
import { preserveTypedLegacyFields } from './legacy-fields';
import { assetCardSchema, type AssetCard } from './creativeFields/assetCardUnionSchema';
import {
  relationshipGraphSchema,
  relationTypeSchema,
  type RelationshipGraph,
} from './creativeFields/relationshipGraph';

export const narrativeDomainVersionSchema = z.object({
  version: z.literal(1),
  cardNodes: z.array(z.object({ cardId: z.string(), nodeId: z.string() })),
  issues: z.array(z.object({ path: z.string(), reason: z.string() })),
});
export type NarrativeDomainVersion = z.infer<typeof narrativeDomainVersionSchema>;
type RecordValue = Record<string, unknown>;
const record = (v: unknown): v is RecordValue =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const pointer = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');

/** Read/write boundary preservation only; does not upgrade cross-field state. */
export function preserveNarrativeLegacyFields<T>(input: T): T {
  if (!record(input)) return input;
  const output: RecordValue = structuredClone(input);
  if (output.narrative_domain !== undefined)
    narrativeDomainVersionSchema.parse(output.narrative_domain);
  if (Array.isArray(output.asset_cards))
    output.asset_cards = output.asset_cards.map((card) =>
      record(card) ? preserveTypedLegacyFields(card, assetCardSchema) : card,
    );
  if (record(output.relationship_graph)) {
    const graph = output.relationship_graph;
    if (Array.isArray(graph.edges))
      graph.edges = graph.edges.map((edge) => {
        if (
          !record(edge) ||
          typeof edge.relationType !== 'string' ||
          relationTypeSchema.safeParse(edge.relationType).success
        )
          return edge;
        return { ...edge, relationType: 'custom', originalRelationType: edge.relationType };
      });
    output.relationship_graph = preserveTypedLegacyFields(graph, relationshipGraphSchema);
  }
  return output as T;
}

/** Explicit project-upgrade preparation. The storage owner validates the full
 * document and atomically publishes this result under the existing project lock. */
export function migrateNarrativeDomainProject<T extends RecordValue>(
  input: T,
): T & { narrative_domain: NarrativeDomainVersion } {
  if (input.narrative_domain !== undefined) {
    narrativeDomainVersionSchema.parse(input.narrative_domain);
    return preserveNarrativeLegacyFields(input) as T & { narrative_domain: NarrativeDomainVersion };
  }
  const next = preserveNarrativeLegacyFields(input);
  const cards = Array.isArray(next.asset_cards)
    ? next.asset_cards.map((card) => assetCardSchema.parse(card))
    : [];
  if (new Set(cards.map((c) => c.id)).size !== cards.length)
    throw new Error('narrative-domain-duplicate-card-id');
  const graph = relationshipGraphSchema.parse(next.relationship_graph ?? {});
  graph.edges = graph.edges.map((edge) => ({
    ...edge,
    actuality: edge.actuality ?? 'unknown',
    direction: edge.direction ?? 'unknown',
    assertionKind: edge.assertionKind ?? 'unknown',
  }));
  const issues: NarrativeDomainVersion['issues'] = [];
  const cardNodes: NarrativeDomainVersion['cardNodes'] = [];
  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  for (const card of cards) {
    const matches = graph.nodes.filter((n) => n.assetCardId === card.id);
    if (
      matches.length > 1 ||
      (matches.length === 1 && graph.nodes.filter((n) => n.id === matches[0]!.id).length !== 1)
    ) {
      issues.push({
        path: `/asset_cards/${pointer(card.id)}`,
        reason: 'ambiguous-card-node-mapping',
      });
      continue;
    }
    let node = matches[0];
    if (!node) {
      const base = `card-node:${card.id}`;
      let id = base,
        suffix = 1;
      while (nodeIds.has(id)) id = `${base}:${suffix++}`;
      node = {
        id,
        assetCardId: card.id,
        label: card.name,
        type: card.type,
        locked: card.locked === true || card.status === 'locked',
      };
      graph.nodes.push(node);
      nodeIds.add(id);
    }
    cardNodes.push({ cardId: card.id, nodeId: node.id });
  }
  const mapping = new Map(cardNodes.map((m) => [m.cardId, m.nodeId]));
  const unresolved = [...(graph.unresolvedRelations ?? [])];
  const edgeIds = new Set(graph.edges.map((e) => e.id));
  const migrated = new Map<string, (typeof graph.edges)[number]>();
  const upgraded = cards.map((card) => {
    for (let index = 0; index < card.relationships.length; index++) {
      const relation = card.relationships[index]!;
      const rawCard = (next.asset_cards as RecordValue[]).find((c) => c.id === card.id)!;
      const rawRelation = (rawCard.relationships as unknown[])[index];
      const path = `/asset_cards/${pointer(card.id)}/relationships/${index}`;
      const from = mapping.get(card.id),
        to = mapping.get(relation.targetId);
      if (!from || !to) {
        unresolved.push({
          path,
          value: structuredClone(rawRelation),
          reason: 'unresolved-or-ambiguous-card-endpoint',
        });
        continue;
      }
      const fingerprint = JSON.stringify([from, to, rawRelation]);
      const prior = migrated.get(fingerprint);
      if (prior) {
        prior.origins!.push({ path, value: structuredClone(rawRelation) });
        continue;
      }
      const base = `card-relation:${card.id}:${index}`;
      let id = base,
        suffix = 1;
      while (edgeIds.has(id)) id = `${base}:${suffix++}`;
      edgeIds.add(id);
      const known = relationTypeSchema.safeParse(relation.relationType);
      const edge: (typeof graph.edges)[number] = {
        id,
        from,
        to,
        relationType: known.success ? known.data : 'custom',
        ...(known.success ? {} : { originalRelationType: relation.relationType }),
        ...(relation.label === undefined ? {} : { label: relation.label }),
        actuality: 'unknown',
        direction: 'unknown',
        assertionKind: 'unknown',
        sourceRefs: [],
        locked: card.locked === true || card.status === 'locked',
        origins: [{ path, value: structuredClone(rawRelation) }],
      };
      graph.edges.push(edge);
      migrated.set(fingerprint, edge);
    }
    // Legacy relations are a read projection of the graph after upgrade, never a second writer.
    return {
      ...card,
      relationships: [],
      identity: card.identity ?? { aliases: [] },
      authorProfile: card.authorProfile ?? { domain: 'unspecified' as const },
    };
  });
  for (const edge of graph.edges) {
    if (
      graph.nodes.filter((n) => n.id === edge.from).length !== 1 ||
      graph.nodes.filter((n) => n.id === edge.to).length !== 1
    )
      issues.push({
        path: `/relationship_graph/edges/${pointer(edge.id)}`,
        reason: 'unresolved-or-ambiguous-node-endpoint',
      });
  }
  if (unresolved.length) graph.unresolvedRelations = unresolved;
  graph.version++;
  return {
    ...next,
    asset_cards: upgraded,
    relationship_graph: graph,
    narrative_domain: { version: 1, cardNodes, issues },
  };
}

/** Compatibility read model. All author relation edits target relationship_graph. */
export function projectCardRelationships(
  cardId: string,
  graph: RelationshipGraph,
): AssetCard['relationships'] {
  const byId = new Map(
    graph.nodes
      .filter((n) => graph.nodes.filter((other) => other.id === n.id).length === 1)
      .map((n) => [n.id, n]),
  );
  return graph.edges.flatMap((edge) => {
    const from = byId.get(edge.from),
      to = byId.get(edge.to);
    const target =
      from?.assetCardId === cardId
        ? to
        : edge.direction === 'symmetric' && to?.assetCardId === cardId
          ? from
          : undefined;
    if (!target) return [];
    return [
      {
        targetId: target.assetCardId,
        relationType: edge.originalRelationType ?? edge.relationType,
        ...(edge.label === undefined ? {} : { label: edge.label }),
      },
    ];
  });
}
