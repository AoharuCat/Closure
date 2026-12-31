import { afterAll, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  BetterSqliteAdapter,
  openClosurePiStorage,
  applyClosurePiHostSchema,
  PiGatewayServices,
  ClosurePiAuthority,
} from '../main/runtime/piDurable';
import {
  cachedBindingCanonicalSha256,
  readCachedBindingJson,
  readCachedRevisionsJson,
} from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/readSelectors/bindingJsonCache';
import {
  createClassifyAmbiguousPassCache,
  classifyNativeOperationProjectionAmbiguousInTx,
} from '@closure/pi-runtime-host/runtime/piDurable/classifyOperationProjectionAmbiguous';
import { readNativeOperationUsageInTx } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperationUsage';
import { dbPathIn, makeTempDir, rmBestEffort } from './piDurable/piDurableFixture';

const dir = makeTempDir('pi-durable-hotpath-');
afterAll(() => rmBestEffort(dir));

function explainDetails(
  adapter: BetterSqliteAdapter,
  sql: string,
  ...params: Array<string | number>
): string[] {
  return adapter
    .transactionSync((tx) => tx.allSync<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params))
    .map((row) => row.detail);
}

describe('pi-durable SQLite secondary indexes (EXPLAIN QUERY PLAN)', () => {
  it('uses SEARCH (zero SCAN) for entries_by_commit_seq, idx_pi_attempts_task_id, and idx_pi_session_map_parent on fresh and reopened DBs', async () => {
    const dbPath = dbPathIn(dir, 'indexes.sqlite');
    const first = await openClosurePiStorage({
      dbPath,
      openMode: 'create',
      ownerId: 'hotpath-owner-1',
    });
    try {
      const entriesPlan = explainDetails(
        first.adapter,
        'SELECT id, conversation_id, record FROM entries WHERE commit_seq = ?',
        1,
      );
      expect(entriesPlan.join(' | ')).toContain('SEARCH entries USING INDEX entries_by_commit_seq');
      expect(entriesPlan.some((line) => /\bSCAN\b/.test(line))).toBe(false);

      const attemptsPlan = explainDetails(
        first.adapter,
        'SELECT outcome_json FROM closure_pi_attempts WHERE task_id = ? AND attempt_id != ? ORDER BY rowid DESC LIMIT 17',
        '42',
        'att-1',
      );
      expect(attemptsPlan.join(' | ')).toContain(
        'SEARCH closure_pi_attempts USING INDEX idx_pi_attempts_task_id',
      );
      expect(attemptsPlan.some((line) => /\bSCAN\b/.test(line))).toBe(false);
      expect(attemptsPlan.some((line) => /TEMP B-TREE/.test(line))).toBe(false);

      const sessionMapPlan = explainDetails(
        first.adapter,
        'SELECT business_id FROM closure_pi_session_map WHERE project_path = ? AND parent_business_id = ?',
        '/proj/hotpath',
        'parent-sess-1',
      );
      expect(sessionMapPlan.join(' | ')).toContain(
        'SEARCH closure_pi_session_map USING INDEX idx_pi_session_map_parent',
      );
      expect(sessionMapPlan.some((line) => /\bSCAN\b/.test(line))).toBe(false);
    } finally {
      await first.storage.close(BACKGROUND_CONTEXT);
      await first.adapter.close();
    }

    // Reopen existing DB and verify indexes remain active and idempotent.
    const second = await openClosurePiStorage({
      dbPath,
      openMode: 'existing-only',
      ownerId: 'hotpath-owner-1',
    });
    try {
      const entriesPlan = explainDetails(
        second.adapter,
        'SELECT DISTINCT conversation_id FROM entries WHERE commit_seq = ?',
        1,
      );
      expect(entriesPlan.join(' | ')).toContain('entries_by_commit_seq');
      expect(entriesPlan.some((line) => /\bSCAN\b/.test(line))).toBe(false);
    } finally {
      await second.storage.close(BACKGROUND_CONTEXT);
      await second.adapter.close();
    }
  });
});

describe('bindingJsonCache canonical SHA-256 parity and Fail-Closed tamper checks', () => {
  it('matches nativeSourceHash bit-for-bit across complex JSON payloads and rejects same-key same-length tampering', () => {
    const complexPayload = {
      z: [1, -0, null, true, '中文\n\t"escaped"'],
      a: {
        nested: { c: 3, b: 2, a: 1 },
        revisions: { 'closure.operation': '{"role":"writer","id":"op-1"}' },
      },
      conversationId: '7',
      requestId: 'req-parity-1',
    };
    const raw = JSON.stringify(complexPayload);
    const payloadHash = 'a'.repeat(64);
    const expectedHash = nativeSourceHash(JSON.parse(raw));

    expect(cachedBindingCanonicalSha256(raw)).toBe(expectedHash);
    expect(cachedBindingCanonicalSha256(raw, payloadHash)).toBe(expectedHash);
    // Repeated lookup hits the cache and returns the same parsed reference and digest.
    const firstEntry = readCachedBindingJson(raw, payloadHash);
    const secondEntry = readCachedBindingJson(raw, payloadHash);
    expect(secondEntry).toBe(firstEntry);
    expect(secondEntry.canonicalSha256).toBe(expectedHash);

    // Tamper 1 character inside binding_json while keeping identical payload_hash AND identical string length.
    const tamperedRaw = raw.replace('op-1', 'op-2');
    expect(tamperedRaw.length).toBe(raw.length);
    const tamperedHash = cachedBindingCanonicalSha256(tamperedRaw, payloadHash);
    expect(tamperedHash).toBe(nativeSourceHash(JSON.parse(tamperedRaw)));
    expect(tamperedHash).not.toBe(expectedHash);
    expect(readCachedBindingJson(tamperedRaw, payloadHash).parsed).toEqual(JSON.parse(tamperedRaw));
  });

  it('retains more than 64 distinct bindings without thrashing and caches revisions_json', () => {
    const entries = new Map<number, ReturnType<typeof readCachedBindingJson>>();
    for (let i = 0; i < 120; i++) {
      const raw = JSON.stringify({ id: i, kind: 'binding-lru-test', data: `payload-${i}` });
      entries.set(i, readCachedBindingJson(raw, `hash-${i}`));
    }
    // Entry 0 must still be cached (capacity 512 > 120).
    const raw0 = JSON.stringify({ id: 0, kind: 'binding-lru-test', data: 'payload-0' });
    expect(readCachedBindingJson(raw0, 'hash-0')).toBe(entries.get(0));

    const revRaw = JSON.stringify({
      'closure.operation': '{"v":1}',
      'closure.track-scope': 'public',
    });
    const rev1 = readCachedRevisionsJson(revRaw);
    const rev2 = readCachedRevisionsJson(revRaw);
    expect(rev2).toBe(rev1);
  });
});

describe('zero-write read-transaction hook optimization', () => {
  it('skips beforeCommit/afterCommit on zero-write sync reads while enforcing fenceGuard, and runs all hooks on writes', async () => {
    const adapter = BetterSqliteAdapter.open(dbPathIn(dir, 'zero-write.sqlite'));
    try {
      adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1000));
      let fenceCalls = 0;
      let beforeCommitCalls = 0;
      let afterCommitCalls = 0;
      let appendedHookCalls = 0;
      adapter.setTransactionHooks({
        fenceGuard: () => {
          fenceCalls++;
        },
        beforeCommit: () => {
          beforeCommitCalls++;
        },
        afterCommit: () => {
          afterCommitCalls++;
        },
      });
      adapter.appendBeforeCommitHook(() => {
        appendedHookCalls++;
      });

      // Zero-write sync read transaction.
      const count = adapter.transactionSync((tx) => {
        const row = tx.getSync<{ n: number }>('SELECT COUNT(*) AS n FROM closure_pi_attempts');
        return Number(row?.n ?? 0);
      });
      expect(count).toBe(0);
      expect(fenceCalls).toBe(1);
      expect(beforeCommitCalls).toBe(0);
      expect(appendedHookCalls).toBe(0);
      expect(afterCommitCalls).toBe(0);

      // Zero-write queued sync read transaction.
      await adapter.transactionSyncQueued((tx) =>
        tx.allSync<{ version: number }>('SELECT version FROM closure_pi_host_schema'),
      );
      expect(fenceCalls).toBe(2);
      expect(beforeCommitCalls).toBe(0);
      expect(appendedHookCalls).toBe(0);
      expect(afterCommitCalls).toBe(0);

      // Mutating sync transaction MUST run all hooks.
      adapter.transactionSync((tx) => {
        tx.runSync(
          `INSERT INTO closure_pi_boundary (conversation_id, kind, action, decided_at_ms) VALUES ('1', 'test', 'proceed', 1000)`,
        );
      });
      expect(fenceCalls).toBe(3);
      expect(beforeCommitCalls).toBe(1);
      expect(appendedHookCalls).toBe(1);
      expect(afterCommitCalls).toBe(1);

      // Async facade transaction still runs beforeCommit even with zero direct SQL writes in callback
      // (preserving staged HostFactBuffer drain semantics).
      await adapter.transaction(async () => undefined);
      expect(fenceCalls).toBe(4);
      expect(beforeCommitCalls).toBe(2);
      expect(appendedHookCalls).toBe(2);
      expect(afterCommitCalls).toBe(2);

      // Fence rejection on a zero-write read transaction still rejects Fail-Closed.
      adapter.setTransactionHooks({
        fenceGuard: () => {
          throw new Error('fence-lost');
        },
        beforeCommit: () => {
          beforeCommitCalls++;
        },
      });
      expect(() => adapter.transactionSync((tx) => tx.getSync('SELECT 1 AS ok'))).toThrow(
        'fence-lost',
      );
    } finally {
      await adapter.close();
    }
  });
});

describe('pass-local ambiguous classification cache reuse', () => {
  it('reuses transaction-scoped binding-history lookups across multiple rows in readNativeOperationUsageInTx', async () => {
    const adapter = BetterSqliteAdapter.open(dbPathIn(dir, 'ambiguous-cache.sqlite'));
    try {
      adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1000));
      const authority = new ClosurePiAuthority(adapter, {
        defaultActor: 'author',
        defaultProjectPath: '/proj/cache',
        existingConversationIds: [],
      });
      const services = new PiGatewayServices(adapter, {
        actor: 'author',
        projectPath: '/proj/cache',
        authority,
      });

      // Seed 5 unbudgeted settled attempts in the same conversation (no runBudget hold, no budgeted bindings).
      adapter.transactionSync((tx) => {
        for (let i = 1; i <= 5; i++) {
          tx.runSync(
            `INSERT INTO closure_pi_attempts
             (attempt_id, conversation_id, task_id, phase, model_provider, model_id, status, admitted_at_ms, actor, outcome_json)
             VALUES (?, '10', ?, 'generation', 'p', 'm', 'settled', 1000, 'author', '{}')`,
            `att-${i}`,
            String(100 + i),
          );
        }
      });

      const block: PiRunBudgetBindingBlock = {
        budgetRef: 'budget:test-domain',
        version: 1,
        unit: 'total-tokens',
        ceilingTokens: 10_000,
        source: 'ordinary-run-plan',
        sourceRef: 'plan-1',
        boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
      };

      adapter.transactionSync((tx) => {
        const allSyncSpy = vi.spyOn(tx, 'allSync');
        const usage = readNativeOperationUsageInTx(tx, {
          operations: [],
          domains: new Map([[block.budgetRef, block]]),
          qualify: () => {
            throw new Error('unexpected qualify call');
          },
          classifyAmbiguous: (row, b, passCache) =>
            services.classifyOperationProjectionAmbiguousInTx(tx, row, b, passCache),
        });
        expect(usage.complete).toBe(true);
        const bindingHistoryQueries = allSyncSpy.mock.calls.filter(
          ([sql]) =>
            typeof sql === 'string' &&
            sql.includes('FROM closure_pi_bindings WHERE conversation_id = ?'),
        );
        // 5 rows in conversation 10, yet J3 binding history is queried ONLY ONCE for the whole scan.
        expect(bindingHistoryQueries).toHaveLength(1);

        // Even direct calls without an explicit passCache share the per-tx WeakMap cache.
        const passCache = createClassifyAmbiguousPassCache();
        expect(
          classifyNativeOperationProjectionAmbiguousInTx(
            tx,
            {
              attempt_id: 'att-1',
              conversation_id: '10',
              task_id: '101',
              status: 'settled',
              denial_reason: null,
            },
            block,
            passCache.doneSubmissionsByConversation,
          ),
        ).toBeUndefined();
        const bindingHistoryQueriesAfter = allSyncSpy.mock.calls.filter(
          ([sql]) =>
            typeof sql === 'string' &&
            sql.includes('FROM closure_pi_bindings WHERE conversation_id = ?'),
        );
        expect(bindingHistoryQueriesAfter).toHaveLength(1);
      });
    } finally {
      await adapter.close();
    }
  });
});
