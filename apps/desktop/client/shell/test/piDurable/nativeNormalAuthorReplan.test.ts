import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type {
  CliProviderAdapter,
  ModelRef,
  PiNativeOperationRef,
  PiNativeOperationRoleConfig,
  PiNativeTurnEvent,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { z } from '../../../../agent/node_modules/zod';
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'https://finite-author.invalid',
      apiKey: 'synthetic',
    }),
    handleGenerateText: () => {
      throw new Error('unowned provider forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('unowned provider forbidden');
    },
  })),
);
vi.mock('../../../../agent/src/nodes/chapter-chain', async (original) => {
  const actual = await original<typeof import('../../../../agent/src/nodes/chapter-chain')>();
  const loops = actual.CHAPTER_CHAIN_LOOPS.slice(0, 1);
  const mockCreateChapterChainNodes = (
    ...args: Parameters<typeof actual.createChapterChainNodes>
  ) =>
    actual
      .createChapterChainNodes(...args)
      .filter((node) => ['brief-compiler-node', 'brief-reviewer-node'].includes(node.id));
  return {
    ...actual,
    CHAPTER_CHAIN_LOOPS: loops,
    createChapterChainNodes: mockCreateChapterChainNodes,
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof actual.createStandardChapterChainNodes>
    ) => ({
      ...actual.createStandardChapterChainNodes(...args),
      chain: mockCreateChapterChainNodes(...args),
      loops,
    }),
  };
});
import { createEmptyProjectDocument } from '../../main/sync';
import { projectDocumentSchema } from '@closure/shared-contracts';
import {
  createWorkflowRuntime,
  registry,
  RunStateStore,
  setTaskSlotResolver,
} from '@closure/desktop-agent';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import { writeChapterTool } from '../../../../agent/src/tool/write-chapter';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import { rmBestEffort } from './piDurableFixture';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  PRE_WRITE_READY_STYLE_MARKDOWN,
  PRE_WRITE_READY_WRITING_RULES,
  PRE_WRITE_STYLE_MARKDOWN_PATH,
  withPreWriteReadyProtagonist,
} from './preWriteReadyFixture';
const parentModel = { keyId: 'finite-normal-author', modelId: 'parent' };
const planModel = { keyId: 'finite-normal-plan', modelId: 'plan' };
const directorModel = { keyId: 'finite-normal-director', modelId: 'director' };
const roots: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const unregister: (() => void)[] = [];
afterEach(async () => {
  _setModelConfigDirForTest(null);
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
  while (unregister.length) unregister.pop()!();
  for (const root of roots.splice(0)) {
    revokePath(root);
    closeDb(root);
    rmBestEffort(root);
  }
});

describe('normal author task-card continuation', () => {
  const cases = [
    'http-cold',
    'http-warm',
    'cli-cold',
    'unchanged',
    'no-brief',
    'completed-fresh',
    'expired',
    'cancelled',
    'source',
    'episode',
    'running',
    'missing-version',
    'corrupt-version',
    'replaced-pointer',
    'missing-current',
    'presentation-only',
    'forged-params',
    'foreign-request',
    'foreign-occurrence',
    'foreign-session',
    'foreign-project',
    'changed-target',
    'corrupt-binding',
    'assignment',
    'duplicate',
    'concurrent',
  ] as const;
  it.each(cases)('qualifies exact normal author continuation: %s', async (variant) => {
    const cli = variant === 'cli-cold' || variant === 'expired';
    // 1f06a0fa intentionally removed automatic deadline expiry on paused checkpoints (nativeChapterCheckpoint.ts),
    // so 'expired' now resumes/replans normally like 'cli-cold' while preserving full original holds.
    const negative = ![
      'http-cold',
      'http-warm',
      'cli-cold',
      'expired',
      'unchanged',
      'no-brief',
      'completed-fresh',
      'duplicate',
      'concurrent',
    ].includes(variant);
    let clock = Date.now();
    const projectPath = mkdtempSync(join(tmpdir(), 'native-normal-author-'));
    roots.push(projectPath);
    allowPath(projectPath);
    _setModelConfigDirForTest(join(projectPath, 'isolated-model-config'));
    mkdirSync(join(projectPath, 'settings'), { recursive: true });
    writeFileSync(
      join(projectPath, 'settings/writing-rules.json'),
      JSON.stringify(PRE_WRITE_READY_WRITING_RULES),
    );
    writeFileSync(join(projectPath, PRE_WRITE_STYLE_MARKDOWN_PATH), PRE_WRITE_READY_STYLE_MARKDOWN);
    const baseDoc = createEmptyProjectDocument('Clockwork city');
    const parsedDoc = projectDocumentSchema.parse({
      ...baseDoc,
      creative_brief: {
        ...baseDoc.creative_brief,
        rawRequirement: 'Repair the failing city clock before midnight',
        genre: 'urban',
        creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
      },
      world_setting: { ...baseDoc.world_setting, premise: 'Clockwork city' },
      outline_v2: {
        central_conflict: 'Repair the failing city clock before midnight',
        main_goal: 'Restore the clockwork city core',
        phases: [{ id: 'p1', title: 'Act 1', goal: 'Diagnose and repair the main escapement' }],
      },
      asset_cards: [
        withPreWriteReadyProtagonist({
          id: 'clockmaker',
          type: 'character',
          name: 'Lu Yan',
          tier: 'core',
          summary: 'A careful clockmaker',
          narrative: { storyFunction: 'protagonist' },
          desireAndBottomline: { coreDesire: 'repair the clock' },
          personality: { coreTraits: ['careful'] },
        }),
      ],
      scene_graph: {
        nodes: [
          { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
          { id: 's2', episodeId: 'ep2', storyTime: 1, presentationOrder: { chapter: 1, pos: 0 } },
        ],
        edges: [],
        lines: [{ id: 'l1', name: 'Main', topology_role: 'converging' }],
      },
      promise_registry: { promises: [], beats: [], version: 0 },
      episode_outlines: [
        {
          id: 'ep1',
          index: 0,
          title: 'Clock',
          core_event: 'Lu Yan inspects and repairs the clock escapement',
        },
        {
          id: 'ep2',
          index: 1,
          title: 'Other clock',
          core_event: 'Lu Yan confronts the second clock anomaly',
        },
      ],
      novel: { chapters: [], story_decisions: [] },
    });
    writeFileSync(join(projectPath, 'project.yaml'), JSON.stringify(parsedDoc));
    registry.register({
      id: 'build_world_snapshot',
      description: 'Exact absent synthetic world',
      parameters: z.object({ projection: z.enum(['state', 'cognition', 'presence']) }),
      execute: async () => ({
        title: 'No registered synthetic world',
        output: '',
        metadata: { ok: false, reason: 'project_not_registered' },
      }),
    });
    setTaskSlotResolver((slot) =>
      slot === 'dispatch' ? directorModel : slot === 'plan-review' ? planModel : parentModel,
    );
    let activeParams: {
      episodeId: string;
      chapterBrief?: { goal: string; tone: string };
      chapterId?: string;
    } = { episodeId: 'ep1', chapterBrief: { goal: 'Lu YAN repairs the clock', tone: 'plain' } };
    let planCalls = 0,
      directorCalls = 0;
    let leases = 0,
      closes = 0;
    const executable = join(projectPath, 'controlled-entry.exe');
    writeFileSync(executable, 'Finite fixture entry; never executed');
    if (cli) {
      const capabilities: CliProviderAdapter['capabilities'] = {
        text: true,
        closureTools: true,
        streaming: true,
        structuredOutput: true,
        vision: false,
        toolIsolation: 'verified',
        dynamicTools: 'live',
        roundLimit: 'provider',
        usage: 'turn',
        exactResume: false,
        thinkingLevels: ['off'],
      };
      const adapter: CliProviderAdapter = {
        protocol: 'claude-code-cli',
        capabilities,
        discover: async () => ({
          protocol: 'claude-code-cli',
          status: 'catalog',
          checkedAt: clock,
          models: [],
        }),
        resolveExecutable: async () => executable,
        qualifyTurn: async () => ({
          ...capabilities,
          executableVersion: 'controlled-prepared-v1',
          executableArtifacts: [executable],
        }),
        prepareTurn: async (selected, signal) => {
          if (!signal) throw new Error('controlled native signal required');
          signal.throwIfAborted();
          leases++;
          let used = false,
            closed = false;
          return {
            qualification: await adapter.qualifyTurn!(selected, signal),
            assertCurrent: async (current) => {
              current.throwIfAborted();
              if (closed) throw new Error('controlled lease closed');
            },
            close: async () => {
              if (!closed) {
                closed = true;
                closes++;
              }
            },
            run: async (input, callbacks) => {
              if (used || closed || input.modelId !== selected.modelId)
                throw new Error('controlled lease target or reuse mismatch');
              used = true;
              input.signal.throwIfAborted();
              callbacks.onVisibleRound('exact-controlled-response');
              let text: string;
              if (input.keyId === directorModel.keyId) {
                directorCalls++;
                text = JSON.stringify({
                  infoRelease: [],
                  emotion: { points: [] },
                  atomicEdits: null,
                });
              } else {
                planCalls++;
                requestBodies.push(input.messages);
                text = JSON.stringify({
                  verdict: 'pass',
                  summary: 'Finite planning review',
                  findings: [],
                });
              }
              const usage = { promptTokens: 4, completionTokens: 6, totalTokens: 10 };
              callbacks.onUsage(usage, 'exact-controlled-response');
              return { text, usage, usageComplete: false };
            },
          };
        },
        runTurn: async () => {
          throw new Error('production prepared path required');
        },
        cancel: async () => undefined,
      };
      unregister.push(registerCliProviderAdapter(adapter));
    }
    const requestBodies: unknown[] = [];
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        const ref = call.payload.ref;
        let text = '',
          tools: TextGenerationResponse['toolCalls'];
        if (ref.keyId === parentModel.keyId) {
          const last = call.payload.request.messages.at(-1);
          if (
            last?.role === 'tool' &&
            String(last.content).includes('Exact read scope selected.')
          ) {
            tools = [
              {
                id: 'actual-normal-write-chapter',
                name: 'write_chapter',
                arguments: JSON.stringify(activeParams),
              },
            ];
          } else if (last?.role === 'tool') {
            text = 'The chapter request returned.';
          } else {
            tools = [
              {
                id: 'actual-normal-read-context',
                name: 'ask_author',
                arguments: JSON.stringify({
                  question: 'Confirm reading scope?',
                  readContextChoices: [
                    {
                      episodeId: activeParams.episodeId,
                      selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
                    },
                  ],
                }),
              },
            ];
          }
        } else if (ref.keyId === directorModel.keyId) {
          directorCalls++;
          text = JSON.stringify({ infoRelease: [], emotion: { points: [] }, atomicEdits: null });
        } else {
          planCalls++;
          requestBodies.push(call.payload.request.messages);
          text = JSON.stringify({
            verdict: 'pass',
            summary: 'Finite planning review',
            findings: [],
          });
        }
        return {
          model: ref.modelId,
          text,
          finishReason: tools ? 'tool_use' : 'stop',
          ...(tools ? { toolCalls: tools } : {}),
          usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
        };
      },
    });
    for (const ref of [parentModel, planModel, directorModel])
      gateway.setModelHardLimits(ref.keyId, ref.modelId, {
        version: 1,
        provenance: 'finite normal author responder',
        contextWindow: 65536,
        maxOutputTokens: 2048,
      });
    const open = async () => {
      const host = await openClosureDialogueHost({
        projectPath,
        gateway,
        now: () => clock,
        qualifyExternalTurn: () => undefined,
        resolveExternalTurnMode: () => 'closure-tools',
        resolveExternalModel: (ref) => ({
          ...ref,
          protocol:
            cli && ref.keyId !== parentModel.keyId ? 'claude-code-cli' : 'openai-compatible',
          cliExecutable: executable,
          baseUrl: 'https://finite-author.invalid',
          apiKey: 'synthetic',
          capability: 'text',
        }),
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
      });
      hosts.push(host);
      const runtime = createWorkflowRuntime({
        runState: new RunStateStore(),
        generate: async () => {
          throw new Error('legacy executor forbidden');
        },
        nativeDialogue: {
          ...host.ports,
          createNativeChapterSourceValidator: (input) =>
            createNativeChapterSourceValidator({
              ...input,
              readOriginalSourceRevisions: (request) =>
                host.ports.readNativeOperationSourceRevisions!(request),
              readReceipts: (request) => host.ports.readNativeOperationSourceReceipts!(request),
            }),
        },
      });
      // deriveCheckpointPolicy('readonly') now defaults pauseStages to []; restore brief pause so this suite exercises the paused brief-reviewer continuation contract.
      const baseRunChapterChain = runtime.runChapterChain.bind(runtime);
      runtime.runChapterChain = (sid, artifacts, options) =>
        baseRunChapterChain(sid, artifacts, {
          ...options,
          mode: {
            ...options?.mode,
            pauseStages: ['brief'],
            escalateMode: options?.mode?.escalateMode ?? 'ask',
          },
        });
      return { host, runtime };
    };
    let current = await open();
    const session = current.runtime.createSession({ projectPath, agentName: 'creative-director' });
    current.runtime.setSessionPermissionMode(session.id, 'readonly');
    const invoke = async (requestId: string) => {
      expect(current.runtime.getSession(session.id, projectPath)).toBeDefined();
      const candidates = current.runtime.captureChapterRoleToolCandidates('readonly');
      const roles: Record<string, PiNativeOperationRoleConfig> = {};
      for (const slot of [
        'dispatch',
        'plan-review',
        'writer-draft',
        'writer-selfcheck',
        'review-judge',
        'multi-review',
        'revision-guard',
        'route-judge',
        'extraction',
      ] as const)
        roles[slot] = {
          slot,
          toolCandidates: candidates[slot] ?? [],
          permissionMode: 'readonly',
          maxRounds: 30,
        };
      roles.director = {
        slot: 'dispatch',
        toolCandidates: candidates.director,
        permissionMode: 'readonly',
        maxRounds: 30,
      };
      roles['chain-mutation'] = {
        slot: 'writer-draft',
        toolCandidates: [],
        permissionMode: 'readonly',
        maxRounds: 1,
      };
      let output: Awaited<ReturnType<typeof writeChapterTool.execute>> | undefined;
      const events: PiNativeTurnEvent[] = [];
      const abort = new AbortController().signal;
      const opCapture = captureNativeOperation(
        { projectPath, roles, runPlan: { planId: 'normal-author-plan' } },
        () => ({ ceilingTokens: 1000000 }),
      );
      captureNativeOrdinarySource(opCapture, projectPath);
      const result = await current.host.ports.runNativeTurn(
        {
          projectPath,
          sessionId: session.id,
          requestId,
          modelRef: parentModel,
          operationCapture: opCapture,
          permissionMode: 'readonly',
          userContent: requestId,
          tools: [
            {
              id: 'ask_author',
              description: 'Choose exact reading scope',
              parametersJson: { type: 'object' },
            },
            {
              id: 'write_chapter',
              description: 'Actual chapter tool',
              parametersJson: {
                type: 'object',
                properties: {
                  episodeId: { type: 'string' },
                  chapterBrief: { type: 'object' },
                  chapterId: { type: 'string' },
                },
                required: ['episodeId'],
                additionalProperties: false,
              },
            },
          ],
          maxRounds: 4,
          abort,
          onEvent: (event) => events.push(event),
        },
        async (call) => {
          if (call.toolName === 'ask_author') {
            const choices = [
              {
                episodeId: activeParams.episodeId,
                selection: {
                  version: 1 as const,
                  hBoundary: 'whole-book-author-plan' as const,
                  pov: 'author' as const,
                },
              },
            ];
            const q = await current.host.ports.publishNativeReadContextQuestion!({
              operation: { projectPath, sessionId: session.id, originalRequestId: requestId },
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId!,
                callId: call.callId,
                callIndex: call.callIndex!,
                toolName: call.toolName,
              },
              params: call.args,
              questionId: `read-context:${requestId}`,
              choices,
            });
            const answer = { kind: 'candidate' as const, index: 0, text: q.candidates[0].headline };
            await current.host.ports.answerNativeReadContextQuestion!({
              projectPath,
              sessionId: session.id,
              ref: q.ref,
              answer,
            });
            return { output: 'Exact read scope selected.', metadata: { authorAnswer: answer } };
          }
          if (variant === 'foreign-project' && requestId !== 'author:first')
            await current.host.ports.readNativeChapterCheckpoint!({
              projectPath: projectPath + '-foreign',
              parentSessionId: session.id,
              author: {
                originalRequestId: requestId,
                params: activeParams,
                toolOccurrence: {
                  kind: 'live-tool',
                  sourceMessageId: call.sourceMessageId!,
                  callId: call.callId,
                  callIndex: call.callIndex!,
                  toolName: call.toolName,
                },
              },
            });
          const params =
            requestId !== 'author:first' && variant === 'forged-params'
              ? {
                  ...activeParams,
                  chapterBrief: { goal: 'Not the committed author params', tone: 'plain' },
                }
              : activeParams;
          const context = {
            projectPath,
            sessionId: session.id,
            skillExecutor: current.runtime,
            abort,
            nativeTurnReference: {
              sessionId:
                requestId !== 'author:first' && variant === 'foreign-session'
                  ? 'foreign-session'
                  : session.id,
              originalRequestId:
                requestId !== 'author:first' && variant === 'foreign-request'
                  ? 'author:first'
                  : requestId,
              toolOccurrence: {
                kind: 'live-tool' as const,
                sourceMessageId: call.sourceMessageId!,
                callId: call.callId,
                callIndex:
                  requestId !== 'author:first' && variant === 'foreign-occurrence'
                    ? 1
                    : call.callIndex!,
                toolName: call.toolName,
              },
            },
          };
          if (variant === 'concurrent' && requestId !== 'author:first') {
            const results = await Promise.allSettled([
              writeChapterTool.execute(params, context),
              writeChapterTool.execute(params, context),
            ]);
            const completed = results.filter(
              (
                result,
              ): result is PromiseFulfilledResult<
                Awaited<ReturnType<typeof writeChapterTool.execute>>
              > => result.status === 'fulfilled',
            );
            const refused = results.filter(
              (result): result is PromiseRejectedResult => result.status === 'rejected',
            );
            expect(completed).toHaveLength(1);
            expect(refused).toHaveLength(1);
            expect(String(refused[0].reason)).toMatch(
              /native-chapter-(?:checkpoint-(?:consumed|revision-conflict)|author-(?:current-mismatch|not-paused|already-consumed))/,
            );
            output = completed[0].value;
          } else output = await writeChapterTool.execute(params, context);
          if (requestId !== 'author:first' && variant === 'duplicate') {
            const beforeDuplicate = planCalls;
            const duplicate = await writeChapterTool.execute(params, context);
            expect(duplicate.output).toContain('native-chapter-author-already-consumed');
            expect(planCalls).toBe(beforeDuplicate);
          }
          return { output: output.output, metadata: output.metadata };
        },
      );
      expect(result.status, JSON.stringify(result)).toBe('completed');
      if (!output && negative && requestId !== 'author:first') {
        const rejected = events.find(
          (event) =>
            event.kind === 'tool' &&
            event.isError &&
            event.callId === 'actual-normal-write-chapter',
        );
        if (rejected?.kind !== 'tool')
          throw new Error(`No committed native rejection: ${JSON.stringify(events)}`);
        return { title: 'Exact committed native rejection', output: rejected.output };
      }
      expect(output, JSON.stringify(events)).toBeDefined();
      return output!;
    };
    const first = await invoke('author:first');
    expect(first.output).toContain('paused');
    const paused = current.runtime.getChainSnapshot(session.id)!;
    expect(paused).toMatchObject({ status: 'paused', currentNodeId: 'brief-reviewer-node' });
    const beforePlan = planCalls,
      beforeDirector = directorCalls;
    const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    const before = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
    db.close();
    if (variant !== 'http-warm') {
      await current.host.close();
      hosts.pop();
      evictSession(session.id);
      current = await open();
    }
    const savedOperation = (
      paused.artifacts.native_chapter_operation as { operation: PiNativeOperationRef }
    ).operation;
    if (variant === 'cli-cold') clock += 60_000;
    if (variant === 'corrupt-binding') {
      const owned = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
      const own = owned
        .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
        .get(savedOperation.originalRequestId) as { binding_json: string };
      const snapshot = JSON.parse(
        JSON.parse(own.binding_json).authority.revisions['closure.operation'],
      );
      const parent = snapshot.parentOperation.operation;
      const row = owned
        .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
        .get(parent.originalRequestId) as { binding_json: string };
      const binding = JSON.parse(row.binding_json);
      binding.authority.revisions['corrupted-original-source'] = 'not-the-captured-source';
      owned
        .prepare('UPDATE closure_pi_bindings SET binding_json=? WHERE request_id=?')
        .run(JSON.stringify(binding), parent.originalRequestId);
      owned.close();
    }
    if (variant === 'expired') clock += 31 * 60 * 1000;
    if (variant === 'cancelled')
      await current.host.ports.cancelNativeOperation!({
        operation: savedOperation,
        reason: 'Exact original cancelled',
      });
    if (variant === 'source') {
      const doc = JSON.parse(
        (await import('node:fs')).readFileSync(join(projectPath, 'project.yaml'), 'utf8'),
      );
      doc.creative_brief.genre = 'Different current source';
      writeFileSync(join(projectPath, 'project.yaml'), JSON.stringify(doc));
    }
    if (
      [
        'running',
        'missing-version',
        'corrupt-version',
        'replaced-pointer',
        'missing-current',
        'presentation-only',
      ].includes(variant)
    ) {
      const owned = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
      if (variant === 'running')
        owned.prepare("UPDATE closure_pi_chapter_current SET status='running'").run();
      else if (variant === 'missing-version')
        owned
          .prepare(
            'DELETE FROM closure_pi_chapter_checkpoints WHERE revision=(SELECT revision FROM closure_pi_chapter_current)',
          )
          .run();
      else if (variant === 'corrupt-version')
        owned
          .prepare(
            "UPDATE closure_pi_chapter_checkpoints SET snapshot_json='{' WHERE revision=(SELECT revision FROM closure_pi_chapter_current)",
          )
          .run();
      else if (variant === 'replaced-pointer')
        owned.prepare('UPDATE closure_pi_chapter_current SET revision=revision+1').run();
      else {
        owned.prepare('DELETE FROM closure_pi_chapter_current').run();
        if (variant === 'presentation-only')
          owned.prepare('DELETE FROM closure_pi_chapter_checkpoints').run();
      }
      owned.close();
    }
    if (variant === 'assignment')
      setTaskSlotResolver((slot) =>
        slot === 'plan-review'
          ? { ...planModel, modelId: 'changed-plan-assignment' }
          : slot === 'dispatch'
            ? directorModel
            : parentModel,
      );
    activeParams = {
      episodeId: 'ep1',
      chapterBrief: {
        goal: 'Lu Yan repairs the clock; preserve all scene information boundaries',
        tone: 'plain',
      },
    };
    if (variant === 'unchanged' || variant === 'completed-fresh')
      activeParams.chapterBrief = { goal: 'Lu YAN repairs the clock', tone: 'plain' };
    if (variant === 'no-brief') delete activeParams.chapterBrief;
    if (variant === 'episode') activeParams.episodeId = 'ep2';
    if (variant === 'changed-target') activeParams.chapterId = 'foreign-target-chapter';
    const originalPointer = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    const pointer = originalPointer.prepare('SELECT * FROM closure_pi_chapter_current').all();
    originalPointer.close();
    const revised = await invoke('author:correct-name');
    if (negative) {
      expect(revised.output).not.toContain('status: paused');
      const expected: Record<string, RegExp> = {
        expired: /native-chapter-checkpoint-expired/,
        cancelled: /native-one-shot-original-conversation-cancelled/,
        source:
          /native-chapter-source-project-drift|read-context-checkpoint-scope-changed|native-one-shot-original-revision-mismatch/,
        episode: /native-chapter-author-episode-mismatch/,
        running: /native-chapter-checkpoint-not-paused/,
        'missing-version': /native-chapter-checkpoint-version-missing/,
        'corrupt-version': /native-chapter-checkpoint-version-corrupt/,
        'replaced-pointer': /native-chapter-checkpoint-version-missing/,
        'forged-params': /native-chapter-author-params-mismatch/,
        'foreign-request': /native-chapter-author-input-order-invalid|请先通过作者问题/,
        'foreign-occurrence': /native-one-shot-original-live-call-mismatch|请先通过作者问题/,
        'foreign-session': /native-chapter-author-source-unavailable|请先通过作者问题/,
        'missing-current': /native-chapter-checkpoint-current-unavailable/,
        'presentation-only': /native-chapter-checkpoint-presentation-only/,
        'foreign-project': /project/,
        'changed-target': /native-chapter-author-target-changed/,
        'corrupt-binding': /revision-mismatch|native-chapter-checkpoint-origin-parent-mismatch/,
        assignment: /native-chapter-author-assignment-changed/,
      };
      expect(revised.output).toMatch(expected[variant]);
      expect(directorCalls).toBe(beforeDirector);
      expect(planCalls).toBe(beforePlan);
    } else {
      const unchanged =
        variant === 'unchanged' || variant === 'no-brief' || variant === 'completed-fresh';
      expect(revised.output).toContain(unchanged ? 'completed' : 'paused');
      expect(revised.output).not.toContain('active-run-conflict');
      expect(directorCalls).toBe(beforeDirector);
      expect(planCalls).toBe(beforePlan + (unchanged ? 0 : 1));
      if (!unchanged)
        expect(JSON.stringify(requestBodies.at(-1))).toContain(activeParams.chapterBrief!.goal);
      const after = current.runtime.getChainSnapshot(session.id)!;
      expect(after.artifacts.native_chapter_operation).toMatchObject({
        source: 'chapter-chain',
        invocationKey: (paused.artifacts.native_chapter_operation as { invocationKey: string })
          .invocationKey,
        operation: savedOperation,
        local: true,
        attempt: 1,
      });
      if (variant === 'http-cold' || variant === 'cli-cold') {
        await current.host.close();
        hosts.pop();
        evictSession(session.id);
        current = await open();
        const restored = await current.runtime.loadChainSnapshotForResume(
          session.id,
          projectPath,
          after.runId,
        );
        expect(restored?.artifacts.chapter_brief_input).toEqual(
          after.artifacts.chapter_brief_input,
        );
        expect(restored?.artifacts.native_chapter_author_continuation).toMatchObject({
          operation: savedOperation,
          episodeId: 'ep1',
          author: { originalRequestId: 'author:correct-name' },
        });
      }
      if (variant === 'completed-fresh') {
        mkdirSync(join(projectPath, 'chapters'), { recursive: true });
        writeFileSync(
          join(projectPath, 'chapters/ch1.md'),
          'Lu Yan repaired the first clock cleanly.',
        );
        const doc = JSON.parse(
          (await import('node:fs')).readFileSync(join(projectPath, 'project.yaml'), 'utf8'),
        );
        doc.novel = {
          chapters: [
            {
              id: 'ch1',
              title: 'Clock',
              sort_order: 0,
              status: 'draft',
              sections: [{ id: 'ch1-s', sort_order: 0, content_file: 'chapters/ch1.md' }],
            },
          ],
          story_decisions: [],
        };
        doc.episode_outlines[0].chapterId = 'ch1';
        writeFileSync(join(projectPath, 'project.yaml'), JSON.stringify(doc));
        activeParams = {
          episodeId: 'ep2',
          chapterBrief: {
            goal: 'The clockmaker starts a separately admitted chapter',
            tone: 'plain',
          },
        };
        const fresh = await invoke('author:new-chapter');
        expect(fresh.output).toContain('paused');
        expect(directorCalls).toBe(beforeDirector + 1);
        expect(planCalls).toBe(beforePlan + 1);
        const next = current.runtime.getChainSnapshot(session.id)!;
        expect(
          (next.artifacts.native_chapter_operation as { operation: PiNativeOperationRef })
            .operation,
        ).not.toEqual(savedOperation);
      }
    }
    const check = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      expect(
        check
          .prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid LIMIT ?')
          .all(before.length),
      ).toEqual(before);
      if (negative)
        expect(check.prepare('SELECT * FROM closure_pi_chapter_current').all()).toEqual(pointer);
      if (variant === 'cli-cold') {
        const row = check
          .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
          .get(savedOperation.originalRequestId) as { binding_json: string };
        const original = JSON.parse(row.binding_json);
        const controls = JSON.parse(original.authority.revisions['closure.turn-controls']);
        const plans = check
          .prepare("SELECT outcome_json FROM closure_pi_attempts WHERE model_id='plan'")
          .all() as { outcome_json: string }[];
        expect(plans.length).toBe(2);
        for (const plan of plans) {
          const hold = JSON.parse(plan.outcome_json).runBudget;
          expect(hold.budgetRef).toBe(original.runBudget.budgetRef);
          expect(hold.bound.deadlineMs).toBeLessThanOrEqual(controls.cliBudget.deadlineMs);
        }
      }
      if (cli) {
        expect(before.some((row) => (row as { status: string }).status === 'unknown')).toBe(true);
        expect(leases).toBe(closes);
      }
    } finally {
      check.close();
    }
  });
});
