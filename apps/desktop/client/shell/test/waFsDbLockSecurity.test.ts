import { createHash } from 'node:crypto';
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
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  ipcHandle: vi.fn(),
  ipcOn: vi.fn(),
  send: vi.fn(),
  trashItem: vi.fn(async (_p: string) => undefined),
  openPath: vi.fn(async (_p: string) => ''),
  showItemInFolder: vi.fn((_p: string) => undefined),
  openExternal: vi.fn(async (_u: string) => undefined),
  deleteProject: vi.fn(),
  initRepo: vi.fn(async () => ({ initialized: true })),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: mocks.ipcHandle,
    on: mocks.ipcOn,
  },
  shell: {
    trashItem: mocks.trashItem,
    openPath: mocks.openPath,
    showItemInFolder: mocks.showItemInFolder,
    openExternal: mocks.openExternal,
  },
  BrowserWindow: {
    getAllWindows: () => [{ webContents: { send: mocks.send } }],
  },
  app: {
    getPath: () => path.join(os.tmpdir(), 'closure-fake-userdata-non-sensitive-test'),
  },
}));

vi.mock('../main/ipc/gitIpc', () => ({
  initRepo: mocks.initRepo,
  isGitRepo: vi.fn(() => false),
  statusCount: vi.fn(() => 0),
  createNode: vi.fn(),
}));
vi.mock('../main/windowMaterialRuntime', () => ({
  computeWindowMaterialState: vi.fn(() => ({ effective: 'opaque' })),
  installReducedTransparencyWatcher: vi.fn(),
}));
vi.mock('../main/config/userPreferencesStore', () => ({
  readUserPreferencesFromDisk: vi.fn(() => ({})),
}));
vi.mock('../main/ipc/projectLifecycle', () => ({
  deleteProject: mocks.deleteProject,
  registerProjectLifecycleTeardownHook: vi.fn(),
  duplicateProject: vi.fn(),
  renameProject: vi.fn(),
}));

import {
  allowPath,
  allowReadableStaticRoot,
  allowRevealableRoot,
  allowWritableProjectRoot,
  assertRevealablePath,
  assertSafePath,
  assertStrictlyInside,
  assertWritableSafePath,
  clearShowcaseWriteGuards,
  clearTransientFileGrants,
  consumeTransientFileGrant,
  getProjectsRoot,
  initProjectsRoot,
  issueTransientFileGrant,
  registerShowcaseWriteGuard,
  revokePath,
} from '@closure/shell-core/core/pathGuard';
import { registerProjectFileIpc } from '../main/ipc/projectFileIpc';
import { registerWindowIpc } from '../main/ipc/windowIpc';
import { executeSafeDelete } from '../main/ipc/safeDelete/executeEntityAndAssetDelete';
import {
  dismissStaleFieldsHandler,
  saveProjectWithLockGuard,
} from '../main/ipc/toolHandlers/projectHandlers';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  ArtifactIntegrityError,
  ArtifactSecurityError,
  VerifiedArtifactDownloader,
  extractVerifiedZipArchive,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

function makeMainFrameEvent(senderId = 42) {
  const mainFrame = { url: 'file:///closure/renderer/index.html' };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}

function makeSubFrameEvent(senderId = 42) {
  const mainFrame = { url: 'file:///closure/renderer/index.html' };
  const subFrame = { url: 'closure-studio://local/index.html' };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: subFrame,
  };
}

function getIpcHandle(channel: string): (...args: any[]) => Promise<any> {
  const found = mocks.ipcHandle.mock.calls.find(([c]) => c === channel);
  if (!found) throw new Error(`missing ipcMain.handle: ${channel}`);
  return found[1];
}

function getIpcOn(channel: string): (...args: any[]) => any {
  const found = mocks.ipcOn.mock.calls.find(([c]) => c === channel);
  if (!found) throw new Error(`missing ipcMain.on: ${channel}`);
  return found[1];
}

describe('Wave A1 wa-fs-db-lock security & durability regression suite', () => {
  let tmpRoot = '';
  let docsDir = '';
  let projectDir = '';
  let staticDir = '';

  beforeEach(() => {
    vi.clearAllMocks();
    clearShowcaseWriteGuards();
    clearTransientFileGrants();
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-wa-fs-db-lock-'));
    docsDir = path.join(tmpRoot, 'Docs');
    initProjectsRoot(docsDir);
    projectDir = path.join(getProjectsRoot(), 'novel-alpha');
    staticDir = path.join(tmpRoot, 'static-readonly');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(path.join(projectDir, 'project.yaml'), 'meta:\n  name: Alpha\n', 'utf8');
  });

  afterEach(() => {
    clearShowcaseWriteGuards();
    clearTransientFileGrants();
    revokePath(staticDir);
    rmBestEffort(tmpRoot);
  });

  describe('1. Layered pathGuard, registerShowcaseWriteGuard & TransientFileGrant (M-P0-02/03, M-P1-03)', () => {
    it('separates readableStaticRoots, writableProjectRoots, revealableRoots and enforces assertStrictlyInside', () => {
      allowReadableStaticRoot(staticDir);
      const staticFile = path.join(staticDir, 'bg.png');
      writeFileSync(staticFile, 'png');

      // Readable static root passes assertSafePath & assertRevealablePath, but FAILS assertWritableSafePath!
      expect(() => assertSafePath(staticFile)).not.toThrow();
      expect(() => assertRevealablePath(staticFile)).not.toThrow();
      expect(() => assertWritableSafePath(staticFile)).toThrow(/outside writable scope/i);

      // assertStrictlyInside forbids resolved === base
      expect(() => assertStrictlyInside(projectDir, projectDir)).toThrow(/strictly inside/i);
      expect(() => assertStrictlyInside(getProjectsRoot(), getProjectsRoot())).toThrow(
        /strictly inside/i,
      );
      expect(() =>
        assertStrictlyInside(projectDir, path.join(projectDir, 'chapters', 'ch1.md')),
      ).not.toThrow();

      // Pluggable showcase write guard intercepts writes to guarded paths
      const unregister = registerShowcaseWriteGuard((resolvedPath) => {
        if (resolvedPath.toLowerCase().includes('novel-alpha')) {
          throw new Error('SHOWCASE_SANDBOX_READONLY_ERROR');
        }
      });
      expect(() => assertWritableSafePath(path.join(projectDir, 'chapters', 'ch1.md'))).toThrow(
        'SHOWCASE_SANDBOX_READONLY_ERROR',
      );
      unregister();
      expect(() =>
        assertWritableSafePath(path.join(projectDir, 'chapters', 'ch1.md')),
      ).not.toThrow();

      // Explicit revealable root works for reveal without granting write
      const revealOnly = path.join(tmpRoot, 'reveal-only');
      mkdirSync(revealOnly, { recursive: true });
      allowRevealableRoot(revealOnly);
      expect(() => assertRevealablePath(revealOnly)).not.toThrow();
      expect(() => assertWritableSafePath(revealOnly)).toThrow();
      revokePath(revealOnly);
    });

    it('issues, validates, and consumes single-use TransientFileGrant bound to sender & purpose', () => {
      const externalFile = path.join(tmpRoot, 'picked-cover.png');
      writeFileSync(externalFile, 'png');

      const grant = issueTransientFileGrant(externalFile, {
        senderId: 7,
        purpose: 'cover-image',
        maxUses: 1,
      });
      expect(grant.grantId).toMatch(/^grant_/);

      // Wrong sender or wrong purpose is rejected without consuming
      expect(() =>
        consumeTransientFileGrant(grant.grantId, { senderId: 99, purpose: 'cover-image' }),
      ).toThrow(/sender mismatch/i);
      expect(() =>
        consumeTransientFileGrant(grant.grantId, { senderId: 7, purpose: 'wrong' }),
      ).toThrow(/purpose mismatch/i);

      // Matching sender + purpose succeeds once, then expires
      expect(
        consumeTransientFileGrant(grant.grantId, { senderId: 7, purpose: 'cover-image' }),
      ).toBeTruthy();
      expect(() =>
        consumeTransientFileGrant(grant.grantId, { senderId: 7, purpose: 'cover-image' }),
      ).toThrow(/invalid or expired/i);
    });

    it('blocks dangling symlinks pointing outside project root (D3:P2-1)', () => {
      const outsideTarget = path.join(tmpRoot, 'outside-never-created', 'pwn.cmd');
      const danglingLink = path.join(projectDir, 'chapters', 'dangling-link.md');
      let created = false;
      try {
        symlinkSync(outsideTarget, danglingLink, 'file');
        created = true;
      } catch {
        // Windows without Developer Mode may disallow symlink creation; skip assertion cleanly if OS denies EPERM
      }
      if (created) {
        expect(() => assertStrictlyInside(projectDir, danglingLink)).toThrow(/strictly inside/i);
        expect(() => assertWritableSafePath(danglingLink)).toThrow(/outside writable scope/i);
      }
    });
  });

  describe('2. safeDeleteCoordinator — zero silent rm -rf fallback (M-P0-01)', () => {
    it('throws the real error and preserves project files when shell.trashItem fails (NEVER degrades to rm -rf)', async () => {
      const chapterFile = path.join(projectDir, 'chapters', 'ch1.md');
      writeFileSync(chapterFile, '珍贵的十万字手稿', 'utf8');

      mocks.deleteProject.mockImplementation(
        async (dir: string, trashFn: (p: string) => Promise<void>) => {
          try {
            await trashFn(dir);
            return { ok: true };
          } catch {
            return { ok: false, error: 'operation-failed' };
          }
        },
      );

      const failingTrashPort = vi.fn(async () => {
        throw new Error('EBUSY: recycle bin unavailable on network drive');
      });

      await expect(
        executeSafeDelete({
          projectPath: projectDir,
          target: { kind: 'project', id: '00001' },
          trashProjectDir: failingTrashPort,
        }),
      ).rejects.toThrow(/recycle bin unavailable/i);

      // Manuscript MUST still exist intact on disk!
      expect(existsSync(chapterFile)).toBe(true);
      expect(readFileSync(chapterFile, 'utf8')).toBe('珍贵的十万字手稿');
    });

    it('supports explicit permanentDeleteConfirmed: true only when explicitly confirmed', async () => {
      const ephemeralProj = path.join(getProjectsRoot(), 'to-permanent-delete');
      mkdirSync(ephemeralProj, { recursive: true });
      writeFileSync(path.join(ephemeralProj, 'project.yaml'), 'meta:\n  name: Temp\n', 'utf8');

      mocks.deleteProject.mockImplementation(
        async (dir: string, trashFn: (p: string) => Promise<void>) => {
          await trashFn(dir);
          return { ok: true };
        },
      );

      const res = await executeSafeDelete({
        projectPath: ephemeralProj,
        target: { kind: 'project', id: '00099' },
        permanentDeleteConfirmed: true,
      });

      expect(res.ok).toBe(true);
      expect(existsSync(ephemeralProj)).toBe(false);
    });
  });

  describe('3. projectFileIpc & windowIpc — RCE, root deletion & sensitive import guards (M-P0-02/03, M-P1-03)', () => {
    it('project:delete-entry blocks PROJECTS_ROOT, project root, and subframe callers; uses trashItem for nested entries without rm fallback', async () => {
      const trashSpy = vi.fn(async () => undefined);
      registerProjectFileIpc({ trashItem: trashSpy });
      const deleteEntry = getIpcHandle('project:delete-entry');

      // 1. Subframe rejected
      await expect(
        deleteEntry(makeSubFrameEvent(), path.join(projectDir, 'chapters', 'ch1.md')),
      ).rejects.toThrow(/untrusted-frame/);

      // 2. Deleting PROJECTS_ROOT refused!
      await expect(deleteEntry(makeMainFrameEvent(), getProjectsRoot())).rejects.toThrow(
        /protected root/i,
      );

      // 3. Deleting project root itself refused!
      await expect(deleteEntry(makeMainFrameEvent(), projectDir)).rejects.toThrow(
        /strictly inside|outside a managed project|protected root/i,
      );

      // 4. Direct chapter deletion is blocked and must use safe delete
      const chapterDraft = path.join(projectDir, 'chapters', 'draft.md');
      writeFileSync(chapterDraft, 'hello chapter', 'utf8');
      await expect(deleteEntry(makeMainFrameEvent(), chapterDraft)).rejects.toThrow(
        /chapter-delete-requires-safe-delete/,
      );
      expect(trashSpy).not.toHaveBeenCalled();

      // 5. Non-chapter nested file goes through trashItem (not rmSync)
      const notesDir = path.join(projectDir, 'notes');
      mkdirSync(notesDir, { recursive: true });
      const note = path.join(notesDir, 'draft.md');
      writeFileSync(note, 'hello', 'utf8');
      expect(await deleteEntry(makeMainFrameEvent(), note)).toBe(true);
      expect(trashSpy).toHaveBeenCalledWith(note);

      // 6. If trashItem throws, file is NOT destroyed via rmSync
      trashSpy.mockRejectedValueOnce(new Error('trash full'));
      expect(await deleteEntry(makeMainFrameEvent(), note)).toBe(false);
      expect(existsSync(note)).toBe(true);
    });

    it('project:write-file rejects dangerous executables (.bat/.ps1/.vbs/.exe/.js/.wsf/...) while allowing creative assets (.md/.txt/.json/.yaml)', async () => {
      registerProjectFileIpc();
      const writeFile = getIpcHandle('project:write-file');

      await expect(
        writeFile(
          makeSubFrameEvent(),
          path.join(projectDir, 'chapters', 'ch1.md'),
          'from subframe',
        ),
      ).rejects.toThrow(/untrusted-frame/i);

      for (const badName of [
        'pwn.bat',
        'run.cmd',
        'drop.ps1',
        'evil.vbs',
        'x.lnk',
        'bin.exe',
        'm.msi',
        's.scr',
        'c.com',
        'h.hta',
        'a.js',
        'w.wsf',
        'sneaky.bat.',
      ]) {
        await expect(
          writeFile(makeMainFrameEvent(), path.join(projectDir, 'chapters', badName), 'echo hi'),
        ).rejects.toThrow(/dangerous executable/i);
      }

      // Legitimate creative files remain 100% writable
      for (const goodName of ['ch1.md', 'notes.txt', 'outline.json', 'world.yaml']) {
        const target = path.join(projectDir, 'chapters', goodName);
        expect(await writeFile(makeMainFrameEvent(), target, 'valid content')).toBe(true);
        expect(readFileSync(target, 'utf8')).toBe('valid content');
      }
    });

    it('shell:open-path requires mainFrame and strictly non-symlink directories (blocks executable file RCE)', () => {
      registerWindowIpc(() => null);
      const openPathHandler = getIpcOn('shell:open-path');
      const showItemHandler = getIpcOn('shell:show-item-in-folder');
      const openExternalHandler = getIpcOn('shell:open-external');

      const batFile = path.join(projectDir, 'payload.bat');
      writeFileSync(batFile, 'calc.exe', 'utf8');

      // Subframe calls safely rejected (fail-closed without uncaught throw) by registerGuardedIpcOn across all 3 shell IPCs
      expect(() => openPathHandler(makeSubFrameEvent(), projectDir)).not.toThrow();
      expect(() => showItemHandler(makeSubFrameEvent(), batFile)).not.toThrow();
      expect(() => openExternalHandler(makeSubFrameEvent(), 'https://example.com')).not.toThrow();
      expect(mocks.openPath).not.toHaveBeenCalled();
      expect(mocks.showItemInFolder).not.toHaveBeenCalled();
      expect(mocks.openExternal).not.toHaveBeenCalled();

      // Main frame calling shell:open-path on a FILE (even inside allowed root) is BLOCKED!
      openPathHandler(makeMainFrameEvent(), batFile);
      expect(mocks.openPath).not.toHaveBeenCalled();

      // Main frame calling shell:open-path on a real DIRECTORY succeeds
      openPathHandler(makeMainFrameEvent(), projectDir);
      expect(mocks.openPath).toHaveBeenCalledOnce();
    });
  });

  describe('4. projectHandlers write-lock invariant (M-P0-09)', () => {
    it('dismissStaleFieldsHandler runs under withProjectLock, increments meta.version & updated_at, and saveProjectWithLockGuard rejects unlocked writes', async () => {
      const realProj = path.join(getProjectsRoot(), 'lock-check-novel');
      mkdirSync(realProj, { recursive: true });
      const doc = createEmptyProjectDocument('写锁检验');
      doc.meta.version = 3;
      doc.meta.updated_at = '2026-01-01T00:00:00.000Z';
      doc.field_metadata = {
        ...doc.field_metadata,
        scene_graph: { version: 1, source: 'user', locked: false, stale: true, dependsOn: [] },
      };
      saveProject(realProj, doc);

      // Direct saveProjectWithLockGuard outside withProjectLock MUST throw!
      expect(() => saveProjectWithLockGuard(realProj, doc)).toThrow(/project-write-lock-not-held/);

      // Inside withProjectLock it succeeds
      await withProjectLock(realProj, () => {
        expect(isProjectLockHeld(realProj)).toBe(true);
        expect(() => saveProjectWithLockGuard(realProj, doc)).not.toThrow();
      });

      // dismissStaleFieldsHandler acquires lock, clears stale, bumps meta.version (3 -> 4) & updated_at
      const res = await dismissStaleFieldsHandler({
        params: { fields: ['scene_graph'] },
        projectDir: realProj,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(res.metadata?.ok).toBe(true);
      expect(res.metadata?.dismissed).toEqual(['scene_graph']);

      const reloaded = loadProject(realProj)!;
      expect(reloaded.field_metadata?.scene_graph?.stale).toBe(false);
      expect(reloaded.meta.version).toBe(4);
      expect(reloaded.meta.updated_at).not.toBe('2026-01-01T00:00:00.000Z');
    });
  });

  describe('5. VerifiedArtifactDownloader — HTTPS, allowlist, SSRF, SHA-256 & safe ZIP extraction (M-P1-08)', () => {
    const publicGuard = async () => undefined;

    it('rejects non-HTTPS, untrusted domains, loopback/private IPs, 302-to-loopback redirects, missing/mismatched SHA-256, and accepts verified artifacts', async () => {
      const payload = Buffer.from('verified-tool-binary');
      const validSha = createHash('sha256').update(payload).digest('hex');

      const downloader = new VerifiedArtifactDownloader({
        allowedDomains: ['github.com', 'objects.githubusercontent.com'],
        guard: publicGuard,
        fetchFn: async (url) => {
          if (url === 'https://github.com/redirect-ssrf') {
            return new Response(null, {
              status: 302,
              headers: { location: 'https://127.0.0.1/secret' },
            });
          }
          if (url === 'https://github.com/redirect-untrusted') {
            return new Response(null, {
              status: 302,
              headers: { location: 'https://evil.attacker.example/malware.exe' },
            });
          }
          return new Response(payload, {
            status: 200,
            headers: { 'content-length': String(payload.byteLength) },
          });
        },
      });

      // Non-HTTPS
      await expect(
        downloader.downloadToBuffer({ url: 'http://github.com/a.bin', expectedSha256: validSha }),
      ).rejects.toThrow(ArtifactSecurityError);

      // Untrusted domain
      await expect(
        downloader.downloadToBuffer({
          url: 'https://evil.example/a.bin',
          expectedSha256: validSha,
        }),
      ).rejects.toThrow(/allowlist/i);

      // Loopback / private IP (blocked by allowedHosts / SSRF guard)
      await expect(
        downloader.downloadToBuffer({ url: 'https://127.0.0.1/a.bin', expectedSha256: validSha }),
      ).rejects.toThrow(/private\/loopback|allowlist|not in allowedHosts/i);

      // 302 redirect to loopback
      await expect(
        downloader.downloadToBuffer({
          url: 'https://github.com/redirect-ssrf',
          expectedSha256: validSha,
        }),
      ).rejects.toThrow(/private\/loopback|allowlist|not in allowedHosts/i);

      // 302 redirect to untrusted domain
      await expect(
        downloader.downloadToBuffer({
          url: 'https://github.com/redirect-untrusted',
          expectedSha256: validSha,
        }),
      ).rejects.toThrow(/allowlist/i);

      // Missing SHA-256 fails closed
      await expect(
        downloader.downloadToBuffer({ url: 'https://github.com/ok.bin' }),
      ).rejects.toThrow(ArtifactIntegrityError);

      // Mismatched SHA-256 fails closed
      await expect(
        downloader.downloadToBuffer({
          url: 'https://github.com/ok.bin',
          expectedSha256: 'f'.repeat(64),
        }),
      ).rejects.toThrow(/SHA-256 mismatch/i);

      // Valid HTTPS + allowlisted domain + matching SHA-256 succeeds
      const ok = await downloader.downloadToBuffer({
        url: 'https://github.com/ok.bin',
        expectedSha256: validSha,
      });
      expect(ok.sha256).toBe(validSha);
      expect(ok.bytes.equals(payload)).toBe(true);
    });

    it('extractVerifiedZipArchive rejects ZipSlip traversal and uncompressed size bombs', async () => {
      const evilZip = new JSZip();
      // Create with same-length safe name then patch raw ZIP headers to real `../escape.txt` (bypassing JSZip write-time normalization)
      evilZip.file('aa/escape.txt', 'pwn');
      const rawBuf = await evilZip.generateAsync({ type: 'nodebuffer' });
      const patched = Buffer.from(rawBuf);
      let cursor = 0;
      while (true) {
        const idx = patched.indexOf(Buffer.from('aa/escape.txt'), cursor);
        if (idx === -1) break;
        Buffer.from('../escape.txt').copy(patched, idx);
        cursor = idx + 13;
      }
      const evilZipPath = path.join(tmpRoot, 'evil.zip');
      writeFileSync(evilZipPath, patched);

      await expect(
        extractVerifiedZipArchive(evilZipPath, path.join(tmpRoot, 'out-evil')),
      ).rejects.toThrow(/越界路径/);

      const bigZip = new JSZip();
      bigZip.file('big.txt', 'A'.repeat(2048));
      const bigZipPath = path.join(tmpRoot, 'big.zip');
      writeFileSync(bigZipPath, await bigZip.generateAsync({ type: 'nodebuffer' }));

      await expect(
        extractVerifiedZipArchive(bigZipPath, path.join(tmpRoot, 'out-big'), {
          maxUncompressedBytes: 512,
        }),
      ).rejects.toThrow(/uncompressed limit|exceeds/i);
    });
  });
});
