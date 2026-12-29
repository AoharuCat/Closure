import {
  asPlainRecord,
  assetCardsSchema,
  canonical,
  checkLockedCardMutation,
  episodeOutlinesSchema,
  isAssetCardLocked,
  isPlainRecord,
  preserveNarrativeLegacyFields,
  projectDocumentSchema,
  relationshipGraphSchema,
  resolveAssetCardLockScope,
  type CardSchemaSpec,
  type CreativeFieldKey,
  type DomainMutationActor,
} from '@closure/shared-contracts';
import { readCardSchemaOptionalSync } from '../db/cardSchemaReader';

export class FieldVersionConflictError extends Error {
  readonly code = 'field-version-conflict' as const;
  readonly field: CreativeFieldKey;
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(field: CreativeFieldKey, expectedVersion: number, actualVersion: number) {
    super(
      `field-version-conflict: ${field} expected v${expectedVersion}, actual v${actualVersion}`,
    );
    this.name = 'FieldVersionConflictError';
    this.field = field;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export function resolveCardSchemaForDomainActor(
  projectPath: string,
  actor: DomainMutationActor,
  field: CreativeFieldKey,
  explicit?: CardSchemaSpec | null,
): CardSchemaSpec | null | undefined {
  if (explicit !== undefined || actor === 'author_ui' || field !== 'asset_cards') {
    return explicit;
  }
  try {
    return readCardSchemaOptionalSync(projectPath);
  } catch {
    return null;
  }
}

export type PrepareAuthorDomainFieldOptions = {
  /** Required explicit mutation actor separating author UI sovereignty from AI guardrails. */
  actor: DomainMutationActor;
  /** Optional custom card schema for custom field lock policies (`core_identity` / `full_card`). */
  cardSchema?: CardSchemaSpec | null;
  /** Card IDs undergoing an explicit full-card replacement (clears omitted optional
   * author fields like `details`/`basics`/`tier` while still enforcing readonly
   * identity/type/legacyFields/lock invariants). Omitted = partial merge preserving
   * unspecified fields on existing cards. */
  replaceAssetCardIds?: readonly string[];
};

function buildCardDiffPatch(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  const diff: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const prev = before[key];
    const next = after[key];
    if (canonical(prev) === canonical(next)) continue;
    if (depth < 3 && isPlainRecord(prev) && isPlainRecord(next)) {
      const nested = buildCardDiffPatch(prev, next, depth + 1);
      if (Object.keys(nested).length > 0) diff[key] = nested;
    } else {
      // Represent deleted keys as `null` so `checkLockedCardMutation` inspects the path
      // (undefined entries are skipped by `collectPatchLeafPaths`).
      diff[key] = next === undefined ? null : next;
    }
  }
  return diff;
}

export type AuthorDomainSnapshot = Pick<
  import('zod').z.infer<typeof projectDocumentSchema>,
  'asset_cards' | 'relationship_graph' | 'field_metadata'
> & {
  episode_outlines?: import('zod').z.infer<typeof projectDocumentSchema>['episode_outlines'];
};

export const AUTHOR_DOMAIN_FIELDS = new Set<CreativeFieldKey>([
  'asset_cards',
  'relationship_graph',
  'episode_outlines',
]);

/** Metadata preservation and domain locks at the one existing field writer.
 * Host/native authority remains outside this pure preparation; this issues none. */
export function prepareAuthorDomainField(
  project: AuthorDomainSnapshot,
  field: CreativeFieldKey,
  input: unknown,
  options: PrepareAuthorDomainFieldOptions,
): unknown {
  const isAuthor = options.actor === 'author_ui';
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
    const replaceIds = options.replaceAssetCardIds?.length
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
    if (!isAuthor) {
      const after = new Map(cards.map((card) => [card.id, card]));
      for (const card of previous) {
        const nextCard = after.get(card.id);
        if (!nextCard) {
          if (isAssetCardLocked(card)) requireDomain(false, 'card-locked');
          continue;
        }
        if (same(card, nextCard)) continue;
        const diffPatch = buildCardDiffPatch(
          card as unknown as Record<string, unknown>,
          nextCard as unknown as Record<string, unknown>,
        );
        const check = checkLockedCardMutation(card, diffPatch, options.actor, {
          cardSchema: options.cardSchema ?? null,
        });
        requireDomain(!check.blocked && check.blockedPaths.length === 0, 'card-locked');
      }
    }
    return input === undefined ? undefined : cards;
  }
  if (field === 'episode_outlines') {
    const values = input === undefined ? [] : input;
    if (!Array.isArray(values)) return input;
    const parsed = episodeOutlinesSchema.parse(values);
    requireDomain(
      new Set(parsed.map((ep) => ep.id)).size === parsed.length,
      'ambiguous-episode-id',
    );
    if (isAuthor) return input === undefined ? undefined : parsed;
    const prevParsed = episodeOutlinesSchema.safeParse(project.episode_outlines ?? []);
    const previous = prevParsed.success ? prevParsed.data : (project.episode_outlines ?? []);
    const prevLockedIds = new Set(
      previous.filter((ep) => ep.status === 'locked').map((ep) => ep.id),
    );
    const after = new Map(parsed.map((ep) => [ep.id, ep]));
    for (const ep of previous) {
      if (ep.status !== 'locked') continue;
      const nextEp = after.get(ep.id);
      requireDomain(nextEp && same(ep, nextEp), 'episode-locked');
    }
    for (const nextEp of parsed) {
      if (nextEp.status === 'locked') {
        requireDomain(prevLockedIds.has(nextEp.id), 'episode-locked');
      }
    }
    return input === undefined ? undefined : parsed;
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
  if (!isAuthor) {
    requireDomain(!project.field_metadata?.asset_cards?.locked, 'asset-cards-field-locked');
  }
  const cards = project.asset_cards ?? [];
  const isCardFullLocked = (card: (typeof cards)[number]) =>
    isAssetCardLocked(card) && resolveAssetCardLockScope(card) === 'full_card';
  const endpoint = (graph: typeof next, id: string, isNextState: boolean) => {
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
    if (isNextState) {
      requireDomain(matches[0]!.status !== 'deprecated', 'relation-card-unavailable');
    }
    if (!isAuthor) {
      requireDomain(
        !node.locked && !isCardFullLocked(matches[0]!) && matches[0]!.status !== 'deprecated',
        'relation-endpoint-locked',
      );
    }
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
    if (!isAuthor) requireDomain(!oldNode?.locked, 'relation-endpoint-locked');
    if (oldNode) endpoint(before, id, false);
    if (newNode) endpoint(next, id, true);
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
    if (!isAuthor) requireDomain(!oldEdge?.locked && !newEdge?.locked, 'relation-edge-locked');
    for (const [graph, edge, isNextState] of [
      [before, oldEdge, false],
      [next, newEdge, true],
    ] as const)
      if (edge) {
        endpoint(graph, edge.from, isNextState);
        endpoint(graph, edge.to, isNextState);
        if (edge.perspectiveCardId) {
          const perspectives = cards.filter((card) => card.id === edge.perspectiveCardId);
          requireDomain(perspectives.length === 1, 'relation-perspective-unavailable');
          if (isNextState) {
            requireDomain(
              perspectives[0]!.status !== 'deprecated',
              'relation-perspective-unavailable',
            );
          }
          if (!isAuthor) {
            requireDomain(
              !isCardFullLocked(perspectives[0]!) && perspectives[0]!.status !== 'deprecated',
              'relation-perspective-locked',
            );
          }
        }
      }
  }
  return input === undefined ? undefined : next;
}

/** Pure dry-run preflight across all author-domain fields before any native effect begins. */
export function preflightAuthorDomainPatches(
  before: AuthorDomainSnapshot,
  patches: ReadonlyArray<{ field: CreativeFieldKey; data: unknown }>,
  options: PrepareAuthorDomainFieldOptions,
): void {
  const domain: Record<string, unknown> = {
    asset_cards: structuredClone(before.asset_cards),
    relationship_graph: structuredClone(before.relationship_graph),
    episode_outlines: structuredClone(before.episode_outlines),
    field_metadata: structuredClone(before.field_metadata),
  };
  for (const patch of patches) {
    if (!AUTHOR_DOMAIN_FIELDS.has(patch.field)) continue;
    domain[patch.field] = prepareAuthorDomainField(
      domain as AuthorDomainSnapshot,
      patch.field,
      patch.data,
      {
        actor: options.actor,
        cardSchema: options.cardSchema,
        replaceAssetCardIds: options.replaceAssetCardIds,
      },
    );
  }
}
