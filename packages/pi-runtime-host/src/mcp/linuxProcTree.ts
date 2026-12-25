import { constants as fsConstants } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export interface LinuxProcessIdentity {
  pid: number;
  parentPid: number;
  name: string;
  commandLine: string | null;
  creationIso: string;
}

export interface LinuxProcTreeDeps {
  readonly procRoot?: string;
  readonly clkTck?: number;
}

export interface ParsedLinuxProcStat {
  readonly pid: number;
  readonly comm: string;
  readonly parentPid: number;
  readonly startTicks: bigint;
}

const DEFAULT_PROC_ROOT = '/proc';
/** Standard Linux USER_HZ (CLK_TCK) across x86_64/arm64 kernels. */
const DEFAULT_LINUX_CLK_TCK = 100;
const PID_DIR_RE = /^[1-9]\d*$/;
const PROC_READ_BATCH_SIZE = 64;

let cachedDefaultBootTimeSec: number | undefined;

export function resetLinuxProcBootTimeCacheForTest(): void {
  cachedDefaultBootTimeSec = undefined;
}

/** Parses `btime <unix_seconds>` from `/proc/stat`. */
export function parseLinuxProcBootTime(statText: string): number | undefined {
  const match = /^btime\s+(\d+)\s*$/m.exec(statText);
  if (!match) return undefined;
  const sec = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(sec) && sec > 0 ? sec : undefined;
}

/**
 * Parses `/proc/<pid>/stat` safely even when `comm` contains spaces, parentheses, or newlines.
 * Extracts field 1 (`pid`), field 2 (`comm`), field 4 (`ppid`), and field 22 (`starttime` jiffies).
 */
export function parseLinuxProcStat(statText: string): ParsedLinuxProcStat | undefined {
  const openParen = statText.indexOf('(');
  const closeParen = statText.lastIndexOf(')');
  if (openParen <= 0 || closeParen <= openParen) return undefined;

  const pid = Number.parseInt(statText.slice(0, openParen).trim(), 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;

  const comm = statText.slice(openParen + 1, closeParen);
  const tailFields = statText
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  // Field 3 (state) = tailFields[0]; Field 4 (ppid) = tailFields[1]; Field 22 (starttime) = tailFields[19].
  if (tailFields.length < 20) return undefined;

  const parentPid = Number.parseInt(tailFields[1]!, 10);
  if (!Number.isSafeInteger(parentPid) || parentPid < 0) return undefined;

  const rawStartTicks = tailFields[19]!;
  if (!/^\d+$/.test(rawStartTicks)) return undefined;
  const startTicks = BigInt(rawStartTicks);
  return { pid, comm, parentPid, startTicks };
}

/**
 * Parses NUL-delimited `/proc/<pid>/cmdline` with zero 80-column truncation.
 */
export function parseLinuxProcCmdline(raw: Buffer | string): {
  commandLine: string | null;
  executableName: string;
} {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  if (!text) return { commandLine: null, executableName: '' };
  const parts = text.split('\0');
  while (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
  }
  const nonEmpty = parts.filter((part) => part.length > 0);
  if (nonEmpty.length === 0) return { commandLine: null, executableName: '' };
  const first = nonEmpty[0]!;
  return {
    commandLine: nonEmpty.join(' '),
    executableName: path.posix.basename(first.replace(/\\/g, '/')),
  };
}

/**
 * Computes a deterministic process creation ISO timestamp from `/proc/stat` `btime`
 * and `/proc/<pid>/stat` field 22 (`starttime` jiffies) for PID-reuse detection.
 */
export function computeLinuxCreationIso(
  btimeSec: number | undefined,
  startTicks: bigint,
  clkTck = DEFAULT_LINUX_CLK_TCK,
): string {
  const effectiveHz = Number.isSafeInteger(clkTck) && clkTck > 0 ? clkTck : DEFAULT_LINUX_CLK_TCK;
  if (btimeSec !== undefined && Number.isSafeInteger(btimeSec) && btimeSec > 0) {
    const startOffsetMs = Number((startTicks * 1000n) / BigInt(effectiveHz));
    const epochMs = btimeSec * 1000 + startOffsetMs;
    if (Number.isFinite(epochMs)) {
      return new Date(epochMs).toISOString();
    }
  }
  return `linux-ticks:${startTicks.toString()}`;
}

async function readBootTimeSec(procRoot: string): Promise<number | undefined> {
  if (procRoot === DEFAULT_PROC_ROOT && cachedDefaultBootTimeSec !== undefined) {
    return cachedDefaultBootTimeSec;
  }
  try {
    const statText = await readFile(path.join(procRoot, 'stat'), 'utf8');
    const parsed = parseLinuxProcBootTime(statText);
    if (procRoot === DEFAULT_PROC_ROOT && parsed !== undefined) {
      cachedDefaultBootTimeSec = parsed;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

async function readSinglePid(
  procRoot: string,
  pid: number,
  btimeSec: number | undefined,
  clkTck: number,
): Promise<LinuxProcessIdentity | undefined> {
  const pidDir = path.join(procRoot, String(pid));
  let statText: string;
  try {
    statText = await readFile(path.join(pidDir, 'stat'), 'utf8');
  } catch {
    return undefined;
  }
  const parsedStat = parseLinuxProcStat(statText);
  if (!parsedStat) return undefined;

  let rawCmdline: Buffer | undefined;
  try {
    rawCmdline = await readFile(path.join(pidDir, 'cmdline'));
  } catch {
    rawCmdline = undefined;
  }
  const { commandLine, executableName } = rawCmdline
    ? parseLinuxProcCmdline(rawCmdline)
    : { commandLine: null, executableName: '' };

  return {
    pid: parsedStat.pid,
    parentPid: parsedStat.parentPid,
    name: executableName || parsedStat.comm,
    commandLine,
    creationIso: computeLinuxCreationIso(btimeSec, parsedStat.startTicks, clkTck),
  };
}

/** O(1) procfs availability probe (checks `/proc/self/stat` or `/proc/stat`, never scans `/proc`). */
export async function isLinuxProcfsAvailable(deps: LinuxProcTreeDeps = {}): Promise<boolean> {
  const procRoot = deps.procRoot ?? DEFAULT_PROC_ROOT;
  for (const probe of [path.join(procRoot, 'self', 'stat'), path.join(procRoot, 'stat')]) {
    try {
      await access(probe, fsConstants.R_OK);
      return true;
    } catch {
      // Try next procfs sentinel.
    }
  }
  return false;
}

/** O(1) single-PID identity read directly from `/proc/<pid>/{stat,cmdline}` without spawning `ps`. */
export async function readLinuxProcessIdentity(
  pid: number,
  deps: LinuxProcTreeDeps = {},
): Promise<LinuxProcessIdentity | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const procRoot = deps.procRoot ?? DEFAULT_PROC_ROOT;
  const clkTck = deps.clkTck ?? DEFAULT_LINUX_CLK_TCK;
  const btimeSec = await readBootTimeSec(procRoot);
  return readSinglePid(procRoot, pid, btimeSec, clkTck);
}

/**
 * Full process table snapshot via Linux procfs (`/proc/<pid>/{stat,cmdline}` + `/proc/stat`).
 * Returns `null` only if `procRoot` itself cannot be enumerated (so callers may optionally fall back).
 */
export async function snapshotLinuxProcesses(
  deps: LinuxProcTreeDeps = {},
): Promise<LinuxProcessIdentity[] | null> {
  const procRoot = deps.procRoot ?? DEFAULT_PROC_ROOT;
  const clkTck = deps.clkTck ?? DEFAULT_LINUX_CLK_TCK;

  let names: string[];
  try {
    names = await readdir(procRoot);
  } catch {
    return null;
  }

  const pids: number[] = [];
  for (const name of names) {
    if (!PID_DIR_RE.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
  }

  const btimeSec = await readBootTimeSec(procRoot);
  const out: LinuxProcessIdentity[] = [];
  for (let i = 0; i < pids.length; i += PROC_READ_BATCH_SIZE) {
    const batch = pids.slice(i, i + PROC_READ_BATCH_SIZE);
    const settled = await Promise.all(
      batch.map((pid) => readSinglePid(procRoot, pid, btimeSec, clkTck)),
    );
    for (const item of settled) {
      if (item !== undefined) out.push(item);
    }
  }
  return out;
}
