import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';
import { storage, StorageNamespaceError } from '../../ui/src/shared/store/storage';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { resolveClosureFilePath, fetchClosureFile } from '../main/orisonFileProtocol';
import { resolveStudioResource } from '../main/studioProtocol';
import {
  resolveGatewayModeFromEnv,
  resolveDurableRunsModeFromEnv,
} from '../../../agent/src/gateway/seam';

const electron = vi.hoisted(() => ({
  app: {
    isPackaged: true,
    getName: vi.fn(() => 'Closure'),
    setName: vi.fn(),
    getPath: vi.fn((key: string): string => key),
    setPath: vi.fn(),
  },
  net: { fetch: vi.fn(async () => new Response('owned fixture')) },
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { on: vi.fn(), removeListener: vi.fn(), invoke: vi.fn(), send: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
}));
vi.mock('electron', () => electron);

const admitted = process.env.NAMESPACE_FIXTURES || require('node:os').tmpdir();
const fixture = mkdtempSync(path.join(admitted, 'namespace-'));
const values = new Map<string, string>();
let unconfirmed = false;
let quota = false;
const originalEnv = { ...process.env };
beforeEach(() => {
  values.clear();
  unconfirmed = false;
  quota = false;
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (quota) throw new Error('fixture quota');
      if (!unconfirmed) values.set(key, String(value));
    },
    removeItem: (key: string) => values.delete(key),
  });
  for (const key of [
    'CLOSURE_PRIVATE_PROFILE',
    'ORISON_PRIVATE_PROFILE',
    'CLOSURE_LOG_DIR',
    'ORISON_LOG_DIR',
  ])
    delete process.env[key];
  electron.app.isPackaged = true;
  electron.app.getName.mockReturnValue('Closure');
  electron.app.getPath.mockImplementation((key) => path.join(fixture, 'electron', key));
  electron.app.setPath.mockClear();
  electron.app.setName.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});

describe('closure_ storage namespace (zero orison_ prefix fallback)', () => {
  it('writes fresh values only under the closure_ prefix', () => {
    storage.set('theme', 'dark');
    expect([...values]).toEqual([['closure_theme', 'dark']]);
  });
  it('ignores legacy orison_ keys and never falls back or migrates them', () => {
    const raw = '{ "unsaved": "正文", "version": 2 }';
    values.set('orison_draft', raw);
    values.set('orison_theme', 'dark');
    expect(storage.getRaw('draft')).toBeNull();
    expect(storage.get('draft', { fallback: true })).toEqual({ fallback: true });
    expect(storage.getString('theme', 'light')).toBe('light');
    expect(values.has('closure_draft')).toBe(false);
    expect(values.has('closure_theme')).toBe(false);
    expect(values.has('closure:migrated:draft')).toBe(false);
    expect(values.get('orison_draft')).toBe(raw);
  });
  it('reads, updates, and removes closure_ keys independently of any lingering orison_ keys', () => {
    values.set('orison_draft', 'legacy');
    values.set('closure_draft', 'current');
    expect(storage.getRaw('draft')).toBe('current');
    storage.set('draft', { count: 3 });
    expect(storage.get('draft', { count: 0 })).toEqual({ count: 3 });
    storage.remove('draft');
    expect(storage.getRaw('draft')).toBeNull();
    expect(values.get('orison_draft')).toBe('legacy');
  });
  it('returns fallback on malformed closure_ JSON without mutating stored bytes', () => {
    values.set('closure_bad', '{');
    expect(storage.get('bad', 'fallback')).toBe('fallback');
    expect(values.get('closure_bad')).toBe('{');
  });
  it('retains StorageNamespaceError export for cross-package type compatibility', () => {
    const err = new StorageNamespaceError('draft', 'conflict');
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('closure-storage-conflict:draft');
  });
});

describe('bounded environment compatibility', () => {
  it('keeps the actual gateway parser, allowed modes and invalid-value refusal', () => {
    expect(resolveGatewayModeFromEnv({ CLOSURE_TOOL_GATEWAY: 'enforce' })).toEqual({
      ok: true,
      value: 'enforce',
    });
    expect(resolveDurableRunsModeFromEnv({ ORISON_DURABLE_RUNS: 'recover' })).toEqual({
      ok: true,
      value: 'recover',
    });
    expect(resolveGatewayModeFromEnv({ CLOSURE_TOOL_GATEWAY: ' enforce ' })).toMatchObject({
      ok: false,
      kind: 'invalid-env-flag',
    });
    expect(() =>
      resolveDurableRunsModeFromEnv({ CLOSURE_DURABLE_RUNS: 'record', ORISON_DURABLE_RUNS: 'off' }),
    ).toThrow('environment-conflict');
  });
  it('reads a new variable', () =>
    expect(readNamespaceEnvironment('LOG_DIR', { CLOSURE_LOG_DIR: 'owned' })).toBe('owned'));
  it('reads an existing old variable', () =>
    expect(readNamespaceEnvironment('LOG_DIR', { ORISON_LOG_DIR: 'owned' })).toBe('owned'));
  it('accepts equal names without modifying either', () => {
    const env = { CLOSURE_LOG_DIR: 'owned', ORISON_LOG_DIR: 'owned' };
    expect(readNamespaceEnvironment('LOG_DIR', env)).toBe('owned');
    expect(Object.keys(env)).toHaveLength(2);
  });
  it.each(['PRIVATE_PROFILE', 'LOG_DIR', 'QUARANTINE_ROOT', 'TOOL_GATEWAY'])(
    'refuses conflicting %s rather than choosing a root or permission',
    (suffix) => {
      expect(() =>
        readNamespaceEnvironment(suffix, {
          ['CLOSURE_' + suffix]: 'one',
          ['ORISON_' + suffix]: 'two',
        }),
      ).toThrow('closure-environment-conflict');
    },
  );
  it('preserves explicit invalid gateway text for its existing parser', () => {
    expect(readNamespaceEnvironment('TOOL_GATEWAY', { CLOSURE_TOOL_GATEWAY: ' enforce ' })).toBe(
      ' enforce ',
    );
  });
});

describe('new ephemeral Studio origin retains the fixed-root resolver', () => {
  const root = path.join(fixture, 'studio');
  mkdirSync(root);
  writeFileSync(path.join(root, 'index.html'), 'unchanged owned content');
  it('resolves the new origin, query and fragment to the original file', () => {
    expect(resolveStudioResource('closure-studio://local/index.html?t=1#asset', root)).toBe(
      path.join(root, 'index.html'),
    );
  });
  it('refuses foreign origins, credentials, encoded escape and old ephemeral origin', () => {
    for (const url of [
      'closure-studio://foreign/index.html',
      'closure-studio://user@local/index.html',
      'closure-studio://local/%2e%2e%2fsecret',
      'orison-studio://local/index.html',
    ])
      expect(() => resolveStudioResource(url, root)).toThrow();
  });
});

describe('actual protocol resolver and path guard', () => {
  const file = path.join(fixture, 'permitted', 'file with space.png');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'original');
  allowPath(path.dirname(file));
  const uri = (scheme: string, p = file) =>
    `${scheme}:///${p.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')}`.replace(
      /%3A/i,
      ':',
    );
  it.each(['closure-file', 'orison-file'])('resolves %s to the same owned bytes', (scheme) =>
    expect(resolveClosureFilePath(uri(scheme))).toBe(file),
  );
  it.each(['closure-file', 'orison-file'])('keeps %s outside-scope refusal', (scheme) =>
    expect(() => resolveClosureFilePath(uri(scheme, path.join(fixture, 'outside.png')))).toThrow(
      'outside allowed scope',
    ),
  );
  it.each(['https://example.com/a', 'closure-file://server/a', 'orison-file://user@server/a'])(
    'refuses unrelated or remote URI %s',
    (url) => expect(() => resolveClosureFilePath(url)).toThrow('URL refused'),
  );
  it('fetches only the path accepted by the original guard', async () => {
    const res = await fetchClosureFile(uri('closure-file'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(electron.net.fetch).toHaveBeenCalledWith(expect.stringContaining('file:'));
  });
});

describe('actual bootstrap and bridge wiring', () => {
  it('rejects conflicting private profile flags before any app path effect', async () => {
    process.env.CLOSURE_PRIVATE_PROFILE = path.join(fixture, 'new');
    process.env.ORISON_PRIVATE_PROFILE = path.join(fixture, 'old');
    vi.resetModules();
    await expect(import('../main/bootstrap/privateProfile')).rejects.toThrow(
      'environment-conflict',
    );
    expect(electron.app.setPath).not.toHaveBeenCalled();
  });
  it('rejects conflicting logger flags even with no profile, before imports can write', async () => {
    process.env.CLOSURE_LOG_DIR = path.join(fixture, 'logs-one');
    process.env.ORISON_LOG_DIR = path.join(fixture, 'logs-two');
    vi.resetModules();
    await expect(import('../main/bootstrap/privateProfile')).rejects.toThrow(
      'environment-conflict',
    );
    expect(electron.app.setPath).not.toHaveBeenCalled();
  });
  it('uses an owned new profile and writes admission before business imports', async () => {
    process.env.CLOSURE_PRIVATE_PROFILE = path.join(fixture, 'new-profile');
    vi.resetModules();
    const module = await import('../main/bootstrap/privateProfile');
    expect(module.privateProfileBootstrapResult.active).toBe(true);
    expect(electron.app.setPath).toHaveBeenCalledWith(
      'userData',
      path.join(fixture, 'new-profile', 'userData'),
    );
  });
  it('preserves the previous development app/keyring and Chromium identity', async () => {
    electron.app.isPackaged = false;
    electron.app.getName.mockReturnValue('@closure/desktop-shell');
    vi.resetModules();
    await import('../main/bootstrap/privateProfile');
    expect(electron.app.setName).toHaveBeenCalledWith('@orison/desktop-shell');
    expect(electron.app.setPath).toHaveBeenCalledWith(
      'userData',
      path.join(fixture, 'electron', 'appData', '@orison/desktop-shell'),
    );
    expect(electron.app.setPath).toHaveBeenCalledWith(
      'sessionData',
      path.join(fixture, 'electron', 'appData', '@orison/desktop-shell'),
    );
  });
  it('leaves packaged Closure identity intact', async () => {
    vi.resetModules();
    await import('../main/bootstrap/privateProfile');
    expect(electron.app.setName).not.toHaveBeenCalled();
    expect(electron.app.setPath).not.toHaveBeenCalled();
  });
  it('exposes only the new bridge on the actual preload entry', async () => {
    electron.contextBridge.exposeInMainWorld.mockClear();
    vi.resetModules();
    await import('../preload/index');
    expect(electron.contextBridge.exposeInMainWorld).toHaveBeenCalledTimes(1);
    expect(electron.contextBridge.exposeInMainWorld).toHaveBeenCalledWith(
      'closureDesktop',
      expect.objectContaining({
        project: expect.objectContaining({ loadProjectDocument: expect.any(Function) }),
      }),
    );
  });
});
