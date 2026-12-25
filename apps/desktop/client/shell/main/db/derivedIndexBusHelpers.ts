import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { scanAndHashDirectoryAsync, splitDerivedChunksNative } from '@closure/native-core';
import { foldPathForDenyOrKey, isMacosSystemJunkName } from '@closure/shared-contracts';
import type {
  EmbeddingRatingScope,
  SharedEmbeddingCache,
} from '@closure/storage-engine/db/sharedEmbeddingCache';
import { materializeStoryGraphFromProjectDb } from '../graphRag/threeWayProductionBridge';

export type DerivedIndexScope = 'chapters' | 'settings' | 'project' | 'all';
export type DerivedIndexTarget = 'fts5' | 'sqlite-vec' | 'graph' | 'derived-chunks';
export type DerivedIndexPriority = 'draft' | 'finalized';

export const ALL_DERIVED_INDEX_TARGETS: readonly DerivedIndexTarget[] = Object.freeze([
  'fts5',
  'sqlite-vec',
  'graph',
  'derived-chunks',
]);

export interface DerivedIndexCoalescingMetrics {
  readonly publishedEvents: number;
  readonly coalescedEvents: number;
  readonly executedBatches: number;
  readonly dedupedTargetTriggers: number;
  readonly pendingEventCount: number;
}

export interface SourceChangedEvent {
  readonly projectDir: string;
  readonly projectId?: string;
  readonly scope: DerivedIndexScope;
  readonly targets?: readonly DerivedIndexTarget[];
  readonly chapterIds?: readonly string[];
  readonly fileRelPaths?: readonly string[];
  readonly revision?: string | number;
  readonly ratingScope?: EmbeddingRatingScope;
  readonly fileRatingScopes?: Readonly<Record<string, EmbeddingRatingScope>>;
  readonly modelSig?: string;
  readonly priority?: DerivedIndexPriority;
}

export interface FileStatWitness {
  readonly size: number;
  readonly mtimeMs: number;
}

export interface TearProofIoAdapter {
  statFile(absPath: string): Promise<FileStatWitness | null>;
  readFileUtf8(absPath: string): Promise<string>;
}

export interface DerivedChunkInput {
  readonly chunkIndex: number;
  readonly charStart: number;
  readonly charEnd: number;
  readonly text: string;
}

export interface DerivedGraphBuildContext {
  readonly projectDir: string;
  readonly projectId: string;
  readonly db: Database.Database;
  readonly generationId: number;
  readonly nextGraphGeneration: number;
  readonly dirtyUnits: number;
  readonly totalUnits: number;
  readonly signal: AbortSignal;
}

export interface DerivedIndexSnapshot {
  readonly projectDir: string;
  readonly projectId: string;
  readonly generationId: number;
  readonly graphGeneration: number;
  readonly sourceRevision: string;
  readonly ratingScope: EmbeddingRatingScope;
  readonly modelSig: string;
  readonly indexedFileCount: number;
  readonly indexedChunkCount: number;
  readonly reusedChunkVectors: number;
  readonly renamedFileReuses: number;
  readonly computedChunkVectors: number;
  readonly deferredTornFiles: readonly string[];
  readonly abandonedTornFiles: readonly string[];
  readonly dirtyUnitsSinceGraph: number;
  readonly totalUnits: number;
  readonly graphRebuildPending: boolean;
  readonly updatedAtMs: number;
}

export interface DerivedIndexBusOptions {
  readonly batchWindowMs?: number;
  readonly draftBatchWindowMs?: number;
  readonly draftMaxWaitMs?: number;
  readonly now?: () => number;
  readonly graphRebuildDirtyRatio?: number;
  readonly maxTearRetries?: number;
  readonly maxTornBatchRetries?: number;
  readonly tearRetryDelayMs?: number;
  readonly onTornFileAbandoned?: (info: {
    projectDir: string;
    fileRelPath: string;
    retries: number;
  }) => void;
  readonly defaultModelSig?: string;
  readonly embeddingCache?: SharedEmbeddingCache;
  readonly embedTexts?: (input: {
    projectDir: string;
    modelSig: string;
    ratingScope: EmbeddingRatingScope;
    texts: readonly string[];
    signal: AbortSignal;
  }) => Promise<readonly (readonly number[] | Float32Array)[]>;
  readonly rebuildGraph?: (ctx: DerivedGraphBuildContext) => Promise<void>;
  readonly splitChunks?: (content: string) => readonly DerivedChunkInput[];
  readonly io?: TearProofIoAdapter;
  readonly openDb?: (projectDir: string) => Database.Database;
  readonly onSnapshotUpdated?: (snapshot: DerivedIndexSnapshot) => void;
  readonly onTargetsCoalesced?: (info: {
    projectDir: string;
    projectId: string;
    generationId: number;
    targets: readonly DerivedIndexTarget[];
    coalescedEventCount: number;
    fileRelPaths: readonly string[];
  }) => void;
}

export type TearProofReadResult =
  | { status: 'ok'; content: string; stat: FileStatWitness; attempts: number }
  | { status: 'missing'; attempts: number }
  | { status: 'torn'; attempts: number };

export const defaultIoAdapter: TearProofIoAdapter = {
  async statFile(absPath: string): Promise<FileStatWitness | null> {
    try {
      const info = await stat(absPath);
      if (!info.isFile()) return null;
      return { size: info.size, mtimeMs: info.mtimeMs };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  readFileUtf8(absPath: string): Promise<string> {
    return readFile(absPath, 'utf8');
  },
};

export function normalizeProjectKey(projectDir: string): string {
  return foldPathForDenyOrKey(path.resolve(projectDir.trim()));
}

export function toPosixRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal.throwIfAborted();
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('derived-index-bus/aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('derived-index-bus/aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function defaultSplitDerivedChunks(content: string): DerivedChunkInput[] {
  return splitDerivedChunksNative(content);
}

export async function readFileTearProof(
  absPath: string,
  io: TearProofIoAdapter,
  options: { maxRetries: number; retryDelayMs: number; signal: AbortSignal },
): Promise<TearProofReadResult> {
  const maxAttempts = Math.max(1, options.maxRetries + 1);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    options.signal.throwIfAborted();
    const before = await io.statFile(absPath);
    if (!before) return { status: 'missing', attempts: attempt };
    let content: string;
    try {
      content = await io.readFileUtf8(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { status: 'missing', attempts: attempt };
      }
      throw error;
    }
    options.signal.throwIfAborted();
    const after = await io.statFile(absPath);
    if (!after) return { status: 'missing', attempts: attempt };
    if (before.size === after.size && before.mtimeMs === after.mtimeMs) {
      return { status: 'ok', content, stat: after, attempts: attempt };
    }
    if (attempt < maxAttempts) {
      await sleepAbortable(options.retryDelayMs * attempt, options.signal);
    }
  }
  return { status: 'torn', attempts: maxAttempts };
}

export async function discoverProjectSourceFilesAsync(
  projectDir: string,
  scopes: ReadonlySet<DerivedIndexScope>,
): Promise<string[]> {
  const includeAll = scopes.has('all') || scopes.has('project');
  const includeDirs: string[] = [];
  if (includeAll || scopes.has('chapters')) includeDirs.push('chapters');
  if (includeAll || scopes.has('settings')) includeDirs.push('settings');
  if (includeDirs.length === 0) return [];
  const scanned = await scanAndHashDirectoryAsync({
    rootDir: projectDir,
    includeDirs,
    extensions: ['.md'],
    computeSha256: false,
  });
  return scanned.map((entry) => toPosixRel(entry.relPath));
}

export function discoverProjectSourceFiles(
  projectDir: string,
  scopes: ReadonlySet<DerivedIndexScope>,
): string[] {
  const includeAll = scopes.has('all') || scopes.has('project');
  const includeChapters = includeAll || scopes.has('chapters');
  const includeSettings = includeAll || scopes.has('settings');
  const files: string[] = [];

  const scanDir = (relDir: string): void => {
    const absDir = path.join(projectDir, relDir);
    if (!existsSync(absDir)) return;
    const entries = readdirSync(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isSymbolicLink() || isMacosSystemJunkName(ent.name)) continue;
      const rel = `${relDir}/${ent.name}`;
      if (ent.isDirectory()) {
        scanDir(rel);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        files.push(toPosixRel(rel));
      }
    }
  };

  if (includeChapters) scanDir('chapters');
  if (includeSettings) scanDir('settings');
  files.sort();
  return files;
}

export function deriveChapterIdFromRelPath(fileRelPath: string): string | null {
  const norm = toPosixRel(fileRelPath);
  if (!norm.startsWith('chapters/')) return null;
  const base = path.posix.basename(norm);
  return base.replace(/\.md$/i, '') || null;
}

export function defaultMaterializeGraph(ctx: DerivedGraphBuildContext): void {
  const { db, projectId, generationId, nextGraphGeneration } = ctx;
  const files = db
    .prepare(
      'SELECT file_rel_path, chapter_id, rating_scope FROM derived_index_files WHERE generation_id = ?',
    )
    .all(generationId) as Array<{
    file_rel_path: string;
    chapter_id: string | null;
    rating_scope: EmbeddingRatingScope;
  }>;

  const now = Date.now();
  const tx = db.transaction(() => {
    const insertNode = db.prepare(
      `INSERT OR REPLACE INTO project_graph_nodes (
         graph_generation, node_id, project_id, label, name, rating_scope, properties_json, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const f of files) {
      const nodeId = `file:${f.file_rel_path}`;
      const label = f.chapter_id ? 'Chapter' : 'Setting';
      const name = f.chapter_id ?? path.posix.basename(f.file_rel_path, '.md');
      insertNode.run(
        nextGraphGeneration,
        nodeId,
        projectId,
        label,
        name,
        f.rating_scope,
        JSON.stringify({ fileRelPath: f.file_rel_path }),
        now,
      );
    }
    db.prepare(
      'UPDATE project_meta SET graph_generation = ?, updated_at_ms = ? WHERE singleton = 1',
    ).run(nextGraphGeneration, now);
    db.prepare(
      'UPDATE derived_index_generations SET graph_generation = ? WHERE generation_id = ?',
    ).run(nextGraphGeneration, generationId);
  });
  tx();
  try {
    materializeStoryGraphFromProjectDb(ctx);
  } catch {
    // Best-effort StoryGraph v2 edge materialization; never breaks core derived index commit.
  }
}

export interface StagedDerivedChunk {
  chunkKey: string;
  fileRelPath: string;
  chapterId: string | null;
  chunkIndex: number;
  charStart: number;
  charEnd: number;
  normalizedChunkHash: string;
  ratingScope: EmbeddingRatingScope;
  text: string;
  embeddingBlob: Buffer | null;
  embeddingDim: number;
}

export interface StagedDerivedFile {
  fileRelPath: string;
  chapterId: string | null;
  contentHash: string;
  sizeBytes: number;
  mtimeMs: number;
  ratingScope: EmbeddingRatingScope;
  chunks: StagedDerivedChunk[];
}

export interface PrevFileRow {
  file_rel_path: string;
  content_hash: string;
  size_bytes: number;
  mtime_ms: number;
  rating_scope: EmbeddingRatingScope;
}

export interface PrevChunkRow {
  chunk_index: number;
  char_start: number;
  char_end: number;
  normalized_chunk_hash: string;
  rating_scope: EmbeddingRatingScope;
  text_content: string;
  embedding_blob: Buffer | null;
  embedding_dim: number;
}

export function loadPrevChunksForTornFallback(
  db: Database.Database,
  prevGenerationId: number,
  relPath: string,
): PrevChunkRow[] {
  return db
    .prepare(
      `SELECT chunk_index, char_start, char_end, normalized_chunk_hash, rating_scope, text_content, embedding_blob, embedding_dim
       FROM derived_index_chunks
       WHERE generation_id = ? AND file_rel_path = ?
       ORDER BY chunk_index ASC`,
    )
    .all(prevGenerationId, relPath) as PrevChunkRow[];
}

export function buildTornFallbackStagedFile(
  db: Database.Database,
  prevGenerationId: number,
  nextGenerationId: number,
  relPath: string,
  prevFile: PrevFileRow,
): StagedDerivedFile {
  const prevChunks = loadPrevChunksForTornFallback(db, prevGenerationId, relPath);
  const chapterId = deriveChapterIdFromRelPath(relPath);
  return {
    fileRelPath: relPath,
    chapterId,
    contentHash: prevFile.content_hash,
    sizeBytes: prevFile.size_bytes,
    mtimeMs: prevFile.mtime_ms,
    ratingScope: prevFile.rating_scope,
    chunks: prevChunks.map((c) => ({
      chunkKey: `g${nextGenerationId}:${relPath}#c${c.chunk_index}`,
      fileRelPath: relPath,
      chapterId,
      chunkIndex: c.chunk_index,
      charStart: c.char_start,
      charEnd: c.char_end,
      normalizedChunkHash: c.normalized_chunk_hash,
      ratingScope: c.rating_scope ?? prevFile.rating_scope,
      text: c.text_content,
      embeddingBlob: c.embedding_blob,
      embeddingDim: c.embedding_dim,
    })),
  };
}

export function commitDerivedGenerationTx(
  db: Database.Database,
  input: {
    projectId: string;
    revision: string;
    modelSig: string;
    prevGenerationId: number;
    nextGenerationId: number;
    currentGraphGeneration: number;
    dirtyUnits: number;
    stagedFiles: readonly StagedDerivedFile[];
    now: number;
  },
): void {
  const { projectId, revision, modelSig, prevGenerationId, nextGenerationId } = input;
  const { currentGraphGeneration, dirtyUnits, stagedFiles, now } = input;

  const commitTx = db.transaction(() => {
    db.prepare(
      `INSERT INTO derived_index_generations (
         generation_id, project_id, status, source_revision, dirty_chapter_count,
         total_chapter_count, graph_generation, created_at_ms, activated_at_ms
       ) VALUES (?, ?, 'building', ?, ?, ?, ?, ?, NULL)`,
    ).run(
      nextGenerationId,
      projectId,
      revision,
      dirtyUnits,
      stagedFiles.length,
      currentGraphGeneration,
      now,
    );

    db.prepare('DELETE FROM derived_index_files').run();
    const insertFile = db.prepare(
      `INSERT INTO derived_index_files (
         file_rel_path, project_id, chapter_id, content_hash, size_bytes, mtime_ms,
         rating_scope, generation_id, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertChunk = db.prepare(
      `INSERT INTO derived_index_chunks (
         chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
         char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
         text_content, embedding_blob, embedding_dim, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const file of stagedFiles) {
      insertFile.run(
        file.fileRelPath,
        projectId,
        file.chapterId,
        file.contentHash,
        file.sizeBytes,
        file.mtimeMs,
        file.ratingScope,
        nextGenerationId,
        now,
      );
      for (const chunk of file.chunks) {
        insertChunk.run(
          chunk.chunkKey,
          projectId,
          nextGenerationId,
          chunk.fileRelPath,
          chunk.chapterId,
          chunk.chunkIndex,
          chunk.charStart,
          chunk.charEnd,
          chunk.normalizedChunkHash,
          modelSig,
          chunk.ratingScope,
          chunk.text,
          chunk.embeddingBlob,
          chunk.embeddingDim,
          now,
        );
      }
    }

    if (prevGenerationId > 0) {
      db.prepare(
        `UPDATE derived_index_generations SET status = 'superseded' WHERE generation_id = ? AND status = 'active'`,
      ).run(prevGenerationId);
    }
    db.prepare(
      `UPDATE derived_index_generations SET status = 'active', activated_at_ms = ? WHERE generation_id = ?`,
    ).run(now, nextGenerationId);
    db.prepare(
      `UPDATE project_meta SET active_generation = ?, project_id = COALESCE(NULLIF(?, ''), project_id), updated_at_ms = ? WHERE singleton = 1`,
    ).run(nextGenerationId, projectId, now);

    if (nextGenerationId > 2) {
      db.prepare('DELETE FROM derived_index_chunks WHERE generation_id < ?').run(
        nextGenerationId - 1,
      );
    }
  });
  commitTx();
}
