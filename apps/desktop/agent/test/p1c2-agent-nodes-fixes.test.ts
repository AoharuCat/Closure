import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ALL_CORE_READONLY_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  publishWorldGenerationRequestSchema,
  worldPatchInputSchema,
  worldPatchOpSchema,
  writeWorldStateRequestSchema,
  type SceneGraph,
} from '@closure/shared-contracts';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { AgentNode, RunSnapshot } from '../src/contracts/run';
import type { SessionState } from '../src/types';
import { registry } from '../src/tool/registry';
import { BRIEF_REVIEWER_ALLOWED_TOOLS } from '../src/nodes/brief-reviewer-node';
import { COMPLETENESS_VERIFY_ALLOWED_TOOLS } from '../src/nodes/completeness-verify-node';
import { MULTI_REVIEW_ALLOWED_TOOLS, createMultiReviewNode } from '../src/nodes/multi-review-node';
import {
  REVISION_OPTIMIZER_ALLOWED_TOOLS,
  createRevisionOptimizerNode,
  isOptimizerFailedSignal,
  runBoundedInChainReadonlyToolLoop,
} from '../src/nodes/revision-optimizer-node';
import {
  createDraftWriterNode,
  createRevisionGuardNode,
  parseDraftOutput,
} from '../src/nodes/chapter-nodes';
import {
  COMPACT_CHAPTER_CHAIN_STEP_IDS,
  buildCompactWorldWriteRequests,
  normalizeCompactWorldPatchOp,
} from '../src/nodes/compactChapterChain';
import {
  buildCompactPostWriteNodes,
  runCompactPostWritePipeline,
} from '../src/nodes/postWriteCompactPipeline';
import {
  buildExtractionSegment,
  createStandardChapterChainNodes,
  resolveChapterChainCompactMode,
  CHAPTER_CHAIN_NODE_IDS,
} from '../src/nodes/chapter-chain';
import { chainNodeArtifactRoleOf, withNodeArtifact } from '../src/nodes/chain-node-artifact';
import { runChain, summarizeRunSnapshot } from '../src/runtime/chainRunner';
import { WRITER_OUTPUT_KEY } from '../src/nodes/writer-node';

function makeSession(): SessionState {
  return {
    id: 'sess_p1c2',
    agentName: 'chapter-chain',
    projectPath: '/tmp/p1c2-project',
    status: 'idle',
    messages: [],
    children: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeRun(artifacts: Record<string, unknown> = {}): RunSnapshot {
  return {
    runId: 'run_p1c2',
    status: 'running',
    currentNodeId: null,
    projectPath: '/tmp/p1c2-project',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('Round 6 P1C2 — Agent Node Orchestration & Compact Chain Fixes', () => {
  beforeEach(() => {
    registry.__clearForTest();
  });

  afterEach(() => {
    registry.__clearForTest();
  });

  describe('1. runBoundedInChainReadonlyToolLoop hard bound & abortSignal checks', () => {
    it('stops after maxToolRounds + 1 no-tool wrap-up call and throws if model still emits toolCalls (never loops infinitely)', async () => {
      const toolExec = vi.fn(async () => ({ title: 'recall_story', output: '{"hits":[]}' }));
      registry.register({
        id: 'recall_story',
        description: 'recall',
        parameters: z.object({}),
        execute: toolExec,
      });

      const seenToolsPerCall: number[] = [];
      const generate = vi.fn<GenerateFn>(async (_msgs, _sys, tools) => {
        seenToolsPerCall.push(tools.length);
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [
            { id: `tc-${seenToolsPerCall.length}`, name: 'recall_story', arguments: '{}' },
          ],
        };
      });

      await expect(
        runBoundedInChainReadonlyToolLoop({
          nodeId: 'revision-optimizer-node',
          childRole: 'review-judge',
          projectPath: '/tmp/p1c2-project',
          artifacts: {},
          allowedToolIds: REVISION_OPTIMIZER_ALLOWED_TOOLS,
          messages: [{ id: 'm1', role: 'user', content: 'start', createdAt: 1 }],
          system: 'sys',
          generate,
          abortSignal: new AbortController().signal,
          genOpts: {},
          maxToolRounds: 2,
        }),
      ).rejects.toThrow(/maxToolRounds/);

      // 2 tool rounds + 1 final no-tool wrap-up call = 3 generate calls total
      expect(generate).toHaveBeenCalledTimes(3);
      expect(seenToolsPerCall).toEqual([1, 1, 0]);
      // Final no-tool call MUST NOT execute tools even when model still emits toolCalls
      expect(toolExec).toHaveBeenCalledTimes(2);
    });

    it('outer createRevisionOptimizerNode converts persistent toolCalls overflow into optimizer_failed fallback', async () => {
      registry.register({
        id: 'recall_story',
        description: 'recall',
        parameters: z.object({}),
        execute: async () => ({ title: 'recall_story', output: '{}' }),
      });

      const alwaysToolCall = vi.fn<GenerateFn>(async () => ({
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'tc-loop', name: 'recall_story', arguments: '{}' }],
      }));

      const node = createRevisionOptimizerNode({ generate: alwaysToolCall });
      const run = makeRun({
        'draft.initial': { title: '第一章', text: '雨夜里他推开旧木门。' },
        'review.latest': {
          verdict: 'revise',
          summary: '需要修改',
          dimensions: [
            {
              name: 'consistency',
              findings: [
                { severity: 'block', quote: '旧木门', location: 'P1', explanation: '门材质矛盾' },
              ],
            },
          ],
        },
      });

      const res = await node.run({ run, requirement: '改稿' });
      expect(res.stateKey).toBe('optimizer_failed');
      expect(isOptimizerFailedSignal(res.artifact)).toBe(true);
    });

    it('checks abortSignal before generate and before each single tool execution', async () => {
      // Case A: pre-aborted before generate
      const acPre = new AbortController();
      acPre.abort();
      const genPre = vi.fn<GenerateFn>(async () => ({ content: '{}', finishReason: 'stop' }));

      await expect(
        runBoundedInChainReadonlyToolLoop({
          nodeId: 'brief-reviewer-node',
          childRole: 'plan-review',
          projectPath: '/tmp/p1c2-project',
          artifacts: {},
          allowedToolIds: BRIEF_REVIEWER_ALLOWED_TOOLS,
          messages: [{ id: 'm1', role: 'user', content: 'start', createdAt: 1 }],
          system: 'sys',
          generate: genPre,
          abortSignal: acPre.signal,
          genOpts: {},
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(genPre).not.toHaveBeenCalled();

      // Case B: aborted between tool #1 and tool #2
      const acMid = new AbortController();
      const tool1Exec = vi.fn(async () => {
        acMid.abort();
        return { title: 'recall_story', output: 'ok' };
      });
      const tool2Exec = vi.fn(async () => ({ title: 'inspect_world', output: 'should-not-run' }));
      registry.register({
        id: 'recall_story',
        description: 'r',
        parameters: z.object({}),
        execute: tool1Exec,
      });
      registry.register({
        id: 'inspect_world',
        description: 'w',
        parameters: z.object({}),
        execute: tool2Exec,
      });

      const genMid = vi.fn<GenerateFn>(async () => ({
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [
          { id: 't1', name: 'recall_story', arguments: '{}' },
          { id: 't2', name: 'inspect_world', arguments: '{}' },
        ],
      }));

      await expect(
        runBoundedInChainReadonlyToolLoop({
          nodeId: 'multi-review-agent',
          childRole: 'multi-review',
          projectPath: '/tmp/p1c2-project',
          artifacts: {},
          allowedToolIds: MULTI_REVIEW_ALLOWED_TOOLS,
          messages: [{ id: 'm1', role: 'user', content: 'start', createdAt: 1 }],
          system: 'sys',
          generate: genMid,
          abortSignal: acMid.signal,
          genOpts: {},
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(tool1Exec).toHaveBeenCalledTimes(1);
      expect(tool2Exec).not.toHaveBeenCalled();
    });
  });

  describe('2. Four in-chain nodes block internalDelegates leak via registry.getPublic & Wave 6 facades', () => {
    it('all 4 *_ALLOWED_TOOLS align to Wave 6/6B readonly facades and never expose or invoke internalDelegates', async () => {
      for (const list of [
        REVISION_OPTIMIZER_ALLOWED_TOOLS,
        BRIEF_REVIEWER_ALLOWED_TOOLS,
        COMPLETENESS_VERIFY_ALLOWED_TOOLS,
      ]) {
        expect(list).toEqual([...UNIFIED_RETRIEVAL_TOOL_IDS]);
      }
      expect(MULTI_REVIEW_ALLOWED_TOOLS).toEqual([...ALL_CORE_READONLY_TOOL_IDS]);

      const publicExec = vi.fn(async () => ({ title: 'recall_story', output: 'public-ok' }));
      const legacyExec = vi.fn(async () => ({ title: 'query_story', output: 'LEAKED' }));
      registry.register({
        id: 'recall_story',
        description: 'pub',
        parameters: z.object({}),
        execute: publicExec,
      });
      registry.registerInternalDelegate({
        id: 'query_story',
        description: 'internal',
        parameters: z.object({}),
        execute: legacyExec,
      });

      let round = 0;
      const seenToolIds: string[][] = [];
      let toolRejectionOutput = '';
      const generate = vi.fn<GenerateFn>(async (msgs, _sys, tools) => {
        round += 1;
        seenToolIds.push(tools.map((t) => t.id));
        if (round === 1) {
          return {
            content: '',
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'tc-legacy', name: 'query_story', arguments: '{}' }],
          };
        }
        const toolMsg = msgs.find((m) => m.role === 'tool');
        toolRejectionOutput = toolMsg?.toolResults?.[0]?.output ?? '';
        return { content: '{"ok":true}', finishReason: 'stop' };
      });

      // Even if a caller accidentally passes a retired delegate ID, getPublic MUST block it!
      const out = await runBoundedInChainReadonlyToolLoop({
        nodeId: 'revision-optimizer-node',
        childRole: 'review-judge',
        projectPath: '/tmp/p1c2-project',
        artifacts: {},
        allowedToolIds: ['recall_story', 'query_story'],
        messages: [{ id: 'm1', role: 'user', content: 'start', createdAt: 1 }],
        system: 'sys',
        generate,
        abortSignal: new AbortController().signal,
        genOpts: {},
      });

      expect(out.content).toBe('{"ok":true}');
      expect(seenToolIds[0]).toEqual(['recall_story']);
      expect(seenToolIds[0]).not.toContain('query_story');
      expect(legacyExec).not.toHaveBeenCalled();
      expect(toolRejectionOutput).toContain('不在 revision-optimizer-node 只读白名单或未注册');
    });
  });

  describe('3. draft.revised cross-loop clearing & 8-step compact patch short-circuit', () => {
    it('23-step: draft-writer writing new draft.initial clears stale draft.revised & revision_protected_quotes_plan so multi-review reads fresh draft.initial', async () => {
      const run = makeRun({
        'draft.initial': { title: '第一章', text: '旧初稿正文第一段。' },
        'draft.revised': { title: '第一章', text: '上圈残留过期修订稿。' },
        revision_protected_quotes_plan: {
          appliedPatchResult: { ok: true, outputText: '上圈残留过期修订稿。' },
        },
      });

      const parsed = parseDraftOutput(
        JSON.stringify({
          title: '第一章',
          text: '全新重写正文：雨夜风声骤起，林舟拔剑迎敌。',
          wordCount: 20,
        }),
        run,
      );
      run.artifacts[parsed.stateKey] = parsed.artifact;

      expect(run.artifacts['draft.revised']).toBeUndefined();
      expect(run.artifacts['revision_protected_quotes_plan']).toBeUndefined();

      // Even if stale draft.revised were somehow left behind, multi-review-node anchors against fresh draft.initial
      run.artifacts['draft.revised'] = { title: '第一章', text: '绝对不该被读取的过期旧稿。' };
      const reviewNode = createMultiReviewNode({
        generate: vi.fn<GenerateFn>(async () => ({
          content: JSON.stringify({
            verdict: 'pass',
            summary: '新稿审校通过',
            dimensions: [],
            reasons: [],
          }),
          finishReason: 'stop',
        })),
      });
      await reviewNode.run({ run, requirement: '审校' });
      const anchor = run.artifacts['anchor_quality_review_artifact'] as {
        targetTextHash?: string;
        coverage?: { utf16Length?: number };
      };
      expect(anchor?.coverage?.utf16Length).toBe(
        '全新重写正文：雨夜风声骤起，林舟拔剑迎敌。'.length,
      );

      // Also verify createDraftWriterNode path clears stale artifacts
      const writerRun = makeRun({
        chapter_brief: { goal: '推进冲突' },
        scene_graph: {
          nodes: [],
          edges: [],
          lines: [],
          art_overrides: [],
          version: 0,
          updatedBy: 'agent',
        },
        settings_context: '设定',
        'draft.revised': { title: '旧', text: '过期稿' },
        revision_protected_quotes_plan: { stale: true },
      });
      const writerNode = createDraftWriterNode({
        generate: vi.fn<GenerateFn>(async () => ({
          content: JSON.stringify({ title: '第二章', text: '全新正文内容。', wordCount: 7 }),
          finishReason: 'stop',
        })),
      });
      const wRes = await writerNode.run({ run: writerRun, requirement: '写章' });
      expect(wRes.stateKey).toBe('draft.initial');
      expect(writerRun.artifacts['draft.revised']).toBeUndefined();
      expect(writerRun.artifacts['revision_protected_quotes_plan']).toBeUndefined();
    });

    it('compact_budgeted shares canonical revision-optimizer -> draft-writer -> revision-guard backbone and revision-guard passes through whole-chapter drafts cleanly', async () => {
      const gen = vi.fn<GenerateFn>(async () => ({ content: '{}', finishReason: 'stop' }));
      const compactStd = createStandardChapterChainNodes(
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
      const ids = compactStd.chain.map((n) => n.id);
      const revOptIdx = ids.indexOf('revision-optimizer-node');
      const writerIdx = ids.indexOf('draft-writer-agent');
      const guardIdx = ids.indexOf('revision-guard-agent');
      expect(revOptIdx).toBeGreaterThanOrEqual(0);
      expect(writerIdx).toBe(revOptIdx + 1);
      expect(guardIdx).toBe(writerIdx + 1);

      const patchedText = '第一段：林舟推门入室。\n第二段：新台词自然流畅。';
      const run = makeRun({
        'draft.initial': { title: '第一章', text: patchedText },
        revision_intent: {
          change: { summary: '修订第二段', details: [] },
          lockedItems: [],
          rationale: { source: 'audit-finding', note: '审校命中' },
          provenance: { rawUserInstruction: '修订第二段', compilerNote: 'test' },
        },
      });
      const guard = createRevisionGuardNode({
        generate: vi.fn<GenerateFn>(async () => {
          throw new Error('guard L2 should not run on whole-chapter pass-through');
        }),
      });
      const guardRes = await guard.run({ run, requirement: '保义' });
      expect(guardRes.stateKey).toBe('draft.initial');
      expect(
        (run.artifacts['revision_guard'] as { skipped?: boolean; error?: boolean }).skipped,
      ).toBe(true);
      expect((guardRes.artifact as { error?: boolean }).error).toBeUndefined();
    });
  });

  describe('4. compactMode 8-step full wiring closure', () => {
    it('createStandardChapterChainNodes defaults to compactMode=false aligned with resolveChapterChainCompactMode()', () => {
      const gen = vi.fn<GenerateFn>(async () => ({ content: '{}', finishReason: 'stop' }));
      expect(resolveChapterChainCompactMode()).toBe(false);
      const res = createStandardChapterChainNodes(gen, undefined, makeSession());
      expect(res.compactMode).toBe(false);
      expect(res.chain.map((n) => n.id)).toEqual([...CHAPTER_CHAIN_NODE_IDS]);
    });

    it('chain-node-artifact covers all 8 COMPACT_CHAPTER_CHAIN_STEP_IDS', async () => {
      for (const stepId of COMPACT_CHAPTER_CHAIN_STEP_IDS) {
        const emitted: Array<{ nodeId: string; role: string }> = [];
        const wrapped = withNodeArtifact(
          {
            id: stepId,
            node: {
              contract: null,
              async run() {
                return { stateKey: stepId, artifact: { ok: true } };
              },
            },
          },
          (d) => emitted.push({ nodeId: d.nodeId, role: d.role }),
        );
        await wrapped.node.run({ run: makeRun(), requirement: '' });
        expect(emitted, `compact step ${stepId} should emit artifact summary`).toHaveLength(1);
        expect(emitted[0]!.role).toBe(chainNodeArtifactRoleOf(stepId));
      }
    });

    it('chainRunner supports draft-write output-limit pause and route-decide post-write derivationStale', async () => {
      const session = makeSession();
      const signal = new AbortController().signal;
      const gen = vi.fn<GenerateFn>(async () => ({ content: '{}', finishReason: 'stop' }));

      // A. draft-write output-limit -> status='paused'
      const pausedSnapshot = await runChain(
        {
          chain: [
            {
              id: 'draft-write',
              checkpointStage: 'draft',
              node: {
                contract: null,
                async run() {
                  return {
                    stateKey: WRITER_OUTPUT_KEY,
                    artifact: {
                      version: 1,
                      status: 'incomplete',
                      reason: 'output-limit',
                      rawContent: '{"title":"未完","text":"半截',
                    },
                  };
                },
              },
            },
          ],
          requirement: '写章',
          initialArtifacts: {},
          onCheckpoint: async () => ({ action: 'pause' }),
        },
        { generate: gen, sessionContext: session, signal },
      );
      expect(pausedSnapshot.status).toBe('paused');
      expect(pausedSnapshot.errors.some((e) => e.includes('writer output limit'))).toBe(true);

      // B. route-decide completed + post-write error -> summarizeRunSnapshot sets derivationStale=true
      const staleSummary = summarizeRunSnapshot({
        ...makeRun({
          'draft.initial': { title: '第三章', text: '终稿已定。', wordCount: 5 },
          route_decision: { decision: 'accept_as_truth', reason: '通过' },
        }),
        status: 'error',
        completedNodes: [
          'brief-plan',
          'draft-write',
          'revision-guard',
          'deterministic-lint',
          'quality-review',
          'route-decide',
        ],
        errors: ['node "post-write-extract" error: failed'],
      });
      expect(staleSummary.derivationStale).toBe(true);
    });

    it('buildCompactPostWriteNodes wires baseStoryTime, publishWorldGeneration/writeWorldEvents, and syncs top-level artifacts so summarizeRunSnapshot reads story.sync', async () => {
      const sceneGraph: SceneGraph = {
        nodes: [
          {
            id: 'sc-1',
            title: '藏书阁',
            episodeId: 'ep-10',
            storyTime: 12,
            summary: '入阁',
            characters: [],
            assetRefs: [],
            lineTags: ['main'],
          } as SceneGraph['nodes'][number],
        ],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'agent',
      };

      const generate = vi.fn<GenerateFn>(async (_msgs, system) => {
        if (system.includes('必成通道 #1')) {
          return {
            content: JSON.stringify({
              storyTime: 13,
              title: '藏书阁夜探',
              synopsis: '林舟在藏书阁发现密卷。',
              worldPatches: [
                {
                  axis: 'physical',
                  subjectId: 'char:linzhou',
                  path: 'inventory.secret_scroll',
                  op: 'set',
                  value: 'acquired',
                  summary: '取得密卷',
                  paragraphTag: 'P1',
                },
              ],
              foreshadowDeltas: [],
              timelineEvents: [
                {
                  what: '夜探藏书阁',
                  storyTimeDeltaDays: 2,
                  paragraphTag: 'P1',
                  isFlashback: false,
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
            entityCandidates: [
              { name: '守阁老者', type: 'character', summary: '神秘守阁人', paragraphTag: 'P1' },
            ],
            relationshipChanges: [
              {
                from: '林舟',
                to: '守阁老者',
                relation: '试探',
                changeSummary: '初次交锋',
                paragraphTag: 'P1',
              },
            ],
            end: true,
          }),
          finishReason: 'stop',
        };
      });

      const publishWorldGeneration = vi.fn(async () => ({
        published: true,
        generation: 3,
        generationStatus: 'published' as const,
      }));
      const writeWorldEvents = vi.fn(async () => {});

      const [extractDef, settleDef] = buildCompactPostWriteNodes({
        llmDeps: { generate },
        publishWorldGeneration,
        writeWorldEvents,
        budgetPolicy: { mode: 'auto-with-budget', maxTokensPerChapter: 20_000 },
      });

      const run = makeRun({
        'draft.initial': {
          title: '第十章',
          text: '林舟潜入藏书阁，取走架上密卷。',
          chapterId: 'ep-10',
        },
        chapter_brief_input: { episodeId: 'ep-10' },
        scene_graph: sceneGraph,
        route_decision: { decision: 'accept_as_truth', reason: '终稿通过' },
      });

      const extRes = await extractDef!.node.run({ run, requirement: '写第十章' });
      run.artifacts[extRes.stateKey] = extRes.artifact;
      const setRes = await settleDef!.node.run({ run, requirement: '写第十章' });
      run.artifacts[setRes.stateKey] = setRes.artifact;

      // baseStoryTime derived from sceneGraph (12) + mainDeltaDays (2) = 14
      expect((setRes.artifact as { effectiveStoryTime?: number }).effectiveStoryTime).toBe(14);
      expect(publishWorldGeneration).toHaveBeenCalledTimes(1);
      expect(writeWorldEvents).not.toHaveBeenCalled();
      const pubReq = publishWorldGeneration.mock.calls[0]![0];
      expect(pubReq.generation.episodeId).toBe('ep-10');
      expect(pubReq.writes).toHaveLength(1);
      expect(pubReq.writes[0]!.slice.storyTime).toBe(14);
      expect(pubReq.writes[0]!.patches[0]!.path).toBe('/inventory/secret_scroll');
      expect(pubReq.writes[0]!.patches[0]!.op).toBe('replace');

      // Top-level standard artifacts synced & readable by summarizeRunSnapshot!
      expect(run.artifacts['chapter_summary']).toBeDefined();
      expect(run.artifacts['world_state.events']).toBeDefined();
      expect(run.artifacts['story.sync']).toBeDefined();

      const summary = summarizeRunSnapshot({ ...run, status: 'completed' });
      expect(summary.storySync).toBeDefined();
      expect(summary.storySync!.chapterId).toBe('ep-10');
      expect(summary.storySync!.patches.length).toBeGreaterThanOrEqual(2);

      // Fallback path: writeWorldEvents used when publishWorldGeneration is absent, and explicit baseStoryTime respected
      const writeOnly = vi.fn(async () => {});
      const [ext2, set2] = buildCompactPostWriteNodes({
        llmDeps: { generate },
        writeWorldEvents: writeOnly,
        baseStoryTime: 25,
        budgetPolicy: { mode: 'auto-with-budget', maxTokensPerChapter: 20_000 },
      });
      const run2 = makeRun({
        'draft.initial': {
          title: '第十一章',
          text: '林舟潜入藏书阁，取走架上密卷。',
          chapterId: 'ep-11',
        },
        chapter_brief_input: { episodeId: 'ep-11' },
      });
      const ext2Res = await ext2!.node.run({ run: run2, requirement: '写第十一章' });
      run2.artifacts[ext2Res.stateKey] = ext2Res.artifact;
      await set2!.node.run({ run: run2, requirement: '写第十一章' });
      expect(writeOnly).toHaveBeenCalledTimes(1);
      expect(writeOnly.mock.calls[0]![0].slice.storyTime).toBe(27);
    });
  });

  describe('5. Round 7 — Compact world patch op mapping & buildExtractionSegment compact world-write ports', () => {
    it('maps op "add" to "append" (and supports set/replace/increment/remove/append) passing real Zod worldPatchOpSchema & write/publish schemas', () => {
      expect(normalizeCompactWorldPatchOp('add')).toBe('append');
      expect(normalizeCompactWorldPatchOp('set')).toBe('replace');
      expect(normalizeCompactWorldPatchOp('replace')).toBe('replace');
      expect(normalizeCompactWorldPatchOp('increment')).toBe('increment');
      expect(normalizeCompactWorldPatchOp('remove')).toBe('remove');
      expect(normalizeCompactWorldPatchOp('append')).toBe('append');

      const { writes, axisOutcomes } = buildCompactWorldWriteRequests({
        episodeId: 'ep-12',
        chapterId: 'ep-12',
        title: '夜雾追缉',
        effectiveStoryTime: 18,
        patches: [
          {
            axis: 'physical',
            subjectId: 'char:linzhou',
            path: 'inventory.items',
            op: 'add',
            value: '青铜钥匙',
            summary: '拾获钥匙',
          },
          {
            axis: 'physical',
            subjectId: 'char:linzhou',
            path: 'location',
            op: 'set',
            value: '城南钟楼',
            summary: '抵达钟楼',
          },
          {
            axis: 'cognitive',
            subjectId: 'char:linzhou',
            path: 'beliefs.suspect',
            op: 'replace',
            value: '陆沉',
            summary: '锁定嫌疑人',
          },
          {
            axis: 'emotional',
            subjectId: 'char:linzhou',
            path: 'tension',
            op: 'increment',
            value: 15,
            summary: '紧张度上升',
          },
          {
            axis: 'relational',
            subjectId: 'char:linzhou',
            path: 'allies',
            op: 'append',
            value: 'subject://char:suqing',
            summary: '结盟',
          },
          {
            axis: 'factional',
            subjectId: 'faction:nightwatch',
            path: 'debuffs.blind',
            op: 'remove',
            summary: '解除盲区',
          },
        ],
      });

      expect(writes).toHaveLength(1);
      const req = writes[0]!;
      expect(req.patches.map((p) => p.op)).toEqual([
        'append',
        'replace',
        'replace',
        'increment',
        'append',
        'remove',
      ]);
      expect(req.patches[5]!).not.toHaveProperty('value');

      for (const patch of req.patches) {
        expect(worldPatchOpSchema.safeParse(patch.op).success).toBe(true);
        expect(worldPatchInputSchema.safeParse(patch).success).toBe(true);
      }

      const writeParsed = writeWorldStateRequestSchema.safeParse(req);
      expect(writeParsed.success).toBe(true);

      const pubParsed = publishWorldGenerationRequestSchema.safeParse({
        generation: {
          episodeId: 'ep-12',
          axisOutcomes,
        },
        writes,
      });
      expect(pubParsed.success).toBe(true);
    });

    it('postWriteCompactPipeline normalizes LLM op "add" to "append" and passes real Zod writeWorldEvents validation without rejection', async () => {
      const generate = vi.fn<GenerateFn>(async (_msgs, system) => {
        if (system.includes('必成通道 #1')) {
          return {
            content: JSON.stringify({
              storyTime: 21,
              title: '密室暗格',
              synopsis: '林舟获得密信并解除封锁。',
              worldPatches: [
                {
                  axis: 'physical',
                  subjectId: 'char:linzhou',
                  path: 'inventory.clues',
                  op: 'add',
                  value: '火漆密信',
                  summary: '新增密信线索',
                  paragraphTag: 'P1',
                },
                {
                  axis: 'emotional',
                  subjectId: 'char:linzhou',
                  path: 'stress',
                  op: 'increment',
                  value: 10,
                  summary: '警觉提升',
                  paragraphTag: 'P1',
                },
                {
                  axis: 'physical',
                  subjectId: 'char:linzhou',
                  path: 'status.trapped',
                  op: 'remove',
                  summary: '脱离密室',
                  paragraphTag: 'P1',
                },
              ],
              foreshadowDeltas: [],
              timelineEvents: [
                {
                  what: '破开暗格取信',
                  storyTimeDeltaDays: 1,
                  paragraphTag: 'P1',
                  isFlashback: false,
                },
              ],
              emotionDelta: null,
              end: true,
            }),
            finishReason: 'stop',
          };
        }
        return {
          content: JSON.stringify({ entityCandidates: [], relationshipChanges: [], end: true }),
          finishReason: 'stop',
        };
      });

      const directPipeline = await runCompactPostWritePipeline({
        chapterId: 'ep-13',
        chapterTitle: '密室暗格',
        chapterText: '林舟撬开暗格，取出火漆密信后翻窗脱身。',
        baseStoryTime: 20,
        budgetPolicy: { mode: 'auto-with-budget', maxTokensPerChapter: 20_000 },
        llmDeps: { generate },
      });
      expect(directPipeline.ok).toBe(true);
      expect(directPipeline.primary?.worldPatches.map((p) => p.op)).toEqual([
        'append',
        'increment',
        'remove',
      ]);
      for (const patch of directPipeline.primary?.worldPatches ?? []) {
        expect(worldPatchOpSchema.safeParse(patch.op).success).toBe(true);
      }

      const validatedWrites: Array<ReturnType<typeof writeWorldStateRequestSchema.parse>> = [];
      const strictWriteWorldEvents = vi.fn(async (req: unknown) => {
        // Real write_world_events Zod contract validation (would throw if op === 'add')
        validatedWrites.push(writeWorldStateRequestSchema.parse(req));
      });

      const [extractDef, settleDef] = buildCompactPostWriteNodes({
        llmDeps: { generate },
        writeWorldEvents: strictWriteWorldEvents,
        baseStoryTime: 20,
        budgetPolicy: { mode: 'auto-with-budget', maxTokensPerChapter: 20_000 },
      });
      const run = makeRun({
        'draft.initial': {
          title: '密室暗格',
          text: '林舟撬开暗格，取出火漆密信后翻窗脱身。',
          chapterId: 'ep-13',
        },
        chapter_brief_input: { episodeId: 'ep-13' },
      });
      const extRes = await extractDef!.node.run({ run, requirement: '写第十三章' });
      run.artifacts[extRes.stateKey] = extRes.artifact;
      const setRes = await settleDef!.node.run({ run, requirement: '写第十三章' });

      expect(strictWriteWorldEvents).toHaveBeenCalledTimes(1);
      expect(validatedWrites).toHaveLength(1);
      expect(validatedWrites[0]!.patches.map((p) => p.op)).toEqual([
        'append',
        'increment',
        'remove',
      ]);
      expect(validatedWrites[0]!.patches[2]!).not.toHaveProperty('value');
      expect(
        (setRes.artifact as { worldWriteErrors?: unknown[] }).worldWriteErrors,
      ).toBeUndefined();
    });

    it('buildExtractionSegment({ compact: true }) forwards publishWorldGeneration and writeWorldEvents to compact post-write nodes', async () => {
      const generate = vi.fn<GenerateFn>(async (_msgs, system) => {
        if (system.includes('必成通道 #1')) {
          return {
            content: JSON.stringify({
              storyTime: 30,
              title: '江岸夜泊',
              synopsis: '林舟拿到船票。',
              worldPatches: [
                {
                  axis: 'physical',
                  subjectId: 'char:linzhou',
                  path: 'inventory.tickets',
                  op: 'add',
                  value: '夜航船票',
                  summary: '拿到夜航船票',
                  paragraphTag: 'P1',
                },
              ],
              foreshadowDeltas: [],
              timelineEvents: [
                { what: '江岸登船', storyTimeDeltaDays: 1, paragraphTag: 'P1', isFlashback: false },
              ],
              emotionDelta: null,
              end: true,
            }),
            finishReason: 'stop',
          };
        }
        return {
          content: JSON.stringify({ entityCandidates: [], relationshipChanges: [], end: true }),
          finishReason: 'stop',
        };
      });

      // Case A: publishWorldGeneration injected -> called with real Zod-valid envelope
      const validatedEnvelopes: Array<
        ReturnType<typeof publishWorldGenerationRequestSchema.parse>
      > = [];
      const publishWorldGeneration = vi.fn(async (req: unknown) => {
        validatedEnvelopes.push(publishWorldGenerationRequestSchema.parse(req));
        return { published: true, generation: 5, generationStatus: 'published' as const };
      });
      const writeWorldEventsA = vi.fn(async () => {});

      const compactNodesA = buildExtractionSegment({
        llmDeps: { generate },
        writeWorldEvents: writeWorldEventsA,
        publishWorldGeneration,
        projectPath: '/tmp/p1c2-project',
        compact: true,
        postWriteBudgetPolicy: { mode: 'auto-with-budget', maxTokensPerChapter: 20_000 },
      });
      expect(compactNodesA.map((n) => n.id)).toEqual(['post-write-extract', 'post-write-settle']);

      const runA = makeRun({
        'draft.initial': {
          title: '江岸夜泊',
          text: '林舟接过夜航船票，跃上甲板。',
          chapterId: 'ep-14',
        },
        chapter_brief_input: { episodeId: 'ep-14' },
        world_sim_story_time_days: 29,
      });
      const extA = await compactNodesA[0]!.node.run({ run: runA, requirement: 'ep-14' });
      runA.artifacts[extA.stateKey] = extA.artifact;
      const setA = await compactNodesA[1]!.node.run({ run: runA, requirement: 'ep-14' });

      expect(publishWorldGeneration).toHaveBeenCalledTimes(1);
      expect(writeWorldEventsA).not.toHaveBeenCalled();
      expect(validatedEnvelopes).toHaveLength(1);
      expect(validatedEnvelopes[0]!.generation.episodeId).toBe('ep-14');
      expect(validatedEnvelopes[0]!.writes[0]!.slice.storyTime).toBe(30);
      expect(validatedEnvelopes[0]!.writes[0]!.patches[0]!.op).toBe('append');
      expect((setA.artifact as { worldWriteErrors?: unknown[] }).worldWriteErrors).toBeUndefined();

      // Case B: publishWorldGeneration omitted -> falls back to writeWorldEvents with real Zod-valid request
      const validatedWritesB: Array<ReturnType<typeof writeWorldStateRequestSchema.parse>> = [];
      const writeWorldEventsB = vi.fn(async (req: unknown) => {
        validatedWritesB.push(writeWorldStateRequestSchema.parse(req));
      });

      const compactNodesB = buildExtractionSegment({
        llmDeps: { generate },
        writeWorldEvents: writeWorldEventsB,
        projectPath: '/tmp/p1c2-project',
        compact: true,
      });
      const runB = makeRun({
        'draft.initial': {
          title: '江岸夜泊',
          text: '林舟接过夜航船票，跃上甲板。',
          chapterId: 'ep-15',
        },
        chapter_brief_input: { episodeId: 'ep-15' },
        world_sim_story_time_days: 40,
      });
      const extB = await compactNodesB[0]!.node.run({ run: runB, requirement: 'ep-15' });
      runB.artifacts[extB.stateKey] = extB.artifact;
      const setB = await compactNodesB[1]!.node.run({ run: runB, requirement: 'ep-15' });

      expect(writeWorldEventsB).toHaveBeenCalledTimes(1);
      expect(validatedWritesB).toHaveLength(1);
      expect(validatedWritesB[0]!.slice.storyTime).toBe(41);
      expect(validatedWritesB[0]!.patches[0]!.op).toBe('append');
      expect((setB.artifact as { worldWriteErrors?: unknown[] }).worldWriteErrors).toBeUndefined();
    });
  });
});
