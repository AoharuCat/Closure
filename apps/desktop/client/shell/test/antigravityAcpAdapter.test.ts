import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { methods, type SessionConfigOption } from '@agentclientprotocol/sdk';
import type { AnyModel, AssistantMessage, Message, ToolResultMessage } from '@earendil-works/pi-ai';
import type {
  CliPreparedTurn,
  CliProviderAdapter,
  CliTurnCallbacks,
  CliTurnInput,
  CliTurnQualification,
} from '@closure/shared-contracts';
import type { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import type { AgyMcpRuntime } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityMcpRuntime';
import type { prepareAgyAcpLaunch } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpLaunch';
import type { L3BridgeSessionRecord as BridgeSessionRecord } from '@closure/shell-core/core/l3RuntimePorts';
const isolated = vi.hoisted(() => ({
  home: `${process.env.TEMP ?? process.cwd()}/closure-acp-adapter-bootstrap`,
  vector: vi.fn(() => {
    throw new Error('unexpected vector operation');
  }),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => {
    if (!isolated.home) throw new Error('ACP test home unavailable');
    return isolated.home;
  };
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('@closure/storage-engine/db/sqliteVecVectorStore', () => ({
  SqliteVecVectorStore: { open: isolated.vector },
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: () => {
    throw new Error('unexpected legacy executor');
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => {
  const unexpectedHttp = () => {
    throw new Error('unexpected HTTP');
  };
  return { handleGenerateText: unexpectedHttp, handleGenerateTextStream: unexpectedHttp };
});
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({
    info: vi.fn(),
    warn: isolated.loggerWarn,
    error: isolated.loggerError,
    debug: vi.fn(),
  }),
}));
import { createAntigravityAcpAdapter as createRawAntigravityAcpAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapter';
const createAntigravityAcpAdapter: typeof createRawAntigravityAcpAdapter = (deps) =>
  createRawAntigravityAcpAdapter({ coldMcpToolsListWaitMs: 0, ...deps });
import { AntigravityAcpBoundaryRetireError } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapterHelpers';
import {
  ACP_GRACEFUL_TERMINAL_PARK_SYMBOL,
  ACP_TERMINAL_TOOL_ACK_TEXT,
  type AcpGracefulTerminalParkController,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { NativeExternalTurn } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import {
  computeAcpBinaryKey,
  createAntigravityAcpHostPool,
  disposeAntigravityAcpHostPool,
  markImageCapabilityUnsupported,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHostPool';
import {
  AcpAdaptiveConcurrencyGate,
  resetAcpSchedulersForTest,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpScheduler';
import { createAgyBridgeRegistry } from '../main/ipc/agyBridge';
import {
  assertOrRetireNativeRelease,
  resolveNativeReleaseDenyBranch,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurnLifecycleHelpers';
import {
  bindPreparedReleaseValidation,
  nativeReleaseConsent,
  registerNativeReleaseValidation,
  type NativeReleasePhase,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeReleaseGuard';
import { acpAgent, acpInput, acpMemoryWire, deferred } from './antigravityAcpFixture';

const modelOptions: SessionConfigOption[] = [
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: 'synthetic-model',
    options: [{ name: 'Synthetic', value: 'synthetic-model' }],
  },
];
const tool = {
  id: 'read_fixture',
  description: 'Synthetic read',
  parametersJson: { type: 'object', properties: {} },
};
let root: string;
const leases: CliPreparedTurn[] = [];
const registries: ReturnType<typeof createAgyBridgeRegistry>[] = [];
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-acp-adapter-'));
  isolated.home = path.join(root, 'home');
  await fs.mkdir(isolated.home);
  isolated.loggerError.mockReset();
});
afterEach(async () => {
  try {
    while (leases.length) await leases.pop()!.close();
    await disposeAntigravityAcpHostPool();
    resetAcpSchedulersForTest();
    while (registries.length) registries.pop()!.disposeAll();
    expect(isolated.vector).not.toHaveBeenCalled();
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8 });
    isolated.home = '';
  }
});

async function fixture(
  script: (input: {
    record: BridgeSessionRecord;
    epoch: number;
    prompt: unknown;
  }) => Promise<string | void>,
  verified = true,
  expiry = '2099-01-01T00:00:00Z',
) {
  const executable = path.join(root, 'synthetic-never-executed.exe');
  await fs.writeFile(executable, 'ACP_UNIT_SOURCE', { mode: 0o755 });
  const source = path.join(root, 'selected/.gemini');
  await fs.mkdir(path.join(source, 'antigravity-cli'), { recursive: true });
  await fs.writeFile(path.join(source, 'oauth_creds.json'), 'SYNTHETIC_AUTH');
  await fs.writeFile(
    path.join(source, 'antigravity-cli/antigravity-oauth-token'),
    JSON.stringify({
      auth_method: 'consumer',
      token: {
        access_token: 'SYNTHETIC_OLD',
        token_type: 'Bearer',
        refresh_token: 'SYNTHETIC_CAPTURED_GRANT',
        expiry,
      },
    }),
  );
  await fs.writeFile(
    path.join(source, 'antigravity-cli/settings.json'),
    JSON.stringify({ hooks: ['FOREIGN_HOOK'], mcpServers: ['FOREIGN_MCP'] }),
  );
  const registry = createAgyBridgeRegistry({ warn: () => {} });
  registries.push(registry);
  const records: BridgeSessionRecord[] = [],
    homes: string[] = [],
    trace: string[] = [];
  const wires: ReturnType<typeof acpMemoryWire>[] = [];
  const closeEntered = deferred<void>(),
    allowClose = deferred<void>();
  let holdClose = false,
    currentSignal = new AbortController().signal;
  let assertNative: () => Promise<void> = async () => {};
  // Explicit process/backend double only. Authentication, profile producer,
  // Registry ownership and the official ACP byte-stream client remain real.
  // No unit capability in this fixture qualifies an installed agy or Windows Job.
  const launch: Awaited<ReturnType<typeof prepareAgyAcpLaunch>> = {
    executable,
    sourceDigest: 'a'.repeat(64),
    async assertCurrent(signal) {
      signal?.throwIfAborted();
      if ((await fs.readFile(executable, 'utf8')) !== 'ACP_UNIT_SOURCE')
        throw new Error('unit executable changed');
    },
    configure(signal, _deadline, check) {
      currentSignal = signal;
      assertNative = check;
    },
    async start(homeOrOpts) {
      await assertNative();
      const baseRoot =
        typeof homeOrOpts === 'string'
          ? homeOrOpts
          : (homeOrOpts?.rootDir ?? path.join(root, 'profiles'));
      const epoch = homes.length;
      const home = path.join(baseRoot, `ephemeral-run-${epoch}`);
      await fs.mkdir(home, { recursive: true });
      homes.push(home);
      trace.push(`start:${epoch}`);
      const record = records.at(-1)!;
      let capturedMcpServers: Array<{
        url?: string;
        headers?: Array<{ name: string; value: string }>;
      }> = [];
      const app = acpAgent(
        async ({ params, client }) => {
          try {
            const text = await script({
              record,
              epoch,
              prompt: params.prompt,
              mcpServers: capturedMcpServers,
            } as unknown as { record: BridgeSessionRecord; epoch: number; prompt: unknown });
            if (text)
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
              });
            return { stopReason: 'end_turn' };
          } catch (error) {
            if (currentSignal.aborted) return { stopReason: 'cancelled' };
            throw error;
          }
        },
        {
          newSession: ({ params }) => {
            expect(params.cwd).toBe(home); // Never discover customizations in the author's project.
            capturedMcpServers = (params.mcpServers ?? []) as typeof capturedMcpServers;
            return { sessionId: `synthetic-${epoch}`, configOptions: modelOptions };
          },
        },
      ).onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        expect(params).toMatchObject({ configId: 'model', value: 'synthetic-model' });
        return { configOptions: modelOptions };
      });
      const wire = acpMemoryWire(app);
      wires.push(wire);
      let stopping: Promise<void> | undefined;
      return {
        streams: wire.streams,
        workspace: {
          runId: `unit-${epoch}`,
          rootDir: baseRoot,
          runDir: home,
          geminiDir: path.join(home, 'gemini'),
          cwdDir: home,
          logFile: path.join(home, 'acp.log'),
          markerFile: path.join(home, '.closure-agy-ephemeral'),
          async cleanup() {
            await fs.rm(home, { recursive: true, force: true });
          },
        },
        close() {
          return (stopping ??= (async () => {
            closeEntered.resolve();
            if (holdClose) await allowClose.promise;
            wire.connection.close();
            await fs.rm(home, { recursive: true, force: true });
            trace.push(`closed:${epoch}`);
          })());
        },
      };
    },
    async finishProcesses() {
      trace.push('processes-finished');
    },
    async close() {
      for (const wire of wires) wire.connection.close();
      trace.push('launch-closed');
    },
  };
  const adapter = createAntigravityAcpAdapter({
    registry: () => registry,
    prepareLaunch: async () => launch,
    ...(verified
      ? {
          qualify: async () => ({
            toolIsolation: 'verified' as const,
            executableVersion: 'synthetic-test-only',
          }),
        }
      : {}),
    homeRoot: path.join(root, 'profiles'),
    observeBridge: (record) => {
      if (!records.includes(record)) records.push(record);
    },
  });
  // start precedes observeBridge; retain the actual fresh Registry record.
  const open = registry.openSession.bind(registry);
  registry.openSession = (input) => {
    const result = open(input);
    records.push(registry.getSession(input.sessionId)!);
    return result;
  };
  const input = acpInput({
    executable,
    configRef: source,
    projectPath: root,
    mode: 'closure-tools',
    tools: [tool],
  });
  const prepared = await adapter.prepareTurn!({
    protocol: input.protocol,
    executable,
    configRef: source,
    modelId: input.modelId,
  });
  leases.push(prepared);
  const callbacks: CliTurnCallbacks = {
    onAssistant: vi.fn(async (batch) => [
      {
        id: batch.toolCalls[0].id,
        output: 'EXACT_COMMITTED_RESULT',
        isError: false,
        metadata: { authorDecision: 'accepted' },
      },
    ]),
    onDelta: vi.fn(),
    onVisibleRound: vi.fn(),
    onUsage: vi.fn(),
    onModelIdentity: vi.fn(),
    onInputMediaAccess: vi.fn(async () => {}),
  };
  let nativeFailure: Error | undefined;
  const run = (
    value = input,
    called = callbacks,
    onPhase?: (phase: NativeReleasePhase) => void | Promise<void>,
  ) => {
    // Unit registration uses the real binding mechanism; this callback is a
    // synthetic validator, not proof of Native/Pi business admission.
    const retire = registerNativeReleaseValidation(prepared, value, called, async (phase) => {
      trace.push(`native:${phase}`);
      value.signal.throwIfAborted();
      await launch.assertCurrent(value.signal);
      await called.onInputMediaAccess!();
      await onPhase?.(phase);
      if (nativeFailure) throw nativeFailure;
    });
    const unbind = bindPreparedReleaseValidation(prepared, prepared, value, called);
    return prepared.run(value, called).finally(() => {
      unbind();
      retire();
    });
  };
  return {
    adapter,
    prepared,
    input,
    callbacks,
    source,
    executable,
    records,
    homes,
    trace,
    run,
    revokeNative(error: Error) {
      nativeFailure = error;
    },
    holdClose() {
      holdClose = true;
    },
    closeEntered,
    allowClose,
  };
}

describe('explicit prepared official ACP candidate', () => {
  it('runs standard ACP without copying private OAuth token files or running PE64 OAuth extraction', async () => {
    const fx = await fixture(async () => {
      await expect(
        fs.stat(path.join(fx.homes[0]!, '.gemini/antigravity-cli/antigravity-oauth-token')),
      ).rejects.toThrow();
      return 'standard acp answer';
    });
    expect(await fx.run()).toMatchObject({ text: 'standard acp answer' });
    expect(fx.trace.filter((value) => value === 'native:current').length).toBeGreaterThanOrEqual(2);
    await fx.prepared.close();
    for (const home of fx.homes)
      await expect(fs.stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not refresh a grant that already covers the original deadline', async () => {
    const fx = await fixture(async () => 'valid grant');
    expect(await fx.run()).toMatchObject({ text: 'valid grant' });
  });

  it('refuses a fake attempt id and callback-only gate before OAuth transport check or profile creation', async () => {
    const fx = await fixture(async () => 'forbidden', true, '2000-01-01T00:00:00Z');
    await expect(fx.prepared.run(fx.input, fx.callbacks)).rejects.toThrow(
      'cli-native-launch-native-proof-required',
    );
    expect(fx.homes).toEqual([]);
    expect(fx.records).toEqual([]);
  });

  it.each(['cancel', 'native-current'] as const)(
    'rechecks %s during native admission and starts no profile on failure',
    async (reason) => {
      const fx = await fixture(async () => 'forbidden', true, '2000-01-01T00:00:00Z');
      const controller = new AbortController(),
        value = { ...fx.input, signal: controller.signal };
      vi.mocked(fx.callbacks.onInputMediaAccess!).mockImplementationOnce(async () => {
        if (reason === 'cancel')
          controller.abort(new DOMException('Synthetic author cancel', 'AbortError'));
        else fx.revokeNative(new Error('synthetic-native-currentness-changed'));
      });
      await expect(fx.run(value)).rejects.toThrow(
        reason === 'cancel' ? 'cancel' : 'synthetic-native-currentness-changed',
      );
      expect(fx.homes).toEqual([]);
      expect(fx.records).toEqual([]);
    },
  );

  it('refuses executable tamper mid-turn and cleans ephemeral workspace', async () => {
    const fx = await fixture(async ({ record }) => {
      await fs.writeFile(fx.executable, 'TAMPERED_EXECUTABLE');
      await record.nativeDispatch!('1', tool.id, {});
      return 'forbidden';
    });
    await expect(fx.run()).rejects.toThrow('unit executable changed');
    expect(fx.callbacks.onAssistant).not.toHaveBeenCalled();
    for (const home of fx.homes)
      await expect(fs.stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('captures the real executable source and refuses replacement or reuse after close', async () => {
    const executable = path.join(root, 'captured-source.exe');
    await fs.writeFile(executable, 'SYNTHETIC_NEVER_EXECUTED', { mode: 0o755 });
    const { prepareAgyAcpLaunch } = await import(
      '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpLaunch'
    );
    const launch = await prepareAgyAcpLaunch(executable);
    try {
      await launch.assertCurrent();
      await fs.writeFile(executable, 'CHANGED_NEVER_EXECUTED');
      await expect(launch.assertCurrent()).rejects.toThrow('cli-acp-executable-source-changed');
    } finally {
      await launch.close();
    }
    await expect(launch.assertCurrent()).rejects.toThrow('cli-acp-launch-closed');
  });

  it('keeps production isolation unverified and refuses before credentials or a session launch', async () => {
    const fx = await fixture(async () => 'forbidden', false);
    expect(fx.adapter.capabilities.toolIsolation).toBe('unverified');
    expect(fx.prepared.qualification.toolIsolation).toBe('unverified');
    await expect(fx.run(fx.input, fx.callbacks)).rejects.toThrow(
      'cli-tool-isolation-qualification-required',
    );
    expect(fx.homes).toEqual([]);
    expect(fx.records).toEqual([]);
    expect(await fs.readdir(isolated.home)).toEqual([]);
  });

  it('rebuilds only after a committed native callback, closes the old epoch first, and reconstructs exact history', async () => {
    const fx = await fixture(async ({ record, epoch, prompt }) => {
      if (epoch === 0) {
        await expect(record.nativeDispatch!('1', tool.id, {})).rejects.toThrow(
          'cli-acp-rebuild-after-native-commit',
        );
        return;
      }
      expect(fx.trace.indexOf('closed:0')).toBeLessThan(fx.trace.indexOf('start:1'));
      expect(JSON.stringify(prompt)).toContain('EXACT_COMMITTED_RESULT');
      expect(JSON.stringify(prompt)).toContain('authorDecision');
      expect(JSON.stringify(prompt)).toContain('old-call');
      expect(JSON.stringify(prompt).split('Current system.')).toHaveLength(2);
      expect(record.faceNames).toEqual(new Set(['new_tool']));
      return 'new epoch answer';
    });
    const input = {
      ...fx.input,
      messages: [
        {
          role: 'assistant' as const,
          content: 'old',
          toolCalls: [{ id: 'old-call', name: tool.id, arguments: '{}' }],
        },
        {
          role: 'tool' as const,
          toolCallId: 'old-call',
          content: 'denied',
          isError: true,
          metadata: { authorDecision: 'rejected' },
        },
        ...fx.input.messages,
      ],
    };
    vi.mocked(fx.callbacks.onAssistant).mockImplementation(async (batch) => {
      fx.adapter.refreshTools!(fx.input.sessionId, [{ ...tool, id: 'new_tool' }]);
      return [
        {
          id: batch.toolCalls[0].id,
          output: 'EXACT_COMMITTED_RESULT',
          isError: false,
          metadata: { authorDecision: 'accepted' },
        },
      ];
    });
    expect(await fx.run(input, fx.callbacks)).toMatchObject({
      text: 'new epoch answer',
      usageComplete: false,
    });
    expect(fx.callbacks.onAssistant).toHaveBeenCalledTimes(1);
    expect(fx.homes).toHaveLength(2);
    expect(fx.records.every((record) => record.callRecords.length === 0)).toBe(true); // direct unit dispatch, no fake RPC receipts
    expect(fx.callbacks.onModelIdentity).toHaveBeenCalledTimes(2);
    await fx.prepared.close();
    for (const home of fx.homes)
      await expect(fs.stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rebuilds committed tools over HTTP without cancelling the Native owner', async () => {
    const fx = await fixture(async (ctx) => {
      const { epoch, mcpServers } = ctx as typeof ctx & {
        mcpServers?: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }>;
      };
      if (epoch) return 'rebuilt through HTTP';
      const server = mcpServers?.[0];
      expect(server?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      const authHeader = server?.headers?.find((h) => h.name === 'Authorization')?.value ?? '';
      const request = (async () => {
        const response = await fetch(server!.url!, {
          method: 'POST',
          headers: {
            Authorization: authHeader,
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2025-11-25',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: tool.id, arguments: {} },
          }),
        });
        return response.text();
      })();
      await expect(request).rejects.toThrow();
    });
    vi.mocked(fx.callbacks.onAssistant).mockImplementation(async (batch) => {
      fx.adapter.refreshTools!(fx.input.sessionId, [{ ...tool, id: 'new_tool' }]);
      return [{ id: batch.toolCalls[0].id, output: 'EXACT_COMMITTED_RESULT', isError: false }];
    });
    expect(await fx.run()).toMatchObject({ text: 'rebuilt through HTTP' });
    expect(fx.callbacks.onAssistant).toHaveBeenCalledTimes(1);
    expect(fx.homes).toHaveLength(2);
    expect(fx.trace.indexOf('closed:0')).toBeLessThan(fx.trace.indexOf('start:1'));
  });

  it('accepts a validated zero-effect finish without releasing an MCP result or invoking a native project tool', async () => {
    let released = false;
    const fx = await fixture(async ({ record }) => {
      await record.nativeDispatch!('finish-1', 'finish', {
        closureResult: { answer: '结构化结果' },
      });
      released = true;
    });
    const input = {
      ...fx.input,
      generation: {
        outputSchema: {
          type: 'object',
          properties: { answer: { type: 'string' } },
          required: ['answer'],
          additionalProperties: false,
        },
      },
    };
    expect(await fx.run(input, fx.callbacks)).toMatchObject({
      text: '{"answer":"结构化结果"}',
      usageComplete: false,
    });
    expect(fx.callbacks.onAssistant).not.toHaveBeenCalled();
    expect(released).toBe(false);
    expect(fx.callbacks.onDelta).toHaveBeenCalledExactlyOnceWith('text', '{"answer":"结构化结果"}');
    expect(fx.callbacks.onVisibleRound).toHaveBeenCalledTimes(1);
  });

  it('withholds replies when executable changes mid-turn and cleans ephemeral workspace after closing its owned process', async () => {
    const fx = await fixture(async ({ record }) => {
      await record.nativeDispatch!('1', tool.id, {});
      return 'forbidden';
    });
    vi.mocked(fx.callbacks.onAssistant).mockImplementation(async (batch) => {
      await fs.writeFile(fx.executable, 'CHANGED_EXECUTABLE');
      return [{ id: batch.toolCalls[0].id, output: 'LATE_RESULT', isError: false }];
    });
    await expect(fx.run(fx.input, fx.callbacks)).rejects.toThrow('unit executable changed');
    expect(fx.callbacks.onAssistant).toHaveBeenCalledTimes(1);
    expect(fx.trace).toContain('closed:0');
    expect(fx.trace).toContain('launch-closed');
    for (const home of fx.homes)
      await expect(fs.stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cancels a pending tool without releasing its late result and retains ephemeral workspace until process closure', async () => {
    const entered = deferred<void>(),
      replies = deferred<Awaited<ReturnType<CliTurnCallbacks['onAssistant']>>>();
    let released = false;
    const fx = await fixture(async ({ record }) => {
      await record.nativeDispatch!('1', tool.id, {});
      released = true;
      return 'forbidden';
    });
    vi.mocked(fx.callbacks.onAssistant).mockImplementation(async () => {
      entered.resolve();
      return replies.promise;
    });
    fx.holdClose();
    const running = fx.run(fx.input, fx.callbacks);
    const rejected = expect(running).rejects.toThrow();
    await entered.promise;
    const stopping = fx.adapter.cancel!(fx.input.sessionId, 'synthetic author stop');
    await fx.closeEntered.promise;
    expect((await fs.stat(fx.homes[0]!)).isDirectory()).toBe(true);
    replies.resolve([{ id: 'late', output: 'LATE_RESULT', isError: false }]);
    fx.allowClose.resolve();
    await stopping;
    await rejected;
    await fx.prepared.close();
    expect(released).toBe(false);
    expect(fx.callbacks.onAssistant).toHaveBeenCalledTimes(1);
    expect(fx.trace.indexOf('closed:0')).toBeLessThan(fx.trace.indexOf('launch-closed'));
    for (const home of fx.homes)
      await expect(fs.stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a schema-invalid finish without repairing data or executing a project tool', async () => {
    const fx = await fixture(async ({ record }) => {
      await record.nativeDispatch!('finish-1', 'finish', { closureResult: { answer: 7 } });
    });
    const input = {
      ...fx.input,
      generation: {
        outputSchema: {
          type: 'object',
          properties: { answer: { type: 'string' } },
          required: ['answer'],
          additionalProperties: false,
        },
      },
    };
    await expect(fx.run(input, fx.callbacks)).rejects.toThrow('cli-acp-output-schema-invalid');
    expect(fx.callbacks.onAssistant).not.toHaveBeenCalled();
    expect(fx.callbacks.onDelta).not.toHaveBeenCalled();
    for (const home of fx.homes)
      await expect(fs.stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('routes executableVersion 1.5.8 through warmLease !== null with session reuse across rebuild epochs, turns, and mcpHttp.abortPending on finish', async () => {
    const { AcpAdaptiveConcurrencyGate } = await import(
      '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpScheduler'
    );
    const executable = path.join(root, 'agy-1-5-8-warm.exe');
    await fs.writeFile(executable, 'ACP_WARM_ADAPTER_SOURCE', { mode: 0o755 });
    const source = path.join(root, 'selected-warm/.gemini');
    await fs.mkdir(path.join(source, 'antigravity-cli'), { recursive: true });
    await fs.writeFile(path.join(source, 'oauth_creds.json'), 'SYNTHETIC_WARM_AUTH');
    await fs.writeFile(
      path.join(source, 'antigravity-cli/antigravity-oauth-token'),
      JSON.stringify({
        auth_method: 'consumer',
        token: {
          access_token: 'SYNTHETIC_WARM_ACCESS',
          token_type: 'Bearer',
          refresh_token: 'SYNTHETIC_WARM_GRANT',
          expiry: '2099-01-01T00:00:00Z',
        },
      }),
    );
    await fs.writeFile(path.join(source, 'antigravity-cli/settings.json'), '{}');

    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);
    const warmHomes: string[] = [];
    const openedSessions: string[] = [];
    const closedSessions: string[] = [];
    const cancelledSessions: string[] = [];
    const sessionMcpMap = new Map<string, { name: string; url: string; auth: string } | null>();
    const cancelWaiters = new Map<string, ReturnType<typeof deferred<void>>>();
    const getCancelWaiter = (sid: string) => {
      let d = cancelWaiters.get(sid);
      if (!d) {
        d = deferred<void>();
        cancelWaiters.set(sid, d);
      }
      return d;
    };
    let finishHttpAborted = false;
    let assertNative: () => Promise<void> = async () => {};
    let sidSeq = 0;

    const makeWarmLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
      const localWires: ReturnType<typeof acpMemoryWire>[] = [];
      return {
        executable,
        sourceDigest: 'c'.repeat(64),
        async assertCurrent(sig) {
          sig?.throwIfAborted();
          if ((await fs.readFile(executable, 'utf8')) !== 'ACP_WARM_ADAPTER_SOURCE') {
            throw new Error('cli-acp-executable-source-changed');
          }
        },
        configure(_sig, _deadline, check) {
          assertNative = check;
        },
        async start(homeOrOpts) {
          await assertNative();
          const home =
            typeof homeOrOpts === 'string'
              ? homeOrOpts
              : (homeOrOpts?.rootDir ?? path.join(root, 'warm-profiles'));
          warmHomes.push(home);
          const app = acpAgent(
            async ({ params, client }) => {
              const sid = params.sessionId;
              const mcp = sessionMcpMap.get(sid);
              expect(mcp).not.toBeNull();
              const perm = await client.request(methods.client.session.requestPermission, {
                sessionId: sid,
                toolCall: {
                  toolCallId: `perm-${sid}`,
                  title:
                    sid === 'warm-sid-1'
                      ? `mcp_${mcp!.name}_${tool.id}`
                      : sid === 'warm-sid-2'
                        ? `mcp_${mcp!.name}_rebuilt_tool`
                        : `mcp_${mcp!.name}_finish`,
                  kind: 'other',
                },
                options: [
                  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
                ],
              });
              expect(perm).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });

              if (sid === 'warm-sid-1') {
                // Call initial tool over per-session HTTP MCP; onAssistant calls refreshTools -> triggers RebuildAcpSession!
                const httpCall = fetch(mcp!.url, {
                  method: 'POST',
                  headers: {
                    Accept: 'application/json, text/event-stream',
                    'Content-Type': 'application/json',
                    'MCP-Protocol-Version': '2025-11-25',
                    Authorization: mcp!.auth,
                  },
                  body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: { name: tool.id, arguments: {} },
                  }),
                }).then((r) => r.text());
                await expect(httpCall).rejects.toThrow();
                await getCancelWaiter(sid).promise;
                return { stopReason: 'cancelled' };
              }

              if (sid === 'warm-sid-2') {
                expect(JSON.stringify(params.prompt)).toContain('WARM_COMMITTED_RESULT');
                await client.notify(methods.client.session.update, {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'warm rebuilt answer' },
                  },
                });
                return { stopReason: 'end_turn' };
              }

              // sid === 'warm-sid-3': structured outputSchema finish over per-session HTTP MCP,
              // exercising onSessionRetireStart -> mcpHttp.abortPending() on the held HTTP response!
              const finishHttp = fetch(mcp!.url, {
                method: 'POST',
                headers: {
                  Accept: 'application/json, text/event-stream',
                  'Content-Type': 'application/json',
                  'MCP-Protocol-Version': '2025-11-25',
                  Authorization: mcp!.auth,
                },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'tools/call',
                  params: {
                    name: 'finish',
                    arguments: { closureResult: { summary: '热宿主结构化复用' } },
                  },
                }),
              })
                .then((r) => r.text())
                .catch(() => {
                  finishHttpAborted = true;
                });
              await getCancelWaiter(sid).promise;
              await finishHttp;
              return { stopReason: 'cancelled' };
            },
            {
              initialize: () => ({
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.8' },
                agentCapabilities: {
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { close: {} },
                },
              }),
              newSession: ({ params }) => {
                const sid = `warm-sid-${++sidSeq}`;
                openedSessions.push(sid);
                expect(params.cwd).toBe(home);
                const srv = params.mcpServers[0];
                if (srv && 'type' in srv && srv.type === 'http') {
                  sessionMcpMap.set(sid, {
                    name: srv.name,
                    url: srv.url,
                    auth: srv.headers[0]!.value,
                  });
                } else {
                  sessionMcpMap.set(sid, null);
                }
                return { sessionId: sid, configOptions: modelOptions };
              },
              closeSession: ({ params }) => {
                closedSessions.push(params.sessionId);
                return {};
              },
            },
          )
            .onRequest(methods.agent.session.setConfigOption, () => ({
              configOptions: modelOptions,
            }))
            .onNotification(methods.agent.session.cancel, ({ params }) => {
              cancelledSessions.push(params.sessionId);
              getCancelWaiter(params.sessionId).resolve();
            });

          const wire = acpMemoryWire(app);
          localWires.push(wire);
          return {
            streams: wire.streams,
            async close() {
              wire.connection.close();
            },
          };
        },
        async finishProcesses() {},
        async close() {
          for (const w of localWires) w.connection.close();
        },
      };
    };

    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeWarmLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
      homeRoot: path.join(root, 'warm-profiles'),
      concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
    });

    // Turn 1: closure-tools + dynamic refreshTools rebuild across warm-sid-1 -> warm-sid-2 on the single warm host.
    const input1 = acpInput({
      executable,
      configRef: source,
      projectPath: root,
      sessionId: 'warm-conv-1',
      mode: 'closure-tools',
      tools: [tool],
    });
    const prepared1 = await adapter.prepareTurn!({
      protocol: input1.protocol,
      executable,
      configRef: source,
      modelId: input1.modelId,
    });
    leases.push(prepared1);
    const cb1: CliTurnCallbacks = {
      onAssistant: vi.fn(async (batch) => {
        adapter.refreshTools!(input1.sessionId, [{ ...tool, id: 'rebuilt_tool' }]);
        return [{ id: batch.toolCalls[0]!.id, output: 'WARM_COMMITTED_RESULT', isError: false }];
      }),
      onDelta: vi.fn(),
      onVisibleRound: vi.fn(),
      onUsage: vi.fn(),
      onModelIdentity: vi.fn(),
      onInputMediaAccess: vi.fn(async () => {}),
    };
    const retire1 = registerNativeReleaseValidation(prepared1, input1, cb1, async () => {
      input1.signal.throwIfAborted();
      await cb1.onInputMediaAccess!();
    });
    const unbind1 = bindPreparedReleaseValidation(prepared1, prepared1, input1, cb1);
    try {
      const res1 = await prepared1.run(input1, cb1);
      expect(res1.text).toBe('warm rebuilt answer');
    } finally {
      unbind1();
      retire1();
      await prepared1.close();
    }

    // Turn 2: structured outputSchema finish on warm-sid-3 reusing the exact same warm host and aborting pending finish HTTP socket on retire.
    const input2 = acpInput({
      executable,
      configRef: source,
      projectPath: root,
      sessionId: 'warm-conv-2',
      mode: 'text-only',
      tools: [],
      generation: {
        outputSchema: {
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary'],
          additionalProperties: false,
        },
      },
    });
    const prepared2 = await adapter.prepareTurn!({
      protocol: input2.protocol,
      executable,
      configRef: source,
      modelId: input2.modelId,
    });
    leases.push(prepared2);
    const cb2: CliTurnCallbacks = {
      onAssistant: vi.fn(),
      onDelta: vi.fn(),
      onVisibleRound: vi.fn(),
      onUsage: vi.fn(),
      onModelIdentity: vi.fn(),
      onInputMediaAccess: vi.fn(async () => {}),
    };
    const retire2 = registerNativeReleaseValidation(prepared2, input2, cb2, async () => {
      input2.signal.throwIfAborted();
      await cb2.onInputMediaAccess!();
    });
    const unbind2 = bindPreparedReleaseValidation(prepared2, prepared2, input2, cb2);
    try {
      const res2 = await prepared2.run(input2, cb2);
      expect(res2.text).toBe('{"summary":"热宿主结构化复用"}');
    } finally {
      unbind2();
      retire2();
      await prepared2.close();
    }

    expect(warmHomes).toHaveLength(1);
    expect(openedSessions).toEqual(['warm-sid-1', 'warm-sid-2', 'warm-sid-3']);
    // warm-sid-1 closed on tool-rebuild, warm-sid-3 closed on structured finish;
    // warm-sid-2 parked cleanly in sessionPool until host pool disposes.
    expect(closedSessions).toEqual(['warm-sid-1', 'warm-sid-3']);
    expect(cancelledSessions).toContain('warm-sid-3');
    expect(finishHttpAborted).toBe(true);
    await disposeAntigravityAcpHostPool();
    expect(closedSessions).toEqual(['warm-sid-1', 'warm-sid-3', 'warm-sid-2']);
  });

  it('rejects ACP agent executor error frames and logs sanitized last 20 lines of acp.log before deleting the temp profile dir', async () => {
    const fx = await fixture(async () => {
      const home = fx.homes[0]!;
      const logLines = Array.from(
        { length: 24 },
        (_, idx) => `2026/11/23 01:26:${String(idx + 1).padStart(2, '0')} INFO step-${idx + 1}`,
      );
      logLines.push(
        '2026/11/23 01:26:25 Authorization: Bearer ya29.SECRET_ADAPTER_TOKEN for alice@example.com',
      );
      logLines.push(
        '2026/11/23 01:26:26 ERROR building toolbox failed for mcp_novel-writing_atlas_sync_propose',
      );
      await fs.writeFile(path.join(home, 'acp.log'), `${logLines.join('\n')}\n`, 'utf8');
      return '\n⚠ agent executor error: building toolbox: tool "mcp_novel-writing_atlas_sync_propose" advertises an invalid parameter schema';
    });

    await expect(fx.run()).rejects.toThrow('cli-acp-agent-executor-error:building-toolbox');
    expect(fx.callbacks.onDelta).not.toHaveBeenCalled();

    const diagCall = isolated.loggerError.mock.calls.find(
      ([payload, msg]) =>
        msg === 'Antigravity native transport' &&
        typeof payload === 'object' &&
        payload !== null &&
        (payload as Record<string, unknown>).phase === 'acp-failure-diagnostic',
    );
    expect(diagCall).toBeDefined();
    const diag = diagCall![0] as Record<string, unknown>;
    expect(diag.errorCode).toBe('cli-acp-agent-executor-error');
    expect(diag.failureKind).toBe('acp-executor');
    expect(diag.providerKind).toBe('antigravity-cli');
    expect(diag.stage).toBe('building-toolbox');
    expect(diag.acpLogPresent).toBe(true);
    const tail = diag.acpLogTail as string[];
    expect(tail).toHaveLength(20);
    expect(tail[0]).toContain('step-7');
    expect(tail.at(-1)).toContain('ERROR building toolbox failed');
    expect(tail.join('\n')).not.toContain('SECRET_ADAPTER_TOKEN');
    expect(tail.join('\n')).not.toContain('alice@example.com');

    // Temporary closure-acp-* profile directory must have been cleaned up AFTER diagnostic capture.
    await expect(fs.stat(fx.homes[0]!)).rejects.toThrow();
  });

  it('self-heals a stale warm host with a single cold rebuild without private token copying', async () => {
    const executable = path.join(root, 'agy-warm-heal.exe');
    await fs.writeFile(executable, 'ACP_WARM_HEAL_SOURCE', { mode: 0o755 });
    const source = path.join(root, 'selected-warm-heal/.gemini');

    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);

    const warmHomes: string[] = [];
    let sidSeq = 0;
    let launchSeq = 0;
    let forceStaleLaunch = false;
    const makeHealLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
      const localWires: ReturnType<typeof acpMemoryWire>[] = [];
      let assertNative: () => Promise<void> = async () => {};
      let startedId = 0;
      return {
        executable,
        sourceDigest: 'e'.repeat(64),
        async assertCurrent(sig) {
          sig?.throwIfAborted();
          if (startedId === 1 && forceStaleLaunch) throw new Error('cli-acp-process-exited');
        },
        configure(_sig, _deadline, check) {
          assertNative = check;
        },
        async start(homeOrOpts) {
          await assertNative();
          startedId = ++launchSeq;
          const baseRoot =
            typeof homeOrOpts === 'string'
              ? homeOrOpts
              : (homeOrOpts?.rootDir ?? path.join(root, 'warm-heal-profiles'));
          const home = path.join(baseRoot, `warm-heal-${startedId}`);
          await fs.mkdir(home, { recursive: true });
          warmHomes.push(home);
          const app = acpAgent(
            async ({ params, client }) => {
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `healed:${params.sessionId}` },
                },
              });
              return { stopReason: 'end_turn' };
            },
            {
              initialize: () => ({
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
                agentCapabilities: {
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { close: {} },
                },
              }),
              newSession: () => ({
                sessionId: `heal-sid-${++sidSeq}`,
                configOptions: modelOptions,
              }),
              closeSession: () => ({}),
            },
          ).onRequest(methods.agent.session.setConfigOption, () => ({
            configOptions: modelOptions,
          }));
          const wire = acpMemoryWire(app);
          localWires.push(wire);
          return {
            streams: wire.streams,
            workspace: {
              runId: `warm-heal-${startedId}`,
              rootDir: baseRoot,
              runDir: home,
              geminiDir: path.join(home, 'gemini'),
              cwdDir: home,
              logFile: path.join(home, 'acp.log'),
              markerFile: path.join(home, '.closure-agy-ephemeral'),
              async cleanup() {
                await fs.rm(home, { recursive: true, force: true });
              },
            },
            async close() {
              wire.connection.close();
              await fs.rm(home, { recursive: true, force: true });
            },
          };
        },
        async finishProcesses() {},
        async close() {
          for (const w of localWires) w.connection.close();
        },
      };
    };

    const realPool = createAntigravityAcpHostPool({
      prepareLaunch: makeHealLaunch,
      routerOptions: { softCancelDrainMs: 100, sessionCloseTimeoutMs: 200 },
    });
    const acquireSpy = vi.spyOn(realPool, 'acquire');

    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeHealLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
      homeRoot: path.join(root, 'warm-heal-profiles'),
      hostPool: realPool,
      concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
    });

    const runOne = async (sessionId: string) => {
      const turnInput = acpInput({
        executable,
        configRef: source,
        projectPath: root,
        sessionId,
        mode: 'text-only',
        tools: [],
      });
      const prepared = await adapter.prepareTurn!({
        protocol: turnInput.protocol,
        executable,
        configRef: source,
        modelId: turnInput.modelId,
      });
      leases.push(prepared);
      const cb: CliTurnCallbacks = {
        onAssistant: vi.fn(),
        onDelta: vi.fn(),
        onVisibleRound: vi.fn(),
        onUsage: vi.fn(),
        onModelIdentity: vi.fn(),
        onInputMediaAccess: vi.fn(async () => {}),
      };
      const retire = registerNativeReleaseValidation(prepared, turnInput, cb, async () => {
        turnInput.signal.throwIfAborted();
        await cb.onInputMediaAccess!();
      });
      const unbind = bindPreparedReleaseValidation(prepared, prepared, turnInput, cb);
      try {
        return await prepared.run(turnInput, cb);
      } finally {
        unbind();
        retire();
        await prepared.close();
      }
    };

    const res1 = await runOne('heal-conv-1');
    expect(res1.text).toBe('healed:heal-sid-1');
    expect(warmHomes).toHaveLength(1);
    expect(acquireSpy).toHaveBeenCalledTimes(1);

    // Simulate exited/stale first warm host -> hostPool evicts old warmHome and transparently rebuilds once.
    const oldWarmHome = warmHomes[0]!;
    forceStaleLaunch = true;

    const res2 = await runOne('heal-conv-2');
    expect(res2.text).toBe('healed:heal-sid-2');
    expect(warmHomes).toHaveLength(2);
    await expect(fs.stat(oldWarmHome)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('implements two-stage modelVision gating in qualifyTurn/prepareTurn with per-binary negative cache while keeping static capabilities unverified', async () => {
    const fxVerified = await fixture(async () => 'ok', true);
    expect(fxVerified.adapter.capabilities.vision).toBe(false);
    expect(fxVerified.adapter.capabilities.nativeImageInput).toBe('unverified');

    const baseInput = {
      protocol: 'antigravity-cli' as const,
      executable: fxVerified.executable,
      configRef: fxVerified.source,
      modelId: 'synthetic-model',
    };

    // 1. modelVision omitted -> unverified
    const omittedQ = await fxVerified.adapter.qualifyTurn!(baseInput);
    expect(omittedQ).toMatchObject({ vision: false, nativeImageInput: 'unverified' });

    // 2. modelVision: false -> unsupported
    const falseQ = await fxVerified.adapter.qualifyTurn!({ ...baseInput, modelVision: false });
    expect(falseQ).toMatchObject({ vision: false, nativeImageInput: 'unsupported' });

    // 3. modelVision: true + toolIsolation: 'verified' -> supported (both qualifyTurn and prepareTurn)
    const trueQ = await fxVerified.adapter.qualifyTurn!({ ...baseInput, modelVision: true });
    expect(trueQ).toMatchObject({ vision: true, nativeImageInput: 'supported' });
    const preparedSupported = await fxVerified.adapter.prepareTurn!({
      ...baseInput,
      modelVision: true,
    });
    leases.push(preparedSupported);
    expect(preparedSupported.qualification).toMatchObject({
      vision: true,
      nativeImageInput: 'supported',
    });

    // 4. Runtime negative cache marks this binaryKey unsupported -> subsequent qualifyTurn & prepareTurn return unsupported
    const canonicalExec = await fs.realpath(fxVerified.executable);
    const execStat = await fs.lstat(canonicalExec, { bigint: true });
    const statIdentity = `${execStat.size.toString(16)}-${execStat.mtimeNs.toString(16)}`;
    markImageCapabilityUnsupported(computeAcpBinaryKey(canonicalExec, statIdentity));
    const cachedUnsupportedQ = await fxVerified.adapter.qualifyTurn!({
      ...baseInput,
      modelVision: true,
    });
    expect(cachedUnsupportedQ).toMatchObject({ vision: false, nativeImageInput: 'unsupported' });
    const preparedUnsupported = await fxVerified.adapter.prepareTurn!({
      ...baseInput,
      modelVision: true,
    });
    leases.push(preparedUnsupported);
    expect(preparedUnsupported.qualification).toMatchObject({
      vision: false,
      nativeImageInput: 'unsupported',
    });

    // 5. toolIsolation: 'unverified' never reports supported even when modelVision: true
    const fxUnverified = await fixture(async () => 'ok', false);
    const unverifiedQ = await fxUnverified.adapter.qualifyTurn!({
      protocol: 'antigravity-cli',
      executable: fxUnverified.executable,
      configRef: fxUnverified.source,
      modelId: 'synthetic-model',
      modelVision: true,
    });
    expect(unverifiedQ).toMatchObject({
      vision: false,
      nativeImageInput: 'unverified',
      toolIsolation: 'unverified',
    });
  });

  it('treats deadlineMs and maxVisibleRounds as purely observational without aborting valid turns (Spec §1/§31)', async () => {
    const fx = await fixture(async ({ record }) => {
      const reply = await record.nativeDispatch!('obs-1', tool.id, {});
      expect(reply).toMatchObject({ ok: true, output: 'EXACT_COMMITTED_RESULT' });
      return 'completed past observational budget';
    });

    const expiredBudgetInput = {
      ...fx.input,
      budget: {
        mode: 'cli-observed' as const,
        deadlineMs: Date.now() - 60_000,
        maxVisibleRounds: 1,
        reservationTokens: 1000,
      },
    };
    const result = await fx.run(expiredBudgetInput, fx.callbacks);
    expect(result).toMatchObject({
      text: 'completed past observational budget',
      usageComplete: false,
    });
    expect(fx.callbacks.onAssistant).toHaveBeenCalledTimes(1);
    expect(fx.callbacks.onVisibleRound).toHaveBeenCalledTimes(2);
  });

  it('reuses a warm ACP session across turns for the same conversationId (ignoring per-turn sessionId) and evicts on prefix/config mismatch', async () => {
    const executable = path.join(root, 'agy-1-5-14-reuse.exe');
    await fs.writeFile(executable, 'ACP_WARM_REUSE_SOURCE', { mode: 0o755 });
    const source = path.join(root, 'selected-reuse/.gemini');
    await fs.mkdir(path.join(source, 'antigravity-cli'), { recursive: true });
    await fs.writeFile(path.join(source, 'oauth_creds.json'), 'SYNTHETIC_AUTH');
    await fs.writeFile(
      path.join(source, 'antigravity-cli/antigravity-oauth-token'),
      JSON.stringify({
        auth_method: 'consumer',
        token: {
          access_token: 'SYNTHETIC_REUSE_ACCESS',
          token_type: 'Bearer',
          refresh_token: 'SYNTHETIC_REUSE_GRANT',
          expiry: '2099-01-01T00:00:00Z',
        },
      }),
    );
    await fs.writeFile(path.join(source, 'antigravity-cli/settings.json'), '{}');

    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);

    const openedSessions: string[] = [];
    const closedSessions: string[] = [];
    const receivedPrompts: Array<{ sessionId: string; promptText: string }> = [];
    let sidSeq = 0;

    const makeReuseLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
      const localWires: ReturnType<typeof acpMemoryWire>[] = [];
      let assertNative: () => Promise<void> = async () => {};
      return {
        executable,
        sourceDigest: 'f'.repeat(64),
        async assertCurrent(sig) {
          sig?.throwIfAborted();
        },
        configure(_sig, _deadline, check) {
          assertNative = check;
        },
        async start() {
          await assertNative();
          const app = acpAgent(
            async ({ params, client }) => {
              const promptText = params.prompt
                .map((b) => (b.type === 'text' ? b.text : `[${b.type}]`))
                .join('\n');
              receivedPrompts.push({ sessionId: params.sessionId, promptText });
              const replyText = `reply-${receivedPrompts.length}`;
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: replyText },
                },
              });
              return { stopReason: 'end_turn' };
            },
            {
              initialize: () => ({
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
                agentCapabilities: {
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { close: {} },
                },
              }),
              newSession: () => {
                const sid = `reuse-sid-${++sidSeq}`;
                openedSessions.push(sid);
                return { sessionId: sid, configOptions: modelOptions };
              },
              closeSession: ({ params }) => {
                closedSessions.push(params.sessionId);
                return {};
              },
            },
          ).onRequest(methods.agent.session.setConfigOption, () => ({
            configOptions: modelOptions,
          }));
          const wire = acpMemoryWire(app);
          localWires.push(wire);
          return {
            streams: wire.streams,
            async close() {
              wire.connection.close();
            },
          };
        },
        async finishProcesses() {},
        async close() {
          for (const w of localWires) w.connection.close();
        },
      };
    };

    const hostPool = createAntigravityAcpHostPool({
      prepareLaunch: makeReuseLaunch,
      routerOptions: { softCancelDrainMs: 100, sessionCloseTimeoutMs: 200 },
    });
    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeReuseLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
      homeRoot: path.join(root, 'reuse-profiles'),
      hostPool,
      concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
    });

    const runTurn = async (
      turnSessionId: string,
      messages: CliTurnInput['messages'],
      opts: {
        system?: string;
        entryId?: string;
        maxRounds?: number;
      } = {},
    ) => {
      const turnInput = acpInput({
        executable,
        configRef: source,
        projectPath: root,
        sessionId: turnSessionId,
        mode: 'text-only',
        tools: [],
        system: opts.system ?? 'Reuse system.',
        maxRounds: opts.maxRounds ?? 50,
        messages,
        nativeReference: {
          conversationId: 'stable-conv-reuse',
          originalRequestId: `req-${turnSessionId}`,
          taskId: `task-${turnSessionId}`,
          attemptId: `att-${turnSessionId}`,
          ...(opts.entryId !== undefined ? { entryId: opts.entryId } : {}),
        },
      });
      const prepared = await adapter.prepareTurn!({
        protocol: turnInput.protocol,
        executable,
        configRef: source,
        modelId: turnInput.modelId,
      });
      leases.push(prepared);
      const cb: CliTurnCallbacks = {
        onAssistant: vi.fn(),
        onDelta: vi.fn(),
        onVisibleRound: vi.fn(),
        onUsage: vi.fn(),
        onModelIdentity: vi.fn(),
        onInputMediaAccess: vi.fn(async () => {}),
      };
      const retire = registerNativeReleaseValidation(prepared, turnInput, cb, async () => {
        turnInput.signal.throwIfAborted();
        await cb.onInputMediaAccess!();
      });
      const unbind = bindPreparedReleaseValidation(prepared, prepared, turnInput, cb);
      try {
        return await prepared.run(turnInput, cb);
      } finally {
        unbind();
        retire();
        await prepared.close();
      }
    };

    // Turn 1 (real PiDurable cutoff entryId='2'): opens reuse-sid-1 and parks it upon clean end_turn.
    const r1 = await runTurn('ephemeral-uuid-1', [{ role: 'user', content: 'Turn one hello' }], {
      entryId: '2',
    });
    expect(r1.text).toBe('reply-1');
    expect(openedSessions).toEqual(['reuse-sid-1']);
    expect(closedSessions).toEqual([]);

    // Turn 2 (increasing entryId='5', different per-turn sessionId, same conversationId + exact prefix):
    // reuses reuse-sid-1 with incremental suffix!
    const r2 = await runTurn(
      'ephemeral-uuid-2',
      [
        { role: 'user', content: 'Turn one hello' },
        { role: 'assistant', content: 'reply-1' },
        { role: 'user', content: 'Turn two followup' },
      ],
      { entryId: '5' },
    );
    expect(r2.text).toBe('reply-2');
    expect(openedSessions).toEqual(['reuse-sid-1']);
    expect(closedSessions).toEqual([]);
    expect(receivedPrompts[1]!.sessionId).toBe('reuse-sid-1');
    expect(receivedPrompts[1]!.promptText).toContain('Turn two followup');
    expect(receivedPrompts[1]!.promptText).not.toContain('Turn one hello');

    // Turn 3 (increasing entryId='9' with edited prefix): evicts reuse-sid-1 (closes it) and opens fresh reuse-sid-2 with full history.
    const r3 = await runTurn(
      'ephemeral-uuid-3',
      [
        { role: 'user', content: 'Turn one EDITED' },
        { role: 'assistant', content: 'reply-1' },
        { role: 'user', content: 'Turn three after edit' },
      ],
      { entryId: '9' },
    );
    expect(r3.text).toBe('reply-3');
    expect(openedSessions).toEqual(['reuse-sid-1', 'reuse-sid-2']);
    expect(closedSessions).toEqual(['reuse-sid-1']);
    expect(receivedPrompts[2]!.sessionId).toBe('reuse-sid-2');
    expect(receivedPrompts[2]!.promptText).toContain('Turn one EDITED');
    expect(receivedPrompts[2]!.promptText).toContain('Turn three after edit');

    // Turn 4: compaction-summary turn (real PiDurable compaction.js omits entryId, inherits maxRounds: 50,
    // uses SUMMARIZATION_SYSTEM_PROMPT) -> MUST bypass reuse, evict reuse-sid-2, and NOT park reuse-sid-3!
    const r4 = await runTurn(
      'ephemeral-uuid-compact',
      [{ role: 'user', content: 'Summarize the conversation above.' }],
      {
        system:
          'You are a context summarization assistant. Your task is to read a conversation and produce a structured summary.',
        maxRounds: 50,
      },
    );
    expect(r4.text).toBe('reply-4');
    expect(openedSessions).toEqual(['reuse-sid-1', 'reuse-sid-2', 'reuse-sid-3']);
    expect(closedSessions).toEqual(['reuse-sid-1', 'reuse-sid-2', 'reuse-sid-3']);
  });

  it('parks warm ACP session on present_result terminal tool so Turn 2 hits continuation reuse, and keeps warm session alive across safe skill() tool shrink while enforcing allowedTools', async () => {
    const executable = path.join(root, 'agy-warm-phase1.exe');
    await fs.writeFile(executable, 'ACP_WARM_PHASE1_SOURCE', { mode: 0o755 });
    const source = path.join(root, 'selected-warm-phase1/.gemini');

    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);

    const mkTool = (id: string) => ({
      id,
      description: `Tool ${id}`,
      parametersJson: { type: 'object', properties: { q: { type: 'string' } } },
    });
    const fullTools = [
      mkTool('present_result'),
      mkTool('skill'),
      mkTool('workbench_write_draft'),
      mkTool('set_participation_gear'),
      mkTool('assess_visual_opportunities'),
      mkTool('delete_impact_preview'),
    ];
    // Safe non-security shrink (skill() hides 2 non-core tools in same execution mode)
    const shrunkTools = [
      mkTool('present_result'),
      mkTool('skill'),
      mkTool('workbench_write_draft'),
      mkTool('set_participation_gear'),
    ];

    const openedSessions: string[] = [];
    const closedSessions: string[] = [];
    const receivedPrompts: Array<{ sessionId: string; text: string }> = [];
    const records: BridgeSessionRecord[] = [];
    let sidSeq = 0;
    let promptSeq = 0;
    let hiddenToolRejected = false;

    const makeLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
      const localWires: ReturnType<typeof acpMemoryWire>[] = [];
      return {
        executable,
        sourceDigest: 'f'.repeat(64),
        async assertCurrent(sig) {
          sig?.throwIfAborted();
        },
        configure() {},
        async start(homeOrOpts) {
          const baseRoot =
            typeof homeOrOpts === 'string'
              ? homeOrOpts
              : (homeOrOpts?.rootDir ?? path.join(root, 'warm-p1-profiles'));
          const home = path.join(baseRoot, 'warm-p1-host');
          await fs.mkdir(home, { recursive: true });
          const app = acpAgent(
            async ({ params, client }) => {
              const pIdx = ++promptSeq;
              const promptText = params.prompt
                .map((b) => (b.type === 'text' ? b.text : ''))
                .join('');
              receivedPrompts.push({ sessionId: params.sessionId, text: promptText });
              const rec = records.at(-1)!;
              if (pIdx === 1) {
                // Turn 1: call present_result (terminal tool), receive short ack, end_turn cleanly!
                const ack = await rec.nativeDispatch!('call-present-1', 'present_result', {
                  q: 'delivered',
                });
                expect(ack).toEqual({ ok: true, output: ACP_TERMINAL_TOOL_ACK_TEXT });
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'SUPPRESSED_TRAILING_TEXT' },
                  },
                });
                return { stopReason: 'end_turn' };
              }
              if (pIdx === 2) {
                // Turn 2 (warm continuation!): invoke skill() which triggers safe shrink via refreshTools,
                // then finish cleanly on the SAME warm session without any rebuild!
                const skillReply = await rec.nativeDispatch!('call-skill-2', 'skill', {
                  q: 'character-naming',
                });
                expect(skillReply).toMatchObject({ ok: true });
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'TURN_2_CONTINUATION_DONE' },
                  },
                });
                return { stopReason: 'end_turn' };
              }
              if (pIdx === 3) {
                // Turn 3 (still warm continuation with shrunkTools!): calling a tool hidden by shrink MUST fail closed!
                try {
                  await rec.nativeDispatch!('call-hidden-3', 'assess_visual_opportunities', {
                    q: 'forbidden',
                  });
                } catch (err) {
                  hiddenToolRejected =
                    err instanceof Error && err.message === 'cli-native-tool-outside-grant';
                  throw err;
                }
                return { stopReason: 'end_turn' };
              }
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'TURN_4_REBUILT_DONE' },
                },
              });
              return { stopReason: 'end_turn' };
            },
            {
              initialize: () => ({
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
                agentCapabilities: {
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { close: {} },
                },
              }),
              newSession: () => {
                const sid = `p1-sid-${++sidSeq}`;
                openedSessions.push(sid);
                return { sessionId: sid, configOptions: modelOptions };
              },
              closeSession: ({ params }) => {
                closedSessions.push(params.sessionId);
                return {};
              },
            },
          ).onRequest(methods.agent.session.setConfigOption, () => ({
            configOptions: modelOptions,
          }));
          const wire = acpMemoryWire(app);
          localWires.push(wire);
          return {
            streams: wire.streams,
            workspace: {
              runId: 'warm-p1-host',
              rootDir: baseRoot,
              runDir: home,
              geminiDir: path.join(home, 'gemini'),
              cwdDir: home,
              logFile: path.join(home, 'acp.log'),
              markerFile: path.join(home, '.closure-agy-ephemeral'),
              async cleanup() {
                await fs.rm(home, { recursive: true, force: true });
              },
            },
            async close() {
              wire.connection.close();
              await fs.rm(home, { recursive: true, force: true });
            },
          };
        },
        async finishProcesses() {},
        async close() {
          for (const w of localWires) w.connection.close();
        },
      };
    };

    const hostPool = createAntigravityAcpHostPool({
      prepareLaunch: makeLaunch,
      routerOptions: { softCancelDrainMs: 100, sessionCloseTimeoutMs: 200 },
    });
    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
      homeRoot: path.join(root, 'warm-p1-profiles'),
      hostPool,
      concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
      observeBridge: (rec) => records.push(rec),
    });
    const parkController = (
      adapter as typeof adapter & {
        [ACP_GRACEFUL_TERMINAL_PARK_SYMBOL]?: AcpGracefulTerminalParkController;
      }
    )[ACP_GRACEFUL_TERMINAL_PARK_SYMBOL]!;
    expect(parkController).toBeDefined();

    const runPrepared = async (
      turnSessionId: string,
      messages: CliTurnInput['messages'],
      tools: CliTurnInput['tools'],
      onAssistant: CliTurnCallbacks['onAssistant'],
      entryId: string,
    ) => {
      const turnInput = acpInput({
        executable,
        configRef: source,
        projectPath: root,
        sessionId: turnSessionId,
        mode: 'closure-tools',
        tools,
        messages,
        nativeReference: {
          conversationId: 'conv-p1-hot',
          originalRequestId: `orig-${turnSessionId}`,
          taskId: `task-${turnSessionId}`,
          attemptId: `att-${turnSessionId}`,
          entryId,
        },
      });
      const prepared = await adapter.prepareTurn!({
        protocol: turnInput.protocol,
        executable,
        configRef: source,
        modelId: turnInput.modelId,
      });
      leases.push(prepared);
      const cb: CliTurnCallbacks = {
        onAssistant,
        onDelta: vi.fn(),
        onVisibleRound: vi.fn(),
        onUsage: vi.fn(),
        onModelIdentity: vi.fn(),
        onInputMediaAccess: vi.fn(async () => {}),
      };
      const retire = registerNativeReleaseValidation(prepared, turnInput, cb, async () => {
        turnInput.signal.throwIfAborted();
        await cb.onInputMediaAccess!();
      });
      const unbind = bindPreparedReleaseValidation(prepared, prepared, turnInput, cb);
      try {
        return { result: await prepared.run(turnInput, cb), cb };
      } finally {
        unbind();
        retire();
        await prepared.close();
      }
    };

    // Turn 1: present_result triggers graceful terminal park -> warm session parked in sessionPool!
    let presentCallId = '';
    const t1 = await runPrepared(
      'turn-1-present',
      [{ role: 'user', content: '请定稿并交付' }],
      fullTools,
      async (batch) => {
        presentCallId = batch.toolCalls[0]!.id;
        expect(parkController.armTerminalPark('turn-1-present').armed).toBe(true);
        return [{ id: presentCallId, output: '{"status":"presented"}', isError: false }];
      },
      '2',
    );
    expect(t1.result.text).toBe('');
    expect(t1.cb.onDelta).not.toHaveBeenCalledWith('text', 'SUPPRESSED_TRAILING_TEXT');
    expect(openedSessions).toEqual(['p1-sid-1']);
    expect(closedSessions).toEqual([]);

    // Turn 2: follows Turn 1's [user, assistant(present_result), tool(presented)] with NO trailing assistant!
    // MUST hit warm session p1-sid-1 in continuation mode! And mid-turn refreshTools(shrunkTools) must NOT rebuild!
    let skillCallId = '';
    const t2 = await runPrepared(
      'turn-2-after-present',
      [
        { role: 'user', content: '请定稿并交付' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: presentCallId,
              name: 'present_result',
              arguments: JSON.stringify({ q: 'delivered' }),
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: presentCallId,
          content: '{"status":"presented"}',
          isError: false,
        },
        { role: 'user', content: '太好了，接着给主角起名' },
      ],
      fullTools,
      async (batch) => {
        skillCallId = batch.toolCalls[0]!.id;
        await adapter.refreshTools!('turn-2-after-present', shrunkTools);
        return [{ id: skillCallId, output: '{"skill":"loaded"}', isError: false }];
      },
      '5',
    );
    expect(t2.result.text).toBe('TURN_2_CONTINUATION_DONE');
    // Still ONLY 1 ACP session opened across Turn 1 (present_result) + Turn 2 (continuation + skill() shrink)!
    expect(openedSessions).toEqual(['p1-sid-1']);
    expect(closedSessions).toEqual([]);
    expect(receivedPrompts[1]!.sessionId).toBe('p1-sid-1');
    expect(receivedPrompts[1]!.text).toContain('Closure continuation messages (JSON):');
    expect(receivedPrompts[1]!.text).toContain('太好了，接着给主角起名');
    expect(receivedPrompts[1]!.text).not.toContain('请定稿并交付');

    // Turn 3: warm session reuses p1-sid-1 with shrunkTools, and execution layer strictly blocks the hidden tool!
    await expect(
      runPrepared(
        'turn-3-hidden-tool-blocked',
        [
          { role: 'user', content: '请定稿并交付' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: presentCallId,
                name: 'present_result',
                arguments: JSON.stringify({ q: 'delivered' }),
              },
            ],
          },
          {
            role: 'tool',
            toolCallId: presentCallId,
            content: '{"status":"presented"}',
            isError: false,
          },
          { role: 'user', content: '太好了，接着给主角起名' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: skillCallId,
                name: 'skill',
                arguments: JSON.stringify({ q: 'character-naming' }),
              },
            ],
          },
          {
            role: 'tool',
            toolCallId: skillCallId,
            content: '{"skill":"loaded"}',
            isError: false,
          },
          { role: 'assistant', content: 'TURN_2_CONTINUATION_DONE' },
          { role: 'user', content: '尝试违规调用已隐藏工具' },
        ],
        shrunkTools,
        vi.fn(),
        '7',
      ),
    ).rejects.toThrow('cli-native-tool-outside-grant');
    expect(hiddenToolRejected).toBe(true);
    expect(openedSessions).toEqual(['p1-sid-1']);
    expect(closedSessions).toEqual(['p1-sid-1']);

    // Turn 4: fresh turn opens p1-sid-2 cleanly after Turn 3's fail-closed eviction.
    const t4 = await runPrepared(
      'turn-4-readonly',
      [{ role: 'user', content: '切到只读模式' }],
      [mkTool('present_result')],
      vi.fn(),
      '9',
    );
    expect(t4.result.text).toBe('TURN_4_REBUILT_DONE');
    expect(openedSessions).toEqual(['p1-sid-1', 'p1-sid-2']);
    await hostPool.disposeAll();
  });

  it('NativeExternalTurn.refreshTools updates currentTools so post-compaction successor never inherits stale tools', async () => {
    const initialTools = [
      {
        id: 'recall_story',
        description: 'Recall',
        parametersJson: { type: 'object', properties: {} },
      },
      {
        id: 'assess_visual_opportunities',
        description: 'Visual',
        parametersJson: { type: 'object', properties: {} },
      },
    ];
    const refreshedTools = [
      {
        id: 'recall_story',
        description: 'Recall',
        parametersJson: { type: 'object', properties: {} },
      },
    ];
    const fakeAdapter = {
      protocol: 'antigravity-cli' as const,
      capabilities: {
        text: true,
        closureTools: true,
        streaming: true,
        structuredOutput: true,
        vision: false,
        toolIsolation: 'verified' as const,
        dynamicTools: 'rebuild' as const,
        roundLimit: 'host-tool-boundary' as const,
        usage: 'turn' as const,
        exactResume: true,
      },
      discover: vi.fn(),
      runTurn: vi.fn(),
      refreshTools: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    };
    const turn = new NativeExternalTurn(fakeAdapter, {
      protocol: 'antigravity-cli',
      executable: 'agy',
      keyId: 'k1',
      modelId: 'gemini-4-neon-high',
      mode: 'closure-tools',
      projectPath: root,
      sessionId: 'sess-sync',
      requestId: 'req-sync',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      maxRounds: 5,
      tools: initialTools,
      signal: new AbortController().signal,
      budget: {
        mode: 'cli-observed',
        deadlineMs: Date.now() + 60_000,
        maxVisibleRounds: 5,
        reservationTokens: 1_000,
      },
    });
    expect(turn.protocol).toBe('antigravity-cli');
    await turn.refreshTools(refreshedTools);
    // Verify internal currentTools snapshot updated and decoupled from caller mutation
    refreshedTools.push({
      id: 'mutated',
      description: 'X',
      parametersJson: { type: 'object', properties: {} },
    });
    const internalTools = (turn as unknown as { currentTools: typeof initialTools }).currentTools;
    expect(internalTools.map((t) => t.id)).toEqual(['recall_story']);
    await turn.close();
  });

  it('parks warm session over real NativeExternalTurn + real loopback HTTP MCP tools/call on present_result, reuses on Turn 2, and rejects post-terminal rogue HTTP tools/call or isError terminal receipts', async () => {
    const executable = path.join(root, 'fake-agy-http-park.exe');
    await fs.writeFile(executable, 'ACP_HTTP_PARK_SOURCE', { mode: 0o755 });
    const source = path.join(root, 'selected-http-park/.gemini');
    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);
    const mkTool = (id: string) => ({
      id,
      description: `Tool ${id}`,
      parametersJson: { type: 'object', properties: { q: { type: 'string' } } },
    });
    const tools = [mkTool('present_result'), mkTool('skill')];
    const openedSessions: string[] = [];
    const closedSessions: string[] = [];
    const sessionMcpMap = new Map<string, { url: string; auth: string }>();
    const receivedPrompts: Array<{ sessionId: string; text: string }> = [];
    let sidSeq = 0;
    let promptSeq = 0;
    let turn1HttpStatus = 0;
    let turn1HttpBody = '';
    let turn3RogueRejected = false;
    let turn4ErrorAckReceived = false;

    const callHttpMcp = (
      mcp: { url: string; auth: string },
      id: number,
      name: string,
      args: Record<string, unknown>,
    ) =>
      fetch(mcp.url, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2025-11-25',
          Authorization: mcp.auth,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });

    const makeLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
      const localWires: ReturnType<typeof acpMemoryWire>[] = [];
      return {
        executable,
        sourceDigest: 'e'.repeat(64),
        async assertCurrent(sig) {
          sig?.throwIfAborted();
        },
        configure() {},
        async start(homeOrOpts) {
          const baseRoot =
            typeof homeOrOpts === 'string'
              ? homeOrOpts
              : (homeOrOpts?.rootDir ?? path.join(root, 'warm-http-park-profiles'));
          const home = path.join(baseRoot, 'warm-http-park-host');
          await fs.mkdir(home, { recursive: true });
          const app = acpAgent(
            async ({ params, client }) => {
              const pIdx = ++promptSeq;
              const promptText = params.prompt
                .map((b) => (b.type === 'text' ? b.text : ''))
                .join('');
              receivedPrompts.push({ sessionId: params.sessionId, text: promptText });
              const mcp = sessionMcpMap.get(params.sessionId)!;
              if (pIdx === 1) {
                const resp = await callHttpMcp(mcp, 1, 'present_result', { q: 'delivered' });
                turn1HttpStatus = resp.status;
                turn1HttpBody = await resp.text();
                return { stopReason: 'end_turn' };
              }
              if (pIdx === 2) {
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'TURN_2_REAL_HTTP_PARK_REUSED' },
                  },
                });
                return { stopReason: 'end_turn' };
              }
              if (pIdx === 3) {
                const firstResp = await callHttpMcp(mcp, 2, 'present_result', {
                  q: 'delivered-3',
                });
                expect(firstResp.status).toBe(200);
                expect(await firstResp.text()).toContain(ACP_TERMINAL_TOOL_ACK_TEXT);
                // Rogue post-terminal HTTP MCP call MUST be rejected fail-closed!
                try {
                  const rogueResp = await callHttpMcp(mcp, 3, 'skill', { q: 'illegal-after-park' });
                  turn3RogueRejected = !rogueResp.ok;
                } catch {
                  turn3RogueRejected = true;
                }
                return { stopReason: 'end_turn' };
              }
              // pIdx === 4: terminal tool committed with isError=true -> must NOT receive fake park ack!
              try {
                const errResp = await callHttpMcp(mcp, 4, 'present_result', { q: 'broken' });
                const body = await errResp.text();
                turn4ErrorAckReceived = errResp.ok && body.includes(ACP_TERMINAL_TOOL_ACK_TEXT);
              } catch {
                turn4ErrorAckReceived = false;
              }
              return { stopReason: 'cancelled' };
            },
            {
              initialize: () => ({
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
                agentCapabilities: {
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { close: {} },
                },
              }),
              newSession: ({ params }) => {
                const sid = `http-park-sid-${++sidSeq}`;
                openedSessions.push(sid);
                const srv = params.mcpServers[0];
                if (srv && 'type' in srv && srv.type === 'http') {
                  sessionMcpMap.set(sid, { url: srv.url, auth: srv.headers[0]!.value });
                }
                return { sessionId: sid, configOptions: modelOptions };
              },
              closeSession: ({ params }) => {
                closedSessions.push(params.sessionId);
                return {};
              },
            },
          ).onRequest(methods.agent.session.setConfigOption, () => ({
            configOptions: modelOptions,
          }));
          const wire = acpMemoryWire(app);
          localWires.push(wire);
          return {
            streams: wire.streams,
            workspace: {
              runId: 'warm-http-park-host',
              rootDir: baseRoot,
              runDir: home,
              geminiDir: path.join(home, 'gemini'),
              cwdDir: home,
              logFile: path.join(home, 'acp.log'),
              markerFile: path.join(home, '.closure-agy-ephemeral'),
              async cleanup() {
                await fs.rm(home, { recursive: true, force: true });
              },
            },
            async close() {
              wire.connection.close();
              await fs.rm(home, { recursive: true, force: true });
            },
          };
        },
        async finishProcesses() {},
        async close() {
          for (const w of localWires) w.connection.close();
        },
      };
    };

    const hostPool = createAntigravityAcpHostPool({
      prepareLaunch: makeLaunch,
      routerOptions: { softCancelDrainMs: 100, sessionCloseTimeoutMs: 200 },
    });
    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
      homeRoot: path.join(root, 'warm-http-park-profiles'),
      hostPool,
      concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
      terminalParkTimeoutMs: 1_500,
    });

    const piModel = {
      id: 'synthetic-model',
      name: 'Synthetic',
      api: 'openai-completions',
      provider: 'antigravity-cli',
      baseUrl: 'http://127.0.0.1',
      reasoning: true,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4_096,
    } as unknown as AnyModel;

    let attemptSeq = 0;
    const services = {
      beginModelAttemptQueued: vi.fn(async () => ({
        attemptId: `att-${++attemptSeq}`,
        admittedAt: Date.now(),
      })),
      markAttemptDispatchingQueued: vi.fn(async () => {}),
      markExternalNativeCompletedQueued: vi.fn(async () => {}),
      settleModelAttemptQueued: vi.fn(async () => {}),
      readAttempt: vi.fn(async () => undefined),
      updateExternalUsageQueued: vi.fn(async () => {}),
      updateExternalModelIdentityQueued: vi.fn(async () => {}),
      assertModelPreparationCurrent: vi.fn(async () => {}),
      assertExternalContinuation: vi.fn(async () => {}),
      nativePreparationFlags: vi.fn(async () => ({
        allowInputMedia: false,
        hardLimits: undefined,
      })),
      nativeModelBudgetReceipt: vi.fn(async () => ({
        attemptId: `att-${attemptSeq}`,
        budgetReserved: 0,
      })),
      clearUnknownPresent: vi.fn(),
      retireExternalFallbackQueued: vi.fn(async () => {}),
    } as unknown as PiGatewayServices;

    const runNativeTurn = async (opts: {
      readonly turnId: string;
      readonly messages: readonly Message[];
      readonly entryId: string;
      readonly terminalIsError?: boolean;
    }) => {
      const rawPrepared = await adapter.prepareTurn!({
        protocol: 'antigravity-cli',
        executable,
        configRef: source,
        modelId: 'synthetic-model',
      });
      const prepared: CliPreparedTurn = {
        ...rawPrepared,
        async run(runIn, runCb) {
          const release = bindPreparedReleaseValidation(rawPrepared, prepared, runIn, runCb);
          try {
            return await rawPrepared.run(runIn, runCb);
          } finally {
            release();
          }
        },
      };
      leases.push(rawPrepared);
      let committedToolResult: ToolResultMessage | undefined;
      const turn = new NativeExternalTurn(
        adapter,
        {
          protocol: 'antigravity-cli',
          executable,
          configRef: source,
          keyId: 'k1',
          modelId: 'synthetic-model',
          mode: 'closure-tools',
          projectPath: root,
          sessionId: opts.turnId,
          requestId: `req-${opts.turnId}`,
          system: 'System prompt',
          messages: [],
          maxRounds: 5,
          tools,
          signal: new AbortController().signal,
          budget: {
            mode: 'cli-observed',
            deadlineMs: Date.now() + 60_000,
            maxVisibleRounds: 5,
            reservationTokens: 1_000,
          },
        },
        nativeReleaseConsent(() => undefined),
        undefined,
        adapter.capabilities,
        undefined,
        undefined,
        undefined,
        prepared,
        undefined,
        undefined,
        {
          isCurrentOwner: () => true,
          assertSource: async () => {},
          assertHttpSuccessor: async () => {},
          assertToolSource: async () => {},
          readToolResults: async () =>
            committedToolResult
              ? [
                  {
                    fact: {
                      toolTaskId: `tool-task-${opts.turnId}`,
                      assistantEntryId: opts.entryId,
                      generationTaskId: `task-${opts.turnId}`,
                    },
                    message: committedToolResult,
                  },
                ]
              : [],
        },
      );
      const carrier: Parameters<NativeExternalTurn['stream']>[3] = {
        conversationId: 'conv-real-http-park',
        task: `task-${opts.turnId}`,
        attempt: 1,
        phase: 'generation',
        cutoff: opts.entryId,
        model: { provider: 'antigravity-cli', modelId: 'synthetic-model' },
      };
      const stream = turn.stream(piModel, opts.messages, undefined, carrier, services);
      let assistantMsg: AssistantMessage | undefined;
      for await (const event of stream) {
        if (event.type === 'error') {
          throw new Error(`stream error (${event.reason}): ${event.error.errorMessage}`);
        }
        if (event.type === 'done') assistantMsg = event.message;
      }
      const toolCall = assistantMsg?.content.find((p) => p.type === 'toolCall');
      if (toolCall && toolCall.type === 'toolCall') {
        const isError = opts.terminalIsError === true;
        committedToolResult = {
          role: 'toolResult',
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          content: [{ type: 'text', text: isError ? '{"error":"rejected"}' : '{"status":"ok"}' }],
          isError,
          timestamp: Date.now(),
        };
        const toolSpec = tools.find((t) => t.id === toolCall.name)!;
        await turn.acceptToolResult(
          {
            callId: toolCall.id,
            toolName: toolCall.name,
            args: toolCall.arguments as Record<string, unknown>,
            sourceMessageId: `msg-${opts.turnId}`,
            callIndex: 0,
          },
          {
            output: isError ? '{"error":"rejected"}' : '{"status":"ok"}',
            isError,
          },
          toolSpec,
        );
        turn.markNativeTerminalCommitted();
        await turn.markNativeCompleted();
      } else {
        await turn.markNativeCompleted();
      }
      await turn.close();
      return { assistantMsg, committedToolResult };
    };

    isolated.loggerError.mockClear();
    const u1: Message = { role: 'user', content: '第一轮请定稿并交付', timestamp: 1 };
    const t1 = await runNativeTurn({ turnId: 'http-turn-1', messages: [u1], entryId: '2' });
    expect(turn1HttpStatus).toBe(200);
    expect(turn1HttpBody).toContain(ACP_TERMINAL_TOOL_ACK_TEXT);
    expect(openedSessions).toEqual(['http-park-sid-1']);
    expect(closedSessions).toEqual([]);
    expect(isolated.loggerError).not.toHaveBeenCalled();

    const u2: Message = { role: 'user', content: '第二轮热复用验证', timestamp: 4 };
    const t2 = await runNativeTurn({
      turnId: 'http-turn-2',
      messages: [u1, t1.assistantMsg!, t1.committedToolResult!, u2],
      entryId: '5',
    });
    const t2Text = t2.assistantMsg?.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('');
    expect(t2Text).toBe('TURN_2_REAL_HTTP_PARK_REUSED');
    expect(openedSessions).toEqual(['http-park-sid-1']);
    expect(closedSessions).toEqual([]);
    expect(receivedPrompts[1]!.sessionId).toBe('http-park-sid-1');
    expect(receivedPrompts[1]!.text).toContain('Closure continuation messages (JSON):');
    expect(receivedPrompts[1]!.text).toContain('第二轮热复用验证');
    expect(receivedPrompts[1]!.text).not.toContain('第一轮请定稿并交付');

    // Turn 3: post-terminal rogue HTTP MCP tools/call MUST be rejected fail-closed and retire session!
    const u3: Message = { role: 'user', content: '第三轮终态后违规发 HTTP MCP', timestamp: 6 };
    await runNativeTurn({
      turnId: 'http-turn-3',
      messages: [u1, t1.assistantMsg!, t1.committedToolResult!, u2, t2.assistantMsg!, u3],
      entryId: '7',
    });
    expect(turn3RogueRejected).toBe(true);
    expect(openedSessions).toEqual(['http-park-sid-1']);
    expect(closedSessions).toEqual(['http-park-sid-1']);

    // Turn 4: terminal tool committed with isError=true MUST fail closed (no fake park ack, session closed!)
    const u4: Message = { role: 'user', content: '第四轮终态报错', timestamp: 8 };
    await runNativeTurn({
      turnId: 'http-turn-4',
      messages: [u4],
      entryId: '9',
      terminalIsError: true,
    });
    expect(turn4ErrorAckReceived).toBe(false);
    expect(openedSessions).toEqual(['http-park-sid-1', 'http-park-sid-2']);
    expect(closedSessions).toEqual(['http-park-sid-1', 'http-park-sid-2']);

    await hostPool.disposeAll();
  });

  it('accumulates monotonic usage across chunked-seed RebuildAcpSession epochs and avoids cli-observed-usage-regressed in NativeExternalTurn', async () => {
    const executable = path.join(root, 'fake-agy-epoch-usage.exe');
    await fs.writeFile(executable, 'ACP_EPOCH_USAGE_SOURCE', { mode: 0o755 });
    const source = path.join(root, 'selected-epoch-usage/.gemini');
    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);
    const mkTool = (id: string) => ({
      id,
      description: `Tool ${id}`,
      parametersJson: { type: 'object', properties: {} },
    });
    const toolsEpoch0 = [mkTool('discover_tools')];
    const toolsEpoch1 = [mkTool('discover_tools'), mkTool('skill')];
    const toolsEpoch2 = [mkTool('discover_tools'), mkTool('skill'), mkTool('write_scene')];

    const bigSystem = '系统写作基线指令。'.repeat(2_000);
    const bigMessages: CliTurnInput['messages'] = [
      { role: 'user', content: `U1_${'一'.repeat(16_000)}` },
      { role: 'assistant', content: `A1_${'甲'.repeat(16_000)}` },
      { role: 'user', content: `U2_${'二'.repeat(16_000)}` },
      { role: 'assistant', content: `A2_${'乙'.repeat(16_000)}` },
      { role: 'user', content: '请先发现工具并切换技能再作答' },
    ];
    const bigNativeMessages: Message[] = [
      { role: 'user', content: `U1_${'一'.repeat(16_000)}`, timestamp: 1 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: `A1_${'甲'.repeat(16_000)}` }],
        api: 'openai-completions',
        provider: 'antigravity-cli',
        model: 'synthetic-model',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: 2,
      },
      { role: 'user', content: `U2_${'二'.repeat(16_000)}`, timestamp: 3 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: `A2_${'乙'.repeat(16_000)}` }],
        api: 'openai-completions',
        provider: 'antigravity-cli',
        model: 'synthetic-model',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: 4,
      },
      { role: 'user', content: '请先发现工具并切换技能再作答', timestamp: 5 },
    ];

    const callHttpMcp = (mcp: { url: string; auth: string }, id: number, name: string) =>
      fetch(mcp.url, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2025-11-25',
          Authorization: mcp.auth,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: {} },
        }),
      });

    const createThreeEpochEnv = () => {
      const openedSessions: string[] = [];
      const seedSeenBySession = new Map<string, number>();
      const sessionMcpMap = new Map<string, { url: string; auth: string }>();
      const cancelWaiters = new Map<string, ReturnType<typeof deferred<void>>>();
      const getCancelWaiter = (sid: string) => {
        let d = cancelWaiters.get(sid);
        if (!d) {
          d = deferred<void>();
          cancelWaiters.set(sid, d);
        }
        return d;
      };
      let sidSeq = 0;

      const makeLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
        const localWires: ReturnType<typeof acpMemoryWire>[] = [];
        return {
          executable,
          sourceDigest: 'f'.repeat(64),
          async assertCurrent(sig) {
            sig?.throwIfAborted();
          },
          configure() {},
          async start(homeOrOpts) {
            const baseRoot =
              typeof homeOrOpts === 'string'
                ? homeOrOpts
                : (homeOrOpts?.rootDir ?? path.join(root, 'warm-epoch-usage-profiles'));
            const home = path.join(baseRoot, `warm-epoch-usage-${sidSeq}`);
            await fs.mkdir(home, { recursive: true });
            const app = acpAgent(
              async ({ params, client }) => {
                const sid = params.sessionId;
                const epochIndex = openedSessions.indexOf(sid);
                const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
                if (/\[Context Seed \d+\/\d+\]/.test(text)) {
                  const seedCount = (seedSeenBySession.get(sid) ?? 0) + 1;
                  seedSeenBySession.set(sid, seedCount);
                  if (seedCount > 1) return { stopReason: 'end_turn' };
                  if (epochIndex === 0) {
                    return {
                      stopReason: 'end_turn',
                      usage: {
                        inputTokens: 84_621,
                        outputTokens: 86,
                        totalTokens: 84_707,
                        thoughtTokens: 84,
                      },
                    };
                  }
                  if (epochIndex === 1) {
                    // Deliberately lower outputTokens (76 < 86) than Epoch 0's seed!
                    return {
                      stopReason: 'end_turn',
                      usage: {
                        inputTokens: 86_785,
                        outputTokens: 76,
                        totalTokens: 86_861,
                      },
                    };
                  }
                  return {
                    stopReason: 'end_turn',
                    usage: {
                      inputTokens: 90_000,
                      outputTokens: 50,
                      totalTokens: 90_050,
                    },
                  };
                }

                const mcp = sessionMcpMap.get(sid)!;
                if (epochIndex === 0 || epochIndex === 1) {
                  const toolName = epochIndex === 0 ? 'discover_tools' : 'skill';
                  await expect(
                    callHttpMcp(mcp, epochIndex + 1, toolName).then((r) => r.text()),
                  ).rejects.toThrow();
                  await getCancelWaiter(sid).promise;
                  return { stopReason: 'cancelled' };
                }

                await client.notify(methods.client.session.update, {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'EPOCH_2_FINAL_ANSWER' },
                  },
                });
                return {
                  stopReason: 'end_turn',
                  usage: {
                    inputTokens: 91_000,
                    outputTokens: 120,
                    totalTokens: 91_120,
                  },
                };
              },
              {
                initialize: () => ({
                  protocolVersion: 1,
                  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
                  agentCapabilities: {
                    mcpCapabilities: { http: true },
                    sessionCapabilities: { close: {} },
                  },
                }),
                newSession: ({ params }) => {
                  const sid = `epoch-usage-sid-${++sidSeq}`;
                  openedSessions.push(sid);
                  const srv = params.mcpServers[0];
                  if (srv && 'type' in srv && srv.type === 'http') {
                    sessionMcpMap.set(sid, { url: srv.url, auth: srv.headers[0]!.value });
                  }
                  return { sessionId: sid, configOptions: modelOptions };
                },
                closeSession: () => ({}),
              },
            )
              .onRequest(methods.agent.session.setConfigOption, () => ({
                configOptions: modelOptions,
              }))
              .onNotification(methods.agent.session.cancel, ({ params }) => {
                getCancelWaiter(params.sessionId).resolve();
              });
            const wire = acpMemoryWire(app);
            localWires.push(wire);
            return {
              streams: wire.streams,
              workspace: {
                runId: `warm-epoch-usage-${sidSeq}`,
                rootDir: baseRoot,
                runDir: home,
                geminiDir: path.join(home, 'gemini'),
                cwdDir: home,
                logFile: path.join(home, 'acp.log'),
                markerFile: path.join(home, '.closure-agy-ephemeral'),
                async cleanup() {
                  await fs.rm(home, { recursive: true, force: true });
                },
              },
              async close() {
                wire.connection.close();
                await fs.rm(home, { recursive: true, force: true });
              },
            };
          },
          async finishProcesses() {},
          async close() {
            for (const w of localWires) w.connection.close();
          },
        };
      };

      const hostPool = createAntigravityAcpHostPool({
        prepareLaunch: makeLaunch,
        routerOptions: { softCancelDrainMs: 100, sessionCloseTimeoutMs: 200 },
      });
      const adapter = createAntigravityAcpAdapter({
        registry: () => registry,
        prepareLaunch: makeLaunch,
        qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
        homeRoot: path.join(root, 'warm-epoch-usage-profiles'),
        hostPool,
        concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
      });
      return { adapter, hostPool, openedSessions, seedSeenBySession };
    };

    // 1. Direct adapter test: verify callbacks.onUsage monotonicity and exact final completion.usage sum
    const direct = createThreeEpochEnv();
    try {
      const turnInput = acpInput({
        executable,
        configRef: source,
        projectPath: root,
        sessionId: 'epoch-usage-direct',
        mode: 'closure-tools',
        tools: toolsEpoch0,
        system: bigSystem,
        messages: bigMessages,
      });
      const prepared = await direct.adapter.prepareTurn!({
        protocol: turnInput.protocol,
        executable,
        configRef: source,
        modelId: turnInput.modelId,
      });
      leases.push(prepared);
      const onUsageCalls: Array<{
        usage: Parameters<CliTurnCallbacks['onUsage']>[0];
        id: string;
      }> = [];
      let assistantRound = 0;
      const cb: CliTurnCallbacks = {
        onAssistant: vi.fn(async (batch) => {
          assistantRound += 1;
          if (assistantRound === 1) {
            direct.adapter.refreshTools!(turnInput.sessionId, toolsEpoch1);
          } else if (assistantRound === 2) {
            direct.adapter.refreshTools!(turnInput.sessionId, toolsEpoch2);
          }
          return [
            { id: batch.toolCalls[0]!.id, output: `TOOL_OK_${assistantRound}`, isError: false },
          ];
        }),
        onDelta: vi.fn(),
        onVisibleRound: vi.fn(),
        onUsage: vi.fn((usage, id) => {
          onUsageCalls.push({ usage, id });
        }),
        onModelIdentity: vi.fn(),
        onInputMediaAccess: vi.fn(async () => {}),
      };
      const retire = registerNativeReleaseValidation(prepared, turnInput, cb, async () => {
        turnInput.signal.throwIfAborted();
        await cb.onInputMediaAccess!();
      });
      const unbind = bindPreparedReleaseValidation(prepared, prepared, turnInput, cb);
      let completion;
      try {
        completion = await prepared.run(turnInput, cb);
      } finally {
        unbind();
        retire();
        await prepared.close();
      }
      expect(direct.openedSessions).toHaveLength(3);
      for (const sid of direct.openedSessions) {
        expect(direct.seedSeenBySession.get(sid)).toBeGreaterThanOrEqual(1);
      }
      expect(onUsageCalls.map((c) => c.usage)).toEqual([
        { promptTokens: 84_621, completionTokens: 86, totalTokens: 84_707, thinkingTokens: 84 },
        { promptTokens: 171_406, completionTokens: 162, totalTokens: 171_568, thinkingTokens: 84 },
      ]);
      expect(completion.text).toBe('EPOCH_2_FINAL_ANSWER');
      expect(completion.usage).toEqual({
        promptTokens: 352_406,
        completionTokens: 332,
        totalTokens: 352_738,
        thinkingTokens: 84,
      });
    } finally {
      await direct.hostPool.disposeAll();
    }

    // 2. End-to-end through real NativeExternalTurn: must never trigger cli-observed-usage-regressed
    const integrated = createThreeEpochEnv();
    try {
      const piModel = {
        id: 'synthetic-model',
        name: 'Synthetic',
        api: 'openai-completions',
        provider: 'antigravity-cli',
        baseUrl: 'http://127.0.0.1',
        reasoning: true,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 4_096,
      } as unknown as AnyModel;
      const reportedUsages: Array<Record<string, unknown>> = [];
      const services = {
        beginModelAttemptQueued: vi.fn(async () => ({
          attemptId: 'att-epoch-usage',
          admittedAt: Date.now(),
        })),
        markAttemptDispatchingQueued: vi.fn(async () => {}),
        markExternalNativeCompletedQueued: vi.fn(async () => {}),
        settleModelAttemptQueued: vi.fn(async () => {}),
        readAttempt: vi.fn(async () => undefined),
        updateExternalUsageQueued: vi.fn(async (_id: string, usage: Record<string, unknown>) => {
          reportedUsages.push(usage);
        }),
        updateExternalModelIdentityQueued: vi.fn(async () => {}),
        assertModelPreparationCurrent: vi.fn(async () => {}),
        assertExternalContinuation: vi.fn(async () => {}),
        nativePreparationFlags: vi.fn(async () => ({
          allowInputMedia: false,
          hardLimits: undefined,
        })),
        nativeModelBudgetReceipt: vi.fn(async () => ({
          attemptId: 'att-epoch-usage',
          budgetReserved: 0,
        })),
        clearUnknownPresent: vi.fn(),
        retireExternalFallbackQueued: vi.fn(async () => {}),
      } as unknown as PiGatewayServices;

      const rawPrepared = await integrated.adapter.prepareTurn!({
        protocol: 'antigravity-cli',
        executable,
        configRef: source,
        modelId: 'synthetic-model',
      });
      const prepared: CliPreparedTurn = {
        ...rawPrepared,
        async run(runIn, runCb) {
          const release = bindPreparedReleaseValidation(rawPrepared, prepared, runIn, runCb);
          try {
            return await rawPrepared.run(runIn, runCb);
          } finally {
            release();
          }
        },
      };
      leases.push(rawPrepared);

      const committedResultsByCallId = new Map<string, ToolResultMessage>();
      let currentExpectedBatchCallId: string | undefined;
      const turn = new NativeExternalTurn(
        integrated.adapter,
        {
          protocol: 'antigravity-cli',
          executable,
          configRef: source,
          keyId: 'k1',
          modelId: 'synthetic-model',
          mode: 'closure-tools',
          projectPath: root,
          sessionId: 'epoch-usage-native',
          requestId: 'req-epoch-usage-native',
          system: bigSystem,
          messages: [],
          maxRounds: 5,
          tools: toolsEpoch0,
          signal: new AbortController().signal,
          budget: {
            mode: 'cli-observed',
            deadlineMs: Date.now() + 60_000,
            maxVisibleRounds: 5,
            reservationTokens: 1_000,
          },
        },
        nativeReleaseConsent(() => undefined),
        undefined,
        integrated.adapter.capabilities,
        undefined,
        undefined,
        undefined,
        prepared,
        undefined,
        undefined,
        {
          isCurrentOwner: () => true,
          assertSource: async () => {},
          assertHttpSuccessor: async () => {},
          assertToolSource: async () => {},
          readToolResults: async () => {
            const msg = currentExpectedBatchCallId
              ? committedResultsByCallId.get(currentExpectedBatchCallId)
              : undefined;
            return msg
              ? [
                  {
                    fact: {
                      toolTaskId: `tool-task-${msg.toolCallId}`,
                      assistantEntryId: 'entry-1',
                      generationTaskId: 'task-epoch-usage',
                    },
                    message: msg,
                  },
                ]
              : [];
          },
        },
      );
      const carrier: Parameters<NativeExternalTurn['stream']>[3] = {
        conversationId: 'conv-epoch-usage',
        task: 'task-epoch-usage',
        attempt: 1,
        phase: 'generation',
        cutoff: '1',
        model: { provider: 'antigravity-cli', modelId: 'synthetic-model' },
      };

      const transcript: Message[] = [...bigNativeMessages];
      let finalMessage: AssistantMessage | undefined;
      for (let step = 0; step < 3; step++) {
        const stream = turn.stream(piModel, transcript, undefined, carrier, services);
        let msg: AssistantMessage | undefined;
        for await (const event of stream) {
          if (event.type === 'error') {
            throw new Error(
              `unexpected stream error (${event.reason}): ${event.error.errorMessage}`,
            );
          }
          if (event.type === 'done') msg = event.message;
        }
        expect(msg).toBeDefined();
        transcript.push(msg!);
        const toolCall = msg!.content.find((p) => p.type === 'toolCall');
        if (toolCall && toolCall.type === 'toolCall') {
          const activeTools = step === 0 ? toolsEpoch0 : toolsEpoch1;
          const nextTools = step === 0 ? toolsEpoch1 : toolsEpoch2;
          const spec = activeTools.find((t) => t.id === toolCall.name)!;
          const toolMsg: ToolResultMessage = {
            role: 'toolResult',
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content: [{ type: 'text', text: `NATIVE_TOOL_OK_${step}` }],
            isError: false,
            timestamp: Date.now(),
          };
          currentExpectedBatchCallId = toolCall.id;
          committedResultsByCallId.set(toolCall.id, toolMsg);
          await turn.assertToolConsent(
            {
              callId: toolCall.id,
              toolName: toolCall.name,
              args: toolCall.arguments as Record<string, unknown>,
              sourceMessageId: `src-${step}`,
              callIndex: 0,
            },
            spec,
            {
              toolTaskId: `tool-task-${toolCall.id}`,
              assistantEntryId: 'entry-1',
              generationTaskId: 'task-epoch-usage',
            },
          );
          await turn.acceptToolResult(
            {
              callId: toolCall.id,
              toolName: toolCall.name,
              args: toolCall.arguments as Record<string, unknown>,
              sourceMessageId: `src-${step}`,
              callIndex: 0,
            },
            { output: `NATIVE_TOOL_OK_${step}`, isError: false },
            spec,
          );
          await turn.refreshTools(nextTools);
          transcript.push(toolMsg);
        } else {
          finalMessage = msg;
          break;
        }
      }
      await turn.markNativeCompleted();
      expect(reportedUsages.map((u) => u.output)).toEqual([86, 162, 332]);
      await turn.close();

      expect(turn.failureOutcome()).toBeUndefined();
      expect(
        finalMessage?.content
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(''),
      ).toBe('EPOCH_2_FINAL_ANSWER');
      expect(reportedUsages.at(-1)).toMatchObject({
        input: 352_406,
        output: 332,
        totalTokens: 352_738,
        reasoning: 84,
      });
    } finally {
      await integrated.hostPool.disposeAll();
    }
  });

  it('preserves chunked seed usage across yieldedHumanWait pause and merges it monotonically into final completion usage', async () => {
    const executable = path.join(root, 'fake-agy-yield-usage.exe');
    await fs.writeFile(executable, 'ACP_YIELD_USAGE_SOURCE', { mode: 0o755 });
    const source = path.join(root, 'selected-yield-usage/.gemini');
    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);
    const askAuthorTool = {
      id: 'ask_author',
      description: 'Ask author for confirmation',
      parametersJson: { type: 'object', properties: {} },
    };
    const bigSystem = '系统写作基线指令。'.repeat(2_000);
    const bigMessages: CliTurnInput['messages'] = [
      { role: 'user', content: `U1_${'一'.repeat(16_000)}` },
      { role: 'assistant', content: `A1_${'甲'.repeat(16_000)}` },
      { role: 'user', content: `U2_${'二'.repeat(16_000)}` },
      { role: 'assistant', content: `A2_${'乙'.repeat(16_000)}` },
      { role: 'user', content: '请先向作者提问再总结' },
    ];
    const openedSessions: string[] = [];
    const seedSeenBySession = new Map<string, number>();
    const sessionMcpMap = new Map<string, { url: string; auth: string }>();
    const cancelWaiters = new Map<string, ReturnType<typeof deferred<void>>>();
    const getCancelWaiter = (sid: string) => {
      let d = cancelWaiters.get(sid);
      if (!d) {
        d = deferred<void>();
        cancelWaiters.set(sid, d);
      }
      return d;
    };
    let sidSeq = 0;

    const makeLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
      const localWires: ReturnType<typeof acpMemoryWire>[] = [];
      return {
        executable,
        sourceDigest: 'd'.repeat(64),
        async assertCurrent(sig) {
          sig?.throwIfAborted();
        },
        configure() {},
        async start(homeOrOpts) {
          const baseRoot =
            typeof homeOrOpts === 'string'
              ? homeOrOpts
              : (homeOrOpts?.rootDir ?? path.join(root, 'warm-yield-usage-profiles'));
          const home = path.join(baseRoot, `warm-yield-usage-${sidSeq}`);
          await fs.mkdir(home, { recursive: true });
          const app = acpAgent(
            async ({ params, client }) => {
              const sid = params.sessionId;
              const epochIndex = openedSessions.indexOf(sid);
              const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
              if (/\[Context Seed \d+\/\d+\]/.test(text)) {
                const seedCount = (seedSeenBySession.get(sid) ?? 0) + 1;
                seedSeenBySession.set(sid, seedCount);
                if (seedCount > 1) return { stopReason: 'end_turn' };
                return {
                  stopReason: 'end_turn',
                  usage:
                    epochIndex === 0
                      ? { inputTokens: 80_000, outputTokens: 86, totalTokens: 80_086 }
                      : { inputTokens: 81_000, outputTokens: 30, totalTokens: 81_030 },
                };
              }
              if (epochIndex === 0) {
                const mcp = sessionMcpMap.get(sid)!;
                const callPromise = fetch(mcp.url, {
                  method: 'POST',
                  headers: {
                    Accept: 'application/json, text/event-stream',
                    'Content-Type': 'application/json',
                    'MCP-Protocol-Version': '2025-11-25',
                    Authorization: mcp.auth,
                  },
                  body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: { name: 'ask_author', arguments: {} },
                  }),
                }).then((r) => r.text());
                await getCancelWaiter(sid).promise;
                await callPromise.catch(() => {});
                return { stopReason: 'cancelled' };
              }
              await client.notify(methods.client.session.update, {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'AFTER_YIELD_ANSWER' },
                },
              });
              return {
                stopReason: 'end_turn',
                usage: { inputTokens: 82_000, outputTokens: 40, totalTokens: 82_040 },
              };
            },
            {
              initialize: () => ({
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
                agentCapabilities: {
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { close: {} },
                },
              }),
              newSession: ({ params }) => {
                const sid = `yield-usage-sid-${++sidSeq}`;
                openedSessions.push(sid);
                const srv = params.mcpServers[0];
                if (srv && 'type' in srv && srv.type === 'http') {
                  sessionMcpMap.set(sid, { url: srv.url, auth: srv.headers[0]!.value });
                }
                return { sessionId: sid, configOptions: modelOptions };
              },
              closeSession: () => ({}),
            },
          )
            .onRequest(methods.agent.session.setConfigOption, () => ({
              configOptions: modelOptions,
            }))
            .onNotification(methods.agent.session.cancel, ({ params }) => {
              getCancelWaiter(params.sessionId).resolve();
            });
          const wire = acpMemoryWire(app);
          localWires.push(wire);
          return {
            streams: wire.streams,
            workspace: {
              runId: `warm-yield-usage-${sidSeq}`,
              rootDir: baseRoot,
              runDir: home,
              geminiDir: path.join(home, 'gemini'),
              cwdDir: home,
              logFile: path.join(home, 'acp.log'),
              markerFile: path.join(home, '.closure-agy-ephemeral'),
              async cleanup() {
                await fs.rm(home, { recursive: true, force: true });
              },
            },
            async close() {
              wire.connection.close();
              await fs.rm(home, { recursive: true, force: true });
            },
          };
        },
        async finishProcesses() {},
        async close() {
          for (const w of localWires) w.connection.close();
        },
      };
    };

    const hostPool = createAntigravityAcpHostPool({
      prepareLaunch: makeLaunch,
      routerOptions: { softCancelDrainMs: 100, sessionCloseTimeoutMs: 200 },
    });
    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
      homeRoot: path.join(root, 'warm-yield-usage-profiles'),
      hostPool,
      concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
    });
    try {
      const turnInput = acpInput({
        executable,
        configRef: source,
        projectPath: root,
        sessionId: 'yield-usage-direct',
        mode: 'closure-tools',
        tools: [askAuthorTool],
        system: bigSystem,
        messages: bigMessages,
      });
      const prepared = await adapter.prepareTurn!({
        protocol: turnInput.protocol,
        executable,
        configRef: source,
        modelId: turnInput.modelId,
      });
      leases.push(prepared);
      const onUsageCalls: Array<Parameters<CliTurnCallbacks['onUsage']>[0]> = [];
      const cb: CliTurnCallbacks = {
        onAssistant: vi.fn(async (batch) => [
          { id: batch.toolCalls[0]!.id, output: '{"answer":"同意"}', isError: false },
        ]),
        onDelta: vi.fn(),
        onVisibleRound: vi.fn(),
        onUsage: vi.fn((usage) => {
          onUsageCalls.push(usage);
        }),
        onModelIdentity: vi.fn(),
        onInputMediaAccess: vi.fn(async () => {}),
      };
      const retire = registerNativeReleaseValidation(prepared, turnInput, cb, async () => {
        turnInput.signal.throwIfAborted();
        await cb.onInputMediaAccess!();
      });
      const unbind = bindPreparedReleaseValidation(prepared, prepared, turnInput, cb);
      let completion;
      try {
        completion = await prepared.run(turnInput, cb);
      } finally {
        unbind();
        retire();
        await prepared.close();
      }
      expect(openedSessions).toHaveLength(2);
      expect(onUsageCalls).toEqual([
        { promptTokens: 80_000, completionTokens: 86, totalTokens: 80_086 },
      ]);
      expect(completion.text).toBe('AFTER_YIELD_ANSWER');
      expect(completion.usage).toEqual({
        promptTokens: 243_000,
        completionTokens: 156,
        totalTokens: 243_156,
      });
    } finally {
      await hostPool.disposeAll();
    }
  });

  it('keeps 540 KB chunked replay budget when ask_author reply arrives AFTER warmLease release, supports single-session 230 KB chunked replay, and rejects >540 KB before acquireSlot', async () => {
    const executable = path.join(root, 'agy-yield-230kb.exe');
    await fs.writeFile(executable, 'ACP_YIELD_230KB_SOURCE', { mode: 0o755 });
    const source = path.join(root, 'selected-yield-230kb/.gemini');
    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);

    const askAuthorTool = {
      id: 'ask_author',
      description: 'Ask the author a clarifying question',
      parametersJson: { type: 'object', properties: {} },
    };
    const bigSystem = '系统提示。'.repeat(1_000);
    const messages230Kb = [
      { role: 'user' as const, content: `U1_${'一'.repeat(18_000)}` },
      { role: 'assistant' as const, content: `A1_${'甲'.repeat(18_000)}` },
      { role: 'user' as const, content: `U2_${'二'.repeat(20_000)}` },
      { role: 'assistant' as const, content: `A2_${'乙'.repeat(20_000)}` },
      { role: 'user' as const, content: '请先向作者提问后再继续' },
    ];
    expect(Buffer.byteLength(JSON.stringify(messages230Kb), 'utf8')).toBeGreaterThan(220_000);

    const openedSessions: string[] = [];
    const sessionMcpMap = new Map<string, { url: string; auth: string }>();
    const cancelWaiters = new Map<string, ReturnType<typeof deferred<void>>>();
    const getCancelWaiter = (sid: string) => {
      let d = cancelWaiters.get(sid);
      if (!d) {
        d = deferred<void>();
        cancelWaiters.set(sid, d);
      }
      return d;
    };
    let sidSeq = 0;

    const makeLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
      const localWires: ReturnType<typeof acpMemoryWire>[] = [];
      return {
        executable,
        sourceDigest: 'e'.repeat(64),
        async assertCurrent(sig) {
          sig?.throwIfAborted();
        },
        configure() {},
        async start(homeOrOpts) {
          const baseRoot =
            typeof homeOrOpts === 'string'
              ? homeOrOpts
              : (homeOrOpts?.rootDir ?? path.join(root, 'yield-230kb-profiles'));
          const home = path.join(baseRoot, `yield-230kb-${++sidSeq}`);
          await fs.mkdir(home, { recursive: true });
          const app = acpAgent(
            async ({ params, client }) => {
              const sid = params.sessionId;
              const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
              if (/\[Context Seed \d+\/\d+\]/.test(text)) return { stopReason: 'end_turn' };
              if (openedSessions.indexOf(sid) === 0 && sessionMcpMap.has(sid)) {
                const mcp = sessionMcpMap.get(sid)!;
                const callPromise = fetch(mcp.url, {
                  method: 'POST',
                  headers: {
                    Accept: 'application/json, text/event-stream',
                    'Content-Type': 'application/json',
                    'MCP-Protocol-Version': '2025-11-25',
                    Authorization: mcp.auth,
                  },
                  body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: { name: 'ask_author', arguments: {} },
                  }),
                }).then((r) => r.text());
                await getCancelWaiter(sid).promise;
                await callPromise.catch(() => {});
                return { stopReason: 'cancelled' };
              }
              await client.notify(methods.client.session.update, {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'DELAYED_ASK_AUTHOR_230KB_OK' },
                },
              });
              return { stopReason: 'end_turn' };
            },
            {
              initialize: () => ({
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
                agentCapabilities: {
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { close: {} },
                },
              }),
              newSession: ({ params }) => {
                const sid = `yield-230kb-sid-${++sidSeq}`;
                openedSessions.push(sid);
                const srv = params.mcpServers[0];
                if (srv && 'type' in srv && srv.type === 'http') {
                  sessionMcpMap.set(sid, { url: srv.url, auth: srv.headers[0]!.value });
                }
                return { sessionId: sid, configOptions: modelOptions };
              },
              closeSession: () => ({}),
            },
          )
            .onRequest(methods.agent.session.setConfigOption, () => ({
              configOptions: modelOptions,
            }))
            .onNotification(methods.agent.session.cancel, ({ params }) => {
              getCancelWaiter(params.sessionId).resolve();
            });
          const wire = acpMemoryWire(app);
          localWires.push(wire);
          return {
            streams: wire.streams,
            workspace: {
              runId: `yield-230kb-${sidSeq}`,
              rootDir: baseRoot,
              runDir: home,
              geminiDir: path.join(home, 'gemini'),
              cwdDir: home,
              logFile: path.join(home, 'acp.log'),
              markerFile: path.join(home, '.closure-agy-ephemeral'),
              async cleanup() {
                await fs.rm(home, { recursive: true, force: true });
              },
            },
            async close() {
              wire.connection.close();
              await fs.rm(home, { recursive: true, force: true });
            },
          };
        },
        async finishProcesses() {},
        async close() {
          for (const w of localWires) w.connection.close();
        },
      };
    };

    // 1. Delayed ask_author reply resolving AFTER warmLease.release() sets warmLease = null!
    const rawHostPool = createAntigravityAcpHostPool({
      prepareLaunch: makeLaunch,
      routerOptions: { softCancelDrainMs: 100, sessionCloseTimeoutMs: 200 },
    });
    const firstLeaseReleased = deferred<void>();
    let acquireCount = 0;
    const spyingHostPool: typeof rawHostPool = {
      ...rawHostPool,
      async acquire(opts) {
        const lease = await rawHostPool.acquire(opts);
        if (!lease) return null;
        const idx = ++acquireCount;
        return {
          ...lease,
          release() {
            lease.release();
            if (idx === 1) firstLeaseReleased.resolve();
          },
        };
      },
    };
    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
      homeRoot: path.join(root, 'yield-230kb-profiles'),
      hostPool: spyingHostPool,
      concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
    });
    try {
      const turnInput = acpInput({
        executable,
        configRef: source,
        projectPath: root,
        sessionId: 'yield-230kb-delayed',
        mode: 'closure-tools',
        tools: [askAuthorTool],
        system: bigSystem,
        messages: messages230Kb,
      });
      const prepared = await adapter.prepareTurn!({
        protocol: turnInput.protocol,
        executable,
        configRef: source,
        modelId: turnInput.modelId,
      });
      leases.push(prepared);
      const cb: CliTurnCallbacks = {
        onAssistant: vi.fn(async (batch) => {
          // Wait until adapter has exited Epoch 0 and released warmLease = null!
          await firstLeaseReleased.promise;
          return [
            {
              id: batch.toolCalls[0]!.id,
              output: '{"answer":"确认，按此方案继续"}',
              isError: false,
            },
          ];
        }),
        onDelta: vi.fn(),
        onVisibleRound: vi.fn(),
        onUsage: vi.fn(),
        onModelIdentity: vi.fn(),
        onInputMediaAccess: vi.fn(async () => {}),
      };
      const retire = registerNativeReleaseValidation(prepared, turnInput, cb, async () => {
        turnInput.signal.throwIfAborted();
        await cb.onInputMediaAccess!();
      });
      const unbind = bindPreparedReleaseValidation(prepared, prepared, turnInput, cb);
      let completion;
      try {
        completion = await prepared.run(turnInput, cb);
      } finally {
        unbind();
        retire();
        await prepared.close();
      }
      expect(acquireCount).toBe(2);
      expect(openedSessions).toHaveLength(2);
      expect(completion.text).toBe('DELAYED_ASK_AUTHOR_230KB_OK');
    } finally {
      await rawHostPool.disposeAll();
    }

    // 2. Pre-slot fast preflight rejects >540 KB BEFORE gate.acquireSlot is entered!
    const acquireSlotSpy = vi.fn();
    const fakeGate = {
      acquireSlot: acquireSlotSpy,
      acquireLaunchWindow: vi.fn(async () => {}),
      recordSuccess: vi.fn(),
      recordFailure: vi.fn(),
    } as unknown as AcpAdaptiveConcurrencyGate;
    const preflightAdapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
      homeRoot: path.join(root, 'preflight-profiles'),
      concurrencyGate: fakeGate,
    });
    const over540Input = acpInput({
      executable,
      configRef: source,
      projectPath: root,
      sessionId: 'preflight-over-540kb',
      mode: 'text-only',
      tools: [],
      system: 'sys',
      messages: [
        { role: 'user', content: 'A'.repeat(200_000) },
        { role: 'assistant', content: 'B'.repeat(200_000) },
        { role: 'user', content: 'C'.repeat(200_000) },
      ],
    });
    const preflightPrepared = await preflightAdapter.prepareTurn!({
      protocol: over540Input.protocol,
      executable,
      configRef: source,
      modelId: over540Input.modelId,
    });
    leases.push(preflightPrepared);
    const preflightCb: CliTurnCallbacks = {
      onAssistant: vi.fn(async () => []),
      onDelta: vi.fn(),
      onVisibleRound: vi.fn(),
      onUsage: vi.fn(),
      onModelIdentity: vi.fn(),
      onInputMediaAccess: vi.fn(async () => {}),
    };
    const retirePf = registerNativeReleaseValidation(
      preflightPrepared,
      over540Input,
      preflightCb,
      async () => {},
    );
    const unbindPf = bindPreparedReleaseValidation(
      preflightPrepared,
      preflightPrepared,
      over540Input,
      preflightCb,
    );
    try {
      await expect(preflightPrepared.run(over540Input, preflightCb)).rejects.toMatchObject({
        name: 'AntigravityAcpInputTransferError',
        code: 'cli-acp-input-transfer-unqualified',
      });
      expect(acquireSlotSpy).not.toHaveBeenCalled();
      expect(fakeGate.recordFailure).not.toHaveBeenCalled();
    } finally {
      unbindPf();
      retirePf();
      await preflightPrepared.close();
    }

    // 2b. Local AntigravityAcpInputTransferError occurring after slot acquisition also never pollutes gate.recordFailure.
    const postSlotGate = {
      acquireSlot: vi.fn(async () => ({
        priority: 'P1' as const,
        enterToolWait: () => () => {},
        release: vi.fn(),
      })),
      acquireLaunchWindow: vi.fn(async () => {}),
      recordSuccess: vi.fn(),
      recordFailure: vi.fn(),
    } as unknown as AcpAdaptiveConcurrencyGate;
    const warmReusePool = createAntigravityAcpHostPool({ prepareLaunch: makeLaunch });
    const warmReuseAdapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
      homeRoot: path.join(root, 'warm-reuse-over540-profiles'),
      hostPool: warmReusePool,
      concurrencyGate: postSlotGate,
    });
    const warmTurn1Messages: CliTurnInput['messages'] = [
      { role: 'user', content: `WARM_BASE_1_${'基'.repeat(25_000)}` },
      { role: 'assistant', content: `WARM_BASE_2_${'础'.repeat(25_000)}` },
      { role: 'user', content: `WARM_BASE_3_${'稳'.repeat(25_000)}` },
      { role: 'assistant', content: `WARM_BASE_4_${'定'.repeat(25_000)}` },
      { role: 'user', content: `WARM_BASE_5_${'锚'.repeat(25_000)}` },
      { role: 'assistant', content: `WARM_BASE_6_${'点'.repeat(25_000)}` },
    ];
    const warmRef = {
      conversationId: 'warm-over540-conv',
      originalRequestId: 'req-warm-over540-1',
      taskId: 'task-warm-over540-1',
      attemptId: 'att-warm-over540-1',
    };
    const warmTurn1Input = acpInput({
      executable,
      configRef: source,
      projectPath: root,
      sessionId: 'warm-over540-s1',
      mode: 'text-only',
      tools: [],
      system: 'sys-warm',
      messages: warmTurn1Messages,
      nativeReference: warmRef,
    });
    const warmPrep1 = await warmReuseAdapter.prepareTurn!({
      protocol: warmTurn1Input.protocol,
      executable,
      configRef: source,
      modelId: warmTurn1Input.modelId,
    });
    leases.push(warmPrep1);
    const warmCb1: CliTurnCallbacks = {
      onAssistant: vi.fn(async () => []),
      onDelta: vi.fn(),
      onVisibleRound: vi.fn(),
      onUsage: vi.fn(),
      onModelIdentity: vi.fn(),
      onInputMediaAccess: vi.fn(async () => {}),
    };
    const rW1 = registerNativeReleaseValidation(warmPrep1, warmTurn1Input, warmCb1, async () => {});
    const uW1 = bindPreparedReleaseValidation(warmPrep1, warmPrep1, warmTurn1Input, warmCb1);
    try {
      const r1 = await warmPrep1.run(warmTurn1Input, warmCb1);
      expect(r1.text).toBe('DELAYED_ASK_AUTHOR_230KB_OK');
    } finally {
      uW1();
      rW1();
      await warmPrep1.close();
    }
    // Turn 2 appends a small <180 KB continuation suffix on top of >540 KB total history!
    // Must skip pre-slot full preflight and succeed via parked warm continuation!
    const warmTurn2Input = acpInput({
      executable,
      configRef: source,
      projectPath: root,
      sessionId: 'warm-over540-s2',
      mode: 'text-only',
      tools: [],
      system: 'sys-warm',
      messages: [
        ...warmTurn1Messages,
        { role: 'assistant', content: 'DELAYED_ASK_AUTHOR_230KB_OK' },
        { role: 'user', content: `WARM_CONT_DELTA_${'续'.repeat(37_000)}` },
      ],
      nativeReference: {
        ...warmRef,
        originalRequestId: 'req-warm-over540-2',
        taskId: 'task-warm-over540-2',
        attemptId: 'att-warm-over540-2',
      },
    });
    expect(Buffer.byteLength(JSON.stringify(warmTurn2Input.messages), 'utf8')).toBeGreaterThan(
      540_000,
    );
    const warmPrep2 = await warmReuseAdapter.prepareTurn!({
      protocol: warmTurn2Input.protocol,
      executable,
      configRef: source,
      modelId: warmTurn2Input.modelId,
    });
    leases.push(warmPrep2);
    const warmCb2: CliTurnCallbacks = {
      onAssistant: vi.fn(async () => []),
      onDelta: vi.fn(),
      onVisibleRound: vi.fn(),
      onUsage: vi.fn(),
      onModelIdentity: vi.fn(),
      onInputMediaAccess: vi.fn(async () => {}),
    };
    const rW2 = registerNativeReleaseValidation(warmPrep2, warmTurn2Input, warmCb2, async () => {});
    const uW2 = bindPreparedReleaseValidation(warmPrep2, warmPrep2, warmTurn2Input, warmCb2);
    try {
      const r2 = await warmPrep2.run(warmTurn2Input, warmCb2);
      expect(r2.text).toBe('DELAYED_ASK_AUTHOR_230KB_OK');
      expect(postSlotGate.recordFailure).not.toHaveBeenCalled();
    } finally {
      uW2();
      rW2();
      await warmPrep2.close();
      await warmReusePool.disposeAll();
    }

    // 3. Single-session fallback (warmHostPool.acquire returns null) still supports 230 KB chunked seed replay!
    const singleAdapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
      homeRoot: path.join(root, 'single-230kb-profiles'),
      hostPool: {
        acquire: async () => null,
        disposeAll: async () => {},
      } as unknown as ReturnType<typeof createAntigravityAcpHostPool>,
      concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
    });
    const singleInput = acpInput({
      executable,
      configRef: source,
      projectPath: root,
      sessionId: 'single-230kb-fallback',
      mode: 'text-only',
      tools: [],
      system: bigSystem,
      messages: messages230Kb,
    });
    const singlePrepared = await singleAdapter.prepareTurn!({
      protocol: singleInput.protocol,
      executable,
      configRef: source,
      modelId: singleInput.modelId,
    });
    leases.push(singlePrepared);
    const singleCb: CliTurnCallbacks = {
      onAssistant: vi.fn(async () => []),
      onDelta: vi.fn(),
      onVisibleRound: vi.fn(),
      onUsage: vi.fn(),
      onModelIdentity: vi.fn(),
      onInputMediaAccess: vi.fn(async () => {}),
    };
    const retireSingle = registerNativeReleaseValidation(
      singlePrepared,
      singleInput,
      singleCb,
      async () => {},
    );
    const unbindSingle = bindPreparedReleaseValidation(
      singlePrepared,
      singlePrepared,
      singleInput,
      singleCb,
    );
    try {
      const singleRes = await singlePrepared.run(singleInput, singleCb);
      expect(singleRes.text).toBe('DELAYED_ASK_AUTHOR_230KB_OK');
    } finally {
      unbindSingle();
      retireSingle();
      await singlePrepared.close();
    }
  });

  it('retires completed present_result foreground before sealSummaryAdmissions so late HTTP MCP calls never trigger cli-native-input-media-not-admitted or kill concurrent compaction-summary', async () => {
    const executable = path.join(root, 'fake-agy-concurrent-bg.exe');
    await fs.writeFile(executable, 'ACP_CONCURRENT_BG_SOURCE', { mode: 0o755 });
    const source = path.join(root, 'selected-concurrent-bg/.gemini');
    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);
    const mkTool = (id: string) => ({
      id,
      description: `Tool ${id}`,
      parametersJson: { type: 'object', properties: { q: { type: 'string' } } },
    });
    const tools = [mkTool('present_result'), mkTool('skill')];

    const callHttpMcp = (
      mcp: { url: string; auth: string },
      id: number,
      name: string,
      args: Record<string, unknown>,
    ) =>
      fetch(mcp.url, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2025-11-25',
          Authorization: mcp.auth,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });

    const runConcurrentCase = async (mode: 'warm-park' | 'fallback-cancel') => {
      const openedSessions: string[] = [];
      const closedSessions: string[] = [];
      const sessionMcpMap = new Map<string, { url: string; auth: string }>();
      let sidSeq = 0;
      let fgMcp: { url: string; auth: string } | undefined;
      let anchorClosedCount = 0;
      const summaryEntered = deferred<void>();
      const releaseSummary = deferred<void>();

      const makeLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
        const localWires: ReturnType<typeof acpMemoryWire>[] = [];
        let closed = false;
        return {
          executable,
          sourceDigest: 'f'.repeat(64),
          async assertCurrent(sig) {
            sig?.throwIfAborted();
            if (closed) throw new Error('synthetic-launch-closed-prematurely');
          },
          configure() {},
          async start(homeOrOpts) {
            const baseRoot =
              typeof homeOrOpts === 'string'
                ? homeOrOpts
                : (homeOrOpts?.rootDir ?? path.join(root, `concurrent-bg-profiles-${mode}`));
            const home = path.join(baseRoot, `warm-host-${localWires.length}`);
            await fs.mkdir(home, { recursive: true });
            const app = acpAgent(
              async ({ params, client }) => {
                const mcp = sessionMcpMap.get(params.sessionId);
                if (!mcp) {
                  // Background compaction-summary session (text-only, zero MCP servers)
                  summaryEntered.resolve();
                  await releaseSummary.promise;
                  await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: '<summary>BG_COMPACTION_SURVIVED</summary>' },
                    },
                  });
                  return { stopReason: 'end_turn' };
                }
                // Foreground generation session calling present_result
                fgMcp = mcp;
                try {
                  await callHttpMcp(mcp, 1, 'present_result', { q: 'final-delivery' });
                } catch {
                  // Expected in fallback-cancel mode when connection is closed after terminal cancel.
                }
                return { stopReason: 'end_turn' };
              },
              {
                initialize: () => ({
                  protocolVersion: 1,
                  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
                  agentCapabilities: {
                    mcpCapabilities: { http: true },
                    sessionCapabilities: { close: {} },
                  },
                }),
                newSession: ({ params }) => {
                  const sid = `${mode}-sid-${++sidSeq}`;
                  openedSessions.push(sid);
                  const srv = params.mcpServers[0];
                  if (srv && 'type' in srv && srv.type === 'http') {
                    sessionMcpMap.set(sid, { url: srv.url, auth: srv.headers[0]!.value });
                  }
                  return { sessionId: sid, configOptions: modelOptions };
                },
                closeSession: ({ params }) => {
                  closedSessions.push(params.sessionId);
                  return {};
                },
              },
            ).onRequest(methods.agent.session.setConfigOption, () => ({
              configOptions: modelOptions,
            }));
            const wire = acpMemoryWire(app);
            localWires.push(wire);
            return {
              streams: wire.streams,
              workspace: {
                runId: `concurrent-bg-${mode}-${localWires.length}`,
                rootDir: baseRoot,
                runDir: home,
                geminiDir: path.join(home, 'gemini'),
                cwdDir: home,
                logFile: path.join(home, 'acp.log'),
                markerFile: path.join(home, '.closure-agy-ephemeral'),
                async cleanup() {
                  await fs.rm(home, { recursive: true, force: true });
                },
              },
              async close() {
                wire.connection.close();
                await fs.rm(home, { recursive: true, force: true });
              },
            };
          },
          async finishProcesses() {},
          async close() {
            closed = true;
            anchorClosedCount += 1;
            for (const w of localWires) w.connection.close();
          },
        };
      };

      const hostPool = createAntigravityAcpHostPool({
        prepareLaunch: makeLaunch,
        routerOptions: { softCancelDrainMs: 100, sessionCloseTimeoutMs: 200 },
      });
      const adapter = createAntigravityAcpAdapter({
        registry: () => registry,
        prepareLaunch: makeLaunch,
        qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
        homeRoot: path.join(root, `concurrent-bg-profiles-${mode}`),
        hostPool,
        concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
        terminalParkTimeoutMs: 1_500,
      });

      const piModel = {
        id: 'synthetic-model',
        name: 'Synthetic',
        api: 'openai-completions',
        provider: 'antigravity-cli',
        baseUrl: 'http://127.0.0.1',
        reasoning: true,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4_096,
      } as unknown as AnyModel;

      let attemptSeq = 0;
      const services = {
        beginModelAttemptQueued: vi.fn(async () => ({
          attemptId: `att-${mode}-${++attemptSeq}`,
          admittedAt: Date.now(),
        })),
        markAttemptDispatchingQueued: vi.fn(async () => {}),
        markExternalNativeCompletedQueued: vi.fn(async () => {}),
        settleModelAttemptQueued: vi.fn(async () => {}),
        readAttempt: vi.fn(async () => undefined),
        updateExternalUsageQueued: vi.fn(async () => {}),
        updateExternalModelIdentityQueued: vi.fn(async () => {}),
        assertModelPreparationCurrent: vi.fn(async () => {}),
        assertExternalContinuation: vi.fn(async () => {}),
        nativePreparationFlags: vi.fn(async () => ({
          allowInputMedia: false,
          hardLimits: undefined,
        })),
        nativeModelBudgetReceipt: vi.fn(async () => ({
          attemptId: `att-${mode}-${attemptSeq}`,
          budgetReserved: 0,
        })),
        clearUnknownPresent: vi.fn(),
        retireExternalFallbackQueued: vi.fn(async () => {}),
      } as unknown as PiGatewayServices;

      const wrapPrepared = (raw: CliPreparedTurn): CliPreparedTurn => {
        leases.push(raw);
        const owned: CliPreparedTurn = {
          ...raw,
          async run(runIn, runCb) {
            const release = bindPreparedReleaseValidation(raw, owned, runIn, runCb);
            try {
              return await raw.run(runIn, runCb);
            } finally {
              release();
            }
          },
        };
        return owned;
      };

      const rawFgPrepared = await adapter.prepareTurn!({
        protocol: 'antigravity-cli',
        executable,
        configRef: source,
        modelId: 'synthetic-model',
      });
      const fgPrepared = wrapPrepared(rawFgPrepared);

      let committedToolResult: ToolResultMessage | undefined;
      const turn = new NativeExternalTurn(
        adapter,
        {
          protocol: 'antigravity-cli',
          executable,
          configRef: source,
          keyId: 'k1',
          modelId: 'synthetic-model',
          mode: 'closure-tools',
          projectPath: root,
          sessionId: `fg-${mode}`,
          requestId: `req-${mode}`,
          system: 'System prompt',
          messages: [],
          maxRounds: 5,
          tools,
          signal: new AbortController().signal,
          budget: {
            mode: 'cli-observed',
            deadlineMs: Date.now() + 60_000,
            maxVisibleRounds: 5,
            reservationTokens: 1_000,
          },
        },
        nativeReleaseConsent(() => undefined),
        undefined,
        adapter.capabilities,
        undefined,
        undefined,
        undefined,
        fgPrepared,
        async (carrier, sig, anchor) => {
          await anchor.assertCurrent(sig);
          const rawBg = await adapter.prepareTurn!(
            {
              protocol: 'antigravity-cli',
              executable,
              configRef: source,
              modelId: 'synthetic-model',
            },
            sig,
          );
          return {
            sessionId: `bg-summary-${mode}-${carrier.task}`,
            prepared: wrapPrepared(rawBg),
            assertSource: async (current) => {
              await anchor.assertCurrent(current);
            },
          };
        },
        undefined,
        {
          isCurrentOwner: () => true,
          assertSource: async (owner) => {
            owner.completionSignal.throwIfAborted();
          },
          assertHttpSuccessor: async () => {},
          assertToolSource: async () => {},
          readToolResults: async () =>
            committedToolResult
              ? [
                  {
                    fact: {
                      toolTaskId: `tool-task-${mode}`,
                      assistantEntryId: '2',
                      generationTaskId: `task-fg-${mode}`,
                    },
                    message: committedToolResult,
                  },
                ]
              : [],
        },
      );

      isolated.loggerError.mockClear();
      // 1. Start foreground generation (calls present_result over real loopback HTTP MCP)
      const fgStream = turn.stream(
        piModel,
        [{ role: 'user', content: '请定稿并交付', timestamp: 1 }],
        undefined,
        {
          conversationId: `conv-${mode}`,
          task: `task-fg-${mode}`,
          attempt: 1,
          phase: 'generation',
          cutoff: '2',
          model: { provider: 'antigravity-cli', modelId: 'synthetic-model' },
        },
        services,
      );
      let fgAssistant: AssistantMessage | undefined;
      for await (const event of fgStream) {
        if (event.type === 'error') {
          throw new Error(`fg stream error: ${event.error.errorMessage}`);
        }
        if (event.type === 'done') fgAssistant = event.message;
      }
      const toolCall = fgAssistant?.content.find((p) => p.type === 'toolCall');
      expect(toolCall?.type).toBe('toolCall');

      // 2. Start concurrent bg=1 compaction-summary stream on the SAME NativeExternalTurn!
      const bgStream = turn.stream(
        piModel,
        [{ role: 'user', content: 'Summarize history', timestamp: 2 }],
        undefined,
        {
          conversationId: `conv-${mode}`,
          task: `task-bg-${mode}`,
          attempt: 1,
          phase: 'compaction-summary',
          firstKept: '1',
          model: { provider: 'antigravity-cli', modelId: 'synthetic-model' },
        },
        services,
        { prepareSummary: async () => async () => {} },
      );
      const bgDonePromise = (async () => {
        let msg: AssistantMessage | undefined;
        for await (const event of bgStream) {
          if (event.type === 'error') {
            throw new Error(`bg stream error: ${event.error.errorMessage}`);
          }
          if (event.type === 'done') msg = event.message;
        }
        return msg;
      })();
      await summaryEntered.promise;

      // 3. Commit foreground present_result -> markNativeTerminalCommitted -> markNativeCompleted -> retireCompletedGeneration()
      if (toolCall && toolCall.type === 'toolCall') {
        const isError = mode === 'fallback-cancel';
        committedToolResult = {
          role: 'toolResult',
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          content: [{ type: 'text', text: isError ? '{"error":"fail-park"}' : '{"status":"ok"}' }],
          isError,
          timestamp: Date.now(),
        };
        await turn.acceptToolResult(
          {
            callId: toolCall.id,
            toolName: toolCall.name,
            args: toolCall.arguments as Record<string, unknown>,
            sourceMessageId: `msg-${mode}`,
            callIndex: 0,
          },
          { output: isError ? '{"error":"fail-park"}' : '{"status":"ok"}', isError },
          tools[0]!,
        );
        turn.markNativeTerminalCommitted();
        await turn.markNativeCompleted();
        await turn.retireCompletedGeneration();
        // Idempotent second call must be a clean no-op
        await turn.retireCompletedGeneration();
      }

      // Prepared anchor MUST still be open for concurrent compaction-summary!
      expect(anchorClosedCount).toBe(0);
      expect(turn.signal.aborted).toBe(false);
      expect(turn.completionSignal.aborted).toBe(false);
      expect(turn.failureOutcome()).toBeUndefined();

      // 4. Begin sealSummaryAdmissions() (waiting on bg compaction-summary), AND fire a late HTTP MCP request to old fg MCP!
      const sealingPromise = turn.sealSummaryAdmissions();
      let lateMcpErrorText = '';
      if (fgMcp) {
        try {
          const lateResp = await callHttpMcp(fgMcp, 99, 'skill', { q: 'late-during-seal' });
          lateMcpErrorText = await lateResp.text();
        } catch {
          lateMcpErrorText = 'connection-closed';
        }
      }
      expect(lateMcpErrorText).not.toContain('cli-native-input-media-not-admitted');
      expect(turn.signal.aborted).toBe(false);
      expect(turn.failureOutcome()).toBeUndefined();

      // 5. Release bg compaction-summary -> MUST succeed cleanly without abort or anchor loss!
      releaseSummary.resolve();
      const [bgAssistant, owned] = await Promise.all([bgDonePromise, sealingPromise]);
      expect(
        bgAssistant?.content
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(''),
      ).toBe('<summary>BG_COMPACTION_SURVIVED</summary>');
      expect(owned).toHaveLength(1);
      expect(owned[0]?.taskId).toBe(`task-bg-${mode}`);
      await expect(turn.assertCompletionCurrent()).resolves.toBeUndefined();
      expect(turn.failureOutcome()).toBeUndefined();
      expect(isolated.loggerError).not.toHaveBeenCalled();

      await turn.close();
      expect(anchorClosedCount).toBeGreaterThanOrEqual(1);
      if (mode === 'warm-park') {
        expect(openedSessions[0]).toBe('warm-park-sid-1');
      } else {
        expect(closedSessions).toContain('fallback-cancel-sid-1');
      }
      await hostPool.disposeAll();
    };

    await runConcurrentCase('warm-park');
    await runConcurrentCase('fallback-cancel');

    // Diagnostic clarity & strict fail-closed contract for real media access
    expect(
      resolveNativeReleaseDenyBranch({
        attemptMismatch: true,
        nativeCompleted: true,
        closed: true,
        inputAborted: false,
        controllerAborted: false,
      }),
    ).toBe('attemptMismatch');
    expect(
      resolveNativeReleaseDenyBranch({
        attemptMismatch: false,
        nativeCompleted: true,
        closed: false,
        inputAborted: false,
        controllerAborted: false,
      }),
    ).toBe('nativeCompleted');
    expect(
      resolveNativeReleaseDenyBranch({
        attemptMismatch: false,
        nativeCompleted: false,
        closed: true,
        inputAborted: false,
        controllerAborted: false,
      }),
    ).toBe('closed');
    expect(
      resolveNativeReleaseDenyBranch({
        attemptMismatch: false,
        nativeCompleted: false,
        closed: false,
        inputAborted: true,
        controllerAborted: false,
      }),
    ).toBe('aborted');

    isolated.loggerWarn.mockClear();
    // Genuine input media access after nativeCompleted MUST remain fail-closed with cli-native-input-media-not-admitted
    expect(() =>
      assertOrRetireNativeRelease({
        attemptMismatch: false,
        nativeCompleted: true,
        closed: false,
        inputAborted: false,
        controllerAborted: false,
        hasFailure: false,
        mediaAccess: true,
        releasePhase: 'continuation',
      }),
    ).toThrow('cli-native-input-media-not-admitted');
    expect(isolated.loggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'input-media-release-denied',
        branch: 'nativeCompleted',
        mediaAccess: true,
      }),
      expect.any(String),
    );
    // Late non-media composed release after nativeCompleted converges as AntigravityAcpBoundaryRetireError
    expect(() =>
      assertOrRetireNativeRelease({
        attemptMismatch: false,
        nativeCompleted: true,
        closed: false,
        inputAborted: false,
        controllerAborted: false,
        hasFailure: false,
        mediaAccess: false,
        releasePhase: 'current',
      }),
    ).toThrow('native-terminal-committed');
  });

  it('preserves finishClose rejection across repeated retireCompletedGeneration/close and never swallows foreground prepared.close rejection behind isolated summaryFailure', async () => {
    const piModel = {
      id: 'synthetic-model',
      name: 'Synthetic',
      api: 'openai-completions',
      provider: 'k1',
      baseUrl: 'https://invalid.local',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
    } as AnyModel;

    const mockQualification: CliTurnQualification = {
      text: true,
      closureTools: true,
      streaming: true,
      structuredOutput: false,
      vision: false,
      toolIsolation: 'verified',
      dynamicTools: 'rebuild',
      roundLimit: 'host-tool-boundary',
      usage: 'unavailable',
      exactResume: false,
    };

    const makeMockServices = () => {
      let seq = 0;
      return {
        beginModelAttemptQueued: vi.fn(async (carrier: { task: string }) => ({
          attemptId: `att-${carrier.task}-${++seq}`,
          taskId: carrier.task,
          admittedAt: Date.now(),
        })),
        markAttemptDispatchingQueued: vi.fn(async () => {}),
        updateExternalUsageQueued: vi.fn(async () => {}),
        updateExternalModelIdentityQueued: vi.fn(async () => {}),
        settleModelAttemptQueued: vi.fn(async () => {}),
        markExternalNativeCompletedQueued: vi.fn(async () => {}),
        readAttempt: vi.fn(async () => undefined),
        assertModelPreparationCurrent: vi.fn(async () => {}),
        assertExternalContinuation: vi.fn(async () => {}),
        nativePreparationFlags: vi.fn(async () => ({
          allowInputMedia: false,
          hardLimits: undefined,
        })),
        nativeModelBudgetReceipt: vi.fn(async () => ({
          attemptId: `att-budget-${seq}`,
          budgetReserved: 0,
        })),
        clearUnknownPresent: vi.fn(),
        recordExternalFallbackQueued: vi.fn(async () => {}),
        retireExternalFallbackQueued: vi.fn(async () => {}),
      } as unknown as PiGatewayServices;
    };

    // Case A: finishClose() rejection must NOT cache retiredForCompletion = true
    let cancelCalls = 0;
    const cancelHold = deferred<void>();
    const preparedCloseA = vi.fn(async () => {});
    const mockPreparedA: CliPreparedTurn = {
      qualification: mockQualification,
      assertCurrent: async () => {},
      run: async (_input, callbacks) => {
        void callbacks
          .onAssistant({
            id: 'b-retire-fail',
            boundary: 'assistant-round',
            text: '',
            toolCalls: [{ id: 'tc-1', name: 'present_result', arguments: {} }],
          })
          .catch(() => {});
        await cancelHold.promise;
        throw new AntigravityAcpBoundaryRetireError('native-terminal-committed');
      },
      close: preparedCloseA,
    };
    const adapterA: CliProviderAdapter = {
      protocol: 'antigravity-cli',
      capabilities: mockQualification,
      discover: async () => ({
        protocol: 'antigravity-cli',
        status: 'ready',
        checkedAt: Date.now(),
        models: [],
      }),
      runTurn: async () => {
        throw new Error('unexpected direct runTurn');
      },
      cancel: async () => {
        cancelCalls += 1;
        cancelHold.resolve();
        throw new Error('retire-cancel-failed');
      },
    };
    const turnA = new NativeExternalTurn(
      adapterA,
      {
        protocol: 'antigravity-cli',
        executable: 'synthetic',
        configRef: 'synthetic',
        keyId: 'k1',
        modelId: 'synthetic-model',
        mode: 'closure-tools',
        projectPath: process.cwd(),
        sessionId: 'sess-retire-fail',
        requestId: 'req-retire-fail',
        system: 'sys',
        messages: [],
        maxRounds: 2,
        tools: [
          {
            id: 'present_result',
            description: 'present',
            parametersJson: { type: 'object', properties: {} },
          },
        ],
        signal: new AbortController().signal,
        budget: {
          mode: 'cli-observed',
          deadlineMs: Date.now() + 60_000,
          maxVisibleRounds: 2,
          reservationTokens: 100,
        },
      },
      nativeReleaseConsent(() => undefined),
      undefined,
      adapterA.capabilities,
      undefined,
      undefined,
      undefined,
      mockPreparedA,
      undefined,
      undefined,
      {
        isCurrentOwner: () => true,
        assertSource: async () => {},
        assertHttpSuccessor: async () => {},
        assertToolSource: async () => {},
        readToolResults: async () => [],
      },
    );
    const streamA = turnA.stream(
      piModel,
      [{ role: 'user', content: 'hi', timestamp: 1 }],
      undefined,
      {
        conversationId: 'c-a',
        task: 't-fg-a',
        phase: 'generation',
        model: { provider: 'k1', modelId: 'synthetic-model' },
        attempt: 0,
      },
      makeMockServices(),
    );
    for await (const ev of streamA) {
      if (ev.type === 'done') break;
    }
    await turnA.markNativeCompleted();
    await expect(turnA.retireCompletedGeneration()).rejects.toThrow('retire-cancel-failed');
    // Repeated retireCompletedGeneration() MUST still reject instead of returning Promise.resolve()
    await expect(turnA.retireCompletedGeneration()).rejects.toThrow('retire-cancel-failed');
    // close() MUST await and re-expose the failed retirement while still closing prepared
    await expect(turnA.close()).rejects.toThrow('retire-cancel-failed');
    expect(cancelCalls).toBe(1);
    expect(preparedCloseA).toHaveBeenCalled();

    // Case B: completed foreground + isolated bg compaction summaryFailure must NOT swallow foreground prepared.close() rejection
    const fgCloseB = vi.fn(async () => {
      throw new Error('fg-prepared-close-failed');
    });
    const mockPreparedB: CliPreparedTurn = {
      qualification: mockQualification,
      assertCurrent: async () => {},
      run: async (_input, callbacks) => {
        callbacks.onDelta('text', 'DONE');
        return { text: 'DONE' };
      },
      close: fgCloseB,
    };
    const adapterB: CliProviderAdapter = {
      protocol: 'antigravity-cli',
      capabilities: mockQualification,
      discover: async () => ({
        protocol: 'antigravity-cli',
        status: 'ready',
        checkedAt: Date.now(),
        models: [],
      }),
      runTurn: async () => {
        throw new Error('unexpected direct runTurn');
      },
      cancel: async () => {},
    };
    const servicesB = makeMockServices();
    const turnB = new NativeExternalTurn(
      adapterB,
      {
        protocol: 'antigravity-cli',
        executable: 'synthetic',
        configRef: 'synthetic',
        keyId: 'k1',
        modelId: 'synthetic-model',
        mode: 'text-only',
        projectPath: process.cwd(),
        sessionId: 'sess-fg-close-fail',
        requestId: 'req-fg-close-fail',
        system: 'sys',
        messages: [],
        maxRounds: 2,
        tools: [],
        signal: new AbortController().signal,
        budget: {
          mode: 'cli-observed',
          deadlineMs: Date.now() + 60_000,
          maxVisibleRounds: 2,
          reservationTokens: 100,
        },
      },
      nativeReleaseConsent(() => undefined),
      undefined,
      adapterB.capabilities,
      undefined,
      undefined,
      undefined,
      mockPreparedB,
      async () => {
        throw new Error('isolated-bg-summary-prepare-failed');
      },
      undefined,
      {
        isCurrentOwner: () => true,
        assertSource: async () => {},
        assertHttpSuccessor: async () => {},
        assertToolSource: async () => {},
        readToolResults: async () => [],
      },
    );
    const fgStreamB = turnB.stream(
      piModel,
      [{ role: 'user', content: 'hi', timestamp: 1 }],
      undefined,
      {
        conversationId: 'c-b',
        task: 't-fg-b',
        phase: 'generation',
        model: { provider: 'k1', modelId: 'synthetic-model' },
        attempt: 0,
      },
      servicesB,
    );
    for await (const ev of fgStreamB) {
      if (ev.type === 'done') break;
    }
    await turnB.markNativeCompleted();
    await turnB.retireCompletedGeneration();
    // Trigger isolated summary failure after foreground completion
    const bgStreamB = turnB.stream(
      piModel,
      [{ role: 'user', content: 'summarize', timestamp: 2 }],
      undefined,
      {
        conversationId: 'c-b',
        task: 't-bg-b',
        phase: 'compaction-summary',
        model: { provider: 'k1', modelId: 'synthetic-model' },
        attempt: 1,
        firstKept: '1',
      },
      servicesB,
      { prepareSummary: async () => async () => {} },
    );
    for await (const ev of bgStreamB) {
      if (ev.type === 'error') break;
    }
    expect(turnB.failureOutcome()).toBeUndefined();
    await expect(turnB.close()).rejects.toThrow('fg-prepared-close-failed');
    expect(fgCloseB).toHaveBeenCalled();
  });

  it('keeps concurrent HTTP MCP tools/call and tools/list alive through real adapter while a dispatching native-operation-tool rejects assertRelease, and still fails closed on unknown settlement or mid-flight tamper', async () => {
    const callMcp = async (
      mcp: { url?: string; headers?: Array<{ name: string; value: string }> },
      id: number,
      method: string,
      params: unknown = {},
    ) => {
      const auth = mcp.headers?.find((h) => h.name === 'Authorization')?.value ?? '';
      const response = await fetch(mcp.url!, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2025-11-25',
          Authorization: auth,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      return JSON.parse(
        body.startsWith('{')
          ? body
          : body
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .at(-1)!
              .slice(5),
      );
    };

    // Case 1: Same-tick parallel calls + staggered call + tools/list during dispatching all succeed serially
    type McpTarget = Parameters<typeof callMcp>[0];
    let dispatching = false;
    const [tool1Started, releaseTool1] = [deferred<void>(), deferred<void>()];
    const executionLog: string[] = [];
    let listedTools: unknown[] | undefined;
    let settled: Array<{ result: { content: Array<{ text: string }> } }> = [];
    const fx1 = await fixture(async (ctx) => {
      const mcp = (ctx as unknown as { mcpServers: McpTarget[] }).mcpServers[0]!;
      // Fire 2 calls in the exact same tick (tests waitIngressBeforeTool barrier)
      const p1 = callMcp(mcp, 1, 'tools/call', { name: tool.id, arguments: {} });
      const p2 = callMcp(mcp, 2, 'tools/call', { name: tool.id, arguments: {} });
      await tool1Started.promise;
      // Fire a 3rd call and tools/list while tool 1 is actively dispatching
      const p3 = callMcp(mcp, 3, 'tools/call', { name: tool.id, arguments: {} });
      listedTools = (await callMcp(mcp, 4, 'tools/list')).result.tools;
      releaseTool1.resolve();
      settled = await Promise.all([p1, p2, p3]);
      return 'ALL_THREE_DONE';
    });
    let callNum = 0;
    const callbacks1: CliTurnCallbacks = {
      ...fx1.callbacks,
      onAssistant: async (batch) => {
        const idx = ++callNum;
        executionLog.push(`start:${idx}`);
        dispatching = true;
        if (idx === 1) {
          tool1Started.resolve();
          await releaseTool1.promise;
        }
        dispatching = false;
        executionLog.push(`done:${idx}`);
        return [{ id: batch.toolCalls[0]!.id, output: `COMMIT_${idx}`, isError: false }];
      },
    };
    const res1 = await fx1.run(fx1.input, callbacks1, (phase) => {
      if (dispatching && phase !== 'ingress-in-flight') {
        throw new Error(
          'model request admission denied: run-budget-native-operation-tool-effect-unknown',
        );
      }
    });
    expect(res1.text).toBe('ALL_THREE_DONE');
    expect(listedTools).toHaveLength(1);
    expect(settled.map((r) => r.result.content[0].text).sort()).toEqual([
      'COMMIT_1',
      'COMMIT_2',
      'COMMIT_3',
    ]);
    expect(executionLog).toEqual(['start:1', 'done:1', 'start:2', 'done:2', 'start:3', 'done:3']);
    expect(fx1.trace).toContain('native:ingress-in-flight');

    // Case 2: Tool 1 settles with unknown effect -> queued Tool 2 is blocked and turn fails closed
    let unknownActive = false;
    let case2InFlight = false;
    const t2Entered = deferred<void>();
    const t2Finish = deferred<void>();
    const fx2Executed: number[] = [];
    const fx2 = await fixture(async (ctx) => {
      const mcp = (
        ctx as unknown as {
          mcpServers: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }>;
        }
      ).mcpServers[0]!;
      const p1 = callMcp(mcp, 1, 'tools/call', { name: tool.id, arguments: {} });
      void p1.catch(() => {});
      await t2Entered.promise;
      const p2 = callMcp(mcp, 2, 'tools/call', { name: tool.id, arguments: {} });
      void p2.catch(() => {});
      t2Finish.resolve();
      await Promise.allSettled([p1, p2]);
      return 'SHOULD_NOT_COMPLETE';
    });
    const callbacks2: CliTurnCallbacks = {
      ...fx2.callbacks,
      onAssistant: async (batch) => {
        fx2Executed.push(fx2Executed.length + 1);
        case2InFlight = true;
        unknownActive = true;
        t2Entered.resolve();
        await t2Finish.promise;
        case2InFlight = false;
        // Leave unknownActive = true after tool 1 returns to simulate unsettled status='unknown'
        return [{ id: batch.toolCalls[0]!.id, output: 'MUST_NOT_RELEASE', isError: false }];
      },
    };
    await expect(
      fx2.run(fx2.input, callbacks2, (phase) => {
        if (unknownActive && !(case2InFlight && phase === 'ingress-in-flight')) {
          throw new Error(
            'model request admission denied: run-budget-native-operation-tool-effect-unknown',
          );
        }
      }),
    ).rejects.toThrow('run-budget-native-operation-tool-effect-unknown');
    expect(fx2Executed).toEqual([1]);

    // Case 3: Executable tamper while Tool 1 is dispatching immediately rejects concurrent /mcp ingress
    const t3Entered = deferred<void>();
    const t3Finish = deferred<void>();
    const fx3 = await fixture(async (ctx) => {
      const mcp = (
        ctx as unknown as {
          mcpServers: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }>;
        }
      ).mcpServers[0]!;
      const p1 = callMcp(mcp, 1, 'tools/call', { name: tool.id, arguments: {} });
      void p1.catch(() => {});
      await t3Entered.promise;
      await fs.writeFile(fx3.executable, 'TAMPERED_EXECUTABLE');
      await expect(callMcp(mcp, 2, 'tools/list')).rejects.toThrow();
      t3Finish.resolve();
      await Promise.allSettled([p1]);
      return 'SHOULD_NOT_COMPLETE';
    });
    const callbacks3: CliTurnCallbacks = {
      ...fx3.callbacks,
      onAssistant: async (batch) => {
        t3Entered.resolve();
        await t3Finish.promise;
        return [{ id: batch.toolCalls[0]!.id, output: 'TAMPERED_RESULT', isError: false }];
      },
    };
    await expect(fx3.run(fx3.input, callbacks3)).rejects.toThrow('unit executable changed');

    // Case 4: Authority/cancel_generation revocation while Tool 1 is dispatching immediately blocks tools/list
    const t4Entered = deferred<void>();
    const t4Finish = deferred<void>();
    const fx4 = await fixture(async (ctx) => {
      const mcp = (
        ctx as unknown as {
          mcpServers: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }>;
        }
      ).mcpServers[0]!;
      const p1 = callMcp(mcp, 1, 'tools/call', { name: tool.id, arguments: {} });
      void p1.catch(() => {});
      await t4Entered.promise;
      fx4.revokeNative(
        new Error('model request admission denied: turn-original-cancel-generation-mismatch'),
      );
      await expect(callMcp(mcp, 2, 'tools/list')).rejects.toThrow();
      t4Finish.resolve();
      await Promise.allSettled([p1]);
      return 'SHOULD_NOT_COMPLETE';
    });
    const callbacks4: CliTurnCallbacks = {
      ...fx4.callbacks,
      onAssistant: async (batch) => {
        t4Entered.resolve();
        await t4Finish.promise;
        return [{ id: batch.toolCalls[0]!.id, output: 'CANCELLED_RESULT', isError: false }];
      },
    };
    await expect(fx4.run(fx4.input, callbacks4)).rejects.toThrow(
      'turn-original-cancel-generation-mismatch',
    );
  });
});
