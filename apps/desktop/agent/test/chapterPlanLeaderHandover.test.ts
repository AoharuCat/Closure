import { describe, expect, it, vi } from 'vitest';
import type { RunSnapshotSummary } from '../src/contracts/run';
import { executeChapterChainAndDecide } from '../src/tool/writeChapter/workflowChainExecution';
import {
  PLAN_ESCALATION_OVERRIDE_CANDIDATE_INDEX,
  PLAN_ESCALATION_OVERRIDE_HEADLINE,
} from '../src/tool/writeChapter/workflowContentDecision';
import { settleChapterPostWrite } from '../src/tool/writeChapter/workflowPostWriteSettle';
import { CHAIN_RUN_SENTINEL_NODE_ID, type ChainStreamEvent, type ToolContext } from '../src/types';

describe('single authoritative plan-escalation gate (Leader handover vs EscalateAdjudicationCard)', () => {
  const planEscalateSummary: RunSnapshotSummary = {
    runId: 'run-plan-dup-1',
    status: 'paused',
    escalatePause: true,
    errors: [],
    planEscalate: {
      verdict: 'escalate',
      loopLabel: 'plan',
      summary: '规划审核发现两处冲突',
      findings: [
        {
          dimension: 'info-gap-control',
          severity: 'hard',
          grounding: 'plotPoints[1]',
          note: '提前暴露核心秘密',
        },
      ],
    },
  };

  it('supersedes stale escalatePause on Leader handover (Option 0 / Option 1) so EscalateAdjudicationCard never double-pops', async () => {
    for (const choice of [
      { index: 0, text: '按审阅意见修正规划并继续写' },
      { index: 1, text: '先讨论规划冲突，暂不开写' },
    ]) {
      const cancelChapterOperation = vi.fn(async () => {});
      const clearChainSnapshot = vi.fn(() => true);
      const emittedEvents: ChainStreamEvent[] = [];
      const ctx: ToolContext = {
        sessionId: 'sess-dup-1',
        projectPath: '/tmp/dup-test',
        abort: new AbortController().signal,
        emitChainEvent: (e) => emittedEvents.push(e),
        questionChannel: {
          register: vi.fn(async () => ({ kind: 'candidate' as const, ...choice })),
        },
        skillExecutor: {
          runChapterChain: vi.fn(async () => planEscalateSummary),
          cancelChapterOperation,
          clearChainSnapshot,
          getChainSnapshot: () => undefined,
        } as never,
      };
      const outcome = await executeChapterChainAndDecide({
        params: { episodeId: 'ep-1', chapterId: 'ch_001' } as never,
        ctx,
        project: { episode_outlines: [], novelChapters: [] } as never,
        initialArtifacts: {},
        gateState: { executionLanding: true, landingTarget: 'ch_001', advisoryWarnings: [] },
        control: () => ({}),
      });

      expect(outcome.escalateSupersededByLeaderHandover).toBe(true);
      expect(outcome.isEscalatePause).toBe(false);
      expect(cancelChapterOperation).toHaveBeenCalledWith(
        'sess-dup-1',
        '/tmp/dup-test',
        'run-plan-dup-1',
      );
      expect(clearChainSnapshot).toHaveBeenCalledWith('sess-dup-1');
      expect(emittedEvents).toContainEqual({
        type: 'chain-node-done',
        data: { nodeId: CHAIN_RUN_SENTINEL_NODE_ID, status: 'aborted' },
      });

      const settled = await settleChapterPostWrite({
        params: { episodeId: 'ep-1', chapterId: 'ch_001' } as never,
        ctx,
        author: undefined,
        preparedSession: {
          project: { asset_cards: [] },
          initialArtifacts: {},
          directorPermissionMode: 'execution',
          directorAutoApplyFlag: true,
          directorResult: null,
          pendingSceneGraphPatch: null,
          pendingPromisePatch: null,
          degradedWithoutSceneGraph: false,
        } as never,
        gateState: { executionLanding: true, advisoryWarnings: [] },
        execution: outcome,
      });
      expect(settled.metadata?.escalateSupersededByLeaderHandover).toBe(true);
      expect(settled.metadata?.findings).toBeUndefined();
      expect(settled.metadata?.readonly).toBeUndefined();
      expect(settled.output).toContain('规划审阅暂停已交回主控');
      expect(settled.output).not.toContain('内容问题与原生检查点已保留');
    }
  });

  it('does NOT falsely supersede or cancel checkpoint when Option 2 override hits resume cap', async () => {
    const cancelChapterOperation = vi.fn(async () => {});
    const clearChainSnapshot = vi.fn(() => true);
    const ctx: ToolContext = {
      sessionId: 'sess-cap-exhausted',
      projectPath: '/tmp/cap-test',
      abort: new AbortController().signal,
      questionChannel: {
        register: vi.fn(async () => ({
          kind: 'candidate' as const,
          index: PLAN_ESCALATION_OVERRIDE_CANDIDATE_INDEX,
          text: PLAN_ESCALATION_OVERRIDE_HEADLINE,
        })),
      },
      nativeTurnReference: { sessionId: 'sess-cap-exhausted', originalRequestId: 'req-cap' },
      skillExecutor: {
        runChapterChain: vi.fn(async () => planEscalateSummary),
        qualifyChapterLanding: vi.fn(async () => true),
        cancelChapterOperation,
        clearChainSnapshot,
        getChainSnapshot: () => undefined,
      } as never,
    };
    const outcome = await executeChapterChainAndDecide({
      params: { episodeId: 'ep-1', chapterId: 'ch_001' } as never,
      ctx,
      project: { episode_outlines: [], novelChapters: [] } as never,
      initialArtifacts: {},
      gateState: { executionLanding: true, landingTarget: 'ch_001', advisoryWarnings: [] },
      control: () => ({}),
    });
    expect(outcome.escalateSupersededByLeaderHandover).toBeUndefined();
    expect(outcome.isEscalatePause).toBe(true);
    expect(cancelChapterOperation).not.toHaveBeenCalled();
    expect(clearChainSnapshot).not.toHaveBeenCalled();
  });

  it('preserves native EscalateAdjudicationCard findings when questionChannel is absent (single gate)', async () => {
    const ctx: ToolContext = {
      sessionId: 'sess-card-only',
      projectPath: '/tmp/card-only',
      abort: new AbortController().signal,
      skillExecutor: {
        runChapterChain: vi.fn(async () => planEscalateSummary),
        getChainSnapshot: () => undefined,
      } as never,
    };
    const outcome = await executeChapterChainAndDecide({
      params: { episodeId: 'ep-1', chapterId: 'ch_001' } as never,
      ctx,
      project: { episode_outlines: [], novelChapters: [] } as never,
      initialArtifacts: {},
      gateState: { executionLanding: false, landingTarget: 'ch_001', advisoryWarnings: [] },
      control: () => ({}),
    });
    expect(outcome.escalateSupersededByLeaderHandover).toBeUndefined();
    expect(outcome.isEscalatePause).toBe(true);
    const settled = await settleChapterPostWrite({
      params: { episodeId: 'ep-1', chapterId: 'ch_001' } as never,
      ctx,
      author: undefined,
      preparedSession: {
        project: { asset_cards: [] },
        initialArtifacts: {},
        directorPermissionMode: 'suggest',
        directorAutoApplyFlag: false,
        directorResult: null,
        pendingSceneGraphPatch: null,
        pendingPromisePatch: null,
        degradedWithoutSceneGraph: false,
      } as never,
      gateState: { executionLanding: false, advisoryWarnings: [] },
      execution: outcome,
    });
    expect(settled.metadata?.findings).toMatchObject({ source: 'plan-review', route: 'escalate' });
  });
});
