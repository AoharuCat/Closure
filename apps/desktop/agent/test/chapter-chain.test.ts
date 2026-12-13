import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { proposePostAcceptAtlasSync } from '../src/tool/atlas-sync';
import { runChain, NATIVE_CHAIN_EXECUTION_KEY } from '../src/runtime/chainRunner';
import { WRITER_OUTPUT_KEY, WRITER_READONLY_TOOL_IDS } from '../src/nodes/writer-node';
import { registry } from '../src/tool/registry';
import { scriptedNativeLoop } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';
import type { CreateNativeAgentLoopSession } from '../src/nodes/native-agent-loop';
import type { GenerateResult } from '../src/provider/ipc-provider';
import type { RunChainOptions } from '../src/contracts/run';
import {
  createChapterChainNodes,
  CHAPTER_CHAIN_NODE_IDS,
  CHAPTER_CHAIN_LOOPS,
} from './nativeChapterChainFixture';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { SessionState } from '../src/types';
import type { RunSnapshot } from '../src/contracts/run';

describe('C-C output continuation in the assembled chapter chain', () => {
  let projectPath: string;
  let session: SessionState;
  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-output-continuation-'));
    session = { ...makeSession(), projectPath };
    registry.__clearForTest();
    for (const id of WRITER_READONLY_TOOL_IDS)
      registry.register({
        id,
        description: id,
        parameters: z.object({}),
        execute: async () => ({ title: id, output: '{}' }),
      });
  });
  afterEach(() => {
    registry.__clearForTest();
    rmBestEffort(projectPath);
  });

  function fixture(existingWholeChapter = false) {
    const prefix = '{"title":"第三章","text":"前半段。';
    const nativeGenerate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce({
        content:
          JSON.stringify({
            plan: '同一计划',
            entries: [],
            issues: [],
            execution_plan: [],
            deviations: [],
          }) + '\n<RESEARCH_BRIEF_READY>',
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        content:
          JSON.stringify({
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
          }) + '\n<VERIFICATION_VERDICT_READY>',
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({ content: prefix, finishReason: 'length' })
      .mockResolvedValueOnce({ content: '后半段。"}\n<DRAFT_READY>', finishReason: 'stop' })
      .mockResolvedValueOnce({
        content:
          JSON.stringify({ synopsis: '全章梗概', present: [], mentioned: [] }) +
          '\n<CAST_DECLARATION_READY>',
        finishReason: 'stop',
      });
    const loopCalls: Array<{ phase?: string; budget: number; prompt: string; prefix: string }> = [];
    // This is the scripted native/model boundary. Root's excluded workflow
    // factory must supply these same actual terminal and committed locator facts.
    const nativeFactory = vi.fn<CreateNativeAgentLoopSession>(async (args) => {
      let last: GenerateResult | undefined;
      let seq = args.continuation?.turnSequence ?? 0;
      const observed: GenerateFn = async (...call) => {
        last = await nativeGenerate(...call);
        return last;
      };
      const original = await scriptedNativeLoop(observed, projectPath, args.signal)(args);
      return {
        loop: (options) => async (input) => {
          loopCalls.push({
            phase: options.phase,
            budget: options.budget,
            prompt: input.userPrompt,
            prefix: options.stablePrefix.map((message) => message.content).join('\n'),
          });
          const result = await original.loop(options)(input);
          seq += 1;
          return {
            ...result,
            terminal: {
              status: last?.finishReason === 'length' ? 'stopped' : 'completed',
              ...(last?.finishReason === 'length' ? { reason: 'output-limit' as const } : {}),
              providerStopReason: last?.finishReason,
              content: result.content,
              committedRounds: result.rounds,
            },
            continuation: {
              turnSequence: seq,
              predecessor: {
                sessionId: `fixture:${args.lane}:${seq}`,
                requestId: `committed:${args.lane}:${seq}`,
              },
            },
          };
        },
      };
    });
    const generate = vi.fn<GenerateFn>(async (_messages, system) => {
      if (system.includes('路由判决'))
        return {
          content: JSON.stringify({ decision: 'accept_as_truth', reason: '全章已审读' }),
          finishReason: 'stop',
        };
      if (system.includes('完整性审核'))
        return {
          content: JSON.stringify({ findings: [], summary: '无缺漏', degraded: false }),
          finishReason: 'stop',
        };
      if (system.includes('Reader-Audit') || system.includes('审核'))
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: '已审完整稿',
            dimensions: [],
            reasons: [],
          }),
          finishReason: 'stop',
        };
      if (system.includes('状态提取'))
        return {
          content: JSON.stringify({ storyTime: 0, title: '终稿提取', subjects: [], patches: [] }),
          finishReason: 'stop',
        };
      if (system.includes('story-sync-agent'))
        return {
          content: JSON.stringify({
            runId: 'test',
            chapterId: 'ep',
            patches: [],
            summary: '无反哺',
          }),
          finishReason: 'stop',
        };
      throw new Error('unexpected model boundary: ' + system.slice(0, 50));
    });
    const signal = new AbortController().signal;
    const chain = createChapterChainNodes(
      generate,
      undefined,
      session,
      signal,
      undefined,
      undefined,
      undefined,
      undefined,
      nativeFactory,
    );
    const initialArtifacts = {
      chapter_brief: { goal: '同一计划' },
      scene_graph: {
        nodes: [],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 0,
        updatedBy: 'agent',
      },
      settings_context: '同一设定',
      ...(existingWholeChapter
        ? {
            'draft.initial': { title: '旧稿', text: '既有完整草稿' },
            revision_intent: {
              change: { summary: '作者要求重写整章' },
              lockedItems: [],
              rationale: { source: 'user-directive', note: '明确整章' },
              provenance: { rawUserInstruction: '重写整章', compilerNote: '明确整章范围' },
            },
          }
        : {}),
    };
    const run = (overrides: Partial<RunChainOptions> = {}) =>
      runChain(
        {
          chain,
          loops: CHAPTER_CHAIN_LOOPS,
          requirement: '写本章',
          initialArtifacts,
          resumedCompletedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
          nativeChainScope: {
            parentSessionId: 'original-parent',
            executionKey: 'original-execution',
          },
          ...overrides,
        },
        { generate, sessionContext: session, signal },
      );
    return { run, prefix, nativeGenerate, nativeFactory, loopCalls, generate };
  }

  it.each([false, true])(
    'length → retained partial checkpoint → explicit same-plan continuation → one final candidate (whole-chapter rewrite=%s)',
    async (existingWholeChapter) => {
      const test = fixture(existingWholeChapter);
      const manuscript = path.join(projectPath, 'manuscript.md');
      const candidate = path.join(projectPath, 'candidate.json');
      writeFileSync(manuscript, '作者原有正文');
      const finalCandidate = vi.fn((snapshot: RunSnapshot) => {
        writeFileSync(candidate, JSON.stringify(snapshot.artifacts['draft.initial']));
      });
      const onAccept = vi.fn();
      let persisted: RunSnapshot | undefined;
      const onCheckpoint: NonNullable<RunChainOptions['onCheckpoint']> = async (
        stage,
        snapshot,
      ) => {
        persisted = structuredClone(snapshot);
        // C-C stops at the real final checkpoint, before Task6-derived consumers.
        // Only the selected, reviewed complete draft may reach this candidate boundary.
        if (stage === 'final') {
          finalCandidate(snapshot);
          return { action: 'pause' };
        }
        return { action: 'continue' };
      };
      const first = await test.run({ onAccept, onCheckpoint });
      expect(first.status).toBe('paused');
      expect(first.completedNodes).not.toContain('draft-writer-agent');
      expect(first.pendingNodes).toContain('draft-writer-agent');
      expect(first.artifacts[WRITER_OUTPUT_KEY]).toMatchObject({
        status: 'incomplete',
        rawContent: test.prefix,
        roundsUsed: 1,
        roundLimit: 50,
      });
      if (existingWholeChapter)
        expect(first.artifacts['draft.initial']).toMatchObject({ text: '既有完整草稿' });
      else expect(first.artifacts['draft.initial']).toBeUndefined();
      expect(first.artifacts['review.latest']).toBeUndefined();
      expect(first.artifacts.route_decision).toBeUndefined();
      expect(first.artifacts.chapter_accept).toBeUndefined();
      expect(test.nativeGenerate).toHaveBeenCalledTimes(3);
      expect(test.generate).not.toHaveBeenCalled();
      expect(onAccept).not.toHaveBeenCalled();
      expect(finalCandidate).not.toHaveBeenCalled();
      expect(existsSync(candidate)).toBe(false);
      expect(persisted?.artifacts[WRITER_OUTPUT_KEY]).toEqual(first.artifacts[WRITER_OUTPUT_KEY]);

      const resumed = await test.run({
        initialArtifacts: persisted!.artifacts,
        resumedCompletedNodes: persisted!.completedNodes,
        onAccept,
        onCheckpoint,
      });
      expect(resumed.status, JSON.stringify(resumed.errors)).toBe('paused');
      expect(resumed.currentNodeId).toBe('route-agent');
      expect(resumed.artifacts.route_decision).toMatchObject({ decision: 'accept_as_truth' });
      expect(resumed.artifacts['draft.initial']).toMatchObject({ text: '前半段。后半段。' });
      expect(resumed.artifacts[WRITER_OUTPUT_KEY]).toMatchObject({
        status: 'completed',
        rawContent: test.prefix,
      });
      expect(test.nativeGenerate).toHaveBeenCalledTimes(5);
      expect(test.nativeFactory.mock.calls[2][0].continuation).toEqual(
        (first.artifacts[WRITER_OUTPUT_KEY] as { continuation: unknown }).continuation,
      );
      const writing = test.loopCalls.filter((call) => call.phase === 'writing');
      expect(writing.map((call) => call.budget)).toEqual([50, 50]);
      expect(writing[1].prefix).toBe(writing[0].prefix);
      expect(writing[1].prompt).toContain('不重复、不改写已输出内容');
      const execution = resumed.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as {
        nodes: Record<string, { attempt: number; completed: boolean }>;
      };
      expect(execution.nodes['draft-writer-agent']).toEqual({ attempt: 1, completed: true });
      expect(finalCandidate).toHaveBeenCalledTimes(1);
      expect(onAccept).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(candidate, 'utf8'))).toMatchObject({
        text: '前半段。后半段。',
      });
      expect(readFileSync(manuscript, 'utf8')).toBe('作者原有正文');
    },
  );

  it.each(['changed-context', 'missing-predecessor'])(
    'resume refuses %s before model I/O and retains partial output',
    async (condition) => {
      const test = fixture();
      const first = await test.run();
      const artifacts = structuredClone(first.artifacts);
      const saved = artifacts[WRITER_OUTPUT_KEY] as {
        continuation?: unknown;
        roundsUsed: number;
        roundLimit: number;
      };
      if (condition === 'changed-context') artifacts.settings_context = '后来的不同设定';
      if (condition === 'missing-predecessor') delete saved.continuation;
      const onAccept = vi.fn();
      const resumed = await test.run({
        initialArtifacts: artifacts,
        resumedCompletedNodes: first.completedNodes,
        onAccept,
      });
      expect(resumed.status).toBe('error');
      expect(resumed.artifacts[WRITER_OUTPUT_KEY]).toEqual(saved);
      expect(test.nativeGenerate).toHaveBeenCalledTimes(3);
      expect(onAccept).not.toHaveBeenCalled();
    },
  );

  it('continues the exact retained output after crossing the historical round estimate', async () => {
    const test = fixture();
    const first = await test.run();
    const artifacts = structuredClone(first.artifacts);
    const saved = artifacts[WRITER_OUTPUT_KEY] as { roundsUsed: number; roundLimit: number };
    saved.roundsUsed = saved.roundLimit + 1;
    const resumed = await test.run({
      initialArtifacts: artifacts,
      resumedCompletedNodes: first.completedNodes,
      onCheckpoint: async () => ({ action: 'pause' }),
    });
    expect(resumed.status, JSON.stringify(resumed.errors)).toBe('paused');
    expect(resumed.artifacts['draft.initial']).toMatchObject({ text: '前半段。后半段。' });
    expect(resumed.artifacts[WRITER_OUTPUT_KEY]).toMatchObject({
      status: 'completed',
      roundsUsed: 51,
    });
    expect(test.nativeGenerate).toHaveBeenCalledTimes(5);
    expect(
      test.loopCalls.filter((call) => call.phase === 'writing').map((call) => call.budget),
    ).toEqual([50, 50]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 链流程重排（09-13 W1d）：createChapterChainNodes 装配测试。
//
// 核心断言：
// 1. 返回正确链序（23 节点 = A1/A2 + 自审环 7 节点 + 提取段 14 节点）。
// 2. 双环配置（规划环 [brief-compiler→brief-reviewer] cap 2 + 自审环
//    [revision-optimizer→route] cap 3）；两环切片约束（from<=through）。
// 3. **写手单位置进环体**（M3）：draft-writer 在 [revision-optimizer..route] 切片内——环回
//    pointer 跳回 C1 后写手重跑（环内改稿执行者，AC5「环体 7 节点」）。
// 4. checkpointStage 标注：brief→brief-reviewer（A2 后）/ draft→draft-writer /
//    revision-guard 动态 / verdict→route；brief-compiler 无 stage。
// 5. 每节点 contract 形态正确（requiredArtifactKeys / producedArtifactKeys）。
// 6. multi-review requiredArtifactKeys 无 story.sync（W0-3 断链级适配）。
// 7. targeted-revision 不在链上（退役）。
// ─────────────────────────────────────────────────────────────────────────────

const noopGenerate = vi.fn<GenerateFn>(async () => ({ content: '{}', finishReason: 'stop' }));

function makeSession(): SessionState {
  return {
    id: 'sess_chain',
    agentName: 'chapter-chain',
    projectPath: '/test/project',
    status: 'idle',
    messages: [],
    children: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_chain',
    status: 'running',
    currentNodeId: null,
    projectPath: '/test',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

// ════════════════════════════════════════════════════════════════════════════
// 1-3. 链序 + 双环配置
// ════════════════════════════════════════════════════════════════════════════

describe('createChapterChainNodes — 链序 + 双环（W1d 新序）', () => {
  it('返回 23 节点 = A1/A2（规划环）+ 自审环 7 节点 + 提取段 14 节点；id 序与 CHAPTER_CHAIN_NODE_IDS 一致', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    expect(chain.map((c) => c.id)).toEqual([...CHAPTER_CHAIN_NODE_IDS]);
    expect(chain).toHaveLength(23);
    const ids = chain.map((c) => c.id);

    // targeted-revision 退役：不在链上。
    expect(ids).not.toContain('targeted-revision-agent');

    // 规划环：brief-reviewer 在 brief-compiler 紧后。
    expect(ids.indexOf('brief-reviewer-node')).toBe(ids.indexOf('brief-compiler-node') + 1);
    // 写手在 revision-optimizer 紧后（C1→B/C2 单位置进环体——M3 落地形态）。
    expect(ids.indexOf('draft-writer-agent')).toBe(ids.indexOf('revision-optimizer-node') + 1);
    expect(ids.indexOf('revision-guard-agent')).toBe(ids.indexOf('draft-writer-agent') + 1);
    expect(ids[ids.indexOf('revision-guard-agent') + 1]).toBe('lint-node');
    expect(ids[ids.indexOf('lint-node') + 1]).toBe('multi-review-agent');
    expect(ids[ids.indexOf('multi-review-agent') + 1]).toBe('completeness-verify-node');
    // route 是环 through——其后进提取段（W1a accept 自然前进语义，不再是链尾）。
    expect(ids[ids.indexOf('completeness-verify-node') + 1]).toBe('route-agent');
    // 提取段顺序：world×5 → merge → emotion → promise → arc → summary → storytime → mention →
    // story-sync → feedback-ledger（E10 终态一次写——三输入在 E 段末点齐）。
    expect(ids.slice(ids.indexOf('route-agent') + 1)).toEqual([
      'world-extractor-physical',
      'world-extractor-cognitive',
      'world-extractor-emotional',
      'world-extractor-relational',
      'world-extractor-factional',
      'world-merge-node',
      'emotion-verify-node',
      'promise-emergence-node',
      'arc-emergence-node',
      'chapter-summary-node',
      'storytime-drift-node',
      'mention-ledger-node',
      'story-sync-agent',
      'feedback-ledger-node',
    ]);
  });

  it('双环配置 = 规划环 [brief-compiler→brief-reviewer] cap 2 + 自审环 [revision-optimizer→route] cap 3', () => {
    expect(CHAPTER_CHAIN_LOOPS).toEqual([
      { from: 'brief-compiler-node', through: 'brief-reviewer-node', cap: 2 },
      { from: 'revision-optimizer-node', through: 'route-agent', cap: 3 },
    ]);
  });

  it('两环切片约束（from<=through）+ 环体成员——自审环 7 节点含写手（AC5 环体成员钉死）', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const ids = chain.map((c) => c.id);
    for (const loop of CHAPTER_CHAIN_LOOPS) {
      const fromIdx = ids.indexOf(loop.from);
      const throughIdx = ids.indexOf(loop.through);
      expect(fromIdx).toBeGreaterThanOrEqual(0);
      expect(throughIdx).toBeGreaterThan(fromIdx);
    }
    // 自审环体 [revision-optimizer..route] = 7 节点（C1-C7 含写手——环回时写手重跑 = 环内改稿执行者）。
    const auditFrom = ids.indexOf('revision-optimizer-node');
    const auditThrough = ids.indexOf('route-agent');
    expect(ids.slice(auditFrom, auditThrough + 1)).toEqual([
      'revision-optimizer-node',
      'draft-writer-agent',
      'revision-guard-agent',
      'lint-node',
      'multi-review-agent',
      'completeness-verify-node',
      'route-agent',
    ]);
    // 规划环体 [brief-compiler..brief-reviewer] = 2 节点。
    const planFrom = ids.indexOf('brief-compiler-node');
    const planThrough = ids.indexOf('brief-reviewer-node');
    expect(ids.slice(planFrom, planThrough + 1)).toEqual([
      'brief-compiler-node',
      'brief-reviewer-node',
    ]);
    // 提取段在自审环外（环回零重跑——AC5 环瘦身）。
    expect(ids.indexOf('world-extractor-physical')).toBeGreaterThan(auditThrough);
    expect(ids.indexOf('feedback-ledger-node')).toBeGreaterThan(auditThrough);
  });

  it('checkpointStage 标注：brief→brief-reviewer（A2 后）/ draft→draft-writer（挂起动态 pause 载体）/ revision-guard 动态 / final→route；brief-compiler 无 stage', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const stageOf = (id: string) => chain.find((c) => c.id === id)?.checkpointStage;
    expect(stageOf('brief-compiler-node')).toBeUndefined(); // brief 停点挪 A2（design §1）
    expect(stageOf('brief-reviewer-node')).toBe('brief');
    expect(stageOf('revision-optimizer-node')).toBeUndefined();
    // W2：draft 退役 scheduled 停点（deriveCheckpointPolicy 不含），但声明保留——挂起动态 pause +
    // #93 草稿档案落盘都挂本 stage fire。
    expect(stageOf('draft-writer-agent')).toBe('draft');
    expect(stageOf('revision-guard-agent')).toBe('revision-guard'); // 动态（soft-violation 才 pause）
    expect(stageOf('lint-node')).toBeUndefined();
    expect(stageOf('multi-review-agent')).toBeUndefined();
    expect(stageOf('completeness-verify-node')).toBeUndefined();
    // W2：route 重映射 'final'（终稿人审——route accept 后、E 段前；旧 'verdict' 停点退役）。
    expect(stageOf('route-agent')).toBe('final');
    for (const id of [
      'world-extractor-physical',
      'world-merge-node',
      'emotion-verify-node',
      'promise-emergence-node',
      'arc-emergence-node',
      'chapter-summary-node',
      'storytime-drift-node',
      'mention-ledger-node',
      'story-sync-agent',
      'feedback-ledger-node',
    ]) {
      expect(stageOf(id), id).toBeUndefined(); // 提取段零 checkpoint（design §1）
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. 节点契约形态
// ════════════════════════════════════════════════════════════════════════════

describe('createChapterChainNodes — 节点契约', () => {
  it('每节点带 contract（非 null）+ 唯一 nodeId', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    for (const def of chain) {
      expect(def.node.contract).not.toBeNull();
    }
    // 唯一 nodeId（链内唯一标识——写手单位置无重复 id，M3 单位置形态）
    const nodeIds = chain.map((c) => c.node.contract?.nodeId);
    expect(new Set(nodeIds).size).toBe(23);
  });

  it('brief-compiler 读 chapter_brief_input+scene_graph → owns chapter_brief', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const brief = chain.find((c) => c.id === 'brief-compiler-node')!;
    expect(brief.node.contract?.producedArtifactKeys).toContain('chapter_brief');
    expect(brief.node.contract?.requiredArtifactKeys).toEqual([
      'chapter_brief_input',
      'scene_graph',
    ]);
  });

  it('brief-reviewer 读 chapter_brief → owns plan_review（W1c 工厂接线）', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const reviewer = chain.find((c) => c.id === 'brief-reviewer-node')!;
    expect(reviewer.node.contract?.nodeId).toBe('brief-reviewer-node');
    expect(reviewer.node.contract?.requiredArtifactKeys).toEqual(['chapter_brief']);
    expect(reviewer.node.contract?.producedArtifactKeys).toEqual(['plan_review']);
  });

  it('revision-optimizer requiredArtifactKeys=[]（写手前链位——首圈 no-op 不读稿不 blocked）→ may-produce revision_intent/optimizer_failed', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const optimizer = chain.find((c) => c.id === 'revision-optimizer-node')!;
    expect(optimizer.node.contract?.nodeId).toBe('revision-optimizer-node');
    // W1d 位调整：optimizer 在写手前，draft.initial 不进 required（进则首圈 DAG blocked）。
    expect(optimizer.node.contract?.requiredArtifactKeys).toEqual([]);
    expect(optimizer.node.contract?.producedArtifactKeys).toEqual([
      'revision_intent',
      'optimizer_failed',
    ]);
  });

  it('draft-writer 读 chapter_brief+scene_graph+settings_context → owns draft.initial（+may-produce 简报/申报/未完成输出）', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const dw = chain.find((c) => c.id === 'draft-writer-agent')!;
    // Story 8.4 A2/A9：createWriterNode 两阶段；research_brief/cast_declaration 是 may-produce
    //（mutate 写；降级路径写 degraded 形态——mirror revision_guard 先例）。
    expect(dw.node.contract?.producedArtifactKeys).toEqual([
      'draft.initial',
      'research_brief',
      'cast_declaration',
      WRITER_OUTPUT_KEY,
    ]);
  });

  it('Story 7.2：revision-guard 读 draft.initial → owns draft.initial + revision_guard + checkpointStage=revision-guard', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const guard = chain.find((c) => c.id === 'revision-guard-agent')!;
    expect(guard.checkpointStage).toBe('revision-guard');
    expect(guard.node.contract?.requiredArtifactKeys).toEqual(['draft.initial']);
    expect(guard.node.contract?.producedArtifactKeys).toEqual(['draft.initial', 'revision_guard']);
    expect(guard.node.contract?.sideEffects).toContain('call_model');
  });

  it('C1.2：lint-node 读 draft.initial → owns lint_report + 无 checkpointStage + 纯代码零副作用', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const ln = chain.find((c) => c.id === 'lint-node')!;
    expect(ln).toBeDefined();
    expect(ln.checkpointStage).toBeUndefined();
    expect(ln.node.contract?.requiredArtifactKeys).toEqual(['draft.initial']);
    expect(ln.node.contract?.producedArtifactKeys).toEqual(['lint_report']);
    expect(ln.node.contract?.sideEffects).toEqual([]);
  });

  it('W0-3 断链级适配：multi-review requiredArtifactKeys 无 story.sync（story-sync 后移 E9）', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const review = chain.find((c) => c.id === 'multi-review-agent')!;
    expect(review.node.contract?.requiredArtifactKeys).toEqual([
      'draft.initial',
      'scene_graph',
      'chapter_brief',
    ]);
    expect(review.node.contract?.requiredArtifactKeys).not.toContain('story.sync');
    // story-sync 在 route 后（提取段 E9）——multi-review（C5）先跑。
    const ids = chain.map((c) => c.id);
    expect(ids.indexOf('multi-review-agent')).toBeLessThan(ids.indexOf('story-sync-agent'));
  });

  it('world-extractor 读 draft.initial+scene_graph → owns world_events.<axis>（5 轴）', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const axes = ['physical', 'cognitive', 'emotional', 'relational', 'factional'];
    for (const axis of axes) {
      const node = chain.find((c) => c.id === `world-extractor-${axis}`)!;
      expect(node).toBeDefined();
      expect(node.node.contract?.nodeId).toBe(`world-extractor-${axis}`);
      expect(node.node.contract?.requiredArtifactKeys).toEqual(['draft.initial', 'scene_graph']);
      expect(node.node.contract?.producedArtifactKeys).toEqual([`world_events.${axis}`]);
      expect(node.node.contract?.sideEffects).toContain('call_model');
    }
  });

  it('world-merge 读 5 轴 world_events → owns world_state.events', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const wm = chain.find((c) => c.id === 'world-merge-node')!;
    expect(wm.node.contract?.requiredArtifactKeys).toEqual([
      'world_events.physical',
      'world_events.cognitive',
      'world_events.emotional',
      'world_events.relational',
      'world_events.factional',
    ]);
    expect(wm.node.contract?.producedArtifactKeys).toEqual(['world_state.events']);
  });

  it('提取段家族契约（emotion/promise/arc/summary/storytime/mention/story-sync/feedback-ledger）无 checkpointStage', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const eNodes = [
      'emotion-verify-node',
      'promise-emergence-node',
      'arc-emergence-node',
      'chapter-summary-node',
      'storytime-drift-node',
      'mention-ledger-node',
      'story-sync-agent',
      'feedback-ledger-node',
    ];
    for (const id of eNodes) {
      expect(chain.find((c) => c.id === id)?.checkpointStage, id).toBeUndefined();
    }
    expect(
      chain.find((c) => c.id === 'emotion-verify-node')?.node.contract?.requiredArtifactKeys,
    ).toEqual([]);
    expect(
      chain.find((c) => c.id === 'chapter-summary-node')?.node.contract?.requiredArtifactKeys,
    ).toEqual([]);
    expect(
      chain.find((c) => c.id === 'storytime-drift-node')?.node.contract?.requiredArtifactKeys,
    ).toEqual([]);
  });

  it('mention-ledger 读 draft.initial+scene_graph → owns mention_signals + persist_artifact', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const ml = chain.find((c) => c.id === 'mention-ledger-node')!;
    expect(ml.node.contract?.requiredArtifactKeys).toEqual(['draft.initial', 'scene_graph']);
    expect(ml.node.contract?.producedArtifactKeys).toEqual(['mention_signals']);
    expect(ml.node.contract?.sideEffects).toContain('persist_artifact');
  });

  it('storySync 读 draft.initial → owns story.sync', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const ss = chain.find((c) => c.id === 'story-sync-agent')!;
    expect(ss.node.contract?.requiredArtifactKeys).toEqual(['draft.initial']);
    expect(ss.node.contract?.producedArtifactKeys).toEqual(['story.sync']);
  });

  it('route 读 review.latest+chapter_brief+draft.initial → owns route_decision', () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const rt = chain.find((c) => c.id === 'route-agent')!;
    expect(rt.node.contract?.producedArtifactKeys).toEqual(['route_decision']);
    expect(rt.node.contract?.requiredArtifactKeys).toEqual([
      'review.latest',
      'chapter_brief',
      'draft.initial',
    ]);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 5. storySync 新 key（5.1c 对齐）+ Story 6.5 收缩（foreshadow 提取移除）
// ════════════════════════════════════════════════════════════════════════════

describe('createChapterChainNodes — storySync 读 draft.initial（6.5 收缩：foreshadow 提取移除）', () => {
  it('读 draft.initial.text → 产 story.sync（rules 现无提取，patches 空——CR-E7 防线）', async () => {
    const chain = createChapterChainNodes(noopGenerate, undefined, makeSession());
    const ss = chain.find((c) => c.id === 'story-sync-agent')!;

    const result = await ss.node.run({
      run: makeRun({
        'draft.initial': { chapterId: 'ch_1', text: '他取出一把铜钥匙。' },
      }),
      requirement: '',
    });

    expect(result.stateKey).toBe('story.sync');
    const artifact = result.artifact as { patches: unknown[] };
    expect(artifact.patches).toEqual([]);
  });

  it('P1-1：项目启用 atlas.json 且章节 accept 后非破坏性生成 atlas_sync_propose 候选，绝不直接改写 maps/atlas.json', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-atlas-sync-prop-'));
    try {
      mkdirSync(path.join(dir, 'maps'), { recursive: true });
      const initialAtlas = JSON.stringify({
        schemaVersion: 1,
        projectId: 'proj-sync',
        revision: 3,
        history: [],
        receipts: {},
        domains: {
          d1: {
            version: 1,
            domainId: 'd1',
            title: 'World',
            geometryKind: 'topology',
            dimension: 2,
            capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
            ruleRefs: [],
          },
        },
        frames: {},
        floors: {},
        objects: {
          locGate: {
            version: 1,
            objectId: 'locGate',
            kind: 'building',
            title: '南城门',
            locationId: 'loc-gate',
            domainId: 'd1',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        connections: {},
        maps: {},
        layers: {},
        features: {},
        bindings: {},
        assets: {},
      });
      const atlasPath = path.join(dir, 'maps', 'atlas.json');
      writeFileSync(atlasPath, initialAtlas, 'utf8');

      // 1. 未 accept → 跳过
      const unaccepted = await proposePostAcceptAtlasSync({
        projectPath: dir,
        episodeId: 'ep1',
        artifacts: {
          route_decision: { decision: 'auto_revise' },
          'world_events.physical': {
            patches: [
              {
                subjectId: 'locGate',
                path: '/damage',
                op: 'replace',
                value: '坍塌',
                summary: '南城门被破城槌撞塌',
              },
            ],
          },
        },
      });
      expect(unaccepted).toEqual({ status: 'skipped-not-accepted', candidates: [] });

      // 2. accept 后 → 生成候选但不直接写入 maps/atlas.json
      const proposedCalls: Array<{ locationObjectId: string; revision: number }> = [];
      const accepted = await proposePostAcceptAtlasSync({
        projectPath: dir,
        episodeId: 'ep1',
        artifacts: {
          route_decision: { decision: 'accept_as_truth' },
          chapter_accept: { chapterId: 'ch1' },
          'world_events.physical': {
            patches: [
              {
                subjectId: 'locGate',
                path: '/damage',
                op: 'replace',
                value: '坍塌',
                summary: '南城门被破城槌撞塌',
              },
            ],
          },
        },
        propose: async (candidate, revision) => {
          proposedCalls.push({ locationObjectId: candidate.locationObjectId, revision });
        },
      });

      expect(accepted.status).toBe('dispatched-for-review');
      expect(accepted.candidates).toHaveLength(1);
      expect(accepted.candidates[0]).toMatchObject({
        locationObjectId: 'locGate',
        locationTitle: '南城门',
        suggestedIntent: 'story_change',
      });
      expect(proposedCalls).toEqual([{ locationObjectId: 'locGate', revision: 3 }]);
      expect(readFileSync(atlasPath, 'utf8')).toBe(initialAtlas); // 绝不自动改图
    } finally {
      rmBestEffort(dir);
    }
  });
});
