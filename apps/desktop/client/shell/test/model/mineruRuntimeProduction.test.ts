import { createPackageWithOptions } from '@electron/asar';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as loadYaml } from 'yaml';
import { createLocalResources } from '../../main/runtime/localResources';
import {
  supplyProductionMineruRuntimeResources,
  type MineruProductionCatalog,
  type ProductionMineruSupplyResult,
} from '../../main/model/mineruRuntimeProduction';
import { createMainMineruInstallation } from '../../main/bootstrap/mineruInstallation';
import { documentParserLocalCapability } from '../../main/research/documentParserRuntime';
import type { InstalledMineruRuntime } from '../../main/research/mineruLeaseProvider';
import { MINERU_LOCAL_VERSION } from '../../main/research/mineruProtocol';

const control = vi.hoisted(() => ({
  appRoot: '',
  userRoot: '',
  helper: '',
  catalogFile: '',
  packaged: false,
  afterCatalogRead: undefined as (() => void) | undefined,
  appError: undefined as Error | undefined,
  userError: undefined as Error | undefined,
  userReads: 0,
  userErrorOnRepeat: undefined as Error | undefined,
  afterHelperRead: undefined as (() => void) | undefined,
  afterHelperOrdinary: undefined as (() => void) | undefined,
  probeCreateError: undefined as Error | undefined,
  probeRemoveError: undefined as Error | undefined,
  finalSnapshotGate: undefined as
    | { file: string; entered(): void; wait: Promise<void> }
    | undefined,
  syncEnumerations: 0,
  asyncEnumerations: 0,
  probeAttempts: 0,
  probes: [] as string[],
  probeRemoves: [] as string[],
  create: vi.fn(),
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realpath = Object.assign(
    (...args: Parameters<typeof actual.realpathSync>) => {
      const result = Reflect.apply(actual.realpathSync, actual, args);
      if (String(args[0]) === control.helper && control.afterHelperOrdinary) {
        const mutate = control.afterHelperOrdinary;
        control.afterHelperOrdinary = undefined;
        mutate();
      }
      return result;
    },
    { native: actual.realpathSync.native },
  );
  return {
    ...actual,
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      control.syncEnumerations++;
      return Reflect.apply(actual.readdirSync, actual, args);
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      const result = Reflect.apply(actual.lstatSync, actual, args);
      if (String(args[0]) === control.helper && control.afterHelperOrdinary) {
        const mutate = control.afterHelperOrdinary;
        control.afterHelperOrdinary = undefined;
        mutate();
      }
      return result;
    },
    realpathSync: realpath,
    mkdtempSync: (...args: Parameters<typeof actual.mkdtempSync>) => {
      if (/[\\/]\.write-probe-$/.test(String(args[0]))) {
        control.probeAttempts++;
        if (control.probeCreateError) throw control.probeCreateError;
        const dir = Reflect.apply(actual.mkdtempSync, actual, args);
        control.probes.push(String(dir));
        return dir;
      }
      return Reflect.apply(actual.mkdtempSync, actual, args);
    },
    rmdirSync: (...args: Parameters<typeof actual.rmdirSync>) => {
      if (/[\\/]\.write-probe-/.test(String(args[0]))) {
        control.probeRemoves.push(String(args[0]));
        if (control.probeRemoveError) throw control.probeRemoveError;
      }
      return Reflect.apply(actual.rmdirSync, actual, args);
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const result = Reflect.apply(actual.readFileSync, actual, args);
      if (String(args[0]) === control.helper && control.afterHelperRead) {
        const mutate = control.afterHelperRead;
        control.afterHelperRead = undefined;
        mutate();
      }
      return result;
    },
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      control.asyncEnumerations++;
      const result = await Reflect.apply(actual.readdir, actual, args),
        gate = control.finalSnapshotGate;
      if (gate && control.probeRemoves.length && String(args[0]) === gate.file) {
        control.finalSnapshotGate = undefined;
        gate.entered();
        await gate.wait;
      }
      return result;
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const result = await Reflect.apply(actual.readFile, actual, args);
      if (String(args[0]) === control.catalogFile && control.afterCatalogRead) {
        const mutate = control.afterCatalogRead;
        control.afterCatalogRead = undefined;
        mutate();
      }
      if (String(args[0]) === control.helper && control.afterHelperRead) {
        const mutate = control.afterHelperRead;
        control.afterHelperRead = undefined;
        mutate();
      }
      return result;
    },
    mkdtemp: async (...args: Parameters<typeof actual.mkdtemp>) => {
      if (/[\\/]\.write-probe-$/.test(String(args[0]))) {
        control.probeAttempts++;
        if (control.probeCreateError) throw control.probeCreateError;
        const dir = await Reflect.apply(actual.mkdtemp, actual, args);
        control.probes.push(String(dir));
        return dir;
      }
      return Reflect.apply(actual.mkdtemp, actual, args);
    },
    rmdir: async (...args: Parameters<typeof actual.rmdir>) => {
      if (/[\\/]\.write-probe-/.test(String(args[0]))) {
        control.probeRemoves.push(String(args[0]));
        if (control.probeRemoveError) throw control.probeRemoveError;
      }
      return Reflect.apply(actual.rmdir, actual, args);
    },
  };
});
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return control.packaged;
    },
    getAppPath: () => {
      if (control.appError) throw control.appError;
      return control.appRoot;
    },
    getPath: (key: string) => {
      if (key !== 'userData') throw new Error('Unexpected production path request');
      control.userReads++;
      if (control.userError) throw control.userError;
      if (control.userErrorOnRepeat && control.userReads > 1) throw control.userErrorOnRepeat;
      return control.userRoot;
    },
  },
}));
vi.mock('../../main/runtime/ownedWindowsProcess', () => ({
  createOwnedWindowsProcess: control.create,
}));
vi.mock('../../main/db/index', () => ({ closeDb: vi.fn() }));
vi.mock('../../main/research/netFetch', () => ({ netFetch: vi.fn(), readBodyWithCap: vi.fn() }));
vi.mock('../../main/research/docParserConfigV2', () => ({
  assertDocumentParserConfigCurrent: vi.fn(),
  documentParserSnapshotKey: () => 'unused-no-parser-request',
}));
const descriptors = ['platform', 'arch', 'resourcesPath'].map(
  (key) => [key, Object.getOwnPropertyDescriptor(process, key)] as const,
);
let root: string,
  payload: string,
  helper: string,
  catalogFile: string,
  catalog: MineruProductionCatalog;
let running = false;
const installed: InstalledMineruRuntime[] = [];
const fake = {
  ready: Promise.resolve(),
  isRunning: () => running,
  start: vi.fn(async () => {
    running = true;
  }),
  stop: vi.fn(async () => {
    running = false;
  }),
  join: vi.fn(async () => ({ empty: true })),
  close: vi.fn(async () => undefined),
};
const state = () => path.join(control.userRoot, 'local-embedding', 'mineru', 'state');
const save = () => writeFileSync(catalogFile, JSON.stringify(catalog));
function input() {
  const core = { sharedLocalResources: createLocalResources() };
  const lifecycle = {
    assertCurrent: vi.fn(),
    quiesceForIndex: async <T>(_endpoint: string, retire: () => Promise<T>) => retire(),
  };
  return { core, lifecycle };
}
async function setup() {
  return { result: await supplyProductionMineruRuntimeResources() };
}
async function installSupplied(
  result: Extract<ProductionMineruSupplyResult, { supplied: true }>,
  i = input(),
) {
  const slot = createMainMineruInstallation(i.core);
  const runtime = await slot.install(
    { ...result.options, quiesceForIndex: i.lifecycle.quiesceForIndex },
    () => {
      i.lifecycle.assertCurrent();
      result.assertCurrent();
    },
  );
  installed.push(runtime);
  return { ...i, slot, runtime };
}
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'mu-'));
  control.appRoot = path.join(root, 'app');
  control.userRoot = path.join(root, 'user');
  control.packaged = false;
  control.afterCatalogRead = undefined;
  const packagedResources = path.join(root, 'ordinary-resources');
  const devResources = path.join(control.appRoot, 'resources');
  for (const dir of [control.appRoot, control.userRoot, packagedResources, devResources])
    mkdirSync(dir, { recursive: true });
  for (const [key, value] of Object.entries({
    platform: 'win32',
    arch: 'x64',
    resourcesPath: packagedResources,
  })) {
    Object.defineProperty(process, key, { configurable: true, value });
  }
  payload = path.join(devResources, 'local-embedding', 'mineru');
  helper = path.join(devResources, 'mineruOwnedJob.py');
  control.helper = helper;
  control.afterHelperRead = undefined;
  control.afterHelperOrdinary = undefined;
  control.appError = undefined;
  control.userError = undefined;
  control.userReads = 0;
  control.userErrorOnRepeat = undefined;
  control.finalSnapshotGate = undefined;
  control.probeCreateError = undefined;
  control.probeRemoveError = undefined;
  control.probeAttempts = 0;
  control.probes.length = 0;
  control.probeRemoves.length = 0;
  catalogFile = path.join(control.appRoot, 'resources', 'mineru-manifest.json');
  control.catalogFile = catalogFile;
  mkdirSync(path.dirname(catalogFile), { recursive: true });
  const files = {
    'python.exe': 'fixture interpreter never executed',
    'Scripts/mineru-api.exe': 'fixture worker never executed',
    LICENSE: 'fixture notice',
    'models/model.bin': 'fixture model never loaded',
    'tools/runtime.dll': 'fixture tool never loaded',
  };
  const inventory = Object.entries(files).map(([relativePath, contents]) => {
    const file = path.join(payload, relativePath),
      bytes = Buffer.from(contents);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    return {
      relativePath,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
  // Actual admitted production helper bytes; never executed by these tests.
  writeFileSync(
    helper,
    readFileSync(fileURLToPath(new URL('../../main/runtime/mineruOwnedJob.py', import.meta.url))),
  );
  catalog = {
    version: 1,
    parserVersion: MINERU_LOCAL_VERSION,
    licenseId: 'LicenseRef-MinerU-Open-Source-License',
    licenseRelativePath: 'LICENSE',
    pythonVersion: '3.12.0',
    pythonRelativePath: 'python.exe',
    workerRelativePath: 'Scripts/mineru-api.exe',
    modelRevision: 'fixture-only',
    resources: inventory,
    calibratedTiers: ['basic', 'standard'],
    calibrationId: 'controlled-fixture-only-not-real-calibration',
    target: { platform: 'win32', arch: 'x64' },
    port: 47081,
    models: { relativePath: 'models', smallBackend: 'onnx', vlmEngine: 'llama-cpp' },
    runtimeSearchRelativePaths: ['tools'],
  };
  save();
  running = false;
  vi.clearAllMocks();
  control.create.mockImplementation(() => fake);
});
afterEach(async () => {
  try {
    for (const runtime of installed.splice(0)) await runtime.close();
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(process, key, descriptor);
      else Reflect.deleteProperty(process, key);
    }
    rmSync(root, { recursive: true, force: true });
  }
});
describe.skipIf(process.platform !== 'win32')('production MinerU supplier', () => {
  it('uses the stock producer unpack mapping for a packaged application catalog', async () => {
    const original = readFileSync(catalogFile);
    const configuration = loadYaml(
      readFileSync(fileURLToPath(new URL('../../electron-builder.yml', import.meta.url)), 'utf8'),
    ) as { asarUnpack: string[] };
    const unpack = configuration.asarUnpack.find(
      (pattern) => pattern === 'resources/mineru-manifest.json',
    );
    expect(unpack).toBe('resources/mineru-manifest.json');
    const archive = path.join(root, 'app.asar');
    await createPackageWithOptions(control.appRoot, archive, {
      unpack: path.join(control.appRoot, unpack!).split(path.sep).join('/'),
    });
    // Packaged builds load payload + helper from process.resourcesPath rather than appRoot/resources.
    cpSync(payload, path.join(process.resourcesPath, 'local-embedding', 'mineru'), {
      recursive: true,
    });
    cpSync(helper, path.join(process.resourcesPath, 'mineruOwnedJob.py'));
    control.appRoot = archive;
    control.packaged = true;
    catalogFile = path.join(`${archive}.unpacked`, 'resources', 'mineru-manifest.json');
    control.catalogFile = catalogFile;
    expect(readFileSync(catalogFile)).toEqual(original);
    const { result } = await setup();
    expect(result.supplied).toBe(true);
    if (!result.supplied) throw new Error(result.reason);
    for (let i = 0; i < 3; i++) expect(() => result.assertCurrent()).not.toThrow();
    expect(control.create).not.toHaveBeenCalled();
    catalog.port++;
    save();
    expect(() => result.assertCurrent()).toThrow('mineru-provisioning-revoked');
  });
  it('does not fall back to the virtual catalog when the required unpacked catalog is absent', async () => {
    const archive = path.join(root, 'app.asar');
    await createPackageWithOptions(control.appRoot, archive, {});
    control.appRoot = archive;
    control.packaged = true;
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'manifest-missing' });
    expect(existsSync(state())).toBe(false);
    expect(control.create).not.toHaveBeenCalled();
  });
  it('refuses a hardlinked application catalog before publishing supplied data', async () => {
    const other = path.join(path.dirname(catalogFile), 'catalog-original.json');
    renameSync(catalogFile, other);
    linkSync(other, catalogFile);
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'manifest-invalid' });
    expect(existsSync(state())).toBe(false);
    expect(control.create).not.toHaveBeenCalled();
  });
  it('retains the catalog read identity bookend for the ordinary application file', async () => {
    control.afterCatalogRead = () => {
      catalog.port++;
      save();
      utimesSync(catalogFile, 1, 1);
    };
    const { result } = await setup();
    expect(result).toMatchObject({
      supplied: false,
      reason: 'manifest-invalid',
      cause: { cause: { message: 'mineru-catalog-changed' } },
    });
    expect(control.afterCatalogRead).toBeUndefined();
    expect(existsSync(state())).toBe(false);
    expect(control.create).not.toHaveBeenCalled();
  });
  it('reports unsupported targets without reading a profile or installing a runtime', async () => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
    expect((await setup()).result).toEqual({ supplied: false, reason: 'unsupported-target' });
    expect(control.create).not.toHaveBeenCalled();
    expect(existsSync(state())).toBe(false);
  });
  it('does not trust a payload-side self-asserted manifest or create state when application catalog is missing', async () => {
    rmSync(catalogFile);
    writeFileSync(
      path.join(path.dirname(payload), 'mineru-manifest.json'),
      JSON.stringify(catalog),
    );
    const excluded = path.join(
      control.appRoot,
      'resources',
      'local-embedding',
      'mineru-manifest.json',
    );
    mkdirSync(path.dirname(excluded), { recursive: true });
    writeFileSync(excluded, JSON.stringify(catalog));
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'manifest-missing' });
    expect(existsSync(state())).toBe(false);
    expect(control.create).not.toHaveBeenCalled();
  });
  it('reports malformed application catalog and refuses renderer-style private root or endpoint fields', async () => {
    writeFileSync(catalogFile, '{');
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'manifest-invalid' });
    writeFileSync(
      catalogFile,
      JSON.stringify({ ...catalog, privateRoot: payload, endpoint: 'http://remote.invalid' }),
    );
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'manifest-invalid' });
  });
  it('requires actual declared calibration and never guesses a tier port or stack', async () => {
    catalog.calibratedTiers = [];
    save();
    expect((await setup()).result).toMatchObject({
      supplied: false,
      reason: 'calibration-missing',
    });
    catalog.calibratedTiers = ['basic'];
    catalog.calibrationId = '';
    save();
    expect((await setup()).result).toMatchObject({
      supplied: false,
      reason: 'calibration-missing',
    });
    catalog.calibrationId = 'fixture-only';
    const { port: _port, ...missingPort } = catalog;
    writeFileSync(catalogFile, JSON.stringify(missingPort));
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'manifest-invalid' });
  });
  it('rejects duplicate paths traversal and unlisted model or private tool directories', async () => {
    catalog.resources.push({ ...catalog.resources[0], relativePath: '../escape' });
    save();
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'manifest-invalid' });
    catalog.resources.pop();
    catalog.resources.push({ ...catalog.resources[0], relativePath: 'PYTHON.EXE' });
    save();
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'runtime-invalid' });
    catalog.resources.pop();
    catalog.runtimeSearchRelativePaths = ['unlisted'];
    save();
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'runtime-invalid' });
  });
  it('rejects missing or extra inventory and leaves full digest admission to the actual Main installation', async () => {
    const file = path.join(payload, 'models/model.bin'),
      original = readFileSync(file);
    rmSync(file);
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'runtime-missing' });
    writeFileSync(file, Buffer.alloc(original.length, 120));
    const { result } = await setup();
    expect(result.supplied).toBe(true);
    if (!result.supplied) throw new Error(result.reason);
    expect(documentParserLocalCapability('standard').available).toBe(false);
    await expect(installSupplied(result)).rejects.toThrow('mineru-runtime-resource-unverified');
    writeFileSync(file, original);
    writeFileSync(path.join(payload, 'unlisted.pth'), 'unadmitted');
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'runtime-invalid' });
    expect(control.create).not.toHaveBeenCalled();
  });
  it('requires the exact source-pinned ordinary helper outside application content', async () => {
    const bytes = readFileSync(helper);
    rmSync(helper);
    writeFileSync(path.join(path.dirname(payload), 'mineruOwnedJob.py'), bytes);
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'helper-unbundled' });
    const changed = Buffer.from(bytes);
    changed[0] ^= 1;
    writeFileSync(helper, changed);
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'helper-invalid' });
  });
  it('refuses deterministic helper replacement between the trusted digest read and its identity bookend', async () => {
    const changed = Buffer.from(readFileSync(helper));
    changed[0] ^= 1;
    control.afterHelperRead = () => writeFileSync(helper, changed);
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'helper-invalid' });
    expect(control.afterHelperRead).toBeUndefined();
    expect(control.create).not.toHaveBeenCalled();
  });
  it('refuses a provisioned catalog targeting a different architecture', async () => {
    writeFileSync(
      catalogFile,
      JSON.stringify({ ...catalog, target: { platform: 'win32', arch: 'arm64' } }),
    );
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'unsupported-target' });
  });
  it('supplies only data until the actual Main slot installs with its same finite pool pinned paths and offline environment', async () => {
    const { result } = await setup();
    expect(result.supplied).toBe(true);
    if (!result.supplied) throw new Error(result.reason);
    expect(control.create).not.toHaveBeenCalled();
    expect(documentParserLocalCapability('standard').available).toBe(false);
    expect(result.options).not.toHaveProperty('resources');
    expect(result.options).not.toHaveProperty('assertCurrent');
    expect(result.options).not.toHaveProperty('quiesceForIndex');
    expect(result).not.toHaveProperty('runtime');
    expect(result.options).not.toHaveProperty('startupTimeoutMs');
    expect(result.options.ownedJobHelper).toBe(helper);
    expect(control.probeAttempts).toBe(1);
    expect(control.probes).toHaveLength(1);
    expect(control.probeRemoves).toEqual(control.probes);
    expect(existsSync(control.probes[0])).toBe(false);
    const { core, lifecycle, runtime, slot } = await installSupplied(result);
    expect(slot.current).toBe(runtime);
    expect(documentParserLocalCapability('standard').available).toBe(true);
    expect(runtime.ports.manifest.privateRoot).toBe(payload);
    expect(runtime.ports.startupTimeoutMs).toBeUndefined();
    expect(runtime.ports.manifest.calibratedTiers).toEqual(['basic', 'standard']);
    expect(existsSync(state())).toBe(true);
    const lease = await runtime.ports.acquire('standard', new AbortController().signal);
    expect(lease.endpoint).toBe('http://127.0.0.1:47081');
    expect(lease.environment.PATH).toBe(
      [payload, path.join(payload, 'Scripts'), path.join(payload, 'tools')].join(path.delimiter),
    );
    expect(lease.environment.HF_HUB_OFFLINE).toBe('1');
    expect(lease.environment.MINERU_MODEL_SOURCE).toBe('local');
    expect(lease.environment.MINERU_TELEMETRY_DISABLED).toBe('1');
    expect(lease.environment.HOME.startsWith(state() + path.sep)).toBe(true);
    expect(control.create).toHaveBeenCalledWith(
      expect.objectContaining({ python: path.join(payload, 'python.exe'), helper }),
    );
    expect(fake.start).not.toHaveBeenCalled();
    expect(lifecycle.assertCurrent).toHaveBeenCalled();
    let nextEntered = false;
    const next = core.sharedLocalResources.runPhysical(
      { requestId: 'same-pool-after-parser', resource: 'load', priority: 'foreground' },
      () => {
        nextEntered = true;
      },
    );
    expect(nextEntered).toBe(false);
    await lease.stop('owner-close', 1000);
    expect(await lease.join(1000)).toEqual({ empty: true });
    await lease.release();
    await next;
    expect(nextEntered).toBe(true);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });
  it.each([
    {
      name: '180s admits two 55s bookends',
      deadline: undefined,
      secondWait: 55_000,
      succeeds: true,
    },
    {
      name: '90s aborts before target launch',
      deadline: 90_000,
      secondWait: 35_000,
      succeeds: false,
    },
  ])('bundled CPU startup budget: $name', async ({ deadline, secondWait, succeeds }) => {
    catalog.models.onnxDevice = 'cpu';
    catalog.calibratedTiers = ['basic'];
    save();
    const { result } = await setup();
    if (!result.supplied) throw new Error(result.reason);
    expect(result.options.startupTimeoutMs).toBe(180_000);
    const i = input(),
      slot = createMainMineruInstallation(i.core);
    const runtime = await slot.install(
      {
        ...result.options,
        ...(deadline === undefined ? {} : { startupTimeoutMs: deadline }),
        quiesceForIndex: i.lifecycle.quiesceForIndex,
        transport: vi.fn(async () => ({ status: 200, bytes: Buffer.from('{}') })),
      },
      () => {
        i.lifecycle.assertCurrent();
        result.assertCurrent();
      },
    );
    installed.push(runtime);
    expect(runtime.ports.startupTimeoutMs).toBe(deadline ?? 180_000);
    let enterFirst!: () => void,
      releaseFirst!: () => void,
      enterSecond!: () => void,
      releaseSecond!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enterFirst = resolve;
    });
    const firstWait = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondEntered = new Promise<void>((resolve) => {
      enterSecond = resolve;
    });
    const secondWaitGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const work = vi.fn(async (endpoint: string) => endpoint);
    // Only advance the deadline clock. Both inventory walks still read the
    // real owned fixture; only the existing process/HTTP ports are controlled.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      control.finalSnapshotGate = { file: payload, entered: enterFirst, wait: firstWait };
      const waiting = runtime.owner.withEndpoint({ tier: 'basic' }, work);
      const outcome = waiting.then(
        (value) => ({ value, error: undefined }),
        (error) => ({ value: undefined, error }),
      );
      await firstEntered;
      await vi.advanceTimersByTimeAsync(55_000);
      expect(fake.start).not.toHaveBeenCalled();
      expect(work).not.toHaveBeenCalled();
      control.finalSnapshotGate = { file: payload, entered: enterSecond, wait: secondWaitGate };
      releaseFirst();
      await secondEntered;
      await vi.advanceTimersByTimeAsync(secondWait);
      expect(fake.start).not.toHaveBeenCalled();
      expect(work).not.toHaveBeenCalled();
      releaseSecond();
      const completed = await outcome;
      if (succeeds) {
        expect(completed.error).toBeUndefined();
        expect(completed.value).toBe('http://127.0.0.1:47081');
        expect(fake.start).toHaveBeenCalledOnce();
        expect(work).toHaveBeenCalledOnce();
      } else {
        expect(completed.error).toMatchObject({ message: 'mineru-worker-start-aborted' });
        expect(fake.start).not.toHaveBeenCalled();
        expect(work).not.toHaveBeenCalled();
        expect(fake.stop).toHaveBeenCalled();
        expect(fake.join).toHaveBeenCalled();
        expect(fake.close).toHaveBeenCalled();
      }
      expect(control.finalSnapshotGate).toBeUndefined();
    } finally {
      releaseFirst();
      releaseSecond();
      try {
        await runtime.close();
      } finally {
        vi.useRealTimers();
      }
    }
    expect(fake.stop).toHaveBeenCalled();
    expect(fake.join).toHaveBeenCalled();
    expect(fake.close).toHaveBeenCalled();
  });
  it('composes the resource guard with the actual Main slot owner and permits close after owner revocation', async () => {
    const { result } = await setup();
    if (!result.supplied) throw new Error(result.reason);
    const { runtime, lifecycle } = await installSupplied(result),
      revoked = new Error('actual-main-owner-revoked');
    lifecycle.assertCurrent.mockImplementation(() => {
      throw revoked;
    });
    expect(() => runtime.owner.assertCurrent()).toThrow(revoked);
    await runtime.close();
  });
  it('revokes supplied data when catalog or application root identity changes', async () => {
    const { result } = await setup();
    if (!result.supplied) throw new Error(result.reason);
    const catalogBytes = readFileSync(catalogFile);
    catalog.port++;
    save();
    expect(() => result.assertCurrent()).toThrow('mineru-provisioning-revoked');
    writeFileSync(catalogFile, catalogBytes);
    control.appRoot = path.join(root, 'changed-app');
    expect(() => result.assertCurrent()).toThrow('mineru-resource-roots-changed');
    expect(control.create).not.toHaveBeenCalled();
  });
  it('refuses payload drift after acquisition while still joining its controlled owner for close', async () => {
    const { result } = await setup();
    if (!result.supplied) throw new Error(result.reason);
    const { runtime } = await installSupplied(result);
    const lease = await runtime.ports.acquire('standard', new AbortController().signal);
    writeFileSync(path.join(payload, 'models/model.bin'), 'changed fixture model');
    // Hot qualification is bounded; complete source identity is mandatory at
    // the real asynchronous pre-start boundary, before the owned command.
    expect(() => lease.assertCurrent()).not.toThrow();
    await expect(
      lease.start({
        executable: path.join(payload, 'Scripts', 'mineru-api.exe'),
        args: [
          '--host',
          '127.0.0.1',
          '--port',
          '47081',
          '--tier',
          'standard',
          '--upload-dir',
          path.join(lease.privateStateRoot, 'uploads'),
        ],
        cwd: payload,
        environment: lease.environment,
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
        offline: true,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('mineru-runtime-resource-unverified');
    expect(fake.start).not.toHaveBeenCalled();
    await runtime.close();
    expect(fake.close).toHaveBeenCalledTimes(1);
  });
  it('refuses linked writable roots without writing through them', async () => {
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    const link = path.join(control.userRoot, 'local-embedding');
    symlinkSync(outside, link, 'junction');
    expect((await setup()).result).toMatchObject({
      supplied: false,
      reason: 'writable-root-unavailable',
    });
    expect(existsSync(path.join(outside, 'mineru'))).toBe(false);
  });
  it('does not let a provisioned release choose or overlap its disposable Main state root', async () => {
    control.userRoot = payload;
    expect((await setup()).result).toMatchObject({
      supplied: false,
      reason: 'writable-root-unavailable',
    });
    expect(existsSync(path.join(payload, 'local-embedding'))).toBe(false);
  });
  it('rejects state beneath dot-prefixed application or resource descendants and permits a disjoint sibling', async () => {
    for (const parent of [path.join(control.appRoot, 'resources'), control.appRoot]) {
      control.userRoot = path.join(parent, '..userdata');
      mkdirSync(control.userRoot);
      expect((await setup()).result).toMatchObject({
        supplied: false,
        reason: 'writable-root-unavailable',
      });
      expect(existsSync(state())).toBe(false);
    }
    control.userRoot = path.join(root, '..userdata');
    mkdirSync(control.userRoot);
    expect((await setup()).result.supplied).toBe(true);
  });
  it('keeps supplied options and every nested catalog value immutable through actual slot admission', async () => {
    const { result } = await setup();
    if (!result.supplied) throw new Error(result.reason);
    const options = result.options,
      tools = options.runtimeSearchRelativePaths;
    if (!tools) throw new Error('Expected declared private tools');
    expect(Reflect.set(result, 'options', { ...options, port: 1 })).toBe(false);
    expect(Reflect.set(options, 'port', 1)).toBe(false);
    expect(Reflect.set(options.manifest, 'privateRoot', root)).toBe(false);
    expect(
      Reflect.set(options.manifest.resources, '0', { ...options.manifest.resources[0], bytes: 0 }),
    ).toBe(false);
    expect(Reflect.set(options.manifest.resources[0], 'sha256', '0'.repeat(64))).toBe(false);
    expect(Reflect.set(options.manifest.calibratedTiers, '0', 'advanced')).toBe(false);
    expect(Reflect.set(options.models, 'smallBackend', 'torch')).toBe(false);
    expect(Reflect.set(tools, '0', 'Scripts')).toBe(false);
    const { runtime } = await installSupplied(result);
    expect(runtime.owner.manifest.privateRoot).toBe(payload);
    expect(runtime.owner.manifest.calibratedTiers).toEqual(['basic', 'standard']);
    expect(options.port).toBe(47081);
    expect(options.models.smallBackend).toBe('onnx');
    expect(tools).toEqual(['tools']);
  });
  it('rejects helper replacement during ordinary path checks before the final retained identity comparison', async () => {
    const { result } = await setup();
    if (!result.supplied) throw new Error(result.reason);
    const changed = Buffer.from(readFileSync(helper));
    changed[0] ^= 1;
    control.afterHelperOrdinary = () => {
      writeFileSync(helper, changed);
      utimesSync(helper, 1, 1);
    };
    expect(() => result.assertCurrent()).toThrow('mineru-provisioning-revoked');
    expect(control.afterHelperOrdinary).toBeUndefined();
    expect(control.create).not.toHaveBeenCalled();
  });
  it('classifies root getter and path failures with their causes and leaves later guard errors unmasked', async () => {
    const appFailure = new Error('fixture-app-root-failed');
    control.appError = appFailure;
    const appResult = (await setup()).result;
    expect(appResult).toMatchObject({ supplied: false, reason: 'manifest-invalid' });
    if (!appResult.supplied) expect(appResult.cause).toBe(appFailure);
    control.appError = undefined;
    const resources = process.resourcesPath,
      resourcesFailure = new Error('fixture-resources-root-failed');
    control.packaged = true;
    Object.defineProperty(process, 'resourcesPath', {
      configurable: true,
      get() {
        throw resourcesFailure;
      },
    });
    const resourcesResult = (await setup()).result;
    expect(resourcesResult).toMatchObject({ supplied: false, reason: 'runtime-invalid' });
    if (!resourcesResult.supplied) expect(resourcesResult.cause).toBe(resourcesFailure);
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources });
    control.packaged = false;
    const userFailure = new Error('fixture-user-root-failed');
    control.userError = userFailure;
    const userResult = (await setup()).result;
    expect(userResult).toMatchObject({ supplied: false, reason: 'writable-root-unavailable' });
    if (!userResult.supplied) expect(userResult.cause).toBe(userFailure);
    control.userError = undefined;
    const userRoot = control.userRoot;
    control.userRoot = 'relative-user-root';
    expect((await setup()).result).toMatchObject({
      supplied: false,
      reason: 'writable-root-unavailable',
      cause: expect.any(Error),
    });
    control.userRoot = userRoot;
    control.userReads = 0;
    control.userErrorOnRepeat = userFailure;
    const repeated = (await setup()).result;
    expect(repeated).toMatchObject({ supplied: false, reason: 'writable-root-unavailable' });
    if (!repeated.supplied) expect(repeated.cause).toBe(userFailure);
    control.userErrorOnRepeat = undefined;
    const { result } = await setup();
    if (!result.supplied) throw new Error(result.reason);
    control.userError = userFailure;
    expect(() => result.assertCurrent()).toThrow(userFailure);
  });
  it('joins an aborted production snapshot before refusing supplied resources', async () => {
    let release!: () => void, enter!: () => void;
    const read = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const abort = new AbortController(),
      reason = new Error('mineru-main-quit');
    control.finalSnapshotGate = { file: payload, entered: enter, wait: read };
    let settled = false;
    const supply = supplyProductionMineruRuntimeResources(abort.signal);
    const outcome = supply.then(
      (value) => {
        settled = true;
        return { value, error: undefined };
      },
      (error: unknown) => {
        settled = true;
        return { value: undefined, error };
      },
    );
    try {
      await entered;
      abort.abort(reason);
      // The real inventory read is still held; abort cannot abandon its flight.
      await yieldToEventLoop();
      expect(settled).toBe(false);
      expect(control.create).not.toHaveBeenCalled();
      release();
      const result = await outcome;
      expect(result.error).toBe(reason);
      expect(result.value).toBeUndefined();
      expect(documentParserLocalCapability('standard').available).toBe(false);
      expect(control.probeAttempts).toBe(1);
      expect(control.probeRemoves).toEqual(control.probes);
      expect(control.create).not.toHaveBeenCalled();
    } finally {
      release();
      await outcome;
    }
  });
  it('classifies a user-root getter failure across the final async inventory with its actual cause', async () => {
    let release!: () => void, enter!: () => void;
    const read = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    control.finalSnapshotGate = { file: payload, entered: enter, wait: read };
    const supply = supplyProductionMineruRuntimeResources();
    try {
      await entered;
      expect(control.userReads).toBe(1);
      const failure = new Error('fixture-user-root-revoked-during-final-inventory');
      control.userError = failure;
      release();
      const result = await supply;
      expect(result).toMatchObject({
        supplied: false,
        reason: 'writable-root-unavailable',
        cause: failure,
      });
      if (!result.supplied) expect(result.cause).toBe(failure);
      expect(control.userReads).toBe(2);
      expect(control.create).not.toHaveBeenCalled();
    } finally {
      release();
      await supply;
    }
  });
  it('returns writable-root-unavailable when the single owned empty-directory probe cannot be created', async () => {
    mkdirSync(state(), { recursive: true });
    const denied = Object.assign(new Error('fixture-probe-create-denied'), { code: 'EACCES' });
    control.probeCreateError = denied;
    const result = (await setup()).result;
    expect(result).toMatchObject({
      supplied: false,
      reason: 'writable-root-unavailable',
      cause: denied,
    });
    if (!result.supplied) expect(result.cause).toBe(denied);
    expect(control.probeAttempts).toBe(1);
    expect(control.probes).toHaveLength(0);
    expect(control.probeRemoves).toHaveLength(0);
  });
  it('returns writable-root-unavailable when removal of its owned empty-directory probe is denied', async () => {
    mkdirSync(state(), { recursive: true });
    const denied = Object.assign(new Error('fixture-probe-remove-denied'), { code: 'EACCES' });
    control.probeRemoveError = denied;
    const result = (await setup()).result;
    expect(result).toMatchObject({
      supplied: false,
      reason: 'writable-root-unavailable',
      cause: denied,
    });
    if (!result.supplied) expect(result.cause).toBe(denied);
    expect(control.probeAttempts).toBe(1);
    expect(control.probes).toHaveLength(1);
    expect(control.probeRemoves).toEqual(control.probes);
    expect(existsSync(control.probes[0])).toBe(true);
  });
  it('retains closed inventory rejection for sibling-case and file-directory collisions', async () => {
    catalog.resources.push({ ...catalog.resources[0], relativePath: 'Models/other.bin' });
    save();
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'runtime-invalid' });
    catalog.resources.pop();
    catalog.resources.push({ ...catalog.resources[0], relativePath: 'models' });
    save();
    expect((await setup()).result).toMatchObject({ supplied: false, reason: 'runtime-invalid' });
    expect(control.create).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform !== 'win32')(
  'actual release catalog and four MiB boundary',
  () => {
    const limit = 4 * 1024 * 1024;
    const padded = (value: MineruProductionCatalog, bytes: number) => {
      const json = Buffer.from(JSON.stringify(value));
      if (json.length > bytes) throw new Error('Fixture exceeds requested catalog boundary');
      return Buffer.concat([json, Buffer.alloc(bytes - json.length, 32)]);
    };

    it('refuses an unlisted empty models/.locks directory in its real TEMP payload', async () => {
      mkdirSync(path.join(payload, 'models', '.locks'));
      const result = await supplyProductionMineruRuntimeResources();
      expect(result).toMatchObject({ supplied: false, reason: 'runtime-invalid' });
      if (!result.supplied)
        expect(result.cause).toMatchObject({
          cause: { message: 'mineru-resource-inventory-differs' },
        });
      expect(control.create).not.toHaveBeenCalled();
    });

    it('accepts exactly four MiB of valid file input and rejects one additional byte before creating state', async () => {
      catalog.models.onnxDevice = 'cpu';
      writeFileSync(catalogFile, padded(catalog, limit));
      const accepted = await supplyProductionMineruRuntimeResources();
      expect(accepted.supplied).toBe(true);
      if (!accepted.supplied) throw new Error(accepted.reason);
      expect(accepted.options.models.onnxDevice).toBe('cpu');
      expect(() => accepted.assertCurrent()).not.toThrow();
      const probes = control.probeAttempts;
      writeFileSync(catalogFile, padded(catalog, limit + 1));
      const rejected = await supplyProductionMineruRuntimeResources();
      expect(rejected).toMatchObject({ supplied: false, reason: 'manifest-invalid' });
      if (!rejected.supplied)
        expect(rejected.cause).toMatchObject({
          message: 'manifest-invalid',
          cause: { message: 'mineru-catalog-file-invalid' },
        });
      expect(control.probeAttempts).toBe(probes);
      expect(() => accepted.assertCurrent()).toThrow('mineru-catalog-file-invalid');
      expect(control.create).not.toHaveBeenCalled();
    });

    it('retains the current catalog-byte witness at the expanded boundary', async () => {
      writeFileSync(catalogFile, padded(catalog, limit));
      const result = await supplyProductionMineruRuntimeResources();
      expect(result.supplied).toBe(true);
      if (!result.supplied) throw new Error(result.reason);
      catalog.port++;
      writeFileSync(catalogFile, padded(catalog, limit));
      expect(() => result.assertCurrent()).toThrow('mineru-provisioning-revoked');
      expect(control.create).not.toHaveBeenCalled();
    });

    it('still refuses a directory in place of the ordinary catalog file', async () => {
      rmSync(catalogFile);
      mkdirSync(catalogFile);
      expect(await supplyProductionMineruRuntimeResources()).toMatchObject({
        supplied: false,
        reason: 'manifest-invalid',
      });
      expect(control.probeAttempts).toBe(0);
      expect(control.create).not.toHaveBeenCalled();
    });
  },
);

it.skipIf(process.platform !== 'win32')(
  'keeps repeated supplied current guards bounded without directory enumeration',
  async () => {
    const { result } = await setup();
    if (!result.supplied) throw new Error(result.reason);
    expect(control.asyncEnumerations).toBeGreaterThan(0);
    control.syncEnumerations = 0;
    control.asyncEnumerations = 0;
    for (let i = 0; i < 20; i++) result.assertCurrent();
    expect(control.syncEnumerations).toBe(0);
    expect(control.asyncEnumerations).toBe(0);
    expect(control.create).not.toHaveBeenCalled();
  },
);
