import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyAtlas,
  serializeAtlasDocument,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  captureAtlasFileSnapshot,
  primeAtlasSlotSnapshot,
  type AtlasFileSnapshotSlot,
} from '../main/atlas/atlasFileSnapshotHelper';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../main/runtime/nativeChapterSourceReceipt';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const tempRoots: string[] = [];

afterEach(() => {
  closeDb();
  for (const dir of tempRoots.splice(0)) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

function seedProject() {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'atlas-snapshot-cache-'));
  tempRoots.push(projectPath);
  allowPath(projectPath);
  const reg = ensureProject({
    name: 'Atlas Snapshot Cache Test',
    type: 'novel',
    path: projectPath,
    localFingerprint: projectPath,
  });
  const doc = createEmptyProjectDocument('Atlas Snapshot Cache Test');
  doc.meta.project_id = reg.projectId;
  saveProject(projectPath, doc);
  const projectRead = readNativeChapterProjectDocumentWithShaReadonly(projectPath);
  return {
    projectPath,
    projectId: reg.projectId,
    workId: doc.meta.id,
    projectSha256: projectRead.sha256,
  };
}

function makeWorkspace(projectId: string, revision: number): AtlasWorkspace {
  const ws = createEmptyAtlas(projectId);
  ws.revision = revision;
  return ws;
}

describe('atlasFileSnapshotHelper TOCTOU & cache safety', () => {
  it('rejects priming without a lock-captured stamp when maps/atlas.json changed concurrently on disk', () => {
    const { projectPath, projectId, workId, projectSha256 } = seedProject();
    const atlasFile = path.join(projectPath, 'maps', 'atlas.json');
    mkdirSync(path.dirname(atlasFile), { recursive: true });

    const staleWorkspace = makeWorkspace(projectId, 1);
    const newerWorkspace = makeWorkspace(projectId, 2);
    writeFileSync(atlasFile, serializeAtlasDocument(newerWorkspace), 'utf8');

    const slot: AtlasFileSnapshotSlot = {
      assertCurrent: () => {},
      assertAuthorityCurrent: () => {},
      lastSnapshot: {
        workId,
        projectSha256,
        atlasStamp: 'old-stamp',
        workspace: staleWorkspace,
      },
    };

    const primed = primeAtlasSlotSnapshot(slot, projectPath, workId, projectSha256, staleWorkspace);
    expect(primed).toBe(false);
    expect(slot.lastSnapshot).toBeUndefined();
  });

  it('prevents cache poisoning when maps/atlas.json changes after lock-captured atlasStamp', async () => {
    const { projectPath, projectId, workId, projectSha256 } = seedProject();
    const atlasFile = path.join(projectPath, 'maps', 'atlas.json');
    mkdirSync(path.dirname(atlasFile), { recursive: true });

    const v1 = makeWorkspace(projectId, 1);
    writeFileSync(atlasFile, serializeAtlasDocument(v1), 'utf8');
    const capturedV1Stamp = nativeSourceHash(readNativeConsumedFile(atlasFile, projectPath).source);

    const slot: AtlasFileSnapshotSlot = {
      assertCurrent: () => {},
      assertAuthorityCurrent: () => {},
    };
    const readSpy = vi.fn(async () => v1);
    const native = { projectId, projectPath, read: readSpy };

    expect(
      primeAtlasSlotSnapshot(slot, projectPath, workId, projectSha256, v1, capturedV1Stamp),
    ).toBe(true);

    // Warm hit while disk still matches v1: skips native.read() and reuses cached workspace.
    const hit = await captureAtlasFileSnapshot(native, slot, new AbortController().signal, true);
    expect(hit.workspace).toBe(v1);
    expect(readSpy).not.toHaveBeenCalled();

    // Concurrent write updates maps/atlas.json to v2 after lock release.
    const v2 = makeWorkspace(projectId, 2);
    writeFileSync(atlasFile, serializeAtlasDocument(v2), 'utf8');

    // Even if primeAtlasSlotSnapshot runs late with v1's lock-captured stamp, cached stamp stays v1
    // so captureAtlasFileSnapshot detects the mismatch and loads fresh v2 from disk.
    primeAtlasSlotSnapshot(slot, projectPath, workId, projectSha256, v1, capturedV1Stamp);
    const refreshed = await captureAtlasFileSnapshot(
      native,
      slot,
      new AbortController().signal,
      true,
    );
    expect(refreshed.workspace.revision).toBe(2);
    expect(slot.lastSnapshot?.workspace.revision).toBe(2);
    expect(readSpy).not.toHaveBeenCalled();
  });
});
