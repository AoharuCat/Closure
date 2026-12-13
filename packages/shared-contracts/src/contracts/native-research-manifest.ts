import { z } from 'zod';
import type { Json } from './toolGateway';
import type { NativeReadContext } from './read-context';
import type { ResearchBrief, VerificationVerdict } from './research-brief';
import type {
  PiNativeOperationRef,
  PiNativeToolCall,
  PiNativeToolExecutionResult,
  PiNativeToolSpec,
} from './piDialoguePorts';
import type { RequiredToolCheckSpec } from './world-sim-precheck';

// Canonical extraction of the existing Agent proof/dependency schemas. The
// Agent owner reexports these same symbols; no second proof format is added.
const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const researchArchiveReadProofSchema = z
  .object({
    version: z.literal(1),
    toolId: z.string().min(1),
    recipe: z.string().min(1),
    paramsSha256: sha,
    basisSha256: sha,
    responseSha256: sha,
  })
  .strict();
export const researchArchiveDependencySchema = z
  .object({
    toolId: z.string().min(1),
    params: z.record(z.string(), z.unknown()),
    proof: researchArchiveReadProofSchema,
  })
  .strict();
export type ResearchArchiveDependency = z.infer<typeof researchArchiveDependencySchema>;

export interface PiNativeResearchManifestLocator {
  operation: PiNativeOperationRef;
  phaseOperation: PiNativeOperationRef;
}
export type PiNativeResearchDisposition =
  | { coverage: 'research-only' }
  | { coverage: 'verified'; outcome: 'pass' | 'gaps' | 'escalate'; verdict: VerificationVerdict };
export type PiNativeResearchVerificationOutcome = {
  kind: 'pass' | 'gaps' | 'escalate';
  degraded?: boolean;
  verdict?: VerificationVerdict;
};
/** Main preparation facts, not an execution grant. Credential-bearing targets
 * and transports without this producer cannot qualify retained reuse. */
export interface PiNativePhysicalModelOperands {
  readonly version: 1;
  readonly target: {
    readonly provider: string;
    readonly protocol: 'openai-compatible' | 'anthropic-compatible';
    readonly endpoint: string;
    readonly modelId: string;
  };
  readonly generation: Json;
  readonly tools: readonly { name: string; description: string; parameters: Json }[];
}
export interface PiNativeResearchPreparedOperands {
  readonly operands: PiNativePhysicalModelOperands;
  assertCurrent(): void;
}
/** Actual domain parse call-site, captured alongside the completed native child. */
export interface PiNativeResearchPhaseAttempt {
  purpose: 'research' | 'verification';
  kind: 'initial' | 'followup';
  parseAttempt: 1 | 2;
  /** 1-based retry round inside multi-round Phase 1 (omitted on round 0 and single-retry callers). */
  retryRound?: 1 | 2;
  /** Required check dimensions still missing after the immediately preceding Phase 1 attempt. */
  missingSpecs?: RequiredToolCheckSpec[];
}
export interface PiNativeResearchModelInput {
  phaseOperation: PiNativeOperationRef;
  invocationKey: string;
  purpose: 'research' | 'verification';
  userContent: Json;
  systems: Json[];
  model: Json;
  controls: Json;
  /** null is unknown/ineligible, never a known empty physical request set. */
  physicalOperands: PiNativePhysicalModelOperands[] | null;
  attempt?: PiNativeResearchPhaseAttempt;
  inputEntryId?: number;
  /** Read-only projection of the already qualified original answer. */
  answerText?: string;
}
export interface PiNativeResearchManifestProjection {
  readonly brief: ResearchBrief;
  locator: PiNativeResearchManifestLocator;
  context: NativeReadContext;
  disposition: PiNativeResearchDisposition;
  dependencies: ResearchArchiveDependency[];
  /** Association indices/entry IDs are native provenance, not A-to-B equality. */
  prepared: {
    input: Json;
    result: Json;
    directReads: number[];
    inputEntryId?: number;
    research?: PiNativeResearchManifestLocator;
  }[];
  modelInputs: PiNativeResearchModelInput[];
  assertCurrent(): void;
}
export interface PiNativeResearchManifestCaptureInput {
  /** Actual local chapter operation. Main checks its real writer ancestry. */
  operation: PiNativeOperationRef;
  /** CAS against Main's independently resolved current writer read context. */
  expectedContextSha256: string;
}
/** Main-bound functions only. No transaction or authority is passed to Agent. */
export interface PiNativeResearchManifestCapture {
  run<T>(execute: () => Promise<T>): Promise<T>;
  reset(): void;
  prepareModelOperands(
    tools: readonly PiNativeToolSpec[],
  ): Promise<PiNativeResearchPreparedOperands>;
  resumeResearch(
    locator: PiNativeResearchManifestLocator,
    preparations?: readonly PiNativeResearchPreparedOperands[],
  ): void;
  query<T extends PiNativeToolExecutionResult>(
    toolId: string,
    params: unknown,
    execute: () => Promise<T>,
    call?: Pick<PiNativeToolCall, 'sourceMessageId' | 'callIndex' | 'callId'>,
  ): Promise<T>;
  prepare<T>(input: unknown, execute: () => Promise<T>): Promise<T>;
  bindPreparedPrefix(ammo: object, prefix: readonly { content: string }[]): void;
  sealResearch(brief: ResearchBrief): Promise<PiNativeResearchManifestLocator>;
  sealVerification(
    outcome: PiNativeResearchVerificationOutcome,
  ): Promise<PiNativeResearchManifestLocator>;
}
