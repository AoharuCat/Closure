import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const savedHarnessEnv = vi.hoisted(() => {
  const prevClosure = process.env.CLOSURE_PRIVATE_PROFILE;
  const prevOrison = process.env.ORISON_PRIVATE_PROFILE;
  delete process.env.CLOSURE_PRIVATE_PROFILE;
  delete process.env.ORISON_PRIVATE_PROFILE;
  return { prevClosure, prevOrison };
});

afterAll(() => {
  if (savedHarnessEnv.prevClosure === undefined) delete process.env.CLOSURE_PRIVATE_PROFILE;
  else process.env.CLOSURE_PRIVATE_PROFILE = savedHarnessEnv.prevClosure;
  if (savedHarnessEnv.prevOrison === undefined) delete process.env.ORISON_PRIVATE_PROFILE;
  else process.env.ORISON_PRIVATE_PROFILE = savedHarnessEnv.prevOrison;
});

vi.mock('electron', () => {
  const pathStore = new Map<string, string>();
  return {
    app: {
      isPackaged: true,
      getName: vi.fn(() => 'Closure'),
      setName: vi.fn(),
      setPath: vi.fn((key: string, value: string) => {
        pathStore.set(key, value);
      }),
      getPath: vi.fn((key: string) => {
        const value = pathStore.get(key);
        if (value === undefined) {
          throw new Error(`mock app.getPath(${key}) called before setPath`);
        }
        return value;
      }),
    },
    shell: {
      openPath: vi.fn(),
      showItemInFolder: vi.fn(),
      openExternal: vi.fn(),
      trashItem: vi.fn(),
    },
  };
});

import {
  applyPrivateProfileBootstrap,
  buildHostExternalEnv,
  createPrivateProfileOpenExternal,
  formatLinuxExternalOpenFailure,
  type ExternalOpenSpawner,
} from '../main/bootstrap/privateProfile';

const ALL_REDIRECTED_ENV_KEYS = [
  'USERPROFILE',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
] as const;

const LINUX_XDG_AND_TMP_KEYS = [
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
] as const;

const pristineEnv: Record<string, string | undefined> = {};
for (const key of [
  'CLOSURE_PRIVATE_PROFILE',
  'ORISON_PRIVATE_PROFILE',
  ...ALL_REDIRECTED_ENV_KEYS,
]) {
  pristineEnv[key] = process.env[key];
}

describe('privateProfile Linux XDG/TMPDIR isolation and xdg-open fallback', () => {
  const profileRoots: string[] = [];

  const makeProfileRoot = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'closure-pp-xdg-'));
    profileRoots.push(dir);
    return dir;
  };

  beforeEach(() => {
    delete process.env.CLOSURE_PRIVATE_PROFILE;
    delete process.env.ORISON_PRIVATE_PROFILE;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(pristineEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    while (profileRoots.length > 0) {
      rmSync(profileRoots.pop()!, { recursive: true, force: true });
    }
  });

  it('redirects TMPDIR and all four XDG_* env vars into isolated private profile subdirectories', () => {
    const profileRoot = makeProfileRoot();
    const resolvedRoot = resolve(profileRoot);
    for (const key of LINUX_XDG_AND_TMP_KEYS) {
      process.env[key] = `/host/original/${key.toLowerCase()}`;
    }
    process.env.CLOSURE_PRIVATE_PROFILE = profileRoot;

    const result = applyPrivateProfileBootstrap();
    expect(result.active).toBe(true);

    const admission = JSON.parse(readFileSync(result.admissionLogPath!, 'utf8')) as {
      envRedirect: Record<string, { from: string | null; to: string | null }>;
      capabilityScope: { processLocalBindings: { envKeys: string[] } };
    };

    for (const key of LINUX_XDG_AND_TMP_KEYS) {
      const expectedDir = join(resolvedRoot, key.toLowerCase());
      expect(process.env[key]).toBe(expectedDir);
      expect(existsSync(expectedDir)).toBe(true);
      expect(admission.envRedirect[key]).toEqual({
        from: `/host/original/${key.toLowerCase()}`,
        to: expectedDir,
      });
      expect(admission.capabilityScope.processLocalBindings.envKeys).toContain(key);
    }
  });

  it('restores host XDG_* and TMPDIR cleanly in buildHostExternalEnv without mutating process.env', () => {
    const envBefore: Record<string, string | undefined> = {
      HOME: '/home/hostuser',
      TMPDIR: '/var/tmp/host',
      XDG_CONFIG_HOME: '/home/hostuser/.config',
      XDG_DATA_HOME: '/home/hostuser/.local/share',
      XDG_CACHE_HOME: undefined,
      XDG_STATE_HOME: '/home/hostuser/.local/state',
    };
    const currentEnv: NodeJS.ProcessEnv = {
      HOME: '/private/home',
      TMPDIR: '/private/tmpdir',
      XDG_CONFIG_HOME: '/private/xdg_config_home',
      XDG_DATA_HOME: '/private/xdg_data_home',
      XDG_CACHE_HOME: '/private/xdg_cache_home',
      XDG_STATE_HOME: '/private/xdg_state_home',
      DISPLAY: ':0',
    };

    const hostEnv = buildHostExternalEnv(envBefore, currentEnv);

    expect(hostEnv.HOME).toBe('/home/hostuser');
    expect(hostEnv.TMPDIR).toBe('/var/tmp/host');
    expect(hostEnv.XDG_CONFIG_HOME).toBe('/home/hostuser/.config');
    expect(hostEnv.XDG_DATA_HOME).toBe('/home/hostuser/.local/share');
    expect(hostEnv.XDG_CACHE_HOME).toBeUndefined();
    expect('XDG_CACHE_HOME' in hostEnv).toBe(false);
    expect(hostEnv.XDG_STATE_HOME).toBe('/home/hostuser/.local/state');
    expect(hostEnv.DISPLAY).toBe(':0');
    // Current env object was not mutated
    expect(currentEnv.XDG_CONFIG_HOME).toBe('/private/xdg_config_home');
  });

  it('provides actionable Linux guidance when xdg-open is missing (ENOENT) or session is headless', async () => {
    const enoentSpawner: ExternalOpenSpawner = () => {
      const emitter = new EventEmitter();
      const err = Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' });
      queueMicrotask(() => emitter.emit('error', err));
      return { once: emitter.once.bind(emitter), unref: vi.fn() };
    };

    // Desktop Linux missing xdg-open -> [EXTERNAL_OPEN_XDG_OPEN_MISSING]
    const desktopOpen = createPrivateProfileOpenExternal(
      { XDG_CONFIG_HOME: '/home/user/.config' },
      async () => {
        throw new Error('electron openExternal failed');
      },
      {
        spawnExternal: enoentSpawner,
        platform: 'linux',
        currentEnv: { DISPLAY: ':0' },
      },
    );
    await expect(desktopOpen('https://closure.example/auth')).rejects.toThrow(
      /\[EXTERNAL_OPEN_XDG_OPEN_MISSING\].*xdg-open.*https:\/\/closure\.example\/auth/i,
    );

    // Headless Linux (no DISPLAY/WAYLAND_DISPLAY) -> [EXTERNAL_OPEN_LINUX_HEADLESS]
    const headlessOpen = createPrivateProfileOpenExternal({}, undefined, {
      spawnExternal: enoentSpawner,
      platform: 'linux',
      currentEnv: {},
    });
    await expect(headlessOpen('https://closure.example/headless')).rejects.toThrow(
      /\[EXTERNAL_OPEN_LINUX_HEADLESS\].*DISPLAY.*https:\/\/closure\.example\/headless/i,
    );

    expect(
      formatLinuxExternalOpenFailure('https://closure.example/manual', new Error('failed'), {
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
      }),
    ).toContain('[EXTERNAL_OPEN_LINUX_FAILED]');
  });

  it('rejects headless Linux sessions before spawning xdg-open and checks early non-zero xdg-open exit codes', async () => {
    const spySpawn = vi.fn<ExternalOpenSpawner>();
    const spyOrig = vi.fn(async () => undefined);
    const headlessOpen = createPrivateProfileOpenExternal({}, spyOrig, {
      spawnExternal: spySpawn,
      platform: 'linux',
      currentEnv: {},
    });
    await expect(headlessOpen('https://closure.example/no-display')).rejects.toThrow(
      /\[EXTERNAL_OPEN_LINUX_HEADLESS\]/,
    );
    expect(spySpawn).not.toHaveBeenCalled();
    expect(spyOrig).not.toHaveBeenCalled();

    // Non-zero exit within grace window triggers fallback -> structured error if fallback also fails
    const nonZeroSpawner: ExternalOpenSpawner = () => {
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        emitter.emit('spawn');
        emitter.emit('exit', 3, null);
      });
      return { once: emitter.once.bind(emitter), off: emitter.off.bind(emitter), unref: vi.fn() };
    };
    const fallbackOk = vi.fn(async () => undefined);
    const openWithFallback = createPrivateProfileOpenExternal({}, fallbackOk, {
      spawnExternal: nonZeroSpawner,
      platform: 'linux',
      currentEnv: { DISPLAY: ':0' },
      linuxExitGraceMs: 50,
    });
    await expect(openWithFallback('https://closure.example/fallback')).resolves.toBeUndefined();
    expect(fallbackOk).toHaveBeenCalledWith('https://closure.example/fallback', undefined);

    const openNoFallback = createPrivateProfileOpenExternal({}, undefined, {
      spawnExternal: nonZeroSpawner,
      platform: 'linux',
      currentEnv: { WAYLAND_DISPLAY: 'wayland-0' },
      linuxExitGraceMs: 50,
    });
    await expect(openNoFallback('https://closure.example/exit-3')).rejects.toThrow(
      /\[EXTERNAL_OPEN_LINUX_FAILED\].*code 3/,
    );

    // Exit code 0 resolves cleanly without calling fallback
    const zeroExitSpawner: ExternalOpenSpawner = () => {
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        emitter.emit('spawn');
        emitter.emit('exit', 0, null);
      });
      return { once: emitter.once.bind(emitter), off: emitter.off.bind(emitter), unref: vi.fn() };
    };
    const fallbackUnused = vi.fn(async () => undefined);
    const openZeroExit = createPrivateProfileOpenExternal({}, fallbackUnused, {
      spawnExternal: zeroExitSpawner,
      platform: 'linux',
      currentEnv: { DISPLAY: ':0' },
      linuxExitGraceMs: 50,
    });
    await expect(openZeroExit('https://closure.example/ok-0')).resolves.toBeUndefined();
    expect(fallbackUnused).not.toHaveBeenCalled();

    // Still-running process past grace window resolves cleanly
    const stayingAliveSpawner: ExternalOpenSpawner = () => {
      const emitter = new EventEmitter();
      queueMicrotask(() => emitter.emit('spawn'));
      return { once: emitter.once.bind(emitter), off: emitter.off.bind(emitter), unref: vi.fn() };
    };
    const openStayingAlive = createPrivateProfileOpenExternal({}, fallbackUnused, {
      spawnExternal: stayingAliveSpawner,
      platform: 'linux',
      currentEnv: { DISPLAY: ':0' },
      linuxExitGraceMs: 25,
    });
    await expect(openStayingAlive('https://closure.example/alive')).resolves.toBeUndefined();
    expect(fallbackUnused).not.toHaveBeenCalled();
  });
});
