import path from 'node:path';
import {
  createEmptyAtlas,
  readAtlasDocument,
  serializeAtlasDocument,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import type { AtlasFileCapture } from '@closure/creative-domains/atlas/managedAssets';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../runtime/nativeChapterSourceReceipt';

export interface AtlasCachedSnapshot {
  readonly workId: string;
  readonly projectSha256: string;
  readonly atlasStamp: string;
  readonly workspace: AtlasWorkspace;
}

export interface AtlasFileSnapshotSlot {
  assertCurrent(): void;
  assertAuthorityCurrent(): void;
  lastSnapshot?: AtlasCachedSnapshot;
}

export interface AtlasFileSnapshotNative {
  readonly projectId: string;
  readonly projectPath: string;
  read(): Promise<AtlasWorkspace>;
}

/**
 * Stat-verified pure-read file snapshot + live capture witness for Atlas file/image IPCs.
 * When `allowCachedWorkspace` is true (e.g. `atlas:read-managed-image`), reuses the
 * slot-cached workspace whenever `project.yaml` SHA-256 and `maps/atlas.json` stat/hash
 * remain unchanged — avoiding nested `native.read()` + redundant YAML parses.
 */
export async function captureAtlasFileSnapshot(
  native: AtlasFileSnapshotNative,
  slot: AtlasFileSnapshotSlot,
  signal: AbortSignal,
  allowCachedWorkspace = false,
): Promise<{ workspace: AtlasWorkspace; capture: AtlasFileCapture }> {
  slot.assertCurrent();
  signal.throwIfAborted();
  const identity = resolveProjectWorkIdentity(native.projectPath);
  if (!identity.ok || identity.identity.registryId !== native.projectId) {
    throw new Error('atlas:file-work-unavailable');
  }
  const workId = identity.identity.workId;
  const project = readNativeChapterProjectDocumentWithShaReadonly(native.projectPath);
  const file = path.join(native.projectPath, 'maps', 'atlas.json');
  const atlas = readNativeConsumedFile(file, native.projectPath);
  const atlasStamp = nativeSourceHash(atlas.source);

  let workspace: AtlasWorkspace;
  const cached = slot.lastSnapshot;
  if (
    allowCachedWorkspace &&
    cached &&
    cached.workId === workId &&
    cached.projectSha256 === project.sha256 &&
    cached.atlasStamp === atlasStamp
  ) {
    workspace = cached.workspace;
  } else if (allowCachedWorkspace) {
    const stored =
      atlas.bytes === null
        ? { status: 'ok' as const, workspace: createEmptyAtlas(native.projectId) }
        : readAtlasDocument(atlas.bytes.toString('utf8'), native.projectId);
    if (stored.status !== 'ok') throw new Error('atlas:file-snapshot-changed');
    workspace = stored.workspace;
    slot.lastSnapshot = {
      workId,
      projectSha256: project.sha256,
      atlasStamp,
      workspace,
    };
  } else {
    workspace = await native.read();
    slot.assertCurrent();
    signal.throwIfAborted();
    const stored =
      atlas.bytes === null
        ? { status: 'ok' as const, workspace: createEmptyAtlas(native.projectId) }
        : readAtlasDocument(atlas.bytes.toString('utf8'));
    if (
      stored.status !== 'ok' ||
      serializeAtlasDocument(stored.workspace) !== serializeAtlasDocument(workspace)
    ) {
      throw new Error('atlas:file-snapshot-changed');
    }
    slot.lastSnapshot = {
      workId,
      projectSha256: project.sha256,
      atlasStamp,
      workspace,
    };
  }

  const capture: AtlasFileCapture = {
    projectId: native.projectId,
    workId,
    projectPath: native.projectPath,
    assertCurrent() {
      // Retained work uses the original live authority witness. Future RPCs
      // must still pass the slot's separate admission/delivery check.
      slot.assertAuthorityCurrent();
      const current = resolveProjectWorkIdentity(native.projectPath);
      if (
        !current.ok ||
        current.identity.registryId !== native.projectId ||
        current.identity.workId !== workId
      ) {
        throw new Error('atlas:file-work-changed');
      }
      if (
        readNativeChapterProjectDocumentWithShaReadonly(native.projectPath).sha256 !==
          project.sha256 ||
        nativeSourceHash(readNativeConsumedFile(file, native.projectPath).source) !== atlasStamp
      ) {
        throw new Error('atlas:file-source-changed');
      }
    },
  };
  capture.assertCurrent();
  return { workspace, capture };
}

/**
 * Prime the slot snapshot cache after an `atlas:open` / `atlas:read` pure-read.
 * Prefer passing `capturedAtlasStamp` captured under `withProjectLock` from the exact
 * `maps/atlas.json` bytes that decoded `workspace` (preventing TOCTOU cache poisoning).
 * If omitted, verifies the on-disk `maps/atlas.json` parses to the exact same canonical
 * workspace before storing, rejecting and clearing the slot cache on any mismatch.
 */
export function primeAtlasSlotSnapshot(
  slot: AtlasFileSnapshotSlot,
  projectPath: string,
  workId: string,
  projectSha256: string | null,
  workspace: AtlasWorkspace,
  capturedAtlasStamp?: string,
): boolean {
  if (!projectSha256) return false;
  if (typeof capturedAtlasStamp === 'string' && capturedAtlasStamp.length > 0) {
    slot.lastSnapshot = {
      workId,
      projectSha256,
      atlasStamp: capturedAtlasStamp,
      workspace,
    };
    return true;
  }
  const file = path.join(projectPath, 'maps', 'atlas.json');
  const atlas = readNativeConsumedFile(file, projectPath);
  const stored =
    atlas.bytes === null
      ? { status: 'ok' as const, workspace: createEmptyAtlas(workspace.projectId) }
      : readAtlasDocument(atlas.bytes.toString('utf8'), workspace.projectId);
  if (
    stored.status !== 'ok' ||
    serializeAtlasDocument(stored.workspace) !== serializeAtlasDocument(workspace)
  ) {
    slot.lastSnapshot = undefined;
    return false;
  }
  slot.lastSnapshot = {
    workId,
    projectSha256,
    atlasStamp: nativeSourceHash(atlas.source),
    workspace,
  };
  return true;
}
