import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../packages/shared-contracts/src/contracts/workspace-paths';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../client/shell/main/sync';
import { episodeOutlinesSchema, sceneGraphSchema } from '@closure/shared-contracts';
import type {
  ModelRef,
  NativeDialoguePorts,
  PiNativeChildInput,
  PiNativeTurnEvent,
  TextGenerationResponse,
} from '@closure/shared-contracts';

const transport = vi.hoisted(() => ({
  dispatch: undefined as
    | ((
        call: import('../../client/shell/main/runtime/piDurable/modelsGateway').GatewayDispatchCall,
      ) => Promise<TextGenerationResponse>)
    | undefined,
}));
vi.mock('../../client/shell/main/runtime/piDurable/modelsGateway', async (original) => {
  const actual =
    await original<typeof import('../../client/shell/main/runtime/piDurable/modelsGateway')>();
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
vi.mock('../../client/shell/main/runtime/modelGateway/modelResolution', async (original) => {
  const actual =
    await original<typeof import('../../client/shell/main/runtime/modelGateway/modelResolution')>();
  return {
    ...actual,
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      capability: 'text',
      baseUrl: 'https://offline.invalid/v1',
      apiKey: 'TEST-never-used',
    }),
  };
});
vi.mock('../../client/shell/main/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../../client/shell/main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../src/skill/discovery', () => ({ discoverSkills: async () => [] }));

import { createWorkflowRuntime, _setAuthorProfilePathForTest } from '../src/runtime/workflow';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import { closeDb } from '../src/agent/persistence';
import { evictSession } from '../src/agent/session';
import { WRITER_OUTPUT_KEY } from '../src/nodes/writer-node';
import { NATIVE_CHAIN_EXECUTION_KEY } from '../src/runtime/chainRunner';
import { registerBuiltinTools } from '../src/tool/builtin';
import { setExecuteToolFn } from '../src/tool/remote';
import { handleToolExecute } from '../../client/shell/main/ipc/toolExecution';
import { registry } from '../src/tool/registry';
import {
  ensureDialogueHost,
  closeDialogueHostsForProject,
  nativeDialoguePorts,
  captureNativeAuthorOperationForAuthor,
} from '../../client/shell/main/runtime/piDurable/dialogueHostRegistry';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
  readNativeChapterWorldSource,
} from '../../client/shell/main/runtime/nativeChapterSourceReceipt';
import { ensureProject, getProject } from '../../client/shell/main/db/projectRepository';
import { closeDb as closeShellDb } from '../../client/shell/main/db';
import { allowPath, revokePath } from '../../client/shell/main/core/pathGuard';
import { rmBestEffort } from './rmBestEffort';

const roots: string[] = [],
  sessions: string[] = [],
  controllers: AbortController[] = [];
afterEach(async () => {
  while (controllers.length) controllers.pop()!.abort();
  for (const root of roots) await closeDialogueHostsForProject(root);
  while (sessions.length) evictSession(sessions.pop()!);
  setTaskSlotResolver(undefined);
  _setAuthorProfilePathForTest(null);
  setExecuteToolFn(undefined);
  transport.dispatch = undefined;
  closeShellDb();
  for (const root of roots.splice(0)) {
    closeDb(root);
    revokePath(root);
    rmBestEffort(root);
  }
});

describe('C-C production workflow native output continuation', () => {
  it.each([false, true])(
    'retains physical length output and resumes the original native context (terminal replay / explicit whole-chapter=%s)',
    async (replay) => {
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
      // No tool result, research verdict, native authority or writer implementation is replaced.
      const priorTools = registry.all();
      registry.__clearForTest();
      registerBuiltinTools();
      setExecuteToolFn((id, params, context) =>
        handleToolExecute({ toolId: id, params: params as Record<string, unknown>, ...context }),
      );
      try {
        const prefix = '{"title":"Clock","text":"First half. ';
        const suffix = 'Second half.","wordCount":4,"chapterId":"chapter"}\n<DRAFT_READY>';
        const dispatches: Array<{ messages: unknown; text: string; finishReason: string }> = [];
        let writerCalls = 0;
        transport.dispatch = async (call) => {
          const messages = call.payload.request.messages;
          const text = JSON.stringify(messages);
          const system = messages
            .filter((message) => message.role === 'system')
            .map((message) => message.content)
            .join('\n');
          let output: string;
          let finishReason: TextGenerationResponse['finishReason'] = 'stop';
          let toolCalls: TextGenerationResponse['toolCalls'];
          if (system.includes('TEST original author')) {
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
                (message) => message.role === 'tool' && message.toolCallId === 'actual-write',
              )
            ) {
              output = '';
              toolCalls = [
                { id: 'actual-write', name: 'write_chapter', arguments: '{"episodeId":"ep1"}' },
              ];
              finishReason = 'tool_use';
            } else output = 'The chapter operation paused with its actual checkpoint.';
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
            else if (writerCalls++ === 0) {
              output = prefix;
              finishReason = 'length';
            } else {
              expect(text).toContain(prefix.replaceAll('"', '\\"'));
              output = suffix;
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
          else throw new Error(`Unscripted physical request: ${system.slice(0, 100)}`);
          dispatches.push({ messages: structuredClone(messages), text: output, finishReason });
          expect(dispatches.length).toBeLessThanOrEqual(20);
          return {
            model: model.modelId,
            text: output,
            finishReason,
            ...(toolCalls ? { toolCalls } : {}),
            usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
          };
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
        const childInputs: PiNativeChildInput[] = [],
          childResults: Array<Awaited<ReturnType<NativeDialoguePorts['runNativeChild']>>> = [];
        const physicalEvents: PiNativeTurnEvent[] = [],
          replayEvents: PiNativeTurnEvent[] = [];
        const attempts = () => {
          const db = new Database(
            path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
            { readonly: true },
          );
          try {
            return db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
          } finally {
            db.close();
          }
        };
        let replayed = false;
        const ports: NativeDialoguePorts = {
          ...nativeDialoguePorts,
          createNativeChapterSourceValidator: (input) =>
            createNativeChapterSourceValidator({
              ...input,
              readOriginalSourceRevisions: (request) =>
                host.ports.readNativeOperationSourceRevisions!(request),
              readReceipts: (request) => host.ports.readNativeOperationSourceReceipts!(request),
            }),
          runNativeChild: async (input, execute) => {
            childInputs.push(input);
            if (replay && !replayed && input.stopMarkers?.includes('<DRAFT_READY>')) {
              replayed = true;
              // Complete the real native submission, then deliver the real idempotent replay to
              // workflow. Replay emits no assistant events and must not spend another admission.
              const physical = await host.ports.runNativeChild(
                { ...input, onEvent: (event) => physicalEvents.push(event) },
                execute,
              );
              expect(physical).toMatchObject({
                status: 'completed',
                content: prefix,
                stopReason: 'length',
                committedRounds: 1,
              });
              const beforeReplay = attempts(),
                beforeDispatch = dispatches.length;
              const result = await host.ports.runNativeChild(
                {
                  ...input,
                  onEvent: (event) => {
                    replayEvents.push(event);
                    input.onEvent?.(event);
                  },
                },
                execute,
              );
              expect(result).toEqual(physical);
              expect(replayEvents).toEqual([]);
              expect(attempts()).toEqual(beforeReplay);
              expect(dispatches).toHaveLength(beforeDispatch);
              childResults.push(result);
              return result;
            }
            const result = await host.ports.runNativeChild(input, execute);
            childResults.push(result);
            return result;
          },
        };
        const forbiddenGenerate = vi.fn(async (): Promise<never> => {
          throw new Error('second model executor');
        });
        const runtime = createWorkflowRuntime({
          nativeDialogue: ports,
          generate: forbiddenGenerate,
        });
        const owner = runtime.createSession({ agentName: 'creative-director', projectPath });
        sessions.push(owner.id);
        const candidates = runtime.captureChapterRoleToolCandidates('suggest');
        const authorTools = [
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
          permissionMode: 'suggest',
          tools: authorTools,
          roleToolCandidates: candidates,
        });
        expect(capture).toBeDefined();
        const initial = {
          scene_graph: document.scene_graph,
          episode_outlines: document.episode_outlines,
          chapter_brief_input: {
            episodeId: 'ep1',
            brief: { goal: 'TEST preserve original clock plan' },
          },
          settings_context: 'TEST same context',
          promise_registry: { promises: [], beats: [], version: 0 },
          ...(replay
            ? {
                'draft.initial': { title: 'Old complete draft', text: 'Old complete draft.' },
                revision_intent: {
                  change: { summary: 'Explicit whole-chapter rewrite' },
                  lockedItems: [],
                  rationale: { source: 'user-directive', note: 'Whole chapter' },
                  provenance: {
                    rawUserInstruction: 'Rewrite the whole chapter.',
                    compilerNote: 'Explicit whole-chapter scope',
                  },
                },
              }
            : {}),
        };
        const onAccept = vi.fn();
        const authorAbort = new AbortController();
        controllers.push(authorAbort);
        const authorEvents: PiNativeTurnEvent[] = [];
        let paused: Awaited<ReturnType<typeof runtime.runChapterChain>> | undefined;
        const author = await host.ports.runNativeTurn(
          {
            projectPath,
            sessionId: owner.id,
            requestId: 'TEST-actual-author',
            modelRef: model,
            systemPrompt: 'TEST original author',
            userContent: replay ? 'Rewrite the whole chapter.' : 'Write this chapter.',
            operationCapture: capture,
            permissionMode: 'suggest',
            maxRounds: 3,
            abort: authorAbort.signal,
            onEvent: (event) => authorEvents.push(event),
            tools: authorTools,
          },
          async (call) => {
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
            paused = await runtime.runChapterChain(
              owner.id,
              {
                ...initial,
                read_context: { status: 'qualified', context: scope.context, delivery: 'prepared' },
              },
              {
                onAccept,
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
                  basis: {
                    version: 1,
                    project: readNativeChapterProjectDocument(projectPath),
                    style: { state: 'absent' },
                    world: {
                      state: 'present',
                      projectId: getProject(projectPath)!.projectId,
                      ...readNativeChapterWorldSource(getProject(projectPath)!.projectId),
                    },
                    priorChapters: [],
                  },
                },
              },
            );
            return { output: 'Actual chapter output-limit checkpoint retained.' };
          },
        );
        expect(author.status, JSON.stringify(author)).toBe('completed');
        expect(
          paused?.status,
          JSON.stringify({
            paused,
            authorEvents: authorEvents.filter((event) => event.kind === 'tool'),
            childResults,
          }),
        ).toBe('paused');
        const saved = runtime.getChainSnapshot(owner.id)!;
        const partial = saved.artifacts[WRITER_OUTPUT_KEY] as {
          rawContent: string;
          continuation: {
            turnSequence: number;
            predecessor: { sessionId: string; requestId: string };
          };
        };
        expect(partial).toMatchObject({
          status: 'incomplete',
          rawContent: prefix,
          roundsUsed: 1,
          roundLimit: 50,
          continuation: { turnSequence: 2 },
        });
        const writing = childInputs.find((input) => input.stopMarkers?.includes('<DRAFT_READY>'))!;
        expect(partial.continuation.predecessor).toEqual({
          sessionId: writing.childSessionId,
          requestId: writing.requestId,
        });
        expect(childResults).toContainEqual(
          expect.objectContaining({ content: prefix, stopReason: 'length', committedRounds: 1 }),
        );
        expect(saved.completedNodes).not.toContain('draft-writer-agent');
        expect(saved.pendingNodes).toContain('draft-writer-agent');
        expect(saved.artifacts['draft.initial']).toEqual(
          replay ? initial['draft.initial'] : undefined,
        );
        for (const key of ['review.latest', 'route_decision', 'chapter_accept'])
          expect(saved.artifacts[key], key).toBeUndefined();
        expect(onAccept).not.toHaveBeenCalled();
        expect(
          await host.ports.readNativeChapterCheckpoint!({
            projectPath,
            parentSessionId: owner.id,
            expectedRunId: saved.runId,
          }),
        ).toMatchObject({ snapshot: { artifacts: { [WRITER_OUTPUT_KEY]: partial } } });
        const originalOperation = structuredClone(saved.artifacts.native_chapter_operation);
        const savedContext = (
          saved.artifacts.read_context as {
            context: import('@closure/shared-contracts').NativeReadContext;
          }
        ).context;
        const currentScope = await host.ports.readNativeReadContext!({
          source: 'ordinary',
          projectPath,
          sessionId: savedContext.sessionId,
          originalRequestId: savedContext.originalRequestId,
          episodeId: 'ep1',
          expectedContextSha256: savedContext.contextSha256,
        });
        expect(currentScope).toMatchObject({
          status: 'qualified',
          context: {
            contextSha256: savedContext.contextSha256,
            binding: { sourceWitnessSha256: savedContext.binding!.sourceWitnessSha256 },
          },
        });
        const resumed = await runtime.runChapterChain(
          owner.id,
          {},
          {
            resume: { fromSnapshot: true },
            onAccept,
            abort: authorAbort.signal,
            mode: { pauseStages: ['final'], escalateMode: 'ask' },
          },
        );
        expect(
          resumed.status,
          JSON.stringify({ status: resumed.status, errors: resumed.errors }),
        ).toBe('paused');
        const final = runtime.getChainSnapshot(owner.id)!;
        expect(final.currentNodeId).toBe('route-agent');
        expect(final.artifacts['draft.initial']).toMatchObject({
          text: 'First half. Second half.',
        });
        expect(final.artifacts[WRITER_OUTPUT_KEY]).toMatchObject({
          status: 'completed',
          rawContent: prefix,
        });
        expect(final.artifacts.route_decision).toMatchObject({ decision: 'accept_as_truth' });
        expect(final.artifacts.chapter_plan_inputs).toMatchObject({
          origin: 'author-plan-reference',
          sceneTimes: [
            { sceneId: 's1', authoredOrdinal: 0, actualTimeQualification: 'unverified' },
          ],
        });
        expect(final.artifacts.completeness_verify_result).toMatchObject({ degraded: true });
        expect(final.artifacts.native_chapter_operation).toMatchObject({
          operation: (originalOperation as { operation: unknown }).operation,
        });
        const continued = childInputs.filter((input) =>
          input.stopMarkers?.includes('<DRAFT_READY>'),
        )[1];
        expect(continued.contextContinuation).toEqual(partial.continuation.predecessor);
        expect(continued.maxRounds).toBe(50);
        expect(writing.maxRounds).toBe(50);
        expect(continued.operation?.source).toBe('chapter-chain');
        expect(continued.operation?.ref).toEqual(writing.operation?.ref);
        expect(continued.operation?.invocationKey).toBe(
          writing.operation?.invocationKey.replace(':turn:2', ':turn:3'),
        );
        expect(continued.taskPrompt).toContain('不重复、不改写已输出内容');
        expect(continued.taskPrompt).not.toContain('TEST same context');
        expect(final.artifacts[NATIVE_CHAIN_EXECUTION_KEY]).toMatchObject({
          nodes: { 'draft-writer-agent': { attempt: 1, completed: true } },
        });
        const db = new Database(
          path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
          { readonly: true },
        );
        try {
          expect(
            db
              .prepare(
                "SELECT DISTINCT COALESCE(json_extract(outcome_json,'$.runBudget.budgetRef'), json_extract(outcome_json,'$.runBudgetObservation.budgetRef')) AS ref FROM closure_pi_attempts WHERE status!='denied'",
              )
              .all(),
          ).toEqual([{ ref: expect.any(String) }]);
          expect(
            db.prepare("SELECT COUNT(*) AS n FROM closure_pi_attempts WHERE status='denied'").get(),
          ).toEqual({ n: 0 });
        } finally {
          db.close();
        }
        expect(writerCalls).toBe(2);
        expect(dispatches.filter((call) => call.finishReason === 'length')).toHaveLength(1);
        expect(onAccept).not.toHaveBeenCalled();
        expect(forbiddenGenerate).not.toHaveBeenCalled();
        expect(readFileSync(manuscript, 'utf8')).toBe('Original author manuscript.\n');
        if (replay) expect(physicalEvents.some((event) => event.kind === 'assistant')).toBe(true);
      } finally {
        registry.__clearForTest();
        for (const tool of priorTools) registry.register(tool);
      }
    },
    300_000,
  );
});
