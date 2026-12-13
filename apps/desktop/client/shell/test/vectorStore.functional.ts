import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import path from 'node:path';
import { SqliteVecVectorStore } from '../main/db/sqliteVecVectorStore';
import {
  vectorDigest,
  vectorPayloadKey,
  vectorScopeKey,
  vectorTableName,
  type VectorBinding,
  type VectorPayload,
  type VectorRecord,
  type VectorStore,
} from '../main/db/vectorStore';
import {
  inspectVectorMigrationInputs,
  prepareVectorBatch,
  VectorBatchCancelledError,
  type RegisteredVectorInputs,
} from '../main/db/vectorMigration';
import { fuseQualifiedRanks, readQualifiedVectorCandidates } from '../main/db/vectorRetrieval';
import type { WorkSourceManifest } from '@closure/shared-contracts';

type SourceRef = VectorPayload['sourceRefs'][number];

const root = path.resolve(process.argv[2]),
  phase = process.argv[3];
assert(['write', 'reopen'].includes(phase));
const directory = path.join(root, '数据 中文', 'vectors');
const binding: VectorBinding = {
  work: { namespace: 'project', registryId: '00001', workId: 'work-a' },
  lane: 'entry',
  generation: "g1'中文",
  spaceId: 'fixed/model-a/revision1/recipe1/3d',
  dimension: 3,
};
const other: VectorBinding = {
  ...binding,
  work: { namespace: 'project', registryId: '00002', workId: 'work-b' },
};
const global: VectorBinding = { ...binding, work: { namespace: 'global' }, lane: 'craft' };
const makePayload = (id: string, changes: Partial<VectorPayload> = {}): VectorPayload => ({
  entryId: `00001:${id}`,
  vectorId: `00001:${id}#body`,
  vectorKind: 'body',
  occurrenceId: `chapter-a:${id}`,
  originKey: vectorDigest({ work: binding.work, source: 'chapter-a', writer: 'chapters' }),
  embeddingInputHash: vectorDigest('same deterministic text'),
  sourceFingerprint: vectorDigest({ id, revision: 1 }),
  sourceRefs: [
    {
      work: binding.work,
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
  ...changes,
});
const record = (
  id: string,
  vector: number[],
  changes: Partial<VectorPayload> = {},
): VectorRecord => ({ payload: makePayload(id, changes), vector });
const key = (store: SqliteVecVectorStore, row: VectorRecord) =>
  vectorPayloadKey(store.binding, row.payload);
const completed: Array<{ name: string; passed: true }> = [];
const stores: SqliteVecVectorStore[] = [];
const open = async (address: VectorBinding, mode: 'create' | 'open' = 'create') => {
  const store = await SqliteVecVectorStore.open(directory, address, mode);
  stores.push(store);
  return store;
};
const run = async (name: string, test: () => Promise<void>) => {
  await test();
  completed.push({ name, passed: true });
  console.log(JSON.stringify({ case: name, passed: true }));
};
const withPut = (store: VectorStore, put: VectorStore['put']): VectorStore => ({
  binding: store.binding,
  put,
  get: (keys) => store.get(keys),
  remove: (keys) => store.remove(keys),
  search: (vector, keys, options) => store.search(vector, keys, options),
  count: () => store.count(),
  close: () => {},
});
type PersistedStore = {
  binding: VectorBinding;
  count: number;
  records: Array<{ key: string; record: VectorRecord }>;
  searchKeys: string[];
};

async function main() {
  mkdirSync(root, { recursive: true });
  if (phase === 'reopen') {
    const expected = JSON.parse(readFileSync(path.join(root, 'persisted.json'), 'utf8')) as {
      stores: PersistedStore[];
    };
    await run('fresh-process-reopen', async () => {
      assert.equal(expected.stores.length, 3);
      for (const persisted of expected.stores) {
        const store = await open(persisted.binding, 'open');
        assert.equal(await store.count(), persisted.count);
        const keys = persisted.records.map((item) => item.key),
          records = await store.get(keys);
        assert.equal(records.size, persisted.records.length);
        for (const item of persisted.records) assert.deepEqual(records.get(item.key), item.record);
        const found = await store.search([1, 0, 0], keys, {
          limit: keys.length,
          rowBudget: keys.length,
        });
        assert.deepEqual(
          found.candidates.map((hit) => hit.key),
          persisted.searchKeys,
        );
        const foreign = expected.stores
          .filter((item) => item !== persisted)
          .flatMap((item) => item.records.map((row) => row.key));
        assert.equal(
          (await store.search([1, 0, 0], foreign, { limit: 1, rowBudget: foreign.length }))
            .candidates.length,
          0,
        );
        assert.equal((await store.get(['f'.repeat(64)])).size, 0);
      }
    });
    return;
  }
  let a!: SqliteVecVectorStore, b!: SqliteVecVectorStore, craft!: SqliteVecVectorStore;
  await run('fresh-empty-generations', async () => {
    a = await open(binding);
    b = await open(other);
    craft = await open(global);
    assert.equal(await a.count(), 0);
    assert.equal(await b.count(), 0);
    assert.equal(await craft.count(), 0);
  });
  const body = record('同名', [0.8, 0.2, 0]);
  const identity = record('同名', [0.95, 0.05, 0], {
    vectorId: '00001:同名#identity',
    vectorKind: 'identity',
  });
  const paragraph1 = record('段1', [0.7, 0.3, 0]);
  const paragraph2 = record('段2', [0.6, 0.4, 0]);
  const hidden = record('hidden-future', [1, 0, 0]);
  const stale = record('stale', [1, 0, 0]);
  const eligible = () => [body, identity, paragraph1, paragraph2].map((row) => key(a, row));
  await run('real-atomic-write-two-projects-craft', async () => {
    assert.equal(
      (await a.put([body, identity, paragraph1, paragraph2, hidden, stale])).inserted,
      6,
    );
    await b.put([
      record('同名', [1, 0, 0], {
        sourceRefs: [],
        entryId: '00002:同名',
        vectorId: '00002:同名#body',
      }),
    ]);
    await craft.put([
      record('伏笔', [1, 0, 0], {
        sourceRefs: [],
        entryId: 'craft:伏笔',
        vectorId: 'craft:伏笔#claim',
        vectorKind: 'claim',
      }),
    ]);
    assert.equal(await b.count(), 1);
    assert.equal(await craft.count(), 1);
  });
  await run('replay-idempotent-and-batch-duplicate-rejected', async () => {
    assert.equal((await a.put([body])).inserted, 0);
    await assert.rejects(a.put([paragraph1, paragraph1]), /duplicate/);
    assert.equal(await a.count(), 6);
  });
  await run('public-count-refreshes-after-other-handle-insert-delete', async () => {
    const reader = await open(binding, 'open'),
      temporary = record('count-refresh', [1, 0, 0]);
    assert.equal(await reader.count(), 6);
    await a.put([temporary]);
    assert.equal(await reader.count(), 7);
    await a.remove([key(a, temporary)]);
    assert.equal(await reader.count(), 6);
  });
  await run('overlapping-put-reports-native-per-transaction-insert-counts', async () => {
    const store = await open({ ...binding, generation: 'mutation-counts' });
    const rows = [record('count-a', [1, 0, 0]), record('count-b', [0, 1, 0])];
    const results = await Promise.all(rows.map((row) => store.put([row])));
    assert.deepEqual(
      results.map((result) => result.inserted),
      [1, 1],
    );
    assert.equal(await store.count(), 2);
    assert.deepEqual(
      (await Promise.all(rows.map((row) => store.put([row])))).map((result) => result.inserted),
      [0, 0],
    );
  });
  await run('invalid-vectors-no-partial-effects', async () => {
    for (const vector of [
      [0, 0, 0],
      [1, 0],
      [NaN, 0, 0],
      [Infinity, 0, 0],
      [1e100, 0, 0],
    ]) {
      await assert.rejects(a.put([record('new', [1, 0, 0]), record('invalid', vector)]), /invalid/);
    }
    assert.equal(await a.count(), 6);
  });
  await run('sparse-and-coercible-vectors-refused-before-effects', async () => {
    const sparse = [1, 0, 0];
    delete sparse[1];
    for (const vector of [
      sparse,
      ['1', 0, 0],
      [1, null, 0],
      [true, 0, 0],
    ] as unknown as number[][]) {
      await assert.rejects(
        a.put([record('new', [1, 0, 0]), record('malformed', vector)]),
        /invalid/,
      );
      await assert.rejects(a.search(vector, [], { limit: 1, rowBudget: 1 }), /invalid/);
    }
    assert.equal(await a.count(), 6);
  });
  await run('eligibility-before-topk-no-scope-default', async () => {
    const unrestricted = await a.search([1, 0, 0], [...eligible(), key(a, hidden), key(a, stale)], {
      limit: 1,
      rowBudget: 1,
    });
    assert(
      [hidden.payload.entryId, stale.payload.entryId].includes(unrestricted.candidates[0].entryId),
    );
    const result = await a.search([1, 0, 0], eligible(), { limit: 1, rowBudget: 1 });
    assert.equal(result.candidates[0].vectorKind, 'identity');
    assert.equal((await a.search([1, 0, 0], [], { limit: 1, rowBudget: 1 })).candidates.length, 0);
    assert.equal(
      (await b.search([1, 0, 0], eligible(), { limit: 1, rowBudget: 4 })).candidates.length,
      0,
    );
  });
  await run('multivector-best-kind-and-distinct-chunks', async () => {
    const result = await a.search([1, 0, 0], eligible(), { limit: 3, rowBudget: 4 });
    assert.equal(result.candidates.length, 3);
    assert.equal(result.candidates[0].vectorKind, 'identity');
    assert.deepEqual(
      new Set(result.candidates.map((hit) => hit.entryId)),
      new Set(['00001:同名', '00001:段1', '00001:段2']),
    );
  });
  await run('chinese-quotation-and-location-roundtrip', async () => {
    const result = await a.get([key(a, paragraph1), key(a, paragraph2)]);
    assert.deepEqual(
      result.get(key(a, paragraph1))!.payload.provenance,
      paragraph1.payload.provenance,
    );
    assert.notEqual(key(a, paragraph1), key(a, paragraph2));
    assert.equal(result.get(key(a, paragraph2))!.payload.occurrenceId, 'chapter-a:段2');
  });
  await run('real-ivf-index-and-append-visible', async () => {
    await a.buildIndex(1);
    const appended = record('indexed-append', [0.999, 0.001, 0]);
    await a.put([appended]);
    assert.equal(
      (await a.search([1, 0, 0], [...eligible(), key(a, appended)], { limit: 1, rowBudget: 5 }))
        .candidates[0].entryId,
      appended.payload.entryId,
    );
  });
  const updated = record('同名', [0.9, 0.1, 0], {
    sourceFingerprint: vectorDigest('r2'),
    sourceRefs: [{ ...body.payload.sourceRefs[0], revision: 'r2' }],
    provenance: { ...body.payload.provenance, charStart: 24, charEnd: 36 },
  });
  await run('changed-revision-late-old-write-cannot-clobber', async () => {
    await a.put([updated]);
    await a.put([body]);
    const result = await a.search([1, 0, 0], [key(a, updated)], { limit: 1, rowBudget: 1 });
    assert.equal(result.candidates[0].key, key(a, updated));
    assert.equal(
      (await a.get([key(a, updated)])).get(key(a, updated))!.payload.sourceRefs[0].revision,
      'r2',
    );
  });
  await run('late-job-post-write-refused-not-ready', async () => {
    let calls = 0;
    const result = await prepareVectorBatch(
      a,
      [{ payload: makePayload('late'), vector: [1, 0, 0] }],
      { qualify: async () => (++calls === 3 ? 'stale' : 'current') },
    );
    assert.equal(result.outcomes[0].status, 'stale');
    assert.equal(result.stored, 1);
    assert.equal(
      (await a.search([1, 0, 0], [key(a, updated)], { limit: 1, rowBudget: 1 })).candidates[0].key,
      key(a, updated),
    );
  });
  await run('exact-delete-tombstone-replay-preserves-new-and-other-work', async () => {
    await a.remove([key(a, body), key(a, identity)]);
    await a.remove([key(a, body), key(a, identity)]);
    assert.equal((await a.get([key(a, body), key(a, updated)])).size, 1);
    assert.equal(await b.count(), 1);
    assert.equal(await craft.count(), 1);
    const replay = await prepareVectorBatch(a, [{ payload: body.payload, vector: body.vector }], {
      qualify: async () => 'stale',
    });
    assert.equal(replay.stored, 0);
    assert.equal((await a.get([key(a, body)])).size, 0);
  });
  await run('existing-generation-never-overwritten', async () => {
    await assert.rejects(SqliteVecVectorStore.open(directory, binding, 'create'));
    assert.equal((await a.get([key(a, updated)])).size, 1);
  });
  await run('remote-relative-and-unc-addresses-refused-before-connect', async () => {
    for (const location of [
      's3://unapproved-service/vector',
      'relative/vector',
      '\\\\server\\share\\vectors',
      '/\\server/share/vectors',
      '\\/server/share/vectors',
    ]) {
      await assert.rejects(
        SqliteVecVectorStore.open(location, binding, 'create'),
        /local-absolute-directory-required/,
      );
    }
  });
  await run('nul-binding-refused-before-directory-or-generation-creation', async () => {
    for (const field of ['generation', 'spaceId'] as const) {
      const location = path.join(root, 'nul-' + field);
      await assert.rejects(
        SqliteVecVectorStore.open(location, { ...binding, [field]: 'bad\0binding' }, 'create'),
        /nul-in-binding/,
      );
      assert.equal(existsSync(location), false);
    }
  });
  await run('native-nullability-and-null-fence-rows-refused', async () => {
    for (const withNull of [false, true]) {
      const address = { ...binding, generation: 'malformed-null-' + withNull };
      const original = await open(address);
      original.close();
      stores.pop();
      const raw = new Database(SqliteVecVectorStore.filePathFor(directory, address));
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
        if (withNull) {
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
          assert.equal(
            (raw.prepare('SELECT COUNT(*) AS n FROM vector_records').get() as { n: number }).n,
            1,
          );
          assert.equal(
            (
              raw
                .prepare('SELECT COUNT(*) AS n FROM vector_records WHERE scope_key = ?')
                .get(vectorScopeKey(address)) as { n: number }
            ).n,
            0,
          );
        }
        await assert.rejects(
          SqliteVecVectorStore.open(directory, address, 'open'),
          withNull ? /binding-mismatch/ : /schema-mismatch/,
        );
      } finally {
        raw.close();
      }
    }
  });
  const nextBinding = { ...binding, generation: 'g2' };
  let next: SqliteVecVectorStore;
  await run('same-space-reuse-rebinds-location-and-revision', async () => {
    next = await open(nextBinding);
    const result = await prepareVectorBatch(
      next,
      [{ payload: updated.payload, previousKey: key(a, updated) }],
      { previous: a, qualify: async () => 'current' },
    );
    assert.equal(result.reused, 1);
    assert.equal(result.stored, 1);
    assert.deepEqual(
      (await next.get([key(next, updated)])).get(key(next, updated))!.payload,
      updated.payload,
    );
    const staleResult = await prepareVectorBatch(
      next,
      [{ payload: paragraph1.payload, previousKey: key(a, paragraph1) }],
      { previous: a, qualify: async () => 'stale' },
    );
    assert.equal(staleResult.reused, 0);
    assert.equal(staleResult.stored, 0);
  });
  await run('duplicate-paragraph-never-merges-occurrence', async () => {
    const result = await prepareVectorBatch(
      next,
      [{ payload: paragraph2.payload, previousKey: key(a, paragraph1) }],
      { previous: a, qualify: async () => 'current' },
    );
    assert.equal(result.pending, 1);
    assert.equal(result.stored, 0);
  });
  await run('different-original-same-occurrence-is-not-reused', async () => {
    const payload = {
      ...updated.payload,
      originKey: vectorDigest('another chapter with same local occurrence'),
    };
    const result = await prepareVectorBatch(next, [{ payload, previousKey: key(a, updated) }], {
      previous: a,
      qualify: async () => 'current',
    });
    assert.equal(result.pending, 1);
    assert.equal(result.reused, 0);
  });
  await run('same-dimension-model-switch-needs-new-vector', async () => {
    const switched = await open({ ...binding, spaceId: 'fixed/model-b/revision1/recipe1/3d' });
    const result = await prepareVectorBatch(
      switched,
      [{ payload: updated.payload, previousKey: key(a, updated) }],
      { previous: a, qualify: async () => 'current' },
    );
    assert.equal(result.pending, 1);
    assert.equal(await switched.count(), 0);
  });
  await run('dimension-switch-isolated-and-old-generation-rollback-readable', async () => {
    const changed = await open({
      ...binding,
      generation: 'g3',
      dimension: 2,
      spaceId: 'fixed/model-a/2d',
    });
    await changed.put([{ payload: updated.payload, vector: [1, 0] }]);
    assert.equal(
      (await changed.search([1, 0], [key(changed, updated)], { limit: 1, rowBudget: 1 })).candidates
        .length,
      1,
    );
    assert.equal(
      (await a.search([1, 0, 0], [key(a, updated)], { limit: 1, rowBudget: 1 })).candidates.length,
      1,
    );
    await assert.rejects(changed.search([1, 0, 0], [], { limit: 1, rowBudget: 1 }), /invalid/);
  });
  await run('partial-generation-failure-keeps-old-complete-payloads', async () => {
    const failed = await open({ ...binding, generation: 'failed-g4' });
    const result = await prepareVectorBatch(
      failed,
      [
        { payload: paragraph1.payload, vector: paragraph1.vector },
        { payload: paragraph2.payload, vector: [1, 0] },
      ],
      { qualify: async () => 'current' },
    );
    assert.equal(result.stored, 1);
    assert.equal(result.failed, 1);
    assert.equal((await a.get([key(a, updated), key(a, paragraph1), key(a, paragraph2)])).size, 3);
  });
  await run('unavailable-pending-and-unverified-kept-distinct', async () => {
    const result = await prepareVectorBatch(next, [{ payload: makePayload('unavailable') }], {
      qualify: async () => 'unavailable',
    });
    assert.equal(result.outcomes[0].status, 'unavailable');
    assert.equal(result.pending, 0);
    const noVector = await prepareVectorBatch(next, [{ payload: makePayload('offline') }], {
      qualify: async () => 'current',
    });
    assert.equal(noVector.outcomes[0].status, 'pending-vector');
    const unverified = await prepareVectorBatch(next, [{ payload: makePayload('unverified') }], {
      qualify: async () => 'unverified',
    });
    assert.equal(unverified.outcomes[0].status, 'unverified');
  });
  await run('payload-snapshot-survives-caller-mutation-during-await', async () => {
    const payload = makePayload('snapshot'),
      vector = [0.8, 0.2, 0];
    const expectedKey = vectorPayloadKey(next.binding, payload);
    const result = await prepareVectorBatch(next, [{ payload, vector }], {
      qualify: async () => {
        payload.sourceFingerprint = vectorDigest('mutated-caller-object');
        vector[0] = NaN;
        return 'current';
      },
    });
    assert.equal(result.outcomes[0].key, expectedKey);
    assert.equal(result.outcomes[0].status, 'stored-current-at-check');
    assert.equal((await next.get([expectedKey])).get(expectedKey)!.vector[0], Math.fround(0.8));
  });
  await run('qualify-callback-cannot-mutate-captured-payload-or-key', async () => {
    const payload = makePayload('qualify-mutation'),
      expected = structuredClone(payload);
    const expectedKey = vectorPayloadKey(next.binding, payload);
    let calls = 0;
    const result = await prepareVectorBatch(next, [{ payload, vector: [1, 0, 0] }], {
      qualify: async (view) => {
        assert.deepEqual(view, expected);
        calls++;
        view.entryId = 'mutated';
        view.sourceRefs[0].sourceId = 'other';
        view.provenance.quotation = 'mutated';
        return 'current';
      },
    });
    assert.equal(calls, 3);
    assert.equal(result.outcomes[0].key, expectedKey);
    assert.equal(result.outcomes[0].status, 'stored-current-at-check');
    assert.deepEqual((await next.get([expectedKey])).get(expectedKey)!.payload, expected);
  });
  await run('write-effect-unknown-is-not-reported-as-zero', async () => {
    const payload = makePayload('written-before-error');
    const unknown: VectorStore = {
      binding: next.binding,
      put: async (records) => {
        await next.put(records);
        throw new Error('injected-after-real-write-before-result');
      },
      get: (keys) => next.get(keys),
      remove: (keys) => next.remove(keys),
      search: (vector, keys, options) => next.search(vector, keys, options),
      count: () => next.count(),
      close: () => {},
    };
    const result = await prepareVectorBatch(unknown, [{ payload, vector: [1, 0, 0] }], {
      qualify: async () => 'current',
    });
    assert.equal(result.outcomes[0].status, 'failed');
    assert.equal(result.outcomes[0].inserted, null);
    assert.equal(result.unknownWrites, 1);
    assert.equal((await next.get([vectorPayloadKey(next.binding, payload)])).size, 1);
    const replay = await prepareVectorBatch(next, [{ payload, vector: [1, 0, 0] }], {
      qualify: async () => 'current',
    });
    assert.equal(replay.stored, 0);
    assert.equal(replay.outcomes[0].status, 'stored-current-at-check');
  });
  await run('hydrate-rechecks-revision-and-fills-within-budget', async () => {
    const result = await readQualifiedVectorCandidates(
      a,
      [1, 0, 0],
      { limit: 1, rowBudget: 4 },
      {
        readEligible: async () => ({
          binding,
          keys: [key(a, updated), key(a, paragraph1), key(a, paragraph2)],
        }),
        hydrateCurrent: async (candidates) =>
          new Map(
            candidates
              .filter((hit) => hit.key !== key(a, updated))
              .map((hit) => [hit.key, hit.entryId]),
          ),
        revalidate: async () => {},
      },
    );
    assert.equal(result.rejected, 1);
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0].value, '00001:段1');
  });
  await run('hydrate-stale-best-keeps-current-alternate-and-deduplicates', async () => {
    const store = await open({ ...binding, generation: 'hydrate-alternates' });
    const staleBest = record('same-entry', [1, 0, 0]);
    const current = record('same-entry', [0.9, 0.1, 0], {
      sourceFingerprint: vectorDigest('current-revision'),
    });
    const secondKind = record('same-entry', [0.8, 0.2, 0], {
      sourceFingerprint: vectorDigest('current-revision'),
      vectorId: '00001:same-entry#identity',
      vectorKind: 'identity',
    });
    const different = record('different-entry', [0, 1, 0]);
    const rows = [staleBest, current, secondKind, different];
    await store.put(rows);
    const result = await readQualifiedVectorCandidates(
      store,
      [1, 0, 0],
      { limit: 2, rowBudget: 4 },
      {
        readEligible: async () => ({
          binding: store.binding,
          keys: rows.map((row) => key(store, row)),
        }),
        hydrateCurrent: async (candidates) => {
          assert.equal(candidates.length, 4);
          return new Map(
            candidates
              .filter((hit) => hit.key !== key(store, staleBest))
              .map((hit) => [hit.key, hit.entryId]),
          );
        },
        revalidate: async () => {},
      },
    );
    assert.deepEqual(
      result.hits.map((hit) => hit.candidate.key),
      [key(store, current), key(store, different)],
    );
    assert.equal(result.rejected, 1);
    assert.equal(result.exhausted, false);
  });
  await run('hydrate-rejection-at-row-budget-reports-exhaustion', async () => {
    const store = await open({ ...binding, generation: 'hydrate-budget' });
    const nearest = record('stale-nearest', [1, 0, 0]),
      remaining = record('unexamined-current', [0.9, 0.1, 0]);
    await store.put([nearest, remaining]);
    const result = await readQualifiedVectorCandidates(
      store,
      [1, 0, 0],
      { limit: 1, rowBudget: 1 },
      {
        readEligible: async () => ({
          binding: store.binding,
          keys: [key(store, nearest), key(store, remaining)],
        }),
        hydrateCurrent: async (candidates) => {
          assert.deepEqual(
            candidates.map((hit) => hit.key),
            [key(store, nearest)],
          );
          return new Map();
        },
        revalidate: async () => {},
      },
    );
    assert.equal(result.hits.length, 0);
    assert.equal(result.rejected, 1);
    assert.equal(result.exhausted, true);
  });
  await run('final-scope-revalidation-failure-does-not-return-hits', async () => {
    await assert.rejects(
      readQualifiedVectorCandidates(
        a,
        [1, 0, 0],
        { limit: 1, rowBudget: 4 },
        {
          readEligible: async () => ({ binding, keys: [key(a, updated)] }),
          hydrateCurrent: async (candidates) =>
            new Map(candidates.map((hit) => [hit.key, hit.entryId])),
          revalidate: async () => {
            throw new Error('source-scope-changed');
          },
        },
      ),
      /source-scope-changed/,
    );
  });
  await run('cancellation-does-not-acknowledge-or-write', async () => {
    const control = new AbortController();
    control.abort();
    const before = await a.count();
    await assert.rejects(
      prepareVectorBatch(a, [{ payload: makePayload('cancelled'), vector: [1, 0, 0] }], {
        qualify: async () => {
          throw new Error('must not qualify');
        },
        signal: control.signal,
      }),
      (error) => {
        assert(error instanceof VectorBatchCancelledError);
        assert.equal(error.accounting.stored, 0);
        assert.equal(error.accounting.unknownWrites, 0);
        assert.equal(error.accounting.cancelled, 1);
        assert.equal(error.accounting.outcomes[0].inserted, 0);
        return true;
      },
    );
    assert.equal(await a.count(), before);
  });
  await run('cancellation-after-real-write-retains-known-effects', async () => {
    const control = new AbortController(),
      payload = makePayload('cancel-known');
    const store = withPut(next, async (rows) => {
      const result = await next.put(rows);
      control.abort('after write');
      return result;
    });
    await assert.rejects(
      prepareVectorBatch(store, [{ payload, vector: [1, 0, 0] }], {
        qualify: async () => 'current',
        signal: control.signal,
      }),
      (error) => {
        assert(error instanceof VectorBatchCancelledError);
        assert.equal(error.accounting.stored, 1);
        assert.equal(error.accounting.unknownWrites, 0);
        assert.equal(error.accounting.cancelled, 1);
        assert.equal(error.accounting.outcomes[0].status, 'cancelled');
        return true;
      },
    );
    assert.equal((await next.get([vectorPayloadKey(next.binding, payload)])).size, 1);
  });
  await run('cancellation-retains-earlier-completed-and-unknown-write-effects', async () => {
    const control = new AbortController();
    let calls = 0;
    const inputs = ['complete', 'unknown', 'cancel-unknown', 'never-started'].map((id) => ({
      payload: makePayload('account-' + id),
      vector: [1, 0, 0],
    }));
    const store = withPut(next, async (rows) => {
      const result = await next.put(rows);
      calls++;
      if (calls === 2) throw new Error('unknown previous write');
      if (calls === 3) {
        control.abort('current write unknown');
        throw new Error('unknown current write');
      }
      return result;
    });
    await assert.rejects(
      prepareVectorBatch(store, inputs, { qualify: async () => 'current', signal: control.signal }),
      (error) => {
        assert(error instanceof VectorBatchCancelledError);
        assert.deepEqual(
          error.accounting.outcomes.map((item) => [item.status, item.inserted]),
          [
            ['stored-current-at-check', 1],
            ['failed', null],
            ['cancelled', null],
          ],
        );
        assert.equal(error.accounting.stored, 1);
        assert.equal(error.accounting.unknownWrites, 2);
        assert.equal(error.accounting.cancelled, 1);
        return true;
      },
    );
    assert.equal(calls, 3);
    assert.equal(
      (await next.get(inputs.map((item) => vectorPayloadKey(next.binding, item.payload)))).size,
      3,
    );
  });
  let handoff: RegisteredVectorInputs;
  const manifest = (work: VectorBinding['work'], projectPath: string): WorkSourceManifest => {
    const ref = (domain: SourceRef['domain'], sourceId: string): SourceRef => ({
      work,
      domain,
      sourceId,
    });
    return {
      capturedAtMs: 1,
      work,
      projectPath,
      projectDocument: ref('project-document', 'project.yaml'),
      chapters: [ref('chapter-file', 'chapter-a')],
      creativeFields: [ref('creative-field', 'asset_cards')],
      materials: [ref('material', 'material-a')],
      worldGenerations: [],
      chapterSummaries: [ref('chapter-summary', 'episode-a')],
      originalVectorInputs: [
        {
          kind: 'setting-markdown',
          settingId: 'setting-a',
          relativePath: 'settings/设定.md',
          sha256: vectorDigest('setting'),
        },
        {
          kind: 'asset-metadata',
          assetId: 'asset-a',
          version: 1,
          fingerprint: vectorDigest('asset'),
        },
      ],
    };
  };
  await run('c7-manifest-closed-work-and-all-original-writers', async () => {
    handoff = {
      status: 'captured',
      works: [
        {
          registryId: '00001',
          projectPath: 'fixture/project-a',
          status: 'captured',
          manifest: manifest(binding.work, 'fixture/project-a'),
        },
        {
          registryId: '00002',
          projectPath: 'fixture/closed-work-b',
          status: 'captured',
          manifest: manifest(other.work, 'fixture/closed-work-b'),
        },
      ],
      global: {
        status: 'captured',
        manifest: {
          capturedAtMs: 1,
          materials: [{ work: { namespace: 'global' }, domain: 'material', sourceId: 'global-m' }],
          crafts: [
            { work: { namespace: 'global' }, domain: 'craft', sourceId: 'orphan-legacy-derived' },
          ],
          originalVectorInputs: [
            {
              kind: 'craft-document',
              craftId: 'c1',
              sourceKind: 'bundled',
              relativePath: '伏笔.md',
              sha256: vectorDigest('bundle'),
            },
            {
              kind: 'craft-document',
              craftId: 'c1',
              sourceKind: 'user',
              relativePath: '伏笔.md',
              sha256: vectorDigest('user'),
            },
            {
              kind: 'craft-card',
              cardId: 'review-pending',
              status: 'pending_review',
              fingerprint: vectorDigest('card'),
            },
          ],
        },
      },
    };
    const result = inspectVectorMigrationInputs(handoff);
    assert(result.originalSourcesComplete);
    assert.equal(result.complete, false);
    assert.equal(result.units.length, 16);
    assert.equal(result.derivedCraftReconciliation.length, 1);
    assert.equal(new Set(result.units.map((unit) => unit.writer)).size, 8);
    assert(
      !result.units.some(
        (unit) => 'sourceId' in unit.input && unit.input.sourceId === 'orphan-legacy-derived',
      ),
    );
    assert(
      result.units.some(
        (unit) =>
          'kind' in unit.input &&
          unit.input.kind === 'craft-card' &&
          unit.input.status === 'pending_review',
      ),
    );
  });
  await run('legacy-omissions-and-unavailable-registration-not-empty-complete', async () => {
    const legacy = structuredClone(handoff);
    if (legacy.works[0].status !== 'captured') throw new Error('fixture');
    delete legacy.works[0].manifest.originalVectorInputs;
    delete legacy.works[0].manifest.chapterSummaries;
    legacy.works[1] = {
      registryId: '00002',
      projectPath: null,
      status: 'unavailable',
      error: 'read-failed',
      message: 'unreadable',
    };
    const result = inspectVectorMigrationInputs(legacy);
    assert.equal(result.complete, false);
    assert.equal(result.gaps.length, 3);
  });
  await run('copied-work-and-duplicate-registration-rejected', async () => {
    const copy = structuredClone(handoff);
    if (copy.works[1].status !== 'captured') throw new Error('fixture');
    copy.works[1].manifest.work = { namespace: 'project', registryId: '00002', workId: 'work-a' };
    assert.throws(() => inspectVectorMigrationInputs(copy), /identity/);
    const duplicate = structuredClone(handoff);
    duplicate.works.push(duplicate.works[0]);
    assert.throws(() => inspectVectorMigrationInputs(duplicate), /duplicate/);
  });
  await run('derived-orphan-only-inventory-keeps-unresolved-reconciliation', async () => {
    const source: SourceRef = {
      work: { namespace: 'global' },
      domain: 'craft',
      sourceId: 'opaque-derived-id',
    };
    const result = inspectVectorMigrationInputs({
      status: 'captured',
      works: [],
      global: {
        status: 'captured',
        manifest: { capturedAtMs: 1, materials: [], crafts: [source], originalVectorInputs: [] },
      },
    });
    assert.deepEqual(result.units, []);
    assert.deepEqual(result.gaps, []);
    assert.equal(result.originalSourcesComplete, true);
    assert.equal(result.complete, false);
    assert.deepEqual(result.derivedCraftReconciliation, [{ source, status: 'unresolved' }]);
    const empty = inspectVectorMigrationInputs({
      status: 'captured',
      works: [],
      global: {
        status: 'captured',
        manifest: { capturedAtMs: 1, materials: [], crafts: [], originalVectorInputs: [] },
      },
    });
    assert.equal(empty.complete, true);
    assert.deepEqual(empty.derivedCraftReconciliation, []);
  });
  await run('manifest-native-refs-reject-cross-work-in-every-array', async () => {
    for (let index = 0; index < 8; index++) {
      const copy = structuredClone(handoff);
      if (copy.works[0].status !== 'captured' || copy.global.status !== 'captured')
        throw new Error('fixture');
      const work = copy.works[0].manifest;
      work.worldGenerations.push({
        work: binding.work,
        domain: 'world-generation',
        sourceId: 'generation',
      });
      const refs = [
        work.projectDocument,
        work.chapters[0],
        work.creativeFields[0],
        work.materials[0],
        work.worldGenerations[0],
        work.chapterSummaries![0],
        copy.global.manifest.materials[0],
        copy.global.manifest.crafts[0],
      ];
      refs[index].work = index < 6 ? other.work : binding.work;
      assert.throws(() => inspectVectorMigrationInputs(copy), /source-work-mismatch/);
    }
  });
  await run('manifest-native-refs-reject-wrong-domain-in-every-array', async () => {
    for (let index = 0; index < 8; index++) {
      const copy = structuredClone(handoff);
      if (copy.works[0].status !== 'captured' || copy.global.status !== 'captured')
        throw new Error('fixture');
      const work = copy.works[0].manifest;
      work.worldGenerations.push({
        work: binding.work,
        domain: 'world-generation',
        sourceId: 'generation',
      });
      const refs = [
        work.projectDocument,
        work.chapters[0],
        work.creativeFields[0],
        work.materials[0],
        work.worldGenerations[0],
        work.chapterSummaries![0],
        copy.global.manifest.materials[0],
        copy.global.manifest.crafts[0],
      ];
      refs[index].domain = refs[index].domain === 'material' ? 'craft' : 'material';
      assert.throws(() => inspectVectorMigrationInputs(copy), /source-domain-mismatch/);
    }
  });
  await run('fusion-consumes-existing-score-and-retains-best-kind', async () => {
    const dense = (
      await a.search([1, 0, 0], [key(a, updated), key(a, paragraph1)], { limit: 2, rowBudget: 2 })
    ).candidates;
    const observed: Array<[number | null, number | null]> = [];
    const fused = fuseQualifiedRanks(['00001:段1', 'lexical-only'], dense, (fts, vec) => {
      observed.push([fts, vec]);
      return (fts === null ? 0 : 1 / (60 + fts)) + (vec === null ? 0 : 1 / (60 + vec));
    });
    assert.equal(fused[0].entryId, '00001:段1');
    assert.deepEqual(observed, [
      [1, 2],
      [2, null],
      [null, 1],
    ]);
    assert.equal(fused.find((hit) => hit.entryId === 'lexical-only')!.vector, undefined);
  });
  const persisted: PersistedStore[] = [];
  const representatives = [
    { store: a, rows: [updated, paragraph1, paragraph2] },
    {
      store: b,
      rows: [
        record('同名', [1, 0, 0], {
          sourceRefs: [],
          entryId: '00002:同名',
          vectorId: '00002:同名#body',
        }),
      ],
    },
    {
      store: craft,
      rows: [
        record('伏笔', [1, 0, 0], {
          sourceRefs: [],
          entryId: 'craft:伏笔',
          vectorId: 'craft:伏笔#claim',
          vectorKind: 'claim',
        }),
      ],
    },
  ];
  for (const { store, rows } of representatives) {
    const records = rows.map((row) => ({
      key: key(store, row),
      record: { payload: row.payload, vector: row.vector.map(Math.fround) },
    }));
    const searchKeys = records.map((item) => item.key);
    const actual = await store.get(records.map((item) => item.key));
    for (const item of records) assert.deepEqual(actual.get(item.key), item.record);
    persisted.push({ binding: store.binding, count: await store.count(), records, searchKeys });
  }
  writeFileSync(path.join(root, 'persisted.json'), JSON.stringify({ stores: persisted }), {
    flag: 'wx',
  });
}

main()
  .then(() => {
    for (const store of stores.reverse()) store.close();
    writeFileSync(
      path.join(root, `report-${phase}.json`),
      JSON.stringify(
        {
          passed: true,
          cases: completed,
          total: completed.length,
          actualNativeLance: true,
          actualProductionAuthority: false,
          AppExecuted: false,
          modelExecuted: false,
          closed: true,
        },
        null,
        2,
      ),
      { flag: 'wx' },
    );
  })
  .catch((error) => {
    for (const store of stores.reverse()) {
      try {
        store.close();
      } catch (closeError) {
        console.error(closeError);
      }
    }
    console.error(error);
    process.exitCode = 1;
  });
