import { describe, expect, it } from 'vitest';
import { promiseRegistrySchema, type SceneGraph } from '@closure/shared-contracts';
import {
  assembleSceneWeightSignals,
  assessChapterImportance,
  extractGenreCommitments,
  scanGoldenOpeningCastBudget,
} from '../src/tool/batch-signals';

// ─────────────────────────────────────────────────────────────────────────────
// Story 3.5 Step 3：SceneWeightSignal L1 信号汇编（纯代码机械事实——零语义判断红线）。
// 各信号源（anchor / Promise 节拍 / 情绪峰 / InfoRelease / world-state 在场 / 大纲丰富度降级）。
// ─────────────────────────────────────────────────────────────────────────────

const FULL_EPISODE = {
  id: 'ep1',
  index: 1,
  title: '第1章',
  summary: '摘要',
  purpose: '目的',
  core_event: '核心事件',
  hook: '钩子',
  emotional_beats: ['紧张'],
  pacing_beats: ['推进'],
  foreshadowing: ['信物'],
  payoffs: [],
  character_progressions: [],
  status: 'planned' as const,
  dependsOn: [],
};

function makeGraph(): SceneGraph {
  return {
    nodes: [
      {
        id: 's-heavy',
        lineTags: ['main'],
        episodeId: 'ep1',
        storyTime: 3,
        storyTimeLabel: '第3日黄昏',
        presentationOrder: { chapter: 1, pos: 0 },
        role: 'core-anchor',
        outcomeType: '惨胜',
        pacingRole: '高潮',
        assetRefs: ['char-a', 'char-b'],
      },
      {
        id: 's-plain',
        lineTags: ['main'],
        episodeId: 'ep1',
        storyTime: 4,
        presentationOrder: { chapter: 1, pos: 1 },
        role: 'normal',
      },
    ],
    edges: [
      { id: 'e1', from: 's-plain', to: 's-heavy', type: 'CAUSAL' },
      { id: 'e2', from: 's-heavy', to: 's-plain', type: 'CAUSAL' },
      { id: 'e3', from: 's-heavy', to: 'nowhere', type: 'SUSPENSE' },
    ],
    lines: [{ id: 'main', name: '主线' }],
    art_overrides: [],
    version: 0,
    updatedBy: 'user',
  } as SceneGraph;
}

describe('Story 3.5 — assembleSceneWeightSignals', () => {
  it('各信号源齐备：结构 + Promise 节拍 + 逾期 + 情绪 + 信息释放 + world-state 在场', () => {
    const signals = assembleSceneWeightSignals(
      {
        sceneGraph: makeGraph(),
        episodeOutlines: [FULL_EPISODE],
        promiseRegistry: promiseRegistrySchema.parse({
          promises: [
            {
              id: 'p1',
              title: '身世之谜',
              summary: '读者被许诺主角身世将揭晓',
              status: 'open',
              deadlineEpisodeId: 'ep1',
            },
            { id: 'p2', title: '已兑现', summary: '已兑现的承诺', status: 'fulfilled' },
          ],
          beats: [
            { id: 'bt1', promiseId: 'p1', sceneRef: 's-heavy', kind: 'payoff' },
            { id: 'bt2', promiseId: 'p2', sceneRef: 's-other', kind: 'plant' },
          ],
        }),
        emotionCurve: {
          unit: 'scene',
          points: [
            {
              refId: 's-heavy',
              sceneMood: '紧张',
              sceneVad: { v: -0.4, a: 0.8, d: -0.2 },
              characters: [{ characterId: 'char-a', emotion: '恐惧', emotionEnd: '决意' }],
            },
          ],
          emotional_promises: [],
          catharsis_points: [],
        },
        infoReleaseMap: {
          entries: [
            {
              id: 'ir1',
              sceneRef: 's-heavy',
              reveal: ['真相A'],
              withhold: ['秘密B', '秘密C'],
              directive: { mode: 'sustain_unknown', actions: ['withhold'] },
            },
            { id: 'ir2', sceneRef: 's-heavy', reveal: ['线索D'] },
          ],
          version: 0,
          updatedBy: 'agent',
        },
        worldStatePatchCounts: new Map([
          ['char-a', 7],
          ['char-b', 0],
          ['ghost', 3],
        ]),
      },
      ['s-heavy', 's-plain'],
      { 's-heavy': 'ch-1', 's-plain': 'ch-1' },
    );

    expect(signals).toHaveLength(2);
    const heavy = signals[0];
    expect(heavy.sceneId).toBe('s-heavy');
    expect(heavy.chapterId).toBe('ch-1');
    expect(heavy.anchorType).toBe('core-anchor');
    expect(heavy.outcomeType).toBe('惨胜');
    expect(heavy.pacingRole).toBe('高潮');
    // 因果边计数（in 1 + out 2；e3 的 to 不在 sceneIds 但 from 在 → 计）。
    expect(heavy.causalEdgeCount).toBe(3);
    // Promise 节拍：只收 sceneRef 命中场（bt2 属 s-other 不收）。
    expect(heavy.promiseBeats).toEqual([
      { promiseId: 'p1', kind: 'payoff', promiseTitle: '身世之谜' },
    ]);
    // 逾期：open + deadlineEpisodeId === 本场 episode。
    expect(heavy.promiseDueTitles).toEqual(['身世之谜']);
    // 情绪投影。
    expect(heavy.emotion?.sceneMood).toBe('紧张');
    expect(heavy.emotion?.characters).toEqual([
      { characterId: 'char-a', emotion: '恐惧', emotionEnd: '决意' },
    ]);
    // 信息释放。
    expect(heavy.infoRelease).toEqual({
      entryCount: 2,
      modes: ['sustain_unknown'],
      revealCount: 2,
      withholdCount: 2,
    });
    // world-state 在场（char-a 有历史；char-b 0 不列；ghost 非 assetRefs 不列）。
    expect(heavy.worldStateSubjects).toEqual([{ subjectId: 'char-a', patchCount: 7 }]);
    // 丰富度：episode 8 信号（summary/purpose/core_event/hook/4 beats 数组）≥5 + 场细节 4 ≥2 → rich。
    expect(heavy.outlineRichness).toBe('rich');

    const plain = signals[1];
    expect(plain.anchorType).toBeUndefined();
    expect(plain.promiseBeats).toEqual([]);
    expect(plain.emotion).toBeUndefined();
    expect(plain.infoRelease).toBeUndefined();
    expect(plain.worldStateSubjects).toEqual([]);
    expect(plain.causalEdgeCount).toBe(2);
  });

  it('数据源全缺 → graceful 降级（outlineRichness=none，无假数据）', () => {
    const signals = assembleSceneWeightSignals({ sceneGraph: makeGraph() }, ['s-heavy']);
    const s = signals[0];
    expect(s.promiseBeats).toEqual([]);
    expect(s.promiseDueTitles).toEqual([]);
    expect(s.emotion).toBeUndefined();
    expect(s.infoRelease).toBeUndefined();
    expect(s.worldStateSubjects).toEqual([]);
    // 无 episode outline → none（大纲鲁棒信号：leader 降级靠题材承诺+正文+world state 判）。
    expect(s.outlineRichness).toBe('none');
  });

  it('大纲丰富度三档：sparse（部分字段）vs rich（阈值齐）', () => {
    const sparseEpisode = {
      ...FULL_EPISODE,
      core_event: undefined,
      hook: undefined,
      emotional_beats: [],
      pacing_beats: [],
      foreshadowing: [],
    };
    const signals = assembleSceneWeightSignals(
      { sceneGraph: makeGraph(), episodeOutlines: [sparseEpisode] },
      ['s-heavy', 's-plain'],
    );
    // s-heavy：episode 信号 3（summary/purpose/progressions? no—progressions []）→ 实际 summary+purpose=2 <5 → sparse；
    // s-plain：episode 同 2 + 场细节 0 → sparse（episode 存在即非 none）。
    expect(signals[0].outlineRichness).toBe('sparse');
    expect(signals[1].outlineRichness).toBe('sparse');
  });

  it('schema 校验通过（SceneWeightSignal 契约形态）', async () => {
    const { sceneWeightSignalSchema } = await import('@closure/shared-contracts');
    const signals = assembleSceneWeightSignals({ sceneGraph: makeGraph() }, ['s-heavy']);
    for (const s of signals) {
      expect(sceneWeightSignalSchema.safeParse(s).success).toBe(true);
    }
  });
});

describe('Story 3.5 — extractGenreCommitments', () => {
  it('抽 creative_brief.commitments（滤空条目）；缺 → []', () => {
    expect(
      extractGenreCommitments({
        commitments: [
          { type: 'HE', content: '圆满结局' },
          { type: '', content: 'x' },
        ],
      }),
    ).toEqual([{ type: 'HE', content: '圆满结局' }]);
    expect(extractGenreCommitments(undefined)).toEqual([]);
    expect(extractGenreCommitments({})).toEqual([]);
  });
});

describe('Wave 8A.2 — scanGoldenOpeningCastBudget（黄金前三章具名人物 ≤ 5 非阻断扫描）', () => {
  const openingEpisodes = [
    {
      id: 'ep-1',
      index: 0,
      title: '第1章',
      unit_ref: 'u-open',
      character_progressions: [
        { characterId: 'c-hero', from: '忍辱', to: '决意反击' },
        { characterId: 'c-rival', from: '嚣张', to: '起疑' },
      ],
    },
    {
      id: 'ep-2',
      index: 1,
      title: '第2章',
      unit_ref: 'u-open',
      character_progressions: [{ characterId: 'c-mentor', from: '观望', to: '出手' }],
    },
    {
      id: 'ep-3',
      index: 2,
      title: '第3章',
      unit_ref: 'u-open',
      character_progressions: [],
    },
    {
      id: 'ep-4',
      index: 3,
      title: '第4章（窗口外，不应计入）',
      character_progressions: [{ characterId: 'c-late', from: '登场', to: '结盟' }],
    },
  ];

  const baseCards = [
    {
      id: 'c-hero',
      type: 'character',
      name: '林渊',
      characterTier: 'S',
      basics: { functionalRole: '情绪人物' },
    },
    {
      id: 'c-rival',
      type: 'character',
      name: '周厉',
      characterTier: 'A',
      basics: { functionalRole: '冲突人物' },
    },
    {
      id: 'c-mentor',
      type: 'character',
      name: '陆婆婆',
      characterTier: 'A',
      basics: { functionalRole: '方法人物' },
    },
    {
      id: 'c-ally',
      type: 'character',
      name: '沈青',
      characterTier: 'B',
      basics: { functionalRole: '任务人物' },
    },
    {
      id: 'c-gossip',
      type: 'character',
      name: '王掌柜',
      characterTier: 'B',
      basics: { functionalRole: '背景人物' },
    },
    {
      id: 'c-extra-named',
      type: 'character',
      name: '赵门卫',
      characterTier: 'B',
      basics: { functionalRole: '背景人物' },
    },
    { id: 'c-tier-c', type: 'character', name: '甲乙丙路人', characterTier: 'C' },
    { id: 'c-unnamed', type: 'character', name: '围观散修', isUnnamedExtra: true },
    { id: 'c-walkon', type: 'character', name: '跑堂小二', basics: { functionalRole: '龙套' } },
    { id: 'loc-market', type: 'location', name: '青石坊市' },
  ];

  it('排除 Tier C、无名群演、龙套与非角色卡，≤ 5 人时不触发超载', () => {
    const graph: SceneGraph = {
      ...makeGraph(),
      nodes: [
        {
          id: 's1',
          lineTags: ['main'],
          episodeId: 'ep-1',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          assetRefs: ['c-hero', 'c-rival', 'c-tier-c', 'c-unnamed', 'c-walkon', 'loc-market'],
        },
        {
          id: 's2',
          lineTags: ['main'],
          episodeId: 'ep-2',
          storyTime: 2,
          presentationOrder: { chapter: 1, pos: 0 },
          role: 'normal',
          assetRefs: ['c-hero', 'c-mentor', 'c-ally'],
        },
      ],
    };

    const signal = scanGoldenOpeningCastBudget({
      episodeOutlines: openingEpisodes,
      sceneGraph: graph,
      assetCards: baseCards,
    });

    expect(signal.blocking).toBe(false);
    expect(signal.overloaded).toBe(false);
    expect(signal.signalCode).toBeUndefined();
    expect(signal.namedCount).toBe(4);
    expect(signal.maxAllowed).toBe(5);
    expect(signal.excludedExtras.map((e) => e.characterId).sort()).toEqual([
      'c-tier-c',
      'c-unnamed',
      'c-walkon',
    ]);
    // 第 4 章的 c-late 不计入前 3 章预算
    expect(signal.namedCharacters.some((c) => c.characterId === 'c-late')).toBe(false);
  });

  it('前 3 章去重具名超过预算（默认 5）发射 golden_opening_cast_overload 非阻断建议与可降格背景众清单', () => {
    const graph: SceneGraph = {
      ...makeGraph(),
      nodes: [
        {
          id: 's1',
          lineTags: ['main'],
          episodeId: 'ep-1',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          assetRefs: ['c-hero', 'c-rival', 'c-ally', 'c-gossip'],
        },
        {
          id: 's3',
          lineTags: ['main'],
          episodeId: 'ep-3',
          storyTime: 3,
          presentationOrder: { chapter: 2, pos: 0 },
          role: 'normal',
          assetRefs: ['c-mentor', 'c-extra-named', 'c-tier-c'],
        },
      ],
    };

    const signal = scanGoldenOpeningCastBudget({
      episodeOutlines: openingEpisodes,
      sceneGraph: graph,
      assetCards: baseCards,
    });

    expect(signal.blocking).toBe(false);
    expect(signal.overloaded).toBe(true);
    expect(signal.signalCode).toBe('golden_opening_cast_overload');
    expect(signal.namedCount).toBe(6);
    expect(signal.excessCount).toBe(1);
    expect(signal.demoteCandidates.length).toBeGreaterThanOrEqual(2);
    expect(signal.demoteCandidates[0]!.functionalRole).toBe('背景人物');
    expect(signal.advisoryMessage).toContain('非阻断建议');
    expect(signal.advisoryMessage).toContain('王掌柜');

    // 与 assessChapterImportance 联动：黄金前三章附带 goldenOpeningCast 并记录原因
    const assessment = assessChapterImportance({
      episodeId: 'ep-1',
      episodeOutlines: openingEpisodes,
      sceneGraph: graph,
      assetCards: baseCards,
    });
    expect(assessment.goldenOpeningCast?.signalCode).toBe('golden_opening_cast_overload');
    expect(assessment.reasons.some((r) => r.startsWith('golden_opening_cast_overload('))).toBe(
      true,
    );
  });

  it('reads authorPulse across episode granularity and overrides sparse outlineRichness for obsessed scenes', () => {
    const signals = assembleSceneWeightSignals(
      {
        sceneGraph: makeGraph(),
        episodeOutlines: [
          {
            ...FULL_EPISODE,
            summary: '',
            purpose: '',
            core_event: '',
            hook: '',
            emotional_beats: [],
            pacing_beats: [],
            foreshadowing: [],
          },
        ],
        emotionCurve: {
          unit: 'episode',
          points: [
            {
              refId: 'ep1',
              sceneMood: '执念质问',
              authorPulse: 'obsessed',
              characters: [],
            } as never,
          ],
          emotional_promises: [],
          catharsis_points: [],
        },
      },
      ['s-plain'],
    );
    expect(signals[0]?.outlineRichness).toBe('rich');
    expect(signals[0]?.lineTags).toContain('author_pulse:obsessed');
  });

  it('无 assetCards 目录时排除非角色 assetRefs/location_refs 并合并 functional_cast 与命名空间前缀，4 角色书不误报 8/5', () => {
    const fourCharEpisodes = [
      {
        id: 'ep-1',
        index: 0,
        title: '第1章',
        unit_ref: 'unit-1',
        character_progressions: [
          { characterId: '林风', from: '起', to: '战' },
          { characterId: 'char-2', from: '起', to: '战' },
        ],
      },
      {
        id: 'ep-2',
        index: 1,
        title: '第2章',
        unit_ref: 'unit-1',
        character_progressions: [{ characterId: 'char-3', from: '起', to: '战' }],
      },
      {
        id: 'ep-3',
        index: 2,
        title: '第3章',
        unit_ref: 'unit-1',
        character_progressions: [{ characterId: 'char-4', from: '起', to: '战' }],
      },
    ];
    const graphWithNonCharRefs: SceneGraph = {
      ...makeGraph(),
      nodes: [
        {
          id: 's1',
          lineTags: ['main'],
          episodeId: 'ep-1',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          location_refs: ['loc-trench', 'berlin_1943'],
          assetRefs: [
            'character:char-1',
            'char-2',
            'loc-trench',
            'prop-grimoire',
            'faction-reich',
            'world-mana',
            'berlin_1943',
            'iron_cross',
          ],
        },
        {
          id: 's2',
          lineTags: ['main'],
          episodeId: 'ep-2',
          storyTime: 2,
          presentationOrder: { chapter: 1, pos: 0 },
          role: 'normal',
          assetRefs: ['char-1', 'char-3', 'char-4', 'magic-circuit'],
        },
      ],
    };
    const outlineV2 = {
      story_units: [
        {
          id: 'unit-1',
          functional_cast: [
            { characterId: 'char-1', name: '林风', functionalRole: '情绪人物' },
            { characterId: 'char-2', name: '艾莉丝', functionalRole: '冲突人物' },
          ],
        },
      ],
    };

    const assessment = assessChapterImportance({
      episodeId: 'ep-1',
      episodeOutlines: fourCharEpisodes,
      outlineV2,
      sceneGraph: graphWithNonCharRefs,
    });

    expect(assessment.goldenOpeningCast?.namedCount).toBe(4);
    expect(assessment.goldenOpeningCast?.overloaded).toBe(false);
    expect(assessment.goldenOpeningCast?.signalCode).toBeUndefined();
    expect(assessment.reasons.some((r) => r.startsWith('golden_opening_cast_overload('))).toBe(
      false,
    );
  });
});
