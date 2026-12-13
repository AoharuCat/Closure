import {
  safeLogRecordSchema,
  type SafeApplicationFrame,
  type SafeLogRecord,
} from '../contracts/observability';
import { LOCAL_LOG_EVENT_NAMES } from './eventNames';

const events = new Set(LOCAL_LOG_EVENT_NAMES);
const levels: Record<string, SafeLogRecord['level']> = {
  10: 'trace',
  20: 'debug',
  30: 'info',
  40: 'warn',
  50: 'error',
  60: 'fatal',
  trace: 'trace',
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  error: 'error',
  fatal: 'fatal',
};
const errorTypes = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
]);
const MAX_RECORDS = 64;
const MAX_FRAMES = 40;
// Leaves room for incident facts and report metadata within the shared 64 KiB package limit.
const MAX_BYTES = 32 * 1024;
const encoder = new TextEncoder();

function applicationFrame(
  raw: unknown,
  source: SafeLogRecord['source'],
  codeNamespace?: 'main' | 'agent' | null,
): SafeApplicationFrame | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = /^at <app>\/([A-Za-z0-9_./@-]+):(\d+):(\d+)$/.exec(raw);
  if (!match) return undefined;
  if (codeNamespace === null && !(source === 'renderer' && match[1].startsWith('renderer/')))
    return undefined;
  let file = match[1].replace(/^(?:resources\/)?app\.asar\//, '');
  if (codeNamespace)
    file =
      source === 'renderer' && file.startsWith('renderer/') ? file : codeNamespace + '/' + file;
  else if (file.startsWith('apps/desktop/client/shell/main/'))
    file = 'main/' + file.slice('apps/desktop/client/shell/main/'.length);
  else if (file.startsWith('apps/desktop/client/shell/preload/'))
    file = 'preload/' + file.slice('apps/desktop/client/shell/preload/'.length);
  else if (file.startsWith('apps/desktop/client/ui/src/'))
    file = 'renderer/' + file.slice('apps/desktop/client/ui/src/'.length);
  else if (file.startsWith('apps/desktop/agent/src/'))
    file = 'agent/' + file.slice('apps/desktop/agent/src/'.length);
  else if (file.startsWith('dist/')) {
    file = file.slice('dist/'.length);
    if (/^(?:main|agent|renderer|preload)\.[cm]?js$/.test(file))
      file = file.split('.')[0] + '/' + file;
  } else if (source === 'agent' && file.startsWith('src/'))
    file = 'agent/' + file.slice('src/'.length);
  else if (/^(?:index|main)\.[cm]?js$/.test(file)) file = source + '/' + file;
  // Only application code namespaces, never arbitrary <app>/Users/... or vendor frames.
  if (
    !/^(?:main|agent|renderer|preload)\/[A-Za-z0-9_./@-]+\.(?:[cm]?js|tsx?)$/.test(file) ||
    file.split('/').some((part) => ['', '.', '..', 'node_modules', 'vendor'].includes(part))
  )
    return undefined;
  const line = Number(match[2]);
  const column = Number(match[3]);
  if (
    !Number.isInteger(line) ||
    !Number.isInteger(column) ||
    line < 1 ||
    line > 1_000_000 ||
    column < 1 ||
    column > 1_000_000
  )
    return undefined;
  return { file, line, column };
}

/** Consumes already sanitized Pino records, never files or arbitrary metadata snapshots. */
function project(
  record: unknown,
  producer: 'main' | 'agent',
  codeNamespace?: 'main' | 'agent' | null,
): SafeLogRecord | undefined {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  const raw = record as Record<string, unknown>;
  if (typeof raw.msg !== 'string' || !events.has(raw.msg)) return undefined;
  if (typeof raw.level !== 'string' && typeof raw.level !== 'number') return undefined;
  const levelKey = String(raw.level);
  if (!Object.hasOwn(levels, levelKey)) return undefined;
  if (
    typeof raw.time !== 'number' ||
    !Number.isFinite(raw.time) ||
    Math.abs(raw.time) > 8_640_000_000_000_000
  )
    return undefined;
  const source = producer === 'main' && raw.source === 'renderer' ? 'renderer' : producer;
  const err =
    raw.err && typeof raw.err === 'object' && !Array.isArray(raw.err)
      ? (raw.err as Record<string, unknown>)
      : undefined;
  const frames: SafeApplicationFrame[] = [];
  if (Array.isArray(err?.stack)) {
    for (const frame of err.stack.slice(0, MAX_FRAMES)) {
      const projected = applicationFrame(frame, source, codeNamespace);
      if (projected) frames.push(projected);
    }
  }
  const candidate = {
    at: new Date(raw.time).toISOString(),
    source,
    level: levels[levelKey],
    event: raw.msg,
    ...(err
      ? {
          error: {
            type: typeof err.type === 'string' && errorTypes.has(err.type) ? err.type : 'Error',
            frames,
          },
        }
      : {}),
  };
  const parsed = safeLogRecordSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

/** One small in-memory context buffer; collection grants no upload permission. */
export function createRecentSafeLogBuffer() {
  const records: { record: SafeLogRecord; bytes: number; frames: number }[] = [];
  let bytes = 2;
  let frames = 0;
  return {
    record(
      raw: unknown,
      producer: 'main' | 'agent',
      codeNamespace?: 'main' | 'agent' | null,
    ): void {
      const record = project(raw, producer, codeNamespace);
      if (!record) return;
      const entry = {
        record,
        bytes: encoder.encode(JSON.stringify(record)).byteLength + 1,
        frames: record.error?.frames.length ?? 0,
      };
      records.push(entry);
      bytes += entry.bytes;
      frames += entry.frames;
      while (records.length > MAX_RECORDS || bytes > MAX_BYTES || frames > MAX_FRAMES) {
        const removed = records.shift()!;
        bytes -= removed.bytes;
        frames -= removed.frames;
      }
    },
    read(): SafeLogRecord[] {
      return records.map(({ record }) => ({
        ...record,
        ...(record.error
          ? {
              error: {
                type: record.error.type,
                frames: record.error.frames.map((frame) => ({ ...frame })),
              },
            }
          : {}),
      }));
    },
  };
}

const recent = createRecentSafeLogBuffer();
export const recordRecentSafeLog = recent.record;
export const readRecentSafeLogRecords = recent.read;
