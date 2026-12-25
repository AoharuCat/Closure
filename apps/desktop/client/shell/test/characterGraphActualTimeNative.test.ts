import path from 'node:path';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { setPromptsBaseDir } from '@closure/desktop-agent';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  assetCardTypeSchema,
  CARD_TEMPORAL_STATE_LIMITS,
  projectDocumentSchema,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { CHARACTER_GRAPH_LIMITS } from '../main/characterGraph/context';
import { exportGraphProjection } from '../../ui/src/features/characterGraph/domain/selectors';
import { createCharacterGraphNavigationDelivery } from '../main/characterGraph/navigationDelivery';
import * as cardTemporalRead from '../main/characterGraph/cardTemporalState';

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
});

/** Existing native source-update fixture pattern. Only original axis completions
 * are deterministic; publisher/author writes/occurrences/acceptance/FS/SQL are real. */
async function publishedOriginal(timed = false, unregisteredDomain = false, genericCards = false) {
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
      ...(genericCards
        ? assetCardTypeSchema.options
            .filter((type) => type !== 'character')
            .map((type) => ({
              id: `card-${type}`,
              name: 'same name',
              type,
              status: 'active',
              details: { futureSecret: 'author profile never enters temporal state' },
            }))
        : []),
    ],
  });
  const bodies = {
    a:
      'At beat 2 A trusts B; at beat 3 A withdraws trust.' +
      (genericCards
        ? assetCardTypeSchema.options
            .filter((type) => type !== 'character')
            .map((type) => ` At beat 2 ${type} has condition established-${type}.`)
            .join('')
        : ''),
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
  if (genericCards)
    for (const card of document.asset_cards ?? [])
      if (card.type !== 'character')
        upsertWorldSubject(projectId, {
          id: `subject-${card.type}`,
          name: card.name,
          type: card.type,
          sourceCardId: card.id,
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
              value: `subject://${b}`,
              grounding: 'A remembers B.',
            },
          ]
        : axis === 'relational'
          ? later
            ? [{ subjectId: a, path: '/future', op: 'replace', value: `subject://${b}` }]
            : [
                { subjectId: a, path: '/affiliation', op: 'replace', value: `subject://${b}` },
                { subjectId: a, path: '/mentor', op: 'replace', value: `subject://${b}` },
                { subjectId: b, path: '/reverse', op: 'replace', value: `subject://${a}` },
                { subjectId: a, path: '/affiliation', op: 'remove' },
                { subjectId: a, path: '/unknown-time', op: 'replace', value: `subject://${b}` },
              ]
          : genericCards && axis === 'physical' && !later
            ? assetCardTypeSchema.options
                .filter((type) => type !== 'character')
                .map((type) => ({
                  subjectId: `${type}:temporal`,
                  path: '/condition',
                  op: 'replace',
                  value: `established-${type}`,
                }))
            : axis === 'cognitive'
              ? later
                ? [{ subjectId: a, path: '/future-belief', op: 'replace', value: `subject://${b}` }]
                : [
                    { subjectId: a, path: '/belief', op: 'replace', value: `subject://${b}` },
                    { subjectId: a, path: '/belief', op: 'remove' },
                    { subjectId: b, path: '/other-secret', op: 'replace', value: `subject://${a}` },
                  ]
              : [];
      const quote = bodies[chapterId as keyof typeof bodies];
      const source = { quote, bodyStart: 0, bodyEnd: quote.length };
      const sourceAnnotations =
        timed &&
        (['relational', 'cognitive'].includes(axis) || (genericCards && axis === 'physical'))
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
      const annotations = genericCards
        ? sourceAnnotations?.map((annotation) => ({
            ...annotation,
            worldPatch: {
              patchIndex: annotation.worldPatchTime.patchIndex,
              time: annotation.worldPatchTime.time,
              domain: axis === 'cognitive' ? 'character-belief' : 'world-fact',
              ...(axis === 'cognitive'
                ? { perspectiveSubjectId: patches[annotation.worldPatchTime.patchIndex]!.subjectId }
                : {}),
            },
          }))
        : sourceAnnotations;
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
            ...(genericCards
              ? assetCardTypeSchema.options
                  .filter((type) => type !== 'character')
                  .map((type) => ({
                    id: `${type}:temporal`,
                    type,
                    sourceCardId: `card-${type}`,
                  }))
              : []),
          ],
          patches,
          ...(annotations ? { sourceAnnotations: annotations } : {}),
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

async function installGraph(f: Awaited<ReturnType<typeof publishedOriginal>>) {
  const signal = new AbortController().signal;
  return await f.host.installCharacterGraph({
    projectId: f.projectId,
    openNavigation: createCharacterGraphNavigationDelivery({
      projectId: f.projectId,
      projectPath: f.projectPath,
      assertCurrent() {
        const current = resolveProjectWorkIdentity(f.projectPath);
        if (!current.ok || current.identity.registryId !== f.projectId)
          throw new Error('fixture-project-replaced');
      },
    }),
    capture: {
      projectPath: f.projectPath,
      signal,
      assertCurrent() {
        const identity = resolveProjectWorkIdentity(f.projectPath);
        if (!identity.ok || identity.identity.registryId !== f.projectId)
          throw new Error('fixture-project-replaced');
      },
    },
  });
}

it('reopens the real completed automatic publisher through the existing author source supplier', async () => {
  const f = await publishedOriginal();
  const generation = latestPublishedWorldGeneration(f.projectId, 'episode-a')!;
  const observed = observeSourceLive(f.projectPath, {
    work: { namespace: 'project', registryId: f.projectId, workId: f.document.meta.id },
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!observed.ok) throw new Error(observed.message);
  let finalRead: (() => void) | undefined;
  const publication = await f.host.readAuthorSourceUpdatePublication(
    {
      expectedSource: observed.observation.ref,
      episodeId: 'episode-a',
      generation: generation.generation,
    },
    {
      source: 'user',
      signal: new AbortController().signal,
      assertCurrent: async () => {
        const identity = resolveProjectWorkIdentity(f.projectPath);
        if (!identity.ok || identity.identity.registryId !== f.projectId)
          throw new Error('fixture-current-project-changed');
      },
    },
    (guard) => {
      finalRead = guard;
    },
  );
  expect(publication.product).toMatchObject({
    domain: 'world-generation',
    sourceId: 'episode-a',
    revision: `${generation.generation}:published`,
  });
  expect(publication.answers.steps).toHaveLength(5);
  expect(publication.publication.receipt.kind).toBe('native-chapter-source-mutation');
  expect(publication.qualification.status).toBe('current');
  expect(finalRead).toBeDefined();
  finalRead!();
  expect(fixture.completions).toBe(5);
  const signal = new AbortController().signal,
    graph = await installGraph(f);
  const initial = await graph.readSelectionOptions({ mode: 'history' }, { signal });
  const options = await graph.readSelectionOptions(
    {
      mode: 'history',
      horizonId: initial.horizons.find((item) => item.boundary === 'through-published-episode')!.id,
    },
    { signal },
  );
  expect(options.times.filter((item) => item.kind === 'actual-ordinal')).toEqual([]);
  expect(options.actualStoryTime.status).toBe('unavailable');
});

async function selectActualGraph(
  f: Awaited<ReturnType<typeof publishedOriginal>>,
  graph: Awaited<ReturnType<typeof installGraph>>,
  mode: 'history' | 'belief',
) {
  const signal = new AbortController().signal;
  const initial = await graph.readSelectionOptions({ mode }, { signal });
  const horizon = initial.horizons.find(
    (item) => item.episodeId === 'episode-b' && item.boundary === 'through-published-episode',
  )!;
  const options = await graph.readSelectionOptions({ mode, horizonId: horizon.id }, { signal });
  expect(options.actualStoryTime, JSON.stringify(options)).toEqual({ status: 'available' });
  expect(
    options.times
      .filter((item) => item.kind === 'actual-ordinal')
      .map((item) => item.point)
      .sort(),
  ).toEqual(['100', '2', '3']);
  const time = options.times.find((item) => item.kind === 'actual-ordinal' && item.point === '3')!;
  const viewpoint = options.viewpoints.find(
    (item) => item.kind === 'reader' || item.cardId === 'a',
  )!;
  const selected = await graph.selectContext(
    {
      projectId: f.projectId,
      requestId: `actual-${mode}`,
      mode,
      sourceRevision: options.sourceRevision,
      optionsRevision: options.optionsRevision,
      horizonId: horizon.id,
      timeId: time.id,
      viewpointId: viewpoint.id,
    },
    { signal },
  );
  if (selected.status !== 'available') throw new Error(selected.reason);
  expect(selected.options.times[0].value).toMatchObject({
    kind: 'actual-ordinal-bound',
    point: '3',
    ordinalDomainRef: { domainId: 'actual-story', revision: '1' },
  });
  const result = await graph.producer.query(
    {
      requestId: `query-${mode}`,
      context: selected.context,
      focusNodeIds: ['a'],
      direction: 'both',
      budget: CHARACTER_GRAPH_LIMITS,
    },
    { signal },
  );
  expect(Object.values(result.work).reduce((sum, value) => sum + value, 0)).toBeLessThanOrEqual(
    1200,
  );
  const exported = exportGraphProjection(result, await graph.readLayout({ signal }));
  expect(exported.result.context).toEqual(selected.context);
  return { result, context: selected.context };
}

it('uses real accepted actual ordinal times despite reversed legacy order for relational graphs', async () => {
  const f = await publishedOriginal(true),
    signal = new AbortController().signal;
  const source = observeSourceLive(f.projectPath, {
    work: { namespace: 'project', registryId: f.projectId, workId: f.document.meta.id },
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!source.ok) throw new Error(source.message);
  for (const id of ['a', 'b']) {
    const generation = latestPublishedWorldGeneration(f.projectId, `episode-${id}`)!;
    const accepted = await f.host.readAuthorSourceUpdatePublication(
      {
        expectedSource: source.observation.ref,
        episodeId: generation.episodeId,
        generation: generation.generation,
      },
      {
        source: 'user',
        signal,
        assertCurrent: async () => {
          const current = resolveProjectWorkIdentity(f.projectPath);
          if (!current.ok || current.identity.registryId !== f.projectId)
            throw new Error('fixture-project-replaced');
        },
      },
    );
    expect(accepted.sourceAnnotations?.some((item) => item.worldPatchTime)).toBe(true);
    expect(accepted.qualification.status).toBe('current');
  }
  const graph = await installGraph(f);
  const history = await selectActualGraph(f, graph, 'history');
  expect(history.result.nodes.map((node) => node.subjectId).sort()).toEqual([
    'existing-character-a',
    'existing-character-b',
  ]);
  expect(history.result.edges.map((edge) => edge.label).sort()).toEqual([
    '/affiliation',
    '/mentor',
    '/reverse',
  ]);
  expect(history.result.edges.find((edge) => edge.label === '/affiliation')?.evidenceState).toBe(
    'conflicting',
  );
  expect(history.result.completeness).toBe('partial');
  expect(
    history.result.diagnostics.some((item) => item.code === 'patch-actual-time-unavailable'),
  ).toBe(true);
  const evidence = history.result.edges
    .flatMap((edge) => edge.evidence)
    .find((item) => item.navigationRef)!;
  expect(
    await graph.producer.navigation.openEvidence(history.context, evidence, { signal }),
  ).toMatchObject({ status: 'ready', target: { kind: 'chapter', chapterId: 'chapter-a' } });
}, 120000);

it('uses real accepted actual ordinal times for the own cognitive graph despite reversed legacy order', async () => {
  const f = await publishedOriginal(true),
    graph = await installGraph(f);
  const belief = await selectActualGraph(f, graph, 'belief');
  expect(belief.result.edges.map((edge) => edge.label)).toEqual(['/belief']);
  expect(belief.result.edges[0].evidenceState).toBe('conflicting');
  expect(belief.result.edges[0].evidence.every((item) => item.navigationRef === undefined)).toBe(
    true,
  );
}, 120000);

it('keeps actual H options bounded and refuses replaced accepted UUIDs and changed source bytes', async () => {
  const f = await publishedOriginal(true),
    signal = new AbortController().signal,
    graph = await installGraph(f);
  const choose = async () => {
    const initial = await graph.readSelectionOptions({ mode: 'history' }, { signal });
    const horizon = initial.horizons.find(
      (item) => item.episodeId === 'episode-a' && item.boundary === 'through-published-episode',
    )!;
    const options = await graph.readSelectionOptions(
      { mode: 'history', horizonId: horizon.id },
      { signal },
    );
    expect(
      options.times
        .filter((item) => item.kind === 'actual-ordinal')
        .map((item) => item.point)
        .sort(),
    ).toEqual(['2', '3']);
    const time = options.times.find(
      (item) => item.kind === 'actual-ordinal' && item.point === '3',
    )!;
    const selected = await graph.selectContext(
      {
        projectId: f.projectId,
        requestId: 'bounded-h',
        mode: 'history',
        sourceRevision: options.sourceRevision,
        optionsRevision: options.optionsRevision,
        horizonId: horizon.id,
        timeId: time.id,
        viewpointId: options.viewpoints.find((item) => item.kind === 'reader')!.id,
      },
      { signal },
    );
    if (selected.status !== 'available') throw new Error(selected.reason);
    return selected.context;
  };
  const before = await choose();
  const query = (context: typeof before) =>
    graph.producer.query(
      {
        requestId: 'current-actual',
        context,
        focusNodeIds: ['a'],
        direction: 'both',
        budget: CHARACTER_GRAPH_LIMITS,
      },
      { signal },
    );
  await expect(
    graph.producer.query(
      {
        requestId: 'bounded-actual',
        context: before,
        focusNodeIds: ['a'],
        direction: 'both',
        budget: { ...CHARACTER_GRAPH_LIMITS, maxWork: 20 },
      },
      { signal },
    ),
  ).rejects.toThrow('character-graph-work-budget');
  const first = await query(before),
    evidence = first.edges.flatMap((edge) => edge.evidence).find((item) => item.navigationRef)!;
  // A negative persisted-row fault: the real accepted receipt still names its
  // original UUID. Replacing that ID must never attach the proof to another row.
  const row = getDb()
    .prepare(
      "SELECT p.id FROM closure_world_patch p JOIN closure_world_slice s ON s.project_id=p.project_id AND s.id=p.slice_id WHERE p.project_id=? AND s.episode_id='episode-a' AND p.axis='relational' LIMIT 1",
    )
    .get(f.projectId) as { id: string };
  const replacedId = `${row.id}-replaced`;
  getDb()
    .prepare('UPDATE closure_world_patch SET id=? WHERE project_id=? AND id=?')
    .run(replacedId, f.projectId, row.id);
  await expect(query(before)).rejects.toThrow('actual-time-published-patch-membership-changed');
  getDb()
    .prepare('UPDATE closure_world_patch SET id=? WHERE project_id=? AND id=?')
    .run(row.id, f.projectId, replacedId);
  const after = await choose();
  expect(after.projectionRevision).not.toEqual(before.projectionRevision);
  writeFileSync(
    path.join(f.projectPath, 'chapters/chapter-a.md'),
    'The source changed after the native selection.',
  );
  await expect(query(after)).rejects.toThrow();
  expect(await graph.producer.navigation.openEvidence(before, evidence, { signal })).toEqual({
    status: 'stale',
  });
}, 120000);

it('does not publish or offer a native actual time from an unregistered domain revision', async () => {
  const f = await publishedOriginal(true, true),
    signal = new AbortController().signal,
    graph = await installGraph(f);
  const initial = await graph.readSelectionOptions({ mode: 'history' }, { signal });
  expect(initial.horizons.some((item) => item.boundary === 'through-published-episode')).toBe(
    false,
  );
  const options = await graph.readSelectionOptions(
    { mode: 'history', horizonId: initial.horizons[0].id },
    { signal },
  );
  expect(options.times).toEqual([]);
  expect(options.actualStoryTime.status).toBe('unavailable');
  expect(options.unavailable).toContainEqual({
    axis: 'time',
    reason: 'selection-qualified-source-time-unavailable',
  });
}, 120000);

/** Selectors and reads use real native originals; no renderer-issued scope. */
async function selectTemporalCardContext(
  f: Awaited<ReturnType<typeof publishedOriginal>>,
  graph: Awaited<ReturnType<typeof installGraph>>,
  input: { point: string; episode?: string; mode?: 'history' | 'belief' },
) {
  const signal = new AbortController().signal,
    mode = input.mode ?? 'history';
  const initial = await graph.readSelectionOptions({ mode }, { signal });
  const horizon = initial.horizons.find(
    (item) =>
      item.episodeId === (input.episode ?? 'episode-b') &&
      item.boundary === 'through-published-episode',
  )!;
  const choices = await graph.readSelectionOptions({ mode, horizonId: horizon.id }, { signal });
  const time = choices.times.find(
    (item) => item.kind === 'actual-ordinal' && item.point === input.point,
  )!;
  const viewpoint = choices.viewpoints.find((item) =>
    mode === 'history' ? item.kind === 'reader' : item.kind === 'character' && item.cardId === 'a',
  )!;
  const selected = await graph.selectContext(
    {
      projectId: f.projectId,
      requestId: `card-selection-${input.point}-${mode}-${input.episode ?? 'b'}`,
      mode,
      sourceRevision: choices.sourceRevision,
      optionsRevision: choices.optionsRevision,
      horizonId: horizon.id,
      timeId: time.id,
      viewpointId: viewpoint.id,
    },
    { signal },
  );
  if (selected.status !== 'available') throw new Error(selected.reason);
  return selected.context;
}

it('reads all eight card types by stable subject identity without graph node admission or author profiles', async () => {
  const f = await publishedOriginal(true, false, true),
    signal = new AbortController().signal,
    graph = await installGraph(f);
  const context = await selectTemporalCardContext(f, graph, { point: '3' });
  const calls = fixture.completions;
  for (const type of assetCardTypeSchema.options) {
    const cardId = type === 'character' ? 'a' : `card-${type}`;
    const result = await graph.producer.readCardTemporalState(
      { requestId: `card-${type}`, context, cardId, budget: CARD_TEMPORAL_STATE_LIMITS },
      { signal },
    );
    if (result.status === 'unavailable') throw new Error(result.reason);
    expect(result.identity).toEqual({
      cardId,
      cardType: type,
      subjectId: type === 'character' ? 'existing-character-a' : `subject-${type}`,
      subjectType: type,
    });
    expect(result.scope.t).toMatchObject({
      kind: 'actual-ordinal-bound',
      point: '3',
      ordinalDomainRef: { domainId: 'actual-story', revision: '1' },
    });
    expect(result.history.length).toBeGreaterThan(0);
    expect(result.evidence.every((item) => item.evidence.navigationRef)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('futureSecret');
    expect(result.fields.some((field) => field.path === '/future')).toBe(false);
    if (type !== 'character')
      expect(result.fields.find((field) => field.path === '/condition')?.state).toEqual({
        condition: `established-${type}`,
      });
    else {
      const field = result.fields.find(
        (item) => item.path === '/affiliation' && item.domain === 'world-fact',
      )!;
      expect(field.history.map((item) => item.patch.op)).toEqual(['replace', 'remove']);
      expect(field.state).toEqual({});
      expect(result.evidence.some((item) => item.evidence.role === 'counterevidence')).toBe(true);
    }
    expect(Object.values(result.work).reduce((sum, value) => sum + value, 0)).toBeLessThanOrEqual(
      1200,
    );
  }
  expect(fixture.completions).toBe(calls);
}, 120000);

it('keeps author/legacy time and missing or ambiguous subject bridges explicitly unavailable', async () => {
  const f = await publishedOriginal(true, false, true),
    signal = new AbortController().signal,
    graph = await installGraph(f);
  const read = (context: Awaited<ReturnType<typeof selectTemporalCardContext>>, cardId: string) =>
    graph.producer.readCardTemporalState(
      {
        requestId: 'card-bridge',
        context,
        cardId,
        budget: CARD_TEMPORAL_STATE_LIMITS,
      },
      { signal },
    );
  const authored = await graph.bootstrap('authored', { signal });
  if (authored.status !== 'available') throw new Error(authored.reason);
  await expect(read(authored.context, 'a')).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'actual-time-required',
    scope: { t: { kind: 'unknown' } },
  });
  const initial = await graph.readSelectionOptions({ mode: 'history' }, { signal });
  const horizon = initial.horizons.find(
    (item) => item.episodeId === 'episode-b' && item.boundary === 'through-published-episode',
  )!;
  const choices = await graph.readSelectionOptions(
    { mode: 'history', horizonId: horizon.id },
    { signal },
  );
  // Native accepted source-update generations carry metadata dependencies, which
  // cannot establish a legacy storyTime read. Only accepted actual points qualify.
  expect(choices.times.some((item) => item.kind === 'legacy-record-order')).toBe(false);
  const context = await selectTemporalCardContext(f, graph, { point: '3' });
  await expect(read(context, 'same name')).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'card-identity-unavailable',
  });
  getDb()
    .prepare(
      "UPDATE closure_world_subject SET source_card_id=NULL WHERE project_id=? AND id='subject-prop'",
    )
    .run(f.projectId);
  await expect(read(context, 'card-prop')).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'card-subject-identity-unavailable',
  });
  upsertWorldSubject(f.projectId, {
    id: 'duplicate-rule',
    sourceCardId: 'card-rule',
    type: 'rule',
    firstSeenStoryTime: 0,
  });
  await expect(read(context, 'card-rule')).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'card-subject-identity-unavailable',
  });
  getDb()
    .prepare(
      "UPDATE closure_world_subject SET type='character' WHERE project_id=? AND id='subject-location'",
    )
    .run(f.projectId);
  await expect(read(context, 'card-location')).resolves.toMatchObject({
    status: 'unavailable',
    reason: 'card-subject-identity-unavailable',
  });
}, 120000);

it('retains exact H/T/POV and native evidence qualification, bounded history and source currentness', async () => {
  const f = await publishedOriginal(true, false, true),
    signal = new AbortController().signal,
    graph = await installGraph(f);
  const context = await selectTemporalCardContext(f, graph, { point: '2', episode: 'episode-a' });
  const input = {
    requestId: 'temporal-source',
    context,
    cardId: 'a',
    budget: CARD_TEMPORAL_STATE_LIMITS,
  };
  const result = await graph.producer.readCardTemporalState(input, { signal });
  if (result.status === 'unavailable') throw new Error(result.reason);
  expect(
    result.history.every(
      (item) => item.time?.value.kind === 'exact' && item.time.value.tick === '2',
    ),
  ).toBe(true);
  const first = result.fields.find(
    (field) => field.path === '/affiliation' && field.domain === 'world-fact',
  )!;
  expect(first.state).toEqual({ affiliation: 'subject://existing-character-b' });
  const evidence = result.evidence[0]!.evidence;
  expect((await graph.producer.navigation.openEvidence(context, evidence, { signal })).status).toBe(
    'ready',
  );
  const capped = await graph.producer.readCardTemporalState(
    { ...input, budget: { ...CARD_TEMPORAL_STATE_LIMITS, maxAssertions: 1 } },
    { signal },
  );
  if (capped.status === 'unavailable') throw new Error(capped.reason);
  expect(capped).toMatchObject({ status: 'partial', truncated: true, fields: [] });
  await expect(
    graph.producer.readCardTemporalState(
      { ...input, budget: { ...CARD_TEMPORAL_STATE_LIMITS, maxTokens: 1 } },
      { signal },
    ),
  ).resolves.toMatchObject({ status: 'unavailable', reason: 'card-response-budget' });
  await expect(
    graph.producer.readCardTemporalState(
      { ...input, budget: { ...CARD_TEMPORAL_STATE_LIMITS, maxWork: 1 } },
      { signal },
    ),
  ).resolves.toMatchObject({ status: 'unavailable', reason: 'card-work-budget' });
  const belief = await selectTemporalCardContext(f, graph, {
    point: '2',
    episode: 'episode-a',
    mode: 'belief',
  });
  // No accepted acquisition supports these candidate beliefs. Never use the author card instead.
  await expect(
    graph.producer.readCardTemporalState(
      { ...input, context: belief, cardId: 'card-prop' },
      { signal },
    ),
  ).resolves.toMatchObject({ status: 'unavailable', reason: 'qualified-card-state-unavailable' });
  const forged = { ...context, storyTimeRef: 'renderer-forged-cut' };
  await expect(
    graph.producer.readCardTemporalState({ ...input, context: forged }, { signal }),
  ).resolves.toMatchObject({ status: 'unavailable', reason: 'context-changed' });
  const read = cardTemporalRead.readCardTemporalState;
  const finalBoundary = vi
    .spyOn(cardTemporalRead, 'readCardTemporalState')
    .mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      // The helper really qualified the original publisher, spans and source scope.
      // Replacing the bytes as its promise settles must still fail the OUTER guard.
      writeFileSync(
        path.join(f.projectPath, 'chapters/chapter-a.md'),
        'Changed accepted source at final card delivery.',
      );
      return result;
    });
  try {
    await expect(graph.producer.readCardTemporalState(input, { signal })).rejects.toThrow();
    expect(finalBoundary).toHaveBeenCalledOnce();
  } finally {
    finalBoundary.mockRestore();
  }
  await expect(graph.producer.readCardTemporalState(input, { signal })).rejects.toThrow();
  expect(await graph.producer.navigation.openEvidence(context, evidence, { signal })).toEqual({
    status: 'stale',
  });
}, 120000);
