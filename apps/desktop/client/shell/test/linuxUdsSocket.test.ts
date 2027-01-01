import { lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LINUX_UDS_MAX_PATH_BYTES,
  buildLinuxBridgeSocketPath,
  cleanupLinuxUdsSocketFile,
  resolveLinuxUdsSocketDir,
  secureLinuxUdsSocketFile,
  sweepStaleLinuxUdsSockets,
} from '@closure/shell-core/platform/adapter/linux/udsAndProc';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function makeShortTempDir(prefix: string): Promise<string> {
  // POSIX sun_path is capped at 104B (macOS) / 108B (Linux); CI runners can pass deep os.tmpdir() paths.
  const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const dir = await mkdtemp(path.join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

describe('bootstrap/linuxUdsSocket', () => {
  it('prefers $XDG_RUNTIME_DIR/closure with short b-<12hex>.sock paths under 108 bytes', async () => {
    if (process.platform === 'win32') return;
    const root = await makeShortTempDir('cl-uds-');
    const runtimeDir = path.join(root, 'run');
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });

    const dir = resolveLinuxUdsSocketDir({ env: { XDG_RUNTIME_DIR: runtimeDir }, tmpRoot: root });
    expect(dir).toBe(path.join(runtimeDir, 'closure'));
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);

    const tokenLikeId =
      'a-very-long-random-pipe-id-that-must-not-appear-verbatim-in-the-socket-path';
    const sockPath = buildLinuxBridgeSocketPath(tokenLikeId, {
      env: { XDG_RUNTIME_DIR: runtimeDir },
      tmpRoot: root,
    });
    expect(path.basename(sockPath)).toMatch(/^b-[0-9a-f]{12}\.sock$/);
    expect(sockPath).not.toContain(tokenLikeId);
    expect(Buffer.byteLength(sockPath, 'utf8')).toBeLessThanOrEqual(LINUX_UDS_MAX_PATH_BYTES);
    // Deterministic for same pipeId, distinct for different pipeIds.
    expect(
      buildLinuxBridgeSocketPath(tokenLikeId, {
        env: { XDG_RUNTIME_DIR: runtimeDir },
        tmpRoot: root,
      }),
    ).toBe(sockPath);
    expect(
      buildLinuxBridgeSocketPath('different-pipe-id', {
        env: { XDG_RUNTIME_DIR: runtimeDir },
        tmpRoot: root,
      }),
    ).not.toBe(sockPath);
  });

  it('falls back to <tmpRoot>/cl-<uid> when $XDG_RUNTIME_DIR is missing or too long for sun_path', async () => {
    if (process.platform === 'win32') return;
    const root = await makeShortTempDir('cl-fb-');
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;

    const noRuntime = resolveLinuxUdsSocketDir({ env: {}, tmpRoot: root, uid });
    expect(noRuntime).toBe(path.join(root, `cl-${uid}`));

    const overlyLongRuntime = path.join(root, 'a'.repeat(95));
    mkdirSync(overlyLongRuntime, { recursive: true });
    const fromLong = resolveLinuxUdsSocketDir({
      env: { XDG_RUNTIME_DIR: overlyLongRuntime },
      tmpRoot: root,
      uid,
    });
    expect(fromLong).toBe(path.join(root, `cl-${uid}`));
  });

  it('refuses symlinked socket directories fail-closed (POSIX)', async () => {
    if (process.platform === 'win32') return;
    const root = await makeShortTempDir('cl-sym-');
    const uid = process.getuid!();
    const realTarget = path.join(root, 'elsewhere');
    mkdirSync(realTarget, { recursive: true, mode: 0o700 });

    // Symlinked $XDG_RUNTIME_DIR/closure falls back safely to tmpRoot/cl-<uid>.
    const runtimeDir = path.join(root, 'run');
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    symlinkSync(realTarget, path.join(runtimeDir, 'closure'));
    expect(
      resolveLinuxUdsSocketDir({ env: { XDG_RUNTIME_DIR: runtimeDir }, tmpRoot: root, uid }),
    ).toBe(path.join(root, `cl-${uid}`));

    // Symlinked fallback dir itself fails closed.
    const unsafeTmp = path.join(root, 'unsafe-tmp');
    mkdirSync(unsafeTmp, { recursive: true });
    symlinkSync(realTarget, path.join(unsafeTmp, `cl-${uid}`));
    expect(() => resolveLinuxUdsSocketDir({ env: {}, tmpRoot: unsafeTmp, uid })).toThrow(
      /linux-uds-socket-dir-unsafe/,
    );
  });

  it('secures bound UDS sockets to 0o600 and safely cleans owned stale sockets on Linux', async () => {
    if (process.platform !== 'linux') return;
    const root = await makeShortTempDir('cl-live-');
    const runtimeDir = path.join(root, 'r');
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });

    const sockA = buildLinuxBridgeSocketPath('pipe-a', {
      env: { XDG_RUNTIME_DIR: runtimeDir },
      tmpRoot: root,
    });
    const sockB = buildLinuxBridgeSocketPath('pipe-b', {
      env: { XDG_RUNTIME_DIR: runtimeDir },
      tmpRoot: root,
    });
    const foreignFile = path.join(path.dirname(sockA), 'keep-me.txt');
    writeFileSync(foreignFile, 'keep');

    const srvA = net.createServer();
    const srvB = net.createServer();
    await new Promise<void>((resolve, reject) => {
      srvA.once('error', reject);
      srvA.listen(sockA, resolve);
    });
    await new Promise<void>((resolve, reject) => {
      srvB.once('error', reject);
      srvB.listen(sockB, resolve);
    });
    try {
      secureLinuxUdsSocketFile(sockA);
      expect(lstatSync(sockA).mode & 0o777).toBe(0o600);
      expect(lstatSync(sockA).isSocket()).toBe(true);
    } finally {
      await new Promise<void>((resolve) => srvA.close(() => resolve()));
      await new Promise<void>((resolve) => srvB.close(() => resolve()));
    }

    // Re-create a stale listening socket file scenario if Node unlinked on close.
    const srvStale = net.createServer();
    await new Promise<void>((resolve, reject) => {
      srvStale.once('error', reject);
      srvStale.listen(sockA, resolve);
    });
    const srvActive = net.createServer();
    await new Promise<void>((resolve, reject) => {
      srvActive.once('error', reject);
      srvActive.listen(sockB, resolve);
    });
    try {
      // Sweeping with sockB active removes only sockA and never touches unrelated files.
      const swept = sweepStaleLinuxUdsSockets(new Set([sockB]), {
        env: { XDG_RUNTIME_DIR: runtimeDir },
        tmpRoot: root,
      });
      expect(swept).toEqual([sockA]);
      expect(lstatSync(sockB).isSocket()).toBe(true);
      expect(lstatSync(foreignFile).isFile()).toBe(true);
      expect(
        cleanupLinuxUdsSocketFile(sockB, { env: { XDG_RUNTIME_DIR: runtimeDir }, tmpRoot: root }),
      ).toBe(true);
      expect(
        cleanupLinuxUdsSocketFile(foreignFile, {
          env: { XDG_RUNTIME_DIR: runtimeDir },
          tmpRoot: root,
        }),
      ).toBe(false);
    } finally {
      srvStale.close();
      srvActive.close();
    }
  });
});
