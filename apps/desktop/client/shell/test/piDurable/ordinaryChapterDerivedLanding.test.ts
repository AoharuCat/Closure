// Actual ordinary intake, builtin, chapter assembly, native host, receipts and files.
// Only the physical gateway and Electron environment are controlled.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelRef, TextGenerationResponse } from '@closure/shared-contracts';
import { episodeOutlineSchema } from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  PRE_WRITE_READY_STYLE_MARKDOWN,
  PRE_WRITE_READY_WRITING_RULES,
  PRE_WRITE_STYLE_MARKDOWN_PATH,
  withPreWriteReadyProtagonist,
} from './preWriteReadyFixture';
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
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  insertWorldSlice,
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
import { materializeChapterSummaryCore } from '../../main/db/worldStateMaterialize';
import { withWorkbenchWriteGuard } from '@closure/shell-core/core/workbenchWriteGuard';
const roots: string[] = [],
  aborts: AbortController[] = [];
afterEach(async () => {
  for (const abort of aborts.splice(0)) abort.abort();
  for (const root of roots.splice(0)) {
    await closeDialogueHostsForProject(root);
    revokePath(root);
  }
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  _setAuthorProfilePathForTest(null);
  __clearGatewayServicesForTest();
  closeDb();
});
it.each(['complete', 'incomplete-first'] as const)(
  'ordinary production chapter saves before derived publication with original discussion carrier: %s',
  async (scenario) => {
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
    setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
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
        const prompt = String(
          messages.filter((message) => message.role === 'user').at(-1)?.content,
        );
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
        output = JSON.stringify({
          decision: 'accept_as_truth',
          reason: 'Complete reviewed chapter',
        });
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
      if (id === 'write_world_events') {
        worldWrites++;
        expect(readFileSync(file, 'utf8')).toContain(prose);
      }
      const result = await handleToolExecute({
        toolId: id,
        params: params as Record<string, unknown>,
        ...ctx,
      });
      tools.push({ id, ...result });
      return result;
    });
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
    expect(
      snapshot.status,
      JSON.stringify({
        currentNodeId: snapshot.currentNodeId,
        worldEvents: snapshot.artifacts['world_state.events'],
        worldTools: tools.filter((t) => t.id === 'write_world_events'),
      }),
    ).toBe('completed');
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
    const context = (
      snapshot.artifacts.read_context as {
        context: import('@closure/shared-contracts').NativeReadContext;
      }
    ).context;
    writeFileSync(file, 'Actual external manuscript edit.');
    const afterEdit = await nativeDialoguePorts.readNativeReadContext!({
      source: 'ordinary',
      projectPath: root,
      sessionId: context.sessionId,
      originalRequestId: context.originalRequestId,
      episodeId: 'ep1',
      expectedContextSha256: context.contextSha256,
    });
    expect(afterEdit.status, JSON.stringify(afterEdit)).toBe('unavailable');
    expect(readFileSync(file, 'utf8')).toBe('Actual external manuscript edit.');
    expect(qualified.status, JSON.stringify(qualified)).toBe('current');
  },
  480_000,
);
it('summary writer requalifies after source await', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'summary-guard-'));
  roots.push(root);
  allowPath(root);
  const doc = createEmptyProjectDocument('Summary writer guard');
  doc.episode_outlines = [
    episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: 'Retained chapter' }),
  ];
  saveProject(root, doc);
  const { projectId } = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: root,
    path: root,
  });
  doc.meta.project_id = projectId;
  saveProject(root, doc);
  insertWorldSlice(
    projectId,
    { id: 'ep1:0', episodeId: 'ep1', storyTime: 0, title: 'Saved event' },
    [{ subjectId: 'clock', path: '/state', op: 'replace', value: 'repaired', axis: 'physical' }],
    [{ id: 'clock', type: 'item', name: 'Clock', firstSeenStoryTime: 0 }],
    'derived',
  );
  const rows = () => ({
    summary: getDb()
      .prepare('SELECT * FROM closure_chapter_summary WHERE project_id=?')
      .all(projectId),
    checkpoints: getDb()
      .prepare('SELECT * FROM closure_world_checkpoint WHERE project_id=?')
      .all(projectId),
  });
  expect(rows()).toEqual({ summary: [], checkpoints: [] });
  let qualifications = 0;
  let failure: unknown;
  try {
    await withWorkbenchWriteGuard(
      root,
      async () => {
        if (++qualifications === 2)
          throw new Error('Actual summary grant revoked after source await');
      },
      () => materializeChapterSummaryCore(projectId, root, 'ep1'),
    );
  } catch (error) {
    failure = error;
  }
  expect({
    qualifications,
    ...rows(),
    failure: failure instanceof Error ? failure.message : null,
  }).toEqual({
    qualifications: 2,
    summary: [],
    checkpoints: [],
    failure: 'Actual summary grant revoked after source await',
  });
});
