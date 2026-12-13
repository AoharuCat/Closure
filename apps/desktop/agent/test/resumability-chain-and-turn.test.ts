import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ResearchBrief } from '@closure/shared-contracts';
import { runChain, summarizeRunSnapshot } from '../src/runtime/chainRunner';
import {
  ChainAbortedError,
  type ChainNodeDef,
  type NodeRunInput,
  type RunSnapshot,
} from '../src/contracts/run';
import {
  createWriterNode,
  PARTIAL_DRAFT_ARTIFACT_KEY,
  WRITER_OUTPUT_KEY,
  WRITER_READONLY_TOOL_IDS,
  type WriterArchiveIo,
} from './nativeWriterFixture';
import { createWorkflowRuntime as createFixtureRuntime } from './nativeWorkflowFixture';
import { createWorkflowRuntime as createRawWorkflowRuntime } from '../src/runtime/workflow';
import {
  setDurableRunBridge,
  __clearDurableRunBridgeForTest,
  type DurableRunBridge,
} from '../src/runtime/durableRunBridge';
import { RunStateStore } from '../src/runtime/runState';
import { addMessage, updateStatus } from '../src/agent/session';
import { closeDb } from '../src/agent/persistence';
import { rmBestEffort } from './rmBestEffort';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { GenerateResult } from '../src/provider/ipc-provider';
import type { StreamEvent, ToolDefinition } from '../src/types';

function makeChainDeps(signal = new AbortController().signal) {
  return {
    signal,
    generate: async () => {
      throw new Error('unexpected direct generate call');
    },
    sessionContext: {
      id: 'chain-child-session',
      projectPath: '/test-chain',
      agentName: 'chapter-chain',
      status: 'idle' as const,
      messages: [],
      children: [],
      createdAt: 1,
      updatedAt: 1,
    },
  };
}

describe('Phase 1 Resumability — runChain per-node snapshot & resumable mid-chain states', () => {
  it('persists snapshot via onStepPersist after every node without pausing auto-continue execution', async () => {
    const stepSnapshots: RunSnapshot[] = [];
    const checkpointCalls: string[] = [];

    const chain: ChainNodeDef[] = [
      {
        id: 'brief-compiler-node',
        checkpointStage: 'brief',
        node: {
          contract: null,
          run: async () => ({ stateKey: 'chapter_brief', artifact: { goal: '夜渡寒江' } }),
        },
      },
      {
        id: 'context-loader-node',
        node: {
          contract: null,
          run: async () => ({ stateKey: 'settings_context', artifact: '江面封冻设定' }),
        },
      },
      {
        id: 'draft-writer-agent',
        checkpointStage: 'draft',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'draft.initial',
            artifact: { title: '第一章', text: '寒江孤影。', wordCount: 5, chapterId: 'ch_1' },
          }),
        },
      },
    ];

    const checkpointSnapshots: RunSnapshot[] = [];
    const finalSnap = await runChain(
      {
        chain,
        initialArtifacts: {},
        requirement: '',
        onStepPersist: async (snap) => {
          stepSnapshots.push(structuredClone(snap));
        },
        onCheckpoint: async (stage, snap) => {
          checkpointCalls.push(stage);
          checkpointSnapshots.push(structuredClone(snap));
          return { action: 'continue' };
        },
      },
      makeChainDeps(),
    );

    expect(finalSnap.status).toBe('completed');
    expect(checkpointCalls).toEqual(['brief', 'draft']);
    // Non-checkpoint intermediate nodes persist via onStepPersist, while checkpoint nodes persist via onCheckpoint (zero double-writes, every node covered)
    expect(stepSnapshots.map((s) => s.completedNodes)).toEqual([
      ['brief-compiler-node', 'context-loader-node'],
    ]);
    expect(checkpointSnapshots.map((s) => s.completedNodes)).toEqual([
      ['brief-compiler-node'],
      ['brief-compiler-node', 'context-loader-node', 'draft-writer-agent'],
    ]);
  });

  it('marks mid-chain node error as resumable when >=1 node completed and skips completed nodes on resume', async () => {
    const persistedOnExit: RunSnapshot[] = [];
    const node1Spy = vi.fn(async () => ({ stateKey: 'chapter_brief', artifact: { goal: '伏击' } }));
    let node2ShouldFail = true;
    const node2Spy = vi.fn(async () => {
      if (node2ShouldFail) {
        return {
          stateKey: 'draft-writer-agent',
          artifact: { error: true, nodeId: 'draft-writer-agent', message: '502 Bad Gateway' },
        };
      }
      return {
        stateKey: 'draft.initial',
        artifact: { title: '第三章', text: '密林箭雨破空而至。', wordCount: 9, chapterId: 'ch_3' },
      };
    });
    const node3Spy = vi.fn(async () => ({
      stateKey: 'route_decision',
      artifact: { decision: 'accept_as_truth' },
    }));

    const chain: ChainNodeDef[] = [
      { id: 'brief-compiler-node', node: { contract: null, run: node1Spy } },
      { id: 'draft-writer-agent', node: { contract: null, run: node2Spy } },
      { id: 'route-agent', node: { contract: null, run: node3Spy } },
    ];

    const failedSnap = await runChain(
      {
        chain,
        initialArtifacts: {},
        requirement: '',
        onStepPersist: async (snap) => {
          persistedOnExit.push(structuredClone(snap));
        },
      },
      makeChainDeps(),
    );

    expect(failedSnap.status).toBe('error');
    expect(failedSnap.resumable).toBe(true);
    expect(failedSnap.failedNodeId).toBe('draft-writer-agent');
    expect(failedSnap.completedNodes).toEqual(['brief-compiler-node']);
    expect(node3Spy).not.toHaveBeenCalled();

    const lastPersisted = persistedOnExit.at(-1)!;
    expect(lastPersisted.status).toBe('error');
    expect(lastPersisted.resumable).toBe(true);
    expect(lastPersisted.failedNodeId).toBe('draft-writer-agent');

    const summary = summarizeRunSnapshot(failedSnap);
    expect(summary).toMatchObject({
      status: 'error',
      resumable: true,
      failedNodeId: 'draft-writer-agent',
      completedNodeCount: 1,
      completedNodes: ['brief-compiler-node'],
    });

    // Resume from snapshot: node 1 is skipped, node 2 & node 3 execute cleanly!
    node2ShouldFail = false;
    const resumedSnap = await runChain(
      {
        chain,
        initialArtifacts: structuredClone(failedSnap.artifacts),
        resumedCompletedNodes: failedSnap.completedNodes,
        requirement: '',
      },
      makeChainDeps(),
    );

    expect(resumedSnap.status).toBe('completed');
    expect(node1Spy).toHaveBeenCalledTimes(1);
    expect(node2Spy).toHaveBeenCalledTimes(2);
    expect(node3Spy).toHaveBeenCalledTimes(1);
    expect(resumedSnap.completedNodes).toEqual([
      'brief-compiler-node',
      'draft-writer-agent',
      'route-agent',
    ]);
  });

  it('marks 0-progress failure on the very first node (with no partial draft) as resumable: false', async () => {
    const chain: ChainNodeDef[] = [
      {
        id: 'brief-compiler-node',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'brief-compiler-node',
            artifact: { error: true, nodeId: 'brief-compiler-node', message: 'invalid input' },
          }),
        },
      },
    ];

    const snap = await runChain({ chain, initialArtifacts: {}, requirement: '' }, makeChainDeps());

    expect(snap.status).toBe('error');
    expect(snap.resumable).toBe(false);
    expect(snap.failedNodeId).toBe('brief-compiler-node');
  });

  it('preserves resumable snapshot on ChainAbortedError after >=1 completed node and evicts loop interior nodes before continue jump', async () => {
    const controller = new AbortController();
    const persistedSnapshots: RunSnapshot[] = [];
    let writerLap = 0;

    const chain: ChainNodeDef[] = [
      {
        id: 'brief-compiler-node',
        node: {
          contract: null,
          run: async () => ({ stateKey: 'chapter_brief', artifact: { goal: '破阵' } }),
        },
      },
      {
        id: 'draft-writer-agent',
        node: {
          contract: null,
          run: async () => {
            writerLap += 1;
            if (writerLap === 2) {
              controller.abort(new Error('author clicked stop during lap 2 rewrite'));
              const abortErr = new Error('Aborted');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            return {
              stateKey: 'draft.initial',
              artifact: { title: '第五章', text: '初稿内容', wordCount: 4, chapterId: 'ch_5' },
            };
          },
        },
      },
      {
        id: 'route-agent',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'route_decision',
            artifact:
              writerLap === 1
                ? { decision: 'auto_revise', revision_intent: { summary: '加强冲突' } }
                : { decision: 'accept_as_truth' },
          }),
        },
      },
    ];

    let caughtError: unknown;
    try {
      await runChain(
        {
          chain,
          loops: [{ from: 'draft-writer-agent', through: 'route-agent', cap: 2 }],
          initialArtifacts: {},
          requirement: '',
          onStepPersist: async (snap) => {
            persistedSnapshots.push(structuredClone(snap));
          },
        },
        makeChainDeps(controller.signal),
      );
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(ChainAbortedError);
    const abortedSnap = persistedSnapshots.at(-1)!;
    expect(abortedSnap.status).toBe('aborted');
    expect(abortedSnap.resumable).toBe(true);
    // Loop jump evicted draft-writer-agent & route-agent before lap 2 aborted, while keeping brief-compiler-node!
    expect(abortedSnap.completedNodes).toEqual(['brief-compiler-node']);
    expect(abortedSnap.revisionCount).toBe(1);

    // Resuming from abortedSnap re-runs draft-writer-agent (lap 2) without re-running brief-compiler-node
    const resumedSnap = await runChain(
      {
        chain,
        loops: [{ from: 'draft-writer-agent', through: 'route-agent', cap: 2 }],
        initialArtifacts: structuredClone(abortedSnap.artifacts),
        resumedCompletedNodes: abortedSnap.completedNodes,
        requirement: '',
      },
      makeChainDeps(),
    );
    expect(resumedSnap.status).toBe('completed');
    expect(writerLap).toBe(3);
  });
});

describe('Phase 1 Resumability — DurableRunBridge seal invariants on discard vs resumable states', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-chain-seal-'));
  });

  afterEach(() => {
    __clearDurableRunBridgeForTest();
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });

  it('seals durable chain run with cancelled on clearChainSnapshot and seals with failed on fresh overwrite of a resumable snapshot', async () => {
    const resumableErrorSnap: RunSnapshot = {
      runId: 'run_resumable_err',
      status: 'error',
      resumable: true,
      failedNodeId: 'draft-writer-agent',
      currentNodeId: 'draft-writer-agent',
      projectPath,
      completedNodes: ['brief-compiler-node'],
      pendingNodes: ['draft-writer-agent'],
      artifacts: { chapter_brief: { goal: '留存断点' } },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      errors: ['draft-writer-agent: network error'],
    };

    const sealCalls: Array<{ projectPath: string; parentSessionId: string; status: string }> = [];
    const cancelCalls: Array<{ projectPath: string; parentSessionId: string }> = [];
    const bridge: DurableRunBridge = {
      bindChainEffectScope: vi.fn(async () => ({ runId: 'd_1', segmentSeq: 1 })),
      unbindChainEffectScope: vi.fn(),
      persistChainCheckpoint: vi.fn(async () => {}),
      loadChainSnapshotForResume: vi.fn(async () => structuredClone(resumableErrorSnap)),
      sealChainRun: vi.fn(async (input) => {
        sealCalls.push(input);
      }),
      cancelChainRun: vi.fn(async (input) => {
        cancelCalls.push(input);
      }),
      resolveSessionProjectScope: vi.fn(() => projectPath),
    };
    setDurableRunBridge(bridge);

    const runState = new RunStateStore();
    const runtime = createRawWorkflowRuntime({
      runState,
      generate: async () => ({ content: 'ok', finishReason: 'stop' }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'auto' });

    // 1. Seed resumable snapshot into runState & explicitly discard via clearChainSnapshot -> cancels & seals 'cancelled'
    runState.setChainSnapshot(session.id, structuredClone(resumableErrorSnap));
    expect(runtime.getChainSnapshot(session.id)?.resumable).toBe(true);

    const cleared = runtime.clearChainSnapshot(session.id);
    expect(cleared).toBe(true);
    await vi.waitFor(() => {
      expect(cancelCalls).toHaveLength(1);
      expect(sealCalls).toEqual([
        { projectPath, parentSessionId: session.id, status: 'cancelled' },
      ]);
    });

    // 2. Seed resumable 'error' snapshot again, then start a FRESH runChapterChain (without resume) -> seals prior run 'failed' before starting fresh!
    sealCalls.length = 0;
    runState.setChainSnapshot(session.id, structuredClone(resumableErrorSnap));
    const abortFresh = new AbortController();
    abortFresh.abort(new Error('stop fresh run after pre-start seal check'));
    await runtime.runChapterChain(session.id, {}, { abort: abortFresh.signal }).catch(() => {});

    expect(sealCalls[0]).toEqual({
      projectPath,
      parentSessionId: session.id,
      status: 'failed',
    });
  });
});

describe('Phase 1 Resumability — WriterNode Phase 2 streaming partial draft protection (>=300 chars)', () => {
  const VALID_BRIEF: ResearchBrief = {
    plan: '雪夜潜入内城，先观察哨岗再接应线人',
    entries: [
      {
        ref: 'char-shen',
        kind: 'asset',
        key_facts: [{ fact: '沈夜佩短刃无声', source: '人物卡 char-shen' }],
      },
    ],
    issues: [],
    execution_plan: [{ scene_ref: 's_wall', beat_coverage: '潜入城墙', notes: '冷峻克制' }],
    deviations: [],
  };

  const VALID_DECLARATION = {
    synopsis: '沈夜冒雪翻越北垣，与线人老周完成密信交接。',
    present: [{ name: '沈夜' }, { name: '老周' }],
    mentioned: [],
  };

  function makeAllReadonlyTools(): Map<string, ToolDefinition> {
    return new Map(
      WRITER_READONLY_TOOL_IDS.map((id) => [
        id,
        {
          id,
          description: `fake readonly tool ${id}`,
          parameters: z.object({ q: z.string().optional() }),
          execute: vi.fn(async () => ({ title: id, output: `${id} ok` })),
        },
      ]),
    );
  }

  function makeMemoryArchive(): WriterArchiveIo {
    const store = new Map<string, unknown>();
    return {
      async read(_p, episodeId) {
        return (store.get(episodeId) as Awaited<ReturnType<WriterArchiveIo['read']>>) ?? null;
      },
      async write(_p, entry) {
        store.set(entry.episodeId, entry);
      },
    };
  }

  function makeWriterRun(): NodeRunInput {
    return {
      requirement: '',
      run: {
        runId: 'run_writer_partial',
        status: 'running',
        currentNodeId: 'draft-writer-agent',
        projectPath: '/test-writer',
        completedNodes: ['brief-compiler-node'],
        pendingNodes: ['draft-writer-agent'],
        artifacts: {
          chapter_brief: { goal: '雪夜交接密信' },
          chapter_brief_input: { episodeId: 'ep-7', brief: { goal: '雪夜交接密信' } },
          scene_graph: { nodes: [] },
          settings_context: '北境城防设定',
        },
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
      },
    };
  }

  it('saves partial draft (>=300 non-whitespace chars) on Phase 2 stream error and resumes seamlessly via <interrupted_partial_output>', async () => {
    const tools = makeAllReadonlyTools();
    const archiveIo = makeMemoryArchive();
    const partialProse = '北风卷着碎雪扑在城砖上，沈夜屏住呼吸贴紧垛口阴影。'.repeat(16); // >380 non-ws chars
    const partialEnvelopePrefix = `{"title":"第七章 夜雪北垣","text":"${partialProse}`;
    const resumeSuffix = `老周从暗门探出半张脸，将火漆密信塞入他掌心。","wordCount":420,"chapterId":"ch_7"}\n<DRAFT_READY>`;

    const seenPrompts: string[] = [];
    let callCount = 0;
    const generate = vi.fn<GenerateFn>(async (messages, _system, _tools, _signal, opts) => {
      callCount += 1;
      const lastMsg = messages.at(-1)?.content ?? '';
      seenPrompts.push(lastMsg);

      if (callCount === 1) {
        // Phase 1 research brief
        return {
          content: `${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`,
          finishReason: 'stop',
        };
      }
      if (callCount === 2) {
        // Phase 2 writing streams >300 chars and then drops network connection!
        opts?.onDelta?.({ type: 'text', delta: partialEnvelopePrefix });
        throw new Error('ECONNRESET: TLS socket disconnected mid-stream');
      }
      if (callCount === 3) {
        // Resume Phase 2 continuation
        return {
          content: resumeSuffix,
          finishReason: 'stop',
        };
      }
      // Call 4: Phase 2.5 cast declaration
      return {
        content: `${JSON.stringify(VALID_DECLARATION)}\n<CAST_DECLARATION_READY>`,
        finishReason: 'stop',
      };
    });

    const node = createWriterNode({
      generate,
      resolveTool: (id) => tools.get(id),
      archiveIo,
    });
    const input = makeWriterRun();

    // First run fails during Phase 2 streaming, returning error artifact while preserving partial draft
    const firstResult = await node.run(input);
    expect(firstResult.artifact).toMatchObject({
      error: true,
      nodeId: 'draft-writer-agent',
    });
    expect(input.run.partialDraftSaved).toBe(true);
    expect(input.run.artifacts[PARTIAL_DRAFT_ARTIFACT_KEY]).toMatchObject({
      text: partialEnvelopePrefix,
    });
    expect(input.run.artifacts[WRITER_OUTPUT_KEY]).toMatchObject({
      status: 'incomplete',
      reason: 'stream-interrupted',
      rawContent: partialEnvelopePrefix,
    });

    const snapSummary = summarizeRunSnapshot(input.run);
    expect(snapSummary.partialDraftSaved).toBe(true);
    expect(snapSummary.incompleteOutput).toMatchObject({
      reason: 'stream-interrupted',
      rawContent: partialEnvelopePrefix,
    });

    // Second run detects incomplete writer output, injects <interrupted_partial_output>, and completes!
    const secondResult = await node.run(input);
    expect(secondResult.stateKey).toBe('draft.initial');
    expect(seenPrompts[2]).toContain('<interrupted_partial_output>');
    expect(seenPrompts[2]).toContain(partialProse.slice(0, 40));

    const completedDraft = secondResult.artifact as {
      title: string;
      text: string;
      chapterId: string;
    };
    expect(completedDraft.title).toBe('第七章 夜雪北垣');
    expect(completedDraft.text).toContain('沈夜屏住呼吸贴紧垛口阴影');
    expect(completedDraft.text).toContain('老周从暗门探出半张脸');
    expect(input.run.artifacts[PARTIAL_DRAFT_ARTIFACT_KEY]).toBeUndefined();
    expect(input.run.partialDraftSaved).toBeUndefined();
    expect(input.run.artifacts[WRITER_OUTPUT_KEY]).toMatchObject({ status: 'completed' });
    expect(input.run.artifacts['cast_declaration']).toMatchObject({
      declaration: {
        synopsis: VALID_DECLARATION.synopsis,
      },
      source: 'declared',
    });
  });

  it('does NOT save partial draft when Phase 2 fails with fewer than 300 non-whitespace chars', async () => {
    const tools = makeAllReadonlyTools();
    const archiveIo = makeMemoryArchive();
    let callCount = 0;
    const generate = vi.fn<GenerateFn>(async (_messages, _system, _tools, _signal, opts) => {
      callCount += 1;
      if (callCount === 1) {
        return {
          content: `${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`,
          finishReason: 'stop',
        };
      }
      opts?.onDelta?.({ type: 'text', delta: '{"title":"第七章","text":"刚写二十个字就断网了' });
      throw new Error('503 Service Unavailable');
    });

    const node = createWriterNode({
      generate,
      resolveTool: (id) => tools.get(id),
      archiveIo,
    });
    const input = makeWriterRun();
    const res = await node.run(input);

    expect(res.artifact).toMatchObject({ error: true, nodeId: 'draft-writer-agent' });
    expect(input.run.partialDraftSaved).toBeUndefined();
    expect(input.run.artifacts[PARTIAL_DRAFT_ARTIFACT_KEY]).toBeUndefined();
    expect(input.run.artifacts[WRITER_OUTPUT_KEY]).toBeUndefined();
  });
});

describe('Phase 1 Resumability — WorkflowRuntime.streamMessage resumeTurn & attachment retry fix', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-turn-resume-'));
  });

  afterEach(() => {
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });

  it('avoids duplicate user bubbles when retrying a failed message that includes attachments', async () => {
    let attempt = 0;
    const generate = vi.fn<GenerateFn>(async (): Promise<GenerateResult> => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('upstream 502 error');
      }
      return { content: '已结合第一章附件完成润色建议。', finishReason: 'stop' };
    });

    const runtime = createFixtureRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'auto' });
    const events: StreamEvent[] = [];

    const attachments = [{ type: 'chapter' as const, id: 'ch_01', label: '第一章 雾港' }];

    // Attempt 1 fails -> throws upstream error after marking session.status === 'error'
    await expect(
      runtime.streamMessage({
        sessionId: session.id,
        content: '帮我检查这一章的开篇节奏',
        attachments,
        abortSignal: new AbortController().signal,
        sendEvent: (ev) => events.push(ev),
      }),
    ).rejects.toThrow('upstream 502 error');
    expect(runtime.getSession(session.id)?.status).toBe('error');

    // Attempt 2 retries with identical content + attachments (heuristic fallback without explicit resumeTurn)
    await runtime.streamMessage({
      sessionId: session.id,
      content: '帮我检查这一章的开篇节奏',
      attachments,
      abortSignal: new AbortController().signal,
      sendEvent: (ev) => events.push(ev),
    });

    const updated = runtime.getSession(session.id)!;
    expect(updated.status).toBe('completed');
    const realUserMsgs = updated.messages.filter((m) => m.role === 'user' && !m.kind);
    expect(realUserMsgs).toHaveLength(1);
    expect(realUserMsgs[0]!.content).toContain('帮我检查这一章的开篇节奏');
  });

  it('supports explicit resumeTurn: { mode: "continue" } from aborted state with aborted_partial output and from interrupted state', async () => {
    const capturedUserPrompts: string[] = [];
    const generate = vi.fn<GenerateFn>(async (messages): Promise<GenerateResult> => {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      capturedUserPrompts.push(lastUser?.content ?? '');
      return { content: '紧接前文：风雪终于在黎明前停歇。', finishReason: 'stop' };
    });

    const runtime = createFixtureRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'auto' });

    // Seed an aborted turn with an aborted_partial assistant tail (author clicked Stop mid-output, then Continue)
    addMessage(session.id, {
      id: 'user_turn_1',
      role: 'user',
      content: '请续写风雪夜归这一节的结尾',
      createdAt: Date.now() - 2000,
    });
    addMessage(session.id, {
      id: 'partial_assistant_1',
      role: 'assistant',
      kind: 'aborted_partial',
      content: '马蹄踏碎冰凌，城门楼上的灯笼在风雪中摇晃……',
      createdAt: Date.now() - 1000,
    });
    updateStatus(session.id, 'aborted');

    await runtime.streamMessage({
      sessionId: session.id,
      content: '',
      resumeTurn: { mode: 'continue', targetUserMessageId: 'user_turn_1' },
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });

    const afterAbortedContinue = runtime.getSession(session.id)!;
    expect(afterAbortedContinue.status).toBe('completed');
    expect(afterAbortedContinue.messages.filter((m) => m.role === 'user' && !m.kind)).toHaveLength(
      1,
    );
    expect(capturedUserPrompts[0]).toContain('<aborted_partial_output>');
    expect(capturedUserPrompts[0]).toContain('马蹄踏碎冰凌');

    // Now test crash-reconciled 'interrupted' turn continuation
    addMessage(session.id, {
      id: 'user_turn_2',
      role: 'user',
      content: '再给下一章列三个冲突备选',
      createdAt: Date.now(),
    });
    updateStatus(session.id, 'interrupted');

    await runtime.streamMessage({
      sessionId: session.id,
      content: '',
      resumeTurn: { mode: 'continue', targetUserMessageId: 'user_turn_2' },
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });

    const afterInterruptedContinue = runtime.getSession(session.id)!;
    expect(afterInterruptedContinue.status).toBe('completed');
    expect(
      afterInterruptedContinue.messages.filter((m) => m.role === 'user' && !m.kind),
    ).toHaveLength(2);
  });

  it('supports explicit resumeTurn: { mode: "rerun" } by truncating pure-dialogue tail and re-executing without duplicate user message', async () => {
    const generate = vi.fn<GenerateFn>(
      async (): Promise<GenerateResult> => ({
        content: '重新生成的完整大纲方案 B。',
        finishReason: 'stop',
      }),
    );

    const runtime = createFixtureRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'auto' });

    addMessage(session.id, {
      id: 'u_rerun',
      role: 'user',
      content: '给我一版紧凑的三幕式章纲',
      createdAt: Date.now() - 2000,
    });
    addMessage(session.id, {
      id: 'a_partial_old',
      role: 'assistant',
      kind: 'aborted_partial',
      content: '旧的半截作废草稿……',
      createdAt: Date.now() - 1000,
    });
    updateStatus(session.id, 'aborted');

    await runtime.streamMessage({
      sessionId: session.id,
      content: '',
      resumeTurn: { mode: 'rerun', targetUserMessageId: 'u_rerun' },
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });

    const updated = runtime.getSession(session.id)!;
    expect(updated.status).toBe('completed');
    expect(updated.messages.filter((m) => m.role === 'user' && !m.kind)).toHaveLength(1);
    expect(updated.messages.some((m) => m.id === 'a_partial_old')).toBe(false);
    expect(updated.messages.at(-1)?.content).toBe('重新生成的完整大纲方案 B。');
  });
});
