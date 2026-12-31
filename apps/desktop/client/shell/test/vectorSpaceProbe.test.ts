import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeAllDbs, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { DerivedIndexBus } from '../main/db/derivedIndexBus';
import {
  closeAllProjectDbs,
  openProjectSqliteDatabase,
} from '@closure/storage-engine/db/projectDatabase';
import { SharedEmbeddingCache } from '@closure/storage-engine/db/sharedEmbeddingCache';
import { prepareVectorBatch } from '@closure/storage-engine/db/vectorMigration';
import {
  probeVectorSpaceEquivalence,
  resolveEquivalentSpaceKeys,
  type VectorSpaceProbeSample,
} from '@closure/storage-engine/db/vectorSpaceProbe';
import {
  vectorDigest,
  vectorPayloadKey,
  type VectorBinding,
  type VectorPayload,
  type VectorRecord,
  type VectorStore,
} from '@closure/storage-engine/db/vectorStore';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

/** Build a 4-dim unit vector whose exact cosine with [1,0,0,0] is `targetCos`. */
function vecWithCosine(base: readonly number[], targetCos: number): number[] {
  const b0 = base[0]!,
    b1 = base[1]!,
    b2 = base[2]!,
    b3 = base[3]!;
  // Construct an orthogonal unit direction against `base`.
  const orth = Math.abs(b0) < 0.9 ? [1, 0, 0, 0] : [0, 1, 0, 0];
  const dot = b0 * orth[0]! + b1 * orth[1]! + b2 * orth[2]! + b3 * orth[3]!;
  const p = [orth[0]! - dot * b0, orth[1]! - dot * b1, orth[2]! - dot * b2, orth[3]! - dot * b3];
  const pNorm = Math.hypot(...p);
  const u = p.map((x) => x / pNorm);
  const sin = Math.sqrt(Math.max(0, 1 - targetCos * targetCos));
  return [
    targetCos * b0 + sin * u[0]!,
    targetCos * b1 + sin * u[1]!,
    targetCos * b2 + sin * u[2]!,
    targetCos * b3 + sin * u[3]!,
  ];
}

function makeMemoryVectorStore(binding: VectorBinding): VectorStore {
  const map = new Map<string, VectorRecord>();
  return {
    binding,
    async put(records) {
      for (const r of records) map.set(vectorPayloadKey(binding, r.payload), r);
      return { inserted: records.length };
    },
    async get(keys) {
      const out = new Map<string, VectorRecord>();
      for (const k of keys) {
        const v = map.get(k);
        if (v) out.set(k, v);
      }
      return out;
    },
    async remove(keys) {
      for (const k of keys) map.delete(k);
    },
    async search() {
      return { candidates: [], examined: 0, budgetExhausted: false };
    },
    async count() {
      return map.size;
    },
    close() {},
  };
}

const SAMPLE_BASES: readonly number[][] = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
];

const GENERAL_SAMPLES: VectorSpaceProbeSample[] = [
  {
    text: '青石板路在午后的细雨里泛着微光，老钟楼敲响了三下。',
    oldVector: SAMPLE_BASES[0]!,
    ratingScope: 'general',
  },
  {
    text: '港口的汽笛穿过厚重的白雾，船员们忙着收起潮湿的缆绳。',
    oldVector: SAMPLE_BASES[1]!,
    ratingScope: 'general',
  },
  {
    text: '图书馆顶层的木窗半掩着，风吹动桌角泛黄的手写笔记。',
    oldVector: SAMPLE_BASES[2]!,
    ratingScope: 'general',
  },
];

describe.skipIf(!sqliteUsable)(
  '3-sample vector space equivalence probe & zero-reembed reuse',
  () => {
    let tmpRoot: string;
    let projectDir: string;

    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-vec-probe-'));
      projectDir = path.join(tmpRoot, 'novel-probe');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    });

    afterEach(() => {
      closeAllProjectDbs();
      closeAllDbs();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('proves equivalence on [0.991, 0.988, 0.974] in 1 batch call, caches both directions, and lets prepareVectorBatch reuse 100% vectors', async () => {
      const db = openProjectSqliteDatabase(projectDir);
      const cosines = [0.991, 0.988, 0.974];
      const embedSpy = vi.fn(async (texts: readonly string[]) => {
        expect(texts).toHaveLength(3);
        return texts.map((_, i) => vecWithCosine(SAMPLE_BASES[i]!, cosines[i]!));
      });

      const work = { namespace: 'project' as const, registryId: '41001', workId: 'w-probe' };
      const oldBinding: VectorBinding = {
        work,
        lane: 'entry',
        generation: 'g1',
        spaceId: 'remote:official:text-embedding-3-small',
        dimension: 4,
      };
      const newBinding: VectorBinding = {
        work,
        lane: 'entry',
        generation: 'g2',
        spaceId: 'remote:proxy:openai/text-embedding-3-small',
        dimension: 4,
      };
      const prevStore = makeMemoryVectorStore(oldBinding);
      const nextStore = makeMemoryVectorStore(newBinding);

      const h = vectorDigest('sample-payload');
      const payload: VectorPayload = {
        entryId: 'e1',
        vectorId: 'v1',
        vectorKind: 'chunk',
        originKey: h,
        occurrenceId: 'occ-1',
        embeddingInputHash: h,
        sourceFingerprint: h,
        sourceRefs: [],
        provenance: {},
      };
      await prevStore.put([{ payload, vector: [1, 0, 0, 0] }]);
      const prevKey = vectorPayloadKey(oldBinding, payload);

      const batchRes = await prepareVectorBatch(nextStore, [{ payload, previousKey: prevKey }], {
        previous: prevStore,
        aliasDb: db,
        qualify: async () => 'current',
        spaceProbe: {
          db,
          projectId: '41001',
          projectDir,
          samples: GENERAL_SAMPLES,
          embedTexts: embedSpy,
        },
      });
      expect(batchRes.reused).toBe(1);
      expect(batchRes.pending).toBe(0);
      expect(embedSpy).toHaveBeenCalledTimes(1);

      // Symmetric cache hit: reversing (new -> old) costs 0 extra embed calls.
      const reverseProbe = await probeVectorSpaceEquivalence({
        db,
        projectId: '41001',
        projectDir,
        oldSpaceKey: newBinding.spaceId,
        newSpaceKey: oldBinding.spaceId,
        oldDims: 4,
        newDims: 4,
        samples: GENERAL_SAMPLES,
        embedTexts: embedSpy,
      });
      expect(reverseProbe.verdict).toBe('equivalent');
      expect(reverseProbe.cached).toBe(true);
      expect(embedSpy).toHaveBeenCalledTimes(1);
      expect(resolveEquivalentSpaceKeys(db, newBinding.spaceId, 4)).toContain(oldBinding.spaceId);
    });

    it('reuses DerivedIndexBus chunk vectors and SharedEmbeddingCache entries across equivalent aliased model_sig with 0 rebuilds', async () => {
      const chPath = path.join(projectDir, 'chapters', 'ch01.md');
      writeFileSync(
        chPath,
        `${GENERAL_SAMPLES[0]!.text}\n\n${GENERAL_SAMPLES[1]!.text}\n\n${GENERAL_SAMPLES[2]!.text}`,
        'utf8',
      );
      const cache = new SharedEmbeddingCache();
      let mode: 'old' | 'proxy' = 'old';
      const embedCalls: Array<{ modelSig: string; count: number }> = [];
      const bus = new DerivedIndexBus({
        batchWindowMs: 10,
        embeddingCache: cache,
        embedTexts: async ({ modelSig, texts }) => {
          embedCalls.push({ modelSig, count: texts.length });
          const cosines = [0.991, 0.988, 0.974];
          return texts.map((t) => {
            const idx = GENERAL_SAMPLES.findIndex((s) => s.text === t);
            const base = SAMPLE_BASES[idx >= 0 ? idx : 0]!;
            return mode === 'old' ? base : vecWithCosine(base, cosines[idx >= 0 ? idx : 0]!);
          });
        },
      });

      bus.publish({
        projectDir,
        projectId: '41002',
        scope: 'chapters',
        fileRelPaths: ['chapters/ch01.md'],
        modelSig: 'remote:openai:text-embedding-3-small',
        revision: 1,
      });
      const snap1 = await bus.waitForIdle(projectDir);
      expect(snap1?.computedChunkVectors).toBe(3);

      // Switch to proxy alias model_sig — 1 probe call of 3 samples, then 0 chunk re-embeds!
      mode = 'proxy';
      embedCalls.length = 0;
      bus.publish({
        projectDir,
        projectId: '41002',
        scope: 'chapters',
        fileRelPaths: ['chapters/ch01.md'],
        modelSig: 'remote:proxy:openai/text-embedding-3-small',
        revision: 2,
      });
      const snap2 = await bus.waitForIdle(projectDir);
      expect(snap2?.reusedChunkVectors).toBe(3);
      expect(snap2?.computedChunkVectors).toBe(0);
      expect(embedCalls).toHaveLength(1); // Only the 3-sample probe batch!

      // SharedEmbeddingCache also reuses SQLite rows via vector_space_aliases with 0 compute calls.
      const db = openProjectSqliteDatabase(projectDir);
      const computeSpy = vi.fn(async () => [[1, 0, 0, 0]]);
      const cacheRes = await cache.embedBatch({
        projectDir,
        db,
        modelSig: 'remote:proxy:openai/text-embedding-3-small',
        ratingScope: 'general',
        texts: [GENERAL_SAMPLES[0]!.text],
        computeBatch: computeSpy,
      });
      expect(cacheRes.sqliteHits).toBe(1);
      expect(computeSpy).not.toHaveBeenCalled();

      await bus.dispose();
    });

    it('fails closed on heterogeneous model ([0.989, 0.986, 0.94] min < 0.97) and caches negative verdict', async () => {
      const db = openProjectSqliteDatabase(projectDir);
      const cosines = [0.989, 0.986, 0.94];
      const embedSpy = vi.fn(async (texts: readonly string[]) =>
        texts.map((_, i) => vecWithCosine(SAMPLE_BASES[i]!, cosines[i]!)),
      );

      const first = await probeVectorSpaceEquivalence({
        db,
        projectId: '41003',
        projectDir,
        oldSpaceKey: 'model-a:4',
        newSpaceKey: 'model-b:4',
        oldDims: 4,
        newDims: 4,
        samples: GENERAL_SAMPLES,
        embedTexts: embedSpy,
      });
      expect(first.verdict).toBe('incompatible');
      expect(first.cached).toBe(false);
      expect(first.minCosine).toBeLessThan(0.97);
      expect(embedSpy).toHaveBeenCalledTimes(1);

      // Second call uses persisted negative cache without re-billing embedder.
      const second = await probeVectorSpaceEquivalence({
        db,
        projectId: '41003',
        projectDir,
        oldSpaceKey: 'model-a:4',
        newSpaceKey: 'model-b:4',
        oldDims: 4,
        newDims: 4,
        samples: GENERAL_SAMPLES,
        embedTexts: embedSpy,
      });
      expect(second.verdict).toBe('incompatible');
      expect(second.cached).toBe(true);
      expect(embedSpy).toHaveBeenCalledTimes(1);
    });

    it('strictly excludes adult_only samples, fails closed with <3 general samples, and blocks 00000 sandbox', async () => {
      const db = openProjectSqliteDatabase(projectDir);
      const embedSpy = vi.fn(async () => [[1, 0, 0, 0]]);
      const mixedSamples: VectorSpaceProbeSample[] = [
        GENERAL_SAMPLES[0]!,
        GENERAL_SAMPLES[1]!,
        {
          text: '这是一条绝不能发送到远端探针的成人分级文本样本，长度超过二十四个字符。',
          oldVector: [0, 0, 1, 0],
          ratingScope: 'adult_only',
        },
        {
          text: '太短了',
          oldVector: [0, 0, 0, 1],
          ratingScope: 'general',
        },
      ];
      const res = await probeVectorSpaceEquivalence({
        db,
        projectId: '41004',
        projectDir,
        oldSpaceKey: 'old:4',
        newSpaceKey: 'new:4',
        oldDims: 4,
        newDims: 4,
        samples: mixedSamples,
        embedTexts: embedSpy,
      });
      expect(res.verdict).toBe('incompatible');
      expect(res.reason).toBe('insufficient-general-samples');
      expect(embedSpy).not.toHaveBeenCalled();

      // 00000 sandbox: 0 table creation, 0 DB write, 0 embedder calls.
      const sandboxDb = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
      const sbRes = await probeVectorSpaceEquivalence({
        db: sandboxDb,
        projectId: '00000',
        projectDir: path.join(tmpRoot, 'showcase-sandbox', 'magical-girl-rice-shower'),
        oldSpaceKey: 'old:4',
        newSpaceKey: 'new:4',
        oldDims: 4,
        newDims: 4,
        samples: GENERAL_SAMPLES,
        embedTexts: embedSpy,
      });
      expect(sbRes.verdict).toBe('incompatible');
      expect(sbRes.reason).toBe('sandbox-blocked');
      expect(embedSpy).not.toHaveBeenCalled();
      expect(
        sandboxDb
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='vector_space_aliases'")
          .get(),
      ).toBeUndefined();
      sandboxDb.close();
    });
  },
);
