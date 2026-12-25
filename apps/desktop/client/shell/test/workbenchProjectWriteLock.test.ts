import path from 'node:path';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import {
  assertProjectLockHeld,
  isProjectLockHeld,
  projectWriteKey,
  runWithinProjectLock,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { withWorkbenchWriteGuard } from '@closure/shell-core/core/workbenchWriteGuard';

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe('workbench authority at the existing project write lock', () => {
  it('requalifies after waiting, rejects revoked work before its effect, and keeps the queue usable', async () => {
    const project = path.resolve('fixture-workbench-wait');
    const acquired = barrier();
    const release = barrier();
    const first = withProjectLock(project, async () => {
      acquired.release();
      await release.promise;
    });
    await acquired.promise;
    let allowed = true;
    const qualify = vi.fn(async () => {
      expect(isProjectLockHeld(project)).toBe(true);
      if (!allowed) throw new Error('workbench-revoked');
    });
    const effect = vi.fn(async () => 'written');
    const queued = withWorkbenchWriteGuard(project, qualify, () =>
      withProjectLock(project, effect),
    );
    // Attach rejection handling before releasing the queue.
    const rejected = expect(queued).rejects.toThrow('workbench-revoked');
    expect(qualify).not.toHaveBeenCalled();
    allowed = false;
    release.release();
    await first;
    await rejected;
    expect(qualify).toHaveBeenCalledOnce();
    expect(effect).not.toHaveBeenCalled();
    await expect(withProjectLock(project, async () => 'author edit')).resolves.toBe('author edit');
    expect(isProjectLockHeld(project)).toBe(false);
  });

  it('uses the same lock and qualification for equivalent resolved path spellings', async () => {
    const project = path.resolve('fixture-workbench-alias');
    const alias = path.join(project, '..', path.basename(project));
    const qualify = vi.fn(async () => {
      expect(isProjectLockHeld(project)).toBe(true);
    });
    await expect(
      withWorkbenchWriteGuard(project, qualify, () =>
        withProjectLock(alias, async () => 'written'),
      ),
    ).resolves.toBe('written');
    expect(qualify).toHaveBeenCalledOnce();
  });

  it('rejects a project mismatch before the callback runs', async () => {
    const qualify = vi.fn(async () => undefined);
    const effect = vi.fn(async () => undefined);
    await expect(
      withWorkbenchWriteGuard('fixture-workbench-one', qualify, () =>
        withProjectLock('fixture-workbench-two', effect),
      ),
    ).rejects.toThrow('workbench-write-project-mismatch');
    expect(qualify).not.toHaveBeenCalled();
    expect(effect).not.toHaveBeenCalled();
  });

  it('does not leak one concurrent operation authority into another project', async () => {
    const qualifyOne = vi.fn(async () => undefined);
    const qualifyTwo = vi.fn(async () => undefined);
    await Promise.all([
      withWorkbenchWriteGuard('fixture-workbench-concurrent-one', qualifyOne, () =>
        withProjectLock('fixture-workbench-concurrent-one', async () => undefined),
      ),
      withWorkbenchWriteGuard('fixture-workbench-concurrent-two', qualifyTwo, () =>
        withProjectLock('fixture-workbench-concurrent-two', async () => undefined),
      ),
    ]);
    expect(qualifyOne).toHaveBeenCalledOnce();
    expect(qualifyTwo).toHaveBeenCalledOnce();
  });

  it('rejects accidental same-chain re-entrant withProjectLock immediately instead of deadlocking', async () => {
    const project = path.resolve('fixture-workbench-reentrant-failfast');
    await withProjectLock(project, async () => {
      expect(isProjectLockHeld(project)).toBe(true);
      expect(() => assertProjectLockHeld(project)).not.toThrow();
      await expect(withProjectLock(project, async () => 'nested')).rejects.toThrow(
        'project-write-lock-reentrant-deadlock',
      );
    });
    expect(isProjectLockHeld(project)).toBe(false);
    expect(() => assertProjectLockHeld(project)).toThrow('project-write-lock-not-held');
    // Queue remains healthy after re-entrancy rejection.
    await expect(withProjectLock(project, async () => 'after-reject')).resolves.toBe(
      'after-reject',
    );
  });

  it('supports explicit opt-in re-entry via allowReentrant / runWithinProjectLock without deadlock', async () => {
    const project = path.resolve('fixture-workbench-reentrant-optin');
    const result = await withProjectLock(project, async () => {
      const innerA = await withProjectLock(project, async () => 'explicit', {
        allowReentrant: true,
      });
      const innerB = await runWithinProjectLock(project, async () => 'helper');
      return `${innerA}+${innerB}`;
    });
    expect(result).toBe('explicit+helper');
    // Outside an active lock, runWithinProjectLock acquires normally.
    await expect(
      runWithinProjectLock(project, async () => {
        expect(isProjectLockHeld(project)).toBe(true);
        return 'outer';
      }),
    ).resolves.toBe('outer');
  });

  it('keeps projectWriteKey stable before and after creating a new project directory', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pwl-key-stable-'));
    try {
      const target = path.join(root, 'MyBook');
      const keyBefore = projectWriteKey(target);
      const slashVariant = target.replace(/\\/g, '/');
      expect(projectWriteKey(slashVariant)).toBe(keyBefore);
      mkdirSync(target, { recursive: true });
      const keyAfter = projectWriteKey(target);
      expect(keyAfter).toBe(keyBefore);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
