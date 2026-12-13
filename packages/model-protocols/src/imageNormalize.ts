import type { ImageGenerationResponse } from '@closure/shared-contracts';
import { ProtocolHttpError } from './errors';
import { withRetry } from './retry';

type GeneratedImage = ImageGenerationResponse['images'][number];

export const DEFAULT_MAX_IMAGE_BYTES = 50 * 1024 * 1024;

export interface ImageNormalizeOptions {
  /** Optional custom fetch implementation (e.g. shell transport). */
  imageFetch?: typeof fetch;
  /** Optional AbortSignal to cancel image download and retry backoff immediately. */
  signal?: AbortSignal;
  /** Maximum permitted downloaded image byte size (defaults to 50 MiB). */
  maxImageBytes?: number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason !== undefined
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

function isRedirectError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur instanceof Error && depth < 5; depth += 1) {
    if (/redirect/i.test(cur.message)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

function resolveMaxImageBytes(maxImageBytes?: number): number {
  if (typeof maxImageBytes === 'number' && Number.isFinite(maxImageBytes) && maxImageBytes > 0) {
    return Math.floor(maxImageBytes);
  }
  return DEFAULT_MAX_IMAGE_BYTES;
}

async function readBoundedResponseBuffer(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const contentLengthHeader = response.headers?.get('content-length');
  const declaredLength = contentLengthHeader
    ? Number.parseInt(contentLengthHeader, 10)
    : Number.NaN;
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // ignore cancel failure
    }
    throw new ProtocolHttpError(
      `Image payload size ${declaredLength} exceeds ${maxBytes} byte limit`,
      413,
    );
  }

  if (!response.body) {
    throwIfAborted(signal);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new ProtocolHttpError(
        `Image payload size ${buffer.byteLength} exceeds ${maxBytes} byte limit`,
        413,
      );
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel failure
        }
        throw new ProtocolHttpError(
          `Image payload exceeded ${maxBytes} byte limit (received ${totalBytes} bytes)`,
          413,
        );
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    throwIfAborted(signal);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

export async function normalizeImageResponse(
  response: ImageGenerationResponse,
  options?: ImageNormalizeOptions,
): Promise<ImageGenerationResponse> {
  const images = await Promise.all(response.images.map((image) => normalizeOne(image, options)));
  return { ...response, images };
}

async function normalizeOne(
  image: GeneratedImage,
  options?: ImageNormalizeOptions,
): Promise<GeneratedImage> {
  if (image.b64Json) return image;
  if (!image.url) {
    throw new ProtocolHttpError('Image provider returned no base64 payload or URL', 502);
  }
  const downloaded = await downloadAsBase64(image.url, options);
  return { ...image, b64Json: downloaded.b64Json };
}

async function downloadAsBase64(
  url: string,
  options?: ImageNormalizeOptions,
): Promise<{ b64Json: string }> {
  const signal = options?.signal;
  throwIfAborted(signal);

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ProtocolHttpError(`Invalid image URL: ${url}`, 400);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ProtocolHttpError(`Blocked unsupported image URL protocol: ${parsed.protocol}`, 400);
  }

  const hasCustomFetch = typeof options?.imageFetch === 'function';
  const maxBytes = resolveMaxImageBytes(options?.maxImageBytes);
  const fetchFn = options?.imageFetch ?? globalThis.fetch;

  return withRetry(
    async () => {
      throwIfAborted(signal);
      let response: Response;
      try {
        response = await fetchFn(parsed.href, {
          signal,
          ...(!hasCustomFetch ? { redirect: 'error' as const } : {}),
        });
      } catch (err) {
        if (!hasCustomFetch && isRedirectError(err)) {
          throw new ProtocolHttpError(`Image download refused redirect for ${parsed.href}`, 403);
        }
        throw err;
      }

      if (!response.ok) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore cancel failure
        }
        throw new ProtocolHttpError(
          `Image download failed with ${response.status}`,
          response.status,
        );
      }

      const buffer = await readBoundedResponseBuffer(response, maxBytes, signal);
      return { b64Json: buffer.toString('base64') };
    },
    { signal },
  );
}
