// Wave 14 backend fixes regression suite:
//   Fix 1: ACP supplement retirement preserves shared anchor prepared turn without cli-acp-prepared-turn-closed
//   Fix 2: enhanced-generation:resolve-goals ignores non-root workbench-input:* / auxiliary bindings
//   Fix 3a: consumed unanswered supplement receipts auto-converge to responded; unconsumed stay recovery
//   Fix 3b + #919: guarded workbench:cancel-message withdraws a single queued steer item while preserving siblings
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { methods } from '@agentclientprotocol/sdk';
import {
  WORKSPACE_DIRECTORY_NAME,
  enhancedGenerationConfigSchema,
  stringifyFlatYaml,
  workbenchCancelMessageResultSchema,
  workbenchMessageReceiptSchema,
  type CliTurnInput,
  type Json,
  type PiNativeTurnInput,
  type TextGenerationResponse,
  type WorkbenchMessageInput,
} from '@closure/shared-contracts';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(`synthetic:${text}`),
    decryptString: (bytes: Buffer) => bytes.toString().slice(10),
  },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected native image access');
    },
  },
}));

vi.mock('../main/db/sqliteVecVectorStore', () => ({
  SqliteVecVectorStore: {
    open: () => {
      throw new Error('unexpected vector operation');
    },
  },
}));

import { createAgyBridgeRegistry, type BridgeSessionRecord } from '../main/ipc/agyBridge';
import { _setModelConfigDirForTest } from '../main/ipc/configIpc';
import { allowPath, revokePath } from '../main/ipc/pathGuard';
import { ShowcaseSandboxReadonlyError } from '../main/ipc/showcaseExecutionPolicy';
import {
  ACP_BOUNDARY_ENDED_CANCEL_REASON,
  createAntigravityAcpAdapter,
} from '../main/runtime/cliBridge/antigravityAcpAdapter';
import { disposeAntigravityAcpHostPool } from '../main/runtime/cliBridge/antigravityAcpHostPool';
import { resetAcpSchedulersForTest } from '../main/runtime/cliBridge/antigravityAcpScheduler';
import type { prepareAgyAcpLaunch } from '../main/runtime/cliBridge/antigravityAcpLaunch';
import { setCliBridgeConsent } from '../main/runtime/cliBridge/consent';
import {
  bindPreparedReleaseValidation,
  registerNativeReleaseValidation,
} from '../main/runtime/cliBridge/nativeReleaseGuard';
import { registerCliProviderAdapter } from '../main/runtime/cliBridge/providerRegistry';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { applyClosurePiHostSchema } from '../main/runtime/piDurable/hostSchema';
import { createGatewayModels } from '../main/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '../main/runtime/piDurable/nativeOperation';
import { BetterSqliteAdapter } from '../main/runtime/piDurable/sqliteAdapter';
import { readWorkbenchMessageReceipt } from '../main/runtime/piDurable/workbenchMessages';
import { canonicalJsonHash } from '../main/runtime/storeRuntimeCore';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { acpAgent, acpInput, acpMemoryWire, deferred } from './antigravityAcpFixture';
import { rmBestEffort } from './rmBestEffort';

const cleanups: Array<() => Promise<unknown> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  await disposeAntigravityAcpHostPool();
  resetAcpSchedulersForTest();
  _setModelConfigDirForTest(null);
});

afterAll(() => {
  _setModelConfigDirForTest(null);
});

function makeTempRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  allowPath(root);
  cleanups.push(() => {
    revokePath(root);
    rmBestEffort(root);
  });
  return root;
}

function writeSyntheticAuth(root: string): string {
  const authSource = path.join(root, 'synthetic-auth', '.gemini');
  fs.mkdirSync(path.join(authSource, 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(authSource, 'oauth_creds.json'), 'NONSECRET_SYNTHETIC_AUTH');
  fs.writeFileSync(path.join(authSource, 'antigravity-cli', 'settings.json'), '{}');
  fs.writeFileSync(
    path.join(authSource, 'antigravity-cli', 'antigravity-oauth-token'),
    JSON.stringify({
      auth_method: 'consumer',
      token: {
        access_token: 'NONSECRET_SYNTHETIC_ACCESS',
        token_type: 'Bearer',
        expiry: '2099-01-01T00:00:00Z',
      },
    }),
  );
  return authSource;
}

describe('Wave 14 Fix 1: ACP supplement retirement preserves shared anchor prepared turn', () => {
  it('completes a supplement-triggered ACP physical rebuild without cli-acp-prepared-turn-closed and cleans all leases', async () => {
    const root = makeTempRoot('closure-w14-fix1-');
    saveProject(root, createEmptyProjectDocument('Wave 14 Fix 1 ACP supplement fixture'));
    const executable = path.join(root, 'synthetic-acp.exe');
    fs.writeFileSync(executable, 'SYNTHETIC_ACP_BINARY_V1', { encoding: 'utf8', mode: 0o755 });
    const authSource = writeSyntheticAuth(root);

    const ref = { keyId: 'w14-acp', modelId: 'synthetic-acp-model' };
    const configDir = path.join(root, 'model-config');
    fs.mkdirSync(path.join(configDir, 'keys'), { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'keys', `${ref.keyId}.yaml`),
      stringifyFlatYaml({
        id: ref.keyId,
        name: 'Synthetic W14 ACP',
        protocol: 'antigravity-cli',
        cliExecutable: executable,
        cliConfigRef: authSource,
        'models.0.id': ref.modelId,
        'models.0.alias': ref.modelId,
        'models.0.capability': 'text',
        'models.0.enabled': true,
        'models.0.defaults.contextWindow': 200_000,
      }),
      'utf8',
    );
    _setModelConfigDirForTest(configDir);
    setCliBridgeConsent('antigravity-cli', 'granted');

    const registry = createAgyBridgeRegistry({ warn: () => {} });
    cleanups.push(() => {
      registry.disposeAll();
    });

    const toolEntered = deferred<void>();
    const releaseTool = deferred<void>();

    let bridgeRecord: BridgeSessionRecord | undefined;
    let checkAnchor: () => Promise<void> = async () => {};
    let runSignal = new AbortController().signal;
    const wires: ReturnType<typeof acpMemoryWire>[] = [];
    const physicalInputs: CliTurnInput[] = [];
    const physicalClosed = new Set<number>();
    let launchCloseCount = 0;
    let launchCloseCountDuringSecondRun = -1;
    let assertCurrentPasses = 0;
    let promptCount = 0;
    let sessionCount = 0;

    const launch: Awaited<ReturnType<typeof prepareAgyAcpLaunch>> = {
      executable,
      sourceDigest: 'b'.repeat(64),
      async assertCurrent(extra) {
        extra?.throwIfAborted();
        if (fs.readFileSync(executable, 'utf8') !== 'SYNTHETIC_ACP_BINARY_V1') {
          throw new Error('cli-acp-executable-changed');
        }
        assertCurrentPasses++;
      },
      configure(value, _deadline, current) {
        runSignal = value;
        checkAnchor = current;
      },
      async start(homeOrOpts) {
        await checkAnchor();
        const baseRoot =
          typeof homeOrOpts === 'string'
            ? homeOrOpts
            : (homeOrOpts?.rootDir ?? path.join(root, 'profiles'));
        const index = wires.length;
        const home = path.join(baseRoot, `ephemeral-run-${index}`);
        fs.mkdirSync(home, { recursive: true });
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
            const callIdx = promptCount++;
            if (callIdx === 0) {
              // Trigger real MCP native tool dispatch, then wait for supplement retirement to abort this old stream.
              await bridgeRecord!.nativeDispatch!('call-read-1', 'read_note', {});
              // Should have been retired for supplement before finishing this prompt.
              await new Promise<void>((_, reject) => {
                if (runSignal.aborted) {
                  reject(runSignal.reason ?? new Error('aborted'));
                  return;
                }
                runSignal.addEventListener(
                  'abort',
                  () => reject(runSignal.reason ?? new Error('aborted')),
                  { once: true },
                );
              });
              return { stopReason: 'end_turn' };
            }
            launchCloseCountDuringSecondRun = launchCloseCount;
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'FINAL_SUPPLEMENT_ANSWER' },
              },
            });
            return { stopReason: 'end_turn' };
          },
          {
            newSession: () => ({
              sessionId: `synthetic-session-${sessionCount++}`,
              configOptions: options,
            }),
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
                await checkAnchor();
                runSignal.throwIfAborted();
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
            wire.connection.close();
            fs.rmSync(home, { recursive: true, force: true });
            physicalClosed.add(index);
          },
        };
      },
      async finishProcesses() {
        for (let i = 0; i < wires.length; i++) {
          wires[i].connection.close();
          physicalClosed.add(i);
        }
      },
      async close() {
        launchCloseCount++;
        for (let i = 0; i < wires.length; i++) {
          wires[i].connection.close();
          physicalClosed.add(i);
        }
      },
    };

    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      homeRoot: path.join(root, 'profiles'),
      prepareLaunch: async () => launch,
      qualify: async () => ({
        toolIsolation: 'verified',
        executableVersion: 'synthetic-test-only',
      }),
      observeBridge: (value) => {
        bridgeRecord = value;
      },
    });
    const origPrepare = adapter.prepareTurn!.bind(adapter);
    adapter.prepareTurn = async (...args) => {
      const prepared = await origPrepare(...args);
      const origRun = prepared.run.bind(prepared);
      prepared.run = (input, callbacks) => {
        physicalInputs.push(input);
        return origRun(input, callbacks);
      };
      return prepared;
    };
    const unregister = registerCliProviderAdapter(adapter);
    cleanups.push(() => unregister());

    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('Unexpected HTTP dispatch');
      },
    });
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'synthetic',
      contextWindow: 200_000,
      maxOutputTokens: 2048,
    });
    gateway.ensureModel({ ...ref, contextWindow: 200_000, maxTokens: 2048 });

    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 100_000 }) },
    });
    cleanups.push(() => host.close());

    const abort = new AbortController();
    cleanups.push(() => {
      releaseTool.resolve();
      abort.abort();
    });

    const turnPromise = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'w14-acp-session',
        requestId: 'turn:w14-acp-1',
        modelRef: ref,
        userContent: 'Read the note first.',
        externalMode: 'closure-tools',
        permissionMode: 'execution',
        maxRounds: 5,
        runPlan: { planId: 'w14-plan' },
        tools: [
          {
            id: 'read_note',
            description: 'Read fixture note',
            parametersJson: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
        abort: abort.signal,
        onEvent: () => {},
      } satisfies PiNativeTurnInput,
      async () => {
        toolEntered.resolve();
        await releaseTool.promise;
        return { output: 'TOOL_NOTE_CONTENT' };
      },
    );
    void turnPromise.catch(() => undefined);

    await Promise.race([
      toolEntered.promise,
      turnPromise.then((res) => {
        throw new Error(`Fix 1 turn ended before toolEntered: ${JSON.stringify(res)}`);
      }),
    ]);
    const liveTarget = await host.ports.readNativeWorkbenchTarget!({
      projectPath: root,
      sessionId: 'w14-acp-session',
    });
    expect(liveTarget).toBeDefined();

    const supplement: WorkbenchMessageInput = {
      id: 'w14-sup-1',
      text: 'Also emphasize the rain outside the window.',
      target: liveTarget!,
    };
    const queuedReceipt = await host.ports.sendNativeWorkbenchMessage!(supplement);
    expect(queuedReceipt.state).toBe('queued');

    releaseTool.resolve();
    const outcome = await turnPromise;

    expect(
      outcome,
      JSON.stringify({ outcome, physicalCalls: physicalInputs.length }),
    ).toMatchObject({ status: 'completed' });
    expect(physicalInputs).toHaveLength(2);
    expect(physicalInputs[0].sessionId).not.toBe(physicalInputs[1].sessionId);
    expect(
      physicalInputs[1].messages.some(
        (m) =>
          m.role === 'user' &&
          typeof m.content === 'string' &&
          m.content.includes('Also emphasize the rain'),
      ),
    ).toBe(true);
    // Anchor launch MUST stay open during successor rebuild (zero cli-acp-prepared-turn-closed),
    // while outer turn teardown + warm-host disposal closes all leases cleanly.
    expect(launchCloseCountDuringSecondRun).toBe(0);
    expect(promptCount).toBe(2);
    expect(launchCloseCount).toBeGreaterThanOrEqual(1);
    expect(assertCurrentPasses).toBeGreaterThan(0);
    await disposeAntigravityAcpHostPool();
    expect(physicalClosed.size).toBe(wires.length);

    const finalReceipt = await host.ports.readNativeWorkbenchMessage!(supplement);
    expect(finalReceipt.state).toBe('responded');
  }, 30_000);

  it('still fails closed and marks prepared closed on real model errors, user aborts, and binary tampering', async () => {
    const root = makeTempRoot('closure-w14-fix1-neg-');
    const executable = path.join(root, 'synthetic-acp-neg.exe');
    fs.writeFileSync(executable, 'SYNTHETIC_ACP_NEG_V1', { encoding: 'utf8', mode: 0o755 });
    const authSource = writeSyntheticAuth(root);
    const registry = createAgyBridgeRegistry({ warn: () => {} });
    cleanups.push(() => registry.disposeAll());

    const makePreparedCase = async (
      mode: 'model-error' | 'user-abort' | 'boundary-retire' | 'binary-tamper',
    ) => {
      let launchClosed = 0;
      let physicalStarted = 0;
      let physicalClosed = 0;
      let wireRef: ReturnType<typeof acpMemoryWire> | undefined;
      const started = deferred<void>();
      const launch: Awaited<ReturnType<typeof prepareAgyAcpLaunch>> = {
        executable,
        sourceDigest: 'c'.repeat(64),
        async assertCurrent(extra) {
          extra?.throwIfAborted();
          if (fs.readFileSync(executable, 'utf8') !== 'SYNTHETIC_ACP_NEG_V1') {
            throw new Error('cli-acp-executable-tampered');
          }
        },
        configure() {},
        async start(homeOrOpts) {
          physicalStarted++;
          const baseRoot =
            typeof homeOrOpts === 'string'
              ? homeOrOpts
              : (homeOrOpts?.rootDir ?? path.join(root, 'profiles'));
          const home = path.join(baseRoot, `neg-${mode}`);
          fs.mkdirSync(home, { recursive: true });
          const modelOptions = [
            {
              id: 'model',
              name: 'Model',
              type: 'select' as const,
              currentValue: 'synthetic-model',
              options: [{ name: 'Synthetic', value: 'synthetic-model' }],
            },
          ];
          const app = acpAgent(
            async () => {
              started.resolve();
              if (mode === 'model-error') {
                throw new Error('synthetic-provider-crash');
              }
              await new Promise<void>(() => {});
              return { stopReason: 'end_turn' };
            },
            {
              newSession: () => ({ sessionId: `neg-acp-${mode}`, configOptions: modelOptions }),
            },
          ).onRequest(methods.agent.session.setConfigOption, () => ({
            configOptions: modelOptions,
          }));
          const wire = acpMemoryWire(app);
          wireRef = wire;
          return {
            streams: wire.streams,
            workspace: {
              runId: `neg-${mode}`,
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
              physicalClosed++;
              wire.connection.close();
              fs.rmSync(home, { recursive: true, force: true });
            },
          };
        },
        async finishProcesses() {
          wireRef?.connection.close();
        },
        async close() {
          launchClosed++;
          wireRef?.connection.close();
        },
      };

      const adapter = createAntigravityAcpAdapter({
        registry: () => registry,
        homeRoot: path.join(root, 'profiles'),
        prepareLaunch: async () => launch,
        qualify: async () => ({ toolIsolation: 'verified', executableVersion: 'synthetic-neg' }),
      });

      const baseAbort = new AbortController();
      const input = acpInput({
        executable,
        configRef: authSource,
        projectPath: root,
        sessionId: `neg-session-${mode}`,
        requestId: `neg-req-${mode}`,
        signal: baseAbort.signal,
      });

      const prepared = await adapter.prepareTurn!(input);
      if (mode === 'binary-tamper') {
        fs.writeFileSync(executable, 'TAMPERED_BINARY', { encoding: 'utf8', mode: 0o755 });
        await expect(prepared.assertCurrent(new AbortController().signal)).rejects.toThrow(
          'cli-acp-executable-tampered',
        );
        fs.writeFileSync(executable, 'SYNTHETIC_ACP_NEG_V1', { encoding: 'utf8', mode: 0o755 });
        await prepared.close();
        return { launchClosed, physicalClosed };
      }

      const callbacks = {
        onDelta: () => {},
        onAssistant: async () => [],
        onVisibleRound: () => {},
        onUsage: () => {},
        onInputMediaAccess: async () => {},
      };
      const unregisterRelease = registerNativeReleaseValidation(
        prepared,
        input,
        callbacks,
        async () => {},
      );
      const unbindRelease = bindPreparedReleaseValidation(prepared, prepared, input, callbacks);
      const runPromise = prepared.run(input, callbacks);
      try {
        await Promise.race([
          started.promise,
          runPromise.then(
            () => {
              throw new Error(`Fix 1 neg (${mode}) finished before started`);
            },
            (err) => {
              throw new Error(
                `Fix 1 neg (${mode}) rejected before started: ${err instanceof Error ? err.message : String(err)}`,
              );
            },
          ),
        ]);

        if (mode === 'user-abort') {
          baseAbort.abort(new Error('user-cancelled-turn'));
        } else if (mode === 'boundary-retire') {
          await adapter.cancel!(input.sessionId, ACP_BOUNDARY_ENDED_CANCEL_REASON);
        }

        await expect(runPromise).rejects.toThrow();
      } finally {
        unbindRelease();
        unregisterRelease();
      }

      if (mode === 'boundary-retire') {
        // Supplement boundary retirement preserves prepared anchor and does NOT prematurely close launch.
        expect(launchClosed).toBe(0);
        await expect(prepared.assertCurrent(new AbortController().signal)).resolves.toBeUndefined();
        await prepared.close();
        expect(launchClosed).toBe(1);
      } else {
        // Real model errors and user aborts MUST mark prepared failed & close launch immediately.
        expect(launchClosed).toBe(1);
        await expect(prepared.assertCurrent(new AbortController().signal)).rejects.toThrow(
          'cli-acp-prepared-turn-closed',
        );
      }
      await disposeAntigravityAcpHostPool();
      expect(physicalClosed).toBe(physicalStarted);
      return { launchClosed, physicalClosed };
    };

    await makePreparedCase('model-error');
    await makePreparedCase('user-abort');
    await makePreparedCase('boundary-retire');
    await makePreparedCase('binary-tamper');
  }, 30_000);
});

describe('Wave 14 Fix 2: resolveNativeEnhancedGoals skips non-root workbench-input:* bindings', () => {
  it('resolves armed enhanced goals cleanly even when newer workbench-input:* and workbench-mode:* rows exist', async () => {
    const projectPath = makeTempRoot('closure-w14-fix2-');
    saveProject(projectPath, createEmptyProjectDocument('Wave 14 Fix 2 Enhanced Goals fixture'));

    const directModelRef = { keyId: 'uncensored', modelId: 'direct-r18' };
    const enhanced = enhancedGenerationConfigSchema.parse({
      manualEnabled: false,
      executionMode: 'tvd',
      r18TagDirectTrigger: true,
      directModel: directModelRef,
    });
    const configDir = path.join(projectPath, 'model-config');
    fs.mkdirSync(path.join(configDir, 'keys'), { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'keys', 'primary.yaml'),
      stringifyFlatYaml({
        id: 'primary',
        name: 'Primary',
        protocol: 'openai-compatible',
        baseUrl: 'https://primary.invalid/v1',
        apiKey: 'synthetic',
        'models.0.id': 'primary-draft',
        'models.0.alias': 'primary-draft',
        'models.0.capability': 'text',
        'models.0.enabled': true,
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(configDir, 'keys', 'uncensored.yaml'),
      stringifyFlatYaml({
        id: 'uncensored',
        name: 'Uncensored',
        protocol: 'openai-compatible',
        baseUrl: 'https://uncensored.invalid/v1',
        apiKey: 'synthetic',
        providerTag: 'unmoderated',
        'models.0.id': 'direct-r18',
        'models.0.alias': 'direct-r18',
        'models.0.capability': 'text',
        'models.0.enabled': true,
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(configDir, 'enhanced-generation.yaml'),
      `enhancedGeneration: ${JSON.stringify(JSON.stringify(enhanced))}\n`,
      'utf8',
    );
    _setModelConfigDirForTest(configDir);

    const toolEntered = deferred<void>();
    const releaseTool = deferred<void>();

    let callIndex = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
        callIndex++;
        if (callIndex === 1 && call.payload.request.tools?.length) {
          return {
            model: call.payload.ref.modelId,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [{ id: 'call-1', name: 'read_note', arguments: '{}' }],
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          };
        }
        return {
          model: call.payload.ref.modelId,
          text: 'Enhanced armed turn completed.',
          finishReason: 'stop',
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        };
      },
    });
    gateway.setModelHardLimits('primary', 'primary-draft', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 16_384,
      maxOutputTokens: 2048,
    });
    gateway.setModelHardLimits('uncensored', 'direct-r18', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 16_384,
      maxOutputTokens: 2048,
    });

    const host: ClosureDialogueHost = await openClosureDialogueHost({
      projectPath,
      actor: 'w14-fix2',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 500_000 }) },
    });
    cleanups.push(() => host.close());

    const readTool = {
      id: 'read_note',
      description: 'Read note',
      parametersJson: { type: 'object', properties: {}, additionalProperties: false },
    };
    const capture = captureNativeOperation(
      {
        projectPath,
        runPlan: { planId: 'w14-fix2-plan' },
        roles: {
          'dialogue-root': {
            slot: 'configured-default',
            toolCandidates: [readTool],
            permissionMode: 'execution',
            maxRounds: 4,
          },
        },
      },
      () => ({ ceilingTokens: 500_000 }),
    );

    const abort = new AbortController();
    cleanups.push(() => {
      releaseTool.resolve();
      abort.abort();
    });
    const turnPromise = host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'w14-fix2-session',
        requestId: 'turn:w14-fix2:root',
        userContent: 'Begin chapter draft.',
        systemPrompt: 'Orchestrate.',
        modelRef: { keyId: 'primary', modelId: 'primary-draft' },
        tools: [readTool],
        toolCandidates: [readTool],
        resolveTools: async () => [readTool],
        permissionMode: 'execution',
        operationCapture: capture,
        runPlan: { planId: 'w14-fix2-plan' },
        maxRounds: 4,
        abort: abort.signal,
        onEvent: () => {},
      },
      async () => {
        toolEntered.resolve();
        await releaseTool.promise;
        return { output: 'Note loaded.' };
      },
    );
    void turnPromise.catch(() => undefined);

    await Promise.race([
      toolEntered.promise,
      turnPromise.then((res) => {
        throw new Error(`Fix 2 turn ended before toolEntered: ${JSON.stringify(res)}`);
      }),
    ]);
    const target = await host.ports.readNativeWorkbenchTarget!({
      projectPath,
      sessionId: 'w14-fix2-session',
    });
    expect(target).toBeDefined();

    // Send a real supplement + mode switch so newer non-root workbench-* bindings are committed.
    await host.ports.sendNativeWorkbenchMessage!({
      id: 'sup-fix2',
      text: 'Keep tone tense.',
      target: target!,
    });
    releaseTool.resolve();
    const outcome = await turnPromise;
    expect(outcome.status).toBe('completed');

    // Also explicitly verify the exact production failure shape from #914:
    // a newer `workbench-input:*` binding row carrying the root operation's binding_json.
    const dbPath = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    const db = new Database(dbPath);
    let rootBindingRow: {
      conversation_id: string;
      request_id: string;
      payload_hash: string;
      binding_json: string;
      created_at_ms: number;
    };
    try {
      rootBindingRow = db
        .prepare(
          "SELECT conversation_id, request_id, payload_hash, binding_json, created_at_ms FROM closure_pi_bindings WHERE request_id = 'turn:w14-fix2:root'",
        )
        .get() as typeof rootBindingRow;
      expect(rootBindingRow).toBeDefined();
      db.prepare(
        'INSERT OR REPLACE INTO closure_pi_bindings(conversation_id, request_id, payload_hash, binding_json, created_at_ms) VALUES(?, ?, ?, ?, ?)',
      ).run(
        rootBindingRow.conversation_id,
        'workbench-input:sup-fix2-explicit',
        rootBindingRow.payload_hash,
        rootBindingRow.binding_json,
        rootBindingRow.created_at_ms + 50_000,
      );
      db.prepare(
        'INSERT OR REPLACE INTO closure_pi_bindings(conversation_id, request_id, payload_hash, binding_json, created_at_ms) VALUES(?, ?, ?, ?, ?)',
      ).run(
        rootBindingRow.conversation_id,
        'workbench-mode:mode-switch-explicit',
        rootBindingRow.payload_hash,
        rootBindingRow.binding_json,
        rootBindingRow.created_at_ms + 60_000,
      );
    } finally {
      db.close();
    }

    // Must NOT throw PiAdmissionAuthorityError('policy-denied')!
    const resolved = await host.ports.resolveNativeEnhancedGoals!({
      projectPath,
      sessionId: 'w14-fix2-session',
    });
    expect(resolved).toEqual({ status: 'available', goals: [] });

    // Negative control: a tampered/forged root-named binding pointing to a non-existent foreign request still fails closed.
    const db2 = new Database(dbPath);
    try {
      const parsed = JSON.parse(rootBindingRow.binding_json) as {
        authority?: { revisions?: Record<string, string> };
      };
      const forgedOp = JSON.parse(parsed.authority!.revisions!['closure.operation']);
      forgedOp.originalRequestId = 'turn:forged-foreign-request';
      parsed.authority!.revisions!['closure.operation'] = JSON.stringify(forgedOp);
      db2
        .prepare(
          'INSERT OR REPLACE INTO closure_pi_bindings(conversation_id, request_id, payload_hash, binding_json, created_at_ms) VALUES(?, ?, ?, ?, ?)',
        )
        .run(
          rootBindingRow.conversation_id,
          'turn:tampered-newer-root',
          rootBindingRow.payload_hash,
          JSON.stringify(parsed),
          rootBindingRow.created_at_ms + 90_000,
        );
    } finally {
      db2.close();
    }
    await expect(
      host.ports.resolveNativeEnhancedGoals!({ projectPath, sessionId: 'w14-fix2-session' }),
    ).rejects.toThrow();
  }, 30_000);
});

describe('Wave 14 Fix 3a: consumed unanswered supplement receipts auto-converge to responded', () => {
  function createReceiptDb() {
    const db = BetterSqliteAdapter.open(':memory:');
    cleanups.push(() => db.close());
    db.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
      tx.execSync(
        'CREATE TABLE submissions(id INTEGER, conversation_id INTEGER, request_id TEXT, record TEXT);' +
          'CREATE TABLE entries(id INTEGER, conversation_id INTEGER, record TEXT);' +
          'CREATE TABLE tasks(id INTEGER, conversation_id INTEGER, record TEXT);',
      );
    });
    const input: WorkbenchMessageInput = {
      id: 'sup-1346',
      text: '把结尾改成雨夜重逢',
      target: {
        operation: {
          projectPath: 'project-x',
          sessionId: 'sess-1',
          originalRequestId: 'turn:origin',
        },
        conversationId: '1',
        taskId: '1345',
        attemptId: 'att-1345',
        inputRevision: 1,
      },
    };
    db.transactionSync((tx) => {
      tx.runSync(
        'INSERT INTO entries VALUES(?, ?, ?)',
        100,
        1,
        JSON.stringify({
          kind: 'closure.workbench-input-accepted',
          data: { id: input.id, inputHash: canonicalJsonHash(input as unknown as Json), input },
        }),
      );
      tx.runSync(
        'INSERT INTO entries VALUES(?, ?, ?)',
        1346,
        1,
        JSON.stringify({ kind: 'closure.workbench-input', data: input }),
      );
      tx.runSync(
        'INSERT INTO submissions VALUES(?, ?, ?, ?)',
        42,
        1,
        'workbench-input:sup-1346',
        JSON.stringify({ type: 'input', status: 'unanswered', reason: 'model_error', entry: 1346 }),
      );
    });
    return { db, input };
  }

  it('projects placed unanswered supplement as responded when a subsequent completed pi.generation consumed it', () => {
    const { db, input } = createReceiptDb();
    db.transactionSync((tx) => {
      tx.runSync(
        `INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,carrier_attempt,cutoff,actor,model_provider,model_id,status,admitted_at_ms,outcome_json)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        'att-1347',
        '1',
        '1347',
        'generation',
        0,
        '1346',
        'author',
        'p',
        'm',
        'settled',
        2,
        '{}',
      );
      tx.runSync(
        'INSERT INTO entries VALUES(?, ?, ?)',
        1378,
        1,
        JSON.stringify({
          kind: 'pi.assistant',
          byTaskId: 1347,
          model: [
            {
              role: 'assistant',
              stopReason: 'stop',
              content: [{ type: 'text', text: '已按雨夜重逢改写。' }],
            },
          ],
        }),
      );
      tx.runSync(
        'INSERT INTO tasks VALUES(?, ?, ?)',
        1347,
        1,
        JSON.stringify({
          kind: 'pi.generation',
          state: {
            status: 'terminal',
            outcome: { status: 'completed', result: { entryId: 1378 } },
          },
        }),
      );
    });

    const receipt = db.transactionSync((tx) => readWorkbenchMessageReceipt(tx, input));
    expect(receipt).toMatchObject({
      id: 'sup-1346',
      submissionId: '42',
      state: 'responded',
      entryId: '1346',
      admittedTaskId: '1347',
      admittedAttemptId: 'att-1347',
      answerEntryId: '1378',
    });
    expect(() => workbenchMessageReceiptSchema.parse(receipt)).not.toThrow();
  });

  it('keeps unanswered supplements in recovery when unconsumed, reset-separated, unplaced, or error-answered', () => {
    // Case A: no subsequent completed generation
    {
      const { db, input } = createReceiptDb();
      const receipt = db.transactionSync((tx) => readWorkbenchMessageReceipt(tx, input));
      expect(receipt).toMatchObject({ state: 'recovery', reason: 'model_error' });
    }

    // Case B: intervening pi.reset (head: 'self') between entry 1346 and subsequent generation 1378
    {
      const { db, input } = createReceiptDb();
      db.transactionSync((tx) => {
        tx.runSync(
          'INSERT INTO entries VALUES(?, ?, ?)',
          1350,
          1,
          JSON.stringify({ kind: 'pi.reset', head: 'self' }),
        );
        tx.runSync(
          `INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,carrier_attempt,cutoff,actor,model_provider,model_id,status,admitted_at_ms,outcome_json)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          'att-1347',
          '1',
          '1347',
          'generation',
          0,
          '1355',
          'author',
          'p',
          'm',
          'settled',
          2,
          '{}',
        );
        tx.runSync(
          'INSERT INTO entries VALUES(?, ?, ?)',
          1378,
          1,
          JSON.stringify({
            kind: 'pi.assistant',
            byTaskId: 1347,
            model: [
              {
                role: 'assistant',
                stopReason: 'stop',
                content: [{ type: 'text', text: '重置后的回答' }],
              },
            ],
          }),
        );
        tx.runSync(
          'INSERT INTO tasks VALUES(?, ?, ?)',
          1347,
          1,
          JSON.stringify({
            kind: 'pi.generation',
            state: {
              status: 'terminal',
              outcome: { status: 'completed', result: { entryId: 1378 } },
            },
          }),
        );
      });
      const receipt = db.transactionSync((tx) => readWorkbenchMessageReceipt(tx, input));
      expect(receipt).toMatchObject({ state: 'recovery', reason: 'model_error' });
    }

    // Case C: unplaced (entry === undefined) even with a subsequent completed generation
    {
      const { db, input } = createReceiptDb();
      db.transactionSync((tx) => {
        tx.runSync(
          'UPDATE submissions SET record=? WHERE id=42',
          JSON.stringify({ type: 'input', status: 'unanswered', reason: 'model_error' }),
        );
        tx.runSync(
          `INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,carrier_attempt,cutoff,actor,model_provider,model_id,status,admitted_at_ms,outcome_json)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          'att-1347',
          '1',
          '1347',
          'generation',
          0,
          '1346',
          'author',
          'p',
          'm',
          'settled',
          2,
          '{}',
        );
        tx.runSync(
          'INSERT INTO entries VALUES(?, ?, ?)',
          1378,
          1,
          JSON.stringify({
            kind: 'pi.assistant',
            byTaskId: 1347,
            model: [
              {
                role: 'assistant',
                stopReason: 'stop',
                content: [{ type: 'text', text: '其他回合回答' }],
              },
            ],
          }),
        );
        tx.runSync(
          'INSERT INTO tasks VALUES(?, ?, ?)',
          1347,
          1,
          JSON.stringify({
            kind: 'pi.generation',
            state: {
              status: 'terminal',
              outcome: { status: 'completed', result: { entryId: 1378 } },
            },
          }),
        );
      });
      const receipt = db.transactionSync((tx) => readWorkbenchMessageReceipt(tx, input));
      expect(receipt).toMatchObject({ state: 'recovery', reason: 'model_error' });
    }

    // Case D: subsequent generation's pi.assistant ended with stopReason: 'error'
    {
      const { db, input } = createReceiptDb();
      db.transactionSync((tx) => {
        tx.runSync(
          `INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,carrier_attempt,cutoff,actor,model_provider,model_id,status,admitted_at_ms,outcome_json)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          'att-1347',
          '1',
          '1347',
          'generation',
          0,
          '1346',
          'author',
          'p',
          'm',
          'settled',
          2,
          '{}',
        );
        tx.runSync(
          'INSERT INTO entries VALUES(?, ?, ?)',
          1378,
          1,
          JSON.stringify({
            kind: 'pi.assistant',
            byTaskId: 1347,
            model: [
              {
                role: 'assistant',
                stopReason: 'error',
                content: [{ type: 'text', text: '失败输出' }],
              },
            ],
          }),
        );
        tx.runSync(
          'INSERT INTO tasks VALUES(?, ?, ?)',
          1347,
          1,
          JSON.stringify({
            kind: 'pi.generation',
            state: {
              status: 'terminal',
              outcome: { status: 'completed', result: { entryId: 1378 } },
            },
          }),
        );
      });
      const receipt = db.transactionSync((tx) => readWorkbenchMessageReceipt(tx, input));
      expect(receipt).toMatchObject({ state: 'recovery', reason: 'model_error' });
    }
  });
});

describe('Wave 14 Fix 3b + #919: multi-queue steer cancellation & 00000 sandbox write guard', () => {
  it('cancels only the targeted middle queued supplement while preserving sibling order, delivery, and honesty', async () => {
    const root = makeTempRoot('closure-w14-fix3b-');
    saveProject(root, createEmptyProjectDocument('Wave 14 Fix 3b Multi-queue Cancel fixture'));
    const configDir = path.join(root, 'model-config');
    fs.mkdirSync(path.join(configDir, 'keys'), { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'keys', 'k.yaml'),
      stringifyFlatYaml({
        id: 'k',
        name: 'Fixture Key',
        protocol: 'openai-compatible',
        baseUrl: 'https://fixture.invalid/v1',
        apiKey: 'synthetic',
        'models.0.id': 'fixture-model',
        'models.0.alias': 'fixture-model',
        'models.0.capability': 'text',
        'models.0.enabled': true,
      }),
      'utf8',
    );
    _setModelConfigDirForTest(configDir);

    const toolEntered = deferred<void>();
    const releaseTool = deferred<void>();

    const seenModelCalls: Array<Array<{ role: string; text: string }>> = [];
    let dispatchCount = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
        dispatchCount++;
        const flattened = call.payload.request.messages.map((m) => ({
          role: m.role,
          text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        }));
        seenModelCalls.push(flattened);
        if (dispatchCount === 1) {
          return {
            model: 'fixture-model',
            text: '',
            finishReason: 'tool_use',
            toolCalls: [{ id: 'tool-1', name: 'read_note', arguments: '{}' }],
            usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 },
          };
        }
        return {
          model: 'fixture-model',
          text: 'Delivered remaining queued supplements cleanly.',
          finishReason: 'stop',
          usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 },
        };
      },
    });
    gateway.setModelHardLimits('k', 'fixture-model', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 16_384,
      maxOutputTokens: 2048,
    });

    const host = await openClosureDialogueHost({
      projectPath: root,
      actor: 'w14-fix3b',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 100_000 }) },
    });
    cleanups.push(() => host.close());

    const abort = new AbortController();
    cleanups.push(() => {
      releaseTool.resolve();
      abort.abort();
    });
    const turnPromise = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'w14-multi-steer',
        requestId: 'turn:w14-multi-steer:1',
        userContent: 'Start initial read.',
        permissionMode: 'execution',
        modelRef: { keyId: 'k', modelId: 'fixture-model' },
        maxRounds: 5,
        tools: [
          {
            id: 'read_note',
            description: 'Read note',
            parametersJson: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
        abort: abort.signal,
        onEvent: () => {},
      },
      async () => {
        toolEntered.resolve();
        await releaseTool.promise;
        return { output: 'Note ready.' };
      },
    );
    void turnPromise.catch(() => undefined);

    await Promise.race([
      toolEntered.promise,
      turnPromise.then((res) => {
        throw new Error(`Fix 3b turn ended before toolEntered: ${JSON.stringify(res)}`);
      }),
    ]);
    const target = await host.ports.readNativeWorkbenchTarget!({
      projectPath: root,
      sessionId: 'w14-multi-steer',
    });
    expect(target).toBeDefined();

    // Queue 3 concurrent whenBusy: 'steer' supplements while the turn is busy.
    const m1: WorkbenchMessageInput = { id: 'steer-m1', text: 'FIRST_STEER_KEEP', target: target! };
    const m2: WorkbenchMessageInput = {
      id: 'steer-m2',
      text: 'SECOND_STEER_CANCEL',
      target: target!,
    };
    const m3: WorkbenchMessageInput = { id: 'steer-m3', text: 'THIRD_STEER_KEEP', target: target! };

    const r1 = await host.ports.sendNativeWorkbenchMessage!(m1);
    const r2 = await host.ports.sendNativeWorkbenchMessage!(m2);
    const r3 = await host.ports.sendNativeWorkbenchMessage!(m3);
    expect(r1.state).toBe('queued');
    expect(r2.state).toBe('queued');
    expect(r3.state).toBe('queued');
    expect(new Set([r1.submissionId, r2.submissionId, r3.submissionId]).size).toBe(3);

    const beforeList = await host.ports.listNativeWorkbenchMessages!({
      projectPath: root,
      sessionId: 'w14-multi-steer',
      limit: 10,
    });
    expect(beforeList.messages.map((item) => item.input.id)).toEqual([
      'steer-m3',
      'steer-m2',
      'steer-m1',
    ]);

    // Mismatched submissionId or unknown messageId -> honest not-found, zero side effects.
    const wrongSub = await host.ports.cancelNativeWorkbenchMessage!({
      projectPath: root,
      sessionId: 'w14-multi-steer',
      messageId: m2.id,
      submissionId: '999999',
    });
    expect(wrongSub).toEqual({
      cancelled: false,
      messageId: m2.id,
      submissionId: '999999',
      reason: 'not-found',
    });
    const unknownMsg = await host.ports.cancelNativeWorkbenchMessage!({
      projectPath: root,
      sessionId: 'w14-multi-steer',
      messageId: 'does-not-exist',
    });
    expect(unknownMsg).toEqual({
      cancelled: false,
      messageId: 'does-not-exist',
      reason: 'not-found',
    });

    // Cancel ONLY the middle queued supplement m2.
    const cancelled = await host.ports.cancelNativeWorkbenchMessage!({
      projectPath: root,
      sessionId: 'w14-multi-steer',
      messageId: m2.id,
      submissionId: r2.submissionId,
    });
    expect(workbenchCancelMessageResultSchema.parse(cancelled)).toEqual({
      cancelled: true,
      messageId: m2.id,
      submissionId: r2.submissionId,
    });

    // Re-cancelling m2 returns already-cancelled.
    const recancel = await host.ports.cancelNativeWorkbenchMessage!({
      projectPath: root,
      sessionId: 'w14-multi-steer',
      messageId: m2.id,
      submissionId: r2.submissionId,
    });
    expect(recancel).toEqual({
      cancelled: false,
      messageId: m2.id,
      submissionId: r2.submissionId,
      reason: 'already-cancelled',
    });

    // listMessages excludes m2 while m1 & m3 remain queued in exact order; readMessage(m2) reports reason: 'cancelled'.
    const afterCancelList = await host.ports.listNativeWorkbenchMessages!({
      projectPath: root,
      sessionId: 'w14-multi-steer',
      limit: 10,
    });
    expect(afterCancelList.messages.map((item) => item.input.id)).toEqual(['steer-m3', 'steer-m1']);
    expect(afterCancelList.messages.every((item) => item.receipt?.state === 'queued')).toBe(true);

    const m2Receipt = await host.ports.readNativeWorkbenchMessage!(m2);
    expect(m2Receipt).toMatchObject({
      id: m2.id,
      state: 'recovery',
      reason: 'cancelled',
      parentNotification: 'not-required',
    });

    // Release tool and let the turn consume remaining queued supplements.
    releaseTool.resolve();
    const outcome = await turnPromise;
    expect(outcome.status).toBe('completed');

    // Second model call must contain m1 before m3 and MUST NEVER contain cancelled m2.
    expect(seenModelCalls.length).toBeGreaterThanOrEqual(2);
    const secondCallUserTexts = seenModelCalls[1]!
      .filter((m) => m.role === 'user')
      .map((m) => m.text);
    const idxM1 = secondCallUserTexts.findIndex((text) => text.includes('FIRST_STEER_KEEP'));
    const idxM2 = secondCallUserTexts.findIndex((text) => text.includes('SECOND_STEER_CANCEL'));
    const idxM3 = secondCallUserTexts.findIndex((text) => text.includes('THIRD_STEER_KEEP'));
    expect(idxM1).toBeGreaterThanOrEqual(0);
    expect(idxM3).toBeGreaterThan(idxM1);
    expect(idxM2).toBe(-1);

    // Final receipts: m1 and m3 responded, m2 still cancelled.
    expect((await host.ports.readNativeWorkbenchMessage!(m1)).state).toBe('responded');
    expect((await host.ports.readNativeWorkbenchMessage!(m3)).state).toBe('responded');
    expect(await host.ports.readNativeWorkbenchMessage!(m2)).toMatchObject({
      state: 'recovery',
      reason: 'cancelled',
    });

    // Attempting to cancel already-consumed m1 returns already-consumed.
    const cancelConsumed = await host.ports.cancelNativeWorkbenchMessage!({
      projectPath: root,
      sessionId: 'w14-multi-steer',
      messageId: m1.id,
      submissionId: r1.submissionId,
    });
    expect(cancelConsumed).toEqual({
      cancelled: false,
      messageId: m1.id,
      submissionId: r1.submissionId,
      reason: 'already-consumed',
    });
  }, 30_000);

  it('refuses workbench:cancel-message on the 00000 showcase sandbox (Fail-Closed)', async () => {
    const parent = makeTempRoot('closure-w14-sandbox-');
    const sandboxProject = path.join(parent, 'showcase-sandbox', 'magical-girl-rice-shower');
    fs.mkdirSync(sandboxProject, { recursive: true });
    saveProject(sandboxProject, createEmptyProjectDocument('Showcase Sandbox 00000'));

    const host = await openClosureDialogueHost({
      projectPath: sandboxProject,
      actor: 'w14-sandbox',
      gateway: createGatewayModels({
        gatewayDispatch: async () => {
          throw new Error('Unexpected HTTP');
        },
      }),
    });
    cleanups.push(() => host.close());

    await expect(
      host.ports.cancelNativeWorkbenchMessage!({
        projectPath: sandboxProject,
        sessionId: 'showcase-session',
        messageId: 'any-msg',
      }),
    ).rejects.toThrow(ShowcaseSandboxReadonlyError);
  });
});
