import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  SdkNwmChunk,
  SdkNwmEntity,
  SdkNwmProjection,
  SdkNwmRelation,
  SdkNwmViewBinding,
  SourceRef,
} from '@closure/shared-contracts';
import type { NarrativeEntryProof } from '../main/db/narrativeReadQualification';
import {
  EmbeddedSqliteGraphRuntime,
  SDK_NWM_BUILD_COMPLETE_MARKER,
  SDK_NWM_EMBED_BATCH_SIZE,
  deriveSdkNwmGraphName,
  validateSdkNwmGraphName,
  type SdkNwmOperationAuthority,
} from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import {
  parseChunkRows,
  parseNeighborRows,
  parseRetrieveData,
  retrieveSdkNwmEvidence,
} from '../main/graphRag/retrieval';
import type { SdkNwmViewLease } from '../main/graphRag/generation';

const tempDirs: string[] = [];
const openedRuntimes: EmbeddedSqliteGraphRuntime[] = [];
afterEach(async () => {
  for (const rt of openedRuntimes.splice(0)) {
    try {
      await rt.close();
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function trackRuntime(runtime: EmbeddedSqliteGraphRuntime): EmbeddedSqliteGraphRuntime {
  openedRuntimes.push(runtime);
  return runtime;
}

function makeSource(sourceId: string, revChar = 'a'): SourceRef {
  return {
    work: { namespace: 'project', registryId: '00001', workId: 'work-1' },
    domain: 'chapter-file',
    sourceId,
    clock: 'chapter-file-sha',
    revision: revChar.repeat(64),
  };
}

function makeBinding(overrides: Partial<SdkNwmViewBinding> = {}): SdkNwmViewBinding {
  return {
    projectId: '00001',
    viewId: 'view-main',
    generationId: 'gen-001',
    sourceSetSha256: 'b'.repeat(64),
    extractionRecipeId: 'closure:nwm-published-assertions:host-projection:v1',
    embeddingRecipeId: 'embeddinggemma-2-v1',
    ...overrides,
  };
}

function makeChunk(id: string, text: string, sourceId = `ch-${id}`): SdkNwmChunk {
  return {
    id,
    text,
    source: makeSource(sourceId),
    span: { start: 0, end: text.length },
  };
}

function makeProof(chunk: SdkNwmChunk): NarrativeEntryProof {
  return {
    entryId: chunk.id,
    sourceRef: chunk.source,
    label: 'eligible',
    byteStatus: 'verified-current',
    indexHash: null,
    charStart: chunk.span.start,
    charEnd: chunk.span.end,
  };
}

function deterministicBasisVector(dimension: number, axisScores: Record<number, number>): number[] {
  const vec = new Array<number>(dimension).fill(0);
  for (const [axisStr, val] of Object.entries(axisScores)) {
    const idx = Number(axisStr);
    if (idx >= 0 && idx < dimension) vec[idx] = val;
  }
  const norm = Math.sqrt(vec.reduce((sum, x) => sum + x * x, 0));
  if (norm === 0) {
    vec[0] = 1;
    return vec;
  }
  return vec.map((x) => x / norm);
}

describe('EmbeddedSqliteGraphRuntime — full functional & provenance equivalence', () => {
  it('validates graph_name strictly against /^sdk_nwm_[a-z0-9_]+$/', () => {
    const valid = deriveSdkNwmGraphName('proj-story', makeBinding());
    expect(valid).toMatch(/^sdk_nwm_[a-z0-9_]+$/);
    expect(validateSdkNwmGraphName('sdk_nwm_test_graph_01')).toBe('sdk_nwm_test_graph_01');

    for (const invalid of [
      'closure_sdk_nwm_old',
      'sdk_nwm_UPPERCASE',
      'sdk_nwm_with-hyphen',
      'sdk_nwm_drop;table',
      'sdk_nwm_',
      '',
    ]) {
      expect(() => validateSdkNwmGraphName(invalid)).toThrow(/Invalid graph_name/);
    }
  });

  it.each([4, 384, 768, 1536])(
    'supports arbitrary embedding dimension (%id) across sqlite-vec and pure TS cosine fallback with <=8 batching',
    async (dimension) => {
      const chunks: SdkNwmChunk[] = Array.from({ length: 19 }, (_, idx) =>
        makeChunk(
          `c-${idx}`,
          idx === 5
            ? '沈清辞在藏书阁暗格发现了玄冥寒玉簪。'
            : `第${idx + 1}节日常场景记述与风物描写。`,
        ),
      );
      const entities: SdkNwmEntity[] = [
        {
          id: 'ent-shen-1',
          subjectId: 'subj-shen',
          kind: 'character',
          name: '沈清辞',
          description: '镇北侯府嫡女',
          chunkIds: ['c-0', 'c-5'],
        },
        // Duplicate (label, name) across another chapter — must stably merge!
        {
          id: 'ent-shen-2',
          subjectId: 'subj-shen',
          kind: 'character',
          name: '沈清辞',
          description: '暗查旧案之人',
          chunkIds: ['c-5', 'c-8'],
        },
        {
          id: 'ent-hairpin',
          subjectId: 'subj-hairpin',
          kind: 'item',
          name: '玄冥寒玉簪',
          description: '先皇后遗留信物',
          chunkIds: ['c-5'],
        },
      ];
      const relations: SdkNwmRelation[] = [
        {
          id: 'rel-discovers',
          from: 'ent-shen-2',
          to: 'ent-hairpin',
          predicate: 'DISCOVERS',
          description: '于藏书阁暗格寻获信物',
          chunkIds: ['c-5'],
        },
      ];
      const projection: SdkNwmProjection = { chunks, entities, relations };
      const binding = makeBinding({ embeddingRecipeId: `recipe-${dimension}` });

      const batchSizesSeen: number[] = [];
      const embedFn = async ({ texts }: { texts: readonly string[] }) => {
        batchSizesSeen.push(texts.length);
        return texts.map((text) =>
          text.includes('玄冥寒玉簪') || text.includes('信物')
            ? deterministicBasisVector(dimension, { 0: 0.95, 1: 0.2 })
            : deterministicBasisVector(dimension, { 2: 0.9, 3: 0.3 }),
        );
      };

      const runWithOption = async (disableSqliteVec: boolean) => {
        const runtime = trackRuntime(
          new EmbeddedSqliteGraphRuntime({
            dbPath: ':memory:',
            disableSqliteVec,
            config: {
              ownerId: '00001',
              embedding: {
                modelName: 'EmbeddingGemma 2',
                recipeId: `recipe-${dimension}`,
                dimension,
              },
            },
            embed: embedFn,
          }),
        );
        await runtime.start();
        await runtime.execute({ method: 'build', binding, projection });
        const inspectRes = await runtime.execute({ method: 'inspect', binding });
        const retrieveRes = await runtime.execute({
          method: 'retrieve',
          binding,
          query: '谁发现了玄冥寒玉簪信物',
          topK: 3,
        });
        await runtime.close();
        return { inspectData: inspectRes.data, retrieveData: retrieveRes.data };
      };

      const nativeRun = await runWithOption(false);
      const fallbackRun = await runWithOption(true);

      // Every embed batch must strictly obey 1 <= batch.length <= 8!
      expect(batchSizesSeen.length).toBeGreaterThan(0);
      expect(batchSizesSeen.every((n) => n >= 1 && n <= SDK_NWM_EMBED_BATCH_SIZE)).toBe(true);

      // 19 chunks + 2 deduplicated entities = 21 nodes; 4 unique mentions (c-0, c-5, c-8 for Shen + c-5 for hairpin) + 1 relation = 5 edges
      expect(nativeRun.inspectData).toMatchObject({
        exists: true,
        state: 'built',
        nodeCount: 21,
        edgeCount: 5,
        marker: expect.objectContaining({
          token: SDK_NWM_BUILD_COMPLETE_MARKER,
          complete: true,
        }),
      });

      const parsedNative = parseRetrieveData(nativeRun.retrieveData);
      const parsedFallback = parseRetrieveData(fallbackRun.retrieveData);
      expect(parsedNative.sources.map((s) => s.id)).toEqual(
        parsedFallback.sources.map((s) => s.id),
      );
      expect(parsedNative.sources[0]?.content).toContain('玄冥寒玉簪');
      for (const s of parsedNative.sources) {
        expect(s.score).toBeGreaterThan(0);
        expect(s.score).toBeLessThanOrEqual(1);
      }
    },
  );

  it('fuses all 4 hybrid retrieval paths with RRF (k=60) and satisfies 6-tuple neighbors, chunks read & H/T/POV provenance checks', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-embedded-graph-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'sdk-nwm', 'graphs.sqlite');
    const binding = makeBinding();

    // 4 distinct chunks designed so each of the 4 retrieval paths uniquely surfaces one chunk,
    // plus 1 consensus chunk surfaced by multiple paths!
    const cVec = makeChunk('chunk-vec-only', '夜色如墨，远山传来三声低沉钟鸣。', 'ch-1');
    const cEntity = makeChunk('chunk-entity-hop', '顾长渊独自立于观星台推演棋局。', 'ch-2');
    const cRelFact = makeChunk('chunk-rel-fact', '密函封漆完好，由暗卫连夜送抵北境。', 'ch-3');
    const cLexical = makeChunk('chunk-cjk-fts', '石碑背面刻着晦涩古篆：沧溟归墟引。', 'ch-4');
    const cSpoiler = makeChunk('chunk-future-spoiler', '终章真相：幕后主使竟是太傅。', 'ch-99');

    const entities: SdkNwmEntity[] = [
      {
        id: 'ent-gu',
        subjectId: 'subj-gu',
        kind: 'character',
        name: '顾长渊',
        description: '钦天监掌印，执掌星盘之人',
        chunkIds: [cEntity.id],
      },
      {
        id: 'ent-seal',
        subjectId: 'subj-seal',
        kind: 'item',
        name: '北境虎符密函',
        description: '调遣边军之密令',
        chunkIds: [cRelFact.id],
      },
      {
        id: 'ent-taifu',
        subjectId: 'subj-taifu',
        kind: 'character',
        name: '太傅',
        description: '朝堂重臣',
        chunkIds: [cSpoiler.id],
      },
    ];

    const relations: SdkNwmRelation[] = [
      {
        id: 'rel-gu-seal',
        from: 'ent-gu',
        to: 'ent-seal',
        predicate: 'DISPATCHES',
        description: '暗中签发调兵密令驰援雁门',
        chunkIds: [cRelFact.id],
      },
    ];

    // Orthogonal 4D basis:
    // axis 0 = chunk semantic match (cVec)
    // axis 1 = entity semantic match (顾长渊)
    // axis 2 = relation fact semantic match (rel-gu-seal)
    // axis 3 = unrelated baseline
    const runtime = trackRuntime(
      new EmbeddedSqliteGraphRuntime({
        dbPath,
        config: {
          ownerId: '00001',
          embedding: {
            modelName: 'EmbeddingGemma 2',
            recipeId: binding.embeddingRecipeId,
            dimension: 4,
          },
        },
        embed: async ({ role, texts }) => {
          return texts.map((text) => {
            if (role === 'query') {
              if (text.includes('沧溟归墟引')) {
                // Query orthogonal to cLexical's vector so ONLY Path 4 (FTS5 + CJK proper noun) can find cLexical!
                return [1, 0, 0, 0];
              }
              // Multi-path query activating axis 0 (chunk), axis 1 (entity), axis 2 (relation fact)
              return deterministicBasisVector(4, { 0: 1, 1: 1, 2: 1 });
            }
            if (text.includes('三声低沉钟鸣')) return [1, 0, 0, 0]; // Path 1 hit
            if (text.includes('钦天监掌印')) return [0, 1, 0, 0]; // Path 2 entity hit
            if (text.includes('DISPATCHES')) return [0, 0, 1, 0]; // Path 3 relation fact hit
            return [0, 0, 0, 1]; // Orthogonal vector for cEntity, cRelFact, cLexical, cSpoiler
          });
        },
      }),
    );

    await runtime.start();
    await runtime.execute({
      method: 'build',
      binding,
      projection: {
        chunks: [cVec, cEntity, cRelFact, cLexical, cSpoiler],
        entities,
        relations,
      },
    });

    // 1. Multi-path retrieval brings back Path 1 (cVec), Path 2 (cEntity & 1-hop cRelFact), and Path 3 (cRelFact)!
    // Notice cRelFact is supported by BOTH Path 2 (1-hop from 顾长渊) AND Path 3 (relation fact vector), so RRF ranks it #1!
    const multiRes = await runtime.execute({
      method: 'retrieve',
      binding,
      query: '星盘掌印签发驰援雁门密令与钟鸣',
      topK: 3,
    });
    const parsedMulti = parseRetrieveData(multiRes.data);
    expect(parsedMulti.sources).toHaveLength(3);
    expect(parsedMulti.context).toContain('[Entities]');
    expect(parsedMulti.context).toContain('[Relations]');
    expect(parsedMulti.context).toContain('[Chunks]');

    const retrievedContents = parsedMulti.sources.map((s) => s.content);
    expect(retrievedContents[0]).toBe(cRelFact.text); // Fused across Path 2 + Path 3 -> highest RRF!
    expect(retrievedContents).toContain(cVec.text); // Path 1
    expect(retrievedContents).toContain(cEntity.text); // Path 2 mention

    // 2. Path 4 CJK FTS5 + substring proper noun precision even when vector is orthogonal!
    const cjkRes = await runtime.execute({
      method: 'retrieve',
      binding,
      query: '沧溟归墟引',
      topK: 2,
    });
    const parsedCjk = parseRetrieveData(cjkRes.data);
    expect(parsedCjk.sources[0]?.content).toBe(cLexical.text);

    // 3. `read` ('chunks') ordered by chunk_id ASC -> rows: [[chunkProps]]
    const readChunksRes = await runtime.execute({
      method: 'read',
      binding,
      template: 'chunks',
      ids: [],
      limit: 10,
    });
    const chunkPropsList = parseChunkRows(readChunksRes.data);
    expect(chunkPropsList).toHaveLength(5);
    expect(chunkPropsList.map((p) => p.doc_index)).toEqual([0, 1, 2, 3, 4]);

    // 4. `read` ('neighbors') matching entity by NAME ('顾长渊') and by ID ('ent-seal'), returning strict 6-tuples!
    const byNameRes = await runtime.execute({
      method: 'read',
      binding,
      template: 'neighbors',
      ids: ['顾长渊'],
      limit: 20,
    });
    const parsedNeighbors = parseNeighborRows(byNameRes.data);
    expect(parsedNeighbors.tuples).toHaveLength(2); // 1 MENTIONS incoming + 1 DISPATCHES outgoing
    const [mentionsEdge, domainEdge] = parsedNeighbors.tuples;
    expect(mentionsEdge![0]).toEqual(['Chunk']);
    expect(mentionsEdge![2]).toBe('MENTIONS');
    expect(mentionsEdge![4]).toEqual(['character', 'Entity']);
    expect(mentionsEdge![5]).toMatchObject({ id: 'ent-gu', name: '顾长渊' });

    expect(domainEdge![0]).toEqual(['character', 'Entity']);
    expect(domainEdge![1]).toMatchObject({ id: 'ent-gu', name: '顾长渊' });
    expect(domainEdge![2]).toBe('DISPATCHES');
    expect(domainEdge![4]).toEqual(['item', 'Entity']);
    expect(domainEdge![5]).toMatchObject({ id: 'ent-seal', name: '北境虎符密函' });

    // Incoming 1-hop domain edge when queried by target entity ID ('ent-seal')
    const byTargetIdRes = await runtime.execute({
      method: 'read',
      binding,
      template: 'neighbors',
      ids: ['ent-seal'],
      limit: 20,
    });
    const targetNeighbors = parseNeighborRows(byTargetIdRes.data);
    expect(targetNeighbors.tuples.map((t) => t[2])).toEqual(['MENTIONS', 'DISPATCHES']);

    // 5. Upstream `retrieveSdkNwmEvidence` byte-exact H/T/POV provenance verification!
    const authority: SdkNwmOperationAuthority = {
      signal: new AbortController().signal,
      revalidate: async () => {},
      assertCurrent: () => {},
      callback: async (req) => {
        if (req.kind !== 'embed') throw new Error('unexpected llm callback');
        return {
          kind: 'embed',
          recipeId: binding.embeddingRecipeId,
          vectors: req.texts.map(() => deterministicBasisVector(4, { 0: 1, 1: 1, 2: 1 })),
        };
      },
    };
    const lease: SdkNwmViewLease = {
      generationId: binding.generationId,
      binding,
      assertCurrent: () => {},
      release: vi.fn(),
      execute: (cmd, auth) => runtime.execute({ ...cmd, binding } as any, auth),
    };

    const validProofs = new Map<string, NarrativeEntryProof>([
      [cVec.id, makeProof(cVec)],
      [cEntity.id, makeProof(cEntity)],
      [cRelFact.id, makeProof(cRelFact)],
      [cLexical.id, makeProof(cLexical)],
      // Deliberately OMIT cSpoiler from proofs (simulating reader/character POV spoiler exclusion!)
    ]);

    const evidence = await retrieveSdkNwmEvidence({
      lease,
      authority,
      query: '星盘掌印签发驰援雁门密令',
      topK: 3,
      proofs: validProofs,
      assertCurrent: () => {},
    });
    expect(
      evidence.channels.find((ch) => ch.kind === 'multipath')?.chunks.map((c) => c.id),
    ).toEqual([cRelFact.id, cEntity.id, cVec.id]);
    expect(evidence.channels.find((ch) => ch.kind === 'neighbors')?.chunks.length).toBeGreaterThan(
      0,
    );

    // If a returned chunk falls outside current H/T/POV proofs (e.g. cRelFact revoked/out-of-scope), upstream MUST reject!
    const restrictedProofs = new Map(validProofs);
    restrictedProofs.delete(cRelFact.id);
    await expect(
      retrieveSdkNwmEvidence({
        lease,
        authority,
        query: '星盘掌印签发驰援雁门密令',
        topK: 3,
        proofs: restrictedProofs,
        assertCurrent: () => {},
      }),
    ).rejects.toThrow('sdk-nwm/provenance-outside-current-scope');

    await runtime.close();

    // 6. Reopen persistence check + atomic drop!
    const reopened = trackRuntime(
      new EmbeddedSqliteGraphRuntime({
        dbPath,
        config: {
          ownerId: '00001',
          embedding: {
            modelName: 'EmbeddingGemma 2',
            recipeId: binding.embeddingRecipeId,
            dimension: 4,
          },
        },
      }),
    );
    await reopened.start();
    const afterReopen = await reopened.execute({ method: 'inspect', binding });
    expect(afterReopen.data).toMatchObject({
      exists: true,
      state: 'built',
      nodeCount: 8,
      edgeCount: 4,
    });

    const dropFirst = await reopened.execute({ method: 'drop', binding });
    expect(dropFirst.data).toEqual({ dropped: true, state: 'dropped' });
    const dropSecond = await reopened.execute({ method: 'drop', binding });
    expect(dropSecond.data).toEqual({ dropped: false, state: 'dropped' });
    const afterDrop = await reopened.execute({ method: 'inspect', binding });
    expect(afterDrop.data).toMatchObject({
      exists: false,
      state: 'absent',
      nodeCount: 0,
      edgeCount: 0,
    });
    await reopened.close();
  });

  it('rolls back atomically on mid-build interruption leaving zero partial state or preserving prior built graph', async () => {
    const binding = makeBinding();
    const c1 = makeChunk('c-1', '第一章初始段落。');
    const c2 = makeChunk('c-2', '第二章新增段落。');
    let shouldCrashMidTx = true;

    const runtime = trackRuntime(
      new EmbeddedSqliteGraphRuntime({
        dbPath: ':memory:',
        config: {
          ownerId: '00001',
          embedding: {
            modelName: 'EmbeddingGemma 2',
            recipeId: binding.embeddingRecipeId,
            dimension: 4,
          },
        },
        embed: async ({ texts }) => texts.map(() => [1, 0, 0, 0]),
        onBeforeBuildCommit: () => {
          if (shouldCrashMidTx) {
            throw new Error('simulated-disk-interrupt-before-marker');
          }
        },
      }),
    );

    await runtime.start();
    // 1. Interrupted initial build rolls back completely -> state is 'absent' (zero orphan chunks!)
    await expect(
      runtime.execute({
        method: 'build',
        binding,
        projection: { chunks: [c1], entities: [], relations: [] },
      }),
    ).rejects.toThrow('simulated-disk-interrupt-before-marker');

    const inspectAfterAbort = await runtime.execute({ method: 'inspect', binding });
    expect(inspectAfterAbort.data).toMatchObject({
      exists: false,
      state: 'absent',
      nodeCount: 0,
      edgeCount: 0,
      marker: null,
    });

    // 2. Successful build commits cleanly
    shouldCrashMidTx = false;
    await runtime.execute({
      method: 'build',
      binding,
      projection: { chunks: [c1], entities: [], relations: [] },
    });
    expect((await runtime.execute({ method: 'inspect', binding })).data).toMatchObject({
      exists: true,
      state: 'built',
      nodeCount: 1,
    });

    // 3. Interrupted rebuild over the same graph_name rolls back completely -> original 1-node graph stays intact!
    shouldCrashMidTx = true;
    await expect(
      runtime.execute({
        method: 'build',
        binding,
        projection: { chunks: [c1, c2], entities: [], relations: [] },
      }),
    ).rejects.toThrow('simulated-disk-interrupt-before-marker');

    const inspectPreserved = await runtime.execute({ method: 'inspect', binding });
    expect(inspectPreserved.data).toMatchObject({
      exists: true,
      state: 'built',
      nodeCount: 1,
    });

    await runtime.close();
  });
});
