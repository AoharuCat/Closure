// Actual ordinary intake, builtin, chapter assembly, native host, receipts and files.
// Only the physical gateway and Electron environment are controlled.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { renameSync } from 'node:fs';
import { currentNativeChapterOperation } from '../../../../agent/src/nodes/native-chapter-operation';
import { readNativeChapterAcceptedInputDetached } from '../../main/runtime/piDurable/dialogueHost';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { readNativeMentionByteAssemblyDetached } from '../../main/runtime/piDurable/nativeManualChapterRead';
import { readMentionBasisJson } from '@closure/storage-engine/db/mentionLedgerRepository';
import { readEpisodeFeedback } from '@closure/storage-engine/db/feedbackLedgerRepository';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import type {
  ModelRef,
  TextGenerationResponse,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import { episodeOutlineSchema } from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  PRE_WRITE_READY_STYLE_MARKDOWN,
  PRE_WRITE_READY_WRITING_RULES,
  PRE_WRITE_STYLE_MARKDOWN_PATH,
  withPreWriteReadyProtagonist,
} from './preWriteReadyFixture';
const isolatedRegistry = vi.hoisted(() => ({ dir: '' }));
vi.mock('@closure/storage-engine/db/registryStateRoot', async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  return {
    resolveRegistryStateRoot: () => {
      if (!isolatedRegistry.dir)
        isolatedRegistry.dir = fsMod.mkdtempSync(
          pathMod.join(osMod.tmpdir(), 'ordinary-ledger-registry-'),
        );
      return isolatedRegistry.dir;
    },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected image');
    },
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', async () => {
  const { createSyntheticTextModelConfig } = await import('./preWriteReadyFixture');
  return { readModelConfigFromDisk: () => createSyntheticTextModelConfig() };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'http://offline.invalid',
      apiKey: 'fixture',
      capability: 'text',
    }),
    handleGenerateText: () => {
      throw new Error('uncontrolled provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('uncontrolled provider');
    },
  })),
);
const physical = vi.hoisted(() => ({
  dispatch: undefined as
    | ((
        call: import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway').GatewayDispatchCall,
      ) => Promise<TextGenerationResponse>)
    | undefined,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/modelsGateway', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway')>();
  return {
    ...actual,
    createGatewayModels: (options: Parameters<typeof actual.createGatewayModels>[0]) =>
      actual.createGatewayModels({
        ...options,
        gatewayDispatch: (call) => physical.dispatch!(call),
      }),
  };
});
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  createWorkflowRuntime,
  registerBuiltinTools,
  setTaskSlotResolver,
  installGatewayServices,
  getGatewayServices,
  setDurableRunBridge,
  setTranscriptOutboxSource,
} from '@closure/desktop-agent';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  durableReadInvocation,
  durableGatewayOpenProjects,
  closeAllDurableStores,
  __resetDurableGatewayFacadeForTest,
} from '../../main/runtime/durableGatewayFacade';
import {
  latestPublishedWorldGeneration,
  readChapterSummaryGeneration,
} from '../../main/db/worldStateRepository';
import { qualifyDerived, resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  ensureDialogueHost,
  closeDialogueHostsForProject,
  nativeDialoguePorts,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { readCurrentChapterReview } from '@closure/pi-runtime-host/runtime/piDurable/currentChapterReview';
import { installToolGatewayShellCore } from '../../main/ipc/toolGatewayInstall';
import { installDurableGatewayShellCore } from '../../main/ipc/durableGatewayInstall';
import { executeGrantedTool } from '../../../../agent/src/gateway/dispatch';
import { registry } from '../../../../agent/src/tool/registry';
import type { GatewayInvocationBeginRequest } from '../../../../agent/src/gateway/seam';
import type { ToolContext } from '../../../../agent/src/types';
const roots: string[] = [],
  aborts: AbortController[] = [];
afterEach(async () => {
  try {
    getDb().exec('DROP TRIGGER IF EXISTS reject_final_feedback');
  } catch {}
  for (const abort of aborts.splice(0)) abort.abort();
  for (const root of roots.splice(0)) {
    await closeDialogueHostsForProject(root);
    revokePath(root);
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  _setAuthorProfilePathForTest(null);
  __clearGatewayServicesForTest();
  setDurableRunBridge(null);
  setTranscriptOutboxSource(null);
  closeAllDurableStores();
  __resetDurableGatewayFacadeForTest();
  closeDb();
});
afterAll(() => {
  closeDb();
  if (isolatedRegistry.dir) {
    try {
      rmSync(isolatedRegistry.dir, { recursive: true, force: true });
    } catch {}
  }
});
async function runActualOrdinaryLedger(
  key: string,
  foreign?: PiNativeOperationRef,
): Promise<PiNativeOperationRef | undefined> {
  const scenario = 'complete' as 'complete' | 'incomplete-first';
  const root = mkdtempSync(path.join(tmpdir(), 'ordinary-derived-'));
  roots.push(root);
  allowPath(root);
  const doc = createEmptyProjectDocument('Ordinary actual chapter');
  Object.assign(doc, {
    creative_brief: {
      rawRequirement: 'Repair the clock',
      genre: '都市奇幻',
      genre_tags: ['都市'],
      creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
    },
    world_setting: { premise: 'A clock shop' },
    outline_v2: {
      central_conflict: 'Repair the broken harbor clock before midnight',
      main_goal: 'Restore the clock without alerting the guild',
      phases: [{ id: 'p1', title: 'Act 1', goal: 'Repair the clock' }],
    },
    asset_cards: [
      withPreWriteReadyProtagonist({
        id: 'watchmaker',
        type: 'character',
        name: 'Watchmaker',
        tier: 'core',
        summary: 'A careful watchmaker',
        narrative: { storyFunction: 'protagonist' },
        desireAndBottomline: { coreDesire: 'repair the clock' },
        personality: { coreTraits: ['patient'] },
      }),
    ],
    scene_graph: {
      nodes: [
        { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
      ],
      edges: [],
      lines: [],
    },
    episode_outlines: [
      {
        id: 'ep1',
        index: 0,
        title: 'Clock',
        chapterId: 'one',
        core_event: 'Watchmaker repairs the harbor clock',
      },
    ],
    novel: {
      chapters: [
        {
          id: 'one',
          title: 'Clock',
          sort_order: 0,
          status: 'draft',
          sections: [{ id: 'one-s', sort_order: 0, content_file: 'chapters/one.md' }],
        },
      ],
      story_decisions: [],
    },
  });
  mkdirSync(path.join(root, 'settings'), { recursive: true });
  writeFileSync(
    path.join(root, 'settings/writing-rules.json'),
    JSON.stringify(PRE_WRITE_READY_WRITING_RULES),
  );
  writeFileSync(path.join(root, PRE_WRITE_STYLE_MARKDOWN_PATH), PRE_WRITE_READY_STYLE_MARKDOWN);
  mkdirSync(path.join(root, 'chapters'));
  const file = path.join(root, 'chapters/one.md');
  writeFileSync(file, 'Original manuscript.');
  saveProject(root, doc);
  doc.meta.project_id = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: root,
    path: root,
  }).projectId;
  saveProject(root, doc);
  mkdirSync(path.join(root, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  _setAuthorProfilePathForTest(path.join(root, WORKSPACE_DIRECTORY_NAME, 'author.md'));
  registerBuiltinTools();
  const invocations: Array<{ request: GatewayInvocationBeginRequest; invocationId: string }> = [];
  let feedbackContext: ToolContext | undefined;
  const mentionInputs: unknown[] = [];
  setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
  vi.stubEnv('CLOSURE_TOOL_GATEWAY', 'compat');
  vi.stubEnv('ORISON_TOOL_GATEWAY', undefined);
  vi.stubEnv('ORISON_DURABLE_RUNS', undefined);
  if (key === 'ML02') {
    // Keep all explicit modes and the existing legacy alias/refusals intact.
    // These registration checks do not execute a handler or open a store.
    for (const namespace of ['CLOSURE', 'ORISON'] as const)
      for (const mode of ['off', 'record', 'recover'] as const) {
        vi.stubEnv('CLOSURE_DURABLE_RUNS', undefined);
        vi.stubEnv('ORISON_DURABLE_RUNS', undefined);
        vi.stubEnv(`${namespace}_DURABLE_RUNS`, mode);
        const explicit = installToolGatewayShellCore();
        expect(explicit.durableMode).toBe(mode);
        if (mode === 'off') {
          expect(installDurableGatewayShellCore(explicit)).toBe(false);
          expect(getGatewayServices()?.durableMode).toBe('off');
          expect(getGatewayServices()?.beginInvocation).toBeUndefined();
        }
        __clearGatewayServicesForTest();
      }
    for (const flags of [
      { current: 'off', legacy: 'record', reason: 'closure-environment-conflict:DURABLE_RUNS' },
      { current: 'invalid', legacy: undefined, reason: 'explicit invalid mode flags fail closed' },
      { current: undefined, legacy: 'invalid', reason: 'explicit invalid mode flags fail closed' },
    ]) {
      vi.stubEnv('CLOSURE_DURABLE_RUNS', flags.current);
      vi.stubEnv('ORISON_DURABLE_RUNS', flags.legacy);
      expect(() => installToolGatewayShellCore()).toThrow(flags.reason);
      expect(getGatewayServices()).toBeNull();
    }
    // The actual ordinary producer below uses the unset normal product profile.
    vi.stubEnv('CLOSURE_TOOL_GATEWAY', undefined);
    vi.stubEnv('CLOSURE_DURABLE_RUNS', undefined);
    vi.stubEnv('ORISON_DURABLE_RUNS', undefined);
  } else {
    // Retain the other existing cases' explicit supported record profile.
    vi.stubEnv('CLOSURE_DURABLE_RUNS', 'record');
  }
  const production = installToolGatewayShellCore();
  expect(installDurableGatewayShellCore(production)).toBe(true);
  if (key === 'ML02')
    expect(production).toMatchObject({ gatewayMode: 'legacy', durableMode: 'record' });
  const installed = getGatewayServices()!;
  expect(installed.beginInvocation).toBeTypeOf('function');
  expect(installed.recordEffectIntent).toBeTypeOf('function');
  expect(installed.settleEffect).toBeTypeOf('function');
  expect(installed.readInvocation).toBeTypeOf('function');
  if (key === 'ML07')
    installGatewayServices({
      ...installed,
      beginInvocation: async (request) => {
        const result = await installed.beginInvocation!(request);
        if (result.status === 'started' && request.toolId === 'feedback_ledger_write')
          invocations.push({
            request: structuredClone(request),
            invocationId: result.invocationId,
          });
        return result;
      },
      settleEffect: async (settlement) => {
        const invocation = invocations.find((row) => row.invocationId === settlement.invocationId);
        if (
          (invocation?.request.params as { artifactKey?: string } | undefined)?.artifactKey ===
          'completeness_verify_result'
        )
          throw new Error('ledger-post-upsert-settlement-lost');
        await installed.settleEffect!(settlement);
      },
    });
  const request = 'TEST ordinary complete chapter after actual author choices.';
  const prose = 'The clock was repaired. The author kept the original plan.';
  const partial = JSON.stringify({
    title: 'Clock',
    text: prose,
    wordCount: 11,
    chapterId: 'one',
  }).slice(0, 36);
  let rootCalls = 0,
    bodyCalls = 0,
    worldWrites = 0;
  const tools: Array<{ id: string; metadata?: Record<string, unknown>; output: string }> = [];
  const refusals: Array<{ id: string; message: string }> = [];
  let intercepted = false;
  physical.dispatch = async (call) => {
    const messages = call.payload.request.messages;
    const system = messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n');
    let output: string,
      toolCalls,
      finishReason: 'stop' | 'length' = 'stop';
    if (
      messages.some(
        (message) =>
          message.role === 'user' &&
          typeof message.content === 'string' &&
          message.content.includes(request),
      )
    ) {
      rootCalls++;
      if (rootCalls === 1)
        toolCalls = [
          {
            id: 'scope',
            name: 'ask_author',
            arguments: JSON.stringify({
              question: 'Read exactly this chapter?',
              readContextChoices: [
                {
                  episodeId: 'ep1',
                  selection: {
                    version: 1,
                    hBoundary: 'target-chapter',
                    pov: 'author',
                    storyTime: 0,
                  },
                },
              ],
            }),
          },
        ];
      else if (rootCalls === 2)
        toolCalls = [
          {
            id: 'execution',
            name: 'workbench_request_execution',
            arguments: JSON.stringify({
              id: 'ordinary-execution',
              text: 'Save and derive this chapter?',
              expectedRevision: 0,
              scope: {
                taskId: 'ignored-model-origin',
                goal: 'Save and derive one chapter',
                targets: [
                  { domain: 'chapter', id: 'one' },
                  { domain: 'derived', id: 'ep1' },
                ],
                toolIds: [
                  'accept_chapter_candidate',
                  'write_world_events',
                  'materialize_chapter_summary',
                  'record_episode_mentions',
                  'feedback_ledger_write',
                ],
                termination: { kind: 'task', taskId: 'ignored-model-origin' },
              },
            }),
          },
        ];
      else if (rootCalls === 3)
        toolCalls = [
          {
            id: 'chapter',
            name: 'write_chapter',
            arguments: JSON.stringify({
              episodeId: 'ep1',
              chapterId: 'one',
              chapterBrief: { goal: 'Repair the clock' },
            }),
          },
        ];
      else if (rootCalls === 4)
        toolCalls = [
          {
            id: 'finish',
            name: 'present_result',
            arguments: JSON.stringify({
              summary: 'The actual chapter result was returned.',
              awaiting_intent_confirmation: false,
            }),
          },
        ];
      output = toolCalls && rootCalls !== 4 ? '' : 'The actual chapter result was returned.';
    } else if (system.includes('规划审核'))
      output = JSON.stringify({ verdict: 'pass', summary: 'Original plan', findings: [] });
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
      const prompt = String(messages.filter((message) => message.role === 'user').at(-1)?.content);
      if (prompt.includes('<RESEARCH_BRIEF_READY>'))
        output =
          JSON.stringify({
            plan: 'Original clock plan',
            entries: [],
            issues: [],
            execution_plan: [{ scene_ref: 's1', beat_coverage: 'Repair clock' }],
            deviations: [],
          }) + '\n<RESEARCH_BRIEF_READY>';
      else if (prompt.includes('<CAST_DECLARATION_READY>'))
        output =
          JSON.stringify({ synopsis: 'Repair clock', present: [], mentioned: [] }) +
          '\n<CAST_DECLARATION_READY>';
      else {
        bodyCalls++;
        if (scenario === 'incomplete-first') {
          output = partial;
          finishReason = 'length';
        } else
          output =
            JSON.stringify({ title: 'Clock', text: prose, wordCount: 11, chapterId: 'one' }) +
            '\n<DRAFT_READY>';
      }
    } else if (system.includes('路由判决'))
      output = JSON.stringify({ decision: 'accept_as_truth', reason: 'Complete reviewed chapter' });
    else if (system.includes('完整性审核'))
      output = JSON.stringify({ findings: [], summary: 'Complete chapter', degraded: false });
    else if (system.includes('Reader-Audit'))
      output = JSON.stringify({
        verdict: 'pass',
        summary: 'Complete chapter',
        dimensions: [],
        reasons: [],
      });
    else if (system.includes('Director') || system.includes('导演') || system.includes('编剧'))
      output = '{}';
    else {
      expect(readFileSync(file, 'utf8')).toContain(prose);
      output = JSON.stringify({
        storyTime: 0,
        title: 'Saved chapter',
        subjects: [],
        patches: [],
        beats: [],
        actions: [],
        warnings: [],
        summary: 'Saved chapter',
        degraded: false,
      });
    }
    return {
      model: 'bounded',
      text: output,
      finishReason: toolCalls ? 'tool_use' : finishReason,
      ...(toolCalls ? { toolCalls } : {}),
      usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
    };
  };
  writeFileSync(
    path.join(root, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        owned: {
          version: 1,
          provenance: 'ordinary-derived-fixture',
          contextWindow: 100000,
          maxOutputTokens: 4096,
        },
      },
    }),
  );
  writeFileSync(
    path.join(root, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
    JSON.stringify({
      schema: 1,
      defaultPlanId: 'ordinary-default-v1',
      plans: { 'ordinary-default-v1': { ceilingTokens: 1_000_000 } },
    }),
  );
  const host = await ensureDialogueHost(root);
  const runtime = createWorkflowRuntime({
    nativeDialogue: {
      ...nativeDialoguePorts,
      createNativeChapterSourceValidator: (input) =>
        createNativeChapterSourceValidator({
          ...input,
          readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
          readReceipts: host.ports.readNativeOperationSourceReceipts!,
        }),
    },
    generate: async () => {
      throw new Error('second model executor');
    },
  });
  const session = runtime.createSession({
    agentName: 'ordinary-author',
    projectPath: root,
    mode: 'discussion',
  });
  setExecuteToolFn(async (id, params, ctx) => {
    if (id === 'feedback_ledger_write') feedbackContext = { ...ctx, projectPath: ctx.projectDir };
    if (id === 'record_episode_mentions')
      mentionInputs.push((params as Record<string, unknown>).draftText);
    if (id === 'write_world_events') {
      worldWrites++;
      expect(readFileSync(file, 'utf8')).toContain(prose);
    }
    const forwarded = params as Record<string, unknown>;
    if (
      id === 'feedback_ledger_write' &&
      !intercepted &&
      key === 'ML08' &&
      forwarded.artifactKey === 'completeness_verify_result'
    ) {
      intercepted = true;
      // Real repository rejection of the exact qualified final payload. The
      // handler catches it and returns ok:false; this is not a proxy refusal.
      getDb().exec(
        "CREATE TEMP TRIGGER IF NOT EXISTS reject_final_feedback BEFORE INSERT ON closure_feedback_ledger WHEN NEW.artifact_key='completeness_verify_result' BEGIN SELECT RAISE(FAIL, 'final-feedback-refused'); END",
      );
    }
    if (key === 'ML04' && (id === 'record_episode_mentions' || id === 'feedback_ledger_write')) {
      if (!foreign || foreign.projectPath === root)
        throw new Error('Actual foreign original prerequisite missing');
      expect(readNativeChapterAcceptedInputDetached(foreign).bodyReceipt.toolId).toBe(
        'accept_chapter_candidate',
      );
    }
    try {
      const result = await handleToolExecute({
        toolId: id,
        params: forwarded,
        ...ctx,
        ...(key === 'ML04' && (id === 'record_episode_mentions' || id === 'feedback_ledger_write')
          ? { nativeTurnReference: foreign }
          : {}),
      });
      tools.push({ id, ...result });
      return result;
    } catch (error) {
      refusals.push({ id, message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  });
  if (key === 'ML05' || key === 'ML06') {
    const qualify = nativeDialoguePorts.assertNativeWorkbenchEffect!;
    vi.spyOn(nativeDialoguePorts, 'assertNativeWorkbenchEffect').mockImplementation(
      async (input) => {
        await qualify(input);
        if (input.effect.toolId === 'record_episode_mentions' && !intercepted) {
          intercepted = true;
          if (key === 'ML05') {
            // Replace the accepted generation after real awaited admission and
            // before the final source bookend. Identical bytes do not erase ABA.
            const bytes = readFileSync(file);
            renameSync(file, `${file}.original-generation`);
            writeFileSync(file, bytes);
            expect(readFileSync(file)).toEqual(bytes);
          } else {
            const operation = currentNativeChapterOperation()?.operation;
            if (!operation) throw new Error('Actual native operation absent');
            const accepted = readNativeChapterAcceptedInputDetached(operation);
            if (accepted.original.kind !== 'ordinary-chapter')
              throw new Error('Actual ordinary original absent');
            const parent = accepted.original.parent;
            const authority = await host.ports.readNativeWorkbench!({
              projectPath: root,
              sessionId: parent.sessionId,
            });
            await host.ports.revokeNativeWorkbenchExecution!({
              projectPath: root,
              sessionId: parent.sessionId,
              expectedRevision: authority!.revision,
            });
          }
        }
      },
    );
  }
  const abort = new AbortController();
  aborts.push(abort);
  let settled = false,
    failure: unknown;
  const run = runtime.streamMessage({
    sessionId: session.id,
    content: request,
    runPlan: { planId: 'ordinary-default-v1' },
    abortSignal: abort.signal,
    sendEvent: () => undefined,
  });
  void run.then(
    () => {
      settled = true;
    },
    (error) => {
      failure = error;
      settled = true;
    },
  );
  await vi.waitFor(
    () => {
      if (settled) throw new Error(JSON.stringify({ failure: String(failure), tools }));
      expect(
        runtime.listPendingQuestions(session.id).some((question) => question.readContextQuestion),
      ).toBe(true);
    },
    { timeout: 5000 },
  );
  const question = runtime
    .listPendingQuestions(session.id)
    .find((question) => question.readContextQuestion)!;
  const answer = { kind: 'candidate' as const, index: 0, text: question.candidates![0].headline };
  await host.ports.answerNativeReadContextQuestion!({
    projectPath: root,
    sessionId: session.id,
    ref: question.readContextQuestion!,
    answer,
  });
  runtime.resolveQuestion(session.id, question.questionId, answer);
  await vi.waitFor(
    async () => {
      if (settled) throw new Error(JSON.stringify({ failure: String(failure), tools }));
      expect(
        (await host.ports.readNativeWorkbench!({ projectPath: root, sessionId: session.id }))
          ?.question,
      ).toBeDefined();
    },
    { timeout: 5000 },
  );
  const authority = await host.ports.readNativeWorkbench!({
    projectPath: root,
    sessionId: session.id,
  });
  await host.ports.answerNativeWorkbenchExecution!({
    projectPath: root,
    sessionId: session.id,
    id: 'ordinary-answer',
    questionId: authority!.question!.id,
    text: 'Save and derive exactly that chapter.',
    allow: true,
    scope: authority!.question!.proposedScope,
    expectedRevision: authority!.revision,
  });
  await runtime.refreshWorkbenchAuthority(session.id);
  runtime.resolveQuestion(session.id, `workbench-execution:${authority!.question!.id}`, {
    kind: 'candidate',
    index: 0,
    text: 'Save and derive exactly that chapter.',
  });
  if (key === 'ML05') {
    await run.catch(() => {});
    expect(String(failure)).toMatch(/native-chapter-source-prior-file-identity-drift/);
    expect(intercepted).toBe(true);
    expect(
      refusals.some(
        (row) =>
          row.id === 'record_episode_mentions' &&
          row.message === 'native-ledger-accepted-source-changed',
      ),
      JSON.stringify(refusals),
    ).toBe(true);
    expect(readMentionBasisJson(doc.meta.project_id!, 'ep1')).toBeNull();
    expect(readEpisodeFeedback(doc.meta.project_id!, 'ep1')).toHaveLength(0);
    expect(readFileSync(file, 'utf8')).toContain(prose);
    expect(bodyCalls).toBe(1);
    return;
  }
  await run;
  if (failure) throw failure;
  const result = runtime
    .getSession(session.id)!
    .messages.flatMap((message) => message.toolResults ?? [])
    .find((result) => result.toolName === 'write_chapter');
  if (scenario === 'incomplete-first') {
    const snapshot = runtime.getChainSnapshot(session.id)!;
    expect(snapshot.status, JSON.stringify({ snapshot, result })).toBe('paused');
    expect(snapshot.artifacts['draft.initial']).toBeUndefined();
    expect(snapshot.artifacts.chapter_accept).toBeUndefined();
    expect(snapshot.artifacts['draft.continuation']).toMatchObject({
      status: 'incomplete',
      rawContent: partial,
    });
    const persisted = await nativeDialoguePorts.readNativeChapterCheckpoint!({
      projectPath: root,
      parentSessionId: session.id,
      expectedRunId: snapshot.runId,
    });
    expect(persisted?.snapshot).toEqual(snapshot);
    const db = new Database(
      path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const facts = () =>
        [
          'closure_pi_chapter_current',
          'closure_pi_chapter_checkpoints',
          'closure_pi_attempts',
          'closure_pi_authority',
          'closure_pi_bindings',
        ].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
      const before = facts();
      const current = readCurrentChapterReview({ projectPath: root, sessionId: session.id });
      expect(current, JSON.stringify(current)).toMatchObject({
        unavailable: null,
        review: {
          projectPath: root,
          sessionId: session.id,
          chapterId: 'one',
          runId: snapshot.runId,
          revision: persisted!.ref.revision,
          snapshotHash: persisted!.ref.snapshotHash,
          summary: {
            runId: snapshot.runId,
            pausedStage: 'draft',
            incompleteOutput: { reason: 'output-limit', rawContent: partial },
          },
        },
      });
      if (!current.review || !('pausedStage' in current.review.summary))
        throw new Error('Missing actual Main draft DTO');
      expect(current.review.summary.draftContent).toBeUndefined();
      expect(facts()).toEqual(before);
    } finally {
      db.close();
    }
    expect(readFileSync(file, 'utf8')).toBe('Original manuscript.');
    expect(bodyCalls).toBe(1);
    expect(worldWrites).toBe(0);
    expect(tools.filter((tool) => tool.id === 'accept_chapter_candidate')).toHaveLength(0);
    return;
  }
  expect(
    result?.metadata,
    JSON.stringify({ result, tools, snapshot: runtime.getChainSnapshot(session.id) }),
  ).toMatchObject({ type: 'workbench-chapter-landed', applied: true });
  expect(readFileSync(file, 'utf8')).toContain(prose);
  expect(bodyCalls).toBe(1);
  expect(worldWrites).toBe(1);
  expect(tools.filter((tool) => tool.id === 'accept_chapter_candidate')).toHaveLength(1);
  const snapshot = runtime.getChainSnapshot(session.id)!;
  expect(snapshot.status).toBe('completed');
  expect(snapshot.artifacts['world_state.events']).toMatchObject({ writeErrors: [] });
  expect(snapshot.completedNodes).toEqual(
    expect.arrayContaining(['emotion-verify-node', 'promise-emergence-node']),
  );
  const worldReads = tools.filter((tool) => tool.id === 'query_world_slice');
  expect(worldReads.length).toBeGreaterThanOrEqual(2);
  expect(
    worldReads.every((tool) => tool.metadata?.reason !== 'list_failed'),
    JSON.stringify(worldReads),
  ).toBe(true);
  expect(snapshot.artifacts.chapter_summary_result).toMatchObject({ episodeId: 'ep1', ok: true });
  const summary = readChapterSummaryGeneration(doc.meta.project_id!, 'ep1');
  expect(summary?.generation).toBeGreaterThan(0);
  expect(summary?.basisJson).toBeTruthy();
  const world = latestPublishedWorldGeneration(doc.meta.project_id!, 'ep1');
  expect(world).toBeDefined();
  expect(JSON.parse(summary!.basisJson!).sourceRefs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        domain: 'world-generation',
        sourceId: 'ep1',
        revision: `${world!.generation}:published`,
      }),
    ]),
  );
  expect(tools.filter((tool) => tool.id === 'materialize_chapter_summary')).toHaveLength(1);
  const identity = resolveProjectWorkIdentity(root);
  if (!identity.ok) throw new Error(identity.errorKind);
  const product = {
    work: {
      namespace: 'project' as const,
      workId: identity.identity.workId,
      registryId: identity.identity.registryId,
    },
    domain: 'chapter-summary' as const,
    sourceId: 'ep1',
  };
  const qualified = await qualifyDerived({ projectPath: root, product });
  const operation = (
    snapshot.artifacts.native_chapter_operation as {
      operation: import('@closure/shared-contracts').PiNativeOperationRef;
    }
  ).operation;
  const accepted = readNativeChapterAcceptedInputDetached(operation);
  expect(accepted.original.kind).toBe('ordinary-chapter');
  if (accepted.original.kind !== 'ordinary-chapter')
    throw new Error('Expected real ordinary input');
  expect(accepted.original.parent.sessionId).toBe(session.id);
  expect(accepted.original.occurrence.toolName).toBe('write_chapter');
  expect(accepted.executionKey).toBe(
    `chapter:${session.id}:leaf:${accepted.original.occurrence.sourceMessageId}:${accepted.original.occurrence.callIndex}:${accepted.original.occurrence.callId}`,
  );
  expect(accepted.original).toMatchObject({
    submissionId: expect.any(Number),
    inputEntryId: expect.any(Number),
    taskId: expect.any(Number),
    toolTaskId: expect.any(Number),
    paramsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(accepted.bodyReceipt).toMatchObject({
    toolId: 'accept_chapter_candidate',
    paramsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(accepted.historical.body).toBe(prose);
  expect(accepted.historical.runId).toBe(accepted.candidate.runId);
  expect(accepted.historical.authorSha256).not.toBe(accepted.checkpoint.ref.snapshotHash);
  expect(accepted.original).not.toHaveProperty('author');
  const feedback = readEpisodeFeedback(doc.meta.project_id!, 'ep1');
  const durableStore = durableGatewayOpenProjects().get(root);
  expect(durableStore).toBeDefined();
  if (key === 'ML02') {
    expect(
      durableStore!.db
        .prepare(
          "SELECT state FROM closure_pi_gateway_invocations WHERE tool_id='feedback_ledger_write' ORDER BY rowid",
        )
        .all(),
    ).toEqual([{ state: 'confirmed' }, { state: 'confirmed' }, { state: 'confirmed' }]);
  }
  if (key === 'ML06') {
    expect(
      refusals.some(
        (row) =>
          row.id === 'record_episode_mentions' &&
          row.message === 'admission-authority(policy-denied): workbench-discussion',
      ),
      JSON.stringify(refusals),
    ).toBe(true);
    expect(readMentionBasisJson(doc.meta.project_id!, 'ep1')).toBeNull();
    expect(feedback).toHaveLength(0);
    expect(snapshot.artifacts.feedback_ledger).toMatchObject({ written: [] });
  } else {
    if (key === 'ML04') {
      expect(refusals.filter((row) => row.id === 'record_episode_mentions')).toEqual([
        {
          id: 'record_episode_mentions',
          message: 'workbench-ledger-transported-original-mismatch',
        },
      ]);
      expect(readMentionBasisJson(doc.meta.project_id!, 'ep1')).toBeNull();
    } else {
      expect(snapshot.artifacts.mention_signals).toMatchObject({ ok: true });
      const basis = JSON.parse(readMentionBasisJson(doc.meta.project_id!, 'ep1')!);
      const receipt = readNativeMentionByteAssemblyDetached(
        {
          operation,
          occurrenceKey: basis.native.occurrenceKey,
          paramsHash: basis.native.paramsHash,
          manifestRevision: basis.native.manifestRevision,
        },
        DEFAULT_NATIVE_DIALOGUE_ACTOR,
      );
      expect(receipt).toMatchObject({
        toolId: 'record_episode_mentions',
        generation: basis.generation,
      });
    }
    if (key === 'ML08') {
      expect(refusals.filter((row) => row.id === 'feedback_ledger_write')).toEqual([]);
      expect(
        tools.filter((row) => row.id === 'feedback_ledger_write').at(-1)?.metadata,
      ).toMatchObject({ ok: false, reason: 'write_failed', error: 'final-feedback-refused' });
      expect(feedback.map((row) => row.artifactKey).sort()).toEqual([
        'emotion_verify_result',
        'review.latest',
      ]);
      expect(snapshot.artifacts.feedback_ledger).toMatchObject({
        written: ['review.latest', 'emotion_verify_result'],
        failed: [
          {
            artifactKey: 'completeness_verify_result',
            reason: 'feedback-ledger-write-not-confirmed:write_failed:final-feedback-refused',
          },
        ],
        unknown: ['completeness_verify_result'],
      });
    } else if (key === 'ML04') {
      const feedbackRefusals = refusals.filter((row) => row.id === 'feedback_ledger_write');
      expect(feedbackRefusals.length).toBeGreaterThanOrEqual(1);
      expect(feedbackRefusals).toEqual(
        Array(feedbackRefusals.length).fill({
          id: 'feedback_ledger_write',
          message: 'workbench-ledger-transported-original-mismatch',
        }),
      );
      expect(feedback).toHaveLength(0);
      expect(snapshot.artifacts.feedback_ledger).toMatchObject({ written: [] });
    } else if (key === 'ML07') {
      expect(feedback).toHaveLength(3); // The upsert happened; its settlement was lost.
      expect(snapshot.artifacts.feedback_ledger).toMatchObject({
        written: ['review.latest', 'emotion_verify_result'],
        unknown: ['completeness_verify_result'],
      });
      expect(
        durableStore!.db
          .prepare(
            "SELECT state FROM closure_pi_gateway_invocations WHERE tool_id='feedback_ledger_write' ORDER BY rowid",
          )
          .all(),
      ).toEqual([{ state: 'confirmed' }, { state: 'confirmed' }, { state: 'open' }]);
    } else {
      expect(feedback).toHaveLength(3);
      expect(snapshot.artifacts.feedback_ledger).toMatchObject({
        written: ['review.latest', 'emotion_verify_result', 'completeness_verify_result'],
      });
      for (const row of feedback) expect(row.payload).toEqual(snapshot.artifacts[row.artifactKey]);
    }
  }
  expect(readFileSync(file, 'utf8')).toContain(prose);
  expect(bodyCalls).toBe(1);
  if (key === 'ML07') {
    const rowsBefore = readEpisodeFeedback(doc.meta.project_id!, 'ep1');
    const deliveriesBefore = tools.filter((row) => row.id === 'feedback_ledger_write').length;
    expect(invocations).toHaveLength(3);
    expect(feedbackContext).toBeDefined();
    for (const original of [invocations[0], invocations[2]]) {
      const replay = await executeGrantedTool({
        tool: registry.get('feedback_ledger_write')!,
        toolId: 'feedback_ledger_write',
        params: original.request.params,
        ctx: feedbackContext!,
        origin: original.request.origin,
        occurrenceKey: original.request.occurrenceKey,
        grant: original.request.grant,
      });
      expect(replay.metadata).toMatchObject({
        invocationId: original.invocationId,
        ok: original === invocations[0],
        feedbackLedgerEffect: original === invocations[0] ? 'confirmed' : 'unknown',
      });
    }
    expect(readEpisodeFeedback(doc.meta.project_id!, 'ep1')).toEqual(rowsBefore);
    expect(tools.filter((row) => row.id === 'feedback_ledger_write')).toHaveLength(
      deliveriesBefore,
    );
    const facts = () =>
      withNativeReadonlySnapshot(root, (tx) =>
        [
          'closure_pi_occurrences',
          'closure_pi_chapter_current',
          'closure_pi_chapter_checkpoints',
        ].map((table) => tx.allSync(`SELECT * FROM ${table}`)),
      );
    const before = facts();
    const modelsBefore = bodyCalls;
    await host.close();
    const cold = readNativeChapterAcceptedInputDetached(operation);
    expect(cold.original).toEqual(accepted.original);
    expect(cold.historical).toEqual(accepted.historical);
    expect(readNativeChapterAcceptedInputDetached(operation).historical).toEqual(
      accepted.historical,
    );
    expect(facts()).toEqual(before);
    expect(bodyCalls).toBe(modelsBefore);
  }
  if (key === 'ML02') expect(mentionInputs).toEqual([accepted.historical.body]);
  expect(qualified.status, JSON.stringify(qualified)).toBe('current');
  return operation;
}

it.each(['ML02', 'ML04', 'ML05', 'ML06', 'ML07', 'ML08'])(
  'native normal ledger %s ordinary contract',
  async (key) => {
    let foreign: PiNativeOperationRef | undefined;
    if (key === 'ML04') {
      // Obtain the other original, checkpoint and body receipt through a second
      // actual ordinary producer. No generated reference or edited DB row.
      foreign = await runActualOrdinaryLedger('ML02');
      __clearGatewayServicesForTest();
      closeAllDurableStores();
      __resetDurableGatewayFacadeForTest();
    }
    try {
      await runActualOrdinaryLedger(key, foreign);
    } finally {
      try {
        getDb().exec('DROP TRIGGER IF EXISTS reject_final_feedback');
      } catch {}
    }
  },
  1_200_000,
);
