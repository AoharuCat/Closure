import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  queryMentionLedger,
  upsertEpisodeMentions,
} from '@closure/storage-engine/db/mentionLedgerRepository';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  createNativeChapterCheckpointStore,
  type ChapterCheckpointQualification,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpoint';
import { ArtifactStore } from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import * as vectorIntegration from '../main/db/vectorIntegration';
import {
  closeVectorIntegration,
  installVectorIntegration,
  setVectorIntegrationColdStartHook,
  vectorIntegrationAvailable,
} from '../main/db/vectorIntegration';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import {
  searchCraftDenseWithColdStartBudget,
  vectorIntegrationEmbeddingWarm,
} from '../main/db/craftDenseBudget';
import { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { createShellReExtractChapterHostBridge } from '../main/ipc/reExtractHostBridge';

const tempDirs: string[] = [];
const adapters: BetterSqliteAdapter[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  allowPath(dir);
  return dir;
}

afterEach(async () => {
  setVectorIntegrationColdStartHook(undefined);
  if (vectorIntegrationAvailable()) {
    await closeVectorIntegration();
  }
  vi.restoreAllMocks();
  while (adapters.length > 0) {
    await adapters.pop()!.close();
  }
  closeDb();
  for (const dir of tempDirs.splice(0)) {
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort Windows temp cleanup.
    }
  }
});

describe('query_craft cold-start lexical fallback', () => {
  it('returns FTS5/CJK craft hits within budget when local embedding cold-start stalls', async () => {
    const dbDir = makeTempDir('craft-cold-start-');
    vi.spyOn(os, 'homedir').mockReturnValue(dbDir);
    const db = getDb();
    db.prepare(
      `INSERT INTO closure_craft_entry(
        craft_id, craft_type, source_kind, name, body_text, tags, rating_scope, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'mat:cold-start-demo.ch0#c0',
      'pacing',
      'material_chunk',
      '冷启动词法降级锚点',
      '长篇悬疑节奏需要通过信息差和冷启动词法降级锚点推进场景张力。',
      JSON.stringify(['悬疑', '节奏']),
      'general',
      Date.now(),
    );

    // Simulate a stalled 15s ONNX utility process cold-start.
    setVectorIntegrationColdStartHook(
      () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 15_000)),
    );

    const budgetStart = Date.now();
    const denseRes = await searchCraftDenseWithColdStartBudget({
      query: '冷启动词法降级锚点',
      ids: ['mat:cold-start-demo.ch0#c0'],
      limit: 5,
      localOnly: false,
      session: new RetrievalQuerySession(),
      captureArchiveSelection: false,
      coldStartBudgetMs: 60,
    });
    expect(Date.now() - budgetStart).toBeLessThan(1_500);
    expect(denseRes.coldStartDegraded).toBe(true);
    expect(denseRes.dense).toEqual([]);

    const started = Date.now();
    const hits = await searchCraft('潜台词 悬疑节奏', {
      k: 5,
      coldStartDenseBudgetMs: 60,
    });
    const elapsedMs = Date.now() - started;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(hits.length).toBeGreaterThan(0);
  });

  it('enforces cold-start budget when host.accepting is true but local runtime is unloaded/cold', async () => {
    const dir = makeTempDir('craft-cold-host-');
    let observedRuntime: string | null = null;
    installVectorIntegration({
      directory: dir,
      selectionRevision: 'rev-cold-1',
      assertCurrent: () => {},
      unload: async () => {},
      resources: {
        runPhysical: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
        seal: () => {},
        drain: async () => {},
      } as never,
      provider: {
        get descriptor() {
          return {
            recipeId: 'local-test-recipe',
            mode: 'local' as const,
            model: 'local-test',
            revision: '1',
            dimension: 3,
            metric: 'cosine' as const,
            normalized: true,
            maxChars: 512,
            observedRuntime,
          } as never;
        },
        embed: async () => new Promise(() => {}),
      },
    });

    expect(vectorIntegrationAvailable()).toBe(true);
    expect(vectorIntegrationEmbeddingWarm()).toBe(false);

    // Simulate a stalled local ONNX search (host is accepting:true, runtime is cold).
    vi.spyOn(vectorIntegration, 'searchWriterVectors').mockImplementation(
      () =>
        new Promise<Array<{ entryId: string; vectorKind: string; distance: number }>>((resolve) =>
          setTimeout(() => resolve([]), 15_000),
        ),
    );

    const started = Date.now();
    const res = await searchCraftDenseWithColdStartBudget({
      query: '测试冷启动宿主',
      ids: ['mat:cold-host.ch0#c0'],
      limit: 5,
      localOnly: false,
      session: new RetrievalQuerySession(),
      captureArchiveSelection: false,
      coldStartBudgetMs: 60,
    });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(res.coldStartDegraded).toBe(true);
    expect(res.dense).toEqual([]);

    // Even if runtime build is reported non-null, before any successful embed it remains cold.
    observedRuntime = 'onnx-runtime-ready';
    expect(vectorIntegrationEmbeddingWarm()).toBe(false);
  });
});

describe('LocalEmbeddingArtifactStore concurrent inspect + getVerifiedDirectory', () => {
  it('does not throw TypeError if inspect() clears verified state while assertUnchanged() is awaiting', async () => {
    const root = makeTempDir('artifact-concurrent-');
    const pkgRoot = path.join(root, 'pkg');
    const writableRoot = path.join(root, 'writable');
    mkdirSync(pkgRoot, { recursive: true });
    mkdirSync(writableRoot, { recursive: true });
    const dummyFile = path.join(pkgRoot, 'weights.bin');
    writeFileSync(dummyFile, 'synthetic-verified-bytes');

    let releaseAssert!: () => void;
    const assertGate = new Promise<void>((resolve) => {
      releaseAssert = resolve;
    });
    let assertCalled = 0;

    const store = new ArtifactStore({
      packageRoot: pkgRoot,
      writableRoot,
      catalog: {
        id: 'test-catalog',
        files: [{ path: 'weights.bin', size: 24, sha256: '0'.repeat(64) }],
        buildUrls: () => ['https://huggingface.co/test/weights.bin'],
        verifyRoot: async (dir) => ({
          directory: dir,
          async assertUnchanged() {
            assertCalled += 1;
            await assertGate;
          },
        }),
      },
    });

    await store.verify();
    const pendingDir = store.getVerifiedDirectory();
    // Concurrent inspect resets this.verified = undefined while assertUnchanged() is in flight.
    await store.inspect();
    releaseAssert();

    const verifiedDir = await pendingDir;
    expect(verifiedDir).toBe(pkgRoot);
    expect(assertCalled).toBe(1);
  });
});

describe('NativeChapterCheckpointStore abort/resume & terminal consistency', () => {
  function buildSnap(
    projectPath: string,
    parentSessionId: string,
    operation: PiNativeOperationRef,
    overrides: Partial<Record<string, unknown>> = {},
  ) {
    return {
      runId: 'run-abort-state',
      projectPath,
      status: 'running',
      currentNodeId: 'draft-writer-agent',
      completedNodes: ['brief-compiler-node', 'brief-reviewer-agent'],
      pendingNodes: ['draft-writer-agent'],
      artifacts: {
        native_chapter_operation: {
          source: 'chapter-chain',
          invocationKey: `chapter:${parentSessionId}`,
          attempt: 1,
          local: true,
          operation,
        },
        native_chain_execution: {
          version: 1,
          projectPath,
          parentSessionId,
          executionKey: `chapter:${parentSessionId}`,
          nodes: {
            'brief-compiler-node': { attempt: 1, completed: true },
            'brief-reviewer-agent': { attempt: 1, completed: true },
          },
          loops: {},
        },
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      ...overrides,
    };
  }

  it('keeps pointer paused on resumable non-cancelled abort and clears resumable=false on terminal capturedCancellation', () => {
    const projectPath = makeTempDir('checkpoint-abort-');
    const adapter = BetterSqliteAdapter.open(':memory:');
    adapters.push(adapter);
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1000));

    let capturedCancellationFlag: true | undefined;
    let cancelledFlag = false;
    const operation: PiNativeOperationRef = {
      projectPath,
      sessionId: 'op-sess',
      originalRequestId: 'req-1',
    };
    const store = createNativeChapterCheckpointStore({
      projectPath,
      now: () => 2000,
      qualify: (_tx, _op, _cancelling, parentSessionId): ChapterCheckpointQualification => ({
        bindingHash: 'bind-hash',
        actor: 'author',
        invocationKey: `chapter:${parentSessionId}`,
        cancelled: cancelledFlag,
        ...(capturedCancellationFlag ? { capturedCancellation: capturedCancellationFlag } : {}),
      }),
    });

    // Case 1: Passive/resumable abort from running -> pointer stays 'paused' and is readable/consumable.
    const runRef = adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-passive',
        operation,
        snapshot: buildSnap(projectPath, 'sess-passive', operation, { status: 'running' }),
      }),
    );
    const abortRef = adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-passive',
        operation,
        previous: runRef,
        snapshot: buildSnap(projectPath, 'sess-passive', operation, {
          status: 'aborted',
          resumable: true,
        }),
      }),
    );
    const passivePtr = adapter.transactionSync((tx) =>
      tx.getSync<{ status: string }>(
        'SELECT status FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
        projectPath,
        'sess-passive',
      ),
    );
    expect(passivePtr?.status).toBe('paused');
    const readBack = adapter.transactionSync((tx) =>
      store.read(tx, { projectPath, parentSessionId: 'sess-passive' }),
    );
    expect(readBack?.ref).toEqual(abortRef);
    const claim = adapter.transactionSync((tx) => store.consume(tx, abortRef));
    expect(claim.kind).toBe('native-chapter-checkpoint-claim');

    // Case 2: Genuine parent Stop (capturedCancellation=true) -> pointer='terminal' and snapshot.resumable=false.
    const runRef2 = adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-stop',
        operation,
        snapshot: buildSnap(projectPath, 'sess-stop', operation, { status: 'running' }),
      }),
    );
    capturedCancellationFlag = true;
    adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-stop',
        operation,
        previous: runRef2,
        snapshot: buildSnap(projectPath, 'sess-stop', operation, {
          status: 'aborted',
          resumable: true,
        }),
      }),
    );
    const stopPtr = adapter.transactionSync((tx) =>
      tx.getSync<{ status: string; snapshot_hash: string }>(
        'SELECT status, snapshot_hash FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
        projectPath,
        'sess-stop',
      ),
    );
    expect(stopPtr?.status).toBe('terminal');
    const stopSnap = adapter.transactionSync((tx) =>
      store.read(tx, { projectPath, parentSessionId: 'sess-stop', forCancellation: true }),
    );
    expect((stopSnap?.snapshot as Record<string, unknown>).resumable).toBe(false);

    // Case 3: qualified.cancelled=true without capturedCancellation -> terminal + resumable=false.
    capturedCancellationFlag = undefined;
    cancelledFlag = false;
    const runRef3 = adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-cancelled',
        operation,
        snapshot: buildSnap(projectPath, 'sess-cancelled', operation, { status: 'running' }),
      }),
    );
    cancelledFlag = true;
    adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-cancelled',
        operation,
        previous: runRef3,
        snapshot: buildSnap(projectPath, 'sess-cancelled', operation, {
          status: 'aborted',
          resumable: true,
        }),
      }),
    );
    const cancelledPtr = adapter.transactionSync((tx) =>
      tx.getSync<{ status: string }>(
        'SELECT status FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
        projectPath,
        'sess-cancelled',
      ),
    );
    expect(cancelledPtr?.status).toBe('terminal');
    const cancelledSnap = adapter.transactionSync((tx) =>
      store.read(tx, { projectPath, parentSessionId: 'sess-cancelled', forCancellation: true }),
    );
    expect((cancelledSnap?.snapshot as Record<string, unknown>).resumable).toBe(false);
  });
});

describe('Shell reExtractHostBridge mention-ledger persistence', () => {
  it('writes real closure_mention rows for an on-disk re-extracted chapter', async () => {
    const dbDir = makeTempDir('reextract-db-');
    const projDir = makeTempDir('reextract-proj-');
    vi.spyOn(os, 'homedir').mockReturnValue(dbDir);
    getDb();
    const projectId = ensureProject({
      localFingerprint: projDir,
      path: projDir,
      name: 'Test Book',
      type: 'novel',
    }).projectId;
    const doc = createEmptyProjectDocument('Test Book') as unknown as Record<string, unknown>;
    doc.asset_cards = [
      { id: 'char-lin', type: 'character', name: '林澈', basics: {} },
      { id: 'char-su', type: 'character', name: '苏岚', basics: {} },
    ];
    doc.episode_outlines = [{ id: 'ep1', index: 1, title: '第一章' }];
    doc.novel = {
      chapters: [{ id: 'ch-001', title: '第一章', sort_order: 0, sections: [] }],
    };
    saveProject(projDir, doc as never);

    const bridge = createShellReExtractChapterHostBridge().forProject(projDir, 'ch-001', 'ep1');
    const res = await bridge.recordReExtractedMentions({
      episodeId: 'ep1',
      draftText: '林澈推开铁门，看见苏岚站在窗边。',
      plannedAssetRefs: ['char-lin'],
    });
    expect(res.ok).toBe(true);
    expect(res.rowCount).toBe(2);
    const rows = queryMentionLedger(projectId);
    expect(rows.map((r) => r.entryId).sort()).toEqual(['char-lin', 'char-su']);
  });

  it('excludes adult-episode mention rows when re-extracting an SFW episode in a mixed project', async () => {
    const dbDir = makeTempDir('reextract-dual-db-');
    const projDir = makeTempDir('reextract-dual-proj-');
    vi.spyOn(os, 'homedir').mockReturnValue(dbDir);
    getDb();
    const projectId = ensureProject({
      localFingerprint: projDir,
      path: projDir,
      name: 'Mixed Track Book',
      type: 'novel',
    }).projectId;
    const doc = createEmptyProjectDocument('Mixed Track Book') as unknown as Record<
      string,
      unknown
    >;
    doc.asset_cards = [
      { id: 'char-lin', type: 'character', name: '林澈', basics: {} },
      { id: 'char-adult', type: 'character', name: '暗影客', basics: {} },
    ];
    doc.episode_outlines = [
      { id: 'ep1', index: 1, title: '主线第一章' },
      { id: 'ep2-adult', index: 2, title: '成人番外' },
    ];
    doc.novel = {
      chapters: [
        { id: 'ch-001', title: '主线第一章', episodeRefs: ['ep1'], sort_order: 0, sections: [] },
        {
          id: 'ch-002',
          title: '成人番外',
          episodeRefs: ['ep2-adult'],
          sort_order: 1,
          sections: [],
        },
      ],
    };
    saveProject(projDir, doc as never);
    mkdirSync(path.join(projDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ version: 1, bookDistributionProfile: 'dual_track_hybrid' }),
    );
    writeFileSync(
      path.join(projDir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        'ch-001': { distributionPolicy: { distributionMode: 'public_platform' } },
        'ch-002': {
          distributionPolicy: {
            distributionMode: 'internal_unlocked',
            canonMemoryPolicy: 'isolated_if_branch',
          },
        },
      }),
    );

    // Seed an adult-episode mention row in the shared project mention ledger.
    upsertEpisodeMentions(
      projectId,
      'ep2-adult',
      [
        {
          entryId: 'char-adult',
          presence: 'present',
          declared: 1,
          presenceShot: 0,
          coarseHit: 1,
          planLinked: 0,
          coarseCount: 1,
          stateChanged: 0,
          source: 'full',
        },
      ],
      [],
    );

    const bridge = createShellReExtractChapterHostBridge().forProject(projDir, 'ch-001', 'ep1');

    // Branch 1: post-write path on SFW episode must preserve SFW rows and exclude adult rows.
    const postWriteRes = await bridge.recordReExtractedMentions({
      episodeId: 'ep1',
      draftText: '林澈推开铁门，沿着长廊前行。',
      plannedAssetRefs: ['char-lin'],
    });
    expect(postWriteRes.ok).toBe(true);
    const postWriteEps = (postWriteRes.rows ?? []).map((r) => r.episodeId);
    expect(postWriteEps).toContain('ep1');
    expect(postWriteEps).not.toContain('ep2-adult');

    // Branch 2: intact native basis_json path on SFW episode must also exclude adult rows.
    upsertEpisodeMentions(
      projectId,
      'ep1',
      [
        {
          entryId: 'char-lin',
          presence: 'present',
          declared: 1,
          presenceShot: 0,
          coarseHit: 1,
          planLinked: 1,
          coarseCount: 1,
          stateChanged: 0,
          source: 'full',
        },
      ],
      [],
      JSON.stringify({ version: 1, source: 'native' }),
    );
    const intactRes = await bridge.recordReExtractedMentions({
      episodeId: 'ep1',
      draftText: '林澈推开铁门，沿着长廊前行。',
    });
    expect(intactRes.ok).toBe(true);
    expect(intactRes.degradedReasons).toContain('native-mention-basis-preserved');
    const intactEps = (intactRes.rows ?? []).map((r) => r.episodeId);
    expect(intactEps).toContain('ep1');
    expect(intactEps).not.toContain('ep2-adult');
  });
});
