import { describe, expect, it } from 'vitest';
import { assetCardsSchema, applyAssetCardActions } from '../src/contracts/creative-fields';
import {
  migrateNarrativeDomainProject,
  preserveNarrativeLegacyFields,
  projectCardRelationships,
} from '../src/contracts/narrative-domain';
import { projectDocumentSchema } from '../src/contracts/project';

const kinds = [
  'character',
  'location',
  'prop',
  'organization',
  'rule',
  'visual_motif',
  'lore',
  'golden_finger',
];
function legacy() {
  return {
    meta: {
      id: 'work',
      name: 'Synthetic',
      type: 'novel',
      version: 8,
      created_at: '2026-11-08T00:00:00Z',
      updated_at: '2026-11-08T00:00:00Z',
    },
    storyboard: { shots: [] },
    asset_cards: kinds.map((type, index) => ({
      id: `card-${index}`,
      type,
      name: '同名',
      locked: true,
      status: 'locked',
      details: { 自由字段: { 值: ['', null, 0, false] } },
      unknown: { 原样: index },
      narrative: { storyFunction: '保留', 自定: 'nested' },
      relationships:
        index === 0
          ? [
              {
                targetId: 'card-2',
                relationType: '借给',
                label: '计划',
                extra: false,
                unset: null,
                custom: { values: ['', null, 0, false] },
              },
            ]
          : [],
    })),
    relationship_graph: {
      nodes: [
        {
          id: 'node-other-id',
          assetCardId: 'card-0',
          type: 'character',
          label: '旧名',
          locked: true,
        },
      ],
      edges: [
        {
          id: 'dangling',
          from: 'missing',
          to: 'node-other-id',
          relationType: 'custom',
          label: '保留悬挂',
          locked: true,
        },
      ],
      layout: { x: [0, 1] },
    },
    scene_graph: {
      nodes: [
        {
          id: 'scene',
          storyTime: 2,
          presentationOrder: { chapter: 0, pos: 0 },
          assetRefs: ['card-0', 'card-1', 'card-2'],
        },
      ],
      edges: [],
      lines: [],
    },
  };
}

describe('explicit narrative domain upgrade', () => {
  it('retains eight card kinds, typed/free/nested unknown data, IDs and locks through save/reopen', () => {
    const input = legacy();
    const migrated = projectDocumentSchema.parse(migrateNarrativeDomainProject(input));
    expect(migrated.asset_cards?.map((c) => c.type)).toEqual(kinds);
    expect(migrated.asset_cards?.every((c) => c.locked && c.status === 'locked')).toBe(true);
    expect(migrated.asset_cards?.[0]?.details).toEqual(input.asset_cards[0]!.details);
    expect(migrated.scene_graph?.nodes[0]?.assetRefs).toEqual(['card-0', 'card-1', 'card-2']);
    expect(migrated.asset_cards?.[0]?.legacyFields).toEqual(
      expect.arrayContaining([
        { path: '/unknown', value: { 原样: 0 } },
        { path: '/narrative/自定', value: 'nested' },
        { path: '/relationships/0/extra', value: false },
      ]),
    );
    const reopened = projectDocumentSchema.parse(
      preserveNarrativeLegacyFields(JSON.parse(JSON.stringify(migrated))),
    );
    expect(reopened).toEqual(migrated);
    expect(migrateNarrativeDomainProject(reopened)).toEqual(reopened);
    expect(input.asset_cards[0]?.relationships).toHaveLength(1);
  });

  it('maps card IDs to existing node IDs without guessing and keeps source conflicts/custom labels', () => {
    const migrated = projectDocumentSchema.parse(migrateNarrativeDomainProject(legacy()));
    const graph = migrated.relationship_graph!;
    const edge = graph.edges.find((e) => e.id !== 'dangling')!;
    expect(edge.from).toBe('node-other-id');
    expect(edge.to).toBe(
      migrated.narrative_domain?.cardNodes.find((m) => m.cardId === 'card-2')?.nodeId,
    );
    expect(edge).toMatchObject({
      relationType: 'custom',
      originalRelationType: '借给',
      actuality: 'unknown',
      direction: 'unknown',
      assertionKind: 'unknown',
      locked: true,
    });
    expect(edge.origins?.[0]?.value).toEqual(legacy().asset_cards[0]?.relationships[0]);
    expect(graph.edges.find((e) => e.id === 'dangling')?.label).toBe('保留悬挂');
    expect(migrated.narrative_domain?.issues).toContainEqual({
      path: '/relationship_graph/edges/dangling',
      reason: 'unresolved-or-ambiguous-node-endpoint',
    });
    expect(migrated.asset_cards?.[0]?.relationships).toEqual([]);
    expect(projectCardRelationships('card-0', graph)).toEqual([
      { targetId: 'card-2', relationType: '借给', label: '计划' },
    ]);
  });

  it.each(['ambiguous', 'missing'] as const)(
    'retains unresolved raw relations through persistence and editing (%s endpoint)',
    (endpoint) => {
      const input = legacy();
      if (endpoint === 'ambiguous')
        input.relationship_graph.nodes.push({
          ...input.relationship_graph.nodes[0]!,
          id: 'duplicate-card-node',
        });
      else input.asset_cards[0]!.relationships[0]!.targetId = 'missing-card';
      const original = structuredClone(input);
      const migrated = projectDocumentSchema.parse(migrateNarrativeDomainProject(input));
      expect(
        migrated.narrative_domain?.issues.some((i) => i.reason === 'ambiguous-card-node-mapping'),
      ).toBe(endpoint === 'ambiguous');
      const unresolved = [
        {
          path: '/asset_cards/card-0/relationships/0',
          value: original.asset_cards[0]!.relationships[0],
          reason: 'unresolved-or-ambiguous-card-endpoint',
        },
      ];
      expect(migrated.relationship_graph?.unresolvedRelations).toEqual(unresolved);
      expect(migrated.relationship_graph?.edges).toHaveLength(1);
      expect(migrated.asset_cards?.[0]?.relationships).toEqual([]);
      expect(migrated.asset_cards?.[0]?.legacyFields).toEqual(
        expect.arrayContaining([
          { path: '/relationships/0/extra', value: false },
          { path: '/relationships/0/unset', value: null },
          { path: '/relationships/0/custom', value: { values: ['', null, 0, false] } },
        ]),
      );

      const reopened = projectDocumentSchema.parse(
        preserveNarrativeLegacyFields(JSON.parse(JSON.stringify(migrated))),
      );
      expect(migrateNarrativeDomainProject(reopened)).toEqual(migrated);
      const edited = projectDocumentSchema.parse(
        preserveNarrativeLegacyFields({
          ...reopened,
          asset_cards: applyAssetCardActions(reopened.asset_cards!, [
            { op: 'update_card', cardId: 'card-0', patch: { summary: 'edited' } },
          ]),
        }),
      );
      expect(edited.asset_cards?.[0]?.summary).toBe('edited');
      expect(edited.asset_cards?.[0]?.legacyFields).toEqual(
        migrated.asset_cards?.[0]?.legacyFields,
      );
      expect(edited.relationship_graph).toEqual(migrated.relationship_graph);
      const saved = projectDocumentSchema.parse(JSON.parse(JSON.stringify(edited)));
      expect(migrateNarrativeDomainProject(saved)).toEqual(edited);
      expect(saved.relationship_graph?.unresolvedRelations).toEqual(unresolved);
      expect(input).toEqual(original);
    },
  );

  it('preserves unknown graph labels and metadata and keeps relationship provenance separate from evidence', () => {
    const input: Record<string, unknown> = legacy();
    input.relationship_graph = {
      nodes: [],
      edges: [
        {
          id: 'free',
          from: 'a',
          to: 'b',
          relationType: '自由类型',
          sourceRefs: ['chapter:maybe'],
          futureFlag: null,
        },
      ],
    };
    const migrated = projectDocumentSchema.parse(migrateNarrativeDomainProject(input));
    expect(migrated.relationship_graph?.edges[0]).toMatchObject({
      relationType: 'custom',
      originalRelationType: '自由类型',
      sourceRefs: ['chapter:maybe'],
    });
    expect(migrated.relationship_graph?.legacyFields).toContainEqual({
      path: '/edges/0/futureFlag',
      value: null,
    });
  });

  it('keeps migrated cards editable and captures unknown bounded-action fields without altering identities', () => {
    const migrated = projectDocumentSchema.parse(migrateNarrativeDomainProject(legacy()));
    const cards = applyAssetCardActions(migrated.asset_cards!, [
      {
        op: 'update_card',
        cardId: 'card-0',
        patch: { id: 'bad', type: 'prop', summary: 'edited', futureField: { 原文: 'free' } },
      },
    ]);
    const saved = assetCardsSchema.parse(cards);
    expect(saved[0]).toMatchObject({ id: 'card-0', type: 'character', summary: 'edited' });
    expect(saved[0]?.legacyFields).toContainEqual({
      path: '/futureField',
      value: { 原文: 'free' },
    });
    expect(saved[0]?.details).toEqual(migrated.asset_cards?.[0]?.details);
  });
});
