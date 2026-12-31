import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  softDeleteVisualAsset,
  upsertVisualAsset,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  clearVisualDiskHashCacheForProject,
  createOncePerSessionVisualMigrationGate,
  getVisualDiskHashCacheSizeForTests,
  scanAuthoritativeUnregisteredDiskVisualsAsync,
} from '../main/ipc/visualDiskScanAsync';
import { rmBestEffort } from './rmBestEffort';

const PNG_1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1EAAAAASUVORK5CYII=',
  'base64',
);

const tempRoots: string[] = [];

afterEach(() => {
  clearVisualDiskHashCacheForProject();
  closeDb();
  for (const dir of tempRoots.splice(0)) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('visualDirector async disk scan & once-per-session legacy migration', () => {
  it('scans untracked disk PNGs asynchronously with mtime/size SHA-256 cache and excludes soft-deleted/adult SQLite rows', async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), 'visual-disk-async-'));
    tempRoots.push(projectDir);
    allowPath(projectDir);

    const project = ensureProject({
      name: 'Async Visual Scan Test',
      type: 'novel',
      path: projectDir,
      localFingerprint: projectDir,
    });
    const imagesDir = path.join(projectDir, 'assets', 'images');
    mkdirSync(path.join(imagesDir, 'nested'), { recursive: true });

    const untrackedFile = path.join(imagesDir, 'untracked.png');
    const deletedFile = path.join(imagesDir, 'deleted.png');
    const adultFile = path.join(imagesDir, 'nested', 'adult.png');
    writeFileSync(untrackedFile, PNG_1);
    writeFileSync(deletedFile, PNG_1);
    writeFileSync(adultFile, PNG_2);

    const deletedAsset = upsertVisualAsset({
      projectId: project.projectId,
      sha256: 'a'.repeat(64),
      relativePath: 'assets/images/deleted.png',
      mimeType: 'image/png',
      byteLength: PNG_1.length,
      width: 1,
      height: 1,
      originKind: 'imported',
      ratingScope: 'general',
    });
    softDeleteVisualAsset(project.projectId, deletedAsset.asset.assetId);

    upsertVisualAsset({
      projectId: project.projectId,
      sha256: 'b'.repeat(64),
      relativePath: 'assets/images/nested/adult.png',
      mimeType: 'image/png',
      byteLength: PNG_2.length,
      width: 1,
      height: 1,
      originKind: 'imported',
      ratingScope: 'adult_only',
    });

    const first = await scanAuthoritativeUnregisteredDiskVisualsAsync({
      projectId: project.projectId,
      projectPath: projectDir,
      allowAdult: false,
    });
    expect(first.map((item) => item.relativePath)).toEqual(['assets/images/untracked.png']);
    expect(getVisualDiskHashCacheSizeForTests()).toBe(1);
    const firstSha = first[0]!.sha256;

    const second = await scanAuthoritativeUnregisteredDiskVisualsAsync({
      projectId: project.projectId,
      projectPath: projectDir,
      allowAdult: false,
    });
    expect(second[0]!.sha256).toBe(firstSha);

    writeFileSync(untrackedFile, PNG_2);
    const future = new Date(Date.now() + 5_000);
    utimesSync(untrackedFile, future, future);
    const third = await scanAuthoritativeUnregisteredDiskVisualsAsync({
      projectId: project.projectId,
      projectPath: projectDir,
      allowAdult: false,
    });
    expect(third[0]!.sha256).not.toBe(firstSha);

    clearVisualDiskHashCacheForProject(projectDir);
    expect(getVisualDiskHashCacheSizeForTests()).toBe(0);
  });

  it('runs legacy visual migration at most once per (projectId, projectPath, session) until invalidated', () => {
    const gate = createOncePerSessionVisualMigrationGate<{ migratedAssets: number }>();
    const runner = vi.fn(() => ({ migratedAssets: 3 }));

    expect(gate.runOnce('00042', 'C:\\tmp\\book-a', runner)).toEqual({ migratedAssets: 3 });
    expect(gate.runOnce('00042', 'C:\\tmp\\book-a', runner)).toBeUndefined();
    expect(runner).toHaveBeenCalledTimes(1);

    gate.clearForProject('00042', 'C:\\tmp\\book-a');
    expect(gate.runOnce('00042', 'C:\\tmp\\book-a', runner)).toEqual({ migratedAssets: 3 });
    expect(runner).toHaveBeenCalledTimes(2);
  });
});
