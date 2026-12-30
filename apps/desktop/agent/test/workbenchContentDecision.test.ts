import { describe, expect, it, vi } from 'vitest';
import type { ResearchBrief, VerificationVerdict } from '@closure/shared-contracts';
import {
  CHAIN_RUN_ACTIVE_ERROR_PREFIX,
  decideCheckpointPause,
  deriveCheckpointPolicy,
  type RunSnapshot,
  type RunSnapshotSummary,
} from '../src/contracts/run';
import {
  canHonorAuthorPlanOverride,
  formatAuthorPlanOverridePhase1Notice,
  type AuthorPlanOverrideAck,
} from '../src/nodes/writerNodeAuthorialHelper';
import { nativeChapterSourceRevision } from '../src/nodes/researchArchiveReuseHelper';
import { PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY } from '../src/tool/chain-consultation-tools';
import {
  setCachedPrewriteDirectorResolution,
  tryReuseCachedPrewriteDirectorResolution,
} from '../src/tool/chainConsultationGuards';
import { computePrewriteScopeFingerprint } from '../src/tool/prewriteScopeHelper';
import { executeChapterChainAndDecide } from '../src/tool/writeChapter/workflowChainExecution';
import {
  PRE_DRAFT_RESEARCH_OVERRIDE_CANDIDATE_INDEX,
  PRE_DRAFT_RESEARCH_OVERRIDE_HEADLINE,
  buildEntityDisplayNameMap,
  formatPlanReviewDimensionLabel,
  formatResearchSuspensionDetails,
  sanitizeAuthorFacingPauseText,
} from '../src/tool/writeChapter/workflowContentDecision';
import type { ToolContext } from '../src/types';

it.each(['discussion', 'execution', 'auto', 'suggest', 'readonly'] as const)(
  '%s cannot authorize an escalated content answer',
  (mode) => {
    expect(deriveCheckpointPolicy(mode).escalateMode).toBe('ask');
  },
);

it('execution preserves safe local rollback without trusting an adjudicator recommendation', () => {
  const snapshot = {
    artifacts: { revision_guard: { verdict: 'soft-violation' } },
  } as unknown as RunSnapshot;
  expect(
    decideCheckpointPause('revision-guard', snapshot, deriveCheckpointPolicy('execution')),
  ).toEqual({ action: 'continue' });
  expect(
    decideCheckpointPause('revision-guard', snapshot, {
      pauseStages: [],
      escalateMode: 'auto-trust',
    }),
  ).toEqual({ action: 'pause' });
});

it('research suspension still requires an author decision under execution local rollback policy', () => {
  const snapshot = {
    artifacts: { research_brief: { suspended: { kind: 'research_contradiction' } } },
  } as unknown as RunSnapshot;
  expect(decideCheckpointPause('draft', snapshot, deriveCheckpointPolicy('execution'))).toEqual({
    action: 'pause',
  });
});

describe('Wave 24A: research-suspension override (empty deviations), label sanitization & prewrite reuse', () => {
  const cleanVerdict: VerificationVerdict = {
    checklist: {
      entities_checked: true,
      sources_grounded: true,
      gaps_cleared: true,
      contradictions_zero: true,
    },
    pass: true,
    gaps: [],
    suggestions: [],
    archive_issues: [{ card_ref: 'char-beata', problem: '旧词源维护提醒' }],
  };

  it('extracts acknowledgedIssues & target keys even when brief.deviations is [] and honors paraphrased Pass-2 wording conflicts while staying fail-closed on new canon fact_error', async () => {
    const pauseSummary: RunSnapshotSummary = {
      runId: 'run-r19-1',
      status: 'paused',
      pausedStage: 'draft',
      errors: [],
      researchSuspension: {
        kind: 'research_contradiction',
        rounds: 1,
        evidence: {
          contradictions: [
            {
              desc: '场次 sc-8-2 规划卡旧表述与 char-beata 设定存在措辞出入，拟按现行设定规避处理',
              severity: 'contradiction',
              contradictionCategory: 'fact_error',
            },
          ],
          deviations: [],
          verdict: cleanVerdict,
        },
      },
    };
    const doneSummary: RunSnapshotSummary = {
      runId: 'run-r19-2',
      status: 'completed',
      draftTitle: '第八章',
      draftText: '顺利成稿的正文内容',
      draftWordCount: 10,
      errors: [],
    };
    const runChapterChain = vi
      .fn()
      .mockResolvedValueOnce(pauseSummary)
      .mockResolvedValueOnce(doneSummary);
    const register = vi.fn(async () => ({
      kind: 'candidate' as const,
      index: PRE_DRAFT_RESEARCH_OVERRIDE_CANDIDATE_INDEX,
      text: PRE_DRAFT_RESEARCH_OVERRIDE_HEADLINE,
    }));
    const ctx: ToolContext = {
      sessionId: 'sess-r19',
      projectPath: '/tmp/proj-r19',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-r19', originalRequestId: 'req-r19' },
      questionChannel: { register },
      skillExecutor: {
        runChapterChain,
        qualifyChapterLanding: vi.fn(async () => true),
        runSubagent: vi.fn(),
        executeSkillByName: vi.fn(),
      },
    };
    await executeChapterChainAndDecide({
      params: { episodeId: 'ep-8', chapterId: 'ch_008', chapterBrief: { goal: '推进第8章' } },
      ctx,
      project: {
        episode_outlines: [{ id: 'ep-8', index: 7, title: '第八集' }],
        asset_cards: [{ id: 'char-beata', name: '贝阿塔' }],
        novelChapters: [],
      } as never,
      initialArtifacts: { asset_cards: [{ id: 'char-beata', name: '贝阿塔' }] },
      gateState: { executionLanding: true, landingTarget: 'ch_008', advisoryWarnings: [] },
      control: () => ({}),
    });

    const ack = runChapterChain.mock.calls[1]?.[2]?.resume
      ?.planOverrideAck as AuthorPlanOverrideAck;
    expect(ack.source).toBe('research-suspension');
    expect(ack.acknowledgedIssues).toHaveLength(1);
    expect(ack.acknowledgedTargets).toEqual(expect.arrayContaining(['sc-8-2', 'char-beata']));
    expect(formatAuthorPlanOverridePhase1Notice(ack)).toContain('禁止重复挂起');

    // Pass-2 paraphrased sc-8-2 wording conflict with non-blocking archive_issues -> HONORED.
    const pass2Paraphrased: ResearchBrief = {
      plan: '按作者放行方案开写',
      entries: [],
      execution_plan: [{ scene_ref: 'sc-8-2', beat_coverage: '推进', notes: '按规避方案' }],
      deviations: [],
      issues: [
        {
          desc: '场次 sc-8-2 规划卡旧表述与作者放行决议冲突',
          severity: 'contradiction',
          contradictionCategory: 'fact_error',
        },
      ],
    };
    expect(
      canHonorAuthorPlanOverride(pass2Paraphrased, { kind: 'pass', verdict: cleanVerdict }, ack),
    ).toBe(true);

    // Genuinely NEW canon fact_error at the same scene -> STILL FAIL-CLOSED.
    const pass2NewCanonError: ResearchBrief = {
      ...pass2Paraphrased,
      issues: [
        {
          desc: '第2章已战死的副将陈墨在 sc-8-2 复活登场',
          severity: 'contradiction',
          contradictionCategory: 'fact_error',
        },
      ],
    };
    expect(
      canHonorAuthorPlanOverride(pass2NewCanonError, { kind: 'pass', verdict: cleanVerdict }, ack),
    ).toBe(false);
  });

  it('sanitizes raw internal paths/IDs into readable Chinese and truncates cleanly at sentence boundaries', () => {
    const names = buildEntityDisplayNameMap([{ id: 'char-beata', name: '贝阿塔' }]);
    const raw =
      'ep-8 的 sc-8-2 中 craftBlueprint.infoGapHook、namingProfile.deprecatedNames、evolutionStages[1] 与 details.etymology 涉及 char-beata 和 org-iron_cross。';
    const withMap = sanitizeAuthorFacingPauseText(raw, names);
    expect(withMap).toContain('第8章');
    expect(withMap).toContain('第8章第2场');
    expect(withMap).toContain('信息差钩子');
    expect(withMap).toContain('已废弃旧名');
    expect(withMap).toContain('成长阶段');
    expect(withMap).toContain('设定细项');
    expect(withMap).toContain('贝阿塔');
    expect(withMap).toContain('组织 Iron Cross');
    expect(withMap).not.toMatch(
      /sc-8-2|ep-8|craftBlueprint|namingProfile|evolutionStages|details\.etymology|char-beata|org-iron_cross/,
    );
    expect(sanitizeAuthorFacingPauseText('char-beata 档案提醒')).toBe('角色 Beata 档案提醒');

    const longSentence = `${'这是一段完整的背景说明句子，用来验证中文标点边界截断不会被生硬拦腰斩断。'.repeat(8)}末尾补充细节片段`;
    const rendered = formatResearchSuspensionDetails({
      kind: 'research_contradiction',
      rounds: 1,
      evidence: {
        contradictions: [{ desc: longSentence, severity: 'contradiction' }],
        deviations: [],
      },
    });
    const firstItem = rendered.split('\n')[1]!;
    expect(firstItem.endsWith('。')).toBe(true);
    expect(firstItem.length).toBeLessThanOrEqual(245);

    // Wave #31 P1-4: strip/humanize brief fields, tool calls, technical entity IDs, marker prefix, and omit source_hint.
    const leaked =
      '【作者已放行冲突】plotPoints[0] 与 manipulationDirectives[0] 涉及 assetRefs、location_refs、timeHorizon、mustHide、readerKnows、hintOnly、characterBlinds、doNotWrite、emotionTarget.peak、promiseTasks、openDecisions、scene_graph 和 rule-ash-index（请调用 recall_story(mode="entries", q="rule-ash-index") 或 read_chapters）。';
    const cleaned = sanitizeAuthorFacingPauseText(leaked, names);
    expect(cleaned).toContain('第1个情节点');
    expect(cleaned).toContain('第1条人物手法提示');
    expect(cleaned).toContain('关联设定');
    expect(cleaned).toContain('关联地点');
    expect(cleaned).toContain('时间范围');
    expect(cleaned).toContain('本章暂不揭露项');
    expect(cleaned).toContain('读者已知信息');
    expect(cleaned).toContain('相关规则设定');
    expect(cleaned).not.toMatch(
      /【作者已放行冲突】|plotPoints\[0\]|manipulationDirectives\[0\]|assetRefs|location_refs|timeHorizon|mustHide|readerKnows|hintOnly|characterBlinds|doNotWrite|emotionTarget|promiseTasks|openDecisions|scene_graph|rule-ash-index|recall_story|read_chapters|source_hint/,
    );

    const suspWithHint = formatResearchSuspensionDetails({
      kind: 'verify_exhausted',
      rounds: 2,
      gaps: [
        {
          desc: '缺少 rule-ash-index 对应的 timeHorizon 依据',
          source_hint: '调用 recall_story(mode="entries", query="rule-ash-index")',
        },
      ],
    });
    expect(suspWithHint).toContain('相关规则设定');
    expect(suspWithHint).toContain('时间范围');
    expect(suspWithHint).not.toMatch(/recall_story|source_hint|线索：|rule-ash-index|timeHorizon/);
  });

  it('reuses director_prewrite_resolution across local planning revisions when canon and scope match, and isolates dual-track/readContext/outline/rules/missing-episodeId', async () => {
    const canonV1 = {
      world_setting: { era: '1941' },
      asset_cards: [{ id: 'char-beata', name: '贝阿塔' }],
    };
    const canonV2 = {
      world_setting: { era: '1942' },
      asset_cards: [{ id: 'char-beata', name: '贝阿塔' }],
    };
    const rev1 = nativeChapterSourceRevision(canonV1, 'ep-8');
    const rev2 = nativeChapterSourceRevision(canonV2, 'ep-8');
    const wholeBookRc = {
      h: { kind: 'whole-book-author-plan' },
      pov: { kind: 'author' },
      t: { kind: 'unknown', reason: 'plan' },
    };
    const charPovRc = {
      h: { kind: 'chapter-bounded', targetOrdinal: 7, includeTargetPreEdit: false },
      pov: { kind: 'character', subjectId: 'char-beata' },
      t: { kind: 'ordinal-bound', ceiling: 7 },
    };
    const baseScopeArts = {
      ...canonV1,
      book_distribution_profile: 'public_serialized',
      outline_v2: { opening_anchor: { opening_hook: '旧钩子' } },
      writing_rules: {
        bookDistributionProfile: 'public_serialized',
        fiveStageStyle: { opening: '冷峻' },
      },
    };
    const mkScope = (
      overrides: Partial<Parameters<typeof computePrewriteScopeFingerprint>[0]> = {},
    ) =>
      computePrewriteScopeFingerprint({
        projectPath: 'c:/proj-cache/book',
        episodeId: 'ep-8',
        artifacts: baseScopeArts,
        allowAdult: false,
        readContext: wholeBookRc,
        ...overrides,
      });

    const publicWholeBookScope = mkScope({ projectPath: 'C:\\Proj-Cache\\Book' });
    const publicCanonicalWinScope = mkScope({ projectPath: 'c:/proj-cache/book/' });
    expect(publicCanonicalWinScope).toBe(publicWholeBookScope);

    const adultScope = mkScope({
      artifacts: { ...canonV1, book_distribution_profile: 'adult_native_r18' },
      allowAdult: true,
    });
    const targetChapterCharPovScope = mkScope({ readContext: charPovRc });
    const changedOutlineScope = mkScope({
      artifacts: { ...baseScopeArts, outline_v2: { opening_anchor: { opening_hook: '新钩子' } } },
    });
    const changedRulesScope = mkScope({
      artifacts: {
        ...baseScopeArts,
        writing_rules: {
          bookDistributionProfile: 'public_serialized',
          fiveStageStyle: { opening: '抒情' },
        },
      },
    });
    for (const other of [
      adultScope,
      targetChapterCharPovScope,
      changedOutlineScope,
      changedRulesScope,
    ]) {
      expect(other).not.toBe(publicWholeBookScope);
    }

    setCachedPrewriteDirectorResolution({
      sessionId: 'sess-cache-1',
      projectPath: 'C:\\Proj-Cache\\Book',
      episodeId: 'ep-8',
      sourceRevision: rev1,
      scopeFingerprint: publicWholeBookScope,
      resolution: '【缓存战前决议】保住高信息差张力',
    });
    const hitTarget: Record<string, unknown> = { chapter_brief_input: { episodeId: 'ep-8' } };
    expect(
      tryReuseCachedPrewriteDirectorResolution({
        sessionId: 'sess-cache-1',
        projectPath: 'c:/proj-cache/book/',
        episodeId: 'ep-8',
        sourceRevision: rev1,
        scopeFingerprint: publicCanonicalWinScope,
        targets: [hitTarget],
        artifactKey: PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY,
      }),
    ).toBe(true);
    expect(hitTarget[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY]).toBe(
      '【缓存战前决议】保住高信息差张力',
    );

    for (const [rev, scope] of [
      [rev2, publicWholeBookScope],
      [rev1, adultScope],
      [rev1, targetChapterCharPovScope],
      [rev1, changedOutlineScope],
      [rev1, changedRulesScope],
      [rev1, ''],
    ] as const) {
      const missTarget: Record<string, unknown> = {};
      expect(
        tryReuseCachedPrewriteDirectorResolution({
          sessionId: 'sess-cache-1',
          projectPath: 'c:/proj-cache/book',
          episodeId: 'ep-8',
          sourceRevision: rev,
          scopeFingerprint: scope,
          targets: [missTarget],
          artifactKey: PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY,
        }),
      ).toBe(false);
      expect(missTarget[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY]).toBeUndefined();
    }

    const runCarryOverCheck = async (
      pausedArtifacts: Record<string, unknown>,
      nextArtifacts: Record<string, unknown>,
      nextReadContext?: unknown,
    ) => {
      const clearChainSnapshot = vi.fn();
      await executeChapterChainAndDecide({
        params: { episodeId: 'ep-8', chapterBrief: { goal: '修订后的目标' } },
        ctx: {
          sessionId: 'sess-replan',
          projectPath: '/proj-replan',
          abort: new AbortController().signal,
          ...(nextReadContext ? { readContext: nextReadContext as never } : {}),
          skillExecutor: {
            runChapterChain: vi
              .fn()
              .mockResolvedValueOnce({
                runId: 'run-busy',
                status: 'error',
                errors: [`${CHAIN_RUN_ACTIVE_ERROR_PREFIX}|heldBy=sess-replan`],
              })
              .mockResolvedValueOnce({
                runId: 'run-fresh',
                status: 'completed',
                draftTitle: '第八章',
                draftText: '正文',
                draftWordCount: 2,
                errors: [],
              }),
            clearChainSnapshot,
            getChainSnapshot: () => ({
              runId: 'run-paused',
              status: 'paused',
              currentNodeId: 'brief-reviewer-node',
              projectPath: '/proj-replan',
              completedNodes: ['brief-compiler-node'],
              pendingNodes: [],
              artifacts: pausedArtifacts,
              review: null,
              archive: null,
              delivery: null,
              feedback: null,
            }),
            runSubagent: vi.fn(),
            executeSkillByName: vi.fn(),
          },
        },
        project: { episode_outlines: [], novelChapters: [] } as never,
        initialArtifacts: nextArtifacts,
        gateState: { executionLanding: false, advisoryWarnings: [] },
        control: () => ({}),
      });
      return {
        clearChainSnapshot,
        carried: nextArtifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY],
      };
    };

    const nextBase = () => ({
      ...canonV1,
      chapter_brief_input: { episodeId: 'ep-8', brief: { goal: '修订后的目标' } },
    });
    const okCarry = await runCarryOverCheck(
      {
        ...canonV1,
        chapter_brief_input: { episodeId: 'ep-8', brief: { goal: '旧目标' } },
        [PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY]: '【保留战前导演决议】跳过重跑',
      },
      nextBase(),
    );
    expect(okCarry.clearChainSnapshot).toHaveBeenCalledTimes(1);
    expect(okCarry.carried).toBe('【保留战前导演决议】跳过重跑');

    // Missing paused episodeId (undefined), cross-track adult->public, and cross-readContext MUST fail closed.
    expect(
      (
        await runCarryOverCheck(
          {
            ...canonV1,
            chapter_brief_input: { brief: { goal: '旧目标' } },
            [PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY]: '【不得跨未知章节复用】',
          },
          nextBase(),
        )
      ).carried,
    ).toBeUndefined();

    expect(
      (
        await runCarryOverCheck(
          {
            ...canonV1,
            allowAdult: true,
            book_distribution_profile: 'adult_native_r18',
            chapter_brief_input: { episodeId: 'ep-8', brief: { goal: '旧目标' } },
            [PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY]: '【成人轨决议不得泄露到全龄轨】',
          },
          { ...nextBase(), allowAdult: false, book_distribution_profile: 'public_serialized' },
        )
      ).carried,
    ).toBeUndefined();

    expect(
      (
        await runCarryOverCheck(
          {
            ...canonV1,
            read_context: { status: 'qualified', context: wholeBookRc },
            chapter_brief_input: { episodeId: 'ep-8', brief: { goal: '旧目标' } },
            [PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY]: '【全书规划视角决议不得泄露到角色视角】',
          },
          nextBase(),
          charPovRc,
        )
      ).carried,
    ).toBeUndefined();
  });

  it('guards prototype-key lookups and prevents adult_only asset card display names from leaking into non-adult confirmation cards', async () => {
    const publicNames = buildEntityDisplayNameMap([
      { id: 'char-beata', name: '贝阿塔' },
      { id: 'char-secret', name: '暗轨人物真名', ratingScope: 'adult_only' },
      { id: 'char-r18', name: '里线角色', tags: ['r18'] },
      { id: '__proto__', name: 'polluted' },
      { id: 'constructor', name: 'polluted' },
    ]);
    expect(publicNames['char-beata']).toBe('贝阿塔');
    expect(publicNames['char-secret']).toBeUndefined();
    expect(publicNames['char-r18']).toBeUndefined();
    expect(Object.hasOwn(publicNames, '__proto__')).toBe(false);
    expect(Object.hasOwn(publicNames, 'constructor')).toBe(false);

    // Adult track explicitly includes adult_only cards.
    const adultNames = buildEntityDisplayNameMap(
      [{ id: 'char-secret', name: '暗轨人物真名', ratingScope: 'adult_only' }],
      { allowAdult: true },
    );
    expect(adultNames['char-secret']).toBe('暗轨人物真名');

    // Object.hasOwn guards prototype lookup on both entityDisplayNames and dimension labels.
    expect(formatPlanReviewDimensionLabel('constructor')).toBe('constructor');
    expect(formatPlanReviewDimensionLabel('toString')).toBe('toString');
    const customProtoMap = Object.create({ 'char-proto': '绝不该命中的原型名' }) as Record<
      string,
      string
    >;
    expect(sanitizeAuthorFacingPauseText('char-proto 异常', customProtoMap)).toBe(
      '角色 Proto 异常',
    );

    // Non-adult pause confirmation card MUST NOT leak adult_only card display name.
    const register = vi.fn(async () => ({
      kind: 'candidate' as const,
      index: 2,
      text: '取消本轮写章',
    }));
    await executeChapterChainAndDecide({
      params: { episodeId: 'ep-8', chapterId: 'ch_008', chapterBrief: { goal: '推进第8章' } },
      ctx: {
        sessionId: 'sess-public-card',
        projectPath: '/tmp/proj-public-card',
        abort: new AbortController().signal,
        questionChannel: { register },
        skillExecutor: {
          runChapterChain: vi.fn().mockResolvedValueOnce({
            runId: 'run-pub-1',
            status: 'paused',
            pausedStage: 'draft',
            errors: [],
            researchSuspension: {
              kind: 'research_contradiction',
              rounds: 1,
              evidence: {
                contradictions: [
                  { desc: '涉及 char-beata 与 char-secret 冲突', severity: 'contradiction' },
                ],
                deviations: [],
              },
            },
          }),
          runSubagent: vi.fn(),
          executeSkillByName: vi.fn(),
        },
      },
      project: {
        episode_outlines: [{ id: 'ep-8', index: 7, title: '第八集' }],
        asset_cards: [
          { id: 'char-beata', name: '贝阿塔' },
          { id: 'char-secret', name: '暗轨人物真名', ratingScope: 'adult_only' },
        ],
        novelChapters: [],
      } as never,
      initialArtifacts: {
        allowAdult: false,
        book_distribution_profile: 'public_serialized',
        asset_cards: [
          { id: 'char-beata', name: '贝阿塔' },
          { id: 'char-secret', name: '暗轨人物真名', ratingScope: 'adult_only' },
        ],
      },
      gateState: { executionLanding: true, landingTarget: 'ch_008', advisoryWarnings: [] },
      control: () => ({}),
    });
    const q = (register.mock.calls[0] as unknown[])[1] as { question: string };
    expect(q.question).toContain('贝阿塔');
    expect(q.question).not.toContain('暗轨人物真名');
  });

  it('translates standalone internal audit tokens in author-facing Chinese prose without mutating loop-cap text', () => {
    const sample =
      '审核结论为 pass；双目审稿判定为 organic_elevation；[organic_elevation] 节奏更好；正文偏离计划，按正文为真相接受（accept_as_truth）；采纳初审 block，第27段需改，另有两处 warn。';
    const cleaned = sanitizeAuthorFacingPauseText(sample);
    expect(cleaned).toContain('审核结论为通过');
    expect(cleaned).toContain('双目审稿判定为自然升华');
    expect(cleaned).toContain('【自然升华】节奏更好');
    expect(cleaned).toContain('正文偏离计划，按正文为真相接受');
    expect(cleaned).toContain('采纳初审硬拦截，第27段需改');
    expect(cleaned).toContain('两处软建议');
    expect(cleaned).not.toMatch(/\b(?:pass|organic_elevation|accept_as_truth|block|warn)\b/i);
    expect(sanitizeAuthorFacingPauseText('命中 severity=`block` 与 severity=`warn`')).toBe(
      '命中 硬拦截 与 软建议',
    );
    expect(sanitizeAuthorFacingPauseText('loop cap (3) reached; escalating to user')).toBe(
      'loop cap (3) reached; escalating to user',
    );
  });
});
