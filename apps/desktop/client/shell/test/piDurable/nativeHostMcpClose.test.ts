import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';

// No HTTP/config/account path: the actual native gateway is given one finite,
// controlled carrier. MCP itself is the real main project service, not a mock.
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: () => {
      throw new Error('unexpected HTTP');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected HTTP');
    },
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...ref,
      protocol: 'openai-compatible',
    }),
  })),
);

import * as runtimeFactory from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { SqliteQueueBusyError } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { rmBestEffort } from './piDurableFixture';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';
import {
  readLifecycleEvents,
  stdioServerEntry,
  waitForPidExit,
} from '../mcpBinding/bindingFixture';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function closeScenario(busy: boolean, runtimeFailure?: Error, connectedOwners = 2) {
  expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
  expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
  const projectPath = mkdtempSync(join(tmpdir(), 'owned-host-mcp-close-'));
  const ref = { keyId: 'owned-close-key', modelId: 'owned-close-model' };
  let runtime!: runtimeFactory.ClosurePiDurableRuntime;
  let physicalCalls = 0;
  let closeCalls = 0;
  const children: number[] = [];
  const serverIds = ['owned-first', 'owned-second'];
  const lifecycleLog = join(projectPath, 'owned-mcp-lifecycles.jsonl');
  const mcpConfig = JSON.stringify({
    version: 2,
    servers: Object.fromEntries(
      serverIds.map((serverId) => [
        serverId,
        stdioServerEntry({
          marker: `owned-host-mcp-close-${projectPath}-${serverId}`,
          lifecycleLog,
        }),
      ]),
    ),
  });
  const closeEntered = deferred<void>();
  const openRuntime = runtimeFactory.openClosurePiDurableRuntime;
  let realClose: (() => Promise<void>) | undefined;
  // Instrument only the real runtime close. All opening, SQLite, authority,
  // main MCP revocation and native admission code remains production code.
  const openSpy = vi
    .spyOn(runtimeFactory, 'openClosurePiDurableRuntime')
    .mockImplementation(async (options) => {
      runtime = await openRuntime(options);
      realClose = runtime.close.bind(runtime);
      return {
        ...runtime,
        close: async () => {
          closeCalls++;
          closeEntered.resolve();
          // Both actual owned stdio transports must already have converged before
          // native storage closes, even when their durable revocation failed.
          for (const pid of children) expect(await waitForPidExit(pid)).toBe(true);
          await realClose!();
          if (runtimeFailure) throw runtimeFailure;
        },
      };
    });
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      physicalCalls++;
      await call.native.preparation?.assertCurrent();
      call.native.onUsage!({ promptTokens: 8, completionTokens: 5, totalTokens: 13 });
      throw new Error('owned partial carrier failure before close');
    },
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    contextWindow: 512,
    maxOutputTokens: 64,
    provenance: 'finite owned close control',
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: {
      resolve: (id) => (id === 'owned-close-plan' ? { ceilingTokens: 4096 } : undefined),
    },
  });
  let release: (() => void) | undefined;
  let transaction: Promise<void> | undefined;
  try {
    await host.mcp.loadConfig(mcpConfig);
    for (const serverId of serverIds.slice(0, connectedOwners)) {
      const connected = await host.mcp.connectServer(serverId);
      expect(connected.extensionName).toBe(`closure.mcp.${serverId}`);
      expect(connected.status.state).toBe('connected');
      expect(connected.status.childPid).toBeTypeOf('number');
      children.push(connected.status.childPid!);
    }
    expect(new Set(children).size).toBe(connectedOwners);
    expect(children.every(alive)).toBe(true);
    expect(host.mcp.listServers()).toEqual(
      serverIds.map((serverId, index) =>
        expect.objectContaining({ serverId, connected: index < connectedOwners }),
      ),
    );
    const turn = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'owned-close-session',
        requestId: 'owned-close-original',
        modelRef: ref,
        userContent: 'Finite owned close control.',
        tools: [],
        permissionMode: 'readonly',
        runPlan: { planId: 'owned-close-plan' },
        maxRounds: 1,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => {
        throw new Error('unexpected tool');
      },
    );
    expect(turn).toMatchObject({
      status: 'error',
      error: expect.stringContaining('owned partial carrier failure before close'),
    });
    expect(physicalCalls).toBe(1);
    const events = readLifecycleEvents(lifecycleLog);
    expect(
      events
        .filter((event) => event.event === 'spawn')
        .map((event) => event.pid)
        .sort(),
    ).toEqual([...children].sort());
    expect(events.some((event) => event.method === 'tools/call')).toBe(false);
    const before = await runtime.adapter.all<{
      attempt_id: string;
      status: string;
      usage_json: string;
      outcome_json: string;
    }>('SELECT attempt_id,status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY rowid');
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ status: 'unknown' });
    expect(JSON.parse(before[0].usage_json)).toMatchObject({ totalTokens: 13 });
    expect(JSON.parse(before[0].outcome_json).runBudget).toMatchObject({ reservedTokens: 576 });
    expect(JSON.parse(before[0].outcome_json).runBudget.settledTokens).toBeUndefined();
    const authority = await runtime.adapter.all<{ scope_id: string; cancel_generation: number }>(
      "SELECT scope_id,cancel_generation FROM closure_pi_authority WHERE scope='session'",
    );
    // This row is seeded only by the real host→main MCP service native-turn path.
    expect(authority).toEqual([expect.objectContaining({ cancel_generation: 0 })]);
    if (busy) {
      const entered = deferred<void>();
      const gate = deferred<void>();
      release = () => gate.resolve();
      transaction = runtime.adapter.transaction(async (tx) => {
        await tx.get('SELECT 1 AS value');
        entered.resolve();
        await gate.promise;
      });
      await entered.promise;
      expect(() => runtime.adapter.transactionSync(() => undefined)).toThrow(SqliteQueueBusyError);
    }
    const closing = host.close().then(
      () => ({ error: undefined }),
      (error: unknown) => ({ error }),
    );
    // Release the real SQLite transaction after either real close entry or the
    // old faulty close rejection. No timeout/sleep or early cancellation.
    await Promise.race([closeEntered.promise, closing]);
    release?.();
    await transaction;
    const result = await closing;
    let adapterError: unknown;
    try {
      await runtime.adapter.get('SELECT 1 AS value');
    } catch (error) {
      adapterError = error;
    }
    // Retain the pre-teardown RED/green observation in the actual runner log.
    // The finally below is resource hygiene and is never evidence of close success.
    console.info(
      'owned-main-mcp-close-result',
      JSON.stringify({
        busy,
        connectedOwners,
        closeCalls,
        children: children.map((pid) => ({ pid, alive: alive(pid) })),
        adapterError: adapterError instanceof Error ? adapterError.message : null,
        closeError: result.error instanceof Error ? result.error.name : null,
        unknownAttempt: before[0].attempt_id,
        reservedTokens: JSON.parse(before[0].outcome_json).runBudget.reservedTokens,
        observedTokens: JSON.parse(before[0].usage_json).totalTokens,
      }),
    );
    expect(closeCalls).toBe(1);
    expect(() => runtime.adapter.transactionSync(() => undefined)).toThrow(
      'BetterSqliteAdapter is closed',
    );
    await expect(runtime.adapter.get('SELECT 1 AS value')).rejects.toThrow(
      'BetterSqliteAdapter is closed',
    );
    await expect(host.mcp.loadConfig(mcpConfig)).rejects.toThrow(
      /native-project-host-closed|pi dialogue host is closed/,
    );
    if (result.error) await expect(host.close()).rejects.toBe(result.error);
    else await host.close();
    expect(closeCalls).toBe(1);
    expect(physicalCalls).toBe(1);
    const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      expect(
        db
          .prepare(
            'SELECT attempt_id,status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY rowid',
          )
          .all(),
      ).toEqual(before);
      const after = db
        .prepare(
          "SELECT scope_id,cancel_generation FROM closure_pi_authority WHERE scope='session'",
        )
        .all();
      expect(after).toEqual(busy ? authority : [expect.objectContaining({ cancel_generation: 1 })]);
    } finally {
      db.close();
    }
    return result.error;
  } finally {
    release?.();
    await transaction;
    for (let index = 0; index < children.length; index++) {
      if (!(await waitForPidExit(children[index], 100)))
        await host.mcp.disconnectServer(serverIds[index], 'owned RED teardown');
      expect(await waitForPidExit(children[index])).toBe(true);
    }
    // RED cleanup only: bypass the already-closed host latch to close the real
    // resource if the faulty host skipped it. This never counts as an assertion.
    await realClose?.();
    openSpy.mockRestore();
    rmBestEffort(projectPath);
  }
}

it('closes the actual native SQLite runtime after real main MCP cancellation hits a busy transaction', async () => {
  const error = await closeScenario(true);
  expect(error).toBeInstanceOf(AggregateError);
  const top = (error as AggregateError).errors;
  const mcpError = top[0] instanceof AggregateError ? top[0] : (error as AggregateError);
  const causes = mcpError.errors as Error[];
  expect(causes).toHaveLength(3); // session + both actual owner revocations
  expect(causes.every((cause) => cause instanceof SqliteQueueBusyError)).toBe(true);
  expect(causes[0].stack).toContain('McpProjectService.cancelSession');
});

it('retains both main MCP busy revocation and post-runtime-close failures', async () => {
  const runtimeError = new Error('owned runtime close failure');
  const error = await closeScenario(true, runtimeError);
  expect(error).toBeInstanceOf(AggregateError);
  const [mcpError, closeError] = (error as AggregateError).errors;
  expect(mcpError).toBeInstanceOf(AggregateError);
  expect((mcpError as AggregateError).errors).toEqual(
    Array.from({ length: 3 }, () => expect.any(SqliteQueueBusyError)),
  );
  expect(closeError).toBe(runtimeError);
});

it('preserves the original single MCP busy failure when no owner teardown also fails', async () => {
  const error = await closeScenario(true, undefined, 0);
  const cause = error instanceof AggregateError ? (error.errors[0] as Error) : (error as Error);
  expect(cause).toBeInstanceOf(SqliteQueueBusyError);
  expect(cause.stack).toContain('McpProjectService.cancelSession');
});

it('preserves the original runtime-only failure after successful main MCP revocation and native close', async () => {
  const runtimeError = new Error('owned runtime close failure');
  const error = await closeScenario(false, runtimeError);
  const cause = error instanceof AggregateError ? error.errors[0] : error;
  expect(cause).toBe(runtimeError);
});

it('closes main MCP before the actual runtime and remains idempotent on success', async () => {
  expect(await closeScenario(false)).toBeUndefined();
});

it('does not initialize a lazy host just to close it', async () => {
  const projectPath = mkdtempSync(join(tmpdir(), 'owned-unused-host-close-'));
  const openSpy = vi.spyOn(runtimeFactory, 'openClosurePiDurableRuntime');
  try {
    const host = await openClosureDialogueHost({ projectPath });
    await host.close();
    await host.close();
    expect(openSpy).not.toHaveBeenCalled();
    // No configuration, runtime or credentials were loaded by passive close.
    expect(() => readFileSync(join(projectPath, '.closure/runtime/pi-durable.sqlite'))).toThrow();
  } finally {
    openSpy.mockRestore();
    rmBestEffort(projectPath);
  }
});
