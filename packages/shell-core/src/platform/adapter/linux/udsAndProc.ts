/**
 * Linux `/proc` procfs zero-truncation process inspection & snapshots,
 * and `$XDG_RUNTIME_DIR/closure` (or `/tmp/cl-<uid>`) Unix domain socket management
 * (`sun_path <= 104B`, `0o700` dir, `0o600` socket) — ZERO Electron imports.
 */

import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync, type Stats } from 'node:fs';
import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import type { InspectProcessIdentityOptions, LiveProcessIdentity, ProcessIdentity } from '../types';

/** Linux `sockaddr_un.sun_path` is 108 bytes including trailing NUL; keep a safe margin. */
export const LINUX_UDS_MAX_PATH_BYTES = 104;
const BRIDGE_SOCKET_PREFIX = 'b-';
const BRIDGE_SOCKET_SUFFIX = '.sock';
const BRIDGE_SOCKET_NAME_RE = /^b-[0-9a-f]{12}\.sock$/;

const DEFAULT_PROC_ROOT = '/proc';
const DEFAULT_LINUX_CLK_TCK = 100;
const PID_DIR_RE = /^[1-9]\d*$/;
const PROC_READ_BATCH_SIZE = 64;

let cachedBootTimeSec: number | undefined;

export interface LinuxProcAndUdsDeps {
  readonly procRoot?: string;
  readonly clkTck?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly uid?: number;
  readonly tmpRoot?: string;
  readonly readFileFn?: (p: string, enc: 'utf8') => Promise<string>;
  readonly readlinkFn?: (p: string) => Promise<string>;
}

export interface ParsedLinuxProcStat {
  readonly pid: number;
  readonly comm: string;
  readonly parentPid: number;
  readonly startTicks: bigint;
}

export function parseLinuxProcBootTime(statText: string): number | undefined {
  const m = /^btime\s+(\d+)\s*$/m.exec(statText);
  if (!m) return undefined;
  const sec = Number.parseInt(m[1]!, 10);
  return Number.isSafeInteger(sec) && sec > 0 ? sec : undefined;
}

export function parseLinuxProcStat(statText: string): ParsedLinuxProcStat | undefined {
  const openParen = statText.indexOf('(');
  const closeParen = statText.lastIndexOf(')');
  if (openParen <= 0 || closeParen <= openParen) return undefined;
  const pid = Number.parseInt(statText.slice(0, openParen).trim(), 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const comm = statText.slice(openParen + 1, closeParen);
  const tail = statText
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  if (tail.length < 20) return undefined;
  const parentPid = Number.parseInt(tail[1]!, 10);
  if (!Number.isSafeInteger(parentPid) || parentPid < 0) return undefined;
  if (!/^\d+$/.test(tail[19]!)) return undefined;
  return { pid, comm, parentPid, startTicks: BigInt(tail[19]!) };
}

export function parseLinuxProcCmdline(raw: Buffer | string): {
  commandLine: string | null;
  executableName: string;
} {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  if (!text) return { commandLine: null, executableName: '' };
  const parts = text.split('\0').filter((p) => p.length > 0);
  if (parts.length === 0) return { commandLine: null, executableName: '' };
  return {
    commandLine: parts.join(' '),
    executableName: path.posix.basename(parts[0]!.replace(/\\/g, '/')),
  };
}

export function computeLinuxCreationIso(
  btimeSec: number | undefined,
  startTicks: bigint,
  clkTck = DEFAULT_LINUX_CLK_TCK,
): string {
  const hz = Number.isSafeInteger(clkTck) && clkTck > 0 ? clkTck : DEFAULT_LINUX_CLK_TCK;
  if (btimeSec !== undefined && Number.isSafeInteger(btimeSec) && btimeSec > 0) {
    const epochMs = btimeSec * 1000 + Number((startTicks * 1000n) / BigInt(hz));
    if (Number.isFinite(epochMs)) return new Date(epochMs).toISOString();
  }
  return `linux-ticks:${startTicks.toString()}`;
}

async function readBootTimeSec(procRoot: string): Promise<number | undefined> {
  if (procRoot === DEFAULT_PROC_ROOT && cachedBootTimeSec !== undefined) return cachedBootTimeSec;
  try {
    const parsed = parseLinuxProcBootTime(await readFile(path.join(procRoot, 'stat'), 'utf8'));
    if (procRoot === DEFAULT_PROC_ROOT && parsed !== undefined) cachedBootTimeSec = parsed;
    return parsed;
  } catch {
    return undefined;
  }
}

async function readSingleProcPid(
  procRoot: string,
  pid: number,
  btimeSec: number | undefined,
  clkTck: number,
): Promise<ProcessIdentity | undefined> {
  const pidDir = path.join(procRoot, String(pid));
  let statText: string;
  try {
    statText = await readFile(path.join(pidDir, 'stat'), 'utf8');
  } catch {
    return undefined;
  }
  const parsed = parseLinuxProcStat(statText);
  if (!parsed) return undefined;
  let cmdlineBuf: Buffer | undefined;
  try {
    cmdlineBuf = await readFile(path.join(pidDir, 'cmdline'));
  } catch {
    cmdlineBuf = undefined;
  }
  const { commandLine, executableName } = cmdlineBuf
    ? parseLinuxProcCmdline(cmdlineBuf)
    : { commandLine: null, executableName: '' };
  return {
    pid: parsed.pid,
    parentPid: parsed.parentPid,
    name: executableName || parsed.comm,
    commandLine,
    creationIso: computeLinuxCreationIso(btimeSec, parsed.startTicks, clkTck),
  };
}

export async function snapshotLinuxProcesses(
  deps: LinuxProcAndUdsDeps = {},
): Promise<readonly ProcessIdentity[] | null> {
  const procRoot = deps.procRoot ?? DEFAULT_PROC_ROOT;
  const clkTck = deps.clkTck ?? DEFAULT_LINUX_CLK_TCK;
  let names: string[];
  try {
    names = await readdir(procRoot);
  } catch {
    return null;
  }
  const pids = names
    .filter((n) => PID_DIR_RE.test(n))
    .map((n) => Number.parseInt(n, 10))
    .filter((p) => Number.isSafeInteger(p) && p > 0);
  const btimeSec = await readBootTimeSec(procRoot);
  const out: ProcessIdentity[] = [];
  for (let i = 0; i < pids.length; i += PROC_READ_BATCH_SIZE) {
    const batch = await Promise.all(
      pids
        .slice(i, i + PROC_READ_BATCH_SIZE)
        .map((pid) => readSingleProcPid(procRoot, pid, btimeSec, clkTck)),
    );
    for (const item of batch) {
      if (item !== undefined) out.push(item);
    }
  }
  return out;
}

export async function inspectLinuxProcessIdentity(
  pid: number,
  opts: InspectProcessIdentityOptions = {},
  deps: LinuxProcAndUdsDeps = {},
): Promise<LiveProcessIdentity | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || opts.signal?.aborted) return null;
  const procRoot = deps.procRoot ?? DEFAULT_PROC_ROOT;
  const readFileFn = deps.readFileFn ?? ((p: string, enc: 'utf8') => readFile(p, enc));
  const readlinkFn = deps.readlinkFn ?? ((p: string) => readlink(p));
  try {
    const [statText, exePath] = await Promise.all([
      readFileFn(path.posix.join(procRoot, String(pid), 'stat'), 'utf8'),
      readlinkFn(path.posix.join(procRoot, String(pid), 'exe')),
    ]);
    const parsed = parseLinuxProcStat(statText);
    const trimmedExe = exePath.trim();
    if (!parsed || !trimmedExe) return null;
    return {
      pid,
      executablePath: trimmedExe,
      createTime: parsed.startTicks.toString(),
    };
  } catch {
    return null;
  }
}

// ── Linux UDS Socket Helpers ──

function resolveCurrentUid(deps?: LinuxProcAndUdsDeps): number {
  if (typeof deps?.uid === 'number' && Number.isSafeInteger(deps.uid) && deps.uid >= 0) {
    return deps.uid;
  }
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

function shouldCheckPosixUid(deps?: LinuxProcAndUdsDeps): boolean {
  return (
    process.platform !== 'win32' &&
    (typeof deps?.uid === 'number' || typeof process.getuid === 'function')
  );
}

function joinSocketPath(dir: string, ...segments: string[]): string {
  return dir.startsWith('/') ? path.posix.join(dir, ...segments) : path.join(dir, ...segments);
}

function fitsLinuxSunPath(dirPath: string): boolean {
  const sample = joinSocketPath(
    dirPath,
    `${BRIDGE_SOCKET_PREFIX}${'0'.repeat(12)}${BRIDGE_SOCKET_SUFFIX}`,
  );
  return Buffer.byteLength(sample, 'utf8') <= LINUX_UDS_MAX_PATH_BYTES;
}

function verifyOwnedPrivateDir(dirPath: string, expectedUid: number, checkUid: boolean): boolean {
  let st: Stats;
  try {
    // sync-fs-allow: synchronous UDS directory ownership/mode verification required by HostFilesystemPort
    st = lstatSync(dirPath);
  } catch {
    return false;
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  if (checkUid && st.uid !== expectedUid) return false;
  if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
    try {
      // sync-fs-allow: synchronous UDS directory chmod 0o700 required by HostFilesystemPort
      chmodSync(dirPath, 0o700);
    } catch {
      return false;
    }
  }
  return true;
}

function ensureOwnedPrivateDir(dirPath: string, expectedUid: number, checkUid: boolean): boolean {
  try {
    // sync-fs-allow: synchronous UDS directory creation required by HostFilesystemPort
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  return verifyOwnedPrivateDir(dirPath, expectedUid, checkUid);
}

export function resolveLinuxUdsSocketDir(deps: LinuxProcAndUdsDeps = {}): string {
  const env = deps.env ?? process.env;
  const uid = resolveCurrentUid(deps);
  const checkUid = shouldCheckPosixUid(deps);

  const rawRuntimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (rawRuntimeDir && path.isAbsolute(rawRuntimeDir) && !/[\0\r\n]/.test(rawRuntimeDir)) {
    try {
      // sync-fs-allow: synchronous XDG_RUNTIME_DIR lstat check required by buildBridgeSocketPath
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
      // Fall through to tmpRoot.
    }
  }

  const tmpRoot = deps.tmpRoot ?? '/tmp';
  const fallback = joinSocketPath(tmpRoot, `cl-${uid}`);
  if (!fitsLinuxSunPath(fallback)) {
    throw new Error(`linux-uds-socket-path-too-long:${fallback}`);
  }
  if (!ensureOwnedPrivateDir(fallback, uid, checkUid)) {
    throw new Error(`linux-uds-socket-dir-unsafe:${fallback}`);
  }
  return fallback;
}

export function buildLinuxBridgeSocketPath(pipeId: string, deps: LinuxProcAndUdsDeps = {}): string {
  const dir = resolveLinuxUdsSocketDir(deps);
  const hex12 = createHash('sha256').update(pipeId, 'utf8').digest('hex').slice(0, 12);
  return joinSocketPath(dir, `${BRIDGE_SOCKET_PREFIX}${hex12}${BRIDGE_SOCKET_SUFFIX}`);
}

export function secureLinuxUdsSocketFile(socketPath: string): void {
  if (!socketPath) return;
  try {
    // sync-fs-allow: synchronous UDS socket chmod 0o600 required by HostFilesystemPort
    const st = lstatSync(socketPath);
    if (!st.isSymbolicLink() && process.platform !== 'win32') {
      // sync-fs-allow: synchronous UDS socket chmod 0o600 required by HostFilesystemPort
      chmodSync(socketPath, 0o600);
    }
  } catch {
    // Best-effort.
  }
}

export function cleanupLinuxUdsSocketFile(
  socketPath: string,
  deps: LinuxProcAndUdsDeps = {},
): boolean {
  if (!socketPath) return false;
  const base = path.posix.basename(socketPath.replace(/\\/g, '/'));
  if (!BRIDGE_SOCKET_NAME_RE.test(base)) return false;
  const uid = resolveCurrentUid(deps);
  const checkUid = shouldCheckPosixUid(deps);
  if (!verifyOwnedPrivateDir(path.dirname(socketPath), uid, checkUid)) return false;
  try {
    // sync-fs-allow: synchronous UDS socket unlink required by HostFilesystemPort
    const st = lstatSync(socketPath);
    if (st.isSymbolicLink() || st.isDirectory()) return false;
    if (process.platform !== 'win32' && !st.isSocket()) return false;
    if (checkUid && st.uid !== uid) return false;
    // sync-fs-allow: synchronous UDS socket unlink required by HostFilesystemPort
    unlinkSync(socketPath);
    return true;
  } catch {
    return false;
  }
}

export function sweepStaleLinuxUdsSockets(
  active?: ReadonlySet<string>,
  deps: LinuxProcAndUdsDeps = {},
): string[] {
  let dir: string;
  try {
    dir = resolveLinuxUdsSocketDir(deps);
  } catch {
    return [];
  }
  const uid = resolveCurrentUid(deps);
  const checkUid = shouldCheckPosixUid(deps);
  const removed: string[] = [];
  let entries: string[];
  try {
    // sync-fs-allow: synchronous stale UDS socket sweep required by HostFilesystemPort
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!BRIDGE_SOCKET_NAME_RE.test(name)) continue;
    const fullPath = joinSocketPath(dir, name);
    if (active?.has(fullPath)) continue;
    try {
      // sync-fs-allow: synchronous stale UDS socket sweep required by HostFilesystemPort
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || st.isDirectory()) continue;
      if (process.platform !== 'win32' && !st.isSocket()) continue;
      if (checkUid && st.uid !== uid) continue;
      // sync-fs-allow: synchronous stale UDS socket sweep required by HostFilesystemPort
      unlinkSync(fullPath);
      removed.push(fullPath);
    } catch {
      // Ignore raced removals.
    }
  }
  return removed;
}
