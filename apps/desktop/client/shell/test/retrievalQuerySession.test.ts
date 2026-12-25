import type { ResolvedModel } from '@closure/shared-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  currentRetrievalQuerySession,
  RetrievalQuerySession,
  withRetrievalQuerySession,
  type QueryVectorIdentity,
} from '@closure/storage-engine/db/retrievalQuerySession';

const model: ResolvedModel = {
  keyId: 'fixture',
  modelId: 'embedding-fixture',
  protocol: 'openai-compatible',
  baseUrl: 'https://fixture.invalid',
  apiKey: 'fixture-only',
  capability: 'embedding',
};
const identity: QueryVectorIdentity = {
  modelRevision: 'revision-1',
  recipe: 'query-v1',
  modality: 'text',
  preprocessing: 'verbatim',
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function controlled(cooperative = false) {
  const calls: { signal: AbortSignal; result: ReturnType<typeof deferred<number[]>> }[] = [];
  const started = deferred<void>();
  const embed = vi.fn((_model: ResolvedModel, _text: string, signal?: AbortSignal) => {
    const result = deferred<number[]>();
    calls.push({ signal: signal!, result });
    if (cooperative)
      signal?.addEventListener('abort', () => result.reject(signal!.reason), { once: true });
    started.resolve();
    return result.promise;
  });
  return { calls, started: started.promise, embed };
}
const outcome = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (reason: unknown) => ({ status: 'rejected' as const, reason }),
  );

describe('RetrievalQuerySession holder isolation', () => {
  it('creator cancellation keeps a cooperative shared call alive for a signal-free holder', async () => {
    const session = new RetrievalQuerySession();
    const adapter = controlled(true);
    const creator = new AbortController();
    const first = outcome(session.embed(model, 'same', identity, adapter.embed, creator.signal));
    const second = outcome(session.embed(model, 'same', identity, adapter.embed));
    await adapter.started;
    const reason = new Error('creator-left');
    creator.abort(reason);
    const operationAborted = adapter.calls[0].signal.aborted;
    adapter.calls[0].result.resolve([1, 2]);
    expect(await first).toEqual({ status: 'rejected', reason });
    expect(await second).toEqual({ status: 'fulfilled', value: [1, 2] });
    expect(operationAborted).toBe(false);
    expect(session.diagnostics).toMatchObject({ embeddingCalls: 1, embeddingReuses: 1 });
  });

  it('follower cancellation retains its own reason and removes each holder listener once', async () => {
    const session = new RetrievalQuerySession();
    const adapter = controlled(true);
    const creator = new AbortController();
    const follower = new AbortController();
    const creatorRemove = vi.spyOn(creator.signal, 'removeEventListener');
    const followerRemove = vi.spyOn(follower.signal, 'removeEventListener');
    const first = outcome(session.embed(model, 'same', identity, adapter.embed, creator.signal));
    const second = outcome(session.embed(model, 'same', identity, adapter.embed, follower.signal));
    await adapter.started;
    const reason = { caller: 'follower' };
    follower.abort(reason);
    expect(await second).toEqual({ status: 'rejected', reason });
    expect(followerRemove).toHaveBeenCalledTimes(1);
    expect(adapter.calls[0].signal.aborted).toBe(false);
    adapter.calls[0].result.resolve([3]);
    expect(await first).toEqual({ status: 'fulfilled', value: [3] });
    expect(creatorRemove).toHaveBeenCalledTimes(1);
    creator.abort('after-success');
    expect(adapter.calls[0].signal.aborted).toBe(false);
    expect(await session.embed(model, 'same', identity, adapter.embed)).toEqual([3]);
    expect(adapter.embed).toHaveBeenCalledTimes(1);
  });

  it.each(['resolve', 'reject'] as const)(
    'last departure evicts immediately; late orphan %s cannot evict or satisfy its replacement',
    async (completion) => {
      const session = new RetrievalQuerySession();
      const adapter = controlled();
      const a = new AbortController();
      const b = new AbortController();
      const first = outcome(session.embed(model, 'same', identity, adapter.embed, a.signal));
      const second = outcome(session.embed(model, 'same', identity, adapter.embed, b.signal));
      await adapter.started;
      a.abort('reason-a');
      expect(adapter.calls[0].signal.aborted).toBe(false);
      b.abort('reason-b');
      // Join a replacement synchronously, before either departed caller resumes.
      const replacement = session.embed(model, 'same', identity, adapter.embed);
      expect(await first).toEqual({ status: 'rejected', reason: 'reason-a' });
      expect(await second).toEqual({ status: 'rejected', reason: 'reason-b' });
      expect(adapter.calls[0].signal.aborted).toBe(true);
      expect(adapter.calls).toHaveLength(2);
      if (completion === 'resolve') adapter.calls[0].result.resolve([99]);
      else adapter.calls[0].result.reject(new Error('late-orphan-failure'));
      // Drain the orphan's own completion chain, without depending on elapsed time.
      await outcome(adapter.calls[0].result.promise);
      await Promise.resolve();
      await Promise.resolve();
      const joined = session.embed(model, 'same', identity, adapter.embed);
      adapter.calls[1].result.resolve([7]);
      expect(await replacement).toEqual([7]);
      expect(await joined).toEqual([7]);
      expect(await session.embed(model, 'same', identity, adapter.embed)).toEqual([7]);
      expect(adapter.embed).toHaveBeenCalledTimes(2);
    },
  );

  it('shared failure evicts and a retry is cached; failure releases listeners', async () => {
    const session = new RetrievalQuerySession();
    const adapter = controlled();
    const holder = new AbortController();
    const remove = vi.spyOn(holder.signal, 'removeEventListener');
    const first = outcome(session.embed(model, 'same', identity, adapter.embed, holder.signal));
    const second = outcome(session.embed(model, 'same', identity, adapter.embed));
    await adapter.started;
    const error = new Error('adapter-failed');
    adapter.calls[0].result.reject(error);
    expect(await first).toEqual({ status: 'rejected', reason: error });
    expect(await second).toEqual({ status: 'rejected', reason: error });
    expect(remove).toHaveBeenCalledTimes(1);
    const retry = session.embed(model, 'same', identity, adapter.embed);
    await Promise.resolve();
    adapter.calls[1].result.resolve([8]);
    expect(await retry).toEqual([8]);
    expect(await session.embed(model, 'same', identity, adapter.embed)).toEqual([8]);
    expect(adapter.embed).toHaveBeenCalledTimes(2);
  });

  it.each([[], [NaN], [Infinity], [-Infinity], new Array<number>(2)].map((vector) => ({ vector })))(
    'invalid vector $vector evicts for a real retry',
    async ({ vector: invalid }) => {
      const session = new RetrievalQuerySession();
      const adapter = vi.fn().mockResolvedValueOnce(invalid).mockResolvedValue([0, -1]);
      await expect(session.embed(model, 'same', identity, adapter)).rejects.toThrow(
        'invalid-query-vector',
      );
      expect(await session.embed(model, 'same', identity, adapter)).toEqual([0, -1]);
      expect(adapter).toHaveBeenCalledTimes(2);
    },
  );

  it('a synchronous adapter throw is shared, evicted, and retryable', async () => {
    const session = new RetrievalQuerySession();
    const error = new Error('synchronous-throw');
    const adapter = vi.fn((): Promise<number[]> => {
      throw error;
    });
    const first = outcome(session.embed(model, 'same', identity, adapter));
    const second = outcome(session.embed(model, 'same', identity, adapter));
    expect(await first).toEqual({ status: 'rejected', reason: error });
    expect(await second).toEqual({ status: 'rejected', reason: error });
    expect(adapter).toHaveBeenCalledTimes(1);
    adapter.mockImplementation(async () => [2]);
    expect(await session.embed(model, 'same', identity, adapter)).toEqual([2]);
    expect(adapter).toHaveBeenCalledTimes(2);
  });

  it('pre-abort never enrolls or changes diagnostics', async () => {
    const session = new RetrievalQuerySession();
    const adapter = controlled();
    const holder = new AbortController();
    holder.abort('already-left');
    await expect(session.embed(model, 'same', identity, adapter.embed, holder.signal)).rejects.toBe(
      'already-left',
    );
    expect(adapter.embed).not.toHaveBeenCalled();
    expect(session.diagnostics).toMatchObject({ embeddingCalls: 0, embeddingReuses: 0 });
    const retry = session.embed(model, 'same', identity, adapter.embed);
    await adapter.started;
    adapter.calls[0].result.resolve([4]);
    expect(await retry).toEqual([4]);
  });

  it('abort during listener enrollment releases its interest and allows immediate retry', async () => {
    const session = new RetrievalQuerySession();
    const holder = new AbortController();
    const adapter = controlled();
    const add = holder.signal.addEventListener.bind(holder.signal);
    const remove = vi.spyOn(holder.signal, 'removeEventListener');
    vi.spyOn(holder.signal, 'addEventListener').mockImplementation(
      (...args: Parameters<AbortSignal['addEventListener']>) => {
        // Abort between the initial throwIfAborted and actual subscription.
        holder.abort('enrollment-left');
        add(...args);
      },
    );
    const first = outcome(session.embed(model, 'same', identity, adapter.embed, holder.signal));
    const retry = session.embed(model, 'same', identity, adapter.embed);
    await adapter.started;
    adapter.calls.at(-1)!.result.resolve([5]);
    expect(await first).toEqual({ status: 'rejected', reason: 'enrollment-left' });
    expect(await retry).toEqual([5]);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(adapter.embed).toHaveBeenCalledTimes(1);
    expect(session.diagnostics.embeddingCalls).toBe(2);
  });

  it('adapter reentrancy can enroll a survivor before cancelling the creator', async () => {
    const session = new RetrievalQuerySession();
    const creator = new AbortController();
    let survivor!: Promise<number[]>;
    const adapter = vi.fn(async () => {
      survivor = session.embed(model, 'same', identity, adapter);
      creator.abort('creator-reentered');
      return [6];
    });
    const first = outcome(session.embed(model, 'same', identity, adapter, creator.signal));
    expect(await first).toEqual({ status: 'rejected', reason: 'creator-reentered' });
    expect(await survivor).toEqual([6]);
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('detaches the adapter vector, every holder result, and successful cache reads', async () => {
    const session = new RetrievalQuerySession();
    const adapter = controlled();
    const first = session.embed(model, 'same', identity, adapter.embed);
    const second = session.embed(model, 'same', identity, adapter.embed);
    await adapter.started;
    const source = [1, 2];
    adapter.calls[0].result.resolve(source);
    const a = await first;
    const b = await second;
    source[0] = 99;
    a[1] = 99;
    expect(b).toEqual([1, 2]);
    b.push(99);
    const cached = await session.embed(model, 'same', identity, adapter.embed);
    expect(cached).toEqual([1, 2]);
    expect(cached).not.toBe(a);
    expect(cached).not.toBe(b);
    expect(adapter.embed).toHaveBeenCalledTimes(1);
  });

  it('keeps exact text, model configuration, revision, recipe, modality and preprocessing distinct', async () => {
    const session = new RetrievalQuerySession();
    const adapter = vi.fn(async () => [1]);
    const variants: [ResolvedModel, string, QueryVectorIdentity][] = [
      [model, 'same', identity],
      [model, 'same ', identity],
      [{ ...model, baseUrl: 'https://other.invalid' }, 'same', identity],
      [{ ...model, apiKey: 'different-fixture' }, 'same', identity],
      [{ ...model, modelId: 'other-model' }, 'same', identity],
      [{ ...model, keyId: 'other-alias' }, 'same', identity],
      [{ ...model, customHeaders: { 'x-fixture': 'first' } }, 'same', identity],
      [{ ...model, customHeaders: { 'x-fixture': 'second' } }, 'same', identity],
      [{ ...model, limits: { contextWindow: 1024 } }, 'same', identity],
      [{ ...model, extraBody: { recipe: { steps: ['first'] } } }, 'same', identity],
      [{ ...model, extraBody: { recipe: { steps: ['second'] } } }, 'same', identity],
      [model, 'same', { ...identity, modelRevision: 'revision-2' }],
      [model, 'same', { ...identity, recipe: 'query-v2' }],
      [model, 'same', { ...identity, modality: 'image' }],
      [model, 'same', { ...identity, preprocessing: 'other' }],
    ];
    await Promise.all(variants.map(([m, text, id]) => session.embed(m, text, id, adapter)));
    await Promise.all(variants.map(([m, text, id]) => session.embed(m, text, id, adapter)));
    expect(adapter).toHaveBeenCalledTimes(variants.length);
    expect(session.diagnostics).toMatchObject({
      embeddingCalls: variants.length,
      embeddingReuses: variants.length,
    });
  });

  it('captures the model configuration before deferred invocation and keys reuse by that snapshot', async () => {
    const session = new RetrievalQuerySession();
    const headers = { 'x-query-version': 'before' };
    const limits = { contextWindow: 1024 };
    const recipe = { steps: [{ label: 'before' }], weights: [1, 2] };
    const mutable: ResolvedModel = {
      ...model,
      customHeaders: headers,
      limits,
      extraBody: { recipe },
    };
    const original: ResolvedModel = {
      ...model,
      customHeaders: { 'x-query-version': 'before' },
      limits: { contextWindow: 1024 },
      extraBody: { recipe: { steps: [{ label: 'before' }], weights: [1, 2] } },
    };
    const adapter = vi.fn(async (captured: ResolvedModel) => [
      captured.modelId === model.modelId ? 1 : 2,
    ]);
    const first = session.embed(mutable, 'same', identity, adapter);
    expect(adapter).not.toHaveBeenCalled();

    // Mutate both the model and its nested JSON configuration before the producer microtask.
    mutable.keyId = 'changed-alias';
    mutable.modelId = 'changed-model';
    mutable.baseUrl = 'https://changed.invalid';
    mutable.apiKey = 'changed-fixture-only';
    headers['x-query-version'] = 'after';
    limits.contextWindow = 2048;
    recipe.steps[0].label = 'after';
    recipe.steps.push({ label: 'added' });
    recipe.weights[0] = 9;
    const second = session.embed(mutable, 'same', identity, adapter);
    expect(adapter).not.toHaveBeenCalled();

    expect(await first).toEqual([1]);
    expect(await second).toEqual([2]);
    const captured = adapter.mock.calls[0][0];
    expect(captured).toEqual(original);
    expect(captured).not.toBe(mutable);
    expect(captured.customHeaders).not.toBe(headers);
    expect(captured.limits).not.toBe(limits);
    expect(captured.extraBody!.recipe).not.toBe(recipe);
    expect(adapter.mock.calls[1][0]).toEqual(mutable);
    expect(await session.embed(original, 'same', identity, adapter)).toEqual([1]);
    expect(await session.embed(mutable, 'same', identity, adapter)).toEqual([2]);
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(session.diagnostics).toMatchObject({ embeddingCalls: 2, embeddingReuses: 2 });
  });

  it('reuses nested AsyncLocalStorage scope and isolates concurrent logical queries', async () => {
    expect(currentRetrievalQuerySession()).toBeUndefined();
    const barrier = deferred<void>();
    const entered = deferred<void>();
    const adapter = controlled();
    let left!: RetrievalQuerySession;
    let right!: RetrievalQuerySession;
    const a = withRetrievalQuerySession(async () => {
      left = currentRetrievalQuerySession()!;
      const first = left.embed(model, 'same', identity, adapter.embed);
      await withRetrievalQuerySession(async () => {
        expect(currentRetrievalQuerySession()).toBe(left);
        const nested = left.embed(model, 'same', identity, adapter.embed);
        entered.resolve();
        await barrier.promise;
        expect(currentRetrievalQuerySession()).toBe(left);
        expect(await nested).toEqual([1]);
      });
      return first;
    });
    await entered.promise;
    const b = withRetrievalQuerySession(async () => {
      right = currentRetrievalQuerySession()!;
      const result = right.embed(model, 'same', identity, adapter.embed);
      await Promise.resolve();
      expect(currentRetrievalQuerySession()).toBe(right);
      return result;
    });
    await Promise.resolve();
    expect(right).not.toBe(left);
    expect(adapter.calls).toHaveLength(2);
    adapter.calls[0].result.resolve([1]);
    adapter.calls[1].result.resolve([2]);
    barrier.resolve();
    expect(await a).toEqual([1]);
    expect(await b).toEqual([2]);
    expect(left.diagnostics).toMatchObject({ embeddingCalls: 1, embeddingReuses: 1 });
    expect(right.diagnostics).toMatchObject({ embeddingCalls: 1, embeddingReuses: 0 });
    expect(currentRetrievalQuerySession()).toBeUndefined();
    await withRetrievalQuerySession(async () => {
      expect(currentRetrievalQuerySession()).not.toBe(left);
      expect(currentRetrievalQuerySession()).not.toBe(right);
    });
  });

  it('last-holder abort listener reentrancy starts fresh work before release returns', async () => {
    const session = new RetrievalQuerySession();
    const holder = new AbortController();
    const orphan = deferred<number[]>();
    const fresh = deferred<number[]>();
    const started = deferred<void>();
    let replacement!: Promise<number[]>;
    const adapter = vi.fn((_m: ResolvedModel, _t: string, signal?: AbortSignal) => {
      if (adapter.mock.calls.length === 1) {
        signal!.addEventListener(
          'abort',
          () => {
            replacement = session.embed(model, 'same', identity, adapter);
          },
          { once: true },
        );
        started.resolve();
        return orphan.promise;
      }
      return fresh.promise;
    });
    const first = outcome(session.embed(model, 'same', identity, adapter, holder.signal));
    await started.promise;
    holder.abort('last-holder-left');
    expect(await first).toEqual({ status: 'rejected', reason: 'last-holder-left' });
    fresh.resolve([10]);
    expect(await replacement).toEqual([10]);
    orphan.resolve([99]);
    await outcome(orphan.promise);
    await Promise.resolve();
    await Promise.resolve();
    expect(await session.embed(model, 'same', identity, adapter)).toEqual([10]);
    expect(adapter).toHaveBeenCalledTimes(2);
  });
});
