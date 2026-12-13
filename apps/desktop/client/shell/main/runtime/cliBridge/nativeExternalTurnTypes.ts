import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { GenerationUsage, ModelRef, PiInvocationCarrier } from '@closure/shared-contracts';
import type { ExternalInvocationTarget } from '../piDurable/externalInvocationFacts';

export interface NativeExternalPartial {
  readonly text: string;
  readonly reasoning: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly modelRef: ModelRef;
  readonly usage?: GenerationUsage;
  readonly stopReason: 'aborted' | 'error';
  readonly modelIdentity?: {
    readonly requestedModelId: string;
    readonly reportedModelIds: readonly string[];
  };
}

export interface NativeSupplementBoundary {
  readonly carrier: PiInvocationCarrier;
  readonly originalCarrier: PiInvocationCarrier;
  readonly attemptId: string;
  readonly target: ExternalInvocationTarget;
  readonly assistant: AssistantMessage;
  readonly pendingTools: boolean;
}

/** Process-local boundary; only committed stock compaction can authorize its successor. */
export interface NativeExternalContextBoundary {
  readonly carrier: PiInvocationCarrier;
  readonly originalCarrier: PiInvocationCarrier;
  readonly attemptId: string;
  readonly target: ExternalInvocationTarget;
}
