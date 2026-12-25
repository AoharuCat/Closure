import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: async (): Promise<never> => {
      throw new Error('generationCancelRecovery: raw gateway dispatch reached');
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error('generationCancelRecovery: raw gateway dispatch reached');
    },
  })),
);

import type { PiNativeTurnEvent } from '@closure/shared-contracts';
import type {
  ClosureDialogueHost,
  ClosureDialogueHostOptions,
} from '../../main/runtime/piDurable/dialogueHost';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { GatedDispatch, type GateHandle } from './runBudgetSeams';
import {
  BudgetFixtureTracker,
  RB_MODEL_ID,
  RB_REQUEST_NO_CAP,
  RB_SOURCE,
  RB_USAGE,
  dbPathOf,
  holdOf,
  noTool,
  oneShotInput,
  openBudgetHost,
  pollUntil,
  readAttempts,
  readBindingText,
  readCount,
  readMappedCid,
  readRows,
  rmBestEffort,
  turnInput,
} from './runBudgetTestHarness';

const USAGE_B = { promptTokens: 60, completionTokens: 12, totalTokens: 72 } as const;
const USAGE_LATE = { promptTokens: 200, completionTokens: 40, totalTokens: 240 } as const;

const root = mkdtempSync(path.join(tmpdir(), 'gen-cancel-rec-'));
const tracker = new BudgetFixtureTracker();

afterEach(async () => {
  await tracker.cleanup();
});

afterAll(() => {
  rmBestEffort(root);
});

interface AuthorityRow {
  cancelled: number;
  cancel_generation: number;
  input_revision: number;
  basis_epoch: number;
}

const readAuthority = (dbPath: string, scopeId: string): AuthorityRow => {
  const rows = readRows<AuthorityRow>(
    dbPath,
    `SELECT cancelled, cancel_generation, input_revision, basis_epoch FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?`,
    scopeId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
};

const readBindingBudget = (dbPath: string, cid: string, reqId: string) =>
  (JSON.parse(readBindingText(dbPath, cid, reqId)) as { runBudget?: Record<string, unknown> })
    .runBudget;

const readHolds = (dbPath: string, cid: string) =>
  readAttempts(dbPath, cid).flatMap((r) => {
    const hold = holdOf(r);
    return hold ? [{ attemptId: r.attempt_id, status: r.status, hold }] : [];
  });

function finitePlan(
  projectPath: string,
  planId: string,
): NonNullable<ClosureDialogueHostOptions['runBudgetPlans']> {
  const file = path.join(projectPath, '.closure/run-budget-plans.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ schema: 1, plans: { [planId]: { ceilingTokens: RB_REQUEST_NO_CAP * 3 } } }),
    { flag: 'wx' },
  );
  return createFileRunBudgetPlanStore(projectPath, (m) => {
    throw new Error(m);
  });
}

async function waitGate(
  gate: GateHandle,
  pending: ReturnType<ClosureDialogueHost['ports']['runNativeTurn']>,
): Promise<void> {
  const failedEarly = pending.then((o) => {
    throw new Error(`turn ended before gate: ${JSON.stringify(o)}`);
  });
  await Promise.race([
    gate.entered,
    failedEarly,
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error('gate timeout')), 2000).unref?.(),
    ),
  ]);
}

describe('generation-scoped cancellation & recovery (from leafD5gStopRecovery)', () => {
  it('stop increments cancel_generation/revision/epoch durably; subsequent new turn resumes without rewinding gen', async () => {
    const projectPath = path.join(root, 's1-stop-newturn');
    const dispatch = new GatedDispatch();
    dispatch.reply('u1', RB_USAGE);
    dispatch.reply('u3', RB_USAGE);
    const host = await openBudgetHost(tracker, projectPath, dispatch.dispatch);
    const dbPath = dbPathOf(projectPath);

    expect(
      (await host.ports.runNativeTurn(turnInput(projectPath, 's1', 't:u1', 'q1'), noTool)).status,
    ).toBe('completed');
    const cid = readMappedCid(dbPath, projectPath, 'session', 's1');
    const afterU1 = readAuthority(dbPath, cid);
    expect(afterU1).toMatchObject({ cancelled: 0, cancel_generation: 0, input_revision: 2 });

    const gate = dispatch.gateMarker('【G1】', {
      model: RB_MODEL_ID,
      text: 'never',
      finishReason: 'stop',
      usage: { ...USAGE_LATE },
    });
    const aborter = new AbortController();
    const inFlight = host.ports.runNativeTurn(
      turnInput(projectPath, 's1', 't:u2', 'q2【G1】', { abort: aborter.signal }),
      noTool,
    );
    await waitGate(gate, inFlight);
    const rowInFlight = readAuthority(dbPath, cid);

    const cancel = await host.ports.cancelNativeRun({
      projectPath,
      sessionId: 's1',
      reason: 'stop-s1',
    });
    expect(cancel.cancelledConversations).toEqual([cid]);
    const cancelled = readAuthority(dbPath, cid);
    expect(cancelled).toEqual({
      cancelled: 1,
      cancel_generation: rowInFlight.cancel_generation + 1,
      input_revision: rowInFlight.input_revision + 1,
      basis_epoch: rowInFlight.basis_epoch + 1,
    });
    aborter.abort();
    expect((await inFlight).status).not.toBe('completed');

    expect(
      (await host.ports.runNativeTurn(turnInput(projectPath, 's1', 't:u3', 'q3'), noTool)).status,
    ).toBe('completed');
    const afterU3 = readAuthority(dbPath, cid);
    expect(afterU3).toMatchObject({ cancelled: 0, cancel_generation: 1, input_revision: 5 });
    expect(afterU3.basis_epoch).toBeGreaterThan(cancelled.basis_epoch);
    const attempts = await pollUntil(
      () => readAttempts(dbPath, cid),
      (rs) => rs.length === 3 && rs[1]!.status !== 'dispatching',
      's1 terminal',
    );
    expect(attempts[1]!.status).toBe('aborted');
    expect(attempts.filter((r) => r.status === 'settled')).toHaveLength(2);
  }, 120_000);

  it('late delivery settles only its own old row; replay works before cancel and rejects turn-assignment-conflict after cancel', async () => {
    const projectPath = path.join(root, 's2-late-retry');
    const dispatch = new GatedDispatch();
    dispatch.reply('u1', RB_USAGE);
    dispatch.reply('shot', USAGE_B);
    dispatch.reply('new-gen', RB_USAGE);
    const host = await openBudgetHost(tracker, projectPath, dispatch.dispatch, {
      runBudgetPlans: finitePlan(projectPath, 'rb-late'),
    });
    const dbPath = dbPathOf(projectPath);

    expect(
      (await host.ports.runNativeTurn(turnInput(projectPath, 's2', 't:u1', 'q1'), noTool)).status,
    ).toBe('completed');
    const cid = readMappedCid(dbPath, projectPath, 'session', 's2');
    const ref = `run-budget:${cid}:t:u2`;

    const gate = dispatch.gateMarker(
      '【G2】',
      { model: RB_MODEL_ID, text: 'late-ans', finishReason: 'stop', usage: { ...USAGE_LATE } },
      'late-delivery',
    );
    const aborter = new AbortController();
    const inFlight = host.ports.runNativeTurn(
      turnInput(projectPath, 's2', 't:u2', 'q2【G2】', {
        abort: aborter.signal,
        runPlan: { planId: 'rb-late' },
      }),
      noTool,
    );
    let cancelPromise: ReturnType<ClosureDialogueHost['ports']['cancelNativeRun']> | undefined;
    try {
      await waitGate(gate, inFlight);
      const oldAttemptId = readHolds(dbPath, cid).find(
        (h) => h.hold.budgetRef === ref && h.hold.settledTokens === undefined,
      )!.attemptId;

      const shotInput = oneShotInput(projectPath, 'shot-body', {
        invocationKey: 'doc-2',
        origin: { sessionId: 's2', lane: 'dialogue' },
      });
      const shot = await host.ports.runNativeOneShot(shotInput);
      expect(shot.replayed).toBe(false);
      const shotCid = readMappedCid(dbPath, projectPath, 'oneshot', `oneshot:${RB_SOURCE}:doc-2`);
      const replay = await host.ports.runNativeOneShot(shotInput);
      expect(replay.replayed).toBe(true);
      expect(dispatch.calls).toHaveLength(3);

      const shotAuthBefore = readAuthority(dbPath, shotCid);
      cancelPromise = host.ports.cancelNativeRun({
        projectPath,
        sessionId: 's2',
        reason: 'stop-s2',
      });
      await pollUntil(
        () => readAuthority(dbPath, cid),
        (r) => r.cancelled === 1 && r.cancel_generation === 1,
        's2 cancel committed',
      );
      expect(readAuthority(dbPath, shotCid)).toEqual(shotAuthBefore);
      aborter.abort();
      expect(readAttempts(dbPath, cid).find((r) => r.attempt_id === oldAttemptId)?.status).toBe(
        'dispatching',
      );

      gate.release();
      await cancelPromise;
      expect((await inFlight).status).not.toBe('completed');
      const lateRow = await pollUntil(
        () => readHolds(dbPath, cid).find((h) => h.attemptId === oldAttemptId),
        (h) => h?.status === 'settled' && h.hold.settledTokens === USAGE_LATE.totalTokens,
        'late 240 settled on own row',
      );
      expect(lateRow?.hold).toMatchObject({
        budgetRef: ref,
        settledTokens: USAGE_LATE.totalTokens,
        reservedTokens: RB_REQUEST_NO_CAP,
      });

      const newGenEvents: PiNativeTurnEvent[] = [];
      const newGen = await host.ports.runNativeTurn(
        turnInput(projectPath, 's2', 't:u3', 'q3', { onEvent: (e) => newGenEvents.push(e) }),
        noTool,
      );
      expect(newGen.status).toBe('completed');
      const assistants = newGenEvents.filter(
        (e): e is Extract<PiNativeTurnEvent, { kind: 'assistant' }> => e.kind === 'assistant',
      );
      expect(assistants.map((e) => e.text)).toEqual(['new-gen']);
      expect(
        readHolds(dbPath, cid).some(
          (h) => h.hold.settledTokens === RB_USAGE.totalTokens + USAGE_LATE.totalTokens,
        ),
      ).toBe(false);

      // Post-cancel old attached request (same or mutated payload) refuses turn-assignment-conflict
      const attemptsBefore = readCount(dbPath, 'SELECT COUNT(*) AS n FROM closure_pi_attempts');
      await expect(host.ports.runNativeOneShot(shotInput)).rejects.toThrow(
        /turn-assignment-conflict/,
      );
      await expect(
        host.ports.runNativeOneShot(
          oneShotInput(projectPath, 'mutated', {
            invocationKey: 'doc-2',
            origin: { sessionId: 's2', lane: 'dialogue' },
          }),
        ),
      ).rejects.toThrow(/turn-assignment-conflict/);
      expect(readCount(dbPath, 'SELECT COUNT(*) AS n FROM closure_pi_attempts')).toBe(
        attemptsBefore,
      );
      expect(dispatch.calls).toHaveLength(4);
    } finally {
      aborter.abort();
      gate.release();
      await Promise.allSettled([inFlight, ...(cancelPromise ? [cancelPromise] : [])]);
    }
  }, 120_000);

  it('detached session and completed oneshot family member stay untouched by cancel', async () => {
    const projectPath = path.join(root, 's3-detached');
    const dispatch = new GatedDispatch();
    dispatch.reply('a1', RB_USAGE);
    dispatch.reply('shot', USAGE_B);
    dispatch.reply('b1', RB_USAGE);
    dispatch.reply('b2', RB_USAGE);
    const host = await openBudgetHost(tracker, projectPath, dispatch.dispatch);
    const dbPath = dbPathOf(projectPath);

    await host.ports.runNativeTurn(turnInput(projectPath, 'sA', 'a:u1', 'a1'), noTool);
    const cidA = readMappedCid(dbPath, projectPath, 'session', 'sA');
    await host.ports.runNativeOneShot(
      oneShotInput(projectPath, 'fam', {
        invocationKey: 'doc-3',
        origin: { sessionId: 'sA', lane: 'dialogue' },
      }),
    );
    const famCid = readMappedCid(dbPath, projectPath, 'oneshot', `oneshot:${RB_SOURCE}:doc-3`);
    await host.ports.runNativeTurn(turnInput(projectPath, 'sB', 'b:u1', 'b1'), noTool);
    const cidB = readMappedCid(dbPath, projectPath, 'session', 'sB');

    const bBefore = readAuthority(dbPath, cidB);
    const famBefore = readAuthority(dbPath, famCid);

    const gate = dispatch.gateMarker('【G3】', {
      model: RB_MODEL_ID,
      text: 'never',
      finishReason: 'stop',
      usage: { ...USAGE_LATE },
    });
    const aborter = new AbortController();
    const inFlight = host.ports.runNativeTurn(
      turnInput(projectPath, 'sA', 'a:u2', 'a2【G3】', { abort: aborter.signal }),
      noTool,
    );
    await waitGate(gate, inFlight);
    const cancel = await host.ports.cancelNativeRun({
      projectPath,
      sessionId: 'sA',
      reason: 'stop-a',
    });
    expect(cancel.cancelledConversations).toEqual([cidA]);
    expect(readAuthority(dbPath, cidB)).toEqual(bBefore);
    expect(readAuthority(dbPath, famCid)).toEqual(famBefore);
    aborter.abort();
    await inFlight;

    expect(
      (await host.ports.runNativeTurn(turnInput(projectPath, 'sB', 'b:u2', 'b2'), noTool)).status,
    ).toBe('completed');
    expect(readAuthority(dbPath, cidB)).toMatchObject({
      cancelled: 0,
      cancel_generation: 0,
      input_revision: 3,
    });
    expect(readAuthority(dbPath, famCid)).toEqual(famBefore);
  }, 120_000);

  it('restart preserves cancel_generation, aborted hold substrate, and frozen budget domain', async () => {
    const projectPath = path.join(root, 's4-s5-restart-preserve');
    const dispatch1 = new GatedDispatch();
    dispatch1.reply('u1', RB_USAGE);
    dispatch1.reply('u3', RB_USAGE);
    const dbPath = dbPathOf(projectPath);
    const host1 = await openBudgetHost(tracker, projectPath, dispatch1.dispatch, {
      runBudgetPlans: finitePlan(projectPath, 'rb-restart'),
    });

    await host1.ports.runNativeTurn(turnInput(projectPath, 's4', 't:u1', 'q1'), noTool);
    const cid = readMappedCid(dbPath, projectPath, 'session', 's4');
    const ref = `run-budget:${cid}:t:u2`;
    const u1Snap = readAttempts(dbPath, cid)[0]!;

    const gate = dispatch1.gateMarker('【G4】', {
      model: RB_MODEL_ID,
      text: 'never',
      finishReason: 'stop',
      usage: { ...USAGE_LATE },
    });
    const aborter = new AbortController();
    const inFlight = host1.ports.runNativeTurn(
      turnInput(projectPath, 's4', 't:u2', 'q2【G4】', {
        abort: aborter.signal,
        runPlan: { planId: 'rb-restart' },
      }),
      noTool,
    );
    await waitGate(gate, inFlight);
    const heldId = readHolds(dbPath, cid).find(
      (h) => h.hold.budgetRef === ref && h.hold.settledTokens === undefined,
    )!.attemptId;
    await host1.ports.cancelNativeRun({ projectPath, sessionId: 's4', reason: 'stop-s4' });
    aborter.abort();
    expect((await inFlight).status).not.toBe('completed');
    expect(
      (await host1.ports.runNativeTurn(turnInput(projectPath, 's4', 't:u3', 'q3'), noTool)).status,
    ).toBe('completed');

    const authBefore = readAuthority(dbPath, cid);
    const stoppedBefore = await pollUntil(
      () => readAttempts(dbPath, cid).find((r) => r.attempt_id === heldId),
      (r) => r !== undefined && r.status !== 'dispatching',
      'stopped attempt aborted',
    );
    expect(stoppedBefore!.status).toBe('aborted');
    // Pre-stop settled row is byte-unchanged; stopped hold retains reservedTokens with no settledTokens
    expect(readAttempts(dbPath, cid)[0]).toEqual(u1Snap);
    const holdBefore = JSON.parse(stoppedBefore!.outcome_json!) as {
      runBudget: Record<string, unknown>;
    };
    expect(holdBefore.runBudget).toMatchObject({
      budgetRef: ref,
      reservedTokens: RB_REQUEST_NO_CAP,
    });
    expect(holdBefore.runBudget.settledTokens).toBeUndefined();

    await tracker.closeHost(host1);
    const dispatch2 = new GatedDispatch();
    dispatch2.reply('reopened', RB_USAGE);
    const host2 = await openBudgetHost(tracker, projectPath, dispatch2.dispatch, {
      runBudgetPlans: createFileRunBudgetPlanStore(projectPath, (m) => {
        throw new Error(m);
      }),
    });
    expect(readAuthority(dbPath, cid)).toEqual(authBefore);
    const stoppedAfter = readAttempts(dbPath, cid).find((r) => r.attempt_id === heldId)!;
    expect(stoppedAfter.task_id).toBe(stoppedBefore!.task_id);
    expect(JSON.parse(stoppedAfter.outcome_json!).runBudget).toEqual(holdBefore.runBudget);

    expect(
      (await host2.ports.runNativeTurn(turnInput(projectPath, 's4', 't:u4', 'q4'), noTool)).status,
    ).toBe('completed');
    expect(readAuthority(dbPath, cid)).toMatchObject({
      cancelled: 0,
      cancel_generation: 1,
      input_revision: 6,
    });
    expect(readBindingBudget(dbPath, cid, 't:u4')).toMatchObject({
      budgetRef: ref,
      ceilingTokens: RB_REQUEST_NO_CAP * 3,
    });
  }, 120_000);
});
