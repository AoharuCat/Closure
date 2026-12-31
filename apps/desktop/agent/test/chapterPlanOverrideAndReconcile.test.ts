import { describe, expect, it, vi } from 'vitest';
import {
  episodeOutlineSchema,
  type ResearchBrief,
  type VerificationVerdict,
} from '@closure/shared-contracts';
import type { RunSnapshot, RunSnapshotSummary } from '../src/contracts/run';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { applyEscalateBelt } from '../src/nodes/writer-node';
import { mapVerdictToOutcome } from '../src/nodes/research-verifier';
import {
  AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY,
  canHonorAuthorPlanOverride,
  formatAuthorPlanOverridePhase1Notice,
  readAuthorPlanOverrideAck,
} from '../src/nodes/writerNodeAuthorialHelper';
import { reconcileCharacterProgressionsWithPlanReview } from '../src/nodes/briefCompilerReconcileHelper';
import { applyChapterChainRedoArtifacts } from '../src/runtime/workflow/chapterChainResumeSetup';
import { executeChapterChainAndDecide } from '../src/tool/writeChapter/workflowChainExecution';
import {
  PLAN_ESCALATION_OVERRIDE_CANDIDATE_INDEX,
  PLAN_ESCALATION_OVERRIDE_HEADLINE,
  PRE_DRAFT_RESEARCH_OVERRIDE_CANDIDATE_INDEX,
  PRE_DRAFT_RESEARCH_OVERRIDE_HEADLINE,
  buildChapterContentQuestionId,
  promptAuthorContentDecision,
} from '../src/tool/writeChapter/workflowContentDecision';
import type { ToolContext } from '../src/types';

const makeCompilerRun = (artifacts: Record<string, unknown>): RunSnapshot => ({
  runId: 'run-reconcile-1',
  status: 'running',
  currentNodeId: null,
  projectPath: '/tmp/reconcile-test',
  completedNodes: [],
  pendingNodes: [],
  artifacts,
  review: null,
  archive: null,
  delivery: null,
  feedback: null,
});

const makeBrief = (overrides: Partial<ResearchBrief> = {}): ResearchBrief => ({
  plan: '按规划推进第8章，通过侧写规避跨集提前暴露冲突',
  entries: [
    {
      ref: 'char-lin',
      kind: 'asset',
      key_facts: [{ fact: '林昭尚未识破幕后人身份', source: '人物卡 char-lin' }],
    },
  ],
  issues: [],
  execution_plan: [{ scene_ref: 's-8-1', beat_coverage: '暗线试探', notes: '留白处理' }],
  deviations: [],
  ...overrides,
});

const makePassVerdict = (overrides: Partial<VerificationVerdict> = {}): VerificationVerdict => ({
  checklist: {
    entities_checked: true,
    sources_grounded: true,
    gaps_cleared: true,
    contradictions_zero: true,
  },
  pass: true,
  gaps: [],
  suggestions: [],
  archive_issues: [],
  ...overrides,
});

const makeRedo = (
  baseArtifacts: Record<string, unknown>,
  options: Parameters<typeof applyChapterChainRedoArtifacts>[0]['options'],
  extra?: Partial<Parameters<typeof applyChapterChainRedoArtifacts>[0]>,
) =>
  applyChapterChainRedoArtifacts({
    parentSessionId: 'sess-1',
    baseArtifacts,
    resumedCompletedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
    redoFeedback: undefined,
    redoRevisionIntent: undefined,
    redoGuardOverride: undefined,
    draftWriterNodeId: 'draft-writer-agent',
    options,
    ...extra,
  });

describe('brief-compiler Pass 2 characterProgressions reconciliation', () => {
  const baseCompilerArtifacts = {
    chapter_brief_input: { episodeId: 'ep-8', brief: { goal: '推进第八集' } },
    scene_graph: {
      nodes: [
        { id: 's-8-1', episodeId: 'ep-8', storyTime: 8, presentationOrder: { chapter: 8, pos: 0 } },
      ],
      edges: [],
      lines: [{ id: 'main', name: '主线', topology_role: 'converging' }],
    },
    episode_outlines: [
      episodeOutlineSchema.parse({
        id: 'ep-8',
        index: 7,
        title: '第八集',
        character_progressions: [
          { characterId: 'c_lin', from: '隐忍试探', to: '察觉暗线异常' },
          { characterId: 'c_su', from: '旁观', to: '暗中示警' },
        ],
      }),
      episodeOutlineSchema.parse({
        id: 'ep-11',
        index: 10,
        title: '第十一集',
        character_progressions: [],
      }),
    ],
    growth_curve: [
      {
        character_id: 'c_lin',
        start_state: '隐忍',
        turning_points: [
          {
            turning_point: '在公审大厅当众揭穿假圣旨并彻底决裂',
            linked_episode_ids: ['ep-8', 'ep-11'],
          },
        ],
      },
      {
        character_id: 'c_su',
        start_state: '谨慎',
        turning_points: [{ turning_point: '递出加密密信建立同盟', linked_episode_ids: ['ep-8'] }],
      },
    ],
    asset_cards: [
      { id: 'c_lin', type: 'character', name: '林昭' },
      { id: 'c_su', type: 'character', name: '苏砚' },
    ],
  };

  it('annotates cross-episode turning points while leaving single-episode turning points unchanged', async () => {
    const res = await createBriefCompilerNode().run({
      run: makeCompilerRun(baseCompilerArtifacts),
      requirement: '',
    });
    const progs = (
      res.artifact as {
        characterProgressions?: Array<{ characterId: string; turningPoint?: string }>;
      }
    ).characterProgressions;
    const lin = progs?.find((p) => p.characterId === 'c_lin');
    expect(lin?.turningPoint).toContain('在公审大厅当众揭穿假圣旨并彻底决裂');
    expect(lin?.turningPoint).toContain('跨集转折，仅限本章场次承担部分');
    expect(progs?.find((p) => p.characterId === 'c_su')?.turningPoint).toBe('递出加密密信建立同盟');
  });

  it('strips characterProgressions meta-instructions from doNotWrite and clears conflicting turningPoint on Pass 2', async () => {
    const res = await createBriefCompilerNode().run({
      run: makeCompilerRun({
        ...baseCompilerArtifacts,
        plan_review: {
          verdict: 'revise',
          findings: [
            {
              severity: 'hard',
              dimension: 'info-gap-control',
              grounding: 'chapterBrief.characterProgressions',
              note: '请删除 chapterBrief.characterProgressions 中林昭的 turningPoint，避免与本章禁写冲突',
              doNotWriteAdditions: [
                '修改 chapterBrief.characterProgressions 删除林昭的 turningPoint',
                '本章严禁在公审大厅当众揭穿假圣旨',
              ],
            },
          ],
        },
      }),
      requirement: '',
    });
    const brief = res.artifact as {
      doNotWrite?: string;
      characterProgressions?: Array<{ characterId: string; turningPoint?: string; to: string }>;
    };
    expect(brief.doNotWrite).toContain('本章严禁在公审大厅当众揭穿假圣旨');
    expect(brief.doNotWrite).not.toContain('characterProgressions');
    expect(
      brief.characterProgressions?.find((p) => p.characterId === 'c_lin')?.turningPoint,
    ).toBeUndefined();
    expect(brief.characterProgressions?.find((p) => p.characterId === 'c_su')?.turningPoint).toBe(
      '递出加密密信建立同盟',
    );
  });

  it('guards empty replacement strings and requires quoted phrase or >=2 non-overlapping terms before dropping entry.to', () => {
    const kept = reconcileCharacterProgressionsWithPlanReview({
      characterProgressions: [
        { characterId: 'c_lin', characterName: '林昭', from: '隐忍', to: '在公审大厅暗中观察线索' },
        {
          characterId: 'c_su',
          characterName: '苏砚',
          from: '旁观',
          to: '在公审大厅当众揭穿假圣旨',
        },
      ],
      revisePatches: {
        mustHideAdditions: [],
        doNotWriteAdditions: ['本章严禁在公审大厅当众揭穿假圣旨'],
        constraintPatches: [],
        progressionDirectives: ['修改林昭的 characterProgressions 改为「   」'],
      },
      recompileHints: [],
    });
    expect(kept?.find((p) => p.characterId === 'c_lin')?.to).toBe('在公审大厅暗中观察线索');
    expect(kept?.find((p) => p.characterId === 'c_su')).toBeUndefined();
  });
});

describe('author override propagation & fail-closed escalate belt', () => {
  it('honors author plan override when verifier passes cleanly (even with non-blocking archive_issues) and stays fail-closed on escalate/pass:false/new fact_error', () => {
    const conflict = '信息差控制：规划中林昭提前接触密档存在节奏冲突';
    const brief = makeBrief({
      issues: [{ desc: conflict, severity: 'contradiction' }],
      deviations: [
        {
          scene_ref: 's-8-1',
          plan_says: '林昭当场读完密档',
          brief_says: '改为林昭仅瞥见残页，核心秘密留待第11集',
          reason: '执行作者放行方案并规避提前泄密',
        },
      ],
    });
    const verdict = makePassVerdict({ escalate: false });
    const withNotes = makePassVerdict({
      escalate: false,
      archive_issues: [{ card_ref: 'char-beata', problem: '旧词源备注待后续整理' }],
    });
    const baseAck = {
      planOverrideAcknowledged: true as const,
      acknowledgedConflictSummary: [conflict],
    };
    const ack = { ...baseAck, approvedDeviations: brief.deviations };

    expect(applyEscalateBelt(brief, { kind: 'pass', verdict }, undefined, ack)).toEqual({
      kind: 'pass',
      verdict,
    });
    expect(applyEscalateBelt(brief, { kind: 'pass', verdict: withNotes }, undefined, ack)).toEqual({
      kind: 'pass',
      verdict: withNotes,
    });
    expect(mapVerdictToOutcome(brief, verdict, undefined, ack)).toEqual({ kind: 'pass', verdict });
    expect(applyEscalateBelt(brief, { kind: 'pass', verdict }, undefined, baseAck).kind).toBe(
      'escalate',
    );
    expect(applyEscalateBelt(brief, { kind: 'pass', verdict }).kind).toBe('escalate');
  });

  it('stays fail-closed even with planOverrideAcknowledged when verifier fails, escalates, or uncovers unacknowledged canon fact_error', () => {
    const ack = {
      planOverrideAcknowledged: true as const,
      acknowledgedConflictSummary: ['信息差控制：密档提前曝光冲突'],
    };
    const briefWithIssue = makeBrief({
      issues: [{ desc: '信息差控制：密档提前曝光冲突', severity: 'contradiction' }],
    });
    const passOut = { kind: 'pass' as const, verdict: makePassVerdict() };
    const expectEsc = (b: ResearchBrief, o: Parameters<typeof applyEscalateBelt>[1], opt = ack) =>
      expect(applyEscalateBelt(b, o, undefined, opt).kind).toBe('escalate');
    const escalatedVerdict = makePassVerdict({ escalate: true });
    expect(mapVerdictToOutcome(briefWithIssue, escalatedVerdict, undefined, ack).kind).toBe(
      'escalate',
    );
    expectEsc(briefWithIssue, { kind: 'escalate', verdict: escalatedVerdict });
    expectEsc(briefWithIssue, {
      kind: 'pass',
      verdict: makePassVerdict({ contradictionCategory: 'fact_error' }),
    });
    expectEsc(briefWithIssue, {
      kind: 'gaps',
      verdict: {
        checklist: {
          entities_checked: true,
          sources_grounded: true,
          gaps_cleared: false,
          contradictions_zero: false,
        },
        pass: false,
        gaps: [{ desc: '缺少关键证人时间线', source_hint: '第4章' }],
        suggestions: [],
        archive_issues: [],
      },
    });
    expectEsc(
      makeBrief({
        issues: [
          {
            desc: '第2章已战死的副将陈墨在本章复活登场',
            severity: 'contradiction',
            contradictionCategory: 'fact_error',
          },
        ],
        deviations: [
          {
            scene_ref: 's-8-1',
            plan_says: '陈墨带队支援',
            brief_says: '改为副将陈墨在回忆片段中复活登场',
            reason: '绕过陈墨已战死记录',
          },
        ],
      }),
      passOut,
    );
    expectEsc(briefWithIssue, passOut, {
      planOverrideAcknowledged: true,
      acknowledgedConflictSummary: [],
    });
    expectEsc(
      makeBrief({
        issues: [{ desc: '北城门守军换防时间冲突', severity: 'contradiction' }],
        deviations: [
          {
            scene_ref: 's-8-1',
            plan_says: '林昭赴宴',
            brief_says: '林昭提前离席',
            reason: '节奏调整',
          },
        ],
      }),
      passOut,
    );
  });

  it('rejects cross-scene, same-scene Chinese, and same-character new fact_error while honoring Run 19 old-wording conflict with 2 archive_issues notes', () => {
    const pass1Ack = {
      planOverrideAcknowledged: true as const,
      source: 'research-suspension' as const,
      acknowledgedConflictSummary: ['第8章第2场 中 贝阿塔 规划卡旧表述冲突'],
      acknowledgedIssues: ['sc-8-2 中 char-beata 规划卡旧表述冲突'],
      acknowledgedTargets: ['sc-8-2', 'char-beata'],
    };
    const passOut = {
      kind: 'pass' as const,
      verdict: makePassVerdict({
        escalate: false,
        archive_issues: [
          { card_ref: 'char-beata', problem: '旧词源备注待后续整理' },
          { card_ref: 'org-iron', problem: '旧编年史条目待归档' },
        ],
      }),
    };
    const factBrief = (desc: string) =>
      makeBrief({
        deviations: [],
        issues: [{ desc, severity: 'contradiction', contradictionCategory: 'fact_error' }],
      });
    expect(
      canHonorAuthorPlanOverride(
        factBrief('sc-8-2 中 char-beata 规划卡旧表述与作者放行决议冲突'),
        passOut,
        pass1Ack,
      ),
    ).toBe(true);
    for (const desc of [
      'sc-8-5 中 char-kestrel 已在第2章战死，不可能复活',
      '第8章第2场 中已战死的副将陈墨复活登场',
      'char-beata 已在第2章阵亡，不可能在本章登场',
    ]) {
      expect(canHonorAuthorPlanOverride(factBrief(desc), passOut, pass1Ack)).toBe(false);
    }
  });

  it('scopes author_plan_override to options.resume + matching episodeId and clears it on authorReplan or brief-compiler redo', () => {
    const ack = {
      planOverrideAcknowledged: true as const,
      episodeId: 'ep-8',
      priorRunId: 'run-prev-8',
      source: 'plan-escalation' as const,
      acknowledgedAt: '2026-12-29T00:00:00.000Z',
      acknowledgedConflictSummary: ['红线约束：跨集线索节奏提前'],
    };
    const ep8 = (extra: Record<string, unknown> = {}) => ({
      chapter_brief_input: { episodeId: 'ep-8', brief: { goal: 'g' } },
      ...extra,
    });
    const applied = makeRedo(ep8(), { resume: { fromSnapshot: true, planOverrideAck: ack } });
    const readBack = readAuthorPlanOverrideAck(applied.effectiveArtifacts, 'ep-8');
    expect(readBack).toEqual(ack);
    expect(readAuthorPlanOverrideAck(applied.effectiveArtifacts, 'ep-9')).toBeUndefined();
    expect(formatAuthorPlanOverridePhase1Notice(readBack!)).toContain('红线约束：跨集线索节奏提前');
    expect(
      makeRedo(
        { chapter_brief_input: { episodeId: 'ep-9', brief: { goal: 'g9' } } },
        { resume: { fromSnapshot: true, planOverrideAck: ack } },
      ).effectiveArtifacts[AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY],
    ).toBeUndefined();
    expect(
      makeRedo(
        ep8({ [AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY]: ack }),
        { resume: { fromSnapshot: true, planOverrideAck: ack } },
        { authorReplan: true, resumedCompletedNodes: [] },
      ).effectiveArtifacts[AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY],
    ).toBeUndefined();
    expect(
      makeRedo(
        ep8({ [AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY]: ack }),
        { redo: { nodeId: 'brief-compiler-node' } },
        { resumedCompletedNodes: ['brief-reviewer-node'] },
      ).effectiveArtifacts[AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY],
    ).toBeUndefined();
  });
});

describe('researchSuspension author decision rendering & 0-prose pre-draft options', () => {
  const mkCtx = (
    register: NonNullable<ToolContext['questionChannel']>['register'],
    skillExtra?: Partial<NonNullable<ToolContext['skillExecutor']>>,
    ctxExtra?: Partial<ToolContext>,
  ): ToolContext => ({
    sessionId: 'sess-research-1',
    projectPath: '/tmp/proj',
    abort: new AbortController().signal,
    nativeTurnReference: { sessionId: 'sess-research-1', originalRequestId: 'req-1' },
    questionChannel: { register },
    skillExecutor: {
      runChapterChain: vi.fn(),
      runSubagent: vi.fn(),
      executeSkillByName: vi.fn(),
      ...skillExtra,
    },
    ...ctxExtra,
  });

  it('renders concrete Chinese researchSuspension details, omits 保留草稿 on 0-prose pause, and resumes in-place on option 1', async () => {
    const runChapterChain = vi
      .fn()
      .mockResolvedValueOnce({
        runId: 'run-res-1',
        status: 'paused',
        pausedStage: 'draft',
        errors: [],
        researchSuspension: {
          kind: 'research_contradiction',
          rounds: 1,
          evidence: {
            contradictions: [
              {
                desc: 'mustHide 与 characterProgressions 存在提前揭露风险',
                severity: 'contradiction',
              },
            ],
            deviations: [
              {
                scene_ref: 's-8-1',
                plan_says: '当众揭穿假圣旨',
                brief_says: '仅留下暗线疑点，留待后续章节引爆',
                reason: '遵循 hintOnly 边界',
              },
            ],
          },
        },
      } satisfies RunSnapshotSummary)
      .mockResolvedValueOnce({
        runId: 'run-res-2',
        status: 'completed',
        draftTitle: '第八章',
        draftWordCount: 3000,
        draftText: '作者认可规避方案后顺利写出的第八章正文。',
        routeDecision: { decision: 'accept_as_truth', reason: '终稿通过' },
        errors: [],
      } satisfies RunSnapshotSummary);
    const register = vi.fn(async () => ({
      kind: 'candidate' as const,
      index: PRE_DRAFT_RESEARCH_OVERRIDE_CANDIDATE_INDEX,
      text: PRE_DRAFT_RESEARCH_OVERRIDE_HEADLINE,
    }));
    const initialArtifacts: Record<string, unknown> = {};
    const outcome = await executeChapterChainAndDecide({
      params: { episodeId: 'ep-8', chapterId: 'ch_008', chapterBrief: { goal: '推进第8章' } },
      ctx: mkCtx(register, { runChapterChain, qualifyChapterLanding: vi.fn(async () => true) }),
      project: {
        episode_outlines: [{ id: 'ep-8', index: 7, title: '第八集' }],
        novelChapters: [],
      } as never,
      initialArtifacts,
      gateState: { executionLanding: true, landingTarget: 'ch_008', advisoryWarnings: [] },
      control: () => ({}),
    });

    expect(register).toHaveBeenCalledTimes(1);
    const qPayload = (register.mock.calls[0] as unknown[])[1] as {
      questionId: string;
      question: string;
      candidates: Array<{ headline: string }>;
    };
    expect(qPayload.questionId).toBe('chapter-content:research:ep-8:run-res-1');
    expect(qPayload.question).toContain('本章尚未开写正文');
    expect(qPayload.question).toContain('本章暂不揭露项');
    expect(qPayload.question).toContain('仅留下暗线疑点，留待后续章节引爆');
    expect(qPayload.question).not.toMatch(/\bmustHide\b|\bhintOnly\b|\bcharacterProgressions\b/);
    expect(qPayload.candidates.map((c) => c.headline)).toEqual([
      PRE_DRAFT_RESEARCH_OVERRIDE_HEADLINE,
      '返回对话修改设定或大纲后再重跑',
      '取消本轮写章',
    ]);
    expect(qPayload.candidates.some((c) => c.headline.includes('保留草稿'))).toBe(false);

    expect(runChapterChain).toHaveBeenCalledTimes(2);
    expect(initialArtifacts[AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY]).toBeUndefined();
    const resumeOpt = runChapterChain.mock.calls[1]?.[2]?.resume;
    expect(resumeOpt?.fromSnapshot).toBe(true);
    expect(resumeOpt?.planOverrideAck).toMatchObject({
      planOverrideAcknowledged: true,
      episodeId: 'ep-8',
      priorRunId: 'run-res-1',
      source: 'research-suspension',
    });
    expect(resumeOpt?.planOverrideAck?.approvedDeviations).toHaveLength(1);
    expect(outcome.planReviewOverriddenByAuthor).toBe(true);
    expect(outcome.summary.status).toBe('completed');
  });

  it('labels 0-prose fallback as research without dead override option and keeps chapter-content:<runId> for manualChapter', async () => {
    const idArgs = { episodeId: 'ep-8', runId: 'r1' };
    expect(
      buildChapterContentQuestionId({ ...idArgs, source: 'plan', isManualChapter: false }),
    ).toBe('chapter-content:plan:ep-8:r1');
    expect(
      buildChapterContentQuestionId({ ...idArgs, source: 'research', isManualChapter: true }),
    ).toBe('chapter-content:r1');

    const fbReg = vi.fn(async () => ({
      kind: 'candidate' as const,
      index: 0,
      text: '返回对话补充说明',
    }));
    await promptAuthorContentDecision({
      ctx: mkCtx(fbReg),
      summary: {
        runId: 'run-fb-1',
        status: 'paused',
        escalatePause: true,
        routeDecision: { decision: 'escalate_user', reason: '规划前检未通过' },
        errors: [],
      },
      planEscalateAtDispatch: null,
      episodeId: 'ep-8',
    });
    const fbPayload = (fbReg.mock.calls[0] as unknown[])[1] as {
      questionId: string;
      candidates: Array<{ headline: string }>;
    };
    expect(fbPayload.questionId).toBe('chapter-content:research:ep-8:run-fb-1');
    expect(fbPayload.candidates.map((c) => c.headline)).toEqual([
      '返回对话补充说明',
      '取消本轮写章',
    ]);

    const publishManualChapterQuestion = vi.fn(async () => {});
    const manualReg = vi.fn(async () => ({
      kind: 'candidate' as const,
      index: PLAN_ESCALATION_OVERRIDE_CANDIDATE_INDEX,
      text: PLAN_ESCALATION_OVERRIDE_HEADLINE,
    }));
    await promptAuthorContentDecision({
      ctx: mkCtx(
        manualReg,
        { publishManualChapterQuestion },
        {
          manualChapter: {
            author: { kind: 'manual-chapter', actionId: 'a1' } as never,
            validateSource: async () => {},
          },
        },
      ),
      summary: {
        runId: 'manual-run-9',
        status: 'paused',
        errors: [],
        researchSuspension: {
          kind: 'verify_exhausted',
          rounds: 3,
          gaps: [{ desc: '缺少城门换防时间', source_hint: '查第5章' }],
        },
      },
      planEscalateAtDispatch: null,
      episodeId: 'ep-9',
    });
    expect(publishManualChapterQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        questionId: 'chapter-content:manual-run-9',
        runId: 'manual-run-9',
      }),
    );
    const qText = (publishManualChapterQuestion.mock.calls[0]?.[0] as { text: string }).text;
    expect(qText).toContain('缺少城门换防时间');
    expect(qText).not.toContain('查第5章');
  });
});
