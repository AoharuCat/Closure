import { projectDocumentSchema, type CharacterAssetCard } from '@closure/shared-contracts';
import type {
  GraphContext,
  GraphLayoutCommand,
  GraphSemanticCommand,
} from '@closure/shared-contracts/contracts/character-graph';
import { createEmptyProjectDocument } from '../../main/sync';

export function createGraphCommandsTestDoc() {
  return projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Graph writes'),
    asset_cards: ['a', 'b', 'hidden'].map((id) => ({
      id,
      name: 'Same name',
      type: 'character',
      summary: '',
      relationships: [],
      sourceRefs: [],
      tags: [],
      status: 'active',
    })),
    field_metadata: {
      relationship_graph: {
        version: 4,
        source: 'user',
        locked: false,
        stale: false,
        dependsOn: [],
      },
    },
    relationship_graph: {
      version: 33,
      updatedBy: 'user',
      layout: { otherSurface: { preserved: true } },
      nodes: ['a', 'b', 'hidden'].map((id) => ({
        id,
        assetCardId: id,
        label: id,
        type: 'character',
        locked: false,
      })),
      edges: [
        {
          id: 'one',
          from: 'a',
          to: 'b',
          relationType: 'mentor',
          label: 'before',
          locked: false,
          sourceRefs: [],
        },
        {
          id: 'reverse',
          from: 'b',
          to: 'a',
          relationType: 'rivalry',
          locked: false,
          sourceRefs: ['old-reference'],
        },
        {
          id: 'parallel',
          from: 'a',
          to: 'b',
          relationType: 'alliance',
          locked: false,
          sourceRefs: [],
        },
        {
          id: 'unshown',
          from: 'hidden',
          to: 'b',
          relationType: 'debt',
          locked: false,
          sourceRefs: [],
        },
      ],
    },
  });
}

export function makeGraphCommandContext(projectId: string): GraphContext {
  return {
    projectId,
    mode: 'authored',
    horizonRef: 'unissued-H',
    storyTimeRef: 'unissued-T',
    povRef: 'unissued-POV',
    sourceRevision: 'unissued-source',
    projectionRevision: 'unissued-projection',
    semanticRevision: 4,
  };
}

export function makeSampleGraphCommand(projectId: string): GraphSemanticCommand {
  return {
    operationId: 'change-one',
    context: makeGraphCommandContext(projectId),
    expectedSemanticRevision: 4,
    authority: { kind: 'user', actionId: 'renderer-claim' },
    delta: { op: 'update-edge', edgeId: 'one', patch: { label: null, strength: 0 } },
  };
}

export function makeSampleLayoutCommand(projectId: string): GraphLayoutCommand {
  return {
    projectId,
    operationId: 'layout-one',
    expectedLayoutRevision: 0,
    delta: { positions: { a: { x: 1, y: 2 } }, hiddenNodeIds: { add: ['b'], remove: [] } },
  };
}

export function makeWorldSimPromoteSeedCards(): {
  unlockedBCard: CharacterAssetCard;
  coreLockedBCard: CharacterAssetCard;
  lockedBCard: CharacterAssetCard;
  sActorCard: CharacterAssetCard;
} {
  return {
    unlockedBCard: {
      id: 'char-b-unlocked',
      type: 'character',
      name: '陆小乙',
      characterTier: 'B',
      basics: { occupation: '驿站伙计' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
    coreLockedBCard: {
      id: 'char-b-core-locked',
      type: 'character',
      name: '顾清辞',
      characterTier: 'B',
      locked: true,
      lockScope: 'core_identity',
      basics: { occupation: '核心锁主角' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
    lockedBCard: {
      id: 'char-b-locked',
      type: 'character',
      name: '神秘老者',
      characterTier: 'B',
      locked: true,
      lockScope: 'full_card',
      basics: { occupation: '不可改动守墓人' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'locked',
    },
    sActorCard: {
      id: 'char-s-villain',
      type: 'character',
      name: '严嵩',
      characterTier: 'S',
      basics: { occupation: '权臣' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
      npcAutonomy: {
        independentAgenda: '暗中控制北境军粮通道',
        localSuperiority: '手握户部调拨大权',
        resourceCeiling: '仅限北境三州调拨',
        flipPrerequisites: '账册曝光或被剥夺兵权',
      },
      dramaticMisalignment: {
        kind: 'identity_value_mismatch',
        innerTraitOrSkill: '精于算计的冷酷权谋',
        outerRoleOrContext: '慈眉善目的救灾老臣',
        triggerSceneCues: ['赈灾粥棚', '御前议事'],
        expectedIronyPayoff: '边施粥边默算军粮差价的反差寒意',
      },
    },
  };
}
