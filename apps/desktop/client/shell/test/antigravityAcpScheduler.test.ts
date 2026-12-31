import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import {
  ACP_MAX_CONCURRENT,
  ACP_TOOL_EXECUTION_ALS,
  AcpAdaptiveConcurrencyGate,
  classifyAcpTurnPriority,
  enterAcpParentToolWait,
  isUpstreamRiskControlError,
  resetAcpSchedulersForTest,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpScheduler';
import {
  AntigravityAcpInputTransferError,
  AntigravityAcpSilentError,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { acpInput } from './antigravityAcpFixture';

const tempDirs: string[] = [];

afterEach(async () => {
  resetAcpSchedulersForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

async function createTempDurableProject(): Promise<{ projectDir: string; dbPath: string }> {
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-acp-sched-'));
  tempDirs.push(projectDir);
  const runtimeDir = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime');
  await fs.mkdir(runtimeDir, { recursive: true });
  const dbPath = path.join(runtimeDir, 'pi-durable.sqlite');
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE closure_pi_session_map (
        project_path TEXT NOT NULL,
        map_kind TEXT NOT NULL,
        business_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        parent_business_id TEXT
      );
      CREATE TABLE closure_pi_attempts (
        attempt_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        phase TEXT NOT NULL
      );
      CREATE TABLE closure_pi_manual_compactions (
        project_path TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY,
        record TEXT NOT NULL
      );
    `);
  } finally {
    db.close();
  }
  return { projectDir, dbPath };
}

describe('Antigravity ACP P0/P1/P2 deterministic classifier', () => {
  it('classifies main interactive turns as P1 and request/allocation/SQLite subagent or compaction turns as P2 without leaking DB handles', async () => {
    const { projectDir, dbPath } = await createTempDurableProject();
    const db = new Database(dbPath);
    try {
      const insertMap = db.prepare(
        'INSERT INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, created_at_ms, parent_business_id) VALUES (?, ?, ?, ?, ?, ?)',
      );
      insertMap.run(projectDir, 'session', 'main-1', 'conv-main', 1, null);
      insertMap.run(projectDir, 'child', 'child-1', 'conv-child', 2, 'main-1');
      insertMap.run(projectDir, 'card', 'card-1', 'conv-card', 3, null);
      insertMap.run(projectDir, 'oneshot', 'oneshot-1', 'conv-oneshot', 4, null);

      db.prepare(
        'INSERT INTO closure_pi_attempts (attempt_id, conversation_id, task_id, phase) VALUES (?, ?, ?, ?)',
      ).run('attempt-compact-1', 'conv-main', '9', 'compaction-summary');
      db.prepare(
        'INSERT INTO closure_pi_attempts (attempt_id, conversation_id, task_id, phase) VALUES (?, ?, ?, ?)',
      ).run('attempt-compact-bg', 'conv-main', '10', 'compaction-summary');
      db.prepare('INSERT INTO tasks (id, record) VALUES (?, ?)').run(
        9,
        JSON.stringify({ id: 9, kind: 'pi.compaction', background: false }),
      );
      db.prepare('INSERT INTO tasks (id, record) VALUES (?, ?)').run(
        10,
        JSON.stringify({ id: 10, kind: 'pi.compaction', background: true }),
      );
      db.prepare(
        'INSERT INTO closure_pi_manual_compactions (project_path, conversation_id, request_id, status) VALUES (?, ?, ?, ?)',
      ).run(projectDir, 'conv-manual', 'req-m1', 'running');
    } finally {
      db.close();
    }

    expect(
      classifyAcpTurnPriority(
        acpInput({ projectPath: projectDir, sessionId: 'conv-main', requestId: 'req-1' }),
      ),
    ).toMatchObject({ priority: 'P1', depth: 0 });

    expect(
      classifyAcpTurnPriority(
        acpInput({ projectPath: projectDir, sessionId: 'conv-unknown', requestId: 'card:gen-1' }),
      ),
    ).toMatchObject({ priority: 'P2', reason: 'request-id-prefix' });

    expect(
      classifyAcpTurnPriority(
        acpInput({
          projectPath: projectDir,
          sessionId: 'conv-unknown',
          requestId: 'plain-req',
          jsonCompletionAllowance: 'tight' as never,
        }),
      ),
    ).toMatchObject({ priority: 'P2', reason: 'allocation-allowance' });

    expect(
      classifyAcpTurnPriority(
        acpInput({ projectPath: projectDir, sessionId: 'conv-child', requestId: 'plain-1' }),
      ),
    ).toMatchObject({ priority: 'P2', reason: 'sqlite-map:child' });
    expect(
      classifyAcpTurnPriority(
        acpInput({ projectPath: projectDir, sessionId: 'conv-card', requestId: 'plain-2' }),
      ),
    ).toMatchObject({ priority: 'P2', reason: 'sqlite-map:card' });
    expect(
      classifyAcpTurnPriority(
        acpInput({ projectPath: projectDir, sessionId: 'conv-oneshot', requestId: 'plain-3' }),
      ),
    ).toMatchObject({ priority: 'P2', reason: 'sqlite-map:oneshot' });

    // Blocking/foreground and manual compaction on main session classify as P1 so deep_inquiry cannot starve recovery.
    expect(
      classifyAcpTurnPriority(
        acpInput({
          projectPath: projectDir,
          sessionId: 'conv-main',
          requestId: 'plain-compact',
          mode: 'text-only',
          tools: [],
          maxRounds: 1,
          system: 'Produce a compaction summary wrapped in <summary> tags.',
          nativeReference: {
            conversationId: 'conv-main',
            originalRequestId: 'plain-compact',
            attemptId: 'attempt-compact-1',
            taskId: '9',
          },
        }),
      ),
    ).toMatchObject({ priority: 'P1', reason: 'compaction-foreground' });

    // Background threshold compaction (tasks.record.background === true) stays P2.
    expect(
      classifyAcpTurnPriority(
        acpInput({
          projectPath: projectDir,
          sessionId: 'conv-main',
          requestId: 'plain-compact-bg',
          mode: 'text-only',
          tools: [],
          maxRounds: 1,
          nativeReference: {
            conversationId: 'conv-main',
            originalRequestId: 'plain-compact-bg',
            attemptId: 'attempt-compact-bg',
            taskId: '10',
          },
        }),
      ),
    ).toMatchObject({ priority: 'P2', reason: 'sqlite-compaction:background' });

    expect(
      classifyAcpTurnPriority(
        acpInput({
          projectPath: projectDir,
          sessionId: 'conv-manual',
          requestId: 'plain-manual',
          mode: 'text-only',
          tools: [],
          maxRounds: 1,
          system: 'Context checkpoint summary',
        }),
      ),
    ).toMatchObject({ priority: 'P1', reason: 'compaction-foreground' });

    // Inherited maxRounds: 20 on auto/overflow compaction with PiDurable SUMMARIZATION_SYSTEM_PROMPT:
    // background: true -> P2 (sqlite-compaction:background); background: false -> P1 (compaction-foreground).
    const piDurableSummarySystem =
      'You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary.';
    expect(
      classifyAcpTurnPriority(
        acpInput({
          projectPath: projectDir,
          sessionId: 'conv-main',
          requestId: 'auto-compact-bg-20',
          mode: 'text-only',
          tools: [],
          maxRounds: 20,
          system: piDurableSummarySystem,
          nativeReference: {
            conversationId: 'conv-main',
            originalRequestId: 'auto-compact-bg-20',
            attemptId: 'attempt-compact-bg',
            taskId: '10',
          },
        }),
      ),
    ).toMatchObject({ priority: 'P2', reason: 'sqlite-compaction:background' });

    expect(
      classifyAcpTurnPriority(
        acpInput({
          projectPath: projectDir,
          sessionId: 'conv-main',
          requestId: 'auto-compact-fg-20',
          mode: 'text-only',
          tools: [],
          maxRounds: 20,
          system: piDurableSummarySystem,
          nativeReference: {
            conversationId: 'conv-main',
            originalRequestId: 'auto-compact-fg-20',
            attemptId: 'attempt-compact-1',
            taskId: '9',
          },
        }),
      ),
    ).toMatchObject({ priority: 'P1', reason: 'compaction-foreground' });

    // Invalid taskId or missing tasks row on a compaction task must stay P2 instead of blind P1 promotion.
    expect(
      classifyAcpTurnPriority(
        acpInput({
          projectPath: projectDir,
          sessionId: 'conv-main',
          requestId: 'auto-compact-missing-task',
          mode: 'text-only',
          tools: [],
          maxRounds: 20,
          system: piDurableSummarySystem,
          nativeReference: {
            conversationId: 'conv-main',
            originalRequestId: 'auto-compact-missing-task',
            attemptId: 'attempt-missing',
            taskId: '999999',
          },
        }),
      ),
    ).toMatchObject({ priority: 'P2', reason: 'sqlite-compaction:unverified' });

    expect(
      classifyAcpTurnPriority(
        acpInput({
          projectPath: projectDir,
          sessionId: 'conv-main',
          requestId: 'auto-compact-unsafe-id',
          mode: 'text-only',
          tools: [],
          maxRounds: 20,
          system: piDurableSummarySystem,
          nativeReference: {
            conversationId: 'conv-main',
            originalRequestId: 'auto-compact-unsafe-id',
            attemptId: 'attempt-unsafe',
            taskId: '9007199254740993',
          },
        }),
      ),
    ).toMatchObject({ priority: 'P2', reason: 'sqlite-compaction:unverified' });
  });

  it('promotes nested ALS and cross-queue parent tool waits in the same project to P0', async () => {
    const { projectDir } = await createTempDurableProject();
    const otherProject = path.join(projectDir, '..', 'other-project');

    const alsResult = ACP_TOOL_EXECUTION_ALS.run(
      {
        parentSessionId: 'conv-parent',
        parentConversationId: 'conv-parent',
        projectPath: projectDir,
        configKey: 'acct-1',
        depth: 1,
      },
      () =>
        classifyAcpTurnPriority(
          acpInput({ projectPath: projectDir, sessionId: 'conv-child', requestId: 'plain' }),
        ),
    );
    expect(alsResult).toEqual({ priority: 'P0', depth: 1, reason: 'als-parent-tool-wait' });

    const releaseParent = enterAcpParentToolWait(projectDir, 'conv-parent', 0);
    try {
      expect(
        classifyAcpTurnPriority(
          acpInput({
            projectPath: projectDir,
            sessionId: 'conv-sub',
            requestId: 'oneshot:outline',
          }),
        ),
      ).toEqual({ priority: 'P0', depth: 1, reason: 'parent-tool-wait:request-id-prefix' });
      // Unrelated project does not get promoted by another project's tool wait.
      expect(
        classifyAcpTurnPriority(
          acpInput({
            projectPath: otherProject,
            sessionId: 'conv-sub-2',
            requestId: 'oneshot:outline',
          }),
        ),
      ).toEqual({ priority: 'P2', depth: 0, reason: 'request-id-prefix' });
    } finally {
      releaseParent();
    }
  });
});

describe('AcpAdaptiveConcurrencyGate 4-slot anti-deadlock and AIMD risk-control scheduler', () => {
  it('reserves >=1 slot for P1 under 3 P2 background load, prioritizes P1 > P2 in queue, and evicts aborted waiters', async () => {
    const gate = new AcpAdaptiveConcurrencyGate();
    const p2Leases = await Promise.all([
      gate.acquireSlot({ priority: 'P2' }),
      gate.acquireSlot({ priority: 'P2' }),
      gate.acquireSlot({ priority: 'P2' }),
    ]);
    expect(gate.snapshot()).toMatchObject({
      effectiveCap: ACP_MAX_CONCURRENT,
      p2Cap: 3,
      activeTotal: 3,
      activeP2: 3,
    });

    // 4th P2 cannot consume the reserved P1 slot even though activeTotal is only 3!
    let p2FourthGranted = false;
    const p2FourthPromise = gate.acquireSlot({ priority: 'P2' }).then((lease) => {
      p2FourthGranted = true;
      return lease;
    });
    await Promise.resolve();
    expect(p2FourthGranted).toBe(false);
    expect(gate.snapshot().queuedP2).toBe(1);

    // Meanwhile a main interactive P1 immediately takes the reserved 4th warm slot!
    const p1First = await gate.acquireSlot({ priority: 'P1' });
    expect(gate.snapshot()).toMatchObject({
      activeTotal: 4,
      activeP1: 1,
      activeP2: 3,
      queuedP2: 1,
    });

    // Queue another P1 and an abortable P2 behind full load; P1 must wake before queued P2!
    const wakeOrder: string[] = [];
    const abortCtrl = new AbortController();
    const abortedP2 = gate.acquireSlot({ priority: 'P2', signal: abortCtrl.signal });
    const p1SecondPromise = gate.acquireSlot({ priority: 'P1' }).then((lease) => {
      wakeOrder.push('P1-second');
      return lease;
    });
    const trackedP2Fourth = p2FourthPromise.then((lease) => {
      wakeOrder.push('P2-fourth');
      return lease;
    });

    abortCtrl.abort(new DOMException('Cancelled background card', 'AbortError'));
    await expect(abortedP2).rejects.toThrow('Cancelled background card');
    expect(gate.snapshot().queuedP2).toBe(1);

    // Releasing one P2 slot wakes P1-second first (activeP2 drops to 2, activeP1 becomes 2, activeTotal = 4).
    p2Leases[0]!.release();
    const p1Second = await p1SecondPromise;
    expect(wakeOrder).toEqual(['P1-second']);
    expect(p2FourthGranted).toBe(false);

    // Releasing P1-first frees capacity so P2-fourth now wakes.
    p1First.release();
    const p2Fourth = await trackedP2Fourth;
    expect(wakeOrder).toEqual(['P1-second', 'P2-fourth']);

    p1Second.release();
    p2Fourth.release();
    p2Leases[1]!.release();
    p2Leases[2]!.release();
    expect(gate.snapshot().activeTotal).toBe(0);
  });

  it('grants +1 bounded P0 escape slot under 3 P2 + 1 P1(waiting tool) to break deadlock while capping depth >= 2 at <= 5 total', async () => {
    const gate = new AcpAdaptiveConcurrencyGate();
    const p2a = await gate.acquireSlot({ priority: 'P2' });
    const p2b = await gate.acquireSlot({ priority: 'P2' });
    const p2c = await gate.acquireSlot({ priority: 'P2' });
    const p1 = await gate.acquireSlot({ priority: 'P1' });
    expect(gate.snapshot().activeTotal).toBe(4);

    // P1 enters onAssistant tool wait and dispatches P0 child (depth = 1).
    const exitP1Tool = p1.enterToolWait();
    const p0Child = await gate.acquireSlot({ priority: 'P0', depth: 1 });
    expect(p0Child.isEscapeSlot).toBe(true);
    expect(gate.snapshot()).toMatchObject({
      activeTotal: 5,
      activeEscapeSlots: 1,
      waitingToolSlots: 1,
    });

    // If P0 child itself enters tool wait and spawns depth=2 grandchild while all 5 slots are held,
    // physical ceiling (effectiveCap + 1 = 5) is strictly preserved — no 6th slot opens!
    const exitChildTool = p0Child.enterToolWait();
    let grandchildGranted = false;
    const grandchildPromise = gate.acquireSlot({ priority: 'P0', depth: 2 }).then((lease) => {
      grandchildGranted = true;
      return lease;
    });
    await Promise.resolve();
    expect(grandchildGranted).toBe(false);
    expect(gate.snapshot().activeTotal).toBe(5);
    expect(gate.snapshot().activeEscapeSlots).toBe(1);
    expect(gate.snapshot().queuedP0).toBe(1);

    // One background P2 finishes -> P0 child rebalances into regular 4-slot pool and depth=2 P0 immediately takes the single escape slot ahead of any P1/P2!
    let lateP1Granted = false;
    const lateP1Promise = gate.acquireSlot({ priority: 'P1' }).then((lease) => {
      lateP1Granted = true;
      return lease;
    });
    p2a.release();
    const grandchild = await grandchildPromise;
    expect(grandchildGranted).toBe(true);
    expect(lateP1Granted).toBe(false);
    expect(gate.snapshot().activeTotal).toBe(5);
    expect(gate.snapshot().activeEscapeSlots).toBe(1);

    // Unwind grandchild -> child -> P1 -> remaining slots cleanly with zero deadlock.
    grandchild.release();
    exitChildTool();
    p0Child.release();
    const lateP1 = await lateP1Promise;
    exitP1Tool();
    p1.release();
    lateP1.release();
    p2b.release();
    p2c.release();
    expect(gate.snapshot()).toMatchObject({ activeTotal: 0, activeEscapeSlots: 0 });
  });

  it('paces concurrent Promise.all launches within [650, 1400]ms (0ms first idle) and thermally throttles to [2500, 4500]ms above 12 short turns/60s', async () => {
    let nowMs = 100_000;
    const randomValues = [0.0, 1.0, 0.5, 0.0, 1.0];
    let randIdx = 0;
    const gate = new AcpAdaptiveConcurrencyGate({
      now: () => nowMs,
      random: () => Math.min(0.999999, randomValues[randIdx++ % randomValues.length]!),
      sleep: async (ms) => {
        nowMs += ms;
      },
    });

    const launchTimes: number[] = [];
    await Promise.all([
      gate.acquireLaunchWindow().then(() => launchTimes.push(nowMs)),
      gate.acquireLaunchWindow().then(() => launchTimes.push(nowMs)),
      gate.acquireLaunchWindow().then(() => launchTimes.push(nowMs)),
    ]);

    expect(launchTimes).toHaveLength(3);
    expect(launchTimes[0]).toBe(100_000); // First idle launch: 0ms delay!
    const gap1 = launchTimes[1]! - launchTimes[0]!;
    const gap2 = launchTimes[2]! - launchTimes[1]!;
    expect(gap1).toBeGreaterThanOrEqual(650);
    expect(gap1).toBeLessThanOrEqual(1_400);
    expect(gap2).toBeGreaterThanOrEqual(650);
    expect(gap2).toBeLessThanOrEqual(1_400);

    // Record 20 short (<10s) completions within the 60s window -> thermal range expands to [2500, 4500]ms.
    for (let i = 0; i < 20; i++) {
      nowMs += 200;
      gate.recordSuccess(3_200);
    }
    expect(gate.computeLaunchJitterRangeMs()).toEqual([2_500, 4_500]);

    const throttledBefore = nowMs;
    // Force immediate back-to-back launch after setting baseline.
    await gate.acquireLaunchWindow();
    const afterFirst = nowMs;
    await gate.acquireLaunchWindow();
    const thermalGap = nowMs - afterFirst;
    expect(afterFirst).toBeGreaterThanOrEqual(throttledBefore);
    expect(thermalGap).toBeGreaterThanOrEqual(2_500);
    expect(thermalGap).toBeLessThanOrEqual(4_500);

    // Advance past 60s thermal window -> jitter returns to normal [650, 1400]ms.
    nowMs += 61_000;
    expect(gate.computeLaunchJitterRangeMs()).toEqual([650, 1_400]);
  });

  it('executes full AIMD 4 -> 1 (90s cooldown) -> 2 -> 4 recovery on 429/GOAWAY while ignoring local business/abort errors', async () => {
    let nowMs = 500_000;
    const gate = new AcpAdaptiveConcurrencyGate({
      now: () => nowMs,
      random: () => 0.5,
      sleep: async (ms) => {
        nowMs += ms;
      },
    });

    expect(isUpstreamRiskControlError(new DOMException('Cancelled', 'AbortError'))).toBe(false);
    expect(isUpstreamRiskControlError(new AntigravityAcpInputTransferError(2_500_000))).toBe(false);
    expect(isUpstreamRiskControlError(new Error('cli-acp-output-schema-invalid'))).toBe(false);
    expect(isUpstreamRiskControlError(new Error('cli-acp-empty-degenerated-turn'))).toBe(false);
    expect(isUpstreamRiskControlError(new Error('cli-acp-session-idle-no-active-turn'))).toBe(
      false,
    );
    expect(
      isUpstreamRiskControlError(new Error('HTTP 429 Too Many Requests: RESOURCE_EXHAUSTED')),
    ).toBe(true);
    expect(
      isUpstreamRiskControlError(new Error('h2 protocol error: GOAWAY ENHANCE_YOUR_CALM')),
    ).toBe(true);
    // Wave 1 silent rate-limit / overload errors must bypass LOCAL_GUARD_ERROR_PREFIX and trigger AIMD backoff.
    expect(isUpstreamRiskControlError(new Error('cli-acp-resource-exhausted'))).toBe(true);
    expect(isUpstreamRiskControlError(new Error('cli-acp-quota-reached (reset in 2h30m)'))).toBe(
      true,
    );
    expect(isUpstreamRiskControlError(new Error('cli-acp-server-overloaded'))).toBe(true);
    expect(
      isUpstreamRiskControlError(
        new AntigravityAcpSilentError({
          code: 'cli-acp-quota-reached',
          failureKind: 'rate-limit',
          stage: 'quota',
          retryable: true,
          resetAfter: '1h',
        }),
      ),
    ).toBe(true);
    expect(
      isUpstreamRiskControlError(
        new AntigravityAcpSilentError({
          code: 'cli-acp-account-disabled',
          failureKind: 'auth-or-isolation',
          stage: 'tos',
          retryable: false,
        }),
      ),
    ).toBe(false);

    // Local error does not degrade capacity.
    expect(gate.recordFailure(new Error('cli-native-tool-outside-grant'))).toBe(false);
    expect(gate.snapshot().effectiveCap).toBe(4);

    // Upstream 429 drops cap 4 -> 1 with 90s cooldown and [2500, 4500]ms pacing.
    expect(gate.recordFailure(new Error('429 RESOURCE_EXHAUSTED'))).toBe(true);
    expect(gate.snapshot()).toMatchObject({
      effectiveCap: 1,
      cooldownUntilMs: 590_000,
      cleanStreak: 0,
      // When P1 is completely idle, p2Cap is 1 so background work never starves forever.
      p2Cap: 1,
    });
    expect(gate.computeLaunchJitterRangeMs()).toEqual([2_500, 4_500]);

    // While P1 is active at cap=1, p2Cap drops to 0 so P1 has absolute priority.
    const p1Active = await gate.acquireSlot({ priority: 'P1' });
    expect(gate.snapshot().p2Cap).toBe(0);
    p1Active.release();

    // Clean completions BEFORE 90s cooldown expires do not advance cap.
    nowMs = 550_000;
    gate.recordSuccess(12_000);
    gate.recordSuccess(12_000);
    expect(gate.snapshot().effectiveCap).toBe(1);

    // After 90s cooldown: 2 clean completions step cap 1 -> 2.
    nowMs = 590_000;
    gate.recordSuccess(12_000);
    expect(gate.snapshot().effectiveCap).toBe(1);
    gate.recordSuccess(12_000);
    expect(gate.snapshot()).toMatchObject({ effectiveCap: 2, p2Cap: 1, cleanStreak: 0 });

    // At cap=2: 4 clean completions restore cap 2 -> 4.
    for (let i = 0; i < 3; i++) {
      gate.recordSuccess(12_000);
      expect(gate.snapshot().effectiveCap).toBe(2);
    }
    gate.recordSuccess(12_000);
    expect(gate.snapshot()).toMatchObject({ effectiveCap: 4, p2Cap: 3, cleanStreak: 0 });
  });

  it('breaks depth 0 -> 1 -> 2 nested P0 deadlocks under AIMD effectiveCap = 1 and wakes deeper queued P0 waiters first (FIFO within depth)', async () => {
    const gate = new AcpAdaptiveConcurrencyGate();
    expect(gate.recordFailure(new Error('429 RESOURCE_EXHAUSTED'))).toBe(true);
    expect(gate.snapshot().effectiveCap).toBe(1);

    // 1. Root P1 (depth = 0) takes the sole regular slot under effectiveCap = 1.
    const p1Root = await gate.acquireSlot({ priority: 'P1', depth: 0 });
    expect(gate.snapshot()).toMatchObject({ activeTotal: 1, activeEscapeSlots: 0 });

    // Root enters tool wait and spawns P0 child (depth = 1), which takes the escape slot.
    const exitRootTool = p1Root.enterToolWait();
    const p0Child = await gate.acquireSlot({ priority: 'P0', depth: 1 });
    expect(p0Child.isEscapeSlot).toBe(true);
    expect(gate.snapshot()).toMatchObject({
      activeTotal: 2,
      activeEscapeSlots: 1,
      waitingToolSlots: 1,
    });

    // P0 child enters tool wait: now ALL active slots are suspended in tool wait (0 upstream inference running).
    const exitChildTool = p0Child.enterToolWait();
    expect(gate.snapshot().waitingToolSlots).toBe(2);

    // A same-depth sibling (depth = 1 <= maxActiveDepth 1) must queue rather than opening an extra slot.
    let siblingDepth1Granted = false;
    const siblingDepth1Promise = gate.acquireSlot({ priority: 'P0', depth: 1 }).then((lease) => {
      siblingDepth1Granted = true;
      return lease;
    });
    await Promise.resolve();
    expect(siblingDepth1Granted).toBe(false);
    expect(gate.snapshot().queuedP0).toBe(1);

    // Leaf grandchild (depth = 2 > maxActiveDepth 1) is granted immediately to break the nested tool-wait deadlock!
    const p0Grandchild = await gate.acquireSlot({ priority: 'P0', depth: 2 });
    expect(p0Grandchild.isEscapeSlot).toBe(true);
    expect(gate.snapshot()).toMatchObject({
      activeTotal: 3,
      activeEscapeSlots: 2,
      waitingToolSlots: 2,
      queuedP0: 1,
    });

    // Unwind grandchild -> child -> queued siblingDepth1 -> root with zero deadlock.
    p0Grandchild.release();
    expect(siblingDepth1Granted).toBe(false);
    exitChildTool();
    p0Child.release();
    const siblingDepth1 = await siblingDepth1Promise;
    expect(siblingDepth1Granted).toBe(true);
    siblingDepth1.release();
    exitRootTool();
    p1Root.release();
    expect(gate.snapshot()).toMatchObject({ activeTotal: 0, activeEscapeSlots: 0, queuedP0: 0 });

    // 2. Verify queueP0 wakes deeper depth waiters first while preserving FIFO order within the same depth.
    const freshGate = new AcpAdaptiveConcurrencyGate();
    const p2a = await freshGate.acquireSlot({ priority: 'P2' });
    const p2b = await freshGate.acquireSlot({ priority: 'P2' });
    const p2c = await freshGate.acquireSlot({ priority: 'P2' });
    const p1 = await freshGate.acquireSlot({ priority: 'P1' });
    const exitP1 = p1.enterToolWait();
    const runningEscape = await freshGate.acquireSlot({ priority: 'P0', depth: 1 });
    expect(freshGate.snapshot()).toMatchObject({ activeTotal: 5, activeEscapeSlots: 1 });

    const wakeOrder: string[] = [];
    const enqueueTracked = (label: string, depth: number) =>
      freshGate.acquireSlot({ priority: 'P0', depth }).then((lease) => {
        wakeOrder.push(label);
        lease.release();
      });

    const waiters = Promise.all([
      enqueueTracked('d1-first', 1),
      enqueueTracked('d2-first', 2),
      enqueueTracked('d1-second', 1),
      enqueueTracked('d3-only', 3),
      enqueueTracked('d2-second', 2),
    ]);
    await Promise.resolve();
    expect(freshGate.snapshot().queuedP0).toBe(5);

    runningEscape.release();
    await waiters;
    expect(wakeOrder).toEqual(['d3-only', 'd2-first', 'd2-second', 'd1-first', 'd1-second']);

    exitP1();
    p1.release();
    p2a.release();
    p2b.release();
    p2c.release();
    expect(freshGate.snapshot().activeTotal).toBe(0);
  });
});
