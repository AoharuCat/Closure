import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { SpawnOptions, SpawnedProcess } from '@closure/claude-cli-sdk';
import { isDetachedProcessGroupSupported, terminateProcessTree } from '@closure/shared-contracts';
import { activeChildGroups } from '../../../platform/activeChildGroups';

export function abortError(): DOMException {
  return new DOMException('Claude CLI turn cancelled', 'AbortError');
}
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? abortError());
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason ?? abortError());
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}
export async function bounded<T>(promise: Promise<T>, timeout: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(code)), timeout);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/** Attempt every owned cleanup step; callers retain the original operation failure. */
export async function closeClaudeResources(
  steps: readonly { code: string; close(): void | Promise<void> }[],
): Promise<string[]> {
  const failures: string[] = [];
  for (const step of steps) {
    try {
      await step.close();
    } catch {
      failures.push(step.code);
    }
  }
  return failures;
}
export function isExited(
  child: Pick<ChildProcessWithoutNullStreams, 'exitCode' | 'signalCode'>,
): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}
export async function killOwnedClaudeProcess(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (isExited(child)) return;
  const pid = child.pid;
  if (pid !== undefined) {
    try {
      await terminateProcessTree(pid, {
        graceSignal: 'SIGTERM',
        graceMs: 1000,
        forceKillWaitMs: 300,
        detachedGroup: isDetachedProcessGroupSupported(),
        unrefTimers: true,
        isExited: () => isExited(child),
        taskkillFn: (targetPid) =>
          new Promise<void>((resolve) => {
            execFile(
              'taskkill',
              ['/PID', String(targetPid), '/T', '/F'],
              { windowsHide: true, timeout: 3000 },
              (error) => {
                if (error && !isExited(child)) child.kill('SIGKILL');
                resolve();
              },
            );
          }),
      });
    } catch {
      /* Fall through to direct child.kill('SIGKILL') fallback below (e.g. POSIX EPERM). */
    }
  }
  if (!isExited(child)) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}
export class OwnedClaudeProcesses {
  private children: ChildProcessWithoutNullStreams[] = [];
  private closing?: Promise<void>;
  spawn = (options: SpawnOptions): SpawnedProcess => {
    if (this.closing) throw new Error('claude-cli-process-owner-closed');
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: isDetachedProcessGroupSupported(),
      signal: options.signal,
    });
    const untrack = activeChildGroups.track(child.pid, 'claude-cli');
    child.once('exit', untrack);
    child.once('close', untrack);
    // stderr can contain credentials/provider bodies. It is drained, never logged verbatim.
    child.stderr.on('data', () => undefined);
    child.on('error', () => {
      untrack();
    }); // SDK observes the same error through its transport.
    this.children.push(child);
    return child;
  };
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = Promise.all(
      this.children.map(async (child) => {
        if (isExited(child)) return;
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        if (!isExited(child)) await killOwnedClaudeProcess(child);
        if (!isExited(child))
          await bounded(
            new Promise<void>((resolve) => child.once('exit', () => resolve())),
            4000,
            'claude-cli-process-cleanup-failed',
          );
      }),
    ).then(() => undefined);
    return this.closing;
  }
  async command(
    executable: string,
    args: string[],
    env: Record<string, string>,
    cwd: string,
    signal: AbortSignal,
  ): Promise<{ code: number | null; stdout: string }> {
    const child = this.spawn({
      command: executable,
      args,
      env,
      cwd,
      signal,
    }) as ChildProcessWithoutNullStreams;
    let stdout = '';
    let failure: Error | undefined;
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length + chunk.length > 64 * 1024) {
        if (!failure) {
          failure = new Error('claude-cli-probe-output-limit');
          void killOwnedClaudeProcess(child).catch(() => undefined);
        }
      } else {
        stdout += chunk.toString('utf8');
      }
    });
    const code = await abortable(
      new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      }),
      signal,
    );
    if (failure) throw failure;
    return { code, stdout };
  }
}
