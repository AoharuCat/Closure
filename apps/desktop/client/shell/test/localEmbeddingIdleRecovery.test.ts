import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { SdkNwmConfiguration } from '@closure/storage-engine/graphRag/configuration';
import { SDK_NWM_ENGINE_VERSION } from '@closure/shared-contracts/server';
import type { VectorIntegrationOwner } from '../main/db/vectorIntegration';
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
});
