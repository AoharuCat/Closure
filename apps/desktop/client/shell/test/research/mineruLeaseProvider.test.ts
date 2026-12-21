import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalResources } from '../../main/runtime/localResources';
import type { OwnedWindowsProcess } from '../../main/runtime/ownedWindowsProcess';
import {
  installMineruDocumentParserRuntime,
  createMineruNativeQuiescence,
  type InstalledMineruRuntime,
  type MineruLeaseProviderOptions,
} from '../../main/research/mineruLeaseProvider';
import { MINERU_LOCAL_VERSION } from '../../main/research/mineruProtocol';
import { getLogger } from '../../main/logger';
import JSZip from 'jszip';
import {
  executeDocumentParseJob,
  newDocumentParseJob,
  documentParseRecipe,
  type DocumentParseOriginal,
  type DocumentParseJob,
  type DocumentParseExecutionContext,
} from '../../main/research/documentParseJob';
import type { DocumentParseNativeStore } from '../../main/research/documentParseNativeStore';
import {
  captureDocumentParserRuntime,
  documentParserLocalCapability,
  configureDocumentParserRuntime,
  type MineruBeforeIndex,
} from '../../main/research/documentParserRuntime';

const control = vi.hoisted(() => ({
  create: vi.fn(),
  admit: vi.fn(),
  revoke: vi.fn(),
  store: undefined as unknown,
  inspection: undefined as { file: string; entered(): void; wait: Promise<void> } | undefined,
  afterCopy: undefined as (() => void) | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const result = await Reflect.apply(actual.lstat, actual, args),
        gate = control.inspection;
      if (gate && String(args[0]) === gate.file) {
        control.inspection = undefined;
        gate.entered();
        await gate.wait;
      }
      return result;
    },
    copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
      await Reflect.apply(actual.copyFile, actual, args);
      const after = control.afterCopy;
      control.afterCopy = undefined;
      after?.();
    },
  };
});
vi.mock('../../main/runtime/ownedWindowsProcess', () => ({
  createOwnedWindowsProcess: control.create,
}));
vi.mock('../../main/research/researchSession', () => ({
  retainMineruMainRequestOrigin: control.admit,
}));
// This controlled process fixture does not open a database; setup's cleanup
// must not import an unrelated DB/native-owner closure after the test.
vi.mock('../../main/db/index', () => ({ closeDb: vi.fn() }));
vi.mock('../../main/research/netFetch', () => ({ netFetch: vi.fn(), readBodyWithCap: vi.fn() }));
vi.mock('../../main/research/docParserConfigV2', () => ({
  assertDocumentParserConfigCurrent: vi.fn(),
  documentParserSnapshotKey: () => 'controlled-config',
}));
vi.mock('../../main/research/documentParseNativeStore', () => ({
  createDocumentParseNativeStore: () => control.store,
}));
vi.mock('../../main/fs/sourceObserver', () => ({
  observeSourceLive: vi.fn(),
  resolveProjectWorkIdentity: () => ({
    ok: true,
    identity: { workId: 'controlled-work', registryId: 'controlled-registry' },
  }),
}));
vi.mock('../../main/db/materialIndexer', () => ({
  getMaterialRow: vi.fn(),
  resolveMaterialLane: vi.fn(),
  reindexMaterial: vi.fn(),
  upsertMaterialRow: vi.fn(),
  withMaterialResourceAdmission: vi.fn(),
}));
vi.mock('../../main/ipc/toolHandlers/materialIngest', () => ({
  ingestMaterial: vi.fn(),
  derivedRelPathFor: vi.fn(),
  normalizeMaterialRelPath: vi.fn(),
}));
vi.mock('../../main/ipc/materialNotify', () => ({ sendMaterialChanged: vi.fn() }));
vi.mock('../../main/runtime/piDurable/globalMaterialPublication', () => ({
  readGlobalMaterialPublication: vi.fn(),
}));
vi.mock('../../main/runtime/nativeConsumedFiles', () => ({ readNativeConsumedFile: vi.fn() }));
vi.mock('../../main/ipc/nativeMainFrame', () => ({ requireCurrentMainFrame: vi.fn() }));
vi.mock('../../main/ipc/projectIpc', () => ({ getSenderWatchedProjectDir: vi.fn() }));
vi.mock('../../main/fs/projectWriteLock', () => ({ assertProjectRestoreAdmissionOpen: vi.fn() }));
vi.mock('../../main/research/documentParsePublication', () => ({
  captureDocumentParsePublication: vi.fn(),
}));
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function processFixture(ready = Promise.resolve()) {
  let running = false;
  return {
    ready,
    isRunning: () => running,
    start: vi.fn(async () => {
      running = true;
    }),
    stop: vi.fn(async () => {
      running = false;
    }),
    join: vi.fn(async (_ms: number) => ({ empty: true })),
    close: vi.fn(async (): Promise<void> => undefined),
  } satisfies OwnedWindowsProcess;
}
const roots: string[] = [],
  installed: InstalledMineruRuntime[] = [];
const detachBindings: Array<() => void> = [];
const actualPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let fake: ReturnType<typeof processFixture>;
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'mineru-provider-test-'));
  roots.push(root);
  const runtime = path.join(root, 'runtime'),
    writable = path.join(root, 'state');
  mkdirSync(path.join(runtime, 'models'), { recursive: true });
  mkdirSync(writable);
  const payloads = {
    'python.exe': 'controlled interpreter',
    'mineru-api.exe': 'controlled worker',
    LICENSE: 'controlled license',
    'models/ready': 'controlled model marker',
  };
  const resources = Object.entries(payloads).map(([relativePath, contents]) => {
    const bytes = Buffer.from(contents);
    writeFileSync(path.join(runtime, relativePath), bytes);
    return {
      relativePath,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
  const options: MineruLeaseProviderOptions = {
    manifest: {
      version: 1,
      parserVersion: MINERU_LOCAL_VERSION,
      licenseId: 'LicenseRef-MinerU-Open-Source-License',
      licenseRelativePath: 'LICENSE',
      pythonVersion: '3.12.0',
      privateRoot: runtime,
      pythonRelativePath: 'python.exe',
      workerRelativePath: 'mineru-api.exe',
      modelRevision: 'fixture-only',
      resources,
      calibratedTiers: ['basic', 'standard'],
      calibrationId: 'fixture-only-not-model-calibration',
    },
    resources: createLocalResources(),
    assertCurrent: vi.fn(),
    port: 49761,
    writableRoot: writable,
    quiesceForIndex: async (_endpoint, retire) => retire(),
    ownedJobHelper: path.join(root, 'controlled-helper.py'),
    models: { relativePath: 'models', smallBackend: 'onnx', vlmEngine: 'llama-cpp' },
    transport: vi.fn(async () => ({ status: 200, bytes: new Uint8Array() })),
    startupTimeoutMs: 2000,
    closeTimeoutMs: 2000,
    healthPollMs: 1,
  };
  writeFileSync(options.ownedJobHelper, '# Controlled port only; never executed.\n');
  return { options, root, writable };
}
function hold(options: MineruLeaseProviderOptions) {
  const runtime = installMineruDocumentParserRuntime(options);
  installed.push(runtime);
  return runtime;
}
async function install(options: MineruLeaseProviderOptions) {
  const runtime = hold(options);
  await runtime.prepare();
  return runtime;
}
beforeEach(() => {
  // Emulate only the production Windows admission predicate. The process port
  // is controlled; these tests execute no native process on any host platform.
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  control.inspection = undefined;
  control.afterCopy = undefined;
  fake = processFixture();
  control.create.mockReset().mockImplementation(() => fake);
  control.revoke.mockReset();
  control.admit.mockReset().mockImplementation((_endpoint: string, assertCurrent: () => void) => {
    assertCurrent();
    return control.revoke;
  });
});
afterEach(async () => {
  try {
    for (const runtime of installed.splice(0)) await runtime.close();
    for (const detach of detachBindings.splice(0)) detach();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  } finally {
    Object.defineProperty(process, 'platform', actualPlatform);
  }
});

function nativeOwner(root: string) {
  const jobs = new Map<string, DocumentParseJob>();
  const store = {
    read: async (id: string) => (jobs.has(id) ? structuredClone(jobs.get(id)!) : undefined),
    listAll: vi.fn(async () => [...jobs.values()].map((job) => structuredClone(job))),
    list: async (source: string) =>
      [...jobs.values()]
        .filter((job) => job.sourceId === source)
        .map((job) => structuredClone(job)),
    async write(job: DocumentParseJob, version: number | undefined, check: () => void) {
      check();
      expect(jobs.get(job.jobId)?.version).toBe(version);
      jobs.set(job.jobId, structuredClone(job));
    },
  } satisfies DocumentParseNativeStore;
  return { jobs, store, artifactRoot: root, assertCurrent: vi.fn() };
}
async function parseInput(
  options: MineruLeaseProviderOptions,
  name: string,
  native: ReturnType<typeof nativeOwner>,
  runtime?: InstalledMineruRuntime,
  fetchGate?: Promise<void>,
  mode: 'local' | 'online' = 'local',
  indexResource?: MineruBeforeIndex,
) {
  const original = {
    namespace: {
      kind: 'project',
      projectPath: options.writableRoot,
      workId: 'controlled-work',
      registryId: 'controlled-registry',
    },
    sourceRef: { revision: name },
    sourcePath: name + '.pdf',
    sourceByteHash: 'sha256:' + 'a'.repeat(64),
    config: {
      mode,
      revision: 'fixture',
      local: { tier: mode === 'online' ? 'advanced' : 'standard', ocrMode: 'auto' },
      online: {
        modelVersion: 'vlm',
        isOcr: false,
        enableFormula: true,
        enableTable: true,
        language: 'en',
      },
    },
    capturedAt: 1,
    expectedPages: 1,
  } as unknown as DocumentParseOriginal;
  original.recipe = documentParseRecipe(
    original.config,
    mode === 'local' ? runtime?.owner : undefined,
  );
  const job = newDocumentParseJob(name, original);
  native.jobs.set(job.jobId, structuredClone(job));
  const zip = new JSZip();
  zip.file('markdown.md', 'retained parser text');
  zip.file(
    'middle_json.json',
    JSON.stringify({
      schema: 'docvortex.middle',
      schema_version: '2.0',
      metadata: { producer: { name: 'mineru', version: MINERU_LOCAL_VERSION } },
      extensions: { mineru: { tier: 'standard' } },
      is_full_document: true,
      pages: [
        { page_idx: 0, blocks: [{ type: 'text', content: 'retained parser text', index: 0 }] },
      ],
    }),
  );
  const archive = await zip.generateAsync({ type: 'uint8array' });
  const endpoint = 'http://127.0.0.1:' + options.port,
    task = 'task-' + name,
    file = 'file-' + name;
  const indexWork = vi.fn(async () => {
    // Same finite load lane as the actual provider; the process port alone is controlled.
    await options.resources.runPhysical(
      { requestId: 'index-' + name, resource: 'load', priority: 'foreground' },
      () => {
        if (control.create.mock.calls.length) expect(fake.close).toHaveBeenCalled();
      },
    );
  });
  const context: DocumentParseExecutionContext = {
    store: native.store,
    artifactRoot: native.artifactRoot,
    assertOwnerCurrent: native.assertCurrent,
    assertSourceCurrent: vi.fn(),
    readSource: () => Buffer.from('%PDF controlled'),
    admit: (work) => work(),
    localRuntime: mode === 'local' ? runtime?.owner : undefined,
    maxPolls: 1,
    importArtifact: vi.fn(async () => undefined),
    notify: vi.fn(async () => undefined),
    reconcile: async () => 'not-done',
    // Online jobs do not acquire an implicit parser hook. The physical index
    // caller explicitly supplies the retained real owner's resource port.
    indexArtifact: vi.fn(async () => {
      if (indexResource) await indexResource(indexWork);
      else await indexWork();
    }),
    protocol: {
      transport: async (request) => {
        if (mode === 'online') {
          if (request.url === 'https://controlled.invalid/content') {
            await fetchGate;
            return { status: 200, bytes: archive };
          }
          if (request.method === 'PUT') return { status: 200, bytes: new Uint8Array() };
          const data =
            request.method === 'POST'
              ? { batch_id: task, file_urls: ['https://controlled.invalid/upload'] }
              : {
                  batch_id: task,
                  extract_result: [
                    {
                      data_id: job.jobId,
                      file_name: name + '.pdf',
                      state: 'done',
                      full_zip_url: 'https://controlled.invalid/content',
                    },
                  ],
                };
          return { status: 200, bytes: Buffer.from(JSON.stringify({ code: 0, data })) };
        }
        if (request.url.endsWith('/content')) {
          await fetchGate;
          return { status: 200, bytes: archive };
        }
        const body = {
          task_id: task,
          status: 'completed',
          files: [
            {
              file_id: file,
              file_name: name + '.pdf',
              status: 'completed',
              parse: { tier: 'standard', parser_version: MINERU_LOCAL_VERSION },
              result_url: endpoint + '/v1/files/' + file + '/content',
            },
          ],
        };
        return {
          status: request.method === 'POST' ? 202 : 200,
          bytes: Buffer.from(JSON.stringify(body)),
        };
      },
    },
  };
  return { job, context, indexWork };
}

describe.skipIf(process.platform !== 'win32')(
  'actual parse-to-index phase handoff with controlled native owners',
  () => {
    it('permits owner reads across guarded physical handoff', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const guard = createMineruNativeQuiescence(new Map([['project-a', native]]));
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        input = await parseInput(options, 'state-handoff', native, runtime);
      const proofEntered = deferred<void>(),
        proofContinue = deferred<void>(),
        list = native.store.listAll.getMockImplementation()!;
      native.store.listAll.mockImplementationOnce(async () => {
        proofEntered.resolve();
        await proofContinue.promise;
        return list();
      });
      const indexEntered = deferred<void>(),
        indexContinue = deferred<void>(),
        originalIndex = input.context.indexArtifact;
      input.context.indexArtifact = async (...args) => {
        indexEntered.resolve();
        await indexContinue.promise;
        await originalIndex(...args);
      };
      const parsing = executeDocumentParseJob(input.job, input.context);
      try {
        await proofEntered.promise;
        // getDocumentParseState runs this capability/owner qualification before
        // reading its native jobs. Physical handoff must not invalidate that read.
        const captured = captureDocumentParserRuntime('basic');
        expect(captured).toBe(runtime.owner);
        expect(documentParserLocalCapability('basic')).toEqual({
          available: true,
          recommendOnline: false,
        });
        expect(() => captured.assertCurrent()).not.toThrow();
        expect(() => runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined)).toThrow(
          'mineru-parser-phase-handoff',
        );
        const leaseCurrent = control.admit.mock.calls[0][1] as () => void;
        expect(leaseCurrent).toThrow('mineru-parser-phase-handoff'); // Main HTTP keeps its physical lease fence.
        expect(fake.stop).not.toHaveBeenCalled();

        proofContinue.resolve();
        await indexEntered.promise;
        expect(() => captured.assertCurrent()).not.toThrow();
        expect(captureDocumentParserRuntime('basic')).toBe(captured);
        expect(() => runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined)).toThrow(
          'mineru-parser-index-in-progress',
        );
        expect(fake.stop).toHaveBeenCalledOnce();
        expect(fake.join).toHaveBeenCalledOnce();
        expect(fake.close).toHaveBeenCalledOnce();
        expect(leaseCurrent).toThrow('mineru-lease-not-current');
        expect(control.create).toHaveBeenCalledOnce();
        expect((await native.store.read(input.job.jobId))?.stages.persist).toBe('done');

        indexContinue.resolve();
        expect((await parsing).status).toBe('completed');
        vi.mocked(options.assertCurrent).mockImplementation(() => {
          throw new Error('controlled-runtime-owner-stale');
        });
        expect(() => captured.assertCurrent()).toThrow('controlled-runtime-owner-stale');
        expect(() => captureDocumentParserRuntime('basic')).toThrow(
          'controlled-runtime-owner-stale',
        );
        expect(() => runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined)).toThrow(
          'controlled-runtime-owner-stale',
        );
        vi.mocked(options.assertCurrent).mockReset();
        runtime.seal();
        expect(() => captured.assertCurrent()).toThrow('mineru-provider-sealed');
        expect(() => documentParserLocalCapability('basic')).toThrow('mineru-provider-sealed');
        await runtime.close();
        expect(() => captured.assertCurrent()).toThrow('mineru-provider-sealed');
      } finally {
        proofContinue.resolve();
        indexContinue.resolve();
        await Promise.allSettled([parsing]);
        vi.mocked(options.assertCurrent).mockReset();
        await runtime.close();
      }
    });

    it('fences parser readmission until the actual index consumer finishes requesting the shared load lane', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const guard = createMineruNativeQuiescence(new Map([['project-a', native]]));
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        input = await parseInput(options, 'index-fence', native, runtime);
      const entered = deferred<void>(),
        pending = deferred<void>(),
        originalIndex = input.context.indexArtifact;
      input.context.indexArtifact = async (...args) => {
        entered.resolve();
        await pending.promise;
        await originalIndex(...args);
      };
      const parsing = executeDocumentParseJob(input.job, input.context);
      await entered.promise;
      expect(fake.close).toHaveBeenCalledOnce();
      expect(() => runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined)).toThrow(
        'mineru-parser-index-in-progress',
      );
      expect(control.create).toHaveBeenCalledOnce();
      pending.resolve();
      expect((await parsing).status).toBe('completed');
      await runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined);
      expect(control.create).toHaveBeenCalledTimes(2);
    });

    it('fences parser readmission during cached artifact indexing without recreating a physical lease for unknown native facts', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const guard = createMineruNativeQuiescence(new Map([['project-a', native]]));
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        input = await parseInput(options, 'cached-fence', native, runtime);
      const completed = await executeDocumentParseJob(input.job, input.context);
      expect(completed.status).toBe('completed');
      const unknown = structuredClone(input.job);
      unknown.jobId = 'retained-unknown';
      unknown.effect = 'create-unknown';
      unknown.status = 'unknown';
      unknown.stages.execution = 'unknown';
      native.jobs.set(unknown.jobId, unknown);
      const retry = structuredClone(completed);
      retry.stages.index = 'pending';
      native.jobs.set(retry.jobId, retry);
      const entered = deferred<void>(),
        pending = deferred<void>(),
        originalIndex = input.context.indexArtifact;
      input.context.indexArtifact = async (...args) => {
        entered.resolve();
        await pending.promise;
        await originalIndex(...args);
      };
      const indexing = executeDocumentParseJob(retry, input.context);
      await entered.promise;
      expect(() => runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined)).toThrow(
        'mineru-parser-index-in-progress',
      );
      expect(fake.close).toHaveBeenCalledOnce();
      expect(control.create).toHaveBeenCalledOnce();
      pending.resolve();
      expect((await indexing).status).toBe('completed');
      expect(native.jobs.get(unknown.jobId)).toEqual(unknown);
      await options.resources.drain();
    });

    it('releases the exact parser tree and real load slot before the actual job index callback', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const guard = createMineruNativeQuiescence(new Map([['project-a', native]]));
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        input = await parseInput(options, 'one', native, runtime);
      const result = await executeDocumentParseJob(input.job, input.context);
      expect(result.status).toBe('completed');
      expect(input.context.indexArtifact).toHaveBeenCalledOnce();
      expect(fake.stop).toHaveBeenCalledOnce();
      expect(fake.join).toHaveBeenCalledOnce();
      expect(fake.close).toHaveBeenCalledOnce();
      expect(native.store.listAll).toHaveBeenCalledTimes(2);
      await options.resources.drain();
      await runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined);
      expect(control.create).toHaveBeenCalledTimes(2); // fresh managed/process generation
    });

    it('returns a retryable index reason for another active parse without waiting on accepted callbacks', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const guard = createMineruNativeQuiescence(new Map([['project-a', native]]));
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        gate = deferred<void>();
      const a = await parseInput(options, 'a', native, runtime),
        b = await parseInput(options, 'b', native, runtime, gate.promise);
      const first = executeDocumentParseJob(a.job, a.context),
        second = executeDocumentParseJob(b.job, b.context);
      await vi.waitFor(() => expect(native.jobs.get(a.job.jobId)?.stages.persist).toBe('done'));
      const retry = await first;
      expect(retry.reason).toBe('mineru-index-retry-parser-busy');
      expect(fake.stop).not.toHaveBeenCalled();
      expect(a.context.indexArtifact).not.toHaveBeenCalled();
      gate.resolve();
      const result = await second;
      expect(result.status).toBe('completed');
      const retried = await executeDocumentParseJob(retry, a.context);
      expect(retried.status).toBe('completed');
      expect(fake.close).toHaveBeenCalledOnce();
      expect(a.context.indexArtifact).toHaveBeenCalledOnce();
      expect(b.context.indexArtifact).toHaveBeenCalledOnce();
    });

    it('keeps unknown native metadata without retaining an already released physical slot', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const guard = createMineruNativeQuiescence(new Map([['project-a', native]]));
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        input = await parseInput(options, 'one', native, runtime);
      const completed = await executeDocumentParseJob(input.job, input.context);
      expect(completed.status).toBe('completed');
      const unknown = structuredClone(input.job);
      unknown.jobId = 'retained-unknown';
      unknown.effect = 'create-unknown';
      unknown.status = 'unknown';
      unknown.stages.execution = 'unknown';
      native.jobs.set(unknown.jobId, unknown);
      const retry = structuredClone(completed);
      retry.stages.index = 'pending';
      native.jobs.set(retry.jobId, retry);
      expect((await executeDocumentParseJob(retry, input.context)).status).toBe('completed');
      await options.resources.drain();
      expect(fake.close).toHaveBeenCalledOnce();
      expect(native.jobs.get(unknown.jobId)).toEqual(unknown); // no native close/quiescence claim
    });

    it('retains Tasks and refuses index handoff for an unknown effect in another registered native owner', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts')),
        other = nativeOwner(path.join(root, 'other'));
      const guard = createMineruNativeQuiescence(
        new Map([
          ['project-a', native],
          ['project-b', other],
        ]),
      );
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        input = await parseInput(options, 'one', native, runtime);
      const unknown = structuredClone(input.job);
      unknown.jobId = 'other-job';
      unknown.effect = 'create-unknown';
      unknown.status = 'unknown';
      unknown.stages.execution = 'unknown';
      other.jobs.set(unknown.jobId, unknown);
      const result = await executeDocumentParseJob(input.job, input.context);
      expect(result.reason).toBe('mineru-index-retry-native-unsettled');
      expect(input.context.indexArtifact).not.toHaveBeenCalled();
      expect(fake.stop).not.toHaveBeenCalled();
      expect(fake.isRunning()).toBe(true);
      expect(other.jobs.get(unknown.jobId)).toEqual(unknown);
    });

    it('refuses a terminal peer with an unretained artifact and fences real owner-set mutation during the proof', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts')),
        owners = new Map([['project-a', native]]);
      const guard = createMineruNativeQuiescence(owners);
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        input = await parseInput(options, 'one', native, runtime);
      const peer = structuredClone(input.job);
      peer.jobId = 'unretained-peer';
      peer.stages.execution = 'done';
      peer.stages.fetch = 'done';
      peer.stages.persist = 'done';
      peer.remote = {
        mode: 'local',
        baseUrl: 'http://127.0.0.1:' + options.port,
        taskId: 'peer',
        fileName: 'peer.pdf',
        resultUrl: 'http://127.0.0.1:' + options.port + '/peer',
      };
      native.jobs.set(peer.jobId, peer);
      const result = await executeDocumentParseJob(input.job, input.context);
      expect(result.reason).toBe('mineru-index-retry-native-unsettled');
      expect(fake.stop).not.toHaveBeenCalled();
      native.jobs.delete(peer.jobId);
      const pause = deferred<void>();
      const guarded = guard.withQuiescence('fixed-loopback', async () => {
        await pause.promise;
      });
      await vi.waitFor(() => expect(() => guard.assertOpen()).toThrow('native-handoff'));
      owners.set('replacement', native);
      pause.resolve();
      await expect(guarded).rejects.toThrow('owner-set-changed');
    });
  },
);

describe.skipIf(process.platform !== 'win32')(
  'D4 native ownership and mode-independent physical index admission',
  () => {
    it('hands a stopped-waiting local residence to an online parser index without requiring its uncalibrated local tier', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const guard = createMineruNativeQuiescence(new Map([['project-a', native]]));
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        waiting = deferred<void>(),
        entered = deferred<void>(),
        abort = new AbortController();
      const local = runtime.owner.withEndpoint(
        { tier: 'basic', signal: abort.signal },
        async () => {
          entered.resolve();
          await waiting.promise;
        },
      );
      await entered.promise;
      abort.abort(new Error('stop-waiting'));
      await expect(local).rejects.toThrow('stop-waiting');
      waiting.resolve();
      const input = await parseInput(
        options,
        'online',
        native,
        undefined,
        undefined,
        'online',
        runtime.owner.beforeIndex,
      );
      expect(options.manifest.calibratedTiers).not.toContain(input.job.original.config.local.tier);
      expect((await executeDocumentParseJob(input.job, input.context)).status).toBe('completed');
      expect(input.context.indexArtifact).toHaveBeenCalledOnce();
      expect(fake.close).toHaveBeenCalledOnce();
      expect(control.create).toHaveBeenCalledOnce();
    });

    it('hands a cached online retry through the actual live local owner and holds the index fence to settlement', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const guard = createMineruNativeQuiescence(new Map([['project-a', native]]));
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        input = await parseInput(
          options,
          'online-cache',
          native,
          undefined,
          undefined,
          'online',
          runtime.owner.beforeIndex,
        );
      const completed = await executeDocumentParseJob(input.job, input.context);
      expect(completed.status).toBe('completed');
      await runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined);
      const retry = structuredClone(completed);
      retry.stages.index = 'pending';
      native.jobs.set(retry.jobId, retry);
      const entered = deferred<void>(),
        finish = deferred<void>(),
        index = input.indexWork.getMockImplementation()!;
      input.indexWork.mockImplementationOnce(async () => {
        entered.resolve();
        await finish.promise;
        await index();
      });
      input.context.protocol!.transport = vi.fn(async () => {
        throw new Error('cached retry must not dispatch');
      });
      const indexing = executeDocumentParseJob(retry, input.context);
      await entered.promise;
      expect(fake.close).toHaveBeenCalledOnce();
      expect(() => runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined)).toThrow(
        'index-in-progress',
      );
      finish.resolve();
      expect((await indexing).status).toBe('completed');
      expect(input.context.protocol!.transport).not.toHaveBeenCalled();
    });

    it('keeps online-only and cached online indexing available after positive local close and identity-safe detach', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const runtime = await install(options);
      await runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined);
      const captured = runtime.owner.beforeIndex!;
      const newer = await install(fixture().options);
      await runtime.close();
      expect(captureDocumentParserRuntime('standard')).toBe(newer.owner); // old detach preserves the newer installation
      await newer.close();
      expect(documentParserLocalCapability('standard')).toMatchObject({
        available: false,
        reason: 'local-runtime-not-installed',
      });
      vi.mocked(options.assertCurrent).mockImplementation(() => {
        throw new Error('retired-main-owner');
      });
      await expect(captured(async () => 'no physical hold')).resolves.toBe('no physical hold');
      const input = await parseInput(
        options,
        'online-closed',
        native,
        undefined,
        undefined,
        'online',
        captured,
      );
      const completed = await executeDocumentParseJob(input.job, input.context);
      expect(completed.status).toBe('completed');
      const retry = structuredClone(completed);
      retry.stages.index = 'pending';
      native.jobs.set(retry.jobId, retry);
      expect((await executeDocumentParseJob(retry, input.context)).status).toBe('completed');
      expect(fake.close).toHaveBeenCalledOnce();
      expect(control.create).toHaveBeenCalledOnce();
    });

    it('permits online-only indexing without local resources and refuses a cached local owner missing its explicit handoff', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const input = await parseInput(
        options,
        'online-only',
        native,
        undefined,
        undefined,
        'online',
      );
      expect(documentParserLocalCapability('standard')).toMatchObject({
        available: false,
        reason: 'local-runtime-not-installed',
      });
      expect((await executeDocumentParseJob(input.job, input.context)).status).toBe('completed');
      expect(control.create).not.toHaveBeenCalled();
      const runtime = await install(options),
        local = await parseInput(options, 'local-qualified', native, runtime);
      const completed = await executeDocumentParseJob(local.job, local.context);
      expect(completed.status).toBe('completed');
      // Keep the actual provider's manifest/currentness/endpoint; omit only the
      // optional port, so the cached-local executor tests its real missing-port branch.
      const withoutHandoff = { ...runtime.owner };
      delete withoutHandoff.beforeIndex;
      detachBindings.push(await configureDocumentParserRuntime(withoutHandoff));
      const captured = captureDocumentParserRuntime('standard');
      expect(captured.beforeIndex).toBeUndefined();
      const retry = structuredClone(completed);
      retry.stages.index = 'pending';
      native.jobs.set(retry.jobId, retry);
      vi.mocked(local.context.indexArtifact).mockClear();
      local.indexWork.mockClear();
      const rejected = await executeDocumentParseJob(retry, {
        ...local.context,
        localRuntime: captured,
      });
      expect(rejected.reason).toBe('mineru-native-index-handoff-unavailable');
      expect(rejected.stages).toMatchObject({
        execution: 'done',
        fetch: 'done',
        persist: 'done',
        import: 'done',
        index: 'failed',
      });
      expect(local.context.indexArtifact).not.toHaveBeenCalled();
      expect(local.indexWork).not.toHaveBeenCalled();
      expect(control.create).toHaveBeenCalledOnce();
    });

    it('does not swallow a sealed local owner with unconfirmed cleanup during online index admission', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts')),
        runtime = await install(options);
      await runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined);
      fake.join.mockResolvedValue({ empty: false });
      await expect(runtime.close()).rejects.toThrow('tree-not-empty');
      const input = await parseInput(
        options,
        'online-unconfirmed',
        native,
        undefined,
        undefined,
        'online',
        runtime.owner.beforeIndex,
      );
      const rejected = await executeDocumentParseJob(input.job, input.context);
      expect(rejected.reason).toBe('mineru-provider-sealed');
      expect(input.context.indexArtifact).toHaveBeenCalledOnce();
      expect(input.indexWork).not.toHaveBeenCalled();
      expect(fake.close).not.toHaveBeenCalled();
      fake.join.mockResolvedValue({ empty: true });
      await runtime.close();
      expect((await executeDocumentParseJob(rejected, input.context)).status).toBe('completed');
    });

    it('allows a stale never-dispatched peer after unknown-effect guards and preserves both classifications', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      const guard = createMineruNativeQuiescence(new Map([['project-a', native]]));
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        input = await parseInput(options, 'stale-peer', native, runtime);
      const stale = structuredClone(input.job);
      stale.jobId = 'stale-never-dispatched';
      stale.status = 'stale';
      native.jobs.set(stale.jobId, stale);
      expect((await executeDocumentParseJob(input.job, input.context)).status).toBe('completed');
      expect(native.jobs.get(stale.jobId)).toEqual(stale);
      await runtime.owner.withEndpoint({ tier: 'basic' }, async () => undefined);
      const uncertain = structuredClone(stale);
      uncertain.jobId = 'stale-unknown';
      uncertain.effect = 'create-unknown';
      native.jobs.set(uncertain.jobId, uncertain);
      await expect(runtime.owner.beforeIndex!(async () => undefined)).rejects.toThrow(
        'native-unsettled',
      );
      expect(native.jobs.get(uncertain.jobId)).toEqual(uncertain);
      expect(fake.stop).toHaveBeenCalledOnce();
    });

    it('fences native registration removal during a transient proof and refuses destructive retirement with revoked owner facts', async () => {
      const service = await import('../../main/research/documentParseService');
      const { root } = fixture(),
        a = nativeOwner(path.join(root, 'a')),
        b = nativeOwner(path.join(root, 'b'));
      const register = (native: ReturnType<typeof nativeOwner>, projectPath: string) => {
        control.store = native.store;
        return service.registerDocumentParseNativeOwner({
          runtime: {} as never,
          namespace: {
            kind: 'project',
            projectPath,
            workId: 'controlled-work',
            registryId: 'controlled-registry',
          },
          artifactRoot: native.artifactRoot,
          assertCurrent: native.assertCurrent,
        });
      };
      const removeA = register(a, path.join(root, 'project-a')),
        removeB = register(b, path.join(root, 'project-b'));
      detachBindings.push(removeA, removeB);
      const pending = deferred<DocumentParseJob[]>();
      a.store.listAll.mockImplementationOnce(() => pending.promise);
      const retire = vi.fn(async () => undefined),
        proof = service.withDocumentParseLocalQuiescence('fixed-loopback', retire);
      expect(() => removeB()).toThrow('native-handoff');
      expect(() => removeB()).toThrow('native-handoff');
      expect(() => register(b, path.join(root, 'project-b'))).toThrow('native-handoff');
      b.assertCurrent.mockImplementationOnce(() => {
        throw new Error('controlled-owner-revoked');
      });
      pending.resolve([]);
      await expect(proof).rejects.toThrow('controlled-owner-revoked');
      expect(retire).not.toHaveBeenCalled();
      expect(() => removeB()).not.toThrow();
      expect(() => removeB()).not.toThrow();
      detachBindings.push(register(b, path.join(root, 'project-b')));
      await expect(
        service.withDocumentParseLocalQuiescence('fixed-loopback', retire),
      ).resolves.toBeUndefined();
      expect(retire).toHaveBeenCalledOnce();
    });

    it('bounds a nonacknowledging handoff and explicit close while retaining actual retirement and load until late settlement', async () => {
      const { options, root } = fixture(),
        native = nativeOwner(path.join(root, 'artifacts'));
      options.closeTimeoutMs = 25;
      const guard = createMineruNativeQuiescence(new Map([['project-a', native]]));
      options.quiesceForIndex = guard.withQuiescence;
      const runtime = await install(options),
        input = await parseInput(options, 'late-stop', native, runtime),
        stop = deferred<void>();
      fake.stop.mockImplementation(() => stop.promise);
      const rejected = await executeDocumentParseJob(input.job, input.context);
      // The job's closed public index-reason boundary intentionally uses its safe
      // fallback; the actual physical close below still proves the precise timeout.
      expect(rejected).toMatchObject({
        status: 'failed',
        reason: 'mineru-index-incomplete',
        coverage: 'complete',
        stages: { index: 'failed' },
      });
      expect(input.context.indexArtifact).not.toHaveBeenCalled();
      let admitted = false;
      const next = options.resources.runPhysical(
        { requestId: 'late-index-load', resource: 'load', priority: 'foreground' },
        () => {
          admitted = true;
        },
      );
      await expect(runtime.close()).rejects.toThrow('cleanup-timeout');
      expect(admitted).toBe(false);
      expect(fake.join).not.toHaveBeenCalled();
      expect(fake.stop).toHaveBeenCalledOnce();
      stop.resolve();
      await next;
      await runtime.close();
      expect(admitted).toBe(true);
      expect(fake.join).toHaveBeenCalledOnce();
      expect(fake.close).toHaveBeenCalledOnce();
    });

    it('aborts silent pre-ready setup without awaiting readiness and retains load until its exact helper cleanup settles', async () => {
      const ready = deferred<void>(),
        stopped = deferred<void>();
      fake = processFixture(ready.promise);
      fake.stop.mockImplementation(() => stopped.promise);
      const { options, writable } = fixture();
      options.closeTimeoutMs = 25;
      const runtime = await install(options),
        abort = new AbortController(),
        allocation = runtime.ports.acquire('standard', abort.signal);
      await vi.waitFor(() => expect(control.create).toHaveBeenCalledOnce());
      abort.abort(new Error('pre-ready-cancel'));
      await expect(allocation).rejects.toThrow('pre-ready-cancel');
      await vi.waitFor(() => expect(fake.stop).toHaveBeenCalledOnce());
      let admitted = false;
      const next = options.resources.runPhysical(
        { requestId: 'after-silent-helper', resource: 'load', priority: 'foreground' },
        () => {
          admitted = true;
        },
      );
      await expect(runtime.close()).rejects.toThrow('cleanup-timeout');
      expect(admitted).toBe(false);
      expect(fake.join).not.toHaveBeenCalled();
      ready.reject(new Error('late-ready-failure'));
      stopped.resolve();
      await next;
      await runtime.close();
      expect(fake.start).not.toHaveBeenCalled();
      expect(fake.close).toHaveBeenCalledOnce();
      expect(readdirSync(writable)).toEqual([]);
    });
  },
);

describe.skipIf(process.platform !== 'win32')(
  'physical MinerU lease provider with controlled process port',
  () => {
    it('admits the actual lease and revokes before stop settles', async () => {
      const { options } = fixture(),
        runtime = await install(options);
      expect(control.admit).not.toHaveBeenCalled();
      const lease = await runtime.ports.acquire('standard', new AbortController().signal);
      expect(control.admit).toHaveBeenCalledWith(lease.endpoint, lease.assertCurrent);
      const stopped = deferred<void>();
      fake.stop.mockImplementation(() => stopped.promise);
      const stopping = lease.stop('owner-close', 2000);
      try {
        expect(control.revoke).toHaveBeenCalled();
        expect(() => lease.assertCurrent()).toThrow('not-current');
      } finally {
        stopped.resolve();
        await stopping;
      }
      expect((await lease.join(2000)).empty).toBe(true);
      await lease.release();
      await lease.release();
      await runtime.close();
      await runtime.close();
      expect(fake.close).toHaveBeenCalledOnce();
    });

    it('revokes on abort and closes once', async () => {
      const { options } = fixture(),
        runtime = await install(options),
        abort = new AbortController();
      await runtime.ports.acquire('standard', abort.signal);
      abort.abort(new Error('controlled-owner-close'));
      expect(control.revoke).toHaveBeenCalled();
      await runtime.close();
      await runtime.close();
      expect(fake.close).toHaveBeenCalledOnce();
    });

    it.each(['stop', 'close'] as const)(
      '%s joins actual pre-start validation before freeing the physical load reservation',
      async (action) => {
        const { options, writable } = fixture(),
          runtime = await install(options);
        const lease = await runtime.ports.acquire('standard', new AbortController().signal);
        const entered = deferred<void>(),
          read = deferred<void>(),
          inputAbort = new AbortController();
        control.inspection = {
          file: path.join(options.manifest.privateRoot, 'python.exe'),
          entered: () => entered.resolve(),
          wait: read.promise,
        };
        const input: Parameters<typeof lease.start>[0] = {
          executable: path.join(options.manifest.privateRoot, 'mineru-api.exe'),
          args: [
            '--host',
            '127.0.0.1',
            '--port',
            String(options.port),
            '--tier',
            'standard',
            '--upload-dir',
            path.join(lease.privateStateRoot, 'uploads'),
          ],
          cwd: options.manifest.privateRoot,
          environment: lease.environment,
          windowsHide: true,
          shell: false,
          stdio: 'ignore',
          offline: true,
          signal: inputAbort.signal,
        };
        const starting = lease.start(input),
          rejected = expect(starting).rejects.toThrow(/stopped|sealed/);
        let admitted = false,
          retired = false;
        let retirement: Promise<void> | undefined, next: Promise<unknown> | undefined;
        try {
          await entered.promise;
          await expect(lease.start({ ...input, args: [] })).rejects.toThrow('already-started');
          retirement = (action === 'stop' ? lease.stop('owner-close', 2000) : runtime.close()).then(
            () => {
              retired = true;
            },
          );
          next = options.resources.runPhysical(
            {
              requestId: 'after-start-validation-' + action,
              resource: 'load',
              priority: 'foreground',
            },
            () => {
              admitted = true;
            },
          );
          await vi.waitFor(() => expect(fake.stop).toHaveBeenCalled());
          expect(inputAbort.signal.aborted).toBe(false);
          expect(retired).toBe(false);
          expect(admitted).toBe(false);
          expect(existsSync(lease.privateStateRoot)).toBe(true);
          expect(fake.start).not.toHaveBeenCalled();
          expect(fake.close).not.toHaveBeenCalled();
          read.resolve();
          await rejected;
          await retirement;
          if (action === 'stop') {
            expect(admitted).toBe(false);
            expect((await lease.join(2000)).empty).toBe(true);
            await lease.release();
          }
          await next;
          await options.resources.drain();
          expect(admitted).toBe(true);
          expect(fake.start).not.toHaveBeenCalled();
          expect(fake.close).toHaveBeenCalledOnce();
          expect(readdirSync(writable)).toEqual([]);
        } finally {
          read.resolve();
          await Promise.allSettled([starting]);
          await runtime.close();
          await retirement;
          await next;
        }
      },
    );

    it('uses the injected finite load lane until positive tree join helper exit and state release', async () => {
      const { options, writable } = fixture(),
        runtime = await install(options);
      const lease = await runtime.ports.acquire('standard', new AbortController().signal);
      let admitted = false;
      const next = options.resources.runPhysical(
        { requestId: 'next-load', resource: 'load', priority: 'foreground' },
        () => {
          admitted = true;
        },
      );
      expect(admitted).toBe(false);
      await expect(lease.release()).rejects.toThrow('before-tree-empty');
      await lease.stop('owner-close', 2000);
      expect((await lease.join(2000)).empty).toBe(true);
      const closed = deferred<void>();
      fake.close.mockImplementation(() => closed.promise);
      const release = lease.release();
      await vi.waitFor(() => expect(fake.close).toHaveBeenCalledOnce());
      expect(admitted).toBe(false);
      expect(existsSync(lease.privateStateRoot)).toBe(true);
      closed.resolve();
      await release;
      await next;
      await options.resources.drain();
      expect(admitted).toBe(true);
      expect(readdirSync(writable)).toEqual([]);
    });

    it('pins executable loopback ceiling and offline isolated child environment and preserves one Tasks server', async () => {
      const { options } = fixture(),
        runtime = await install(options);
      const endpoints: string[] = [];
      for (const tier of ['basic', 'standard', 'basic'] as const) {
        await runtime.owner.withEndpoint({ tier }, async (endpoint) => {
          endpoints.push(endpoint);
        });
      }
      expect(endpoints).toEqual(Array(3).fill('http://127.0.0.1:49761'));
      expect(fake.start).toHaveBeenCalledOnce();
      expect(fake.stop).not.toHaveBeenCalled();
      const input = control.create.mock.calls[0][0];
      expect(input.python).toBe(path.join(options.manifest.privateRoot, 'python.exe'));
      const launch = (fake.start.mock.calls[0] as unknown as [Record<string, any>])[0];
      expect(launch.executable).toBe(path.join(options.manifest.privateRoot, 'mineru-api.exe'));
      expect(launch.args).toEqual([
        '--host',
        '127.0.0.1',
        '--port',
        '49761',
        '--tier',
        'standard',
        '--upload-dir',
        path.join(input.cwd, 'uploads'),
      ]);
      expect(launch.environment).toMatchObject({
        MINERU_MODEL_SOURCE: 'local',
        MINERU_TELEMETRY_DISABLED: '1',
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
        HF_DATASETS_OFFLINE: '1',
        HF_HUB_DISABLE_TELEMETRY: '1',
        PIP_NO_INDEX: '1',
      });
      for (const key of [
        'HOME',
        'USERPROFILE',
        'TEMP',
        'TMP',
        'APPDATA',
        'LOCALAPPDATA',
        'TORCH_HOME',
        'HF_HOME',
        'MINERU_HOME',
      ]) {
        expect(launch.environment[key].startsWith(options.writableRoot + path.sep)).toBe(true);
      }
      const config = JSON.parse(readFileSync(launch.environment.MINERU_CONFIG, 'utf8'));
      expect(config.model).toEqual({
        source: 'local',
        base_dir: path.join(input.cwd, 'models'),
        small_backend: 'onnx',
        vlm: { engine: 'llama-cpp' },
      });
      expect(config.llm_aided.features).toEqual({
        title_leveling: false,
        cross_page_table_cell_merge: false,
      });
      expect(launch.environment).not.toHaveProperty('HTTP_PROXY');
    });

    it('cancels an unreturned acquisition without freeing physical capacity before setup and empty proof', async () => {
      const ready = deferred<void>(),
        empty = deferred<{ empty: boolean }>();
      fake = processFixture(ready.promise);
      fake.join.mockImplementation(() => empty.promise);
      const { options, writable } = fixture(),
        runtime = await install(options),
        abort = new AbortController();
      const allocation = runtime.ports.acquire('standard', abort.signal);
      await vi.waitFor(() => expect(control.create).toHaveBeenCalledOnce());
      abort.abort(new Error('cancel-acquire'));
      await expect(allocation).rejects.toThrow('cancel-acquire');
      let admitted = false;
      const next = options.resources.runPhysical(
        { requestId: 'after-abort', resource: 'load', priority: 'foreground' },
        () => {
          admitted = true;
        },
      );
      expect(admitted).toBe(false);
      expect(fake.close).not.toHaveBeenCalled();
      ready.resolve();
      await vi.waitFor(() => expect(fake.join).toHaveBeenCalled());
      expect(admitted).toBe(false);
      empty.resolve({ empty: true });
      await next;
      await options.resources.drain();
      expect(readdirSync(writable)).toEqual([]);
      expect(fake.start).not.toHaveBeenCalled();
    });

    it('cancels a queued acquisition and seals pending launch while another existing load retains its slot', async () => {
      const { options } = fixture(),
        runtime = await install(options),
        held = deferred<void>();
      const first = options.resources.runPhysical(
        { requestId: 'existing-load', resource: 'load', priority: 'foreground' },
        () => held.promise,
      );
      const abort = new AbortController(),
        allocation = runtime.ports.acquire('standard', abort.signal);
      abort.abort(new Error('queued-cancel'));
      await expect(allocation).rejects.toThrow('queued-cancel');
      await runtime.close();
      expect(control.create).not.toHaveBeenCalled();
      held.resolve();
      await first;
      await options.resources.drain();
    });

    it('separates first caller cancellation from shared startup and single-flights concurrent close', async () => {
      const ready = deferred<void>();
      fake = processFixture(ready.promise);
      const { options } = fixture(),
        runtime = await install(options),
        abort = new AbortController(),
        callback = vi.fn();
      const first = runtime.owner.withEndpoint({ tier: 'basic', signal: abort.signal }, callback);
      await vi.waitFor(() => expect(control.create).toHaveBeenCalledOnce());
      const second = runtime.owner.withEndpoint({ tier: 'standard' }, async () => 'second');
      abort.abort(new Error('only-first-wait'));
      await expect(first).rejects.toThrow('only-first-wait');
      ready.resolve();
      await expect(second).resolves.toBe('second');
      expect(callback).not.toHaveBeenCalled();
      expect(fake.stop).not.toHaveBeenCalled();
      const a = runtime.close(),
        b = runtime.close();
      expect(a).toBe(b);
      await a;
      expect(fake.stop).toHaveBeenCalledOnce();
      expect(fake.join).toHaveBeenCalledOnce();
      expect(fake.close).toHaveBeenCalledOnce();
    });

    it('retains unconfirmed tree capacity for explicit close retry and rejects revoked owner authority', async () => {
      const { options } = fixture(),
        runtime = await install(options);
      const lease = await runtime.ports.acquire('standard', new AbortController().signal);
      fake.join.mockResolvedValue({ empty: false });
      await lease.stop('startup-failed', 2000);
      expect((await lease.join(2000)).empty).toBe(false);
      await expect(lease.release()).rejects.toThrow('before-tree-empty');
      await expect(runtime.close()).rejects.toThrow('tree-not-empty');
      expect(fake.close).not.toHaveBeenCalled();
      let admitted = false;
      const next = options.resources.runPhysical(
        { requestId: 'retained-load', resource: 'load', priority: 'foreground' },
        () => {
          admitted = true;
        },
      );
      expect(admitted).toBe(false);
      fake.join.mockResolvedValue({ empty: true });
      await runtime.close();
      await next;
      expect(admitted).toBe(true);
      const revoked = fixture();
      revoked.options.assertCurrent = () => {
        throw new Error('owner-fence-revoked');
      };
      await expect(install(revoked.options)).rejects.toThrow('owner-fence-revoked');
    });

    it('joins concurrent close during unreturned setup and never starts after its synchronous seal', async () => {
      const ready = deferred<void>();
      fake = processFixture(ready.promise);
      const { options, writable } = fixture(),
        runtime = await install(options);
      const allocation = runtime.ports.acquire('standard', new AbortController().signal);
      const rejected = expect(allocation).rejects.toThrow('sealed');
      await vi.waitFor(() => expect(control.create).toHaveBeenCalledOnce());
      const a = runtime.close(),
        b = runtime.close();
      expect(a).toBe(b);
      expect(fake.stop).not.toHaveBeenCalled();
      ready.resolve();
      await rejected;
      await a;
      await options.resources.drain();
      expect(fake.start).not.toHaveBeenCalled();
      expect(fake.close).toHaveBeenCalledOnce();
      expect(readdirSync(writable)).toEqual([]);
    });

    it('refuses close while an accepted callback is physically active even after its caller stops waiting', async () => {
      const { options } = fixture(),
        runtime = await install(options),
        work = deferred<void>(),
        abort = new AbortController();
      const entered = vi.fn();
      const waiting = runtime.owner.withEndpoint(
        { tier: 'basic', signal: abort.signal },
        async () => {
          entered();
          await work.promise;
        },
      );
      await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
      abort.abort(new Error('waiter-gone'));
      await expect(waiting).rejects.toThrow('waiter-gone');
      await expect(runtime.close()).rejects.toThrow('active-intake');
      expect(fake.stop).not.toHaveBeenCalled();
      work.resolve();
      // The accepted managed callback's finally decrements active before retry.
      await vi.waitFor(async () => {
        await runtime.close();
      });
      expect(fake.close).toHaveBeenCalledOnce();
    });

    it('refuses missing calibration resources and unpinned launches without creating a process', async () => {
      const { options } = fixture();
      await expect(
        install({ ...options, manifest: { ...options.manifest, calibratedTiers: [] } }),
      ).rejects.toThrow('calibration-required');
      const resource = options.manifest.resources[0];
      writeFileSync(path.join(options.manifest.privateRoot, resource.relativePath), 'corrupt');
      await expect(install(options)).rejects.toThrow('resource-unverified');
      expect(control.create).not.toHaveBeenCalled();
      const valid = fixture(),
        runtime = await install(valid.options);
      await expect(runtime.ports.acquire('basic', new AbortController().signal)).rejects.toThrow(
        'calibrated-ceiling',
      );
      const lease = await runtime.ports.acquire('standard', new AbortController().signal);
      await expect(
        lease.start({
          executable: 'mineru-api.exe',
          args: [],
          cwd: valid.options.manifest.privateRoot,
          environment: lease.environment,
          windowsHide: true,
          shell: false,
          stdio: 'ignore',
          offline: true,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow('pinned-launch-mismatch');
      expect(fake.start).not.toHaveBeenCalled();
    });

    it('prepares once on the same held handle and publishes no capability before actual validation settles', async () => {
      const { options } = fixture(),
        runtime = hold(options),
        entered = deferred<void>(),
        read = deferred<void>();
      control.inspection = {
        file: path.join(options.manifest.privateRoot, 'python.exe'),
        entered: () => entered.resolve(),
        wait: read.promise,
      };
      const preparation = runtime.prepare();
      try {
        expect(runtime.prepare()).toBe(preparation);
        await entered.promise;
        expect(documentParserLocalCapability('basic').available).toBe(false);
        expect(control.create).not.toHaveBeenCalled();
        read.resolve();
        await preparation;
        expect(captureDocumentParserRuntime('basic')).toBe(runtime.owner);
        expect(control.create).not.toHaveBeenCalled();
      } finally {
        read.resolve();
        await Promise.allSettled([preparation]);
      }
    });

    it('PDFPREP03 seal observes the held preparation read before close and never publishes', async () => {
      const warn = vi.spyOn(getLogger(), 'warn');
      const { options } = fixture(),
        runtime = hold(options),
        entered = deferred<void>(),
        read = deferred<void>();
      control.inspection = {
        file: path.join(options.manifest.privateRoot, 'python.exe'),
        entered: () => entered.resolve(),
        wait: read.promise,
      };
      const preparation = runtime.prepare(),
        rejected = expect(preparation).rejects.toThrow('sealed');
      let closed = false;
      try {
        await entered.promise;
        runtime.seal();
        const records = () =>
          (warn.mock.calls as unknown as readonly (readonly unknown[])[])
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
        const aborted = records().find((record) => record.state === 'aborted');
        expect(aborted).toMatchObject({
          phase: 'initial-snapshot',
          relativePath: 'python.exe',
          completedBeforeEntry: 0,
          entryTotal: 4,
          aborted: true,
        });
        const close = runtime.close().then(() => {
          closed = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(closed).toBe(false);
        expect(control.create).not.toHaveBeenCalled();
        expect(records().filter((record) => record.state === 'caught')).toHaveLength(0);
        read.resolve();
        await rejected;
        await close;
        const failure: unknown = await preparation.catch((error: unknown) => error);
        expect(aborted!.err).toBe(failure);
        expect(records().find((record) => record.state === 'caught')!.err).toBe(failure);
        expect(records().filter((record) => record.state === 'aborted')).toHaveLength(1);
        expect(closed).toBe(true);
        expect(documentParserLocalCapability('basic').available).toBe(false);
        const replacement = await install(fixture().options);
        expect(captureDocumentParserRuntime('basic')).toBe(replacement.owner);
      } finally {
        read.resolve();
        await Promise.allSettled([preparation]);
        warn.mockRestore();
      }
    });

    it('PDFPREP04 retains the original real filesystem error and no native owner', async () => {
      const { options } = fixture(),
        runtime = hold(options);
      const warn = vi.spyOn(getLogger(), 'warn');
      try {
        // Remove only this disposable fixture after construction, before its real lstat.
        rmSync(options.manifest.privateRoot, { recursive: true, force: true });
        const preparation = runtime.prepare();
        await expect(preparation).rejects.toMatchObject({ code: 'ENOENT' });
        const failure: unknown = await preparation.catch((error: unknown) => error);
        const records = (warn.mock.calls as unknown as readonly (readonly unknown[])[])
          .filter((call) => call[1] === 'mineru-resource-preparation')
          .map(
            (call) =>
              call[0] as { phase: string; state: string; relativePath?: string; err: unknown },
          );
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
          phase: 'initial-snapshot',
          state: 'caught',
          entryKind: 'directory',
          relativePath: '',
        });
        expect(records[0]!.err).toBe(failure);
        expect(documentParserLocalCapability('basic').available).toBe(false);
        expect(control.create).not.toHaveBeenCalled();
        expect(options.transport).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('an older preparation cannot publish over a later verified registration', async () => {
      const first = fixture(),
        older = hold(first.options),
        entered = deferred<void>(),
        read = deferred<void>();
      control.inspection = {
        file: path.join(first.options.manifest.privateRoot, 'python.exe'),
        entered: () => entered.resolve(),
        wait: read.promise,
      };
      const preparation = older.prepare(),
        rejected = expect(preparation).rejects.toThrow('configuration-replaced');
      try {
        await entered.promise;
        const newer = await install(fixture().options);
        read.resolve();
        await rejected;
        await older.close();
        expect(captureDocumentParserRuntime('basic')).toBe(newer.owner);
        expect(control.create).not.toHaveBeenCalled();
      } finally {
        read.resolve();
        await Promise.allSettled([preparation]);
      }
    });

    it('caller cancellation leaves the actual shared preparation and another caller lifetime intact', async () => {
      const { options } = fixture(),
        runtime = hold(options),
        entered = deferred<void>(),
        read = deferred<void>();
      control.inspection = {
        file: path.join(options.manifest.privateRoot, 'python.exe'),
        entered: () => entered.resolve(),
        wait: read.promise,
      };
      const preparation = runtime.prepare(),
        abort = new AbortController(),
        callback = vi.fn();
      try {
        await entered.promise;
        const canceled = runtime.owner.withEndpoint(
          { tier: 'basic', signal: abort.signal },
          callback,
        );
        abort.abort(new Error('caller-wait-aborted'));
        await expect(canceled).rejects.toThrow('caller-wait-aborted');
        expect(runtime.prepare()).toBe(preparation);
        expect(callback).not.toHaveBeenCalled();
        read.resolve();
        await preparation;
        await expect(
          runtime.owner.withEndpoint({ tier: 'basic' }, async () => 'current'),
        ).resolves.toBe('current');
        expect(fake.start).toHaveBeenCalledOnce();
      } finally {
        read.resolve();
        await Promise.allSettled([preparation]);
      }
    });

    it('changed source across the existing model-copy await refuses helper creation and settles the actual load callback', async () => {
      const { options, writable } = fixture(),
        runtime = await install(options);
      control.afterCopy = () =>
        writeFileSync(path.join(options.manifest.privateRoot, 'models', 'ready'), 'changed');
      await expect(runtime.ports.acquire('standard', new AbortController().signal)).rejects.toThrow(
        'resource-unverified',
      );
      await options.resources.drain();
      expect(control.create).not.toHaveBeenCalled();
      expect(readdirSync(writable)).toEqual([]);
    });

    it('sets MINERU_UPDATE_CHECK_DISABLED=1 and stops idle worker after idleStopMs', async () => {
      const { options } = fixture();
      options.idleStopMs = 40;
      const runtime = await install(options);
      await runtime.owner.withEndpoint({ tier: 'basic' }, async () => 'ok');
      expect(control.create).toHaveBeenCalledTimes(1);
      const spawnEnv = control.create.mock.calls[0]?.[0]?.environment as
        | Record<string, string>
        | undefined;
      expect(spawnEnv?.MINERU_UPDATE_CHECK_DISABLED).toBe('1');
      expect(spawnEnv?.HF_HUB_OFFLINE).toBe('1');
      expect(fake.stop).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(fake.stop).toHaveBeenCalledTimes(1);
    });
  },
);
