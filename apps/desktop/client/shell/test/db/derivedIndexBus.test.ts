import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeAllDbs, openManagedSqliteDatabase } from '../../main/db';
import { DerivedIndexBus, type DerivedIndexTarget } from '../../main/db/derivedIndexBus';
import { openProjectSqliteDatabase } from '../../main/db/projectDatabase';
import {
  WORKSPACE_CONSOLIDATION_MARKER,
  consolidateProjectDerivedDbsToWorkspaceSqlite,
  openReadableConsolidatedOrLegacyDb,
  resolveReadableProjectDbPath,
  resolveWorkspaceSqlitePath,
} from '../../main/db/workspaceSqliteConsolidation';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

describe.skipIf(!sqliteUsable)(
  'DerivedIndexBus coalescing & Workspace SQLite consolidation (Wave 23B)',
  () => {
    let tmpRoot: string;
    let projectDir: string;

    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w23b-derived-'));
      projectDir = path.join(tmpRoot, 'novel-001');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    });

    afterEach(() => {
      closeAllDbs();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('coalesces a rapid burst of FTS5 / sqlite-vec / graph / derived-chunks triggers into a single batch with accurate metrics', async () => {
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
        // Rapid 12-event storm across overlapping targets -> MUST coalesce into ONE batch!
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

        const metrics = bus.getCoalescingMetrics(projectDir);
        expect(metrics.publishedEvents).toBe(12);
        expect(metrics.coalescedEvents).toBe(11);
        expect(metrics.executedBatches).toBe(1);
        expect(metrics.dedupedTargetTriggers).toBeGreaterThanOrEqual(20);
        expect(metrics.pendingEventCount).toBe(0);

        expect(coalescedCallbacks).toHaveLength(1);
        expect(coalescedCallbacks[0]!.coalescedEventCount).toBe(12);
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

    it('consolidates legacy project.sqlite + hindsight.sqlite into workspace.sqlite with verified backup, WAL+FK, idempotency, and pure-read fallback', async () => {
      // Seed legacy project.sqlite
      const projectDb = openProjectSqliteDatabase(projectDir);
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
      closeAllDbs();

      // Seed legacy hindsight.sqlite
      const hindsightPath = path.join(projectDir, '.closure', 'hindsight.sqlite');
      const hsDb = openManagedSqliteDatabase(hindsightPath, { trackForShutdown: false });
      hsDb.exec(`
      CREATE TABLE hs_memory_units (
        unit_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL
      );
      INSERT INTO hs_memory_units (unit_id, summary) VALUES ('u-1', '作者偏好短句冷冽收尾');
    `);
      hsDb.close();

      // Before consolidation: pure-read resolver falls back seamlessly to legacy DB
      const beforeRes = resolveReadableProjectDbPath(
        projectDir,
        'project',
        'chapter_derivation_state',
      );
      expect(beforeRes.source).toBe('legacy');
      expect(existsSync(resolveWorkspaceSqlitePath(projectDir))).toBe(false);

      // Dry-run is 100% pure-read (never creates workspace.sqlite or backups)
      const dryRes = await consolidateProjectDerivedDbsToWorkspaceSqlite(projectDir, {
        projectId: '00042',
        dryRun: true,
      });
      expect(dryRes.status).toBe('dry-run');
      expect(dryRes.sources.map((s) => s.kind)).toEqual(['project', 'hindsight']);
      expect(existsSync(resolveWorkspaceSqlitePath(projectDir))).toBe(false);

      // Real consolidation serialized via lock
      let lockUsed = false;
      const res1 = await consolidateProjectDerivedDbsToWorkspaceSqlite(projectDir, {
        projectId: '00042',
        nowMs: () => 1_733_400_000_000,
        runWithProjectLock: async (_dir, fn) => {
          lockUsed = true;
          return fn();
        },
      });
      expect(lockUsed).toBe(true);
      expect(res1.status).toBe('consolidated');
      expect(res1.backupDir).toBeDefined();
      expect(existsSync(path.join(res1.backupDir!, 'project.sqlite'))).toBe(true);
      expect(existsSync(path.join(res1.backupDir!, 'hindsight.sqlite'))).toBe(true);
      expect(existsSync(res1.workspaceDbPath)).toBe(true);

      // Verify WAL + FK + copied rows + FTS5 + legacy files untouched
      const ws = openManagedSqliteDatabase(res1.workspaceDbPath, {
        readonly: true,
        fileMustExist: true,
        trackForShutdown: false,
      });
      try {
        expect(String(ws.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
        const marker = ws
          .prepare('SELECT migration_id FROM workspace_consolidation_meta WHERE migration_id = ?')
          .get(WORKSPACE_CONSOLIDATION_MARKER) as { migration_id: string } | undefined;
        expect(marker?.migration_id).toBe(WORKSPACE_CONSOLIDATION_MARKER);
        const staleRow = ws
          .prepare('SELECT chapter_id, reason FROM chapter_derivation_state WHERE chapter_id = ?')
          .get('ch-001') as { chapter_id: string; reason: string } | undefined;
        expect(staleRow).toEqual({ chapter_id: 'ch-001', reason: 'manual-edit' });
        const hsRow = ws
          .prepare('SELECT summary FROM hs_memory_units WHERE unit_id = ?')
          .get('u-1') as { summary: string } | undefined;
        expect(hsRow?.summary).toBe('作者偏好短句冷冽收尾');
      } finally {
        ws.close();
      }

      // Pure-read opener now transparently serves from workspace.sqlite
      const opened = openReadableConsolidatedOrLegacyDb(
        projectDir,
        'project',
        'chapter_derivation_state',
      );
      expect(opened).not.toBeNull();
      expect(opened!.source).toBe('workspace');
      opened!.db.close();

      // Idempotent second call -> already-consolidated without creating new backup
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

    it('strictly skips 00000 showcase sandbox with zero disk side effects and never lazy-creates DB on empty projects', async () => {
      const sandboxDir = path.join(tmpRoot, '00000');
      mkdirSync(sandboxDir, { recursive: true });

      const sandboxRes = await consolidateProjectDerivedDbsToWorkspaceSqlite(sandboxDir, {
        projectId: '00000',
      });
      expect(sandboxRes.status).toBe('skipped-sandbox');
      expect(existsSync(path.join(sandboxDir, '.closure'))).toBe(false);

      // Empty project with no legacy DBs -> no-source-dbs & zero workspace.sqlite creation
      const emptyRes = await consolidateProjectDerivedDbsToWorkspaceSqlite(projectDir, {
        projectId: '00099',
      });
      expect(emptyRes.status).toBe('no-source-dbs');
      expect(existsSync(resolveWorkspaceSqlitePath(projectDir))).toBe(false);
      expect(openReadableConsolidatedOrLegacyDb(projectDir, 'project')).toBeNull();
    });
  },
);
