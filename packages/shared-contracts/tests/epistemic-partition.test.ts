import { describe, expect, it } from 'vitest';
import {
  formatWorldSimulationSheetForRevision,
  PRELOAD_BLOCK_CHAR_QUOTAS,
  worldSimulationSheetSchema,
  type CognitionSnapshot,
  type WorldPatch,
} from '../src';
import {
  compileEnsembleEpistemicPartition,
  computeTemporalCognitionLag,
  ensembleEpistemicPartitionSchema,
  MAX_TEMPORAL_LAG_CHAIN_DEPTH,
  type TemporalFactLagRecord,
} from '../src/agent-tools';

function fact(
  overrides: Partial<TemporalFactLagRecord> &
    Pick<TemporalFactLagRecord, 'factId' | 'subjectKey' | 'subjectName' | 'predicate' | 'value'>,
): TemporalFactLagRecord {
  return {
    status: 'confirmed',
    ratingScope: 'general',
    ...overrides,
  };
}

describe('epistemic-partition: computeTemporalCognitionLag 时间差联动', () => {
  const chars = [
    { id: 'shen', name: '沈砚' },
    { id: 'zhou', name: '周衡' },
  ];

  it('主模式：准确追踪多跳 supersedesFactId 替代链，跳过已知最新态的角色', () => {
    const temporalFacts: TemporalFactLagRecord[] = [
      fact({
        factId: 'f1',
        subjectKey: 'south-gate',
        subjectName: '南门',
        predicate: '守将',
        value: '李校尉',
        status: 'superseded',
        validFromChapterId: 'ch-1',
        validFromOrdinal: 1,
      }),
      fact({
        factId: 'f2',
        subjectKey: 'south-gate',
        subjectName: '南门',
        predicate: '守将',
        value: '赵偏将',
        status: 'superseded',
        supersedesFactId: 'f1',
        validFromChapterId: 'ch-3',
        validFromOrdinal: 3,
      }),
      fact({
        factId: 'f3',
        subjectKey: 'south-gate',
        subjectName: '南门',
        predicate: '守将',
        value: '陈副将',
        status: 'confirmed',
        supersedesFactId: 'f2',
        validFromChapterId: 'ch-5',
        validFromOrdinal: 5,
      }),
    ];
    const cognitionSnapshot: CognitionSnapshot = {
      characters: [
        {
          characterSubjectId: 'shen',
          facts: [
            {
              path: '/knows/南门守将',
              status: 'believes_true',
              value: '陈副将',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
        {
          characterSubjectId: 'zhou',
          facts: [
            {
              path: '/knows/南门守将',
              status: 'believes_true',
              value: '李校尉',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
      ],
    };

    const lags = computeTemporalCognitionLag({
      characters: chars,
      cognitionSnapshot,
      temporalFacts,
      allowAdult: false,
      targetOrdinal: 6,
    });
    expect(lags).toHaveLength(1);
    expect(lags[0]).toEqual({
      characterId: 'zhou',
      characterName: '周衡',
      subjectKey: 'south-gate',
      predicate: '守将',
      staleFactId: 'f1',
      staleBeliefValue: '李校尉',
      currentFactId: 'f3',
      currentWorldValue: '陈副将',
      supersededAtChapterId: 'ch-5',
      chainDepth: 2,
      sourceKind: 'temporal_ledger',
    });
  });

  it('防剧透（targetOrdinal）+ 防环熔断 + 32 层深度上限', () => {
    // 1. targetOrdinal 过滤未来事实（f2 在 ch-10，当前 targetOrdinal=5 不应剧透）
    const futureFacts: TemporalFactLagRecord[] = [
      fact({
        factId: 'f1',
        subjectKey: 'city',
        subjectName: '城门',
        predicate: '状态',
        value: '开放',
        status: 'superseded',
        validFromOrdinal: 1,
      }),
      fact({
        factId: 'f2',
        subjectKey: 'city',
        subjectName: '城门',
        predicate: '状态',
        value: '戒严',
        status: 'confirmed',
        supersedesFactId: 'f1',
        validFromOrdinal: 10,
      }),
    ];
    const snap: CognitionSnapshot = {
      characters: [
        {
          characterSubjectId: 'zhou',
          facts: [
            {
              path: '/knows/城门状态',
              status: 'believes_true',
              value: '开放',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
      ],
    };
    expect(
      computeTemporalCognitionLag({
        characters: [chars[1]!],
        cognitionSnapshot: snap,
        temporalFacts: futureFacts,
        allowAdult: false,
        targetOrdinal: 5,
      }),
    ).toEqual([]);

    // 2. ρ 型环链（head -> b -> c -> b）安全终止不死循环
    const cyclicFacts: TemporalFactLagRecord[] = [
      fact({
        factId: 'c',
        subjectKey: 'city',
        subjectName: '城门',
        predicate: '状态',
        value: '开放',
        status: 'superseded',
        supersedesFactId: 'b',
      }),
      fact({
        factId: 'b',
        subjectKey: 'city',
        subjectName: '城门',
        predicate: '状态',
        value: '半开',
        status: 'superseded',
        supersedesFactId: 'c',
      }),
      fact({
        factId: 'head',
        subjectKey: 'city',
        subjectName: '城门',
        predicate: '状态',
        value: '戒严',
        status: 'confirmed',
        supersedesFactId: 'b',
      }),
    ];
    const cycLags = computeTemporalCognitionLag({
      characters: [chars[1]!],
      cognitionSnapshot: snap,
      temporalFacts: cyclicFacts,
      allowAdult: false,
    });
    expect(cycLags).toHaveLength(1);
    expect(cycLags[0]!.chainDepth).toBe(2);

    // 3. 40 层长链受 MAX_TEMPORAL_LAG_CHAIN_DEPTH (32) 截断，最深第 39 层不被无限遍历
    const longChain: TemporalFactLagRecord[] = [];
    for (let i = 0; i <= 40; i++) {
      longChain.push(
        fact({
          factId: `n-${i}`,
          subjectKey: 'gate',
          subjectName: '城门',
          predicate: '密码',
          value: `V${i}`,
          status: i === 40 ? 'confirmed' : 'superseded',
          ...(i > 0 ? { supersedesFactId: `n-${i - 1}` } : {}),
        }),
      );
    }
    const lagsBeyondCap = computeTemporalCognitionLag({
      characters: [chars[1]!],
      knowledgeEvents: [{ characterId: 'zhou', factId: 'n-0', value: 'V0' }],
      temporalFacts: longChain,
      allowAdult: false,
    });
    expect(lagsBeyondCap).toEqual([]);
    const lagsAtCap = computeTemporalCognitionLag({
      characters: [chars[1]!],
      knowledgeEvents: [
        {
          characterId: 'zhou',
          factId: `n-${40 - MAX_TEMPORAL_LAG_CHAIN_DEPTH}`,
          value: `V${40 - MAX_TEMPORAL_LAG_CHAIN_DEPTH}`,
        },
      ],
      temporalFacts: longChain,
      allowAdult: false,
    });
    expect(lagsAtCap).toHaveLength(1);
    expect(lagsAtCap[0]!.chainDepth).toBe(MAX_TEMPORAL_LAG_CHAIN_DEPTH);
  });

  it('全龄轨物理剥离 adult_only 事实（零泄露）；R18 轨可见', () => {
    const adultFacts: TemporalFactLagRecord[] = [
      fact({
        factId: 'a1',
        subjectKey: 'secret',
        subjectName: '暗室',
        predicate: '交易',
        value: '旧契约',
        status: 'superseded',
        ratingScope: 'adult_only',
      }),
      fact({
        factId: 'a2',
        subjectKey: 'secret',
        subjectName: '暗室',
        predicate: '交易',
        value: '新契约',
        status: 'confirmed',
        supersedesFactId: 'a1',
        ratingScope: 'adult_only',
      }),
    ];
    const events = [{ characterId: 'zhou', factId: 'a1', value: '旧契约' }];
    expect(
      computeTemporalCognitionLag({
        characters: [chars[1]!],
        knowledgeEvents: events,
        temporalFacts: adultFacts,
        allowAdult: false,
      }),
    ).toEqual([]);
    expect(
      computeTemporalCognitionLag({
        characters: [chars[1]!],
        knowledgeEvents: events,
        temporalFacts: adultFacts,
        allowAdult: true,
      }),
    ).toHaveLength(1);
  });

  it('空时态账本自动降级 world_patch_fallback，按客观 replace 演进与认知更新时间检出滞后', () => {
    const patches: WorldPatch[] = [
      {
        id: 'w1',
        sliceId: 'ep1:1',
        subjectId: 'south-gate',
        path: '/守将',
        op: 'replace',
        value: '李校尉',
        axis: 'physical',
        source: 'derived',
        storyTime: 1,
      },
      {
        id: 'c1',
        sliceId: 'ep1:2',
        subjectId: 'zhou',
        path: '/knows/south-gate:守将',
        op: 'replace',
        value: '李校尉',
        axis: 'cognitive',
        source: 'derived',
        storyTime: 2,
      },
      {
        id: 'w2',
        sliceId: 'ep2:5',
        subjectId: 'south-gate',
        path: '/守将',
        op: 'replace',
        value: '陈副将',
        axis: 'physical',
        source: 'derived',
        storyTime: 5,
      },
    ];
    const lags = computeTemporalCognitionLag({
      characters: [chars[1]!],
      temporalFacts: [],
      worldPatches: patches,
      allowAdult: false,
    });
    expect(lags).toHaveLength(1);
    expect(lags[0]!.sourceKind).toBe('world_patch_fallback');
    expect(lags[0]!.staleBeliefValue).toBe('李校尉');
    expect(lags[0]!.currentWorldValue).toBe('陈副将');
  });
});

describe('epistemic-partition: compileEnsembleEpistemicPartition 公/私认知分舱', () => {
  it('单角色独角戏：无滞后/谣言/误判时省略返回 undefined；存在冲突张力时渲染 private_cognition', () => {
    const plainSnap: CognitionSnapshot = {
      characters: [
        {
          characterSubjectId: 'shen',
          facts: [
            {
              path: '/knows/日常',
              status: 'believes_true',
              value: '晴天',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
      ],
    };
    expect(
      compileEnsembleEpistemicPartition({
        onStageCharacters: [{ id: 'shen', name: '沈砚' }],
        cognitionSnapshot: plainSnap,
        allowAdult: false,
      }),
    ).toBeUndefined();

    const tenseSnap: CognitionSnapshot = {
      characters: [
        {
          characterSubjectId: 'shen',
          facts: [
            {
              path: '/knows/毒药来源',
              status: 'believes_true',
              value: '太医署',
              hasReaderPerceivedLayer: false,
              conflictRumors: [
                {
                  rumorId: 'r1',
                  factPath: '/knows/毒药来源',
                  claimedValue: '北境商贩',
                  claimedTier: 'RUMOR_FALSE',
                  sourceSubjectId: '周衡',
                  storyTime: 3,
                },
              ],
            },
          ],
        },
      ],
    };
    const solo = compileEnsembleEpistemicPartition({
      onStageCharacters: [{ id: 'shen', name: '沈砚' }],
      cognitionSnapshot: tenseSnap,
      allowAdult: false,
    });
    expect(solo).toBeDefined();
    expect(solo!.sharedSceneFacts).toEqual([]);
    expect(solo!.renderedMarkdown).toContain('<private_cognition of="沈砚">');
    expect(solo!.renderedMarkdown).toContain('[真伪冲突张力]');
    expect(solo!.renderedMarkdown).toContain('</private_cognition>');
  });

  it('3 角色群像场：精确求全员共知交集 + 独知/部分共知差集 + 滞后 + 谣言，并通过 schema 校验', () => {
    const snap: CognitionSnapshot = {
      characters: [
        {
          characterSubjectId: 'shen',
          facts: [
            {
              path: '/knows/城门封锁令',
              status: 'believes_true',
              value: '昨夜起南门戒严',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/密信真伪',
              status: 'believes_true',
              value: '印鉴系伪造',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/暗道入口',
              status: 'believes_true',
              value: '祠堂井下',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/毒药来源',
              status: 'believes_true',
              value: '太医署',
              hasReaderPerceivedLayer: false,
              conflictRumors: [
                {
                  rumorId: 'r1',
                  factPath: '/knows/毒药来源',
                  claimedValue: '北境商贩私带',
                  claimedTier: 'RUMOR_FALSE',
                  sourceSubjectId: '周衡',
                  storyTime: 4,
                },
              ],
            },
          ],
        },
        {
          characterSubjectId: 'lin',
          facts: [
            {
              path: '/knows/城门封锁令',
              status: 'believes_true',
              value: '昨夜起南门戒严',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/暗道入口',
              status: 'believes_true',
              value: '祠堂井下',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
        {
          characterSubjectId: 'zhou',
          facts: [
            {
              path: '/knows/城门封锁令',
              status: 'believes_true',
              value: '昨夜起南门戒严',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/suspects/沈砚立场',
              status: 'suspects',
              value: '私通北境',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
      ],
    };
    const res = compileEnsembleEpistemicPartition({
      onStageCharacters: [
        { id: 'shen', name: '沈砚' },
        { id: 'lin', name: '林微' },
        { id: 'zhou', name: '周衡' },
      ],
      cognitionSnapshot: snap,
      outdatedLagItems: [
        {
          characterId: 'zhou',
          characterName: '周衡',
          subjectKey: 'south-gate',
          predicate: '南门守将',
          staleFactId: 'f1',
          staleBeliefValue: '李校尉',
          currentFactId: 'f2',
          currentWorldValue: '陈副将',
          chainDepth: 1,
          sourceKind: 'temporal_ledger',
        },
      ],
      allowAdult: false,
    });
    expect(res).toBeDefined();
    expect(ensembleEpistemicPartitionSchema.safeParse(res).success).toBe(true);
    expect(res!.sharedSceneFacts).toHaveLength(1);
    expect(res!.sharedSceneFacts[0]!.factKey).toBe('城门封锁令');
    expect(res!.sharedSceneFacts[0]!.holderIds).toEqual(['shen', 'lin', 'zhou']);
    const shenBlock = res!.privateBlocks.find((b) => b.characterId === 'shen')!;
    expect(shenBlock.exclusiveKnown.some((x) => x.includes('仅沈砚知晓'))).toBe(true);
    expect(shenBlock.exclusiveKnown.some((x) => x.includes('仅与林微共知，其他人不知'))).toBe(true);
    expect(res!.renderedMarkdown).toContain('【本场共知事实】');
    expect(res!.renderedMarkdown).toContain('<private_cognition of="沈砚">');
    expect(res!.renderedMarkdown).toContain('<private_cognition of="周衡">');
    expect(res!.renderedMarkdown).toContain('[蒙在鼓里/世界已变]');

    // worldSimulationSheetSchema 与配额常量校验
    expect(PRELOAD_BLOCK_CHAR_QUOTAS.epistemicPartition).toBe(1400);
    expect(
      worldSimulationSheetSchema.safeParse({
        outdatedNpcAwareness: ['周衡仍以为南门守将为李校尉'],
        epistemicPartition: res,
        summaryText: res!.renderedMarkdown,
      }).success,
    ).toBe(true);
  });

  it('严格配额裁剪（<= maxChars）：高优张力优先保留且 XML 标签 100% 成对闭合', () => {
    const longFacts = Array.from({ length: 10 }, (_, i) => ({
      path: `/knows/共享背景_${i}`,
      status: 'believes_true' as const,
      value: `这是一段很长的全员共享公共背景事实编号${i}，用于测试配额紧张时先裁共知事实`,
      hasReaderPerceivedLayer: false,
    }));
    const snap: CognitionSnapshot = {
      characters: [
        {
          characterSubjectId: 'a',
          facts: [
            ...longFacts,
            {
              path: '/knows/核心真相',
              status: 'believes_true',
              value: '玉玺被掉包',
              hasReaderPerceivedLayer: false,
              conflictRumors: [
                {
                  rumorId: 'r1',
                  factPath: '/knows/核心真相',
                  claimedValue: '玉玺遗失河中',
                  claimedTier: 'RUMOR_FALSE',
                  sourceSubjectId: 'b',
                  storyTime: 2,
                },
              ],
            },
          ],
        },
        {
          characterSubjectId: 'b',
          facts: [
            ...longFacts,
            {
              path: '/knows/独知线索',
              status: 'believes_true',
              value: '密室钥匙在书架夹层后方',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
      ],
    };
    for (const budget of [280, 480, 1400]) {
      const res = compileEnsembleEpistemicPartition({
        onStageCharacters: [
          { id: 'a', name: '甲' },
          { id: 'b', name: '乙' },
        ],
        cognitionSnapshot: snap,
        allowAdult: false,
        maxChars: budget,
      });
      expect(res).toBeDefined();
      const md = res!.renderedMarkdown;
      expect(md.length).toBeLessThanOrEqual(budget);
      const opens = (md.match(/<private_cognition\b/g) ?? []).length;
      const closes = (md.match(/<\/private_cognition>/g) ?? []).length;
      expect(opens).toBe(closes);
      expect(md).toContain('[真伪冲突张力]');
    }
  });

  it('全龄模式防侧信道：adult_only 信号事实、谣言与滞后在交/差集前被彻底物理剥离', () => {
    const snap: CognitionSnapshot = {
      characters: [
        {
          characterSubjectId: 'a',
          facts: [
            {
              path: '/knows/正常公知',
              status: 'believes_true',
              value: '明早出发',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/密约',
              status: 'believes_true',
              value: '<!-- ADULT_ONLY --> R18 私密交易',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/线索',
              status: 'believes_true',
              value: '账本在书房',
              hasReaderPerceivedLayer: false,
              conflictRumors: [
                {
                  rumorId: 'r-adult',
                  factPath: '/knows/线索',
                  claimedValue: 'NSFW explicit sex 谣言',
                  claimedTier: 'RUMOR_FALSE',
                  storyTime: 2,
                },
              ],
            },
          ],
        },
        {
          characterSubjectId: 'b',
          facts: [
            {
              path: '/knows/正常公知',
              status: 'believes_true',
              value: '明早出发',
              hasReaderPerceivedLayer: false,
            },
            {
              path: '/knows/密约',
              status: 'believes_true',
              value: '<!-- ADULT_ONLY --> R18 私密交易',
              hasReaderPerceivedLayer: false,
            },
          ],
        },
      ],
    };
    const res = compileEnsembleEpistemicPartition({
      onStageCharacters: [
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
      ],
      cognitionSnapshot: snap,
      outdatedLagItems: [
        {
          characterId: 'b',
          characterName: '乙',
          subjectKey: 's1',
          predicate: 'r18密约',
          staleFactId: 'f1',
          staleBeliefValue: '成人向旧约',
          currentFactId: 'f2',
          currentWorldValue: '成人向新约',
          chainDepth: 1,
          sourceKind: 'temporal_ledger',
        },
      ],
      allowAdult: false,
    });
    expect(res).toBeDefined();
    expect(res!.sharedSceneFacts.map((f) => f.factKey)).toEqual(['正常公知']);
    expect(res!.renderedMarkdown).not.toMatch(/ADULT_ONLY|R18|NSFW|成人向/i);
    const aBlk = res!.privateBlocks.find((b) => b.characterId === 'a')!;
    expect(aBlk.conflictRumors).toEqual([]);
    expect(res!.privateBlocks.find((b) => b.characterId === 'b')).toBeUndefined();
  });

  it('formatWorldSimulationSheetForRevision 在 summaryText 截断时兜底补挂分舱与滞后行，保预算、闭标签且全龄零泄露', () => {
    const fullPartition = compileEnsembleEpistemicPartition({
      onStageCharacters: [
        { id: 'lin', name: '林夜' },
        { id: 'su', name: '苏墨' },
      ],
      cognitionSnapshot: {
        characters: [
          {
            characterSubjectId: 'lin',
            facts: [
              {
                path: '/knows/古钟失窃',
                status: 'believes_true',
                value: true,
                hasReaderPerceivedLayer: false,
              },
              {
                path: '/knows/暗门钥匙',
                status: 'believes_true',
                value: '藏在书架夹层',
                hasReaderPerceivedLayer: false,
                conflictRumors: [
                  {
                    rumorId: 'r-1',
                    factPath: '/knows/暗门钥匙',
                    claimedValue: '已被管家丢进河里',
                    claimedTier: 'RUMOR_FALSE',
                    sourceSubjectId: '周衡',
                    storyTime: 10,
                  },
                ],
              },
            ],
          },
          {
            characterSubjectId: 'su',
            facts: [
              {
                path: '/knows/古钟失窃',
                status: 'believes_true',
                value: true,
                hasReaderPerceivedLayer: false,
              },
              {
                path: '/misunderstands/城主立场',
                status: 'believes_false',
                value: '以为城主仍是盟友',
                hasReaderPerceivedLayer: false,
              },
            ],
          },
        ],
      },
      outdatedLagItems: [
        {
          characterId: 'su',
          characterName: '苏墨',
          subjectKey: 'lord',
          predicate: '城主生死',
          staleFactId: 'f1',
          staleBeliefValue: '城主健在',
          currentFactId: 'f2',
          currentWorldValue: '城主已遇刺',
          chainDepth: 1,
          sourceKind: 'world_patch_fallback',
        },
      ],
      allowAdult: false,
    })!;

    // 1. summaryText 已完整包含 renderedMarkdown 时零重复补挂
    const intact = formatWorldSimulationSheetForRevision({
      summaryText: `【在场基线】\n- 林夜\n${fullPartition.renderedMarkdown}`,
      epistemicPartition: fullPartition,
      outdatedNpcAwareness: [
        '苏墨 仍以为「城主生死=城主健在」，不知世界已变更为「城主生死=城主已遇刺」',
      ],
    });
    expect(intact).toBe(`【在场基线】\n- 林夜\n${fullPartition.renderedMarkdown}`);

    // 2. summaryText 紧张截断丢失私密块与闭合标签时兜底补挂且 XML 标签成对闭合
    const truncatedBase = `【在场基线】\n- 林夜\n${fullPartition.renderedMarkdown.slice(0, 32)}…`;
    const recovered = formatWorldSimulationSheetForRevision(
      {
        summaryText: truncatedBase,
        epistemicPartition: fullPartition,
        outdatedNpcAwareness: [
          '苏墨 仍以为「城主生死=城主健在」，不知世界已变更为「城主生死=城主已遇刺」',
          '周衡 仍以为「北门守备=满编」，不知世界已变更为「北门守备=撤离」',
        ],
      },
      { maxEpistemicChars: 600 },
    );
    const supplement = recovered.slice(truncatedBase.length).trim();
    expect(supplement.length).toBeLessThanOrEqual(600);
    expect(supplement).toContain('已被管家丢进河里');
    expect(supplement).toContain('城主已遇刺');
    expect(supplement).toContain('北门守备=撤离');
    const opens = supplement.match(/<private_cognition\b[^>]*>/g) ?? [];
    const closes = supplement.match(/<\/private_cognition>/g) ?? [];
    expect(opens.length).toBeGreaterThan(0);
    expect(opens.length).toBe(closes.length);

    // 3. 默认 Fail-Closed 剥离 adult_only 信号，仅 allowAdult: true 放行
    const adultSheet = {
      summaryText: '【在场基线】\n- 常规摘要',
      epistemicPartition: {
        onStageCharacterIds: ['lin'],
        sharedSceneFacts: [
          { factKey: 'pub', summary: '雨夜停电', holderIds: ['lin', 'su'] },
          { factKey: 'r18', summary: '<!-- ADULT_ONLY --> R18 私密交易', holderIds: ['lin', 'su'] },
        ],
        privateBlocks: [
          {
            characterId: 'lin',
            characterName: '林夜',
            exclusiveKnown: ['正常线索：密道在井底', 'rating_scope: adult_only 禁忌密约'],
            privateMisbeliefs: [],
            outdatedLag: [],
            conflictRumors: [],
          },
        ],
        renderedMarkdown: '',
      },
      outdatedNpcAwareness: [
        '林夜 仍以为「钥匙=完整」，不知世界已变更为「钥匙=折断」',
        '<!-- ADULT_ONLY --> 苏墨仍以为 R18 密约有效',
      ],
    };
    const generalOut = formatWorldSimulationSheetForRevision(adultSheet);
    expect(generalOut).toContain('雨夜停电');
    expect(generalOut).toContain('密道在井底');
    expect(generalOut).toContain('钥匙=折断');
    expect(generalOut).not.toMatch(/ADULT_ONLY|adult_only|R18|禁忌密约/i);

    const adultOut = formatWorldSimulationSheetForRevision(adultSheet, { allowAdult: true });
    expect(adultOut).toContain('R18 私密交易');
    expect(adultOut).toContain('禁忌密约');
  });
});
