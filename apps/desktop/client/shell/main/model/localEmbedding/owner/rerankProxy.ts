import { GTE_FILES, GTE_MODEL, GTE_REVISION } from '../../localReranker/catalog';
import {
  LocalRerankCleanupError,
  type LocalRerankBackend,
  type LocalRerankSession,
  type RerankScoreObservation,
} from '@closure/shell-core/model/localReranker/types';
import { LocalEmbeddingError } from '../types';
import { MAX_TEXT_BYTES } from '../recipe';
import type { RuntimeBroker } from './broker';
import { record } from './protocol';

export const GTE_GRAPH_BYTES = GTE_FILES.find(
  (file) => file.path === 'onnx/model_quantized.onnx',
)!.size;
export const GTE_FINGERPRINT = `${GTE_MODEL}@${GTE_REVISION}:q8`;
export const RERANK_TEXT_BYTES = MAX_TEXT_BYTES;
export type RerankCount =
  | { sessionId: string; kind: 'text'; text: string }
  | { sessionId: string; kind: 'pair'; query: string; document: string };
export type RerankScore = { sessionId: string; query: string; documents: string[] };
function text(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= RERANK_TEXT_BYTES &&
    Buffer.byteLength(value) <= RERANK_TEXT_BYTES
  );
}
export function rerankCount(value: unknown): RerankCount {
  if (
    !record(value) ||
    typeof value.sessionId !== 'string' ||
    value.sessionId.length > 256 ||
    !(
      (value.kind === 'text' && text(value.text) && Object.keys(value).length === 3) ||
      (value.kind === 'pair' &&
        text(value.query) &&
        text(value.document) &&
        Object.keys(value).length === 4)
    )
  ) {
    throw new LocalEmbeddingError('invalid-input', 'Expected bounded rerank token-count payload');
  }
  return value as RerankCount;
}
export function rerankScore(value: unknown): RerankScore {
  if (
    !record(value) ||
    typeof value.sessionId !== 'string' ||
    value.sessionId.length > 256 ||
    !text(value.query) ||
    !Array.isArray(value.documents) ||
    value.documents.length < 1 ||
    value.documents.length > 4 ||
    !Array.from(value.documents).every(text) ||
    Object.keys(value).length !== 3
  ) {
    throw new LocalEmbeddingError('invalid-input', 'Expected bounded 1–4 rerank pairs');
  }
  return {
    sessionId: value.sessionId,
    query: value.query,
    documents: [...value.documents] as string[],
  };
}
/** No queue or resource acquisition here: Task11's provider already holds that exact lane. */
export function createRerankProxy(broker: RuntimeBroker, valid: () => boolean) {
  let generation = 0,
    loading = false,
    stopped = false;
  let current: LocalRerankSession | undefined;
  const physical = new Set<Promise<unknown>>();
  function track<T>(promise: Promise<T>): Promise<T> {
    physical.add(promise);
    void promise.then(
      () => physical.delete(promise),
      () => physical.delete(promise),
    );
    return promise;
  }
  function assertCurrent() {
    if (stopped || !valid())
      throw new LocalEmbeddingError('unavailable', 'Shared rerank carrier is no longer current');
  }
  async function malformed(message: string): Promise<never> {
    const error = new LocalEmbeddingError('fresh-process-required', message);
    broker.invalidate(error);
    await broker.retireFailed();
    throw error;
  }
  const backend: LocalRerankBackend = {
    async load(signal) {
      assertCurrent();
      signal.throwIfAborted();
      if (loading || current || generation === Number.MAX_SAFE_INTEGER)
        throw new LocalEmbeddingError(
          'unavailable',
          'Previous GTE session requires settlement/disposal',
        );
      loading = true;
      const sessionId = `${broker.session}:${broker.epoch}:gte:${++generation}`;
      try {
        let reply: unknown;
        try {
          reply = await track(broker.request('rerank-load', null, signal, GTE_GRAPH_BYTES));
        } catch (error) {
          if (error instanceof LocalEmbeddingError && error.code === 'disposal-failed') {
            throw new LocalRerankCleanupError([error], 'GTE unpublished-load cleanup failed');
          }
          throw error;
        }
        try {
          signal.throwIfAborted();
          assertCurrent();
        } catch (error) {
          // The ACK detached request cancellation, but Main has not published a
          // reachable session yet. Retain the load callback and graph until this
          // exact carrier exits; no caller can dispose the unpublished handle.
          await broker.retireFailed();
          throw error;
        }
        if (
          !record(reply) ||
          reply.sessionId !== sessionId ||
          reply.fingerprint !== GTE_FINGERPRINT ||
          Object.keys(reply).length !== 2
        ) {
          return await malformed('Malformed or stale GTE load settlement');
        }
        let closed = false;
        let closing: Promise<void> | undefined;
        const check = () => {
          assertCurrent();
          if (closed) throw new LocalEmbeddingError('unavailable', 'GTE session was disposed');
        };
        const count = async (payload: RerankCount, ownedSignal?: AbortSignal): Promise<number> => {
          check();
          ownedSignal?.throwIfAborted();
          rerankCount(payload);
          const bytes =
            payload.kind === 'text'
              ? Buffer.byteLength(payload.text)
              : Buffer.byteLength(payload.query) + Buffer.byteLength(payload.document);
          const value = await track(broker.request('rerank-count', payload, ownedSignal, bytes));
          ownedSignal?.throwIfAborted();
          check();
          if (
            !Number.isSafeInteger(value) ||
            (value as number) < 0 ||
            (value as number) > RERANK_TEXT_BYTES * 2 + 512
          )
            return malformed('Malformed GTE token count');
          return value as number;
        };
        const session: LocalRerankSession = {
          fingerprint: GTE_FINGERPRINT,
          tokenizer: {
            count: (text, signal) => count({ sessionId, kind: 'text', text }, signal),
            countPair: (query, document, signal) =>
              count({ sessionId, kind: 'pair', query, document }, signal),
          },
          async score(query, documents, ownedSignal, observed?: RerankScoreObservation) {
            check();
            ownedSignal.throwIfAborted();
            const payload = rerankScore({ sessionId, query, documents });
            const bytes =
              Buffer.byteLength(query) +
              payload.documents.reduce((sum, doc) => sum + Buffer.byteLength(doc), 0);
            const value = await track(
              broker.request('rerank-score', payload, ownedSignal, bytes, {
                onDispatch: () => {
                  if (observed?.onDispatch) observed.onDispatch();
                },
                onReturned: (count) => {
                  if (observed?.onReturned) observed.onReturned(count);
                },
              }),
            );
            ownedSignal.throwIfAborted();
            check();
            if (
              !Array.isArray(value) ||
              value.length !== payload.documents.length ||
              !Array.from(value).every((n) => typeof n === 'number' && Number.isFinite(n))
            ) {
              return malformed('Malformed GTE raw score count/values');
            }
            return value as number[];
          },
          dispose(ownedSignal?: AbortSignal) {
            if (closing) return closing;
            closed = true; // Upstream unload can arrive while an actual count/score is pending.
            closing = (async () => {
              try {
                while (physical.size) await Promise.allSettled([...physical]);
                if (broker.evidence.state === 'failed') await broker.retireFailed();
                if (!broker.settled) {
                  const value = await track(
                    broker.request('rerank-dispose', { sessionId }, ownedSignal),
                  );
                  if (value !== null) await malformed('Malformed GTE disposal settlement');
                }
              } catch (error) {
                if (error instanceof LocalEmbeddingError && error.code === 'disposal-failed') {
                  throw new LocalRerankCleanupError([error], 'GTE physical disposal failed');
                }
                throw error;
              }
              if (current === session) current = undefined;
            })();
            return closing;
          },
        };
        current = session;
        return session;
      } finally {
        loading = false;
      }
    },
  };
  return {
    backend,
    stop() {
      stopped = true;
    },
    async dispose() {
      stopped = true;
      while (physical.size) await Promise.allSettled([...physical]);
      if (current) await current.dispose();
      else if (broker.evidence.state === 'failed') await broker.retireFailed();
    },
  };
}
