import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RunSnapshot, RunSnapshotSummary } from '../src/contracts/run';
import { CHAPTER_CHAIN_BACKBONE_NODE_IDS } from '../src/nodes/chapter-chain';
import {
  LEGACY_COMPACT_NODE_ALIASES,
  resolveChapterChainResumeState,
} from '../src/runtime/workflow/chapterChainResumeSetup';
import type { WorkflowRuntimeContext } from '../src/runtime/workflow/types/runtimeOptionsAndLeaderTypes';
import { executeChapterChainAndDecide } from '../src/tool/writeChapter/workflowChainExecution';
import { settleChapterPostWrite } from '../src/tool/writeChapter/workflowPostWriteSettle';
import {
  REVIEW_ESCALATION_ACCEPT_CANDIDATE_INDEX,
  REVIEW_ESCALATION_ACCEPT_DETAIL,
  REVIEW_ESCALATION_ACCEPT_HEADLINE,
  isAuthorReviewAcceptDecision,
  promptAuthorContentDecision,
} from '../src/tool/writeChapter/workflowContentDecision';
import type { AuthorAnswer, ToolContext } from '../src/types';

const ACCEPT_ANSWER: AuthorAnswer = {
  kind: 'candidate',
  index: REVIEW_ESCALATION_ACCEPT_CANDIDATE_INDEX,
  text: REVIEW_ESCALATION_ACCEPT_HEADLINE,
};

const makeEscalateSummary = (overrides: Partial<RunSnapshotSummary> = {}): RunSnapshotSummary => ({
  runId: 'run-loopcap-1',
  status: 'paused',
  escalatePause: true,
  draftTitle: '第三章 雾起',
  draftText: '雨水打在窗棂上，林昭缓缓推开铁门。',
  routeDecision: { decision: 'escalate_user', reason: 'loop cap (3) reached; escalating to user' },
  escalateFindings: [
    {
      severity: 'warn',
      location: '第2段',
      quote: '林昭缓缓推开铁门',
      explanation: '开场动作节奏略慢，与前章紧迫感衔接偏弱',
    },
  ],
  chapter_accept: {
    chapterId: 'ch03',
    runId: 'run-loopcap-1',
    candidate: { title: '第三章 雾起', content: '雨水打在窗棂上，林昭缓缓推开铁门。' },
  },
  errors: ['loop cap (3) reached at "route-agent"; forced escalate'],
  ...overrides,
});

function makeCtx(args: {
  answer: AuthorAnswer;
  qualify?: boolean;
  projectPath?: string;
  runChapterChain?: ReturnType<typeof vi.fn>;
  landChapterCandidate?: ReturnType<typeof vi.fn>;
  getChainSnapshot?: ReturnType<typeof vi.fn>;
}) {
  const register = vi.fn(async () => args.answer);
  const qualifyChapterLanding = vi.fn(async () => args.qualify ?? true);
  const runChapterChain = args.runChapterChain ?? vi.fn();
  const landChapterCandidate = args.landChapterCandidate ?? vi.fn();
  const validateSource = vi.fn(async () => undefined);
  const publishManualChapterQuestion = vi.fn(async () => {});
  const ctx = {
    projectPath: args.projectPath ?? '/test/proj',
    sessionId: 'sess-review-1',
    abort: new AbortController().signal,
    questionChannel: { register },
    manualChapter: {
      author: { kind: 'manual-chapter', actionId: 'act-1' } as never,
      basis: {} as never,
      validateSource,
    },
    skillExecutor: {
      runChapterChain,
      qualifyChapterLanding,
      publishManualChapterQuestion,
      landChapterCandidate,
      runAgentWithExplicitSystem: vi.fn(async () => ({ content: '{}' })),
      getChainSnapshot: args.getChainSnapshot ?? vi.fn(() => undefined),
    },
  } as unknown as ToolContext;
  return {
    ctx,
    register,
    qualifyChapterLanding,
    runChapterChain,
    landChapterCandidate,
    validateSource,
    publishManualChapterQuestion,
  };
}

const BASE_ARGS = {
  params: { episodeId: 'ep-3' } as never,
  project: { episode_outlines: [], novelChapters: [], creativePreferences: undefined } as never,
  initialArtifacts: {},
  gateState: {
    continuation: false,
    landingPlan: { stem: 'ch03', title: '第三章 雾起' },
    landingTarget: 'ch03',
    executionLanding: true,
  } as never,
  control: () => ({}),
};

describe('R25-2: loop-cap review escalate pause accept-and-save flow', () => {
  it('offers 3 candidates with Chinese summary and strips raw English loop cap text', async () => {
    const { ctx, register, publishManualChapterQuestion } = makeCtx({
      answer: { kind: 'candidate', index: 1, text: '保留草稿，先讨论问题' },
    });
    await promptAuthorContentDecision({
      ctx,
      summary: makeEscalateSummary(),
      planEscalateAtDispatch: null,
      episodeId: 'ep-3',
    });
    const payload = (register.mock.calls[0] as unknown[])[1] as {
      question: string;
      candidates: Array<{ headline: string; detail?: string }>;
    };
    expect(payload.candidates).toEqual([
      { headline: REVIEW_ESCALATION_ACCEPT_HEADLINE, detail: REVIEW_ESCALATION_ACCEPT_DETAIL },
      { headline: '保留草稿，先讨论问题' },
      { headline: '保留草稿，结束本轮' },
    ]);
    expect(payload.question).toContain('3 轮自动审读修订');
    expect(payload.question).toContain('开场动作节奏略慢');
    expect(payload.question).not.toMatch(/loop cap \(3\) reached/i);
    expect(publishManualChapterQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-loopcap-1',
        candidates: [
          { headline: REVIEW_ESCALATION_ACCEPT_HEADLINE },
          { headline: '保留草稿，先讨论问题' },
          { headline: '保留草稿，结束本轮' },
        ],
      }),
    );
    expect(isAuthorReviewAcceptDecision(ACCEPT_ANSWER)).toBe(true);
    expect(
      isAuthorReviewAcceptDecision({ kind: 'candidate', index: 1, text: '保留草稿，先讨论问题' }),
    ).toBe(false);
  });

  it('resumes with acceptEscalateDraft after validateSource + qualifyChapterLanding and clears contentDecisionRequired', async () => {
    const completed: RunSnapshotSummary = {
      runId: 'run-loopcap-1',
      status: 'completed',
      draftTitle: '第三章 雾起',
      draftText: '雨水打在窗棂上，林昭缓缓推开铁门。',
      routeDecision: {
        decision: 'accept_as_truth',
        reason: '作者在审读升级暂停时确认接受当前草稿并保存',
      },
      chapter_accept: makeEscalateSummary().chapter_accept,
      errors: [],
    };
    const runChapterChain = vi
      .fn()
      .mockResolvedValueOnce(makeEscalateSummary())
      .mockResolvedValueOnce(completed);
    const { ctx, validateSource, qualifyChapterLanding } = makeCtx({
      answer: ACCEPT_ANSWER,
      qualify: true,
      runChapterChain,
    });
    const outcome = await executeChapterChainAndDecide({ ...BASE_ARGS, ctx });
    expect(validateSource).toHaveBeenCalledTimes(1);
    expect(qualifyChapterLanding).toHaveBeenCalledWith(
      'sess-review-1',
      ctx.manualChapter!.author,
      'ch03',
      true,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(2);
    expect(runChapterChain.mock.calls[1]?.[2]?.resume).toEqual({
      fromSnapshot: true,
      acceptEscalateDraft: true,
    });
    expect(outcome.summary.status).toBe('completed');
    expect(outcome.contentDecisionRequired).toBe(false);
    expect(outcome.isEscalatePause).toBe(false);
  });

  it('stays fail-closed when qualifyChapterLanding fails, keep-draft is picked, or E-stage fails', async () => {
    const runDenied = vi.fn().mockResolvedValueOnce(makeEscalateSummary());
    const denied = makeCtx({ answer: ACCEPT_ANSWER, qualify: false, runChapterChain: runDenied });
    const deniedOut = await executeChapterChainAndDecide({ ...BASE_ARGS, ctx: denied.ctx });
    expect(denied.qualifyChapterLanding).toHaveBeenCalledTimes(1);
    expect(runDenied).toHaveBeenCalledTimes(1);
    expect(deniedOut.isEscalatePause).toBe(true);

    const runDiscuss = vi.fn().mockResolvedValueOnce(makeEscalateSummary());
    const discuss = makeCtx({
      answer: { kind: 'candidate', index: 1, text: '保留草稿，先讨论问题' },
      runChapterChain: runDiscuss,
    });
    await executeChapterChainAndDecide({ ...BASE_ARGS, ctx: discuss.ctx });
    expect(runDiscuss).toHaveBeenCalledTimes(1);
    expect(discuss.qualifyChapterLanding).not.toHaveBeenCalled();

    const runFailE = vi
      .fn()
      .mockResolvedValueOnce(makeEscalateSummary())
      .mockResolvedValueOnce(
        makeEscalateSummary({
          status: 'error',
          escalatePause: undefined,
          errors: ['node "world-extractor-physical" error: timeout'],
        }),
      );
    const failedE = makeCtx({ answer: ACCEPT_ANSWER, runChapterChain: runFailE });
    const failOut = await executeChapterChainAndDecide({ ...BASE_ARGS, ctx: failedE.ctx });
    expect(failedE.register).toHaveBeenCalledTimes(1);
    expect(runFailE).toHaveBeenCalledTimes(2);
    expect(failOut.summary.status).toBe('error');
  });

  it('never lands stale chapter_accept on E-stage error and leaves original snap.escalatePause intact', async () => {
    const tmpProject = mkdtempSync(path.join(tmpdir(), 'closure-review-settle-'));
    try {
      const staleAccept = {
        chapterId: 'ch03',
        runId: 'run-loopcap-old',
        candidate: { title: '第三章 雾起', content: '雨水打在窗棂上，林昭缓缓推开铁门。' },
      };
      const liveSnap: RunSnapshot = {
        runId: 'run-loopcap-old',
        status: 'paused',
        escalatePause: true,
        currentNodeId: 'route-agent',
        projectPath: tmpProject,
        completedNodes: ['brief-compiler-node'],
        pendingNodes: ['route-agent', 'world-extractor-physical'],
        artifacts: {
          'draft.initial': { title: '第三章 雾起', text: '雨水打在窗棂上，林昭缓缓推开铁门。' },
          route_decision: { decision: 'escalate_user', reason: 'loop cap (3) reached' },
          chapter_accept: staleAccept,
        },
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
        errors: [],
      };
      const runFailE = vi
        .fn()
        .mockResolvedValueOnce(
          makeEscalateSummary({ runId: 'run-loopcap-old', chapter_accept: staleAccept }),
        )
        .mockResolvedValueOnce({
          runId: 'run-estage-new',
          status: 'error',
          draftTitle: '第三章 雾起',
          draftText: '雨水打在窗棂上，林昭缓缓推开铁门。',
          routeDecision: { decision: 'accept_as_truth', reason: '作者确认接受当前草稿并保存' },
          chapter_accept: staleAccept,
          errors: ['node "world-extractor-physical" error: timeout'],
        } satisfies RunSnapshotSummary);
      const { ctx, landChapterCandidate } = makeCtx({
        answer: ACCEPT_ANSWER,
        projectPath: tmpProject,
        runChapterChain: runFailE,
        getChainSnapshot: vi.fn(() => liveSnap),
      });
      const execution = await executeChapterChainAndDecide({ ...BASE_ARGS, ctx });
      expect(execution.summary.status).toBe('error');
      expect(execution.contentDecisionRequired).toBe(false);

      const settled = await settleChapterPostWrite({
        params: BASE_ARGS.params,
        ctx,
        author: ctx.manualChapter!.author,
        preparedSession: {
          project: BASE_ARGS.project,
          initialArtifacts: {},
          directorPermissionMode: 'suggest',
          directorAutoApplyFlag: false,
          degradedWithoutSceneGraph: false,
        } as never,
        gateState: { ...BASE_ARGS.gateState, advisoryWarnings: [] } as never,
        execution,
      });
      expect(landChapterCandidate).not.toHaveBeenCalled();
      expect(settled.metadata?.type).toBe('workbench-chapter-draft');
      expect(liveSnap.escalatePause).toBe(true);
    } finally {
      rmSync(tmpProject, { recursive: true, force: true });
    }
  });
});

describe('R25-2: resolveChapterChainResumeState acceptEscalateDraft fail-closed invariants', () => {
  const chapterOps = {
    loadChapterSnapshot: vi.fn(),
    claimChapterSnapshot: vi.fn(),
    consumePrePersistedRunning: vi.fn(() => undefined),
    sealDurableChainRun: vi.fn(),
  };
  const makeResumeCtx = (snap: RunSnapshot) =>
    ({
      runState: {
        getChainSnapshot: () => snap,
        setChainSnapshot: vi.fn(),
        clearChainSnapshot: vi.fn(),
      },
      nativeDialogue: undefined,
      chapterCheckpointRefs: new Map(),
      chapterCheckpointClaims: new Map(),
      chapterAuthorReplans: new Map(),
    }) as unknown as WorkflowRuntimeContext;
  const makeSnap = (overrides: Partial<RunSnapshot> = {}): RunSnapshot => ({
    runId: 'run-esc-1',
    status: 'paused',
    escalatePause: true,
    currentNodeId: 'route-agent',
    projectPath: '/test/proj',
    completedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
    pendingNodes: ['route-agent', 'world-extractor-physical'],
    artifacts: {
      'draft.initial': { title: '第三章', text: '完整正文内容。', wordCount: 7 },
      route_decision: {
        decision: 'escalate_user',
        reason: 'loop cap (3) reached; escalating to user',
        deviation: true,
      },
      chapter_accept: {
        chapterId: 'ch03',
        runId: 'run-esc-1',
        candidate: { title: '第三章', content: '完整正文内容。' },
      },
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    errors: [],
    ...overrides,
  });

  it('skips backbone through route-agent, sets accept_as_truth, preserves artifacts, and keeps snap.escalatePause unmutated', async () => {
    const snap = makeSnap();
    const state = await resolveChapterChainResumeState(makeResumeCtx(snap), chapterOps, 's1', {
      resume: { fromSnapshot: true, acceptEscalateDraft: true },
    });
    for (const id of CHAPTER_CHAIN_BACKBONE_NODE_IDS)
      expect(state.resumedCompletedNodes).toContain(id);
    expect(state.resumedCompletedNodes).not.toContain('world-extractor-physical');
    expect(state.resumeArtifacts?.route_decision).toEqual({
      deviation: true,
      decision: 'accept_as_truth',
      reason: '作者在审读升级暂停时确认接受当前草稿并保存',
      authorAcceptedEscalate: true,
    });
    expect(state.resumeArtifacts?.chapter_accept).toEqual(snap.artifacts.chapter_accept);
    expect(snap.escalatePause).toBe(true);

    const legacySnap = makeSnap({
      currentNodeId: 'route-decide',
      completedNodes: ['brief-plan', 'draft-write'],
      pendingNodes: ['route-decide', 'world-extractor-physical'],
    });
    const legacyState = await resolveChapterChainResumeState(
      makeResumeCtx(legacySnap),
      chapterOps,
      's1',
      { resume: { fromSnapshot: true, acceptEscalateDraft: true } },
    );
    for (const id of CHAPTER_CHAIN_BACKBONE_NODE_IDS)
      expect(legacyState.resumedCompletedNodes).toContain(id);
    for (const legacyId of Object.keys(LEGACY_COMPACT_NODE_ALIASES))
      expect(legacyState.resumedCompletedNodes).toContain(legacyId);
    expect(legacySnap.escalatePause).toBe(true);
  });

  it('does not fabricate chapter_accept when absent and fails closed on ineligible snapshots', async () => {
    const noAccept = makeSnap({
      artifacts: {
        'draft.initial': { text: '仅有正文的旧快照。' },
        route_decision: { decision: 'escalate_user', reason: 'loop cap (3) reached' },
      },
    });
    const accepted = await resolveChapterChainResumeState(
      makeResumeCtx(noAccept),
      chapterOps,
      's1',
      { resume: { fromSnapshot: true, acceptEscalateDraft: true } },
    );
    expect(accepted.resumeArtifacts?.chapter_accept).toBeUndefined();
    expect((accepted.resumeArtifacts?.route_decision as { decision?: string })?.decision).toBe(
      'accept_as_truth',
    );
    const ineligible: RunSnapshot[] = [
      makeSnap({ status: 'completed' }),
      makeSnap({ escalatePause: undefined }),
      makeSnap({ artifacts: { 'draft.initial': { text: '  ' } } }),
      makeSnap({
        artifacts: {
          'draft.initial': { text: '正文' },
          research_brief: { suspended: { kind: 'verify_exhausted' } },
        },
      }),
      makeSnap({
        artifacts: { 'draft.initial': { text: '正文' }, plan_review: { verdict: 'escalate' } },
      }),
    ];
    for (const badSnap of ineligible) {
      const beforeRoute = badSnap.artifacts.route_decision;
      const res = await resolveChapterChainResumeState(makeResumeCtx(badSnap), chapterOps, 's1', {
        resume: { fromSnapshot: true, acceptEscalateDraft: true },
      });
      expect(res.resumeArtifacts?.route_decision).toEqual(beforeRoute);
      expect(res.resumedCompletedNodes).not.toContain('route-agent');
    }
  });
});
