import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
const materializer = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('readonly must not enter checkpoint path');
  }),
);
const native = vi.hoisted(() => ({
  ports: {} as import('@closure/shared-contracts').NativeDialoguePorts,
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>()),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_, key) => native.ports[key as keyof typeof native.ports] },
  ),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: import('@closure/shared-contracts').ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'fixture',
      capability: 'text',
    }),
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
  })),
);
vi.mock('../../main/db/worldStateRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../main/db/worldStateRepository')>()),
  buildWorldSnapshotCheckpointed: materializer,
}));
import { buildWorldSnapshotHandler } from '../../main/ipc/toolHandlers/worldStateHandlers';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { getDb, closeDb } from '@closure/storage-engine/db';
import { readNativeChapterWorldSource } from '../../main/runtime/nativeChapterSourceReceipt';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { episodeOutlinesSchema } from '@closure/shared-contracts';
const hosts: ClosureDialogueHost[] = [];
const allowed: string[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  native.ports = {} as typeof native.ports;
  for (const root of allowed.splice(0)) revokePath(root);
  closeDb();
  materializer.mockClear();
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'chapter-readonly-'));
  const doc = createEmptyProjectDocument('Owned readonly source');
  doc.episode_outlines = episodeOutlinesSchema.parse([{ id: 'ep', index: 0, title: 'Target' }]);
  doc.novel = { chapters: [{ id: 'target', title: 'Target', sort_order: 0, sections: [] }] };
  saveProject(root, doc);
  allowPath(root);
  allowed.push(root);
  ensureProject({
    name: 'Owned readonly source',
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  });
  return root;
}

async function authorScope(root: string) {
  const operation = {
    projectPath: root,
    sessionId: 'readonly-author',
    originalRequestId: 'readonly-original',
  };
  const params = {
    question: 'Use the target reader boundary?',
    readContextChoices: [
      {
        episodeId: 'ep',
        selection: {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'reader' as const,
          storyTime: 4,
        },
      },
    ],
  };
  const specs = [
    { id: 'ask_author', description: 'Choose read scope', parametersJson: { type: 'object' } },
  ];
  let calls = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async () => ({
      model: 'bounded',
      text: 'Bounded answer',
      finishReason: ++calls === 1 ? 'tool_use' : 'stop',
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      ...(calls === 1
        ? { toolCalls: [{ id: 'question', name: 'ask_author', arguments: JSON.stringify(params) }] }
        : {}),
    }),
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'readonly-source-fixture',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
  });
  hosts.push(host);
  native.ports = host.ports;
  const capture = captureNativeAuthorOperation(
    { projectPath: root, permissionMode: 'discussion', tools: specs, roleToolCandidates: {} },
    { planId: 'owned' },
    () => ({ ceilingTokens: 100000 }),
  )!;
  captureNativeOrdinarySource(capture, root);
  const run = await host.ports.runNativeTurn(
    {
      projectPath: root,
      sessionId: operation.sessionId,
      requestId: operation.originalRequestId,
      userContent: 'Inspect only the allowed earlier state.',
      permissionMode: 'discussion',
      modelRef: { keyId: 'owned', modelId: 'bounded' },
      tools: specs,
      operationCapture: capture,
      runPlan: { planId: 'owned' },
      maxRounds: 3,
      abort: new AbortController().signal,
      onEvent: () => undefined,
    },
    async (call) => {
      const q = await host.ports.publishNativeReadContextQuestion!({
        operation,
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: call.sourceMessageId,
          callIndex: call.callIndex,
          callId: call.callId,
          toolName: call.toolName,
        },
        params: call.args,
        questionId: 'read-context:readonly',
        choices: params.readContextChoices,
      });
      const answer = { kind: 'candidate' as const, index: 0, text: q.candidates[0].headline };
      await host.ports.answerNativeReadContextQuestion!({
        projectPath: root,
        sessionId: operation.sessionId,
        ref: q.ref,
        answer,
      });
      return { output: 'Selected the host scope', metadata: { authorAnswer: answer } };
    },
  );
  expect(run.status, JSON.stringify(run)).toBe('completed');
  const rc = await host.ports.readNativeReadContext!({ ...operation, source: 'ordinary' });
  expect(rc.status, JSON.stringify(rc)).toBe('qualified');
  return operation;
}
it.each(['state', 'cognition', 'presence'])(
  'fixed readonly %s has real source hash and zero database changes/checkpoint entry',
  async (projection) => {
    const root = fixture();
    const original = await authorScope(root);
    const db = getDb();
    const before = db.prepare('SELECT total_changes() AS n').get() as { n: number };
    const result = await handleToolExecute({
      toolId: 'build_world_snapshot',
      params: { projection, readOnly: true },
      projectDir: root,
      sessionId: original.sessionId,
      nativeTurnReference: original,
      abort: new AbortController().signal,
    });
    expect(result.metadata?.ok, JSON.stringify(result)).toBe(true);
    expect(result.metadata?.nativeChapterWorldSource).toEqual({
      projectId: getProject(path.resolve(root))!.projectId,
      ...readNativeChapterWorldSource(getProject(path.resolve(root))!.projectId),
    });
    expect((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n).toBe(before.n);
    expect(materializer).not.toHaveBeenCalled();
  },
);
it.each([false, 'true', 1, null])(
  'malformed readonly flag %s cannot downgrade a writer guard or reach a mutating branch',
  async (readOnly) => {
    const root = fixture();
    const denied = await handleToolExecute({
      toolId: 'build_world_snapshot',
      params: { projection: 'state', readOnly },
      projectDir: root,
      sessionId: '',
      abort: new AbortController().signal,
    });
    expect(denied.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
    const result = await buildWorldSnapshotHandler({
      params: { projection: 'state', readOnly },
      projectDir: root,
      sessionId: '',
      abort: new AbortController().signal,
    });
    expect(result.metadata?.ok).toBe(false);
    expect(materializer).not.toHaveBeenCalled();
  },
);
it('readonly flag on a different formal writer cannot remove native original/grant checks', async () => {
  const root = fixture();
  await expect(
    handleToolExecute({
      toolId: 'chapter_write',
      params: { readOnly: true, chapterId: 'one', content: 'forged readonly write' },
      projectDir: root,
      sessionId: '',
      abort: new AbortController().signal,
    }),
  ).rejects.toThrow('workbench-effect-native-operation-required');
});
it('literal read mode still validates the closed projection schema', async () => {
  const root = fixture();
  const original = await authorScope(root);
  const result = await handleToolExecute({
    toolId: 'build_world_snapshot',
    params: { readOnly: true, projection: 'not-a-projection' },
    projectDir: root,
    sessionId: original.sessionId,
    nativeTurnReference: original,
    abort: new AbortController().signal,
  });
  expect(result.metadata?.ok).toBe(false);
  expect(materializer).not.toHaveBeenCalled();
});
