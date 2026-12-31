import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { SHOWCASE_SANDBOX_SUBDIR } from '@closure/shell-core/core/showcaseSandboxPolicy';
import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  clearChapterDerivationStale,
  markChapterDerivationStale,
  readChapterDerivationStateMapReadOnly,
} from '@closure/storage-engine/db/chapterDerivationState';
import { MENTION_SYNOPSIS_STALE_NOTE } from '@closure/storage-engine/db/mentionLedgerRepository';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = vi.hoisted(() => {
  const fsMod = process.getBuiltinModule('node:fs');
  const pathMod = process.getBuiltinModule('node:path');
  const osMod = process.getBuiltinModule('node:os');
  return fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'closure-stale-summary-home-'));
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => TEST_HOME };
  return { ...redirected, default: redirected };
});

import {
  clearChapterStaleAfterReExtractBestEffort,
  listStaleChaptersForProject,
} from '../../main/ipc/closureChainIpc';
import { inspectAndCleanChapterSummaryForClear } from '../../main/ipc/chapterStaleSummaryHelper';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { rmBestEffort } from '../piDurable/piDurableFixture';

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
afterAll(() => {
  try {
    closeDb();
  } catch {
    /* ignore */
  }
  rmBestEffort(TEST_HOME);
});

function createProject(name: string): { projectDir: string; projectId: string } {
  const projectDir = mkdtempSync(path.join(tmpdir(), 'closure-stale-summary-'));
  allowPath(projectDir);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  cleanup.push(() => {
    try {
      closeDb();
    } catch {
      /* ignore */
    }
    revokePath(projectDir);
    rmBestEffort(projectDir);
  });
  const doc = createEmptyProjectDocument(name);
  doc.episode_outlines = [
    { id: 'ep-1', index: 0, title: '第一集', summary: '开篇', sceneRefs: [] },
    { id: 'ep-2', index: 1, title: '第二集', summary: '推进', sceneRefs: [] },
    { id: 'ep-3', index: 2, title: '第三集', summary: '转折', sceneRefs: [] },
    { id: 'ep-4', index: 3, title: '第四集', summary: '冲突', sceneRefs: [] },
    { id: 'ep-5', index: 4, title: '第五集', summary: '破局', sceneRefs: [] },
  ] as never;
  doc.novel = {
    ...(doc.novel ?? {}),
    chapters: [
      {
        id: 'ch03',
        title: '第三章',
        sort_order: 2,
        sections: [{ id: 's3', sort_order: 0, content_file: 'chapters/ch03.md' }],
      },
      {
        id: 'ch04',
        title: '第四章',
        sort_order: 3,
        sections: [{ id: 's4', sort_order: 0, content_file: 'chapters/ch04.md' }],
      },
      {
        id: 'ch05',
        title: '第五章',
        sort_order: 4,
        sections: [{ id: 's5', sort_order: 0, content_file: 'chapters/ch05.md' }],
      },
    ],
  } as never;
  saveProject(projectDir, doc);
  getDb();
  const projectId = ensureProject({
    name,
    type: 'novel',
    localFingerprint: path.resolve(projectDir),
    path: path.resolve(projectDir),
  }).projectId;
  return { projectDir, projectId };
}

describe('chapter stale state & summary verification guard (Wave #30-B)', () => {
  it('blocks stale clear when summary is missing or degraded and surfaces summary-missing in listStaleChaptersForProject', async () => {
    const { projectDir, projectId } = createProject('Summary Missing Guard');
    // ch03 absent (unwritten), ch05 frontmatter-only (unwritten), ch04 written prose.
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch05.md'),
      '---\ntitle: 第五章\n---\n   \n',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch04.md'),
      '# 第四章\n\n他踏过石桥，回头望向灯塔。\n',
      'utf8',
    );

    // Bug B-2: even with a legacy cleared watermark, listStaleChaptersForProject flags ch04 and skips ch03/ch05.
    clearChapterDerivationStale(projectDir, 'ch04', { forceRecordClear: true });
    const staleMissing = await listStaleChaptersForProject(projectDir);
    expect(staleMissing.map((item) => item.chapterId)).toEqual(['ch04']);
    expect(staleMissing[0]?.staleReasons).toContain('summary-missing');

    // Bug B-1: clearChapterStaleAfterReExtractBestEffort refuses to clear ch04 while summary row is missing.
    await clearChapterStaleAfterReExtractBestEffort(projectDir, 'ch04');
    expect(readChapterDerivationStateMapReadOnly(projectDir).get('ch04')).toMatchObject({
      stale: true,
      reason: 'summary-missing',
    });

    // Unwritten empty chapter ch03 still clears cleanly.
    await clearChapterStaleAfterReExtractBestEffort(projectDir, 'ch03');
    expect(readChapterDerivationStateMapReadOnly(projectDir).get('ch03')).toMatchObject({
      stale: false,
      reason: 'cleared',
    });

    // Degraded summary note (besides MENTION_SYNOPSIS_STALE_NOTE) keeps ch04 stale with summary-degraded.
    getDb()
      .prepare(
        `INSERT INTO closure_chapter_summary
          (project_id, episode_id, episode_index, summary, token_estimate, truncated, patch_rowid_high, generation)
         VALUES (?, 'ep-4', 3, ?, 12, 0, 0, 1)`,
      )
      .run(
        projectId,
        JSON.stringify({
          episodeId: 'ep-4',
          episodeIndex: 3,
          truncated: false,
          degradedNote: `${MENTION_SYNOPSIS_STALE_NOTE}；摘要提取失败`,
        }),
      );
    await clearChapterStaleAfterReExtractBestEffort(projectDir, 'ch04');
    expect(readChapterDerivationStateMapReadOnly(projectDir).get('ch04')).toMatchObject({
      stale: true,
      reason: 'summary-degraded',
    });

    // Valid summary (or only MENTION_SYNOPSIS_STALE_NOTE) allows clean clear and empties stale list.
    getDb()
      .prepare(
        'UPDATE closure_chapter_summary SET summary = ? WHERE project_id = ? AND episode_id = ?',
      )
      .run(
        JSON.stringify({
          episodeId: 'ep-4',
          episodeIndex: 3,
          truncated: false,
          degradedNote: MENTION_SYNOPSIS_STALE_NOTE,
        }),
        projectId,
        'ep-4',
      );
    await clearChapterStaleAfterReExtractBestEffort(projectDir, 'ch04');
    expect(readChapterDerivationStateMapReadOnly(projectDir).get('ch04')).toMatchObject({
      stale: false,
      reason: 'cleared',
    });
    expect(await listStaleChaptersForProject(projectDir)).toEqual([]);
  });

  it('keeps 00000 showcase sandbox strictly read-only in clearChapterStaleAfterReExtractBestEffort and inspectAndCleanChapterSummaryForClear', async () => {
    const sandboxRoot = mkdtempSync(path.join(tmpdir(), 'closure-stale-sandbox-'));
    const sandboxDir = path.join(sandboxRoot, SHOWCASE_SANDBOX_SUBDIR);
    allowPath(sandboxDir);
    mkdirSync(path.join(sandboxDir, 'chapters'), { recursive: true });
    cleanup.push(() => {
      try {
        closeDb();
      } catch {
        /* ignore */
      }
      revokePath(sandboxDir);
      rmBestEffort(sandboxRoot);
    });
    const doc = createEmptyProjectDocument('Sandbox Showcase');
    doc.episode_outlines = [
      { id: 'ep-1', index: 0, title: '第一集', summary: '开篇', sceneRefs: [] },
    ] as never;
    doc.novel = {
      ...(doc.novel ?? {}),
      chapters: [
        {
          id: 'ch01',
          title: '第一章',
          sort_order: 0,
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch01.md' }],
        },
      ],
    } as never;
    saveProject(sandboxDir, doc);
    writeFileSync(path.join(sandboxDir, 'chapters', 'ch01.md'), '# 第一章\n\n正文。\n', 'utf8');
    getDb();
    const projectId = ensureProject({
      name: 'Sandbox Showcase',
      type: 'novel',
      localFingerprint: path.resolve(sandboxDir),
      path: path.resolve(sandboxDir),
    }).projectId;
    const rawSummary = JSON.stringify({
      episodeId: 'ep-1',
      episodeIndex: 0,
      truncated: false,
      degradedNote: MENTION_SYNOPSIS_STALE_NOTE,
    });
    getDb()
      .prepare(
        `INSERT INTO closure_chapter_summary
          (project_id, episode_id, episode_index, summary, token_estimate, truncated, patch_rowid_high, generation)
         VALUES (?, 'ep-1', 0, ?, 10, 0, 0, 1)`,
      )
      .run(projectId, rawSummary);

    expect(await inspectAndCleanChapterSummaryForClear(sandboxDir, 'ch01')).toEqual({
      checkFailed: false,
    });
    await clearChapterStaleAfterReExtractBestEffort(sandboxDir, 'ch01');

    const stored = getDb()
      .prepare(
        'SELECT summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
      )
      .get(projectId, 'ep-1') as { summary: string };
    expect(stored.summary).toBe(rawSummary);
    expect(readChapterDerivationStateMapReadOnly(sandboxDir).get('ch01')).toBeUndefined();
  });

  it('fails closed on non-ENOENT prose read or path-guard errors when summary row is missing', async () => {
    const { projectDir } = createProject('Fail Closed IO Guard');
    // ch04 is a directory -> readFile throws EISDIR (non-ENOENT/ENOTDIR OS error).
    mkdirSync(path.join(projectDir, 'chapters', 'ch04.md'), { recursive: true });
    markChapterDerivationStale(projectDir, 'ch04', { reason: 'manual-edit' });

    expect(await inspectAndCleanChapterSummaryForClear(projectDir, 'ch04')).toEqual({
      checkFailed: true,
    });
    await clearChapterStaleAfterReExtractBestEffort(projectDir, 'ch04');
    expect(readChapterDerivationStateMapReadOnly(projectDir).get('ch04')).toMatchObject({
      stale: true,
      reason: 'manual-edit',
    });

    // listStaleChaptersForProject stays best-effort and does not throw on EISDIR.
    const listed = await listStaleChaptersForProject(projectDir);
    expect(listed.map((item) => item.chapterId)).toEqual(['ch04']);
    expect(listed[0]?.staleReasons).toContain('derivation-stale');
  });
});
