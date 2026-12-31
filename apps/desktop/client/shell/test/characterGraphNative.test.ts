import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { buildNativeReadContext, projectDocumentSchema } from '@closure/shared-contracts';
import type { GraphRequest } from '@closure/shared-contracts/contracts/character-graph';

const fixture = vi.hoisted(() => ({ home: process.env.HOME ?? '' }));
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
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { reindexRelationGraph } from '../main/db/relationIndexer';
import { publishWorldGeneration, upsertWorldSubject } from '../main/db/worldStateRepository';
import { observeSourceLive } from '../main/fs/sourceObserver';
import {
  GraphWorkBudget,
  CHARACTER_GRAPH_LIMITS,
  assertGraphContextLocator,
  boundedGraphRequest,
  graphContextKey,
  openCharacterGraphContext,
} from '../main/characterGraph/context';
import { createCharacterGraphNavigation } from '../main/characterGraph/navigation';
import { createCharacterGraphNavigationDelivery } from '../main/characterGraph/navigationDelivery';
import {
  createCharacterGraphProducer,
  readAuthoredCharacterGraphEdges,
} from '../main/characterGraph/producer';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { rmBestEffort } from './rmBestEffort';

let projectDir: string, projectId: string;
let doc: ReturnType<typeof projectDocumentSchema.parse>;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function meter(signal = new AbortController().signal) {
  return new GraphWorkBudget(1200, signal);
}
function host(plan = true, time?: number, targetEpisodeId = 'ep-b'): ToolHandlerContext {
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: plan ? 'whole-book-author-plan' : 'target-chapter',
      pov: plan ? 'author' : 'reader',
      ...(time === undefined ? {} : { storyTime: time }),
    },
    projectPath: projectDir,
    workId: doc.meta.id,
    sessionId: 'graph-fixture',
    originalRequestId: 'original',
    targetEpisodeId,
    episodeOutlines: doc.episode_outlines,
    novelChapters: doc.novel!.chapters,
    characterCardIds: [],
    characterSubjects: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'host-boundary-fixture' },
    hash,
  });
  if (!built.ok) throw new Error(built.reason);
  // As in relationIndexSourceIntegration: only native-context issuance is a
  // trusted boundary fixture. Registration, source/FD guards and SQL are real.
  return {
    projectDir,
    sessionId: 'graph-fixture',
    params: {},
    abort: new AbortController().signal,
    readContext: built.context,
    validateReadContext: async () => undefined,
  };
}
const current = (work = meter()) => openCharacterGraphContext(projectId, 'authored', host(), work);
function source() {
  const observed = observeSourceLive(projectDir, {
    work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
    domain: 'chapter-file',
    sourceId: 'ch-a',
  });
  if (!observed.ok) throw new Error(observed.message);
  return observed.observation.ref;
}

beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'character-graph-native-'));
  mkdirSync(path.join(fixture.home, '.orison', 'data'), { recursive: true });
  projectDir = path.join(fixture.home, 'work');
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Graph native', 'novel'),
    asset_cards: ['a', 'b'].map((id) => ({
      id,
      name: 'Same name',
      type: 'character',
      summary: '',
      relationships: [],
      sourceRefs: [],
      tags: [],
      status: 'active',
    })),
    field_metadata: {
      relationship_graph: {
        version: 7,
        source: 'user',
        locked: false,
        stale: false,
        dependsOn: [],
      },
    },
    relationship_graph: {
      version: 2,
      updatedBy: 'user',
      nodes: ['a', 'b'].map((id) => ({
        id: `n-${id}`,
        assetCardId: id,
        label: id,
        type: 'character',
        locked: false,
      })),
      edges: [
        {
          id: 'same-edge',
          from: 'n-a',
          to: 'n-b',
          relationType: 'mentor',
          locked: false,
          sourceRefs: [],
        },
      ],
    },
    episode_outlines: [
      { id: 'ep-a', index: 7, title: 'Earlier' },
      { id: 'ep-b', index: 20, title: 'Target' },
    ],
    novel: {
      chapters: ['ch-a', 'ch-b'].map((id, index) => ({
        id,
        title: id,
        sort_order: index,
        sections: [{ id: `s-${index}`, sort_order: 0, content_file: `chapters/${id}.md` }],
      })),
    },
  });
  allowPath(projectDir);
  saveProject(projectDir, doc);
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(projectDir),
    path: projectDir,
  });
  projectId = getProject(path.resolve(projectDir))!.projectId;
  writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), 'Actual chapter evidence.');
});
afterEach(() => {
  closeDb();
  resetSqliteVecState();
  rmBestEffort(fixture.home);
});

it('resolves registered work and source versions from the real native scope', async () => {
  const opened = await current();
  expect(opened.context).toMatchObject({ projectId, mode: 'authored', semanticRevision: 7 });
  expect(opened.cards.map((card) => card.id)).toEqual(['a', 'b']);
  await opened.assertCurrent();
  expect(() =>
    assertGraphContextLocator({ ...opened.context, semanticRevision: 999 }, opened.context),
  ).toThrow('context-changed');
  expect(graphContextKey(opened.context)).toBe(JSON.stringify(Object.values(opened.context)));
});

it('refuses an unregistered project and a renderer-selected mode wider than the host', async () => {
  await expect(openCharacterGraphContext('99999', 'authored', host(), meter())).rejects.toThrow(
    'registered-project-mismatch',
  );
  await expect(
    openCharacterGraphContext(projectId, 'authored', host(false), meter()),
  ).rejects.toThrow('authored-requires-native-author-plan');
  await expect(
    openCharacterGraphContext(projectId, 'history', host(false), meter()),
  ).rejects.toThrow('history-scope-unavailable');
  await expect(openCharacterGraphContext(projectId, 'belief', host(), meter())).rejects.toThrow(
    'belief-scope-unavailable',
  );
});

it('rejects source changes before treating an old context as current', async () => {
  const opened = await current();
  writeFileSync(path.join(projectDir, 'project.yaml'), '{}');
  await expect(opened.assertCurrent()).rejects.toThrow('character-graph-source-changed');
});

it('charges before real work, including refused reads and cancellation', () => {
  const budget = new GraphWorkBudget(2, new AbortController().signal),
    read = vi.fn(() => 7);
  expect(budget.read(read)).toBe(7);
  budget.charge('examinedEdges');
  expect(() => budget.read(read)).toThrow('character-graph-work-budget');
  expect(read).toHaveBeenCalledTimes(1);
  expect(budget.work).toEqual({ sourceReads: 1, visitedNodes: 0, examinedEdges: 1 });
  const aborted = new AbortController();
  aborted.abort();
  expect(() => meter(aborted.signal).read(read)).toThrow();
  expect(read).toHaveBeenCalledTimes(1);
});

it('enforces anchor, depth and work bounds before a producer could read', async () => {
  const opened = await current();
  const request: GraphRequest = {
    requestId: 'request',
    context: opened.context,
    focusNodeIds: ['n-a'],
    direction: 'both',
    budget: { ...CHARACTER_GRAPH_LIMITS },
  };
  expect(boundedGraphRequest(request).maxWork).toBe(1200);
  expect(() =>
    boundedGraphRequest({ ...request, budget: { ...request.budget, maxDepth: 3 } }),
  ).toThrow('invalid-budget');
  expect(() =>
    boundedGraphRequest({
      ...request,
      focusNodeIds: Array.from({ length: 9 }, (_, i) => `n-${i}`),
    }),
  ).toThrow('invalid-request');
  expect(() => boundedGraphRequest({ ...request, cursor: 'unissued' })).toThrow('invalid-request');
});

it('uses producer-issued source identity and never accepts a renderer path as navigation', async () => {
  const opened = await current(),
    open = vi.fn(
      createCharacterGraphNavigationDelivery({
        projectId,
        projectPath: projectDir,
        assertCurrent: () => opened.assertCurrent(),
      }),
    );
  const navigation = createCharacterGraphNavigation(async () => current(), open);
  const evidence = await navigation.issueEvidence(
    opened,
    source(),
    { id: 'evidence', role: 'support' },
    () => undefined,
  );
  expect(
    await navigation.port.openEvidence(
      opened.context,
      { ...evidence, navigationRef: 'C:/anything.md' },
      { signal: meter().signal },
    ),
  ).toEqual({ status: 'unavailable' });
  expect(open).not.toHaveBeenCalled();
  expect(
    await navigation.port.openEvidence(opened.context, evidence, { signal: meter().signal }),
  ).toEqual({
    status: 'ready',
    target: {
      kind: 'chapter',
      projectId,
      chapterId: 'ch-a',
      source: source(),
      filePath: path.join(projectDir, 'chapters/ch-a.md'),
      content: 'Actual chapter evidence.',
    },
  });
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'chapter', projectId, chapterId: 'ch-a', source: source() }),
    expect.anything(),
  );
});

it('refuses old source evidence without opening a similar or new text', async () => {
  const opened = await current(),
    open = vi.fn(
      createCharacterGraphNavigationDelivery({
        projectId,
        projectPath: projectDir,
        assertCurrent: () => opened.assertCurrent(),
      }),
    );
  const navigation = createCharacterGraphNavigation(async () => current(), open);
  const evidence = await navigation.issueEvidence(
    opened,
    source(),
    { id: 'evidence', role: 'support' },
    () => undefined,
  );
  writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), 'Changed chapter.');
  expect(
    await navigation.port.openEvidence(opened.context, evidence, { signal: meter().signal }),
  ).toEqual({ status: 'stale' });
  expect(open).not.toHaveBeenCalled();
});

it('does not map equal card names or a foreign source into this work', async () => {
  const opened = await current(),
    open = vi.fn(
      createCharacterGraphNavigationDelivery({
        projectId,
        projectPath: projectDir,
        assertCurrent: () => opened.assertCurrent(),
      }),
    );
  const navigation = createCharacterGraphNavigation(async () => current(), open);
  expect(
    await navigation.port.openCharacter(opened.context, 'Same name', { signal: meter().signal }),
  ).toEqual({ status: 'unavailable' });
  expect(
    await navigation.port.openCharacter(opened.context, 'a', { signal: meter().signal }),
  ).toEqual({ status: 'ready', target: { kind: 'character', projectId, assetCardId: 'a' } });
  const ref = source();
  await expect(
    navigation.issueEvidence(
      opened,
      { ...ref, work: { namespace: 'project', registryId: '99999', workId: doc.meta.id } },
      { id: 'foreign', role: 'support' },
      () => undefined,
    ),
  ).rejects.toThrow('navigation-source-unqualified');
});

it('keeps two projects with the same local edge id in their existing index namespaces', () => {
  reindexRelationGraph(doc.relationship_graph, projectId);
  const otherDir = path.join(fixture.home, 'other');
  mkdirSync(otherDir);
  const other = structuredClone(doc);
  other.meta.id = 'other-work';
  allowPath(otherDir);
  saveProject(otherDir, other);
  ensureProject({
    name: other.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(otherDir),
    path: otherDir,
  });
  const otherId = getProject(path.resolve(otherDir))!.projectId;
  reindexRelationGraph(other.relationship_graph, otherId);
  const rows = getDb()
    .prepare('SELECT relation_id,project_id FROM closure_relation ORDER BY project_id')
    .all();
  expect(rows).toEqual([
    { relation_id: `${projectId}:graph:same-edge`, project_id: projectId },
    { relation_id: `${otherId}:graph:same-edge`, project_id: otherId },
  ]);
});

it('hydrates real author-source directions and parallel edges without merging endpoints or inventing actuality', async () => {
  doc.relationship_graph!.edges.push(
    {
      id: 'reverse',
      from: 'n-b',
      to: 'n-a',
      relationType: 'rivalry',
      locked: false,
      sourceRefs: [],
    },
    {
      id: 'parallel',
      from: 'n-a',
      to: 'n-b',
      relationType: 'alliance',
      strength: 0,
      locked: false,
      sourceRefs: ['unversioned-scene'],
    },
  );
  saveProject(projectDir, doc);
  reindexRelationGraph(doc.relationship_graph, projectId);
  const work = meter(),
    opened = await current(work);
  const selected = ['same-edge', 'reverse', 'parallel'].map((id) => `${projectId}:graph:${id}`);
  const result = await readAuthoredCharacterGraphEdges(
    opened,
    selected,
    work,
    CHARACTER_GRAPH_LIMITS,
  );
  expect(result.edges.map((edge) => [edge.id, edge.from, edge.to, edge.relationType])).toEqual([
    ['same-edge', 'n-a', 'n-b', 'mentor'],
    ['reverse', 'n-b', 'n-a', 'rivalry'],
    ['parallel', 'n-a', 'n-b', 'alliance'],
  ]);
  expect(
    result.edges.every((edge) => edge.actuality === 'unknown' && edge.domain === 'authored'),
  ).toBe(true);
  expect(result.edges[2].strength).toBe(0);
  expect(result.edges[2].evidence[1]).toMatchObject({
    status: 'missing',
    sourceRef: 'unversioned-scene',
  });
  expect(result.edges[2].evidence[1].navigationRef).toBeUndefined();
  expect(result.selectedRowsComplete).toBe(true);
  await opened.assertCurrent();
  result.assertCurrent();
  expect(work.remaining).toBeGreaterThan(0);
});

it('filters non-character relations before selection limits and work budgets, while reading identity aliases only in the author graph', async () => {
  doc.asset_cards![0]!.identity = { aliases: ['author-only-alias'] };
  saveProject(projectDir, doc);
  reindexRelationGraph(doc.relationship_graph, projectId);
  const baselineWork = meter();
  const baseline = await readAuthoredCharacterGraphEdges(
    await current(baselineWork),
    [`${projectId}:graph:same-edge`],
    baselineWork,
    CHARACTER_GRAPH_LIMITS,
  );
  doc = projectDocumentSchema.parse({
    ...doc,
    asset_cards: [...doc.asset_cards!, { id: 'prop', name: 'Same name', type: 'prop' }],
    relationship_graph: {
      ...doc.relationship_graph,
      nodes: [
        ...doc.relationship_graph!.nodes,
        { id: 'node-prop', assetCardId: 'prop', label: 'prop', type: 'prop' },
      ],
      edges: [
        ...doc.relationship_graph!.edges,
        ...Array.from({ length: 180 }, (_, i) => ({
          id: `000-prop-${String(i).padStart(3, '0')}`,
          from: 'n-a',
          to: 'node-prop',
          relationType: 'custom',
          label: 'non-character relation',
        })),
      ],
    },
  });
  saveProject(projectDir, doc);
  reindexRelationGraph(doc.relationship_graph, projectId);
  const mixedWork = meter();
  const mixed = await readAuthoredCharacterGraphEdges(
    await current(mixedWork),
    doc.relationship_graph!.edges.map((edge) => `${projectId}:graph:${edge.id}`),
    mixedWork,
    { ...CHARACTER_GRAPH_LIMITS, maxEdges: 1 },
  );
  expect(mixed.edges.map((edge) => edge.id)).toEqual(['same-edge']);
  expect(mixed.nodes.find((node) => node.assetCardId === 'a')!.aliases).toContain(
    'author-only-alias',
  );
  expect(mixed.diagnostics).toEqual([]);
  expect(mixedWork.work).toEqual(baselineWork.work);
  expect(baseline.edges).toHaveLength(1);
  const producer = createCharacterGraphProducer({ resolveHost: async () => host() });
  const context = await producer.resolveContext(projectId, 'authored', { signal: meter().signal });
  const result = await producer.query(
    {
      requestId: 'one-real-character-edge',
      context,
      focusNodeIds: ['n-a'],
      direction: 'outgoing',
      budget: { ...CHARACTER_GRAPH_LIMITS, maxEdges: 1, maxDepth: 1 },
    },
    { signal: meter().signal },
  );
  expect(result.edges.map((edge) => edge.id)).toEqual(['same-edge']);
  expect(result.work.examinedEdges).toBe(1);
  expect(result.diagnostics.some((item) => item.code === 'authored-endpoint-missing')).toBe(false);
});

it('retains a diagnostic for genuinely dangling authored endpoints', async () => {
  doc.relationship_graph!.edges.push({
    id: 'dangling',
    from: 'n-a',
    to: 'missing-node',
    relationType: 'custom',
    locked: false,
    sourceRefs: [],
  });
  saveProject(projectDir, doc);
  reindexRelationGraph(doc.relationship_graph, projectId);
  const producer = createCharacterGraphProducer({ resolveHost: async () => host() });
  const context = await producer.resolveContext(projectId, 'authored', { signal: meter().signal });
  const result = await producer.query(
    {
      requestId: 'dangling-source',
      context,
      focusNodeIds: ['n-a'],
      direction: 'outgoing',
      budget: { ...CHARACTER_GRAPH_LIMITS, maxDepth: 1 },
    },
    { signal: meter().signal },
  );
  expect(result.completeness).toBe('partial');
  expect(result.diagnostics).toContainEqual({
    code: 'authored-endpoint-missing',
    message: 'authored-endpoint-missing',
    edgeId: 'dangling',
  });
});

it('refuses a changed indexed row at final source delivery', async () => {
  reindexRelationGraph(doc.relationship_graph, projectId);
  const work = meter(),
    opened = await current(work);
  const result = await readAuthoredCharacterGraphEdges(
    opened,
    [`${projectId}:graph:same-edge`],
    work,
    CHARACTER_GRAPH_LIMITS,
  );
  getDb().prepare('UPDATE closure_relation SET strength=9 WHERE project_id=?').run(projectId);
  expect(() => result.assertCurrent()).toThrow('relation-index-changed-during-read');
});

it('does not hydrate a foreign graph row or turn its absence into a complete graph', async () => {
  reindexRelationGraph(doc.relationship_graph, projectId);
  const work = meter();
  const result = await readAuthoredCharacterGraphEdges(
    await current(work),
    ['99999:graph:same-edge'],
    work,
    CHARACTER_GRAPH_LIMITS,
  );
  expect(result.edges).toEqual([]);
  expect(result.selectedRowsComplete).toBe(false);
  expect(result.diagnostics[0].code).toBe('authored-index-row-missing');
});

it('the callable adapter resolves native context and rejects forged context before supplier reads', async () => {
  const read = vi.fn(async () => {
    throw new Error('unexpected-traversal');
  });
  const producer = createCharacterGraphProducer({
    resolveHost: async () => host(),
    traversal: { read },
  });
  const context = await producer.resolveContext(projectId, 'authored', { signal: meter().signal });
  await expect(
    producer.query(
      {
        requestId: 'forged',
        context: { ...context, sourceRevision: 'renderer-value' },
        focusNodeIds: ['n-a'],
        direction: 'both',
        budget: CHARACTER_GRAPH_LIMITS,
      },
      { signal: meter().signal },
    ),
  ).rejects.toThrow('context-changed');
  expect(read).not.toHaveBeenCalled();
});

it('executes the concrete source-backed producer with directed parallel edges in the existing traversal', async () => {
  doc.relationship_graph!.edges.push(
    {
      id: 'reverse',
      from: 'n-b',
      to: 'n-a',
      relationType: 'rivalry',
      locked: false,
      sourceRefs: [],
    },
    {
      id: 'parallel',
      from: 'n-a',
      to: 'n-b',
      relationType: 'alliance',
      strength: 0,
      locked: false,
      sourceRefs: [],
    },
  );
  saveProject(projectDir, doc);
  reindexRelationGraph(doc.relationship_graph, projectId);
  const producer = createCharacterGraphProducer({ resolveHost: async () => host() });
  const context = await producer.resolveContext(projectId, 'authored', { signal: meter().signal });
  const request: GraphRequest = {
    requestId: 'actual',
    context,
    focusNodeIds: ['n-a'],
    direction: 'outgoing',
    budget: { ...CHARACTER_GRAPH_LIMITS, maxDepth: 1 },
  };
  const outgoing = await producer.query(request, { signal: meter().signal });
  expect(outgoing.edges.map((edge) => edge.id)).toEqual(['parallel', 'same-edge']);
  const incoming = await producer.query(
    { ...request, direction: 'incoming' },
    { signal: meter().signal },
  );
  expect(incoming.edges.map((edge) => [edge.id, edge.from, edge.to])).toEqual([
    ['reverse', 'n-b', 'n-a'],
  ]);
  const both = await producer.query({ ...request, direction: 'both' }, { signal: meter().signal });
  expect(both.edges.map((edge) => edge.id)).toEqual(['parallel', 'reverse', 'same-edge']);
  expect(both.completeness).toBe('complete');
  expect(both.context.semanticRevision).toBe(7);
  expect(Object.values(both.work).reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(1200);
});

it('uses eight source anchors and reports local missing materialization without pretending it is a complete empty graph', async () => {
  const extras = Array.from({ length: 6 }, (_, index) => `extra-${index}`);
  doc = projectDocumentSchema.parse({
    ...doc,
    asset_cards: [
      ...doc.asset_cards!,
      ...extras.map((id) => ({ id, name: id, type: 'character' })),
    ],
    relationship_graph: {
      ...doc.relationship_graph,
      nodes: [
        ...doc.relationship_graph!.nodes,
        ...extras.map((id) => ({ id, assetCardId: id, label: id, type: 'character' })),
      ],
    },
  });
  saveProject(projectDir, doc);
  reindexRelationGraph(doc.relationship_graph, projectId);
  const producer = createCharacterGraphProducer({ resolveHost: async () => host() });
  const context = await producer.resolveContext(projectId, 'authored', { signal: meter().signal });
  const request: GraphRequest = {
    requestId: 'anchors',
    context,
    focusNodeIds: ['n-a', 'n-b', ...extras],
    direction: 'both',
    budget: CHARACTER_GRAPH_LIMITS,
  };
  const actual = await producer.query(request, { signal: meter().signal });
  expect(actual.nodes).toHaveLength(8);
  expect(actual.edges).toHaveLength(1);
  getDb().prepare('DELETE FROM closure_relation WHERE project_id=?').run(projectId);
  const missing = await producer.query(request, { signal: meter().signal });
  expect(missing.completeness).toBe('partial');
  expect(missing.diagnostics.map((value) => value.code)).toContain(
    'authored-local-materialization-incomplete',
  );
  expect(missing.nodes).toHaveLength(8);
});

it('enforces the same work counter through actual source qualification and final delivery', async () => {
  reindexRelationGraph(doc.relationship_graph, projectId);
  const producer = createCharacterGraphProducer({ resolveHost: async () => host() });
  const context = await producer.resolveContext(projectId, 'authored', { signal: meter().signal });
  await expect(
    producer.query(
      {
        requestId: 'small-work',
        context,
        focusNodeIds: ['n-a'],
        direction: 'both',
        budget: { ...CHARACTER_GRAPH_LIMITS, maxWork: 20 },
      },
      { signal: meter().signal },
    ),
  ).rejects.toThrow('work-budget');
  expect(
    getDb().prepare('SELECT count(*) AS n FROM closure_relation WHERE project_id=?').get(projectId),
  ).toEqual({ n: 1 });
});

it('projects qualified relational history with H/T, full counterevidence and source-issued chapter navigation', async () => {
  for (const [id, card] of [
    ['wa', 'a'],
    ['wb', 'b'],
  ])
    upsertWorldSubject(projectId, {
      id,
      type: 'character',
      sourceCardId: card,
      firstSeenStoryTime: 0,
    });
  const ref = source();
  const outcomes = {
    physical: { outcome: 'succeeded' },
    cognitive: { outcome: 'succeeded' },
    emotional: { outcome: 'succeeded' },
    relational: { outcome: 'succeeded' },
    factional: { outcome: 'succeeded' },
  } as const;
  publishWorldGeneration(
    projectId,
    'ep-a',
    [
      {
        slice: { id: 'old-1', episodeId: 'ep-a', storyTime: 1, title: 'source' },
        subjects: [],
        patches: [
          {
            subjectId: 'wa',
            path: '/affiliation',
            op: 'replace',
            value: 'subject://wb',
            axis: 'relational',
          },
          {
            subjectId: 'wa',
            path: '/mentor',
            op: 'replace',
            value: 'subject://wb',
            axis: 'relational',
          },
          {
            subjectId: 'wb',
            path: '/affiliation',
            op: 'replace',
            value: 'subject://wa',
            axis: 'relational',
          },
        ],
      },
      {
        slice: { id: 'old-2', episodeId: 'ep-a', storyTime: 2, title: 'counter' },
        subjects: [],
        patches: [{ subjectId: 'wa', path: '/affiliation', op: 'remove', axis: 'relational' }],
      },
      {
        slice: { id: 'old-20', episodeId: 'ep-a', storyTime: 20, title: 'outside T' },
        subjects: [],
        patches: [
          {
            subjectId: 'wa',
            path: '/future',
            op: 'replace',
            value: 'subject://wb',
            axis: 'relational',
          },
        ],
      },
    ],
    outcomes,
    { basis: { sourceRefs: [ref] } },
  );
  let target = 'ep-b';
  const opened = await openCharacterGraphContext(
    projectId,
    'history',
    host(false, 10, target),
    meter(),
  );
  const open = vi.fn(
    createCharacterGraphNavigationDelivery({
      projectId,
      projectPath: projectDir,
      assertCurrent: () => opened.assertCurrent(),
    }),
  );
  const producer = createCharacterGraphProducer({
    resolveHost: async () => host(false, 10, target),
    openNavigation: open,
  });
  const context = await producer.resolveContext(projectId, 'history', { signal: meter().signal });
  const request: GraphRequest = {
    requestId: 'history',
    context,
    focusNodeIds: ['n-a'],
    direction: 'both',
    budget: CHARACTER_GRAPH_LIMITS,
  };
  const actual = await producer.query(request, { signal: meter().signal });
  expect(actual.edges).toHaveLength(3);
  expect(actual.work.examinedEdges).toBeLessThanOrEqual(CHARACTER_GRAPH_LIMITS.maxEdges);
  expect(Object.values(actual.work).reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(
    1200,
  );
  expect(
    actual.edges.every((edge) => edge.domain === 'history' && edge.actuality === 'unknown'),
  ).toBe(true);
  expect(
    actual.edges.find((edge) => edge.from === 'wa' && edge.label === '/affiliation')?.evidenceState,
  ).toBe('conflicting');
  expect(actual.edges.some((edge) => edge.label === '/future')).toBe(false);
  expect(actual.nodes.map((node) => node.label)).toEqual(['wa', 'wb']);
  const refocused = await producer.query(
    {
      ...request,
      requestId: 'refocus',
      focusNodeIds: ['wb'],
      direction: 'incoming',
      budget: { ...CHARACTER_GRAPH_LIMITS, maxDepth: 1 },
    },
    { signal: meter().signal },
  );
  expect(refocused.edges.every((edge) => edge.to === 'wb')).toBe(true);
  expect(refocused.edges).toHaveLength(2);
  const evidence = actual.edges
    .flatMap((edge) => edge.evidence)
    .find((item) => item.navigationRef)!;
  expect(evidence).toBeDefined();
  expect(
    await producer.navigation.openEvidence(context, evidence, { signal: meter().signal }),
  ).toEqual({
    status: 'ready',
    target: {
      kind: 'chapter',
      projectId,
      chapterId: 'ch-a',
      source: ref,
      filePath: path.join(projectDir, 'chapters/ch-a.md'),
      content: 'Actual chapter evidence.',
    },
  });
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'chapter', projectId, chapterId: 'ch-a', source: ref }),
    expect.anything(),
  );
  target = 'ep-a';
  await expect(producer.query(request, { signal: meter().signal })).rejects.toThrow(
    'context-changed',
  );
  const rolledBack = await producer.resolveContext(projectId, 'history', {
    signal: meter().signal,
  });
  await expect(
    producer.query({ ...request, context: rolledBack }, { signal: meter().signal }),
  ).rejects.toThrow('qualified-relation-history-unavailable');
});
