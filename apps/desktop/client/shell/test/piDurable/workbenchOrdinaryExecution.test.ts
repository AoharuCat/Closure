// Actual fresh workflow/session/native host/question continuation. Providers, configured model reads
// and the final effect leaf are mocked. This is not Task2 source/file/Git acceptance.
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  createWorkflowRuntime,
  registerBuiltinTools,
  setTaskSlotResolver,
} from '@closure/desktop-agent';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected image');
    },
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveSummaryModel: () => null,
    resolveModel: () => ({
      keyId: 'owned',
      modelId: 'bounded',
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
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
const hosts: ClosureDialogueHost[] = [],
  aborts: AbortController[] = [];
afterEach(async () => {
  for (const abort of aborts.splice(0)) abort.abort();
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
});
it('starts an ordinary discussion intake, waits for genuine native answer, then dispatches the next scoped tool using refreshed authority', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'workbench-ordinary-'));
  saveProject(root, createEmptyProjectDocument('Owned ordinary input'));
  _setAuthorProfilePathForTest(path.join(root, 'owned-author.md'));
  registerBuiltinTools();
  setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
  let requests = 0,
    effects = 0,
    published = false;
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      requests++;
      if (requests === 1)
        return {
          model: 'bounded',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          text: 'Ask first.',
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'question',
              name: 'workbench_request_execution',
              arguments: JSON.stringify({
                id: 'owned-question',
                text: 'May I change owned.txt?',
                expectedRevision: 0,
                scope: {
                  taskId: 'model-cannot-set-origin',
                  goal: 'Change only owned.txt',
                  targets: [{ domain: 'file', id: 'owned.txt' }],
                  toolIds: ['write_file'],
                  termination: { kind: 'task', taskId: 'model-cannot-set-origin' },
                },
              }),
            },
          ],
        };
      if (requests === 2)
        return {
          model: 'bounded',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          text: 'Discover the authorized write tool.',
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'discover',
              name: 'discover_tools',
              arguments: JSON.stringify({ toolIds: ['write_file'] }),
            },
          ],
        };
      if (requests === 3)
        return {
          model: 'bounded',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          text: 'Apply the authorized edit.',
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'writer',
              name: 'write_file',
              arguments: JSON.stringify({
                filePath: 'owned.txt',
                content: 'Owned synthetic effect',
              }),
            },
          ],
        };
      if (requests === 4)
        return {
          model: 'bounded',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          text: 'Finished.',
          finishReason: 'stop',
        };
      throw new Error('unexpected extra model call');
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'owned-bounded-ordinary-fixture',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
    gateway,
  });
  hosts.push(host);
  const runtime = createWorkflowRuntime({
    nativeDialogue: {
      ...host.ports,
      captureNativeAuthorOperation: (input) =>
        captureNativeAuthorOperation(input, { planId: 'owned-plan' }, () => ({
          ceilingTokens: 100000,
        })),
    },
    generate: async () => {
      throw new Error('second model executor forbidden');
    },
  });
  const session = runtime.createSession({
    agentName: 'owned-author',
    projectPath: root,
    mode: 'discussion',
  });
  setExecuteToolFn(async (id, params, ctx) => {
    const owner = { projectPath: ctx.projectDir, sessionId: ctx.sessionId };
    if (id === 'workbench_request_execution') {
      const actual = await host.ports.requestNativeWorkbenchExecution!({
        ...(params as object),
        ...owner,
      } as Parameters<NonNullable<typeof host.ports.requestNativeWorkbenchExecution>>[0]);
      published = true;
      return { title: id, output: JSON.stringify(actual) };
    }
    if (id === 'workbench_read')
      return { title: id, output: JSON.stringify(await host.ports.readNativeWorkbench!(owner)) };
    if (id === 'write_file') {
      const originalRequestId = ctx.nativeTurnReference?.originalRequestId;
      expect(originalRequestId).toBeTruthy();
      expect(ctx.nativeTurnReference?.toolOccurrence).toBeDefined();
      expect((await host.ports.readNativeWorkbench!(owner))?.state).toBe('execution');
      await host.ports.assertNativeWorkbenchEffect!({
        ...owner,
        originalRequestId: originalRequestId!,
        effect: {
          taskId: originalRequestId!,
          toolId: id,
          targets: [{ domain: 'file', id: (params as { filePath: string }).filePath }],
        },
      });
      effects++;
      return { title: id, output: 'Owned mocked leaf applied.' };
    }
    throw new Error(`unexpected tool ${id}`);
  });
  const abort = new AbortController();
  aborts.push(abort);
  let done = false,
    failure: string | undefined;
  const run = runtime.streamMessage({
    sessionId: session.id,
    content: 'Please change only owned.txt after asking me.',
    runPlan: { planId: 'owned-plan' },
    abortSignal: abort.signal,
    sendEvent: () => undefined,
  });
  void run.then(
    () => {
      done = true;
    },
    (error) => {
      failure = error instanceof Error ? error.message : String(error);
    },
  );
  await vi.waitFor(
    () => {
      if (failure || (done && !published))
        throw new Error(
          JSON.stringify({
            failure,
            done,
            requests,
            messages: runtime.getSession(session.id)?.messages,
          }),
        );
      expect(published).toBe(true);
    },
    { timeout: 5000 },
  );
  expect(effects).toBe(0);
  expect(requests).toBe(1);
  const authority = await host.ports.readNativeWorkbench!({
    projectPath: root,
    sessionId: session.id,
  });
  expect(authority?.state).toBe('discussion');
  expect(authority?.question?.proposedScope.taskId).not.toBe('model-cannot-set-origin');
  await host.ports.answerNativeWorkbenchExecution!({
    projectPath: root,
    sessionId: session.id,
    id: 'owned-answer',
    questionId: 'owned-question',
    text: 'Yes, only owned.txt.',
    allow: true,
    scope: authority!.question!.proposedScope,
    expectedRevision: authority!.revision,
  });
  const committed = await host.ports.readNativeWorkbench!({
    projectPath: root,
    sessionId: session.id,
  });
  const raw = JSON.parse(
    await host.ports.readNativeWorkbenchDiscussion!({
      projectPath: root,
      sessionId: session.id,
      ref: {
        conversationId: (await host.ports.readNativeWorkbenchTarget!({
          projectPath: root,
          sessionId: session.id,
        }))!.conversationId,
        entryId: committed!.grant!.answerEntryId,
      },
    }),
  );
  expect(raw.kind).toBe('closure.workbench-execution-answer');
  expect(raw.data.text).toBe('Yes, only owned.txt.');
  expect(raw.model).toBeUndefined();
  await runtime.refreshWorkbenchAuthority(session.id);
  runtime.resolveQuestion(session.id, 'workbench-execution:owned-question', {
    kind: 'write',
    text: 'Yes, only owned.txt.',
  });
  await run;
  expect(effects).toBe(1);
  expect(requests).toBe(4);
}, 30_000);
