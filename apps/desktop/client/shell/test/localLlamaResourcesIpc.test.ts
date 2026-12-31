import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import JSZip from 'jszip';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import {
  MANAGED_LOCAL_DECISION_KEY_ID,
  RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
  RECOMMENDED_LOCAL_DECISION_MODEL_ID,
  RECOMMENDED_LOCAL_DECISION_QUANT,
  modelConfigSaveSchema,
  modelConfigSchema,
  type LocalLlamaDownloadProgress,
  type ModelConfig,
} from '@closure/shared-contracts';
import { LOCAL_LLAMA_RESOURCES_CHANNELS } from '@closure/shared-contracts/contracts/channels';

const electronMocks = vi.hoisted(() => ({
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn(),
  },
  appState: {
    appPath: '',
    userData: '',
  },
  netFetch: undefined as
    | ((
        input: string | Request,
        init?: RequestInit & { bypassCustomProtocolHandlers?: boolean },
      ) => Promise<Response>)
    | undefined,
}));

vi.mock('electron', () => ({
  ipcMain: electronMocks.ipcMain,
  app: {
    isPackaged: false,
    getAppPath: () => electronMocks.appState.appPath,
    getPath: () => electronMocks.appState.userData,
  },
  net: {
    get fetch() {
      return electronMocks.netFetch;
    },
  },
}));

import { createLocalResources } from '@closure/shell-core/core/localResources';
import {
  CLOSURE_H2O_GGUF_SHA256_ENV,
  CLOSURE_H2O_GGUF_URL_ENV,
  DEFAULT_H2O_GGUF_URL,
  DEFAULT_H2O_LLAMA_ENDPOINT,
  DEFAULT_H2O_LLAMA_PORT,
  H2O_CATALOG_PRESET,
  H2O_GGUF_FILENAME,
  H2O_REMOTE_GGUF_FILENAME,
  HF_MIRROR_H2O_GGUF_URL,
  MANAGED_H2O_KEY_NAME,
  resolveH2oCatalogPreset,
  resolveH2oDownloadUrl,
  resolveH2oDownloadUrls,
} from '@closure/shell-core/model/localLlama/h2oCatalogPreset';
import { admitLocalLlamaResources } from '@closure/pi-runtime-host/model/localLlama/resources';
import {
  LLAMA_RUNTIME_ALLOWED_DOMAINS,
  LLAMA_RUNTIME_REDIRECT_ALLOWED_DOMAINS,
  OFFICIAL_LLAMA_RUNTIME_WIN32_X64,
  downloadLlamaRuntime,
} from '@closure/pi-runtime-host/model/localLlama/llamaRuntimeDownloader';
import { createProductionLocalLlama } from '@closure/pi-runtime-host/model/localLlama/production';
import {
  H2oResourceService,
  type H2oConfigPort,
  type H2oOwnerHandle,
} from '@closure/pi-runtime-host/model/localLlama/h2oResourceService';
import {
  registerLocalLlamaResourcesIpc,
  type LocalLlamaResourcesIpcService,
} from '../main/ipc/localLlamaResourcesIpc';
import type { LocalLlamaRegistration } from '@closure/pi-runtime-host/model/localLlama/owner';

const trustedDocUrl = 'file:///Closure/renderer/index.html';

function createSenderHarness() {
  const state = {
    frameUrl: `${trustedDocUrl}#settings/models`,
    contentsUrl: `${trustedDocUrl}#settings/models`,
    windowDestroyed: false,
    contentsDestroyed: false,
    senderDestroyed: false,
  };
  const mainFrame = {
    get url() {
      return state.frameUrl;
    },
  };
  const sender = {
    mainFrame,
    getURL: () => state.contentsUrl,
    isDestroyed: () => state.contentsDestroyed || state.senderDestroyed,
    send: vi.fn(),
  };
  const browserWindow = {
    isDestroyed: () => state.windowDestroyed,
    webContents: sender,
  } as unknown as BrowserWindow;
  const event = {
    sender,
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;

  return { state, mainFrame, sender, browserWindow, event };
}

function getRegisteredHandler(channel: string): (...args: unknown[]) => unknown {
  const found = electronMocks.ipcMain.handle.mock.calls
    .filter((call) => call[0] === channel)
    .at(-1);
  if (!found) {
    throw new Error(`Missing handler for ${channel}`);
  }
  return found[1] as (...args: unknown[]) => unknown;
}

describe('Slice S2 — H2O-Lightning-4B localLlama resource service & IPC', () => {
  const tempRoots: string[] = [];
  const activeServices: H2oResourceService[] = [];

  function makeTempDir(prefix = 'h2o-llama-test-'): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  beforeEach(() => {
    electronMocks.ipcMain.handle.mockReset();
    electronMocks.ipcMain.removeHandler.mockReset();
    electronMocks.netFetch = undefined;
  });

  afterEach(async () => {
    while (activeServices.length > 0) {
      await activeServices.pop()!.close();
    }
    for (const dir of tempRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exposes static preset metadata, CLOSURE_H2O_GGUF_URL override, and zero-network missing status probe', async () => {
    expect(H2O_CATALOG_PRESET).toMatchObject({
      modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
      displayName: RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
      quantization: RECOMMENDED_LOCAL_DECISION_QUANT,
      keyId: MANAGED_LOCAL_DECISION_KEY_ID,
      ggufFilename: 'h2o-lightning-4b-q4_k_m.gguf',
      defaultDownloadUrl: DEFAULT_H2O_GGUF_URL,
      defaultPort: DEFAULT_H2O_LLAMA_PORT,
      defaultEndpoint: DEFAULT_H2O_LLAMA_ENDPOINT,
      managedKeyName: MANAGED_H2O_KEY_NAME,
      llamaCompatibility: {
        serverRevision: LLAMA_DECISION_SOURCE_REVISION,
        questionTypes: ['noul', 'choice', 'score'],
        maxChoices: 255,
        noBatching: true,
      },
    });

    const mirrorUrl = 'https://hf-mirror.example.com/h2oai/h2o-lightning-4b-q4_k_m.gguf';
    expect(resolveH2oDownloadUrl(undefined, { [CLOSURE_H2O_GGUF_URL_ENV]: mirrorUrl })).toBe(
      mirrorUrl,
    );

    const sha = 'a'.repeat(64);
    const resolved = resolveH2oCatalogPreset({
      env: {
        [CLOSURE_H2O_GGUF_URL_ENV]: mirrorUrl,
        [CLOSURE_H2O_GGUF_SHA256_ENV]: sha.toUpperCase(),
      },
    });
    expect(resolved.defaultDownloadUrl).toBe(mirrorUrl);
    expect(resolved.expectedSha256).toBe(sha);
    expect(() =>
      resolveH2oDownloadUrl(undefined, { [CLOSURE_H2O_GGUF_URL_ENV]: 'ftp://bad.example/file' }),
    ).toThrow('invalid-download-url');

    const root = makeTempDir();
    const modelsDir = path.join(root, 'models');
    const fetchSpy = vi.fn<typeof fetch>();
    const acquireOwnerSpy = vi.fn();

    const service = new H2oResourceService({
      modelsDir,
      fetchImpl: fetchSpy,
      acquireOwner: acquireOwnerSpy,
    });
    activeServices.push(service);

    const status = await service.getStatus();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(acquireOwnerSpy).not.toHaveBeenCalled();
    expect(existsSync(modelsDir)).toBe(false);
    expect(status).toEqual({
      state: 'missing',
      modelId: 'H2O-Lightning-4B-Q4_K_M',
      displayName: 'H2O-Lightning-4B (Q4_K_M)',
      quantization: 'Q4_K_M',
      keyId: 'local-h2o-lightning-4b',
      serverAvailable: null,
      serverRevision: LLAMA_DECISION_SOURCE_REVISION,
      weightsPresent: false,
      weightsPath: null,
      endpoint: null,
      port: null,
      totalBytes: null,
      receivedBytes: null,
      operationId: null,
      boundAsDefaultDecision: false,
      boundAsClassifier: false,
      boundAsEvaluator: false,
    });
  });

  it('streams download chunks to .part, broadcasts throttled progress via IPC, verifies SHA-256, and atomically renames to .gguf', async () => {
    const root = makeTempDir();
    const modelsDir = path.join(root, 'models');
    const chunk1 = Buffer.from('GGUF-H2O-CHUNK-1-');
    const chunk2 = Buffer.from('CHUNK-2-');
    const chunk3 = Buffer.from('FINAL-PAYLOAD');
    const fullPayload = Buffer.concat([chunk1, chunk2, chunk3]);
    const expectedSha256 = createHash('sha256').update(fullPayload).digest('hex');

    let clockMs = 1_000;
    let sawPartDuringStream = false;

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      expect(String(input)).toBe('https://mirror.local.test/h2o.gguf');
      let step = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (step === 0) {
            step++;
            clockMs += 50;
            controller.enqueue(chunk1);
          } else if (step === 1) {
            sawPartDuringStream = existsSync(path.join(modelsDir, `${H2O_GGUF_FILENAME}.part`));
            step++;
            clockMs += 20; // Throttled (< 40ms threshold from previous emit)
            controller.enqueue(chunk2);
          } else if (step === 2) {
            step++;
            clockMs += 60; // Exceeds 40ms threshold -> emits streaming progress
            controller.enqueue(chunk3);
          } else {
            clockMs += 30;
            controller.close();
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(fullPayload.byteLength) },
      });
    });

    const service = new H2oResourceService({
      modelsDir,
      env: { [CLOSURE_H2O_GGUF_URL_ENV]: 'https://mirror.local.test/h2o.gguf' },
      expectedSha256,
      fetchImpl: fetchMock,
      progressThrottleMs: 40,
      now: () => clockMs,
    });
    activeServices.push(service);

    const { browserWindow, sender, event } = createSenderHarness();
    const dispose = registerLocalLlamaResourcesIpc(service, () => browserWindow, trustedDocUrl);

    const directProgress: LocalLlamaDownloadProgress[] = [];
    const offDirect = service.subscribeProgress((progress) => directProgress.push(progress));

    const downloadHandler = getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD);
    const result = await downloadHandler(event);

    expect(result).toMatchObject({
      ok: true,
      status: {
        state: 'ready',
        weightsPresent: true,
        weightsPath: path.join(modelsDir, H2O_GGUF_FILENAME),
        totalBytes: fullPayload.byteLength,
        receivedBytes: fullPayload.byteLength,
        operationId: null,
      },
    });
    expect(sawPartDuringStream).toBe(true);
    expect(existsSync(service.partFilePath)).toBe(false);
    expect(readFileSync(service.weightsFilePath)).toEqual(fullPayload);

    // Verify throttled progress events and IPC forwarding
    expect(directProgress.length).toBeGreaterThanOrEqual(3);
    expect(directProgress[0]).toMatchObject({
      modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
      state: 'downloading',
      receivedBytes: 0,
      totalBytes: fullPayload.byteLength,
      percent: 0,
    });
    const midEvents = directProgress.filter(
      (item) => item.state === 'downloading' && item.receivedBytes > 0,
    );
    expect(midEvents.length).toBeGreaterThanOrEqual(1);
    for (const item of midEvents) {
      expect(item.totalBytes).toBe(fullPayload.byteLength);
      expect(item.percent).toBeGreaterThan(0);
      expect(item.percent).toBeLessThanOrEqual(100);
      expect(item.speedBytesPerSec).toBeGreaterThan(0);
    }
    const finalEvent = directProgress.at(-1)!;
    expect(finalEvent).toMatchObject({
      state: 'downloaded',
      receivedBytes: fullPayload.byteLength,
      totalBytes: fullPayload.byteLength,
      percent: 100,
    });
    expect(sender.send).toHaveBeenCalledTimes(directProgress.length);
    expect(sender.send).toHaveBeenLastCalledWith(
      LOCAL_LLAMA_RESOURCES_CHANNELS.PROGRESS_EVENT,
      finalEvent,
    );

    offDirect();
    dispose();
  });

  it('supports AbortController cancellation during download and cleans up temporary .part file', async () => {
    const root = makeTempDir();
    const modelsDir = path.join(root, 'models');

    let notifyFirstChunkWritten!: () => void;
    const firstChunkQueued = new Promise<void>((resolve) => {
      notifyFirstChunkWritten = resolve;
    });
    let observedFetchSignal: AbortSignal | undefined;

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      observedFetchSignal = init?.signal ?? undefined;
      let sentFirst = false;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(Buffer.from('PARTIAL-GGUF-BYTES-BEFORE-CANCEL'));
            notifyFirstChunkWritten();
            return;
          }
          await new Promise<void>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason ?? new Error('aborted')),
              { once: true },
            );
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': '1048576' },
      });
    });

    const service = new H2oResourceService({
      modelsDir,
      expectedBytes: 1048576,
      fetchImpl: fetchMock,
      progressThrottleMs: 0,
    });
    activeServices.push(service);

    const { browserWindow, event } = createSenderHarness();
    const dispose = registerLocalLlamaResourcesIpc(service, () => browserWindow, trustedDocUrl);

    const downloadPromise = getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD)(event);
    await firstChunkQueued;

    // Wait until status reflects active operationId and .part has been created on disk
    await vi.waitFor(async () => {
      const midStatus = await service.getStatus();
      expect(midStatus.state).toBe('downloading');
      expect(midStatus.operationId).toBeTruthy();
      expect(existsSync(service.partFilePath)).toBe(true);
    });

    const midStatus = await service.getStatus();

    // Mismatched operationId is rejected without aborting current download
    const mismatchCancel = await getRegisteredHandler(
      LOCAL_LLAMA_RESOURCES_CHANNELS.CANCEL_DOWNLOAD,
    )(event, { operationId: 'wrong-operation-id' });
    expect(mismatchCancel).toMatchObject({
      ok: false,
      error: 'download-operation-mismatch',
    });
    expect(observedFetchSignal?.aborted).toBe(false);

    // Matching operationId aborts, joins stream closure, and removes .part
    const cancelResult = await getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.CANCEL_DOWNLOAD)(
      event,
      { operationId: midStatus.operationId! },
    );
    const downloadResult = await downloadPromise;

    expect(observedFetchSignal?.aborted).toBe(true);
    expect(cancelResult).toMatchObject({
      ok: true,
      status: {
        state: 'missing',
        weightsPresent: false,
        operationId: null,
      },
    });
    expect(downloadResult).toMatchObject({
      ok: false,
      error: 'download-cancelled',
      status: {
        state: 'missing',
        weightsPresent: false,
      },
    });
    // Wave A1 (1A): valid partial bytes are preserved on cancel/interruption for HTTP Range resume; weights file is NOT published.
    expect(existsSync(service.partFilePath)).toBe(true);
    expect(existsSync(service.weightsFilePath)).toBe(false);

    dispose();
  });

  it('intercepts SHA-256 verification mismatch, deletes .part, and never publishes corrupted .gguf', async () => {
    const root = makeTempDir();
    const modelsDir = path.join(root, 'models');
    const tamperedBytes = Buffer.from('CORRUPTED-GGUF-STREAM');
    const expectedSha256 = 'f'.repeat(64);

    const fetchMock = vi.fn<typeof fetch>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(tamperedBytes);
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(tamperedBytes.byteLength) },
      });
    });

    const service = new H2oResourceService({
      modelsDir,
      expectedSha256,
      fetchImpl: fetchMock,
      progressThrottleMs: 0,
    });
    activeServices.push(service);

    const result = await service.download();
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toContain('sha256-mismatch');
    expect(result.status).toMatchObject({
      state: 'error',
      weightsPresent: false,
      weightsPath: null,
    });
    expect(existsSync(service.partFilePath)).toBe(false);
    expect(existsSync(service.weightsFilePath)).toBe(false);
  });

  it('manages load/unload lifecycle, exposes getDecisionRuntime(), and reports serverAvailable: false when runtime is absent', async () => {
    const root = makeTempDir();
    electronMocks.appState.appPath = root;
    electronMocks.appState.userData = root;
    const modelsDir = path.join(root, 'local-llama', 'models');
    const sharedResources = createLocalResources();

    // 1. Missing weights -> refuses load before touching runtime
    const unbundledService = new H2oResourceService({
      modelsDir,
      localResources: sharedResources,
    });
    activeServices.push(unbundledService);

    const missingWeightsLoad = await unbundledService.load();
    expect(missingWeightsLoad).toMatchObject({
      ok: false,
      status: { state: 'missing', weightsPresent: false },
    });
    expect(unbundledService.getDecisionRuntime()).toBeUndefined();

    // 2. Weights present, but production llama-server runtime is not bundled yet -> ok: false & serverAvailable: false
    const ggufPath = path.join(modelsDir, H2O_GGUF_FILENAME);
    rmSync(modelsDir, { recursive: true, force: true });
    writeFileSync(root + '/.keep', '');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(modelsDir, { recursive: true });
    writeFileSync(ggufPath, 'SYNTHETIC-GGUF-WEIGHTS');

    expect((await unbundledService.getStatus()).state).toBe('ready');
    const unbundledLoad = await unbundledService.load();
    expect(unbundledLoad.ok).toBe(false);
    if (unbundledLoad.ok) throw new Error('expected unbundled runtime failure');
    expect(unbundledLoad.error).toContain('manifest-missing');
    expect(unbundledLoad.status).toMatchObject({
      state: 'error',
      weightsPresent: true,
      serverAvailable: false,
    });
    expect(unbundledService.getDecisionRuntime()).toBeUndefined();

    // 3. Injected LocalLlamaOwner -> load transitions to loaded, exposes getDecisionRuntime(), unload closes owner
    const registration: LocalLlamaRegistration = {
      endpoint: 'http://127.0.0.1:38451/v1/systemone',
      modelRevision: 'h2o-rev-1',
      resourceIdentity: 'identity-1',
      epoch: 1,
      llama: {
        modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        serverRevision: LLAMA_DECISION_SOURCE_REVISION,
        questionTypes: ['noul', 'choice', 'score'],
        maxChoices: 255,
      },
    };
    const fakeOwner: H2oOwnerHandle = {
      open: vi.fn(async () => registration),
      close: vi.fn(async () => {}),
      assertSelection: vi.fn(),
      runDecision: vi.fn(async (_binding, signal, physical) =>
        physical(signal, { Authorization: 'Bearer private-loopback-token' }),
      ),
    };

    const ownedService = new H2oResourceService({
      modelsDir,
      acquireOwner: async () => ({ supplied: true, owner: fakeOwner }),
    });
    activeServices.push(ownedService);

    const { browserWindow, event } = createSenderHarness();
    const dispose = registerLocalLlamaResourcesIpc(
      ownedService,
      () => browserWindow,
      trustedDocUrl,
    );

    const loadRes = await getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.LOAD)(event);
    expect(loadRes).toMatchObject({
      ok: true,
      status: {
        state: 'loaded',
        serverAvailable: true,
        serverRevision: LLAMA_DECISION_SOURCE_REVISION,
        weightsPresent: true,
        endpoint: 'http://127.0.0.1:38451/v1/systemone',
        port: 38451,
      },
    });

    const runtime = ownedService.getDecisionRuntime();
    expect(runtime).toBe(fakeOwner);
    expect(ownedService.getActiveRegistration()).toEqual(registration);

    const decisionOut = await runtime!.runDecision(
      registration,
      new AbortController().signal,
      async (_sig, headers) => headers.Authorization,
    );
    expect(decisionOut).toBe('Bearer private-loopback-token');

    const unloadRes = await getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.UNLOAD)(event);
    expect(fakeOwner.close).toHaveBeenCalledTimes(1);
    expect(ownedService.getDecisionRuntime()).toBeUndefined();
    expect(ownedService.getActiveRegistration()).toBeUndefined();
    expect(unloadRes).toMatchObject({
      ok: true,
      status: {
        state: 'ready',
        weightsPresent: true,
        endpoint: null,
        port: null,
      },
    });

    dispose();
    await sharedResources.drain();
  });

  it('upserts MANAGED_LOCAL_DECISION_KEY_ID and binds defaultModel, classifier, evaluator, and optional stages via bindDefault', async () => {
    const root = makeTempDir();
    const modelsDir = path.join(root, 'models');

    let persistedConfig: ModelConfig = {
      keys: [
        {
          id: 'existing-cloud-key',
          name: 'Cloud Writer',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-cloud-secret',
          models: [
            {
              id: 'gpt-flagship',
              alias: 'Flagship Text',
              capability: 'text',
              enabled: true,
            },
          ],
        },
      ],
    };

    const configPort: H2oConfigPort = {
      readModelConfig: () => structuredClone(persistedConfig),
      writeModelConfig: vi.fn((next) => {
        // Validate against both strict and save schemas on every write!
        modelConfigSchema.parse(next);
        modelConfigSaveSchema.parse(next);
        persistedConfig = structuredClone(next);
      }),
    };

    const service = new H2oResourceService({
      modelsDir,
      configPort,
    });
    activeServices.push(service);

    const { browserWindow, event } = createSenderHarness();
    const dispose = registerLocalLlamaResourcesIpc(service, () => browserWindow, trustedDocUrl);

    // Default bindDefault() -> binds defaultModel + classifier + enables optional stages, leaves evaluator unbound
    const firstBind = await getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.BIND_DEFAULT)(
      event,
      undefined,
    );
    expect(firstBind).toMatchObject({
      ok: true,
      status: {
        boundAsDefaultDecision: true,
        boundAsClassifier: true,
        boundAsEvaluator: false,
      },
    });
    expect(persistedConfig.keys).toHaveLength(2);
    const managedKey = persistedConfig.keys.find((k) => k.id === MANAGED_LOCAL_DECISION_KEY_ID);
    expect(managedKey).toEqual({
      id: 'local-h2o-lightning-4b',
      name: '本地决策引擎 · H2O-Lightning-4B (Q4_K_M)',
      protocol: 'openai-compatible',
      providerTag: 'unmoderated',
      decision: {
        backend: 'llama-systemone',
        endpoint: 'http://127.0.0.1:38451/v1/systemone',
      },
      models: [
        {
          id: 'H2O-Lightning-4B-Q4_K_M',
          alias: 'H2O-Lightning-4B (Q4_K_M)',
          capability: 'decision',
          enabled: true,
        },
      ],
    });
    expect(persistedConfig.decisionRouting).toEqual({
      defaultModel: {
        keyId: 'local-h2o-lightning-4b',
        modelId: 'H2O-Lightning-4B-Q4_K_M',
      },
      lintClassify: { enabled: true },
      retrievalTriage: { enabled: true },
      worldGrounding: { enabled: true },
      visionTriage: { enabled: true },
    });
    expect(persistedConfig.enhancedGeneration?.classifier).toEqual({
      keyId: 'local-h2o-lightning-4b',
      modelId: 'H2O-Lightning-4B-Q4_K_M',
    });
    expect(persistedConfig.enhancedGeneration?.evaluator).toBeUndefined();

    // Second bindDefault({ bindEvaluator: true }) -> idempotently updates existing key & binds evaluator too
    const secondBind = await getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.BIND_DEFAULT)(
      event,
      { bindEvaluator: true },
    );
    expect(secondBind).toMatchObject({
      ok: true,
      status: {
        boundAsDefaultDecision: true,
        boundAsClassifier: true,
        boundAsEvaluator: true,
      },
    });
    expect(persistedConfig.keys).toHaveLength(2);
    expect(persistedConfig.enhancedGeneration?.evaluator).toEqual({
      keyId: 'local-h2o-lightning-4b',
      modelId: 'H2O-Lightning-4B-Q4_K_M',
    });

    dispose();
  });

  it('rejects untrusted senders, invalid payloads, and untrusted progress targets, and cleans up all 7 handlers on dispose', () => {
    const progressCallbacks: Array<(progress: LocalLlamaDownloadProgress) => void> = [];
    const unsubscribeSpy = vi.fn();
    const mockService: LocalLlamaResourcesIpcService = {
      getStatus: vi.fn(),
      download: vi.fn(),
      downloadRuntime: vi.fn(),
      cancelDownload: vi.fn(),
      load: vi.fn(),
      unload: vi.fn(),
      bindDefault: vi.fn(),
      subscribeProgress: vi.fn((listener) => {
        progressCallbacks.push(listener);
        return unsubscribeSpy;
      }),
    };

    const { state, mainFrame, sender, browserWindow, event } = createSenderHarness();
    const dispose = registerLocalLlamaResourcesIpc(mockService, () => browserWindow, trustedDocUrl);

    const invokeChannels = [
      LOCAL_LLAMA_RESOURCES_CHANNELS.GET_STATUS,
      LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD,
      LOCAL_LLAMA_RESOURCES_CHANNELS.CANCEL_DOWNLOAD,
      LOCAL_LLAMA_RESOURCES_CHANNELS.LOAD,
      LOCAL_LLAMA_RESOURCES_CHANNELS.UNLOAD,
      LOCAL_LLAMA_RESOURCES_CHANNELS.BIND_DEFAULT,
    ] as const;

    const wrongFrameEvent = {
      ...event,
      senderFrame: { url: state.frameUrl },
    } as unknown as IpcMainInvokeEvent;
    const wrongSenderEvent = {
      ...event,
      sender: { mainFrame, getURL: () => state.contentsUrl, isDestroyed: () => false },
    } as unknown as IpcMainInvokeEvent;

    for (const ch of invokeChannels) {
      const fn = getRegisteredHandler(ch);
      expect(() => fn(wrongFrameEvent)).toThrow('local-llama-resources/untrusted-sender');
      expect(() => fn(wrongSenderEvent)).toThrow('local-llama-resources/untrusted-sender');
    }

    // DOWNLOAD_RUNTIME uses registerGuardedIpc (mainFrameOnly + strict Zod + assertSender)
    const dlRuntimeFn = getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD_RUNTIME);
    expect(() => dlRuntimeFn(wrongFrameEvent)).toThrow('native IPC: untrusted-frame');
    expect(() => dlRuntimeFn(wrongSenderEvent)).toThrow('local-llama-resources/untrusted-sender');
    expect(() => dlRuntimeFn(event, { url: 'https://evil.example/llama.zip' })).toThrow(
      'validation-failed',
    );

    state.frameUrl = 'https://evil.example.org/phish';
    expect(() => getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD)(event)).toThrow(
      'local-llama-resources/untrusted-sender',
    );
    expect(() => dlRuntimeFn(event)).toThrow('local-llama-resources/untrusted-sender');
    state.frameUrl = `${trustedDocUrl}#settings`;

    state.contentsUrl = 'https://evil.example.org/phish';
    expect(() => getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.LOAD)(event)).toThrow(
      'local-llama-resources/untrusted-sender',
    );
    state.contentsUrl = `${trustedDocUrl}#settings`;

    state.windowDestroyed = true;
    expect(() => getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.GET_STATUS)(event)).toThrow(
      'local-llama-resources/untrusted-sender',
    );
    state.windowDestroyed = false;

    state.senderDestroyed = true;
    expect(() => getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.UNLOAD)(event)).toThrow(
      'local-llama-resources/untrusted-sender',
    );
    state.senderDestroyed = false;

    // Strict payload rejection before calling service
    expect(() =>
      getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD)(event, {
        url: 'https://evil.example/payload.gguf',
      }),
    ).toThrow('local-llama-resources/invalid-arguments');
    expect(() =>
      getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.CANCEL_DOWNLOAD)(event, {
        operationId: '   ',
      }),
    ).toThrow();
    expect(() =>
      getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.CANCEL_DOWNLOAD)(event, {
        operationId: 'op-1',
        extra: 'bad',
      }),
    ).toThrow();
    expect(() =>
      getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.BIND_DEFAULT)(event, {
        bindEvaluator: true,
        injectedPath: 'C:/outside',
      }),
    ).toThrow();

    expect(mockService.getStatus).not.toHaveBeenCalled();
    expect(mockService.download).not.toHaveBeenCalled();
    expect(mockService.downloadRuntime).not.toHaveBeenCalled();
    expect(mockService.cancelDownload).not.toHaveBeenCalled();
    expect(mockService.load).not.toHaveBeenCalled();
    expect(mockService.unload).not.toHaveBeenCalled();
    expect(mockService.bindDefault).not.toHaveBeenCalled();

    // Progress broadcast only reaches live trusted document
    const emit = progressCallbacks.at(-1)!;
    const sampleProgress: LocalLlamaDownloadProgress = {
      operationId: 'op-progress-1',
      modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
      state: 'downloading',
      receivedBytes: 512,
      totalBytes: 1024,
      percent: 50,
      speedBytesPerSec: 2048,
    };
    emit(sampleProgress);
    expect(sender.send).toHaveBeenCalledExactlyOnceWith(
      LOCAL_LLAMA_RESOURCES_CHANNELS.PROGRESS_EVENT,
      sampleProgress,
    );

    state.contentsUrl = 'https://external.example/';
    emit(sampleProgress);
    state.contentsUrl = `${trustedDocUrl}#settings`;
    state.windowDestroyed = true;
    emit(sampleProgress);
    state.windowDestroyed = false;
    expect(sender.send).toHaveBeenCalledTimes(1);

    // Malformed rendererDocumentUrl refuses everything
    const disposeMalformed = registerLocalLlamaResourcesIpc(
      mockService,
      () => browserWindow,
      'not-a-valid-url',
    );
    expect(() => getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.GET_STATUS)(event)).toThrow(
      'local-llama-resources/untrusted-sender',
    );
    disposeMalformed();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);

    electronMocks.ipcMain.removeHandler.mockClear();
    dispose();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(2);
    expect(electronMocks.ipcMain.removeHandler.mock.calls.map((row) => row[0])).toEqual([
      LOCAL_LLAMA_RESOURCES_CHANNELS.GET_STATUS,
      LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD,
      LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD_RUNTIME,
      LOCAL_LLAMA_RESOURCES_CHANNELS.CANCEL_DOWNLOAD,
      LOCAL_LLAMA_RESOURCES_CHANNELS.LOAD,
      LOCAL_LLAMA_RESOURCES_CHANNELS.UNLOAD,
      LOCAL_LLAMA_RESOURCES_CHANNELS.BIND_DEFAULT,
    ]);
  });

  it('guards concurrent downloads, idle cancel, download-while-loaded, enableOptionalStages:false, and close() cleanup', async () => {
    const root = makeTempDir();
    const modelsDir = path.join(root, 'models');
    let persistedConfig: ModelConfig = { keys: [] };

    let notifyStreamStarted!: () => void;
    const streamStarted = new Promise<void>((resolve) => {
      notifyStreamStarted = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      let emitted = false;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!emitted) {
            emitted = true;
            controller.enqueue(Buffer.from('INFLIGHT-GGUF-PART'));
            notifyStreamStarted();
            return;
          }
          await new Promise<void>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason ?? new Error('aborted')),
              { once: true },
            );
          });
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-length': '4096' } });
    });

    const service = new H2oResourceService({
      modelsDir,
      expectedBytes: 4096,
      fetchImpl: fetchMock,
      progressThrottleMs: 0,
      configPort: {
        readModelConfig: () => structuredClone(persistedConfig),
        writeModelConfig: (next) => {
          modelConfigSchema.parse(next);
          modelConfigSaveSchema.parse(next);
          persistedConfig = structuredClone(next);
        },
      },
    });
    activeServices.push(service);

    // Idle cancelDownload returns download-not-active
    const idleCancel = await service.cancelDownload();
    expect(idleCancel).toMatchObject({ ok: false, error: 'download-not-active' });

    // Respects enableOptionalStages: false & bindClassifier: false
    const minimalBind = await service.bindDefault({
      bindDefaultDecision: true,
      bindClassifier: false,
      bindEvaluator: false,
      enableOptionalStages: false,
    });
    expect(minimalBind).toMatchObject({
      ok: true,
      status: {
        boundAsDefaultDecision: true,
        boundAsClassifier: false,
        boundAsEvaluator: false,
      },
    });
    expect(persistedConfig.decisionRouting).toEqual({
      defaultModel: {
        keyId: MANAGED_LOCAL_DECISION_KEY_ID,
        modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
      },
      lintClassify: { enabled: false },
      retrievalTriage: { enabled: false },
      worldGrounding: { enabled: false },
      visionTriage: { enabled: false },
    });

    // Concurrent download returns download-already-in-progress without second fetch
    const firstDownload = service.download();
    await streamStarted;
    const secondDownload = await service.download();
    expect(secondDownload).toMatchObject({ ok: false, error: 'download-already-in-progress' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // close() aborts in-flight download and preserves valid .part for HTTP Range resume
    await service.close();
    const firstResult = await firstDownload;
    expect(firstResult).toMatchObject({ ok: false, error: 'download-cancelled' });
    expect(existsSync(service.partFilePath)).toBe(true);
  });

  it('prioritizes hf-mirror.com and automatically falls back to huggingface.co on mirror failure', async () => {
    expect(resolveH2oDownloadUrls(undefined, {})).toEqual([
      HF_MIRROR_H2O_GGUF_URL,
      DEFAULT_H2O_GGUF_URL,
    ]);

    const root = makeTempDir();
    const modelsDir = path.join(root, 'models');
    const payload = Buffer.from('GGUF\x03\x00\x00\x00H2O-MIRROR-FALLBACK');
    const attemptedUrls: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      attemptedUrls.push(url);
      if (url === HF_MIRROR_H2O_GGUF_URL) {
        return new Response('mirror gateway timeout', { status: 502 });
      }
      return new Response(payload, {
        status: 200,
        headers: { 'content-length': String(payload.byteLength) },
      });
    });

    const service = new H2oResourceService({
      modelsDir,
      env: {},
      expectedSha256: createHash('sha256').update(payload).digest('hex'),
      expectedBytes: payload.byteLength,
      fetchImpl: fetchMock,
    });
    activeServices.push(service);

    const res = await service.download();
    expect(res.ok).toBe(true);
    expect(attemptedUrls).toEqual([HF_MIRROR_H2O_GGUF_URL, DEFAULT_H2O_GGUF_URL]);
    expect(readFileSync(service.weightsFilePath)).toEqual(payload);
  });

  it('validates GGUF magic on local file import, registers imported-gguf.json, and auto-enables unconfigured slots without overwriting user cloud choices', async () => {
    const root = makeTempDir();
    const modelsDir = path.join(root, 'models');

    const badFile = path.join(root, 'not-a-gguf.gguf');
    writeFileSync(badFile, Buffer.concat([Buffer.from('NOTG-INVALID-HEADER'), Buffer.alloc(96)]));

    const validFile = path.join(root, 'custom-h2o.gguf');
    const validPayload = Buffer.concat([
      Buffer.from('GGUF\x03\x00\x00\x00CUSTOM-LOCAL-WEIGHTS'),
      Buffer.alloc(96),
    ]);
    writeFileSync(validFile, validPayload);

    let persistedConfig: ModelConfig = {
      keys: [
        {
          id: 'user-cloud-judge',
          name: 'Cloud Judge',
          protocol: 'openai-compatible',
          apiKey: 'sk-cloud',
          decision: { backend: 'google-decisions', endpoint: 'https://judge.example/v1' },
          models: [
            {
              id: 'cloud-judge-v1',
              alias: 'Cloud Judge v1',
              capability: 'decision',
              enabled: true,
            },
          ],
        },
      ],
      enhancedGeneration: {
        manualEnabled: false,
        r18TagDirectTrigger: false,
        executionMode: 'tvd',
        sexAuto: { enabled: false, threshold: 'S4' },
        violenceAuto: { enabled: false, threshold: 'V3' },
        postGenerationTagging: false,
        safetyRefusalFallback: false,
        refusalSameModelRetries: 1,
        evaluator: { keyId: 'user-cloud-judge', modelId: 'cloud-judge-v1' },
        taggedRetry: { enabled: false },
        tvdModel: { mode: 'original' },
        rubricVersion: 'closure-content-v1',
      },
    };

    let selectedSourcePath = badFile;
    const service = new H2oResourceService({
      modelsDir,
      pickGgufFile: async () => selectedSourcePath,
      configPort: {
        readModelConfig: () => structuredClone(persistedConfig),
        writeModelConfig: (next) => {
          modelConfigSchema.parse(next);
          modelConfigSaveSchema.parse(next);
          persistedConfig = structuredClone(next);
        },
      },
    });
    activeServices.push(service);

    const { browserWindow, event } = createSenderHarness();
    const dispose = registerLocalLlamaResourcesIpc(service, () => browserWindow, trustedDocUrl);
    const bindHandler = getRegisteredHandler(LOCAL_LLAMA_RESOURCES_CHANNELS.BIND_DEFAULT);

    // 1. Invalid GGUF magic rejected cleanly
    const rejected = await bindHandler(event, { importLocalGguf: true });
    expect(rejected).toMatchObject({ ok: false, error: 'local-llama:invalid-gguf-magic' });
    expect(existsSync(service.weightsFilePath)).toBe(false);

    // 2. Valid GGUF imported via IPC, auto-binds unconfigured defaultModel & classifier while preserving user's cloud evaluator!
    selectedSourcePath = validFile;
    const imported = await bindHandler(event, { importLocalGguf: true });
    expect(imported).toMatchObject({
      ok: true,
      status: {
        weightsPresent: true,
        boundAsDefaultDecision: true,
        boundAsClassifier: true,
        boundAsEvaluator: false,
      },
    });
    expect(readFileSync(service.weightsFilePath)).toEqual(validPayload);
    expect(existsSync(path.join(modelsDir, 'imported-gguf.json'))).toBe(true);
    expect(persistedConfig.decisionRouting?.defaultModel).toEqual({
      keyId: MANAGED_LOCAL_DECISION_KEY_ID,
      modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
    });
    expect(persistedConfig.enhancedGeneration?.classifier).toEqual({
      keyId: MANAGED_LOCAL_DECISION_KEY_ID,
      modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
    });
    // User's explicit cloud evaluator MUST NOT be overwritten!
    expect(persistedConfig.enhancedGeneration?.evaluator).toEqual({
      keyId: 'user-cloud-judge',
      modelId: 'cloud-judge-v1',
    });

    // 3. admitLocalLlamaResources admits imported GGUF when allowImportedModel: true even when catalog digest differs
    const bundleRoot = path.join(root, 'bundle');
    const runtimeDir = path.join(bundleRoot, 'runtime');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(runtimeDir, { recursive: true });
    const bundledServer = path.join(runtimeDir, 'llama-server.exe');
    const serverBytes = Buffer.from('server-bytes');
    const licenseBytes = Buffer.from('MIT-license-text');
    writeFileSync(bundledServer, serverBytes);
    writeFileSync(path.join(runtimeDir, 'LICENSE.txt'), licenseBytes);
    const manifestPath = path.join(bundleRoot, 'catalog.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        serverRevision: LLAMA_DECISION_SOURCE_REVISION,
        buildId: 'test-build-1',
        target: {
          platform: process.platform,
          arch: process.arch,
          backend: 'cpu',
        },
        executable: 'llama-server.exe',
        runtimeLicense: 'LICENSE.txt',
        runtimeFiles: [
          {
            path: 'llama-server.exe',
            bytes: serverBytes.byteLength,
            sha256: createHash('sha256').update(serverBytes).digest('hex'),
          },
          {
            path: 'LICENSE.txt',
            bytes: licenseBytes.byteLength,
            sha256: createHash('sha256').update(licenseBytes).digest('hex'),
          },
        ],
        model: {
          id: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
          revision: 'official-rev-1',
          gguf: H2O_GGUF_FILENAME,
          license: 'MODEL-LICENSE.txt',
          files: [
            { path: H2O_GGUF_FILENAME, bytes: 128, sha256: 'f'.repeat(64) },
            { path: 'MODEL-LICENSE.txt', bytes: 16, sha256: 'e'.repeat(64) },
          ],
          questionTypes: ['noul', 'choice', 'score'],
          maxChoices: 16,
          noBatching: true,
        },
        port: 38451,
        contextSize: 4096,
        threads: 4,
        gpuLayers: 0,
      }),
    );
    await expect(
      admitLocalLlamaResources({
        manifestPath,
        runtimeRoot: runtimeDir,
        modelRoot: modelsDir,
      }),
    ).rejects.toMatchObject({ code: 'model-digest-mismatch' });

    const admitted = await admitLocalLlamaResources(
      {
        manifestPath,
        runtimeRoot: runtimeDir,
        modelRoot: modelsDir,
      },
      undefined,
      { allowImportedModel: true },
    );
    expect(admitted.modelPath).toBe(service.weightsFilePath);
    expect(admitted.executable).toBe(bundledServer);

    dispose();
  });

  it('uses case-sensitive remote filename h2o-lightning-4b-Q4_K_M.gguf, routes default download via electron.net.fetch, rejects non-GGUF HTML mirrors, and keeps ready status when bundled runtime is absent', async () => {
    expect(H2O_REMOTE_GGUF_FILENAME).toBe('h2o-lightning-4b-Q4_K_M.gguf');
    expect(HF_MIRROR_H2O_GGUF_URL).toBe(
      'https://hf-mirror.com/h2oai/h2o-lightning-4b-gguf/resolve/main/h2o-lightning-4b-Q4_K_M.gguf',
    );
    expect(DEFAULT_H2O_GGUF_URL).toBe(
      'https://huggingface.co/h2oai/h2o-lightning-4b-gguf/resolve/main/h2o-lightning-4b-Q4_K_M.gguf',
    );

    const root = makeTempDir();
    electronMocks.appState.appPath = root;
    electronMocks.appState.userData = root;
    const modelsDir = path.join(root, 'local-llama', 'models');
    const sharedResources = createLocalResources();
    let persistedConfig: ModelConfig = { keys: [] };

    const validGguf = Buffer.concat([
      Buffer.from('GGUF\x03\x00\x00\x00H2O-NET-FETCH-OK'),
      Buffer.alloc(64),
    ]);
    const attemptedUrls: string[] = [];

    electronMocks.netFetch = vi.fn(async (input, init) => {
      const url = String(input);
      attemptedUrls.push(url);
      expect(init?.bypassCustomProtocolHandlers).toBe(true);
      expect(init?.redirect).toBe('manual');
      if (url === HF_MIRROR_H2O_GGUF_URL) {
        // Primary mirror returns an HTML error page with 200 -> must be rejected as invalid-gguf-magic and fall back
        const html = Buffer.from('<html><body>mirror maintenance</body></html>');
        return new Response(html, {
          status: 200,
          headers: { 'content-length': String(html.byteLength) },
        });
      }
      return new Response(validGguf, {
        status: 200,
        headers: { 'content-length': String(validGguf.byteLength) },
      });
    });

    // No fetchImpl passed -> defaults to systemFetch -> electron.net.fetch
    const service = new H2oResourceService({
      modelsDir,
      env: {},
      expectedSha256: createHash('sha256').update(validGguf).digest('hex'),
      expectedBytes: validGguf.byteLength,
      urlGuard: async () => {},
      localResources: sharedResources,
      autoEnableWhenUnconfigured: true,
      configPort: {
        readModelConfig: () => structuredClone(persistedConfig),
        writeModelConfig: (next) => {
          modelConfigSchema.parse(next);
          modelConfigSaveSchema.parse(next);
          persistedConfig = structuredClone(next);
        },
      },
    });
    activeServices.push(service);

    const dlRes = await service.download();
    expect(dlRes.ok).toBe(true);
    expect(attemptedUrls).toEqual([HF_MIRROR_H2O_GGUF_URL, DEFAULT_H2O_GGUF_URL]);
    // Unbundled llama-server runtime must NOT poison download success into state='error'
    expect(dlRes.status).toMatchObject({
      state: 'ready',
      weightsPresent: true,
      serverAvailable: false,
      boundAsDefaultDecision: true,
      boundAsClassifier: true,
    });
    expect(dlRes.status?.error).toBeUndefined();
    expect(readFileSync(service.weightsFilePath)).toEqual(validGguf);

    // Import local .gguf with unbundled llama-server runtime also stays state='ready' (not 'error')
    const importSource = path.join(root, 'user-supplied.gguf');
    const importedBytes = Buffer.concat([
      Buffer.from('GGUF\x03\x00\x00\x00IMPORT-READY'),
      Buffer.alloc(64),
    ]);
    writeFileSync(importSource, importedBytes);
    const importService = new H2oResourceService({
      modelsDir: path.join(root, 'local-llama', 'models-import'),
      localResources: sharedResources,
      autoEnableWhenUnconfigured: true,
      pickGgufFile: async () => importSource,
      configPort: {
        readModelConfig: () => structuredClone(persistedConfig),
        writeModelConfig: (next) => {
          modelConfigSchema.parse(next);
          modelConfigSaveSchema.parse(next);
          persistedConfig = structuredClone(next);
        },
      },
    });
    activeServices.push(importService);

    const importRes = await importService.importLocalGguf();
    expect(importRes.ok).toBe(true);
    expect(importRes.status).toMatchObject({
      state: 'ready',
      weightsPresent: true,
      serverAvailable: false,
    });
    expect(importRes.status?.error).toBeUndefined();

    await sharedResources.drain();
  });

  it('pins official ggml-org/llama.cpp b12676 win-cpu-x64 release, verifies SHA-256 + domain allowlist + ZipSlip rejection, installs into userData/local-llama, and admits pre-existing GGUF', async () => {
    expect(OFFICIAL_LLAMA_RUNTIME_WIN32_X64).toMatchObject({
      tag: 'b12676',
      buildId: 'ggml-org/llama.cpp@b12676',
      assetName: 'llama-b12676-bin-win-cpu-x64.zip',
      url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-win-cpu-x64.zip',
      expectedBytes: 25_216_675,
      expectedSha256: 'fdf78a3924fe92ccfb24af58544a6dccbc1feeb0587e77fca9ec3bef6737086c',
      target: { platform: 'win32', arch: 'x64', backend: 'cpu' },
      executableName: 'llama-server.exe',
    });
    expect(LLAMA_RUNTIME_ALLOWED_DOMAINS).toEqual(['github.com']);
    expect(LLAMA_RUNTIME_REDIRECT_ALLOWED_DOMAINS).toEqual(
      expect.arrayContaining([
        'objects.githubusercontent.com',
        'release-assets.githubusercontent.com',
      ]),
    );

    const root = makeTempDir('h2o-runtime-dl-');
    electronMocks.appState.appPath = path.join(root, 'app');
    electronMocks.appState.userData = path.join(root, 'userData');
    const localLlamaBase = path.join(electronMocks.appState.userData, 'local-llama');
    const modelsDir = path.join(localLlamaBase, 'models');
    mkdirSync(modelsDir, { recursive: true });

    // Pre-existing valid GGUF weights on disk (without imported-gguf.json yet!) -> must be preserved without re-downloading.
    const existingGguf = Buffer.concat([
      Buffer.from('GGUF\x03\x00\x00\x00EXISTING-USER-GGUF'),
      Buffer.alloc(128),
    ]);
    writeFileSync(path.join(modelsDir, H2O_GGUF_FILENAME), existingGguf);

    const zip = new JSZip();
    const exeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
    const exePayload =
      process.platform === 'linux'
        ? Buffer.concat([
            Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
            Buffer.from('SYNTHETIC-LLAMA-SERVER'),
          ])
        : Buffer.from('MZ-SYNTHETIC-LLAMA-SERVER');
    zip.file(exeName, exePayload);
    zip.file('llama.dll', Buffer.from('SYNTHETIC-LLAMA-DLL'));
    zip.file('LICENSE-LLVM-OpenMP', Buffer.from('Apache-2.0 WITH LLVM-exception'));
    const validZipBytes = Uint8Array.from(await zip.generateAsync({ type: 'uint8array' }));
    const validZipSha = createHash('sha256').update(validZipBytes).digest('hex');

    const testArtifact = {
      tag: 'b12676',
      buildId: 'ggml-org/llama.cpp@b12676',
      assetName: 'llama-b12676-bin-win-cpu-x64.zip',
      url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-win-cpu-x64.zip',
      expectedBytes: validZipBytes.byteLength,
      expectedSha256: validZipSha,
      target: {
        platform: process.platform as 'win32' | 'linux' | 'darwin',
        arch: process.arch as 'x64' | 'arm64',
        backend: 'cpu' as const,
      },
      executableName: exeName,
    };

    const noopGuard = async () => {};

    // 1. Tampered archive SHA-256 mismatch is rejected fail-closed with zero leftover files.
    await expect(
      downloadLlamaRuntime({
        baseDir: localLlamaBase,
        modelsDir,
        artifact: { ...testArtifact, expectedSha256: 'a'.repeat(64) },
        guard: noopGuard,
        fetchFn: async () =>
          new Response(validZipBytes, {
            status: 200,
            headers: { 'content-length': String(validZipBytes.byteLength) },
          }),
      }),
    ).rejects.toThrow(/SHA-256 mismatch/i);
    expect(existsSync(path.join(localLlamaBase, 'runtime'))).toBe(false);
    expect(existsSync(path.join(localLlamaBase, 'catalog.json'))).toBe(false);
    expect(
      readdirSync(localLlamaBase).filter((name) => name.startsWith('.runtime-staging')),
    ).toEqual([]);

    // 2. Untrusted redirect domain is blocked fail-closed.
    await expect(
      downloadLlamaRuntime({
        baseDir: localLlamaBase,
        modelsDir,
        artifact: testArtifact,
        guard: noopGuard,
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example.com/llama.zip' },
          }),
      }),
    ).rejects.toThrow(/not in the trusted domain allowlist/i);

    // 3. ZipSlip archive is rejected before any file is published.
    const slipZip = new JSZip();
    slipZip.file('../escape.dll', Buffer.from('EVIL'));
    slipZip.file(exeName, Buffer.from('MZ'));
    const slipBytes = Uint8Array.from(await slipZip.generateAsync({ type: 'uint8array' }));
    const slipSha = createHash('sha256').update(slipBytes).digest('hex');
    await expect(
      downloadLlamaRuntime({
        baseDir: localLlamaBase,
        modelsDir,
        artifact: { ...testArtifact, expectedSha256: slipSha, expectedBytes: slipBytes.byteLength },
        guard: noopGuard,
        fetchFn: async () =>
          new Response(slipBytes, {
            status: 200,
            headers: { 'content-length': String(slipBytes.byteLength) },
          }),
      }),
    ).rejects.toThrow(/越界路径/);
    expect(existsSync(path.join(localLlamaBase, 'runtime'))).toBe(false);
    expect(
      readdirSync(localLlamaBase).filter((name) => name.startsWith('.runtime-staging')),
    ).toEqual([]);

    // 4. Full service downloadRuntime() via IPC with GitHub -> release-assets redirect, progress broadcast, and production admission!
    const sharedResources = createLocalResources();
    let persistedConfig: ModelConfig = { keys: [] };
    const fetchWithRedirect = vi.fn(async (url: string) => {
      if (url.startsWith('https://github.com/')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://release-assets.githubusercontent.com/llama-b12676.zip' },
        });
      }
      expect(url).toBe('https://release-assets.githubusercontent.com/llama-b12676.zip');
      return new Response(validZipBytes, {
        status: 200,
        headers: { 'content-length': String(validZipBytes.byteLength) },
      });
    });

    const service = new H2oResourceService({
      modelsDir,
      localResources: sharedResources,
      autoEnableWhenUnconfigured: true,
      progressThrottleMs: 0,
      configPort: {
        readModelConfig: () => structuredClone(persistedConfig),
        writeModelConfig: (next) => {
          modelConfigSchema.parse(next);
          modelConfigSaveSchema.parse(next);
          persistedConfig = structuredClone(next);
        },
      },
      downloadRuntimeImpl: (opts) =>
        downloadLlamaRuntime({
          ...opts,
          artifact: testArtifact,
          guard: noopGuard,
          fetchFn: fetchWithRedirect,
        }),
    });
    activeServices.push(service);

    // Before runtime download: getStatus immediately reports serverAvailable: false (zero network / zero spawn).
    const beforeStatus = await service.getStatus();
    expect(beforeStatus).toMatchObject({
      state: 'ready',
      weightsPresent: true,
      serverAvailable: false,
    });

    const progressEvents: LocalLlamaDownloadProgress[] = [];
    const offProgress = service.subscribeProgress((p) => progressEvents.push(p));

    const { browserWindow, event } = createSenderHarness();
    const dispose = registerLocalLlamaResourcesIpc(service, () => browserWindow, trustedDocUrl);

    const dlRuntimeRes = await getRegisteredHandler(
      LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD_RUNTIME,
    )(event);
    expect(dlRuntimeRes).toMatchObject({
      ok: true,
      status: {
        state: 'ready',
        weightsPresent: true,
        serverAvailable: true,
        boundAsDefaultDecision: true,
        boundAsClassifier: true,
      },
    });
    expect(
      progressEvents.some((e) => e.downloadKind === 'runtime' && e.state === 'downloading'),
    ).toBe(true);
    expect(progressEvents.at(-1)).toMatchObject({
      downloadKind: 'runtime',
      state: 'ready',
      percent: 100,
    });
    expect(existsSync(path.join(localLlamaBase, 'catalog.json'))).toBe(true);
    const extractedExePath = path.join(localLlamaBase, 'runtime', exeName);
    expect(existsSync(extractedExePath)).toBe(true);
    if (process.platform !== 'win32') {
      const { statSync } = await import('node:fs');
      expect(statSync(extractedExePath).mode & 0o111).not.toBe(0);
    }
    expect(existsSync(path.join(modelsDir, 'imported-gguf.json'))).toBe(true);
    expect(
      readdirSync(localLlamaBase).filter((name) => name.startsWith('.runtime-staging')),
    ).toEqual([]);

    // Now createProductionLocalLlama admits the user-downloaded runtime + pre-existing GGUF with full SHA-256 verification!
    const supplied = await createProductionLocalLlama(sharedResources);
    expect(supplied.supplied).toBe(true);
    if (supplied.supplied) {
      await supplied.owner.close();
    }

    offProgress();
    dispose();
    await sharedResources.drain();
  });

  it('supports cancelDownload during downloadRuntime and cleans up staging files without setting serverAvailable', async () => {
    const root = makeTempDir('h2o-runtime-cancel-');
    electronMocks.appState.appPath = path.join(root, 'app');
    electronMocks.appState.userData = path.join(root, 'userData');
    const localLlamaBase = path.join(electronMocks.appState.userData, 'local-llama');
    const modelsDir = path.join(localLlamaBase, 'models');
    mkdirSync(modelsDir, { recursive: true });
    writeFileSync(
      path.join(modelsDir, H2O_GGUF_FILENAME),
      Buffer.concat([Buffer.from('GGUF\x03\x00\x00\x00'), Buffer.alloc(64)]),
    );

    const sharedResources = createLocalResources();
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const service = new H2oResourceService({
      modelsDir,
      localResources: sharedResources,
      progressThrottleMs: 0,
      downloadRuntimeImpl: async (opts) => {
        opts.onProgress?.(1024, 4096);
        startedResolve();
        await new Promise<never>((_resolve, reject) => {
          opts.signal?.addEventListener(
            'abort',
            () => reject(opts.signal?.reason ?? new Error('aborted')),
            {
              once: true,
            },
          );
        });
        throw new Error('unreachable');
      },
    });
    activeServices.push(service);

    const dlPromise = service.downloadRuntime();
    await started;
    const midStatus = await service.getStatus();
    expect(midStatus).toMatchObject({
      state: 'downloading',
      downloadKind: 'runtime',
    });
    expect(midStatus.operationId).toBeTruthy();

    const cancelRes = await service.cancelDownload({ operationId: midStatus.operationId! });
    const dlRes = await dlPromise;
    expect(cancelRes).toMatchObject({
      ok: true,
      status: {
        state: 'ready',
        weightsPresent: true,
        serverAvailable: false,
        operationId: null,
      },
    });
    expect(dlRes).toMatchObject({
      ok: false,
      error: 'download-cancelled',
      status: {
        state: 'ready',
        weightsPresent: true,
        serverAvailable: false,
      },
    });
    expect(existsSync(path.join(localLlamaBase, 'runtime'))).toBe(false);
    expect(existsSync(path.join(localLlamaBase, 'catalog.json'))).toBe(false);
    await sharedResources.drain();
  });
});
