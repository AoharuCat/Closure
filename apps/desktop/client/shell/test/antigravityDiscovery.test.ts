import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  home: '',
  qualify: vi.fn(),
  discover: vi.fn(),
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => fixture.home },
    homedir: () => fixture.home,
  };
});

vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpQualification', () => ({
  qualifyInstalledAntigravityAcp: fixture.qualify,
}));

vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpDiscovery', () => ({
  discoverAntigravityAcpCatalog: fixture.discover,
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { createAntigravityCliAdapter } from '../main/runtime/cliBridge/antigravityAdapter';
import {
  existingFile,
  knownLocations,
  resolveAntigravityExecutable,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityCatalog';
import { prepareBridgeHome } from '../main/ipc/agyBridge';

let root: string;
let executable: string;

const adapter = () =>
  createAntigravityCliAdapter({ registry: () => undefined } as Parameters<
    typeof createAntigravityCliAdapter
  >[0]);

const executableName = process.platform === 'win32' ? 'agy.exe' : 'agy';

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-discovery-')));
  fixture.home = path.join(root, 'default-home');
  executable = path.join(root, 'PATH with 中文', executableName);
  await fs.mkdir(path.dirname(executable), { recursive: true });
  await fs.writeFile(executable, 'OWNED_BINARY_BYTES', { mode: 0o755 });
  vi.stubEnv('PATH', path.dirname(executable));
  vi.stubEnv('LOCALAPPDATA', path.join(root, 'missing-install'));
  fixture.qualify.mockReset();
  fixture.discover.mockReset();
  fixture.qualify.mockResolvedValue({
    toolIsolation: 'verified',
    executableVersion: '1.5.14',
    executableArtifacts: [await fs.realpath(executable)],
    cliCapabilities: {
      executable: await fs.realpath(executable),
      version: '1.5.14',
      flags: new Set(['--stdio', '--gemini-dir', '--app-data-dir', '--sandbox', '--log-file']),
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
  fixture.discover.mockResolvedValue({
    executable: await fs.realpath(executable),
    status: 'catalog',
    models: [{ id: 'gemini-4-neon-high', availability: 'catalog' }],
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

it('automatically resolves the canonical PATH entry without running version or model I/O', async () => {
  expect(await adapter().resolveExecutable!({ protocol: 'antigravity-cli' })).toBe(
    await fs.realpath(executable),
  );
  expect(fixture.qualify).not.toHaveBeenCalled();
  expect(fixture.discover).not.toHaveBeenCalled();
});

it('preserves an explicit executable path instead of selecting the automatic PATH entry', async () => {
  const explicit = path.join(root, 'explicit with 中文', executableName);
  await fs.mkdir(path.dirname(explicit), { recursive: true });
  await fs.writeFile(explicit, 'OWNED_EXPLICIT_BINARY', { mode: 0o755 });
  expect(
    await adapter().resolveExecutable!({ protocol: 'antigravity-cli', executable: explicit }),
  ).toBe(await fs.realpath(explicit));
  expect(fixture.qualify).not.toHaveBeenCalled();
});

it('refuses a missing explicit entry without falling back to PATH', async () => {
  await expect(
    adapter().resolveExecutable!({
      protocol: 'antigravity-cli',
      executable: path.join(root, 'missing.exe'),
    }),
  ).rejects.toThrow('cli-native-executable-unavailable');
});

it('respects abort signal before and after executable resolution', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    adapter().resolveExecutable!({ protocol: 'antigravity-cli' }, controller.signal),
  ).rejects.toMatchObject({
    name: 'AbortError',
  });

  const controller2 = new AbortController();
  const realpath = fs.realpath;
  vi.spyOn(fs, 'realpath').mockImplementationOnce(async (file) => {
    const resolved = await realpath(file);
    controller2.abort();
    return resolved;
  });
  await expect(
    adapter().resolveExecutable!({ protocol: 'antigravity-cli', executable }, controller2.signal),
  ).rejects.toMatchObject({ name: 'AbortError' });
});

it('qualifies installed executable via public CLI probe and discovers catalog via standard ACP', async () => {
  const qualified = await adapter().qualifyTurn!({
    protocol: 'antigravity-cli',
    executable: executableName,
    modelId: 'gemini-4-neon-high',
  });
  expect(qualified).toMatchObject({
    toolIsolation: 'verified',
    executableVersion: '1.5.14',
    executableArtifacts: [await fs.realpath(executable)],
  });

  const result = await adapter().discover({ protocol: 'antigravity-cli' });
  expect(result).toMatchObject({
    executable: await fs.realpath(executable),
    status: 'catalog',
    models: [{ id: 'gemini-4-neon-high', availability: 'catalog' }],
  });
});

it('prepares bridge home with isolated empty MCP config and zero copied OAuth token files', async () => {
  const owned = path.join(root, 'profiles', 'session');
  await prepareBridgeHome({
    homeDir: owned,
    homeRoot: path.join(root, 'profiles'),
    realHome: fixture.home,
    nativeControlled: true,
    textOnly: true,
    serverName: 'novel-writing',
    pipeName: '',
    token: '',
    tools: [],
    agentMarkdown: 'Owned agent',
    mcpServerPath: '',
    execPath: process.execPath,
    pid: process.pid,
    sessionId: 'owned-test',
  });
  expect(
    JSON.parse(await fs.readFile(path.join(owned, '.gemini/config/mcp_config.json'), 'utf8')),
  ).toEqual({
    mcpServers: {},
  });
  await expect(fs.stat(path.join(owned, '.gemini/oauth_creds.json'))).rejects.toThrow();
  await expect(
    fs.stat(path.join(owned, '.gemini/antigravity-cli/antigravity-oauth-token')),
  ).rejects.toThrow();
});

it('includes standard Windows real .exe install locations and rejects .cmd/.bat wrappers', async () => {
  const localAppData = path.join(root, 'local-app-data');
  const winHome = path.join(root, 'win-user-home');
  const candidates = knownLocations(winHome, 'win32', { LOCALAPPDATA: localAppData });
  expect(candidates).toEqual([
    path.join(localAppData, 'agy', 'bin', 'agy.exe'),
    path.join(localAppData, 'agy', 'bin', 'antigravity-cli.exe'),
    path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
    path.join(localAppData, 'Programs', 'antigravity', 'resources', 'app', 'bin', 'agy.exe'),
    path.join(winHome, '.local', 'bin', 'agy.exe'),
    path.join(winHome, '.gemini', 'bin', 'agy.exe'),
  ]);

  const programsExe = path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe');
  await fs.mkdir(path.dirname(programsExe), { recursive: true });
  await fs.writeFile(programsExe, 'OWNED_PROGRAMS_EXE');
  vi.stubEnv('LOCALAPPDATA', localAppData);
  vi.stubEnv('PATH', '');
  if (process.platform === 'win32') {
    expect(await resolveAntigravityExecutable()).toBe(await fs.realpath(programsExe));
  }

  const cmdWrapper = path.join(root, 'wrappers', 'agy.cmd');
  const batWrapper = path.join(root, 'wrappers', 'agy.bat');
  await fs.mkdir(path.dirname(cmdWrapper), { recursive: true });
  await fs.writeFile(cmdWrapper, '@echo off\r\necho shim\r\n');
  await fs.writeFile(batWrapper, '@echo off\r\necho shim\r\n');
  expect(await existingFile(cmdWrapper, 'win32')).toBeUndefined();
  expect(await existingFile(batWrapper, 'win32')).toBeUndefined();
  if (process.platform === 'win32') {
    expect(await resolveAntigravityExecutable(cmdWrapper)).toBeUndefined();
    expect(await resolveAntigravityExecutable(batWrapper)).toBeUndefined();
  }
});
