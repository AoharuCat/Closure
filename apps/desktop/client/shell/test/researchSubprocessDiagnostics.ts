import type { SpawnSyncReturns } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';

const defaultEvidenceDir = path.join(tmpdir(), 'closure-research-subprocess-diagnostics');
const streamLimit = 65_536;
const headLimit = 8_192;
const maxEvents = 256;
const traceEnv = {
  id: 'ORISON_RESEARCH_CHILD_OBSERVATION',
  file: 'ORISON_RESEARCH_CHILD_TRACE',
} as const;

interface ObservationInput {
  family: string;
  caseLabel: string;
  role: string;
  timeoutMs: number;
  executable: string;
  argv: readonly string[];
  cwd: string;
}

export interface ResearchChildObservation {
  readonly id: string;
  readonly directory: string;
  readonly input: ObservationInput;
  readonly childEnv: Record<string, string>;
}

/** Test evidence only: this does not launch, qualify or alter the actual child. */
export function beginResearchChildObservation(input: ObservationInput): ResearchChildObservation {
  const root = process.env.RESEARCH_SUBPROCESS_EVIDENCE_DIR ?? defaultEvidenceDir;
  if (!path.isAbsolute(root)) throw new Error('research subprocess evidence root must be absolute');
  const id = randomUUID();
  const directory = path.join(root, id);
  mkdirSync(directory, { recursive: true });
  const trace = path.join(directory, 'child-phases.jsonl');
  writeFileSync(trace, '', { flag: 'wx' });
  writeFileSync(
    path.join(directory, 'launch.json'),
    JSON.stringify(
      {
        version: 1,
        observationId: id,
        parentPid: process.pid,
        parentPpid: process.ppid,
        parentThreadId: threadId,
        createdAtMs: Date.now(),
        ...input,
      },
      null,
      2,
    ),
    { flag: 'wx' },
  );
  return { id, directory, input, childEnv: { [traceEnv.id]: id, [traceEnv.file]: trace } };
}

function rawSegments(bytes: Buffer): { bytes: Buffer; metadata: object } {
  if (bytes.length <= streamLimit)
    return {
      bytes,
      metadata: {
        originalBytes: bytes.length,
        recordedBytes: bytes.length,
        omittedBytes: 0,
        truncated: false,
        segments: [{ sourceOffset: 0, length: bytes.length }],
      },
    };
  const tail = streamLimit - headLimit;
  return {
    bytes: Buffer.concat([bytes.subarray(0, headLimit), bytes.subarray(bytes.length - tail)]),
    metadata: {
      originalBytes: bytes.length,
      recordedBytes: streamLimit,
      omittedBytes: bytes.length - streamLimit,
      truncated: true,
      segments: [
        { sourceOffset: 0, length: headLimit },
        { sourceOffset: bytes.length - tail, length: tail },
      ],
    },
  };
}

function recordRaw(directory: string, name: string, value: unknown): object {
  if (value === null || value === undefined)
    return { present: false, actualType: value === null ? 'null' : 'undefined' };
  if (typeof value !== 'string' && !Buffer.isBuffer(value))
    return { present: true, unsupportedType: typeof value };
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  const bounded = rawSegments(bytes);
  const file = `${name}.raw`;
  writeFileSync(path.join(directory, file), bounded.bytes, { flag: 'wx' });
  return {
    present: true,
    file,
    representation:
      typeof value === 'string' ? 'UTF8 of actual spawn-return string' : 'actual returned Buffer',
    edgePolicy: 'Binary segments; offsets identify omitted bytes and any split UTF8 code point',
    ...bounded.metadata,
  };
}

function errorField(error: Error, key: string): object {
  if (!(key in error)) return { present: false };
  const value: unknown = (error as unknown as Record<string, unknown>)[key];
  const own = Object.prototype.hasOwnProperty.call(error, key);
  if (typeof value === 'string') {
    const bounded = rawSegments(Buffer.from(value, 'utf8'));
    return { present: true, own, value: bounded.bytes.toString('utf8'), ...bounded.metadata };
  }
  if (value === undefined) return { present: true, own, actualType: 'undefined' };
  if (value === null || typeof value === 'number' || typeof value === 'boolean')
    return { present: true, own, value };
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    const json = JSON.stringify(value);
    const bounded = rawSegments(Buffer.from(json, 'utf8'));
    return {
      present: true,
      own,
      serializedArray: bounded.bytes.toString('utf8'),
      ...bounded.metadata,
    };
  }
  return { present: true, own, unsupportedType: typeof value };
}

function recordArtifact(directory: string, label: string, file: string): object {
  let handle: number | undefined;
  try {
    handle = openSync(file, 'r');
    const size = fstatSync(handle).size;
    const firstLength = Math.min(size, size > streamLimit ? headLimit : streamLimit);
    const first = Buffer.alloc(firstLength);
    const firstRead = readSync(handle, first, 0, firstLength, 0);
    let bytes = first.subarray(0, firstRead);
    let tailRead = 0;
    const tailLength = size > streamLimit ? streamLimit - headLimit : 0;
    if (tailLength > 0) {
      const last = Buffer.alloc(tailLength);
      tailRead = readSync(handle, last, 0, tailLength, size - tailLength);
      bytes = Buffer.concat([bytes, last.subarray(0, tailRead)]);
    }
    const name = `${label}.raw`;
    writeFileSync(path.join(directory, name), bytes, { flag: 'wx' });
    return {
      present: true,
      source: file,
      file: name,
      originalBytes: size,
      recordedBytes: bytes.length,
      omittedBytes: size - bytes.length,
      truncated: size > streamLimit,
      segments: [
        { sourceOffset: 0, length: firstRead },
        ...(tailLength > 0 ? [{ sourceOffset: size - tailLength, length: tailRead }] : []),
      ],
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      present: code === 'ENOENT' ? false : 'unknown',
      source: file,
      error: {
        name: error instanceof Error ? error.name : typeof error,
        code,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

/** Capture BEFORE the original marker assertion/error throw. Never classify success. */
export function recordResearchChildObservation(
  observation: ResearchChildObservation,
  child: SpawnSyncReturns<string>,
  facts: { startedAtMs: number; returnedAtMs: number; artifacts: Readonly<Record<string, string>> },
): void {
  try {
    const error = child.error;
    const errorFacts =
      error === undefined
        ? { present: false }
        : {
            present: true,
            fields: Object.fromEntries(
              ['name', 'message', 'stack', 'code', 'errno', 'syscall', 'path', 'spawnargs'].map(
                (key) => [key, errorField(error, key)],
              ),
            ),
          };
    const receipt = {
      version: 1,
      observationId: observation.id,
      parentPid: process.pid,
      childPid: child.pid,
      childPidPresent: 'pid' in child,
      childPidType: typeof child.pid,
      status: child.status,
      signal: child.signal,
      error: errorFacts,
      startedAtMs: facts.startedAtMs,
      returnedAtMs: facts.returnedAtMs,
      elapsedMs: facts.returnedAtMs - facts.startedAtMs,
      timeoutMs: observation.input.timeoutMs,
      stdout: recordRaw(observation.directory, 'stdout', child.stdout),
      stderr: recordRaw(observation.directory, 'stderr', child.stderr),
      artifacts: Object.fromEntries(
        Object.entries(facts.artifacts).map(([label, file]) => [
          label,
          recordArtifact(observation.directory, label, file),
        ]),
      ),
      childTrace: 'child-phases.jsonl',
      interpretation:
        'Actual return only; no phase or crash is inferred from RUN, signal or duration',
    };
    writeFileSync(
      path.join(observation.directory, 'return.json'),
      JSON.stringify(receipt, null, 2),
      { flag: 'wx' },
    );
    process.stderr.write(
      `[research-child-observation] ${observation.id} ${path.join(observation.directory, 'return.json')}\n`,
    );
  } catch (error) {
    // Preserve the original spawn result/error and assertions. A missing receipt is
    // an explicit diagnostic failure, never evidence that the child succeeded.
    process.stderr.write(
      `[research-child-observation-failed] ${observation.id}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

interface ChildPhaseFacts {
  role?: string;
  turn?: string;
  index?: number;
  status?: string;
  attemptId?: string;
  importsComplete?: boolean;
}

let eventCount = 0;
/** Called by the actual child at that source point, not by its spawning parent. */
export function researchChildPhase(phase: string, facts: ChildPhaseFacts = {}): void {
  const id = process.env[traceEnv.id],
    file = process.env[traceEnv.file];
  if (!id && !file) return;
  if (
    !id ||
    !/^[a-f0-9-]{36}$/i.test(id) ||
    !file ||
    !path.isAbsolute(file) ||
    path.basename(path.dirname(file)) !== id ||
    path.basename(file) !== 'child-phases.jsonl'
  ) {
    throw new Error('research child observation binding malformed');
  }
  if (eventCount > maxEvents) return;
  eventCount++;
  const boundedFacts = Object.fromEntries(
    Object.entries(facts).map(([key, value]) => [
      key,
      typeof value === 'string' ? value.slice(0, 128) : value,
    ]),
  );
  appendFileSync(
    file,
    JSON.stringify({
      version: 1,
      observationId: id,
      sequence: eventCount,
      phase: eventCount > maxEvents ? 'trace-overflow' : phase.slice(0, 64),
      pid: process.pid,
      ppid: process.ppid,
      threadId,
      isMainThread,
      wallMs: Date.now(),
      monotonicNs: process.hrtime.bigint().toString(),
      runtime: {
        node: process.versions.node,
        electron: process.versions.electron,
        modules: process.versions.modules,
      },
      facts: eventCount > maxEvents ? { status: 'event-limit-exceeded' } : boundedFacts,
    }) + '\n',
  );
}

// This proves only that this dependency executed. The importing fixture emits
// its own imports-complete event from its actual module body.
researchChildPhase('trace-helper-loaded');
