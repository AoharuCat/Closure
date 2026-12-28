import { getLogger } from '@closure/shell-core/logger';
import type { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { localOnlyVectorIds } from '@closure/pi-runtime-host/model/embeddingLocalOnlyGuard';
import {
  searchWriterVectors,
  vectorIntegrationAvailable,
  vectorIntegrationDescriptor,
  vectorIntegrationLastEmbedAtMs,
} from './vectorIntegration';

export const LOCAL_EMBEDDING_WARM_TTL_MS = 120_000;

/**
 * True only when the active embedding provider is remote, or a local runtime reports
 * a loaded backend session (`observedRuntime !== null`) AND completed an embed recently.
 * Never confuse admission acceptance (`accepting === true`) with ONNX process warmness.
 */
export function vectorIntegrationEmbeddingWarm(): boolean {
  if (!vectorIntegrationAvailable()) return false;
  const descriptor = vectorIntegrationDescriptor();
  if (!descriptor) return false;
  if (descriptor.mode === 'remote') return true;
  if ('observedRuntime' in descriptor && descriptor.observedRuntime === null) return false;
  const lastEmbedAt = vectorIntegrationLastEmbedAtMs();
  if (lastEmbedAt === null) return false;
  return Date.now() - lastEmbedAt <= LOCAL_EMBEDDING_WARM_TTL_MS;
}

/**
 * Soft wait budget when local embedding ONNX utility process is idle-unloaded / cold-starting.
 * Must stay well below caller timeouts (8-10s) so `<5ms` FTS5/CJK lexical craft hits are never
 * discarded while the background single-flight warmup finishes.
 */
export const CRAFT_COLD_START_DENSE_BUDGET_MS = 2_500;

/**
 * Hard cap for warm dense vector search so a slow provider/runtime never drags `query_craft`
 * past caller timeouts (8-10s); exceeding it degrades cleanly to lexical FTS5/CJK hits.
 */
export const CRAFT_WARM_DENSE_BUDGET_MS = 4_000;

/**
 * Hard cap for craft reranking so a slow local/remote reranker falls back to RRF ordering
 * instead of stalling `query_craft`.
 */
export const CRAFT_RERANK_TIMEOUT_MS = 3_000;

export interface CraftDenseSearchResult {
  readonly dense: Awaited<ReturnType<typeof searchWriterVectors>>;
  readonly vectorSelection?: { basis: unknown; assertCurrent: () => void };
  readonly coldStartDegraded: boolean;
  readonly warmTimedOut?: boolean;
}

async function runWithLinkedTimeout<T>(input: {
  readonly budgetMs: number;
  readonly abortName: string;
  readonly signal?: AbortSignal;
  readonly run: (signal: AbortSignal) => Promise<T>;
}): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  const { signal, abortName, run } = input;
  const budgetMs = Math.max(10, input.budgetMs);
  signal?.throwIfAborted();
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const budgetToken = Symbol(abortName);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const budgetPromise = new Promise<typeof budgetToken>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException(abortName, 'AbortError'));
      resolve(budgetToken);
    }, budgetMs);
  });
  const workPromise = run(controller.signal);
  // Prevent unhandled rejection if the budget timer wins and workPromise rejects later.
  void workPromise.catch(() => undefined);
  try {
    const raced = await Promise.race([workPromise, budgetPromise]);
    signal?.throwIfAborted();
    if (raced === budgetToken || timedOut) return { timedOut: true };
    return { timedOut: false, value: raced };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

export async function runCraftRerankWithTimeout<T>(input: {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fallback: () => T;
  readonly onTimeout?: () => void;
  readonly run: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
  const budgetMs = Math.max(10, input.timeoutMs ?? CRAFT_RERANK_TIMEOUT_MS);
  try {
    const outcome = await runWithLinkedTimeout({
      budgetMs,
      abortName: 'craft-rerank-timeout',
      signal: input.signal,
      run: input.run,
    });
    if (outcome.timedOut) {
      getLogger().warn(
        { timeoutMs: budgetMs },
        'craft rerank exceeded hard timeout; falling back to RRF ordering',
      );
      input.onTimeout?.();
      return input.fallback();
    }
    return outcome.value;
  } catch (error) {
    input.signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') {
      getLogger().warn(
        { timeoutMs: budgetMs },
        'craft rerank aborted on timeout; falling back to RRF ordering',
      );
      input.onTimeout?.();
      return input.fallback();
    }
    throw error;
  }
}

export async function searchCraftDenseWithColdStartBudget(input: {
  readonly query: string;
  readonly ids: readonly string[];
  readonly limit: number;
  readonly localOnly: boolean;
  readonly session: RetrievalQuerySession;
  readonly signal?: AbortSignal;
  readonly captureArchiveSelection: boolean;
  readonly coldStartBudgetMs?: number;
  readonly warmBudgetMs?: number;
}): Promise<CraftDenseSearchResult> {
  const { query, ids, limit, localOnly, session, signal, captureArchiveSelection } = input;
  let vectorSelection: { basis: unknown; assertCurrent: () => void } | undefined;
  const onArchiveSelection = captureArchiveSelection
    ? (basis: unknown, assertCurrent: () => void) => {
        vectorSelection = { basis, assertCurrent };
      }
    : undefined;
  let isWarm = false;
  let budgetMs = Math.max(10, input.coldStartBudgetMs ?? CRAFT_COLD_START_DENSE_BUDGET_MS);
  const degradedResult = (): CraftDenseSearchResult => {
    getLogger().warn(
      { budgetMs, warm: isWarm },
      isWarm
        ? 'craft dense search exceeded warm budget; returning lexical FTS5/CJK hits'
        : 'craft dense search exceeded cold-start budget; returning lexical FTS5/CJK hits while local embedding warms up',
    );
    return {
      dense: [],
      vectorSelection: undefined,
      coldStartDegraded: !isWarm,
      ...(isWarm ? { warmTimedOut: true } : {}),
    };
  };
  try {
    const vectorIds = await localOnlyVectorIds(localOnly, ids, session.diagnostics.fallbacks);
    // Use real embedding warmness rather than admission acceptance so idle-unloaded or
    // never-responded local ONNX runtimes stay inside the soft budget and preserve FTS5 hits.
    isWarm = vectorIntegrationEmbeddingWarm();
    if (query.trim().length === 0 || vectorIds.length === 0) {
      const dense = await searchWriterVectors(query, 'craft', vectorIds, limit, {
        signal,
        session,
        onArchiveSelection,
      });
      return { dense, vectorSelection, coldStartDegraded: false };
    }
    budgetMs = Math.max(
      10,
      isWarm
        ? (input.warmBudgetMs ?? CRAFT_WARM_DENSE_BUDGET_MS)
        : (input.coldStartBudgetMs ?? CRAFT_COLD_START_DENSE_BUDGET_MS),
    );
    const outcome = await runWithLinkedTimeout({
      budgetMs,
      abortName: isWarm ? 'craft-dense-warm-budget' : 'craft-dense-cold-start-budget',
      signal,
      run: (budgetSignal) =>
        searchWriterVectors(query, 'craft', vectorIds, limit, {
          signal: budgetSignal,
          session,
          onArchiveSelection,
        }),
    });
    if (outcome.timedOut) return degradedResult();
    return { dense: outcome.value, vectorSelection, coldStartDegraded: false };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') return degradedResult();
    getLogger().warn({ err: String(error) }, 'craft vector search degraded to FTS');
    return { dense: [], vectorSelection: undefined, coldStartDegraded: false };
  }
}
