import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { episodeOutlinesSchema, type PiNativeTurnInput } from '@closure/shared-contracts';

const transport = vi.hoisted(() => ({ generate: undefined as (() => unknown) | undefined }));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: (ref: object) => ({ ...ref, protocol: 'openai-compatible' }),
  handleGenerateText: () => {
    throw new Error('unexpected physical transport');
  },
  handleGenerateTextStream: () => {
    if (!transport.generate) throw new Error('unexpected physical transport');
    return transport.generate();
  },
}));
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import {
  ensureDialogueHost,
  captureNativeOriginalRequestBookendForProject,
  closeDialogueHostsForProject,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import * as factory from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import { queryStoryHandler } from '../main/ipc/toolHandlers/closureHandlers';
import { queryCraftHandler } from '../main/ipc/toolHandlers/closureCraftHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

const projects: string[] = [];
afterEach(async () => {
  while (projects.length) await closeDialogueHostsForProject(projects.pop()!);
  closeDb();
  transport.generate = undefined;
  vi.restoreAllMocks();
});
function gate() {
  let release!: () => void;
  return {
    waiting: new Promise<void>((resolve) => {
      release = resolve;
    }),
    release: () => release(),
  };
}

it.each(['query_story', 'query_craft'] as const)(
  '%s retains its actual originating signal through the final delivery await before native cancellation persists',
  async (toolName) => {
    const projectPath = mkdtempSync(path.join(tmpdir(), 't4-origin-'));
    allowPath(projectPath);
    const doc = createEmptyProjectDocument('Original cancellation');
    doc.episode_outlines = episodeOutlinesSchema.parse([
      { id: 'ep-a', index: 1, title: 'Before' },
      { id: 'ep-b', index: 2, title: 'Target' },
    ]);
    doc.novel = {
      chapters: ['first', 'target'].map((id, index) => ({
        id,
        title: id,
        sort_order: index,
        sections: [{ id: 's-' + id, sort_order: 0, content_file: `chapters/${id}.md` }],
      })),
    };
    saveProject(projectPath, doc);
    mkdirSync(path.join(projectPath, 'chapters'));
    writeFileSync(
      path.join(projectPath, 'chapters/first.md'),
      'The needle is in this qualified original source.',
    );
    writeFileSync(path.join(projectPath, 'chapters/target.md'), 'Future source.');
    mkdirSync(path.join(projectPath, '.closure'), { recursive: true });
    writeFileSync(
      path.join(projectPath, '.closure/model-hard-limits.json'),
      JSON.stringify({
        schemaVersion: 1,
        models: {
          offline: {
            version: 1,
            provenance: 'owned-offline-fixture',
            contextWindow: 32768,
            maxOutputTokens: 4096,
          },
        },
      }),
    );
    writeFileSync(
      path.join(projectPath, '.closure/run-budget-plans.json'),
      JSON.stringify({ schema: 1, plans: { 'original-plan': { ceilingTokens: 100000 } } }),
    );
    const { projectId } = ensureProject({
      name: 'Original cancellation',
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    });
    doc.meta.project_id = projectId;
    saveProject(projectPath, doc);
    await reindexChapter(getProject(projectPath)!.projectId, projectPath, 'first', {
      resolveModel: () => null,
    });
    let runtime!: factory.ClosurePiDurableRuntime;
    const open = factory.openClosurePiDurableRuntime;
    vi.spyOn(factory, 'openClosurePiDurableRuntime').mockImplementation(async (options) => {
      runtime = await open(options);
      return runtime;
    });
    let calls = 0;
    const choices = [
      {
        episodeId: 'ep-b',
        selection: {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: (toolName === 'query_craft' ? 'author' : 'reader') as 'author' | 'reader',
          storyTime: 4,
        },
      },
    ];
    const questionParams = { question: 'Choose reading scope', readContextChoices: choices };
    transport.generate = () => {
      calls++;
      return {
        model: 'offline',
        text: '',
        finishReason: calls <= 2 ? 'tool_use' : 'stop',
        usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
        ...(calls <= 2
          ? {
              toolCalls: [
                {
                  id: 'call-' + calls,
                  name: calls === 1 ? 'ask_author' : toolName,
                  arguments: JSON.stringify(
                    calls === 1
                      ? questionParams
                      : { query: 'needle', total_tokens: 8192, output_reserve: 128 },
                  ),
                },
              ],
            }
          : {}),
      };
    };
    const host = await ensureDialogueHost(projectPath);
    projects.push(projectPath);
    const tools = [
      { id: 'ask_author', description: 'Select scope', parametersJson: { type: 'object' } },
      { id: toolName, description: 'Read source', parametersJson: { type: 'object' } },
    ];
    const operation = {
      projectPath,
      sessionId: 'original-session',
      originalRequestId: 'original-A',
    };
    const capture = captureNativeAuthorOperation(
      { projectPath, permissionMode: 'discussion', tools, roleToolCandidates: {} },
      { planId: 'original-plan' },
      () => ({ ceilingTokens: 100000 }),
    );
    if (!capture) throw new Error('actual author capture required');
    captureNativeOrdinarySource(capture, projectPath);
    const origin = new AbortController(),
      reader = new AbortController(),
      finalAwait = gate();
    let ready!: (value: {
      context: ToolHandlerContext;
      original: Awaited<
        ReturnType<typeof captureNativeOriginalRequestBookendForProject>
      >['original'];
    }) => void;
    let rejectReady!: (error: unknown) => void;
    const captured = new Promise<Parameters<typeof ready>[0]>((resolve, reject) => {
      ready = resolve;
      rejectReady = reject;
    });
    let published = false;
    const input: PiNativeTurnInput = {
      projectPath,
      sessionId: operation.sessionId,
      requestId: operation.originalRequestId,
      userContent: 'Find qualified prior evidence.',
      permissionMode: 'discussion',
      modelRef: { keyId: 'offline', modelId: 'offline' },
      tools,
      operationCapture: capture,
      runPlan: { planId: 'original-plan' },
      maxRounds: 4,
      abort: origin.signal,
      onEvent: () => {},
    };
    const pending = host.ports.runNativeTurn(input, async (call) => {
      const occurrence = {
        kind: 'live-tool' as const,
        sourceMessageId: call.sourceMessageId,
        callIndex: call.callIndex,
        callId: call.callId,
        toolName: call.toolName,
      };
      if (call.toolName === 'ask_author') {
        const question = await host.ports.publishNativeReadContextQuestion!({
          operation,
          toolOccurrence: occurrence,
          params: call.args,
          questionId: 'read-context:original',
          choices,
        });
        const answer = {
          kind: 'candidate' as const,
          index: 0,
          text: question.candidates[0].headline,
        };
        await host.ports.answerNativeReadContextQuestion!({
          projectPath,
          sessionId: operation.sessionId,
          ref: question.ref,
          answer,
        });
        return { output: 'Selected scope', metadata: { authorAnswer: answer } };
      }
      try {
        const resolve = async () => {
          const value = await host.ports.readNativeReadContext!({
            ...operation,
            source: 'ordinary',
            toolOccurrence: occurrence,
          });
          if (value.status !== 'qualified') throw new Error(value.reason);
          return value.context;
        };
        const context: ToolHandlerContext = {
          projectDir: projectPath,
          sessionId: operation.sessionId,
          params: call.args as Record<string, unknown>,
          abort: reader.signal,
          nativeTurnReference: {
            sessionId: operation.sessionId,
            originalRequestId: operation.originalRequestId,
            toolOccurrence: occurrence,
          },
          readContext: await resolve(),
          validateReadContext: async () => {
            await resolve();
          },
        };
        const result = await (toolName === 'query_story' ? queryStoryHandler : queryCraftHandler)(
          context,
        );
        expect(context.assertSourceOccurrenceDelivery, JSON.stringify(result)).toBeTypeOf(
          'function',
        );
        await context.validateReadContext!();
        const bookend = await captureNativeOriginalRequestBookendForProject({
          ...operation,
          toolOccurrence: occurrence,
        });
        ready({ context, original: bookend.original });
        await finalAwait.waiting;
        context.assertSourceOccurrenceDelivery!();
        published = true;
        return result;
      } catch (error) {
        rejectReady(error);
        return { output: error instanceof Error ? error.message : 'refused', isError: true };
      }
    });
    const joined = pending.then(
      (result) => {
        rejectReady(new Error('original ended before capture: ' + JSON.stringify(result)));
        return result;
      },
      (error) => {
        rejectReady(error);
        throw error;
      },
    );
    const settled = Promise.allSettled([joined]);
    let releaseWriter: (() => void) | undefined,
      held: Promise<unknown> | undefined,
      db: Database.Database | undefined;
    try {
      const { context, original } = await captured;
      context.assertSourceOccurrenceDelivery!();
      const writer = gate(),
        entered = gate();
      releaseWriter = writer.release;
      held = runtime.adapter.transaction(async () => {
        entered.release();
        await writer.waiting;
      });
      await entered.waiting;
      db = new Database(path.join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      origin.abort(new Error('original stopped during final consumer await'));
      expect(reader.signal.aborted).toBe(false);
      expect(() => context.assertSourceOccurrenceDelivery!()).toThrow(
        'native-original-request-cancelled',
      );
      finalAwait.release();
      await Promise.resolve();
      for (const id of [original.taskId, original.toolTaskId]) {
        const row = db.prepare('SELECT record FROM tasks WHERE id=?').get(id) as { record: string };
        expect(JSON.parse(row.record).abortRequested).toBe(false);
      }
      expect(published).toBe(false);
      expect(factory.openClosurePiDurableRuntime).toHaveBeenCalledTimes(1);
    } finally {
      finalAwait.release();
      releaseWriter?.();
      db?.close();
      await held;
      origin.abort();
      await settled;
    }
    expect(await pending).toMatchObject({ status: 'aborted' });
    expect(calls).toBe(2);
  },
  30000,
);
