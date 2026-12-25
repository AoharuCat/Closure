import type {
  PiNativeOperationOneShotInput,
  SdkNwmCallbackResult,
} from '@closure/shared-contracts';
import type { VectorEmbeddingProvider } from '../db/vectorIntegration';
import type { EmbeddingRequestContext } from '@closure/pi-runtime-host/model/localEmbedding/types';
import type { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { validateVector } from '@closure/storage-engine/db/vectorStore';
import { registerPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { runRoutedNativeOperationOneShot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import type { SdkNwmOperationAuthority } from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';

type Callback = SdkNwmOperationAuthority['callback'];
type CallbackContext = Parameters<Callback>[1];
export interface SdkNwmHostCallbackOptions {
  /** An already-bound original/native operation, configured role, source
   * validator and budget lineage. This adapter never creates an operation. */
  model: Omit<PiNativeOperationOneShotInput, 'userContent' | 'history' | 'systemPrompt' | 'abort'>;
  embedding: {
    provider: VectorEmbeddingProvider;
    context: EmbeddingRequestContext;
    session?: RetrievalQuerySession;
    /** Required live original/index owner admission. It must retain the real
     * permission and budget reservation through physical provider settlement.
     * No permissive default or new permission issuer exists in this adapter. */
    execute<T>(call: CallbackContext, work: () => Promise<T>): Promise<T>;
  };
}

/** Both SDK query and index callbacks reuse the host's physical call owners.
 * SDK requests select text only, never accounts, models, paths or allowances. */
export function createSdkNwmHostCallbacks(options: SdkNwmHostCallbackOptions): Callback {
  const model = { ...options.model };
  const embedding = options.embedding;
  return async (request, call): Promise<SdkNwmCallbackResult> => {
    call.signal.throwIfAborted();
    if (request.kind === 'llm') {
      const result = await runRoutedNativeOperationOneShot({
        ...model,
        invocationKey: `${model.invocationKey}:sdk:${call.operationId}:${call.callbackId}`,
        userContent: request.prompt,
        ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
        abort: call.signal,
      });
      call.signal.throwIfAborted();
      return { kind: 'llm', content: result.content };
    }
    const provider = embedding.provider;
    const descriptor = provider.descriptor;
    const base = embedding.context;
    if (
      base.projectId !== call.command.binding.projectId ||
      base.indexGeneration !== call.command.binding.generationId ||
      ('selectionRevision' in descriptor &&
        base.selectionRevision !== descriptor.selectionRevision) ||
      descriptor.recipeId !== call.command.binding.embeddingRecipeId
    ) {
      throw new Error('sdk-nwm/embedding-authority-mismatch');
    }
    const signal = base.signal ? AbortSignal.any([base.signal, call.signal]) : call.signal;
    const context: EmbeddingRequestContext = { ...base, signal };
    const inputs = request.texts.map((text) =>
      request.role === 'query'
        ? { kind: 'query' as const, text }
        : { kind: 'document' as const, title: '', text },
    );
    const result = await embedding.execute(call, async () => {
      signal.throwIfAborted();
      context.assertCurrent?.();
      return provider.embed(context, inputs, embedding.session);
    });
    signal.throwIfAborted();
    context.assertCurrent?.();
    if (
      result.projectId !== context.projectId ||
      result.requestId !== context.requestId ||
      result.indexGeneration !== context.indexGeneration ||
      result.selectionRevision !== context.selectionRevision ||
      result.recipe.id !== descriptor.recipeId ||
      result.vectors.length !== inputs.length
    ) {
      throw new Error('sdk-nwm/embedding-result-mismatch');
    }
    return {
      kind: 'embed',
      recipeId: descriptor.recipeId,
      vectors: result.vectors.map((vector) => validateVector(vector, descriptor.dimension)),
    };
  };
}

registerPiDurableHostPorts({
  sdkNwmHostCallbacks: { createSdkNwmHostCallbacks: createSdkNwmHostCallbacks as never },
});
