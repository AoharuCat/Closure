import { opendir, open, stat } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  buildLineStarts,
  checkAborted,
  locateLineAndColumn,
  runDocChunkStats,
  runStaticProseLint,
  type DocChunkStatsInput,
  type DocChunkStatsResult,
  type DocHeadingStat,
  type StaticProseLintInput,
  type StaticProseLintIssue,
  type StaticProseLintLevel,
  type StaticProseLintResult,
  type StaticProseLintSeverity,
} from './computeWorkerKernels';

export {
  runDocChunkStats,
  runStaticProseLint,
  type DocChunkStatsInput,
  type DocChunkStatsResult,
  type DocHeadingStat,
  type StaticProseLintInput,
  type StaticProseLintIssue,
  type StaticProseLintLevel,
  type StaticProseLintResult,
  type StaticProseLintSeverity,
};

export type ComputeTaskKind = 'fs-bfs-search' | 'doc-chunk-stats' | 'static-prose-lint';

export interface FsBfsSearchInput {
  readonly rootDir: string;
  readonly query: string;
  readonly caseSensitive?: boolean;
  readonly useRegex?: boolean;
  readonly extensions?: readonly string[];
  readonly excludeDirs?: readonly string[];
  readonly maxDepth?: number;
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly maxMatches?: number;
  readonly contextChars?: number;
  readonly chunkBytes?: number;
}

export interface FsBfsSearchMatch {
  readonly relPath: string;
  readonly line: number;
  readonly column: number;
  readonly matchText: string;
  readonly snippet: string;
}

export interface FsBfsSearchResult {
  readonly rootDir: string;
  readonly query: string;
  readonly scannedDirs: number;
  readonly scannedFiles: number;
  readonly skippedFiles: number;
  readonly truncated: boolean;
  readonly matches: readonly FsBfsSearchMatch[];
  readonly elapsedMs: number;
}

export interface ComputeTaskInputMap {
  'fs-bfs-search': FsBfsSearchInput;
  'doc-chunk-stats': DocChunkStatsInput;
  'static-prose-lint': StaticProseLintInput;
}

export interface ComputeTaskResultMap {
  'fs-bfs-search': FsBfsSearchResult;
  'doc-chunk-stats': DocChunkStatsResult;
  'static-prose-lint': StaticProseLintResult;
}

export type ComputeWorkerRequestMessage =
  | {
      readonly type: 'task';
      readonly id: string;
      readonly kind: ComputeTaskKind;
      readonly payload: ComputeTaskInputMap[ComputeTaskKind];
    }
  | { readonly type: 'cancel'; readonly id: string }
  | { readonly type: 'ping'; readonly id: string }
  | { readonly type: 'shutdown' };

export type ComputeWorkerResponseMessage =
  | { readonly type: 'result'; readonly id: string; readonly ok: true; readonly result: unknown }
  | {
      readonly type: 'result';
      readonly id: string;
      readonly ok: false;
      readonly error: string;
      readonly code?: string;
    }
  | { readonly type: 'pong'; readonly id: string; readonly ts: number }
  | { readonly type: 'shutdown-ack' }
  | { readonly type: 'ready' };

const DEFAULT_EXCLUDED_DIRS = new Set([
  '.git',
  '.closure',
  '.orison',
  'node_modules',
  'dist',
  '.turbo',
  '__MACOSX',
]);

const DEFAULT_SEARCH_EXTENSIONS = new Set(['.md', '.txt', '.yaml', '.yml', '.json', '.jsonl']);

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function readTextBounded(
  absPath: string,
  maxBytes: number,
  chunkBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const fh = await open(absPath, 'r');
  try {
    const chunks: Buffer[] = [];
    let totalRead = 0;
    const readSize = Math.max(4096, Math.min(chunkBytes, maxBytes));
    const scratch = Buffer.allocUnsafe(readSize);
    while (totalRead < maxBytes) {
      checkAborted(signal);
      const toRead = Math.min(readSize, maxBytes - totalRead);
      const { bytesRead } = await fh.read(scratch, 0, toRead, totalRead);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
      totalRead += bytesRead;
    }
    return Buffer.concat(chunks, totalRead).toString('utf8');
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Non-blocking async bounded BFS directory text search using `fs.promises.opendir`.
 * Skips symlinks and protected internal metadata directories; yields periodically to keep
 * the host event loop responsive and honor cancellation promptly.
 */
export async function runFsBfsSearch(
  input: FsBfsSearchInput,
  signal?: AbortSignal,
): Promise<FsBfsSearchResult> {
  const startedAt = performance.now();
  checkAborted(signal);

  const rootDir = path.resolve(input.rootDir);
  const query = input.query ?? '';
  if (!query) {
    return {
      rootDir,
      query,
      scannedDirs: 0,
      scannedFiles: 0,
      skippedFiles: 0,
      truncated: false,
      matches: [],
      elapsedMs: performance.now() - startedAt,
    };
  }

  const maxDepth = Math.max(0, Math.min(32, Math.floor(input.maxDepth ?? 8)));
  const maxFiles = Math.max(1, Math.min(50_000, Math.floor(input.maxFiles ?? 5_000)));
  const maxFileBytes = Math.max(
    1024,
    Math.min(32 * 1024 * 1024, Math.floor(input.maxFileBytes ?? 4 * 1024 * 1024)),
  );
  const maxMatches = Math.max(1, Math.min(5_000, Math.floor(input.maxMatches ?? 200)));
  const contextChars = Math.max(12, Math.min(200, Math.floor(input.contextChars ?? 48)));
  const chunkBytes = Math.max(
    8192,
    Math.min(512 * 1024, Math.floor(input.chunkBytes ?? 64 * 1024)),
  );
  const caseSensitive = input.caseSensitive === true;

  const allowedExts =
    input.extensions && input.extensions.length > 0
      ? new Set(
          input.extensions.map((e) =>
            e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`,
          ),
        )
      : DEFAULT_SEARCH_EXTENSIONS;
  const excludedDirs = new Set(DEFAULT_EXCLUDED_DIRS);
  for (const d of input.excludeDirs ?? []) excludedDirs.add(d);

  const regex = input.useRegex ? new RegExp(query, caseSensitive ? 'g' : 'gi') : null;
  const needle = caseSensitive ? query : query.toLowerCase();

  const queue: Array<{ absDir: string; relDir: string; depth: number }> = [
    { absDir: rootDir, relDir: '', depth: 0 },
  ];
  const matches: FsBfsSearchMatch[] = [];
  let scannedDirs = 0;
  let scannedFiles = 0;
  let skippedFiles = 0;
  let truncated = false;

  while (queue.length > 0) {
    checkAborted(signal);
    const current = queue.shift()!;
    scannedDirs += 1;

    let dirHandle: Awaited<ReturnType<typeof opendir>> | null = null;
    try {
      dirHandle = await opendir(current.absDir);
      for await (const dirent of dirHandle) {
        checkAborted(signal);
        if (dirent.isSymbolicLink()) {
          skippedFiles += 1;
          continue;
        }
        const name = dirent.name;
        if (dirent.isDirectory()) {
          if (excludedDirs.has(name) || current.depth >= maxDepth) continue;
          queue.push({
            absDir: path.join(current.absDir, name),
            relDir: current.relDir ? `${current.relDir}/${name}` : name,
            depth: current.depth + 1,
          });
          continue;
        }
        if (!dirent.isFile()) continue;
        const ext = path.extname(name).toLowerCase();
        if (!allowedExts.has(ext)) {
          skippedFiles += 1;
          continue;
        }
        if (scannedFiles >= maxFiles || matches.length >= maxMatches) {
          truncated = true;
          break;
        }

        const absFile = path.join(current.absDir, name);
        let fileSize = 0;
        try {
          const info = await stat(absFile);
          if (!info.isFile()) continue;
          fileSize = info.size;
        } catch {
          skippedFiles += 1;
          continue;
        }
        if (fileSize === 0 || fileSize > maxFileBytes) {
          skippedFiles += 1;
          continue;
        }

        scannedFiles += 1;
        const text = await readTextBounded(
          absFile,
          Math.min(fileSize, maxFileBytes),
          chunkBytes,
          signal,
        );
        const relPath = current.relDir ? `${current.relDir}/${name}` : name;

        if (regex) {
          regex.lastIndex = 0;
          let lineStarts: number[] | null = null;
          let m: RegExpExecArray | null;
          while ((m = regex.exec(text)) !== null) {
            if (m[0].length === 0) {
              regex.lastIndex += 1;
              continue;
            }
            if (!lineStarts) lineStarts = buildLineStarts(text);
            const loc = locateLineAndColumn(lineStarts, m.index);
            const start = Math.max(0, m.index - contextChars);
            const end = Math.min(text.length, m.index + m[0].length + contextChars);
            matches.push({
              relPath,
              line: loc.line,
              column: loc.column,
              matchText: m[0],
              snippet: text.slice(start, end).replace(/\r?\n/g, ' '),
            });
            if (matches.length >= maxMatches) {
              truncated = true;
              break;
            }
          }
        } else {
          const haystack = caseSensitive ? text : text.toLowerCase();
          let searchFrom = 0;
          let lineStarts: number[] | null = null;
          while (searchFrom < haystack.length) {
            const idx = haystack.indexOf(needle, searchFrom);
            if (idx === -1) break;
            if (!lineStarts) lineStarts = buildLineStarts(text);
            const loc = locateLineAndColumn(lineStarts, idx);
            const start = Math.max(0, idx - contextChars);
            const end = Math.min(text.length, idx + needle.length + contextChars);
            matches.push({
              relPath,
              line: loc.line,
              column: loc.column,
              matchText: text.slice(idx, idx + needle.length),
              snippet: text.slice(start, end).replace(/\r?\n/g, ' '),
            });
            if (matches.length >= maxMatches) {
              truncated = true;
              break;
            }
            searchFrom = idx + Math.max(1, needle.length);
          }
        }

        if (scannedFiles % 64 === 0) await yieldMacrotask();
        if (truncated) break;
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      skippedFiles += 1;
    } finally {
      if (dirHandle) {
        try {
          await dirHandle.close();
        } catch {
          /* already closed by for-await */
        }
      }
    }
    if (truncated) break;
  }

  return {
    rootDir,
    query,
    scannedDirs,
    scannedFiles,
    skippedFiles,
    truncated,
    matches,
    elapsedMs: performance.now() - startedAt,
  };
}

/** Unified pure task dispatcher shared by Electron utilityProcess, Node worker_threads, and in-process fallback. */
export async function executeComputeTask<K extends ComputeTaskKind>(
  kind: K,
  payload: ComputeTaskInputMap[K],
  signal?: AbortSignal,
): Promise<ComputeTaskResultMap[K]> {
  switch (kind) {
    case 'fs-bfs-search':
      return (await runFsBfsSearch(payload as FsBfsSearchInput, signal)) as ComputeTaskResultMap[K];
    case 'doc-chunk-stats':
      return runDocChunkStats(payload as DocChunkStatsInput, signal) as ComputeTaskResultMap[K];
    case 'static-prose-lint':
      return runStaticProseLint(payload as StaticProseLintInput, signal) as ComputeTaskResultMap[K];
    default: {
      const exhaustive: never = kind;
      throw new Error(`compute-worker/unsupported-task:${String(exhaustive)}`);
    }
  }
}
