import { describe, expect, it, vi } from 'vitest';
import type { ChapterAcceptArtifact } from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { runFinalEnhancedChapterHook } from '../src/runtime/workflow/chapterChainEnhancedFallback';
import {
  applyPublishedChapter,
  finalizeFinalReviewCandidateSnapshot,
} from '../src/runtime/workflow/chapterEnhancedHelpers';

function makeSnapshot(): RunSnapshot {
  return {
    runId: 'run-final-1',
    status: 'running',
    currentNodeId: 'route-agent',
    projectPath: '/tmp/proj-final',
    completedNodes: [
      'brief-compiler-node',
      'draft-writer-agent',
      'multi-review-agent',
      'route-agent',
    ],
    pendingNodes: ['world-extractor-physical'],
    artifacts: {
      chapter_brief_input: { episodeId: 'ep-10' },
      route_decision: { decision: 'accept_as_truth', reason: '通过' },
      native_chain_execution: { nodes: { 'route-agent': { completed: true } }, loops: {} },
      'draft.initial': { title: '渡口起火', text: '普通初稿正文', wordCount: 4478 },
      'review.latest': { verdict: 'pass', summary: '完整', dimensions: [], reasons: [] },
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

const ACCEPTED: ChapterAcceptArtifact = {
  chapterId: 'ch_010',
  runId: 'run-final-1',
  candidate: { title: '渡口起火', content: '普通初稿正文', wordCount: 4478 },
};

describe('runFinalEnhancedChapterHook checkpointMode final pause governance', () => {
  it('runs enhanced generation in non-landing candidate mode under execution+final_review, merges enhanced prose, preserves review.latest, clears chapter_accept, and pauses without early disk landing', async () => {
    const snap = makeSnapshot();
    const qualifyChapterLanding = vi.fn(async () => true);
    const landChapterCandidate = vi.fn();
    const runNativeEnhancedGoal = vi.fn(async () => ({
      view: { completed: true, stage: 'normal' },
      data: { title: '渡口起火·增强版', content: 'R18 增强后完整正文内容。' },
    }));
    const prepareChapterEnhanced = vi.fn(
      async (
        _s,
        _sid,
        _a,
        _sig,
        _req,
        _now,
        _inputs,
        _force,
        deliveryMode,
        preservedFinalAudit,
      ) => ({
        version: 1,
        input: {
          ref: { operation: {}, goalKey: 'chapter:test' },
          family: 'write',
          role: 'writer-draft',
          fields: [],
          materials: [],
        },
        chapterId: 'ch_010',
        runId: 'run-final-1',
        deliveryMode,
        preservedFinalAudit,
      }),
    );
    const persistChainSnapshot = vi.fn();
    const persistDurableChainCheckpoint = vi.fn(async () => undefined);

    const decision = await runFinalEnhancedChapterHook({
      ctx: {
        runState: { setChainSnapshot: vi.fn() },
        nativeDialogue: { runNativeEnhancedGoal },
        runtime: { qualifyChapterLanding, landChapterCandidate },
      } as never,
      chapterOps: { persistChainSnapshot, persistDurableChainCheckpoint },
      chapterEnhanced: {
        prepareChapterEnhanced,
        chapterSegmentCandidate: vi.fn(),
        applyPublishedChapter,
        runDeterministicPostEnhancedLint: vi.fn(),
        finalizeFinalReviewCandidateSnapshot,
        chapterRevisionInputs: vi.fn(),
        chapterEnhancedConsumer: vi.fn(() => ({})),
      } as never,
      parentSessionId: 'sess-10',
      childSessionId: 'child-10',
      projectPath: '/tmp/proj-final',
      stage: 'final',
      snap,
      author: { sessionId: 'sess-10', originalRequestId: 'req-10' },
      accepted: ACCEPTED,
      workbenchState: 'execution',
      checkpointMode: { pauseStages: ['final'], escalateMode: 'ask' },
      signal: new AbortController().signal,
      requirement: 'ep-10',
      nowISO: '2026-12-30T00:00:00.000Z',
      originalCandidateArtifacts: {},
      preChainDirectTrigger: false,
      preChainDirectExecuted: false,
      routeRole: 'route-agent',
      operation: {
        assertNoNativeFailure: vi.fn(),
        checkpointOperation: vi.fn(async () => undefined),
      } as never,
      executeChapterSegment: vi.fn(),
    });

    expect(decision).toEqual({ action: 'pause' });
    // Must pass 'final-review-candidate' + preservedFinalAudit to prepareChapterEnhanced.
    expect(prepareChapterEnhanced).toHaveBeenCalledWith(
      snap,
      'sess-10',
      expect.anything(),
      expect.anything(),
      'ep-10',
      '2026-12-30T00:00:00.000Z',
      {},
      false,
      'final-review-candidate',
      { verdict: 'pass', summary: '完整', dimensions: [], reasons: [] },
    );
    expect(runNativeEnhancedGoal).toHaveBeenCalledTimes(1);
    expect(landChapterCandidate).not.toHaveBeenCalled();
    expect(snap.artifacts['draft.initial']).toMatchObject({
      title: '渡口起火·增强版',
      text: 'R18 增强后完整正文内容。',
    });
    expect(snap.artifacts['review.latest']).toMatchObject({ verdict: 'pass', summary: '完整' });
    expect(snap.artifacts['lint_report']).toBeDefined();
    expect(Object.hasOwn(snap.artifacts, 'chapter_accept')).toBe(false);
    expect(Object.hasOwn(snap.artifacts, 'native_enhanced_discussion_candidate')).toBe(false);
    expect(persistDurableChainCheckpoint).toHaveBeenCalledTimes(1);
  });

  it('keeps chapter_accept when an armed enhanced goal pauses mid-run under execution+final_review', async () => {
    const snap = makeSnapshot();
    const runNativeEnhancedGoal = vi.fn(async () => ({
      view: { completed: false, stage: 'resource-paused' },
    }));
    const prepareChapterEnhanced = vi.fn(async () => ({
      version: 1,
      input: {
        ref: { operation: {}, goalKey: 'chapter:test' },
        family: 'write',
        role: 'writer-draft',
        fields: [],
        materials: [],
      },
      chapterId: 'ch_010',
      runId: 'run-final-1',
      deliveryMode: 'final-review-candidate',
    }));

    const decision = await runFinalEnhancedChapterHook({
      ctx: {
        runState: { setChainSnapshot: vi.fn() },
        nativeDialogue: { runNativeEnhancedGoal },
        runtime: { qualifyChapterLanding: vi.fn(async () => true), landChapterCandidate: vi.fn() },
      } as never,
      chapterOps: {
        persistChainSnapshot: vi.fn(),
        persistDurableChainCheckpoint: vi.fn(async () => undefined),
      },
      chapterEnhanced: {
        prepareChapterEnhanced,
        chapterSegmentCandidate: vi.fn(),
        applyPublishedChapter,
        runDeterministicPostEnhancedLint: vi.fn(),
        chapterRevisionInputs: vi.fn(),
        chapterEnhancedConsumer: vi.fn(() => ({})),
      } as never,
      parentSessionId: 'sess-10',
      childSessionId: 'child-10',
      projectPath: '/tmp/proj-final',
      stage: 'final',
      snap,
      author: { sessionId: 'sess-10', originalRequestId: 'req-10' },
      accepted: ACCEPTED,
      workbenchState: 'execution',
      checkpointMode: { pauseStages: ['final'], escalateMode: 'ask' },
      signal: new AbortController().signal,
      requirement: 'ep-10',
      nowISO: '2026-12-30T00:00:00.000Z',
      originalCandidateArtifacts: {},
      preChainDirectTrigger: false,
      preChainDirectExecuted: false,
      routeRole: 'route-agent',
      operation: {
        assertNoNativeFailure: vi.fn(),
        checkpointOperation: vi.fn(async () => undefined),
      } as never,
      executeChapterSegment: vi.fn(),
    });

    expect(decision).toEqual({ action: 'pause' });
    expect(snap.artifacts.chapter_accept).toEqual(ACCEPTED);
  });

  it('clears chapter_accept and pauses without landing when unarmed under execution+final_review', async () => {
    const snap = makeSnapshot();
    const landChapterCandidate = vi.fn();
    const prepareChapterEnhanced = vi.fn(async () => undefined);
    const persistDurableChainCheckpoint = vi.fn(async () => undefined);

    const decision = await runFinalEnhancedChapterHook({
      ctx: {
        runState: { setChainSnapshot: vi.fn() },
        nativeDialogue: {},
        runtime: { qualifyChapterLanding: vi.fn(async () => true), landChapterCandidate },
      } as never,
      chapterOps: { persistChainSnapshot: vi.fn(), persistDurableChainCheckpoint },
      chapterEnhanced: {
        prepareChapterEnhanced,
        chapterSegmentCandidate: vi.fn(),
        applyPublishedChapter,
        runDeterministicPostEnhancedLint: vi.fn(),
        chapterRevisionInputs: vi.fn(),
        chapterEnhancedConsumer: vi.fn(),
      } as never,
      parentSessionId: 'sess-10',
      childSessionId: 'child-10',
      projectPath: '/tmp/proj-final',
      stage: 'final',
      snap,
      author: { sessionId: 'sess-10', originalRequestId: 'req-10' },
      accepted: ACCEPTED,
      workbenchState: 'execution',
      checkpointMode: { pauseStages: ['final'], escalateMode: 'ask' },
      signal: new AbortController().signal,
      requirement: 'ep-10',
      nowISO: '2026-12-30T00:00:00.000Z',
      originalCandidateArtifacts: {},
      preChainDirectTrigger: false,
      preChainDirectExecuted: false,
      routeRole: 'route-agent',
      operation: { assertNoNativeFailure: vi.fn(), checkpointOperation: vi.fn() } as never,
      executeChapterSegment: vi.fn(),
    });

    expect(decision).toEqual({ action: 'pause' });
    expect(Object.hasOwn(snap.artifacts, 'chapter_accept')).toBe(false);
    expect(landChapterCandidate).not.toHaveBeenCalled();
    expect(persistDurableChainCheckpoint).not.toHaveBeenCalled();
  });

  it('continues directly into landing when pauseStages does not include final', async () => {
    const snap = makeSnapshot();
    const qualifyChapterLanding = vi.fn(async () => true);
    const landChapterCandidate = vi.fn(async () => ({
      title: 'landed',
      output: 'ok',
      metadata: { type: 'workbench-chapter-landed', applied: true },
    }));
    const prepareChapterEnhanced = vi.fn(async () => undefined);
    const persistChainSnapshot = vi.fn();
    const persistDurableChainCheckpoint = vi.fn(async () => undefined);

    const decision = await runFinalEnhancedChapterHook({
      ctx: {
        runState: { setChainSnapshot: vi.fn() },
        nativeDialogue: {},
        runtime: { qualifyChapterLanding, landChapterCandidate },
      } as never,
      chapterOps: { persistChainSnapshot, persistDurableChainCheckpoint },
      chapterEnhanced: {
        prepareChapterEnhanced,
        chapterSegmentCandidate: vi.fn(),
        applyPublishedChapter,
        runDeterministicPostEnhancedLint: vi.fn(),
        chapterRevisionInputs: vi.fn(),
        chapterEnhancedConsumer: vi.fn(),
      } as never,
      parentSessionId: 'sess-10',
      childSessionId: 'child-10',
      projectPath: '/tmp/proj-final',
      stage: 'final',
      snap,
      author: { sessionId: 'sess-10', originalRequestId: 'req-10' },
      accepted: ACCEPTED,
      workbenchState: 'execution',
      checkpointMode: { pauseStages: [], escalateMode: 'ask' },
      signal: new AbortController().signal,
      requirement: 'ep-10',
      nowISO: '2026-12-30T00:00:00.000Z',
      originalCandidateArtifacts: {},
      preChainDirectTrigger: false,
      preChainDirectExecuted: false,
      routeRole: 'route-agent',
      operation: {
        assertNoNativeFailure: vi.fn(),
        checkpointOperation: vi.fn(),
      } as never,
      executeChapterSegment: vi.fn(),
    });

    expect(decision).toEqual({ action: 'continue' });
    expect(snap.artifacts.chapter_accept).toEqual(ACCEPTED);
    expect(qualifyChapterLanding).toHaveBeenCalledTimes(1);
    expect(landChapterCandidate).toHaveBeenCalledTimes(1);
  });
});
