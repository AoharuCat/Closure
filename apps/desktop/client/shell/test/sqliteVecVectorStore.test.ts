import Database from 'better-sqlite3';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sqliteVecLoader from '@closure/storage-engine/db/sqliteVecLoader';
import {
  decodeVectorBlob,
  SqliteVecVectorStore,
} from '@closure/storage-engine/db/sqliteVecVectorStore';
import {
  vectorDigest,
  vectorPayloadKey,
  vectorScopeKey,
  vectorTableName,
  type VectorBinding,
  type VectorPayload,
  type VectorRecord,
} from '@closure/storage-engine/db/vectorStore';
import {
  rebuildProjectVectorSources,
  rebuildRegisteredVectorSources,
  rebuildTargetVectorSources,
  type CapturedVectorGenerationInputs,
} from '../main/db/vectorRebuild';

const tempRoots: string[] = [];
const openStores: SqliteVecVectorStore[] = [];

function makeTempDir(prefix = 'sqlite-vec-store-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

const baseBinding: VectorBinding = {
  work: { namespace: 'project', registryId: '00001', workId: 'work-a' },
  lane: 'entry',
  generation: "g1'中文",
  spaceId: 'fixed/model-a/revision1/recipe1/3d',
  dimension: 3,
};

const otherProjectBinding: VectorBinding = {
  ...baseBinding,
  work: { namespace: 'project', registryId: '00002', workId: 'work-b' },
};

const globalCraftBinding: VectorBinding = {
  ...baseBinding,
  work: { namespace: 'global' },
  lane: 'craft',
};

function makePayload(id: string, overrides: Partial<VectorPayload> = {}): VectorPayload {
  return {
    entryId: `00001:${id}`,
    vectorId: `00001:${id}#body`,
    vectorKind: 'body',
    occurrenceId: `chapter-a:${id}`,
    originKey: vectorDigest({ work: baseBinding.work, source: 'chapter-a', writer: 'chapters' }),
    embeddingInputHash: vectorDigest('same deterministic text'),
    sourceFingerprint: vectorDigest({ id, revision: 1 }),
    sourceRefs: [
      {
        work: baseBinding.work,
        domain: 'chapter-file',
        sourceId: 'chapter-a',
        clock: 'chapter-file-sha',
        revision: 'r1',
      },
    ],
    provenance: {
      sourceKind: 'chapter',
      chapterId: 'chapter-a',
      chapterIndex: 1,
      charStart: 0,
      charEnd: 12,
      locator: "chapters/第一'章.md",
      quotation: '灯笼在雨巷里亮着。',
    },
    ...overrides,
  };
}

function makeRecord(
  id: string,
  vector: number[],
  overrides: Partial<VectorPayload> = {},
): VectorRecord {
  return { payload: makePayload(id, overrides), vector };
}

async function openTracked(
  directory: string,
  binding: VectorBinding,
  mode: 'create' | 'open' | 'open-or-create',
): Promise<SqliteVecVectorStore> {
  const store = await SqliteVecVectorStore.open(directory, binding, mode);
  openStores.push(store);
  return store;
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close();
    } catch {
      // ignore teardown close errors
    }
  }
  while (tempRoots.length > 0) {
    try {
      rmSync(tempRoots.pop()!, { recursive: true, force: true });
    } catch {
      // ignore Windows transient handle cleanup
    }
  }
});

describe('SqliteVecVectorStore', () => {
  it('supports create, open, open-or-create with WAL + busy_timeout=5000 and refuses overwrite', async () => {
    const root = makeTempDir();
    const dir = path.join(root, '数据 中文', 'vectors');

    await expect(SqliteVecVectorStore.open(dir, baseBinding, 'open')).rejects.toThrow(
      'vector-store/not-found',
    );

    const created = await openTracked(dir, baseBinding, 'create');
    expect(await created.count()).toBe(0);

    await expect(SqliteVecVectorStore.open(dir, baseBinding, 'create')).rejects.toThrow(
      'vector-store/already-exists',
    );

    const dbPath = SqliteVecVectorStore.filePathFor(dir, baseBinding);
    expect(existsSync(dbPath)).toBe(true);

    // Verify WAL mode on disk
    const inspector = new Database(dbPath, { readonly: true });
    try {
      expect(String(inspector.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
    } finally {
      inspector.close();
    }

    const reopened = await openTracked(dir, baseBinding, 'open-or-create');
    expect(await reopened.count()).toBe(0);

    const opened = await openTracked(dir, baseBinding, 'open');
    expect(await opened.count()).toBe(0);
  });

  it('rejects invalid directories and NUL bindings before touching disk', async () => {
    const root = makeTempDir();
    for (const bad of [
      's3://bucket/vectors',
      'relative/path',
      '\\\\server\\share\\vectors',
      '/\\server/share',
      '\\/server/share',
    ]) {
      await expect(SqliteVecVectorStore.open(bad, baseBinding, 'create')).rejects.toThrow(
        'local-absolute-directory-required',
      );
    }
    for (const field of ['generation', 'spaceId'] as const) {
      const target = path.join(root, `nul-${field}`);
      await expect(
        SqliteVecVectorStore.open(target, { ...baseBinding, [field]: 'bad\0token' }, 'create'),
      ).rejects.toThrow('nul-in-binding');
      expect(existsSync(target)).toBe(false);
    }
  });

  it('performs atomic immutable put, exact Float32 get roundtrip, idempotent remove, and cross-handle visibility', async () => {
    const dir = path.join(makeTempDir(), 'vectors');
    const a = await openTracked(dir, baseBinding, 'create');
    const b = await openTracked(dir, otherProjectBinding, 'create');
    const craft = await openTracked(dir, globalCraftBinding, 'create');

    const body = makeRecord('同名', [0.8, 0.2, 0]);
    const identity = makeRecord('同名', [0.95, 0.05, 0], {
      vectorId: '00001:同名#identity',
      vectorKind: 'identity',
    });
    const p1 = makeRecord('段1', [0.7, 0.3, 0]);
    const p2 = makeRecord('段2', [0.6, 0.4, 0]);

    expect((await a.put([body, identity, p1, p2])).inserted).toBe(4);
    expect((await a.put([body])).inserted).toBe(0);
    await expect(a.put([p1, p1])).rejects.toThrow('duplicate-payload-key');
    expect(await a.count()).toBe(4);

    // Invalid vectors fail atomically with zero partial writes
    const sparse = [1, 0, 0];
    delete sparse[1];
    for (const badVec of [
      [0, 0, 0],
      [1, 0],
      [NaN, 0, 0],
      [Infinity, 0, 0],
      [1e100, 0, 0],
      sparse,
      ['1', 0, 0],
    ] as unknown as number[][]) {
      await expect(
        a.put([makeRecord('fresh', [1, 0, 0]), makeRecord('bad', badVec)]),
      ).rejects.toThrow('invalid-cosine-vector');
    }
    expect(await a.count()).toBe(4);

    // Independent bindings stay isolated
    await b.put([
      makeRecord('同名', [1, 0, 0], {
        sourceRefs: [],
        entryId: '00002:同名',
        vectorId: '00002:同名#body',
      }),
    ]);
    await craft.put([
      makeRecord('伏笔', [1, 0, 0], {
        sourceRefs: [],
        entryId: 'craft:伏笔',
        vectorId: 'craft:伏笔#claim',
        vectorKind: 'claim',
      }),
    ]);
    expect(await b.count()).toBe(1);
    expect(await craft.count()).toBe(1);

    // Cross-handle visibility in WAL mode
    const reader = await openTracked(dir, baseBinding, 'open');
    expect(await reader.count()).toBe(4);
    const temp = makeRecord('temp', [0.5, 0.5, 0]);
    const tempKey = vectorPayloadKey(a.binding, temp.payload);
    await a.put([temp]);
    expect(await reader.count()).toBe(5);
    await a.remove([tempKey]);
    await a.remove([tempKey]); // idempotent replay
    expect(await reader.count()).toBe(4);

    // Exact get roundtrip with Chinese provenance
    const kBody = vectorPayloadKey(a.binding, body.payload);
    const kP1 = vectorPayloadKey(a.binding, p1.payload);
    const fetched = await a.get([kBody, kP1, 'f'.repeat(64)]);
    expect(fetched.size).toBe(2);
    expect(fetched.get(kBody)).toEqual({
      payload: body.payload,
      vector: body.vector.map(Math.fround),
    });
    expect(fetched.get(kP1)?.payload.provenance).toEqual(p1.payload.provenance);
  });

  it('supports pre-filtered cosine and L2 search, entry deduplication, rowBudget exhaustion, and buildIndex', async () => {
    const dir = path.join(makeTempDir(), 'vectors');
    const store = await openTracked(dir, baseBinding, 'create');

    const body = makeRecord('同名', [0.8, 0.2, 0]);
    const identity = makeRecord('同名', [0.95, 0.05, 0], {
      vectorId: '00001:同名#identity',
      vectorKind: 'identity',
    });
    const p1 = makeRecord('段1', [0.7, 0.3, 0]);
    const p2 = makeRecord('段2', [0, 1, 0]);
    const hidden = makeRecord('hidden', [1, 0, 0]);
    await store.put([body, identity, p1, p2, hidden]);

    const kBody = vectorPayloadKey(store.binding, body.payload);
    const kIdentity = vectorPayloadKey(store.binding, identity.payload);
    const kP1 = vectorPayloadKey(store.binding, p1.payload);
    const kP2 = vectorPayloadKey(store.binding, p2.payload);
    const eligible = [kBody, kIdentity, kP1, kP2];

    // Pre-filtering excludes hidden [1,0,0] even though it has distance 0
    const cosTop1 = await store.search([1, 0, 0], eligible, { limit: 1, rowBudget: 1 });
    expect(cosTop1.candidates).toHaveLength(1);
    expect(cosTop1.candidates[0]!.key).toBe(kIdentity);
    expect(cosTop1.candidates[0]!.vectorKind).toBe('identity');
    expect(cosTop1.budgetExhausted).toBe(true);

    // Deduplicated vs non-deduplicated search
    const dedup = await store.search([1, 0, 0], eligible, { limit: 4, rowBudget: 4 });
    expect(dedup.candidates.map((c) => c.entryId)).toEqual([
      '00001:同名',
      '00001:段1',
      '00001:段2',
    ]);
    expect(dedup.candidates[2]!.distance).toBeCloseTo(1, 5);
    expect(dedup.budgetExhausted).toBe(false);

    const raw = await store.search([1, 0, 0], eligible, {
      limit: 4,
      rowBudget: 4,
      deduplicateEntries: false,
    });
    expect(raw.candidates).toHaveLength(4);
    expect(raw.candidates.map((c) => c.key)).toEqual([kIdentity, kBody, kP1, kP2]);

    // L2 distance metric
    const l2 = await store.search([1, 0, 0], [kBody, kP2], {
      limit: 2,
      rowBudget: 2,
      distanceType: 'l2',
    });
    expect(l2.candidates[0]!.key).toBe(kBody);
    expect(l2.candidates[1]!.key).toBe(kP2);
    expect(l2.candidates[1]!.distance).toBeCloseTo(Math.SQRT2, 5);

    // Empty eligible set
    expect(await store.search([1, 0, 0], [], { limit: 1, rowBudget: 1 })).toEqual({
      candidates: [],
      examined: 0,
      budgetExhausted: false,
    });

    // Invalid query budget & buildIndex
    await expect(store.search([1, 0, 0], eligible, { limit: 3, rowBudget: 2 })).rejects.toThrow(
      'invalid-query-budget',
    );
    await expect(store.buildIndex(0)).rejects.toThrow('invalid-partitions');
    await store.buildIndex(1);
    const appended = makeRecord('after-index', [0.999, 0.001, 0]);
    const kAppended = vectorPayloadKey(store.binding, appended.payload);
    await store.put([appended]);
    const afterIndex = await store.search([1, 0, 0], [...eligible, kAppended], {
      limit: 1,
      rowBudget: 5,
    });
    expect(afterIndex.candidates[0]!.key).toBe(kAppended);
  });

  it('peacefully ignores legacy .lance directories/files without crashing or touching project.yaml', async () => {
    const projectRoot = makeTempDir('legacy-lance-');
    const projectYaml = path.join(projectRoot, 'project.yaml');
    const originalYaml = 'meta:\n  id: legacy-work\n  name: Legacy Novel\n';
    writeFileSync(projectYaml, originalYaml, 'utf8');

    const vectorDir = path.join(projectRoot, 'vectors');
    const legacyLanceDir = path.join(vectorDir, `${vectorTableName(baseBinding)}.lance`);
    mkdirSync(legacyLanceDir, { recursive: true });
    writeFileSync(path.join(legacyLanceDir, '_latest.manifest'), 'legacy-lance-bytes', 'utf8');
    writeFileSync(path.join(vectorDir, 'orphan.lance'), 'legacy-file', 'utf8');

    // Mode 'open' cleanly reports not-found when only legacy .lance exists
    await expect(SqliteVecVectorStore.open(vectorDir, baseBinding, 'open')).rejects.toThrow(
      'vector-store/not-found',
    );

    // Mode 'open-or-create' cleanly initializes SQLite store while leaving legacy files & project.yaml intact
    const store = await openTracked(vectorDir, baseBinding, 'open-or-create');
    const rec = makeRecord('migrated', [1, 0, 0]);
    expect((await store.put([rec])).inserted).toBe(1);
    const key = vectorPayloadKey(store.binding, rec.payload);
    expect(
      (await store.search([1, 0, 0], [key], { limit: 1, rowBudget: 1 })).candidates,
    ).toHaveLength(1);

    expect(readFileSync(projectYaml, 'utf8')).toBe(originalYaml);
    expect(readFileSync(path.join(legacyLanceDir, '_latest.manifest'), 'utf8')).toBe(
      'legacy-lance-bytes',
    );
    expect(readFileSync(path.join(vectorDir, 'orphan.lance'), 'utf8')).toBe('legacy-file');
  });

  it('rejects schema nullability tampering and NULL/foreign fence rows on open', async () => {
    const dir = path.join(makeTempDir(), 'vectors');

    for (const withNullRow of [false, true]) {
      const address: VectorBinding = { ...baseBinding, generation: `corrupt-null-${withNullRow}` };
      const created = await SqliteVecVectorStore.open(dir, address, 'create');
      created.close();

      const dbPath = SqliteVecVectorStore.filePathFor(dir, address);
      const raw = new Database(dbPath);
      try {
        raw.exec(`
          DROP TABLE vector_records;
          CREATE TABLE vector_records (
            payload_key TEXT PRIMARY KEY NOT NULL,
            scope_key TEXT,
            space_id TEXT NOT NULL,
            generation TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            entry_id TEXT NOT NULL,
            vector_id TEXT NOT NULL,
            vector_kind TEXT NOT NULL,
            vector BLOB NOT NULL
          );
        `);
        if (withNullRow) {
          const payload = makePayload('null-fence');
          raw
            .prepare('INSERT INTO vector_records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(
              vectorPayloadKey(address, payload),
              null,
              address.spaceId,
              address.generation,
              JSON.stringify(payload),
              payload.entryId,
              payload.vectorId,
              payload.vectorKind,
              Buffer.from(new Float32Array([1, 0, 0]).buffer),
            );
        }
      } finally {
        raw.close();
      }

      await expect(SqliteVecVectorStore.open(dir, address, 'open')).rejects.toThrow(
        withNullRow ? 'vector-store/binding-mismatch' : 'vector-store/schema-mismatch',
      );
    }

    // Verify metadata mismatch (e.g. dimension mismatch) is rejected
    const dimAddress: VectorBinding = { ...baseBinding, generation: 'dim-check' };
    const dimStore = await SqliteVecVectorStore.open(dir, dimAddress, 'create');
    dimStore.close();
    const rawDim = new Database(SqliteVecVectorStore.filePathFor(dir, dimAddress));
    try {
      rawDim.prepare("UPDATE vector_store_meta SET value = '999' WHERE key = 'dimension'").run();
    } finally {
      rawDim.close();
    }
    await expect(SqliteVecVectorStore.open(dir, dimAddress, 'open')).rejects.toThrow(
      'vector-store/schema-mismatch',
    );

    // Verify idempotent close
    const closable = await SqliteVecVectorStore.open(
      dir,
      { ...baseBinding, generation: 'close-idempotent' },
      'create',
    );
    closable.close();
    expect(() => closable.close()).not.toThrow();
    await expect(closable.count()).rejects.toThrow();
  });

  it('persists data across close and reopen with exact scope key verification', async () => {
    const dir = path.join(makeTempDir(), 'reopen');
    const store = await SqliteVecVectorStore.open(dir, baseBinding, 'create');
    const rec = makeRecord('persist', [0.6, 0.8, 0]);
    const key = vectorPayloadKey(store.binding, rec.payload);
    await store.put([rec]);
    store.close();

    const reopened = await openTracked(dir, baseBinding, 'open');
    expect(vectorScopeKey(reopened.binding)).toBe(vectorScopeKey(baseBinding));
    expect(await reopened.count()).toBe(1);
    const loaded = (await reopened.get([key])).get(key);
    expect(loaded).toEqual({ payload: rec.payload, vector: rec.vector.map(Math.fround) });
  });

  it('cleans up newly created sqlite/wal/shm files when mode=create initialization fails (CR-wave-b-7)', async () => {
    const dir = path.join(makeTempDir('create-fail-'), 'vectors');
    const dbPath = SqliteVecVectorStore.filePathFor(dir, baseBinding);

    const spy = vi.spyOn(sqliteVecLoader, 'resolveSqliteVecExtensionPath').mockReturnValue(null);
    try {
      await expect(SqliteVecVectorStore.open(dir, baseBinding, 'create')).rejects.toThrow(
        'vector-store/sqlite-vec-unavailable',
      );
      expect(existsSync(dbPath)).toBe(false);
      expect(existsSync(`${dbPath}-wal`)).toBe(false);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
    } finally {
      spy.mockRestore();
    }

    // Retry with working extension must NOT be locked out by a 0-byte leftover file
    const created = await openTracked(dir, baseBinding, 'create');
    expect(await created.count()).toBe(0);
    expect(existsSync(dbPath)).toBe(true);
  });

  it('decodes unaligned Buffer.byteOffset safely and rejects misaligned byteLength with domain error (CR-wave-b-7)', () => {
    const raw = Buffer.alloc(20);
    const f32 = new Float32Array([0.6, 0.8, 0]);
    Buffer.from(f32.buffer).copy(raw, 1);
    const unalignedSlice = raw.subarray(1, 1 + 12);
    expect(unalignedSlice.byteOffset % 4).not.toBe(0);

    expect(decodeVectorBlob(unalignedSlice, 3)).toEqual([0.6, 0.8, 0].map(Math.fround));
    expect(() => decodeVectorBlob(Buffer.alloc(10), 3)).toThrow('vector-store/corrupt-payload');
    expect(() => decodeVectorBlob(Buffer.alloc(11), 3)).toThrow('vector-store/corrupt-payload');
    expect(() => decodeVectorBlob('not-a-buffer', 3)).toThrow('vector-store/corrupt-payload');
  });

  it('checkpoints WAL with TRUNCATE on close and rejects all operations after close (CR-wave-b-7)', async () => {
    const dir = path.join(makeTempDir('close-guard-'), 'vectors');
    const store = await SqliteVecVectorStore.open(dir, baseBinding, 'create');
    const rec = makeRecord('closed-check', [1, 0, 0]);
    const key = vectorPayloadKey(store.binding, rec.payload);
    await store.put([rec]);
    store.close();

    const dbPath = SqliteVecVectorStore.filePathFor(dir, baseBinding);
    const walPath = `${dbPath}-wal`;
    // After TRUNCATE checkpoint + close, WAL file is either removed by SQLite or 0 bytes.
    if (existsSync(walPath)) {
      expect(statSync(walPath).size).toBe(0);
    }

    await expect(store.put([])).rejects.toThrow('vector-store/closed');
    await expect(store.put([rec])).rejects.toThrow('vector-store/closed');
    await expect(store.get([])).rejects.toThrow('vector-store/closed');
    await expect(store.get([key])).rejects.toThrow('vector-store/closed');
    await expect(store.remove([])).rejects.toThrow('vector-store/closed');
    await expect(store.remove([key])).rejects.toThrow('vector-store/closed');
    await expect(store.search([1, 0, 0], [], { limit: 1, rowBudget: 1 })).rejects.toThrow(
      'vector-store/closed',
    );
    await expect(store.count()).rejects.toThrow('vector-store/closed');
    await expect(store.buildIndex(1)).rejects.toThrow('vector-store/closed');
  });
});

describe('vectorRebuild AbortSignal cooperative cancellation (M-P3-03)', () => {
  it('immediately exits rebuildRegisteredVectorSources when signal is pre-aborted', async () => {
    const controller = new AbortController();
    controller.abort('app-quit');
    const report = await rebuildRegisteredVectorSources({
      force: false,
      signal: controller.signal,
    });
    expect(report.aborted).toBe(true);
    expect(report.attempted).toEqual([]);
    expect(report.registeredWorks).toEqual([]);
  });

  it('immediately exits rebuildProjectVectorSources when signal is pre-aborted', async () => {
    const controller = new AbortController();
    controller.abort('app-quit');
    const report = await rebuildProjectVectorSources('00001', {
      force: false,
      signal: controller.signal,
    });
    expect(report.aborted).toBe(true);
    expect(report.attempted).toEqual([]);
    expect(report.registeredWorks).toEqual(['00001']);
  });

  it('immediately rejects rebuildTargetVectorSources when signal is aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('target-cancelled'));
    const dummyInputs = {
      admission: {
        projectIds: [],
        craftDocumentIds: [],
        craftCardIds: [],
        maxSnapshotBytes: 1024,
        maxPayloads: 10,
      },
      works: [],
      projectPaths: [],
      craftFiles: [],
      globalMaterials: [],
      originalUnits: 0,
      assertCurrent: async () => {},
      assertOriginalsCurrent: () => {},
    } as unknown as CapturedVectorGenerationInputs;

    // Even before reaching isolated writer checks or inside it, throws cleanly
    await expect(
      rebuildTargetVectorSources(dummyInputs, { signal: controller.signal }),
    ).rejects.toThrow();
  });
});
