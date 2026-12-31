import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { MAX_IMAGE_ASSET_BYTES } from '@closure/pi-runtime-host/model/localEmbedding/types';
export {
  MAX_IMAGE_ASSET_BYTES,
  IMAGE_ASSET_PREPROCESSING,
} from '@closure/pi-runtime-host/model/localEmbedding/types';

export interface ImageAssetFileIdentity {
  sha256: string;
  fingerprint: string;
}
const fingerprint = (stat: BigIntStats): string =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

/** Registered originals only. Bound allocation before reading and bind bytes to the opened file. */
export function readImageAssetFile(
  projectPath: string,
  relativePath: string,
): { bytes: Buffer; identity: ImageAssetFileIdentity } {
  if (
    !relativePath ||
    path.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath) ||
    /^[A-Za-z]:/.test(relativePath)
  )
    throw new Error('image-asset/relative-source-required');
  const file = path.resolve(projectPath, relativePath);
  assertSafePath(projectPath);
  assertWithinProject(projectPath, file);
  let current = path.resolve(projectPath);
  for (const part of path.relative(current, file).split(path.sep)) {
    current = path.join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (current !== file && !stat.isDirectory()))
      throw new Error('image-asset/nonordinary-source');
  }
  const before = lstatSync(file, { bigint: true });
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.size <= 0n ||
    before.size > BigInt(MAX_IMAGE_ASSET_BYTES)
  ) {
    throw new Error('image-asset/source-byte-bound-or-kind');
  }
  const fd = openSync(file, 'r');
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (fingerprint(opened) !== fingerprint(before)) throw new Error('image-asset/source-replaced');
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, used);
      if (count === 0) break;
      used += count;
    }
    const after = fstatSync(fd, { bigint: true }),
      named = lstatSync(file, { bigint: true });
    assertWithinProject(projectPath, file);
    if (
      used !== Number(opened.size) ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      fingerprint(after) !== fingerprint(opened) ||
      fingerprint(named) !== fingerprint(opened)
    )
      throw new Error('image-asset/source-changed-during-read');
    const original = bytes.subarray(0, used);
    return {
      bytes: original,
      identity: {
        sha256: createHash('sha256').update(original).digest('hex'),
        fingerprint: fingerprint(after),
      },
    };
  } finally {
    closeSync(fd);
  }
}
