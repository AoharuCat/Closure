import * as nodeFs from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getName: () => 'closure-test',
    getPath: () => os.tmpdir(),
    setName: vi.fn(),
    setPath: vi.fn(),
  },
  shell: {
    openExternal: vi.fn(),
  },
  net: {
    fetch: vi.fn(
      async () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200 }),
    ),
  },
  webContents: {
    getAllWebContents: () => [],
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));
import { foldPathForDenyOrKey, normalizeUnicodePath } from '@closure/shared-contracts';
import {
  clearVolumeCaseSensitivityCacheForTest,
  isCaseInsensitiveVolumeSync,
  isMacosSystemRootSymlinkAlias,
  normalizeScopePathForCompare,
} from '@closure/shell-core/platform/macosPath';
import {
  allowPath,
  assertNotDangerousExecutableFile,
  assertWithinProject,
  clearTransientFileGrants,
  consumeTransientFileGrant,
  isDangerousExecutableExtension,
  isProtectedRootPath,
  isSafePath,
  issueTransientFileGrant,
  normalizeProjectKey,
  revokePath,
} from '@closure/shell-core/core/pathGuard';
import { validatePrivateProfileRoot } from '../main/bootstrap/privateProfile';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';
import { registerSelfWrite, unwatchProject, watchProject } from '../main/fs/projectWatcher';
import * as watchFactory from '@closure/storage-engine/fs/watchFactory';
import * as toolNotify from '@closure/shell-core/core/toolNotify';
import {
  isRestrictedAdultRelativePath,
  normalizeComparableRelPath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { assertValidProjectAssetRelativePath } from '@closure/media-research/imageStudio/visualDiskScanAuthority';
import { captureManuscriptExportSnapshot } from '@closure/media-research/fs/manuscriptExportSnapshot';
import { fetchClosureFile, relativeIfInside } from '../main/orisonFileProtocol';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeStat(dev: number, ino: number, isDir = false) {
  return {
    dev,
    ino,
    isDirectory: () => isDir,
    isSymbolicLink: () => false,
  };
}

afterEach(() => {
  clearVolumeCaseSensitivityCacheForTest();
  clearTransientFileGrants();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

describe('macOS APFS case-sensitivity & CJK NFC/NFD path normalization', () => {
  it('supports dual APFS volumes (case-insensitive dev=100 & case-sensitive dev=200) with per-dev caching and Fail-Closed indeterminate fallback', () => {
    const lstatMock = vi.fn((p: string) => {
      // Volume 100: APFS case-insensitive
      if (p.toLowerCase() === '/volumes/machd/users/alice') {
        return makeFakeStat(100, 1001, true);
      }
      if (p.toLowerCase() === '/volumes/machd/users/alice/book.md') {
        return makeFakeStat(100, 1002, false);
      }
      // Volume 200: APFS case-sensitive (only exact casing matches)
      if (p === '/Volumes/CaseSens/Projects') {
        return makeFakeStat(200, 2001, true);
      }
      if (p === '/Volumes/CaseSens/Projects/Novel.md') {
        return makeFakeStat(200, 2002, false);
      }
      // Volume 300: non-ASCII only path with unreadable directory -> indeterminate -> Fail-Closed false
      if (p === '/300') {
        return makeFakeStat(300, 3001, true);
      }
      const err = Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      throw err;
    });

    const readdirMock = vi.fn((p: string) => {
      if (p === '/300') return ['12345', '第一章'];
      return [];
    });

    const ci = isCaseInsensitiveVolumeSync('/Volumes/MacHD/Users/Alice/book.md', {
      platform: 'darwin',
      lstatSync: lstatMock,
      readdirSync: readdirMock,
    });
    expect(ci).toBe(true);

    const cs = isCaseInsensitiveVolumeSync('/Volumes/CaseSens/Projects/Novel.md', {
      platform: 'darwin',
      lstatSync: lstatMock,
      readdirSync: readdirMock,
    });
    expect(cs).toBe(false);

    // Indeterminate volume returns false (Fail-Closed)
    const unknown = isCaseInsensitiveVolumeSync('/300', {
      platform: 'darwin',
      lstatSync: lstatMock,
      readdirSync: readdirMock,
    });
    expect(unknown).toBe(false);

    // Non-darwin constants
    expect(isCaseInsensitiveVolumeSync('/anything', { platform: 'win32' })).toBe(true);
    expect(isCaseInsensitiveVolumeSync('/anything', { platform: 'linux' })).toBe(false);

    // Verify allow-compare respects per-volume sensitivity on darwin
    const normCiA = normalizeScopePathForCompare('/Volumes/MacHD/Users/Alice/Book.md', 'darwin', {
      lstatSync: lstatMock,
      readdirSync: readdirMock,
    });
    const normCiB = normalizeScopePathForCompare('/volumes/machd/users/alice/book.md', 'darwin', {
      lstatSync: lstatMock,
      readdirSync: readdirMock,
    });
    expect(normCiA).toBe(normCiB);

    const normCsA = normalizeScopePathForCompare('/Volumes/CaseSens/Projects/Novel.md', 'darwin', {
      lstatSync: lstatMock,
      readdirSync: readdirMock,
    });
    const normCsB = normalizeScopePathForCompare('/Volumes/CaseSens/Projects/novel.md', 'darwin', {
      lstatSync: lstatMock,
      readdirSync: readdirMock,
    });
    expect(normCsA).not.toBe(normCsB);
  });

  it('normalizes Hangul, Japanese dakuten, and accented Latin NFD/NFC identically across pathGuard, TransientFileGrant, writeLock, visualDiskScanAuthority, and restrictedBlockSanitizer', () => {
    const hangulNfc = '한국어소설';
    const hangulNfd = hangulNfc.normalize('NFD');
    const kanaNfc = 'ポケットモンスター_が';
    const kanaNfd = kanaNfc.normalize('NFD');
    const latinNfc = 'café_résumé';
    const latinNfd = latinNfc.normalize('NFD');

    expect(hangulNfc).not.toBe(hangulNfd);
    expect(kanaNfc).not.toBe(kanaNfd);
    expect(latinNfc).not.toBe(latinNfd);

    const root = makeTempDir('closure-darwin-nfc-');
    allowPath(root);
    try {
      const targetNfc = path.join(root, hangulNfc, `${kanaNfc}-${latinNfc}.md`);
      const targetNfd = path.join(root, hangulNfd, `${kanaNfd}-${latinNfd}.md`);

      expect(isSafePath(root, targetNfc)).toBe(true);
      expect(isSafePath(root, targetNfd)).toBe(true);
      expect(() => assertWithinProject(root, targetNfd)).not.toThrow();
      expect(normalizeProjectKey(targetNfc)).toBe(normalizeProjectKey(targetNfd));
      expect(projectWriteKey(targetNfc)).toBe(projectWriteKey(targetNfd));
      expect(isProtectedRootPath(root.normalize('NFD'))).toBe(true);

      // TransientFileGrant issued with NFC matches NFD expectedPath
      const grant = issueTransientFileGrant(targetNfc, { purpose: 'import-file', senderId: 7 });
      expect(() =>
        consumeTransientFileGrant(grant.grantId, {
          purpose: 'import-file',
          senderId: 7,
          expectedPath: targetNfd,
        }),
      ).not.toThrow();

      // Restricted adult path & sanitizer NFC/NFD parity
      const adultRelNfd = `settings/r18/${hangulNfd}/${latinNfd}.md`;
      const adultRelNfc = `settings/r18/${hangulNfc}/${latinNfc}.md`;
      expect(normalizeComparableRelPath(adultRelNfd)).toBe(normalizeComparableRelPath(adultRelNfc));
      expect(isRestrictedAdultRelativePath(adultRelNfd)).toBe(true);

      // Visual disk scan relative path NFC normalization
      const validAssetRel = assertValidProjectAssetRelativePath(`assets/images/${kanaNfd}.png`);
      expect(validAssetRel).toBe(`assets/images/${kanaNfc}.png`);

      // Darwin APFS deny-key folding folds case + NFD
      expect(foldPathForDenyOrKey(`/Users/Alice/${hangulNfd}/Cover.PNG`, 'darwin')).toBe(
        foldPathForDenyOrKey(`/users/alice/${hangulNfc}/cover.png`, 'darwin'),
      );
    } finally {
      revokePath(root);
    }
  });

  it('blocks macOS dangerous executable extensions and .app/.workflow/.scptd bundle segments', () => {
    const dangerousSamples = [
      '/proj/evil.scpt',
      '/proj/evil.scptd',
      '/proj/evil.applescript',
      '/proj/auto.workflow',
      '/proj/install.pkg',
      '/proj/install.mpkg',
      '/proj/image.dmg',
      '/proj/libhack.dylib',
      '/proj/libhack.so',
      '/proj/run.action',
      '/proj/inject.osax',
      '/proj/shell.terminal',
      '/proj/helper.tool',
      '/proj/open.inetloc',
      '/proj/link.webloc',
      '/proj/file.fileloc',
      '/proj/script.zsh',
      '/proj/script.bash',
      '/proj/Trojan.app/Contents/MacOS/readme.txt',
      '/proj/Runner.workflow/Contents/document.wflow',
      '/proj/Hidden.scptd/Contents/Info.plist',
    ];
    for (const sample of dangerousSamples) {
      expect(isDangerousExecutableExtension(sample), `expected dangerous: ${sample}`).toBe(true);
      expect(() => assertNotDangerousExecutableFile(sample)).toThrow(/dangerous executable/i);
    }

    // Benign manuscript & asset files remain allowed
    for (const safe of ['/proj/chapters/ch-1.md', '/proj/assets/cover.png', '/proj/project.yaml']) {
      expect(isDangerousExecutableExtension(safe)).toBe(false);
    }
  });

  it('allows macOS /tmp & /var system root symlink aliases in privateProfile while rejecting user symlinks', () => {
    expect(
      isMacosSystemRootSymlinkAlias('/tmp/closure-test', '/private/tmp/closure-test', 'darwin'),
    ).toBe(true);
    expect(
      isMacosSystemRootSymlinkAlias('/var/folders/ab/c', '/private/var/folders/ab/c', 'darwin'),
    ).toBe(true);
    expect(
      isMacosSystemRootSymlinkAlias('/tmp/closure-test', '/private/tmp/closure-test', 'linux'),
    ).toBe(false);
    expect(isMacosSystemRootSymlinkAlias('/tmp/evil-link', '/Users/victim/data', 'darwin')).toBe(
      false,
    );
    expect(isMacosSystemRootSymlinkAlias('/Users/me/link', '/Users/me/real', 'darwin')).toBe(false);

    // /var/folders/... -> /private/var/folders/... passes on darwin
    expect(() =>
      validatePrivateProfileRoot('/var/folders/xx/closure-profile', {
        platform: 'darwin',
        realpathSync: (p) => (p.startsWith('/var/') ? `/private${p}` : p),
      }),
    ).not.toThrow();

    // /tmp/... -> /private/tmp/... passes on darwin
    expect(() =>
      validatePrivateProfileRoot('/tmp/closure-profile', {
        platform: 'darwin',
        realpathSync: (p) => (p.startsWith('/tmp/') ? `/private${p}` : p),
      }),
    ).not.toThrow();

    // User symlink inside /tmp pointing elsewhere is STILL rejected Fail-Closed
    expect(() =>
      validatePrivateProfileRoot('/tmp/evil-link', {
        platform: 'darwin',
        realpathSync: () => '/private/tmp/other-target',
      }),
    ).toThrow(/closure-private-profile:.*realpath containment/);

    // Non-system symlink in /Users is rejected
    expect(() =>
      validatePrivateProfileRoot('/Users/alice/symlink-profile', {
        platform: 'darwin',
        realpathSync: () => '/Users/alice/real-profile',
      }),
    ).toThrow(/closure-private-profile:.*realpath containment/);
  });

  it('matches NFD disk chapter names against NFC project.yaml entries in manuscriptExportSnapshot', async () => {
    const root = makeTempDir('closure-export-nfc-');
    allowPath(root);
    try {
      const chaptersDir = path.join(root, 'chapters');
      mkdirSync(chaptersDir, { recursive: true });
      const chIdNfc = 'café-1';
      const chIdNfd = chIdNfc.normalize('NFD');
      const chBody = '# Chapter Café\n\nBody text.';
      const chPath = path.join(chaptersDir, `${chIdNfc}.md`);
      writeFileSync(chPath, chBody, 'utf8');
      writeFileSync(
        path.join(root, 'project.yaml'),
        [
          'meta:',
          '  id: work-nfc',
          '  project_id: "00042"',
          '  name: "Café Novel"',
          '  type: novel',
          '  version: 1',
          '  created_at: "2026-11-27T00:00:00.000Z"',
          '  updated_at: "2026-11-27T00:00:00.000Z"',
          'storyboard:',
          '  shots: []',
          'novel:',
          '  chapters:',
          `    - id: "${chIdNfc}"`,
          '      title: "Café"',
          '      sort_order: 0',
          '      sections:',
          '        - id: sec-1',
          '          sort_order: 0',
          `          content_file: "chapters/${chIdNfc}.md"`,
        ].join('\n'),
        'utf8',
      );

      // Simulate macOS opendir returning NFD filename while project.yaml holds NFC
      let yielded = false;
      const snapshot = await captureManuscriptExportSnapshot(
        { projectPath: root, registryId: '00042' },
        {
          readProjectRegistration: () => ({ projectId: '00042', path: root }),
          fs: {
            opendirSync: (() => {
              yielded = false;
              return {
                readSync() {
                  if (yielded) return null;
                  yielded = true;
                  return {
                    name: `${chIdNfd}.md`,
                    isDirectory: () => false,
                    isSymbolicLink: () => false,
                    isFile: () => true,
                  };
                },
                closeSync() {},
              };
            }) as never,
            lstatSync: ((p: string, opts?: unknown) =>
              nodeFs.lstatSync(normalizeUnicodePath(String(p)), opts as never)) as never,
            realpathSync: ((p: string) =>
              nodeFs.realpathSync(normalizeUnicodePath(String(p)))) as never,
            openSync: ((p: string, flags: string) =>
              nodeFs.openSync(normalizeUnicodePath(String(p)), flags)) as never,
          },
        },
      );
      expect(snapshot.chapters).toHaveLength(1);
      expect(snapshot.chapters[0]?.id).toBe(chIdNfc);
    } finally {
      revokePath(root);
    }
  });

  it('suppresses FSEvents NFD self-writes and emits NFC relative paths in projectWatcher', async () => {
    const root = makeTempDir('closure-watcher-nfd-');
    allowPath(root);
    let capturedListener: ((event: string, filename: string | Buffer | null) => void) | undefined;
    const fakeWatcher = {
      close: vi.fn(),
      on: vi.fn(),
    };
    vi.spyOn(watchFactory, 'watchDir').mockImplementation((_dir, listener) => {
      capturedListener = listener as typeof capturedListener;
      return fakeWatcher as never;
    });
    const notifySpy = vi.spyOn(toolNotify, 'notifyUI').mockImplementation(() => {});

    try {
      watchProject(root);
      expect(capturedListener).toBeDefined();

      const koreanNfc = '한국어.md';
      const koreanNfd = koreanNfc.normalize('NFD');
      const japaneseNfc = 'ポエム.md';
      const japaneseNfd = japaneseNfc.normalize('NFD');

      // Register self-write in NFC, then receive FSEvents callback in NFD -> must be suppressed
      registerSelfWrite(path.join(root, 'chapters', koreanNfc));
      capturedListener!('change', path.join('chapters', koreanNfd));

      // Unregistered external edit in NFD -> must emit NFC path
      capturedListener!('change', path.join('chapters', japaneseNfd));

      await new Promise((resolve) => setTimeout(resolve, 400));

      expect(notifySpy).toHaveBeenCalledTimes(1);
      const payload = notifySpy.mock.calls[0]?.[0] as { paths?: string[]; path?: string };
      expect(payload.paths).toEqual([`/chapters/${japaneseNfc}`]);
      expect(payload.path).toBe(`/chapters/${japaneseNfc}`);
    } finally {
      unwatchProject();
      revokePath(root);
    }
  });

  it('does not poison case-sensitivity cache when probing a case-sensitive volume mounted under case-insensitive /Volumes (P1-1)', () => {
    const lstatMock = vi.fn((p: string) => {
      // Root /Volumes resides on case-insensitive volume dev=10
      if (p === '/' || p.toLowerCase() === '/volumes') {
        return makeFakeStat(10, 100, true);
      }
      // Mountpoint /Volumes/CaseSens is a case-sensitive APFS volume (dev=20),
      // while its parent /Volumes (dev=10) resolves the mountpoint name case-insensitively!
      if (p.toLowerCase() === '/volumes/casesens') {
        return makeFakeStat(20, 2001, true);
      }
      // Everything strictly INSIDE /Volumes/CaseSens (dev=20) is case-sensitive
      if (p === '/Volumes/CaseSens/中文') {
        return makeFakeStat(20, 2002, true);
      }
      if (p === '/Volumes/CaseSens/Novel.md') {
        return makeFakeStat(20, 2003, false);
      }
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    });
    const readdirMock = vi.fn((p: string) => {
      if (p === '/Volumes/CaseSens/中文') return ['第一章.md'];
      if (p === '/Volumes/CaseSens') return ['中文'];
      return [];
    });

    // 1. Mountpoint itself must NOT cross into /Volumes (dev=10) and poison dev=20 cache
    expect(
      isCaseInsensitiveVolumeSync('/Volumes/CaseSens', {
        platform: 'darwin',
        lstatSync: lstatMock,
        readdirSync: readdirMock,
      }),
    ).toBe(false);

    // 2. Non-existent child under mountpoint stays Fail-Closed false
    expect(
      isCaseInsensitiveVolumeSync('/Volumes/CaseSens/NewProject', {
        platform: 'darwin',
        lstatSync: lstatMock,
        readdirSync: readdirMock,
      }),
    ).toBe(false);

    // 3. CJK-only subdir whose ancestor is mountpoint must break at dev=10 !== dev=20
    expect(
      isCaseInsensitiveVolumeSync('/Volumes/CaseSens/中文', {
        platform: 'darwin',
        lstatSync: lstatMock,
        readdirSync: readdirMock,
      }),
    ).toBe(false);

    // 4. Subsequent real ASCII file inside /Volumes/CaseSens still sees case-sensitive false
    expect(
      isCaseInsensitiveVolumeSync('/Volumes/CaseSens/Novel.md', {
        platform: 'darwin',
        lstatSync: lstatMock,
        readdirSync: readdirMock,
      }),
    ).toBe(false);
    expect(
      normalizeScopePathForCompare('/Volumes/CaseSens/Novel.md', 'darwin', {
        lstatSync: lstatMock,
        readdirSync: readdirMock,
      }),
    ).not.toBe(
      normalizeScopePathForCompare('/Volumes/CaseSens/novel.md', 'darwin', {
        lstatSync: lstatMock,
        readdirSync: readdirMock,
      }),
    );
  });

  it('matches owning project in orisonFileProtocol under APFS case-variant & NFD paths so restricted R18 assets stay 403 (P1-2)', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');

    const hangulNfc = '한국어';
    const hangulNfd = hangulNfc.normalize('NFD');
    expect(
      relativeIfInside(
        `/Users/Alice/Projects/MyBook_${hangulNfc}`,
        `/users/alice/projects/mybook_${hangulNfd}/Assets/R18/Secret.PNG`,
      ),
    ).toBe('assets/r18/secret.png');
    expect(
      relativeIfInside(
        `/Users/Alice/Projects/MyBook_${hangulNfc}`,
        `/users/alice/projects/mybook_${hangulNfd}-2/assets/cover.png`,
      ),
    ).toBeNull();

    const parent = makeTempDir('closure-proto-p12-');
    const projectDir = path.join(parent, `MyBook_${hangulNfc}`);
    mkdirSync(path.join(projectDir, 'assets', 'r18'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      [
        'meta:',
        '  id: work-p12',
        '  project_id: "00099"',
        '  name: "P12 All-Ages Book"',
        '  type: novel',
        '  rating: all_ages',
        '  version: 1',
        'storyboard:',
        '  shots: []',
        'novel:',
        '  chapters: []',
      ].join('\n'),
      'utf8',
    );
    const safeCover = path.join(projectDir, 'cover.png');
    const adultImage = path.join(projectDir, 'assets', 'r18', 'secret.png');
    writeFileSync(safeCover, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(adultImage, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    allowPath(projectDir);
    try {
      const toClosureUrl = (p: string) => {
        const normalized = p.replace(/\\/g, '/');
        const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
        return `closure-file://${encodeURI(withLeadingSlash)}`;
      };

      const okRes = await fetchClosureFile(toClosureUrl(safeCover));
      expect(okRes.status).toBe(200);

      const caseVariantAdult = path.join(
        parent,
        `MYBOOK_${hangulNfc}`,
        'ASSETS',
        'R18',
        'SECRET.PNG',
      );
      const blockedCaseRes = await fetchClosureFile(toClosureUrl(caseVariantAdult));
      expect(blockedCaseRes.status).toBe(403);
    } finally {
      revokePath(projectDir);
    }
  });
});
