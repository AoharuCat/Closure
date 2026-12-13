import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

/** Synthetic metadata child for unit tests. There is no PID or OS process. */
export function fakeAgyMetadataProcess(
  executable: string,
  args: readonly string[],
  options: unknown,
  run: (
    executable: string,
    args: readonly string[],
    options: unknown,
    reply: (error: Error | null, stdout: string) => void,
  ) => unknown,
): ChildProcessWithoutNullStreams {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: undefined,
    exitCode: null as number | null,
  });
  queueMicrotask(() => {
    run(executable, args, options, (error, stdout) => {
      child.stdout.end(stdout);
      child.stderr.end(error ? 'synthetic-metadata-error' : '');
      setImmediate(() => {
        child.exitCode = error ? 1 : 0;
        child.emit('close', child.exitCode);
      });
    });
  });
  return child as unknown as ChildProcessWithoutNullStreams;
}
