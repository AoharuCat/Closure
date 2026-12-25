import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  root: `${process.env.TEMP ?? process.cwd()}/craft-tags-${process.pid}-${Date.now()}`,
  home: '',
  sequence: 0,
  modelEnabled: false,
  queryVector: [] as number[],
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
  resolveEmbeddingModel: () =>
    fixture.modelEnabled
      ? {
          keyId: 'fixture',
          modelId: 'fixture-embedding',
          protocol: 'openai-compatible',
          baseUrl: 'http://localhost:0',
          apiKey: 'fixture',
          capability: 'embedding',
        }
      : null,
  resolveRerankModel: () => null,
}));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  generateEmbeddings: async () => ({ embeddings: [fixture.queryVector] }),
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
import { computeRrfScore } from '../main/db/closureRetrieval';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import { queryCraftHandler } from '../main/ipc/toolHandlers/closureCraftHandlers';
import {
  ensureLegacyVecTables,
  setSyntheticQueryEmbedder,
} from './helpers/syntheticRetrievalVectorMock';

const model: ResolvedModel = {
  keyId: 'fixture',
  modelId: 'fixture-embedding',
  protocol: 'openai-compatible',
  baseUrl: 'http://localhost:0',
  apiKey: 'fixture',
  capability: 'embedding',
};
const limit = { k: 1, topN: 1 };
const plans = [
  { name: 'structured', query: '', vec: false, fts: false },
  { name: 'FTS', query: 'texas', vec: false, fts: true },
  { name: 'vec', query: '*', vec: true, fts: false },
  { name: 'both', query: 'texas', vec: true, fts: true },
] as const;
let variableLimit = 0;

function vector(x: number): number[] {
  const result = Array<number>(EMBED_DIM).fill(0);
  result[0] = x;
  result[1] = Math.sqrt(1 - x * x);
  return result;
}

function craft(
  id: string,
  opts: { type?: string; source?: string; tags?: string | null; x?: number } = {},
): void {
  const type = opts.type ?? 'playbook';
  const source = opts.source ?? 'user';
  let sourceProofJson: string | null = null;
  if (source === 'material_chunk') {
    const m = /^mat:([^.]+)\./.exec(id);
    if (m) sourceProofJson = JSON.stringify({ refs: [{ domain: 'material', sourceId: m[1] }] });
  }
  const db = getDb();
  db.prepare(`INSERT INTO closure_craft_entry
    (craft_id, craft_type, source_kind, name, body_text, tags, source_proof_json)
    VALUES (?, ?, ?, ?, 'texas source', ?, ?)`).run(
    id,
    type,
    source,
    id,
    opts.tags ?? null,
    sourceProofJson,
  );
  db.prepare(`INSERT INTO closure_craft_vec
    (vector_id, craft_id, craft_type, source_kind, vector_kind, embedding)
    VALUES (?, ?, ?, ?, 'body', ?)`).run(
    `${id}#body`,
    id,
    type,
    source,
    floatArrayToBuffer(vector(opts.x ?? 1)),
  );
}

function card(id: string, status: string): void {
  getDb()
    .prepare(`INSERT INTO closure_craft_card
    (card_id, category, term_id, title, claim_json, teachings_json, status, confidence, created_at, updated_at)
    VALUES (?, 'fixture', 'fixture', ?, '{}', '[]', ?, 1, 'fixture', 'fixture')`)
    .run(id, id, status);
}

function material(id: string, scope: 'global' | 'project', status: string): void {
  getDb()
    .prepare(`INSERT INTO closure_material
    (material_id, scope, project_id, name, source_path, format, provenance_json, quality_json,
     chapters_json, content_hash, char_count, status)
    VALUES (?, ?, ?, ?, ?, 'md', '{}', '{}', '[]', 'fixture', 100, ?)`)
    .run(id, scope, scope === 'project' ? '00001' : null, id, `materials/${id}.md`, status);
}

function noQueryFailure(): void {
  expect(
    fixture.warnings
      .flat()
      .some((value) => typeof value === 'string' && value.includes('query failed')),
  ).toBe(false);
}

beforeEach(() => {
  fixture.home = `${fixture.root}/${++fixture.sequence}`;
  fixture.modelEnabled = false;
  fixture.queryVector = vector(1);
  fixture.warnings.length = 0;
  setSyntheticQueryEmbedder(null);
  const db = getDb();
  ensureLegacyVecTables(db);
  expect(isSqliteVecAvailable()).toBe(true); // actual installed extension; no skip/mock
  const options = db.pragma('compile_options') as { compile_options: string }[];
  const option = options.find((row) => row.compile_options.startsWith('MAX_VARIABLE_NUMBER='));
  expect(option).toBeDefined();
  variableLimit = Number(option!.compile_options.split('=')[1]);
  expect(variableLimit).toBeGreaterThan(0);
});
afterEach(closeDb); // retain every native fixture and profile

describe('craft requested-tag SQL parameters (CR9)', () => {
  it('records the loaded SQLite variable limit and JSON1/vec runtime', () => {
    const db = getDb();
    const version = db.prepare('SELECT sqlite_version() AS sqlite, vec_version() AS vec').get();
    process.stdout.write(
      `${JSON.stringify({ runtime: version, variableLimit, fixture: fixture.home })}\n`,
    );
    expect(db.prepare('SELECT value FROM json_each(?)').all('["tail"]')).toEqual([
      { value: 'tail' },
    ]);
  });

  for (const plan of plans) {
    it.each([undefined, 'playbook'])(
      `${plan.name}: large distinct tags keep the tail hit (type=%s)`,
      async (craftType) => {
        // More distinct tags than this loaded SQLite can bind even once. The
        // matching tag is LAST, so truncating the request would lose this hit.
        const tags = Array.from({ length: variableLimit + 1 }, (_, index) => `absent-${index}`);
        tags.push(' #tail-target ', 'tail-target', '', '  ');
        craft('eligible', { tags: '["tail-target","unrequested"]', x: 0 });
        for (let index = 0; index < 12; index++) {
          const id = `blocked-${index}`;
          if (index % 3 !== 2) card(id, index % 3 === 0 ? 'rejected' : 'pending_review');
          craft(`card:${id}`, { source: 'craft_card', tags: '["tail-target"]' });
          craft(`other-tag-${index}`, { tags: '["tail-target-suffix"]' });
          if (craftType) craft(`other-type-${index}`, { type: 'other', tags: '["tail-target"]' });
        }
        craft('malformed-tags', { tags: 'not-json' });
        craft('null-tags');
        setSyntheticQueryEmbedder(plan.vec ? async () => fixture.queryVector : null);
        const hits = await searchCraft(
          plan.query,
          { ...limit, craftType, tags },
          {
            resolveModel: () => (plan.vec ? model : null),
            embed: async () => fixture.queryVector,
            resolveRerankModel: () => null,
          },
        );
        expect(
          hits.map((hit) => hit.craftId),
          JSON.stringify(fixture.warnings),
        ).toEqual(['eligible']);
        expect(hits[0].ftsRank !== undefined).toBe(plan.fts);
        expect(hits[0].vecDistance !== undefined).toBe(plan.vec);
        expect(hits[0].score).toBeCloseTo(
          computeRrfScore(plan.fts ? 1 : null, plan.vec ? 1 : null),
          12,
        );
        if (plan.vec) expect(hits[0].vecDistance).toBeCloseTo(1, 8);
        noQueryFailure();
      },
    );

    it(`${plan.name}: empty normalized tags preserve global material lifecycle eligibility`, async () => {
      for (let index = 0; index < 16; index++) {
        const id = `mat-${index.toString(16).padStart(12, '0')}`;
        if (index % 4 !== 3)
          material(
            id,
            index % 4 === 2 ? 'project' : 'global',
            index % 4 === 0 ? 'delete-pending' : index % 4 === 1 ? 'failed' : 'ready',
          );
        craft(`mat:${id}.ch0#c0`, { source: 'material_chunk', type: 'material' });
      }
      const id = 'mat-ffffffffffff';
      material(id, 'global', 'low-confidence');
      craft(`mat:${id}.ch0#c0`, { source: 'material_chunk', type: 'material', x: 0 });
      setSyntheticQueryEmbedder(plan.vec ? async () => fixture.queryVector : null);
      const hits = await searchCraft(
        plan.query,
        { ...limit, craftType: 'material', tags: [' ', '#', ''] },
        {
          resolveModel: () => (plan.vec ? model : null),
          embed: async () => fixture.queryVector,
          resolveRerankModel: () => null,
        },
      );
      expect(hits.map((hit) => hit.craftId)).toEqual([`mat:${id}.ch0#c0`]);
      noQueryFailure();
    });
  }

  it('keeps OR tag matching and eligible verified cards', async () => {
    card('verified', 'verified');
    craft('card:verified', { source: 'craft_card', tags: '["second"]' });
    setSyntheticQueryEmbedder(async () => fixture.queryVector);
    const hits = await searchCraft(
      'texas',
      { ...limit, tags: ['first', '#second', 'second'] },
      {
        resolveModel: () => model,
        embed: async () => fixture.queryVector,
        resolveRerankModel: () => null,
      },
    );
    expect(hits.map((hit) => hit.craftId)).toEqual(['card:verified']);
    expect(hits[0].score).toBeCloseTo(computeRrfScore(1, 1), 12);
    noQueryFailure();
  });

  it('retains a successful FTS fallback when the vector table is unavailable', async () => {
    craft('eligible', { tags: '["tail-target"]' });
    setSyntheticQueryEmbedder(async () => {
      getDb().exec('DROP TABLE closure_craft_vec');
      return fixture.queryVector;
    });
    const hits = await searchCraft(
      'texas',
      { ...limit, tags: ['tail-target'] },
      {
        resolveModel: () => model,
        embed: async () => {
          getDb().exec('DROP TABLE closure_craft_vec');
          return fixture.queryVector;
        },
        resolveRerankModel: () => null,
      },
    );
    expect(hits.map((hit) => hit.craftId)).toEqual(['eligible']);
    expect(hits[0].ftsRank).toBeDefined();
    expect(hits[0].vecDistance).toBeUndefined();
    expect(fixture.warnings.flat()).toContain('craft Lance search degraded to FTS');
  });

  it('the real handler accepts the large tag request and returns its tail match', async () => {
    craft('eligible', { tags: '["tail-target"]' });
    const tags = Array.from({ length: variableLimit + 1 }, (_, index) => `absent-${index}`);
    tags.push('#tail-target');
    const result = await queryCraftHandler({
      params: { query: '', craft_type: 'playbook', tags, k: 1 },
      projectDir: fixture.home,
      sessionId: 'fixture',
      abort: new AbortController().signal,
    });
    expect(result.metadata?.count).toBe(1);
    expect(result.metadata).not.toHaveProperty('error');
    expect(result.output).toContain('eligible');
    noQueryFailure();
  });

  it.each([false, true])(
    'the real handler distinguishes valid empty results from final SQLite/retry failure (vec=%s)',
    async (useVec) => {
      const context = {
        params: { query: 'texas', tags: ['missing'], k: 1 },
        projectDir: fixture.home,
        sessionId: 'fixture',
        abort: new AbortController().signal,
      };
      fixture.modelEnabled = useVec;
      setSyntheticQueryEmbedder(useVec ? async () => fixture.queryVector : null);
      const empty = await queryCraftHandler(context);
      expect(empty.metadata).toMatchObject({ count: 0, hits: [] });
      expect(empty.output).toContain('未找到');
      noQueryFailure();
      getDb().exec('DROP TABLE closure_craft_fts');
      const failed = await queryCraftHandler(context);
      expect(failed.metadata).toHaveProperty(
        'error',
        expect.stringContaining('no such table: closure_craft_fts'),
      );
      expect(failed.output).toContain('检索失败:');
      expect(failed.output).not.toContain('未找到');
    },
  );
});
