import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { threadId } from 'node:worker_threads';

export interface FullLoadPhaseFields {
  lane?: 'A' | 'B' | 'unattributed';
  subject?: 'runner' | 'wire';
  schemaIndex?: number;
  childPid?: number;
  index?: number;
  exited?: boolean;
  exitCode?: number | null;
  errorClass?: string;
}

/** This sink is test-only, opt-in and confined to the one task's marked run.
 * It never serializes arguments, paths, environment, frames or error messages. */
export function createFullLoadPhaseDiagnostics(suite: 'mcp-seam' | 'codex-native') {
  const configured = process.env.CLOSURE_SHELL_PHASE_ROOT;
  const runs = fileURLToPath(
    new URL(
      '../../../../../../.trellis/tasks/10-11-cli-bridge-acceptance/full-load-phase-diagnostics-20261017/runs/',
      import.meta.url,
    ),
  );
  const marker = 'Closure whole-shell phase diagnostics v1; no credentials\n';
  const normalized = (value: string) =>
    process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  let descriptor: number | undefined;
  let disabledReason: string | undefined = 'not-configured';
  let sequence = 0;
  const started = performance.now();
  const close = () => {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        /* Diagnostics cannot replace a test/cleanup error. */
      }
      descriptor = undefined;
      process.removeListener('exit', close);
    }
  };
  if (configured) {
    try {
      disabledReason = 'invalid-root';
      const relative = path.relative(runs, configured);
      if (!path.isAbsolute(configured) || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(relative))
        throw new Error('Not an owned diagnostic run');
      const directory = path.resolve(configured);
      // Check every ancestor as well as the marker; junctions/symlinks are not sinks.
      let current = directory;
      disabledReason = 'linked-directory';
      for (;;) {
        if (
          !lstatSync(current).isDirectory() ||
          lstatSync(current).isSymbolicLink() ||
          normalized(realpathSync(current)) !== normalized(current)
        )
          throw new Error('Linked diagnostic directory');
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
      const markerPath = path.join(directory, '.closure-owned-phase-diagnostics');
      disabledReason = 'invalid-marker';
      const info = lstatSync(markerPath);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.size !== Buffer.byteLength(marker) ||
        readFileSync(markerPath, 'utf8') !== marker
      )
        throw new Error('Missing owned diagnostic marker');
      const target = path.join(
        directory,
        `${suite}-${process.pid}-${threadId}-${randomUUID()}.jsonl`,
      );
      // Exclusive creation and a retained descriptor prevent later path-link swaps
      // from redirecting an append. No existing file is opened or overwritten.
      disabledReason = 'open-failed';
      descriptor = openSync(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND,
        0o600,
      );
      disabledReason = undefined;
      process.once('exit', close);
    } catch {
      close();
    }
  }
  const enabled = descriptor !== undefined;
  const record = (phase: string, fields: FullLoadPhaseFields = {}) => {
    if (descriptor === undefined || sequence >= 512 || !/^[a-z0-9-]{1,64}$/.test(phase)) return;
    const safe: FullLoadPhaseFields = {};
    if (fields.lane === 'A' || fields.lane === 'B' || fields.lane === 'unattributed')
      safe.lane = fields.lane;
    if (fields.subject === 'runner' || fields.subject === 'wire') safe.subject = fields.subject;
    for (const key of ['schemaIndex', 'childPid', 'index'] as const) {
      if (Number.isSafeInteger(fields[key]) && fields[key]! >= 0) safe[key] = fields[key];
    }
    if (typeof fields.exited === 'boolean') safe.exited = fields.exited;
    if (fields.exitCode === null || Number.isSafeInteger(fields.exitCode))
      safe.exitCode = fields.exitCode;
    if (fields.errorClass && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(fields.errorClass))
      safe.errorClass = fields.errorClass;
    try {
      writeSync(
        descriptor,
        JSON.stringify({
          suite,
          phase,
          sequence: ++sequence,
          pid: process.pid,
          threadId,
          atMs: Date.now(),
          elapsedMs: Math.round((performance.now() - started) * 1000) / 1000,
          ...safe,
        }) + '\n',
      );
    } catch {
      close();
    }
  };
  record('recorder-open');
  return { enabled, disabledReason, record, close };
}

export function phaseErrorClass(error: unknown): string {
  try {
    return error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(error.name)
      ? error.name
      : 'NonError';
  } catch {
    return 'NonError';
  }
}
