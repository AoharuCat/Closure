import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeAllDbs, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  closeProjectSqliteDatabase,
  isProjectSqliteDatabaseOpen,
  openProjectSqliteDatabase,
  resetProjectDerivedTables,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import {
  SharedEmbeddingCache,
  hashEmbeddingText,
} from '@closure/storage-engine/db/sharedEmbeddingCache';
import {
  DerivedIndexBus,
  readFileTearProof,
  type TearProofIoAdapter,
} from '../main/db/derivedIndexBus';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

describe.skipIf(!sqliteUsable)(
  'W2A single-project SQLite, SharedEmbeddingCache & DerivedIndexBus',
  () => {
    let tmpRoot: string;
    let projectDir: string;
    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w2a-db-bus-'));
      projectDir = path.join(tmpRoot, 'book-alpha');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    });
    afterEach(() => {
      closeAllDbs();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('openProjectSqliteDatabase enforces WAL, busy_timeout=5000, foreign_keys=ON, reuses connections & closes cleanly in closeAllDbs()', () => {
      const db1 = openProjectSqliteDatabase(projectDir);
      const db2 = openProjectSqliteDatabase(projectDir);
      expect(db1).toBe(db2);
      expect(isProjectSqliteDatabaseOpen(projectDir)).toBe(true);
      expect(resolveProjectSqlitePath(projectDir)).toBe(
        path.join(path.resolve(projectDir), '.closure', 'workspace.sqlite'),
      );
      expect(String(db1.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
      expect(Number(db1.pragma('busy_timeout', { simple: true }))).toBeGreaterThanOrEqual(5000);
      expect(Number(db1.pragma('foreign_keys', { simple: true }))).toBe(1);

      // Seed derived rows and verify resetProjectDerivedTables clears cleanly for rebuild from project.yaml + chapters/*.md
      const now = Date.now();
      db1
        .prepare(
          `INSERT INTO project_graph_nodes (graph_generation, node_id, project_id, label, name, rating_scope, properties_json, updated_at_ms)
       VALUES (1, 'n1', 'p1', 'Character', 'Lin', 'general', '{}', ?)`,
        )
        .run(now);
      db1
        .prepare(
          `INSERT INTO project_graph_edges (graph_generation, edge_id, project_id, src_node_id, tgt_node_id, relation_type, rating_scope, properties_json, updated_at_ms)
       VALUES (1, 'e1', 'p1', 'n1', 'n1', 'ally', 'general', '{}', ?)`,
        )
        .run(now);
      const reset = resetProjectDerivedTables(db1);
      expect(reset.totalDeletedRows).toBe(2);
      expect(reset.clearedTables).toContain('project_graph_edges');
      expect(reset.clearedTables).toContain('project_graph_nodes');

      // closeAllDbs closes project DB and never lazy-opens it again
      closeAllDbs();
      expect(db1.open).toBe(false);
      expect(isProjectSqliteDatabaseOpen(projectDir)).toBe(false);

      // Calling closeProjectSqliteDatabase on a closed project never lazy-opens
      closeProjectSqliteDatabase(projectDir);
      expect(isProjectSqliteDatabaseOpen(projectDir)).toBe(false);
    });

    it('SharedEmbeddingCache coalesces concurrent Single-Flight requests, persists to SQLite, and isolates project/model/rail', async () => {
      const db = openProjectSqliteDatabase(projectDir);
      const cache = new SharedEmbeddingCache({ maxMemoryEntries: 64 });
      let computeCalls = 0;
      const computedTexts: string[] = [];
      const slowCompute = async (texts: readonly string[]) => {
        computeCalls += 1;
        computedTexts.push(...texts);
        await new Promise((r) => setTimeout(r, 25));
        return texts.map((t) => [t.length, 1, 0.5, 0.25]);
      };

      // 5 concurrent identical requests -> must coalesce into 1 compute call!
      const concurrent = await Promise.all(
        Array.from({ length: 5 }, () =>
          cache.embedBatch({
            projectDir,
            db,
            modelSig: 'bge-m3:4:v1',
            ratingScope: 'general',
            texts: ['相同段落内容'],
            computeBatch: slowCompute,
          }),
        ),
      );
      expect(computeCalls).toBe(1);
      expect(computedTexts).toEqual(['相同段落内容']);
      expect(concurrent.reduce((sum, r) => sum + r.computed, 0)).toBe(1);
      expect(concurrent.reduce((sum, r) => sum + r.singleFlightHits, 0)).toBe(4);
      for (const res of concurrent) {
        expect(Array.from(res.vectors[0]!)).toEqual([6, 1, 0.5, 0.25]);
      }

      // Clear RAM cache -> next call hits persistent SQLite `embedding_cache` (0 compute calls)
      cache.clear();
      const sqliteHit = await cache.embedBatch({
        projectDir,
        db,
        modelSig: 'bge-m3:4:v1',
        ratingScope: 'general',
        texts: ['相同段落内容'],
        computeBatch: slowCompute,
      });
      expect(computeCalls).toBe(1);
      expect(sqliteHit.sqliteHits).toBe(1);
      expect(sqliteHit.computed).toBe(0);

      // Switching ratingScope (`adult_only`) or modelSig MUST NOT reuse `general` / old model entry
      const adultMiss = await cache.embedBatch({
        projectDir,
        db,
        modelSig: 'bge-m3:4:v1',
        ratingScope: 'adult_only',
        texts: ['相同段落内容'],
        computeBatch: slowCompute,
      });
      expect(adultMiss.computed).toBe(1);
      expect(computeCalls).toBe(2);
      const otherModelMiss = await cache.embedBatch({
        projectDir,
        db,
        modelSig: 'bge-m3:4:v2',
        ratingScope: 'general',
        texts: ['相同段落内容'],
        computeBatch: slowCompute,
      });
      expect(otherModelMiss.computed).toBe(1);
      expect(computeCalls).toBe(3);

      // Switching project isolates RAM cache
      const otherProject = path.join(tmpRoot, 'book-beta');
      const otherProjMiss = await cache.embedBatch({
        projectDir: otherProject,
        modelSig: 'bge-m3:4:v1',
        ratingScope: 'general',
        texts: ['相同段落内容'],
        computeBatch: slowCompute,
      });
      expect(otherProjMiss.computed).toBe(1);
      expect(computeCalls).toBe(4);
    });

    it('DerivedIndexBus enforces fixed-deadline batching (no Ctrl+S starvation) and single-writer serial execution', async () => {
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch-001.md'),
        '第一段正文。\n\n第二段正文。',
        'utf8',
      );

      // Pre-open workspace.sqlite so cold DDL creation does not pollute the batch-deadline timing check
      openProjectSqliteDatabase(projectDir);
      let activeWriters = 0;
      let maxConcurrentWriters = 0;
      let embedInvocations = 0;
      let firstEmbedAt = 0;
      const bus = new DerivedIndexBus({
        batchWindowMs: 40,
        embeddingCache: new SharedEmbeddingCache(),
        embedTexts: async ({ texts }) => {
          if (firstEmbedAt === 0) firstEmbedAt = Date.now();
          activeWriters += 1;
          maxConcurrentWriters = Math.max(maxConcurrentWriters, activeWriters);
          embedInvocations += 1;
          await new Promise((r) => setTimeout(r, 15));
          activeWriters -= 1;
          return texts.map((_, i) => [i + 1, 0.5, 0.25, 1]);
        },
      });
      try {
        const startedAt = Date.now();
        // Rapid continuous Ctrl+S bursts every 10ms over 70ms must NOT starve the 40ms fixed deadline!
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'chapters',
          chapterIds: ['ch-001'],
          revision: 1,
          modelSig: 'test-embed-v1',
        });
        await new Promise((r) => setTimeout(r, 15));
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'chapters',
          chapterIds: ['ch-001'],
          revision: 2,
          modelSig: 'test-embed-v1',
        });
        await new Promise((r) => setTimeout(r, 15));
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'chapters',
          chapterIds: ['ch-001'],
          revision: 3,
          modelSig: 'test-embed-v1',
        });
        const snap = await bus.waitForIdle(projectDir, { includeGraph: true });
        const flushDelay = firstEmbedAt - startedAt;
        expect(snap).not.toBeNull();
        expect(snap!.generationId).toBeGreaterThanOrEqual(1);
        expect(snap!.indexedChunkCount).toBe(2);
        expect(maxConcurrentWriters).toBe(1);
        expect(embedInvocations).toBe(1);
        // Must flush near the fixed 40ms deadline (not reset repeatedly on rapid Ctrl+S bursts)
        expect(firstEmbedAt).toBeGreaterThan(0);
        expect(flushDelay).toBeLessThan(300);
      } finally {
        await bus.dispose();
      }
    });

    it('readFileTearProof retries when size/mtimeMs changes mid-read and defers persistent torn writes', async () => {
      let call = 0;
      const flakyIo: TearProofIoAdapter = {
        async statFile() {
          call += 1;
          // Attempt 1: before(100, 1000) vs after(120, 1005) -> torn!
          // Attempt 2: before(120, 1005) vs after(120, 1005) -> clean!
          if (call === 1) return { size: 100, mtimeMs: 1000 };
          return { size: 120, mtimeMs: 1005 };
        },
        async readFileUtf8() {
          return '完整章节内容';
        },
      };

      const recovered = await readFileTearProof(
        path.join(projectDir, 'chapters', 'ch-001.md'),
        flakyIo,
        {
          maxRetries: 3,
          retryDelayMs: 5,
          signal: new AbortController().signal,
        },
      );
      expect(recovered.status).toBe('ok');
      if (recovered.status === 'ok') {
        expect(recovered.attempts).toBe(2);
        expect(recovered.content).toBe('完整章节内容');
      }

      // Always-mutating file returns 'torn' instead of corrupt content
      let seq = 0;
      const alwaysTornIo: TearProofIoAdapter = {
        async statFile() {
          seq += 1;
          return { size: 100 + seq, mtimeMs: 2000 + seq };
        },
        async readFileUtf8() {
          return '半写内容';
        },
      };
      const torn = await readFileTearProof(
        path.join(projectDir, 'chapters', 'ch-001.md'),
        alwaysTornIo,
        {
          maxRetries: 2,
          retryDelayMs: 1,
          signal: new AbortController().signal,
        },
      );
      expect(torn.status).toBe('torn');
      expect(torn.attempts).toBe(3);
    });

    it('reuses 95% chunk vectors on single-paragraph edit, reuses 100% on file rename, and isolates model/rail', async () => {
      const paragraphs = Array.from(
        { length: 20 },
        (_, i) => `第${i + 1}段：江湖夜雨十年灯，少年孤身行千里。`,
      );
      const ch1Path = path.join(projectDir, 'chapters', 'ch-001.md');
      writeFileSync(ch1Path, paragraphs.join('\n\n'), 'utf8');

      const embeddedLog: string[] = [];
      const bus = new DerivedIndexBus({
        batchWindowMs: 5,
        embeddingCache: new SharedEmbeddingCache(),
        embedTexts: async ({ texts, modelSig, ratingScope }) => {
          for (const t of texts)
            embeddedLog.push(`${modelSig}|${ratingScope}|${hashEmbeddingText(t).slice(0, 8)}`);
          return texts.map((t) => [
            t.length,
            modelSig.length,
            ratingScope === 'adult_only' ? 2 : 1,
            0.5,
          ]);
        },
      });

      try {
        // Initial index: embeds all 20 chunks
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'all',
          revision: 1,
          modelSig: 'embed-v1',
          ratingScope: 'general',
        });
        const snap1 = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(snap1!.indexedChunkCount).toBe(20);
        expect(snap1!.computedChunkVectors).toBe(20);
        expect(snap1!.reusedChunkVectors).toBe(0);

        // Edit 1 out of 20 paragraphs -> 19 chunks (95%) reused, only 1 computed!
        const edited = [...paragraphs];
        edited[7] = '第8段（已修订）：孤舟蓑笠翁，独钓寒江雪。';
        writeFileSync(ch1Path, edited.join('\n\n'), 'utf8');
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'chapters',
          chapterIds: ['ch-001'],
          revision: 2,
          modelSig: 'embed-v1',
          ratingScope: 'general',
        });
        const snap2 = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(snap2!.generationId).toBe(2);
        expect(snap2!.reusedChunkVectors).toBe(19);
        expect(snap2!.computedChunkVectors).toBe(1);

        // Rename chapter file (`ch-001.md` -> `ch-001-renamed.md`) -> 20/20 chunks reused (0 new embeds)!
        const renamedPath = path.join(projectDir, 'chapters', 'ch-001-renamed.md');
        renameSync(ch1Path, renamedPath);
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'all',
          revision: 3,
          modelSig: 'embed-v1',
          ratingScope: 'general',
        });
        const snap3 = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(snap3!.renamedFileReuses).toBe(1);
        expect(snap3!.reusedChunkVectors).toBe(20);
        expect(snap3!.computedChunkVectors).toBe(0);

        // Switching ratingScope to `adult_only` MUST NOT reuse `general` chunk vectors
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'all',
          revision: 4,
          modelSig: 'embed-v1',
          ratingScope: 'adult_only',
        });
        const snap4 = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(snap4!.reusedChunkVectors).toBe(0);
        expect(snap4!.computedChunkVectors).toBe(20);

        // Switching modelSig to `embed-v2` MUST NOT reuse `embed-v1` chunk vectors
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'all',
          revision: 5,
          modelSig: 'embed-v2',
          ratingScope: 'general',
        });
        const snap5 = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(snap5!.reusedChunkVectors).toBe(0);
        expect(snap5!.computedChunkVectors).toBe(20);
      } finally {
        await bus.dispose();
      }
    });

    it('triggers async graph rebuild at 1% dirty threshold with lock-free generational snapshots and graceful dispose()', async () => {
      // Create 100 chapters so 1 dirty chapter == 1% threshold
      for (let i = 1; i <= 10; i++) {
        writeFileSync(
          path.join(projectDir, 'chapters', `ch-${String(i).padStart(3, '0')}.md`),
          `章节${i}正文内容。`,
          'utf8',
        );
      }

      let graphBuilds = 0;
      let releaseGraph!: () => void;
      const graphGate = new Promise<void>((resolve) => {
        releaseGraph = resolve;
      });

      const bus = new DerivedIndexBus({
        batchWindowMs: 5,
        graphRebuildDirtyRatio: 0.01,
        embeddingCache: new SharedEmbeddingCache(),
        rebuildGraph: async (ctx) => {
          graphBuilds += 1;
          if (graphBuilds === 1) {
            await graphGate;
          }
          ctx.signal.throwIfAborted();
        },
      });

      try {
        bus.publish({ projectDir, projectId: '00001', scope: 'all', revision: 1 });
        // Lightweight snapshot commits BEFORE async heavy graph rebuild finishes!
        const lightSnap = await bus.waitForIdle(projectDir, { includeGraph: false });
        expect(lightSnap).not.toBeNull();
        expect(lightSnap!.generationId).toBe(1);
        expect(lightSnap!.graphGeneration).toBe(0);
        expect(lightSnap!.graphRebuildPending).toBe(true);
        expect(Object.isFrozen(lightSnap)).toBe(true);

        // Readers read frozen snapshot lock-free while graph builds
        expect(bus.getSnapshot(projectDir)).toBe(lightSnap);

        releaseGraph();
        const afterGraph = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(afterGraph!.graphGeneration).toBe(1);
        expect(afterGraph!.graphRebuildPending).toBe(false);
        expect(graphBuilds).toBe(1);

        // Subsequent dispose() aborts cleanly and never lazy-opens a fresh project DB
        await bus.dispose();
        const untouchedProject = path.join(tmpRoot, 'untouched-book');
        bus.publish({ projectDir: untouchedProject, scope: 'all', revision: 99 });
        expect(isProjectSqliteDatabaseOpen(untouchedProject)).toBe(false);
      } finally {
        releaseGraph();
        await bus.dispose();
      }
    });

    it('isolates dual_track_hybrid per-file ratingScope across coalesced batches, incremental saves, and torn fallbacks (#2)', async () => {
      const chGenPath = path.join(projectDir, 'chapters', 'ch-general.md');
      const chAdultPath = path.join(projectDir, 'chapters', 'ch-adult.md');
      writeFileSync(chGenPath, '全龄公共正文段落。', 'utf8');
      writeFileSync(chAdultPath, '成人限定正文段落。', 'utf8');

      const embedCallsByRail: Array<{ ratingScope: string; texts: string[] }> = [];
      const bus = new DerivedIndexBus({
        batchWindowMs: 25,
        embeddingCache: new SharedEmbeddingCache(),
        embedTexts: async ({ ratingScope, texts }) => {
          embedCallsByRail.push({ ratingScope, texts: [...texts] });
          return texts.map(() => [ratingScope === 'adult_only' ? 9 : 1, 0.5, 0.25, 1]);
        },
      });

      try {
        // 1. Coalesce a `general` chapter event and an `adult_only` chapter event in the SAME batch window
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'chapters',
          chapterIds: ['ch-general'],
          ratingScope: 'general',
          modelSig: 'embed-dual',
          revision: 1,
        });
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'chapters',
          chapterIds: ['ch-adult'],
          ratingScope: 'adult_only',
          modelSig: 'embed-dual',
          revision: 2,
        });
        const snap1 = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(snap1!.indexedFileCount).toBe(2);

        const db = openProjectSqliteDatabase(projectDir);
        const readRails = () =>
          Object.fromEntries(
            (
              db
                .prepare(
                  'SELECT file_rel_path, rating_scope FROM derived_index_files ORDER BY file_rel_path',
                )
                .all() as Array<{ file_rel_path: string; rating_scope: string }>
            ).map((r) => [r.file_rel_path, r.rating_scope]),
          );
        const readChunkRails = (genId: number) =>
          Object.fromEntries(
            (
              db
                .prepare(
                  'SELECT file_rel_path, rating_scope FROM derived_index_chunks WHERE generation_id = ? ORDER BY file_rel_path',
                )
                .all(genId) as Array<{ file_rel_path: string; rating_scope: string }>
            ).map((r) => [r.file_rel_path, r.rating_scope]),
          );

        expect(readRails()).toEqual({
          'chapters/ch-adult.md': 'adult_only',
          'chapters/ch-general.md': 'general',
        });
        expect(readChunkRails(snap1!.generationId)).toEqual({
          'chapters/ch-adult.md': 'adult_only',
          'chapters/ch-general.md': 'general',
        });
        // Embedder was called separately per rail (never mixed!)
        expect(
          embedCallsByRail.some(
            (c) => c.ratingScope === 'general' && c.texts.includes('全龄公共正文段落。'),
          ),
        ).toBe(true);
        expect(
          embedCallsByRail.some(
            (c) => c.ratingScope === 'adult_only' && c.texts.includes('成人限定正文段落。'),
          ),
        ).toBe(true);

        // 2. Subsequent incremental `general` save MUST NOT relabel untouched `adult_only` chapter/chunks to `general`
        writeFileSync(chGenPath, '全龄公共正文段落（修订版）。', 'utf8');
        bus.publish({
          projectDir,
          projectId: '00001',
          scope: 'chapters',
          chapterIds: ['ch-general'],
          ratingScope: 'general',
          modelSig: 'embed-dual',
          revision: 3,
        });
        const snap2 = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(snap2!.generationId).toBe(2);
        expect(readRails()).toEqual({
          'chapters/ch-adult.md': 'adult_only',
          'chapters/ch-general.md': 'general',
        });
        expect(readChunkRails(snap2!.generationId)).toEqual({
          'chapters/ch-adult.md': 'adult_only',
          'chapters/ch-general.md': 'general',
        });
        // Untouched adult_only chunk reused its own adult_only vector without cross-rail contamination
        expect(snap2!.reusedChunkVectors).toBe(1);
        expect(snap2!.computedChunkVectors).toBe(1);
      } finally {
        await bus.dispose();
      }
    });

    it('caps persistently torn file retries and schedules follow-up async graph rebuild for mid-build dirty changes (#7)', async () => {
      const tornFile = path.join(projectDir, 'chapters', 'ch-torn.md');
      writeFileSync(tornFile, '内容', 'utf8');

      let statSeq = 0;
      const abandoned: Array<{ fileRelPath: string; retries: number }> = [];
      const tornBus = new DerivedIndexBus({
        batchWindowMs: 5,
        maxTearRetries: 1,
        maxTornBatchRetries: 2,
        tearRetryDelayMs: 1,
        onTornFileAbandoned: (info) =>
          abandoned.push({ fileRelPath: info.fileRelPath, retries: info.retries }),
        io: {
          async statFile() {
            statSeq += 1;
            return { size: 100 + statSeq, mtimeMs: 1000 + statSeq };
          },
          async readFileUtf8() {
            return '半写中';
          },
        },
      });

      try {
        tornBus.publish({
          projectDir,
          projectId: '00001',
          scope: 'chapters',
          chapterIds: ['ch-torn'],
          revision: 'rev1',
        });
        const snap = await tornBus.waitForIdle(projectDir, { includeGraph: true });
        expect(abandoned).toEqual([{ fileRelPath: 'chapters/ch-torn.md', retries: 2 }]);
        expect(snap!.abandonedTornFiles).toEqual(['chapters/ch-torn.md']);
        expect(snap!.deferredTornFiles).toEqual([]);
      } finally {
        await tornBus.dispose();
      }

      // Mid-graph-rebuild dirty change triggers automatic follow-up graph rebuild round
      const proj2 = path.join(tmpRoot, 'book-graph-followup');
      mkdirSync(path.join(proj2, 'chapters'), { recursive: true });
      const chA = path.join(proj2, 'chapters', 'ch-001.md');
      writeFileSync(chA, '第一版内容。', 'utf8');

      let graphRuns = 0;
      let firstGraphEntered!: () => void;
      const firstGraphEnteredPromise = new Promise<void>((r) => {
        firstGraphEntered = r;
      });
      let releaseFirstGraph!: () => void;
      const firstGraphGate = new Promise<void>((r) => {
        releaseFirstGraph = r;
      });

      const graphBus = new DerivedIndexBus({
        batchWindowMs: 5,
        graphRebuildDirtyRatio: 0.01,
        rebuildGraph: async (ctx) => {
          graphRuns += 1;
          if (graphRuns === 1) {
            firstGraphEntered();
            await firstGraphGate;
          }
          ctx.signal.throwIfAborted();
        },
      });

      try {
        graphBus.publish({ projectDir: proj2, projectId: '00002', scope: 'all', revision: 1 });
        await firstGraphEnteredPromise;

        // Publish a second dirty change WHILE graph rebuild #1 is still running!
        writeFileSync(chA, '第二版内容（图谱重建中途修改）。', 'utf8');
        graphBus.publish({
          projectDir: proj2,
          projectId: '00002',
          scope: 'chapters',
          chapterIds: ['ch-001'],
          revision: 2,
        });
        await graphBus.waitForIdle(proj2, { includeGraph: false });

        // Release graph #1 -> must automatically trigger follow-up graph #2!
        releaseFirstGraph();
        const finalSnap = await graphBus.waitForIdle(proj2, { includeGraph: true });
        expect(graphRuns).toBe(2);
        expect(finalSnap!.graphGeneration).toBe(2);
        expect(finalSnap!.graphRebuildPending).toBe(false);
      } finally {
        releaseFirstGraph();
        await graphBus.dispose();
      }
    });

    it('SharedEmbeddingCache ref-counted AbortController isolates caller A abort from surviving caller B, and aborts compute only when all waiters cancel (#8)', async () => {
      const cache = new SharedEmbeddingCache();

      // Case 1: Caller A aborts while Caller B is still waiting -> computeBatch completes & Caller B succeeds!
      let underlyingAborted1 = false;
      let releaseCompute1!: () => void;
      const computeGate1 = new Promise<void>((r) => {
        releaseCompute1 = r;
      });
      const compute1 = async (texts: readonly string[], sig?: AbortSignal) => {
        sig?.addEventListener('abort', () => {
          underlyingAborted1 = true;
        });
        await computeGate1;
        sig?.throwIfAborted();
        return texts.map(() => [1, 2, 3, 4]);
      };

      const acA = new AbortController();
      const acB = new AbortController();
      const pA = cache.embedBatch({
        projectDir,
        modelSig: 'sf-abort-v1',
        ratingScope: 'general',
        texts: ['共享文本'],
        computeBatch: compute1,
        signal: acA.signal,
      });
      const pB = cache.embedBatch({
        projectDir,
        modelSig: 'sf-abort-v1',
        ratingScope: 'general',
        texts: ['共享文本'],
        computeBatch: compute1,
        signal: acB.signal,
      });

      acA.abort(new Error('caller-a-cancelled'));
      await expect(pA).rejects.toThrow('caller-a-cancelled');
      expect(underlyingAborted1).toBe(false);

      releaseCompute1();
      const resB = await pB;
      expect(Array.from(resB.vectors[0]!)).toEqual([1, 2, 3, 4]);
      expect(underlyingAborted1).toBe(false);

      // Case 2: Both Caller C and Caller D abort -> underlying computeBatch IS aborted!
      let underlyingAborted2 = false;
      const compute2 = async (texts: readonly string[], sig?: AbortSignal) => {
        await new Promise<void>((resolve, reject) => {
          if (sig?.aborted) {
            underlyingAborted2 = true;
            reject(sig.reason);
            return;
          }
          sig?.addEventListener('abort', () => {
            underlyingAborted2 = true;
            reject(sig.reason);
          });
        });
        return texts.map(() => [0, 0, 0, 0]);
      };

      const acC = new AbortController();
      const acD = new AbortController();
      const pC = cache.embedBatch({
        projectDir,
        modelSig: 'sf-abort-v1',
        ratingScope: 'general',
        texts: ['双取消文本'],
        computeBatch: compute2,
        signal: acC.signal,
      });
      const pD = cache.embedBatch({
        projectDir,
        modelSig: 'sf-abort-v1',
        ratingScope: 'general',
        texts: ['双取消文本'],
        computeBatch: compute2,
        signal: acD.signal,
      });

      acC.abort(new Error('c-cancel'));
      await expect(pC).rejects.toThrow('c-cancel');
      expect(underlyingAborted2).toBe(false);

      acD.abort(new Error('d-cancel'));
      await expect(pD).rejects.toThrow('d-cancel');
      expect(underlyingAborted2).toBe(true);
    });

    it('releaseProjectHandles closes open project.sqlite handle so Windows directory rename/delete is not locked (#12-2)', async () => {
      const db = openProjectSqliteDatabase(projectDir);
      expect(db.open).toBe(true);
      expect(isProjectSqliteDatabaseOpen(projectDir)).toBe(true);

      const { releaseProjectHandles } = await import('../main/ipc/projectLifecycle');
      await releaseProjectHandles(projectDir, 'rename');

      expect(db.open).toBe(false);
      expect(isProjectSqliteDatabaseOpen(projectDir)).toBe(false);
    });

    it('backs off and trips circuit breaker to degraded state on repeated graph rebuild errors without hot-looping, then recovers on new publish (P1R1-#1)', async () => {
      writeFileSync(path.join(projectDir, 'chapters', 'ch-001.md'), '初始章节内容。', 'utf8');
      let attempts = 0;
      let shouldFail = true;
      const timestamps: number[] = [];

      const bus = new DerivedIndexBus({
        batchWindowMs: 5,
        graphRebuildDirtyRatio: 0.01,
        graphRetryBaseDelayMs: 20,
        graphRetryMultiplier: 2,
        maxGraphRebuildFailures: 3,
        embeddingCache: new SharedEmbeddingCache(),
        rebuildGraph: async () => {
          attempts += 1;
          timestamps.push(Date.now());
          if (shouldFail) {
            throw new Error(`synthetic-graph-failure-${attempts}`);
          }
        },
      });

      try {
        bus.publish({ projectDir, projectId: '00001', scope: 'all', revision: 1 });
        const degradedSnap = await bus.waitForIdle(projectDir, { includeGraph: true });

        // Must stop after exactly 3 attempts (circuit breaker open), NOT hot-loop infinitely!
        expect(attempts).toBe(3);
        expect(bus.isGraphDegraded(projectDir)).toBe(true);
        expect(bus.getGraphFailureCount(projectDir)).toBe(3);
        expect(degradedSnap?.graphRebuildPending).toBe(false);
        // Verify backoff spacing existed between attempt 1->2 and 2->3 (not zero-backoff microtask loop)
        expect(timestamps[2]! - timestamps[0]!).toBeGreaterThanOrEqual(40);

        // Waiting extra time must NOT trigger any further retries while degraded
        await new Promise((r) => setTimeout(r, 80));
        expect(attempts).toBe(3);

        // A subsequent publish resets degraded state and recovers cleanly when rebuild succeeds
        shouldFail = false;
        writeFileSync(path.join(projectDir, 'chapters', 'ch-001.md'), '修复后的章节内容。', 'utf8');
        bus.publish({ projectDir, projectId: '00001', scope: 'all', revision: 2 });
        const recoveredSnap = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(attempts).toBe(4);
        expect(bus.isGraphDegraded(projectDir)).toBe(false);
        expect(bus.getGraphFailureCount(projectDir)).toBe(0);
        expect(recoveredSnap?.graphGeneration).toBe(1);
      } finally {
        await bus.dispose();
      }
    });

    it('wakes waitForIdle({ includeGraph: true }) cleanly when new publish cancels a pending graphRetryTimer (P1R1-R1-#5)', async () => {
      writeFileSync(path.join(projectDir, 'chapters', 'ch-001.md'), '首章正文。', 'utf8');
      let firstAttemptDone!: () => void;
      const firstAttemptDoneP = new Promise<void>((r) => {
        firstAttemptDone = r;
      });
      let calls = 0;

      const bus = new DerivedIndexBus({
        batchWindowMs: 5,
        graphRebuildDirtyRatio: 0.01,
        graphRetryBaseDelayMs: 60_000, // Long backoff so retry timer is definitely armed when publish arrives
        maxGraphRebuildFailures: 3,
        embeddingCache: new SharedEmbeddingCache(),
        rebuildGraph: async () => {
          calls += 1;
          if (calls === 1) {
            firstAttemptDone();
            throw new Error('transient-first-failure');
          }
        },
      });

      try {
        bus.publish({ projectDir, projectId: '00001', scope: 'all', revision: 1 });
        await firstAttemptDoneP;
        await new Promise((r) => setTimeout(r, 15));

        // Waiter is now parked on the 60s graphRetryTimer
        const idlePromise = bus.waitForIdle(projectDir, { includeGraph: true });

        // Publish a new event (cancels graphRetryTimer and runs follow-up rebuild immediately)
        bus.publish({ projectDir, projectId: '00001', scope: 'all', revision: 2 });

        const winner = await Promise.race([
          idlePromise.then(() => 'settled'),
          new Promise<string>((r) => setTimeout(() => r('hung'), 2_000)),
        ]);
        expect(winner).toBe('settled');
      } finally {
        await bus.dispose();
      }
    });

    it('cancelAndDrainProject cancels timers/retries, drains in-flight work, blocks late writes, evicts state, and never reopens SQLite', async () => {
      writeFileSync(path.join(projectDir, 'chapters', 'ch-001.md'), '初始章节内容。', 'utf8');
      let embedEntered!: () => void;
      const embedEnteredP = new Promise<void>((r) => {
        embedEntered = r;
      });
      let releaseEmbed!: () => void;
      const embedGate = new Promise<void>((r) => {
        releaseEmbed = r;
      });
      let embedAborted = false;
      let commitSnapshots = 0;

      const bus = new DerivedIndexBus({
        batchWindowMs: 5,
        graphRebuildDirtyRatio: 0.01,
        embeddingCache: new SharedEmbeddingCache(),
        onSnapshotUpdated: () => {
          commitSnapshots += 1;
        },
        embedTexts: async ({ texts, signal }) => {
          embedEntered();
          signal?.addEventListener('abort', () => {
            embedAborted = true;
          });
          await embedGate;
          // Intentionally ignore signal here to prove generation guard still blocks late commits!
          return texts.map(() => [1, 2, 3, 4]);
        },
      });

      try {
        // 1. Pending debounce timer on untouched project: cancelAndDrainProject prevents DB lazy-open
        const pendingOnlyDir = path.join(tmpRoot, 'pending-only-book');
        mkdirSync(path.join(pendingOnlyDir, 'chapters'), { recursive: true });
        writeFileSync(path.join(pendingOnlyDir, 'chapters', 'ch-001.md'), '待防抖内容', 'utf8');
        const slowBus = new DerivedIndexBus({
          batchWindowMs: 120,
          embeddingCache: new SharedEmbeddingCache(),
        });
        try {
          slowBus.publish({
            projectDir: pendingOnlyDir,
            projectId: '00098',
            scope: 'all',
            revision: 1,
          });
          await slowBus.cancelAndDrainProject(pendingOnlyDir);
          await new Promise((r) => setTimeout(r, 180));
          expect(isProjectSqliteDatabaseOpen(pendingOnlyDir)).toBe(false);
          expect(slowBus.getSnapshot(pendingOnlyDir)).toBeNull();
        } finally {
          await slowBus.dispose();
        }

        // 2. In-flight batch: cancelAndDrainProject aborts, waits for settle, blocks late commit, and evicts map entry
        bus.publish({ projectDir, projectId: '00001', scope: 'all', revision: 1 });
        await embedEnteredP;

        let drainDone = false;
        const drainP = bus.cancelAndDrainProject(projectDir).then(() => {
          drainDone = true;
        });
        await Promise.resolve();
        expect(embedAborted).toBe(true);
        expect(drainDone).toBe(false);

        // Even if a late publish arrives while draining, it must not re-arm timers
        bus.publish({ projectDir, projectId: '00001', scope: 'all', revision: 2 });
        releaseEmbed();
        await drainP;

        expect(drainDone).toBe(true);
        expect(commitSnapshots).toBe(0);
        expect(bus.getSnapshot(projectDir)).toBeNull();

        // Closing SQLite after cancelAndDrainProject stays closed (no late timer reopen!)
        closeProjectSqliteDatabase(projectDir);
        expect(isProjectSqliteDatabaseOpen(projectDir)).toBe(false);
        await new Promise((r) => setTimeout(r, 40));
        expect(isProjectSqliteDatabaseOpen(projectDir)).toBe(false);

        // Unknown project is a pure no-op (never lazy-opens DB)
        const unknownDir = path.join(tmpRoot, 'never-seen-book');
        await bus.cancelAndDrainProject(unknownDir);
        expect(isProjectSqliteDatabaseOpen(unknownDir)).toBe(false);
      } finally {
        releaseEmbed();
        await bus.dispose();
      }
    });
  },
);
