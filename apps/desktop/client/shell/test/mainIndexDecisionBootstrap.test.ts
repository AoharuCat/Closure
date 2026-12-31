import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelConfig } from '@closure/shared-contracts';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OpenRouterService,
  ProductionOpenRouterOptions,
} from '@closure/pi-runtime-host/auth/openrouter/service';
import type {
  H2oResourceService,
  H2oResourceServiceOptions,
} from '@closure/pi-runtime-host/model/localLlama/h2oResourceService';
import type {
  LocalLlamaDecisionRuntime,
  LocalLlamaOwner,
  LocalLlamaRegistration,
} from '@closure/pi-runtime-host/model/localLlama/owner';
import type { OptionalDecisionLocalRuntimeHandle } from '@closure/pi-runtime-host/model/optionalDecisionRunner';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { createElectronStub, registerDefaultMainIndexStubs } from './mainIndexStubHarness';
import { rmBestEffort } from './rmBestEffort';

type Gate = { promise: Promise<void>; resolve(): void };
const deferred = (): Gate => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-main-s6-wiring-'));
const userDataDir = path.join(tempRoot, 'user-data');
const modelDir = path.join(tempRoot, 'model-dir');
fs.mkdirSync(path.join(tempRoot, 'skills'), { recursive: true });
fs.mkdirSync(userDataDir, { recursive: true });
const sharedLocalResources = createLocalResources();
const okRes = async () => ({ removed: [], skipped: [] });
const ev = (label: string) => state.events.push(label);

const state = {
  startup: undefined as Promise<unknown> | undefined,
  events: [] as string[],
  listeners: new Map<string, (...args: unknown[]) => void>(),
  llamaSupplied: false,
  h2oRuntime: undefined as LocalLlamaDecisionRuntime | undefined,
  h2oRegistration: undefined as LocalLlamaRegistration | undefined,
  h2oThrow: false,
  orThrow: false,
  h2oGate: undefined as Gate | undefined,
  orGate: undefined as Gate | undefined,
};

const s = {
  exit: vi.fn((code: number) => {
    ev(`app.exit.${code}`);
    state.listeners.get('quit')?.();
  }),
  quit: vi.fn(() => {
    state.listeners.get('will-quit')?.({ preventDefault: vi.fn() });
    state.listeners.get('quit')?.();
  }),
  windowLoad: vi.fn(),
  warn: vi.fn(),
  fatal: vi.fn(),
  closeDb: vi.fn(() => ev('sqlite.closeDb')),
  readModelConfig: vi.fn<() => ModelConfig>(() => ({
    keys: [{ id: 'k1', name: 'K1', protocol: 'openai-compatible', models: [] }],
  })),
  updateModelConfig: vi.fn<(m: (cur: ModelConfig) => ModelConfig) => ModelConfig>((m) =>
    m({ keys: [] }),
  ),
  getModelDir: vi.fn(() => modelDir),
  h2oOff: vi.fn(() => ev('h2o.ipc.off')),
  orOff: vi.fn(() => ev('openrouter.ipc.off')),
  embedding: {
    sharedLocalResources,
    restoreStartup: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    stopAdmission: vi.fn(() => ev('embedding.stop')),
    prepareQuit: vi.fn(async () => ev('embedding.prepareQuit')),
    finishQuit: vi.fn(async () => ev('embedding.finishQuit')),
    ensureLoadedForCall: vi.fn(async () => true),
    sweepStaleArtifactDebris: vi.fn(okRes),
  },
  reranker: {
    currentProvider: undefined as unknown,
    getCallableProvider: vi.fn(() => s.reranker.currentProvider),
    sweepStaleArtifactDebris: vi.fn(okRes),
    close: vi.fn(async () => ev('reranker.close')),
  },
  llamaOwner: {
    open: vi.fn(async () => ev('llamaOwner.open')),
    stopAdmission: vi.fn(() => ev('llamaOwner.stop')),
    close: vi.fn(async () => ev('llamaOwner.close')),
    assertSelection: vi.fn(),
    runDecision: vi.fn(),
  },
  h2o: {
    getDecisionRuntime: vi.fn(() => state.h2oRuntime),
    getTrackedDecisionRuntime: vi.fn(() => state.h2oRuntime),
    getColdStartDecisionRuntime: vi.fn(() => state.h2oRuntime),
    getActiveRegistration: vi.fn(() => state.h2oRegistration),
    ensureLoadedForCall: vi.fn(async () =>
      state.h2oRuntime && state.h2oRegistration
        ? { runtime: state.h2oRuntime, registration: state.h2oRegistration }
        : undefined,
    ),
    isDownloadActive: vi.fn(() => false),
    close: vi.fn(async () => {
      ev('h2o.close.start');
      await state.h2oGate?.promise;
      ev('h2o.close.done');
    }),
    getStatus: vi.fn(),
    download: vi.fn(),
    cancelDownload: vi.fn(),
    load: vi.fn(),
    unload: vi.fn(),
    bindDefault: vi.fn(),
    subscribeProgress: vi.fn(() => () => {}),
  },
  openRouter: {
    cancelSignIn: vi.fn(async () => {
      ev('openrouter.cancelSignIn.start');
      await state.orGate?.promise;
      ev('openrouter.cancelSignIn.done');
      return { ok: true };
    }),
  },
};

const createH2o = vi.fn((options: H2oResourceServiceOptions) => {
  if (state.h2oThrow) throw new Error('synthetic-h2o-init-failure');
  void options;
  return s.h2o as unknown as H2oResourceService;
});
const createOpenRouter = vi.fn((options?: ProductionOpenRouterOptions) => {
  if (state.orThrow) throw new Error('synthetic-openrouter-init-failure');
  void options;
  return s.openRouter as unknown as OpenRouterService;
});
const supplyLlama = vi.fn(async () =>
  state.llamaSupplied
    ? { supplied: true as const, owner: s.llamaOwner as unknown as LocalLlamaOwner }
    : { supplied: false as const, reason: 'manifest-missing' },
);

async function bootstrapMain() {
  registerDefaultMainIndexStubs({
    userDataDir,
    overrides: {
      electron: () =>
        createElectronStub({
          userDataDir,
          windowLoad: s.windowLoad,
          quit: s.quit,
          exit: s.exit,
          whenReady: () => ({
            then: (ready: () => unknown) => {
              const p = Promise.resolve().then(ready);
              state.startup = p;
              void p.catch(() => {});
              return p;
            },
          }),
          on: (event, cb) => state.listeners.set(event, cb),
        }),
      '../main/db': () => ({
        getDb: () => ({}),
        closeDb: s.closeDb,
        isDbOpen: () => false,
        registerManagedDbCloser: vi.fn(),
      }),
    },
    patch: {
      '../main/logger': {
        getLogger: () => ({
          info: vi.fn(),
          debug: vi.fn(),
          warn: s.warn,
          fatal: s.fatal,
          error: vi.fn(),
        }),
      },
      '../main/model/embeddingSettingsProduction': {
        createProductionEmbeddingSettings: vi.fn(() => s.embedding),
      },
      '../main/model/localLlama/production': { createProductionLocalLlama: supplyLlama },
      '../main/model/localLlama/h2oResourceService': { createH2oResourceService: createH2o },
      '../main/ipc/localLlamaResourcesIpc': {
        registerLocalLlamaResourcesIpc: vi.fn(() => s.h2oOff),
      },
      '../main/auth/openrouter/service': { createProductionOpenRouterService: createOpenRouter },
      '../main/ipc/openrouterIpc': { registerOpenRouterIpc: vi.fn(() => s.orOff) },
      '../main/model/rerankerResourcesProduction': {
        createProductionRerankerResources: vi.fn(() => s.reranker),
      },
      '../main/ipc/rerankerResourcesIpc': {
        registerRerankerResourcesIpc: vi.fn(() => () => ev('reranker.ipc.off')),
      },
      '../main/auth/chatgpt/production': {
        createProductionChatGPTAuth: () => ({
          getService: vi.fn(),
          close: vi.fn(async () => ev('chatgpt.close')),
        }),
      },
      '../main/config/modelConfigReaders': {
        readModelConfigFromDisk: s.readModelConfig,
      },
      '../main/config/modelConfigWriters': {
        updateModelConfigFromMain: s.updateModelConfig,
      },
      '../main/config/configPathsAndSecrets': {
        getModelDir: s.getModelDir,
      },
    },
  });
  await import('../main/index');
  expect(state.startup).toBeDefined();
  await state.startup;
  expect(s.fatal).not.toHaveBeenCalled();
  expect(s.windowLoad).toHaveBeenCalledOnce();
}

function triggerWillQuit() {
  const preventDefault = vi.fn();
  const willQuit = state.listeners.get('will-quit');
  if (!willQuit) throw new Error('will-quit listener not registered');
  willQuit({ preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state.listeners.clear();
  state.events.length = 0;
  state.startup = undefined;
  state.llamaSupplied = false;
  state.h2oRuntime = undefined;
  state.h2oRegistration = undefined;
  state.h2oThrow = false;
  state.orThrow = false;
  state.h2oGate = undefined;
  state.orGate = undefined;
  vi.stubGlobal(
    'process',
    Object.create(process, { resourcesPath: { value: tempRoot, configurable: true } }),
  );
});

afterEach(() => {
  state.listeners.get('quit')?.();
  vi.unstubAllGlobals();
});

afterAll(() => rmBestEffort(tempRoot));

describe('Slice S6 — main/index.ts wiring for H2O localLlama, OptionalDecisionRunner & OpenRouter', () => {
  it('constructs H2O & OpenRouter with shared configPort + userData/modelDir, without auto-downloading or spawning on startup', async () => {
    await bootstrapMain();
    const { registerLocalLlamaResourcesIpc } = await import('../main/ipc/localLlamaResourcesIpc');
    const { registerOpenRouterIpc } = await import('../main/ipc/openrouterIpc');
    expect(createH2o).toHaveBeenCalledOnce();
    const h2oOptions = createH2o.mock.calls[0]![0];
    expect(h2oOptions.modelsDir).toBe(path.join(userDataDir, 'local-llama', 'models'));
    expect(h2oOptions.localResources).toBe(sharedLocalResources);
    expect(h2oOptions.autoEnableWhenUnconfigured).toBe(true);
    expect(typeof h2oOptions.reclaimStaleLease).toBe('function');
    expect(h2oOptions.configPort).toBeDefined();
    expect(registerLocalLlamaResourcesIpc).toHaveBeenCalledExactlyOnceWith(
      s.h2o,
      expect.any(Function),
      expect.any(String),
    );
    expect(s.h2o.download).not.toHaveBeenCalled();
    expect(s.h2o.load).not.toHaveBeenCalled();
    expect(s.h2o.getStatus).not.toHaveBeenCalled();
    expect(createOpenRouter).toHaveBeenCalledOnce();
    const orOptions = createOpenRouter.mock.calls[0]![0]!;
    expect(orOptions.configPort).toBe(h2oOptions.configPort);
    expect((orOptions.modelDir as () => string)()).toBe(modelDir);
    expect(s.getModelDir).toHaveBeenCalledOnce();
    expect(registerOpenRouterIpc).toHaveBeenCalledExactlyOnceWith(
      s.openRouter,
      expect.any(Function),
      expect.any(String),
    );
    expect(h2oOptions.configPort!.readModelConfig().keys[0]?.id).toBe('k1');
    expect(s.readModelConfig).toHaveBeenCalledOnce();
    const next: ModelConfig = {
      keys: [{ id: 'k2', name: 'K2', protocol: 'openai-compatible', models: [] }],
    };
    await h2oOptions.configPort!.writeModelConfig(next);
    expect(s.updateModelConfig).toHaveBeenCalledOnce();
    expect(s.updateModelConfig.mock.calls[0]![0]({ keys: [] })).toBe(next);
  });

  it('keeps H2O in standby on startup (no eager boot owner.open), wires cold-start hooks in all resolvers, and fences on quit', async () => {
    state.llamaSupplied = true;
    await bootstrapMain();
    const { setNativeLocalDecisionRuntimeResolver } = await import(
      '../main/runtime/piDurable/dialogueHostRegistry'
    );
    const { setOptionalDecisionLocalRuntimeResolver } = await import(
      '@closure/pi-runtime-host/model/optionalDecisionRunner'
    );
    const { setVectorIntegrationColdStartHook } = await import('../main/db/vectorIntegration');
    expect(supplyLlama).not.toHaveBeenCalled();
    expect(s.llamaOwner.open).not.toHaveBeenCalled();
    expect(s.h2o.load).not.toHaveBeenCalled();
    const resolveNative = vi.mocked(setNativeLocalDecisionRuntimeResolver).mock.calls[0]![0];
    const resolveOptional = vi.mocked(setOptionalDecisionLocalRuntimeResolver).mock.calls[0]![0]!;
    const vectorHook = vi.mocked(setVectorIntegrationColdStartHook).mock.calls[0]![0]!;
    expect(resolveNative()).toBeUndefined();
    const standby = resolveOptional() as OptionalDecisionLocalRuntimeHandle | undefined;
    expect(standby?.runtime).toBeUndefined();
    expect(standby?.registration).toBeUndefined();
    expect(typeof standby?.ensureLoaded).toBe('function');
    expect(await vectorHook()).toBe(true);
    expect(s.embedding.ensureLoadedForCall).toHaveBeenCalledOnce();
    const rt: LocalLlamaDecisionRuntime = { assertSelection: vi.fn(), runDecision: vi.fn() };
    const reg: LocalLlamaRegistration = {
      endpoint: 'http://127.0.0.1:38451/v1/systemone',
      modelRevision: 'main',
      resourceIdentity: 'local-llama:h2o-lightning-4b-q4_k_m',
      epoch: 1,
      llama: {
        modelId: 'h2o-lightning-4b-q4_k_m',
        serverRevision: 'closure-llama-rev',
        questionTypes: ['noul', 'choice', 'score'],
        maxChoices: 255,
      },
    };
    state.h2oRuntime = rt;
    state.h2oRegistration = reg;
    expect(resolveNative()).toBe(rt);
    const loaded = resolveOptional() as OptionalDecisionLocalRuntimeHandle | undefined;
    expect(loaded?.runtime).toBe(rt);
    expect(loaded?.registration).toBe(reg);
    expect(await loaded?.ensureLoaded?.()).toEqual({ runtime: rt, registration: reg });
    await vi.waitFor(() => {
      expect(s.embedding.sweepStaleArtifactDebris).toHaveBeenCalledOnce();
      expect(s.reranker.sweepStaleArtifactDebris).toHaveBeenCalledOnce();
    });
    triggerWillQuit();
    expect(resolveNative()).toBeUndefined();
    expect(resolveOptional()).toBeUndefined();
    expect(setVectorIntegrationColdStartHook).toHaveBeenLastCalledWith(undefined);
    await vi.waitFor(() => expect(s.exit).toHaveBeenCalledExactlyOnceWith(0));
  });

  it('degrades with logger.warn without blocking launch when OpenRouter or H2O bootstrap throws', async () => {
    state.h2oThrow = true;
    state.orThrow = true;
    await bootstrapMain();
    const { registerLocalLlamaResourcesIpc } = await import('../main/ipc/localLlamaResourcesIpc');
    const { registerOpenRouterIpc } = await import('../main/ipc/openrouterIpc');
    expect(registerLocalLlamaResourcesIpc).not.toHaveBeenCalled();
    expect(registerOpenRouterIpc).not.toHaveBeenCalled();
    expect(s.warn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'synthetic-h2o-init-failure' }) },
      'local llama resource service unavailable',
    );
    expect(s.warn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'synthetic-openrouter-init-failure' }) },
      'OpenRouter bootstrap unavailable',
    );
    triggerWillQuit();
    await vi.waitFor(() => expect(s.exit).toHaveBeenCalledExactlyOnceWith(0));
  });

  it('joins localLlamaResourcesIpcOff, h2oResourceService.close, openRouterIpcOff & openRouterService.cancelSignIn into quit barrier', async () => {
    state.h2oGate = deferred();
    state.orGate = deferred();
    await bootstrapMain();
    triggerWillQuit();
    await vi.waitFor(() => expect(s.h2o.close).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(s.openRouter.cancelSignIn).toHaveBeenCalledOnce());
    expect(s.h2oOff).toHaveBeenCalledOnce();
    expect(s.orOff).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(s.embedding.prepareQuit).toHaveBeenCalledOnce());
    expect(s.closeDb).not.toHaveBeenCalled();
    expect(s.exit).not.toHaveBeenCalled();
    state.h2oGate.resolve();
    await Promise.resolve();
    expect(s.closeDb).not.toHaveBeenCalled();
    expect(s.exit).not.toHaveBeenCalled();
    state.orGate.resolve();
    await vi.waitFor(() => expect(s.closeDb).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(s.exit).toHaveBeenCalledExactlyOnceWith(0));
    expect(state.events.indexOf('h2o.ipc.off')).toBeLessThan(
      state.events.indexOf('h2o.close.start'),
    );
    expect(state.events.indexOf('h2o.close.done')).toBeLessThan(
      state.events.indexOf('sqlite.closeDb'),
    );
    expect(state.events.indexOf('openrouter.ipc.off')).toBeLessThan(
      state.events.indexOf('openrouter.cancelSignIn.start'),
    );
    expect(state.events.indexOf('openrouter.cancelSignIn.done')).toBeLessThan(
      state.events.indexOf('sqlite.closeDb'),
    );
  });
});
