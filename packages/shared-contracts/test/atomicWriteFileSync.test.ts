import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

type FsModule = typeof import('node:fs');

const fsFaults = vi.hoisted(() => ({
  maxBytesPerWrite: null as number | null,
  writeReturnZero: false,
  writeCalls: 0,
  fsyncCalls: 0,
  closeShouldThrow: false,
  renameShouldThrow: null as Error | null,
  rmSyncShouldThrow: null as Error | null,
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<FsModule>('node:fs');
  return {
    ...actual,
    writeSync(
      fd: number,
      buffer: NodeJS.ArrayBufferView | string,
      offset?: number | null,
      length?: number | null,
      position?: number | null,
    ): number {
      fsFaults.writeCalls += 1;
      if (fsFaults.writeReturnZero) {
        return 0;
      }
      if (typeof buffer !== 'string' && fsFaults.maxBytesPerWrite !== null) {
        const start = offset ?? 0;
        const requested = length ?? buffer.byteLength - start;
        const capped = Math.min(requested, fsFaults.maxBytesPerWrite);
        return actual.writeSync(fd, buffer, start, capped, position ?? null);
      }
      if (typeof buffer === 'string') {
        return actual.writeSync(fd, buffer, position ?? null);
      }
      return actual.writeSync(
        fd,
        buffer,
        offset ?? 0,
        length ?? buffer.byteLength,
        position ?? null,
      );
    },
    fsyncSync(fd: number): void {
      fsFaults.fsyncCalls += 1;
      actual.fsyncSync(fd);
    },
    closeSync(fd: number): void {
      actual.closeSync(fd);
      if (fsFaults.closeShouldThrow) {
        throw new Error('simulated closeSync failure');
      }
    },
    renameSync(oldPath: string, newPath: string): void {
      if (fsFaults.renameShouldThrow) {
        throw fsFaults.renameShouldThrow;
      }
      actual.renameSync(oldPath, newPath);
    },
    rmSync(target: string, options?: Parameters<FsModule['rmSync']>[1]): void {
      if (fsFaults.rmSyncShouldThrow) {
        throw fsFaults.rmSyncShouldThrow;
      }
      actual.rmSync(target, options);
    },
  };
});

import { atomicWriteFileSync } from '../src/fs/atomicWrite';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-r30-atomic-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  fsFaults.maxBytesPerWrite = null;
  fsFaults.writeReturnZero = false;
  fsFaults.writeCalls = 0;
  fsFaults.fsyncCalls = 0;
  fsFaults.closeShouldThrow = false;
  fsFaults.renameShouldThrow = null;
  fsFaults.rmSyncShouldThrow = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Round 30 · Micro P2-2 atomicWriteFileSync short-write loop & cleanup error safety', () => {
  it('loops writeSync until the entire UTF-8 buffer is written even under repeated short writes', () => {
    const dir = createTempDir();
    const target = path.join(dir, 'chapter.md');
    const content = '第一章：风起青萍之末，短写循环必须把全部字节写满。';

    fsFaults.maxBytesPerWrite = 5;
    atomicWriteFileSync(target, content, 'utf-8');

    expect(fsFaults.writeCalls).toBeGreaterThan(5);
    expect(fsFaults.fsyncCalls).toBe(1);
    expect(readFileSync(target, 'utf-8')).toBe(content);
  });

  it('handles sliced Uint8Array views with non-zero byteOffset across short writes', () => {
    const dir = createTempDir();
    const target = path.join(dir, 'slice.bin');
    const full = Buffer.from('PREFIX__PAYLOAD_DATA_12345__SUFFIX', 'utf-8');
    const view = new Uint8Array(full.buffer, full.byteOffset + 8, 18); // "PAYLOAD_DATA_12345"

    fsFaults.maxBytesPerWrite = 4;
    atomicWriteFileSync(target, view);

    expect(fsFaults.writeCalls).toBe(5);
    expect(readFileSync(target, 'utf-8')).toBe('PAYLOAD_DATA_12345');
  });

  it('handles empty content cleanly without stalling', () => {
    const dir = createTempDir();
    const target = path.join(dir, 'empty.txt');

    atomicWriteFileSync(target, '', 'utf-8');

    expect(fsFaults.writeCalls).toBe(0);
    expect(fsFaults.fsyncCalls).toBe(1);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf-8')).toBe('');
  });

  it('throws on zero-byte short write and never masks original error when rmSync or closeSync also fails', () => {
    const dir = createTempDir();
    const target = path.join(dir, 'short-zero.txt');

    fsFaults.writeReturnZero = true;
    fsFaults.closeShouldThrow = true;
    fsFaults.rmSyncShouldThrow = new Error('simulated rmSync EPERM');

    expect(() => atomicWriteFileSync(target, 'hello world')).toThrow(
      /Short write while writing temporary file/,
    );
  });

  it('preserves original rename error when catch-block rmSync throws', () => {
    const dir = createTempDir();
    const target = path.join(dir, 'rename-fail.txt');
    const originalErr = Object.assign(new Error('rename ENOENT'), { code: 'ENOENT' });

    fsFaults.renameShouldThrow = originalErr;
    fsFaults.rmSyncShouldThrow = new Error('cleanup rmSync EACCES');

    expect(() => atomicWriteFileSync(target, 'hello')).toThrow(originalErr);
  });
});
