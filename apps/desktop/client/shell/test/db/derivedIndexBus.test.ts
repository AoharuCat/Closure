import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeAllDbs, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { DerivedIndexBus, type DerivedIndexTarget } from '../../main/db/derivedIndexBus';
import {
  PROJECT_SQLITE_FILENAME,
  closeProjectSqliteDatabase,
  initProjectDatabaseSchema,
  openProjectSqliteDatabase,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import {
  KNOWN_GLOBAL_SQLITE_TABLES,
  PROJECT_SCOPED_SQLITE_TABLES,
} from '@closure/storage-engine/db/projectScopedTables';
import {
  WORKSPACE_CONSOLIDATION_MARKER,
  WORKSPACE_SQLITE_FILENAME,
  consolidateProjectDerivedDbsToWorkspaceSqlite,
  resolveWorkspaceSqlitePath,
} from '@closure/storage-engine/db/workspaceSqliteConsolidation';
import {
  acquireProjectHindsightDbForRead,
  closeAllHindsightDbs,
  openGlobalHindsightDb,
  openProjectHindsightDb,
} from '@closure/storage-engine/runtime/hindsight/store';
import { initHindsightSchema } from '@closure/storage-engine/runtime/hindsight/schema';
import {
  DeepInquirySqliteStore,
  INQUIRY_DB_USER_VERSION,
  closeAllDeepInquiryStores,
  hasInquiryDbOnDisk,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

const sha256File = (filePath: string): string =>
  createHash('sha256').update(readFileSync(filePath)).digest('hex');

const isFtsShadow = (name: string): boolean => /_(?:data|idx|content|docsize|config)$/i.test(name);

function seedLegacyThreeDbs(projectDir: string): {
  legacyProjectPath: string;
  legacyHindsightPath: string;
  legacyInquiryPath: string;
  inquiryReportPath: string;
} {
  const legacyProjectPath = path.join(projectDir, '.closure', 'project.sqlite');
  const legacyHindsightPath = path.join(projectDir, '.closure', 'hindsight.sqlite');
  const legacyInquiryPath = path.join(projectDir, '.closure', 'inquiry', 'inquiry.sqlite');
  const inquiryReportPath = path.join(projectDir, '.closure', 'inquiry', 'report.md');
  mkdirSync(path.dirname(legacyInquiryPath), { recursive: true });
  writeFileSync(inquiryReportPath, '# 考据报告\n保留的非 DB 产物。\n', 'utf8');

  const projectDb = openManagedSqliteDatabase(legacyProjectPath, { trackForShutdown: false });
  initProjectDatabaseSchema(projectDb);
  projectDb
    .prepare(
      `INSERT INTO chapter_derivation_state (chapter_id, project_id, stale, reason, updated_at_ms)
       VALUES ('ch-001', '00042', 1, 'manual-edit', ?)`,
    )
    .run(Date.now());
  projectDb
    .prepare(
      `INSERT INTO derived_index_chunks (
         chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
         char_start, char_end, normalized_chunk_hash, model_sig, rating_scope, text_content, updated_at_ms
       ) VALUES ('g1:ch-001#c0', '00042', 1, 'chapters/ch-001.md', 'ch-001', 0, 0, 12, 'h1', 'm1', 'general', '钟楼星图密语', ?)`,
    )
    .run(Date.now());
  projectDb.close();

  const hsDb = openManagedSqliteDatabase(legacyHindsightPath, { trackForShutdown: false });
  initHindsightSchema(hsDb, 'project');
  hsDb
    .prepare(
      `INSERT INTO hs_memory_units (
         unit_id, fact_type, source, domain, scope, rating_scope, canonical_key, content,
         status, proof_count, confidence, evidence_ids_json, locked, created_at_ms, updated_at_ms
       ) VALUES ('u-1', 'experience', 'author_explicit', 'prose_style', 'project', 'general', 'short-ending', '作者偏好短句冷冽收尾', 'active', 1, 0.9, '[]', 0, 1, 1)`,
    )
    .run();
  hsDb.close();

  const inqStore = new DeepInquirySqliteStore(projectDir, {
    customDbPath: legacyInquiryPath,
    reconcileOrphansOnOpen: false,
  });
  inqStore.insertRun({
    summary: {
      runId: 'run-legacy-1',
      projectPath: projectDir,
      slug: 'legacy-run',
      mode: 'research',
      title: '旧库考据任务',
      rootQuestion: '核验古钟楼结构',
      genrePreset: 'auto',
      scalePreset: 'standard',
      status: 'completed',
      currentPhase: 'report',
      dualLoopRound: 1,
      activeSistersCount: 0,
      unreadResults: 0,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 120,
      unlimitedCeiling: true,
      leaseHealth: 'healthy',
      artifactDirRelPath: '.closure/inquiry/runs/run-legacy-1',
      createdAtMs: 1000,
      updatedAtMs: 2000,
    },
    config: {
      depth: 2,
      sisterParallel: 2,
      materialDocIds: [],
      budget: { unlimitedCeiling: true },
      roleModels: {},
    },
  });
  inqStore.close();

  return { legacyProjectPath, legacyHindsightPath, legacyInquiryPath, inquiryReportPath };
}

describe.skipIf(!sqliteUsable)(
  'DerivedIndexBus coalescing & unified workspace.sqlite cutover (Wave 2 Part C)',
  () => {
    let tmpRoot: string;
    let projectDir: string;

    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w2c-sqlite-'));
      projectDir = path.join(tmpRoot, 'novel-001');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    });

    afterEach(() => {
      closeAllDeepInquiryStores();
      closeAllHindsightDbs();
      closeAllDbs();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('coalesces rapid FTS5 / sqlite-vec / graph / derived-chunks triggers into one batch on workspace.sqlite', async () => {
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch-001.md'),
        '# 第一章\n\n星图石碑在暴雨夜亮起微光。\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'settings', 'lin.md'),
        '---\nname: 林砚\n---\n主角设定。\n',
        'utf8',
      );

      const coalescedCallbacks: Array<{
        targets: readonly DerivedIndexTarget[];
        coalescedEventCount: number;
      }> = [];
      const embedCalls: string[][] = [];
      let graphRebuilds = 0;

      const bus = new DerivedIndexBus({
        batchWindowMs: 40,
        embedTexts: async ({ texts }) => {
          embedCalls.push([...texts]);
          return texts.map(() => [0.25, 0.5, 0.75, 1.0]);
        },
        rebuildGraph: async () => {
          graphRebuilds += 1;
        },
        onTargetsCoalesced: (info) => {
          coalescedCallbacks.push({
            targets: info.targets,
            coalescedEventCount: info.coalescedEventCount,
          });
        },
      });

      try {
        for (let i = 0; i < 6; i++) {
          bus.publish({
            projectDir,
            projectId: '00042',
            scope: 'chapters',
            targets: ['fts5', 'derived-chunks'],
            chapterIds: ['ch-001'],
            revision: `rev-a-${i}`,
          });
          bus.publish({
            projectDir,
            projectId: '00042',
            scope: 'settings',
            targets: ['fts5', 'sqlite-vec', 'graph'],
            fileRelPaths: ['settings/lin.md'],
            revision: `rev-b-${i}`,
          });
        }

        const snap = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(snap).not.toBeNull();
        expect(snap!.generationId).toBe(1);
        expect(snap!.indexedFileCount).toBe(2);
        expect(existsSync(resolveWorkspaceSqlitePath(projectDir))).toBe(true);
        expect(existsSync(path.join(projectDir, '.closure', 'project.sqlite'))).toBe(false);

        const metrics = bus.getCoalescingMetrics(projectDir);
        expect(metrics.publishedEvents).toBe(12);
        expect(metrics.coalescedEvents).toBe(11);
        expect(metrics.executedBatches).toBe(1);
        expect(metrics.dedupedTargetTriggers).toBeGreaterThanOrEqual(20);
        expect(metrics.pendingEventCount).toBe(0);
        expect(coalescedCallbacks).toHaveLength(1);
        expect(new Set(coalescedCallbacks[0]!.targets)).toEqual(
          new Set(['fts5', 'derived-chunks', 'sqlite-vec', 'graph']),
        );
        expect(embedCalls).toHaveLength(1);
        expect(graphRebuilds).toBe(1);
      } finally {
        await bus.dispose();
      }
    });

    it('skips embedding computation and graph rebuild when batch targets omit sqlite-vec and graph', async () => {
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch-001.md'),
        '# 第一章\n\n纯词法快速保存。\n',
        'utf8',
      );
      const embedSpy = vi.fn(async ({ texts }: { texts: readonly string[] }) =>
        texts.map(() => [1, 0]),
      );
      const graphSpy = vi.fn(async () => {});
      const bus = new DerivedIndexBus({
        batchWindowMs: 20,
        embedTexts: embedSpy,
        rebuildGraph: graphSpy,
      });

      try {
        bus.publish({
          projectDir,
          projectId: '00042',
          scope: 'chapters',
          targets: ['fts5', 'derived-chunks'],
          chapterIds: ['ch-001'],
          revision: 'lex-only-1',
        });
        await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(embedSpy).not.toHaveBeenCalled();
        expect(graphSpy).not.toHaveBeenCalled();
      } finally {
        await bus.dispose();
      }
    });

    it('shares one workspace.sqlite connection across projectDatabase, Hindsight, and DeepInquiry while keeping global author-hindsight separate', () => {
      expect(PROJECT_SQLITE_FILENAME).toBe(WORKSPACE_SQLITE_FILENAME);
      expect(resolveProjectSqlitePath(projectDir)).toBe(resolveWorkspaceSqlitePath(projectDir));

      const projectDb = openProjectSqliteDatabase(projectDir);
      // Before Hindsight/DeepInquiry init, pure-read probes return null/false cleanly.
      expect(acquireProjectHindsightDbForRead(projectDir)).toBeNull();
      expect(hasInquiryDbOnDisk(projectDir)).toBe(false);

      const hsDb = openProjectHindsightDb(projectDir);
      expect(hsDb).toBe(projectDb);

      const inquiryStore = new DeepInquirySqliteStore(projectDir, {
        reconcileOrphansOnOpen: false,
      });
      expect(inquiryStore.dbPath).toBe(resolveWorkspaceSqlitePath(projectDir));
      expect(inquiryStore.getUserVersion()).toBe(INQUIRY_DB_USER_VERSION);
      expect(hasInquiryDbOnDisk(projectDir)).toBe(true);

      // Shared DeepInquiry close() MUST NOT close the underlying shared workspace.sqlite handle.
      inquiryStore.close();
      expect(projectDb.open).toBe(true);
      expect(hsDb.open).toBe(true);

      // Cross-book global author-hindsight.sqlite remains completely independent.
      const globalDbPath = path.join(tmpRoot, 'author-hindsight.sqlite');
      const globalDb = openGlobalHindsightDb(globalDbPath);
      expect(globalDb).not.toBe(projectDb);
      expect(existsSync(globalDbPath)).toBe(true);

      // Custom isolated DeepInquiry path closes its own owned handle cleanly.
      const customPath = path.join(tmpRoot, 'isolated-inquiry.sqlite');
      const customStore = new DeepInquirySqliteStore(projectDir, {
        customDbPath: customPath,
        reconcileOrphansOnOpen: false,
      });
      expect(customStore.isOpen()).toBe(true);
      customStore.close();
      expect(customStore.isOpen()).toBe(false);

      // Single closeProjectSqliteDatabase closes the shared project connection.
      closeProjectSqliteDatabase(projectDir);
      expect(projectDb.open).toBe(false);
      expect(globalDb.open).toBe(true);
    });

    it('consolidates legacy project + hindsight + inquiry DBs with SHA-256 backup, row-count + integrity_check + user_version=22, retires legacy DBs, and preserves non-DB inquiry artifacts', async () => {
      const { legacyProjectPath, legacyHindsightPath, legacyInquiryPath, inquiryReportPath } =
        seedLegacyThreeDbs(projectDir);
      const origProjectSha = sha256File(legacyProjectPath);
      const origHindsightSha = sha256File(legacyHindsightPath);
      const origInquirySha = sha256File(legacyInquiryPath);

      // Dry-run is 100% pure-read (zero workspace.sqlite or backup creation)
      const dryRes = await consolidateProjectDerivedDbsToWorkspaceSqlite(projectDir, {
        projectId: '00042',
        dryRun: true,
      });
      expect(dryRes.status).toBe('dry-run');
      expect(dryRes.sources.map((s) => s.kind)).toEqual(['project', 'hindsight', 'inquiry']);
      expect(existsSync(resolveWorkspaceSqlitePath(projectDir))).toBe(false);

      // Real consolidation under lock with retireLegacyAfterVerify: true
      let lockUsed = false;
      const res1 = await consolidateProjectDerivedDbsToWorkspaceSqlite(projectDir, {
        projectId: '00042',
        nowMs: () => 1_733_400_000_000,
        retireLegacyAfterVerify: true,
        runWithProjectLock: async (_dir, fn) => {
          lockUsed = true;
          return fn();
        },
      });
      expect(lockUsed).toBe(true);
      expect(res1.status).toBe('consolidated');
      expect(res1.backupDir).toBeDefined();
      expect(sha256File(path.join(res1.backupDir!, 'project.sqlite'))).toBe(origProjectSha);
      expect(sha256File(path.join(res1.backupDir!, 'hindsight.sqlite'))).toBe(origHindsightSha);
      expect(sha256File(path.join(res1.backupDir!, 'inquiry', 'inquiry.sqlite'))).toBe(
        origInquirySha,
      );

      // Legacy DB files retired after verify, non-DB artifact under .closure/inquiry/ preserved!
      expect(existsSync(legacyProjectPath)).toBe(false);
      expect(existsSync(legacyHindsightPath)).toBe(false);
      expect(existsSync(legacyInquiryPath)).toBe(false);
      expect(existsSync(inquiryReportPath)).toBe(true);
      expect(existsSync(res1.workspaceDbPath)).toBe(true);

      // Verify WAL + integrity_check + user_version=22 + all 3 domains + sqlite_master table catalog
      const ws = openManagedSqliteDatabase(res1.workspaceDbPath, {
        readonly: true,
        fileMustExist: true,
        trackForShutdown: false,
      });
      try {
        expect(String(ws.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
        expect(String(ws.pragma('integrity_check', { simple: true })).toLowerCase()).toBe('ok');
        expect(Number(ws.pragma('user_version', { simple: true }))).toBe(22);

        const marker = ws
          .prepare('SELECT migration_id FROM workspace_consolidation_meta WHERE migration_id = ?')
          .get(WORKSPACE_CONSOLIDATION_MARKER) as { migration_id: string } | undefined;
        expect(marker?.migration_id).toBe(WORKSPACE_CONSOLIDATION_MARKER);

        expect(
          ws
            .prepare('SELECT chapter_id, reason FROM chapter_derivation_state WHERE chapter_id = ?')
            .get('ch-001'),
        ).toEqual({ chapter_id: 'ch-001', reason: 'manual-edit' });
        expect(
          ws.prepare('SELECT content FROM hs_memory_units WHERE unit_id = ?').get('u-1'),
        ).toEqual({ content: '作者偏好短句冷冽收尾' });
        expect(
          ws.prepare('SELECT title FROM inquiry_runs WHERE run_id = ?').get('run-legacy-1'),
        ).toEqual({ title: '旧库考据任务' });

        // sqlite_master zero-omission coverage check for consolidated workspace.sqlite
        const scopedSet = new Set<string>(PROJECT_SCOPED_SQLITE_TABLES.map((t) => t.table));
        const globalSet = new Set<string>(KNOWN_GLOBAL_SQLITE_TABLES);
        const allTables = (
          ws
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            )
            .all() as Array<{ name: string }>
        )
          .map((r) => r.name)
          .filter((name) => !isFtsShadow(name));
        const unclassified = allTables.filter((t) => !scopedSet.has(t) && !globalSet.has(t));
        expect(unclassified).toEqual([]);
      } finally {
        ws.close();
      }

      // Idempotent second call -> already-consolidated without creating a second backup
      const res2 = await consolidateProjectDerivedDbsToWorkspaceSqlite(projectDir, {
        projectId: '00042',
        nowMs: () => 1_733_400_009_999,
      });
      expect(res2.status).toBe('already-consolidated');
      expect(
        existsSync(
          path.join(
            projectDir,
            '.closure',
            'migration-backup',
            'workspace-consolidation-1733400009999',
          ),
        ),
      ).toBe(false);
    });

    it('synchronously consolidates legacy DBs on first writable open before Stage 2B runs (anti-race)', () => {
      const { legacyProjectPath, legacyHindsightPath, legacyInquiryPath, inquiryReportPath } =
        seedLegacyThreeDbs(projectDir);

      // Direct first writable open (simulating a write arriving before Stage 2B)
      const db = openProjectSqliteDatabase(projectDir);
      expect(existsSync(resolveWorkspaceSqlitePath(projectDir))).toBe(true);
      expect(existsSync(legacyProjectPath)).toBe(false);
      expect(existsSync(legacyHindsightPath)).toBe(false);
      expect(existsSync(legacyInquiryPath)).toBe(false);
      expect(existsSync(inquiryReportPath)).toBe(true);

      // All 3 domains' pre-existing rows are immediately readable from the single connection
      expect(
        db
          .prepare('SELECT reason FROM chapter_derivation_state WHERE chapter_id = ?')
          .get('ch-001'),
      ).toEqual({ reason: 'manual-edit' });
      expect(
        db.prepare('SELECT content FROM hs_memory_units WHERE unit_id = ?').get('u-1'),
      ).toEqual({ content: '作者偏好短句冷冽收尾' });
      expect(
        db.prepare('SELECT title FROM inquiry_runs WHERE run_id = ?').get('run-legacy-1'),
      ).toEqual({ title: '旧库考据任务' });
    });

    it('strictly skips 00000 showcase sandbox and enforces zero-create on pure-read paths', async () => {
      const sandboxDir = path.join(tmpRoot, '00000');
      mkdirSync(sandboxDir, { recursive: true });

      const sandboxRes = await consolidateProjectDerivedDbsToWorkspaceSqlite(sandboxDir, {
        projectId: '00000',
      });
      expect(sandboxRes.status).toBe('skipped-sandbox');
      expect(existsSync(path.join(sandboxDir, '.closure'))).toBe(false);
      expect(acquireProjectHindsightDbForRead(sandboxDir)).toBeNull();
      expect(hasInquiryDbOnDisk(sandboxDir)).toBe(false);

      // Empty non-sandbox project: pure reads and empty consolidation create ZERO files
      const emptyRes = await consolidateProjectDerivedDbsToWorkspaceSqlite(projectDir, {
        projectId: '00099',
      });
      expect(emptyRes.status).toBe('no-source-dbs');
      expect(existsSync(resolveWorkspaceSqlitePath(projectDir))).toBe(false);
      expect(acquireProjectHindsightDbForRead(projectDir)).toBeNull();
      expect(hasInquiryDbOnDisk(projectDir)).toBe(false);
      expect(() => openProjectSqliteDatabase(projectDir, { readonly: true })).toThrow(
        'project-db/not-found',
      );
      expect(existsSync(resolveWorkspaceSqlitePath(projectDir))).toBe(false);
    });
  },
);
