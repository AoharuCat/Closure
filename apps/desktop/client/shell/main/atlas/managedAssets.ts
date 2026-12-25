import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { nativeImage } from 'electron';
import {
  ARCHIVE_LIMITS,
  ownValue,
  type AssetRef,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { isMacosSystemRootSymlinkAncestor } from '@closure/shell-core/platform/macosPath';

/** Main-created witness for the actual registered work and author snapshot.
 * assertCurrent must requalify work/registry/path, restore state and source revision. */
export interface AtlasFileCapture {
  readonly projectId: string;
  readonly workId: string;
  readonly projectPath: string;
  assertCurrent(): void;
}
export interface AtlasDecodedImage {
  mediaType: AssetRef['mediaType'];
  width: number;
  height: number;
}
export type AtlasImageDecoder = (
  bytes: Uint8Array,
) => AtlasDecodedImage | Promise<AtlasDecodedImage>;
export interface AtlasManagedAssetLocator extends AtlasDecodedImage {
  projectId: string;
  workId: string;
  atlasRevision: number;
  assetId: string;
  version: number;
  relativePath: string;
  contentDigest: string;
  byteSize: number;
}
export const ATLAS_IMAGE_LIMITS = {
  bytes: ARCHIVE_LIMITS.entryBytes,
  dimension: 16_384,
  pixels: 64 * 1024 * 1024,
} as const;

export function assertAtlasFileCapture(capture: AtlasFileCapture, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  capture.assertCurrent();
  if (!capture.workId || !capture.projectId || !path.isAbsolute(capture.projectPath))
    throw new Error('atlas-file-capture-required');
  assertSafePath(capture.projectPath);
  assertOrdinaryAtlasPath(capture.projectPath, 'directory');
}

/** Check ancestors too: an ordinary leaf alone does not establish its root. */
export function assertOrdinaryAtlasPath(
  file: string,
  kind: 'file' | 'directory' | 'destination' = 'file',
): void {
  const absolute = path.resolve(file);
  let current = path.parse(absolute).root;
  const parts = path.relative(current, absolute).split(path.sep).filter(Boolean);
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (
        kind === 'destination' &&
        index === parts.length - 1 &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      )
        return;
      throw error;
    }
    const directory = index < parts.length - 1 || kind === 'directory';
    if (stat.isSymbolicLink()) {
      if (index < parts.length - 1 && isMacosSystemRootSymlinkAncestor(current)) {
        continue;
      }
      throw new Error('atlas-file-nonordinary-path');
    }
    if (directory ? !stat.isDirectory() : !stat.isFile())
      throw new Error('atlas-file-nonordinary-path');
  }
}

const fingerprint = (stat: BigIntStats): string =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

/** Same opened-FD identity/size bookends as fs/imageAssetSource, with the Atlas
 * byte cap and capture checks also usable for a Main dialog's external choice. */
export function readAtlasFileBytes(file: string, cap: number, check: () => void): Buffer {
  check();
  assertOrdinaryAtlasPath(file);
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(cap))
    throw new Error('atlas-file-byte-bound-or-kind');
  const fd = openSync(file, 'r');
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (fingerprint(opened) !== fingerprint(before)) throw new Error('atlas-file-replaced');
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      check();
      const count = readSync(fd, buffer, used, buffer.length - used, used);
      if (count === 0) break;
      used += count;
    }
    const after = fstatSync(fd, { bigint: true });
    const named = lstatSync(file, { bigint: true });
    assertOrdinaryAtlasPath(file);
    if (
      used !== Number(opened.size) ||
      !named.isFile() ||
      named.nlink !== 1n ||
      fingerprint(after) !== fingerprint(opened) ||
      fingerprint(named) !== fingerprint(opened)
    )
      throw new Error('atlas-file-changed-during-read');
    check();
    return buffer.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}

function dimensions(bytes: Buffer): AtlasDecodedImage {
  if (
    bytes.length >= 24 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.toString('ascii', 12, 16) === 'IHDR'
  ) {
    return {
      mediaType: 'image/png',
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
    };
  }
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216) {
    let offset = 2;
    while (offset < bytes.length) {
      if (bytes[offset++] !== 255) break;
      while (offset < bytes.length && bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
          marker,
        ) &&
        length >= 8
      ) {
        return {
          mediaType: 'image/jpeg',
          width: bytes.readUInt16BE(offset + 5),
          height: bytes.readUInt16BE(offset + 3),
        };
      }
      offset += length;
    }
  }
  throw new Error('atlas-image-invalid-format');
}

function boundedDimensions(image: AtlasDecodedImage): void {
  if (
    !Number.isSafeInteger(image.width) ||
    !Number.isSafeInteger(image.height) ||
    image.width <= 0 ||
    image.height <= 0 ||
    image.width > ATLAS_IMAGE_LIMITS.dimension ||
    image.height > ATLAS_IMAGE_LIMITS.dimension ||
    image.width * image.height > ATLAS_IMAGE_LIMITS.pixels
  )
    throw new Error('atlas-image-dimension-bound');
}

/** The default Main decoder is real Electron nativeImage, never a header-only success. */
export const decodeAtlasImageWithNativeImage: AtlasImageDecoder = (bytes) => {
  const buffer = Buffer.from(bytes);
  const declared = dimensions(buffer);
  boundedDimensions(declared);
  const image = nativeImage.createFromBuffer(buffer);
  if (image.isEmpty()) throw new Error('atlas-image-decode-failed');
  return { mediaType: declared.mediaType, ...image.getSize() };
};

export async function qualifyAtlasImage(
  bytes: Uint8Array,
  decodeImage: AtlasImageDecoder,
  check: () => void,
): Promise<AtlasDecodedImage & { contentDigest: string; byteSize: number }> {
  check();
  if (!bytes.length || bytes.length > ATLAS_IMAGE_LIMITS.bytes)
    throw new Error('atlas-image-byte-bound');
  const declared = dimensions(Buffer.from(bytes));
  boundedDimensions(declared);
  const contentDigest = createHash('sha256').update(bytes).digest('hex');
  check();
  const actual = await decodeImage(bytes);
  check();
  boundedDimensions(actual);
  if (
    actual.mediaType !== declared.mediaType ||
    actual.width !== declared.width ||
    actual.height !== declared.height ||
    createHash('sha256').update(bytes).digest('hex') !== contentDigest
  )
    throw new Error('atlas-image-decode-mismatch');
  return { ...actual, contentDigest, byteSize: bytes.length };
}

/** Shared read/qualification body for actual snapshot declarations, not a second workspace. */
async function readManagedAssetDeclarations(
  declarations: AssetRef[],
  revision: number,
  capture: AtlasFileCapture,
  decodeImage: AtlasImageDecoder,
  signal?: AbortSignal,
): Promise<{
  assetBytes: Record<string, Uint8Array>;
  locators: AtlasManagedAssetLocator[];
  assertCurrent(): void;
}> {
  const check = () => assertAtlasFileCapture(capture, signal);
  check();
  let total = 0;
  for (const asset of declarations) {
    if (
      !/^assets\/[A-Za-z0-9_.-]+\.(png|jpe?g)$/i.test(asset.relativePath) ||
      !Number.isSafeInteger(asset.byteSize) ||
      asset.byteSize <= 0 ||
      asset.byteSize > ATLAS_IMAGE_LIMITS.bytes
    )
      throw new Error('atlas-assets-path-or-byte-bound');
    total += asset.byteSize;
  }
  if (declarations.length > ARCHIVE_LIMITS.entries - 2 || total > ARCHIVE_LIMITS.totalBytes)
    throw new Error('atlas-assets-total-bound');
  const assetBytes: Record<string, Uint8Array> = {};
  const locators: AtlasManagedAssetLocator[] = [];
  for (const asset of declarations) {
    check();
    const file = path.resolve(capture.projectPath, 'maps', asset.relativePath);
    assertWithinProject(capture.projectPath, file);
    const bytes = readAtlasFileBytes(file, asset.byteSize, check);
    if (
      bytes.length !== asset.byteSize ||
      createHash('sha256').update(bytes).digest('hex') !== asset.contentDigest
    )
      throw new Error('atlas-assets-content-mismatch');
    check();
    const image = await qualifyAtlasImage(bytes, decodeImage, check);
    check();
    if (image.mediaType !== asset.mediaType) throw new Error('atlas-assets-media-mismatch');
    assetBytes[asset.assetId] = bytes;
    locators.push({
      projectId: capture.projectId,
      workId: capture.workId,
      atlasRevision: revision,
      assetId: asset.assetId,
      version: asset.version,
      relativePath: asset.relativePath,
      ...image,
    });
  }
  const assertCurrent = () => {
    check();
    for (const asset of declarations) {
      const bytes = readAtlasFileBytes(
        path.resolve(capture.projectPath, 'maps', asset.relativePath),
        asset.byteSize,
        check,
      );
      if (
        bytes.length !== asset.byteSize ||
        createHash('sha256').update(bytes).digest('hex') !== asset.contentDigest
      )
        throw new Error('atlas-assets-content-mismatch');
    }
    check();
  };
  assertCurrent();
  return { assetBytes, locators, assertCurrent };
}

/** Only current author-snapshot assets qualify. No historical-image substitution. */
export async function readManagedAtlasAssets(
  snapshot: AtlasWorkspace,
  capture: AtlasFileCapture,
  decodeImage: AtlasImageDecoder = decodeAtlasImageWithNativeImage,
  signal?: AbortSignal,
): Promise<{
  assetBytes: Record<string, Uint8Array>;
  locators: AtlasManagedAssetLocator[];
  assertCurrent(): void;
}> {
  const check = () => assertAtlasFileCapture(capture, signal);
  check();
  if (snapshot.projectId !== capture.projectId) throw new Error('atlas-assets-project-mismatch');
  const declarations = structuredClone(Object.values(snapshot.assets));
  const revision = snapshot.revision;
  const result = await readManagedAssetDeclarations(
    declarations,
    revision,
    capture,
    decodeImage,
    signal,
  );
  check();
  return result;
}

export interface AtlasManagedAssetRead {
  bytes: Uint8Array;
  locator: AtlasManagedAssetLocator;
  assertCurrent(): void;
}

/** Root first qualifies the actual native map/revision/baseImageRef. This reads
 * only the requested declared asset and grants no renderer path permission. */
export async function readManagedAtlasAsset(
  snapshot: AtlasWorkspace,
  capture: AtlasFileCapture,
  assetId: string,
  decodeImage: AtlasImageDecoder = decodeAtlasImageWithNativeImage,
  signal?: AbortSignal,
): Promise<AtlasManagedAssetRead> {
  const check = () => assertAtlasFileCapture(capture, signal);
  check();
  if (snapshot.projectId !== capture.projectId) throw new Error('atlas-assets-project-mismatch');
  const asset = ownValue(snapshot.assets, assetId);
  if (!asset || asset.assetId !== assetId) throw new Error('atlas-asset-not-declared');
  const declaration = structuredClone(asset);
  const revision = snapshot.revision;
  const result = await readManagedAssetDeclarations(
    [declaration],
    revision,
    capture,
    decodeImage,
    signal,
  );
  check();
  return {
    bytes: result.assetBytes[assetId],
    locator: result.locators[0],
    assertCurrent: result.assertCurrent,
  };
}
