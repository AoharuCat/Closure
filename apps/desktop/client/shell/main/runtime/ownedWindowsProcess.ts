import { spawn } from 'node:child_process';
import path from 'node:path';

export interface OwnedWindowsLaunch {
  executable: string;
  args: readonly string[];
  cwd: string;
  environment: Readonly<Record<string, string>>;
}
export interface OwnedWindowsProcess {
  ready: Promise<void>;
  isRunning(): boolean;
  start(input: OwnedWindowsLaunch): Promise<void>;
  stop(): Promise<void>;
  join(timeoutMs: number): Promise<{ empty: boolean }>;
  close(): Promise<void>;
}
class OwnedOperationRejected extends Error {}

/** Main-only fixed Python/helper paths. The helper retains an unnamed Windows
 * Job with breakaway disabled and creates the target suspended before assigning
 * it. A broken helper after launch is uncertainty: capacity must remain held. */
export function createOwnedWindowsProcess(input: {
  python: string;
  helper: string;
  cwd: string;
  environment: Readonly<Record<string, string>>;
}): OwnedWindowsProcess {
  if (process.platform !== 'win32') throw new Error('mineru-owned-tree-platform-unqualified');
  for (const file of [input.python, input.helper, input.cwd]) {
    if (!path.isAbsolute(file)) throw new Error('mineru-owned-path-not-absolute');
  }
  const child = spawn(input.python, ['-I', '-S', '-B', '-u', input.helper], {
    cwd: input.cwd,
    env: { ...input.environment },
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let running = false,
    rootExited = false,
    sealed = false,
    launchSent = false,
    empty = false;
  let preLaunchStopping = false,
    closeAcknowledged = false;
  let ended = false,
    fault: Error | undefined,
    buffer = '',
    sequence = 0;
  let exitCode: number | null = null;
  let stderr = '';
  let readyResolve!: () => void, readyReject!: (error: Error) => void;
  let exitResolve!: () => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const exited = new Promise<void>((resolve) => {
    exitResolve = resolve;
  });
  const pending = new Map<
    number,
    { resolve(value: Record<string, unknown>): void; reject(error: Error): void }
  >();
  function fail(error: Error): void {
    fault ??= error;
    running = false;
    readyReject(fault);
    for (const waiter of pending.values()) waiter.reject(fault);
    pending.clear();
  }
  // Every rejection is also observed when creation/close races caller abort.
  void ready.catch(() => undefined);
  child.on('error', (error) => fail(error));
  child.stdin.on('error', (error) => fail(error));
  child.stdout.on('error', (error) => fail(error));
  child.stderr.on('error', (error) => fail(error));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 65536) {
      fail(new Error('mineru-owner-frame-too-large'));
      return;
    }
    let index: number;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      try {
        const message = JSON.parse(line) as Record<string, unknown>;
        if (message.event === 'ready') {
          readyResolve();
          continue;
        }
        if (message.event === 'root-exit') {
          rootExited = true;
          running = false;
          continue;
        }
        const waiter = pending.get(message.id as number);
        if (!waiter || typeof message.ok !== 'boolean')
          throw new Error('mineru-owner-correlation-invalid');
        pending.delete(message.id as number);
        if (message.ok) waiter.resolve(message.value as Record<string, unknown>);
        else
          waiter.reject(
            new OwnedOperationRejected('mineru-owned-operation-failed:' + String(message.error)),
          );
      } catch (error) {
        fail(new Error('mineru-owner-protocol-failed', { cause: error }));
      }
    }
  });
  child.on('close', (code) => {
    ended = true;
    exitCode = code;
    running = false;
    if (!preLaunchStopping && (!closeAcknowledged || code !== 0 || pending.size))
      fail(new Error(`mineru-owner-exited:${String(code)}:${stderr}`));
    exitResolve();
  });
  async function command(
    op: string,
    fields: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    await ready;
    if (fault) throw fault;
    if (ended) throw new Error('mineru-owner-closed');
    if (op === 'start') {
      if (sealed) throw new Error('mineru-owned-launch-sealed');
      // No await between the launch fence and the actual command write.
      launchSent = true;
    }
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ id, op, ...fields }) + '\n', (error) => {
        if (error) fail(error);
      });
    });
  }
  let starting: Promise<void> | undefined,
    stopping: Promise<void> | undefined,
    releasing: Promise<void> | undefined;
  return {
    ready,
    isRunning: () => running && !sealed && !fault,
    start(launch) {
      if (sealed || starting)
        return Promise.reject(new Error('mineru-owned-launch-sealed-or-entered'));
      starting = (async () => {
        await ready;
        if (sealed) throw new Error('mineru-owned-launch-sealed');
        const result = await command('start', {
          ...launch,
          args: [...launch.args],
          environment: { ...launch.environment },
        });
        if (result.started !== true) throw new Error('mineru-owner-start-unconfirmed');
        running = !sealed && !rootExited;
      })();
      return starting;
    },
    stop() {
      sealed = true;
      running = false;
      if (ended && (!launchSent || empty)) return Promise.resolve();
      if (!launchSent) {
        // The trusted isolated helper cannot create a target before a start
        // command. Its exact retained ChildProcess exit/pipe closure suffices
        // here; a kill return alone never establishes completion.
        if (!preLaunchStopping) {
          preLaunchStopping = true;
          readyReject(new Error('mineru-owned-launch-sealed'));
          child.kill();
        }
        return exited;
      }
      if (fault) {
        child.stdin.end();
        return exited;
      }
      stopping ??= command('stop')
        .then((result) => {
          if (result.sealed !== true) throw new Error('mineru-owner-stop-unconfirmed');
        })
        .catch((error: unknown) => {
          stopping = undefined;
          throw error;
        });
      return stopping;
    },
    async join(timeoutMs) {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000)
        throw new Error('mineru-owner-join-timeout-invalid');
      if (!sealed) throw new Error('mineru-owner-join-before-stop');
      if (empty) return { empty: true };
      if (ended && !launchSent) {
        empty = true;
        return { empty: true };
      }
      // A stop issued before helper readiness must precede join in its pipe.
      await stopping;
      const result = await command('join', { timeoutMs });
      empty = result.empty === true && result.activeProcesses === 0 && result.rootExited === true;
      return { empty };
    },
    close() {
      if (!empty || !sealed) return Promise.reject(new Error('mineru-owner-close-before-empty'));
      releasing ??= (async () => {
        if (ended && !launchSent) return;
        const result = await command('close');
        if (result.closed !== true) throw new Error('mineru-owner-close-unconfirmed');
        closeAcknowledged = true;
        child.stdin.end();
        await exited;
        if (exitCode !== 0 || fault) throw fault ?? new Error('mineru-owner-exit-unconfirmed');
      })().catch((error: unknown) => {
        // Only an explicit operation rejection on the still-retained live
        // channel can be retried. Successful/uncertain frees are not repeated,
        // and a lost Job handle/channel is never reconstructed.
        if (error instanceof OwnedOperationRejected && !closeAcknowledged && !ended && !fault)
          releasing = undefined;
        throw error;
      });
      return releasing;
    },
  };
}
