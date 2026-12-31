import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SdkNwmProjection, SdkNwmViewBinding, SourceRef } from '@closure/shared-contracts';
import {
  EmbeddedSqliteGraphRuntime,
  SDK_NWM_BUILD_COMPLETE_MARKER,
  type SdkNwmOperationAuthority,
} from '../src/graphRag/embeddedSqliteRuntime';
import {
  buildEntityEmbedText,
  buildRelationFactText,
  loadReusableGraphVectors,
  validateReusableVectorBlob,
} from '../src/graphRag/vectorReuseLookup';

const openedRuntimes: EmbeddedSqliteGraphRuntime[] = [];
const openedDbs: Database.Database[] = [];
const DIM = 8;

afterEach(async () => {
  for (const rt of openedRuntimes.splice(0)) await rt.close().catch(() => undefined);
  for (const db of openedDbs.splice(0)) if (db.open) db.close();
});

const makeSource = (sourceId = 'ch-01'): SourceRef => ({
  work: { namespace: 'project', registryId: '00001', workId: 'work-reuse' },
  domain: 'chapter-file',
  sourceId,
  clock: 'chapter-file-sha',
  revision: 'a'.repeat(64),
});

const makeBinding = (
  generationId: string,
  overrides?: Partial<SdkNwmViewBinding>,
): SdkNwmViewBinding => ({
  projectId: '00001',
  viewId: `view-${generationId}`,
  generationId,
  sourceSetSha256: 'b'.repeat(64),
  extractionRecipeId: 'extract-v1',
  embeddingRecipeId: 'recipe-v1',
  ...overrides,
});

function deterministicVector(seedText: string): number[] {
  let acc = 0;
  for (let i = 0; i < seedText.length; i += 1) acc = (acc * 31 + seedText.charCodeAt(i)) >>> 0;
  return Array.from({ length: DIM }, (_, i) => ((acc + i * 17) % 97) / 97 + 0.01);
}

function makeRuntime(embedSpy: (texts: readonly string[]) => Promise<number[][]>) {
  const runtime = new EmbeddedSqliteGraphRuntime({
    dbPath: ':memory:',
    disableSqliteVec: true,
    config: {
      ownerId: '00001',
      embedding: { modelName: 'EmbeddingGemma 2', recipeId: 'recipe-v1', dimension: DIM },
    },
    embed: async ({ texts }) => embedSpy(texts),
  });
  openedRuntimes.push(runtime);
  return runtime;
}

function makeProjection(extraChunkText?: string): SdkNwmProjection {
  const source = makeSource();
  const chunks: SdkNwmProjection['chunks'] = [
    { id: 'c-1', text: 'Lin crossed the silver bridge.', source, span: { start: 0, end: 30 } },
    { id: 'c-2', text: 'The north gate remained sealed.', source, span: { start: 31, end: 62 } },
  ];
  if (extraChunkText) {
    chunks.push({ id: 'c-3', text: extraChunkText, source, span: { start: 63, end: 100 } });
  }
  return {
    chunks,
    entities: [
      {
        id: 'e-lin',
        subjectId: 'char-lin',
        kind: 'character',
        name: 'Lin',
        description: 'Bridge watcher',
        chunkIds: ['c-1'],
      },
      {
        id: 'e-gate',
        subjectId: 'loc-gate',
        kind: 'location',
        name: 'North Gate',
        description: 'Sealed stone gate',
        chunkIds: ['c-2'],
      },
    ],
    relations: [
      {
        id: 'r-1',
        from: 'e-lin',
        to: 'e-gate',
        predicate: 'guards',
        description: 'Since winter',
        chunkIds: ['c-1', 'c-2'],
      },
    ],
  };
}

describe('sdk-nwm content-addressed vector reuse', () => {
  it('reuses chunk/entity/relation vectors across generations and embeds only deltas', async () => {
    const embeddedTexts: string[] = [];
    const embedSpy = vi.fn(async (texts: readonly string[]) => {
      embeddedTexts.push(...texts);
      return texts.map(deterministicVector);
    });
    const runtime = makeRuntime(embedSpy);

    const build1 = await runtime.execute({
      method: 'build',
      binding: makeBinding('gen-1'),
      projection: makeProjection(),
    });
    expect(build1.data).toMatchObject({ state: 'built', chunks: 2, entities: 2, relations: 1 });
    expect(embeddedTexts).toHaveLength(5);

    embedSpy.mockClear();
    embeddedTexts.length = 0;
    const build2 = await runtime.execute({
      method: 'build',
      binding: makeBinding('gen-2'),
      projection: makeProjection(),
    });
    expect(build2.data).toMatchObject({ state: 'built', chunks: 2, entities: 2, relations: 1 });
    expect(embedSpy).not.toHaveBeenCalled();

    const extraText = 'Lanterns flickered beneath the arch.';
    const build3 = await runtime.execute({
      method: 'build',
      binding: makeBinding('gen-3'),
      projection: makeProjection(extraText),
    });
    expect(build3.data).toMatchObject({ state: 'built', chunks: 3, entities: 2, relations: 1 });
    expect(embeddedTexts).toEqual([extraText]);
  });

  it('deduplicates identical texts within a single build', async () => {
    const embeddedTexts: string[] = [];
    const runtime = makeRuntime(async (texts) => {
      embeddedTexts.push(...texts);
      return texts.map(deterministicVector);
    });
    const source = makeSource();
    await runtime.execute({
      method: 'build',
      binding: makeBinding('gen-dup'),
      projection: {
        chunks: [
          { id: 'c-1', text: 'Repeated line.', source, span: { start: 0, end: 14 } },
          { id: 'c-2', text: 'Repeated line.', source, span: { start: 15, end: 29 } },
        ],
        entities: [],
        relations: [],
      },
    });
    expect(embeddedTexts).toEqual(['Repeated line.']);
  });

  it('fails closed on revalidate/checkLive even on a 100% cache-hit build', async () => {
    const embedSpy = vi.fn(async (texts: readonly string[]) => texts.map(deterministicVector));
    const runtime = makeRuntime(embedSpy);
    await runtime.execute({
      method: 'build',
      binding: makeBinding('gen-seed'),
      projection: makeProjection(),
    });
    embedSpy.mockClear();

    let revalidateCount = 0;
    let assertCurrentCount = 0;
    const authority: SdkNwmOperationAuthority = {
      signal: new AbortController().signal,
      revalidate: async () => {
        revalidateCount += 1;
        if (revalidateCount === 2) throw new Error('read-source-changed:chapter-file:ch-01');
      },
      assertCurrent: () => {
        assertCurrentCount += 1;
      },
      callback: async () => {
        throw new Error('embed callback must not run on 100% cache hit');
      },
    };

    await expect(
      runtime.execute(
        { method: 'build', binding: makeBinding('gen-stale'), projection: makeProjection() },
        authority,
      ),
    ).rejects.toThrow('read-source-changed:chapter-file:ch-01');
    expect(embedSpy).not.toHaveBeenCalled();
    expect(revalidateCount).toBe(2);
    expect(assertCurrentCount).toBeGreaterThanOrEqual(1);
  });

  it('rejects cross-project, cross-recipe, incomplete, corrupt, short, and non-finite blobs', () => {
    const db = new Database(':memory:');
    openedDbs.push(db);
    db.exec(`
      CREATE TABLE graph_meta (graph_name TEXT PRIMARY KEY, completion_marker TEXT NOT NULL, binding_json TEXT NOT NULL, projection_hash TEXT NOT NULL, embedding_dimension INTEGER NOT NULL, built_at_ms INTEGER NOT NULL);
      CREATE TABLE chunks (graph_name TEXT NOT NULL, content TEXT NOT NULL, embedding_blob BLOB NOT NULL);
      CREATE TABLE entities (graph_name TEXT NOT NULL, label TEXT NOT NULL, name TEXT NOT NULL, properties_json TEXT NOT NULL, embedding_blob BLOB NOT NULL);
      CREATE TABLE relations (graph_name TEXT NOT NULL, fact_text TEXT NOT NULL, embedding_blob BLOB NOT NULL);
    `);

    const validBlob = Buffer.from(new Float32Array(deterministicVector('ok')).buffer);
    const shortBlob = Buffer.from(new Float32Array(DIM - 1).buffer);
    const nanFloats = new Float32Array(DIM).fill(0.5);
    nanFloats[3] = Number.NaN;
    const infFloats = new Float32Array(DIM).fill(0.5);
    infFloats[1] = Number.POSITIVE_INFINITY;

    expect(validateReusableVectorBlob(validBlob, DIM)).not.toBeNull();
    expect(validateReusableVectorBlob(shortBlob, DIM)).toBeNull();
    expect(validateReusableVectorBlob(Buffer.from(nanFloats.buffer), DIM)).toBeNull();
    expect(validateReusableVectorBlob(Buffer.from(infFloats.buffer), DIM)).toBeNull();

    const addMeta = (name: string, marker: string, bindingJson: string, dim: number, ts: number) =>
      db
        .prepare('INSERT INTO graph_meta VALUES (?,?,?,?,?,?)')
        .run(name, marker, bindingJson, 'h', dim, ts);
    const addChunk = (g: string, text: string, blob: Buffer) =>
      db.prepare('INSERT INTO chunks VALUES (?,?,?)').run(g, text, blob);

    addMeta(
      'sdk_nwm_other_proj',
      SDK_NWM_BUILD_COMPLETE_MARKER,
      JSON.stringify(makeBinding('g1', { projectId: '00002' })),
      DIM,
      100,
    );
    addChunk('sdk_nwm_other_proj', 'other-proj-text', validBlob);
    addMeta(
      'sdk_nwm_other_recipe',
      SDK_NWM_BUILD_COMPLETE_MARKER,
      JSON.stringify(makeBinding('g2', { embeddingRecipeId: 'recipe-v2' })),
      DIM,
      101,
    );
    addChunk('sdk_nwm_other_recipe', 'other-recipe-text', validBlob);
    addMeta('sdk_nwm_incomplete', 'partial', JSON.stringify(makeBinding('g3')), DIM, 102);
    addChunk('sdk_nwm_incomplete', 'incomplete-text', validBlob);
    addMeta('sdk_nwm_corrupt_meta', SDK_NWM_BUILD_COMPLETE_MARKER, '{not-json', DIM, 103);
    addChunk('sdk_nwm_corrupt_meta', 'corrupt-meta-text', validBlob);

    addMeta(
      'sdk_nwm_bad_blobs',
      SDK_NWM_BUILD_COMPLETE_MARKER,
      JSON.stringify(makeBinding('g4')),
      DIM,
      104,
    );
    addChunk('sdk_nwm_bad_blobs', 'short-blob-text', shortBlob);
    addChunk('sdk_nwm_bad_blobs', 'nan-blob-text', Buffer.from(nanFloats.buffer));
    addChunk('sdk_nwm_bad_blobs', 'inf-blob-text', Buffer.from(infFloats.buffer));
    addChunk('sdk_nwm_bad_blobs', 'valid-chunk-text', validBlob);
    db.prepare('INSERT INTO entities VALUES (?,?,?,?,?)').run(
      'sdk_nwm_bad_blobs',
      'character',
      'Lin',
      JSON.stringify({ description: 'Scout' }),
      validBlob,
    );
    db.prepare('INSERT INTO entities VALUES (?,?,?,?,?)').run(
      'sdk_nwm_bad_blobs',
      'character',
      'Bad',
      '{broken',
      validBlob,
    );
    db.prepare('INSERT INTO relations VALUES (?,?,?)').run(
      'sdk_nwm_bad_blobs',
      buildRelationFactText('Lin', 'knows', 'Kira', 'Allies'),
      validBlob,
    );

    const result = loadReusableGraphVectors(db, {
      projectId: '00001',
      embeddingRecipeId: 'recipe-v1',
      completionMarker: SDK_NWM_BUILD_COMPLETE_MARKER,
      expectedDimension: DIM,
    });

    expect(result.sourceGraphCount).toBe(1);
    expect(result.dimension).toBe(DIM);
    expect(result.vectors.has('other-proj-text')).toBe(false);
    expect(result.vectors.has('other-recipe-text')).toBe(false);
    expect(result.vectors.has('incomplete-text')).toBe(false);
    expect(result.vectors.has('corrupt-meta-text')).toBe(false);
    expect(result.vectors.has('short-blob-text')).toBe(false);
    expect(result.vectors.has('nan-blob-text')).toBe(false);
    expect(result.vectors.has('inf-blob-text')).toBe(false);
    expect(result.vectors.has('valid-chunk-text')).toBe(true);
    expect(result.vectors.has(buildEntityEmbedText('Lin', 'character', 'Scout'))).toBe(true);
    expect(result.vectors.has(buildRelationFactText('Lin', 'knows', 'Kira', 'Allies'))).toBe(true);
    expect(result.vectors.size).toBe(3);
  });
});
