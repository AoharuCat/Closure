import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  methods,
  PROTOCOL_VERSION,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable';
import {
  AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
  AGY_ACP_QUOTA_SAVER_DEFAULT,
  AGY_RECOMMENDED_MIN_VERSION,
  compareSemver,
  DEFAULT_USER_PREFERENCES,
  isAgyFourXCustomAgentVersion,
  isAgyVersionOutdated,
} from '@closure/shared-contracts';
import { isAgyFourXCustomAgentVersion as isAgyFourXCustomAgentVersionRenderer } from '@closure/shared-contracts/renderer';

const isolated = vi.hoisted(() => ({
  home: `${process.env.TEMP ?? process.cwd()}/closure-acp-quota-saver-bootstrap`,
  handle: vi.fn(),
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => isolated.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => Buffer.from(`v10${value}`, 'utf-8')),
    decryptString: vi.fn((buf: Buffer) => buf.toString('utf-8').slice(3)),
  },
  ipcMain: { handle: isolated.handle },
  app: { getPath: () => isolated.home, isPackaged: true },
  dialog: { showOpenDialog: vi.fn() },
}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/appMenu', () => ({ applyApplicationMenu: vi.fn() }));
vi.mock('../main/windowMaterialRuntime', () => ({
  applyNativeThemeSource: vi.fn(),
  applyWindowMaterialFromPrefs: vi.fn(),
  resolveWindowFromSender: vi.fn(),
  resolveNativeThemeSource: vi.fn(() => 'system'),
  resolveOpaqueBackgroundForPrefs: vi.fn(() => '#ffffff'),
}));
vi.mock('../main/db/index', () => ({ getDb: vi.fn(), isDbOpen: vi.fn(() => false) }));
vi.mock('../main/db/embeddingSweepGate', () => ({
  isEmbeddingSweepInflight: vi.fn(() => false),
  runWithEmbeddingSweepGate: vi.fn(),
}));
vi.mock('../main/core/pathGuard', () => ({
  allowPath: vi.fn(),
  allowReadableStaticRoot: vi.fn(),
}));
vi.mock('../main/db/sqliteVecVectorStore', () => ({
  SqliteVecVectorStore: {
    open: () => {
      throw new Error('unexpected vector op');
    },
  },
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

import {
  readUserPreferencesFromDisk,
  registerConfigIpc,
  updateUserPreferencesFromMain,
} from '../main/ipc/configIpc';
import { deriveAgyVersionCapabilities } from '../main/runtime/cliBridge/antigravityAcpBinaryContract';
import {
  ACP_ISOLATED_AGENT_MARKDOWN,
  ACP_ISOLATED_AGENT_NAME,
  createAcpEphemeralWorkspace,
  disposeAllAcpEphemeralWorkspaces,
  hashEphemeralAgentOverlay,
} from '../main/runtime/cliBridge/antigravityAcpEphemeralIsolation';
import {
  buildStandardAcpArgs,
  type AgyAcpLaunchOptions,
  type PreparedAgyAcpLaunch,
} from '../main/runtime/cliBridge/antigravityAcpLaunch';
import {
  createAntigravityAcpHostPool,
  disposeAntigravityAcpHostPool,
} from '../main/runtime/cliBridge/antigravityAcpHostPool';
import { createAntigravityAcpAdapter } from '../main/runtime/cliBridge/antigravityAcpAdapter';
import {
  ACP_CONSERVATIVE_CONCURRENCY_POLICY,
  ACP_CONSERVATIVE_LAUNCH_JITTER_MAX_MS,
  ACP_CONSERVATIVE_LAUNCH_JITTER_MIN_MS,
  ACP_CONSERVATIVE_MAX_CONCURRENT,
  ACP_CONSERVATIVE_MAX_SUBAGENT_BACKGROUND_SLOTS,
  ACP_MAX_CONCURRENT,
  ACP_MAX_SUBAGENT_BACKGROUND_SLOTS,
  ACP_NORMAL_LAUNCH_JITTER_MAX_MS,
  ACP_NORMAL_LAUNCH_JITTER_MIN_MS,
  ACP_QUOTA_SAVER_DENIED_BUILTIN_TOOLS,
  ACP_STANDARD_CONCURRENCY_POLICY,
  readAgyAcpQuotaPolicy,
  resetAgyAcpQuotaPolicyCacheForTest,
  setAgyAcpQuotaPolicyReaderForTest,
} from '../main/runtime/cliBridge/antigravityAcpQuotaPolicy';
import {
  AcpAdaptiveConcurrencyGate,
  getAcpConcurrencyGateForAccount,
  resetAcpSchedulersForTest,
} from '../main/runtime/cliBridge/antigravityAcpScheduler';
import { createAgyBridgeRegistry } from '../main/ipc/agyBridge';
import {
  bindPreparedReleaseValidation,
  registerNativeReleaseValidation,
} from '../main/runtime/cliBridge/nativeReleaseGuard';
import { acpAgent, acpInput, acpMemoryWire } from './antigravityAcpFixture';

const modelOptions: SessionConfigOption[] = [
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: 'synthetic-model',
    options: [{ name: 'Synthetic', value: 'synthetic-model' }],
  },
];

let root: string;
const registries: ReturnType<typeof createAgyBridgeRegistry>[] = [];

function makeMainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}

function getRegisteredHandler(channel: string): (event?: unknown, ...args: unknown[]) => unknown {
  const match = isolated.handle.mock.calls.find(([ch]) => ch === channel);
  expect(match).toBeDefined();
  const listener = match![1] as (event: unknown, ...args: unknown[]) => unknown;
  return (event?: unknown, ...args: unknown[]) => listener(event ?? makeMainFrameEvent(), ...args);
}

beforeEach(async () => {
  isolated.handle.mockReset();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-qs-'));
  isolated.home = path.join(root, 'home');
  await fs.mkdir(isolated.home, { recursive: true });
  resetAcpSchedulersForTest();
  resetAgyAcpQuotaPolicyCacheForTest();
});

afterEach(async () => {
  try {
    setAgyAcpQuotaPolicyReaderForTest(null);
    await disposeAntigravityAcpHostPool();
    await disposeAllAcpEphemeralWorkspaces();
    resetAcpSchedulersForTest();
    while (registries.length) registries.pop()!.disposeAll();
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    isolated.home = '';
  }
});

describe('Antigravity CLI 1x quota-saver & conservative-concurrency', () => {
  it('detects 4x custom-agent AGY CLI versions (>= 1.5.17) cleanly from both main and renderer exports', () => {
    expect(isAgyFourXCustomAgentVersion).toBe(isAgyFourXCustomAgentVersionRenderer);
    expect(AGY_ACP_QUOTA_SAVER_DEFAULT).toBe(false);
    expect(AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT).toBe(false);

    for (const oldVer of [
      undefined,
      '',
      '   ',
      'synthetic-test-only',
      '0.9.99',
      '1.4.99',
      '1.5.0',
      '1.5.14',
      '1.5.16',
      'v1.5.16',
      'agy 1.5.16',
      '1.5.30',
      '1.6.0',
      '2.0.0',
    ]) {
      expect(isAgyFourXCustomAgentVersion(oldVer), `expected false for ${String(oldVer)}`).toBe(
        false,
      );
    }
    for (const newVer of [
      '1.5.17',
      'v1.5.17',
      'agy 1.5.17',
      '1.5.17-beta.1',
      '1.5.18',
      'Antigravity CLI 1.5.20',
      '1.5.29',
    ]) {
      expect(isAgyFourXCustomAgentVersion(newVer), `expected true for ${newVer}`).toBe(true);
    }
  });

  it('persists agyAcpQuotaSaver & agyAcpConservativeConcurrency via config:load/save-user-preferences with strict boolean validation and live hot-reload', async () => {
    registerConfigIpc();
    const loadPrefs = getRegisteredHandler('config:load-user-preferences');
    const savePrefs = getRegisteredHandler('config:save-user-preferences');

    const initial = await loadPrefs();
    expect(initial).toMatchObject({
      agyAcpQuotaSaver: false,
      agyAcpConservativeConcurrency: false,
    });
    expect(readAgyAcpQuotaPolicy()).toEqual({
      quotaSaver: false,
      conservativeConcurrency: false,
    });

    // Strict boolean whitelist validation rejects non-boolean payloads loudly
    expect(() =>
      savePrefs(makeMainFrameEvent(), {
        ...DEFAULT_USER_PREFERENCES,
        agyAcpQuotaSaver: 'true' as unknown as boolean,
      }),
    ).toThrow('preferences-invalid:agyAcpQuotaSaver');
    expect(() =>
      savePrefs(makeMainFrameEvent(), {
        ...DEFAULT_USER_PREFERENCES,
        agyAcpConservativeConcurrency: 1 as unknown as boolean,
      }),
    ).toThrow('preferences-invalid:agyAcpConservativeConcurrency');

    // Persist both switches = true and verify live disk policy reflects immediately
    await savePrefs(makeMainFrameEvent(), {
      ...DEFAULT_USER_PREFERENCES,
      agyAcpQuotaSaver: true,
      agyAcpConservativeConcurrency: true,
    });
    expect(readUserPreferencesFromDisk()).toMatchObject({
      agyAcpQuotaSaver: true,
      agyAcpConservativeConcurrency: true,
    });
    expect(readAgyAcpQuotaPolicy()).toEqual({
      quotaSaver: true,
      conservativeConcurrency: true,
    });

    // Partial save omitting the two keys preserves persisted disk values
    await savePrefs(makeMainFrameEvent(), {
      theme: 'dark',
      locale: 'zh-CN',
    });
    expect(readUserPreferencesFromDisk()).toMatchObject({
      theme: 'dark',
      agyAcpQuotaSaver: true,
      agyAcpConservativeConcurrency: true,
    });

    // Toggling off via main helper updates live policy immediately
    updateUserPreferencesFromMain({
      agyAcpQuotaSaver: false,
      agyAcpConservativeConcurrency: false,
    });
    expect(readAgyAcpQuotaPolicy()).toEqual({
      quotaSaver: false,
      conservativeConcurrency: false,
    });
  });

  it('creates standard --agent closure-acp workspace when quotaSaver=false, and 1x default-agent workspace (no agent.md, no --agent, declarative settings.json) when quotaSaver=true', async () => {
    const ephemeralRoot = path.join(root, 'ephemeral');

    const standardWs = await createAcpEphemeralWorkspace({
      rootDir: ephemeralRoot,
      purpose: 'test-standard',
      skipStartupSweep: true,
    });
    expect(standardWs.quotaSaver).toBe(false);
    expect(standardWs.agentName).toBe(ACP_ISOLATED_AGENT_NAME);
    expect(standardWs.agentFile).toBeDefined();
    expect(existsSync(standardWs.agentFile!)).toBe(true);
    expect(readFileSync(standardWs.agentFile!, 'utf8')).toContain('tools: []');
    expect(standardWs.settingsFile).toBeUndefined();

    const standardArgs = buildStandardAcpArgs(standardWs);
    expect(standardArgs).toContain('--agent');
    expect(standardArgs[standardArgs.indexOf('--agent') + 1]).toBe(ACP_ISOLATED_AGENT_NAME);

    const quotaWs = await createAcpEphemeralWorkspace({
      rootDir: ephemeralRoot,
      purpose: 'test-quota-saver',
      skipStartupSweep: true,
      quotaSaver: true,
    });
    expect(quotaWs.quotaSaver).toBe(true);
    expect(quotaWs.agentName).toBeUndefined();
    expect(quotaWs.agentFile).toBeUndefined();
    expect(
      existsSync(
        path.join(quotaWs.geminiDir, 'config', 'agents', ACP_ISOLATED_AGENT_NAME, 'agent.md'),
      ),
    ).toBe(false);
    expect(quotaWs.settingsFile).toBe(
      path.join(quotaWs.geminiDir, 'antigravity-cli', 'settings.json'),
    );
    expect(existsSync(quotaWs.settingsFile!)).toBe(true);

    const parsedSettings = JSON.parse(readFileSync(quotaWs.settingsFile!, 'utf8')) as {
      permissions?: { deny?: string[] };
    };
    expect(parsedSettings.permissions?.deny).toEqual([...ACP_QUOTA_SAVER_DENIED_BUILTIN_TOOLS]);
    expect(parsedSettings.permissions?.deny).toContain('search_web');
    expect(parsedSettings.permissions?.deny).toContain('read_url_content');
    expect(parsedSettings.permissions?.deny).toContain('view_file');
    expect(parsedSettings.permissions?.deny).toContain('run_command');

    const quotaArgs = buildStandardAcpArgs(quotaWs);
    expect(quotaArgs).not.toContain('--agent');
    expect(quotaArgs).toContain('--sandbox');
    expect(quotaArgs).toContain('--include-default-customizations=false');

    await standardWs.cleanup();
    await quotaWs.cleanup();
    expect(existsSync(standardWs.runDir)).toBe(false);
    expect(existsSync(quotaWs.runDir)).toBe(false);
  });

  it('isolates warm host pool keys by ::qs=0 vs ::qs=1 and hot-switches on the next turn without restarting the app', async () => {
    const executable = path.join(root, 'agy-1-5-17.exe');
    await fs.writeFile(executable, 'ACP_QS_BIN', { mode: 0o755 });
    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);

    const startCalls: Array<{
      readonly quotaSaver: boolean | undefined;
      readonly purpose: string | undefined;
    }> = [];
    let sessionSeq = 0;

    const makeLaunch = async (): Promise<PreparedAgyAcpLaunch> => {
      const wires: ReturnType<typeof acpMemoryWire>[] = [];
      return {
        executable,
        sourceDigest: 'e'.repeat(64),
        async assertCurrent(sig) {
          sig?.throwIfAborted();
        },
        configure() {},
        async start(homeOrOpts) {
          const opts: AgyAcpLaunchOptions =
            typeof homeOrOpts === 'string' ? { rootDir: homeOrOpts } : (homeOrOpts ?? {});
          startCalls.push({ quotaSaver: opts.quotaSaver, purpose: opts.purpose });
          const dirRoot = opts.rootDir ?? path.join(root, 'warm');
          await fs.mkdir(dirRoot, { recursive: true });
          const home = await fs.mkdtemp(path.join(dirRoot, 'qs-warm-'));
          const app = acpAgent(
            async ({ params, client }) => {
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `mode:qs=${opts.quotaSaver ? 1 : 0}` },
                },
              });
              return { stopReason: 'end_turn' as const };
            },
            {
              initialize: () => ({
                protocolVersion: PROTOCOL_VERSION,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.17' },
                agentCapabilities: {
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { close: {} },
                },
              }),
              newSession: () => ({
                sessionId: `qs-sess-${++sessionSeq}`,
                configOptions: modelOptions,
              }),
              closeSession: () => ({}),
            },
          ).onRequest(methods.agent.session.setConfigOption, () => ({
            configOptions: modelOptions,
          }));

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
              quotaSaver: opts.quotaSaver === true,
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
    };

    const hostPool = createAntigravityAcpHostPool({ prepareLaunch: makeLaunch });
    let currentQuotaSaver = false;
    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: makeLaunch,
      qualify: async () => ({ toolIsolation: 'verified' as const, executableVersion: '1.5.17' }),
      homeRoot: path.join(root, 'warm'),
      hostPool,
      concurrencyGate: new AcpAdaptiveConcurrencyGate({ sleep: async () => {} }),
      readQuotaPolicy: () => ({ quotaSaver: currentQuotaSaver, conservativeConcurrency: false }),
    });

    const runOne = async (reqId: string) => {
      const input = acpInput({
        executable,
        projectPath: root,
        sessionId: `sess-${reqId}`,
        requestId: reqId,
      });
      const prepared = await adapter.prepareTurn!({
        protocol: input.protocol,
        executable,
        modelId: input.modelId,
      });
      const callbacks = {
        onAssistant: vi.fn(async () => []),
        onDelta: vi.fn(),
        onVisibleRound: vi.fn(),
        onUsage: vi.fn(),
        onModelIdentity: vi.fn(),
        onInputMediaAccess: vi.fn(async () => {}),
      };
      const retire = registerNativeReleaseValidation(prepared, input, callbacks, async () => {
        input.signal.throwIfAborted();
        await callbacks.onInputMediaAccess!();
      });
      const unbind = bindPreparedReleaseValidation(prepared, prepared, input, callbacks);
      try {
        return await prepared.run(input, callbacks);
      } finally {
        unbind();
        retire();
        await prepared.close();
      }
    };

    // Turn 1: standard mode (quotaSaver = false) -> boots ::qs=0 warm host
    const res1 = await runOne('turn-standard-1');
    expect(res1.text).toBe('mode:qs=0');
    expect(hostPool.size).toBe(1);
    expect(startCalls).toEqual([{ quotaSaver: false, purpose: 'warm-host' }]);

    // Turn 2: toggle quotaSaver = true -> immediately boots ::qs=1 warm host on next turn!
    currentQuotaSaver = true;
    const res2 = await runOne('turn-quota-1');
    expect(res2.text).toBe('mode:qs=1');
    expect(hostPool.size).toBe(2);
    expect(startCalls).toEqual([
      { quotaSaver: false, purpose: 'warm-host' },
      { quotaSaver: true, purpose: 'warm-host' },
    ]);

    // Turn 3: stays on ::qs=1 warm host without booting a third process
    const res3 = await runOne('turn-quota-2');
    expect(res3.text).toBe('mode:qs=1');
    expect(startCalls).toHaveLength(2);

    // Direct pool lease keys explicitly carry ::qs=0 vs ::qs=1
    const leaseStd = await hostPool.acquire({
      executable,
      sourceDigest: 'e'.repeat(64),
      executableVersion: '1.5.17',
      homeRoot: path.join(root, 'warm'),
      quotaSaver: false,
    });
    const leaseQs = await hostPool.acquire({
      executable,
      sourceDigest: 'e'.repeat(64),
      executableVersion: '1.5.17',
      homeRoot: path.join(root, 'warm'),
      quotaSaver: true,
    });
    expect(leaseStd!.key.endsWith('::qs=0')).toBe(true);
    expect(leaseQs!.key.endsWith('::qs=1')).toBe(true);
    leaseStd!.release();
    leaseQs!.release();
  });

  it('converges concurrency to 2/1 with gentle [1400, 2400]ms jitter when agyAcpConservativeConcurrency=true while preserving P0 deadlock escape and hot-switching', async () => {
    let conservative = true;
    let nowMs = 50_000;
    const gate = new AcpAdaptiveConcurrencyGate({
      now: () => nowMs,
      random: () => 0.5,
      sleep: async (ms) => {
        nowMs += ms;
      },
      concurrencyPolicy: () =>
        conservative ? ACP_CONSERVATIVE_CONCURRENCY_POLICY : ACP_STANDARD_CONCURRENCY_POLICY,
    });

    expect(gate.snapshot()).toMatchObject({
      effectiveCap: ACP_CONSERVATIVE_MAX_CONCURRENT,
      p2Cap: ACP_CONSERVATIVE_MAX_SUBAGENT_BACKGROUND_SLOTS,
    });
    expect(gate.computeLaunchJitterRangeMs(nowMs)).toEqual([
      ACP_CONSERVATIVE_LAUNCH_JITTER_MIN_MS,
      ACP_CONSERVATIVE_LAUNCH_JITTER_MAX_MS,
    ]);

    // 1 P2 background slot succeeds; 2nd P2 queues (reserving 1 slot for P1)
    const p2First = await gate.acquireSlot({ priority: 'P2' });
    let p2SecondGranted = false;
    const p2SecondPromise = gate.acquireSlot({ priority: 'P2' }).then((lease) => {
      p2SecondGranted = true;
      return lease;
    });
    await Promise.resolve();
    expect(p2SecondGranted).toBe(false);
    expect(gate.snapshot()).toMatchObject({ activeTotal: 1, activeP2: 1, queuedP2: 1 });

    // Interactive P1 immediately takes the reserved 2nd slot
    const p1 = await gate.acquireSlot({ priority: 'P1' });
    expect(gate.snapshot()).toMatchObject({
      activeTotal: 2,
      activeP1: 1,
      activeP2: 1,
      queuedP2: 1,
    });

    // Deadlock rescue: P1 enters tool wait -> P0 child immediately gets +1 escape slot!
    const exitToolWait = p1.enterToolWait();
    const p0Child = await gate.acquireSlot({ priority: 'P0', depth: 1 });
    expect(p0Child.isEscapeSlot).toBe(true);
    expect(gate.snapshot()).toMatchObject({
      activeTotal: 3,
      activeP0: 1,
      activeEscapeSlots: 1,
      waitingToolSlots: 1,
    });

    p0Child.release();
    exitToolWait();

    // Hot-toggle conservative -> false: cap jumps 2 -> 4, p2Cap jumps 1 -> 3, queued P2 wakes immediately!
    conservative = false;
    gate.refreshPolicy();
    const p2Second = await p2SecondPromise;
    expect(p2SecondGranted).toBe(true);
    expect(gate.snapshot()).toMatchObject({
      effectiveCap: ACP_MAX_CONCURRENT,
      p2Cap: ACP_MAX_SUBAGENT_BACKGROUND_SLOTS,
      activeTotal: 3,
      activeP2: 2,
      activeP1: 1,
    });
    expect(gate.computeLaunchJitterRangeMs(nowMs)).toEqual([
      ACP_NORMAL_LAUNCH_JITTER_MIN_MS,
      ACP_NORMAL_LAUNCH_JITTER_MAX_MS,
    ]);

    p1.release();
    p2First.release();
    p2Second.release();
    expect(gate.snapshot().activeTotal).toBe(0);
  });

  it('wakes queued account-gate waiters automatically when preferences toggle agyAcpConservativeConcurrency off', async () => {
    setAgyAcpQuotaPolicyReaderForTest(() => ({ quotaSaver: false, conservativeConcurrency: true }));
    const accountGate = getAcpConcurrencyGateForAccount('test-account-hot-switch');
    expect(accountGate.snapshot()).toMatchObject({ effectiveCap: 2, p2Cap: 1 });

    const p2a = await accountGate.acquireSlot({ priority: 'P2' });
    let p2bGranted = false;
    const p2bPromise = accountGate.acquireSlot({ priority: 'P2' }).then((lease) => {
      p2bGranted = true;
      return lease;
    });
    await Promise.resolve();
    expect(p2bGranted).toBe(false);

    // Turning conservative concurrency off triggers notifyAgyAcpQuotaPolicyChanged() -> wakes p2b!
    setAgyAcpQuotaPolicyReaderForTest(() => ({
      quotaSaver: false,
      conservativeConcurrency: false,
    }));
    const p2b = await p2bPromise;
    expect(p2bGranted).toBe(true);
    expect(accountGate.snapshot()).toMatchObject({ effectiveCap: 4, p2Cap: 3, activeP2: 2 });

    p2a.release();
    p2b.release();
  });

  it('enforces SSoT recommended version, semver comparison, and version capability flags', () => {
    expect(AGY_ACP_QUOTA_SAVER_DEFAULT).toBe(false);
    expect(AGY_RECOMMENDED_MIN_VERSION).toBe('1.5.30');
    expect(compareSemver('1.5.14', '1.5.26')).toBeLessThan(0);
    expect(compareSemver('1.5.30', '1.5.30')).toBe(0);
    expect(compareSemver('1.6.0', '1.5.30')).toBeGreaterThan(0);
    expect(['1.5.14', '1.5.28', '1.5.30', undefined].map(isAgyVersionOutdated)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    const matrix: Array<[string | undefined, boolean, boolean, boolean]> = [
      ['1.5.14', false, false, true],
      ['1.5.26', true, false, true],
      ['1.5.28', true, true, true],
      ['1.5.30', true, true, false],
      [undefined, true, false, false],
    ];
    for (const [v, supportsEagerMcpMeta, supportsSessionFork, upgradeRecommended] of matrix) {
      expect(deriveAgyVersionCapabilities(v)).toMatchObject({
        supportsEagerMcpMeta,
        supportsSessionFork,
        upgradeRecommended,
      });
    }
  });

  it('writes literary agent frontmatter with excludeDefaultComponents & isolates overlay', async () => {
    for (const s of ['mainAgent: true', 'excludeDefaultComponents: true', 'tools: []'])
      expect(ACP_ISOLATED_AGENT_MARKDOWN).toContain(s);
    expect(ACP_ISOLATED_AGENT_MARKDOWN).not.toContain('inheritMcp');
    expect(ACP_ISOLATED_AGENT_MARKDOWN).not.toMatch(/nsfw|jailbreak|uncensored|erotica/i);

    const overlay = 'Isolated literary tone contract for scene pacing.';
    const ws = await createAcpEphemeralWorkspace({
      rootDir: root,
      purpose: 'single-session',
      ephemeralAgentSystemOverlay: overlay,
    });
    const content = await fs.readFile(ws.agentFile!, 'utf8');
    expect(content).toContain('excludeDefaultComponents: true');
    expect(content).toContain(overlay);
    expect(ws.agentOverlayDigest).toBe(hashEphemeralAgentOverlay(overlay));
    expect(existsSync(path.join(isolated.home, '.gemini'))).toBe(false);
    await ws.cleanup();
    expect(existsSync(ws.runDir)).toBe(false);
  });

  it('isolates warm host pool cache keys by ephemeralAgentSystemOverlay SHA-256 digest', async () => {
    const started: Array<string | undefined> = [];
    const pool = createAntigravityAcpHostPool({
      prepareLaunch: async (executable) => ({
        executable,
        sourceDigest: 'overlay-digest-1',
        assertCurrent: async () => {},
        configure: () => {},
        finishProcesses: async () => {},
        start: async (opts) => {
          const overlay = typeof opts === 'object' ? opts?.ephemeralAgentSystemOverlay : undefined;
          started.push(overlay);
          const ws = await createAcpEphemeralWorkspace({
            rootDir: root,
            purpose: 'warm-host',
            ephemeralAgentSystemOverlay: overlay,
          });
          const wire = acpMemoryWire(
            acpAgent(async () => ({ stopReason: 'end_turn' }), {
              initialize: () => ({
                protocolVersion: PROTOCOL_VERSION,
                agentCapabilities: {
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { close: {} },
                },
              }),
            }),
          );
          return {
            pid: 400 + started.length,
            streams: wire.streams,
            workspace: ws,
            close: async () => {
              wire.eof();
              await ws.cleanup();
            },
          };
        },
        close: async () => {},
      }),
    });
    try {
      const base = {
        executable: 'agy',
        sourceDigest: 'overlay-digest-1',
        executableVersion: '1.5.30',
        signal: new AbortController().signal,
      };
      const a1 = await pool.acquire({ ...base, ephemeralAgentSystemOverlay: 'overlay-alpha' });
      const a2 = await pool.acquire({ ...base, ephemeralAgentSystemOverlay: 'overlay-alpha' });
      const b1 = await pool.acquire({ ...base, ephemeralAgentSystemOverlay: 'overlay-beta' });
      expect(a1?.key).toBe(a2?.key);
      expect(a1?.key).toContain(`::ov=${hashEphemeralAgentOverlay('overlay-alpha')}::qs=0`);
      expect(b1?.key).not.toBe(a1?.key);
      expect(started).toEqual(['overlay-alpha', 'overlay-beta']);
      for (const lease of [a1, a2, b1]) lease?.release();
    } finally {
      await pool.disposeAll();
    }
  });
});
