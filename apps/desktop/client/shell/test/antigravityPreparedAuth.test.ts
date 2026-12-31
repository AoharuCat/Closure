import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CliPreparedTurn, CliTurnCallbacks, CliTurnInput } from '@closure/shared-contracts';
import { createAntigravityAcpAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapter';
import {
  bindPreparedReleaseValidation,
  registerNativeReleaseValidation,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeReleaseGuard';
import { acpAgent, acpMemoryWire } from './antigravityAcpFixture';
import { AntigravityAcpClient } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpClient';
import {
  createAgyBridgeRegistry,
  installShellAgyBridgeCore,
  prepareBridgeHome,
  sweepStaleBridgeHomes,
} from '../main/ipc/agyBridge';

const fixture = vi.hoisted(() => ({
  qualify: vi.fn(),
  prepareLaunch: vi.fn(),
}));

vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpQualification', () => ({
  qualifyInstalledAntigravityAcp: fixture.qualify,
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpLaunch', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpLaunch')>();
  return { ...actual, prepareAgyAcpLaunch: fixture.prepareLaunch };
});
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

let root: string;
let executable: string;
let leases: CliPreparedTurn[];
let wires: Array<ReturnType<typeof acpMemoryWire>>;

const callbacks = (): { -readonly [K in keyof CliTurnCallbacks]: CliTurnCallbacks[K] } => ({
  onInputMediaAccess: vi.fn(async () => {}),
  onVisibleRound: vi.fn(),
  onUsage: vi.fn(),
  onDelta: vi.fn(),
  onAssistant: vi.fn(),
});

const turnInput = (changes: Partial<CliTurnInput> = {}): CliTurnInput => ({
  protocol: 'antigravity-cli',
  executable,
  modelId: 'gemini-4-argon-medium',
  keyId: 'owned-key',
  projectPath: root,
  sessionId: 'owned-session',
  requestId: 'owned-request',
  system: 'Owned instructions',
  messages: [{ role: 'user', content: 'Owned request' }],
  tools: [],
  mode: 'text-only',
  maxRounds: 4,
  signal: new AbortController().signal,
  nativeReference: {
    conversationId: 'owned-conversation',
    originalRequestId: 'owned-original',
    taskId: 'owned-task',
    attemptId: 'owned-attempt',
  },
  budget: {
    mode: 'cli-observed',
    deadlineMs: Date.now() + 20_000,
    maxVisibleRounds: 4,
    reservationTokens: 100,
  },
  ...changes,
});

function createFakeLaunch(onPrompt?: () => Promise<{ stopReason: 'end_turn' }>) {
  return {
    executable,
    assertCurrent: vi.fn(async (sig?: AbortSignal) => {
      sig?.throwIfAborted();
    }),
    close: vi.fn(async () => {}),
    startAcp: vi.fn(async () => {
      const app = acpAgent(
        async () => (onPrompt ? await onPrompt() : { stopReason: 'end_turn' as const }),
        {
          initialize: () => ({
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
            agentCapabilities: { promptCapabilities: { image: true } },
          }),
          newSession: () => ({
            sessionId: 'prepared-sess-1',
            models: {
              currentModelId: 'gemini-4-argon-medium',
              availableModels: [
                { modelId: 'gemini-4-argon-medium', name: 'gemini-4-argon-medium' },
              ],
            },
          }),
        },
      );
      const wire = acpMemoryWire(app);
      wires.push(wire);
      const client = new AntigravityAcpClient(wire.streams, () => {});
      void client;
      const closed = new Promise<void>((resolve) => {
        setTimeout(() => {}, 0);
        wire.connection.closed.then(resolve, resolve);
      });
      return {
        streams: wire.streams,
        closed,
        kill: () => wire.connection.close(),
      };
    }),
  };
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-prepared-test-')));
  executable = path.join(root, 'agy.exe');
  await fs.writeFile(executable, 'OWNED_BINARY_BYTES', { mode: 0o755 });
  leases = [];
  wires = [];
  fixture.qualify.mockReset();
  fixture.prepareLaunch.mockReset();
  fixture.qualify.mockResolvedValue({
    toolIsolation: 'verified',
    executableVersion: '1.5.14',
    executableArtifacts: [executable],
    cliCapabilities: {
      executable,
      version: '1.5.14',
      flags: new Set(['--stdio', '--gemini-dir', '--app-data-dir', '--sandbox']),
      supportsStdio: true,
      supportsGeminiDir: true,
      supportsAppDataDir: true,
      supportsIncludeDefaultCustomizations: true,
      supportsDisableTelemetry: true,
      supportsLogFile: true,
      supportsSandbox: true,
      supportsAgentFlag: true,
      supportsLoginFlag: true,
    },
  });
  fixture.prepareLaunch.mockImplementation(async () => createFakeLaunch());
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const lease of leases) await lease.close().catch(() => {});
  for (const wire of wires) wire.connection.close();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
});

it('keeps exact raw prepared release binding and rejects foreign prepared binding', async () => {
  const registry = createAgyBridgeRegistry({ warn: () => {} });
  try {
    const provider = createAntigravityAcpAdapter({ registry: () => registry });
    const lease = await provider.prepareTurn!({
      protocol: 'antigravity-cli',
      executable,
      modelId: 'gemini-4-argon-medium',
    });
    leases.push(lease);

    const original = turnInput();
    const listeners = callbacks();
    const validate = vi.fn(async () => {
      await lease.assertCurrent(original.signal);
    });
    const foreign = { ...lease };
    const unregister = registerNativeReleaseValidation(lease, original, listeners, validate);
    const unbind = bindPreparedReleaseValidation(foreign, lease, original, listeners);
    try {
      await expect(lease.run(original, listeners)).rejects.toThrow(
        'cli-native-release-prepared-mismatch',
      );
      expect(validate).not.toHaveBeenCalled();
    } finally {
      unbind();
      unregister();
    }
  } finally {
    registry.disposeAll();
  }
});

it('is single-consumption, target-bound, idempotently closed, and refuses reuse after close', async () => {
  const provider = createAntigravityAcpAdapter({ registry: () => undefined });
  const lease = await provider.prepareTurn!({
    protocol: 'antigravity-cli',
    executable,
    modelId: 'gemini-4-argon-medium',
  });
  leases.push(lease);

  await expect(lease.run(turnInput({ modelId: 'foreign-model' }), callbacks())).rejects.toThrow(
    'cli-native-prepared-target-mismatch',
  );
  await expect(lease.run(turnInput(), callbacks())).rejects.toThrow(
    'cli-native-prepared-turn-consumed',
  );
  const closing = lease.close();
  expect(lease.close()).toBe(closing);
  await closing;
  await expect(lease.assertCurrent(new AbortController().signal)).rejects.toThrow(
    'cli-acp-prepared-turn-closed',
  );
  await expect(lease.run(turnInput(), callbacks())).rejects.toThrow('cli-acp-prepared-turn-closed');
});

it('sweeps stale bridge homes cleanly without disturbing active pids or copying credentials', async () => {
  const homeRoot = path.join(root, 'profiles');
  const realHome = path.join(root, 'real-home');
  await fs.mkdir(realHome, { recursive: true });
  const registry = createAgyBridgeRegistry({ warn: () => {} });
  installShellAgyBridgeCore({ homeRoot, realHome, registry });
  try {
    const activeDir = path.join(homeRoot, 'active-session');
    await prepareBridgeHome({
      homeDir: activeDir,
      homeRoot,
      realHome,
      nativeControlled: true,
      textOnly: true,
      serverName: 'novel-writing',
      pipeName: '',
      token: '',
      tools: [],
      agentMarkdown: 'Owned test',
      mcpServerPath: '',
      execPath: process.execPath,
      pid: process.pid,
      sessionId: 'active-session',
    });
    expect(
      (await sweepStaleBridgeHomes({ homeRoot, ownPid: process.pid + 1, isPidAlive: () => true }))
        .removed,
    ).toEqual([]);
    const swept = await sweepStaleBridgeHomes({
      homeRoot,
      ownPid: process.pid + 1,
      isPidAlive: () => false,
    });
    expect(swept.removed).toContain(activeDir);
  } finally {
    registry.disposeAll();
  }
});
