import {
  vectorDigest,
  type VectorBinding,
  type VectorCandidate,
  type VectorStore,
} from './vectorStore';

/** Uses the existing SQL/read-context eligibility and final hydrate; this port supplies no scope defaults. */
export async function readQualifiedVectorCandidates<T>(
  store: VectorStore,
  vector: readonly number[],
  options: { limit: number; rowBudget: number; signal?: AbortSignal },
  source: {
    readEligible: () => Promise<{ binding: VectorBinding; keys: readonly string[] }>;
    hydrateCurrent: (candidates: readonly VectorCandidate[]) => Promise<ReadonlyMap<string, T>>;
    revalidate: () => Promise<void>;
  },
): Promise<{
  hits: Array<{ candidate: VectorCandidate; value: T }>;
  exhausted: boolean;
  rejected: number;
}> {
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    !Number.isSafeInteger(options.rowBudget) ||
    options.rowBudget < options.limit
  )
    throw new Error('vector-retrieval/invalid-query-budget');
  options.signal?.throwIfAborted();
  const eligible = await source.readEligible();
  options.signal?.throwIfAborted();
  if (vectorDigest(eligible.binding) !== vectorDigest(store.binding))
    throw new Error('vector-retrieval/binding-changed');
  // rowBudget applies to qualifying rows, never an unfiltered global search. It also bounds retries after hydration.
  // Keep alternate payloads until authoritative hydration: the nearest revision may have gone stale.
  const result = await store.search(vector, eligible.keys, {
    limit: options.rowBudget,
    rowBudget: options.rowBudget,
    deduplicateEntries: false,
  });
  options.signal?.throwIfAborted();
  const hydrated = await source.hydrateCurrent(result.candidates);
  options.signal?.throwIfAborted();
  const hits: Array<{ candidate: VectorCandidate; value: T }> = [];
  const entries = new Set<string>();
  for (const candidate of result.candidates) {
    if (hydrated.has(candidate.key) && !entries.has(candidate.entryId)) {
      hits.push({ candidate, value: hydrated.get(candidate.key)! });
      entries.add(candidate.entryId);
    }
  }
  await source.revalidate();
  options.signal?.throwIfAborted();
  return {
    hits: hits.slice(0, options.limit),
    exhausted: hits.length < options.limit && result.budgetExhausted,
    rejected: result.candidates.filter((candidate) => !hydrated.has(candidate.key)).length,
  };
}

/** Main supplies the existing computeRrfScore (k=60); rerank and authoritative hydrate stay at their current entry. */
export function fuseQualifiedRanks(
  lexicalEntryIds: readonly string[],
  vectors: readonly VectorCandidate[],
  score: (ftsRank: number | null, vecRank: number | null) => number,
): Array<{ entryId: string; score: number; vector?: VectorCandidate }> {
  const lexical = [...new Set(lexicalEntryIds)],
    dense = new Map<string, VectorCandidate>();
  for (const candidate of vectors)
    if (!dense.has(candidate.entryId)) dense.set(candidate.entryId, candidate);
  const ftsRanks = new Map(lexical.map((id, index) => [id, index + 1]));
  const vecRanks = new Map([...dense.keys()].map((id, index) => [id, index + 1]));
  return [...new Set([...lexical, ...dense.keys()])]
    .map((entryId) => {
      const vector = dense.get(entryId);
      return {
        entryId,
        score: score(ftsRanks.get(entryId) ?? null, vecRanks.get(entryId) ?? null),
        ...(vector === undefined ? {} : { vector }),
      };
    })
    .sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId));
}
