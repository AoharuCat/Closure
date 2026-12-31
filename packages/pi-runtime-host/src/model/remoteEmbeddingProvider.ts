import type { EmbeddingResponse, ModelRef, ResolvedModel } from '@closure/shared-contracts';
import { generateEmbeddings, normalizeBaseUrl } from '@closure/model-protocols';
import type {
  L3VectorEmbeddingProvider,
  L3VectorEmbeddingResult as VectorEmbeddingResult,
} from '@closure/shell-core/core/l3RuntimePorts';
import type { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';

type VectorEmbeddingProvider = L3VectorEmbeddingProvider<
  EmbeddingRequestContext,
  EmbeddingInput,
  RetrievalQuerySession,
  RemoteEmbeddingDescriptor
>;
import { validateVector, vectorDigest } from '@closure/storage-engine/db/vectorStore';
import type { EmbeddingInput } from './localEmbedding/types';
import type { EmbeddingRequestContext } from './localEmbedding/types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { snapshotContext } from './localEmbedding/recipe';
import { isLocalEmbeddingKey, isProjectIdLocalOnly } from './embeddingLocalOnlyGuard';

export const REMOTE_EMBEDDING_REQUEST_TIMEOUT_MS = 30_000;

const preprocessing = Object.freeze({
  query: 'text-verbatim:v1',
  document: 'nonempty-title+newline+text-verbatim:v1',
});
type RemoteIdentity = {
  readonly mode: 'remote';
  readonly model: string;
  readonly modelRef: Readonly<ModelRef>;
  /** Digest of the actual normalized endpoint; URL credentials/query parameters are never exposed. */
  readonly endpointIdentity: string;
  readonly protocol: 'openai-compatible' | 'anthropic-compatible';
  readonly selectionRevision: string;
  readonly dimension: number;
  readonly preprocessing: typeof preprocessing;
};
/** Configuration identity, NOT proof of immutable upstream weights/tokenizer or a local artifact. */
export type RemoteEmbeddingDescriptor = RemoteIdentity & { readonly recipeId: string };

/** Native owner is carried to the physical endpoint, including its actual batch.
 * This scope neither selects accounts nor issues permission or a budget. */
export interface NativeRemoteEmbeddingAdmission {
  execute(
    input: {
      model: ResolvedModel;
      descriptor: RemoteEmbeddingDescriptor;
      request: EmbeddingRequestContext;
      inputCount: number;
      payloadSha256: string;
    },
    dispatch: () => Promise<EmbeddingResponse>,
  ): Promise<EmbeddingResponse>;
}
const nativeEmbedding = new AsyncLocalStorage<NativeRemoteEmbeddingAdmission>();
export function withNativeRemoteEmbeddingAdmission<T>(
  admission: NativeRemoteEmbeddingAdmission,
  work: () => Promise<T>,
): Promise<T> {
  return nativeEmbedding.run(admission, work);
}

function identity(value: RemoteIdentity): RemoteIdentity {
  if (
    !value.selectionRevision ||
    !value.modelRef.keyId ||
    !value.modelRef.modelId ||
    value.model !== value.modelRef.modelId ||
    !['openai-compatible', 'anthropic-compatible'].includes(value.protocol) ||
    !/^[a-f0-9]{64}$/.test(value.endpointIdentity) ||
    !Number.isSafeInteger(value.dimension) ||
    value.dimension <= 0 ||
    vectorDigest(value.preprocessing) !== vectorDigest(preprocessing)
  )
    throw new Error('remote-embedding/invalid-descriptor');
  return Object.freeze({
    mode: 'remote',
    model: value.model,
    modelRef: Object.freeze({ keyId: value.modelRef.keyId, modelId: value.modelRef.modelId }),
    endpointIdentity: value.endpointIdentity,
    protocol: value.protocol,
    selectionRevision: value.selectionRevision,
    dimension: value.dimension,
    preprocessing,
  });
}
export function normalizeRemoteEmbeddingDescriptor(
  value: RemoteEmbeddingDescriptor,
): RemoteEmbeddingDescriptor {
  const normalized = identity(value);
  if (vectorDigest(normalized) !== value.recipeId)
    throw new Error('remote-embedding/recipe-descriptor-mismatch');
  return Object.freeze({ ...normalized, recipeId: value.recipeId });
}

/** Existing writers already assemble body/identity text. Preserve every byte and any separate title. */
function textInput(input: EmbeddingInput): string {
  if (input.kind !== 'query' && input.kind !== 'document')
    throw new Error('remote-embedding/text-only');
  if (
    typeof input.text !== 'string' ||
    !input.text.trim() ||
    (input.kind === 'document' && typeof input.title !== 'string')
  ) {
    throw new Error('remote-embedding/invalid-text');
  }
  return input.kind === 'document' && input.title.length
    ? `${input.title}\n${input.text}`
    : input.text;
}

export interface RemoteEmbeddingResult extends VectorEmbeddingResult {
  usage?: EmbeddingResponse['usage'];
}
export function createRemoteEmbeddingProvider(options: {
  model: ResolvedModel;
  selectionRevision: string;
  /** Dimension observed/selected by the real remote selection owner; checked against EVERY response. */
  dimension: number;
  assertCurrent(): void;
}): VectorEmbeddingProvider {
  const configuration = vectorDigest(JSON.stringify(options.model));
  const model: ResolvedModel = structuredClone(options.model);
  if (
    model.capability !== 'embedding' ||
    (model.protocol !== 'openai-compatible' && model.protocol !== 'anthropic-compatible')
  ) {
    throw new Error('remote-embedding/explicit-http-embedding-model-required');
  }
  const endpoint = normalizeBaseUrl(model.baseUrl);
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('remote-embedding/http-endpoint-required');
  const semantic = identity({
    mode: 'remote',
    model: model.modelId,
    modelRef: { keyId: model.keyId, modelId: model.modelId },
    protocol: model.protocol,
    endpointIdentity: vectorDigest(endpoint),
    selectionRevision: options.selectionRevision,
    dimension: options.dimension,
    preprocessing,
  });
  const descriptor = Object.freeze({ ...semantic, recipeId: vectorDigest(semantic) });
  const check = () => {
    options.assertCurrent();
    if (
      vectorDigest(JSON.stringify(options.model)) !== configuration ||
      options.selectionRevision !== descriptor.selectionRevision ||
      options.dimension !== descriptor.dimension
    ) {
      throw new Error('remote-embedding/selection-changed');
    }
  };
  check();
  const provider: VectorEmbeddingProvider = {
    descriptor,
    async embed(context, inputs, session): Promise<RemoteEmbeddingResult> {
      const captured = snapshotContext(context);
      if (isProjectIdLocalOnly(captured.projectId) && !isLocalEmbeddingKey(model.keyId)) {
        throw Object.assign(
          new Error('[local-only-model-blocked] remote embedding is disabled for this project'),
          { code: 'local-only-model-blocked' },
        );
      }
      check();
      captured.signal?.throwIfAborted();
      if (captured.selectionRevision !== descriptor.selectionRevision)
        throw new Error('remote-embedding/selection-changed');
      if (!Array.isArray(inputs) || !inputs.length) throw new Error('remote-embedding/empty-input');
      const texts = inputs.map(textInput);
      const query = inputs.every((input) => input.kind === 'query');
      const call = async (signal?: AbortSignal) => {
        check();
        signal?.throwIfAborted();
        const native = nativeEmbedding.getStore();
        const dispatch = () =>
          generateEmbeddings(
            model,
            { input: texts },
            {
              signal,
              callId: captured.requestId,
              ...(native ? { embeddingAttemptPolicy: 'single-dispatch' as const } : {}),
              taskType: query ? 'kb-query-embed' : 'kb-index-embed',
            },
          );
        const response = native
          ? await native.execute(
              {
                model,
                descriptor,
                request: { ...captured, signal },
                inputCount: texts.length,
                payloadSha256: vectorDigest(texts),
              },
              dispatch,
            )
          : await dispatch();
        check();
        signal?.throwIfAborted();
        if (!Array.isArray(response.embeddings) || response.embeddings.length !== texts.length)
          throw new Error('remote-embedding/cardinality-mismatch');
        const vectors = response.embeddings.map((vector) =>
          validateVector(vector, descriptor.dimension),
        );
        return { vectors, ...(response.usage === undefined ? {} : { usage: response.usage }) };
      };
      // The existing request-scoped flight owns deduplication/cancellation. No provider cache or retry layer.
      const result =
        session && query && texts.length === 1
          ? {
              vectors: [
                await session.embed(
                  model,
                  texts[0]!,
                  {
                    modelRevision: descriptor.recipeId,
                    recipe: descriptor.recipeId,
                    modality: 'text',
                    preprocessing: vectorDigest({
                      preprocessing,
                      projectId: captured.projectId,
                      logicalQueryId: captured.logicalQueryId,
                    }),
                  },
                  async (_model, _text, signal) => (await call(signal)).vectors[0]!,
                  captured.signal,
                ),
              ],
            }
          : await call(captured.signal);
      check();
      captured.signal?.throwIfAborted();
      return {
        projectId: captured.projectId,
        requestId: captured.requestId,
        indexGeneration: captured.indexGeneration,
        selectionRevision: captured.selectionRevision,
        recipe: { id: descriptor.recipeId },
        ...result,
      };
    },
  };
  return Object.freeze(provider);
}
