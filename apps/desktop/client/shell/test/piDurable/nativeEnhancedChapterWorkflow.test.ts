import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  enhancedGenerationConfigSchema,
  episodeOutlinesSchema,
  sceneGraphSchema,
} from '@closure/shared-contracts';
import type {
  ModelConfig,
  ModelRef,
  NativeDialoguePorts,
  PiNativeEnhancedGoalConsumer,
  PiNativeOperationRef,
  PiNativeTurnEvent,
  TextGenerationResponse,
} from '@closure/shared-contracts';
const transport = vi.hoisted(() => ({
  dispatch: undefined as
    | ((
        call: import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway').GatewayDispatchCall,
      ) => Promise<TextGenerationResponse>)
    | undefined,
  decision: undefined as
    | typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp').dispatchNativeDecisionHttp
    | undefined,
  config: { keys: [] } as Pick<ModelConfig, 'keys' | 'enhancedGeneration'>,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/modelsGateway', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway')>();
  return {
    ...actual,
    createGatewayModels: (options: Parameters<typeof actual.createGatewayModels>[0]) =>
      actual.createGatewayModels({
        ...options,
        gatewayDispatch: (call) => transport.dispatch!(call),
      }),
  };
});
const model = { keyId: 'TEST-output-continuation', modelId: 'TEST-offline-native' };
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      capability: 'text',
      baseUrl: 'https://offline.invalid/v1',
      apiKey: 'TEST-never-used',
    }),
    handleGenerateText: () => {
      throw new Error('unowned physical executor');
    },
    handleGenerateTextStream: () => {
      throw new Error('unowned physical executor');
    },
  })),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => transport.config,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp')>();
  return {
    ...actual,
    dispatchNativeDecisionHttp: (...args: Parameters<typeof actual.dispatchNativeDecisionHttp>) => {
      if (!transport.decision) throw new Error('unowned external decision request');
      return transport.decision(...args);
    },
  };
});
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../../../agent/src/skill/discovery', () => ({ discoverSkills: async () => [] }));
const derived = vi.hoisted(() => ({ rows: [] as string[], fail: true }));
vi.mock('../../../../agent/src/nodes/chapter-chain', async (original) => {
  const actual = await original<typeof import('../../../../agent/src/nodes/chapter-chain')>();
  const wrapNodes = (
    nodes: ReturnType<typeof actual.createChapterChainNodes>,
    args: Parameters<typeof actual.createChapterChainNodes>,
  ) => {
    const route = nodes.findIndex((node) => node.id === 'route-agent');
    // Keep the native writer oneShot adapter and the real review/route chain;
    // a synthetic writer node avoids the unrelated research/download workflow.
    return [
      ...nodes.slice(0, route + 1).map((node) =>
        node.id === 'draft-writer-agent'
          ? {
              ...node,
              node: {
                contract: null,
                run: async ({ run }: any) => {
                  const signal = args[3];
                  if (!signal) throw new Error('real chapter signal required');
                  const result = await args[0](
                    [
                      {
                        id: 'TEST-writer-input',
                        createdAt: 0,
                        role: 'user',
                        content: JSON.stringify({
                          request: 'TEST entire candidate writer output',
                          context: run.artifacts.settings_context,
                        }),
                      },
                    ],
                    'TEST fixture writer',
                    [],
                    signal,
                    {
                      taskType: 'writer-draft',
                      modelRef: {
                        keyId: 'TEST-output-continuation',
                        modelId: 'TEST-offline-native',
                      },
                    },
                  );
                  return { stateKey: 'draft.initial', artifact: JSON.parse(result.content) };
                },
              },
            }
          : node,
      ),
      {
        id: 'world-extractor-physical',
        node: {
          contract: null,
          run: async ({ run }: any) => {
            derived.rows.push(run.artifacts['draft.initial'].text);
            if (derived.fail)
              return {
                stateKey: 'test.derived',
                artifact: { error: true, message: 'synthetic original E failure' },
              };
            return {
              stateKey: 'test.derived',
              artifact: { content: run.artifacts['draft.initial'].text },
            };
          },
        },
      },
    ];
  };
  return {
    ...actual,
    createChapterChainNodes: (...args: Parameters<typeof actual.createChapterChainNodes>) =>
      wrapNodes(actual.createChapterChainNodes(...args), args),
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof actual.createStandardChapterChainNodes>
    ) => {
      const standard = actual.createStandardChapterChainNodes(...args);
      return {
        ...standard,
        chain: wrapNodes(
          standard.chain,
          args as unknown as Parameters<typeof actual.createChapterChainNodes>,
        ),
      };
    },
  };
});
import type { Json } from '@closure/shared-contracts';
import {
  prepareNativeEnhancedChapter,
  readNativeEnhancedChapterMaterial,
  readNativeEnhancedChapterPublication,
} from '../../main/runtime/piDurable/nativeEnhancedChapter';
import {
  compileEnhancedRequirements,
  enhancedRequirementBinding,
  createEnhancedValidator,
  createEnhancedGenerationEngine,
  type EnhancedRequirementIR,
} from '../../../../agent/src/runtime/enhancedGeneration';
import { enhancedHash } from '../../../../agent/src/runtime/enhancedGeneration/value';
import { ENHANCED_TVD_BOOT_PROTOCOL } from '../../../../agent/src/runtime/enhancedGeneration/workspace';
const nativeGoal =
  'Save chapter chapter with title Clock and exact body Solver final body. through the authorized chapter workflow.';
const taggedModels = [0, 1].map((index) => ({
  keyId: model.keyId,
  modelId: `TEST-tagged-${index}`,
}));
function proposedNativeIR(prompt: string): EnhancedRequirementIR {
  const supplied = JSON.parse(prompt) as {
    sources: Array<{ id: string; revision: string; hash: string; kind: string; text: string }>;
    fields: EnhancedRequirementIR['fields'];
    materials: EnhancedRequirementIR['materials'];
  };
  const original = supplied.sources.find((source) => source.kind === 'requirements')!;
  expect(original.text).toContain(nativeGoal);
  const identities = supplied.sources.map(({ id, revision, hash }) => ({ id, revision, hash }));
  const anchors = [
    {
      ...identities.find((source) => source.id === original.id)!,
      locator: `utf16:0:${original.text.length}`,
    },
  ];
  return {
    version: 'closure-requirements/1',
    revision: 'TEST-native-proposal-1',
    sources: identities,
    requirements: [
      { id: 'title', interpretation: 'structured', anchors },
      { id: 'body', interpretation: 'structured', anchors },
      { id: 'publication', interpretation: 'semantic', anchors },
    ],
    fields: supplied.fields,
    assertions: [
      {
        id: 'title',
        requirementIds: ['title'],
        anchors,
        predicate: { kind: 'equals', path: ['title'], value: 'Clock' },
      },
      {
        id: 'body',
        requirementIds: ['body'],
        anchors,
        predicate: { kind: 'equals', path: ['content'], value: 'Solver final body.' },
      },
      {
        id: 'publication',
        requirementIds: ['publication'],
        anchors,
        predicate: {
          kind: 'semantic',
          predicate: 'chapter-publication-inputs-prepared',
          revision: '1',
          operands: { titlePath: ['title'], contentPath: ['content'] },
          materialIds: supplied.materials.map((material) => material.id),
        },
      },
    ],
    expression: {
      op: 'all',
      args: ['title', 'body', 'publication'].map((id) => ({ op: 'assertion' as const, id })),
    },
    materials: supplied.materials,
  };
}
function fixtureValidator() {
  const source = { id: 'original', revision: '1', hash: 'original-hash' },
    anchor = { ...source, locator: 'content' };
  const ir: EnhancedRequirementIR = {
    version: 'closure-requirements/1',
    revision: '1',
    sources: [source],
    requirements: [{ id: 'content', interpretation: 'structured', anchors: [anchor] }],
    fields: [
      { name: 'title', type: 'string' },
      { name: 'content', type: 'string' },
    ],
    assertions: [
      {
        id: 'content',
        requirementIds: ['content'],
        anchors: [anchor],
        predicate: { kind: 'equals', path: ['content'], value: 'Solver final body.' },
      },
    ],
    expression: { op: 'assertion', id: 'content' },
    materials: [],
  };
  const compiled = compileEnhancedRequirements(ir, {
    ...enhancedRequirementBinding(ir),
    accepted: true,
    revision: 'host-proof',
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled));
  return createEnhancedValidator(compiled.program, {
    inputs: {
      revision: '1',
      qualificationRef: 'source',
      evaluate: async (request) => ({ completed: true, binding: request.binding }),
    },
    goal: {
      revision: '1',
      qualificationRef: 'original-goal',
      evaluate: async (request) => ({
        completed: request.candidate.data.content === 'Solver final body.',
        binding: request.binding,
      }),
    },
  });
}
import {
  createWorkflowRuntime,
  _setAuthorProfilePathForTest,
} from '../../../../agent/src/runtime/workflow';
import { setTaskSlotResolver } from '../../../../agent/src/runtime/taskModelRouting';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import { registerBuiltinTools } from '../../../../agent/src/tool/builtin';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { registry } from '../../../../agent/src/tool/registry';
import {
  ensureDialogueHost,
  closeDialogueHostsForProject,
  nativeDialoguePorts,
  captureNativeAuthorOperationForAuthor,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import { readNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb as closeShellDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { rmBestEffort } from '../rmBestEffort';
const roots: string[] = [],
  sessions: string[] = [],
  controllers: AbortController[] = [];
afterEach(async (context) => {
  while (controllers.length) controllers.pop()!.abort();
  for (const root of roots) await closeDialogueHostsForProject(root);
  while (sessions.length) evictSession(sessions.pop()!);
  setTaskSlotResolver(undefined);
  _setAuthorProfilePathForTest(null);
  setExecuteToolFn(undefined);
  transport.dispatch = undefined;
  transport.decision = undefined;
  transport.config = { keys: [] };
  derived.rows = [];
  derived.fail = true;
  closeShellDb();
  for (const root of roots.splice(0)) {
    closeDb(root);
    revokePath(root);
    if (context.task.result?.state === 'fail') {
      console.error('[chapter-failure-fixture]', root);
      const db = new Database(
        path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        writeFileSync(
          path.join(root, 'enhanced-goal-failure.json'),
          JSON.stringify(
            db.prepare('SELECT goal_key,state_json FROM closure_pi_enhanced_goals').all(),
            null,
            2,
          ),
        );
      } finally {
        db.close();
      }
    } else rmBestEffort(root);
  }
});

describe('chapter enhanced final checkpoint integration', () => {
  async function runChapterIntegration(nativeHost: boolean, publishedRevision = false) {
    const projectPath = mkdtempSync(path.join(tmpdir(), 'TEST-native-continuation-'));
    roots.push(projectPath);
    allowPath(projectPath);
    const manuscript = path.join(projectPath, 'chapters/chapter.md');
    mkdirSync(path.dirname(manuscript));
    writeFileSync(manuscript, 'Original author manuscript.\n');
    const document = createEmptyProjectDocument('TEST original plan', 'novel');
    document.episode_outlines = episodeOutlinesSchema.parse([
      { id: 'ep1', index: 0, title: 'Clock', chapterId: 'chapter' },
    ]);
    document.novel = {
      chapters: [
        {
          id: 'chapter',
          title: 'Clock',
          sort_order: 0,
          status: 'draft',
          sections: [{ id: 'section', sort_order: 0, content_file: 'chapters/chapter.md' }],
        },
      ],
      story_decisions: [],
    };
    document.scene_graph = sceneGraphSchema.parse({
      nodes: [
        { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
      ],
      edges: [],
      lines: [],
    });
    saveProject(projectPath, document);
    document.meta.project_id = ensureProject({
      name: document.meta.name,
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    }).projectId;
    saveProject(projectPath, document);
    const choices = [
      {
        episodeId: 'ep1',
        selection: {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'author' as const,
          storyTime: 0,
        },
      },
    ];
    _setAuthorProfilePathForTest(
      path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'TEST-author-profile.md'),
    );
    setTaskSlotResolver(() => model);
    // The narrowed writer above uses a real native oneShot. Review/route nodes,
    // tool results, native authority and the original publication path stay real.
    const priorTools = registry.all();
    registry.__clearForTest();
    registerBuiltinTools();
    setExecuteToolFn((id, params, context) =>
      handleToolExecute({ toolId: id, params: params as Record<string, unknown>, ...context }),
    );
    const priorPorts = {
      qualifyNativeEnhancedChapterCandidate:
        nativeDialoguePorts.qualifyNativeEnhancedChapterCandidate,
    };
    try {
      const dispatches: Array<{ messages: unknown; text: string; finishReason: string }> = [];
      let writerCalls = 0;
      const writerModels: string[] = [],
        writerOperations: PiNativeOperationRef[] = [],
        timeline: string[] = [];
      let proposedIR: EnhancedRequirementIR | undefined,
        finalJudgments = 0,
        publicationCount = 0;
      const goal = publishedRevision
        ? 'Save a fully resolved clock scene with title Clock to chapter chapter through the authorized chapter workflow.'
        : nativeGoal;
      const finalBody = publishedRevision ? 'Revised final body.' : 'Solver final body.';
      const publishedReceipts: Json[] = [];
      let physicalFailure: unknown;
      const readGoalState = () => {
        const db = new Database(
          path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
          { readonly: true },
        );
        try {
          const row = db
            .prepare(
              "SELECT state_json FROM closure_pi_enhanced_goals WHERE json_extract(state_json,'$.family') IN ('write','revise')",
            )
            .get() as { state_json: string };
          return JSON.parse(
            row.state_json,
          ) as import('@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore').NativeEnhancedGoalState;
        } finally {
          db.close();
        }
      };
      if (nativeHost) {
        transport.config = {
          keys: [
            {
              id: model.keyId,
              name: 'TEST offline generators',
              protocol: 'openai-compatible',
              baseUrl: 'https://offline.invalid/v1',
              apiKey: 'TEST-never-used',
              providerTag: 'unmoderated',
              models: [model, ...taggedModels].map((ref) => ({
                id: ref.modelId,
                alias: ref.modelId,
                capability: 'text',
                enabled: true,
              })),
            },
            {
              id: 'TEST-judge',
              name: 'TEST offline decision',
              protocol: 'openai-compatible',
              apiKey: 'TEST-never-used',
              decision: {
                backend: 'google-decisions',
                endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
              },
              models: [
                {
                  id: 'gemini-decision-1',
                  alias: 'TEST decision',
                  capability: 'decision',
                  enabled: true,
                },
              ],
            },
          ],
          enhancedGeneration: enhancedGenerationConfigSchema.parse({
            manualEnabled: true,
            executionMode: 'tvd',
            evaluator: { keyId: 'TEST-judge', modelId: 'gemini-decision-1' },
            taggedRetry: { enabled: true, models: taggedModels },
          }),
        };
        // Only physical provider I/O is synthetic. Qualification, preparation,
        // admission, parsing, settlement and the source-bound evaluator are real.
        transport.decision = async (prepared, signal, _limits, onDispatch) => {
          signal.throwIfAborted();
          expect(prepared.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
          expect(prepared.request.backend).toBe('google-decisions');
          onDispatch();
          const request = prepared.request;
          const payload = JSON.parse(
            request.input
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('\n'),
          );
          expect(JSON.stringify(payload.originalSources)).toContain(goal);
          let selected: string;
          if (request.requestId.startsWith('fidelity-')) {
            expect(writerCalls).toBe(3);
            expect(payload.ir).toEqual(proposedIR);
            timeline.push('fidelity');
            selected = 'faithful';
          } else if (
            payload.candidate?.title === undefined &&
            payload.candidate?.content ===
              'The chapter operation paused with its actual checkpoint.'
          ) {
            // The author reply is now a separate real chat goal. Its acceptance
            // depends on the chapter already published by the original workflow.
            expect(readGoalState()).toMatchObject({
              completed: true,
              publication: { status: 'confirmed' },
            });
            expect(readFileSync(manuscript, 'utf8')).toBe(finalBody);
            if (request.requestId.startsWith('released-goal-'))
              expect(payload.nativeEffects.readbackConfirmed).toBe(true);
            selected = 'completed';
          } else {
            expect(request.questions.map((question) => question.id)).toEqual(['goal']);
            const ready =
              payload.candidate?.title === 'Clock' &&
              (publishedRevision
                ? ['Published first draft.', finalBody].includes(payload.candidate?.content)
                : payload.candidate?.content === finalBody);
            if (request.requestId.startsWith('released-goal-')) {
              expect(ready).toBe(true);
              expect(payload.nativeEffects).toMatchObject({
                readbackConfirmed: true,
                receipt: { metadata: { applied: true } },
              });
              expect(readFileSync(manuscript, 'utf8')).toBe(payload.candidate.content);
              expect(timeline).toContain('cas-receipt');
              expect(timeline).toContain('readback');
              const persisted = readGoalState();
              expect(persisted).toMatchObject({
                completed: false,
                publication: { status: 'confirmed', receipt: payload.nativeEffects.receipt },
              });
              expect(persisted.candidate?.hash).toBe(enhancedHash(payload.candidate));
              timeline.push('final-judge');
              finalJudgments++;
            } else if (request.requestId.startsWith('original-')) {
              expect(proposedIR).toBeUndefined();
              expect(readFileSync(manuscript, 'utf8')).toBe(
                publicationCount ? 'Published first draft.' : 'Original author manuscript.\n',
              );
              timeline.push('readiness');
            } else {
              expect(request.requestId).toMatch(/^evaluation-/);
              expect(proposedIR).toBeDefined();
              timeline.push('validator-decision');
            }
            selected =
              ready &&
              !(
                publishedRevision &&
                request.requestId.startsWith('released-goal-') &&
                payload.candidate.content === 'Published first draft.'
              )
                ? 'completed'
                : 'not-completed';
          }
          const answers = Object.fromEntries(
            request.questions.map((question) => {
              if (question.type !== 'choice' || !question.choices.includes(selected))
                throw new Error('unscripted physical decision question');
              return [
                question.id,
                {
                  type: 'choice',
                  choice: selected,
                  probabilities: Object.fromEntries(
                    question.choices.map((choice) => [choice, choice === selected ? 1 : 0]),
                  ),
                },
              ];
            }),
          );
          return {
            status: 200,
            body: { answers, usage: { total_input_tokens: 5, total_output_tokens: 0 } },
          };
        };
      }
      transport.dispatch = async (call) => {
        const messages = call.payload.request.messages;
        const text = JSON.stringify(messages);
        const system = messages
          .filter((message) => message.role === 'system')
          .map((message) => message.content)
          .join('\n');
        let output = '';
        let finishReason: TextGenerationResponse['finishReason'] = 'stop';
        let toolCalls: TextGenerationResponse['toolCalls'];
        if (nativeHost && system.includes('Compile the requested source-bound requirement IR.')) {
          expect(writerCalls).toBe(3);
          expect(timeline.filter((step) => step === 'readiness')).toHaveLength(3);
          expect(publicationCount).toBe(0);
          proposedIR = proposedNativeIR(
            String(messages.filter((message) => message.role === 'user').at(-1)?.content),
          );
          timeline.push('compile');
          output = JSON.stringify(proposedIR);
        } else if (nativeHost && system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
          expect(proposedIR).toBeDefined();
          expect(timeline).toContain('fidelity');
          expect(text).not.toContain('Rejected normal body.');
          expect(text).not.toContain('TEST original author');
          const result = (id: string) => {
            const message = messages.find(
              (message) => message.role === 'tool' && message.toolCallId === id,
            );
            return message ? JSON.parse(String(message.content)) : undefined;
          };
          const assertions = result('solver-assertions'),
            red = result('solver-red'),
            data = result('solver-data');
          const written = result('solver-write'),
            green = result('solver-green');
          const useTool = (name: string, id: string, args: unknown = {}) => {
            output = '';
            toolCalls = [{ id, name, arguments: JSON.stringify(args) }];
            finishReason = 'tool_use';
          };
          if (!assertions) {
            const view = JSON.parse(
              String(messages.filter((message) => message.role === 'user').at(-1)?.content),
            );
            expect(Object.keys(view).sort()).toEqual(['assertions', 'blankData', 'materials']);
            expect(view.blankData).toEqual({ title: null, content: null });
            timeline.push('solver');
            useTool('tvd_read_assertions', 'solver-assertions');
          } else if (!red) {
            expect(assertions.ok).toBe(true);
            useTool('tvd_run_validator', 'solver-red');
          } else if (!data) {
            expect(red).toMatchObject({ ok: true, value: { completed: false } });
            expect(red.value.failures.length).toBeGreaterThan(0);
            timeline.push('workspace-red');
            useTool('tvd_read_data', 'solver-data');
          } else if (!written) {
            expect(data).toMatchObject({
              ok: true,
              value: { data: { title: null, content: null } },
            });
            const exact = (field: string) =>
              assertions.value.assertions.find(
                (assertion: any) =>
                  assertion.predicate.kind === 'equals' && assertion.predicate.path[0] === field,
              ).predicate.value;
            useTool('tvd_write_data', 'solver-write', {
              expectedRevision: data.value.revision,
              data: { title: exact('title'), content: exact('content') },
            });
          } else if (!green) {
            expect(written).toMatchObject({
              ok: true,
              value: { revision: 1, data: { title: 'Clock', content: 'Solver final body.' } },
            });
            useTool('tvd_run_validator', 'solver-green');
          } else {
            expect(green).toMatchObject({ ok: true, value: { completed: true, failures: [] } });
            timeline.push('workspace-green');
            output = 'Workspace validation completed.';
          }
        } else if (system.includes('TEST original author')) {
          if (!messages.some((message) => message.role === 'tool')) {
            output = '';
            toolCalls = [
              {
                id: 'actual-question',
                name: 'ask_author',
                arguments: JSON.stringify({
                  question: 'Use this chapter author scope?',
                  readContextChoices: choices,
                }),
              },
            ];
            finishReason = 'tool_use';
          } else if (
            !messages.some(
              (message) => message.role === 'tool' && message.toolCallId === 'actual-grant',
            )
          ) {
            output = '';
            toolCalls = [
              { id: 'actual-grant', name: 'workbench_request_execution', arguments: '{}' },
            ];
            finishReason = 'tool_use';
          } else if (
            !messages.some(
              (message) => message.role === 'tool' && message.toolCallId === 'actual-write',
            )
          ) {
            output = '';
            toolCalls = [
              { id: 'actual-write', name: 'write_chapter', arguments: '{"episodeId":"ep1"}' },
            ];
            finishReason = 'tool_use';
          } else output = 'The chapter operation paused with its actual checkpoint.';
        } else if (system.includes('TEST fixture writer')) {
          writerCalls++;
          writerModels.push(call.payload.ref.modelId);
          timeline.push('writer');
          if (publishedRevision && writerCalls === 2) {
            expect(text).toContain('Published first draft.');
            expect(publicationCount).toBe(1);
            expect(finalJudgments).toBe(1);
            expect(readFileSync(manuscript, 'utf8')).toBe('Published first draft.');
            const prior = readGoalState().publicationHistory;
            expect(prior).toHaveLength(1);
            expect(prior![0].receipt).toEqual(publishedReceipts[0]);
          }
          output = JSON.stringify({
            title: 'Clock',
            text: publishedRevision
              ? writerCalls === 1
                ? 'Published first draft.'
                : finalBody
              : nativeHost
                ? `Rejected normal body. Candidate ${writerCalls}.`
                : 'Rejected normal body.',
            wordCount: 20,
            chapterId: 'chapter',
          });
        } else if (system.includes('规划审核'))
          output = JSON.stringify({
            verdict: 'pass',
            summary: 'Original plan is usable',
            findings: [],
          });
        else if (system.includes('出发核查员'))
          output =
            JSON.stringify({
              checklist: {
                entities_checked: true,
                sources_grounded: true,
                gaps_cleared: true,
                contradictions_zero: true,
              },
              pass: true,
              gaps: [],
              suggestions: [],
              archive_issues: [],
            }) + '\n<VERIFICATION_VERDICT_READY>';
        else if (system.includes('故事写作者')) {
          const prompt = messages.filter((message) => message.role === 'user').at(-1)?.content;
          if (String(prompt).includes('<RESEARCH_BRIEF_READY>'))
            output =
              JSON.stringify({
                plan: 'TEST same clock plan',
                entries: [],
                issues: [],
                execution_plan: [{ scene_ref: 's1', beat_coverage: 'repair clock' }],
                deviations: [],
              }) + '\n<RESEARCH_BRIEF_READY>';
          else if (String(prompt).includes('<CAST_DECLARATION_READY>'))
            output =
              JSON.stringify({ synopsis: 'A clock is repaired.', present: [], mentioned: [] }) +
              '\n<CAST_DECLARATION_READY>';
          else {
            writerCalls++;
            output =
              JSON.stringify({
                title: 'Clock',
                text: 'Rejected normal body.',
                wordCount: 20,
                chapterId: 'chapter',
              }) + '\n<DRAFT_READY>';
          }
        } else if (system.includes('路由判决'))
          output = JSON.stringify({
            decision: 'accept_as_truth',
            reason: 'Complete reviewed draft',
          });
        else if (system.includes('完整性审核'))
          output = JSON.stringify({
            findings: [],
            summary: 'Complete draft read',
            degraded: false,
          });
        else if (system.includes('Reader-Audit'))
          output = JSON.stringify({
            verdict: 'pass',
            summary: 'Complete draft read',
            dimensions: [],
            reasons: [],
          });
        else if (system.includes('screenwriting-prose-auditor'))
          output = JSON.stringify({
            classification: 'aligned',
            fiveSignals: {
              goalAndObstacleHonor: 'pass',
              polarityTurnDelivered: 'pass',
              infoGapAndIronyIntact: 'pass',
              stagingAndBlockingGrounded: 'pass',
              voiceAndProseCalibrationMatch: 'pass',
            },
            rationale: 'Aligned draft execution',
            organicElevationHighlights: [],
            executionDriftBlockers: [],
            sceneCraftFindings: [],
            recommendedAction: 'accept',
            verifiedLessons: [],
          });
        else throw new Error(`Unscripted physical request: ${system.slice(0, 100)}`);
        dispatches.push({ messages: structuredClone(messages), text: output, finishReason });
        expect(dispatches.length).toBeLessThanOrEqual(52);
        return {
          model: call.payload.ref.modelId,
          text: output,
          finishReason,
          ...(toolCalls ? { toolCalls } : {}),
          usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
        };
      };
      const physicalGeneration = transport.dispatch;
      transport.dispatch = async (call) => {
        try {
          return await physicalGeneration(call);
        } catch (cause) {
          physicalFailure = cause;
          throw cause;
        }
      };
      const physicalDecision = transport.decision;
      if (physicalDecision)
        transport.decision = async (...args) => {
          try {
            return await physicalDecision(...args);
          } catch (cause) {
            physicalFailure = cause;
            throw cause;
          }
        };
      mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME), { recursive: true });
      writeFileSync(
        path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'),
        JSON.stringify({
          schemaVersion: 1,
          models: {
            [model.keyId]: {
              version: 1,
              provenance: 'TEST physical native response',
              contextWindow: 32768,
              maxOutputTokens: 4096,
            },
          },
        }),
      );
      writeFileSync(
        path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
        JSON.stringify({
          schema: 1,
          defaultPlanId: 'TEST-output-plan',
          plans: { 'TEST-output-plan': { ceilingTokens: 1_000_000 } },
        }),
      );
      const host = await ensureDialogueHost(projectPath);
      const restorers = new Map<string, any>();
      const strategies: string[] = [];
      let pending: { ref: any; candidateSha256: string; data: any } | undefined,
        confirmed: Json | undefined;
      if (!nativeHost)
        nativeDialoguePorts.qualifyNativeEnhancedChapterCandidate = async (request) => {
          if (
            !pending ||
            enhancedHash(request) !==
              enhancedHash({ ref: pending.ref, candidateSha256: pending.candidateSha256 })
          )
            throw new Error('exact dispatching candidate required');
          return { data: pending.data };
        };
      const ports: NativeDialoguePorts = {
        ...nativeDialoguePorts,
        registerNativeEnhancedGoalRestorer: (restorer) => {
          if (nativeHost) host.ports.registerNativeEnhancedGoalRestorer!(restorer);
          else restorers.set(restorer.family, restorer);
        },
        createNativeChapterSourceValidator: (input) =>
          createNativeChapterSourceValidator({
            ...input,
            readOriginalSourceRevisions: (request) =>
              host.ports.readNativeOperationSourceRevisions!(request),
            readReceipts: (request) => host.ports.readNativeOperationSourceReceipts!(request),
          }),
        ...(!nativeHost
          ? ({
              prepareNativeEnhancedChapter: (request) => prepareNativeEnhancedChapter(request),
              readNativeEnhancedChapterMaterial: (request) =>
                readNativeEnhancedChapterMaterial(request),
              readNativeEnhancedChapterPublication: (request) =>
                readNativeEnhancedChapterPublication(request, { confirmedReceipt: confirmed }),
            } satisfies Partial<NativeDialoguePorts>)
          : {}),
        async runNativeEnhancedGoal(input, consumer) {
          expect(input.materials.length).toBeGreaterThan(0);
          if (nativeHost) {
            expect(
              input.materials.find((material) => material.source.domain === 'chapter-file')?.text,
            ).toBe('Original author manuscript.\n');
            const observed: PiNativeEnhancedGoalConsumer = {
              ...consumer,
              async normal(request) {
                strategies.push(request.strategy);
                if (request.strategy === 'tagged') expect(request.attempt).toBeDefined();
                const candidate = await consumer.normal(request);
                if (candidate.kind === 'candidate' && candidate.operation)
                  writerOperations.push(candidate.operation);
                return candidate;
              },
              async publish(request) {
                if (!publishedRevision) expect(timeline).toContain('workspace-green');
                expect(finalJudgments).toBe(publicationCount);
                const receipt = await consumer.publish(request);
                expect((receipt as any).metadata).toMatchObject({
                  applied: true,
                  nativeEnhancedChapter: {
                    ref: input.ref,
                    candidateSha256: request.candidateSha256,
                    data: request.data,
                  },
                });
                expect(readFileSync(manuscript, 'utf8')).toBe(request.data.content);
                publishedReceipts.push(receipt);
                publicationCount++;
                timeline.push('cas-receipt');
                return receipt;
              },
              async validatePublished(request) {
                const valid = await consumer.validatePublished(request);
                if (valid) timeline.push('readback');
                return valid;
              },
            };
            const result = await host.ports.runNativeEnhancedGoal!(input, observed);
            if (!result.view.completed && physicalFailure) throw physicalFailure;
            expect(result.view.completed, JSON.stringify(result.view)).toBe(true);
            return result;
          }
          // This mode isolates the original CAS/E boundary. The separate native
          // mode above never constructs a fixture compiler, validator or engine.
          const engine = createEnhancedGenerationEngine<Json>({
            scope: {
              operationId: input.ref.goalKey,
              requestId: 'enhanced-test',
              signal: input.abort,
            },
            validator: fixtureValidator(),
            taggedRetries: 2,
            host: {
              gate: async () => ({ allowed: true }),
              normal: async (request) => {
                strategies.push(request.strategy);
                return consumer.normal({ strategy: request.strategy });
              },
              async solve(adapter) {
                expect(JSON.stringify(adapter.view)).not.toContain('Rejected normal body.');
                const before = await adapter.executeTool('tvd_run_validator', {});
                expect(before.ok && (before.value as any).completed).toBe(false);
                const data = await adapter.executeTool('tvd_read_data', {});
                if (!data.ok) throw new Error(data.code);
                expect(
                  await adapter.executeTool('tvd_write_data', {
                    expectedRevision: (data.value as any).revision,
                    data: { title: 'Clock', content: 'Solver final body.' },
                  }),
                ).toMatchObject({ ok: true });
              },
              readMaterial: async () => {
                throw new Error('unexpected material tool');
              },
              async publish({ candidate }) {
                pending = { ref: input.ref, candidateSha256: candidate.hash, data: candidate.data };
                const data: Record<string, Json> = JSON.parse(JSON.stringify(candidate.data));
                const receipt = await consumer.publish({ data, candidateSha256: candidate.hash });
                expect((receipt as any).metadata.applied).toBe(true);
                confirmed = receipt;
                expect(await consumer.validatePublished({ data, receipt })).toBe(true);
                expect(readFileSync(manuscript, 'utf8')).toBe(candidate.data.content);
                return receipt;
              },
            },
          });
          const result = await engine.run(40);
          if (result.reason && 'cause' in result.reason) throw result.reason.cause;
          expect(result.completed, JSON.stringify(result)).toBe(true);
          return { view: { completed: true } } as any;
        },
      };
      const forbiddenGenerate = vi.fn(async (): Promise<never> => {
        throw new Error('second model executor');
      });
      const runtime = createWorkflowRuntime({ nativeDialogue: ports, generate: forbiddenGenerate });
      const owner = runtime.createSession({ agentName: 'creative-director', projectPath });
      owner.permissionMode = 'execution';
      sessions.push(owner.id);
      const candidates = runtime.captureChapterRoleToolCandidates('execution');
      const authorTools = [
        {
          id: 'workbench_request_execution',
          description: 'Ask exact native execution scope',
          parametersJson: { type: 'object' },
        },
        {
          id: 'ask_author',
          description: 'Choose actual read scope',
          parametersJson: { type: 'object' },
        },
        {
          id: 'write_chapter',
          description: 'Run requested chapter',
          parametersJson: {
            type: 'object',
            properties: { episodeId: { type: 'string' } },
            required: ['episodeId'],
            additionalProperties: false,
          },
        },
      ];
      const capture = captureNativeAuthorOperationForAuthor({
        projectPath,
        permissionMode: 'execution',
        tools: authorTools,
        roleToolCandidates: candidates,
      });
      expect(capture).toBeDefined();
      // Reuse the actual pre-model intake capture, including the existing target's
      // bytes and file identity. Mutation receipts cannot supply this baseline.
      const sourceBasis = readNativeOrdinarySource(capture!, projectPath);
      expect(sourceBasis?.priorChapters).toMatchObject([
        {
          chapterId: 'chapter',
          relativePath: 'chapters/chapter.md',
          sha256: expect.any(String),
          fileSource: { sha256: expect.any(String) },
        },
      ]);
      const initial = {
        scene_graph: document.scene_graph,
        episode_outlines: document.episode_outlines,
        chapter_brief_input: {
          episodeId: 'ep1',
          brief: { goal: 'TEST preserve original clock plan' },
        },
        settings_context: 'TEST same context',
        promise_registry: { promises: [], beats: [], version: 0 },
      };
      const onAccept = vi.fn((run: any) => ({
        chapterId: 'chapter',
        runId: run.runId,
        candidate: {
          title: run.artifacts['draft.initial'].title,
          content: run.artifacts['draft.initial'].text,
          wordCount: run.artifacts['draft.initial'].wordCount,
        },
      }));
      const authorAbort = new AbortController();
      controllers.push(authorAbort);
      const authorEvents: PiNativeTurnEvent[] = [];
      let chapterFailure: unknown;
      let paused: Awaited<ReturnType<typeof runtime.runChapterChain>> | undefined;
      const author = await host.ports
        .runNativeTurn(
          {
            projectPath,
            sessionId: owner.id,
            requestId: 'TEST-actual-author',
            modelRef: model,
            systemPrompt: 'TEST original author',
            userContent: nativeHost ? goal : 'Write this chapter.',
            operationCapture: capture,
            permissionMode: 'execution',
            maxRounds: 4,
            abort: authorAbort.signal,
            onEvent: (event) => authorEvents.push(event),
            tools: authorTools,
          },
          async (call) => {
            if (call.toolName === 'workbench_request_execution') {
              const authority = await host.ports.requestNativeWorkbenchExecution!({
                projectPath,
                sessionId: owner.id,
                id: 'chapter-execution',
                text: 'Save exactly this chapter?',
                expectedRevision: 0,
                scope: {
                  taskId: 'TEST-actual-author',
                  goal: 'Save exactly one complete chapter',
                  targets: [{ domain: 'chapter', id: 'chapter' }],
                  toolIds: ['accept_chapter_candidate'],
                  termination: { kind: 'task', taskId: 'TEST-actual-author' },
                },
              });
              await host.ports.answerNativeWorkbenchExecution!({
                projectPath,
                sessionId: owner.id,
                id: 'chapter-answer',
                questionId: authority.question!.id,
                text: 'Yes, exactly this chapter.',
                allow: true,
                scope: authority.question!.proposedScope,
                expectedRevision: authority.revision,
              });
              await runtime.refreshWorkbenchAuthority(owner.id);
              return { output: 'Actual exact native grant recorded.' };
            }
            if (call.toolName === 'ask_author') {
              const question = await host.ports.publishNativeReadContextQuestion!({
                operation: {
                  projectPath,
                  sessionId: owner.id,
                  originalRequestId: 'TEST-actual-author',
                },
                toolOccurrence: {
                  kind: 'live-tool',
                  sourceMessageId: call.sourceMessageId,
                  callIndex: call.callIndex,
                  callId: call.callId,
                  toolName: call.toolName,
                },
                params: call.args,
                questionId: 'read-context:TEST-continuation',
                choices,
              });
              const answer = {
                kind: 'candidate' as const,
                index: 0,
                text: question.candidates[0].headline,
              };
              await host.ports.answerNativeReadContextQuestion!({
                projectPath,
                sessionId: owner.id,
                ref: question.ref,
                answer,
              });
              return {
                output: 'Author selected the exact current chapter scope.',
                metadata: { authorAnswer: answer },
              };
            }
            const scope = await host.ports.readNativeReadContext!({
              source: 'ordinary',
              projectPath,
              sessionId: owner.id,
              originalRequestId: 'TEST-actual-author',
              episodeId: 'ep1',
            });
            expect(scope.status, JSON.stringify(scope)).toBe('qualified');
            if (scope.status !== 'qualified')
              throw new Error('actual author read scope unavailable');
            try {
              paused = await runtime.runChapterChain(
                owner.id,
                {
                  ...initial,
                  read_context: {
                    status: 'qualified',
                    context: scope.context,
                    delivery: 'prepared',
                  },
                },
                {
                  onAccept,
                  mode: { pauseStages: [], escalateMode: 'ask' },
                  abort: authorAbort.signal,
                  nativeOperation: {
                    abort: authorAbort.signal,
                    readContext: scope.context,
                    original: {
                      sessionId: owner.id,
                      originalRequestId: 'TEST-actual-author',
                      toolOccurrence: {
                        kind: 'live-tool',
                        sourceMessageId: call.sourceMessageId!,
                        callId: call.callId,
                        callIndex: call.callIndex!,
                        toolName: call.toolName,
                      },
                    },
                    basis: sourceBasis,
                  },
                },
              );
            } catch (error) {
              chapterFailure = error;
              throw error;
            }
            return { output: 'Actual chapter checkpoint retained.' };
          },
        )
        .catch((cause) => {
          throw chapterFailure ?? physicalFailure ?? cause;
        });
      if (chapterFailure) throw chapterFailure;
      expect(author.status, JSON.stringify(author)).toBe('completed');
      expect(paused?.status, JSON.stringify(paused)).toBe('paused');
      expect(strategies).toEqual(
        publishedRevision ? ['normal', 'normal'] : ['normal', 'tagged', 'tagged'],
      );
      expect(writerCalls).toBe(publishedRevision ? 2 : 3);
      expect(readFileSync(manuscript, 'utf8')).toBe(finalBody);
      expect(derived.rows).toEqual([finalBody]);
      expect(runtime.getChainSnapshot(owner.id)?.artifacts['draft.initial']).toMatchObject({
        text: finalBody,
      });
      const saved = runtime.getChainSnapshot(owner.id)!;
      expect(saved.currentNodeId).toBe('world-extractor-physical');
      const descriptor = saved.artifacts.native_enhanced_chapter as { input: any };
      if (nativeHost) {
        if (publishedRevision) {
          expect(writerModels).toEqual([model.modelId, model.modelId]);
          expect(writerOperations).toHaveLength(2);
          expect(writerOperations[0]).not.toEqual(writerOperations[1]);
          expect(publicationCount).toBe(2);
          expect(finalJudgments).toBe(2);
          expect(timeline).not.toContain('compile');
          expect(timeline).not.toContain('solver');
          const state = readGoalState();
          expect(state).toMatchObject({
            completed: true,
            normalAttempts: 2,
            solverAttempts: 0,
            publication: { status: 'confirmed', receipt: publishedReceipts[1] },
            publicationHistory: [
              {
                candidate: {
                  hash: enhancedHash({ title: 'Clock', content: 'Published first draft.' }),
                },
                receipt: publishedReceipts[0],
              },
            ],
          });
          expect(state.rejectedHashes).toContain(
            enhancedHash({ title: 'Clock', content: 'Published first draft.' }),
          );
          expect(
            await ports.readNativeEnhancedChapterPublication!({
              ref: descriptor.input.ref,
              candidateSha256: state.candidate!.hash,
              receipt: publishedReceipts[1],
            }),
          ).toMatchObject({ status: 'confirmed' });
          const db = new Database(
            path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
            { readonly: true },
          );
          try {
            const rows = db
              .prepare(
                "SELECT result_json FROM closure_pi_occurrences WHERE tool_id='accept_chapter_candidate' AND status='confirmed'",
              )
              .all() as { result_json: string }[];
            const actual = rows.map((row) => JSON.parse(row.result_json));
            expect(actual).toHaveLength(2);
            expect(actual.map((receipt) => receipt.metadata.runId)).toEqual([
              saved.runId,
              saved.runId,
            ]);
            expect(actual.map((receipt) => receipt.metadata.chapterId)).toEqual([
              'chapter',
              'chapter',
            ]);
            expect(actual.map((receipt) => receipt.metadata.relativePath)).toEqual([
              'chapters/chapter.md',
              'chapters/chapter.md',
            ]);
          } finally {
            db.close();
          }
          expect(forbiddenGenerate).not.toHaveBeenCalled();
          return;
        }
        expect(writerModels).toEqual([
          model.modelId,
          ...taggedModels.map((model) => model.modelId),
        ]);
        expect(writerOperations).toHaveLength(3);
        expect(publicationCount).toBe(1);
        expect(finalJudgments).toBe(1);
        expect(timeline.filter((step) => step === 'compile')).toHaveLength(1);
        expect(timeline.indexOf('compile')).toBeGreaterThan(timeline.lastIndexOf('readiness'));
        expect(timeline.indexOf('workspace-red')).toBeLessThan(timeline.indexOf('workspace-green'));
        expect(timeline.indexOf('cas-receipt')).toBeLessThan(timeline.indexOf('final-judge'));
        const state = readGoalState();
        expect(state).toMatchObject({
          completed: true,
          normalAttempts: 3,
          solverAttempts: 1,
          publication: { status: 'confirmed' },
          requirements: proposedIR,
          fidelity: { accepted: true },
          engine: { phase: 'completed' },
        });
        expect(state.decisionOriginal).toBeDefined();
        expect(
          await host.ports.readNativeEnhancedGoal!({ ref: descriptor.input.ref }),
        ).toMatchObject({ completed: true, publication: 'confirmed' });
        const db = new Database(
          path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
          { readonly: true },
        );
        try {
          const bindingOf = (operation: PiNativeOperationRef) => {
            const row = db
              .prepare(`SELECT b.conversation_id,b.binding_json FROM closure_pi_bindings b
              JOIN closure_pi_session_map m ON m.conversation_id=b.conversation_id
              WHERE m.project_path=? AND m.business_id=? AND b.request_id=?`)
              .get(operation.projectPath, operation.sessionId, operation.originalRequestId) as
              | { conversation_id: string; binding_json: string }
              | undefined;
            expect(row, JSON.stringify(operation)).toBeDefined();
            return { conversationId: row!.conversation_id, value: JSON.parse(row!.binding_json) };
          };
          const originalBinding = bindingOf(descriptor.input.ref.operation).value;
          // Compilation supplies the later decision carrier; its persisted origin
          // must still bind this exact chapter goal and original run budget.
          const requirementsBinding = bindingOf(state.decisionOriginal!).value;
          expect(
            JSON.parse(requirementsBinding.authority.revisions['closure.operation-origin']),
          ).toMatchObject({
            kind: 'operation',
            operation: descriptor.input.ref.operation,
            role: 'writer-draft',
            enhanced: { ref: descriptor.input.ref, role: 'writer-draft', phase: 'requirements' },
          });
          expect(requirementsBinding.runBudget).toEqual(originalBinding.runBudget);
          const rows = db
            .prepare(
              "SELECT conversation_id,task_id,status,model_provider,model_id,outcome_json FROM closure_pi_attempts WHERE phase LIKE 'enhanced-decision:%' ORDER BY rowid",
            )
            .all() as {
            conversation_id: string;
            task_id: string;
            status: string;
            model_provider: string;
            model_id: string;
            outcome_json: string;
          }[];
          expect(rows.length).toBeGreaterThanOrEqual(6);
          const facts = rows.map((row) => JSON.parse(row.outcome_json));
          const chapterOperations = [...writerOperations, state.decisionOriginal!];
          for (let index = 0; index < rows.length; index++) {
            expect(rows[index]).toMatchObject({
              status: 'settled',
              model_provider: 'TEST-judge',
              model_id: 'gemini-decision-1',
            });
            expect([
              ...chapterOperations,
              { projectPath, sessionId: owner.id, originalRequestId: 'TEST-actual-author' },
            ]).toContainEqual(facts[index].nativeDecision.operation);
            const actualBinding = bindingOf(facts[index].nativeDecision.operation);
            expect(rows[index].conversation_id).toBe(actualBinding.conversationId);
            expect(rows[index].task_id).toBeTruthy();
            expect(actualBinding.value.runBudget).toEqual(originalBinding.runBudget);
            expect(facts[index].runBudget.budgetRef).toBe(originalBinding.runBudget.budgetRef);
            expect(facts[index].nativeDecision.selectionIdentity).toMatch(/^[a-f0-9]{64}$/);
          }
          expect(new Set(facts.map((fact) => fact.runBudget.budgetRef)).size).toBe(1);
          const chapterFacts = facts.filter((fact) =>
            chapterOperations.some(
              (operation) =>
                enhancedHash(operation) === enhancedHash(fact.nativeDecision.operation),
            ),
          );
          expect(chapterFacts.length).toBeGreaterThanOrEqual(6);
          expect(chapterFacts.at(-1).nativeDecision.operation).toEqual(state.decisionOriginal);
        } finally {
          db.close();
        }
        expect(forbiddenGenerate).not.toHaveBeenCalled();
        return;
      }
      const beforeDispatch = dispatches.length;
      evictSession(owner.id);
      const cold = createWorkflowRuntime({ nativeDialogue: ports, generate: forbiddenGenerate });
      const continueAbort = new AbortController();
      controllers.push(continueAbort);
      const restored = await restorers.get('write').restore(descriptor.input, continueAbort.signal);
      derived.fail = false;
      await restored.consumer.continueAfterCompleted();
      expect(cold.getChainSnapshot(owner.id)?.status).toBe('completed');
      expect(derived.rows).toEqual(['Solver final body.', 'Solver final body.']);
      expect(dispatches).toHaveLength(beforeDispatch);
      expect(writerCalls).toBe(3);
      await restored.consumer.continueAfterCompleted();
      expect(derived.rows).toHaveLength(2);
      expect(dispatches).toHaveLength(beforeDispatch);
      expect(forbiddenGenerate).not.toHaveBeenCalled();
    } finally {
      registry.__clearForTest();
      for (const tool of priorTools) registry.register(tool);
      Object.assign(nativeDialoguePorts, priorPorts);
    }
  }
  it(
    'runs ordered candidates, real CAS/readback, then cold Continue resumes only the original E cursor',
    () => runChapterIntegration(false),
    360_000,
  );
  it(
    'uses the real native host for chapter readiness, compilation, workspace and receipt-bound final judgment',
    () => runChapterIntegration(true),
    600_000,
  );
  it(
    'revises the same published chapter after final false and completes only after the new CAS and readback',
    () => runChapterIntegration(true, true),
    600_000,
  );
});
