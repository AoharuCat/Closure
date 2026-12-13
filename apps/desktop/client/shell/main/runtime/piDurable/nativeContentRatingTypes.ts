import type {
  ContentRatingCoverage,
  ContentRatingObservation,
  ContentRatingLevels,
  DecisionBackend,
  DecisionRequest,
  DecisionResult,
  ModelRef,
  RequestedContentRating,
  SourceRef,
} from '@closure/shared-contracts';
import { contentRatingObservationSchema } from '@closure/shared-contracts';
import { z } from 'zod';

export interface NativeContentRatingOperation {
  operationId: string;
  budgetRef: string;
  cancelGeneration: number;
  signal: AbortSignal;
}
export interface NativeContentRatingBinding {
  source: SourceRef;
  coverage: ContentRatingCoverage;
  model: ModelRef;
  backend: DecisionBackend;
  modelRevision?: string;
  rubricVersion: string;
  adapterVersion: string;
  /** Native visibility/authorization fingerprint, not an output or supplier tag. */
  accessScopeKey: string;
  /** Frozen native classifier selection/connection/calibration policy fingerprint. Not itself an approval. */
  qualificationKey: string;
  /** qualified-chunks is legal only when qualify verifies the frozen classifier's actual chunk recipe qualification. */
  contextPolicy?: 'whole-source' | 'qualified-chunks';
}
export type NativeContentRatingContent =
  | { kind: 'text'; text: string }
  | { kind: 'image'; bytes: Uint8Array }
  | { kind: 'unsupported'; modality: 'audio' | 'video'; contentSha256: string };
export interface NativeContentRatingInput {
  operation: NativeContentRatingOperation;
  binding: NativeContentRatingBinding;
  content: NativeContentRatingContent;
}
export interface NativeContentRatingQualification {
  operation: NativeContentRatingOperation;
  binding: NativeContentRatingBinding;
  /** Exact projection bytes; qualify must prove this payload belongs to source, not merely check the source ID. */
  payloadSha256: string;
  chunkCharacters: number;
  contextCharacters: number;
}
export interface NativeContentRatingRecord {
  cacheKey: string;
  bindingJson: string;
  observation: ContentRatingObservation;
  operationId: string;
  budgetRef: string;
  cancelGeneration: number;
  createdAtMs: number;
}
export interface NativeContentRatingStore {
  read(
    cacheKey: string,
  ): Promise<NativeContentRatingRecord | undefined> | NativeContentRatingRecord | undefined;
  readReusableSource?(input: {
    source: SourceRef;
    contentHash: string;
    rubricVersion: string;
  }): Promise<NativeContentRatingRecord | undefined> | NativeContentRatingRecord | undefined;
  append(record: NativeContentRatingRecord): Promise<void> | void;
  readCandidate(
    cacheKey: string,
  ):
    | Promise<NativeContentRatingCandidateRecord | undefined>
    | NativeContentRatingCandidateRecord
    | undefined;
  appendCandidate(record: NativeContentRatingCandidateRecord): Promise<void> | void;
}
export interface NativeContentRatingResult {
  observation: ContentRatingObservation;
  cache: 'hit' | 'miss' | 'shared-inflight';
  complete: boolean;
  decisionRequestIds: string[];
  /** Host-only error identity for resource-pause/cancellation disposition; never persisted or projected to the solver. */
  privateFailure?: { phase: 'qualification' | 'preparation' | 'decision'; cause: unknown };
}
export interface NativeContentRatingOptions {
  store: NativeContentRatingStore;
  executeDecision(
    request: DecisionRequest,
    context: NativeContentRatingOperation,
  ): Promise<DecisionResult>;
  /** Checks live source/projection/visibility/model/rubric/adapter and chunk-policy qualification, not model self-report. */
  qualify(input: NativeContentRatingQualification): Promise<boolean> | boolean;
  /** Proves the live persisted candidate identity AND exact payload, with the original operation and classifier policy. */
  qualifyCandidate?(input: NativeContentRatingCandidateQualification): Promise<boolean> | boolean;
  /** From the admitted classifier's real input capacity, never a truncation limit. */
  chunkCharacters: number;
  contextCharacters?: number;
  /** Opt-in cross-turn / cross-model reuse for unchanged complete source observations. */
  allowReusableSourceCache?: boolean;
  now?: () => number;
}
export type NativeContentRatingCandidateBinding = Omit<NativeContentRatingBinding, 'source'> & {
  source?: never;
};
export interface NativeContentRatingCandidateInput {
  operation: NativeContentRatingOperation;
  binding: NativeContentRatingCandidateBinding;
  content: NativeContentRatingContent;
  candidate: { id: string; revision: string; payloadSha256: string };
  requested?: RequestedContentRating;
}
export interface NativeContentRatingCandidateQualification {
  operation: NativeContentRatingOperation;
  binding: NativeContentRatingCandidateBinding;
  candidate: NativeContentRatingCandidateInput['candidate'];
  payloadSha256: string;
  chunkCharacters: number;
  contextCharacters: number;
}
export const nativeContentRatingCandidateTargetSchema = z.strictObject({
  kind: z.literal('native-candidate'),
  operationId: z.string().min(1),
  candidateId: z.string().min(1),
  candidateRevision: z.string().min(1),
  payloadSha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const candidateIdentity = {
  target: nativeContentRatingCandidateTargetSchema,
  origin: z.literal('automatic'),
};
// Reuse the observation facts and intensity schemas, replacing only the identity. A candidate is never a SourceRef.
const sourceObservations = contentRatingObservationSchema.options;
export const nativeContentRatingCandidateObservationSchema = z
  .discriminatedUnion('status', [
    sourceObservations[0].omit({ source: true }).extend(candidateIdentity),
    sourceObservations[1].omit({ source: true }).extend(candidateIdentity),
    sourceObservations[2].omit({ source: true }).extend(candidateIdentity),
    sourceObservations[3].omit({ source: true }).extend(candidateIdentity),
  ])
  .superRefine((observation, ctx) => {
    if (observation.status !== 'current') return;
    for (const anchor of observation.evidence) {
      if (
        anchor.end <= anchor.start ||
        !observation.coverage.ranges.some(
          (range) => anchor.start >= range.start && anchor.end <= range.end,
        )
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['evidence'],
          message: 'Evidence must be inside actually covered candidate units',
        });
      }
    }
  });
export type NativeContentRatingCandidateObservation = z.infer<
  typeof nativeContentRatingCandidateObservationSchema
>;
export interface NativeContentRatingCandidateRecord
  extends Omit<NativeContentRatingRecord, 'observation'> {
  observation: NativeContentRatingCandidateObservation;
}
export interface NativeContentRatingCandidateClassification
  extends Omit<NativeContentRatingResult, 'observation'> {
  observation: NativeContentRatingCandidateObservation;
}
export interface NativeContentRatingCandidateResult {
  candidate: NativeContentRatingCandidateInput['candidate'];
  classification: NativeContentRatingCandidateClassification;
  /** Only intensity-axis observations. No goal verdict or permission to publish is produced here. */
  requestedAxes: {
    sex?: 'within' | 'exceeds' | 'unknown';
    violence?: 'within' | 'exceeds' | 'unknown';
    broaderConstraintUnverified: boolean;
  };
}
export interface NativeContentRatingCollectionResult {
  members: NativeContentRatingResult[];
  complete: boolean;
  /** Membership must come from the host's actual frozen source list, not top-K retrieval results. */
  sourceSetSha256: string;
  /** Maximum actually observed intensity; partial members never prove a whole novel's low rating. */
  maxObservedLevels?: ContentRatingLevels;
}
