import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

const fixture = vi.hoisted(() => ({
  home: '',
  checkpointCalls: 0,
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.home,
    setPath: vi.fn(),
    getName: () => 'closure-test',
    setName: vi.fn(),
    isPackaged: false,
    getVersion: () => '0.5.0',
    requestSingleInstanceLock: () => false,
    whenReady: () => new Promise<never>(() => {}),
    on: vi.fn(),
    exit: vi.fn(),
    commandLine: { appendSwitch: vi.fn() },
  },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showErrorBox: vi.fn(),
  },
  protocol: { handle: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
  shell: { trashItem: vi.fn(async () => undefined), openPath: vi.fn(), openExternal: vi.fn() },
}));

vi.mock('electron-updater', () => ({ default: {} }));

vi.mock('../main/ipc/milestoneCheckpointService', () => ({
  createMilestoneCheckpoint: vi.fn(async () => {
    fixture.checkpointCalls += 1;
    return { ok: true, oid: 'deadbeef0000', headOid: 'deadbeef0000' };
  }),
}));

import { closeAllDbs, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { allowPath } from '../main/core/pathGuard';
import { duplicateProject } from '../main/ipc/projectLifecycle';
import {
  executeSafeDelete,
  listTrashEntries,
  restoreTrashEntry,
  type TrashManifest,
} from '../main/ipc/safeDeleteCoordinator';
import { restoreBackedUpSqliteRowsInTx } from '../main/ipc/safeDeleteRestoreHelpers';
import {
  syncChapterFrontmatterOrdersIfReordered,
  updateFrontmatterOrderIfPresent,
  upsertFrontmatterOrder,
} from '../main/ipc/chapterFrontmatterOrderSync';
import {
  bindStudioMedia,
  loadStudioState,
  STUDIO_STATE_RELATIVE,
  type StudioState,
} from '../main/imageStudio/store';
import { readManagedStudioImage } from '../main/imageStudio/imageStudioFiles';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function createRegisteredProject(
  parentDir: string,
  name: string,
  novelId: string,
): { projectPath: string; projectId: string; novelId: string } {
  const projectPath = path.join(parentDir, name);
  fs.mkdirSync(projectPath, { recursive: true });
  allowPath(projectPath);

  const doc = createEmptyProjectDocument(name, 'novel') as any;
  doc.meta.id = novelId;
  saveProject(projectPath, doc);

  const reg = ensureProject({
    name,
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });
  doc.meta.project_id = reg.projectId;
  saveProject(projectPath, doc);

  return { projectPath, projectId: reg.projectId, novelId };
}

function makeStudioPreparedContext(novelId: string, sourceId = 'project.yaml:meta') {
  return {
    novelId,
    sourceId,
    horizon: null,
    storyTime: null,
    viewpoint: null,
    referenceRoles: [],
    returnTarget: { kind: 'image_gen' as const },
    sourceRevision: '1',
    sourceHash: 'abc123',
    snapshot: '{}',
    prepared: true as const,
    inputsSent: false as const,
    sourceQualification: 'not-qualified-for-execution' as const,
  };
}

describe('Round 26: duplicateProject isolation, trash identity binding, and frontmatter order sync', () => {
  let workDir = '';

  beforeEach(() => {
    vi.clearAllMocks();
    fixture.checkpointCalls = 0;
    closeAllDbs();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r26-home-'));
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r26-work-'));
    tempDirs.push(homeDir, workDir);
    fixture.home = homeDir;
    allowPath(workDir);
    getDb();
  });

  afterEach(() => {
    closeAllDbs();
    for (const dir of tempDirs.splice(0)) {
      rmBestEffort(dir);
    }
  });

  describe('Macro P1-1: duplicateProject exclusions + trash identity binding + SQLite restore defense', () => {
    it('excludes .closure/.orison trash, quarantine, lint, and snapshots when duplicating', async () => {
      // 1) Standard `.closure` project
      const src = createRegisteredProject(workDir, 'SourceBook', 'novel-src-001');
      fs.mkdirSync(path.join(src.projectPath, 'chapters'), { recursive: true });
      fs.writeFileSync(path.join(src.projectPath, 'chapters', 'ch-1.md'), '# Chapter 1', 'utf8');

      for (const relDir of [
        '.closure/trash/op-1',
        '.closure/quarantine/q-1',
        '.closure/lint',
        '.closure/snapshots/s-1',
      ]) {
        const abs = path.join(src.projectPath, relDir);
        fs.mkdirSync(abs, { recursive: true });
        fs.writeFileSync(path.join(abs, 'artifact.json'), '{"secret":true}', 'utf8');
      }

      const dup = await duplicateProject(src.projectPath, 'CopiedBook');
      expect(dup.ok).toBe(true);
      if (!dup.ok || !dup.project?.path) throw new Error('expected duplicateProject to succeed');
      const targetPath = dup.project.path;

      expect(fs.existsSync(path.join(targetPath, 'chapters', 'ch-1.md'))).toBe(true);
      for (const relDir of [
        '.closure/trash',
        '.closure/quarantine',
        '.closure/lint',
        '.closure/snapshots',
      ]) {
        expect(fs.existsSync(path.join(targetPath, relDir))).toBe(false);
      }

      // 2) Legacy `.orison` project (cannot coexist with `.closure` on disk)
      const legacySrc = createRegisteredProject(workDir, 'LegacySourceBook', 'novel-legacy-001');
      fs.mkdirSync(path.join(legacySrc.projectPath, 'chapters'), { recursive: true });
      fs.writeFileSync(
        path.join(legacySrc.projectPath, 'chapters', 'ch-1.md'),
        '# Legacy Ch 1',
        'utf8',
      );
      for (const relDir of [
        '.orison/trash/op-legacy',
        '.orison/quarantine/q-legacy',
        '.orison/lint',
        '.orison/snapshots/s-legacy',
      ]) {
        const abs = path.join(legacySrc.projectPath, relDir);
        fs.mkdirSync(abs, { recursive: true });
        fs.writeFileSync(path.join(abs, 'legacy.json'), '{"legacy":true}', 'utf8');
      }

      const legacyDup = await duplicateProject(legacySrc.projectPath, 'LegacyCopiedBook');
      expect(legacyDup.ok).toBe(true);
      if (!legacyDup.ok || !legacyDup.project?.path)
        throw new Error('expected legacy duplicateProject to succeed');
      const legacyTarget = legacyDup.project.path;

      expect(fs.existsSync(path.join(legacyTarget, 'chapters', 'ch-1.md'))).toBe(true);
      for (const relDir of [
        '.orison/trash',
        '.orison/quarantine',
        '.orison/lint',
        '.orison/snapshots',
        '.closure/trash',
        '.closure/quarantine',
        '.closure/lint',
        '.closure/snapshots',
      ]) {
        expect(fs.existsSync(path.join(legacyTarget, relDir))).toBe(false);
      }
    });

    it('filters foreign/mismatched trash entries in listTrashEntries and rejects them in restoreTrashEntry with zero side effects', async () => {
      const projA = createRegisteredProject(workDir, 'BookA', 'novel-a');
      const projB = createRegisteredProject(workDir, 'BookB', 'novel-b');

      // Seed a legitimate entry in BookB + a foreign entry copied from BookA + an empty-projectId entry
      const writeManualTrash = (
        projectPath: string,
        opId: string,
        manifestProjectId: string,
        backupFileContent: string,
        sqliteProjectId: string,
      ) => {
        const opDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'trash', opId);
        fs.mkdirSync(path.join(opDir, 'files', 'chapters'), { recursive: true });
        fs.writeFileSync(
          path.join(opDir, 'files', 'chapters', `${opId}.md`),
          backupFileContent,
          'utf8',
        );
        const manifest: TrashManifest = {
          version: 1,
          opId,
          createdAt: '2026-11-27T01:00:00.000Z',
          restorable: true,
          operationKind: 'safe_delete',
          projectId: manifestProjectId,
          target: { kind: 'chapter', id: opId },
          summaryZh: `测试条目 ${opId}`,
          backedUpFiles: [
            {
              relativePath: `chapters/${opId}.md`,
              backupFile: `files/chapters/${opId}.md`,
              existed: true,
            },
          ],
          backedUpSqliteRows: sqliteProjectId
            ? [
                {
                  table: 'closure_chapter_summary',
                  rows: [
                    {
                      project_id: sqliteProjectId,
                      episode_id: `ep-${opId}`,
                      summary: `from-${opId}`,
                      patch_rowid_high: 1,
                    },
                  ],
                },
              ]
            : [],
          removedRefs: [],
          updatedRefs: [],
        };
        fs.writeFileSync(
          path.join(opDir, 'manifest.json'),
          JSON.stringify(manifest, null, 2),
          'utf8',
        );
        return path.join(opDir, 'manifest.json');
      };

      writeManualTrash(projB.projectPath, 'op_own_b', projB.projectId, '# Own B', projB.projectId);
      const foreignManifestPath = writeManualTrash(
        projB.projectPath,
        'op_foreign_a',
        projA.projectId,
        '# Stolen From A',
        projA.projectId,
      );
      writeManualTrash(projB.projectPath, 'op_empty_pid', '', '# Missing PID', '');

      // listTrashEntries must ONLY expose op_own_b
      const listed = await listTrashEntries({ projectPath: projB.projectPath });
      expect(listed.entries.map((e) => e.opId)).toEqual(['op_own_b']);

      // restoreTrashEntry must refuse op_foreign_a with 'trash-entry-project-mismatch' and ZERO side effects
      fixture.checkpointCalls = 0;
      const foreignRes = await restoreTrashEntry({
        projectPath: projB.projectPath,
        opId: 'op_foreign_a',
      });
      expect(foreignRes).toMatchObject({
        ok: false,
        restored: false,
        opId: 'op_foreign_a',
        restoredFiles: [],
        restoredSqliteRows: 0,
        error: 'trash-entry-project-mismatch',
      });
      expect(fixture.checkpointCalls).toBe(0);
      expect(fs.existsSync(path.join(projB.projectPath, 'chapters', 'op_foreign_a.md'))).toBe(
        false,
      );
      expect(
        getDb()
          .prepare('SELECT * FROM closure_chapter_summary WHERE project_id = ?')
          .all(projA.projectId),
      ).toHaveLength(0);
      expect(JSON.parse(fs.readFileSync(foreignManifestPath, 'utf8')).restoredAt).toBeUndefined();

      // Registered project must also reject empty manifest.projectId
      const emptyPidRes = await restoreTrashEntry({
        projectPath: projB.projectPath,
        opId: 'op_empty_pid',
      });
      expect(emptyPidRes.ok).toBe(false);
      expect(emptyPidRes.error).toBe('trash-entry-project-mismatch');

      // Own entry restores cleanly
      const ownRes = await restoreTrashEntry({ projectPath: projB.projectPath, opId: 'op_own_b' });
      expect(ownRes.ok).toBe(true);
      expect(ownRes.restored).toBe(true);
      expect(fs.readFileSync(path.join(projB.projectPath, 'chapters', 'op_own_b.md'), 'utf8')).toBe(
        '# Own B',
      );
      expect(
        getDb()
          .prepare(
            'SELECT summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
          )
          .get(projB.projectId, 'ep-op_own_b'),
      ).toEqual({ summary: 'from-op_own_b' });

      // Unregistered directory must filter/reject manifests that carry a non-empty projectId,
      // while allowing local manifests with empty projectId.
      const unregDir = path.join(workDir, 'UnregisteredDir');
      fs.mkdirSync(unregDir, { recursive: true });
      allowPath(unregDir);
      writeManualTrash(unregDir, 'op_unreg_foreign', projA.projectId, '# Foreign', projA.projectId);
      writeManualTrash(unregDir, 'op_unreg_local', '', '# Local', '');

      const unregList = await listTrashEntries({ projectPath: unregDir });
      expect(unregList.entries.map((e) => e.opId)).toEqual(['op_unreg_local']);

      const unregForeignRestore = await restoreTrashEntry({
        projectPath: unregDir,
        opId: 'op_unreg_foreign',
      });
      expect(unregForeignRestore.ok).toBe(false);
      expect(unregForeignRestore.error).toBe('trash-entry-project-mismatch');
    });

    it('restoreBackedUpSqliteRowsInTx refuses foreign project_id rows while restoring same-project and non-project_id rows', () => {
      const db = getDb();
      db.exec(`
        CREATE TABLE IF NOT EXISTS test_r26_join (
          left_id TEXT NOT NULL,
          right_id TEXT NOT NULL,
          PRIMARY KEY (left_id, right_id)
        );
      `);
      // Seed parent custom table + existing custom row for target project '00002' on table 'tbl_foreign'
      // to ensure foreign custom-row backup entries cannot wipe target project's table rows either.
      db.prepare(
        `INSERT INTO closure_world_custom_table (project_id, table_id, schema_json, updated_at)
         VALUES ('00002', 'tbl_foreign', '{"columns":[]}', datetime('now'))`,
      ).run();
      db.prepare(
        `INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at)
         VALUES ('00002', 'tbl_foreign', 'r-keep', '{}', 0, datetime('now'))`,
      ).run();

      const written = db.transaction(() =>
        restoreBackedUpSqliteRowsInTx(db, '00002', [
          {
            table: 'closure_chapter_summary',
            rows: [
              {
                project_id: '00001',
                episode_id: 'ep-foreign',
                summary: 'MUST NOT WRITE',
                patch_rowid_high: 1,
              },
              {
                project_id: '00002',
                episode_id: 'ep-own',
                summary: 'OWN SUMMARY',
                patch_rowid_high: 1,
              },
            ],
          },
          {
            table: 'closure_world_custom_row',
            rows: [
              {
                project_id: '00001',
                table_id: 'tbl_foreign',
                row_id: 'r-evil',
                data_json: '{}',
                sort_order: 0,
                updated_at: '2026-11-27T00:00:00.000Z',
              },
            ],
          },
          {
            table: 'test_r26_join',
            rows: [{ left_id: 'k1', right_id: 'v1' }],
          },
        ]),
      )();

      expect(written).toBe(2); // 1 own closure_chapter_summary + 1 test_r26_join
      expect(
        db.prepare('SELECT * FROM closure_chapter_summary WHERE project_id = ?').all('00001'),
      ).toHaveLength(0);
      expect(
        db.prepare('SELECT summary FROM closure_chapter_summary WHERE project_id = ?').get('00002'),
      ).toEqual({ summary: 'OWN SUMMARY' });
      expect(
        db
          .prepare(
            'SELECT row_id FROM closure_world_custom_row WHERE project_id = ? AND table_id = ?',
          )
          .all('00002', 'tbl_foreign'),
      ).toEqual([{ row_id: 'r-keep' }]);
      expect(
        db.prepare('SELECT * FROM closure_world_custom_row WHERE project_id = ?').all('00001'),
      ).toHaveLength(0);
      expect(db.prepare('SELECT * FROM test_r26_join').all()).toEqual([
        { left_id: 'k1', right_id: 'v1' },
      ]);

      // When expected projectId is undefined/empty, any row carrying a non-nullish project_id is refused.
      const writtenNoPid = db.transaction(() =>
        restoreBackedUpSqliteRowsInTx(db, undefined, [
          {
            table: 'closure_chapter_summary',
            rows: [
              { project_id: '00001', episode_id: 'ep-sneak', summary: 'NO', patch_rowid_high: 1 },
            ],
          },
        ]),
      )();
      expect(writtenNoPid).toBe(0);
      expect(
        db.prepare('SELECT * FROM closure_chapter_summary WHERE episode_id = ?').all('ep-sneak'),
      ).toHaveLength(0);
    });
  });

  describe('Macro P1-2: duplicateProject rewrites assets/studio/workbench.json dual work identity', () => {
    it('rewrites all Studio identity fields so duplicated project opens Studio and reads/binds managed media cleanly', async () => {
      const src = createRegisteredProject(workDir, 'StudioSource', 'novel-studio-src');
      const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const imgSha = createHash('sha256').update(imgBytes).digest('hex');
      const relImgPath = `assets/images/studio-${imgSha}.png`;
      fs.mkdirSync(path.join(src.projectPath, 'assets', 'images'), { recursive: true });
      fs.writeFileSync(path.join(src.projectPath, relImgPath), imgBytes);

      const studioState: StudioState = {
        format: 1,
        novelId: src.novelId,
        registryId: src.projectId,
        revision: 3,
        workbench: { version: 2, tabs: [], activeTabId: '' },
        versions: [],
        media: [
          {
            assetId: 'asset-avatar-1',
            version: 1,
            novelId: src.novelId,
            registryId: src.projectId,
            relativePath: relImgPath,
            sha256: imgSha,
            mimeType: 'image/png',
            width: 512,
            height: 512,
            provenance: {
              kind: 'import',
              sourceName: 'hero.png',
              receivedAt: '2026-11-27T00:00:00.000Z',
              upstreamVersionId: null,
              context: makeStudioPreparedContext(src.novelId, 'asset-card:char-1'),
            },
            stage: 'bound',
            error: null,
          },
        ],
        uses: [
          {
            target: { kind: 'character-avatar', subjectId: 'char-1', slot: 'avatar' },
            assetId: 'asset-avatar-1',
            revision: 1,
          },
          {
            target: { kind: 'project-cover', subjectId: src.novelId, slot: 'cover' },
            assetId: 'asset-avatar-1',
            revision: 1,
          },
        ],
        context: makeStudioPreparedContext(src.novelId, 'project.yaml:meta'),
        tabContexts: {
          'tab-1': makeStudioPreparedContext(src.novelId, 'asset-card:char-1'),
        },
        versionContexts: {
          'ver-1': makeStudioPreparedContext(src.novelId, 'scene:s-1'),
        },
      };

      const srcStudioPath = path.join(src.projectPath, STUDIO_STATE_RELATIVE);
      fs.mkdirSync(path.dirname(srcStudioPath), { recursive: true });
      fs.writeFileSync(srcStudioPath, JSON.stringify(studioState), 'utf8');

      const dup = await duplicateProject(src.projectPath, 'StudioCopy');
      expect(dup.ok).toBe(true);
      if (!dup.ok || !dup.project?.path)
        throw new Error('expected Studio duplicateProject to succeed');
      const copyPath = dup.project.path;
      const copyRegistryId = dup.project.projectId;
      const copyDoc = loadProject(copyPath)!;
      const copyNovelId = copyDoc.meta.id;

      expect(copyRegistryId).not.toBe(src.projectId);
      expect(copyNovelId).not.toBe(src.novelId);

      const copyStudioPath = path.join(copyPath, STUDIO_STATE_RELATIVE);
      const makePorts = (novelId: string, registryId: string) => ({
        novelId,
        registryId,
        assertCurrent: () => undefined,
        readState: () => fs.readFileSync(copyStudioPath, 'utf8'),
        writeState: (content: string) => fs.writeFileSync(copyStudioPath, content, 'utf8'),
        decodeImage: () => ({ mimeType: 'image/png' as const, width: 512, height: 512 }),
        saveImage: () => undefined,
        indexImage: () => undefined,
        assertUseTarget: () => undefined,
        notify: () => undefined,
      });

      // Old identity must fail with conflict
      expect(() => loadStudioState(makePorts(src.novelId, src.projectId))).toThrow(
        'studio identity changed',
      );

      // New identity opens cleanly with ALL nested identity fields updated
      const loaded = loadStudioState(makePorts(copyNovelId, copyRegistryId));
      expect(loaded.state.novelId).toBe(copyNovelId);
      expect(loaded.state.registryId).toBe(copyRegistryId);
      expect(loaded.state.media[0]!.novelId).toBe(copyNovelId);
      expect(loaded.state.media[0]!.registryId).toBe(copyRegistryId);
      expect(loaded.state.media[0]!.provenance.context?.novelId).toBe(copyNovelId);
      expect(loaded.state.context?.novelId).toBe(copyNovelId);
      expect(loaded.state.tabContexts?.['tab-1']?.novelId).toBe(copyNovelId);
      expect(loaded.state.versionContexts?.['ver-1']?.novelId).toBe(copyNovelId);
      expect(loaded.state.uses[0]!.target).toEqual({
        kind: 'character-avatar',
        subjectId: 'char-1',
        slot: 'avatar',
      });
      expect(loaded.state.uses[1]!.target).toEqual({
        kind: 'project-cover',
        subjectId: copyNovelId,
        slot: 'cover',
      });

      // Managed media read & re-bind work end-to-end on the copy
      const managed = readManagedStudioImage(copyPath, makePorts(copyNovelId, copyRegistryId), {
        assetId: 'asset-avatar-1',
        version: 1,
        contentHash: imgSha,
      });
      expect(managed.bytes.equals(imgBytes)).toBe(true);

      const bound = bindStudioMedia(
        makePorts(copyNovelId, copyRegistryId),
        { closureProjectId: copyNovelId, hostSessionId: 'host-1', documentId: 'doc-1' },
        'asset-avatar-1',
        { kind: 'character-avatar', subjectId: 'char-2', slot: 'avatar' },
        loaded.state.revision,
      );
      expect(
        bound.uses.some(
          (u) => u.target.kind === 'character-avatar' && u.target.subjectId === 'char-2',
        ),
      ).toBe(true);
    });

    it('does not block duplicateProject when assets/studio/workbench.json is corrupt non-JSON', async () => {
      const src = createRegisteredProject(workDir, 'CorruptStudioSrc', 'novel-corrupt-studio');
      const srcStudioPath = path.join(src.projectPath, STUDIO_STATE_RELATIVE);
      fs.mkdirSync(path.dirname(srcStudioPath), { recursive: true });
      fs.writeFileSync(srcStudioPath, '{not-valid-json', 'utf8');

      const dup = await duplicateProject(src.projectPath, 'CorruptStudioCopy');
      expect(dup.ok).toBe(true);
    });
  });

  describe('Micro P1-3: chapter frontmatter BOM / empty block / trailing spaces / quoted & commented order', () => {
    it('handles BOM, trailing spaces on fences, empty frontmatter with prose horizontal rules, and non-YAML fences safely', () => {
      // 1. Empty frontmatter followed by prose and a Markdown horizontal rule `---` must NOT swallow prose!
      const emptyWithHr = '---\n---\n第一段正文\n---\n第二段正文\n';
      expect(upsertFrontmatterOrder(emptyWithHr, 3)).toBe(
        '---\norder: 3\n---\n第一段正文\n---\n第二段正文\n',
      );
      expect(updateFrontmatterOrderIfPresent(emptyWithHr, 3)).toBe(emptyWithHr);

      // 2. BOM + trailing spaces on --- fences + quoted order + inline comment (CRLF)
      const bomQuotedCommented =
        '\uFEFF---  \t\r\ntitle: "第一章"\r\norder: "1" # keep comment\r\n---  \r\n正文内容\r\n';
      expect(upsertFrontmatterOrder(bomQuotedCommented, 7)).toBe(
        '\uFEFF---  \t\r\ntitle: "第一章"\r\norder: 7 # keep comment\r\n---  \r\n正文内容\r\n',
      );
      expect(updateFrontmatterOrderIfPresent(bomQuotedCommented, 7)).toBe(
        '\uFEFF---  \t\r\ntitle: "第一章"\r\norder: 7 # keep comment\r\n---  \r\n正文内容\r\n',
      );

      // 3. Single quotes, sort_order, sortOrder, bare int with inline comment, and quoted '#' inside value
      const multiKeys = [
        '---',
        "sort_order: '2'   # single-quoted comment",
        'sortOrder: 4 # bare comment',
        'order: "9 # hash-inside-string" # outer note',
        '---',
        '# 标题',
      ].join('\n');
      expect(updateFrontmatterOrderIfPresent(multiKeys, 11)).toBe(
        [
          '---',
          'sort_order: 11   # single-quoted comment',
          'sortOrder: 11 # bare comment',
          'order: 11 # outer note',
          '---',
          '# 标题',
        ].join('\n'),
      );

      // 4. BOM without frontmatter preserves BOM at offset 0
      expect(upsertFrontmatterOrder('\uFEFF# 第一章\n正文', 0)).toBe(
        '\uFEFF---\norder: 0\n---\n# 第一章\n正文',
      );

      // 5. Non-YAML-mapping block between horizontal rules is NOT treated as frontmatter
      const proseBetweenRules =
        '---\n这是一段包含分隔线的纯正文\n没有 YAML 映射结构\n---\n后续正文\n';
      expect(updateFrontmatterOrderIfPresent(proseBetweenRules, 2)).toBe(proseBetweenRules);
      expect(upsertFrontmatterOrder(proseBetweenRules, 2)).toBe(
        `---\norder: 2\n---\n${proseBetweenRules}`,
      );

      // 6. Malformed YAML between --- is NOT treated as frontmatter
      const badYaml = '---\norder: [unclosed\n---\n正文\n';
      expect(updateFrontmatterOrderIfPresent(badYaml, 2)).toBe(badYaml);
    });

    it('syncs reordered files and renumber_shift safe-delete + restore cleanly with BOM, comments, quotes, and empty frontmatter', async () => {
      const proj = createRegisteredProject(workDir, 'FrontmatterBook', 'novel-fm-001');
      const doc = loadProject(proj.projectPath) as any;
      doc.novel = {
        chapters: [
          {
            id: 'ch-1',
            title: '第一章',
            sort_order: 0,
            status: 'draft',
            sections: [
              { id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md', word_count: 10 },
            ],
          },
          {
            id: 'ch-2',
            title: '第二章',
            sort_order: 1,
            status: 'draft',
            sections: [
              { id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md', word_count: 10 },
            ],
          },
          {
            id: 'ch-3',
            title: '第三章',
            sort_order: 2,
            status: 'draft',
            sections: [
              { id: 's3', sort_order: 0, content_file: 'chapters/ch-3.md', word_count: 10 },
            ],
          },
        ],
      };
      saveProject(proj.projectPath, doc);

      const chDir = path.join(proj.projectPath, 'chapters');
      fs.mkdirSync(chDir, { recursive: true });
      const ch1Original = '---\norder: 0\n---\n# 第一章\n';
      const ch2Original = '\uFEFF---  \norder: "1" # 作者备注\n--- \n# 第二章\n正文\n';
      const ch3Original = '---\n---\n第三章正文\n---\norder: 2\n分隔线后正文\n';
      fs.writeFileSync(path.join(chDir, 'ch-1.md'), ch1Original, 'utf8');
      fs.writeFileSync(path.join(chDir, 'ch-2.md'), ch2Original, 'utf8');
      fs.writeFileSync(path.join(chDir, 'ch-3.md'), ch3Original, 'utf8');

      // SafeDelete renumber_shift on ch-1:
      // - ch-2 (BOM + quoted order + comment) must be backed up AND shifted to order: 0 # 作者备注
      // - ch-3 (empty frontmatter + horizontal rule containing "order: 2" in prose) must NOT be corrupted!
      const delRes = await executeSafeDelete({
        projectPath: proj.projectPath,
        target: { kind: 'chapter', id: 'ch-1' },
        chapterPolicy: 'renumber_shift',
        forceHardConflicts: true,
      });
      expect(delRes.ok).toBe(true);
      expect(fs.readFileSync(path.join(chDir, 'ch-2.md'), 'utf8')).toBe(
        '\uFEFF---  \norder: 0 # 作者备注\n--- \n# 第二章\n正文\n',
      );
      expect(fs.readFileSync(path.join(chDir, 'ch-3.md'), 'utf8')).toBe(ch3Original);

      // Restore brings ch-1 and ch-2 back identically
      const restoreRes = await restoreTrashEntry({
        projectPath: proj.projectPath,
        opId: delRes.opId,
      });
      expect(restoreRes.ok).toBe(true);
      expect(fs.readFileSync(path.join(chDir, 'ch-1.md'), 'utf8')).toBe(ch1Original);
      expect(fs.readFileSync(path.join(chDir, 'ch-2.md'), 'utf8')).toBe(ch2Original);

      // Drag-reorder sync handles empty frontmatter + BOM + quoted/commented order cleanly
      const updatedCount = syncChapterFrontmatterOrdersIfReordered(
        proj.projectPath,
        [
          { id: 'ch-1', sort_order: 0 },
          { id: 'ch-2', sort_order: 1 },
          { id: 'ch-3', sort_order: 2 },
        ],
        [
          { id: 'ch-3', sort_order: 0 },
          { id: 'ch-2', sort_order: 1 },
          { id: 'ch-1', sort_order: 2 },
        ],
      );
      expect(updatedCount).toBe(3);
      expect(fs.readFileSync(path.join(chDir, 'ch-3.md'), 'utf8')).toBe(
        '---\norder: 0\n---\n第三章正文\n---\norder: 2\n分隔线后正文\n',
      );
      expect(fs.readFileSync(path.join(chDir, 'ch-2.md'), 'utf8')).toBe(
        '\uFEFF---  \norder: 1 # 作者备注\n--- \n# 第二章\n正文\n',
      );
      expect(fs.readFileSync(path.join(chDir, 'ch-1.md'), 'utf8')).toBe(
        '---\norder: 2\n---\n# 第一章\n',
      );
    });
  });
});
