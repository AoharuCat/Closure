import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sendPosixSignalWithFallback, terminateProcessTree } from '@closure/shared-contracts';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import { attachWindowsProcessGuardian as attachWindowsJobGuardian } from '@closure/shell-core/platform/adapter/win32/processJob';
import type { ProcessGuardianHandle as WindowsJobGuardianHandle } from '@closure/shell-core/platform/adapter/types';
import {
  probeAntigravityAcpCli,
  type AntigravityAcpCliCapabilities,
} from './antigravityAcpBinaryContract';
import {
  ACP_ISOLATED_AGENT_NAME,
  createAcpEphemeralWorkspace,
  type AcpEphemeralWorkspace,
} from './antigravityAcpEphemeralIsolation';
import type { AntigravityAcpStreams } from './antigravityAcpClient';
import { resolveAntigravityProxyEnvironment } from './antigravityProxy';

export const MAX_ACP_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const GRACEFUL_CLOSE_TIMEOUT_MS = 2_500;
const POSIX_KILL_GRACE_MS = 500;
const DEFAULT_APP_DATA_SUBDIR = 'antigravity-cli';

export interface AgyAcpProcess {
  readonly streams: AntigravityAcpStreams;
  readonly workspace?: AcpEphemeralWorkspace;
  close(): Promise<void>;
}

export interface AgyAcpLaunchOptions {
  readonly rootDir?: string;
  readonly purpose?: string;
  readonly cliCapabilities?: AntigravityAcpCliCapabilities;
  /** Optional custom relative `--app-data-dir` name (must never be an absolute path). */
  readonly appDataSubdir?: string;
  /** When true (1x quota-saver mode), launch default agent without `--agent`. */
  readonly quotaSaver?: boolean;
  /** Optional ephemeral agent system overlay appended strictly inside temp `agent.md`. */
  readonly ephemeralAgentSystemOverlay?: string;
}

export interface PreparedAgyAcpLaunch {
  readonly executable: string;
  readonly sourceDigest: string;
  readonly cliCapabilities?: AntigravityAcpCliCapabilities;
  assertCurrent(signal?: AbortSignal): Promise<void>;
  configure(signal: AbortSignal, deadlineMs: number, assertNative: () => Promise<void>): void;
  start(homeOrOptions?: string | AgyAcpLaunchOptions, agent?: string): Promise<AgyAcpProcess>;
  finishProcesses(): Promise<void>;
  close(deadlineMs?: number): Promise<void>;
}

function buildStandardAcpEnv(proxyEnv: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    // Strip SSH agent forwarding variables while preserving normal user OS Keyring/Keychain/DBus context.
    if (/^SSH_/i.test(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    ...proxyEnv,
    NO_COLOR: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  };
}

/** Construct public `agy acp` CLI flags from probed `--help` capabilities. */
export function buildStandardAcpArgs(
  workspace: Pick<AcpEphemeralWorkspace, 'geminiDir' | 'logFile' | 'agentName' | 'quotaSaver'>,
  capabilities?: AntigravityAcpCliCapabilities,
  appDataSubdir: string = DEFAULT_APP_DATA_SUBDIR,
): string[] {
  const args = ['acp'];
  const caps = capabilities;
  if (!caps || caps.supportsStdio) args.push('--stdio');
  if (!caps || caps.supportsGeminiDir) args.push('--gemini-dir', workspace.geminiDir);
  if (!caps || caps.supportsAppDataDir) {
    const safeSubdir =
      path.isAbsolute(appDataSubdir) || appDataSubdir.includes('..')
        ? DEFAULT_APP_DATA_SUBDIR
        : appDataSubdir;
    args.push('--app-data-dir', safeSubdir);
  }
  if (!caps || caps.supportsLogFile) {
    const logFlag =
      caps?.logFileFlag ??
      (caps?.flags.has('--cli-log-file') && !caps.flags.has('--log-file')
        ? '--cli-log-file'
        : '--log-file');
    args.push(logFlag, workspace.logFile);
  }
  if (!caps || caps.supportsIncludeDefaultCustomizations)
    args.push('--include-default-customizations=false');
  if (!caps || caps.supportsDisableTelemetry) args.push('--disable-telemetry');
  if (!caps || caps.supportsSandbox) args.push('--sandbox');
  if (workspace.quotaSaver !== true && (!caps || caps.supportsAgentFlag)) {
    const agentName = workspace.agentName?.trim() || ACP_ISOLATED_AGENT_NAME;
    args.push('--agent', agentName);
  }
  return args;
}

interface SpawnedProcessControl {
  readonly child: ChildProcess;
  readonly streams: AntigravityAcpStreams;
  readonly workspace: AcpEphemeralWorkspace;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

async function spawnStandardAgyAcpProcess(
  executable: string,
  workspace: AcpEphemeralWorkspace,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
  purpose?: string,
): Promise<SpawnedProcessControl> {
  const isPosix = process.platform !== 'win32';
  const child = spawn(executable, [...args], {
    cwd: workspace.cwdDir,
    env: { ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    detached: isPosix,
  });

  const pid = child.pid;
  let untrackPosixGroup: (() => void) | undefined;
  let winJobGuardian: WindowsJobGuardianHandle | undefined;

  if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
    if (isPosix) {
      untrackPosixGroup = activeChildGroups.track(pid, 'agy-acp');
    } else if (process.platform === 'win32' && purpose !== 'catalog-discovery') {
      try {
        winJobGuardian = attachWindowsJobGuardian({
          childPid: pid,
          expectedExecutablePath: executable,
        });
        void winJobGuardian.attached.catch(() => {});
      } catch {
        // Best-effort guardian; explicit terminateProcessTree still runs on close.
      }
    }
  }

  let ended = false;
  let stdoutOverflowed = false;
  let stderrTail = '';
  let controller!: ReadableStreamDefaultController<Uint8Array>;

  const input = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      ended = true;
    },
  });

  const closeStreamCleanly = (code: number | null) => {
    if (ended) return;
    ended = true;
    try {
      if (code === 0 || signal.aborted) {
        controller.close();
      } else {
        controller.error(new Error('cli-acp-process-exited'));
      }
    } catch {
      // Stream already closed/errored.
    }
  };

  let killStarted = false;
  const forceKillTree = async () => {
    if (killStarted) return;
    killStarted = true;
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (typeof pid === 'number' && pid > 0) {
      if (isPosix) {
        try {
          sendPosixSignalWithFallback(pid, 'SIGTERM', { detachedGroup: true });
        } catch {
          /* ignore */
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, POSIX_KILL_GRACE_MS);
          timer.unref?.();
          child.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        if (child.exitCode === null && child.signalCode === null) {
          try {
            sendPosixSignalWithFallback(pid, 'SIGKILL', { detachedGroup: true });
          } catch {
            /* ignore */
          }
        }
      } else {
        try {
          await terminateProcessTree(pid);
        } catch {
          /* ignore */
        }
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill();
          } catch {
            /* ignore */
          }
        }
      }
    } else {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  };

  let bufferedBytes = 0;
  const chunks: Buffer[] = [];
  const emitLine = (lineBuf: Buffer) => {
    if (ended || stdoutOverflowed) return;
    try {
      controller.enqueue(Buffer.concat([lineBuf, Buffer.from('\n')]));
    } catch {
      ended = true;
    }
  };

  child.stdin?.on('error', () => {});
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderrTail.length < 4096) stderrTail += chunk.slice(0, 4096 - stderrTail.length);
  });

  child.stdout?.on('data', (rawChunk: Buffer | string) => {
    if (ended || stdoutOverflowed) return;
    const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk;
    let offset = 0;
    let nl: number;
    while ((nl = chunk.indexOf(0x0a, offset)) !== -1) {
      const segLen = nl - offset;
      if (bufferedBytes + segLen > MAX_ACP_STDOUT_LINE_BYTES) {
        stdoutOverflowed = true;
        chunks.length = 0;
        bufferedBytes = 0;
        void forceKillTree();
        return;
      }
      const segment = chunk.subarray(offset, nl);
      const lineBuf =
        chunks.length === 0 ? segment : Buffer.concat([...chunks, segment], bufferedBytes + segLen);
      chunks.length = 0;
      bufferedBytes = 0;
      offset = nl + 1;
      const trimmed =
        lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
          ? lineBuf.subarray(0, lineBuf.length - 1)
          : lineBuf;
      emitLine(trimmed);
    }
    const rem = chunk.subarray(offset);
    if (rem.length > 0) {
      if (bufferedBytes + rem.length > MAX_ACP_STDOUT_LINE_BYTES) {
        stdoutOverflowed = true;
        chunks.length = 0;
        bufferedBytes = 0;
        void forceKillTree();
        return;
      }
      chunks.push(rem);
      bufferedBytes += rem.length;
    }
  });

  const childClosed = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', (exitCode) => resolve(exitCode));
  });

  const onAbort = () => {
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    void forceKillTree();
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });

  const closed = (async () => {
    try {
      const exitCode = await childClosed;
      if (!stdoutOverflowed && bufferedBytes > 0) {
        emitLine(Buffer.concat(chunks, bufferedBytes));
      }
      chunks.length = 0;
      bufferedBytes = 0;
      closeStreamCleanly(exitCode);
    } finally {
      signal.removeEventListener('abort', onAbort);
      untrackPosixGroup?.();
      untrackPosixGroup = undefined;
      await winJobGuardian?.dispose().catch(() => {});
      winJobGuardian = undefined;
      await workspace.cleanup().catch(() => {});
    }
  })();
  void closed.catch(() => {});

  const output = new WritableStream<Uint8Array>({
    async write(bytes) {
      if (signal.aborted)
        throw signal.reason ?? new DOMException('ACP turn cancelled', 'AbortError');
      if (ended || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
        throw new Error('cli-acp-stdin-closed');
      }
      await new Promise<void>((resolve, reject) => {
        child.stdin!.write(bytes, (error) => (error ? reject(error) : resolve()));
      });
    },
    close() {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
    },
  });

  let stopping: Promise<void> | undefined;
  return {
    child,
    streams: { input, output },
    workspace,
    closed,
    close() {
      return (stopping ??= (async () => {
        try {
          child.stdin?.end();
        } catch {
          /* ignore */
        }
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, GRACEFUL_CLOSE_TIMEOUT_MS);
            timer.unref?.();
            child.once('close', () => {
              clearTimeout(timer);
              resolve();
            });
          });
          if (child.exitCode === null && child.signalCode === null) {
            await forceKillTree();
          }
        }
        await closed;
      })());
    },
  };
}

/** Prepares a standard `agy acp` launcher with isolated workspace and probed CLI flags. */
export async function prepareAgyAcpLaunch(
  executable: string,
  original?: AbortSignal,
  options?: { readonly cliCapabilities?: AntigravityAcpCliCapabilities },
): Promise<PreparedAgyAcpLaunch> {
  original?.throwIfAborted();
  const canonical = await fs.realpath(executable);
  const stat = await fs.lstat(canonical, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('cli-acp-executable-unqualified');
  const cliCapabilities =
    options?.cliCapabilities ?? (await probeAntigravityAcpCli(canonical, original));
  const identityKey = `${stat.size.toString(16)}-${stat.mtimeNs.toString(16)}`;
  const lifetime = new AbortController();
  const activeProcesses = new Set<SpawnedProcessControl>();
  let closed = false;
  let finished = false;
  let closing: Promise<void> | undefined;
  let execution:
    | { signal: AbortSignal; deadlineMs: number; assertNative(): Promise<void> }
    | undefined;

  const assertCurrent = async (signal?: AbortSignal) => {
    original?.throwIfAborted();
    signal?.throwIfAborted();
    if (closed) throw new Error('cli-acp-launch-closed');
    const currentStat = await fs.lstat(canonical, { bigint: true }).catch(() => undefined);
    if (
      !currentStat ||
      !currentStat.isFile() ||
      currentStat.isSymbolicLink() ||
      currentStat.size !== stat.size ||
      currentStat.mtimeNs !== stat.mtimeNs
    ) {
      throw new Error('cli-acp-executable-source-changed');
    }
  };

  const drain = async () => {
    await Promise.allSettled([...activeProcesses].map((proc) => proc.close()));
    activeProcesses.clear();
  };

  return {
    executable: canonical,
    sourceDigest: identityKey,
    cliCapabilities,
    assertCurrent,
    configure(signal, deadlineMs, assertNative) {
      execution = { signal, deadlineMs, assertNative };
    },
    async start(homeOrOptions?: string | AgyAcpLaunchOptions) {
      if (finished || closed) throw new Error('cli-acp-launch-not-admitted');
      const opts: AgyAcpLaunchOptions =
        typeof homeOrOptions === 'string'
          ? { rootDir: path.dirname(homeOrOptions) }
          : (homeOrOptions ?? {});
      const signal = AbortSignal.any([
        lifetime.signal,
        ...(execution ? [execution.signal] : []),
        ...(original ? [original] : []),
      ]);
      await assertCurrent(signal);
      if (execution) await execution.assertNative();
      const proxyEnv = await resolveAntigravityProxyEnvironment();
      await assertCurrent(signal);

      const workspace = await createAcpEphemeralWorkspace({
        rootDir: opts.rootDir,
        purpose: opts.purpose ?? 'acp-session',
        quotaSaver: opts.quotaSaver,
        appDataSubdir: opts.appDataSubdir,
        ephemeralAgentSystemOverlay: opts.ephemeralAgentSystemOverlay,
      });
      try {
        const args = buildStandardAcpArgs(
          workspace,
          opts.cliCapabilities ?? cliCapabilities,
          opts.appDataSubdir,
        );
        const env = buildStandardAcpEnv(proxyEnv);
        const proc = await spawnStandardAgyAcpProcess(
          canonical,
          workspace,
          args,
          env,
          signal,
          opts.purpose,
        );
        activeProcesses.add(proc);
        void proc.closed.finally(() => activeProcesses.delete(proc));
        return { streams: proc.streams, workspace: proc.workspace, close: () => proc.close() };
      } catch (error) {
        await workspace.cleanup().catch(() => {});
        throw error;
      }
    },
    async finishProcesses() {
      finished = true;
      await drain();
    },
    close() {
      if (closing) return closing;
      closed = true;
      lifetime.abort(new DOMException('ACP launch closed', 'AbortError'));
      closing = drain();
      return closing;
    },
  };
}

export interface OfficialLoginDeps {
  readonly probe?: typeof probeAntigravityAcpCli;
  readonly createWorkspace?: typeof createAcpEphemeralWorkspace;
  readonly resolveProxy?: typeof resolveAntigravityProxyEnvironment;
  readonly spawnProcess?: typeof spawn;
}

/**
 * Launches the documented `agy acp --login` flow (probed via `acp --help`) so users
 * can authenticate directly via the official Antigravity CLI without copying tokens
 * or touching private OAuth internals.
 */
export async function launchAntigravityAcpOfficialLogin(
  executable: string,
  signal?: AbortSignal,
  deps: OfficialLoginDeps = {},
): Promise<{ readonly exitCode: number | null }> {
  signal?.throwIfAborted();
  const probeFn = deps.probe ?? probeAntigravityAcpCli;
  const createWorkspaceFn = deps.createWorkspace ?? createAcpEphemeralWorkspace;
  const resolveProxyFn = deps.resolveProxy ?? resolveAntigravityProxyEnvironment;
  const spawnFn = deps.spawnProcess ?? spawn;

  const capabilities = await probeFn(executable, signal);
  if (!capabilities) {
    throw new Error('cli-acp-executable-unqualified');
  }
  if (!capabilities.supportsLoginFlag) {
    throw new Error('cli-acp-login-flag-unsupported');
  }
  signal?.throwIfAborted();

  const workspace = await createWorkspaceFn({ purpose: 'official-login' });
  try {
    signal?.throwIfAborted();
    const proxyEnv = await resolveProxyFn();
    signal?.throwIfAborted();

    const args = [
      'acp',
      '--login',
      ...(capabilities.supportsGeminiDir ? ['--gemini-dir', workspace.geminiDir] : []),
      ...(capabilities.supportsAppDataDir ? ['--app-data-dir', DEFAULT_APP_DATA_SUBDIR] : []),
      ...(capabilities.supportsDisableTelemetry ? ['--disable-telemetry'] : []),
    ];
    const isPosix = process.platform !== 'win32';
    const child = spawnFn(capabilities.executable, args, {
      cwd: workspace.cwdDir,
      env: buildStandardAcpEnv(proxyEnv),
      // Ignore stdio so verbose login output can never fill a 4 KiB Windows pipe buffer and deadlock.
      stdio: 'ignore',
      shell: false,
      windowsHide: false,
      detached: isPosix,
    });
    const onAbort = () => {
      if (typeof child.pid === 'number' && child.pid > 0) {
        if (isPosix) {
          try {
            sendPosixSignalWithFallback(child.pid, 'SIGTERM', { detachedGroup: true });
          } catch {}
        } else {
          void terminateProcessTree(child.pid).catch(() => {});
        }
      } else {
        try {
          child.kill();
        } catch {}
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => resolve(code));
      });
      signal?.throwIfAborted();
      return { exitCode };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    await workspace.cleanup().catch(() => {});
  }
}
