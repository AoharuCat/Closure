import { createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DECISION_ROUTING_CONFIG, type ModelConfig } from '@closure/shared-contracts';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { H2O_CATALOG_PRESET } from '@closure/shell-core/model/localLlama/h2oCatalogPreset';
import {
  H2oResourceService,
  type H2oOwnerHandle,
} from '@closure/pi-runtime-host/model/localLlama/h2oResourceService';
import type { LocalLlamaCatalog } from '@closure/shell-core/model/localLlama/catalog';
import { admitLocalLlamaResources } from '@closure/pi-runtime-host/model/localLlama/resources';
import {
  LocalLlamaOwner,
  type LocalLlamaDecisionBinding,
  type LocalLlamaRegistration,
} from '@closure/pi-runtime-host/model/localLlama/owner';
import {
  reclaimStaleLocalLlamaLease,
  resolveLocalLlamaLeasePath,
  sweepLocalLlamaDebris,
  writeLocalLlamaLease,
} from '@closure/pi-runtime-host/model/localLlama/runtimeLease';
import { createDarwinPlatformAdapter } from '@closure/shell-core/platform/adapter/darwin';
import { isPidAlive } from '@closure/shell-core/platform/adapter/sharedProcess';
import { attachWindowsProcessGuardian as attachWindowsJobGuardian } from '@closure/shell-core/platform/adapter/win32/processJob';
import {
  createOptionalDecisionRunner,
  setOptionalDecisionLocalRuntimeResolver,
} from '@closure/pi-runtime-host/model/optionalDecisionRunner';
import { ArtifactStore } from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import {
  closeVectorIntegration,
  embedVectorDocument,
  installVectorIntegration,
  retireVectorIntegration,
  setVectorIntegrationColdStartHook,
  type VectorIntegrationOwner,
} from '../main/db/vectorIntegration';
import { createRecipe, describeEmbeddingRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';

const tempRoots = new Set<string>();
const activeServices: H2oResourceService[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempRoots.add(dir);
  return dir;
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

function makeFakeRegistration(
  port = H2O_CATALOG_PRESET.defaultPort,
  epoch = 1,
): LocalLlamaRegistration {
  const endpoint = `http://127.0.0.1:${port}/v1/systemone`;
  return {
    endpoint,
    modelRevision: 'main',
    resourceIdentity: `local-llama:${H2O_CATALOG_PRESET.modelId}`,
    epoch,
    llama: {
      modelId: H2O_CATALOG_PRESET.modelId,
      serverRevision: H2O_CATALOG_PRESET.llamaCompatibility.serverRevision,
      questionTypes: [...H2O_CATALOG_PRESET.llamaCompatibility.questionTypes],
      maxChoices: H2O_CATALOG_PRESET.llamaCompatibility.maxChoices,
    },
  };
}

function makeFakeDecisionBinding(port = H2O_CATALOG_PRESET.defaultPort): LocalLlamaDecisionBinding {
  const endpoint = `http://127.0.0.1:${port}/v1/systemone`;
  return {
    endpoint,
    llama: {
      modelId: H2O_CATALOG_PRESET.modelId,
      serverRevision: H2O_CATALOG_PRESET.llamaCompatibility.serverRevision,
      questionTypes: ['choice'],
      maxChoices: 2,
    },
  };
}

async function seedValidH2oWeights(modelsDir: string): Promise<string> {
  await mkdir(modelsDir, { recursive: true });
  const filePath = path.join(modelsDir, H2O_CATALOG_PRESET.ggufFilename);
  const bytes = Buffer.concat([Buffer.from('GGUF\x03\x00\x00\x00TEST-WEIGHTS'), Buffer.alloc(64)]);
  await writeFile(filePath, bytes);
  return filePath;
}

async function setBackdatedMtime(targetPath: string, msEpoch: number): Promise<void> {
  const date = new Date(msEpoch);
  await utimes(targetPath, date, date);
}

afterEach(async () => {
  setOptionalDecisionLocalRuntimeResolver(undefined);
  setVectorIntegrationColdStartHook(undefined);
  await closeVectorIntegration().catch(() => {});

  while (activeServices.length) {
    const svc = activeServices.pop()!;
    await svc.close().catch(() => {});
  }
  for (const dir of [...tempRoots]) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    tempRoots.delete(dir);
  }
});

describe('Branch 1B — Local model lifecycle, transparent cold-start, anti-orphan recovery & debris self-healing', () => {
  it('B1 startup standby: H2O with weights & engine stays in ready standby (0 processes spawned) and restores auto-bindings', async () => {
    const root = await makeTempDir('closure-1b-b1-standby-');
    const modelsDir = path.join(root, 'local-llama', 'models');
    await seedValidH2oWeights(modelsDir);

    const preset = H2O_CATALOG_PRESET;
    let persistedConfig: ModelConfig = { keys: [] };
    const acquireOwner = vi.fn(async () => {
      throw new Error('acquireOwner must NOT be called during B1 startup standby');
    });

    const service = new H2oResourceService({
      modelsDir,
      autoEnableWhenUnconfigured: true,
      probeServerAvailable: async () => false,
      acquireOwner,
      configPort: {
        readModelConfig: () => structuredClone(persistedConfig),
        writeModelConfig: (next) => {
          persistedConfig = structuredClone(next);
        },
      },
    });
    activeServices.push(service);

    // Wait briefly for constructor's non-blocking restoreAutoBindingsOnStartup() to settle
    await vi.waitFor(() => {
      expect(persistedConfig.decisionRouting?.defaultModel).toEqual({
        keyId: preset.keyId,
        modelId: preset.modelId,
      });
    });

    const status = await service.getStatus();
    expect(status.state).toBe('ready');
    expect(status.weightsPresent).toBe(true);
    expect(status.boundAsDefaultDecision).toBe(true);
    expect(status.boundAsClassifier).toBe(true);
    expect(status.boundAsEvaluator).toBe(true);
    expect(acquireOwner).not.toHaveBeenCalled();
    expect(service.getDecisionRuntime()).toBeUndefined();
    expect(service.getColdStartDecisionRuntime()).toBeDefined();
  });

  it('H2O cold-starts on demand after unload and coalesces concurrent callers into a single launch (both optionalDecisionRunner and native facade)', async () => {
    const root = await makeTempDir('closure-1b-h2o-cold-');
    const modelsDir = path.join(root, 'local-llama', 'models');
    await seedValidH2oWeights(modelsDir);

    const port = H2O_CATALOG_PRESET.defaultPort;
    const preset = H2O_CATALOG_PRESET;

    let openCount = 0;
    let closeCount = 0;
    let releaseOpen!: () => void;
    let openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });

    const acquireOwner = vi.fn(async () => {
      const reg = makeFakeRegistration(port, openCount + 1);
      const owner: H2oOwnerHandle = {
        open: vi.fn(async () => {
          openCount += 1;
          await openGate;
          return reg;
        }),
        close: vi.fn(async () => {
          closeCount += 1;
        }),
        assertSelection: vi.fn(),
        runDecision: vi.fn(async (_binding, signal, physical) =>
          physical(signal, { Authorization: 'Bearer test-key' }),
        ),
      };
      return { supplied: true as const, owner };
    });

    const service = new H2oResourceService({
      modelsDir,
      defaultPort: port,
      idleUnloadMs: 0,
      acquireOwner,
    });
    activeServices.push(service);

    // First load, then manually unload (simulating user clicking "释放显存")
    releaseOpen();
    expect((await service.load()).ok).toBe(true);
    expect(openCount).toBe(1);
    expect((await service.unload()).ok).toBe(true);
    expect(closeCount).toBe(1);
    expect((await service.getStatus()).state).toBe('ready');

    // Prepare gated second open to test concurrency deduplication across 3 simultaneous callers
    openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });

    setOptionalDecisionLocalRuntimeResolver(() => ({
      runtime: service.getTrackedDecisionRuntime(),
      registration: service.getActiveRegistration(),
      ensureLoaded: async (signal) => {
        const loaded = await service.ensureLoadedForCall(signal);
        return loaded ? { runtime: loaded.runtime, registration: loaded.registration } : undefined;
      },
    }));

    let fetchCalls = 0;
    const fetchImpl = vi.fn(async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          model: preset.modelId,
          answers: {
            q1: { type: 'choice', choice: 'A', probabilities: { A: 0.9, B: 0.1 } },
          },
          usage: { input_tokens: 10, output_tokens: 0 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const localConfig: ModelConfig = {
      keys: [
        {
          id: preset.keyId,
          name: 'H2O Local',
          protocol: 'openai-compatible',
          baseUrl: preset.defaultEndpoint,
          apiKey: '',
          decision: {
            backend: 'llama-systemone',
            endpoint: preset.defaultEndpoint,
          },
          models: [
            {
              id: preset.modelId,
              capability: 'decision',
              alias: preset.displayName,
              enabled: true,
            },
          ],
        },
      ],
      decisionRouting: {
        ...DEFAULT_DECISION_ROUTING_CONFIG,
        defaultModel: { keyId: preset.keyId, modelId: preset.modelId },
      },
    };

    const runner = createOptionalDecisionRunner({
      readModelConfig: () => localConfig,
      fetchImpl,
    });

    const sampleInput = [{ type: 'text' as const, text: 'Pick A or B.' }];
    const sampleQuestions = [
      {
        id: 'q1',
        type: 'choice' as const,
        instructions: 'Pick one',
        choices: ['A', 'B'],
      },
    ];

    const call1 = runner({
      stage: 'lintClassify',
      input: sampleInput,
      questions: sampleQuestions,
    });
    const call2 = runner({
      stage: 'retrievalTriage',
      input: sampleInput,
      questions: sampleQuestions,
    });

    const nativeRuntime = service.getColdStartDecisionRuntime();
    expect(nativeRuntime).toBeDefined();
    const call3 = nativeRuntime!.runDecision(
      makeFakeDecisionBinding(port),
      new AbortController().signal,
      async () => 'native-ok',
    );

    // Release the single gated open and verify all 3 calls succeed via exactly ONE new launch
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseOpen();

    const [r1, r2, r3] = await Promise.all([call1, call2, call3]);
    expect(r1.status).toBe('ok');
    expect(r2.status).toBe('ok');
    expect(r3).toBe('native-ok');

    // Total opens = 1 (initial) + 1 (coalesced cold-start for all 3 concurrent callers)
    expect(openCount).toBe(2);
    expect(acquireOwner).toHaveBeenCalledTimes(2);
    expect(fetchCalls).toBe(2);
  });

  it('H2O idle timeout automatically unloads back to ready standby without interrupting in-flight inference, then cold-starts cleanly on next call', async () => {
    const root = await makeTempDir('closure-1b-h2o-idle-');
    const modelsDir = path.join(root, 'local-llama', 'models');
    await seedValidH2oWeights(modelsDir);

    let openCount = 0;
    let closeCount = 0;
    const acquireOwner = vi.fn(async () => {
      const reg = makeFakeRegistration(38451, openCount + 1);
      const owner: H2oOwnerHandle = {
        open: vi.fn(async () => {
          openCount += 1;
          return reg;
        }),
        close: vi.fn(async () => {
          closeCount += 1;
        }),
        assertSelection: vi.fn(),
        runDecision: vi.fn(async (_binding, signal, physical) => physical(signal, {})),
      };
      return { supplied: true as const, owner };
    });

    const service = new H2oResourceService({
      modelsDir,
      idleUnloadMs: 120,
      acquireOwner,
    });
    activeServices.push(service);

    const ready1 = await service.ensureLoadedForCall();
    expect(ready1).toBeDefined();
    expect(openCount).toBe(1);
    expect(closeCount).toBe(0);

    // Hold an in-flight inference request longer than 2x idleUnloadMs
    let finishInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      finishInFlight = resolve;
    });
    const inFlightCall = ready1!.runtime.runDecision(
      makeFakeDecisionBinding(),
      new AbortController().signal,
      async () => {
        await inFlightGate;
        return 'completed-safely';
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 260));
    // Must NEVER unload while a decision call is in flight
    expect(closeCount).toBe(0);
    expect((await service.getStatus()).state).toBe('loaded');

    finishInFlight();
    expect(await inFlightCall).toBe('completed-safely');

    // Now idle with 0 in-flight requests -> must auto-unload after ~120ms
    await vi.waitFor(
      () => {
        expect(closeCount).toBe(1);
      },
      { timeout: 1_500 },
    );
    expect((await service.getStatus()).state).toBe('ready');
    expect(service.getDecisionRuntime()).toBeUndefined();

    // Subsequent call after idle auto-unload transparently cold-starts again
    const coldRuntime = service.getColdStartDecisionRuntime();
    expect(coldRuntime).toBeDefined();
    const afterWake = await coldRuntime!.runDecision(
      makeFakeDecisionBinding(),
      new AbortController().signal,
      async () => 'reloaded-after-idle',
    );
    expect(afterWake).toBe('reloaded-after-idle');
    expect(openCount).toBe(2);
  });

  it('EmbeddingGemma 2 vectorIntegration cold-start hook transparently reloads unloaded local provider and coalesces concurrent callers', async () => {
    const resources = createLocalResources();
    const recipe = createRecipe({
      mode: 'local',
      selectionRevision: 'local:embeddinggemma:rev1',
      dimension: 768,
      build: {
        transformers: '4.3.2',
        ort: '1.31.1',
        platform: 'win32',
        arch: 'x64',
        nativePayloadSha256: 'a'.repeat(64),
        provider: 'cpu',
      },
    });
    const descriptor = describeEmbeddingRecipe(recipe);

    let installCount = 0;
    let releaseColdStart!: () => void;
    const coldGate = new Promise<void>((resolve) => {
      releaseColdStart = resolve;
    });
    let inFlightColdStart: Promise<boolean> | undefined;

    const makeOwner = (): VectorIntegrationOwner => ({
      directory: path.join(tmpdir(), 'closure-test-vec'),
      selectionRevision: 'local:embeddinggemma:rev1',
      resources,
      assertCurrent: () => {},
      unload: async () => {},
      provider: {
        descriptor,
        embed: async (context, inputs) => ({
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          recipe: { id: descriptor.recipeId },
          vectors: inputs.map(() =>
            Array.from({ length: descriptor.dimension }, (_, i) => (i === 0 ? 1 : 0)),
          ),
        }),
      },
    });

    const initialOwner = makeOwner();
    installVectorIntegration(initialOwner);
    // Simulate user clicking "释放显存"
    await retireVectorIntegration(initialOwner);

    setVectorIntegrationColdStartHook(async () => {
      if (!inFlightColdStart) {
        inFlightColdStart = (async () => {
          installCount += 1;
          await coldGate;
          installVectorIntegration(makeOwner());
          return true;
        })().finally(() => {
          inFlightColdStart = undefined;
        });
      }
      return inFlightColdStart;
    });

    const p1 = embedVectorDocument('alpha passage', { projectId: 'p1', generation: 'g1' });
    const p2 = embedVectorDocument('beta passage', { projectId: 'p1', generation: 'g1' });
    const p3 = embedVectorDocument('gamma passage', { projectId: 'p1', generation: 'g1' });

    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseColdStart();

    const [v1, v2, v3] = await Promise.all([p1, p2, p3]);
    expect(installCount).toBe(1);
    expect(v1?.length).toBe(descriptor.dimension);
    expect(v2?.length).toBe(descriptor.dimension);
    expect(v3?.length).toBe(descriptor.dimension);
    await resources.drain();
  });

  it('runtime.lease.json enforces strict 3-factor matching (PID + normalized exe path + createTime) and never kills mismatched processes', async () => {
    const root = await makeTempDir('closure-1b-lease-');
    const leasePath = resolveLocalLlamaLeasePath(path.join(root, 'local-llama'));

    // 1. Missing lease -> no-lease
    expect(await reclaimStaleLocalLlamaLease(leasePath)).toEqual({ status: 'no-lease' });

    // 2. Corrupt JSON -> removed cleanly
    await mkdir(path.dirname(leasePath), { recursive: true });
    await writeFile(leasePath, '{broken json', 'utf8');
    expect(await reclaimStaleLocalLlamaLease(leasePath)).toEqual({
      status: 'corrupt-lease-removed',
    });
    expect(existsSync(leasePath)).toBe(false);

    // 3. Process already exited -> removed without terminate
    const terminatePidFn = vi.fn(async () => {});
    await writeLocalLlamaLease(leasePath, {
      pid: 424242,
      executablePath: 'C:\\Closure\\local-llama\\runtime\\llama-server.exe',
      createTime: '133900000000000000',
      startedAt: new Date().toISOString(),
    });
    expect(
      await reclaimStaleLocalLlamaLease(leasePath, {
        isPidAliveFn: () => false,
        terminatePidFn,
      }),
    ).toEqual({ status: 'process-already-exited', pid: 424242 });
    expect(terminatePidFn).not.toHaveBeenCalled();
    expect(existsSync(leasePath)).toBe(false);

    // 4. Same PID as current process -> preserved, never self-killed
    await writeLocalLlamaLease(leasePath, {
      pid: process.pid,
      executablePath: process.execPath,
      createTime: '133900000000000000',
      startedAt: new Date().toISOString(),
    });
    expect(
      await reclaimStaleLocalLlamaLease(leasePath, {
        currentPid: process.pid,
        isPidAliveFn: () => true,
        terminatePidFn,
      }),
    ).toEqual({
      status: 'mismatch-preserved',
      pid: process.pid,
      reason: 'same-as-current-pid',
    });
    expect(terminatePidFn).not.toHaveBeenCalled();
    expect(existsSync(leasePath)).toBe(false);

    // 5. Mismatched executable path (PID reused by another app) -> preserved, never killed
    await writeLocalLlamaLease(leasePath, {
      pid: 77777,
      executablePath: 'C:\\Closure\\local-llama\\runtime\\llama-server.exe',
      createTime: '133900000000000000',
      startedAt: new Date().toISOString(),
    });
    expect(
      await reclaimStaleLocalLlamaLease(leasePath, {
        isPidAliveFn: () => true,
        inspectProcessFn: async () => ({
          pid: 77777,
          executablePath: 'C:\\Windows\\System32\\notepad.exe',
          createTime: '133900000000000000',
        }),
        terminatePidFn,
      }),
    ).toEqual({
      status: 'mismatch-preserved',
      pid: 77777,
      reason: 'executable-path-mismatch',
    });
    expect(terminatePidFn).not.toHaveBeenCalled();

    // 6. Same executable path, different createTime (user started external llama-server that reused PID) -> preserved, never killed
    await writeLocalLlamaLease(leasePath, {
      pid: 88888,
      executablePath: 'C:\\Closure\\local-llama\\runtime\\llama-server.exe',
      createTime: '133900000000000000',
      startedAt: new Date().toISOString(),
    });
    expect(
      await reclaimStaleLocalLlamaLease(leasePath, {
        platform: 'win32',
        isPidAliveFn: () => true,
        inspectProcessFn: async () => ({
          pid: 88888,
          executablePath: 'c:/closure/local-llama/runtime/LLAMA-SERVER.EXE',
          createTime: '133999999999999999',
        }),
        terminatePidFn,
      }),
    ).toEqual({
      status: 'mismatch-preserved',
      pid: 88888,
      reason: 'create-time-mismatch',
    });
    expect(terminatePidFn).not.toHaveBeenCalled();

    // 7. Exact 3-factor match (case-insensitive path on Windows) -> precisely reclaimed
    await writeLocalLlamaLease(leasePath, {
      pid: 99999,
      executablePath: 'C:\\Closure\\local-llama\\runtime\\llama-server.exe',
      createTime: '133900000000000000',
      startedAt: new Date().toISOString(),
    });
    expect(
      await reclaimStaleLocalLlamaLease(leasePath, {
        platform: 'win32',
        isPidAliveFn: () => true,
        inspectProcessFn: async () => ({
          pid: 99999,
          executablePath: 'c:/closure/local-llama/runtime/LLAMA-SERVER.EXE',
          createTime: '133900000000000000',
        }),
        terminatePidFn,
      }),
    ).toEqual({ status: 'reclaimed', pid: 99999 });
    expect(terminatePidFn).toHaveBeenCalledExactlyOnceWith(99999);
    expect(existsSync(leasePath)).toBe(false);
  });

  it('LocalLlamaOwner writes runtime.lease.json on open and cleans it on graceful close', async () => {
    const root = await makeTempDir('closure-1b-owner-lease-');
    const resources = createLocalResources();
    const runtimeRoot = path.join(root, 'runtime');
    const modelRoot = path.join(root, 'models');
    await mkdir(runtimeRoot, { recursive: true });
    await mkdir(modelRoot, { recursive: true });

    await writeFile(path.join(runtimeRoot, 'server.fixture'), 'controlled fixture', 'utf8');
    await writeFile(path.join(runtimeRoot, 'LICENSE'), 'license', 'utf8');
    await writeFile(path.join(modelRoot, 'fixture.gguf'), 'GGUF-fixture', 'utf8');
    await writeFile(path.join(modelRoot, 'LICENSE'), 'model-license', 'utf8');

    const row = (directory: string, name: string) => {
      const bytes = readFileSync(path.join(directory, name));
      return {
        path: name,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    };

    const catalog: LocalLlamaCatalog = {
      version: 1,
      serverRevision: LLAMA_DECISION_SOURCE_REVISION,
      buildId: 'lease-test-fixture',
      target: {
        platform: process.platform as 'win32',
        arch: process.arch as 'x64',
        backend: 'cpu',
      },
      executable: 'server.fixture',
      runtimeLicense: 'LICENSE',
      runtimeFiles: [row(runtimeRoot, 'server.fixture'), row(runtimeRoot, 'LICENSE')],
      model: {
        id: 'fixture-decision',
        revision: 'fixture-revision',
        gguf: 'fixture.gguf',
        license: 'LICENSE',
        files: [row(modelRoot, 'fixture.gguf'), row(modelRoot, 'LICENSE')],
        questionTypes: ['choice'],
        maxChoices: 255,
        noBatching: true,
      },
      port: await freePort(),
      contextSize: 4096,
      threads: 1,
      gpuLayers: 0,
    };
    const manifestPath = path.join(root, 'catalog.json');
    await writeFile(manifestPath, JSON.stringify(catalog), 'utf8');

    const fakeServerPath = path.join(root, 'fake-llama-server.cjs');
    await writeFile(
      fakeServerPath,
      [
        "const http = require('node:http');",
        'const args = process.argv.slice(2), value = name => args[args.indexOf(name) + 1];',
        'const key = process.env.LLAMA_API_KEY;',
        'const server = http.createServer((req, res) => {',
        "  const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };",
        "  if (req.url === '/health') return reply(200, { status: 'ok' });",
        "  if (req.headers.authorization !== 'Bearer ' + key) return reply(401, {});",
        "  if (req.url === '/v1/models') return reply(200, { data: [{ id: value('--alias'), architecture: { input_modalities: ['text'], output_modalities: ['decisions'] } }] });",
        '  reply(404, {});',
        '});',
        "server.listen(Number(value('--port')), value('--host'));",
      ].join('\n'),
      'utf8',
    );

    const leasePath = resolveLocalLlamaLeasePath(root);
    const release = await admitLocalLlamaResources({ manifestPath, runtimeRoot, modelRoot });
    const owner = new LocalLlamaOwner({
      resources,
      release,
      startupTimeoutMs: 5_000,
      leaseFilePath: leasePath,
      enableWindowsJobObject: false,
      inspectProcessIdentity: async (pid) => ({
        pid,
        executablePath: process.execPath,
        createTime: '133912345678900000',
      }),
      launch: (_executable, args, options) =>
        spawn(process.execPath, [fakeServerPath, ...args], {
          ...options,
          env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' },
        }) as ChildProcessWithoutNullStreams,
    });

    try {
      await owner.open();
      await vi.waitFor(() => {
        expect(existsSync(leasePath)).toBe(true);
      });
    } finally {
      await owner.close();
      await resources.drain();
    }
    expect(existsSync(leasePath)).toBe(false);
  });

  it.runIf(process.platform === 'win32')(
    'Windows Job Object (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) terminates child process immediately when parent dies',
    async () => {
      const dummyParent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      const dummyChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      const parentPid = dummyParent.pid!;
      const childPid = dummyChild.pid!;
      let guardian: ReturnType<typeof attachWindowsJobGuardian> | undefined;

      try {
        guardian = attachWindowsJobGuardian({
          childPid,
          parentPid,
          expectedExecutablePath: process.execPath,
          // Cold PowerShell Add-Type C# compilation can exceed the 10s default on busy 2-core Windows CI runners.
          attachTimeoutMs: 30_000,
        });
        const attached = await guardian.attached;
        expect(attached).toMatchObject({ attached: true, pid: childPid });
        expect(attached.createTime).toMatch(/^\d+$/);
        const canonicalExec =
          typeof realpathSync.native === 'function'
            ? realpathSync.native(process.execPath)
            : realpathSync(process.execPath);
        expect(attached.executablePath?.toLowerCase()).toBe(canonicalExec.toLowerCase());
        expect(isPidAlive(childPid)).toBe(true);

        // Hard-kill the parent process -> Windows Job Object guardian must immediately terminate child
        dummyParent.kill('SIGKILL');
        await vi.waitFor(
          () => {
            expect(isPidAlive(childPid)).toBe(false);
          },
          { timeout: 10_000, interval: 100 },
        );
      } finally {
        await guardian?.dispose().catch(() => {});
        try {
          dummyParent.kill('SIGKILL');
        } catch {}
        try {
          dummyChild.kill('SIGKILL');
        } catch {}
      }
    },
    45_000,
  );

  it('startup debris sweep cleans leftover .part/.partial/.runtime-staging-* and artifact-store temp dirs while preserving verified weights and active downloads', async () => {
    const root = await makeTempDir('closure-1b-debris-');
    const llamaBase = path.join(root, 'local-llama');
    const llamaModels = path.join(llamaBase, 'models');
    const llamaRuntime = path.join(llamaBase, 'runtime');
    await mkdir(llamaModels, { recursive: true });
    await mkdir(llamaRuntime, { recursive: true });

    const startupEpochMs = Date.now() - 5_000;
    const oldMs = startupEpochMs - 60_000;
    const freshMs = startupEpochMs + 10_000;

    // Valid files that MUST NEVER be touched
    const validGguf = await seedValidH2oWeights(llamaModels);
    const validImported = path.join(llamaModels, 'imported-gguf.json');
    const validCatalog = path.join(llamaBase, 'catalog.json');
    const validLease = resolveLocalLlamaLeasePath(llamaBase);
    const validExe = path.join(llamaRuntime, 'llama-server.exe');
    await writeFile(validImported, '{"source":"import"}', 'utf8');
    await writeFile(validCatalog, '{}', 'utf8');
    await writeFile(validLease, '{}', 'utf8');
    await writeFile(validExe, 'MZ', 'utf8');

    // Crash debris (older than startupEpochMs) that MUST be cleaned
    const staleStaging = path.join(llamaBase, '.runtime-staging-crash1');
    const staleBackup = path.join(llamaBase, '.runtime-backup-crash1');
    const staleCatalogPart = path.join(llamaBase, '.catalog-12345.json.part');
    const staleLeaseTmp = path.join(llamaBase, '.runtime.lease.json.999.tmp');
    const staleGgufPart = path.join(llamaModels, 'H2O-Lightning-4B.Q4_K_M.gguf.part');
    const staleImportPart = path.join(llamaModels, 'imported-gguf.json.part');
    const stalePartial = path.join(llamaModels, 'aborted.partial');

    await mkdir(staleStaging, { recursive: true });
    await writeFile(path.join(staleStaging, 'partial.zip'), 'zip', 'utf8');
    await mkdir(staleBackup, { recursive: true });
    await writeFile(staleCatalogPart, '{', 'utf8');
    await writeFile(staleLeaseTmp, '{', 'utf8');
    await writeFile(staleGgufPart, 'partial', 'utf8');
    await writeFile(staleImportPart, '{', 'utf8');
    await writeFile(stalePartial, 'partial', 'utf8');

    for (const p of [
      staleStaging,
      staleBackup,
      staleCatalogPart,
      staleLeaseTmp,
      staleGgufPart,
      staleImportPart,
      stalePartial,
    ]) {
      await setBackdatedMtime(p, oldMs);
    }

    // Fresh staging dir created AFTER startupEpochMs -> MUST be skipped
    const freshStaging = path.join(llamaBase, '.runtime-staging-fresh');
    await mkdir(freshStaging, { recursive: true });
    await setBackdatedMtime(freshStaging, freshMs);

    // Guard: when a download is active, sweep is a total no-op
    const skippedWhileActive = await sweepLocalLlamaDebris({
      baseDir: llamaBase,
      createdBeforeMs: startupEpochMs,
      isDownloadActive: () => true,
    });
    expect(skippedWhileActive.removed).toEqual([]);
    expect(existsSync(staleGgufPart)).toBe(true);

    // Run real startup sweep
    const swept = await sweepLocalLlamaDebris({
      baseDir: llamaBase,
      createdBeforeMs: startupEpochMs,
      isDownloadActive: () => false,
    });
    expect(swept.removed.length).toBe(7);
    expect(existsSync(staleStaging)).toBe(false);
    expect(existsSync(staleBackup)).toBe(false);
    expect(existsSync(staleCatalogPart)).toBe(false);
    expect(existsSync(staleLeaseTmp)).toBe(false);
    expect(existsSync(staleGgufPart)).toBe(false);
    expect(existsSync(staleImportPart)).toBe(false);
    expect(existsSync(stalePartial)).toBe(false);

    // Verified files + fresh staging MUST be preserved
    expect(existsSync(validGguf)).toBe(true);
    expect(existsSync(validImported)).toBe(true);
    expect(existsSync(validCatalog)).toBe(true);
    expect(existsSync(validLease)).toBe(true);
    expect(existsSync(validExe)).toBe(true);
    expect(existsSync(freshStaging)).toBe(true);

    // Backup dir MUST be preserved when runtime/ is missing (failed swap safety)
    await rm(llamaRuntime, { recursive: true, force: true });
    const orphanBackup = path.join(llamaBase, '.runtime-backup-keep');
    await mkdir(orphanBackup, { recursive: true });
    await setBackdatedMtime(orphanBackup, oldMs);
    await sweepLocalLlamaDebris({ baseDir: llamaBase, createdBeforeMs: startupEpochMs });
    expect(existsSync(orphanBackup)).toBe(true);

    // ArtifactStore staging debris sweep for EmbeddingGemma / GTE Reranker
    const artifactParent = path.join(root, 'local-embedding', 'models');
    const writableRoot = path.join(artifactParent, 'verified-artifact-id');
    const packageRoot = path.join(root, 'packaged-models');
    await mkdir(writableRoot, { recursive: true });
    await writeFile(path.join(writableRoot, 'model.onnx'), 'verified', 'utf8');

    const staleEmbTemp = path.join(artifactParent, '.embedding-model-crash1');
    const staleEmbPartial = path.join(artifactParent, 'leftover.partial');
    const freshEmbTemp = path.join(artifactParent, '.embedding-model-fresh');
    await mkdir(staleEmbTemp, { recursive: true });
    await writeFile(staleEmbPartial, 'part', 'utf8');
    await mkdir(freshEmbTemp, { recursive: true });
    await setBackdatedMtime(staleEmbTemp, oldMs);
    await setBackdatedMtime(staleEmbPartial, oldMs);
    await setBackdatedMtime(freshEmbTemp, freshMs);

    const store = new ArtifactStore({
      family: 'embedding',
      packageRoot,
      writableRoot,
    });
    const artifactSwept = await store.sweepStaleStagingDirectories({
      createdBeforeMs: startupEpochMs,
    });
    expect(artifactSwept.removed.length).toBe(2);
    expect(existsSync(staleEmbTemp)).toBe(false);
    expect(existsSync(staleEmbPartial)).toBe(false);
    expect(existsSync(writableRoot)).toBe(true);
    expect(existsSync(path.join(writableRoot, 'model.onnx'))).toBe(true);
    expect(existsSync(freshEmbTemp)).toBe(true);
  });

  it('P1-1: LocalLlamaOwner.close disposes guardian before awaiting leaseSync and aborts stale-lease inspection cleanly', async () => {
    const root = await makeTempDir('closure-1b-p1-1-quit-');
    const resources = createLocalResources();
    const runtimeRoot = path.join(root, 'runtime');
    const modelRoot = path.join(root, 'models');
    await mkdir(runtimeRoot, { recursive: true });
    await mkdir(modelRoot, { recursive: true });

    await writeFile(path.join(runtimeRoot, 'server.fixture'), 'controlled fixture', 'utf8');
    await writeFile(path.join(runtimeRoot, 'LICENSE'), 'license', 'utf8');
    await writeFile(path.join(modelRoot, 'fixture.gguf'), 'GGUF-fixture', 'utf8');
    await writeFile(path.join(modelRoot, 'LICENSE'), 'model-license', 'utf8');

    const row = (directory: string, name: string) => {
      const bytes = readFileSync(path.join(directory, name));
      return {
        path: name,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    };

    const catalog: LocalLlamaCatalog = {
      version: 1,
      serverRevision: LLAMA_DECISION_SOURCE_REVISION,
      buildId: 'quit-guardian-order-fixture',
      target: {
        platform: process.platform as 'win32',
        arch: process.arch as 'x64',
        backend: 'cpu',
      },
      executable: 'server.fixture',
      runtimeLicense: 'LICENSE',
      runtimeFiles: [row(runtimeRoot, 'server.fixture'), row(runtimeRoot, 'LICENSE')],
      model: {
        id: 'fixture-decision',
        revision: 'fixture-revision',
        gguf: 'fixture.gguf',
        license: 'LICENSE',
        files: [row(modelRoot, 'fixture.gguf'), row(modelRoot, 'LICENSE')],
        questionTypes: ['choice'],
        maxChoices: 255,
        noBatching: true,
      },
      port: await freePort(),
      contextSize: 4096,
      threads: 1,
      gpuLayers: 0,
    };
    const manifestPath = path.join(root, 'catalog.json');
    await writeFile(manifestPath, JSON.stringify(catalog), 'utf8');

    const fakeServerPath = path.join(root, 'fake-llama-server.cjs');
    await writeFile(
      fakeServerPath,
      [
        "const http = require('node:http');",
        'const args = process.argv.slice(2), value = name => args[args.indexOf(name) + 1];',
        'const key = process.env.LLAMA_API_KEY;',
        'const server = http.createServer((req, res) => {',
        "  const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };",
        "  if (req.url === '/health') return reply(200, { status: 'ok' });",
        "  if (req.headers.authorization !== 'Bearer ' + key) return reply(401, {});",
        "  if (req.url === '/v1/models') return reply(200, { data: [{ id: value('--alias'), architecture: { input_modalities: ['text'], output_modalities: ['decisions'] } }] });",
        '  reply(404, {});',
        '});',
        "server.listen(Number(value('--port')), value('--host'));",
      ].join('\n'),
      'utf8',
    );

    // Simulate a PowerShell guardian whose `attached` promise is STILL pending (Add-Type compiling)
    // until `dispose()` kills it. Previously, `cleanupGuardianAndLease()` awaited `leaseSync` before
    // `dispose()`, deadlocking until the 10s attach timeout blew past `will-quit`'s 6s budget.
    let resolveAttached!: (value: { attached: false; pid: number; reason: string }) => void;
    let disposeCalled = false;
    const inspectSpy = vi.fn(async () => null);
    const leasePath = resolveLocalLlamaLeasePath(root);
    const release = await admitLocalLlamaResources({ manifestPath, runtimeRoot, modelRoot });
    const owner = new LocalLlamaOwner({
      resources,
      release,
      startupTimeoutMs: 5_000,
      leaseFilePath: leasePath,
      attachJobGuardian: ({ childPid }) => ({
        attached: new Promise((resolve) => {
          resolveAttached = resolve;
        }),
        dispose: async () => {
          disposeCalled = true;
          resolveAttached({ attached: false, pid: childPid, reason: 'guardian-disposed' });
        },
      }),
      inspectProcessIdentity: inspectSpy,
      launch: (_executable, args, options) =>
        spawn(process.execPath, [fakeServerPath, ...args], {
          ...options,
          env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' },
        }) as ChildProcessWithoutNullStreams,
    });

    await owner.open();
    const closeStart = Date.now();
    await owner.close();
    const elapsedMs = Date.now() - closeStart;
    await resources.drain();

    expect(disposeCalled).toBe(true);
    expect(elapsedMs).toBeLessThan(3_000);
    // Child already exited & stopped.signal aborted, so fallback inspect must never run
    expect(inspectSpy).not.toHaveBeenCalled();

    // Verify reclaimStaleLocalLlamaLease forwards AbortSignal and exits cleanly without deleting lease
    await writeLocalLlamaLease(leasePath, {
      pid: 654321,
      executablePath: 'C:\\Closure\\local-llama\\runtime\\llama-server.exe',
      createTime: '133900000000000000',
      startedAt: new Date().toISOString(),
    });
    const abortController = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const reclaiming = reclaimStaleLocalLlamaLease(leasePath, {
      isPidAliveFn: () => true,
      signal: abortController.signal,
      inspectProcessFn: async (_pid, opts) => {
        seenSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener(
            'abort',
            () => reject(opts.signal?.reason ?? new Error('aborted')),
            { once: true },
          );
        });
      },
      terminatePidFn: vi.fn(async () => {}),
    });
    await vi.waitFor(() => expect(seenSignal).toBe(abortController.signal));
    abortController.abort(new Error('local-llama-main-quit'));
    expect(await reclaiming).toEqual({ status: 'aborted', pid: 654321 });
    // Lease file MUST remain on disk so the next startup can still reclaim the orphan
    expect(existsSync(leasePath)).toBe(true);
  });

  it('P2-2: inspectProcessIdentity preserves macOS executable paths containing spaces via ps comm=', async () => {
    const execFileFn = vi.fn(async (_file: string, _args: readonly string[], _opts: unknown) => ({
      stdout:
        'Mon Nov 23 00:35:00 2026 /Users/alice/Library/Application Support/Closure/local-llama/runtime/llama-server\n',
      stderr: '',
    }));
    const controller = new AbortController();
    const adapter = createDarwinPlatformAdapter({ psExecFileFn: execFileFn });
    const identity = await adapter.process.inspectProcessIdentity(43210, {
      signal: controller.signal,
    });

    expect(execFileFn).toHaveBeenCalledTimes(1);
    expect(execFileFn.mock.calls[0]?.[0]).toBe('/bin/ps');
    expect(execFileFn.mock.calls[0]?.[1]).toEqual(['-p', '43210', '-o', 'lstart=,comm=']);
    expect(identity).toEqual({
      pid: 43210,
      executablePath:
        '/Users/alice/Library/Application Support/Closure/local-llama/runtime/llama-server',
      createTime: 'Mon Nov 23 00:35:00 2026',
    });
  });

  it('P1-3: H2oResourceService.load waits for startupReclaimPromise before probing loopback so cold-start never hits a dying orphan', async () => {
    const root = await makeTempDir('closure-1b-p1-3-orphan-');
    const modelsDir = path.join(root, 'local-llama', 'models');
    await seedValidH2oWeights(modelsDir);

    // Start a simulated crashed orphan llama-server still responding 200 on /health
    const orphanServer = createHttpServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => orphanServer.listen(0, '127.0.0.1', () => resolve()));
    const orphanPort = (orphanServer.address() as { port: number }).port;

    let orphanClosed = false;
    const closeOrphan = async () => {
      if (orphanClosed) return;
      orphanClosed = true;
      await new Promise<void>((resolve) => orphanServer.close(() => resolve()));
    };

    try {
      let releaseReclaim!: () => void;
      const reclaimGate = new Promise<void>((resolve) => {
        releaseReclaim = resolve;
      });
      const reclaimStaleLease = vi.fn(async () => {
        await reclaimGate;
        await closeOrphan();
      });

      let openCount = 0;
      const acquireOwner = vi.fn(async () => {
        // By the time acquireOwner runs, the dying orphan MUST already be reclaimed.
        expect(orphanClosed).toBe(true);
        const reg = makeFakeRegistration(orphanPort, ++openCount);
        const owner: H2oOwnerHandle = {
          open: vi.fn(async () => reg),
          close: vi.fn(async () => {}),
          assertSelection: vi.fn(),
          runDecision: vi.fn(async (_binding, signal, physical) => physical(signal, {})),
        };
        return { supplied: true as const, owner };
      });

      const service = new H2oResourceService({
        modelsDir,
        defaultPort: orphanPort,
        autoEnableWhenUnconfigured: true,
        idleUnloadMs: 0,
        reclaimStaleLease,
        acquireOwner,
      });
      activeServices.push(service);

      // Trigger cold-start WHILE orphan is still listening and startupReclaimPromise is in flight
      const coldStartPromise = service.ensureLoadedForCall();
      await new Promise((resolve) => setTimeout(resolve, 30));
      // Must NOT have completed early against the dying orphan
      expect(acquireOwner).not.toHaveBeenCalled();

      // Finish reclaiming the orphan -> load() now probes loopback (closed), acquires real owner
      releaseReclaim();
      const ready = await coldStartPromise;
      expect(ready).toBeDefined();
      expect(ready?.registration.endpoint).toBe(`http://127.0.0.1:${orphanPort}/v1/systemone`);
      expect(acquireOwner).toHaveBeenCalledTimes(1);
      expect(openCount).toBe(1);
    } finally {
      await closeOrphan();
    }
  });
});
