import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  buildNativeReadContext,
  projectDocumentSchema,
  type RelationshipGraph,
} from '@closure/shared-contracts';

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
import { reindexAssetCards } from '../main/db/assetCardsIndexer';
import { reindexRelationGraph } from '../main/db/relationIndexer';
import { qualifyRelationGraphIndex } from '../main/db/relationIndexQualification';
import { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { observeSourceLive, resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import { queryRelationsHandler } from '../main/ipc/toolHandlers/closureHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

let projectDir: string, projectId: string;
let doc: ReturnType<typeof projectDocumentSchema.parse>;
const graph: RelationshipGraph = {
  version: 1,
  updatedBy: 'user',
  nodes: ['a', 'b', 'c'].map((id) => ({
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
    {
      id: 'second-edge',
      from: 'n-b',
      to: 'n-c',
      relationType: 'alliance',
      locked: false,
      sourceRefs: [],
    },
  ],
};
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function register(directory: string, document: typeof doc) {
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
function host(mode: 'plan' | 'reader' = 'plan'): ToolHandlerContext {
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: mode === 'plan' ? 'whole-book-author-plan' : 'target-chapter',
      pov: mode === 'plan' ? 'author' : 'reader',
    },
    projectPath: projectDir,
    workId: doc.meta.id,
    sessionId: 'source-fixture',
    originalRequestId: 'original',
    targetEpisodeId: 'ep-b',
    episodeOutlines: doc.episode_outlines,
    novelChapters: doc.novel!.chapters,
    characterCardIds: [],
    characterSubjects: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'trusted-context-seam' },
    hash,
  });
  if (!built.ok) throw new Error(built.reason);
  // ReadContext is a trusted host boundary. Source/repository/producer guards below are all real.
  return {
    params: { seed_entry_id: 'a', depth: 2, budget: 20 },
    projectDir,
    sessionId: 'source-fixture',
    abort: new AbortController().signal,
    readContext: built.context,
    validateReadContext: async () => undefined,
  };
}
function rowSnapshot() {
  return getDb().prepare('SELECT * FROM closure_relation ORDER BY project_id,relation_id').all();
}
async function qualifications() {
  return qualifyRelationGraphIndex(await NarrativeReadScope.open(projectId, host()));
}
function replaceDocument(document: typeof doc) {
  writeFileSync(path.join(projectDir, 'project.yaml'), yaml.stringify(document));
}

beforeEach(async () => {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'relation-source-'));
  mkdirSync(path.join(fixture.home, '.closure', 'data'), { recursive: true });
  projectDir = path.join(fixture.home, 'work');
  doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Real relation source', 'novel'),
    asset_cards: ['a', 'b', 'c'].map((id) => ({
      id,
      type: 'character',
      name: id.toUpperCase(),
      summary: 'Author description',
      status: 'active',
    })),
    relationship_graph: graph,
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
  projectId = register(projectDir, doc);
  await reindexAssetCards(projectDir, { resolveModel: () => null });
  reindexRelationGraph(doc.relationship_graph, projectId);
});
afterEach(() => {
  closeDb();
  resetSqliteVecState();
});

it('original deterministic writer records real input and actual tool consumer reports current author graph', async () => {
  const stored = rowSnapshot() as Array<{ basis_json: string }>;
  expect(stored).toHaveLength(2);
  expect(JSON.parse(stored[0].basis_json).sourceRef).toMatchObject({
    domain: 'project-document',
    work: { registryId: projectId, workId: doc.meta.id },
  });
  const response = await queryRelationsHandler(host());
  expect(response.metadata).toMatchObject({
    ok: true,
    count: 2,
    domain: 'author-plan-reference',
    semanticVerification: 'unverified',
  });
  const hits = response.metadata!.hits as Array<{ derivation: unknown }>;
  expect(hits.every((hit) => (hit.derivation as { status: string }).status === 'current')).toBe(
    true,
  );
  expect(hits[0].derivation).toMatchObject({ historicalQualification: 'unverified' });
  expect(response.output).toContain('已核对当前图的派生记录；历史事实未经核实。');
});

it('same-version external source edit is stale and late old input cannot replace stored rows', async () => {
  const before = rowSnapshot();
  const changed = structuredClone(doc);
  changed.relationship_graph!.edges[0].relationType = 'rivalry';
  replaceDocument(changed);
  expect(
    [...(await qualifications()).qualifications.values()].every(
      (value) => value.status === 'stale',
    ),
  ).toBe(true);
  expect((await queryRelationsHandler(host())).output).toContain('记录已过时');
  expect(() => reindexRelationGraph(doc.relationship_graph, projectId)).toThrow(
    'relation-source-input-changed',
  );
  expect(rowSnapshot()).toEqual(before);
  reindexRelationGraph(changed.relationship_graph, projectId);
  expect(
    [...(await qualifications()).qualifications.values()].every(
      (value) => value.status === 'current',
    ),
  ).toBe(true);
  expect(readFileSync(path.join(projectDir, 'project.yaml'), 'utf8')).toContain('rival');
});

it('same-byte file replacement and restore are stale until the original writer actually regenerates', async () => {
  const file = path.join(projectDir, 'project.yaml'),
    bytes = readFileSync(file);
  renameSync(file, `${file}.old`);
  writeFileSync(file, bytes);
  expect(
    [...(await qualifications()).qualifications.values()].every(
      (value) => value.status === 'stale',
    ),
  ).toBe(true);
  reindexRelationGraph(doc.relationship_graph, projectId);
  expect(
    [...(await qualifications()).qualifications.values()].every(
      (value) => value.status === 'current',
    ),
  ).toBe(true);
  unlinkSync(file);
  renameSync(`${file}.old`, file);
  expect(
    [...(await qualifications()).qualifications.values()].every(
      (value) => value.status === 'stale',
    ),
  ).toBe(true);
});

it('deleted source cannot qualify or trigger destructive regeneration', async () => {
  const scope = await NarrativeReadScope.open(projectId, host()),
    before = rowSnapshot();
  unlinkSync(path.join(projectDir, 'project.yaml'));
  const result = await qualifyRelationGraphIndex(scope);
  expect([...result.qualifications.values()].every((value) => value.status === 'stale')).toBe(true);
  expect(() => reindexRelationGraph(undefined, projectId)).toThrow();
  expect(rowSnapshot()).toEqual(before);
});

it('legacy rows without basis remain unverified despite identical current graph bytes', async () => {
  getDb().prepare('UPDATE closure_relation SET basis_json=NULL WHERE project_id=?').run(projectId);
  expect([...(await qualifications()).qualifications.values()]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ status: 'unverified', reason: 'producer-basis-missing' }),
    ]),
  );
  expect((await queryRelationsHandler(host())).metadata).toMatchObject({
    relationMaterialization: { status: 'unverified' },
  });
  getDb()
    .prepare("DELETE FROM closure_relation WHERE project_id=? AND source='graph'")
    .run(projectId);
  const missing = await queryRelationsHandler(host());
  expect(missing.metadata).toMatchObject({
    ok: true,
    count: 0,
    completeness: 'unverified-materialization',
    relationMaterialization: { status: 'unverified', reason: 'relation-materialization-missing' },
  });
  expect(missing.output).toContain('空结果不证明当前关系图为空');
  const empty = structuredClone(doc);
  empty.relationship_graph!.edges = [];
  replaceDocument(empty);
  reindexRelationGraph(empty.relationship_graph, projectId);
  const zero = await queryRelationsHandler(host());
  expect(zero.metadata).toMatchObject({
    ok: true,
    count: 0,
    completeness: 'unverified-materialization',
    relationMaterialization: {
      status: 'unverified',
      reason: 'relation-empty-materialization-proof-missing',
    },
  });
  expect(zero.output).toContain('空结果不证明当前关系图为空');
});

it('legacy SQLite schema migration adds nullable proof without backfilling old rows', async () => {
  getDb().exec('ALTER TABLE closure_relation DROP COLUMN basis_json');
  closeDb();
  expect(getDb().pragma('table_info(closure_relation)')).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'basis_json' })]),
  );
  expect(
    [...(await qualifications()).qualifications.values()].every(
      (value) => value.status === 'unverified',
    ),
  ).toBe(true);
  expect(rowSnapshot()).toHaveLength(2);
});

it('changed producer recipe is stale rather than a content-equality current shortcut', async () => {
  getDb()
    .prepare(
      "UPDATE closure_relation SET basis_json=json_set(basis_json,'$.recipe','old-recipe') WHERE project_id=?",
    )
    .run(projectId);
  expect(
    [...(await qualifications()).qualifications.values()].every(
      (value) => value.status === 'stale' && value.reason === 'relation-recipe-changed',
    ),
  ).toBe(true);
});

it('same local edge identifiers stay isolated and a foreign proof never qualifies the local row', async () => {
  const other = structuredClone(doc);
  other.meta.id = 'other-work';
  const otherDir = path.join(fixture.home, 'other');
  const otherId = register(otherDir, other);
  reindexRelationGraph(other.relationship_graph, otherId);
  expect(rowSnapshot()).toHaveLength(4);
  const proof = getDb()
    .prepare('SELECT basis_json FROM closure_relation WHERE project_id=? LIMIT 1')
    .get(otherId) as { basis_json: string };
  getDb()
    .prepare('UPDATE closure_relation SET basis_json=? WHERE project_id=?')
    .run(proof.basis_json, projectId);
  expect(
    [...(await qualifications()).qualifications.values()].every(
      (value) => value.status === 'stale',
    ),
  ).toBe(true);
  expect(readFileSync(path.join(otherDir, 'project.yaml'), 'utf8')).toContain('other-work');
});

it('partial materialization and tampered payload cannot be reported current', async () => {
  getDb()
    .prepare('DELETE FROM closure_relation WHERE relation_id=?')
    .run(`${projectId}:graph:second-edge`);
  expect([...(await qualifications()).qualifications.values()]).toEqual([
    expect.objectContaining({
      status: 'unverified',
      reason: 'relation-materialization-incomplete',
    }),
  ]);
  reindexRelationGraph(doc.relationship_graph, projectId);
  getDb()
    .prepare("UPDATE closure_relation SET relation_type='forged' WHERE relation_id=?")
    .run(`${projectId}:graph:same-edge`);
  expect((await qualifications()).qualifications.get(`${projectId}:graph:same-edge`)).toMatchObject(
    { status: 'stale', reason: 'relation-materialization-changed' },
  );
  const response = await queryRelationsHandler(host());
  expect(response.metadata).toMatchObject({ ok: true, count: 2 });
  const hits = response.metadata!.hits as Array<{
    entryId: string;
    depth: number;
    derivation: { status: string; reason: string };
  }>;
  expect(hits.find((hit) => hit.entryId === 'c')).toMatchObject({
    depth: 2,
    derivation: { status: 'stale', reason: 'relation-materialization-changed' },
  });
  expect(response.output).not.toContain('已核对当前作者关系图');
});

it('cancelled writer preserves the original rows and cancelled reader reports no current result', async () => {
  const controller = new AbortController();
  controller.abort();
  const before = rowSnapshot();
  expect(() =>
    reindexRelationGraph(doc.relationship_graph, projectId, controller.signal),
  ).toThrow();
  expect(rowSnapshot()).toEqual(before);
  const ctx = host();
  ctx.abort = controller.signal;
  expect((await queryRelationsHandler(ctx)).metadata).toMatchObject({
    ok: false,
    reason: 'cancelled',
  });
});

it('duplicate authored edge or node identifiers cannot replace rows or qualify a lossy current graph', async () => {
  const before = rowSnapshot();
  const duplicate = structuredClone(doc);
  duplicate.relationship_graph!.edges[1].id = duplicate.relationship_graph!.edges[0].id;
  replaceDocument(duplicate);
  expect(() => reindexRelationGraph(duplicate.relationship_graph, projectId)).toThrow(
    'duplicate-relation-id',
  );
  expect(rowSnapshot()).toEqual(before);
  expect(
    [...(await qualifications()).qualifications.values()].every(
      (value) => value.status !== 'current',
    ),
  ).toBe(true);
  const duplicateNodes = structuredClone(doc);
  duplicateNodes.relationship_graph!.nodes[1].id = duplicateNodes.relationship_graph!.nodes[0].id;
  replaceDocument(duplicateNodes);
  expect(() => reindexRelationGraph(duplicateNodes.relationship_graph, projectId)).toThrow(
    'duplicate-relation-node-id',
  );
  expect(rowSnapshot()).toEqual(before);
});

it('final synchronous delivery refuses an actual chapter change inside the last host validation', async () => {
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  const chapter = path.join(projectDir, 'chapters/ch-a.md');
  writeFileSync(chapter, 'Actual read dependency.');
  const identity = resolveProjectWorkIdentity(projectDir);
  if (!identity.ok) throw new Error('missing fixture work');
  const observed = observeSourceLive(projectDir, {
    work: identity.identity,
    domain: 'chapter-file',
    sourceId: 'ch-a',
  });
  if (!observed.ok) throw new Error('missing actual chapter source');
  const prepare = NarrativeReadScope.prototype.prepareEntries;
  // Register a real additional read dependency through the original qualifier;
  // this does not manufacture a current chunk/vector or native input proof.
  const spy = vi
    .spyOn(NarrativeReadScope.prototype, 'prepareEntries')
    .mockImplementation(async function (this: NarrativeReadScope) {
      const entries = await prepare.call(this);
      expect(await this.qualifyRefs([observed.observation.ref])).toBe(true);
      return entries;
    });
  try {
    const ctx = host();
    let calls = 0;
    ctx.validateReadContext = async () => {
      if (++calls === 4) writeFileSync(chapter, 'Changed during the last await.');
    };
    const response = await queryRelationsHandler(ctx);
    expect(calls).toBe(4);
    expect(response.metadata).toMatchObject({ ok: false, reason: 'relation-unavailable' });
    expect(response.output).toContain('read-source-changed:chapter-file:ch-a');
  } finally {
    spy.mockRestore();
  }
});

it('cold reopened SQLite reads retain production basis and do not replay or change source or derived records', async () => {
  const source = readFileSync(path.join(projectDir, 'project.yaml')),
    before = rowSnapshot();
  closeDb();
  const response = await queryRelationsHandler(host());
  expect(response.metadata).toMatchObject({ ok: true, count: 2 });
  expect(rowSnapshot()).toEqual(before);
  expect(readFileSync(path.join(projectDir, 'project.yaml'))).toEqual(source);
});

it('final delivery refuses source changes after qualifications rather than delivering a current stale result', async () => {
  const ctx = host();
  let calls = 0;
  ctx.validateReadContext = async () => {
    if (++calls === 4)
      replaceDocument({ ...doc, meta: { ...doc.meta, name: 'Changed while reading' } });
  };
  expect((await queryRelationsHandler(ctx)).metadata).toMatchObject({
    ok: false,
    reason: 'relation-unavailable',
  });
  reindexRelationGraph(doc.relationship_graph, projectId);
  const scope = await NarrativeReadScope.open(projectId, host());
  const qualified = await qualifyRelationGraphIndex(scope);
  replaceDocument({ ...doc, meta: { ...doc.meta, name: 'Final changed source' } });
  expect(() => qualified.assertCurrent()).toThrow('relation-source-file-changed');
});

it('setting-link and historical graph data remain visible only as unverified author references', async () => {
  getDb()
    .prepare(`INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source)
    VALUES ('!legacy-setting',?,'a','b','setting_link','setting_link')`)
    .run(projectId);
  expect((await qualifications()).qualifications.get('!legacy-setting')).toMatchObject({
    status: 'unverified',
    reason: 'setting-link-producer-basis-missing',
  });
  const response = await queryRelationsHandler(host());
  expect(response.metadata).toMatchObject({ ok: true, count: 2 });
  const hits = response.metadata!.hits as Array<{
    entryId: string;
    derivation: { status: string; reason: string };
  }>;
  expect(hits.find((hit) => hit.entryId === 'c')).toMatchObject({
    derivation: { status: 'unverified', reason: 'setting-link-producer-basis-missing' },
  });
  expect(response.output).not.toContain('已核对当前作者关系图');
  expect((await queryRelationsHandler(host('reader'))).metadata).toMatchObject({ ok: false });
  expect(rowSnapshot()).toHaveLength(3);
});
