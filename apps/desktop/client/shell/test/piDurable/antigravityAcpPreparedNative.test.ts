import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { methods } from '@agentclientprotocol/sdk';
import type { Message } from '@earendil-works/pi-ai';
import {
  stringifyFlatYaml,
  WORKSPACE_DIRECTORY_NAME,
  type CliTurnCallbacks,
  type CliTurnInput,
  type PiNativeToolCall,
  type PiNativeTurnInput,
} from '@closure/shared-contracts';
import type { AgyMcpRuntime } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityMcpRuntime';
import type { prepareAgyAcpLaunch } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpLaunch';
import type { L3BridgeSessionRecord as BridgeSessionRecord } from '@closure/shell-core/core/l3RuntimePorts';
const isolated = vi.hoisted(() => ({
  home: `${process.env.TEMP ?? process.cwd()}/closure-acp-prepared-home-${process.pid}-${Date.now()}`,
  vector: vi.fn(() => {
    throw new Error('unexpected vector operation');
  }),
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => isolated.home,
    default: { ...actual, homedir: () => isolated.home },
  };
});
vi.mock('@closure/storage-engine/db/sqliteVecVectorStore', () => ({
  SqliteVecVectorStore: { open: isolated.vector },
}));

import { createAntigravityAcpAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapter';
import { createAgyBridgeRegistry } from '../../main/ipc/agyBridge';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { setCliBridgeConsent } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  captureNativeAuthorOperation,
  captureNativeOperation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import type { NativeToolSourceFact } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import { acpAgent, acpMemoryWire, deferred } from '../antigravityAcpFixture';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';
import { rmBestEffort } from './piDurableFixture';

const effectTool = {
  id: 'prepared_append',
  description: 'Append exactly one synthetic marker',
  parametersJson: { type: 'object', properties: {}, additionalProperties: false },
};
const cleanups: Array<() => Promise<void>> = [];
beforeAll(() => {
  fs.mkdirSync(isolated.home, { recursive: true });
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  expect(isolated.vector).not.toHaveBeenCalled();
});
afterAll(() => {
  _setModelConfigDirForTest(null);
  rmBestEffort(isolated.home);
});

type ContextRecovery =
  | 'proactive'
  | 'tool-transfer'
  | 'tool-transfer-live-continuation'
  | 'reactive'
  | 'cancel-summary'
  | 'stale-summary'
  | 'summary-too-large'
  | 'rolling-800kb'
  | 'concurrent-bg-terminal'
  | 'concurrent-bg-terminal-fail'
  | 'concurrent-bg-terminal-user-stop'
  | 'mid-flight-cancel-gen-revoke'
  | 'mid-flight-consent-revoke'
  | 'mid-flight-concurrent-live';
async function fixture(
  injected: boolean,
  tools: boolean,
  maxRounds: number,
  legacyContinuation = false,
  recovery?: ContextRecovery,
  forgedProjection = false,
  invalidArguments = false,
) {
  expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
  expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-acp-prepared-native-'));
  cleanups.push(async () => {
    rmBestEffort(root);
  });
  const executable = path.join(root, 'synthetic-never-executed.exe');
  fs.writeFileSync(executable, 'SYNTHETIC_PREPARED_ENTRY', { mode: 0o755 });
  const authSource = path.join(root, 'synthetic-auth/.gemini');
  fs.mkdirSync(path.join(authSource, 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(authSource, 'oauth_creds.json'), 'NONSECRET_SYNTHETIC_AUTH');
  fs.writeFileSync(path.join(authSource, 'antigravity-cli/settings.json'), '{}');
  fs.writeFileSync(
    path.join(authSource, 'antigravity-cli/antigravity-oauth-token'),
    JSON.stringify({
      auth_method: 'consumer',
      token: {
        access_token: 'NONSECRET_SYNTHETIC_ACCESS',
        token_type: 'Bearer',
        expiry: '2099-01-01T00:00:00Z',
      },
    }),
  );
  const ref = { keyId: 'prepared-native-acp', modelId: 'synthetic-prepared-model' };
  const isConcurrentBgTerminal = recovery?.startsWith('concurrent-bg-terminal') === true;
  const isMidFlightIngress = recovery?.startsWith('mid-flight-') === true;
  const contextWindow =
    recovery === 'proactive' ||
    recovery === 'tool-transfer' ||
    recovery === 'tool-transfer-live-continuation' ||
    recovery === 'summary-too-large' ||
    recovery === 'rolling-800kb' ||
    isConcurrentBgTerminal
      ? 1_000_000
      : 200_000;
  const config = path.join(root, 'model-config');
  _setModelConfigDirForTest(config);
  fs.mkdirSync(path.join(config, 'keys'), { recursive: true });
  fs.writeFileSync(
    path.join(config, 'keys', `${ref.keyId}.yaml`),
    stringifyFlatYaml({
      id: ref.keyId,
      name: 'Synthetic ACP',
      protocol: 'antigravity-cli',
      cliExecutable: executable,
      cliConfigRef: authSource,
      'models.0.id': ref.modelId,
      'models.0.alias': ref.modelId,
      'models.0.capability': 'text',
      'models.0.enabled': true,
      'models.0.defaults.contextWindow': contextWindow,
    }),
  );
  expect(readModelConfigFromDisk().keys[0]).toMatchObject({
    id: ref.keyId,
    cliExecutable: executable,
    cliConfigRef: authSource,
    models: [expect.objectContaining({ defaults: { contextWindow } })],
  });
  setCliBridgeConsent('antigravity-cli', 'granted');
  const registry = createAgyBridgeRegistry({ warn: () => {} });
  cleanups.push(async () => {
    registry.disposeAll();
  });
  let record: BridgeSessionRecord | undefined;
  const wires: ReturnType<typeof acpMemoryWire>[] = [],
    closed = new Set<number>();
  const requests: string[] = [],
    physical: CliTurnInput[] = [],
    nativeReplies: unknown[] = [],
    summaryPromptBytes: number[] = [];
  const legacyRefusals: unknown[] = [];
  const sourceFacts: NativeToolSourceFact[] = [],
    calls: PiNativeToolCall[] = [],
    trace: string[] = [],
    logs: string[] = [];
  const homes: string[] = [];
  let physicalCallbacks: CliTurnCallbacks | undefined;
  let mutateAtTerminal = false;
  let contextBoundarySent = false;
  let summaryTerminal: (() => void) | undefined;
  const summaryEntered = deferred<void>(),
    releaseSummary = deferred<void>(),
    fgRetired = deferred<void>(),
    firstToolEntered = deferred<void>(),
    releaseFirstTool = deferred<void>();
  let fgMcpEndpoint: { url: string; auth: string } | undefined;
  const sessionMcpMap = new Map<string, { url: string; auth: string }>();
  const postHttpMcp = (mcp: { url: string; auth: string }, payload: Record<string, unknown>) =>
    fetch(mcp.url, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-11-25',
        Authorization: mcp.auth,
      },
      body: JSON.stringify(payload),
    });
  const callHttpMcp = (
    mcp: { url: string; auth: string },
    id: number,
    name: string,
    args: Record<string, unknown>,
  ) =>
    postHttpMcp(mcp, {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    });
  const midFlightListReplies: Array<{
    ok: boolean;
    status?: number;
    body?: string;
    error?: string;
  }> = [];
  cleanups.push(async () => {
    releaseSummary.resolve();
    releaseFirstTool.resolve();
  });
  const taskKind = (taskId: string) => {
    const db = new Database(
      path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      return JSON.parse(
        (
          db.prepare('SELECT record FROM tasks WHERE id=?').get(Number(taskId)) as {
            record: string;
          }
        ).record,
      ).kind as string;
    } finally {
      db.close();
    }
  };
  // Only the remote peer and OS process/runtime backend are controlled. The
  // production adapter/auth/profile/Registry, common prepared owner, source and
  // release guards, Native ToolApi, admission and SQLite are all real.
  // This synthetic qualification never qualifies an installed CLI or Windows Job.
  const createLaunch = (): Awaited<ReturnType<typeof prepareAgyAcpLaunch>> => {
    let check: () => Promise<void> = async () => {};
    let signal = new AbortController().signal;
    const ownWires: number[] = [];
    return {
      executable,
      sourceDigest: 'a'.repeat(64),
      async assertCurrent(extra) {
        extra?.throwIfAborted();
        expect(fs.readFileSync(executable, 'utf8')).toBe('SYNTHETIC_PREPARED_ENTRY');
      },
      configure(value, _deadline, current) {
        signal = value;
        check = current;
      },
      async start(homeOrOpts) {
        await check();
        const baseRoot =
          typeof homeOrOpts === 'string'
            ? homeOrOpts
            : (homeOrOpts?.rootDir ?? path.join(root, 'profiles'));
        const index = wires.length;
        ownWires.push(index);
        const home = path.join(baseRoot, `ephemeral-run-${index}`);
        fs.mkdirSync(home, { recursive: true });
        homes.push(home);
        trace.push(`physical-started:${index}`);
        const options = [
          {
            id: 'model',
            name: 'Model',
            type: 'select' as const,
            currentValue: ref.modelId,
            options: [{ name: 'Synthetic', value: ref.modelId }],
          },
        ];
        const app = acpAgent(
          async ({ params, client }) => {
            if (isMidFlightIngress) {
              const mcp = sessionMcpMap.get(params.sessionId)!;
              const firstCall = callHttpMcp(mcp, 1, effectTool.id, {}).then(
                async (resp) => ({ ok: resp.ok, status: resp.status, body: await resp.text() }),
                (error) => ({ ok: false, error: String(error) }),
              );
              await firstToolEntered.promise;
              if (recovery === 'mid-flight-cancel-gen-revoke') {
                const db = new Database(
                  path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
                );
                try {
                  const res = db
                    .prepare(
                      'UPDATE closure_pi_authority SET cancel_generation = cancel_generation + 1',
                    )
                    .run();
                  expect(res.changes).toBeGreaterThanOrEqual(1);
                } finally {
                  db.close();
                }
              } else if (recovery === 'mid-flight-consent-revoke') {
                setCliBridgeConsent('antigravity-cli', 'revoked');
              }
              try {
                const listResp = await postHttpMcp(mcp, {
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'tools/list',
                  params: {},
                });
                midFlightListReplies.push({
                  ok: listResp.ok,
                  status: listResp.status,
                  body: await listResp.text(),
                });
              } catch (error) {
                midFlightListReplies.push({ ok: false, error: String(error) });
              }
              if (recovery === 'mid-flight-concurrent-live') {
                const secondCall = callHttpMcp(mcp, 3, effectTool.id, {}).then(
                  async (resp) => ({ ok: resp.ok, status: resp.status, body: await resp.text() }),
                  (error) => ({ ok: false, error: String(error) }),
                );
                await new Promise((resolve) => setTimeout(resolve, 40));
                expect(calls).toHaveLength(1);
                releaseFirstTool.resolve();
                const [r1, r2] = await Promise.all([firstCall, secondCall]);
                nativeReplies.push(r1, r2);
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'FINAL_NATIVE_ANSWER' },
                  },
                });
                return { stopReason: 'end_turn' };
              }
              releaseFirstTool.resolve();
              await firstCall;
              return { stopReason: 'end_turn' };
            }
            if (isConcurrentBgTerminal) {
              const mcp = sessionMcpMap.get(params.sessionId);
              if (!mcp) {
                trace.push('native-summary-dispatched');
                summaryEntered.resolve();
                await releaseSummary.promise;
                if (recovery === 'concurrent-bg-terminal-fail') {
                  throw new Error('synthetic-bg-compaction-failure');
                }
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'OWNED_BG_NATIVE_SUMMARY' },
                  },
                });
                summaryTerminal?.();
                return { stopReason: 'end_turn' };
              }
              fgMcpEndpoint = mcp;
              const promptText = params.prompt
                .map((b) => (b.type === 'text' ? b.text : ''))
                .join('');
              if (!promptText.includes('Use the synthetic tool when granted')) {
                return { stopReason: 'end_turn' };
              }
              await summaryEntered.promise;
              try {
                const resp = await callHttpMcp(mcp, 1, 'present_result', {});
                nativeReplies.push({ ok: resp.ok, status: resp.status, body: await resp.text() });
              } catch (error) {
                nativeReplies.push({ ok: false, error: String(error) });
              }
              return { stopReason: 'end_turn' };
            }
            if (taskKind(physical.at(-1)!.nativeReference!.taskId) === 'pi.compaction') {
              trace.push('native-summary-dispatched');
              summaryEntered.resolve();
              const promptText = params.prompt
                .map((b) => (b.type === 'text' ? b.text : ''))
                .join('');
              summaryPromptBytes.push(Buffer.byteLength(promptText, 'utf8'));
              if (recovery === 'cancel-summary' || recovery === 'stale-summary')
                await releaseSummary.promise;
              physicalCallbacks!.onUsage({ totalTokens: 3 }, 'synthetic-summary-usage');
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'OWNED_NATIVE_SUMMARY' },
                },
              });
              summaryTerminal?.();
              return { stopReason: 'end_turn' };
            }
            if (legacyContinuation) {
              try {
                await physicalCallbacks!.onInputMediaAccess!();
              } catch (error) {
                legacyRefusals.push(error);
                throw error;
              }
            }
            if (tools && (!recovery || !contextBoundarySent)) {
              if (recovery === 'tool-transfer' || recovery === 'tool-transfer-live-continuation') {
                contextBoundarySent = true;
                physicalCallbacks!.onUsage({ totalTokens: 7 }, 'synthetic-context-usage');
              }
              const reply = await record!.nativeDispatch!(
                'fixture-tool-call',
                effectTool.id,
                invalidArguments ? { unexpected: true } : {},
              );
              trace.push('mcp-reply-released');
              nativeReplies.push(reply);
            }
            if (
              recovery &&
              recovery !== 'proactive' &&
              recovery !== 'tool-transfer' &&
              recovery !== 'tool-transfer-live-continuation' &&
              recovery !== 'summary-too-large' &&
              recovery !== 'rolling-800kb' &&
              !contextBoundarySent
            ) {
              contextBoundarySent = true;
              physicalCallbacks!.onUsage({ totalTokens: 7 }, 'synthetic-context-usage');
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'UNCOMMITTED_PROVIDER_TEXT' },
                },
              });
              for (const used of [248461, 12553])
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: { sessionUpdate: 'usage_update', used, size: 256000 },
                });
              return { stopReason: 'end_turn' };
            }
            if (recovery)
              physicalCallbacks!.onUsage(
                { totalTokens: recovery === 'tool-transfer-live-continuation' ? 9 : 5 },
                'synthetic-successor-usage',
              );
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'FINAL_NATIVE_ANSWER' },
              },
            });
            if (mutateAtTerminal)
              fs.writeFileSync(executable, 'CHANGED_SYNTHETIC_EXECUTABLE', { mode: 0o755 });
            return { stopReason: 'end_turn' };
          },
          {
            newSession: ({ params }) => {
              expect(params.cwd).toBe(home);
              expect(Array.isArray(params.mcpServers)).toBe(true);
              const sid = isConcurrentBgTerminal
                ? `synthetic-prepared-session-${index}`
                : 'synthetic-prepared-session';
              const srv = params.mcpServers[0];
              if (
                (isConcurrentBgTerminal || isMidFlightIngress) &&
                srv &&
                'type' in srv &&
                srv.type === 'http'
              ) {
                sessionMcpMap.set(sid, { url: srv.url, auth: srv.headers[0]!.value });
              }
              return { sessionId: sid, configOptions: options };
            },
          },
        ).onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: options }));
        const wire = acpMemoryWire(app);
        wires.push(wire);
        const writer = wire.streams.output.getWriter();
        return {
          streams: {
            input: wire.streams.input,
            output: new WritableStream<Uint8Array>({
              async write(bytes) {
                // Same protected write contract as AcpLaunch: validate the actual native
                // owner immediately before forwarding bytes to the official SDK peer.
                await check();
                signal.throwIfAborted();
                const frame = JSON.parse(Buffer.from(bytes).toString('utf8'));
                if (frame.method) requests.push(frame.method);
                await writer.write(bytes);
              },
            }),
          },
          workspace: {
            runId: `ephemeral-run-${index}`,
            rootDir: baseRoot,
            runDir: home,
            geminiDir: path.join(home, 'gemini'),
            cwdDir: home,
            logFile: path.join(home, 'acp.log'),
            markerFile: path.join(home, '.closure-agy-ephemeral'),
            async cleanup() {
              fs.rmSync(home, { recursive: true, force: true });
            },
          },
          async close() {
            if (closed.has(index)) return;
            wire.connection.close();
            fs.rmSync(home, { recursive: true, force: true });
            closed.add(index);
            trace.push(`physical-closed:${index}`);
            if (isConcurrentBgTerminal && index === 0) fgRetired.resolve();
          },
        };
      },
      async finishProcesses() {
        for (const index of ownWires) {
          wires[index].connection.close();
          closed.add(index);
        }
      },
      async close() {
        for (const index of ownWires) {
          wires[index].connection.close();
          closed.add(index);
        }
      },
    };
  };
  const adapter = createAntigravityAcpAdapter({
    registry: () => registry,
    homeRoot: path.join(root, 'profiles'),
    prepareLaunch: async () => createLaunch(),
    qualify: async () => ({ toolIsolation: 'verified', executableVersion: 'synthetic-test-only' }),
    observeBridge: (value) => {
      record = value;
    },
  });
  const prepare = adapter.prepareTurn!.bind(adapter);
  adapter.prepareTurn = async (...args) => {
    const raw = await prepare(...args),
      run = raw.run.bind(raw);
    raw.run = (input, callbacks) => {
      physical.push(input);
      physicalCallbacks = callbacks;
      return run(input, callbacks);
    };
    return raw;
  };
  const unregister = registerCliProviderAdapter(adapter);
  cleanups.push(async () => {
    unregister();
  });
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      throw new Error('Unexpected HTTP carrier');
    },
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    contextWindow,
    maxOutputTokens: 64,
    provenance: 'synthetic finite fixture',
  });
  gateway.ensureModel({ ...ref, contextWindow, maxTokens: 64 });
  const bind = gateway.bindExternalTurn!;
  gateway.bindExternalTurn = (id, owner) => {
    if (forgedProjection || recovery === 'summary-too-large') {
      const stream = owner.stream.bind(owner);
      owner.stream = (model, messages, streamOptions, carrier, ...rest) =>
        stream(
          model,
          forgedProjection
            ? messages.map((message) =>
                message.role === 'toolResult'
                  ? {
                      ...message,
                      content: [
                        { type: 'text', text: 'COMMITTED_NATIVE_RECEIPT' + 'R'.repeat(100000) },
                      ],
                    }
                  : message,
              )
            : carrier.phase === 'compaction-summary'
              ? messages.map((message) =>
                  message.role === 'system'
                    ? { ...message, content: `${message.content}\n${'S'.repeat(185_000)}` }
                    : message,
                )
              : messages,
          streamOptions,
          carrier,
          ...rest,
        );
    }
    const consent = owner.assertToolConsent.bind(owner);
    owner.assertToolConsent = async (...args) => {
      await consent(...args);
      expect(args[2]).toBeDefined();
      sourceFacts.push(structuredClone(args[2]!));
    };
    return bind(id, owner);
  };
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    log: (message) => logs.push(message),
    ...(injected ? { qualifyExternalTurn: () => undefined } : {}),
    runBudgetPlans: {
      resolve: (id) => (id === 'prepared-native-plan' ? { ceilingTokens: 1000 } : undefined),
    },
  });
  cleanups.push(async () => {
    await host.close();
  });
  if (recovery === 'proactive' || recovery === 'summary-too-large') {
    // Unsplittable 185 KB assistant + 56 KB kept tail (> 52 KB keepRecentBytes) stays < 260 KB
    // total (no threshold preempt) while failing Turn 0 preflight and compacting COMMITTED_1 cleanly.
    const seedEntries: Array<{ role: 'user' | 'assistant'; content: string }> = [
      { role: 'user', content: `COMMITTED_0:${'U'.repeat(5_000)}` },
      { role: 'assistant', content: `COMMITTED_1:${'A'.repeat(185_000)}` },
      { role: 'user', content: `COMMITTED_2:${'U'.repeat(28_000)}` },
      { role: 'assistant', content: `COMMITTED_3:${'A'.repeat(28_000)}` },
    ];
    for (const item of seedEntries) {
      await host.ports.recordExternalTurn({
        projectPath: root,
        sessionId: 'prepared-native-session',
        role: item.role,
        content: item.content,
        modelRef: ref,
      });
    }
  } else if (recovery === 'tool-transfer') {
    // Turn 0 fits <= 180 KB single prompt (< 260 KB threshold); after the 46 KB tool reply,
    // COMMITTED_2 (8 KB) + tool (46 KB) = 54 KB >= 52 KB keepRecentBytes, while atomic
    // COMMITTED_1 (160.5 KB > 160 KB chunk cap) triggers post-tool rebuild overflow and gets compacted cleanly.
    for (const item of [
      { role: 'user' as const, content: `COMMITTED_0:${'U'.repeat(1_000)}` },
      { role: 'assistant' as const, content: `COMMITTED_1:${'A'.repeat(160_500)}` },
      { role: 'user' as const, content: `COMMITTED_2:${'U'.repeat(8_000)}` },
    ]) {
      await host.ports.recordExternalTurn({
        projectPath: root,
        sessionId: 'prepared-native-session',
        role: item.role,
        content: item.content,
        modelRef: ref,
      });
    }
  } else if (recovery === 'rolling-800kb') {
    // 32 messages × ~26 KB UTF-8 ≈ 832 KB active history (far above both 440 KB & 540 KB).
    const filler = '中'.repeat(3_500) + 'H'.repeat(15_500);
    for (let index = 0; index < 32; index++) {
      await host.ports.recordExternalTurn({
        projectPath: root,
        sessionId: 'prepared-native-session',
        role: index % 2 ? 'assistant' : 'user',
        content: `COMMITTED_${index}:${filler}`,
        modelRef: ref,
      });
    }
  } else if (isConcurrentBgTerminal) {
    // 12 messages × ~25 KB UTF-8 ≈ 300 KB (> 260 KB backgroundBytes, < 440 KB blockingBytes)
    // triggers a genuine concurrent bg=1 pi.compaction alongside the foreground generation.
    const filler = '中'.repeat(3_500) + 'H'.repeat(14_500);
    for (let index = 0; index < 12; index++) {
      await host.ports.recordExternalTurn({
        projectPath: root,
        sessionId: 'prepared-native-session',
        role: index % 2 ? 'assistant' : 'user',
        content: `BG_SEED_${index}:${filler}`,
        modelRef: ref,
      });
    }
  } else if (recovery && !isMidFlightIngress) {
    const count = recovery === 'tool-transfer-live-continuation' ? 6 : 4;
    const filler =
      recovery === 'tool-transfer-live-continuation'
        ? '中'.repeat(3_000) + 'H'.repeat(16_000)
        : 'H'.repeat(30_000);
    for (let index = 0; index < count; index++)
      await host.ports.recordExternalTurn({
        projectPath: root,
        sessionId: 'prepared-native-session',
        role: index % 2 ? 'assistant' : 'user',
        content: `COMMITTED_${index}:` + filler,
        modelRef: ref,
      });
  }
  const abort = new AbortController();
  cleanups.push(async () => {
    abort.abort();
  });
  const presentTool = {
    id: 'present_result',
    description: 'Present final result to author and terminate turn',
    parametersJson: { type: 'object', properties: {}, additionalProperties: false },
  };
  const runTools = isConcurrentBgTerminal ? [presentTool] : tools ? [effectTool] : [];
  const run = () =>
    host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'prepared-native-session',
        requestId: 'turn:prepared-native-rounds',
        modelRef: ref,
        userContent: 'Use the synthetic tool when granted, then answer.',
        externalMode: runTools.length ? 'closure-tools' : 'text-only',
        permissionMode: 'suggest',
        maxRounds,
        runPlan: { planId: 'prepared-native-plan' },
        tools: runTools,
        abort: abort.signal,
        onEvent: () => {},
      } satisfies PiNativeTurnInput,
      async (call) => {
        calls.push(call);
        if (call.toolName === 'present_result') {
          trace.push('present-result-committed');
          return { output: 'PRESENTED_TO_AUTHOR', terminal: true };
        }
        if (isMidFlightIngress && calls.length === 1) {
          firstToolEntered.resolve();
          await releaseFirstTool.promise;
        }
        fs.appendFileSync(path.join(root, 'effect.txt'), 'ONE_EFFECT\n');
        trace.push('actual-tool-effect');
        if (recovery === 'tool-transfer' && !forgedProjection) {
          // A mid-turn tool face change marks current.rebuild = true, so the post-tool
          // boundary must validate the full rebuilt prompt payload against the 180 KB ceiling.
          await adapter.refreshTools?.(physical.at(-1)!.sessionId, [
            effectTool,
            {
              id: 'rebuilt_followup_tool',
              description: 'Triggers post-tool full-payload rebuild check',
              parametersJson: { type: 'object', properties: {}, additionalProperties: false },
            },
          ]);
        }
        return {
          output:
            'COMMITTED_NATIVE_RECEIPT' +
            (recovery === 'tool-transfer' || recovery === 'tool-transfer-live-continuation'
              ? 'R'.repeat(100000)
              : ''),
        };
      },
    );
  const manual = async (validateSource: () => void | Promise<void>) => {
    for (let index = 0; index < 6; index++)
      await host.ports.recordExternalTurn({
        projectPath: root,
        sessionId: 'prepared-native-session',
        role: index % 2 ? 'assistant' : 'user',
        content: `MANUAL_${index}:` + 'H'.repeat(20000),
        modelRef: ref,
      });
    const capture = captureNativeOperation(
      {
        projectPath: root,
        roles: { contextSummary: { slot: 'configured-default', permissionMode: 'readonly' } },
        runPlan: { planId: 'prepared-native-plan' },
      },
      (id) => (id === 'prepared-native-plan' ? { ceilingTokens: 1000 } : undefined),
    );
    return host.ports.runNativeSessionCompaction!({
      projectPath: root,
      sessionId: 'prepared-native-session',
      requestId: 'prepared-manual-summary',
      capture,
      abort: abort.signal,
      validateSource,
    });
  };
  const rows = () => {
    const db = new Database(
      path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      return {
        attempts: db
          .prepare(
            'SELECT attempt_id,task_id,phase,status,usage_json,outcome_json FROM closure_pi_attempts',
          )
          .all() as {
          attempt_id: string;
          task_id: string;
          phase: string;
          status: string;
          usage_json: string | null;
          outcome_json: string;
        }[],
        compactions: db
          .prepare('SELECT attempt_id,reason,summary_entry_id FROM closure_pi_compaction')
          .all() as { attempt_id: string; reason: string; summary_entry_id: string }[],
        entries: (
          db.prepare('SELECT record FROM entries ORDER BY id').all() as { record: string }[]
        ).map(
          (row) => JSON.parse(row.record) as { id: number; byTaskId?: number; model?: Message[] },
        ),
        tasks: (
          db.prepare('SELECT id, record FROM tasks ORDER BY id').all() as {
            id: number;
            record: string;
          }[]
        ).map((row) => ({ id: row.id, record: JSON.parse(row.record) })),
        submissions: (
          db.prepare('SELECT id, record FROM submissions ORDER BY id').all() as {
            id: number;
            record: string;
          }[]
        ).map((row) => ({ id: row.id, record: JSON.parse(row.record) })),
      };
    } finally {
      db.close();
    }
  };
  const runOrdinaryAuthor = (mutateStyleOnTool = false) => {
    allowPath(root);
    cleanups.push(async () => {
      revokePath(root);
    });
    fs.writeFileSync(
      path.join(config, 'task-models.yaml'),
      stringifyFlatYaml({ dialogue: `${ref.keyId}:${ref.modelId}` }),
    );
    fs.writeFileSync(path.join(root, 'project.yaml'), 'name: Prepared Native\nversion: 1\n');
    fs.mkdirSync(path.join(root, 'settings'), { recursive: true });
    fs.writeFileSync(path.join(root, 'settings/style.md'), 'ORIGINAL_STYLE_BASIS\n');
    const storyTool = {
      id: 'query_story',
      description: 'Query story canon',
      parametersJson: { type: 'object', properties: {}, additionalProperties: false },
    };
    const toolList = tools ? [effectTool, storyTool] : [storyTool];
    const operationCapture = captureNativeAuthorOperation(
      {
        projectPath: root,
        permissionMode: 'suggest',
        tools: toolList,
        roleToolCandidates: {},
      },
      { planId: 'prepared-native-plan' },
      (id) => (id === 'prepared-native-plan' ? { ceilingTokens: 1000 } : undefined),
    )!;
    captureNativeOrdinarySource(operationCapture, root);
    return host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'prepared-native-session',
        requestId: 'turn:prepared-native-ordinary-source',
        modelRef: ref,
        userContent: 'Use the synthetic tool when granted, then answer.',
        externalMode: 'closure-tools',
        permissionMode: 'suggest',
        maxRounds,
        runPlan: { planId: 'prepared-native-plan' },
        operationCapture,
        tools: toolList,
        abort: abort.signal,
        onEvent: () => {},
      } satisfies PiNativeTurnInput,
      async (call) => {
        calls.push(call);
        fs.appendFileSync(path.join(root, 'effect.txt'), 'ONE_EFFECT\n');
        trace.push('actual-tool-effect');
        if (mutateStyleOnTool)
          fs.writeFileSync(path.join(root, 'settings/style.md'), 'DRIFTED_STYLE_BASIS\n');
        return { output: 'COMMITTED_NATIVE_RECEIPT' };
      },
    );
  };
  return {
    run,
    runOrdinaryAuthor,
    manual,
    root,
    physical,
    requests,
    summaryPromptBytes,
    nativeReplies,
    midFlightListReplies,
    legacyRefusals,
    sourceFacts,
    calls,
    trace,
    logs,
    rows,
    homes,
    closed,
    summaryEntered,
    fgRetired,
    getFgMcp: () => fgMcpEndpoint,
    callHttpMcp,
    onSummaryTerminal: (check: () => void) => {
      summaryTerminal = check;
    },
    releaseSummary: () => releaseSummary.resolve(),
    cancel: () => abort.abort(new DOMException('Synthetic context author stop', 'AbortError')),
    mutateSource: () =>
      fs.writeFileSync(executable, 'CHANGED_SYNTHETIC_EXECUTABLE', { mode: 0o755 }),
    mutateSourceAtTerminal() {
      mutateAtTerminal = true;
    },
  };
}

describe('prepared ACP with real native source and round admission', { timeout: 90_000 }, () => {
  it('runs explicit manual compaction through the default prepared Native proof and continues in a fresh ACP session', async () => {
    const fx = await fixture(false, false, 1);
    const validateSource = vi.fn(() => {});
    expect(await fx.manual(validateSource)).toMatchObject({ status: 'completed', changed: true });
    expect(validateSource.mock.calls.length).toBeGreaterThan(2);
    expect(fx.rows().compactions).toMatchObject([{ reason: 'manual' }]);
    expect(fx.rows().attempts[0].phase).toBe('compaction-summary');
    expect(await fx.run()).toMatchObject({ status: 'completed' });
    expect(fx.physical).toHaveLength(2);
    expect(JSON.stringify(fx.physical[1].messages)).toContain('OWNED_NATIVE_SUMMARY');
    expect(fx.trace.indexOf('physical-closed:0')).toBeLessThan(
      fx.trace.indexOf('physical-started:1'),
    );
  });

  it('rejects an async manual source validator before starting a prepared CLI', async () => {
    const fx = await fixture(false, false, 1);
    expect(await fx.manual(async () => {})).toMatchObject({
      status: 'error',
      error: expect.stringContaining('native-compaction-source-validator-async-unsupported'),
    });
    expect(fx.requests).toEqual([]);
    expect(fx.physical).toEqual([]);
    expect(fx.rows().compactions).toEqual([]);
  });

  it('withholds a manual summary when its synchronous source changes during the model response', async () => {
    const fx = await fixture(false, false, 1);
    let current = true;
    fx.onSummaryTerminal(() => {
      current = false;
    });
    expect(
      await fx.manual(() => {
        if (!current) throw new Error('synthetic-manual-source-changed');
      }),
    ).toMatchObject({
      status: 'error',
      error: expect.stringContaining('synthetic-manual-source-changed'),
    });
    expect(fx.rows().compactions).toEqual([]);
    expect(fx.physical).toHaveLength(1);
  });

  it.each(['proactive', 'tool-transfer', 'reactive'] as const)(
    'uses native committed compaction and a fresh ACP session after %s overflow',
    async (recovery) => {
      const fx = await fixture(false, recovery !== 'proactive', 6, false, recovery);
      const result = await fx.run();
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      const stored = fx.rows();
      expect(stored.compactions).toHaveLength(1);
      expect(stored.compactions[0].reason).toBe('overflow');
      expect(
        stored.attempts.find((row) => row.attempt_id === stored.compactions[0].attempt_id),
      ).toMatchObject({ phase: 'compaction-summary' });
      expect(fx.physical.length).toBeGreaterThanOrEqual(3);
      expect(fx.closed.size).toBe(fx.homes.length);
      for (const home of fx.homes) expect(fs.existsSync(home)).toBe(false);
      expect(
        fs.readFileSync(path.join(fx.root, 'synthetic-auth/.gemini/oauth_creds.json'), 'utf8'),
      ).toBe('NONSECRET_SYNTHETIC_AUTH');
      if (recovery === 'proactive') {
        // Pre-slot fast preflight rejects Turn 0 before spawning any process!
        expect(fx.homes.length).toBe(fx.physical.length - 1);
      } else {
        expect(fx.homes.length).toBe(fx.physical.length);
      }
      expect(fx.requests.filter((method) => method === 'session/prompt').length).toBe(
        fx.homes.length,
      );
      for (let index = 0; index < fx.homes.length - 1; index++)
        expect(fx.trace.indexOf(`physical-closed:${index}`)).toBeLessThan(
          fx.trace.indexOf(`physical-started:${index + 1}`),
        );
      const successor = fx.physical.at(-1)!;
      expect(JSON.stringify(successor.messages)).toContain('OWNED_NATIVE_SUMMARY');
      expect(JSON.stringify(successor.messages)).not.toContain('UNCOMMITTED_PROVIDER_TEXT');
      expect(JSON.stringify(stored.entries)).not.toContain('UNCOMMITTED_PROVIDER_TEXT');
      expect(JSON.stringify(stored.entries)).toContain('FINAL_NATIVE_ANSWER');
      expect(
        successor.messages.filter(
          (message) =>
            message.role === 'user' &&
            message.content === 'Use the synthetic tool when granted, then answer.',
        ),
      ).toHaveLength(1);
      if (recovery !== 'proactive') {
        const toolResults = successor.messages.filter((message) => message.role === 'tool');
        expect(toolResults).toHaveLength(1);
        expect(toolResults[0].toolCallId).toBe(fx.calls[0].callId);
        expect(
          successor.messages
            .filter((message) => message.role === 'assistant')
            .flatMap((message) => message.toolCalls ?? [])
            .filter((call) => call.id === toolResults[0].toolCallId),
        ).toHaveLength(1);
      }
      expect(
        fx.physical.every((input) => input.budget.deadlineMs === fx.physical[0].budget.deadlineMs),
      ).toBe(true);
      expect(successor.budget.maxVisibleRounds).toBe(fx.physical[0].budget.maxVisibleRounds);
      expect(stored.attempts).toHaveLength(fx.physical.length);
      expect(
        new Set(
          stored.attempts.map((attempt) => JSON.parse(attempt.outcome_json).runBudget.budgetRef),
        ).size,
      ).toBe(1);
      for (const attempt of stored.attempts) {
        expect(attempt.status).toBe('unknown');
        expect(JSON.parse(attempt.outcome_json)).toMatchObject({
          runBudget: { ceilingTokens: 1000 },
        });
        expect(JSON.parse(attempt.outcome_json).runBudget.settledTokens).toBeUndefined();
      }
      if (recovery === 'reactive') {
        expect(fx.calls).toHaveLength(1);
        expect(fx.nativeReplies).toHaveLength(1);
        expect(fs.readFileSync(path.join(fx.root, 'effect.txt'), 'utf8')).toBe('ONE_EFFECT\n');
        expect(JSON.stringify(successor.messages)).toContain('COMMITTED_NATIVE_RECEIPT');
        expect(
          stored.attempts
            .filter((row) => row.usage_json !== null)
            .map((row) => JSON.parse(row.usage_json!)),
        ).toEqual([
          expect.objectContaining({ totalTokens: 7 }),
          expect.objectContaining({ totalTokens: 3 }),
          expect.objectContaining({ totalTokens: 5 }),
        ]);
        expect(fx.trace.indexOf('physical-closed:0')).toBeLessThan(
          fx.trace.indexOf('native-summary-dispatched'),
        );
      }
      if (recovery === 'tool-transfer') {
        expect(fx.calls).toHaveLength(1);
        expect(fx.nativeReplies).toEqual([]);
        expect(fs.readFileSync(path.join(fx.root, 'effect.txt'), 'utf8')).toBe('ONE_EFFECT\n');
        const finalized = stored.entries
          .flatMap((entry) => entry.model ?? [])
          .find((message) => message.role === 'toolResult')!;
        expect(finalized.role).toBe('toolResult');
        const finalizedText = finalized.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('');
        const raw = 'COMMITTED_NATIVE_RECEIPT' + 'R'.repeat(100000);
        expect(finalizedText).toBe(
          raw.slice(0, 50 * 1024) +
            '<harness>\n[warn] Output truncated to its beginning: 0 lines, 48824 bytes dropped\n</harness>',
        );
        expect(finalizedText).not.toBe(raw);
        expect(successor.messages.find((message) => message.role === 'tool')?.content).toBe(
          finalizedText,
        );
        const summaryCount = stored.attempts.filter(
          (row) => row.phase === 'compaction-summary',
        ).length;
        expect(summaryCount).toBeGreaterThanOrEqual(1);
        expect(stored.attempts.map((row) => JSON.parse(row.usage_json!))).toEqual([
          expect.objectContaining({ totalTokens: 7 }),
          ...Array.from({ length: summaryCount }, () =>
            expect.objectContaining({ totalTokens: 3 }),
          ),
          expect.objectContaining({ totalTokens: 5 }),
        ]);
      }
    },
  );

  it('keeps a surviving live ACP session without premature compaction when cumulative history exceeds 180 KB but the single-batch MCP tool reply fits', async () => {
    const fx = await fixture(false, true, 6, false, 'tool-transfer-live-continuation');
    const result = await fx.run();
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    const stored = fx.rows();
    expect(stored.compactions).toEqual([]);
    expect(fx.physical).toHaveLength(1);
    expect(fx.requests.filter((method) => method === 'session/prompt')).toHaveLength(1);
    expect(fx.calls).toHaveLength(1);
    expect(fx.nativeReplies).toHaveLength(1);
    expect(fs.readFileSync(path.join(fx.root, 'effect.txt'), 'utf8')).toBe('ONE_EFFECT\n');
    expect(JSON.stringify(stored.entries)).toContain('Output truncated to its beginning');
    expect(JSON.stringify(stored.entries)).toContain('FINAL_NATIVE_ANSWER');
    expect(stored.attempts).toHaveLength(1);
    expect(JSON.parse(stored.attempts[0].usage_json!)).toMatchObject({ totalTokens: 9 });
  });

  it('refuses raw executor text forwarded in place of the actual finalized native result', async () => {
    const fx = await fixture(false, true, 6, false, 'tool-transfer', true);
    const result = await fx.run();
    expect(result).toMatchObject({ status: 'error', error: 'cli-native-tool-occurrence-mismatch' });
    expect(fx.calls).toHaveLength(1);
    expect(fx.nativeReplies).toEqual([]);
    expect(fs.readFileSync(path.join(fx.root, 'effect.txt'), 'utf8')).toBe('ONE_EFFECT\n');
    expect(fx.rows().compactions).toEqual([]);
    expect(fx.physical).toHaveLength(1);
    expect(JSON.stringify(fx.rows().entries)).toContain('Output truncated to its beginning');
    expect(fx.rows().attempts[0]).toMatchObject({ status: 'unknown' });
    expect(JSON.parse(fx.rows().attempts[0].usage_json!)).toMatchObject({ totalTokens: 7 });
  });

  it('releases only the actual native validation error when ToolTask skips execution', async () => {
    const fx = await fixture(false, true, 2, false, undefined, false, true);
    const result = await fx.run();
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.calls).toEqual([]);
    expect(fx.sourceFacts).toEqual([]);
    expect(fx.nativeReplies).toMatchObject([{ ok: false }]);
    expect(fs.existsSync(path.join(fx.root, 'effect.txt'))).toBe(false);
    const tool = fx
      .rows()
      .entries.flatMap((entry) => entry.model ?? [])
      .find((message) => message.role === 'toolResult')!;
    expect(tool.role).toBe('toolResult');
    expect(tool.isError).toBe(true);
    expect(fx.rows().attempts[0]).toMatchObject({ status: 'unknown' });
  });

  it('passes the original finite rounds to rebuilt generation after summary under §31', async () => {
    const fx = await fixture(false, true, 3, false, 'reactive');
    const result = await fx.run();
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.calls).toHaveLength(1);
    expect(fx.physical).toHaveLength(3);
    expect(fx.physical.every((input) => input.budget.maxVisibleRounds === 3)).toBe(true);
    expect(fx.rows().compactions).toHaveLength(1);
    expect(fs.readFileSync(path.join(fx.root, 'effect.txt'), 'utf8')).toBe('ONE_EFFECT\n');
    expect(JSON.stringify(fx.rows().entries)).toContain('FINAL_NATIVE_ANSWER');
  });

  it.each(['cancel-summary', 'stale-summary'] as const)(
    'refuses a rebuilt session after %s without rolling back a committed tool',
    async (recovery) => {
      const fx = await fixture(false, true, 6, false, recovery);
      const running = fx.run();
      await fx.summaryEntered.promise;
      if (recovery === 'cancel-summary') fx.cancel();
      else fx.mutateSource();
      fx.releaseSummary();
      const result = await running;
      expect(result.status, JSON.stringify(result)).not.toBe('completed');
      expect(fx.physical).toHaveLength(2);
      expect(fx.calls).toHaveLength(1);
      expect(fs.readFileSync(path.join(fx.root, 'effect.txt'), 'utf8')).toBe('ONE_EFFECT\n');
      const stored = fx.rows();
      expect(stored.compactions).toEqual([]);
      expect(JSON.stringify(stored.entries)).toContain('COMMITTED_NATIVE_RECEIPT');
      expect(JSON.stringify(stored.entries)).not.toContain('UNCOMMITTED_PROVIDER_TEXT');
      expect(JSON.stringify(stored.entries)).not.toContain('FINAL_NATIVE_ANSWER');
      expect(stored.attempts[0]).toMatchObject({ status: 'unknown' });
      expect(JSON.parse(stored.attempts[0].outcome_json).runBudget.settledTokens).toBeUndefined();
    },
  );

  it('compacts an 800 KB+ conversation via multi-chunk rolling <=130 KB summaries in a single task and completes in a fresh ACP session', async () => {
    const fx = await fixture(false, false, 6, false, 'rolling-800kb');
    const result = await fx.run();
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    const stored = fx.rows();
    expect(
      stored.compactions,
      JSON.stringify({
        attempts: stored.attempts,
        tasks: stored.tasks,
        submissions: stored.submissions,
        logs: fx.logs,
        trace: fx.trace,
        nativeReplies: fx.nativeReplies,
      }),
    ).toHaveLength(1);
    const summaryAttempts = stored.attempts.filter((row) => row.phase === 'compaction-summary');
    expect(summaryAttempts.length).toBeGreaterThanOrEqual(5);
    expect(fx.summaryPromptBytes.length).toBe(summaryAttempts.length);
    for (const bytes of fx.summaryPromptBytes) {
      expect(bytes).toBeLessThanOrEqual(140_000);
    }
    expect(
      stored.attempts.find((row) => row.attempt_id === stored.compactions[0].attempt_id),
    ).toMatchObject({ phase: 'compaction-summary' });
    const successor = fx.physical.at(-1)!;
    expect(JSON.stringify(successor.messages)).toContain('OWNED_NATIVE_SUMMARY');
    expect(JSON.stringify(stored.entries)).toContain('FINAL_NATIVE_ANSWER');
    expect(fx.closed.size).toBe(fx.homes.length);
    for (const home of fx.homes) expect(fs.existsSync(home)).toBe(false);
  });

  it('fails explicitly when the native summary input also exceeds qualified transfer', async () => {
    const fx = await fixture(false, false, 6, false, 'summary-too-large');
    const result = await fx.run();
    expect(result, JSON.stringify(result)).toMatchObject({
      status: 'error',
      error: expect.stringContaining('cli-acp-input-transfer-unqualified'),
    });
    expect(fx.requests.filter((method) => method === 'session/prompt')).toHaveLength(0);
    expect(fx.physical).toHaveLength(2);
    expect(fx.rows().compactions).toEqual([]);
    expect(JSON.stringify(fx.rows().entries)).not.toContain('FINAL_NATIVE_ANSWER');
  });

  it('finishes text in exactly one admitted round with the default native preparation', async () => {
    const fx = await fixture(false, false, 1);
    const result = await fx.run();
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.physical).toHaveLength(1);
    expect(fx.physical[0].budget.maxVisibleRounds).toBe(1);
    expect(fx.requests.filter((method) => method === 'session/prompt')).toHaveLength(1);
    expect(fx.calls).toEqual([]);
    expect(fx.closed.size).toBe(1);
    const stored = fx.rows();
    expect(stored.attempts).toHaveLength(1);
    expect(stored.attempts[0]).toMatchObject({
      attempt_id: fx.physical[0].nativeReference!.attemptId,
      status: 'unknown',
      usage_json: null,
    });
    expect(JSON.stringify(stored.entries)).toContain('FINAL_NATIVE_ANSWER');
  });

  it('commits one tool and accepts the final second round with the default native preparation', async () => {
    const fx = await fixture(false, true, 2);
    const result = await fx.run();
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.physical).toHaveLength(1);
    expect(fx.physical[0].budget.maxVisibleRounds).toBe(2);
    expect(fx.calls).toHaveLength(1);
    expect(fx.sourceFacts).toHaveLength(1);
    expect(fx.nativeReplies).toMatchObject([{ ok: true, output: 'COMMITTED_NATIVE_RECEIPT' }]);
    expect(fs.readFileSync(path.join(fx.root, 'effect.txt'), 'utf8')).toBe('ONE_EFFECT\n');
    expect(fx.trace.indexOf('actual-tool-effect')).toBeLessThan(
      fx.trace.indexOf('mcp-reply-released'),
    );
    const stored = fx.rows();
    expect(stored.attempts).toHaveLength(1);
    const toolResults = stored.entries.flatMap((entry) =>
      (entry.model ?? []).flatMap((message) =>
        message.role === 'toolResult' ? [{ entry, message }] : [],
      ),
    );
    expect(toolResults).toHaveLength(1);
    expect(JSON.stringify(toolResults)).toContain('COMMITTED_NATIVE_RECEIPT');
    expect(toolResults[0].message.toolCallId).toBe(fx.calls[0].callId);
    expect(String(toolResults[0].entry.byTaskId)).toBe(fx.sourceFacts[0].toolTaskId);
    expect(stored.attempts[0].task_id).toBe(fx.sourceFacts[0].generationTaskId);
    expect(JSON.stringify(stored.entries)).toContain('FINAL_NATIVE_ANSWER');
    expect(JSON.parse(stored.attempts[0].outcome_json)).toMatchObject({
      cliUsageComplete: false,
      runBudget: { ceilingTokens: 1000 },
    });
  });

  it.each([false, true])(
    'refuses an injected qualifier as native broker admission before any CLI request (tools=%s)',
    async (tools) => {
      const fx = await fixture(true, tools, 2);
      expect(await fx.run()).toMatchObject({
        status: 'error',
        error: 'cli-native-launch-native-proof-required',
      });
      expect(fx.requests).toEqual([]);
      expect(fx.homes).toEqual([]);
      expect(fx.calls).toEqual([]);
      expect(fs.existsSync(path.join(fx.root, 'effect.txt'))).toBe(false);
      const stored = fx.rows();
      expect(stored.attempts).toHaveLength(1);
      const outcome = JSON.parse(stored.attempts[0].outcome_json);
      expect(outcome.cliUsageComplete).toBe(false);
      expect(outcome.runBudget.settledTokens).toBeUndefined();
      expect(outcome.runBudget.reservedTokens).toBeGreaterThan(0);
    },
  );

  it('treats maxRounds=1 as observational under Spec §31 without aborting a valid tool continuation', async () => {
    const fx = await fixture(false, true, 1);
    const result = await fx.run();
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.calls).toHaveLength(1);
    expect(fx.nativeReplies).toMatchObject([{ ok: true, output: 'COMMITTED_NATIVE_RECEIPT' }]);
    expect(fx.requests.filter((method) => method === 'session/prompt')).toHaveLength(1);
    expect(JSON.stringify(fx.rows().entries)).toContain('FINAL_NATIVE_ANSWER');
  });

  it('admits an unphased legacy media call through live owner/continuation validation under §31', async () => {
    const fx = await fixture(false, false, 1, true);
    const result = await fx.run();
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.legacyRefusals).toEqual([]);
    expect(fx.requests.filter((method) => method === 'session/prompt')).toHaveLength(1);
    expect(fx.calls).toEqual([]);
    expect(fx.nativeReplies).toEqual([]);
  });

  it('still refuses changed authentication at the last admitted round', async () => {
    const fx = await fixture(false, false, 1);
    fx.mutateSourceAtTerminal();
    const result = await fx.run();
    expect(result.status, JSON.stringify(result)).not.toBe('completed');
    const stored = fx.rows();
    expect(stored.attempts).toHaveLength(1);
    expect(JSON.parse(stored.attempts[0].outcome_json).cliProviderCompletion).toBeUndefined();
    expect(stored.attempts[0].usage_json).toBeNull();
  });

  it('admits a production author turn with ordinarySource validation through nativeReleaseConsent', async () => {
    const ok = await fixture(false, true, 2);
    const completed = await ok.runOrdinaryAuthor(false);
    expect(completed, JSON.stringify(completed)).toMatchObject({ status: 'completed' });
    expect(ok.calls).toHaveLength(1);
    expect(JSON.stringify(ok.rows().entries)).toContain('FINAL_NATIVE_ANSWER');
  });

  it('enforces mid-turn ordinarySource drift during a production author turn', async () => {
    const drifted = await fixture(false, true, 2);
    const refused = await drifted.runOrdinaryAuthor(true);
    expect(refused.status, JSON.stringify(refused)).not.toBe('completed');
    expect(drifted.calls).toHaveLength(1);
    expect(JSON.stringify(drifted.rows().entries)).not.toContain('FINAL_NATIVE_ANSWER');
  });

  it('retires completed present_result foreground before sealSummaryAdmissions while concurrent bg=1 compaction succeeds despite late HTTP MCP call', async () => {
    const fx = await fixture(false, true, 6, false, 'concurrent-bg-terminal');
    const running = fx.run();
    await fx.summaryEntered.promise;
    // Foreground commits present_result and MUST retire before bg=1 summary is released!
    await fx.fgRetired.promise;
    const fgMcp = fx.getFgMcp();
    expect(fgMcp).toBeDefined();
    // Send a late HTTP MCP request to the retired foreground endpoint while sealSummaryAdmissions waits on bg=1
    let lateText = '';
    try {
      const resp = await fx.callHttpMcp(fgMcp!, 77, 'present_result', {});
      lateText = await resp.text();
    } catch {
      lateText = 'connection-closed';
    }
    expect(lateText).not.toContain('cli-native-input-media-not-admitted');

    // Now release the concurrent bg=1 compaction summary -> must complete cleanly and persist!
    fx.releaseSummary();
    const result = await running;
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    const stored = fx.rows();
    expect(
      stored.compactions,
      JSON.stringify({
        attempts: stored.attempts,
        tasks: stored.tasks,
        submissions: stored.submissions,
        logs: fx.logs,
        trace: fx.trace,
        nativeReplies: fx.nativeReplies,
      }),
    ).toHaveLength(1);
    expect(
      stored.attempts.filter((a) => a.phase === 'compaction-summary').length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      fx.logs.some((line) => line.includes('background compaction maintenance degraded')),
    ).toBe(false);
    expect(JSON.stringify(stored.entries)).toContain('OWNED_BG_NATIVE_SUMMARY');
    expect(JSON.stringify(stored.entries)).toContain('PRESENTED_TO_AUTHOR');
    expect(fx.trace.indexOf('physical-closed:0')).toBeLessThan(
      fx.trace.indexOf('physical-closed:1'),
    );
  });

  it('degrades background compaction maintenance failure without rolling back committed present_result turn', async () => {
    const failedBg = await fixture(false, true, 6, false, 'concurrent-bg-terminal-fail');
    const runningFailedBg = failedBg.run();
    await failedBg.summaryEntered.promise;
    await failedBg.fgRetired.promise;
    failedBg.releaseSummary();
    const completed = await runningFailedBg;
    expect(completed, JSON.stringify(completed)).toMatchObject({ status: 'completed' });
    expect(failedBg.rows().compactions).toEqual([]);
    expect(
      failedBg.logs.some((line) => line.includes('background compaction maintenance degraded')),
    ).toBe(true);
    expect(JSON.stringify(failedBg.rows().entries)).toContain('PRESENTED_TO_AUTHOR');
  });

  it('still honors explicit outer Stop during post-done concurrent bg=1 compaction wait', async () => {
    const stopped = await fixture(false, true, 6, false, 'concurrent-bg-terminal-user-stop');
    const runningStopped = stopped.run();
    await stopped.summaryEntered.promise;
    await stopped.fgRetired.promise;
    stopped.cancel();
    stopped.releaseSummary();
    const aborted = await runningStopped;
    expect(aborted, JSON.stringify(aborted)).toEqual({ status: 'aborted' });
  });

  it('fails closed on concurrent HTTP MCP tools/list when external SQLite cancel_generation advances mid-flight', async () => {
    const fx = await fixture(false, true, 4, false, 'mid-flight-cancel-gen-revoke');
    const result = await fx.run();
    expect(fx.midFlightListReplies).toHaveLength(1);
    expect(fx.midFlightListReplies[0]!.ok).toBe(false);
    expect(result.status, JSON.stringify(result)).not.toBe('completed');
    expect(JSON.stringify(fx.rows().entries)).not.toContain('FINAL_NATIVE_ANSWER');
  });

  it('fails closed on concurrent HTTP MCP tools/list when CLI bridge consent is revoked mid-flight', async () => {
    const fx = await fixture(false, true, 4, false, 'mid-flight-consent-revoke');
    const result = await fx.run();
    expect(fx.midFlightListReplies).toHaveLength(1);
    expect(fx.midFlightListReplies[0]!.ok).toBe(false);
    expect(result.status, JSON.stringify(result)).not.toBe('completed');
    expect(JSON.stringify(fx.rows().entries)).not.toContain('FINAL_NATIVE_ANSWER');
  });

  it('admits concurrent HTTP MCP tools/list and queued tools/call while first tool is live in-flight', async () => {
    const fx = await fixture(false, true, 4, false, 'mid-flight-concurrent-live');
    const result = await fx.run();
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.midFlightListReplies).toHaveLength(1);
    expect(fx.midFlightListReplies[0]!.ok).toBe(true);
    expect(fx.midFlightListReplies[0]!.body).toContain(effectTool.id);
    expect(fx.calls).toHaveLength(2);
    expect(fx.nativeReplies).toHaveLength(2);
    for (const reply of fx.nativeReplies as Array<{ ok: boolean; body?: string }>) {
      expect(reply.ok).toBe(true);
      expect(reply.body).toContain('COMMITTED_NATIVE_RECEIPT');
    }
    expect(JSON.stringify(fx.rows().entries)).toContain('FINAL_NATIVE_ANSWER');
  });
});
