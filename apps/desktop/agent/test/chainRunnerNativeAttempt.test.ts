import { describe, expect, it, vi } from 'vitest';
import type { ChainNodeDef, RunChainDeps } from '../src/contracts/run';
import { NATIVE_CHAIN_EXECUTION_KEY, runChain } from '../src/runtime/chainRunner';
import { currentChainNodeScope } from '../src/runtime/chainNodeScope';
import { WRITER_OUTPUT_KEY } from '../src/nodes/writer-node';
import type { SessionState } from '../src/types';

function makeSession(): SessionState {
  return {
    id: 'sess_native_attempt',
    agentName: 'director',
    projectPath: '/test/native-attempt-project',
    status: 'idle',
    messages: [],
    children: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeDeps(signal: AbortSignal = new AbortController().signal): RunChainDeps {
  return {
    generate: vi.fn(async () => ({ content: '', finishReason: 'stop' })),
    sessionContext: makeSession(),
    signal,
  };
}

const NATIVE_SCOPE = {
  parentSessionId: 'parent_sess_1',
  executionKey: 'chapter:parent_sess_1',
};

describe('runChain native execution attempt tracking on error and continuation', () => {
  it('marks failed: true on isErrorArtifact and advances attempt to revision 2 on resume', async () => {
    const attempts: number[] = [];
    let shouldFail = true;
    const chain: ChainNodeDef[] = [
      {
        id: 'brief-compiler-node',
        node: {
          contract: null,
          async run() {
            return { stateKey: 'chapter_brief', artifact: { goal: 'test' } };
          },
        },
      },
      {
        id: 'draft-writer-agent',
        node: {
          contract: null,
          async run() {
            attempts.push(currentChainNodeScope()?.nativeExecution?.attempt ?? -1);
            if (shouldFail) {
              shouldFail = false;
              return {
                stateKey: 'draft-writer-agent',
                artifact: { error: true, nodeId: 'draft-writer-agent', message: 'provider failed' },
              };
            }
            return {
              stateKey: 'draft.initial',
              artifact: { title: 'Ch1', text: 'prose body', wordCount: 2 },
            };
          },
        },
      },
    ];

    const first = await runChain(
      { chain, initialArtifacts: {}, requirement: 'ep1', nativeChainScope: NATIVE_SCOPE },
      makeDeps(),
    );
    expect(first.status).toBe('error');
    expect(attempts).toEqual([1]);
    const firstExec = first.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as {
      nodes: Record<string, { attempt: number; completed: boolean; failed?: boolean }>;
    };
    expect(firstExec.nodes['draft-writer-agent']).toEqual({
      attempt: 1,
      completed: false,
      failed: true,
    });

    const resumed = await runChain(
      {
        chain,
        initialArtifacts: structuredClone(first.artifacts),
        resumedCompletedNodes: first.completedNodes,
        requirement: 'ep1',
        nativeChainScope: NATIVE_SCOPE,
      },
      makeDeps(),
    );
    expect(resumed.status).toBe('completed');
    expect(attempts).toEqual([1, 2]);
    const resumedExec = resumed.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as {
      nodes: Record<string, { attempt: number; completed: boolean; failed?: boolean }>;
    };
    expect(resumedExec.nodes['draft-writer-agent']).toEqual({ attempt: 2, completed: true });
    expect(resumed.artifacts['draft-writer-agent']).toBeUndefined();
  });

  it('preserves the same attempt without setting failed: true on isWriterOutputIncomplete', async () => {
    const attempts: number[] = [];
    let incompleteOnce = true;
    const chain: ChainNodeDef[] = [
      {
        id: 'draft-writer-agent',
        checkpointStage: 'draft',
        node: {
          contract: null,
          async run() {
            attempts.push(currentChainNodeScope()?.nativeExecution?.attempt ?? -1);
            if (incompleteOnce) {
              incompleteOnce = false;
              return {
                stateKey: WRITER_OUTPUT_KEY,
                artifact: {
                  version: 1,
                  status: 'incomplete',
                  reason: 'output-limit',
                  rawContent: 'partial prose...',
                  continuations: 0,
                  updatedAt: 1,
                },
              };
            }
            return {
              stateKey: 'draft.initial',
              artifact: { title: 'Ch1', text: 'completed prose', wordCount: 2 },
            };
          },
        },
      },
    ];

    const paused = await runChain(
      { chain, initialArtifacts: {}, requirement: 'ep1', nativeChainScope: NATIVE_SCOPE },
      makeDeps(),
    );
    expect(paused.status).toBe('paused');
    expect(attempts).toEqual([1]);
    const pausedExec = paused.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as {
      nodes: Record<string, { attempt: number; completed: boolean; failed?: boolean }>;
    };
    expect(pausedExec.nodes['draft-writer-agent']).toEqual({ attempt: 1, completed: false });

    const resumed = await runChain(
      {
        chain,
        initialArtifacts: structuredClone(paused.artifacts),
        resumedCompletedNodes: paused.completedNodes,
        requirement: 'ep1',
        nativeChainScope: NATIVE_SCOPE,
      },
      makeDeps(),
    );
    expect(resumed.status).toBe('completed');
    expect(attempts).toEqual([1, 1]);
  });

  it('advances legacy error snapshots lacking failed field when node error artifact is present, without disturbing crash snapshots without error artifact', async () => {
    const attemptsLegacyErr: number[] = [];
    const attemptsCrash: number[] = [];
    const makeWriterChain = (sink: number[]): ChainNodeDef[] => [
      {
        id: 'draft-writer-agent',
        node: {
          contract: null,
          async run() {
            sink.push(currentChainNodeScope()?.nativeExecution?.attempt ?? -1);
            return {
              stateKey: 'draft.initial',
              artifact: { title: 'Ch1', text: 'recovered prose', wordCount: 2 },
            };
          },
        },
      },
    ];

    const baseLegacyExec = {
      version: 1 as const,
      projectPath: '/test/native-attempt-project',
      parentSessionId: NATIVE_SCOPE.parentSessionId,
      executionKey: NATIVE_SCOPE.executionKey,
      nodes: {
        'draft-writer-agent': { attempt: 1, completed: false },
      },
      loops: {},
    };

    // Legacy snapshot from error run: no `failed` flag, but carries node error artifact -> advances to attempt 2.
    const legacyErrSnap = await runChain(
      {
        chain: makeWriterChain(attemptsLegacyErr),
        initialArtifacts: {
          [NATIVE_CHAIN_EXECUTION_KEY]: structuredClone(baseLegacyExec),
          'draft-writer-agent': {
            error: true,
            nodeId: 'draft-writer-agent',
            message: 'legacy timeout',
          },
        },
        requirement: 'ep1',
        nativeChainScope: NATIVE_SCOPE,
      },
      makeDeps(),
    );
    expect(legacyErrSnap.status).toBe('completed');
    expect(attemptsLegacyErr).toEqual([2]);

    // Mid-node hard crash / abort snapshot: no `failed` flag and no error artifact -> keeps attempt 1.
    const crashSnap = await runChain(
      {
        chain: makeWriterChain(attemptsCrash),
        initialArtifacts: {
          [NATIVE_CHAIN_EXECUTION_KEY]: structuredClone(baseLegacyExec),
        },
        requirement: 'ep1',
        nativeChainScope: NATIVE_SCOPE,
      },
      makeDeps(),
    );
    expect(crashSnap.status).toBe('completed');
    expect(attemptsCrash).toEqual([1]);
  });

  it('does not mark failed: true when a node throws and preserves attempt 1 on resume (including legacy threw: artifacts)', async () => {
    const attempts: number[] = [];
    let shouldThrow = true;
    const chain: ChainNodeDef[] = [
      {
        id: 'plan-review',
        node: {
          contract: null,
          async run() {
            attempts.push(currentChainNodeScope()?.nativeExecution?.attempt ?? -1);
            if (shouldThrow) {
              shouldThrow = false;
              throw new Error('controlled interruption after committed model answer');
            }
            return { stateKey: 'plan', artifact: { verdict: 'pass' } };
          },
        },
      },
    ];

    const interrupted = await runChain(
      { chain, initialArtifacts: {}, requirement: 'ep1', nativeChainScope: NATIVE_SCOPE },
      makeDeps(),
    );
    expect(interrupted.status).toBe('error');
    expect(attempts).toEqual([1]);
    const interruptedExec = interrupted.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as {
      nodes: Record<string, { attempt: number; completed: boolean; failed?: boolean }>;
    };
    expect(interruptedExec.nodes['plan-review']).toEqual({ attempt: 1, completed: false });

    const resumed = await runChain(
      {
        chain,
        initialArtifacts: structuredClone(interrupted.artifacts),
        resumedCompletedNodes: interrupted.completedNodes,
        requirement: 'ep1',
        nativeChainScope: NATIVE_SCOPE,
      },
      makeDeps(),
    );
    expect(resumed.status).toBe('completed');
    expect(attempts).toEqual([1, 1]);
    const resumedExec = resumed.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as {
      nodes: Record<string, { attempt: number; completed: boolean; failed?: boolean }>;
    };
    expect(resumedExec.nodes['plan-review']).toEqual({ attempt: 1, completed: true });
  });

  it('retryDerived advances a failed derived node once via chainRunner (attempt 1 -> 2, not 3)', async () => {
    const { CHAPTER_CHAIN_NODE_IDS } = await import('./nativeChapterChainFixture');
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { scriptedNativePorts } = await import('./scriptedNativeFixtures');
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { rmBestEffort } = await import('./rmBestEffort');

    const projectPath = mkdtempSync(join(tmpdir(), 'retry-derived-attempt-'));
    try {
      writeFileSync(
        join(projectPath, 'project.yaml'),
        JSON.stringify({ meta: { theme: 'fixture' }, novel: { chapters: [] } }),
      );
      const targetDerivedNode = 'feedback-ledger-node';
      const completedBeforeTarget = CHAPTER_CHAIN_NODE_IDS.filter((id) => id !== targetDerivedNode);
      let persistedSnapshot: Record<string, unknown> | undefined;
      let storedCheckpoint: Record<string, unknown> | undefined;
      const basePorts = scriptedNativePorts(
        vi.fn(async () => ({ content: '', finishReason: 'stop' })),
      );

      const runtime = createWorkflowRuntime({
        nativeDialogue: {
          ...basePorts,
          readNativeChapterCheckpoint: async (input) =>
            storedCheckpoint
              ? {
                  ref: {
                    projectPath: input.projectPath,
                    parentSessionId: input.parentSessionId,
                    runId: String(storedCheckpoint.runId),
                    revision: 1,
                    snapshotHash: 'h1',
                  },
                  stage: 'final',
                  snapshot: storedCheckpoint,
                }
              : null,
          persistNativeChapterCheckpoint: async (input) => {
            persistedSnapshot = input.snapshot as Record<string, unknown>;
            storedCheckpoint = persistedSnapshot;
            return {
              ref: {
                projectPath: input.projectPath,
                parentSessionId: input.parentSessionId,
                runId: String((input.snapshot as { runId?: string }).runId ?? 'run-derived-1'),
                revision: 2,
                snapshotHash: 'h2',
              },
            };
          },
          consumeNativeChapterCheckpoint: async () => ({
            abort: new AbortController().signal,
            release: async () => {},
            finish: async () => {},
          }),
          readNativeOperation: async (input) => ({
            status: 'qualified' as const,
            operation: {
              projectPath: input.projectPath,
              sessionId: input.sessionId,
              originalRequestId: input.originalRequestId,
            },
          }),
          readNativeReadContext: async (input) => ({
            status: 'qualified' as const,
            context: {
              version: 1,
              projectPath: input.projectPath,
              sessionId: input.sessionId,
              workId: 'w1',
              originalRequestId: input.originalRequestId,
              h: { kind: 'whole-book-author-plan' },
              t: { kind: 'unknown', reason: 'fixture' },
              pov: { kind: 'author' },
              target: { episodeId: input.episodeId },
              presentationOrder: {
                orderedEpisodeIds: [input.episodeId],
                witnessSha256: '0'.repeat(64),
              },
              provenance: { source: 'native-question', questionEntryId: '1', answerEntryId: '2' },
              contextSha256: input.expectedContextSha256 ?? '1'.repeat(64),
              binding: {
                originalBindingHash: '2'.repeat(64),
                inputEntryId: '1',
                inputSha256: '3'.repeat(64),
                sourceWitnessSha256: '4'.repeat(64),
                question: {
                  projectPath: input.projectPath,
                  sessionId: input.sessionId,
                  conversationId: '1',
                  entryId: '1',
                  questionId: 'q1',
                  sha256: '5'.repeat(64),
                },
                answerEntryId: '2',
              },
            },
          }),
          createNativeChapterSourceValidator: async () => ({
            bindOperation: async () => {},
            validateSource: async () => {},
            assertCurrent: async () => {},
            assertCurrentForRead: async () => {},
          }),
        } as never,
      });
      const parent = runtime.createSession({ agentName: 'creative-director', projectPath });
      const executionKey = `chapter:${parent.id}`;
      storedCheckpoint = {
        runId: 'run-derived-1',
        status: 'paused',
        currentNodeId: targetDerivedNode,
        projectPath,
        completedNodes: completedBeforeTarget,
        pendingNodes: [targetDerivedNode],
        artifacts: {
          chapter_brief_input: { episodeId: 'ep1' },
          episode_outlines: [{ id: 'ep1', title: 'Ch1' }],
          scene_graph: { nodes: [], edges: [] },
          chapter_brief: { goal: 'g' },
          'draft.initial': { title: 'Ch1', text: 'body', wordCount: 4, chapterId: 'ch_1' },
          route_decision: { decision: 'accept_as_truth', reason: 'ok' },
          chapter_accept: { chapterId: 'ch_1', runId: 'run-derived-1' },
          native_manual_pre_extraction_landing: {
            result: { ok: true, metadata: { type: 'workbench-chapter-landed', applied: true } },
          },
          read_context: {
            context: {
              version: 1,
              projectPath,
              sessionId: parent.id,
              workId: 'w1',
              originalRequestId: 'req-1',
              h: { kind: 'whole-book-author-plan' },
              t: { kind: 'unknown', reason: 'fixture' },
              pov: { kind: 'author' },
              target: { episodeId: 'ep1' },
              presentationOrder: { orderedEpisodeIds: ['ep1'], witnessSha256: '0'.repeat(64) },
              provenance: { source: 'native-question', questionEntryId: '1', answerEntryId: '2' },
              contextSha256: '1'.repeat(64),
              binding: {
                originalBindingHash: '2'.repeat(64),
                inputEntryId: '1',
                inputSha256: '3'.repeat(64),
                sourceWitnessSha256: '4'.repeat(64),
                question: {
                  projectPath,
                  sessionId: parent.id,
                  conversationId: '1',
                  entryId: '1',
                  questionId: 'q1',
                  sha256: '5'.repeat(64),
                },
                answerEntryId: '2',
              },
            },
          },
          native_chapter_operation: {
            source: 'chapter-chain',
            attempt: 1,
            local: true,
            invocationKey: executionKey,
            operation: { projectPath, sessionId: parent.id, originalRequestId: 'req-1' },
          },
          [NATIVE_CHAIN_EXECUTION_KEY]: {
            version: 1,
            projectPath,
            parentSessionId: parent.id,
            executionKey,
            nodes: {
              ...Object.fromEntries(
                completedBeforeTarget.map((id) => [id, { attempt: 1, completed: true }]),
              ),
              [targetDerivedNode]: { attempt: 1, completed: false, failed: true },
            },
            loops: {
              [JSON.stringify(['brief-compiler-node', 'brief-reviewer-node'])]: {
                from: 'brief-compiler-node',
                through: 'brief-reviewer-node',
                cap: 2,
                count: 0,
              },
              [JSON.stringify(['revision-optimizer-node', 'route-agent'])]: {
                from: 'revision-optimizer-node',
                through: 'route-agent',
                cap: 3,
                count: 0,
              },
            },
          },
        },
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
        errors: [],
      };

      await runtime.loadChainSnapshotForResume(parent.id, projectPath, 'run-derived-1');
      const summary = await runtime.runChapterChain(
        parent.id,
        {},
        { resume: { fromSnapshot: true }, retryDerived: true, requirement: 'ep1' },
      );
      expect(summary.status, JSON.stringify(summary.errors)).toBe('completed');
      const finalExec = (persistedSnapshot?.artifacts as Record<string, unknown>)?.[
        NATIVE_CHAIN_EXECUTION_KEY
      ] as { nodes: Record<string, { attempt: number; completed: boolean; failed?: boolean }> };
      expect(finalExec.nodes[targetDerivedNode]).toEqual({ attempt: 2, completed: true });
    } finally {
      rmBestEffort(projectPath);
    }
  });

  it('rejects non-boolean failed field in native_chain_execution with checkpoint-conflict', async () => {
    const chain: ChainNodeDef[] = [
      {
        id: 'draft-writer-agent',
        node: {
          contract: null,
          async run() {
            return { stateKey: 'draft.initial', artifact: { text: 'ok' } };
          },
        },
      },
    ];
    await expect(
      runChain(
        {
          chain,
          initialArtifacts: {
            [NATIVE_CHAIN_EXECUTION_KEY]: {
              version: 1,
              projectPath: '/test/native-attempt-project',
              parentSessionId: NATIVE_SCOPE.parentSessionId,
              executionKey: NATIVE_SCOPE.executionKey,
              nodes: {
                'draft-writer-agent': { attempt: 1, completed: false, failed: 'yes' },
              },
              loops: {},
            },
          },
          requirement: 'ep1',
          nativeChainScope: NATIVE_SCOPE,
        },
        makeDeps(),
      ),
    ).rejects.toThrow('native-chain-execution:checkpoint-conflict');
  });
});
