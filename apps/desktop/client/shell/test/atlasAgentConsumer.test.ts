import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  projectDocumentSchema,
  WORKSPACE_DIRECTORY_NAME,
  type GenerateTextPayload,
  type TextGenerationResponse,
  type NativeReadContextQuestion,
  type ReadContextSelection,
} from '@closure/shared-contracts';
import {
  makeAtlasCommand,
  type AtlasDelta,
  type SceneReadback,
} from '@closure/shared-contracts/atlas';

// Headless Electron transport/home isolation only. Native registry, authority,
// originals, receipts, source qualification, Atlas service, FS and SQLite are real.
const transport = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  provider: undefined as ((payload: GenerateTextPayload) => TextGenerationResponse) | undefined,
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => transport.home,
    default: { ...actual, homedir: () => transport.home },
  };
});
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      getPath: () => transport.home,
      isPackaged: false,
      getVersion: () => '0.5.0',
    }),
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
    ipcMain: {
      handle: (name: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
        transport.handlers.set(name, handler),
    },
  };
});
// Controlled offline external provider. No native host/authority API is mocked.
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => ({
    keyId: 'atlas-offline-model',
    modelId: 'controlled-answer',
    protocol: 'openai-compatible',
    baseUrl: 'http://offline.invalid',
    apiKey: 'TEST no network',
    capability: 'text',
  }),
  handleGenerateText: async (payload: GenerateTextPayload) => {
    if (!transport.provider) throw new Error('TEST unexpected external model invocation');
    return transport.provider(payload);
  },
  handleGenerateTextStream: async (payload: GenerateTextPayload) => {
    if (!transport.provider) throw new Error('TEST unexpected external model invocation');
    return transport.provider(payload);
  },
}));

import { registry, registerBuiltinTools, projectToolSpecForNative } from '@closure/desktop-agent';
import { setExecuteToolFn } from '../../../agent/src/tool/remote';
import { ATLAS_READ_TOOL_IDS, atlasAgentReadSchemas } from '../../../agent/src/tool/atlas-tools';
import { WRITER_READONLY_TOOL_IDS } from '../../../agent/src/nodes/writer-node';
import { classifyTool } from '../../../agent/src/runtime/toolPolicy';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { upsertWorldSubject } from '../main/db/worldStateRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import { captureAuthorizedNativeProject } from '../main/core/nativeProjectAuthority';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { handleAtlasAgentRead } from '../main/atlas/agentConsumer';
import {
  closeAllDialogueHosts,
  closeDialogueHostsForProject,
  ensureDialogueHost,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
} from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { WRITER_FALLBACK_READ_TOOLS } from '@closure/pi-runtime-host/runtime/piDurable/nativeWriterReadonlyFallback';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { rmBestEffort } from './rmBestEffort';

let home: string | undefined, projectPath: string | undefined;
let shared: Awaited<ReturnType<typeof fixture>>;
let actualEditCommand: ReturnType<typeof makeAtlasCommand> | undefined;
let actualEditSceneOutput: string | undefined;
beforeAll(async () => {
  shared = await fixture();
});
afterAll(async () => {
  setExecuteToolFn(undefined);
  transport.provider = undefined;
  console.info('TEST actual project host close begin', projectPath);
  const unwatchFrame = {};
  await transport.handlers.get('project:unwatch')?.({
    sender: { id: 0, mainFrame: unwatchFrame, isDestroyed: () => false },
    senderFrame: unwatchFrame,
  } as unknown as IpcMainInvokeEvent);
  if (projectPath) await closeDialogueHostsForProject(projectPath);
  console.info('TEST actual project host close settled', projectPath);
  closeDb();
  if (projectPath) revokePath(projectPath);
  if (home) rmBestEffort(home);
  home = projectPath = undefined;
  transport.handlers.clear();
  registry.__clearForTest();
  await closeAllDialogueHosts();
});

async function fixture() {
  home = transport.home = mkdtempSync(path.join(tmpdir(), 'atlas-agent-consumer-'));
  mkdirSync(path.join(home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const root = (projectPath = mkdtempSync(path.join(home, 'work-')));
  allowPath(root);
  const document = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Atlas writing consumer'),
    episode_outlines: [{ id: 'episode-a', index: 0, chapterId: 'chapter-a', title: '旅馆追逐' }],
    novel: {
      chapters: [
        {
          id: 'chapter-a',
          title: '旅馆追逐',
          sort_order: 0,
          sections: [{ id: 'section-a', sort_order: 0, content_file: 'chapters/chapter-a.md' }],
        },
      ],
    },
    asset_cards: [
      { id: 'hero', name: '主角', type: 'character', status: 'active', summary: '尚不知道后门' },
    ],
  });
  saveProject(root, document);
  const { projectId } = ensureProject({
    name: document.meta.name,
    type: 'novel',
    path: root,
    localFingerprint: root,
  });
  document.meta.project_id = projectId;
  saveProject(root, document);
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(root, 'chapters/chapter-a.md'),
    '主角躲进旅馆厨房，尚不知道厨房后门的位置。',
  );
  upsertWorldSubject(projectId, {
    id: 'hero-canonical-subject',
    name: '主角',
    type: 'character',
    sourceCardId: 'hero',
    firstSeenStoryTime: 0,
  });
  // The controlled provider has this finite test contract. Register it through
  // the real project config reader before the held Registry opens its gateway.
  mkdirSync(path.join(root, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  writeFileSync(
    path.join(root, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        'atlas-offline-model': {
          version: 1,
          contextWindow: 100_000,
          maxOutputTokens: 4096,
          provenance: 'TEST controlled offline Atlas provider contract',
        },
      },
    }),
  );
  const frame = { url: 'file:///atlas-consumer-test/index.html' };
  const sender = Object.assign(new EventEmitter(), {
    id: 3901,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => frame.url,
    send() {},
  });
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  registerProjectIpc();
  await transport.handlers.get('project:watch')!(event, root);
  const capture = captureAuthorizedNativeProject(event, root);
  const host = await ensureDialogueHost(root);
  const native = await host.installAtlas({ projectId, capture });
  const base = await native.read();
  const deltas: AtlasDelta[] = [
    {
      op: 'put',
      collection: 'domains',
      id: 'inn',
      value: {
        domainId: 'inn',
        version: 0,
        title: '旅馆',
        geometryKind: 'plane',
        dimension: 2,
        ruleRefs: [],
        capabilities: { read: true, write: true, compute: ['route'], generate: [], render: [] },
      },
    },
  ];
  for (const [objectId, title, kind] of [
    ['kitchen', '厨房', 'room'],
    ['backdoor', '厨房后门', 'door'],
    ['stairs', '楼梯', 'stairs'],
  ] as const)
    deltas.push({
      op: 'put',
      collection: 'objects',
      id: objectId,
      value: {
        objectId,
        title,
        kind,
        domainId: 'inn',
        version: 0,
        adoption: 'adopted',
        authored: true,
        sourceRefs: [],
        geometry: { type: 'point', point: { x: 0, y: 0 } },
      },
    });
  deltas.push({
    op: 'put',
    collection: 'connections',
    id: 'exit',
    value: {
      connectionId: 'exit',
      version: 0,
      from: { objectId: 'kitchen' },
      destination: { kind: 'object', objectId: 'backdoor' },
      direction: 'bidirectional',
      passageKind: 'door',
      adoption: 'adopted',
      authored: true,
      sourceRefs: [],
    },
  });
  const command = makeAtlasCommand(
    base,
    {
      projectId,
      operationId: 'author-initial-layout',
      actor: { id: native.actorId, kind: 'author' },
    },
    deltas,
  );
  expect(await native.execute({ kind: 'edit', command })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 1 } },
  });
  const store = createFileRunBudgetPlanStore(root, () => {}),
    runPlan = prepareNativeAuthorRunPlan(root, store);
  registerBuiltinTools();
  setExecuteToolFn((toolId, params, ctx) =>
    handleToolExecute({ toolId, params: params as Record<string, unknown>, ...ctx }),
  );
  return { root, projectId, host, native, runPlan, store };
}

/** Actual ordinary native turn, real scope question/answer and registered proxies.
 * Only external model answers are scripted, including their spatial wording. */
async function writingTurn(
  f: Awaited<ReturnType<typeof fixture>>,
  label: string,
  selection: ReadContextSelection = {
    version: 1,
    hBoundary: 'target-chapter',
    pov: 'author',
  },
  reads: 'catalog' | 'pages' | 'scene' = 'scene',
) {
  const checkBase = reads === 'catalog' ? await f.native.read() : undefined;
  const tools = ['ask_author', ...ATLAS_READ_TOOL_IDS].map((id) =>
    projectToolSpecForNative(registry.get(id)!),
  );
  const operation = {
    projectPath: f.root,
    sessionId: 'atlas-' + label,
    originalRequestId: 'atlas-writing-' + label,
  };
  const choices: NativeReadContextQuestion['choices'] = [{ episodeId: 'episode-a', selection }];
  const questionParams = { question: '选择本次旅馆写作的阅读范围', readContextChoices: choices };
  const abort = new AbortController(),
    results = new Map<string, string>();
  const returnedMetadata = new Map<string, unknown>();
  const toolFailures: { toolId: string; message: string }[] = [];
  const observedNativeToolMessages: unknown[] = [];
  const pages: string[] = [];
  let step = 0,
    scene: SceneReadback | undefined,
    outputObserved = false;
  transport.provider = (payload) => {
    observedNativeToolMessages.push(
      ...payload.request.messages.filter((message) => message.role === 'tool'),
    );
    const requests = [
      { name: 'ask_author', args: questionParams },
      ...(reads === 'catalog'
        ? [
            { name: 'atlas_capabilities', args: {} },
            {
              name: 'atlas_route',
              args: { input: { fromObjectId: 'kitchen', toObjectId: 'backdoor', metric: 'hops' } },
            },
            {
              name: 'atlas_check',
              args: {
                input: {
                  kind: 'object-geometry',
                  baseRevision: checkBase!.revision,
                  changes: [
                    {
                      objectId: 'backdoor',
                      baseVersion: checkBase!.objects.backdoor.version,
                      geometry: { type: 'point', point: { x: 1, y: 1 } },
                    },
                  ],
                },
              },
            },
          ]
        : reads === 'pages'
          ? [
              { name: 'atlas_read', args: { collection: 'objects', limit: 1 } },
              {
                name: 'atlas_read',
                args: {
                  collection: 'objects',
                  limit: 1,
                  cursor: pages.length ? JSON.parse(pages[0]).nextCursor : undefined,
                },
              },
            ]
          : [{ name: 'atlas_scene_readback', args: { limit: 100 } }]),
    ];
    const request = requests[step++];
    if (request)
      return {
        model: 'controlled-answer',
        text: '',
        finishReason: 'tool_use',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        toolCalls: [
          { id: 'atlas-call-' + step, name: request.name, arguments: JSON.stringify(request.args) },
        ],
      };
    // Inspect actual model wire, not metadata copied by this test callback.
    const actualOutputs = payload.request.messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.content);
    for (const output of [...results.values(), ...pages]) expect(actualOutputs).toContain(output);
    outputObserved = true;
    if (reads === 'catalog')
      return {
        model: 'controlled-answer',
        finishReason: 'stop',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        text: `受控模型回答：地图版本${JSON.parse(results.get('atlas_capabilities')!).domains.revision}的能力和路线已读；几何提案检查${JSON.parse(results.get('atlas_check')!).status}，语义影响${JSON.parse(results.get('atlas_check')!).semanticImpact.status}。`,
      };
    if (reads === 'pages')
      return {
        model: 'controlled-answer',
        finishReason: 'stop',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        text: `受控模型回答：已读取地图版本${JSON.parse(pages[0]).revision}的两页对象，仍需保留分页覆盖限制。`,
      };
    const backdoor = scene?.items.find((item) => item.objectId === 'backdoor');
    return {
      model: 'controlled-answer',
      finishReason: 'stop',
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      text: backdoor
        ? `受控模型回答：按地图版本${scene!.mapRevision}，主角从${backdoor.title}奔出，楼梯保持原位。`
        : '受控模型回答：当前人物视角未核实后门，不能据图写主角知道出口。',
    };
  };
  const capture = captureNativeAuthorOperation(
    { projectPath: f.root, permissionMode: 'discussion', tools, roleToolCandidates: {} },
    f.runPlan,
    f.store.resolve,
  );
  if (!capture) throw new Error('TEST actual original capture missing');
  captureNativeOrdinarySource(capture, f.root);
  const outcome = await f.host.ports.runNativeTurn(
    {
      projectPath: f.root,
      sessionId: operation.sessionId,
      requestId: operation.originalRequestId,
      userContent: '根据当前旅馆地图写追逐，先核查房间、后门、楼梯和通路；保留阅读资格与未知项。',
      permissionMode: 'discussion',
      modelRef: { keyId: 'atlas-offline-model', modelId: 'controlled-answer' },
      tools,
      operationCapture: capture,
      runPlan: f.runPlan,
      maxRounds: 9,
      toolErrorPolicy: 'three-consecutive-all-error-rounds',
      abort: abort.signal,
      onEvent() {},
    },
    async (call) => {
      const occurrence = {
        kind: 'live-tool' as const,
        sourceMessageId: call.sourceMessageId,
        callId: call.callId,
        callIndex: call.callIndex,
        toolName: call.toolName,
      };
      if (call.toolName === 'ask_author') {
        try {
          const question = await f.host.ports.publishNativeReadContextQuestion!({
            operation,
            toolOccurrence: occurrence,
            params: call.args,
            choices,
            questionId: 'atlas-reading-' + label,
          });
          const answer = {
            kind: 'candidate' as const,
            index: 0,
            text: question.candidates[0].headline,
          };
          await f.host.ports.answerNativeReadContextQuestion!({
            projectPath: f.root,
            sessionId: operation.sessionId,
            ref: question.ref,
            answer,
          });
          return {
            output: 'TEST author selected the exact native reading scope',
            metadata: { authorAnswer: answer },
          };
        } catch (error) {
          toolFailures.push({
            toolId: call.toolName,
            message: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      }
      const tool = registry.get(call.toolName);
      if (!tool) throw new Error('TEST missing real catalog tool');
      const result = await tool
        .execute(tool.parameters.parse(call.args), {
          projectPath: f.root,
          sessionId: operation.sessionId,
          abort: abort.signal,
          nativeTurnReference: {
            originalRequestId: operation.originalRequestId,
            sessionId: operation.sessionId,
            toolOccurrence: occurrence,
          },
        })
        .catch((error) => {
          toolFailures.push({
            toolId: call.toolName,
            message: error instanceof Error ? error.message : String(error),
          });
          throw error;
        });
      results.set(call.toolName, result.output);
      returnedMetadata.set(call.toolName, result.metadata);
      if (result.metadata?.readContextStatus === 'unavailable')
        throw new Error('TEST actual read refusal: ' + String(result.metadata.reason));
      expect(result.metadata?.value).toEqual(JSON.parse(result.output));
      if (call.toolName === 'atlas_read') pages.push(result.output);
      if (call.toolName === 'atlas_scene_readback') scene = JSON.parse(result.output);
      return { output: result.output, metadata: result.metadata };
    },
  );
  console.info('TEST actual native turn settled', label, outcome);
  if (outcome.status !== 'completed')
    throw new Error(
      'TEST native writing turn did not complete: ' +
        JSON.stringify({
          outcome,
          modelRounds: step,
          returnedTools: [...results],
          returnedMetadata: [...returnedMetadata],
          toolFailures,
          observedNativeToolMessages,
        }),
    );
  expect(
    outputObserved,
    JSON.stringify({ outcome, modelRounds: step, returnedTools: [...results] }),
  ).toBe(true);
  if (reads === 'scene') expect(scene).toBeDefined();
  const answer = withNativeReadonlySnapshot(f.root, (tx) => {
    const row = tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE id=?',
      Number(outcome.answerEntryId),
    );
    if (!row) throw new Error('TEST native final answer missing');
    return JSON.parse(row.record);
  });
  expect(answer.kind).toBe('pi.assistant');
  return { outcome, answer, scene: scene!, results, pages };
}

it('registers five readonly Atlas tools and delivers actual capability, route and incomplete geometry checks to the next model round', async () => {
  registerBuiltinTools();
  for (const id of ATLAS_READ_TOOL_IDS) {
    expect(registry.get(id)).toBeDefined();
    expect(classifyTool(id)).toBe('read');
    expect(WRITER_FALLBACK_READ_TOOLS).toContain(id);
  }
  expect(WRITER_READONLY_TOOL_IDS).toContain('inspect_atlas');
  for (const forged of [
    { projectId: 'another' },
    { raw: true },
    { view: { viewpoint: { authority: 'fake' } } },
    { readContext: {} },
    { view: { chapterCut: {} } },
  ])
    expect(atlasAgentReadSchemas.atlas_scene_readback.safeParse(forged).success).toBe(false);
  expect(classifyTool('atlas_edit')).toBe('write');
  expect(ATLAS_READ_TOOL_IDS).not.toContain('atlas_edit');
  expect(WRITER_FALLBACK_READ_TOOLS).not.toContain('atlas_edit');
  expect(WRITER_READONLY_TOOL_IDS).not.toContain('atlas_edit');
  const run = await writingTurn(shared, 'catalog', undefined, 'catalog');
  expect(JSON.parse(run.results.get('atlas_capabilities')!)).toMatchObject({
    nativeEditing: 'unavailable',
    domains: { revision: 1 },
  });
  expect(JSON.parse(run.results.get('atlas_route')!)).toMatchObject({
    status: 'satisfied',
    revision: 1,
  });
  const check = JSON.parse(run.results.get('atlas_check')!);
  expect(check).toMatchObject({
    status: 'incomplete',
    revision: 1,
    structural: { geometryStatus: 'satisfied' },
    semanticImpact: { status: 'unknown' },
  });
  expect(check.diagnostics).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: 'structural-scope-incomplete' })]),
  );
  expect(JSON.stringify(run.answer)).toContain('地图版本1');
  expect(JSON.stringify(run.answer)).toContain('incomplete');
  expect(JSON.stringify(run.answer)).toContain('unknown');
});

it('refuses a missing real native parent before opening any owner or Atlas read for that unowned work path', async () => {
  const unowned = mkdtempSync(path.join(home!, 'atlas-parent-refusal-'));
  await expect(
    handleAtlasAgentRead('atlas_scene_readback', {
      params: {},
      projectDir: unowned,
      sessionId: 'missing',
      abort: new AbortController().signal,
    }),
  ).rejects.toThrow('atlas-agent-current-native-tool-and-reading-scope-required');
  expect(existsSync(path.join(unowned, WORKSPACE_DIRECTORY_NAME, 'runtime'))).toBe(false);
  expect(existsSync(path.join(unowned, 'maps'))).toBe(false);
});

it('passes both real qualified Atlas pages through native tool results to the next model round', async () => {
  const run = await writingTurn(shared, 'pages', undefined, 'pages');
  const first = JSON.parse(run.pages[0]),
    second = JSON.parse(run.pages[1]);
  expect(first).toMatchObject({ revision: 1, completeness: 'incomplete' });
  expect(first.nextCursor).toBeTruthy();
  expect(first.items[0].objectId).not.toBe(second.items[0].objectId);
  expect(JSON.stringify(run.answer)).toContain('地图版本1');
});

it('passes real SceneReadback with map revision and evidence to the next writing model round', async () => {
  const run = await writingTurn(shared, 'initial');
  expect(run.scene).toMatchObject({
    mapRevision: 1,
    evaluatedScope: { projectId: shared.projectId },
    characterKnowledge: 'qualified',
  });
  expect(run.scene.items.map((item) => item.objectId).sort()).toEqual([
    'backdoor',
    'kitchen',
    'stairs',
  ]);
  expect(run.scene.passages.map((item) => item.connectionId)).toEqual(['exit']);
  expect(JSON.stringify(run.answer)).toContain('地图版本1');
});

it('rereads actual edit revision 2 through a fresh native scene turn and model result', async () => {
  const f = shared;
  const before = await f.native.read(),
    door = before.objects.backdoor;
  const command = makeAtlasCommand(
    before,
    {
      projectId: f.projectId,
      operationId: 'author-move-backdoor',
      actor: { id: f.native.actorId, kind: 'author' },
    },
    [
      {
        op: 'put',
        collection: 'objects',
        id: door.objectId,
        value: { ...door, title: '西侧后门' },
      },
    ],
  );
  expect(await f.native.execute({ kind: 'edit', command })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 2 } },
  });
  const changed = await writingTurn(f, 'changed', undefined, 'scene');
  expect(changed.scene.mapRevision).toBe(2);
  expect(JSON.stringify(changed.answer)).toContain('西侧后门');
  actualEditCommand = command;
  actualEditSceneOutput = changed.results.get('atlas_scene_readback');
});

it('rereads actual undo revision 3 without reusing the edit scene value', async () => {
  if (!actualEditCommand || !actualEditSceneOutput)
    throw new Error('TEST actual preceding edit command and scene output required');
  const f = shared;
  expect((await f.native.read()).revision).toBe(2);
  expect(
    await f.native.execute({
      kind: 'undo',
      targetOperationId: actualEditCommand.operationId,
      identity: {
        operationId: 'author-undo-backdoor',
        projectId: f.projectId,
        baseRevision: 2,
        actor: { id: f.native.actorId, kind: 'author' },
      },
    }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied', revision: 3 } } });
  const undone = await writingTurn(f, 'undone', undefined, 'scene');
  expect(undone.scene.mapRevision).toBe(3);
  expect(JSON.stringify(undone.answer)).toContain('厨房后门');
  expect(undone.results.get('atlas_scene_readback')).not.toBe(actualEditSceneOutput);
});

it('does not reveal the objective backdoor to a real native character reading scope without knowledge proof', async () => {
  const run = await writingTurn(
    shared,
    'character',
    { version: 1, hBoundary: 'target-chapter', pov: 'character', characterSubjectId: 'hero' },
    'scene',
  );
  expect(run.scene.mapRevision).toBe(3);
  expect(run.scene.items).toEqual([]);
  expect(run.scene.passages).toEqual([]);
  expect(run.scene.completeness).toBe('incomplete');
  expect(JSON.stringify(run.answer)).toContain('未核实后门');
});
