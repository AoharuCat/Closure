import type { ChildProcess } from 'node:child_process';

export type FirstReleaseMessage = {
  kind: string;
  pid?: number;
  binding?: { scope: { storeId: string; libraryId: string } };
  error?: string;
};
export type FirstReleaseProcessRecord = {
  role: string;
  argv: string[];
  messages: FirstReleaseMessage[];
  exit: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  forcedCleanup?: boolean;
  terminationSent?: boolean;
  failure?: string;
  failures?: string[];
  closeObserved?: boolean;
};

/** The two owned Node fixtures share one terminal-aware, bounded observation. */
export function observeFirstReleaseChild(
  launched: ChildProcess,
  record: FirstReleaseProcessRecord,
  lifecycleMs = 22_000,
  cleanupMs = 2_000,
  finalCloseMs = 1_000,
) {
  if (!launched.stdout || !launched.stderr)
    throw new Error('complete child stdout/stderr pipes required');
  const waiters = new Map<
    string,
    { resolve(value: FirstReleaseMessage): void; reject(error: Error): void }[]
  >();
  let failure: Error | undefined,
    terminal: Error | undefined,
    closed = false;
  const failures: Error[] = [];
  record.closeObserved = false;
  let resolveClosed!: () => void, resolveEnded!: () => void, rejectEnded!: (error: Error) => void;
  const naturalClosed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const ended = new Promise<void>((resolve, reject) => {
    resolveEnded = resolve;
    rejectEnded = reject;
  });
  // A lifecycle failure may precede the parent's later await of ended.
  void ended.catch(() => undefined);
  const rejectWaiters = (error: Error) => {
    for (const list of waiters.values()) for (const waiter of list) waiter.reject(error);
    waiters.clear();
  };
  const fail = (error: Error) => {
    failure ??= error;
    if (!failures.includes(error)) failures.push(error);
    record.failure = failure.message;
    record.failures = failures.map((item) => item.message);
    rejectWaiters(failure);
    rejectEnded(failure);
  };
  const deadline = setTimeout(() => {
    fail(new Error('fixture-lifecycle-deadline'));
  }, lifecycleMs);
  launched.stdout.on('data', (chunk) => {
    record.stdout += chunk.toString();
  });
  launched.stderr.on('data', (chunk) => {
    record.stderr += chunk.toString();
  });
  launched.on('message', (message: FirstReleaseMessage) => {
    record.messages.push(message);
    if (message.kind === 'failed') {
      fail(new Error(message.error ?? 'fixture-reported-failure'));
      return;
    }
    for (const waiter of waiters.get(message.kind) ?? []) waiter.resolve(message);
    waiters.delete(message.kind);
  });
  launched.once('error', (error) => {
    fail(error);
  });
  launched.once('exit', (code, signal) => {
    terminal = new Error(`fixture exited before requested event: ${code ?? signal}`);
    rejectWaiters(failure ?? terminal);
  });
  launched.once('close', (code, signal) => {
    closed = true;
    record.closeObserved = true;
    clearTimeout(deadline);
    record.exit = code;
    record.signal = signal;
    terminal ??= new Error(`fixture closed before requested event: ${code ?? signal}`);
    rejectWaiters(failure ?? terminal);
    resolveClosed();
    if (failure) rejectEnded(failure);
    else resolveEnded();
  });
  const event = (kind: string) => {
    if (failure) return Promise.reject(failure);
    const prior = record.messages.find((message) => message.kind === kind);
    if (prior) return Promise.resolve(prior);
    if (terminal) return Promise.reject(terminal);
    return new Promise<FirstReleaseMessage>((resolve, reject) => {
      const list = waiters.get(kind) ?? [];
      list.push({ resolve, reject });
      waiters.set(kind, list);
    });
  };
  const waitForClose = async (milliseconds: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        naturalClosed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('fixture-cleanup-deadline')), milliseconds);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const finish = async () => {
    try {
      try {
        await waitForClose(cleanupMs);
      } catch (error) {
        fail(error as Error);
        // Only the existing exact owned ChildProcess; force never qualifies.
        if (!closed && launched.exitCode === null && launched.signalCode === null && !terminal) {
          record.forcedCleanup = true;
          try {
            record.terminationSent = launched.kill();
            if (!record.terminationSent) fail(new Error('fixture-termination-not-sent'));
          } catch (killError) {
            fail(killError as Error);
          }
        }
        try {
          await waitForClose(finalCloseMs);
        } catch (closeError) {
          fail(closeError as Error);
        }
      }
    } finally {
      clearTimeout(deadline);
      // Cleanup can finish before the lifecycle timer. Its retained failure
      // still settles ended when no close notification ever arrives.
      if (failure) rejectEnded(failure);
    }
    if (failures.length > 1)
      throw new AggregateError(failures, 'owned child observation and cleanup failed', {
        cause: failure,
      });
    if (failure) throw failure;
    if (record.forcedCleanup) throw new Error('fixture-forced-cleanup');
  };
  return { event, ended, finish };
}

/** Attempt every cooperative action, then join every owned child unconditionally. */
export async function collectFirstReleaseChildCleanup(
  actions: readonly (() => void)[],
  children: readonly { finish(): Promise<void> }[],
): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const action of actions) {
    try {
      action();
    } catch (error) {
      failures.push(error);
    }
  }
  const joined = await Promise.allSettled(
    children.map((child) => Promise.resolve().then(() => child.finish())),
  );
  for (const result of joined) if (result.status === 'rejected') failures.push(result.reason);
  return failures;
}
