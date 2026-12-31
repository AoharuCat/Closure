import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';

export interface DesktopLogSinkOptions {
  /** Absolute configured directory. Its initial canonical target is trusted and pinned. */
  directory: string;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  maxAgeDays?: number;
  maxPendingBytes?: number;
  now?: () => Date;
  /** Optional push callback invoked whenever a log I/O failure is recorded. */
  onError?: (error: NonNullable<DesktopLogSinkStatus['lastError']>) => void;
}

export interface DesktopLogSinkStatus {
  /** Sticky for this sink's lifetime: a later successful write does not hide earlier loss. */
  healthy: boolean;
  closed: boolean;
  pendingBytes: number;
  writtenRecords: number;
  droppedRecords: number;
  /** Safe diagnostic facts only; never raw filesystem errors (which contain user paths). */
  lastError?: { operation: string; code: string; at: string };
}

const DAY = 86_400_000;
// Separate from legacy desktop-YYYY-MM-DD.log files and all arbitrary directory contents.
const OWNED_NAME =
  /^desktop-(\d{4}-\d{2}-\d{2})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.log$/;

function limit(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1)
    throw new RangeError('Invalid desktop log retention limit');
  return result;
}

function failure(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

/**
 * Single-process Pino destination. Writes are serialized; flush/close resolve with health facts.
 * Only sanitized JSONL should be supplied. No retries, recursive logging, or background timers.
 * Configured directory aliases are resolved once; canonical ancestry and identity stay locked.
 * Controlled files must be regular, single-link files.
 */
export function createDesktopLogSink(options: DesktopLogSinkOptions) {
  if (!path.isAbsolute(options.directory))
    throw new TypeError('Desktop log directory must be absolute');
  const configuredDirectory = path.resolve(options.directory);
  if (configuredDirectory === path.parse(configuredDirectory).root)
    throw new TypeError('Desktop logs require a dedicated directory');
  let directory = configuredDirectory;
  const maxFileBytes = limit(options.maxFileBytes, 2 * 1024 * 1024);
  const maxTotalBytes = limit(options.maxTotalBytes, 20 * 1024 * 1024);
  const maxFiles = limit(options.maxFiles, 20);
  const maxAgeDays = limit(options.maxAgeDays, 7);
  const maxPendingBytes = limit(options.maxPendingBytes, 2 * 1024 * 1024);
  if (maxTotalBytes < maxFileBytes) throw new RangeError('Total log limit must cover one file');
  const now = options.now ?? (() => new Date());
  const state: DesktopLogSinkStatus = {
    healthy: true,
    closed: false,
    pendingBytes: 0,
    writtenRecords: 0,
    droppedRecords: 0,
  };
  let accepting = true;
  let tail = Promise.resolve();
  let closing: Promise<DesktopLogSinkStatus> | undefined;
  let identity: { dev: number; ino: number } | undefined;
  let active:
    | { handle: FileHandle; name: string; day: string; bytes: number; ino: number; dev: number }
    | undefined;

  const getStatus = (): DesktopLogSinkStatus => ({
    ...state,
    ...(state.lastError ? { lastError: { ...state.lastError } } : {}),
  });
  function report(operation: string, error: unknown, at: Date): void {
    const code = (error as { code?: unknown } | null)?.code;
    state.healthy = false;
    state.lastError = {
      operation,
      code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'LOG_IO_ERROR',
      at: at.toISOString(),
    };
    try {
      options.onError?.({ ...state.lastError });
    } catch {
      // Never allow observer callbacks to destabilize log writing.
    }
  }

  async function ensureDirectory(): Promise<void> {
    if (!identity) {
      // Resolve the nearest existing configured ancestor first (e.g. macOS /var or
      // an administrator-owned home junction). New descendants may not be links.
      let ancestor = configuredDirectory;
      const missing: string[] = [];
      while (true) {
        try {
          await lstat(ancestor);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOTDIR') throw failure('LOG_UNSAFE_DIRECTORY');
          if (code !== 'ENOENT') throw error;
          const parent = path.dirname(ancestor);
          if (parent === ancestor) throw error;
          missing.unshift(path.basename(ancestor));
          ancestor = parent;
        }
      }
      let canonical = await realpath(ancestor);
      const ancestorStat = await lstat(canonical);
      if (ancestorStat.isSymbolicLink() || !ancestorStat.isDirectory())
        throw failure('LOG_UNSAFE_DIRECTORY');
      for (const segment of missing) {
        canonical = path.join(canonical, segment);
        try {
          await mkdir(canonical, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        const stat = await lstat(canonical);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw failure('LOG_UNSAFE_DIRECTORY');
      }
      if (canonical === path.parse(canonical).root) throw failure('LOG_UNSAFE_DIRECTORY');
      directory = canonical;
    }
    const root = path.parse(directory).root;
    let current = root;
    for (const segment of directory.slice(root.length).split(path.sep)) {
      current = path.join(current, segment);
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw failure('LOG_UNSAFE_DIRECTORY');
    }
    const resolved = await realpath(configuredDirectory);
    const sameTarget = foldPathForDenyOrKey(resolved) === foldPathForDenyOrKey(directory);
    if (!sameTarget) throw failure('LOG_DIRECTORY_CHANGED');
    const stat = await lstat(directory);
    if (identity && (stat.dev !== identity.dev || stat.ino !== identity.ino))
      throw failure('LOG_DIRECTORY_CHANGED');
    identity ??= { dev: stat.dev, ino: stat.ino };
  }

  async function closeActive(): Promise<void> {
    const previous = active;
    active = undefined;
    if (previous) {
      try {
        await previous.handle.sync();
      } finally {
        await previous.handle.close();
      }
    }
  }

  async function prune(at: Date, incomingBytes = 0, incomingFiles = 0): Promise<void> {
    await ensureDirectory();
    const files: { name: string; bytes: number; time: number; day: string }[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const match = OWNED_NAME.exec(entry.name);
      if (!match || !entry.isFile()) continue;
      const stat = await lstat(path.join(directory, entry.name));
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
      files.push({ name: entry.name, bytes: stat.size, time: stat.mtimeMs, day: match[1] });
    }
    files.sort(
      (a, b) => a.day.localeCompare(b.day) || a.time - b.time || a.name.localeCompare(b.name),
    );
    let total = files.reduce((sum, file) => sum + file.bytes, incomingBytes);
    let count = files.length + incomingFiles;
    const cutoff = new Date(Date.parse(at.toISOString().slice(0, 10)) - (maxAgeDays - 1) * DAY)
      .toISOString()
      .slice(0, 10);
    for (const file of files) {
      if (file.name === active?.name) continue;
      if (file.day >= cutoff && count <= maxFiles && total <= maxTotalBytes) continue;
      // Recheck ancestors before unlink. unlink never traverses a file symlink; no recursive deletes.
      await ensureDirectory();
      const target = path.join(directory, file.name);
      const stat = await lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
      await unlink(target);
      total -= file.bytes;
      count--;
    }
    if (count > maxFiles || total > maxTotalBytes) throw failure('LOG_RETENTION_LIMIT');
  }

  async function persist(chunk: string, bytes: number, at: Date): Promise<void> {
    await ensureDirectory();
    const day = at.toISOString().slice(0, 10);
    if (active && (active.day !== day || active.bytes + bytes > maxFileBytes)) await closeActive();
    const creating = !active;
    if (!active) {
      // Reserve both bytes and a file slot before creating anything. If a viewer holds
      // an expired log, a failed unlink drops this record without leaving empty orphans.
      await prune(at, bytes, 1);
      const name = `desktop-${day}-${randomUUID()}.log`;
      const handle = await open(
        path.join(directory, name),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      const stat = await handle.stat();
      active = { handle, name, day, bytes: 0, ino: stat.ino, dev: stat.dev };
    }
    const stat = await lstat(path.join(directory, active.name));
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.ino !== active.ino ||
      stat.dev !== active.dev ||
      stat.size !== active.bytes
    ) {
      throw failure('LOG_UNSAFE_FILE');
    }
    if (!creating) await prune(at, bytes);
    const buffer = Buffer.from(chunk);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await active.handle.write(buffer, offset, buffer.length - offset);
      if (bytesWritten === 0) throw failure('LOG_ZERO_WRITE');
      offset += bytesWritten;
      active.bytes += bytesWritten;
    }
    state.writtenRecords++;
  }

  function write(chunk: string): void {
    const bytes = Buffer.byteLength(chunk);
    if (!bytes) return;
    const at = now();
    if (!accepting || bytes > maxFileBytes || state.pendingBytes + bytes > maxPendingBytes) {
      state.droppedRecords++;
      report(
        'write',
        failure(
          !accepting
            ? 'LOG_CLOSED'
            : bytes > maxFileBytes
              ? 'LOG_RECORD_TOO_LARGE'
              : 'LOG_QUEUE_FULL',
        ),
        at,
      );
      return;
    }
    state.pendingBytes += bytes;
    tail = tail.then(async () => {
      try {
        await persist(chunk, bytes, at);
      } catch (error) {
        state.droppedRecords++;
        report('write', error, at);
        try {
          await closeActive();
        } catch (closeError) {
          report('close', closeError, at);
        }
      } finally {
        state.pendingBytes -= bytes;
      }
    });
  }

  function flush(callback?: (error?: Error) => void): Promise<DesktopLogSinkStatus> {
    const work = tail.then(async () => {
      try {
        if (active) await active.handle.sync();
      } catch (error) {
        report('flush', error, now());
      }
    });
    tail = work;
    return work.then(() => {
      const result = getStatus();
      callback?.(result.lastError ? failure(result.lastError.code) : undefined);
      return result;
    });
  }

  function close(): Promise<DesktopLogSinkStatus> {
    if (closing) return closing;
    accepting = false;
    const work = tail.then(async () => {
      try {
        await closeActive();
      } catch (error) {
        report('close', error, now());
      }
      state.closed = true;
    });
    tail = work;
    closing = work.then(getStatus);
    return closing;
  }

  return { write, flush, close, getStatus };
}
