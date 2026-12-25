import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SDK_NWM_ENGINE_VERSION } from '@closure/shared-contracts/server';
import type { PiNativeOperationOneShotInput, SdkNwmCommand } from '@closure/shared-contracts';
import type { VectorEmbeddingProvider } from '../main/db/vectorIntegration';
import type { EmbeddingInput, EmbeddingRequestContext } from '@closure/pi-runtime-host/model/localEmbedding/types';
import { createSdkNwmHostCallbacks } from '../main/graphRag/hostCallbacks';
import { EmbeddedSqliteGraphRuntime as SdkNwmRuntime } from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import { sdkNwmGraphsDbPath } from '@closure/storage-engine/graphRag/runtimeResources';

const native = vi.hoisted(() => vi.fn(async () => ({ content: 'Alice' })));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedNativeOperationOneShot: native,
}));

const binding = {
  projectId: '00001',
  viewId: 'view',
  generationId: 'generation',
  sourceSetSha256: 'a'.repeat(64),
  extractionRecipeId: 'host-v1',
  embeddingRecipeId: 'recipe',
};
const command: SdkNwmCommand = {
  method: 'retrieve',
  binding,
  query: 'Who owns the key?',
  topK: 5,
};
const operation: PiNativeOperationOneShotInput['operation'] = {
  projectPath: 'synthetic',
  sessionId: 'session',
  originalRequestId: 'request',
};
const model = {
  operation,
  role: 'extraction',
  source: 'sdk-nwm',
  invocationKey: 'original-step',
  attempt: 1,
  sourceRevisions: { chapter: 'revision-1' },
  validateSource: vi.fn(async () => {}),
};

function fixture() {
  const source = new AbortController();
  const context = {
    projectId: '00001',
    requestId: 'original-request',
    logicalQueryId: 'logical-query',
    indexGeneration: 'generation',
    selectionRevision: 'selection',
    priority: 'foreground' as const,
    signal: source.signal,
    assertCurrent: vi.fn(),
  };
  const embed = vi.fn(
    async (input: EmbeddingRequestContext, inputs: readonly EmbeddingInput[]) => ({
      projectId: input.projectId,
      requestId: input.requestId,
      indexGeneration: input.indexGeneration,
      selectionRevision: input.selectionRevision,
      recipe: { id: 'recipe' },
      vectors: inputs.map(() => [1, 0, 0, 0]),
    }),
  );
  const provider = {
    descriptor: {
      mode: 'remote',
      model: 'synthetic',
      modelRef: { keyId: 'not-dispatched', modelId: 'synthetic' },
      endpointIdentity: 'b'.repeat(64),
      protocol: 'openai-compatible',
      selectionRevision: 'selection',
      dimension: 4,
      preprocessing: {
        query: 'text-verbatim:v1',
        document: 'nonempty-title+newline+text-verbatim:v1',
      },
      recipeId: 'recipe',
    },
    embed,
  } satisfies VectorEmbeddingProvider;
  const execute = vi.fn(async (_call: unknown) => {});
  const callback = createSdkNwmHostCallbacks({
    model,
    embedding: {
      provider,
      context,
      execute: async (call, work) => {
        await execute(call);
        return work();
      },
    },
  });
  const call = {
    operationId: 'embedded-op',
    callbackId: 'callback-1',
    command,
    signal: new AbortController().signal,
  };
  return { source, context, embed, provider, execute, callback, call };
}

describe('SDK host callback ownership & embedded SQLite runtime startup', () => {
  it('keeps native operation, source validator and original budget lineage on the real router', async () => {
    const f = fixture();
    expect(await f.callback({ kind: 'llm', prompt: 'Extract names' }, f.call)).toEqual({
      kind: 'llm',
      content: 'Alice',
    });
    expect(native).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ...model,
        userContent: 'Extract names',
        abort: f.call.signal,
        invocationKey: 'original-step:sdk:embedded-op:callback-1',
      }),
    );
  });

  it('submits one array embedding call inside existing admission, preserving context and vector identity', async () => {
    const f = fixture();
    expect(
      await f.callback(
        { kind: 'embed', role: 'document', texts: ['Alice owns it.', 'Bob borrows it.'] },
        f.call,
      ),
    ).toEqual({
      kind: 'embed',
      recipeId: 'recipe',
      vectors: [
        [1, 0, 0, 0],
        [1, 0, 0, 0],
      ],
    });
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.embed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...f.context, signal: expect.any(AbortSignal) }),
      [
        { kind: 'document', title: '', text: 'Alice owns it.' },
        { kind: 'document', title: '', text: 'Bob borrows it.' },
      ],
      undefined,
    );
  });

  it('does not call the provider when the existing permission/budget owner denies', async () => {
    const f = fixture();
    f.execute.mockRejectedValue(new Error('native-budget-exhausted'));
    await expect(
      f.callback({ kind: 'embed', role: 'query', texts: ['key'] }, f.call),
    ).rejects.toThrow('native-budget-exhausted');
    expect(f.embed).not.toHaveBeenCalled();
  });

  it('rejects stale recipe/generation before physical embedding', async () => {
    const f = fixture();
    await expect(
      f.callback(
        { kind: 'embed', role: 'query', texts: ['key'] },
        {
          ...f.call,
          command: { ...command, binding: { ...binding, generationId: 'other' } },
        },
      ),
    ).rejects.toThrow('embedding-authority-mismatch');
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.embed).not.toHaveBeenCalled();
  });

  it('keeps the source cancellation signal through provider settlement and refuses late vectors', async () => {
    const f = fixture();
    f.embed.mockImplementation(async (context, inputs) => {
      expect(context.signal?.aborted).toBe(false);
      f.source.abort(new Error('original-cancelled'));
      expect(context.signal?.aborted).toBe(true);
      return {
        projectId: context.projectId,
        requestId: context.requestId,
        indexGeneration: context.indexGeneration,
        selectionRevision: context.selectionRevision,
        recipe: { id: 'recipe' },
        vectors: inputs.map(() => [1, 0, 0, 0]),
      };
    });
    await expect(
      f.callback({ kind: 'embed', role: 'query', texts: ['key'] }, f.call),
    ).rejects.toThrow('original-cancelled');
  });

  it('resolves userData/sdk-nwm/graphs.sqlite deterministically', () => {
    expect(sdkNwmGraphsDbPath('C:/Users/author/AppData/Roaming/Closure')).toBe(
      path.join('C:/Users/author/AppData/Roaming/Closure', 'sdk-nwm', 'graphs.sqlite'),
    );
    expect(sdkNwmGraphsDbPath({ userDataPath: '/var/data/closure' })).toBe(
      path.join('/var/data/closure', 'sdk-nwm', 'graphs.sqlite'),
    );
  });

  it('starts embedded SQLite runtime with zero external processes and refuses revoked source before opening', async () => {
    const runtime = new SdkNwmRuntime({
      dbPath: ':memory:',
      config: {
        ownerId: '00001',
        embedding: { modelName: 'EmbeddingGemma 2', recipeId: 'recipe', dimension: 4 },
      },
    });
    await expect(
      runtime.execute(command, {
        signal: new AbortController().signal,
        revalidate: async () => {
          throw new Error('native-source-revoked');
        },
        assertCurrent: () => {},
        callback: fixture().callback,
      }),
    ).rejects.toThrow('native-source-revoked');
    expect(runtime.status).toEqual({ state: 'stopped' });

    await runtime.start();
    expect(runtime.status).toMatchObject({
      state: 'ready',
      sdkVersion: SDK_NWM_ENGINE_VERSION,
      vecAccelerated: expect.any(Boolean),
    });
    await runtime.close();
    expect(runtime.status).toEqual({ state: 'stopped' });
  });
});
