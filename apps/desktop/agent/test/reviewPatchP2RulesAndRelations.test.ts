import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type AssetCard,
  type ConditionalFeedbackRule,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { toCompactMergedWrites } from '../src/nodes/postWriteCompactRelationWrites';
import { extractRelationalGraphActionsFromWrites } from '../src/nodes/worldExtractorRelationSync';
import { buildRelationOpennessLookup } from '../src/worldSim/actorAgendaRelationGate';
import { settleConditionalFeedbackTtlAfterChapterSync } from '../src/writing-rules/conditionalFeedbackCompiler';
import {
  compileAdultIntimacyEngine,
  compilePlatformCompliantWelfare,
  resolveRelationPacingRestraint,
} from '../src/writing-rules/welfareAndIntimacyCompiler';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'closure-p2-rr-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('P2-3 & P2-4: worldExtractorRelationSync & canonical RFC 6901 relation writes', () => {
  const existingGraph: RelationshipGraph = {
    nodes: [
      { id: 'n1', assetCardId: 'char-a', x: 0, y: 0 },
      { id: 'n2', assetCardId: 'char-b', x: 1, y: 1 },
    ],
    edges: [
      {
        id: 'edge-ab',
        from: 'n1',
        to: 'n2',
        relationType: 'alliance',
        label: '同盟',
        polarity: 'positive',
        visibility: 'public',
        emotionalOpenness: 'guarded',
      },
    ],
  };

  it('handles openness remove, merged new-pair add_edge (both orders), and invalid openness safely', () => {
    const actions = extractRelationalGraphActionsFromWrites(
      [
        {
          sliceId: 's1',
          episodeId: 'ep-1',
          storyTime: 1,
          title: 'T',
          subjects: [],
          patches: [
            {
              subjectId: 'char-a',
              path: '/relationship/char-b/emotionalOpenness',
              op: 'remove',
              value: null,
              axis: 'relational',
            },
            {
              subjectId: 'char-a',
              path: '/relationship/char-b/emotional_openness',
              op: 'replace',
              value: 'invalid_val',
              axis: 'relational',
            },
            {
              subjectId: 'char-a',
              path: '/relationship/char-c',
              op: 'replace',
              value: '宿敌',
              axis: 'relational',
            },
            {
              subjectId: 'char-a',
              path: '/relationship/char-c/emotionalOpenness',
              op: 'replace',
              value: 'closed',
              axis: 'relational',
            },
            {
              subjectId: 'char-a',
              path: '/relationship/char-d/emotionalOpenness',
              op: 'replace',
              value: 'ajar',
              axis: 'relational',
            },
            {
              subjectId: 'char-a',
              path: '/relationship/char-d',
              op: 'replace',
              value: '师徒',
              axis: 'relational',
            },
          ],
        },
      ],
      'ep-1',
      { existingGraph },
    );

    expect(actions.filter((a) => a.op === 'remove_edge')).toHaveLength(0);
    expect(actions).toContainEqual(
      expect.objectContaining({
        op: 'update_edge',
        edgeId: 'edge-ab',
        patch: expect.objectContaining({ emotionalOpenness: null }),
      }),
    );
    const addEdges = actions.filter((a) => a.op === 'add_edge');
    expect(addEdges).toHaveLength(2);
    expect(addEdges[0]).toMatchObject({
      op: 'add_edge',
      edge: { relationType: 'rivalry', label: '宿敌', emotionalOpenness: 'closed' },
    });
    expect(addEdges[1]).toMatchObject({
      op: 'add_edge',
      edge: { relationType: 'mentor', label: '师徒', emotionalOpenness: 'ajar' },
    });
  });

  it('canonicalizes display names and RFC 6901 escapes slashes in toCompactMergedWrites', () => {
    const cards = [
      { id: 'char/lin', name: '林昭', type: 'character', aliases: ['阿昭'] },
      { id: 'char/su', name: '苏晚', type: 'character', aliases: ['晚姐'] },
    ] as unknown as AssetCard[];
    const { relationalWrites } = toCompactMergedWrites(
      [],
      'ep-2',
      20,
      'T',
      [{ from: '阿昭', to: '苏晚', relation: '盟友', emotionalOpenness: 'ajar' }],
      cards,
    );
    expect(relationalWrites[0]?.patches[0]).toMatchObject({
      subjectId: 'char/lin',
      path: '/relationship/char~1su',
    });
    const actions = extractRelationalGraphActionsFromWrites(relationalWrites, 'ep-2', {
      assetCards: cards,
    });
    expect(actions[0]).toMatchObject({
      op: 'add_edge',
      edge: { fromCardId: 'char/lin', toCardId: 'char/su', emotionalOpenness: 'ajar' },
    });
  });
});

describe('P2-5 & P2-6: conditional feedback TTL & relation pacing restraint fixes', () => {
  const makeRule = (
    id: string,
    overrides: Partial<ConditionalFeedbackRule> = {},
  ): ConditionalFeedbackRule => ({
    id,
    title: id,
    instruction: '保持克制',
    enabled: true,
    applyTo: ['write'],
    condition: { characterIds: ['char-a'] },
    ttl: { remainingChapters: 3, autoDisableOnCleanPasses: 2, cleanPassStreak: 0 },
    ...overrides,
  });

  it('enforces idempotency, basics.aliases, structured/token OOC, degraded review guard, unmatched expiry & disk fallback', () => {
    const dir = makeTmpDir();
    mkdirSync(join(dir, 'settings'), { recursive: true });
    const rulesPath = join(dir, 'settings/writing-rules.json');
    const rA = makeRule('r-a');
    const rExpire = makeRule('r-exp', {
      condition: { characterIds: ['char-z'] },
      ttl: { expiresAfterEpisodeId: 'ep-1' },
    });
    writeFileSync(
      rulesPath,
      JSON.stringify({ conditionalFeedbackRules: [rA, rExpire] }, null, 2),
      'utf-8',
    );
    const artifacts: Record<string, unknown> = {
      asset_cards: [
        { id: 'char-a', name: '林昭', basics: { aliases: ['al'] } },
        { id: 'char-b', name: '苏晚', aliases: ['晚姐'] },
      ],
    };
    const review = {
      findings: [
        {
          severity: 'major',
          subClass: 'characterization.ooc',
          characterId: 'char-b',
          explanation: '苏晚语气 almost 失真',
          quote: '“林昭，你别走。”苏晚喊道。',
        },
      ],
    };

    const first = settleConditionalFeedbackTtlAfterChapterSync({
      projectPath: dir,
      artifacts,
      episodeId: 'ep-1',
      matchedRuleIds: ['r-a'],
      reviewArtifact: review,
    });
    expect(first.persistedToDisk).toBe(true);
    expect(first.updatedRuleIds).toContain('r-a');
    expect(first.disabledRuleIds).toContain('r-exp');

    const second = settleConditionalFeedbackTtlAfterChapterSync({
      projectPath: dir,
      artifacts,
      episodeId: 'ep-1',
      matchedRuleIds: ['r-a'],
      reviewArtifact: review,
    });
    expect(second.updatedRuleIds).toEqual([]);
    const saved = JSON.parse(readFileSync(rulesPath, 'utf-8')) as {
      conditionalFeedbackRules: ConditionalFeedbackRule[];
    };
    expect(saved.conditionalFeedbackRules[0]?.ttl).toMatchObject({
      remainingChapters: 2,
      cleanPassStreak: 1,
    });
    expect(saved.conditionalFeedbackRules[1]?.enabled).toBe(false);

    settleConditionalFeedbackTtlAfterChapterSync({
      projectPath: dir,
      artifacts,
      episodeId: 'ep-2',
      matchedRuleIds: ['r-a'],
      reviewArtifact: { degraded: true, findings: [] },
    });
    const afterDegraded = JSON.parse(readFileSync(rulesPath, 'utf-8')) as {
      conditionalFeedbackRules: ConditionalFeedbackRule[];
    };
    expect(afterDegraded.conditionalFeedbackRules[0]?.ttl?.cleanPassStreak).toBe(1);

    const dirMem = makeTmpDir();
    mkdirSync(join(dirMem, 'settings'), { recursive: true });
    writeFileSync(
      join(dirMem, 'settings/writing-rules.json'),
      JSON.stringify({ schemaVersion: 1 }),
      'utf-8',
    );
    const memArtifacts: Record<string, unknown> = {
      writing_rules: { conditionalFeedbackRules: [makeRule('r-mem')] },
    };
    const memRes = settleConditionalFeedbackTtlAfterChapterSync({
      projectPath: dirMem,
      artifacts: memArtifacts,
      episodeId: 'ep-1',
      matchedRuleIds: ['r-mem'],
      reviewArtifact: { findings: [] },
    });
    expect(memRes.updatedRuleIds).toEqual(['r-mem']);
  });

  it('honors relationAdvanceCap under R18, handles leave_door_ajar, injects baseline on !signalHit & falls back to relationType', () => {
    const ajar = resolveRelationPacingRestraint({
      relationAdvanceCap: 'leave_door_ajar',
      effectiveArousalGate: 'unrestricted_erotica',
    });
    expect(ajar.restrained).toBe(true);
    expect(ajar.reasonCode).toBe('cap_leave_door_ajar');
    expect(ajar.directive).toContain('leave_door_ajar');

    const defaults = createDefaultWritingRulesConfig();
    const r18Cap = compileAdultIntimacyEngine(
      { ...defaults.adultIntimacy, arousalGatePolicy: 'unrestricted_erotica' },
      {
        bookDistributionProfile: 'adult_native_r18',
        distributionPolicy: { distributionMode: 'internal_unlocked', chapterKind: 'normal' },
        relationAdvanceCap: 'probe_only',
      },
    );
    expect(r18Cap.pacingRestrainedByRelationGate).toBe(true);
    expect(r18Cap.engineRulesBlock).toContain('probe_only');

    const welfareNoSignal = compilePlatformCompliantWelfare(
      { ...defaults.platformCompliantWelfare, enabled: true, sandwichRelayS0ToS2: true },
      {
        bookDistributionProfile: 'public_serialized',
        publicPlatformCeiling: { sex: 'S2', violence: 'V2' },
        distributionPolicy: { distributionMode: 'public_platform', chapterKind: 'normal' },
        sceneContextText: '两人在议事厅核对军粮账册',
        relationAdvanceCap: 'leave_door_ajar',
      },
    );
    expect(welfareNoSignal.heatUpTriggered).toBe(false);
    expect(welfareNoSignal.pacingRestrainedByRelationGate).toBe(true);
    expect(welfareNoSignal.staticBaselineBlock).toContain('leave_door_ajar');

    const lookup = buildRelationOpennessLookup({
      nodes: [
        { id: 'n1', assetCardId: 'char-a', x: 0, y: 0 },
        { id: 'n2', assetCardId: 'char-b', x: 1, y: 1 },
      ],
      edges: [
        {
          id: 'e1',
          from: 'n1',
          to: 'n2',
          relationType: 'rivalry',
          polarity: 'negative',
          visibility: 'public',
          emotionalOpenness: 'guarded',
        },
      ],
    });
    expect(lookup.get('char-a::char-b')).toBe('rivalry[心防:戒备]');
  });
});
