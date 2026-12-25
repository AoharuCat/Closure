import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  derivedTranscriptMappingSchema,
  type Material,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

const fixture = vi.hoisted(() => ({
  home: '',
  checkpointCalls: [] as Array<{ projectPath: string; label: string; lockHeld: boolean }>,
  rmSyncIntercept: null as null | ((target: string) => void),
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  const rmSyncWrapped: typeof actual.rmSync = (targetPath, options) => {
    if (fixture.rmSyncIntercept && typeof targetPath === 'string') {
      fixture.rmSyncIntercept(targetPath);
    }
    return actual.rmSync(targetPath, options);
  };
  return {
    ...actual,
    rmSync: rmSyncWrapped,
    default: {
      ...actual,
      rmSync: rmSyncWrapped,
    },
  };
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

vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/modelGatewayIpc')>();
  return {
    ...actual,
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
  };
});

vi.mock('../main/ipc/milestoneCheckpointService', async (original) => {
  const actual = await original<typeof import('../main/ipc/milestoneCheckpointService')>();
  const { isProjectLockHeld } = await import('../main/fs/projectWriteLock');
  return {
    ...actual,
    createMilestoneCheckpoint: vi.fn(async (input: { projectPath: string; label: string }) => {
      fixture.checkpointCalls.push({
        projectPath: path.resolve(input.projectPath),
        label: input.label,
        lockHeld: isProjectLockHeld(input.projectPath),
      });
      return { committed: false, skipped: true, reason: 'not-git-repo' as const };
    }),
  };
});

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    SHELL_EFFECT_EVIDENCE_ADAPTER: 'shell-effect-evidence-v1',
    classifyTool: () => 'read' as const,
    currentChainNodeScope: () => undefined,
    currentNativeChapterOperation: () => undefined,
    sanitizePersonaQuirksFromText: (text: string) => ({
      text,
      strippedCount: 0,
      matchedLabels: [],
    }),
    disposeAllSessionTranscriptSinks: vi.fn(),
    setBundledSkillsRoots: vi.fn(),
    setPromptsBaseDir: vi.fn(),
  };
});

import { closeAllDbs, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { allowPath } from '../main/core/pathGuard';
import {
  executeChapterRollback,
  executeSafeDelete,
  listTrashEntries,
  restoreTrashEntry,
  type TrashManifest,
} from '../main/ipc/safeDeleteCoordinator';
import { restoreBackedUpSqliteRowsInTx } from '../main/ipc/safeDeleteRestoreHelpers';
import {
  bindVisualAssetUse,
  listBacklinksForAsset,
  upsertVisualAsset,
} from '../main/db/visualRegistryRepository';
import { createInboxAttachmentIpc } from '../main/ipc/toolHandlers/parseDocumentHandlers';
import { attachmentMetaPath } from '../main/research/attachmentMeta';
import { runAsrTranscribe } from '../main/research/media/asrTranscribe';
import { createMaterialIpcHandlers } from '../main/ipc/materialIpc';
import { getGlobalMaterialsRoot } from '../main/db/materialIndexer';
import {
  createTranscriptRevision,
  saveRawTranscript,
  saveTranscriptMapping,
  persistTranscriptArtifact,
} from '../main/research/media/transcriptEvidence';
import { rmBestEffort } from './rmBestEffort';

function sha256Prefixed(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function createTestProject(
  baseDir: string,
  name = 'proj-r6',
): { projectPath: string; projectId: string } {
  const projectPath = path.join(baseDir, name);
  mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
  allowPath(projectPath);
  const doc = createEmptyProjectDocument('测试作品', 'novel') as any;
  doc.novel = {
    ...(doc.novel ?? {}),
    volumes: [],
    chapters: [
      {
        id: 'ch-001',
        title: '第一章',
        sort_order: 1,
        status: 'draft',
        word_count: 100,
        sections: [
          { id: 'sec-1', title: '正文', sort_order: 1, content_file: 'chapters/ch-001.md' },
        ],
        episodeRefs: ['ep-1'],
      },
      {
        id: 'ch-002',
        title: '第二章',
        sort_order: 2,
        status: 'draft',
        word_count: 120,
        sections: [
          { id: 'sec-2', title: '正文', sort_order: 1, content_file: 'chapters/ch-002.md' },
        ],
        episodeRefs: ['ep-2'],
      },
    ],
  };
  saveProject(projectPath, doc);
  writeFileSync(
    path.join(projectPath, 'chapters', 'ch-001.md'),
    '---\norder: 1\n---\n第一章正文。',
    'utf8',
  );
  writeFileSync(
    path.join(projectPath, 'chapters', 'ch-002.md'),
    '---\norder: 2\n---\n第二章正文。',
    'utf8',
  );
  const projectId = ensureProject({
    path: projectPath,
    localFingerprint: projectPath,
    name: '测试作品',
    type: 'novel',
  }).projectId;
  return { projectPath, projectId };
}

describe('Round 6 — SafeDelete + Material/Media Regression Suite', () => {
  const tempRoots: string[] = [];
  let workDir = '';

  beforeEach(() => {
    fixture.checkpointCalls = [];
    fixture.rmSyncIntercept = null;
    closeAllDbs();
    const root = mkdtempSync(path.join(tmpdir(), 'closure-r6-safedel-'));
    tempRoots.push(root);
    fixture.home = path.join(root, 'home');
    workDir = path.join(root, 'work');
    mkdirSync(fixture.home, { recursive: true });
    mkdirSync(workDir, { recursive: true });
  });

  afterEach(() => {
    fixture.rmSyncIntercept = null;
    closeAllDbs();
  });

  afterAll(() => {
    closeAllDbs();
    for (const r of tempRoots) rmBestEffort(r);
  });

  // ── Item 1: ON CONFLICT DO UPDATE / DO NOTHING preserves ON DELETE CASCADE child rows ──
  it('Item 1: restoreBackedUpSqliteRowsInTx uses ON CONFLICT DO UPDATE/NOTHING and never cascade-deletes surviving child rows', () => {
    const { projectId } = createTestProject(workDir, 'proj-cascade');
    const db = getDb();
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

    // 1) closure_world_slice (parent) + closure_world_patch (ON DELETE CASCADE child)
    db.prepare(
      `INSERT INTO closure_world_slice (id, project_id, story_time, title, summary, episode_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('ep-1:t1', projectId, 1, 'Slice 1', 'updated-live-slice', 'ep-1');
    db.prepare(
      `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'patch-amend-1',
      'ep-1:t1',
      projectId,
      'subj-1',
      '/status',
      'replace',
      '"alive"',
      'fact',
      'amendment',
      'surviving-amendment',
    );

    // 2) closure_entry (parent) + closure_setting_link_document (ON DELETE CASCADE child)
    db.prepare(
      `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('entry-card-1', projectId, 'character', 'asset_card', 'Live Name', 'Live Content');
    db.prepare(
      `INSERT INTO closure_setting_link_document (project_id, entry_id, basis_json)
       VALUES (?, ?, ?)`,
    ).run(projectId, 'entry-card-1', '{"links":1}');

    // 3) All-PK composite table to verify ON CONFLICT DO NOTHING branch
    db.exec(
      'CREATE TABLE IF NOT EXISTS test_all_pk_join (left_id TEXT NOT NULL, right_id TEXT NOT NULL, PRIMARY KEY (left_id, right_id))',
    );
    db.prepare('INSERT INTO test_all_pk_join (left_id, right_id) VALUES (?, ?)').run('a', 'b');

    db.transaction(() => {
      restoreBackedUpSqliteRowsInTx(db, projectId, [
        {
          table: 'closure_world_slice',
          rows: [
            {
              id: 'ep-1:t1',
              project_id: projectId,
              story_time: 1,
              title: 'Slice 1',
              summary: 'restored-slice-summary',
              episode_id: 'ep-1',
            },
          ],
        },
        {
          table: 'closure_entry',
          rows: [
            {
              entry_id: 'entry-card-1',
              project_id: projectId,
              entry_type: 'character',
              source_kind: 'asset_card',
              name: 'Restored Name',
              body_text: 'Restored Content',
            },
          ],
        },
        {
          table: 'test_all_pk_join',
          rows: [
            { left_id: 'a', right_id: 'b' },
            { left_id: 'a', right_id: 'c' },
          ],
        },
      ]);
    })();

    // Parent rows were updated in place
    const slice = db
      .prepare('SELECT summary FROM closure_world_slice WHERE project_id = ? AND id = ?')
      .get(projectId, 'ep-1:t1') as { summary: string };
    expect(slice.summary).toBe('restored-slice-summary');
    const entry = db
      .prepare('SELECT name FROM closure_entry WHERE entry_id = ?')
      .get('entry-card-1') as { name: string };
    expect(entry.name).toBe('Restored Name');

    // Surviving ON DELETE CASCADE child rows MUST still exist!
    const survivingPatch = db
      .prepare('SELECT id FROM closure_world_patch WHERE id = ?')
      .get('patch-amend-1');
    expect(survivingPatch).toEqual({ id: 'patch-amend-1' });
    const survivingLink = db
      .prepare('SELECT entry_id FROM closure_setting_link_document WHERE entry_id = ?')
      .get('entry-card-1');
    expect(survivingLink).toEqual({ entry_id: 'entry-card-1' });

    // All-PK join table preserved existing row and inserted missing row
    const joinRows = db
      .prepare('SELECT left_id, right_id FROM test_all_pk_join ORDER BY right_id')
      .all();
    expect(joinRows).toEqual([
      { left_id: 'a', right_id: 'b' },
      { left_id: 'a', right_id: 'c' },
    ]);
  });

  // ── Item 2: Initial manifest.json persisted atomically BEFORE first destructive rmSync/DELETE ──
  it('Item 2: executeSafeDelete and executeChapterRollback write initial manifest.json BEFORE first destructive rmSync so mid-flight failure is restorable', async () => {
    const { projectPath, projectId } = createTestProject(workDir, 'proj-premanifest');
    const db = getDb();
    db.prepare(
      `INSERT INTO closure_chapter_summary (project_id, episode_id, summary, patch_rowid_high)
       VALUES (?, ?, ?, ?)`,
    ).run(projectId, 'ep-2', '第二章摘要备份', 1);

    const opId = 'del_premanifest_1';
    const expectedManifestPath = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'trash',
      opId,
      'manifest.json',
    );
    let manifestExistedBeforeRm = false;
    let initialManifestSnapshot: TrashManifest | null = null;

    fixture.rmSyncIntercept = (target) => {
      if (target.endsWith('ch-002.md')) {
        manifestExistedBeforeRm = existsSync(expectedManifestPath);
        if (manifestExistedBeforeRm) {
          initialManifestSnapshot = JSON.parse(
            readFileSync(expectedManifestPath, 'utf8'),
          ) as TrashManifest;
        }
        throw new Error('simulated-io-fault-mid-delete');
      }
    };

    await expect(
      executeSafeDelete({
        projectPath,
        target: { kind: 'chapter', id: 'ch-002' },
        operationId: opId,
      }),
    ).rejects.toThrow('simulated-io-fault-mid-delete');

    expect(manifestExistedBeforeRm).toBe(true);
    expect(initialManifestSnapshot).not.toBeNull();
    expect(
      initialManifestSnapshot!.backedUpFiles.some(
        (f) => f.relativePath === 'chapters/ch-002.md' && f.existed,
      ),
    ).toBe(true);
    expect(
      initialManifestSnapshot!.backedUpSqliteRows.some(
        (g) => g.table === 'closure_chapter_summary',
      ),
    ).toBe(true);

    fixture.rmSyncIntercept = null;
    const listed = await listTrashEntries({ projectPath });
    expect(listed.entries.some((e) => e.opId === opId)).toBe(true);

    // Same verification for executeChapterRollback
    const rbOpId = 'rb_premanifest_1';
    const expectedRbManifestPath = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'trash',
      rbOpId,
      'manifest.json',
    );
    let rbManifestBeforeRm = false;
    fixture.rmSyncIntercept = (target) => {
      if (target.endsWith('ch-002.md')) {
        rbManifestBeforeRm = existsSync(expectedRbManifestPath);
        throw new Error('simulated-rollback-fault');
      }
    };

    await expect(
      executeChapterRollback({
        projectPath,
        chapterId: 'ch-002',
        operationId: rbOpId,
      }),
    ).rejects.toThrow('simulated-rollback-fault');

    expect(rbManifestBeforeRm).toBe(true);
    fixture.rmSyncIntercept = null;
    const listedAfterRb = await listTrashEntries({ projectPath });
    expect(listedAfterRb.entries.some((e) => e.opId === rbOpId)).toBe(true);
    const restoreRes = await restoreTrashEntry({ projectPath, opId: rbOpId });
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.restored).toBe(true);
    expect(readFileSync(path.join(projectPath, 'chapters', 'ch-002.md'), 'utf8')).toContain(
      '第二章正文',
    );
  });

  // ── Item 3: createMilestoneCheckpoint runs inside withProjectLock AFTER validation ──
  it('Item 3: createMilestoneCheckpoint is skipped on rejected operations and runs inside withProjectLock on accepted operations', async () => {
    const { projectPath, projectId } = createTestProject(workDir, 'proj-lock-ckpt');

    // 1) Rejected executeChapterRollback (non-latest chapter) -> ZERO checkpoint calls
    const rbRejected = await executeChapterRollback({ projectPath, chapterId: 'ch-001' });
    expect(rbRejected.ok).toBe(false);
    expect(rbRejected.error).toBe('chapter-rollback-requires-latest-chapter');
    expect(fixture.checkpointCalls).toHaveLength(0);

    // 2) Rejected executeSafeDelete (visual_asset blocked by backlink without forceHardConflicts) -> ZERO checkpoint calls
    upsertVisualAsset({
      projectId,
      assetId: 'va-blocked-1',
      relativePath: 'assets/images/blocked.png',
      sha256: 'a'.repeat(64),
      mimeType: 'image/png',
      byteLength: 128,
      width: 512,
      height: 512,
      ratingScope: 'general',
    });
    bindVisualAssetUse({
      projectId,
      assetId: 'va-blocked-1',
      target: { kind: 'project-cover', subjectId: projectId, slot: 'cover' },
    });
    const delBlocked = await executeSafeDelete({
      projectPath,
      target: { kind: 'visual_asset', id: 'va-blocked-1' },
      forceHardConflicts: false,
    });
    expect(delBlocked.ok).toBe(false);
    expect(fixture.checkpointCalls).toHaveLength(0);

    // 3) Rejected restoreTrashEntry (restorable: false) -> ZERO checkpoint calls
    const nonRestorableOp = 'op_non_restorable';
    const trashDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'trash', nonRestorableOp);
    mkdirSync(trashDir, { recursive: true });
    writeFileSync(
      path.join(trashDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        opId: nonRestorableOp,
        createdAt: new Date().toISOString(),
        restorable: false,
        operationKind: 'safe_delete',
        projectId,
        target: { kind: 'workbench_draft', id: 'draft-1' },
        summaryZh: '不可恢复测试',
        backedUpFiles: [],
        backedUpSqliteRows: [],
        removedRefs: [],
        updatedRefs: [],
      }),
      'utf8',
    );
    const restoreRejected = await restoreTrashEntry({ projectPath, opId: nonRestorableOp });
    expect(restoreRejected.ok).toBe(false);
    expect(restoreRejected.error).toBe(`trash-entry-not-restorable:${nonRestorableOp}`);
    expect(fixture.checkpointCalls).toHaveLength(0);

    // 4) Accepted executeChapterRollback + restoreTrashEntry -> checkpoint invoked WHILE lockHeld === true
    const rbOk = await executeChapterRollback({
      projectPath,
      chapterId: 'ch-002',
      operationId: 'rb_ok_lock',
    });
    expect(rbOk.ok).toBe(true);
    expect(fixture.checkpointCalls).toHaveLength(1);
    expect(fixture.checkpointCalls[0]!.lockHeld).toBe(true);

    const restoreOk = await restoreTrashEntry({ projectPath, opId: 'rb_ok_lock' });
    expect(restoreOk.ok).toBe(true);
    expect(fixture.checkpointCalls).toHaveLength(2);
    expect(fixture.checkpointCalls[1]!.lockHeld).toBe(true);
    expect(
      (loadProject(projectPath)?.novel?.chapters ?? []).some((c: any) => c.id === 'ch-002'),
    ).toBe(true);
  });

  // ── Item 4: visual_asset full-alias unbind + material backs up & restores closure_craft_distill ──
  it('Item 4: force-deleting visual_asset unbinds all aliases and deleting material backs up & restores closure_craft_distill', async () => {
    const { projectPath, projectId } = createTestProject(workDir, 'proj-alias-distill');
    const db = getDb();

    // 4A) visual_asset with backlinks registered under BOTH canonical assetId AND relativePath alias
    const relImg = 'assets/images/hero-alias.png';
    upsertVisualAsset({
      projectId,
      assetId: 'va-canonical-1',
      relativePath: relImg,
      sha256: 'b'.repeat(64),
      mimeType: 'image/png',
      byteLength: 128,
      width: 512,
      height: 512,
      ratingScope: 'general',
    });
    bindVisualAssetUse({
      projectId,
      useId: 'use-by-id',
      assetId: 'va-canonical-1',
      target: { kind: 'project-cover', subjectId: projectId, slot: 'cover' },
    });
    bindVisualAssetUse({
      projectId,
      useId: 'use-by-alias',
      assetId: relImg,
      target: { kind: 'chapter-passage-illustration', subjectId: 'ch-001', slot: 'slot-1' },
    });

    const vaDel = await executeSafeDelete({
      projectPath,
      target: { kind: 'visual_asset', id: 'va-canonical-1' },
      forceHardConflicts: true,
      operationId: 'del_va_aliases',
    });
    expect(vaDel.ok).toBe(true);
    expect(vaDel.applied).toBe(true);
    // Both canonical and alias backlinks must be unbound
    expect(listBacklinksForAsset(projectId, 'va-canonical-1')).toHaveLength(0);
    expect(listBacklinksForAsset(projectId, relImg)).toHaveLength(0);

    // Restoring recovers both backlinks (canonical assetId + relativePath alias)
    const vaRestore = await restoreTrashEntry({ projectPath, opId: 'del_va_aliases' });
    expect(vaRestore.ok).toBe(true);
    expect(listBacklinksForAsset(projectId, 'va-canonical-1')).toHaveLength(1);
    expect(listBacklinksForAsset(projectId, relImg)).toHaveLength(2);

    // 4B) material delete backs up and deletes closure_craft_distill in same transaction, and restore brings it back
    const matId = 'mat-000000000001';
    db.prepare(
      `INSERT INTO closure_material (material_id, scope, project_id, kind, name, source_path, format, provenance_json, quality_json, chapters_json, chunk_spans_json, content_hash, char_count, status)
       VALUES (?, 'project', ?, 'prose', 'sample', 'materials/sample.txt', 'txt', '{}', '{}', '[]', '[]', ?, 10, 'ready')`,
    ).run(matId, projectId, sha256Prefixed('hello'));
    db.prepare(
      `INSERT INTO closure_craft_distill (material_id, content_hash, derived_hash, status, stats_json, updated_at_ms)
       VALUES (?, ?, ?, 'done', '{"cards":3}', 12345)`,
    ).run(matId, sha256Prefixed('hello'), sha256Prefixed('derived'));

    const matDel = await executeSafeDelete({
      projectPath,
      target: { kind: 'material', id: matId },
      operationId: 'del_mat_distill',
    });
    expect(matDel.ok).toBe(true);
    expect(
      db.prepare('SELECT 1 FROM closure_material WHERE material_id = ?').get(matId),
    ).toBeUndefined();
    expect(
      db.prepare('SELECT 1 FROM closure_craft_distill WHERE material_id = ?').get(matId),
    ).toBeUndefined();

    const matManifest = JSON.parse(
      readFileSync(
        path.join(
          projectPath,
          WORKSPACE_DIRECTORY_NAME,
          'trash',
          'del_mat_distill',
          'manifest.json',
        ),
        'utf8',
      ),
    ) as TrashManifest;
    expect(
      matManifest.backedUpSqliteRows.some(
        (g) => g.table === 'closure_craft_distill' && g.rows.length === 1,
      ),
    ).toBe(true);

    const matRestore = await restoreTrashEntry({ projectPath, opId: 'del_mat_distill' });
    expect(matRestore.ok).toBe(true);
    expect(
      db
        .prepare('SELECT status, stats_json FROM closure_craft_distill WHERE material_id = ?')
        .get(matId),
    ).toEqual({
      status: 'done',
      stats_json: '{"cards":3}',
    });
  });

  // ── Item 6: Attachment derivation provenance supports multi-version (v1 + v2 -> v3 refresh) ──
  it('Item 6: parseInboxDoc allows v3 refresh when disk derived .md matches v2 entry in multi-version attachment-meta.json', async () => {
    const { projectPath } = createTestProject(workDir, 'proj-attach-v3');
    mkdirSync(path.join(projectPath, 'inbox'), { recursive: true });
    writeFileSync(path.join(projectPath, 'inbox', 'notes.docx'), Buffer.from('docx-v3-bytes'));

    const v1Text = '第一版解析内容。';
    const v2Text = '第二版解析内容。';
    const v3Text = '第三版全新解析内容。';
    writeFileSync(path.join(projectPath, 'inbox', 'notes.md'), v2Text, 'utf8');

    const metaFile = attachmentMetaPath(projectPath);
    mkdirSync(path.dirname(metaFile), { recursive: true });
    writeFileSync(
      metaFile,
      JSON.stringify({
        entries: [
          {
            contentHash: sha256Prefixed(v1Text),
            lastSeenPath: 'inbox/notes.md',
            derivedOf: 'inbox/notes.docx',
            description: 'v1',
            generatedAt: 1000,
            sample: v1Text,
          },
          {
            contentHash: sha256Prefixed(v2Text),
            lastSeenPath: 'inbox/notes.md',
            derivedOf: 'inbox/notes.docx',
            description: 'v2',
            generatedAt: 2000,
            sample: v2Text,
          },
        ],
      }),
      'utf8',
    );

    const inboxIpc = createInboxAttachmentIpc({
      extractDocx: async () => v3Text,
      notify: vi.fn(),
    });
    const res = await inboxIpc.parseInboxDoc({ projectPath, filePath: 'inbox/notes.docx' });
    expect(res.ok).toBe(true);
    expect(readFileSync(path.join(projectPath, 'inbox', 'notes.md'), 'utf8')).toBe(v3Text);

    // Manually modified .md that matches neither v1 nor v2 must still be rejected
    writeFileSync(
      path.join(projectPath, 'inbox', 'notes.md'),
      '作者手改内容，未入溯源记录',
      'utf8',
    );
    const blocked = await inboxIpc.parseInboxDoc({ projectPath, filePath: 'inbox/notes.docx' });
    expect(blocked.ok).toBe(false);
  });

  // ── Item 7: Gemini ASR uses x-goog-api-key header + redacts raw & URL-encoded apiKey ──
  it('Item 7: Gemini online ASR sends x-goog-api-key header (not URL query) and redacts raw + URL-encoded apiKey in errors', async () => {
    const { projectPath } = createTestProject(workDir, 'proj-asr-redact');
    const mediaDir = path.join(projectPath, 'materials');
    mkdirSync(mediaDir, { recursive: true });
    const sourceAbsPath = path.join(mediaDir, 'clip.mp4');
    writeFileSync(sourceAbsPath, Buffer.from('fake-mp4'));

    const secretKey = 'AIzaSy+Secret/Key=999';
    const encodedSecretKey = encodeURIComponent(secretKey);
    const capturedRequests: Array<{ url: string; headers: Record<string, string> }> = [];

    const runProcessFn = vi.fn(async (_exe: string, args: string[]) => {
      const outPath = args[args.length - 1]!;
      writeFileSync(outPath, Buffer.from('fake-audio-bytes'));
      return { stdout: '', stderr: '' };
    });

    const readModelConfig = () =>
      ({
        keys: [
          {
            id: 'g-1',
            name: 'GeminiMain',
            protocol: 'google-generative-ai',
            apiKey: secretKey,
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            models: [{ id: 'gemini-2.5-flash', enabled: true }],
          },
        ],
      }) as any;

    // Case A: HTTP 403 echoing raw + URL-encoded apiKey
    const fetchErrBody = vi.fn(async (url: string, init?: RequestInit) => {
      const headersObj = Object.fromEntries(new Headers(init?.headers).entries());
      capturedRequests.push({ url, headers: headersObj });
      return new Response(
        `Invalid key ${secretKey} at https://example.test/?key=${encodedSecretKey}`,
        { status: 403 },
      );
    });

    let thrownMsg = '';
    try {
      await runAsrTranscribe(
        { projectPath, sourceAbsPath, sourceLabel: 'clip.mp4', mode: 'api' },
        { ffmpegPath: 'ffmpeg', runProcessFn, readModelConfig, fetchFn: fetchErrBody },
      );
    } catch (err) {
      thrownMsg = err instanceof Error ? err.message : String(err);
    }

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.url).not.toContain('?key=');
    expect(capturedRequests[0]!.url).not.toContain(secretKey);
    expect(capturedRequests[0]!.url).not.toContain(encodedSecretKey);
    expect(capturedRequests[0]!.headers['x-goog-api-key']).toBe(secretKey);
    expect(thrownMsg).toContain('[REDACTED]');
    expect(thrownMsg).not.toContain(secretKey);
    expect(thrownMsg).not.toContain(encodedSecretKey);

    // Case B: fetchFn throws an error containing raw + URL-encoded apiKey
    const fetchThrows = vi.fn(async () => {
      throw new Error(`network failure for ${secretKey} (${encodedSecretKey})`);
    });
    let thrownNetMsg = '';
    try {
      await runAsrTranscribe(
        { projectPath, sourceAbsPath, sourceLabel: 'clip.mp4', mode: 'api' },
        { ffmpegPath: 'ffmpeg', runProcessFn, readModelConfig, fetchFn: fetchThrows },
      );
    } catch (err) {
      thrownNetMsg = err instanceof Error ? err.message : String(err);
    }
    expect(thrownNetMsg).toContain('[REDACTED]');
    expect(thrownNetMsg).not.toContain(secretKey);
    expect(thrownNetMsg).not.toContain(encodedSecretKey);
  });

  // ── Item 8: materials:get returns transcriptMappingData for global & project subtitle materials ──
  it('Item 8: materials:get returns validated transcriptMappingData for global and project subtitle materials and null on traversal/corrupt', async () => {
    const { projectPath, projectId } = createTestProject(workDir, 'proj-mat-get');
    const globalRoot = getGlobalMaterialsRoot();
    const projectMatRoot = path.join(projectPath, 'materials');
    mkdirSync(globalRoot, { recursive: true });
    mkdirSync(projectMatRoot, { recursive: true });

    const db = getDb();
    const insertSubtitleMaterial = async (opts: {
      materialId: string;
      scope: 'global' | 'project';
      root: string;
      projectId: string | null;
      overrideMappingPath?: string;
      corruptMapping?: boolean;
      omitMapping?: boolean;
      deleteRawArtifact?: boolean;
      corruptRawArtifact?: boolean;
    }) => {
      const cues = [{ startMs: 1000, endMs: 2500, text: '先压后扬。' }];
      const raw = createTranscriptRevision({
        sourceByteHash: sha256Prefixed(`raw-${opts.materialId}`),
        format: 'srt',
        cues,
        notes: [],
        calibrated: true,
      });
      const persist = (w: { relativePath: string; content: string }) =>
        persistTranscriptArtifact(opts.root, w);
      const rawRef = await saveRawTranscript(opts.materialId, raw, persist);
      const ref = opts.omitMapping
        ? undefined
        : await saveTranscriptMapping(raw, rawRef, '先营造落差，再兑现回报。', true, persist);

      if (opts.corruptMapping && ref?.mappingArtifact) {
        writeFileSync(path.join(opts.root, ref.mappingArtifact), '{not-valid-json', 'utf8');
      }
      if (opts.deleteRawArtifact && rawRef.rawArtifact) {
        fs.rmSync(path.join(opts.root, rawRef.rawArtifact), { force: true });
      }
      if (opts.corruptRawArtifact && rawRef.rawArtifact) {
        writeFileSync(path.join(opts.root, rawRef.rawArtifact), '{corrupt-raw-json', 'utf8');
      }

      const transcriptEvidence = ref
        ? {
            ...ref,
            ...(opts.overrideMappingPath ? { mappingArtifact: opts.overrideMappingPath } : {}),
          }
        : undefined;

      const material: Material = {
        materialId: opts.materialId,
        scope: opts.scope,
        projectId: opts.projectId,
        kind: 'prose',
        name: opts.materialId,
        format: 'srt',
        provenance: {
          medium: 'video',
          tier: 'unspecified',
          sourcePath:
            opts.scope === 'global'
              ? `global/materials/${opts.materialId}.srt`
              : `materials/${opts.materialId}.srt`,
          via: 'builtin-subtitle',
          extractor: 'builtin-text',
          ingestedAt: '2026-11-26T00:00:00.000Z',
          author: null,
          lang: null,
          originDate: null,
          description: null,
          url: null,
        },
        quality: {
          ok: true,
          scanned: false,
          nonUtf8: false,
          parseNotes: [],
          charCount: 12,
          chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
          ...(transcriptEvidence ? { transcriptEvidence } : {}),
        },
        chapters: [],
        chunkSpans: [],
        contentHash: sha256Prefixed('先压后扬。'),
        status: 'ready',
      };

      db.prepare(
        `INSERT INTO closure_material (material_id, scope, project_id, kind, name, source_path, format, provenance_json, quality_json, chapters_json, chunk_spans_json, content_hash, char_count, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        material.materialId,
        material.scope,
        material.projectId,
        material.kind,
        material.name,
        material.provenance.sourcePath,
        material.format,
        JSON.stringify(material.provenance),
        JSON.stringify(material.quality),
        '[]',
        '[]',
        material.contentHash,
        material.quality.charCount,
        material.status,
      );
      return { raw, ref };
    };

    const gValid = await insertSubtitleMaterial({
      materialId: 'mat-aaaaaaaaaaaa',
      scope: 'global',
      root: globalRoot,
      projectId: null,
    });
    const pValid = await insertSubtitleMaterial({
      materialId: 'mat-bbbbbbbbbbbb',
      scope: 'project',
      root: projectMatRoot,
      projectId,
    });
    await insertSubtitleMaterial({
      materialId: 'mat-cccccccccccc',
      scope: 'global',
      root: globalRoot,
      projectId: null,
      overrideMappingPath: '../escape.json',
    });
    await insertSubtitleMaterial({
      materialId: 'mat-dddddddddddd',
      scope: 'global',
      root: globalRoot,
      projectId: null,
      corruptMapping: true,
    });
    await insertSubtitleMaterial({
      materialId: 'mat-eeeeeeeeeeee',
      scope: 'global',
      root: globalRoot,
      projectId: null,
      omitMapping: true,
    });
    await insertSubtitleMaterial({
      materialId: 'mat-ffffffffffff',
      scope: 'global',
      root: globalRoot,
      projectId: null,
      deleteRawArtifact: true,
    });
    await insertSubtitleMaterial({
      materialId: 'mat-111111111111',
      scope: 'project',
      root: projectMatRoot,
      projectId,
      corruptRawArtifact: true,
    });

    const handlers = createMaterialIpcHandlers();

    // 1) Global subtitle material returns valid transcriptMappingData with calibrated + cueIds
    const globalDetail = await handlers.getMaterial({ materialId: 'mat-aaaaaaaaaaaa' });
    expect(globalDetail?.transcriptMappingData).toBeTruthy();
    const parsedGlobal = derivedTranscriptMappingSchema.safeParse(
      globalDetail!.transcriptMappingData,
    );
    expect(parsedGlobal.success).toBe(true);
    expect(globalDetail!.transcriptMappingData!.calibrated).toBe(true);
    expect(globalDetail!.transcriptMappingData!.cueIds).toEqual(
      gValid.raw.cues.map((c) => c.cueId),
    );

    // 2) Project subtitle material also returns valid transcriptMappingData
    const projectDetail = await handlers.getMaterial({ materialId: 'mat-bbbbbbbbbbbb', projectId });
    expect(projectDetail?.transcriptMappingData).toBeTruthy();
    expect(
      derivedTranscriptMappingSchema.safeParse(projectDetail!.transcriptMappingData).success,
    ).toBe(true);
    expect(projectDetail!.transcriptMappingData!.cueIds).toEqual(
      pValid.raw.cues.map((c) => c.cueId),
    );

    // 3) Path traversal -> safe null
    const traversalDetail = await handlers.getMaterial({ materialId: 'mat-cccccccccccc' });
    expect(traversalDetail?.transcriptMappingData).toBeNull();

    // 4) Corrupt JSON -> safe null
    const corruptDetail = await handlers.getMaterial({ materialId: 'mat-dddddddddddd' });
    expect(corruptDetail?.transcriptMappingData).toBeNull();

    // 5) No mappingArtifact -> omitted (undefined)
    const plainDetail = await handlers.getMaterial({ materialId: 'mat-eeeeeeeeeeee' });
    expect(plainDetail?.transcriptMappingData).toBeUndefined();

    // 6) P2-1 Fail-Closed: declared rawArtifact missing on disk -> null (never return unvalidated mapping)
    const missingRawDetail = await handlers.getMaterial({ materialId: 'mat-ffffffffffff' });
    expect(missingRawDetail?.transcriptMappingData).toBeNull();

    // 7) P2-1 Fail-Closed: declared rawArtifact corrupt on disk -> null
    const corruptRawDetail = await handlers.getMaterial({
      materialId: 'mat-111111111111',
      projectId,
    });
    expect(corruptRawDetail?.transcriptMappingData).toBeNull();
  });
});
