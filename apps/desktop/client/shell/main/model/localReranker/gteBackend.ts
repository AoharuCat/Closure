import { GTE_PAIR_LIMIT } from '@closure/shell-core/model/localReranker/windows';
import {
  LocalRerankCleanupError,
  type LocalRerankSession,
  type PairTokenizer,
} from '@closure/shell-core/model/localReranker/types';
import { LocalEmbeddingError } from '../localEmbedding/types';

interface TokenTensor {
  type: 'int64' | 'int32';
  data: BigInt64Array | Int32Array;
  dims: number[];
}
interface Tokenizer {
  (text: string | string[], options: Record<string, unknown>): Record<string, TokenTensor>;
}
interface Tensor {
  type: string;
  data: ArrayLike<number>;
  dims: readonly number[];
  dispose(): void | Promise<void>;
}
interface OrtSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  inputMetadata: readonly { name: string; isTensor: boolean; type: string }[];
  run(feeds: Record<string, Tensor>): Promise<Record<string, Tensor>>;
  release(): Promise<void>;
}
export interface GteOrtModule {
  Tensor: new (type: 'int64' | 'int32', data: BigInt64Array | Int32Array, dims: number[]) => Tensor;
  InferenceSession: {
    create(bytes: Uint8Array, options: Record<string, unknown>): Promise<OrtSession>;
  };
}
export interface GteTokenizerModule {
  env: { allowRemoteModels: boolean; allowLocalModels: boolean; useFSCache: boolean };
  AutoTokenizer: {
    from_pretrained(directory: string, options: Record<string, unknown>): Promise<Tokenizer>;
  };
}
/** Invoked inside Task9's admitted worker. Modules and verified bytes come from its trusted owner.
 * No AutoModelForSequenceClassification: Transformers4.3.1 does not implement model_type=new. */
export async function loadGteSession(input: {
  directory: string;
  graph: Uint8Array;
  fingerprint: string;
  transformers: GteTokenizerModule;
  ort: GteOrtModule;
  signal: AbortSignal;
  /** Resolves only after Task9 positively observes termination of this exact worker. */
  interrupt(reason: unknown): Promise<void>;
}): Promise<LocalRerankSession> {
  const { transformers, ort, signal } = input;
  signal.throwIfAborted();
  transformers.env.allowRemoteModels = false;
  transformers.env.allowLocalModels = true;
  transformers.env.useFSCache = false;
  const retained = new Set<Tensor>();
  const attempted = new Set<Tensor>();
  const cleanupErrors: unknown[] = [];
  let session: OrtSession | undefined;
  let invalid: { error: unknown } | undefined;
  let terminated = false;
  let termination: Promise<void> | undefined;
  let disposal: Promise<void> | undefined;
  const interrupt = (reason: unknown): Promise<void> => {
    invalid ??= { error: reason };
    termination ??= Promise.resolve()
      .then(() => input.interrupt(reason))
      .then(() => {
        terminated = true;
        retained.clear();
      });
    return termination;
  };
  // A cancellation race may finish only at real operation settlement or acknowledged
  // exact-worker exit. Rejected termination never substitutes for either fact.
  const physical = async <T>(work: Promise<T>, ownedSignal?: AbortSignal): Promise<T> => {
    const observed = work.then(
      (value) => ({ kind: 'work' as const, value }),
      (error) => ({ kind: 'error' as const, error }),
    );
    let abort!: () => void;
    const exited = new Promise<{ kind: 'exit' }>((resolve) => {
      const watch = (stop: Promise<void>) => {
        void stop.then(
          () => resolve({ kind: 'exit' }),
          () => {},
        );
      };
      if (termination) watch(termination);
      abort = () => watch(interrupt(ownedSignal!.reason));
      ownedSignal?.addEventListener('abort', abort, { once: true });
      if (ownedSignal?.aborted) abort();
    });
    try {
      const result = await Promise.race([observed, exited]);
      if (result.kind === 'exit')
        throw ownedSignal?.reason ?? invalid?.error ?? new Error('GTE worker terminated');
      if (result.kind === 'error') throw result.error;
      return result.value;
    } finally {
      ownedSignal?.removeEventListener('abort', abort);
    }
  };
  const assertUsable = () => {
    if (invalid) throw invalid.error;
    if (disposal || terminated) throw new Error('GTE session disposed');
  };
  const cleanup = async (ownedSignal?: AbortSignal) => {
    const failures: unknown[] = [];
    if (!terminated)
      for (const tensor of retained) {
        if (attempted.has(tensor)) continue;
        attempted.add(tensor);
        try {
          await physical(
            Promise.resolve().then(() => tensor.dispose()),
            ownedSignal,
          );
          retained.delete(tensor);
        } catch (error) {
          if (!terminated) {
            failures.push(error);
            cleanupErrors.push(error);
          }
        }
        if (terminated) break;
      }
    return failures;
  };
  const dispose = (ownedSignal?: AbortSignal): Promise<void> =>
    (disposal ??= (async () => {
      await cleanup(ownedSignal);
      const failures = [...cleanupErrors];
      // Tensor failure cannot suppress the native release attempt.
      if (session && !terminated) {
        try {
          await physical(
            Promise.resolve().then(() => session!.release()),
            ownedSignal,
          );
        } catch (error) {
          if (!terminated) failures.push(error);
        }
      }
      if (failures.length) {
        try {
          await interrupt(new AggregateError(failures, 'GTE cleanup failed'));
        } catch (error) {
          failures.push(error);
        }
        throw new LocalRerankCleanupError(failures, 'GTE physical cleanup failed');
      }
      retained.clear();
    })());
  let tokenizer: Tokenizer;
  try {
    tokenizer = await physical(
      transformers.AutoTokenizer.from_pretrained(input.directory, { local_files_only: true }),
      signal,
    );
    signal.throwIfAborted();
    // Bytes-only construction refuses an unaccounted external-data dependency.
    const nativeSession = await physical(
      ort.InferenceSession.create(input.graph, {
        executionProviders: ['cpu'],
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
        executionMode: 'sequential',
      }),
      signal,
    );
    session = nativeSession;
    signal.throwIfAborted();
    if (
      !nativeSession.inputNames.includes('input_ids') ||
      nativeSession.inputNames.some(
        (name) => !['input_ids', 'attention_mask', 'token_type_ids'].includes(name),
      ) ||
      nativeSession.outputNames.length !== 1 ||
      nativeSession.outputNames[0] !== 'logits' ||
      nativeSession.inputMetadata.length !== nativeSession.inputNames.length ||
      new Set(nativeSession.inputMetadata.map((meta) => meta.name)).size !==
        nativeSession.inputNames.length ||
      nativeSession.inputMetadata.some(
        (meta) =>
          !nativeSession.inputNames.includes(meta.name) ||
          !meta.isTensor ||
          !['int64', 'int32'].includes(meta.type),
      )
    ) {
      throw new Error(
        'Unsupported actual GTE graph signature; no feed or classifier output was guessed',
      );
    }
  } catch (error) {
    invalid ??= { error };
    try {
      await dispose(signal);
      if (!session && !terminated) await interrupt(error);
    } catch (cleanupError) {
      throw new LocalRerankCleanupError([error, cleanupError], 'GTE initialization cleanup failed');
    }
    throw error;
  }
  const native = session;
  const tokenize = (query: string | string[], documents?: string | string[], padding = false) =>
    tokenizer(query, {
      ...(documents === undefined ? { add_special_tokens: false } : { text_pair: documents }),
      padding,
      truncation: false,
      return_tensor: true,
      return_token_type_ids: true,
    });
  const counts: PairTokenizer = {
    async count(text, ownedSignal) {
      assertUsable();
      ownedSignal?.throwIfAborted();
      const count = tokenize(text).input_ids.data.length;
      ownedSignal?.throwIfAborted();
      return count;
    },
    async countPair(query, document, ownedSignal) {
      assertUsable();
      ownedSignal?.throwIfAborted();
      const count = tokenize(query, document).input_ids.data.length;
      ownedSignal?.throwIfAborted();
      return count;
    },
  };
  return {
    tokenizer: counts,
    fingerprint: input.fingerprint,
    async score(query, documents, ownedSignal, observation) {
      assertUsable();
      ownedSignal.throwIfAborted();
      if (documents.length < 1 || documents.length > 4)
        throw new Error('GTE batch must contain1–4 pairs');
      const encoded = tokenize(
        documents.map(() => query),
        [...documents],
        true,
      );
      const ids = encoded.input_ids;
      if (
        !ids ||
        ids.dims.length !== 2 ||
        ids.dims[0] !== documents.length ||
        ids.dims[1] > GTE_PAIR_LIMIT ||
        ids.dims[1] < 1
      ) {
        throw new Error('GTE pair exceeds explicit token budget');
      }
      let failure: { error: unknown } | undefined;
      let scores: number[] | undefined;
      try {
        const feeds: Record<string, Tensor> = {};
        for (const meta of native.inputMetadata) {
          const token = encoded[meta.name];
          if (
            !token ||
            token.type !== meta.type ||
            token.dims.length !== 2 ||
            token.dims.some((n, i) => n !== ids.dims[i]) ||
            token.data.length !== ids.data.length
          )
            throw new Error('Tokenizer lacks required actual graph feed: ' + meta.name);
          const tensor = new ort.Tensor(token.type, token.data, token.dims);
          retained.add(tensor);
          feeds[meta.name] = tensor;
        }
        ownedSignal.throwIfAborted();
        observation?.onDispatch?.();
        const output = await physical(native.run(feeds), ownedSignal);
        for (const tensor of Object.values(output)) retained.add(tensor);
        const logits = output.logits;
        observation?.onReturned?.(logits?.data.length ?? 0);
        ownedSignal.throwIfAborted();
        if (
          !logits ||
          logits.type !== 'float32' ||
          logits.data.length !== documents.length ||
          !(
            (logits.dims.length === 1 && logits.dims[0] === documents.length) ||
            (logits.dims.length === 2 &&
              logits.dims[0] === documents.length &&
              logits.dims[1] === 1)
          )
        )
          throw new LocalEmbeddingError('invalid-vector', 'Invalid GTE logit count/shape');
        scores = Array.from(logits.data);
        if (scores.some((n) => !Number.isFinite(n)))
          throw new LocalEmbeddingError('invalid-vector', 'Non-finite GTE logits');
      } catch (error) {
        failure = { error };
        invalid ??= failure;
      }
      const cleanupFailures = await cleanup(ownedSignal);
      if (cleanupFailures.length) {
        invalid ??= { error: new AggregateError(cleanupFailures, 'GTE tensor disposal failed') };
        try {
          await dispose(ownedSignal);
        } catch (error) {
          throw new LocalRerankCleanupError(
            [...cleanupFailures, error],
            'GTE tensor disposal failed',
          );
        }
        throw new LocalRerankCleanupError(cleanupFailures, 'GTE tensor disposal failed');
      }
      if (ownedSignal.aborted) {
        invalid ??= { error: ownedSignal.reason };
        await dispose(ownedSignal);
        throw ownedSignal.reason;
      }
      if (failure) throw failure.error;
      return scores!;
    },
    dispose,
  };
}
