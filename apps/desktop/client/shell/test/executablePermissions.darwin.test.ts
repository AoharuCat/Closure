import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensurePosixExecutableMode } from '@closure/shell-core/platform/macosPath';
import {
  extractVerifiedZipArchive,
  resolveExtractedPosixFileMode,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import { assertValidManagedToolExecutablePath } from '@closure/media-research/research/managedTools';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('macOS POSIX executable permissions & Homebrew symlink validation', () => {
  it('resolveExtractedPosixFileMode preserves 0o755, strips setuid/setgid/sticky bits, and skips non-executables or win32', () => {
    expect(resolveExtractedPosixFileMode(0o100755, 'darwin')).toBe(0o755);
    expect(resolveExtractedPosixFileMode(0o711, 'darwin')).toBe(0o755);
    // Strip setuid (0o4000), setgid (0o2000), sticky (0o1000)
    expect(resolveExtractedPosixFileMode(0o104755, 'darwin')).toBe(0o755);
    expect(resolveExtractedPosixFileMode(0o102755, 'darwin')).toBe(0o755);
    expect(resolveExtractedPosixFileMode(0o106755, 'darwin')).toBe(0o755);
    expect(resolveExtractedPosixFileMode(0o107777, 'darwin')).toBe(0o755);
    // Regular non-executable file
    expect(resolveExtractedPosixFileMode(0o100644, 'darwin')).toBeUndefined();
    expect(resolveExtractedPosixFileMode(0o644, 'darwin')).toBeUndefined();
    // Windows ignores POSIX mode bits
    expect(resolveExtractedPosixFileMode(0o100755, 'win32')).toBeUndefined();
  });

  it('extractVerifiedZipArchive writes executable entries with mode 0o755 (setuid/setgid stripped) on darwin', async () => {
    const workDir = makeTempDir('closure-zip-perm-');
    const zipPath = path.join(workDir, 'tool.zip');
    const destDir = path.join(workDir, 'out');

    const zip = new JSZip();
    zip.file('bin/llama-server', Buffer.from('#!/bin/sh\necho ok\n'), {
      unixPermissions: 0o100755,
    });
    zip.file('bin/setuid-bin', Buffer.from('binary'), {
      unixPermissions: 0o106755,
    });
    zip.file('README.txt', Buffer.from('hello'), {
      unixPermissions: 0o100644,
    });

    const zipBuf = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
    writeFileSync(zipPath, zipBuf);

    const recordedModes = new Map<string, number | undefined>();
    const res = await extractVerifiedZipArchive(zipPath, destDir, {
      platform: 'darwin',
      writeFileFn: (outPath, _data, opts) => {
        const mode = typeof opts === 'object' && opts !== null ? opts.mode : undefined;
        recordedModes.set(path.relative(destDir, outPath).replace(/\\/g, '/'), mode);
      },
    });

    expect(res.extractedFiles).toBe(3);
    expect(recordedModes.get('bin/llama-server')).toBe(0o755);
    expect(recordedModes.get('bin/setuid-bin')).toBe(0o755);
    expect(recordedModes.get('README.txt')).toBeUndefined();
  });

  it('ensurePosixExecutableMode applies 0o755 on darwin/linux and is a no-op on win32 or absent files', () => {
    const chmodSpy = vi.fn();
    ensurePosixExecutableMode('/tmp/llama-server', 'darwin', {
      existsSync: () => true,
      chmodSync: chmodSpy,
    });
    expect(chmodSpy).toHaveBeenCalledWith('/tmp/llama-server', 0o755);

    chmodSpy.mockClear();
    ensurePosixExecutableMode('C:\\tool\\llama-server.exe', 'win32', {
      existsSync: () => true,
      chmodSync: chmodSpy,
    });
    expect(chmodSpy).not.toHaveBeenCalled();

    ensurePosixExecutableMode('/tmp/missing', 'darwin', {
      existsSync: () => false,
      chmodSync: chmodSpy,
    });
    expect(chmodSpy).not.toHaveBeenCalled();
  });

  it('allows trusted macOS Homebrew symlinks in /opt/homebrew and /usr/local while rejecting escaping or arbitrary symlinks', () => {
    const homebrewFs = {
      lstatSync: (p: string) => {
        if (p === '/opt/homebrew/bin/ffmpeg' || p === '/usr/local/bin/yt-dlp') {
          return { isSymbolicLink: () => true, isFile: () => false };
        }
        if (
          p === '/opt/homebrew/Cellar/ffmpeg/7.0/bin/ffmpeg' ||
          p === '/usr/local/Cellar/yt-dlp/2026.1/bin/yt-dlp'
        ) {
          return { isSymbolicLink: () => false, isFile: () => true };
        }
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      },
      realpathSync: (p: string) => {
        if (p === '/opt/homebrew/bin/ffmpeg') return '/opt/homebrew/Cellar/ffmpeg/7.0/bin/ffmpeg';
        if (p === '/usr/local/bin/yt-dlp') return '/usr/local/Cellar/yt-dlp/2026.1/bin/yt-dlp';
        return p;
      },
    };

    expect(
      assertValidManagedToolExecutablePath(
        'ffmpeg',
        '/opt/homebrew/bin/ffmpeg',
        '/opt/homebrew/bin/ffmpeg',
        'darwin',
        homebrewFs,
      ),
    ).toBe('/opt/homebrew/bin/ffmpeg');

    expect(
      assertValidManagedToolExecutablePath(
        'ytDlp',
        '/usr/local/bin/yt-dlp',
        '/usr/local/bin/yt-dlp',
        'darwin',
        homebrewFs,
      ),
    ).toBe('/usr/local/bin/yt-dlp');

    // Escaping Homebrew symlink pointing outside trusted roots -> REJECTED
    expect(() =>
      assertValidManagedToolExecutablePath(
        'ffmpeg',
        '/opt/homebrew/bin/ffmpeg',
        '/opt/homebrew/bin/ffmpeg',
        'darwin',
        {
          lstatSync: (p) =>
            p === '/opt/homebrew/bin/ffmpeg'
              ? { isSymbolicLink: () => true, isFile: () => false }
              : { isSymbolicLink: () => false, isFile: () => true },
          realpathSync: () => '/tmp/evil/ffmpeg',
        },
      ),
    ).toThrow(/managed-tool-symlink-forbidden/);

    // Arbitrary symlink outside Homebrew roots -> REJECTED
    expect(() =>
      assertValidManagedToolExecutablePath(
        'ffmpeg',
        '/Users/alice/bin/ffmpeg',
        '/Users/alice/bin/ffmpeg',
        'darwin',
        {
          lstatSync: () => ({ isSymbolicLink: () => true, isFile: () => false }),
          realpathSync: () => '/opt/homebrew/Cellar/ffmpeg/7.0/bin/ffmpeg',
        },
      ),
    ).toThrow(/managed-tool-symlink-forbidden/);

    // Same path rejected on linux (only darwin allows Homebrew symlinks)
    expect(() =>
      assertValidManagedToolExecutablePath(
        'ffmpeg',
        '/opt/homebrew/bin/ffmpeg',
        '/opt/homebrew/bin/ffmpeg',
        'linux',
        homebrewFs,
      ),
    ).toThrow(/managed-tool-symlink-forbidden/);
  });
});
