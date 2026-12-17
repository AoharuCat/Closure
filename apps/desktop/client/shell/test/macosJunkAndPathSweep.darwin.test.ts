import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import git from 'isomorphic-git';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MACOS_GITIGNORE_JUNK_ENTRIES,
  foldPathForDenyOrKey,
  hasMacosSystemJunkSegment,
  isMacosSystemJunkName,
} from '@closure/shared-contracts';

const TEST_ROOT = vi.hoisted(
  () =>
    `${process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'}/closure-macos-junk-sweep-${process.pid}-${Date.now()}`,
);

vi.mock('electron', () => ({
  app: {
    getPath: (_name: string) => TEST_ROOT,
    isPackaged: false,
  },
  BrowserWindow: class {},
  session: { defaultSession: {} },
  ipcMain: { handle: () => undefined, on: () => undefined, removeHandler: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  shell: { trashItem: async () => undefined },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { scanSettingMdInventory } from '../main/db/settingMdPaths';
import { chapterIdOfWatcherFilename } from '../main/db/chapterChunkWatcher';
import { shouldReactToSettingMdFilename } from '../main/db/settingMdWatcher';
import { discoverProjectSourceFiles } from '../main/db/derivedIndexBusHelpers';
import { listMdFilesIn } from '../main/db/craftKbPaths';
import { qualifyRestoreFootprint } from '../main/fs/restoreProtection';
import { DEFAULT_PROJECT_GITIGNORE, snapshotTreeToLocalHistory } from '../main/fs/localHistory';
import { initRepo, isProtectedGitRuntimePath } from '../main/ipc/gitIpc';
import { readDirectoryRecursive } from '../main/ipc/projectIpcHelpers';
import { searchProjectFiles } from '../main/ipc/toolHandlers/fileHandlers';
import { extractVerifiedZipArchive } from '../main/tools/verifiedArtifactDownloader';
import { importLocalCodex } from '../main/imageStudio/personalCodexImporter';
import { installCommunityPack } from '../main/imageStudio/communityDictionaryDownloader';
import {
  isAllowedMainWindowNavigation,
  resolveMainRendererEntry,
} from '../main/security/hardenedWindow';
import {
  decodeDocumentParseArchive,
  persistDocumentParseArchive,
} from '../main/research/documentParseArtifacts';
import {
  clearVolumeCaseSensitivityCacheForTest,
  isCaseInsensitiveVolumeSync,
  normalizeScopePathForCompare,
} from '../main/platform/macosPath';
import { allowPath, revokePath } from '../main/ipc/pathGuard';
import {
  clearSenderProjectBootstrapGrants,
  grantSenderProjectBootstrapDir,
  hasSenderProjectBootstrapGrant,
} from '../main/ipc/showcaseExecutionPolicy';

function withMockedPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  clearVolumeCaseSensitivityCacheForTest();
  try {
    return fn();
  } finally {
    clearVolumeCaseSensitivityCacheForTest();
    if (originalDescriptor) {
      Object.defineProperty(process, 'platform', originalDescriptor);
    }
  }
}

async function withMockedPlatformAsync<T>(
  platform: NodeJS.Platform,
  fn: () => Promise<T>,
): Promise<T> {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  clearVolumeCaseSensitivityCacheForTest();
  try {
    return await fn();
  } finally {
    clearVolumeCaseSensitivityCacheForTest();
    if (originalDescriptor) {
      Object.defineProperty(process, 'platform', originalDescriptor);
    }
  }
}

describe('macOS Finder / AppleDouble Junk Filtering & APFS Path Sweep (mocked darwin)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'closure-darwin-a2-')));
    allowPath(tmpDir);
  });

  afterEach(() => {
    revokePath(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('settingMdPaths skips binary AppleDouble ._broken.md, .DS_Store, and __MACOSX without aborting scan', () => {
    const projectDir = path.join(tmpDir, 'book-settings');
    const settingsDir = path.join(projectDir, 'settings');
    const macosxDir = path.join(settingsDir, '__MACOSX');
    fs.mkdirSync(macosxDir, { recursive: true });

    // Valid UTF-8 setting documents sorted before and after the AppleDouble binary sidecar
    fs.writeFileSync(path.join(settingsDir, 'alpha.md'), '---\nid: alpha\n---\n# Alpha\n', 'utf8');
    fs.writeFileSync(path.join(settingsDir, 'zebra.md'), '---\nid: zebra\n---\n# Zebra\n', 'utf8');
    // Binary AppleDouble resource fork with invalid UTF-8 bytes (0x00, 0x05, 0x16, 0x07, 0xff, 0xfe)
    fs.writeFileSync(
      path.join(settingsDir, '._broken.md'),
      Buffer.from([0x00, 0x05, 0x16, 0x07, 0xff, 0xfe, 0x80, 0xc0]),
    );
    fs.writeFileSync(path.join(settingsDir, '.DS_Store'), Buffer.from([0x00, 0x00, 0x00, 0x01]));
    fs.writeFileSync(path.join(macosxDir, '._ghost.md'), Buffer.from([0xff, 0xfe, 0x00, 0x01]));

    const inventory = scanSettingMdInventory(projectDir);
    expect(inventory.complete).toBe(true);
    expect(inventory.issues).toEqual([]);
    expect(inventory.documents.map((d) => d.settingId).sort()).toEqual(['alpha', 'zebra']);

    // Derived index & craft KB scanners also skip macOS junk cleanly
    const discovered = discoverProjectSourceFiles(projectDir, new Set(['settings']));
    expect(discovered).toEqual(['settings/alpha.md', 'settings/zebra.md']);
    const craftMd = listMdFilesIn(settingsDir);
    expect(craftMd.map((f) => path.basename(f)).sort()).toEqual(['alpha.md', 'zebra.md']);
  });

  it('restoreProtection tolerates Finder .DS_Store, ._* AppleDouble, and __MACOSX in repo tree', async () => {
    const repoDir = path.join(tmpDir, 'git-restore-repo');
    fs.mkdirSync(path.join(repoDir, 'chapters'), { recursive: true });
    await git.init({ fs, dir: repoDir });
    fs.writeFileSync(path.join(repoDir, 'chapters', 'ch1.md'), '# Chapter 1\nBody.\n', 'utf8');
    await git.add({ fs, dir: repoDir, filepath: 'chapters/ch1.md' });
    const baseOid = await git.commit({
      fs,
      dir: repoDir,
      message: 'initial',
      author: { name: 't', email: 't@t.invalid', timestamp: 1700000000, timezoneOffset: 0 },
    });

    // Drop Finder junk in repo root, chapters/, and even inside .git/
    fs.writeFileSync(path.join(repoDir, '.DS_Store'), Buffer.from([0x00, 0x00, 0x00, 0x01]));
    fs.writeFileSync(
      path.join(repoDir, 'chapters', '._ch1.md'),
      Buffer.from([0x00, 0x05, 0x16, 0x07]),
    );
    fs.mkdirSync(path.join(repoDir, '__MACOSX'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '__MACOSX', '._junk.sqlite'),
      Buffer.from('SQLite format 3\0'),
    );
    fs.writeFileSync(
      path.join(repoDir, '.git', '.DS_Store'),
      Buffer.from([0x00, 0x00, 0x00, 0x01]),
    );

    // Should NOT reject due to Finder junk or fake SQLite header inside __MACOSX/
    await expect(qualifyRestoreFootprint(repoDir, baseOid)).resolves.toBeUndefined();
  });

  it('gitIpc protects macOS junk paths and ignores Finder junk during empty-repo init', async () => {
    expect(isProtectedGitRuntimePath('.DS_Store')).toBe(true);
    expect(isProtectedGitRuntimePath('chapters/.DS_Store')).toBe(true);
    expect(isProtectedGitRuntimePath('._ch1.md')).toBe(true);
    expect(isProtectedGitRuntimePath('chapters/._ch1.md')).toBe(true);
    expect(isProtectedGitRuntimePath('__MACOSX/chapters/ch1.md')).toBe(true);
    expect(isProtectedGitRuntimePath('.Spotlight-V100/store')).toBe(true);
    expect(isProtectedGitRuntimePath('chapters/ch1.md')).toBe(false);
    expect(isProtectedGitRuntimePath('project.yaml')).toBe(false);

    // Fresh directory containing ONLY Finder .DS_Store / ._temp should not trigger an initial commit node
    const freshDir = path.join(tmpDir, 'fresh-git-init');
    fs.mkdirSync(freshDir, { recursive: true });
    fs.writeFileSync(path.join(freshDir, '.DS_Store'), Buffer.from([0x00, 0x00, 0x00, 0x01]));
    fs.writeFileSync(path.join(freshDir, '._project.yaml'), Buffer.from([0x00, 0x05, 0x16, 0x07]));

    const res = await initRepo(freshDir);
    expect(res.initialized).toBe(true);
    await expect(git.resolveRef({ fs, dir: freshDir, ref: 'HEAD' })).rejects.toThrow();
  });

  it('localHistory DEFAULT_PROJECT_GITIGNORE includes all MACOS_GITIGNORE_JUNK_ENTRIES and skips junk on tree snapshot', () => {
    const lines = DEFAULT_PROJECT_GITIGNORE.split('\n').map((l) => l.trim());
    for (const entry of MACOS_GITIGNORE_JUNK_ENTRIES) {
      expect(lines).toContain(entry);
    }

    const projectDir = path.join(tmpDir, 'history-proj');
    const subDir = path.join(projectDir, 'chapters');
    fs.mkdirSync(path.join(subDir, '__MACOSX'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'project.yaml'), 'title: test\n', 'utf8');
    fs.writeFileSync(path.join(subDir, 'ch1.md'), '# Chapter 1\nHello\n', 'utf8');
    fs.writeFileSync(path.join(subDir, '._ch1.md'), Buffer.from([0x00, 0x05, 0x16, 0x07]));
    fs.writeFileSync(path.join(subDir, '__MACOSX', '._ch1.md'), 'junk', 'utf8');

    snapshotTreeToLocalHistory(projectDir, subDir);
    const historyRoot = path.join(projectDir, '.closure', 'history', 'chapters');
    expect(fs.existsSync(path.join(historyRoot, 'ch1.md'))).toBe(true);
    expect(fs.existsSync(path.join(historyRoot, '._ch1.md'))).toBe(false);
    expect(fs.existsSync(path.join(historyRoot, '__MACOSX'))).toBe(false);
  });

  it('verifiedArtifactDownloader skips __MACOSX/ and ._* before quota counting and extraction', async () => {
    const zip = new JSZip();
    zip.file('tool/hello.txt', 'hello world');
    zip.file('__MACOSX/tool/._hello.txt', Buffer.from([0x00, 0x05, 0x16, 0x07, 0xff]));
    zip.file('__MACOSX/.DS_Store', Buffer.from([0x00, 0x00, 0x00, 0x01]));
    zip.file('.DS_Store', Buffer.from([0x00, 0x00, 0x00, 0x01]));

    const zipPath = path.join(tmpDir, 'mac-archive.zip');
    const extractDir = path.join(tmpDir, 'extracted');
    fs.writeFileSync(zipPath, await zip.generateAsync({ type: 'nodebuffer' }));

    // Tight maxEntries: 2 covers 'tool/' dir + 'tool/hello.txt' only; junk entries must NOT count
    const result = await extractVerifiedZipArchive(zipPath, extractDir, {
      maxEntries: 2,
      platform: 'darwin',
    });
    expect(result.extractedFiles).toBe(1);
    expect(result.totalUncompressedBytes).toBe(Buffer.byteLength('hello world'));
    expect(fs.existsSync(path.join(extractDir, 'tool', 'hello.txt'))).toBe(true);
    expect(fs.existsSync(path.join(extractDir, '__MACOSX'))).toBe(false);
    expect(fs.existsSync(path.join(extractDir, '.DS_Store'))).toBe(false);
  });

  it('personalCodexImporter and communityDictionaryDownloader skip __MACOSX/ before adult detection and import', async () => {
    const profileDir = path.join(tmpDir, 'visual-profile');

    // 1. PersonalCodexImporter ZIP with __MACOSX/r18/._nsfw.txt under allowAdult: false
    const codexZip = new JSZip();
    codexZip.file('clean-styles.txt', '# Moonlight Style\nmoonlight, serene sky, painterly\n');
    codexZip.file('__MACOSX/r18/._nsfw.txt', '<!-- ADULT_ONLY --> explicit adult sidecar');
    codexZip.file('__MACOSX/.DS_Store', Buffer.from([0x00, 0x00, 0x00, 0x01]));
    const codexZipPath = path.join(tmpDir, 'codex-mac.zip');
    fs.writeFileSync(codexZipPath, await codexZip.generateAsync({ type: 'nodebuffer' }));

    const codexResult = await importLocalCodex(
      {
        mode: 'files',
        paths: [codexZipPath],
        recursive: true,
        defaultRatingScope: 'general',
        sourceLabel: 'Mac Codex',
      },
      { profileDir, allowAdult: false },
    );
    expect(codexResult.totalEntries).toBeGreaterThan(0);
    expect(codexResult.adultOnlyEntryCount).toBe(0);

    // 2. CommunityDictionaryDownloader ZIP with __MACOSX/r18/._tags.csv under allowAdult: false
    const dictZip = new JSZip();
    dictZip.file('tags.csv', 'tag,zh,category\nstarry_sky,星空,Environment\n');
    dictZip.file('__MACOSX/r18/._tags.csv', 'explicit_tag,成人,NSFW\n');
    const dictZipPath = path.join(tmpDir, 'dict-mac.zip');
    fs.writeFileSync(dictZipPath, await dictZip.generateAsync({ type: 'nodebuffer' }));

    const dictResult = await installCommunityPack(
      {
        packId: 'custom-url',
        localArchivePath: dictZipPath,
        format: 'zip',
        explicitUserConfirmed: true,
      },
      { profileDir, allowAdult: false },
    );
    expect(dictResult.indexedEntries).toBe(1);
    expect(dictResult.adultOnlyCount).toBe(0);
    expect(dictResult.generalCount).toBe(1);
  });

  it('chapterChunkWatcher and settingMdWatcher normalize NFD->NFC and filter macOS junk', () => {
    // Japanese dakuten NFD: か + U+3099 vs NFC: が (U+304C); Latin NFD: e + U+0301 vs NFC: é
    const nfdJapanese = 'chapters/\u304b\u3099.md';
    const nfdLatin = 'chapters/cafe\u0301.md';

    expect(chapterIdOfWatcherFilename(nfdJapanese)).toBe('\u304c');
    expect(chapterIdOfWatcherFilename(nfdLatin)).toBe('caf\u00e9');
    expect(chapterIdOfWatcherFilename('chapters/._ch1.md')).toBeUndefined();
    expect(chapterIdOfWatcherFilename('chapters/.DS_Store')).toBeUndefined();
    expect(chapterIdOfWatcherFilename('__MACOSX/chapters/ch1.md')).toBeUndefined();

    expect(shouldReactToSettingMdFilename('settings/\u304b\u3099.md')).toBe(true);
    expect(shouldReactToSettingMdFilename('settings/._broken.md')).toBe(false);
    expect(shouldReactToSettingMdFilename('settings/.DS_Store')).toBe(false);
    expect(shouldReactToSettingMdFilename('__MACOSX/settings/world.md')).toBe(false);
    expect(shouldReactToSettingMdFilename(null)).toBe(true);
  });

  it.each([false, true])('scopes parent grants by volume (case-insensitive: %s)', (insensitive) => {
    withMockedPlatform('darwin', () => {
      // Seed the real volume probe with simulated inode identity. Keep the two
      // leaf names virtual so host realpath cannot merge them before comparison.
      const stat = fs.lstatSync(tmpDir);
      const upper = path.join(tmpDir, 'Books');
      const lower = path.join(tmpDir, 'books');
      isCaseInsensitiveVolumeSync(upper, {
        lstatSync: (p) => ({
          dev: stat.dev,
          ino: p === upper || insensitive ? 1 : 2,
          isDirectory: () => true,
          isSymbolicLink: () => false,
        }),
      });
      try {
        grantSenderProjectBootstrapDir(10, upper);
        grantSenderProjectBootstrapDir(20, lower);
        expect(hasSenderProjectBootstrapGrant(10, upper)).toBe(true);
        expect(hasSenderProjectBootstrapGrant(20, lower)).toBe(true);
        expect(hasSenderProjectBootstrapGrant(10, lower)).toBe(insensitive);
        expect(hasSenderProjectBootstrapGrant(20, upper)).toBe(insensitive);
      } finally {
        clearSenderProjectBootstrapGrants();
      }
    });
  });

  it('hardenedWindow respects APFS case-sensitivity semantics on mocked darwin', () => {
    // 1. Existing directory on case-insensitive volume (NTFS on Windows host probes true under mocked darwin)
    const appDir = path.join(tmpDir, 'AppBundle');
    fs.mkdirSync(appDir, { recursive: true });
    const realIndex = path.join(appDir, 'index.html');
    fs.writeFileSync(realIndex, '<html></html>', 'utf8');

    withMockedPlatform('darwin', () => {
      const entry = resolveMainRendererEntry({ isDev: false, rendererHtmlPath: realIndex });
      const exactUrl = pathToFileURL(realIndex).href;
      const upperUrl = pathToFileURL(path.join(appDir, 'INDEX.HTML')).href;
      const siblingUrl = pathToFileURL(path.join(appDir, 'evil.html')).href;

      expect(isAllowedMainWindowNavigation(exactUrl, entry)).toBe(true);
      expect(isAllowedMainWindowNavigation(upperUrl, entry)).toBe(true);
      expect(isAllowedMainWindowNavigation(siblingUrl, entry)).toBe(false);

      // 2. Case-sensitive APFS volume (Fail-Closed): normalizeScopePathForCompare preserves case
      const caseSensitiveDeps = {
        platform: 'darwin' as const,
        lstatSync: (p: string) => {
          if (p === '/Volumes/CaseSensAPFS/App/index.html') {
            return { dev: 999, ino: 42, isDirectory: () => false, isSymbolicLink: () => false };
          }
          if (p === '/Volumes/CaseSensAPFS/App') {
            return { dev: 999, ino: 10, isDirectory: () => true, isSymbolicLink: () => false };
          }
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        },
        readdirSync: () => ['index.html'],
      };
      expect(
        normalizeScopePathForCompare(
          '/Volumes/CaseSensAPFS/App/index.html',
          'darwin',
          caseSensitiveDeps,
        ),
      ).toBe('/Volumes/CaseSensAPFS/App/index.html');
      expect(
        normalizeScopePathForCompare(
          '/Volumes/CaseSensAPFS/App/INDEX.HTML',
          'darwin',
          caseSensitiveDeps,
        ),
      ).toBe('/Volumes/CaseSensAPFS/App/INDEX.HTML');
    });

    // 3. Non-darwin POSIX (linux) stays strictly case-sensitive in isAllowedMainWindowNavigation
    withMockedPlatform('linux', () => {
      const entry = resolveMainRendererEntry({ isDev: false, rendererHtmlPath: realIndex });
      expect(isAllowedMainWindowNavigation(pathToFileURL(realIndex).href, entry)).toBe(true);
      expect(
        isAllowedMainWindowNavigation(pathToFileURL(path.join(appDir, 'INDEX.HTML')).href, entry),
      ).toBe(false);
    });
  });

  it('documentParseArtifacts rejects case-colliding ZIP members on mocked darwin (APFS protection)', async () => {
    const zip = new JSZip();
    zip.file('full.md', '# Doc\n');
    zip.file('layout.json', JSON.stringify({ ok: true }));
    zip.file('images/Fig1.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    zip.file('images/fig1.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const zipBytes = await zip.generateAsync({ type: 'uint8array' });

    const meta = {
      sourceByteHash: `sha256:${'a'.repeat(64)}`,
      recipeHash: 'b'.repeat(64),
      jobId: '11111111-1111-1111-1111-111111111111',
    };

    await withMockedPlatformAsync('darwin', async () => {
      await expect(decodeDocumentParseArchive(zipBytes, meta)).rejects.toThrow(
        'mineru-archive-ambiguous',
      );
    });

    // Direct persistDocumentParseArchive guard also catches case-colliding member keys under mocked darwin
    const singleZip = new JSZip();
    singleZip.file('full.md', '# Doc\n');
    singleZip.file('layout.json', JSON.stringify({ ok: true }));
    const singleBytes = await singleZip.generateAsync({ type: 'uint8array' });
    const decoded = await decodeDocumentParseArchive(singleBytes, meta);
    decoded.members.set('images/A.png', Buffer.from([1, 2]));
    decoded.members.set('images/a.png', Buffer.from([3, 4]));

    withMockedPlatform('darwin', () => {
      expect(() =>
        persistDocumentParseArchive(
          path.join(tmpDir, 'artifacts'),
          meta.jobId,
          singleBytes,
          decoded,
        ),
      ).toThrow('mineru-archive-ambiguous');
    });
  });

  it('readDirectoryRecursive and fileHandlers searchProjectFiles filter __MACOSX and match APFS globs on darwin', () => {
    const proj = path.join(tmpDir, 'search-proj');
    fs.mkdirSync(path.join(proj, 'chapters'), { recursive: true });
    fs.mkdirSync(path.join(proj, '__MACOSX', 'chapters'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'chapters', 'Hero.md'), 'needle_token_alpha\n', 'utf8');
    fs.writeFileSync(path.join(proj, 'chapters', '._Hero.md'), 'needle_token_alpha\n', 'utf8');
    fs.writeFileSync(
      path.join(proj, '__MACOSX', 'chapters', 'Hero.md'),
      'needle_token_alpha\n',
      'utf8',
    );
    fs.writeFileSync(path.join(proj, '.DS_Store'), 'needle_token_alpha\n', 'utf8');

    const tree = readDirectoryRecursive(proj, proj, 5);
    expect(tree.map((e) => e.name)).toEqual(['chapters']);
    expect(tree[0]?.children?.map((e) => e.name)).toEqual(['Hero.md']);

    withMockedPlatform('darwin', () => {
      const hits = searchProjectFiles(proj, 'needle_token_alpha', 20, 'chapters/*.MD');
      expect(hits).toHaveLength(1);
      expect(hits[0]?.path.replace(/\\/g, '/')).toBe('chapters/Hero.md');
    });

    // Sanity check shared-contracts primitives directly
    expect(isMacosSystemJunkName('._foo.md')).toBe(true);
    expect(hasMacosSystemJunkSegment('a/__MACOSX/b.md')).toBe(true);
    expect(foldPathForDenyOrKey('/Users/Foo/Cafe\u0301/', 'darwin')).toBe('/users/foo/caf\u00e9');
  });
});
