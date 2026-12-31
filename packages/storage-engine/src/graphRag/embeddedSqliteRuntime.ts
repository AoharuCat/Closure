import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '../db';
import { getLoadablePath } from '@photostructure/sqlite-vec';
import {
  type Json,
  type SdkNwmCallbackRequest,
  type SdkNwmCallbackResult,
  type SdkNwmChunk,
  type SdkNwmCommand,
  type SdkNwmError,
  type SdkNwmOperationResult,
  type SdkNwmProjection,
  type SdkNwmRuntimeConfig,
  type SdkNwmRuntimeStatus,
  type SdkNwmViewBinding,
} from '@closure/shared-contracts';
import {
  SDK_NWM_ENGINE_VERSION,
  sdkNwmCommandSchema,
  sdkNwmRuntimeConfigSchema,
} from '@closure/shared-contracts/server';
import { canonicalJsonString } from '@closure/shell-core/core/storeRuntimeCore';
import {
  buildEntityEmbedText,
  buildRelationFactText,
  resolveGraphBuildVectors,
} from './vectorReuseLookup';

export const SDK_NWM_BUILD_COMPLETE_MARKER = '__closure_sdk_nwm_build_complete__' as const;
export const SDK_NWM_GRAPH_PREFIX = 'sdk_nwm_' as const;
export const SDK_NWM_GRAPH_NAME_PATTERN = /^sdk_nwm_[a-z0-9_]+$/;
export const SDK_NWM_RRF_K = 60;
/** LocalEmbedding (`prepareInputs` in `localEmbedding/recipe.ts`) enforces 1..8 samples per batch. */
export const SDK_NWM_EMBED_BATCH_SIZE = 8;

export class SdkNwmRuntimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly effect: SdkNwmError['effect'] = 'none',
  ) {
    super(message);
    this.name = 'SdkNwmRuntimeError';
  }
}

/** Main-owned live capabilities, never deserialized from a renderer DTO. */
export interface SdkNwmOperationAuthority {
  readonly signal: AbortSignal;
  /** Main-only live reference (never serialized) declaring that both `revalidate()` and `assertCurrent()` cover this exact `NarrativeReadScope` instance. */
  readonly revalidatedScope?: object;
  revalidate(): Promise<void>;
  assertCurrent(): void;
  callback(
    request: SdkNwmCallbackRequest,
    context: {
      operationId: string;
      callbackId: string;
      command: SdkNwmCommand;
      signal: AbortSignal;
    },
  ): Promise<SdkNwmCallbackResult>;
}

export interface EmbeddedSqliteGraphRuntimeOptions {
  /** Path to `graphs.sqlite` or `':memory:'` for isolated in-memory tests. */
  dbPath: string;
  config: SdkNwmRuntimeConfig;
  /** Optional direct embedder for standalone engine tests calling `execute(command, signal)`. */
  embed?: (input: {
    role: 'query' | 'document';
    texts: readonly string[];
    signal: AbortSignal;
  }) => Promise<readonly (readonly number[])[]>;
  /** Optional test hook invoked inside the SQLite build transaction just before writing the completion marker. */
  onBeforeBuildCommit?: (graphName: string, db: Database.Database) => void;
  /** Optional test toggle to force pure TS cosine fallback even when sqlite-vec is installed. */
  disableSqliteVec?: boolean;
}

export interface SdkNwmRetrieveSourceItem {
  id: string;
  content: string;
  score: number;
  metadata: Record<string, unknown>;
}

export type SdkNwmNeighborTuple = [
  srcLabels: string[],
  srcProps: Record<string, unknown>,
  relType: string,
  relProps: Record<string, unknown>,
  dstLabels: string[],
  dstProps: Record<string, unknown>,
];

const EMBEDDED_GRAPH_SCHEMA = `
CREATE TABLE IF NOT EXISTS graph_meta (
  graph_name TEXT PRIMARY KEY, completion_marker TEXT NOT NULL, binding_json TEXT NOT NULL,
  projection_hash TEXT NOT NULL, embedding_dimension INTEGER NOT NULL, built_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  graph_name TEXT NOT NULL, chunk_id TEXT NOT NULL, doc_id TEXT NOT NULL, doc_index INTEGER NOT NULL,
  content TEXT NOT NULL, metadata_json TEXT NOT NULL, closure_chunk_json TEXT NOT NULL,
  embedding_blob BLOB NOT NULL, PRIMARY KEY (graph_name, chunk_id), UNIQUE (graph_name, doc_index)
);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  graph_name UNINDEXED, chunk_id UNINDEXED, content, cjk_tokens, tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS entities (
  graph_name TEXT NOT NULL, label TEXT NOT NULL, name TEXT NOT NULL, entity_id TEXT NOT NULL,
  properties_json TEXT NOT NULL, embedding_blob BLOB NOT NULL, PRIMARY KEY (graph_name, label, name)
);
CREATE INDEX IF NOT EXISTS idx_entities_graph_id ON entities (graph_name, entity_id);
CREATE TABLE IF NOT EXISTS chunk_mentions (
  graph_name TEXT NOT NULL, doc_index INTEGER NOT NULL, chunk_id TEXT NOT NULL,
  entity_label TEXT NOT NULL, entity_name TEXT NOT NULL, entity_id TEXT NOT NULL,
  properties_json TEXT NOT NULL, PRIMARY KEY (graph_name, doc_index, entity_label, entity_name)
);
CREATE INDEX IF NOT EXISTS idx_chunk_mentions_entity ON chunk_mentions (graph_name, entity_label, entity_name);
CREATE TABLE IF NOT EXISTS relations (
  graph_name TEXT NOT NULL, relation_id TEXT NOT NULL, source_name TEXT NOT NULL,
  source_label TEXT NOT NULL, relation_type TEXT NOT NULL, target_name TEXT NOT NULL,
  target_label TEXT NOT NULL, properties_json TEXT NOT NULL, fact_text TEXT NOT NULL,
  doc_index INTEGER NOT NULL, embedding_blob BLOB NOT NULL, PRIMARY KEY (graph_name, relation_id)
);
CREATE INDEX IF NOT EXISTS idx_relations_graph_endpoints ON relations (graph_name, source_name, target_name);
`;

const fileWriteLocks = new Map<string, Promise<void>>();
const EMBEDDED_GRAPH_TABLES = [
  'graph_meta',
  'chunks',
  'chunks_fts',
  'entities',
  'chunk_mentions',
  'relations',
] as const;

function deleteGraphRows(db: Database.Database, graphName: string): number {
  let deleted = 0;
  for (const table of EMBEDDED_GRAPH_TABLES)
    deleted += db.prepare(`DELETE FROM ${table} WHERE graph_name = ?`).run(graphName).changes;
  return deleted;
}

function normalizeGraphDbLockKey(dbPath: string): string {
  return process.platform === 'win32' ? path.resolve(dbPath).toLowerCase() : path.resolve(dbPath);
}

export async function pruneSdkNwmGraphsInSqliteFile(
  dbPath: string,
  graphNames: readonly string[],
): Promise<string[]> {
  const valid = [...new Set(graphNames.filter((n) => SDK_NWM_GRAPH_NAME_PATTERN.test(n)))];
  if (valid.length === 0 || dbPath === ':memory:' || !existsSync(dbPath)) return [];
  return withFileLock(normalizeGraphDbLockKey(dbPath), async () => {
    if (!existsSync(dbPath)) return [];
    const db = openManagedSqliteDatabase(dbPath, { synchronous: 'NORMAL' });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='graph_meta'").get())
        return [];
      return db
        .transaction(() => valid.filter((name) => deleteGraphRows(db, name) > 0))
        .immediate();
    } finally {
      db.close();
    }
  });
}

function withFileLock<T>(lockKey: string, work: () => Promise<T>): Promise<T> {
  const prev = fileWriteLocks.get(lockKey) ?? Promise.resolve();
  const next = prev.then(work, work);
  const tracked = next.then(
    () => undefined,
    () => undefined,
  );
  fileWriteLocks.set(lockKey, tracked);
  void tracked.finally(() => {
    if (fileWriteLocks.get(lockKey) === tracked) {
      fileWriteLocks.delete(lockKey);
    }
  });
  return next;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function validateSdkNwmGraphName(graphName: string): string {
  if (!SDK_NWM_GRAPH_NAME_PATTERN.test(graphName)) {
    throw new SdkNwmRuntimeError(
      'invalid-graph-name',
      `Invalid graph_name "${graphName}"; must match /^sdk_nwm_[a-z0-9_]+$/`,
      'none',
    );
  }
  return graphName;
}

export function deriveSdkNwmGraphName(ownerId: string, binding: SdkNwmViewBinding): string {
  const ownerDigest = sha256Hex(canonicalJsonString(ownerId as Json)).slice(0, 16);
  const bindingDigest = sha256Hex(canonicalJsonString(binding as unknown as Json)).slice(0, 32);
  return validateSdkNwmGraphName(`${SDK_NWM_GRAPH_PREFIX}${ownerDigest}_${bindingDigest}`);
}

function resolveSqliteVecExtensionPath(): string | null {
  try {
    const primary = getLoadablePath();
    if (primary && existsSync(primary)) return primary;
  } catch {
    // Fall through to packaged resource path check.
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (!resourcesPath) return null;
  const ext =
    process.platform === 'win32'
      ? 'dll'
      : process.platform === 'darwin'
        ? 'dylib'
        : process.platform === 'linux'
          ? 'so'
          : null;
  if (!ext) return null;
  let dir = `${process.platform}-${process.arch}`;
  if (process.platform === 'linux') {
    try {
      if (readdirSync('/lib').some((f) => f.startsWith('ld-musl-'))) {
        dir = `linux-${process.arch}-musl`;
      }
    } catch {
      // Standard glibc Linux layout.
    }
  }
  const packaged = path.join(
    resourcesPath,
    'app.asar.unpacked',
    'node_modules',
    '@photostructure',
    'sqlite-vec',
    'dist',
    dir,
    `vec0.${ext}`,
  );
  return existsSync(packaged) ? packaged : null;
}

function tryLoadSqliteVecOnConnection(db: Database.Database): boolean {
  const candidate = resolveSqliteVecExtensionPath();
  if (!candidate) return false;
  try {
    db.loadExtension(candidate);
    const probe = Buffer.from(new Float32Array([1]).buffer);
    const row = db.prepare('SELECT vec_distance_cosine(?, ?) AS d').get(probe, probe) as
      | { d: number | null }
      | undefined;
    return typeof row?.d === 'number' && Number.isFinite(row.d);
  } catch {
    return false;
  }
}

export function float32VectorToBlob(vector: readonly number[], expectedDimension: number): Buffer {
  if (!Array.isArray(vector) || vector.length !== expectedDimension) {
    throw new SdkNwmRuntimeError(
      'embedding-dimension-mismatch',
      `Expected embedding dimension ${expectedDimension}, received ${Array.isArray(vector) ? vector.length : 'non-array'}`,
      'none',
    );
  }
  const f32 = new Float32Array(expectedDimension);
  for (let i = 0; i < expectedDimension; i++) {
    const v = vector[i]!;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new SdkNwmRuntimeError('invalid-vector', 'Embedding contains non-finite value', 'none');
    }
    f32[i] = v;
  }
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function blobToFloat32Vector(blob: Buffer, expectedDimension: number): Float32Array {
  if (blob.byteLength !== expectedDimension * 4) {
    throw new SdkNwmRuntimeError(
      'embedding-dimension-mismatch',
      `Stored embedding byteLength ${blob.byteLength} does not match expected ${expectedDimension * 4}`,
      'none',
    );
  }
  if (blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, expectedDimension);
  }
  const aligned = new Uint8Array(blob.byteLength);
  aligned.set(blob);
  return new Float32Array(aligned.buffer, 0, expectedDimension);
}

export function exactCosineSimilarity(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < n; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const raw = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  if (!Number.isFinite(raw)) return 0;
  return Math.max(-1, Math.min(1, raw));
}

/** Build space-separated CJK unigram + bigram tokens so FTS5 `unicode61` indexes CJK phrases accurately. */
export function buildCjkFtsTokens(text: string): string {
  const runs = text.match(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,
  );
  if (!runs || runs.length === 0) return '';
  const tokens: string[] = [];
  for (const run of runs) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length; i++) {
      tokens.push(chars[i]!);
      if (i + 1 < chars.length) {
        tokens.push(chars[i]! + chars[i + 1]!);
      }
    }
  }
  return tokens.join(' ');
}

function extractLexicalTerms(query: string): { ftsTokens: string[]; exactPhrases: string[] } {
  const trimmed = query.trim();
  if (!trimmed) return { ftsTokens: [], exactPhrases: [] };

  const ftsSet = new Set<string>();
  const phraseSet = new Set<string>([trimmed]);

  const wordMatches = trimmed.match(/[a-zA-Z0-9_]{2,}/g) ?? [];
  for (const w of wordMatches) {
    const lower = w.toLowerCase();
    ftsSet.add(lower);
    phraseSet.add(lower);
  }

  const cjkRuns =
    trimmed.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ??
    [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    if (chars.length >= 2) {
      phraseSet.add(run);
      for (let i = 0; i + 1 < chars.length; i++) {
        const bg = chars[i]! + chars[i + 1]!;
        ftsSet.add(bg);
        phraseSet.add(bg);
      }
    } else if (chars.length === 1) {
      ftsSet.add(chars[0]!);
      phraseSet.add(chars[0]!);
    }
  }

  return {
    ftsTokens: [...ftsSet].slice(0, 48),
    exactPhrases: [...phraseSet].filter((s) => s.length > 0),
  };
}

function buildFtsMatchExpression(tokens: readonly string[]): string | null {
  const escaped = tokens
    .map((t) => t.replace(/"/g, '').trim())
    .filter((t) => t.length > 0)
    .map((t) => `"${t}"`);
  if (escaped.length === 0) return null;
  return escaped.join(' OR ');
}

interface MergedEntityPlan {
  label: string;
  name: string;
  entityId: string;
  memberIds: string[];
  subjectIds: string[];
  descriptions: string[];
  chunkHostIds: string[];
  mergedDescription: string;
  embedText: string;
}

function isOperationAuthority(
  input: SdkNwmOperationAuthority | AbortSignal | undefined,
): input is SdkNwmOperationAuthority {
  return Boolean(
    input && typeof input === 'object' && 'callback' in input && 'revalidate' in input,
  );
}

/**
 * Built-in embedded SQLite (`better-sqlite3` + `sqlite-vec` + `FTS5`) story-world graph engine.
 * Zero external Python process, zero external FalkorDB port, 100% atomic & provenance-verified.
 */
export class EmbeddedSqliteGraphRuntime {
  private db?: Database.Database;
  private current: SdkNwmRuntimeStatus = { state: 'stopped' };
  private closingPromise?: Promise<void>;
  private vecAccelerated = false;
  private readonly config: SdkNwmRuntimeConfig;
  private readonly dbPath: string;
  private readonly lockKey: string;
  private readonly graphLocks = new Map<string, Promise<void>>();
  private readonly activeCallbacks = new Set<Promise<unknown>>();
  private readonly activeAborts = new Set<AbortController>();

  constructor(private readonly options: EmbeddedSqliteGraphRuntimeOptions) {
    if (!options.dbPath || (options.dbPath !== ':memory:' && !path.isAbsolute(options.dbPath))) {
      throw new Error('sdk-nwm/absolute-runtime-paths-required');
    }
    this.dbPath = options.dbPath;
    this.lockKey =
      options.dbPath === ':memory:'
        ? `:memory:${randomUUID()}`
        : normalizeGraphDbLockKey(options.dbPath);
    this.config = sdkNwmRuntimeConfigSchema.parse(options.config);
  }

  get status(): SdkNwmRuntimeStatus {
    return { ...this.current };
  }

  getStatus(): SdkNwmRuntimeStatus {
    return this.status;
  }

  async start(): Promise<void> {
    if (this.closingPromise) {
      throw new Error('sdk-nwm/runtime-closing');
    }
    if (this.current.state === 'ready' && this.db?.open) {
      return;
    }
    if (this.current.state === 'failed') {
      throw new SdkNwmRuntimeError('runtime-failed', this.current.error, 'none');
    }
    this.current = { state: 'starting' };
    try {
      if (this.dbPath !== ':memory:') {
        mkdirSync(path.dirname(this.dbPath), { recursive: true });
      }
      const db = openManagedSqliteDatabase(this.dbPath, {
        synchronous: this.dbPath !== ':memory:' ? 'NORMAL' : undefined,
      });
      this.vecAccelerated = this.options.disableSqliteVec
        ? false
        : tryLoadSqliteVecOnConnection(db);
      db.exec(EMBEDDED_GRAPH_SCHEMA);
      this.db = db;
      this.current = {
        state: 'ready',
        sdkVersion: SDK_NWM_ENGINE_VERSION,
        vecAccelerated: this.vecAccelerated,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        this.db?.close();
      } catch {
        // Ignore secondary close error on failed open.
      }
      this.db = undefined;
      this.current = { state: 'failed', error: message };
      throw error instanceof SdkNwmRuntimeError
        ? error
        : new SdkNwmRuntimeError('runtime-start-failed', message, 'none');
    }
  }

  async execute(
    commandInput: SdkNwmCommand,
    authorityOrSignal?: SdkNwmOperationAuthority | AbortSignal,
    executeOptions?: { graphNameOverride?: string },
  ): Promise<SdkNwmOperationResult> {
    const command = sdkNwmCommandSchema.parse(commandInput);
    const authority = this.normalizeAuthority(authorityOrSignal);

    authority.signal.throwIfAborted();
    await authority.revalidate();
    authority.assertCurrent();

    await this.start();

    authority.signal.throwIfAborted();
    authority.assertCurrent();

    if (this.current.state !== 'ready' || !this.db?.open) {
      throw new Error('sdk-nwm/runtime-not-ready');
    }
    if (
      command.binding.projectId !== this.config.ownerId ||
      command.binding.embeddingRecipeId !== this.config.embedding.recipeId
    ) {
      throw new SdkNwmRuntimeError(
        'owner-or-recipe-mismatch',
        'sdk-nwm/owner-or-recipe-mismatch',
        'none',
      );
    }

    const graphName = executeOptions?.graphNameOverride
      ? validateSdkNwmGraphName(executeOptions.graphNameOverride)
      : deriveSdkNwmGraphName(this.config.ownerId, command.binding);

    const operationId = randomUUID();
    const opController = new AbortController();
    this.activeAborts.add(opController);
    const onAbort = () => opController.abort(authority.signal.reason);
    authority.signal.addEventListener('abort', onAbort, { once: true });
    if (authority.signal.aborted) {
      opController.abort(authority.signal.reason);
    }

    const checkLive = () => {
      if (opController.signal.aborted) {
        throw new SdkNwmRuntimeError(
          'cancelled',
          'SDK operation cancelled',
          command.method === 'build' || command.method === 'drop' ? 'unknown' : 'none',
        );
      }
      if (this.closingPromise || !this.db?.open) {
        throw new SdkNwmRuntimeError(
          'runtime-closing',
          'SDK runtime closing',
          command.method === 'build' || command.method === 'drop' ? 'unknown' : 'none',
        );
      }
      authority.assertCurrent();
    };

    try {
      const result = await this.withGraphLock(graphName, async () => {
        checkLive();
        switch (command.method) {
          case 'build':
            return await withFileLock(this.lockKey, () =>
              this.executeBuild(
                command,
                graphName,
                operationId,
                authority,
                opController.signal,
                checkLive,
              ),
            );
          case 'inspect':
            return this.executeInspect(command, graphName, checkLive);
          case 'drop':
            return await withFileLock(this.lockKey, async () =>
              this.executeDrop(command, graphName, checkLive),
            );
          case 'retrieve':
            return await this.executeRetrieve(
              command,
              graphName,
              operationId,
              authority,
              opController.signal,
              checkLive,
            );
          case 'read':
            return this.executeRead(command, graphName, checkLive);
        }
      });

      await authority.revalidate();
      checkLive();
      return result;
    } finally {
      authority.signal.removeEventListener('abort', onAbort);
      this.activeAborts.delete(opController);
    }
  }

  close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closingPromise = this.drainAndClose();
    return this.closingPromise;
  }

  private async drainAndClose(): Promise<void> {
    if (this.current.state === 'ready') {
      this.current = {
        state: 'closing',
        sdkVersion: SDK_NWM_ENGINE_VERSION,
        vecAccelerated: this.vecAccelerated,
      };
    }
    for (const controller of this.activeAborts) {
      controller.abort(new Error('sdk-nwm/runtime-closing'));
    }
    await Promise.allSettled([...this.activeCallbacks]);
    await Promise.allSettled([...this.graphLocks.values()]);
    if (this.db) {
      try {
        this.db.close();
      } finally {
        this.db = undefined;
      }
    }
    if (this.current.state !== 'failed') {
      this.current = { state: 'stopped' };
    }
  }

  private withGraphLock<T>(graphName: string, work: () => Promise<T>): Promise<T> {
    const prev = this.graphLocks.get(graphName) ?? Promise.resolve();
    const run = prev.then(work, work);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.graphLocks.set(graphName, settled);
    void settled.finally(() => {
      if (this.graphLocks.get(graphName) === settled) {
        this.graphLocks.delete(graphName);
      }
    });
    return run;
  }

  private normalizeAuthority(
    authorityOrSignal: SdkNwmOperationAuthority | AbortSignal | undefined,
  ): SdkNwmOperationAuthority {
    if (isOperationAuthority(authorityOrSignal)) {
      return authorityOrSignal;
    }
    const signal = authorityOrSignal ?? new AbortController().signal;
    return {
      signal,
      revalidate: async () => {
        signal.throwIfAborted();
      },
      assertCurrent: () => {
        signal.throwIfAborted();
      },
      callback: async (request, ctx) => {
        ctx.signal.throwIfAborted();
        if (request.kind !== 'embed' || !this.options.embed) {
          throw new SdkNwmRuntimeError(
            'callback-unavailable',
            'Operation authority or embed callback is required',
            'none',
          );
        }
        const vectors = await this.options.embed({
          role: request.role,
          texts: request.texts,
          signal: ctx.signal,
        });
        return {
          kind: 'embed',
          recipeId: this.config.embedding.recipeId,
          vectors: vectors.map((v) => [...v]),
        };
      },
    };
  }

  private async embedTextsInBatches(
    texts: readonly string[],
    role: 'query' | 'document',
    context: {
      operationId: string;
      command: SdkNwmCommand;
      authority: SdkNwmOperationAuthority;
      signal: AbortSignal;
      checkLive: () => void;
    },
  ): Promise<Buffer[]> {
    if (texts.length === 0) return [];
    const dimension = this.config.embedding.dimension;
    const blobs: Buffer[] = [];

    for (let offset = 0; offset < texts.length; offset += SDK_NWM_EMBED_BATCH_SIZE) {
      if (offset > 0) {
        try {
          await yieldToEventLoop(undefined, { signal: context.signal });
        } catch (error) {
          context.checkLive();
          throw error;
        }
      }
      context.checkLive();
      const batch = texts
        .slice(offset, offset + SDK_NWM_EMBED_BATCH_SIZE)
        .map((t) => (t.length > 0 ? t : ' '));
      const callTask = context.authority.callback(
        { kind: 'embed', role, texts: batch },
        {
          operationId: context.operationId,
          callbackId: randomUUID(),
          command: context.command,
          signal: context.signal,
        },
      );
      this.activeCallbacks.add(callTask);
      let result: SdkNwmCallbackResult;
      try {
        result = await callTask;
      } finally {
        this.activeCallbacks.delete(callTask);
      }
      await context.authority.revalidate();
      context.checkLive();
      if (result.kind !== 'embed')
        throw new SdkNwmRuntimeError(
          'callback-kind-mismatch',
          'Expected embed callback result',
          'none',
        );
      if (
        result.recipeId !== this.config.embedding.recipeId ||
        result.vectors.length !== batch.length
      )
        throw new SdkNwmRuntimeError(
          'embedding-recipe-mismatch',
          'Host returned mismatched embedding recipe or vector count',
          'none',
        );
      for (const vec of result.vectors) blobs.push(float32VectorToBlob(vec, dimension));
    }

    return blobs;
  }

  private validateProjection(projection: SdkNwmProjection): void {
    const chunkIds = new Set<string>();
    for (const chunk of projection.chunks) {
      if (chunkIds.has(chunk.id)) {
        throw new SdkNwmRuntimeError(
          'invalid-projection',
          `Duplicate chunk ID: ${chunk.id}`,
          'none',
        );
      }
      chunkIds.add(chunk.id);
    }

    const entityIds = new Set<string>();
    for (const entity of projection.entities) {
      if (entityIds.has(entity.id)) {
        throw new SdkNwmRuntimeError(
          'invalid-projection',
          `Duplicate entity ID: ${entity.id}`,
          'none',
        );
      }
      entityIds.add(entity.id);
      if (entity.chunkIds.length === 0 || entity.chunkIds.some((cid) => !chunkIds.has(cid))) {
        throw new SdkNwmRuntimeError(
          'invalid-projection',
          `Entity ${entity.id} references missing source chunk`,
          'none',
        );
      }
    }

    const relationIds = new Set<string>();
    for (const rel of projection.relations) {
      if (relationIds.has(rel.id)) {
        throw new SdkNwmRuntimeError(
          'invalid-projection',
          `Duplicate relation ID: ${rel.id}`,
          'none',
        );
      }
      relationIds.add(rel.id);
      if (
        !entityIds.has(rel.from) ||
        !entityIds.has(rel.to) ||
        rel.chunkIds.length === 0 ||
        rel.chunkIds.some((cid) => !chunkIds.has(cid))
      ) {
        throw new SdkNwmRuntimeError(
          'invalid-projection',
          `Relation ${rel.id} is missing endpoint entity or source chunk`,
          'none',
        );
      }
    }
  }

  private async executeBuild(
    command: Extract<SdkNwmCommand, { method: 'build' }>,
    graphName: string,
    operationId: string,
    authority: SdkNwmOperationAuthority,
    signal: AbortSignal,
    checkLive: () => void,
  ): Promise<SdkNwmOperationResult> {
    validateSdkNwmGraphName(graphName);
    const { projection, binding } = command;
    this.validateProjection(projection);

    const bindingJson = canonicalJsonString(binding as unknown as Json);
    const projectionHash = sha256Hex(canonicalJsonString(projection as unknown as Json));

    // Prepare deterministic chunks ordered by doc_index (matching chunk_id ASC).
    const preparedChunks = projection.chunks.map((chunk, docIndex) => {
      const identityDigest = sha256Hex(
        canonicalJsonString({
          id: chunk.id,
          source: chunk.source,
          span: chunk.span,
        } as unknown as Json),
      );
      const chunkId = `chunk_${String(docIndex).padStart(6, '0')}_${identityDigest.slice(0, 16)}`;
      const docId = `closure-${identityDigest}`;
      const closureChunkJson = canonicalJsonString(chunk as unknown as Json);
      const metadata = {
        hostChunkId: chunk.id,
        docId,
        docIndex,
        source: chunk.source,
        span: chunk.span,
        ...(chunk.publishedSpan ? { publishedSpan: chunk.publishedSpan } : {}),
        closure_chunk_json: closureChunkJson,
      };
      return {
        chunk,
        chunkId,
        docId,
        docIndex,
        content: chunk.text,
        cjkTokens: buildCjkFtsTokens(chunk.text),
        metadataJson: JSON.stringify(metadata),
        closureChunkJson,
      };
    });

    const chunkByHostId = new Map(preparedChunks.map((item) => [item.chunk.id, item]));

    // Stably deduplicate/merge entities by (label, name) while retaining all assertion IDs & properties.
    const mergedEntityMap = new Map<string, MergedEntityPlan>();
    const assertionIdToEntityKey = new Map<string, string>();

    for (const entity of projection.entities) {
      const label = entity.kind.trim();
      const name = entity.name.trim();
      const key = JSON.stringify([label, name]);
      assertionIdToEntityKey.set(entity.id, key);
      let plan = mergedEntityMap.get(key);
      if (!plan) {
        plan = {
          label,
          name,
          entityId: entity.id,
          memberIds: [],
          subjectIds: [],
          descriptions: [],
          chunkHostIds: [],
          mergedDescription: '',
          embedText: '',
        };
        mergedEntityMap.set(key, plan);
      }
      if (!plan.memberIds.includes(entity.id)) plan.memberIds.push(entity.id);
      if (!plan.subjectIds.includes(entity.subjectId)) plan.subjectIds.push(entity.subjectId);
      const trimmedDesc = entity.description.trim();
      if (trimmedDesc && !plan.descriptions.includes(trimmedDesc)) {
        plan.descriptions.push(trimmedDesc);
      }
      for (const cid of entity.chunkIds) {
        if (!plan.chunkHostIds.includes(cid)) plan.chunkHostIds.push(cid);
      }
    }

    const mergedEntities = [...mergedEntityMap.values()].map((plan) => {
      const mergedDescription = plan.descriptions.join('；');
      const embedText = buildEntityEmbedText(plan.name, plan.label, mergedDescription);
      const sdkChunkIds = plan.chunkHostIds.map((cid) => chunkByHostId.get(cid)!.chunkId);
      const properties = {
        id: plan.entityId,
        label: plan.label,
        kind: plan.label,
        name: plan.name,
        description: mergedDescription,
        subjectId: plan.subjectIds[0] ?? plan.entityId,
        subjectIds: plan.subjectIds,
        memberIds: plan.memberIds,
        source_chunk_ids: sdkChunkIds,
      };
      return {
        ...plan,
        mergedDescription,
        embedText,
        sdkChunkIds,
        propertiesJson: JSON.stringify(properties),
      };
    });

    const entityByKey = new Map(
      mergedEntities.map((ent) => [JSON.stringify([ent.label, ent.name]), ent]),
    );

    // Prepare Chunk -[MENTIONS]-> Entity edges keyed by (doc_index, entity_label, entity_name).
    const preparedMentions: Array<{
      docIndex: number;
      chunkId: string;
      entityLabel: string;
      entityName: string;
      entityId: string;
      propertiesJson: string;
    }> = [];
    for (const ent of mergedEntities) {
      for (const hostCid of ent.chunkHostIds) {
        const chunkItem = chunkByHostId.get(hostCid)!;
        preparedMentions.push({
          docIndex: chunkItem.docIndex,
          chunkId: chunkItem.chunkId,
          entityLabel: ent.label,
          entityName: ent.name,
          entityId: ent.entityId,
          propertiesJson: JSON.stringify({
            doc_index: chunkItem.docIndex,
            chunk_id: chunkItem.chunkId,
            entity_id: ent.entityId,
            source_chunk_ids: [chunkItem.chunkId],
          }),
        });
      }
    }

    // Prepare domain relations.
    const preparedRelations = projection.relations.map((rel) => {
      const srcEnt = entityByKey.get(assertionIdToEntityKey.get(rel.from)!)!;
      const dstEnt = entityByKey.get(assertionIdToEntityKey.get(rel.to)!)!;
      const supportingChunks = rel.chunkIds.map((cid) => chunkByHostId.get(cid)!);
      const sdkChunkIds = supportingChunks.map((c) => c.chunkId);
      const docIndices = supportingChunks.map((c) => c.docIndex);
      const primaryDocIndex = docIndices[0]!;
      const factText = buildRelationFactText(
        srcEnt.name,
        rel.predicate,
        dstEnt.name,
        rel.description,
      );
      const properties = {
        id: rel.id,
        rel_type: rel.id,
        predicate: rel.predicate,
        description: rel.description,
        fact: factText,
        src_name: srcEnt.name,
        tgt_name: dstEnt.name,
        from: srcEnt.entityId,
        to: dstEnt.entityId,
        fromAssertionId: rel.from,
        toAssertionId: rel.to,
        source_chunk_ids: sdkChunkIds,
        doc_indices: docIndices,
      };
      return {
        relationId: rel.id,
        sourceName: srcEnt.name,
        sourceLabel: srcEnt.label,
        relationType: rel.predicate,
        targetName: dstEnt.name,
        targetLabel: dstEnt.label,
        propertiesJson: JSON.stringify(properties),
        factText,
        docIndex: primaryDocIndex,
      };
    });

    const db = this.requireDb();
    const ctx = { operationId, command, authority, signal, checkLive };
    const { chunkEmbeddings, entityEmbeddings, relationEmbeddings } =
      await resolveGraphBuildVectors(db, {
        projectId: binding.projectId,
        embeddingRecipeId: binding.embeddingRecipeId,
        completionMarker: SDK_NWM_BUILD_COMPLETE_MARKER,
        expectedDimension: this.config.embedding.dimension,
        chunkTexts: preparedChunks.map((c) => c.content),
        entityTexts: mergedEntities.map((e) => e.embedText),
        relationTexts: preparedRelations.map((r) => r.factText),
        embedMisses: (miss) => this.embedTextsInBatches(miss, 'document', ctx),
      });
    await authority.revalidate();
    checkLive();
    const commitBuild = db.transaction(() => {
      deleteGraphRows(db, graphName);

      const insertChunk = db.prepare(`
        INSERT INTO chunks (
          graph_name, chunk_id, doc_id, doc_index, content, metadata_json, closure_chunk_json, embedding_blob
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertChunkFts = db.prepare(`
        INSERT INTO chunks_fts (graph_name, chunk_id, content, cjk_tokens)
        VALUES (?, ?, ?, ?)
      `);

      for (let i = 0; i < preparedChunks.length; i++) {
        const c = preparedChunks[i]!;
        insertChunk.run(
          graphName,
          c.chunkId,
          c.docId,
          c.docIndex,
          c.content,
          c.metadataJson,
          c.closureChunkJson,
          chunkEmbeddings[i]!,
        );
        insertChunkFts.run(graphName, c.chunkId, c.content, c.cjkTokens);
      }

      const insertEntity = db.prepare(`
        INSERT INTO entities (
          graph_name, label, name, entity_id, properties_json, embedding_blob
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (let i = 0; i < mergedEntities.length; i++) {
        const e = mergedEntities[i]!;
        insertEntity.run(
          graphName,
          e.label,
          e.name,
          e.entityId,
          e.propertiesJson,
          entityEmbeddings[i]!,
        );
      }

      const insertMention = db.prepare(`
        INSERT INTO chunk_mentions (
          graph_name, doc_index, chunk_id, entity_label, entity_name, entity_id, properties_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const m of preparedMentions) {
        insertMention.run(
          graphName,
          m.docIndex,
          m.chunkId,
          m.entityLabel,
          m.entityName,
          m.entityId,
          m.propertiesJson,
        );
      }

      const insertRelation = db.prepare(`
        INSERT INTO relations (
          graph_name, relation_id, source_name, source_label, relation_type,
          target_name, target_label, properties_json, fact_text, doc_index, embedding_blob
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (let i = 0; i < preparedRelations.length; i++) {
        const r = preparedRelations[i]!;
        insertRelation.run(
          graphName,
          r.relationId,
          r.sourceName,
          r.sourceLabel,
          r.relationType,
          r.targetName,
          r.targetLabel,
          r.propertiesJson,
          r.factText,
          r.docIndex,
          relationEmbeddings[i]!,
        );
      }

      this.options.onBeforeBuildCommit?.(graphName, db);

      db.prepare(`
        INSERT INTO graph_meta (
          graph_name, completion_marker, binding_json, projection_hash, embedding_dimension, built_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        graphName,
        SDK_NWM_BUILD_COMPLETE_MARKER,
        bindingJson,
        projectionHash,
        this.config.embedding.dimension,
        Date.now(),
      );
    });

    try {
      commitBuild.immediate();
    } catch (error) {
      // Automatic SQLite transaction rollback guarantees zero partial writes!
      throw error instanceof SdkNwmRuntimeError
        ? error
        : new SdkNwmRuntimeError(
            'build-transaction-failed',
            error instanceof Error ? error.message : String(error),
            'none',
          );
    }

    const indexedChunks = this.readAllMappedChunks(db, graphName);
    return {
      binding,
      graphName,
      chunks: indexedChunks,
      data: {
        state: 'built',
        reused: false,
        chunks: preparedChunks.length,
        entities: mergedEntities.length,
        mentions: preparedMentions.length,
        relations: preparedRelations.length,
        nodeCount: preparedChunks.length + mergedEntities.length,
        edgeCount: preparedMentions.length + preparedRelations.length,
      },
    };
  }

  private executeInspect(
    command: Extract<SdkNwmCommand, { method: 'inspect' }>,
    graphName: string,
    checkLive: () => void,
  ): SdkNwmOperationResult {
    validateSdkNwmGraphName(graphName);
    checkLive();
    const db = this.requireDb();
    const meta = db
      .prepare(
        `SELECT completion_marker, binding_json, projection_hash, embedding_dimension
         FROM graph_meta WHERE graph_name = ?`,
      )
      .get(graphName) as
      | {
          completion_marker: string;
          binding_json: string;
          projection_hash: string;
          embedding_dimension: number;
        }
      | undefined;

    const countRows = (table: string) =>
      (
        db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE graph_name = ?`).get(graphName) as {
          c: number;
        }
      ).c;
    const chunkCount = countRows('chunks');
    const entityCount = countRows('entities');
    const mentionCount = countRows('chunk_mentions');
    const relationCount = countRows('relations');

    if (!meta) {
      const hasOrphanData = chunkCount + entityCount + mentionCount + relationCount > 0;
      return {
        binding: command.binding,
        graphName,
        chunks: [],
        data: {
          exists: false,
          nodeCount: 0,
          edgeCount: 0,
          state: hasOrphanData ? 'incomplete' : 'absent',
          marker: null,
        },
      };
    }

    const expectedBindingJson = canonicalJsonString(command.binding as unknown as Json);
    if (meta.binding_json !== expectedBindingJson) {
      throw new SdkNwmRuntimeError(
        'view-binding-mismatch',
        'Graph marker belongs to a different view binding',
        'none',
      );
    }

    const isComplete = meta.completion_marker === SDK_NWM_BUILD_COMPLETE_MARKER;
    return {
      binding: command.binding,
      graphName,
      chunks: [],
      data: {
        exists: isComplete,
        nodeCount: isComplete ? chunkCount + entityCount : 0,
        edgeCount: isComplete ? mentionCount + relationCount : 0,
        state: isComplete ? 'built' : 'incomplete',
        marker: {
          token: meta.completion_marker,
          binding: JSON.parse(meta.binding_json) as Json,
          projectionHash: meta.projection_hash,
          complete: isComplete,
        },
      },
    };
  }

  private executeDrop(
    command: Extract<SdkNwmCommand, { method: 'drop' }>,
    graphName: string,
    checkLive: () => void,
  ): SdkNwmOperationResult {
    validateSdkNwmGraphName(graphName);
    checkLive();
    const db = this.requireDb();
    const totalDeleted = db.transaction(() => deleteGraphRows(db, graphName)).immediate();
    return {
      binding: command.binding,
      graphName,
      chunks: [],
      data: {
        dropped: totalDeleted > 0,
        state: 'dropped',
      },
    };
  }

  async pruneGraphs(graphNames: readonly string[]): Promise<string[]> {
    const valid = [...new Set(graphNames.filter((n) => SDK_NWM_GRAPH_NAME_PATTERN.test(n)))];
    if (valid.length === 0 || this.closingPromise || !this.db?.open) return [];
    return withFileLock(this.lockKey, async () => {
      if (this.closingPromise || !this.db?.open) return [];
      const db = this.db;
      return db
        .transaction(() => valid.filter((name) => deleteGraphRows(db, name) > 0))
        .immediate();
    });
  }

  private assertBuiltGraphReady(
    db: Database.Database,
    graphName: string,
    binding: SdkNwmViewBinding,
  ): void {
    const meta = db
      .prepare(
        'SELECT completion_marker, binding_json, embedding_dimension FROM graph_meta WHERE graph_name = ?',
      )
      .get(graphName) as
      | { completion_marker: string; binding_json: string; embedding_dimension: number }
      | undefined;
    const expectedBindingJson = canonicalJsonString(binding as unknown as Json);
    if (
      !meta ||
      meta.completion_marker !== SDK_NWM_BUILD_COMPLETE_MARKER ||
      meta.binding_json !== expectedBindingJson
    ) {
      throw new SdkNwmRuntimeError(
        'view-not-ready',
        'Qualified graph view is absent or incomplete',
        'none',
      );
    }
    if (meta.embedding_dimension !== this.config.embedding.dimension) {
      throw new SdkNwmRuntimeError(
        'embedding-dimension-mismatch',
        `Graph embedding dimension ${meta.embedding_dimension} != runtime dimension ${this.config.embedding.dimension}`,
        'none',
      );
    }
  }

  private scoreTableByCosine<TRow extends { embedding_blob: Buffer }>(
    db: Database.Database,
    sqlWithVec: string,
    sqlFallback: string,
    graphName: string,
    queryBlob: Buffer,
    queryVector: Float32Array,
  ): Array<TRow & { cosine: number }> {
    const dim = this.config.embedding.dimension;
    if (this.vecAccelerated) {
      try {
        const rows = db.prepare(sqlWithVec).all(queryBlob, graphName) as Array<
          TRow & { vec_dist: number | null }
        >;
        return rows.map((row) => {
          const cosine =
            typeof row.vec_dist === 'number' && Number.isFinite(row.vec_dist)
              ? Math.max(-1, Math.min(1, 1 - row.vec_dist))
              : exactCosineSimilarity(blobToFloat32Vector(row.embedding_blob, dim), queryVector);
          return { ...row, cosine };
        });
      } catch {
        // Fallback deterministically to exact Float32Array cosine similarity.
      }
    }
    const rows = db.prepare(sqlFallback).all(graphName) as TRow[];
    return rows.map((row) => ({
      ...row,
      cosine: exactCosineSimilarity(blobToFloat32Vector(row.embedding_blob, dim), queryVector),
    }));
  }

  private async executeRetrieve(
    command: Extract<SdkNwmCommand, { method: 'retrieve' }>,
    graphName: string,
    operationId: string,
    authority: SdkNwmOperationAuthority,
    signal: AbortSignal,
    checkLive: () => void,
  ): Promise<SdkNwmOperationResult> {
    validateSdkNwmGraphName(graphName);
    const db = this.requireDb();
    this.assertBuiltGraphReady(db, graphName, command.binding);

    const [queryBlob] = await this.embedTextsInBatches([command.query], 'query', {
      operationId,
      command,
      authority,
      signal,
      checkLive,
    });
    const queryVec = blobToFloat32Vector(queryBlob!, this.config.embedding.dimension);

    checkLive();
    const indexedChunks = this.readAllMappedChunks(db, graphName);
    if (indexedChunks.length === 0) {
      return {
        binding: command.binding,
        graphName,
        chunks: [],
        data: {
          context: '',
          sources: [],
          metadata: {
            provenance: { chunks: [], entities: [], facts: [] },
            rrfK: SDK_NWM_RRF_K,
          },
        },
      };
    }

    const candidateLimit = Math.max(command.topK * 3, 20);

    // Load chunks, entities, mentions, and relations with cosine similarity.
    const scoredChunks = this.scoreTableByCosine<{
      chunk_id: string;
      doc_id: string;
      doc_index: number;
      content: string;
      metadata_json: string;
      embedding_blob: Buffer;
    }>(
      db,
      `SELECT chunk_id, doc_id, doc_index, content, metadata_json, embedding_blob,
              vec_distance_cosine(embedding_blob, ?) AS vec_dist
         FROM chunks WHERE graph_name = ?`,
      `SELECT chunk_id, doc_id, doc_index, content, metadata_json, embedding_blob
         FROM chunks WHERE graph_name = ?`,
      graphName,
      queryBlob!,
      queryVec,
    );

    const chunkRowById = new Map(scoredChunks.map((c) => [c.chunk_id, c]));
    const chunkIdByDocIndex = new Map(scoredChunks.map((c) => [c.doc_index, c.chunk_id]));

    // Path 1: Chunks semantic vector cosine similarity Top-K
    const path1Sorted = [...scoredChunks]
      .sort((a, b) => b.cosine - a.cosine || a.chunk_id.localeCompare(b.chunk_id))
      .slice(0, candidateLimit);
    const path1Ranks = new Map<string, number>();
    path1Sorted.forEach((row, idx) => path1Ranks.set(row.chunk_id, idx + 1));

    // Load mentions & relations for graph traversal
    const mentions = db
      .prepare(
        `SELECT doc_index, chunk_id, entity_label, entity_name, entity_id
           FROM chunk_mentions WHERE graph_name = ? ORDER BY doc_index ASC`,
      )
      .all(graphName) as Array<{
      doc_index: number;
      chunk_id: string;
      entity_label: string;
      entity_name: string;
      entity_id: string;
    }>;

    const scoredEntities = this.scoreTableByCosine<{
      label: string;
      name: string;
      entity_id: string;
      properties_json: string;
      embedding_blob: Buffer;
    }>(
      db,
      `SELECT label, name, entity_id, properties_json, embedding_blob,
              vec_distance_cosine(embedding_blob, ?) AS vec_dist
         FROM entities WHERE graph_name = ?`,
      `SELECT label, name, entity_id, properties_json, embedding_blob
         FROM entities WHERE graph_name = ?`,
      graphName,
      queryBlob!,
      queryVec,
    );

    const scoredRelations = this.scoreTableByCosine<{
      relation_id: string;
      source_name: string;
      source_label: string;
      relation_type: string;
      target_name: string;
      target_label: string;
      properties_json: string;
      fact_text: string;
      doc_index: number;
      embedding_blob: Buffer;
    }>(
      db,
      `SELECT relation_id, source_name, source_label, relation_type, target_name, target_label,
              properties_json, fact_text, doc_index, embedding_blob,
              vec_distance_cosine(embedding_blob, ?) AS vec_dist
         FROM relations WHERE graph_name = ?`,
      `SELECT relation_id, source_name, source_label, relation_type, target_name, target_label,
              properties_json, fact_text, doc_index, embedding_blob
         FROM relations WHERE graph_name = ?`,
      graphName,
      queryBlob!,
      queryVec,
    );

    const mentionsByEntityKey = new Map<string, string[]>();
    const entityKeysByChunkId = new Map<string, string[]>();
    for (const m of mentions) {
      const eKey = JSON.stringify([m.entity_label, m.entity_name]);
      const list = mentionsByEntityKey.get(eKey) ?? [];
      if (!list.includes(m.chunk_id)) list.push(m.chunk_id);
      mentionsByEntityKey.set(eKey, list);

      const cEnts = entityKeysByChunkId.get(m.chunk_id) ?? [];
      if (!cEnts.includes(eKey)) cEnts.push(eKey);
      entityKeysByChunkId.set(m.chunk_id, cEnts);
    }

    const relationSupportingChunks = (rel: {
      doc_index: number;
      properties_json: string;
    }): string[] => {
      const ids = new Set<string>();
      const primary = chunkIdByDocIndex.get(rel.doc_index);
      if (primary) ids.add(primary);
      try {
        const props = JSON.parse(rel.properties_json) as {
          source_chunk_ids?: unknown;
          doc_indices?: unknown;
        };
        if (Array.isArray(props.source_chunk_ids)) {
          for (const cid of props.source_chunk_ids) {
            if (typeof cid === 'string' && chunkRowById.has(cid)) ids.add(cid);
          }
        }
        if (Array.isArray(props.doc_indices)) {
          for (const di of props.doc_indices) {
            if (typeof di === 'number') {
              const mapped = chunkIdByDocIndex.get(di);
              if (mapped) ids.add(mapped);
            }
          }
        }
      } catch {
        // Ignore malformed optional properties.
      }
      return [...ids];
    };

    // Path 2: Entities semantic vector cosine similarity -> chunk_mentions & 1-hop relations -> chunks
    const topVectorEntities = [...scoredEntities]
      .filter((e) => e.cosine > 0)
      .sort((a, b) => b.cosine - a.cosine || a.entity_id.localeCompare(b.entity_id))
      .slice(0, Math.max(command.topK * 2, 12));

    const path2Scores = new Map<string, number>();
    const matchedEntityKeys = new Set<string>();
    topVectorEntities.forEach((ent, idx) => {
      const eRank = idx + 1;
      const eKey = JSON.stringify([ent.label, ent.name]);
      matchedEntityKeys.add(eKey);
      for (const cid of mentionsByEntityKey.get(eKey) ?? []) {
        path2Scores.set(
          cid,
          (path2Scores.get(cid) ?? 0) + (1.0 * Math.max(0.1, ent.cosine)) / eRank,
        );
      }
      for (const rel of scoredRelations) {
        const isSrc = rel.source_label === ent.label && rel.source_name === ent.name;
        const isDst = rel.target_label === ent.label && rel.target_name === ent.name;
        if (!isSrc && !isDst) continue;
        for (const cid of relationSupportingChunks(rel)) {
          path2Scores.set(
            cid,
            (path2Scores.get(cid) ?? 0) + (0.85 * Math.max(0.1, ent.cosine)) / eRank,
          );
        }
      }
    });
    const path2Ranks = new Map<string, number>();
    [...path2Scores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, candidateLimit)
      .forEach(([cid], idx) => path2Ranks.set(cid, idx + 1));

    // Path 3: Relations (fact_text) semantic vector cosine similarity -> supporting chunks
    const topVectorRelations = [...scoredRelations]
      .filter((r) => r.cosine > 0)
      .sort((a, b) => b.cosine - a.cosine || a.relation_id.localeCompare(b.relation_id))
      .slice(0, Math.max(command.topK * 2, 12));

    const path3Scores = new Map<string, number>();
    const matchedRelationIds = new Set<string>();
    topVectorRelations.forEach((rel, idx) => {
      const rRank = idx + 1;
      matchedRelationIds.add(rel.relation_id);
      for (const cid of relationSupportingChunks(rel)) {
        path3Scores.set(cid, (path3Scores.get(cid) ?? 0) + Math.max(0.1, rel.cosine) / rRank);
      }
    });
    const path3Ranks = new Map<string, number>();
    [...path3Scores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, candidateLimit)
      .forEach(([cid], idx) => path3Ranks.set(cid, idx + 1));

    // Path 4: chunks_fts + entity name / relation predicate & fact exact & substring matching
    const { ftsTokens, exactPhrases } = extractLexicalTerms(command.query);
    const path4Scores = new Map<string, number>();

    const ftsExpr = buildFtsMatchExpression(ftsTokens);
    if (ftsExpr) {
      try {
        const ftsRows = db
          .prepare(
            `SELECT chunk_id, bm25(chunks_fts) AS bm25_score
               FROM chunks_fts
              WHERE graph_name = ? AND chunks_fts MATCH ?
              ORDER BY bm25_score ASC
              LIMIT ?`,
          )
          .all(graphName, ftsExpr, candidateLimit) as Array<{
          chunk_id: string;
          bm25_score: number;
        }>;
        ftsRows.forEach((r, idx) => {
          path4Scores.set(r.chunk_id, (path4Scores.get(r.chunk_id) ?? 0) + 1.0 / (idx + 1));
        });
      } catch {
        // Fallback to exact/substring scan below if FTS syntax encounters unusual punctuation.
      }
    }

    const queryLower = command.query.trim().toLowerCase();
    // Exact / substring proper-noun match on entities
    for (const ent of scoredEntities) {
      const entNameLower = ent.name.toLowerCase();
      const matched =
        (entNameLower.length > 0 && queryLower.includes(entNameLower)) ||
        (queryLower.length >= 2 && entNameLower.includes(queryLower)) ||
        exactPhrases.some((p) => p.length >= 2 && entNameLower.includes(p.toLowerCase()));
      if (!matched) continue;
      const eKey = JSON.stringify([ent.label, ent.name]);
      matchedEntityKeys.add(eKey);
      for (const cid of mentionsByEntityKey.get(eKey) ?? []) {
        path4Scores.set(cid, (path4Scores.get(cid) ?? 0) + 2.5);
      }
      for (const rel of scoredRelations) {
        if (
          (rel.source_label === ent.label && rel.source_name === ent.name) ||
          (rel.target_label === ent.label && rel.target_name === ent.name)
        ) {
          matchedRelationIds.add(rel.relation_id);
          for (const cid of relationSupportingChunks(rel)) {
            path4Scores.set(cid, (path4Scores.get(cid) ?? 0) + 1.5);
          }
        }
      }
    }

    // Exact / substring match on relation type & fact_text
    for (const rel of scoredRelations) {
      const relTypeLower = rel.relation_type.toLowerCase();
      const factLower = rel.fact_text.toLowerCase();
      const matched =
        (relTypeLower.length > 0 && queryLower.includes(relTypeLower)) ||
        exactPhrases.some((p) => p.length >= 2 && factLower.includes(p.toLowerCase()));
      if (!matched) continue;
      matchedRelationIds.add(rel.relation_id);
      for (const cid of relationSupportingChunks(rel)) {
        path4Scores.set(cid, (path4Scores.get(cid) ?? 0) + 2.0);
      }
    }

    // Exact / substring match on chunk content (guarantees CJK multi-character proper noun precision)
    for (const c of scoredChunks) {
      const contentLower = c.content.toLowerCase();
      let hits = 0;
      if (queryLower.length > 0 && contentLower.includes(queryLower)) {
        hits += 3;
      }
      for (const phrase of exactPhrases) {
        if (phrase.length >= 2 && contentLower.includes(phrase.toLowerCase())) {
          hits += 1;
        }
      }
      if (hits > 0) {
        path4Scores.set(c.chunk_id, (path4Scores.get(c.chunk_id) ?? 0) + hits * 0.8);
      }
    }

    const path4Ranks = new Map<string, number>();
    [...path4Scores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, candidateLimit)
      .forEach(([cid], idx) => path4Ranks.set(cid, idx + 1));

    // RRF (k = 60) fusion across all 4 paths + normalization to (0, 1]
    const allCandidateIds = new Set<string>([
      ...path1Ranks.keys(),
      ...path2Ranks.keys(),
      ...path3Ranks.keys(),
      ...path4Ranks.keys(),
    ]);

    const maxTheoreticalRrf = 4 / (SDK_NWM_RRF_K + 1);
    const fused = [...allCandidateIds]
      .map((chunkId) => {
        const r1 = path1Ranks.get(chunkId);
        const r2 = path2Ranks.get(chunkId);
        const r3 = path3Ranks.get(chunkId);
        const r4 = path4Ranks.get(chunkId);
        let rawRrf = 0;
        const channels: string[] = [];
        if (r1 !== undefined) {
          rawRrf += 1 / (SDK_NWM_RRF_K + r1);
          channels.push('chunks_vec');
        }
        if (r2 !== undefined) {
          rawRrf += 1 / (SDK_NWM_RRF_K + r2);
          channels.push('entities_graph');
        }
        if (r3 !== undefined) {
          rawRrf += 1 / (SDK_NWM_RRF_K + r3);
          channels.push('relations_vec');
        }
        if (r4 !== undefined) {
          rawRrf += 1 / (SDK_NWM_RRF_K + r4);
          channels.push('lexical_fts');
        }
        const row = chunkRowById.get(chunkId)!;
        // Normalize strictly to (0, 1], with tiny deterministic cosine tie-breaker
        const baseNorm = rawRrf / maxTheoreticalRrf;
        const tieBreak = Math.max(0, (row.cosine + 1) * 0.5) * 1e-6;
        const score = Math.min(1, Math.max(1e-6, Number((baseNorm + tieBreak).toFixed(8))));
        return {
          chunkId,
          row,
          rawRrf,
          score,
          channels,
        };
      })
      .sort(
        (a, b) =>
          b.rawRrf - a.rawRrf || b.row.cosine - a.row.cosine || a.chunkId.localeCompare(b.chunkId),
      )
      .slice(0, command.topK);

    // Ensure entities mentioned in top selected chunks are also included for 1-hop neighbor expansion
    for (const item of fused) {
      for (const eKey of entityKeysByChunkId.get(item.chunkId) ?? []) {
        matchedEntityKeys.add(eKey);
      }
    }

    const entityByKey = new Map(
      scoredEntities.map((ent) => [JSON.stringify([ent.label, ent.name]), ent]),
    );
    const provenanceEntities = [...matchedEntityKeys]
      .map((k) => entityByKey.get(k))
      .filter((e): e is NonNullable<typeof e> => Boolean(e))
      .sort((a, b) => b.cosine - a.cosine || a.entity_id.localeCompare(b.entity_id))
      .slice(0, Math.max(command.topK * 2, 12));

    const provenanceRelations = scoredRelations
      .filter(
        (rel) =>
          matchedRelationIds.has(rel.relation_id) ||
          matchedEntityKeys.has(JSON.stringify([rel.source_label, rel.source_name])) ||
          matchedEntityKeys.has(JSON.stringify([rel.target_label, rel.target_name])),
      )
      .sort((a, b) => b.cosine - a.cosine || a.relation_id.localeCompare(b.relation_id))
      .slice(0, Math.max(command.topK * 2, 12));

    const sources: SdkNwmRetrieveSourceItem[] = fused.map((item) => {
      const parsedMeta = JSON.parse(item.row.metadata_json) as Record<string, unknown>;
      return {
        id: item.chunkId,
        content: item.row.content,
        score: item.score,
        metadata: {
          ...parsedMeta,
          channels: item.channels,
          rrfScore: item.rawRrf,
        },
      };
    });

    const contextSections: string[] = [];
    if (provenanceEntities.length > 0) {
      contextSections.push(
        `[Entities]\n` +
          provenanceEntities
            .map((e) => {
              const props = JSON.parse(e.properties_json) as { description?: string };
              return `- ${e.name} (${e.label})${props.description ? `: ${props.description}` : ''}`;
            })
            .join('\n'),
      );
    }
    if (provenanceRelations.length > 0) {
      contextSections.push(
        `[Relations]\n` + provenanceRelations.map((r) => `- ${r.fact_text}`).join('\n'),
      );
    }
    if (sources.length > 0) {
      contextSections.push(`[Chunks]\n` + sources.map((s) => `[${s.id}] ${s.content}`).join('\n'));
    }

    return {
      binding: command.binding,
      graphName,
      chunks: indexedChunks,
      data: {
        context: contextSections.join('\n\n'),
        sources: sources as unknown as Json,
        metadata: {
          provenance: {
            chunks: sources.map((s) => ({ id: s.id, text: s.content })),
            entities: provenanceEntities.map((e) => ({
              id: e.entity_id,
              name: e.name,
              label: e.label,
            })),
            facts: provenanceRelations.map((r) => r.fact_text),
          },
          rrfK: SDK_NWM_RRF_K,
          vecAccelerated: this.vecAccelerated,
        },
      },
    };
  }

  private executeRead(
    command: Extract<SdkNwmCommand, { method: 'read' }>,
    graphName: string,
    checkLive: () => void,
  ): SdkNwmOperationResult {
    validateSdkNwmGraphName(graphName);
    checkLive();
    const db = this.requireDb();
    this.assertBuiltGraphReady(db, graphName, command.binding);

    const indexedChunks = this.readAllMappedChunks(db, graphName);

    if (command.template === 'chunks') {
      const allChunkRows = db
        .prepare(
          `SELECT chunk_id, doc_id, doc_index, content, metadata_json, closure_chunk_json
             FROM chunks
            WHERE graph_name = ?
            ORDER BY chunk_id ASC`,
        )
        .all(graphName) as Array<{
        chunk_id: string;
        doc_id: string;
        doc_index: number;
        content: string;
        metadata_json: string;
        closure_chunk_json: string;
      }>;

      const wanted = command.ids.length > 0 ? new Set(command.ids) : null;
      const rows: Array<[Record<string, unknown>]> = [];
      for (const row of allChunkRows) {
        const meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
        const hostId = typeof meta.hostChunkId === 'string' ? meta.hostChunkId : undefined;
        if (wanted && !wanted.has(row.chunk_id) && (!hostId || !wanted.has(hostId))) {
          continue;
        }
        rows.push([
          {
            id: row.chunk_id,
            chunk_id: row.chunk_id,
            doc_id: row.doc_id,
            doc_index: row.doc_index,
            content: row.content,
            text: row.content,
            metadata: meta,
            closure_chunk_json: row.closure_chunk_json,
          },
        ]);
        if (rows.length >= command.limit) break;
      }

      return {
        binding: command.binding,
        graphName,
        chunks: indexedChunks,
        data: { rows: rows as unknown as Json },
      };
    }

    // template === 'neighbors': match entity by name or ID (entity_id, merged memberIds, subjectIds, name)
    // and return 1-hop incoming & outgoing edges (MENTIONS + domain relations) as strict 6-tuples:
    // [srcLabels, srcProps, relType, relProps, dstLabels, dstProps]
    const entityRows = db
      .prepare(
        `SELECT label, name, entity_id, properties_json
           FROM entities WHERE graph_name = ?
          ORDER BY label ASC, name ASC`,
      )
      .all(graphName) as Array<{
      label: string;
      name: string;
      entity_id: string;
      properties_json: string;
    }>;

    const entityByKey = new Map<
      string,
      { label: string; name: string; entityId: string; props: Record<string, unknown> }
    >();
    const matchedEntityKeys = new Set<string>();
    const wantedSet = new Set(command.ids);

    for (const row of entityRows) {
      const props = JSON.parse(row.properties_json) as Record<string, unknown>;
      const key = JSON.stringify([row.label, row.name]);
      entityByKey.set(key, { label: row.label, name: row.name, entityId: row.entity_id, props });

      const memberIds = Array.isArray(props.memberIds) ? (props.memberIds as unknown[]) : [];
      const subjectIds = Array.isArray(props.subjectIds) ? (props.subjectIds as unknown[]) : [];
      const candidates = [
        row.entity_id,
        row.name,
        ...memberIds.filter((v): v is string => typeof v === 'string'),
        ...subjectIds.filter((v): v is string => typeof v === 'string'),
      ];
      if (candidates.some((c) => wantedSet.has(c))) {
        matchedEntityKeys.add(key);
      }
    }

    const neighborRows: SdkNwmNeighborTuple[] = [];
    if (matchedEntityKeys.size > 0) {
      const chunkRows = db
        .prepare(
          `SELECT chunk_id, doc_id, doc_index, content, metadata_json, closure_chunk_json
             FROM chunks WHERE graph_name = ? ORDER BY chunk_id ASC`,
        )
        .all(graphName) as Array<{
        chunk_id: string;
        doc_id: string;
        doc_index: number;
        content: string;
        metadata_json: string;
        closure_chunk_json: string;
      }>;
      const chunkMap = new Map(chunkRows.map((c) => [c.chunk_id, c]));

      // 1. Incoming Chunk -[MENTIONS]-> Entity edges
      const mentionRows = db
        .prepare(
          `SELECT doc_index, chunk_id, entity_label, entity_name, entity_id, properties_json
             FROM chunk_mentions
            WHERE graph_name = ?
            ORDER BY doc_index ASC, entity_label ASC, entity_name ASC`,
        )
        .all(graphName) as Array<{
        doc_index: number;
        chunk_id: string;
        entity_label: string;
        entity_name: string;
        entity_id: string;
        properties_json: string;
      }>;

      for (const m of mentionRows) {
        if (neighborRows.length >= command.limit) break;
        const eKey = JSON.stringify([m.entity_label, m.entity_name]);
        if (!matchedEntityKeys.has(eKey)) continue;
        const chunk = chunkMap.get(m.chunk_id);
        const dst = entityByKey.get(eKey);
        if (!chunk || !dst) continue;
        const mentionProps = JSON.parse(m.properties_json) as Record<string, unknown>;
        neighborRows.push([
          ['Chunk'],
          {
            id: chunk.chunk_id,
            chunk_id: chunk.chunk_id,
            doc_id: chunk.doc_id,
            doc_index: chunk.doc_index,
            content: chunk.content,
            closure_chunk_json: chunk.closure_chunk_json,
          },
          'MENTIONS',
          {
            ...mentionProps,
            doc_index: m.doc_index,
            source_chunk_ids: [chunk.chunk_id],
          },
          [dst.label, 'Entity'],
          {
            ...dst.props,
            id: dst.entityId,
            name: dst.name,
            label: dst.label,
          },
        ]);
      }

      // 2. Outgoing & incoming 1-hop domain relations (Entity -[relation_type]-> Entity)
      const relRows = db
        .prepare(
          `SELECT relation_id, source_name, source_label, relation_type,
                  target_name, target_label, properties_json, fact_text, doc_index
             FROM relations
            WHERE graph_name = ?
            ORDER BY doc_index ASC, relation_id ASC`,
        )
        .all(graphName) as Array<{
        relation_id: string;
        source_name: string;
        source_label: string;
        relation_type: string;
        target_name: string;
        target_label: string;
        properties_json: string;
        fact_text: string;
        doc_index: number;
      }>;

      for (const r of relRows) {
        if (neighborRows.length >= command.limit) break;
        const srcKey = JSON.stringify([r.source_label, r.source_name]);
        const dstKey = JSON.stringify([r.target_label, r.target_name]);
        if (!matchedEntityKeys.has(srcKey) && !matchedEntityKeys.has(dstKey)) continue;
        const src = entityByKey.get(srcKey);
        const dst = entityByKey.get(dstKey);
        if (!src || !dst) continue;
        const relProps = JSON.parse(r.properties_json) as Record<string, unknown>;
        neighborRows.push([
          [src.label, 'Entity'],
          {
            ...src.props,
            id: src.entityId,
            name: src.name,
            label: src.label,
          },
          r.relation_type,
          {
            ...relProps,
            id: r.relation_id,
            fact_text: r.fact_text,
            doc_index: r.doc_index,
          },
          [dst.label, 'Entity'],
          {
            ...dst.props,
            id: dst.entityId,
            name: dst.name,
            label: dst.label,
          },
        ]);
      }
    }

    return {
      binding: command.binding,
      graphName,
      chunks: indexedChunks,
      data: { rows: neighborRows as unknown as Json },
    };
  }

  private readAllMappedChunks(
    db: Database.Database,
    graphName: string,
  ): Array<{ sdkId: string; chunk: SdkNwmChunk }> {
    const rows = db
      .prepare(
        'SELECT chunk_id, closure_chunk_json FROM chunks WHERE graph_name = ? ORDER BY chunk_id ASC',
      )
      .all(graphName) as Array<{ chunk_id: string; closure_chunk_json: string }>;
    return rows.map((row) => ({
      sdkId: row.chunk_id,
      chunk: JSON.parse(row.closure_chunk_json) as SdkNwmChunk,
    }));
  }

  private requireDb(): Database.Database {
    if (!this.db || !this.db.open) {
      throw new Error('sdk-nwm/runtime-not-ready');
    }
    return this.db;
  }
}
