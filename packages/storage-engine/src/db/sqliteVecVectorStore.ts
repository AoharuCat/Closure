import type Database from 'better-sqlite3';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { openManagedSqliteDatabase } from './index';
import * as sqliteVecLoader from './sqliteVecLoader';
import {
  validateVector,
  vectorBindingSchema,
  vectorDigest,
  vectorPayloadKey,
  vectorPayloadSchema,
  vectorScopeKey,
  vectorTableName,
  type VectorBinding,
  type VectorCandidate,
  type VectorRecord,
  type VectorStore,
} from './vectorStore';

const FORMAT_VERSION = 'sqlite-vec-v1';
const FLOAT32_BYTES = 4;

const EXPECTED_COLUMNS: ReadonlyArray<{
  readonly name: string;
  readonly type: string;
  readonly pk: number;
}> = [
  { name: 'payload_key', type: 'TEXT', pk: 1 },
  { name: 'scope_key', type: 'TEXT', pk: 0 },
  { name: 'space_id', type: 'TEXT', pk: 0 },
  { name: 'generation', type: 'TEXT', pk: 0 },
  { name: 'payload_json', type: 'TEXT', pk: 0 },
  { name: 'entry_id', type: 'TEXT', pk: 0 },
  { name: 'vector_id', type: 'TEXT', pk: 0 },
  { name: 'vector_kind', type: 'TEXT', pk: 0 },
  { name: 'vector', type: 'BLOB', pk: 0 },
];

type TableInfoRow = {
  name: string;
  type: string;
  notnull: number;
  pk: number;
};

type StoredVectorRow = {
  payload_key: string;
  payload_json: string;
  entry_id: string;
  vector_id: string;
  vector_kind: string;
  vector: Buffer;
};

type SearchVectorRow = {
  payload_key: string;
  payload_json: string;
  entry_id: string;
  vector_id: string;
  vector_kind: string;
  vector_bytes: number;
  distance: number | null;
};

export interface SqliteVecSearchOptions {
  limit: number;
  rowBudget: number;
  deduplicateEntries?: boolean;
  distanceType?: 'cosine' | 'l2';
}

function assertValidKeys(keys: readonly string[]): void {
  if (!keys.every((key) => /^[a-f0-9]{64}$/.test(key))) {
    throw new Error('vector-store/invalid-payload-key');
  }
}

function encodeVectorBlob(vector: readonly number[]): Buffer {
  const f32 = Float32Array.from(vector);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function decodeVectorBlob(blob: unknown, dimension: number): number[] {
  if (
    !Buffer.isBuffer(blob) ||
    !Number.isSafeInteger(dimension) ||
    dimension < 1 ||
    blob.byteLength % FLOAT32_BYTES !== 0 ||
    blob.byteLength !== dimension * FLOAT32_BYTES
  ) {
    throw new Error('vector-store/corrupt-payload');
  }
  let f32: Float32Array;
  if (blob.byteOffset % FLOAT32_BYTES === 0) {
    f32 = new Float32Array(blob.buffer, blob.byteOffset, dimension);
  } else {
    // Copy unaligned pooled Buffer slices into a 4-byte-aligned Uint8Array instead of throwing V8 RangeError.
    const aligned = Uint8Array.from(blob);
    f32 = new Float32Array(aligned.buffer, aligned.byteOffset, dimension);
  }
  return validateVector(Array.from(f32), dimension);
}

function loadSqliteVecOnConnection(db: Database.Database): void {
  const candidate = sqliteVecLoader.resolveSqliteVecExtensionPath();
  if (!candidate) {
    throw new Error(
      `vector-store/sqlite-vec-unavailable: no loadable binary for ${process.platform}-${process.arch}`,
    );
  }
  try {
    db.loadExtension(candidate);
  } catch (error) {
    throw new Error(
      `vector-store/sqlite-vec-unavailable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function createSchemaAndMeta(db: Database.Database, binding: VectorBinding): void {
  db.exec(`
    CREATE TABLE vector_store_meta (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    ) STRICT;
    CREATE TABLE vector_records (
      payload_key TEXT PRIMARY KEY NOT NULL,
      scope_key TEXT NOT NULL,
      space_id TEXT NOT NULL,
      generation TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      vector_id TEXT NOT NULL,
      vector_kind TEXT NOT NULL,
      vector BLOB NOT NULL
    ) STRICT;
  `);
  const insertMeta = db.prepare('INSERT INTO vector_store_meta(key, value) VALUES(?, ?)');
  insertMeta.run('format_version', FORMAT_VERSION);
  insertMeta.run('closure.vector.binding', vectorDigest(binding));
  insertMeta.run('dimension', String(binding.dimension));
  insertMeta.run('scope_key', vectorScopeKey(binding));
  insertMeta.run('space_id', binding.spaceId);
  insertMeta.run('generation', binding.generation);
}

function verifySchemaAndBinding(db: Database.Database, binding: VectorBinding): void {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('vector_store_meta', 'vector_records')",
    )
    .all() as Array<{ name: string }>;
  if (tables.length !== 2) {
    throw new Error('vector-store/schema-mismatch');
  }

  const metaRows = db.prepare('SELECT key, value FROM vector_store_meta').all() as Array<{
    key: string;
    value: string;
  }>;
  const meta = new Map(metaRows.map((row) => [row.key, row.value]));
  if (
    meta.get('closure.vector.binding') !== vectorDigest(binding) ||
    meta.get('dimension') !== String(binding.dimension) ||
    meta.get('scope_key') !== vectorScopeKey(binding) ||
    meta.get('space_id') !== binding.spaceId ||
    meta.get('generation') !== binding.generation
  ) {
    throw new Error('vector-store/schema-mismatch');
  }

  const columns = db.pragma('table_info(vector_records)') as TableInfoRow[];
  if (
    columns.length !== EXPECTED_COLUMNS.length ||
    !columns.every((col, index) => {
      const expected = EXPECTED_COLUMNS[index]!;
      return (
        col.name === expected.name &&
        col.type.toUpperCase() === expected.type &&
        col.pk === expected.pk
      );
    })
  ) {
    throw new Error('vector-store/schema-mismatch');
  }

  // SQL NOT(fence) misses NULL/UNKNOWN. Every physical row must belong to this exact binding.
  const scopeKey = vectorScopeKey(binding);
  const counts = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM vector_records) AS total,
        (SELECT COUNT(*) FROM vector_records WHERE scope_key = ? AND space_id = ? AND generation = ?) AS fenced`,
    )
    .get(scopeKey, binding.spaceId, binding.generation) as { total: number; fenced: number };
  if (counts.total !== counts.fenced) {
    throw new Error('vector-store/binding-mismatch');
  }

  if (columns.some((col) => col.notnull !== 1)) {
    throw new Error(
      `vector-store/schema-mismatch: nullability ${JSON.stringify({
        fields: columns.map((col) => [col.name, col.notnull === 0]),
      })}`,
    );
  }

  const expectedBytes = binding.dimension * FLOAT32_BYTES;
  const badVectors = db
    .prepare(
      "SELECT COUNT(*) AS n FROM vector_records WHERE typeof(vector) != 'blob' OR length(vector) != ?",
    )
    .get(expectedBytes) as { n: number };
  if (badVectors.n > 0) {
    throw new Error('vector-store/schema-mismatch');
  }
}

/**
 * One host-owned writer per directory, backed by better-sqlite3 + sqlite-vec.
 * Supplies storage operations only, never a queue, lease or permission.
 *
 * Each binding maps to `<directory>/<vectorTableName(binding)>.sqlite`.
 * Legacy `.lance` directories/files in the same directory are safely ignored.
 */
export class SqliteVecVectorStore implements VectorStore {
  readonly binding: VectorBinding;
  readonly bindingDigest: string;
  private readonly scopeKey: string;
  private closed = false;
  private searchCosineStmt: Database.Statement | null = null;
  private searchL2Stmt: Database.Statement | null = null;
  // Pure content-addressed memoization for immutable (binding, payload_json) verification:
  // every read still checks exact byte-for-byte equality against live SQLite row columns so
  // any on-disk tampering immediately misses and fails full Zod + SHA-256 verification.
  private readonly verifiedSearchRows = new Map<
    string,
    {
      readonly payloadJson: string;
      readonly entryId: string;
      readonly vectorId: string;
      readonly vectorKind: string;
    }
  >();

  private constructor(
    binding: VectorBinding,
    private readonly db: Database.Database,
  ) {
    this.binding = Object.freeze({ ...binding, work: Object.freeze({ ...binding.work }) });
    this.bindingDigest = vectorDigest(this.binding);
    this.scopeKey = vectorScopeKey(this.binding);
  }

  /**
   * Resolve the physical SQLite file path for a binding inside an admitted directory.
   * Legacy `.lance` artifacts remain untouched and never collide with `.sqlite` files.
   */
  static filePathFor(directory: string, binding: VectorBinding): string {
    return path.join(directory, `${vectorTableName(binding)}.sqlite`);
  }

  /** directory must already be admitted by the shell path/owner boundary. create never overwrites a generation. */
  static async open(
    directory: string,
    input: VectorBinding,
    mode: 'create' | 'open' | 'open-or-create',
  ): Promise<SqliteVecVectorStore> {
    const binding = vectorBindingSchema.parse(input);
    if (!path.isAbsolute(directory) || /^[\\/]{2}/.test(directory)) {
      throw new Error('vector-store/local-absolute-directory-required');
    }

    const dbPath = SqliteVecVectorStore.filePathFor(directory, binding);
    const existedBeforeOpen = existsSync(dbPath);
    if (mode === 'open' && !existedBeforeOpen) {
      throw new Error('vector-store/not-found');
    }
    if (mode === 'create' && existedBeforeOpen) {
      throw new Error('vector-store/already-exists');
    }
    if (mode !== 'open') {
      mkdirSync(directory, { recursive: true });
    }

    const createdNewFile = mode !== 'open' && !existedBeforeOpen;
    const db = openManagedSqliteDatabase(dbPath, {
      fileMustExist: mode === 'open',
      synchronous: 'NORMAL',
    });
    try {
      loadSqliteVecOnConnection(db);

      const initialize = db.transaction(() => {
        const existing = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('vector_store_meta', 'vector_records')",
          )
          .all() as Array<{ name: string }>;

        if (mode === 'create') {
          if (existing.length > 0) {
            throw new Error('vector-store/already-exists');
          }
          createSchemaAndMeta(db, binding);
        } else if (mode === 'open-or-create') {
          if (existing.length === 0) {
            createSchemaAndMeta(db, binding);
          } else if (existing.length !== 2) {
            throw new Error('vector-store/schema-mismatch');
          }
        }
        verifySchemaAndBinding(db, binding);
      });

      if (mode === 'open') {
        verifySchemaAndBinding(db, binding);
      } else {
        initialize.immediate();
      }

      return new SqliteVecVectorStore(binding, db);
    } catch (error) {
      try {
        db.close();
      } catch {
        // Preserve original open/validation error.
      }
      if (
        createdNewFile &&
        !(error instanceof Error && error.message === 'vector-store/already-exists')
      ) {
        for (const artifact of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
          try {
            rmSync(artifact, { force: true });
          } catch {
            // Best-effort cleanup so a failed create never leaves a 0-byte lock-out file behind.
          }
        }
      }
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('vector-store/closed');
    }
  }

  async put(records: readonly VectorRecord[]): Promise<{ inserted: number }> {
    this.assertOpen();
    const seen = new Set<string>();
    const rows = records.map((record) => {
      const payload = vectorPayloadSchema.parse(record.payload);
      const key = vectorPayloadKey(this.binding, payload);
      if (seen.has(key)) throw new Error('vector-store/duplicate-payload-key');
      seen.add(key);
      const validated = validateVector(record.vector, this.binding.dimension);
      return {
        payload_key: key,
        scope_key: this.scopeKey,
        space_id: this.binding.spaceId,
        generation: this.binding.generation,
        payload_json: JSON.stringify(payload),
        entry_id: payload.entryId,
        vector_id: payload.vectorId,
        vector_kind: payload.vectorKind,
        vector: encodeVectorBlob(validated),
      };
    });
    if (rows.length === 0) return { inserted: 0 };

    const insertStmt = this.db.prepare(
      `INSERT OR IGNORE INTO vector_records(
        payload_key, scope_key, space_id, generation, payload_json, entry_id, vector_id, vector_kind, vector
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const verifyStmt = this.db.prepare(
      `SELECT COUNT(*) AS n FROM vector_records
       WHERE scope_key = ? AND space_id = ? AND generation = ?
         AND payload_key IN (SELECT value FROM json_each(?))`,
    );

    const inserted = this.db
      .transaction(() => {
        let count = 0;
        // Revision/occurrence-addressed immutable rows: an old completion cannot replace a newer payload.
        for (const row of rows) {
          const result = insertStmt.run(
            row.payload_key,
            row.scope_key,
            row.space_id,
            row.generation,
            row.payload_json,
            row.entry_id,
            row.vector_id,
            row.vector_kind,
            row.vector,
          );
          count += result.changes;
        }
        const present = verifyStmt.get(
          this.scopeKey,
          this.binding.spaceId,
          this.binding.generation,
          JSON.stringify([...seen]),
        ) as { n: number };
        if (present.n !== rows.length) {
          throw new Error('vector-store/incomplete-write');
        }
        return count;
      })
      .immediate();

    return { inserted };
  }

  async get(keys: readonly string[]): Promise<Map<string, VectorRecord>> {
    this.assertOpen();
    assertValidKeys(keys);
    const results = new Map<string, VectorRecord>();
    if (keys.length === 0) return results;

    const uniqueKeys = [...new Set(keys)];
    const rows = this.db
      .prepare(
        `SELECT payload_key, payload_json, entry_id, vector_id, vector_kind, vector
         FROM vector_records
         WHERE scope_key = ? AND space_id = ? AND generation = ?
           AND payload_key IN (SELECT value FROM json_each(?))`,
      )
      .all(
        this.scopeKey,
        this.binding.spaceId,
        this.binding.generation,
        JSON.stringify(uniqueKeys),
      ) as StoredVectorRow[];

    if (rows.length > uniqueKeys.length) {
      throw new Error('vector-store/duplicate-stored-keys');
    }

    for (const row of rows) {
      const payload = vectorPayloadSchema.parse(JSON.parse(String(row.payload_json)));
      const key = vectorPayloadKey(this.binding, payload);
      if (
        key !== row.payload_key ||
        payload.entryId !== row.entry_id ||
        payload.vectorId !== row.vector_id ||
        payload.vectorKind !== row.vector_kind ||
        results.has(key)
      ) {
        throw new Error('vector-store/corrupt-payload');
      }
      const vector = decodeVectorBlob(row.vector, this.binding.dimension);
      results.set(key, { payload, vector });
    }
    return results;
  }

  async remove(keys: readonly string[]): Promise<void> {
    this.assertOpen();
    assertValidKeys(keys);
    if (keys.length === 0) return;

    const uniqueKeys = [...new Set(keys)];
    // Only the exact tombstoned payloads are removed; late cleanup cannot erase a newer revision.
    this.db
      .prepare(
        `DELETE FROM vector_records
         WHERE scope_key = ? AND space_id = ? AND generation = ?
           AND payload_key IN (SELECT value FROM json_each(?))`,
      )
      .run(
        this.scopeKey,
        this.binding.spaceId,
        this.binding.generation,
        JSON.stringify(uniqueKeys),
      );
    for (const key of uniqueKeys) {
      this.verifiedSearchRows.delete(key);
    }
  }

  async search(
    vector: readonly number[],
    eligibleKeys: readonly string[],
    options: SqliteVecSearchOptions,
  ): Promise<{ candidates: VectorCandidate[]; examined: number; budgetExhausted: boolean }> {
    this.assertOpen();
    const query = validateVector(vector, this.binding.dimension);
    assertValidKeys(eligibleKeys);
    if (
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      !Number.isSafeInteger(options.rowBudget) ||
      options.rowBudget < options.limit
    ) {
      throw new Error('vector-store/invalid-query-budget');
    }
    const distanceType = options.distanceType ?? 'cosine';
    if (distanceType !== 'cosine' && distanceType !== 'l2') {
      throw new Error('vector-store/invalid-distance-type');
    }
    if (eligibleKeys.length === 0) {
      return { candidates: [], examined: 0, budgetExhausted: false };
    }

    const uniqueKeys = [...new Set(eligibleKeys)];
    const rowsToRead = Math.min(options.rowBudget, uniqueKeys.length);
    const queryBlob = encodeVectorBlob(query);

    let stmt: Database.Statement;
    if (distanceType === 'l2') {
      if (this.searchL2Stmt === null) {
        this.searchL2Stmt = this.db.prepare(
          `SELECT payload_key, payload_json, entry_id, vector_id, vector_kind,
                  length(vector) AS vector_bytes,
                  vec_distance_L2(vector, ?) AS distance
           FROM vector_records
           WHERE scope_key = ? AND space_id = ? AND generation = ?
             AND payload_key IN (SELECT value FROM json_each(?))
           ORDER BY distance ASC, payload_key ASC
           LIMIT ?`,
        );
      }
      stmt = this.searchL2Stmt;
    } else {
      if (this.searchCosineStmt === null) {
        this.searchCosineStmt = this.db.prepare(
          `SELECT payload_key, payload_json, entry_id, vector_id, vector_kind,
                  length(vector) AS vector_bytes,
                  vec_distance_cosine(vector, ?) AS distance
           FROM vector_records
           WHERE scope_key = ? AND space_id = ? AND generation = ?
             AND payload_key IN (SELECT value FROM json_each(?))
           ORDER BY distance ASC, payload_key ASC
           LIMIT ?`,
        );
      }
      stmt = this.searchCosineStmt;
    }

    // Mandatory complete eligibility set is applied BEFORE top-k; no optional/global/postfilter path.
    const rows = stmt.all(
      queryBlob,
      this.scopeKey,
      this.binding.spaceId,
      this.binding.generation,
      JSON.stringify(uniqueKeys),
      rowsToRead,
    ) as SearchVectorRow[];

    const expectedBytes = this.binding.dimension * FLOAT32_BYTES;
    const seen = new Set<string>();
    const hits: VectorCandidate[] = rows.map((row) => {
      if (row.vector_bytes !== expectedBytes) {
        throw new Error('vector-store/corrupt-payload');
      }
      const rawPayloadJson = String(row.payload_json);
      let key: string;
      let entryId: string;
      let vectorId: string;
      let vectorKind: string;
      const verified = this.verifiedSearchRows.get(row.payload_key);
      if (
        verified !== undefined &&
        verified.payloadJson === rawPayloadJson &&
        verified.entryId === row.entry_id &&
        verified.vectorId === row.vector_id &&
        verified.vectorKind === row.vector_kind &&
        !seen.has(row.payload_key)
      ) {
        key = row.payload_key;
        entryId = verified.entryId;
        vectorId = verified.vectorId;
        vectorKind = verified.vectorKind;
      } else {
        const payload = vectorPayloadSchema.parse(JSON.parse(rawPayloadJson));
        key = vectorPayloadKey(this.binding, payload);
        if (
          key !== row.payload_key ||
          payload.entryId !== row.entry_id ||
          payload.vectorId !== row.vector_id ||
          payload.vectorKind !== row.vector_kind ||
          seen.has(key)
        ) {
          throw new Error('vector-store/corrupt-payload');
        }
        entryId = payload.entryId;
        vectorId = payload.vectorId;
        vectorKind = payload.vectorKind;
        if (this.verifiedSearchRows.size >= 1024) {
          const oldest = this.verifiedSearchRows.keys().next().value;
          if (oldest !== undefined) this.verifiedSearchRows.delete(oldest);
        }
        this.verifiedSearchRows.set(key, {
          payloadJson: rawPayloadJson,
          entryId,
          vectorId,
          vectorKind,
        });
      }
      seen.add(key);
      if (
        row.distance === null ||
        typeof row.distance !== 'number' ||
        !Number.isFinite(row.distance)
      ) {
        throw new Error('vector-store/invalid-distance');
      }
      let distance = row.distance;
      if (distance < 0 && distance > -1e-6) {
        distance = 0;
      } else if (Object.is(distance, -0)) {
        distance = 0;
      }
      return {
        key,
        entryId,
        vectorId,
        vectorKind,
        distance,
      };
    });

    hits.sort((a, b) => a.distance - b.distance || a.key.localeCompare(b.key));
    const best = new Map<string, VectorCandidate>();
    for (const hit of hits) {
      if (!best.has(hit.entryId)) best.set(hit.entryId, hit);
    }
    return {
      candidates: (options.deduplicateEntries === false ? hits : [...best.values()]).slice(
        0,
        options.limit,
      ),
      examined: rows.length,
      budgetExhausted: rowsToRead < uniqueKeys.length && rows.length === rowsToRead,
    };
  }

  async count(): Promise<number> {
    this.assertOpen();
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS n FROM vector_records WHERE scope_key = ? AND space_id = ? AND generation = ?',
      )
      .get(this.scopeKey, this.binding.spaceId, this.binding.generation) as { n: number };
    return row.n;
  }

  /** Optional maintenance hook kept for VectorStore parity; refreshes SQLite query planner statistics. */
  async buildIndex(numPartitions: number): Promise<void> {
    this.assertOpen();
    if (!Number.isSafeInteger(numPartitions) || numPartitions < 1) {
      throw new Error('vector-store/invalid-partitions');
    }
    this.db.exec('ANALYZE');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.verifiedSearchRows.clear();
    this.searchCosineStmt = null;
    this.searchL2Stmt = null;
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort checkpoint on close; do not block handle release.
    }
    this.db.close();
  }
}
