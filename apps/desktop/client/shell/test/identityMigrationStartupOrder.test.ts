import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';

const state = vi.hoisted(() => ({
  paths: new Map<string, string>(),
  lock: true,
  captures: 0,
  businesses: 0,
  exits: [] as number[],
  profile: '',
  ready: false,
  schemes: [] as unknown[],
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const mocked = { ...actual, homedir: () => process.env.HOME ?? actual.homedir() };
  return { ...mocked, default: mocked };
});
vi.mock('electron', () => ({
  app: {
    setPath(key: string, value: string) {
      state.paths.set(key, value);
    },
    getPath(key: string) {
      return state.paths.get(key)!;
    },
    requestSingleInstanceLock() {
      if (!fs.existsSync(path.join(state.profile, 'bootstrap-admission.json')))
        throw new Error('Lock preceded privateProfile');
      return state.lock;
    },
    exit(code: number) {
      state.exits.push(code);
    },
  },
  protocol: {
    registerSchemesAsPrivileged(schemes: unknown[]) {
      expect(state.ready).toBe(false);
      state.schemes = schemes;
    },
  },
  shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
}));
// The real privateProfile and migration adapter run. Only the physical capture
// effect and actual App business module are observed at this assembly boundary.
vi.mock('../main/bootstrap/globalMaterialFirstRelease', () => ({
  captureGlobalMaterialStartup(registry: string) {
    const expected = path.join(
      resolveClosureDataDir({ homedir: path.join(state.profile, 'home') }),
      'data',
    );
    expect(registry).toBe(expected);
    expect(fs.existsSync(path.dirname(registry))).toBe(false);
    state.captures++;
    return { openOwner: () => Promise.reject(new Error('Not opened by order test')) };
  },
}));
// These assembly tests never open the DB; shared teardown must not cold-load its graph.
vi.mock('@closure/storage-engine/db', () => ({ isDbOpen: () => false }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.doUnmock('../main/bootstrap/identityMigrationStartup');
});

async function setup(lock = true, legacy = false) {
  vi.resetModules();
  vi.doMock('../main/index', () => {
    expect(state.captures).toBe(1);
    expect(fs.existsSync(path.join(state.profile, 'bootstrap-admission.json'))).toBe(true);
    state.businesses++;
    return {};
  });
  state.paths.clear();
  state.lock = lock;
  state.captures = 0;
  state.businesses = 0;
  state.exits = [];
  state.ready = false;
  state.schemes = [];
  const base = process.env.IDENTITY_MIGRATION_FIXTURES || require('node:os').tmpdir();
  fs.mkdirSync(base, { recursive: true });
  state.profile = fs.mkdtempSync(path.join(base, 'p-'));
  for (const key of [
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'TMPDIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'XDG_STATE_HOME',
  ])
    vi.stubEnv(key, process.env[key]);
  vi.stubEnv('CLOSURE_PRIVATE_PROFILE', '');
  vi.stubEnv('CLOSURE_LOG_DIR', '');
  delete process.env.CLOSURE_PRIVATE_PROFILE;
  delete process.env.CLOSURE_LOG_DIR;
  vi.stubEnv('ORISON_PRIVATE_PROFILE', state.profile);
  vi.stubEnv('ORISON_LOG_DIR', path.join(state.profile, 'logs'));
  if (legacy) fs.mkdirSync(path.join(state.profile, 'home', '.orison'), { recursive: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await import('../main/bootstrapEntry');
}

it('runs real privateProfile before lock, migration admission, capture and business import', async () => {
  await setup();
  await vi.waitFor(() => expect(state.businesses).toBe(1), { timeout: 10000 });
  expect(state.captures).toBe(1);
  expect(state.exits).toEqual([]);
});

it('exits a secondary instance without capture or business import', async () => {
  await setup(false);
  expect(state.captures).toBe(0);
  expect(state.businesses).toBe(0);
  expect(state.exits).toEqual([0]);
});

it('refuses legacy user data before capture, logger, database and business fallback', async () => {
  await setup(true, true);
  await vi.waitFor(() => expect(state.exits).toEqual([1]), { timeout: 10000 });
  expect(state.captures).toBe(0);
  expect(state.businesses).toBe(0);
  expect(state.exits).toEqual([1]);
  expect(fs.readdirSync(path.join(state.profile, 'home'))).toEqual(['.orison']);
});

it('lets the actual global first-release owner retain fresh namespace creation', async () => {
  await setup(false);
  const { admitOrdinaryIdentityStartup } = await import(
    '../main/bootstrap/identityMigrationStartup'
  );
  const { resolveRegistryStateRoot } = await import('@closure/storage-engine/db/registryStateRoot');
  const actual = await vi.importActual<
    typeof import('../main/bootstrap/globalMaterialFirstRelease')
  >('../main/bootstrap/globalMaterialFirstRelease');
  const admitted = await admitOrdinaryIdentityStartup();
  expect(admitted.kind).toBe('fresh');
  expect(fs.existsSync(admitted.root)).toBe(false);
  const registryRoot = resolveRegistryStateRoot();
  const startup = actual.captureGlobalMaterialStartup(registryRoot, state.paths.get('userData')!);
  expect(typeof startup.openOwner).toBe('function');
  expect(fs.existsSync(registryRoot)).toBe(true);
  expect(fs.existsSync(path.join(path.dirname(registryRoot), 'materials'))).toBe(true);
  expect(fs.existsSync(path.join(state.profile, 'home', '.orison'))).toBe(false);
});

it('registers privileged schemes before asynchronous migration yields to app readiness', async () => {
  let finishMigration!: () => void;
  const migration = new Promise<void>((resolve) => {
    finishMigration = resolve;
  });
  vi.doMock('../main/bootstrap/identityMigrationStartup', () => ({
    admitOrdinaryIdentityStartup() {
      expect(state.schemes).toEqual([
        {
          scheme: 'closure-studio',
          privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
          },
        },
      ]);
      state.ready = true;
      return migration;
    },
  }));
  await setup();
  expect(state.captures).toBe(0);
  expect(state.businesses).toBe(0);
  finishMigration();
  await vi.waitFor(() => expect(state.businesses).toBe(1));
  expect(state.exits).toEqual([]);
});
