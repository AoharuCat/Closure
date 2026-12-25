import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectCaseCollisions,
  isPortableProjectFile,
  validatePortablePathSafety,
} from '@closure/creative-domains/cloudSync/portablePathRules';
import {
  applyLocalProjectIdToYaml,
  computeThreeWayTreeDiff,
  decodeVisualManifestV1,
  encodeVisualManifestV1,
  extractLocalProjectIdFromYaml,
  readLocalSyncState,
  scanPortableSyncTree,
  stripLocalProjectIdFromYaml,
  writeLocalSyncState,
} from '@closure/creative-domains/cloudSync/portableSyncTree';
import type { SyncTreeManifest } from '@closure/creative-domains/cloudSync/types';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-sync-tree-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('portablePathRules', () => {
  it('validates cross-platform path safety and rejects unsafe segments', () => {
    expect(validatePortablePathSafety('chapters/001.md')).toEqual({
      ok: true,
      normalized: 'chapters/001.md',
    });
    expect(validatePortablePathSafety('../escape.md').ok).toBe(false);
    expect(validatePortablePathSafety('/abs/path.md').ok).toBe(false);
    expect(validatePortablePathSafety('C:\\win\\path.md').ok).toBe(false);
    expect(validatePortablePathSafety('chapters/CON.md').ok).toBe(false);
    expect(validatePortablePathSafety('chapters/NUL').ok).toBe(false);
    expect(validatePortablePathSafety('chapters/trailing.').ok).toBe(false);
    expect(validatePortablePathSafety('chapters/trailing ').ok).toBe(false);
    expect(validatePortablePathSafety('chapters/.DS_Store').ok).toBe(false);
    expect(validatePortablePathSafety('chapters/._001.md').ok).toBe(false);
  });

  it('enforces Layer 1 exclusions with opt-in sidecars', () => {
    const off = { includeSwipes: false, includeHindsight: false };
    const on = { includeSwipes: true, includeHindsight: true };
    expect(isPortableProjectFile('chapters/001.md', off)).toBe(true);
    expect(isPortableProjectFile('.git/config', on)).toBe(false);
    expect(isPortableProjectFile('.closure/project.sqlite', on)).toBe(false);
    expect(isPortableProjectFile('.closure/workspace.sqlite', on)).toBe(false);
    expect(isPortableProjectFile('.closure/sync-state.json', on)).toBe(false);
    expect(isPortableProjectFile('.closure/tavern-binding.json', on)).toBe(false);
    expect(isPortableProjectFile('materials/.derived/cache.json', on)).toBe(false);
    expect(isPortableProjectFile('.env.local', on)).toBe(false);
    expect(isPortableProjectFile('.closure/chapter-swipes/ch-1.json', off)).toBe(false);
    expect(isPortableProjectFile('.closure/chapter-swipes/ch-1.json', on)).toBe(true);
    expect(isPortableProjectFile('.closure/sync-hindsight.jsonl', off)).toBe(false);
    expect(isPortableProjectFile('.closure/sync-hindsight.jsonl', on)).toBe(true);
    expect(isPortableProjectFile('.closure/sync-visual-manifest.json', off)).toBe(true);
  });

  it('detects case-insensitive collisions across NFC-normalized paths', () => {
    const collisions = detectCaseCollisions([
      'Chapters/Intro.md',
      'chapters/intro.md',
      'notes/a.md',
    ]);
    expect(collisions).toEqual([
      { folded: 'chapters/intro.md', variants: ['Chapters/Intro.md', 'chapters/intro.md'] },
    ]);
  });
});

describe('portableSyncTree', () => {
  it('strips and re-applies local 5-digit meta.project_id cleanly', () => {
    const yaml = [
      'meta:',
      "  project_id: '12345'",
      '  title: My Book',
      'settings:',
      '  lang: zh-CN',
      '',
    ].join('\n');
    expect(extractLocalProjectIdFromYaml(yaml)).toBe('12345');
    const stripped = stripLocalProjectIdFromYaml(yaml);
    expect(stripped).not.toContain('project_id');
    expect(stripped).toContain('title: My Book');
    const applied = applyLocalProjectIdToYaml(stripped, '54321');
    expect(extractLocalProjectIdFromYaml(applied)).toBe('54321');
    expect(applied).toContain('title: My Book');
  });

  it('scans portable tree, strips project_id from hash, skips symlinks and junk', async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    for (const [dir, pid] of [
      [dirA, '11111'],
      [dirB, '22222'],
    ] as const) {
      mkdirSync(path.join(dir, 'chapters'), { recursive: true });
      mkdirSync(path.join(dir, '.closure', 'chapter-swipes'), { recursive: true });
      writeFileSync(
        path.join(dir, 'project.yaml'),
        `meta:\n  project_id: '${pid}'\n  title: Demo\n`,
      );
      writeFileSync(path.join(dir, 'chapters', 'ch1.md'), '# Chapter 1\n');
      writeFileSync(path.join(dir, '.closure', 'sync-state.json'), '{}');
      writeFileSync(path.join(dir, '.closure', 'chapter-swipes', 'ch1.json'), '{"ok":true}');
      writeFileSync(path.join(dir, '.DS_Store'), 'junk');
    }
    const outsideTarget = path.join(makeTempDir(), 'secret.txt');
    writeFileSync(outsideTarget, 'secret');
    try {
      symlinkSync(outsideTarget, path.join(dirA, 'chapters', 'link.md'));
    } catch {
      // Symlink creation may require elevated privileges on some Windows hosts
    }

    const scanA = await scanPortableSyncTree(dirA, {
      syncId: 'sync-1',
      title: 'Demo',
      deviceId: 'dev-a',
      deviceName: 'Device A',
      includeHindsight: false,
      includeSwipes: true,
    });
    const scanB = await scanPortableSyncTree(dirB, {
      syncId: 'sync-1',
      title: 'Demo',
      deviceId: 'dev-b',
      deviceName: 'Device B',
      includeHindsight: false,
      includeSwipes: true,
    });

    expect(Object.keys(scanA.manifest.entries).sort()).toEqual([
      '.closure/chapter-swipes/ch1.json',
      'chapters/ch1.md',
      'project.yaml',
    ]);
    expect(scanA.manifest.entries['project.yaml']?.sha256).toBe(
      scanB.manifest.entries['project.yaml']?.sha256,
    );
    expect(scanA.caseCollisions).toEqual([]);
  });

  it('computes 3-way tree diff including delete-modify conflicts', () => {
    const mk = (entries: Record<string, string>): SyncTreeManifest => ({
      schemaVersion: 1,
      syncId: 's',
      title: 't',
      createdAt: '2026-12-20T00:00:00.000Z',
      deviceId: 'd',
      deviceName: 'n',
      includeHindsight: false,
      includeSwipes: false,
      entries: Object.fromEntries(
        Object.entries(entries).map(([p, sha256]) => [p, { path: p, sha256, size: 1 }]),
      ),
    });
    const diff = computeThreeWayTreeDiff(
      mk({
        same: '1',
        localEdit: '1',
        remoteEdit: '1',
        localDel: '1',
        remoteDel: '1',
        delMod: '1',
        both: '1',
      }),
      mk({
        same: '1',
        localEdit: '2',
        remoteEdit: '1',
        remoteDel: '1',
        delMod: '2',
        both: '2',
        newLocal: '9',
      }),
      mk({ same: '1', localEdit: '1', remoteEdit: '3', localDel: '1', both: '3', newRemote: '8' }),
    );
    expect(diff).toEqual({
      upload: ['localEdit', 'newLocal'],
      download: ['newRemote', 'remoteEdit'],
      deleteLocal: ['remoteDel'],
      deleteRemote: ['localDel'],
      conflicts: ['both', 'delMod'],
      unchanged: ['same'],
    });
  });

  it('round-trips local sync state and VisualManifestV1', () => {
    const dir = makeTempDir();
    writeLocalSyncState(dir, {
      schemaVersion: 1,
      syncId: 'sync-abc',
      enabled: true,
      autoSync: true,
      includeHindsight: true,
      includeSwipes: true,
      publicCloudOverrideGranted: false,
    });
    expect(readLocalSyncState(dir)?.syncId).toBe('sync-abc');

    const encoded = encodeVisualManifestV1({
      schemaVersion: 1,
      generatedAt: '2026-12-20T00:00:00.000Z',
      assets: [],
      derivations: [],
      uses: [],
    });
    expect(decodeVisualManifestV1(encoded).schemaVersion).toBe(1);
    expect(() => decodeVisualManifestV1('{"schemaVersion":2}')).toThrow();
  });
});
