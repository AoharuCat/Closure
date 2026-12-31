import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  type ModelRef,
  type PiNativeOperationRef,
  type PiNativeToolCall,
} from '@closure/shared-contracts';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'https://physical.invalid/v1',
      apiKey: 'synthetic-not-a-real-key',
      capability: 'text',
      limits: { contextWindow: 32768, maxOutputTokens: 4096 },
    }),
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
  })),
);
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';

const hosts: ClosureDialogueHost[] = [];
const roots: string[] = [];

afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
  closeDb();
  while (roots.length) {
    const root = roots.pop()!;
    revokePath(root);
    rmSync(root, { recursive: true, force: true });
  }
});

const model = { keyId: 'owned', modelId: 'bounded' };
const occurrence = (call: PiNativeToolCall) => ({
  kind: 'live-tool' as const,
  sourceMessageId: call.sourceMessageId,
  callIndex: call.callIndex,
  callId: call.callId,
  toolName: call.toolName,
});

describe('BUG-P0-27: captureResearchManifest cross-turn chapter continuation witness', () => {
  it('allows same-turn direct lineage, verifies cross-turn continuation in-tx, and rejects missing/wrong/tampered witnesses', async () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), 'manifest-cont-'));
    roots.push(projectPath);
    allowPath(projectPath);
    const doc = createEmptyProjectDocument('Continuation Host', 'novel');
    doc.episode_outlines = [
      { id: 'ep-1', index: 0, title: '第一章' },
    ] as typeof doc.episode_outlines;
    doc.novel = { chapters: [{ id: 'ch-001', title: '第一章', sort_order: 0, sections: [] }] };
    saveProject(projectPath, doc);
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    });

    setTaskSlotResolver(() => ({ ...model, thinking: 'off' }));
    const tools = ['ask_author', 'write_chapter'].map((id) => ({
      id,
      description: id,
      parametersJson: { type: 'object' },
    }));
    const queryTool = {
      id: 'query_arc',
      description: 'Read arc',
      parametersJson: { type: 'object' },
    };
    const choices = [
      {
        episodeId: 'ep-1',
        selection: {
          version: 1 as const,
          hBoundary: 'whole-book-author-plan' as const,
          pov: 'author' as const,
        },
      },
    ];
    const question = { question: 'Choose scope', readContextChoices: choices };

    let phase: 'single' | 'double' | 'director' = 'single';
    let step = 0;
    let callSeq = 0;
    const usage = { promptTokens: 4, completionTokens: 2, totalTokens: 6 };
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        if (phase === 'director') {
          return { model: model.modelId, text: 'director done', finishReason: 'stop', usage };
        }
        const idx = step++;
        if (idx === 0) {
          return {
            model: model.modelId,
            text: '',
            finishReason: 'tool_use',
            usage,
            toolCalls: [
              { id: `ask-${++callSeq}`, name: 'ask_author', arguments: JSON.stringify(question) },
            ],
          };
        }
        if (idx === 1) {
          const calls =
            phase === 'double'
              ? [
                  {
                    id: `w-${++callSeq}`,
                    name: 'write_chapter',
                    arguments: JSON.stringify({ episodeId: 'ep-1' }),
                  },
                  {
                    id: `w-${++callSeq}`,
                    name: 'write_chapter',
                    arguments: JSON.stringify({ episodeId: 'ep-1' }),
                  },
                ]
              : [
                  {
                    id: `w-${++callSeq}`,
                    name: 'write_chapter',
                    arguments: JSON.stringify({ episodeId: 'ep-1' }),
                  },
                ];
          return {
            model: model.modelId,
            text: '',
            finishReason: 'tool_use',
            usage,
            toolCalls: calls,
          };
        }
        return { model: model.modelId, text: 'done', finishReason: 'stop', usage };
      },
    });
    for (const selected of [model, { keyId: 'default', modelId: 'default' }]) {
      gateway.setModelHardLimits(selected.keyId, selected.modelId, {
        version: 1,
        provenance: 'continuation-fixture',
        contextWindow: 32768,
        maxOutputTokens: 4096,
      });
    }
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    hosts.push(host);

    const runLeaderTurn = async (
      requestId: string,
      mode: 'single' | 'double',
      onWriteChapter: (
        call: PiNativeToolCall,
        operation: PiNativeOperationRef,
        abort: AbortController,
      ) => Promise<void>,
    ) => {
      phase = mode;
      step = 0;
      const operation: PiNativeOperationRef = {
        projectPath,
        sessionId: 'sess-main',
        originalRequestId: requestId,
      };
      const abort = new AbortController();
      const captured = captureNativeAuthorOperation(
        {
          projectPath,
          permissionMode: 'discussion',
          tools,
          roleToolCandidates: { 'writer-selfcheck': [queryTool] },
        },
        { planId: 'plan-' + requestId },
        () => ({ ceilingTokens: 1_000_000 }),
      );
      captureNativeOrdinarySource(captured!, projectPath);
      const result = await host.ports.runNativeTurn(
        {
          ...operation,
          requestId,
          userContent: 'Write chapter ' + requestId,
          permissionMode: 'discussion',
          modelRef: model,
          tools,
          operationCapture: captured!,
          runPlan: { planId: 'plan-' + requestId },
          maxRounds: 4,
          abort: abort.signal,
          onEvent: () => {},
        },
        async (call) => {
          if (call.toolName === 'ask_author') {
            const published = await host.ports.publishNativeReadContextQuestion!({
              operation,
              toolOccurrence: occurrence(call),
              params: call.args,
              questionId: 'scope-' + requestId,
              choices,
            });
            const answer = {
              kind: 'candidate' as const,
              index: 0,
              text: published.candidates[0]!.headline,
            };
            await host.ports.answerNativeReadContextQuestion!({
              projectPath,
              sessionId: operation.sessionId,
              ref: published.ref,
              answer,
            });
            return { output: 'ok', metadata: { authorAnswer: answer } };
          }
          await onWriteChapter(call, operation, abort);
          return { output: 'write handled' };
        },
      );
      expect(result.status).toBe('completed');
    };

    let savedLocalOp: PiNativeOperationRef | undefined;
    let pausedRef:
      | Awaited<ReturnType<NonNullable<typeof host.ports.persistNativeChapterCheckpoint>>>
      | undefined;
    let turn1InvKey = '';
    const makePausedSnapshot = (localOp: PiNativeOperationRef, invKey: string) => ({
      runId: 'run-cont-1',
      projectPath,
      status: 'paused',
      currentNodeId: 'brief-reviewer-node',
      completedNodes: ['brief-compiler-node'],
      pendingNodes: ['draft-writer-agent'],
      resumable: true,
      artifacts: {
        native_chapter_operation: {
          source: 'chapter-chain',
          invocationKey: invKey,
          attempt: 1,
          local: true,
          operation: localOp,
        },
        native_chain_execution: {
          version: 1,
          projectPath,
          parentSessionId: 'sess-main',
          executionKey: invKey,
          nodes: {},
          loops: {},
        },
        chapter_brief_input: { episodeId: 'ep-1', brief: { goal: 'Continue chapter' } },
      },
    });

    // Turn 1: direct lineage succeeds + persists paused checkpoint
    await runLeaderTurn('turn-1', 'single', async (call, operation, abort) => {
      const selected = await host.ports.readNativeReadContext!({
        ...operation,
        source: 'ordinary',
        toolOccurrence: occurrence(call),
      });
      if (selected.status !== 'qualified') throw new Error(selected.reason);
      const parentSource = await createNativeChapterSourceValidator({
        projectPath,
        operation,
        readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
        readReceipts: host.ports.readNativeOperationSourceReceipts!,
      });
      turn1InvKey = `chapter:${operation.sessionId}:leaf:${call.sourceMessageId}:${call.callIndex}:${call.callId}`;
      phase = 'director';
      const director = await host.ports.runNativeChild(
        {
          projectPath,
          parentSessionId: operation.sessionId,
          childSessionId: 'local-turn-1',
          requestId: 'local-req-1',
          role: 'director',
          systemPrompt: 'director',
          taskPrompt: 'bind local',
          tools: [],
          permissionMode: 'discussion',
          maxRounds: 2,
          abort: abort.signal,
          operation: {
            ref: operation,
            role: 'director',
            source: 'chapter-chain',
            invocationKey: turn1InvKey,
            attempt: 1,
            localRoot: true,
            toolOccurrence: occurrence(call),
            sourceRevisions: parentSource.sourceRevisions,
            validateSource: () => parentSource.validateSource(),
            onOperationBound: (ref) => {
              savedLocalOp = ref;
            },
          },
        },
        async () => {
          throw new Error('no tools');
        },
      );
      phase = 'single';
      expect(director.status).toBe('completed');
      const directCapture = await host.ports.captureNativeResearchManifest!({
        operation: savedLocalOp!,
        expectedContextSha256: selected.context.contextSha256,
      });
      expect(directCapture).toBeDefined();
      pausedRef = await host.ports.persistNativeChapterCheckpoint!({
        projectPath,
        parentSessionId: operation.sessionId,
        operation: savedLocalOp!,
        snapshot: makePausedSnapshot(savedLocalOp!, turn1InvKey),
      });
    });

    // Turn 2: no witness -> reject; after consumeNativeChapterCheckpoint -> passes via chapterContinuation!
    await runLeaderTurn('turn-2', 'single', async (call, operation) => {
      const selected = await host.ports.readNativeReadContext!({
        ...operation,
        source: 'ordinary',
        toolOccurrence: occurrence(call),
      });
      if (selected.status !== 'qualified') throw new Error(selected.reason);
      await expect(
        host.ports.captureNativeResearchManifest!({
          operation: savedLocalOp!,
          expectedContextSha256: selected.context.contextSha256,
        }),
      ).rejects.toThrow('native-research-writer-original-mismatch');

      const author = {
        originalRequestId: operation.originalRequestId,
        toolOccurrence: occurrence(call),
        params: call.args,
      };
      const readSaved = await host.ports.readNativeChapterCheckpoint!({
        projectPath,
        parentSessionId: operation.sessionId,
        expectedRunId: pausedRef!.runId,
        author,
      });
      const claim = await host.ports.consumeNativeChapterCheckpoint!({
        checkpoint: readSaved!.ref,
        author,
      });
      const crossTurnCapture = await host.ports.captureNativeResearchManifest!({
        operation: savedLocalOp!,
        expectedContextSha256: selected.context.contextSha256,
      });
      expect(crossTurnCapture).toBeDefined();

      pausedRef = await host.ports.persistNativeChapterCheckpoint!({
        projectPath,
        parentSessionId: operation.sessionId,
        operation: savedLocalOp!,
        previous: readSaved!.ref,
        claim,
        snapshot: makePausedSnapshot(savedLocalOp!, turn1InvKey),
      });
    });

    // Turn 3: second write_chapter occurrence with mismatched toolOccurrence -> strictly rejected!
    let turn3Idx = 0;
    await runLeaderTurn('turn-3', 'double', async (call, operation) => {
      const selected = await host.ports.readNativeReadContext!({
        ...operation,
        source: 'ordinary',
        toolOccurrence: occurrence(call),
      });
      if (selected.status !== 'qualified') throw new Error(selected.reason);
      if (turn3Idx++ === 0) {
        const author = {
          originalRequestId: operation.originalRequestId,
          toolOccurrence: occurrence(call),
          params: call.args,
        };
        const readSaved = await host.ports.readNativeChapterCheckpoint!({
          projectPath,
          parentSessionId: operation.sessionId,
          expectedRunId: pausedRef!.runId,
          author,
        });
        await host.ports.consumeNativeChapterCheckpoint!({ checkpoint: readSaved!.ref, author });
      } else {
        await expect(
          host.ports.captureNativeResearchManifest!({
            operation: savedLocalOp!,
            expectedContextSha256: selected.context.contextSha256,
          }),
        ).rejects.toThrow('native-research-writer-original-mismatch');
      }
    });

    // Tampered SQLite binding -> fail-closed native-research-writer-original-mismatch
    const dbPath = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    const rawDb = new Database(dbPath);
    try {
      rawDb
        .prepare(
          "UPDATE closure_pi_bindings SET binding_json = replace(binding_json, '\"turn-1\"', '\"turn-1-tampered\"') WHERE request_id = 'turn-1'",
        )
        .run();
    } finally {
      rawDb.close();
    }
    await runLeaderTurn('turn-4', 'single', async (call, operation) => {
      const selected = await host.ports.readNativeReadContext!({
        ...operation,
        source: 'ordinary',
        toolOccurrence: occurrence(call),
      });
      if (selected.status !== 'qualified') throw new Error(selected.reason);
      await expect(
        host.ports.captureNativeResearchManifest!({
          operation: savedLocalOp!,
          expectedContextSha256: selected.context.contextSha256,
        }),
      ).rejects.toThrow('native-research-writer-original-mismatch');
    });
  }, 30000);
});
