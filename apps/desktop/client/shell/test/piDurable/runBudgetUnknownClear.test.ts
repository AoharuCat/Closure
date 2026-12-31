import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: vi.fn(),
    handleGenerateText: async (): Promise<never> => {
      throw new Error('runBudgetUnknownClear: raw gateway dispatch reached');
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error('runBudgetUnknownClear: raw gateway dispatch reached');
    },
  })),
);

import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import {
  BudgetFixtureTracker,
  RB_REQUEST_NO_CAP,
  RB_USAGE,
  ScriptedDispatch,
  bindingCount,
  dbPathOf,
  domainAttemptCount,
  driveCompletedTurn,
  holdOf,
  noTool,
  openAdmissionProbe,
  openBudgetHost,
  pollUntil,
  readAttempts,
  readCount,
  readMappedCid,
  rmBestEffort,
  turnInput,
  writePlans,
} from './runBudgetTestHarness';

const PLAN_HUGE = 'plan-huge';
const PLANS = { [PLAN_HUGE]: { ceilingTokens: 10_000_000 } };
const root = mkdtempSync(path.join(tmpdir(), 'rb-unknown-clear-'));
const tracker = new BudgetFixtureTracker();

afterEach(async () => {
  await tracker.cleanup();
});

afterAll(() => {
  rmBestEffort(root);
});

const unknownHoldBoundaryCount = (dbPath: string, cid: string) =>
  readCount(
    dbPath,
    `SELECT COUNT(*) AS n FROM closure_pi_boundary
     WHERE conversation_id = ? AND kind = 'admission' AND action = 'hold' AND reason = 'unknown-effect-pending'`,
    cid,
  );

async function awaitTurnBounded(
  promise: Promise<{ status: string; error?: string }>,
  label: string,
  ms = 45_000,
) {
  const timeout = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms).unref?.();
  });
  return Promise.race([promise, timeout]);
}

describe('unknownPresent session hold clear & passport (from leafD5fUnknownClear)', () => {
  it('clears session hold on error without eroding unknown hold or task passport', async () => {
    const projectPath = path.join(root, 'unknown-error-passport');
    writePlans(projectPath, PLANS);
    const dispatch = new ScriptedDispatch();
    dispatch.reply('u1', RB_USAGE);
    dispatch.fail('deliberate non-retryable refusal');
    dispatch.reply('f2', RB_USAGE);
    dispatch.reply('u3', RB_USAGE);
    const host = await openBudgetHost(tracker, projectPath, dispatch.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(projectPath, () => undefined),
    });
    await driveCompletedTurn(host, projectPath, 's-unk', 'c:u1', 'u1', { planId: PLAN_HUGE });
    const f1 = await host.ports.runNativeTurn(
      turnInput(projectPath, 's-unk', 'c:f1', 'fail'),
      noTool,
    );
    expect(f1.status).toBe('error');

    const dbPath = dbPathOf(projectPath);
    const cid = readMappedCid(dbPath, projectPath, 'session', 's-unk');
    const d1 = `run-budget:${cid}:c:u1`;
    const before = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 2 && rs[1]!.status === 'unknown',
      'f1 unknown recorded',
    );
    const f1Row = before[1]!;
    const f1OutcomeBefore = f1Row.outcome_json!;
    const bindingsBefore = bindingCount(dbPath, cid);
    expect(holdOf(f1Row)).toMatchObject({ budgetRef: d1, reservedTokens: RB_REQUEST_NO_CAP });

    const f2 = await awaitTurnBounded(
      host.ports.runNativeTurn(turnInput(projectPath, 's-unk', 'c:f2', 'recover'), noTool),
      'f2 recovery',
    );
    expect(f2.status).toBe('completed');
    const after = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 3 && rs[2]!.status === 'settled',
      'f2 settled',
    );
    expect(after[1]!.status).toBe('unknown');
    expect(after[1]!.outcome_json).toBe(f1OutcomeBefore);
    expect(holdOf(after[2]!)?.budgetRef).toBe(d1);
    expect(domainAttemptCount(dbPath, d1)).toBe(3);
    expect(bindingCount(dbPath, cid)).toBe(bindingsBefore + 1);
    expect(unknownHoldBoundaryCount(dbPath, cid)).toBe(0);

    // Same-task replay remains refused by DB unknown-residue passport
    const denied = openAdmissionProbe(tracker, dbPath, cid).attempt({
      conversationId: cid,
      task: f1Row.task_id,
      phase: 'generation',
      model: { provider: f1Row.model_provider!, modelId: f1Row.model_id! },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.denialReason).toContain('unknown-replay-refused');
      expect(denied.denialReason).toContain(f1Row.attempt_id);
    }
    expect(readAttempts(dbPath, cid)[3]).toMatchObject({ status: 'denied', outcome_json: null });

    const u3 = await awaitTurnBounded(
      host.ports.runNativeTurn(turnInput(projectPath, 's-unk', 'c:u3', 'u3'), noTool),
      'u3 after passport denial',
    );
    expect(u3.status).toBe('completed');
    expect(unknownHoldBoundaryCount(dbPath, cid)).toBe(0);
  }, 180_000);

  it('clears session hold on wrapper stock-retry success and on terminal abort', async () => {
    const pRetry = path.join(root, 'unknown-wrapper-retry');
    writePlans(pRetry, PLANS);
    const dRetry = new ScriptedDispatch();
    dRetry.reply('u1', RB_USAGE);
    dRetry.failRetryable();
    dRetry.reply('r1-ok', RB_USAGE);
    dRetry.reply('u3', RB_USAGE);
    const hRetry = await openBudgetHost(tracker, pRetry, dRetry.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(pRetry, () => undefined),
    });
    await driveCompletedTurn(hRetry, pRetry, 's-ret', 'w:u1', 'u1', { planId: PLAN_HUGE });
    const r1 = await awaitTurnBounded(
      hRetry.ports.runNativeTurn(turnInput(pRetry, 's-ret', 'w:r1', 'retryable'), noTool),
      'r1 stock retry',
    );
    expect(r1.status).toBe('completed');
    const dbRetry = dbPathOf(pRetry);
    const cidRetry = readMappedCid(dbRetry, pRetry, 'session', 's-ret');
    const rowsRetry = await pollUntil(
      () => readAttempts(dbRetry, cidRetry),
      (rs) => rs.length === 3 && rs[1]!.status === 'unknown' && rs[2]!.status === 'settled',
      'retry attempts converged',
    );
    expect(rowsRetry[1]!.task_id).toBe(rowsRetry[2]!.task_id);
    expect(rowsRetry[2]!.carrier_attempt).toBe(2);
    const u3 = await awaitTurnBounded(
      hRetry.ports.runNativeTurn(turnInput(pRetry, 's-ret', 'w:u3', 'after-retry'), noTool),
      'u3 wrapper clear check',
    );
    expect(u3.status).toBe('completed');
    expect(unknownHoldBoundaryCount(dbRetry, cidRetry)).toBe(0);

    // Abort path clear
    const pAbort = path.join(root, 'unknown-abort-clear');
    writePlans(pAbort, PLANS);
    const dAbort = new ScriptedDispatch();
    dAbort.reply('u1', RB_USAGE);
    dAbort.failRetryable();
    dAbort.reply('u2', RB_USAGE);
    const hAbort = await openBudgetHost(tracker, pAbort, dAbort.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(pAbort, () => undefined),
    });
    await driveCompletedTurn(hAbort, pAbort, 's-ab', 'b:u1', 'u1', { planId: PLAN_HUGE });
    const aborter = new AbortController();
    const rAbortPromise = hAbort.ports.runNativeTurn(
      turnInput(pAbort, 's-ab', 'b:r1', 'retry-then-abort', { abort: aborter.signal }),
      noTool,
    );
    await pollUntil(
      () => dAbort.calls.length,
      (n) => n === 2,
      'r1 first dispatch',
    );
    await new Promise((r) => setTimeout(r, 200));
    aborter.abort();
    expect((await awaitTurnBounded(rAbortPromise, 'r1 aborted')).status).toBe('aborted');
    const u2 = await awaitTurnBounded(
      hAbort.ports.runNativeTurn(turnInput(pAbort, 's-ab', 'b:u2', 'after-abort'), noTool),
      'u2 abort clear check',
    );
    expect(u2.status).toBe('completed');
    const dbAbort = dbPathOf(pAbort);
    const cidAbort = readMappedCid(dbAbort, pAbort, 'session', 's-ab');
    expect(readAttempts(dbAbort, cidAbort)[1]!.status).toBe('unknown');
    expect(unknownHoldBoundaryCount(dbAbort, cidAbort)).toBe(0);
  }, 180_000);
});
