/** Main composition only: physical/native I/O are injected, never started. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  InstalledMineruRuntime,
  MineruLeaseProviderOptions,
  installMineruDocumentParserRuntime,
} from '../main/research/mineruLeaseProvider';
import { createMainMineruInstallation } from '../main/bootstrap/mineruInstallation';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { getLogger } from '@closure/shell-core/logger';

const factory = vi.hoisted(() => vi.fn<typeof installMineruDocumentParserRuntime>());
vi.mock('../main/research/mineruLeaseProvider', () => ({
  installMineruDocumentParserRuntime: factory,
}));
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));

// Synthetic factory arguments only. They certify no real resources/calibration.
const manifest: MineruLeaseProviderOptions['manifest'] = {
  version: 1,
  parserVersion: '4.2.3',
  licenseId: 'LicenseRef-MinerU-Open-Source-License',
  licenseRelativePath: 'LICENSE',
  pythonVersion: '3.12.0',
  privateRoot: 'C:/fixture/mineru',
  pythonRelativePath: 'python.exe',
  workerRelativePath: 'mineru-api.exe',
  modelRevision: 'fixture-only',
  resources: [{ relativePath: 'models/fixture', sha256: '0'.repeat(64), bytes: 0 }],
  calibratedTiers: ['basic'],
  calibrationId: 'synthetic-test-only',
};
const input: Omit<MineruLeaseProviderOptions, 'resources' | 'assertCurrent'> = {
  manifest,
  port: 11701,
  writableRoot: 'C:/fixture/disposable',
  ownedJobHelper: 'C:/fixture/mineruOwnedJob.py',
  models: { relativePath: 'models', smallBackend: 'onnx', vlmEngine: 'llama-cpp' },
  runtimeSearchRelativePaths: ['tools'],
  quiesceForIndex: async <T>(_endpoint: string, retire: () => Promise<T>) => retire(),
};
function runtime(): InstalledMineruRuntime {
  return {
    owner: {
      manifest,
      assertCurrent: vi.fn(),
      withEndpoint: async () => {
        throw new Error('No native I/O in this fixture');
      },
    },
    ports: {
      manifest,
      assertCurrent: vi.fn(),
      acquire: vi.fn(async () => {
        throw new Error('No native I/O in this fixture');
      }),
    },
    prepare: vi.fn(async () => {}),
    seal: vi.fn(),
    close: vi.fn(async () => {}),
  };
}
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
beforeEach(() => {
  factory.mockReset();
});

describe('Main MinerU installation identity and retirement', () => {
  it('stays absent on reads and forwards actual factory inputs with the exact Core pool', async () => {
    const resources = createLocalResources();
    const installation = createMainMineruInstallation({ sharedLocalResources: resources });
    expect(installation.current).toBeUndefined();
    expect(factory).not.toHaveBeenCalled();
    const physical = runtime();
    factory.mockReturnValueOnce(physical);
    const current = vi.fn();
    expect(await installation.install(input, current)).toBe(physical);
    expect(installation.current).toBe(physical);
    expect(factory).toHaveBeenCalledExactlyOnceWith({
      ...input,
      resources,
      assertCurrent: expect.any(Function),
    });
    expect(factory.mock.calls[0]![0].quiesceForIndex).toBe(input.quiesceForIndex);
    factory.mock.calls[0]![0].assertCurrent();
    expect(current).toHaveBeenCalledTimes(4);
    expect(physical.prepare).toHaveBeenCalledOnce();
    expect(physical.ports.acquire).not.toHaveBeenCalled();
  });

  it('requires the real caller current fence before install and during later provider use', async () => {
    const installation = createMainMineruInstallation({
      sharedLocalResources: createLocalResources(),
    });
    const current = vi.fn<() => void>(() => {
      throw new Error('main-owner-stale');
    });
    await expect(installation.install(input, current)).rejects.toThrow('main-owner-stale');
    expect(factory).not.toHaveBeenCalled();
    current.mockImplementation(() => {});
    factory.mockReturnValueOnce(runtime());
    await installation.install(input, current);
    current.mockImplementation(() => {
      throw new Error('main-owner-stale');
    });
    expect(() => factory.mock.calls[0]![0].assertCurrent()).toThrow('main-owner-stale');
  });

  it('propagates missing/invalid resource failure without advertising an installed runtime', async () => {
    const installation = createMainMineruInstallation({
      sharedLocalResources: createLocalResources(),
    });
    factory.mockImplementationOnce(() => {
      throw new Error('mineru-runtime-resource-unverified');
    });
    await expect(installation.install(input, vi.fn())).rejects.toThrow(
      'mineru-runtime-resource-unverified',
    );
    expect(installation.current).toBeUndefined();
  });

  it('attempts physical close after native rejection and retains the failed-close identity', async () => {
    const installation = createMainMineruInstallation({
      sharedLocalResources: createLocalResources(),
    });
    const physical = runtime();
    factory.mockReturnValueOnce(physical);
    await installation.install(input, vi.fn());
    await expect(
      installation.retire(Promise.reject(new Error('native-writes-unsettled'))),
    ).rejects.toThrow('mineru-main-retirement-incomplete');
    expect(physical.seal).toHaveBeenCalledOnce();
    expect(physical.close).toHaveBeenCalledOnce();
    expect(installation.current).toBe(physical);
    await expect(installation.install(input, vi.fn())).rejects.toThrow('mineru-main-intake-sealed');
  });

  it('waits for native drain before physical close and keeps ownership through physical settlement', async () => {
    const installation = createMainMineruInstallation({
      sharedLocalResources: createLocalResources(),
    });
    const physical = runtime();
    const native = deferred(),
      close = deferred();
    vi.mocked(physical.close).mockReturnValueOnce(close.promise);
    factory.mockReturnValueOnce(physical);
    await installation.install(input, vi.fn());
    const retiring = installation.retire(native.promise);
    expect(physical.seal).toHaveBeenCalledOnce();
    expect(physical.close).not.toHaveBeenCalled();
    native.resolve();
    await vi.waitFor(() => expect(physical.close).toHaveBeenCalledOnce());
    expect(installation.current).toBe(physical);
    await expect(installation.install(input, vi.fn())).rejects.toThrow('mineru-main-intake-sealed');
    close.resolve();
    await retiring;
    expect(installation.current).toBeUndefined();
  });

  it('keeps an unknown physical close held and permits explicit recovery before a replacement', async () => {
    const installation = createMainMineruInstallation({
      sharedLocalResources: createLocalResources(),
    });
    const first = runtime(),
      second = runtime();
    factory.mockReturnValueOnce(first).mockReturnValueOnce(second);
    await installation.install(input, vi.fn());
    const oldCurrent = factory.mock.calls[0]![0].assertCurrent;
    vi.mocked(first.close).mockRejectedValueOnce(new Error('mineru-worker-cleanup-timeout'));
    await expect(installation.retire(Promise.resolve())).rejects.toThrow(
      'mineru-main-retirement-incomplete',
    );
    expect(installation.current).toBe(first);
    await expect(installation.install(input, vi.fn())).rejects.toThrow('mineru-main-intake-sealed');
    await installation.retire(Promise.resolve());
    expect(installation.current).toBeUndefined();
    expect(await installation.install(input, vi.fn())).toBe(second);
    expect(() => oldCurrent()).toThrow('mineru-main-runtime-not-current');
    expect(installation.current).toBe(second);
  });

  it('still attempts physical close when runtime sealing also fails', async () => {
    const installation = createMainMineruInstallation({
      sharedLocalResources: createLocalResources(),
    });
    const physical = runtime();
    factory.mockReturnValueOnce(physical);
    await installation.install(input, vi.fn());
    vi.mocked(physical.seal).mockImplementationOnce(() => {
      throw new Error('seal-failed');
    });
    await expect(installation.retire(Promise.resolve())).rejects.toThrow(
      'mineru-main-retirement-incomplete',
    );
    expect(physical.close).toHaveBeenCalledOnce();
    expect(installation.current).toBe(physical);
  });

  it('PDFPREP05 keeps Main pending seal observation and native drain before close', async () => {
    const info = vi.spyOn(getLogger(), 'info'),
      warn = vi.spyOn(getLogger(), 'warn');
    const installation = createMainMineruInstallation({
      sharedLocalResources: createLocalResources(),
    });
    const physical = runtime(),
      prepare = deferred(),
      native = deferred();
    vi.mocked(physical.prepare).mockReturnValueOnce(prepare.promise);
    factory.mockReturnValueOnce(physical);
    const installing = installation.install(input, vi.fn());
    const refused = expect(installing).rejects.toThrow('mineru-main-intake-sealed');
    let retiring: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(physical.prepare).toHaveBeenCalledOnce());
      expect(installation.current).toBe(physical);
      installation.seal();
      expect(physical.seal).toHaveBeenCalledOnce();
      retiring = installation.retire(native.promise);
      expect(physical.seal).toHaveBeenCalledTimes(2);
      const records = () =>
        (info.mock.calls as unknown as readonly (readonly unknown[])[])
          .filter((call) => call[1] === 'mineru-installation-preparation')
          .map((call) => call[0] as { state: string; pending: boolean; elapsedMs: number });
      expect(records().map((record) => record.state)).toEqual(['begin', 'seal']);
      expect(records()[1]).toMatchObject({
        pending: true,
        modelRevision: manifest.modelRevision,
        calibrationId: manifest.calibrationId,
      });
      expect(records()[1]!.elapsedMs).toBeGreaterThanOrEqual(records()[0]!.elapsedMs);
      expect(physical.close).not.toHaveBeenCalled();
      prepare.resolve();
      await refused;
      expect(physical.close).not.toHaveBeenCalled();
      expect(installation.current).toBe(physical);
      expect(records().filter((record) => record.state === 'seal')).toHaveLength(1);
      const caught = (warn.mock.calls as unknown as readonly (readonly unknown[])[])
        .filter((call) => call[1] === 'mineru-installation-preparation')
        .map((call) => call[0] as { err: unknown });
      expect(caught).toHaveLength(1);
      expect(caught[0]!.err).toMatchObject({ message: 'mineru-main-intake-sealed' });
      native.resolve();
      await retiring;
      expect(physical.close).toHaveBeenCalledOnce();
      expect(installation.current).toBeUndefined();
    } finally {
      prepare.resolve();
      native.resolve();
      await Promise.allSettled(retiring ? [installing, retiring] : [installing]);
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it('retains a failed preparation handle when cleanup is unconfirmed until explicit recovery', async () => {
    const installation = createMainMineruInstallation({
      sharedLocalResources: createLocalResources(),
    });
    const first = runtime(),
      replacement = runtime();
    vi.mocked(first.prepare).mockRejectedValueOnce(new Error('mineru-runtime-resource-unverified'));
    vi.mocked(first.close).mockRejectedValueOnce(new Error('mineru-cleanup-unconfirmed'));
    factory.mockReturnValueOnce(first).mockReturnValueOnce(replacement);
    await expect(installation.install(input, vi.fn())).rejects.toThrow(
      'mineru-main-installation-cleanup-incomplete',
    );
    expect(installation.current).toBe(first);
    await expect(installation.install(input, vi.fn())).rejects.toThrow(
      'mineru-main-runtime-already-installed',
    );
    await installation.retire(Promise.resolve());
    expect(installation.current).toBeUndefined();
    expect(await installation.install(input, vi.fn())).toBe(replacement);
  });

  it('does not construct a runtime if Main seals while the explicit factory import is pending', async () => {
    const installation = createMainMineruInstallation({
      sharedLocalResources: createLocalResources(),
    });
    const installing = installation.install(input, vi.fn());
    installation.seal();
    await expect(installing).rejects.toThrow('mineru-main-intake-sealed');
    expect(factory).not.toHaveBeenCalled();
    expect(installation.current).toBeUndefined();
  });
});
