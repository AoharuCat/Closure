import type { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import type { LocalEmbeddingRuntime } from './runtime';
import type {
  EmbeddingInput,
  EmbeddingRecipe,
  EmbeddingRequestContext,
  EmbeddingResult,
  GlobalEmbeddingRequestContext,
  GlobalEmbeddingResult,
  ScopedEmbeddingRequestContext,
  ScopedEmbeddingResult,
} from './types';

/** Internal shell seam for Task8 consumers; vectors do not confer source/native publication authority. */
export class LocalEmbeddingProvider {
  constructor(private readonly runtime: LocalEmbeddingRuntime) {}
  get descriptor() {
    return this.runtime.descriptor;
  }

  embed(
    context: EmbeddingRequestContext,
    inputs: readonly EmbeddingInput[],
    querySession?: RetrievalQuerySession,
  ): Promise<EmbeddingResult>;
  embed(
    context: GlobalEmbeddingRequestContext,
    inputs: readonly EmbeddingInput[],
    querySession?: RetrievalQuerySession,
  ): Promise<GlobalEmbeddingResult>;
  embed(
    context: ScopedEmbeddingRequestContext,
    inputs: readonly EmbeddingInput[],
    querySession?: RetrievalQuerySession,
  ): Promise<ScopedEmbeddingResult>;
  async embed(
    context: ScopedEmbeddingRequestContext,
    inputs: readonly EmbeddingInput[],
    querySession?: RetrievalQuerySession,
  ): Promise<ScopedEmbeddingResult> {
    return this.runtime.embed(context, inputs, querySession);
  }
}

/** Notification input for the existing generation owner; this function never allocates/publishes an index. */
export function describeEmbeddingRecipeChange(
  previous: EmbeddingRecipe | undefined,
  next: EmbeddingRecipe,
): {
  rebuildRequired: boolean;
  previousRecipe: string | null;
  nextRecipe: string;
  reason: 'initial' | 'recipe-changed' | 'unchanged';
} {
  return {
    rebuildRequired: previous?.id !== next.id,
    previousRecipe: previous?.id ?? null,
    nextRecipe: next.id,
    reason: !previous ? 'initial' : previous.id === next.id ? 'unchanged' : 'recipe-changed',
  };
}
