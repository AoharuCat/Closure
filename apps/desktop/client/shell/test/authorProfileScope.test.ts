import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const mockHomeState = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = {
    ...actual,
    homedir: () => mockHomeState.dir || actual.homedir(),
  };
  return { ...patched, default: patched };
});

vi.mock('electron', () => ({
  app: { getPath: () => mockHomeState.dir, isPackaged: false },
  ipcMain: { handle: () => undefined },
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('@closure/storage-engine/db', () => ({
  openManagedSqliteDatabase: vi.fn(),
  isDbOpen: () => false,
}));

import { _setAuthorProfilePathForTest } from '../main/ipc/toolHandlers/authorProfileHandlers';
import {
  AuthorProfileScopeRefusal,
  captureAuthorProfileTarget,
  qualifyAuthorProfileTarget,
} from '@closure/pi-runtime-host/runtime/researchAuthor/authorProfileScope';

const XDG_KEYS = [
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'CLOSURE_PRIVATE_PROFILE',
  'ORISON_PRIVATE_PROFILE',
] as const;

describe('authorProfileScope XDG & legacy-home target witness', () => {
  const originalPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const hostPlatform = originalPlatformDesc.value as NodeJS.Platform;
  const savedEnv: Record<string, string | undefined> = {};
  let tmpRoot = '';

  const setPlatform = (platform: NodeJS.Platform): void => {
    Object.defineProperty(process, 'platform', {
      value: platform,
      configurable: true,
      enumerable: true,
      writable: false,
    });
  };

  beforeEach(() => {
    for (const key of XDG_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'closure-author-scope-')));
    mockHomeState.dir = path.join(tmpRoot, 'home');
    mkdirSync(mockHomeState.dir, { recursive: true });
    _setAuthorProfilePathForTest(null);
  });

  afterEach(() => {
    _setAuthorProfilePathForTest(null);
    Object.defineProperty(process, 'platform', originalPlatformDesc);
    for (const key of XDG_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    mockHomeState.dir = '';
    rmBestEffort(tmpRoot);
  });

  it('accepts default split Linux XDG configDir and dataDir before and after profile creation', () => {
    setPlatform('linux');
    const configDir = path.join(mockHomeState.dir, '.config', 'closure');
    const dataDir = path.join(mockHomeState.dir, '.local', 'share', 'closure');
    const registryPath = path.join(dataDir, 'data', 'projects.db');
    mkdirSync(path.dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, 'stub-db', 'utf8');

    const witnessBefore = captureAuthorProfileTarget();
    expect(witnessBefore.profilePath).toBe(path.join(configDir, 'author_profile.md'));
    expect(witnessBefore.registryPath).toBe(registryPath);
    expect(witnessBefore.realOrisonPath).toBe(realpathSync(dataDir));
    expect(() => qualifyAuthorProfileTarget(witnessBefore)).not.toThrow();

    // Once author_profile.md exists under ~/.config/closure, verification still succeeds.
    mkdirSync(configDir, { recursive: true });
    writeFileSync(witnessBefore.profilePath, '## 2026-11-28 00:00\nConcise scenes.\n', 'utf8');

    const witnessAfter = captureAuthorProfileTarget();
    expect(witnessAfter).toEqual(witnessBefore);
    expect(() => qualifyAuthorProfileTarget(witnessBefore)).not.toThrow();
  });

  it.runIf(hostPlatform !== 'win32')(
    'accepts explicit XDG_CONFIG_HOME and XDG_DATA_HOME overrides on Linux',
    () => {
      setPlatform('linux');
      const xdgConfig = path.join(tmpRoot, 'xdg-config');
      const xdgData = path.join(tmpRoot, 'xdg-data');
      process.env.XDG_CONFIG_HOME = xdgConfig;
      process.env.XDG_DATA_HOME = xdgData;

      const configDir = path.join(xdgConfig, 'closure');
      const dataDir = path.join(xdgData, 'closure');
      const registryPath = path.join(dataDir, 'data', 'projects.db');
      mkdirSync(path.dirname(registryPath), { recursive: true });
      writeFileSync(registryPath, 'stub-db', 'utf8');

      const witness = captureAuthorProfileTarget();
      expect(witness.profilePath).toBe(path.join(configDir, 'author_profile.md'));
      expect(witness.registryPath).toBe(registryPath);
      expect(witness.realOrisonPath).toBe(realpathSync(dataDir));
      expect(() => qualifyAuthorProfileTarget(witness)).not.toThrow();
    },
  );

  it('refuses symlinked author_profile.md under Linux XDG configDir', () => {
    setPlatform('linux');
    const configDir = path.join(mockHomeState.dir, '.config', 'closure');
    const dataDir = path.join(mockHomeState.dir, '.local', 'share', 'closure');
    const registryPath = path.join(dataDir, 'data', 'projects.db');
    mkdirSync(path.dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, 'stub-db', 'utf8');

    const outsideTarget = path.join(tmpRoot, 'outside.md');
    writeFileSync(outsideTarget, 'secret', 'utf8');
    mkdirSync(configDir, { recursive: true });
    const symlinkProfile = path.join(configDir, 'author_profile.md');
    try {
      symlinkSync(outsideTarget, symlinkProfile);
    } catch (err) {
      if (hostPlatform === 'win32') return;
      throw err;
    }

    expect(() => captureAuthorProfileTarget()).toThrow(AuthorProfileScopeRefusal);
    expect(() => captureAuthorProfileTarget()).toThrow(
      'author-profile-target-file-kind-unsupported',
    );
    rmSync(symlinkProfile, { force: true });
  });

  it('supports legacy Linux ~/.closure root when no XDG_* override is set', () => {
    setPlatform('linux');
    const legacyRoot = path.join(mockHomeState.dir, '.closure');
    const registryPath = path.join(legacyRoot, 'data', 'projects.db');
    const profilePath = path.join(legacyRoot, 'author_profile.md');
    mkdirSync(path.dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, 'stub-db', 'utf8');
    writeFileSync(profilePath, 'legacy note\n', 'utf8');

    const witness = captureAuthorProfileTarget();
    expect(witness.profilePath).toBe(profilePath);
    expect(witness.registryPath).toBe(registryPath);
    expect(witness.realOrisonPath).toBe(realpathSync(legacyRoot));
  });

  it('keeps non-Linux platforms unchanged on <homedir>/.closure even when XDG_* env vars are set', () => {
    const nonLinuxPlatform: NodeJS.Platform = hostPlatform === 'win32' ? 'win32' : 'darwin';
    setPlatform(nonLinuxPlatform);
    process.env.XDG_CONFIG_HOME = '/tmp/ignored-config';
    process.env.XDG_DATA_HOME = '/tmp/ignored-data';

    const dotClosure = path.join(mockHomeState.dir, '.closure');
    const registryPath = path.join(dotClosure, 'data', 'projects.db');
    mkdirSync(path.dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, 'stub-db', 'utf8');

    const witness = captureAuthorProfileTarget();
    expect(witness.profilePath).toBe(path.join(dotClosure, 'author_profile.md'));
    expect(witness.registryPath).toBe(registryPath);
    expect(witness.realOrisonPath).toBe(realpathSync(dotClosure));
  });

  it('refuses home-target-mismatch and registry-missing cleanly', () => {
    setPlatform('linux');

    expect(() => captureAuthorProfileTarget()).toThrow('author-profile-registry-missing');

    _setAuthorProfilePathForTest(path.join(tmpRoot, 'foreign_profile.md'));
    expect(() => captureAuthorProfileTarget()).toThrow('author-profile-home-target-mismatch');
  });
});
