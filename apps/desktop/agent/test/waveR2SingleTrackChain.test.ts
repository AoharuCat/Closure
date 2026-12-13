import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { closeDb } from '../src/agent/persistence';
import { rmBestEffort } from './rmBestEffort';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot } from '../src/contracts/run';
import type { SessionState } from '../src/types';
import type { WriteWorldStateRequest } from '@closure/shared-contracts';
import {
  CHAPTER_CHAIN_BACKBONE_NODE_IDS,
  CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS,
  CHAPTER_CHAIN_LOOPS,
  CHAPTER_CHAIN_NODE_IDS,
  buildExtractionSegment,
  createChapterChainNodes,
  createStandardChapterChainNodes,
  resolveChapterChainCompactMode,
  resolveChapterChainNodeRoles,
  resolveChapterChainPostWriteMode,
  setDefaultChapterChainCompactMode,
  setDefaultChapterChainPostWriteMode,
} from '../src/nodes/chapter-chain';
import * as compactModule from '../src/nodes/compactChapterChain';
import { runChain, summarizeRunSnapshot } from '../src/runtime/chainRunner';
import { RunStateStore } from '../src/runtime/runState';
import { registry } from '../src/tool/registry';
import { prepareChapterChainSession, writeChapterTool } from '../src/tool/write-chapter';
import {
  createFiniteChapterWorkflowFixture,
  finiteWriterPrelude,
} from './finiteChapterWorkflowFixture';

function makeSession(projectPath = '/tmp/wr2-single-track'): SessionState {
  return {
    id: 'sess-wr2',
    agentName: 'chapter-chain',
    projectPath,
    permissionMode: 'execution',
    status: 'idle',
    messages: [],
    children: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeRun(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-wr2-test',
    status: 'running',
    currentNodeId: null,
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('Single-Track Chapter Chain + postWriteMode (full_5axis | compact_budgeted)', () => {
  it('shares identical 9-node backbone, checkpoint stages, and CHAPTER_CHAIN_LOOPS across full_5axis, compact_budgeted, compactMode:true, and env toggle', () => {
    const prevEnv = process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
    const gen = vi.fn<GenerateFn>(async () => ({ content: '{}', finishReason: 'stop' }));
    try {
      delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
      setDefaultChapterChainPostWriteMode(null);

      // Dismantled parallel wrappers must no longer exist on compactChapterChain.
      expect('composeCompactBriefPlanNode' in compactModule).toBe(false);
      expect('composeCompactDraftWriteNode' in compactModule).toBe(false);
      expect('composeCompactQualityReviewNode' in compactModule).toBe(false);

      const full = createStandardChapterChainNodes(gen, undefined, makeSession());
      const explicitFull = createStandardChapterChainNodes(
        gen,
        undefined,
        makeSession(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { postWriteMode: 'full_5axis', compactMode: true },
      );
      const compactByPostWrite = createStandardChapterChainNodes(
        gen,
        undefined,
        makeSession(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { postWriteMode: 'compact_budgeted' },
      );
      const compactByLegacyFlag = createStandardChapterChainNodes(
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

      process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = '1';
      const compactByEnv = createStandardChapterChainNodes(gen, undefined, makeSession());

      expect(full.postWriteMode).toBe('full_5axis');
      expect(full.compactMode).toBe(false);
      expect(explicitFull.postWriteMode).toBe('full_5axis');
      expect(explicitFull.compactMode).toBe(false);

      for (const variant of [compactByPostWrite, compactByLegacyFlag, compactByEnv]) {
        expect(variant.postWriteMode).toBe('compact_budgeted');
        expect(variant.compactMode).toBe(true);
        expect(variant.chain.map((n) => n.id)).toEqual([
          ...CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS,
        ]);
        expect(variant.loops).toEqual(CHAPTER_CHAIN_LOOPS);
        expect(variant.roles).toEqual({
          briefPlan: 'brief-compiler-node',
          draftWriter: 'draft-writer-agent',
          revisionGuard: 'revision-guard-agent',
          qualityReview: 'multi-review-agent',
          route: 'route-agent',
          worldMerge: 'post-write-settle',
        });
      }

      // First 9 nodes (backbone) + checkpoint stages must match 100% identically across modes.
      const fullBackbone = full.chain.slice(0, CHAPTER_CHAIN_BACKBONE_NODE_IDS.length);
      const compactBackbone = compactByPostWrite.chain.slice(
        0,
        CHAPTER_CHAIN_BACKBONE_NODE_IDS.length,
      );
      expect(fullBackbone.map((n) => n.id)).toEqual([...CHAPTER_CHAIN_BACKBONE_NODE_IDS]);
      expect(compactBackbone.map((n) => n.id)).toEqual([...CHAPTER_CHAIN_BACKBONE_NODE_IDS]);
      expect(compactBackbone.map((n) => n.checkpointStage)).toEqual(
        fullBackbone.map((n) => n.checkpointStage),
      );

      // Tail E-segment diverges cleanly: full 5-axis (14 nodes) vs compact budgeted (2 nodes).
      expect(full.chain.map((n) => n.id)).toEqual([...CHAPTER_CHAIN_NODE_IDS]);
      expect(full.chain.slice(CHAPTER_CHAIN_BACKBONE_NODE_IDS.length)).toHaveLength(14);
      expect(
        compactByPostWrite.chain.slice(CHAPTER_CHAIN_BACKBONE_NODE_IDS.length).map((n) => n.id),
      ).toEqual(['post-write-extract', 'post-write-settle']);

      // Precedence & resolver checks.
      expect(resolveChapterChainPostWriteMode({ postWriteMode: 'full_5axis' })).toBe('full_5axis');
      expect(resolveChapterChainCompactMode({ postWriteMode: 'full_5axis' })).toBe(false);
      expect(resolveChapterChainNodeRoles('compact_budgeted').worldMerge).toBe('post-write-settle');
      expect(resolveChapterChainNodeRoles('full_5axis').worldMerge).toBe('world-merge-node');
    } finally {
      setDefaultChapterChainCompactMode(null);
      if (prevEnv === undefined) delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
      else process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = prevEnv;
    }
  });

  it('compact_budgeted planning loop triggers real escalate-pause on redline verdict and loop cap exhaustion instead of swallowing it', async () => {
    // Case A: Real brief-compiler-node + real brief-reviewer-node returns verdict='escalate'.
    let writerCalled = false;
    const escalateGen = vi.fn<GenerateFn>(async () => ({
      content: JSON.stringify({
        verdict: 'escalate',
        summary: '时间线与既定设定冲突，无法自动修正',
        findings: [
          {
            dimension: 'red-line',
            severity: 'hard',
            grounding: 'settings_context: 林舟仍在江南，尚未入京',
            note: '主角在本章开始前尚未抵达京城，需由作者裁决是否调整场景地点',
          },
        ],
      }),
      finishReason: 'stop',
    }));
    const stdEscalate = createStandardChapterChainNodes(
      escalateGen,
      undefined,
      makeSession(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { postWriteMode: 'compact_budgeted' },
    );
    const chainEscalate = stdEscalate.chain.map((def) =>
      def.id === 'draft-writer-agent'
        ? {
            ...def,
            node: {
              ...def.node,
              async run() {
                writerCalled = true;
                return { stateKey: 'draft.initial', artifact: { title: 'x', text: 'y' } };
              },
            },
          }
        : def,
    );

    const snapEscalate = await runChain(
      {
        chain: chainEscalate,
        loops: stdEscalate.loops,
        requirement: 'ep-01',
        initialArtifacts: {
          chapter_brief_input: { episodeId: 'ep-01', brief: { goal: '潜入密室', tone: '悬疑' } },
          scene_graph: { nodes: [{ id: 'sc-1', episodeId: 'ep-01', storyTime: 5 }] },
          episode_outlines: [{ id: 'ep-01', index: 0, title: '第一章' }],
          settings_context: '林舟仍在江南，尚未入京。',
        },
      },
      {
        signal: new AbortController().signal,
        sessionContext: { projectPath: '/tmp/wr2-single-track', sessionId: 'sess-wr2' },
      },
    );

    expect(snapEscalate.status).toBe('paused');
    expect(snapEscalate.escalatePause).toBe(true);
    expect(snapEscalate.currentNodeId).toBe('brief-reviewer-node');
    expect(writerCalled).toBe(false);
    const escalateSummary = summarizeRunSnapshot(snapEscalate);
    expect(escalateSummary.escalatePause).toBe(true);
    expect(escalateSummary.planEscalate?.verdict).toBe('escalate');
    expect(escalateSummary.planEscalate?.loopLabel).toBe('plan');
    expect(escalateSummary.planEscalate?.findings.length).toBeGreaterThan(0);

    // Case B: Persistent hard 'revise' with distinct constraintPatches exhausts planning loop cap=2 and forces escalate-pause.
    let reviewerCalls = 0;
    const capGen = vi.fn<GenerateFn>(async () => {
      reviewerCalls += 1;
      return {
        content: JSON.stringify({
          verdict: 'revise',
          summary: `第 ${reviewerCalls} 轮规划仍缺硬约束`,
          findings: [
            {
              dimension: 'red-line',
              severity: 'hard',
              grounding: 'chapterBrief.goal: 破局',
              note: `第 ${reviewerCalls} 次审校发现硬矛盾，需补齐伏笔承接`,
              mustHideAdditions: [`禁泄露线索-${reviewerCalls}`],
              constraintPatches: [`补齐硬约束-${reviewerCalls}`],
            },
          ],
        }),
        finishReason: 'stop',
      };
    });
    const stdCap = createStandardChapterChainNodes(
      capGen,
      undefined,
      makeSession(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { postWriteMode: 'compact_budgeted' },
    );
    const snapCap = await runChain(
      {
        chain: stdCap.chain,
        loops: stdCap.loops,
        requirement: 'ep-02',
        initialArtifacts: {
          chapter_brief_input: { episodeId: 'ep-02', brief: { goal: '破局', tone: '紧张' } },
          scene_graph: { nodes: [{ id: 'sc-2', episodeId: 'ep-02', storyTime: 6 }] },
          episode_outlines: [{ id: 'ep-02', index: 1, title: '第二章' }],
          settings_context: '基础设定',
        },
      },
      {
        signal: new AbortController().signal,
        sessionContext: { projectPath: '/tmp/wr2-single-track', sessionId: 'sess-wr2' },
      },
    );
    expect(reviewerCalls).toBe(3); // initial pass + 2 loop retries = cap 2 exhausted
    expect(snapCap.status).toBe('paused');
    expect(snapCap.escalatePause).toBe(true);
    expect(snapCap.currentNodeId).toBe('brief-reviewer-node');
    expect(summarizeRunSnapshot(snapCap).planEscalate?.loopLabel).toBe('plan');
  });

  it('routes postWriteMode=compact_budgeted through postWriteCompactPipeline (<=2 LLM, epistemicMeta admission gate, postWriteEvolutionSettle, budget gate) vs full_5axis 14-node E segment', async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-wr2-postwrite-'));
    try {
      const capturedWrites: WriteWorldStateRequest[] = [];
      const capturedThinking: unknown[] = [];
      const compactGen = vi.fn<GenerateFn>(async (_msgs, system, _tools, _sig, opts) => {
        capturedThinking.push(opts?.thinking);
        if (system.includes('必成通道 #1')) {
          return {
            content: JSON.stringify({
              storyTime: 12,
              title: '第十二章 夜探档案库',
              synopsis: '沈砚亲眼翻出密档并发现异常印记。',
              worldPatches: [
                {
                  axis: 'cognitive',
                  subjectId: 'char:shen',
                  path: '/known_facts/secret_ledger',
                  op: 'replace',
                  value: '密档记录了私盐路线',
                  summary: '沈砚亲手翻阅密档得知私盐路线',
                  paragraphTag: 'P1',
                  evidenceSceneId: 'sc-12',
                  epistemicMeta: {
                    acquisitionTier: 'ACTOR',
                    targetFactKey: 'secret_ledger',
                  },
                },
                {
                  axis: 'cognitive',
                  subjectId: 'char:lin',
                  path: '/known_facts/unfounded_mindread',
                  op: 'replace',
                  value: '无前提猜出幕后主使',
                  summary: '无任何在场或线索依据的推理',
                  paragraphTag: 'P1',
                  evidenceSceneId: 'sc-12',
                  epistemicMeta: {
                    acquisitionTier: 'INFERRED',
                    basisFactIds: ['fact_does_not_exist'],
                    targetFactKey: 'unfounded_mindread',
                  },
                },
              ],
              foreshadowDeltas: [],
              timelineEvents: [
                { what: '夜探档案库', storyTimeDeltaDays: 1, paragraphTag: 'P1' },
                {
                  what: '十年前旧案回忆',
                  storyTimeDeltaDays: 100,
                  paragraphTag: 'P2',
                  isFlashback: true,
                },
              ],
              emotionDelta: null,
              end: true,
            }),
            finishReason: 'stop',
          };
        }
        return {
          content: JSON.stringify({
            entityCandidates: [{ name: '密档库', type: 'location', summary: '大理寺地下密库' }],
            relationshipChanges: [],
            end: true,
          }),
          finishReason: 'stop',
        };
      });

      const compactNodes = buildExtractionSegment({
        llmDeps: { generate: compactGen },
        writeWorldEvents: async (req) => {
          capturedWrites.push(req);
        },
        projectPath: projectDir,
        sessionId: 'sess-wr2',
        postWriteMode: 'compact_budgeted',
        postWriteBudgetPolicy: { mode: 'auto-with-budget' },
      });
      expect(compactNodes.map((n) => n.id)).toEqual(['post-write-extract', 'post-write-settle']);

      const run = makeRun(projectDir, {
        'draft.initial': {
          title: '第十二章 夜探档案库',
          chapterId: 'ch-12',
          text: [
            '沈砚推开密库铁门，亲手翻开私盐密档，逐页记下暗桩路线。',
            '十年前那场大火曾吞没整个码头，往事如烟在脑海中浮现。',
          ].join('\n'),
        },
        chapter_brief_input: { episodeId: 'ep-12' },
        scene_graph: {
          nodes: [
            {
              id: 'sc-12',
              episodeId: 'ep-12',
              storyTime: 10,
              participants: ['card_shen'],
            },
          ],
        },
        asset_cards: [
          {
            id: 'card_shen',
            type: 'character',
            name: '沈砚',
            entityIdentity: { subjectId: 'char:shen', aliases: [] },
          },
          {
            id: 'card_lin',
            type: 'character',
            name: '林彻',
            entityIdentity: { subjectId: 'char:lin', aliases: [] },
          },
        ],
      });

      const extractRes = await compactNodes[0]!.node.run({ run, requirement: 'ep-12' });
      run.artifacts[extractRes.stateKey] = extractRes.artifact;
      const settleRes = await compactNodes[1]!.node.run({ run, requirement: 'ep-12' });
      run.artifacts[settleRes.stateKey] = settleRes.artifact;

      // <= 2 LLM calls, thinking off, flashback isolated (storyTime 10 + 1 = 11, NOT +100).
      expect(compactGen.mock.calls.length).toBeLessThanOrEqual(2);
      expect(capturedThinking.every((t) => (t as { level?: string })?.level === 'off')).toBe(true);
      expect(capturedWrites).toHaveLength(1);
      expect(capturedWrites[0]!.slice.storyTime).toBe(11);
      // ACTOR cognitive patch passes WITH epistemicMeta intact; ungrounded INFERRED patch is gated out.
      expect(capturedWrites[0]!.patches).toHaveLength(1);
      expect(capturedWrites[0]!.patches[0]!.subjectId).toBe('char:shen');
      expect(capturedWrites[0]!.patches[0]!.epistemicMeta?.acquisitionTier).toBe('ACTOR');
      expect(
        (run.artifacts['world_state.events'] as { epistemicGateAudit?: { rejectedCount?: number } })
          .epistemicGateAudit?.rejectedCount,
      ).toBeGreaterThanOrEqual(1);
      // postWriteEvolutionSettle ran and recorded its artifact.
      expect(run.artifacts['post_write_evolution_settle']).toBeDefined();
      expect((settleRes.artifact as { ok?: boolean }).ok).toBe(true);

      // Budget gate mode='off' uses 0 LLM calls.
      const zeroGen = vi.fn<GenerateFn>(async () => {
        throw new Error('off budget mode must not call LLM');
      });
      const offNodes = buildExtractionSegment({
        llmDeps: { generate: zeroGen },
        writeWorldEvents: async () => {},
        projectPath: projectDir,
        postWriteMode: 'compact_budgeted',
        postWriteBudgetPolicy: { mode: 'off' },
      });
      const offRun = makeRun(projectDir, {
        'draft.initial': { title: '第十三章', text: '林舟合上书卷。' },
        chapter_brief_input: { episodeId: 'ep-13' },
      });
      const offExt = await offNodes[0]!.node.run({ run: offRun, requirement: 'ep-13' });
      expect((offExt.artifact as { llmCallsUsed?: number }).llmCallsUsed).toBe(0);
      expect(zeroGen).not.toHaveBeenCalled();

      // full_5axis E segment still returns the full 14-node 5-axis pipeline.
      const fullNodes = buildExtractionSegment({
        llmDeps: { generate: compactGen },
        writeWorldEvents: async () => {},
        projectPath: projectDir,
        postWriteMode: 'full_5axis',
      });
      expect(fullNodes).toHaveLength(14);
      expect(fullNodes.slice(0, 5).map((n) => n.id)).toEqual([
        'world-extractor-physical',
        'world-extractor-cognitive',
        'world-extractor-emotional',
        'world-extractor-relational',
        'world-extractor-factional',
      ]);
      expect(fullNodes.map((n) => n.id)).not.toContain('post-write-extract');
      expect(fullNodes.map((n) => n.id)).not.toContain('post-write-settle');
    } finally {
      rmBestEffort(projectDir);
    }
  });

  it('threads postWriteMode through writeChapterTool schema, prepareChapterChainSession, and chapterChainRuntime (preserving mode across resume without changing default full_5axis)', async () => {
    // 1) writeChapterTool parameter validation accepts postWriteMode and defaults to undefined.
    expect(writeChapterTool.parameters.safeParse({ episodeId: 'ep-1' }).success).toBe(true);
    expect(
      writeChapterTool.parameters.safeParse({
        episodeId: 'ep-1',
        postWriteMode: 'compact_budgeted',
      }).success,
    ).toBe(true);
    expect(
      writeChapterTool.parameters.safeParse({
        episodeId: 'ep-1',
        postWriteMode: 'full_5axis',
      }).success,
    ).toBe(true);
    expect(
      writeChapterTool.parameters.safeParse({
        episodeId: 'ep-1',
        postWriteMode: 'invalid_mode',
      }).success,
    ).toBe(false);

    // 2) prepareChapterChainSession seeds post_write_mode artifact only when explicitly passed.
    const projDir = mkdtempSync(path.join(os.tmpdir(), 'closure-wr2-runtime-'));
    const runState = new RunStateStore();
    const generate = vi.fn<GenerateFn>(async (msgs, sys) => {
      const s = sys ?? '';
      const prelude = finiteWriterPrelude(msgs, s);
      if (prelude) return prelude;
      if (s.includes('必成通道 #1')) {
        return {
          content: JSON.stringify({
            storyTime: 10,
            title: '第一章 单主干验证',
            synopsis: '测试摘要',
            worldPatches: [],
            foreshadowDeltas: [],
            timelineEvents: [],
            emotionDelta: null,
            end: true,
          }),
          finishReason: 'stop',
        };
      }
      if (s.includes('可选并行通道 #2')) {
        return {
          content: JSON.stringify({ entityCandidates: [], relationshipChanges: [], end: true }),
          finishReason: 'stop',
        };
      }
      if (s.includes('路由判决')) {
        return {
          content: JSON.stringify({ decision: 'accept_as_truth', reason: 'ok' }),
          finishReason: 'stop',
        };
      }
      if (s.includes('Reader-Audit') || s.includes('多维度') || s.includes('审核')) {
        return {
          content: JSON.stringify({ verdict: 'pass', summary: 'ok', dimensions: [], reasons: [] }),
          finishReason: 'stop',
        };
      }
      return {
        content: JSON.stringify({
          title: '第一章 单主干验证',
          text: '林舟推开木门，夜雨打湿青石阶。',
          wordCount: 15,
          chapterId: 'ep-wr2',
        }),
        finishReason: 'stop',
      };
    });
    const fixture = createFiniteChapterWorkflowFixture({
      projectPath: projDir,
      generate,
      runState,
    });
    const prevWorldTool = registry.get('write_world_events');
    try {
      mkdirSync(path.join(projDir, 'chapters'), { recursive: true });
      writeFileSync(
        path.join(projDir, 'project.yaml'),
        [
          'version: "1"',
          'title: "WR2 测试书"',
          'novel:',
          '  chapters: []',
          'episode_outlines:',
          '  - id: "ep-wr2"',
          '    index: 0',
          '    title: "第一章 单主干验证"',
          '    summary: "测试单主干"',
          'scene_graph:',
          '  nodes:',
          '    - id: "sc-wr2"',
          '      episodeId: "ep-wr2"',
          '      storyTime: 10',
          '      title: "雨夜开门"',
        ].join('\n'),
        'utf8',
      );
      const preparedDefault = await prepareChapterChainSession({
        projectPath: projDir,
        sessionId: 'sess-prep-1',
        episodeId: 'ep-wr2',
        runDirector: false,
      });
      expect(preparedDefault?.initialArtifacts['post_write_mode']).toBeUndefined();

      const preparedCompact = await prepareChapterChainSession({
        projectPath: projDir,
        sessionId: 'sess-prep-2',
        episodeId: 'ep-wr2',
        postWriteMode: 'compact_budgeted',
        runDirector: false,
      });
      expect(preparedCompact?.initialArtifacts['post_write_mode']).toBe('compact_budgeted');

      // 3) Real chapterChainRuntime run with postWriteMode='compact_budgeted' pauses at final,
      // then resumes WITHOUT re-specifying postWriteMode and still finishes on post-write-extract/post-write-settle!
      const rt = fixture.runtime;
      const initialArtifacts = {
        scene_graph: { nodes: [{ id: 'sc-wr2', episodeId: 'ep-wr2', storyTime: 10 }] },
        episode_outlines: [{ id: 'ep-wr2', index: 0, title: '第一章 单主干验证' }],
        chapter_brief_input: { episodeId: 'ep-wr2', brief: { goal: '开门', tone: '克制' } },
        settings_context: 'PREFIX_SETTINGS_TEXT',
        promise_registry: { promises: [], beats: [], version: 0 },
      };
      const sess = rt.createSession({
        agentName: 'creative-director',
        projectPath: projDir,
        mode: 'execution',
      });
      await fixture.admit(sess.id, initialArtifacts);

      const pausedDone: string[] = [];
      const paused = await rt.runChapterChain(sess.id, initialArtifacts, {
        requirement: 'ep-wr2',
        postWriteMode: 'compact_budgeted',
        mode: { pauseStages: ['final'], escalateMode: 'ask' },
        emitChainEvent: (ev) => {
          if (ev.type === 'chain-node-done' && ev.data.status === 'done') {
            pausedDone.push(ev.data.nodeId);
          }
        },
      });
      expect(paused.status).toBe('paused');
      expect(paused.pausedStage).toBe('final');
      expect(pausedDone).toEqual([...CHAPTER_CHAIN_BACKBONE_NODE_IDS]);
      expect(runState.getChainSnapshot(sess.id)?.artifacts['post_write_mode']).toBe(
        'compact_budgeted',
      );

      await rt.claimChapterSnapshotForResume(sess.id, projDir, paused.runId!);
      const resumedDone: string[] = [];
      const completed = await rt.runChapterChain(
        sess.id,
        {},
        {
          requirement: 'ep-wr2',
          resume: { fromSnapshot: true },
          mode: { pauseStages: [], escalateMode: 'ask' },
          emitChainEvent: (ev) => {
            if (ev.type === 'chain-node-done' && ev.data.status === 'done') {
              resumedDone.push(ev.data.nodeId);
            }
          },
        },
      );
      expect(completed.status).toBe('completed');
      expect(resumedDone).toContain('post-write-extract');
      expect(resumedDone).toContain('post-write-settle');
      expect(resumedDone).not.toContain('world-extractor-physical');
    } finally {
      if (prevWorldTool) registry.register(prevWorldTool);
      fixture.dispose();
      closeDb(projDir);
      rmBestEffort(projDir);
    }
  });

  it('persists both post_write_mode (including env/default origin) and post_write_budget_policy across pause/resume without silently escalating suggest to auto-with-budget', async () => {
    const prevEnv = process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
    const projDir = mkdtempSync(path.join(os.tmpdir(), 'closure-wr2-resume-policy-'));
    const runState = new RunStateStore();
    const generate = vi.fn<GenerateFn>(async (msgs, sys) => {
      const s = sys ?? '';
      const prelude = finiteWriterPrelude(msgs, s);
      if (prelude) return prelude;
      if (s.includes('必成通道 #1')) {
        return {
          content: JSON.stringify({
            storyTime: 10,
            title: '第一章 预算闸恢复验证',
            synopsis: '测试预算闸恢复保真',
            worldPatches: [
              {
                axis: 'physical',
                subjectId: 'char:lin',
                path: '/location',
                op: 'replace',
                value: '藏书阁',
                summary: '林舟进入藏书阁',
                paragraphTag: 'P1',
              },
            ],
            foreshadowDeltas: [],
            timelineEvents: [],
            emotionDelta: null,
            end: true,
          }),
          finishReason: 'stop',
        };
      }
      if (s.includes('可选并行通道 #2')) {
        return {
          content: JSON.stringify({ entityCandidates: [], relationshipChanges: [], end: true }),
          finishReason: 'stop',
        };
      }
      if (s.includes('路由判决')) {
        return {
          content: JSON.stringify({ decision: 'accept_as_truth', reason: 'ok' }),
          finishReason: 'stop',
        };
      }
      if (s.includes('Reader-Audit') || s.includes('多维度') || s.includes('审核')) {
        return {
          content: JSON.stringify({ verdict: 'pass', summary: 'ok', dimensions: [], reasons: [] }),
          finishReason: 'stop',
        };
      }
      return {
        content: JSON.stringify({
          title: '第一章 预算闸恢复验证',
          text: '林舟踏入藏书阁。',
          wordCount: 8,
          chapterId: 'ep-budget',
        }),
        finishReason: 'stop',
      };
    });
    const fixture = createFiniteChapterWorkflowFixture({
      projectPath: projDir,
      generate,
      runState,
    });
    const worldWriteSpy = vi.fn(async () => ({
      title: 'write_world_events',
      output: 'ok',
      metadata: { ok: true, published: true },
    }));
    const origGet = registry.get.bind(registry);
    const getSpy = vi.spyOn(registry, 'get').mockImplementation((id) =>
      id === 'write_world_events'
        ? {
            id: 'write_world_events',
            description: 'spy',
            parameters: writeChapterTool.parameters,
            execute: worldWriteSpy,
          }
        : origGet(id),
    );
    try {
      // Case A: Started via env CLOSURE_CHAPTER_CHAIN_COMPACT=1 + explicit postWriteBudgetPolicy:{mode:'suggest'},
      // then env is cleared BEFORE resume and neither option is re-passed -> must keep BOTH compact_budgeted AND suggest!
      process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = '1';
      const rt = fixture.runtime;
      const initialArtifacts = {
        scene_graph: { nodes: [{ id: 'sc-b', episodeId: 'ep-budget', storyTime: 10 }] },
        episode_outlines: [{ id: 'ep-budget', index: 0, title: '第一章 预算闸恢复验证' }],
        chapter_brief_input: { episodeId: 'ep-budget', brief: { goal: '探查', tone: '冷静' } },
        settings_context: 'PREFIX_SETTINGS_TEXT',
        promise_registry: { promises: [], beats: [], version: 0 },
      };
      const sess = rt.createSession({
        agentName: 'creative-director',
        projectPath: projDir,
        mode: 'execution',
      });
      await fixture.admit(sess.id, initialArtifacts);

      const paused = await rt.runChapterChain(sess.id, initialArtifacts, {
        requirement: 'ep-budget',
        postWriteBudgetPolicy: { mode: 'suggest' },
        mode: { pauseStages: ['final'], escalateMode: 'ask' },
      });
      expect(paused.status).toBe('paused');
      const snap = runState.getChainSnapshot(sess.id);
      expect(snap?.artifacts['post_write_mode']).toBe('compact_budgeted');
      expect(snap?.artifacts['post_write_budget_policy']).toEqual({ mode: 'suggest' });

      // Flip environment back to full_5axis before resuming without re-passing options.
      delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
      await rt.claimChapterSnapshotForResume(sess.id, projDir, paused.runId!);

      const resumedDone: string[] = [];
      let capturedSettleSummary: string | undefined;
      const completed = await rt.runChapterChain(
        sess.id,
        {},
        {
          requirement: 'ep-budget',
          resume: { fromSnapshot: true },
          mode: { pauseStages: [], escalateMode: 'ask' },
          emitChainEvent: (ev) => {
            if (ev.type === 'chain-node-done' && ev.data.status === 'done') {
              resumedDone.push(ev.data.nodeId);
            }
            if (ev.type === 'chain-node-artifact' && ev.data.nodeId === 'post-write-settle') {
              capturedSettleSummary =
                ev.data.summary.kind === 'line'
                  ? ev.data.summary.line
                  : JSON.stringify(ev.data.summary);
            }
          },
        },
      );
      expect(completed.status).toBe('completed');
      expect(resumedDone).toContain('post-write-extract');
      expect(resumedDone).toContain('post-write-settle');
      expect(resumedDone).not.toContain('world-extractor-physical');
      // Critical security/budget invariant: suggest mode MUST NOT silently escalate to auto-with-budget on resume!
      expect(worldWriteSpy).not.toHaveBeenCalled();
      expect(capturedSettleSummary).toContain('suggest');
    } finally {
      getSpy.mockRestore();
      if (prevEnv === undefined) delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
      else process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = prevEnv;
      fixture.dispose();
      closeDb(projDir);
      rmBestEffort(projDir);
    }
  });
});
