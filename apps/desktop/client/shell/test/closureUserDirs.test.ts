import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveClosureUserDirsPure } from '@closure/shared-contracts/server';
import {
  resolveClosureCacheDir,
  resolveClosureConfigDir,
  resolveClosureDataDir,
  resolveClosureLogsDir,
  resolveClosureStateDir,
  resolveClosureUserDirs,
} from '@closure/shell-core/bootstrap/closureUserDirs';
import { rmBestEffort } from './rmBestEffort';

describe('Closure single-source Linux XDG user directories contract', () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = mkdtempSync(path.join(os.tmpdir(), 'closure-xdg-dirs-'));
  });

  afterEach(() => {
    rmBestEffort(tmpHome);
  });

  it('keeps Windows and macOS 100% unchanged on <homedir>/.closure even when XDG_* vars are present', () => {
    const winDirs = resolveClosureUserDirsPure({
      platform: 'win32',
      homedir: 'C:\\Users\\Author',
      env: {
        XDG_CONFIG_HOME: '/tmp/xdg-config',
        XDG_DATA_HOME: '/tmp/xdg-data',
        XDG_STATE_HOME: '/tmp/xdg-state',
        XDG_CACHE_HOME: '/tmp/xdg-cache',
      },
    });
    expect(winDirs).toEqual({
      mode: 'legacy-home',
      configDir: 'C:\\Users\\Author\\.closure',
      dataDir: 'C:\\Users\\Author\\.closure',
      stateDir: 'C:\\Users\\Author\\.closure',
      cacheDir: 'C:\\Users\\Author\\.closure',
      logsDir: 'C:\\Users\\Author\\.closure\\logs',
    });

    const macDirs = resolveClosureUserDirsPure({
      platform: 'darwin',
      homedir: '/Users/author',
      env: { XDG_CONFIG_HOME: '/tmp/xdg-config' },
    });
    expect(macDirs).toEqual({
      mode: 'legacy-home',
      configDir: '/Users/author/.closure',
      dataDir: '/Users/author/.closure',
      stateDir: '/Users/author/.closure',
      cacheDir: '/Users/author/.closure',
      logsDir: '/Users/author/.closure/logs',
    });
  });

  it('maps fresh Linux installs to default XDG Base Directory paths', () => {
    const dirs = resolveClosureUserDirsPure({
      platform: 'linux',
      homedir: '/home/author',
      env: {},
      hasLegacyDotClosure: false,
    });
    expect(dirs).toEqual({
      mode: 'xdg',
      configDir: '/home/author/.config/closure',
      dataDir: '/home/author/.local/share/closure',
      stateDir: '/home/author/.local/state/closure',
      cacheDir: '/home/author/.cache/closure',
      logsDir: '/home/author/.local/state/closure/logs',
    });
  });

  it('respects explicit absolute XDG_* env vars on Linux even when legacy ~/.closure exists', () => {
    const dirs = resolveClosureUserDirsPure({
      platform: 'linux',
      homedir: '/home/author',
      env: {
        XDG_CONFIG_HOME: '/srv/xdg/config/',
        XDG_DATA_HOME: '/srv/xdg/data',
        XDG_STATE_HOME: '/srv/xdg/state',
        XDG_CACHE_HOME: '/srv/xdg/cache',
      },
      hasLegacyDotClosure: true,
    });
    expect(dirs).toEqual({
      mode: 'xdg',
      configDir: '/srv/xdg/config/closure',
      dataDir: '/srv/xdg/data/closure',
      stateDir: '/srv/xdg/state/closure',
      cacheDir: '/srv/xdg/cache/closure',
      logsDir: '/srv/xdg/state/closure/logs',
    });
  });

  it('ignores relative, empty, or NUL-contaminated XDG_* values per XDG specification', () => {
    const dirs = resolveClosureUserDirsPure({
      platform: 'linux',
      homedir: '/home/author',
      env: {
        XDG_CONFIG_HOME: 'relative/config',
        XDG_DATA_HOME: '   ',
        XDG_STATE_HOME: '/bad\u0000state',
        XDG_CACHE_HOME: './cache',
      },
      hasLegacyDotClosure: false,
    });
    expect(dirs).toEqual({
      mode: 'xdg',
      configDir: '/home/author/.config/closure',
      dataDir: '/home/author/.local/share/closure',
      stateDir: '/home/author/.local/state/closure',
      cacheDir: '/home/author/.cache/closure',
      logsDir: '/home/author/.local/state/closure/logs',
    });
  });

  it('falls back to ~/.closure for legacy Linux users without explicit XDG_* or private profile', () => {
    const legacyFallback = resolveClosureUserDirsPure({
      platform: 'linux',
      homedir: '/home/author',
      env: {},
      hasLegacyDotClosure: true,
      hasExistingXdgDirs: false,
    });
    expect(legacyFallback).toEqual({
      mode: 'legacy-home',
      configDir: '/home/author/.closure',
      dataDir: '/home/author/.closure',
      stateDir: '/home/author/.closure',
      cacheDir: '/home/author/.closure',
      logsDir: '/home/author/.closure/logs',
    });

    // Under CLOSURE_PRIVATE_PROFILE, always stay on XDG even if legacy ~/.closure exists
    const privateProfile = resolveClosureUserDirsPure({
      platform: 'linux',
      homedir: '/home/author',
      env: { CLOSURE_PRIVATE_PROFILE: '/tmp/isolated-profile' },
      hasLegacyDotClosure: true,
      hasExistingXdgDirs: false,
    });
    expect(privateProfile.mode).toBe('xdg');
    expect(privateProfile.configDir).toBe('/home/author/.config/closure');

    // When target XDG dir already exists alongside ~/.closure, keep XDG
    const xdgAlreadyExists = resolveClosureUserDirsPure({
      platform: 'linux',
      homedir: '/home/author',
      env: {},
      hasLegacyDotClosure: true,
      hasExistingXdgDirs: true,
    });
    expect(xdgAlreadyExists.mode).toBe('xdg');
  });

  it('probes filesystem legacy ~/.closure via closureUserDirs shell helpers on Linux', () => {
    const posixHome = tmpHome.replace(/\\/g, '/');
    const existingSet = new Set<string>();
    const fakeExists = (target: string) => existingSet.has(target.replace(/\\/g, '/'));

    // Fresh Linux home -> XDG
    expect(
      resolveClosureConfigDir({
        platform: 'linux',
        homedir: posixHome,
        env: {},
        existsSync: fakeExists,
      }),
    ).toBe(`${posixHome}/.config/closure`);
    expect(
      resolveClosureDataDir({
        platform: 'linux',
        homedir: posixHome,
        env: {},
        existsSync: fakeExists,
      }),
    ).toBe(`${posixHome}/.local/share/closure`);
    expect(
      resolveClosureStateDir({
        platform: 'linux',
        homedir: posixHome,
        env: {},
        existsSync: fakeExists,
      }),
    ).toBe(`${posixHome}/.local/state/closure`);
    expect(
      resolveClosureCacheDir({
        platform: 'linux',
        homedir: posixHome,
        env: {},
        existsSync: fakeExists,
      }),
    ).toBe(`${posixHome}/.cache/closure`);
    expect(
      resolveClosureLogsDir({
        platform: 'linux',
        homedir: posixHome,
        env: {},
        existsSync: fakeExists,
      }),
    ).toBe(`${posixHome}/.local/state/closure/logs`);

    // Legacy ~/.closure exists on disk (no XDG env, no XDG dirs) -> graceful fallback
    mkdirSync(path.join(tmpHome, '.closure'), { recursive: true });
    const legacyResolved = resolveClosureUserDirs({
      platform: 'linux',
      homedir: tmpHome,
      env: {},
    });
    expect(legacyResolved.mode).toBe('legacy-home');
    expect(path.resolve(legacyResolved.configDir)).toBe(path.resolve(tmpHome, '.closure'));
    expect(path.resolve(legacyResolved.dataDir)).toBe(path.resolve(tmpHome, '.closure'));
    expect(path.resolve(legacyResolved.logsDir)).toBe(path.resolve(tmpHome, '.closure', 'logs'));

    // Explicit XDG_CONFIG_HOME overrides legacy ~/.closure immediately
    const explicitXdg = resolveClosureUserDirs({
      platform: 'linux',
      homedir: posixHome,
      env: { XDG_CONFIG_HOME: '/custom/xdg/config' },
      existsSync: (p) => p.endsWith('.closure'),
    });
    expect(explicitXdg.mode).toBe('xdg');
    expect(explicitXdg.configDir).toBe('/custom/xdg/config/closure');
  });
});
