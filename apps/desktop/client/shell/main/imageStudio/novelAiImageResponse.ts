import JSZip from 'jszip';
import type { Readable } from 'node:stream';
import type { ImageGenerationResponse } from '@closure/shared-contracts';
import { STUDIO_IMAGE_BYTES, StudioError } from './store';

const MAX_RESPONSE_BYTES = 100 * 1024 * 1024;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

function assertPng(bytes: Buffer): void {
  if (
    !bytes.length ||
    bytes.length > STUDIO_IMAGE_BYTES ||
    !bytes.subarray(0, 8).equals(pngSignature)
  ) {
    throw new StudioError('response_failed', 'NovelAI result is not a bounded PNG');
  }
}

/** Parse every returned PNG. Decoding/import remains the existing Studio media lifecycle. */
export async function parseNovelAiImageResponse(
  bytes: Buffer,
  model: string,
  requested: number,
): Promise<ImageGenerationResponse> {
  if (!Number.isSafeInteger(requested) || requested < 1 || requested > 3) {
    throw new StudioError(
      'invalid_input',
      'native image sample count must be between one and three',
    );
  }
  if (!bytes.length || bytes.length > MAX_RESPONSE_BYTES) {
    throw new StudioError('response_failed', 'NovelAI response byte bound');
  }
  if (bytes.subarray(0, 8).equals(pngSignature)) {
    assertPng(bytes);
    return { model, images: [{ b64Json: bytes.toString('base64'), mimeType: 'image/png' }] };
  }
  const archive = await JSZip.loadAsync(bytes);
  const files = Object.values(archive.files).filter((file) => !file.dir);
  for (const file of files) {
    const original = file.unsafeOriginalName ?? file.name;
    if (
      original !== file.name ||
      original.length > 200 ||
      /[\\/]/.test(original) ||
      original.includes('\0') ||
      original === '..'
    ) {
      throw new StudioError('response_failed', 'NovelAI archive contains a nonlocal result name');
    }
  }
  const images = files.filter((file) => /\.png$/i.test(file.name));
  if (!images.length || images.length > requested) {
    throw new StudioError('response_failed', 'NovelAI returned an unexpected image count');
  }
  const result: ImageGenerationResponse = { model, images: [] };
  let total = 0;
  for (const image of images) {
    // JSZip uses its admitted legacy readable-stream implementation, without async iteration.
    const png = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const stream = image.nodeStream('nodebuffer') as Readable;
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        total += chunk.length;
        if (size > STUDIO_IMAGE_BYTES || total > requested * STUDIO_IMAGE_BYTES) {
          stream.destroy(
            new StudioError('response_failed', 'NovelAI archive image expansion bound'),
          );
          return;
        }
        chunks.push(chunk);
      });
      stream.on('error', reject);
      stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
    assertPng(png);
    // Equal bytes remain separate samples; the existing importer may deduplicate only the media.
    result.images.push({ b64Json: png.toString('base64'), mimeType: 'image/png' });
  }
  return result;
}
