import type { AssetCard } from './creativeFields/assetCardUnionSchema';
import type { GraphContext, GraphEvidence, QualifiedGraphResult } from './character-graph';
import type { ReadContextH, ReadContextPov, ReadContextT } from './read-context';
import type { NarrativeAssertion, NarrativeFieldState } from './narrative-state';

export const CARD_TEMPORAL_STATE_LIMITS = Object.freeze({
  maxWork: 1200,
  maxAssertions: 128,
  maxTokens: 16000,
});

/** Reopens an existing native selection. Card IDs are never graph node IDs. */
export interface CardTemporalStateRequest {
  requestId: string;
  context: GraphContext;
  cardId: string;
  budget: { maxWork: number; maxAssertions: number; maxTokens: number };
}
export interface CardTemporalScope {
  workId: string;
  h: ReadContextH;
  t: ReadContextT;
  pov: ReadContextPov;
}
export interface CardTemporalIdentity {
  cardId: string;
  cardType: AssetCard['type'];
  subjectId: string;
  subjectType: string;
}
interface CardTemporalResultBase {
  requestId: string;
  context: GraphContext;
  work: QualifiedGraphResult['work'];
}
export type CardTemporalStateResult = CardTemporalResultBase &
  (
    | { status: 'unavailable'; reason: string; scope?: CardTemporalScope }
    | {
        status: 'available' | 'partial';
        scope: CardTemporalScope;
        identity: CardTemporalIdentity;
        /** Empty when the bounded history cannot establish a folded state. */
        fields: readonly NarrativeFieldState[];
        /** Qualified records, including counter-evidence; no total cross-domain order.
         * Each field's history follows the existing actual-time projection. */
        history: readonly NarrativeAssertion[];
        evidenceOnly: readonly NarrativeAssertion[];
        evidence: readonly { assertionId: string; evidence: GraphEvidence }[];
        gaps: readonly string[];
        truncated: boolean;
      }
  );
