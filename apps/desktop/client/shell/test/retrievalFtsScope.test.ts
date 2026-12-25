import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';

// Each invocation retains its own fixture. No real profile or directory removal.
const fixtureHome = vi.hoisted(
  () => `${process.env.TEMP ?? process.cwd()}/fts-scope-${process.pid}-${Date.now()}`,
);
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const overridden = { ...actual, homedir: () => fixtureHome };
  return { ...overridden, default: overridden };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixtureHome, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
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

const projectId = '00001';
const foreignProjectId = '00002';
const topN = 3;
const dominantBody = 'texas '.repeat(30);
const targetBody = `texas ${'unrelated '.repeat(200)}`;
const offline = { resolveModel: () => null, resolveRerankModel: () => null };
const model: ResolvedModel = {
  keyId: 'fixture',
  modelId: 'fixture-embedding',
  protocol: 'openai-compatible',
  baseUrl: 'http://localhost:0',
  apiKey: 'fixture',
  capability: 'embedding',
};
const vector = (slot: number): number[] =>
  Array.from({ length: EMBED_DIM }, (_, i) => (i === slot ? 1 : 0));

function seedEntry(
  id: string,
  opts: {
    project?: string;
    type?: string;
    status?: string | null;
    visibility?: string;
    sourceKind?: string;
    body?: string;
    chapterId?: string;
    chapterIndex?: number;
  } = {},
): void {
  getDb()
    .prepare(`INSERT INTO closure_entry
    (entry_id, project_id, entry_type, source_kind, name, body_text, status, visibility,
     chapter_id, chapter_index, char_start, char_end, para_start, para_end)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      id,
      opts.project ?? projectId,
      opts.type ?? 'character',
      opts.sourceKind ?? 'project_yaml',
      id,
      opts.body ?? dominantBody,
      opts.status === undefined ? 'active' : opts.status,
      opts.visibility ?? 'known',
      opts.chapterId ?? null,
      opts.chapterIndex ?? null,
      opts.chapterId ? 7 : null,
      opts.chapterId ? 29 : null,
      opts.chapterId ? 1 : null,
      opts.chapterId ? 3 : null,
    );
}

function seedCraft(
  id: string,
  opts: {
    type?: string;
    tags?: string[];
    sourceKind?: string;
    body?: string;
  } = {},
): void {
  const sourceKind = opts.sourceKind ?? 'user';
  let sourceProofJson: string | null = null;
  if (sourceKind === 'material_chunk') {
    const m = /^mat:([^.]+)\./.exec(id);
    if (m) sourceProofJson = JSON.stringify({ refs: [{ domain: 'material', sourceId: m[1] }] });
  }
  getDb()
    .prepare(`INSERT INTO closure_craft_entry
    (craft_id, craft_type, source_kind, name, body_text, tags, source_proof_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(
      id,
      opts.type ?? 'playbook',
      sourceKind,
      id,
      opts.body ?? dominantBody,
      opts.tags === undefined ? null : JSON.stringify(opts.tags),
      sourceProofJson,
    );
}

function seedMaterial(
  id: string,
  scope: 'project' | 'global',
  status: string,
  owner: string | null = null,
): void {
  getDb()
    .prepare(`INSERT INTO closure_material
    (material_id, scope, project_id, name, source_path, format, provenance_json,
     quality_json, chapters_json, content_hash, char_count, status)
    VALUES (?, ?, ?, ?, ?, 'md', '{}', '{}', '[]', 'fixture', 100, ?)`)
    .run(id, scope, owner, id, `materials/${id}.md`, status);
}

function seedProjectMaterial(id: string): string {
  const entryId = `${projectId}:${id}.ch0#c0`;
  seedEntry(entryId, {
    type: 'material',
    sourceKind: 'material',
    status: null,
    chapterId: `${id}.ch0`,
    chapterIndex: 0,
  });
  return entryId;
}

function seedCard(id: string, status: string): void {
  getDb()
    .prepare(`INSERT INTO closure_craft_card
    (card_id, category, term_id, title, claim_json, teachings_json, status,
     confidence, created_at, updated_at)
    VALUES (?, 'fixture', 'fixture', ?, '{}', '[]', ?, 1, 'fixture', 'fixture')`)
    .run(id, id, status);
  seedCraft(`card:${id}`, { sourceKind: 'craft_card' });
}

function rawStoryCandidates(): string[] {
  return (
    getDb()
      .prepare('SELECT entry_id FROM entry_fts WHERE entry_fts MATCH ? ORDER BY rank LIMIT ?')
      .all('"texas"', topN) as { entry_id: string }[]
  ).map((row) => row.entry_id);
}

function rawCraftCandidates(): string[] {
  return (
    getDb()
      .prepare(
        'SELECT craft_id FROM closure_craft_fts WHERE closure_craft_fts MATCH ? ORDER BY rank LIMIT ?',
      )
      .all('"texas"', topN) as { craft_id: string }[]
  ).map((row) => row.craft_id);
}

beforeEach(() => {
  setSyntheticQueryEmbedder(null);
  const db = getDb();
  ensureLegacyVecTables(db);
  db.exec(`DELETE FROM closure_entry; DELETE FROM closure_craft_entry;
    DELETE FROM closure_material; DELETE FROM closure_craft_card;`);
  if (isSqliteVecAvailable()) db.exec('DELETE FROM entry_vec; DELETE FROM closure_craft_vec;');
});
afterAll(closeDb);

describe('FTS eligibility before candidate truncation (real SQLite production schema)', () => {
  it('keeps project candidates when another work occupies the whole raw FTS window', async () => {
    for (let i = 0; i < 30; i++) seedEntry(`foreign-${i}`, { project: foreignProjectId });
    for (let i = 0; i < topN; i++) seedEntry(`local-${i}`, { body: targetBody });
    expect(rawStoryCandidates().every((id) => id.startsWith('foreign-'))).toBe(true);
    const hits = await searchClosure(projectId, 'texas', { k: topN, topN }, offline);
    expect(hits.map((h) => h.entryId).sort()).toEqual(['local-0', 'local-1', 'local-2']);
    expect(hits[0].score).toBeCloseTo(computeRrfScore(1, null), 12);
    expect(hits.every((h) => h.projectId === projectId && h.vecDistance === undefined)).toBe(true);
  });

  it.each([
    { label: 'entry type', blocked: { type: 'location' }, filter: { entryType: 'character' } },
    { label: 'deprecated status', blocked: { status: 'deprecated' }, filter: { status: 'active' } },
    { label: 'NULL status', blocked: { status: null }, filter: { status: 'active' } },
    { label: 'visibility', blocked: { visibility: 'secret' }, filter: { visibility: 'known' } },
  ])('applies $label before FTS ranks and LIMIT', async ({ blocked, filter }) => {
    for (let i = 0; i < 25; i++) seedEntry(`blocked-${i}`, blocked);
    seedEntry('eligible', { body: targetBody });
    expect(rawStoryCandidates().every((id) => id.startsWith('blocked-'))).toBe(true);
    const hits = await searchClosure(projectId, 'texas', { ...filter, k: topN, topN }, offline);
    expect(hits.map((h) => h.entryId)).toEqual(['eligible']);
    expect(hits[0].score).toBeCloseTo(computeRrfScore(1, null), 12);
  });

  it('preserves unfiltered NULL status and current delete-trigger semantics', async () => {
    for (let i = 0; i < 25; i++) seedEntry(`deleted-${i}`);
    getDb().exec("DELETE FROM closure_entry WHERE entry_id LIKE 'deleted-%'");
    seedEntry('null-status', { status: null, body: targetBody });
    const hits = await searchClosure(projectId, 'texas', { k: topN, topN }, offline);
    expect(hits.map((h) => h.entryId)).toEqual(['null-status']);
    expect(rawStoryCandidates()).toEqual(['null-status']);
  });

  it('qualifies project material registration, lane and lifecycle before the FTS window', async () => {
    const states = ['delete-pending', 'failed', 'pending', 'ready', 'ready', 'ready'];
    for (let i = 0; i < states.length; i++) {
      const id = `mat-${String(i).padStart(12, '0')}`;
      // Last three: wrong project, global lane, deleted registration.
      if (i !== 5)
        seedMaterial(
          id,
          i === 4 ? 'global' : 'project',
          states[i],
          i === 3 ? foreignProjectId : i === 4 ? null : projectId,
        );
      seedProjectMaterial(id);
    }
    const eligible = 'mat-000000000099';
    seedMaterial(eligible, 'project', 'low-confidence', projectId);
    const id = seedProjectMaterial(eligible);
    getDb().prepare('UPDATE closure_entry SET body_text=? WHERE entry_id=?').run(targetBody, id);
    expect(rawStoryCandidates()).not.toContain(id);
    const hits = await searchClosure(
      projectId,
      'texas',
      { k: topN, topN, entryType: 'material' },
      offline,
    );
    expect(hits.map((h) => h.entryId)).toEqual([id]);
    expect(hits[0]).toMatchObject({
      sourceKind: 'material',
      bodyText: targetBody,
      chapterId: `${eligible}.ch0`,
      chapterIndex: 0,
      charStart: 7,
      charEnd: 29,
      paraStart: 1,
      paraEnd: 3,
    });
    expect(
      await searchClosure(projectId, 'texas', { status: 'active', k: topN, topN }, offline),
    ).toEqual([]);
  });

  it.each([
    { label: 'craft type', blocked: { type: 'other' }, filter: { craftType: 'playbook' } },
    { label: 'tags', blocked: { tags: ['other'] }, filter: { tags: ['#target'] } },
  ])('applies $label before the global craft FTS window', async ({ blocked, filter }) => {
    for (let i = 0; i < 25; i++) seedCraft(`blocked-${i}`, blocked);
    seedCraft('eligible', { body: targetBody, tags: ['target'] });
    expect(rawCraftCandidates().every((id) => id.startsWith('blocked-'))).toBe(true);
    const hits = await searchCraft('texas', { ...filter, k: topN, topN }, offline);
    expect(hits.map((h) => h.craftId)).toEqual(['eligible']);
    expect(hits[0].score).toBeCloseTo(computeRrfScore(1, null), 12);
  });

  it('excludes missing/unverified craft cards and material_chunk rows from searchCraft while recall hits closure_global_material_chunk', async () => {
    seedCard('pending', 'pending_review');
    seedCard('rejected', 'rejected');
    seedCraft('card:deleted', { sourceKind: 'craft_card' });
    for (const [i, status] of ['delete-pending', 'failed', 'pending', 'ready', 'ready'].entries()) {
      const id = `mat-${String(i).padStart(12, '0')}`;
      if (i !== 4)
        seedMaterial(id, i === 3 ? 'project' : 'global', status, i === 3 ? projectId : null);
      seedCraft(`mat:${id}.ch0#c0`, { type: 'material', sourceKind: 'material_chunk' });
    }
    seedCard('verified', 'verified');
    getDb()
      .prepare('UPDATE closure_craft_entry SET body_text=? WHERE craft_id=?')
      .run(targetBody, 'card:verified');
    const material = 'mat-000000000099';
    seedMaterial(material, 'global', 'ready');
    seedCraft(`mat:${material}.ch0#c0`, {
      type: 'material',
      sourceKind: 'material_chunk',
      body: targetBody,
    });
    getDb()
      .prepare(
        `INSERT INTO closure_global_material_chunk
           (chunk_id, material_id, chapter_index, chunk_no, name, body_text, rating_scope, updated_at)
         VALUES (?, ?, 0, 0, ?, ?, 'general', datetime('now'))`,
      )
      .run(`mat:${material}.ch0#c0`, material, 'global-mat', targetBody);
    expect(rawCraftCandidates()).not.toContain('card:verified');
    const hits = await searchCraft('texas', { k: topN, topN }, offline);
    expect(hits.map((h) => h.craftId)).toEqual(['card:verified']);
    expect(hits.map((h) => h.sourceKind)).toEqual(['craft_card']);
    const recallHits = searchGlobalMaterialsForRecall({
      query: 'texas',
      limit: topN,
      allowAdult: false,
    });
    expect(recallHits.map((h) => h.materialId)).toContain(material);
  });

  it('keeps project and global craft indices separate, including unrestricted source kinds', async () => {
    seedEntry('project-only', { sourceKind: 'setting_md' });
    seedCraft('craft-only', { sourceKind: 'bundled' });
    const story = await searchClosure(projectId, 'texas', { k: topN, topN }, offline);
    const craft = await searchCraft('texas', { k: topN, topN }, offline);
    expect(story.map((h) => h.entryId)).toEqual(['project-only']);
    expect(craft.map((h) => h.craftId)).toEqual(['craft-only']);
  });

  it('uses scoped FTS ranks in real hybrid RRF for both project and craft queries', async () => {
    expect(isSqliteVecAvailable()).toBe(true);
    for (let i = 0; i < 25; i++) {
      seedEntry(`foreign-${i}`, { project: foreignProjectId });
      seedCraft(`other-${i}`, { type: 'other' });
    }
    seedEntry('local', { body: targetBody });
    seedCraft('global', { body: targetBody });
    getDb()
      .prepare(`INSERT INTO entry_vec
      (vector_id, project_id, entry_id, entry_type, source_kind, vector_kind, status, visibility, embedding)
      VALUES ('local#body', ?, 'local', 'character', 'project_yaml', 'body', 'active', 'known', ?)`)
      .run(projectId, floatArrayToBuffer(vector(0)));
    getDb()
      .prepare(`INSERT INTO closure_craft_vec
      (vector_id, craft_id, craft_type, source_kind, vector_kind, embedding)
      VALUES ('global#body', 'global', 'playbook', 'user', 'body', ?)`)
      .run(floatArrayToBuffer(vector(0)));
    const deps = {
      resolveModel: () => model,
      embed: async () => vector(0),
      resolveRerankModel: () => null,
    };
    setSyntheticQueryEmbedder(async () => vector(0));
    const story = await searchClosure(projectId, 'texas', { k: topN, topN }, deps);
    const craft = await searchCraft('texas', { craftType: 'playbook', k: topN, topN }, deps);
    expect(story.map((h) => h.entryId)).toEqual(['local']);
    expect(craft.map((h) => h.craftId)).toEqual(['global']);
    for (const hit of [...story, ...craft]) {
      expect(hit.score).toBeCloseTo(computeRrfScore(1, 1), 12);
      expect(hit.vecDistance).toBeCloseTo(0, 8);
      expect(hit.vectorKind).toBe('body');
    }
  });

  it.each(['project', 'craft'] as const)(
    'recovers scoped FTS after real %s vec SQL failure and rerank failure, retaining the original query',
    async (lane) => {
      expect(isSqliteVecAvailable()).toBe(true);
      for (let i = 0; i < 25; i++) {
        seedEntry(`foreign-${i}`, { project: foreignProjectId });
        seedCraft(`other-${i}`, { type: 'other' });
      }
      for (let i = 0; i < 2; i++) {
        seedEntry(`local-${i}`, { body: targetBody });
        seedCraft(`global-${i}`, { body: targetBody });
      }
      const query = '  texas  ';
      const embed = vi.fn(async (_model: ResolvedModel, _query: string) => {
        // Reindex/schema replacement after the dimension probe: the hybrid SQL
        // now really fails; FTS retry still executes against the real database.
        getDb().exec(`DROP TABLE ${lane === 'project' ? 'entry_vec' : 'closure_craft_vec'}`);
        return vector(0);
      });
      setSyntheticQueryEmbedder(async (q) => embed(model, q));
      const rerank = vi.fn(async (_model: ResolvedModel, _query: string, _docs: string[]) => {
        throw new Error('fixture reranker unavailable');
      });
      const deps = { resolveModel: () => model, embed, resolveRerankModel: () => model, rerank };
      try {
        const hits =
          lane === 'project'
            ? await searchClosure(projectId, query, { k: topN, topN }, deps)
            : await searchCraft(query, { craftType: 'playbook', k: topN, topN }, deps);
        expect(hits).toHaveLength(2);
        expect(hits.every((h) => h.ftsRank !== undefined && h.vecDistance === undefined)).toBe(
          true,
        );
        expect(embed).toHaveBeenCalledWith(model, query);
        expect(rerank.mock.calls[0]?.[1]).toBe(query);
        expect(hits[0].score).toBeCloseTo(computeRrfScore(1, null), 12);
      } finally {
        closeDb(); // next fixture reopens the production schema, recreating vec0.
      }
    },
  );
});
