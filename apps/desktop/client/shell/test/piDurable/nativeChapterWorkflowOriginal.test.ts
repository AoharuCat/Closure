import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type {
  CliProtocol,
  ModelRef,
  PiNativeChildInput,
  NativeDialoguePorts,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { z } from '../../../../agent/node_modules/zod';
const observed = vi.hoisted(() => ({
  protocol: 'openai-compatible' as 'openai-compatible' | CliProtocol,
  writer: undefined as
    | ReturnType<typeof import('../../../../agent/src/nodes/writer-node')['createWriterNode']>
    | undefined,
  artifact: undefined as unknown,
}));
vi.mock('../../../../agent/src/nodes/writer-node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../agent/src/nodes/writer-node')>();
  return {
    ...actual,
    createWriterNode: (deps: Parameters<typeof actual.createWriterNode>[0]) => {
      const node = actual.createWriterNode({
        ...deps,
        verifier: async () => ({ kind: 'pass' }),
        archiveIo: { read: async () => null, write: async () => undefined },
      });
      observed.writer = node;
      return node;
    },
  };
});
vi.mock('../../../../agent/src/nodes/chapter-chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../agent/src/nodes/chapter-chain')>();
  const mockCreateChapterChainNodes = (
    ...args: Parameters<typeof actual.createChapterChainNodes>
  ) => {
    const definitions = actual.createChapterChainNodes(...args);
    const writer = observed.writer;
    if (!writer) throw new Error('actual production writer not created');
    return [
      {
        id: 'draft-writer-agent',
        checkpointStage: definitions.find((definition) => definition.id === 'draft-writer-agent')!
          .checkpointStage,
        node: {
          ...writer,
          run: async (input: Parameters<typeof writer.run>[0]) => {
            const result = await writer.run(input);
            observed.artifact = result.artifact;
            return result;
          },
        },
      },
    ];
  };
  return {
    ...actual,
    CHAPTER_CHAIN_LOOPS: [],
    createChapterChainNodes: mockCreateChapterChainNodes,
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof actual.createStandardChapterChainNodes>
    ) => ({
      ...actual.createStandardChapterChainNodes(...args),
      chain: mockCreateChapterChainNodes(...args),
      loops: [],
    }),
  };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: observed.protocol,
      cliExecutable: 'owned-no-process-fixture',
    }),
    handleGenerateText: () => {
      throw new Error('actual provider forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('actual provider forbidden');
    },
  })),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('credentials forbidden');
  },
  decrypt: () => {
    throw new Error('credentials forbidden');
  },
}));
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
import { createEmptyProjectDocument } from '../../main/sync';
import {
  createWorkflowRuntime,
  registry,
  RunStateStore,
  setTaskSlotResolver,
} from '@closure/desktop-agent';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import { WRITER_READONLY_TOOL_IDS } from '../../../../agent/src/nodes/writer-node';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { rmBestEffort } from './piDurableFixture';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
const projects: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const unregisterAdapters: Array<() => void> = [];
const sourceProtocols = ['openai-compatible', 'antigravity-cli', 'claude-code-cli'] as const;
const failureModes = [
  'normal',
  'missing-request',
  'uncaptured-cutoff',
  'cancel',
  'foreign-project',
  'foreign-budget',
  'foreign-operation',
  'cold-redo',
] as const;
const parentModel = { keyId: 'parent', modelId: 'book-director' };
const writerModel = { keyId: 'writer', modelId: 'chapter-writer' };
const checkModel = { keyId: 'check', modelId: 'chapter-selfcheck' };
// 2026-10-20 pi-durable 1.3.0：foreign 子回合派发改经 executeTurn→ensureTools，
// 同 host 上与本测试 registry z.object({}) 经 toolInputJsonSchema 投影出的
// actualManifest 规格（{"type":"object","properties":{}}，无 additionalProperties）
// 必须逐字节一致，否则触发 tool-refresh-installed-definition-conflict。
const readonlySpecs = WRITER_READONLY_TOOL_IDS.map((id) => ({
  id,
  description: 'Owned read',
  parametersJson: { type: 'object', properties: {} },
}));
afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
  while (unregisterAdapters.length) unregisterAdapters.pop()!();
  for (const project of projects.splice(0)) {
    revokePath(project);
    closeDb(project);
    rmBestEffort(project);
  }
});
describe('production chapter workflow live original wiring', () => {
  it.each(
    sourceProtocols.flatMap((protocol) =>
      failureModes.map((failure) => [protocol, failure] as const),
    ),
  )(
    'binds real %s writer phases to the exact live original (continuation=%s)',
    async (protocol, failure) => {
      observed.protocol = protocol;
      const isNormal = failure === 'normal' || failure === 'cold-redo';
      const projectPath = mkdtempSync(join(tmpdir(), 'native-live-chapter-'));
      projects.push(projectPath);
      allowPath(projectPath);
      const projectDoc = {
        ...createEmptyProjectDocument('clockwork'),
        episode_outlines: [{ id: 'ep1', index: 0, title: 'Clock' }],
      };
      writeFileSync(join(projectPath, 'project.yaml'), JSON.stringify(projectDoc));
      // Registration order is independent of the writer's declared face.
      for (const id of [...WRITER_READONLY_TOOL_IDS].reverse())
        registry.register({
          id,
          description: 'Owned read',
          parameters: z.object({}),
          execute: async () => ({ title: 'Owned read', output: 'Owned read result' }),
        });
      setTaskSlotResolver((slot) =>
        slot === 'writer-selfcheck'
          ? checkModel
          : slot === 'writer-draft'
            ? writerModel
            : parentModel,
      );
      const actualManifest = createWorkflowRuntime({
        generate: async () => {
          throw new Error('capture must not generate');
        },
      }).captureChapterRoleToolCandidates('suggest');
      const capture = captureNativeOperation(
        {
          projectPath,
          roles: {
            'plan-review': {
              slot: 'plan-review',
              toolCandidates: actualManifest['plan-review'],
              permissionMode: 'suggest',
              maxRounds: 12,
            },
            'writer-selfcheck': {
              slot: 'writer-selfcheck',
              toolCandidates: actualManifest['writer-selfcheck'],
              permissionMode: 'suggest',
              maxRounds: 50,
            },
            'writer-draft': {
              slot: 'writer-draft',
              toolCandidates: actualManifest['writer-draft'],
              permissionMode: 'suggest',
              maxRounds: 50,
            },
          },
          runPlan: { planId: 'real-live-chapter-original' },
        },
        () => ({ ceilingTokens: 1000000 }),
      );
      if (failure === 'cold-redo') captureNativeOrdinarySource(capture, projectPath);
      const calls: Array<{ ref: ModelRef; messages: unknown }> = [];
      let rootCalls = 0;
      let writerCalls = 0;
      const reply = (ref: ModelRef, messages?: unknown): TextGenerationResponse => {
        if (JSON.stringify(messages ?? '').includes('规划审核')) {
          return {
            model: ref.modelId,
            text: JSON.stringify({ verdict: 'pass', summary: 'Plan reviewed', findings: [] }),
            finishReason: 'stop',
            usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
          };
        }
        let text = '';
        let toolCalls: TextGenerationResponse['toolCalls'];
        if (ref.keyId === parentModel.keyId) {
          if (failure === 'cold-redo' && rootCalls === 0) {
            rootCalls++;
            toolCalls = [
              {
                id: 'real-ask-author-call',
                name: 'ask_author',
                arguments: JSON.stringify({
                  question: 'Confirm scope?',
                  readContextChoices: [
                    {
                      episodeId: 'ep1',
                      selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
                    },
                  ],
                }),
              },
            ];
          } else if (rootCalls++ === (failure === 'cold-redo' ? 1 : 0))
            toolCalls = [
              {
                id: 'real-write-chapter-call',
                name: 'write_chapter',
                arguments: '{"episodeId":"ep1"}',
              },
            ];
          else text = 'The chapter operation returned; inspect its committed result.';
        } else if (writerCalls++ === 0)
          text =
            JSON.stringify({
              plan: 'Inspect the brass clock, then repair it.',
              entries: [],
              issues: [],
              execution_plan: [{ scene_ref: 's1', beat_coverage: 'repair', notes: 'plain' }],
              deviations: [],
            }) + '\n<RESEARCH_BRIEF_READY>';
        else if (writerCalls === 2)
          text =
            JSON.stringify({
              title: 'The Brass Clock',
              text: 'The clockmaker set the brass gear in place. The clock struck once.',
              wordCount: 14,
              chapterId: 'chapter-1',
            }) + '\n<DRAFT_READY>';
        else
          text =
            JSON.stringify({
              synopsis: 'The clockmaker repairs a brass clock.',
              present: [{ name: 'The clockmaker' }],
              mentioned: [],
            }) + '\n<CAST_DECLARATION_READY>';
        return {
          model: ref.modelId,
          text,
          ...(toolCalls ? { toolCalls } : {}),
          finishReason: toolCalls ? 'tool_use' : 'stop',
          usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
        };
      };
      const dispatch = async (call: GatewayDispatchCall) => {
        await currentNativePreparationContext()?.assertCurrent();
        calls.push({ ref: call.payload.ref, messages: call.payload.request.messages });
        return reply(call.payload.ref, call.payload.request.messages);
      };
      const gateway = createGatewayModels({ gatewayDispatch: dispatch });
      if (protocol !== 'openai-compatible')
        unregisterAdapters.push(
          registerCliProviderAdapter({
            protocol,
            capabilities: {
              text: true,
              closureTools: true,
              streaming: true,
              structuredOutput: true,
              vision: false,
              toolIsolation: 'verified',
              dynamicTools: 'live',
              roundLimit: 'host-tool-boundary',
              usage: 'turn',
              exactResume: false,
              thinkingLevels: [],
              outputTokenLimit: protocol === 'claude-code-cli',
            },
            discover: async () => ({ protocol, status: 'catalog', checkedAt: 1, models: [] }),
            runTurn: async (input, callbacks) => {
              const ref = { keyId: input.keyId, modelId: input.modelId };
              calls.push({ ref, messages: input.messages });
              let output = reply(ref, [input.system, ...input.messages]);
              callbacks.onUsage(output.usage!, `${input.requestId}:observed`);
              callbacks.onVisibleRound(`${input.requestId}:response`);
              if (output.toolCalls) {
                let batchIdx = 0;
                while (output.toolCalls) {
                  await callbacks.onAssistant({
                    id: `${input.requestId}:batch${batchIdx ? `:${batchIdx}` : ''}`,
                    boundary: 'assistant-round',
                    text: '',
                    toolCalls: output.toolCalls.map((call) => ({
                      id: call.id,
                      name: call.name,
                      arguments: JSON.parse(call.arguments),
                    })),
                  });
                  batchIdx++;
                  output = reply(ref);
                }
                callbacks.onVisibleRound(`${input.requestId}:terminal`);
                return { text: output.text, usage: output.usage, usageComplete: false };
              }
              return { text: output.text, usage: output.usage, usageComplete: false };
            },
          }),
        );
      for (const model of [parentModel, checkModel, writerModel])
        gateway.setModelHardLimits(model.keyId, model.modelId, {
          version: 1,
          provenance: 'deterministic-live-chapter-fixture',
          contextWindow: 4096,
          maxOutputTokens: 2048,
        });
      const openOptions = {
        gateway,
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
        ...(protocol === 'openai-compatible'
          ? {}
          : {
              resolveExternalTurnMode: (_ref: ModelRef, tools: boolean) =>
                tools ? ('closure-tools' as const) : ('text-only' as const),
              qualifyExternalTurn: () => undefined,
              resolveExternalModel: (ref: ModelRef) => ({
                ...ref,
                protocol,
                cliExecutable: 'owned-no-process-fixture',
                baseUrl: '',
                apiKey: '',
                capability: 'text' as const,
              }),
            }),
      };
      const host = await openClosureDialogueHost({ projectPath, ...openOptions });
      hosts.push(host);
      const childInputs: PiNativeChildInput[] = [];
      const childOutcomes: unknown[] = [];
      let continuationRefusal: string | undefined;
      const ledger = () => {
        const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          return db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
        } finally {
          db.close();
        }
      };
      const ports: NativeDialoguePorts = {
        ...host.ports,
        runNativeChild: async (input, execute) => {
          childInputs.push(input);
          if (!isNormal && input.contextContinuation !== undefined) {
            let rejectedInput = input;
            if (failure === 'missing-request')
              rejectedInput = {
                ...input,
                contextContinuation: {
                  ...input.contextContinuation,
                  requestId: 'not-the-committed-request',
                },
              };
            if (failure === 'uncaptured-cutoff')
              rejectedInput = {
                ...input,
                contextContinuation: { ...input.contextContinuation, entryId: '1' } as NonNullable<
                  PiNativeChildInput['contextContinuation']
                > & { entryId: string },
              };
            if (failure === 'cancel')
              await host.ports.cancelNativeOperation!({
                operation: input.operation!.ref,
                reason: 'explicit chapter operation stop',
              });
            if (failure === 'foreign-project' || failure === 'foreign-budget') {
              let foreignHost = host;
              let foreignPath = projectPath;
              if (failure === 'foreign-project') {
                foreignPath = mkdtempSync(join(tmpdir(), 'native-foreign-chapter-'));
                projects.push(foreignPath);
                allowPath(foreignPath);
                writeFileSync(
                  join(foreignPath, 'project.yaml'),
                  JSON.stringify(createEmptyProjectDocument('foreign')),
                );
                const foreignGateway = createGatewayModels({ gatewayDispatch: dispatch });
                for (const model of [parentModel, checkModel, writerModel])
                  foreignGateway.setModelHardLimits(model.keyId, model.modelId, {
                    version: 1,
                    provenance: 'deterministic-foreign-project-fixture',
                    contextWindow: 4096,
                    maxOutputTokens: 2048,
                  });
                foreignHost = await openClosureDialogueHost({
                  projectPath: foreignPath,
                  ...openOptions,
                  gateway: foreignGateway,
                });
                hosts.push(foreignHost);
              }
              const foreignCapture = captureNativeOperation(
                {
                  projectPath: foreignPath,
                  roles: {
                    'plan-review': {
                      slot: 'plan-review',
                      toolCandidates: actualManifest['plan-review'],
                      permissionMode: 'suggest',
                      maxRounds: 12,
                    },
                    'writer-selfcheck': {
                      slot: 'writer-selfcheck',
                      toolCandidates: actualManifest['writer-selfcheck'],
                      permissionMode: 'suggest',
                      maxRounds: 50,
                    },
                  },
                  runPlan: { planId: 'foreign-original-plan' },
                },
                () => ({ ceilingTokens: 1000000 }),
              );
              const foreignRoot = await foreignHost.ports.runNativeOperationRoot!({
                projectPath: foreignPath,
                source: 'fixture-foreign',
                invocationKey: 'exact-foreign-root',
                attempt: 1,
                rootCallKey: 'foreign-first#1',
                role: 'writer-selfcheck',
                systemPrompt: 'Owned foreign source',
                userContent: 'Owned foreign context',
                capture: foreignCapture,
                abort: new AbortController().signal,
              });
              const foreign = await foreignHost.ports.runNativeChild(
                {
                  projectPath: foreignPath,
                  childSessionId: 'actual-foreign-child',
                  parentSessionId: foreignRoot.operation!.sessionId,
                  role: 'draft-writer-agent',
                  requestId: 'actual-foreign-turn',
                  systemPrompt: 'Owned foreign source',
                  taskPrompt: 'Owned foreign context',
                  tools: actualManifest['writer-selfcheck'],
                  toolCandidates: actualManifest['writer-selfcheck'],
                  resolveTools: () => actualManifest['writer-selfcheck'],
                  permissionMode: 'suggest',
                  maxRounds: 50,
                  abort: new AbortController().signal,
                  operation: {
                    ref: foreignRoot.operation!,
                    role: 'writer-selfcheck',
                    source: 'fixture-foreign',
                    invocationKey: 'foreign-child',
                    attempt: 1,
                  },
                },
                async () => ({ output: 'no effect' }),
              );
              expect(foreign.status, JSON.stringify(foreign)).toBe('completed');
              rejectedInput = {
                ...input,
                contextContinuation: {
                  sessionId: 'actual-foreign-child',
                  requestId: 'actual-foreign-turn',
                },
              };
            }
            if (failure === 'foreign-operation') {
              const first = childInputs[0];
              const unrelated = await host.ports.runNativeChild(
                {
                  ...first,
                  childSessionId: 'same-budget-unrelated-child',
                  requestId: 'same-budget-unrelated-turn',
                  operation: {
                    ...first.operation!,
                    invocationKey: first.operation!.invocationKey.replace(
                      ':node:draft-writer-agent:',
                      ':node:unrelated-agent:',
                    ),
                    onOperationBound: undefined,
                  },
                },
                async () => ({ output: 'no effect' }),
              );
              expect(unrelated.status, JSON.stringify(unrelated)).toBe('completed');
              rejectedInput = {
                ...input,
                contextContinuation: {
                  sessionId: 'same-budget-unrelated-child',
                  requestId: 'same-budget-unrelated-turn',
                },
              };
            }
            const before = ledger();
            const denied = await host.ports.runNativeChild(rejectedInput, execute);
            expect(denied.status, JSON.stringify(denied)).toBe('error');
            if (denied.status !== 'error')
              throw new Error('foreign/cancelled continuation dispatched');
            continuationRefusal = denied.error;
            expect(ledger()).toEqual(before);
            return denied;
          }
          return host.ports.runNativeChild(input, execute).then((result) => {
            childOutcomes.push(result);
            return result;
          });
        },
        createNativeChapterSourceValidator: async (source) =>
          createNativeChapterSourceValidator({
            ...source,
            readOriginalSourceRevisions: async (input) =>
              host.ports.readNativeOperationSourceRevisions!(input),
            readReceipts: async (input) => host.ports.readNativeOperationSourceReceipts!(input),
          }),
      };
      const forbiddenGenerate = vi.fn(async (): Promise<never> => {
        throw new Error('unqualified second model executor');
      });
      const workflow = createWorkflowRuntime({
        nativeDialogue: ports,
        generate: forbiddenGenerate,
      });
      const parent = await workflow.createSession({ agentName: 'creative-director', projectPath });
      const chainEvents: import('@closure/desktop-agent').ChainStreamEvent[] = [];
      let chapterStatus: string | undefined;
      const rootEvents: unknown[] = [];
      let coldRedoReadContext: import('@closure/shared-contracts').NativeReadContext | undefined;
      const result = await host.ports.runNativeTurn(
        {
          projectPath,
          sessionId: parent.id,
          requestId: 'actual-book-turn',
          operationCapture: capture,
          modelRef: parentModel,
          userContent: 'Write the approved first chapter.',
          permissionMode: 'suggest',
          role: 'writer',
          tools: [
            ...(failure === 'cold-redo'
              ? [
                  {
                    id: 'ask_author',
                    description: 'Confirm reading scope',
                    parametersJson: { type: 'object' },
                  },
                ]
              : []),
            {
              id: 'write_chapter',
              description: 'Actual chapter dispatch',
              parametersJson: {
                type: 'object',
                properties: { episodeId: { type: 'string' } },
                required: ['episodeId'],
                additionalProperties: false,
              },
            },
          ],
          maxRounds: 4,
          abort: new AbortController().signal,
          onEvent: (event) => rootEvents.push(event),
        },
        async (call) => {
          if (call.toolName === 'ask_author') {
            const choices = [
              {
                episodeId: 'ep1',
                selection: {
                  version: 1 as const,
                  hBoundary: 'whole-book-author-plan' as const,
                  pov: 'author' as const,
                },
              },
            ];
            const q = await host.ports.publishNativeReadContextQuestion!({
              operation: {
                projectPath,
                sessionId: parent.id,
                originalRequestId: 'actual-book-turn',
              },
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId!,
                callId: call.callId,
                callIndex: call.callIndex!,
                toolName: call.toolName,
              },
              params: call.args,
              questionId: 'read-context:cold-redo',
              choices,
            });
            const answer = { kind: 'candidate' as const, index: 0, text: q.candidates[0].headline };
            await host.ports.answerNativeReadContextQuestion!({
              projectPath,
              sessionId: parent.id,
              ref: q.ref,
              answer,
            });
            return { output: 'Exact scope selected.', metadata: { authorAnswer: answer } };
          }
          if (failure === 'cold-redo') {
            const rc = await host.ports.readNativeReadContext!({
              source: 'ordinary',
              projectPath,
              sessionId: parent.id,
              originalRequestId: 'actual-book-turn',
              episodeId: 'ep1',
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId!,
                callId: call.callId,
                callIndex: call.callIndex!,
                toolName: call.toolName,
              },
            });
            if (rc.status !== 'qualified')
              throw new Error(`cold-redo read context failed: ${JSON.stringify(rc)}`);
            coldRedoReadContext = rc.context;
          }
          const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
            readonly: true,
          });
          try {
            expect(
              db
                .prepare('SELECT status FROM submissions WHERE request_id=?')
                .get('actual-book-turn'),
            ).toEqual({ status: 'placed' });
          } finally {
            db.close();
          }
          const summary = await workflow.runChapterChain(
            parent.id,
            {
              scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
              chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Repair the clock' } },
              chapter_brief: { episodeId: 'ep1', goal: 'Repair the clock' },
              settings_context: 'Owned fixture settings',
              promise_registry: { promises: [], beats: [], version: 0 },
              ...(coldRedoReadContext ? { read_context: { context: coldRedoReadContext } } : {}),
            },
            {
              ...(failure === 'cold-redo'
                ? { mode: { pauseStages: ['draft'] as const, escalateMode: 'ask' as const } }
                : {}),
              abort: call.abort!,
              emitChainEvent: (event) => chainEvents.push(event),
              nativeOperation: {
                ...(coldRedoReadContext ? { readContext: coldRedoReadContext } : {}),
                original: {
                  sessionId: parent.id,
                  originalRequestId: 'actual-book-turn',
                  toolOccurrence: {
                    kind: 'live-tool',
                    sourceMessageId: call.sourceMessageId!,
                    callId: call.callId,
                    callIndex: call.callIndex!,
                    toolName: call.toolName,
                  },
                },
                basis: {
                  version: 1,
                  project: readNativeChapterProjectDocument(projectPath),
                  style: { state: 'absent' },
                  world: { state: 'absent' },
                  priorChapters: [],
                },
              },
            },
          );
          chapterStatus = summary.status;
          if (isNormal) {
            expect(summary.status, JSON.stringify(summary)).toBe(
              failure === 'cold-redo' ? 'paused' : 'completed',
            );
            const selections = chainEvents
              .filter((event) => event.type === 'chain-model-selected')
              .map((event) => event.data);
            expect(selections).toEqual([
              {
                runId: summary.runId,
                nodeId: 'draft-writer-agent',
                role: 'writer-selfcheck',
                phase: 'verification',
                modelRef: checkModel,
                source: 'native-frozen-selection',
              },
              {
                runId: summary.runId,
                nodeId: 'draft-writer-agent',
                role: 'writer-draft',
                phase: 'writing',
                modelRef: writerModel,
                source: 'native-frozen-selection',
              },
              {
                runId: summary.runId,
                nodeId: 'draft-writer-agent',
                role: 'writer-draft',
                phase: 'declaration',
                modelRef: writerModel,
                source: 'native-frozen-selection',
              },
            ]);
            expect(summary.modelSelections).toEqual(selections);
            expect(
              chainEvents.every(
                (event) =>
                  event.type === 'run_phase' ||
                  ('runId' in event.data && event.data.runId === summary.runId),
              ),
            ).toBe(true);
            expect(
              chainEvents.findIndex((event) => event.type === 'chain-model-selected'),
            ).toBeLessThan(chainEvents.findIndex((event) => event.type === 'chain-delta'));
            // Cold JSON checkpoint projection keeps each original phase model after role settings change.
            if (failure !== 'cold-redo')
              setTaskSlotResolver(() => ({
                keyId: 'new-settings',
                modelId: 'unrelated-current-model',
              }));
            const cold = JSON.parse(JSON.stringify(workflow.getChainSnapshot(parent.id)));
            expect(cold.artifacts.native_chapter_operation.modelSelections).toEqual(selections);
          }
          return { output: 'Chapter ready.' };
        },
      );
      expect(result.status, JSON.stringify(result)).toBe('completed');
      if (!isNormal) {
        expect(chapterStatus, JSON.stringify({ rootEvents, childOutcomes })).toBe('error');
        expect(continuationRefusal).toMatch(/native-(child|one-shot|operation|session)/);
        expect(childInputs).toHaveLength(2);
        expect(observed.artifact).toMatchObject({ error: true });
        expect(forbiddenGenerate).not.toHaveBeenCalled();
        return;
      }
      if (failure === 'cold-redo') {
        expect(chapterStatus, JSON.stringify({ rootEvents, childOutcomes })).toBe('paused');
        const saved = workflow.getChainSnapshot(parent.id)!;
        const read = { projectPath, parentSessionId: parent.id, expectedRunId: saved.runId };
        const paused = await host.ports.readNativeChapterCheckpoint!(read);
        expect(paused?.snapshot).toEqual(saved);
        const ownDb = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
        const binding = ownDb
          .prepare(
            'SELECT conversation_id,request_id,binding_json FROM closure_pi_bindings WHERE request_id=?',
          )
          .get(paused!.operation.originalRequestId) as {
          conversation_id: string;
          request_id: string;
          binding_json: string;
        };
        const authority = ownDb
          .prepare(
            "SELECT revisions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
          )
          .get(binding.conversation_id) as { revisions_json: string };
        const originalBinding = JSON.parse(binding.binding_json);
        const proof = JSON.parse(originalBinding.authority.revisions['closure.chapter-execution']);
        const parentGeneration = JSON.parse(
          (
            ownDb.prepare('SELECT record FROM tasks WHERE id=?').get(proof.taskId) as {
              record: string;
            }
          ).record,
        );
        expect(parentGeneration.state.status).toBe('terminal');
        expect(parentGeneration.memos).toBeUndefined();
        const settledBefore = ownDb
          .prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid')
          .all();
        // A reserved field is never a way for a caller to import the main-only proof.
        const reserved = await host.ports.runNativeChild(
          {
            ...childInputs[0],
            childSessionId: 'forged-reserved-child',
            requestId: 'forged-reserved-request',
            sourceRevisions: { 'closure.chapter-execution': JSON.stringify(proof) },
          },
          async () => {
            throw new Error('reserved proof must not execute');
          },
        );
        expect(reserved).toMatchObject({
          status: 'error',
          error: expect.stringContaining('origin-reserved'),
        });
        expect(ownDb.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(
          settledBefore,
        );
        for (const change of [
          'parent-binding',
          'foreign-task',
          'foreign-tool',
          'same-parent-other-call',
          'sibling-child',
          'physical-locator',
          'wrong-node',
          'missing-origin',
          'malformed-parent',
          'malformed-prepared-origin',
        ] as const) {
          const bad = structuredClone(proof);
          if (change === 'parent-binding') bad.parentBindingHash = '0'.repeat(64);
          if (change === 'foreign-task') bad.taskId = proof.toolTaskId;
          if (change === 'foreign-tool') bad.toolTaskId = proof.taskId;
          if (change === 'same-parent-other-call') bad.occurrence.callId = 'other-real-call';
          if (change === 'sibling-child') bad.child.sessionId = childInputs.at(-1)!.childSessionId;
          if (change === 'physical-locator') bad.child.invocationKey += ':next';
          if (change === 'wrong-node') bad.child.nodeId = 'foreign-node';
          const changed = structuredClone(originalBinding);
          if (change === 'malformed-parent') Object.assign(bad, { parent: null });
          if (change === 'malformed-prepared-origin')
            Object.assign(bad, { preparedOrigin: { version: 1 } });
          if (change === 'missing-origin')
            delete changed.authority.revisions['closure.chapter-execution'];
          else changed.authority.revisions['closure.chapter-execution'] = JSON.stringify(bad);
          ownDb
            .prepare(
              'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
            )
            .run(JSON.stringify(changed), binding.conversation_id, binding.request_id);
          ownDb
            .prepare(
              "UPDATE closure_pi_authority SET revisions_json=? WHERE scope='conversation' AND scope_id=?",
            )
            .run(JSON.stringify(changed.authority.revisions), binding.conversation_id);
          try {
            await expect(host.ports.readNativeChapterCheckpoint!(read), change).rejects.toThrow();
          } finally {
            ownDb
              .prepare(
                'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
              )
              .run(binding.binding_json, binding.conversation_id, binding.request_id);
            ownDb
              .prepare(
                "UPDATE closure_pi_authority SET revisions_json=? WHERE scope='conversation' AND scope_id=?",
              )
              .run(authority.revisions_json, binding.conversation_id);
          }
          expect(
            ownDb.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all(),
            change,
          ).toEqual(settledBefore);
        }
        ownDb.close();
        await host.close();
        hosts.pop();
        evictSession(parent.id);
        closeDb(projectPath);
        writerCalls = 0;
        const nextHost = await openClosureDialogueHost({ projectPath, ...openOptions });
        hosts.push(nextHost);
        const coldPorts: NativeDialoguePorts = {
          ...nextHost.ports,
          createNativeChapterSourceValidator: async (source) =>
            createNativeChapterSourceValidator({
              ...source,
              readOriginalSourceRevisions: (input) =>
                nextHost.ports.readNativeOperationSourceRevisions!(input),
              readReceipts: (input) => nextHost.ports.readNativeOperationSourceReceipts!(input),
            }),
        };
        const cold = createWorkflowRuntime({
          nativeDialogue: coldPorts,
          runState: new RunStateStore(),
          generate: forbiddenGenerate,
        });
        expect(cold.getChainSnapshot(parent.id)).toBeUndefined();
        expect(await cold.loadChainSnapshotForResume(parent.id, projectPath, saved.runId)).toEqual(
          saved,
        );
        await cold.claimChapterSnapshotForResume(parent.id, projectPath, saved.runId);
        const redone = await cold.runChapterChain(
          parent.id,
          {},
          {
            resume: { fromSnapshot: true },
            redo: {
              nodeId: 'draft-writer-agent',
              feedback: 'Retain the exact original brass clock task.',
            },
            mode: { pauseStages: ['draft'], escalateMode: 'ask' },
          },
        );
        expect(redone.status, JSON.stringify(redone)).toBe('paused');
        expect(redone.runId).not.toBe(saved.runId);
        const latest = await cold.loadChainSnapshotForResume(parent.id, projectPath, redone.runId);
        const operation = latest?.artifacts.native_chapter_operation as { operation: unknown };
        const execution = latest?.artifacts.native_chain_execution as {
          nodes: Record<string, { attempt: number }>;
        };
        const savedExecution = saved.artifacts.native_chain_execution as typeof execution;
        expect(operation.operation).toEqual(paused!.operation);
        expect(execution.nodes['draft-writer-agent'].attempt).toBeGreaterThan(
          savedExecution.nodes['draft-writer-agent'].attempt,
        );
        expect(forbiddenGenerate).not.toHaveBeenCalled();
        return;
      }
      expect(chapterStatus, JSON.stringify({ rootEvents, childOutcomes })).toBe('completed');
      const modelHistory = workflow.getSession(parent.id)!.chainModelHistory!;
      expect(modelHistory).toHaveLength(1);
      expect(modelHistory[0]!.status).toBe('completed');
      expect(modelHistory[0]!.modelSelections).toEqual(
        chainEvents
          .filter((event) => event.type === 'chain-model-selected')
          .map((event) => event.data),
      );
      expect(modelHistory[0]!.updatedAt).toBeGreaterThan(0);
      expect(observed.artifact).toMatchObject({
        text: 'The clockmaker set the brass gear in place. The clock struck once.',
      });
      expect(forbiddenGenerate).not.toHaveBeenCalled();
      expect(childInputs).toHaveLength(3);
      expect(childInputs[0].operation).toMatchObject({
        localRoot: true,
        toolOccurrence: { callId: 'real-write-chapter-call', toolName: 'write_chapter' },
      });
      expect(childInputs[1].operation?.localRoot).toBeUndefined();
      expect(childInputs[1].operation?.ref.sessionId).toBe(childInputs[0].childSessionId);
      expect(childInputs[1].operation?.ref).toEqual(childInputs[2].operation?.ref);
      expect(calls.map((call) => call.ref)).toEqual(
        protocol === 'openai-compatible'
          ? [parentModel, checkModel, writerModel, writerModel, parentModel]
          : [parentModel, checkModel, writerModel, writerModel],
      );
      expect(JSON.stringify(calls[2].messages)).toContain(
        'Inspect the brass clock, then repair it.',
      );
      expect(JSON.stringify(calls[3].messages)).toContain(
        'The clockmaker set the brass gear in place. The clock struck once.',
      );
      const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        expect(
          db
            .prepare(
              "SELECT DISTINCT json_extract(outcome_json,'$.runBudget.budgetRef') AS ref FROM closure_pi_attempts WHERE status!='denied'",
            )
            .all(),
        ).toHaveLength(1);
        expect(
          db.prepare("SELECT COUNT(*) AS n FROM closure_pi_attempts WHERE status!='denied'").get(),
        ).toEqual({ n: protocol === 'openai-compatible' ? 5 : 4 });
        if (protocol !== 'openai-compatible') {
          const rows = db
            .prepare("SELECT status,outcome_json FROM closure_pi_attempts WHERE status!='denied'")
            .all() as { status: string; outcome_json: string }[];
          expect(rows.every((row) => row.status === 'unknown')).toBe(true);
          for (const row of rows) {
            const budget = JSON.parse(row.outcome_json).runBudget;
            expect(budget.observedTokens).toBe(10);
            expect(budget.settledTokens).toBeUndefined();
            expect(budget.reservedTokens).toBeGreaterThan(10);
          }
        }
      } finally {
        db.close();
      }
    },
  );
});
