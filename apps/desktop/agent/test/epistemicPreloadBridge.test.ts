import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  formatWorldSimulationSheetForRevision,
  sceneNodeSchema,
  type AssetCard,
  type ChapterBrief,
  type SceneGraph,
} from '@closure/shared-contracts';
import type {
  CognitionSnapshot,
  TemporalFactLagRecord,
} from '@closure/shared-contracts/agent-tools';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import {
  compileEpistemicPartitionForGate,
  ensureClosedPrivateCognitionTags,
  loadTemporalFactsForPreload,
} from '../src/nodes/epistemicPreloadBridge';
import {
  loadWorldPatchesForEpistemicFallback,
  loadWorldPatchesForEpistemicFallbackAsync,
  resolveRunAllowAdult,
} from '../src/nodes/epistemicWorldPatchFallback';
import { compileWorldSimulationGate } from '../src/nodes/world-sim-precheck';
import { compileWritingMemory } from '../src/nodes/writing-memory';
import { buildDirectorSpatialAndWorldSimContext } from '../src/runtime/storyContextCompiler';
import type { RunSnapshot } from '../src/contracts/run';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCharacterCard(
  id: string,
  name: string,
  extra: Record<string, unknown> = {},
): AssetCard {
  return {
    id,
    type: 'character',
    name,
    status: 'active',
    ...extra,
  } as unknown as AssetCard;
}

describe('epistemicPreloadBridge & write-precheck epistemic partition', () => {
  it('compiles 3-character ensemble shared facts, private cognition blocks, conflict rumors, and temporal lag', () => {
    const cards: AssetCard[] = [
      makeCharacterCard('char_shen', '沈砚', {
        tier: 'core',
        npcAutonomy: { independentAgenda: '追查太医署毒药来源' },
      }),
      makeCharacterCard('char_zhou', '周衡', {
        tier: 'major',
        npcAutonomy: { independentAgenda: '借南门换防控制城防' },
      }),
      makeCharacterCard('char_su', '苏清'),
    ];
    const scene = sceneNodeSchema.parse({
      id: 'sc_1',
      episodeId: 'ep2',
      storyTime: 20,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['char_shen', 'char_zhou', 'char_su'],
    });
    const cognitionSnapshot: CognitionSnapshot = {
      characters: [
        {
          characterSubjectId: 'char_shen',
          facts: [
            {
              path: '/knows/城门封锁令',
              status: 'believes_true',
              value: '昨夜起南门戒严，禁止商队通行',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/密信真伪',
              status: 'believes_true',
              value: '已确认印鉴系伪造',
              hasReaderPerceivedLayer: false,
              acquisitionTier: 'WITNESS',
            },
            {
              path: '/knows/毒药来源',
              status: 'believes_true',
              value: '毒药出自太医署',
              hasReaderPerceivedLayer: false,
              acquisitionTier: 'ACTOR',
              conflictRumors: [
                {
                  rumorId: 'rumor:p_rumor_1',
                  factPath: '/knows/毒药来源',
                  claimedValue: '毒药乃北境商贩私带',
                  claimedTier: 'RUMOR_FALSE',
                  sourceSubjectId: 'char_zhou',
                  storyTime: 18,
                },
              ],
            },
          ],
        },
        {
          characterSubjectId: 'char_zhou',
          facts: [
            {
              path: '/knows/城门封锁令',
              status: 'believes_true',
              value: '昨夜起南门戒严，禁止商队通行',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/南门守将',
              status: 'believes_true',
              value: '李校尉',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/suspects/沈砚立场',
              status: 'suspects',
              value: '怀疑沈砚私通北境',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
        {
          characterSubjectId: 'char_su',
          facts: [
            {
              path: '/knows/城门封锁令',
              status: 'believes_true',
              value: '昨夜起南门戒严，禁止商队通行',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
      ],
    };
    const temporalFacts: TemporalFactLagRecord[] = [
      {
        factId: 'tf_guard_old',
        subjectKey: 'south_gate',
        subjectName: '南门',
        predicate: '南门守将',
        value: '李校尉',
        status: 'superseded',
        validFromChapterId: 'ch1',
        validFromOrdinal: 0,
        ratingScope: 'general',
      },
      {
        factId: 'tf_guard_new',
        subjectKey: 'south_gate',
        subjectName: '南门',
        predicate: '南门守将',
        value: '陈副将',
        status: 'confirmed',
        supersedesFactId: 'tf_guard_old',
        validFromChapterId: 'ch2',
        validFromOrdinal: 1,
        ratingScope: 'general',
      },
    ];

    const gate = compileWorldSimulationGate({
      episodeId: 'ep2',
      isColdStartFirstChapter: false,
      chapterScenes: [scene],
      brief: { goal: '三方于南门对峙' },
      assetCards: cards,
      cognitionSnapshot,
      temporalFacts,
      allowAdult: false,
      targetOrdinal: 1,
      hasActiveAtlas: false,
    });

    const sheet = gate.worldSimulationSheet!;
    expect(sheet).toBeDefined();
    expect(
      sheet.outdatedNpcAwareness?.some(
        (line) => line.includes('周衡') && line.includes('李校尉') && line.includes('陈副将'),
      ),
    ).toBe(true);
    expect(sheet.epistemicPartition?.sharedSceneFacts.map((f) => f.factKey)).toContain(
      '城门封锁令',
    );
    expect(sheet.epistemicPartition?.renderedMarkdown).toContain('【本场共知事实】');
    expect(sheet.epistemicPartition?.renderedMarkdown).toContain('<private_cognition of="沈砚">');
    expect(sheet.epistemicPartition?.renderedMarkdown).toContain('[真伪冲突张力]');
    expect(sheet.epistemicPartition?.renderedMarkdown).toContain('<private_cognition of="周衡">');
    expect(sheet.epistemicPartition?.renderedMarkdown).toContain('[蒙在鼓里/世界已变]');
    expect(sheet.summaryText).toContain('【本场共知事实】');
    expect(sheet.summaryText).toContain('<private_cognition of="沈砚">');
    expect(sheet.cognitionIsolation?.some((line) => line.includes('真伪冲突张力'))).toBe(true);
    expect(
      sheet.sceneAgendaSubtexts?.some(
        (s) =>
          s.actorId === 'char_shen' && s.cognitiveBlindSpots?.some((b) => b.includes('真伪冲突')),
      ),
    ).toBe(true);
  });

  it('enforces EffectiveRatingTrack all-ages physical anti-side-channel filtering', () => {
    const cards: AssetCard[] = [
      makeCharacterCard('char_a', '沈砚'),
      makeCharacterCard('char_b', '周衡'),
    ];
    const cognitionSnapshot: CognitionSnapshot = {
      characters: [
        {
          characterSubjectId: 'char_a',
          facts: [
            {
              path: '/knows/密约',
              status: 'believes_true',
              value: '城北交接暗号',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/adult_secret',
              status: 'believes_true',
              value: '<!-- ADULT_ONLY --> 密室私密交易',
              hasReaderPerceivedLayer: false,
              conflictRumors: [
                {
                  rumorId: 'rumor:adult_1',
                  factPath: '/knows/adult_secret',
                  claimedValue: 'rating_scope: adult_only 传言',
                  claimedTier: 'RUMOR_FALSE',
                  storyTime: 5,
                },
              ],
            },
          ],
        },
        {
          characterSubjectId: 'char_b',
          facts: [
            {
              path: '/knows/密约',
              status: 'believes_true',
              value: '城北交接暗号',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/adult_secret',
              status: 'believes_true',
              value: '<!-- ADULT_ONLY --> 密室私密交易',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
      ],
    };
    const temporalFacts: TemporalFactLagRecord[] = [
      {
        factId: 'tf_adult_1',
        subjectKey: 'char_b',
        subjectName: '周衡',
        predicate: '私密关系',
        value: '旧私密态',
        status: 'superseded',
        ratingScope: 'adult_only',
      },
      {
        factId: 'tf_adult_2',
        subjectKey: 'char_b',
        subjectName: '周衡',
        predicate: '私密关系',
        value: '新私密态',
        status: 'confirmed',
        supersedesFactId: 'tf_adult_1',
        ratingScope: 'adult_only',
      },
    ];

    const res = compileEpistemicPartitionForGate({
      assetCards: cards,
      onStageCharacterIds: new Set(['char_a', 'char_b']),
      cognitionSnapshot,
      temporalFacts,
      allowAdult: false,
    });

    expect(res.outdatedNpcAwareness).toBeUndefined();
    const md = res.epistemicPartition?.renderedMarkdown ?? '';
    expect(md).toContain('城北交接暗号');
    expect(md).not.toContain('ADULT_ONLY');
    expect(md).not.toContain('密室私密交易');
    expect(md).not.toContain('adult_secret');
    expect(md).not.toContain('私密');
  });

  it('00000 sandbox invariant: returns [] and creates zero files when project.sqlite is missing', () => {
    const emptyProjDir = makeTempDir('closure-sandbox-00000-');
    const facts = loadTemporalFactsForPreload({
      projectPath: emptyProjDir,
      allowAdult: false,
      targetOrdinal: 3,
    });
    expect(facts).toEqual([]);
    expect(existsSync(path.join(emptyProjDir, WORKSPACE_DIRECTORY_NAME))).toBe(false);
    expect(existsSync(path.join(emptyProjDir, WORKSPACE_DIRECTORY_NAME, 'project.sqlite'))).toBe(
      false,
    );
  });

  it('reads project_temporal_facts in readonly SQLite fallback with allowAdult SQL filter and anti-spoiler cutoff', () => {
    const projDir = makeTempDir('closure-readonly-ledger-');
    const wsDir = path.join(projDir, WORKSPACE_DIRECTORY_NAME);
    mkdirSync(wsDir, { recursive: true });
    const dbPath = path.join(wsDir, 'project.sqlite');

    const req = createRequire(import.meta.url);
    const BetterSqlite3 = req('better-sqlite3') as typeof import('better-sqlite3');
    const db = new BetterSqlite3(dbPath);
    try {
      db.exec(`
        CREATE TABLE project_temporal_facts (
          fact_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL DEFAULT '',
          subject_key TEXT NOT NULL,
          subject_name TEXT NOT NULL,
          predicate TEXT NOT NULL,
          fact_kind TEXT NOT NULL DEFAULT 'state',
          value TEXT NOT NULL,
          valid_from_chapter_id TEXT,
          status TEXT NOT NULL,
          supersedes_fact_id TEXT,
          rating_scope TEXT NOT NULL DEFAULT 'general',
          created_at_ms INTEGER NOT NULL DEFAULT 1,
          updated_at_ms INTEGER NOT NULL DEFAULT 1
        );
      `);
      const ins = db.prepare(
        `INSERT INTO project_temporal_facts
         (fact_id, subject_key, subject_name, predicate, value, valid_from_chapter_id, status, supersedes_fact_id, rating_scope)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      ins.run('f1', 'gate', '南门', '守将', '李校尉', 'ch1', 'superseded', null, 'general');
      ins.run('f2', 'gate', '南门', '守将', '陈副将', 'ch2', 'confirmed', 'f1', 'general');
      ins.run('f3', 'gate', '南门', '守将', '未来守将', 'ch3', 'confirmed', 'f2', 'general');
      ins.run('f_rej', 'gate', '南门', '守将', '废案守将', 'ch1', 'rejected', null, 'general');
      ins.run(
        'f_adult',
        'room',
        '密室',
        '私情',
        '成人秘密',
        'ch1',
        'confirmed',
        null,
        'adult_only',
      );
    } finally {
      db.close();
    }

    const allAges = loadTemporalFactsForPreload({
      projectPath: projDir,
      allowAdult: false,
      targetOrdinal: 1,
      orderedChapterIds: ['ch1', 'ch2', 'ch3'],
    });
    expect(allAges.map((f) => f.factId).sort()).toEqual(['f1', 'f2']);

    const adultAllowed = loadTemporalFactsForPreload({
      projectPath: projDir,
      allowAdult: true,
      targetOrdinal: 1,
      orderedChapterIds: ['ch1', 'ch2', 'ch3'],
    });
    expect(adultAllowed.map((f) => f.factId).sort()).toEqual(['f1', 'f2', 'f_adult']);
  });

  it('strips __epistemicTiers/__conflictRumors from worldSnapshotDigest & onStageCharacters and appends conflict rumors to cognitionDigest', async () => {
    const projDir = makeTempDir('closure-wm-epistemic-');
    const run: RunSnapshot = {
      runId: 'run_1',
      projectPath: projDir,
      status: 'running',
      requirement: 'ep2',
      artifacts: {
        world_state_snapshot: {
          at: 10,
          subjects: [
            {
              subjectId: 'char_shen',
              state: {
                location: '南门',
                __epistemicTiers: { '/knows/毒药来源': 'ACTOR' },
                __conflictRumors: { '/knows/毒药来源': [{ rumorId: 'r1' }] },
              },
            },
          ],
        },
        cognition_snapshot: {
          characters: [
            {
              characterSubjectId: 'char_shen',
              facts: [
                {
                  path: '/knows/毒药来源',
                  status: 'believes_true',
                  value: '出自太医署',
                  conflictRumors: [{ claimedValue: '北境商贩私带', summary: '北境流言' }],
                },
              ],
            },
          ],
        },
      },
      nodeResults: [],
      errors: [],
      startedAt: new Date().toISOString(),
    };

    const packet = await compileWritingMemory({ run, episodeId: 'ep2', brief: { goal: '查案' } });
    expect(packet.prefetchedWorld?.stateDigest).toContain('南门');
    expect(packet.prefetchedWorld?.stateDigest).not.toContain('__epistemicTiers');
    expect(packet.prefetchedWorld?.stateDigest).not.toContain('__conflictRumors');
    expect(packet.prefetchedWorld?.cognitionDigest).toContain('冲突谣言:1条');

    const gate = compileWorldSimulationGate({
      episodeId: 'ep2',
      isColdStartFirstChapter: false,
      chapterScenes: [],
      brief: { goal: '查案' },
      worldStateSnapshot: run.artifacts['world_state_snapshot'],
      hasActiveAtlas: false,
    });
    expect(gate.worldSimulationSheet?.onStageCharacters?.join('\n')).not.toContain(
      '__epistemicTiers',
    );
    expect(gate.worldSimulationSheet?.onStageCharacters?.join('\n')).not.toContain(
      '__conflictRumors',
    );
  });

  it('mounts epistemicPartition and outdatedNpcAwareness into director spatial/worldSim context', () => {
    const cards: AssetCard[] = [
      makeCharacterCard('char_shen', '沈砚'),
      makeCharacterCard('char_zhou', '周衡'),
    ];
    const scene = sceneNodeSchema.parse({
      id: 'sc_dir',
      episodeId: 'ep2',
      storyTime: 10,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['char_shen', 'char_zhou'],
    });
    const out = buildDirectorSpatialAndWorldSimContext({
      projectPath: '',
      episodeId: 'ep2',
      effectiveEpisodeIds: ['ep2'],
      chapterNodes: [scene],
      initialArtifacts: {
        asset_cards: cards,
        world_simulation_sheet: {
          outdatedNpcAwareness: ['周衡 仍以为「守将=李校尉」，不知世界已变更为「守将=陈副将」'],
          epistemicPartition: {
            renderedMarkdown:
              '【本场共知事实】\n- 城门戒严\n\n【角色私有认知分舱】\n<private_cognition of="沈砚">\n- [独知] 印鉴伪造\n</private_cognition>',
          },
        },
      },
    });
    expect(out).toContain('private_cognition of="沈砚"');
    expect(out).toContain('周衡 仍以为');
  });

  it('never leaves unclosed or partial <private_cognition> tags when outer budgets truncate summaryText or director context', () => {
    const assertBalancedPrivateTags = (text: string) => {
      const opens = text.match(/<private_cognition\b[^>]*>/g) ?? [];
      const closes = text.match(/<\/private_cognition>/g) ?? [];
      expect(opens.length).toBe(closes.length);
      expect(text).not.toMatch(/<\/?private_cognition\b(?![^>]*>)/);
    };

    const midSectionCut = [
      '【角色私有认知分舱】',
      '<private_cognition of="沈砚">',
      '- [独知] 密信真伪：已确认印鉴系伪造…',
      '【到期伏笔与禁忌红线】',
      '- [伏笔:payoff] 城门暗号兑现',
    ].join('\n');
    const fixedMid = ensureClosedPrivateCognitionTags(midSectionCut, 200);
    assertBalancedPrivateTags(fixedMid);
    expect(fixedMid).toContain('</private_cognition>\n【到期伏笔与禁忌红线】');

    const partialTail = ensureClosedPrivateCognitionTags(
      '<private_cognition of="沈砚">\n- [独知] 印鉴伪造\n</private_cogn…',
      120,
    );
    assertBalancedPrivateTags(partialTail);
    expect(partialTail).toContain('<private_cognition of="沈砚">');

    const danglingOpen = ensureClosedPrivateCognitionTags(
      '【本场共知事实】\n- 城门戒严\n<private_cognition of="周…',
      120,
    );
    assertBalancedPrivateTags(danglingOpen);
    expect(danglingOpen).not.toContain('周…');

    const heavyFacts = Array.from({ length: 12 }, (_, i) => ({
      path: `/knows/机密情报_${i}`,
      status: 'believes_true' as const,
      value: `关于第${i}处暗桩与密道布防的详细情况说明_${'甲乙丙丁戊己庚辛'.repeat(6)}`,
      hasReaderPerceivedLayer: false,
    }));
    const heavyCards: AssetCard[] = [
      makeCharacterCard('char_shen', '沈砚'),
      makeCharacterCard('char_zhou', '周衡'),
    ];
    const heavyScene = sceneNodeSchema.parse({
      id: 'sc_heavy',
      episodeId: 'ep2',
      storyTime: 30,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['char_shen', 'char_zhou'],
    });
    const gate = compileWorldSimulationGate({
      episodeId: 'ep2',
      isColdStartFirstChapter: false,
      chapterScenes: [heavyScene],
      brief: {
        goal: '高密情报对峙',
        mustHide: '严禁泄露底牌'.repeat(40),
        doNotWrite: '严禁剧透后章'.repeat(40),
      },
      assetCards: heavyCards,
      cognitionSnapshot: {
        characters: [
          { characterSubjectId: 'char_shen', facts: heavyFacts },
          { characterSubjectId: 'char_zhou', facts: heavyFacts.slice(0, 6) },
        ],
      },
      taboos: Array.from({ length: 6 }, (_, i) => `禁忌红线${i}：${'不可违背'.repeat(30)}`),
      userConstraints: Array.from(
        { length: 6 },
        (_, i) => `作者约束${i}：${'必须遵守'.repeat(30)}`,
      ),
      hasActiveAtlas: false,
      allowAdult: false,
    });
    expect(gate.worldSimulationSheet?.summaryText.length).toBeLessThanOrEqual(3200);
    assertBalancedPrivateTags(gate.worldSimulationSheet?.summaryText ?? '');

    const dirOut = buildDirectorSpatialAndWorldSimContext({
      projectPath: '',
      episodeId: 'ep2',
      effectiveEpisodeIds: ['ep2'],
      chapterNodes: [heavyScene],
      initialArtifacts: {
        asset_cards: heavyCards,
        world_sim_v2_undercurrent_collisions: Array.from({ length: 4 }, (_, i) => ({
          sourceKind: 'actor_clock',
          sourceId: `clk_${i}`,
          sourceLabel: `暗流${i}`,
          whatIsHappeningOffstage: `幕后势力正在调动兵马与粮草_${'暗流涌动'.repeat(45)}`,
          howItMayCollideWithScene: `将在本场正面碰撞_${'冲突升级'.repeat(30)}`,
          collisionUrgency: 'imminent',
        })),
        world_simulation_sheet: {
          epistemicPartition: {
            renderedMarkdown: [
              '【本场共知事实】',
              '- 城门戒严',
              '<private_cognition of="沈砚">',
              '- [独知] 密信真伪：已确认印鉴系伪造且查明内鬼线索',
              '- [独知] 密道暗门位置在城南旧仓地窖之下',
              '</private_cognition>',
              '<private_cognition of="周衡">',
              '- [误判/怀疑] 怀疑沈砚私通北境并准备在南门设伏拦截',
              '</private_cognition>',
            ].join('\n'),
          },
        },
      },
    });
    expect(dirOut.length).toBeLessThanOrEqual(2200);
    assertBalancedPrivateTags(dirOut);
  });

  it('consumes pre-injected world_patches_snapshot end-to-end in brief-compiler & director context with strict all-ages, anti-spoiler, tool fallback, and 00000 zero-side-effect guards', async () => {
    const sandboxDir = makeTempDir('closure-patch-sandbox-00000-');
    expect(
      loadWorldPatchesForEpistemicFallback({
        projectPath: sandboxDir,
        allowAdult: false,
        targetOrdinal: 1,
        orderedChapterIds: ['ch1', 'ch2', 'ch3'],
      }),
    ).toEqual([]);
    expect(
      await loadWorldPatchesForEpistemicFallbackAsync({
        projectPath: sandboxDir,
        allowAdult: false,
        targetOrdinal: 1,
        orderedChapterIds: ['ch1', 'ch2', 'ch3'],
      }),
    ).toEqual([]);
    expect(existsSync(path.join(sandboxDir, WORKSPACE_DIRECTORY_NAME))).toBe(false);

    const worldPatchesSnapshot = {
      version: 1,
      source: 'central_world_db',
      allowAdult: true,
      targetOrdinal: 2,
      patches: [
        {
          id: 'wp_1',
          sliceId: 'ch1:s1',
          chapterId: 'ch1',
          axis: 'physical',
          subjectId: 'south_gate',
          subjectLabel: '南门',
          path: '/南门守将',
          op: 'replace',
          value: '李校尉',
          source: 'derived',
          summary: '初任守将',
          storyTime: 10,
          ratingScope: 'general',
        },
        {
          id: 'wp_2',
          sliceId: 'ch2:s1',
          chapterId: 'ch2',
          axis: 'physical',
          subjectId: 'south_gate',
          subjectLabel: '南门',
          path: '/南门守将',
          op: 'replace',
          value: '陈副将',
          source: 'derived',
          summary: '换防新将',
          storyTime: 20,
          ratingScope: 'general',
        },
        {
          id: 'wp_future',
          sliceId: 'ch3:s1',
          chapterId: 'ch3',
          axis: 'physical',
          subjectId: 'south_gate',
          subjectLabel: '南门',
          path: '/南门守将',
          op: 'replace',
          value: '未来守将',
          source: 'derived',
          summary: '未来换防',
          storyTime: 30,
          ratingScope: 'general',
        },
        {
          id: 'wp_cog',
          sliceId: 'ch1:s1',
          chapterId: 'ch1',
          axis: 'cognitive',
          subjectId: 'char_zhou',
          path: '/knows/南门守将',
          op: 'replace',
          value: '李校尉',
          source: 'derived',
          summary: '周衡旧知',
          storyTime: 10,
          ratingScope: 'general',
        },
        {
          id: 'wp_adult_1',
          sliceId: 'ch1:s1',
          chapterId: 'ch1',
          axis: 'relational',
          subjectId: 'char_zhou',
          path: '/密室私情',
          op: 'replace',
          value: '旧私密态',
          source: 'derived',
          summary: '成人旧态',
          storyTime: 10,
          ratingScope: 'adult_only',
        },
        {
          id: 'wp_adult_2',
          sliceId: 'ch2:s1',
          chapterId: 'ch2',
          axis: 'relational',
          subjectId: 'char_zhou',
          path: '/密室私情',
          op: 'replace',
          value: '新私密态',
          source: 'derived',
          summary: '成人新态',
          storyTime: 20,
          ratingScope: 'adult_only',
        },
      ],
    };

    const allAgesPatches = loadWorldPatchesForEpistemicFallback({
      artifacts: { world_patches_snapshot: worldPatchesSnapshot },
      allowAdult: false,
      targetOrdinal: 1,
      orderedChapterIds: ['ch1', 'ch2', 'ch3'],
      orderedEpisodeIds: ['ep1', 'ep2', 'ep3'],
    });
    expect(allAgesPatches.map((p) => p.id)).toEqual(['wp_1', 'wp_2', 'wp_cog']);
    expect(allAgesPatches.some((p) => p.id === 'wp_future')).toBe(false);
    expect(allAgesPatches.some((p) => p.id.startsWith('wp_adult'))).toBe(false);

    const adultPatches = loadWorldPatchesForEpistemicFallback({
      artifacts: { world_patches_snapshot: worldPatchesSnapshot },
      allowAdult: true,
      targetOrdinal: 1,
      orderedChapterIds: ['ch1', 'ch2', 'ch3'],
      orderedEpisodeIds: ['ep1', 'ep2', 'ep3'],
    });
    expect(adultPatches.map((p) => p.id)).toContain('wp_adult_2');
    expect(adultPatches.some((p) => p.id === 'wp_future')).toBe(false);

    let toolCalls = 0;
    const fromSnapshotAsync = await loadWorldPatchesForEpistemicFallbackAsync({
      artifacts: { world_patches_snapshot: worldPatchesSnapshot },
      allowAdult: false,
      targetOrdinal: 1,
      orderedChapterIds: ['ch1', 'ch2', 'ch3'],
      fetchViaTool: async () => {
        toolCalls += 1;
        return [];
      },
    });
    expect(toolCalls).toBe(0);
    expect(fromSnapshotAsync.map((p) => p.id)).toEqual(['wp_1', 'wp_2', 'wp_cog']);

    const fromToolAsync = await loadWorldPatchesForEpistemicFallbackAsync({
      artifacts: {},
      allowAdult: false,
      targetOrdinal: 1,
      orderedChapterIds: ['ch1', 'ch2', 'ch3'],
      fetchViaTool: async () => {
        toolCalls += 1;
        return [
          {
            id: 'wp_tool_1',
            sliceId: 'ch1:s1',
            subjectId: 'south_gate',
            axis: 'physical',
            path: '/南门守将',
            op: 'replace',
            value: '李校尉',
            storyTime: 10,
            source: 'derived',
          },
          {
            id: 'wp_tool_future',
            sliceId: 'ch3:s1',
            subjectId: 'south_gate',
            axis: 'physical',
            path: '/南门守将',
            op: 'replace',
            value: '未来守将',
            storyTime: 30,
            source: 'derived',
          },
        ];
      },
    });
    expect(toolCalls).toBe(1);
    expect(fromToolAsync.map((p) => p.id)).toEqual(['wp_tool_1']);

    const cards: AssetCard[] = [
      makeCharacterCard('char_zhou', '周衡'),
      makeCharacterCard('char_shen', '沈砚'),
    ];
    const sceneEp2 = sceneNodeSchema.parse({
      id: 'sc_ep2',
      episodeId: 'ep2',
      storyTime: 25,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['char_zhou', 'char_shen'],
    });
    const sceneGraph: SceneGraph = { nodes: [sceneEp2], edges: [], lines: [] };
    const cognitionSnapshot: CognitionSnapshot = {
      characters: [
        {
          characterSubjectId: 'char_zhou',
          facts: [
            {
              path: '/knows/南门守将',
              status: 'believes_true',
              value: '李校尉',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/密室私情',
              status: 'believes_true',
              value: '旧私密态',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
        {
          characterSubjectId: 'char_shen',
          facts: [
            {
              path: '/knows/南门守将',
              status: 'believes_true',
              value: '陈副将',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
      ],
    };

    const briefNode = createBriefCompilerNode();
    const briefRes = await briefNode.run({
      requirement: 'ep2',
      run: {
        runId: 'run_fallback_1',
        projectPath: sandboxDir,
        status: 'running',
        requirement: 'ep2',
        artifacts: {
          chapter_brief_input: { episodeId: 'ep2', brief: { goal: '南门对峙' } },
          scene_graph: sceneGraph,
          asset_cards: cards,
          cognition_snapshot: cognitionSnapshot,
          world_patches_snapshot: worldPatchesSnapshot,
          episode_outlines: [
            { id: 'ep1', index: 0, title: '第一章' },
            { id: 'ep2', index: 1, title: '第二章' },
            { id: 'ep3', index: 2, title: '第三章' },
          ],
          novel_chapters: [
            { id: 'ch1', title: '第一章', sort_order: 0 },
            { id: 'ch2', title: '第二章', sort_order: 1 },
            { id: 'ch3', title: '第三章', sort_order: 2 },
          ],
        },
        nodeResults: [],
        errors: [],
        startedAt: new Date().toISOString(),
      },
      abort: new AbortController().signal,
    });
    const compiledBrief = briefRes.artifact as ChapterBrief;
    const sheet = compiledBrief.worldSimulationSheet;
    expect(sheet).toBeDefined();
    expect(
      sheet?.outdatedNpcAwareness?.some(
        (line) => line.includes('周衡') && line.includes('李校尉') && line.includes('陈副将'),
      ),
    ).toBe(true);
    expect(sheet?.summaryText).toContain('[蒙在鼓里/世界已变]');
    expect(sheet?.summaryText).not.toContain('未来守将');
    expect(sheet?.summaryText).not.toContain('新私密态');

    const dirContext = buildDirectorSpatialAndWorldSimContext({
      projectPath: sandboxDir,
      episodeId: 'ep2',
      effectiveEpisodeIds: ['ep2'],
      chapterNodes: [sceneEp2],
      sceneGraph,
      initialArtifacts: {
        asset_cards: cards,
        cognition_snapshot: cognitionSnapshot,
        world_patches_snapshot: worldPatchesSnapshot,
        episode_outlines: [
          { id: 'ep1', index: 0, title: '第一章' },
          { id: 'ep2', index: 1, title: '第二章' },
          { id: 'ep3', index: 2, title: '第三章' },
        ],
        novel_chapters: [
          { id: 'ch1', title: '第一章', sort_order: 0 },
          { id: 'ch2', title: '第二章', sort_order: 1 },
          { id: 'ch3', title: '第三章', sort_order: 2 },
        ],
        read_context: {
          h: { kind: 'chapter-bounded' },
          t: { kind: 'ordinal-bound', ceiling: 25 },
          pov: { kind: 'author' },
          target: { targetOrdinal: 1 },
        },
      },
    });
    expect(dirContext).toContain('周衡');
    expect(dirContext).toContain('陈副将');
    expect(dirContext).not.toContain('未来守将');
    expect(dirContext).not.toContain('新私密态');
    expect(existsSync(path.join(sandboxDir, WORKSPACE_DIRECTORY_NAME))).toBe(false);
  });

  it('derives runtime allowAdult Fail-Closed via resolveRunAllowAdult for formatWorldSimulationSheetForRevision', () => {
    expect(resolveRunAllowAdult({ artifacts: {} })).toBe(false);
    expect(
      resolveRunAllowAdult({
        artifacts: { book_distribution_profile: 'public_serialized' },
      }),
    ).toBe(false);
    expect(
      resolveRunAllowAdult({
        artifacts: { book_distribution_profile: 'dual_track_hybrid' },
      }),
    ).toBe(false);
    expect(
      resolveRunAllowAdult({
        artifacts: {
          book_distribution_profile: 'dual_track_hybrid',
          chapter_distribution_policy: { distributionMode: 'internal_unlocked' },
        },
      }),
    ).toBe(true);
    expect(
      resolveRunAllowAdult({
        artifacts: { book_distribution_profile: 'adult_native_r18' },
      }),
    ).toBe(true);

    const truncatedSheet = {
      summaryText: '【空间与局势】短摘要',
      outdatedNpcAwareness: ['周衡仍以为「[adult_only] 密室旧态」，不知已变为「新态」'],
    };
    expect(
      formatWorldSimulationSheetForRevision(truncatedSheet, {
        allowAdult: resolveRunAllowAdult({
          artifacts: { book_distribution_profile: 'public_serialized' },
        }),
      }),
    ).not.toContain('密室旧态');
    expect(
      formatWorldSimulationSheetForRevision(truncatedSheet, {
        allowAdult: resolveRunAllowAdult({
          artifacts: { book_distribution_profile: 'adult_native_r18' },
        }),
      }),
    ).toContain('密室旧态');
  });
});
