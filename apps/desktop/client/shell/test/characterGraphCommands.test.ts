import path from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createEmptyProjectDocument,
  onFieldEdited,
  prepareProjectSave,
  saveProject,
} from '../main/sync';
import {
  canonical,
  projectDocumentSchema,
  migrateNarrativeDomainProject,
} from '@closure/shared-contracts';
import type {
  GraphContext,
  GraphLayoutCommand,
  GraphSemanticCommand,
} from '@closure/shared-contracts/contracts/character-graph';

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
import { reindexRelationGraph } from '../main/db/relationIndexer';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { nativeChapterCreativeMutations } from '../main/runtime/nativeChapterSourceReceipt';
import {
  executeCharacterGraphCommand,
  graphSemanticCommandSchema,
  graphLayoutCommandSchema,
  planCharacterGraphDelta,
  planCharacterGraphInverse,
  planCharacterGraphLayout,
  planCharacterGraphCharacterAdmission,
  readCharacterGraphLayout,
  cardRelationCommandSchema,
  planCardRelationDelta,
  readCharacterGraphWriteState,
  type NativeCharacterGraphOwner,
} from '../main/characterGraph/commands';
import { rmBestEffort } from './rmBestEffort';

let projectDir: string, projectId: string;
let doc: ReturnType<typeof projectDocumentSchema.parse>;
function register(directory: string, document = doc) {
  mkdirSync(directory, { recursive: true });
  allowPath(directory);
  saveProject(directory, document);
  ensureProject({
    name: document.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(directory),
    path: directory,
  });
  return getProject(path.resolve(directory))!.projectId;
}
const context = (): GraphContext => ({
  projectId,
  mode: 'authored',
  horizonRef: 'unissued-H',
  storyTimeRef: 'unissued-T',
  povRef: 'unissued-POV',
  sourceRevision: 'unissued-source',
  projectionRevision: 'unissued-projection',
  semanticRevision: 4,
});
const command = (): GraphSemanticCommand => ({
  operationId: 'change-one',
  context: context(),
  expectedSemanticRevision: 4,
  authority: { kind: 'user', actionId: 'renderer-claim' },
  delta: { op: 'update-edge', edgeId: 'one', patch: { label: null, strength: 0 } },
});
const layoutCommand = (): GraphLayoutCommand => ({
  projectId,
  operationId: 'layout-one',
  expectedLayoutRevision: 0,
  delta: { positions: { a: { x: 1, y: 2 } }, hiddenNodeIds: { add: ['b'], remove: [] } },
});

beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'graph-commands-'));
  mkdirSync(path.join(fixture.home, '.orison/data'), { recursive: true });
  projectDir = path.join(fixture.home, 'work');
  doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Graph writes'),
    asset_cards: ['a', 'b', 'hidden'].map((id) => ({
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
        version: 4,
        source: 'user',
        locked: false,
        stale: false,
        dependsOn: [],
      },
    },
    relationship_graph: {
      version: 33,
      updatedBy: 'user',
      layout: { otherSurface: { preserved: true } },
      nodes: ['a', 'b', 'hidden'].map((id) => ({
        id,
        assetCardId: id,
        label: id,
        type: 'character',
        locked: false,
      })),
      edges: [
        {
          id: 'one',
          from: 'a',
          to: 'b',
          relationType: 'mentor',
          label: 'before',
          locked: false,
          sourceRefs: [],
        },
        {
          id: 'reverse',
          from: 'b',
          to: 'a',
          relationType: 'rivalry',
          locked: false,
          sourceRefs: ['old-reference'],
        },
        {
          id: 'parallel',
          from: 'a',
          to: 'b',
          relationType: 'alliance',
          locked: false,
          sourceRefs: [],
        },
        {
          id: 'unshown',
          from: 'hidden',
          to: 'b',
          relationType: 'debt',
          locked: false,
          sourceRefs: [],
        },
      ],
    },
  });
  projectId = register(projectDir);
});
afterEach(() => {
  closeDb();
  resetSqliteVecState();
  rmBestEffort(fixture.home);
});

it('parses the real command boundary and rejects raw field replacement or endpoint/lock patches', () => {
  expect(graphSemanticCommandSchema.parse(command()).delta).toEqual(command().delta);
  expect(() =>
    graphSemanticCommandSchema.parse({
      ...command(),
      field: 'relationship_graph',
      data: doc.relationship_graph,
    }),
  ).toThrow();
  expect(() =>
    graphSemanticCommandSchema.parse({
      ...command(),
      delta: { op: 'update-edge', edgeId: 'one', patch: { from: 'hidden', locked: false } },
    }),
  ).toThrow();
  expect(() =>
    graphLayoutCommandSchema.parse({
      ...layoutCommand(),
      delta: { viewport: { x: 0, y: 0, zoom: 0 } },
    }),
  ).toThrow();
});

it('merges a targeted delta from the full original field and retains directed/parallel/hidden edges', async () => {
  await withProjectLock(projectDir, () => {
    const state = readCharacterGraphWriteState(projectId),
      planned = planCharacterGraphDelta(state, command().delta);
    onFieldEdited(projectDir, 'relationship_graph', planned.graph);
    const after = readCharacterGraphWriteState(projectId);
    expect(after.graph.edges[0]).toMatchObject({ strength: 0 });
    expect(after.graph.edges[0]).not.toHaveProperty('label');
    expect(after.graph.edges.slice(1)).toEqual(state.graph.edges.slice(1));
    expect(after.graph.nodes).toEqual(state.graph.nodes);
    expect(after.graph.layout).toEqual(state.graph.layout);
    expect(after.semanticRevision).toBe(5);
    expect(after.graph.version).toBe(33);
    const mutation = nativeChapterCreativeMutations(
      'relationship_graph',
      state.raw.doc,
      after.raw.doc,
      { before: state.raw, after: after.raw },
    );
    expect(mutation.targets).toContainEqual(
      expect.objectContaining({
        kind: 'creative-field',
        field: 'relationship_graph',
        before: expect.objectContaining({ fieldVersion: 4 }),
        after: expect.objectContaining({ fieldVersion: 5 }),
      }),
    );
    expect(mutation.targets.some((target) => target.kind === 'project-document')).toBe(true);
  });
});

it('restores only touched fields through an inverse and preserves unrelated later content and layout', async () => {
  await withProjectLock(projectDir, () => {
    const state = readCharacterGraphWriteState(projectId),
      planned = planCharacterGraphDelta(state, command().delta);
    onFieldEdited(projectDir, 'relationship_graph', planned.graph);
    const changed = readCharacterGraphWriteState(projectId);
    const another = planCharacterGraphDelta(changed, {
      op: 'update-edge',
      edgeId: 'unshown',
      patch: { label: 'new hidden label' },
    });
    another.graph.edges[0].polarity = 'positive';
    onFieldEdited(projectDir, 'relationship_graph', another.graph);
    const beforeUndo = readCharacterGraphWriteState(projectId),
      restored = planCharacterGraphInverse(beforeUndo, planned.inverse);
    onFieldEdited(projectDir, 'relationship_graph', restored);
    const after = readCharacterGraphWriteState(projectId);
    expect(after.graph.edges[0]).toMatchObject({ label: 'before', polarity: 'positive' });
    expect(after.graph.edges[0]).not.toHaveProperty('strength');
    expect(after.graph.edges[3].label).toBe('new hidden label');
    expect(after.graph.layout).toEqual(state.graph.layout);
  });
});

it('refuses inverse after the exact touched field changed, and honors hidden endpoint locks', () => {
  const state = readCharacterGraphWriteState(projectId),
    planned = planCharacterGraphDelta(state, command().delta);
  const changed = { ...state, graph: planned.graph };
  changed.graph.edges[0].strength = 8;
  expect(() => planCharacterGraphInverse(changed, planned.inverse)).toThrow('undo-fields-changed');
  state.graph.nodes[2].locked = true;
  expect(() => planCharacterGraphDelta(state, { op: 'remove-edge', edgeId: 'unshown' })).toThrow(
    'endpoint-locked',
  );
  state.graph.nodes[2].locked = false;
  state.graph.edges[3].locked = true;
  expect(() => planCharacterGraphDelta(state, { op: 'remove-edge', edgeId: 'unshown' })).toThrow(
    'edge-locked',
  );
});

it('retains adopted optional actuality and restores its absence through the inverse', () => {
  const state = readCharacterGraphWriteState(projectId);
  const planned = planCharacterGraphDelta(state, {
    op: 'update-edge',
    edgeId: 'one',
    patch: { actuality: 'established' },
  });
  expect(planned.graph.edges[0].actuality).toBe('established');
  expect(
    planCharacterGraphInverse({ ...state, graph: planned.graph }, planned.inverse).edges[0],
  ).not.toHaveProperty('actuality');
  expect(readCharacterGraphWriteState(projectId).raw.sha256).toBe(state.raw.sha256);
});

it('clears a custom original on a known-type edit, indexes the new type and restores the original through undo', async () => {
  const upgraded = projectDocumentSchema.parse(migrateNarrativeDomainProject(doc));
  Object.assign(upgraded.relationship_graph!.edges[0]!, {
    relationType: 'custom',
    originalRelationType: '原始 未知关系',
    legacyFields: [{ path: '/oldFlag', value: { kept: true } }],
  });
  saveProject(projectDir, upgraded);
  await withProjectLock(projectDir, () => {
    const before = readCharacterGraphWriteState(projectId);
    const planned = planCardRelationDelta(before, {
      op: 'update-relation',
      edgeId: 'one',
      patch: { relationType: 'alliance' },
    });
    onFieldEdited(projectDir, 'relationship_graph', planned.graph);
    const after = readCharacterGraphWriteState(projectId);
    expect(after.graph.edges[0]).not.toHaveProperty('originalRelationType');
    expect(after.graph.edges[0]!.legacyFields).toEqual(before.graph.edges[0]!.legacyFields);
    reindexRelationGraph(after.graph, projectId);
    const relationType = () =>
      getDb()
        .prepare('SELECT relation_type FROM closure_relation WHERE relation_id=?')
        .get(`${projectId}:graph:one`);
    expect(relationType()).toEqual({ relation_type: 'alliance' });
    // Even an older known-type source with an obsolete original must index the selected type.
    after.graph.edges[0]!.originalRelationType = '旧残留';
    onFieldEdited(projectDir, 'relationship_graph', after.graph);
    reindexRelationGraph(readCharacterGraphWriteState(projectId).graph, projectId);
    expect(relationType()).toEqual({ relation_type: 'alliance' });
    delete after.graph.edges[0]!.originalRelationType;
    onFieldEdited(projectDir, 'relationship_graph', after.graph);
    const restored = planCharacterGraphInverse(
      readCharacterGraphWriteState(projectId),
      planned.inverse,
    );
    onFieldEdited(projectDir, 'relationship_graph', restored);
    const reopened = readCharacterGraphWriteState(projectId);
    expect(reopened.graph.edges[0]).toEqual(before.graph.edges[0]);
    reindexRelationGraph(reopened.graph, projectId);
    expect(relationType()).toEqual({ relation_type: '原始 未知关系' });
  });
});

it('admits two real cards with no relation nodes using explicit new node identities and no edges', async () => {
  doc.relationship_graph!.nodes = [];
  doc.relationship_graph!.edges = [];
  saveProject(projectDir, doc);
  await withProjectLock(projectDir, () => {
    const state = readCharacterGraphWriteState(projectId);
    const graph = planCharacterGraphCharacterAdmission(state, {
      operationId: 'admit-first',
      context: context(),
      expectedSemanticRevision: 4,
      authority: { kind: 'user', actionId: 'explicit-node-admission' },
      assetCardIds: ['a', 'b'],
    });
    expect(graph.nodes.map((node) => node.assetCardId)).toEqual(['a', 'b']);
    expect(graph.nodes.map((node) => node.id)).not.toContain('a');
    expect(graph.nodes.map((node) => node.id)).not.toContain('b');
    expect(graph.edges).toEqual([]);
    onFieldEdited(projectDir, 'relationship_graph', graph);
    const after = readCharacterGraphWriteState(projectId);
    expect(after.semanticRevision).toBe(5);
    expect(after.graph.version).toBe(33);
    expect(after.graph.nodes).toEqual(graph.nodes);
    expect(after.document.asset_cards).toEqual(state.document.asset_cards);
    expect(after.graph.layout).toEqual(state.graph.layout);
  });
});

it('rejects duplicate/missing/locked cards, ambiguous mappings and no-change admissions', () => {
  const state = readCharacterGraphWriteState(projectId),
    request = {
      operationId: 'admit',
      context: context(),
      expectedSemanticRevision: 4,
      authority: { kind: 'user' as const, actionId: 'explicit' },
      assetCardIds: ['a'],
    };
  expect(() => planCharacterGraphCharacterAdmission(state, request)).toThrow(
    'character-nodes-already-admitted',
  );
  expect(() =>
    planCharacterGraphCharacterAdmission(state, { ...request, assetCardIds: ['a', 'a'] }),
  ).toThrow('duplicate-character-admission');
  expect(() =>
    planCharacterGraphCharacterAdmission(state, { ...request, assetCardIds: ['absent'] }),
  ).toThrow('endpoint-card-unavailable');
  state.document.asset_cards![0].status = 'locked';
  expect(() => planCharacterGraphCharacterAdmission(state, request)).toThrow('endpoint-locked');
  state.document.asset_cards![0].status = 'active';
  state.graph.nodes.push({ ...state.graph.nodes[0], id: 'other-real-node' });
  expect(() => planCharacterGraphCharacterAdmission(state, request)).toThrow(
    'character-node-mapping-ambiguous',
  );
});

it('restores a removed edge without replacing hidden or parallel edges', () => {
  const state = readCharacterGraphWriteState(projectId),
    planned = planCharacterGraphDelta(state, { op: 'remove-edge', edgeId: 'reverse' });
  expect(planned.graph.edges.map((edge) => edge.id)).toEqual(['one', 'parallel', 'unshown']);
  expect(planCharacterGraphInverse({ ...state, graph: planned.graph }, planned.inverse)).toEqual(
    state.graph,
  );
});

it('persists explicit layout deltas independently of semantic metadata and graph format version', async () => {
  await withProjectLock(projectDir, () => {
    const state = readCharacterGraphWriteState(projectId),
      layout = planCharacterGraphLayout(state, layoutCommand());
    const next = structuredClone(state.document);
    next.relationship_graph = {
      ...state.graph,
      layout: { ...state.graph.layout, characterGraph: layout },
    };
    next.meta.version++;
    prepareProjectSave(projectDir, next).commit();
    const after = readCharacterGraphWriteState(projectId);
    expect(after.semanticRevision).toBe(4);
    expect(after.document.field_metadata).toEqual(state.document.field_metadata);
    expect(after.graph.version).toBe(33);
    expect(after.graph.edges).toEqual(state.graph.edges);
    const second = planCharacterGraphLayout(after, {
      ...layoutCommand(),
      expectedLayoutRevision: 1,
      delta: {
        positions: { b: { x: 5, y: 6, pinned: true }, 'history-subject': { x: 3, y: 4 } },
        hiddenNodeIds: { add: ['hidden'], remove: [] },
      },
    });
    expect(second.positions).toEqual({
      a: { x: 1, y: 2 },
      b: { x: 5, y: 6, pinned: true },
      'history-subject': { x: 3, y: 4 },
    });
    expect(second.hiddenNodeIds).toEqual(['b', 'hidden']);
    expect(after.graph.layout?.otherSurface).toEqual({ preserved: true });
    expect(() => planCharacterGraphLayout(after, layoutCommand())).toThrow(
      'layout-revision-conflict',
    );
  });
});

it('refuses foreign layout project, ambiguous edge IDs and missing/foreign card identity', () => {
  const state = readCharacterGraphWriteState(projectId);
  expect(() =>
    planCharacterGraphLayout(state, { ...layoutCommand(), projectId: 'foreign' }),
  ).toThrow('layout-project-mismatch');
  state.graph.nodes[0].assetCardId = 'foreign-card';
  expect(() => planCharacterGraphDelta(state, command().delta)).toThrow(
    'endpoint-card-unavailable',
  );
  doc.relationship_graph!.edges.push(structuredClone(doc.relationship_graph!.edges[0]));
  saveProject(projectDir, doc);
  expect(() => readCharacterGraphWriteState(projectId)).toThrow('ambiguous-edge-id');
});

it('does not turn a claimed user/context/owner into a native write occurrence', async () => {
  const before = readFileSync(path.join(projectDir, 'project.yaml'));
  const unavailable = (): never => {
    throw new Error('actual-native-owner-unavailable');
  };
  const owner: NativeCharacterGraphOwner = {
    assertCurrent: async () => undefined,
    resolveContext: async () => unavailable(),
    inspectAuthority: async () => unavailable(),
    run: async () => unavailable(),
    qualifyOriginalInTx: unavailable,
    assertNotStartedInTx: unavailable,
  };
  const result = await executeCharacterGraphCommand(owner, command());
  expect(result.metadata.nativeCharacterGraph.result).toMatchObject({
    status: 'rejected',
    message: 'character-graph:native-occurrence-unavailable',
  });
  expect(result.metadata.nativeLeafDisposition.status).toBe('failed-no-effect');
  expect(readFileSync(path.join(projectDir, 'project.yaml'))).toEqual(before);
  expect(result.metadata).not.toHaveProperty('nativeChapterSourceMutation');
});

it('keeps real registered projects with equal local IDs and separate lock/CAS state isolated', async () => {
  const otherDir = path.join(fixture.home, 'other'),
    otherDoc = structuredClone(doc);
  otherDoc.meta.id = 'other-work';
  const otherId = register(otherDir, otherDoc),
    otherBefore = readCharacterGraphWriteState(otherId);
  await withProjectLock(projectDir, async () => {
    const state = readCharacterGraphWriteState(projectId),
      planned = planCharacterGraphDelta(state, command().delta);
    onFieldEdited(projectDir, 'relationship_graph', planned.graph);
    await withProjectLock(otherDir, () => {
      const other = readCharacterGraphWriteState(otherId);
      expect(other.semanticRevision).toBe(4);
      expect(other.raw.sha256).toBe(otherBefore.raw.sha256);
      expect(readCharacterGraphLayout(other).projectId).toBe(otherId);
    });
  });
  expect(readCharacterGraphWriteState(projectId).semanticRevision).toBe(5);
  expect(readCharacterGraphWriteState(otherId).semanticRevision).toBe(4);
  expect(canonical(readCharacterGraphWriteState(otherId).graph)).toBe(canonical(otherBefore.graph));
});

it('does not bootstrap or quarantine invalid or replaced original documents', () => {
  writeFileSync(path.join(projectDir, 'project.yaml'), 'meta: [broken');
  expect(() => readCharacterGraphWriteState(projectId)).toThrow();
  expect(readFileSync(path.join(projectDir, 'project.yaml'), 'utf8')).toBe('meta: [broken');
});

it('plans all eight card types through persisted card-to-node identity and preserves unknown/custom semantics', () => {
  const types = [
    'location',
    'prop',
    'organization',
    'rule',
    'visual_motif',
    'lore',
    'golden_finger',
  ];
  const upgraded = projectDocumentSchema.parse(
    migrateNarrativeDomainProject({
      ...doc,
      asset_cards: [
        ...doc.asset_cards!,
        ...types.map((type) => ({ id: type, name: 'Same name', type })),
      ],
    }),
  );
  saveProject(projectDir, upgraded);
  let state = readCharacterGraphWriteState(projectId);
  for (const type of types) {
    const parsed = cardRelationCommandSchema.parse({
      surface: 'card-relations',
      context: context(),
      operationId: `add-${type}`,
      expectedSemanticRevision: 4,
      authority: { kind: 'user', actionId: `click-${type}` },
      delta: {
        op: 'add-relation',
        edgeId: `edge-${type}`,
        fromCardId: 'a',
        toCardId: type,
        relation: {
          relationType: 'custom',
          originalRelationType: '自由关系 原文',
          direction: 'symmetric',
          assertionKind: 'subjective',
          perspectiveCardId: 'b',
        },
      },
    });
    const planned = planCardRelationDelta(state, parsed.delta);
    const edge = planned.graph.edges.at(-1)!;
    expect(edge).toMatchObject({
      from: 'a',
      to: `card-node:${type}`,
      actuality: 'unknown',
      direction: 'symmetric',
      assertionKind: 'subjective',
      originalRelationType: '自由关系 原文',
      perspectiveCardId: 'b',
    });
    expect(() =>
      planCharacterGraphDelta(
        { ...state, graph: planned.graph },
        { op: 'update-edge', edgeId: edge.id, patch: { label: 'role-only' } },
      ),
    ).toThrow('endpoint-card-unavailable');
    state = { ...state, graph: planned.graph };
  }
  expect(state.graph.edges).toHaveLength(doc.relationship_graph!.edges.length + 7);
  const beforeNodes = structuredClone(state.graph.nodes);
  const updated = planCardRelationDelta(state, {
    op: 'update-relation',
    edgeId: 'edge-prop',
    patch: { label: 'edited' },
  });
  expect(updated.graph.nodes).toEqual(beforeNodes);
  expect(updated.graph.edges.find((edge) => edge.id === 'edge-prop')).toMatchObject({
    actuality: 'unknown',
    direction: 'symmetric',
    assertionKind: 'subjective',
    originalRelationType: '自由关系 原文',
  });
});

it.each([
  'relation-field',
  'cards-field',
  'node',
  'edge',
  'card-status',
  'card-locked',
  'perspective',
] as const)('generic relations respect %s locks', (lock) => {
  const state = readCharacterGraphWriteState(projectId);
  state.document.narrative_domain = { version: 1, cardNodes: [], issues: [] };
  if (lock === 'relation-field') state.document.field_metadata!.relationship_graph!.locked = true;
  if (lock === 'cards-field')
    state.document.field_metadata!.asset_cards = {
      version: 1,
      source: 'user',
      locked: true,
      dependsOn: [],
      stale: false,
    };
  if (lock === 'node') state.graph.nodes[0]!.locked = true;
  if (lock === 'edge') state.graph.edges[0]!.locked = true;
  if (lock === 'card-status') state.document.asset_cards![0]!.status = 'locked';
  if (lock === 'card-locked') state.document.asset_cards![0]!.locked = true;
  if (lock === 'perspective') state.document.asset_cards![2]!.locked = true;
  expect(() =>
    planCardRelationDelta(state, {
      op: 'update-relation',
      edgeId: 'one',
      patch: {
        label: 'blocked',
        ...(lock === 'perspective' ? { perspectiveCardId: 'hidden' } : {}),
      },
    }),
  ).toThrow(/locked/);
});

it('generic relations never guess a duplicate card mapping or accept an AI authority locator', () => {
  const state = readCharacterGraphWriteState(projectId);
  state.document.narrative_domain = { version: 1, cardNodes: [], issues: [] };
  state.graph.nodes.push({ ...state.graph.nodes[0]!, id: 'duplicate-card-mapping' });
  expect(() =>
    planCardRelationDelta(state, {
      op: 'add-relation',
      edgeId: 'new',
      fromCardId: 'a',
      toCardId: 'b',
      relation: { relationType: 'alliance' },
    }),
  ).toThrow('endpoint-node-mapping-ambiguous');
  expect(() =>
    cardRelationCommandSchema.parse({
      surface: 'card-relations',
      ...command(),
      authority: { kind: 'ai-execution', grantId: 'renderer-claim' },
      delta: { op: 'remove-relation', edgeId: 'one' },
    }),
  ).toThrow();
});
