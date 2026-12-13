import { createHash } from 'node:crypto';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { registerManagedDbCloser } from './index';
import { resolveEquivalentSpaceKeys } from './vectorSpaceProbe';

export type EmbeddingRatingScope = 'general' | 'adult_only';

export interface SharedEmbeddingCacheOptions {
  /** Max vectors retained in process-wide RAM LRU. Default: 4096. */
  maxMemoryEntries?: number;
  /** Max rows retained per project SQLite `embedding_cache` table. Default: 50000. */
  maxSqliteEntries?: number;
}

export interface EmbeddingBatchRequest {
  /** Project directory (or logical scope key) for project-level cache isolation. */
  readonly projectDir?: string;
  /** Optional open project SQLite handle containing `embedding_cache` table. */
  readonly db?: Database.Database;
  /** Embedding model signature (e.g. `bge-m3:1024:v1`). Switching models isolates cache completely. */
  readonly modelSig: string;
  /** Physical dual-track rating scope (`general` vs `adult_only`). */
  readonly ratingScope: EmbeddingRatingScope;
  /** Raw texts to embed in order. */
  readonly texts: readonly string[];
  /** Underlying single-flight compute callback invoked ONLY for genuine unique cache misses. */
  readonly computeBatch: (
    missingTexts: readonly string[],
    signal?: AbortSignal,
  ) => Promise<readonly (readonly number[] | Float32Array)[]>;
  readonly signal?: AbortSignal;
}

export interface EmbeddingBatchResult {
  readonly vectors: Float32Array[];
  readonly memoryHits: number;
  readonly sqliteHits: number;
  readonly singleFlightHits: number;
  readonly computed: number;
}

export interface SharedEmbeddingCacheStats {
  readonly memorySize: number;
  readonly inFlightSize: number;
  readonly memoryHits: number;
  readonly sqliteHits: number;
  readonly singleFlightHits: number;
  readonly computed: number;
}

interface InFlightBatchControl {
  readonly controller: AbortController;
  activeWaiters: number;
  settled: boolean;
}

interface InFlightEntry {
  readonly promise: Promise<Float32Array>;
  readonly batchControl: InFlightBatchControl;
}

const DEFAULT_MAX_MEMORY_ENTRIES = 4096;
const DEFAULT_MAX_SQLITE_ENTRIES = 50_000;
const FLOAT32_BYTES = 4;

export function normalizeEmbeddingText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').trim();
}

export function hashEmbeddingText(raw: string): string {
  const normalized = normalizeEmbeddingText(raw);
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function normalizeProjectScopeKey(projectDir?: string): string {
  if (!projectDir || !projectDir.trim()) return '__global__';
  return foldPathForDenyOrKey(path.resolve(projectDir.trim()));
}

function makeCompositeKey(
  projectKey: string,
  modelSig: string,
  ratingScope: EmbeddingRatingScope,
  textHash: string,
): string {
  return `${projectKey}\0${modelSig}\0${ratingScope}\0${textHash}`;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(signal?.reason ? String(signal.reason) : 'embedding-cache/aborted');
  err.name = 'AbortError';
  return err;
}

function raceWithCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function toFloat32Array(vec: readonly number[] | Float32Array): Float32Array {
  const f32 = vec instanceof Float32Array ? new Float32Array(vec) : Float32Array.from(vec);
  if (f32.length === 0) {
    throw new Error('embedding-cache/empty-vector');
  }
  for (let i = 0; i < f32.length; i++) {
    if (!Number.isFinite(f32[i]!)) {
      throw new Error('embedding-cache/non-finite-vector');
    }
  }
  return f32;
}

export function encodeFloat32Blob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function decodeFloat32Blob(blob: unknown, expectedDim?: number): Float32Array | null {
  if (!Buffer.isBuffer(blob) || blob.byteLength === 0 || blob.byteLength % FLOAT32_BYTES !== 0) {
    return null;
  }
  const dim = blob.byteLength / FLOAT32_BYTES;
  if (expectedDim !== undefined && dim !== expectedDim) {
    return null;
  }
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  const f32 = new Float32Array(copy.buffer, 0, dim);
  for (let i = 0; i < f32.length; i++) {
    if (!Number.isFinite(f32[i]!)) return null;
  }
  return f32;
}

function hasEmbeddingCacheTable(db: Database.Database): boolean {
  if (!db.open) return false;
  try {
    const row = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'embedding_cache' LIMIT 1",
      )
      .get();
    return Boolean(row);
  } catch {
    return false;
  }
}

export class SharedEmbeddingCache {
  private readonly maxMemoryEntries: number;
  private readonly maxSqliteEntries: number;
  private readonly memoryLru = new Map<string, Float32Array>();
  private readonly inFlight = new Map<string, InFlightEntry>();

  private totalMemoryHits = 0;
  private totalSqliteHits = 0;
  private totalSingleFlightHits = 0;
  private totalComputed = 0;

  constructor(options: SharedEmbeddingCacheOptions = {}) {
    this.maxMemoryEntries = Math.max(
      16,
      Math.floor(options.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES),
    );
    this.maxSqliteEntries = Math.max(
      64,
      Math.floor(options.maxSqliteEntries ?? DEFAULT_MAX_SQLITE_ENTRIES),
    );
  }

  getStats(): SharedEmbeddingCacheStats {
    return {
      memorySize: this.memoryLru.size,
      inFlightSize: this.inFlight.size,
      memoryHits: this.totalMemoryHits,
      sqliteHits: this.totalSqliteHits,
      singleFlightHits: this.totalSingleFlightHits,
      computed: this.totalComputed,
    };
  }

  private getFromMemory(key: string): Float32Array | undefined {
    const existing = this.memoryLru.get(key);
    if (!existing) return undefined;
    this.memoryLru.delete(key);
    this.memoryLru.set(key, existing);
    return existing;
  }

  private setInMemory(key: string, vector: Float32Array): void {
    if (this.memoryLru.has(key)) {
      this.memoryLru.delete(key);
    } else if (this.memoryLru.size >= this.maxMemoryEntries) {
      const oldestKey = this.memoryLru.keys().next().value;
      if (oldestKey !== undefined) {
        this.memoryLru.delete(oldestKey);
      }
    }
    this.memoryLru.set(key, vector);
  }

  private readFromSqlite(
    db: Database.Database | undefined,
    modelSig: string,
    ratingScope: EmbeddingRatingScope,
    textHash: string,
  ): Float32Array | undefined {
    if (!db || !hasEmbeddingCacheTable(db)) return undefined;
    try {
      const lookup = (sig: string) =>
        db
          .prepare(
            'SELECT embedding_blob, embedding_dim FROM embedding_cache WHERE model_sig = ? AND rating_scope = ? AND text_hash = ? LIMIT 1',
          )
          .get(sig, ratingScope, textHash) as
          | { embedding_blob: Buffer; embedding_dim: number }
          | undefined;
      let matchedSig = modelSig;
      let row = lookup(modelSig);
      if (!row) {
        for (const aliasSig of resolveEquivalentSpaceKeys(db, modelSig)) {
          row = lookup(aliasSig);
          if (row) {
            matchedSig = aliasSig;
            break;
          }
        }
      }
      if (!row) return undefined;
      const vec = decodeFloat32Blob(row.embedding_blob, row.embedding_dim);
      if (!vec) return undefined;
      if (!db.readonly) {
        try {
          db.prepare(
            'UPDATE embedding_cache SET hits = hits + 1, last_used_at_ms = ? WHERE model_sig = ? AND rating_scope = ? AND text_hash = ?',
          ).run(Date.now(), matchedSig, ratingScope, textHash);
        } catch {
          // Best-effort LRU touch.
        }
      }
      return vec;
    } catch {
      return undefined;
    }
  }

  private writeBatchToSqlite(
    db: Database.Database | undefined,
    modelSig: string,
    ratingScope: EmbeddingRatingScope,
    entries: ReadonlyArray<{ textHash: string; vector: Float32Array }>,
  ): void {
    if (!db || db.readonly || entries.length === 0 || !hasEmbeddingCacheTable(db)) return;
    const now = Date.now();
    try {
      const upsert = db.prepare(
        `INSERT INTO embedding_cache (
           model_sig, rating_scope, text_hash, embedding_blob, embedding_dim, hits, created_at_ms, last_used_at_ms
         ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(model_sig, rating_scope, text_hash) DO UPDATE SET
           embedding_blob = excluded.embedding_blob,
           embedding_dim = excluded.embedding_dim,
           hits = embedding_cache.hits + 1,
           last_used_at_ms = excluded.last_used_at_ms`,
      );
      const persist = db.transaction(() => {
        for (const entry of entries) {
          upsert.run(
            modelSig,
            ratingScope,
            entry.textHash,
            encodeFloat32Blob(entry.vector),
            entry.vector.length,
            now,
            now,
          );
        }
        const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM embedding_cache').get() as {
          cnt: number;
        };
        if (countRow.cnt > this.maxSqliteEntries) {
          const excess = countRow.cnt - this.maxSqliteEntries;
          db.prepare(
            `DELETE FROM embedding_cache
             WHERE rowid IN (
               SELECT rowid FROM embedding_cache
               ORDER BY last_used_at_ms ASC
               LIMIT ?
             )`,
          ).run(excess);
        }
      });
      persist();
    } catch {
      // Cache persistence is best-effort; never fail an embedding result because SQLite cache write failed.
    }
  }

  async embedBatch(request: EmbeddingBatchRequest): Promise<EmbeddingBatchResult> {
    const { projectDir, db, modelSig, ratingScope, texts, computeBatch, signal } = request;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    if (!modelSig.trim()) {
      throw new Error('embedding-cache/empty-model-sig');
    }
    if (texts.length === 0) {
      return { vectors: [], memoryHits: 0, sqliteHits: 0, singleFlightHits: 0, computed: 0 };
    }

    const projectKey = normalizeProjectScopeKey(projectDir);
    const results: Array<Float32Array | undefined> = new Array(texts.length);
    const awaitingInFlight: Array<{ index: number; promise: Promise<Float32Array> }> = [];
    const joinedControls = new Set<InFlightBatchControl>();

    const uniqueMisses: Array<{
      compositeKey: string;
      textHash: string;
      text: string;
      indices: number[];
      promise: Promise<Float32Array>;
      resolve: (v: Float32Array) => void;
      reject: (e: unknown) => void;
    }> = [];
    const missByKey = new Map<string, (typeof uniqueMisses)[number]>();

    let ownBatchControl: InFlightBatchControl | null = null;
    const ensureOwnBatchControl = (): InFlightBatchControl => {
      if (!ownBatchControl) {
        ownBatchControl = {
          controller: new AbortController(),
          activeWaiters: 0,
          settled: false,
        };
      }
      return ownBatchControl;
    };

    let memoryHits = 0;
    let sqliteHits = 0;
    let singleFlightHits = 0;

    for (let i = 0; i < texts.length; i++) {
      const rawText = texts[i]!;
      const textHash = hashEmbeddingText(rawText);
      const compositeKey = makeCompositeKey(projectKey, modelSig, ratingScope, textHash);

      const memVec = this.getFromMemory(compositeKey);
      if (memVec) {
        results[i] = new Float32Array(memVec);
        memoryHits += 1;
        this.totalMemoryHits += 1;
        continue;
      }

      const dbVec = this.readFromSqlite(db, modelSig, ratingScope, textHash);
      if (dbVec) {
        this.setInMemory(compositeKey, dbVec);
        results[i] = new Float32Array(dbVec);
        sqliteHits += 1;
        this.totalSqliteHits += 1;
        continue;
      }

      const existingFlight = this.inFlight.get(compositeKey);
      if (existingFlight) {
        awaitingInFlight.push({ index: i, promise: existingFlight.promise });
        joinedControls.add(existingFlight.batchControl);
        singleFlightHits += 1;
        this.totalSingleFlightHits += 1;
        continue;
      }

      const sameBatchMiss = missByKey.get(compositeKey);
      if (sameBatchMiss) {
        sameBatchMiss.indices.push(i);
        singleFlightHits += 1;
        this.totalSingleFlightHits += 1;
        continue;
      }

      let resolveFn!: (v: Float32Array) => void;
      let rejectFn!: (e: unknown) => void;
      const promise = new Promise<Float32Array>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      });
      promise.catch(() => undefined);

      const batchControl = ensureOwnBatchControl();
      this.inFlight.set(compositeKey, { promise, batchControl });
      const missRecord = {
        compositeKey,
        textHash,
        text: rawText,
        indices: [i],
        promise,
        resolve: resolveFn,
        reject: rejectFn,
      };
      missByKey.set(compositeKey, missRecord);
      uniqueMisses.push(missRecord);
    }

    if (ownBatchControl) {
      joinedControls.add(ownBatchControl);
    }

    // Acquire one ref-counted waiter slot per joined flight batch; release on completion or caller abort.
    for (const control of joinedControls) {
      control.activeWaiters += 1;
    }

    let released = false;
    const releaseCallerWaiters = (abortedByCaller: boolean): void => {
      if (released) return;
      released = true;
      for (const control of joinedControls) {
        control.activeWaiters = Math.max(0, control.activeWaiters - 1);
        if (abortedByCaller && !control.settled && control.activeWaiters === 0) {
          control.controller.abort(createAbortError(signal));
        }
      }
    };

    const onCallerAbort = () => {
      releaseCallerWaiters(true);
    };
    signal?.addEventListener('abort', onCallerAbort, { once: true });

    let computed = 0;
    const ownWorkPromise: Promise<void> | null =
      uniqueMisses.length > 0 && ownBatchControl
        ? (async (control: InFlightBatchControl) => {
            try {
              const computedRaw = await computeBatch(
                uniqueMisses.map((m) => m.text),
                control.controller.signal,
              );
              if (computedRaw.length !== uniqueMisses.length) {
                throw new Error(
                  `embedding-cache/batch-length-mismatch: expected ${uniqueMisses.length}, got ${computedRaw.length}`,
                );
              }
              const sqliteEntries: Array<{ textHash: string; vector: Float32Array }> = [];
              for (let k = 0; k < uniqueMisses.length; k++) {
                const miss = uniqueMisses[k]!;
                const vec = toFloat32Array(computedRaw[k]!);
                this.setInMemory(miss.compositeKey, vec);
                sqliteEntries.push({ textHash: miss.textHash, vector: vec });
                miss.resolve(vec);
                computed += 1;
                this.totalComputed += 1;
              }
              this.writeBatchToSqlite(db, modelSig, ratingScope, sqliteEntries);
            } catch (error) {
              for (const miss of uniqueMisses) {
                miss.reject(error);
              }
            } finally {
              control.settled = true;
              for (const miss of uniqueMisses) {
                this.inFlight.delete(miss.compositeKey);
              }
            }
          })(ownBatchControl)
        : null;

    try {
      const waitTasks: Promise<void>[] = [];

      for (const miss of uniqueMisses) {
        waitTasks.push(
          raceWithCallerSignal(miss.promise, signal).then((vec) => {
            for (const idx of miss.indices) {
              results[idx] = new Float32Array(vec);
            }
          }),
        );
      }

      for (const item of awaitingInFlight) {
        waitTasks.push(
          raceWithCallerSignal(item.promise, signal).then((vec) => {
            results[item.index] = new Float32Array(vec);
          }),
        );
      }

      if (waitTasks.length > 0) {
        await Promise.all(waitTasks);
      }
      if (ownWorkPromise && !signal?.aborted) {
        await ownWorkPromise;
      }

      return {
        vectors: results as Float32Array[],
        memoryHits,
        sqliteHits,
        singleFlightHits,
        computed,
      };
    } finally {
      signal?.removeEventListener('abort', onCallerAbort);
      releaseCallerWaiters(Boolean(signal?.aborted));
    }
  }

  async embedOne(
    request: Omit<EmbeddingBatchRequest, 'texts'> & { text: string },
  ): Promise<Float32Array> {
    const res = await this.embedBatch({
      ...request,
      texts: [request.text],
    });
    return res.vectors[0]!;
  }

  /** Evict all in-memory entries belonging to a specific project (e.g. on project switch/close). */
  invalidateProject(projectDir: string): number {
    const prefix = `${normalizeProjectScopeKey(projectDir)}\0`;
    let removed = 0;
    for (const key of this.memoryLru.keys()) {
      if (key.startsWith(prefix)) {
        this.memoryLru.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** Evict all in-memory entries belonging to a retired model signature across all projects. */
  invalidateModel(modelSig: string): number {
    const marker = `\0${modelSig}\0`;
    let removed = 0;
    for (const key of this.memoryLru.keys()) {
      if (key.includes(marker)) {
        this.memoryLru.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.memoryLru.clear();
  }
}

let sharedInstance: SharedEmbeddingCache | undefined;

export function getSharedEmbeddingCache(): SharedEmbeddingCache {
  if (!sharedInstance) {
    sharedInstance = new SharedEmbeddingCache();
  }
  return sharedInstance;
}

export function resetSharedEmbeddingCacheForTest(): void {
  sharedInstance?.clear();
  sharedInstance = undefined;
}

registerManagedDbCloser(() => {
  sharedInstance?.clear();
});
