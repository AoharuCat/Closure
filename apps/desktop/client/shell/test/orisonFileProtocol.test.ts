import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

// orisonFileProtocol imports `net` from electron at module load; on CI the
// electron binary isn't installed, so importing it would throw getElectronPath.
const mockNetFetch = vi.hoisted(() =>
  vi.fn(async () => new Response('image-bytes', { status: 200 })),
);
vi.mock('electron', () => ({ net: { fetch: mockNetFetch } }));

import {
  allowPath,
  clearTransientFileGrants,
  getReadableStaticRoots,
  issueTransientFileGrant,
  revokePath,
} from '@closure/shell-core/core/pathGuard';
import {
  CLOSURE_FILE_CSP,
  fetchClosureFile,
  resolveClosureFilePath,
} from '../main/orisonFileProtocol';
import {
  isRestrictedAdultRelativePath,
  normalizeComparableRelPath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

const ALLOWED_ROOT = path.resolve('/tmp/test-projects/allowed-story');
const OUTSIDE_PATH = path.resolve('/tmp/other/secret.txt');

function toClosureUrl(
  filePath: string,
  scheme: 'closure-file' | 'orison-file' = 'closure-file',
): string {
  const encoded = filePath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return `${scheme}:///${encoded}`;
}

describe('closure-file protocol guard', () => {
  let tmpDir: string;
  let allowedDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    clearTransientFileGrants();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-proto-'));
    allowedDir = path.join(tmpDir, 'story');
    mkdirSync(path.join(allowedDir, 'assets', 'images'), { recursive: true });
    allowPath(allowedDir);
  });

  afterEach(() => {
    clearTransientFileGrants();
    revokePath(allowedDir);
    rmBestEffort(tmpDir);
  });

  it('resolves files only when the target is inside an allowed root', () => {
    const projectDir = allowPath(ALLOWED_ROOT);
    const filePath = path.join(projectDir, 'assets', 'images', 'cover.png');

    expect(resolveClosureFilePath(`closure-file:///${filePath.replace(/\\/g, '/')}`)).toBe(
      filePath,
    );
  });

  it('rejects absolute paths outside allowed roots', () => {
    const uri = `closure-file:///${OUTSIDE_PATH.replace(/\\/g, '/')}`;
    expect(() => resolveClosureFilePath(uri)).toThrow(/outside allowed scope/i);
  });

  it('allows only GET and HEAD methods (returns 405 with security headers otherwise)', async () => {
    const pngPath = path.join(allowedDir, 'assets', 'images', 'cover.png');
    writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const postRes = await fetchClosureFile({ url: toClosureUrl(pngPath), method: 'POST' });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('allow')).toBe('GET, HEAD');
    expect(postRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(postRes.headers.get('content-security-policy')).toBe(CLOSURE_FILE_CSP);
    expect(mockNetFetch).not.toHaveBeenCalled();

    const headRes = await fetchClosureFile({ url: toClosureUrl(pngPath), method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-type')).toBe('image/png');
    expect(headRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(headRes.headers.get('content-security-policy')).toBe(CLOSURE_FILE_CSP);
    expect(await headRes.text()).toBe('');

    const getRes = await fetchClosureFile(toClosureUrl(pngPath));
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('image/png');
    expect(getRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(getRes.headers.get('content-security-policy')).toBe(CLOSURE_FILE_CSP);
    expect(mockNetFetch).toHaveBeenCalledOnce();
  });

  it('blocks non-whitelisted extensions (.html/.svg/.js/.json/.yaml/.sqlite) and never throws', async () => {
    for (const badName of [
      'evil.html',
      'xss.svg',
      'run.js',
      'secret.json',
      'project.yaml',
      'db.sqlite',
    ]) {
      const p = path.join(allowedDir, 'assets', 'images', badName);
      writeFileSync(p, 'content', 'utf-8');
      const res = await fetchClosureFile(toClosureUrl(p));
      expect(res.status, `${badName} must be 403`).toBe(403);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toBe(CLOSURE_FILE_CSP);
    }
    expect(mockNetFetch).not.toHaveBeenCalled();
  });

  it('blocks internal directories (.git/.closure/.orison), directories, symlinks, missing files, and malformed URLs', async () => {
    for (const internalDir of ['.git', '.closure', '.orison']) {
      const p = path.join(allowedDir, internalDir, 'leak.png');
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, 'png');
      expect(() => resolveClosureFilePath(toClosureUrl(p))).toThrow(/internal path refused/i);
      const res = await fetchClosureFile(toClosureUrl(p));
      expect(res.status).toBe(403);
    }

    // Directory target -> 403
    const dirRes = await fetchClosureFile(toClosureUrl(path.join(allowedDir, 'assets', 'images')));
    expect(dirRes.status).toBe(403);

    // Missing regular asset -> 404
    const missingRes = await fetchClosureFile(
      toClosureUrl(path.join(allowedDir, 'assets', 'images', 'absent.png')),
    );
    expect(missingRes.status).toBe(404);
    expect(missingRes.headers.get('x-content-type-options')).toBe('nosniff');

    // Malformed URL -> 403 (never throws)
    const badUrlRes = await fetchClosureFile('not a valid url');
    expect(badUrlRes.status).toBe(403);

    // Symlink -> 403 when OS permits symlinks
    const realImg = path.join(allowedDir, 'assets', 'images', 'real.png');
    const linkImg = path.join(allowedDir, 'assets', 'images', 'link.png');
    writeFileSync(realImg, 'png');
    let linked = false;
    try {
      symlinkSync(realImg, linkImg);
      linked = true;
    } catch {
      /* Windows unprivileged */
    }
    if (linked) {
      const linkRes = await fetchClosureFile(toClosureUrl(linkImg));
      expect(linkRes.status).toBe(403);
    }
  });

  it('serves a transiently granted cover-image preview without permanently adding to readableStaticRoots', async () => {
    const externalCover = path.join(tmpDir, 'external-cover.webp');
    writeFileSync(externalCover, 'webp-bytes');
    const beforeRoots = getReadableStaticRoots();

    // Denied without transient grant
    const denied = await fetchClosureFile(toClosureUrl(externalCover, 'orison-file'));
    expect(denied.status).toBe(403);

    // Allowed via finite transient cover-image grant without mutating readableStaticRoots
    issueTransientFileGrant(externalCover, { purpose: 'cover-image', maxUses: 1 });
    const allowed = await fetchClosureFile(toClosureUrl(externalCover, 'orison-file'));
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('content-type')).toBe('image/webp');
    expect(getReadableStaticRoots()).toEqual(beforeRoots);

    // Exhausted after maxUses=1
    const exhausted = await fetchClosureFile(toClosureUrl(externalCover, 'orison-file'));
    expect(exhausted.status).toBe(403);
  });

  it('preserves case sensitivity on Linux for asset rel-paths while keeping R18 path isolation Fail-Closed', () => {
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      expect(normalizeComparableRelPath('assets/Hero.png')).toBe('assets/Hero.png');
      expect(normalizeComparableRelPath('assets/hero.png')).toBe('assets/hero.png');
      expect(normalizeComparableRelPath('assets/Hero.png')).not.toBe(
        normalizeComparableRelPath('assets/hero.png'),
      );
      // Fail-Closed adult path isolation MUST remain case-insensitive even on Linux
      expect(isRestrictedAdultRelativePath('settings/R18/Secret.md')).toBe(true);
      expect(isRestrictedAdultRelativePath('assets/ADULT_ONLY/Hero.png')).toBe(true);
      expect(isRestrictedAdultRelativePath('assets/Hero.png')).toBe(false);

      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      expect(normalizeComparableRelPath('assets/Hero.png')).toBe('assets/hero.png');

      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      expect(normalizeComparableRelPath('assets/Hero.png')).toBe('assets/hero.png');
    } finally {
      if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
    }
  });
});
