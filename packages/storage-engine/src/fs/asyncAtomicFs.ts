import { randomUUID } from 'node:crypto';
import type { Dirent, RmOptions, Stats } from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

/**
 * Windows transient rename error codes caused by external handle contention
 * (antivirus scanners, search indexers, background git polling).
 * Non-transient codes (ENOENT, EACCES, EXDEV, EISDIR, etc.) fail immediately.
 */
export const RENAME_TRANSIENT_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY']);

/** Exponential/stepped async backoff schedule (~1s total budget across 5 attempts). */
export const DEFAULT_RENAME_RETRY_DELAYS_MS: readonly number[] = [50, 150, 300, 500];

export interface RenameWithRetryOptions {
  readonly delaysMs?: readonly number[];
  readonly renameFn?: (from: string, to: string) => Promise<void>;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Non-blocking async rename with exponential backoff for transient Windows
 * `EPERM`/`EBUSY` handle contention. Never blocks the Electron main thread
 * (no `Atomics.wait` or busy-wait spin loops).
 */
export async function renameWithRetry(
  from: string,
  to: string,
  options?: RenameWithRetryOptions,
): Promise<void> {
  const delays = options?.delaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;
  const renameFn = options?.renameFn ?? fsPromises.rename;
  const sleepFn = options?.sleepFn ?? sleepAsync;

  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFn(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt >= delays.length || !RENAME_TRANSIENT_CODES.has(code ?? '')) {
        throw err;
      }
      await sleepFn(delays[attempt]!);
    }
  }
}

export interface AtomicWriteFileAsyncOptions {
  readonly encoding?: BufferEncoding;
  readonly mode?: number;
  readonly delaysMs?: readonly number[];
}

/**
 * Non-blocking async atomic file write: writes complete bytes to a sibling
 * temp file, `datasync`/`sync`s the descriptor, closes it, and atomically
 * renames into place via `renameWithRetry`. Cleans up the temp file on error
 * without masking the original failure.
 */
export async function atomicWriteFileAsync(
  filePath: string,
  data: string | NodeJS.ArrayBufferView,
  encodingOrOptions?: BufferEncoding | AtomicWriteFileAsyncOptions,
): Promise<void> {
  const encoding =
    typeof encodingOrOptions === 'string' ? encodingOrOptions : encodingOrOptions?.encoding;
  const mode =
    typeof encodingOrOptions === 'object' && encodingOrOptions !== null
      ? encodingOrOptions.mode
      : undefined;
  const delaysMs =
    typeof encodingOrOptions === 'object' && encodingOrOptions !== null
      ? encodingOrOptions.delaysMs
      : undefined;

  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${randomUUID()}`);

  const bytes =
    typeof data === 'string'
      ? Buffer.from(data, encoding ?? 'utf-8')
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

  try {
    const handle =
      mode !== undefined
        ? await fsPromises.open(tmpPath, 'w', mode)
        : await fsPromises.open(tmpPath, 'w');
    let hasWriteErr = false;
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
        if (bytesWritten <= 0) {
          throw new Error(`Short write while writing temporary file: ${tmpPath}`);
        }
        offset += bytesWritten;
      }
      await handle.sync();
    } catch (writeErr) {
      hasWriteErr = true;
      throw writeErr;
    } finally {
      if (hasWriteErr) {
        try {
          await handle.close();
        } catch {
          // Preserve the original write/sync error.
        }
      } else {
        await handle.close();
      }
    }

    if (mode !== undefined) {
      try {
        await fsPromises.chmod(tmpPath, mode);
      } catch {
        // Best-effort on filesystems without POSIX mode bits.
      }
    }

    await renameWithRetry(tmpPath, filePath, delaysMs ? { delaysMs } : undefined);

    if (mode !== undefined) {
      try {
        await fsPromises.chmod(filePath, mode);
      } catch {
        // Best-effort on filesystems without POSIX mode bits.
      }
    }
  } catch (error) {
    try {
      await fsPromises.rm(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup: never mask the original write/sync/rename error.
    }
    throw error;
  }
}

function isMissingPathError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function existsAsync(targetPath: string): Promise<boolean> {
  try {
    await fsPromises.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function statOrNullAsync(targetPath: string): Promise<Stats | null> {
  try {
    return await fsPromises.stat(targetPath);
  } catch (err) {
    if (isMissingPathError(err)) return null;
    throw err;
  }
}

export async function lstatOrNullAsync(targetPath: string): Promise<Stats | null> {
  try {
    return await fsPromises.lstat(targetPath);
  } catch (err) {
    if (isMissingPathError(err)) return null;
    throw err;
  }
}

export async function readTextOrNullAsync(
  filePath: string,
  encoding: BufferEncoding = 'utf8',
): Promise<string | null> {
  try {
    return await fsPromises.readFile(filePath, encoding);
  } catch (err) {
    if (isMissingPathError(err)) return null;
    throw err;
  }
}

export async function readBufferOrNullAsync(filePath: string): Promise<Buffer | null> {
  try {
    return await fsPromises.readFile(filePath);
  } catch (err) {
    if (isMissingPathError(err)) return null;
    throw err;
  }
}

export async function readDirEntriesAsync(dirPath: string): Promise<Dirent[]> {
  try {
    return await fsPromises.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if (isMissingPathError(err)) return [];
    throw err;
  }
}

export async function ensureDirAsync(dirPath: string, mode?: number): Promise<void> {
  await fsPromises.mkdir(
    dirPath,
    mode !== undefined ? { recursive: true, mode } : { recursive: true },
  );
}

export async function removeIfExistsAsync(targetPath: string, options?: RmOptions): Promise<void> {
  await fsPromises.rm(targetPath, { force: true, ...options });
}

export async function atomicWriteJsonAsync(
  filePath: string,
  value: unknown,
  options?: AtomicWriteFileAsyncOptions & { readonly space?: number; readonly ensureDir?: boolean },
): Promise<void> {
  if (options?.ensureDir) {
    await ensureDirAsync(path.dirname(filePath));
  }
  const space = options?.space ?? 2;
  await atomicWriteFileAsync(filePath, JSON.stringify(value, null, space), options);
}
