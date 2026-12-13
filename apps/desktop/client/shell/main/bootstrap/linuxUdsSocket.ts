import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync, type Stats } from 'node:fs';
import path from 'node:path';

/** Linux `sockaddr_un.sun_path` is 108 bytes including trailing NUL; keep a safe margin. */
export const LINUX_UDS_MAX_PATH_BYTES = 104;
const BRIDGE_SOCKET_PREFIX = 'b-';
const BRIDGE_SOCKET_SUFFIX = '.sock';
const BRIDGE_SOCKET_NAME_RE = /^b-[0-9a-f]{12}\.sock$/;

export interface LinuxUdsSocketOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly uid?: number;
  readonly tmpRoot?: string;
}

function resolveCurrentUid(opts?: LinuxUdsSocketOptions): number {
  if (typeof opts?.uid === 'number' && Number.isSafeInteger(opts.uid) && opts.uid >= 0) {
    return opts.uid;
  }
  if (typeof process.getuid === 'function') {
    return process.getuid();
  }
  return 0;
}

function joinSocketPath(dir: string, ...segments: string[]): string {
  return dir.startsWith('/') ? path.posix.join(dir, ...segments) : path.join(dir, ...segments);
}

function verifyOwnedPrivateDir(dirPath: string, expectedUid: number, checkUid: boolean): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(dirPath);
  } catch {
    return false;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (checkUid && stat.uid !== expectedUid) return false;
  if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o700) {
    try {
      chmodSync(dirPath, 0o700);
    } catch {
      return false;
    }
  }
  return true;
}

function ensureOwnedPrivateDir(dirPath: string, expectedUid: number, checkUid: boolean): boolean {
  try {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  return verifyOwnedPrivateDir(dirPath, expectedUid, checkUid);
}

function shortBridgeSocketFilename(pipeId: string): string {
  const hex12 = createHash('sha256').update(pipeId, 'utf8').digest('hex').slice(0, 12);
  return `${BRIDGE_SOCKET_PREFIX}${hex12}${BRIDGE_SOCKET_SUFFIX}`;
}

function fitsLinuxSunPath(dirPath: string): boolean {
  const sample = joinSocketPath(
    dirPath,
    `${BRIDGE_SOCKET_PREFIX}${'0'.repeat(12)}${BRIDGE_SOCKET_SUFFIX}`,
  );
  return Buffer.byteLength(sample, 'utf8') <= LINUX_UDS_MAX_PATH_BYTES;
}

function shouldCheckPosixUid(opts?: LinuxUdsSocketOptions): boolean {
  return (
    process.platform !== 'win32' &&
    (typeof opts?.uid === 'number' || typeof process.getuid === 'function')
  );
}

/**
 * Resolves and prepares a private `0o700` user-owned directory for Linux Unix domain sockets.
 * Prefers `$XDG_RUNTIME_DIR/closure` (when safe and short enough for `sun_path <= 104B`),
 * falling back to `/tmp/cl-<uid>`. Refuses symlinks and foreign-owned directories fail-closed.
 */
export function resolveLinuxUdsSocketDir(opts?: LinuxUdsSocketOptions): string {
  const env = opts?.env ?? process.env;
  const uid = resolveCurrentUid(opts);
  const checkUid = shouldCheckPosixUid(opts);

  const rawRuntimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (rawRuntimeDir && path.isAbsolute(rawRuntimeDir) && !/[\0\r\n]/.test(rawRuntimeDir)) {
    try {
      const parentStat = lstatSync(rawRuntimeDir);
      if (
        parentStat.isDirectory() &&
        !parentStat.isSymbolicLink() &&
        (!checkUid || parentStat.uid === uid)
      ) {
        const candidate = joinSocketPath(rawRuntimeDir, 'closure');
        if (fitsLinuxSunPath(candidate) && ensureOwnedPrivateDir(candidate, uid, checkUid)) {
          return candidate;
        }
      }
    } catch {
      // Fall through to `/tmp/cl-<uid>`.
    }
  }

  const tmpRoot = opts?.tmpRoot ?? '/tmp';
  const fallback = joinSocketPath(tmpRoot, `cl-${uid}`);
  if (!fitsLinuxSunPath(fallback)) {
    throw new Error(`linux-uds-socket-path-too-long:${fallback}`);
  }
  if (!ensureOwnedPrivateDir(fallback, uid, checkUid)) {
    throw new Error(`linux-uds-socket-dir-unsafe:${fallback}`);
  }
  return fallback;
}

/**
 * Derives a short, deterministic, user-private Linux UDS path (`b-<12hex>.sock`) guaranteed
 * to fit well under Linux's 108-byte `sun_path` ceiling without leaking raw tokens.
 */
export function buildLinuxBridgeSocketPath(pipeId: string, opts?: LinuxUdsSocketOptions): string {
  const dir = resolveLinuxUdsSocketDir(opts);
  return joinSocketPath(dir, shortBridgeSocketFilename(pipeId));
}

/** Restricts a newly bound Linux UDS socket file to owner read/write (`0o600`). */
export function secureLinuxUdsSocketFile(socketPath: string): void {
  if (!socketPath) return;
  try {
    const stat = lstatSync(socketPath);
    if (stat.isSymbolicLink()) return;
    if (process.platform !== 'win32') {
      chmodSync(socketPath, 0o600);
    }
  } catch {
    // Best-effort: socket may already be closed or not yet materialized.
  }
}

/** Safely removes an owned bridge `.sock` file inside the validated Linux UDS directory. */
export function cleanupLinuxUdsSocketFile(
  socketPath: string,
  opts?: LinuxUdsSocketOptions,
): boolean {
  if (!socketPath) return false;
  const base = path.posix.basename(socketPath.replace(/\\/g, '/'));
  if (!BRIDGE_SOCKET_NAME_RE.test(base)) return false;

  const uid = resolveCurrentUid(opts);
  const checkUid = shouldCheckPosixUid(opts);
  if (!verifyOwnedPrivateDir(path.dirname(socketPath), uid, checkUid)) return false;
  try {
    const stat = lstatSync(socketPath);
    if (stat.isSymbolicLink() || stat.isDirectory()) return false;
    if (process.platform !== 'win32' && !stat.isSocket()) return false;
    if (checkUid && stat.uid !== uid) return false;
    unlinkSync(socketPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sweeps stale `b-<12hex>.sock` files owned by the current user inside the Linux UDS directory.
 */
export function sweepStaleLinuxUdsSockets(
  opts?: LinuxUdsSocketOptions & {
    readonly activeSocketPaths?: ReadonlySet<string>;
    readonly maxAgeMs?: number;
    readonly nowMs?: number;
  },
): string[] {
  let dir: string;
  try {
    dir = resolveLinuxUdsSocketDir(opts);
  } catch {
    return [];
  }
  const uid = resolveCurrentUid(opts);
  const checkUid = shouldCheckPosixUid(opts);
  const active = opts?.activeSocketPaths;
  const maxAgeMs = opts?.maxAgeMs ?? 0;
  const nowMs = opts?.nowMs ?? Date.now();
  const removed: string[] = [];

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  for (const name of entries) {
    if (!BRIDGE_SOCKET_NAME_RE.test(name)) continue;
    const fullPath = joinSocketPath(dir, name);
    if (active?.has(fullPath)) continue;
    try {
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink() || stat.isDirectory()) continue;
      if (process.platform !== 'win32' && !stat.isSocket()) continue;
      if (checkUid && stat.uid !== uid) continue;
      if (maxAgeMs > 0 && nowMs - stat.mtimeMs < maxAgeMs) continue;
      unlinkSync(fullPath);
      removed.push(fullPath);
    } catch {
      // Ignore raced socket removals.
    }
  }
  return removed;
}
