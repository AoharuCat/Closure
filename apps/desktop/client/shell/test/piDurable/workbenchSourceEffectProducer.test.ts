import { z } from 'zod';
import {
  executeGrantedTool,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
// Actual native writer/receipt/source validator + real registered source observer/SQLite/files, all in owned profile.
// Providers/config/SDK/auth/Electron are mocked. No App entrypoint or real Git/provider.
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import type {
  ModelRef,
  PiNativeToolSpec,
  PiNativeLiveToolOccurrence,
} from '@closure/shared-contracts';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('no images');
    },
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: 'text',
    }),
    handleGenerateText: () => {
      throw new Error('no real provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('no real provider');
    },
  })),
);
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
  readNativeChapterWorldSource,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { chapterWriteHandler } from '../../main/ipc/toolHandlers/chapterHandlers';
import { withWorkbenchWriteGuard } from '@closure/shell-core/core/workbenchWriteGuard';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const hosts: ClosureDialogueHost[] = [],
  cleanup: Array<() => void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) fn();
  while (hosts.length) await hosts.pop()!.close();
  setTaskSlotResolver(undefined);
  __clearGatewayServicesForTest();
  closeDb();
});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex');
it.each(['own-transition', 'external-drift', 'foreign-target'] as const)(
  'real producer/native source effect %s',
  async (scenario) => {
    const root = mkdtempSync(path.join(tmpdir(), 'workbench-source-effect-'));
    allowPath(root);
    saveProject(root, createEmptyProjectDocument('Owned real source effect'));
    mkdirSync(path.join(root, 'chapters'));
    const file = path.join(root, 'chapters/one.md');
    writeFileSync(file, 'Original actual chapter.');
    ensureProject({
      name: 'Owned source effect',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    const project = getProject(path.resolve(root))!;
    const identity = resolveProjectWorkIdentity(root);
    if (!identity.ok) throw new Error(identity.errorKind);
    const observed = await sourceLifecycleReadPort.observeSource({
      projectPath: root,
      identity: { work: identity.identity, domain: 'chapter-file', sourceId: 'one' },
    });
    if (!observed.ok) throw new Error(observed.errorKind);
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    const ref = { keyId: 'owned', modelId: 'bounded' };
    setTaskSlotResolver(() => ref);
    const question: PiNativeToolSpec = {
        id: 'workbench_request_execution',
        description: 'Genuine question',
        parametersJson: { type: 'object' },
      },
      chain: PiNativeToolSpec = {
        id: 'write_chapter',
        description: 'Owned scoped source chain',
        parametersJson: { type: 'object' },
      },
      writer: PiNativeToolSpec = {
        id: 'chapter_write',
        description: 'Actual native chapter writer',
        parametersJson: { type: 'object' },
      };
    const capture = captureNativeAuthorOperation(
      {
        projectPath: root,
        permissionMode: 'discussion',
        tools: [question, chain],
        roleToolCandidates: { dispatch: [writer] },
      },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1000000 }),
    );
    expect(capture).toBeDefined();
    const published = deferred(),
      answered = deferred(),
      abort = new AbortController();
    cleanup.push(() => {
      answered.resolve();
      abort.abort();
    });
    let rootCalls = 0,
      childCalls = 0,
      effects = 0;
    let childResult: unknown,
      foreignRefusal: string | undefined,
      operation:
        | Parameters<
            NonNullable<ClosureDialogueHost['ports']['readNativeOperationSourceReceipts']>
          >[0]['operation']
        | undefined;
    const response = (text: string) => ({
      model: 'bounded',
      text,
      finishReason: 'stop' as const,
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
    });
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        if (
          call.payload.request.messages.some(
            (message) => message.role === 'user' && message.content === 'Owned source child.',
          )
        ) {
          childCalls++;
          if (childCalls === 1)
            return {
              ...response('Apply exact scoped effect.'),
              finishReason: 'tool_use',
              toolCalls: [
                {
                  id: 'writer',
                  name: writer.id,
                  arguments: JSON.stringify({
                    chapterId: scenario === 'foreign-target' ? 'foreign' : 'one',
                    content: 'Actual authorized chapter change.',
                  }),
                },
              ],
            };
          const refusal = call.payload.request.messages.find(
            (message) =>
              message.role === 'tool' &&
              typeof message.content === 'string' &&
              message.content.includes('workbench-scope-exceeded'),
          );
          if (refusal) foreignRefusal = String(refusal.content);
          return response('Continue only after qualified own source transition.');
        }
        rootCalls++;
        if (rootCalls === 1)
          return {
            ...response('Ask genuine author.'),
            finishReason: 'tool_use',
            toolCalls: [{ id: 'q', name: question.id, arguments: '{}' }],
          };
        if (rootCalls === 2)
          return {
            ...response('Run scoped chain.'),
            finishReason: 'tool_use',
            toolCalls: [
              { id: 'chain', name: chain.id, arguments: JSON.stringify({ episodeId: 'one' }) },
            ],
          };
        return response('Actual source child outcome retained.');
      },
    });
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'owned-native-source-effect',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      workbenchSources: sourceLifecycleReadPort,
      resolveWorkbenchIdentity: () => identity.identity,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    hosts.push(host);
    const original = {
      projectPath: root,
      sessionId: 'R',
      originalRequestId: 'actual-original-source-author',
    };
    const run = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'R',
        requestId: original.originalRequestId,
        userContent: 'Change only chapter one after asking.',
        permissionMode: 'discussion',
        modelRef: ref,
        tools: [question, chain],
        operationCapture: capture,
        runPlan: { planId: 'owned' },
        maxRounds: 5,
        abort: abort.signal,
        onEvent: () => undefined,
      },
      async (call) => {
        if (call.toolName === question.id) {
          await host.ports.requestNativeWorkbenchExecution!({
            projectPath: root,
            sessionId: 'R',
            id: 'source-question',
            text: 'Change only one chapter?',
            expectedRevision: 0,
            scope: {
              taskId: original.originalRequestId,
              goal: 'Only chapter one',
              targets: [{ domain: 'chapter', id: 'one' }],
              toolIds: [writer.id],
              termination: { kind: 'task', taskId: original.originalRequestId },
            },
          });
          published.resolve();
          await answered.promise;
          return { output: 'Actual host author grant recorded.' };
        }
        const occurrence: PiNativeLiveToolOccurrence = {
          kind: 'live-tool',
          sourceMessageId: call.sourceMessageId,
          callId: call.callId,
          callIndex: call.callIndex,
          toolName: call.toolName,
        };
        const basis = {
          version: 1 as const,
          project: readNativeChapterProjectDocument(root),
          style: { state: 'absent' as const },
          world: {
            state: 'present' as const,
            projectId: project.projectId,
            ...readNativeChapterWorldSource(project.projectId),
          },
          priorChapters: [
            { chapterId: 'one', relativePath: 'chapters/one.md', sha256: hash(readFileSync(file)) },
          ],
        };
        const validator = await createNativeChapterSourceValidator({
          projectPath: root,
          basis,
          readReceipts: (input) => host.ports.readNativeOperationSourceReceipts!(input),
        });
        const result = await host.ports.runNativeChild(
          {
            projectPath: root,
            childSessionId: 'actual-source-child',
            parentSessionId: 'R',
            requestId: 'actual-source-child-request',
            role: 'owned-source-child',
            systemPrompt: 'Exact scoped native source worker',
            taskPrompt: 'Owned source child.',
            permissionMode: 'discussion',
            tools: [writer],
            maxRounds: 3,
            abort: abort.signal,
            operation: {
              ref: original,
              role: 'dispatch',
              source: 'owned-source-chain',
              invocationKey: 'owned-native-source-effect',
              attempt: 1,
              localRoot: true,
              toolOccurrence: occurrence,
              sourceRevisions: validator.sourceRevisions,
              validateSource: validator.validateSource,
              onOperationBound: (ref) => {
                operation = ref;
                validator.bindOperation(ref);
              },
            },
          },
          async (actual) => {
            const guard = () =>
              host.ports.assertNativeWorkbenchEffect!({
                projectPath: root,
                sessionId: 'actual-source-child',
                originalRequestId: 'actual-source-child-request',
                effect: {
                  taskId: 'actual-source-child-request',
                  toolId: writer.id,
                  targets: [
                    { domain: 'chapter', id: (actual.args as { chapterId: string }).chapterId },
                  ],
                },
              });
            const effect = await withWorkbenchWriteGuard(root, guard, async () => {
              await guard();
              if (!actual.nativeOccurrence) throw new Error('actual native occurrence missing');
              return executeGrantedTool({
                toolId: writer.id,
                params: actual.args,
                origin: 'model',
                occurrenceKey: actual.nativeOccurrence.occurrenceKey,
                begunInvocationId: actual.nativeOccurrence.occurrenceKey,
                ctx: {
                  projectPath: root,
                  sessionId: 'actual-source-child',
                  abort: actual.abort ?? abort.signal,
                  nativeOccurrence: actual.nativeOccurrence,
                  nativeTurnReference: {
                    sessionId: 'actual-source-child',
                    originalRequestId: 'actual-source-child-request',
                    toolOccurrence: {
                      kind: 'live-tool',
                      sourceMessageId: actual.sourceMessageId,
                      callId: actual.callId,
                      callIndex: actual.callIndex,
                      toolName: actual.toolName,
                    },
                  },
                },
                tool: {
                  id: writer.id,
                  description: writer.description,
                  parameters: z.object({ chapterId: z.string(), content: z.string() }),
                  execute: (params) =>
                    chapterWriteHandler({
                      params,
                      projectDir: root,
                      sessionId: 'actual-source-child',
                      abort: actual.abort ?? abort.signal,
                    }),
                },
              });
            });
            effects++;
            if (scenario === 'external-drift')
              writeFileSync(file, 'Actual external editor drift after native own transition.');
            return effect;
          },
        );
        childResult = result;
        return { output: JSON.stringify(result) };
      },
    );
    void run.catch(() => undefined);
    await Promise.race([
      published.promise,
      run.then((result) => {
        throw new Error(JSON.stringify(result));
      }),
    ]);
    expect(effects).toBe(0);
    const state = await host.ports.readNativeWorkbench!({ projectPath: root, sessionId: 'R' });
    await host.ports.answerNativeWorkbenchExecution!({
      projectPath: root,
      sessionId: 'R',
      id: 'actual-author-answer',
      questionId: 'source-question',
      text: 'Yes, exactly chapter one.',
      allow: true,
      scope: state!.question!.proposedScope,
      expectedRevision: state!.revision,
    });
    answered.resolve();
    const result = await run;
    if (scenario === 'own-transition' && result.status !== 'completed')
      throw new Error(JSON.stringify({ result, childResult, rootCalls, childCalls, effects }));
    expect(result.status).toBe('completed');
    if (scenario === 'own-transition') {
      if ((childResult as { status: string }).status !== 'completed')
        throw new Error(JSON.stringify(childResult));
      expect(childCalls).toBe(2);
      expect(effects).toBe(1);
      expect(readFileSync(file, 'utf8')).toBe('Actual authorized chapter change.');
      const receipts = await host.ports.readNativeOperationSourceReceipts!({
        operation: operation!,
      });
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        kind: 'native-chapter-source-mutation',
        toolId: 'chapter_write',
      });
      const restored = await createNativeChapterSourceValidator({
        projectPath: root,
        operation: operation!,
        readOriginalSourceRevisions: (input) =>
          host.ports.readNativeOperationSourceRevisions!(input),
        readReceipts: (input) => host.ports.readNativeOperationSourceReceipts!(input),
      });
      await expect(restored.validateSource()).resolves.toBeUndefined();
    }
    if (scenario === 'external-drift') {
      expect(childCalls).toBe(1);
      expect(childResult).toMatchObject({ status: 'error' });
      expect(JSON.stringify(childResult)).toMatch(/(drift|effect-unknown)/);
      expect(readFileSync(file, 'utf8')).toBe(
        'Actual external editor drift after native own transition.',
      );
    }
    if (scenario === 'foreign-target') {
      expect(foreignRefusal).toContain('workbench-scope-exceeded');
      expect(effects).toBe(0);
      expect(existsSync(path.join(root, 'chapters/foreign.md'))).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe('Original actual chapter.');
    }
    const current = await sourceLifecycleReadPort.qualifySource({
      projectPath: root,
      ref: observed.observation.ref,
    });
    expect(current.status).toBe(scenario === 'foreign-target' ? 'current' : 'stale');
  },
  30_000,
);
