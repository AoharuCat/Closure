import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  episodeOutlinesSchema,
  type ModelRef,
  type NativeDialoguePorts,
  type NativeReadContext,
  type PiNativeOperationRef,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';

const controls = vi.hoisted(() => ({
  ports: {} as NativeDialoguePorts,
  onRead: undefined as undefined | ((file: string) => void),
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const result = actual.readFileSync(...args);
      controls.onRead?.(String(args[0]));
      return result;
    },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../main/ipc/projectIpc', () => ({ getSenderWatchedProjectDir: () => undefined }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'owned',
        name: 'Offline read fixture',
        protocol: 'openai-compatible',
        baseUrl: 'https://offline.invalid/v1',
        apiKey: 'TEST-no-account',
        models: [{ id: 'reader', alias: 'Offline reader', capability: 'text', enabled: true }],
      },
    ],
  }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: (ref: ModelRef) => ({
    ...(ref.keyId === 'default' ? { keyId: 'owned', modelId: 'reader' } : ref),
    protocol: 'openai-compatible',
    capability: 'text',
    baseUrl: 'https://offline.invalid/v1',
    apiKey: 'TEST-no-account',
  }),
  resolveDefaultNativeModelRef: () => ({ keyId: 'owned', modelId: 'reader' }),
  resolveSummaryModel: () => null,
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  handleGenerateText: () => {
    throw new Error('unexpected provider');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected provider');
  },
}));
// Only route to the real host below; read-context qualification is not doubled.
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  captureResearchToolParentForProject: vi.fn(),
  captureNativeOperationForAuthor: vi.fn(),
  nativeDialoguePorts: new Proxy(
    {},
    {
      get: (_, key) => controls.ports[key as keyof NativeDialoguePorts],
    },
  ),
}));

import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  handleToolExecute,
  type ToolExecuteRequest,
  type ToolExecuteResponse,
} from '../main/ipc/toolExecution';
import {
  listFilesHandler,
  readFileHandler,
  searchHandler,
} from '../main/ipc/toolHandlers/fileHandlers';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  withNativeEnhancedSolverVisibility,
  type SolverVisibility,
} from '../main/runtime/piDurable/nativeEnhancedVisibility';
import { rmBestEffort } from './rmBestEffort';

const roots: string[] = [],
  hosts: ClosureDialogueHost[] = [],
  aborts: AbortController[] = [];
afterEach(async () => {
  controls.onRead = undefined;
  for (const abort of aborts.splice(0)) abort.abort();
  while (hosts.length) await hosts.pop()!.close();
  controls.ports = {} as NativeDialoguePorts;
  closeDb();
  for (const root of roots.splice(0)) {
    revokePath(root);
    rmBestEffort(root);
  }
});

interface Command {
  toolId: 'read_file' | 'list_files' | 'search';
  params: Record<string, unknown>;
}
const PUBLIC = 'ADMITTED_RAW_MATERIAL';
const PRIVATE = 'PRIVATE_NATIVE_ARTIFACT';

async function fixture(commands: Command[]) {
  const root = mkdtempSync(path.join(tmpdir(), 'solver-raw-read-'));
  roots.push(root);
  allowPath(root);
  const document = createEmptyProjectDocument('Solver raw sources', 'novel');
  document.episode_outlines = episodeOutlinesSchema.parse([
    { id: 'ep-first', index: 0, title: 'First', chapterId: 'first' },
  ]);
  document.novel = { chapters: [{ id: 'first', title: 'First', sort_order: 0, sections: [] }] };
  saveProject(root, document);
  ensureProject({ name: document.meta.name, type: 'novel', localFingerprint: root, path: root });
  for (const dir of ['chapters', 'settings', 'notes', '.closure/goals', '.orison/history'])
    mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(path.join(root, 'chapters/first.md'), 'Actual chapter source.');
  writeFileSync(path.join(root, 'settings/lore.md'), `${PUBLIC} setting lore.`);
  writeFileSync(path.join(root, 'notes/route.md'), `${PUBLIC} author notes.`);
  writeFileSync(path.join(root, 'failed.md'), `${PRIVATE} root failed candidate.`);
  writeFileSync(path.join(root, '.closure/goals/current.json'), `${PRIVATE} original goal.`);
  writeFileSync(path.join(root, '.orison/history/failed.md'), `${PRIVATE} previous candidate.`);

  // A narrow host-qualification contract fixture: actual same-descriptor witnesses
  // for these original files, not a directory grant or fabricated SourceRef. Every
  // decision rereads the file. The production host's inventory admission is separate.
  const inventory = new Map(
    ['settings/lore.md', 'notes/route.md'].map((relative) => {
      const file = path.join(root, relative);
      return [file, readNativeConsumedFile(file, root).source] as const;
    }),
  );
  const qualifyFile: NonNullable<SolverVisibility['qualifyFile']> = (project, file) => {
    if (path.resolve(project) !== root) return false;
    const original = inventory.get(path.resolve(file));
    return (
      original !== undefined &&
      JSON.stringify(readNativeConsumedFile(file, root).source) === JSON.stringify(original)
    );
  };
  const tools: PiNativeToolSpec[] = ['ask_author', 'read_file', 'list_files', 'search'].map(
    (id) => ({
      id,
      description: 'Actual read-context tool fixture',
      parametersJson: { type: 'object' },
    }),
  );
  const questionParams = {
    question: 'May this read use the whole-book author plan?',
    readContextChoices: [
      {
        episodeId: 'ep-first',
        selection: {
          version: 1 as const,
          hBoundary: 'whole-book-author-plan' as const,
          pov: 'author' as const,
        },
      },
    ],
  };
  let step = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      const command =
        step === 0 ? { toolId: 'ask_author', params: questionParams } : commands[step - 1];
      const callId = `actual-read-${step++}`;
      return {
        model: 'reader',
        text: command ? '' : 'Actual read completed.',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        finishReason: command ? 'tool_use' : 'stop',
        ...(command
          ? {
              toolCalls: [
                { id: callId, name: command.toolId, arguments: JSON.stringify(command.params) },
              ],
            }
          : {}),
      };
    },
  });
  gateway.setModelHardLimits('owned', 'reader', {
    version: 1,
    provenance: 'solver-read-owned-fixture',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  hosts.push(host);
  controls.ports = host.ports;
  const operation: PiNativeOperationRef = {
    projectPath: root,
    sessionId: 'actual-reader',
    originalRequestId: 'actual-read-original',
  };
  const capture = captureNativeAuthorOperation(
    { projectPath: root, permissionMode: 'discussion', tools, roleToolCandidates: {} },
    { planId: 'actual-read-plan' },
    () => ({ ceilingTokens: 1000000 }),
  );
  const abort = new AbortController();
  aborts.push(abort);
  const readScope = async (request: ToolExecuteRequest, expected?: string) => {
    const resolved = await host.ports.readNativeReadContext!({
      ...operation,
      source: 'ordinary',
      toolOccurrence: request.nativeTurnReference!.toolOccurrence,
      ...(expected ? { expectedContextSha256: expected } : {}),
    });
    if (resolved.status !== 'qualified')
      throw new Error(`actual-read-context-unavailable:${resolved.reason}`);
    return resolved.context;
  };
  const visibility = (
    request: ToolExecuteRequest,
    context: NativeReadContext,
  ): SolverVisibility => ({
    projectPath: root,
    materials: [],
    qualifyFile,
    assertCurrent: async () => {
      expect((await readScope(request, context.contextSha256)).contextSha256).toBe(
        context.contextSha256,
      );
    },
  });
  const run = async (perform: (request: ToolExecuteRequest) => Promise<ToolExecuteResponse>) => {
    const result = await host.ports.runNativeTurn(
      {
        ...operation,
        requestId: operation.originalRequestId,
        userContent:
          'Ask for the whole-book author reading scope, then inspect only qualified original files.',
        permissionMode: 'discussion',
        modelRef: { keyId: 'owned', modelId: 'reader' },
        tools,
        operationCapture: capture,
        runPlan: { planId: 'actual-read-plan' },
        maxRounds: commands.length + 2,
        abort: abort.signal,
        onEvent: () => undefined,
      },
      async (call) => {
        const toolOccurrence = {
          kind: 'live-tool' as const,
          sourceMessageId: call.sourceMessageId,
          callId: call.callId,
          callIndex: call.callIndex,
          toolName: call.toolName,
        };
        if (call.toolName === 'ask_author') {
          const question = await host.ports.publishNativeReadContextQuestion!({
            operation,
            toolOccurrence,
            params: call.args,
            questionId: 'actual-reading-question',
            choices: questionParams.readContextChoices,
          });
          const answer = {
            kind: 'candidate' as const,
            index: 0,
            text: question.candidates[0].headline,
          };
          await host.ports.answerNativeReadContextQuestion!({
            projectPath: root,
            sessionId: operation.sessionId,
            ref: question.ref,
            answer,
          });
          return {
            output: 'Author selected the exact native candidate.',
            metadata: { authorAnswer: answer },
          };
        }
        return perform({
          toolId: call.toolName,
          params: call.args as Record<string, unknown>,
          projectDir: root,
          sessionId: operation.sessionId,
          abort: abort.signal,
          nativeTurnReference: { ...operation, toolOccurrence },
        });
      },
    );
    expect(result, JSON.stringify(result)).toMatchObject({
      status: 'completed',
      answerEntryId: expect.any(String),
    });
  };
  return { root, run, readScope, visibility };
}

it('intersects real native author scope with witnessed settings/notes and hides internal goals and unwitnessed failed files before names/counts', async () => {
  const f = await fixture([
    { toolId: 'read_file', params: { filePath: 'settings/lore.md' } },
    { toolId: 'read_file', params: { filePath: 'notes/route.md' } },
    { toolId: 'read_file', params: { filePath: 'failed.md' } },
    { toolId: 'read_file', params: { filePath: '.closure/goals/current.json' } },
    { toolId: 'read_file', params: { filePath: '.orison/history/failed.md' } },
    { toolId: 'list_files', params: { dirPath: '.', recursive: true } },
    { toolId: 'list_files', params: { dirPath: '.closure/goals', recursive: true } },
    { toolId: 'search', params: { query: `${PUBLIC}|${PRIVATE}` } },
  ]);
  const responses: ToolExecuteResponse[] = [];
  await f.run(async (request) => {
    const context = await f.readScope(request);
    expect(context).toMatchObject({
      h: { kind: 'whole-book-author-plan' },
      pov: { kind: 'author' },
    });
    const scope = f.visibility(request, context);
    return withNativeEnhancedSolverVisibility(scope, async () => {
      if (request.params.filePath === 'settings/lore.md') {
        // Even an affirmative file witness cannot supply a missing read context.
        const missing = { projectDir: f.root, sessionId: request.sessionId, abort: request.abort };
        expect(
          (await readFileHandler({ ...missing, params: request.params })).metadata,
        ).toMatchObject({ ok: false, reason: 'operand-domain-unverified' });
        expect(
          (await listFilesHandler({ ...missing, params: { recursive: true } })).metadata,
        ).toMatchObject({ count: 0 });
        expect(
          (await searchHandler({ ...missing, params: { query: PUBLIC } })).metadata,
        ).toMatchObject({ count: 0 });
        const withoutQualifier = await withNativeEnhancedSolverVisibility(
          { projectPath: f.root, materials: [], assertCurrent: scope.assertCurrent },
          () => readFileHandler({ ...missing, params: request.params, readContext: context }),
        );
        expect(withoutQualifier.metadata).toMatchObject({
          ok: false,
          reason: 'native-enhanced-source-not-visible',
        });
      }
      const result = await handleToolExecute({ ...request, readContext: context });
      responses.push(result);
      return result;
    });
  });
  expect(responses).toHaveLength(8);
  for (const response of responses.slice(0, 2)) expect(response.output).toContain(PUBLIC);
  for (const response of responses.slice(2, 5)) {
    expect(response.metadata).toMatchObject({
      ok: false,
      reason: 'native-enhanced-source-not-visible',
    });
    expect(response.output).not.toContain(PRIVATE);
  }
  expect(responses[5].output.split('\n').sort()).toEqual([
    'notes/',
    'notes/route.md',
    'settings/',
    'settings/lore.md',
  ]);
  expect(responses[5].metadata).toEqual({ count: 4, skipped: 0 });
  expect(responses[6]).toMatchObject({ output: '', metadata: { count: 0, skipped: 0 } });
  expect(responses[7].metadata).toEqual({ count: 2, skipped: 0 });
  expect(responses[7].output).toContain(PUBLIC);
  for (const response of responses.slice(5)) {
    expect(response.output).not.toMatch(/failed|current\.json|PRIVATE_NATIVE_ARTIFACT/);
  }
}, 60_000);

it.each(['before-read', 'after-read'] as const)(
  'does not deliver raw results when the actual solver owner expires %s',
  async (phase) => {
    const f = await fixture([{ toolId: 'read_file', params: { filePath: 'settings/lore.md' } }]);
    let materialReads = 0;
    await f.run(async (request) => {
      const context = await f.readScope(request);
      const source = path.join(f.root, 'settings/lore.md');
      controls.onRead = (file) => {
        if (file === source) materialReads++;
      };
      const scope = f.visibility(request, context);
      const assertOriginal = scope.assertCurrent;
      let current = true;
      // Only the owner's changing lifetime is a contract fault. The FS, native
      // original/question/answer/current-context resolver and handlers remain real.
      const expiring: SolverVisibility = {
        ...scope,
        assertCurrent: async () => {
          await assertOriginal();
          if (!current || (phase === 'after-read' && materialReads > 0))
            throw new Error('solver-owner-expired');
          if (phase === 'before-read')
            queueMicrotask(() => {
              current = false;
            });
        },
      };
      await withNativeEnhancedSolverVisibility(expiring, async () => {
        await expect(handleToolExecute({ ...request, readContext: context })).rejects.toThrow(
          'solver-owner-expired',
        );
      });
      expect(materialReads).toBe(phase === 'before-read' ? 0 : 1);
      return { title: 'Owner refusal', output: 'No raw result was delivered.' };
    });
  },
  60_000,
);

it('forwards target episodeId alongside expectedContextSha256 into readNativeReadContext', async () => {
  const f = await fixture([{ toolId: 'read_file', params: { filePath: 'settings/lore.md' } }]);
  const seenCalls: Array<{ episodeId?: string; expectedContextSha256?: string }> = [];
  const origRead = controls.ports.readNativeReadContext!;
  controls.ports.readNativeReadContext = async (input) => {
    seenCalls.push({
      episodeId: input.episodeId,
      expectedContextSha256: input.expectedContextSha256,
    });
    return origRead(input);
  };
  await f.run(async (request) => {
    const context = await f.readScope(request);
    seenCalls.length = 0;
    const scope = f.visibility(request, context);
    return withNativeEnhancedSolverVisibility(scope, async () => {
      const result = await handleToolExecute({ ...request, readContext: context });
      expect(seenCalls.length).toBeGreaterThanOrEqual(1);
      expect(seenCalls[0]).toEqual({
        episodeId: context.target.episodeId,
        expectedContextSha256: context.contextSha256,
      });
      return result;
    });
  });
}, 60_000);
