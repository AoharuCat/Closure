import { describe, expect, it } from 'vitest';
import type { SdkNwmCallbackResult, SdkNwmCommand, SourceRef } from '@closure/shared-contracts';
import {
  EmbeddedSqliteGraphRuntime as SdkNwmRuntime,
  type SdkNwmOperationAuthority,
} from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const source: SourceRef = {
  work: { namespace: 'project', registryId: '00001', workId: 'book-1' },
  domain: 'chapter-file',
  sourceId: 'ch-1',
  clock: 'chapter-file-sha',
  revision: 'a'.repeat(64),
};

const binding = {
  projectId: '00001',
  viewId: 'view',
  generationId: 'generation',
  sourceSetSha256: 'a'.repeat(64),
  extractionRecipeId: 'extract',
  embeddingRecipeId: 'recipe',
};

const buildCommand: SdkNwmCommand = {
  method: 'build',
  binding,
  projection: {
    chunks: [{ id: 'c1', text: 'Alpha', source, span: { start: 0, end: 5 } }],
    entities: [],
    relations: [],
  },
};

describe('EmbeddedSqliteGraphRuntime physical retirement and callback join', () => {
  it('waits for an in-flight embedding callback to settle before close() resolves and aborts the operation', async () => {
    const runtime = new SdkNwmRuntime({
      dbPath: ':memory:',
      config: {
        ownerId: '00001',
        embedding: { modelName: 'EmbeddingGemma 2', recipeId: 'recipe', dimension: 4 },
      },
    });
    await runtime.start();

    const callbackStarted = deferred<AbortSignal>();
    const callbackResult = deferred<SdkNwmCallbackResult>();

    const authority: SdkNwmOperationAuthority = {
      signal: new AbortController().signal,
      revalidate: async () => {},
      assertCurrent: () => {},
      callback: async (_req, ctx) => {
        callbackStarted.resolve(ctx.signal);
        return callbackResult.promise;
      },
    };

    const opPromise = runtime.execute(buildCommand, authority);
    const opRejected = expect(opPromise).rejects.toThrow();

    const callbackSignal = await callbackStarted.promise;
    expect(callbackSignal.aborted).toBe(false);

    let closeSettled = false;
    const closing = runtime.close().then(() => {
      closeSettled = true;
    });

    // Closing must immediately abort the in-flight callback signal and wait until it settles!
    expect(callbackSignal.aborted).toBe(true);
    await Promise.resolve();
    expect(closeSettled).toBe(false);

    callbackResult.resolve({
      kind: 'embed',
      recipeId: 'recipe',
      vectors: [[1, 0, 0, 0]],
    });

    await opRejected;
    await closing;
    expect(closeSettled).toBe(true);
    expect(runtime.status).toEqual({ state: 'stopped' });
  });

  it('retains failed status when SQLite open fails on an invalid directory path, while close() resolves cleanly', async () => {
    const runtime = new SdkNwmRuntime({
      // Null byte in path triggers deterministic open failure on all platforms
      dbPath: '/invalid\0path/graphs.sqlite',
      config: {
        ownerId: '00001',
        embedding: { modelName: 'EmbeddingGemma 2', recipeId: 'recipe', dimension: 4 },
      },
    });
    await expect(runtime.start()).rejects.toThrow();
    expect(runtime.status.state).toBe('failed');
    await expect(runtime.close()).resolves.toBeUndefined();
    expect(runtime.status.state).toBe('failed');
  });
});
