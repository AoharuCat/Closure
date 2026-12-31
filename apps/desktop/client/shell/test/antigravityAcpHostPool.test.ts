import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  methods,
  PROTOCOL_VERSION,
  type NewSessionRequest,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable';
import type { CliPreparedTurn, CliTurnCallbacks, CliTurnInput } from '@closure/shared-contracts';
import type { AgyMcpRuntime } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityMcpRuntime';
import type { prepareAgyAcpLaunch } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpLaunch';

const isolated = vi.hoisted(() => ({
  home: `${process.env.TEMP ?? process.cwd()}/closure-acp-host-pool-bootstrap`,
  vector: vi.fn(() => {
    throw new Error('unexpected vector operation');
  }),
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
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: () => {
    throw new Error('unexpected HTTP');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected HTTP');
  },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { createAntigravityAcpAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapter';
import {
  computeAcpBinaryKey,
  createAntigravityAcpHostPool,
  DEFAULT_ACP_WARM_HOST_IDLE_TTL_MS,
  disposeAntigravityAcpHostPool,
  isImageCapabilityKnownUnsupported,
  markImageCapabilityUnsupported,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHostPool';
import {
  AcpAdaptiveConcurrencyGate,
  resetAcpSchedulersForTest,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpScheduler';
import { createAgyBridgeRegistry } from '../main/ipc/agyBridge';
import {
  bindPreparedReleaseValidation,
  registerNativeReleaseValidation,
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

const permissionOptions = [
  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' as const },
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' as const },
  { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' as const },
];

let root: string;
const leases: CliPreparedTurn[] = [];
const registries: ReturnType<typeof createAgyBridgeRegistry>[] = [];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-acp-pool-'));
  isolated.home = path.join(root, 'home');
  await fs.mkdir(isolated.home, { recursive: true });
});

afterEach(async () => {
  try {
    vi.useRealTimers();
    while (leases.length) await leases.pop()!.close();
    await disposeAntigravityAcpHostPool();
    resetAcpSchedulersForTest();
    while (registries.length) registries.pop()!.disposeAll();
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    isolated.home = '';
  }
});

interface WarmFixtureOptions {
  readonly httpMcpSupported?: boolean;
  readonly idleTtlMs?: number;
  readonly onPrompt?: (ctx: {
    sessionId: string;
    newSessionParams: NewSessionRequest;
    client: Parameters<Parameters<typeof acpAgent>[0]>[0]['client'];
    waitForCancel: () => Promise<void>;
  }) => Promise<string | void | { stopReason: 'end_turn' | 'cancelled' }>;
}

async function createWarmPoolFixture(opts: WarmFixtureOptions = {}) {
  const executable = path.join(root, 'agy-1-5-8.exe');
  await fs.writeFile(executable, 'ACP_WARM_SOURCE', { mode: 0o755 });
  const source = path.join(root, 'selected/.gemini');
  await fs.mkdir(path.join(source, 'antigravity-cli'), { recursive: true });
  await fs.writeFile(path.join(source, 'oauth_creds.json'), 'SYNTHETIC_AUTH');
  await fs.writeFile(
    path.join(source, 'antigravity-cli/antigravity-oauth-token'),
    JSON.stringify({
      auth_method: 'consumer',
      token: {
        access_token: 'SYNTHETIC_VALID_ACCESS',
        token_type: 'Bearer',
        refresh_token: 'SYNTHETIC_CAPTURED_GRANT',
        expiry: '2099-01-01T00:00:00Z',
      },
    }),
  );
  await fs.writeFile(path.join(source, 'antigravity-cli/settings.json'), JSON.stringify({}));

  const registry = createAgyBridgeRegistry({ warn: () => {} });
  registries.push(registry);

  const startedHomes: string[] = [];
  const closedHomes: string[] = [];
  const cancelledSessions: string[] = [];
  const closedSessions: string[] = [];
  const sessionRequests = new Map<string, NewSessionRequest>();
  const wires: ReturnType<typeof acpMemoryWire>[] = [];
  let sessionSeq = 0;

  let assertNative: () => Promise<void> = async () => {};
  const makeLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
    const localWires: ReturnType<typeof acpMemoryWire>[] = [];
    return {
      executable,
      sourceDigest: 'b'.repeat(64),
      async assertCurrent(sig) {
        sig?.throwIfAborted();
        if ((await fs.readFile(executable, 'utf8')) !== 'ACP_WARM_SOURCE') {
          throw new Error('cli-acp-executable-source-changed');
        }
      },
      configure(_sig, _deadline, check) {
        assertNative = check;
      },
      async start(homeOrOpts) {
        await assertNative();
        const rootDir =
          typeof homeOrOpts === 'string'
            ? homeOrOpts
            : (homeOrOpts?.rootDir ?? path.join(root, 'profiles'));
        await fs.mkdir(rootDir, { recursive: true });
        const home = await fs.mkdtemp(path.join(rootDir, 'closure-acp-warm-'));
        startedHomes.push(home);
        const cancelDeferreds = new Map<string, ReturnType<typeof deferred<void>>>();
        const getCancelDeferred = (sid: string) => {
          let d = cancelDeferreds.get(sid);
          if (!d) {
            d = deferred<void>();
            cancelDeferreds.set(sid, d);
          }
          return d;
        };
        const app = acpAgent(
          async ({ params, client }) => {
            const newReq = sessionRequests.get(params.sessionId)!;
            const reply = opts.onPrompt
              ? await opts.onPrompt({
                  sessionId: params.sessionId,
                  newSessionParams: newReq,
                  client,
                  waitForCancel: () => getCancelDeferred(params.sessionId).promise,
                })
              : `warm:${params.sessionId}`;
            if (typeof reply === 'object' && reply !== null && 'stopReason' in reply) {
              return { stopReason: reply.stopReason };
            }
            if (typeof reply === 'string' && reply) {
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: reply },
                },
              });
            }
            return { stopReason: 'end_turn' };
          },
          {
            initialize: () => ({
              protocolVersion: PROTOCOL_VERSION,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
              agentCapabilities: {
                ...(opts.httpMcpSupported === false
                  ? { mcpCapabilities: { http: false } }
                  : { mcpCapabilities: { http: true } }),
                sessionCapabilities: { close: {} },
              },
            }),
            newSession: ({ params }) => {
              const sid = `warm-session-${++sessionSeq}`;
              sessionRequests.set(sid, params);
              return { sessionId: sid, configOptions: modelOptions };
            },
            closeSession: ({ params }) => {
              closedSessions.push(params.sessionId);
              return {};
            },
          },
        )
          .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: modelOptions }))
          .onNotification(methods.agent.session.cancel, ({ params }) => {
            cancelledSessions.push(params.sessionId);
            getCancelDeferred(params.sessionId).resolve();
          });

        const wire = acpMemoryWire(app);
        wires.push(wire);
        localWires.push(wire);
        let stopping: Promise<void> | undefined;
        return {
          streams: wire.streams,
          workspace: {
            runId: path.basename(home),
            rootDir,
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
              closedHomes.push(home);
              wire.connection.close();
              await fs.rm(home, { recursive: true, force: true });
            })());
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
    idleTtlMs: opts.idleTtlMs ?? DEFAULT_ACP_WARM_HOST_IDLE_TTL_MS,
    prepareLaunch: makeLaunch,
    routerOptions: { softCancelDrainMs: 100, sessionCloseTimeoutMs: 200 },
  });

  // Zero-sleep fast gate so unit tests run in milliseconds without real jitter waits.
  const fastGate = new AcpAdaptiveConcurrencyGate({ sleep: async () => {} });

  const adapter = createAntigravityAcpAdapter({
    registry: () => registry,
    prepareLaunch: makeLaunch,
    qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.14' }),
    homeRoot: path.join(root, 'profiles'),
    hostPool,
    concurrencyGate: fastGate,
  });

  const runPreparedTurn = async (
    overrides: Partial<CliTurnInput> = {},
    cbOverrides: Partial<CliTurnCallbacks> = {},
  ) => {
    const turnInput = acpInput({
      executable,
      configRef: source,
      projectPath: root,
      sessionId: `conv-${++sessionSeq}-${Math.random().toString(16).slice(2, 6)}`,
      ...overrides,
    });
    const prepared = await adapter.prepareTurn!({
      protocol: turnInput.protocol,
      executable,
      configRef: source,
      modelId: turnInput.modelId,
    });
    leases.push(prepared);

    const callbacks: CliTurnCallbacks = {
      onAssistant: vi.fn(async (batch) => [
        { id: batch.toolCalls[0]!.id, output: 'COMMITTED_TOOL_OUT', isError: false },
      ]),
      onDelta: vi.fn(),
      onVisibleRound: vi.fn(),
      onUsage: vi.fn(),
      onModelIdentity: vi.fn(),
      onInputMediaAccess: vi.fn(async () => {}),
      ...cbOverrides,
    };
    const retire = registerNativeReleaseValidation(prepared, turnInput, callbacks, async () => {
      turnInput.signal.throwIfAborted();
      await callbacks.onInputMediaAccess!();
    });
    const unbind = bindPreparedReleaseValidation(prepared, prepared, turnInput, callbacks);
    try {
      const result = await prepared.run(turnInput, callbacks);
      return { result, prepared, callbacks };
    } finally {
      unbind();
      retire();
      await prepared.close();
    }
  };

  return {
    executable,
    source,
    hostPool,
    adapter,
    startedHomes,
    closedHomes,
    cancelledSessions,
    closedSessions,
    sessionRequests,
    runPreparedTurn,
  };
}

describe('AntigravityAcpHostPool warm host multiplexing and 3-lock MCP isolation', () => {
  it('spawns only 1 warm host across 4 concurrent turns, writes empty global mcp_config, and survives turn.close()', async () => {
    const fx = await createWarmPoolFixture();
    const outputs = await Promise.all([
      fx.runPreparedTurn({ requestId: 'main-1' }),
      fx.runPreparedTurn({ requestId: 'card:1' }),
      fx.runPreparedTurn({ requestId: 'card:2' }),
      fx.runPreparedTurn({ requestId: 'card:3' }),
    ]);

    expect(outputs.map((o) => o.result.text)).toHaveLength(4);
    expect(fx.startedHomes).toHaveLength(1);
    expect(fx.closedHomes).toHaveLength(0);
    // All 4 concurrent turns share the default synthetic-conversation affinity key:
    // 3 close upon same-key replacement and the final one stays parked until pool dispose.
    expect(fx.closedSessions).toHaveLength(3);

    const warmHome = fx.startedHomes[0]!;
    // Standard ACP uses ephemeral workspace with zero copied private OAuth or global mcp_config files.
    await expect(fs.stat(path.join(warmHome, '.gemini/oauth_creds.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      fs.stat(path.join(warmHome, '.gemini/config/mcp_config.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    await fx.hostPool.disposeAll();
    expect(fx.closedSessions).toHaveLength(4);
    await expect(fs.stat(warmHome)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('enforces per-session 3-lock MCP isolation across plain-text and heterogeneous structured finish sessions without killing warm host', async () => {
    const schemaA = {
      type: 'object',
      properties: { chapterTitle: { type: 'string' } },
      required: ['chapterTitle'],
      additionalProperties: false,
    };
    const schemaB = {
      type: 'object',
      properties: { characterCount: { type: 'number' } },
      required: ['characterCount'],
      additionalProperties: false,
    };

    const seenServerNames: string[] = [];
    const bothStructuredOpen = deferred<void>();
    const structuredServers = new Map<string, { name: string; url: string; auth: string }>();

    const fx = await createWarmPoolFixture({
      onPrompt: async ({ sessionId, newSessionParams, client, waitForCancel }) => {
        if (newSessionParams.mcpServers.length === 0) {
          // Plain-text session: must reject any MCP permission request!
          const denied = await client.request(methods.client.session.requestPermission, {
            sessionId,
            toolCall: {
              toolCallId: 'plain-try',
              title: 'mcp_novel_writing_deadbeef_finish',
              kind: 'other',
            },
            options: permissionOptions,
          });
          expect(denied).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
          return 'PLAIN_TEXT_OK';
        }

        const srv = newSessionParams.mcpServers[0]!;
        if (!('type' in srv) || srv.type !== 'http') throw new Error('expected http mcp');
        expect(srv.type).toBe('http');
        expect(srv.name).toMatch(/^novel_writing_[0-9a-f]{8}$/);
        seenServerNames.push(srv.name);
        structuredServers.set(sessionId, {
          name: srv.name,
          url: srv.url,
          auth: srv.headers[0]!.value,
        });
        if (structuredServers.size === 2) bothStructuredOpen.resolve();
        await bothStructuredOpen.promise;

        const otherEntry = [...structuredServers.entries()].find(([k]) => k !== sessionId)![1];

        // Lock 2: Cross-session permission request using sibling session's unique server prefix MUST be rejected!
        const crossDenied = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: `cross-${sessionId}`,
            title: `mcp_${otherEntry.name}_finish`,
            kind: 'other',
          },
          options: permissionOptions,
        });
        expect(crossDenied).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });

        // Own session's exact server prefix + allowed 'finish' tool MUST be granted with allow_once!
        const ownAllowed = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: `own-${sessionId}`,
            title: `mcp_${srv.name}_finish`,
            kind: 'other',
          },
          options: permissionOptions,
        });
        expect(ownAllowed).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });

        // Lock 3: Calling sibling session's HTTP endpoint with our token MUST return 401!
        const unauthorizedCrossHttp = await fetch(otherEntry.url, {
          method: 'POST',
          headers: {
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            Connection: 'close',
            'MCP-Protocol-Version': '2025-11-25',
            Authorization: srv.headers[0]!.value,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(unauthorizedCrossHttp.status).toBe(401);
        await unauthorizedCrossHttp.text();

        // Inspect own MCP server's tools/list so payload matches this session's exact schema
        // regardless of concurrent session/new arrival order between structA and structB.
        const ownToolsHttp = await fetch(srv.url, {
          method: 'POST',
          headers: {
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            Connection: 'close',
            'MCP-Protocol-Version': '2025-11-25',
            Authorization: srv.headers[0]!.value,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
        });
        expect(ownToolsHttp.status).toBe(200);
        const ownToolsBody = await ownToolsHttp.text();
        const expectsChapterTitle = ownToolsBody.includes('chapterTitle');

        // Dispatch structured finish over own authenticated loopback HTTP MCP server!
        const payload = expectsChapterTitle
          ? { chapterTitle: '第一章 星火' }
          : { characterCount: 4 };

        // Note: finish intentionally suspends its HTTP response until turn retires & aborts pending socket!
        void fetch(srv.url, {
          method: 'POST',
          headers: {
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            Connection: 'close',
            'MCP-Protocol-Version': '2025-11-25',
            Authorization: srv.headers[0]!.value,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'finish', arguments: { closureResult: payload } },
          }),
        }).catch(() => {});

        // Wait deterministically for session/cancel emitted by retire() after finish commits!
        await waitForCancel();
        return { stopReason: 'cancelled' };
      },
    });

    const [plainRes, structA, structB] = await Promise.all([
      fx.runPreparedTurn({ requestId: 'main-plain', mode: 'text-only', tools: [] }),
      fx.runPreparedTurn({
        requestId: 'card:structA',
        mode: 'text-only',
        tools: [],
        generation: { outputSchema: schemaA },
      }),
      fx.runPreparedTurn({
        requestId: 'card:structB',
        mode: 'text-only',
        tools: [],
        generation: { outputSchema: schemaB },
      }),
    ]);

    expect(plainRes.result.text).toBe('PLAIN_TEXT_OK');
    expect([structA.result.text, structB.result.text].sort()).toEqual(
      ['{"chapterTitle":"第一章 星火"}', '{"characterCount":4}'].sort(),
    );
    expect(new Set(seenServerNames).size).toBe(2);
    // Single warm host served all 3 turns and stayed alive!
    expect(fx.startedHomes).toHaveLength(1);
    expect(fx.closedHomes).toHaveLength(0);

    // Subsequent turn continues reusing the exact same warm host!
    const followUp = await fx.runPreparedTurn({
      requestId: 'main-followup',
      mode: 'text-only',
      tools: [],
    });
    expect(followUp.result.text).toBe('PLAIN_TEXT_OK');
    expect(fx.startedHomes).toHaveLength(1);
  });

  it('evicts warm host immediately and propagates executable tamper error when binary changes', async () => {
    const fx = await createWarmPoolFixture();
    await fx.runPreparedTurn({ requestId: 'turn-1' });
    expect(fx.startedHomes).toHaveLength(1);
    expect(fx.hostPool.size).toBe(1);

    await fs.writeFile(fx.executable, 'TAMPERED_BINARY_BYTES');
    await expect(
      fx.hostPool.acquire({
        executable: fx.executable,
        sourceDigest: 'b'.repeat(64),
        executableVersion: '1.5.14',
        configRef: fx.source,
        homeRoot: path.join(root, 'profiles'),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('cli-acp-executable-source-changed');
    expect(fx.hostPool.size).toBe(0);
    await expect(fs.stat(fx.startedHomes[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reclaims idle warm hosts after 12 minutes and drains all warm hosts on disposeAntigravityAcpHostPool()', async () => {
    vi.useFakeTimers();
    const fx = await createWarmPoolFixture({ idleTtlMs: DEFAULT_ACP_WARM_HOST_IDLE_TTL_MS });
    await fx.runPreparedTurn({ requestId: 'idle-test-1' });
    expect(fx.hostPool.size).toBe(1);
    expect(fx.closedHomes).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(DEFAULT_ACP_WARM_HOST_IDLE_TTL_MS - 1_000);
    expect(fx.hostPool.size).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(50);
    vi.useRealTimers();
    expect(fx.hostPool.size).toBe(0);
    await vi.waitFor(async () => {
      expect(fx.closedHomes).toHaveLength(1);
      await expect(fs.stat(fx.startedHomes[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    // Boot a second warm host and verify explicit quit drain via disposeAntigravityAcpHostPool().
    await fx.runPreparedTurn({ requestId: 'quit-drain-1' });
    expect(fx.hostPool.size).toBe(1);
    await disposeAntigravityAcpHostPool();
    expect(fx.hostPool.size).toBe(0);
    expect(fx.closedHomes).toHaveLength(2);
  });

  it('automatically falls back to single-session mode when initialize explicitly sets mcpCapabilities.http === false', async () => {
    const fx = await createWarmPoolFixture({
      httpMcpSupported: false,
      onPrompt: async ({ newSessionParams }) => {
        expect(Array.isArray(newSessionParams.mcpServers)).toBe(true);
        return 'FALLBACK_SINGLE_SESSION_OK';
      },
    });

    const tool = {
      id: 'read_fixture',
      description: 'Synthetic read',
      parametersJson: { type: 'object', properties: {} },
    };
    const first = await fx.runPreparedTurn({
      requestId: 'fb-1',
      mode: 'closure-tools',
      tools: [tool],
    });
    expect(first.result.text).toBe('FALLBACK_SINGLE_SESSION_OK');
    expect(fx.hostPool.size).toBe(0);
    // Probe warm boot (1) + single-session fallback run (1) = 2 starts on first turn;
    // second turn hits cached unsupportedHttpMcpBinaries and skips probe (only +1 start)!
    expect(fx.startedHomes).toHaveLength(2);

    const second = await fx.runPreparedTurn({
      requestId: 'fb-2',
      mode: 'closure-tools',
      tools: [tool],
    });
    expect(second.result.text).toBe('FALLBACK_SINGLE_SESSION_OK');
    expect(fx.startedHomes).toHaveLength(3);
  });

  it('isolates per-slot AbortSignal in concurrent warmLease.assertCurrent calls without aborting sibling slots or evicting warm host', async () => {
    const fx = await createWarmPoolFixture();
    const poolSignal = new AbortController().signal;
    const lease1 = await fx.hostPool.acquire({
      executable: fx.executable,
      sourceDigest: 'b'.repeat(64),
      executableVersion: '1.5.14',
      configRef: fx.source,
      homeRoot: path.join(root, 'profiles'),
      signal: poolSignal,
    });
    const lease2 = await fx.hostPool.acquire({
      executable: fx.executable,
      sourceDigest: 'b'.repeat(64),
      executableVersion: '1.5.14',
      configRef: fx.source,
      homeRoot: path.join(root, 'profiles'),
      signal: poolSignal,
    });
    expect(lease1).not.toBeNull();
    expect(lease2).not.toBeNull();
    expect(fx.startedHomes).toHaveLength(1);
    expect(fx.hostPool.size).toBe(1);

    const readEntered = deferred<void>();
    const releaseRead = deferred<void>();
    const realReadFile = fs.readFile.bind(fs);
    let intercepted = false;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
      if (!intercepted && String(args[0]) === fx.executable) {
        intercepted = true;
        readEntered.resolve();
        await releaseRead.promise;
      }
      return realReadFile(...(args as Parameters<typeof fs.readFile>));
    });

    const abort1 = new AbortController();
    const abort2 = new AbortController();
    try {
      const check1 = lease1!.assertCurrent(abort1.signal);
      const check2 = lease2!.assertCurrent(abort2.signal);
      const check1Rejected = expect(check1).rejects.toMatchObject({ name: 'AbortError' });

      await readEntered.promise;
      await new Promise((resolve) => setTimeout(resolve, 15));

      abort1.abort(new DOMException('Slot 1 cancelled mid-check', 'AbortError'));
      await check1Rejected;

      releaseRead.resolve();
      await expect(check2).resolves.toBeUndefined();
      expect(fx.hostPool.size).toBe(1);
      expect(fx.closedHomes).toHaveLength(0);

      await expect(lease2!.assertCurrent(abort2.signal)).resolves.toBeUndefined();
    } finally {
      releaseRead.resolve();
      readSpy.mockRestore();
      lease1?.release();
      lease2?.release();
    }
  });

  it('#12B: removes warmHome temp directory on bootEntry failure and unsupported HTTP MCP fallback', async () => {
    const profilesDir = path.join(root, 'profiles-cleanup');
    const fxFail = await createWarmPoolFixture({ httpMcpSupported: false });
    const leaseNull = await fxFail.hostPool.acquire({
      executable: fxFail.executable,
      sourceDigest: 'b'.repeat(64),
      executableVersion: '1.5.14',
      configRef: fxFail.source,
      homeRoot: profilesDir,
    });
    expect(leaseNull).toBeNull();
    expect(fxFail.startedHomes).toHaveLength(1);
    await expect(fs.stat(fxFail.startedHomes[0]!)).rejects.toMatchObject({ code: 'ENOENT' });

    const fxBootErr = createAntigravityAcpHostPool({
      prepareLaunch: async (execPath) => ({
        executable: execPath,
        sourceDigest: 'b'.repeat(64),
        assertCurrent: async () => {},
        configure: () => {},
        start: async () => {
          throw new Error('synthetic-start-failed');
        },
        finishProcesses: async () => {},
        close: async () => {},
      }),
    });
    await expect(
      fxBootErr.acquire({
        executable: fxFail.executable,
        sourceDigest: 'b'.repeat(64),
        executableVersion: '1.5.14',
        configRef: fxFail.source,
        homeRoot: profilesDir,
      }),
    ).rejects.toThrow('synthetic-start-failed');
    const leftovers = await fs.readdir(profilesDir).catch(() => []);
    expect(leftovers.filter((name) => name.startsWith('closure-acp-warm-'))).toEqual([]);
  });

  it('refuses self-heal and propagates exact error on executable tamper', async () => {
    const fx = await createWarmPoolFixture();
    await fx.runPreparedTurn({ requestId: 'bin-tamper-init' });
    expect(fx.startedHomes).toHaveLength(1);
    const firstWarmHome = fx.startedHomes[0]!;
    await fs.writeFile(fx.executable, 'TAMPERED_BINARY');
    await expect(
      fx.hostPool.acquire({
        executable: fx.executable,
        sourceDigest: 'b'.repeat(64),
        executableVersion: '1.5.14',
        configRef: fx.source,
        homeRoot: path.join(root, 'profiles'),
      }),
    ).rejects.toThrow('cli-acp-executable-source-changed');
    expect(fx.startedHomes).toHaveLength(1);
    expect(fx.hostPool.size).toBe(0);
    await expect(fs.stat(firstWarmHome)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('caps self-heal at 1 cold rebuild and never loops when the rebuilt warm host also fails assertCurrent', async () => {
    const executable = path.join(root, 'agy-loop-guard.exe');
    await fs.writeFile(executable, 'ACP_LOOP_GUARD', { mode: 0o755 });
    const profilesDir = path.join(root, 'profiles-loop-guard');
    let bootCount = 0;
    let triggerBoot1Stale = false;
    const bootedHomes: string[] = [];
    const pool = createAntigravityAcpHostPool({
      prepareLaunch: async (execPath) => {
        const currentBoot = ++bootCount;
        let started = false;
        const wires: ReturnType<typeof acpMemoryWire>[] = [];
        return {
          executable: execPath,
          sourceDigest: 'c'.repeat(64),
          async assertCurrent() {
            if (currentBoot === 1 && triggerBoot1Stale) {
              throw new Error('cli-acp-process-exited');
            }
            if (currentBoot >= 2 && started) {
              throw new Error('cli-acp-executable-source-changed');
            }
          },
          configure() {},
          async start(homeOrOpts) {
            started = true;
            const dirRoot =
              typeof homeOrOpts === 'string' ? homeOrOpts : (homeOrOpts?.rootDir ?? profilesDir);
            await fs.mkdir(dirRoot, { recursive: true });
            const home = await fs.mkdtemp(path.join(dirRoot, 'closure-acp-loop-'));
            bootedHomes.push(home);
            const app = acpAgent(async () => ({ stopReason: 'end_turn' as const }), {
              initialize: () => ({
                protocolVersion: PROTOCOL_VERSION,
                agentInfo: { name: 'Loop Guard', version: '1.5.14' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
              }),
              newSession: () => ({ sessionId: `s-${currentBoot}`, configOptions: modelOptions }),
              closeSession: () => ({}),
            });
            const wire = acpMemoryWire(app);
            wires.push(wire);
            return {
              streams: wire.streams,
              workspace: {
                runId: path.basename(home),
                rootDir: dirRoot,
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
            for (const w of wires) w.connection.close();
          },
        };
      },
    });

    const first = await pool.acquire({
      executable,
      sourceDigest: 'c'.repeat(64),
      executableVersion: '1.5.14',
      homeRoot: profilesDir,
    });
    expect(first).not.toBeNull();
    first!.release();
    expect(bootCount).toBe(1);

    triggerBoot1Stale = true;
    await expect(
      pool.acquire({
        executable,
        sourceDigest: 'c'.repeat(64),
        executableVersion: '1.5.14',
        homeRoot: profilesDir,
      }),
    ).rejects.toThrow('cli-acp-executable-source-changed');

    expect(bootCount).toBe(2);
    expect(pool.size).toBe(0);
    for (const dir of bootedHomes) {
      await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('disposes all parked sessions in warm host sessionPool on evict/dispose and tracks per-binary image negative cache', async () => {
    const fx = await createWarmPoolFixture();
    const lease = await fx.hostPool.acquire({
      executable: fx.executable,
      sourceDigest: 'b'.repeat(64),
      executableVersion: '1.5.8',
      configRef: fx.source,
      homeRoot: path.join(root, 'profiles'),
    });
    expect(lease).not.toBeNull();

    // Verify per-binary image capability negative cache isolation
    const sameBinaryKey = lease!.binaryKey;
    const otherDigestKey = computeAcpBinaryKey(await fs.realpath(fx.executable), 'd'.repeat(64));
    expect(isImageCapabilityKnownUnsupported(sameBinaryKey)).toBe(false);
    expect(isImageCapabilityKnownUnsupported(otherDigestKey)).toBe(false);
    markImageCapabilityUnsupported(sameBinaryKey);
    expect(isImageCapabilityKnownUnsupported(sameBinaryKey)).toBe(true);
    expect(isImageCapabilityKnownUnsupported(otherDigestKey)).toBe(false);

    // Park a real router session handle + fake MCP HTTP listener in the warm host's sessionPool
    const openHandle = await lease!.router.openSession(
      {
        request: { cwd: lease!.warmHome, mcpServers: [] },
        expectedMcpServerName: null,
        onUpdate: () => {},
      },
      new AbortController().signal,
    );
    const mcpClose = vi.fn(async () => {});
    const mcpRebindTurn = vi.fn();
    const revokeBridge = vi.fn();

    const parked = await lease!.sessionPool.park({
      projectPath: root,
      nativeReference: {
        conversationId: 'conv-parked-host-evict',
        originalRequestId: 'req-1',
        taskId: 'task-1',
        attemptId: 'attempt-1',
      },
      configSignature: 'sig-1',
      handle: openHandle,
      mcpHttp: {
        serverUrl: 'http://127.0.0.1:42000/mcp',
        rebindTurn: mcpRebindTurn,
        abortPending: vi.fn(),
        close: mcpClose,
      },
      expectedMcpServerName: null,
      bridgeId: 'bridge-parked-1',
      revokeBridgeSession: revokeBridge,
      committedMessages: [{ role: 'user', content: 'hello' }],
    });
    expect(parked).toBe(true);
    expect(lease!.sessionPool.size).toBe(1);

    // Evicting the warm host must dispose the sessionPool, retiring handle + closing MCP + revoking bridge!
    await lease!.evict(new Error('synthetic-host-evict'));
    lease!.release();

    expect(lease!.sessionPool.size).toBe(0);
    expect(mcpClose).toHaveBeenCalledTimes(1);
    expect(revokeBridge).toHaveBeenCalledTimes(1);
    expect(fx.closedSessions).toContain(openHandle.sessionId);

    // disposeAntigravityAcpHostPool resets the negative cache
    await disposeAntigravityAcpHostPool();
    expect(isImageCapabilityKnownUnsupported(sameBinaryKey)).toBe(false);
  });
});
