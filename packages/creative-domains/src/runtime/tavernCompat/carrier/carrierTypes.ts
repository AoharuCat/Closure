import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  EffectiveRatingTrack,
  EffectiveRatingTrackDecision,
  EnhancedPolicyTrack,
  ModelConfig,
  ModelRef,
  ResolvedModel,
  TavernActivationPolicy,
  TavernEscalationFallback,
  TavernProjectBinding,
  TavernRoleArchetype,
  TavernSceneKey,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { GenerationDelta } from '@closure/model-protocols';
import type {
  RefusalEscalationDecision,
  SceneGateContext,
  TavernDecisionRunner,
} from '../compiler';
import type { AdaptedModelParams, ClippedParamDiagnostic } from '../l1';
import type {
  TavernBridgeDiagnostics,
  TavernBridgeLaneAdapter,
  TavernSandboxManager,
} from '../sandbox';
import type { TavernAssetStore, TavernDiagnosticRingBuffer } from '../store';

export const DEFAULT_CLOSURE_PROMPT_VERSION = 'closure-prompts-v1';

export type RefusalRetryStage = 'l1-same-model' | 'l2-tavern' | 'l3-fallback';

/**
 * Shared per-turn refusal retry budget across HTTP/CLI/rollback.
 * Hard total cap = `sameModelMax + 2` (always <= 4 retries / <= 5 total attempts).
 */
export interface RefusalRetryBudget {
  readonly sameModelMax: number;
  sameModelUsed: number;
  readonly tavernEscalationMax: 1;
  tavernEscalationUsed: number;
  readonly secondaryFallbackMax: 1;
  secondaryFallbackUsed: number;
  readonly totalCap: number;
  totalUsed: number;
}

export function createRefusalRetryBudget(refusalSameModelRetries?: number): RefusalRetryBudget {
  const raw =
    typeof refusalSameModelRetries === 'number' && Number.isFinite(refusalSameModelRetries)
      ? Math.trunc(refusalSameModelRetries)
      : 1;
  const sameModelMax = Math.max(0, Math.min(2, raw));
  return {
    sameModelMax,
    sameModelUsed: 0,
    tavernEscalationMax: 1,
    tavernEscalationUsed: 0,
    secondaryFallbackMax: 1,
    secondaryFallbackUsed: 0,
    totalCap: sameModelMax + 2,
    totalUsed: 0,
  };
}

export function canConsumeRefusalRetry(
  budget: RefusalRetryBudget,
  stage: RefusalRetryStage,
): boolean {
  if (budget.totalUsed >= budget.totalCap) return false;
  if (stage === 'l1-same-model') return budget.sameModelUsed < budget.sameModelMax;
  if (stage === 'l2-tavern') return budget.tavernEscalationUsed < budget.tavernEscalationMax;
  return budget.secondaryFallbackUsed < budget.secondaryFallbackMax;
}

export function consumeRefusalRetry(budget: RefusalRetryBudget, stage: RefusalRetryStage): boolean {
  if (!canConsumeRefusalRetry(budget, stage)) return false;
  budget.totalUsed += 1;
  if (stage === 'l1-same-model') budget.sameModelUsed += 1;
  else if (stage === 'l2-tavern') budget.tavernEscalationUsed += 1;
  else budget.secondaryFallbackUsed += 1;
  return true;
}

export interface TavernStreamReplacedNotice {
  readonly reason: string;
  readonly detectedVia: RefusalEscalationDecision['detectedVia'];
  readonly streamedChunkCount: number;
  readonly escalatingTo: 'same-model' | 'tavern-compat' | 'tagged-direct' | 'tvd';
  readonly stage?: RefusalRetryStage;
  readonly attempt?: number;
  readonly maxAttempts?: number;
}

export interface TavernCarrierExecutionMetadata {
  readonly armed: boolean;
  readonly protocolMode: 'bypass' | 'http_full' | 'l1_only';
  readonly activationPolicy?: TavernActivationPolicy;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly scene?: TavernSceneKey;
  readonly role?: TavernRoleArchetype;
  readonly l1ActivePromptCount: number;
  readonly conditionalInjectedIds: readonly string[];
  readonly replacedSlots: readonly string[];
  readonly relaxedAuditDimensions: readonly string[];
  readonly clippedParams: readonly ClippedParamDiagnostic[];
  readonly bridgeDiagnostics?: TavernBridgeDiagnostics;
  readonly escalatedToTavernCompat: boolean;
  readonly sameModelRetriesUsed?: number;
  readonly backgroundBreakOnlyRescueUsed?: boolean;
  readonly secondaryFallbackUsed?: Exclude<TavernEscalationFallback, 'none'>;
  readonly requiresStreamReplacedNotice: boolean;
  readonly interceptedDraftDiscarded: boolean;
}

export interface TavernSecondaryFallbackContext {
  readonly originalRequest: TextGenerationRequest;
  readonly resolved: ResolvedModel;
  readonly policyTrack: EnhancedPolicyTrack;
  readonly decision: RefusalEscalationDecision;
  readonly failedResponse?: TextGenerationResponse;
  readonly failedError?: unknown;
}

export interface TavernCarrierRuntimeDeps {
  readonly assetStore?: TavernAssetStore;
  readonly diagnostics?: TavernDiagnosticRingBuffer;
  readonly sandboxManager?: TavernSandboxManager | null;
  readonly bridgeLanes?: readonly TavernBridgeLaneAdapter[];
  readonly decisionRunner?: TavernDecisionRunner;
  readonly resolveRatingTrack?: (
    projectPath: string,
    opts?: { targetChapterId?: string },
  ) => EffectiveRatingTrackDecision;
  readonly readBinding?: (projectPath: string) => TavernProjectBinding | null;
  readonly readGlobalBinding?: () => TavernProjectBinding;
  readonly readModelConfig?: () => Pick<ModelConfig, 'keys' | 'enhancedGeneration'> | undefined;
  readonly resolveModelByRef?: (ref: ModelRef) => ResolvedModel;
  readonly onCommitAssistantMessage?: (
    message: AssistantMessage | undefined,
    response: TextGenerationResponse,
  ) => void;
}

export interface TavernCarrierCallOptions {
  readonly bypass?: boolean;
  readonly projectPath?: string;
  readonly projectId?: string;
  readonly targetChapterId?: string;
  readonly scene?: TavernSceneKey;
  readonly roleId?: string;
  readonly operationSource?: string;
  readonly sceneContext?: Partial<SceneGateContext>;
  readonly tavernEscalationFallback?: TavernEscalationFallback;
  readonly deferUnarmedSecondaryFallbackToCaller?: boolean;
  readonly refusalSameModelRetries?: number;
  readonly refusalRetryBudget?: RefusalRetryBudget;
  readonly onStreamReplacedNotice?: (notice: TavernStreamReplacedNotice) => void;
  readonly onExecutionMetadata?: (meta: TavernCarrierExecutionMetadata) => void;
  readonly runSecondaryFallback?: (
    fallback: Exclude<TavernEscalationFallback, 'none'>,
    context: TavernSecondaryFallbackContext,
  ) => Promise<TextGenerationResponse>;
  readonly deps?: TavernCarrierRuntimeDeps;
}

export interface TavernCarrierDirectRunOverrides {
  readonly resolved?: ResolvedModel;
  readonly fetch?: typeof globalThis.fetch;
  readonly wrapFetch?: (baseFetch: typeof globalThis.fetch) => typeof globalThis.fetch;
  readonly onDelta?: (delta: GenerationDelta) => void;
  readonly responseMode?: 'json' | 'stream';
  readonly suppressNativeMessageCommit?: boolean;
  readonly onCapturedTerminalMessage?: (message: AssistantMessage) => void;
  readonly onProviderEvent?: (event: unknown) => void;
  readonly messagesRewritten?: boolean;
  readonly tavernParams?: AdaptedModelParams;
  readonly applyPayloadOverlay?: (
    body: Record<string, unknown>,
    request: TextGenerationRequest,
    isGoogle: boolean,
  ) => void;
  readonly independentAttempt?: boolean;
}

export type TavernCarrierDirectRunner = (
  request: TextGenerationRequest,
  overrides?: TavernCarrierDirectRunOverrides,
) => Promise<TextGenerationResponse>;

export interface TavernCarrierExecutionInput extends TavernCarrierCallOptions {
  readonly resolved: ResolvedModel;
  readonly request: TextGenerationRequest;
  readonly runDirect: TavernCarrierDirectRunner;
  readonly onDelta?: (delta: GenerationDelta) => void;
  readonly responseMode?: 'json' | 'stream';
  readonly signal?: AbortSignal;
  readonly upstreamFetch?: typeof globalThis.fetch;
  readonly taskType?: string;
  readonly lane?: string;
}

export class TavernRefusalInterceptedError extends Error {
  readonly code = 'tavern-refusal-intercepted' as const;
  readonly decision: RefusalEscalationDecision;
  readonly requiresStreamReplacedNotice: boolean;
  readonly secondaryFallback: TavernEscalationFallback;

  constructor(message: string, decision: RefusalEscalationDecision, cause?: unknown) {
    const normalized = message.includes('tavern-refusal-intercepted')
      ? message
      : `tavern-refusal-intercepted: ${message}`;
    super(normalized, cause !== undefined ? { cause } : undefined);
    this.name = 'TavernRefusalInterceptedError';
    this.decision = decision;
    this.requiresStreamReplacedNotice = decision.requiresStreamReplacedNotice;
    this.secondaryFallback = decision.secondaryFallback;
  }
}

export const PASSTHROUGH_META: TavernCarrierExecutionMetadata = Object.freeze({
  armed: false,
  protocolMode: 'bypass',
  l1ActivePromptCount: 0,
  conditionalInjectedIds: [],
  replacedSlots: [],
  relaxedAuditDimensions: [],
  clippedParams: [],
  escalatedToTavernCompat: false,
  requiresStreamReplacedNotice: false,
  interceptedDraftDiscarded: false,
});
