import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { methods } from '@agentclientprotocol/sdk';
import {
  WORKSPACE_DIRECTORY_NAME,
  type AgentRunPhaseEvent,
  type CliTurnCallbacks,
  type ModelRetryStatusEvent,
  type PiNativeTurnEvent,
} from '@closure/shared-contracts';
import { runWithModelRetryObserver } from '@closure/shell-core/model/modelRetryContext';
import {
  registerConversationRuntimeSink,
  runWithRunPhaseObserver,
} from '@closure/shell-core/model/runPhaseContext';
import {
  attachRunPhaseCallback,
  captureRuntimeObservers,
  emitCliRunPhase,
  wireExternalTurnRuntimeCallbacks,
  withAcpTurnPriorityHint,
} from '@closure/pi-runtime-host/runtime/cliBridge/acpPriorityContext';
import { createAntigravityAcpAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapter';
import { disposeAntigravityAcpHostPool } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHostPool';
import {
  AcpAdaptiveConcurrencyGate,
  classifyAcpTurnPriority,
  enterAcpParentToolWait,
  resetAcpSchedulersForTest,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpScheduler';
import { createAntigravityAcpTurn } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import {
  bindPreparedReleaseValidation,
  registerNativeReleaseValidation,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeReleaseGuard';
import { createAgyBridgeRegistry } from '../../main/ipc/agyBridge';
import { acpAgent, acpInput, acpMemoryWire } from '../antigravityAcpFixture';

const tempDirs: string[] = [];

afterEach(async () => {
  await disposeAntigravityAcpHostPool();
  resetAcpSchedulersForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

async function createDurableDbWithOneShot(sessionId: string): Promise<string> {
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-acp-p0-'));
  tempDirs.push(projectDir);
  const runtimeDir = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime');
  await fs.mkdir(runtimeDir, { recursive: true });
  const db = new Database(path.join(runtimeDir, 'pi-durable.sqlite'));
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
    `);
    db.prepare(
      'INSERT INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, created_at_ms, parent_business_id) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(projectDir, 'oneshot', 'oneshot:agent-generate:preflight-1', sessionId, 1, 'main-1');
  } finally {
    db.close();
  }
  return projectDir;
}

describe('P0-1A foreground synchronous oneshot priority classification', () => {
  it('respects explicit P1 priority hint over oneshot: prefix and SQLite map_kind=oneshot while keeping background oneshots P2', async () => {
    const projectDir = await createDurableDbWithOneShot('conv-fg-oneshot');

    // Without explicit P1 hint, oneshot: prefix + SQLite oneshot map stay P2.
    expect(
      classifyAcpTurnPriority(
        acpInput({
          projectPath: projectDir,
          sessionId: 'conv-fg-oneshot',
          requestId: 'oneshot:agent-generate:preflight-1#1',
        }),
      ),
    ).toMatchObject({ priority: 'P2', reason: 'request-id-prefix' });

    // Direct explicit priorityHint: 'P1' overrides both oneshot: prefix and SQLite map_kind='oneshot'.
    expect(
      classifyAcpTurnPriority({
        ...acpInput({
          projectPath: projectDir,
          sessionId: 'conv-fg-oneshot',
          requestId: 'oneshot:agent-generate:preflight-1#1',
        }),
        priorityHint: 'P1',
      }),
    ).toEqual({ priority: 'P1', depth: 0, reason: 'explicit-priority-p1' });

    // Request-scoped registry from hostCorePorts.runNativeOneShot survives detached async execution (no ALS).
    await withAcpTurnPriorityHint(
      {
        projectPath: projectDir,
        requestId: 'oneshot:agent-generate:preflight-2#1',
        priority: 'P1',
      },
      async () => {
        const result = await new Promise<ReturnType<typeof classifyAcpTurnPriority>>((resolve) => {
          setTimeout(() => {
            resolve(
              classifyAcpTurnPriority(
                acpInput({
                  projectPath: projectDir,
                  sessionId: 'conv-fg-oneshot',
                  requestId: 'oneshot:agent-generate:preflight-2#1',
                }),
              ),
            );
          }, 0);
        });
        expect(result).toEqual({ priority: 'P1', depth: 0, reason: 'explicit-priority-p1' });
      },
    );

    // After withAcpTurnPriorityHint exits, the hint is cleaned up and background oneshots revert to P2.
    expect(
      classifyAcpTurnPriority(
        acpInput({
          projectPath: projectDir,
          sessionId: 'conv-fg-oneshot',
          requestId: 'oneshot:agent-generate:preflight-2#1',
        }),
      ),
    ).toMatchObject({ priority: 'P2' });

    // Explicit P2 (e.g. background Deep Inquiry / card summary) stays P2.
    expect(
      classifyAcpTurnPriority({
        ...acpInput({
          projectPath: projectDir,
          sessionId: 'conv-main',
          requestId: 'req-bg-summary',
        }),
        priorityHint: 'P2',
      }),
    ).toEqual({ priority: 'P2', depth: 0, reason: 'explicit-priority-p2' });

    // If a parent turn in the same project is in tool wait, a P1-hinted oneshot still promotes to P0 for deadlock escape.
    const releaseParent = enterAcpParentToolWait(projectDir, 'conv-parent', 0);
    try {
      expect(
        classifyAcpTurnPriority({
          ...acpInput({
            projectPath: projectDir,
            sessionId: 'conv-fg-oneshot',
            requestId: 'oneshot:agent-generate:child-tool#1',
          }),
          priorityHint: 'P1',
        }),
      ).toEqual({ priority: 'P0', depth: 1, reason: 'parent-tool-wait:explicit-priority-p1' });
    } finally {
      releaseParent();
    }
  });
});

describe('P0-1C aimdCap=1 P1 anti-starvation escape slot and P0-1D queued_slot notification', () => {
  it('grants a single bounded +1 anti-starvation slot to P1 when effectiveCap=1 and P2 holds the sole slot, without relaxing P2', async () => {
    const gate = new AcpAdaptiveConcurrencyGate();
    expect(gate.recordFailure(new Error('HTTP 429 RESOURCE_EXHAUSTED'))).toBe(true);
    expect(gate.snapshot()).toMatchObject({ effectiveCap: 1, p2Cap: 1 });

    // Background Deep Inquiry (P2) takes the sole regular slot while P1 is idle.
    const p2Holder = await gate.acquireSlot({ priority: 'P2' });
    expect(gate.snapshot()).toMatchObject({
      effectiveCap: 1,
      activeTotal: 1,
      activeP2: 1,
      activeP1: 0,
      activeEscapeSlots: 0,
    });

    // Another P2 must queue (never gets an escape slot).
    const p2QueuedEvents: Array<{
      queuePosition: number;
      activeHolders: number;
      slotLimit: number;
    }> = [];
    let p2SecondGranted = false;
    const p2SecondPromise = gate
      .acquireSlot({
        priority: 'P2',
        onQueued: (info) => p2QueuedEvents.push(info),
      })
      .then((lease) => {
        p2SecondGranted = true;
        return lease;
      });
    await Promise.resolve();
    expect(p2SecondGranted).toBe(false);
    expect(p2QueuedEvents).toEqual([{ queuePosition: 1, activeHolders: 1, slotLimit: 1 }]);

    // Now interactive P1 arrives: immediately gets the +1 anti-starvation escape slot!
    const p1First = await gate.acquireSlot({ priority: 'P1' });
    expect(p1First.isEscapeSlot).toBe(true);
    expect(gate.snapshot()).toMatchObject({
      effectiveCap: 1,
      p2Cap: 0,
      activeTotal: 2,
      activeP1: 1,
      activeP2: 1,
      activeEscapeSlots: 1,
      queuedP2: 1,
    });

    // A second P1 must queue (strictly bounded +1) and receives queued_slot metadata.
    const p1QueuedEvents: Array<{
      queuePosition: number;
      activeHolders: number;
      slotLimit: number;
    }> = [];
    let p1SecondGranted = false;
    const p1SecondPromise = gate
      .acquireSlot({
        priority: 'P1',
        onQueued: (info) => p1QueuedEvents.push(info),
      })
      .then((lease) => {
        p1SecondGranted = true;
        return lease;
      });
    await Promise.resolve();
    expect(p1SecondGranted).toBe(false);
    expect(p1QueuedEvents).toEqual([{ queuePosition: 1, activeHolders: 2, slotLimit: 1 }]);
    expect(gate.snapshot().p2Cap).toBe(0);

    // P2 finishes -> P1 rebalances from escape to regular slot; queued P2 STILL waits behind P1!
    p2Holder.release();
    expect(p1First.isEscapeSlot).toBe(false);
    expect(p2SecondGranted).toBe(false);
    expect(p1SecondGranted).toBe(false);
    expect(gate.snapshot()).toMatchObject({
      activeTotal: 1,
      activeP1: 1,
      activeP2: 0,
      activeEscapeSlots: 0,
      p2Cap: 0,
    });

    // P1-first finishes -> P1-second wakes ahead of P2-second!
    p1First.release();
    const p1Second = await p1SecondPromise;
    expect(p1SecondGranted).toBe(true);
    expect(p2SecondGranted).toBe(false);

    // P1-second finishes -> P2-second finally wakes.
    p1Second.release();
    const p2Second = await p2SecondPromise;
    expect(p2SecondGranted).toBe(true);
    p2Second.release();
    expect(gate.snapshot().activeTotal).toBe(0);
  });
});

describe('P0-1B per-attempt ACP slot release during retry backoff', () => {
  it('releases the ACP slot before sleeping in policy retry backoff so concurrent P1 turns are not blocked', async () => {
    const gate = new AcpAdaptiveConcurrencyGate();
    // Force cap=1 so any held slot during backoff would block a concurrent P1 turn.
    gate.recordFailure(new Error('429 RESOURCE_EXHAUSTED'));
    expect(gate.snapshot().effectiveCap).toBe(1);

    let promptCount = 0;
    const activeDuringBackoff: number[] = [];
    let concurrentP1AcquiredDuringSleep = false;
    const modelOptions = [
      {
        id: 'model',
        name: 'Model',
        type: 'select' as const,
        currentValue: 'synthetic-model',
        options: [{ name: 'Synthetic', value: 'synthetic-model' }],
      },
    ];
    const registry = createAgyBridgeRegistry();
    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      concurrencyGate: gate,
      retryDelaysMs: [20],
      retrySleep: async () => {
        activeDuringBackoff.push(gate.snapshot().activeTotal);
        // Verify another P1 turn can immediately acquire the sole regular slot while attempt 1 sleeps!
        const probe = await gate.acquireSlot({ priority: 'P1' });
        concurrentP1AcquiredDuringSleep = !probe.isEscapeSlot;
        probe.release();
      },
      qualify: async () => ({ toolIsolation: 'verified', executableVersion: '1.0.0' }),
      prepareLaunch: async (executable) => ({
        executable,
        sourceDigest: 'synthetic-digest',
        async assertCurrent() {},
        configure() {},
        async start() {
          const app = acpAgent(
            async ({ params, client }) => {
              promptCount += 1;
              if (promptCount === 1) {
                // Emit reasoning-only empty degenerated turn so withPolicyRetry triggers backoff sleep.
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_thought_chunk',
                    content: { type: 'text', text: 'transient empty turn thought' },
                  },
                });
                return { stopReason: 'end_turn' as const };
              }
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Recovered after slot release' },
                },
              });
              return { stopReason: 'end_turn' as const };
            },
            { newSession: () => ({ sessionId: 'synthetic-session', configOptions: modelOptions }) },
          ).onRequest(methods.agent.session.setConfigOption, () => ({
            configOptions: modelOptions,
          }));
          const wire = acpMemoryWire(app);
          return {
            streams: wire.streams,
            async close() {
              wire.connection.close();
            },
          };
        },
        async finishProcesses() {},
        async close() {},
      }),
    });

    const retries: ModelRetryStatusEvent[] = [];
    const phases: AgentRunPhaseEvent[] = [];
    const callbacks: CliTurnCallbacks = {
      onDelta() {},
      onUsage() {},
      onVisibleRound() {},
      onInputMediaAccess: async () => {},
      onRetry: (event) => retries.push(event),
      onAssistant: async () => [],
    };
    attachRunPhaseCallback(callbacks, (phase) => phases.push(phase));

    const prepared = await adapter.prepareTurn!(
      { protocol: 'antigravity-cli', executable: process.execPath, modelId: 'synthetic-model' },
      new AbortController().signal,
    );
    const turnInput = acpInput({
      executable: process.execPath,
      sessionId: 'session-retry-slot',
      requestId: 'req-retry-slot',
    });
    const disposeValidation = registerNativeReleaseValidation(
      prepared,
      turnInput,
      callbacks,
      async () => {},
    );
    const unbindValidation = bindPreparedReleaseValidation(
      prepared,
      prepared,
      turnInput,
      callbacks,
    );
    let result;
    try {
      result = await prepared.run(turnInput, callbacks);
    } finally {
      unbindValidation();
      disposeValidation();
      await prepared.close();
    }

    expect(result.text).toBe('Recovered after slot release');
    expect(promptCount).toBe(2);
    expect(activeDuringBackoff).toEqual([0]);
    expect(concurrentP1AcquiredDuringSleep).toBe(true);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.reasonCode).toBe('acp-empty-turn');
    expect(phases.some((p) => p.phase === 'retrying')).toBe(true);
    expect(phases.some((p) => p.phase === 'connecting' && p.detailKey === 'acp_handshake')).toBe(
      true,
    );
    expect(
      phases.some((p) => p.phase === 'waiting_first_token' && p.detailKey === 'model_wait'),
    ).toBe(true);
    expect(gate.snapshot().activeTotal).toBe(0);
    registry.disposeAll();
  });
});

describe('P0-1D & P1-5 explicit onRetry / onRunPhase bridging across ALS detachment and ACP turn phases', () => {
  it('delivers onRetry and onRunPhase to both PiNativeTurnEvent projection and captured observers outside ALS', () => {
    const projected: PiNativeTurnEvent[] = [];
    const retryEvents: ModelRetryStatusEvent[] = [];
    const phaseEvents: AgentRunPhaseEvent[] = [];

    let unregister!: () => void;
    let captured!: ReturnType<typeof captureRuntimeObservers>;

    runWithRunPhaseObserver({ targetId: 'sess-1', onRunPhase: (p) => phaseEvents.push(p) }, () =>
      runWithModelRetryObserver(
        { scope: 'chat', targetId: 'sess-1', onRetry: (r) => retryEvents.push(r) },
        () => {
          unregister = registerConversationRuntimeSink('conv-42', (ev) => projected.push(ev));
          captured = captureRuntimeObservers();
        },
      ),
    );

    // Completely outside both AsyncLocalStorage scopes (simulating PiDurable Harness detached execution).
    const wired = wireExternalTurnRuntimeCallbacks(
      {
        onDelta() {},
        onUsage() {},
        onVisibleRound() {},
        onAssistant: async () => [],
      },
      'conv-42',
      captured,
    );

    const retryPayload: ModelRetryStatusEvent = {
      attempt: 1,
      maxRetries: 7,
      delayMs: 3000,
      nextRetryAt: Date.now() + 3000,
      reasonCode: 'acp-network',
    };
    wired.onRetry?.(retryPayload);

    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      kind: 'model_retry',
      retry: { reasonCode: 'acp-network', scope: 'chat', targetId: 'sess-1' },
    });
    expect(retryEvents).toHaveLength(1);
    expect(retryEvents[0]).toMatchObject({ scope: 'chat', targetId: 'sess-1' });

    const queuePhase: AgentRunPhaseEvent = {
      phase: 'queued_slot',
      detailKey: 'acp_queue',
      startedAtMs: Date.now(),
      queuePosition: 2,
      activeHolders: 1,
      slotLimit: 1,
    };
    emitCliRunPhase(wired, queuePhase);
    expect(projected[1]).toEqual({ kind: 'run_phase', phase: queuePhase });
    // Registered projection sink is single-delivery authority (prevents duplicate UI events);
    // once sink unregisters, fallback captured observer delivers directly outside ALS.
    expect(phaseEvents).toEqual([]);

    unregister();

    const fallbackPhase: AgentRunPhaseEvent = {
      phase: 'connecting',
      detailKey: 'acp_handshake',
      startedAtMs: Date.now(),
    };
    emitCliRunPhase(wired, fallbackPhase);
    expect(phaseEvents).toEqual([fallbackPhase]);
  });

  it('emits connecting, waiting_first_token, and tool_running phases during createAntigravityAcpTurn', async () => {
    const phases: AgentRunPhaseEvent[] = [];
    const callbacks: CliTurnCallbacks = {
      onDelta() {},
      onUsage() {},
      onVisibleRound() {},
      onAssistant: async () => [],
    };
    attachRunPhaseCallback(callbacks, (event) => phases.push(event));

    const app = acpAgent(async ({ params, client }) => {
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'read_chapters',
          status: 'in_progress',
        },
      });
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Done' },
        },
      });
      return { stopReason: 'end_turn' as const };
    });

    const wire = acpMemoryWire(app);
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({ sessionId: 'sess-phases', requestId: 'req-phases' }),
      callbacks,
      assertCurrent: async () => {},
    });

    const completion = await turn.run();
    wire.connection.close();

    expect(completion.text).toBe('Done');
    expect(phases.map((p) => `${p.phase}:${p.detailKey ?? ''}:${p.toolName ?? ''}`)).toEqual([
      'connecting:acp_handshake:',
      'waiting_first_token:model_wait:',
      'tool_running:tool_call:read_chapters',
    ]);
  });
});
