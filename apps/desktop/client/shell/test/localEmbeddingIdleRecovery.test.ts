import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Provide a calibrated CPU runtime catalog entry for the active host platform/arch so
// idle-unload recovery, fail-closed error handling, and cooldown backoff run identically
// on Linux/macOS CI runners where native ORT targets are intentionally uncalibrated.
vi.mock(
  '@closure/pi-runtime-host/model/localEmbedding/owner/runtimeCatalog',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@closure/pi-runtime-host/model/localEmbedding/owner/runtimeCatalog')
      >();
    const calibrated = {
      platform: process.platform as 'win32' | 'linux' | 'darwin',
      arch: process.arch as 'x64' | 'arm64',
      targetKey: `${process.platform}-${process.arch}` as never,
      entry: actual.EMBEDDING_RUNTIME_ENTRY,
      files: [{ path: actual.EMBEDDING_RUNTIME_ENTRY, size: 1, sha256: '0'.repeat(64) }],
      missingArtifacts: [],
      checksumCalibrated: true,
    };
    return {
      ...actual,
      getEmbeddingRuntimeCatalogs: () => [calibrated],
      getEmbeddingRuntimeCatalog: () => calibrated,
      isRuntimeClosureAvailable: () => true,
    };
  },
);
import { createLocalResources } from '@closure/shell-core/core/localResources';
import * as loggerMod from '@closure/shell-core/logger';
import * as dbMod from '@closure/storage-engine/db';
import { SdkNwmConfiguration } from '@closure/storage-engine/graphRag/configuration';
import { SDK_NWM_ENGINE_VERSION } from '@closure/shared-contracts/server';
import {
  createRecipe,
  describeEmbeddingRecipe,
} from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { LocalEmbeddingError } from '@closure/pi-runtime-host/model/localEmbedding/types';
import {
  vectorDigest,
  vectorPayloadKey,
  type VectorBinding,
  type VectorPayload,
} from '@closure/storage-engine/db/vectorStore';
import {
  closeVectorIntegration,
  hasCurrentVectorProjection,
  installVectorIntegration,
  VECTOR_POLICIES,
  type VectorIntegrationOwner,
} from '../main/db/vectorIntegration';
import { SdkNwmApplication } from '../main/graphRag/application';
import { EmbeddingSettings } from '../main/model/embeddingSettings';
import { RerankerResources } from '../main/model/rerankerResources';

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows file lock during teardown.
    }
  }
});

describe('Local embedding idle-unload recovery (SDK-NWM + Reranker)', () => {
  it('recovers SdkNwmApplication, EmbeddingSettings rerank acquisition, and RerankerResources cleanly after local-embedding idle unload', async () => {
    const dir = makeTempDir('closure-idle-recovery-');
    const resources = createLocalResources();

    // 1. SdkNwmApplication: post-idle embeddingChanged() (non-explicit stop) recovers transparently on next withProject.
    const makeOwner = (rev: string) =>
      ({
        provider: {
          descriptor: { model: 'EmbeddingGemma 2', recipeId: 'recipe-local', dimension: 768 },
          embed: vi.fn(),
        },
        selectionRevision: rev,
        assertCurrent: vi.fn(),
      }) as unknown as VectorIntegrationOwner;
    let published: VectorIntegrationOwner | undefined = makeOwner('rev-1');
    let runtimeStarts = 0;
    const app = new SdkNwmApplication({
      configuration: new SdkNwmConfiguration(path.join(dir, 'sdk-nwm.json')),
      graphsDbPath: path.join(dir, 'graphs.sqlite'),
      publishedEmbeddingOwner: () => published,
      assertProject: () => {},
      onStatusError: () => {},
      createRuntime: () => {
        const rt = {
          status: { state: 'stopped' } as const,
          start: vi.fn(async () => {
            runtimeStarts += 1;
            Object.assign(rt, {
              status: { state: 'ready', sdkVersion: SDK_NWM_ENGINE_VERSION, vecAccelerated: true },
            });
          }),
          execute: vi.fn(),
          close: vi.fn(async () => {
            Object.assign(rt, { status: { state: 'stopped' } });
          }),
        };
        return rt;
      },
      createGenerations: () => ({ close: vi.fn(async () => {}) }) as never,
    });
    await app.withProject('p1', async (p) => expect(p.embedding.selectionRevision).toBe('rev-1'));
    published = undefined;
    await app.embeddingChanged();
    expect(app.read().projects[0]?.phase).toBe('stopped');
    published = makeOwner('rev-2');
    await app.withProject('p1', async (p) => expect(p.embedding.selectionRevision).toBe('rev-2'));
    published = makeOwner('rev-3');
    await app.withProject('p1', async (p) => expect(p.embedding.selectionRevision).toBe('rev-3'));
    expect(runtimeStarts).toBe(3);
    await app.close();

    // 2. EmbeddingSettings: acquireLocalRerankBackend waits for in-flight post-idle coldStarting instead of failing.
    const coldGate = deferred<boolean>();
    const settings = new EmbeddingSettings({
      packageRoot: path.join(dir, 'pkg'),
      writableRoot: path.join(dir, 'writable'),
      runtimeDirectory: path.join(dir, 'rt'),
      workerEntry: path.join(dir, 'w.cjs'),
      vectorDirectory: path.join(dir, 'vec'),
      resources,
      utility: { fork: vi.fn() as never },
      readConfig: () => ({ keys: [], embeddingBackend: 'local' }) as never,
      retireVector: async () => {},
      prepareVector: () => ({ kind: 'initial-provider', owner: {} as never }),
      publishedVectorOwner: () => undefined,
      idleUnloadMs: 0,
    });
    const fakeResidency = {
      broker: {
        settled: false,
        evidence: { state: 'active', accepting: true, inflight: 0 },
        whenInvalidated: new Promise<void>(() => {}),
        retireFailed: async () => {},
      },
      runtime: { state: 'ready' },
      rerankBackend: { load: vi.fn() },
    };
    const settingsInternal = settings as unknown as {
      coldStarting?: Promise<boolean>;
      local?: { residency: typeof fakeResidency };
    };
    settingsInternal.coldStarting = coldGate.promise.then((ok) => {
      settingsInternal.local = { residency: fakeResidency };
      settingsInternal.coldStarting = undefined;
      return ok;
    });
    const acquiredP = settings.acquireLocalRerankBackend();
    await sleep(10);
    coldGate.resolve(true);
    expect((await acquiredP).isCurrent()).toBe(true);
    settings.stopAdmission();

    // 3. RerankerResources: transient 'unavailable' carrier error during cold-start does not brick future calls.
    let attempts = 0;
    const svc = new RerankerResources({
      core: {
        sharedLocalResources: resources,
        inspectLocalRerankRuntime: async () => ({ available: true as const }),
        acquireLocalRerankBackend: async () => {
          if (++attempts === 1) {
            throw Object.assign(new Error('Embedding activation owns carrier creation'), {
              code: 'unavailable',
            });
          }
          return {
            backend: {
              load: async () => ({
                fingerprint: 'fp-ok',
                tokenizer: { count: async () => 1, countPair: async () => 2 },
                score: async (_q, docs) => docs.map(() => 0.9),
                dispose: async () => {},
              }),
            },
            resources,
            isCurrent: () => true,
            invalidated: new Promise<void>(() => {}),
            retire: async () => {},
          };
        },
      },
      packageRoot: path.join(dir, 'rpkg'),
      writableRoot: path.join(dir, 'rw'),
      offline: true,
    });
    const artifacts = (svc as unknown as { artifacts: Record<string, unknown> }).artifacts;
    vi.spyOn(artifacts, 'snapshot', 'get').mockReturnValue({
      phase: 'downloaded',
      totalBytes: 1,
      totalFiles: 1,
      verifiedFiles: 1,
      receivedBytes: 1,
      operationId: null,
      speedBytesPerSec: null,
    });
    artifacts.getVerifiedDirectory = vi.fn(async () => dir);
    vi.spyOn(
      svc as unknown as { hasFilesOnDiskSync: () => boolean },
      'hasFilesOnDiskSync',
    ).mockReturnValue(true);
    const states: string[] = [];
    const off = svc.subscribe((s) => states.push(s.state));
    await expect(svc.ensureLoadedForCall()).rejects.toMatchObject({ code: 'unavailable' });
    // Clearing transient contention MUST publish updated state so UI is not stuck on 'error'.
    expect(svc.snapshot.state).not.toBe('error');
    expect(states[states.length - 1]).not.toBe('error');
    const recoveredCallable = svc.getCallableProvider();
    expect(recoveredCallable).toBeDefined();
    expect(
      await recoveredCallable!.score(
        {
          projectId: 'p1',
          requestId: 'r-recover',
          logicalQueryId: 'q-recover',
          priority: 'foreground',
          selectionRevision: recoveredCallable!.selectionRevision,
        },
        'query',
        ['doc-a', 'doc-b'],
      ),
    ).toEqual([0.9, 0.9]);
    off();
    await svc.close();
  });

  it('keeps permanent runtime unavailability and corrupt-model native load crashes strictly fail-closed', async () => {
    const dir = makeTempDir('closure-rerank-failclosed-');
    const resources = createLocalResources();
    const attachDownloaded = (svc: RerankerResources) => {
      const artifacts = (svc as unknown as { artifacts: Record<string, unknown> }).artifacts;
      vi.spyOn(artifacts, 'snapshot', 'get').mockReturnValue({
        phase: 'downloaded',
        totalBytes: 1,
        totalFiles: 1,
        verifiedFiles: 1,
        receivedBytes: 1,
        operationId: null,
        speedBytesPerSec: null,
      });
      artifacts.getVerifiedDirectory = vi.fn(async () => dir);
      vi.spyOn(
        svc as unknown as { hasFilesOnDiskSync: () => boolean },
        'hasFilesOnDiskSync',
      ).mockReturnValue(true);
    };

    // Case A: Permanent host admission / platform unavailability (`unavailable`, NOT carrier transition).
    const permSvc = new RerankerResources({
      core: {
        sharedLocalResources: resources,
        inspectLocalRerankRuntime: async () => ({
          available: false as const,
          reason: 'Unqualified platform',
        }),
        acquireLocalRerankBackend: async () => {
          throw Object.assign(new Error('Unqualified platform'), { code: 'unavailable' });
        },
      },
      packageRoot: path.join(dir, 'rpkg-a'),
      writableRoot: path.join(dir, 'rw-a'),
      offline: true,
    });
    attachDownloaded(permSvc);
    await expect(permSvc.ensureLoadedForCall()).rejects.toMatchObject({ code: 'unavailable' });
    expect(permSvc.snapshot.state).toBe('error');
    expect(permSvc.snapshot.error).toBe('unavailable');
    expect(permSvc.getCallableProvider()).toBeUndefined();
    await permSvc.close();

    // Case B: Native ONNX corrupt-model crash inside provider.prepare (`fresh-process-required`).
    const corruptSvc = new RerankerResources({
      core: {
        sharedLocalResources: resources,
        inspectLocalRerankRuntime: async () => ({ available: true as const }),
        acquireLocalRerankBackend: async () => ({
          backend: {
            load: async () => {
              throw Object.assign(new Error('ONNX protobuf parse error: corrupt model graph'), {
                code: 'fresh-process-required',
              });
            },
          },
          resources,
          isCurrent: () => true,
          invalidated: new Promise<void>(() => {}),
          retire: async () => {},
        }),
      },
      packageRoot: path.join(dir, 'rpkg-b'),
      writableRoot: path.join(dir, 'rw-b'),
      offline: true,
    });
    attachDownloaded(corruptSvc);
    await expect(corruptSvc.ensureLoadedForCall()).rejects.toMatchObject({
      code: 'fresh-process-required',
    });
    expect(corruptSvc.snapshot.state).toBe('error');
    expect(corruptSvc.snapshot.error).toBe('fresh-process-required');
    expect(corruptSvc.getCallableProvider()).toBeUndefined();
    await corruptSvc.close();
  });

  it('retires active local owner promptly when shared broker fails without waiting idleMs', async () => {
    const dir = makeTempDir('closure-poisoned-broker-');
    const resources = createLocalResources();
    const invalidated = deferred<void>();
    const broker = {
      settled: false,
      evidence: {
        state: 'active' as 'active' | 'failed',
        accepting: true,
        failure: null as string | null,
        inflight: 0,
      },
      whenInvalidated: invalidated.promise,
      retireFailed: async () => {},
    };
    const fakeOwner = {
      provider: {
        descriptor: { mode: 'local', model: 'EmbeddingGemma 2', recipeId: 'r', dimension: 768 },
        embed: vi.fn(),
      },
      selectionRevision: 'rev-poison',
      assertCurrent: vi.fn(),
      unload: vi.fn(async () => {}),
    } as unknown as VectorIntegrationOwner;
    let published: VectorIntegrationOwner | undefined = fakeOwner;
    const retireVector = vi.fn(async () => {
      published = undefined;
    });
    const settings = new EmbeddingSettings({
      packageRoot: path.join(dir, 'pkg'),
      writableRoot: path.join(dir, 'writable'),
      runtimeDirectory: path.join(dir, 'rt'),
      workerEntry: path.join(dir, 'w.cjs'),
      vectorDirectory: path.join(dir, 'vec'),
      resources,
      utility: { fork: vi.fn() as never },
      readConfig: () => ({ keys: [], embeddingBackend: 'local' }) as never,
      retireVector,
      prepareVector: () => ({ kind: 'initial-provider', owner: fakeOwner }),
      publishedVectorOwner: () => published,
      idleUnloadMs: 300_000,
    });
    const localOwner = { residency: { broker, runtime: { state: 'ready' } } };
    const internal = settings as unknown as {
      activeOwner?: VectorIntegrationOwner;
      local?: typeof localOwner;
      runtime: { phase: string; errorCode: string | null };
      activation: { phase: string; errorCode: string | null };
      watchActiveLocalBroker(owner: VectorIntegrationOwner, local: typeof localOwner): void;
      isOwnerActive(): boolean;
    };
    internal.activeOwner = fakeOwner;
    internal.local = localOwner;
    internal.runtime = { phase: 'ready', errorCode: null };
    internal.activation = { phase: 'provider-active', errorCode: null };
    internal.watchActiveLocalBroker(fakeOwner, localOwner);

    broker.evidence.state = 'failed';
    broker.evidence.accepting = false;
    broker.evidence.failure = 'fresh-process-required';
    invalidated.resolve();

    expect(internal.isOwnerActive()).toBe(false);
    await vi.waitFor(() => {
      expect(retireVector).toHaveBeenCalledTimes(1);
      expect(internal.runtime.phase).toBe('unloaded');
    });
    settings.stopAdmission();
  });

  it('backs off on unavailable cold-start failures for 60s and clears cooldown on config change or explicit command', async () => {
    const dir = makeTempDir('closure-unavailable-cooldown-');
    const resources = createLocalResources();
    let nowMs = 1_000;
    let backend: 'local' | 'remote' = 'local';
    let modelId: string | undefined;
    const settings = new EmbeddingSettings({
      packageRoot: path.join(dir, 'pkg'),
      writableRoot: path.join(dir, 'writable'),
      runtimeDirectory: path.join(dir, 'missing-rt'),
      workerEntry: path.join(dir, 'w.cjs'),
      vectorDirectory: path.join(dir, 'vec'),
      resources,
      utility: { fork: vi.fn() as never },
      readConfig: () =>
        ({
          keys: [],
          embeddingBackend: backend,
          ...(modelId ? { embeddingModel: modelId } : {}),
        }) as never,
      retireVector: async () => {},
      prepareVector: () => ({ kind: 'initial-provider', owner: {} as never }),
      publishedVectorOwner: () => undefined,
      now: () => nowMs,
    });
    const internal = settings as unknown as {
      artifacts: { snapshot: { phase: string } };
      runCommand: (
        input: unknown,
        purpose: unknown,
      ) => Promise<{ ok: boolean; error?: string; status: unknown }>;
    };
    vi.spyOn(internal.artifacts, 'snapshot', 'get').mockReturnValue({
      phase: 'downloaded',
      totalBytes: 1,
      totalFiles: 1,
      verifiedFiles: 1,
      receivedBytes: 1,
      operationId: null,
      speedBytesPerSec: null,
    } as never);
    const runSpy = vi.spyOn(internal, 'runCommand').mockResolvedValue({
      ok: false,
      error: 'unavailable',
      status: settings.snapshot,
    });

    expect(await settings.ensureLoadedForCall()).toBe(false);
    expect(await settings.ensureLoadedForCall()).toBe(false);
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Advance past 60s cooldown -> retries cleanly.
    nowMs += 60_001;
    expect(await settings.ensureLoadedForCall()).toBe(false);
    expect(runSpy).toHaveBeenCalledTimes(2);

    // Explicit UI command clears cooldown immediately.
    await settings.command({
      action: 'inspect',
      catalogId: settings.snapshot.catalog.id,
      selectionRevision: settings.snapshot.selectionRevision,
    });
    expect(await settings.ensureLoadedForCall()).toBe(false);
    expect(runSpy).toHaveBeenCalledTimes(4);

    // Config fingerprint change also clears cooldown immediately.
    backend = 'remote';
    modelId = 'k::m';
    settings.configurationChanged();
    backend = 'local';
    modelId = undefined;
    settings.configurationChanged();
    expect(await settings.ensureLoadedForCall()).toBe(false);
    expect(runSpy).toHaveBeenCalledTimes(5);
    settings.stopAdmission();
  });

  it('propagates fresh-process-required from hasCurrentVectorProjection without flagging storage corruption', async () => {
    const dir = makeTempDir('closure-projection-host-err-');
    const db = new Database(path.join(dir, 'proj.sqlite'));
    db.exec(`CREATE TABLE closure_craft_card (card_id TEXT PRIMARY KEY, claim_json TEXT)`);
    db.exec(`CREATE TABLE closure_vector_payload (
      payload_key TEXT PRIMARY KEY, lane TEXT, owner_kind TEXT, entry_id TEXT, vector_id TEXT,
      binding_json TEXT, payload_json TEXT, source_json TEXT, policy TEXT, owner_hash TEXT,
      retired INTEGER, effect_error TEXT, rollback_json TEXT
    )`);
    db.prepare('INSERT INTO closure_craft_card VALUES (?, ?)').run(
      'claim-1',
      JSON.stringify({ condensed: 'test-claim' }),
    );
    const getDbSpy = vi.spyOn(dbMod, 'getDb').mockReturnValue(db);
    const warn = vi.fn();
    const loggerSpy = vi.spyOn(loggerMod, 'getLogger').mockReturnValue({ warn } as never);
    try {
      const recipe = createRecipe({
        mode: 'local',
        selectionRevision: 'rev-host-err',
        dimension: 128,
        build: {
          transformers: '4.3.2',
          ort: '1.31.1',
          platform: 'win32',
          arch: 'x64',
          provider: 'cpu',
          nativePayloadSha256: 'a'.repeat(64),
        },
      });
      const descriptor = describeEmbeddingRecipe(recipe);
      const condensed = 'test-claim';
      const ownerHash = vectorDigest(condensed);
      const spaceId = vectorDigest({
        descriptor,
        chunking: VECTOR_POLICIES.claims,
      });
      const binding: VectorBinding = {
        work: { namespace: 'global' },
        lane: 'craft',
        generation: 'gen-1',
        spaceId,
        dimension: 128,
      };
      const payload: VectorPayload = {
        entryId: 'claim-1',
        vectorId: 'vec-claim-1',
        vectorKind: 'claim',
        originKey: 'b'.repeat(64),
        occurrenceId: 'occ-1',
        embeddingInputHash: 'c'.repeat(64),
        sourceFingerprint: 'd'.repeat(64),
        sourceRefs: [],
        provenance: { source: 'test' },
      };
      const payloadKey = vectorPayloadKey(binding, payload);
      const source = {
        work: { namespace: 'global' },
        projectPath: '',
        refs: [],
        derived: [],
        original: { kind: 'claim', id: 'claim-1', condensed },
      };
      db.prepare(
        `INSERT INTO closure_vector_payload VALUES (?, 'craft', 'claim', 'claim-1', 'vec-claim-1', ?, ?, ?, ?, ?, 0, NULL, NULL)`,
      ).run(
        payloadKey,
        JSON.stringify(binding),
        JSON.stringify(payload),
        JSON.stringify(source),
        VECTOR_POLICIES.claims,
        ownerHash,
      );

      let poisoned = false;
      const owner: VectorIntegrationOwner = {
        directory: path.join(dir, 'vectors'),
        selectionRevision: 'rev-host-err',
        provider: { descriptor, embed: vi.fn() },
        resources: createLocalResources(),
        unload: async () => {},
        assertCurrent: () => {
          if (poisoned) throw new LocalEmbeddingError('fresh-process-required', 'poisoned broker');
        },
      };
      installVectorIntegration(owner);
      poisoned = true;
      await expect(
        hasCurrentVectorProjection('craft', 'claim-1', VECTOR_POLICIES.claims),
      ).rejects.toMatchObject({ code: 'fresh-process-required' });
      expect(warn).not.toHaveBeenCalledWith(
        expect.anything(),
        'vector payload readback unavailable; writer repair required',
      );
    } finally {
      await closeVectorIntegration();
      loggerSpy.mockRestore();
      getDbSpy.mockRestore();
      db.close();
    }
  });
});
