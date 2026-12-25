import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  send: vi.fn(),
  showOpenDialog: vi.fn(),
  isDbOpen: vi.fn(() => false),
  listProjects: vi.fn<() => Array<{ projectId: string; path: string }>>(() => []),
  upsertAsset: vi.fn(),
  reindexAsset: vi.fn(async () => undefined),
  // lint:apply-fix 8-hook spies
  snapshotToLocalHistory: vi.fn(),
  registerSelfWrite: vi.fn(),
  syncChapterMetaInProjectDocumentUnlocked: vi.fn(async () => true),
  publishDerivedSourceFileBestEffort: vi.fn(async () => undefined),
  markImportedChapterStaleNoLlm: vi.fn(async () => undefined),
  reportChapterFileWritten: vi.fn(),
  scheduleBestEffortSdkNwmPostWriteRefresh: vi.fn(),
  notifyUI: vi.fn(),
  // lint engine & sync mocks
  getLintEngine: vi.fn(),
  aggregateFullReport: vi.fn(),
  writeLintChapterLedger: vi.fn(async () => true),
  loadProject: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => path.join(os.tmpdir(), 'closure-r23-userdata') },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, fn);
    }),
  },
  dialog: { showOpenDialog: mocks.showOpenDialog },
  BrowserWindow: {
    getAllWindows: () => [
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: mocks.send } },
    ],
  },
  net: { fetch: vi.fn() },
}));

vi.mock('../main/ipc/gitIpc', () => ({
  initRepo: vi.fn(async () => ({ initialized: true })),
  isGitRepo: vi.fn(() => false),
  statusCount: vi.fn(() => 0),
  createNode: vi.fn(),
}));

vi.mock('../main/db', () => ({
  isDbOpen: mocks.isDbOpen,
  getDb: vi.fn(() => {
    throw new Error('DB should not be lazily opened');
  }),
}));

vi.mock('../main/db/projectRepository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/projectRepository')>();
  return {
    ...actual,
    listProjects: mocks.listProjects,
    getProject: vi.fn((fp: string) =>
      mocks
        .listProjects()
        .find((p) => path.resolve(p.path).toLowerCase() === path.resolve(fp).toLowerCase()),
    ),
    getProjectById: vi.fn((id: string) => mocks.listProjects().find((p) => p.projectId === id)),
  };
});

vi.mock('../main/db/assetRepository', () => ({
  listAssets: vi.fn(() => []),
  upsertAsset: mocks.upsertAsset,
  updateAsset: vi.fn(),
  deleteAsset: vi.fn(),
}));

vi.mock('../main/db/closureIndexer', () => ({
  reindexAsset: mocks.reindexAsset,
  reindexAssetDelete: vi.fn(async () => undefined),
}));

vi.mock('../main/fs/localHistory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/fs/localHistory')>();
  return {
    ...actual,
    snapshotToLocalHistory: mocks.snapshotToLocalHistory,
  };
});

vi.mock('../main/fs/projectWatcher', () => ({
  registerSelfWrite: mocks.registerSelfWrite,
}));

vi.mock('../main/ipc/chapterTitleSync', () => ({
  syncChapterMetaInProjectDocumentUnlocked: mocks.syncChapterMetaInProjectDocumentUnlocked,
}));

vi.mock('../main/ipc/projectMetaIpc', () => ({
  markImportedChapterStaleNoLlm: mocks.markImportedChapterStaleNoLlm,
}));

vi.mock('../main/fs/sourceObserver', () => ({
  reportChapterFileWritten: mocks.reportChapterFileWritten,
}));

vi.mock('../main/graphRag/applicationProduction', () => ({
  scheduleBestEffortSdkNwmPostWriteRefresh: mocks.scheduleBestEffortSdkNwmPostWriteRefresh,
}));

vi.mock('../main/core/toolNotify', () => ({
  notifyUI: mocks.notifyUI,
}));

vi.mock('../main/sync', () => ({
  loadProject: mocks.loadProject,
}));

vi.mock('@closure/desktop-agent', () => ({
  getLintEngine: mocks.getLintEngine,
  aggregateFullReport: mocks.aggregateFullReport,
  writeLintChapterLedger: mocks.writeLintChapterLedger,
  projectLintReportForL2: vi.fn(),
  resolveTaskModel: vi.fn(),
  assignmentThinkingControl: vi.fn(),
  assignmentFallbackChain: vi.fn(() => undefined),
}));

vi.mock('../main/ipc/configIpc', () => ({ readModelConfigFromDisk: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  ModelResolutionError: class ModelResolutionError extends Error {},
}));
vi.mock('../main/model/optionalDecisionRunner', () => ({ runOptionalDecision: vi.fn() }));
vi.mock('../main/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedNativeOneShot: vi.fn(),
  deriveOneShotRequestId: vi.fn(() => 'req-1'),
  mapThinkingControlToNative: vi.fn(),
  oneShotResultToTextResponse: vi.fn((r: unknown) => r),
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  resolveOrdinaryRunPlan: vi.fn(() => ({ planId: 'plan-1' })),
}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import * as projectFileIpcMod from '../main/ipc/projectFileIpc';
import { registerProjectFileIpc, isInsideOtherProject } from '../main/ipc/projectFileIpc';
import { registerLintIpc } from '../main/ipc/lintIpc';
import { ASSET_IMAGE_EXTS, registerAssetIpc } from '../main/ipc/assetIpc';
import { getClosureFileContentType } from '../main/orisonFileProtocol';
import {
  clearTransientFileGrants,
  initProjectsRoot,
  issueTransientFileGrant,
} from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';

const MAIN_FRAME = { isDestroyed: () => false };
function makeMainEvent(senderId = 1) {
  const sender = Object.assign(new EventEmitter(), {
    id: senderId,
    mainFrame: MAIN_FRAME,
    isDestroyed: () => false,
  });
  return { sender, senderFrame: MAIN_FRAME };
}

describe('Round 23 Shell IPC fixes (P1-1, P1-3, P2-1)', () => {
  let tmpBase: string;
  let projectsRoot: string;
  let projA: string;
  let projB: string;
  let projC: string;
  let projDExternal: string;
  let showcaseDir: string;
  let desktopDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.handlers.clear();
    mocks.isDbOpen.mockReturnValue(false);
    mocks.listProjects.mockReturnValue([]);
    clearTransientFileGrants();

    tmpBase = mkdtempSync(path.join(os.tmpdir(), 'closure-r23-shell-ipc-'));
    initProjectsRoot(tmpBase);
    projectsRoot = path.join(tmpBase, 'Closure');
    projA = path.join(projectsRoot, 'proj-a');
    projB = path.join(projectsRoot, 'proj-b-r18');
    projC = path.join(projectsRoot, 'proj-c-closure-only');
    projDExternal = path.join(tmpBase, 'external-registered-book');
    showcaseDir = path.join(tmpBase, 'showcase-sandbox', 'magical-girl-rice-shower');
    desktopDir = path.join(tmpBase, 'Desktop');

    mkdirSync(path.join(projA, 'chapters'), { recursive: true });
    mkdirSync(path.join(projA, 'assets', 'images'), { recursive: true });
    mkdirSync(path.join(projA, '.closure'), { recursive: true });
    mkdirSync(path.join(projA, '.git'), { recursive: true });
    writeFileSync(path.join(projA, 'project.yaml'), 'meta:\n  name: Book A\n', 'utf-8');

    mkdirSync(path.join(projB, 'chapters'), { recursive: true });
    mkdirSync(path.join(projB, '.closure'), { recursive: true });
    writeFileSync(path.join(projB, 'project.yaml'), 'meta:\n  name: Book B R18\n', 'utf-8');
    writeFileSync(path.join(projB, 'chapters', 'r18.md'), '# Secret R18 Chapter', 'utf-8');
    writeFileSync(path.join(projB, 'cover.png'), 'PNG-B', 'utf-8');
    writeFileSync(path.join(projB, '.closure', 'secret.md'), 'internal-b', 'utf-8');

    mkdirSync(path.join(projC, '.closure'), { recursive: true });
    writeFileSync(path.join(projC, 'draft.md'), 'sibling closure-only draft', 'utf-8');
    writeFileSync(path.join(projC, 'cover.webp'), 'WEBP-C', 'utf-8');

    mkdirSync(projDExternal, { recursive: true });
    writeFileSync(
      path.join(projDExternal, 'registered-secret.md'),
      'registered external book secret',
      'utf-8',
    );
    writeFileSync(path.join(projDExternal, 'cover.png'), 'PNG-D', 'utf-8');

    mkdirSync(path.join(showcaseDir, 'chapters'), { recursive: true });
    writeFileSync(path.join(showcaseDir, 'chapters', 'ch1.md'), 'showcase chapter', 'utf-8');
    writeFileSync(path.join(showcaseDir, 'cover.png'), 'PNG-SHOWCASE', 'utf-8');

    mkdirSync(desktopDir, { recursive: true });
    writeFileSync(path.join(desktopDir, 'notes.md'), '# Legit External Notes', 'utf-8');
    writeFileSync(path.join(desktopDir, 'my-cover.png'), 'PNG-LEGIT', 'utf-8');
    writeFileSync(
      path.join(desktopDir, 'vector.svg'),
      '<svg><script>alert(1)</script></svg>',
      'utf-8',
    );

    registerShowcaseSenderProjectResolver(() => projA);
    registerProjectFileIpc();
    registerLintIpc();
    registerAssetIpc();
  });

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
    clearTransientFileGrants();
    rmBestEffort(tmpBase);
  });

  describe('[Macro P1-1] project:import-files blocks cross-project exfiltration while preserving external user imports', () => {
    it('blocks sibling projects (project.yaml / .closure / listProjects / 00000 / PROJECTS_ROOT) and internal metadata even with TransientFileGrant', async () => {
      const importFiles = mocks.handlers.get('project:import-files') as (
        event: unknown,
        projectDir: string,
        targetRelDir: string,
        sourcePaths: string[],
        allowedExtensions?: string[],
      ) => Promise<string[]>;

      mocks.isDbOpen.mockReturnValue(true);
      mocks.listProjects.mockReturnValue([
        { projectId: '00001', path: projA },
        { projectId: '00004', path: projDExternal },
      ]);

      const siblingBFile = path.join(projB, 'chapters', 'r18.md');
      const siblingBGrant = issueTransientFileGrant(siblingBFile, {
        senderId: 1,
        purpose: 'import-file',
        maxUses: 2,
      });
      const siblingCFile = path.join(projC, 'draft.md');
      const siblingCGrant = issueTransientFileGrant(siblingCFile, {
        senderId: 1,
        purpose: 'import-file',
        maxUses: 2,
      });
      const registeredDFile = path.join(projDExternal, 'registered-secret.md');
      const registeredDGrant = issueTransientFileGrant(registeredDFile, {
        senderId: 1,
        purpose: 'import-file',
        maxUses: 2,
      });
      const showcaseFile = path.join(showcaseDir, 'chapters', 'ch1.md');
      const showcaseGrant = issueTransientFileGrant(showcaseFile, {
        senderId: 1,
        purpose: 'import-file',
        maxUses: 2,
      });
      const internalMetaFile = path.join(projA, '.closure', 'internal.md');
      writeFileSync(internalMetaFile, 'internal', 'utf-8');
      const internalGrant = issueTransientFileGrant(internalMetaFile, {
        senderId: 1,
        purpose: 'import-file',
        maxUses: 2,
      });
      const legitFile = path.join(desktopDir, 'notes.md');
      const legitGrant = issueTransientFileGrant(legitFile, {
        senderId: 1,
        purpose: 'import-file',
        maxUses: 1,
      });

      const imported = await importFiles(makeMainEvent(1), projA, 'inbox', [
        // Fallback assertSafePath attempts without grant
        siblingBFile,
        siblingCFile,
        projectsRoot,
        // Grant-backed cross-project & internal-metadata attempts
        siblingBGrant.grantId,
        siblingCGrant.grantId,
        registeredDGrant.grantId,
        showcaseGrant.grantId,
        internalGrant.grantId,
        // Legitimate external document with OS picker grant
        legitGrant.grantId,
      ]);

      expect(imported).toEqual(['/inbox/notes.md']);
      expect(readFileSync(path.join(projA, 'inbox', 'notes.md'), 'utf-8')).toBe(
        '# Legit External Notes',
      );
      expect(existsSync(path.join(projA, 'inbox', 'r18.md'))).toBe(false);
      expect(existsSync(path.join(projA, 'inbox', 'draft.md'))).toBe(false);
      expect(existsSync(path.join(projA, 'inbox', 'registered-secret.md'))).toBe(false);
      expect(existsSync(path.join(projA, 'inbox', 'ch1.md'))).toBe(false);
      expect(existsSync(path.join(projA, 'inbox', 'internal.md'))).toBe(false);
    });

    it('skips nested sibling projects during recursive directory import and blocks realpath symlink escape', async () => {
      const importFiles = mocks.handlers.get('project:import-files') as (
        event: unknown,
        projectDir: string,
        targetRelDir: string,
        sourcePaths: string[],
      ) => Promise<string[]>;

      const bundleDir = path.join(desktopDir, 'ref-bundle');
      const nestedBook = path.join(bundleDir, 'nested-book');
      mkdirSync(nestedBook, { recursive: true });
      writeFileSync(path.join(bundleDir, 'ok.md'), 'safe-ref', 'utf-8');
      writeFileSync(path.join(nestedBook, 'project.yaml'), 'meta:\n  name: Nested\n', 'utf-8');
      writeFileSync(path.join(nestedBook, 'secret.md'), 'do-not-steal', 'utf-8');

      const dirGrant = issueTransientFileGrant(bundleDir, {
        senderId: 1,
        purpose: 'import-file',
        maxUses: 1,
      });
      const res = await importFiles(makeMainEvent(1), projA, 'inbox', [dirGrant.grantId]);
      expect(res).toEqual(['/inbox/ref-bundle']);
      expect(existsSync(path.join(projA, 'inbox', 'ref-bundle', 'ok.md'))).toBe(true);
      expect(existsSync(path.join(projA, 'inbox', 'ref-bundle', 'nested-book', 'secret.md'))).toBe(
        false,
      );

      // Symlink test (best-effort on Windows if Developer Mode / symlink privilege is present)
      const linkPath = path.join(desktopDir, 'escape-link.md');
      let symlinkCreated = false;
      try {
        symlinkSync(path.join(projB, 'chapters', 'r18.md'), linkPath);
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        expect(isInsideOtherProject(linkPath, projA)).toBe(true);
        const linkGrant = issueTransientFileGrant(linkPath, {
          senderId: 1,
          purpose: 'import-file',
          maxUses: 1,
        });
        const linkRes = await importFiles(makeMainEvent(1), projA, 'inbox', [linkGrant.grantId]);
        expect(linkRes).toEqual([]);
        expect(existsSync(path.join(projA, 'inbox', 'escape-link.md'))).toBe(false);
      }
    });
  });

  describe('[Macro P1-1] project:copy-cover-image enforces cross-project, metadata & strict image allowlist guards', () => {
    it('rejects sibling/registered/showcase covers, internal metadata, project.yaml, and non-image or svg files; allows valid covers', async () => {
      const copyCover = mocks.handlers.get('project:copy-cover-image') as (
        event: unknown,
        src: string,
        projectDir: string,
      ) => Promise<string>;

      mocks.isDbOpen.mockReturnValue(true);
      mocks.listProjects.mockReturnValue([
        { projectId: '00001', path: projA },
        { projectId: '00004', path: projDExternal },
      ]);

      // 1. Cross-project sibling via assertSafePath fallback AND via grant
      const bCover = path.join(projB, 'cover.png');
      await expect(copyCover(makeMainEvent(1), bCover, projA)).rejects.toThrow(/cross-project/i);
      const bCoverGrant = issueTransientFileGrant(bCover, {
        senderId: 1,
        purpose: 'cover-image',
        maxUses: 1,
      });
      await expect(copyCover(makeMainEvent(1), bCoverGrant.grantId, projA)).rejects.toThrow(
        /cross-project/i,
      );

      // 2. Sibling project with .closure marker
      await expect(
        copyCover(makeMainEvent(1), path.join(projC, 'cover.webp'), projA),
      ).rejects.toThrow(/cross-project/i);

      // 3. External registered project via listProjects()
      const dCoverGrant = issueTransientFileGrant(path.join(projDExternal, 'cover.png'), {
        senderId: 1,
        purpose: 'cover-image',
        maxUses: 1,
      });
      await expect(copyCover(makeMainEvent(1), dCoverGrant.grantId, projA)).rejects.toThrow(
        /cross-project/i,
      );

      // 4. 00000 showcase sandbox cover
      const sCoverGrant = issueTransientFileGrant(path.join(showcaseDir, 'cover.png'), {
        senderId: 1,
        purpose: 'cover-image',
        maxUses: 1,
      });
      await expect(copyCover(makeMainEvent(1), sCoverGrant.grantId, projA)).rejects.toThrow(
        /cross-project/i,
      );

      // 5. Internal metadata (.closure/.orison/.git) and project.yaml
      const metaPng = path.join(projA, '.closure', 'leak.png');
      writeFileSync(metaPng, 'PNG-INTERNAL', 'utf-8');
      await expect(copyCover(makeMainEvent(1), metaPng, projA)).rejects.toThrow(
        /internal project metadata/i,
      );
      const gitPng = path.join(projA, '.git', 'leak.png');
      writeFileSync(gitPng, 'PNG-GIT', 'utf-8');
      await expect(copyCover(makeMainEvent(1), gitPng, projA)).rejects.toThrow(
        /internal project metadata/i,
      );
      const extOrisonDir = path.join(desktopDir, '.orison');
      mkdirSync(extOrisonDir, { recursive: true });
      const orisonPng = path.join(extOrisonDir, 'leak.png');
      writeFileSync(orisonPng, 'PNG-ORISON', 'utf-8');
      const orisonGrant = issueTransientFileGrant(orisonPng, {
        senderId: 1,
        purpose: 'cover-image',
        maxUses: 1,
      });
      await expect(copyCover(makeMainEvent(1), orisonGrant.grantId, projA)).rejects.toThrow(
        /internal project metadata/i,
      );
      await expect(
        copyCover(makeMainEvent(1), path.join(projA, 'project.yaml'), projA),
      ).rejects.toThrow();

      // 6. Disallowed extensions (.md, .svg, .yaml) even with grant
      const svgGrant = issueTransientFileGrant(path.join(desktopDir, 'vector.svg'), {
        senderId: 1,
        purpose: 'cover-image',
        maxUses: 1,
      });
      await expect(copyCover(makeMainEvent(1), svgGrant.grantId, projA)).rejects.toThrow(
        /Unsupported cover image extension/i,
      );
      const mdGrant = issueTransientFileGrant(path.join(desktopDir, 'notes.md'), {
        senderId: 1,
        purpose: 'cover-image',
        maxUses: 1,
      });
      await expect(copyCover(makeMainEvent(1), mdGrant.grantId, projA)).rejects.toThrow(
        /Unsupported cover image extension/i,
      );

      // 7. Legitimate external cover with grant succeeds
      const legitGrant = issueTransientFileGrant(path.join(desktopDir, 'my-cover.png'), {
        senderId: 1,
        purpose: 'cover-image',
        maxUses: 1,
      });
      const dest1 = await copyCover(makeMainEvent(1), legitGrant.grantId, projA);
      expect(dest1).toBe(path.join(projA, 'cover.png'));
      expect(readFileSync(dest1, 'utf-8')).toBe('PNG-LEGIT');

      // 8. Legitimate cover inside current project succeeds
      const ownAsset = path.join(projA, 'assets', 'images', 'hero.webp');
      writeFileSync(ownAsset, 'WEBP-OWN', 'utf-8');
      const dest2 = await copyCover(makeMainEvent(1), ownAsset, projA);
      expect(dest2).toBe(path.join(projA, 'cover.webp'));
      expect(readFileSync(dest2, 'utf-8')).toBe('WEBP-OWN');
    });
  });

  describe('[Macro P1-3] lint:apply-fix executes all 8 pre/post-write sync hooks', () => {
    it('runs snapshotToLocalHistory & registerSelfWrite pre-write, then all 6 post-write sync hooks; skips when nothing changed', async () => {
      const chPath = path.join(projA, 'chapters', 'ch_001.md');
      writeFileSync(chPath, '# 第一章\n正文MARKER内容', 'utf-8');
      mocks.loadProject.mockReturnValue({
        novel: { chapters: [{ id: 'ch_001', sections: [{ content_file: 'chapters/ch_001.md' }] }] },
      });

      const callOrder: string[] = [];
      mocks.snapshotToLocalHistory.mockImplementation((_dir: string, filePath: string) => {
        // Verify pre-write snapshot sees original on-disk content BEFORE atomicWriteFileSync overwrites it
        expect(readFileSync(filePath, 'utf-8')).toContain('MARKER');
        callOrder.push('snapshotToLocalHistory');
      });
      mocks.registerSelfWrite.mockImplementation(() => {
        callOrder.push('registerSelfWrite');
      });
      mocks.syncChapterMetaInProjectDocumentUnlocked.mockImplementation(async () => {
        callOrder.push('syncChapterMetaInProjectDocumentUnlocked');
        return true;
      });
      const publishSpy = vi
        .spyOn(projectFileIpcMod, 'publishDerivedSourceFileBestEffort')
        .mockImplementation(async () => {
          callOrder.push('publishDerivedSourceFileBestEffort');
        });
      mocks.markImportedChapterStaleNoLlm.mockImplementation(async () => {
        callOrder.push('markImportedChapterStaleNoLlm');
      });
      mocks.reportChapterFileWritten.mockImplementation(() => {
        callOrder.push('reportChapterFileWritten');
      });
      mocks.scheduleBestEffortSdkNwmPostWriteRefresh.mockImplementation(() => {
        callOrder.push('scheduleBestEffortSdkNwmPostWriteRefresh');
      });
      mocks.writeLintChapterLedger.mockImplementation(async () => {
        callOrder.push('writeLintChapterLedger');
        return true;
      });
      mocks.notifyUI.mockImplementation(() => {
        callOrder.push('notifyUI');
      });

      mocks.getLintEngine.mockResolvedValue({
        upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
        scanText: vi.fn((text: string, opts: { chapterId: string }) => ({
          chapterId: opts.chapterId,
          issues: [],
          densityIssues: [],
          summary: { total: 0, high: 0, medium: 0, low: 0, visibleChars: text.length },
          upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
        })),
        projectAutoFixes: vi.fn(({ text }: { text: string }) => ({
          changed: text.includes('MARKER'),
          fixedText: text.replace(/MARKER/g, ''),
          patches: text.includes('MARKER') ? [{ ruleId: 'mechanical-zero-width' }] : [],
        })),
      });

      const applyFix = mocks.handlers.get('lint:apply-fix') as (
        event: unknown,
        input: unknown,
      ) => Promise<{ ok: boolean; results?: Array<{ written: boolean; note?: string }> }>;

      const validPatch = {
        chapterId: 'ch_001',
        filePath: 'chapters/ch_001.md',
        ruleId: 'mechanical-zero-width',
        span: { line: 2, column: 3, endLine: 2, endColumn: 3 },
        replacements: [''],
      };
      const res = await applyFix(makeMainEvent(1), {
        projectPath: projA,
        patches: [validPatch],
      });

      expect(res.ok).toBe(true);
      expect(res.results?.[0]?.written).toBe(true);
      expect(readFileSync(chPath, 'utf-8')).toBe('# 第一章\n正文内容');

      // Allow microtask for void import('../graphRag/applicationProduction').then(...)
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));

      expect(mocks.snapshotToLocalHistory).toHaveBeenCalledWith(
        projA,
        chPath,
        '# 第一章\n正文内容',
      );
      expect(mocks.registerSelfWrite).toHaveBeenCalledWith(chPath);
      expect(mocks.syncChapterMetaInProjectDocumentUnlocked).toHaveBeenCalledWith(
        projA,
        'ch_001',
        '# 第一章\n正文内容',
        { syncExplicitTitle: true },
      );
      expect(publishSpy).toHaveBeenCalledWith(projA, chPath, '# 第一章\n正文内容');
      expect(mocks.markImportedChapterStaleNoLlm).toHaveBeenCalledWith(projA, 'ch_001');
      expect(mocks.reportChapterFileWritten).toHaveBeenCalledWith(projA, 'ch_001');
      expect(mocks.scheduleBestEffortSdkNwmPostWriteRefresh).toHaveBeenCalledWith({
        projectPath: projA,
        reason: 'lint_apply_fix:ch_001',
      });
      expect(mocks.notifyUI).toHaveBeenCalledWith({
        type: 'chapter:changed',
        projectPath: projA,
        chapterId: 'ch_001',
      });

      // Verify pre-write hooks ran strictly before post-write hooks, and notifyUI fires after writeLintChapterLedger
      expect(callOrder.indexOf('snapshotToLocalHistory')).toBeLessThan(
        callOrder.indexOf('syncChapterMetaInProjectDocumentUnlocked'),
      );
      expect(callOrder.indexOf('registerSelfWrite')).toBeLessThan(
        callOrder.indexOf('syncChapterMetaInProjectDocumentUnlocked'),
      );
      expect(callOrder.indexOf('writeLintChapterLedger')).toBeGreaterThan(-1);
      expect(callOrder.indexOf('writeLintChapterLedger')).toBeLessThan(
        callOrder.indexOf('notifyUI'),
      );

      // Verify no-op apply-fix fires none of the 8 hooks
      vi.clearAllMocks();
      publishSpy.mockClear();
      const noopRes = await applyFix(makeMainEvent(1), {
        projectPath: projA,
        patches: [validPatch],
      });
      expect(noopRes.ok).toBe(true);
      expect(noopRes.results?.[0]).toMatchObject({ written: false, note: 'nothing-to-fix' });
      expect(mocks.snapshotToLocalHistory).not.toHaveBeenCalled();
      expect(mocks.registerSelfWrite).not.toHaveBeenCalled();
      expect(mocks.syncChapterMetaInProjectDocumentUnlocked).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
      expect(mocks.markImportedChapterStaleNoLlm).not.toHaveBeenCalled();
      expect(mocks.reportChapterFileWritten).not.toHaveBeenCalled();
      expect(mocks.scheduleBestEffortSdkNwmPostWriteRefresh).not.toHaveBeenCalled();
      expect(mocks.notifyUI).not.toHaveBeenCalled();

      // Static architecture guard: lintIpc.ts must NEVER top-level statically import derivedIndexBus
      const lintSrc = readFileSync(new URL('../main/ipc/lintIpc.ts', import.meta.url), 'utf-8');
      expect(lintSrc).not.toMatch(/^\s*import\s+.*derivedIndexBus/m);
      publishSpy.mockRestore();
    });
  });

  describe('[Macro P2-1] asset:import-files rejects .svg aligned with orisonFileProtocol.ts', () => {
    it('excludes svg from ASSET_IMAGE_EXTS, dialog filters, and file copy loop while keeping allowed raster images', async () => {
      expect(ASSET_IMAGE_EXTS).not.toContain('svg');
      for (const ext of ASSET_IMAGE_EXTS) {
        expect(getClosureFileContentType(`sample.${ext}`)).toMatch(/^image\//);
      }
      expect(getClosureFileContentType('evil.svg')).toBeNull();

      const importAssets = mocks.handlers.get('asset:import-files') as (
        event: unknown,
        projectDir: string,
        projectId: string,
      ) => Promise<string[]>;

      mocks.listProjects.mockReturnValue([{ projectId: '00001', path: projA }]);
      const svgFile = path.join(desktopDir, 'vector.svg');
      const pngFile = path.join(desktopDir, 'my-cover.png');
      mocks.showOpenDialog.mockResolvedValueOnce({
        canceled: false,
        filePaths: [svgFile, pngFile],
      });

      const imported = await importAssets(makeMainEvent(1), projA, '00001');

      expect(mocks.showOpenDialog).toHaveBeenCalledWith(
        expect.objectContaining({
          filters: expect.arrayContaining([
            expect.objectContaining({
              name: 'Images',
              extensions: expect.not.arrayContaining(['svg', 'SVG']),
            }),
          ]),
        }),
      );
      expect(imported).toEqual(['assets/images/my-cover.png']);
      expect(existsSync(path.join(projA, 'assets', 'images', 'my-cover.png'))).toBe(true);
      expect(existsSync(path.join(projA, 'assets', 'images', 'vector.svg'))).toBe(false);
      expect(mocks.upsertAsset).toHaveBeenCalledTimes(1);
      expect(mocks.upsertAsset).toHaveBeenCalledWith(
        expect.objectContaining({ relativePath: 'assets/images/my-cover.png' }),
      );
    });
  });
});
