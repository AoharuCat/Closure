import { z } from 'zod';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createEmptyProjectDocument,
  loadProject,
  onFieldEdited,
  saveProject,
} from '../../main/sync';
import {
  executeGrantedTool,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  setTaskSlotResolver,
} from '@closure/desktop-agent';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import {
  sceneGraphSchema,
  episodeOutlineSchema,
  projectDocumentSchema,
  type ModelRef,
  type NativeDialoguePorts,
  type PiNativeLiveToolOccurrence,
  type PiNativeOperationRef,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';
import { promiseLedgerUpdateHandler } from '../../main/ipc/toolHandlers/promiseLedgerHandlers';
import { assetCardsUpdateHandler } from '../../main/ipc/toolHandlers/assetCardsHandlers';
import { creativeBriefUpdateHandler } from '../../main/ipc/toolHandlers/creativeBriefHandlers';
import { creativePreferencesUpdateHandler } from '../../main/ipc/toolHandlers/creativePreferencesHandlers';
import {
  growthCurveUpdateHandler,
  pacingCurveUpdateHandler,
} from '../../main/ipc/toolHandlers/curveHandlers';
import { episodeOutlinesUpdateHandler } from '../../main/ipc/toolHandlers/episodeOutlinesHandlers';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  latestSourceObservation,
  resolveProjectWorkIdentity,
  sourceLifecycleReadPort,
} from '../../main/fs/sourceObserver';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
  readNativeChapterWorldSource,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { ToolHandler } from '../../main/ipc/toolHandlers/types';
const route = vi.hoisted(() => ({
  ports: {} as NativeDialoguePorts,
  observationFailure: false,
  receiptFailure: false,
  preFailure: false,
  postFailure: false,
  gitCount: 0,
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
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
      throw new Error('no provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('no provider');
    },
  })),
);
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>()),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_, key) => route.ports[key as keyof NativeDialoguePorts] },
  ),
}));
vi.mock('../../main/fs/sourceObserver', async (original) => {
  const module = await original<typeof import('../../main/fs/sourceObserver')>();
  return {
    ...module,
    reportSourceObservation: (...args: Parameters<typeof module.reportSourceObservation>) => {
      if (route.observationFailure) throw new Error('owned-post-observation-failed');
      return module.reportSourceObservation(...args);
    },
  };
});
vi.mock('../../main/runtime/piDurable/nativeOperationTool', async (original) => {
  const module =
    await original<typeof import('../../main/runtime/piDurable/nativeOperationTool')>();
  return {
    ...module,
    executeNativeOperationTool: (input: Parameters<typeof module.executeNativeOperationTool>[0]) =>
      module.executeNativeOperationTool({
        ...input,
        beforeSettle: (key) => {
          input.beforeSettle?.(key);
          if (route.receiptFailure) throw new Error('owned-native-receipt-persistence-failed');
        },
      }),
  };
});
// Actual checkpoint manager/binding rows, mocked Git I/O. No App or Git process.
vi.mock('@closure/storage-engine/fs/gitOperations', () => ({
  isGitRepo: async () => true,
  initRepo: async () => undefined,
  statusCount: async () => 1,
  createNode: async (_: string, label: string) => {
    if (route.preFailure && label.includes('开始前'))
      throw new Error('owned-pre-checkpoint-failed');
    if (route.postFailure && label.includes('结束'))
      throw new Error('owned-post-checkpoint-failed');
    return { oid: (++route.gitCount).toString(16).padStart(40, '0') };
  },
}));
interface WriterCase {
  tool: string;
  field: string;
  handler: ToolHandler;
  seed: unknown;
  params: Record<string, unknown>;
  expected: unknown;
}
const cases: WriterCase[] = [
  {
    tool: 'promise_ledger_update',
    field: 'promise_registry',
    handler: promiseLedgerUpdateHandler,
    seed: {
      promises: [
        {
          id: 'p1',
          title: 'One',
          summary: 'Original',
          status: 'open',
          statusOrigin: 'initial',
          paused: false,
        },
      ],
      beats: [],
    },
    params: {
      actions: [
        {
          type: 'set_arrangement',
          arrangementId: 'plant-1',
          expected: null,
          next: { id: 'plant-1', promiseId: 'p1', episodeId: 'e1', sceneRef: 's1', kind: 'plant' },
        },
        {
          type: 'author_control',
          promiseId: 'p1',
          expected: { status: 'open', statusOrigin: 'initial', paused: false },
          operation: 'pause',
        },
      ],
    },
    expected: {
      promises: [
        { id: 'p1', title: 'One', summary: 'Original', statusOrigin: 'author', paused: true },
      ],
      arrangements: [
        { id: 'plant-1', promiseId: 'p1', episodeId: 'e1', sceneRef: 's1', kind: 'plant' },
      ],
      occurrences: [],
    },
  },
  {
    tool: 'asset_cards_update',
    field: 'asset_cards',
    handler: assetCardsUpdateHandler,
    seed: [
      { id: 'c1', type: 'character', name: 'One', summary: 'Original' },
      { id: 'c2', type: 'character', name: 'Untouched' },
    ],
    params: { actions: [{ op: 'update_card', cardId: 'c1', patch: { summary: 'Changed' } }] },
    expected: [
      { id: 'c1', name: 'One', summary: 'Changed' },
      { id: 'c2', name: 'Untouched' },
    ],
  },
  {
    tool: 'creative_brief_update',
    field: 'creative_brief',
    handler: creativeBriefUpdateHandler,
    seed: {
      rawRequirement: 'Preserved author requirement',
      tone: 'Original',
      genre_tags: ['fantasy'],
      commitments: [{ type: 'setup', content: 'Preserved' }],
    },
    params: { updates: { tone: 'Changed', world_constitution: 'must-be-ignored' } },
    expected: {
      rawRequirement: 'Preserved author requirement',
      tone: 'Changed',
      genre_tags: ['fantasy'],
      commitments: [{ type: 'setup', content: 'Preserved' }],
    },
  },
  {
    tool: 'creative_preferences_update',
    field: 'creative_preferences',
    handler: creativePreferencesUpdateHandler,
    seed: { outline_depth: 'skeleton', note: 'Original' },
    params: { updates: { note: 'Changed' } },
    expected: { outline_depth: 'skeleton', note: 'Changed' },
  },
  {
    tool: 'growth_curve_update',
    field: 'growth_curve',
    handler: growthCurveUpdateHandler,
    seed: [
      { character_id: 'c1', start_state: 'Original', desire: 'Preserved' },
      { character_id: 'c2', start_state: 'Untouched' },
    ],
    params: {
      actions: [{ op: 'update_curve', character_id: 'c1', patch: { end_state: 'Changed' } }],
    },
    expected: [
      { character_id: 'c1', start_state: 'Original', desire: 'Preserved', end_state: 'Changed' },
      { character_id: 'c2', start_state: 'Untouched' },
    ],
  },
  {
    tool: 'pacing_curve_update',
    field: 'pacing_curve',
    handler: pacingCurveUpdateHandler,
    seed: {
      unit: 'scene',
      points: [
        { refId: 's1', intensity: 2 },
        { refId: 's2', intensity: 3 },
      ],
      risks: ['Preserved'],
    },
    params: { actions: [{ op: 'update_point', point: { refId: 's1', intensity: 7 } }] },
    expected: {
      unit: 'scene',
      points: [
        { refId: 's1', intensity: 7 },
        { refId: 's2', intensity: 3 },
      ],
      risks: ['Preserved'],
    },
  },
  {
    tool: 'episode_outlines_update',
    field: 'episode_outlines',
    handler: episodeOutlinesUpdateHandler,
    seed: [
      { id: 'e1', index: 1, title: 'Original', phase_ref: 'ghost', summary: 'Preserved' },
      { id: 'e2', index: 2, title: 'Untouched' },
    ],
    params: { actions: [{ op: 'update_episode', episodeId: 'e1', patch: { title: 'Changed' } }] },
    expected: [
      { id: 'e1', index: 1, title: 'Changed', phase_ref: 'ghost', summary: 'Preserved' },
      { id: 'e2', index: 2, title: 'Untouched' },
    ],
  },
];
const hosts: ClosureDialogueHost[] = [];
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  while (hosts.length) await hosts.pop()!.close();
  setTaskSlotResolver(undefined);
  __clearGatewayServicesForTest();
  closeDb();
  route.observationFailure = false;
  route.receiptFailure = false;
  route.preFailure = false;
  route.postFailure = false;
});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

type Scenario =
  | 'own'
  | 'own-false'
  | 'own-legacy'
  | 'before-drift'
  | 'aba'
  | 'foreign-target'
  | 'foreign-work'
  | 'params-tamper'
  | 'locked'
  | 'readonly'
  | 'ancestor-revoked'
  | 'cancel'
  | 'observation-failure'
  | 'receipt-failure'
  | 'pre-checkpoint-failure'
  | 'post-checkpoint-failure'
  | 'after-drift'
  | 'queued-lock-revocation';
const scenarios: Scenario[] = [
  'own',
  'own-false',
  'before-drift',
  'aba',
  'foreign-target',
  'foreign-work',
  'params-tamper',
  'locked',
  'readonly',
  'ancestor-revoked',
  'cancel',
];
const promiseCase = cases.shift()!;
const matrix = cases
  .flatMap((writer) => scenarios.map((scenario) => ({ writer, scenario })))
  .concat(
    (
      [
        'observation-failure',
        'receipt-failure',
        'pre-checkpoint-failure',
        'post-checkpoint-failure',
        'after-drift',
        'queued-lock-revocation',
      ] as const
    ).map((scenario) => ({ writer: cases[0], scenario })),
    [{ writer: cases[3], scenario: 'own-legacy' as const }],
    (
      [
        'own',
        'foreign-target',
        'readonly',
        'locked',
        'ancestor-revoked',
        'params-tamper',
        'before-drift',
      ] as const
    ).map((scenario) => ({ writer: promiseCase, scenario })),
  );

it.each(matrix)(
  '$writer.tool actual native field protocol: $scenario',
  async ({ writer, scenario }) => {
    const root = mkdtempSync(path.join(tmpdir(), 'native-creative-field-'));
    allowPath(root);
    cleanups.push(() => revokePath(root));
    const doc = createEmptyProjectDocument('Owned native creative field');
    (doc as Record<string, unknown>)[writer.field] = writer.seed;
    if (writer.tool === 'promise_ledger_update') {
      doc.episode_outlines = [episodeOutlineSchema.parse({ id: 'e1', index: 0, title: 'One' })];
      doc.scene_graph = sceneGraphSchema.parse({
        nodes: [
          {
            id: 's1',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 0 },
            presentationSpans: [{ episodeId: 'e1', pos: 0 }],
          },
        ],
        edges: [],
        lines: [],
      });
    }
    if (scenario === 'locked') {
      doc.field_metadata ??= {};
      doc.field_metadata[writer.field as keyof typeof doc.field_metadata] = {
        version: 0,
        source: 'user',
        locked: true,
        dependsOn: [],
        stale: false,
      };
    }
    saveProject(root, projectDocumentSchema.parse(doc));
    const file = path.join(root, 'project.yaml');
    if (scenario === 'own-legacy') {
      const raw = readNativeChapterProjectDocument(root);
      raw.growth_curve = {
        c1: { start_state: 'Original', desire: 'Preserved' },
        c2: { start_state: 'Untouched' },
      };
      writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8');
    }
    const beforeBytes = readFileSync(file);
    let expectedNoWriteBytes = beforeBytes;
    ensureProject({
      name: 'Owned field',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    const registration = getProject(path.resolve(root))!;
    const identity = resolveProjectWorkIdentity(root);
    if (!identity.ok) throw new Error(identity.errorKind);
    const oldField = await sourceLifecycleReadPort.observeSource({
      projectPath: root,
      identity: { work: identity.identity, domain: 'creative-field', sourceId: writer.field },
    });
    if (!oldField.ok) throw new Error(oldField.errorKind);
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    const ref = { keyId: 'owned', modelId: 'bounded' };
    setTaskSlotResolver(() => ref);
    const question: PiNativeToolSpec = {
      id: 'workbench_request_execution',
      description: 'Actual author question',
      parametersJson: { type: 'object' },
    };
    const chain: PiNativeToolSpec = {
      id: 'write_chapter',
      description: 'Native bounded child entry',
      parametersJson: { type: 'object' },
    };
    const tool: PiNativeToolSpec = {
      id: writer.tool,
      description: 'Actual field writer',
      parametersJson: { type: 'object' },
    };
    const permissionMode =
      scenario === 'readonly' ? ('readonly' as const) : ('discussion' as const);
    const capture = captureNativeAuthorOperation(
      {
        projectPath: root,
        permissionMode,
        tools: [question, chain],
        roleToolCandidates: { dispatch: [tool] },
      },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1000000 }),
    );
    const published = deferred(),
      answered = deferred(),
      abort = new AbortController();
    cleanups.push(() => {
      answered.resolve();
      abort.abort();
    });
    let rootCalls = 0,
      childCalls = 0,
      writerCalls = 0;
    let childResult: unknown,
      writeResult: Awaited<ReturnType<ToolHandler>> | undefined,
      operation: PiNativeOperationRef | undefined;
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
            (message) => message.role === 'user' && message.content === 'Actual field child.',
          )
        ) {
          childCalls++;
          return childCalls === 1
            ? {
                ...response('Apply scoped field.'),
                finishReason: 'tool_use',
                toolCalls: [
                  {
                    id: 'writer',
                    name: writer.tool,
                    arguments: JSON.stringify({
                      ...writer.params,
                      ...(scenario === 'own-false' ? { autoApply: false } : {}),
                    }),
                  },
                ],
              }
            : response('Next protected action after own field transition.');
        }
        rootCalls++;
        if (rootCalls === 1)
          return {
            ...response('Ask actual author.'),
            finishReason: 'tool_use',
            toolCalls: [{ id: 'q', name: question.id, arguments: '{}' }],
          };
        if (rootCalls === 2)
          return {
            ...response('Run source-bound child.'),
            finishReason: 'tool_use',
            toolCalls: [{ id: 'chain', name: chain.id, arguments: '{}' }],
          };
        return response('Outcome retained.');
      },
    });
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'owned-native-fields',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      workbenchSources: sourceLifecycleReadPort,
      resolveWorkbenchIdentity: () => identity.identity,
      resolveWorkIdentity: () => identity.identity,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    hosts.push(host);
    route.ports = host.ports;
    const lockAcquired = deferred(),
      releaseLock = deferred();
    let queuedLock: Promise<void> | undefined;
    cleanups.push(releaseLock.resolve);
    if (scenario === 'queued-lock-revocation') {
      route.ports = {
        ...host.ports,
        prepareNativeWorkbenchEffect: async (input) => {
          await host.ports.prepareNativeWorkbenchEffect!(input);
          const { withProjectLock } = await import('@closure/storage-engine/fs/projectWriteLock');
          queuedLock = withProjectLock(root, async () => {
            lockAcquired.resolve();
            await releaseLock.promise;
          });
          await lockAcquired.promise;
        },
      };
    }
    const original = {
      projectPath: root,
      sessionId: 'R',
      originalRequestId: 'actual-field-author',
    };
    const run = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'R',
        requestId: original.originalRequestId,
        userContent: 'Change exactly one selected field after asking.',
        permissionMode,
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
            id: 'field-question',
            text: 'Change only the selected field?',
            expectedRevision: 0,
            scope: {
              taskId: original.originalRequestId,
              goal: 'Exact field only',
              targets: [
                { domain: 'field', id: scenario === 'foreign-target' ? 'outline' : writer.field },
              ],
              toolIds: [writer.tool],
              termination: { kind: 'task', taskId: original.originalRequestId },
            },
          });
          published.resolve();
          await answered.promise;
          return { output: 'Actual author answer recorded.' };
        }
        const occurrence: PiNativeLiveToolOccurrence = {
          kind: 'live-tool',
          sourceMessageId: call.sourceMessageId,
          callId: call.callId,
          callIndex: call.callIndex,
          toolName: call.toolName,
        };
        const validator = await createNativeChapterSourceValidator({
          projectPath: root,
          basis: {
            version: 1,
            project: readNativeChapterProjectDocument(root),
            style: { state: 'absent' },
            world: {
              state: 'present',
              projectId: registration.projectId,
              ...readNativeChapterWorldSource(registration.projectId),
            },
            priorChapters: [],
          },
          readReceipts: (input) => host.ports.readNativeOperationSourceReceipts!(input),
        });
        childResult = await host.ports.runNativeChild(
          {
            projectPath: root,
            childSessionId: 'field-child',
            parentSessionId: 'R',
            requestId: 'field-child-request',
            role: 'owned-field-worker',
            systemPrompt: 'Exact native field worker',
            taskPrompt: 'Actual field child.',
            permissionMode: scenario === 'readonly' ? 'readonly' : 'discussion',
            tools: [tool],
            maxRounds: 3,
            abort: abort.signal,
            operation: {
              ref: original,
              role: 'dispatch',
              source: 'owned-native-field',
              invocationKey: 'actual-field',
              attempt: 1,
              localRoot: true,
              toolOccurrence: occurrence,
              sourceRevisions: validator.sourceRevisions,
              validateSource: validator.validateSource,
              onOperationBound: (value) => {
                operation = value;
                validator.bindOperation(value);
              },
            },
          },
          async (actual) => {
            writerCalls++;
            if (scenario === 'before-drift' || scenario === 'aba') {
              const before = (loadProject(root)! as Record<string, unknown>)[writer.field];
              const changed = structuredClone(before) as
                | Record<string, unknown>
                | Array<Record<string, unknown>>;
              if (Array.isArray(changed)) {
                const key =
                  writer.field === 'asset_cards'
                    ? 'name'
                    : writer.field === 'growth_curve'
                      ? 'start_state'
                      : 'title';
                changed[0][key] = 'External author edit';
              } else if (writer.field === 'pacing_curve')
                (changed.points as Array<{ intensity: number }>)[0].intensity = 8;
              else if (writer.field === 'promise_registry')
                (changed.promises as Array<{ summary: string }>)[0].summary =
                  'External author edit';
              else
                changed[writer.field === 'creative_brief' ? 'tone' : 'note'] =
                  'External author edit';
              const { withProjectLock } = await import(
                '@closure/storage-engine/fs/projectWriteLock'
              );
              await withProjectLock(root, () => {
                onFieldEdited(root, writer.field as Parameters<typeof onFieldEdited>[1], changed);
                if (scenario === 'aba')
                  onFieldEdited(root, writer.field as Parameters<typeof onFieldEdited>[1], before);
              });
              expectedNoWriteBytes = readFileSync(file);
            }
            if (scenario === 'ancestor-revoked') {
              const state = await host.ports.readNativeWorkbench!({
                projectPath: root,
                sessionId: 'R',
              });
              await host.ports.revokeNativeWorkbenchExecution!({
                projectPath: root,
                sessionId: 'R',
                expectedRevision: state!.revision,
              });
            }
            if (scenario === 'readonly') {
              // The actual native child state caps its inherited parent grant. The
              // serialized legacy readonly label above deliberately grants nothing.
              const state = await host.ports.readNativeWorkbench!({
                projectPath: root,
                sessionId: 'field-child',
              });
              await host.ports.revokeNativeWorkbenchExecution!({
                projectPath: root,
                sessionId: 'field-child',
                expectedRevision: state!.revision,
              });
              expect(
                await host.ports.readNativeWorkbenchPolicy!({
                  projectPath: root,
                  sessionId: 'field-child',
                }),
              ).toBe('discussion');
            }
            if (scenario === 'cancel') abort.abort();
            if (scenario === 'observation-failure') route.observationFailure = true;
            if (scenario === 'receipt-failure') route.receiptFailure = true;
            if (scenario === 'pre-checkpoint-failure') route.preFailure = true;
            if (!actual.nativeOccurrence) throw new Error('actual native occurrence required');
            const nativeTurnReference = {
              sessionId: 'field-child',
              originalRequestId: 'field-child-request',
              toolOccurrence: {
                kind: 'live-tool' as const,
                sourceMessageId: actual.sourceMessageId,
                callId: actual.callId,
                callIndex: actual.callIndex,
                toolName: actual.toolName,
              },
            };
            const pending = executeGrantedTool({
              toolId: writer.tool,
              params: actual.args,
              origin: 'model',
              occurrenceKey: actual.nativeOccurrence.occurrenceKey,
              begunInvocationId: actual.nativeOccurrence.occurrenceKey,
              ctx: {
                projectPath: root,
                sessionId: 'field-child',
                abort: actual.abort ?? abort.signal,
                nativeOccurrence: actual.nativeOccurrence,
                nativeTurnReference,
              },
              tool: {
                id: writer.tool,
                description: tool.description,
                parameters: z.record(z.string(), z.unknown()),
                execute: async (params) => {
                  writeResult = await writer.handler({
                    params: {
                      ...params,
                      autoApply: true,
                      ...(scenario === 'params-tamper' ? { unboundOperand: 'foreign' } : {}),
                    },
                    projectDir:
                      scenario === 'foreign-work' ? path.join(root, 'foreign-work') : root,
                    sessionId: 'field-child',
                    abort: actual.abort ?? abort.signal,
                    nativeTurnReference,
                  });
                  return writeResult;
                },
              },
            });
            if (scenario === 'queued-lock-revocation') {
              await lockAcquired.promise;
              const state = await host.ports.readNativeWorkbench!({
                projectPath: root,
                sessionId: 'R',
              });
              await host.ports.revokeNativeWorkbenchExecution!({
                projectPath: root,
                sessionId: 'R',
                expectedRevision: state!.revision,
              });
              releaseLock.resolve();
              await queuedLock;
            }
            const result = await pending;
            if (scenario === 'after-drift')
              writeFileSync(file, readFileSync(file, 'utf8').replace('Changed', 'External drift'));
            if (scenario === 'post-checkpoint-failure') route.postFailure = true;
            return result;
          },
        );
        return { output: JSON.stringify(childResult) };
      },
    );
    void run.catch(() => undefined);
    await Promise.race([
      published.promise,
      run.then((result) => {
        throw new Error(JSON.stringify(result));
      }),
    ]);
    expect(writerCalls).toBe(0);
    const state = await host.ports.readNativeWorkbench!({ projectPath: root, sessionId: 'R' });
    await host.ports.answerNativeWorkbenchExecution!({
      projectPath: root,
      sessionId: 'R',
      id: 'actual-answer',
      questionId: 'field-question',
      text: 'Yes, exactly that field.',
      allow: true,
      scope: state!.question!.proposedScope,
      expectedRevision: state!.revision,
    });
    answered.resolve();
    const result = await run;
    const persisted = loadProject(root)! as Record<string, unknown>;
    if (
      scenario === 'own' ||
      scenario === 'own-false' ||
      scenario === 'own-legacy' ||
      scenario === 'post-checkpoint-failure'
    ) {
      expect(
        writeResult,
        JSON.stringify({
          result,
          childResult,
          rootCalls,
          childCalls,
          writerCalls,
          history: writeResult
            ? undefined
            : await host.ports.readNativeSessionHistory!({
                projectPath: root,
                sessionId: 'R',
                limit: 100,
              }),
        }),
      ).toMatchObject({ metadata: { ok: true, applied: true } });
      expect(persisted[writer.field]).toMatchObject(writer.expected as object);
      expect(persisted.meta).toMatchObject({ id: doc.meta.id, name: doc.meta.name });
      expect(persisted.novel).toEqual(doc.novel);
      expect(persisted.world_setting).toEqual(doc.world_setting);
      expect(writerCalls).toBe(1);
      expect(childCalls, JSON.stringify({ result, childResult, writeResult })).toBe(2);
      const receipts = await host.ports.readNativeOperationSourceReceipts!({
        operation: operation!,
      });
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        toolId: writer.tool,
        kind: 'native-chapter-source-mutation',
      });
      const restored = await createNativeChapterSourceValidator({
        projectPath: root,
        operation: operation!,
        readOriginalSourceRevisions: (input) =>
          host.ports.readNativeOperationSourceRevisions!(input),
        readReceipts: (input) => host.ports.readNativeOperationSourceReceipts!(input),
      });
      await restored.validateSource();
      const observed = latestSourceObservation({
        work: identity.identity,
        domain: 'creative-field',
        sourceId: writer.field,
      });
      expect(observed).toMatchObject({ channel: 'tool-write', present: true });
      expect(
        latestSourceObservation({
          work: identity.identity,
          domain: 'project-document',
          sourceId: 'project.yaml',
        }),
      ).toMatchObject({ channel: 'tool-write' });
      const qualified = await sourceLifecycleReadPort.qualifySource({
        projectPath: root,
        ref: oldField.observation.ref,
      });
      expect(qualified.status).toBe('stale');
      if (scenario !== 'post-checkpoint-failure')
        expect(childResult).toMatchObject({ status: 'completed' });
      else {
        const history = await host.ports.readNativeSessionHistory!({
          projectPath: root,
          sessionId: 'R',
          limit: 100,
        });
        expect(JSON.stringify(history)).toContain('workbench-checkpoint-post-failed');
      }
    } else if (['observation-failure', 'receipt-failure', 'after-drift'].includes(scenario)) {
      expect(persisted[writer.field]).not.toEqual(writer.seed);
      expect(childCalls).toBe(1);
      expect(writerCalls).toBe(1);
      expect(childResult).toMatchObject({ status: 'error' });
      if (scenario === 'observation-failure')
        expect(writeResult).toMatchObject({
          metadata: { possiblePartialEffect: true, nativeChapterSourceMutationUncertain: true },
        });
      if (scenario === 'after-drift') {
        const cold = await createNativeChapterSourceValidator({
          projectPath: root,
          operation: operation!,
          readOriginalSourceRevisions: (input) =>
            host.ports.readNativeOperationSourceRevisions!(input),
          readReceipts: (input) => host.ports.readNativeOperationSourceReceipts!(input),
        });
        await expect(cold.validateSource()).rejects.toThrow(/drift|unsettled/);
      } else
        await expect(
          host.ports.readNativeOperationSourceReceipts!({ operation: operation! }),
        ).rejects.toThrow();
    } else {
      if (scenario !== 'before-drift')
        expect(persisted[writer.field]).toEqual(
          (projectDocumentSchema.parse(doc) as Record<string, unknown>)[writer.field],
        );
      // Clean pre-effect refusals settle as `failed-no-effect` so the child model may observe the
      // error and stop on round 2 without any disk or state mutation (`writerCalls <= 1`).
      expect(childCalls).toBeLessThanOrEqual(2);
      expect(readFileSync(file)).toEqual(expectedNoWriteBytes);
    }
    // Read/find/cold validation does not execute another writer/provider.
    expect(writerCalls).toBeLessThanOrEqual(1);
  },
  30000,
);
