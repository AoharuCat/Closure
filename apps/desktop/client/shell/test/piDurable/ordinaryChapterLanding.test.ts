// Actual WorkflowRuntime/builtin/native SQLite/core producer/Git/files. Provider and
// chain assembly are bounded fixtures; no native App, provider or renderer is run.
import Database from 'better-sqlite3';
import git from 'isomorphic-git';
import fs from 'node:fs';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createEmptyProjectDocument, saveProject, loadProject } from '../../main/sync';
import {
  createWorkflowRuntime,
  registerBuiltinTools,
  setTaskSlotResolver,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { evictSession } from '../../../../agent/src/agent/session';
import { persistSession } from '../../../../agent/src/agent/persistence';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import type { ChainNodeDef } from '../../../../agent/src/contracts/run';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import type { NativeDialoguePorts, ModelRef } from '@closure/shared-contracts';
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
          pathMod.join(osMod.tmpdir(), 'ordinary-landing-registry-'),
        );
      return isolatedRegistry.dir;
    },
  };
});
const state = vi.hoisted(() => ({ ports: {} as NativeDialoguePorts, scenario: 'existing' }));
vi.mock('../../main/ipc/toolHandlers/chapterHandlers', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../main/ipc/toolHandlers/chapterHandlers')>();
  return {
    ...actual,
    chapterWriteHandler: async (...args: Parameters<typeof actual.chapterWriteHandler>) => {
      const result = await actual.chapterWriteHandler(...args);
      if (state.scenario === 'create-partial')
        throw new Error('Owned fault after real complete new file, before registration.');
      return result;
    },
  };
});
vi.mock('../../main/sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../main/sync')>();
  return {
    ...actual,
    prepareOnFieldEdited: (...args: Parameters<typeof actual.prepareOnFieldEdited>) => {
      const prepared = actual.prepareOnFieldEdited(...args);
      return {
        ...prepared,
        commit: () => {
          const result = prepared.commit();
          if (state.scenario === 'story-sync-partial')
            throw new Error('Owned failure after actual story-sync field write.');
          return result;
        },
      };
    },
    onFieldEdited: (...args: Parameters<typeof actual.onFieldEdited>) => {
      const result = actual.onFieldEdited(...args);
      if (state.scenario === 'story-sync-partial')
        throw new Error('Owned failure after actual story-sync field write.');
      return result;
    },
    acceptChapterCandidate: async (...args: Parameters<typeof actual.acceptChapterCandidate>) => {
      if (state.scenario !== 'partial') return actual.acceptChapterCandidate(...args);
      const hooks = args[6];
      args[6] = {
        ...hooks,
        afterWrite: async (segment) => {
          await hooks?.afterWrite?.(segment);
          throw new Error('Owned fault after actual first write and native progress commit.');
        },
      };
      return actual.acceptChapterCandidate(...args);
    },
  };
});
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>()),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_t, key) => state.ports[key as keyof NativeDialoguePorts] },
  ),
}));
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
vi.mock('../../../../agent/src/nodes/chapter-chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../agent/src/nodes/chapter-chain')>();
  const getLoops = () =>
    state.scenario === 'hands-off-plan'
      ? [{ from: 'brief-compiler-node', through: 'brief-reviewer-node', cap: 0 }]
      : [{ from: 'draft-writer-agent', through: 'route-agent', cap: 0 }];
  const mockCreateChapterChainNodes = (generate: GenerateFn): ChainNodeDef[] =>
    state.scenario === 'hands-off-plan'
      ? [
          {
            id: 'brief-compiler-node',
            node: {
              contract: null,
              run: async () => ({
                stateKey: 'chapter_brief_compiled',
                artifact: { goal: 'Owned planning question' },
              }),
            },
          },
          {
            id: 'brief-reviewer-node',
            checkpointStage: 'brief',
            node: {
              contract: null,
              run: async () => ({
                stateKey: 'plan_review',
                artifact: {
                  verdict: 'escalate',
                  summary: 'Current author must decide.',
                  findings: [],
                },
              }),
            },
          },
        ]
      : [
          {
            id: 'draft-writer-agent',
            checkpointStage: 'draft',
            node: {
              contract: null,
              run: async () => {
                const result = await generate(
                  [
                    {
                      id: 'owned',
                      role: 'user',
                      content: 'Bounded chapter prose.',
                      createdAt: Date.now(),
                    },
                  ],
                  'Owned chapter model.',
                  [],
                  new AbortController().signal,
                  {
                    taskType: 'writer-draft',
                    invocation: {
                      key: 'node:draft-writer-agent:draft-writer-agent:revision:0',
                      attempt: 1,
                    },
                  },
                );
                return {
                  stateKey: 'draft.initial',
                  artifact: {
                    title: '完整章节',
                    text: result.content,
                    wordCount: result.content?.length ?? 0,
                  },
                };
              },
            },
          },
          {
            id: 'route-agent',
            checkpointStage: 'final',
            node: {
              contract: null,
              run: async () => ({
                stateKey: 'route_decision',
                artifact: {
                  decision:
                    state.scenario === 'escalate' || state.scenario.startsWith('hands-off')
                      ? 'escalate_user'
                      : 'accept_as_truth',
                  reason: 'Owned bounded route.',
                },
              }),
            },
          },
          ...(state.scenario.startsWith('story-sync')
            ? [
                {
                  id: 'story-sync-agent',
                  node: {
                    contract: null,
                    run: async () => ({
                      stateKey: 'story.sync',
                      artifact: {
                        runId: 'owned-story-sync-output',
                        chapterId: 'one',
                        summary: 'Exact saved source-bound feedback.',
                        patches: Array.from(
                          { length: state.scenario === 'story-sync-over-cap' ? 9 : 1 },
                          () => ({
                            field: 'creative_brief',
                            action: 'merge',
                            fieldVersion: 0,
                            generatedBy: 'story-sync-agent',
                            data: { tone: 'Actual story-sync tone' },
                          }),
                        ),
                      },
                    }),
                  },
                },
              ]
            : []),
        ];
  return {
    ...actual,
    get CHAPTER_CHAIN_LOOPS() {
      return getLoops();
    },
    createChapterChainNodes: mockCreateChapterChainNodes,
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof actual.createStandardChapterChainNodes>
    ) => ({
      ...actual.createStandardChapterChainNodes(...args),
      chain: mockCreateChapterChainNodes(args[0]),
      loops: getLoops(),
    }),
  };
});
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { getDb, closeDb } from '@closure/storage-engine/db';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registry } from '../../../../agent/src/tool/registry';
import { handleToolExecute, listRegisteredTools } from '../../main/ipc/toolExecution';
const hosts: ClosureDialogueHost[] = [],
  aborts: AbortController[] = [],
  allowed: string[] = [];
afterEach(async () => {
  for (const root of allowed.splice(0)) revokePath(root);
  for (const abort of aborts.splice(0)) abort.abort();
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
  __clearGatewayServicesForTest();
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
const prose = '完整的新章节正文。角色作出明确选择，并抵达新的地点。';
it.each([
  'existing',
  'create',
  'external-before',
  'external-after',
  'wrong-tool',
  'wrong-target',
  'discussion',
  'legacy-auto',
  'readonly',
  'cancel',
  'partial',
  'escalate',
  'foreign-occurrence',
  'wrong-work',
  'missing-proof',
  'two-landings',
  'create-partial',
  'serialized-execution',
  'hands-off-accept',
  'hands-off-revise',
  'hands-off-plan',
  'hands-off-cancel',
  'hands-off-source',
  'hands-off-revoke',
  'story-sync-own',
  'story-sync-partial',
  'story-sync-no-scope',
  'story-sync-over-cap',
] as const)(
  'ordinary genuine scope lands %s with real source proof, registration and continuation',
  async (scenario) => {
    state.scenario = scenario;
    const creating = [
      'create',
      'create-partial',
      'discussion',
      'legacy-auto',
      'readonly',
      'serialized-execution',
    ].includes(scenario);
    const draftOnly = ['discussion', 'legacy-auto', 'readonly', 'serialized-execution'].includes(
      scenario,
    );
    const root = mkdtempSync(path.join(tmpdir(), 'ordinary-chapter-'));
    allowPath(root);
    allowed.push(root);
    const doc = createEmptyProjectDocument('Owned ordinary chapter');
    Object.assign(doc, {
      creative_brief: {
        rawRequirement: 'Owned chapter generation',
        genre: '都市奇幻',
        genre_tags: ['都市', '奇幻'],
        creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
      },
      world_setting: { premise: '灵气复苏的现代都市' },
      outline_v2: {
        central_conflict: '主角须在灵气复苏之夜抵达B城完成交接',
        main_goal: '突破封锁并抵达B城',
        phases: [{ id: 'p1', title: '第一幕', goal: '启程前往B城' }],
      },
      asset_cards: [
        withPreWriteReadyProtagonist({
          id: 'lead',
          type: 'character',
          name: '主角',
          tier: 'core',
          summary: '沉着果断的调查者',
          narrative: { storyFunction: 'protagonist' },
          desireAndBottomline: { coreDesire: '抵达B城查明真相' },
          personality: { coreTraits: ['冷静'] },
        }),
      ],
      scene_graph: {
        nodes: [
          { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
        ],
        edges: [],
        lines: [{ id: 'l1', name: '主线', topology_role: 'converging' }],
      },
      episode_outlines: [
        { id: 'ep1', index: 0, title: '开篇', core_event: '主角做出抉择并启程抵达B城' },
      ],
    });
    mkdirSync(path.join(root, 'settings'), { recursive: true });
    writeFileSync(
      path.join(root, 'settings/writing-rules.json'),
      JSON.stringify(PRE_WRITE_READY_WRITING_RULES),
    );
    writeFileSync(path.join(root, PRE_WRITE_STYLE_MARKDOWN_PATH), PRE_WRITE_READY_STYLE_MARKDOWN);
    mkdirSync(path.join(root, 'chapters'));
    const file = path.join(root, 'chapters', !creating ? 'one.md' : '第01章.md');
    if (!creating) {
      doc.novel = {
        chapters: [
          {
            id: 'one',
            title: '原章',
            sort_order: 0,
            status: 'draft',
            sections: [{ id: 'one-s', sort_order: 0, content_file: 'chapters/one.md' }],
          },
        ],
        story_decisions: [],
      };
      writeFileSync(file, '原有作者正文。');
    }
    saveProject(root, doc);
    writeFileSync(
      path.join(root, 'author-notes.txt'),
      'Saved author changes must survive both checkpoints.',
    );
    ensureProject({
      name: 'Owned ordinary chapter',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    const identity = resolveProjectWorkIdentity(root);
    if (!identity.ok) throw new Error(identity.errorKind);
    _setAuthorProfilePathForTest(path.join(root, 'owned-author.md'));
    registerBuiltinTools();
    expect(registry.get('accept_chapter_candidate')).toBeUndefined();
    expect(listRegisteredTools()).not.toContain('accept_chapter_candidate');
    setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    let requests = 0,
      childCalls = 0,
      directorCalls = 0,
      published = false,
      scopeAsked = false;
    const results: Array<{ id: string; metadata?: Record<string, unknown>; output: string }> = [];
    const { planAutoCreateChapter } = await import('@closure/shared-contracts');
    const plan = planAutoCreateChapter({
      episodeId: 'ep1',
      episodeOutlines: doc.episode_outlines,
      novelChapters: doc.novel?.chapters,
    });
    const chapterId = !creating ? 'one' : plan!.stem;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        if (
          call.payload.request.messages.some(
            (m) => m.role === 'user' && m.content === 'Bounded chapter prose.',
          )
        ) {
          childCalls++;
          return {
            model: 'bounded',
            text: scenario === 'two-landings' && childCalls === 2 ? prose + '第二轮落盘。' : prose,
            finishReason: 'stop',
            usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
          };
        }
        if (
          !call.payload.request.messages.some(
            (m) =>
              m.role === 'user' &&
              typeof m.content === 'string' &&
              m.content.includes('Write and land exactly this chapter after asking me.'),
          )
        ) {
          directorCalls++;
          return {
            model: 'bounded',
            text: '{}',
            finishReason: 'stop',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          };
        }
        if (!scopeAsked) {
          scopeAsked = true;
          return {
            model: 'bounded',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            text: 'Confirm reading scope.',
            finishReason: 'tool_use',
            toolCalls: [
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
                        hBoundary: creating ? 'whole-book-author-plan' : 'target-chapter',
                        pov: 'author',
                        storyTime: 0,
                      },
                    },
                  ],
                }),
              },
            ],
          };
        }
        requests++;
        if (!draftOnly && requests === 1)
          return {
            model: 'bounded',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            text: 'Ask exact scope.',
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'question',
                name: 'workbench_request_execution',
                arguments: JSON.stringify({
                  id: 'chapter-question',
                  text: 'May I create/write and accept exactly this chapter?',
                  expectedRevision: 0,
                  scope: {
                    taskId: 'ignored-model-origin',
                    goal: 'Land exact complete chapter',
                    targets: [
                      {
                        domain: 'chapter',
                        id: scenario === 'wrong-target' ? 'foreign' : chapterId,
                      },
                      ...(scenario.startsWith('story-sync') && scenario !== 'story-sync-no-scope'
                        ? [{ domain: 'field', id: 'creative_brief' }]
                        : []),
                    ],
                    toolIds:
                      scenario === 'wrong-tool'
                        ? ['write_chapter']
                        : [
                            'accept_chapter_candidate',
                            ...(creating ? ['chapter_write'] : []),
                            ...(scenario.startsWith('story-sync') &&
                            scenario !== 'story-sync-no-scope'
                              ? ['story_sync_apply']
                              : []),
                          ],
                    termination: { kind: 'task', taskId: 'ignored-model-origin' },
                  },
                }),
              },
            ],
          };
        if (requests === (draftOnly ? 1 : 2) || (scenario === 'two-landings' && requests === 3))
          return {
            model: 'bounded',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            text: 'Use ordinary chapter builtin.',
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'write',
                name: 'write_chapter',
                arguments: JSON.stringify({
                  episodeId: 'ep1',
                  ...(!creating ? { chapterId: 'one' } : {}),
                  chapterBrief: { goal: '主角抵达 B 城', tone: '紧张' },
                }),
              },
            ],
          };
        return {
          model: 'bounded',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          text: 'Next guarded provider after real landing.',
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'finish',
              name: 'present_result',
              arguments: JSON.stringify({
                summary: 'Next guarded provider after real landing.',
                awaiting_intent_confirmation: false,
              }),
            },
          ],
        };
      },
    });
    gateway.setModelHardLimits('owned', 'bounded', {
      version: 1,
      provenance: 'ordinary-chapter-fixture',
      contextWindow: 100000,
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
    state.ports = {
      ...host.ports,
      ...(scenario === 'missing-proof'
        ? {
            readNativeOperationSourceRevisions: async (input) => {
              const revisions = {
                ...(await host.ports.readNativeOperationSourceRevisions!(input)),
              };
              delete revisions.native_chapter_source_basis;
              return revisions;
            },
          }
        : {}),
      createNativeChapterSourceValidator: (input) =>
        createNativeChapterSourceValidator({
          ...input,
          readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
          readReceipts: host.ports.readNativeOperationSourceReceipts!,
        }),
    };
    const runtime = createWorkflowRuntime({
      nativeDialogue: {
        ...state.ports,
        captureNativeAuthorOperation: (input) => {
          const token = captureNativeAuthorOperation(input, { planId: 'owned-plan' }, () => ({
            ceilingTokens: 1000000,
          }));
          if (token) captureNativeOrdinarySource(token, input.projectPath);
          return token;
        },
      },
      generate: async () => {
        throw new Error('second model executor forbidden');
      },
    });
    const session = runtime.createSession({
      agentName: 'owned-author',
      projectPath: root,
      mode:
        scenario === 'legacy-auto'
          ? 'auto'
          : ['readonly', 'readonly-granted'].includes(scenario)
            ? 'readonly'
            : scenario === 'serialized-execution'
              ? 'execution'
              : 'discussion',
    });
    const chainCalls = vi.spyOn(runtime, 'runChapterChain');
    if (scenario.startsWith('hands-off')) {
      expect(
        runtime.setSessionParticipationGear(session.id, 'hands_off', { trustAdjudication: true }),
      ).toBe(true);
      const current = runtime.getSession(session.id)!;
      persistSession(current);
      evictSession(session.id);
      const restored = runtime.getSession(session.id, root)!;
      expect(restored).not.toBe(current);
      expect(restored).toMatchObject({ participationGear: 'hands_off', trustAdjudication: true });
      const explicit = runtime.runAgentWithExplicitSystem.bind(runtime);
      vi.spyOn(runtime, 'runAgentWithExplicitSystem').mockImplementation(
        (parent, role, vars, options) =>
          role === 'adjudicator-agent'
            ? Promise.resolve({
                content: JSON.stringify({
                  analysis: 'A valid advisory recommendation, not the author answer.',
                  recommendation: scenario === 'hands-off-revise' ? 'revise' : 'accept',
                  recommendationReason: 'Advisory only.',
                  options: [
                    { label: 'Discuss', reason: 'Author decides.' },
                    { label: 'Keep draft', reason: 'No formal effect.' },
                  ],
                }),
              })
            : explicit(parent, role, vars, options),
      );
    }
    setExecuteToolFn(async (id, params, ctx) => {
      if (id === 'accept_chapter_candidate' && scenario === 'external-before')
        writeFileSync(file, 'External edit before native sink.');
      if (id === 'accept_chapter_candidate' && scenario === 'cancel')
        abort.abort(new Error('Owned cancel before sink.'));
      const actualCtx =
        id === 'accept_chapter_candidate' && scenario === 'foreign-occurrence'
          ? {
              ...ctx,
              nativeTurnReference: {
                ...ctx.nativeTurnReference!,
                toolOccurrence: {
                  ...ctx.nativeTurnReference!.toolOccurrence!,
                  sourceMessageId: 'pi@999999',
                },
              },
            }
          : id === 'accept_chapter_candidate' && scenario === 'wrong-work'
            ? { ...ctx, projectDir: path.join(root, 'foreign') }
            : ctx;
      const result = await handleToolExecute({
        toolId: id,
        params: params as Record<string, unknown>,
        ...actualCtx,
      });
      results.push({ id, ...result });
      if (id === 'accept_chapter_candidate' && scenario === 'external-after')
        writeFileSync(file, 'External edit after own native landing.');
      if (id === 'workbench_request_execution') published = true;
      return result;
    });
    const abort = new AbortController();
    aborts.push(abort);
    let done = false,
      failure: unknown;
    const run = runtime.streamMessage({
      sessionId: session.id,
      content: 'Write and land exactly this chapter after asking me.',
      runPlan: { planId: 'owned-plan' },
      abortSignal: abort.signal,
      sendEvent: () => undefined,
    });
    void run.then(
      () => {
        done = true;
      },
      (e) => {
        failure = e;
      },
    );
    await vi.waitFor(
      () => {
        if (failure || done)
          throw new Error(JSON.stringify({ failure: String(failure), done, requests, results }));
        expect(runtime.listPendingQuestions(session.id).some((q) => q.readContextQuestion)).toBe(
          true,
        );
      },
      { timeout: 5000 },
    );
    const rcQuestion = runtime.listPendingQuestions(session.id).find((q) => q.readContextQuestion)!;
    const rcAnswer = {
      kind: 'candidate' as const,
      index: 0,
      text: rcQuestion.candidates![0].headline,
    };
    await host.ports.answerNativeReadContextQuestion!({
      projectPath: root,
      sessionId: session.id,
      ref: rcQuestion.readContextQuestion!,
      answer: rcAnswer,
    });
    runtime.resolveQuestion(session.id, rcQuestion.questionId, rcAnswer);
    if (!draftOnly) {
      await vi.waitFor(
        () => {
          if (failure || (done && !published))
            throw new Error(JSON.stringify({ failure: String(failure), done, requests, results }));
          expect(published).toBe(true);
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
        id: 'owned-chapter-answer',
        questionId: 'chapter-question',
        text: 'Yes, exact scope.',
        allow: true,
        scope: authority!.question!.proposedScope,
        expectedRevision: authority!.revision,
      });
      await runtime.refreshWorkbenchAuthority(session.id);
      runtime.resolveQuestion(session.id, 'workbench-execution:chapter-question', {
        kind: 'candidate',
        index: 0,
        text: 'Yes, exact scope.',
      });
    }
    if (scenario === 'escalate' || scenario.startsWith('hands-off')) {
      await vi.waitFor(
        () =>
          expect(
            runtime
              .listPendingQuestions(session.id)
              .some((q) => q.questionId.startsWith('chapter-content:')),
          ).toBe(true),
        { timeout: 60000 },
      );
      const question = runtime
        .listPendingQuestions(session.id)
        .find((q) => q.questionId.startsWith('chapter-content:'))!;
      expect(readFileSync(file, 'utf8')).toBe('原有作者正文。');
      expect(chainCalls).toHaveBeenCalledTimes(1);
      expect(results.some((r) => r.id === 'accept_chapter_candidate')).toBe(false);
      expect(() =>
        runtime.resolveQuestion('foreign-session', question.questionId, {
          kind: 'candidate',
          index: 0,
          text: 'Accept',
        }),
      ).toThrow('not found');
      expect(
        runtime.listPendingQuestions(session.id).some((q) => q.questionId === question.questionId),
      ).toBe(true);
      if (scenario === 'hands-off-cancel')
        abort.abort(new Error('Actual current author cancels content question.'));
      else {
        if (scenario === 'hands-off-source')
          writeFileSync(
            file,
            'External source changed while current author considered the question.',
          );
        if (scenario === 'hands-off-revoke') {
          const authority = await host.ports.readNativeWorkbench!({
            projectPath: root,
            sessionId: session.id,
          });
          await host.ports.revokeNativeWorkbenchExecution!({
            projectPath: root,
            sessionId: session.id,
            expectedRevision: authority!.revision,
          });
          await runtime.refreshWorkbenchAuthority(session.id);
        }
        runtime.resolveQuestion(session.id, question.questionId, {
          kind: 'candidate',
          index: 0,
          text: '保留草稿，先讨论问题',
        });
      }
    }
    await run.catch((error) => {
      failure = error;
    });
    const message = runtime
      .getSession(session.id)!
      .messages.flatMap((m) => m.toolResults ?? [])
      .find((m) => m.toolName === 'write_chapter');
    if (['wrong-tool', 'wrong-target'].includes(scenario)) {
      expect(childCalls).toBe(0);
      expect(results.some((r) => r.id === 'accept_chapter_candidate')).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe('原有作者正文。');
      expect(message?.metadata?.type).toBe('workbench-chapter-refused');
      return;
    }
    if (scenario === 'serialized-execution') {
      // e06f89bd5 (2-tier Git-backed permissions): explicit `mode: 'execution'` provisions
      // persistent session-level execution authority via setNativeWorkbenchMode and lands directly.
      expect(childCalls).toBe(1);
      expect(results.some((r) => r.id === 'accept_chapter_candidate')).toBe(true);
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, 'utf8')).toContain(prose);
      expect(message?.metadata?.type).toBe('workbench-chapter-landed');
      return;
    }
    if (draftOnly) {
      expect(childCalls).toBe(1);
      expect(results.some((r) => r.id === 'accept_chapter_candidate')).toBe(false);
      expect(existsSync(file)).toBe(false);
      expect(loadProject(root)?.novel?.chapters ?? []).toEqual([]);
      expect(runtime.getChainSnapshot(session.id)?.artifacts['draft.initial']).toMatchObject({
        text: prose,
      });
      expect(message?.metadata?.type).toBe('workbench-chapter-draft');
      expect(message?.output).not.toContain('审阅卡');
      return;
    }
    if (scenario.startsWith('story-sync')) {
      const stage = message?.metadata?.storySyncStage as
        | { state: string; result?: { metadata?: Record<string, unknown> } }
        | undefined;
      expect(message?.metadata?.storySyncDraftDescriptions).toHaveLength(
        scenario === 'story-sync-over-cap' ? 9 : 1,
      );
      if (scenario === 'story-sync-partial') {
        expect(stage).toMatchObject({
          state: 'unknown',
          stage: 'story-sync',
          runId: 'owned-story-sync-output',
        });
        expect(loadProject(root)!.creative_brief?.tone).toBe('Actual story-sync tone');
        expect(readFileSync(file, 'utf8')).toContain(prose);
        expect(requests).toBe(2);
        expect(message?.output ?? '').not.toContain('本章反哺未落地');
        expect(message?.output ?? '').not.toContain('可重跑本章');
        const database = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        let operation: Parameters<
          NonNullable<NativeDialoguePorts['readNativeOperationSourceReceipts']>
        >[0]['operation'];
        try {
          const row = database
            .prepare(
              "SELECT status,authority_json FROM closure_pi_occurrences WHERE tool_id='story_sync_apply'",
            )
            .get() as { status: string; authority_json: string };
          expect(row.status).toBe('unknown');
          operation = JSON.parse(
            JSON.parse(row.authority_json).revisions['closure.native-tool-producer'],
          ).operation;
        } finally {
          database.close();
        }
        await host.close();
        const reopened = await openClosureDialogueHost({
          projectPath: root,
          gateway,
          workbenchSources: sourceLifecycleReadPort,
          resolveWorkbenchIdentity: () => identity.identity,
          runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
        });
        hosts.push(reopened);
        await expect(
          reopened.ports.readNativeOperationSourceReceipts!({ operation: operation! }),
        ).rejects.toThrow('unsettled');
        expect(results.filter((result) => result.id === 'story_sync_apply')).toHaveLength(1);
        expect(requests).toBe(2);
        return;
      }
      expect(
        stage?.state,
        JSON.stringify({ stage, message, results, failure: String(failure) }),
      ).toBe(scenario === 'story-sync-own' ? 'confirmed' : 'draft');
      expect(loadProject(root)!.creative_brief?.tone).toBe(
        scenario === 'story-sync-own' ? 'Actual story-sync tone' : undefined,
      );
      expect(readFileSync(file, 'utf8')).toContain(prose);
      expect(requests).toBe(3);
      expect(results.some((result) => result.id === 'story_sync_apply')).toBe(
        scenario === 'story-sync-own',
      );
      return;
    }
    if (scenario.startsWith('hands-off')) {
      expect(chainCalls).toHaveBeenCalledTimes(1);
      expect(results.some((r) => r.id === 'accept_chapter_candidate')).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(
        scenario === 'hands-off-source'
          ? 'External source changed while current author considered the question.'
          : '原有作者正文。',
      );
      if (scenario !== 'hands-off-plan')
        expect(runtime.getChainSnapshot(session.id)?.artifacts['draft.initial']).toMatchObject({
          text: prose,
        });
      if (!['hands-off-cancel', 'hands-off-source'].includes(scenario)) {
        expect(message?.metadata?.type).toBe('workbench-chapter-draft');
        expect(message?.metadata?.authorContentDecision).toMatchObject({
          kind: 'candidate',
          index: 0,
        });
      }
      if (['hands-off-cancel', 'hands-off-source'].includes(scenario)) expect(requests).toBe(2);
      expect(message?.output ?? '').not.toContain('【全自动采信】');
      return;
    }
    if (scenario === 'escalate' || scenario.startsWith('hands-off')) {
      expect(results.some((r) => r.id === 'accept_chapter_candidate')).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe('原有作者正文。');
      expect(message?.metadata?.type).toBe('workbench-chapter-draft');
      expect(message?.metadata?.authorContentDecision).toMatchObject({
        kind: 'candidate',
        index: 0,
      });
      return;
    }
    if (['foreign-occurrence', 'wrong-work', 'missing-proof'].includes(scenario)) {
      expect(requests).toBe(3);
      expect(readFileSync(file, 'utf8')).toBe('原有作者正文。');
      expect(message?.metadata?.type).toBe('workbench-chapter-recovery');
      expect(message?.metadata?.applied).toBeUndefined();
      return;
    }
    if (
      ['external-before', 'external-after', 'cancel', 'partial', 'create-partial'].includes(
        scenario,
      )
    ) {
      expect(requests).toBe(2);
      expect(childCalls).toBe(1);
      expect(runtime.getChainSnapshot(session.id)?.artifacts['draft.initial']).toMatchObject({
        text: prose,
      });
      if (scenario === 'external-before') {
        expect(readFileSync(file, 'utf8')).toBe('External edit before native sink.');
        expect(message?.metadata?.type).toBe('workbench-chapter-recovery');
      }
      if (scenario === 'external-after') {
        expect(readFileSync(file, 'utf8')).toBe('External edit after own native landing.');
        expect(results.find((r) => r.id === 'accept_chapter_candidate')?.metadata?.applied).toBe(
          true,
        );
      }
      if (scenario === 'cancel') expect(readFileSync(file, 'utf8')).toBe('原有作者正文。');
      if (scenario === 'create-partial') {
        expect(readFileSync(file, 'utf8')).toContain(prose);
        expect(loadProject(root)?.novel?.chapters ?? []).toEqual([]);
        expect(message?.metadata?.type).toBe('workbench-chapter-recovery');
      }
      if (scenario === 'partial') {
        expect(readFileSync(file, 'utf8')).toContain(prose);
        expect(message?.metadata?.type).toBe('workbench-chapter-recovery');
        expect(message?.metadata?.effectStatus).toBe('unverified');
      }
      if (scenario === 'partial' || scenario === 'create-partial') {
        const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        let operation: Parameters<
          NonNullable<NativeDialoguePorts['readNativeOperationSourceReceipts']>
        >[0]['operation'];
        try {
          const row = db
            .prepare(
              "SELECT status,evidence_json,authority_json,result_json FROM closure_pi_occurrences WHERE tool_id='accept_chapter_candidate'",
            )
            .get() as {
            status: string;
            evidence_json: string;
            authority_json: string;
            result_json: string;
          };
          expect(row.status).toBe('unknown');
          expect(JSON.parse(row.evidence_json).kind).toBe('native-chapter-source-mutation');
          const producer = JSON.parse(
            JSON.parse(row.authority_json).revisions['closure.native-tool-producer'],
          );
          operation = producer.operation;
          expect(producer.params.candidate.content).toContain(prose);
          expect(
            JSON.parse(row.result_json).metadata.nativeChapterPartialTransitions.length,
          ).toBeGreaterThan(0);
        } finally {
          db.close();
        }
        await host.close();
        const reopened = await openClosureDialogueHost({
          projectPath: root,
          gateway,
          workbenchSources: sourceLifecycleReadPort,
          resolveWorkbenchIdentity: () => identity.identity,
          runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
        });
        hosts.push(reopened);
        await expect(
          reopened.ports.readNativeOperationSourceReceipts!({ operation: operation! }),
        ).rejects.toThrow();
        expect(requests).toBe(2);
        expect(readFileSync(file, 'utf8')).toContain(prose);
      }
      return;
    }
    if (failure)
      throw new Error(
        JSON.stringify({
          failure: String(failure),
          results,
          tools: runtime.getSession(session.id)?.messages.flatMap((m) => m.toolResults ?? []),
        }),
      );
    if (!message || !results.some((r) => r.id === 'accept_chapter_candidate'))
      throw new Error(
        JSON.stringify({
          requests,
          childCalls,
          results,
          tools: runtime.getSession(session.id)?.messages.flatMap((m) => m.toolResults ?? []),
          snapshot: runtime.getChainSnapshot(session.id),
        }),
      );
    expect(message.metadata?.type).toBe('workbench-chapter-landed');
    expect(message.metadata?.applied).toBe(true);
    expect(directorCalls).toBeGreaterThan(0);
    expect(childCalls).toBe(scenario === 'two-landings' ? 2 : 1);
    expect(requests).toBe(scenario === 'two-landings' ? 4 : 3);
    const chapter = loadProject(root)!.novel!.chapters.find((c) => c.id === chapterId)!;
    expect(chapter).toBeDefined();
    const saved = readFileSync(path.join(root, chapter.sections[0].content_file), 'utf8');
    expect(saved).toContain(prose);
    expect(readFileSync(path.join(root, 'author-notes.txt'), 'utf8')).toBe(
      'Saved author changes must survive both checkpoints.',
    );
    expect(existsSync(path.join(root, '.git'))).toBe(true);
    const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const rows = db
        .prepare('SELECT record_json FROM closure_pi_workbench_checkpoints')
        .all() as Array<{ record_json: string }>;
      expect(rows).toHaveLength(1);
      const checkpoint = JSON.parse(rows[0].record_json);
      expect(checkpoint.status).toBe('completed');
      expect(checkpoint.preOid).toMatch(/^[a-f0-9]{40}$/);
      expect(checkpoint.postOid).toMatch(/^[a-f0-9]{40}$/);
      const before = await git.readBlob({
        fs,
        dir: root,
        oid: checkpoint.preOid,
        filepath: 'author-notes.txt',
      });
      expect(Buffer.from(before.blob).toString()).toBe(
        'Saved author changes must survive both checkpoints.',
      );
      const after = await git.readBlob({
        fs,
        dir: root,
        oid: checkpoint.postOid,
        filepath: chapter.sections[0].content_file,
      });
      expect(Buffer.from(after.blob).toString()).toContain(prose);
    } finally {
      db.close();
    }
    const landed = results.filter((r) => r.id === 'accept_chapter_candidate').at(-1)!;
    const observed = getDb()
      .prepare(
        "SELECT domain,source_id FROM closure_source_observation WHERE work_id=? AND channel='tool-write'",
      )
      .all(doc.meta.id) as Array<{ domain: string; source_id: string }>;
    expect(observed).toContainEqual({ domain: 'chapter-file', source_id: chapterId });
    expect(observed).toContainEqual({ domain: 'project-document', source_id: 'project.yaml' });
    const evidence = landed.metadata!.nativeLeafDisposition as {
      evidence: {
        operation: Parameters<
          NonNullable<NativeDialoguePorts['readNativeOperationSourceReceipts']>
        >[0]['operation'];
      };
    };
    const receipts = await host.ports.readNativeOperationSourceReceipts!({
      operation: evidence.evidence.operation,
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0].toolId).toBe('accept_chapter_candidate');
    const cold = await createNativeChapterSourceValidator({
      projectPath: root,
      operation: evidence.evidence.operation,
      readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
      readReceipts: host.ports.readNativeOperationSourceReceipts!,
    });
    await expect(cold.validateSource()).resolves.toBeUndefined();
    if (scenario === 'two-landings') {
      const first = results.find((r) => r.id === 'accept_chapter_candidate')!.metadata!
        .nativeLeafDisposition as typeof evidence;
      const old = await createNativeChapterSourceValidator({
        projectPath: root,
        operation: first.evidence.operation,
        readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
        readReceipts: host.ports.readNativeOperationSourceReceipts!,
      });
      await expect(old.validateSource()).rejects.toThrow(/drift/);
    }
    await expect(
      handleToolExecute({
        toolId: 'accept_chapter_candidate',
        params: {
          chapterId,
          runId: runtime.getChainSnapshot(session.id)!.runId,
          candidate: { content: prose },
        },
        projectDir: root,
        sessionId: session.id,
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow('ordinary-occurrence-required');
    expect(readFileSync(path.join(root, chapter.sections[0].content_file), 'utf8')).toBe(saved);
  },
  360_000,
);
it('genuine native grant does not widen a real frozen readonly Director cap', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'chapter-readonly-cap-'));
  saveProject(root, createEmptyProjectDocument('Owned frozen readonly'));
  allowPath(root);
  allowed.push(root);
  setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
  const ref = { keyId: 'owned', modelId: 'bounded' };
  const question = {
    id: 'workbench_request_execution',
    description: 'Native author question',
    parametersJson: { type: 'object' },
  };
  const chapter = {
    id: 'write_chapter',
    description: 'Actual ordinary occurrence',
    parametersJson: { type: 'object' },
  };
  const capture = captureNativeAuthorOperation(
    {
      projectPath: root,
      permissionMode: 'readonly',
      tools: [question, chapter],
      roleToolCandidates: { director: [] },
    },
    { planId: 'readonly-plan' },
    () => ({ ceilingTokens: 100000 }),
  );
  let rootCalls = 0,
    childCalls = 0;
  let childResult: unknown;
  let publish!: () => void, answer!: () => void;
  const published = new Promise<void>((r) => {
    publish = r;
  });
  const answered = new Promise<void>((r) => {
    answer = r;
  });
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
          (m) => typeof m.content === 'string' && m.content === 'Owned readonly Director.',
        )
      ) {
        childCalls++;
        return response('{}');
      }
      rootCalls++;
      return rootCalls === 1
        ? {
            ...response('Ask.'),
            finishReason: 'tool_use',
            toolCalls: [{ id: 'q', name: question.id, arguments: '{}' }],
          }
        : rootCalls === 2
          ? {
              ...response('Admitted ordinary tool.'),
              finishReason: 'tool_use',
              toolCalls: [{ id: 'chapter', name: chapter.id, arguments: '{}' }],
            }
          : response('Readonly source preserved.');
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'readonly-native-cap',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
  });
  hosts.push(host);
  const abort = new AbortController();
  aborts.push(abort);
  const original = {
    projectPath: root,
    sessionId: 'owned-readonly-parent',
    originalRequestId: 'owned-readonly-original',
  };
  const run = host.ports.runNativeTurn(
    {
      projectPath: root,
      sessionId: original.sessionId,
      requestId: original.originalRequestId,
      userContent: 'Native actual readonly source.',
      permissionMode: 'readonly',
      modelRef: ref,
      tools: [question, chapter],
      operationCapture: capture,
      runPlan: { planId: 'readonly-plan' },
      maxRounds: 4,
      abort: abort.signal,
      onEvent: () => undefined,
    },
    async (call) => {
      if (call.toolName === question.id) {
        await host.ports.requestNativeWorkbenchExecution!({
          projectPath: root,
          sessionId: original.sessionId,
          id: 'readonly-cap-question',
          text: 'Grant exact chapter task scope?',
          expectedRevision: 0,
          scope: {
            taskId: original.originalRequestId,
            goal: 'Exact chapter only',
            targets: [{ domain: 'chapter', id: 'one' }],
            toolIds: ['accept_chapter_candidate'],
            termination: { kind: 'task', taskId: original.originalRequestId },
          },
        });
        publish();
        await answered;
        return { output: 'Genuine native scope grant recorded.' };
      }
      const occurrence = {
        kind: 'live-tool' as const,
        sourceMessageId: call.sourceMessageId,
        callIndex: call.callIndex,
        callId: call.callId,
        toolName: call.toolName,
      };
      childResult = await host.ports.runNativeChild(
        {
          projectPath: root,
          childSessionId: 'owned-readonly-director',
          parentSessionId: original.sessionId,
          requestId: 'owned-readonly-director-request',
          role: 'director',
          systemPrompt: 'Owned readonly Director',
          taskPrompt: 'Owned readonly Director.',
          permissionMode: 'execution',
          tools: [],
          toolCandidates: [],
          maxRounds: 1,
          abort: abort.signal,
          operation: {
            ref: original,
            role: 'director',
            source: 'chapter-chain',
            invocationKey: `chapter:${original.sessionId}:leaf:${call.sourceMessageId}:${call.callIndex}:${call.callId}`,
            attempt: 1,
            localRoot: true,
            toolOccurrence: occurrence,
          },
        },
        async () => {
          throw new Error('readonly Director tools forbidden');
        },
      );
      return { output: JSON.stringify(childResult) };
    },
  );
  void run.catch(() => undefined);
  await Promise.race([
    published,
    run.then((result) => {
      throw new Error(JSON.stringify(result));
    }),
  ]);
  const authority = await host.ports.readNativeWorkbench!({
    projectPath: root,
    sessionId: original.sessionId,
  });
  await host.ports.answerNativeWorkbenchExecution!({
    projectPath: root,
    sessionId: original.sessionId,
    id: 'readonly-cap-answer',
    questionId: 'readonly-cap-question',
    text: 'Yes, exactly that chapter.',
    allow: true,
    scope: authority!.question!.proposedScope,
    expectedRevision: authority!.revision,
  });
  answer();
  await run;
  expect(childResult).toEqual({ status: 'error', error: 'native-child-role-permission-exceeded' });
  expect(childCalls).toBe(0);
  expect(existsSync(path.join(root, 'chapters/one.md'))).toBe(false);
}, 30_000);
