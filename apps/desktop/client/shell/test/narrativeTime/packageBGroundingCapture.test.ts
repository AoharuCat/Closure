// Existing fixture supplies only platform/model transport doubles. All original
// author, native publication, receipt, checkpoint and filesystem readers are real.
import {
  nativeAxisFixtureState,
  disposeNativeAxisCompletionFixtures,
} from '../fixtures/nativeAxisCompletionFixture';
import {
  withPackageBCaptureRead,
  packageBReadFixture,
} from '../fixtures/packageBCaptureReadFixture';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import type { NativeDialoguePorts, RunChapterChainSummary } from '@closure/shared-contracts';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  PRE_WRITE_READY_STYLE_MARKDOWN,
  PRE_WRITE_STYLE_MARKDOWN_PATH,
  buildPreWriteReadyWritingRules,
  withPreWriteReadyProtagonist,
} from '../piDurable/preWriteReadyFixture';
const state = vi.hoisted(() => ({
  runtime: undefined as
    | ReturnType<typeof import('@closure/desktop-agent')['createWorkflowRuntime']>
    | undefined,
}));
vi.mock('@closure/desktop-agent', async (original) => {
  const module = await original<typeof import('@closure/desktop-agent')>();
  return {
    ...module,
    createWorkflowRuntime: (...args: Parameters<typeof module.createWorkflowRuntime>) =>
      state.runtime ?? module.createWorkflowRuntime(...args),
  };
});
vi.mock('../../main/ipc/gitIpc', () => ({
  isGitRepo: async () => true,
  initRepo: async () => {},
  statusCount: async () => 1,
  createNode: async () => ({ oid: '1'.repeat(40) }),
}));
vi.mock('../../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: () => {} }));
vi.mock('../../main/ipc/modelGatewayIpc', async (original) => {
  const actual = await original<typeof import('../../main/ipc/modelGatewayIpc')>();
  const { createSyntheticTextModelConfig } = await import('../piDurable/preWriteReadyFixture');
  return {
    ...actual,
    readModelConfigFromDisk: () => createSyntheticTextModelConfig(),
    resolveModel: () => ({
      keyId: 'owned',
      modelId: 'bounded',
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'TEST offline',
      capability: 'text',
    }),
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    handleGenerateText: () => {
      throw new Error('TEST external provider forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('TEST external provider forbidden');
    },
  };
});
vi.mock('../../main/fs/projectWatcher', () => ({
  watchProject: vi.fn(),
  unwatchProject: vi.fn(),
  registerSelfWrite: vi.fn(),
}));
vi.mock('../../main/db/assetCardsWatcher', () => ({
  startAssetCardsWatcher: vi.fn(),
  stopAssetCardsWatcher: vi.fn(),
}));
vi.mock('../../main/db/settingMdWatcher', () => ({
  startSettingMdWatcher: vi.fn(),
  stopSettingMdWatcher: vi.fn(),
}));
vi.mock('../../main/db/chapterChunkWatcher', () => ({
  startChapterChunkWatcher: vi.fn(),
  stopChapterChunkWatcher: vi.fn(),
}));
vi.mock('../../main/db/materialWatcher', () => ({
  startProjectMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../../main/db/materialIndexer', () => ({ backfillProjectMaterials: async () => [] }));
vi.mock('../../main/db/assetCardsIndexer', () => ({
  reindexAssetCards: async () => ({ reindexed: 0 }),
}));
vi.mock('../../main/db/settingMdIndexer', () => ({
  reindexAllSettingMd: async () => ({}),
  reindexSettingMd: async () => true,
}));
vi.mock('../../main/db/chapterChunkIndexer', async (original) => ({
  ...(await original<typeof import('../../main/db/chapterChunkIndexer')>()),
  rebuildChapterChunks: async () => ({}),
}));
vi.mock('../../main/ipc/projectFileIpc', () => ({ registerProjectFileIpc: () => {} }));
vi.mock('../../main/ipc/projectMetaIpc', () => ({ registerProjectMetaIpc: () => {} }));
vi.mock('../../main/ipc/projectLifecycle', () => ({
  registerProjectLifecycleTeardownHook: vi.fn(() => () => {}),
  deleteProject: vi.fn(),
  duplicateProject: vi.fn(),
  renameProject: vi.fn(),
}));
vi.mock('../../main/ipc/backupScheduler', () => ({
  noteProjectOpened: () => {},
  flushAllPendingForClose: async () => {},
}));
vi.mock('../../main/ipc/toolNotify', () => ({
  notifyUI: () => {},
  notifyProjectQuarantined: () => {},
  registerShadowWorkspaceNotifyChecker: () => {},
}));
vi.mock('../../../../agent/src/nodes/chapter-chain', async (original) => {
  const module = await original<typeof import('../../../../agent/src/nodes/chapter-chain')>();
  const loops = [{ from: 'draft-writer-agent', through: 'route-agent', cap: 0 }] as const;
  const mockCreateChapterChainNodes = (
    ...args: Parameters<typeof module.createChapterChainNodes>
  ): import('../../../../agent/src/contracts/run').ChainNodeDef[] => [
    {
      id: 'draft-writer-agent',
      checkpointStage: 'draft',
      node: {
        contract: null,
        run: async () => {
          const result = await args[0](
            [
              {
                id: 'TEST',
                role: 'user',
                content: 'TEST bounded manual writer.',
                createdAt: Date.now(),
              },
            ],
            'TEST writer.',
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
            artifact: { text: result.content, wordCount: result.content?.length ?? 0 },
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
          artifact: { decision: 'accept_as_truth', reason: 'TEST actual route' },
        }),
      },
    },
    {
      id: 'world-merge-node',
      node: {
        contract: null,
        run: async () => ({
          stateKey: 'world_state.events',
          artifact: { writes: [], totalPatches: 0, totalSubjects: 0, writeErrors: [] },
        }),
      },
    },
    ...module
      .createChapterChainNodes(...args)
      .filter((node) => node.id === 'promise-emergence-node'),
  ];
  return {
    ...module,
    CHAPTER_CHAIN_LOOPS: loops,
    createChapterChainNodes: mockCreateChapterChainNodes,
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof module.createStandardChapterChainNodes>
    ) => ({
      ...module.createStandardChapterChainNodes(...args),
      chain: mockCreateChapterChainNodes(...args),
      loops,
    }),
  };
});
// Detector input is deliberately unverified. It is never source/knowledge/time authority.
vi.mock('../../../../agent/src/nodes/world-state-query', async (original) => ({
  ...(await original<typeof import('../../../../agent/src/nodes/world-state-query')>()),
  fetchWorldPatchesViaTool: async () => [
    {
      id: 'TEST detector',
      sliceId: 'ep1:0',
      subjectId: 'king',
      path: '/believes/king',
      op: 'replace',
      value: { objective: 'truth', reader_perceived: 'appearance' },
      axis: 'cognitive',
      source: 'derived',
      storyTime: 0,
    },
  ],
}));
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import {
  createWorkflowRuntime as realCreateWorkflowRuntime,
  _setAuthorProfilePathForTest,
} from '../../../../agent/src/runtime/workflow';
import {
  installGatewayServices,
  __clearGatewayServicesForTest,
} from '../../../../agent/src/gateway/seam';
import { registerBuiltinTools } from '../../../../agent/src/tool/builtin';
import { setTaskSlotResolver } from '../../../../agent/src/runtime/taskModelRouting';
import { SHELL_EFFECT_EVIDENCE_ADAPTER } from '../../../../agent/src/types';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { registerAgentIpc } from '../../main/ipc/agentIpc';
import { registerClosureChainIpc } from '../../main/ipc/closureChainIpc';
import { registerProjectIpc } from '../../main/ipc/projectIpc';
import { captureAuthorizedNativeProject } from '../../main/ipc/nativeProjectAuthority';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { allowPath, revokePath } from '../../main/ipc/pathGuard';
import { ensureProject } from '../../main/db/projectRepository';
import { upsertWorldSubject } from '../../main/db/worldStateRepository';
import { worldSubjectId, modelConfigSchema } from '@closure/shared-contracts';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../main/runtime/piDurable/modelsGateway';
import {
  captureNativeManualChapterAction,
  manualChapterOperation,
} from '../../main/runtime/piDurable/nativeManualChapterAction';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  GroundingSourceUnavailable,
  readAcceptedGroundingSource,
} from '../../main/narrativeTime/acceptedGroundingSource';
import { readNativeManualChapterDetached } from '../../main/runtime/piDurable/nativeManualChapterRead';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '../../main/runtime/piDurable/nativeSessionPresentationWitness';
import { createFileRunBudgetPlanStore } from '../../main/runtime/piDurable/runPlanStore';

class Sender extends EventEmitter {
  mainFrame = {};
  isDestroyed() {
    return false;
  }
  constructor(readonly id: number) {
    super();
  }
}
function unwatchEvent(): IpcMainInvokeEvent {
  const s = new Sender(0);
  return { sender: s, senderFrame: s.mainFrame } as unknown as IpcMainInvokeEvent;
}
let active: ClosureDialogueHost | undefined, root: string | undefined;
async function invoke(name: string, ...args: unknown[]) {
  const fn = nativeAxisFixtureState.ipcHandlers.get(name);
  if (!fn) throw new Error(`TEST missing IPC ${name}`);
  return fn(...args);
}
afterEach(async () => {
  if (nativeAxisFixtureState.ipcHandlers.has('project:unwatch'))
    await invoke('project:unwatch', unwatchEvent());
  await active?.close();
  active = undefined;
  if (root) revokePath(root);
  root = undefined;
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  __clearGatewayServicesForTest();
  packageBReadFixture.ports = undefined;
  packageBReadFixture.host = undefined;
  await disposeNativeAxisCompletionFixtures();
});

it('reopens genuine accepted original prose/UTF16 grounding and rejects altered receipts, candidates, spans and source bodies', async () => {
  // The shared native fixture intentionally mocks model/config I/O. Extend its
  // cached mock with the REAL enrichment function under an explicit empty TEST
  // config; no global config, authority or native source proof is fabricated.
  const modelConfig = await vi.importMock<typeof import('../../main/ipc/modelGatewayIpc')>(
    '../../main/ipc/modelGatewayIpc',
  );
  const actualModelConfig = await vi.importActual<typeof import('../../main/ipc/modelGatewayIpc')>(
    '../../main/ipc/modelGatewayIpc',
  );
  Object.defineProperty(modelConfig, 'enrichSlotAssignment', {
    configurable: true,
    value: (assignment: Parameters<typeof actualModelConfig.enrichSlotAssignment>[0]) =>
      actualModelConfig.enrichSlotAssignment(assignment, modelConfigSchema.parse({ keys: [] })),
  });
  const config = await vi.importMock<typeof import('../../main/ipc/configIpc')>(
    '../../main/ipc/configIpc',
  );
  const actualConfig = await vi.importActual<typeof import('../../main/ipc/configIpc')>(
    '../../main/ipc/configIpc',
  );
  // Its real reader sees only this Job's private, absent sidecar (Auto slots).
  Object.defineProperty(config, 'readTaskModelSlots', {
    configurable: true,
    value: actualConfig.readTaskModelSlots,
  });
  nativeAxisFixtureState.home = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), 'package-b-manual-')),
  );
  root = path.join(nativeAxisFixtureState.home, 'work');
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  mkdirSync(path.join(root, 'settings'), { recursive: true });
  allowPath(root);
  writeFileSync(
    path.join(root, 'settings/writing-rules.json'),
    JSON.stringify(buildPreWriteReadyWritingRules({ rules: [] })),
  );
  writeFileSync(path.join(root, PRE_WRITE_STYLE_MARKDOWN_PATH), PRE_WRITE_READY_STYLE_MARKDOWN);
  const doc = createEmptyProjectDocument('TEST accepted source');
  Object.assign(doc, {
    asset_cards: [
      withPreWriteReadyProtagonist({ id: 'king-card', type: 'character', name: 'King' }),
    ],
    creative_brief: {
      rawRequirement: 'TEST arrive',
      genre: 'fantasy',
      genre_tags: ['fantasy'],
      creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
    },
    world_setting: { premise: 'City' },
    outline_v2: {
      central_conflict: 'King defends the city gate against siege.',
      main_goal: 'Protect the city and keep the sworn promise.',
      phases: [{ id: 'phase-1', title: 'Siege', goal: 'Arrive at the gate' }],
    },
    scene_graph: {
      nodes: [
        { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
      ],
      edges: [],
      lines: [{ id: 'l1', name: 'TEST main', topology_role: 'converging' }],
    },
    episode_outlines: [
      {
        id: 'ep1',
        index: 0,
        title: 'Earlier',
        chapterId: 'one',
        summary: 'King arrives at the gate and seals the promise.',
      },
      { id: 'ep2', index: 1, title: 'Target', chapterId: 'two', summary: 'Aftermath at the gate.' },
    ],
    novel: {
      chapters: ['one', 'two'].map((id, index) => ({
        id,
        title: id,
        sort_order: index,
        status: 'draft',
        sections: [{ id: `section-${id}`, sort_order: 0, content_file: `chapters/${id}.md` }],
      })),
      story_decisions: [],
    },
  });
  const file = path.join(root, 'chapters/one.md');
  writeFileSync(file, '\uFEFF---\r\norder: 0\r\n---\r\n\r\nOld source.');
  writeFileSync(path.join(root, 'chapters/two.md'), 'TARGET SECRET');
  saveProject(root, doc);
  const registration = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: root,
    path: root,
  });
  doc.meta.project_id = registration.projectId;
  saveProject(root, doc);
  upsertWorldSubject(registration.projectId, {
    id: worldSubjectId('character', 'King'),
    type: 'character',
    name: 'King',
    sourceCardId: 'king-card',
    firstSeenStoryTime: 0,
  });
  _setAuthorProfilePathForTest(path.join(root, 'profile.md'));
  registerBuiltinTools();
  setTaskSlotResolver(() => ({ keyId: 'owned', modelId: 'bounded' }));
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  const quote = 'A unique 🦋 accepted promise.\nOnly textual presence is proved.';
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => ({
      model: 'bounded',
      finishReason: 'stop' as const,
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      text: String(
        call.payload.request.messages.filter((m) => m.role === 'user').at(-1)?.content,
      ).includes('TEST bounded manual writer.')
        ? `# Accepted\n\n${quote}`
        : JSON.stringify({
            actions: [
              {
                type: 'add_promise',
                promise: {
                  id: 'p1',
                  title: 'TEST source claim',
                  summary: 'TEST accepted prose locator',
                },
                firstBeat: { id: 'b1', sceneRef: 's1', kind: 'plant', grounding: quote },
              },
            ],
          }),
    }),
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'package-b-manual-TEST',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const identity = resolveProjectWorkIdentity(root);
  if (!identity.ok) throw new Error('TEST work unavailable');
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkbenchIdentity: () => identity.identity,
    resolveWorkIdentity: () => identity.identity,
    runBudgetPlans: createFileRunBudgetPlanStore(root, () => undefined),
  });
  active = host;
  packageBReadFixture.host = host;
  packageBReadFixture.ports = {
    ...host.ports,
    prepareNativeManualChapter: async (input) => {
      await captureNativeManualChapterAction(input.request, input.capture);
      return host.ports.prepareNativeManualChapter!(input);
    },
    readNativeManualChapter: async (input) => {
      const view = readNativeManualChapterDetached(
        'author' in input ? input.author.operation : input.operation,
        DEFAULT_NATIVE_DIALOGUE_ACTOR,
        'author' in input ? input.author : undefined,
      );
      if (!view) throw new Error('TEST original manual chapter unavailable');
      return view;
    },
    createNativeChapterSourceValidator: (input) =>
      createNativeChapterSourceValidator({
        ...input,
        readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
        readReceipts: host.ports.readNativeOperationSourceReceipts!,
      }),
  };
  state.runtime = realCreateWorkflowRuntime({
    nativeDialogue: new Proxy(host.ports, {
      get: (_, key) => packageBReadFixture.ports![key as keyof NativeDialoguePorts],
    }),
    generate: async () => {
      throw new Error('TEST no second model runner');
    },
  });
  const agent =
    await vi.importMock<typeof import('@closure/desktop-agent')>('@closure/desktop-agent');
  Object.defineProperty(agent, 'createWorkflowRuntime', {
    configurable: true,
    value: () => state.runtime!,
  });
  registerAgentIpc(() => null);
  registerProjectIpc();
  registerClosureChainIpc(() => null, captureAuthorizedNativeProject);
  setExecuteToolFn((id, params, ctx) =>
    handleToolExecute({ toolId: id, params: params as Record<string, unknown>, ...ctx }),
  );
  const sender = new Sender(455);
  nativeAxisFixtureState.windows = [{ webContents: sender }];
  const event = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent;
  await invoke('project:watch', event, root);
  const operation = manualChapterOperation(root, 'package-b-manual');
  const pending = invoke('closure:run-chapter-chain', event, {
    actionId: 'package-b-manual',
    projectPath: root,
    episodeId: 'ep1',
    chapterId: 'one',
    chapterBrief: { goal: 'Arrive', tone: 'tense' },
  }) as Promise<RunChapterChainSummary>;
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await vi.waitFor(
    async () => {
      if (settled) throw new Error(JSON.stringify(await pending));
      expect(
        (
          await host.ports.readNativeWorkbench!({
            projectPath: root!,
            sessionId: operation.sessionId,
          })
        )?.question,
      ).toBeDefined();
    },
    { timeout: 10000 },
  );
  expect(state.runtime.getSession(operation.sessionId)).toBeDefined();
  const authority = (await host.ports.readNativeWorkbench!({
    projectPath: root,
    sessionId: operation.sessionId,
  }))!;
  await host.ports.answerNativeWorkbenchExecution!({
    projectPath: root,
    sessionId: operation.sessionId,
    id: 'TEST answer',
    questionId: authority.question!.id,
    text: 'allow',
    allow: true,
    scope: authority.question!.proposedScope,
    expectedRevision: authority.revision,
  });
  await state.runtime.refreshWorkbenchAuthority(operation.sessionId);
  state.runtime.resolveQuestion(
    operation.sessionId,
    `workbench-execution:${authority.question!.id}`,
    { kind: 'write', text: 'allow' },
  );
  const landed = await pending;
  expect(landed.chapterPersisted, JSON.stringify(landed)).toBe(true);
  const saved = loadProject(root)!;
  expect(saved.promise_registry, JSON.stringify(landed)).toBeDefined();
  const ref = saved.promise_registry!.beats[0].groundingRef!;
  expect(ref).toBeDefined();
  await invoke('project:unwatch', event);
  await host.close();
  active = undefined;
  packageBReadFixture.ports = undefined;
  const signal = new AbortController().signal;
  const source = readAcceptedGroundingSource(root, ref, signal);
  expect(source.quote).toBe(quote);
  expect(source.ref.span.bodyEnd - source.ref.span.bodyStart).toBe(quote.length);
  expect(source.ref.sourceRef.revision).toBe(
    createHash('sha256').update(readFileSync(file)).digest('hex'),
  );
  expect(source.ref.span.fullStart).toBeGreaterThan(source.ref.span.bodyStart);
  expect(source).toMatchObject({
    semanticVerification: 'unverified',
    acceptedRole: 'unverified',
    disclosure: 'unknown',
    cognition: 'unknown',
    eventTime: 'unknown',
  });
  for (const altered of [
    { ...ref, span: { ...ref.span, fullStart: ref.span.fullStart + 1 } },
    { ...ref, landing: { ...ref.landing, paramsHash: '0'.repeat(64) } },
    { ...ref, candidate: { ...ref.candidate, candidateSha256: '0'.repeat(64) } },
  ]) {
    expect(() => readAcceptedGroundingSource(root!, altered, signal)).toThrow(
      GroundingSourceUnavailable,
    );
  }
  await withPackageBCaptureRead(
    root,
    'ep2',
    { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
    async (capture, request) => {
      const result = await capture({ ...request, episodeId: 'ep1' });
      expect(result.value.bodySource?.body).toContain(quote);
      expect(result.value.bodySource?.textualDisclosure).toBe('included');
      expect(result.value.groundings).toHaveLength(1);
      expect(result.value.groundings[0].receipt).toEqual(source.receipt);
      expect(result.value.projectionSources).toBeUndefined();
      expect(JSON.stringify(result.value)).not.toContain('TARGET SECRET');
      expect(result.value.eventTime).toBe('unknown');
      expect(result.value.cognition).toBe('unknown');
      await result.assertCurrent();
      const nativeFailure = new Error('TEST unexpected native SQLite reader failure');
      let reachedNativeReader = false;
      const prepare = Database.prototype.prepare;
      const nativeFault = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
        this: Database.Database,
        sql: string,
      ) {
        if (sql.includes('FROM closure_pi_chapter_current c JOIN closure_pi_chapter_checkpoints')) {
          reachedNativeReader = true;
          throw nativeFailure;
        }
        return Reflect.apply(prepare, this, [sql]);
      });
      try {
        await expect(capture({ ...request, episodeId: 'ep1' })).rejects.toBe(nativeFailure);
      } finally {
        nativeFault.mockRestore();
      }
      expect(reachedNativeReader).toBe(true);
    },
  );
  const originalProject = loadProject(root)!;
  const refusedProject = structuredClone(originalProject);
  refusedProject.promise_registry!.beats[0].groundingRef = {
    ...ref,
    candidate: { ...ref.candidate, candidateSha256: '0'.repeat(64) },
  };
  saveProject(root, refusedProject);
  await withPackageBCaptureRead(
    root,
    'ep2',
    { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
    async (capture, request) => {
      const result = await capture({ ...request, episodeId: 'ep1' });
      expect(result.value.groundings).toEqual([]);
      expect(result.value.gaps).toContain('grounding-original-or-anchor-unavailable');
      expect(result.value.bodySource?.body).toContain(quote);
    },
  );
  saveProject(root, originalProject);
  await withPackageBCaptureRead(
    root,
    'ep2',
    {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: 'king-card',
      storyTime: 0,
    },
    async (capture, request) => {
      const result = await capture({ ...request, episodeId: 'ep1' });
      expect(result.value.bodySource).toBeUndefined();
      expect(result.value.groundings).toEqual([]);
      expect(result.value.gaps).toContain('character-disclosure-span-unverified');
      expect(JSON.stringify(result.value)).not.toContain(quote);
      expect(result.value.cognition).toBe('unknown');
    },
  );
  await withPackageBCaptureRead(
    root,
    'ep2',
    { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    async (capture, request) => {
      const result = await capture({ ...request, episodeId: 'ep1' });
      expect(result.value.projectionSources?.registry.status).toBe('available');
      expect(result.value.projectionSources?.structure.graph.nodes[0].id).toBe('s1');
      expect(result.value.projectionStatus).toBe('sources-only');
      expect(result.value.eventTime).toBe('unknown');
    },
  );
  const original = readFileSync(file);
  writeFileSync(file, 'Replaced source.');
  expect(() => readAcceptedGroundingSource(root!, ref, signal)).toThrow();
  writeFileSync(file, original);
}, 120_000);
