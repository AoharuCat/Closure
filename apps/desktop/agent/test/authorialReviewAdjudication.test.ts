import { describe, expect, it } from 'vitest';
import {
  resolveChapterAuthorialGovernance,
  type AuthorObsessionItem,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import {
  ANTI_TASTE_BLOCK_COUNTS_KEY,
  AUTHORIAL_ADJUDICATOR_CANDIDATES_KEY,
  applyAdjudicatorHardProofOverrides,
  buildBlindReviewAuthorialContextBlock,
  evaluateIndulgenceConcentrationNotice,
  evaluateInkAllocationInversion,
  partitionBlindFreshnessFindings,
  postProcessReviewWithAuthorialAdjudication,
} from '../src/nodes/authorialReviewAdjudication';
import { summarizeRunSnapshot } from '../src/runtime/chainRunner';
import { dispatchAdjudicator } from '../src/tool/writeChapter/adjudicatorAndPrevFeedback';
import type { ReviewArtifact } from '../src/nodes/chapter-nodes';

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

describe('authorialReviewAdjudication — blind triage, anti-taste, concentration & ink allocation', () => {
  const obsessions: AuthorObsessionItem[] = [
    {
      id: 'obs-coat',
      kind: 'sensory_object_gaze',
      title: '黑大衣与雪夜细节',
      motive: '偏爱光影与质感',
      cadence: 'opportunistic_treat',
      confidence: 'author_confirmed',
      ratingScope: 'general',
      targetEntityIds: ['char-lin'],
      anchorKeywords: ['黑大衣'],
    },
    {
      id: 'obs-r18',
      kind: 'relationship_afterglow',
      title: '成人偏爱',
      motive: '仅限解限轨',
      cadence: 'opportunistic_treat',
      confidence: 'author_confirmed',
      ratingScope: 'adult_only',
      anchorKeywords: ['暗室'],
    },
  ];

  it('physically strips obsessions whitelist from blind reviewer context block', () => {
    const governance = resolveChapterAuthorialGovernance({
      dramaticBudget: 'functional_summary',
      emotionPoint: { authorPulse: 'skip' },
    });
    const block = buildBlindReviewAuthorialContextBlock({
      governance,
      taboos: [
        {
          id: 't1',
          title: '绝不圣母原谅',
          description: '主角不可无代价原谅仇敌',
          ratingScope: 'general',
          enforcement: 'hard_on_endorsement',
          source: 'structured',
        },
      ],
    });
    expect(block).toContain('物理不含作者偏爱豁免白名单');
    expect(block).toContain('重力隐喻反向豁免');
    expect(block).toContain('compressed_bridge');
    expect(block).not.toContain('黑大衣与雪夜细节');
  });

  it('partitions blind freshness findings: auto-exempts fading, routes confirmed obsessions to adjudicator, respects hard-proof override', () => {
    const review: ReviewArtifact = {
      verdict: 'revise',
      summary: '检出设定复读',
      dimensions: [
        {
          name: 'scene-craft-fidelity',
          findings: [
            {
              subClass: 'ProseCraft.trait_checklist_recitation',
              severity: 'warn',
              quote: 'char-old 仍披着旧披风',
              location: '段1',
              explanation: '复读 char-old 外貌',
            },
            {
              subClass: 'ProseCraft.trait_checklist_recitation',
              severity: 'block',
              quote: '她的黑大衣袖口沾着未融的雪渣',
              location: '段2',
              explanation: '再次描写黑大衣',
            },
          ],
        },
      ],
      reasons: [],
    };
    const part = partitionBlindFreshnessFindings({
      review,
      obsessions,
      exposureEntries: [
        {
          entityId: 'char-old',
          facetId: 'f1',
          facetKind: 'attireAndDemeanor',
          state: 'fading',
          narrativeDistance: 26,
          lastChapterId: 'ch-1',
          lastExcerpt: '旧披风',
        },
        {
          entityId: 'char-lin',
          facetId: 'f2',
          facetKind: 'attireAndDemeanor',
          state: 'fresh',
          narrativeDistance: 2,
          lastChapterId: 'ch-20',
          lastExcerpt: '黑色大衣垂落脚踝',
        },
      ],
      allowAdult: false,
    });
    expect(part.autoExemptedByFadingCount).toBe(1);
    expect(review.dimensions[0]!.findings[0]!.severity).toBe('info');
    expect(part.adjudicatorOverrideCandidates).toHaveLength(1);
    expect(part.adjudicatorOverrideCandidates[0]!.matchedObsessionIds).toEqual(['obs-coat']);

    // Unproved override does not downgrade; valid hard-proof override downgrades to info
    const rejected = applyAdjudicatorHardProofOverrides(review, [
      {
        subClass: 'ProseCraft.trait_checklist_recitation',
        quote: '她的黑大衣袖口沾着未融的雪渣',
        overrideGranted: true,
        proofKind: 'none',
        evidence: '',
      },
    ]);
    expect(rejected.overriddenCount).toBe(0);
    expect(review.dimensions[0]!.findings[1]!.severity).toBe('block');

    const accepted = applyAdjudicatorHardProofOverrides(review, [
      {
        subClass: 'ProseCraft.trait_checklist_recitation',
        quote: '她的黑大衣袖口沾着未融的雪渣',
        overrideGranted: true,
        proofKind: 'obsession_new_progression',
        evidence: '新增未融雪渣触感与寒意递进',
      },
    ]);
    expect(accepted.overriddenCount).toBe(1);
    expect(review.dimensions[0]!.findings[1]!.severity).toBe('info');
  });

  it('emits gentle notice for consecutive opportunistic_treat hits, clamps bridge signals, and detects ink allocation inversion', () => {
    // Missing or non-positive currentChapterOrdinal must fail closed to zero notices (never fabricate refOrd)
    expect(
      evaluateIndulgenceConcentrationNotice({
        obsessions,
        indulgenceRecentHits: { 'obs-coat': [10, 11, 12], 'obs-r18': [10, 11] },
        allowAdult: false,
      }),
    ).toEqual([]);
    const notices = evaluateIndulgenceConcentrationNotice({
      obsessions,
      indulgenceRecentHits: { 'obs-coat': [10, 11, 12], 'obs-r18': [10, 11] },
      allowAdult: false,
      currentChapterOrdinal: 13,
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('顺滑带过');

    const dualGov = resolveChapterAuthorialGovernance({
      dramaticBudget: 'heavy_dramatize',
      emotionPoint: { authorPulse: 'obsessed' },
    });
    const loreHeavy = [
      '第一尊正神执掌星穹律令与古历法，神殿铭文绵延万里记载着旧纪元秩序。',
      '第二尊正神司职山海疆界与潮汐流转，祭祀仪轨繁复庄严历经千载不改。',
      '第三尊正神俯瞰九霄云海，历代司铎皆以金简镌刻神谕传世至今。',
      '第四尊正神镇守北境冰原，神像高百丈，众生朝拜络绎不绝。',
      '濒死少女在废墟里轻声问出最后一句。',
    ].join('\n');
    const inkCheck = evaluateInkAllocationInversion({
      governance: dualGov,
      draftText: loreHeavy,
      focusKeywords: ['濒死少女', '废墟'],
    });
    expect(inkCheck.inverted).toBe(true);

    const bridgeGov = resolveChapterAuthorialGovernance({
      dramaticBudget: 'functional_summary',
      emotionPoint: { authorPulse: 'skip' },
    });
    const run = makeRun({
      chapter_brief_input: { chapterId: 'ch-5' },
      creative_brief: { author_taste_profile: { obsessions, structuredTaboos: [] } },
    });
    const fakeAuditor = {
      ok: true,
      degraded: false,
      routingMode: 'single_model_blind_isolated' as const,
      writerFamily: 'g',
      reviewerFamily: 'g',
      verdict: {
        classification: 'aligned' as const,
        fiveSignals: {
          goalAndObstacleHonor: 'drifted' as const,
          polarityTurnDelivered: 'drifted' as const,
          infoGapAndIronyIntact: 'pass' as const,
          stagingAndBlockingGrounded: 'pass' as const,
          voiceAndProseCalibrationMatch: 'pass' as const,
        },
        rationale: 'ok',
        organicElevationHighlights: [],
        executionDriftBlockers: [],
        sceneCraftFindings: [],
        recommendedAction: 'accept' as const,
      },
      l1Stylometrics: {} as never,
      intentFitness: {} as never,
      lessonCandidates: [],
    };
    const merged = postProcessReviewWithAuthorialAdjudication({
      run,
      review: { verdict: 'pass', summary: 'ok', dimensions: [], reasons: [] },
      auditorResult: fakeAuditor,
      allowAdult: false,
      governance: bridgeGov,
      exposureEntries: [],
      indulgenceRecentHits: {},
    });
    expect(fakeAuditor.verdict.fiveSignals.goalAndObstacleHonor).toBe('na');
    expect(fakeAuditor.verdict.fiveSignals.polarityTurnDelivered).toBe('na');
    expect(run.artifacts[ANTI_TASTE_BLOCK_COUNTS_KEY]).toBeDefined();
    expect(run.artifacts[AUTHORIAL_ADJUDICATOR_CANDIDATES_KEY]).toBeUndefined();
    expect(merged.verdict).toBe('pass');
  });

  it('P0-7#1: wires authorial_adjudicator_candidates through summarizeRunSnapshot -> dispatchAdjudicator -> hard-proof override and emits ink_allocation_inverted', async () => {
    const obs: AuthorObsessionItem = {
      id: 'obs-girl',
      kind: 'relationship_afterglow',
      title: '濒死少女',
      motive: '核心偏爱',
      cadence: 'opportunistic_treat',
      confidence: 'author_confirmed',
      ratingScope: 'general',
      anchorKeywords: ['濒死少女', '黑大衣'],
    };
    const loreHeavy = [
      '第一尊正神执掌星穹律令与古历法，神殿铭文绵延万里记载着旧纪元秩序。',
      '第二尊正神司职山海疆界与潮汐流转，祭祀仪轨繁复庄严历经千载不改。',
      '第三尊正神俯瞰九霄云海，历代司铎皆以金简镌刻神谕传世至今。',
      '第四尊正神镇守北境冰原，神像高百丈，众生朝拜络绎不绝。',
      '濒死少女披着黑大衣在废墟里轻声问出最后一句。',
    ].join('\n');
    const review: ReviewArtifact = {
      verdict: 'escalate',
      summary: '检出设定复读',
      dimensions: [
        {
          name: 'scene-craft-fidelity',
          findings: [
            {
              subClass: 'ProseCraft.trait_checklist_recitation',
              severity: 'block',
              quote: '她的黑大衣袖口沾着未融的雪渣',
              location: '段5',
              explanation: '复读黑大衣',
            },
          ],
        },
      ],
      reasons: [],
    };
    const run = makeRun({
      chapter_brief_input: { chapterId: 'ch-10', episodeId: 'ep-10' },
      creative_brief: { author_taste_profile: { obsessions: [obs], structuredTaboos: [] } },
      'review.latest': review,
      route_decision: { decision: 'escalate_user', reason: '灰区冲突' },
      'draft.initial': { text: loreHeavy, wordCount: loreHeavy.length },
    });
    const dualGov = resolveChapterAuthorialGovernance({
      dramaticBudget: 'heavy_dramatize',
      emotionPoint: { authorPulse: 'obsessed' },
    });
    postProcessReviewWithAuthorialAdjudication({
      run,
      review,
      auditorResult: null,
      allowAdult: false,
      governance: dualGov,
      exposureEntries: [
        {
          entityId: 'char-lin',
          facetId: 'f1',
          facetKind: 'attireAndDemeanor',
          state: 'fresh',
          narrativeDistance: 2,
          lastChapterId: 'ch-8',
          lastExcerpt: '黑色大衣垂落脚踝',
        },
      ],
      indulgenceRecentHits: {},
      draftText: loreHeavy,
    });
    const inkFinding = review.dimensions
      .flatMap((d) => d.findings)
      .find((f) => f.subClass === 'ProseCraft.ink_allocation_inverted');
    expect(inkFinding).toBeDefined();

    const candidates = run.artifacts[AUTHORIAL_ADJUDICATOR_CANDIDATES_KEY] as unknown[];
    expect(candidates).toHaveLength(1);
    const summary = summarizeRunSnapshot(run);
    expect(summary.authorialAdjudicatorCandidates).toHaveLength(1);

    let capturedFindings = '';
    await dispatchAdjudicator(
      summary,
      { goal: '高潮倾泻' },
      {
        sessionId: 's1',
        projectPath: '/tmp/test-book',
        abort: new AbortController().signal,
        skillExecutor: {
          runAgentWithExplicitSystem: async (_sid, _agent, vars) => {
            capturedFindings = vars.escalateFindings ?? '';
            return {
              content: JSON.stringify({
                analysis: '对照前文原句，本章新增了未融雪渣触感与寒意递进。',
                recommendation: 'accept',
                recommendationReason: 'obsession_new_progression：命中白名单且有新感官递进',
                options: [
                  { label: '改稿', reason: '删减细节' },
                  { label: '接受为真相', reason: '保留新光影递进' },
                ],
              }),
            };
          },
        },
      },
      {},
      undefined,
      undefined,
      run,
    );
    expect(capturedFindings).toContain('blindFreshnessObsessionCandidates');
    expect(capturedFindings).toContain('濒死少女');
    expect(review.dimensions[0]!.findings[0]!.severity).toBe('info');
    expect(review.dimensions[0]!.findings[0]!.explanation).toContain('裁决器硬举证覆写');
  });
});
