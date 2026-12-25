import path from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { setPromptsBaseDir } from '@closure/desktop-agent';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { projectDocumentSchema, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';

let readDispatch:
  | (() => {
      model: string;
      text: string;
      finishReason: 'tool_use' | 'stop';
      usage: { promptTokens: number; completionTokens: number; totalTokens: number };
      toolCalls?: { id: string; name: string; arguments: string }[];
    })
  | undefined;
const fixture = vi.hoisted(() => ({ home: '', completions: 0 }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({}),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => ({
    keyId: 'owned',
    modelId: 'bounded',
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('fixture-provider-forbidden');
  },
  handleGenerateTextStream: () => {
    throw new Error('fixture-provider-forbidden');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  latestPublishedWorldGeneration,
  upsertWorldSubject,
} from '../main/db/worldStateRepository';
import { observeSourceLive, resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeSourceUpdateAction } from '../main/runtime/piDurable/sourceUpdateActions';
import { rmBestEffort } from './rmBestEffort';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import { readPackageBOrdinalDomainRegistrations } from '../main/narrativeTime/packageBOrdinalDomains';
import { openAtlasNativeRead } from '../main/atlas/nativeRead';
import {
  AtlasService,
  FiniteAtlasQueryAdapter,
  createEmptyAtlas,
  applyAtlasCommand,
  makeAtlasCommand,
  type AtlasWorkspace,
  type AuthorityRef,
} from '@closure/shared-contracts/atlas';
import type { NativeReadContextQuestion } from '@closure/shared-contracts';

let current: ClosureDialogueHost | undefined, root: string | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
  if (root) revokePath(root);
  root = undefined;
  closeDb();
  resetSqliteVecState();
  if (fixture.home) rmBestEffort(fixture.home);
  fixture.completions = 0;
  readDispatch = undefined;
});

/** Existing native source-update fixture pattern. Only original axis completions
 * are deterministic; publisher/author writes/occurrences/acceptance/FS/SQL are real. */
async function publishedOriginal(timed = false, unregisteredDomain = false) {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'graph-actual-publisher-'));
  mkdirSync(path.join(fixture.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  root = path.join(fixture.home, 'work');
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  allowPath(root);
  const projectPath = root;
  const empty = createEmptyProjectDocument('Graph accepted publisher');
  const domain = { workId: empty.meta.id, domainId: 'actual-story', revision: '1' };
  const chapterIds = timed ? ['a', 'b'] : ['a'];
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
    a: 'At beat 2 A trusts B; at beat 3 A withdraws trust.',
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
  // Real existing card mappings exercise the publisher's canonical remap after
  // extractor normalization; accepted targets must bind the actually inserted row.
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
      if (readDispatch) return readDispatch();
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
        timed && ['relational', 'cognitive'].includes(axis)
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
                            text: later ? 'beat 100' : patch.op === 'remove' ? 'beat 3' : 'beat 2',
                            unit: 'beat',
                            precision: 'ordinal',
                          },
                          value: {
                            kind: 'exact',
                            tick: later ? '100' : patch.op === 'remove' ? '3' : '2',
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
          subjects: ['a', 'b'].map((id) => ({
            id: `character:world-${id}`,
            type: 'character',
            sourceCardId: id,
          })),
          patches,
          ...(sourceAnnotations ? { sourceAnnotations } : {}),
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
          runPlan: { planId: 'graph-actual-time-fixture' },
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
  await publish('graph-actual-time-publisher');
  return { projectPath, projectId, host, document, publish };
}

it('atlas native actual T3 uses genuine accepted publisher and ordinary original then refuses changed source and forged locators', async () => {
  const f = await publishedOriginal(true),
    domain = readPackageBOrdinalDomainRegistrations(f.projectPath).registrations[0];
  expect(f.document.meta.id).toMatch(/^[0-9a-f-]{36}$/);
  const points: boolean[] = [];
  for (const point of ['2', '3']) {
    const operation = {
      projectPath: f.projectPath,
      sessionId: 'atlas-native-' + point,
      originalRequestId: 'atlas-read-' + point,
    };
    const choices: NativeReadContextQuestion['choices'] = [
      {
        episodeId: 'episode-b',
        selection: {
          version: 1,
          hBoundary: 'target-chapter',
          pov: 'author',
          ordinalDomainRef: domain,
          ordinalPoint: point,
        },
      },
    ];
    const params = { question: 'Choose the actual map reading point', readContextChoices: choices };
    const tools = ['ask_author', 'atlas_context'].map((id) => ({
      id,
      description: id,
      parametersJson: { type: 'object' },
    }));
    let rounds = 0,
      observed = false,
      toolFailure: unknown;
    readDispatch = () => {
      rounds++;
      return {
        model: 'bounded',
        text: 'Finite map context',
        finishReason: rounds < 3 ? 'tool_use' : 'stop',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        ...(rounds < 3
          ? {
              toolCalls: [
                {
                  id: 'atlas-' + rounds,
                  name: rounds === 1 ? 'ask_author' : 'atlas_context',
                  arguments: JSON.stringify(rounds === 1 ? params : {}),
                },
              ],
            }
          : {}),
      };
    };
    const capture = captureNativeAuthorOperation(
      { projectPath: f.projectPath, permissionMode: 'discussion', tools, roleToolCandidates: {} },
      { planId: 'atlas-temporal-native' },
      () => ({ ceilingTokens: 1000000 }),
    );
    if (!capture) throw new Error('actual-original-capture-required');
    captureNativeOrdinarySource(capture, f.projectPath);
    const outcome = await f.host.ports.runNativeTurn(
      {
        ...operation,
        requestId: operation.originalRequestId,
        userContent: 'Read the castle at the selected time.',
        permissionMode: 'discussion',
        modelRef: { keyId: 'owned', modelId: 'bounded' },
        tools,
        operationCapture: capture,
        runPlan: { planId: 'atlas-temporal-native' },
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent() {},
      },
      async (call) => {
        try {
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
              questionId: 'read-context:atlas',
              choices,
            });
            const answer = {
              kind: 'candidate' as const,
              index: 0,
              text: question.candidates[0].headline,
            };
            await f.host.ports.answerNativeReadContextQuestion!({
              projectPath: f.projectPath,
              sessionId: operation.sessionId,
              ref: question.ref,
              answer,
            });
            return { output: 'Exact native scope selected', metadata: { authorAnswer: answer } };
          }
          const resolve = async () => {
            const read = await f.host.ports.readNativeReadContext!({
              ...operation,
              source: 'ordinary',
              toolOccurrence: occurrence,
            });
            if (read.status !== 'qualified') throw new Error(read.reason);
            return read.context;
          };
          // Directly opened actual host is intentionally not registered globally.
          // Retain its SAME real ordinary bookend in the validator instead of asking
          // a separate registry to find this host.
          const original = f.host.captureOriginalRequestBookend({
            ...operation,
            toolOccurrence: occurrence,
          });
          original.assertCurrent();
          const context = await resolve();
          original.assertCurrent();
          const read = await openAtlasNativeRead({
            projectId: f.projectId,
            selection: {},
            host: {
              projectDir: f.projectPath,
              sessionId: operation.sessionId,
              params: {},
              abort: new AbortController().signal,
              readContext: context,
              validateReadContext: async () => {
                original.assertCurrent();
                expect(await resolve()).toEqual(context);
                original.assertCurrent();
              },
            },
            readAcceptedPublication: (selector, original, finalRead) =>
              f.host.readAtlasSourceUpdatePublication(selector, original, finalRead),
          });
          const actual = read.actual!.times.find((value) => value.point === '3')!;
          expect(actual).toBeDefined();
          const eventRef: AuthorityRef = {
            authority: 'closure:world-patch',
            id: actual.patchId,
            revision: String(actual.witness.generation),
            payload: {
              episodeId: actual.witness.episodeId,
              generation: actual.witness.generation,
              annotationId: actual.witness.annotationId,
            },
          };
          const qualificationRef: AuthorityRef = {
            authority: 'closure:actual-ordinal',
            id: actual.witness.annotationId,
            revision: actual.ordinalDomainRef.revision,
            payload: { domain: actual.ordinalDomainRef, point: actual.point },
          };
          const base = createEmptyAtlas(f.projectId);
          base.domains.d = {
            version: 0,
            domainId: 'd',
            title: 'Plane',
            dimension: 2,
            geometryKind: 'plane',
            capabilities: { read: true, write: true, compute: ['route'], generate: [], render: [] },
            ruleRefs: [],
          };
          base.objects.castle = {
            objectId: 'castle',
            version: 0,
            title: 'Atlas-local stale label',
            locationId: 'canonical-castle',
            kind: 'building',
            domainId: 'd',
            adoption: 'adopted',
            authored: true,
            sourceRefs: [],
            properties: { destroyed: false },
          };
          // Pure authored-map input; the real native original/publisher/source/time proof above is under test.
          const command = {
            ...makeAtlasCommand(
              base,
              {
                projectId: f.projectId,
                operationId: 'destroy',
                actor: { id: 'author', kind: 'author' },
              },
              [],
              'story_change',
            ),
            eventRef,
            qualificationRef,
            storyPatches: [
              {
                collection: 'objects' as const,
                id: 'castle',
                version: 0,
                fields: {},
                properties: { destroyed: { before: false, after: true } },
              },
            ],
          };
          let workspace: AtlasWorkspace = applyAtlasCommand(base, command, {
            check: () => [],
          }).workspace;
          const service = new AtlasService(
            {
              read: async () => workspace,
              transact: async () => {
                throw new Error('read-only map input');
              },
            },
            read.qualification,
            undefined,
            new FiniteAtlasQueryAdapter(),
          );
          const scene = await service.describeScene(read.scope);
          expect(scene.items).toHaveLength(1);
          expect(scene.evaluatedScope).toEqual(read.scope);
          expect(scene.items[0]).toMatchObject({
            objectId: 'castle',
            locationId: 'canonical-castle',
            title: 'Current canonical castle',
          });
          points.push(scene.items[0].properties!.destroyed === true);
          const route = await service.query('route', read.scope, {
            fromObjectId: 'castle',
            toObjectId: 'castle',
            metric: 'hops',
          });
          expect(route).toMatchObject({ revision: workspace.revision, evaluatedScope: read.scope });
          expect(route).not.toMatchObject({ status: 'unsupported' });
          workspace = structuredClone(workspace);
          workspace.history[0].qualificationRef!.revision = 'unregistered';
          expect((await service.read('objects', read.scope)).items).toHaveLength(0);
          workspace.history[0].qualificationRef = qualificationRef;
          workspace.history[0].eventRef!.id = 'not-a-published-patch';
          expect((await service.read('objects', read.scope)).items).toHaveLength(0);
          const foreign = {
            ...read.scope,
            storyCut: { ...read.scope.storyCut!, id: 'another-native-original' },
          };
          await expect(service.read('objects', foreign)).rejects.toThrow(
            'atlas-native-scope-mismatch',
          );
          if (point === '3') {
            // Faults apply only to this native fixture's real persisted proof. The
            // accepted receipt must not qualify a replacement UUID or changed receipt.
            workspace.history[0].eventRef = eventRef;
            getDb()
              .prepare('UPDATE closure_world_patch SET id=? WHERE project_id=? AND id=?')
              .run(actual.patchId + '-replaced', f.projectId, actual.patchId);
            try {
              await expect(service.read('objects', read.scope)).rejects.toThrow();
            } finally {
              getDb()
                .prepare('UPDATE closure_world_patch SET id=? WHERE project_id=? AND id=?')
                .run(actual.patchId, f.projectId, actual.patchId + '-replaced');
            }
            const nativeDb = new Database(
              path.join(f.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
              { fileMustExist: true },
            );
            try {
              const receipts = z
                .array(z.object({ occurrence_key: z.string(), result_json: z.string() }))
                .parse(
                  nativeDb
                    .prepare(
                      "SELECT occurrence_key,result_json FROM closure_pi_occurrences WHERE json_type(result_json,'$.metadata.nativeWorldPatchBindings')='array' AND result_json LIKE ?",
                    )
                    .all('%' + actual.patchId + '%'),
                );
              expect(receipts).toHaveLength(1);
              nativeDb
                .prepare('UPDATE closure_pi_occurrences SET result_json=? WHERE occurrence_key=?')
                .run('{}', receipts[0].occurrence_key);
              try {
                await expect(service.read('objects', read.scope)).rejects.toThrow();
              } finally {
                nativeDb
                  .prepare('UPDATE closure_pi_occurrences SET result_json=? WHERE occurrence_key=?')
                  .run(receipts[0].result_json, receipts[0].occurrence_key);
              }
            } finally {
              nativeDb.close();
            }
            writeFileSync(
              path.join(f.projectPath, 'chapters/chapter-a.md'),
              'Changed actual source.',
            );
            await expect(read.assertCurrent()).rejects.toThrow();
          }
          observed = true;
          return { output: JSON.stringify(scene) };
        } catch (error) {
          toolFailure = error;
          throw error;
        }
      },
    );
    expect(
      observed,
      toolFailure instanceof Error ? toolFailure.stack : JSON.stringify(toolFailure),
    ).toBe(true);
    // A deliberate source mutation must also refuse the live turn's final guard.
    if (point === '3')
      expect(outcome).toEqual({
        status: 'error',
        error: 'unanswered: model_error: native-chapter-source-prior-chapter-drift',
      });
    else expect(outcome.status, JSON.stringify(outcome)).toBe('completed');
  }
  expect(points).toEqual([false, true]);
}, 90_000);
