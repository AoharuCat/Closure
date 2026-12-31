import path from 'node:path';
import {
  openL5AtlasFileDialog,
  saveL5AtlasFileDialog,
} from '@closure/shell-core/core/l5CreativePorts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  cloneJson,
  isUint8ArrayBytes,
  ownValue,
  type ArchiveImport,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import { assertNotManagedProjectDocument } from '@closure/storage-engine/ipc/managedProjectDocument';
import {
  assertExternalSaveDialogPath,
  assertNotInternalProjectMetadataPath,
  isSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  ensureSaveDialogExtension,
  expandLinuxCaseInsensitiveFilters,
} from '@closure/shell-core/ipc/linuxDialogFilters';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { decodeAtlasZip, encodeAtlasZip } from './archiveCodec';
import {
  assertAtlasFileCapture,
  assertOrdinaryAtlasPath,
  decodeAtlasImageWithNativeImage,
  qualifyAtlasImage,
  readAtlasFileBytes,
  readManagedAtlasAssets,
  ATLAS_IMAGE_LIMITS,
  type AtlasFileCapture,
  type AtlasImageDecoder,
  type AtlasDecodedImage,
} from './managedAssets';

/** These results stay in Main. Root issues bounded public preview handles, not ZIP bytes or paths. */
export type AtlasFileFailure =
  | { status: 'cancelled' }
  | { status: 'rejected'; error: unknown; originalZip?: Uint8Array; writeCompleted?: true };
export type AtlasArchiveOpenResult =
  | AtlasFileFailure
  | {
      status: 'validated' | 'needs-mapping' | 'rejected';
      originalZip: Uint8Array;
      decoded: ArchiveImport;
    };
export type AtlasBaseImageResult =
  | AtlasFileFailure
  | ({
      status: 'validated';
      bytes: Uint8Array;
      contentDigest: string;
      byteSize: number;
    } & AtlasDecodedImage);
export type AtlasArchiveSaveResult =
  AtlasFileFailure | { status: 'saved'; revision: number; byteSize: number };

export interface AtlasDialogWindowLike {
  isDestroyed(): boolean;
  readonly webContents: { isDestroyed(): boolean };
}

function checkWindow(
  window: AtlasDialogWindowLike,
  capture: AtlasFileCapture,
  signal?: AbortSignal,
): void {
  assertAtlasFileCapture(capture, signal);
  if (window.isDestroyed() || window.webContents.isDestroyed())
    throw new Error('atlas-file-window-unavailable');
}
function failure(error: unknown, signal?: AbortSignal): AtlasFileFailure {
  return signal?.aborted ? { status: 'cancelled' } : { status: 'rejected', error };
}

export async function openAtlasArchive(
  window: AtlasDialogWindowLike,
  capture: AtlasFileCapture,
  decodeImage: AtlasImageDecoder = decodeAtlasImageWithNativeImage,
  signal?: AbortSignal,
): Promise<AtlasArchiveOpenResult> {
  const check = () => checkWindow(window, capture, signal);
  let originalZip: Uint8Array | undefined;
  try {
    check();
    const choice = await openL5AtlasFileDialog(window, {
      properties: ['openFile'],
      filters: expandLinuxCaseInsensitiveFilters([{ name: 'Atlas', extensions: ['zip'] }]),
    });
    check();
    if (choice.canceled) return { status: 'cancelled' };
    if (choice.filePaths.length !== 1) throw new Error('atlas-file-single-choice-required');
    originalZip = readAtlasFileBytes(choice.filePaths[0], 64 * 1024 * 1024, check);
    check();
    const decoded = await decodeAtlasZip(originalZip, capture.projectId, signal);
    check();
    if (decoded.status === 'ok' || decoded.status === 'mapping-required') {
      for (const entry of decoded.original.entries) {
        if (!entry.path.startsWith('assets/')) continue;
        check();
        await qualifyAtlasImage(entry.bytes, decodeImage, check);
        check();
      }
    }
    return {
      status:
        decoded.status === 'ok'
          ? 'validated'
          : decoded.status === 'mapping-required'
            ? 'needs-mapping'
            : 'rejected',
      originalZip,
      decoded,
    };
  } catch (error) {
    return originalZip && !signal?.aborted
      ? { status: 'rejected', originalZip, error }
      : failure(error, signal);
  }
}

export async function chooseBaseImage(
  window: AtlasDialogWindowLike,
  capture: AtlasFileCapture,
  decodeImage: AtlasImageDecoder = decodeAtlasImageWithNativeImage,
  signal?: AbortSignal,
): Promise<AtlasBaseImageResult> {
  const check = () => checkWindow(window, capture, signal);
  try {
    check();
    const choice = await openL5AtlasFileDialog(window, {
      properties: ['openFile'],
      filters: expandLinuxCaseInsensitiveFilters([
        { name: 'PNG / JPEG', extensions: ['png', 'jpg', 'jpeg'] },
      ]),
    });
    check();
    if (choice.canceled) return { status: 'cancelled' };
    if (choice.filePaths.length !== 1) throw new Error('atlas-file-single-choice-required');
    const bytes = readAtlasFileBytes(choice.filePaths[0], ATLAS_IMAGE_LIMITS.bytes, check);
    check();
    const image = await qualifyAtlasImage(bytes, decodeImage, check);
    check();
    return { status: 'validated', bytes, ...image };
  } catch (error) {
    return failure(error, signal);
  }
}

/** No renderer-supplied destination and no allowPath grant. Export cannot overwrite author maps or managed assets. */
export async function saveAtlasArchive(
  window: AtlasDialogWindowLike,
  capture: AtlasFileCapture,
  readWorkspace: () => Promise<AtlasWorkspace>,
  decodeImage: AtlasImageDecoder = decodeAtlasImageWithNativeImage,
  signal?: AbortSignal,
): Promise<AtlasArchiveSaveResult> {
  const check = () => checkWindow(window, capture, signal);
  let writeCompleted = false;
  try {
    check();
    const snapshot = await readWorkspace();
    check();
    const workspace = cloneJson(snapshot);
    const managed = await readManagedAtlasAssets(workspace, capture, decodeImage, signal);
    check();
    const bytes = await encodeAtlasZip(workspace, managed.assetBytes, signal);
    check();
    const choice = await saveL5AtlasFileDialog(window, {
      defaultPath: 'atlas.closure-map.zip',
      filters: [{ name: 'Atlas', extensions: ['zip'] }],
      properties: ['showOverwriteConfirmation'],
    });
    check();
    if (choice.canceled) return { status: 'cancelled' };
    if (!choice.filePath) throw new Error('atlas-file-destination-required');
    assertNotManagedProjectDocument(choice.filePath);
    const targetPath = ensureSaveDialogExtension(choice.filePath, 'zip');
    assertNotManagedProjectDocument(targetPath);
    assertOrdinaryAtlasPath(targetPath, 'destination');
    const safeFilePath = assertExternalSaveDialogPath(targetPath, { allowedExtensions: ['.zip'] });
    assertNotInternalProjectMetadataPath(targetPath);
    assertNotInternalProjectMetadataPath(safeFilePath);
    assertNotShowcaseSandboxWrite(targetPath);
    assertNotShowcaseSandboxWrite(safeFilePath);
    const mapsDir = path.join(capture.projectPath, 'maps');
    if (isSafePath(mapsDir, targetPath) || isSafePath(mapsDir, safeFilePath)) {
      throw new Error('atlas-file-protected-map-destination');
    }
    managed.assertCurrent();
    check();
    // assertOrdinaryAtlasPath already proved zero symlinks/junctions along the full chain;
    // keep resolved destination lexical form so Windows 8.3 short-name paths remain consistent.
    atomicWriteFileSync(path.resolve(targetPath), bytes);
    writeCompleted = true;
    managed.assertCurrent();
    check();
    return { status: 'saved', revision: workspace.revision, byteSize: bytes.length };
  } catch (error) {
    return writeCompleted
      ? { status: 'rejected', error, writeCompleted: true }
      : failure(error, signal);
  }
}

export interface AtlasPngExportImage {
  mapId: string;
  revision: number;
  bytes: Uint8Array;
}
export type AtlasPngExportResult =
  | { status: 'saved'; revision: number; byteSize: number }
  | { status: 'cancelled' }
  | { status: 'rejected'; error: unknown; writeCompleted?: true };

/** Pixels are user export content, not proof of native facts or permission.
 * Root provides the actual native read callback and captured work/source witness. */
export async function saveAtlasPng(
  window: AtlasDialogWindowLike,
  capture: AtlasFileCapture,
  readWorkspace: () => Promise<AtlasWorkspace>,
  image: AtlasPngExportImage,
  decodeImage: AtlasImageDecoder = decodeAtlasImageWithNativeImage,
  signal?: AbortSignal,
): Promise<AtlasPngExportResult> {
  const check = () => checkWindow(window, capture, signal);
  let writeCompleted = false;
  try {
    check();
    if (
      !isUint8ArrayBytes(image.bytes) ||
      !image.bytes.length ||
      image.bytes.length > ATLAS_IMAGE_LIMITS.bytes
    )
      throw new Error('atlas-png-byte-bound');
    const { mapId, revision } = image;
    const bytes = Uint8Array.from(image.bytes);
    const assertSnapshot = (snapshot: AtlasWorkspace) => {
      if (
        snapshot.projectId !== capture.projectId ||
        snapshot.revision !== revision ||
        ownValue(snapshot.maps, mapId)?.mapId !== mapId
      )
        throw new Error('atlas-png-snapshot-mismatch');
    };
    check();
    const initial = await readWorkspace();
    check();
    assertSnapshot(initial);
    const qualified = await qualifyAtlasImage(bytes, decodeImage, check);
    check();
    if (qualified.mediaType !== 'image/png') throw new Error('atlas-png-format-required');
    const choice = await saveL5AtlasFileDialog(window, {
      defaultPath: 'atlas.png',
      filters: [{ name: 'PNG', extensions: ['png'] }],
      properties: ['showOverwriteConfirmation'],
    });
    check();
    if (choice.canceled) return { status: 'cancelled' };
    if (!choice.filePath) throw new Error('atlas-file-destination-required');
    const current = await readWorkspace();
    check();
    assertSnapshot(current);
    assertNotManagedProjectDocument(choice.filePath);
    const targetPath = ensureSaveDialogExtension(choice.filePath, 'png');
    assertNotManagedProjectDocument(targetPath);
    assertOrdinaryAtlasPath(targetPath, 'destination');
    const safeFilePath = assertExternalSaveDialogPath(targetPath, { allowedExtensions: ['.png'] });
    assertNotInternalProjectMetadataPath(targetPath);
    assertNotInternalProjectMetadataPath(safeFilePath);
    assertNotShowcaseSandboxWrite(targetPath);
    assertNotShowcaseSandboxWrite(safeFilePath);
    const mapsDir = path.join(capture.projectPath, 'maps');
    if (isSafePath(mapsDir, targetPath) || isSafePath(mapsDir, safeFilePath)) {
      throw new Error('atlas-file-protected-map-destination');
    }
    check();
    // assertOrdinaryAtlasPath already proved zero symlinks/junctions along the full chain;
    // keep resolved destination lexical form so Windows 8.3 short-name paths remain consistent.
    atomicWriteFileSync(path.resolve(targetPath), bytes);
    writeCompleted = true;
    check();
    const final = await readWorkspace();
    check();
    assertSnapshot(final);
    return { status: 'saved', revision, byteSize: bytes.length };
  } catch (error) {
    return writeCompleted
      ? { status: 'rejected', error, writeCompleted: true }
      : signal?.aborted
        ? { status: 'cancelled' }
        : { status: 'rejected', error };
  }
}
