import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeReadContext } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const {
  ipcHandlers,
  showOpenDialogMock,
  upsertAssetMock,
  reindexAssetMock,
  initRepoMock,
  trashItemMock,
} = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  showOpenDialogMock: vi.fn(),
  upsertAssetMock: vi.fn(),
  reindexAssetMock: vi.fn(async () => undefined),
  initRepoMock: vi.fn(async () => ({ initialized: true })),
  trashItemMock: vi.fn(async () => undefined),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => os.tmpdir(),
    isPackaged: false,
  },
  ipcMain: {
    handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, listener);
    }),
    on: vi.fn(),
    once: vi.fn(),
  },
  dialog: {
    showOpenDialog: showOpenDialogMock,
  },
  shell: {
    trashItem: trashItemMock,
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

vi.mock('../main/ipc/gitIpc', () => ({
  initRepo: initRepoMock,
  isGitRepo: vi.fn(() => false),
  statusCount: vi.fn(() => 0),
  createNode: vi.fn(),
  commitProjectCreateNode: vi.fn(async () => ({ committed: false })),
}));

vi.mock('../main/db/assetRepository', () => ({
  listAssets: vi.fn(() => []),
  upsertAsset: upsertAssetMock,
  updateAsset: vi.fn(),
  deleteAsset: vi.fn(),
}));

vi.mock('../main/db/closureIndexer', () => ({
  reindexAsset: reindexAssetMock,
  reindexAssetDelete: vi.fn(async () => undefined),
}));

import {
  allowPath,
  allowReadableStaticRoot,
  allowWritableProjectRoot,
  assertNotDangerousExecutableFile,
  assertNotInternalProjectMetadataPath,
  clearTransientFileGrants,
  isInternalProjectMetadataPath,
  issueTransientFileGrant,
  revokePath,
} from '../main/core/pathGuard';
import { handleToolExecute } from '../main/ipc/toolExecution';
import {
  chapterArchiveReadHandler,
  listFilesHandler,
  readFileHandler,
  searchHandler,
  writeFileHandler,
} from '../main/ipc/toolHandlers/fileHandlers';
import { chapterListHandler } from '../main/ipc/toolHandlers/chapterHandlers';
import { drawVariantsHandler } from '../main/ipc/toolHandlers/cocreationToolHandlers';
import { registerProjectFileIpc } from '../main/ipc/projectFileIpc';
import { registerProjectMetaIpc } from '../main/ipc/projectMetaIpc';
import { registerAssetIpc } from '../main/ipc/assetIpc';
import { isProjectLockHeld, withProjectLock } from '../main/fs/projectWriteLock';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { getDefaultDrawVariantsScheduler } from '@closure/desktop-agent';

const MAIN_FRAME = { isDestroyed: () => false };
const MAIN_EVENT = {
  sender: { id: 42, mainFrame: MAIN_FRAME, isDestroyed: () => false },
  senderFrame: MAIN_FRAME,
};

const AUTHORITATIVE_ALLOW_ADULT_SYMBOL = Symbol.for('closure.authoritativeAllowAdult');

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDualTrackProject(prefix: string): string {
  const projectDir = createTempDir(prefix);
  allowWritableProjectRoot(projectDir);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  mkdirSync(path.join(projectDir, 'materials'), { recursive: true });
  mkdirSync(path.join(projectDir, '.closure', 'chapter-archive', 'ep-public'), { recursive: true });
  mkdirSync(path.join(projectDir, '.closure', 'chapter-archive', 'ep-r18'), { recursive: true });

  writeFileSync(
    path.join(projectDir, 'project.yaml'),
    [
      'meta:',
      '  id: proj-dual-track',
      '  name: 双轨测试书',
      '  type: novel',
      '  version: 1',
      '  created_at: "2026-11-26T00:00:00.000Z"',
      '  updated_at: "2026-11-26T00:00:00.000Z"',
      'episode_outlines:',
      '  - id: ep-1',
      '    index: 0',
      '    title: 第一集',
      '  - id: ep-r18',
      '    index: 1',
      '    title: 暗线间章',
      '  - id: ep-public',
      '    index: 2',
      '    title: 公开主线',
      'novel:',
      '  chapters:',
      '    - id: ch-1',
      '      title: 第一章 序幕',
      '      sort_order: 0',
      '      episodeRefs: [ep-1]',
      '      distribution_mode: public_platform',
      '      sections:',
      '        - id: ch-1_s1',
      '          sort_order: 0',
      '          content_file: chapters/ch-1.md',
      '    - id: ch-r18',
      '      title: 间章 绝密暗线标题',
      '      sort_order: 1',
      '      episodeRefs: [ep-r18]',
      '      distribution_mode: internal_unlocked',
      '      sections:',
      '        - id: ch-r18_s1',
      '          sort_order: 0',
      '          content_file: chapters/ch-r18.md',
      '    - id: ch-public',
      '      title: 第二章 公开主线',
      '      sort_order: 2',
      '      episodeRefs: [ep-public]',
      '      distribution_mode: public_platform',
      '      sections:',
      '        - id: ch-public_s1',
      '          sort_order: 0',
      '          content_file: chapters/ch-public.md',
      'storyboard:',
      '  shots: []',
    ].join('\n'),
    'utf-8',
  );

  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'chapter-rule-overrides.json'),
    JSON.stringify({
      'ch-1': { distributionMode: 'public_platform' },
      'ch-r18': { distributionMode: 'internal_unlocked' },
      'ch-public': { distributionMode: 'public_platform' },
    }),
    'utf-8',
  );

  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-1.md'),
    '# 第一章 序幕\n\n普通公开首章正文。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-r18.md'),
    '# 间章 绝密暗线标题\n\nR18_SECRET_CHAPTER_BODY\n[ADULT_ONLY]\nR18_TAGGED_BLOCK_SECRET\n[/ADULT_ONLY]\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-public.md'),
    '# 第二章 公开主线\n\n公开主线正文。\n[ADULT_ONLY]\nSTRAY_PUBLIC_ADULT_BLOCK\n[/ADULT_ONLY]\n',
    'utf-8',
  );

  writeFileSync(
    path.join(projectDir, '.closure', 'chapter-archive', 'ep-public', 'research-brief.json'),
    JSON.stringify({ episodeId: 'ep-public', summary: 'PUBLIC_ARCHIVE_BRIEF' }),
    'utf-8',
  );
  // Deliberately omit ratingScope in JSON to verify episode-level dual-track authority!
  writeFileSync(
    path.join(projectDir, '.closure', 'chapter-archive', 'ep-r18', 'research-brief.json'),
    JSON.stringify({ episodeId: 'ep-r18', summary: 'SECRET_R18_ARCHIVE_BRIEF' }),
    'utf-8',
  );

  return projectDir;
}

function makeBoundedReadContext(
  projectDir: string,
  target: { chapterId: string; episodeId: string; targetOrdinal: number },
): NativeReadContext {
  return {
    version: 1,
    projectPath: projectDir,
    sessionId: 'sess-dual-track',
    workId: 'proj-dual-track',
    originalRequestId: 'req-dual-track',
    target: {
      chapterId: target.chapterId,
      episodeId: target.episodeId,
      targetOrdinal: target.targetOrdinal,
    },
    h: { kind: 'chapter-bounded', targetOrdinal: target.targetOrdinal, includeTargetPreEdit: true },
    t: { kind: 'unknown', reason: 'not-selected' },
    pov: { kind: 'author' },
    presentationOrder: {
      orderedEpisodeIds: ['ep-1', 'ep-r18', 'ep-public'],
      witnessSha256: 'c'.repeat(64),
    },
    provenance: { source: 'native-question', questionEntryId: 'q-1', answerEntryId: 'a-1' },
    contextSha256: 'a'.repeat(64),
  };
}

function makeWholeBookReadContext(projectDir: string): NativeReadContext {
  return {
    version: 1,
    projectPath: projectDir,
    sessionId: 'sess-dual-track',
    workId: 'proj-dual-track',
    originalRequestId: 'req-dual-track-wb',
    target: {},
    h: { kind: 'whole-book-author-plan' },
    t: { kind: 'unknown', reason: 'not-selected' },
    pov: { kind: 'author' },
    presentationOrder: {
      orderedEpisodeIds: ['ep-1', 'ep-r18', 'ep-public'],
      witnessSha256: 'd'.repeat(64),
    },
    provenance: { source: 'atlas', conversationId: 'conv-1', actionEntryId: 'act-1' },
    contextSha256: 'b'.repeat(64),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  ipcHandlers.clear();
  clearTransientFileGrants();
});

afterEach(() => {
  clearTransientFileGrants();
  for (const dir of tempDirs.splice(0)) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('Round 8 Shell Security Fixes', () => {
  describe('Macro P1-1: dual_track_hybrid cross-track R18 isolation', () => {
    it('Mechanism A + B: blocks chapter_read / review_existing_chapter / read_file / list_files / search / chapter_archive_read on public track and prevents queried chapter privilege escalation', async () => {
      const projectDir = createDualTrackProject('closure-r8-dual-track-');
      const abort = new AbortController().signal;
      const publicRc = makeBoundedReadContext(projectDir, {
        chapterId: 'ch-public',
        episodeId: 'ep-public',
        targetOrdinal: 2,
      });
      const r18Rc = makeBoundedReadContext(projectDir, {
        chapterId: 'ch-r18',
        episodeId: 'ep-r18',
        targetOrdinal: 1,
      });
      const wholeBookRc = makeWholeBookReadContext(projectDir);

      // 1. read_file / list_files / search under publicRc MUST exclude ch-r18 (computeChapterGateFromReadContext passes { projectDir })
      const pubReadR18 = await readFileHandler({
        params: { filePath: 'chapters/ch-r18.md' },
        projectDir,
        sessionId: 's-pub',
        abort,
        readContext: publicRc,
      });
      expect(pubReadR18.metadata?.ok).toBe(false);
      expect(pubReadR18.output).not.toContain('R18_SECRET_CHAPTER_BODY');
      expect(pubReadR18.output).not.toContain('R18_TAGGED_BLOCK_SECRET');

      const wholeBookReadR18 = await readFileHandler({
        params: { filePath: 'chapters/ch-r18.md' },
        projectDir,
        sessionId: 's-wb',
        abort,
        readContext: wholeBookRc,
      });
      expect(wholeBookReadR18.metadata?.ok).toBe(false);
      expect(wholeBookReadR18.output).not.toContain('R18_SECRET_CHAPTER_BODY');

      const pubList = await listFilesHandler({
        params: { dirPath: 'chapters' },
        projectDir,
        sessionId: 's-pub',
        abort,
        readContext: publicRc,
      });
      expect(pubList.output).toContain('ch-1.md');
      expect(pubList.output).toContain('ch-public.md');
      expect(pubList.output).not.toContain('ch-r18.md');

      const pubSearch = await searchHandler({
        params: { query: 'R18_SECRET_CHAPTER_BODY' },
        projectDir,
        sessionId: 's-pub',
        abort,
        readContext: publicRc,
      });
      expect(pubSearch.output).not.toContain('R18_SECRET_CHAPTER_BODY');
      expect(pubSearch.metadata?.count).toBe(0);

      // Legitimate adult-target session CAN read ch-r18 and keeps [ADULT_ONLY]
      const adultReadR18 = await readFileHandler({
        params: { filePath: 'chapters/ch-r18.md' },
        projectDir,
        sessionId: 's-r18',
        abort,
        readContext: r18Rc,
      });
      expect(adultReadR18.output).toContain('R18_SECRET_CHAPTER_BODY');
      expect(adultReadR18.output).toContain('R18_TAGGED_BLOCK_SECRET');

      // 2. handleToolExecute: chapter_read & review_existing_chapter block ch-r18 on publicRc and never elevate AUTHORITATIVE_ALLOW_ADULT_SYMBOL
      const origReadCtx = nativeDialoguePorts.readNativeReadContext;
      try {
        nativeDialoguePorts.readNativeReadContext = vi.fn(async () => ({
          status: 'qualified' as const,
          context: publicRc,
        }));
        const ref = { sessionId: 's-pub', originalRequestId: 'req-pub-1' };

        const blockedChapterRead = await handleToolExecute({
          toolId: 'chapter_read',
          params: { chapterId: 'ch-r18' },
          projectDir,
          sessionId: 's-pub',
          abort,
          nativeTurnReference: ref,
        });
        expect(blockedChapterRead.metadata?.ok).toBe(false);
        expect(String(blockedChapterRead.metadata?.reason)).toContain('chapter-not-eligible');
        expect(blockedChapterRead.output).not.toContain('R18_SECRET_CHAPTER_BODY');

        const blockedReview = await handleToolExecute({
          toolId: 'review_existing_chapter',
          params: { chapterId: 'ch-r18' },
          projectDir,
          sessionId: 's-pub',
          abort,
          nativeTurnReference: ref,
        });
        expect(blockedReview.metadata?.ok).toBe(false);
        expect(String(blockedReview.metadata?.reason)).toContain('chapter-not-eligible');

        // Public session querying ch-r18 via list_files MUST NOT elevate AUTHORITATIVE_ALLOW_ADULT_SYMBOL
        const pubExecWithR18Param = await handleToolExecute({
          toolId: 'list_files',
          params: { dirPath: 'chapters', chapterId: 'ch-r18' },
          projectDir,
          sessionId: 's-pub',
          abort,
          nativeTurnReference: ref,
        });
        expect(
          (pubExecWithR18Param as unknown as Record<symbol, unknown>)[
            AUTHORITATIVE_ALLOW_ADULT_SYMBOL
          ],
        ).toBe(false);

        // Legitimate adult session querying ch-r18 succeeds and stamps AUTHORITATIVE_ALLOW_ADULT_SYMBOL = true
        nativeDialoguePorts.readNativeReadContext = vi.fn(async () => ({
          status: 'qualified' as const,
          context: r18Rc,
        }));
        const adultExecR18 = await handleToolExecute({
          toolId: 'read_file',
          params: { filePath: 'chapters/ch-r18.md' },
          projectDir,
          sessionId: 's-r18',
          abort,
          nativeTurnReference: { sessionId: 's-r18', originalRequestId: 'req-r18-1' },
        });
        expect(adultExecR18.output).toContain('R18_TAGGED_BLOCK_SECRET');
        expect(
          (adultExecR18 as unknown as Record<symbol, unknown>)[AUTHORITATIVE_ALLOW_ADULT_SYMBOL],
        ).toBe(true);
      } finally {
        nativeDialoguePorts.readNativeReadContext = origReadCtx;
      }

      // 3. chapterArchiveReadHandler: publicRc MUST NOT elevate when querying episodeId='ep-r18'
      const pubArchiveR18 = await chapterArchiveReadHandler({
        params: { episodeId: 'ep-r18' },
        projectDir,
        sessionId: 's-pub',
        abort,
        readContext: publicRc,
      });
      expect(pubArchiveR18.metadata?.ok).toBe(false);
      expect(pubArchiveR18.metadata?.reason).toBe('rating-track-restricted');
      expect(pubArchiveR18.output).not.toContain('SECRET_R18_ARCHIVE_BRIEF');

      const pubArchiveList = await chapterArchiveReadHandler({
        params: {},
        projectDir,
        sessionId: 's-pub',
        abort,
        readContext: publicRc,
      });
      expect(pubArchiveList.metadata?.ok).toBe(true);
      expect(pubArchiveList.output).toContain('ep-public');
      expect(pubArchiveList.output).not.toContain('ep-r18');

      // Legitimate adult-target session CAN read ep-r18 archive
      const adultArchiveR18 = await chapterArchiveReadHandler({
        params: { episodeId: 'ep-r18' },
        projectDir,
        sessionId: 's-r18',
        abort,
        readContext: r18Rc,
      });
      expect(adultArchiveR18.metadata?.ok).toBe(true);
      expect(adultArchiveR18.output).toContain('SECRET_R18_ARCHIVE_BRIEF');
    });

    it('Same-domain gap 1: chapterListHandler hides internal_unlocked chapters on public / untargeted / missing readContext, and shows them on adult track', async () => {
      const projectDir = createDualTrackProject('closure-r8-chlist-');
      const abort = new AbortController().signal;
      const publicRc = makeBoundedReadContext(projectDir, {
        chapterId: 'ch-public',
        episodeId: 'ep-public',
        targetOrdinal: 2,
      });
      const r18Rc = makeBoundedReadContext(projectDir, {
        chapterId: 'ch-r18',
        episodeId: 'ep-r18',
        targetOrdinal: 1,
      });
      const wholeBookRc = makeWholeBookReadContext(projectDir);

      for (const rc of [publicRc, wholeBookRc, undefined]) {
        const res = await chapterListHandler({
          params: {},
          projectDir,
          sessionId: 's-pub',
          abort,
          ...(rc ? { readContext: rc } : {}),
        });
        expect(res.output).toContain('ch-1.md');
        expect(res.output).toContain('ch-public.md');
        expect(res.output).not.toContain('ch-r18.md');
        expect(res.output).not.toContain('绝密暗线标题');
      }

      // Adult-target session targeting ch-r18 sees ch-1 and ch-r18 (within bounded horizon ordinal 1)
      const adultList = await chapterListHandler({
        params: {},
        projectDir,
        sessionId: 's-r18',
        abort,
        readContext: r18Rc,
      });
      expect(adultList.output).toContain('ch-1.md');
      expect(adultList.output).toContain('ch-r18.md');
      expect(adultList.output).toContain('绝密暗线标题');
      expect(adultList.output).not.toContain('ch-public.md');
    });

    it('Same-domain gap 2: draw_variants(action=inspect) enforces ctx.readContext ceiling and drawSessionId/chapterId ownership', async () => {
      const projectDir = createDualTrackProject('closure-r8-draw-inspect-');
      const abort = new AbortController().signal;
      const publicRc = makeBoundedReadContext(projectDir, {
        chapterId: 'ch-public',
        episodeId: 'ep-public',
        targetOrdinal: 2,
      });
      const r18Rc = makeBoundedReadContext(projectDir, {
        chapterId: 'ch-r18',
        episodeId: 'ep-r18',
        targetOrdinal: 1,
      });

      const adultDraw = await getDefaultDrawVariantsScheduler().draw({
        projectPath: projectDir,
        targetChapterId: 'ch-r18',
        basePrompt: '暗线成人抽卡',
        directions: [
          { label: 'A', stylePrompt: '细腻' },
          { label: 'B', stylePrompt: '浓烈' },
        ],
        effectiveRatingTrack: 'dual_track_adult',
        requireAdultTrack: true,
        generator: async ({ direction }) => `[${direction.label}] DRAW_R18_SECRET_TEXT`,
      });

      // Public session passing adult chapterId='ch-r18' MUST NOT elevate!
      const pubEscalationAttempt = await drawVariantsHandler({
        projectDir,
        sessionId: 's-pub',
        abort,
        readContext: publicRc,
        params: {
          action: 'inspect',
          drawSessionId: adultDraw.drawSessionId,
          chapterId: 'ch-r18',
        },
      });
      expect(pubEscalationAttempt.metadata?.ok).toBe(false);
      expect(pubEscalationAttempt.metadata?.reason).toBe('rating-track-blocked');
      expect(pubEscalationAttempt.output).not.toContain('DRAW_R18_SECRET_TEXT');

      // Missing readContext passing adult chapterId='ch-r18' MUST Fail-Closed on dual_track_hybrid!
      const noRcEscalationAttempt = await drawVariantsHandler({
        projectDir,
        sessionId: 's-norc',
        abort,
        params: {
          action: 'inspect',
          drawSessionId: adultDraw.drawSessionId,
          chapterId: 'ch-r18',
        },
      });
      expect(noRcEscalationAttempt.metadata?.ok).toBe(false);
      expect(noRcEscalationAttempt.metadata?.reason).toBe('rating-track-blocked');
      expect(noRcEscalationAttempt.output).not.toContain('DRAW_R18_SECRET_TEXT');

      // Legitimate adult session with mismatched chapterId MUST be rejected
      const mismatchedChapter = await drawVariantsHandler({
        projectDir,
        sessionId: 's-r18',
        abort,
        readContext: r18Rc,
        params: {
          action: 'inspect',
          drawSessionId: adultDraw.drawSessionId,
          chapterId: 'ch-public',
        },
      });
      expect(mismatchedChapter.metadata?.ok).toBe(false);
      expect(mismatchedChapter.metadata?.reason).toBe('draw-session-chapter-mismatch');
      expect(mismatchedChapter.output).not.toContain('DRAW_R18_SECRET_TEXT');

      // Legitimate adult session with matching chapterId succeeds
      const legitimateAdultInspect = await drawVariantsHandler({
        projectDir,
        sessionId: 's-r18',
        abort,
        readContext: r18Rc,
        params: {
          action: 'inspect',
          drawSessionId: adultDraw.drawSessionId,
          chapterId: 'ch-r18',
        },
      });
      expect(legitimateAdultInspect.metadata?.ok).toBe(true);
      expect(legitimateAdultInspect.output).toContain('DRAW_R18_SECRET_TEXT');
    });
  });

  describe('Macro P1-2: block .git/.closure/.orison in projectFileIpc & agent write_file + dangerous executables in write_file', () => {
    it('assertNotInternalProjectMetadataPath blocks nested/mixed-case/trailing-dot .git/.closure/.orison and allows .gitignore & normal files', () => {
      const proj = createTempDir('closure-r8-guard-');
      expect(
        isInternalProjectMetadataPath(path.join(proj, '.git', 'hooks', 'pre-commit'), proj),
      ).toBe(true);
      expect(
        isInternalProjectMetadataPath(path.join(proj, 'sub', '.CLOSURE', 'db.sqlite'), proj),
      ).toBe(true);
      expect(isInternalProjectMetadataPath(path.join(proj, '.Orison.', 'secret.json'), proj)).toBe(
        true,
      );
      expect(isInternalProjectMetadataPath(path.join(proj, '.gitignore'), proj)).toBe(false);
      expect(isInternalProjectMetadataPath(path.join(proj, 'chapters', 'ch-1.md'), proj)).toBe(
        false,
      );
      expect(() =>
        assertNotInternalProjectMetadataPath(path.join(proj, '.git', 'config'), proj),
      ).toThrow(/internal project metadata/i);
      expect(() => assertNotDangerousExecutableFile(path.join(proj, 'run.ps1'))).toThrow(
        /dangerous executable/i,
      );
    });

    it('all 8 projectFileIpc write/create/rename/delete/move/import handlers block .git/.closure/.orison while allowing normal files', async () => {
      const projectDir = createTempDir('closure-r8-fileipc-');
      const sourceDir = createTempDir('closure-r8-fileipc-src-');
      allowWritableProjectRoot(projectDir);
      mkdirSync(path.join(projectDir, '.git', 'hooks'), { recursive: true });
      mkdirSync(path.join(projectDir, '.closure'), { recursive: true });
      mkdirSync(path.join(projectDir, 'notes'), { recursive: true });
      writeFileSync(path.join(projectDir, 'project.yaml'), 'meta:\n  name: test\n', 'utf-8');
      writeFileSync(path.join(projectDir, '.git', 'config'), '[core]\n', 'utf-8');
      writeFileSync(path.join(projectDir, '.closure', 'state.json'), '{}', 'utf-8');
      writeFileSync(path.join(projectDir, 'notes', 'normal.md'), 'hello', 'utf-8');

      const srcTxt = path.join(sourceDir, 'ref.txt');
      writeFileSync(srcTxt, 'reference text', 'utf-8');
      const grant = issueTransientFileGrant(srcTxt, {
        purpose: 'import-file',
        maxUses: 4,
        senderId: 42,
      });

      registerProjectFileIpc({ trashItem: trashItemMock });

      const writeFile = ipcHandlers.get('project:write-file')!;
      const createEntry = ipcHandlers.get('project:create-entry')!;
      const renameEntry = ipcHandlers.get('project:rename-entry')!;
      const deleteEntry = ipcHandlers.get('project:delete-entry')!;
      const moveFile = ipcHandlers.get('project:move-file')!;
      const deleteFile = ipcHandlers.get('project:delete-file')!;
      const importFiles = ipcHandlers.get('project:import-files')!;
      const importBuffers = ipcHandlers.get('project:import-file-buffers')!;

      await expect(
        writeFile(MAIN_EVENT, path.join(projectDir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh'),
      ).rejects.toThrow(/internal project metadata/i);
      await expect(
        writeFile(MAIN_EVENT, path.join(projectDir, '.CLOSURE', 'x.txt'), 'x'),
      ).rejects.toThrow(/internal project metadata/i);
      await expect(
        createEntry(MAIN_EVENT, path.join(projectDir, '.orison', 'new.md'), false),
      ).rejects.toThrow(/internal project metadata/i);
      await expect(
        renameEntry(
          MAIN_EVENT,
          path.join(projectDir, '.git', 'config'),
          path.join(projectDir, 'notes', 'stolen.txt'),
        ),
      ).rejects.toThrow(/internal project metadata/i);
      await expect(
        renameEntry(
          MAIN_EVENT,
          path.join(projectDir, 'notes', 'normal.md'),
          path.join(projectDir, '.closure', 'hijack.md'),
        ),
      ).rejects.toThrow(/internal project metadata/i);
      await expect(
        deleteEntry(MAIN_EVENT, path.join(projectDir, '.closure', 'state.json')),
      ).rejects.toThrow(/internal project metadata/i);
      await expect(
        moveFile(MAIN_EVENT, projectDir, '.git/config', 'notes/moved.txt'),
      ).rejects.toThrow(/internal project metadata/i);
      await expect(
        moveFile(MAIN_EVENT, projectDir, 'notes/normal.md', '.orison/moved.md'),
      ).rejects.toThrow(/internal project metadata/i);
      await expect(deleteFile(MAIN_EVENT, projectDir, '.closure/state.json')).rejects.toThrow(
        /internal project metadata/i,
      );
      await expect(
        importFiles(MAIN_EVENT, projectDir, '.git/hooks', [grant.grantId]),
      ).rejects.toThrow(/internal project metadata/i);
      await expect(
        importBuffers(MAIN_EVENT, projectDir, '.closure', [
          { name: 'a.txt', bytes: Buffer.from('hi') },
        ]),
      ).rejects.toThrow(/internal project metadata/i);

      // Positive control: normal note write succeeds
      const okWrite = await writeFile(
        MAIN_EVENT,
        path.join(projectDir, 'notes', 'ok.md'),
        'safe prose',
      );
      expect(okWrite).toBe(true);
      expect(readFileSync(path.join(projectDir, 'notes', 'ok.md'), 'utf-8')).toBe('safe prose');
    });

    it('agent writeFileHandler blocks .git/.closure/.orison and dangerous executable extensions while allowing safe markdown', async () => {
      const projectDir = createTempDir('closure-r8-agent-write-');
      allowWritableProjectRoot(projectDir);
      const abort = new AbortController().signal;

      for (const forbidden of [
        '.git/hooks/post-checkout',
        '.closure/project.sqlite',
        'nested/.ORISON/meta.json',
        'scripts/payload.bat',
        'scripts/payload.ps1',
        'scripts/payload.cmd',
        'scripts/payload.exe',
        'scripts/payload.sh',
      ]) {
        await expect(
          writeFileHandler({
            params: { filePath: forbidden, content: 'evil' },
            projectDir,
            sessionId: 's-w',
            abort,
          }),
        ).rejects.toThrow(/internal project metadata|dangerous executable/i);
        expect(existsSync(path.join(projectDir, forbidden))).toBe(false);
      }

      const okRes = await writeFileHandler({
        params: { filePath: 'notes/outline-note.md', content: '# 笔记\n安全内容' },
        projectDir,
        sessionId: 's-w',
        abort,
      });
      expect(okRes.output).toContain('notes/outline-note.md');
      expect(readFileSync(path.join(projectDir, 'notes', 'outline-note.md'), 'utf-8')).toContain(
        '安全内容',
      );
    });
  });

  describe('Macro P1-3: project:load-meta & project:load-document are strictly read-only with zero disk side effects', () => {
    it('never renames/quarantines corrupt project.yaml and never writes project.yaml or deletes legacy project.json', async () => {
      registerProjectMetaIpc();
      const loadMeta = ipcHandlers.get('project:load-meta')!;
      const loadDoc = ipcHandlers.get('project:load-document')!;

      // 1. Corrupt project.yaml: both load-document and load-meta return null with ZERO disk mutation
      const corruptDir = createTempDir('closure-r8-corrupt-');
      allowPath(corruptDir);
      const corruptContent = 'meta:\n  id: [broken\n  :::bad-yaml';
      const corruptYamlPath = path.join(corruptDir, 'project.yaml');
      writeFileSync(corruptYamlPath, corruptContent, 'utf-8');

      expect(await loadDoc(MAIN_EVENT, corruptDir)).toBeNull();
      expect(await loadMeta(MAIN_EVENT, corruptDir)).toBeNull();
      expect(existsSync(corruptYamlPath)).toBe(true);
      expect(readFileSync(corruptYamlPath, 'utf-8')).toBe(corruptContent);
      expect(readdirSync(corruptDir)).toEqual(['project.yaml']);

      // 2. Legacy project.json only: load-meta parses in memory without creating project.yaml or deleting project.json
      const legacyDir = createTempDir('closure-r8-legacy-');
      allowPath(legacyDir);
      const legacyJsonPath = path.join(legacyDir, 'project.json');
      const legacyRaw = JSON.stringify({
        name: '老版本小说',
        type: 'novel',
        genre: '奇幻',
        projectId: '00099',
      });
      writeFileSync(legacyJsonPath, legacyRaw, 'utf-8');

      const metaResult = (await loadMeta(MAIN_EVENT, legacyDir)) as Record<string, unknown> | null;
      expect(metaResult).not.toBeNull();
      expect(metaResult?.name).toBe('老版本小说');
      expect(metaResult?.genre).toBe('奇幻');
      expect(metaResult?.projectId).toBe('00099');
      expect(existsSync(legacyJsonPath)).toBe(true);
      expect(readFileSync(legacyJsonPath, 'utf-8')).toBe(legacyRaw);
      expect(existsSync(path.join(legacyDir, 'project.yaml'))).toBe(false);

      // 3. Valid project.yaml: both return parsed data cleanly with zero writes
      const validDir = createDualTrackProject('closure-r8-valid-');
      const yamlBefore = readFileSync(path.join(validDir, 'project.yaml'), 'utf-8');
      const docResult = (await loadDoc(MAIN_EVENT, validDir)) as {
        meta?: { name?: string };
      } | null;
      const validMeta = (await loadMeta(MAIN_EVENT, validDir)) as { name?: string } | null;
      expect(docResult?.meta?.name).toBe('双轨测试书');
      expect(validMeta?.name).toBe('双轨测试书');
      expect(readFileSync(path.join(validDir, 'project.yaml'), 'utf-8')).toBe(yamlBefore);
    });
  });

  describe('Macro P2-1: asset:import-files enforces assertWritableSafePath & withProjectLock', () => {
    it('rejects read-only static root and executes mkdir/copy/upsert strictly under withProjectLock on writable project root', async () => {
      registerAssetIpc();
      const importAssets = ipcHandlers.get('asset:import-files')!;

      // 1. Read-only static root MUST be rejected before opening dialog
      const staticOnlyDir = createTempDir('closure-r8-static-asset-');
      allowReadableStaticRoot(staticOnlyDir);
      await expect(importAssets(MAIN_EVENT, staticOnlyDir, '00077')).rejects.toThrow(
        /outside writable scope/i,
      );
      expect(showOpenDialogMock).not.toHaveBeenCalled();

      // 2. Writable project root acquires withProjectLock around mkdir/copy/upsert and filters dangerous executables
      const projectDir = createTempDir('closure-r8-writable-asset-');
      const srcDir = createTempDir('closure-r8-asset-src-');
      allowWritableProjectRoot(projectDir);
      const imgSrc = path.join(srcDir, 'hero.png');
      const badSrc = path.join(srcDir, 'evil.exe');
      writeFileSync(imgSrc, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      writeFileSync(badSrc, 'MZ');

      showOpenDialogMock.mockResolvedValue({
        canceled: false,
        filePaths: [imgSrc, badSrc],
      });

      let lockWasHeldDuringUpsert = false;
      upsertAssetMock.mockImplementation(() => {
        lockWasHeldDuringUpsert = isProjectLockHeld(projectDir);
      });

      // Verify actual lock serialization: hold the project lock before calling importAssets
      const order: string[] = [];
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((resolve) => {
        void withProjectLock(projectDir, async () => {
          order.push('holder-acquired');
          resolve();
          await new Promise<void>((r) => {
            releaseHolder = r;
          });
          order.push('holder-releasing');
        });
      });
      await holderReady;

      const importPromise = (
        importAssets(MAIN_EVENT, projectDir, '00077') as Promise<string[]>
      ).then((res) => {
        order.push('import-finished');
        return res;
      });

      // Give microtasks/dialog a chance to reach withProjectLock; upsertAsset must NOT have run yet
      await new Promise((r) => setTimeout(r, 40));
      expect(upsertAssetMock).not.toHaveBeenCalled();
      expect(existsSync(path.join(projectDir, 'assets', 'images', 'hero.png'))).toBe(false);

      releaseHolder();
      const imported = await importPromise;

      expect(imported).toEqual(['assets/images/hero.png']);
      expect(existsSync(path.join(projectDir, 'assets', 'images', 'hero.png'))).toBe(true);
      expect(existsSync(path.join(projectDir, 'assets', 'images', 'evil.exe'))).toBe(false);
      expect(upsertAssetMock).toHaveBeenCalledTimes(1);
      expect(lockWasHeldDuringUpsert).toBe(true);
      expect(order).toEqual(['holder-acquired', 'holder-releasing', 'import-finished']);
    });
  });
});
