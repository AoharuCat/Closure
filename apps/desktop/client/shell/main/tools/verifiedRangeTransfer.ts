import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { lstat, open, rm } from 'node:fs/promises';
import { DownloadSpeedTracker } from './downloadSpeedTracker';

/** RFC 9110 HTTP Range (`206`/`200`/`416`) streaming transfer engine with `.part` retention & EMA speed. */

export interface ParsedContentRange {
  readonly start: number | null;
  readonly end: number | null;
  readonly total: number | null;
}

export function parseContentRangeHeader(raw: string | null): ParsedContentRange | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const unsat = /^bytes\s+\*\/(\d+)$/i.exec(trimmed);
  if (unsat) {
    const total = Number(unsat[1]);
    return Number.isSafeInteger(total) && total >= 0 ? { start: null, end: null, total } : null;
  }
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(trimmed);
  if (!m) return null;
  const [start, end] = [Number(m[1]), Number(m[2])];
  const total = m[3] === '*' ? null : Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start)
    return null;
  return total !== null && (!Number.isSafeInteger(total) || total <= end)
    ? null
    : { start, end, total };
}

export type VerifiedRangeTransferErrorCode =
  | 'http-error'
  | 'empty-body'
  | 'empty-payload'
  | 'size-limit-exceeded'
  | 'size-mismatch'
  | 'range-corrupt'
  | 'sha256-mismatch'
  | 'write-stalled'
  | 'transparent-encoding'
  | 'part-path-invalid'
  | 'header-invalid';

export class VerifiedRangeTransferError extends Error {
  readonly shouldDeletePart: boolean;
  readonly statusCode?: number;
  readonly expectedSha256?: string;
  readonly actualSha256?: string;
  readonly expectedBytes?: number;
  readonly receivedBytes?: number;
  readonly url?: string;
  constructor(
    readonly code: VerifiedRangeTransferErrorCode,
    message: string,
    d: Record<string, unknown> = {},
  ) {
    super(message, d.cause !== undefined ? { cause: d.cause } : undefined);
    this.name = 'VerifiedRangeTransferError';
    this.shouldDeletePart = Boolean(d.shouldDeletePart);
    Object.assign(this, d);
  }
}

export interface DownloadProgressInfo {
  readonly receivedBytes: number;
  readonly totalBytes: number | null;
  readonly deltaBytes: number;
  readonly speedBytesPerSec: number | null;
  readonly shouldNotify: boolean;
  readonly resumedFromBytes: number;
  readonly force?: boolean;
}

export interface VerifyPartFileOptions {
  readonly expectedSha256?: string;
  readonly expectedBytes?: number;
  readonly signal?: AbortSignal;
  readonly validateHeader?: (header: Buffer) => void;
}

export interface TransferRangeAwareOptions {
  readonly partPath: string;
  readonly resume: boolean;
  readonly maxBytes: number;
  readonly expectedBytes?: number;
  readonly expectedSha256?: string;
  readonly signal?: AbortSignal;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly requireExactRangeEnd?: boolean;
  readonly rejectTransparentEncoding?: boolean;
  readonly strictPartPath?: boolean;
  readonly allowArrayBufferFallback?: boolean;
  readonly validateHeader?: (header: Buffer) => void;
  readonly speedTracker?: DownloadSpeedTracker;
  readonly onProgressDetail?: (info: DownloadProgressInfo) => void;
  readonly fetchHop: (
    headers: Record<string, string>,
  ) => Promise<{ readonly response: Response; readonly finalUrl: string }>;
  readonly initialUrlForCachedHit?: string;
}

export interface TransferRangeAwareResult {
  readonly bytes: number;
  readonly sha256: string;
  readonly finalUrl: string;
  readonly resumedFromBytes: number;
}

const rErr = (c: VerifiedRangeTransferErrorCode, m: string, d?: Record<string, unknown>) =>
  new VerifiedRangeTransferError(c, m, d);
const cancelBody = (res: Response) => res.body?.cancel().catch(() => {});
const httpErr = (statusCode: number, url: string) =>
  rErr('http-error', `HTTP ${statusCode}`, { statusCode, url });
const corruptErr = (m: string, statusCode?: number, url?: string) =>
  rErr('range-corrupt', m, { shouldDeletePart: true, statusCode, url });
const limitErr = (m: string, url: string, receivedBytes?: number) =>
  rErr('size-limit-exceeded', m, { shouldDeletePart: true, receivedBytes, url });
const sizeErr = (exp: number, got: number, del: boolean, url?: string) =>
  rErr('size-mismatch', `download-size-mismatch: expected ${exp}, received ${got}`, {
    shouldDeletePart: del,
    expectedBytes: exp,
    receivedBytes: got,
    url,
  });
const shaErr = (exp: string, got: string, url?: string) =>
  rErr('sha256-mismatch', `SHA-256 mismatch: expected ${exp}, got ${got}`, {
    shouldDeletePart: true,
    expectedSha256: exp,
    actualSha256: got,
    url,
  });

export async function writeFullBufferAt(
  handle: Awaited<ReturnType<typeof open>>,
  chunk: Uint8Array,
  position?: number,
): Promise<void> {
  const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  for (let offset = 0, cursor = position; offset < buf.byteLength; ) {
    const { bytesWritten } = await handle.write(buf, offset, buf.byteLength - offset, cursor);
    if (bytesWritten <= 0) throw rErr('write-stalled', 'Download write stalled');
    offset += bytesWritten;
    if (cursor !== undefined) cursor += bytesWritten;
  }
}

function waitDrain(stream: WriteStream, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Download aborted'));
  if (stream.destroyed || stream.closed || stream.writableEnded)
    return Promise.reject(new Error('Write stream closed before drain'));
  return new Promise<void>((resolve, reject) => {
    const end = (err?: unknown) => {
      stream.off('drain', onDrain).off('error', onErr).off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      err !== undefined ? reject(err) : resolve();
    };
    const onDrain = () => end();
    const onErr = (e: Error) => end(e);
    const onClose = () => end(new Error('Write stream closed before drain'));
    const onAbort = () => end(signal?.reason ?? new Error('Download aborted'));
    stream.once('drain', onDrain).once('error', onErr).once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function openPartWriter(
  partPath: string,
  resume: boolean,
  appendMode: boolean,
  startOffset: number,
  signal?: AbortSignal,
) {
  if (!resume) {
    let s: WriteStream | undefined = createWriteStream(partPath);
    let sErr: Error | null = null;
    s.on('error', (e) => {
      sErr = e;
    });
    return {
      async write(chunk: Uint8Array) {
        if (sErr) throw sErr;
        if (!s!.write(Buffer.from(chunk))) await waitDrain(s!, signal);
      },
      async close(flush: boolean) {
        const cur = s;
        s = undefined;
        if (!cur) return;
        if (flush) {
          if (sErr) throw sErr;
          await new Promise<void>((res, rej) =>
            cur.end((e?: Error | null) => (e ? rej(e) : res())),
          );
        } else if (!cur.closed && !cur.destroyed) {
          await new Promise<void>((res) => void cur.once('close', () => res()).destroy());
        }
      },
    };
  }
  let h: Awaited<ReturnType<typeof open>> | undefined = await open(
    partPath,
    appendMode ? 'r+' : 'w',
  );
  if (appendMode) await h.truncate(startOffset);
  return {
    write: (chunk: Uint8Array, offset: number) => writeFullBufferAt(h!, chunk, offset),
    async close(flush: boolean) {
      const cur = h;
      h = undefined;
      if (cur) await (flush ? cur.close() : cur.close().catch(() => {}));
    },
  };
}

export async function verifyPartFile(
  partPath: string,
  options: VerifyPartFileOptions = {},
): Promise<{ readonly bytes: number; readonly sha256: string }> {
  const { expectedSha256, expectedBytes, signal, validateHeader } = options;
  signal?.throwIfAborted();
  const st = await lstat(partPath);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size <= 0)
    throw rErr('empty-payload', 'Downloaded part file is empty', { shouldDeletePart: true });
  if (expectedBytes !== undefined && st.size !== expectedBytes)
    throw sizeErr(expectedBytes, st.size, true);
  const hash = createHash('sha256');
  const probe = Buffer.alloc(16);
  let [captured, totalRead] = [0, 0];
  for await (const raw of createReadStream(partPath, signal ? { signal } : undefined)) {
    signal?.throwIfAborted();
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (captured < probe.byteLength) {
      const n = Math.min(probe.byteLength - captured, buf.byteLength);
      buf.copy(probe, captured, 0, n);
      captured += n;
    }
    hash.update(buf);
    totalRead += buf.byteLength;
  }
  signal?.throwIfAborted();
  if (totalRead !== st.size || totalRead <= 0) throw sizeErr(st.size, totalRead, true);
  const sha256 = hash.digest('hex').toLowerCase();
  if (expectedSha256 && sha256 !== expectedSha256) throw shaErr(expectedSha256, sha256);
  if (validateHeader) {
    try {
      validateHeader(probe.subarray(0, captured));
    } catch (cause) {
      if (cause instanceof VerifiedRangeTransferError) throw cause;
      const msg = cause instanceof Error ? cause.message : String(cause);
      throw rErr('header-invalid', msg, { shouldDeletePart: true, cause });
    }
  }
  return { bytes: totalRead, sha256 };
}

export async function transferRangeAwareToPart(
  options: TransferRangeAwareOptions,
): Promise<TransferRangeAwareResult> {
  const { partPath, resume, maxBytes, expectedBytes, expectedSha256, signal, validateHeader } =
    options;
  const speedTracker = options.speedTracker ?? new DownloadSpeedTracker();
  if (!options.speedTracker) speedTracker.begin();
  const maxAttempts = resume ? 2 : 1;
  const emit = (
    r: number,
    t: number | null,
    from: number,
    d = 0,
    sp: number | null = null,
    n = true,
    f = true,
  ) =>
    options.onProgressDetail?.({
      receivedBytes: r,
      totalBytes: t,
      deltaBytes: d,
      speedBytesPerSec: sp,
      shouldNotify: n,
      resumedFromBytes: from,
      force: f,
    });
  const verify = (exp?: number) =>
    verifyPartFile(partPath, { expectedSha256, expectedBytes: exp, signal, validateHeader });
  const tryComplete = async (exp: number | undefined, finalUrl: string) => {
    try {
      const v = await verify(exp);
      emit(v.bytes, v.bytes, v.bytes);
      return { bytes: v.bytes, sha256: v.sha256, finalUrl, resumedFromBytes: v.bytes };
    } catch (e) {
      if (signal?.aborted) throw e;
      return null;
    }
  };

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    signal?.throwIfAborted();
    let resumeOffset = 0;
    if (resume) {
      try {
        const st = await lstat(partPath);
        const cap = expectedBytes !== undefined ? Math.min(expectedBytes, maxBytes) : maxBytes;
        if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) {
          if (options.strictPartPath) throw rErr('part-path-invalid', 'Invalid part path');
          await rm(partPath, { force: true });
        } else if (st.size > 0 && st.size <= cap) {
          resumeOffset = st.size;
        } else {
          await rm(partPath, { force: true });
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      if (expectedBytes !== undefined && resumeOffset === expectedBytes) {
        const hit = await tryComplete(expectedBytes, options.initialUrlForCachedHit ?? '');
        if (hit) return hit;
        await rm(partPath, { force: true }).catch(() => {});
        resumeOffset = 0;
      }
    }

    const useRange = resume && resumeOffset > 0 && resumeOffset < maxBytes;
    const { response, finalUrl } = await options.fetchHop({
      ...(options.extraHeaders ?? {}),
      ...(useRange ? { Range: `bytes=${resumeOffset}-` } : {}),
    });

    if (response.status === 416 && useRange) {
      const total416 =
        parseContentRangeHeader(response.headers?.get('content-range') ?? null)?.total ?? null;
      await cancelBody(response);
      if (
        (total416 !== null && total416 === resumeOffset) ||
        (total416 === null && expectedBytes !== undefined && resumeOffset === expectedBytes)
      ) {
        const hit = await tryComplete(total416 ?? expectedBytes, finalUrl);
        if (hit) return hit;
      }
      await rm(partPath, { force: true }).catch(() => {});
      if (attempt === 0) continue;
      throw corruptErr('HTTP 416 Range Not Satisfiable', 416, finalUrl);
    }

    if (!response.ok) {
      await cancelBody(response);
      throw httpErr(response.status, finalUrl);
    }
    const hasBody = Boolean(response.body && typeof response.body.getReader === 'function');
    if (!hasBody && options.allowArrayBufferFallback === false)
      throw rErr('empty-body', 'Download response has empty body', { url: finalUrl });
    const enc = response.headers?.get('content-encoding')?.trim().toLowerCase();
    const hasTransparentEnc = Boolean(enc && enc !== 'identity');
    if (hasTransparentEnc && options.rejectTransparentEncoding) {
      await cancelBody(response);
      throw rErr('transparent-encoding', `Unexpected Content-Encoding "${enc}"`, { url: finalUrl });
    }
    const clRaw = hasTransparentEnc ? null : (response.headers?.get('content-length') ?? null);
    const parsedCl = clRaw !== null ? Number(clRaw) : NaN;
    let [appendMode, startOffset] = [false, 0];
    let totalBytes: number | null = expectedBytes ?? null;

    if (response.status === 206) {
      const pr = parseContentRangeHeader(response.headers?.get('content-range') ?? null);
      const sliceLen = pr && pr.start !== null && pr.end !== null ? pr.end - pr.start + 1 : -1;
      const bad206 =
        !useRange ||
        hasTransparentEnc ||
        !pr ||
        pr.start !== resumeOffset ||
        pr.end === null ||
        pr.total === null ||
        pr.total > maxBytes ||
        (expectedBytes !== undefined && pr.total !== expectedBytes) ||
        (options.requireExactRangeEnd &&
          expectedBytes !== undefined &&
          pr.end !== expectedBytes - 1) ||
        (Number.isFinite(parsedCl) && parsedCl !== sliceLen);
      if (bad206) {
        await cancelBody(response);
        await rm(partPath, { force: true }).catch(() => {});
        if (attempt === 0 && maxAttempts > 1) continue;
        throw corruptErr('Invalid HTTP 206 Content-Range', 206, finalUrl);
      }
      [appendMode, startOffset, totalBytes] = [true, resumeOffset, pr.total];
    } else if (response.status === 200) {
      if (Number.isFinite(parsedCl) && parsedCl > maxBytes) {
        await cancelBody(response);
        throw limitErr(
          `Artifact size ${parsedCl} exceeds ${maxBytes} byte limit`,
          finalUrl,
          parsedCl,
        );
      }
      if (expectedBytes !== undefined && Number.isFinite(parsedCl) && parsedCl !== expectedBytes) {
        await cancelBody(response);
        throw sizeErr(expectedBytes, parsedCl, true, finalUrl);
      }
      totalBytes =
        Number.isSafeInteger(parsedCl) && parsedCl > 0 ? parsedCl : (expectedBytes ?? null);
    } else {
      await cancelBody(response);
      throw httpErr(response.status, finalUrl);
    }

    let receivedBytes = startOffset;
    emit(receivedBytes, totalBytes, startOffset);
    const inlineHasher = !appendMode && !validateHeader ? createHash('sha256') : null;
    let writer: Awaited<ReturnType<typeof openPartWriter>> | undefined;
    let cancelHook: (() => void) | undefined;
    try {
      writer = await openPartWriter(partPath, resume, appendMode, startOffset, signal);
      const writeChunk = async (chunk: Uint8Array, force = false): Promise<void> => {
        if (chunk.byteLength === 0) return;
        const nextTotal = receivedBytes + chunk.byteLength;
        if (nextTotal > maxBytes)
          throw limitErr(`Download exceeded ${maxBytes} byte safety cap`, finalUrl);
        if (expectedBytes !== undefined && nextTotal > expectedBytes)
          throw sizeErr(expectedBytes, nextTotal, true, finalUrl);
        await writer!.write(chunk, receivedBytes);
        inlineHasher?.update(chunk);
        receivedBytes = nextTotal;
        const sp = speedTracker.record(chunk.byteLength);
        emit(
          receivedBytes,
          totalBytes ?? (force ? receivedBytes : null),
          startOffset,
          chunk.byteLength,
          sp.speedBytesPerSec,
          force || sp.shouldNotify,
          force,
        );
      };

      if (hasBody && response.body) {
        const reader = response.body.getReader();
        let cancelPromise: Promise<unknown> | undefined;
        const cancelOnce = () => (cancelPromise ??= reader.cancel(signal?.reason).catch(() => {}));
        cancelHook = () => void cancelOnce();
        signal?.addEventListener('abort', cancelHook, { once: true });
        if (signal?.aborted) cancelHook();
        let doneStream = false;
        try {
          for (;;) {
            signal?.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) {
              doneStream = true;
              break;
            }
            signal?.throwIfAborted();
            if (value) await writeChunk(value, false);
          }
        } finally {
          if (!doneStream) await cancelOnce();
          reader.releaseLock();
        }
      } else {
        const buf = Buffer.from(await response.arrayBuffer());
        signal?.throwIfAborted();
        await writeChunk(buf, true);
      }

      signal?.throwIfAborted();
      await writer.close(true);
      writer = undefined;
      if (receivedBytes <= 0)
        throw rErr('empty-payload', '下载返回了空文件', { shouldDeletePart: true, url: finalUrl });
      if (totalBytes !== null && receivedBytes !== totalBytes)
        throw sizeErr(totalBytes, receivedBytes, receivedBytes > totalBytes, finalUrl);
      if (inlineHasher) {
        const actualSha = inlineHasher.digest('hex').toLowerCase();
        if (expectedSha256 && actualSha !== expectedSha256)
          throw shaErr(expectedSha256, actualSha, finalUrl);
        return { bytes: receivedBytes, sha256: actualSha, finalUrl, resumedFromBytes: 0 };
      }
      const v = await verify(expectedBytes ?? totalBytes ?? undefined);
      return { bytes: v.bytes, sha256: v.sha256, finalUrl, resumedFromBytes: startOffset };
    } catch (e) {
      await writer?.close(false);
      if (!resume || (e instanceof VerifiedRangeTransferError && e.shouldDeletePart))
        await rm(partPath, { force: true }).catch(() => {});
      throw e;
    } finally {
      if (cancelHook && signal) signal.removeEventListener('abort', cancelHook);
      await writer?.close(false);
    }
  }
  throw corruptErr('Range resume exhausted');
}
