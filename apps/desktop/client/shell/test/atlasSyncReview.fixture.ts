import { setExecuteToolFn } from '../../../agent/src/tool/remote';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { createEmptyAtlas } from '@closure/shared-contracts/atlas';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { IpcMainInvokeEvent } from 'electron';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, expect, vi } from 'vitest';
import {
  createWorkflowRuntime,
  registry,
  registerBuiltinTools,
  setPromptsBaseDir,
  setTaskSlotResolver,
} from '@closure/desktop-agent';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  projectDocumentSchema,
  stringifyFlatYaml,
  WORKSPACE_DIRECTORY_NAME,
  type TextGenerationResponse,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  home: process.env.HOME ?? '',
  completions: 0,
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      getPath: () => fixture.home,
      isPackaged: false,
      getVersion: () => '0.5.0',
    }),
    safeStorage: { isEncryptionAvailable: () => false },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: {
      handle: vi.fn(
        (name: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
          fixture.handlers.set(name, handler),
      ),
    },
    dialog: {},
    shell: {},
  };
});
vi.mock('../main/fs/projectWatcher', () => ({
  watchProject: vi.fn(),
  unwatchProject: vi.fn(),
  registerSelfWrite: vi.fn(),
}));
vi.mock('../main/db/assetCardsWatcher', () => ({
  startAssetCardsWatcher: vi.fn(),
  stopAssetCardsWatcher: vi.fn(),
}));
vi.mock('../main/db/settingMdWatcher', () => ({
  startSettingMdWatcher: vi.fn(),
  stopSettingMdWatcher: vi.fn(),
}));
vi.mock('../main/db/chapterChunkWatcher', () => ({
  startChapterChunkWatcher: vi.fn(),
  stopChapterChunkWatcher: vi.fn(),
}));
vi.mock('../main/db/materialWatcher', () => ({
  startProjectMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../main/ipc/projectOpenCoordinator', () => ({
  ensureProjectWatchSession: vi.fn(),
  cancelAllProjectOpenSessions: vi.fn(),
}));
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  latestPublishedWorldGeneration,
  upsertWorldSubject,
} from '../main/db/worldStateRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { type ClosureDialogueHost } from '../main/runtime/piDurable/dialogueHost';
import {
  ensureDialogueHost,
  closeDialogueHostsForProject,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
} from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeSourceUpdateAction } from '../main/runtime/piDurable/sourceUpdateActions';
import { rmBestEffort } from './rmBestEffort';
import { captureAuthorizedNativeProject } from '../main/core/nativeProjectAuthority';
import { registerProjectIpc } from '../main/ipc/projectIpc';

let current: ClosureDialogueHost | undefined, root: string | undefined;
afterEach(async () => {
  const unwatchFrame = {};
  await fixture.handlers.get('project:unwatch')?.({
    sender: { id: 0, mainFrame: unwatchFrame, isDestroyed: () => false },
    senderFrame: unwatchFrame,
  } as unknown as IpcMainInvokeEvent);
  if (root) await closeDialogueHostsForProject(root);
  current = undefined;
  vi.unstubAllGlobals();
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  _setModelConfigDirForTest(null);
  registry.__clearForTest();
  if (root) revokePath(root);
  root = undefined;
  closeDb();
  resetSqliteVecState();
  if (fixture.home) rmBestEffort(fixture.home);
  fixture.completions = 0;
});

/** Existing native source-update fixture pattern. Only original axis completions
 * are deterministic; publisher/author writes/occurrences/acceptance/FS/SQL are real. */
export async function publishedOriginal(
  timed = true,
  unregisteredDomain = false,
  noOutline = false,
  soleExit = false,
  unsupported = false,
) {
  fixture.home = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'atlas-context-publisher-')));
  mkdirSync(path.join(fixture.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  root = path.join(fixture.home, 'work');
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  allowPath(root);
  const projectPath = root;
  const empty = createEmptyProjectDocument('Atlas accepted publisher');
  const domain = { workId: empty.meta.id, domainId: 'actual-story', revision: '1' };
  const chapterIds = noOutline ? [] : timed ? ['a', 'b'] : ['a'];
  const document = projectDocumentSchema.parse({
    ...empty,
    episode_outlines: chapterIds.map((id, index) => ({ id: `episode-${id}`, index, title: id })),
    novel: {
      chapters: chapterIds.map((id, index) => ({
        id: `chapter-${id}`,
        title: id,
        sort_order: index,
        sections: [
          { id: `section-${id}`, sort_order: 0, content_file: `chapters/chapter-${id}.md` },
        ],
      })),
    },
    ...(timed
      ? {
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
                  domain,
                  original: { text: 'Registered beats', unit: 'beat', precision: 'ordinal' },
                  value: { kind: 'unknown', reason: 'registration-is-not-an-actual-point' },
                },
              ],
            },
          },
        }
      : {}),
    asset_cards: [
      ...['a', 'b'].map((id) => ({
        id,
        name: id,
        type: 'character',
        summary: '',
        status: 'active',
      })),
      {
        id: 'canonical-castle',
        name: 'Current canonical castle',
        type: 'location',
        summary: '',
        status: 'active',
      },
    ],
  });
  const bodies = {
    a:
      'At beat 2 A trusts B. At beat 3 A learns and reveals that the castle is destroyed.' +
      (soleExit ? ' The castle has only one exit, the front door.' : ''),
    b: 'At beat 100 A trusts B later. This chapter has no location reverse reference.',
  };
  saveProject(projectPath, document);
  for (const id of chapterIds)
    writeFileSync(
      path.join(projectPath, `chapters/chapter-${id}.md`),
      bodies[id as keyof typeof bodies],
    );
  const { projectId } = ensureProject({
    name: document.meta.name,
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });
  document.meta.project_id = projectId;
  saveProject(projectPath, document);
  // Real existing card mappings exercise the publisher's canonical remap after
  // extractor normalization; accepted targets must bind the actually inserted row.
  if (timed)
    upsertWorldSubject(projectId, {
      id: 'existing-location-castle',
      name: 'Castle',
      type: 'location',
      sourceCardId: 'canonical-castle',
      firstSeenStoryTime: 0,
    });
  if (timed)
    for (const id of ['a', 'b'])
      upsertWorldSubject(projectId, {
        id: `existing-character-${id}`,
        name: id,
        type: 'character',
        sourceCardId: id,
        firstSeenStoryTime: 0,
      });
  setPromptsBaseDir(path.resolve(import.meta.dirname, '../../../agent/prompts'));
  let start = 0,
    selectedChapters = chapterIds;
  const sourceAnswer = async (): Promise<TextGenerationResponse> => {
    fixture.completions++;
    const chapterId = selectedChapters[Math.floor((fixture.completions - start - 1) / 5)],
      later = chapterId === 'b';
    const axis = ['physical', 'cognitive', 'emotional', 'relational', 'factional'][
      (fixture.completions - start - 1) % 5
    ];
    const a = 'character:world-a',
      b = 'character:world-b';
    const patches = !timed
      ? [
          {
            subjectId: a,
            path: '/peer',
            op: 'replace',
            value: 'subject://b',
            grounding: 'A remembers B.',
          },
        ]
      : axis === 'physical'
        ? later
          ? []
          : [{ subjectId: 'location:world-castle', path: '/destroyed', op: 'replace', value: true }]
        : axis === 'relational'
          ? later
            ? [{ subjectId: a, path: '/future', op: 'replace', value: 'subject://b' }]
            : [
                { subjectId: a, path: '/affiliation', op: 'replace', value: 'subject://b' },
                { subjectId: a, path: '/mentor', op: 'replace', value: 'subject://b' },
                { subjectId: b, path: '/reverse', op: 'replace', value: 'subject://a' },
                { subjectId: a, path: '/affiliation', op: 'remove' },
                { subjectId: a, path: '/unknown-time', op: 'replace', value: 'subject://b' },
              ]
          : axis === 'cognitive'
            ? later
              ? [{ subjectId: a, path: '/future-belief', op: 'replace', value: 'subject://b' }]
              : [
                  { subjectId: a, path: '/belief', op: 'replace', value: 'subject://b' },
                  { subjectId: a, path: '/belief', op: 'remove' },
                  { subjectId: b, path: '/other-secret', op: 'replace', value: 'subject://a' },
                ]
            : [];
    const quote = bodies[chapterId as keyof typeof bodies];
    const source = { quote, bodyStart: 0, bodyEnd: quote.length };
    const sourceAnnotations =
      timed && ['physical', 'relational', 'cognitive'].includes(axis)
        ? patches.flatMap((patch, patchIndex) =>
            patch.path === '/unknown-time'
              ? []
              : [
                  {
                    id: `patch-time-${patchIndex}`,
                    source,
                    worldPatchTime: {
                      patchIndex,
                      time: {
                        domain: unregisteredDomain
                          ? { ...domain, revision: 'unregistered' }
                          : domain,
                        original: {
                          text: later
                            ? 'beat 100'
                            : patch.subjectId === 'location:world-castle' || patch.op === 'remove'
                              ? 'beat 3'
                              : 'beat 2',
                          unit: 'beat',
                          precision: 'ordinal',
                        },
                        value: {
                          kind: 'exact',
                          tick: later
                            ? '100'
                            : patch.subjectId === 'location:world-castle' || patch.op === 'remove'
                              ? '3'
                              : '2',
                          quantum: '1',
                        },
                        source,
                        basisRefs: [],
                      },
                    },
                  },
                ],
          )
        : undefined;
    return {
      model: 'bounded',
      finishReason: 'stop',
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      text: JSON.stringify({
        storyTime: later ? 1 : 200,
        title: 'Explicit original axis answer',
        subjects: [
          ...['a', 'b'].map((id) => ({
            id: `character:world-${id}`,
            type: 'character',
            sourceCardId: id,
          })),
          { id: 'location:world-castle', type: 'location', sourceCardId: 'canonical-castle' },
        ],
        patches,
        ...(sourceAnnotations
          ? {
              sourceAnnotations: [
                ...sourceAnnotations,
                ...(axis === 'cognitive' && !later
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
                          acquisition: {
                            source,
                            time: {
                              domain,
                              original: { text: 'beat 3', unit: 'beat', precision: 'ordinal' },
                              value: { kind: 'exact', tick: '3', quantum: '1' },
                              source,
                              basisRefs: [],
                            },
                          },
                          disclosure: {
                            source,
                            time: {
                              domain,
                              original: { text: 'beat 3', unit: 'beat', precision: 'ordinal' },
                              value: { kind: 'exact', tick: '3', quantum: '1' },
                              source,
                              basisRefs: [],
                            },
                          },
                        },
                      },
                    ]
                  : []),
              ],
            }
          : {}),
      }),
    };
  };
  const modelDir = path.join(fixture.home, WORKSPACE_DIRECTORY_NAME, 'model');
  mkdirSync(path.join(modelDir, 'keys'), { recursive: true });
  _setModelConfigDirForTest(modelDir);
  writeFileSync(
    path.join(modelDir, 'keys', 'owned.yaml'),
    stringifyFlatYaml({
      id: 'owned',
      name: 'Controlled transport',
      protocol: 'openai-compatible',
      baseUrl: 'http://controlled.invalid/v1',
      apiKey: 'TEST isolated transport only',
      'models.0.id': 'bounded',
      'models.0.alias': 'bounded',
      'models.0.capability': 'text',
      'models.0.enabled': true,
      'models.0.defaults.contextWindow': 100000,
      'models.0.defaults.maxOutputTokens': 4096,
    }),
  );
  writeFileSync(
    path.join(modelDir, 'keys', 'reader.yaml'),
    stringifyFlatYaml({
      id: 'reader',
      name: 'Controlled unsupported reader',
      protocol: 'anthropic-compatible',
      baseUrl: 'http://controlled.invalid/v1',
      apiKey: 'TEST isolated transport only',
      streamingDisabled: true,
      'models.0.id': 'bounded-anthropic',
      'models.0.alias': 'bounded-anthropic',
      'models.0.capability': 'text',
      'models.0.enabled': true,
      'models.0.defaults.contextWindow': 100000,
      'models.0.defaults.maxOutputTokens': 4096,
    }),
  );
  writeFileSync(
    path.join(modelDir, 'task-models.yaml'),
    stringifyFlatYaml({
      'review-judge.keyId': unsupported ? 'reader' : 'owned',
      'review-judge.modelId': unsupported ? 'bounded-anthropic' : 'bounded',
      'extraction.keyId': 'owned',
      'extraction.modelId': 'bounded',
    }),
  );
  setTaskSlotResolver((slot) => readModelConfigFromDisk().taskModels?.[slot]);
  expect(readModelConfigFromDisk().taskModels?.['review-judge']).toMatchObject({
    keyId: unsupported ? 'reader' : 'owned',
    modelId: unsupported ? 'bounded-anthropic' : 'bounded',
  });
  mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  writeFileSync(
    path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        owned: {
          version: 1,
          provenance: 'controlled finite transport',
          contextWindow: 100000,
          maxOutputTokens: 4096,
        },
        reader: {
          version: 1,
          provenance: 'controlled unsupported transport',
          contextWindow: 100000,
          maxOutputTokens: 4096,
        },
      },
    }),
  );
  const store = createFileRunBudgetPlanStore(projectPath, () => {}),
    runPlan = prepareNativeAuthorRunPlan(projectPath, store);
  let respond: (
    body: Record<string, unknown>,
  ) => TextGenerationResponse | Promise<TextGenerationResponse> = sourceAnswer;
  const physicalBodies: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect([
      'http://controlled.invalid/v1/chat/completions',
      'http://controlled.invalid/v1/messages',
    ]).toContain(`${url.origin}${url.pathname}`);
    if (typeof init?.body !== 'string')
      throw new Error('TEST actual serialized physical request required');
    physicalBodies.push(init.body);
    const body = JSON.parse(init.body) as Record<string, unknown>,
      answer = await respond(body);
    if (url.pathname.endsWith('/messages'))
      return new Response(
        JSON.stringify({
          id: 'controlled',
          type: 'message',
          role: 'assistant',
          model: 'bounded-anthropic',
          content: [
            ...(answer.text ? [{ type: 'text', text: answer.text }] : []),
            ...(answer.toolCalls ?? []).map((call) => ({
              type: 'tool_use',
              id: call.id,
              name: call.name,
              input: JSON.parse(call.arguments),
            })),
          ],
          stop_reason: answer.toolCalls?.length ? 'tool_use' : 'end_turn',
          usage: { input_tokens: 2, output_tokens: 1 },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    const message = {
      role: 'assistant',
      content: answer.text || null,
      ...(answer.toolCalls?.length
        ? {
            tool_calls: answer.toolCalls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          }
        : {}),
    };
    const finish = answer.toolCalls?.length
      ? 'tool_calls'
      : answer.finishReason === 'length'
        ? 'length'
        : 'stop';
    const usage = { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 };
    if (body.stream) {
      const delta = {
        role: 'assistant',
        ...(answer.text ? { content: answer.text } : {}),
        ...(answer.toolCalls?.length
          ? {
              tool_calls: answer.toolCalls.map((call, index) => ({
                index,
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.arguments },
              })),
            }
          : {}),
      };
      const chunks = [
        {
          id: 'controlled',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'bounded',
          choices: [{ index: 0, delta, finish_reason: null }],
        },
        {
          id: 'controlled',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'bounded',
          choices: [{ index: 0, delta: {}, finish_reason: finish }],
          usage,
        },
      ];
      return new Response(
        chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') +
          'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    return new Response(
      JSON.stringify({
        id: 'controlled',
        object: 'chat.completion',
        created: 1,
        model: 'bounded',
        choices: [{ index: 0, message, finish_reason: finish }],
        usage,
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  });
  current = await ensureDialogueHost(projectPath);
  const host = current;
  const publish = async (actionId: string, ids = chapterIds) => {
    start = fixture.completions;
    selectedChapters = ids;
    const input = {
      projectPath,
      actionId,
      chapterIds: ids.map((id) => `chapter-${id}`),
      stages: ['world' as const],
    };
    await captureNativeSourceUpdateAction(input, () =>
      captureNativeOperation(
        {
          projectPath,
          runPlan,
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
        store.resolve,
      ),
    );
    const prepared = await host.ports.prepareNativeSourceUpdate!(input);
    const completed = await host.ports.startNativeSourceUpdate!({
      operation: prepared.operation,
      expectedPacketHash: prepared.packetHash,
    });
    if (unregisteredDomain) {
      expect(completed.state).not.toBe('completed');
      expect(latestPublishedWorldGeneration(projectId, 'episode-a')?.basis).toBeUndefined();
      return;
    }
    expect(completed.state, JSON.stringify(completed.lastResult)).toBe('completed');
    expect(fixture.completions - start).toBe(ids.length * 5);
  };
  if (!noOutline) await publish('atlas-context-native-publisher');
  registerBuiltinTools();
  setExecuteToolFn((toolId, params, ctx) =>
    handleToolExecute({ toolId, params: params as Record<string, unknown>, ...ctx }),
  );
  const runtime = createWorkflowRuntime({ nativeDialogue: host.ports });
  return {
    projectPath,
    projectId,
    host,
    document,
    publish,
    runtime,
    runPlan,
    store,
    physicalBodies,
    bodies,
    respond(next: typeof respond) {
      respond = next;
    },
    providerCalls: () => fixture.completions,
    async installAtlas() {
      const frame = { url: 'file:///private-atlas-context/index.html' };
      const sender = Object.assign(new EventEmitter(), {
        id: 3901,
        mainFrame: frame,
        isDestroyed: () => false,
        getURL: () => frame.url,
        send: vi.fn(),
      });
      const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
      registerProjectIpc();
      await fixture.handlers.get('project:watch')!(event, projectPath);
      const capture = captureAuthorizedNativeProject(event, projectPath);
      return host.installAtlas({ projectId, capture });
    },
  };
}

/** Author map bytes are explicit fixture input. Native installation/read
 * originals, publisher, accepted receipts, source and scope proof remain real. */
export function mapInput(projectId: string) {
  const workspace = createEmptyAtlas(projectId);
  workspace.domains.d = {
    version: 0,
    domainId: 'd',
    title: 'Plane',
    dimension: 2,
    geometryKind: 'plane',
    ruleRefs: [],
    capabilities: { read: true, write: true, compute: ['route'], generate: [], render: [] },
  };
  workspace.objects.castle = {
    version: 0,
    objectId: 'castle',
    title: 'Unproved author title',
    kind: 'building',
    locationId: 'canonical-castle',
    domainId: 'd',
    geometry: { type: 'point', point: { x: 123, y: 456 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
    properties: { destroyed: false, secret: 'unproved property' },
  };
  return workspace;
}
