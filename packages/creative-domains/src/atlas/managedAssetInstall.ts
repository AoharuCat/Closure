import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { stableStringify, type AssetRef } from '@closure/shared-contracts/atlas';
import { decodeAtlasZip } from './archiveCodec';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  assertAtlasFileCapture,
  assertOrdinaryAtlasPath,
  ATLAS_IMAGE_LIMITS,
  decodeAtlasImageWithNativeImage,
  qualifyAtlasImage,
  readAtlasFileBytes,
  type AtlasFileCapture,
  type AtlasImageDecoder,
} from './managedAssets';

export interface AtlasManagedAssetInstallInput {
  capture: AtlasFileCapture;
  asset: AssetRef;
  bytes: Uint8Array;
  width: number;
  height: number;
  checkDispatched(): void;
  registerOwnedWrite(file: string): void;
  decodeImage?: AtlasImageDecoder;
  signal?: AbortSignal;
}
export interface AtlasManagedAssetInstallation {
  assetId: string;
  disposition: 'created' | 'reused';
  contentDigest: string;
  byteSize: number;
  assertCurrent(): void;
}

/** Main only. The native caller must record attempted FS scope BEFORE invoking this helper.
 * Required callbacks must qualify its real dispatch and register the actual owned write.
 * A thrown error never establishes failed-no-effect; a final file may already exist.
 * This precommit witness must not be reused after replacing its captured Atlas preimage. */
export async function installAtlasManagedImage(
  input: AtlasManagedAssetInstallInput,
): Promise<AtlasManagedAssetInstallation> {
  return installImmutableImage(input, false);
}

/** Main archive producer only. No renderer path, bytes or AssetRef operand.
 * checkDispatched binds this captured ZIP and image dimensions to the genuine
 * native original, current author decision, dispatch and attempt marker. */
export async function installAtlasArchiveAssets(
  input: Omit<AtlasManagedAssetInstallInput, 'asset' | 'bytes' | 'width' | 'height'> & {
    zip: Uint8Array;
    sourceProjectId: string;
    copySpatial: boolean;
    images: { assetId: string; width: number; height: number }[];
  },
): Promise<AtlasManagedAssetInstallation[]> {
  const check = () => {
    assertAtlasFileCapture(input.capture, input.signal);
    input.checkDispatched();
  };
  check();
  const zip = Uint8Array.from(input.zip),
    zipSha = createHash('sha256').update(zip).digest('hex');
  const decoded = await decodeAtlasZip(zip, input.sourceProjectId, input.signal);
  check();
  if (
    decoded.status !== 'ok' ||
    decoded.workspace.projectId !== input.sourceProjectId ||
    input.images.length !== Object.keys(decoded.workspace.assets).length ||
    new Set(input.images.map((i) => i.assetId)).size !== input.images.length
  )
    throw new Error('atlas:archive-install-original-invalid');
  const installed: AtlasManagedAssetInstallation[] = [];
  for (const image of input.images) {
    const source = decoded.workspace.assets[image.assetId],
      bytes = decoded.assets[image.assetId];
    if (!source || !bytes) throw new Error('atlas:archive-install-asset-missing');
    const asset = structuredClone(source);
    if (input.copySpatial) {
      asset.assetId =
        'fileasset-' +
        createHash('sha256')
          .update(stableStringify([input.capture.workId, zipSha, 'assets', image.assetId]))
          .digest('hex')
          .slice(0, 48);
      asset.relativePath = `assets/${asset.assetId}.${asset.mediaType === 'image/png' ? 'png' : 'jpg'}`;
    }
    // decodeAtlasZip/importAtlasArchive validated this exact manifest path and
    // declaration. The shared installer retains every original FS guard.
    installed.push(
      await installImmutableImage(
        {
          ...input,
          asset,
          bytes,
          width: image.width,
          height: image.height,
          checkDispatched: check,
        },
        true,
      ),
    );
  }
  check();
  return installed;
}

async function installImmutableImage(
  input: AtlasManagedAssetInstallInput,
  archive: boolean,
): Promise<AtlasManagedAssetInstallation> {
  const { capture, width, height, checkDispatched, registerOwnedWrite, signal } = input;
  if (typeof checkDispatched !== 'function' || typeof registerOwnedWrite !== 'function')
    throw new Error('atlas:managed-install-callbacks-required');
  const check = () => {
    assertAtlasFileCapture(capture, signal);
    checkDispatched();
  };
  check();
  if (!input.bytes.length || input.bytes.length > ATLAS_IMAGE_LIMITS.bytes)
    throw new Error('atlas-image-byte-bound');
  const asset = structuredClone(input.asset),
    bytes = Uint8Array.from(input.bytes);
  const extension =
    asset.mediaType === 'image/png' ? 'png' : asset.mediaType === 'image/jpeg' ? 'jpg' : null;
  if (
    !extension ||
    (archive
      ? !/^assets\/[A-Za-z0-9_.-]+\.(png|jpe?g)$/i.test(asset.relativePath)
      : !/^fileasset-[a-f0-9]{48}$/.test(asset.assetId) ||
        asset.relativePath !== `assets/${asset.assetId}.${extension}`)
  ) {
    throw new Error('atlas:managed-install-identity-invalid');
  }
  const decode = input.decodeImage ?? decodeAtlasImageWithNativeImage;
  const verify = async (value: Uint8Array) => {
    check();
    const image = await qualifyAtlasImage(value, decode, check);
    check();
    if (
      image.contentDigest !== asset.contentDigest ||
      image.byteSize !== asset.byteSize ||
      image.mediaType !== asset.mediaType ||
      image.width !== width ||
      image.height !== height
    ) {
      throw new Error('atlas:managed-install-content-mismatch');
    }
  };
  await verify(bytes);
  check();
  const directory = path.join(capture.projectPath, 'maps', 'assets');
  const file = path.join(capture.projectPath, 'maps', asset.relativePath);
  assertSafePath(file);
  assertWithinProject(capture.projectPath, file);
  // The existing destination check allows only a missing leaf. Check the two
  // fixed parents separately so a fresh project can create maps/assets safely.
  for (const parent of [path.dirname(directory), directory]) {
    if (existsSync(parent)) assertOrdinaryAtlasPath(parent, 'directory');
  }
  const assertFileCurrent = (target: string) => {
    check();
    const actual = readAtlasFileBytes(target, ATLAS_IMAGE_LIMITS.bytes, check);
    if (
      actual.length !== asset.byteSize ||
      createHash('sha256').update(actual).digest('hex') !== asset.contentDigest
    ) {
      throw new Error('atlas:managed-install-file-changed');
    }
    check();
  };
  const verifyFile = async (target: string) => {
    check();
    await verify(readAtlasFileBytes(target, ATLAS_IMAGE_LIMITS.bytes, check));
    assertFileCurrent(target);
  };
  const assertInstalledCurrent = () => assertFileCurrent(file);
  const result = (
    disposition: AtlasManagedAssetInstallation['disposition'],
  ): AtlasManagedAssetInstallation => ({
    assetId: asset.assetId,
    disposition,
    contentDigest: asset.contentDigest,
    byteSize: asset.byteSize,
    assertCurrent: assertInstalledCurrent,
  });
  if (existsSync(file)) {
    await verifyFile(file);
    assertInstalledCurrent();
    return result('reused');
  }
  check();
  mkdirSync(directory, { recursive: true });
  assertOrdinaryAtlasPath(directory, 'directory');
  assertOrdinaryAtlasPath(file, 'destination');
  check();
  const staging = file + '.incoming-' + randomUUID();
  let stagingOwned = false;
  try {
    const fd = openSync(staging, 'wx');
    stagingOwned = true;
    try {
      check();
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } catch (writeError) {
      try {
        closeSync(fd);
      } catch (closeError) {
        const combinedError = new AggregateError(
          [writeError, closeError],
          'atlas:managed-install-write-and-close-failed',
          { cause: writeError },
        );
        throw combinedError;
      }
      throw writeError;
    }
    closeSync(fd);
    await verifyFile(staging);
    check();
    assertOrdinaryAtlasPath(file, 'destination');
    registerOwnedWrite(file);
    check();
    linkSync(staging, file);
    unlinkSync(staging);
    stagingOwned = false;
    await verifyFile(file);
    assertInstalledCurrent();
    return result('created');
  } catch (error) {
    if (stagingOwned && existsSync(staging)) {
      try {
        unlinkSync(staging);
      } catch (cleanupError) {
        const combinedError = new AggregateError(
          [error, cleanupError],
          'atlas:managed-install-and-cleanup-failed',
          { cause: error },
        );
        throw combinedError;
      }
    }
    throw error;
  }
}
