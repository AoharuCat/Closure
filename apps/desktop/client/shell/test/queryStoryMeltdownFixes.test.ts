import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  type SdkNwmCommand,
  type SdkNwmOperationResult,
  type SourceQualification,
  type DerivedQualification,
} from '@closure/shared-contracts';
import { SdkNwmConfiguration } from '@closure/storage-engine/graphRag/configuration';
import { OPERATION_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { SdkNwmApplication } from '../main/graphRag/application';
import { SdkNwmGenerations, isCompatibleSupersetBasisContext } from '../main/graphRag/generation';
import { raceWithBoundedQueryTimeout } from '../main/db/vectorQueryTimeoutHelper';
import {
  readCachedHistoryOperationBinding,
  readSqliteMutationStamp,
} from '../main/runtime/piDurable/dialogueHost/readSelectors/historyBindingCache';
import type { ExactOperationBinding } from '../main/runtime/piDurable/dialogueHost/readSelectors/operationBindingSelectors';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () =>
    `${process.env.TEMP ?? process.env.TMP ?? '/tmp'}/query-story-meltdown-${globalThis.crypto.randomUUID()}`,
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const value = { ...actual, homedir: () => TEST_HOME };
  return { ...value, default: value };
});

vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveModel: () => {
    throw new Error('no model allowed');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  materializeChapterSummaryCore,
  waitForSummaryIndexQueue,
} from '../main/db/worldStateMaterialize';
import { publishWorldGeneration } from '../main/db/worldStateRepository';
import { observeSourceLive, qualifyDerived } from '../main/fs/sourceObserver';
import { tryQueryThreeWayProjectRetrieval } from '../main/graphRag/threeWayProductionBridge';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmBestEffort(dir);
  }
});

afterAll(() => {
  try {
    closeDb();
  } catch (err) {
    void err;
  }
  rmBestEffort(TEST_HOME);
});

const hashJson = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const ALL_AXES: Parameters<typeof publishWorldGeneration>[3] = {
  physical: { outcome: 'succeeded', patchCount: 1 },
  cognitive: { outcome: 'succeeded', patchCount: 0 },
  emotional: { outcome: 'succeeded', patchCount: 0 },
  relational: { outcome: 'succeeded', patchCount: 0 },
  factional: { outcome: 'succeeded', patchCount: 0 },
};

describe('query_story meltdown prevention regressions', () => {
  it('suppresses read-only publish() storms on repeated retrieve/read/inspect while still publishing state transitions and build/drop', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sdk-nwm-pub-'));
    tempDirs.push(root);
    const store = new SdkNwmConfiguration(path.join(root, 'settings.json'));
    const model = {
      provider: {
        descriptor: { model: 'EmbeddingGemma 2', recipeId: 'recipe-1', dimension: 4 },
        embed: vi.fn(),
      },
      selectionRevision: 'sel-1',
      assertCurrent: vi.fn(),
    } as never;

    let runtimeExecute!: (cmd: SdkNwmCommand, auth: never) => Promise<SdkNwmOperationResult>;
    const app = new SdkNwmApplication({
      configuration: store,
      graphsDbPath: path.join(root, 'graphs.sqlite'),
      publishedEmbeddingOwner: () => model,
      assertProject: () => undefined,
      createRuntime: () => ({
        status: { state: 'ready', sdkVersion: 'embedded-sqlite-v1', vecAccelerated: false },
        start: vi.fn(async () => undefined),
        execute: vi.fn(async (cmd: SdkNwmCommand) => ({
          binding: cmd.binding,
          graphName: 'sdk_nwm_test',
          chunks: [],
          data: {},
        })),
        close: vi.fn(async () => undefined),
      }),
      createGenerations: ({ runtime }) => {
        runtimeExecute = runtime.execute as never;
        return { close: vi.fn(async () => undefined) } as never;
      },
      onStatusError: vi.fn(),
    });

    const publishes: number[] = [];
    app.subscribe(() => publishes.push(Date.now()));
    const binding = {
      projectId: 'p1',
      viewId: 'view-1',
      generationId: 'g1',
      sourceSetSha256: 'c'.repeat(64),
      extractionRecipeId: 'ex-1',
      embeddingRecipeId: 'recipe-1',
    };
    const auth = {
      signal: new AbortController().signal,
      revalidate: async () => undefined,
      assertCurrent: () => undefined,
      callback: async () => ({ kind: 'embed', recipeId: 'recipe-1', vectors: [] }),
    } as never;

    await app.withProject('p1', async () => {
      const afterReadyCount = publishes.length;
      // First read transitions connected false -> true -> publishes once.
      await runtimeExecute({ method: 'retrieve', binding, query: 'q1', topK: 5 }, auth);
      expect(publishes.length).toBe(afterReadyCount + 1);

      // Subsequent read-only commands MUST NOT publish!
      await runtimeExecute({ method: 'retrieve', binding, query: 'q2', topK: 5 }, auth);
      await runtimeExecute(
        { method: 'read', binding, template: 'neighbors', ids: ['chunk-1'], limit: 10 },
        auth,
      );
      await runtimeExecute({ method: 'inspect', binding }, auth);
      expect(publishes.length).toBe(afterReadyCount + 1);

      // Mutating commands (build/drop) still publish.
      await runtimeExecute({ method: 'drop', binding }, auth);
      expect(publishes.length).toBe(afterReadyCount + 2);
    });
    await app.close();
  });

  it('accepts whole-book author superset target {} for chapter-bounded { episodeId } while rejecting character POV and mismatched workId', () => {
    const episodes = [
      { id: 'ep-1', index: 1 },
      { id: 'ep-2', index: 2 },
      { id: 'ep-3', index: 3 },
    ];
    const chapters = [
      { id: 'ch-1', sort_order: 0 },
      { id: 'ch-2', sort_order: 1 },
      { id: 'ch-3', sort_order: 2 },
    ];
    const wholeBook = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
      projectPath: 'C:/tmp/book',
      workId: 'work-abc',
      sessionId: 's-1',
      originalRequestId: 'r-1',
      targetEpisodeId: 'ep-2',
      episodeOutlines: episodes,
      novelChapters: chapters,
      characterCardIds: ['char-1'],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'plan' },
      hash: hashJson,
    });
    const chapterBounded = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
      projectPath: 'C:/tmp/book',
      workId: 'work-abc',
      sessionId: 's-2',
      originalRequestId: 'r-2',
      targetEpisodeId: 'ep-2',
      episodeOutlines: episodes,
      novelChapters: chapters,
      characterCardIds: ['char-1'],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'ch2' },
      hash: hashJson,
    });
    if (!wholeBook.ok) throw new Error(`wholeBook failed: ${wholeBook.reason}`);
    if (!chapterBounded.ok) throw new Error(`chapterBounded failed: ${chapterBounded.reason}`);

    const archivedSupersetBase = {
      projectPath: wholeBook.context.projectPath,
      workId: wholeBook.context.workId,
      target: wholeBook.context.target,
      presentationOrder: wholeBook.context.presentationOrder,
      h: wholeBook.context.h,
      t: wholeBook.context.t,
      pov: wholeBook.context.pov,
    };
    const publicSuperset = {
      ...archivedSupersetBase,
      ratingTrack: 'dual_track_public' as const,
      allowAdult: false,
    };
    const adultSuperset = {
      ...archivedSupersetBase,
      ratingTrack: 'dual_track_adult' as const,
      allowAdult: true,
    };
    const charPovContext = {
      ...chapterBounded.context,
      pov: { kind: 'character' as const, subjectId: 'sub-1' },
    };
    // Public query accepts explicit public superset, rejects adult superset & missing/legacy track metadata.
    expect(isCompatibleSupersetBasisContext(publicSuperset, chapterBounded.context, false)).toBe(
      true,
    );
    expect(isCompatibleSupersetBasisContext(adultSuperset, chapterBounded.context, false)).toBe(
      false,
    );
    expect(
      isCompatibleSupersetBasisContext(archivedSupersetBase, chapterBounded.context, false),
    ).toBe(false);
    // Adult query accepts explicit adult superset, rejects public superset & missing/legacy metadata.
    expect(isCompatibleSupersetBasisContext(adultSuperset, chapterBounded.context, true)).toBe(
      true,
    );
    expect(isCompatibleSupersetBasisContext(publicSuperset, chapterBounded.context, true)).toBe(
      false,
    );
    expect(
      isCompatibleSupersetBasisContext(archivedSupersetBase, chapterBounded.context, true),
    ).toBe(false);
    // Contradictory ratingTrack vs allowAdult, character POV, and mismatched workId all fail closed.
    expect(
      isCompatibleSupersetBasisContext(
        { ...archivedSupersetBase, ratingTrack: 'adult_only', allowAdult: false },
        chapterBounded.context,
        false,
      ),
    ).toBe(false);
    expect(isCompatibleSupersetBasisContext(publicSuperset, charPovContext, false)).toBe(false);
    expect(
      isCompatibleSupersetBasisContext(
        { ...publicSuperset, workId: 'other-work' },
        chapterBounded.context,
        false,
      ),
    ).toBe(false);
  });

  it('reuses preparedCapture in acquireCompatibleSuperset without running prepareSdkNwmIndexView a second time', async () => {
    const metaDb = new Database(':memory:');
    try {
      const { initSdkNwmGenerationSchema } = await import(
        '@closure/storage-engine/graphRag/generationRepository'
      );
      initSdkNwmGenerationSchema(metaDb);
      const gens = new SdkNwmGenerations({
        db: metaDb,
        runtime: { execute: vi.fn() },
        leaseOwnerId: 'owner-superset-1',
        projectId: 'proj-superset-1',
      });
      const prepareEntries = vi.fn(async () => undefined);
      const fakeScope = {
        projectId: 'proj-superset-1',
        context: {
          projectPath: 'C:/tmp/book',
          workId: 'work-1',
          target: { episodeId: 'ep-1' },
          h: { kind: 'chapter-bounded', targetOrdinal: 0 },
          t: { kind: 'unknown' },
          pov: { kind: 'author' },
          presentationOrder: { orderedEpisodeIds: ['ep-1'], witnessSha256: 'a'.repeat(64) },
          contextSha256: 'b'.repeat(64),
        },
        proofs: new Map(),
        chapters: new Map(),
        coveredEntries: new Map(),
        prepareEntries,
        revalidate: vi.fn(async () => undefined),
        assertSourcesCurrent: vi.fn(),
        host: { abort: new AbortController().signal },
      } as never;
      const preparedCapture = {
        projectId: 'proj-superset-1',
        workId: 'work-1',
        branchId: 'branch-1',
        scopeKey: 'a'.repeat(64),
        sourceSetSha256: 'b'.repeat(64),
        basis: {},
        sources: [],
        chunks: [],
        gaps: [],
        assertCurrent: vi.fn(),
      };
      const res = await gens.acquireCompatibleSuperset({
        scope: fakeScope,
        branchId: 'branch-1',
        recipes: { extraction: 'ex-1', embedding: 'em-1' },
        preparedCapture,
      });
      expect(res.state).toBe('index-required');
      if (res.state === 'index-required') {
        expect(res.capture).toBe(preparedCapture);
      }
      // Because preparedCapture was reused, prepareSdkNwmIndexView (which calls prepareEntries) NEVER ran!
      expect(prepareEntries).toHaveBeenCalledTimes(0);
    } finally {
      metaDb.close();
    }
  });

  it('propagates AbortSignal in tryQueryThreeWayProjectRetrieval and aborts raceWithBoundedQueryTimeout immediately on caller abort', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error('caller-cancelled-three-way'));
    await expect(
      tryQueryThreeWayProjectRetrieval({
        projectDir: TEST_HOME,
        projectId: 'p-abort',
        query: '沈砚',
        chapterOrder: ['ch-1'],
        chapterTimeHorizon: 0,
        targetTrack: 'all_ages',
        signal: preAborted.signal,
      }),
    ).rejects.toThrow('caller-cancelled-three-way');

    const ctrl = new AbortController();
    let childSignalAborted = false;
    const started = Date.now();
    const pending = raceWithBoundedQueryTimeout(
      (sig) =>
        new Promise<string>(() => {
          sig.addEventListener('abort', () => {
            childSignalAborted = true;
          });
        }),
      { timeoutMs: 30_000, callerSignal: ctrl.signal, reason: 'should-not-timeout' },
    );
    setTimeout(() => ctrl.abort(new Error('fast-caller-abort')), 15);
    await expect(pending).rejects.toThrow('fast-caller-abort');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(childSignalAborted).toBe(true);
  });

  it('memoizes qualifyDerived pass-locally across chained chapter summaries in O(N) instead of O(N^2) while failing closed on edits', async () => {
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    getDb();
    const bookRoot = path.join(TEST_HOME, `memo-book-${globalThis.crypto.randomUUID()}`);
    mkdirSync(path.join(bookRoot, 'chapters'), { recursive: true });
    const count = 6;
    const doc = createEmptyProjectDocument('MemoBook', 'novel');
    Object.assign(doc, {
      episode_outlines: Array.from({ length: count }, (_, idx) => ({
        id: `ep-${idx + 1}`,
        index: idx + 1,
        title: `第${idx + 1}章`,
      })),
      novel: {
        chapters: Array.from({ length: count }, (_, idx) => ({
          id: `ch-${idx + 1}`,
          title: `第${idx + 1}章`,
          sort_order: idx,
          sections: [
            { id: `sec-${idx + 1}`, sort_order: 0, content_file: `chapters/ch-${idx + 1}.md` },
          ],
        })),
      },
    });
    saveProject(bookRoot, doc);
    ensureProject({ name: 'MemoBook', type: 'novel', path: bookRoot, localFingerprint: bookRoot });
    const projectId = getProject(path.resolve(bookRoot))!.projectId;
    const work = { namespace: 'project' as const, registryId: projectId, workId: doc.meta.id };

    const wgRefs: Array<{
      work: typeof work;
      domain: 'world-generation';
      sourceId: string;
      clock: 'source-generation';
      revision: string;
      locator: { kind: 'world-generation'; key: string };
    }> = [];
    for (let i = 1; i <= count; i += 1) {
      const epId = `ep-${i}`;
      writeFileSync(
        path.join(bookRoot, 'chapters', `ch-${i}.md`),
        `# 第${i}章\n\n沈砚检查第${i}层。`,
        'utf-8',
      );
      const chObs = observeSourceLive(bookRoot, {
        work,
        domain: 'chapter-file',
        sourceId: `ch-${i}`,
      });
      expect(chObs.ok).toBe(true);
      if (!chObs.ok) return;
      const published = publishWorldGeneration(
        projectId,
        epId,
        [
          {
            slice: { id: `${epId}:${i * 10}`, storyTime: i * 10, title: `t${i}`, episodeId: epId },
            patches: [
              { subjectId: 'char:sy', path: '/floor', op: 'replace', value: i, axis: 'physical' },
            ],
            subjects: [
              { id: 'char:sy', type: 'character', name: '沈砚', firstSeenStoryTime: i * 10 },
            ],
          },
        ],
        ALL_AXES,
        { basis: { sourceRefs: [chObs.observation.ref, ...wgRefs] } },
      );
      const wgRef = {
        work,
        domain: 'world-generation' as const,
        sourceId: epId,
        clock: 'source-generation' as const,
        revision: `${published.generation}:published`,
        locator: { kind: 'world-generation' as const, key: `${epId}#${published.generation}` },
      };
      wgRefs.push(wgRef);
      await materializeChapterSummaryCore(projectId, bookRoot, epId, { resolveModel: () => null });
      await waitForSummaryIndexQueue();
      getDb()
        .prepare(
          'UPDATE closure_chapter_summary SET basis_json = ? WHERE project_id = ? AND episode_id = ?',
        )
        .run(JSON.stringify({ sourceRefs: [...wgRefs] }), projectId, epId);
    }

    const db = getDb();
    const prepareSpy = vi.spyOn(db, 'prepare');
    const memo = new Map<string, SourceQualification>();
    const derivedMemo = new Map<string, DerivedQualification>();
    for (let i = 1; i <= count; i += 1) {
      const res = await qualifyDerived({
        projectPath: bookRoot,
        product: { work, domain: 'chapter-summary', sourceId: `ep-${i}` },
        memo,
        derivedMemo,
      });
      expect(res.status).toBe('current');
    }
    const worldGenQueriesWithMemo = prepareSpy.mock.calls.filter(([sql]) =>
      String(sql).includes('SELECT generation, status, basis_json FROM closure_world_generation'),
    ).length;
    prepareSpy.mockRestore();

    // O(N): each of the 6 world-generation rows is queried ONCE across all 6 chained summaries.
    expect(worldGenQueriesWithMemo).toBe(count);

    // Next fresh pass MUST fail closed immediately after editing ch-1.md!
    writeFileSync(path.join(bookRoot, 'chapters', 'ch-1.md'), '# 第1章\n\n内容已被修改。', 'utf-8');
    const freshAfterEdit = await qualifyDerived({
      projectPath: bookRoot,
      product: { work, domain: 'chapter-summary', sourceId: 'ep-6' },
      memo: new Map(),
      derivedMemo: new Map(),
    });
    expect(freshAfterEdit.status).toBe('stale');
  });

  it('caches pure reads across clean writable BEGIN IMMEDIATE transactions and invalidates immediately on local SQLite write', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'writable-stamp-'));
    tempDirs.push(dir);
    const db = new Database(path.join(dir, 'pi.sqlite'));
    try {
      db.pragma('journal_mode = WAL');
      db.exec(`
        CREATE TABLE closure_pi_session_map (project_path TEXT, map_kind TEXT, business_id TEXT, conversation_id TEXT);
        CREATE TABLE closure_pi_bindings (conversation_id TEXT, request_id TEXT, binding_json TEXT);
        CREATE TABLE closure_pi_authority (scope TEXT, scope_id TEXT, actor TEXT, project_path TEXT, revisions_json TEXT, permissions_json TEXT);
        CREATE TABLE submissions (conversation_id INTEGER, request_id TEXT, status TEXT, record TEXT);
      `);
      db.prepare('INSERT INTO closure_pi_session_map VALUES (?, ?, ?, ?)').run(
        dir,
        'session',
        's-w1',
        '101',
      );
      db.prepare('INSERT INTO closure_pi_bindings VALUES (?, ?, ?)').run(
        '101',
        'r-w1',
        JSON.stringify({
          authority: {
            revisions: { [OPERATION_REVISION]: JSON.stringify({ rootKind: 'session' }) },
          },
        }),
      );
      db.prepare('INSERT INTO closure_pi_authority VALUES (?, ?, ?, ?, ?, ?)').run(
        'conversation',
        '101',
        'desktop-main',
        dir,
        '{"a":"1"}',
        '["v1"]',
      );
      db.prepare('INSERT INTO submissions VALUES (?, ?, ?, ?)').run(
        101,
        'r-w1',
        'done',
        '{"type":"input"}',
      );

      const tx = {
        db,
        getSync: <T = unknown>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).get(...p) as T | undefined,
        allSync: <T = unknown>(sql: string, ...p: unknown[]) => db.prepare(sql).all(...p) as T[],
      } as never;
      const ref = { projectPath: dir, sessionId: 's-w1', originalRequestId: 'r-w1' };
      const compute = vi.fn((): ExactOperationBinding => {
        const row = db
          .prepare("SELECT permissions_json FROM closure_pi_authority WHERE scope_id = '101'")
          .get() as { permissions_json: string };
        return {
          snapshot: { rootKind: 'session' } as never,
          block: { maxTokens: 100 } as never,
          rawBlock: { maxTokens: 100 } as never,
          conversationId: `101:${row.permissions_json}`,
          revisions: { a: '1' },
          lineage: [ref],
        };
      });

      // Tx1 (clean BEGIN IMMEDIATE after writes): schedules microtask committed-stamp probe.
      db.exec('BEGIN IMMEDIATE');
      const s1 = readSqliteMutationStamp(tx);
      expect(s1).toBeNull();
      readCachedHistoryOperationBinding(tx, dir, 'desktop-main', ref, compute, s1);
      db.exec('COMMIT');
      await Promise.resolve(); // Let microtask observe committed stamp when inTransaction === false.

      // Tx2 & Tx3 (clean BEGIN IMMEDIATE): stamp matches committed stamp -> caches & hits in O(1)!
      db.exec('BEGIN IMMEDIATE');
      const s2 = readSqliteMutationStamp(tx);
      expect(s2).not.toBeNull();
      const r2 = readCachedHistoryOperationBinding(tx, dir, 'desktop-main', ref, compute, s2);
      expect(r2.binding.conversationId).toBe('101:["v1"]');
      db.exec('COMMIT');

      db.exec('BEGIN IMMEDIATE');
      const s3 = readSqliteMutationStamp(tx);
      expect(s3?.stamp).toBe(s2?.stamp);
      const r3 = readCachedHistoryOperationBinding(tx, dir, 'desktop-main', ref, compute, s3);
      expect(r3.binding.conversationId).toBe('101:["v1"]');
      db.exec('COMMIT');
      expect(compute).toHaveBeenCalledTimes(2); // Tx1 + Tx2 prime; Tx3 was an O(1) stamp hit!

      // Local UPDATE immediately invalidates stamp & cache.
      db.prepare(
        "UPDATE closure_pi_authority SET permissions_json = '[\"v2\"]' WHERE scope_id = '101'",
      ).run();
      const s4 = readSqliteMutationStamp(tx);
      expect(s4?.stamp).not.toBe(s3?.stamp);
      const r4 = readCachedHistoryOperationBinding(tx, dir, 'desktop-main', ref, compute, s4);
      expect(r4.binding.conversationId).toBe('101:["v2"]');
      expect(compute).toHaveBeenCalledTimes(3);
    } finally {
      db.close();
    }
  });
});
