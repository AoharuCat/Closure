import type { ChainModelFallback, ModelConfig, ModelRef } from '@closure/shared-contracts';
import { fallbackReasonLabel, modelRouteLabel } from '../../shared/model/modelDisplay';

export type ModelFallbackTranslate = (
  key: string,
  params?: Record<string, string | number>,
) => string;

export type ModelFallbackAttemptFacts = {
  readonly modelRef: ModelRef;
  readonly phase?: string;
  readonly physicalTarget?: {
    readonly modelRef: ModelRef;
    readonly fallbackIndex: number;
  };
};

export type ModelFallbackAttribution = {
  /** Attempt-order aligned hop chains (oldest hop first); empty unless attribution is unique. */
  readonly matches: readonly (readonly ChainModelFallback[])[];
  /** Records without a unique attempt stay visible once (loose), never duplicated inline. */
  readonly loose: readonly ChainModelFallback[];
};

const sameRef = (a: ModelRef, b: ModelRef): boolean =>
  a.keyId === b.keyId && a.modelId === b.modelId;

const phaseConflict = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && a !== b;

/**
 * Compatibility plus evidence score for pairing one fallback record (the final hop) with one
 * admitted attempt. Run/node/role exist only on the fallback record; an attempt exposes modelRef,
 * phase, physicalTarget and fallbackIndex. Conflicting phases or a recorded physical target that
 * the record does not land on are never paired.
 */
function attributionScore(
  attempt: ModelFallbackAttemptFacts,
  fallback: ChainModelFallback,
): number {
  if (phaseConflict(attempt.phase, fallback.phase)) return -1;
  const target = attempt.physicalTarget;
  if (target !== undefined) {
    if (!sameRef(fallback.to, target.modelRef) || fallback.attempt !== target.fallbackIndex)
      return -1;
  } else if (!sameRef(fallback.to, attempt.modelRef)) {
    return -1;
  }
  let score = 0;
  if (attempt.phase !== undefined && fallback.phase !== undefined) score += 2;
  if (target !== undefined) score += 3;
  if (sameRef(fallback.from, attempt.modelRef)) score += 1;
  return score;
}

/** Earlier hop of the same run/node/role that handed over to `hop.from`, only when unique. */
function uniquePredecessor(
  hop: ChainModelFallback,
  records: readonly ChainModelFallback[],
  consumed: readonly boolean[],
): number {
  let found = -1;
  for (const [index, record] of records.entries()) {
    if (
      consumed[index] ||
      record.runId !== hop.runId ||
      record.nodeId !== hop.nodeId ||
      record.role !== hop.role ||
      record.attempt >= hop.attempt ||
      phaseConflict(record.phase, hop.phase) ||
      !sameRef(record.to, hop.from)
    )
      continue;
    if (found !== -1) return -1;
    found = index;
  }
  return found;
}

/**
 * Attribute each recorded fallback to at most one attempt. Only a mutual unique best pair is locked
 * and consumed; ties or contradictory facts stay loose, so a record is never guessed onto a second
 * attempt and cross-run duplicates cannot be silently crossed.
 */
export function attributeModelFallbacks(
  attempts: readonly ModelFallbackAttemptFacts[],
  fallbacks: readonly ChainModelFallback[] | undefined,
): ModelFallbackAttribution {
  const records = fallbacks ?? [];
  const matchedIndex = attempts.map(() => -1);
  const consumed = records.map(() => false);
  if (attempts.length > 0 && records.length > 0) {
    for (;;) {
      let locked = false;
      for (const [i, attempt] of attempts.entries()) {
        if (matchedIndex[i] !== -1) continue;
        let fallbackScore = -1;
        let fallbackIndex = -1;
        let fallbackTies = 0;
        for (const [j, fallback] of records.entries()) {
          if (consumed[j]) continue;
          const score = attributionScore(attempt, fallback);
          if (score < 0) continue;
          if (score > fallbackScore) {
            fallbackScore = score;
            fallbackIndex = j;
            fallbackTies = 1;
          } else if (score === fallbackScore) {
            fallbackTies += 1;
          }
        }
        if (fallbackTies !== 1) continue;
        let attemptScore = -1;
        let attemptIndex = -1;
        let attemptTies = 0;
        for (const [k, other] of attempts.entries()) {
          if (matchedIndex[k] !== -1) continue;
          const score = attributionScore(other, records[fallbackIndex]!);
          if (score < 0) continue;
          if (score > attemptScore) {
            attemptScore = score;
            attemptIndex = k;
            attemptTies = 1;
          } else if (score === attemptScore) {
            attemptTies += 1;
          }
        }
        if (attemptTies !== 1 || attemptIndex !== i) continue;
        matchedIndex[i] = fallbackIndex;
        consumed[fallbackIndex] = true;
        locked = true;
      }
      if (!locked) break;
    }
  }
  // Multi-hop: walk back from each locked final hop through unique same-run predecessors.
  const chains = matchedIndex.map((index) => {
    if (index === -1) return [];
    const chain = [records[index]!];
    for (;;) {
      const previous = uniquePredecessor(chain[0]!, records, consumed);
      if (previous === -1) break;
      consumed[previous] = true;
      chain.unshift(records[previous]!);
    }
    return chain;
  });
  return {
    matches: chains,
    loose: records.filter((_, index) => !consumed[index]),
  };
}

/** One recorded fallback: provider/model from → to, kind label (raw unknown reason), attempt ordinal. */
export function ModelFallbackRow({
  modelConfig,
  fallback,
  t,
}: {
  modelConfig: ModelConfig | undefined;
  fallback: ChainModelFallback;
  t: ModelFallbackTranslate;
}) {
  const reason = fallbackReasonLabel(fallback.reason, t);
  return (
    <p className="workbench-child-fallback" data-model-fallback-attempt={fallback.attempt}>
      {t('workbench.child.fallbackFromTo', {
        from: modelRouteLabel(modelConfig, fallback.from),
        to: modelRouteLabel(modelConfig, fallback.to),
      })}
      {' · '}
      {t('workbench.child.fallbackAttempt', { attempt: fallback.attempt })}
      {reason ? ` · ${reason}` : ''}
    </p>
  );
}
