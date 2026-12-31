import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: vi.fn(),
    handleGenerateText: async (): Promise<never> => {
      throw new Error('runBudgetOriginAndPlan: raw gateway dispatch reached');
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error('runBudgetOriginAndPlan: raw gateway dispatch reached');
    },
  })),
);

import {
  RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  scanConversationRunBudgetDomains,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { sourceOrderSeam } from './runBudgetSeams';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import {
  BudgetFixtureTracker,
  RB_HARD_LIMITS,
  RB_PROBE_MODEL,
  RB_PROBE_PROVIDER,
  RB_REQUEST_NO_CAP,
  RB_SOURCE,
  RB_USAGE,
  ScriptedDispatch,
  attemptHoldRef,
  dbPathOf,
  domainAttemptCount,
  driveCompletedTurn,
  holdOf,
  mutateDb,
  noTool,
  oneShotInput,
  openAdmissionProbe,
  openBudgetHost,
  pollUntil,
  readAttempts,
  readBindingText,
  readCount,
  readMappedCid,
  readRows,
  rmBestEffort,
  turnInput,
  writePlans,
  writePlansRaw,
} from './runBudgetTestHarness';

const PLAN_CEILINGS = { 'plan-a': 500_000, 'plan-b': 600_000, 'plan-c': 700_000 } as const;
const root = mkdtempSync(path.join(tmpdir(), 'rb-origin-plan-'));
const tracker = new BudgetFixtureTracker();

afterEach(async () => {
  await tracker.cleanup();
});

afterAll(() => {
  rmBestEffort(root);
});

const planStoreOf = (plans: Record<string, number>) => ({
  resolve: (planId: string) =>
    plans[planId] !== undefined ? { ceilingTokens: plans[planId] } : undefined,
});

function scanDomains(dbPath: string, conversationId: string) {
  const rows = readRows<{ binding_json: string | null }>(
    dbPath,
    `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT}`,
    conversationId,
  );
  return scanConversationRunBudgetDomains(rows.map((r) => r.binding_json));
}

async function driveRunARunB(host: ClosureDialogueHost, projectPath: string, sessionId: string) {
  await driveCompletedTurn(host, projectPath, sessionId, 't:u1', 'runA', { planId: 'plan-a' });
  await driveCompletedTurn(host, projectPath, sessionId, 't:u2', 'runB', { planId: 'plan-b' });
  const dbPath = dbPathOf(projectPath);
  const cid = readMappedCid(dbPath, projectPath, 'session', sessionId);
  const rows = await pollUntil(
    () => readAttempts(dbPath, cid),
    (rs) =>
      rs.length === 2 &&
      rs.every((r) => r.status === 'settled' && holdOf(r)?.settledTokens === RB_USAGE.totalTokens),
    'runA/runB settled',
  );
  return {
    dbPath,
    cid,
    d1: `run-budget:${cid}:t:u1`,
    d2: `run-budget:${cid}:t:u2`,
    r1: rows[0]!,
    r2: rows[1]!,
  };
}

function probeCall(dbPath: string, cid: string, task: string) {
  return openAdmissionProbe(tracker, dbPath, cid, sourceOrderSeam).attempt({
    conversationId: cid,
    task,
    phase: 'generation',
    model: { provider: RB_PROBE_PROVIDER, modelId: RB_PROBE_MODEL },
  });
}

describe('runBudget exact originating-run identity (from leafD5RunBudgetExactOrigin)', () => {
  it('dual-domain history isolates domains; undeclared late turn never guesses latest domain', async () => {
    const projectPath = path.join(root, 'dual-domain-late');
    const dispatch = new ScriptedDispatch();
    dispatch.reply('A', RB_USAGE);
    dispatch.reply('B', RB_USAGE);
    dispatch.reply('late', RB_USAGE);
    const host = await openBudgetHost(tracker, projectPath, dispatch.dispatch, {
      runBudgetPlans: planStoreOf({ ...PLAN_CEILINGS }),
    });
    const fact = await driveRunARunB(host, projectPath, 's-dual');
    const rb1 = (
      JSON.parse(readBindingText(fact.dbPath, fact.cid, 't:u1')) as {
        runBudget: Record<string, unknown>;
      }
    ).runBudget;
    const rb2 = (
      JSON.parse(readBindingText(fact.dbPath, fact.cid, 't:u2')) as {
        runBudget: Record<string, unknown>;
      }
    ).runBudget;
    expect(rb1).toMatchObject({
      budgetRef: fact.d1,
      ceilingTokens: PLAN_CEILINGS['plan-a'],
      source: 'ordinary-run-plan',
      sourceRef: 'plan-a',
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    });
    expect(rb2).toMatchObject({
      budgetRef: fact.d2,
      ceilingTokens: PLAN_CEILINGS['plan-b'],
      sourceRef: 'plan-b',
    });
    expect(holdOf(fact.r1)?.reservedTokens).toBe(RB_REQUEST_NO_CAP);
    expect((holdOf(fact.r1)?.bound as Record<string, unknown>).provenance).toBe(
      RB_HARD_LIMITS.provenance,
    );
    expect(scanDomains(fact.dbPath, fact.cid)).toEqual({ kind: 'ambiguous', distinctDomains: 2 });

    const late = await host.ports.runNativeTurn(
      turnInput(projectPath, 's-dual', 't:u3', 'late undeclared'),
      noTool,
    );
    expect(late.status).toBe('completed');
    expect(domainAttemptCount(fact.dbPath, fact.d1)).toBe(1);
    expect(domainAttemptCount(fact.dbPath, fact.d2)).toBe(1);
    expect(readAttempts(fact.dbPath, fact.cid)).toHaveLength(3);
  }, 120_000);

  it('delayed task re-attaches to runA; fresh task on multi-domain session refuses origin-ambiguous', async () => {
    const projectPath = path.join(root, 'delayed-and-fresh');
    const dispatch = new ScriptedDispatch();
    dispatch.reply('A', RB_USAGE);
    dispatch.reply('B', RB_USAGE);
    const host = await openBudgetHost(tracker, projectPath, dispatch.dispatch, {
      runBudgetPlans: planStoreOf({ ...PLAN_CEILINGS }),
    });
    const fact = await driveRunARunB(host, projectPath, 's-delayed');

    const delayed = probeCall(fact.dbPath, fact.cid, fact.r1.task_id);
    expect(delayed.ok).toBe(true);
    if (delayed.ok) {
      expect(attemptHoldRef(fact.dbPath, delayed.attemptId)).toBe(fact.d1);
    }
    expect(domainAttemptCount(fact.dbPath, fact.d2)).toBe(1);

    const fresh = probeCall(fact.dbPath, fact.cid, 'fresh-task-no-holds');
    expect(fresh.ok).toBe(false);
    if (!fresh.ok) {
      expect(fresh.denialReason).toContain('origin-ambiguous');
      expect(fresh.denialReason).toContain('distinct frozen budget domains');
    }
  }, 120_000);

  it('ghost budgetRef and same-task multi-domain refs refuse fail-closed; new session stays isolated', async () => {
    // Dual-domain ghost ref + same-task multi-domain
    const pDual = path.join(root, 'ghost-and-multiref');
    const dDual = new ScriptedDispatch();
    dDual.reply('A', RB_USAGE);
    dDual.reply('B', RB_USAGE);
    dDual.reply('C', RB_USAGE);
    const hostDual = await openBudgetHost(tracker, pDual, dDual.dispatch, {
      runBudgetPlans: planStoreOf({ ...PLAN_CEILINGS }),
    });
    const fact = await driveRunARunB(hostDual, pDual, 's-old');

    // New session boundary is unaffected by old session ambiguity
    await driveCompletedTurn(hostDual, pDual, 's-new', 't:w1', 'new boundary', {
      planId: 'plan-c',
    });
    const newCid = readMappedCid(fact.dbPath, pDual, 'session', 's-new');
    expect(newCid).not.toBe(fact.cid);
    const newRb = (
      JSON.parse(readBindingText(fact.dbPath, newCid, 't:w1')) as {
        runBudget: Record<string, unknown>;
      }
    ).runBudget;
    expect(newRb).toMatchObject({
      budgetRef: `run-budget:${newCid}:t:w1`,
      ceilingTokens: PLAN_CEILINGS['plan-c'],
    });

    // Coalesce R2 onto R1 task -> ambiguous distinct budget domains
    mutateDb(fact.dbPath, (db) => {
      db.prepare('UPDATE closure_pi_attempts SET task_id = ? WHERE attempt_id = ?').run(
        fact.r1.task_id,
        fact.r2.attempt_id,
      );
    });
    const multiRef = probeCall(fact.dbPath, fact.cid, fact.r1.task_id);
    expect(multiRef.ok).toBe(false);
    if (!multiRef.ok) {
      expect(multiRef.denialReason).toContain('origin-ambiguous');
      expect(multiRef.denialReason).toContain('distinct budget domains');
      expect(multiRef.denialReason).toContain(fact.r1.task_id);
    }

    // Dual-domain ghost ref
    mutateDb(fact.dbPath, (db) => {
      const row = db
        .prepare('SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?')
        .get(fact.r1.attempt_id) as { outcome_json: string };
      const parsed = JSON.parse(row.outcome_json) as { runBudget: { budgetRef: string } };
      parsed.runBudget.budgetRef = 'run-budget:ghost:ref';
      db.prepare('UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?').run(
        JSON.stringify(parsed),
        fact.r1.attempt_id,
      );
      db.prepare('UPDATE closure_pi_attempts SET task_id = ? WHERE attempt_id = ?').run(
        'other-task',
        fact.r2.attempt_id,
      );
    });
    const dualGhost = probeCall(fact.dbPath, fact.cid, fact.r1.task_id);
    expect(dualGhost.ok).toBe(false);
    if (!dualGhost.ok) expect(dualGhost.denialReason).toContain('origin-ambiguous');

    // Single-domain ghost guard message
    const pSingle = path.join(root, 'single-ghost');
    const dSingle = new ScriptedDispatch();
    dSingle.reply('A', RB_USAGE);
    const hostSingle = await openBudgetHost(tracker, pSingle, dSingle.dispatch, {
      runBudgetPlans: planStoreOf({ ...PLAN_CEILINGS }),
    });
    await driveCompletedTurn(hostSingle, pSingle, 's-single', 't:u1', 'single', {
      planId: 'plan-a',
    });
    const sDb = dbPathOf(pSingle);
    const sCid = readMappedCid(sDb, pSingle, 'session', 's-single');
    const sRow = readAttempts(sDb, sCid)[0]!;
    mutateDb(sDb, (db) => {
      const parsed = JSON.parse(sRow.outcome_json!) as { runBudget: { budgetRef: string } };
      parsed.runBudget.budgetRef = 'run-budget:ghost:ref';
      db.prepare('UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?').run(
        JSON.stringify(parsed),
        sRow.attempt_id,
      );
    });
    const singleGhost = probeCall(sDb, sCid, sRow.task_id);
    expect(singleGhost.ok).toBe(false);
    if (!singleGhost.ok) {
      expect(singleGhost.denialReason).toContain('origin-ambiguous');
      expect(singleGhost.denialReason).toContain('not present among conversation');
      expect(singleGhost.denialReason).toContain('run-budget:ghost:ref');
    }
  }, 120_000);
});

describe('runBudget file plan store & parent-domain rules (from leafD5RunBudgetPlanConflict)', () => {
  it('file store configures domain, missing file stays silent, corrupt JSON warns once and recovers per-resolve', async () => {
    const pOk = path.join(root, 'plan-file-ok');
    writePlans(pOk, { 'plan-file': { ceilingTokens: 300_000 } });
    const warningsOk: string[] = [];
    const dOk = new ScriptedDispatch();
    dOk.reply('ok', RB_USAGE);
    const hostOk = await openBudgetHost(tracker, pOk, dOk.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(pOk, (m) => warningsOk.push(m)),
    });
    const resOk = await hostOk.ports.runNativeOneShot(
      oneShotInput(pOk, 'payload', { invocationKey: 'doc-1', runPlan: { planId: 'plan-file' } }),
    );
    expect(resOk.replayed).toBe(false);
    expect(warningsOk).toEqual([]);
    const dbOk = dbPathOf(pOk);
    const cidOk = readMappedCid(dbOk, pOk, 'oneshot', `oneshot:${RB_SOURCE}:doc-1`);
    const reqOk = `oneshot:${RB_SOURCE}:doc-1#1`;
    expect(holdOf(readAttempts(dbOk, cidOk)[0]!)).toMatchObject({
      budgetRef: `run-budget:${cidOk}:${reqOk}`,
      ceilingTokens: 300_000,
      reservedTokens: RB_REQUEST_NO_CAP,
    });
    expect(JSON.parse(readBindingText(dbOk, cidOk, reqOk)).runBudget).toMatchObject({
      budgetRef: `run-budget:${cidOk}:${reqOk}`,
      ceilingTokens: 300_000,
      source: 'ordinary-run-plan',
      sourceRef: 'plan-file',
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    });

    // Drift: rewrite ceiling 300k -> 900k; same requestId replays with frozen 300k
    writePlans(pOk, { 'plan-file': { ceilingTokens: 900_000 } });
    const replayed = await hostOk.ports.runNativeOneShot(
      oneShotInput(pOk, 'payload', { invocationKey: 'doc-1', runPlan: { planId: 'plan-file' } }),
    );
    expect(replayed.replayed).toBe(true);
    expect(dOk.calls).toHaveLength(1);
    expect(readCount(dbOk, 'SELECT COUNT(*) AS n FROM closure_pi_attempts')).toBe(1);
    expect(JSON.parse(readBindingText(dbOk, cidOk, reqOk)).runBudget.ceilingTokens).toBe(300_000);

    // Missing plans file + corrupt JSON recovery
    const pMissing = path.join(root, 'plan-missing');
    const warnMissing: string[] = [];
    const dMissing = new ScriptedDispatch();
    dMissing.reply('no-file', RB_USAGE);
    const hostMissing = await openBudgetHost(tracker, pMissing, dMissing.dispatch, {
      hardLimits: false,
      runBudgetPlans: createFileRunBudgetPlanStore(pMissing, (m) => warnMissing.push(m)),
    });
    await hostMissing.ports.runNativeOneShot(
      oneShotInput(pMissing, 'payload', { invocationKey: 'doc-m', runPlan: { planId: 'plan-x' } }),
    );
    const dbMissing = dbPathOf(pMissing);
    const cidMissing = readMappedCid(dbMissing, pMissing, 'oneshot', `oneshot:${RB_SOURCE}:doc-m`);
    expect(
      'runBudget' in
        JSON.parse(readBindingText(dbMissing, cidMissing, `oneshot:${RB_SOURCE}:doc-m#1`)),
    ).toBe(false);
    expect(warnMissing).toEqual([]);

    const pCorrupt = path.join(root, 'plan-corrupt');
    writePlansRaw(pCorrupt, 'not-json{{{corrupt');
    const warnCorrupt: string[] = [];
    const dCorrupt = new ScriptedDispatch();
    dCorrupt.reply('corrupt', RB_USAGE);
    dCorrupt.reply('recovered', RB_USAGE);
    const hostCorrupt = await openBudgetHost(tracker, pCorrupt, dCorrupt.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(pCorrupt, (m) => warnCorrupt.push(m)),
    });
    await hostCorrupt.ports.runNativeOneShot(
      oneShotInput(pCorrupt, 'bad', { invocationKey: 'doc-c1', runPlan: { planId: 'plan-file' } }),
    );
    expect(warnCorrupt).toHaveLength(1);
    expect(warnCorrupt[0]).toContain('not parseable JSON');
    writePlans(pCorrupt, { 'plan-file': { ceilingTokens: 320_000 } });
    await hostCorrupt.ports.runNativeOneShot(
      oneShotInput(pCorrupt, 'good', { invocationKey: 'doc-c2', runPlan: { planId: 'plan-file' } }),
    );
    const dbCorrupt = dbPathOf(pCorrupt);
    const cidC2 = readMappedCid(dbCorrupt, pCorrupt, 'oneshot', `oneshot:${RB_SOURCE}:doc-c2`);
    expect(holdOf(readAttempts(dbCorrupt, cidC2)[0]!)?.ceilingTokens).toBe(320_000);
    expect(warnCorrupt).toHaveLength(1);
  }, 120_000);

  it('attached member inherits parent frozen domain on diff/consistent plan and cannot originate on domainless parent', async () => {
    const projectPath = path.join(root, 'attached-parent-rules');
    writePlans(projectPath, {
      'plan-parent': { ceilingTokens: 500_000 },
      'plan-diff': { ceilingTokens: 400_000 },
      'plan-x': { ceilingTokens: 400_000 },
    });
    const dispatch = new ScriptedDispatch();
    dispatch.reply('parent', RB_USAGE);
    dispatch.reply('diff-attached', RB_USAGE);
    dispatch.reply('same-attached', RB_USAGE);
    dispatch.reply('domainless-parent', RB_USAGE);
    dispatch.reply('domainless-attached', RB_USAGE);
    const host = await openBudgetHost(tracker, projectPath, dispatch.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(projectPath, () => undefined),
    });
    const dbPath = dbPathOf(projectPath);

    await driveCompletedTurn(host, projectPath, 's-with-dom', 't:p1', 'parent', {
      planId: 'plan-parent',
    });
    const parentCid = readMappedCid(dbPath, projectPath, 'session', 's-with-dom');
    const parentRef = `run-budget:${parentCid}:t:p1`;

    await host.ports.runNativeOneShot(
      oneShotInput(projectPath, 'diff', {
        invocationKey: 'k-diff',
        runPlan: { planId: 'plan-diff' },
        origin: { sessionId: 's-with-dom', lane: 'dialogue' },
      }),
    );
    await host.ports.runNativeOneShot(
      oneShotInput(projectPath, 'same', {
        invocationKey: 'k-same',
        runPlan: { planId: 'plan-parent' },
        origin: { sessionId: 's-with-dom', lane: 'dialogue' },
      }),
    );
    const diffCid = readMappedCid(dbPath, projectPath, 'oneshot', `oneshot:${RB_SOURCE}:k-diff`);
    const sameCid = readMappedCid(dbPath, projectPath, 'oneshot', `oneshot:${RB_SOURCE}:k-same`);
    expect(holdOf(readAttempts(dbPath, diffCid)[0]!)).toMatchObject({
      budgetRef: parentRef,
      ceilingTokens: 500_000,
    });
    expect(holdOf(readAttempts(dbPath, sameCid)[0]!)).toMatchObject({
      budgetRef: parentRef,
      ceilingTokens: 500_000,
    });
    expect(domainAttemptCount(dbPath, parentRef)).toBe(3);

    // Domainless parent -> attached plan declaration does not mint a domain
    await driveCompletedTurn(host, projectPath, 's-no-dom', 't:n1', 'no-dom');
    await host.ports.runNativeOneShot(
      oneShotInput(projectPath, 'no-dom-child', {
        invocationKey: 'k-nodom',
        runPlan: { planId: 'plan-x' },
        origin: { sessionId: 's-no-dom', lane: 'dialogue' },
      }),
    );
    const childCid = readMappedCid(dbPath, projectPath, 'oneshot', `oneshot:${RB_SOURCE}:k-nodom`);
    expect(
      'runBudget' in
        JSON.parse(readBindingText(dbPath, childCid, `oneshot:${RB_SOURCE}:k-nodom#1`)),
    ).toBe(false);
  }, 120_000);
});
