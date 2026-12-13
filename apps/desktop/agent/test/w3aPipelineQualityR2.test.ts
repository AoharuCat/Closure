import { describe, expect, it, vi } from 'vitest';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot } from '../src/contracts/run';
import type { SessionState } from '../src/types';
import {
  CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS,
  CHAPTER_CHAIN_LOOPS,
  CHAPTER_CHAIN_NODE_IDS,
  createChapterChainNodes,
  createStandardChapterChainNodes,
  setDefaultChapterChainCompactMode,
} from '../src/nodes/chapter-chain';
import { createMultiReviewNode } from '../src/nodes/multi-review-node';
import { createRevisionOptimizerNode } from '../src/nodes/revision-optimizer-node';
import {
  verifyWholeChapterQualityReview,
  type QualityReviewArtifact,
} from '../src/nodes/anchorQualityReview';

function makeSession(): SessionState {
  return {
    id: 'sess_w3a_r2',
    agentName: 'chapter-chain',
    projectPath: '/tmp/w3a-r2-project',
    status: 'idle',
    messages: [],
    children: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_w3a_r2',
    status: 'running',
    currentNodeId: null,
    projectPath: '/tmp/w3a-r2-project',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('W3A R2 — Production Wiring: Standard Compact Chain & Multi-Review -> Revision-Optimizer Patch Flow', () => {
  it('createStandardChapterChainNodes defaults to 23-node chain aligned with resolveChapterChainCompactMode(), with explicit compactMode:true enabling 8-step compact chain + <=2 LLM post-write', async () => {
    const gen = vi.fn<GenerateFn>(async () => ({
      content: JSON.stringify({
        facts: ['林舟推门入阁'],
        promises: [],
        emotionDelta: '克制',
        storyTimeDeltaDays: 1,
        flashbackParagraphs: [],
        worldPatches: [],
        end: true,
      }),
      finishReason: 'stop',
    }));

    // Default aligns with resolveChapterChainCompactMode() -> false (23-node legacy chain)
    const defaultStd = createStandardChapterChainNodes(gen, undefined, makeSession());
    expect(defaultStd.compactMode).toBe(false);
    expect(defaultStd.chain.map((n) => n.id)).toEqual([...CHAPTER_CHAIN_NODE_IDS]);
    expect(defaultStd.loops).toEqual(CHAPTER_CHAIN_LOOPS);

    // Explicit compactMode: true enables 8-step compact chain + <=2 LLM post-write
    const std = createStandardChapterChainNodes(
      gen,
      undefined,
      makeSession(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { compactMode: true },
    );
    expect(std.compactMode).toBe(true);
    expect(std.postWriteMode).toBe('compact_budgeted');
    expect(std.chain.map((n) => n.id)).toEqual([...CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS]);
    expect(std.loops).toEqual(CHAPTER_CHAIN_LOOPS);

    // Run post-write-extract + post-write-settle directly from the compact chain
    const run = makeRun({
      'draft.initial': {
        title: '第七章',
        text: '林舟推门进入藏书阁。\n“别碰那卷竹简。”老掌柜说。',
      },
      chapter_brief_input: { episodeId: 'ep-7' },
    });
    const extractNode = std.chain.find((n) => n.id === 'post-write-extract')!;
    const settleNode = std.chain.find((n) => n.id === 'post-write-settle')!;
    const extractRes = await extractNode.node.run({ run, requirement: '写第七章' });
    run.artifacts[extractRes.stateKey] = extractRes.artifact;
    const settleRes = await settleNode.node.run({ run, requirement: '写第七章' });
    run.artifacts[settleRes.stateKey] = settleRes.artifact;
    expect(gen.mock.calls.length).toBeLessThanOrEqual(2);
    expect(settleRes.stateKey).toBe('compact_post_write_report');
    expect((settleRes.artifact as { ok?: boolean }).ok).toBe(true);

    // Runtime default toggle affects both createChapterChainNodes and createStandardChapterChainNodes while explicit compactMode:false overrides it
    try {
      setDefaultChapterChainCompactMode(true);
      const compactViaDefault = createChapterChainNodes(gen, undefined, makeSession());
      expect(compactViaDefault.map((n) => n.id)).toEqual([
        ...CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS,
      ]);
      const stdViaDefault = createStandardChapterChainNodes(gen, undefined, makeSession());
      expect(stdViaDefault.compactMode).toBe(true);
      expect(stdViaDefault.postWriteMode).toBe('compact_budgeted');
      expect(stdViaDefault.chain.map((n) => n.id)).toEqual([
        ...CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS,
      ]);
      const forcedLegacy = createChapterChainNodes(
        gen,
        undefined,
        makeSession(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { compactMode: false },
      );
      expect(forcedLegacy.map((n) => n.id)).toEqual([...CHAPTER_CHAIN_NODE_IDS]);
    } finally {
      setDefaultChapterChainCompactMode(null);
    }
  });

  it('multi-review-node anchors issues to their real target paragraph (not anchors[0]) and feeds anchor_quality_review_artifact into revision-optimizer-node applyQualityRevisionPatches & applySurgicalParagraphRewrites', async () => {
    const chapterText = [
      '第一段：林舟推开木门，檐角滴雨落进青石阶。',
      '第二段：“绝不后退一步。”苏婉按住剑柄，眼神没有动摇。',
      '第三段：空气仿佛凝固了，时间仿佛静止了，他眼中闪过一丝复杂的情绪。',
    ].join('\n');

    const reviewGen = vi.fn<GenerateFn>(async () => ({
      content: JSON.stringify({
        verdict: 'revise',
        summary: '第三段套话堆积，另含一条无据指控需被过滤。',
        dimensions: [
          {
            name: 'prose_craft',
            verdict: 'warn',
            findings: [
              {
                severity: 'warn',
                quote: '空气仿佛凝固了，时间仿佛静止了',
                location: '第三段',
                explanation: '原文「空气仿佛凝固了，时间仿佛静止了」陈旧套话过密',
                suggestion: '替换为具体动作细节',
              },
              {
                severity: 'warn',
                quote: '他忽然祭出九天玄雷劈开山峰',
                location: '未知段落',
                explanation: '原文「他忽然祭出九天玄雷劈开山峰」与场景风格冲突',
                suggestion: '删除',
              },
            ],
          },
        ],
        reasons: ['第三段套话过密'],
      }),
      finishReason: 'stop',
    }));

    const reviewNode = createMultiReviewNode({ generate: reviewGen });
    const run = makeRun({
      'draft.initial': { title: '雨夜木门', text: chapterText },
      chapter_brief: { goal: '推进雨夜对峙' },
      chapter_brief_input: { episodeId: 'ep-9' },
    });

    const reviewRes = await reviewNode.run({ run, requirement: '审校本章' });
    run.artifacts[reviewRes.stateKey] = reviewRes.artifact;

    // 1. Unified artifact key `anchor_quality_review_artifact` is populated & hash-verified!
    const anchorArtifact = run.artifacts['anchor_quality_review_artifact'] as
      | QualityReviewArtifact
      | undefined;
    expect(anchorArtifact).toBeDefined();
    expect(verifyWholeChapterQualityReview(anchorArtifact!, chapterText)).toBe(true);
    // Matched paragraph 3 (`p3`), NEVER hardcoded paragraph 1 (`p1` / `anchors[0]`)!
    expect(anchorArtifact!.issues).toHaveLength(1);
    expect(anchorArtifact!.issues[0]!.anchorId).toBe('p3');
    expect(anchorArtifact!.issues[0]!.paragraph).toBe(3);
    // Fabricated finding without grounding in chapterText is filtered out!
    expect(anchorArtifact!.filteredUnsupportedCount).toBe(1);

    // 2. Feed into revision-optimizer-node with Protected Quotes scoped `edits` -> applies live!
    const optGenProtected = vi.fn<GenerateFn>(async () => ({
      content: JSON.stringify({
        change: { summary: '删去第三段套话，改为具体动作', details: ['精简第三段'] },
        lockedItems: [{ field: '受保护对白', authority: 'hard', evidence: '绝不后退一步' }],
        rationale: { source: 'audit-finding', note: '按锚点修复第三段' },
        provenance: { rawUserInstruction: '修复第三段', compilerNote: 'anchor-patch' },
        edits: [{ spanId: 'p3.1', replacement: '第三段：炭盆里爆出一声轻响，林舟指节发白。' }],
      }),
      finishReason: 'stop',
    }));
    const optNode = createRevisionOptimizerNode({ generate: optGenProtected });
    const optRes = await optNode.run({ run, requirement: '改稿' });
    expect(optRes.stateKey).toBe('revision_intent');
    const planState = run.artifacts['revision_protected_quotes_plan'] as {
      frozenQuotesPlan: { allowedSpans: Array<{ id: string }> } | null;
      appliedPatchResult: {
        ok: boolean;
        mode: string;
        outputText: string;
        changedSpanIds?: string[];
      } | null;
    };
    expect(planState.frozenQuotesPlan).not.toBeNull();
    expect(planState.appliedPatchResult?.ok).toBe(true);
    expect(planState.appliedPatchResult?.mode).toBe('protected-quotes');
    expect(planState.appliedPatchResult?.outputText).toContain('“绝不后退一步。”');
    expect(planState.appliedPatchResult?.outputText).toContain('炭盆里爆出一声轻响');
    expect((run.artifacts['draft.revised'] as { text: string }).text).toBe(
      planState.appliedPatchResult?.outputText,
    );

    // 3. Feed into revision-optimizer-node with `[P#]` surgical `rewrites` -> splices P3 only!
    const runSurgical = makeRun({
      'draft.initial': { title: '雨夜木门', text: chapterText },
      'review.latest': reviewRes.artifact,
      lint_six_dim_slop: { flaggedParagraphIds: ['P3'] },
      chapter_brief: { goal: '推进雨夜对峙' },
      chapter_brief_input: { episodeId: 'ep-9' },
    });
    const optGenSurgical = vi.fn<GenerateFn>(async () => ({
      content: JSON.stringify({
        change: { summary: '局部重写 P3', details: ['重写 P3'] },
        lockedItems: [],
        rationale: { source: 'audit-finding', note: 'surgical-p3' },
        provenance: { rawUserInstruction: '局部改写 P3', compilerNote: 'surgical' },
        rewrites: [{ paragraphId: 'P3', text: '第三段：油灯火苗晃了晃，两人谁也没先开口。' }],
      }),
      finishReason: 'stop',
    }));
    const optNodeSurgical = createRevisionOptimizerNode({ generate: optGenSurgical });
    await optNodeSurgical.run({ run: runSurgical, requirement: '改稿' });
    const surgicalState = runSurgical.artifacts['revision_protected_quotes_plan'] as {
      appliedPatchResult: {
        ok: boolean;
        mode: string;
        appliedParagraphIds?: string[];
        outputText: string;
      } | null;
    };
    expect(surgicalState.appliedPatchResult?.ok).toBe(true);
    expect(surgicalState.appliedPatchResult?.mode).toBe('surgical-paragraph');
    expect(surgicalState.appliedPatchResult?.appliedParagraphIds).toEqual(['P3']);
    expect(surgicalState.appliedPatchResult?.outputText).toContain('第一段：林舟推开木门');
    expect(surgicalState.appliedPatchResult?.outputText).toContain('第二段：“绝不后退一步。”');
    expect(surgicalState.appliedPatchResult?.outputText).toContain('油灯火苗晃了晃');
  });
});
