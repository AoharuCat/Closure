import { describe, expect, it } from 'vitest';
import {
  COMPLETENESS_VERIFY_CONTRACT,
  COMPLETENESS_VERIFY_RESULT_KEY,
  ANTI_FORMULAIC_MONOTONY_LABEL,
  collectArcCandidates,
  collectEmotionArcCandidates,
  collectLineCandidates,
  collectPromiseCandidates,
  collectThemeCandidates,
  collectAntiDeflationCandidates,
  collectSellingPointStarvationCandidate,
  collectAntiFormulaicMonotonyCandidates,
  auditGoldenOpeningNamedCast,
  completenessCandidateReportSchema,
  completenessVerifyResultSchema,
  computeCompletenessCandidates,
  type EpisodeOutlineForCompleteness,
  type StoryUnitForCompleteness,
} from '../src/contracts/completeness-candidates';
import {
  growthCurveSchema,
  promiseRegistrySchema,
  sceneGraphSchema,
} from '../src/contracts/creative-fields';
import type { EmotionCurve, PromiseRegistry, SceneGraph } from '../src/contracts/creative-fields';
import type { EmotionVerifyResult } from '../src/contracts/emotion-verify';

// ─────────────────────────────────────────────────────────────────────────────
// Story 4.4 L1 候选汇编单测（design §4 / §10 graceful / ADR-3 范式判据）。
//
// 测四块（implement.md Step 1.4）：
// 1. 5 类候选汇编（arc/line/emotion-arc/promise/theme）—— 正常 + 缺源降级 + 边界。
// 2. computeCompletenessCandidates 聚合 + degraded 标注。
// 3. completenessVerifyResultSchema（L2 产出 shape）—— accept valid / reject invalid grounding。
// 4. contract shape（COMPLETENESS_VERIFY_CONTRACT / COMPLETENESS_VERIFY_RESULT_KEY）。
//
// 范式（creative-vs-mechanical）：L1 = 纯代码机械（查询/汇编/计数/派生），不做语义裁判。
// ─────────────────────────────────────────────────────────────────────────────

// ════════════════════════════════════════════════════════════════════════════
// 1. arc 候选汇编（collectArcCandidates）
// ════════════════════════════════════════════════════════════════════════════

describe('collectArcCandidates', () => {
  it('空 growth_curve → 空候选', () => {
    expect(collectArcCandidates(undefined, ['ep1', 'ep2'])).toEqual([]);
    expect(collectArcCandidates([], ['ep1'])).toEqual([]);
  });

  it('单 growth_curve → 候选含设计意图 + turning_point 进度', () => {
    const curves = [
      {
        character_id: 'char-1',
        start_state: '自卑',
        wound_or_lack: '被遗弃',
        desire: '被认可',
        need: '自我接纳',
        turning_points: [
          { turning_point: '觉醒', linked_episode_ids: ['ep1'] },
          { turning_point: '决裂', linked_episode_ids: ['ep3'] },
        ],
        regressions: ['ep2 倒退'],
        end_state: '成长',
        linked_episode_ids: ['ep1', 'ep2', 'ep3'],
      },
    ];
    const candidates = collectArcCandidates(curves, ['ep1', 'ep2']);
    expect(candidates).toHaveLength(1);
    const c = candidates[0];
    expect(c.character_id).toBe('char-1');
    expect(c.wound_or_lack).toBe('被遗弃');
    expect(c.desire).toBe('被认可');
    expect(c.need).toBe('自我接纳');
    expect(c.turningPointCount).toBe(2);
    // ep1 在 writtenEpisodeIds，ep3 不在 → turningPointsTouchedWritten = 1
    expect(c.turningPointsTouchedWritten).toBe(1);
    expect(c.turningPointEpisodeIds).toEqual(['ep1', 'ep3']);
    expect(c.regressionCount).toBe(1);
    expect(c.end_state).toBe('成长');
    // linked_episode_ids ∩ written = ['ep1', 'ep2']
    expect(c.linkedEpisodeIds).toEqual(['ep1', 'ep2']);
  });

  it('设计节奏判据：转折点设计在未写章节 → turningPointsTouchedWritten=0（L2 该角色不报 under-developed）', () => {
    const curves = [
      growthCurveSchema.parse({
        character_id: 'char-late',
        start_state: '起点',
        turning_points: [{ turning_point: '后期转折', linked_episode_ids: ['ep10'] }],
        linked_episode_ids: [],
      }),
    ];
    const candidates = collectArcCandidates(curves, ['ep1', 'ep2']);
    expect(candidates[0].turningPointsTouchedWritten).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. line 候选汇编（collectLineCandidates）
// ════════════════════════════════════════════════════════════════════════════

describe('collectLineCandidates', () => {
  it('空 scene_graph → 空候选', () => {
    expect(collectLineCandidates(undefined, ['ep1'])).toEqual([]);
    expect(
      collectLineCandidates(sceneGraphSchema.parse({ nodes: [], edges: [], lines: [] }), ['ep1']),
    ).toEqual([]);
  });

  it('多 line + lineTags 场分布 + themeRef 锚定 → 候选含机械事实', () => {
    const sg = sceneGraphSchema.parse({
      nodes: [
        {
          id: 's1',
          episodeId: 'ep1',
          storyTime: 0,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          lineTags: ['main'],
        },
        {
          id: 's2',
          episodeId: 'ep1',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 1 },
          role: 'normal',
          lineTags: ['main'],
        },
        {
          id: 's3',
          episodeId: 'ep2',
          storyTime: 0,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          lineTags: ['dark'],
        },
        // 未写章节场（ep3 不在 written）
        {
          id: 's4',
          episodeId: 'ep3',
          storyTime: 0,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          lineTags: ['main'],
        },
      ],
      edges: [],
      lines: [
        { id: 'main', name: '主线', topology_role: 'converging', themeRef: '救赎' },
        {
          id: 'dark',
          name: '暗线',
          topology_role: 'converging',
          visibility: { status: 'hidden-until', target: 'ep5' },
        },
      ],
    }) as SceneGraph;
    const candidates = collectLineCandidates(sg, ['ep1', 'ep2']);
    expect(candidates).toHaveLength(2);
    const main = candidates.find((c) => c.id === 'main')!;
    expect(main.name).toBe('主线');
    expect(main.topology_role).toBe('converging');
    expect(main.hasThemeRef).toBe(true);
    // main 线场：s1 (ep1), s2 (ep1), s4 (ep3 不在 written) → 2 场
    expect(main.sceneCountInWrittenEpisodes).toBe(2);
    // CR-003：visibility 默认 'open'（lineVisibilitySchema default）
    expect(main.visibilityStatus).toBe('open');
    expect(main.visibilityTarget).toBeUndefined();
    const dark = candidates.find((c) => c.id === 'dark')!;
    expect(dark.hasThemeRef).toBe(false);
    expect(dark.sceneCountInWrittenEpisodes).toBe(1); // s3 (ep2)
    // CR-003：暗线 visibility=hidden-until，L2 据「该浮出未浮出」判线推进 missing
    expect(dark.visibilityStatus).toBe('hidden-until');
    expect(dark.visibilityTarget).toBe('ep5');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 3. emotion-arc 候选汇编（collectEmotionArcCandidates）
// ════════════════════════════════════════════════════════════════════════════

describe('collectEmotionArcCandidates', () => {
  it('两源都缺 → null（L2 跳过情绪弧维）', () => {
    expect(collectEmotionArcCandidates(undefined, undefined)).toBeNull();
  });

  it('5.3 flag 透传 + 目标 payoff 点机械计数', () => {
    const curve = {
      unit: 'scene',
      points: [
        { refId: 's1', sceneMood: '压抑' },
        { refId: 's2', sceneMood: '爆发' },
        { refId: 's3', sceneMood: '高潮释放' },
        { refId: 's4', sceneMood: '平静' },
      ],
      emotional_promises: [],
      catharsis_points: [],
    } as unknown as EmotionCurve;
    const verifyResult = {
      flags: ['character_setpoint_violation', 'dtw_distance_high'],
      characterArcs: [],
      readerTopology: {
        directions: [],
        maxConsecutiveRise: 0,
        maxConsecutiveFlat: 0,
        degraded: false,
      },
      adjustedSetpoints: [],
      degraded: false,
    } as EmotionVerifyResult;

    const candidate = collectEmotionArcCandidates(curve, verifyResult)!;
    expect(candidate.emotionVerifyFlags).toEqual([
      'character_setpoint_violation',
      'dtw_distance_high',
    ]);
    expect(candidate.targetPointCount).toBe(4);
    // '爆发' 命中 + '高潮释放' 命中 '高潮' + '释放' → 2 payoff 点
    expect(candidate.targetPayoffPointCount).toBe(2);
    expect(candidate.emotionVerifyDegraded).toBe(false);
  });

  it('5.3 verify degraded → degraded 标记透传（L2 知道数学指纹不可信）', () => {
    const verifyResult = {
      flags: [],
      characterArcs: [],
      readerTopology: {
        directions: [],
        maxConsecutiveRise: 0,
        maxConsecutiveFlat: 0,
        degraded: true,
      },
      adjustedSetpoints: [],
      degraded: true,
      degradationNote: 'emotion_curve 缺失',
    } as EmotionVerifyResult;
    const candidate = collectEmotionArcCandidates(undefined, verifyResult)!;
    expect(candidate.emotionVerifyDegraded).toBe(true);
    expect(candidate.targetPointCount).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. promise 候选汇编（collectPromiseCandidates）
// ════════════════════════════════════════════════════════════════════════════

describe('collectPromiseCandidates', () => {
  it('空 registry → 空候选', () => {
    expect(
      collectPromiseCandidates(
        undefined,
        'ep2',
        new Map([
          ['ep1', 0],
          ['ep2', 1],
        ]),
      ),
    ).toEqual([]);
    const empty: PromiseRegistry = { promises: [], beats: [], version: 0, updatedBy: 'agent' };
    expect(collectPromiseCandidates(empty, 'ep2', new Map([['ep1', 0]]))).toEqual([]);
  });

  it('resolvePromiseFulfillment 派生 + deadlinePassed 判定（纯代码机械，非语义）', () => {
    const registry = promiseRegistrySchema.parse({
      promises: [
        {
          id: 'p1',
          title: '密信',
          summary: '主角密信的归宿',
          status: 'open',
          importance: 0.7,
          autoFulfill: true,
          deadlineEpisodeId: 'ep1', // deadline 已过（ep1 idx=0 < current ep2 idx=2）
        },
        {
          id: 'p2',
          title: '已兑现',
          summary: '已兑现的 Promise',
          status: 'fulfilled',
          importance: 0.5,
          autoFulfill: true,
        },
        {
          id: 'p3',
          title: 'abandoned',
          summary: '放弃的 Promise',
          status: 'abandoned',
          importance: 0.5,
          autoFulfill: true,
        },
      ],
      beats: [
        { id: 'b1', promiseId: 'p1', sceneRef: 's1', episodeId: 'ep0', kind: 'plant' },
        { id: 'b2', promiseId: 'p2', sceneRef: 's2', episodeId: 'ep1', kind: 'payoff' },
      ],
      version: 1,
    });
    // CR-002：index map 替代 writtenEpisodeIds，纯 index 严格比较 mirror 5.3 isDeadlinePassed。
    const indexByEpisodeId = new Map([
      ['ep0', 0],
      ['ep1', 1],
      ['ep2', 2],
    ]);
    const candidates = collectPromiseCandidates(registry, 'ep2', indexByEpisodeId);
    expect(candidates).toHaveLength(3);

    const p1 = candidates.find((c) => c.id === 'p1')!;
    expect(p1.derivedStatus).toBe('open');
    expect(p1.deadlinePassed).toBe(true); // open + deadline ep1 idx=1 < current ep2 idx=2
    expect(p1.plantEpisodeIds).toEqual(['ep0']);
    expect(p1.payoffBeatCount).toBe(0);

    const p2 = candidates.find((c) => c.id === 'p2')!;
    expect(p2.derivedStatus).toBe('fulfilled');
    expect(p2.deadlinePassed).toBe(false); // fulfilled 不判过期
    expect(p2.payoffBeatCount).toBe(1);

    const p3 = candidates.find((c) => c.id === 'p3')!;
    expect(p3.derivedStatus).toBe('abandoned');
    expect(p3.deadlinePassed).toBe(false); // abandoned 不判过期
  });

  it('deadlineEpisodeId === currentEpisodeId（同 index）→ deadlinePassed=false（本章尚在写，payoff 仍可能现）', () => {
    const registry = promiseRegistrySchema.parse({
      promises: [
        {
          id: 'p1',
          title: '本章 deadline',
          summary: '本章 deadline 的 Promise',
          status: 'open',
          importance: 0.5,
          autoFulfill: true,
          deadlineEpisodeId: 'ep_now',
        },
      ],
      beats: [],
    });
    const candidates = collectPromiseCandidates(registry, 'ep_now', new Map([['ep_now', 0]]));
    expect(candidates[0].deadlinePassed).toBe(false); // deadlineIdx 0 === currentIdx 0 → 不严格小于 → false
  });

  it('CR-002 重复 episode index（平行线 / IF 分支）→ 不造假 deadlinePassed（mirror 5.3 严格 `<`）', () => {
    // 场景：deadline ep_a 与 current ep_b 共享 index=2（IF 分支平行章）。旧集合法判 passed（id 不同 + 在 written 集），
    // 新 index 法判 not passed（idx 相等不严格小于），mirror 5.3 isDeadlinePassed 严格 `<`。
    const registry = promiseRegistrySchema.parse({
      promises: [
        {
          id: 'p1',
          title: '平行章 deadline',
          summary: '平行章 deadline 的 Promise',
          status: 'open',
          importance: 0.5,
          autoFulfill: true,
          deadlineEpisodeId: 'ep_a',
        },
      ],
      beats: [],
    });
    const indexByEpisodeId = new Map([
      ['ep_a', 2],
      ['ep_b', 2],
    ]);
    const candidates = collectPromiseCandidates(registry, 'ep_b', indexByEpisodeId);
    expect(candidates[0].deadlinePassed).toBe(false); // deadlineIdx 2 === currentIdx 2 → 不严格小于 → false
  });

  it('CR-002 indexByEpisodeId 缺 → graceful false（无 index 排序不造假「已过」）', () => {
    const registry = promiseRegistrySchema.parse({
      promises: [
        {
          id: 'p1',
          title: '无 index map',
          summary: '无 index map 的 Promise',
          status: 'open',
          importance: 0.5,
          autoFulfill: true,
          deadlineEpisodeId: 'ep1',
        },
      ],
      beats: [],
    });
    // 无 indexByEpisodeId 参数 → graceful false
    const candidates = collectPromiseCandidates(registry, 'ep2');
    expect(candidates[0].deadlinePassed).toBe(false);
  });

  it('Story 8.3 S5 预索引（groupBy）行为等价：大 P×B 交错 fixture 计数/派生态/去重序不漂移', () => {
    // 60 promises × 每 promise 3-4 条交错 beats（promiseId 非连续——预索引分组必须正确归位）。
    // 手算锚定：plant 同章重复 → 去重保首现序 / payoff+echo 计数；
    // derivedStatus 保留作者状态，计划 beat 不证明实际兑现；孤儿 beat 不产候选。
    const promises = Array.from({ length: 60 }, (_, i) => ({
      id: `p-${String(i).padStart(2, '0')}`,
      title: `线 ${i}`,
      summary: `线 ${i} 的承诺`,
      status: i % 7 === 0 ? 'fulfilled' : 'open',
      importance: 0.5,
      autoFulfill: i % 5 !== 0,
      ...(i === 3 ? { deadlineEpisodeId: 'ep-01' } : {}),
    }));
    type Beat = {
      id: string;
      promiseId: string;
      sceneRef: string;
      episodeId: string;
      kind: string;
    };
    const perPromise: Beat[][] = promises.map((p, i) => {
      const epA = `ep-${String(i % 10).padStart(2, '0')}`;
      const epB = `ep-${String((i + 3) % 10).padStart(2, '0')}`;
      const beats: Beat[] = [
        {
          id: `${p.id}-plant1`,
          promiseId: p.id,
          sceneRef: `${p.id}-s1`,
          episodeId: epA,
          kind: 'plant',
        },
        // 同章重复 plant（去重保首现）：
        {
          id: `${p.id}-plant2`,
          promiseId: p.id,
          sceneRef: `${p.id}-s2`,
          episodeId: epA,
          kind: 'plant',
        },
        {
          id: `${p.id}-adv`,
          promiseId: p.id,
          sceneRef: `${p.id}-s3`,
          episodeId: epB,
          kind: 'advance',
        },
      ];
      if (i % 2 === 0) {
        beats.push({
          id: `${p.id}-payoff`,
          promiseId: p.id,
          sceneRef: `${p.id}-s4`,
          episodeId: 'ep-09',
          kind: 'payoff',
        });
      }
      return beats;
    });
    // 轮转交错（round-robin 取各 promise 首条再取次条——同 promise 的 beats 在数组中不相邻）。
    const beats: Beat[] = [];
    for (let round = 0; round < 4; round++) {
      for (const list of perPromise) {
        if (round < list.length) beats.push(list[round]);
      }
    }
    // 孤儿 beat（promiseId 不在 promises——不产候选，也不崩）。
    beats.push({
      id: 'orphan-1',
      promiseId: 'p-orphan',
      sceneRef: 's',
      episodeId: 'ep-00',
      kind: 'payoff',
    });

    const registry = promiseRegistrySchema.parse({ promises, beats, version: 1 });
    const indexByEpisodeId = new Map(
      Array.from({ length: 10 }, (_, i) => [`ep-${String(i).padStart(2, '0')}`, i] as const),
    );
    const candidates = collectPromiseCandidates(registry, 'ep-05', indexByEpisodeId);
    expect(candidates).toHaveLength(60); // 孤儿不产候选

    for (let i = 0; i < 60; i++) {
      const c = candidates.find((x) => x.id === `p-${String(i).padStart(2, '0')}`)!;
      const hasPayoff = i % 2 === 0;
      expect(c.payoffBeatCount).toBe(hasPayoff ? 1 : 0);
      expect(c.echoedBeatCount).toBe(1); // advance
      expect(c.plantEpisodeIds).toEqual([`ep-${String(i % 10).padStart(2, '0')}`]); // 去重保首现
      // 不论 autoFulfill 偏好及计划 payoff 是否存在，兼容状态都不覆盖作者意图。
      expect(c.derivedStatus).toBe(i % 7 === 0 ? 'fulfilled' : 'open');
      if (i !== 3) expect(c.deadlinePassed).toBe(false); // 除 p-03 外无 deadline
    }
    // p-03：作者状态 open + deadline ep-01 idx=1 < current ep-05 idx=5 → passed。
    const p03 = candidates.find((x) => x.id === 'p-03')!;
    expect(p03.deadlinePassed).toBe(true);
    expect(p03.deadlineEpisodeId).toBe('ep-01');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 5. theme 候选汇编（collectThemeCandidates）
// ════════════════════════════════════════════════════════════════════════════

describe('collectThemeCandidates', () => {
  it('两源都缺 → null', () => {
    expect(collectThemeCandidates(undefined, undefined)).toBeNull();
    expect(
      collectThemeCandidates(
        undefined,
        sceneGraphSchema.parse({ nodes: [], edges: [], lines: [] }) as SceneGraph,
      ),
    ).toBeNull();
  });

  it('declaredThemes + themeMappings + linesAnchoringTheme 合并', () => {
    const projectTheme = {
      declaredThemes: ['救赎', '成长'],
      themeMappings: [
        { cardId: 'vm1', cardName: '雨夜', surface: '雨', middle: '洗涤', deep: '重生' },
      ],
    };
    const sg = sceneGraphSchema.parse({
      nodes: [],
      edges: [],
      lines: [{ id: 'main', name: '主线', topology_role: 'converging', themeRef: '救赎' }],
    }) as SceneGraph;
    const candidate = collectThemeCandidates(projectTheme, sg)!;
    expect(candidate.declaredThemes).toEqual(['救赎', '成长']);
    expect(candidate.themeMappings).toHaveLength(1);
    expect(candidate.themeMappings[0].deep).toBe('重生');
    expect(candidate.linesAnchoringTheme).toEqual([
      { lineId: 'main', lineName: '主线', themeRef: '救赎' },
    ]);
  });

  it('仅 scene_graph 含 themeRef 线 → 候选仍产出（declaredThemes 空但 linesAnchoringTheme 非空）', () => {
    const sg = sceneGraphSchema.parse({
      nodes: [],
      edges: [],
      lines: [{ id: 'l1', name: '主题线', topology_role: 'parallel-worldview', themeRef: '孤独' }],
    }) as SceneGraph;
    const candidate = collectThemeCandidates(undefined, sg)!;
    expect(candidate.declaredThemes).toEqual([]);
    expect(candidate.linesAnchoringTheme).toHaveLength(1);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 6. computeCompletenessCandidates 聚合 + degraded 标注
// ════════════════════════════════════════════════════════════════════════════

describe('computeCompletenessCandidates', () => {
  it('全源缺 → degraded=true + degradationNote 列所有类 + 各类空候选', () => {
    const report = computeCompletenessCandidates({
      growthCurveRaw: undefined,
      sceneGraph: undefined,
      emotionCurve: undefined,
      emotionVerifyResult: undefined,
      promiseRegistry: undefined,
      projectTheme: undefined,
      currentEpisodeId: 'ep1',
      writtenEpisodeIds: ['ep1'],
    });
    expect(report.arc).toEqual([]);
    expect(report.line).toEqual([]);
    expect(report.emotionArc).toBeNull();
    expect(report.promise).toEqual([]);
    expect(report.theme).toBeNull();
    expect(report.degraded).toBe(true);
    expect(report.degradationNote).toContain('arc');
    expect(report.degradationNote).toContain('line');
    expect(report.degradationNote).toContain('emotion-arc');
    expect(report.degradationNote).toContain('promise');
    expect(report.degradationNote).toContain('theme');
  });

  it('全源就绪 → degraded=false + 各类候选产出', () => {
    const report = computeCompletenessCandidates({
      growthCurveRaw: [
        growthCurveSchema.parse({
          character_id: 'char-1',
          start_state: '起点',
          turning_points: [{ turning_point: 'tp1', linked_episode_ids: ['ep1'] }],
          linked_episode_ids: ['ep1'],
        }),
      ],
      sceneGraph: sceneGraphSchema.parse({
        nodes: [
          {
            id: 's1',
            episodeId: 'ep1',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 0 },
            role: 'normal',
            lineTags: ['l1'],
          },
        ],
        edges: [],
        lines: [{ id: 'l1', name: '主线', topology_role: 'converging' }],
      }) as SceneGraph,
      emotionCurve: {
        unit: 'scene',
        points: [],
        emotional_promises: [],
        catharsis_points: [],
      } as unknown as EmotionCurve,
      emotionVerifyResult: {
        flags: [],
        characterArcs: [],
        readerTopology: {
          directions: [],
          maxConsecutiveRise: 0,
          maxConsecutiveFlat: 0,
          degraded: false,
        },
        adjustedSetpoints: [],
        degraded: false,
      } as EmotionVerifyResult,
      promiseRegistry: promiseRegistrySchema.parse({
        promises: [
          {
            id: 'p1',
            title: 'Promise1',
            summary: '测试 Promise',
            status: 'open',
            importance: 0.5,
            autoFulfill: true,
          },
        ],
        beats: [],
      }),
      projectTheme: { declaredThemes: ['救赎'], themeMappings: [] },
      currentEpisodeId: 'ep1',
      writtenEpisodeIds: ['ep1'],
    });
    expect(report.arc).toHaveLength(1);
    expect(report.line).toHaveLength(1);
    expect(report.emotionArc).not.toBeNull();
    expect(report.promise).toHaveLength(1);
    expect(report.theme).not.toBeNull();
    expect(report.degraded).toBe(false);
    expect(report.degradationNote).toBe('');
  });

  it('CR-008 legitimate-empty：promise_registry 在但 0 Promise → 不 degraded（masking 真损坏反例）', () => {
    // 用户尚未登记任何 Promise（首章常见）= legitimate-empty，非 source-missing。
    // degraded=false 让 L2 知道「数据源没坏，该类就是空」，区分真损坏（artifact 缺）。
    const emptyRegistry = promiseRegistrySchema.parse({ promises: [], beats: [] });
    const report = computeCompletenessCandidates({
      growthCurveRaw: [
        growthCurveSchema.parse({
          character_id: 'char-1',
          start_state: '起点',
          turning_points: [],
          linked_episode_ids: [],
        }),
      ],
      sceneGraph: undefined, // 故意缺：source-missing → degraded line 类
      emotionCurve: undefined,
      emotionVerifyResult: undefined,
      promiseRegistry: emptyRegistry, // 在但空：legitimate-empty
      projectTheme: undefined,
    });
    expect(report.promise).toEqual([]);
    // degradationNote 只记 source-missing 类（line/emotion-arc/theme），**不**含 promise legitimate-empty。
    // 用前缀断言（'arc: '）避免子串匹配到 'emotion-arc:'
    expect(report.degradationNote).not.toContain('promise');
    expect(report.degradationNote).toContain('line:');
    expect(report.degradationNote).toContain('emotion-arc:');
    expect(report.degradationNote).toContain('theme:');
    // arc 类有候选（growthCurveRaw present + 非空）→ 不记 arc source-missing（前缀断言避开 emotion-arc 子串）
    expect(report.degradationNote).not.toContain('arc: growth_curve');
  });

  it('CR-001 blast radius：growth_curve 坏数据（turning_points 非数组）不核爆五类（Array.isArray 守卫降级）', () => {
    // 坏数据：turning_points 是字符串非数组。旧代码 flatMap 抛 → 全局 try/catch 核爆五类全降级。
    // CR-001 修复后：Array.isArray 守卫降级 turning_points=[]，单类自身兜住，不抛、不核爆其他类。
    const report = computeCompletenessCandidates({
      growthCurveRaw: [
        {
          character_id: 'char-bad',
          start_state: '起点',
          turning_points: 'not-an-array', // 坏数据
          regressions: null, // 坏数据
          linked_episode_ids: 42, // 坏数据
        },
      ],
      sceneGraph: sceneGraphSchema.parse({
        nodes: [],
        edges: [],
        lines: [{ id: 'l1', name: '主线', topology_role: 'converging' }],
      }) as SceneGraph,
      emotionCurve: undefined,
      emotionVerifyResult: undefined,
      promiseRegistry: undefined,
      projectTheme: undefined,
    });
    // arc 类自身兜住坏数据：候选仍产出（turningPointsTouchedWritten=0 等），不抛
    expect(report.arc).toHaveLength(1);
    expect(report.arc[0].character_id).toBe('char-bad');
    expect(report.arc[0].turningPointCount).toBe(0); // Array.isArray 降级 [] → length 0
    expect(report.arc[0].regressionCount).toBe(0);
    expect(report.arc[0].linkedEpisodeIds).toEqual([]);
    // line 类不受 arc 坏数据影响（按类隔离）
    expect(report.line).toHaveLength(1);
    expect(report.line[0].id).toBe('l1');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 7. completenessVerifyResultSchema（L2 产出 shape）
// ════════════════════════════════════════════════════════════════════════════

describe('completenessVerifyResultSchema', () => {
  it('5 类各一 finding（schema-acceptance fixture）', () => {
    const valid = {
      findings: [
        {
          category: 'arc',
          verdict: 'under-developed',
          entityId: 'char-1',
          entityLabel: '主角成长弧',
          quote: '主角面对危机时仍未展现觉醒迹象',
          location: '第1章段3',
          explanation: 'wound_or_lack=被遗弃未在正文体现',
          suggestedFix: '下章安排主角觉察被遗弃创伤的内心独白',
        },
        {
          category: 'line',
          verdict: 'missing',
          entityId: 'dark-1',
          entityLabel: '暗线：密信',
          quote: '密信自第二场后未再提及',
          location: '第2章段1',
          explanation: '暗藏线设计但场分布稀，该浮出未浮出',
          suggestedFix: '下章安排密信浮现的暗示场',
        },
        {
          category: 'emotion-arc',
          verdict: 'missing',
          entityId: 'emotion-arc',
          entityLabel: '跨弧情绪弧',
          quote: '目标爆发情绪未真释放',
          location: '第3章高潮场',
          explanation: 'payoff 点铺垫不足',
          suggestedFix: '下章加强情绪积累的细节描写',
        },
        {
          category: 'promise',
          verdict: 'missing',
          entityId: 'p1',
          entityLabel: 'Promise：密信归宿',
          quote: '密信的归宿问题尚未兑现',
          location: '第1章',
          explanation: 'deadline 已过仍 open',
          suggestedFix: '下章安排密信归宿的 payoff beat',
        },
        {
          category: 'theme',
          verdict: 'missing',
          entityId: '救赎',
          entityLabel: '主题：救赎',
          quote: '救赎仅作为叙述者口号',
          location: '第1章段1',
          explanation: '主题未通过事件/角色弧挣得',
          suggestedFix: '下章安排角色通过行动体现救赎',
        },
      ],
      summary: '5 类缺漏检测汇总',
    };
    const parsed = completenessVerifyResultSchema.parse(valid);
    expect(parsed.findings).toHaveLength(5);
    expect(parsed.findings[0].category).toBe('arc');
    expect(parsed.findings[3].category).toBe('promise');
    expect(parsed.degraded).toBe(false); // default
  });

  it('grounding 硬要求：quote 空串 → schema 拒收', () => {
    const invalid = {
      findings: [
        {
          category: 'arc',
          verdict: 'missing',
          entityId: 'c1',
          entityLabel: '弧',
          quote: '', // 空 → 拒
          location: '段1',
          explanation: 'e',
          suggestedFix: 'f',
        },
      ],
      summary: 's',
    };
    expect(() => completenessVerifyResultSchema.parse(invalid)).toThrow();
  });

  it('grounding 硬要求：location 空串 → schema 拒收', () => {
    const invalid = {
      findings: [
        {
          category: 'theme',
          verdict: 'missing',
          entityId: 't1',
          entityLabel: '主题',
          quote: '正文原句',
          location: '', // 空 → 拒
          explanation: 'e',
          suggestedFix: 'f',
        },
      ],
      summary: 's',
    };
    expect(() => completenessVerifyResultSchema.parse(invalid)).toThrow();
  });

  it('CR-004：entityLabel / explanation / suggestedFix 空串 → schema 拒收（AC4 落地公理 schema 层硬保证）', () => {
    const base = {
      category: 'arc',
      verdict: 'missing',
      entityId: 'c1',
      quote: '正文原句',
      location: '段1',
      summary: 's',
    } as const;
    // entityLabel 空 → 拒
    expect(() =>
      completenessVerifyResultSchema.parse({
        findings: [{ ...base, entityLabel: '', explanation: 'e', suggestedFix: 'f' }],
        summary: 's',
      }),
    ).toThrow();
    // explanation 空 → 拒（AC4：每个缺漏 verdict 必须答「怎么影响后章正文」，空串过关破坏此保证）
    expect(() =>
      completenessVerifyResultSchema.parse({
        findings: [{ ...base, entityLabel: '弧', explanation: '', suggestedFix: 'f' }],
        summary: 's',
      }),
    ).toThrow();
    // suggestedFix 空 → 拒
    expect(() =>
      completenessVerifyResultSchema.parse({
        findings: [{ ...base, entityLabel: '弧', explanation: 'e', suggestedFix: '' }],
        summary: 's',
      }),
    ).toThrow();
  });

  it('非法 category / verdict → schema 拒收（封闭 enum 机械控制信号）', () => {
    const invalid = {
      findings: [
        {
          category: 'custom', // 非封闭 enum
          verdict: 'missing',
          entityId: 'x',
          entityLabel: 'x',
          quote: 'q',
          location: 'loc',
          explanation: 'e',
          suggestedFix: 'f',
        },
      ],
      summary: 's',
    };
    expect(() => completenessVerifyResultSchema.parse(invalid)).toThrow();
  });

  it('缺 findings/summary → default 兜底（findings=[]）或 required 拒（summary 必填）', () => {
    const noFindings = completenessVerifyResultSchema.parse({ summary: '无缺漏' });
    expect(noFindings.findings).toEqual([]);
    expect(noFindings.degraded).toBe(false);
    // summary 必填（无 default）
    expect(() => completenessVerifyResultSchema.parse({})).toThrow();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 8. contract shape
// ════════════════════════════════════════════════════════════════════════════

describe('contract shape', () => {
  it('COMPLETENESS_VERIFY_CONTRACT: nodeId / requiredArtifactKeys=[] / producedArtifactKeys', () => {
    expect(COMPLETENESS_VERIFY_CONTRACT.nodeId).toBe('completeness-verify-node');
    expect(COMPLETENESS_VERIFY_CONTRACT.requiredArtifactKeys).toEqual([]);
    expect(COMPLETENESS_VERIFY_CONTRACT.producedArtifactKeys).toEqual([
      'completeness_verify_result',
    ]);
    expect(COMPLETENESS_VERIFY_CONTRACT.sideEffects).toContain('call_model');
  });

  it('COMPLETENESS_VERIFY_RESULT_KEY = "completeness_verify_result"', () => {
    expect(COMPLETENESS_VERIFY_RESULT_KEY).toBe('completeness_verify_result');
  });

  it('completenessCandidateReportSchema 守卫报告形态（L1 产出可被 schema parse）', () => {
    const report = computeCompletenessCandidates({ writtenEpisodeIds: [] });
    expect(() => completenessCandidateReportSchema.parse(report)).not.toThrow();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 9. Wave 8A.1 四大纯代码信号 + auditGoldenOpeningNamedCast（严格 ADR-3）
// ════════════════════════════════════════════════════════════════════════════

describe('Wave 8A.1 — 防贤者时间 / 提前泄气拦截（post_climax_void_risk & premature_desire_deflation）', () => {
  it('高权重期待（importance >= 0.75）兑现且无续命种子/跨单元 open 持续延时线/新悬念锚 → 触发 premature_desire_deflation + post_climax_void_risk', () => {
    const episodes: EpisodeOutlineForCompleteness[] = [
      { id: 'ep1', index: 0, title: '起势', unit_ref: 'u1', unit_phase: 'setup' },
      { id: 'ep2', index: 1, title: '反杀清算', unit_ref: 'u1', unit_phase: 'climax' },
    ];
    const storyUnits: StoryUnitForCompleteness[] = [
      { id: 'u1', title: '外门复仇单元', plot_mode: '冲突对抗' },
    ];
    const promiseRegistry = promiseRegistrySchema.parse({
      promises: [
        {
          id: 'p-main-revenge',
          title: '清算叛徒长老',
          summary: '主角复仇大目标',
          status: 'fulfilled',
          importance: 0.85,
          resolvedChapter: 'ep2',
        },
      ],
      beats: [
        { id: 'b1', promiseId: 'p-main-revenge', sceneRef: 's1', episodeId: 'ep1', kind: 'plant' },
        { id: 'b2', promiseId: 'p-main-revenge', sceneRef: 's2', episodeId: 'ep2', kind: 'payoff' },
      ],
    });

    const signals = collectAntiDeflationCandidates({
      currentEpisodeId: 'ep2',
      episodes,
      storyUnits,
      promiseRegistry,
    });
    expect(signals.some((s) => s.code === 'premature_desire_deflation')).toBe(true);
    expect(signals.some((s) => s.code === 'post_climax_void_risk')).toBe(true);
    const deflation = signals.find((s) => s.code === 'premature_desire_deflation')!;
    expect(deflation.fulfilledHighImportancePromiseIds).toEqual(['p-main-revenge']);
    expect(deflation.missingRenewalSignals.hasNextDesireSeed).toBe(false);
    expect(deflation.missingRenewalSignals.hasOpenContinuationLine).toBe(false);
    expect(deflation.missingRenewalSignals.hasNewHighSuspenseAnchor).toBe(false);
  });

  it('存在 next_desire_seed、跨单元 open 持续/延时线、或本拍新埋高悬念锚时均不误报', () => {
    const episodes: EpisodeOutlineForCompleteness[] = [
      { id: 'ep1', index: 0, unit_ref: 'u1', unit_phase: 'setup' },
      { id: 'ep2', index: 1, unit_ref: 'u1', unit_phase: 'climax' },
    ];
    const baseRegistry = promiseRegistrySchema.parse({
      promises: [
        {
          id: 'p-hi',
          title: '高权重大目标',
          summary: '...',
          status: 'fulfilled',
          importance: 0.8,
          resolvedChapter: 'ep2',
        },
      ],
      beats: [
        { id: 'b1', promiseId: 'p-hi', sceneRef: 's1', episodeId: 'ep1', kind: 'plant' },
        { id: 'b2', promiseId: 'p-hi', sceneRef: 's2', episodeId: 'ep2', kind: 'payoff' },
      ],
    });

    // ① 填了 anti_deflation_renewal.next_desire_seed
    const withSeed = collectAntiDeflationCandidates({
      currentEpisodeId: 'ep2',
      episodes,
      storyUnits: [
        {
          id: 'u1',
          title: '单元1',
          anti_deflation_renewal: { next_desire_seed: '血玉指向中州暗阁' },
        },
      ],
      promiseRegistry: baseRegistry,
    });
    expect(withSeed).toEqual([]);

    // ② 存在跨单元 open 态持续线 / 延时线
    const sgWithOpenLine = sceneGraphSchema.parse({
      nodes: [
        {
          id: 's1',
          episodeId: 'ep1',
          storyTime: 0,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          lineTags: ['L-cont'],
        },
        {
          id: 's3',
          episodeId: 'ep3',
          storyTime: 2,
          presentationOrder: { chapter: 2, pos: 0 },
          role: 'normal',
          lineTags: ['L-cont'],
        },
      ],
      edges: [],
      lines: [
        {
          id: 'L-cont',
          name: '宗门大劫倒计时',
          topology_role: 'converging',
          line_function: '延时线·任务延迟',
          visibility: { status: 'open' },
        },
      ],
    }) as SceneGraph;
    const withLine = collectAntiDeflationCandidates({
      currentEpisodeId: 'ep2',
      episodes: [...episodes, { id: 'ep3', index: 2, unit_ref: 'u2', unit_phase: 'setup' }],
      storyUnits: [
        { id: 'u1', title: '单元1' },
        { id: 'u2', title: '单元2' },
      ],
      sceneGraph: sgWithOpenLine,
      promiseRegistry: baseRegistry,
    });
    expect(withLine).toEqual([]);

    // ③ 本拍（ep2）新埋高悬念锚
    const registryWithNewAnchor = promiseRegistrySchema.parse({
      promises: [
        {
          id: 'p-hi',
          title: '高权重大目标',
          summary: '...',
          status: 'fulfilled',
          importance: 0.8,
          resolvedChapter: 'ep2',
        },
        {
          id: 'p-new',
          title: '禁地七日倒计时',
          summary: '新危机',
          status: 'open',
          importance: 0.65,
          category: 'countdown_crisis',
        },
      ],
      beats: [
        { id: 'b1', promiseId: 'p-hi', sceneRef: 's1', episodeId: 'ep1', kind: 'plant' },
        { id: 'b2', promiseId: 'p-hi', sceneRef: 's2', episodeId: 'ep2', kind: 'payoff' },
        { id: 'b3', promiseId: 'p-new', sceneRef: 's2', episodeId: 'ep2', kind: 'plant' },
      ],
    });
    const withNewAnchor = collectAntiDeflationCandidates({
      currentEpisodeId: 'ep2',
      episodes,
      storyUnits: [{ id: 'u1', title: '单元1' }],
      promiseRegistry: registryWithNewAnchor,
    });
    expect(withNewAnchor).toEqual([]);
  });

  it('literary_freeform 直接静默跳过；单章/单元 freeform_override 或 intentional_variance_reason 自动豁免', () => {
    const episodes: EpisodeOutlineForCompleteness[] = [
      { id: 'ep2', index: 1, title: '尘埃落定', unit_ref: 'u1', unit_phase: 'climax' },
    ];
    const promiseRegistry = promiseRegistrySchema.parse({
      promises: [
        {
          id: 'p1',
          title: '终局目标',
          summary: '...',
          status: 'fulfilled',
          importance: 0.9,
          resolvedChapter: 'ep2',
        },
      ],
      beats: [{ id: 'b1', promiseId: 'p1', sceneRef: 's2', episodeId: 'ep2', kind: 'payoff' }],
    });

    expect(
      collectAntiDeflationCandidates({
        structureStrictness: 'literary_freeform',
        currentEpisodeId: 'ep2',
        episodes,
        storyUnits: [{ id: 'u1', title: '单元1' }],
        promiseRegistry,
      }),
    ).toEqual([]);

    expect(
      collectAntiDeflationCandidates({
        currentEpisodeId: 'ep2',
        episodes: [{ ...episodes[0], freeform_override: true }],
        storyUnits: [{ id: 'u1', title: '单元1' }],
        promiseRegistry,
      }),
    ).toEqual([]);

    expect(
      collectAntiDeflationCandidates({
        currentEpisodeId: 'ep2',
        episodes,
        storyUnits: [
          { id: 'u1', title: '单元1', intentional_variance_reason: '大仇得报后的彻底留白余韵' },
        ],
        promiseRegistry,
      }),
    ).toEqual([]);
  });
});

describe('Wave 8A.1 — 连续 N 章核心卖点断粮候选（SellingPointStarvationCandidate，严格 ADR-3）', () => {
  const makeStarvedEpisodes = (count: number): EpisodeOutlineForCompleteness[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `ep${i + 1}`,
      index: i,
      title: `日常水章 ${i + 1}：炼丹与闲聊`, // 故意包含 keywords 文字以验证 ADR-3 绝不做关键词否决门禁！
      unit_ref: 'u-side',
      unit_phase: 'setup',
    }));

  it('按松紧度默认阈值（commercial_tight=3 / balanced_organic=5）严格结构计数；selling_point_keywords 仅透传绝不否决', () => {
    const episodes = makeStarvedEpisodes(4);
    const storyUnits: StoryUnitForCompleteness[] = [
      { id: 'u-side', title: '闲逛日常', plot_mode: '情感关系' },
    ];

    // balanced_organic 默认 5 章 → 4 章未达阈值不触发
    expect(
      collectSellingPointStarvationCandidate({
        episodes,
        storyUnits,
        primaryPlotModes: ['冲突对抗'],
        coreSellingPoint: '废柴炼丹逆袭打脸',
        sellingPointKeywords: ['炼丹', '闲聊'],
        structureStrictness: 'balanced_organic',
      }),
    ).toBeNull();

    // commercial_tight 默认 3 章 → 4 >= 3 触发，且即使标题含 selling_point_keywords 也绝不否决（ADR-3！）
    const tightHit = collectSellingPointStarvationCandidate({
      episodes,
      storyUnits,
      primaryPlotModes: ['冲突对抗'],
      coreSellingPoint: '废柴炼丹逆袭打脸',
      sellingPointKeywords: ['炼丹', '闲聊'],
      structureStrictness: 'commercial_tight',
    });
    expect(tightHit).not.toBeNull();
    expect(tightHit?.code).toBe('selling_point_starvation');
    expect(tightHit?.consecutiveStarvationChapters).toBe(4);
    expect(tightHit?.thresholdChapters).toBe(3);
    expect(tightHit?.starvedEpisodeIds).toEqual(['ep1', 'ep2', 'ep3', 'ep4']);
    expect(tightHit?.sellingPointKeywords).toEqual(['炼丹', '闲聊']);
  });

  it('命中 selling_point_beat / primary_plot_modes / core 期待节拍均重置连续断粮计数；plotRuler 阈值生效', () => {
    const episodes = makeStarvedEpisodes(5);
    // ep3 命中 selling_point_beat → 末尾仅 ep4, ep5 连续 2 章断粮
    episodes[2].selling_point_beat = true;
    expect(
      collectSellingPointStarvationCandidate({
        episodes,
        storyUnits: [{ id: 'u-side', plot_mode: '情感关系' }],
        primaryPlotModes: ['冲突对抗'],
        plotRuler: { sellingPointMaxStarvationChapters: 3 },
      }),
    ).toBeNull();

    // 标尺收紧为 2 章 → ep4, ep5 命中
    const hit2 = collectSellingPointStarvationCandidate({
      episodes,
      storyUnits: [{ id: 'u-side', plot_mode: '情感关系' }],
      primaryPlotModes: ['冲突对抗'],
      plotRuler: { sellingPointMaxStarvationChapters: 2 },
    });
    expect(hit2?.starvedEpisodeIds).toEqual(['ep4', 'ep5']);
  });

  it('literary_freeform 与单章/全局 freeform_override 自动豁免断粮警告', () => {
    const episodes = makeStarvedEpisodes(6);
    expect(
      collectSellingPointStarvationCandidate({
        episodes,
        structureStrictness: 'literary_freeform',
      }),
    ).toBeNull();

    const withTrailingFreeform = makeStarvedEpisodes(6);
    withTrailingFreeform[5].freeform_override = true;
    expect(
      collectSellingPointStarvationCandidate({
        episodes: withTrailingFreeform,
        structureStrictness: 'commercial_tight',
      }),
    ).toBeNull();
  });
});

describe('Wave 8A.1 — 反套路同质化检测器（collectAntiFormulaicMonotonyCandidates）', () => {
  it('连续 3 个单元章数相同 + 四拍比例复制 + 波峰高度/位置一致 + 同 plot_mode + 全强断章 → 发射温和提示', () => {
    const candidates = collectAntiFormulaicMonotonyCandidates({
      unitTelemetry: [
        {
          unitId: 'u1',
          chapterCount: 6,
          phaseDistribution: { setup: 1, escalate: 3, climax: 1, harvest: 1 },
          reboundPeakHeight: 0.84,
          reboundPeakPosition: 0.8,
          plotMode: '冲突对抗',
          endsWithHardCliffhanger: true,
        },
        {
          unitId: 'u2',
          chapterCount: 6,
          phaseDistribution: { setup: 1, escalate: 3, climax: 1, harvest: 1 },
          reboundPeakHeight: 0.86,
          reboundPeakPosition: 0.8,
          plotMode: '冲突对抗',
          endsWithHardCliffhanger: true,
        },
        {
          unitId: 'u3',
          chapterCount: 6,
          phaseDistribution: { setup: 1, escalate: 3, climax: 1, harvest: 1 },
          reboundPeakHeight: 0.82,
          reboundPeakPosition: 0.8,
          plotMode: '冲突对抗',
          endsWithHardCliffhanger: true,
        },
      ],
    });

    const patterns = candidates.map((c) => c.pattern);
    expect(patterns).toContain('rigid_cadence_clone');
    expect(patterns).toContain('repeated_plot_mode');
    expect(patterns).toContain('repeated_hard_cliffhanger');
    for (const c of candidates) {
      expect(c.code).toBe('anti_formulaic_monotony');
      expect(c.severity).toBe('info');
      expect(c.label).toBe(ANTI_FORMULAIC_MONOTONY_LABEL);
      expect(c.unitIds).toEqual(['u1', 'u2', 'u3']);
    }
  });

  it('有机节奏变奏（错落章幅/波峰差异/切换模式）或作者标注 intentional_variance_reason 豁免 → 零报警', () => {
    // 1. 有机变奏：章数与波峰错落、模式交替
    const varied = collectAntiFormulaicMonotonyCandidates({
      unitTelemetry: [
        {
          unitId: 'u1',
          chapterCount: 4,
          phaseDistribution: { setup: 1, escalate: 1, climax: 1, harvest: 1 },
          reboundPeakHeight: 0.65,
          reboundPeakPosition: 0.66,
          plotMode: '冲突对抗',
          endsWithHardCliffhanger: true,
        },
        {
          unitId: 'u2',
          chapterCount: 8,
          phaseDistribution: { setup: 2, escalate: 4, climax: 1, harvest: 1 },
          reboundPeakHeight: 0.92,
          reboundPeakPosition: 0.86,
          plotMode: '悬疑解谜',
          endsWithHardCliffhanger: false,
        },
        {
          unitId: 'u3',
          chapterCount: 3,
          phaseDistribution: { setup: 1, escalate: 0, climax: 1, harvest: 1 },
          reboundPeakHeight: 0.52,
          reboundPeakPosition: 0.5,
          plotMode: '建设养成',
          endsWithHardCliffhanger: false,
        },
      ],
    });
    expect(varied).toEqual([]);

    // 2. 中间单元声明 intentional_variance_reason → 打断连续 3 单元同质化
    const exempted = collectAntiFormulaicMonotonyCandidates({
      unitTelemetry: [
        {
          unitId: 'u1',
          chapterCount: 6,
          phaseDistribution: { setup: 1, escalate: 3, climax: 1, harvest: 1 },
          reboundPeakHeight: 0.85,
          reboundPeakPosition: 0.8,
          plotMode: '冲突对抗',
          endsWithHardCliffhanger: true,
        },
        {
          unitId: 'u2',
          chapterCount: 6,
          phaseDistribution: { setup: 1, escalate: 3, climax: 1, harvest: 1 },
          reboundPeakHeight: 0.85,
          reboundPeakPosition: 0.8,
          plotMode: '冲突对抗',
          endsWithHardCliffhanger: true,
          intentionalVarianceReason: '三连擂台对称递进结构',
        },
        {
          unitId: 'u3',
          chapterCount: 6,
          phaseDistribution: { setup: 1, escalate: 3, climax: 1, harvest: 1 },
          reboundPeakHeight: 0.85,
          reboundPeakPosition: 0.8,
          plotMode: '冲突对抗',
          endsWithHardCliffhanger: true,
        },
      ],
    });
    expect(exempted).toEqual([]);
  });
});

describe('Wave 8A.1 — 黄金前三章具名人物审计（auditGoldenOpeningNamedCast）', () => {
  it('统计前 3 章去重具名人物，自动排除 C 级与无名龙套及非角色卡，超 5 人发射 golden_opening_cast_overload 并排序降格候选', () => {
    const episodes: EpisodeOutlineForCompleteness[] = [
      {
        id: 'ep1',
        index: 0,
        unit_ref: 'u1',
        character_progressions: [{ characterId: 'c-hero' }, { characterId: 'c-rival' }],
      },
      {
        id: 'ep2',
        index: 1,
        unit_ref: 'u1',
        character_progressions: [{ characterId: 'c-mentor' }, { characterId: 'c-extra-c' }],
      },
      {
        id: 'ep3',
        index: 2,
        unit_ref: 'u1',
        character_progressions: [{ characterId: 'c-bystander' }, { characterId: 'c-guard-b' }],
      },
      // 第 4 章角色不计入前 3 章预算
      {
        id: 'ep4',
        index: 3,
        unit_ref: 'u2',
        character_progressions: [{ characterId: 'c-late-ch4' }],
      },
    ];
    const sg = sceneGraphSchema.parse({
      nodes: [
        {
          id: 's1',
          episodeId: 'ep1',
          storyTime: 0,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          lineTags: [],
          // c-hero 与 character_progressions 去重；loc-sect 非角色卡排除；c-extra-tag 无名群演排除；c-spy 新计入
          assetRefs: ['c-hero', 'c-spy', 'c-extra-tag', 'loc-sect'],
        },
      ],
      edges: [],
      lines: [],
    }) as SceneGraph;

    const audit = auditGoldenOpeningNamedCast({
      episodes,
      sceneGraph: sg,
      assetCards: [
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
          name: '赵无极',
          characterTier: 'A',
          basics: { functionalRole: '冲突人物' },
        },
        {
          id: 'c-mentor',
          type: 'character',
          name: '青玄子',
          characterTier: 'A',
          basics: { functionalRole: '方法人物' },
        },
        {
          id: 'c-spy',
          type: 'character',
          name: '沈清秋',
          characterTier: 'A',
          basics: { functionalRole: '伪装人物' },
        },
        {
          id: 'c-bystander',
          type: 'character',
          name: '王胖子',
          characterTier: 'B',
          basics: { functionalRole: '背景人物' },
        },
        {
          id: 'c-guard-b',
          type: 'character',
          name: '李执事',
          characterTier: 'B',
          basics: { functionalRole: '任务人物' },
        },
        {
          id: 'c-extra-c',
          type: 'character',
          name: '茶馆小二',
          characterTier: 'C',
          basics: { functionalRole: '背景人物' },
        },
        { id: 'c-extra-tag', type: 'character', name: '围观路人甲', tags: ['无名群演'] },
        { id: 'c-late-ch4', type: 'character', name: '第四章新角', characterTier: 'A' },
        { id: 'loc-sect', type: 'location', name: '青云宗外门' },
      ],
    });

    // 前 3 章去重具名共 6 人（林渊/赵无极/青玄子/沈清秋/王胖子/李执事），排除 c-extra-c (Tier C)、c-extra-tag (龙套标签)、loc-sect (地点)、c-late-ch4 (第4章)
    expect(audit.overloaded).toBe(true);
    expect(audit.signalCode).toBe('golden_opening_cast_overload');
    expect(audit.namedCount).toBe(6);
    expect(audit.maxAllowed).toBe(5);
    expect(audit.excessCount).toBe(1);
    expect(audit.openingEpisodeIds).toEqual(['ep1', 'ep2', 'ep3']);
    expect(audit.excludedExtras.map((e) => e.characterId).sort()).toEqual([
      'c-extra-c',
      'c-extra-tag',
    ]);
    // 降格候选优先排序：背景人物（王胖子）排首位，其次 B 级点状功能人物（李执事），绝不建议降格 S 级主角
    expect(audit.demoteCandidates[0].characterId).toBe('c-bystander');
    expect(audit.demoteCandidates.some((c) => c.characterId === 'c-hero')).toBe(false);
  });

  it('兼容 1-based 章序（index 1..3），预算内（<=5）不触发 overload；computeCompletenessCandidates 聚合输出通过 schema 校验', () => {
    const episodes: EpisodeOutlineForCompleteness[] = [
      {
        id: 'ch1',
        index: 1,
        unit_ref: 'u1',
        unit_phase: 'setup',
        character_progressions: [{ characterId: 'c1' }, { characterId: 'c2' }],
      },
      {
        id: 'ch2',
        index: 2,
        unit_ref: 'u1',
        unit_phase: 'escalate',
        character_progressions: [{ characterId: 'c3' }],
      },
      {
        id: 'ch3',
        index: 3,
        unit_ref: 'u1',
        unit_phase: 'climax',
        character_progressions: [{ characterId: 'c4' }],
      },
      {
        id: 'ch4',
        index: 4,
        unit_ref: 'u2',
        unit_phase: 'setup',
        character_progressions: [{ characterId: 'c5' }, { characterId: 'c6' }],
      },
    ];
    const audit = auditGoldenOpeningNamedCast({ episodes });
    expect(audit.openingEpisodeIds).toEqual(['ch1', 'ch2', 'ch3']);
    expect(audit.namedCount).toBe(4);
    expect(audit.overloaded).toBe(false);
    expect(audit.signalCode).toBeUndefined();

    // 聚合进 computeCompletenessCandidates 并通过 completenessCandidateReportSchema 往返校验
    const report = computeCompletenessCandidates({
      episodes,
      storyUnits: [{ id: 'u1', title: '开篇单元', plot_mode: '冲突对抗' }],
      projectTheme: {
        declaredThemes: ['逆袭'],
        themeMappings: [],
        coreSellingPoint: '退婚逆袭',
        primaryPlotModes: ['冲突对抗'],
      },
      writtenEpisodeIds: ['ch1', 'ch2', 'ch3'],
      currentEpisodeId: 'ch3',
    });
    expect(report.goldenOpeningCast?.namedCount).toBe(4);
    expect(report.theme?.coreSellingPoint).toBe('退婚逆袭');
    expect(() => completenessCandidateReportSchema.parse(report)).not.toThrow();
  });

  it('Wave 8A Major #5 回归：4 个 V3 收集器任一抛异常时透明写入 degradationNotes 且 degraded=true（绝不静默吞错）', () => {
    const baseValidInput = {
      growthCurveRaw: [],
      sceneGraph: sceneGraphSchema.parse({ nodes: [], edges: [], lines: [] }) as SceneGraph,
      emotionCurve: {
        unit: 'episode' as const,
        points: [{ refId: 'ep1', characters: [] }],
        emotional_promises: [],
        catharsis_points: [],
      },
      promiseRegistry: promiseRegistrySchema.parse({ promises: [], beats: [] }) as PromiseRegistry,
      projectTheme: { declaredThemes: ['逆袭'], themeMappings: [] },
      writtenEpisodeIds: ['ep1'],
    };

    // 基线：5 类来源齐全且 V3 未抛错时，degraded=false
    const baseline = computeCompletenessCandidates(baseValidInput);
    expect(baseline.degraded).toBe(false);
    expect(baseline.degradationNote).toBe('');

    // 1. antiDeflation 抛错：通过 indexByEpisodeId 畸形代理触发
    const throwingIndexMap = new Proxy(new Map<string, number>(), {
      get(_target, prop) {
        if (prop === Symbol.iterator) {
          throw new Error('anti-deflation proxy boom');
        }
        return undefined;
      },
    });
    const antiDeflationReport = computeCompletenessCandidates({
      ...baseValidInput,
      episodes: [{ id: 'ep1', index: 0 }],
      indexByEpisodeId: throwingIndexMap,
    });
    expect(antiDeflationReport.degraded).toBe(true);
    expect(antiDeflationReport.degradationNote).toContain('anti-deflation:');
    expect(antiDeflationReport.degradationNote).toContain('anti-deflation proxy boom');
    expect(antiDeflationReport.antiDeflation).toEqual([]);
    expect(() => completenessCandidateReportSchema.parse(antiDeflationReport)).not.toThrow();

    // 2. sellingPointStarvation 抛错：通过 plotRuler 畸形代理触发
    const throwingPlotRuler = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'sellingPointMaxStarvationChapters') {
            throw new Error('selling-point proxy boom');
          }
          return undefined;
        },
      },
    );
    const starvationReport = computeCompletenessCandidates({
      ...baseValidInput,
      episodes: [{ id: 'ep1', index: 0 }],
      plotRuler: throwingPlotRuler as NonNullable<
        Parameters<typeof computeCompletenessCandidates>[0]['plotRuler']
      >,
    });
    expect(starvationReport.degraded).toBe(true);
    expect(starvationReport.degradationNote).toContain('selling-point-starvation:');
    expect(starvationReport.degradationNote).toContain('selling-point proxy boom');
    expect(starvationReport.sellingPointStarvation).toBeNull();
    expect(() => completenessCandidateReportSchema.parse(starvationReport)).not.toThrow();

    // 3. antiFormulaicMonotony 抛错：通过 unitTelemetry 畸形代理触发
    const throwingUnitTelemetry = [
      new Proxy(
        {},
        {
          get() {
            throw new Error('monotony proxy boom');
          },
        },
      ),
    ];
    const monotonyReport = computeCompletenessCandidates({
      ...baseValidInput,
      unitTelemetry: throwingUnitTelemetry as unknown as NonNullable<
        Parameters<typeof computeCompletenessCandidates>[0]['unitTelemetry']
      >,
    });
    expect(monotonyReport.degraded).toBe(true);
    expect(monotonyReport.degradationNote).toContain('anti-formulaic-monotony:');
    expect(monotonyReport.degradationNote).toContain('monotony proxy boom');
    expect(monotonyReport.antiFormulaicMonotony).toEqual([]);
    expect(() => completenessCandidateReportSchema.parse(monotonyReport)).not.toThrow();

    // 4. goldenOpeningCast 抛错：通过 assetCards 畸形代理触发
    const throwingAssetCards = [
      new Proxy(
        {},
        {
          get() {
            throw new Error('golden-cast proxy boom');
          },
        },
      ),
    ];
    const goldenCastReport = computeCompletenessCandidates({
      ...baseValidInput,
      assetCards: throwingAssetCards as unknown as NonNullable<
        Parameters<typeof computeCompletenessCandidates>[0]['assetCards']
      >,
    });
    expect(goldenCastReport.degraded).toBe(true);
    expect(goldenCastReport.degradationNote).toContain('golden-opening-cast:');
    expect(goldenCastReport.degradationNote).toContain('golden-cast proxy boom');
    expect(goldenCastReport.goldenOpeningCast).toBeUndefined();
    expect(() => completenessCandidateReportSchema.parse(goldenCastReport)).not.toThrow();
  });
});
