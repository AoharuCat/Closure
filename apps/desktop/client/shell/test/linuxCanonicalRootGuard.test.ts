import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertPathChainLinkFreeUnderBase,
  getDefaultLinuxCanonicalRoots,
  isLinkFreeDirectoryUnderCanonicalRoot,
} from '@closure/pi-runtime-host/model/linuxCanonicalRootGuard';
import { rmBestEffort } from './rmBestEffort';

function trySymlink(target: string, linkPath: string, type: 'dir' | 'file' = 'dir'): boolean {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

describe('linuxCanonicalRootGuard', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), 'closure-canonical-root-'));
  });

  afterEach(() => {
    rmBestEffort(rootDir);
  });

  it('collects default Linux canonical roots including homedir, tmpdir, APPDIR, resourcesPath, and ostree roots', () => {
    const roots = getDefaultLinuxCanonicalRoots({
      homedir: path.join(rootDir, 'home-user'),
      tmpdir: path.join(rootDir, 'tmp-dir'),
      resourcesPath: path.join(rootDir, 'resources'),
      env: { APPDIR: path.join(rootDir, 'appimage-mount') },
    });
    expect(roots).toContain(path.resolve(rootDir, 'home-user'));
    expect(roots).toContain(path.resolve(rootDir, 'tmp-dir'));
    expect(roots).toContain(path.resolve(rootDir, 'resources'));
    expect(roots).toContain(path.resolve(rootDir, 'appimage-mount'));
  });

  it('allows ordinary directories and files under baseDir, and propagates ENOENT for missing files', async () => {
    const baseDir = path.join(rootDir, 'runtime');
    const nestedDir = path.join(baseDir, 'sub');
    const filePath = path.join(nestedDir, 'model.gguf');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(filePath, 'GGUF-bytes');

    expect(await isLinkFreeDirectoryUnderCanonicalRoot(nestedDir)).toBe(true);
    expect(() => assertPathChainLinkFreeUnderBase(filePath, baseDir)).not.toThrow();
    expect(() =>
      assertPathChainLinkFreeUnderBase(path.join(rootDir, 'outside.bin'), baseDir),
    ).toThrow('path-outside-base');

    writeFileSync(path.join(rootDir, 'outside.bin'), 'x');
    expect(() =>
      assertPathChainLinkFreeUnderBase(path.join(rootDir, 'outside.bin'), baseDir),
    ).toThrow('path-outside-base');

    let caughtCode: string | undefined;
    try {
      assertPathChainLinkFreeUnderBase(path.join(baseDir, 'missing.bin'), baseDir);
    } catch (err) {
      caughtCode = (err as NodeJS.ErrnoException).code;
    }
    expect(caughtCode).toBe('ENOENT');
  });

  it('tolerates OS-level ancestor symlinks at/above canonical root on Linux while rejecting symlinks inside managed subtree', async () => {
    // Simulate Fedora Atomic `/home -> /var/home`
    const varHome = path.join(rootDir, 'var', 'home');
    const managedDir = path.join(varHome, 'alice', '.config', 'Closure', 'models');
    mkdirSync(managedDir, { recursive: true });
    const modelFile = path.join(managedDir, 'weights.bin');
    writeFileSync(modelFile, 'weights');

    const homeLink = path.join(rootDir, 'home');
    if (!trySymlink(varHome, homeLink, 'dir')) {
      // Windows without Developer Mode / symlink privilege: skip OS symlink assertions cleanly
      return;
    }

    const aliasedAliceHome = path.join(homeLink, 'alice');
    const aliasedModelsDir = path.join(aliasedAliceHome, '.config', 'Closure', 'models');
    const aliasedModelFile = path.join(aliasedModelsDir, 'weights.bin');

    // Linux with canonicalRoot = /home/alice (above managedDir) MUST succeed
    expect(
      await isLinkFreeDirectoryUnderCanonicalRoot(aliasedModelsDir, [aliasedAliceHome], {
        platform: 'linux',
      }),
    ).toBe(true);
    expect(() =>
      assertPathChainLinkFreeUnderBase(aliasedModelFile, undefined, {
        platform: 'linux',
        canonicalRoots: [aliasedAliceHome],
      }),
    ).not.toThrow();
    expect(() =>
      assertPathChainLinkFreeUnderBase(aliasedModelFile, aliasedModelsDir, { platform: 'linux' }),
    ).not.toThrow();

    // Non-Linux POSIX (darwin) still rejects symlinked ancestor
    expect(
      await isLinkFreeDirectoryUnderCanonicalRoot(aliasedModelsDir, [aliasedAliceHome], {
        platform: 'darwin',
      }),
    ).toBe(false);

    // Symlink STRICTLY INSIDE the managed subtree MUST ALWAYS be rejected!
    const outsideDir = path.join(rootDir, 'outside-secret');
    mkdirSync(outsideDir, { recursive: true });
    const evilSubLink = path.join(aliasedAliceHome, '.config', 'Closure', 'evil-link');
    expect(trySymlink(outsideDir, evilSubLink, 'dir')).toBe(true);

    expect(
      await isLinkFreeDirectoryUnderCanonicalRoot(evilSubLink, [aliasedAliceHome], {
        platform: 'linux',
      }),
    ).toBe(false);
    expect(() =>
      assertPathChainLinkFreeUnderBase(evilSubLink, undefined, {
        platform: 'linux',
        canonicalRoots: [aliasedAliceHome],
      }),
    ).toThrow('path-traverses-symlink');

    const nestedUnderEvil = path.join(evilSubLink, 'nested');
    mkdirSync(path.join(outsideDir, 'nested'), { recursive: true });
    expect(
      await isLinkFreeDirectoryUnderCanonicalRoot(nestedUnderEvil, [aliasedAliceHome], {
        platform: 'linux',
      }),
    ).toBe(false);
    expect(() =>
      assertPathChainLinkFreeUnderBase(nestedUnderEvil, aliasedAliceHome, { platform: 'linux' }),
    ).toThrow('path-traverses-symlink');
  });
});
