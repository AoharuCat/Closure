import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compileChapterScreenwritingContext,
  conditionalFeedbackRuleSchema,
  createDefaultWritingRulesConfig,
  formatSceneExecutionContractMarkdown,
  matchConditionalFeedbackRules,
  relationshipEdgeSchema,
  sceneCraftBlueprintSchema,
  type AssetCard,
  type ConditionalFeedbackRule,
  type RelationshipGraph,
  type SceneGraph,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import type { GenerateFn } from '../src/nodes/llm-node';
import { buildCompactWorldWriteRequests } from '../src/nodes/compactChapterChain';
import { buildAntiCollapseAuditContext } from '../src/nodes/multi-review-node';
import {
  buildCompactPostWriteNodes,
  normalizePrimaryPayload,
  runCompactPostWritePipeline,
} from '../src/nodes/postWriteCompactPipeline';
import { extractRelationalGraphActionsFromWrites } from '../src/nodes/world-extractor-node';
import {
  parseAndVerifyNextBeatCards,
  verifyNextBeatCardCharacters,
} from '../src/runtime/drawVariants';
import {
  buildActorIsolatedWorldView,
  serializeActorIsolatedViewForPrompt,
} from '../src/worldSim/actorAgendaDriver';
import { settleConditionalFeedbackTtlAfterChapterSync } from '../src/writing-rules/conditionalFeedbackCompiler';
import {
  compileAdultIntimacyEngine,
  compilePlatformCompliantWelfare,
} from '../src/writing-rules/welfareAndIntimacyCompiler';

const tempDirs: string[] = [];
const makeTmp = (p = 'closure-w4a-'): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), p));
  tempDirs.push(dir);
  return dir;
};
const allFailed = (m: Record<string, { outcome: string }>): boolean =>
  Object.values(m).every((o) => o.outcome === 'extraction-failed');

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('N3-A: Compact Post-Write Missing-Block Detection & Gate 1 Safety', () => {
  it('distinguishes explicit empty [] from missing/malformed blocks', () => {
    const ok = normalizePrimaryPayload(
      {
        storyTime: 3,
        title: '空变',
        synopsis: '',
        worldPatches: [],
        foreshadowDeltas: [],
        arcDeltas: [],
        timelineEvents: [],
        emotionDelta: null,
        end: true,
      },
      'fb',
    ).blockStatuses;
    expect(Object.values(ok).every((s) => s === 'present')).toBe(true);
    const { blockStatuses } = normalizePrimaryPayload(
      {
        storyTime: 4,
        title: '漏块',
        foreshadowDeltas: 'bad',
        timelineEvents: [],
        emotionDelta: ['bad'],
        end: true,
      },
      'fb',
    );
    expect(blockStatuses).toMatchObject({
      worldPatches: 'missing_stale',
      foreshadowDeltas: 'missing_stale',
      arcDeltas: 'missing_stale',
      timelineEvents: 'present',
      emotionDelta: 'missing_stale',
      synopsis: 'missing_stale',
    });
  });

  it('marks 5 axes extraction-failed on stale worldPatches or degraded secondary channel', async () => {
    const base = { episodeId: 'ep-02', chapterId: 'ch-02', title: '二', effectiveStoryTime: 2 };
    const p1 = {
      axis: 'physical' as const,
      subjectId: 'c1',
      path: '/hp',
      op: 'replace' as const,
      value: 50,
      summary: '伤',
    };
    const staleBuilt = buildCompactWorldWriteRequests({
      ...base,
      patches: [p1],
      worldPatchesStale: true,
    });
    expect(staleBuilt.writes).toHaveLength(0);
    expect(allFailed(staleBuilt.axisOutcomes)).toBe(true);
    expect(
      allFailed(
        buildCompactWorldWriteRequests({ ...base, patches: [], entityChannelDegraded: true })
          .axisOutcomes,
      ),
    ).toBe(true);

    const generate = vi.fn<GenerateFn>(async (_m, sys) => ({
      content: JSON.stringify(
        sys.includes('必成通道 #1')
          ? {
              storyTime: 2,
              title: '漏块',
              synopsis: 'ok',
              foreshadowDeltas: [],
              timelineEvents: [],
              emotionDelta: null,
              end: true,
            }
          : { entityCandidates: [], relationshipChanges: [], end: true },
      ),
      finishReason: 'stop',
    }));
    const pipeRes = await runCompactPostWritePipeline({
      chapterId: 'ch-02',
      chapterText: '林渊推开铁门。',
      llmDeps: { generate },
    });
    expect(pipeRes.staleBlocks).toContain('worldPatches');

    const publishWorldGeneration = vi.fn(async () => ({ published: false }));
    const [, settleDef] = buildCompactPostWriteNodes({ publishWorldGeneration });
    const run: RunSnapshot = {
      runId: 'r1',
      projectPath: '',
      status: 'running',
      currentNodeIndex: 0,
      artifacts: {
        chapter_brief_input: { episodeId: 'ep-02', chapterId: 'ch-02' },
        'draft.initial': { chapterId: 'ch-02', title: '漏块', text: '正文' },
        compact_post_write_raw: pipeRes,
      },
      history: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const out = await settleDef.node.run({ run, nodeId: 'post-write-settle', attempt: 1 });
    const arg = publishWorldGeneration.mock.calls[0]![0] as {
      generation: { axisOutcomes: Record<string, { outcome: string }> };
      writes: unknown[];
    };
    expect(arg.writes).toHaveLength(0);
    expect(allFailed(arg.generation.axisOutcomes)).toBe(true);
    expect((out.artifact as { staleBlocks?: string[] }).staleBlocks).toContain('worldPatches');
  });
});

describe('N1: TTL Conditional Feedback & Emotion Anomaly != OOC Rule', () => {
  const mkRule = (overrides: Partial<ConditionalFeedbackRule> = {}): ConditionalFeedbackRule => ({
    id: 'hedge-lin',
    title: '林渊口吻矫正',
    instruction: '保持短句克制。',
    enabled: true,
    applyTo: ['write', 'review'],
    condition: { characterIds: ['char-lin'] },
    ttl: {
      remainingChapters: 3,
      autoDisableOnCleanPasses: 2,
      cleanPassStreak: 1,
      sourceKind: 'ooc_hedge',
    },
    ...overrides,
  });

  it('validates ttl schema and skips expired rules during matching', () => {
    const parsed = conditionalFeedbackRuleSchema.parse(mkRule({ id: 'ooc-hedge-1' }));
    expect(parsed.ttl?.sourceKind).toBe('ooc_hedge');
    const rules = [
      parsed,
      mkRule({ id: 'exp-rem', ttl: { remainingChapters: 0, sourceKind: 'ooc_hedge' } }),
      mkRule({
        id: 'exp-clean',
        ttl: { autoDisableOnCleanPasses: 2, cleanPassStreak: 2, sourceKind: 'ooc_hedge' },
      }),
    ];
    expect(
      matchConditionalFeedbackRules(rules, { applyTo: 'write', characterIds: ['char-lin'] }).map(
        (r) => r.id,
      ),
    ).toEqual(['ooc-hedge-1']);
  });

  it('decrements TTL, auto-disables on clean passes, resets streak on OOC, and skips 00000 sandbox', () => {
    const dir = makeTmp('closure-n1-');
    fs.mkdirSync(path.join(dir, 'settings'), { recursive: true });
    const rulesPath = path.join(dir, 'settings', 'writing-rules.json');
    const rule = mkRule();
    fs.writeFileSync(rulesPath, JSON.stringify({ conditionalFeedbackRules: [rule] }, null, 2));
    const readDisk = () =>
      (
        JSON.parse(fs.readFileSync(rulesPath, 'utf-8')) as {
          conditionalFeedbackRules: ConditionalFeedbackRule[];
        }
      ).conditionalFeedbackRules[0]!;

    const artifacts: Record<string, unknown> = {
      chapter_brief_input: { episodeId: 'ep-03', chapterId: 'ch-03', characterIds: ['char-lin'] },
      asset_cards: [{ id: 'char-lin', type: 'character', name: '林渊' }],
      writing_rules: { conditionalFeedbackRules: [structuredClone(rule)] },
    };
    const r1 = settleConditionalFeedbackTtlAfterChapterSync({
      projectPath: dir,
      artifacts,
      episodeId: 'ep-03',
      chapterId: 'ch-03',
      reviewArtifact: {
        dimensions: [
          {
            name: 'consistency',
            findings: [
              {
                subClass: 'Characterization.tone',
                severity: 'warn',
                explanation: '林渊 OOC',
                quote: 'x',
              },
            ],
          },
        ],
      },
    });
    expect(r1.persistedToDisk).toBe(true);
    expect(readDisk()).toMatchObject({
      enabled: true,
      ttl: { remainingChapters: 2, cleanPassStreak: 0 },
    });
    for (const ep of ['ep-04', 'ep-05']) {
      settleConditionalFeedbackTtlAfterChapterSync({
        projectPath: dir,
        artifacts,
        episodeId: ep,
        reviewArtifact: { dimensions: [] },
      });
    }
    expect(readDisk()).toMatchObject({ enabled: false, ttl: { remainingChapters: 0 } });

    const sbDir = path.join(dir, '00000');
    fs.mkdirSync(path.join(sbDir, 'settings'), { recursive: true });
    const sbRules = path.join(sbDir, 'settings', 'writing-rules.json');
    const orig = JSON.stringify({ conditionalFeedbackRules: [rule] });
    fs.writeFileSync(sbRules, orig);
    expect(
      settleConditionalFeedbackTtlAfterChapterSync({
        projectPath: sbDir,
        artifacts: {
          chapter_brief_input: { episodeId: 'ep-01', characterIds: ['char-lin'] },
          writing_rules: { conditionalFeedbackRules: [structuredClone(rule)] },
        },
        episodeId: 'ep-01',
      }),
    ).toMatchObject({ skippedSandbox: true, persistedToDisk: false });
    expect(fs.readFileSync(sbRules, 'utf-8')).toBe(orig);
  });

  it('documents "情绪反常 ≠ OOC" in both consistency and contract sections of multi-review-agent.yaml', () => {
    const yamlText = fs.readFileSync(
      path.resolve(process.cwd(), 'prompts', 'multi-review-agent.yaml'),
      'utf-8',
    );
    const [cIdx, kIdx] = [
      yamlText.indexOf('[一致性维 consistency]'),
      yamlText.indexOf('[承诺违背与防崩硬规则维 contract]'),
    ];
    expect(cIdx).toBeGreaterThan(-1);
    expect(kIdx).toBeGreaterThan(cIdx);
    for (const [sec, kw] of [
      [yamlText.slice(cIdx, kIdx), '情绪反常 ≠ OOC'],
      [yamlText.slice(cIdx, kIdx), 'conflictRumors'],
      [yamlText.slice(kIdx), '情绪反常 ≠ OOC'],
      [yamlText.slice(kIdx), 'dramaticMisalignmentCues'],
    ] as const) {
      expect(sec).toContain(kw);
    }
  });
});

describe('N2: Relationship emotionalOpenness & Scene relationAdvanceCap 4-Way Linkage', () => {
  it('validates schemas, projects only on-stage pairs, and links contract/audit/WorldSim/extractor', () => {
    const edge = relationshipEdgeSchema.parse({
      id: 'e-1',
      from: 'n-a',
      to: 'n-b',
      relationType: 'romance',
      label: '青梅竹马',
      emotionalOpenness: 'guarded',
      locked: false,
    });
    const bp = sceneCraftBlueprintSchema.parse({
      goal: '套出真相',
      relationAdvanceCap: 'probe_only',
      relationAdvanceCapNote: '只许言语试探，绝不表白',
    });
    const assetCards = [
      ['char-a', '沈青'],
      ['char-b', '顾寒'],
      ['char-c', '路人甲'],
    ].map(([id, name]) => ({ id, type: 'character', name })) as unknown as AssetCard[];
    const graph: RelationshipGraph = {
      nodes: [
        ['n-a', 'char-a', '沈青'],
        ['n-b', 'char-b', '顾寒'],
        ['n-c', 'char-c', '路人甲'],
      ].map(([id, assetCardId, label]) => ({
        id: id!,
        assetCardId: assetCardId!,
        label: label!,
        type: 'character' as const,
        locked: false,
      })),
      edges: [
        edge,
        relationshipEdgeSchema.parse({
          id: 'e-off',
          from: 'n-a',
          to: 'n-c',
          relationType: 'alliance',
          emotionalOpenness: 'open',
          locked: true,
        }),
      ],
      version: 1,
      updatedBy: 'user',
    };
    const sceneGraph = {
      nodes: [
        {
          id: 'sc-1',
          title: '雨夜茶室',
          role: 'normal',
          episodeId: 'ep-01',
          storyTime: 1,
          assetRefs: ['char-a', 'char-b'],
          location_refs: [],
          craftBlueprint: bp,
        },
      ],
      edges: [],
      lines: [],
    } as unknown as SceneGraph;

    const contract = compileChapterScreenwritingContext({
      episodeId: 'ep-01',
      sceneGraph,
      assetCards,
      relationshipGraph: graph,
    });
    expect(contract.onStageRelationStates?.map((r) => r.toId)).toEqual(['char-b']);
    const [md, audit] = [
      formatSceneExecutionContractMarkdown(contract),
      buildAntiCollapseAuditContext(
        {
          chapter_brief_input: { episodeId: 'ep-01' },
          scene_graph: sceneGraph,
          asset_cards: assetCards,
        },
        'ep-01',
      ),
    ];
    for (const kw of ['关系推进阀门', '只许言语试探，绝不表白', '沈青 ↔ 顾寒'])
      expect(md).toContain(kw);
    expect(md).not.toContain('路人甲');
    expect(audit).toContain('relationAdvanceCaps');
    expect(audit).toContain('SceneCraft.relation_advance_cap_breach');
    expect(
      serializeActorIsolatedViewForPrompt(
        buildActorIsolatedWorldView({
          actorId: 'char-a',
          actorName: '沈青',
          worldFacts: [],
          relationshipGraph: graph,
        }),
      ),
    ).toContain('心防=戒备(guarded)');
    const actions = extractRelationalGraphActionsFromWrites(
      [
        {
          slice: { id: 'ep-01:1', storyTime: 1, title: 'ch1' },
          subjects: [],
          patches: [
            {
              axis: 'relational',
              subjectId: 'char-a',
              path: '/relationship/char-b/emotionalOpenness',
              op: 'replace',
              value: 'ajar',
              summary: '防线松动',
            },
            {
              axis: 'relational',
              subjectId: 'char-a',
              path: '/relationship/char-c/emotionalOpenness',
              op: 'replace',
              value: 'closed',
              summary: '改写锁定边应被忽略',
            },
          ],
        },
      ],
      'ep-01',
      { existingGraph: graph, assetCards },
    );
    expect(actions).toEqual([
      expect.objectContaining({
        op: 'update_edge',
        edgeId: 'e-1',
        patch: expect.objectContaining({ emotionalOpenness: 'ajar' }),
      }),
    ]);
  });

  it('restrains welfare/intimacy heat-up unless breakthrough_allowed or unrestricted_erotica', () => {
    const defaults = createDefaultWritingRulesConfig();
    const wCfg = { ...defaults.platformCompliantWelfare, enabled: true, sandwichRelayS0ToS2: true };
    const baseRules = {
      bookDistributionProfile: 'public_serialized' as const,
      publicPlatformCeiling: { sex: 'S2' as const, violence: 'V2' as const },
      distributionPolicy: {
        distributionMode: 'public_platform' as const,
        chapterKind: 'normal' as const,
      },
      sceneContextText: '两人独处对视、呼吸交错',
    };
    expect(
      compilePlatformCompliantWelfare(wCfg, { ...baseRules, relationAdvanceCap: 'hold' }),
    ).toMatchObject({ heatUpTriggered: false, pacingRestrainedByRelationGate: true });
    const allowed = compilePlatformCompliantWelfare(wCfg, {
      ...baseRules,
      relationAdvanceCap: 'breakthrough_allowed',
      presentEmotionalOpenness: ['closed'],
    });
    expect(allowed.heatUpTriggered).toBe(true);
    expect(allowed.pacingRestrainedByRelationGate).toBeUndefined();

    const aCfg = { ...defaults.adultIntimacy, arousalGatePolicy: 'flexible_romance' as const };
    const aOpts = {
      bookDistributionProfile: 'adult_native_r18' as const,
      distributionPolicy: {
        distributionMode: 'internal_unlocked' as const,
        chapterKind: 'normal' as const,
      },
    };
    const guarded = compileAdultIntimacyEngine(aCfg, {
      ...aOpts,
      presentEmotionalOpenness: ['guarded'],
    });
    expect(guarded.pacingRestrainedByRelationGate).toBe(true);
    expect(guarded.engineRulesBlock).toContain('guarded/closed');
    const unrestricted = compileAdultIntimacyEngine(
      { ...aCfg, arousalGatePolicy: 'unrestricted_erotica' },
      { ...aOpts, presentEmotionalOpenness: ['closed'] },
    );
    expect(unrestricted.pacingRestrainedByRelationGate).toBeUndefined();
  });
});

describe('N4 (Agent Pure Verifier): Next Beat Cards Character Whitelist', () => {
  it('canonicalizes known IDs/names/aliases and flags fabricated characters', () => {
    const known = [
      { id: 'char-lin', name: '林渊', aliases: ['阿渊'] },
      { id: 'char-su', name: '苏微' },
    ];
    const card = {
      title: '茶楼试探',
      beatSummary: '阿渊与苏微借账本试探陌生人。',
      involvedCharacterIds: ['阿渊', 'char-su', '神秘路人王大锤'],
      hookPromiseId: 'prom-1',
      emotionShift: '戒备→暗流试探',
      respectsAdvanceCap: true,
    };
    expect(verifyNextBeatCardCharacters([card], known)[0]).toMatchObject({
      involvedCharacterIds: ['char-lin', 'char-su'],
      unknownCharactersFlagged: ['神秘路人王大锤'],
    });
    const raw =
      '<think>ok</think>```json\n[{"title":"A","beatSummary":"林渊排查。","involvedCharacterIds":["林渊","黑衣路人"],"emotionShift":"紧绷","respectsAdvanceCap":true}]\n```';
    expect(parseAndVerifyNextBeatCards(raw, known)[0]).toMatchObject({
      involvedCharacterIds: ['char-lin'],
      unknownCharactersFlagged: ['黑衣路人'],
    });
  });
});
