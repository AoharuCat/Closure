import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import {
  LOCAL_EXECUTE_PENDING_LIMIT,
  createLocalResources,
} from '@closure/shell-core/core/localResources';
import { ARTIFACT_FILES } from '@closure/storage-engine/model/localEmbedding/catalog';
import { verifyArtifactDirectory } from '@closure/pi-runtime-host/model/localEmbedding/artifacts';
import {
  createRecipe,
  describeEmbeddingRecipe,
  EMBEDDING_POLICY,
  MAX_BATCH,
  MAX_RGB_PIXELS,
  MAX_RETAINED_RGB_BYTES,
  formatText,
  normalizeVectors,
  snapshotInputs,
  inputFingerprint,
} from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { LocalEmbeddingRuntime } from '@closure/pi-runtime-host/model/localEmbedding/runtime';
import {
  LocalEmbeddingProvider,
  describeEmbeddingRecipeChange,
} from '@closure/pi-runtime-host/model/localEmbedding/provider';
import {
  LocalEmbeddingError,
  type BackendSession,
  type EmbeddingBackend,
  type EmbeddingInput,
  type EmbeddingRequestContext,
  type LocalEmbeddingSelection,
} from '@closure/pi-runtime-host/model/localEmbedding/types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const normalized = (index = 0) => Array.from({ length: 768 }, (_, i) => (i === index ? 1 : 0));
const query = (text = '灯笼') => [{ kind: 'query' as const, text }];
const selection = (
  revision = 's1',
  dimension: 128 | 256 | 512 | 768 = 768,
): LocalEmbeddingSelection => ({
  mode: 'local',
  selectionRevision: revision,
  dimension,
  build: {
    transformers: '4.3.2',
    ort: '1.31.1',
    platform: 'win32',
    arch: 'x64',
    nativePayloadSha256: 'a'.repeat(64),
    provider: 'cpu',
  },
});
const context = (
  requestId = 'r1',
  projectId = 'work-a',
  signal?: AbortSignal,
): EmbeddingRequestContext => ({
  projectId,
  requestId,
  logicalQueryId: 'query1',
  indexGeneration: 'g1',
  selectionRevision: 's1',
  priority: 'foreground',
  signal,
});
function fixture(overrides: Partial<BackendSession> = {}, load?: EmbeddingBackend['load']) {
  const session: BackendSession = {
    infer: vi.fn(async (inputs) => inputs.map(() => normalized())),
    dispose: vi.fn(async () => {}),
    ...overrides,
  };
  const backend: EmbeddingBackend = { load: vi.fn(load ?? (async () => session)) };
  const resources = createLocalResources();
  const runtime = new LocalEmbeddingRuntime({
    directory: 'controlled-fixture-only',
    selection: selection(),
    backend,
    resources,
    verify: vi.fn(async (directory) => ({ directory, assertUnchanged: async () => {} })),
  });
  return { runtime, resources, session, backend, provider: new LocalEmbeddingProvider(runtime) };
}
const frontier = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

describe('managed local embedding mechanics (controlled backend, no real model claim)', () => {
  it('freezes official roles and rejects unsupported selection without fallback', () => {
    expect(formatText({ kind: 'query', text: '灯笼' })).toBe('task: search result | query: 灯笼');
    expect(formatText({ kind: 'document', title: '', text: '正文' })).toBe(
      'title: none | text: 正文',
    );
    expect(formatText({ kind: 'document', title: ' \t', text: '正文' })).toBe(
      'title: none | text: 正文',
    );
    const chosen = selection();
    const recipe = createRecipe(chosen);
    chosen.build.nativePayloadSha256 = 'b'.repeat(64);
    expect(recipe.build.nativePayloadSha256).toBe('a'.repeat(64));
    expect(
      createRecipe({ ...selection(), build: { ...selection().build, platform: 'darwin' } }).build,
    ).toMatchObject({ platform: 'darwin', arch: 'x64', provider: 'cpu' });
    expect(() =>
      createRecipe({ ...selection(), build: { ...selection().build, provider: 'cuda' as 'cpu' } }),
    ).toThrow();
  });
  it('separates equal-dimension changed recipe and canonicalizes build property order', () => {
    const a = createRecipe(selection());
    const b = createRecipe({
      ...selection(),
      build: { ...selection().build, nativePayloadSha256: 'b'.repeat(64) },
    });
    expect(a.id).not.toBe(b.id);
    expect(describeEmbeddingRecipeChange(a, b)).toMatchObject({
      rebuildRequired: true,
      reason: 'recipe-changed',
    });
    expect(describeEmbeddingRecipeChange(a, createRecipe(selection()))).toMatchObject({
      rebuildRequired: false,
    });
    expect(describeEmbeddingRecipeChange(undefined, a).reason).toBe('initial');
    const original = selection();
    original.build = {
      provider: 'cpu',
      nativePayloadSha256: 'a'.repeat(64),
      arch: 'x64',
      platform: 'win32',
      ort: '1.31.1',
      transformers: '4.3.2',
    };
    expect(createRecipe(original).id).toBe(a.id);
  });
  it('validates cardinality finite values L2 sparse holes and leading MRL independently', () => {
    const full = Array.from({ length: 768 }, (_, i) => i + 1);
    const norm = Math.hypot(...full);
    const vector = full.map((n) => n / norm);
    for (const dim of [128, 256, 512, 768]) {
      const [row] = normalizeVectors([vector], 1, dim);
      expect(row).toHaveLength(dim);
      expect(Math.hypot(...row)).toBeCloseTo(1, 10);
      expect(row[1] / row[0]).toBeCloseTo(2, 10);
    }
    expect(() => normalizeVectors([normalized()], 2, 768)).toThrow();
    expect(() => normalizeVectors([new Array(768)], 1, 768)).toThrow();
    expect(() => normalizeVectors([Array(768).fill(0)], 1, 768)).toThrow();
    expect(() => normalizeVectors([[NaN, ...normalized().slice(1)]], 1, 768)).toThrow();
    expect(() => normalizeVectors([[Infinity, ...normalized().slice(1)]], 1, 768)).toThrow();
  });
  it('snapshots RGB bytes and preserves scoped PDF page provenance', () => {
    const input: EmbeddingInput = {
      kind: 'pdf-page',
      width: 1,
      height: 1,
      rgb: new Uint8Array([20, 30, 40]),
      source: {
        projectId: 'work-a',
        assetId: 'page1',
        sourceRevision: 'src1',
        page: { materialId: 'm1', pageNumber: 2, parserRevision: 'parse1' },
      },
    };
    const snapshot = snapshotInputs([input], 'work-a');
    const fingerprint = inputFingerprint(snapshot);
    input.rgb[0] = 99;
    input.source.page!.pageNumber = 3;
    expect(inputFingerprint(snapshot)).toBe(fingerprint);
    expect(snapshot[0]).toMatchObject({
      source: { page: { pageNumber: 2 } },
      rgb: new Uint8Array([20, 30, 40]),
    });
    expect(() => snapshotInputs([input], 'work-b')).toThrow('scoped RGB');
    expect(() =>
      snapshotInputs([{ ...input, source: { ...input.source, page: undefined } }], 'work-a'),
    ).toThrow();
    expect(() => snapshotInputs([{ ...input, width: 10000 }], 'work-a')).toThrow();
    expect(() => snapshotInputs([], 'work-a')).toThrow();
    expect(() => snapshotInputs(query('x'.repeat(128 * 1024)), 'work-a')).toThrow();
  });
  it('shares load across two works while one cancellation preserves the other holder', async () => {
    const gate = deferred<BackendSession>();
    const started = deferred<void>();
    const f = fixture({}, async () => {
      started.resolve();
      return gate.promise;
    });
    const a = new AbortController();
    const first = f.runtime.embed(context('a', 'work-a', a.signal), query()).catch((e) => e);
    const second = f.runtime.embed(context('b', 'work-b'), query());
    await started.promise;
    a.abort(new Error('only-a'));
    expect((await first).message).toBe('only-a');
    gate.resolve(f.session);
    expect((await second).projectId).toBe('work-b');
    expect(f.backend.load).toHaveBeenCalledTimes(1);
    await f.runtime.unload();
    expect(f.session.dispose).toHaveBeenCalledTimes(1);
  });
  it('retains physical execute capacity after project cancellation and serves another work', async () => {
    const started = deferred<void>();
    const finish = deferred<number[][]>();
    let calls = 0;
    const f = fixture({
      infer: vi.fn(async () => {
        calls++;
        if (calls === 1) {
          started.resolve();
          return finish.promise;
        }
        return [normalized(1)];
      }),
    });
    const a = f.runtime.embed(context('a'), query()).catch((e) => e);
    await started.promise;
    const b = f.runtime.embed(context('b', 'work-b'), query());
    f.runtime.cancelProject('work-a', new Error('closed-a'));
    expect((await a).message).toBe('closed-a');
    await frontier();
    expect(calls).toBe(1);
    finish.resolve([normalized()]);
    expect((await b).vectors[0][1]).toBe(1);
    expect(calls).toBe(2);
    await f.runtime.unload();
  });
  it('deduplicates query branches without letting creator abort cancel the surviving branch', async () => {
    const gate = deferred<number[][]>();
    const started = deferred<void>();
    const f = fixture({
      infer: vi.fn(async () => {
        started.resolve();
        return gate.promise;
      }),
    });
    const session = new RetrievalQuerySession();
    const controller = new AbortController();
    const a = f.provider
      .embed(context('a', 'work-a', controller.signal), query(), session)
      .catch((e) => e);
    const b = f.provider.embed(context('b'), query(), session);
    await started.promise;
    controller.abort(new Error('creator-left'));
    expect((await a).message).toBe('creator-left');
    gate.resolve([normalized()]);
    const answer = await b;
    expect(answer.requestId).toBe('b');
    answer.vectors[0][0] = 99;
    const reused = await f.provider.embed(context('c'), query(), session);
    expect(reused.vectors[0][0]).toBe(1);
    expect(f.session.infer).toHaveBeenCalledTimes(1);
    expect(session.diagnostics).toMatchObject({ embeddingCalls: 1, embeddingReuses: 2 });
    await f.runtime.unload();
  });
  it('does not reuse query results across work logical identity text or runtime epoch', async () => {
    const f = fixture();
    const session = new RetrievalQuerySession();
    await f.provider.embed(context('a'), query(), session);
    await f.provider.embed(context('b', 'work-b'), query(), session);
    await f.provider.embed({ ...context('c'), logicalQueryId: 'other-query' }, query(), session);
    await f.provider.embed(context('d'), query('另一段'), session);
    await f.runtime.select(selection('s2', 256));
    const current = await f.provider.embed(
      { ...context('e'), selectionRevision: 's2' },
      query(),
      session,
    );
    expect(current.vectors[0]).toHaveLength(256);
    expect(f.session.infer).toHaveBeenCalledTimes(5);
    await f.runtime.unload();
  });
  it('rejects late orphan results and keeps a new same-key query alive', async () => {
    const old = deferred<number[][]>();
    const started = deferred<void>();
    let calls = 0;
    const f = fixture({
      infer: vi.fn(async () => {
        if (++calls === 1) {
          started.resolve();
          return old.promise;
        }
        return [normalized(1)];
      }),
    });
    const session = new RetrievalQuerySession();
    const controller = new AbortController();
    const first = f.provider
      .embed(context('a', 'work-a', controller.signal), query(), session)
      .catch((e) => e);
    await started.promise;
    controller.abort(new Error('orphan'));
    expect((await first).message).toBe('orphan');
    const fresh = f.provider.embed(context('b'), query(), session);
    old.resolve([normalized()]);
    expect((await fresh).vectors[0][1]).toBe(1);
    expect((await f.provider.embed(context('c'), query(), session)).vectors[0][1]).toBe(1);
    expect(calls).toBe(2);
    await f.runtime.unload();
  });
  it('unload waits only-cancelled physical work before dispose and rejects late delivery', async () => {
    const gate = deferred<number[][]>();
    const started = deferred<void>();
    const f = fixture({
      infer: vi.fn(async () => {
        started.resolve();
        return gate.promise;
      }),
    });
    const pending = f.runtime.embed(context(), query()).catch((e) => e);
    await started.promise;
    let unloaded = false;
    const stop = f.runtime.unload().then(() => {
      unloaded = true;
    });
    await frontier();
    expect(unloaded).toBe(false);
    expect(f.session.dispose).not.toHaveBeenCalled();
    gate.resolve([normalized()]);
    expect((await pending).code).toBe('selection-changed');
    await stop;
    expect(unloaded).toBe(true);
    expect(f.session.dispose).toHaveBeenCalledTimes(1);
    await expect(f.runtime.embed(context('late'), query())).rejects.toMatchObject({
      code: 'selection-changed',
    });
  });
  it('disposes abandoned in-progress load before loading a replacement recipe', async () => {
    const gate = deferred<BackendSession>();
    const started = deferred<void>();
    let loads = 0;
    const f = fixture({}, async () => {
      if (++loads === 1) {
        started.resolve();
        return gate.promise;
      }
      return f.session;
    });
    const old = f.runtime.embed(context('a'), query()).catch((e) => e);
    await started.promise;
    const switchModel = f.runtime.select(selection('s2', 512));
    await frontier();
    expect(loads).toBe(1);
    gate.resolve(f.session);
    await switchModel;
    expect((await old).code).toBe('selection-changed');
    expect(f.session.dispose).toHaveBeenCalledTimes(1);
    const fresh = await f.runtime.embed({ ...context('b'), selectionRevision: 's2' }, query());
    expect(fresh.vectors[0]).toHaveLength(512);
    expect(loads).toBe(2);
    await f.runtime.unload();
  });
  it('requires explicit recovery after load failure and never invokes a remote fallback', async () => {
    let loads = 0;
    const f = fixture({}, async () => {
      if (++loads === 1) throw new Error('controlled-load-failure');
      return f.session;
    });
    await expect(f.runtime.embed(context('a'), query())).rejects.toThrow('controlled-load-failure');
    expect(f.runtime.state).toBe('failed');
    await expect(f.runtime.embed(context('b'), query())).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(loads).toBe(1);
    await f.runtime.select(selection('s2'));
    expect(
      (await f.runtime.embed({ ...context('c'), selectionRevision: 's2' }, query())).usage,
    ).toEqual({ kind: 'local', providerTokens: 'unknown' });
    expect(loads).toBe(2);
    await f.runtime.unload();
  });
  it('retains failed disposal handle and retries it before admitting a new model', async () => {
    let disposals = 0;
    const f = fixture({
      dispose: vi.fn(async () => {
        if (++disposals === 1) throw new Error('controlled-dispose-failure');
      }),
    });
    await f.runtime.embed(context(), query());
    await expect(f.runtime.unload()).rejects.toMatchObject({ code: 'disposal-failed' });
    expect(f.runtime.state).toBe('failed');
    await expect(f.runtime.embed(context('b'), query())).rejects.toMatchObject({
      code: 'selection-changed',
    });
    await f.runtime.select(selection('s2'));
    expect(disposals).toBe(2);
    await f.runtime.embed({ ...context('c'), selectionRevision: 's2' }, query());
    expect(f.backend.load).toHaveBeenCalledTimes(2);
    await f.runtime.unload();
  });
  it('snapshots context and model input before deferred dispatch', async () => {
    const gate = deferred<BackendSession>();
    const started = deferred<void>();
    const f = fixture({}, async () => {
      started.resolve();
      return gate.promise;
    });
    const mutable = context();
    const inputs = query('原文');
    const result = f.runtime.embed(mutable, inputs);
    await started.promise;
    mutable.projectId = 'work-b';
    mutable.indexGeneration = 'g2';
    inputs[0].text = '新文';
    gate.resolve(f.session);
    expect(await result).toMatchObject({ projectId: 'work-a', indexGeneration: 'g1' });
    expect(vi.mocked(f.session.infer).mock.calls[0][0]).toEqual(query('原文'));
    await f.runtime.unload();
  });
  it('rejects preabort stale selection duplicate request and invalid numerical backend output', async () => {
    const abort = new AbortController();
    abort.abort(new Error('before'));
    const f = fixture({ infer: vi.fn(async () => [Array(768).fill(0)]) });
    await expect(f.runtime.embed(context('a', 'work-a', abort.signal), query())).rejects.toThrow(
      'before',
    );
    expect(f.backend.load).not.toHaveBeenCalled();
    await expect(
      f.runtime.embed({ ...context('b'), selectionRevision: 'stale' }, query()),
    ).rejects.toMatchObject({ code: 'selection-changed' });
    const pending = f.runtime.embed(context('same'), query()).catch((e) => e);
    await expect(f.runtime.embed(context('same'), query())).rejects.toThrow('Duplicate');
    expect((await pending).code).toBe('invalid-vector');
    expect(f.runtime.state).toBe('failed');
    await f.runtime.unload();
  });
  it('rejects local cache collisions for recipe modality and preprocessing changes', async () => {
    const session = new RetrievalQuerySession();
    const embed = vi.fn(async () => [1]);
    const identity = {
      projectId: 'work-a',
      logicalQueryId: 'q',
      inputFingerprint: 'text',
      modelFingerprint: 'build',
      modelRevision: 'revision',
      recipe: 'recipe',
      modality: 'query',
      preprocessing: 'p1',
    };
    await session.embedLocal(identity, embed);
    await session.embedLocal({ ...identity, modality: 'image' }, embed);
    await session.embedLocal({ ...identity, recipe: 'r2' }, embed);
    await session.embedLocal({ ...identity, preprocessing: 'p2' }, embed);
    expect(embed).toHaveBeenCalledTimes(4);
  });
  it('holds the existing resource drain for one cancelled physical callback with no queue', async () => {
    const resources = createLocalResources();
    const gate = deferred<void>();
    const controller = new AbortController();
    const caller = resources
      .runPhysical(
        {
          requestId: 'only',
          resource: 'execute',
          priority: 'foreground',
          signal: controller.signal,
        },
        () => gate.promise,
      )
      .catch((e) => e);
    controller.abort(new Error('departed'));
    expect((await caller).message).toBe('departed');
    let drained = false;
    const drain = resources.drain().then(() => {
      drained = true;
    });
    await frontier();
    expect(drained).toBe(false);
    gate.resolve();
    await drain;
    expect(drained).toBe(true);
  });
  it('canonicalizes same query fields and validates cached-branch context before reuse', async () => {
    const f = fixture();
    const session = new RetrievalQuerySession();
    await f.provider.embed(context('a'), query(), session);
    await f.provider.embed(context('b'), [{ text: '灯笼', kind: 'query' }], session);
    expect(f.session.infer).toHaveBeenCalledTimes(1);
    await expect(
      f.provider.embed({ ...context(''), indexGeneration: '' }, query(), session),
    ).rejects.toMatchObject({ code: 'invalid-input' });
    await f.runtime.unload();
  });
  it('refuses cached results after a controlled runtime failure and recovers explicitly', async () => {
    let calls = 0;
    const f = fixture({
      infer: vi.fn(async () => {
        if (++calls === 2) throw new Error('controlled-runtime-crash');
        return [normalized()];
      }),
    });
    const session = new RetrievalQuerySession();
    await f.provider.embed(context('a'), query(), session);
    await expect(f.runtime.embed(context('b'), query('crash'))).rejects.toThrow(
      'controlled-runtime-crash',
    );
    await expect(f.provider.embed(context('c'), query(), session)).rejects.toMatchObject({
      code: 'unavailable',
    });
    await f.runtime.select(selection('s2'));
    expect(
      (await f.provider.embed({ ...context('d'), selectionRevision: 's2' }, query(), session))
        .vectors[0][0],
    ).toBe(1);
    await f.runtime.unload();
  });
  it('keeps token rejection local to its request while another work uses the loaded session', async () => {
    let calls = 0;
    const f = fixture({
      infer: vi.fn(async () => {
        if (++calls === 1)
          throw new LocalEmbeddingError('invalid-input', 'controlled token overflow');
        return [normalized()];
      }),
    });
    await expect(f.runtime.embed(context('overflow'), query())).rejects.toMatchObject({
      code: 'invalid-input',
    });
    expect(f.runtime.state).toBe('ready');
    expect((await f.runtime.embed(context('valid', 'work-b'), query())).vectors[0][0]).toBe(1);
    expect(f.backend.load).toHaveBeenCalledTimes(1);
    expect(f.session.infer).toHaveBeenCalledTimes(2);
    await f.runtime.unload();
  });
  it('retries a full shared load lane without poisoning the runtime or reselecting', async () => {
    const f = fixture();
    const gate = deferred<void>();
    const blocker = f.resources.runPhysical(
      { requestId: 'load-blocker', resource: 'load', priority: 'foreground' },
      () => gate.promise,
    );
    const queued = Array.from({ length: 4 }, (_, i) =>
      f.resources.runPhysical(
        {
          requestId: 'load-queued-' + i,
          resource: 'load',
          priority: 'background',
        },
        () => {},
      ),
    );
    await expect(f.runtime.embed(context('full'), query())).rejects.toMatchObject({
      code: 'full',
      retryable: true,
    });
    expect(f.runtime.state).toBe('unloaded');
    expect(f.backend.load).not.toHaveBeenCalled();
    gate.resolve();
    await Promise.all([blocker, ...queued]);
    expect((await f.runtime.embed(context('retry', 'work-b'), query())).vectors[0][0]).toBe(1);
    expect(f.backend.load).toHaveBeenCalledTimes(1);
    await f.runtime.unload();
  });
  it('records a physical crash after cancellation before admitting another work to that session', async () => {
    const started = deferred<void>();
    const gate = deferred<number[][]>();
    let calls = 0;
    const f = fixture({
      infer: vi.fn(async () => {
        if (++calls === 1) {
          started.resolve();
          return gate.promise;
        }
        return [normalized()];
      }),
    });
    const first = f.runtime.embed(context('cancelled'), query()).catch((error) => error);
    await started.promise;
    const second = f.runtime.embed(context('queued', 'work-b'), query()).catch((error) => error);
    f.runtime.cancelProject('work-a', new Error('closed-a'));
    expect((await first).message).toBe('closed-a');
    gate.reject(new Error('controlled native crash after cancellation'));
    expect((await second).code).toBe('unavailable');
    expect(f.runtime.state).toBe('failed');
    expect(calls).toBe(1);
    await f.runtime.select(selection('s2'));
    expect(
      (await f.runtime.embed({ ...context('recovered'), selectionRevision: 's2' }, query()))
        .vectors[0][0],
    ).toBe(1);
    expect(f.session.dispose).toHaveBeenCalledTimes(1);
    await f.runtime.unload();
  });
  it('bounds pending-load interests before RGB snapshots and frees cancelled admission for retry', async () => {
    const started = deferred<void>();
    const gate = deferred<BackendSession>();
    const f = fixture({}, async () => {
      started.resolve();
      return gate.promise;
    });
    const cancel = new AbortController();
    const first = f.runtime
      .embed(context('first', 'work-a', cancel.signal), query())
      .catch((error) => error);
    const pending = Array.from({ length: LOCAL_EXECUTE_PENDING_LIMIT - 1 }, (_, i) =>
      f.runtime.embed(context('pending-' + i, i % 2 ? 'work-a' : 'work-b'), query()),
    );
    await started.promise;
    const readRgb = vi.fn((): Uint8Array => {
      throw new Error('refused RGB must not be copied');
    });
    const image: EmbeddingInput = {
      kind: 'image',
      width: 1,
      height: 1,
      get rgb() {
        return readRgb();
      },
      source: { projectId: 'work-a', assetId: 'asset1', sourceRevision: 'src1' },
    };
    await expect(f.runtime.embed(context('overflow'), [image])).rejects.toMatchObject({
      code: 'full',
      retryable: true,
    });
    await expect(
      f.provider.embed(context('provider-overflow'), [image], new RetrievalQuerySession()),
    ).rejects.toMatchObject({ code: 'full', retryable: true });
    expect(readRgb).not.toHaveBeenCalled();
    expect(f.session.infer).not.toHaveBeenCalled();
    // The pending model load has not reserved any execution capacity.
    expect(
      await f.resources.runPhysical(
        { requestId: 'independent-execute', resource: 'execute', priority: 'foreground' },
        () => 7,
      ),
    ).toBe(7);
    cancel.abort(new Error('left-pending-load'));
    expect((await first).message).toBe('left-pending-load');
    const retry = f.runtime.embed(context('retry'), query());
    expect(f.backend.load).toHaveBeenCalledTimes(1);
    gate.resolve(f.session);
    expect(await Promise.all([...pending, retry])).toHaveLength(LOCAL_EXECUTE_PENDING_LIMIT);
    expect(f.session.infer).toHaveBeenCalledTimes(LOCAL_EXECUTE_PENDING_LIMIT);
    await f.runtime.unload();
  });
  it('rejects sparse null undefined and malformed batches before load without harming another work', async () => {
    const f = fixture();
    const bad: unknown[] = [
      new Array(1),
      [null],
      [undefined],
      [{}],
      [false],
      ['text'],
      [{ kind: 'document', text: 'x' }],
      [{ kind: 'image', width: 1, height: 1, rgb: new Uint8Array(3) }],
      [{ kind: 'image', width: 1, height: 1, rgb: new Uint8Array(3), source: null }],
      [
        {
          kind: 'pdf-page',
          width: 1,
          height: 1,
          rgb: new Uint8Array(3),
          source: { projectId: 'work-a', assetId: 1, sourceRevision: 'r' },
        },
      ],
      null,
    ];
    for (const input of bad)
      await expect(f.provider.embed(context(), input as EmbeddingInput[])).rejects.toMatchObject({
        code: 'invalid-input',
      });
    expect(f.backend.load).not.toHaveBeenCalled();
    expect(f.runtime.state).toBe('unloaded');
    expect((await f.runtime.embed(context('valid', 'work-b'), query())).vectors[0][0]).toBe(1);
    await f.runtime.unload();
  });
  it('latches every falsy load and inference rejection until explicit recovery', async () => {
    for (const reason of [null, undefined, 0, ''])
      for (const stage of ['load', 'infer']) {
        let loads = 0;
        let inferences = 0;
        const f = fixture(
          {
            infer: vi.fn(async () => {
              if (++inferences === 1 && stage === 'infer') throw reason;
              return [normalized()];
            }),
          },
          async () => {
            if (++loads === 1 && stage === 'load') throw reason;
            return f.session;
          },
        );
        await expect(f.runtime.embed(context(), query())).rejects.toBe(reason);
        expect(f.runtime.state).toBe('failed');
        await expect(f.runtime.embed(context('reuse'), query())).rejects.toMatchObject({
          code: 'unavailable',
        });
        await f.runtime.select(selection('s2'));
        expect(
          (await f.runtime.embed({ ...context('recovered'), selectionRevision: 's2' }, query()))
            .vectors[0][0],
        ).toBe(1);
        await f.runtime.unload();
      }
  });
  it('captures directory backend resource and verification configuration before caller mutation', async () => {
    const f = fixture();
    const originalLoad = f.backend.load;
    const verify = vi.fn(async (directory: string) => ({
      directory,
      assertUnchanged: async () => {},
    }));
    const options = {
      directory: 'original-owned-root',
      selection: selection(),
      backend: f.backend,
      resources: f.resources,
      verify,
    };
    const runtime = new LocalEmbeddingRuntime(options);
    const replacement = vi.fn(async (): Promise<BackendSession> => {
      throw new Error('replacement must not load');
    });
    options.directory = 'changed-root';
    options.backend = { load: replacement };
    options.resources = createLocalResources();
    options.resources.seal();
    options.verify = vi.fn(async () => {
      throw new Error('changed verification');
    });
    f.backend.load = replacement;
    await runtime.embed(context(), query());
    expect(verify).toHaveBeenCalledWith('original-owned-root', expect.any(AbortSignal));
    expect(originalLoad).toHaveBeenCalledWith(
      'original-owned-root',
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(replacement).not.toHaveBeenCalled();
    await runtime.unload();
  });
  it('cancels each signal-free warm-cache caller through project admission', async () => {
    const f = fixture();
    const session = new RetrievalQuerySession();
    await f.provider.embed(context('warm'), query(), session);
    const reason = { closed: 'work-a' };
    const cached = f.provider.embed(context('cached'), query(), session);
    const rejected = expect(cached).rejects.toBe(reason);
    f.runtime.cancelProject('work-a', reason);
    await rejected;
    expect((await f.provider.embed(context('other', 'work-b'), query(), session)).projectId).toBe(
      'work-b',
    );
    expect(f.session.infer).toHaveBeenCalledTimes(2);
    await f.runtime.unload();
  });
  it('rejects duplicate logical caller IDs with distinct payloads before shared physical dispatch', async () => {
    const started = deferred<void>();
    const gate = deferred<BackendSession>();
    const f = fixture({}, async () => {
      started.resolve();
      return gate.promise;
    });
    const session = new RetrievalQuerySession();
    const first = f.provider.embed(context('same'), query('one'), session);
    await started.promise;
    await expect(f.provider.embed(context('same'), query('two'), session)).rejects.toMatchObject({
      code: 'invalid-input',
    });
    gate.resolve(f.session);
    await first;
    expect(f.session.infer).toHaveBeenCalledTimes(1);
    await f.runtime.unload();
  });
  it('does not join a live query operation from another runtime instance at epoch one', async () => {
    const started = deferred<void>();
    const gate = deferred<number[][]>();
    const old = fixture({
      infer: vi.fn(async () => {
        started.resolve();
        return gate.promise;
      }),
    });
    const fresh = fixture({ infer: vi.fn(async () => [normalized(1)]) });
    const session = new RetrievalQuerySession();
    const first = old.provider.embed(context(), query(), session);
    await started.promise;
    expect((await fresh.provider.embed(context(), query(), session)).vectors[0][1]).toBe(1);
    expect(old.runtime.identity.runtimeId).not.toBe(fresh.runtime.identity.runtimeId);
    gate.resolve([normalized()]);
    expect((await first).vectors[0][0]).toBe(1);
    await Promise.all([old.runtime.unload(), fresh.runtime.unload()]);
  });
  it('bounds retained RGB bytes before copies and releases pending-load cancellation for retry', async () => {
    const started = deferred<void>();
    const gate = deferred<BackendSession>();
    const f = fixture({}, async () => {
      started.resolve();
      return gate.promise;
    });
    const pixels = new Uint8Array(MAX_RGB_PIXELS * 3);
    const image: EmbeddingInput = {
      kind: 'image',
      width: 2048,
      height: 2048,
      rgb: pixels,
      source: { projectId: 'work-a', assetId: 'a', sourceRevision: 'r' },
    };
    const controller = new AbortController();
    const pending = f.runtime
      .embed(context('bulk', 'work-a', controller.signal), Array(MAX_BATCH).fill(image))
      .catch((error) => error);
    await started.promise;
    expect(f.runtime.retainedInputBytes).toBe(MAX_RETAINED_RGB_BYTES);
    await expect(f.runtime.embed(context('overflow'), [image])).rejects.toMatchObject({
      code: 'full',
    });
    controller.abort(new Error('pending-copy-left'));
    await pending;
    await vi.waitFor(() => expect(f.runtime.retainedInputBytes).toBe(0));
    gate.resolve(f.session);
    await f.resources.drain();
    const retry = await f.runtime.embed(context('retry'), [image]);
    expect(retry.vectors).toHaveLength(1);
    expect(f.runtime.retainedInputBytes).toBe(0);
    vi.mocked(f.session.infer).mockClear();
    await f.runtime.unload();
  });
  it('retains cancelled physical RGB reservations until actual settlement while admitting zero-byte text', async () => {
    const started = deferred<void>();
    const gate = deferred<number[][]>();
    let calls = 0;
    const f = fixture({
      infer: vi.fn(async (inputs) => {
        if (++calls === 1) {
          started.resolve();
          return gate.promise;
        }
        return inputs.map(() => normalized());
      }),
    });
    const image: EmbeddingInput = {
      kind: 'image',
      width: 2048,
      height: 2048,
      rgb: new Uint8Array(MAX_RGB_PIXELS * 3),
      source: { projectId: 'work-a', assetId: 'a', sourceRevision: 'r' },
    };
    const first = f.runtime
      .embed(context('physical'), Array(MAX_BATCH).fill(image))
      .catch((error) => error);
    await started.promise;
    f.runtime.cancelProject('work-a');
    await first;
    expect(f.runtime.retainedInputBytes).toBe(MAX_RETAINED_RGB_BYTES);
    await expect(f.runtime.embed(context('overflow'), [image])).rejects.toMatchObject({
      code: 'full',
    });
    const text = f.runtime.embed(context('text', 'work-b'), query());
    gate.resolve(Array.from({ length: MAX_BATCH }, () => normalized()));
    await text;
    await f.resources.drain();
    expect(f.runtime.retainedInputBytes).toBe(0);
    expect((await f.runtime.embed(context('retry'), [image])).vectors).toHaveLength(1);
    vi.mocked(f.session.infer).mockClear();
    await f.runtime.unload();
  });
  it('refuses drifted post-load artifacts and retains a handle when disposal must be retried', async () => {
    for (const failDisposal of [false, true]) {
      let disposals = 0;
      let drift = true;
      const f = fixture({
        dispose: vi.fn(async () => {
          if (++disposals === 1 && failDisposal) throw undefined;
        }),
      });
      const runtime = new LocalEmbeddingRuntime({
        directory: 'controlled-owner',
        selection: selection(),
        backend: f.backend,
        resources: f.resources,
        verify: async (directory) => {
          let calls = 0;
          return {
            directory,
            assertUnchanged: async () => {
              if (++calls === 2 && drift)
                throw new LocalEmbeddingError(
                  'artifact-invalid',
                  'controlled ordinary artifact drift',
                );
            },
          };
        },
      });
      await expect(runtime.embed(context(), query())).rejects.toMatchObject({
        code: failDisposal ? 'disposal-failed' : 'artifact-invalid',
      });
      expect(runtime.state).toBe('failed');
      expect(f.session.infer).not.toHaveBeenCalled();
      drift = false;
      await runtime.select(selection('s2'));
      expect(disposals).toBe(failDisposal ? 2 : 1);
      await runtime.embed({ ...context('safe'), selectionRevision: 's2' }, query());
      await runtime.unload();
    }
  });
  it('keeps a completed native handle unpublished while its post-load artifact bookend is pending', async () => {
    const entered = deferred<void>();
    const gate = deferred<void>();
    const f = fixture();
    let checks = 0;
    const runtime = new LocalEmbeddingRuntime({
      directory: 'controlled-owner',
      selection: selection(),
      backend: f.backend,
      resources: f.resources,
      verify: async (directory) => ({
        directory,
        assertUnchanged: async () => {
          if (++checks === 2) {
            entered.resolve();
            await gate.promise;
            throw new LocalEmbeddingError('artifact-invalid', 'changed during load');
          }
        },
      }),
    });
    const first = runtime.embed(context('first'), query()).catch((error) => error);
    await entered.promise;
    const other = runtime.embed(context('other', 'work-b'), query()).catch((error) => error);
    expect(runtime.state).toBe('loading');
    expect(f.session.infer).not.toHaveBeenCalled();
    gate.resolve();
    expect((await first).code).toBe('artifact-invalid');
    expect((await other).code).toBe('artifact-invalid');
    expect(f.session.infer).not.toHaveBeenCalled();
    expect(f.session.dispose).toHaveBeenCalledTimes(1);
    await runtime.unload();
  });
  it('exports the same complete role artifact and policy descriptor used by formatting and recipe identity', () => {
    const recipe = createRecipe(selection());
    const descriptor = describeEmbeddingRecipe(recipe);
    expect(descriptor.files).toBe(ARTIFACT_FILES);
    expect(descriptor.policy).toBe(EMBEDDING_POLICY);
    expect(descriptor.roles.query.prefix + 'x').toBe(formatText({ kind: 'query', text: 'x' }));
    expect(
      descriptor.roles.document.titlePrefix +
        descriptor.roles.document.untitled +
        descriptor.roles.document.textSeparator +
        'x',
    ).toBe(formatText({ kind: 'document', title: '', text: 'x' }));
    expect(descriptor.roles.query.semanticFamily).toBe(descriptor.roles.document.semanticFamily);
    expect(descriptor.tokenizerHashes['tokenizer.json']).toBe(
      ARTIFACT_FILES.find((file) => file.path === 'tokenizer.json')!.sha256,
    );
    expect(descriptor.processorHashes['processor_config.json']).toBe(
      ARTIFACT_FILES.find((file) => file.path === 'processor_config.json')!.sha256,
    );
    expect(descriptor.chunking).toEqual({
      included: false,
      requiredForSpaceComposition: true,
      owner: 'consumer/source owner',
    });
    expect(descriptor.recipeId).toBe(recipe.id);
    expect(descriptor.build).toBe(recipe.build);
    const identity = {
      artifactId: descriptor.artifactId,
      model: descriptor.model,
      revision: descriptor.revision,
      files: descriptor.files,
      policy: descriptor.policy,
      dimension: descriptor.dimension,
      build: descriptor.build,
    };
    const hash = (value: unknown) =>
      createHash('sha256').update(JSON.stringify(value)).digest('hex');
    expect(hash(identity)).toBe(recipe.id);
    expect(
      hash({ ...identity, policy: { ...identity.policy, documentTextSeparator: 'changed' } }),
    ).not.toBe(recipe.id);
    expect(hash({ ...identity, policy: { ...identity.policy, queryPrefix: 'changed' } })).not.toBe(
      recipe.id,
    );
    expect(
      hash({
        ...identity,
        files: identity.files.map((file) =>
          file.path === 'tokenizer.json' ? { ...file, sha256: 'b'.repeat(64) } : file,
        ),
      }),
    ).not.toBe(recipe.id);
  });
});
describe('offline artifact files (real filesystem; no native model invocation)', () => {
  it('rejects missing files unexpected files corrupt bytes and linked roots', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'task9-bad-'));
    await expect(verifyArtifactDirectory(root)).rejects.toMatchObject({ code: 'artifact-invalid' });
    await mkdir(path.join(root, 'onnx'));
    for (const item of ARTIFACT_FILES) await writeFile(path.join(root, item.path), '');
    await writeFile(path.join(root, 'unexpected'), 'x');
    await expect(verifyArtifactDirectory(root)).rejects.toThrow('inventory');
    const corrupt = await mkdtemp(path.join(tmpdir(), 'task9-corrupt-'));
    await mkdir(path.join(corrupt, 'onnx'));
    for (const item of ARTIFACT_FILES)
      await writeFile(
        path.join(corrupt, item.path),
        item.path === 'README.md' ? Buffer.alloc(item.size) : '',
      );
    await expect(verifyArtifactDirectory(corrupt)).rejects.toThrow('hash/identity');
    const junction = root + '-junction';
    await symlink(root, junction, 'junction');
    await expect(verifyArtifactDirectory(junction)).rejects.toThrow('ordinary directory');
  });
});
