import { closeSync, existsSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { loadStudioState, STUDIO_IMAGE_BYTES, StudioError, type StudioStorePorts } from './store';
import type { StudioMediaAsset } from '@closure/shared-contracts';

/** Existing Studio bounded-file read, shared by manual and managed image inputs. */
export function readBounded(file: string, cap: number): Buffer {
  const size = lstatSync(file).size;
  if (size > cap) throw new StudioError('invalid_input', 'studio file byte bound');
  const handle = openSync(file, 'r');
  try {
    const data = Buffer.alloc(size + 1);
    let used = 0,
      count = 0;
    while (used <= size && (count = readSync(handle, data, used, size + 1 - used, null)) !== 0)
      used += count;
    if (used !== size || lstatSync(file).size !== size)
      throw new StudioError('conflict', 'studio file changed');
    return data.subarray(0, used);
  } finally {
    closeSync(handle);
  }
}

/** Existing Studio containment/ordinary-path rule; recipe paths never grant file access. */
export function ordinaryPath(projectDir: string, target: string): void {
  assertWithinProject(projectDir, target);
  let current = projectDir;
  for (const part of path.relative(projectDir, target).split(path.sep)) {
    current = path.join(current, part);
    if (!existsSync(current)) continue;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && current !== target))
      throw new StudioError('invalid_input', 'nonordinary studio path');
  }
  if (existsSync(target) && !lstatSync(target).isFile())
    throw new StudioError('invalid_input', 'nonregular studio file');
}

export type ManagedStudioImageLocator =
  { assetId: string; version: number; contentHash: string } | { relativePath: string };

/** Main resolves only an existing same-work managed media row, then reads its bytes. */
export function readManagedStudioImage(
  projectPath: string,
  studio: Pick<
    StudioStorePorts,
    'novelId' | 'registryId' | 'assertCurrent' | 'readState' | 'decodeImage'
  >,
  locator: ManagedStudioImageLocator,
): { media: StudioMediaAsset; bytes: Buffer } {
  studio.assertCurrent();
  const media = loadStudioState(studio).state.media.find((item) =>
    'assetId' in locator
      ? item.assetId === locator.assetId &&
        item.version === locator.version &&
        item.sha256 === locator.contentHash
      : item.relativePath === locator.relativePath,
  );
  if (
    !media ||
    media.novelId !== studio.novelId ||
    media.registryId !== studio.registryId ||
    !['indexed', 'bound', 'notified'].includes(media.stage) ||
    media.error
  ) {
    throw new StudioError('not_found', 'managed image input unavailable');
  }
  const file = path.resolve(projectPath, media.relativePath);
  ordinaryPath(projectPath, file);
  const bytes = readBounded(file, STUDIO_IMAGE_BYTES);
  if (createHash('sha256').update(bytes).digest('hex') !== media.sha256) {
    throw new StudioError('conflict', 'managed image input changed');
  }
  const decoded = studio.decodeImage(bytes);
  if (
    decoded.mimeType !== media.mimeType ||
    decoded.width !== media.width ||
    decoded.height !== media.height
  ) {
    throw new StudioError('conflict', 'managed image dimensions or format changed');
  }
  studio.assertCurrent();
  return { media: structuredClone(media), bytes };
}
