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

export interface CraftDenseSearchResult {
  readonly dense: Awaited<ReturnType<typeof searchWriterVectors>>;
  readonly vectorSelection?: { basis: unknown; assertCurrent: () => void };
  readonly coldStartDegraded: boolean;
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
}): Promise<CraftDenseSearchResult> {
  const { query, ids, limit, localOnly, session, signal, captureArchiveSelection } = input;
  let vectorSelection: { basis: unknown; assertCurrent: () => void } | undefined;
  const onArchiveSelection = captureArchiveSelection
    ? (basis: unknown, assertCurrent: () => void) => {
        vectorSelection = { basis, assertCurrent };
      }
    : undefined;
  let timedOut = false;
  let budgetMs = Math.max(10, input.coldStartBudgetMs ?? CRAFT_COLD_START_DENSE_BUDGET_MS);
  try {
    const vectorIds = await localOnlyVectorIds(localOnly, ids, session.diagnostics.fallbacks);
    // Use real embedding warmness rather than admission acceptance so idle-unloaded or
    // never-responded local ONNX runtimes stay inside the soft budget and preserve FTS5 hits.
    const needsColdStartGuard =
      query.trim().length > 0 && vectorIds.length > 0 && !vectorIntegrationEmbeddingWarm();
    if (!needsColdStartGuard) {
      const dense = await searchWriterVectors(query, 'craft', vectorIds, limit, {
        signal,
        session,
        onArchiveSelection,
      });
      return { dense, vectorSelection, coldStartDegraded: false };
    }
    budgetMs = Math.max(10, input.coldStartBudgetMs ?? CRAFT_COLD_START_DENSE_BUDGET_MS);
    const budgetController = new AbortController();
    const onCallerAbort = () => budgetController.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) budgetController.abort(signal.reason);
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const budgetToken = Symbol('craft-cold-start-budget');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budgetPromise = new Promise<typeof budgetToken>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        budgetController.abort(new DOMException('craft-dense-cold-start-budget', 'AbortError'));
        resolve(budgetToken);
      }, budgetMs);
    });
    const searchPromise = searchWriterVectors(query, 'craft', vectorIds, limit, {
      signal: budgetController.signal,
      session,
      onArchiveSelection,
    });
    // Prevent unhandled rejection if the budget timer wins and searchPromise rejects later.
    void searchPromise.catch(() => undefined);
    try {
      const raced = await Promise.race([searchPromise, budgetPromise]);
      signal?.throwIfAborted();
      if (raced === budgetToken || timedOut) {
        getLogger().warn(
          { budgetMs },
          'craft dense search exceeded cold-start budget; returning lexical FTS5/CJK hits while local embedding warms up',
        );
        return { dense: [], vectorSelection: undefined, coldStartDegraded: true };
      }
      return { dense: raced, vectorSelection, coldStartDegraded: false };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (timedOut) {
      getLogger().warn(
        { budgetMs },
        'craft dense search exceeded cold-start budget; returning lexical FTS5/CJK hits while local embedding warms up',
      );
      return { dense: [], vectorSelection: undefined, coldStartDegraded: true };
    }
    getLogger().warn({ err: String(error) }, 'craft vector search degraded to FTS');
    return { dense: [], vectorSelection: undefined, coldStartDegraded: false };
  }
}
