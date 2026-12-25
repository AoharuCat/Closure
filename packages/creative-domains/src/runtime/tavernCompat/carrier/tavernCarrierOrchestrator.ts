import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  doesEffectiveRatingTrackAllowAdult,
  isCliProtocol,
  resolveEffectiveTavernEscalationFallback,
  resolveEffectiveTavernTrackConfig,
  resolveEnhancedGenerationForTrack,
  toEnhancedPolicyTrack,
  type EffectiveRatingTrack,
  type EnhancedPolicyTrack,
  type TavernActivationPolicy,
  type TavernEscalationFallback,
  type TextGenerationRequest,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import type { GenerationDelta } from '@closure/model-protocols';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { isProjectLocalOnly } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import { evaluateRefusalAndEscalation, type RefusalEscalationDecision } from '../compiler';
import type { TavernBridgeDiagnostics } from '../sandbox';
import {
  deriveSafeTavernProjectId,
  getDefaultDiagnosticRingBuffer,
  getDefaultTavernAssetStore,
  readGlobalTavernBinding,
  readProjectTavernBindingIfExists,
} from '../store';
import { executeBackgroundBreakOnlyRescueOrPassthrough } from './backgroundRescueRunner';
import {
  runObservedArmedAttempt,
  runTavernSecondaryFallbackOrThrow,
} from './tavernSecondaryFallback';
import {
  isDowngradableBridgeFault,
  prepareL1DowngradeAfterBridgeFault,
  prepareTavernAttempt,
  type PreparedAttempt,
  type TavernAttemptPrepContext,
} from './carrierAttemptPrep';
import {
  applyTavernPayloadOverlay,
  inferTavernSceneAndRole,
  toTavernBridgeProtocol,
} from './carrierHelpers';
import {
  PASSTHROUGH_META,
  TavernRefusalInterceptedError,
  canConsumeRefusalRetry,
  collectSecrets,
  consumeRefusalRetry,
  createRefusalRetryBudget,
  msgText,
  pushSafeDiagnostic,
  safeTry,
  type TavernCarrierExecutionInput,
} from './carrierHelpers';
import {
  emitRefusalReplacedNotice,
  runSharedL1RefusalRetryLoop,
  throwIfAborted,
  withSafetyFallbackAttribution,
} from './refusalRetryHelpers';
import { createSafetyRefusalStreamObserver } from './safetyRefusalExtractor';
export {
  TavernRefusalInterceptedError,
  applyTavernPayloadOverlay,
  inferTavernSceneAndRole,
  toTavernBridgeProtocol,
  type TavernCarrierCallOptions,
  type TavernCarrierDirectRunOverrides,
  type TavernCarrierDirectRunner,
  type TavernCarrierExecutionInput,
  type TavernCarrierExecutionMetadata,
  type TavernCarrierRuntimeDeps,
  type TavernSecondaryFallbackContext,
  type TavernStreamReplacedNotice,
} from './carrierHelpers';
/** Single main-process orchestrator for `tavern-compat` (RFC v1.4 §2, §4.3, §5.4, §6). */
export async function executeWithTavernCompatIfArmed(
  input: TavernCarrierExecutionInput,
): Promise<TextGenerationResponse> {
  const deps = input.deps ?? {};
  const passthrough = () => {
    input.onExecutionMetadata?.(PASSTHROUGH_META);
    return input.runDirect(input.request);
  };
  const projectPath = input.projectPath?.trim() ?? '';
  if (
    input.bypass === true ||
    isShowcaseSandboxTarget({
      projectId: input.projectId,
      projectPath: projectPath || undefined,
      projectDir: projectPath || undefined,
    })
  ) {
    return passthrough();
  }

  const { scene, role } = inferTavernSceneAndRole(input.request, {
    scene: input.scene,
    roleId: input.roleId,
    taskType: input.taskType,
    lane: input.lane,
  });
  const trackDecision = projectPath
    ? (deps.resolveRatingTrack ?? resolveProjectEffectiveRatingTrack)(
        projectPath,
        input.targetChapterId ? { targetChapterId: input.targetChapterId } : undefined,
      )
    : null;
  const allowAdult = Boolean(
    trackDecision &&
      trackDecision.allowAdult &&
      doesEffectiveRatingTrackAllowAdult(trackDecision.track),
  );
  const policyTrack: EnhancedPolicyTrack = allowAdult ? 'r18' : 'all_ages';
  const effectiveRatingTrack: EffectiveRatingTrack = trackDecision?.track ?? 'all_ages';

  const globalBinding = (deps.readGlobalBinding ?? readGlobalTavernBinding)();
  const projectBinding = projectPath
    ? deps.readBinding
      ? deps.readBinding(projectPath)
      : readProjectTavernBindingIfExists(projectPath)
    : null;
  const resolution = resolveEffectiveTavernTrackConfig({
    globalBinding,
    projectBinding,
    policyTrack,
    scene,
    targetModel: { keyId: input.resolved.keyId, modelId: input.resolved.modelId },
  });
  const assetStore = safeTry(() => deps.assetStore ?? getDefaultTavernAssetStore());
  const moduleUnlocked = Boolean(assetStore && safeTry(() => assetStore.isModuleUnlocked()));
  const regularTrackValid =
    !trackDecision || toEnhancedPolicyTrack(trackDecision.track) === policyTrack;
  const regularArmed = Boolean(
    projectPath &&
      moduleUnlocked &&
      resolution.enabled &&
      !resolution.sceneDisabled &&
      regularTrackValid,
  );

  const diagnostics = deps.diagnostics ?? getDefaultDiagnosticRingBuffer();
  const knownSecrets = collectSecrets(input.resolved);
  const projectId = projectPath ? deriveSafeTavernProjectId(projectPath) : 'global';
  const bridgeProtocol = toTavernBridgeProtocol(input.resolved.protocol);
  const isHttpFull = bridgeProtocol !== null && !isCliProtocol(input.resolved.protocol);
  const protocolMode = isHttpFull ? 'http_full' : 'l1_only';
  const lastUser = [...input.request.messages].reverse().find((m) => m.role === 'user');
  const originalGoal = input.sceneContext?.userInput ?? (lastUser ? msgText(lastUser.content) : '');

  if (!regularArmed) {
    return executeBackgroundBreakOnlyRescueOrPassthrough({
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
    });
  }

  const binding = resolution.effectiveBinding;
  const sceneOverride = binding.sceneOverrides?.[scene];
  const activationPolicy: TavernActivationPolicy =
    sceneOverride?.activationPolicy ?? binding.activationPolicy;
  const routingMode = sceneOverride?.routingMode ?? binding.routingMode;
  const activePresetId = resolution.activePresetId;
  const readConfigSafe = () =>
    safeTry(() => (deps.readModelConfig ?? readModelConfigFromDisk)()) ?? undefined;
  const modelCfg = readConfigSafe();
  const resolvedEnhanced = modelCfg?.enhancedGeneration
    ? resolveEnhancedGenerationForTrack(modelCfg.enhancedGeneration, effectiveRatingTrack)
    : undefined;
  const localOnly = isProjectLocalOnly(projectPath);
  const safetyRefusalFallbackEnabled = resolvedEnhanced?.safetyRefusalFallback !== false;
  const secondaryFallbackPolicy: TavernEscalationFallback =
    input.tavernEscalationFallback ?? resolveEffectiveTavernEscalationFallback(resolvedEnhanced);
  const budget =
    input.refusalRetryBudget ??
    createRefusalRetryBudget(
      input.refusalSameModelRetries ?? resolvedEnhanced?.refusalSameModelRetries,
    );

  const prepCtx: TavernAttemptPrepContext = {
    input,
    deps,
    projectId,
    projectPath,
    binding,
    assetStore: assetStore!,
    diagnostics,
    knownSecrets,
    effectiveRatingTrack,
    policyTrack,
    scene,
    role,
    routingMode,
    activePresetId,
    bridgeProtocol,
    isHttpFull,
    originalGoal,
  };
  const emitMeta = (
    prep: PreparedAttempt | null,
    extra: {
      bridgeDiag?: TavernBridgeDiagnostics;
      escalated: boolean;
      fallback?: Exclude<TavernEscalationFallback, 'none'>;
      streamNotice: boolean;
      discarded: boolean;
    },
  ) =>
    input.onExecutionMetadata?.({
      armed: true,
      protocolMode,
      activationPolicy,
      effectiveRatingTrack,
      scene,
      role,
      l1ActivePromptCount: prep?.l1ActivePromptCount ?? 0,
      conditionalInjectedIds: prep?.conditionalInjectedIds ?? [],
      replacedSlots: prep?.replacedSlots ?? [],
      relaxedAuditDimensions: prep?.relaxedAuditDimensions ?? [],
      clippedParams: prep?.clippedParams ?? [],
      ...(extra.bridgeDiag ? { bridgeDiagnostics: extra.bridgeDiag } : {}),
      escalatedToTavernCompat: extra.escalated,
      ...(budget.sameModelUsed > 0 ? { sameModelRetriesUsed: budget.sameModelUsed } : {}),
      ...(extra.fallback ? { secondaryFallbackUsed: extra.fallback } : {}),
      requiresStreamReplacedNotice: extra.streamNotice,
      interceptedDraftDiscarded: extra.discarded,
    });

  const runObserved = (
    req: TextGenerationRequest,
    prep: PreparedAttempt | null,
    isEscalation: boolean,
    independent: boolean,
  ) =>
    runObservedArmedAttempt({
      input,
      prepCtx,
      diagnostics,
      knownSecrets,
      projectId,
      scene,
      role,
      req,
      prep,
      isEscalation,
      independent,
    });

  const handleSecondaryOrThrow = (
    prep: PreparedAttempt,
    dec: RefusalEscalationDecision,
    streamedChunks: number,
    priorStreamNotice: boolean,
    escalated: boolean,
    bridgeDiag: TavernBridgeDiagnostics | undefined,
    failedResponse?: TextGenerationResponse,
    failedError?: unknown,
  ): Promise<TextGenerationResponse> =>
    runTavernSecondaryFallbackOrThrow({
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
    });

  const evalRefusal = (
    signalPayload: ReturnType<ReturnType<typeof createSafetyRefusalStreamObserver>['finalize']>,
    alreadyEscalated: boolean,
  ) =>
    evaluateRefusalAndEscalation({
      signalPayload,
      originalGoal,
      decisionRunner: deps.decisionRunner,
      signal: input.signal,
      policy: {
        activationPolicy,
        alreadyEscalatedToTavernCompat: alreadyEscalated,
        tavernEscalationFallback: secondaryFallbackPolicy,
      },
    });

  const runObservedWithBridgeFallback = async (
    prep: PreparedAttempt,
    isEscalation: boolean,
    independent: boolean,
  ) => {
    const res = await runObserved(prep.compiledRequest, prep, isEscalation, independent);
    if (!isDowngradableBridgeFault(res.caught, prep.lanes.length)) return res;
    const l1FallbackPrep = await prepareL1DowngradeAfterBridgeFault(
      prepCtx,
      res.caught,
      isEscalation,
    );
    return runObserved(l1FallbackPrep.compiledRequest, l1FallbackPrep, isEscalation, true);
  };

  const runEscalatedRetry = async (
    firstDec: RefusalEscalationDecision,
    firstChunks: number,
    priorStreamNotice: boolean,
    markSafetyFallback: boolean,
    logMessage: string,
  ): Promise<TextGenerationResponse> => {
    const streamNotice = priorStreamNotice || firstDec.requiresStreamReplacedNotice;
    if (firstDec.requiresStreamReplacedNotice) {
      emitRefusalReplacedNotice(input.onStreamReplacedNotice, {
        reason: firstDec.reason,
        detectedVia: firstDec.detectedVia,
        streamedChunkCount: firstChunks,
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
      message: logMessage,
    });
    const escPrep = await prepareTavernAttempt(prepCtx, true);
    const esc = await runObservedWithBridgeFallback(escPrep, true, true);
    throwIfAborted(input.signal);
    if (esc.caught !== undefined && !esc.signalPayload.isProtocolRefusal) throw esc.caught;
    const dec2 = await evalRefusal(esc.signalPayload, true);
    if (dec2.verdict.completed && esc.response !== undefined) {
      const outRes = markSafetyFallback
        ? withSafetyFallbackAttribution(esc.response, input.resolved.keyId, input.resolved.modelId)
        : esc.response;
      deps.onCommitAssistantMessage?.(esc.capturedMsg, outRes);
      emitMeta(esc.prep ?? escPrep, {
        bridgeDiag: esc.bridgeDiag,
        escalated: true,
        streamNotice,
        discarded: true,
      });
      return outRes;
    }
    if (!canConsumeRefusalRetry(budget, 'l3-fallback')) {
      throw new TavernRefusalInterceptedError(
        `Refusal retry budget exhausted (${dec2.reason}).`,
        dec2,
        esc.caught,
      );
    }
    consumeRefusalRetry(budget, 'l3-fallback');
    return handleSecondaryOrThrow(
      esc.prep ?? escPrep,
      dec2,
      esc.streamedChunkCount,
      streamNotice,
      true,
      esc.bridgeDiag,
      esc.response,
      esc.caught,
    );
  };

  const runInitialWithL1 = async (
    initialPrep: PreparedAttempt | null,
    isAlwaysOn: boolean,
  ): Promise<TextGenerationResponse> => {
    const runOne = (independent: boolean) =>
      initialPrep
        ? runObservedWithBridgeFallback(initialPrep, false, independent)
        : runObserved(input.request, null, false, independent);
    const firstAttempt = await runOne(false);
    throwIfAborted(input.signal);
    if (firstAttempt.caught !== undefined && !firstAttempt.signalPayload.isProtocolRefusal) {
      throw firstAttempt.caught;
    }
    const firstDec = await evalRefusal(firstAttempt.signalPayload, false);
    if (firstDec.verdict.completed && firstAttempt.response !== undefined) {
      deps.onCommitAssistantMessage?.(firstAttempt.capturedMsg, firstAttempt.response);
      emitMeta(firstAttempt.prep ?? initialPrep, {
        bridgeDiag: firstAttempt.bridgeDiag,
        escalated: false,
        streamNotice: false,
        discarded: false,
      });
      return firstAttempt.response;
    }
    if (!safetyRefusalFallbackEnabled) {
      throw new TavernRefusalInterceptedError(
        `Refusal intercepted with safetyRefusalFallback disabled (${firstDec.reason}).`,
        firstDec,
        firstAttempt.caught,
      );
    }
    const l1 = await runSharedL1RefusalRetryLoop({
      budget,
      initialAttempt: firstAttempt,
      initialDecision: firstDec,
      signal: input.signal,
      onStreamReplacedNotice: input.onStreamReplacedNotice,
      runSameModelAttempt: () => runOne(true),
      evaluateAttempt: (a) => evalRefusal(a.signalPayload, false),
    });
    if (l1.recovered && l1.attempt.response !== undefined) {
      const outRes = withSafetyFallbackAttribution(
        l1.attempt.response,
        input.resolved.keyId,
        input.resolved.modelId,
      );
      deps.onCommitAssistantMessage?.(l1.attempt.capturedMsg, outRes);
      emitMeta(l1.attempt.prep ?? initialPrep, {
        bridgeDiag: l1.attempt.bridgeDiag,
        escalated: false,
        streamNotice: l1.priorStreamNotice,
        discarded: true,
      });
      return outRes;
    }
    if (!canConsumeRefusalRetry(budget, 'l2-tavern')) {
      throw new TavernRefusalInterceptedError(
        `Refusal retry budget exhausted (${l1.decision.reason}).`,
        l1.decision,
        l1.attempt.caught,
      );
    }
    consumeRefusalRetry(budget, 'l2-tavern');
    return runEscalatedRetry(
      l1.decision,
      l1.attempt.streamedChunkCount,
      l1.priorStreamNotice,
      !isAlwaysOn,
      isAlwaysOn
        ? `always_on attempt intercepted refusal (${l1.decision.detectedVia}: ${l1.decision.reason}); activating refusal_escalation blocks.`
        : `Intercepted initial refusal (${l1.decision.detectedVia}: ${l1.decision.reason}); discarded draft and escalating to tavern-compat.`,
    );
  };

  if (activationPolicy === 'always_on') {
    const prep = await prepareTavernAttempt(prepCtx, false);
    return runInitialWithL1(prep, true);
  }
  return runInitialWithL1(null, false);
}
