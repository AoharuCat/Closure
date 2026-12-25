import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

const mocks = vi.hoisted(() => ({
  homeDir: '',
  closeDurableStoreForProjectSpy: vi.fn<(projectPath: string) => number | undefined>(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => mocks.homeDir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => mocks.homeDir || os.tmpdir(),
    isPackaged: false,
    getVersion: () => '0.5.0',
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
  shell: { trashItem: vi.fn(async () => undefined) },
}));

vi.mock('../main/runtime/durableGatewayFacade', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/runtime/durableGatewayFacade')>();
  return {
    ...actual,
    closeDurableStoreForProject: (projectPath: string) => {
      mocks.closeDurableStoreForProjectSpy(projectPath);
      return actual.closeDurableStoreForProject(projectPath);
    },
  };
});

import { closeDb, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { MENTION_SYNOPSIS_STALE_NOTE } from '../main/db/mentionLedgerRepository';
import {
  _setCraftKbBundledDirForTest,
  _setCraftKbUserDirForTest,
  setActiveCraftKbLocale,
} from '../main/db/craftKbPaths';
import { listCraftKbDocs, readCraftKbDoc } from '../main/ipc/craftKbAndPresetHubIpc';
import {
  allowPath,
  assertExternalSaveDialogPath,
  getReadableStaticRoots,
  getRevealableRoots,
  getWritableProjectRoots,
  registerShowcaseWriteGuard,
} from '../main/core/pathGuard';
import {
  captureChapterFileHashSnapshot,
  reconcileDerivedIndexesAfterGitTransition,
} from '../main/ipc/gitRestoreCoordinator';
import { evaluateProjectPreWriteReadiness } from '../main/ipc/closureChainIpc';
import { releaseProjectHandles } from '../main/ipc/projectLifecycle';
import {
  __resetDurableGatewayFacadeForTest,
  closeAllDurableStores,
  closeDurableStoreForProject,
  durableGatewayOpenProjects,
  ensureDurableProjectStore,
  installDurableGatewayFacade,
} from '../main/runtime/durableGatewayFacade';
import { buildManuscriptVisualExport } from '../main/fs/manuscriptExportVisuals';

describe('Wave 5 Shell Infra Fixes (P0-01, P0-09, P1-02, P1-06)', () => {
  let tmpRoot = '';

  beforeEach(() => {
    closeDb();
    vi.clearAllMocks();
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w5-shell-infra-'));
    mocks.homeDir = path.join(tmpRoot, 'home');
    mkdirSync(mocks.homeDir, { recursive: true });
    allowPath(tmpRoot);
    getDb();
  });

  afterEach(() => {
    setActiveCraftKbLocale('zh-CN');
    _setCraftKbBundledDirForTest(undefined);
    _setCraftKbUserDirForTest(null);
    closeDb();
    if (tmpRoot && existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('P0-01: marks changed surviving chapters and all subsequent chapters stale, and clears world checkpoints unconditionally', async () => {
    const projectDir = path.join(tmpRoot, 'novel-git-stale');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    allowPath(projectDir);

    const reg = ensureProject({
      name: 'Git Stale Test',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });
    const doc = createEmptyProjectDocument('Git Stale Test', 'novel');
    doc.meta.project_id = reg.projectId;
    doc.episode_outlines = [
      { id: 'ep-1', index: 1, title: 'Ep 1', summary: '' } as any,
      { id: 'ep-2', index: 2, title: 'Ep 2', summary: '' } as any,
      { id: 'ep-3', index: 3, title: 'Ep 3', summary: '' } as any,
    ];
    doc.novel = {
      chapters: [
        {
          id: 'ch-1',
          title: 'Ch 1',
          sort_order: 1,
          word_count: 100,
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
        } as any,
        {
          id: 'ch-2',
          title: 'Ch 2',
          sort_order: 2,
          word_count: 100,
          sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md' }],
        } as any,
        {
          id: 'ch-3',
          title: 'Ch 3',
          sort_order: 3,
          word_count: 100,
          sections: [{ id: 's3', sort_order: 0, content_file: 'chapters/ch-3.md' }],
        } as any,
      ],
    } as any;
    saveProject(projectDir, doc);

    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-1.md'),
      '# Ch 1\nOriginal chapter 1',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-2.md'),
      '# Ch 2\nFuture timeline version',
      'utf8',
    );
    writeFileSync(path.join(projectDir, 'chapters', 'ch-3.md'), '# Ch 3\nChapter 3 text', 'utf8');

    const db = getDb();
    for (const [idx, epId] of (['ep-1', 'ep-2', 'ep-3'] as const).entries()) {
      db.prepare(
        `INSERT INTO closure_chapter_summary (project_id, episode_id, episode_index, story_time_end, summary, token_estimate, truncated, patch_rowid_high)
         VALUES (?, ?, ?, ?, ?, 10, 0, 1)`,
      ).run(reg.projectId, epId, idx + 1, idx + 1, JSON.stringify({ synopsis: `Summary ${epId}` }));
      db.prepare(
        `INSERT INTO closure_mention (project_id, episode_id, entry_id, presence, source, declared)
         VALUES (?, ?, ?, 'present', 'full', 1)`,
      ).run(reg.projectId, epId, 'hero-1');
    }
    db.prepare(
      `INSERT INTO closure_world_checkpoint (project_id, subject_id, at_story_time, state, issue_count, patch_rowid_high, patch_count_folded)
       VALUES (?, 'hero-1', 3, '{"alive":false}', 0, 1, 1)`,
    ).run(reg.projectId);

    const beforeHashes = captureChapterFileHashSnapshot(projectDir);
    // Simulate Git restore rolling ch-2 back to an earlier version while all 3 chapters still survive on disk
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-2.md'),
      '# Ch 2\nEarlier rolled-back version',
      'utf8',
    );

    const summary = await reconcileDerivedIndexesAfterGitTransition(projectDir, reg.projectId, {
      runStage2BReindex: false,
      previousChapterHashes: beforeHashes,
    });

    expect(summary.warnings).toEqual([]);
    expect(summary.clearedWorldCheckpoints).toBe(1);
    expect(summary.staledChapterIds.sort()).toEqual(['ch-2', 'ch-3']);
    expect(summary.staledChapterSummaries).toBe(2);
    expect(summary.staledMentions).toBe(2);

    // Checkpoints unconditionally cleared even though 0 chapters disappeared
    const ckptCount = (
      db
        .prepare('SELECT COUNT(*) AS c FROM closure_world_checkpoint WHERE project_id = ?')
        .get(reg.projectId) as { c: number }
    ).c;
    expect(ckptCount).toBe(0);

    // ep-1 remains untouched; ep-2 & ep-3 summaries marked stale + mentions degraded to conservative
    const s1 = JSON.parse(
      (
        db
          .prepare(
            'SELECT summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
          )
          .get(reg.projectId, 'ep-1') as { summary: string }
      ).summary,
    );
    const s2 = JSON.parse(
      (
        db
          .prepare(
            'SELECT summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
          )
          .get(reg.projectId, 'ep-2') as { summary: string }
      ).summary,
    );
    const s3 = JSON.parse(
      (
        db
          .prepare(
            'SELECT summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
          )
          .get(reg.projectId, 'ep-3') as { summary: string }
      ).summary,
    );
    expect(s1.degradedNote).toBeUndefined();
    expect(s2.degradedNote).toContain(MENTION_SYNOPSIS_STALE_NOTE);
    expect(s3.degradedNote).toContain(MENTION_SYNOPSIS_STALE_NOTE);

    const m1 = db
      .prepare(
        'SELECT source, declared FROM closure_mention WHERE project_id = ? AND episode_id = ?',
      )
      .get(reg.projectId, 'ep-1') as { source: string; declared: number };
    const m2 = db
      .prepare(
        'SELECT source, declared FROM closure_mention WHERE project_id = ? AND episode_id = ?',
      )
      .get(reg.projectId, 'ep-2') as { source: string; declared: number };
    const m3 = db
      .prepare(
        'SELECT source, declared FROM closure_mention WHERE project_id = ? AND episode_id = ?',
      )
      .get(reg.projectId, 'ep-3') as { source: string; declared: number };
    expect(m1).toEqual({ source: 'full', declared: 1 });
    expect(m2).toEqual({ source: 'conservative', declared: 0 });
    expect(m3).toEqual({ source: 'conservative', declared: 0 });

    // 3A-3: project.sqlite:chapter_derivation_state persists stale=true on ch-2 and ch-3 (not ch-1) without dirtying project.yaml
    const { isChapterDerivationStale } = await import('../main/db/chapterDerivationState');
    expect(isChapterDerivationStale(projectDir, 'ch-1')).toBe(false);
    expect(isChapterDerivationStale(projectDir, 'ch-2')).toBe(true);
    expect(isChapterDerivationStale(projectDir, 'ch-3')).toBe(true);
    const reloaded = loadProject(projectDir) as any;
    const byId = new Map((reloaded.novel.chapters as any[]).map((c) => [c.id, c]));
    expect(byId.get('ch-1')?.derivationStale).toBeUndefined();
    expect(byId.get('ch-2')?.derivationStale).toBeUndefined();
    expect(byId.get('ch-3')?.derivationStale).toBeUndefined();
  });

  it('P0-09: routes bundled craft-kb docs by active or explicit locale with en-US -> zh-CN fallback', () => {
    const bundledDir = path.join(tmpRoot, 'bundled-craft-kb');
    const userDir = path.join(tmpRoot, 'user-craft-kb');
    mkdirSync(path.join(bundledDir, 'character'), { recursive: true });
    mkdirSync(path.join(bundledDir, 'locales', 'ja-JP', 'character'), { recursive: true });
    mkdirSync(path.join(bundledDir, 'locales', 'en-US', 'character'), { recursive: true });
    mkdirSync(userDir, { recursive: true });

    writeFileSync(
      path.join(bundledDir, 'character', 'guide-a.md'),
      '---\nid: guide-a\ntitle: 中文指南 A\ncraft_type: character\nrating_scope: general\n---\n中文正文 A',
      'utf8',
    );
    writeFileSync(
      path.join(bundledDir, 'character', 'guide-b.md'),
      '---\nid: guide-b\ntitle: 中文指南 B\ncraft_type: character\nrating_scope: general\n---\n中文正文 B',
      'utf8',
    );
    writeFileSync(
      path.join(bundledDir, 'locales', 'ja-JP', 'character', 'guide-a.md'),
      '---\nid: guide-a\ntitle: 日本語ガイド A\ncraft_type: character\nrating_scope: general\n---\n日本語本文 A',
      'utf8',
    );
    writeFileSync(
      path.join(bundledDir, 'locales', 'en-US', 'character', 'guide-b.md'),
      '---\nid: guide-b\ntitle: English Guide B\ncraft_type: character\nrating_scope: general\n---\nEnglish body B',
      'utf8',
    );

    _setCraftKbBundledDirForTest(bundledDir);
    _setCraftKbUserDirForTest(userDir);

    // Explicit locale overrides default active zh-CN; missing ja-JP guide-b falls back to en-US
    const jaList = listCraftKbDocs({ locale: 'ja-JP' });
    const jaById = new Map(jaList.docs.map((d) => [d.id, d]));
    expect(jaById.get('guide-a')?.title).toBe('日本語ガイド A');
    expect(jaById.get('guide-a')?.relativePath).toBe('character/guide-a.md');
    expect(jaById.get('guide-b')?.title).toBe('English Guide B');

    // Switching activeCraftKbLocale also drives reads without explicit locale param
    setActiveCraftKbLocale('ja-JP');
    const readA = readCraftKbDoc({ id: 'guide-a' });
    expect(readA.found).toBe(true);
    expect(readA.doc?.title).toBe('日本語ガイド A');
    expect(readA.markdown).toContain('日本語本文 A');
  });

  it('P1-02: localizes EPUB3/DOCX visual exports, preserves chapterKind/displayNumber/volumeTitle, and formats Markdown cleanly', async () => {
    const projectDir = path.join(tmpRoot, 'export-i18n');
    mkdirSync(projectDir, { recursive: true });
    allowPath(projectDir);

    const chapters = [
      {
        id: 'ch-1',
        title: 'First Dawn',
        displayNumber: '1',
        chapterKind: 'mainline' as const,
        volumeTitle: 'Volume I: Awakening',
        body: '# First Dawn\n\nA **bold** move and *subtle* whisper.',
      },
      {
        id: 'ch-extra',
        title: 'Tea Time',
        displayNumber: '1',
        chapterKind: 'side_story' as const,
        body: '# Tea Time\n\nExtra scene.',
      },
    ];

    const epubRes = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: 'Starlight Chronicles',
      author: 'A. Author',
      locale: 'en-US',
      format: 'epub3',
      chapters,
    });
    const epubZip = await JSZip.loadAsync(epubRes.buffer!);
    const opf = await epubZip.file('OEBPS/content.opf')!.async('string');
    const nav = await epubZip.file('OEBPS/nav.xhtml')!.async('string');
    const ch1Xhtml = await epubZip.file('OEBPS/chapter-0001.xhtml')!.async('string');
    const ch2Xhtml = await epubZip.file('OEBPS/chapter-0002.xhtml')!.async('string');
    expect(opf).toContain('<dc:language>en-US</dc:language>');
    expect(nav).toContain('Table of Contents');
    expect(nav).toContain('Chapter 1 First Dawn');
    expect(nav).toContain('Extra 1 Tea Time');
    expect(ch1Xhtml).toContain('Volume I: Awakening');
    expect(ch1Xhtml).toContain('<strong>bold</strong>');
    expect(ch1Xhtml).toContain('<em>subtle</em>');
    expect(ch1Xhtml).not.toContain('**bold**');
    expect(ch2Xhtml).toContain('Extra 1 Tea Time');

    const docxRes = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: 'Starlight Chronicles',
      locale: 'en-US',
      format: 'docx',
      chapters,
    });
    const docxZip = await JSZip.loadAsync(docxRes.buffer!);
    const docXml = await docxZip.file('word/document.xml')!.async('string');
    const stylesXml = await docxZip.file('word/styles.xml')!.async('string');
    expect(stylesXml).toContain('w:styleId="Heading1"');
    expect(docXml).toContain('<w:pStyle w:val="Heading1"/>');
    expect(docXml).toContain('Chapter 1 First Dawn');
    expect(docXml).toContain('Extra 1 Tea Time');
    expect(docXml).toContain('<w:b/>');
    expect(docXml).toContain('<w:i/>');

    // NIT: txt export emits chapter.volumeTitle aligned with the other 4 export formats
    const txtRes = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: 'Starlight Chronicles',
      locale: 'en-US',
      format: 'txt',
      chapters,
    });
    expect(txtRes.ok).toBe(true);
    expect(txtRes.text).toContain('Volume I: Awakening');
    expect(txtRes.text).toContain('Chapter 1 First Dawn');
    expect(txtRes.text).toContain('Extra 1 Tea Time');
  });

  it('P1-1: clears stale derived world patches/slices/generations/feedback/summary entries and rolls back custom deltas for both modified surviving chapters and surviving chapters after a deleted chapter', async () => {
    const projectDir = path.join(tmpRoot, 'novel-git-world-purge');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    allowPath(projectDir);

    const reg = ensureProject({
      name: 'Git World Purge',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });
    const makeDoc = (includeCh2: boolean) => {
      const doc = createEmptyProjectDocument('Git World Purge', 'novel');
      doc.meta.project_id = reg.projectId;
      doc.episode_outlines = [
        { id: 'ep-1', index: 1, title: 'Ep 1', summary: '' } as any,
        ...(includeCh2 ? [{ id: 'ep-2', index: 2, title: 'Ep 2', summary: '' } as any] : []),
        { id: 'ep-3', index: 3, title: 'Ep 3', summary: '' } as any,
      ];
      doc.novel = {
        chapters: [
          {
            id: 'ch-1',
            title: 'Ch 1',
            sort_order: 1,
            word_count: 100,
            sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
          } as any,
          ...(includeCh2
            ? [
                {
                  id: 'ch-2',
                  title: 'Ch 2',
                  sort_order: 2,
                  word_count: 100,
                  sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md' }],
                } as any,
              ]
            : []),
          {
            id: 'ch-3',
            title: 'Ch 3',
            sort_order: 3,
            word_count: 100,
            sections: [{ id: 's3', sort_order: 0, content_file: 'chapters/ch-3.md' }],
          } as any,
        ],
      } as any;
      return doc;
    };
    saveProject(projectDir, makeDoc(true));
    writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), '# Ch 1\nOriginal 1', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch-2.md'), '# Ch 2\nFuture 2', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch-3.md'), '# Ch 3\nUnchanged 3', 'utf8');

    const db = getDb();
    const seedDerivedForAll = () => {
      db.prepare('DELETE FROM closure_world_patch WHERE project_id = ?').run(reg.projectId);
      db.prepare('DELETE FROM closure_world_slice WHERE project_id = ?').run(reg.projectId);
      db.prepare('DELETE FROM closure_world_generation WHERE project_id = ?').run(reg.projectId);
      db.prepare('DELETE FROM closure_feedback_ledger WHERE project_id = ?').run(reg.projectId);
      db.prepare('DELETE FROM closure_chapter_summary WHERE project_id = ?').run(reg.projectId);
      db.prepare(
        "DELETE FROM closure_entry WHERE project_id = ? AND source_kind = 'chapter_summary'",
      ).run(reg.projectId);
      db.prepare('DELETE FROM closure_world_custom_delta WHERE project_id = ?').run(reg.projectId);
      db.prepare('DELETE FROM closure_world_custom_row WHERE project_id = ?').run(reg.projectId);
      db.prepare('DELETE FROM closure_world_custom_table WHERE project_id = ?').run(reg.projectId);

      db.prepare(
        `INSERT INTO closure_world_custom_table (project_id, table_id, schema_json, updated_at)
         VALUES (?, 'inv', '{"name":"Inventory","mode":"free"}', datetime('now'))`,
      ).run(reg.projectId);
      db.prepare(
        `INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at)
         VALUES (?, 'inv', 'gold', '{"amount":300}', 0, datetime('now'))`,
      ).run(reg.projectId);

      for (const [idx, epId] of (['ep-1', 'ep-2', 'ep-3'] as const).entries()) {
        const num = idx + 1;
        const chId = `ch-${num}`;
        db.prepare(
          `INSERT INTO closure_chapter_summary (project_id, episode_id, episode_index, story_time_end, summary, token_estimate, truncated, patch_rowid_high)
           VALUES (?, ?, ?, ?, ?, 10, 0, 1)`,
        ).run(reg.projectId, epId, num, num, JSON.stringify({ synopsis: `Summary ${epId}` }));
        db.prepare(
          `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text)
           VALUES (?, ?, 'chapter_summary', 'chapter_summary', ?, ?)`,
        ).run(
          `${reg.projectId}:${epId}#summary`,
          reg.projectId,
          `Sum ${epId}`,
          `Recall text ${epId}`,
        );
        db.prepare(
          `INSERT INTO closure_feedback_ledger (project_id, episode_id, artifact_key, payload, produced_at)
           VALUES (?, ?, 'arc', '{"ok":true}', datetime('now'))`,
        ).run(reg.projectId, epId);
        db.prepare(
          `INSERT INTO closure_world_generation (project_id, episode_id, generation, status, zero_event, axis_outcomes_json, created_at_ms)
           VALUES (?, ?, 1, 'published', 0, '{}', 1000)`,
        ).run(reg.projectId, epId);
        db.prepare(
          `INSERT INTO closure_world_slice (id, project_id, story_time, title, episode_id)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(`slice-${epId}`, reg.projectId, num, `Slice ${epId}`, epId);
        db.prepare(
          `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source)
           VALUES (?, ?, ?, 'hero-1', 'hp', 'replace', ?, 'entity', 'derived')`,
        ).run(`patch-derived-${epId}`, `slice-${epId}`, reg.projectId, String(num * 10));
        db.prepare(
          `INSERT INTO closure_world_custom_delta (id, project_id, table_id, row_id, story_time, chapter_id, episode_id, op_json, before_json, after_json, source, created_at)
           VALUES (?, ?, 'inv', 'gold', ?, ?, ?, '{"op":"update"}', ?, ?, 'derived', datetime('now'))`,
        ).run(
          `delta-${epId}`,
          reg.projectId,
          num,
          chId,
          epId,
          JSON.stringify([{ rowKey: 'gold', values: { amount: (num - 1) * 100 } }]),
          JSON.stringify([{ rowKey: 'gold', values: { amount: num * 100 } }]),
        );
      }
      // Also attach a manual amendment to ep-2 slice to verify amendments survive while derived patches are purged
      db.prepare(
        `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source)
         VALUES ('patch-amend-ep-2', 'slice-ep-2', ?, 'hero-1', 'title', 'replace', '"Knight"', 'entity', 'amendment')`,
      ).run(reg.projectId);
    };

    // Scenario A: Surviving chapter ch-2 modified -> ch-2 & ch-3 stale; ep-1 preserved; amendment kept
    seedDerivedForAll();
    const beforeHashesA = captureChapterFileHashSnapshot(projectDir);
    writeFileSync(path.join(projectDir, 'chapters', 'ch-2.md'), '# Ch 2\nRolled-back 2', 'utf8');
    const summaryA = await reconcileDerivedIndexesAfterGitTransition(projectDir, reg.projectId, {
      runStage2BReindex: false,
      previousChapterHashes: beforeHashesA,
    });
    expect(summaryA.staledChapterIds.sort()).toEqual(['ch-2', 'ch-3']);
    const remainingPatchesA = (
      db
        .prepare('SELECT id FROM closure_world_patch WHERE project_id = ? ORDER BY id')
        .all(reg.projectId) as Array<{ id: string }>
    ).map((r) => r.id);
    expect(remainingPatchesA).toEqual(['patch-amend-ep-2', 'patch-derived-ep-1']);
    const remainingSlicesA = (
      db
        .prepare('SELECT id FROM closure_world_slice WHERE project_id = ? ORDER BY id')
        .all(reg.projectId) as Array<{ id: string }>
    ).map((r) => r.id);
    expect(remainingSlicesA).toEqual(['slice-ep-1', 'slice-ep-2']);
    const remainingGensA = (
      db
        .prepare(
          'SELECT episode_id FROM closure_world_generation WHERE project_id = ? ORDER BY episode_id',
        )
        .all(reg.projectId) as Array<{ episode_id: string }>
    ).map((r) => r.episode_id);
    expect(remainingGensA).toEqual(['ep-1']);
    const remainingLedgerA = (
      db
        .prepare(
          'SELECT episode_id FROM closure_feedback_ledger WHERE project_id = ? ORDER BY episode_id',
        )
        .all(reg.projectId) as Array<{ episode_id: string }>
    ).map((r) => r.episode_id);
    expect(remainingLedgerA).toEqual(['ep-1']);
    const remainingSumEntriesA = (
      db
        .prepare(
          "SELECT entry_id FROM closure_entry WHERE project_id = ? AND source_kind = 'chapter_summary'",
        )
        .all(reg.projectId) as Array<{ entry_id: string }>
    ).map((r) => r.entry_id);
    expect(remainingSumEntriesA).toEqual([`${reg.projectId}:ep-1#summary`]);
    const goldAfterA = JSON.parse(
      (
        db
          .prepare(
            "SELECT data_json FROM closure_world_custom_row WHERE project_id = ? AND table_id = 'inv' AND row_id = 'gold'",
          )
          .get(reg.projectId) as { data_json: string }
      ).data_json,
    );
    expect(goldAfterA).toEqual({ amount: 100 });

    // Scenario B: ch-2 deleted while ch-1 & ch-3 survive with UNCHANGED bytes -> ch-3 cascades stale!
    saveProject(projectDir, makeDoc(true));
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-2.md'),
      '# Ch 2\nExists before delete',
      'utf8',
    );
    seedDerivedForAll();
    const beforeHashesB = captureChapterFileHashSnapshot(projectDir);
    rmSync(path.join(projectDir, 'chapters', 'ch-2.md'));
    saveProject(projectDir, makeDoc(false));
    const summaryB = await reconcileDerivedIndexesAfterGitTransition(projectDir, reg.projectId, {
      runStage2BReindex: false,
      previousChapterHashes: beforeHashesB,
    });
    expect(summaryB.staledChapterIds).toEqual(['ch-3']);
    const remainingGensB = (
      db
        .prepare(
          'SELECT episode_id FROM closure_world_generation WHERE project_id = ? ORDER BY episode_id',
        )
        .all(reg.projectId) as Array<{ episode_id: string }>
    ).map((r) => r.episode_id);
    expect(remainingGensB).toEqual(['ep-1']);
    const remainingSlicesB = (
      db
        .prepare('SELECT id FROM closure_world_slice WHERE project_id = ? ORDER BY id')
        .all(reg.projectId) as Array<{ id: string }>
    ).map((r) => r.id);
    expect(remainingSlicesB).toEqual(['slice-ep-1', 'slice-ep-2']); // ep-2 slice retained only for its manual amendment; ep-3 purged
    const remainingSumEntriesB = (
      db
        .prepare(
          "SELECT entry_id FROM closure_entry WHERE project_id = ? AND source_kind = 'chapter_summary'",
        )
        .all(reg.projectId) as Array<{ entry_id: string }>
    ).map((r) => r.entry_id);
    expect(remainingSumEntriesB).toEqual([`${reg.projectId}:ep-1#summary`]);
    const goldAfterB = JSON.parse(
      (
        db
          .prepare(
            "SELECT data_json FROM closure_world_custom_row WHERE project_id = ? AND table_id = 'inv' AND row_id = 'gold'",
          )
          .get(reg.projectId) as { data_json: string }
      ).data_json,
    );
    expect(goldAfterB).toEqual({ amount: 100 });
    const { isChapterDerivationStale } = await import('../main/db/chapterDerivationState');
    expect(isChapterDerivationStale(projectDir, 'ch-1')).toBe(false);
    expect(isChapterDerivationStale(projectDir, 'ch-3')).toBe(true);
    const reloadedB = loadProject(projectDir) as any;
    const byIdB = new Map((reloadedB.novel.chapters as any[]).map((c) => [c.id, c]));
    expect(byIdB.get('ch-1')?.derivationStale).toBeUndefined();
    expect(byIdB.get('ch-3')?.derivationStale).toBeUndefined();
  });

  it('P1-2: skeleton outlineDepth still enforces protagonist/core-conflict readiness and forwards skipReadinessValve', async () => {
    const projectDir = path.join(tmpRoot, 'novel-skeleton-valve');
    mkdirSync(projectDir, { recursive: true });
    allowPath(projectDir);
    const doc = createEmptyProjectDocument('Skeleton Valve Book', 'novel') as any;
    doc.episode_outlines = [
      { id: 'ep-1', index: 0, title: 'Chapter 1', summary: 'Core beat summary for chapter 1' },
    ];
    doc.outline_v2 = { central_conflict: '', main_goal: '', phases: [] };
    doc.asset_cards = [];
    saveProject(projectDir, doc);

    // skeleton mode MUST NOT skip missing protagonist card / central conflict
    const skeletonRes = await evaluateProjectPreWriteReadiness(projectDir, {
      episodeId: 'ep-1',
      outlineDepth: 'skeleton',
    });
    expect(skeletonRes.passed).toBe(false);
    expect(skeletonRes.failedChecks.some((c) => c.checkId === 'plot.episode_scenes')).toBe(false);
    expect(
      skeletonRes.failedChecks.some(
        (c) =>
          c.checkId.includes('protagonist') ||
          c.checkId.includes('conflict') ||
          c.checkId.includes('outline'),
      ),
    ).toBe(true);

    // Forwarding skipReadinessValve exempts plot.episode_scenes in check-prewrite-readiness
    const skipRes = await evaluateProjectPreWriteReadiness(projectDir, {
      episodeId: 'ep-1',
      skipReadinessValve: true,
    });
    expect(skipRes.failedChecks.some((c) => c.checkId === 'plot.episode_scenes')).toBe(false);
  });

  it('P1-3: releaseProjectHandles closes & evicts durableGateway runs.sqlite so subsequent rename/reopen succeeds without closed-handle error', async () => {
    const projectDir = path.join(tmpRoot, 'rename-handle-proj');
    mkdirSync(projectDir, { recursive: true });
    allowPath(projectDir);
    const resolvedDir = path.resolve(projectDir);
    const reg = ensureProject({
      name: 'Rename Handle Test',
      type: 'novel',
      localFingerprint: resolvedDir,
      path: resolvedDir,
    });

    __resetDurableGatewayFacadeForTest();
    installDurableGatewayFacade('record', {
      resolveProjectIdentity: () => ({ projectId: reg.projectId }),
    });
    try {
      expect(ensureDurableProjectStore(resolvedDir)).toBe(true);
      const handleBefore = durableGatewayOpenProjects().get(resolvedDir);
      expect(handleBefore?.db.open).toBe(true);

      await releaseProjectHandles(projectDir, 'rename', { registryId: reg.projectId });
      expect(mocks.closeDurableStoreForProjectSpy).toHaveBeenCalledWith(resolvedDir);
      expect(handleBefore?.db.open).toBe(false);
      expect(durableGatewayOpenProjects().has(resolvedDir)).toBe(false);

      // Reopening after rename must cleanly open a fresh open DB handle
      expect(ensureDurableProjectStore(resolvedDir)).toBe(true);
      const handleAfter = durableGatewayOpenProjects().get(resolvedDir);
      expect(handleAfter?.db.open).toBe(true);
      expect(handleAfter).not.toBe(handleBefore);

      // Even if a handle were closed externally without eviction, resolveEntryForEffect auto-reopens cleanly
      handleAfter!.close();
      expect(handleAfter!.db.open).toBe(false);
      expect(ensureDurableProjectStore(resolvedDir)).toBe(true);
      expect(durableGatewayOpenProjects().get(resolvedDir)?.db.open).toBe(true);

      expect(closeDurableStoreForProject(resolvedDir)).toBe(1);
    } finally {
      closeAllDurableStores();
      __resetDurableGatewayFacadeForTest();
    }
  });

  it('P1-5: assertExternalSaveDialogPath validates external PDF targets without mutating global pathGuard root sets', () => {
    const writableBefore = [...getWritableProjectRoots()];
    const readableBefore = [...getReadableStaticRoots()];
    const revealableBefore = [...getRevealableRoots()];

    const validPdf = path.join(tmpRoot, 'external-exports', 'book.pdf');
    const resolved = assertExternalSaveDialogPath(validPdf, { allowedExtensions: ['.pdf'] });
    expect(resolved.toLowerCase().endsWith('.pdf')).toBe(true);

    // Zero leakage into any global root Set
    expect([...getWritableProjectRoots()]).toEqual(writableBefore);
    expect([...getReadableStaticRoots()]).toEqual(readableBefore);
    expect([...getRevealableRoots()]).toEqual(revealableBefore);

    // Blocks .git internals, OS system directories, wrong extensions, and showcase sandbox guard
    expect(() =>
      assertExternalSaveDialogPath(path.join(tmpRoot, '.git', 'evil.pdf'), {
        allowedExtensions: ['.pdf'],
      }),
    ).toThrow(/protected-git-path/);
    expect(() =>
      assertExternalSaveDialogPath('C:\\Windows\\System32\\evil.pdf', {
        allowedExtensions: ['.pdf'],
      }),
    ).toThrow(/protected system directory/);
    expect(() =>
      assertExternalSaveDialogPath('C:\\Program Files\\Closure\\evil.pdf', {
        allowedExtensions: ['.pdf'],
      }),
    ).toThrow(/protected system directory/);
    expect(() =>
      assertExternalSaveDialogPath('/etc/evil.pdf', { allowedExtensions: ['.pdf'] }),
    ).toThrow(/protected system directory/);
    expect(() =>
      assertExternalSaveDialogPath(path.join(tmpRoot, 'evil.exe'), { allowedExtensions: ['.pdf'] }),
    ).toThrow(/extension not allowed/);

    const unregister = registerShowcaseWriteGuard((target) => {
      if (target.includes('showcase-00000')) throw new Error('showcase-sandbox-readonly');
    });
    try {
      expect(() =>
        assertExternalSaveDialogPath(path.join(tmpRoot, 'showcase-00000', 'book.pdf'), {
          allowedExtensions: ['.pdf'],
        }),
      ).toThrow(/showcase-sandbox-readonly/);
    } finally {
      unregister();
    }
  });
});
