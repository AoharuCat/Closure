import os from 'node:os';
import { EMBEDDING_POLICY, formatText, MAX_TOKENS } from './recipe';
import {
  LocalEmbeddingError,
  type BackendSession,
  type EmbeddingBackend,
  type EmbeddingInput,
} from './types';

interface Tensor {
  dims: number[];
  tolist(): number[][];
  dispose?: () => void;
}
interface ModelOutput {
  sentence_embedding: Tensor;
  [key: string]: unknown;
}
interface ProcessorOutput {
  input_ids: Tensor;
  num_soft_tokens_per_image?: number[];
  [key: string]: unknown;
}
interface Processor {
  (
    text: string[] | null,
    images?: unknown[][] | null,
    audio?: null,
    video?: null,
    options?: Record<string, unknown>,
  ): Promise<ProcessorOutput>;
  tokenizer(
    text: string,
    options: Record<string, unknown>,
  ): { input_ids: Tensor; [key: string]: unknown };
  image_processor: { max_soft_tokens: number };
}
interface Model {
  (inputs: ProcessorOutput): Promise<ModelOutput>;
  sessions: Record<string, unknown>;
  dispose(): Promise<void>;
}
export const DEFAULT_ONNX_INTRA_OP_THREADS = Math.min(
  6,
  Math.max(2, Math.floor(os.cpus().length / 3)),
);
/**
 * Runtime-only ONNX allocator & threading options (kept separate from EMBEDDING_POLICY so
 * recipe.id / stored vector space compatibility is preserved).
 * Disabling ORT CPU BFCArena & mem-pattern prevents a single long craft/chapter
 * forward pass from permanently pinning 3–4+ GB of off-heap native memory.
 */
export const RUNTIME_SESSION_OPTIONS = Object.freeze({
  ...EMBEDDING_POLICY.sessionOptions,
  intraOpNumThreads: DEFAULT_ONNX_INTRA_OP_THREADS,
  enableCpuMemArena: false,
  enableMemPattern: false,
});
/**
 * Length-aware text micro-batching limits so heterogeneous batches like
 * `[#body (3,800 tok), #identity (30 tok)]` never pad short texts up to multi-thousand
 * tokens and double O(B * L^2) attention CPU & peak memory.
 */
const MAX_TEXT_MICRO_BATCH_PADDED_TOKENS = 1536;
const MAX_TEXT_MICRO_BATCH_SOLO_TOKENS = 768;
const MAX_TEXT_MICRO_BATCH_PADDING_RATIO = 2;
const MAX_IMAGE_MICRO_BATCH = 2;

function disposeTensors(container: unknown): void {
  if (!container || typeof container !== 'object') return;
  const single = container as { dispose?: unknown };
  if (typeof single.dispose === 'function') {
    try {
      (single.dispose as () => void)();
    } catch {
      /* ignore disposal errors */
    }
    return;
  }
  for (const value of Object.values(container as Record<string, unknown>)) {
    if (
      value &&
      typeof value === 'object' &&
      typeof (value as { dispose?: unknown }).dispose === 'function'
    ) {
      try {
        (value as { dispose: () => void }).dispose();
      } catch {
        /* ignore disposal errors */
      }
    }
  }
}

function partitionTextBatches(
  entries: ReadonlyArray<{ index: number; text: string; tokens: number }>,
): Array<Array<{ index: number; text: string }>> {
  const buckets: Array<{
    minTokens: number;
    maxTokens: number;
    items: Array<{ index: number; text: string }>;
  }> = [];
  for (const entry of entries) {
    if (entry.tokens > MAX_TEXT_MICRO_BATCH_SOLO_TOKENS) {
      buckets.push({
        minTokens: entry.tokens,
        maxTokens: entry.tokens,
        items: [{ index: entry.index, text: entry.text }],
      });
      continue;
    }
    let placed = false;
    for (const bucket of buckets) {
      if (bucket.maxTokens > MAX_TEXT_MICRO_BATCH_SOLO_TOKENS) continue;
      const nextMin = Math.min(bucket.minTokens, entry.tokens);
      const nextMax = Math.max(bucket.maxTokens, entry.tokens);
      const nextCount = bucket.items.length + 1;
      if (
        nextMax <= nextMin * MAX_TEXT_MICRO_BATCH_PADDING_RATIO &&
        nextCount * nextMax <= MAX_TEXT_MICRO_BATCH_PADDED_TOKENS
      ) {
        bucket.minTokens = nextMin;
        bucket.maxTokens = nextMax;
        bucket.items.push({ index: entry.index, text: entry.text });
        placed = true;
        break;
      }
    }
    if (!placed) {
      buckets.push({
        minTokens: entry.tokens,
        maxTokens: entry.tokens,
        items: [{ index: entry.index, text: entry.text }],
      });
    }
  }
  return buckets.map((bucket) => bucket.items);
}
// A rejected composite loader exposes no handle for partially created native sessions.
// Keep this process unusable for model loading, including through a new backend factory.
let nativeLoadFailure: LocalEmbeddingError | undefined;
/** The packaged utility supplies this module from its admitted dependency closure. No path or URL comes from IPC. */
export interface TransformersModule {
  env: {
    version?: unknown;
    backends?: { onnx?: { versions?: { node?: unknown } } };
    allowRemoteModels: boolean;
    allowLocalModels: boolean;
    useFSCache: boolean;
    useBrowserCache: boolean;
  };
  AutoConfig: {
    from_pretrained(
      path: string,
      options: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
  };
  AutoProcessor: {
    from_pretrained(path: string, options: Record<string, unknown>): Promise<Processor>;
  };
  AutoModel: { from_pretrained(path: string, options: Record<string, unknown>): Promise<Model> };
  RawImage: new (data: Uint8Array, width: number, height: number, channels: number) => unknown;
}
function tokenBound(output: ProcessorOutput, count: number): void {
  if (
    output.input_ids.dims.length !== 2 ||
    output.input_ids.dims[0] !== count ||
    output.input_ids.dims[1] > MAX_TOKENS ||
    output.input_ids.dims[1] < 1
  ) {
    throw new LocalEmbeddingError(
      'invalid-input',
      'Input exceeds the explicit 8192-token boundary',
    );
  }
}
function rows(output: ModelOutput, count: number): number[][] {
  if (
    JSON.stringify(output.sentence_embedding.dims) !==
    JSON.stringify([count, EMBEDDING_POLICY.nativeDimension])
  ) {
    throw new LocalEmbeddingError('invalid-vector', 'Official sentence_embedding shape differs');
  }
  return output.sentence_embedding.tolist();
}
export function createTransformersBackend(
  importModule: () => Promise<TransformersModule>,
): EmbeddingBackend {
  return {
    async load(directory, recipe, signal) {
      signal.throwIfAborted();
      if (nativeLoadFailure) throw nativeLoadFailure;
      if (recipe.build.platform !== process.platform || recipe.build.arch !== process.arch) {
        throw new LocalEmbeddingError(
          'unavailable',
          'Runtime target differs from selected local recipe',
        );
      }
      const tf = await importModule();
      signal.throwIfAborted();
      if (tf.env.version !== '4.3.2' || tf.env.backends?.onnx?.versions?.node !== '1.31.1') {
        throw new LocalEmbeddingError(
          'unavailable',
          'Unknown or mismatched observable Transformers/Node ORT versions',
        );
      }
      const runtimeBuild = Object.freeze({
        ...recipe.build,
        transformers: tf.env.version,
        ort: tf.env.backends.onnx.versions.node,
      });
      tf.env.allowRemoteModels = false;
      tf.env.allowLocalModels = true;
      tf.env.useFSCache = false;
      tf.env.useBrowserCache = false;
      const options = { local_files_only: true };
      const config = await tf.AutoConfig.from_pretrained(directory, options);
      if (config.model_type !== 'embedding_gemma2' || !config.vision_config) {
        throw new LocalEmbeddingError(
          'artifact-invalid',
          'Expected EmbeddingGemma2 text and vision configuration',
        );
      }
      config.audio_config = null;
      const processor = await tf.AutoProcessor.from_pretrained(directory, options);
      if (processor.image_processor.max_soft_tokens !== EMBEDDING_POLICY.maxSoftTokens) {
        throw new LocalEmbeddingError(
          'artifact-invalid',
          'Unexpected official image soft-token recipe',
        );
      }
      signal.throwIfAborted();
      if (nativeLoadFailure) throw nativeLoadFailure;
      let model: Model;
      try {
        model = await tf.AutoModel.from_pretrained(directory, {
          ...options,
          config,
          device: 'cpu',
          dtype: EMBEDDING_POLICY.dtype,
          session_options: RUNTIME_SESSION_OPTIONS,
        });
      } catch (error) {
        nativeLoadFailure ??= new LocalEmbeddingError(
          'fresh-process-required',
          'Composite native model load failed without a disposable handle; start a fresh utility process',
          { cause: error },
        );
        throw nativeLoadFailure;
      }
      // Return the handle even after an abort: the runtime owns physical disposal and must keep it reachable.
      let disposed = false;
      const session: BackendSession = {
        runtimeBuild,
        async infer(inputs, ownedSignal) {
          if (nativeLoadFailure) throw nativeLoadFailure;
          if (disposed)
            throw new LocalEmbeddingError('unavailable', 'Local model session was disposed');
          ownedSignal.throwIfAborted();
          const result: number[][] = new Array(inputs.length);
          const textIndices = inputs.flatMap((input, index) =>
            input.kind === 'query' || input.kind === 'document' ? [index] : [],
          );
          const imageIndices = inputs.flatMap((input, index) =>
            input.kind === 'image' || input.kind === 'pdf-page' || input.kind === 'extracted-region'
              ? [index]
              : [],
          );
          if (textIndices.length) {
            const textEntries = textIndices.map((index) => {
              const text = formatText(
                inputs[index] as Extract<EmbeddingInput, { kind: 'query' | 'document' }>,
              );
              const tokenized = processor.tokenizer(text, { truncation: false, padding: false });
              try {
                tokenBound(tokenized, 1);
                return { index, text, tokens: tokenized.input_ids.dims[1]! };
              } finally {
                disposeTensors(tokenized);
              }
            });
            const textBatches = partitionTextBatches(textEntries);
            for (let batchIndex = 0; batchIndex < textBatches.length; batchIndex += 1) {
              if (batchIndex > 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
              ownedSignal.throwIfAborted();
              const batch = textBatches[batchIndex]!;
              const batchTexts = batch.map((item) => item.text);
              let encoded: ProcessorOutput | undefined;
              let modelOutput: ModelOutput | undefined;
              try {
                encoded = await processor(batchTexts, null, null, null, {
                  truncation: false,
                  padding: true,
                });
                tokenBound(encoded, batchTexts.length);
                ownedSignal.throwIfAborted();
                modelOutput = await model(encoded);
                const output = rows(modelOutput, batchTexts.length);
                batch.forEach((item, i) => {
                  result[item.index] = output[i];
                });
              } finally {
                disposeTensors(modelOutput);
                disposeTensors(encoded);
              }
            }
          }
          ownedSignal.throwIfAborted();
          if (imageIndices.length) {
            for (let offset = 0; offset < imageIndices.length; offset += MAX_IMAGE_MICRO_BATCH) {
              if (offset > 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
              ownedSignal.throwIfAborted();
              const batchIndices = imageIndices.slice(offset, offset + MAX_IMAGE_MICRO_BATCH);
              const images = batchIndices.map((index) => {
                const image = inputs[index] as Extract<
                  EmbeddingInput,
                  { kind: 'image' | 'pdf-page' | 'extracted-region' }
                >;
                return [
                  new tf.RawImage(
                    image.rgb,
                    image.width,
                    image.height,
                    EMBEDDING_POLICY.imageChannels,
                  ),
                ];
              });
              let encoded: ProcessorOutput | undefined;
              let modelOutput: ModelOutput | undefined;
              try {
                encoded = await processor(null, images, null, null, {
                  truncation: false,
                  padding: true,
                });
                tokenBound(encoded, images.length);
                const softTokens = encoded.num_soft_tokens_per_image;
                if (
                  !softTokens ||
                  softTokens.length !== images.length ||
                  softTokens.some(
                    (count) =>
                      !Number.isSafeInteger(count) ||
                      count < 1 ||
                      count > EMBEDDING_POLICY.maxSoftTokens,
                  )
                ) {
                  throw new LocalEmbeddingError(
                    'invalid-input',
                    'Image token budget differs from locked preprocessing',
                  );
                }
                ownedSignal.throwIfAborted();
                modelOutput = await model(encoded);
                const output = rows(modelOutput, images.length);
                batchIndices.forEach((index, i) => {
                  result[index] = output[i];
                });
              } finally {
                disposeTensors(modelOutput);
                disposeTensors(encoded);
              }
            }
          }
          ownedSignal.throwIfAborted();
          if (nativeLoadFailure) throw nativeLoadFailure;
          return result;
        },
        async dispose() {
          if (disposed) return;
          await model.dispose();
          disposed = true;
        },
      };
      if (
        JSON.stringify(Object.keys(model.sessions).sort()) !==
        JSON.stringify(['model', 'vision_encoder'])
      ) {
        // Caller must receive the live handle to dispose even if qualification failed.
        return {
          ...session,
          qualificationError: new LocalEmbeddingError(
            'unavailable',
            'Unexpected ONNX sessions; audio must stay disabled',
          ),
          async infer() {
            throw new LocalEmbeddingError(
              'unavailable',
              'Unexpected ONNX sessions; audio must stay disabled',
            );
          },
        };
      }
      return session;
    },
  };
}
