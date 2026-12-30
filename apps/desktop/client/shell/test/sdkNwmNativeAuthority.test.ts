import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PiNativeOperationOneShotInput, SdkNwmCommand } from '@closure/shared-contracts';
import type { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import type { VectorIntegrationOwner } from '../main/db/vectorIntegration';
import type {
  EmbeddingInput,
  EmbeddingRequestContext,
} from '@closure/pi-runtime-host/model/localEmbedding/types';
import {
  createRecipe,
  describeEmbeddingRecipe,
} from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createSdkNwmNativeAuthority } from '../main/runtime/piDurable/sdkNwmNative';

const native = vi.hoisted(() => vi.fn(async () => ({ content: 'scoped answer' })));
const published = vi.hoisted(() => ({ current: undefined as VectorIntegrationOwner | undefined }));
vi.mock('../main/db/vectorIntegration', () => ({
  publishedVectorIntegrationOwner: () => published.current,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedNativeOperationOneShot: native,
}));

const descriptor = describeEmbeddingRecipe(
  createRecipe({
    mode: 'local',
    selectionRevision: 'selection',
    dimension: 128,
    build: {
      transformers: '4.3.2',
      ort: '1.31.1',
      platform: 'win32',
      arch: 'x64',
      provider: 'cpu',
      nativePayloadSha256: 'a'.repeat(64),
    },
  }),
);
const binding = {
  projectId: '00001',
  viewId: 'view',
  generationId: 'generation',
  sourceSetSha256: 'b'.repeat(64),
  extractionRecipeId: 'deterministic-v1',
  embeddingRecipeId: descriptor.recipeId,
};
const model: Omit<
  PiNativeOperationOneShotInput,
  'userContent' | 'history' | 'systemPrompt' | 'abort'
> = {
  operation: {
    projectPath: 'synthetic',
    sessionId: 'original',
    originalRequestId: 'original-request',
  },
  role: 'sdk-retrieval:query_story',
  source: 'sdk-nwm-retrieval',
  invocationKey: 'query-step',
  attempt: 1,
};
const vector = () => Array.from({ length: 128 }, (_, index) => (index === 0 ? 1 : 0));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(kind: 'index' | 'query' = 'index') {
  const cancellation = new AbortController();
  const embed = vi.fn(
    async (context: EmbeddingRequestContext, inputs: readonly EmbeddingInput[]) => ({
      projectId: context.projectId,
      requestId: context.requestId,
      indexGeneration: context.indexGeneration,
      selectionRevision: context.selectionRevision,
      recipe: { id: descriptor.recipeId },
      vectors: inputs.map(vector),
    }),
  );
  const drain = vi.fn(async () => {});
  const owner = {
    provider: { descriptor, embed },
    selectionRevision: 'selection',
    assertCurrent: vi.fn(),
    resources: { drain },
  } as unknown as VectorIntegrationOwner;
  published.current = owner;
  const embedding = {
    provider: owner.provider,
    selectionRevision: 'selection',
    recipeId: descriptor.recipeId,
    dimension: 128,
    modelName: descriptor.model,
  };
  const scope = {
    projectId: '00001',
    context: { contextSha256: 'c'.repeat(64) },
    assertSourcesCurrent: vi.fn(),
    revalidate: vi.fn(async () => {}),
  } as unknown as NarrativeReadScope;
  const assertCurrent = vi.fn();
  const authority = createSdkNwmNativeAuthority({
    kind,
    binding,
    embedding,
    scope,
    signal: cancellation.signal,
    assertCurrent,
    revalidate: async () => {},
    ...(kind === 'query' ? { model } : {}),
  });
  const command: SdkNwmCommand =
    kind === 'index'
      ? { method: 'build', binding, projection: { chunks: [], entities: [], relations: [] } }
      : { method: 'retrieve', binding, query: 'key', topK: 3 };
  const call = {
    command,
    operationId: 'worker-operation',
    callbackId: 'callback',
    signal: cancellation.signal,
  };
  return { authority, owner, embedding, scope, assertCurrent, cancellation, embed, drain, call };
}

beforeEach(() => {
  native.mockClear();
});
describe('native SDK callback admission lifetime', () => {
  it('builds with document embeddings under the admitted index action and never bootstraps an LLM', async () => {
    const f = fixture();
    const result = await f.authority.callback(
      { kind: 'embed', role: 'document', texts: ['source A', 'source B'] },
      f.call,
    );
    expect(result).toMatchObject({ kind: 'embed', recipeId: descriptor.recipeId });
    expect(f.embed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        projectId: '00001',
        requestId: 'worker-operation:callback',
        indexGeneration: 'generation',
        priority: 'background',
      }),
      [
        { kind: 'document', title: '', text: 'source A' },
        { kind: 'document', title: '', text: 'source B' },
      ],
    );
    expect(native).not.toHaveBeenCalled();
    await f.authority.close();
  });

  it('refuses model, query embedding and a foreign view on an index action before physical dispatch', async () => {
    const f = fixture();
    expect(() => f.authority.callback({ kind: 'llm', prompt: 'unissued root' }, f.call)).toThrow(
      'purpose-mismatch',
    );
    expect(() =>
      f.authority.callback({ kind: 'embed', role: 'query', texts: ['key'] }, f.call),
    ).toThrow('purpose-mismatch');
    expect(() =>
      f.authority.callback(
        { kind: 'embed', role: 'document', texts: ['key'] },
        {
          ...f.call,
          command: { ...f.call.command, binding: { ...binding, viewId: 'foreign' } },
        },
      ),
    ).toThrow('purpose-mismatch');
    expect(f.embed).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
    await f.authority.close();
  });

  it('reuses the genuine query role and operation on the actual native one-shot router', async () => {
    const f = fixture('query');
    await expect(
      f.authority.callback({ kind: 'llm', prompt: 'eligible chunks only' }, f.call),
    ).resolves.toEqual({ kind: 'llm', content: 'scoped answer' });
    expect(native).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: model.operation,
        role: model.role,
        source: model.source,
        userContent: 'eligible chunks only',
        invocationKey: 'query-step:sdk:worker-operation:callback',
      }),
    );
    await f.authority.close();
  });

  it('retains the query operation while giving each physical embedding callback its own request identity', async () => {
    const f = fixture('query');
    try {
      for (const callbackId of ['query-one', 'query-two']) {
        await f.authority.callback(
          { kind: 'embed', role: 'query', texts: [callbackId] },
          { ...f.call, callbackId },
        );
      }
      expect(f.embed.mock.calls.map(([context]) => context.requestId)).toEqual([
        'query-step:sdk:worker-operation:query-one',
        'query-step:sdk:worker-operation:query-two',
      ]);
      expect(
        f.embed.mock.calls.every(
          ([context]) =>
            context.logicalQueryId === model.invocationKey &&
            context.projectId === binding.projectId &&
            context.indexGeneration === binding.generationId,
        ),
      ).toBe(true);
      expect(native).not.toHaveBeenCalled();
    } finally {
      await f.authority.close();
    }
  });

  it('rejects vectors when the original/source guard becomes invalid during physical inference', async () => {
    const f = fixture();
    f.embed.mockImplementation(async (context, inputs) => {
      f.assertCurrent.mockImplementation(() => {
        throw new Error('original-revoked');
      });
      return {
        projectId: context.projectId,
        requestId: context.requestId,
        indexGeneration: context.indexGeneration,
        selectionRevision: context.selectionRevision,
        recipe: { id: descriptor.recipeId },
        vectors: inputs.map(vector),
      };
    });
    await expect(
      f.authority.callback({ kind: 'embed', role: 'document', texts: ['source'] }, f.call),
    ).rejects.toThrow('original-revoked');
    await f.authority.close();
  });

  it('does not settle close before the provider promise and physical resources drain', async () => {
    const f = fixture(),
      entered = deferred<void>(),
      finish = deferred<void>(),
      draining = deferred<void>(),
      exit = deferred<void>();
    f.embed.mockImplementation(async (context, inputs) => {
      entered.resolve();
      await finish.promise;
      return {
        projectId: context.projectId,
        requestId: context.requestId,
        indexGeneration: context.indexGeneration,
        selectionRevision: context.selectionRevision,
        recipe: { id: descriptor.recipeId },
        vectors: inputs.map(vector),
      };
    });
    f.drain.mockImplementation(async () => {
      draining.resolve();
      await exit.promise;
    });
    const callback = f.authority.callback(
      { kind: 'embed', role: 'document', texts: ['source'] },
      f.call,
    );
    const rejected = expect(callback).rejects.toThrow('callbacks-closed');
    await entered.promise;
    let closed = false;
    const close = f.authority.close().then(() => {
      closed = true;
    });
    expect(closed).toBe(false);
    expect(f.drain).not.toHaveBeenCalled();
    finish.resolve();
    await rejected;
    await draining.promise;
    expect(closed).toBe(false);
    exit.resolve();
    await close;
    expect(closed).toBe(true);
  });

  it('requires the actual published model owner and refuses remote embedding without native reservation', async () => {
    const f = fixture();
    published.current = { ...f.owner };
    expect(() => f.authority.assertCurrent()).toThrow('owner-changed');
    published.current = {
      ...f.owner,
      provider: { ...f.owner.provider, descriptor: { ...descriptor, mode: 'remote' } },
    } as unknown as VectorIntegrationOwner;
    expect(() =>
      createSdkNwmNativeAuthority({
        kind: 'index',
        binding,
        scope: f.scope,
        embedding: { ...f.embedding, provider: published.current!.provider },
        signal: f.cancellation.signal,
        assertCurrent: f.assertCurrent,
        revalidate: async () => {},
      }),
    ).toThrow('remote-embedding-budget-unavailable');
    expect(f.embed).not.toHaveBeenCalled();
    await f.authority.close();
  });

  it('deduplicates index revalidate and passes lightweight assertCurrent into embed while keeping query revalidate intact', async () => {
    const idx = fixture('index');
    const idxRevalidate = vi.fn(async () => {});
    const idxAuthority = createSdkNwmNativeAuthority({
      kind: 'index',
      binding,
      embedding: idx.embedding,
      scope: idx.scope,
      signal: idx.cancellation.signal,
      assertCurrent: idx.assertCurrent,
      revalidate: idxRevalidate,
    });
    vi.mocked(idx.assertCurrent).mockClear();
    vi.mocked(idx.scope.assertSourcesCurrent).mockClear();
    vi.mocked(idx.scope.revalidate).mockClear();
    expect(idxAuthority.revalidatedScope).toBe(idx.scope);
    await idxAuthority.revalidate();
    expect(idx.scope.revalidate).toHaveBeenCalledTimes(1);
    expect(idxRevalidate).not.toHaveBeenCalled();
    expect(idx.assertCurrent).toHaveBeenCalledTimes(2);
    expect(idx.scope.assertSourcesCurrent).not.toHaveBeenCalled();

    vi.mocked(idx.assertCurrent).mockClear();

    idx.embed.mockImplementation(async (context, inputs) => {
      const beforeCalls = vi.mocked(idx.scope.assertSourcesCurrent).mock.calls.length;
      const beforeAssertCurrent = vi.mocked(idx.assertCurrent).mock.calls.length;
      // Simulate multiple mid-inference checks inside LocalEmbeddingRuntime.infer().
      const checkCurrent = context.assertCurrent;
      expect(checkCurrent).toBeTypeOf('function');
      checkCurrent!();
      checkCurrent!();
      checkCurrent!();
      checkCurrent!();
      expect(idx.scope.assertSourcesCurrent).toHaveBeenCalledTimes(beforeCalls);
      expect(idx.assertCurrent).toHaveBeenCalledTimes(beforeAssertCurrent + 4);
      return {
        projectId: context.projectId,
        requestId: context.requestId,
        indexGeneration: context.indexGeneration,
        selectionRevision: context.selectionRevision,
        recipe: { id: descriptor.recipeId },
        vectors: inputs.map(vector),
      };
    });
    await idxAuthority.callback({ kind: 'embed', role: 'document', texts: ['chunk'] }, idx.call);
    // 1x on callback entry + 1x after embed returns; 0x during embed.
    expect(idx.scope.assertSourcesCurrent).toHaveBeenCalledTimes(2);
    // 1x entry + 2x revalidate (pre/post assertAuthorityLive) + 4x mid-embed + 1x post-embed.
    expect(idx.assertCurrent).toHaveBeenCalledTimes(8);
    await idxAuthority.close();

    const qry = fixture('query');
    const qryRevalidate = vi.fn(async () => {});
    const qryAuthority = createSdkNwmNativeAuthority({
      kind: 'query',
      binding,
      embedding: qry.embedding,
      scope: qry.scope,
      signal: qry.cancellation.signal,
      assertCurrent: qry.assertCurrent,
      revalidate: qryRevalidate,
      model,
    });
    await qryAuthority.revalidate();
    expect(qryRevalidate).toHaveBeenCalledTimes(1);
    expect(qry.scope.revalidate).toHaveBeenCalledTimes(1);
    await qryAuthority.close();

    // Closing or revoking during await scope.revalidate() must fail closed before returning.
    const closingIdx = fixture('index');
    const closeAuthority = createSdkNwmNativeAuthority({
      kind: 'index',
      binding,
      embedding: closingIdx.embedding,
      scope: closingIdx.scope,
      signal: closingIdx.cancellation.signal,
      assertCurrent: closingIdx.assertCurrent,
      revalidate: async () => {},
    });
    vi.mocked(closingIdx.scope.revalidate).mockImplementationOnce(async () => {
      closingIdx.assertCurrent.mockImplementation(() => {
        throw new Error('revoked-during-revalidate');
      });
    });
    await expect(closeAuthority.revalidate()).rejects.toThrow('revoked-during-revalidate');
    await closeAuthority.close();
  });
});
