import type Database from 'better-sqlite3';
import { isSqliteVecAvailable, loadSqliteVec } from '@closure/storage-engine/db/sqliteVecLoader';

export type SyntheticQueryEmbedder = (
  query: string,
  signal?: AbortSignal,
) => Promise<number[] | null>;

const DEFAULT_EMBED_DIM = 1024;
let currentEmbedder: SyntheticQueryEmbedder | null = null;
let vectorRuntimeAvailable = true;

function toFloatBuffer(vec: readonly number[]): Buffer {
  const f32 = Float32Array.from(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function setSyntheticQueryEmbedder(embedder: SyntheticQueryEmbedder | null): void {
  currentEmbedder = embedder;
}

export function setSyntheticVectorAvailable(available: boolean): void {
  vectorRuntimeAvailable = available;
}

export function wrapSearchClosureWithDeps<
  T extends (
    projectId: string,
    query: string,
    opts?: any,
    deps?: {
      resolveModel?: () => any;
      embed?: (model: any, text: string, signal?: AbortSignal) => Promise<number[]>;
    },
  ) => Promise<any>,
>(fn: T): T {
  return (async (projectId: string, query: string, opts?: any, deps?: any) => {
    const prev = currentEmbedder;
    const model = deps?.resolveModel?.() ?? null;
    currentEmbedder =
      model && deps?.embed ? (q: string, sig?: AbortSignal) => deps.embed(model, q, sig) : null;
    try {
      return await fn(projectId, query, opts, deps);
    } finally {
      currentEmbedder = prev;
    }
  }) as T;
}

export function wrapSearchCraftWithDeps<
  T extends (
    query: string,
    opts?: any,
    deps?: {
      resolveModel?: () => any;
      embed?: (model: any, text: string, signal?: AbortSignal) => Promise<number[]>;
    },
  ) => Promise<any>,
>(fn: T): T {
  return (async (query: string, opts?: any, deps?: any) => {
    const prev = currentEmbedder;
    const model = deps?.resolveModel?.() ?? null;
    currentEmbedder =
      model && deps?.embed ? (q: string, sig?: AbortSignal) => deps.embed(model, q, sig) : null;
    try {
      return await fn(query, opts, deps);
    } finally {
      currentEmbedder = prev;
    }
  }) as T;
}

export function ensureLegacyVecTables(
  db: Database.Database,
  dim: number = DEFAULT_EMBED_DIM,
): boolean {
  const loaded = loadSqliteVec(db);
  if (!loaded) return false;
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS entry_vec USING vec0(
      vector_id TEXT PRIMARY KEY,
      project_id TEXT partition key,
      entry_id TEXT,
      entry_type TEXT,
      source_kind TEXT,
      vector_kind TEXT,
      status TEXT,
      visibility TEXT,
      embedding float[${dim}] distance_metric=cosine
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS closure_craft_vec USING vec0(
      vector_id TEXT PRIMARY KEY,
      craft_id TEXT,
      craft_type TEXT,
      source_kind TEXT,
      vector_kind TEXT,
      embedding float[${dim}] distance_metric=cosine
    );
  `);
  return true;
}

export function createSyntheticVectorIntegrationOverrides() {
  return {
    vectorIntegrationAvailable: () => vectorRuntimeAvailable && isSqliteVecAvailable(),
    qualifyWriterEntries: async (
      _lane: 'entry' | 'craft',
      ids: readonly string[],
      signal?: AbortSignal,
      onRead?: (read: { id: string; proof: string; assertCurrent: () => void }) => void,
    ): Promise<string[]> => {
      signal?.throwIfAborted();
      const out = [...ids];
      if (onRead) {
        for (const id of out) {
          onRead({ id, proof: 'synthetic', assertCurrent: () => signal?.throwIfAborted() });
        }
      }
      return out;
    },
    searchWriterVectors: async (
      query: string,
      lane: 'entry' | 'craft',
      eligibleIds: readonly string[],
      limit: number,
      options?: {
        projectId?: string;
        signal?: AbortSignal;
        onArchiveSelection?: (basis: unknown, assertCurrent: () => void) => void;
      },
    ): Promise<Array<{ entryId: string; vectorKind: string; distance: number }>> => {
      options?.signal?.throwIfAborted();
      if (
        !vectorRuntimeAvailable ||
        !isSqliteVecAvailable() ||
        !currentEmbedder ||
        eligibleIds.length === 0
      ) {
        options?.onArchiveSelection?.({ recipe: 'synthetic-vec0:v1', empty: true }, () =>
          options?.signal?.throwIfAborted(),
        );
        return [];
      }
      const queryVec = await currentEmbedder(query, options?.signal);
      options?.signal?.throwIfAborted();
      if (!queryVec || queryVec.length === 0) {
        options?.onArchiveSelection?.({ recipe: 'synthetic-vec0:v1', empty: true }, () =>
          options?.signal?.throwIfAborted(),
        );
        return [];
      }
      const { getDb } = await import('@closure/storage-engine/db');
      const db = getDb();
      const table = lane === 'entry' ? 'entry_vec' : 'closure_craft_vec';
      const idCol = lane === 'entry' ? 'entry_id' : 'craft_id';
      const countRow = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
      const k = Math.max(limit, countRow.n);
      if (k <= 0) return [];
      const eligibleSet = new Set(eligibleIds);
      const qBuf = toFloatBuffer(queryVec);
      const rows = (
        lane === 'entry' && options?.projectId
          ? db
              .prepare(
                `SELECT ${idCol} AS entryId, vector_kind AS vectorKind, distance
               FROM ${table}
               WHERE project_id = ? AND embedding MATCH ? AND k = ?
               ORDER BY distance`,
              )
              .all(options.projectId, qBuf, k)
          : db
              .prepare(
                `SELECT ${idCol} AS entryId, vector_kind AS vectorKind, distance
               FROM ${table}
               WHERE embedding MATCH ? AND k = ?
               ORDER BY distance`,
              )
              .all(qBuf, k)
      ) as Array<{ entryId: string; vectorKind: string; distance: number }>;
      const best = new Map<string, { entryId: string; vectorKind: string; distance: number }>();
      for (const row of rows) {
        if (!eligibleSet.has(row.entryId)) continue;
        if (!best.has(row.entryId)) best.set(row.entryId, row);
      }
      const selected = [...best.values()].slice(0, limit);
      options?.onArchiveSelection?.({ recipe: 'synthetic-vec0:v1', selected }, () =>
        options?.signal?.throwIfAborted(),
      );
      return selected;
    },
  };
}
