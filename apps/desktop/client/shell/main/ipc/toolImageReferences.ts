import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { piNativeImageReferenceSchema, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { PiNativeToolImageSet } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import type { ToolHandlerContext } from './toolHandlers/types';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';

type Origin = Omit<PiNativeToolImageSet, 'references'>;
const extensions = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
]);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function originKey(origin: Origin): string {
  const call = origin.toolOccurrence;
  return JSON.stringify([
    origin.sessionId,
    origin.originalRequestId,
    call.sourceMessageId,
    call.callId,
    call.callIndex,
    call.toolName,
  ]);
}
function directory(projectPath: string, origin: Origin): string {
  return path.join(
    projectPath,
    WORKSPACE_DIRECTORY_NAME,
    'research-media',
    'tool-images',
    digest(Buffer.from(originKey(origin))),
  );
}

/** Capture browser/frame buffers, never a model-supplied local path. Files outlive transient screenshot cleanup. */
export function captureToolImages(
  ctx: Pick<ToolHandlerContext, 'projectDir' | 'sessionId' | 'nativeTurnReference' | 'abort'>,
  images: readonly { bytes: Uint8Array; mimeType: string }[],
): PiNativeToolImageSet {
  ctx.abort.throwIfAborted();
  const native = ctx.nativeTurnReference;
  if (!native?.originalRequestId || !native.toolOccurrence || images.length === 0)
    throw new Error('tool-image: live native occurrence required');
  const origin: Origin = {
    sessionId: native.sessionId ?? ctx.sessionId,
    originalRequestId: native.originalRequestId,
    toolOccurrence: Object.freeze({ ...native.toolOccurrence }),
  };
  const dir = directory(ctx.projectDir, origin);
  assertWithinProject(ctx.projectDir, dir);
  mkdirSync(dir, { recursive: true });
  const references = images.map((image) => {
    ctx.abort.throwIfAborted();
    const extension = extensions.get(image.mimeType);
    if (!extension || !image.bytes.byteLength || image.bytes.byteLength > 20 * 1024 * 1024)
      throw new Error('tool-image: invalid image payload');
    const bytes = Buffer.from(image.bytes),
      sha256 = digest(bytes);
    const file = path.join(dir, `${sha256}.${extension}`);
    assertWithinProject(ctx.projectDir, file);
    atomicWriteFileSync(file, bytes);
    return Object.freeze(
      piNativeImageReferenceSchema.parse({
        type: 'image-reference',
        path: path.relative(ctx.projectDir, file).split(path.sep).join('/'),
        sha256,
        expectedBytes: bytes.length,
      }),
    );
  });
  ctx.abort.throwIfAborted();
  return Object.freeze({ ...origin, references: Object.freeze(references) });
}

/** The actual native host compares the producer with its current call before committing any image block. */
export function qualifyToolImageReferences(
  projectPath: string,
  expected: Origin,
  images: PiNativeToolImageSet,
) {
  if (originKey(images) !== originKey(expected))
    throw new Error('tool-image: producer occurrence mismatch');
  const references = z.array(piNativeImageReferenceSchema).min(1).parse(images.references);
  const dir = directory(projectPath, expected);
  for (const reference of references) {
    const file = path.resolve(projectPath, reference.path);
    if (
      path.isAbsolute(reference.path) ||
      path.dirname(file) !== dir ||
      ![...extensions.values()].some(
        (extension) => path.basename(file) === `${reference.sha256}.${extension}`,
      )
    ) {
      throw new Error('tool-image: reference outside producer directory');
    }
    assertWithinProject(projectPath, file);
    const size = statSync(file).size;
    if (
      size !== reference.expectedBytes ||
      size > 20 * 1024 * 1024 ||
      digest(readFileSync(file)) !== reference.sha256
    ) {
      throw new Error('tool-image: source identity changed');
    }
  }
  return references;
}
