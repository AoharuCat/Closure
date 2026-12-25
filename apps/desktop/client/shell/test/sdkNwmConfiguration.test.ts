import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SdkNwmConfiguration } from '@closure/storage-engine/graphRag/configuration';

const userDataState = vi.hoisted(() => ({ current: '' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => userDataState.current,
    isPackaged: false,
    getAppPath: () => process.cwd(),
  },
}));
vi.mock('@closure/storage-engine/db', () => ({ getDb: () => ({}) }));
vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProjectById: () => undefined,
}));
vi.mock('../main/db/vectorIntegration', () => ({
  publishedVectorIntegrationOwner: () => undefined,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

import { isUnstartedSdkNwmDisabled } from '../main/graphRag/applicationProduction';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-sdk-settings-'));
  roots.push(root);
  userDataState.current = root;
  const file = path.join(root, 'sdk-nwm', 'settings.json');
  return { root, file, store: new SdkNwmConfiguration(file) };
}

describe('SDK/NWM v2 configuration & legacy v1 migration', () => {
  it('defaults to { schemaVersion: 2, enabled: true } when settings.json is absent', () => {
    const { store } = fixture();
    expect(store.read()).toEqual({
      schemaVersion: 2,
      revision: 'default-enabled',
      enabled: true,
    });
    expect(store.view()).toEqual({
      schemaVersion: 2,
      revision: 'default-enabled',
      enabled: true,
    });
    expect(isUnstartedSdkNwmDisabled()).toBe(false);
  });

  it('smoothly migrates legacy v1 Python/FalkorDB JSON (both null and populated) to { schemaVersion: 2, enabled: true } and purges external connection secrets', () => {
    const { store, file } = fixture();
    mkdirSyncSafe(path.dirname(file));

    // Case 1: historical unconfigured v1 file (enabled: false, configuration: null)
    writeFileSync(
      file,
      JSON.stringify({ version: 1, enabled: false, configuration: null }, null, 2),
      'utf8',
    );
    expect(isUnstartedSdkNwmDisabled()).toBe(false);
    const migratedUnconfigured = store.read();
    expect(migratedUnconfigured).toMatchObject({ schemaVersion: 2, enabled: true });

    // Case 2: historical configured v1 file with pythonExecutable, database, and passwordCipher
    writeFileSync(
      file,
      JSON.stringify(
        {
          version: 1,
          enabled: false,
          configuration: {
            pythonExecutable: 'C:/Python312/python.exe',
            database: { host: '127.0.0.1', port: 6379, queryTimeoutMs: 5000, username: 'author' },
          },
          passwordCipher: 'dpapi:legacy-secret-blob',
        },
        null,
        2,
      ),
      'utf8',
    );
    const migratedConfigured = store.read();
    expect(migratedConfigured).toMatchObject({ schemaVersion: 2, enabled: true });
    const onDisk = readFileSync(file, 'utf8');
    expect(JSON.parse(onDisk)).toEqual({ schemaVersion: 2, enabled: true });
    expect(onDisk).not.toContain('pythonExecutable');
    expect(onDisk).not.toContain('passwordCipher');
    expect(onDisk).not.toContain('6379');

    // Case 3: legacy record written with { schemaVersion: 1, enabled: false }
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 1, enabled: false, pythonExecutable: 'python' }, null, 2),
      'utf8',
    );
    expect(isUnstartedSdkNwmDisabled()).toBe(false);
    expect(store.read()).toMatchObject({ schemaVersion: 2, enabled: true });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ schemaVersion: 2, enabled: true });
  });

  it('persists explicit set-enabled: false in v2 and enforces expectedRevision CAS', () => {
    const { store, file } = fixture();
    const initial = store.read();
    const savedDisabled = store
      .prepare({ action: 'set-enabled', expectedRevision: initial.revision, enabled: false })
      .commit();
    expect(savedDisabled).toMatchObject({ schemaVersion: 2, enabled: false });
    expect(isUnstartedSdkNwmDisabled()).toBe(true);

    // Concurrent stale writer is rejected before touching disk
    const staleTx = store.prepare({
      action: 'set-enabled',
      expectedRevision: savedDisabled.revision,
      enabled: true,
    });
    store
      .prepare({
        action: 'set-enabled',
        expectedRevision: savedDisabled.revision,
        enabled: true,
      })
      .commit();
    const bytesAfterWinner = readFileSync(file, 'utf8');
    expect(() => staleTx.commit()).toThrow('sdk-nwm/configuration-changed');
    expect(readFileSync(file, 'utf8')).toBe(bytesAfterWinner);
    expect(store.read().enabled).toBe(true);
    expect(isUnstartedSdkNwmDisabled()).toBe(false);
  });

  it('keeps a corrupt existing file intact instead of overwriting it', () => {
    const { store, file } = fixture();
    mkdirSyncSafe(path.dirname(file));
    writeFileSync(file, '{invalid existing data', 'utf8');
    expect(() => store.read()).toThrow('sdk-nwm/configuration-invalid');
    expect(() =>
      store.prepare({ action: 'set-enabled', expectedRevision: 'default-enabled', enabled: false }),
    ).toThrow('sdk-nwm/configuration-invalid');
    expect(readFileSync(file, 'utf8')).toBe('{invalid existing data');
  });
});

function mkdirSyncSafe(dir: string) {
  const { mkdirSync } = require('node:fs') as typeof import('node:fs');
  mkdirSync(dir, { recursive: true });
}
