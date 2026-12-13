// ── MR-2 M2_BINDING：owned 进程树观测/回收（Win CIM+taskkill / Linux procfs / macOS ps）──
// 只清 owned 进程树（根与全部后代必须含 marker）；PID 复用防御 = PID + creationIso + commandline。
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import {
  isLinuxProcfsAvailable,
  readLinuxProcessIdentity,
  snapshotLinuxProcesses,
  type LinuxProcTreeDeps,
} from './linuxProcTree';

const defaultExecFileAsync = promisify(execFile);

export interface ProcTreeDeps {
  platform?: NodeJS.Platform;
  execFileAsync?: (
    file: string,
    args: readonly string[],
    options?: { maxBuffer?: number; timeout?: number; env?: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string; stderr: string }>;
  kill?: (pid: number, signal?: NodeJS.Signals | number) => boolean;
  posixTermWaitMs?: number;
  posixTermPollMs?: number;
  posixKillWaitMs?: number;
  linuxProcDeps?: LinuxProcTreeDeps;
}

let depsOverrideForTest: ProcTreeDeps | null = null;

export function _setProcTreeDepsForTest(override: ProcTreeDeps | null): void {
  depsOverrideForTest = override;
}

function currentDeps() {
  return {
    platform: depsOverrideForTest?.platform ?? process.platform,
    execFileAsync: depsOverrideForTest?.execFileAsync ?? defaultExecFileAsync,
    kill:
      depsOverrideForTest?.kill ??
      ((pid: number, signal?: NodeJS.Signals | number) => process.kill(pid, signal)),
    posixTermWaitMs: depsOverrideForTest?.posixTermWaitMs ?? 600,
    posixTermPollMs: depsOverrideForTest?.posixTermPollMs ?? 100,
    posixKillWaitMs: depsOverrideForTest?.posixKillWaitMs ?? 200,
    linuxProcDeps: depsOverrideForTest?.linuxProcDeps,
    hasExecOverride: depsOverrideForTest?.execFileAsync !== undefined,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ProcessIdentity {
  pid: number;
  parentPid: number;
  name: string;
  commandLine: string | null;
  creationIso: string;
}

const POSIX_PS_LINE_RE =
  /^\s*(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

/** 解析 POSIX `ps -axww -o pid= -o ppid= -o lstart= -o args=` 或 `comm=` 输出。 */
export function parsePosixPsOutput(stdout: string): ProcessIdentity[] {
  const out: ProcessIdentity[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const match = POSIX_PS_LINE_RE.exec(rawLine);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const parentPid = Number.parseInt(match[2]!, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parentPid) || parentPid < 0)
      continue;
    const lstartNormalized = match[3]!.trim().replace(/\s+/g, ' ');
    const parsedTime = Date.parse(lstartNormalized);
    const creationIso = Number.isFinite(parsedTime)
      ? new Date(parsedTime).toISOString()
      : lstartNormalized;
    const rawCommand = match[4]!.trim();
    const commandLine = rawCommand.length > 0 ? rawCommand : null;
    const firstToken = commandLine ? (commandLine.split(/\s+/)[0] ?? '') : '';
    const name = firstToken ? basename(firstToken) : '';
    out.push({ pid, parentPid, name, commandLine, creationIso });
  }
  return out;
}

async function snapshotPosixProcesses(
  deps: ReturnType<typeof currentDeps>,
): Promise<ProcessIdentity[]> {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  const opts = { maxBuffer: 32 * 1024 * 1024, timeout: 15_000, env };
  // Use separate `-o` flags plus `-ww` so macOS BSD `ps` outputs all 4 columns without
  // collapsing into a single header or truncating commandLine markers at 80 columns;
  // GNU procps on Linux accepts the exact same flags. Fall back to `comm=` if `args=` fails.
  const argSets: readonly (readonly string[])[] = [
    ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'args='],
    ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='],
  ];
  for (const psArgs of argSets) {
    try {
      const { stdout } = await deps.execFileAsync('ps', psArgs, opts);
      return parsePosixPsOutput(stdout);
    } catch {
      // Try next format or degrade safely without blocking stdio MCP connection.
    }
  }
  return [];
}

/** 一次进程快照（Windows CIM；Linux 直读 `/proc` 零截断；macOS/其他 POSIX `ps -axww -o`）。 */
export async function snapshotProcesses(): Promise<ProcessIdentity[]> {
  const deps = currentDeps();
  if (deps.platform === 'linux' && (deps.linuxProcDeps !== undefined || !deps.hasExecOverride)) {
    const linuxSnapshot = await snapshotLinuxProcesses(deps.linuxProcDeps);
    if (linuxSnapshot !== null) return linuxSnapshot;
  }
  if (deps.platform !== 'win32') {
    return snapshotPosixProcesses(deps);
  }
  const script = [
    'Get-CimInstance Win32_Process |',
    'Select-Object ProcessId, ParentProcessId, Name, CommandLine,',
    "@{n='CreationIso';e={$_.CreationDate.ToString('o')}} |",
    'ConvertTo-Json -Compress',
  ].join(' ');
  const { stdout } = await deps.execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
  );
  const parsed = JSON.parse(stdout.trim() || '[]') as unknown;
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.flatMap((entry): ProcessIdentity[] => {
    const e = entry as {
      ProcessId?: unknown;
      ParentProcessId?: unknown;
      Name?: unknown;
      CommandLine?: unknown;
      CreationIso?: unknown;
    };
    if (typeof e.ProcessId !== 'number' || typeof e.ParentProcessId !== 'number') return [];
    return [
      {
        pid: e.ProcessId,
        parentPid: e.ParentProcessId,
        name: typeof e.Name === 'string' ? e.Name : '',
        commandLine: typeof e.CommandLine === 'string' ? e.CommandLine : null,
        creationIso: typeof e.CreationIso === 'string' ? e.CreationIso : '',
      },
    ];
  });
}

/** 快照内递归找后代（root 自身不含）。 */
export function findDescendants(all: ProcessIdentity[], rootPid: number): ProcessIdentity[] {
  const byParent = new Map<number, ProcessIdentity[]>();
  for (const proc of all) {
    const bucket = byParent.get(proc.parentPid);
    if (bucket) bucket.push(proc);
    else byParent.set(proc.parentPid, [proc]);
  }
  const out: ProcessIdentity[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const child of byParent.get(current) ?? []) {
      if (seen.has(child.pid)) continue; // 环防御（快照竞态可能短暂成环）
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/** 单进程身份（不存在 = undefined）。 */
export async function getProcessIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  const deps = currentDeps();
  if (deps.platform === 'linux' && (deps.linuxProcDeps !== undefined || !deps.hasExecOverride)) {
    const direct = await readLinuxProcessIdentity(pid, deps.linuxProcDeps);
    if (direct !== undefined) return direct;
    if (await isLinuxProcfsAvailable(deps.linuxProcDeps)) return undefined;
    return (await snapshotPosixProcesses(deps)).find((p) => p.pid === pid);
  }
  const all = await snapshotProcesses();
  return all.find((p) => p.pid === pid);
}

export interface IdentityExpectation {
  /** 期望的创建时间（ISO）——PID 复用检测。 */
  creationIso?: string;
  /** commandline 必须包含的 marker。 */
  commandLineMarker?: string;
}

/**
 * PID 仍存活且身份匹配（同创建时间 + marker）。PID 不存在 / 创建时间漂移 /
 * marker 不匹配都返回 false（= 不是我们的进程，不能按 owned 处置）。
 */
export async function isPidAliveWithIdentity(
  pid: number,
  expected: IdentityExpectation,
): Promise<{ alive: boolean; reason?: string; identity?: ProcessIdentity }> {
  const identity = await getProcessIdentity(pid);
  if (identity === undefined) return { alive: false, reason: 'pid-not-found' };
  if (expected.creationIso !== undefined && identity.creationIso !== expected.creationIso) {
    return { alive: false, reason: 'pid-recycled-creation-time-mismatch', identity };
  }
  if (
    expected.commandLineMarker !== undefined &&
    (identity.commandLine ?? '').indexOf(expected.commandLineMarker) === -1
  ) {
    return { alive: false, reason: 'commandline-marker-mismatch', identity };
  }
  return { alive: true, identity };
}

/**
 * Windows 隐藏窗口证据：MainWindowHandle === 0。进程已退/不可得/非 Windows = undefined
 * （不是 false——「拿不到」和「有窗口」是两回事）。
 */
export async function isWindowHidden(pid: number): Promise<boolean | undefined> {
  const deps = currentDeps();
  if (deps.platform !== 'win32') return undefined;
  const script = `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).MainWindowHandle | ConvertTo-Json -Compress`;
  try {
    const { stdout } = await deps.execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 15_000 },
    );
    const parsed = JSON.parse(stdout.trim() || 'null') as unknown;
    if (parsed === null || parsed === undefined) return undefined;
    const handle = typeof parsed === 'number' ? parsed : Number.parseInt(String(parsed), 10);
    if (!Number.isFinite(handle)) return undefined;
    return handle === 0;
  } catch {
    return undefined;
  }
}

export interface KillTreeResult {
  /** 实际下发清理前确认的后代数（含根）。 */
  targeted: number[];
  /** 已确认消失的 PID。 */
  confirmedGone: number[];
  /** 仍存活的 PID（清理后复查；需操作员处置）。 */
  stillAlive: number[];
  /** 保守拒绝时给出原因与违规 PID。 */
  refused?: { reason: string; offending: Array<{ pid: number; commandLine: string | null }> };
}

function isSameOwnedProcess(
  proc: ProcessIdentity | undefined,
  expectedCreationIso: string | undefined,
  marker: string,
): boolean {
  if (proc === undefined) return false;
  if (expectedCreationIso !== undefined && proc.creationIso !== expectedCreationIso) return false;
  return (proc.commandLine ?? '').indexOf(marker) !== -1;
}

/**
 * 回收 owned 进程树。marker 纪律：根与全部后代的 commandline 必须含 marker；
 * 违规即拒绝（返回 refused，零副作用）。Windows 下 taskkill /T /F；POSIX 下 SIGTERM -> 等待 -> SIGKILL。
 */
export async function killProcessTree(rootPid: number, marker: string): Promise<KillTreeResult> {
  const deps = currentDeps();
  const before = await snapshotProcesses();
  const root = before.find((p) => p.pid === rootPid);
  if (root === undefined) {
    return { targeted: [], confirmedGone: [], stillAlive: [] };
  }
  if ((root.commandLine ?? '').indexOf(marker) === -1) {
    return {
      targeted: [],
      confirmedGone: [],
      stillAlive: [rootPid],
      refused: {
        reason: `根 PID ${rootPid} 的 commandline 不含 marker "${marker}"（疑似 PID 复用或非 owned 进程）`,
        offending: [{ pid: rootPid, commandLine: root.commandLine }],
      },
    };
  }
  const descendants = findDescendants(before, rootPid);
  const offenders = descendants.filter((d) => (d.commandLine ?? '').indexOf(marker) === -1);
  if (offenders.length > 0) {
    return {
      targeted: [],
      confirmedGone: [],
      stillAlive: [rootPid, ...offenders.map((d) => d.pid)],
      refused: {
        reason: `后代 ${offenders.length} 个进程 commandline 不含 marker "${marker}"（不误杀非 owned 进程）`,
        offending: offenders.map((d) => ({ pid: d.pid, commandLine: d.commandLine })),
      },
    };
  }

  const targeted = [rootPid, ...descendants.map((d) => d.pid)];
  const creationByPid = new Map<number, string>([
    [root.pid, root.creationIso],
    ...descendants.map((d): [number, string] => [d.pid, d.creationIso]),
  ]);

  if (deps.platform !== 'win32') {
    // Signal leaves/children first, then root, to minimize orphan reparenting races.
    const signalOrder = [...targeted].reverse();
    for (const pid of signalOrder) {
      try {
        deps.kill(pid, 'SIGTERM');
      } catch {
        // ESRCH or EPERM — verified by snapshot below.
      }
    }

    const deadline = Date.now() + deps.posixTermWaitMs;
    let currentSnapshot = await snapshotProcesses();
    while (
      Date.now() < deadline &&
      signalOrder.some((pid) =>
        isSameOwnedProcess(
          currentSnapshot.find((p) => p.pid === pid),
          creationByPid.get(pid),
          marker,
        ),
      )
    ) {
      await sleep(deps.posixTermPollMs);
      currentSnapshot = await snapshotProcesses();
    }

    const survivorsAfterTerm = signalOrder.filter((pid) =>
      isSameOwnedProcess(
        currentSnapshot.find((p) => p.pid === pid),
        creationByPid.get(pid),
        marker,
      ),
    );
    if (survivorsAfterTerm.length > 0) {
      for (const pid of survivorsAfterTerm) {
        try {
          deps.kill(pid, 'SIGKILL');
        } catch {
          // Verified by final snapshot below.
        }
      }
      if (deps.posixKillWaitMs > 0) {
        await sleep(deps.posixKillWaitMs);
      }
      currentSnapshot = await snapshotProcesses();
    }

    const stillAlive: number[] = [];
    const confirmedGone: number[] = [];
    for (const pid of targeted) {
      const proc = currentSnapshot.find((p) => p.pid === pid);
      if (!isSameOwnedProcess(proc, creationByPid.get(pid), marker)) confirmedGone.push(pid);
      else stillAlive.push(pid);
    }
    return { targeted, confirmedGone, stillAlive };
  }

  try {
    await deps.execFileAsync('taskkill', ['/PID', String(rootPid), '/T', '/F'], {
      timeout: 30_000,
    });
  } catch {
    // taskkill 报非零（可能部分已退）——以下方复查为准。
  }
  // 复查：taskkill /T 后逐一确认（身份仍要求 marker——防复查瞬间 PID 复用误判）。
  const after = await snapshotProcesses();
  const stillAlive: number[] = [];
  const confirmedGone: number[] = [];
  for (const pid of targeted) {
    const proc = after.find((p) => p.pid === pid);
    if (!isSameOwnedProcess(proc, creationByPid.get(pid), marker)) confirmedGone.push(pid);
    else stillAlive.push(pid);
  }
  return { targeted, confirmedGone, stillAlive };
}
