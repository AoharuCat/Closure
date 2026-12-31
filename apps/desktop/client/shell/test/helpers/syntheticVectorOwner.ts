import { createHash } from 'node:crypto';
import type {
  EmbeddingDimension,
  EmbeddingInput,
  EmbeddingRequestContext,
} from '@closure/pi-runtime-host/model/localEmbedding/types';
import { createRecipe, describeEmbeddingRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { closeVectorIntegration, installVectorIntegration } from '../../main/db/vectorIntegration';

export { closeVectorIntegration };

export interface SyntheticVectorOwnerOptions {
  readonly dimension?: EmbeddingDimension;
  readonly selectionRevision?: string;
  readonly nativePayloadSha256?: string;
  readonly embed?: (
    texts: readonly string[],
    context: EmbeddingRequestContext,
    inputs: readonly EmbeddingInput[],
  ) => Promise<number[][]> | number[][];
}

export function deterministicUnitVector(text: string, dimension: number = 128): number[] {
  const hash = createHash('sha256').update(text).digest('hex');
  const vec = Array<number>(dimension).fill(0);
  vec[0] = 1;
  if (dimension > 1) {
    vec[1 + (parseInt(hash.slice(0, 4), 16) % (dimension - 1))] = 1;
  }
  return vec;
}

/**
 * Installs a synthetic local `VectorIntegrationOwner` backed by real `SqliteVecVectorStore`
 * and `LocalResources` without loading any ONNX/Transformer model weights.
 */
export function installSyntheticVectorOwner(
  directory: string,
  options: SyntheticVectorOwnerOptions = {},
) {
  const dimension: EmbeddingDimension = options.dimension ?? 128;
  const selectionRevision = options.selectionRevision ?? 'synthetic-test-vector-owner';
  const recipe = createRecipe({
    mode: 'local',
    selectionRevision,
    dimension,
    build: {
      transformers: '4.3.2',
      ort: '1.31.1',
      platform: 'win32',
      arch: 'x64',
      provider: 'cpu',
      nativePayloadSha256: options.nativePayloadSha256 ?? 'a'.repeat(64),
    },
  });
  const descriptor = describeEmbeddingRecipe(recipe);
  const calls: Array<{ texts: string[]; context: EmbeddingRequestContext }> = [];
  installVectorIntegration({
    directory,
    selectionRevision,
    resources: createLocalResources(),
    assertCurrent() {},
    unload: async () => {},
    provider: {
      descriptor,
      async embed(context, inputs) {
        const texts = inputs.map((input) => ('text' in input ? input.text : JSON.stringify(input)));
        calls.push({ texts, context });
        const vectors = options.embed
          ? await options.embed(texts, context, inputs)
          : texts.map((text) => deterministicUnitVector(text, dimension));
        return {
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          recipe: { id: recipe.id },
          vectors,
        };
      },
    },
  });
  return {
    recipe,
    descriptor,
    calls,
    clearCalls() {
      calls.length = 0;
    },
  };
}
