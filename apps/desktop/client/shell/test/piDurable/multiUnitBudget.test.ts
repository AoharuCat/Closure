import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  PiBudgetCostEnvelope,
  PiBudgetUnits,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
// This fixture admits fresh judgments, never recovered author questions. Keep
// the budget/authority/adapter real; refuse an accidental recovery branch.
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeRecoveredQuestion', () => ({
  RECOVERED_QUESTION_REVISION: 'closure.recovered-author-question',
  readRecoveredAuthorQuestion: () => {
    throw new Error('fresh-budget-fixture-does-not-recover-author-questions');
  },
}));
const { SqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite');
const { BetterSqliteAdapter } = await import('@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter');
const { applyClosurePiHostSchema } = await import('@closure/pi-runtime-host/runtime/piDurable/hostSchema');
const { parseAttemptRunBudgetHold, parseRunBudgetBindingBlock } = await import(
  '@closure/pi-runtime-host/runtime/piDurable/runBudget'
);
const { readNativeOperationUsageInTx } = await import(
  '@closure/pi-runtime-host/runtime/piDurable/nativeOperationUsage'
);
const { PiGatewayServices } = await import('@closure/pi-runtime-host/runtime/piDurable/gatewayServices');

const dir = mkdtempSync(join(tmpdir(), 'native-multi-unit-budget-'));
const adapters: import('@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter').BetterSqliteAdapter[] = [];
afterEach(async () => {
  while (adapters.length) await adapters.pop()!.close();
});
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* Best-effort temp cleanup on Windows; adapters were closed above. */
  }
});
let ordinal = 0;
const envelope = (
  upperBounds: PiBudgetUnits,
  priceSnapshotRef: string | null = 'prices:test-v1',
): PiBudgetCostEnvelope => ({
  version: 1,
  provenance: 'qualified-protocol-input-and-frozen-price-test',
  upperBounds,
  ...(priceSnapshotRef === null ? {} : { priceSnapshotRef }),
});
async function fixture(limits: PiBudgetUnits) {
  const dbPath = join(dir, `units-${++ordinal}.sqlite`);
  const adapter = BetterSqliteAdapter.open(dbPath);
  adapters.push(adapter);
  adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
  await SqliteStorage.open(adapter);
  let block: PiRunBudgetBindingBlock = {
    budgetRef: 'original-budget',
    version: 1,
    unit: 'total-tokens',
    ceilingTokens: 100,
    source: 'ordinary-run-plan',
    sourceRef: 'original-plan',
    boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    multiUnit: {
      version: 1,
      rootOperationId: 'root-1',
      operationId: 'operation-1',
      cancelGeneration: 0,
      limits,
    },
  };
  const open = (db = adapter) =>
    new PiGatewayServices(db, {
      actor: 'unit-author',
      projectPath: dir,
      attemptRunBudget: () => ({ kind: 'budget', binding: block }),
    });
  const services = open();
  services.authority.setAuthority({
    scope: 'conversation',
    scopeId: '101',
    actor: 'unit-author',
    projectPath: dir,
  });
  services.authority.setAuthority({
    scope: 'conversation',
    scopeId: '102',
    actor: 'unit-author',
    projectPath: dir,
  });
  const carrier = {
    conversationId: '101',
    task: '202',
    phase: 'decision',
    model: { provider: 'offline', modelId: 'decision-fixture' },
  };
  const reserve = (bound: PiBudgetUnits, service = services) =>
    service.reserveBudgetAttemptQueued({ carrier, envelope: envelope(bound) });
  const rows = () =>
    adapter.transactionSync((tx) =>
      tx.allSync<{
        attempt_id: string;
        status: string;
        outcome_json: string;
        denial_reason: string | null;
      }>('SELECT * FROM closure_pi_attempts ORDER BY rowid'),
    );
  const hold = (attemptId: string) =>
    parseAttemptRunBudgetHold(
      JSON.parse(rows().find((r) => r.attempt_id === attemptId)!.outcome_json).runBudget,
    )!;
  return {
    adapter,
    services,
    carrier,
    reserve,
    rows,
    hold,
    open,
    dbPath,
    get block() {
      return block;
    },
    set block(next) {
      block = next;
    },
  };
}

describe('native attempt multi-unit hard budgets (offline, real SQLite)', () => {
  it.each([
    [{ tokens: 8 }, { tokens: 5 }, 'tokens'],
    [{ billableRequests: 1 }, { tokens: 0, billableRequests: 1 }, 'billableRequests'],
    [{ decisions: 3 }, { tokens: 0, decisions: 2 }, 'decisions'],
    [{ moneyMicros: { USD: 10 } }, { tokens: 0, moneyMicros: { USD: 6 } }, 'money:USD'],
  ] as const)(
    'concurrent real reservations admit one winner for %s',
    async (limits, bound, dimension) => {
      const f = await fixture(limits);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Hold the actual adapter queue while both independent callers enqueue admission.
      const occupied = f.adapter.transaction(async () => {
        await gate;
      });
      const competitors = [f.reserve(bound), f.reserve(bound)];
      release();
      await occupied;
      const results = await Promise.allSettled(competitors);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(String(rejected.reason)).toContain(`run-budget-exceeded: ${dimension}`);
      expect(
        f
          .rows()
          .map((r) => r.status)
          .sort(),
      ).toEqual(['admitted', 'denied']);
    },
  );

  it('combines all caps and keeps currency amounts separate without token conversion', async () => {
    const f = await fixture({
      tokens: 10,
      billableRequests: 2,
      decisions: 4,
      moneyMicros: { USD: 9, CNY: 100 },
    });
    const bound = {
      tokens: 0,
      billableRequests: 1,
      decisions: 2,
      moneyMicros: { USD: 4, CNY: 40 },
    };
    const a = await f.reserve(bound);
    expect(a.moneyHardCap).toEqual({ status: 'configured', currencies: ['USD', 'CNY'] });
    await f.reserve(bound);
    await expect(f.reserve(bound)).rejects.toThrow('billableRequests');
    expect(f.hold(a.attemptId).reservedTokens).toBe(0);
    expect(f.hold(a.attemptId).multiUnit!.envelope.upperBounds).toEqual(bound);
  });

  it('refuses absent money bounds, absent price snapshot and unconfigured charged currencies before external IO', async () => {
    const f = await fixture({ moneyMicros: { USD: 10 } });
    const external = vi.fn();
    for (const cost of [
      envelope({ tokens: 0 }),
      envelope({ moneyMicros: { USD: 3 } }, null),
      envelope({ moneyMicros: { USD: 3, CNY: 1 } }),
    ]) {
      await expect(
        f.services
          .reserveBudgetAttemptQueued({ carrier: f.carrier, envelope: cost })
          .then(external),
      ).rejects.toThrow(/run-budget-(money-bound-unavailable|currency-unconfigured)/);
    }
    expect(external).not.toHaveBeenCalled();
    expect(f.rows().every((row) => row.status === 'denied')).toBe(true);
  });

  it('reports unconfigured money caps explicitly and never guesses a supplier price', async () => {
    const f = await fixture({ billableRequests: 1 });
    const a = await f.reserve({ billableRequests: 1 });
    expect(a.moneyHardCap).toEqual({ status: 'not-configured' });
    expect(f.hold(a.attemptId).multiUnit!.actual).toBeUndefined();
  });

  it('settles each final known unit once, retains unreported money and permits late receipts', async () => {
    const f = await fixture({
      tokens: 20,
      billableRequests: 3,
      decisions: 10,
      moneyMicros: { USD: 10 },
    });
    const a = await f.reserve({
      tokens: 10,
      billableRequests: 1,
      decisions: 4,
      moneyMicros: { USD: 8 },
    });
    await f.services.markAttemptDispatchingQueued(a.attemptId);
    await expect(
      f.services.reserveBudgetAttemptQueued({
        carrier: { ...f.carrier, conversationId: '102', task: '203' },
        envelope: envelope({
          tokens: 1,
          billableRequests: 1,
          decisions: 1,
          moneyMicros: { USD: 3 },
        }),
      }),
    ).rejects.toThrow('money:USD');
    await f.services.settleBudgetAttemptQueued(a.attemptId, {
      status: 'settled',
      budgetActual: { tokens: 2, billableRequests: 1, decisions: 4 },
    });
    const partial = f.hold(a.attemptId);
    await f.services.settleBudgetAttemptQueued(a.attemptId, {
      status: 'settled',
      budgetActual: { tokens: 2, billableRequests: 1, decisions: 4 },
    });
    expect(f.hold(a.attemptId)).toEqual(partial);
    await f.services.settleBudgetAttemptQueued(a.attemptId, {
      status: 'settled',
      budgetActual: { moneyMicros: { USD: 2 } },
    });
    expect(f.hold(a.attemptId).multiUnit!.actual).toEqual({
      tokens: 2,
      billableRequests: 1,
      decisions: 4,
      moneyMicros: { USD: 2 },
    });
    await f.reserve({ tokens: 1, billableRequests: 1, decisions: 1, moneyMicros: { USD: 3 } });
    await expect(
      f.services.settleBudgetAttemptQueued(a.attemptId, {
        status: 'settled',
        budgetActual: { moneyMicros: { USD: 1 } },
      }),
    ).rejects.toThrow('run-budget-settlement-conflict');
    expect(f.hold(a.attemptId).multiUnit!.actual!.moneyMicros).toEqual({ USD: 2 });
  });

  it('records real over-bound charges and blocks future admission instead of clipping', async () => {
    const f = await fixture({ moneyMicros: { USD: 20 } });
    const a = await f.reserve({ moneyMicros: { USD: 5 } });
    await f.services.settleBudgetAttemptQueued(a.attemptId, {
      status: 'settled',
      budgetActual: { moneyMicros: { USD: 7 } },
    });
    expect(f.hold(a.attemptId).multiUnit).toMatchObject({
      actual: { moneyMicros: { USD: 7 } },
      violations: ['money:USD'],
    });
    await expect(f.reserve({ moneyMicros: { USD: 1 } })).rejects.toThrow(
      'violation-pending-reconciliation',
    );
  });

  it('cold explicit Continue reserves a new read-only judgment without clearing the old unknown', async () => {
    const f = await fixture({ billableRequests: 1, moneyMicros: { USD: 10 } });
    const a = await f.reserve({ billableRequests: 1, moneyMicros: { USD: 5 } });
    await f.services.settleBudgetAttemptQueued(a.attemptId, {
      status: 'unknown',
      reason: 'timeout-possible-charge',
    });
    const old = f.rows()[0];
    const cold = f.open(); // No in-process unknown passport.
    await expect(f.reserve({ billableRequests: 1, moneyMicros: { USD: 5 } }, cold)).rejects.toThrow(
      'unknown-replay-refused',
    );
    const qualify = vi.fn();
    const request = () =>
      cold.reserveBudgetAttemptQueued({
        carrier: f.carrier,
        envelope: envelope({ billableRequests: 1, moneyMicros: { USD: 5 } }),
        continueUnknownReadOnly: { previousAttemptId: a.attemptId, qualify },
      });
    // Terminal `unknown` releases in-flight held units while retaining `hasUnknown`
    // (blocking plain replay above); explicit read-only Continue qualifies on the remaining budget.
    const b = await request();
    expect(b.attemptId).not.toBe(a.attemptId);
    expect(qualify).toHaveBeenCalledTimes(1);
    expect(f.rows().find((row) => row.attempt_id === a.attemptId)).toEqual(old);
    expect(
      f.rows().filter((row) => row.status === 'admitted' || row.status === 'unknown'),
    ).toHaveLength(2);
    // While `b` is still physically in-flight (`admitted`), a second billable request exceeds the cap.
    await expect(
      cold.reserveBudgetAttemptQueued({
        carrier: f.carrier,
        envelope: envelope({ billableRequests: 1, moneyMicros: { USD: 5 } }),
        continueUnknownReadOnly: { previousAttemptId: a.attemptId, qualify },
      }),
    ).rejects.toThrow('billableRequests');
    await f.services.settleBudgetAttemptQueued(a.attemptId, {
      status: 'settled',
      budgetActual: { billableRequests: 1, moneyMicros: { USD: 3 } },
    });
    expect(f.hold(b.attemptId).multiUnit!.actual).toBeUndefined();
  });

  it('prevents Continue and pre-reserved dispatch from reviving cancellation', async () => {
    const f = await fixture({ billableRequests: 3 });
    const a = await f.reserve({ billableRequests: 1 });
    f.adapter.transactionSync((tx) =>
      tx.runSync(
        "UPDATE closure_pi_authority SET cancelled=1,cancel_generation=cancel_generation+1 WHERE scope='conversation' AND scope_id='101'",
      ),
    );
    await expect(f.services.markAttemptDispatchingQueued(a.attemptId)).rejects.toThrow(
      'conversation-cancelled',
    );
    await expect(f.reserve({ billableRequests: 1 })).rejects.toThrow('conversation-cancelled');
    expect(f.rows()[0].status).toBe('admitted');
    expect(f.hold(a.attemptId).multiUnit!.actual).toBeUndefined();
  });

  it('explicit read-only Continue retains a crashed dispatch intent and allocates a distinct physical attempt', async () => {
    const f = await fixture({ billableRequests: 2 });
    const a = await f.reserve({ billableRequests: 1 });
    await f.services.markAttemptDispatchingQueued(a.attemptId);
    const before = f.rows()[0];
    const cold = f.open();
    await expect(f.reserve({ billableRequests: 1 }, cold)).rejects.toThrow(
      'crash-dispatch-refused',
    );
    const b = await cold.reserveBudgetAttemptQueued({
      carrier: f.carrier,
      envelope: envelope({ billableRequests: 1 }),
      continueUnknownReadOnly: { previousAttemptId: a.attemptId, qualify: () => {} },
    });
    expect(b.attemptId).not.toBe(a.attemptId);
    expect(f.rows().find((row) => row.attempt_id === a.attemptId)).toEqual(before);
    expect(f.hold(a.attemptId).multiUnit!.actual).toBeUndefined();
  });

  it('isolates identical budgetRefs across roots and operations', async () => {
    const f = await fixture({ billableRequests: 1 });
    await f.reserve({ billableRequests: 1 });
    f.block = { ...f.block, multiUnit: { ...f.block.multiUnit!, rootOperationId: 'root-2' } };
    await f.reserve({ billableRequests: 1 });
    f.block = { ...f.block, multiUnit: { ...f.block.multiUnit!, operationId: 'operation-2' } };
    await f.reserve({ billableRequests: 1 });
    await expect(f.reserve({ billableRequests: 1 })).rejects.toThrow('billableRequests');
  });

  it('claims physical dispatch once and completed-cache reuse adds no native charge', async () => {
    const f = await fixture({ billableRequests: 1 });
    const a = await f.reserve({ billableRequests: 1 });
    await f.services.markAttemptDispatchingQueued(a.attemptId);
    await expect(f.services.markAttemptDispatchingQueued(a.attemptId)).rejects.toThrow(
      'already-dispatched',
    );
    await f.services.settleBudgetAttemptQueued(a.attemptId, {
      status: 'settled',
      budgetActual: { billableRequests: 1 },
    });
    const before = f.rows();
    // Cache consumes the completed result, not a second reservation or settlement delta.
    const completed = f.hold(a.attemptId);
    expect(completed.multiUnit!.actual).toEqual({ billableRequests: 1 });
    await f.services.settleBudgetAttemptQueued(a.attemptId, {
      status: 'settled',
      budgetActual: { billableRequests: 1 },
    });
    expect(f.rows()).toEqual(before);
    const usage = f.adapter.transactionSync((tx) =>
      readNativeOperationUsageInTx(tx, {
        operations: [],
        domains: new Map([[f.block.budgetRef, f.block]]),
        qualify: () => ({
          callKey: 'decision:cached',
          modelRef: { keyId: 'offline', modelId: 'decision-fixture' },
        }),
        classifyAmbiguous: () => undefined,
      }),
    );
    expect(usage.hasUnknown).toBe(true); // Known request count does not invent known zero tokens.
    expect(usage.budgetUnits!.known.tokens).toBeUndefined();
    await expect(f.reserve({ billableRequests: 1 })).rejects.toThrow('billableRequests');
  });

  it('projects all actual and unknown units from physical native rows without counting cache twice', async () => {
    const f = await fixture({ tokens: 20, billableRequests: 2, moneyMicros: { USD: 20, CNY: 20 } });
    const a = await f.reserve({ tokens: 5, billableRequests: 1, moneyMicros: { USD: 8, CNY: 8 } });
    await f.services.settleBudgetAttemptQueued(a.attemptId, {
      status: 'settled',
      budgetActual: { tokens: 3, billableRequests: 1, moneyMicros: { USD: 2 } },
    });
    const result = f.adapter.transactionSync((tx) =>
      readNativeOperationUsageInTx(tx, {
        operations: [],
        domains: new Map([[f.block.budgetRef, f.block]]),
        qualify: () => ({
          callKey: 'decision:classify',
          modelRef: { keyId: 'offline', modelId: 'decision-fixture' },
        }),
        classifyAmbiguous: () => undefined,
      }),
    );
    expect(result.calls).toBe(1);
    expect(result.budgetUnits).toEqual({
      known: { tokens: 3, billableRequests: 1, moneyMicros: { USD: 2 } },
      held: {},
      hasUnknown: true,
      hasViolation: false,
    });
    expect(result.hasUnknown).toBe(true);
    expect(result.byCallKey[0].attempts[0].tokens).toBe(3);
  });

  it('reopens old JSON token holds without rewriting them; non-token historical amounts stay indeterminable', async () => {
    const f = await fixture({ tokens: 20 });
    const oldHold = {
      budgetRef: f.block.budgetRef,
      version: 1,
      unit: 'total-tokens',
      ceilingTokens: 100,
      reservedTokens: 10,
      bound: {
        source: 'validated-hard-model-limits',
        provenance: 'old-qualified-limit',
        contextWindow: 8,
        maxOutputTokens: 2,
        requestAmount: 10,
      },
    };
    const bytes = JSON.stringify({ runBudget: oldHold, reason: 'old-unknown' });
    f.adapter.transactionSync((tx) =>
      tx.runSync(
        `INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,model_provider,model_id,status,admitted_at_ms,actor,outcome_json)
      VALUES('legacy','101','old-task','generation','offline','old','unknown',1,'unit-author',?)`,
        bytes,
      ),
    );
    expect(parseAttemptRunBudgetHold(oldHold)).toEqual(oldHold);
    expect(
      parseRunBudgetBindingBlock({ ...f.block, multiUnit: undefined })!.multiUnit,
    ).toBeUndefined();
    await f.adapter.close();
    adapters.splice(adapters.indexOf(f.adapter), 1);
    const reopened = BetterSqliteAdapter.open(f.dbPath);
    adapters.push(reopened);
    reopened.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
    const cold = f.open(reopened);
    await cold.reserveBudgetAttemptQueued({
      carrier: f.carrier,
      envelope: envelope({ tokens: 10 }),
    });
    await expect(
      cold.reserveBudgetAttemptQueued({
        carrier: { ...f.carrier, task: '203' },
        envelope: envelope({ tokens: 11 }),
      }),
    ).rejects.toThrow('tokens');
    f.block = {
      ...f.block,
      multiUnit: { ...f.block.multiUnit!, limits: { tokens: 100, billableRequests: 5 } },
    };
    await expect(
      cold.reserveBudgetAttemptQueued({
        carrier: f.carrier,
        envelope: envelope({ tokens: 1, billableRequests: 1 }),
      }),
    ).rejects.toThrow('accounting-indeterminable');
    expect(
      reopened.transactionSync(
        (tx) =>
          tx.getSync<{ outcome_json: string }>(
            "SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id='legacy'",
          )!.outcome_json,
      ),
    ).toBe(bytes);
  });
});
