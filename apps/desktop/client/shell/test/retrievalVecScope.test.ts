import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  home: `${process.env.TEMP ?? process.cwd()}/vec-scope-${process.pid}-${Date.now()}`,
  warnings: [] as unknown[][],
}));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const overridden = { ...actual, homedir: () => fixture.home };
  return { ...overridden, default: overridden };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({
    info: vi.fn(),
    warn: (...args: unknown[]) => fixture.warnings.push(args),
    error: vi.fn(),
  }),
}));
vi.mock('../main/db/vectorIntegration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/vectorIntegration')>();
  const { createSyntheticVectorIntegrationOverrides } = await import(
    './helpers/syntheticRetrievalVectorMock'
  );
  return { ...actual, ...createSyntheticVectorIntegrationOverrides() };
});

import { closeDb, getDb } from '@closure/storage-engine/db';
import { EMBED_DIM, floatArrayToBuffer } from '../main/db/closureIndexer';
import { isSqliteVecAvailable } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  computeRrfScore,
  searchClosure,
  searchGlobalMaterialsForRecall,
} from '../main/db/closureRetrieval';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import {
  ensureLegacyVecTables,
  setSyntheticQueryEmbedder,
} from './helpers/syntheticRetrievalVectorMock';

const project = '00001';
const foreignProject = '00002';
const model: ResolvedModel = {
  keyId: 'fixture',
  modelId: 'fixture-embedding',
  protocol: 'openai-compatible',
  baseUrl: 'http://localhost:0',
  apiKey: 'fixture',
  capability: 'embedding',
};
function vector(x: number): number[] {
  const result = Array<number>(EMBED_DIM).fill(0);
  result[0] = x;
  result[1] = Math.sqrt(1 - x * x);
  return result;
}
const deps = {
  resolveModel: () => model,
  embed: async () => vector(1),
  resolveRerankModel: () => null,
};
const limit = { k: 1, topN: 1 };

type StoryOptions = {
  project?: string;
  type?: string;
  source?: string;
  status?: string | null;
  visibility?: string;
  materialId?: string;
};
function storyVector(id: string, x: number, opts: StoryOptions = {}, canonical = true): void {
  const owner = opts.project ?? project;
  const type = opts.type ?? 'character';
  const source = opts.source ?? 'project_yaml';
  const status = opts.status === undefined ? 'active' : opts.status;
  const visibility = opts.visibility ?? 'known';
  if (canonical)
    getDb()
      .prepare(`INSERT INTO closure_entry
    (entry_id, project_id, entry_type, source_kind, name, body_text, status, visibility, chapter_id, chapter_index)
    VALUES (?, ?, ?, ?, ?, 'texas source', ?, ?, ?, ?)`)
      .run(
        id,
        owner,
        type,
        source,
        id,
        status,
        visibility,
        opts.materialId ? `${opts.materialId}.ch0` : null,
        opts.materialId ? 0 : null,
      );
  getDb()
    .prepare(`INSERT INTO entry_vec
    (vector_id, project_id, entry_id, entry_type, source_kind, vector_kind, status, visibility, embedding)
    VALUES (?, ?, ?, ?, ?, 'body', ?, ?, ?)`)
    .run(
      `${id}#body`,
      owner,
      id,
      type,
      source,
      status ?? '',
      visibility,
      floatArrayToBuffer(vector(x)),
    );
}

function craftVector(
  id: string,
  x: number,
  opts: { type?: string; source?: string; tags?: string[] } = {},
  canonical = true,
): void {
  const type = opts.type ?? 'playbook';
  const source = opts.source ?? 'user';
  let sourceProofJson: string | null = null;
  if (source === 'material_chunk') {
    const m = /^mat:([^.]+)\./.exec(id);
    if (m) sourceProofJson = JSON.stringify({ refs: [{ domain: 'material', sourceId: m[1] }] });
  }
  if (canonical)
    getDb()
      .prepare(`INSERT INTO closure_craft_entry
    (craft_id, craft_type, source_kind, name, body_text, tags, source_proof_json)
    VALUES (?, ?, ?, ?, 'texas source', ?, ?)`)
      .run(id, type, source, id, JSON.stringify(opts.tags ?? []), sourceProofJson);
  getDb()
    .prepare(`INSERT INTO closure_craft_vec
    (vector_id, craft_id, craft_type, source_kind, vector_kind, embedding)
    VALUES (?, ?, ?, ?, 'body', ?)`)
    .run(`${id}#body`, id, type, source, floatArrayToBuffer(vector(x)));
}

function material(
  id: string,
  scope: 'project' | 'global',
  status: string,
  owner: string | null,
): void {
  getDb()
    .prepare(`INSERT INTO closure_material
    (material_id, scope, project_id, name, source_path, format, provenance_json, quality_json,
     chapters_json, content_hash, char_count, status)
    VALUES (?, ?, ?, ?, ?, 'md', '{}', '{}', '[]', 'fixture', 100, ?)`)
    .run(id, scope, owner, id, `materials/${id}.md`, status);
}
const materialId = (index: number): string => `mat-${index.toString(16).padStart(12, '0')}`;

function card(id: string, status: string): void {
  getDb()
    .prepare(`INSERT INTO closure_craft_card
    (card_id, category, term_id, title, claim_json, teachings_json, status, confidence, created_at, updated_at)
    VALUES (?, 'fixture', 'fixture', ?, '{}', '[]', ?, 1, 'fixture', 'fixture')`)
    .run(id, id, status);
}

function rawIds(table: 'entry_vec' | 'closure_craft_vec', count = 8): string[] {
  return (
    getDb()
      .prepare(`SELECT vector_id FROM ${table} WHERE embedding MATCH ? AND k=?`)
      .all(floatArrayToBuffer(vector(1)), count) as { vector_id: string }[]
  ).map((row) => row.vector_id);
}
function expectNoQueryFailure(): void {
  expect(
    fixture.warnings
      .flat()
      .some((value) => typeof value === 'string' && value.includes('query failed')),
  ).toBe(false);
}

beforeEach(() => {
  const db = getDb();
  ensureLegacyVecTables(db);
  setSyntheticQueryEmbedder(async () => vector(1));
  expect(isSqliteVecAvailable()).toBe(true); // real native extension, never skip/fake the vector arm
  db.exec(`DELETE FROM closure_entry; DELETE FROM closure_craft_entry;
    DELETE FROM closure_material; DELETE FROM closure_craft_card;
    DELETE FROM entry_vec; DELETE FROM closure_craft_vec;`);
  fixture.warnings.length = 0;
});
afterAll(closeDb); // retained fixture; no directory deletion

describe('native vec candidate eligibility before k (production schema, actual extension)', () => {
  it('already isolates work/type/status/NULL/visibility inside native KNN', async () => {
    for (let i = 0; i < 12; i++) {
      storyVector(`foreign-${i}`, 1, { project: foreignProject });
      storyVector(`type-${i}`, 1, { type: 'location' });
      storyVector(`deprecated-${i}`, 1, { status: 'deprecated' });
      storyVector(`null-${i}`, 1, { status: null });
      storyVector(`hidden-${i}`, 1, { visibility: 'secret' });
    }
    storyVector('eligible', 0);
    expect(rawIds('entry_vec').every((id) => id !== 'eligible#body')).toBe(true);
    const hits = await searchClosure(
      project,
      '*',
      { ...limit, entryType: 'character', status: 'active', visibility: 'known' },
      deps,
    );
    expect(hits.map((h) => h.entryId)).toEqual(['eligible']);
    expect(hits[0].vecDistance).toBeCloseTo(1, 8);
    expectNoQueryFailure();
  });

  it('does not let orphan vectors with deleted canonical entries consume project k', async () => {
    for (let i = 0; i < 30; i++) storyVector(`deleted-${i}`, 1, {}, false);
    storyVector('eligible', 0);
    expect(rawIds('entry_vec').every((id) => id.startsWith('deleted-'))).toBe(true);
    const hits = await searchClosure(project, '*', limit, deps);
    expect(hits.map((h) => h.entryId)).toEqual(['eligible']);
    expect(hits[0].score).toBeCloseTo(computeRrfScore(null, 1), 12);
    expectNoQueryFailure();
  });

  it('filters project material registration lifecycle and lane before native k', async () => {
    for (let i = 0; i < 30; i++) {
      const id = materialId(i);
      if (i % 6 !== 5)
        material(
          id,
          i % 6 === 4 ? 'global' : 'project',
          ['delete-pending', 'failed', 'pending', 'ready', 'ready'][i % 6],
          i % 6 === 3 ? foreignProject : i % 6 === 4 ? null : project,
        );
      storyVector(`${id}.ch0#c0`, 1, {
        type: 'material',
        source: 'material',
        status: null,
        materialId: id,
      });
    }
    const id = materialId(99);
    material(id, 'project', 'low-confidence', project);
    storyVector('eligible', 0, {
      type: 'material',
      source: 'material',
      status: null,
      materialId: id,
    });
    const hits = await searchClosure(project, '*', { ...limit, entryType: 'material' }, deps);
    expect(hits.map((h) => h.entryId)).toEqual(['eligible']);
    expect(hits[0]).toMatchObject({
      sourceKind: 'material',
      chapterId: `${id}.ch0`,
      bodyText: 'texas source',
    });
    expectNoQueryFailure();
  });

  it('already applies craft type inside native KNN', async () => {
    for (let i = 0; i < 30; i++) craftVector(`other-${i}`, 1, { type: 'other' });
    craftVector('eligible', 0);
    const hits = await searchCraft('*', { ...limit, craftType: 'playbook' }, deps);
    expect(hits.map((h) => h.craftId)).toEqual(['eligible']);
    expectNoQueryFailure();
  });

  it('filters craft tags before k and keeps the full eligible set, including the last inserted nearest row', async () => {
    for (let i = 0; i < 40; i++) craftVector(`blocked-${i}`, 1, { tags: ['other'] });
    for (let i = 0; i < 40; i++) craftVector(`eligible-far-${i}`, 0, { tags: ['target'] });
    craftVector('eligible-near-last', 0.8, { tags: ['target'] });
    expect(rawIds('closure_craft_vec').every((id) => id.startsWith('blocked-'))).toBe(true);
    const hits = await searchCraft('*', { ...limit, tags: ['#target'] }, deps);
    expect(hits.map((h) => h.craftId)).toEqual(['eligible-near-last']);
    expect(hits[0].vecDistance).toBeCloseTo(0.2, 6);
    expectNoQueryFailure();
  });

  it('does not let deleted/unverified craft-card vectors consume k', async () => {
    for (let i = 0; i < 30; i++) {
      const id = `blocked-${i}`;
      if (i % 3 !== 2) card(id, i % 3 === 0 ? 'rejected' : 'pending_review');
      craftVector(`card:${id}`, 1, { source: 'craft_card' });
    }
    card('verified', 'verified');
    craftVector('card:verified', 0, { source: 'craft_card' });
    const hits = await searchCraft('*', limit, deps);
    expect(hits.map((h) => h.craftId)).toEqual(['card:verified']);
    expectNoQueryFailure();
  });

  it('excludes global material_chunk and orphan craft vectors from searchCraft while recall hits closure_global_material_chunk', async () => {
    for (let i = 0; i < 30; i++) {
      const id = materialId(i);
      if (i % 5 !== 4)
        material(
          id,
          i % 5 === 3 ? 'project' : 'global',
          ['delete-pending', 'failed', 'pending', 'ready'][i % 5],
          i % 5 === 3 ? project : null,
        );
      craftVector(`mat:${id}.ch0#c0`, 1, { type: 'material', source: 'material_chunk' });
      craftVector(`orphan-${i}`, 1, {}, false);
    }
    const id = materialId(99);
    material(id, 'global', 'ready', null);
    craftVector(`mat:${id}.ch0#c0`, 0, { type: 'material', source: 'material_chunk' });
    craftVector('eligible-guide', 0, { type: 'playbook', source: 'bundled' });
    getDb()
      .prepare(
        `INSERT INTO closure_global_material_chunk
           (chunk_id, material_id, chapter_index, chunk_no, name, body_text, rating_scope, updated_at)
         VALUES (?, ?, 0, 0, ?, ?, 'general', datetime('now'))`,
      )
      .run(`mat:${id}.ch0#c0`, id, 'global-mat', 'texas vector recall passage');
    const hits = await searchCraft('*', limit, deps);
    expect(hits.map((h) => h.craftId)).toEqual(['eligible-guide']);
    expect(hits.some((h) => h.sourceKind === 'material_chunk')).toBe(false);
    expect(
      searchGlobalMaterialsForRecall({ query: 'texas', limit: 5, allowAdult: false }).map(
        (h) => h.materialId,
      ),
    ).toContain(id);
    expectNoQueryFailure();
  });

  it.each(['project', 'craft'] as const)(
    'uses qualified %s vector ranks in hybrid RRF',
    async (lane) => {
      if (lane === 'project') {
        for (let i = 0; i < 30; i++) storyVector(`orphan-${i}`, 1, {}, false);
        storyVector('eligible', 0);
      } else {
        for (let i = 0; i < 30; i++) craftVector(`blocked-${i}`, 1, { tags: ['other'] });
        craftVector('eligible', 0, { tags: ['target'] });
      }
      const hits =
        lane === 'project'
          ? await searchClosure(project, 'texas', limit, deps)
          : await searchCraft('texas', { ...limit, tags: ['target'] }, deps);
      expect(hits).toHaveLength(1);
      expect(hits[0].score).toBeCloseTo(computeRrfScore(1, 1), 12);
      expect(hits[0].ftsRank).toBeDefined();
      expect(hits[0].vecDistance).toBeCloseTo(1, 8);
      expectNoQueryFailure();
    },
  );

  it.each(['project', 'craft'] as const)(
    'returns a genuinely empty native %s eligible set without query failure',
    async (lane) => {
      if (lane === 'project') storyVector('orphan', 1, {}, false);
      else craftVector('blocked', 1, { tags: ['other'] });
      const hits =
        lane === 'project'
          ? await searchClosure(project, '*', limit, deps)
          : await searchCraft('*', { ...limit, tags: ['target'] }, deps);
      expect(hits).toEqual([]);
      expectNoQueryFailure();
    },
  );

  it('excludes rows with malformed (non-NULL, non-JSON) tags text instead of failing the tags query', async () => {
    // CR-2（review-fixes）：tags 列被污染成 malformed JSON 文本时 json_each 会抛错炸掉
    // 整条查询；json_valid 前卫使脏行静默失格——查询不失败、干净行照常命中。
    craftVector('eligible-clean', 0, { tags: ['target'] });
    // 先插向量行（canonical=false 不写行），再手工写 tags 为 malformed 文本的 canonical 行。
    craftVector('corrupted-tags', 1, { tags: [] }, false);
    getDb()
      .prepare(`INSERT INTO closure_craft_entry
      (craft_id, craft_type, source_kind, name, body_text, tags)
      VALUES ('corrupted-tags', 'playbook', 'user', 'corrupted', 'texas source', 'not-json')`)
      .run();
    const hits = await searchCraft('*', { ...limit, tags: ['target'] }, deps);
    expect(hits.map((h) => h.craftId)).toEqual(['eligible-clean']);
    expectNoQueryFailure();
  });
});
