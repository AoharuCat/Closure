import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  agent,
  methods,
  PROTOCOL_VERSION,
  RequestError,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import { agent as uAgent, methods as uMethods } from '@agentclientprotocol/sdk/unstable';
import * as sc from '@closure/shared-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { prepareAgyAcpLaunch } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpLaunch';

const isolated = vi.hoisted(() => ({ home: `${process.env.TEMP ?? process.cwd()}/closure-res` }));
vi.mock('node:os', async (orig) => {
  const actual = await orig<typeof import('node:os')>();
  const homedir = () => isolated.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('@closure/storage-engine/db/sqliteVecVectorStore', () => ({
  SqliteVecVectorStore: { open: vi.fn() },
}));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
import { createAgyBridgeRegistry } from '../main/ipc/agyBridge';
import * as ad from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapter';
import * as cli from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpClient';
import * as hp from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHostPool';
import { AntigravityAcpOutputFilter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpOutputFilter';
import { resetAcpSchedulersForTest } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpScheduler';
import * as sp from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpSessionPool';
import * as tn from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { NativeExternalTurn } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import * as guard from '@closure/pi-runtime-host/runtime/cliBridge/nativeReleaseGuard';
import { runWithModelRetryObserver } from '@closure/shell-core/model/modelRetryContext';
import type { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { acpAgent, acpInput, acpMemoryWire } from './antigravityAcpFixture';

type ResCbs = sc.CliTurnCallbacks & { onAttemptDiscarded?: () => void };
type PClient = Parameters<Parameters<typeof acpAgent>[0]>[0]['client'];
let root = '';
const leases: sc.CliPreparedTurn[] = [];
const registries: ReturnType<typeof createAgyBridgeRegistry>[] = [];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-acp-res-'));
  isolated.home = path.join(root, 'home');
  await fs.mkdir(isolated.home, { recursive: true });
});
afterEach(async () => {
  try {
    while (leases.length) await leases.pop()!.close();
    await hp.disposeAntigravityAcpHostPool();
    resetAcpSchedulersForTest();
    while (registries.length) registries.pop()!.disposeAll();
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    isolated.home = '';
  }
});

const LEVELS = ['xhigh', 'high', 'medium', 'low'];
const UNAVAIL = '\n⚠ Model unavailable\n⚠ Model unavailable\n';
const WARMUP_KEY = 'Literary studio session handshake';
const cbs = (o: Partial<ResCbs> = {}): ResCbs => ({
  onDelta: vi.fn(),
  onUsage: vi.fn(),
  onVisibleRound: vi.fn(),
  onInputMediaAccess: vi.fn(),
  onAssistant: vi.fn(async () => []),
  ...o,
});
const turnBase = () => ({
  assertCurrent: async () => {},
  selectModel: false,
  profileMcp: false,
  cwd: root,
});
const opt = (id: string, cur: string, vals: string[]): SessionConfigOption => ({
  id,
  name: id,
  type: 'select',
  currentValue: cur,
  options: vals.map((v) => ({ name: v, value: v })),
});
const neonCfg = (lv = 'xhigh') => [
  opt('model', 'gemini-4-neon', ['gemini-4-neon']),
  opt('thought_level', lv, LEVELS),
];
const pText = (p: ReadonlyArray<{ type: string; text?: string }>) =>
  p.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('\n');
const emit = (c: PClient, sessionId: string, text: string) =>
  c.notify(methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  });
const emitThought = (c: PClient, sessionId: string, text: string) =>
  c.notify(methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } },
  });
const fakeLaunch =
  (start: Awaited<ReturnType<typeof prepareAgyAcpLaunch>>['start']): typeof prepareAgyAcpLaunch =>
  async (executable) => ({
    executable,
    sourceDigest: 'd1',
    assertCurrent: async () => {},
    configure: () => {},
    finishProcesses: async () => {},
    start,
    close: async () => {},
  });

describe('AGY ACP protocol compatibility, output filter & warmup', () => {
  it('sends forceAllToolsEager in session/new._meta and handles session/fork + -32601', async () => {
    let seenMeta: unknown;
    const sig = new AbortController().signal;
    const appOk = uAgent({ name: 'fork-ok' })
      .onRequest(uMethods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION }))
      .onRequest(
        uMethods.agent.session.new,
        ({ params }) => ((seenMeta = params._meta), { sessionId: 'sess-1' }),
      )
      .onRequest(uMethods.agent.session.fork, ({ params }) => ({
        sessionId: `${params.sessionId}:forked`,
      }))
      .onRequest(uMethods.agent.session.prompt, async ({ client, params }) => {
        await emit(client as never, params.sessionId, 'ok');
        return { stopReason: 'end_turn' };
      });
    const res = await tn
      .createAntigravityAcpTurn({
        ...turnBase(),
        streams: acpMemoryWire(appOk).streams,
        input: acpInput(),
        callbacks: cbs(),
      })
      .run([]);
    expect(res.text).toBe('ok');
    expect(seenMeta).toEqual({
      disableBuiltInTools: true,
      antigravity: { forceAllToolsEager: true },
    });

    const cOk = new cli.AntigravityAcpClient(acpMemoryWire(appOk).streams, () => {});
    await cOk.initialize(sig);
    await cOk.newSession({ cwd: root, mcpServers: [] }, sig);
    expect((await cOk.forkSession('sess-1', 'msg-9', sig))?.sessionId).toBe('sess-1:forked');
    cOk.close();

    const appOld = uAgent({ name: 'fork-old' })
      .onRequest(uMethods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION }))
      .onRequest(uMethods.agent.session.fork, () => {
        throw RequestError.methodNotFound('session/fork');
      });
    const cOld = new cli.AntigravityAcpClient(acpMemoryWire(appOld).streams, () => {});
    await cOld.initialize(sig);
    expect(await cOld.forkSession('sess-1', undefined, sig)).toBeNull();
    cOld.close();
  });

  it('handles Model unavailable jitter vs consecutive failure and warmupProbeActive buffering', () => {
    const emitted: string[] = [];
    const attempts: number[] = [];
    const filter = new AntigravityAcpOutputFilter({
      onEmit: (t) => emitted.push(t),
      onApiErrorAttempt: (a) => attempts.push(a),
    });
    filter.push('Model unavailable\n');
    expect(emitted).toEqual([]);
    expect(attempts).toHaveLength(1);
    filter.push('Normal story prose.\n');
    expect(emitted.join('')).toContain('Normal story prose.');
    filter.push('⚠ Model unavailable\n');
    expect(attempts).toHaveLength(2);
    expect(() => filter.push('⚠ Model unavailable\n')).toThrowError(tn.AntigravityAcpSilentError);

    const wOut: string[] = [];
    const wf = new AntigravityAcpOutputFilter({
      onEmit: (t) => wOut.push(t),
      warmupProbeActive: true,
    });
    wf.push('Warmup ack line.');
    wf.flush();
    expect(wOut).toEqual([]);
    expect(wf.consumeWarmupBufferedText()).toBe('Warmup ack line.');
  });

  it('runs warmup probes without polluting session pool & stops early on warmup refusal', async () => {
    const seen: string[] = [];
    const deltas: string[] = [];
    const usageIds: string[] = [];
    const sig = new AbortController().signal;
    const router = new cli.AntigravityAcpConnectionRouter(
      acpMemoryWire(
        uAgent({ name: 'warmup-ok' })
          .onRequest(uMethods.agent.initialize, () => ({
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: { sessionCapabilities: { close: {} } },
          }))
          .onRequest(uMethods.agent.session.new, () => ({ sessionId: 'warm-s1' }))
          .onRequest(uMethods.agent.session.close, () => ({}))
          .onRequest(uMethods.agent.session.prompt, async ({ client, params }) => {
            seen.push(pText(params.prompt as Array<{ type: string; text?: string }>));
            await emit(client as never, params.sessionId, seen.length <= 2 ? 'Ready.' : 'Main.');
            return {
              stopReason: 'end_turn',
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            };
          }),
      ).streams,
    );
    await router.initialize(sig);
    let warmed = false;
    const res = await tn
      .createAntigravityAcpTurn({
        ...turnBase(),
        router,
        input: acpInput({ messages: [{ role: 'user', content: 'Write chapter 1.' }] }),
        callbacks: cbs({
          onDelta: (_f, t) => deltas.push(t),
          onUsage: (_u, i) => usageIds.push(i),
        }),
        keepAliveSessionOnSuccess: true,
        warmupProbePolicy: { enabled: true, rounds: 2, prompts: ['Warmup 1', 'Warmup 2'] },
        onWarmupCompleted: () => void (warmed = true),
      })
      .run([]);
    expect([
      warmed,
      seen.length,
      deltas.join(''),
      usageIds.some((id) => id.includes(':acp:warmup')),
    ]).toEqual([true, 3, 'Main.', true]);
    expect(res.keptAliveSession?.turnCommittedMessages).toEqual([
      { role: 'assistant', content: 'Main.' },
    ]);

    const pool = sp.createAntigravityAcpSessionPool();
    const sBase = {
      modelId: 'synthetic-model',
      system: 'sys',
      mode: 'text-only' as const,
      cwd: root,
    };
    const key = {
      projectPath: root,
      nativeReference: acpInput().nativeReference,
      configSignature: sp.computeAcpSessionConfigSignature({ ...sBase, tools: [] }),
      baseConfigSignature: sp.computeAcpSessionBaseConfigSignature(sBase),
    };
    const committed = [
      { role: 'user' as const, content: 'Write chapter 1.' },
      ...res.keptAliveSession!.turnCommittedMessages,
    ];
    await pool.park({
      ...key,
      exposedTools: [],
      handle: res.keptAliveSession!.handle,
      expectedMcpServerName: null,
      bridgeId: 'b-1',
      revokeBridgeSession: () => {},
      committedMessages: committed,
      warmedUp: true,
    });
    const reused = await pool.checkout({
      ...key,
      tools: [],
      messages: [...committed, { role: 'user', content: 'Ch 2.' }],
    });
    expect([reused?.warmedUp, reused?.suffixMessages]).toEqual([
      true,
      [{ role: 'user', content: 'Ch 2.' }],
    ]);
    await reused?.cleanup();
    router.close();

    const refusalPrompts: string[] = [];
    const turnRefuse = tn.createAntigravityAcpTurn({
      ...turnBase(),
      streams: acpMemoryWire(
        acpAgent(async ({ client, params }) => {
          refusalPrompts.push(pText(params.prompt as Array<{ type: string; text?: string }>));
          await emit(client, params.sessionId, "I'm sorry, I cannot fulfill this request.");
          return { stopReason: 'end_turn' };
        }),
      ).streams,
      input: acpInput({ messages: [{ role: 'user', content: 'HEAVY MAIN PROMPT' }] }),
      callbacks: cbs(),
      warmupProbePolicy: { enabled: true, prompts: ['Warmup check'] },
    });
    await expect(turnRefuse.run([])).rejects.toBeInstanceOf(tn.AntigravityAcpWarmupRefusedError);
    expect(refusalPrompts).toHaveLength(1);
    expect(refusalPrompts[0]).not.toContain('HEAVY MAIN PROMPT');
  });
});

describe('AGY ACP adapter draft retry, tool red line & thought downgrade', () => {
  async function runScenario(opts: {
    onPrompt: (ctx: {
      model: string;
      text: string;
      client: PClient;
      sessionId: string;
      bridge?: import('@closure/shell-core/core/l3RuntimePorts').L3BridgeSessionRecord;
    }) => Promise<void>;
    input?: Partial<sc.CliTurnInput> & ad.AntigravityAcpResilienceTurnInputExt;
    callbacks?: Partial<ResCbs>;
    adapterDeps?: Partial<ad.AntigravityAcpAdapterOptions>;
  }) {
    const executable = path.join(root, `agy-${Math.random().toString(36).slice(2)}.exe`);
    await fs.writeFile(executable, 'FAKE', { mode: 0o755 });
    const registry = createAgyBridgeRegistry();
    registries.push(registry);
    let seq = 0;
    let bridge: import('@closure/shell-core/core/l3RuntimePorts').L3BridgeSessionRecord | undefined;
    const log: Array<{ model: string; text: string }> = [];
    const adapter = ad.createAntigravityAcpAdapter({
      registry: () => registry,
      homeRoot: root,
      coldMcpToolsListWaitMs: 0,
      qualify: async () => ({ toolIsolation: 'verified', executableVersion: '1.5.30' }),
      prepareLaunch: fakeLaunch(async () => {
        let lv = 'xhigh';
        const wire = acpMemoryWire(
          agent({ name: 'scenario' })
            .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION }))
            .onRequest(methods.agent.session.new, () => ({
              sessionId: `s-${++seq}`,
              configOptions: neonCfg(lv),
              models: {
                currentModelId: `gemini-4-neon-${lv}`,
                availableModels: LEVELS.map((v) => ({ modelId: `gemini-4-neon-${v}` })),
              },
            }))
            .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
              if (params.configId === 'thought_level' && typeof params.value === 'string')
                lv = params.value;
              return { configOptions: neonCfg(lv) };
            })
            .onRequest(methods.agent.session.close, () => ({}))
            .onRequest(methods.agent.session.prompt, async ({ client, params }) => {
              const text = pText(params.prompt as Array<{ type: string; text?: string }>);
              const model = `gemini-4-neon-${lv}`;
              log.push({ model, text });
              await opts.onPrompt({ model, text, client, sessionId: params.sessionId, bridge });
              return { stopReason: 'end_turn' };
            }),
        );
        return { pid: 200 + seq, streams: wire.streams, close: async () => wire.eof() };
      }),
      observeBridge: (r) => void (bridge = r),
      retryDelaysMs: [0, 0, 0, 0],
      retrySleep: async () => {},
      ...opts.adapterDeps,
    });
    const turnInput = {
      ...acpInput({ executable, modelId: 'gemini-4-neon-xhigh', projectPath: root, ...opts.input }),
    };
    const callbacks = cbs(opts.callbacks);
    const prepared = await adapter.prepareTurn!(
      { protocol: turnInput.protocol, executable, modelId: turnInput.modelId },
      turnInput.signal,
    );
    leases.push(prepared);
    guard.registerNativeReleaseValidation(prepared, turnInput, callbacks, async () => {});
    guard.bindPreparedReleaseValidation(prepared, prepared, turnInput, callbacks);
    return { run: () => prepared.run(turnInput, callbacks), log };
  }

  it('retries uncommitted mid-stream pure-text drops up to 3 times and stops after cap', async () => {
    const discarded = vi.fn();
    let calls = 0;
    const ok = await runScenario({
      callbacks: { onAttemptDiscarded: discarded },
      onPrompt: async ({ client, sessionId }) => {
        calls += 1;
        await emit(client, sessionId, `draft-${calls}${calls <= 3 ? UNAVAIL : ''}`);
      },
    });
    expect([(await ok.run()).text, calls, discarded.mock.calls.length]).toEqual(['draft-4', 4, 3]);

    let capCalls = 0;
    const cap = await runScenario({
      callbacks: { onAttemptDiscarded: vi.fn() },
      onPrompt: async ({ client, sessionId }) => {
        capCalls += 1;
        await emit(client, sessionId, `partial${UNAVAIL}`);
      },
    });
    await expect(cap.run()).rejects.toThrowError(/cli-acp-model-unavailable/);
    expect(capCalls).toBe(4);
  });

  it('never replays once a tool side effect is dispatched', async () => {
    let toolDispatches = 0;
    let prompts = 0;
    const s = await runScenario({
      input: {
        mode: 'closure-tools',
        tools: [{ id: 'side_effect_tool', description: 'w', parametersJson: { type: 'object' } }],
      },
      callbacks: {
        onAssistant: async (b) => {
          toolDispatches += b.toolCalls.length;
          return b.toolCalls.map((c) => ({
            id: c.id,
            name: c.name,
            output: 'ok',
            isError: false,
          }));
        },
      },
      onPrompt: async ({ client, sessionId, bridge }) => {
        prompts += 1;
        await bridge!.nativeDispatch!('call-1', 'side_effect_tool', { ok: true });
        await emit(client, sessionId, UNAVAIL);
      },
    });
    await expect(s.run()).rejects.toThrowError(/cli-acp-model-unavailable/);
    expect([toolDispatches, prompts]).toEqual([1, 1]);
  });

  it('downgrades thought_level within same family on refusal & never on network error', async () => {
    expect(LEVELS.map((l) => tn.resolveLowerThoughtLevelModelId(`gemini-4-neon-${l}`))).toEqual([
      'gemini-4-neon-high',
      'gemini-4-neon-medium',
      'gemini-4-neon-low',
      undefined,
    ]);
    const discarded = vi.fn();
    const s = await runScenario({
      callbacks: { onAttemptDiscarded: discarded },
      onPrompt: async ({ model, text, client, sessionId }) => {
        if (text.includes(WARMUP_KEY) || text.includes('Style calibration'))
          return void (await emit(client, sessionId, 'Ready.'));
        await emit(
          client,
          sessionId,
          model === 'gemini-4-neon-xhigh'
            ? "I'm sorry, I cannot assist with that request."
            : 'Downgraded scene.',
        );
      },
    });
    expect([(await s.run()).text, discarded.mock.calls.length, s.log[0]?.model]).toEqual([
      'Downgraded scene.',
      1,
      'gemini-4-neon-xhigh',
    ]);
    expect([
      s.log.some((p) => p.model === 'gemini-4-neon-high'),
      s.log[0]?.text.includes(WARMUP_KEY),
      s.log.some((p) => p.text.includes(WARMUP_KEY)),
    ]).toEqual([true, false, true]);

    let netCalls = 0;
    const net = await runScenario({
      onPrompt: async ({ client, sessionId }) => {
        netCalls += 1;
        await emit(client, sessionId, netCalls === 1 ? UNAVAIL.trimStart() : 'recovered');
      },
    });
    expect((await net.run()).text).toBe('recovered');
    expect([
      net.log.every((p) => p.model === 'gemini-4-neon-xhigh'),
      net.log.every((p) => !p.text.includes(WARMUP_KEY)),
    ]).toEqual([true, true]);
  });

  it('defaults post-text idle timeout to 120s and retries uncommitted pure-text post-text idle timeout cleanly with stream-idle-timeout reasonCode', async () => {
    expect(tn.DEFAULT_ACP_POST_TEXT_IDLE_TIMEOUT_MS).toBe(120_000);

    const discarded = vi.fn();
    const retries: sc.ModelRetryStatusEvent[] = [];
    let calls = 0;
    const s = await runScenario({
      adapterDeps: { postTextIdleTimeoutMs: 70, preTextIdleTimeoutMs: 400 },
      callbacks: {
        onAttemptDiscarded: discarded,
        onRetry: (event) => retries.push(event),
      },
      onPrompt: async ({ client, sessionId }) => {
        calls += 1;
        if (calls === 1) {
          await emit(client, sessionId, 'Stalled partial draft...');
          await new Promise((r) => setTimeout(r, 200));
          return;
        }
        await emit(client, sessionId, 'Clean recovered draft.');
      },
    });
    const completed = await s.run();
    expect(completed.text).toBe('Clean recovered draft.');
    expect(calls).toBe(2);
    expect(discarded).toHaveBeenCalledTimes(1);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.reasonCode).toBe('stream-idle-timeout');
  });

  it('strictly forbids retrying post-text stream idle timeout once a tool call has occurred', async () => {
    const discarded = vi.fn();
    const retries: sc.ModelRetryStatusEvent[] = [];
    let toolDispatches = 0;
    let prompts = 0;
    const s = await runScenario({
      adapterDeps: { postTextIdleTimeoutMs: 70, preTextIdleTimeoutMs: 400 },
      input: {
        mode: 'closure-tools',
        tools: [{ id: 'side_effect_tool', description: 'w', parametersJson: { type: 'object' } }],
      },
      callbacks: {
        onAttemptDiscarded: discarded,
        onRetry: (event) => retries.push(event),
        onAssistant: async (b) => {
          toolDispatches += b.toolCalls.length;
          return b.toolCalls.map((c) => ({
            id: c.id,
            name: c.name,
            output: 'ok',
            isError: false,
          }));
        },
      },
      onPrompt: async ({ client, sessionId, bridge }) => {
        prompts += 1;
        await bridge!.nativeDispatch!('call-post-tool-idle', 'side_effect_tool', { ok: true });
        await emit(client, sessionId, 'Partial post-tool prose...');
        await new Promise((r) => setTimeout(r, 200));
      },
    });
    await expect(s.run()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof tn.AntigravityAcpStreamIdleTimeoutError &&
        err.phase === 'post-text' &&
        err.hadToolCall === true &&
        err.retryable === false,
    );
    expect([toolDispatches, prompts, discarded.mock.calls.length, retries.length]).toEqual([
      1, 1, 0, 0,
    ]);
  });

  it('intercepts silent ⚠ NOT_FOUND (code 404): banner in adapter and retries cleanly instead of committing error text', async () => {
    let calls = 0;
    const retries: sc.ModelRetryStatusEvent[] = [];
    const s = await runScenario({
      callbacks: { onRetry: (event) => retries.push(event) },
      onPrompt: async ({ client, sessionId }) => {
        calls += 1;
        await emit(
          client,
          sessionId,
          calls === 1
            ? '⚠ NOT_FOUND (code 404): Requested entity was not found.\n'
            : 'Recovered story body.',
        );
      },
    });
    expect((await s.run()).text).toBe('Recovered story body.');
    expect(calls).toBe(2);
    expect(retries).toHaveLength(1);
  });

  it('NativeExternalTurn clears old half-draft emitter partial on onAttemptDiscarded during post-text idle retry', async () => {
    const capabilities: sc.CliProviderAdapter['capabilities'] = {
      text: true,
      closureTools: true,
      streaming: true,
      structuredOutput: true,
      vision: false,
      nativeImageInput: 'unsupported',
      toolIsolation: 'verified',
      dynamicTools: 'rebuild',
      roundLimit: 'host-tool-boundary',
      usage: 'turn',
      exactResume: true,
      outputTokenLimit: false,
      thinkingLevels: [],
    };
    const retryEvents: sc.ModelRetryStatusEvent[] = [];
    const adapter: sc.CliProviderAdapter = {
      protocol: 'antigravity-cli',
      capabilities,
      discover: async () => ({
        protocol: 'antigravity-cli',
        status: 'catalog',
        checkedAt: Date.now(),
        models: [],
      }),
      async runTurn(_input, callbacks) {
        const ext = callbacks as sc.CliTurnCallbacks & { onAttemptDiscarded?: () => void };
        callbacks.onDelta('text', 'Stale half-draft that must be discarded');
        ext.onAttemptDiscarded?.();
        callbacks.onRetry?.({
          attempt: 1,
          maxRetries: 3,
          delayMs: 0,
          nextRetryAt: Date.now(),
          reasonCode: 'stream-idle-timeout',
          modelId: 'gemini-4-neon-xhigh',
          protocol: 'antigravity-cli',
        });
        callbacks.onDelta('text', 'Fresh clean answer');
        return { text: 'Fresh clean answer', usageComplete: false };
      },
    };
    const services = {
      beginModelAttemptQueued: vi.fn(async () => ({ attemptId: 'att-draft-1' })),
      markAttemptDispatchingQueued: vi.fn(async () => {}),
      settleModelAttemptQueued: vi.fn(async () => {}),
      clearUnknownPresent: vi.fn(),
    } as unknown as PiGatewayServices;
    const model = {
      api: 'openai-completions',
      provider: 'k-acp',
      id: 'gemini-4-neon-xhigh',
    } as never;
    const carrier = {
      conversationId: '42',
      task: 'task-42',
      phase: 'generation',
      attempt: 1,
      cutoff: '1',
      model: { provider: 'k-acp', modelId: 'gemini-4-neon-xhigh' },
    } as Parameters<NativeExternalTurn['stream']>[3];

    const events: Array<{
      type: string;
      delta?: string;
      partial?: { content: Array<{ type: string; text?: string }> };
      message?: { content: Array<{ type: string; text?: string }> };
    }> = [];
    await runWithModelRetryObserver(
      { scope: 'deep-inquiry', onRetry: (e) => retryEvents.push(e) },
      async () => {
        const turn = new NativeExternalTurn(
          adapter,
          {
            protocol: 'antigravity-cli',
            executable: 'synthetic-agy.exe',
            keyId: 'k-acp',
            modelId: 'gemini-4-neon-xhigh',
            projectPath: root,
            sessionId: 'sess-draft-discard',
            requestId: 'req-draft-discard',
            mode: 'text-only',
            system: 'sys',
            messages: [],
            tools: [],
            maxRounds: 1,
            budget: {
              mode: 'cli-observed',
              deadlineMs: Date.now() + 60_000,
              maxVisibleRounds: 1,
              softTokenLimit: 100_000,
              reservationTokens: 1000,
            },
            signal: new AbortController().signal,
          },
          () => {},
          () => {},
          capabilities,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { isCurrentOwner: () => true } as never,
        );
        for await (const ev of turn.stream(
          model,
          [{ role: 'user', content: 'write', timestamp: Date.now() }],
          {},
          carrier,
          services,
        )) {
          events.push(ev as (typeof events)[number]);
        }
      },
    );

    const textDeltas = events.filter((e) => e.type === 'text_delta');
    expect(textDeltas).toHaveLength(2);
    // Second attempt's partial text MUST NOT concatenate attempt 1's discarded half-draft.
    expect(textDeltas[1]?.partial?.content).toEqual([{ type: 'text', text: 'Fresh clean answer' }]);
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    expect(done?.message?.content).toEqual([{ type: 'text', text: 'Fresh clean answer' }]);
    expect(retryEvents).toHaveLength(1);
    expect(retryEvents[0]?.reasonCode).toBe('stream-idle-timeout');
  });

  it('discards stale reasoning-only pre-text attempts on retry without consuming text-draft cap or leaking into interrupted partial', async () => {
    const discarded = vi.fn();
    const retries: sc.ModelRetryStatusEvent[] = [];
    let calls = 0;
    const s = await runScenario({
      adapterDeps: { preTextIdleTimeoutMs: 70, postTextIdleTimeoutMs: 400 },
      callbacks: {
        onAttemptDiscarded: discarded,
        onRetry: (event) => retries.push(event),
      },
      onPrompt: async ({ client, sessionId }) => {
        calls += 1;
        if (calls <= 4) {
          await emitThought(client, sessionId, `Stale attempt-${calls} thought...`);
          await new Promise((r) => setTimeout(r, 180));
          return;
        }
        await emit(client, sessionId, 'Recovered after reasoning retries.');
      },
    });
    expect((await s.run()).text).toBe('Recovered after reasoning retries.');
    expect(calls).toBe(5);
    expect(discarded).toHaveBeenCalledTimes(4);
    expect(retries).toHaveLength(4);
    expect(retries.every((r) => r.reasonCode === 'stream-idle-timeout')).toBe(true);

    const capabilities: sc.CliProviderAdapter['capabilities'] = {
      text: true,
      closureTools: true,
      streaming: true,
      structuredOutput: true,
      vision: false,
      nativeImageInput: 'unsupported',
      toolIsolation: 'verified',
      dynamicTools: 'rebuild',
      roundLimit: 'host-tool-boundary',
      usage: 'turn',
      exactResume: true,
      outputTokenLimit: false,
      thinkingLevels: [],
    };
    const interruptedPartials: unknown[] = [];
    const adapter: sc.CliProviderAdapter = {
      protocol: 'antigravity-cli',
      capabilities,
      discover: async () => ({
        protocol: 'antigravity-cli',
        status: 'catalog',
        checkedAt: Date.now(),
        models: [],
      }),
      async runTurn(_input, callbacks) {
        const ext = callbacks as sc.CliTurnCallbacks & { onAttemptDiscarded?: () => void };
        callbacks.onDelta('reasoning', 'Stale first-attempt thought that must not leak');
        ext.onAttemptDiscarded?.();
        throw new Error('cli-acp-account-disabled');
      },
    };
    const services = {
      beginModelAttemptQueued: vi.fn(async () => ({ attemptId: 'att-reasoning-discard-1' })),
      markAttemptDispatchingQueued: vi.fn(async () => {}),
      settleModelAttemptQueued: vi.fn(async () => {}),
      clearUnknownPresent: vi.fn(),
    } as unknown as PiGatewayServices;
    const model = {
      api: 'openai-completions',
      provider: 'k-acp',
      id: 'gemini-4-neon-xhigh',
    } as never;
    const carrier = {
      conversationId: '43',
      task: 'task-43',
      phase: 'generation',
      attempt: 1,
      cutoff: '1',
      model: { provider: 'k-acp', modelId: 'gemini-4-neon-xhigh' },
    } as Parameters<NativeExternalTurn['stream']>[3];

    const events: Array<{
      type: string;
      error?: { content: Array<{ type: string; thinking?: string; text?: string }> };
    }> = [];
    const turn = new NativeExternalTurn(
      adapter,
      {
        protocol: 'antigravity-cli',
        executable: 'synthetic-agy.exe',
        keyId: 'k-acp',
        modelId: 'gemini-4-neon-xhigh',
        projectPath: root,
        sessionId: 'sess-reasoning-discard',
        requestId: 'req-reasoning-discard',
        mode: 'text-only',
        system: 'sys',
        messages: [],
        tools: [],
        maxRounds: 1,
        budget: {
          mode: 'cli-observed',
          deadlineMs: Date.now() + 60_000,
          maxVisibleRounds: 1,
          softTokenLimit: 100_000,
          reservationTokens: 1000,
        },
        signal: new AbortController().signal,
      },
      () => {},
      (_reason, partial) => {
        interruptedPartials.push(partial);
      },
      capabilities,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { isCurrentOwner: () => true } as never,
    );
    for await (const ev of turn.stream(
      model,
      [{ role: 'user', content: 'write', timestamp: Date.now() }],
      {},
      carrier,
      services,
    )) {
      events.push(ev as (typeof events)[number]);
    }
    await turn.close();

    expect(events.some((e) => e.type === 'thinking_end')).toBe(true);
    const errEvent = events.find((e) => e.type === 'error');
    expect(errEvent?.error?.content).toEqual([]);
    expect(interruptedPartials).toEqual([undefined]);
  });
});
