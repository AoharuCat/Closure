import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  EffectiveRatingTrack,
  EnhancedPolicyTrack,
  ModelConfig,
  TavernEscalationFallback,
  TavernRoleArchetype,
  TavernSceneKey,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { GenerationDelta } from '@closure/model-protocols';
import { resolveEnhancedSafetyFallbackModelRef } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSafetyFallback';
import { resolveModelForProject } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import type { RefusalEscalationDecision } from '../compiler';
import type { TavernBridgeDiagnostics } from '../sandbox';
import type { TavernDiagnosticRingBuffer } from '../store';
import {
  applyAiOutputPostProcessing,
  type PreparedAttempt,
  type TavernAttemptPrepContext,
} from './carrierAttemptPrep';
import {
  TavernRefusalInterceptedError,
  applyTavernPayloadOverlay,
  cloneAssistantMessageWithUpdatedText,
  pushSafeDiagnostic,
  type TavernCarrierExecutionInput,
  type TavernCarrierRuntimeDeps,
} from './carrierHelpers';
import { emitRefusalReplacedNotice } from './refusalRetryHelpers';
import { createSafetyRefusalStreamObserver } from './safetyRefusalExtractor';

/** Executes one armed tavern-compat attempt with refusal signal observation and L3 diagnostics. */
export async function runObservedArmedAttempt(params: {
  readonly input: TavernCarrierExecutionInput;
  readonly prepCtx: TavernAttemptPrepContext;
  readonly diagnostics: TavernDiagnosticRingBuffer;
  readonly knownSecrets: string[];
  readonly projectId: string;
  readonly scene: TavernSceneKey;
  readonly role: TavernRoleArchetype;
  readonly req: TextGenerationRequest;
  readonly prep: PreparedAttempt | null;
  readonly isEscalation: boolean;
  readonly independent: boolean;
}) {
  const {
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
  } = params;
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
    const text = prep ? await applyAiOutputPostProcessing(prepCtx, prep, rawRes.text) : rawRes.text;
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
    emitRefusalReplacedNotice(input.onStreamReplacedNotice, {
      reason: dec.reason,
      detectedVia: dec.detectedVia,
      streamedChunkCount: streamedChunks,
      stage: 'l3-fallback',
      escalatingTo: fb,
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
        deps.resolveModelByRef ??
        (await import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution'))
          .resolveModel;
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
