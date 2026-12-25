import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { methods, type SessionConfigOption } from '@agentclientprotocol/sdk';
import type { ModelConfig, ModelRetryStatusEvent } from '@closure/shared-contracts';
import { DEFAULT_TRANSIENT_RETRY_DELAYS_MS } from '@closure/model-protocols';

const state = vi.hoisted(() => ({
  config: undefined as ModelConfig | undefined,
  home: `${process.env.TEMP ?? process.cwd()}/closure-unified-retry-acp-bootstrap`,
}));

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP ?? os.tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => state.config,
}));
vi.mock('../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: (identity: { custom?: string }) => identity.custom,
}));
vi.mock('../main/ipc/agentImageParts', () => ({
  resolveImageParts: async (messages: unknown) => messages,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedHostContextOneShot: vi.fn(() => {
    throw new Error('unexpected native routing');
  }),
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => state.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

import {
  _setGatewayRetryPolicyForTest,
  handleGenerateText,
  handleGenerateTextStream,
} from '../main/ipc/modelGatewayIpc';
import { _resetBreakerForTest } from '@closure/shell-core/ipc/circuitBreaker';
import { runWithModelRetryObserver } from '@closure/shell-core/model/modelRetryContext';
import { createAntigravityAcpAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapter';
import { disposeAntigravityAcpHostPool } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHostPool';
import { resetAcpSchedulersForTest } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpScheduler';
import { createAgyBridgeRegistry } from '../main/ipc/agyBridge';
import {
  bindPreparedReleaseValidation,
  registerNativeReleaseValidation,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeReleaseGuard';
import { acpAgent, acpInput, acpMemoryWire } from './antigravityAcpFixture';

function okJsonResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      id: 'resp-ok',
      model: 'test-model',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('Direct HTTP gateway unified 7-step retry & live retry event propagation', () => {
  beforeEach(() => {
    _resetBreakerForTest();
    state.config = {
      keys: [
        {
          id: 'k1',
          name: 'Primary HTTP',
          protocol: 'openai-compatible',
          baseUrl: 'https://primary.test.invalid',
          apiKey: 'sk-synthetic',
          models: [{ id: 'test-model', capability: 'text', enabled: true }],
        },
      ],
    } as ModelConfig;
  });

  afterEach(() => {
    _setGatewayRetryPolicyForTest(null);
    _resetBreakerForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('retries 503 with exact 7-step schedule, emits live ModelRetryStatusEvent, and succeeds without tripping breaker mid-retry', async () => {
    const delays: number[] = [];
    const retryEvents: ModelRetryStatusEvent[] = [];
    _setGatewayRetryPolicyForTest({
      delaysMs: DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      if (calls <= 4) {
        return new Response(JSON.stringify({ error: { message: 'service unavailable' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return okJsonResponse('recovered after 4 retries');
    });

    const res = await runWithModelRetryObserver(
      { scope: 'chat', targetId: 's-http-1', onRetry: (e) => retryEvents.push(e) },
      () =>
        handleGenerateText({
          ref: { keyId: 'k1', modelId: 'test-model' },
          request: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] },
        }),
    );

    expect(res.text).toBe('recovered after 4 retries');
    expect(calls).toBe(5);
    expect(delays).toEqual([0, 3_000, 5_000, 10_000]);
    expect(retryEvents).toHaveLength(4);
    expect(retryEvents[0]).toMatchObject({
      attempt: 1,
      maxRetries: 7,
      delayMs: 0,
      reasonCode: 'http-5xx',
      scope: 'chat',
      targetId: 's-http-1',
    });
  });

  it('never retries HTTP 401 auth errors (throws on attempt 1)', async () => {
    _setGatewayRetryPolicyForTest({
      delaysMs: DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
      sleep: async () => {},
    });
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: 'unauthorized' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    });

    await expect(
      handleGenerateText({
        ref: { keyId: 'k1', modelId: 'test-model' },
        request: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] },
      }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it('stops retrying streaming calls once any visible text chunk has been emitted', async () => {
    _setGatewayRetryPolicyForTest({
      delaysMs: DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
      sleep: async () => {},
    });
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      const stream = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          ctrl.enqueue(
            new TextEncoder().encode(
              'data: {"id":"1","choices":[{"index":0,"delta":{"content":"first chunk"}}]}\n\n',
            ),
          );
          await new Promise((r) => setTimeout(r, 15));
          ctrl.error(new Error('socket hang up'));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const deltas: string[] = [];
    await expect(
      handleGenerateTextStream(
        {
          ref: { keyId: 'k1', modelId: 'test-model' },
          request: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] },
        },
        undefined,
        (d) => {
          if (d.type === 'text') deltas.push(d.delta);
        },
      ),
    ).rejects.toThrow();
    expect(deltas.join('')).toContain('first chunk');
    expect(calls).toBe(1);
  });

  it('keeps gateway-layer runDirectGatewayRetry at 0 retries when hasNativeContext=true (never reuses native preparation/accounting)', async () => {
    const retryEvents: ModelRetryStatusEvent[] = [];
    _setGatewayRetryPolicyForTest({
      delaysMs: [0, 10, 20],
      sleep: async () => {},
    });
    const nativeCtx = { context: { messages: [] } };

    // 1. Native context + HTTP 400 location-unsupported -> 0 gateway retries (handled at wrapModelsForAdmission with fresh attemptId)
    let locCalls = 0;
    vi.stubGlobal('fetch', async () => {
      locCalls += 1;
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            status: 'FAILED_PRECONDITION',
            message: 'User location is not supported for the API use.',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    });

    await expect(
      runWithModelRetryObserver(
        { scope: 'chat', targetId: 'native-loc-0', onRetry: (e) => retryEvents.push(e) },
        () =>
          handleGenerateText(
            {
              ref: { keyId: 'k1', modelId: 'test-model' },
              request: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] },
            },
            undefined,
            undefined,
            nativeCtx,
          ),
      ),
    ).rejects.toThrow(/User location is not supported/i);
    expect(locCalls).toBe(1);
    expect(retryEvents).toHaveLength(0);

    // 2. Native context + HTTP 503 -> 0 direct retries (exclusively owned by pi-durable, zero stacking)
    let calls503 = 0;
    vi.stubGlobal('fetch', async () => {
      calls503 += 1;
      return new Response(JSON.stringify({ error: { message: 'service unavailable' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    });

    await expect(
      handleGenerateText(
        {
          ref: { keyId: 'k1', modelId: 'test-model' },
          request: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] },
        },
        undefined,
        undefined,
        nativeCtx,
      ),
    ).rejects.toThrow();
    expect(calls503).toBe(1);
  });

  it('retries location-unsupported inside non-native runFallbackLoop before advancing to fallback model (non-streaming + streaming, respecting producedDelta)', async () => {
    state.config = {
      keys: [
        {
          id: 'k1',
          name: 'Primary HTTP',
          protocol: 'openai-compatible',
          baseUrl: 'https://primary.test.invalid',
          apiKey: 'sk-synthetic',
          models: [{ id: 'test-model', capability: 'text', enabled: true }],
        },
        {
          id: 'k2',
          name: 'Fallback HTTP',
          protocol: 'openai-compatible',
          baseUrl: 'https://fallback.test.invalid',
          apiKey: 'sk-fallback',
          models: [{ id: 'fallback-model', capability: 'text', enabled: true }],
        },
      ],
    } as ModelConfig;

    const retryEvents: ModelRetryStatusEvent[] = [];
    const fallbackSwitches: Array<{
      from: { keyId: string };
      to?: { keyId: string };
      reason: string;
    }> = [];
    _setGatewayRetryPolicyForTest({
      delaysMs: [0, 5],
      sleep: async () => {},
    });

    let primaryCalls = 0;
    let fallbackCalls = 0;
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://primary.test.invalid')) {
        primaryCalls += 1;
        return new Response(
          JSON.stringify({
            error: {
              code: 400,
              status: 'FAILED_PRECONDITION',
              message: 'User location is not supported for the API use.',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      fallbackCalls += 1;
      return okJsonResponse('rescued by fallback model');
    });

    const result = await runWithModelRetryObserver(
      { scope: 'chat', targetId: 'fb-loc-1', onRetry: (e) => retryEvents.push(e) },
      () =>
        handleGenerateText(
          {
            ref: { keyId: 'k1', modelId: 'test-model' },
            fallbacks: [{ ref: { keyId: 'k2', modelId: 'fallback-model' } }],
            request: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] },
          },
          undefined,
          (ev) => fallbackSwitches.push(ev),
        ),
    );

    // Primary exhausted 1 initial + 2 retries = 3 attempts, then advanced to k2
    expect(result.text).toBe('rescued by fallback model');
    expect(result.modelRef).toEqual({ keyId: 'k2', modelId: 'fallback-model' });
    expect(primaryCalls).toBe(3);
    expect(fallbackCalls).toBe(1);
    expect(retryEvents).toHaveLength(2);
    expect(result.fallbackTrace).toEqual([
      { keyId: 'k1', modelId: 'test-model', reason: 'location-unsupported' },
    ]);
    expect(fallbackSwitches[0]).toMatchObject({
      from: { keyId: 'k1', modelId: 'test-model' },
      to: { keyId: 'k2', modelId: 'fallback-model' },
      reason: 'location-unsupported',
    });

    // Streaming fallback loop: primary emits chunk then errors -> producedDelta blocks BOTH retry & fallback
    let streamPrimaryCalls = 0;
    let streamFallbackCalls = 0;
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://primary.test.invalid')) {
        streamPrimaryCalls += 1;
        const stream = new ReadableStream<Uint8Array>({
          async pull(ctrl) {
            ctrl.enqueue(
              new TextEncoder().encode(
                'data: {"id":"1","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n',
              ),
            );
            await new Promise((r) => setTimeout(r, 10));
            ctrl.error(new Error('User location is not supported for the API use.'));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      streamFallbackCalls += 1;
      return okJsonResponse('must not be called');
    });

    const deltas: string[] = [];
    await expect(
      handleGenerateTextStream(
        {
          ref: { keyId: 'k1', modelId: 'test-model' },
          fallbacks: [{ ref: { keyId: 'k2', modelId: 'fallback-model' } }],
          request: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] },
        },
        undefined,
        (d) => {
          if (d.type === 'text') deltas.push(d.delta);
        },
      ),
    ).rejects.toThrow();
    expect(deltas.join('')).toContain('partial');
    expect(streamPrimaryCalls).toBe(1);
    expect(streamFallbackCalls).toBe(0);
  });
});

describe('Antigravity ACP adapter unified 7-step retry & 0-chunk invariant', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-acp-retry-'));
    state.home = path.join(root, 'home');
    await fs.mkdir(state.home, { recursive: true });
  });

  afterEach(async () => {
    await disposeAntigravityAcpHostPool();
    resetAcpSchedulersForTest();
    state.home = '';
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('retries cli-acp-empty-degenerated-turn up to recovery with exact schedule and emits onRetry, but stops immediately if visible text was emitted', async () => {
    const executable = path.join(root, 'synthetic-agy.exe');
    await fs.writeFile(executable, 'ACP_RETRY_BIN', { mode: 0o755 });
    const registry = createAgyBridgeRegistry({ warn: () => {} });
    const delays: number[] = [];
    const retryEvents: ModelRetryStatusEvent[] = [];
    const modelOptions: SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'synthetic-model',
        options: [{ name: 'Synthetic', value: 'synthetic-model' }],
      },
    ];

    let promptCalls = 0;
    const wires: ReturnType<typeof acpMemoryWire>[] = [];
    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      homeRoot: path.join(root, 'profiles'),
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: 'synthetic' }),
      retryDelaysMs: DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
      retrySleep: async (ms) => {
        delays.push(ms);
      },
      prepareLaunch: async () => ({
        executable,
        sourceDigest: 'b'.repeat(64),
        assertCurrent: async () => {},
        configure: () => {},
        async start(opts) {
          const baseRoot =
            typeof opts === 'string' ? opts : (opts?.rootDir ?? path.join(root, 'profiles'));
          const runDir = path.join(baseRoot, `run-${wires.length}`);
          await fs.mkdir(runDir, { recursive: true });
          const app = acpAgent(
            async ({ params, client }) => {
              promptCalls += 1;
              if (promptCalls === 1) {
                // Real ACP empty degenerated turn (zero visible text + invalid output banner)
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: '\n⚠ Model produced invalid output.\n' },
                  },
                });
                return { stopReason: 'end_turn' };
              }
              if (promptCalls === 2) {
                // Real ACP network issue warning banner
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: {
                      type: 'text',
                      text: '\n⚠ There was a network issue connecting to the server, please try again.\n',
                    },
                  },
                });
                return { stopReason: 'end_turn' };
              }
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'ACP recovered reply' },
                },
              });
              return { stopReason: 'end_turn' };
            },
            {
              newSession: () => ({
                sessionId: `sess-${wires.length}`,
                configOptions: modelOptions,
              }),
            },
          ).onRequest(methods.agent.session.setConfigOption, () => ({
            configOptions: modelOptions,
          }));
          const wire = acpMemoryWire(app);
          wires.push(wire);
          return {
            streams: wire.streams,
            workspace: {
              runId: `r-${wires.length}`,
              rootDir: baseRoot,
              runDir,
              geminiDir: path.join(runDir, 'gemini'),
              cwdDir: runDir,
              logFile: path.join(runDir, 'acp.log'),
              markerFile: path.join(runDir, '.closure-agy-ephemeral'),
              cleanup: async () => {
                await fs.rm(runDir, { recursive: true, force: true });
              },
            },
            close: async () => {
              wire.connection.close();
              await fs.rm(runDir, { recursive: true, force: true });
            },
          };
        },
        finishProcesses: async () => {},
        close: async () => {
          for (const w of wires) w.connection.close();
        },
      }),
    });

    try {
      const prepared = await adapter.prepareTurn!({
        protocol: 'antigravity-cli',
        executable,
        modelId: 'synthetic-model',
      });
      const turnInput = acpInput({
        executable,
        projectPath: root,
        sessionId: 'acp-retry-session-1',
        mode: 'text-only',
        tools: [],
      });
      const turnCallbacks = {
        onVisibleRound: () => {},
        onUsage: () => {},
        onDelta: () => {},
        onInputMediaAccess: async () => {},
        onRetry: (evt: ModelRetryStatusEvent) => retryEvents.push(evt),
        onAssistant: async () => [],
      };
      const releaseGuard = registerNativeReleaseValidation(
        prepared,
        turnInput,
        turnCallbacks,
        async () => {},
      );
      const unbind = bindPreparedReleaseValidation(prepared, prepared, turnInput, turnCallbacks);
      try {
        const completion = await prepared.run(turnInput, turnCallbacks);
        expect(completion.text).toBe('ACP recovered reply');
        expect(promptCalls).toBe(3);
        expect(delays).toEqual([0, 3_000]);
        expect(retryEvents).toHaveLength(2);
        expect(retryEvents[0]).toMatchObject({
          attempt: 1,
          maxRetries: 7,
          delayMs: 0,
          reasonCode: 'acp-empty-turn',
          protocol: 'antigravity-cli',
        });
        expect(retryEvents[1]).toMatchObject({
          attempt: 2,
          maxRetries: 7,
          delayMs: 3_000,
          reasonCode: 'acp-network',
          protocol: 'antigravity-cli',
        });
      } finally {
        unbind();
        releaseGuard();
        await prepared.close();
      }
    } finally {
      registry.disposeAll();
    }
  });

  it('auto-retries cli-acp-location-unsupported when zero visible text was emitted and surfaces cli-acp-location-unsupported if exhausted', async () => {
    const executable = path.join(root, 'synthetic-agy-loc.exe');
    await fs.writeFile(executable, 'ACP_LOC_RETRY_BIN', { mode: 0o755 });
    const registry = createAgyBridgeRegistry({ warn: () => {} });
    const modelOptions: SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'synthetic-model',
        options: [{ name: 'Synthetic', value: 'synthetic-model' }],
      },
    ];

    const runScenario = async (failAttempts: number, retryDelaysMs: readonly number[]) => {
      const delays: number[] = [];
      const retryEvents: ModelRetryStatusEvent[] = [];
      const emittedDeltas: string[] = [];
      let promptCalls = 0;
      const wires: ReturnType<typeof acpMemoryWire>[] = [];
      const adapter = createAntigravityAcpAdapter({
        registry: () => registry,
        homeRoot: path.join(root, `loc-profiles-${failAttempts}`),
        qualify: async () => ({
          toolIsolation: 'verified' as const,
          executableVersion: 'synthetic',
        }),
        retryDelaysMs,
        retrySleep: async (ms) => {
          delays.push(ms);
        },
        prepareLaunch: async () => ({
          executable,
          sourceDigest: 'c'.repeat(64),
          assertCurrent: async () => {},
          configure: () => {},
          async start(opts) {
            const baseRoot =
              typeof opts === 'string'
                ? opts
                : (opts?.rootDir ?? path.join(root, `loc-profiles-${failAttempts}`));
            const runDir = path.join(baseRoot, `run-${wires.length}`);
            await fs.mkdir(runDir, { recursive: true });
            const app = acpAgent(
              async ({ params, client }) => {
                promptCalls += 1;
                if (promptCalls <= failAttempts) {
                  await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: {
                        type: 'text',
                        text: '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n',
                      },
                    },
                  });
                  return { stopReason: 'end_turn' };
                }
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'ACP location jitter recovered' },
                  },
                });
                return { stopReason: 'end_turn' };
              },
              {
                newSession: () => ({
                  sessionId: `loc-sess-${wires.length}`,
                  configOptions: modelOptions,
                }),
              },
            ).onRequest(methods.agent.session.setConfigOption, () => ({
              configOptions: modelOptions,
            }));
            const wire = acpMemoryWire(app);
            wires.push(wire);
            return {
              streams: wire.streams,
              workspace: {
                runId: `loc-r-${wires.length}`,
                rootDir: baseRoot,
                runDir,
                geminiDir: path.join(runDir, 'gemini'),
                cwdDir: runDir,
                logFile: path.join(runDir, 'acp.log'),
                markerFile: path.join(runDir, '.closure-agy-ephemeral'),
                cleanup: async () => {
                  await fs.rm(runDir, { recursive: true, force: true });
                },
              },
              close: async () => {
                wire.connection.close();
                await fs.rm(runDir, { recursive: true, force: true });
              },
            };
          },
          finishProcesses: async () => {},
          close: async () => {
            for (const w of wires) w.connection.close();
          },
        }),
      });
      const prepared = await adapter.prepareTurn!({
        protocol: 'antigravity-cli',
        executable,
        modelId: 'synthetic-model',
      });
      const turnInput = acpInput({
        executable,
        projectPath: root,
        sessionId: `acp-loc-session-${failAttempts}`,
        mode: 'text-only',
        tools: [],
      });
      const turnCallbacks = {
        onVisibleRound: () => {},
        onUsage: () => {},
        onDelta: (field: 'text' | 'reasoning', text: string) => {
          if (field === 'text') emittedDeltas.push(text);
        },
        onInputMediaAccess: async () => {},
        onRetry: (evt: ModelRetryStatusEvent) => retryEvents.push(evt),
        onAssistant: async () => [],
      };
      const releaseGuard = registerNativeReleaseValidation(
        prepared,
        turnInput,
        turnCallbacks,
        async () => {},
      );
      const unbind = bindPreparedReleaseValidation(prepared, prepared, turnInput, turnCallbacks);
      try {
        const completion = await prepared.run(turnInput, turnCallbacks);
        return { completion, promptCalls, delays, retryEvents, emittedDeltas };
      } catch (error) {
        return { error, promptCalls, delays, retryEvents, emittedDeltas };
      } finally {
        unbind();
        releaseGuard();
        await prepared.close();
      }
    };

    try {
      // 1. Transient proxy location jitter on attempts 1 & 2 auto-recovers on attempt 3 with zero leaked warning prose
      const recovered = await runScenario(2, DEFAULT_TRANSIENT_RETRY_DELAYS_MS);
      expect(recovered.error).toBeUndefined();
      expect(recovered.completion?.text).toBe('ACP location jitter recovered');
      expect(recovered.promptCalls).toBe(3);
      expect(recovered.delays).toEqual([0, 3_000]);
      expect(recovered.retryEvents).toHaveLength(2);
      expect(recovered.retryEvents[0]).toMatchObject({
        attempt: 1,
        maxRetries: 7,
        delayMs: 0,
        protocol: 'antigravity-cli',
      });
      expect(recovered.emittedDeltas.join('')).toBe('ACP location jitter recovered');
      expect(recovered.emittedDeltas.join('')).not.toContain('FAILED_PRECONDITION');

      // 2. Exhausted retries surface cli-acp-location-unsupported cleanly with zero visible output
      const exhausted = await runScenario(5, [0]);
      expect(exhausted.completion).toBeUndefined();
      expect(exhausted.promptCalls).toBe(2);
      expect(exhausted.delays).toEqual([0]);
      expect(exhausted.emittedDeltas).toEqual([]);
      expect(exhausted.error).toMatchObject({
        code: 'cli-acp-location-unsupported',
        retryable: true,
      });
    } finally {
      registry.disposeAll();
    }
  });
});
