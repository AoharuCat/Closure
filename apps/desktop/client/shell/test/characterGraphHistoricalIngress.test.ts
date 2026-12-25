import path from 'node:path';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { projectDocumentSchema, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type {
  GraphContext,
  GraphRequest,
} from '@closure/shared-contracts/contracts/character-graph';
const environment = vi.hoisted(() => ({ home: process.env.APPDATA ?? '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => environment.home,
    default: { ...actual, homedir: () => environment.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => environment.home, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { publishWorldGeneration, upsertWorldSubject } from '../main/db/worldStateRepository';
import { observeSourceLive } from '../main/fs/sourceObserver';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { CHARACTER_GRAPH_LIMITS } from '../main/characterGraph/context';
import {
  CHARACTER_GRAPH_ACTION_KIND,
  installCharacterGraphNativeHost,
} from '../main/characterGraph/nativeOwner';
import { createCharacterGraphNavigationDelivery } from '../main/characterGraph/navigationDelivery';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { makeFauxModels, NO_RETRY_NO_COMPACTION } from './piDurable/piDurableFixture';
import { rmBestEffort } from './rmBestEffort';
import {
  exportGraphProjection,
  restoreGraphProjection,
} from '../../ui/src/features/characterGraph/domain/selectors';

const runtimes = new Set<ClosurePiDurableRuntime>(),
  homes: string[] = [];
const signal = () => new AbortController().signal;
afterEach(async () => {
  for (const runtime of runtimes) await runtime.close();
  runtimes.clear();
  closeDb();
  resetSqliteVecState();
  for (const home of homes.splice(0)) rmBestEffort(home);
});

async function fixture(publish = true, lastPublished = false) {
  environment.home = mkdtempSync(path.join(tmpdir(), 'graph-selected-original-'));
  homes.push(environment.home);
  mkdirSync(path.join(environment.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const root = path.join(environment.home, 'project');
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  allowPath(root);
  const episodes = lastPublished ? ['a', 'b'] : ['a', 'b', 'c'];
  const document = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Graph selected read'),
    episode_outlines: episodes.map((id, index) => ({ id: `ep-${id}`, index, title: id })),
    novel: {
      chapters: episodes.map((id, index) => ({
        id: `ch-${id}`,
        title: id,
        sort_order: index,
        sections: [{ id: `section-${id}`, sort_order: 0, content_file: `chapters/ch-${id}.md` }],
      })),
    },
    asset_cards: ['a', 'b', 'other'].map((id) => ({
      id,
      name: `current secret ${id}`,
      type: 'character',
      summary: '',
      status: 'active',
    })),
    relationship_graph: {
      version: 1,
      nodes: ['a', 'b', 'other'].map((id) => ({
        id: `node-${id}`,
        assetCardId: id,
        label: id,
        type: 'character',
      })),
      edges: [],
    },
  });
  saveProject(root, document);
  for (const id of ['a', 'b', 'c'])
    writeFileSync(path.join(root, `chapters/ch-${id}.md`), `Actual chapter ${id}.`);
  const { projectId } = ensureProject({
    name: document.meta.name,
    type: 'novel',
    path: root,
    localFingerprint: root,
  });
  for (const card of ['a', 'b', 'other'])
    upsertWorldSubject(projectId, {
      id: `world-${card}`,
      type: 'character',
      sourceCardId: card,
      firstSeenStoryTime: 0,
    });
  const source = observeSourceLive(root, {
    work: { namespace: 'project', registryId: projectId, workId: document.meta.id },
    domain: 'chapter-file',
    sourceId: 'ch-a',
  });
  if (!source.ok) throw new Error(source.message);
  const outcomes = {
    physical: { outcome: 'succeeded' },
    cognitive: { outcome: 'succeeded' },
    emotional: { outcome: 'succeeded' },
    relational: { outcome: 'succeeded' },
    factional: { outcome: 'succeeded' },
  } as const;
  if (publish)
    publishWorldGeneration(
      projectId,
      'ep-a',
      [
        {
          slice: { id: 'record-1', episodeId: 'ep-a', storyTime: 1, title: 'Support' },
          subjects: [],
          patches: [
            {
              subjectId: 'world-a',
              path: '/affiliation',
              op: 'replace',
              value: 'subject://world-b',
              axis: 'relational',
            },
            {
              subjectId: 'world-a',
              path: '/mentor',
              op: 'replace',
              value: 'subject://world-b',
              axis: 'relational',
            },
            {
              subjectId: 'world-b',
              path: '/affiliation',
              op: 'replace',
              value: 'subject://world-a',
              axis: 'relational',
            },
            {
              subjectId: 'world-a',
              path: '/belief',
              op: 'replace',
              value: 'subject://world-b',
              axis: 'cognitive',
            },
            {
              subjectId: 'world-other',
              path: '/other-secret',
              op: 'replace',
              value: 'subject://world-a',
              axis: 'cognitive',
            },
          ],
        },
        {
          slice: { id: 'record-2', episodeId: 'ep-a', storyTime: 2, title: 'Counterevidence' },
          subjects: [],
          patches: [
            { subjectId: 'world-a', path: '/affiliation', op: 'remove', axis: 'relational' },
            { subjectId: 'world-a', path: '/belief', op: 'remove', axis: 'cognitive' },
          ],
        },
        {
          slice: {
            id: 'record-20',
            episodeId: 'ep-a',
            storyTime: 20,
            title: 'Later source record',
          },
          subjects: [],
          patches: [
            {
              subjectId: 'world-a',
              path: '/later-record',
              op: 'replace',
              value: 'subject://world-b',
              axis: 'relational',
            },
            {
              subjectId: 'world-a',
              path: '/later-belief',
              op: 'replace',
              value: 'subject://world-b',
              axis: 'cognitive',
            },
          ],
        },
      ],
      outcomes,
      { basis: { sourceRefs: [source.observation.ref] } },
    );
  if (publish) {
    const later = observeSourceLive(root, {
      work: { namespace: 'project', registryId: projectId, workId: document.meta.id },
      domain: 'chapter-file',
      sourceId: 'ch-b',
    });
    if (!later.ok) throw new Error(later.message);
    publishWorldGeneration(
      projectId,
      'ep-b',
      [
        {
          slice: {
            id: 'future-H',
            episodeId: 'ep-b',
            storyTime: 0,
            title: 'Later chapter, earlier record number',
          },
          subjects: [],
          patches: [
            {
              subjectId: 'world-a',
              path: '/future-H',
              op: 'replace',
              value: 'subject://world-b',
              axis: 'relational',
            },
            {
              subjectId: 'world-a',
              path: '/future-H-belief',
              op: 'replace',
              value: 'subject://world-b',
              axis: 'cognitive',
            },
          ],
        },
      ],
      outcomes,
      { basis: { sourceRefs: [later.observation.ref] } },
    );
  }
  const runtimeOptions = {
    dbPath: path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
    openMode: 'create' as const,
    ownerId: 'graph-selection-owner',
    actor: 'graph-author',
    projectPath: root,
    models: makeFauxModels().models,
    settings: NO_RETRY_NO_COMPACTION,
  };
  mkdirSync(path.dirname(runtimeOptions.dbPath), { recursive: true });
  const runtime = await openClosurePiDurableRuntime(runtimeOptions);
  runtimes.add(runtime);
  const host = installCharacterGraphNativeHost({
    runtime,
    actor: runtimeOptions.actor,
    projectId,
    capture: { projectPath: root, assertCurrent() {} },
    openNavigation: createCharacterGraphNavigationDelivery({
      projectId,
      projectPath: root,
      assertCurrent() {},
    }),
  });
  const options = async (
    mode: 'history' | 'belief',
    episodeId = 'ep-b',
    boundary: 'before-episode' | 'through-published-episode' = 'before-episode',
  ) => {
    const first = await host.readSelectionOptions({ mode }, { signal: signal() });
    const horizon = first.horizons.find(
      (item) => item.episodeId === episodeId && item.boundary === boundary,
    )!;
    return host.readSelectionOptions({ mode, horizonId: horizon.id }, { signal: signal() });
  };
  const select = async (
    mode: 'history' | 'belief',
    ceiling: number,
    cardId = 'a',
    boundary: 'before-episode' | 'through-published-episode' = 'before-episode',
  ) => {
    const current = await options(mode, 'ep-b', boundary),
      time = current.times.find(
        (item) => item.kind === 'legacy-record-order' && item.ceiling === ceiling,
      )!;
    const pov = current.viewpoints.find(
      (item) => item.kind === 'reader' || item.cardId === cardId,
    )!;
    const selected = await host.selectContext(
      {
        projectId,
        requestId: `choose-${mode}-${ceiling}-${cardId}`,
        mode,
        sourceRevision: current.sourceRevision,
        optionsRevision: current.optionsRevision,
        horizonId: current.selectedHorizonId!,
        timeId: time.id,
        viewpointId: pov.id,
      },
      { signal: signal() },
    );
    if (selected.status !== 'available') throw new Error(selected.reason);
    return selected;
  };
  const query = (context: GraphContext, patch: Partial<GraphRequest> = {}) =>
    host.producer.query(
      {
        requestId: 'selected-query',
        context,
        focusNodeIds: ['world-a'],
        direction: 'both',
        budget: CHARACTER_GRAPH_LIMITS,
        ...patch,
      },
      { signal: signal() },
    );
  return { root, projectId, runtime, host, options, select, query, source: source.observation.ref };
}

it('uses actual native selected originals for bounded history, multiedges, counterevidence and evidence navigation', async () => {
  const f = await fixture(),
    options = await f.options('history');
  expect(await f.host.bootstrap('history', { signal: signal() })).toEqual({
    status: 'unavailable',
    projectId: f.projectId,
    mode: 'history',
    reason: 'historical-selection-required',
  });
  expect(
    options.times.filter((time) => time.kind === 'legacy-record-order').map((time) => time.ceiling),
  ).toEqual([1, 2, 20]);
  expect(options.times.every((time) => time.kind === 'legacy-record-order')).toBe(true);
  expect(options.actualStoryTime).toEqual({
    status: 'unavailable',
    reason: 'qualified-relation-actual-time-producer-unavailable',
  });
  const selected = await f.select('history', 2),
    result = await f.query(selected.context);
  expect(result.edges).toHaveLength(3);
  expect(
    result.edges.find((edge) => edge.from === 'world-a' && edge.label === '/affiliation')
      ?.evidenceState,
  ).toBe('conflicting');
  expect(result.edges.some((edge) => edge.label === '/later-record')).toBe(false);
  expect(result.edges.some((edge) => edge.label === '/future-H')).toBe(false);
  expect(result.nodes.map((node) => node.label)).toEqual(['world-a', 'world-b']);
  const exported = exportGraphProjection(result, await f.host.readLayout({ signal: signal() }));
  expect(exported.result.context).toEqual(selected.context);
  expect(exported.result.scope).toEqual(result.scope);
  expect(exported.result.edges).toEqual(result.edges);
  expect(restoreGraphProjection(JSON.parse(JSON.stringify(exported)), selected.context)).toEqual(
    exported,
  );
  expect(Object.values(result.work).reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(
    1200,
  );
  const evidence = result.edges
    .flatMap((edge) => edge.evidence)
    .find((item) => item.navigationRef)!;
  expect(evidence).toBeDefined();
  expect(
    await f.host.producer.navigation.openEvidence(selected.context, evidence, { signal: signal() }),
  ).toMatchObject({
    status: 'ready',
    target: { kind: 'chapter', chapterId: 'ch-a', source: f.source, content: 'Actual chapter a.' },
  });
  const laterSelection = await f.select('history', 20);
  expect(
    (await f.query(laterSelection.context)).edges.some((edge) => edge.label === '/later-record'),
  ).toBe(true);
  const reopened = await f.query(selected.context);
  expect(reopened.context).toEqual(selected.context);
  expect(reopened.edges.map((edge) => edge.id)).toEqual(result.edges.map((edge) => edge.id));
  expect(reopened.edges.some((edge) => edge.label === '/later-record')).toBe(false);
  const incoming = await f.query(selected.context, {
    focusNodeIds: ['world-b'],
    direction: 'incoming',
    budget: { ...CHARACTER_GRAPH_LIMITS, maxDepth: 1 },
  });
  expect(incoming.edges).toHaveLength(2);
  expect(incoming.edges.every((edge) => edge.to === 'world-b')).toBe(true);
  const originals = await f.runtime.adapter.all<{ record: string }>(
    "SELECT record FROM entries WHERE json_extract(record,'$.kind')=?",
    CHARACTER_GRAPH_ACTION_KIND,
  );
  expect(
    originals
      .map((row) => JSON.parse(row.record))
      .some(
        (entry) =>
          entry.data.event.kind === 'selected-read' && entry.data.event.choice.phase === 'query',
      ),
  ).toBe(true);
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
});

it('selects the exact native character bridge and discloses only that character cognitive evidence', async () => {
  const f = await fixture(),
    selected = await f.select('belief', 2),
    result = await f.query(selected.context);
  expect(result.edges).toHaveLength(1);
  expect(result.edges[0]).toMatchObject({
    from: 'world-a',
    to: 'world-b',
    domain: 'belief',
    label: '/belief',
    evidenceState: 'conflicting',
  });
  expect(result.edges[0].evidence.some((item) => item.role === 'counterevidence')).toBe(true);
  expect(
    result.edges.flatMap((edge) => edge.evidence).every((item) => item.navigationRef === undefined),
  ).toBe(true);
  expect(result.nodes.every((node) => !node.label.includes('current secret'))).toBe(true);
  const exported = exportGraphProjection(result, await f.host.readLayout({ signal: signal() }));
  expect(exported.result.context).toEqual(selected.context);
  expect(exported.result.edges.map((edge) => edge.label)).toEqual(['/belief']);
  expect(exported.result.edges[0].evidence.some((item) => item.role === 'counterevidence')).toBe(
    true,
  );
  const other = await f.select('belief', 2, 'other');
  const otherResult = await f.query(other.context, { focusNodeIds: ['world-other'] });
  expect(otherResult.edges.map((edge) => edge.label)).toEqual(['/other-secret']);
  expect((await f.query(selected.context)).edges).toEqual(result.edges);
  await expect(
    f.query(selected.context, { budget: { ...CHARACTER_GRAPH_LIMITS, maxWork: 1 } }),
  ).rejects.toThrow('character-graph-work-budget');
  await expect(
    f.host.readCharacters(selected.context, { signal: signal() }),
  ).resolves.toMatchObject({
    projectId: f.projectId,
    unmappedCharacters: [],
    characters: expect.arrayContaining([
      expect.objectContaining({
        nodeId: 'world-a',
        card: expect.objectContaining({ id: 'a', type: 'character' }),
      }),
      expect.objectContaining({
        nodeId: 'world-b',
        card: expect.objectContaining({ id: 'b', type: 'character' }),
      }),
    ]),
  });
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
});

it('keeps missing qualified facts unavailable and rejects forged or stale ordinary selection locators', async () => {
  const f = await fixture(false),
    options = await f.options('history');
  expect(options.times).toEqual([]);
  expect(options.unavailable).toContainEqual({
    axis: 'time',
    reason: 'selection-qualified-source-time-unavailable',
  });
  await expect(
    f.host.selectContext(
      {
        projectId: f.projectId,
        requestId: 'forged',
        mode: 'history',
        sourceRevision: options.sourceRevision,
        optionsRevision: options.optionsRevision,
        horizonId: options.selectedHorizonId!,
        timeId: 'renderer-made-up-time',
        viewpointId: options.viewpoints[0].id,
      },
      { signal: signal() },
    ),
  ).rejects.toThrow('selection-member-unavailable');
  await expect(
    f.host.readSelectionOptions(
      { mode: 'history', horizonId: 'renderer-made-up-chapter' },
      { signal: signal() },
    ),
  ).rejects.toThrow('selection-horizon-not-current');
  await expect(
    f.host.selectContext(
      {
        projectId: f.projectId,
        requestId: 'stale',
        mode: 'history',
        sourceRevision: 'stale',
        optionsRevision: options.optionsRevision,
        horizonId: options.selectedHorizonId!,
        timeId: 'missing',
        viewpointId: options.viewpoints[0].id,
      },
      { signal: signal() },
    ),
  ).rejects.toThrow('selection-options-not-current');
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
});

it('reads the actual last published chapter through an exact native Graph target without inventing a next episode', async () => {
  const f = await fixture(true, true),
    selected = await f.select('history', 0, 'a', 'through-published-episode');
  expect(selected.options.horizons[0].value).toEqual({
    kind: 'chapter-bounded',
    targetOrdinal: 1,
    includeTargetPreEdit: false,
    includeTargetPublished: true,
  });
  const result = await f.query(selected.context);
  expect(result.edges.map((edge) => edge.label)).toEqual(['/future-H']);
  const evidence = result.edges[0].evidence.find((item) => item.navigationRef)!;
  expect(
    await f.host.producer.navigation.openEvidence(selected.context, evidence, { signal: signal() }),
  ).toMatchObject({
    status: 'ready',
    target: { kind: 'chapter', chapterId: 'ch-b', content: 'Actual chapter b.' },
  });
  const belief = await f.select('belief', 0, 'a', 'through-published-episode');
  expect((await f.query(belief.context)).edges.map((edge) => edge.label)).toEqual([
    '/future-H-belief',
  ]);
  const originals = await f.runtime.adapter.all<{ record: string }>(
    "SELECT record FROM entries WHERE json_extract(record,'$.kind')=?",
    CHARACTER_GRAPH_ACTION_KIND,
  );
  const choices = originals
    .map((row) => JSON.parse(row.record))
    .filter((entry) => entry.data.event.kind === 'selected-read');
  expect(choices.every((entry) => entry.data.event.choice.targetEpisodeId === 'ep-b')).toBe(true);
  expect(
    choices.every((entry) => entry.data.event.choice.selection.includeTargetPublished === true),
  ).toBe(true);
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
});
