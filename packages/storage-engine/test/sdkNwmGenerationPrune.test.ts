import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EmbeddedSqliteGraphRuntime,
  pruneSdkNwmGraphsInSqliteFile,
} from '../src/graphRag/embeddedSqliteRuntime';
import {
  acquireSdkNwmLease,
  initSdkNwmGenerationSchema,
  listActiveSdkNwmGenerations,
  pruneTerminalSdkNwmGenerations,
  readActiveSdkNwmGenerationSummary,
  type SdkNwmGenerationPayload,
} from '../src/graphRag/generationRepository';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function digest(ch: string): string {
  return ch.repeat(64);
}

function makePayload(projectId: string, genId: string, scopeChar = 'a'): SdkNwmGenerationPayload {
  const scopeKey = digest(scopeChar);
  const viewKey = digest('b');
  const source = {
    work: { namespace: 'project' as const, registryId: projectId, workId: 'work-1' },
    domain: 'chapter-file' as const,
    sourceId: 'chapters/ch-1.md',
    clock: 'chapter-file-sha' as const,
    revision: digest('c'),
    contentHash: digest('c'),
  };
  return {
    version: 1,
    projectId,
    workId: 'work-1',
    branchId: 'branch-main',
    scopeKey,
    viewKey,
    basis: { ok: true },
    sources: [source],
    recipes: { extraction: 'extract-v1', embedding: 'embed-v1' },
    projection: {
      chunks: [
        {
          id: 'chunk-1',
          text: '沈砚踏入黑塔。',
          source,
          span: { start: 0, end: 7 },
        },
      ],
      entities: [
        {
          id: 'ent-1',
          subjectId: 'sub-1',
          kind: 'Character',
          name: '沈砚',
          description: '调查员',
          chunkIds: ['chunk-1'],
        },
      ],
      relations: [],
    },
    projectionSha256: digest('d'),
    binding: {
      projectId,
      viewId: `view-${scopeChar}`,
      generationId: genId,
      sourceSetSha256: digest('e'),
      extractionRecipeId: 'extract-v1',
      embeddingRecipeId: 'embed-v1',
    },
  };
}

describe('SDK-NWM active-only hot reads and terminal generation/graph pruning', () => {
  it('ignores 150 dead rows on active reads and prunes superseded/failed rows + graphs.sqlite while preserving active, building, and leased generations', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sdk-nwm-prune-'));
    tempDirs.push(dir);
    const metaDb = new Database(':memory:');
    metaDb.pragma('foreign_keys = ON');
    initSdkNwmGenerationSchema(metaDb);

    // Verify new project/state/updated_at index exists.
    const indexes = metaDb
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='closure_sdk_nwm_generation'",
      )
      .all() as Array<{ name: string }>;
    expect(indexes.some((row) => row.name === 'idx_sdk_nwm_gen_project_state')).toBe(true);

    const projectId = '00099';
    const insertGen = metaDb.prepare(`
      INSERT INTO closure_sdk_nwm_generation
      (id, project_id, work_id, branch_id, scope_key, view_key, operation_id, epoch, revision, state, effect, payload_json, graph_name, created_at, updated_at)
      VALUES (?, ?, 'work-1', 'branch-main', ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
    `);
    const insertDep = metaDb.prepare(
      'INSERT INTO closure_sdk_nwm_dependency (generation_id, ordinal, source_identity, source_json) VALUES (?, 0, ?, ?)',
    );

    // Seed 150 dead (superseded/failed) generations, including intentionally invalid-schema payload JSON
    // (still valid JSON for SQLite json_valid) to prove active-only reads never parse dead rows.
    for (let i = 1; i <= 150; i += 1) {
      const id = `dead-gen-${String(i).padStart(3, '0')}`;
      const state = i % 3 === 0 ? 'failed' : 'superseded';
      const graphName = `sdk_nwm_dead_${String(i).padStart(3, '0')}`;
      insertGen.run(
        id,
        projectId,
        digest('a'),
        digest('b'),
        `op-dead-${i}`,
        i,
        state,
        'built',
        JSON.stringify({ corruptDeadPayload: true, seq: i }),
        graphName,
        1000 + i,
        2000 + i,
      );
      insertDep.run(id, `src-${i}`, '{}');
    }

    // Seed 1 active generation, 1 building generation, and 1 leased superseded generation.
    const activePayload = makePayload(projectId, 'active-gen', 'a');
    insertGen.run(
      'active-gen',
      projectId,
      activePayload.scopeKey,
      activePayload.viewKey,
      'op-active',
      200,
      'active',
      'built',
      JSON.stringify(activePayload),
      'sdk_nwm_active_001',
      5000,
      5000,
    );
    metaDb
      .prepare(
        "INSERT INTO closure_sdk_nwm_scope (project_id, work_id, branch_id, scope_key, epoch, active_id, desired_id) VALUES (?, 'work-1', 'branch-main', ?, 200, 'active-gen', NULL)",
      )
      .run(projectId, activePayload.scopeKey);

    const buildingPayload = makePayload(projectId, 'building-gen', 'f');
    insertGen.run(
      'building-gen',
      projectId,
      buildingPayload.scopeKey,
      buildingPayload.viewKey,
      'op-building',
      201,
      'failed',
      'building',
      JSON.stringify(buildingPayload),
      'sdk_nwm_building_001',
      100,
      100,
    );

    const droppingPayload = makePayload(projectId, 'dropping-gen', '9');
    insertGen.run(
      'dropping-gen',
      projectId,
      droppingPayload.scopeKey,
      droppingPayload.viewKey,
      'op-dropping',
      202,
      'cleanup',
      'dropping',
      JSON.stringify(droppingPayload),
      'sdk_nwm_dropping_001',
      101,
      101,
    );

    // Put an active lease on an old dead generation (dead-gen-001) so pruning MUST skip it.
    metaDb
      .prepare(
        "INSERT INTO closure_sdk_nwm_lease (lease_id, generation_id, owner_id, acquired_at) VALUES ('lease-1', 'dead-gen-001', 'owner-1', 6000)",
      )
      .run();

    // Active-only reads MUST succeed without touching the 150 invalid-schema dead payloads.
    const activeList = listActiveSdkNwmGenerations(metaDb, projectId);
    expect(activeList).toHaveLength(1);
    expect(activeList[0]!.id).toBe('active-gen');

    const summary = readActiveSdkNwmGenerationSummary(metaDb, projectId);
    expect(summary).toEqual({
      generationId: 'active-gen',
      scopeKey: activePayload.scopeKey,
      viewKey: activePayload.viewKey,
      counts: { chunks: 1, entities: 1, relations: 0 },
      nodeCount: 2,
      edgeCount: 1,
    });

    // Seed matching graphs in a real graphs.sqlite file and test both runtime.pruneGraphs and file prune.
    const graphsPath = path.join(dir, 'graphs.sqlite');
    const runtime = new EmbeddedSqliteGraphRuntime({
      dbPath: graphsPath,
      config: {
        ownerId: projectId,
        embedding: { modelName: 'test-embed', recipeId: 'embed-v1', dimension: 4 },
      },
      embed: async ({ texts }) => texts.map(() => [1, 0, 0, 0]),
    });
    try {
      await runtime.start();
      await runtime.execute(
        { method: 'build', binding: activePayload.binding, projection: activePayload.projection },
        undefined,
        { graphNameOverride: 'sdk_nwm_active_001' },
      );
      await runtime.execute(
        { method: 'build', binding: activePayload.binding, projection: activePayload.projection },
        undefined,
        { graphNameOverride: 'sdk_nwm_dead_002' },
      );
      await runtime.execute(
        { method: 'build', binding: activePayload.binding, projection: activePayload.projection },
        undefined,
        { graphNameOverride: 'sdk_nwm_dead_003' },
      );

      const pruned = pruneTerminalSdkNwmGenerations(metaDb, projectId, 3);
      // 150 dead - 3 kept latest - 1 leased (dead-gen-001) = 146 pruned
      expect(pruned.prunedIds).toHaveLength(146);
      expect(pruned.prunedIds).not.toContain('active-gen');
      expect(pruned.prunedIds).not.toContain('building-gen');
      expect(pruned.prunedIds).not.toContain('dropping-gen');
      expect(pruned.prunedIds).not.toContain('dead-gen-001');
      expect(pruned.prunedIds).not.toContain('dead-gen-150');
      expect(pruned.prunedIds).not.toContain('dead-gen-149');
      expect(pruned.prunedIds).not.toContain('dead-gen-148');
      expect(pruned.prunedGraphNames).toContain('sdk_nwm_dead_002');
      expect(pruned.prunedGraphNames).toContain('sdk_nwm_dead_003');
      expect(pruned.prunedGraphNames).not.toContain('sdk_nwm_active_001');

      const remainingDeps = (
        metaDb.prepare('SELECT COUNT(*) AS c FROM closure_sdk_nwm_dependency').get() as {
          c: number;
        }
      ).c;
      expect(remainingDeps).toBe(4); // 3 latest kept + 1 leased

      const runtimeDropped = await runtime.pruneGraphs(['sdk_nwm_dead_002']);
      expect(runtimeDropped).toEqual(['sdk_nwm_dead_002']);
    } finally {
      await runtime.close();
    }

    const fileDropped = await pruneSdkNwmGraphsInSqliteFile(graphsPath, [
      'sdk_nwm_dead_003',
      'sdk_nwm_nonexistent_999',
    ]);
    expect(fileDropped).toEqual(['sdk_nwm_dead_003']);

    // Verify active graph still intact in graphs.sqlite and dead graphs + chunks_fts are gone.
    const checkDb = new Database(graphsPath, { readonly: true });
    try {
      const metas = checkDb.prepare('SELECT graph_name FROM graph_meta').all() as Array<{
        graph_name: string;
      }>;
      expect(metas.map((r) => r.graph_name)).toEqual(['sdk_nwm_active_001']);
      const ftsRows = checkDb.prepare('SELECT graph_name FROM chunks_fts').all() as Array<{
        graph_name: string;
      }>;
      expect(ftsRows.every((r) => r.graph_name === 'sdk_nwm_active_001')).toBe(true);
    } finally {
      checkDb.close();
    }

    // Double-check acquireSdkNwmLease still works on the surviving active generation.
    acquireSdkNwmLease(metaDb, 'active-gen', 'lease-active', 'owner-2', 7000, () => undefined);
    metaDb.close();
  });
});
