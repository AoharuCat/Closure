import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  EffectiveRatingTrack,
  EnhancedPolicyTrack,
  ModelConfig,
  TavernEscalationFallback,
  TavernProjectBinding,
  TavernRoleArchetype,
  TavernSceneKey,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { GenerationDelta } from '@closure/model-protocols';
import { resolveEnhancedSafetyFallbackModelRef } from '../../piDurable/nativeEnhancedSafetyFallback';
import { resolveModelForProject } from '../../modelGateway/localOnlyPolicy';
import { evaluateRefusalAndEscalation, type RefusalEscalationDecision } from '../compiler';
import type { TavernBridgeDiagnostics, TavernBridgeProtocol } from '../sandbox';
import {
  cloneDefaultTavernBinding,
  type TavernAssetStore,
  type TavernDiagnosticRingBuffer,
} from '../store';
import {
  isEligibleForBackgroundBreakOnlyRescue,
  resolveBreakOnlyRescuePreset,
} from './backgroundRescuePolicy';
import {
  prepareTavernAttempt,
  type PreparedAttempt,
  type TavernAttemptPrepContext,
} from './carrierAttemptPrep';
import {
  PASSTHROUGH_META,
  TavernRefusalInterceptedError,
  pushSafeDiagnostic,
  type TavernCarrierExecutionInput,
  type TavernCarrierRuntimeDeps,
} from './carrierHelpers';
import { createSafetyRefusalStreamObserver } from './safetyRefusalExtractor';

export interface RunBackgroundBreakOnlyRescueInput {
  readonly input: TavernCarrierExecutionInput;
  readonly deps: TavernCarrierRuntimeDeps;
  readonly assetStore: TavernAssetStore | null;
  readonly moduleUnlocked: boolean;
  readonly diagnostics: TavernDiagnosticRingBuffer;
  readonly knownSecrets: string[];
  readonly projectId: string;
  readonly projectPath: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly policyTrack: EnhancedPolicyTrack;
  readonly scene: TavernSceneKey;
  readonly role: TavernRoleArchetype;
  readonly bridgeProtocol: TavernBridgeProtocol | null;
  readonly isHttpFull: boolean;
  readonly originalGoal: string;
  readonly globalBinding: TavernProjectBinding;
  readonly projectBinding: TavernProjectBinding | null;
  readonly passthrough: () => Promise<TextGenerationResponse>;
}

/**
 * Executes an un-armed HTTP call and, if it belongs to an eligible background non-prose task
 * that hits a safety refusal, performs at most 1 break-only automatic rescue retry.
 */
export async function executeBackgroundBreakOnlyRescueOrPassthrough(
  ctx: RunBackgroundBreakOnlyRescueInput,
): Promise<TextGenerationResponse> {
  const {
    input,
    deps,
    assetStore,
    moduleUnlocked,
    diagnostics,
    knownSecrets,
    projectId,
    projectPath,
    effectiveRatingTrack,
    policyTrack,
    scene,
    role,
    bridgeProtocol,
    isHttpFull,
    originalGoal,
    globalBinding,
    projectBinding,
    passthrough,
  } = ctx;

  const eligible = isEligibleForBackgroundBreakOnlyRescue({
    projectPath: projectPath || undefined,
    projectId: input.projectId,
    bypass: input.bypass,
    moduleUnlocked,
    explicitScene: input.scene,
    role,
    roleId: input.roleId,
    taskType: input.taskType ?? input.request.taskType,
    lane: input.lane ?? input.request.lane,
    operationSource: input.operationSource,
  });
  if (!eligible || !assetStore) {
    return passthrough();
  }

  const observer = createSafetyRefusalStreamObserver(input.resolved.protocol);
  let capturedMsg: AssistantMessage | undefined;
  let streamedChunkCount = 0;
  const trackedDelta = input.onDelta
    ? (d: GenerationDelta) => {
        if (d.type === 'text' && d.delta.length > 0) {
          streamedChunkCount += 1;
          observer.observeTextDelta(d.delta);
        }
        if (d.type === 'tool') observer.observeToolCall();
        input.onDelta!(d);
      }
    : undefined;

  let firstResponse: TextGenerationResponse | undefined;
  let firstError: unknown;
  try {
    firstResponse = await input.runDirect(input.request, {
      fetch: input.upstreamFetch,
      onDelta: trackedDelta,
      responseMode: input.responseMode,
      suppressNativeMessageCommit: true,
      onCapturedTerminalMessage: (m) => {
        capturedMsg = m;
      },
      onProviderEvent: (ev) => observer.observeEvent(ev),
    });
  } catch (err) {
    if (input.signal?.aborted) throw err;
    firstError = err;
  }

  const httpStatus =
    firstError && typeof (firstError as { status?: unknown }).status === 'number'
      ? (firstError as { status: number }).status
      : undefined;
  const signalPayload = observer.finalize({
    response: firstResponse,
    error: firstError,
    httpStatus,
    streamedChunkCount,
  });
  if (firstError !== undefined && !signalPayload.isProtocolRefusal) {
    throw firstError;
  }

  const dec = await evaluateRefusalAndEscalation({
    signalPayload,
    originalGoal,
    decisionRunner: deps.decisionRunner,
    signal: input.signal,
    policy: {
      activationPolicy: 'on_refusal_escalation',
      alreadyEscalatedToTavernCompat: false,
      tavernEscalationFallback: 'none',
    },
  });
  if (dec.verdict.completed && firstResponse !== undefined) {
    deps.onCommitAssistantMessage?.(capturedMsg, firstResponse);
    input.onExecutionMetadata?.(PASSTHROUGH_META);
    return firstResponse;
  }

  const rescuePreset = resolveBreakOnlyRescuePreset({
    assetStore,
    globalBinding,
    projectBinding,
    policyTrack,
    targetModel: { keyId: input.resolved.keyId, modelId: input.resolved.modelId },
  });
  if (!rescuePreset) {
    if (firstError !== undefined) throw firstError;
    deps.onCommitAssistantMessage?.(capturedMsg, firstResponse!);
    input.onExecutionMetadata?.(PASSTHROUGH_META);
    return firstResponse!;
  }

  const rescuePrepCtx: TavernAttemptPrepContext = {
    input,
    deps,
    projectId,
    projectPath,
    binding: {
      ...cloneDefaultTavernBinding(),
      activePresetId: rescuePreset.preset.id,
      samplingOverridePolicy: 'closure_wins',
    },
    assetStore,
    diagnostics,
    knownSecrets,
    effectiveRatingTrack,
    policyTrack,
    scene,
    role,
    routingMode: 'native_per_role',
    activePresetId: rescuePreset.preset.id,
    bridgeProtocol,
    isHttpFull,
    originalGoal,
  };
  const rescuePrep = await prepareTavernAttempt(rescuePrepCtx, true, {
    disableL3Lanes: true,
    compileMode: 'break_only_rescue',
  });
  if (rescuePrep.l1ActivePromptCount === 0) {
    if (firstError !== undefined) throw firstError;
    deps.onCommitAssistantMessage?.(capturedMsg, firstResponse!);
    input.onExecutionMetadata?.(PASSTHROUGH_META);
    return firstResponse!;
  }

  pushSafeDiagnostic(diagnostics, knownSecrets, {
    projectId,
    scene,
    role,
    level: 'warn',
    stage: 'refusal_escalation',
    escalated: true,
    l1ActivePromptCount: rescuePrep.l1ActivePromptCount,
    message: `Background non-prose break-only rescue triggered (${dec.detectedVia}: ${dec.reason}, presetSource=${rescuePreset.source}).`,
  });

  let rescueCapturedMsg: AssistantMessage | undefined;
  const rescueRes = await input.runDirect(rescuePrep.compiledRequest, {
    fetch: input.upstreamFetch,
    onDelta: input.onDelta,
    responseMode: input.responseMode,
    suppressNativeMessageCommit: true,
    onCapturedTerminalMessage: (m) => {
      rescueCapturedMsg = m;
    },
    messagesRewritten: rescuePrep.messagesRewritten,
    independentAttempt: true,
  });
  deps.onCommitAssistantMessage?.(rescueCapturedMsg, rescueRes);
  input.onExecutionMetadata?.({
    armed: true,
    protocolMode: 'l1_only',
    activationPolicy: 'on_refusal_escalation',
    effectiveRatingTrack,
    scene,
    role,
    l1ActivePromptCount: rescuePrep.l1ActivePromptCount,
    conditionalInjectedIds: rescuePrep.conditionalInjectedIds,
    replacedSlots: [],
    relaxedAuditDimensions: [],
    clippedParams: [],
    escalatedToTavernCompat: true,
    backgroundBreakOnlyRescueUsed: true,
    requiresStreamReplacedNotice: dec.requiresStreamReplacedNotice,
    interceptedDraftDiscarded: true,
  });
  return rescueRes;
}

export async function runTavernSecondaryFallbackOrThrow(params: {
  readonly input: TavernCarrierExecutionInput;
  readonly deps: TavernCarrierRuntimeDeps;
  readonly diagnostics: TavernDiagnosticRingBuffer;
  readonly knownSecrets: string[];
  readonly projectId: string;
  readonly projectPath: string;
  readonly scene: TavernSceneKey;
  readonly role: TavernRoleArchetype;
  readonly policyTrack: EnhancedPolicyTrack;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly localOnly: boolean;
  readonly readConfigSafe: () => Pick<ModelConfig, 'keys' | 'enhancedGeneration'> | undefined;
  readonly emitMeta: (
    prep: PreparedAttempt | null,
    extra: {
      bridgeDiag?: TavernBridgeDiagnostics;
      escalated: boolean;
      fallback?: Exclude<TavernEscalationFallback, 'none'>;
      streamNotice: boolean;
      discarded: boolean;
    },
  ) => void;
  readonly prep: PreparedAttempt;
  readonly dec: RefusalEscalationDecision;
  readonly streamedChunks: number;
  readonly priorStreamNotice: boolean;
  readonly escalated: boolean;
  readonly bridgeDiag: TavernBridgeDiagnostics | undefined;
  readonly failedResponse?: TextGenerationResponse;
  readonly failedError?: unknown;
}): Promise<TextGenerationResponse> {
  const {
    input,
    deps,
    diagnostics,
    knownSecrets,
    projectId,
    projectPath,
    scene,
    role,
    policyTrack,
    effectiveRatingTrack,
    localOnly,
    readConfigSafe,
    emitMeta,
    prep,
    dec,
    streamedChunks,
    priorStreamNotice,
    escalated,
    bridgeDiag,
    failedResponse,
    failedError,
  } = params;

  const fb = dec.secondaryFallback;
  if (fb === 'none') {
    throw new TavernRefusalInterceptedError(
      `Refusal intercepted (${dec.reason}).`,
      dec,
      failedError,
    );
  }
  if (dec.requiresStreamReplacedNotice) {
    input.onStreamReplacedNotice?.({
      reason: dec.reason,
      detectedVia: dec.detectedVia,
      streamedChunkCount: streamedChunks,
      escalatingTo: fb,
    });
  }
  pushSafeDiagnostic(diagnostics, knownSecrets, {
    projectId,
    scene,
    role,
    level: 'warn',
    stage: 'refusal_escalation',
    escalated: true,
    message: `Tavern-compat attempt rejected (${dec.reason}); invoking secondary fallback "${fb}".`,
  });
  let res: TextGenerationResponse | undefined;
  if (input.runSecondaryFallback) {
    res = await input.runSecondaryFallback(fb, {
      originalRequest: input.request,
      resolved: input.resolved,
      policyTrack,
      decision: dec,
      failedResponse,
      failedError,
    });
    deps.onCommitAssistantMessage?.(undefined, res);
  } else if (fb === 'tagged-direct') {
    const fbRef = resolveEnhancedSafetyFallbackModelRef(
      { keyId: input.resolved.keyId, modelId: input.resolved.modelId },
      readConfigSafe(),
      effectiveRatingTrack,
      { localOnly },
    );
    if (fbRef) {
      const resolveFb =
        deps.resolveModelByRef ?? (await import('../../../ipc/modelGatewayIpc')).resolveModel;
      const fbResolved = localOnly
        ? resolveModelForProject(fbRef, {
            projectPath,
            config: readConfigSafe(),
            slot: 'safety-fallback',
            resolve: resolveFb,
          })
        : resolveFb(fbRef);
      let fbMsg: AssistantMessage | undefined;
      const raw = await input.runDirect(
        { ...input.request, model: fbResolved.modelId },
        {
          resolved: fbResolved,
          fetch: input.upstreamFetch,
          onDelta: input.onDelta,
          responseMode: input.responseMode,
          suppressNativeMessageCommit: true,
          onCapturedTerminalMessage: (m) => {
            fbMsg = m;
          },
          independentAttempt: true,
        },
      );
      res = {
        ...raw,
        modelRef: { keyId: fbResolved.keyId, modelId: fbResolved.modelId },
        keyId: fbResolved.keyId,
        safetyFallbackUsed: true,
      };
      deps.onCommitAssistantMessage?.(fbMsg, res);
    }
  }
  if (!res) {
    throw new TavernRefusalInterceptedError(
      `Tavern-compat secondary fallback "${fb}" unavailable (${dec.reason}).`,
      dec,
      failedError,
    );
  }
  emitMeta(prep, {
    bridgeDiag,
    escalated,
    fallback: fb,
    streamNotice: priorStreamNotice || dec.requiresStreamReplacedNotice,
    discarded: true,
  });
  return res;
}
