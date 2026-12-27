import fs, {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  allowPath,
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
  getProjectsRoot,
  isProtectedRootPath,
  revokePath,
  runWithPathGuardFlightMemo,
} from '../src/core/pathGuard';
import {
  getVerifiedImageAssetCacheStats,
  invalidateVerifiedImageAssetCache,
  resetVerifiedImageAssetCacheStats,
  verifyManagedImageAssetWithCache,
} from '../src/core/verifiedImageAssetCache';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      revokePath(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('pathGuard pre-canonicalized roots & flight memo', () => {
  it('pre-canonicalizes roots once and eliminates repeated realpathSync.native calls inside a read flight', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pg-perf-'));
    tempDirs.push(root);
    const canonDir = path.join(root, 'canon');
    mkdirSync(canonDir, { recursive: true });
    const shards = ['outline', 'scenes', 'cards', 'promises'].map((s) => {
      const p = path.join(canonDir, `${s}.yaml`);
      writeFileSync(p, `${s}: []\n`, 'utf8');
      return p;
    });
    const projectYaml = path.join(root, 'project.yaml');
    writeFileSync(projectYaml, 'meta:\n  id: pg-perf\n', 'utf8');

    // Register several extra roots so matchesAnyRoot would otherwise realpath them every time.
    const extraRoots: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const extra = mkdtempSync(path.join(tmpdir(), `pg-extra-${i}-`));
      tempDirs.push(extra);
      extraRoots.push(extra);
      allowPath(extra);
    }
    allowPath(root);

    const realpathSpy = vi.spyOn(fs.realpathSync, 'native');

    // Outside flight memo: each assertSafePath resolves target once (NOT all 7+ roots!).
    assertSafePath(projectYaml);
    expect(realpathSpy.mock.calls.length).toBe(1);

    // Inside flight memo: 20 repeated checks across root + project.yaml + 4 canon shards stay <= 6 syscalls!
    realpathSpy.mockClear();
    runWithPathGuardFlightMemo(() => {
      for (let round = 0; round < 20; round += 1) {
        assertSafePath(root);
        assertSafePath(projectYaml);
        assertWithinProject(root, projectYaml);
        for (const shard of shards) {
          assertWithinProject(root, shard);
        }
      }
    });
    expect(realpathSpy.mock.calls.length).toBeLessThanOrEqual(6);

    // Revoking root immediately clears both root access and active flight memo.
    runWithPathGuardFlightMemo(() => {
      assertSafePath(projectYaml);
      revokePath(root);
      expect(() => assertSafePath(projectYaml)).toThrow('Path outside allowed scope');
    });
  });

  it('keeps assertWritableSafePath live (bypassing flight memo) so mid-flight symlink escapes are rejected', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pg-write-live-'));
    const outside = mkdtempSync(path.join(tmpdir(), 'pg-outside-'));
    tempDirs.push(root, outside);
    allowPath(root);

    const target = path.join(root, 'escape.txt');
    const outsideFile = path.join(outside, 'secret.txt');
    writeFileSync(outsideFile, 'secret', 'utf8');

    runWithPathGuardFlightMemo(() => {
      // Prime read memo while target does not yet exist.
      assertSafePath(target);
      try {
        symlinkSync(outsideFile, target, 'file');
      } catch {
        // Symlink creation may require elevated privilege on some Windows hosts.
        return;
      }
      // Write guard MUST bypass flight memo and reject the newly-created symlink escape.
      expect(() => assertWritableSafePath(target)).toThrow('Path outside writable scope');
    });
  });

  it('keeps isProtectedRootPath bypassing flight memo for PROJECTS_ROOT and its ancestors', () => {
    const projectsRoot = getProjectsRoot();
    const parentOfProjectsRoot = path.dirname(projectsRoot);
    const childUnderProjectsRoot = path.join(projectsRoot, 'some-novel-project');

    runWithPathGuardFlightMemo(() => {
      // Prime flight memo first, then verify protected-root checks still bypass memo cleanly.
      const spy = vi.spyOn(fs.realpathSync, 'native');
      expect(isProtectedRootPath(projectsRoot)).toBe(true);
      expect(isProtectedRootPath(parentOfProjectsRoot)).toBe(true);
      expect(isProtectedRootPath(childUnderProjectsRoot)).toBe(false);
      // Every isProtectedRootPath call bypassed the flight memo (did not rely on memoized isSafePath).
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
    });
  });

  it('keys verifiedImageAssetCache by canonical project realpath so realpath-based invalidation evicts alias reads', () => {
    const base = mkdtempSync(path.join(tmpdir(), 'img-cache-alias-'));
    const realProject = path.join(base, 'real-project');
    const aliasProject = path.join(base, 'alias-project');
    tempDirs.push(base);
    mkdirSync(path.join(realProject, 'assets', 'images'), { recursive: true });
    const relPath = path.join('assets', 'images', 'avatar.png');
    const filePath = path.join(realProject, relPath);
    writeFileSync(filePath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const past = new Date(Date.now() - 5_000);
    utimesSync(filePath, past, past);

    symlinkSync(realProject, aliasProject, process.platform === 'win32' ? 'junction' : 'dir');
    allowPath(realProject);
    allowPath(aliasProject);
    invalidateVerifiedImageAssetCache();
    resetVerifiedImageAssetCacheStats();

    const expected = {
      assetId: 'asset-1',
      version: 1,
      sha256: 'abc',
      mimeType: 'image/png',
    };
    let coldRuns = 0;
    const cold = () => {
      coldRuns += 1;
    };

    // Cold read through symlink/junction alias populates canonical cache entry.
    expect(verifyManagedImageAssetWithCache(aliasProject, relPath, expected, cold).cached).toBe(
      false,
    );
    expect(coldRuns).toBe(1);
    expect(verifyManagedImageAssetWithCache(aliasProject, relPath, expected, cold).cached).toBe(
      true,
    );
    expect(getVerifiedImageAssetCacheStats().hits).toBe(1);

    // Invalidating via canonical realpath MUST evict the alias-populated entry.
    invalidateVerifiedImageAssetCache(realpathSync.native(realProject));
    expect(verifyManagedImageAssetWithCache(aliasProject, relPath, expected, cold).cached).toBe(
      false,
    );
    expect(coldRuns).toBe(2);
    invalidateVerifiedImageAssetCache();
  });
});
