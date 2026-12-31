import {
  createEmptyAtlas,
  serializeAtlasDocument,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import type { AtlasContextOptions, AtlasContextSelection } from '../main/atlas/contextHost';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { IpcMainInvokeEvent } from 'electron';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, expect, vi } from 'vitest';
import { setPromptsBaseDir } from '@closure/desktop-agent';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { projectDocumentSchema, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  home: '',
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
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution')>();
  return {
    ...actual,
    resolveModel: () => ({
      keyId: 'owned',
      modelId: 'bounded',
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: 'text' as const,
    }),
  };
});
vi.mock('../main/ipc/modelGatewayIpc', async (original) => {
  const actual = await original<typeof import('../main/ipc/modelGatewayIpc')>();
  return {
    ...actual,
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: () => ({
      keyId: 'owned',
      modelId: 'bounded',
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: 'text' as const,
    }),
    handleGenerateText: () => {
      throw new Error('fixture-provider-forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('fixture-provider-forbidden');
    },
  };
});

import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  latestPublishedWorldGeneration,
  upsertWorldSubject,
} from '../main/db/worldStateRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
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
  await current?.close();
  current = undefined;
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
) {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'atlas-context-publisher-'));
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
    a: 'At beat 2 A trusts B. At beat 3 A learns and reveals that the castle is destroyed.',
    b: 'At beat 100 A trusts B later.',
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
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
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
            : [
                {
                  subjectId: 'location:world-castle',
                  path: '/destroyed',
                  op: 'replace',
                  value: true,
                },
              ]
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
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'existing-source-update-fixture',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  // Existing native-host fixture clock: filesystem/receipt/source checks remain
  // real, while repeated proof reads do not turn this into a lease timing test.
  const hostNow = Date.now();
  current = await openClosureDialogueHost({
    projectPath,
    gateway,
    now: () => hostNow,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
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
          runPlan: { planId: 'atlas-context-actual-fixture' },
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
        () => ({ ceilingTokens: 1000000 }),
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
  return {
    projectPath,
    projectId,
    host,
    document,
    publish,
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
export function seed(projectPath: string, workspace: AtlasWorkspace) {
  mkdirSync(path.join(projectPath, 'maps'), { recursive: true });
  writeFileSync(path.join(projectPath, 'maps', 'atlas.json'), serializeAtlasDocument(workspace));
}
export function selection(
  options: AtlasContextOptions,
  point: string,
  pov: 'author' | 'character',
): AtlasContextSelection {
  const time = options.times.find(
    (value) => value.kind === 'actual-ordinal' && value.point === point,
  );
  const viewpoint = options.viewpoints.find(
    (value) => value.kind === pov && (value.kind !== 'character' || value.cardId === 'a'),
  );
  if (!time || !viewpoint || !options.selectedHorizonId)
    throw new Error('actual-selected-members-required');
  return {
    optionsRevision: options.optionsRevision,
    horizonId: options.selectedHorizonId,
    timeId: time.id,
    viewpointId: viewpoint.id,
    includePlans: false,
    includeCandidates: false,
  };
}
