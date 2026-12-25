import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveChapterAuthorialGovernance,
  utf8ByteLength,
  type AuthorObsessionItem,
  type ResolvedAuthorTaboo,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import {
  evaluateAntiTasteFindings,
  evaluateIndulgenceConcentrationNotice,
  resolveChapterGovernanceForReview,
} from '../src/nodes/authorialReviewAdjudication';
import type { ReviewArtifact } from '../src/nodes/chapter-nodes';
import {
  AUTHORIAL_GOVERNANCE_ARTIFACT_KEY,
  resolveChapterAuthorialContextForRun,
} from '../src/nodes/briefAuthorialInjector';
import {
  registerDepictionExposurePort,
  type DepictionExposurePort,
} from '../src/nodes/depictionExposurePort';
import { settleChapterProseAndEvolution } from '../src/nodes/postWriteEvolutionSettle';
import {
  REVIEWER_ACP_HARD_BYTE_CAP,
  applyReviewerAcpBudget,
  isReviewerAcpByteBudgetEnabled,
} from '../src/nodes/reviewerAcpBudget';
import { runShortHorizonCausalGuard } from '../src/nodes/shortHorizonCausalGuard';
import {
  buildStandaloneReviewContext,
  enrichStandaloneExplicitVarsWithMemoryWindow,
} from '../src/nodes/standaloneChapterReview';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';

function makeRun(artifacts: Record<string, unknown> = {}): RunSnapshot {
  return {
    runId: 'run-authorial',
    status: 'running',
    currentNodeId: null,
    projectPath: '/tmp/test-book',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

afterEach(() => {
  registerDepictionExposurePort(null);
  setTaskSlotResolver(undefined);
  vi.restoreAllMocks();
});

describe('reviewerAcpBudget', () => {
  it('detects ACP reviewer budget from explicit override and reviewer slot protocol', () => {
    expect(isReviewerAcpByteBudgetEnabled(undefined, undefined, true)).toBe(true);
    expect(
      isReviewerAcpByteBudgetEnabled(makeRun({ reviewer_acp_byte_budget: false }), undefined),
    ).toBe(false);
    setTaskSlotResolver((slot) =>
      slot === 'multi-review'
        ? { keyId: 'agy', modelId: 'gemini-4-neon-high', protocol: 'antigravity-cli' }
        : undefined,
    );
    expect(isReviewerAcpByteBudgetEnabled(makeRun())).toBe(true);
    setTaskSlotResolver((slot) =>
      slot === 'multi-review'
        ? { keyId: 'http-key', modelId: 'gemini-4-neon-high', protocol: 'openai-compatible' }
        : undefined,
    );
    expect(isReviewerAcpByteBudgetEnabled(makeRun())).toBe(false);
  });

  it('enforces <= 120KB UTF-8 under ACP with priority draftText > Top-K pairs > recent summaries', () => {
    const draftText = '甲'.repeat(18_000); // ~54 KB UTF-8
    const topPairs = '乙'.repeat(14_000); // ~42 KB UTF-8
    const summaries = '丙'.repeat(20_000); // ~60 KB UTF-8
    const res = applyReviewerAcpBudget({
      draftText,
      topSimilarityPairsBlock: topPairs,
      recentSummariesBlock: summaries,
      acpEnabled: true,
    });
    expect(res.acpBudgetApplied).toBe(true);
    expect(res.totalUtf8Bytes).toBeLessThanOrEqual(REVIEWER_ACP_HARD_BYTE_CAP);
    expect(res.draftText).toBe(draftText);
    expect(res.truncatedSegments).toContain('recentSummaries');
    expect(res.truncatedSegments).not.toContain('draftText');
    expect(utf8ByteLength(res.topSimilarityPairsBlock)).toBe(utf8ByteLength(topPairs));
  });

  it('grants wide context window for HTTP slots without ACP truncation', () => {
    const res = applyReviewerAcpBudget({
      draftText: '正文内容',
      topSimilarityPairsBlock: '对照表',
      recentSummariesBlock: '摘'.repeat(50_000),
      acpEnabled: false,
      contextWindowTokens: 1_000_000,
    });
    expect(res.acpBudgetApplied).toBe(false);
    expect(res.truncatedSegments).toEqual([]);
    expect(res.contextWindowTokens).toBe(1_000_000);
  });
});

describe('postWriteEvolutionSettle & standaloneChapterReview read/write parity', () => {
  it('records depiction exposures in execution/auto mode even with 0 lessons, and blocks 00000 sandbox & readonly', async () => {
    const recordSpy = vi.fn(async () => {});
    const port: DepictionExposurePort = {
      queryChapterExposureContext: vi.fn(async () => ({
        backfillProgress: { done: 1, total: 1 },
        entries: [],
        indulgenceRecentHits: {},
      })),
      scanPostWriteSimilarity: vi.fn(async () => ({
        semanticChannelDegraded: false,
        topPairs: [],
      })),
      recordChapterExposures: recordSpy,
    };
    registerDepictionExposurePort(port);

    const execRes = await settleChapterProseAndEvolution({
      projectPath: '/tmp/real-project',
      chapterId: 'ch-12',
      text: '主角推开铁门走进雨夜。',
      permissionMode: 'execution',
      allowAdult: false,
    });
    expect(execRes.depictionExposure?.recorded).toBe(true);
    expect(recordSpy).toHaveBeenCalledTimes(1);

    const sandboxRes = await settleChapterProseAndEvolution({
      projectPath: '/tmp/projects/00000',
      chapterId: 'ch-12',
      text: '沙盒测试正文',
      permissionMode: 'execution',
      isShowcaseSandbox: true,
    });
    expect(sandboxRes.depictionExposure?.skippedReason).toBe('showcase_sandbox');
    expect(recordSpy).toHaveBeenCalledTimes(1);

    const roRes = await settleChapterProseAndEvolution({
      projectPath: '/tmp/real-project',
      chapterId: 'ch-12',
      text: '只读模式测试正文',
      permissionMode: 'readonly',
    });
    expect(roRes.depictionExposure?.skippedReason).toBe('unauthorized_mode');
    expect(recordSpy).toHaveBeenCalledTimes(1);
  });

  it('standaloneChapterReview (E9) enriches widened L1 similarity window strictly read-only with zero exposure writes', async () => {
    const recordSpy = vi.fn(async () => {});
    const scanSpy = vi.fn(async () => ({
      semanticChannelDegraded: false,
      topPairs: [
        {
          priorChapterId: 'ch-02',
          score: 0.86,
          priorExcerpt: '黑大衣拖地扫过石阶',
          draftExcerpt: '黑大衣下摆扫过石阶',
          entityId: 'char-lin',
        },
      ],
    }));
    registerDepictionExposurePort({
      queryChapterExposureContext: vi.fn(async () => ({
        backfillProgress: { done: 1, total: 1 },
        entries: [],
        indulgenceRecentHits: {},
      })),
      scanPostWriteSimilarity: scanSpy,
      recordChapterExposures: recordSpy,
    });

    const input = {
      projectPath: '/tmp/real-project',
      chapterId: 'ch-20',
      draftText: '她的黑大衣下摆扫过石阶。',
      allowAdult: false,
    };
    const ctx = buildStandaloneReviewContext(input);
    await enrichStandaloneExplicitVarsWithMemoryWindow(input, ctx);

    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(recordSpy).not.toHaveBeenCalled();
    expect(ctx.run.artifacts['standalone_readonly_review']).toBe(true);
    expect(ctx.explicitVars.reviewerMemoryWindow).toContain('ch-02');
    expect(ctx.explicitVars.reviewerMemoryWindow).toContain('0.86');
  });

  it('shortHorizonCausalGuard skips already landed decisions and ignores future episodes outside 1-3 window', () => {
    const res = runShortHorizonCausalGuard({
      draftText: '主角顺利潜入北营盗取军械账册后迅速撤离。',
      currentEpisodeId: 'ep-4',
      episodes: [
        { id: 'ep-1', index: 0 },
        { id: 'ep-2', index: 1 },
        { id: 'ep-3', index: 2 },
        { id: 'ep-4', index: 3 },
      ],
      storyDecisions: [
        {
          id: 'dec-landed',
          summary: '潜入北营盗取军械账册',
          reason: 'r',
          alternatives: [],
          risk: 'k',
          status: 'decided',
          source: 'user',
          relatedEpisodeId: 'ep-3',
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    expect(res.decisionUnlandedCount).toBe(0);
    expect(res.findings).toEqual([]);
  });
});

describe('Wave 4 P0/P1 regressions: governance key parity, blind adjudicator wiring, ink inversion & quota history', () => {
  it('P0-4: reads authorial_governance artifact key and never bleeds another chapter authorPulse', () => {
    const precomputed = resolveChapterAuthorialGovernance({
      dramaticBudget: 'functional_summary',
      emotionPoint: { authorPulse: 'skip' },
    });
    const runWithGov = makeRun({ [AUTHORIAL_GOVERNANCE_ARTIFACT_KEY]: precomputed });
    expect(resolveChapterGovernanceForReview(runWithGov).workMode).toBe('compressed_bridge');

    // No precomputed artifact: ep-2 has skip, ep-5 has NO emotion point -> ep-5 must stay craft_backbone!
    const runNoLeak = makeRun({
      chapter_brief_input: { episodeId: 'ep-5', chapterId: 'ch-5' },
      episode_outlines: [
        { id: 'ep-2', index: 1, title: '过门', dramaticBudget: 'functional_summary' },
        { id: 'ep-5', index: 4, title: '主线', dramaticBudget: 'standard' },
      ],
      emotion_curve: {
        unit: 'episode',
        points: [
          {
            refId: 'ep-2',
            valence: 0,
            arousal: 0,
            authorPulse: 'skip',
            plotSignificance: 'transition',
          },
        ],
      },
    });
    const gov5 = resolveChapterGovernanceForReview(runNoLeak);
    expect(gov5.authorPulse).toBe('craft');
    expect(gov5.workMode).toBe('craft_backbone');
  });

  it('P0-5#3: evaluateIndulgenceConcentrationNotice checks recent window instead of full-book maxStreak', () => {
    const obs: AuthorObsessionItem[] = [
      {
        id: 'obs-coat',
        kind: 'sensory_object_gaze',
        title: '黑大衣',
        motive: '偏爱',
        cadence: 'opportunistic_treat',
        confidence: 'author_confirmed',
        ratingScope: 'general',
      },
    ];
    // Old streak [1, 2, 3] far from chapter ordinal 16 must NOT warn
    expect(
      evaluateIndulgenceConcentrationNotice({
        obsessions: obs,
        indulgenceRecentHits: { 'obs-coat': [1, 2, 3, 15] },
        allowAdult: false,
        currentChapterOrdinal: 16,
      }),
    ).toEqual([]);
    // Recent streak [19, 20, 21] right before chapter ordinal 22 MUST warn
    expect(
      evaluateIndulgenceConcentrationNotice({
        obsessions: obs,
        indulgenceRecentHits: { 'obs-coat': [19, 20, 21] },
        allowAdult: false,
        currentChapterOrdinal: 22,
      }),
    ).toHaveLength(1);
  });

  it('distinguishes Anti-Taste endorsement vs diegetic setup and trips 2-strike author circuit breaker', () => {
    const taboos: ResolvedAuthorTaboo[] = [
      {
        id: 'taboo-no-forgive',
        title: '绝不圣母原谅',
        description: '严禁无代价原谅杀亲仇敌',
        ratingScope: 'general',
        enforcement: 'hard_on_endorsement',
        source: 'structured',
      },
    ];
    const makeTabooReview = (subClass: string, explanation: string): ReviewArtifact => ({
      verdict: 'revise',
      summary: '毒点审校',
      dimensions: [
        {
          name: 'contract',
          findings: [
            {
              subClass,
              severity: 'block',
              quote: '他收刀放走了仇人。',
              location: '段4',
              explanation,
            },
          ],
        },
      ],
      reasons: [],
    });

    // Diegetic speech/setup -> downgraded to advisory info, never blocks
    const diegeticReview = makeTabooReview(
      'Contract.taboo-advisory',
      'diegetic_speech_or_setup：配角劝主角原谅，但主角立刻反杀',
    );
    const diegeticRes = evaluateAntiTasteFindings({
      review: diegeticReview,
      chapterId: 'ch-10',
      taboos,
    });
    expect(diegeticRes.advisoryDiegeticCount).toBe(1);
    expect(diegeticReview.dimensions[0]!.findings[0]!.severity).toBe('info');
    expect(diegeticRes.forceEscalateToAuthor).toBe(false);

    // Consecutive endorsement blocks: 1st keeps revise, 2nd forces escalate to author
    const r1 = makeTabooReview(
      'Contract.taboo-endorsement',
      'authorial_endorsement：叙事旁白赞颂主角宽恕仇敌（taboo-no-forgive）',
    );
    const res1 = evaluateAntiTasteFindings({ review: r1, chapterId: 'ch-10', taboos });
    expect(res1.hardEndorsementCount).toBe(1);
    expect(res1.forceEscalateToAuthor).toBe(false);

    const r2 = makeTabooReview(
      'Contract.taboo-endorsement',
      'authorial_endorsement：仍以叙事立场背书无代价原谅（taboo-no-forgive）',
    );
    const res2 = evaluateAntiTasteFindings({
      review: r2,
      chapterId: 'ch-10',
      taboos,
      priorCounts: res1.updatedCounts,
    });
    expect(res2.forceEscalateToAuthor).toBe(true);
    expect(r2.verdict).toBe('escalate');
    expect(r2.reasons.join(' ')).toContain('毒点熔断');
  });

  it('P1-4#3: derives volumeChapterOrder, unit quota, and 6-chapter cold-craft radar from real outline & emotion_curve history', async () => {
    const episodes = Array.from({ length: 7 }, (_, i) => ({
      id: `ep-${i + 1}`,
      index: i,
      title: `第${i + 1}章`,
      phase_ref: 'vol-1',
      story_unit_id: 'unit-1',
      dramaticBudget: (i >= 3 ? 'functional_summary' : 'standard') as
        | 'functional_summary'
        | 'standard',
    }));
    const curve = {
      unit: 'episode' as const,
      points: episodes.map((ep, i) => ({
        refId: ep.id,
        valence: 0.2,
        arousal: 0.4,
        authorPulse: (i === 4 ? 'obsessed' : 'craft') as 'obsessed' | 'craft',
        plotSignificance: (i >= 3 ? 'transition' : 'backbone') as 'transition' | 'backbone',
      })),
    };
    const run = makeRun({
      emotion_curve: curve,
      episode_outlines: episodes,
      outline_phases: [{ id: 'vol-1', title: '第一卷' }],
      story_units: [
        { id: 'unit-1', title: '开篇单元', start_episode_index: 0, end_episode_index: 6 },
      ],
    });
    // Ep 6 (index 5): unit-1 has 7 chapters, living_human_default cap=max(1,floor(7*0.25))=1 -> ep-5 already used 1 indulgent slot!
    const ctx6 = await resolveChapterAuthorialContextForRun({
      run,
      creativeBrief: { author_taste_profile: { writingOrientation: 'living_human_default' } },
      episode: episodes[5],
      chapterId: 'ch-6',
      chapterOrdinal: 5,
      episodeOutlines: episodes,
      allowAdult: false,
      povKind: 'author',
    });
    expect(ctx6.governance.quotaStatus.mode).toBe('unit_outline');
    expect(ctx6.governance.quotaStatus.windowChapters).toBe(7);
    expect(ctx6.governance.quotaStatus.usedIndulgentChapters).toBe(1);
    expect(ctx6.governance.quotaStatus.isQuotaExhausted).toBe(true);

    // Cold craft radar: 6 consecutive craft chapters triggers authorFlowWarning
    const coldCurve = {
      unit: 'episode' as const,
      points: episodes.map((ep) => ({
        refId: ep.id,
        valence: 0.2,
        arousal: 0.4,
        authorPulse: 'craft' as const,
        plotSignificance: 'backbone' as const,
      })),
    };
    const coldRun = makeRun({ emotion_curve: coldCurve, episode_outlines: episodes });
    const ctxCold = await resolveChapterAuthorialContextForRun({
      run: coldRun,
      creativeBrief: { author_taste_profile: { writingOrientation: 'living_human_default' } },
      episode: episodes[5],
      chapterId: 'ch-6',
      chapterOrdinal: 5,
      episodeOutlines: episodes,
      allowAdult: false,
      povKind: 'author',
    });
    expect(ctxCold.governance.coldCraftStreakWarning).toBe(true);
    expect(ctxCold.governance.quotaStatus.coldCraftStreak).toBeGreaterThanOrEqual(6);
  });
});
