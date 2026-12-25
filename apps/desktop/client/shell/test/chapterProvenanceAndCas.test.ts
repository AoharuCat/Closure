import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  withChapterAuthorProvenance,
} from '@closure/shared-contracts';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('../main/fs/projectWatcher', () => ({
  watchProject: vi.fn(),
  unwatchProject: vi.fn(),
  unwatchProjectForPath: vi.fn(),
  registerSelfWrite: vi.fn(),
}));

import {
  AI_WRITE_COMMIT_MODES,
  ChapterCasConflictError,
  ChapterHumanLockedError,
  ChapterTrackWriteDeniedError,
  commitChapterDiskWriteSync,
  commitChapterWriteUnlocked,
  computeChapterContentHash,
} from '../main/fs/chapterCommitKernel';
import { closeProjectSqliteDatabase } from '@closure/storage-engine/db/projectDatabase';

const tempRoots: string[] = [];

function seedProject(opts?: {
  profile?: 'public_serialized' | 'dual_track_hybrid';
  isShowcase?: boolean;
}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-prov-cas-'));
  tempRoots.push(root);
  const projectDir = opts?.isShowcase
    ? path.join(root, 'showcase-sandbox', 'magical-girl-rice-shower')
    : path.join(root, 'book-prov');
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });

  const doc = {
    meta: {
      id: opts?.isShowcase ? '00000' : 'proj-prov-1',
      name: '手写锁与乐观锁测试书',
      type: 'novel',
      version: 1,
      created_at: '2026-12-20T00:00:00.000Z',
      updated_at: '2026-12-20T00:00:00.000Z',
    },
    ...(opts?.isShowcase ? { is_showcase_sandbox: true } : {}),
    storyboard: { scenes: [] },
    novel: {
      chapters: [
        {
          id: 'ch-0001',
          title: '第一章 雨夜码头',
          sort_order: 0,
          status: 'draft',
          word_count: 30,
          sections: [
            {
              id: 'sec-1',
              title: '第一节',
              sort_order: 0,
              content_file: 'chapters/ch-0001.md',
              word_count: 30,
            },
          ],
        },
        {
          id: 'ch-adult',
          title: '番外 成人锁定章',
          sort_order: 1,
          status: 'draft',
          distribution_mode: 'internal_unlocked',
          word_count: 30,
          sections: [
            {
              id: 'sec-2',
              title: '第一节',
              sort_order: 0,
              content_file: 'chapters/ch-adult.md',
              word_count: 30,
            },
          ],
        },
      ],
    },
  };
  writeFileSync(path.join(projectDir, 'project.yaml'), YAML.stringify(doc), 'utf8');
  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    `${JSON.stringify(
      createDefaultWritingRulesConfig({
        bookDistributionProfile: opts?.profile ?? 'public_serialized',
      }),
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-0001.md'),
    '---\norder: 0\n---\n\n# 第一章 雨夜码头\n\n第一段原稿内容。\n\n第二段原稿内容。\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-adult.md'),
    '---\norder: 1\nadult_only: true\nauthor_provenance: human_locked\n---\n\n# 番外 成人锁定章\n\n成人章内容。\n',
    'utf8',
  );
  return projectDir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempRoots.length > 0) {
    const root = tempRoots.pop()!;
    try {
      closeProjectSqliteDatabase(path.join(root, 'book-prov'));
    } catch {}
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {}
  }
});

describe('ChapterCommitKernel A3 provenance lock & CAS optimistic lock', () => {
  it('enforces gate priority: dual-track and 00000 sandbox reject before human_locked or CAS', async () => {
    const projectDir = seedProject({ profile: 'public_serialized' });
    const adultPath = path.join(projectDir, 'chapters', 'ch-adult.md');
    const adultBefore = readFileSync(adultPath, 'utf8');

    // All-ages track must never leak adult chapter's human_locked or CAS state
    await expect(
      commitChapterWriteUnlocked({
        projectPath: projectDir,
        chapterId: 'ch-adult',
        incomingContent: '# 越权尝试\n新内容',
        mode: 'agent_write',
        reason: 'test_side_channel',
        expectedContentHash:
          'sha256:0000000000000000000000000000000000000000000000000000000000000000',
        deferPostWriteEffects: true,
        snapshotLocalHistory: false,
      }),
    ).rejects.toThrow(ChapterTrackWriteDeniedError);

    expect(() =>
      commitChapterDiskWriteSync({
        projectPath: projectDir,
        chapterId: 'ch-adult',
        incomingContent: '# 越权同步尝试\n新内容',
        expectedContentHash: 'sha256:deadbeef',
      }),
    ).toThrow(ChapterTrackWriteDeniedError);
    expect(readFileSync(adultPath, 'utf8')).toBe(adultBefore);

    // 00000 showcase sandbox rejects before provenance lock
    const sandboxDir = seedProject({ isShowcase: true });
    const ch1Path = path.join(sandboxDir, 'chapters', 'ch-0001.md');
    writeFileSync(
      ch1Path,
      withChapterAuthorProvenance(readFileSync(ch1Path, 'utf8'), 'human_locked'),
      'utf8',
    );
    await expect(
      commitChapterWriteUnlocked({
        projectPath: sandboxDir,
        chapterId: 'ch-0001',
        incomingContent: '# 沙盒尝试\n正文',
        mode: 'agent_write',
        reason: 'test_sandbox',
        deferPostWriteEffects: true,
        snapshotLocalHistory: false,
      }),
    ).rejects.toThrow(/showcase-sandbox-readonly/);
    expect(() =>
      commitChapterDiskWriteSync({
        projectPath: sandboxDir,
        chapterId: 'ch-0001',
        incomingContent: '# 沙盒同步尝试\n正文',
      }),
    ).toThrow(/showcase-sandbox-readonly/);
  });

  it('blocks all AI write modes on human_locked chapters while allowing draft_autosave and swipe_switch', async () => {
    const projectDir = seedProject();
    const ch1Path = path.join(projectDir, 'chapters', 'ch-0001.md');
    const lockedContent = withChapterAuthorProvenance(
      readFileSync(ch1Path, 'utf8'),
      'human_locked',
    );
    writeFileSync(ch1Path, lockedContent, 'utf8');

    for (const mode of AI_WRITE_COMMIT_MODES) {
      const beforeHook = vi.fn();
      await expect(
        commitChapterWriteUnlocked({
          projectPath: projectDir,
          chapterId: 'ch-0001',
          incomingContent: '# AI 企图改写\n新正文',
          mode,
          reason: `test_${mode}`,
          expectedContentHash: 'sha256:stale-hash-should-not-win-over-lock',
          beforeDiskWrite: beforeHook,
          deferPostWriteEffects: true,
          snapshotLocalHistory: false,
        }),
      ).rejects.toThrow(ChapterHumanLockedError);
      expect(beforeHook).not.toHaveBeenCalled();
    }

    // Sync writer defaults to chain_accept and also enforces human_locked
    expect(() =>
      commitChapterDiskWriteSync({
        projectPath: projectDir,
        chapterId: 'ch-0001',
        incomingContent: '# 同步链覆盖\n正文',
      }),
    ).toThrow(ChapterHumanLockedError);
    expect(readFileSync(ch1Path, 'utf8')).toBe(lockedContent);

    // Human draft_autosave and swipe_switch are allowed
    const humanEdit = withChapterAuthorProvenance(
      '---\norder: 0\n---\n\n# 第一章 雨夜码头\n\n作者亲自精修的新段。\n',
      'human_locked',
    );
    const saved = await commitChapterWriteUnlocked({
      projectPath: projectDir,
      chapterId: 'ch-0001',
      incomingContent: humanEdit,
      mode: 'draft_autosave',
      reason: 'human_save',
      deferPostWriteEffects: true,
      snapshotLocalHistory: false,
    });
    expect(saved.contentHash).toBe(computeChapterContentHash(humanEdit));
    expect(readFileSync(ch1Path, 'utf8')).toBe(humanEdit);

    const swiped = await commitChapterWriteUnlocked({
      projectPath: projectDir,
      chapterId: 'ch-0001',
      incomingContent: '# 第一章 雨夜码头\n\n人工切换版本正文。\n',
      mode: 'swipe_switch',
      reason: 'human_swipe',
      deferPostWriteEffects: true,
      snapshotLocalHistory: false,
    });
    expect(swiped.writtenContent).toContain('author_provenance: human_locked');
    expect(swiped.writtenContent).toContain('人工切换版本正文');

    // Explicit allowLockedOverride permits intentional override
    const forced = commitChapterDiskWriteSync({
      projectPath: projectDir,
      chapterId: 'ch-0001',
      incomingContent: '# 第一章 强制覆写\n\n显式解锁写回。\n',
      allowLockedOverride: true,
    });
    expect(forced.contentHash).toBe(computeChapterContentHash(forced.writtenContent));
  });

  it('enforces CAS hash match and produces char-level 3-way merge previews on conflicts', async () => {
    const projectDir = seedProject();
    const ch1Path = path.join(projectDir, 'chapters', 'ch-0001.md');
    const baseContent = readFileSync(ch1Path, 'utf8');
    const baseHash = computeChapterContentHash(baseContent);

    // Matching expectedContentHash succeeds
    const concurrentHumanEdit = baseContent.replace('第一段原稿内容。', '第一段已被作者精修。');
    const firstCommit = await commitChapterWriteUnlocked({
      projectPath: projectDir,
      chapterId: 'ch-0001',
      incomingContent: concurrentHumanEdit,
      mode: 'draft_autosave',
      reason: 'human_edit_first',
      expectedContentHash: baseHash,
      deferPostWriteEffects: true,
      snapshotLocalHistory: false,
    });
    expect(firstCommit.contentHash).toBe(computeChapterContentHash(concurrentHumanEdit));

    // Stale hash with disjoint incoming edit -> CAS conflict with clean char_auto_merged preview
    const aiDisjointEdit = baseContent.replace('第二段原稿内容。', '第二段由 AI 润色。');
    let caughtDisjoint: unknown;
    try {
      await commitChapterWriteUnlocked({
        projectPath: projectDir,
        chapterId: 'ch-0001',
        incomingContent: aiDisjointEdit,
        mode: 'agent_write',
        reason: 'ai_stale_disjoint',
        preserveFrontmatter: false,
        expectedContentHash: baseHash,
        casBaseContent: baseContent,
        deferPostWriteEffects: true,
        snapshotLocalHistory: false,
      });
    } catch (err) {
      caughtDisjoint = err;
    }
    expect(caughtDisjoint).toBeInstanceOf(ChapterCasConflictError);
    const errDisjoint = caughtDisjoint as ChapterCasConflictError;
    expect(errDisjoint.code).toBe('chapter-cas-conflict');
    expect(errDisjoint.expectedContentHash).toBe(baseHash);
    expect(errDisjoint.actualContentHash).toBe(firstCommit.contentHash);
    expect(errDisjoint.mergePreview?.ok).toBe(true);
    expect(errDisjoint.mergePreview?.strategy).toBe('char_auto_merged');
    expect(errDisjoint.mergePreview?.mergedText).toContain('第一段已被作者精修。');
    expect(errDisjoint.mergePreview?.mergedText).toContain('第二段由 AI 润色。');
    expect(readFileSync(ch1Path, 'utf8')).toBe(concurrentHumanEdit);

    // Stale hash with overlapping edit -> CAS conflict with conflict windows
    const aiOverlapEdit = baseContent.replace('第一段原稿内容。', '第一段被 AI 改写为冲突版本。');
    let caughtOverlap: unknown;
    try {
      commitChapterDiskWriteSync({
        projectPath: projectDir,
        chapterId: 'ch-0001',
        incomingContent: aiOverlapEdit,
        preserveFrontmatter: false,
        expectedContentHash: baseHash,
        casBaseContent: baseContent,
      });
    } catch (err) {
      caughtOverlap = err;
    }
    expect(caughtOverlap).toBeInstanceOf(ChapterCasConflictError);
    const errOverlap = caughtOverlap as ChapterCasConflictError;
    expect(errOverlap.mergePreview?.ok).toBe(false);
    expect(errOverlap.mergePreview?.strategy).toBe('conflict');
    expect(errOverlap.mergePreview?.conflicts.length).toBeGreaterThan(0);
    expect(readFileSync(ch1Path, 'utf8')).toBe(concurrentHumanEdit);
  });
});
