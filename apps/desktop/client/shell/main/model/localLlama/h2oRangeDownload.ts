import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, rm } from 'node:fs/promises';
import type { assertPublicHttpUrl } from '../../research/netGuard';
import { LocalLlamaError } from './catalog';

/** Hard streaming disk-write cap (8 GiB) preventing unbounded disk exhaustion when Content-Length is absent. */
export const MAX_H2O_GGUF_BYTES = 8 * 1024 * 1024 * 1024;
export const H2O_MAX_REDIRECT_HOPS = 5;
export const H2O_TRUSTED_DOWNLOAD_DOMAINS: readonly string[] = Object.freeze([
  'huggingface.co',
  'hf-mirror.com',
  'hf.co',
]);

export interface ParsedContentRange {
  readonly start: number | null;
  readonly end: number | null;
  readonly total: number | null;
}

/**
 * Strictly parses RFC 9110 `Content-Range` headers:
 * - `bytes <start>-<end>/<total|*>`
 * - `bytes *\/<total>` (used in HTTP 416 responses)
 */
export function parseContentRangeHeader(raw: string | null): ParsedContentRange | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const unsatisfied = /^bytes\s+\*\/(\d+)$/i.exec(trimmed);
  if (unsatisfied) {
    const total = Number(unsatisfied[1]);
    if (!Number.isSafeInteger(total) || total < 0) return null;
    return { start: null, end: null, total };
  }
  const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(trimmed);
  if (!rangeMatch) return null;
  const start = Number(rangeMatch[1]);
  const end = Number(rangeMatch[2]);
  const total = rangeMatch[3] === '*' ? null : Number(rangeMatch[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null;
  }
  if (total !== null && (!Number.isSafeInteger(total) || total <= end)) {
    return null;
  }
  return { start, end, total };
}

export function isGgufMagicHeader(header: Uint8Array): boolean {
  return (
    header.byteLength >= 4 &&
    header[0] === 0x47 &&
    header[1] === 0x47 &&
    header[2] === 0x55 &&
    header[3] === 0x46
  );
}

export async function assertAllowedH2oDownloadHop(
  rawUrl: string,
  hop: number,
  opts: {
    readonly hasCustomFetch: boolean;
    readonly allowTestInitial: boolean;
    readonly urlGuard?: typeof assertPublicHttpUrl;
    readonly signal: AbortSignal;
  },
): Promise<string> {
  opts.signal.throwIfAborted();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LocalLlamaError('invalid-download-url');
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new LocalLlamaError('invalid-download-url');
  }
  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.+$/, '');
  if (!host) {
    throw new LocalLlamaError('invalid-download-url');
  }
  const testInitialOverride =
    opts.hasCustomFetch &&
    opts.allowTestInitial &&
    hop === 0 &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host.endsWith('.test'));
  if (testInitialOverride) {
    return parsed.href;
  }
  if (parsed.protocol !== 'https:') {
    throw new LocalLlamaError('download-url-https-required');
  }
  const trusted = H2O_TRUSTED_DOWNLOAD_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
  if (!trusted) {
    throw new LocalLlamaError('download-url-untrusted-domain');
  }
  // Zero-false-positive HTTPS + trusted domain allowlist + TLS + full-file SHA-256 guard.
  // Explicit test `urlGuard` overrides remain honored.
  if (opts.urlGuard) {
    await opts.urlGuard(parsed.href, [], undefined, opts.signal);
  }
  return parsed.href;
}

export async function writeFullBufferAt(
  handle: Awaited<ReturnType<typeof open>>,
  chunk: Uint8Array,
  position?: number,
): Promise<void> {
  const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  let offset = 0;
  let cursor = position;
  while (offset < buf.byteLength) {
    const { bytesWritten } =
      cursor === undefined
        ? await handle.write(buf, offset, buf.byteLength - offset)
        : await handle.write(buf, offset, buf.byteLength - offset, cursor);
    if (bytesWritten <= 0) {
      throw new LocalLlamaError('download-write-stalled');
    }
    offset += bytesWritten;
    if (cursor !== undefined) cursor += bytesWritten;
  }
}

export async function verifyFullPartFile(
  partPath: string,
  expectedSha256: string | undefined,
  expectedBytes: number | undefined,
  signal: AbortSignal,
): Promise<{ readonly bytes: number; readonly sha256: string }> {
  const st = await lstat(partPath);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size <= 0) {
    throw new LocalLlamaError('download-empty-payload');
  }
  if (expectedBytes !== undefined && st.size !== expectedBytes) {
    throw new LocalLlamaError(
      `download-size-mismatch: expected ${expectedBytes}, received ${st.size}`,
    );
  }
  const hash = createHash('sha256');
  const magicProbe = Buffer.alloc(4);
  let magicCaptured = 0;
  let totalRead = 0;

  for await (const rawChunk of createReadStream(partPath, { signal })) {
    signal.throwIfAborted();
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (magicCaptured < 4) {
      const need = Math.min(4 - magicCaptured, buf.byteLength);
      buf.copy(magicProbe, magicCaptured, 0, need);
      magicCaptured += need;
    }
    hash.update(buf);
    totalRead += buf.byteLength;
  }
  signal.throwIfAborted();
  if (totalRead !== st.size || totalRead <= 0) {
    throw new LocalLlamaError('download-size-mismatch');
  }
  const sha256 = hash.digest('hex').toLowerCase();
  if (expectedSha256 && sha256 !== expectedSha256) {
    throw new LocalLlamaError(`sha256-mismatch: expected ${expectedSha256}, received ${sha256}`);
  }
  if (magicCaptured < 4 || !isGgufMagicHeader(magicProbe)) {
    throw new LocalLlamaError('invalid-gguf-magic');
  }
  return { bytes: totalRead, sha256 };
}

/**
 * Inspects an existing `.part` file for HTTP Range resume.
 * Returns a valid positive offset (`0 < offset <= effectiveMaxBytes`), or cleans up invalid/oversized `.part` and returns `0`.
 */
async function inspectResumablePartSize(
  partPath: string,
  effectiveMaxBytes: number,
): Promise<number> {
  try {
    const st = await lstat(partPath);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) {
      await rm(partPath, { force: true });
      return 0;
    }
    if (st.size <= 0 || st.size > effectiveMaxBytes) {
      await rm(partPath, { force: true });
      return 0;
    }
    return st.size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

export interface H2oRangeDownloadParams {
  readonly downloadUrl: string;
  readonly partPath: string;
  readonly fetchImpl: typeof fetch;
  readonly hasCustomFetch: boolean;
  readonly allowTestInitial: boolean;
  readonly urlGuard?: typeof assertPublicHttpUrl;
  readonly signal: AbortSignal;
  readonly effectiveMaxBytes: number;
  readonly expectedBytes?: number;
  readonly expectedSha256?: string;
  readonly onProgress: (receivedBytes: number, totalBytes: number | null, force?: boolean) => void;
}

export interface H2oRangeDownloadResult {
  readonly bytes: number;
  readonly sha256: string;
}

export class H2oPartCleanupError extends LocalLlamaError {
  readonly shouldDeletePart = true;
}

export function shouldDeleteH2oPartOnError(error: unknown): boolean {
  if (error instanceof H2oPartCleanupError) return true;
  if (error instanceof LocalLlamaError) {
    return (
      error.code === 'download-size-exceeded' ||
      error.code === 'invalid-gguf-magic' ||
      error.code.startsWith('sha256-mismatch') ||
      error.code === 'download-range-corrupt'
    );
  }
  return false;
}

async function fetchWithManualRedirects(
  initialUrl: string,
  headers: Record<string, string>,
  params: Pick<
    H2oRangeDownloadParams,
    'fetchImpl' | 'hasCustomFetch' | 'allowTestInitial' | 'urlGuard' | 'signal'
  >,
): Promise<Response> {
  let currentUrl = initialUrl;
  let response!: Response;
  for (let hop = 0; hop <= H2O_MAX_REDIRECT_HOPS; hop++) {
    currentUrl = await assertAllowedH2oDownloadHop(currentUrl, hop, {
      hasCustomFetch: params.hasCustomFetch,
      allowTestInitial: params.allowTestInitial,
      urlGuard: params.urlGuard,
      signal: params.signal,
    });
    const init: RequestInit = {
      method: 'GET',
      signal: params.signal,
      redirect: 'manual',
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    };
    response = await params.fetchImpl(currentUrl, init);
    if (response.type === 'opaqueredirect' || response.status === 0) {
      await response.body?.cancel().catch(() => {});
      throw new LocalLlamaError('download-redirect-opaque');
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      if (hop === H2O_MAX_REDIRECT_HOPS) {
        throw new LocalLlamaError('download-too-many-redirects');
      }
      const loc = response.headers.get('location');
      if (!loc) throw new LocalLlamaError('download-redirect-missing-location');
      currentUrl = new URL(loc, currentUrl).href;
      continue;
    }
    return response;
  }
  throw new LocalLlamaError('download-too-many-redirects');
}

/**
 * Downloads an H2O GGUF weights file into `partPath` with HTTP `Range` resume:
 * - Detects valid `.part` (`0 < size < effectiveMaxBytes`) and sends `Range: bytes=<offset>-`
 * - `206 Partial Content`: validates `Content-Range` start & total, appends from `<offset>`
 * - `200 OK`: falls back cleanly to overwriting from byte 0
 * - `416 Range Not Satisfiable`: if `.part` is already complete and passes full-file SHA-256 + GGUF magic,
 *   accepts it directly; otherwise deletes corrupt `.part` and retries once from byte 0
 * - Always verifies full-file streaming SHA-256 + GGUF magic before returning
 * - Preserves valid `.part` on interruption/network errors; removes `.part` only on hash/magic/size/416 corruption
 */
export async function downloadH2oToPartWithRangeResume(
  params: H2oRangeDownloadParams,
): Promise<H2oRangeDownloadResult> {
  const { partPath, signal, effectiveMaxBytes, expectedBytes, expectedSha256 } = params;

  for (let rangeAttempt = 0; rangeAttempt < 2; rangeAttempt++) {
    signal.throwIfAborted();
    let resumeOffset = await inspectResumablePartSize(partPath, effectiveMaxBytes);

    // If `.part` already matches the exact expected byte count, verify directly without wasting bandwidth.
    if (expectedBytes !== undefined && resumeOffset === expectedBytes) {
      try {
        const verified = await verifyFullPartFile(partPath, expectedSha256, expectedBytes, signal);
        params.onProgress(verified.bytes, verified.bytes, true);
        return verified;
      } catch (err) {
        if (signal.aborted) throw err;
        await rm(partPath, { force: true }).catch(() => {});
        resumeOffset = 0;
      }
    }

    const useRange = resumeOffset > 0 && resumeOffset < effectiveMaxBytes;
    const requestHeaders: Record<string, string> = useRange
      ? { Range: `bytes=${resumeOffset}-` }
      : {};

    const response = await fetchWithManualRedirects(params.downloadUrl, requestHeaders, params);

    // HTTP 416 Range Not Satisfiable
    if (response.status === 416 && useRange) {
      const contentRange = parseContentRangeHeader(response.headers.get('content-range'));
      await response.body?.cancel().catch(() => {});
      const totalFrom416 = contentRange?.total ?? null;
      const mayBeComplete =
        (totalFrom416 !== null && totalFrom416 === resumeOffset) ||
        (totalFrom416 === null && expectedBytes !== undefined && resumeOffset === expectedBytes);
      if (mayBeComplete) {
        try {
          const verified = await verifyFullPartFile(
            partPath,
            expectedSha256,
            totalFrom416 ?? expectedBytes,
            signal,
          );
          params.onProgress(verified.bytes, verified.bytes, true);
          return verified;
        } catch (err) {
          if (signal.aborted) throw err;
        }
      }
      await rm(partPath, { force: true }).catch(() => {});
      if (rangeAttempt === 0) continue;
      throw new H2oPartCleanupError('download-range-corrupt');
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new LocalLlamaError(`download-http-${response.status}`);
    }
    if (!response.body) {
      throw new LocalLlamaError('download-empty-body');
    }

    const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase();
    const hasTransparentEncoding = Boolean(contentEncoding && contentEncoding !== 'identity');
    const contentLengthHeader = hasTransparentEncoding
      ? null
      : response.headers.get('content-length');
    const parsedContentLength = contentLengthHeader !== null ? Number(contentLengthHeader) : NaN;

    let appendMode = false;
    let startOffset = 0;
    let totalBytes: number | null = expectedBytes ?? null;

    if (response.status === 206) {
      if (!useRange || hasTransparentEncoding) {
        await response.body.cancel().catch(() => {});
        await rm(partPath, { force: true }).catch(() => {});
        if (rangeAttempt === 0) continue;
        throw new H2oPartCleanupError('download-range-corrupt');
      }
      const parsedRange = parseContentRangeHeader(response.headers.get('content-range'));
      if (
        !parsedRange ||
        parsedRange.start !== resumeOffset ||
        parsedRange.end === null ||
        parsedRange.total === null ||
        parsedRange.total > effectiveMaxBytes ||
        (expectedBytes !== undefined && parsedRange.total !== expectedBytes)
      ) {
        await response.body.cancel().catch(() => {});
        await rm(partPath, { force: true }).catch(() => {});
        if (rangeAttempt === 0) continue;
        throw new H2oPartCleanupError('download-range-corrupt');
      }
      const expectedSliceLen = parsedRange.end - parsedRange.start + 1;
      if (Number.isFinite(parsedContentLength) && parsedContentLength !== expectedSliceLen) {
        await response.body.cancel().catch(() => {});
        await rm(partPath, { force: true }).catch(() => {});
        if (rangeAttempt === 0) continue;
        throw new H2oPartCleanupError('download-range-corrupt');
      }
      appendMode = true;
      startOffset = resumeOffset;
      totalBytes = parsedRange.total;
    } else if (response.status === 200) {
      if (Number.isFinite(parsedContentLength) && parsedContentLength > effectiveMaxBytes) {
        await response.body.cancel().catch(() => {});
        throw new H2oPartCleanupError('download-size-exceeded');
      }
      if (
        expectedBytes !== undefined &&
        Number.isFinite(parsedContentLength) &&
        parsedContentLength !== expectedBytes
      ) {
        await response.body.cancel().catch(() => {});
        throw new H2oPartCleanupError(
          `download-size-mismatch: expected ${expectedBytes}, received ${parsedContentLength}`,
        );
      }
      appendMode = false;
      startOffset = 0;
      totalBytes =
        Number.isSafeInteger(parsedContentLength) && parsedContentLength > 0
          ? parsedContentLength
          : (expectedBytes ?? null);
    } else {
      await response.body.cancel().catch(() => {});
      throw new LocalLlamaError(`download-http-${response.status}`);
    }

    let receivedBytes = startOffset;
    params.onProgress(receivedBytes, totalBytes, true);

    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    let readerCancelHook: (() => void) | undefined;
    try {
      fileHandle = await open(partPath, appendMode ? 'r+' : 'w');
      if (appendMode) {
        await fileHandle.truncate(startOffset);
      }

      const reader = response.body.getReader();
      readerCancelHook = () => {
        void reader.cancel(signal.reason).catch(() => {});
      };
      signal.addEventListener('abort', readerCancelHook, { once: true });
      if (signal.aborted) readerCancelHook();

      let streamCompleted = false;
      try {
        for (;;) {
          signal.throwIfAborted();
          const { done: streamDone, value } = await reader.read();
          if (streamDone) {
            streamCompleted = true;
            break;
          }
          signal.throwIfAborted();
          if (!value || value.byteLength === 0) continue;
          if (receivedBytes + value.byteLength > effectiveMaxBytes) {
            throw new H2oPartCleanupError('download-size-exceeded');
          }
          await writeFullBufferAt(fileHandle, value, receivedBytes);
          receivedBytes += value.byteLength;
          params.onProgress(receivedBytes, totalBytes, false);
        }
      } finally {
        if (!streamCompleted) {
          await reader.cancel(signal.reason).catch(() => {});
        }
        reader.releaseLock();
      }

      signal.throwIfAborted();
      await fileHandle.close();
      fileHandle = undefined;

      if (receivedBytes <= 0) {
        throw new LocalLlamaError('download-empty-payload');
      }
      if (totalBytes !== null && receivedBytes !== totalBytes) {
        // Short read (e.g. connection drop) -> preserve .part for resume; overshoot -> delete .part.
        if (receivedBytes > totalBytes) {
          throw new H2oPartCleanupError(
            `download-size-mismatch: expected ${totalBytes}, received ${receivedBytes}`,
          );
        }
        throw new LocalLlamaError(
          `download-size-mismatch: expected ${totalBytes}, received ${receivedBytes}`,
        );
      }

      // Mandatory full-file streaming SHA-256 + GGUF magic check before atomic rename!
      const verified = await verifyFullPartFile(
        partPath,
        expectedSha256,
        expectedBytes ?? totalBytes ?? undefined,
        signal,
      );
      return verified;
    } catch (err) {
      if (fileHandle) {
        await fileHandle.close().catch(() => {});
        fileHandle = undefined;
      }
      if (shouldDeleteH2oPartOnError(err)) {
        await rm(partPath, { force: true }).catch(() => {});
      }
      throw err;
    } finally {
      if (readerCancelHook) {
        signal.removeEventListener('abort', readerCancelHook);
      }
      if (fileHandle) {
        await fileHandle.close().catch(() => {});
      }
    }
  }

  throw new H2oPartCleanupError('download-range-corrupt');
}
