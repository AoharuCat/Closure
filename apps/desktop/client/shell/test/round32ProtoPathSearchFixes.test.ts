import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  netFetch: vi.fn(
    async (_input?: unknown, _init?: { headers?: Record<string, string> }) =>
      new Response('image-bytes', { status: 200 }),
  ),
  webContentsList: [] as Array<{ id: number; isDestroyed: () => boolean }>,
  fakeHomeDir: '' as string,
  readModelConfigFromDisk: vi.fn(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: {
      ...actual,
      homedir: () => hoisted.fakeHomeDir || actual.homedir(),
    },
    homedir: () => hoisted.fakeHomeDir || actual.homedir(),
  };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      hoisted.handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      hoisted.handlers.delete(channel);
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  net: { fetch: hoisted.netFetch },
  webContents: { getAllWebContents: () => hoisted.webContentsList },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => hoisted.fakeHomeDir || os.tmpdir() },
}));

vi.mock('../main/ipc/configIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/configIpc')>();
  return {
    ...actual,
    readModelConfigFromDisk: hoisted.readModelConfigFromDisk,
  };
});

import { closeAllDbs, getDb, isDbOpen } from '../main/db/index';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  archiveProject,
  clearEphemeralShowcaseProject,
  ensureProject,
  registerEphemeralShowcaseProject,
} from '../main/db/projectRepository';
import { softDeleteVisualAsset, upsertVisualAsset } from '../main/db/visualRegistryRepository';
import { registerModelProviderIpc } from '../main/ipc/modelProviderIpc';
import {
  allowPath,
  allowReadableStaticRoot,
  clearTransientFileGrants,
  issueTransientFileGrant,
  revokePath,
} from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  clearSenderProjectBootstrapGrants,
  getActiveBoundProjectScopes,
  registerShowcaseSenderProjectResolver,
  resolveSenderWatchedProjectDirSafe,
} from '../main/core/showcaseExecutionPolicy';
import { searchProjectFilesWithStats } from '../main/ipc/toolHandlers/fileHandlers';
import { CLOSURE_FILE_CSP, fetchClosureFile } from '../main/orisonFileProtocol';
import { resolveSafeRelativeTarget } from '../main/runtime/cocreationKernelRuntimeHelpers';

function toClosureUrl(
  filePath: string,
  scheme: 'closure-file' | 'orison-file' = 'closure-file',
): string {
  const encoded = path
    .resolve(filePath)
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return `${scheme}:///${encoded}`;
}

function writeFile(fullPath: string, content: string | Buffer): void {
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function mainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}

describe('Round 32 (Convergence #28): proto/path security, search filter, and ad-hoc header stripping', () => {
  let tmpDir: string;
  const rootsToRevoke: string[] = [];
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.handlers.clear();
    hoisted.webContentsList = [];
    clearTransientFileGrants();
    clearSenderProjectBootstrapGrants();
    registerShowcaseSenderProjectResolver(null);
    clearEphemeralShowcaseProject();
    closeAllDbs();

    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-r32-'));
    hoisted.fakeHomeDir = path.join(tmpDir, 'home');
    mkdirSync(hoisted.fakeHomeDir, { recursive: true });
  });

  afterEach(() => {
    closeAllDbs();
    clearEphemeralShowcaseProject();
    clearTransientFileGrants();
    clearSenderProjectBootstrapGrants();
    registerShowcaseSenderProjectResolver(null);
    hoisted.webContentsList = [];
    for (const root of rootsToRevoke.splice(0)) {
      revokePath(root);
    }
    hoisted.fakeHomeDir = '';
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    rmBestEffort(tmpDir);
  });

  // ── 1. [Micro P1-1] cocreationKernelRuntimeHelpers.ts:resolveSafeRelativeTarget ──

  describe('[Micro P1-1] resolveSafeRelativeTarget path & executable guard hardening', () => {
    it('blocks dot-prefixed metadata/core bypasses, .orison, trailing-dot segments, and Windows trailing-dot/space executables', () => {
      const projectDir = path.join(tmpDir, 'proj-helper');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      const noopWritable = () => {};

      // Metadata & core file dot/trailing-dot/space bypasses
      for (const badProtected of [
        './.git/hooks/post-checkout',
        './project.yaml',
        './.closure/project.sqlite',
        '.orison/settings.json',
        './.orison/cache.db',
        '.git./hooks/post-checkout',
        '.closure /secret.db',
        'project.yaml.',
        'project.yaml ',
        'settings/writing-rules.json.',
        'settings./writing-rules.json',
        'atlas.json.',
      ]) {
        expect(
          () => resolveSafeRelativeTarget(projectDir, badProtected, noopWritable),
          badProtected,
        ).toThrow(/protected-core-file/i);
      }

      // Single-source pathGuard executable extensions including .mjs/.hta and Windows trailing dots/spaces
      for (const badExec of [
        'payload.bat.',
        'payload.bat ',
        'scripts/payload.mjs',
        'scripts/payload.cjs',
        'scripts/payload.hta',
        'scripts/payload.ps1.',
        'scripts/payload.lnk',
      ]) {
        expect(() => resolveSafeRelativeTarget(projectDir, badExec, noopWritable), badExec).toThrow(
          /forbidden-executable-extension/i,
        );
      }

      // Unsafe traversal, empty segments, root dot, drive/UNC, NUL
      for (const badUnsafe of [
        '',
        '   ',
        '.',
        './',
        './.',
        'chapters/.',
        'chapters//ch01.md',
        'chapters/ch01.md/',
        'chapters/../project.yaml',
        '../outside.md',
        'C:/evil/ch01.md',
        '//server/share/ch01.md',
        'chapters/ch01\0.md',
      ]) {
        expect(
          () => resolveSafeRelativeTarget(projectDir, badUnsafe, noopWritable),
          badUnsafe,
        ).toThrow(/unsafe relative path/i);
      }

      // Even with allowProtectedCore: true, .git/.closure/.orison & executables stay blocked
      expect(() =>
        resolveSafeRelativeTarget(projectDir, './.git/hooks/post-checkout', noopWritable, {
          allowProtectedCore: true,
        }),
      ).toThrow(/protected-core-file/i);
      expect(() =>
        resolveSafeRelativeTarget(projectDir, 'payload.mjs', noopWritable, {
          allowProtectedCore: true,
        }),
      ).toThrow(/forbidden-executable-extension/i);

      // Legitimate chapter / setting paths and allowProtectedCore project.yaml still succeed
      expect(resolveSafeRelativeTarget(projectDir, 'chapters/ch01.md', noopWritable)).toBe(
        path.resolve(projectDir, 'chapters/ch01.md'),
      );
      expect(resolveSafeRelativeTarget(projectDir, '/chapters/ch01.md', noopWritable)).toBe(
        path.resolve(projectDir, 'chapters/ch01.md'),
      );
      expect(resolveSafeRelativeTarget(projectDir, './chapters/ch01.md', noopWritable)).toBe(
        path.resolve(projectDir, 'chapters/ch01.md'),
      );
      expect(
        resolveSafeRelativeTarget(projectDir, 'project.yaml', noopWritable, {
          allowProtectedCore: true,
        }),
      ).toBe(path.resolve(projectDir, 'project.yaml'));

      // [Nit-3] Non-existent target through an intra-project directory symlink/junction pointing to `settings/`
      // must still resolve ancestor realpath and reject `settings/writing-rules.json`
      const settingsDir = path.join(projectDir, 'settings');
      mkdirSync(settingsDir, { recursive: true });
      const settingsAlias = path.join(projectDir, 'settings-alias');
      let dirLinked = false;
      try {
        symlinkSync(settingsDir, settingsAlias, process.platform === 'win32' ? 'junction' : 'dir');
        dirLinked = true;
      } catch {
        // Skip only if OS forbids even NTFS junctions
      }
      if (dirLinked) {
        expect(() =>
          resolveSafeRelativeTarget(projectDir, 'settings-alias/writing-rules.json', noopWritable),
        ).toThrow(/protected-core-file/i);
      }
    });
  });

  // ── 2. [Macro P1-1] orisonFileProtocol.ts dual-track, soft-delete & cross-project isolation ──

  describe('[Macro P1-1] orisonFileProtocol dual-track, soft-delete & cross-project isolation', () => {
    it('never lazily opens SQLite when DB is closed and still serves wallpapers/fonts & blocks .git. segments', async () => {
      const wallpaperDir = path.join(tmpDir, 'wallpaper');
      const bgPath = path.join(wallpaperDir, 'bg.png');
      const fontPath = path.join(wallpaperDir, 'custom.woff2');
      const sneakyGitPath = path.join(wallpaperDir, '.git.', 'leak.png');
      writeFile(bgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFile(fontPath, Buffer.from('woff2-bytes'));
      writeFile(sneakyGitPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      allowReadableStaticRoot(wallpaperDir);
      rootsToRevoke.push(wallpaperDir);

      expect(isDbOpen()).toBe(false);
      const bgRes = await fetchClosureFile(toClosureUrl(bgPath));
      const fontRes = await fetchClosureFile(toClosureUrl(fontPath, 'orison-file'));
      const gitDotRes = await fetchClosureFile(toClosureUrl(sneakyGitPath));
      expect(bgRes.status).toBe(200);
      expect(fontRes.status).toBe(200);
      expect(gitDotRes.status).toBe(403);
      expect(isDbOpen()).toBe(false);
    });

    it('enforces (a) soft-deleted project 404, (b) soft-deleted visual asset 404, (c) dual-track adult_only & 00000 403, and (d) cross-project cover-only isolation', async () => {
      getDb(); // Initialize test SQLite DB in fakeHomeDir
      expect(isDbOpen()).toBe(true);

      const projAllAges = path.join(tmpDir, 'books', 'book-all-ages');
      const projR18 = path.join(tmpDir, 'books', 'book-r18');
      const projDeleted = path.join(tmpDir, 'books', 'book-deleted');
      const showcaseDir = path.join(tmpDir, 'books', SHOWCASE_SANDBOX_SUBDIR);
      const wallpaperDir = path.join(tmpDir, 'user-wallpaper');

      for (const dir of [projAllAges, projR18, projDeleted, showcaseDir]) {
        allowPath(dir);
        rootsToRevoke.push(dir);
      }
      allowReadableStaticRoot(wallpaperDir);
      rootsToRevoke.push(wallpaperDir);

      // Book A: all-ages (public_serialized)
      writeFile(
        path.join(projAllAges, 'project.yaml'),
        'meta:\n  name: All Ages Book\n  cover_image: assets/images/custom-cover.png\n',
      );
      writeFile(
        path.join(projAllAges, 'settings', 'writing-rules.json'),
        JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
      );
      const aCover = path.join(projAllAges, 'assets', 'images', 'custom-cover.png');
      const aGeneral = path.join(projAllAges, 'assets', 'images', 'scene.png');
      const aAdultDb = path.join(projAllAges, 'assets', 'images', 'hidden-adult.png');
      const aAdultPath = path.join(projAllAges, 'assets', 'r18', 'secret.png');
      const aSoftDeleted = path.join(projAllAges, 'assets', 'images', 'deleted-img.png');
      for (const f of [aCover, aGeneral, aAdultDb, aAdultPath, aSoftDeleted]) {
        writeFile(f, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      }

      // Book B: adult_native_r18
      writeFile(
        path.join(projR18, 'project.yaml'),
        'meta:\n  name: Adult Book\n  cover_image: assets/images/public-cover.webp\n  content_rating:\n    r18: true\n',
      );
      writeFile(
        path.join(projR18, 'settings', 'writing-rules.json'),
        JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
      );
      const bPublicCover = path.join(projR18, 'assets', 'images', 'public-cover.webp');
      const bRootCover = path.join(projR18, 'cover.png');
      const bAdultCg = path.join(projR18, 'assets', 'images', 'r18-cg.png');
      const bGeneralPortrait = path.join(projR18, 'assets', 'images', 'portrait.png');
      const bBlurredCover = path.join(projR18, 'cover.webp');
      for (const f of [bPublicCover, bRootCover, bAdultCg, bGeneralPortrait, bBlurredCover]) {
        writeFile(f, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      }

      // Book C: soft-deleted project
      writeFile(path.join(projDeleted, 'project.yaml'), 'meta:\n  name: Deleted Book\n');
      const cCover = path.join(projDeleted, 'cover.png');
      const cImg = path.join(projDeleted, 'assets', 'images', 'art.png');
      writeFile(cCover, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFile(cImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Showcase 00000
      writeFile(path.join(showcaseDir, 'project.yaml'), 'meta:\n  name: Showcase\n');
      const sCover = path.join(showcaseDir, 'cover.png');
      writeFile(sCover, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Wallpaper outside projects
      const wpFile = path.join(wallpaperDir, 'desk.jpg');
      writeFile(wpFile, Buffer.from([0xff, 0xd8, 0xff]));

      // Register in SQLite
      const recA = ensureProject({
        name: 'All Ages Book',
        type: 'novel',
        localFingerprint: projAllAges,
        path: projAllAges,
        coverImage: 'assets/images/custom-cover.png',
      });
      const recB = ensureProject({
        name: 'Adult Book',
        type: 'novel',
        localFingerprint: projR18,
        path: projR18,
        coverImage: 'assets/images/public-cover.webp',
      });
      ensureProject({
        name: 'Deleted Book',
        type: 'novel',
        localFingerprint: projDeleted,
        path: projDeleted,
      });
      expect(archiveProject(projDeleted)).toBe(true);

      registerEphemeralShowcaseProject({
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        name: 'Showcase',
        type: 'novel',
        localFingerprint: showcaseDir,
        path: showcaseDir,
        identityBackfillPending: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Seed closure_visual_assets
      upsertVisualAsset({
        projectId: recA.projectId,
        sha256: 'a'.repeat(64),
        relativePath: 'assets/images/scene.png',
        mimeType: 'image/png',
        byteLength: 4,
        width: 10,
        height: 10,
        ratingScope: 'general',
      });
      upsertVisualAsset({
        projectId: recA.projectId,
        sha256: 'b'.repeat(64),
        relativePath: 'assets/images/hidden-adult.png',
        mimeType: 'image/png',
        byteLength: 4,
        width: 10,
        height: 10,
        ratingScope: 'adult_only',
      });
      const delAsset = upsertVisualAsset({
        projectId: recA.projectId,
        sha256: 'c'.repeat(64),
        relativePath: 'assets/images/deleted-img.png',
        mimeType: 'image/png',
        byteLength: 4,
        width: 10,
        height: 10,
        ratingScope: 'general',
      }).asset;
      expect(softDeleteVisualAsset(recA.projectId, delAsset.assetId)).toBe(true);

      upsertVisualAsset({
        projectId: recB.projectId,
        sha256: 'd'.repeat(64),
        relativePath: 'assets/images/r18-cg.png',
        mimeType: 'image/png',
        byteLength: 4,
        width: 10,
        height: 10,
        ratingScope: 'adult_only',
      });
      upsertVisualAsset({
        projectId: recB.projectId,
        sha256: 'e'.repeat(64),
        relativePath: 'cover.png',
        mimeType: 'image/png',
        byteLength: 4,
        width: 10,
        height: 10,
        ratingScope: 'adult_only',
      });
      upsertVisualAsset({
        projectId: recB.projectId,
        sha256: 'f'.repeat(64),
        relativePath: 'cover.webp',
        mimeType: 'image/webp',
        byteLength: 4,
        width: 10,
        height: 10,
        ratingScope: 'general',
        blurOverride: 'force_blur',
      });

      // ── Case 1: Bookshelf (no active bound project windows) ──
      const shelfCoverA = await fetchClosureFile(toClosureUrl(aCover));
      const shelfCoverB = await fetchClosureFile(toClosureUrl(bPublicCover, 'orison-file'));
      const shelfWp = await fetchClosureFile(toClosureUrl(wpFile));
      expect(shelfCoverA.status).toBe(200);
      expect(shelfCoverB.status).toBe(200);
      expect(shelfWp.status).toBe(200);

      // (a) Soft-deleted project -> 404
      const deletedProjCoverRes = await fetchClosureFile(toClosureUrl(cCover));
      const deletedProjImgRes = await fetchClosureFile({ url: toClosureUrl(cImg), method: 'HEAD' });
      expect(deletedProjCoverRes.status).toBe(404);
      expect(deletedProjCoverRes.headers.get('content-security-policy')).toBe(CLOSURE_FILE_CSP);
      expect(deletedProjImgRes.status).toBe(404);

      // (b) Soft-deleted visual asset -> 404 (including Windows case variant)
      const deletedAssetRes = await fetchClosureFile(toClosureUrl(aSoftDeleted));
      expect(deletedAssetRes.status).toBe(404);
      if (process.platform === 'win32') {
        const upperDeleted = path.join(projAllAges, 'ASSETS', 'IMAGES', 'DELETED-IMG.PNG');
        expect((await fetchClosureFile(toClosureUrl(upperDeleted))).status).toBe(404);
      }

      // (c) All-ages project blocks adult_only SQLite asset and r18 relative path -> 403
      expect((await fetchClosureFile(toClosureUrl(aAdultDb))).status).toBe(403);
      expect((await fetchClosureFile(toClosureUrl(aAdultPath))).status).toBe(403);
      expect((await fetchClosureFile(toClosureUrl(aGeneral))).status).toBe(200);

      // ── Case 2: Active window bound to Book A (all-ages) ──
      const watchedBySender = new Map<number, string>([[101, projAllAges]]);
      hoisted.webContentsList = [{ id: 101, isDestroyed: () => false }];
      registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));

      // Active Book A compliant image & wallpaper allowed; adult & deleted still blocked
      expect((await fetchClosureFile(toClosureUrl(aGeneral))).status).toBe(200);
      expect((await fetchClosureFile(toClosureUrl(wpFile))).status).toBe(200);
      expect((await fetchClosureFile(toClosureUrl(aAdultDb))).status).toBe(403);
      expect((await fetchClosureFile(toClosureUrl(aSoftDeleted))).status).toBe(404);

      // (d) Cross-project Book B from Book A:
      // - Non-cover portrait & R18 CG -> 403
      expect((await fetchClosureFile(toClosureUrl(bGeneralPortrait))).status).toBe(403);
      expect((await fetchClosureFile(toClosureUrl(bAdultCg))).status).toBe(403);
      // - Adult-marked root cover.png & force_blur cover.webp -> 403
      expect((await fetchClosureFile(toClosureUrl(bRootCover))).status).toBe(403);
      expect((await fetchClosureFile(toClosureUrl(bBlurredCover))).status).toBe(403);
      // - Declared public non-adult, non-deleted, non-force_blur cover -> 200
      expect((await fetchClosureFile(toClosureUrl(bPublicCover))).status).toBe(200);
      // - Explicit transient cover-image grant allows one-shot preview of cross-project non-adult image
      issueTransientFileGrant(bGeneralPortrait, { purpose: 'cover-image', maxUses: 1 });
      expect((await fetchClosureFile(toClosureUrl(bGeneralPortrait))).status).toBe(200);
      expect((await fetchClosureFile(toClosureUrl(bGeneralPortrait))).status).toBe(403);

      // ── Case 3: Active window bound to 00000 Showcase Sandbox ──
      watchedBySender.set(101, showcaseDir);
      expect((await fetchClosureFile(toClosureUrl(sCover))).status).toBe(200);
      expect((await fetchClosureFile(toClosureUrl(bPublicCover))).status).toBe(200);
      expect((await fetchClosureFile(toClosureUrl(bAdultCg))).status).toBe(403);
      expect((await fetchClosureFile(toClosureUrl(bRootCover))).status).toBe(403);
      expect((await fetchClosureFile(toClosureUrl(bGeneralPortrait))).status).toBe(403);
      expect((await fetchClosureFile(toClosureUrl(aGeneral))).status).toBe(403);

      // ── Case 4: Active window bound to Book B (adult_native_r18) ──
      watchedBySender.set(101, projR18);
      expect((await fetchClosureFile(toClosureUrl(bAdultCg))).status).toBe(200);
      expect((await fetchClosureFile(toClosureUrl(bGeneralPortrait))).status).toBe(200);
      // Cross-project Book A non-cover still blocked; Book A public cover allowed
      expect((await fetchClosureFile(toClosureUrl(aGeneral))).status).toBe(403);
      expect((await fetchClosureFile(toClosureUrl(aCover))).status).toBe(200);
    });

    it('[P1] blocks long-path active project/showcase directory symlink or NTFS junction into short-path deleted/R18/cross-book/external assets with 403', async () => {
      getDb();
      const shortRoot = path.join(tmpDir, 'b');
      const shortR18 = path.join(shortRoot, 'r');
      const shortDeleted = path.join(shortRoot, 'd');
      const outsideAllowed = path.join(tmpDir, 'ext-allowed');
      const longActive = path.join(
        tmpDir,
        'very-long-active-all-ages-project-directory-name-alpha',
      );
      const longShowcase = path.join(tmpDir, 'very-long-prefix', SHOWCASE_SANDBOX_SUBDIR);

      for (const dir of [shortR18, shortDeleted, longActive, longShowcase]) {
        allowPath(dir);
        rootsToRevoke.push(dir);
      }
      allowReadableStaticRoot(outsideAllowed);
      rootsToRevoke.push(outsideAllowed);

      // Short R18 project with adult_only + private non-cover assets
      writeFile(path.join(shortR18, 'project.yaml'), 'meta:\n  name: Short R18\n');
      writeFile(
        path.join(shortR18, 'settings', 'writing-rules.json'),
        JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
      );
      const r18Secret = path.join(shortR18, 'assets', 'images', 'secret.png');
      const r18General = path.join(shortR18, 'assets', 'images', 'private.png');
      writeFile(r18Secret, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFile(r18General, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Short soft-deleted project
      writeFile(path.join(shortDeleted, 'project.yaml'), 'meta:\n  name: Short Deleted\n');
      const delCover = path.join(shortDeleted, 'cover.png');
      writeFile(delCover, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // External file outside all projects (but inside readableStaticRoots)
      const extPng = path.join(outsideAllowed, 'escape.png');
      writeFile(extPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Long-path active all-ages project & 00000 showcase sandbox
      writeFile(path.join(longActive, 'project.yaml'), 'meta:\n  name: Long Active\n');
      writeFile(
        path.join(longActive, 'settings', 'writing-rules.json'),
        JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
      );
      writeFile(path.join(longShowcase, 'project.yaml'), 'meta:\n  name: Long Showcase\n');

      const recR18 = ensureProject({
        name: 'Short R18',
        type: 'novel',
        localFingerprint: shortR18,
        path: shortR18,
      });
      ensureProject({
        name: 'Short Deleted',
        type: 'novel',
        localFingerprint: shortDeleted,
        path: shortDeleted,
      });
      expect(archiveProject(shortDeleted)).toBe(true);
      ensureProject({
        name: 'Long Active',
        type: 'novel',
        localFingerprint: longActive,
        path: longActive,
      });
      registerEphemeralShowcaseProject({
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        name: 'Long Showcase',
        type: 'novel',
        localFingerprint: longShowcase,
        path: longShowcase,
        identityBackfillPending: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      upsertVisualAsset({
        projectId: recR18.projectId,
        sha256: '1'.repeat(64),
        relativePath: 'assets/images/secret.png',
        mimeType: 'image/png',
        byteLength: 4,
        width: 10,
        height: 10,
        ratingScope: 'adult_only',
      });

      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      const linkToR18 = path.join(longActive, 'link-r18');
      const linkToDeleted = path.join(longActive, 'link-del');
      const linkToOutside = path.join(longActive, 'link-ext');
      const showcaseLinkToR18 = path.join(longShowcase, 'link-r18');
      symlinkSync(shortR18, linkToR18, linkType);
      symlinkSync(shortDeleted, linkToDeleted, linkType);
      symlinkSync(outsideAllowed, linkToOutside, linkType);
      symlinkSync(shortR18, showcaseLinkToR18, linkType);

      // Bind active window to longActive (longer path than shortR18 / shortDeleted)
      const watchedBySender = new Map<number, string>([[202, longActive]]);
      hoisted.webContentsList = [{ id: 202, isDestroyed: () => false }];
      registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));

      expect(
        (
          await fetchClosureFile(
            toClosureUrl(path.join(linkToR18, 'assets', 'images', 'secret.png')),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await fetchClosureFile(
            toClosureUrl(path.join(linkToR18, 'assets', 'images', 'private.png')),
          )
        ).status,
      ).toBe(403);
      expect(
        (await fetchClosureFile(toClosureUrl(path.join(linkToDeleted, 'cover.png')))).status,
      ).toBe(403);
      expect(
        (await fetchClosureFile(toClosureUrl(path.join(linkToOutside, 'escape.png')))).status,
      ).toBe(403);
      // Missing target through cross-project junction also returns 403 (zero existence oracle)
      expect(
        (
          await fetchClosureFile(
            toClosureUrl(path.join(linkToR18, 'assets', 'images', 'absent.png')),
          )
        ).status,
      ).toBe(403);

      // Same when active window is 00000 showcase sandbox
      watchedBySender.set(202, longShowcase);
      expect(
        (
          await fetchClosureFile(
            toClosureUrl(path.join(showcaseLinkToR18, 'assets', 'images', 'secret.png')),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await fetchClosureFile(
            toClosureUrl(path.join(showcaseLinkToR18, 'assets', 'images', 'private.png')),
          )
        ).status,
      ).toBe(403);

      // [Nit-2] clearSenderProjectBootstrapGrants(sid) evicts sid from observedSenderIds instead of re-inserting it
      hoisted.webContentsList = [];
      resolveSenderWatchedProjectDirSafe(202);
      expect(getActiveBoundProjectScopes()).toHaveLength(1);
      clearSenderProjectBootstrapGrants(202);
      expect(getActiveBoundProjectScopes()).toHaveLength(0);
    });
  });

  // ── 3. [Micro P2-1] toolHandlers/fileHandlers.ts:searchProjectFilesWithStats ──

  describe('[Micro P2-1] searchProjectFilesWithStats binary/size skip & reliable glob', () => {
    it('skips binary extensions, >2MiB files, and NUL-byte disguised binaries while matching *, **, and ? globs accurately', () => {
      const proj = path.join(tmpDir, 'search-proj');
      writeFile(path.join(proj, 'readme.md'), 'needle in root readme');
      writeFile(path.join(proj, 'chapters', 'ch1.md'), 'needle in chapter 1');
      writeFile(path.join(proj, 'chapters', 'ch10.md'), 'needle in chapter 10');
      writeFile(path.join(proj, 'chapters', 'vol1', 'ch2.md'), 'needle in nested vol1');
      writeFile(path.join(proj, 'chapters', 'vol1', 'part2', 'ch3.md'), 'needle in deep part2');
      writeFile(path.join(proj, 'chapters', 'ch1.md.bak'), 'needle in backup');
      writeFile(path.join(proj, 'settings', 'lore.md'), 'needle in lore');
      writeFile(path.join(proj, 'notes', 'a+b(1).txt'), 'needle in regex-meta name');
      // Known binary extensions containing ASCII "needle"
      writeFile(path.join(proj, 'assets', 'cover.png'), Buffer.from('PNG needle bytes'));
      writeFile(path.join(proj, 'materials', 'book.pdf'), Buffer.from('%PDF-1.7 needle'));
      // Disguised binary with .txt extension containing NUL byte
      writeFile(path.join(proj, 'notes', 'disguised.txt'), Buffer.from('needle\0binary-payload'));
      // Oversized file (> 2 MiB)
      writeFile(
        path.join(proj, 'notes', 'huge.txt'),
        `${'a'.repeat(2 * 1024 * 1024 + 64)}\nneedle\n`,
      );

      const allHits = searchProjectFilesWithStats(proj, 'needle', 100).results.map((r) =>
        r.path.replace(/\\/g, '/'),
      );
      expect(allHits).not.toContain('assets/cover.png');
      expect(allHits).not.toContain('materials/book.pdf');
      expect(allHits).not.toContain('notes/disguised.txt');
      expect(allHits).not.toContain('notes/huge.txt');
      expect(allHits).toContain('chapters/ch1.md');
      expect(allHits).toContain('notes/a+b(1).txt');

      // Filename-only globs (no '/')
      const mdOnly = searchProjectFilesWithStats(proj, 'needle', 100, '*.md').results.map((r) =>
        r.path.replace(/\\/g, '/'),
      );
      expect(mdOnly).toContain('chapters/ch1.md');
      expect(mdOnly).toContain('readme.md');
      expect(mdOnly).not.toContain('chapters/ch1.md.bak');
      expect(mdOnly).not.toContain('notes/a+b(1).txt');

      const singleCharWildcard = searchProjectFilesWithStats(
        proj,
        'needle',
        100,
        'ch?.md',
      ).results.map((r) => r.path.replace(/\\/g, '/'));
      expect(singleCharWildcard.sort()).toEqual([
        'chapters/ch1.md',
        'chapters/vol1/ch2.md',
        'chapters/vol1/part2/ch3.md',
      ]);

      // Path-scoped single '*' does not cross '/'
      const directChapters = searchProjectFilesWithStats(
        proj,
        'needle',
        100,
        'chapters/*.md',
      ).results.map((r) => r.path.replace(/\\/g, '/'));
      expect(directChapters.sort()).toEqual(['chapters/ch1.md', 'chapters/ch10.md']);

      // Path-scoped '**/' matches zero or more subdirectories
      const recursiveChapters = searchProjectFilesWithStats(
        proj,
        'needle',
        100,
        'chapters/**/*.md',
      ).results.map((r) => r.path.replace(/\\/g, '/'));
      expect(recursiveChapters.sort()).toEqual([
        'chapters/ch1.md',
        'chapters/ch10.md',
        'chapters/vol1/ch2.md',
        'chapters/vol1/part2/ch3.md',
      ]);

      // Leading '**/' matches both root and nested files
      const anyDepthMd = searchProjectFilesWithStats(proj, 'needle', 100, '**/*.md').results.map(
        (r) => r.path.replace(/\\/g, '/'),
      );
      expect(anyDepthMd).toContain('readme.md');
      expect(anyDepthMd).toContain('chapters/vol1/part2/ch3.md');
      expect(anyDepthMd).not.toContain('chapters/ch1.md.bak');

      // Regex metacharacters in glob pattern are escaped literally
      const metaName = searchProjectFilesWithStats(
        proj,
        'needle',
        100,
        'notes/a+b(1).txt',
      ).results.map((r) => r.path.replace(/\\/g, '/'));
      expect(metaName).toEqual(['notes/a+b(1).txt']);
    });
  });

  // ── 4. [Macro P2-2] modelProviderIpc.ts:resolveListModelsRequest ad-hoc blocked header stripping ──

  describe('[Macro P2-2] modelProviderIpc strips BLOCKED_CUSTOM_HEADER_NAMES in ad-hoc & persisted paths', () => {
    it('strips Host, Content-Length, Content-Type, Accept case-insensitively on ad-hoc list-remote-models requests', async () => {
      hoisted.netFetch.mockReset().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ data: [{ id: 'gpt-4o-mini' }] }),
        text: async () => JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }),
      } as Response);

      registerModelProviderIpc();
      const handler = hoisted.handlers.get('model:list-remote-models')!;

      await expect(
        handler(mainFrameEvent(), {
          protocol: 'openai-compatible',
          baseUrl: 'https://gw.example.com',
          apiKey: 'sk-adhoc-1',
          customHeaders: {
            '  Host  ': 'evil.internal',
            'CONTENT-LENGTH': '9999',
            ' Content-Type ': 'text/plain',
            accept: 'text/html',
            'X-Gateway-Auth': 'valid-token',
          },
        }),
      ).resolves.toHaveLength(1);

      const passedHeaders = hoisted.netFetch.mock.calls[0]?.[1]?.headers ?? {};
      const lowerKeys = new Set(Object.keys(passedHeaders).map((k) => k.toLowerCase()));
      expect(passedHeaders['X-Gateway-Auth']).toBe('valid-token');
      expect(lowerKeys.has('host')).toBe(false);
      expect(lowerKeys.has('content-length')).toBe(false);
      expect(passedHeaders['Content-Type']).toBeUndefined();
      expect(passedHeaders['accept']).not.toBe('text/html');
    });

    it('also strips BLOCKED_CUSTOM_HEADER_NAMES from persisted keyId headers when incoming customHeaders is omitted', async () => {
      hoisted.readModelConfigFromDisk.mockReturnValue({
        keys: [
          {
            id: 'key_blocked_test',
            name: 'Relay',
            protocol: 'openai-compatible',
            apiKey: 'sk-saved',
            baseUrl: 'https://relay.example.com',
            customHeaders: {
              ' HOST ': 'spoofed.internal',
              'Content-Length': '123',
              'X-Tenant': 'alpha',
            },
            models: [],
          },
        ],
      });

      hoisted.netFetch.mockReset().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ data: [{ id: 'gpt-4o-mini' }] }),
        text: async () => JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }),
      } as Response);

      registerModelProviderIpc();
      const handler = hoisted.handlers.get('model:list-remote-models')!;
      await expect(handler(mainFrameEvent(), { keyId: 'key_blocked_test' })).resolves.toHaveLength(
        1,
      );

      const passedHeaders = hoisted.netFetch.mock.calls[0]?.[1]?.headers ?? {};
      const lowerKeys = new Set(Object.keys(passedHeaders).map((k) => k.toLowerCase()));
      expect(passedHeaders['X-Tenant']).toBe('alpha');
      expect(lowerKeys.has('host')).toBe(false);
      expect(lowerKeys.has('content-length')).toBe(false);
    });
  });
});
