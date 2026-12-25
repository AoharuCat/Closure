import type { ResolvedModel } from '@closure/shared-contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  createSharedFlight,
  type SharedFlight,
} from '@closure/shell-core/research/searchBoostFlight';
import type {
  RerankRequestIdentity,
  RerankTrace,
} from '@closure/shell-core/model/localReranker/types';

const requestSessions = new AsyncLocalStorage<RetrievalQuerySession>();

export function withRetrievalQuerySession<T>(
  fn: () => Promise<T>,
  rerankIdentity?: RerankRequestIdentity,
): Promise<T> {
  const existing = requestSessions.getStore();
  if (existing && (!rerankIdentity || existing.rerankIdentity)) return fn();
  return requestSessions.run(
    new RetrievalQuerySession(rerankIdentity ?? existing?.rerankIdentity),
    fn,
  );
}

export function currentRetrievalQuerySession(): RetrievalQuerySession | undefined {
  return requestSessions.getStore();
}

export interface QueryVectorIdentity {
  modelRevision: string;
  recipe: string;
  modality: string;
  preprocessing: string;
}

export interface LocalQueryVectorIdentity extends QueryVectorIdentity {
  projectId: string;
  logicalQueryId: string;
  inputFingerprint: string;
  modelFingerprint: string;
}

interface QueryVectorOperation {
  flight: SharedFlight<number[]>;
  signal: AbortSignal;
}

/** This object belongs to one logical query; it stores vectors, never result scopes. */
export class RetrievalQuerySession {
  constructor(readonly rerankIdentity?: RerankRequestIdentity) {}
  private readonly vectors = new Map<string, QueryVectorOperation>();
  readonly diagnostics: {
    embeddingCalls: number;
    embeddingReuses: number;
    candidates: number;
    selected: number;
    fallbacks: string[];
    rerank: string[];
    rerankTrace?: Array<
      Pick<
        RerankTrace,
        | 'recipe'
        | 'model'
        | 'state'
        | 'reason'
        | 'candidateCount'
        | 'windowSlots'
        | 'eligibleCount'
        | 'submittedPairs'
        | 'returnedScores'
      >
    >;
  } = {
    embeddingCalls: 0,
    embeddingReuses: 0,
    candidates: 0,
    selected: 0,
    fallbacks: [],
    rerank: [],
  };

  recordRerankTrace({
    recipe,
    model,
    state,
    reason,
    candidateCount,
    windowSlots,
    eligibleCount,
    submittedPairs,
    returnedScores,
  }: RerankTrace): void {
    // Request-local stage facts only; diagnostics do not duplicate the qualified evidence text.
    if (!submittedPairs) {
      if (reason && !this.diagnostics.rerank.includes(reason)) this.diagnostics.rerank.push(reason);
      return;
    }
    (this.diagnostics.rerankTrace ??= []).push({
      recipe,
      model,
      state,
      ...(reason ? { reason } : {}),
      candidateCount,
      windowSlots,
      eligibleCount,
      submittedPairs,
      returnedScores,
    });
  }

  async embed(
    model: ResolvedModel,
    text: string,
    identity: QueryVectorIdentity,
    embed: (model: ResolvedModel, text: string, signal?: AbortSignal) => Promise<number[]>,
    signal?: AbortSignal,
  ): Promise<number[]> {
    signal?.throwIfAborted();
    // Include endpoint/config identity as well as the explicit revision/recipe. Never retain credentials.
    // Resolved configuration (including extraBody) is JSON-backed. Detach it before deferring the adapter.
    const configuration = JSON.stringify(model);
    const requestModel: ResolvedModel = JSON.parse(configuration);
    const configurationRevision = createHash('sha256').update(configuration).digest('hex');
    const key = JSON.stringify([
      configurationRevision,
      text,
      identity.modelRevision,
      identity.recipe,
      identity.modality,
      identity.preprocessing,
    ]);
    return this.embedVector(key, (ownedSignal) => embed(requestModel, text, ownedSignal), signal);
  }

  /** Same logical query only; local configuration is never represented by a fabricated remote key/model. */
  embedLocal(
    identity: LocalQueryVectorIdentity,
    embed: (signal: AbortSignal) => Promise<number[]>,
    signal?: AbortSignal,
  ): Promise<number[]> {
    const key = JSON.stringify([
      'local',
      identity.projectId,
      identity.logicalQueryId,
      identity.inputFingerprint,
      identity.modelFingerprint,
      identity.modelRevision,
      identity.recipe,
      identity.modality,
      identity.preprocessing,
    ]);
    return this.embedVector(key, embed, signal);
  }

  private async embedVector(
    key: string,
    embed: (signal: AbortSignal) => Promise<number[]>,
    signal?: AbortSignal,
  ): Promise<number[]> {
    signal?.throwIfAborted();
    let pending = this.vectors.get(key);
    // release() can synchronously reenter through an adapter's abort listener before eviction returns.
    if (pending?.signal.aborted) pending = undefined;
    if (pending === undefined) {
      this.diagnostics.embeddingCalls++;
      let operationSignal!: AbortSignal;
      const flight = createSharedFlight<number[]>((controller) => {
        operationSignal = controller.signal;
        // Enroll tickets before invoking the adapter; synchronous throws follow the same eviction path.
        return Promise.resolve()
          .then(() => {
            controller.signal.throwIfAborted();
            return embed(controller.signal);
          })
          .then((vector) => {
            controller.signal.throwIfAborted();
            const detached = [...vector];
            if (!detached.length || detached.some((value) => !Number.isFinite(value)))
              throw new Error('invalid-query-vector');
            return detached;
          })
          .catch((error) => {
            if (this.vectors.get(key)?.flight === flight) this.vectors.delete(key);
            throw error;
          });
      });
      pending = { flight, signal: operationSignal };
      this.vectors.set(key, pending);
    } else this.diagnostics.embeddingReuses++;
    const operation = pending;
    const ticket = operation.flight.join();
    let released = false;
    let onAbort: (() => void) | undefined;
    const release = () => {
      if (released) return;
      released = true;
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      // Cooperative cancellation only: an adapter may still finish after every holder leaves.
      if (ticket.release() && this.vectors.get(key) === operation) this.vectors.delete(key);
    };
    try {
      const vector = await (signal
        ? Promise.race([
            ticket.promise,
            new Promise<never>((_resolve, reject) => {
              onAbort = () => {
                release();
                reject(signal.reason);
              };
              signal.addEventListener('abort', onAbort, { once: true });
              if (signal.aborted) onAbort();
            }),
          ])
        : ticket.promise);
      signal?.throwIfAborted();
      return [...vector];
    } finally {
      release();
    }
  }
}
