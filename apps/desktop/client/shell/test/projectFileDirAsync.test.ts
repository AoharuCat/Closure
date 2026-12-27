import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readDirectoryRecursive } from '@closure/shell-core/ipc/projectIpcHelpers';
import { readDirectoryRecursiveAsync } from '../main/ipc/projectDirAsync';
import { rmBestEffort } from './rmBestEffort';

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmBestEffort(dir);
});

describe('readDirectoryRecursiveAsync', () => {
  it('matches sync readDirectoryRecursive filtering, depth cap, and sort order', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'proj-dir-async-'));
    tempRoots.push(dir);
    mkdirSync(path.join(dir, 'chapters', 'sub'), { recursive: true });
    mkdirSync(path.join(dir, '.closure'), { recursive: true });
    mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    writeFileSync(path.join(dir, 'chapters', 'ch01.md'), '# Ch 1');
    writeFileSync(path.join(dir, 'chapters', 'ch02.md'), '# Ch 2');
    writeFileSync(path.join(dir, 'chapters', 'sub', 'deep.md'), '# Deep');
    writeFileSync(path.join(dir, 'chapters', 'ch01.md.pre-nwm-bak'), 'skip');
    writeFileSync(path.join(dir, 'notes.txt'), 'notes');
    writeFileSync(path.join(dir, '.hidden'), 'skip');

    expect(await readDirectoryRecursiveAsync(dir, dir, 10)).toEqual(
      readDirectoryRecursive(dir, dir, 10),
    );
    expect(await readDirectoryRecursiveAsync(dir, dir, 1)).toEqual(
      readDirectoryRecursive(dir, dir, 1),
    );
    expect(await readDirectoryRecursiveAsync(path.join(dir, 'missing'), dir, 10)).toEqual([]);
  });

  it('skips symlinked directories and files so external markdown cannot escape word-count', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'proj-dir-symlink-'));
    const outside = mkdtempSync(path.join(tmpdir(), 'proj-dir-outside-'));
    tempRoots.push(dir, outside);

    writeFileSync(path.join(dir, 'inside.md'), 'inside');
    writeFileSync(path.join(outside, 'secret.md'), 'outside secret');
    symlinkSync(
      outside,
      path.join(dir, 'linked-outside'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    try {
      symlinkSync(path.join(outside, 'secret.md'), path.join(dir, 'linked-secret.md'), 'file');
    } catch {
      // Unprivileged Windows environments may disallow file symlinks; junction check still runs.
    }

    const entries = await readDirectoryRecursiveAsync(dir, dir, 10);
    expect(entries).toEqual([{ name: 'inside.md', path: '/inside.md', isDir: false }]);
  });
});
