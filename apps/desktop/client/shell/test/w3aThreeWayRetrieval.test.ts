import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeAllDbs, openManagedSqliteDatabase } from '../main/db';
import { openProjectSqliteDatabase } from '../main/db/projectDatabase';
import { SharedEmbeddingCache, encodeFloat32Blob } from '../main/db/sharedEmbeddingCache';
import {
  computeGraphHealthOmega,
  computeResidualQueryVector,
  deduplicateRetrievalResults,
  diffuseStoryGraph,
  executeThreeWayRetrieval,
  interleaveByChapterRoundRobin,
  writeStoryGraphSnapshot,
  type DeduplicatableHit,
  type StoryGraphEdge,
  type StoryGraphNode,
} from '../main/graphRag';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

function seedChunk(
  db: ReturnType<typeof openProjectSqliteDatabase>,
  input: {
    projectId: string;
    generationId: number;
    chunkKey: string;
    chapterId: string;
    chunkIndex: number;
    text: string;
    ratingScope?: 'general' | 'adult_only';
    vector?: number[] | null;
  },
) {
  const blob = input.vector ? encodeFloat32Blob(Float32Array.from(input.vector)) : null;
  db.prepare(
    `INSERT INTO derived_index_chunks (
       chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
       char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
       text_content, embedding_blob, embedding_dim, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'test-embed:4', ?, ?, ?, ?, ?)`,
  ).run(
    input.chunkKey,
    input.projectId,
    input.generationId,
    `chapters/${input.chapterId}.md`,
    input.chapterId,
    input.chunkIndex,
    input.chunkIndex * 100,
    input.chunkIndex * 100 + input.text.length,
    `hash_${input.chunkKey}`,
    input.ratingScope ?? 'general',
    input.text,
    blob,
    input.vector ? input.vector.length : 0,
    Date.now(),
  );
}

describe.skipIf(!sqliteUsable)(
  'W3A Phase 2: 3-Way Orthogonal Retrieval, StoryGraph & 2-Tier Deduplicator',
  () => {
    let tmpRoot: string;
    let projectDir: string;
    const projectId = 'proj_w3a_3way';

    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w3a-p2-'));
      projectDir = path.join(tmpRoot, 'novel-3way');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    });

    afterEach(() => {
      closeAllDbs();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('StoryGraph suppresses super-hub nodes via 1/sqrt(inDegree), prunes by horizon & ratingScope, and triggers omega fallback on sparse/fragmented graphs', () => {
      const nodes: StoryGraphNode[] = [
        { nodeId: 'seed', label: 'Clue', name: '青铜钥匙', ratingScope: 'general' },
        { nodeId: 'hub_hero', label: 'Character', name: '主角林晚', ratingScope: 'general' },
        { nodeId: 'longtail_smith', label: 'Character', name: '老铁匠', ratingScope: 'general' },
        { nodeId: 'future_boss', label: 'Character', name: '幕后黑手', ratingScope: 'general' },
        { nodeId: 'adult_npc', label: 'Character', name: '秘境魅魔', ratingScope: 'adult_only' },
        ...Array.from({ length: 15 }, (_, i) => ({
          nodeId: `filler_${i}`,
          label: 'Character',
          name: `路人${i}`,
          ratingScope: 'general' as const,
        })),
      ];

      const edges: StoryGraphEdge[] = [
        // Equal direct edge weights from seed to both hub_hero and longtail_smith
        {
          edgeId: 'e_hub',
          srcNodeId: 'seed',
          tgtNodeId: 'hub_hero',
          relationType: 'co_occurs',
          chapterId: 'ch-1',
          chapterOrder: 0,
          weight: 1,
          ratingScope: 'general',
          evidenceChunkIds: ['c_hub'],
        },
        {
          edgeId: 'e_tail',
          srcNodeId: 'seed',
          tgtNodeId: 'longtail_smith',
          relationType: 'co_occurs',
          chapterId: 'ch-1',
          chapterOrder: 0,
          weight: 1,
          ratingScope: 'general',
          evidenceChunkIds: ['c_tail'],
        },
        // Connect fillers into hub_hero so hub_hero has high inDegree (16 vs longtail_smith's 1)
        ...Array.from({ length: 15 }, (_, i) => ({
          edgeId: `e_fill_${i}`,
          srcNodeId: `filler_${i}`,
          tgtNodeId: 'hub_hero',
          relationType: 'mentions',
          chapterId: 'ch-1',
          chapterOrder: 0,
          weight: 1,
          ratingScope: 'general' as const,
          evidenceChunkIds: [],
        })),
        // Add cross-links among fillers so the graph is healthy and not a degenerate star
        ...Array.from({ length: 14 }, (_, i) => ({
          edgeId: `e_chain_${i}`,
          srcNodeId: `filler_${i}`,
          tgtNodeId: `filler_${i + 1}`,
          relationType: 'co_occurs',
          chapterId: 'ch-1',
          chapterOrder: 0,
          weight: 1,
          ratingScope: 'general' as const,
          evidenceChunkIds: [],
        })),
        // Future spoiler edge (chapterOrder=5 > horizon=2) and adult_only edge
        {
          edgeId: 'e_future',
          srcNodeId: 'seed',
          tgtNodeId: 'future_boss',
          relationType: 'reveals',
          chapterId: 'ch-6',
          chapterOrder: 5,
          weight: 2,
          ratingScope: 'general',
          evidenceChunkIds: ['c_future'],
        },
        {
          edgeId: 'e_adult',
          srcNodeId: 'seed',
          tgtNodeId: 'adult_npc',
          relationType: 'secret',
          chapterId: 'ch-1',
          chapterOrder: 0,
          weight: 2,
          ratingScope: 'adult_only',
          evidenceChunkIds: ['c_adult'],
        },
      ];

      const res = diffuseStoryGraph(nodes, edges, {
        seedNodeIds: ['seed'],
        chapterTimeHorizon: 2,
        targetTrack: 'all_ages',
      });

      expect(res.health.degradedFallback).toBe(false);
      expect(res.health.omega).toBeGreaterThan(0.35);

      const tail = res.activatedNodes.find((n) => n.nodeId === 'longtail_smith');
      const hub = res.activatedNodes.find((n) => n.nodeId === 'hub_hero');
      expect(tail).toBeDefined();
      expect(hub).toBeDefined();
      // Same raw mass, but 1/sqrt(1) >> 1/sqrt(16) = 0.25 -> longtail_smith strictly outranks super-hub!
      expect(tail!.dampedScore).toBeGreaterThan(hub!.dampedScore * 3.5);
      // Anti-spoiler & dual-track pruning verified
      expect(res.activatedNodes.some((n) => n.nodeId === 'future_boss')).toBe(false);
      expect(res.activatedNodes.some((n) => n.nodeId === 'adult_npc')).toBe(false);

      // Sparse / degenerate graph triggers omega auto-fallback
      const sparseHealth = computeGraphHealthOmega(nodes.slice(0, 6), [edges[0]!], {
        omegaFallbackThreshold: 0.35,
        minHealthyEdges: 3,
      });
      expect(sparseHealth.degradedFallback).toBe(true);
      expect(sparseHealth.reason).toBe('too-sparse');
    });

    it('2-tier deduplicator merges transitive identities, prunes cosine duplicates via Cauchy-Schwarz, and NEVER drops unvectorized items', () => {
      // 64-dim vectors so Cauchy-Schwarz suffix-norm early exits trigger on orthogonal pairs
      const makeOrthogonalVec = (hotIndex: number, dim = 64): Float32Array => {
        const v = new Float32Array(dim);
        v[hotIndex] = 1;
        return v;
      };
      const v0 = makeOrthogonalVec(0);
      const v0NearDup = makeOrthogonalVec(0);
      v0NearDup[1] = 0.05; // cosine > 0.998 -> must be pruned in Tier 2
      const v48 = makeOrthogonalVec(48); // orthogonal in early blocks -> Cauchy-Schwarz early exit

      const hits: DeduplicatableHit[] = [
        // Transitive chain: A shares entityId with B; B shares chapter+span with C -> all 3 merge!
        {
          id: 'A',
          entityId: 'ent:sword',
          chapterId: 'ch-1',
          charStart: 0,
          charEnd: 40,
          text: '玄铁断剑',
          score: 0.8,
          channels: ['fts5'],
          vector: v0,
        },
        {
          id: 'B',
          entityId: 'ent:sword',
          chapterId: 'ch-1',
          charStart: 100,
          charEnd: 160,
          text: '玄铁断剑(同实体)',
          score: 0.95,
          channels: ['vec_primary'],
          vector: v0,
        },
        {
          id: 'C',
          entityId: null,
          chapterId: 'ch-1',
          charStart: 100,
          charEnd: 160,
          text: '玄铁断剑(同span)',
          score: 0.7,
          channels: ['story_graph'],
          vector: null,
        },
        // Near-duplicate vector item (distinct identity, cosine ~ 0.998 with B) -> Tier 2 prunes it
        {
          id: 'D_dup',
          chunkKey: 'k_dup',
          text: '近似重复段落',
          score: 0.6,
          channels: ['vec_primary'],
          vector: v0NearDup,
        },
        // Distinct orthogonal vector item -> kept + triggers Cauchy-Schwarz early exit
        {
          id: 'E_orth',
          chunkKey: 'k_orth',
          text: '正交线索段落',
          score: 0.55,
          channels: ['vec_residual'],
          vector: v48,
        },
        // Unvectorized pure FTS5 / setting card entries -> MUST NEVER BE DROPPED
        {
          id: 'F_fts_only',
          chunkKey: 'k_fts',
          text: '纯词法精确命中设定卡',
          score: 0.5,
          channels: ['fts5'],
          vector: null,
        },
        {
          id: 'G_card_only',
          chunkKey: 'k_card',
          text: '无向量角色核心设定',
          score: 0.4,
          channels: ['fts5'],
          vector: undefined,
        },
      ];

      const res = deduplicateRetrievalResults(hits, { cosineThreshold: 0.92, cauchyBlockSize: 8 });
      expect(res.stats.tier1MergedCount).toBe(2); // A+B+C merged into 1
      expect(res.stats.tier2VectorPrunedCount).toBe(1); // D_dup pruned
      expect(res.stats.cauchySchwarzEarlyExits).toBeGreaterThan(0);
      expect(res.stats.unvectorizedRetainedCount).toBe(2);

      const ids = res.items.map((i) => i.id);
      expect(ids).toEqual(['B', 'E_orth', 'F_fts_only', 'G_card_only']);
      expect([...res.items[0]!.channels].sort()).toEqual(['fts5', 'story_graph', 'vec_primary']);
    });

    it('executes full 3-way orthogonal retrieval with recent-window exclusion, MIT per-chapter round-robin, residual 2nd-hop, and Single-Flight cache', async () => {
      const db = openProjectSqliteDatabase(projectDir);
      db.prepare('UPDATE project_meta SET active_generation = 1 WHERE singleton = 1').run();
      const chapterOrder = ['ch-1', 'ch-2', 'ch-3', 'ch-4', 'ch-5'];
      // Horizon = 3 (ch-4), recentWindowChapters = 1 -> ch-4 excluded from Way 2 vector arm; ch-5 blocked by anti-spoiler

      // Seed ch-1 with 3 chunks (monopoly test) aligned with [1, 0, 0, 0]
      seedChunk(db, {
        projectId,
        generationId: 1,
        chunkKey: 'ch1_a',
        chapterId: 'ch-1',
        chunkIndex: 0,
        text: '青铜残片刻着星图密码',
        vector: [0.99, 0.1, 0, 0],
      });
      seedChunk(db, {
        projectId,
        generationId: 1,
        chunkKey: 'ch1_b',
        chapterId: 'ch-1',
        chunkIndex: 1,
        text: '青铜残片在雨夜发出微光',
        vector: [0.98, 0.1, 0, 0],
      });
      seedChunk(db, {
        projectId,
        generationId: 1,
        chunkKey: 'ch1_c',
        chapterId: 'ch-1',
        chunkIndex: 2,
        text: '青铜残片的第三个碎片',
        vector: [0.97, 0.1, 0, 0],
      });
      // Seed ch-2 aligned with [0.78, 0.1, 0.62, 0] (distinct semantic facet from ch-1 so Tier 2 keeps it, interleaved right after ch1_a!)
      seedChunk(db, {
        projectId,
        generationId: 1,
        chunkKey: 'ch2_a',
        chapterId: 'ch-2',
        chunkIndex: 0,
        text: '旧码头商船藏着星图',
        vector: [0.78, 0.1, 0.62, 0],
      });
      // Seed ch-3 orthogonal secondary clue along axis 2 ([0, 1, 0, 0]) -> caught by residual 2nd-hop!
      seedChunk(db, {
        projectId,
        generationId: 1,
        chunkKey: 'ch3_res',
        chapterId: 'ch-3',
        chunkIndex: 0,
        text: '古钟楼秘银机关的冷门线索',
        vector: [0.05, 0.99, 0, 0],
      });
      // Seed ch-4 (inside recent sliding window) -> excluded from Way 2 vector arm
      seedChunk(db, {
        projectId,
        generationId: 1,
        chunkKey: 'ch4_recent',
        chapterId: 'ch-4',
        chunkIndex: 0,
        text: '刚刚写完的近期章青铜残片',
        vector: [1, 0, 0, 0],
      });
      // Seed ch-5 (future spoiler > horizon) & adult_only chunk
      seedChunk(db, {
        projectId,
        generationId: 1,
        chunkKey: 'ch5_future',
        chapterId: 'ch-5',
        chunkIndex: 0,
        text: '未来剧透青铜残片真相',
        vector: [1, 0, 0, 0],
      });
      seedChunk(db, {
        projectId,
        generationId: 1,
        chunkKey: 'ch2_adult',
        chapterId: 'ch-2',
        chunkIndex: 1,
        text: '成人轨限制级青铜残片',
        ratingScope: 'adult_only',
        vector: [1, 0, 0, 0],
      });

      // Unit-check MIT round-robin directly
      const interleaved = interleaveByChapterRoundRobin(
        [
          { chapterId: 'ch-1', id: '1a' },
          { chapterId: 'ch-1', id: '1b' },
          { chapterId: 'ch-1', id: '1c' },
          { chapterId: 'ch-2', id: '2a' },
        ],
        4,
      );
      expect(interleaved.map((x) => x.id)).toEqual(['1a', '2a', '1b', '1c']);

      // Unit-check clean-room residual vector points strongly toward axis 2
      const residualVec = computeResidualQueryVector(
        Float32Array.from([Math.SQRT1_2, Math.SQRT1_2, 0, 0]),
        [Float32Array.from([1, 0, 0, 0])],
        0.9,
      );
      expect(residualVec).not.toBeNull();
      expect(residualVec![1]!).toBeGreaterThan(0.95);

      // Seed healthy StoryGraph in SQLite
      writeStoryGraphSnapshot(db, {
        projectId,
        graphGeneration: 1,
        nodes: [
          { nodeId: 'n_relic', label: 'Item', name: '青铜残片', ratingScope: 'general' },
          { nodeId: 'n_dock', label: 'Place', name: '旧码头', ratingScope: 'general' },
          { nodeId: 'n_clock', label: 'Place', name: '古钟楼', ratingScope: 'general' },
          { nodeId: 'n_smith', label: 'Char', name: '老铁匠', ratingScope: 'general' },
        ],
        edges: [
          {
            edgeId: 'ge1',
            srcNodeId: 'n_relic',
            tgtNodeId: 'n_dock',
            relationType: 'found_at',
            chapterId: 'ch-1',
            chapterOrder: 0,
            weight: 1,
            ratingScope: 'general',
            evidenceChunkIds: ['ch2_a'],
          },
          {
            edgeId: 'ge2',
            srcNodeId: 'n_dock',
            tgtNodeId: 'n_clock',
            relationType: 'leads_to',
            chapterId: 'ch-2',
            chapterOrder: 1,
            weight: 1,
            ratingScope: 'general',
            evidenceChunkIds: ['ch3_res'],
          },
          {
            edgeId: 'ge3',
            srcNodeId: 'n_clock',
            tgtNodeId: 'n_smith',
            relationType: 'guarded_by',
            chapterId: 'ch-2',
            chapterOrder: 1,
            weight: 1,
            ratingScope: 'general',
            evidenceChunkIds: ['ch3_res'],
          },
        ],
      });

      const cache = new SharedEmbeddingCache({ maxMemoryEntries: 64 });
      let embedCalls = 0;
      const embedQuery = async (texts: readonly string[]) => {
        embedCalls += 1;
        // Query vector leans toward axis 0 (0.85) + secondary axis 1 (0.52) so residual hop recovers ch3_res!
        return texts.map(() => [0.85, 0.52, 0, 0]);
      };

      const result = await executeThreeWayRetrieval({
        db,
        projectDir,
        projectId,
        query: '青铜残片',
        chapterOrder,
        chapterTimeHorizon: 3, // up to ch-4
        recentWindowChapters: 1, // exclude ch-4 from vector arm
        targetTrack: 'all_ages',
        topK: 4,
        embeddingCache: cache,
        embedQuery,
        extraCandidates: [
          {
            id: 'card_unvec_1',
            chunkKey: 'card_unvec_1',
            text: '无向量世界观硬规则设定卡',
            score: 0.015,
            channels: ['fts5'],
            ratingScope: 'general',
            vector: null,
          },
        ],
      });

      expect(embedCalls).toBe(1);
      expect(result.diagnostics.recentWindowExcludedChapters).toEqual(['ch-4']);
      expect(result.diagnostics.graphFallbackTriggered).toBe(false);
      expect(result.diagnostics.ftsCount).toBeGreaterThan(0);
      expect(result.diagnostics.vecPrimaryCount).toBeGreaterThan(0);
      expect(result.diagnostics.graphChunkCount).toBeGreaterThan(0);

      const hitKeys = result.hits.map((h) => h.chunkKey);
      // Zero future spoilers & zero adult-only leaks
      expect(hitKeys).not.toContain('ch5_future');
      expect(hitKeys).not.toContain('ch2_adult');
      // ch3_res recovered via residual/graph, ch2_a interleaved cleanly
      expect(hitKeys).toContain('ch2_a');
      expect(hitKeys).toContain('ch3_res');
    });

    it('R1 regressions: isolated StoryGraph cards do not degrade omega, NaN blockSize/horizon guarded, FTS SQL horizon pre-filter, recent-window across all 3 ways, embed degradation, and RRF-scaled extraCandidates', async () => {
      const db = openProjectSqliteDatabase(projectDir);
      db.prepare('UPDATE project_meta SET active_generation = 1 WHERE singleton = 1').run();

      // 1. StoryGraph with 20 unlinked isolated setting cards still reports healthy omega for its connected subgraph
      const isolatedCards: StoryGraphNode[] = Array.from({ length: 20 }, (_, i) => ({
        nodeId: `iso_${i}`,
        label: 'Card',
        name: `孤立设定${i}`,
        ratingScope: 'general' as const,
      }));
      const connectedNodes: StoryGraphNode[] = [
        { nodeId: 'a', label: 'Char', name: '甲', ratingScope: 'general' },
        { nodeId: 'b', label: 'Char', name: '乙', ratingScope: 'general' },
        { nodeId: 'c', label: 'Char', name: '丙', ratingScope: 'general' },
        { nodeId: 'd', label: 'Char', name: '丁', ratingScope: 'general' },
      ];
      const connectedEdges: StoryGraphEdge[] = [
        {
          edgeId: 'e1',
          srcNodeId: 'a',
          tgtNodeId: 'b',
          relationType: 'ally',
          chapterId: 'ch-1',
          chapterOrder: 0,
          weight: 1,
          ratingScope: 'general',
          evidenceChunkIds: ['c1'],
        },
        {
          edgeId: 'e2',
          srcNodeId: 'b',
          tgtNodeId: 'c',
          relationType: 'ally',
          chapterId: 'ch-1',
          chapterOrder: 0,
          weight: 1,
          ratingScope: 'general',
          evidenceChunkIds: ['c2'],
        },
        {
          edgeId: 'e3',
          srcNodeId: 'c',
          tgtNodeId: 'd',
          relationType: 'ally',
          chapterId: 'ch-1',
          chapterOrder: 0,
          weight: 1,
          ratingScope: 'general',
          evidenceChunkIds: ['c3'],
        },
        // Self-loop should be filtered out cleanly
        {
          edgeId: 'e_self',
          srcNodeId: 'a',
          tgtNodeId: 'a',
          relationType: 'self',
          chapterId: 'ch-1',
          chapterOrder: 0,
          weight: 10,
          ratingScope: 'general',
          evidenceChunkIds: ['c_self'],
        },
      ];
      const health = computeGraphHealthOmega([...connectedNodes, ...isolatedCards], connectedEdges);
      expect(health.degradedFallback).toBe(false);
      expect(health.giantComponentRatio).toBe(1);
      const diff = diffuseStoryGraph([...connectedNodes, ...isolatedCards], connectedEdges, {
        seedNodeIds: ['a'],
        chapterTimeHorizon: 1,
      });
      expect(diff.evidenceChunks.some((c) => c.chunkId === 'c_self')).toBe(false);

      // 2. NaN cauchyBlockSize must not loop infinitely
      const dedupSafe = deduplicateRetrievalResults(
        [
          {
            id: 'v1',
            chunkKey: 'v1',
            text: 'a',
            score: 1,
            channels: ['vec_primary'],
            vector: [1, 0, 0, 0],
          },
          {
            id: 'v2',
            chunkKey: 'v2',
            text: 'b',
            score: 0.9,
            channels: ['vec_primary'],
            vector: [0, 1, 0, 0],
          },
        ],
        { cauchyBlockSize: Number.NaN },
      );
      expect(dedupSafe.items).toHaveLength(2);

      // 3. Non-finite chapterTimeHorizon throws Fail-Closed
      await expect(
        executeThreeWayRetrieval({
          db,
          projectDir,
          projectId,
          query: '测试',
          chapterOrder: ['ch-1'],
          chapterTimeHorizon: Number.NaN,
        }),
      ).rejects.toThrow(/invalid-chapter-time-horizon/);

      // 4. Future chapters cannot crowd out in-horizon FTS hits before LIMIT, recentWindow excludes across FTS too,
      // embedQuery failure degrades gracefully, and extraCandidates stay on RRF scale
      const chapterOrder = ['ch-1.md', 'ch-2.md', 'ch-3.md', 'ch-4.md'];
      seedChunk(db, {
        projectId,
        generationId: 1,
        chunkKey: 'c_ch1',
        chapterId: 'ch-1',
        chunkIndex: 0,
        text: '星图秘匙藏在第一章古井中',
        vector: [1, 0, 0, 0],
      });
      seedChunk(db, {
        projectId,
        generationId: 1,
        chunkKey: 'c_ch2_recent',
        chapterId: 'ch-2',
        chunkIndex: 0,
        text: '星图秘匙在第二章近期窗内',
        vector: [1, 0, 0, 0],
      });
      for (let i = 0; i < 20; i++) {
        seedChunk(db, {
          projectId,
          generationId: 1,
          chunkKey: `c_future_${i}`,
          chapterId: 'ch-4',
          chunkIndex: i,
          text: `星图秘匙未来剧透段落${i}`,
          vector: [1, 0, 0, 0],
        });
      }

      const res = await executeThreeWayRetrieval({
        db,
        projectDir,
        projectId,
        query: '星图秘匙',
        chapterOrder,
        chapterTimeHorizon: 1, // ch-1 & ch-2 in horizon
        recentWindowChapters: 1, // ch-2 excluded across ALL 3 ways!
        topK: 4,
        embedQuery: async () => {
          throw new Error('transient-embed-down');
        },
        extraCandidates: [
          // Future chapter extra candidate must be blocked by horizon check
          {
            id: 'ext_future',
            chapterId: 'ch-4',
            text: '未来设定',
            score: 0.99,
            channels: ['fts5'],
            ratingScope: 'general',
          },
          // Valid extra candidate must be scaled into RRF range (< 0.05), never raw 0.99!
          {
            id: 'ext_valid',
            text: '有效设定卡',
            score: 0.99,
            channels: ['fts5'],
            ratingScope: 'general',
          },
        ],
      });

      expect(res.diagnostics.vecBackend).toBe('degraded');
      expect(res.diagnostics.vecDegradedReason).toContain('transient-embed-down');
      expect(res.diagnostics.recentWindowExcludedChapters).toEqual(['ch-2']);
      const keys = res.hits.map((h) => h.chunkKey);
      expect(keys).toContain('c_ch1');
      expect(keys).not.toContain('c_ch2_recent');
      expect(keys).not.toContain('ext_future');
      const extHit = res.hits.find((h) => h.id === 'ext_valid');
      expect(extHit).toBeDefined();
      expect(extHit!.rrfScore).toBeLessThan(0.05);
    });
  },
);
