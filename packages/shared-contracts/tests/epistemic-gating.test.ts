import { describe, expect, it } from 'vitest';
import {
  applyPatches,
  reduceSubject,
  worldPatchInputSchema,
  worldPatchSchema,
  type WorldPatch,
  type WorldPatchInput,
} from '../src';
import {
  arbitrateCognitivePatch,
  CONFLICT_RUMORS_STATE_KEY,
  EPISTEMIC_TIERS_STATE_KEY,
  evaluateEpistemicAdmissionGate,
  extractConflictRumorsFromReducedState,
  extractEpistemicTiersFromReducedState,
  getCognitionAtTime,
  MAX_CONFLICT_RUMORS_PER_PATH,
  normalizeEpistemicFactKey,
  projectBeliefStatus,
  rankEpistemicTier,
  stripInternalEpistemicStateKeys,
  type CharacterAbilityProfile,
  type EpistemicPatchMeta,
} from '../src/agent-tools';
import { worldFieldClaimSchema } from '../src/contracts/world-field-evidence';

function makePatch(
  overrides: Partial<WorldPatch> & Pick<WorldPatch, 'id' | 'path' | 'storyTime'>,
): WorldPatch {
  return {
    sliceId: `ep1:${overrides.storyTime}`,
    subjectId: 'char-a',
    op: 'replace',
    value: '真相',
    axis: 'cognitive',
    source: 'derived',
    ...overrides,
  };
}

function makeInput(
  overrides: Partial<WorldPatchInput> & Pick<WorldPatchInput, 'subjectId' | 'path'>,
): WorldPatchInput {
  return {
    op: 'replace',
    value: 'val',
    axis: 'cognitive',
    ...overrides,
  };
}

describe('epistemic-gating: 5 级单调仲裁与向后兼容', () => {
  it('未带 epistemicMeta 的存量认知 patch 保持 LWW 且绝不创建内部元数据键', () => {
    const patches = [
      makePatch({ id: 'p1', path: '/knows/密信', value: '旧值', storyTime: 1 }),
      makePatch({ id: 'p2', path: '/knows/密信', value: '新值', storyTime: 2 }),
    ];
    const { state, issues } = applyPatches({}, patches);
    expect(issues).toEqual([]);
    expect(state).toEqual({ knows: { 密信: '新值' } });
    expect(Object.hasOwn(state, EPISTEMIC_TIERS_STATE_KEY)).toBe(false);
    expect(Object.hasOwn(state, CONFLICT_RUMORS_STATE_KEY)).toBe(false);
    const view = projectBeliefStatus(state, 'char-a');
    expect(Object.keys(view.facts[0]!)).toEqual([
      'path',
      'status',
      'value',
      'hasReaderPerceivedLayer',
    ]);
  });

  it('rankEpistemicTier 与 normalizeEpistemicFactKey 行为确定', () => {
    expect(rankEpistemicTier(undefined)).toBe(0);
    expect(rankEpistemicTier('RUMOR_FALSE')).toBe(1);
    expect(rankEpistemicTier('HEARSAY')).toBe(2);
    expect(rankEpistemicTier('INFERRED')).toBe(3);
    expect(rankEpistemicTier('WITNESS')).toBe(4);
    expect(rankEpistemicTier('ACTOR')).toBe(5);
    expect(normalizeEpistemicFactKey('/knows/幕后黑手')).toBe('幕后黑手');
    expect(normalizeEpistemicFactKey('/misunderstands/幕后黑手')).toBe('幕后黑手');
    expect(normalizeEpistemicFactKey('believes/King~1Secret')).toBe('king/secret');
  });

  it('ACTOR/WITNESS 亲历真相不被低级或未标级 derived 覆写，冲突值转挂 __conflictRumors', () => {
    const patches = [
      makePatch({
        id: 'p1',
        path: '/knows/毒药来源',
        value: '太医署',
        storyTime: 1,
        epistemicMeta: { acquisitionTier: 'WITNESS' },
      }),
      makePatch({
        id: 'p2',
        path: '/knows/毒药来源',
        value: '北境商贩',
        storyTime: 2,
        evidenceSceneId: 'sc-2',
        epistemicMeta: { acquisitionTier: 'RUMOR_FALSE', sourceSubjectId: 'char-b' },
      }),
      // 未标级 derived 保守按 HEARSAY(2) < WITNESS(4) 计
      makePatch({
        id: 'p3',
        path: '/knows/毒药来源',
        value: '江湖游医',
        storyTime: 3,
      }),
      // 同值低级 patch 跳过，不降级不造假冲突
      makePatch({
        id: 'p4',
        path: '/knows/毒药来源',
        value: '太医署',
        storyTime: 4,
        epistemicMeta: { acquisitionTier: 'HEARSAY' },
      }),
      // 低级 remove 不可抹除亲历真相
      makePatch({
        id: 'p5',
        path: '/knows/毒药来源',
        op: 'remove',
        value: undefined,
        storyTime: 5,
        epistemicMeta: { acquisitionTier: 'HEARSAY' },
      }),
    ];
    const { state } = reduceSubject(patches, 'char-a');
    expect((state.knows as Record<string, unknown>)['毒药来源']).toBe('太医署');
    expect(extractEpistemicTiersFromReducedState(state).get('/knows/毒药来源')).toBe('WITNESS');
    const rumors = extractConflictRumorsFromReducedState(state).get('/knows/毒药来源') ?? [];
    expect(rumors).toHaveLength(2);
    expect(rumors.map((r) => r.claimedValue)).toEqual(['北境商贩', '江湖游医']);
    expect(rumors[0]!.sourceSubjectId).toBe('char-b');
    expect(rumors[1]!.claimedTier).toBe('HEARSAY');

    const view = projectBeliefStatus(state, 'char-a');
    expect(view.facts[0]!.acquisitionTier).toBe('WITNESS');
    expect(view.facts[0]!.conflictRumors).toHaveLength(2);

    const stripped = stripInternalEpistemicStateKeys(state);
    expect(stripped).toEqual({ knows: { 毒药来源: '太医署' } });
    expect(Object.hasOwn(state, EPISTEMIC_TIERS_STATE_KEY)).toBe(true);
  });

  it('跨桶冲突对齐：/knows/幕后黑手(ACTOR) 拦截 /misunderstands/幕后黑手(RUMOR_FALSE) 并归档', () => {
    const patches = [
      makePatch({
        id: 'p1',
        path: '/knows/幕后黑手',
        value: '宰相',
        storyTime: 1,
        epistemicMeta: { acquisitionTier: 'ACTOR' },
      }),
      makePatch({
        id: 'p2',
        path: '/misunderstands/幕后黑手',
        value: '北境密探',
        storyTime: 2,
        epistemicMeta: { acquisitionTier: 'RUMOR_FALSE', sourceSubjectId: 'char-c' },
      }),
    ];
    const state = getCognitionAtTime(patches, 'char-a');
    expect(state.misunderstands).toBeUndefined();
    expect((state.knows as Record<string, unknown>)['幕后黑手']).toBe('宰相');
    const rumors = extractConflictRumorsFromReducedState(state).get('/knows/幕后黑手') ?? [];
    expect(rumors).toHaveLength(1);
    expect(rumors[0]!.claimedValue).toBe('北境密探');
    expect(rumors[0]!.factPath).toBe('/knows/幕后黑手');
  });

  it('跨桶升级 + RUMOR_FALSE->WITNESS/ACTOR 自动归档旧谣言并清理过期桶', () => {
    const patches = [
      makePatch({
        id: 'p1',
        path: '/misunderstands/幕后黑手',
        value: '假替罪羊',
        storyTime: 1,
        epistemicMeta: { acquisitionTier: 'RUMOR_FALSE' },
      }),
      makePatch({
        id: 'p2',
        path: '/knows/幕后黑手',
        value: '真凶宰相',
        storyTime: 2,
        epistemicMeta: { acquisitionTier: 'WITNESS' },
      }),
    ];
    const { state } = applyPatches({}, patches);
    expect(state.misunderstands).toBeUndefined();
    expect((state.knows as Record<string, unknown>)['幕后黑手']).toBe('真凶宰相');
    expect(extractEpistemicTiersFromReducedState(state).get('/knows/幕后黑手')).toBe('WITNESS');
    const rumors = extractConflictRumorsFromReducedState(state).get('/knows/幕后黑手') ?? [];
    expect(rumors).toHaveLength(1);
    expect(rumors[0]!.claimedValue).toBe('假替罪羊');
    expect(rumors[0]!.claimedTier).toBe('RUMOR_FALSE');
  });

  it('升级值命中既有谣言时自动移除已核实谣言，且单路径谣言去重并封顶 8 条', () => {
    const patches: WorldPatch[] = [
      makePatch({
        id: 'truth',
        path: '/knows/宝藏位置',
        value: '东塔',
        storyTime: 1,
        epistemicMeta: { acquisitionTier: 'WITNESS' },
      }),
    ];
    // 重复写入相同谣言只保留 1 条
    patches.push(
      makePatch({
        id: 'dup1',
        path: '/knows/宝藏位置',
        value: '西山',
        storyTime: 2,
        evidenceSceneId: 's1',
        epistemicMeta: { acquisitionTier: 'RUMOR_FALSE', sourceSubjectId: 'u1' },
      }),
      makePatch({
        id: 'dup2',
        path: '/knows/宝藏位置',
        value: '西山',
        storyTime: 3,
        evidenceSceneId: 's1',
        epistemicMeta: { acquisitionTier: 'RUMOR_FALSE', sourceSubjectId: 'u1' },
      }),
    );
    for (let i = 1; i <= 10; i++) {
      patches.push(
        makePatch({
          id: `r-${i}`,
          path: '/knows/宝藏位置',
          value: `假线索-${i}`,
          storyTime: 10 + i,
          epistemicMeta: { acquisitionTier: 'RUMOR_FALSE', sourceSubjectId: `u-${i}` },
        }),
      );
    }
    const { state } = applyPatches({}, patches);
    const list = extractConflictRumorsFromReducedState(state).get('/knows/宝藏位置') ?? [];
    expect(list).toHaveLength(MAX_CONFLICT_RUMORS_PER_PATH);
    expect(list.map((e) => e.claimedValue)).toEqual([
      '假线索-3',
      '假线索-4',
      '假线索-5',
      '假线索-6',
      '假线索-7',
      '假线索-8',
      '假线索-9',
      '假线索-10',
    ]);

    // 高级升级为「假线索-10」时自动从冲突谣言列表剔除该已核实项
    const { state: upgraded } = applyPatches(state, [
      makePatch({
        id: 'confirm',
        path: '/knows/宝藏位置',
        value: '假线索-10',
        storyTime: 30,
        epistemicMeta: { acquisitionTier: 'ACTOR' },
      }),
    ]);
    const afterList = extractConflictRumorsFromReducedState(upgraded).get('/knows/宝藏位置') ?? [];
    expect(afterList.some((e) => e.claimedValue === '假线索-10')).toBe(false);
    expect(afterList).toHaveLength(7);
  });

  it('source === amendment 恒定保有最高作者覆写权并清空冲突谣言与旧锁', () => {
    const out1 = arbitrateCognitivePatch({
      patch: makePatch({
        id: 'a1',
        path: '/knows/x',
        value: '作者修订',
        storyTime: 5,
        source: 'amendment',
      }),
      currentValue: '原真相',
      currentTier: 'ACTOR',
    });
    expect(out1).toEqual({ action: 'apply', clearConflictRumors: true });

    const { state } = applyPatches({}, [
      makePatch({
        id: 'p1',
        path: '/knows/x',
        value: '原真相',
        storyTime: 1,
        epistemicMeta: { acquisitionTier: 'ACTOR' },
      }),
      makePatch({
        id: 'p2',
        path: '/knows/x',
        value: '流言',
        storyTime: 2,
        epistemicMeta: { acquisitionTier: 'RUMOR_FALSE' },
      }),
      makePatch({
        id: 'a1',
        path: '/knows/x',
        value: '作者定稿',
        storyTime: 3,
        source: 'amendment',
      }),
    ]);
    expect(state).toEqual({ knows: { x: '作者定稿' } });
    expect(Object.hasOwn(state, EPISTEMIC_TIERS_STATE_KEY)).toBe(false);
    expect(Object.hasOwn(state, CONFLICT_RUMORS_STATE_KEY)).toBe(false);
  });

  it('分段 checkpoint 折叠满足严格结合律 applyPatches(applyPatches({}, A).state, B) === full', () => {
    const seq: WorldPatch[] = [
      makePatch({
        id: 'p1',
        path: '/misunderstands/案情',
        value: '误判1',
        storyTime: 1,
        epistemicMeta: { acquisitionTier: 'RUMOR_FALSE' },
      }),
      makePatch({
        id: 'p2',
        path: '/knows/案情',
        value: '目击真相',
        storyTime: 2,
        epistemicMeta: { acquisitionTier: 'WITNESS' },
      }),
      makePatch({
        id: 'p3',
        path: '/believes/案情',
        value: '流言2',
        storyTime: 3,
        epistemicMeta: { acquisitionTier: 'HEARSAY', sourceSubjectId: 'npc-1' },
      }),
      makePatch({
        id: 'p4',
        path: '/knows/案情',
        value: '推理版本',
        storyTime: 4,
        epistemicMeta: { acquisitionTier: 'INFERRED' },
      }),
      makePatch({
        id: 'p5',
        path: '/knows/案情',
        value: '亲手确认',
        storyTime: 5,
        epistemicMeta: { acquisitionTier: 'ACTOR' },
      }),
      makePatch({ id: 'p6', path: '/knows/旁支', value: '普通事实', storyTime: 6 }),
      makePatch({ id: 'p7', path: '/hp', value: 80, storyTime: 7, axis: 'physical' }),
    ];
    const full = applyPatches({}, seq);
    for (let k = 0; k <= seq.length; k++) {
      const part1 = applyPatches({}, seq.slice(0, k));
      const part2 = applyPatches(part1.state, seq.slice(k));
      expect(part2.state).toEqual(full.state);
      expect(part2.issues).toEqual(full.issues);
    }
  });

  it('worldPatchSchema / worldPatchInputSchema / worldFieldClaimSchema (strict) 接受可选 epistemicMeta', () => {
    const meta: EpistemicPatchMeta = {
      acquisitionTier: 'INFERRED',
      requiresAbilities: ['法医'],
      noticedCue: '指甲缝残留青苔',
      requiresNoticedCue: true,
      basisFactIds: ['尸体青苔', '密道潮湿'],
    };
    expect(
      worldPatchInputSchema.parse(
        makeInput({ subjectId: 'char-a', path: '/knows/密道抛尸', epistemicMeta: meta }),
      ),
    ).toBeTruthy();
    const patch = worldPatchSchema.parse(
      makePatch({ id: 'p-1', path: '/knows/密道抛尸', storyTime: 10, epistemicMeta: meta }),
    );
    expect(patch.epistemicMeta?.acquisitionTier).toBe('INFERRED');
    const claim = worldFieldClaimSchema.safeParse({
      patch: {
        id: 'p-1',
        sliceId: 'ep1:10',
        subjectId: 'char-a',
        path: '/knows/密道抛尸',
        op: 'replace',
        value: '真相',
        axis: 'cognitive',
        source: 'derived',
        storyTime: 10,
        epistemicMeta: meta,
      },
      generationWitness: {
        episodeId: 'ep1',
        generation: 1,
        sourceRef: {
          domain: 'world-generation',
          sourceId: 'ep1',
          work: { namespace: 'project', workId: 'work-1', registryId: '10001' },
          revision: 'gen-1',
          clock: 'source-generation',
        },
        basis: {},
      },
      outcome: 'applied',
      relation: 'initial',
      issues: [],
      semanticVerification: 'unverified',
    });
    expect(claim.success).toBe(true);
  });
});

describe('epistemic-gating: evaluateEpistemicAdmissionGate 固定点 DAG 闭包校验', () => {
  const profiles = new Map<string, CharacterAbilityProfile>([
    [
      'char-a',
      {
        subjectId: 'char-a',
        abilityTokens: ['法医解剖与毒理鉴定', '细微观察'],
        presentSceneIds: ['sc-1'],
      },
    ],
    ['char-b', { subjectId: 'char-b', abilityTokens: ['剑术'], presentSceneIds: ['sc-2'] }],
    ['char-c', { subjectId: 'char-c', abilityTokens: ['商贸'], presentSceneIds: ['sc-1', 'sc-2'] }],
  ]);

  it('无 epistemicMeta 的存量写入 100% 原样透传且 evaluatedCount = 0', () => {
    const writes = [
      {
        sliceId: 'ep1:1',
        storyTime: 1,
        patches: [
          makeInput({ subjectId: 'char-a', path: '/location', value: '大厅', axis: 'physical' }),
          makeInput({ subjectId: 'char-a', path: '/knows/旧事', value: '已知' }),
        ],
      },
    ];
    const res = evaluateEpistemicAdmissionGate({
      writes,
      priorKnownBySubject: new Map(),
      abilityProfilesBySubject: profiles,
    });
    expect(res.audit.evaluatedCount).toBe(0);
    expect(res.acceptedPatchesBySlice.get('ep1:1')).toHaveLength(2);
  });

  it('章内多跳固定点收敛：A 目击 F1 -> A 推理 F2 -> B 从 A 听闻 F2 -> C 从 B 听闻 F2', () => {
    const writes = [
      {
        sliceId: 'ep2:10',
        storyTime: 10,
        patches: [
          // 刻意倒序排列以验证固定点迭代而非输入顺序依赖
          makeInput({
            subjectId: 'char-c',
            path: '/knows/密道藏毒',
            epistemicMeta: { acquisitionTier: 'HEARSAY', sourceSubjectId: 'char-b' },
          }),
          makeInput({
            subjectId: 'char-b',
            path: '/knows/密道藏毒',
            epistemicMeta: { acquisitionTier: 'HEARSAY', sourceSubjectId: 'char-a' },
          }),
          makeInput({
            subjectId: 'char-a',
            path: '/knows/密道藏毒',
            epistemicMeta: {
              acquisitionTier: 'INFERRED',
              requiresAbilities: ['法医'],
              noticedCue: '杯沿紫黑结晶',
              requiresNoticedCue: true,
              basisFactIds: ['杯沿残留毒粉', '库房密道'],
            },
          }),
          makeInput({
            subjectId: 'char-a',
            path: '/knows/杯沿残留毒粉',
            evidenceSceneId: 'sc-1',
            epistemicMeta: { acquisitionTier: 'WITNESS', noticedCue: '举杯凑近嗅闻' },
          }),
        ],
      },
    ];
    const res = evaluateEpistemicAdmissionGate({
      writes,
      priorKnownBySubject: new Map([['char-a', new Set(['/knows/库房密道'])]]),
      abilityProfilesBySubject: profiles,
      concealedFactKeys: new Set(['杯沿残留毒粉']),
    });
    expect(res.audit.rejectedCount).toBe(0);
    expect(res.audit.acceptedCount).toBe(4);
    expect(res.audit.fixedPointIterations).toBeGreaterThanOrEqual(4);
    expect(res.acceptedPatchesBySlice.get('ep2:10')).toHaveLength(4);
  });

  it('3 色 DFS 拦截推理自环与多节点环，并使下游依赖报 missing_premise', () => {
    const writes = [
      {
        sliceId: 'ep3:1',
        storyTime: 1,
        patches: [
          makeInput({
            subjectId: 'char-a',
            path: '/knows/结论A',
            epistemicMeta: { acquisitionTier: 'INFERRED', basisFactIds: ['结论B'] },
          }),
          makeInput({
            subjectId: 'char-a',
            path: '/knows/结论B',
            epistemicMeta: { acquisitionTier: 'INFERRED', basisFactIds: ['结论A'] },
          }),
          makeInput({
            subjectId: 'char-a',
            path: '/knows/结论C',
            epistemicMeta: { acquisitionTier: 'INFERRED', basisFactIds: ['结论A'] },
          }),
          makeInput({
            subjectId: 'char-a',
            path: '/knows/自循环',
            epistemicMeta: { acquisitionTier: 'INFERRED', basisFactIds: ['自循环'] },
          }),
        ],
      },
    ];
    const res = evaluateEpistemicAdmissionGate({
      writes,
      priorKnownBySubject: new Map(),
      abilityProfilesBySubject: profiles,
    });
    expect(res.audit.acceptedCount).toBe(0);
    expect(res.audit.rejectedCount).toBe(4);
    const byPath = new Map(res.audit.rejections.map((r) => [r.path, r.reason]));
    expect(byPath.get('/knows/结论A')).toBe('inference_cycle');
    expect(byPath.get('/knows/结论B')).toBe('inference_cycle');
    expect(byPath.get('/knows/自循环')).toBe('inference_cycle');
    expect(byPath.get('/knows/结论C')).toBe('missing_premise');
  });

  it('精准拒收 missing_ability / missing_noticed_cue / not_present_at_scene / uninformed_source / 空前提', () => {
    const writes = [
      {
        sliceId: 'ep4:1',
        storyTime: 1,
        patches: [
          // 1. 缺专长（龙套无卡档案 Fail-Closed）
          makeInput({
            subjectId: 'extra-npc',
            path: '/knows/毒理分析',
            epistemicMeta: { acquisitionTier: 'WITNESS', requiresAbilities: ['法医'] },
          }),
          // 2. 隐蔽事实缺 noticedCue
          makeInput({
            subjectId: 'char-a',
            path: '/knows/暗门机关',
            evidenceSceneId: 'sc-1',
            epistemicMeta: { acquisitionTier: 'WITNESS' },
          }),
          // 3. 不在场目击（char-b 仅在 sc-2）
          makeInput({
            subjectId: 'char-b',
            path: '/knows/密室谈话',
            evidenceSceneId: 'sc-1',
            epistemicMeta: { acquisitionTier: 'WITNESS' },
          }),
          // 4. INFERRED 未提供 basisFactIds
          makeInput({
            subjectId: 'char-a',
            path: '/knows/凭空猜想',
            epistemicMeta: { acquisitionTier: 'INFERRED' },
          }),
          // 5. HEARSAY 转述来源不知情
          makeInput({
            subjectId: 'char-c',
            path: '/knows/未知秘密',
            epistemicMeta: { acquisitionTier: 'HEARSAY', sourceSubjectId: 'char-b' },
          }),
        ],
      },
    ];
    const res = evaluateEpistemicAdmissionGate({
      writes,
      priorKnownBySubject: new Map(),
      abilityProfilesBySubject: profiles,
      concealedFactKeys: new Set(['暗门机关']),
    });
    expect(res.audit.acceptedCount).toBe(0);
    expect(res.audit.rejections.map((r) => r.reason)).toEqual([
      'missing_ability',
      'missing_noticed_cue',
      'not_present_at_scene',
      'missing_premise',
      'uninformed_source',
    ]);
  });

  it('RUMOR_FALSE 允许 fabricatedBySource 或来源持有谣言传播，且不污染 knownMap 解锁真知推理', () => {
    const writes = [
      {
        sliceId: 'ep5:1',
        storyTime: 1,
        patches: [
          // 反派主动编造谣言传给 char-b
          makeInput({
            subjectId: 'char-b',
            path: '/misunderstands/假遗诏',
            epistemicMeta: {
              acquisitionTier: 'RUMOR_FALSE',
              sourceSubjectId: 'char-a',
              fabricatedBySource: true,
            },
          }),
          // char-b 再把假遗诏转述给 char-c（合法传播）
          makeInput({
            subjectId: 'char-c',
            path: '/misunderstands/假遗诏',
            epistemicMeta: {
              acquisitionTier: 'RUMOR_FALSE',
              sourceSubjectId: 'char-b',
            },
          }),
          // char-b 试图仅凭 RUMOR_FALSE 推理出真知 -> 应因不在 knownMap 被拒收
          makeInput({
            subjectId: 'char-b',
            path: '/knows/推论真知',
            epistemicMeta: {
              acquisitionTier: 'INFERRED',
              basisFactIds: ['假遗诏'],
            },
          }),
        ],
      },
    ];
    const res = evaluateEpistemicAdmissionGate({
      writes,
      priorKnownBySubject: new Map(),
      abilityProfilesBySubject: profiles,
    });
    expect(res.audit.acceptedCount).toBe(2);
    expect(res.audit.rejectedCount).toBe(1);
    expect(res.audit.rejections[0]!.reason).toBe('missing_premise');
  });
});
