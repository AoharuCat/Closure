import { spawn as defaultSpawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { defaultAgyPoolDeps } from '@closure/model-protocols';
import { sendPosixSignalWithFallback } from '@closure/shared-contracts';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import { assertAgyRestrictedRelease } from './agyRuntimeReleaseGuard';
import type { AgyRestrictedPermit } from './antigravityRestrictedLaunch';

type Child = ReturnType<ReturnType<typeof defaultAgyPoolDeps>['spawn']>;

export const MAX_POSIX_SANDBOX_STDOUT_LINE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_POSIX_SANDBOX_KILL_GRACE_MS = 500;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;
const clampTimeoutDelay = (ms: number) => Math.min(MAX_TIMEOUT_DELAY_MS, Math.max(1, ms));
const fail = (reason: string): never => {
  throw new Error(`cli-native-restricted-${reason}`);
};

export interface AgyPosixSandboxDeps {
  readonly spawn?: typeof defaultSpawn;
  readonly killProcessGroup?: (pgid: number, signal: NodeJS.Signals) => void;
  readonly killGraceMs?: number;
}

async function verifyOwnedMarker(directory: string): Promise<string> {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.realpath(directory)) !== directory)
    fail('owner-path');
  const file = path.join(directory, 'marker.json');
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 32 * 1024)
    fail('owner-marker');
  const text = await fs.readFile(file, 'utf8');
  const owner: unknown = JSON.parse(text);
  if (
    owner === null ||
    typeof owner !== 'object' ||
    (owner as { pid?: unknown }).pid !== process.pid
  )
    fail('owner-marker');
  return text;
}

async function tightenOwnedDirectory(directory: string, required: boolean): Promise<void> {
  const stat = await fs.lstat(directory).catch((err: NodeJS.ErrnoException) => {
    if (!required && err.code === 'ENOENT') return undefined;
    throw err;
  });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.realpath(directory)) !== directory)
    fail('owner-path');
  await fs.chmod(directory, 0o700);
}

function defaultKillProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  sendPosixSignalWithFallback(pgid, signal, { detachedGroup: true });
}

/**
 * Cross-platform POSIX process-group sandbox (`darwin | linux`) with injectable
 * `spawn` and `killProcessGroup` seams so process-group reaping and stdout
 * line-limit defenses can be verified deterministically on any OS.
 *
 * Security invariants:
 * - Tightens `home`, `home/.gemini`, and `home/temp` to `0700` after verifying ownership markers;
 * - Executes `canonicalExecutable` directly (never copying on macOS so `codesign` stays intact);
 * - Launches with `{ detached: true }` (`pgid = child.pid`) and reaps via `SIGTERM -> 500ms -> SIGKILL`;
 * - Enforces an `8 MiB` single-line stdout ceiling (`cli-native-restricted-stdout-line-limit`);
 * - Re-verifies `assertCurrent()` (`gate()`) before every `writeLine`.
 */
export function startAgyPosixSandboxProcess(
  input: AgyRestrictedPermit,
  deps: AgyPosixSandboxDeps = {},
): { child: Child; closed: Promise<void> } {
  const spawnFn = deps.spawn ?? defaultSpawn;
  const killGroup = deps.killProcessGroup ?? defaultKillProcessGroup;
  const graceMs = deps.killGraceMs ?? DEFAULT_POSIX_SANDBOX_KILL_GRACE_MS;

  const lines = new Set<(line: string) => void>();
  const errors = new Set<(text: string) => void>();
  const exits = new Set<(code: number | null) => void>();

  let ended = false;
  let killed = false;
  let stdinEnded = false;
  let released = false;
  let code: number | null = null;
  let primary: unknown;
  let proc: ChildProcess | undefined;
  let pgid: number | undefined;
  let untrackChildGroup: (() => void) | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let childClosed: Promise<number | null> | undefined;

  let release!: () => void;
  let refuse!: (error: unknown) => void;
  const admitted = new Promise<void>((resolve, reject) => {
    release = resolve;
    refuse = reject;
  });
  void admitted.catch(() => {});

  const startupDeadline = Date.now() + 60_000;
  const check = () => {
    if (killed || input.signal.aborted) throw new DOMException('CLI turn cancelled', 'AbortError');
    if (
      input.generation ? !released && Date.now() >= startupDeadline : Date.now() >= input.deadlineMs
    ) {
      fail('deadline-exceeded');
    }
  };
  const gate = () => assertAgyRestrictedRelease(input, check);

  let terminationStarted = false;
  const terminateGroup = () => {
    if (terminationStarted) return;
    terminationStarted = true;
    if (pgid !== undefined && proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        killGroup(pgid, 'SIGTERM');
      } catch (err) {
        primary ??= err;
      }
      graceTimer = setTimeout(
        () => {
          if (proc && proc.exitCode === null && proc.signalCode === null) {
            try {
              killGroup(pgid!, 'SIGKILL');
            } catch (err) {
              primary ??= err;
            }
          }
        },
        Math.max(1, graceMs),
      );
    }
  };

  const kill = () => {
    if (killed || ended) return;
    killed = true;
    const cancelReason =
      input.signal.aborted && input.signal.reason instanceof Error
        ? input.signal.reason
        : new DOMException('CLI turn cancelled', 'AbortError');
    if (!released) primary ??= cancelReason;
    refuse(cancelReason);
    terminateGroup();
  };

  const closed = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (input.runtimeSmoke || input.mcpPreflight) fail('platform-unqualified');
      if (
        !input.generation &&
        (!Number.isSafeInteger(input.deadlineMs) || input.deadlineMs <= Date.now())
      ) {
        fail('deadline-exceeded');
      }
      check();
      const home = await fs.realpath(input.home);
      const cwd = await fs.realpath(input.cwd);
      const homeMarker = await verifyOwnedMarker(home);
      const cwdMarker = cwd === home ? homeMarker : await verifyOwnedMarker(cwd);

      await tightenOwnedDirectory(home, true);
      await tightenOwnedDirectory(path.join(home, '.gemini'), false);
      await tightenOwnedDirectory(path.join(home, 'temp'), false);

      if (!/^[a-f0-9]{64}$/.test(input.sourceDigest)) fail('source-identity');
      if (input.args.some((arg) => arg.includes('\0'))) fail('argument');
      for (const [k, v] of Object.entries(input.environment)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || v.includes('\0') || /^SSH_/i.test(k))
          fail('environment');
      }
      if (
        input.environment.HOME !== home ||
        (input.environment.USERPROFILE !== undefined && input.environment.USERPROFILE !== home)
      ) {
        fail('environment');
      }

      const canonicalExecutable = await fs.realpath(input.executable);
      const exeStat = await fs.lstat(canonicalExecutable);
      if (!exeStat.isFile() || exeStat.isSymbolicLink()) fail('source-identity');

      await gate();
      if (
        (await verifyOwnedMarker(home)) !== homeMarker ||
        (cwd !== home && (await verifyOwnedMarker(cwd)) !== cwdMarker)
      ) {
        fail('execution-owner-changed');
      }

      proc = spawnFn(canonicalExecutable, [...input.args], {
        cwd,
        env: { ...input.environment },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
      childClosed = new Promise<number | null>((resolve, reject) => {
        proc!.once('error', reject);
        proc!.once('close', (exitCode) => resolve(exitCode));
      });
      void childClosed.catch(() => {});

      if (!Number.isSafeInteger(proc.pid) || (proc.pid ?? 0) <= 0) {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* best-effort */
        }
        fail('spawn-failed');
      }
      pgid = proc.pid;
      untrackChildGroup = activeChildGroups.track(pgid, 'agy-posix-sandbox');

      const chunks: Buffer[] = [];
      let bufferedBytes = 0;
      let stdoutOverflowed = false;
      const tripStdoutLimit = () => {
        stdoutOverflowed = true;
        chunks.length = 0;
        bufferedBytes = 0;
        primary ??= new Error('cli-native-restricted-stdout-line-limit');
        kill();
      };

      proc.stdin?.on('error', () => {});
      proc.stdout?.on('data', (rawChunk: Buffer | string) => {
        if (stdoutOverflowed) return;
        const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk;
        let offset = 0;
        let nl: number;
        while ((nl = chunk.indexOf(0x0a, offset)) !== -1) {
          const segmentLen = nl - offset;
          if (bufferedBytes + segmentLen > MAX_POSIX_SANDBOX_STDOUT_LINE_BYTES) {
            tripStdoutLimit();
            return;
          }
          const segment = chunk.subarray(offset, nl);
          const lineBuf =
            chunks.length === 0
              ? segment
              : Buffer.concat([...chunks, segment], bufferedBytes + segmentLen);
          chunks.length = 0;
          bufferedBytes = 0;
          offset = nl + 1;
          const trimmed =
            lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
              ? lineBuf.subarray(0, lineBuf.length - 1)
              : lineBuf;
          const line = trimmed.toString('utf8');
          for (const callback of lines) callback(line);
        }
        const rem = chunk.subarray(offset);
        if (rem.length > 0) {
          if (bufferedBytes + rem.length > MAX_POSIX_SANDBOX_STDOUT_LINE_BYTES) {
            tripStdoutLimit();
            return;
          }
          chunks.push(rem);
          bufferedBytes += rem.length;
        }
      });
      proc.stdout?.on('end', () => {
        if (!stdoutOverflowed && bufferedBytes > 0) {
          const line = Buffer.concat(chunks, bufferedBytes).toString('utf8');
          for (const callback of lines) callback(line);
        }
        chunks.length = 0;
        bufferedBytes = 0;
      });
      proc.stderr?.setEncoding('utf8');
      proc.stderr?.on('data', (chunk: string) => {
        for (const callback of errors) callback(chunk);
      });

      input.signal.addEventListener('abort', kill, { once: true });
      if (!input.generation) {
        timer = setTimeout(
          () => {
            primary ??= new Error('cli-native-restricted-deadline-exceeded');
            kill();
          },
          clampTimeoutDelay(input.deadlineMs - Date.now()),
        );
      }
      if (killed || input.signal.aborted) {
        kill();
      } else {
        released = true;
        release();
        if (stdinEnded) proc.stdin?.end();
      }

      const exitCode = await childClosed;
      if (primary) throw primary;
      code = killed ? null : exitCode;
    } catch (error) {
      primary ??= error;
      refuse(primary);
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', kill);
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        terminateGroup();
      }
      if (childClosed) {
        try {
          await childClosed;
        } catch (error) {
          primary ??= error;
        }
      }
      clearTimeout(graceTimer);
      untrackChildGroup?.();
      untrackChildGroup = undefined;
      ended = true;
      if (primary) {
        for (const callback of errors) {
          callback(primary instanceof Error ? primary.message : 'cli-native-restricted-failed');
        }
      }
      for (const callback of exits) callback(primary ? null : code);
    }
    if (primary) throw primary;
  })();
  void closed.catch(() => {});

  const child: Child = {
    kill,
    hasExited: () => ended,
    endStdin: () => {
      stdinEnded = true;
      void admitted.then(() => proc?.stdin?.end()).catch(() => {});
    },
    async writeLine(line) {
      await admitted;
      await gate();
      if (ended || stdinEnded) fail('stdin-closed');
      await new Promise<void>((resolve, reject) => {
        proc!.stdin!.write(line.endsWith('\n') ? line : `${line}\n`, (error) =>
          error ? reject(error) : resolve(),
        );
      });
    },
    onStdoutLine: (callback) => {
      lines.add(callback);
    },
    onStderrData: (callback) => {
      errors.add(callback);
    },
    onExit: (callback) => {
      if (ended) callback(primary ? null : code);
      else exits.add(callback);
    },
  };
  return { child, closed };
}
