import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: vi.fn(),
    handleGenerateText: async (): Promise<never> => {
      throw new Error('runBudgetBoundedHistory: raw gateway dispatch reached');
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error('runBudgetBoundedHistory: raw gateway dispatch reached');
    },
  })),
);

import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import {
  RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
  resolveSameTaskBudgetRef,
  scanConversationRunBudgetDomains,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { boundedHistorySeam } from './runBudgetSeams';
import {
  BudgetFixtureTracker,
  RB_PROBE_MODEL,
  RB_PROBE_PROVIDER,
  RB_REQUEST_NO_CAP,
  RB_USAGE,
  ScriptedDispatch,
  attemptHoldRef,
  bindingCount,
  dbPathOf,
  domainAttemptCount,
  driveCompletedTurn,
  holdOf,
  mutateDb,
  noTool,
  openAdmissionProbe,
  openBudgetHost,
  pollUntil,
  readAttempts,
  readCount,
  readMappedCid,
  readRows,
  rmBestEffort,
  turnInput,
  writePlans,
} from './runBudgetTestHarness';

const PLAN_HUGE = 'plan-huge';
const PLAN_ALT = 'plan-alt';
const PLANS = {
  [PLAN_HUGE]: { ceilingTokens: 10_000_000 },
  [PLAN_ALT]: { ceilingTokens: 400_000 },
};
const root = mkdtempSync(path.join(tmpdir(), 'rb-bounded-hist-'));
const tracker = new BudgetFixtureTracker();

afterEach(async () => {
  await tracker.cleanup();
});

afterAll(() => {
  rmBestEffort(root);
});

const openProbe = (dbPath: string, cid: string) =>
  openAdmissionProbe(tracker, dbPath, cid, boundedHistorySeam);

const distinctDomains = (dbPath: string, cid: string) =>
  readCount(
    dbPath,
    `SELECT COUNT(DISTINCT json_extract(binding_json, '$.runBudget.budgetRef')) AS n
     FROM closure_pi_bindings WHERE conversation_id = ?`,
    cid,
  );

const bindingJson = (budgetRef: string, ceilingTokens = 500_000, sourceRef = 'plan-unit') =>
  JSON.stringify({
    runBudget: {
      budgetRef,
      version: 1,
      unit: 'total-tokens',
      ceilingTokens,
      source: 'ordinary-run-plan',
      sourceRef,
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    },
  });

const holdJson = (budgetRef: string, reservedTokens = 265_536) =>
  JSON.stringify({
    runBudget: {
      budgetRef,
      version: 1,
      unit: 'total-tokens',
      ceilingTokens: 10_000_000,
      reservedTokens,
      bound: {
        source: 'validated-hard-model-limits',
        provenance: 'unit:rb',
        contextWindow: 200_000,
        maxOutputTokens: 65_536,
        requestAmount: reservedTokens,
      },
    },
  });

const repeat = <T>(v: T, n: number): T[] => Array.from({ length: n }, () => v);

describe('runBudget bounded history integrity (from leafD5fBoundedHistory)', () => {
  it('parser saturation semantics preserve corrupt/ambiguous precedence over exhausted', () => {
    const d1B = bindingJson('run-budget:unit:d1');
    const d2B = bindingJson('run-budget:unit:d2', 600_000, 'plan-unit-b');
    const absentB = JSON.stringify({ role: 'user', content: 'legacy' });
    const corruptB = JSON.stringify({ runBudget: { budgetRef: 'corrupt', version: 9 } });

    expect(scanConversationRunBudgetDomains(repeat(d1B, 65), RUN_BUDGET_DOMAIN_SCAN_LIMIT)).toEqual(
      {
        kind: 'exhausted',
        windowLimit: RUN_BUDGET_DOMAIN_SCAN_LIMIT,
      },
    );
    expect(
      scanConversationRunBudgetDomains(repeat(absentB, 65), RUN_BUDGET_DOMAIN_SCAN_LIMIT),
    ).toEqual({
      kind: 'exhausted',
      windowLimit: RUN_BUDGET_DOMAIN_SCAN_LIMIT,
    });
    expect(
      scanConversationRunBudgetDomains(
        [...repeat(d1B, 32), ...repeat(d2B, 33)],
        RUN_BUDGET_DOMAIN_SCAN_LIMIT,
      ),
    ).toEqual({ kind: 'ambiguous', distinctDomains: 2 });
    expect(
      scanConversationRunBudgetDomains(repeat(d1B, 64), RUN_BUDGET_DOMAIN_SCAN_LIMIT),
    ).toMatchObject({
      kind: 'single',
    });
    expect(scanConversationRunBudgetDomains(repeat(d1B, 65))).toMatchObject({ kind: 'single' });
    expect(
      scanConversationRunBudgetDomains(
        [...repeat(d1B, 32), corruptB, ...repeat(d1B, 32)],
        RUN_BUDGET_DOMAIN_SCAN_LIMIT,
      ),
    ).toEqual({ kind: 'corrupt' });
    expect(scanConversationRunBudgetDomains(repeat(absentB, 16))).toEqual({ kind: 'none' });

    const d1H = holdJson('run-budget:unit:d1');
    const d2H = holdJson('run-budget:unit:d2');
    const noH = JSON.stringify({ reason: 'legacy' });
    const corruptH = JSON.stringify({ runBudget: { budgetRef: 'corrupt', version: 7 } });

    expect(resolveSameTaskBudgetRef(repeat(d1H, 17), RUN_BUDGET_TASK_HOLD_SCAN_LIMIT)).toEqual({
      kind: 'exhausted',
      windowLimit: RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
    });
    expect(resolveSameTaskBudgetRef(repeat(noH, 17), RUN_BUDGET_TASK_HOLD_SCAN_LIMIT)).toEqual({
      kind: 'exhausted',
      windowLimit: RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
    });
    expect(
      resolveSameTaskBudgetRef(
        [...repeat(d1H, 9), ...repeat(d2H, 8)],
        RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
      ),
    ).toEqual({ kind: 'ambiguous', distinctRefs: 2 });
    expect(resolveSameTaskBudgetRef(repeat(d1H, 16), RUN_BUDGET_TASK_HOLD_SCAN_LIMIT)).toEqual({
      kind: 'exact',
      budgetRef: 'run-budget:unit:d1',
    });
    expect(resolveSameTaskBudgetRef(repeat(d1H, 17))).toEqual({
      kind: 'exact',
      budgetRef: 'run-budget:unit:d1',
    });
    expect(resolveSameTaskBudgetRef(repeat(noH, 16))).toEqual({ kind: 'none' });
    expect(
      resolveSameTaskBudgetRef(
        [...repeat(d1H, 3), corruptH, ...repeat(d1H, 13)],
        RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
      ),
    ).toEqual({ kind: 'corrupt' });
  }, 30_000);

  it('keyset pagination beyond 16 same-task rows catches older distinct domain; unknown turn recovers in-process', async () => {
    const projectPath = path.join(root, 'keyset-gt16');
    writePlans(projectPath, PLANS);
    const dispatch = new ScriptedDispatch();
    dispatch.reply('z0', RB_USAGE);
    dispatch.reply('u1', RB_USAGE);
    for (let i = 2; i <= 18; i += 1) dispatch.reply(`u${i}`, RB_USAGE);
    dispatch.fail('deliberate non-retryable refusal');
    dispatch.reply('f2-ok', RB_USAGE);
    const host = await openBudgetHost(tracker, projectPath, dispatch.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(projectPath, () => undefined),
    });

    await driveCompletedTurn(host, projectPath, 's-alt', 'z:u0', 'alt', { planId: PLAN_ALT });
    await driveCompletedTurn(host, projectPath, 's-main', 'k:u1', 'u1', { planId: PLAN_HUGE });
    for (let i = 2; i <= 18; i += 1) {
      await driveCompletedTurn(host, projectPath, 's-main', `k:u${i}`, `u${i}`);
    }

    const f1 = await host.ports.runNativeTurn(
      turnInput(projectPath, 's-main', 'k:f1', 'fail'),
      noTool,
    );
    expect(f1.status).toBe('error');
    const f1Retry = await host.ports.runNativeTurn(
      turnInput(projectPath, 's-main', 'k:f1', 'fail'),
      noTool,
    );
    expect(f1Retry.status).toBe('error');
    if (f1Retry.status === 'error') expect(f1Retry.error).toContain('submission-payload-conflict');
    expect(dispatch.calls).toHaveLength(20);

    const f2 = await host.ports.runNativeTurn(
      turnInput(projectPath, 's-main', 'k:f2', 'after-fail'),
      noTool,
    );
    expect(f2.status).toBe('completed');
    const dbPath = dbPathOf(projectPath);
    const cid = readMappedCid(dbPath, projectPath, 'session', 's-main');
    const altCid = readMappedCid(dbPath, projectPath, 'session', 's-alt');
    const d1 = `run-budget:${cid}:k:u1`;
    const rows = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 20 && rs[18]!.status === 'unknown' && rs.at(-1)!.status === 'settled',
      'keyset 20 attempts',
    );
    expect(holdOf(rows[18]!)?.budgetRef).toBe(d1);
    expect(holdOf(rows.at(-1)!)?.budgetRef).toBe(d1);

    const t1 = rows[0]!.task_id;
    mutateDb(dbPath, (db) => {
      const stmt = db.prepare('UPDATE closure_pi_attempts SET task_id = ? WHERE attempt_id = ?');
      for (const row of rows.slice(1, 18)) stmt.run(t1, row.attempt_id);
    });
    const probe = openProbe(dbPath, cid);
    const ok = probe.attempt({
      conversationId: cid,
      task: t1,
      phase: 'generation',
      model: { provider: RB_PROBE_PROVIDER, modelId: RB_PROBE_MODEL },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(attemptHoldRef(dbPath, ok.attemptId)).toBe(d1);

    // Coalesce older alt row onto t1: 16-row prefix window would miss it, keyset catches it
    const altRow = readAttempts(dbPath, altCid)[0]!;
    mutateDb(dbPath, (db) => {
      db.prepare('UPDATE closure_pi_attempts SET task_id = ? WHERE attempt_id = ?').run(
        t1,
        altRow.attempt_id,
      );
    });
    const prefix = resolveSameTaskBudgetRef(
      readRows<{ outcome_json: string | null }>(
        dbPath,
        `SELECT outcome_json FROM closure_pi_attempts WHERE task_id = ? AND outcome_json IS NOT NULL ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT}`,
        t1,
      ).map((r) => r.outcome_json),
    );
    expect(prefix).toEqual({ kind: 'exact', budgetRef: d1 });
    const disc = probe.attempt({
      conversationId: cid,
      task: t1,
      phase: 'generation',
      model: { provider: RB_PROBE_PROVIDER, modelId: RB_PROBE_MODEL },
    });
    expect(disc.ok).toBe(false);
    if (!disc.ok) {
      expect(disc.denialReason).toContain('origin-ambiguous');
      expect(disc.denialReason).toContain('distinct budget domains');
    }
  }, 240_000);

  it('beyond-64 ordinary ref replay stays byte-exact; single-domain saturated window & non-ordinary ref saturation behave per contract', async () => {
    // 1. Zero-replay byte stability + 71-row multi-domain exact lookup beyond window
    const pMulti = path.join(root, 'beyond-64-multi');
    writePlans(pMulti, PLANS);
    const dMulti = new ScriptedDispatch();
    for (let i = 1; i <= 71; i += 1) dMulti.reply(`d${i}`, RB_USAGE);
    let hMulti = await openBudgetHost(tracker, pMulti, dMulti.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(pMulti, () => undefined),
    });
    const first = await hMulti.ports.runNativeTurn(
      turnInput(pMulti, 's-71', 'm:u1', 'first-u1', { runPlan: { planId: PLAN_HUGE } }),
      noTool,
    );
    expect(first.status).toBe('completed');
    for (let i = 2; i <= 71; i += 1) {
      await driveCompletedTurn(hMulti, pMulti, 's-71', `m:d${i}`, `d${i}`, { planId: PLAN_HUGE });
    }
    const dbMulti = dbPathOf(pMulti);
    const cidMulti = readMappedCid(dbMulti, pMulti, 'session', 's-71');
    const attemptsBefore = readRows<{ outcome_json: string | null }>(
      dbMulti,
      'SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid',
      cidMulti,
    );
    const bindingsBefore = readRows<{ binding_json: string | null }>(
      dbMulti,
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? ORDER BY rowid',
      cidMulti,
    );
    await tracker.closeHost(hMulti);
    hMulti = await openBudgetHost(tracker, pMulti, dMulti.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(pMulti, () => undefined),
    });
    const replay = await hMulti.ports.runNativeTurn(
      turnInput(pMulti, 's-71', 'm:u1', 'first-u1', { runPlan: { planId: PLAN_HUGE } }),
      noTool,
    );
    expect(replay.status).toBe('completed');
    if (first.status === 'completed' && replay.status === 'completed') {
      expect(replay.answerEntryId).toBe(first.answerEntryId);
    }
    expect(dMulti.calls).toHaveLength(71);
    expect(
      readRows<{ outcome_json: string | null }>(
        dbMulti,
        'SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY rowid',
        cidMulti,
      ),
    ).toEqual(attemptsBefore);
    expect(
      readRows<{ binding_json: string | null }>(
        dbMulti,
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? ORDER BY rowid',
        cidMulti,
      ),
    ).toEqual(bindingsBefore);
    expect(holdOf(readAttempts(dbMulti, cidMulti)[0]!)?.reservedTokens).toBe(RB_REQUEST_NO_CAP);
    const u1Row = readAttempts(dbMulti, cidMulti)[0]!;
    const exactBeyond = openProbe(dbMulti, cidMulti).attempt({
      conversationId: cidMulti,
      task: u1Row.task_id,
      phase: 'generation',
      model: { provider: RB_PROBE_PROVIDER, modelId: RB_PROBE_MODEL },
    });
    expect(exactBeyond.ok).toBe(true);
    if (exactBeyond.ok)
      expect(attemptHoldRef(dbMulti, exactBeyond.attemptId)).toBe(`run-budget:${cidMulti}:m:u1`);

    // 2. Single-domain 65 rows saturated window + non-ordinary ref saturation vs <=64 control
    const pSingle = path.join(root, 'single-65');
    writePlans(pSingle, PLANS);
    const dSingle = new ScriptedDispatch();
    for (let i = 1; i <= 65; i += 1) dSingle.reply(`s${i}`, RB_USAGE);
    dSingle.reply('ctrl', RB_USAGE);
    dSingle.reply('u66', RB_USAGE);
    dSingle.reply('u67', RB_USAGE);
    let hSingle = await openBudgetHost(tracker, pSingle, dSingle.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(pSingle, () => undefined),
    });
    await driveCompletedTurn(hSingle, pSingle, 's-65', 'w:u1', 'u1', { planId: PLAN_HUGE });
    for (let i = 2; i <= 65; i += 1) {
      await driveCompletedTurn(hSingle, pSingle, 's-65', `w:u${i}`, `u${i}`);
    }
    await driveCompletedTurn(hSingle, pSingle, 's-ctrl', 'w:c1', 'c1', { planId: PLAN_HUGE });
    const dbSingle = dbPathOf(pSingle);
    const cidSingle = readMappedCid(dbSingle, pSingle, 'session', 's-65');
    const cidCtrl = readMappedCid(dbSingle, pSingle, 'session', 's-ctrl');
    const d1Single = `run-budget:${cidSingle}:w:u1`;
    expect(bindingCount(dbSingle, cidSingle)).toBe(65);
    expect(distinctDomains(dbSingle, cidSingle)).toBe(1);
    const boundedScan = readRows<{ binding_json: string | null }>(
      dbSingle,
      `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
      cidSingle,
    );
    expect(
      scanConversationRunBudgetDomains(
        boundedScan.map((r) => r.binding_json),
        RUN_BUDGET_DOMAIN_SCAN_LIMIT,
      ),
    ).toEqual({
      kind: 'exhausted',
      windowLimit: RUN_BUDGET_DOMAIN_SCAN_LIMIT,
    });

    await tracker.closeHost(hSingle);
    hSingle = await openBudgetHost(tracker, pSingle, dSingle.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(pSingle, () => undefined),
    });
    const u66 = await hSingle.ports.runNativeTurn(
      turnInput(pSingle, 's-65', 'w:u66', 'u66'),
      noTool,
    );
    expect(u66.status).toBe('completed');
    expect(domainAttemptCount(dbSingle, d1Single)).toBe(65);
    await driveCompletedTurn(hSingle, pSingle, 's-65', 'w:u67', 'u67', { planId: PLAN_HUGE });
    expect(distinctDomains(dbSingle, cidSingle)).toBe(2);

    // Non-ordinary ref saturation (67 rows > 64) vs <=64 control
    const sRows = readAttempts(dbSingle, cidSingle);
    const cRows = readAttempts(dbSingle, cidCtrl);
    mutateDb(dbSingle, (db) => {
      for (const [row, ref] of [
        [sRows[0]!, 'research-run:saturated'],
        [cRows[0]!, 'research-run:control'],
      ] as const) {
        const parsed = JSON.parse(row.outcome_json!) as { runBudget: { budgetRef: string } };
        parsed.runBudget.budgetRef = ref;
        db.prepare('UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?').run(
          JSON.stringify(parsed),
          row.attempt_id,
        );
      }
    });
    const satOut = openProbe(dbSingle, cidSingle).attempt({
      conversationId: cidSingle,
      task: sRows[0]!.task_id,
      phase: 'generation',
      model: { provider: RB_PROBE_PROVIDER, modelId: RB_PROBE_MODEL },
    });
    expect(satOut.ok).toBe(false);
    if (!satOut.ok) {
      expect(satOut.denialReason).toContain('run-budget-scan-exhausted');
      expect(satOut.denialReason).toContain('binding-history window saturated');
    }
    const ctrlOut = openProbe(dbSingle, cidCtrl).attempt({
      conversationId: cidCtrl,
      task: cRows[0]!.task_id,
      phase: 'generation',
      model: { provider: RB_PROBE_PROVIDER, modelId: RB_PROBE_MODEL },
    });
    expect(ctrlOut.ok).toBe(false);
    if (!ctrlOut.ok) {
      expect(ctrlOut.denialReason).toContain('origin-ambiguous');
      expect(ctrlOut.denialReason).not.toContain('scan-exhausted');
    }
  }, 360_000);
});
