/** Synthetic resources and controlled owned-process ports only. Never spawns a
 * process, probes hardware, loads a model or calls a real HTTP endpoint. */
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, it, expect, vi } from 'vitest';
import {
  createManagedDocumentParserRuntime,
  type MineruManagedLease,
} from '@closure/media-research/research/documentParserManagedRuntime';
import {
  configureDocumentParserRuntime,
  createMineruResourceInventory,
  documentParserLocalCapability,
  type MineruPrivateResourceManifest,
} from '@closure/media-research/research/documentParserRuntime';
import { getLogger } from '@closure/shell-core/logger';
import { rmBestEffort } from './rmBestEffort';
vi.mock('electron', () => ({ net: { fetch: vi.fn() } }));
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmBestEffort(root);
});
async function fixture(extraResources: readonly string[] = []) {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'task10-worker-'));
  roots.push(parent);
  const root = path.join(parent, 'runtime'),
    state = path.join(parent, 'state');
  mkdirSync(root);
  mkdirSync(state);
  const resources = [
    'python.exe',
    'mineru-api.exe',
    'LICENSE.md',
    'synthetic-model.bin',
    ...extraResources,
  ].map((relativePath) => {
    const bytes = Buffer.from('synthetic resource: ' + relativePath);
    mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
    writeFileSync(path.join(root, relativePath), bytes);
    return {
      relativePath,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
  const manifest: MineruPrivateResourceManifest = {
    version: 1,
    parserVersion: '4.2.3',
    licenseId: 'LicenseRef-MinerU-Open-Source-License',
    licenseRelativePath: 'LICENSE.md',
    pythonVersion: '3.11.13',
    privateRoot: root,
    pythonRelativePath: 'python.exe',
    workerRelativePath: 'mineru-api.exe',
    modelRevision: 'synthetic-only',
    resources,
    calibratedTiers: ['advanced', 'basic'],
    calibrationId: 'synthetic-only',
  };
  let running = false;
  const lease = {
    endpoint: 'http://127.0.0.1:48571',
    privateStateRoot: state,
    environment: {
      HOME: state,
      USERPROFILE: state,
      TEMP: state,
      TMP: state,
      PATH: root,
      MINERU_TELEMETRY_DISABLED: '0',
    },
    assertCurrent: vi.fn(),
    isRunning: () => running,
    start: vi.fn(async (_input: Parameters<MineruManagedLease['start']>[0]) => {
      running = true;
    }),
    stop: vi.fn(async () => {
      running = false;
    }),
    join: vi.fn(async () => ({ empty: true })),
    release: vi.fn(async () => {}),
  } satisfies MineruManagedLease;
  const transport = vi.fn(async () => ({ status: 200, bytes: Buffer.from('{}') })),
    acquire = vi.fn(async (): Promise<MineruManagedLease> => lease);
  const owner = createManagedDocumentParserRuntime({
    manifest,
    assertCurrent: vi.fn(),
    acquire,
    transport,
    startupTimeoutMs: 1000,
    closeTimeoutMs: 1000,
    healthPollMs: 1,
  });
  const registration = await configureDocumentParserRuntime(owner);
  return { owner, lease, transport, acquire, root, registration };
}
it('starts a pinned private tier with isolated offline/telemetry environment, reuses Tasks server, then stops and joins before release', async () => {
  const x = await fixture();
  expect(await x.owner.withEndpoint({ tier: 'advanced' }, async (endpoint) => endpoint)).toBe(
    'http://127.0.0.1:48571',
  );
  const launch = x.lease.start.mock.calls[0][0] as unknown as Parameters<
    MineruManagedLease['start']
  >[0];
  expect(launch).toMatchObject({
    executable: path.join(x.root, 'mineru-api.exe'),
    args: [
      '--host',
      '127.0.0.1',
      '--port',
      '48571',
      '--tier',
      'advanced',
      '--upload-dir',
      path.join(x.lease.privateStateRoot, 'uploads'),
    ],
    shell: false,
    windowsHide: true,
    offline: true,
    stdio: 'ignore',
  });
  expect(launch.environment).toMatchObject({
    MINERU_TELEMETRY_DISABLED: '1',
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
  });
  const abort = new AbortController();
  await x.owner.withEndpoint({ tier: 'advanced', signal: abort.signal }, async () => {
    abort.abort();
    return 'stopped waiting';
  });
  expect(x.lease.start).toHaveBeenCalledOnce();
  expect(x.lease.stop).not.toHaveBeenCalled();
  expect(await x.owner.withEndpoint({ tier: 'basic' }, async (endpoint) => endpoint)).toBe(
    'http://127.0.0.1:48571',
  );
  await x.owner.close();
  expect(x.lease.stop).toHaveBeenCalledOnce();
  expect(x.lease.join).toHaveBeenCalledOnce();
  expect(x.lease.release).toHaveBeenCalledOnce();
  expect(x.lease.release.mock.invocationCallOrder[0]).toBeGreaterThan(
    x.lease.join.mock.invocationCallOrder[0],
  );
});
it('keeps caller wait cancellation local while another caller completes the shared startup', async () => {
  const x = await fixture();
  let releaseAcquire!: (lease: MineruManagedLease) => void;
  const acquireGate = new Promise<MineruManagedLease>((resolve) => {
    releaseAcquire = resolve;
  });
  x.acquire.mockReturnValueOnce(acquireGate);
  const firstAbort = new AbortController(),
    firstWork = vi.fn(),
    secondWork = vi.fn(async () => {});
  const first = x.owner.withEndpoint({ tier: 'advanced', signal: firstAbort.signal }, firstWork);
  await vi.waitFor(() => expect(x.acquire).toHaveBeenCalledOnce());
  const second = x.owner.withEndpoint({ tier: 'advanced' }, secondWork);
  firstAbort.abort();
  await expect(first).rejects.toThrow('mineru-worker-wait-stopped');
  expect(x.lease.stop).not.toHaveBeenCalled();
  releaseAcquire(x.lease);
  await expect(second).resolves.toBeUndefined();
  expect(firstWork).not.toHaveBeenCalled();
  expect(secondWork).toHaveBeenCalledOnce();
  expect(x.acquire).toHaveBeenCalledOnce();
  expect(x.lease.start).toHaveBeenCalledOnce();
  await x.owner.close();
});
it('basic then standard then basic share one calibrated-ceiling Tasks server without identity loss or restart', async () => {
  const x = await fixture();
  x.owner.manifest.calibratedTiers = ['standard', 'basic'];
  // Rebuild from the admitted manifest before first use; the ceiling is fixed for this owner.
  const owner = createManagedDocumentParserRuntime({
    manifest: x.owner.manifest,
    assertCurrent: vi.fn(),
    acquire: x.acquire,
    transport: x.transport,
    startupTimeoutMs: 30,
    closeTimeoutMs: 30,
    healthPollMs: 1,
  });
  const seen: string[] = [];
  for (const tier of ['basic', 'standard', 'basic'] as const)
    await owner.withEndpoint({ tier }, async (endpoint) => {
      seen.push(endpoint);
    });
  expect(new Set(seen).size).toBe(1);
  expect(x.lease.start).toHaveBeenCalledOnce();
  expect(x.acquire).toHaveBeenCalledExactlyOnceWith('standard', expect.any(AbortSignal));
  expect(x.lease.start.mock.calls[0][0].args).toContain('standard');
  expect(x.lease.stop).not.toHaveBeenCalled();
  await owner.close();
});
it('owner close cancels bounded startup and joins the owned tree without exposing an endpoint or starting a task', async () => {
  const x = await fixture(),
    work = vi.fn();
  x.transport.mockImplementation(() => new Promise(() => {}));
  const waiting = x.owner.withEndpoint({ tier: 'advanced' }, work),
    waitingResult = expect(waiting).rejects.toThrow('start-aborted');
  await vi.waitFor(() => expect(x.transport).toHaveBeenCalledOnce());
  const closing = x.owner.close();
  await waitingResult;
  await closing;
  expect(work).not.toHaveBeenCalled();
  expect(x.lease.stop).toHaveBeenCalledOnce();
  expect(x.lease.join).toHaveBeenCalledOnce();
  expect(x.lease.release).toHaveBeenCalledOnce();
});
it('shares one in-flight close and one lease release across concurrent callers', async () => {
  const x = await fixture();
  await x.owner.withEndpoint({ tier: 'advanced' }, async () => {});
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  x.lease.stop.mockImplementationOnce(async () => {
    await stopGate;
  });
  const first = x.owner.close(),
    second = x.owner.close();
  await vi.waitFor(() => expect(x.lease.stop).toHaveBeenCalledOnce());
  releaseStop();
  await Promise.all([first, second]);
  expect(x.lease.stop).toHaveBeenCalledOnce();
  expect(x.lease.join).toHaveBeenCalledOnce();
  expect(x.lease.release).toHaveBeenCalledOnce();
});
it('refuses owner close while accepted work is active and retains the same lease for the later close', async () => {
  const x = await fixture();
  let releaseWork!: () => void, startWork!: () => void;
  const workGate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    }),
    workStarted = new Promise<void>((resolve) => {
      startWork = resolve;
    });
  const action = x.owner.withEndpoint({ tier: 'advanced' }, async () => {
    startWork();
    await workGate;
  });
  await workStarted;
  await expect(x.owner.close()).rejects.toThrow('mineru-worker-active-intake');
  expect(x.lease.stop).not.toHaveBeenCalled();
  expect(x.lease.release).not.toHaveBeenCalled();
  releaseWork();
  await action;
  await x.owner.close();
  expect(x.lease.start).toHaveBeenCalledOnce();
  expect(x.lease.stop).toHaveBeenCalledOnce();
  expect(x.lease.join).toHaveBeenCalledOnce();
  expect(x.lease.release).toHaveBeenCalledOnce();
});
it('never releases a resource whose owned process tree cannot be proven empty', async () => {
  const x = await fixture();
  await x.owner.withEndpoint({ tier: 'advanced' }, async () => {});
  x.lease.join.mockResolvedValue({ empty: false });
  await expect(x.owner.close()).rejects.toThrow('tree-not-empty');
  expect(x.lease.release).not.toHaveBeenCalled();
  await expect(x.owner.withEndpoint({ tier: 'advanced' }, async () => {})).rejects.toThrow(
    'sealed',
  );
  x.lease.join.mockResolvedValue({ empty: true });
  await x.owner.close();
  expect(x.lease.stop).toHaveBeenCalledTimes(2);
  expect(x.lease.join).toHaveBeenCalledTimes(2);
  expect(x.lease.release).toHaveBeenCalledOnce();
});

it('PDFPREP01 bounds real preparation phases and silences later validation and provisioning', async () => {
  // Spies call the actual existing logger; no logger implementation or clock double.
  const info = vi.spyOn(getLogger(), 'info'),
    warn = vi.spyOn(getLogger(), 'warn');
  const x = await fixture(Array.from({ length: 44 }, (_, index) => `entry-${index}/resource.bin`));
  try {
    const records = (info.mock.calls as unknown as readonly (readonly unknown[])[])
      .filter((call) => call[1] === 'mineru-resource-preparation')
      .map(
        (call) =>
          call[0] as {
            phase: string;
            state: string;
            elapsedMs: number;
            phaseElapsedMs: number;
            relativePath?: string;
            resourceCount: number;
            modelRevision: string;
            calibrationId: string;
          },
      );
    const phases = [
      'manifest',
      'inventory',
      'initial-snapshot',
      'resource-verification-hash',
      'final-snapshot',
      'publish',
    ];
    expect(
      records.filter((record) => record.state === 'begin').map((record) => record.phase),
    ).toEqual(phases);
    expect(
      records.filter((record) => record.state === 'end').map((record) => record.phase),
    ).toEqual(phases);
    expect(records.filter((record) => record.state === 'progress')).toHaveLength(72);
    expect(records).toHaveLength(84);
    for (const [index, record] of records.entries()) {
      expect(record).toMatchObject({
        resourceCount: 48,
        modelRevision: x.owner.manifest.modelRevision,
        calibrationId: x.owner.manifest.calibrationId,
      });
      expect(record.elapsedMs).toBeGreaterThanOrEqual(index ? records[index - 1]!.elapsedMs : 0);
      expect(record.phaseElapsedMs).toBeGreaterThanOrEqual(0);
      if (record.relativePath) expect(path.isAbsolute(record.relativePath)).toBe(false);
    }
    expect(
      warn.mock.calls.filter((call) => call[1] === 'mineru-resource-preparation'),
    ).toHaveLength(0);
    expect(documentParserLocalCapability('basic').available).toBe(true);
    const before = info.mock.calls.length;
    await x.registration.validateResources();
    // Exact omitted-callback helper call used by provisioning, with real metadata.
    const inventory = await createMineruResourceInventory(x.owner.manifest);
    const metadata = await inventory();
    expect(await inventory()).toBe(metadata);
    expect(info.mock.calls).toHaveLength(before);
    expect(
      warn.mock.calls.filter((call) => call[1] === 'mineru-resource-preparation'),
    ).toHaveLength(0);
    expect(x.acquire).not.toHaveBeenCalled();
    expect(x.transport).not.toHaveBeenCalled();
    expect(x.lease.start).not.toHaveBeenCalled();
  } finally {
    x.registration();
  }
});

it('PDFPREP02 preserves actual hash failure identity without publishing', async () => {
  const x = await fixture();
  x.registration();
  x.owner.manifest.resources[0]!.sha256 = '0'.repeat(64);
  const warn = vi.spyOn(getLogger(), 'warn');
  const preparation = configureDocumentParserRuntime(x.owner);
  await expect(preparation).rejects.toThrow('mineru-runtime-resource-unverified');
  const failure: unknown = await preparation.catch((error: unknown) => error);
  const records = (warn.mock.calls as unknown as readonly (readonly unknown[])[])
    .filter((call) => call[1] === 'mineru-resource-preparation')
    .map(
      (call) =>
        call[0] as {
          phase: string;
          state: string;
          relativePath?: string;
          completedBeforeEntry: number;
          err: unknown;
        },
    );
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    phase: 'resource-verification-hash',
    state: 'caught',
    relativePath: 'python.exe',
    completedBeforeEntry: 0,
  });
  expect(records[0]!.err).toBe(failure);
  expect(documentParserLocalCapability('basic').available).toBe(false);
  expect(x.acquire).not.toHaveBeenCalled();
  expect(x.transport).not.toHaveBeenCalled();
  expect(x.lease.start).not.toHaveBeenCalled();
});
