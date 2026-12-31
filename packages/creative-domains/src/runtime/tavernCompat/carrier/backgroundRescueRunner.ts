import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  isGoogleProtocol,
  resolveEffectiveTavernEscalationFallback,
  resolveEnhancedGenerationForTrack,
  type EffectiveRatingTrack,
  type EnhancedPolicyTrack,
  type TavernEscalationFallback,
  type TavernProjectBinding,
  type TavernRoleArchetype,
  type TavernSceneKey,
  type TextGenerationRequest,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import type { GenerationDelta } from '@closure/model-protocols';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveEnhancedSafetyFallbackModelRef } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSafetyFallback';
import { isProjectLocalOnly } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import { evaluateRefusalAndEscalation, type RefusalEscalationDecision } from '../compiler';
import type { TavernBridgeProtocol } from '../sandbox';
import {
  cloneDefaultTavernBinding,
  type TavernAssetStore,
  type TavernDiagnosticRingBuffer,
} from '../store';
import {
  isEligibleForBackgroundBreakOnlyRescue,
  resolveBreakOnlyRescuePreset,
} from './backgroundRescuePolicy';
import { prepareTavernAttempt, type PreparedAttempt } from './carrierAttemptPrep';
import {
  PASSTHROUGH_META,
  canConsumeRefusalRetry,
  consumeRefusalRetry,
  createRefusalRetryBudget,
  pushSafeDiagnostic,
  safeTry,
  type TavernCarrierExecutionInput,
  type TavernCarrierRuntimeDeps,
} from './carrierHelpers';
import {
  buildUnarmedSecondaryFallbackFlag,
  emitRefusalReplacedNotice,
  runSharedL1RefusalRetryLoop,
  throwIfAborted,
  withSafetyFallbackAttribution,
} from './refusalRetryHelpers';
import { createSafetyRefusalStreamObserver } from './safetyRefusalExtractor';
import { runTavernSecondaryFallbackOrThrow } from './tavernSecondaryFallback';

export { runTavernSecondaryFallbackOrThrow };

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

  const readConfigSafe = () =>
    safeTry(() => (deps.readModelConfig ?? readModelConfigFromDisk)()) ?? undefined;
  const modelCfg = readConfigSafe();
  const resolvedEnhanced = modelCfg?.enhancedGeneration
    ? resolveEnhancedGenerationForTrack(modelCfg.enhancedGeneration, effectiveRatingTrack)
    : undefined;
  const safetyRefusalFallbackEnabled = resolvedEnhanced?.safetyRefusalFallback !== false;
  const localOnly = projectPath ? isProjectLocalOnly(projectPath) : false;
  const secondaryFallbackPolicy: TavernEscalationFallback =
    input.tavernEscalationFallback ?? resolveEffectiveTavernEscalationFallback(resolvedEnhanced);
  const budget =
    input.refusalRetryBudget ??
    createRefusalRetryBudget(
      input.refusalSameModelRetries ?? resolvedEnhanced?.refusalSameModelRetries,
    );

  const eligible =
    Boolean(assetStore) &&
    isEligibleForBackgroundBreakOnlyRescue({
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
  if (!safetyRefusalFallbackEnabled || (isGoogleProtocol(input.resolved.protocol) && !eligible)) {
    return passthrough();
  }

  const evalAttempt = (attempt: {
    readonly signalPayload: ReturnType<
      ReturnType<typeof createSafetyRefusalStreamObserver>['finalize']
    >;
  }) =>
    evaluateRefusalAndEscalation({
      signalPayload: attempt.signalPayload,
      originalGoal,
      decisionRunner: deps.decisionRunner,
      signal: input.signal,
      policy: {
        activationPolicy: 'on_refusal_escalation',
        alreadyEscalatedToTavernCompat: false,
        tavernEscalationFallback: secondaryFallbackPolicy,
      },
    });

  const runAttempt = async (req: TextGenerationRequest, independent: boolean) => {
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
    let response: TextGenerationResponse | undefined;
    let caught: unknown;
    try {
      response = await input.runDirect(req, {
        fetch: input.upstreamFetch,
        onDelta: trackedDelta,
        responseMode: input.responseMode,
        suppressNativeMessageCommit: true,
        onCapturedTerminalMessage: (m) => {
          capturedMsg = m;
        },
        onProviderEvent: (ev) => observer.observeEvent(ev),
        independentAttempt: independent,
      });
    } catch (err) {
      if (input.signal?.aborted) {
        if (capturedMsg) {
          deps.onCommitAssistantMessage?.(
            capturedMsg,
            undefined as unknown as TextGenerationResponse,
          );
        }
        throw err;
      }
      caught = err;
    }
    const httpStatus =
      caught && typeof (caught as { status?: unknown }).status === 'number'
        ? (caught as { status: number }).status
        : undefined;
    return {
      response,
      caught,
      capturedMsg,
      streamedChunkCount,
      signalPayload: observer.finalize({ response, error: caught, httpStatus, streamedChunkCount }),
    };
  };

  const firstAttempt = await runAttempt(input.request, false);
  throwIfAborted(input.signal);
  if (firstAttempt.caught !== undefined && !firstAttempt.signalPayload.isProtocolRefusal) {
    if (firstAttempt.capturedMsg) {
      deps.onCommitAssistantMessage?.(
        firstAttempt.capturedMsg,
        undefined as unknown as TextGenerationResponse,
      );
    }
    throw firstAttempt.caught;
  }
  const firstDec = await evalAttempt(firstAttempt);
  if (firstDec.verdict.completed && firstAttempt.response !== undefined) {
    deps.onCommitAssistantMessage?.(firstAttempt.capturedMsg, firstAttempt.response);
    input.onExecutionMetadata?.(PASSTHROUGH_META);
    return firstAttempt.response;
  }

  // L1: 0..2 unpolluted same-model in-place retries (zero prompt/param mutation)
  const l1 = await runSharedL1RefusalRetryLoop({
    budget,
    initialAttempt: firstAttempt,
    initialDecision: firstDec,
    signal: input.signal,
    onStreamReplacedNotice: input.onStreamReplacedNotice,
    runSameModelAttempt: () => runAttempt(input.request, true),
    evaluateAttempt: evalAttempt,
  });
  if (l1.recovered && l1.attempt.response !== undefined) {
    const outRes = withSafetyFallbackAttribution(
      l1.attempt.response,
      input.resolved.keyId,
      input.resolved.modelId,
    );
    deps.onCommitAssistantMessage?.(l1.attempt.capturedMsg, outRes);
    input.onExecutionMetadata?.({
      ...PASSTHROUGH_META,
      sameModelRetriesUsed: budget.sameModelUsed,
      requiresStreamReplacedNotice: l1.priorStreamNotice,
      interceptedDraftDiscarded: true,
    });
    return outRes;
  }
  const { attempt, decision: dec } = l1;
  let priorStreamNotice = l1.priorStreamNotice;

  // L2: Background non-prose break-only rescue (un-armed prose strictly skips L2)
  const rescuePreset =
    eligible && assetStore && canConsumeRefusalRetry(budget, 'l2-tavern')
      ? resolveBreakOnlyRescuePreset({
          assetStore,
          globalBinding,
          projectBinding,
          policyTrack,
          targetModel: { keyId: input.resolved.keyId, modelId: input.resolved.modelId },
        })
      : null;
  if (rescuePreset && assetStore) {
    const rescuePrep = await prepareTavernAttempt(
      {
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
      },
      true,
      { disableL3Lanes: true, compileMode: 'break_only_rescue' },
    );
    if (rescuePrep.l1ActivePromptCount > 0) {
      consumeRefusalRetry(budget, 'l2-tavern');
      if (dec.requiresStreamReplacedNotice) {
        priorStreamNotice = true;
        emitRefusalReplacedNotice(input.onStreamReplacedNotice, {
          reason: dec.reason,
          detectedVia: dec.detectedVia,
          streamedChunkCount: attempt.streamedChunkCount,
          stage: 'l2-tavern',
          escalatingTo: 'tavern-compat',
          attempt: 1,
          maxAttempts: 1,
        });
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
        ...(budget.sameModelUsed > 0 ? { sameModelRetriesUsed: budget.sameModelUsed } : {}),
        backgroundBreakOnlyRescueUsed: true,
        requiresStreamReplacedNotice: priorStreamNotice || dec.requiresStreamReplacedNotice,
        interceptedDraftDiscarded: true,
      });
      return rescueRes;
    }
  }

  // L3: Direct/secondary fallback for un-armed HTTP when configured & budget permits
  const hasDirectRef = Boolean(
    secondaryFallbackPolicy === 'tagged-direct' &&
      resolveEnhancedSafetyFallbackModelRef(
        { keyId: input.resolved.keyId, modelId: input.resolved.modelId },
        modelCfg,
        effectiveRatingTrack,
        { localOnly },
      ),
  );
  if (
    !(input.deferUnarmedSecondaryFallbackToCaller && !eligible) &&
    canConsumeRefusalRetry(budget, 'l3-fallback') &&
    buildUnarmedSecondaryFallbackFlag(
      secondaryFallbackPolicy,
      Boolean(input.runSecondaryFallback),
      hasDirectRef,
    )
  ) {
    consumeRefusalRetry(budget, 'l3-fallback');
    const l3Dec: RefusalEscalationDecision = { ...dec, secondaryFallback: secondaryFallbackPolicy };
    return runTavernSecondaryFallbackOrThrow({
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
      emitMeta: (_prep, extra) =>
        input.onExecutionMetadata?.({
          ...PASSTHROUGH_META,
          ...(budget.sameModelUsed > 0 ? { sameModelRetriesUsed: budget.sameModelUsed } : {}),
          ...(extra.fallback ? { secondaryFallbackUsed: extra.fallback } : {}),
          requiresStreamReplacedNotice: extra.streamNotice,
          interceptedDraftDiscarded: extra.discarded,
        }),
      prep: null as unknown as PreparedAttempt,
      dec: l3Dec,
      streamedChunks: attempt.streamedChunkCount,
      priorStreamNotice,
      escalated: false,
      bridgeDiag: undefined,
      failedResponse: attempt.response,
      failedError: attempt.caught,
    });
  }

  if (attempt.caught !== undefined) {
    if (attempt.capturedMsg) {
      deps.onCommitAssistantMessage?.(
        attempt.capturedMsg,
        undefined as unknown as TextGenerationResponse,
      );
    }
    throw attempt.caught;
  }
  deps.onCommitAssistantMessage?.(attempt.capturedMsg, attempt.response!);
  input.onExecutionMetadata?.({
    ...PASSTHROUGH_META,
    ...(budget.sameModelUsed > 0 ? { sameModelRetriesUsed: budget.sameModelUsed } : {}),
    requiresStreamReplacedNotice: priorStreamNotice,
    interceptedDraftDiscarded: budget.sameModelUsed > 0,
  });
  return attempt.response!;
}
