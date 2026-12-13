import {
  asPlainRecord,
  assetCardsSchema,
  isAssetCardLocked,
  isPlainRecord,
  relationshipGraphSchema,
  preserveNarrativeLegacyFields,
  canonical,
  projectDocumentSchema,
  type CreativeFieldKey,
} from '@closure/shared-contracts';

export type PrepareAuthorDomainFieldOptions = {
  /** Card IDs undergoing an explicit full-card replacement (clears omitted optional
   * author fields like `details`/`basics`/`tier` while still enforcing readonly
   * identity/type/legacyFields/lock invariants). Omitted = partial merge preserving
   * unspecified fields on existing cards. */
  replaceAssetCardIds?: readonly string[];
};

/** Metadata preservation and domain locks at the one existing field writer.
 * Host/native authority remains outside this pure preparation; this issues none. */
export function prepareAuthorDomainField(
  project: Pick<
    import('zod').z.infer<typeof projectDocumentSchema>,
    'asset_cards' | 'relationship_graph' | 'field_metadata'
  >,
  field: CreativeFieldKey,
  input: unknown,
  options?: PrepareAuthorDomainFieldOptions,
): unknown {
  const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
  const requireDomain = (condition: unknown, reason: string): void => {
    if (!condition) throw new Error(`project-edit/${reason}`);
  };
  if (field === 'asset_cards') {
    const values = input === undefined ? [] : input;
    if (!Array.isArray(values)) return input; // The field schema reports malformed shapes.
    const previous = project.asset_cards ?? [];
    requireDomain(
      new Set(previous.map((card) => card.id)).size === previous.length,
      'ambiguous-card-id',
    );
    const old = new Map(previous.map((card) => [card.id, card]));
    const replaceIds = options?.replaceAssetCardIds?.length
      ? new Set(options.replaceAssetCardIds)
      : undefined;
    const merged = values.map((value) => {
      if (!isPlainRecord(value)) return value;
      const raw = value,
        before = typeof raw.id === 'string' ? old.get(raw.id) : undefined;
      if (!before) return value;
      if (Object.hasOwn(raw, 'legacyFields') && before.legacyFields !== undefined)
        requireDomain(same(raw.legacyFields, before.legacyFields), 'card-legacyFields-readonly');
      const identity = asPlainRecord(raw.identity);
      if (Object.hasOwn(raw, 'identity') && before.identity)
        requireDomain(
          identity &&
            (!Object.hasOwn(identity, 'subjectId') ||
              before.identity.subjectId === undefined ||
              identity.subjectId === before.identity.subjectId),
          'card-identity-readonly',
        );
      requireDomain(
        raw.type === undefined || raw.type === before.type,
        'card-type-identity-readonly',
      );
      if (replaceIds?.has(before.id)) {
        return {
          ...(before.legacyFields !== undefined ? { legacyFields: before.legacyFields } : {}),
          ...(before.identity !== undefined ? { identity: before.identity } : {}),
          ...(before.authorProfile !== undefined ? { authorProfile: before.authorProfile } : {}),
          type: before.type,
          ...raw,
          ...(identity ? { identity: { ...before.identity, ...identity } } : {}),
        };
      }
      return {
        ...before,
        ...raw,
        ...(identity ? { identity: { ...before.identity, ...identity } } : {}),
      };
    });
    const cards = assetCardsSchema.parse(
      preserveNarrativeLegacyFields({ asset_cards: merged }).asset_cards,
    );
    requireDomain(new Set(cards.map((card) => card.id)).size === cards.length, 'ambiguous-card-id');
    const after = new Map(cards.map((card) => [card.id, card]));
    for (const card of previous)
      if (isAssetCardLocked(card))
        requireDomain(after.has(card.id) && same(card, after.get(card.id)), 'card-locked');
    return input === undefined ? undefined : cards;
  }
  if (field !== 'relationship_graph') return input;
  const next = relationshipGraphSchema.parse(
    preserveNarrativeLegacyFields({ relationship_graph: input ?? {} }).relationship_graph,
  );
  const before = project.relationship_graph ?? relationshipGraphSchema.parse({});
  for (const graph of [before, next]) {
    requireDomain(
      new Set(graph.nodes.map((node) => node.id)).size === graph.nodes.length,
      'ambiguous-node-id',
    );
    requireDomain(
      new Set(graph.edges.map((edge) => edge.id)).size === graph.edges.length,
      'ambiguous-edge-id',
    );
  }
  if (same(before, next)) return input === undefined ? undefined : next;
  requireDomain(!project.field_metadata?.asset_cards?.locked, 'asset-cards-field-locked');
  const cards = project.asset_cards ?? [];
  const endpoint = (graph: typeof next, id: string) => {
    const node = graph.nodes.find((row) => row.id === id);
    requireDomain(node, 'relation-endpoint-missing');
    if (!node) return;
    requireDomain(
      graph.nodes.filter((row) => row.assetCardId === node.assetCardId).length === 1,
      'ambiguous-card-node-mapping',
    );
    const matches = cards.filter((card) => card.id === node.assetCardId);
    requireDomain(
      matches.length === 1 && matches[0]!.type === node.type,
      'relation-card-unavailable',
    );
    requireDomain(
      !node.locked && !isAssetCardLocked(matches[0]!) && matches[0]!.status !== 'deprecated',
      'relation-endpoint-locked',
    );
  };
  const oldNodes = new Map(before.nodes.map((node) => [node.id, node]));
  const newNodes = new Map(next.nodes.map((node) => [node.id, node]));
  for (const id of new Set([...oldNodes.keys(), ...newNodes.keys()])) {
    const oldNode = oldNodes.get(id),
      newNode = newNodes.get(id);
    if (same(oldNode, newNode)) continue;
    requireDomain(
      !oldNode ||
        !newNode ||
        (oldNode.assetCardId === newNode.assetCardId && oldNode.type === newNode.type),
      'relation-node-identity-readonly',
    );
    if (oldNode) endpoint(before, id);
    if (newNode) endpoint(next, id);
    if (!newNode)
      requireDomain(
        !next.edges.some((edge) => edge.from === id || edge.to === id),
        'relation-endpoint-still-referenced',
      );
  }
  const oldEdges = new Map(before.edges.map((edge) => [edge.id, edge]));
  const newEdges = new Map(next.edges.map((edge) => [edge.id, edge]));
  for (const id of new Set([...oldEdges.keys(), ...newEdges.keys()])) {
    const oldEdge = oldEdges.get(id),
      newEdge = newEdges.get(id);
    if (same(oldEdge, newEdge)) continue;
    requireDomain(!oldEdge?.locked, 'relation-edge-locked');
    for (const [graph, edge] of [
      [before, oldEdge],
      [next, newEdge],
    ] as const)
      if (edge) {
        endpoint(graph, edge.from);
        endpoint(graph, edge.to);
        if (edge.perspectiveCardId) {
          const perspectives = cards.filter((card) => card.id === edge.perspectiveCardId);
          requireDomain(perspectives.length === 1, 'relation-perspective-unavailable');
          requireDomain(
            !isAssetCardLocked(perspectives[0]!) && perspectives[0]!.status !== 'deprecated',
            'relation-perspective-locked',
          );
        }
      }
  }
  return input === undefined ? undefined : next;
}
