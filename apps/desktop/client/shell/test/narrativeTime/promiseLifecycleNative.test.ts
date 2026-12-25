import {
  withPackageBRegisteredPromiseRead,
  withPackageBCaptureRead,
  preparePackageBWorldUpdate,
  packageBReadFixture,
} from '../fixtures/packageBCaptureReadFixture';
import { createPackageBAutomaticFixture } from '../fixtures/packageBAutomaticFixture';
import { disposeNativeAxisCompletionFixtures } from '../fixtures/nativeAxisCompletionFixture';
import { afterEach, expect, it, vi } from 'vitest';
// Actual native checkpoint bindings, bounded Git transport: no Git process/commit.
vi.mock('../../main/ipc/gitIpc', () => {
  let oid = 0;
  return {
    isGitRepo: async () => true,
    initRepo: async () => undefined,
    statusCount: async () => 1,
    createNode: async () => ({ oid: (++oid).toString(16).padStart(40, '0') }),
  };
});
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadProject, saveProject } from '../../main/sync';
import {
  promiseAuthorControl,
  sceneGraphSchema,
  type PromiseLifecycleAction,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
  readNativeChapterWorldSource,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import {
  executeGrantedTool,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  setTaskSlotResolver,
  registerBuiltinTools,
  projectToolSpecForNative,
  registry,
} from '@closure/desktop-agent';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';

/** Same actual original/question/answer/child/effect protocol as the existing
 * native creative-field fixture; only model transport is scripted offline. */
async function writeAuthorIntent(projectPath: string, actions: PromiseLifecycleAction[]) {
  const work = resolveProjectWorkIdentity(projectPath);
  if (!work.ok) throw new Error('TEST work');
  const projectId = getProject(path.resolve(projectPath))!.projectId;
  registerBuiltinTools();
  const definition = registry.get('promise_ledger_update')!,
    writer = projectToolSpecForNative(definition);
  const question: PiNativeToolSpec = {
    id: 'workbench_request_execution',
    description: 'Actual author permission',
    parametersJson: { type: 'object' },
  };
  const entry: PiNativeToolSpec = {
    id: 'write_chapter',
    description: 'Native field child',
    parametersJson: { type: 'object' },
  };
  const ref = { keyId: 'owned', modelId: 'bounded' },
    abort = new AbortController();
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  setTaskSlotResolver(() => ref);
  let rootCalls = 0,
    childCalls = 0;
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
          (row) => row.role === 'user' && row.content === 'Actual Promise author child.',
        )
      )
        return ++childCalls === 1
          ? {
              ...response('Write author intent.'),
              finishReason: 'tool_use',
              toolCalls: [{ id: 'write', name: writer.id, arguments: JSON.stringify({ actions }) }],
            }
          : response('Author intent retained.');
      return ++rootCalls === 1
        ? {
            ...response('Ask author.'),
            finishReason: 'tool_use',
            toolCalls: [{ id: 'q', name: question.id, arguments: '{}' }],
          }
        : rootCalls === 2
          ? {
              ...response('Run author field child.'),
              finishReason: 'tool_use',
              toolCalls: [{ id: 'child', name: entry.id, arguments: '{}' }],
            }
          : response('Complete.');
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'promise-author-TEST',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkbenchIdentity: () => work.identity,
    resolveWorkIdentity: () => work.identity,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  const previousPorts = packageBReadFixture.ports,
    previousHost = packageBReadFixture.host;
  packageBReadFixture.ports = host.ports;
  packageBReadFixture.host = host;
  const original = {
    projectPath,
    sessionId: 'promise-author',
    originalRequestId: 'promise-author-original',
  };
  const capture = captureNativeAuthorOperation(
    {
      projectPath,
      permissionMode: 'discussion',
      tools: [question, entry],
      roleToolCandidates: { dispatch: [writer] },
    },
    { planId: 'promise-author-TEST' },
    () => ({ ceilingTokens: 1000000 }),
  );
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const published = deferred(),
    answered = deferred();
  let applied: Awaited<ReturnType<typeof handleToolExecute>> | undefined;
  try {
    const run = host.ports.runNativeTurn(
      {
        ...original,
        requestId: original.originalRequestId,
        userContent: 'Bind this Promise plan after asking.',
        permissionMode: 'discussion',
        modelRef: ref,
        tools: [question, entry],
        operationCapture: capture,
        runPlan: { planId: 'promise-author-TEST' },
        maxRounds: 4,
        abort: abort.signal,
        onEvent: () => {},
      },
      async (call) => {
        if (call.toolName === question.id) {
          await host.ports.requestNativeWorkbenchExecution!({
            projectPath,
            sessionId: original.sessionId,
            id: 'promise-question',
            text: 'Edit this Promise registry?',
            expectedRevision: 0,
            scope: {
              taskId: original.originalRequestId,
              goal: 'Bind author Promise intent',
              targets: [{ domain: 'field', id: 'promise_registry' }],
              toolIds: [writer.id],
              termination: { kind: 'task', taskId: original.originalRequestId },
            },
          });
          published.resolve();
          await answered.promise;
          return { output: 'Actual author answer recorded.' };
        }
        const validator = await createNativeChapterSourceValidator({
          projectPath,
          basis: {
            version: 1,
            project: readNativeChapterProjectDocument(projectPath),
            style: { state: 'absent' },
            world: { state: 'present', projectId, ...readNativeChapterWorldSource(projectId) },
            priorChapters: [],
          },
          readReceipts: (input) => host.ports.readNativeOperationSourceReceipts!(input),
        });
        return {
          output: JSON.stringify(
            await host.ports.runNativeChild(
              {
                projectPath,
                childSessionId: 'promise-author-child',
                parentSessionId: original.sessionId,
                requestId: 'promise-author-child-request',
                role: 'promise-author-worker',
                systemPrompt: 'Bind exactly the requested Promise intent.',
                taskPrompt: 'Actual Promise author child.',
                permissionMode: 'discussion',
                tools: [writer],
                maxRounds: 3,
                abort: abort.signal,
                operation: {
                  ref: original,
                  role: 'dispatch',
                  source: 'promise-author',
                  invocationKey: 'promise-author',
                  attempt: 1,
                  localRoot: true,
                  toolOccurrence: {
                    kind: 'live-tool',
                    sourceMessageId: call.sourceMessageId,
                    callId: call.callId,
                    callIndex: call.callIndex,
                    toolName: call.toolName,
                  },
                  sourceRevisions: validator.sourceRevisions,
                  validateSource: validator.validateSource,
                  onOperationBound: (operation) => validator.bindOperation(operation),
                },
              },
              async (actual) => {
                if (!actual.nativeOccurrence)
                  throw new Error('TEST actual native occurrence missing');
                const nativeTurnReference = {
                  sessionId: 'promise-author-child',
                  originalRequestId: 'promise-author-child-request',
                  toolOccurrence: {
                    kind: 'live-tool' as const,
                    sourceMessageId: actual.sourceMessageId,
                    callId: actual.callId,
                    callIndex: actual.callIndex,
                    toolName: actual.toolName,
                  },
                };
                return executeGrantedTool({
                  toolId: writer.id,
                  params: actual.args,
                  origin: 'model',
                  occurrenceKey: actual.nativeOccurrence.occurrenceKey,
                  begunInvocationId: actual.nativeOccurrence.occurrenceKey,
                  ctx: {
                    projectPath,
                    sessionId: 'promise-author-child',
                    abort: abort.signal,
                    nativeOccurrence: actual.nativeOccurrence,
                    nativeTurnReference,
                  },
                  tool: {
                    ...definition,
                    execute: async (params) => {
                      applied = await handleToolExecute({
                        toolId: writer.id,
                        params: params as Record<string, unknown>,
                        projectDir: projectPath,
                        sessionId: 'promise-author-child',
                        abort: abort.signal,
                        nativeTurnReference,
                      });
                      return applied;
                    },
                  },
                });
              },
            ),
          ),
        };
      },
    );
    void run.catch(() => undefined);
    await Promise.race([
      published.promise,
      run.then((result) => {
        throw new Error(JSON.stringify(result));
      }),
    ]);
    const state = await host.ports.readNativeWorkbench!({
      projectPath,
      sessionId: original.sessionId,
    });
    await host.ports.answerNativeWorkbenchExecution!({
      projectPath,
      sessionId: original.sessionId,
      id: 'promise-answer',
      questionId: 'promise-question',
      text: 'Apply exactly that Promise intent.',
      allow: true,
      scope: state!.question!.proposedScope,
      expectedRevision: state!.revision,
    });
    answered.resolve();
    expect(await run).toMatchObject({ status: 'completed' });
    expect(applied).toMatchObject({ metadata: { ok: true, applied: true } });
    expect(childCalls).toBe(2);
  } finally {
    answered.resolve();
    abort.abort();
    packageBReadFixture.ports = previousPorts;
    packageBReadFixture.host = previousHost;
    await host.close();
    setTaskSlotResolver(undefined);
    __clearGatewayServicesForTest();
  }
}

const author = { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' } as const;
afterEach(disposeNativeAxisCompletionFixtures);
function arrange(root: string, manualClosed = false) {
  const doc = loadProject(root)!;
  doc.scene_graph = sceneGraphSchema.parse({
    ...doc.scene_graph,
    nodes: [
      {
        id: 'scene-key',
        storyTime: 0,
        presentationOrder: { chapter: 0, pos: 0 },
        presentationSpans: [{ episodeId: 'episode-1', pos: 0 }],
      },
    ],
  });
  doc.promise_registry!.arrangements.push({
    id: 'plant-key',
    promiseId: 'promise-key',
    episodeId: 'episode-1',
    sceneRef: 'scene-key',
    kind: 'plant',
  });
  if (manualClosed)
    Object.assign(doc.promise_registry!.promises[0], {
      status: 'fulfilled',
      statusOrigin: 'author',
    });
  saveProject(root, doc);
}
it('F-B accepts an explicit actual scene claim, preserves its source and reads only accepted progress', async () => {
  const f = await createPackageBAutomaticFixture(
    true,
    async (f) => {
      const doc = loadProject(f.root)!;
      doc.scene_graph = sceneGraphSchema.parse({
        ...doc.scene_graph,
        nodes: [
          {
            id: 'scene-key',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 0 },
            presentationSpans: [{ episodeId: 'episode-1', pos: 0 }],
          },
        ],
      });
      saveProject(f.root, doc);
      await writeAuthorIntent(f.root, [
        {
          type: 'add_promise',
          promise: {
            id: 'promise-key',
            title: 'The hidden key',
            summary: 'The key will be recovered.',
            payoffExpectation: 'Recover the key.',
          },
        },
        {
          type: 'set_arrangement',
          arrangementId: 'plant-key',
          expected: null,
          next: {
            id: 'plant-key',
            promiseId: 'promise-key',
            episodeId: 'episode-1',
            sceneRef: 'scene-key',
            kind: 'plant',
          },
        },
        {
          type: 'author_control',
          promiseId: 'promise-key',
          expected: promiseAuthorControl(doc.promise_registry!.promises[0]),
          operation: 'pause',
        },
      ]);
    },
    {
      promiseAssertion: {
        sceneRef: 'scene-key',
        arrangementId: 'plant-key',
        kind: 'advance',
        semanticClaim: { conclusion: 'partial', basisRefs: [] },
      },
    },
  );
  expect(f.completed.state).toBe('completed');
  const bytes = readFileSync(path.join(f.root, 'project.yaml'));
  await withPackageBCaptureRead(f.root, 'episode-1', author, async (capture, request) => {
    const evidence = await capture(request);
    expect(evidence.value.acceptedFacts.promises).toMatchObject([
      {
        annotation: {
          promise: {
            sceneRef: 'scene-key',
            arrangementId: 'plant-key',
            kind: 'advance',
            semanticClaim: { conclusion: 'partial' },
          },
          source: { episodeId: 'episode-1', span: { bodyStart: 0, bodyEnd: f.eventQuote.length } },
        },
      },
    ]);
    await evidence.assertCurrent();
  });
  const result = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author);
  expect(JSON.parse(result.output)).toMatchObject({
    availability: 'available',
    entries: [
      {
        disposition: 'paused',
        arrangements: [{ binding: 'bound' }],
        occurrences: [{ arrangementId: 'plant-key', sceneRef: 'scene-key', kind: 'advance' }],
        progress: {
          stage: 'echoed',
          fulfillment: 'unknown',
          extent: 'lower-bound',
          coverage: 'incomplete',
        },
      },
    ],
  });
  const scene = JSON.parse(
    (await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author, { sceneId: 'scene-key' }))
      .output,
  );
  expect(scene.entries).toHaveLength(1);
  expect(scene.entries[0].occurrences).toMatchObject([
    { sceneRef: 'scene-key', arrangementId: 'plant-key', kind: 'advance' },
  ]);
  const otherScene = JSON.parse(
    (
      await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author, {
        sceneId: 'other-scene',
      })
    ).output,
  );
  expect(otherScene.entries).toEqual([]);
  expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(bytes);
  expect(loadProject(f.root)!.promise_registry!.occurrences).toEqual([]);
}, 60_000);
it('F-B rejects an extractor scene outside the actual accepted episode', async () => {
  const f = await createPackageBAutomaticFixture(true, (f) => arrange(f.root), {
    promiseAssertion: {
      sceneRef: 'foreign-scene',
      kind: 'payoff',
      semanticClaim: { conclusion: 'fulfills', basisRefs: [] },
    },
  });
  expect(f.completed.state).not.toBe('completed');
  expect(JSON.stringify(f.completed)).toContain('source-annotation-scene-outside-episode');
  expect(loadProject(f.root)!.promise_registry!.occurrences).toEqual([]);
});
it('F-B replacement publication withdraws accepted occurrences while retaining manual closure and originals', async () => {
  const f = await createPackageBAutomaticFixture(true, (f) => arrange(f.root, true));
  expect(f.completed.state).toBe('completed');
  const first = JSON.parse(
    (await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author)).output,
  );
  expect(first.entries[0]).toMatchObject({
    disposition: 'manual-closed',
    occurrences: [{ kind: 'plant' }],
  });
  const originals = f.withNativeDb((db) =>
    (
      db.prepare('SELECT id, record FROM entries ORDER BY id').all() as {
        id: number;
        record: string;
      }[]
    ).filter((row) => row.record.includes(f.eventQuote)),
  );
  expect(originals.length).toBeGreaterThan(0);
  writeFileSync(
    path.join(f.root, 'chapters/chapter-1.md'),
    'The revised scene contains no key event.',
  );
  const identity = resolveProjectWorkIdentity(f.root);
  if (!identity.ok) throw new Error('TEST work');
  const gateway = createGatewayModels({
    gatewayDispatch: async () => ({
      model: 'bounded',
      text: JSON.stringify({
        storyTime: 0,
        title: 'Revised accepted extraction',
        patches: [],
        subjects: [],
        sourceAnnotations: [],
      }),
      finishReason: 'stop' as const,
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
    }),
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'promise-withdrawal-TEST',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: f.root,
    gateway,
    resolveWorkIdentity: () => identity.identity,
  });
  try {
    const action = await preparePackageBWorldUpdate(
      host,
      f.root,
      [f.chapterId],
      'promise-withdrawal',
    );
    expect((await host.ports.startNativeSourceUpdate!(action)).state).toBe('completed');
  } finally {
    await host.close();
  }
  const result = JSON.parse(
    (await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author)).output,
  );
  expect(result.entries[0]).toMatchObject({
    disposition: 'manual-closed',
    occurrences: [],
    progress: { stage: 'unknown', fulfillment: 'unknown', coverage: 'unknown' },
  });
  expect(loadProject(f.root)!.promise_registry!.promises[0]).toMatchObject({
    status: 'fulfilled',
    statusOrigin: 'author',
  });
  f.withNativeDb((db) => {
    for (const row of originals)
      expect(db.prepare('SELECT record FROM entries WHERE id=?').get(row.id)).toEqual({
        record: row.record,
      });
  });
}, 60_000);
