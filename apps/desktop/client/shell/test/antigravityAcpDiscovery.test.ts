import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { methods, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk/unstable';
import type { CliDiscoveryInput } from '@closure/shared-contracts';
import {
  discoverAntigravityAcpCatalog,
  logoutAntigravityAcpAccount,
  type QualifyAntigravityAcpCatalog,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpDiscovery';
import {
  createAcpEphemeralWorkspace,
  disposeAllAcpEphemeralWorkspaces,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpEphemeralIsolation';
import type { PreparedAgyAcpLaunch } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpLaunch';
import { acpAgent, acpMemoryWire } from './antigravityAcpFixture';

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

let root: string;
let executable: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'closure-acp-discovery-')));
  executable = path.join(root, process.platform === 'win32' ? 'agy.exe' : 'agy');
  await fs.writeFile(executable, 'SYNTHETIC_AGY_BINARY', { mode: 0o755 });
});

afterEach(async () => {
  await disposeAllAcpEphemeralWorkspaces();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

function makeSyntheticLaunch(
  agentApp: ReturnType<typeof acpAgent>,
  ephemeralRoot: string,
  observedRunDirs: string[],
): (exec: string, signal?: AbortSignal) => Promise<PreparedAgyAcpLaunch> {
  return async (exec: string) => ({
    executable: exec,
    sourceDigest: 'synthetic-stat-id',
    async assertCurrent() {},
    configure() {},
    async start() {
      const ws = await createAcpEphemeralWorkspace({
        rootDir: ephemeralRoot,
        purpose: 'discovery-test',
        skipStartupSweep: true,
      });
      observedRunDirs.push(ws.runDir);
      const wire = acpMemoryWire(agentApp);
      let stopped = false;
      return {
        streams: wire.streams,
        workspace: ws,
        async close() {
          if (stopped) return;
          stopped = true;
          wire.connection.close();
          await ws.cleanup();
        },
      };
    },
    async finishProcesses() {},
    async close() {},
  });
}

describe('standard zero-cost ACP catalog discovery', () => {
  it('discovers models via initialize + session/new + session/close with zero session/prompt calls and cleans ephemeral dir', async () => {
    const promptSpy = vi.fn();
    let closedSessionId: string | undefined;
    const app = acpAgent(
      async () => {
        promptSpy();
        return { stopReason: 'end_turn' as const };
      },
      {
        initialize: () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
          agentCapabilities: {
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            sessionCapabilities: { close: {} },
          },
        }),
        newSession: ({ params }) => {
          expect(params.mcpServers).toEqual([]);
          expect(
            (params as { _meta?: { disableBuiltInTools?: boolean } })._meta?.disableBuiltInTools,
          ).toBe(true);
          return {
            sessionId: 'disc-session-1',
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon High' },
                { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon XHigh' },
              ],
            },
            configOptions: [],
          } as never;
        },
        closeSession: ({ params }) => {
          closedSessionId = params.sessionId;
          return {};
        },
      },
    );

    const runDirs: string[] = [];
    const ephemeralRoot = path.join(root, 'ephemeral');
    const qualify: QualifyAntigravityAcpCatalog = async () => ({
      toolIsolation: 'verified',
      executableVersion: '1.5.14',
    });

    const input: CliDiscoveryInput = { protocol: 'antigravity-cli', executable };
    const result = await discoverAntigravityAcpCatalog(input, qualify, undefined, {
      resolveExecutable: async () => executable,
      prepareLaunch: makeSyntheticLaunch(app, ephemeralRoot, runDirs),
    });

    expect(result).toMatchObject({
      protocol: 'antigravity-cli',
      executable,
      version: '1.5.14',
      status: 'catalog',
      detail: 'cli-authenticated-catalog-generation-pending',
      models: [
        { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon High', availability: 'catalog' },
        { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon XHigh', availability: 'catalog' },
      ],
    });
    expect(promptSpy).not.toHaveBeenCalled();
    expect(closedSessionId).toBe('disc-session-1');
    expect(runDirs).toHaveLength(1);
    expect(await fs.stat(runDirs[0]!).catch(() => undefined)).toBeUndefined();
  });

  it('classifies JSON-RPC -32000 Authentication required cleanly as not-authenticated / cli-login-required', async () => {
    const app = acpAgent(async () => ({ stopReason: 'end_turn' as const }), {
      newSession: () => {
        throw new RequestError(-32000, 'Authentication required');
      },
    });
    const runDirs: string[] = [];
    const result = await discoverAntigravityAcpCatalog(
      { protocol: 'antigravity-cli', executable },
      async () => ({ toolIsolation: 'verified', executableVersion: '1.5.14' }),
      undefined,
      {
        resolveExecutable: async () => executable,
        prepareLaunch: makeSyntheticLaunch(app, path.join(root, 'ephemeral-auth'), runDirs),
      },
    );
    expect(result).toMatchObject({
      status: 'not-authenticated',
      detail: 'cli-login-required',
      models: [],
    });
    expect(await fs.stat(runDirs[0]!).catch(() => undefined)).toBeUndefined();
  });

  it('surfaces cli-acp-protocol-incompatible and cli-acp-tool-isolation-unverified and not-installed clearly', async () => {
    expect(
      await discoverAntigravityAcpCatalog(
        { protocol: 'antigravity-cli' },
        async () => ({ toolIsolation: 'verified', executableVersion: '1.5.14' }),
        undefined,
        { resolveExecutable: async () => undefined },
      ),
    ).toMatchObject({
      status: 'not-installed',
      detail: 'cli-native-executable-unavailable',
      models: [],
    });

    expect(
      await discoverAntigravityAcpCatalog(
        { protocol: 'antigravity-cli', executable },
        async () => ({ toolIsolation: 'unverified' }),
        undefined,
        { resolveExecutable: async () => executable },
      ),
    ).toMatchObject({
      status: 'unavailable',
      detail: 'cli-acp-tool-isolation-unverified',
      models: [],
    });

    const badProtoApp = acpAgent(async () => ({ stopReason: 'end_turn' as const }), {
      initialize: () => ({ protocolVersion: 99 }),
    });
    const runDirs: string[] = [];
    expect(
      await discoverAntigravityAcpCatalog(
        { protocol: 'antigravity-cli', executable },
        async () => ({ toolIsolation: 'verified', executableVersion: '2.0.0' }),
        undefined,
        {
          resolveExecutable: async () => executable,
          prepareLaunch: makeSyntheticLaunch(
            badProtoApp,
            path.join(root, 'ephemeral-proto'),
            runDirs,
          ),
        },
      ),
    ).toMatchObject({ status: 'unavailable', detail: 'cli-acp-protocol-incompatible', models: [] });
    expect(await fs.stat(runDirs[0]!).catch(() => undefined)).toBeUndefined();
  });

  it('invokes standard ACP logout when agentCapabilities.auth.logout is advertised', async () => {
    let logoutCalled = false;
    const app = acpAgent(async () => ({ stopReason: 'end_turn' as const }), {
      initialize: () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { auth: { logout: {} } } as never,
      }),
    }).onRequest('logout', () => {
      logoutCalled = true;
      return {};
    });
    const runDirs: string[] = [];
    const res = await logoutAntigravityAcpAccount(executable, undefined, {
      resolveExecutable: async () => executable,
      prepareLaunch: makeSyntheticLaunch(app, path.join(root, 'ephemeral-logout'), runDirs),
    });
    expect(res.loggedOut).toBe(true);
    expect(logoutCalled).toBe(true);
    expect(await fs.stat(runDirs[0]!).catch(() => undefined)).toBeUndefined();

    // P2-2: auth.logout: null or false MUST NOT send logout RPC and returns { loggedOut: false }
    let nullLogoutCalled = false;
    const nullApp = acpAgent(async () => ({ stopReason: 'end_turn' as const }), {
      initialize: () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { auth: { logout: null } } as never,
      }),
    }).onRequest('logout', () => {
      nullLogoutCalled = true;
      return {};
    });
    const nullRunDirs: string[] = [];
    const nullRes = await logoutAntigravityAcpAccount(executable, undefined, {
      resolveExecutable: async () => executable,
      prepareLaunch: makeSyntheticLaunch(
        nullApp,
        path.join(root, 'ephemeral-logout-null'),
        nullRunDirs,
      ),
    });
    expect(nullRes.loggedOut).toBe(false);
    expect(nullLogoutCalled).toBe(false);
    expect(await fs.stat(nullRunDirs[0]!).catch(() => undefined)).toBeUndefined();
  });

  it('captures acp.log diagnostic before removing ephemeral workspace on discovery failure (P2-1)', async () => {
    const failApp = acpAgent(async () => ({ stopReason: 'end_turn' as const }), {
      initialize: () => ({ protocolVersion: PROTOCOL_VERSION }),
      newSession: async () => {
        // Write acp.log into the active ephemeral workspace before failing discovery.
        await fs.writeFile(
          path.join(runDirs[0]!, 'acp.log'),
          '2026/11/28 ERROR discovery test failure line\n',
          'utf8',
        );
        throw RequestError.authRequired();
      },
    });
    const runDirs: string[] = [];
    const diagMod = await import('@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpDiagnostics');
    const logSpy = vi.spyOn(diagMod, 'logAcpFailureDiagnostic');
    const result = await discoverAntigravityAcpCatalog(
      { protocol: 'antigravity-cli', executable },
      async () => ({ toolIsolation: 'verified', executableVersion: '1.5.14' }),
      undefined,
      {
        resolveExecutable: async () => executable,
        prepareLaunch: makeSyntheticLaunch(failApp, path.join(root, 'ephemeral-diag'), runDirs),
      },
    );
    expect(result.status).toBe('not-authenticated');
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0]?.[0]?.homeDir).toBe(runDirs[0]);
    expect(runDirs).toHaveLength(1);
    // Workspace must still be cleaned up after diagnostic capture.
    expect(await fs.stat(runDirs[0]!).catch(() => undefined)).toBeUndefined();
  });

  it.runIf(process.env.CLOSURE_REAL_AGY_SMOKE === '1')(
    'real agy.exe zero-cost E2E discovery smoke: OS Keyring models, 0 ~/.gemini pollution, 0 ephemeral leftovers',
    async () => {
      const { resolveAntigravityExecutable } = await import(
        '@closure/pi-runtime-host/runtime/cliBridge/antigravityCatalog'
      );
      const { qualifyInstalledAntigravityAcp } = await import(
        '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpQualification'
      );
      const { defaultAcpEphemeralRoot } = await import(
        '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpEphemeralIsolation'
      );

      const realExe = await resolveAntigravityExecutable();
      expect(realExe).toBeTruthy();

      const snapDir = async (
        dir: string,
        skipDirs = new Set<string>(),
      ): Promise<Map<string, string>> => {
        const out = new Map<string, string>();
        const walk = async (cur: string, rel: string) => {
          const entries = await fs.readdir(cur, { withFileTypes: true }).catch(() => []);
          for (const entry of entries) {
            if (rel === '' && skipDirs.has(entry.name.toLowerCase())) continue;
            const childRel = rel ? `${rel}/${entry.name}` : entry.name;
            const full = path.join(cur, entry.name);
            const stat = await fs.lstat(full).catch(() => undefined);
            if (!stat) continue;
            if (stat.isDirectory()) {
              out.set(childRel, 'dir');
              await walk(full, childRel);
            } else {
              out.set(childRel, `${stat.size}:${Math.floor(stat.mtimeMs)}`);
            }
          }
        };
        await walk(dir, '');
        return out;
      };

      const userGemini = path.join(os.homedir(), '.gemini');
      const appDataCli = path.join(process.env.APPDATA ?? '', 'antigravity-cli');
      const localAppDataCli = path.join(process.env.LOCALAPPDATA ?? '', 'antigravity-cli');
      const ephemeralRoot = defaultAcpEphemeralRoot();

      const beforeGemini = await snapDir(userGemini, new Set(['antigravity']));
      const beforeAppData = await snapDir(appDataCli);
      const beforeLocalAppData = await snapDir(localAppDataCli);
      const beforeEphemeral = new Set(await fs.readdir(ephemeralRoot).catch(() => []));

      const qual = await qualifyInstalledAntigravityAcp(realExe!);
      expect(qual.toolIsolation).toBe('verified');
      expect(qual.executableVersion).toMatch(/^\d+\.\d+\.\d+/);
      expect(qual.cliCapabilities?.supportsStdio).toBe(true);
      expect(qual.cliCapabilities?.supportsGeminiDir).toBe(true);
      expect(qual.cliCapabilities?.supportsAppDataDir).toBe(true);
      expect(qual.cliCapabilities?.supportsSandbox).toBe(true);
      expect(qual.cliCapabilities?.supportsLoginFlag).toBe(true);

      const discovery = await discoverAntigravityAcpCatalog(
        { protocol: 'antigravity-cli', executable: realExe! },
        qualifyInstalledAntigravityAcp,
      );

      expect(discovery.status).toBe('catalog');
      expect(discovery.models.length).toBeGreaterThan(0);

      const afterGemini = await snapDir(userGemini, new Set(['antigravity']));
      const afterAppData = await snapDir(appDataCli);
      const afterLocalAppData = await snapDir(localAppDataCli);
      const afterEphemeral = new Set(await fs.readdir(ephemeralRoot).catch(() => []));

      expect([...afterGemini.entries()]).toEqual([...beforeGemini.entries()]);
      expect([...afterAppData.entries()]).toEqual([...beforeAppData.entries()]);
      expect([...afterLocalAppData.entries()]).toEqual([...beforeLocalAppData.entries()]);
      const newLeftovers = [...afterEphemeral].filter((name) => !beforeEphemeral.has(name));
      expect(newLeftovers).toEqual([]);
      // Emit concise factual smoke proof line for verification log.
      console.info(
        JSON.stringify({
          realSmoke: true,
          executable: realExe,
          version: qual.executableVersion,
          status: discovery.status,
          modelCount: discovery.models.length,
          sampleModels: discovery.models.slice(0, 5).map((m) => m.id),
          geminiDiffCount: 0,
          ephemeralLeftovers: newLeftovers.length,
        }),
      );
    },
    60_000,
  );
});
