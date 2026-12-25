import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACP_EPHEMERAL_MARKER_FILE,
  createAcpEphemeralWorkspace,
  disposeAllAcpEphemeralWorkspaces,
  sweepStaleAcpEphemeralWorkspaces,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpEphemeralIsolation';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeAllAcpEphemeralWorkspaces().catch(() => {});
  while (cleanups.length) await cleanups.pop()!();
});

describe('ACP ephemeral workspace marker safety and retry cleanup', () => {
  it('retries transient EBUSY/EPERM errors while removing an ephemeral workspace and retains marker guard', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-ephemeral-retry-')),
    );
    cleanups.push(() =>
      fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }),
    );

    const ws = await createAcpEphemeralWorkspace({
      rootDir: root,
      purpose: 'retry-test',
      skipStartupSweep: true,
    });
    const markerPath = path.join(ws.runDir, ACP_EPHEMERAL_MARKER_FILE);
    const stat = await fs.stat(markerPath);
    expect(stat.isFile()).toBe(true);

    const realRm = fs.rm.bind(fs);
    let attempts = 0;
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (path.resolve(String(target)).toLowerCase() === path.resolve(ws.runDir).toLowerCase()) {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error('transient lock'), { code: 'EBUSY' });
        }
      }
      return realRm(target, options);
    });

    try {
      await ws.cleanup();
      await ws.cleanup(); // idempotent
      expect(attempts).toBeGreaterThanOrEqual(2);
      await expect(fs.stat(ws.runDir)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses to delete a workspace whose marker file was removed or tampered with', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-ephemeral-guard-')),
    );
    cleanups.push(() =>
      fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }),
    );

    const ws = await createAcpEphemeralWorkspace({
      rootDir: root,
      purpose: 'tamper-guard',
      skipStartupSweep: true,
    });
    const markerPath = path.join(ws.runDir, ACP_EPHEMERAL_MARKER_FILE);
    await fs.writeFile(
      markerPath,
      JSON.stringify({ kind: 'foreign-dir', pid: process.pid }),
      'utf8',
    );

    await ws.cleanup();
    // Must refuse to recursively delete when marker does not match our schema.
    expect((await fs.stat(ws.runDir)).isDirectory()).toBe(true);

    // Sweeper must also skip tampered or markerless directories.
    const swept = await sweepStaleAcpEphemeralWorkspaces(root);
    expect(swept.removed).toBe(0);
    expect((await fs.stat(ws.runDir)).isDirectory()).toBe(true);
  });
});
