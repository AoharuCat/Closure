import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  doesEffectiveRatingTrackAllowAdult,
  isAnyTavernTrackEnabled,
  isCliProtocol,
  resolveEnhancedGenerationForTrack,
  resolveTavernBindingForTrack,
  toEnhancedPolicyTrack,
  type EnhancedPolicyTrack,
  type TavernActivationPolicy,
  type TavernEscalationFallback,
  type TextGenerationRequest,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import type { GenerationDelta } from '@closure/model-protocols';
import { readModelConfigFromDisk } from '../../../ipc/configIpc';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../../../ipc/showcaseExecutionPolicy';
import { resolveEnhancedSafetyFallbackModelRef } from '../../piDurable/nativeEnhancedSafetyFallback';
import { isProjectLocalOnly, resolveModelForProject } from '../../modelGateway/localOnlyPolicy';
import { evaluateRefusalAndEscalation, type RefusalEscalationDecision } from '../compiler';
import type { TavernBridgeDiagnostics } from '../sandbox';
import {
  deriveSafeTavernProjectId,
  getDefaultDiagnosticRingBuffer,
  getDefaultTavernAssetStore,
  readProjectTavernBinding,
} from '../store';
import {
  applyAiOutputPostProcessing,
  isDowngradableBridgeFault,
  prepareL1DowngradeAfterBridgeFault,
  prepareTavernAttempt,
  type PreparedAttempt,
  type TavernAttemptPrepContext,
} from './carrierAttemptPrep';
import {
  PASSTHROUGH_META,
  TavernRefusalInterceptedError,
  applyTavernPayloadOverlay,
  cloneAssistantMessageWithUpdatedText,
  collectSecrets,
  inferTavernSceneAndRole,
  msgText,
  pushSafeDiagnostic,
  safeTry,
  toTavernBridgeProtocol,
  type TavernCarrierExecutionInput,
} from './carrierHelpers';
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
  const projectPath = input.projectPath?.trim();
  if (
    !projectPath ||
    isShowcaseSandboxTarget({ projectId: input.projectId, projectPath, projectDir: projectPath })
  ) {
    return passthrough();
  }
  const rawBinding = (deps.readBinding ?? readProjectTavernBinding)(projectPath);
  if (!isAnyTavernTrackEnabled(rawBinding)) return passthrough();

  const trackDecision = (deps.resolveRatingTrack ?? resolveProjectEffectiveRatingTrack)(
    projectPath,
    input.targetChapterId ? { targetChapterId: input.targetChapterId } : undefined,
  );
  const allowAdult =
    trackDecision.allowAdult && doesEffectiveRatingTrackAllowAdult(trackDecision.track);
  const policyTrack: EnhancedPolicyTrack = allowAdult ? 'r18' : 'all_ages';
  const binding = resolveTavernBindingForTrack(rawBinding, policyTrack);
  if (
    !(allowAdult ? binding.enabledTracks.r18 : binding.enabledTracks.allAges) ||
    toEnhancedPolicyTrack(trackDecision.track) !== policyTrack
  ) {
    return passthrough();
  }
  const { scene, role } = inferTavernSceneAndRole(input.request, {
    scene: input.scene,
    roleId: input.roleId,
    taskType: input.taskType,
    lane: input.lane,
  });
  const sceneOverride = binding.sceneOverrides?.[scene];
  if (sceneOverride?.enabled === false) return passthrough();
  const assetStore = safeTry(() => deps.assetStore ?? getDefaultTavernAssetStore());
  if (!assetStore || !assetStore.isModuleUnlocked()) return passthrough();

  const projectId = deriveSafeTavernProjectId(projectPath);
  const diagnostics = deps.diagnostics ?? getDefaultDiagnosticRingBuffer();
  const knownSecrets = collectSecrets(input.resolved);
  const activationPolicy: TavernActivationPolicy =
    sceneOverride?.activationPolicy ?? binding.activationPolicy;
  const routingMode = sceneOverride?.routingMode ?? binding.routingMode;
  const activePresetId =
    sceneOverride?.presetId !== undefined ? sceneOverride.presetId : binding.activePresetId;
  const bridgeProtocol = toTavernBridgeProtocol(input.resolved.protocol);
  const isHttpFull = bridgeProtocol !== null && !isCliProtocol(input.resolved.protocol);
  const protocolMode = isHttpFull ? 'http_full' : 'l1_only';
  const readConfigSafe = () =>
    safeTry(() => (deps.readModelConfig ?? readModelConfigFromDisk)()) ?? undefined;
  const localOnly = isProjectLocalOnly(projectPath);
  const secondaryFallbackPolicy: TavernEscalationFallback =
    input.tavernEscalationFallback ??
    (readConfigSafe()?.enhancedGeneration
      ? resolveEnhancedGenerationForTrack(readConfigSafe()!.enhancedGeneration, trackDecision.track)
          .tavernEscalationFallback
      : undefined) ??
    'none';
  const lastUser = [...input.request.messages].reverse().find((m) => m.role === 'user');
  const originalGoal = input.sceneContext?.userInput ?? (lastUser ? msgText(lastUser.content) : '');

  const prepCtx: TavernAttemptPrepContext = {
    input,
    deps,
    projectId,
    projectPath,
    binding,
    assetStore,
    diagnostics,
    knownSecrets,
    effectiveRatingTrack: trackDecision.track,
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
      effectiveRatingTrack: trackDecision.track,
      scene,
      role,
      l1ActivePromptCount: prep?.l1ActivePromptCount ?? 0,
      conditionalInjectedIds: prep?.conditionalInjectedIds ?? [],
      replacedSlots: prep?.replacedSlots ?? [],
      relaxedAuditDimensions: prep?.relaxedAuditDimensions ?? [],
      clippedParams: prep?.clippedParams ?? [],
      ...(extra.bridgeDiag ? { bridgeDiagnostics: extra.bridgeDiag } : {}),
      escalatedToTavernCompat: extra.escalated,
      ...(extra.fallback ? { secondaryFallbackUsed: extra.fallback } : {}),
      requiresStreamReplacedNotice: extra.streamNotice,
      interceptedDraftDiscarded: extra.discarded,
    });

  const runObserved = async (
    req: TextGenerationRequest,
    prep: PreparedAttempt | null,
    isEscalation: boolean,
    independent: boolean,
  ) => {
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
      const rawRes = await input.runDirect(req, {
        fetch: prep?.bridgeFetch ?? input.upstreamFetch,
        wrapFetch: prep?.wrapBridgeFetch,
        onDelta: trackedDelta,
        responseMode: input.responseMode,
        suppressNativeMessageCommit: true,
        onCapturedTerminalMessage: (m) => {
          capturedMsg = m;
        },
        onProviderEvent: (ev) => observer.observeEvent(ev),
        messagesRewritten: prep?.messagesRewritten,
        tavernParams: prep?.adaptedParams,
        independentAttempt: independent,
        applyPayloadOverlay: (body, r, isG) =>
          applyTavernPayloadOverlay(body, r, prep?.adaptedParams, isG),
      });
      const text = prep
        ? await applyAiOutputPostProcessing(prepCtx, prep, rawRes.text)
        : rawRes.text;
      if (text !== rawRes.text) {
        response = { ...rawRes, text };
        if (capturedMsg) capturedMsg = cloneAssistantMessageWithUpdatedText(capturedMsg, text);
      } else {
        response = rawRes;
      }
    } catch (err) {
      if (input.signal?.aborted) throw err;
      caught = err;
    }
    const bridgeDiag = prep?.getBridgeDiagnostics();
    if (bridgeDiag) {
      pushSafeDiagnostic(diagnostics, knownSecrets, {
        projectId,
        scene,
        role,
        level: 'info',
        stage: 'l3_sandbox',
        l3DurationMs: bridgeDiag.elapsedMs,
        escalated: isEscalation,
        message: `L3 bridge completed (${bridgeDiag.protocol}, lanes=${bridgeDiag.lanesTraversed.length}, status=${bridgeDiag.upstreamStatus}).`,
      });
    }
    const httpStatus =
      caught && typeof (caught as { status?: unknown }).status === 'number'
        ? (caught as { status: number }).status
        : bridgeDiag?.upstreamStatus;
    return {
      prep,
      response,
      caught,
      capturedMsg,
      signalPayload: observer.finalize({ response, error: caught, httpStatus, streamedChunkCount }),
      streamedChunkCount,
      bridgeDiag,
    };
  };

  const handleSecondaryOrThrow = async (
    prep: PreparedAttempt,
    dec: RefusalEscalationDecision,
    streamedChunks: number,
    priorStreamNotice: boolean,
    escalated: boolean,
    bridgeDiag: TavernBridgeDiagnostics | undefined,
    failedResponse?: TextGenerationResponse,
    failedError?: unknown,
  ): Promise<TextGenerationResponse> => {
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
        trackDecision.track,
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
  };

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
    markSafetyFallback: boolean,
    logMessage: string,
  ): Promise<TextGenerationResponse> => {
    if (firstDec.requiresStreamReplacedNotice) {
      input.onStreamReplacedNotice?.({
        reason: firstDec.reason,
        detectedVia: firstDec.detectedVia,
        streamedChunkCount: firstChunks,
        escalatingTo: 'tavern-compat',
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
    if (esc.caught !== undefined && !esc.signalPayload.isProtocolRefusal) throw esc.caught;
    const dec2 = await evalRefusal(esc.signalPayload, true);
    if (dec2.verdict.completed && esc.response !== undefined) {
      const outRes: TextGenerationResponse = markSafetyFallback
        ? {
            ...esc.response,
            modelRef: esc.response.modelRef ?? {
              keyId: input.resolved.keyId,
              modelId: input.resolved.modelId,
            },
            keyId: esc.response.keyId ?? input.resolved.keyId,
            safetyFallbackUsed: true,
          }
        : esc.response;
      const effectivePrep = esc.prep ?? escPrep;
      deps.onCommitAssistantMessage?.(esc.capturedMsg, outRes);
      emitMeta(effectivePrep, {
        bridgeDiag: esc.bridgeDiag,
        escalated: true,
        streamNotice: firstDec.requiresStreamReplacedNotice,
        discarded: true,
      });
      return outRes;
    }
    return handleSecondaryOrThrow(
      esc.prep ?? escPrep,
      dec2,
      esc.streamedChunkCount,
      firstDec.requiresStreamReplacedNotice,
      true,
      esc.bridgeDiag,
      esc.response,
      esc.caught,
    );
  };

  if (activationPolicy === 'always_on') {
    const prep = await prepareTavernAttempt(prepCtx, false);
    const attempt = await runObservedWithBridgeFallback(prep, false, false);
    if (attempt.caught !== undefined && !attempt.signalPayload.isProtocolRefusal)
      throw attempt.caught;
    const dec = await evalRefusal(attempt.signalPayload, false);
    if (!dec.verdict.completed || attempt.response === undefined) {
      return runEscalatedRetry(
        dec,
        attempt.streamedChunkCount,
        false,
        `always_on attempt intercepted refusal (${dec.detectedVia}: ${dec.reason}); activating refusal_escalation blocks.`,
      );
    }
    deps.onCommitAssistantMessage?.(attempt.capturedMsg, attempt.response);
    emitMeta(attempt.prep ?? prep, {
      bridgeDiag: attempt.bridgeDiag,
      escalated: false,
      streamNotice: false,
      discarded: false,
    });
    return attempt.response;
  }

  const first = await runObserved(input.request, null, false, false);
  if (first.caught !== undefined && !first.signalPayload.isProtocolRefusal) throw first.caught;
  const dec1 = await evalRefusal(first.signalPayload, false);
  if (dec1.verdict.completed && first.response !== undefined) {
    deps.onCommitAssistantMessage?.(first.capturedMsg, first.response);
    emitMeta(null, { escalated: false, streamNotice: false, discarded: false });
    return first.response;
  }
  return runEscalatedRetry(
    dec1,
    first.streamedChunkCount,
    true,
    `Intercepted initial refusal (${dec1.detectedVia}: ${dec1.reason}); discarded draft and escalating to tavern-compat.`,
  );
}
