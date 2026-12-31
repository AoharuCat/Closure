import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  projectDocumentSchema,
  WORKSPACE_DIRECTORY_NAME,
  type GenerateTextPayload,
  type TextGenerationResponse,
  type NativeReadContextQuestion,
} from '@closure/shared-contracts';
import {
  cloneJson,
  makeAtlasCommand,
  type AtlasBeliefField,
  type AuthorityRef,
  type SceneReadback,
} from '@closure/shared-contracts/atlas';

// Established offline provider + headless Electron/home boundary only. Native
// Registry, originals, questions, publisher, receipts, qualification and FS are real.
const transport = vi.hoisted(() => ({
  home: '',
  provider: undefined as ((payload: GenerateTextPayload) => TextGenerationResponse) | undefined,
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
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
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => ({
    keyId: 'atlas-belief-offline',
    modelId: 'controlled-answer',
    protocol: 'openai-compatible',
    baseUrl: 'http://offline.invalid',
    apiKey: 'TEST no network',
    capability: 'text',
  }),
  handleGenerateText: async (payload: GenerateTextPayload) => {
    if (!transport.provider) throw new Error('TEST unexpected external model request');
    return transport.provider(payload);
  },
  handleGenerateTextStream: async (payload: GenerateTextPayload) => {
    if (!transport.provider) throw new Error('TEST unexpected external model request');
    return transport.provider(payload);
  },
}));

import {
  registerBuiltinTools,
  registry,
  projectToolSpecForNative,
  setPromptsBaseDir,
} from '@closure/desktop-agent';
import { setExecuteToolFn } from '../../../agent/src/tool/remote';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  latestPublishedWorldGeneration,
  upsertWorldSubject,
} from '../main/db/worldStateRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import { captureAuthorizedNativeProject } from '../main/core/nativeProjectAuthority';
import { handleToolExecute } from '../main/ipc/toolExecution';
import {
  closeAllDialogueHosts,
  closeDialogueHostsForProject,
  ensureDialogueHost,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import {
  captureNativeAuthorOperation,
  captureNativeOperation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import { captureNativeSourceUpdateAction } from '../main/runtime/piDurable/sourceUpdateActions';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
} from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { readPackageBOrdinalDomainRegistrations } from '../main/narrativeTime/packageBOrdinalDomains';
import { AtlasReadWork } from '../main/atlas/nativeRead';
import { atlasSourceRef } from '../main/atlas/qualification';
import { rmBestEffort } from './rmBestEffort';

type AgentScene = SceneReadback & { beliefFields: AtlasBeliefField[] };
const body = 'At beat 3 A learns and reveals that the castle is destroyed.';
const response = (text: string): TextGenerationResponse => ({
  model: 'controlled-answer',
  text,
  finishReason: 'stop',
  usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
});
let home: string | undefined, projectPath: string | undefined;
let f: Awaited<ReturnType<typeof fixture>>;
let publishedGeneration: number | undefined;
let acceptedField:
  | {
      annotationId: string;
      generation: number;
      product: AuthorityRef;
      registrationSource: AuthorityRef;
    }
  | undefined;
let t3Field: AtlasBeliefField | undefined;
let authoredRevision: number | undefined;
let t2Output: string | undefined, t3Output: string | undefined;
beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  vi.restoreAllMocks();
  const unwatchFrame = {};
  await transport.handlers.get('project:unwatch')?.({
    sender: { id: 0, mainFrame: unwatchFrame, isDestroyed: () => false },
    senderFrame: unwatchFrame,
  } as unknown as IpcMainInvokeEvent);
  if (projectPath) await closeDialogueHostsForProject(projectPath);
  await closeAllDialogueHosts();
  closeDb();
  if (projectPath) revokePath(projectPath);
  if (home) rmBestEffort(home);
});

async function fixture() {
  home = transport.home = mkdtempSync(path.join(tmpdir(), 'atlas-agent-belief-'));
  mkdirSync(path.join(home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const root = (projectPath = mkdtempSync(path.join(home, 'work-')));
  allowPath(root);
  const empty = createEmptyProjectDocument('Accepted belief writing consumer');
  const ordinalDomain = { workId: empty.meta.id, domainId: 'actual-story', revision: '1' };
  const document = projectDocumentSchema.parse({
    ...empty,
    episode_outlines: ['a', 'b'].map((id, index) => ({
      id: `episode-${id}`,
      chapterId: `chapter-${id}`,
      index,
      title: id,
    })),
    novel: {
      chapters: ['a', 'b'].map((id, index) => ({
        id: `chapter-${id}`,
        title: id,
        sort_order: index,
        sections: [
          { id: `section-${id}`, sort_order: index, content_file: `chapters/chapter-${id}.md` },
        ],
      })),
    },
    scene_graph: {
      nodes: [],
      edges: [],
      narrativeTime: {
        workId: empty.meta.id,
        revision: '1',
        calendars: [],
        plans: [],
        anchors: [
          {
            anchorId: 'ordinal-registration',
            revision: '1',
            domain: ordinalDomain,
            original: { text: 'Registered beats', unit: 'beat', precision: 'ordinal' },
            value: { kind: 'unknown', reason: 'registration-is-not-an-actual-point' },
          },
        ],
      },
    },
    asset_cards: [
      { id: 'a', name: 'A', type: 'character', status: 'active', summary: '' },
      {
        id: 'canonical-castle',
        name: 'Canonical castle',
        type: 'location',
        status: 'active',
        summary: '',
      },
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
  writeFileSync(path.join(root, 'chapters/chapter-a.md'), body);
  writeFileSync(path.join(root, 'chapters/chapter-b.md'), 'The next scene has not been published.');
  upsertWorldSubject(projectId, {
    id: 'existing-character-a',
    name: 'A',
    type: 'character',
    sourceCardId: 'a',
    firstSeenStoryTime: 0,
  });
  upsertWorldSubject(projectId, {
    id: 'existing-location-castle',
    name: 'Castle',
    type: 'location',
    sourceCardId: 'canonical-castle',
    firstSeenStoryTime: 0,
  });
  mkdirSync(path.join(root, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  writeFileSync(
    path.join(root, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        'atlas-belief-offline': {
          version: 1,
          contextWindow: 100_000,
          maxOutputTokens: 4096,
          provenance: 'TEST controlled offline single-chapter publisher and writing model contract',
        },
      },
    }),
  );
  const store = createFileRunBudgetPlanStore(root, () => {}),
    runPlan = prepareNativeAuthorRunPlan(root, store);
  const frame = { url: 'file:///atlas-belief-test/index.html' };
  const sender = Object.assign(new EventEmitter(), {
    id: 4901,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => frame.url,
    send() {},
  });
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  registerProjectIpc();
  await transport.handlers.get('project:watch')!(event, root);
  const host = await ensureDialogueHost(root);
  const native = await host.installAtlas({
    projectId,
    capture: captureAuthorizedNativeProject(event, root),
  });
  setPromptsBaseDir(path.resolve(import.meta.dirname, '../../../agent/prompts'));
  registerBuiltinTools();
  setExecuteToolFn((toolId, params, ctx) =>
    handleToolExecute({ toolId, params: params as Record<string, unknown>, ...ctx }),
  );
  return { root, projectId, host, native, ordinalDomain, runPlan, store };
}

async function writingTurn(point: '2' | '3', label: string) {
  if (authoredRevision === undefined || !acceptedField)
    throw new Error('TEST preceding actual author map and publication are required');
  const registration = readPackageBOrdinalDomainRegistrations(f.root).registrations[0];
  if (!registration) throw new Error('TEST actual ordinal registration is required');
  const choices: NativeReadContextQuestion['choices'] = [
    {
      episodeId: 'episode-b',
      selection: {
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'character',
        characterSubjectId: 'a',
        ordinalDomainRef: registration,
        ordinalPoint: point,
      },
    },
  ];
  const questionParams = {
    question: 'Use the actual registered character reading scope',
    readContextChoices: choices,
  };
  const tools = ['ask_author', 'atlas_scene_readback'].map((id) =>
    projectToolSpecForNative(registry.get(id)!),
  );
  const operation = {
    projectPath: f.root,
    sessionId: `belief-${label}`,
    originalRequestId: `belief-writing-${label}`,
  };
  const abort = new AbortController(),
    wire: string[] = [],
    errors: string[] = [];
  let step = 0,
    sceneOutput: string | undefined,
    refusalReason: string | undefined,
    observedNextModel = false;
  transport.provider = (payload) => {
    const outputs = payload.request.messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.content);
    wire.push(...outputs);
    const next = step++;
    if (next < 2)
      return {
        model: 'controlled-answer',
        text: '',
        finishReason: 'tool_use',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        toolCalls: [
          {
            id: `belief-call-${next}`,
            name: next === 0 ? 'ask_author' : 'atlas_scene_readback',
            arguments: JSON.stringify(
              next === 0 ? questionParams : { view: { objectIds: ['castle'] }, limit: 1 },
            ),
          },
        ],
      };
    if (sceneOutput) expect(outputs).toContain(sceneOutput);
    observedNextModel = true;
    if (sceneOutput) {
      const scene: AgentScene = JSON.parse(sceneOutput),
        field = scene.beliefFields[0];
      return response(
        field
          ? `TEST controlled model: map revision ${scene.mapRevision}, ${field.field.key}=${field.value}, evidence ${JSON.stringify(field.sourceVersions)}.`
          : `TEST controlled model: map revision ${scene.mapRevision}, no independently qualified belief field.`,
      );
    }
    return response(
      'TEST controlled model: the source qualification refused; do not use a previous belief value.',
    );
  };
  const capture = captureNativeAuthorOperation(
    { projectPath: f.root, permissionMode: 'discussion', tools, roleToolCandidates: {} },
    f.runPlan,
    f.store.resolve,
  );
  if (!capture) throw new Error('TEST actual ordinary operation capture missing');
  captureNativeOrdinarySource(capture, f.root);
  const outcome = await f.host.ports.runNativeTurn(
    {
      projectPath: f.root,
      sessionId: operation.sessionId,
      requestId: operation.originalRequestId,
      userContent:
        'Read the actual scene before writing. Use only independently proven character belief fields and preserve their evidence.',
      permissionMode: 'discussion',
      modelRef: { keyId: 'atlas-belief-offline', modelId: 'controlled-answer' },
      tools,
      operationCapture: capture,
      runPlan: f.runPlan,
      maxRounds: 4,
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
        const question = await f.host.ports.publishNativeReadContextQuestion!({
          operation,
          toolOccurrence: occurrence,
          params: call.args,
          choices,
          questionId: `belief-context-${label}`,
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
          output: 'TEST author chose the real native character scope',
          metadata: { authorAnswer: answer },
        };
      }
      const tool = registry.get(call.toolName);
      if (!tool || call.toolName !== 'atlas_scene_readback')
        throw new Error('TEST unexpected tool');
      try {
        const result = await tool.execute(tool.parameters.parse(call.args), {
          projectPath: f.root,
          sessionId: operation.sessionId,
          abort: abort.signal,
          nativeTurnReference: {
            originalRequestId: operation.originalRequestId,
            sessionId: operation.sessionId,
            toolOccurrence: occurrence,
          },
        });
        if (result.metadata?.readContextStatus === 'unavailable')
          refusalReason = String(result.metadata.reason);
        else {
          expect(result.metadata?.value).toEqual(JSON.parse(result.output));
          sceneOutput = result.output;
        }
        return { output: result.output, metadata: result.metadata };
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
  );
  console.info(
    'TEST belief actual native outcome',
    JSON.stringify({
      point,
      label,
      outcome,
      refusalReason,
      errors,
      modelRounds: step,
      sceneOutput,
    }),
  );
  return { outcome, wire, errors, refusalReason, sceneOutput, observedNextModel };
}

function actualAnswer(outcome: Awaited<ReturnType<typeof writingTurn>>['outcome']) {
  if (outcome.status !== 'completed')
    throw new Error(`TEST native writing did not complete: ${JSON.stringify(outcome)}`);
  return withNativeReadonlySnapshot(f.root, (tx) => {
    const row = tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE id=?',
      Number(outcome.answerEntryId),
    );
    if (!row) throw new Error('TEST actual assistant answer missing');
    return JSON.parse(row.record);
  });
}

test('publishes one actual native source chapter with accepted T3 acquisition disclosure and a completed receipt', async () => {
  let completions = 0;
  transport.provider = () => {
    const axis = ['physical', 'cognitive', 'emotional', 'relational', 'factional'][completions++];
    if (!axis) throw new Error('TEST unexpected publisher completion beyond five axes');
    const source = { quote: body, bodyStart: 0, bodyEnd: body.length };
    const time = {
      domain: f.ordinalDomain,
      original: { text: 'beat 3', unit: 'beat', precision: 'ordinal' },
      value: { kind: 'exact', tick: '3', quantum: '1' },
      source,
      basisRefs: [],
    };
    const patches =
      axis === 'physical'
        ? [{ subjectId: 'location:world-castle', path: '/destroyed', op: 'replace', value: true }]
        : axis === 'cognitive'
          ? [
              {
                subjectId: 'character:world-a',
                path: '/belief',
                op: 'replace',
                value: 'castle destroyed',
              },
            ]
          : [];
    const sourceAnnotations = patches.map((_patch, patchIndex) => ({
      id: `${axis}-time`,
      source,
      worldPatchTime: { patchIndex, time },
    }));
    return response(
      JSON.stringify({
        storyTime: 200,
        title: 'TEST controlled original axis answer',
        subjects: [
          { id: 'character:world-a', type: 'character', sourceCardId: 'a' },
          { id: 'location:world-castle', type: 'location', sourceCardId: 'canonical-castle' },
        ],
        patches,
        sourceAnnotations: [
          ...sourceAnnotations,
          ...(axis === 'cognitive'
            ? [
                {
                  id: 'castle-belief',
                  source,
                  cognition: {
                    characterSubjectId: 'a',
                    claim: {
                      subjectId: 'existing-location-castle',
                      path: '/destroyed',
                      value: true,
                    },
                    acquisition: { source, time },
                    disclosure: { source, time },
                  },
                },
              ]
            : []),
        ],
      }),
    );
  };
  const input = {
    projectPath: f.root,
    actionId: 'belief-single-native-publisher',
    chapterIds: ['chapter-a'],
    stages: ['world' as const],
  };
  await captureNativeSourceUpdateAction(input, () =>
    captureNativeOperation(
      {
        projectPath: f.root,
        runPlan: f.runPlan,
        roles: {
          'source-update-world': {
            slot: 'extraction',
            permissionMode: 'readonly',
            toolCandidates: [],
            maxRounds: 1,
            generation: { responseMode: 'json' },
          },
        },
      },
      f.store.resolve,
    ),
  );
  const prepared = await f.host.ports.prepareNativeSourceUpdate!(input);
  const completed = await f.host.ports.startNativeSourceUpdate!({
    operation: prepared.operation,
    expectedPacketHash: prepared.packetHash,
  });
  expect(completed.state, JSON.stringify(completed.lastResult)).toBe('completed');
  expect(completions).toBe(5);
  const generation = latestPublishedWorldGeneration(f.projectId, 'episode-a');
  if (!generation?.basis) throw new Error('TEST actual completed publication generation missing');
  publishedGeneration = generation.generation;
});

test('binds the actual accepted annotation to one author-native map property with a real applied receipt', async () => {
  if (publishedGeneration === undefined)
    throw new Error('TEST preceding actual publication is required');
  const authored = await f.native.openAuthoredRead(),
    signal = new AbortController().signal,
    work = new AtlasReadWork(signal);
  const registration = readPackageBOrdinalDomainRegistrations(f.root);
  let guards: { current(): void; sources(): void } | undefined;
  const publication = await f.host.readAtlasSourceUpdatePublication(
    {
      expectedSource: registration.source,
      episodeId: 'episode-a',
      generation: publishedGeneration,
    },
    { work, signal, assertCurrent: authored.assertCurrent },
    (current, sources) => {
      guards = { current, sources };
    },
  );
  if (!guards) throw new Error('TEST actual accepted publication final guards missing');
  guards.current();
  guards.sources();
  const annotation = publication.sourceAnnotations?.find(
    (value) => value.cognition?.characterSubjectId === 'a',
  );
  if (!annotation?.cognition) throw new Error('TEST real accepted cognition annotation missing');
  expect(annotation.cognition.claim).toEqual({
    subjectId: 'existing-location-castle',
    path: '/destroyed',
    value: true,
  });
  expect(annotation.cognition.acquisition?.time?.value).toEqual({
    kind: 'exact',
    tick: '3',
    quantum: '1',
  });
  expect(annotation.cognition.disclosure?.time?.value).toEqual({
    kind: 'exact',
    tick: '3',
    quantum: '1',
  });
  const command = makeAtlasCommand(
    authored.workspace,
    {
      projectId: f.projectId,
      operationId: 'belief-author-map-fixture',
      actor: { id: f.native.actorId, kind: 'author' },
    },
    [
      {
        op: 'put',
        collection: 'domains',
        id: 'd',
        value: {
          domainId: 'd',
          version: 0,
          title: 'Plane',
          dimension: 2,
          geometryKind: 'plane',
          ruleRefs: [],
          capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
        },
      },
      {
        op: 'put',
        collection: 'objects',
        id: 'castle',
        value: {
          objectId: 'castle',
          version: 0,
          title: 'Unproved private author title',
          kind: 'building',
          domainId: 'd',
          locationId: 'canonical-castle',
          adoption: 'adopted',
          geometry: { type: 'point', point: { x: 123, y: 456 } },
          properties: { destroyed: true, secret: 'Unproved unrelated property' },
          sourceRefs: [
            {
              authority: 'closure:atlas-cognition',
              id: annotation.id,
              revision: String(publication.generation),
              payload: {
                episodeId: publication.episodeId,
                annotationId: annotation.id,
                target: {
                  collection: 'objects',
                  id: 'castle',
                  field: { kind: 'property', key: 'destroyed' },
                },
                claim: cloneJson(annotation.cognition.claim),
              },
            },
          ],
        },
      },
    ],
  );
  expect(await f.native.execute({ kind: 'edit', command })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 1 } },
  });
  acceptedField = {
    annotationId: annotation.id,
    generation: publication.generation,
    product: atlasSourceRef(publication.product),
    registrationSource: atlasSourceRef(registration.source),
  };
  authoredRevision = 1;
});

test('withholds the actual T3 belief at T2 in a normal native scene result and the next writing model wire', async () => {
  const result = await writingTurn('2', 't2');
  expect(result.outcome.status, JSON.stringify(result)).toBe('completed');
  expect(result.observedNextModel).toBe(true);
  if (!result.sceneOutput) throw new Error('TEST actual T2 ToolResult output missing');
  const scene: AgentScene = JSON.parse(result.sceneOutput);
  expect(scene.mapRevision).toBe(authoredRevision);
  expect(scene.items).toEqual([]);
  expect(scene.passages).toEqual([]);
  expect(scene.beliefFields).toEqual([]);
  expect(scene.characterKnowledge).toBe('unknown');
  expect(result.wire).toContain(result.sceneOutput);
  expect(JSON.stringify(actualAnswer(result.outcome))).toContain(
    'no independently qualified belief field',
  );
  t2Output = result.sceneOutput;
});

test('delivers only the actual accepted T3 property and evidence through ToolResult JSON to the next writing model', async () => {
  if (!t2Output || !acceptedField)
    throw new Error('TEST preceding actual T2 and publication results are required');
  const result = await writingTurn('3', 't3');
  expect(result.outcome.status, JSON.stringify(result)).toBe('completed');
  expect(result.observedNextModel).toBe(true);
  if (!result.sceneOutput) throw new Error('TEST actual T3 ToolResult output missing');
  const scene: AgentScene = JSON.parse(result.sceneOutput);
  expect(scene.mapRevision).toBe(authoredRevision);
  expect(scene.items).toEqual([]);
  expect(scene.passages).toEqual([]);
  expect(scene.characterKnowledge).toBe('unknown');
  expect(scene.beliefFields).toHaveLength(1);
  const field = scene.beliefFields[0];
  expect(field).toMatchObject({
    target: { collection: 'objects', id: 'castle', locationId: 'canonical-castle' },
    field: { kind: 'property', key: 'destroyed' },
    value: true,
    domain: 'character-belief',
  });
  expect(Object.keys(field).sort()).toEqual([
    'domain',
    'field',
    'sourceVersions',
    'target',
    'value',
  ]);
  expect(field.sourceVersions.length).toBeGreaterThan(0);
  expect(field.sourceVersions).toContainEqual(acceptedField.product);
  expect(field.sourceVersions).toContainEqual(acceptedField.registrationSource);
  expect(result.sceneOutput).not.toContain('Unproved private author title');
  expect(result.sceneOutput).not.toContain('Unproved unrelated property');
  expect(field).not.toHaveProperty('geometry');
  expect(field).not.toHaveProperty('title');
  expect(result.wire).toContain(result.sceneOutput);
  const answer = JSON.stringify(actualAnswer(result.outcome));
  expect(answer).toContain(`map revision ${scene.mapRevision}`);
  expect(answer).toContain('destroyed=true');
  expect(answer).toContain(field.sourceVersions[0].id);
  t3Field = field;
  t3Output = result.sceneOutput;
});

test('refuses the changed actual accepted source on a fresh native turn without sending stale belief success to a model', async () => {
  if (!t3Output || !t3Field?.sourceVersions.length)
    throw new Error('TEST preceding actual T3 field evidence is required');
  writeFileSync(
    path.join(f.root, 'chapters/chapter-a.md'),
    'The real accepted cognition source has changed.',
  );
  const result = await writingTurn('3', 'changed-source');
  expect(result.sceneOutput).toBeUndefined();
  // The accepted publication reader reconstructs its actual chapter-a annotation;
  // annotationFrame rejects the changed chapter bytes before delivering fields.
  // Budget, timeout, abort, owner and ancestor failures cannot satisfy this proof.
  const refusals = [result.refusalReason, ...result.errors].filter(
    (reason): reason is string => reason !== undefined,
  );
  expect(refusals, JSON.stringify(result)).toEqual(['source-annotation-source-changed']);
  expect(result.wire).not.toContain(t3Output);
  for (const output of result.wire) {
    let value: unknown;
    try {
      value = JSON.parse(output);
    } catch {
      continue;
    }
    expect(value).not.toMatchObject({
      beliefFields: [{ field: { key: 'destroyed' }, value: true }],
    });
  }
});
