import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: vi.fn(),
    handleGenerateText: async (): Promise<never> => {
      throw new Error('runBudgetCorruptionAndPaging: raw gateway dispatch reached');
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error('runBudgetCorruptionAndPaging: raw gateway dispatch reached');
    },
  })),
);

import type { PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import { ModelAdmissionDeniedError } from '../../main/runtime/piDurable';
import { PiDomainGate, PiRunBudgetReseedError } from '@closure/pi-runtime-host/runtime/piDurable/boundary';
import {
  RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES,
  RUN_BUDGET_DOMAIN_ACCOUNT_PAGE,
  mergeAttemptOutcomeJson,
  readRunBudgetFromBindingJson,
  resolveSameTaskBudgetRef,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { sameTaskOnlySeam, seedAttempts, seededHoldJson } from './runBudgetSeams';
import {
  BudgetFixtureTracker,
  RB_PROBE_MODEL,
  RB_PROBE_PROVIDER,
  RB_REQUEST_NO_CAP,
  RB_SOURCE,
  RB_USAGE,
  ScriptedDispatch,
  dbPathOf,
  driveCompletedTurn,
  holdOf,
  mutateDb,
  openAdmissionProbe,
  openBudgetHost,
  oneShotInput,
  pollUntil,
  prepareFixtureDb,
  readAttempts,
  readCount,
  readMappedCid,
  readRows,
  rmBestEffort,
} from './runBudgetTestHarness';

const EXHAUST_SEED_ROWS = RUN_BUDGET_DOMAIN_ACCOUNT_PAGE * RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES + 1;
const root = mkdtempSync(path.join(tmpdir(), 'rb-corrupt-paging-'));
const tracker = new BudgetFixtureTracker();

afterEach(async () => {
  await tracker.cleanup();
});

afterAll(() => {
  rmBestEffort(root);
});

describe('corruption fail-closed, bounded accounting & writer preserve (from leafD5hCorruptionExhaustion)', () => {
  it('corrupt binding fails closed on re-admission and PiDomainGate while absent forms stay admitted', async () => {
    const projectPath = path.join(root, 'corrupt-binding');
    let planCeiling = 800_000;
    const plans = {
      resolve: (id: string) =>
        id === 'plan-a' || id === 'plan-empty' ? { ceilingTokens: planCeiling } : undefined,
    };
    const d1 = new ScriptedDispatch();
    d1.reply('ok', RB_USAGE);
    const h1 = await openBudgetHost(tracker, projectPath, d1.dispatch, { runBudgetPlans: plans });
    await h1.ports.runNativeOneShot(
      oneShotInput(projectPath, 'payload', { invocationKey: 'k1', runPlan: { planId: 'plan-a' } }),
    );
    const dbPath = dbPathOf(projectPath);
    const cid = readMappedCid(dbPath, projectPath, 'oneshot', `oneshot:${RB_SOURCE}:k1`);
    const req = `oneshot:${RB_SOURCE}:k1#1`;
    mutateDb(dbPath, (db) => {
      db.prepare(
        `UPDATE closure_pi_bindings SET binding_json = '{broken' WHERE conversation_id = ? AND request_id = ?`,
      ).run(cid, req);
    });
    await tracker.closeHost(h1);

    const d2 = new ScriptedDispatch();
    const h2 = await openBudgetHost(tracker, projectPath, d2.dispatch, { runBudgetPlans: plans });
    const reRead = () =>
      h2.ports.runNativeOneShot(
        oneShotInput(projectPath, 'payload', {
          invocationKey: 'k1',
          runPlan: { planId: 'plan-a' },
        }),
      );
    await expect(reRead()).rejects.toThrow(/native-turn-binding-corrupt/);
    planCeiling = 800_001;
    await expect(reRead()).rejects.toThrow(/native-turn-binding-corrupt/);
    expect(d2.calls).toHaveLength(0);

    // Direct PiDomainGate damaged-identity check (same & drifted incoming block)
    const sub = { type: 'input', requestId: req, content: 'gate-probe' };
    const decision = {
      kind: 'admission',
      conversationId: cid,
      submission: sub,
    } as unknown as Parameters<ReturnType<PiDomainGate['asHook']>>[0];
    const incoming: PiRunBudgetBindingBlock = {
      budgetRef: 'run-budget:gate:incoming',
      version: 1,
      unit: 'total-tokens',
      ceilingTokens: 123_456,
      source: 'ordinary-run-plan',
      sourceRef: 'plan-drift',
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    };
    for (const runBudgetOf of [undefined, () => incoming] as const) {
      const gate = new PiDomainGate({
        services: {} as never,
        facts: {} as never,
        actor: 'gate-probe',
        ...(runBudgetOf ? { runBudgetOf } : {}),
      });
      gate.hydrate([
        {
          conversation_id: cid,
          request_id: req,
          payload_hash: canonicalJsonHash(sub as never),
          binding_json: '{broken',
        },
      ]);
      let caught: unknown;
      try {
        gate.asHook()(decision);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PiRunBudgetReseedError);
      expect(String(caught)).toContain('identity damaged');
      expect(String(caught)).not.toContain('!=');
    }

    // Absent & corrupt reader units + empty string runtime
    expect(readRunBudgetFromBindingJson(null)).toEqual({ kind: 'absent' });
    expect(readRunBudgetFromBindingJson(undefined)).toEqual({ kind: 'absent' });
    expect(readRunBudgetFromBindingJson('')).toEqual({ kind: 'absent' });
    expect(readRunBudgetFromBindingJson('{"role":"user"}')).toEqual({ kind: 'absent' });
    expect(readRunBudgetFromBindingJson('{broken')).toEqual({ kind: 'corrupt' });
    expect(readRunBudgetFromBindingJson('[1,2]')).toEqual({ kind: 'corrupt' });
    expect(readRunBudgetFromBindingJson('{"runBudget":{"budgetRef":"x","version":9}}')).toEqual({
      kind: 'corrupt',
    });

    d2.reply('empty-u1', RB_USAGE);
    d2.reply('empty-u2', RB_USAGE);
    await driveCompletedTurn(h2, projectPath, 's-empty', 'e:u1', 'u1', { planId: 'plan-empty' });
    const emptyCid = readMappedCid(dbPath, projectPath, 'session', 's-empty');
    mutateDb(dbPath, (db) => {
      db.prepare(
        `UPDATE closure_pi_bindings SET binding_json = '' WHERE conversation_id = ? AND request_id = ?`,
      ).run(emptyCid, 'e:u1');
    });
    await driveCompletedTurn(h2, projectPath, 's-empty', 'e:u2', 'u2');
  }, 180_000);

  it('corrupt outcome refuses same-task seam, preserves raw bytes on settle, and keeps exhausted foreign rows intact', async () => {
    const projectPath = path.join(root, 'corrupt-outcome-writer');
    const dbPath = dbPathOf(projectPath);
    await prepareFixtureDb(dbPath);
    const otherHold = seededHoldJson('run-budget:other:1', 1, undefined);
    seedAttempts(dbPath, [
      ...Array.from({ length: EXHAUST_SEED_ROWS }, (_, i) => ({
        attemptId: `ex-${i}`,
        conversationId: 'ex-conv',
        taskId: `ex-task-${i}`,
        status: 'settled',
        outcomeJson: otherHold,
      })),
      {
        attemptId: 'seed-corrupt-1',
        conversationId: 'corrupt-conv',
        taskId: 'corrupt-task',
        status: 'settled',
        outcomeJson: '{broken',
      },
    ]);

    const dispatch = new ScriptedDispatch();
    dispatch.reply('obs-ok', RB_USAGE);
    dispatch.reply('s-u1', RB_USAGE);
    const host = await openBudgetHost(tracker, projectPath, dispatch.dispatch, {
      runBudgetPlans: {
        resolve: (id) => (id === 'plan-w' ? { ceilingTokens: 800_000 } : undefined),
      },
    });
    const obs = await host.ports.runNativeOneShot(
      oneShotInput(projectPath, 'obs', { invocationKey: 'obs-1', runPlan: { planId: 'plan-w' } }),
    );
    expect(obs.content).toBe('obs-ok');
    expect(
      readCount(
        dbPath,
        'SELECT COUNT(*) AS n FROM closure_pi_attempts WHERE outcome_json = ?',
        otherHold,
      ),
    ).toBe(EXHAUST_SEED_ROWS);
    expect(
      readRows<{ outcome_json: string }>(
        dbPath,
        `SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = 'seed-corrupt-1'`,
      )[0]!.outcome_json,
    ).toBe('{broken');

    const usage = { input: 110, output: 22, totalTokens: RB_USAGE.totalTokens } as never;
    expect(mergeAttemptOutcomeJson('{broken', { reason: 'settle', usage }, 1)).toBeUndefined();
    expect(mergeAttemptOutcomeJson('[1,2]', { reason: 'settle', usage }, 1)).toBeUndefined();
    const merged = mergeAttemptOutcomeJson(
      seededHoldJson('run-budget:w:1', RB_REQUEST_NO_CAP, undefined, 1_000_000),
      { usage },
      2,
    );
    expect(JSON.parse(merged ?? '{}').runBudget?.settledTokens).toBe(RB_USAGE.totalTokens);

    await driveCompletedTurn(host, projectPath, 's-w', 'w:u1', 'u1', { planId: 'plan-w' });
    const cid = readMappedCid(dbPath, projectPath, 'session', 's-w');
    const row = (
      await pollUntil(
        () => readAttempts(dbPath, cid),
        (rs) => rs.length === 1 && rs[0]!.status === 'settled',
        'w:u1 settled',
      )
    )[0]!;
    mutateDb(dbPath, (db) => {
      db.prepare(
        `UPDATE closure_pi_attempts SET outcome_json = '{broken' WHERE attempt_id = ?`,
      ).run(row.attempt_id);
    });
    expect(resolveSameTaskBudgetRef(['{broken'])).toEqual({ kind: 'corrupt' });
    expect(resolveSameTaskBudgetRef(['[1,2]'])).toEqual({ kind: 'corrupt' });

    const probe = openAdmissionProbe(tracker, dbPath, cid, sameTaskOnlySeam, false);
    expect(() =>
      probe.services.beginModelAttempt({
        conversationId: cid,
        task: row.task_id,
        phase: 'generation',
        model: { provider: RB_PROBE_PROVIDER, modelId: RB_PROBE_MODEL },
      }),
    ).toThrow(ModelAdmissionDeniedError);
    expect(readAttempts(dbPath, cid).at(-1)?.denial_reason).toContain('run-budget-binding-corrupt');

    probe.services.settleModelAttempt(row.attempt_id, {
      status: 'settled',
      reason: 'probe-settle',
      usage,
    });
    expect(readAttempts(dbPath, cid)[0]).toMatchObject({
      outcome_json: '{broken',
      status: 'settled',
    });
  }, 300_000);

  it('multi-page interleaved rows across 512-row boundary preserve domainRef accounting', async () => {
    const projectPath = path.join(root, 'multipage-interleaved');
    const dbPath = dbPathOf(projectPath);
    const SETTLED = 30;
    const HELD = 20;
    const OTHER = 560;
    const settledAmounts = Array.from({ length: SETTLED }, (_, k) => 101 + k * 7);
    const heldAmounts = Array.from({ length: HELD }, (_, j) => 503 + j * 13);
    const ceiling =
      RB_USAGE.totalTokens +
      settledAmounts.reduce((a, b) => a + b, 0) +
      heldAmounts.reduce((a, b) => a + b, 0) +
      RB_REQUEST_NO_CAP;
    const dispatch = new ScriptedDispatch();
    dispatch.reply('u1', RB_USAGE);
    dispatch.reply('u2', RB_USAGE);
    dispatch.reply('u3', RB_USAGE);
    const host = await openBudgetHost(tracker, projectPath, dispatch.dispatch, {
      runBudgetPlans: {
        resolve: (id) => (id === 'plan-multi' ? { ceilingTokens: ceiling } : undefined),
      },
    });
    await driveCompletedTurn(host, projectPath, 's-mp', 'mp:u1', 'u1', { planId: 'plan-multi' });
    const cid = readMappedCid(dbPath, projectPath, 'session', 's-mp');
    const domainRef = `run-budget:${cid}:mp:u1`;
    await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 1 && holdOf(rs[0]!)?.settledTokens === RB_USAGE.totalTokens,
      'mp:u1 settled',
    );

    const rows = [];
    let sIdx = 0;
    let hIdx = 0;
    let oIdx = 0;
    for (let slot = 0; slot < SETTLED + HELD + OTHER; slot += 1) {
      if (slot % 20 === 5 && sIdx < SETTLED) {
        rows.push({
          attemptId: `mp-s-${sIdx}`,
          conversationId: 'mp-seed',
          taskId: `mp-ts-${sIdx}`,
          status: 'settled',
          outcomeJson: seededHoldJson(domainRef, 900_000 + sIdx, settledAmounts[sIdx]!, ceiling),
        });
        sIdx += 1;
      } else if (slot % 20 === 15 && hIdx < HELD) {
        rows.push({
          attemptId: `mp-h-${hIdx}`,
          conversationId: 'mp-seed',
          taskId: `mp-th-${hIdx}`,
          status: 'admitted',
          outcomeJson: seededHoldJson(domainRef, heldAmounts[hIdx]!, undefined, ceiling),
        });
        hIdx += 1;
      } else {
        rows.push({
          attemptId: `mp-o-${oIdx}`,
          conversationId: 'mp-seed',
          taskId: `mp-to-${oIdx}`,
          status: 'settled',
          outcomeJson: seededHoldJson('run-budget:mp-other:1', 1_000, 1_000),
        });
        oIdx += 1;
      }
    }
    seedAttempts(dbPath, rows);
    const nonNull = readRows<{ outcome_json: string }>(
      dbPath,
      'SELECT outcome_json FROM closure_pi_attempts WHERE outcome_json IS NOT NULL ORDER BY rowid DESC',
    );
    const isTarget = (s: string) =>
      (JSON.parse(s) as { runBudget?: { budgetRef?: string } }).runBudget?.budgetRef === domainRef;
    expect(
      nonNull.slice(0, RUN_BUDGET_DOMAIN_ACCOUNT_PAGE).filter((r) => isTarget(r.outcome_json))
        .length,
    ).toBeGreaterThan(0);
    expect(
      nonNull.slice(RUN_BUDGET_DOMAIN_ACCOUNT_PAGE).filter((r) => isTarget(r.outcome_json)).length,
    ).toBeGreaterThan(0);

    await driveCompletedTurn(host, projectPath, 's-mp', 'mp:u2', 'u2');
    await driveCompletedTurn(host, projectPath, 's-mp', 'mp:u3', 'u3');
    const finalRows = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 3 && rs.every((r) => r.status === 'settled'),
      'mp u2/u3 settled',
    );
    expect(holdOf(finalRows[1]!)?.budgetRef).toBe(domainRef);
    expect(holdOf(finalRows[2]!)?.budgetRef).toBe(domainRef);
  }, 240_000);
});
