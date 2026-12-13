import { describe, expect, it } from 'vitest';
import {
  WORKBENCH_SOURCE_UPDATE_STAGES,
  chainModelHistorySchema,
  currentChapterReviewSchema,
  currentChapterReviewUnavailableSchema,
  inspectPlotInputSchema,
  inspectWorldInputSchema,
  recallStoryInputSchema,
  sourceUpdateCatalogRowSchema,
  staleChapterNoticeItemSchema,
  workbenchSourceUpdateLastResultSchema,
  workbenchSourceUpdatePrepareInputSchema,
  workbenchSourceUpdateStageSchema,
} from '../src/index';

const HASH = 'a'.repeat(64);

describe('WS-1 shared-contracts extensions', () => {
  it('supports all new unified-retrieval modes with top-level z.object schemas', () => {
    expect(
      recallStoryInputSchema.parse({ mode: 'entries', entryIds: ['c1', 'c2'], limit: 10 }),
    ).toMatchObject({
      mode: 'entries',
      entryIds: ['c1', 'c2'],
      limit: 10,
    });
    expect(
      recallStoryInputSchema.parse({ mode: 'relationship_graph', relationType: 'alliance' }),
    ).toMatchObject({
      mode: 'relationship_graph',
      relationType: 'alliance',
    });
    expect(
      recallStoryInputSchema.parse({ mode: 'materials', materialPath: 'research/notes.md' }),
    ).toMatchObject({
      mode: 'materials',
      materialPath: 'research/notes.md',
    });
    expect(
      recallStoryInputSchema.parse({ mode: 'chapter_archive', episodeId: 'ep-1' }),
    ).toMatchObject({
      mode: 'chapter_archive',
      episodeId: 'ep-1',
    });
    expect(inspectPlotInputSchema.parse({ mode: 'overview' }).mode).toBe('overview');
    expect(inspectPlotInputSchema.parse({ mode: 'episodes', episodeId: 'ep-2' })).toMatchObject({
      mode: 'episodes',
      episodeId: 'ep-2',
    });
    expect(inspectPlotInputSchema.parse({ mode: 'decisions' }).mode).toBe('decisions');
    expect(inspectWorldInputSchema.parse({ mode: 'writing_rules' }).mode).toBe('writing_rules');
    expect(inspectWorldInputSchema.parse({ mode: 'world_sim', episodeId: 'ep-1' })).toMatchObject({
      mode: 'world_sim',
      episodeId: 'ep-1',
    });
  });

  it('allows brief and planEscalate chapter reviews without chapterId when episodeId is provided, and preserves chapter-stage strictness', () => {
    const base = {
      projectPath: 'C:/work',
      sessionId: 'sess-1',
      runId: 'run-1',
      revision: 1,
      snapshotHash: HASH,
      at: 100,
    };

    const briefReview = currentChapterReviewSchema.parse({
      ...base,
      episodeId: 'ep-1',
      summary: { runId: 'run-1', pausedStage: 'brief' as const, briefContent: { goal: 'test' } },
    });
    expect(briefReview.chapterId).toBe('');
    expect(briefReview.episodeId).toBe('ep-1');

    const planReview = currentChapterReviewSchema.parse({
      ...base,
      chapterId: '',
      episodeId: 'ep-2',
      summary: {
        runId: 'run-1',
        escalatePause: true as const,
        planEscalate: {
          verdict: 'escalate' as const,
          loopLabel: 'plan' as const,
          summary: 'missing scene',
          findings: [
            {
              dimension: 'structure',
              severity: 'hard' as const,
              grounding: 'scene_graph',
              note: 'no scenes',
            },
          ],
        },
      },
    });
    expect(planReview.episodeId).toBe('ep-2');

    // Draft stage still requires non-empty chapterId
    expect(
      currentChapterReviewSchema.safeParse({
        ...base,
        episodeId: 'ep-1',
        summary: { runId: 'run-1', pausedStage: 'draft' as const, draftContent: 'hello' },
      }).success,
    ).toBe(false);

    // Unavailable reason distinguishes session-aborted vs checkpoint-unavailable
    expect(
      currentChapterReviewUnavailableSchema.parse({
        projectPath: 'C:/work',
        sessionId: 'sess-1',
        runId: 'run-1',
        unavailableReason: 'session-aborted',
      }).unavailableReason,
    ).toBe('session-aborted');
    expect(
      currentChapterReviewUnavailableSchema.parse({
        projectPath: 'C:/work',
        sessionId: 'sess-1',
        runId: 'run-1',
      }).unavailableReason,
    ).toBeUndefined();
  });

  it('extends chainModelHistorySchema with optional checkpoint progress fields without breaking legacy meta.json', () => {
    const legacy = {
      projectPath: 'C:/work',
      sessionId: 'sess-1',
      runId: 'run-1',
      status: 'paused',
      modelSelections: [],
      modelFallbacks: [],
    };
    expect(chainModelHistorySchema.parse(legacy)).toEqual(legacy);

    const hydrated = chainModelHistorySchema.parse({
      ...legacy,
      completedNodes: ['brief-compiler-node', 'draft-writer-agent'],
      completedNodeCount: 2,
      totalNodeCount: 23,
      failedNodeId: 'multi-review-agent',
      resumable: true,
      partialDraftSaved: true,
    });
    expect(hydrated.completedNodeCount).toBe(2);
    expect(hydrated.resumable).toBe(true);
    expect(hydrated.partialDraftSaved).toBe(true);
  });

  it('extends workbench source update stages to all 9 stages and exports StaleChapterNoticeItem', () => {
    expect(WORKBENCH_SOURCE_UPDATE_STAGES).toEqual([
      'world',
      'summary',
      'index',
      'promise',
      'arc',
      'mention',
      'story-sync',
      'atlas',
      'world-sim',
    ]);
    for (const stage of WORKBENCH_SOURCE_UPDATE_STAGES) {
      expect(workbenchSourceUpdateStageSchema.parse(stage)).toBe(stage);
    }

    const prepare = workbenchSourceUpdatePrepareInputSchema.parse({
      projectPath: 'C:/work',
      actionId: 'sync-all',
      chapterIds: ['ch-1'],
      stages: [...WORKBENCH_SOURCE_UPDATE_STAGES],
    });
    expect(prepare.stages).toHaveLength(9);

    const receipt = workbenchSourceUpdateLastResultSchema.parse({
      actionId: 'sync-all',
      entryId: '5',
      kind: 'initial',
      state: 'completed',
      stages: WORKBENCH_SOURCE_UPDATE_STAGES.map((stage) => ({
        chapterId: 'ch-1',
        stage,
        outcome: 'rebuilt' as const,
      })),
    });
    expect(receipt.stages).toHaveLength(9);

    const catalogRow = sourceUpdateCatalogRowSchema.parse({
      chapterId: 'ch-1',
      sourceState: { status: 'current' },
      world: { status: 'stale' },
      summary: { status: 'current' },
      index: { status: 'current' },
      promise: { status: 'stale' },
      worldSim: { status: 'missing' },
    });
    expect(catalogRow.promise?.status).toBe('stale');

    const notice = staleChapterNoticeItemSchema.parse({
      chapterId: 'ch-1',
      episodeId: 'ep-1',
      title: '第一章',
      staleReasons: ['chapter-file-edited', 'world-stale'],
      updatedAt: 1700000000000,
    });
    expect(notice.chapterId).toBe('ch-1');
    expect(notice.staleReasons).toHaveLength(2);
  });
});
