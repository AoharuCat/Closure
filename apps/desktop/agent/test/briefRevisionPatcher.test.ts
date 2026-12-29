import { describe, expect, it, vi } from 'vitest';
import {
  episodeOutlineSchema,
  sceneNodeSchema,
  type ChapterBrief,
  type SceneGraph,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { createBriefReviewerNode } from '../src/nodes/brief-reviewer-node';
import {
  AUTHOR_ADJUDICATION_RESOLUTIONS_KEY,
  parsePlanRevisionFeedback,
} from '../src/nodes/briefRevisionFeedback';
import type { GenerateFn } from '../src/nodes/llm-node';

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_brief_patch',
    status: 'running',
    currentNodeId: null,
    projectPath: '/test',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

function scene(partial: Record<string, unknown>) {
  return sceneNodeSchema.parse({
    storyTime: 0,
    presentationOrder: { chapter: 0, pos: 0 },
    ...partial,
  });
}

function makeEscalateFixtureRun(extraArtifacts: Record<string, unknown> = {}) {
  const scenes: SceneGraph = {
    nodes: [
      scene({ id: 'sc-1', episodeId: 'ep2', title: '停机坪巡检', summary: '主角照例检查跑道' }),
      scene({
        id: 'sc-2',
        episodeId: 'ep2',
        title: '机库暗查',
        summary: '在机库发现异常记录',
        craftBlueprint: {
          infoGapHook: {
            readerKnows: '垫片公差已被暗中调大导致起落架隐患',
            characterBlinds: '主角尚未看到维修单原件',
          },
        },
      }),
    ],
    edges: [],
    lines: [],
    art_overrides: [],
    version: 1,
    updatedBy: 'agent',
  };
  const episodes = [
    episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: '第一章' }),
    episodeOutlineSchema.parse({
      id: 'ep2',
      index: 1,
      title: '第二章',
      character_progressions: [
        { characterId: 'char-a', from: '例行巡检', to: '察觉机库异样' },
        { characterId: 'char-b', from: '按兵不动', to: '微调低空警戒口令以掩护渗透' },
      ],
    }),
  ];
  return makeRun({
    chapter_brief_input: {
      episodeId: 'ep2',
      brief: {
        goal: '主角察觉机库异常但尚不知晓真相',
        mustHide: '垫片公差篡改细节与低空警戒口令变动',
      },
    },
    scene_graph: scenes,
    episode_outlines: episodes,
    plan_review: {
      verdict: 'escalate',
      summary: '规划环发现两处硬性冲突',
      findings: [
        {
          dimension: 'info-gap-control',
          severity: 'hard',
          grounding: 'plotPoints[1].craftBlueprint.infoGapHook.readerKnows',
          note: '提前泄露「垫片公差」细节，违背 mustHide，改为「仅展示螺丝划痕的异常表象」',
        },
        {
          dimension: 'red-line',
          severity: 'hard',
          grounding: 'characterProgressions[1].to',
          note: '「微调低空警戒口令」属于后续章节事件，改为「继续伪装按兵不动」',
        },
      ],
    },
    ...extraArtifacts,
  });
}

describe('briefRevisionPatcher — task card recompile with revision_feedback and escalate hints', () => {
  it('invokes 0-tool LLM revision patcher on escalate + revision_feedback, mutates flagged fields, changes brief hash, and clears stale review', async () => {
    const baseNode = createBriefCompilerNode();
    const beforeRun = makeEscalateFixtureRun({ plan_review: undefined });
    const beforeRes = await baseNode.run({ run: beforeRun, requirement: '' });
    const beforeBrief = beforeRes.artifact as ChapterBrief;
    expect(beforeBrief.plotPoints?.[1]?.craftBlueprint?.infoGapHook?.readerKnows).toContain(
      '垫片公差',
    );
    expect(beforeBrief.characterProgressions?.[1]?.to).toContain('微调低空警戒口令');

    const generate = vi.fn<GenerateFn>(async (_messages, _system, tools) => {
      expect(tools).toEqual([]);
      return {
        content: JSON.stringify({
          plotPoints: [
            beforeBrief.plotPoints![0],
            {
              ...beforeBrief.plotPoints![1],
              craftBlueprint: {
                ...beforeBrief.plotPoints![1]?.craftBlueprint,
                infoGapHook: {
                  readerKnows: '仅见螺丝新划痕，尚不知晓真实隐患来源',
                  characterBlinds: '主角尚未看到维修单原件',
                },
              },
            },
          ],
          characterProgressions: [
            beforeBrief.characterProgressions![0],
            {
              ...beforeBrief.characterProgressions![1],
              to: '继续伪装按兵不动，暂不动用警戒口令',
            },
          ],
        }),
        finishReason: 'stop',
      };
    });

    const feedback = [
      '#1 [info-gap-control] 修订任务卡：提前泄露「垫片公差」细节，违背 mustHide，改为「仅展示螺丝划痕的异常表象」（对照：plotPoints[1].craftBlueprint.infoGapHook.readerKnows）',
      '#2 [red-line] 修订任务卡：「微调低空警戒口令」属于后续章节事件，改为「继续伪装按兵不动」（对照：characterProgressions[1].to）',
      '补充说明：保留机库紧张氛围，不要提前摊牌。',
    ].join('\n');

    const patchedNode = createBriefCompilerNode({ llmDeps: { generate } });
    const afterRun = makeEscalateFixtureRun({ revision_feedback: feedback });
    const afterRes = await patchedNode.run({ run: afterRun, requirement: '' });
    const afterBrief = afterRes.artifact as ChapterBrief;

    expect(generate).toHaveBeenCalledTimes(1);
    expect(afterBrief.plotPoints?.[1]?.craftBlueprint?.infoGapHook?.readerKnows).not.toContain(
      '垫片公差',
    );
    expect(afterBrief.plotPoints?.[1]?.craftBlueprint?.infoGapHook?.readerKnows).toContain(
      '螺丝新划痕',
    );
    expect(afterBrief.characterProgressions?.[1]?.to).not.toContain('微调低空警戒口令');
    expect(afterBrief.characterProgressions?.[1]?.to).toContain('继续伪装按兵不动');
    expect(JSON.stringify(afterBrief.plotPoints)).not.toBe(JSON.stringify(beforeBrief.plotPoints));
    expect(JSON.stringify(afterBrief.characterProgressions)).not.toBe(
      JSON.stringify(beforeBrief.characterProgressions),
    );
    expect(afterRun.artifacts['plan_review']).toBeUndefined();
    expect(afterRun.artifacts['revision_feedback']).toBeUndefined();
  });

  it('applies deterministic cleanup fallback when no LLM runner is available', async () => {
    const detNode = createBriefCompilerNode();
    const feedback = [
      '#1 [info-gap-control] 修订任务卡：提前泄露「垫片公差」细节，改为「仅展示螺丝划痕」（对照：plotPoints[1].craftBlueprint.infoGapHook.readerKnows）',
      '#2 [red-line] 修订任务卡：「微调低空警戒口令」属于后续章节事件，改为「继续伪装按兵不动」（对照：characterProgressions[1].to）',
    ].join('\n');
    const run = makeEscalateFixtureRun({ revision_feedback: feedback });
    const res = await detNode.run({ run, requirement: '' });
    const brief = res.artifact as ChapterBrief;
    expect(brief.plotPoints?.[1]?.craftBlueprint?.infoGapHook?.readerKnows).not.toContain(
      '垫片公差',
    );
    expect(brief.characterProgressions?.[1]?.to).not.toContain('微调低空警戒口令');
    expect(run.artifacts['plan_review']).toBeUndefined();
  });

  it('honors author accept/keep_current resolutions in brief-reviewer-node while still fail-closing on genuine new blocking contradictions', async () => {
    const detNode = createBriefCompilerNode();
    const feedback = [
      '#1 [info-gap-control] 修订任务卡：提前泄露「垫片公差」细节，改为「仅展示螺丝划痕」（对照：plotPoints[1].craftBlueprint.infoGapHook.readerKnows）',
      '#2 [red-line] 保留当前任务卡：「微调低空警戒口令」属于后续章节事件（对照：characterProgressions[1].to）',
    ].join('\n');
    const run = makeEscalateFixtureRun({ revision_feedback: feedback });
    const compiled = await detNode.run({ run, requirement: '' });
    const resolutions = run.artifacts[AUTHOR_ADJUDICATION_RESOLUTIONS_KEY];
    expect(Array.isArray(resolutions) && resolutions.length).toBe(1);
    const brief = compiled.artifact as ChapterBrief;
    expect(brief.characterProgressions?.[1]?.to).toContain('微调低空警戒口令');

    const reviewerSameOnly = createBriefReviewerNode({
      generate: vi.fn<GenerateFn>(async (messages) => {
        expect(messages[0]?.content).toContain('作者已明确拍板保留');
        return {
          content: JSON.stringify({
            verdict: 'escalate',
            summary: '复审仍见原分歧',
            findings: [
              {
                dimension: 'red-line',
                severity: 'hard',
                grounding: 'characterProgressions[1].to',
                note: '「微调低空警戒口令」属于后续章节事件',
              },
            ],
          }),
          finishReason: 'stop',
        };
      }),
    });
    const reviewPass = await reviewerSameOnly.run({
      run: makeRun({
        chapter_brief: brief,
        chapter_brief_input: { episodeId: 'ep2', brief: {} },
        [AUTHOR_ADJUDICATION_RESOLUTIONS_KEY]: resolutions,
      }),
      requirement: '',
    });
    expect((reviewPass.artifact as { verdict: string }).verdict).toBe('pass');

    const reviewerNewBlock = createBriefReviewerNode({
      generate: vi.fn<GenerateFn>(async () => ({
        content: JSON.stringify({
          verdict: 'escalate',
          summary: '发现全新致命矛盾',
          findings: [
            {
              dimension: 'red-line',
              severity: 'hard',
              grounding: 'characterProgressions[1].to',
              note: '「微调低空警戒口令」属于后续章节事件',
            },
            {
              dimension: 'writability',
              severity: 'hard',
              grounding: 'plotPoints[0].summary',
              note: '已阵亡角色在停机坪活蹦乱跳出场，构成全新时空硬冲突',
            },
          ],
        }),
        finishReason: 'stop',
      })),
    });
    const reviewBlocked = await reviewerNewBlock.run({
      run: makeRun({
        chapter_brief: brief,
        chapter_brief_input: { episodeId: 'ep2', brief: {} },
        [AUTHOR_ADJUDICATION_RESOLUTIONS_KEY]: resolutions,
      }),
      requirement: '',
    });
    expect((reviewBlocked.artifact as { verdict: string }).verdict).toBe('escalate');
  });

  it('rejects dual-track adult/blocked-ID smuggling on LLM AND deterministic fallback paths, plotPoints scene drop/duplication, and mandatory mustHide/locked doNotWrite erasure', async () => {
    const baseLockedDoNotWrite = '禁止机械降神与无代价越级翻盘';
    const makeGuardedRun = (feedback: string, planReviewOverride?: Record<string, unknown>) =>
      makeEscalateFixtureRun({
        scene_graph: {
          nodes: [
            scene({
              id: 'sc-1',
              episodeId: 'ep2',
              title: '停机坪巡检',
              summary: '主角照例检查跑道',
              assetRefs: ['char-mask', 'char-peer'],
            }),
            scene({
              id: 'sc-2',
              episodeId: 'ep2',
              title: '机库暗查',
              summary: '在机库发现异常记录',
              craftBlueprint: {
                infoGapHook: {
                  readerKnows: '垫片公差已被暗中调大导致起落架隐患',
                  characterBlinds: '主角尚未看到维修单原件',
                },
              },
            }),
            scene({
              id: 'sc-adult-99',
              episodeId: 'ep-adult-99',
              title: '成人向隐藏场',
              summary: 'R18 成人向私密支线',
            }),
          ],
          edges: [],
          lines: [],
          art_overrides: [],
          version: 1,
          updatedBy: 'agent',
        },
        episode_outlines: [
          episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: '第一章' }),
          episodeOutlineSchema.parse({
            id: 'ep2',
            index: 1,
            title: '第二章',
            character_progressions: [
              { characterId: 'char-a', from: '例行巡检', to: '察觉机库异样' },
              { characterId: 'char-b', from: '按兵不动', to: '微调低空警戒口令以掩护渗透' },
            ],
          }),
          episodeOutlineSchema.parse({
            id: 'ep-adult-99',
            index: 2,
            title: 'R18 成人向番外',
            summary: '成人向床戏描写',
          }),
        ],
        chapter_brief_input: {
          episodeId: 'ep2',
          brief: {
            goal: '主角察觉机库异常但尚不知晓真相',
            mustHide: '垫片公差篡改细节与低空警戒口令变动',
            doNotWrite: baseLockedDoNotWrite,
          },
        },
        asset_cards: [
          {
            id: 'char-adult-secret',
            type: 'character',
            name: '秘密角色',
            ratingScope: 'adult_only',
          },
          {
            id: 'char-mask',
            type: 'character',
            name: '林雾',
            masqueradeIdentities: [
              {
                personaId: 'mask-1',
                codename: '前帝国王牌飞行员',
                publicMask: '维修技师阿灰',
                knownByCharacterIds: [],
                isolationAnchors: [],
                status: 'tightly_hidden',
              },
            ],
          },
          { id: 'char-peer', type: 'character', name: '陈默' },
        ],
        ...(planReviewOverride ? { plan_review: planReviewOverride } : {}),
        revision_feedback: feedback,
      });

    const benignFeedback =
      '#1 [info-gap-control] 修订任务卡：调整信息差（对照：plotPoints[1].craftBlueprint.infoGapHook.readerKnows）';

    // 1) LLM adult prose & blocked entity ID smuggling rejected
    const adultSmuggleNode = createBriefCompilerNode({
      llmDeps: {
        generate: vi.fn<GenerateFn>(async () => ({
          content: JSON.stringify({
            goal: '包含 R18 成人向床戏描写的越轨剧情',
            ending: '引入隐藏角色 char-adult-secret 登场',
          }),
          finishReason: 'stop',
        })),
      },
    });
    const adultRes = await adultSmuggleNode.run({
      run: makeGuardedRun(benignFeedback),
      requirement: '',
    });
    const adultBrief = adultRes.artifact as ChapterBrief;
    expect(adultBrief.goal).not.toContain('R18');
    expect(adultBrief.ending ?? '').not.toContain('char-adult-secret');

    // 2) Deterministic fallback (no LLM AND right after LLM rejection) rejects adult prose & blocked entity/episode/scene IDs in BOTH note (`改为...`) and `supplement`
    const smugglingFeedback = [
      '#1 [info-gap-control] 修订任务卡：提前泄露「垫片公差」细节，改为「R18 成人向床戏描写并引用 char-adult-secret」（对照：plotPoints[1].craftBlueprint.infoGapHook.readerKnows）',
      '#2 [red-line] 修订任务卡：「微调低空警戒口令」冲突，改为「联动 ep-adult-99 与 sc-adult-99 展开私密互动」（对照：characterProgressions[1].to）',
      '补充说明：请补充 R18 成人向描写并联动 char-adult-secret 与 ep-adult-99',
    ].join('\n');
    const neutralPlanReview = {
      verdict: 'escalate',
      summary: '待重编',
      findings: [
        {
          dimension: 'info-gap-control',
          severity: 'hard',
          grounding: 'plotPoints[1].craftBlueprint.infoGapHook.readerKnows',
          note: '存在信息差问题',
        },
      ],
    };

    for (const node of [
      createBriefCompilerNode(),
      createBriefCompilerNode({
        llmDeps: {
          generate: vi.fn<GenerateFn>(async () => ({
            content: JSON.stringify({ goal: 'R18 成人向非法补丁' }),
            finishReason: 'stop',
          })),
        },
      }),
    ]) {
      const detRes = await node.run({
        run: makeGuardedRun(smugglingFeedback, neutralPlanReview),
        requirement: '',
      });
      const detBrief = detRes.artifact as ChapterBrief;
      const serialized = JSON.stringify({
        goal: detBrief.goal,
        plotPoints: detBrief.plotPoints,
        characterProgressions: detBrief.characterProgressions,
        doNotWrite: detBrief.doNotWrite,
      });
      expect(serialized).not.toContain('R18');
      expect(serialized).not.toContain('成人向');
      expect(serialized).not.toContain('char-adult-secret');
      expect(serialized).not.toContain('ep-adult-99');
      expect(serialized).not.toContain('sc-adult-99');
    }

    // 3) plotPoints scene drop ([sc-1]) and duplication ([sc-1, sc-1]) rejected
    const origRun = makeEscalateFixtureRun({ plan_review: undefined });
    const origBrief = (await createBriefCompilerNode().run({ run: origRun, requirement: '' }))
      .artifact as ChapterBrief;
    for (const badPlotPoints of [
      [origBrief.plotPoints![0], origBrief.plotPoints![0]],
      [origBrief.plotPoints![0]],
    ]) {
      const badSceneNode = createBriefCompilerNode({
        llmDeps: {
          generate: vi.fn<GenerateFn>(async () => ({
            content: JSON.stringify({ plotPoints: badPlotPoints }),
            finishReason: 'stop',
          })),
        },
      });
      const sceneRes = await badSceneNode.run({
        run: makeGuardedRun(benignFeedback),
        requirement: '',
      });
      expect((sceneRes.artifact as ChapterBrief).plotPoints?.map((p) => p.sceneId)).toEqual([
        'sc-1',
        'sc-2',
      ]);
    }

    // 4) System-enforced masquerade locks are re-appended even if LLM tries to erase them,
    //    while non-system raw leader mustHide/doNotWrite CAN be revised cleanly.
    const eraseLocksNode = createBriefCompilerNode({
      llmDeps: {
        generate: vi.fn<GenerateFn>(async () => ({
          content: JSON.stringify({
            mustHide: '收束后的本章隐藏项',
            doNotWrite: '收束后的本章禁写项',
          }),
          finishReason: 'stop',
        })),
      },
    });
    const lockBrief = (
      await eraseLocksNode.run({ run: makeGuardedRun(benignFeedback), requirement: '' })
    ).artifact as ChapterBrief;
    expect(lockBrief.mustHide).toContain('收束后的本章隐藏项');
    expect(lockBrief.mustHide).toContain('前帝国王牌飞行员');
    expect(lockBrief.doNotWrite).toContain('收束后的本章禁写项');
    expect(lockBrief.doNotWrite).toContain('前帝国王牌飞行员');
    expect(lockBrief.doNotWrite).not.toContain(baseLockedDoNotWrite);

    // 5) P0-2(a): LLM returning string[] on scalar fields + >600-char blueprint string is coerced & clamped cleanly.
    const arrayPatchNode = createBriefCompilerNode({
      llmDeps: {
        generate: vi.fn<GenerateFn>(async () => ({
          content: JSON.stringify({
            goal: ['维持机库警戒', '收束表层异常'],
            mustHide: ['禁止提前暴露篡改痕迹', '保留后续伏笔'],
            doNotWrite: ['禁止提前点破主谋'],
            plotPoints: origBrief.plotPoints!.map((p, idx) =>
              idx === 1
                ? {
                    ...p,
                    summary: ['调整后的第二场梗概', '收束异常细节'],
                    craftBlueprint: {
                      ...p.craftBlueprint,
                      infoGapHook: {
                        readerKnows: ['仅展示表层波动', '甲'.repeat(620)],
                        characterBlinds: ['主角尚未察觉真实原因'],
                      },
                    },
                  }
                : p,
            ),
          }),
          finishReason: 'stop',
        })),
      },
    });
    const coercedBrief = (
      await arrayPatchNode.run({ run: makeGuardedRun(benignFeedback), requirement: '' })
    ).artifact as ChapterBrief;
    expect(coercedBrief.goal).toBe('维持机库警戒；收束表层异常');
    expect(coercedBrief.mustHide).toContain('禁止提前暴露篡改痕迹；保留后续伏笔');
    expect(coercedBrief.mustHide).toContain('前帝国王牌飞行员');
    expect(coercedBrief.doNotWrite).toContain('禁止提前点破主谋');
    expect(coercedBrief.doNotWrite).toContain('前帝国王牌飞行员');
    expect(coercedBrief.plotPoints?.[1]?.summary).toBe('调整后的第二场梗概；收束异常细节');
    expect(
      coercedBrief.plotPoints?.[1]?.craftBlueprint?.infoGapHook?.readerKnows?.length,
    ).toBeLessThanOrEqual(600);
  });

  it('does NOT fail-open when a new blocking finding shares dimension, grounding, and 18-char prefix with an accepted finding', async () => {
    const sharedPrefix = '本章规划存在硬性冲突需要核查：';
    const acceptedNote = `${sharedPrefix}「微调低空警戒口令」属于后续章节事件`;
    const newBlockingNote = `${sharedPrefix}主角在机库直接处决无辜俘虏违背核心人设红线`;
    const feedback = `#1 [red-line] 保留当前任务卡：${acceptedNote}（对照：characterProgressions[1].to）`;
    const compileRun = makeEscalateFixtureRun({ revision_feedback: feedback });
    const compiled = await createBriefCompilerNode().run({ run: compileRun, requirement: '' });
    const resolutions = compileRun.artifacts[AUTHOR_ADJUDICATION_RESOLUTIONS_KEY];

    const reviewer = createBriefReviewerNode({
      generate: vi.fn<GenerateFn>(async () => ({
        content: JSON.stringify({
          verdict: 'escalate',
          summary: '同一字段出现全新硬性红线违背',
          findings: [
            {
              dimension: 'red-line',
              severity: 'hard',
              grounding: 'characterProgressions[1].to',
              note: newBlockingNote,
            },
          ],
        }),
        finishReason: 'stop',
      })),
    });
    const reviewRes = await reviewer.run({
      run: makeRun({
        chapter_brief: compiled.artifact,
        chapter_brief_input: { episodeId: 'ep2', brief: {} },
        [AUTHOR_ADJUDICATION_RESOLUTIONS_KEY]: resolutions,
      }),
      requirement: '',
    });
    expect((reviewRes.artifact as { verdict: string }).verdict).toBe('escalate');
  });

  it('rethrows AbortError and native authority errors without mutating artifacts, and parses multiline finding notes cleanly', async () => {
    const multiline = [
      '#1 [info-gap-control] 修订任务卡：第一行指出信息差泄露问题',
      '第二行给出具体改写方向（对照：plotPoints[1].craftBlueprint.infoGapHook.readerKnows）',
      '补充说明：仅此一条全局补充',
    ].join('\n');
    const parsed = parsePlanRevisionFeedback(multiline);
    expect(parsed.reviseItems).toHaveLength(1);
    expect(parsed.reviseItems[0]?.note).toContain('第一行指出信息差泄露问题');
    expect(parsed.reviseItems[0]?.note).toContain('第二行给出具体改写方向');
    expect(parsed.reviseItems[0]?.grounding).toBe(
      'plotPoints[1].craftBlueprint.infoGapHook.readerKnows',
    );
    expect(parsed.supplement).toBe('仅此一条全局补充');

    const feedback = '#1 [red-line] 保留当前任务卡：原条款（对照：characterProgressions[1].to）';
    for (const fatalErr of [
      new DOMException('aborted', 'AbortError'),
      new Error('native-chapter-source-changed: revision mismatch'),
    ]) {
      const run = makeEscalateFixtureRun({ revision_feedback: feedback });
      const node = createBriefCompilerNode({
        llmDeps: {
          generate: vi.fn<GenerateFn>(async () => {
            throw fatalErr;
          }),
        },
      });
      await expect(node.run({ run, requirement: '' })).rejects.toThrow();
      expect(run.artifacts['revision_feedback']).toBe(feedback);
      expect(run.artifacts['plan_review']).toBeDefined();
      expect(run.artifacts[AUTHOR_ADJUDICATION_RESOLUTIONS_KEY]).toBeUndefined();
    }
  });
});
