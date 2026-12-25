import {
  doesEffectiveRatingTrackAllowAdult,
  type CliPreparedTurn,
  type CliProviderAdapter,
  type CliTurnCallbacks,
  type CliTurnCompletion,
  type CliTurnInput,
  type EnhancedPolicyTrack,
} from '@closure/shared-contracts';
import { resolveProjectEffectiveRatingTrack } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { reprepareOwnedCliTurn } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { evaluateRefusalAndEscalation, type RefusalEscalationDecision } from '../compiler';
import { compileTavernPrompt } from '../l1';
import {
  getDefaultTavernAssetStore,
  readGlobalTavernBinding,
  readProjectTavernBindingIfExists,
} from '../store';
import {
  isEligibleForBackgroundBreakOnlyRescue,
  resolveBreakOnlyRescuePreset,
} from './backgroundRescuePolicy';
import {
  canConsumeRefusalRetry,
  consumeRefusalRetry,
  createRefusalRetryBudget,
  msgText,
  safeTry,
  sanitizeCompiledMessagesForAgy,
} from './carrierHelpers';
import {
  appendSystemBlock,
  buildCliChatHistory,
  emitRefusalReplacedNotice,
  isCliTavernBypassed,
} from './refusalRetryHelpers';
import type {
  CliTavernTurnInput,
  PrepareCliTavernTurnOptions,
  PreparedCliTavernTurn,
} from './cliTavernL1L2Bridge';
import { extractSafetyRefusalFromResponse } from './safetyRefusalExtractor';

export interface PreparedCliBreakOnlyRescueTurn {
  readonly runInput: CliTurnInput;
  readonly presetId: string;
  readonly l1ActivePromptCount: number;
}

/** Prepares a break-only system injection turn for CLI/ACP background non-prose tasks after refusal. */
export function prepareCliTavernBreakOnlyRescueTurn(
  input: CliTavernTurnInput,
  options?: PrepareCliTavernTurnOptions,
): PreparedCliBreakOnlyRescueTurn | null {
  const projectPath = input.projectPath?.trim() ?? '';
  const assetStore = safeTry(() => options?.assetStore ?? getDefaultTavernAssetStore());
  const moduleUnlocked = Boolean(assetStore && safeTry(() => assetStore.isModuleUnlocked()));
  const eligible = isEligibleForBackgroundBreakOnlyRescue({
    projectPath: projectPath || undefined,
    bypass: input.tavernBypass,
    moduleUnlocked,
    explicitScene: options?.scene,
    role: options?.role,
    roleId: input.roleId,
    operationSource: input.operationSource,
  });
  if (!eligible || !assetStore) return null;

  const targetChapterId = options?.targetChapterId ?? input.targetChapterId;
  const trackDecision = projectPath
    ? safeTry(() =>
        (options?.resolveRatingTrack ?? resolveProjectEffectiveRatingTrack)(
          projectPath,
          targetChapterId ? { targetChapterId } : undefined,
        ),
      )
    : null;
  const allowAdult = Boolean(
    trackDecision &&
      trackDecision.allowAdult &&
      doesEffectiveRatingTrackAllowAdult(trackDecision.track),
  );
  const policyTrack: EnhancedPolicyTrack = allowAdult ? 'r18' : 'all_ages';
  const globalBinding = (options?.readGlobalBinding ?? readGlobalTavernBinding)();
  const projectBinding = projectPath
    ? (options?.readProjectBindingIfExists ?? readProjectTavernBindingIfExists)(projectPath)
    : null;

  const rescuePreset = resolveBreakOnlyRescuePreset({
    assetStore,
    globalBinding,
    projectBinding,
    policyTrack,
    targetModel: { keyId: input.keyId, modelId: input.modelId },
  });
  if (!rescuePreset) return null;

  const compiled = safeTry(() =>
    compileTavernPrompt(rescuePreset.preset, {
      compileMode: 'break_only_rescue',
      markers: { chatHistory: buildCliChatHistory(input.messages ?? []) },
      regexScripts: [],
      applyPromptRegex: false,
      postProcessing: 'none',
    }),
  );
  if (!compiled) return null;

  let tavernMessages = compiled.messages.filter(
    (m) => !m.sourceIds.every((id) => id.startsWith('chatHistory:')),
  );
  if (input.protocol === 'antigravity-cli' && tavernMessages.length > 0) {
    tavernMessages = sanitizeCompiledMessagesForAgy(tavernMessages, true).messages;
  }
  const staticParts = tavernMessages
    .filter((m) => m.cacheZone === 'static_prefix' && m.content.trim())
    .map((m) => m.content.trim());
  const dynamicParts = tavernMessages
    .filter((m) => m.cacheZone !== 'static_prefix' && m.content.trim())
    .map((m) => m.content.trim());
  const overlay = staticParts.length > 0 ? staticParts.join('\n\n') : undefined;
  const suffix = dynamicParts.length > 0 ? dynamicParts.join('\n\n') : undefined;
  if (!overlay && !suffix) return null;

  const l1ActivePromptCount = compiled.enabledPromptIds.filter(
    (id) => id !== 'chatHistory' && id !== 'worldInfoBefore',
  ).length;

  if (input.protocol === 'antigravity-cli') {
    const existing = input.ephemeralAgentSystemOverlay;
    const mergedOverlay = appendSystemBlock(existing ?? '', overlay);
    const runInput: CliTavernTurnInput = {
      ...input,
      system: appendSystemBlock(input.system, suffix),
      ...(mergedOverlay ? { ephemeralAgentSystemOverlay: mergedOverlay } : {}),
    };
    return { runInput, presetId: rescuePreset.preset.id, l1ActivePromptCount };
  }

  const combined = [overlay, suffix].filter((s): s is string => Boolean(s?.trim())).join('\n\n');
  return {
    runInput: { ...input, system: appendSystemBlock(input.system, combined) },
    presetId: rescuePreset.preset.id,
    l1ActivePromptCount,
  };
}

export type CliRescueTurnCallbacks = CliTurnCallbacks & {
  readonly onAttemptDiscarded?: () => void;
};

export interface CliPreparedRescueLease {
  readonly run: (input: CliTurnInput, callbacks: CliTurnCallbacks) => Promise<CliTurnCompletion>;
  readonly callbacks?: CliRescueTurnCallbacks;
}

/**
 * Legally re-prepares a single-use `CliPreparedTurn` lease (releasing old validation,
 * closing the spent prepared handle, acquiring a fresh `adapter.prepareTurn`, re-asserting
 * currency, and re-registering native release validation). Returns `null` (Fail-Closed)
 * when a single-use lease exists but the adapter cannot legally prepare a fresh turn.
 */
export async function reprepareCliTurnLeaseForBreakOnlyRescue(params: {
  readonly rescueInput: CliTurnInput;
  readonly hasPreparedLease: boolean;
  readonly adapter: Pick<CliProviderAdapter, 'protocol' | 'prepareTurn'> | undefined;
  readonly runFallback: (
    input: CliTurnInput,
    callbacks: CliTurnCallbacks,
  ) => Promise<CliTurnCompletion>;
  readonly executable: string;
  readonly configRef?: string;
  readonly modelId: string;
  readonly modelVision?: boolean;
  readonly signal: AbortSignal;
  readonly releaseOldValidation: () => void;
  readonly closeOldPrepared: () => Promise<void>;
  readonly installPrepared: (prepared: CliPreparedTurn | undefined) => void;
  readonly assertPreparedCurrent: () => Promise<void>;
  readonly buildCallbacks: () => CliRescueTurnCallbacks;
  readonly registerReleaseValidation: (
    prepared: CliPreparedTurn,
    input: CliTurnInput,
    callbacks: CliRescueTurnCallbacks,
  ) => void;
}): Promise<CliPreparedRescueLease | null> {
  if (!params.hasPreparedLease) {
    return { run: params.runFallback };
  }
  if (!params.adapter?.prepareTurn) {
    return null;
  }
  params.releaseOldValidation();
  await params.closeOldPrepared().catch(() => undefined);
  params.installPrepared(undefined);
  try {
    const nextPrepared = await reprepareOwnedCliTurn({
      adapter: params.adapter,
      model: {
        keyId: params.rescueInput.keyId,
        modelId: params.modelId,
        protocol: params.adapter.protocol,
        baseUrl: '',
        apiKey: '',
        capability: 'text',
        ...(params.configRef === undefined ? {} : { cliConfigRef: params.configRef }),
        ...(params.modelVision === undefined ? {} : { vision: params.modelVision }),
      },
      executable: params.executable,
      scope: {
        projectPath: params.rescueInput.projectPath,
        sessionId: params.rescueInput.sessionId,
        requestId: params.rescueInput.requestId,
        conversationId: params.rescueInput.nativeReference.conversationId,
      },
      signal: params.signal,
    });
    params.installPrepared(nextPrepared);
    await params.assertPreparedCurrent();
    const nextCallbacks = params.buildCallbacks();
    params.registerReleaseValidation(nextPrepared, params.rescueInput, nextCallbacks);
    return { run: nextPrepared.run.bind(nextPrepared), callbacks: nextCallbacks };
  } catch {
    params.releaseOldValidation();
    return null;
  }
}

/**
 * Thin orchestration helper used by `nativeExternalTurn` to bind callbacks,
 * native release validation, and break-only rescue lease re-preparation in one call.
 */
export async function executeManagedCliTurnWithTavern(params: {
  readonly baseInput: CliTavernTurnInput;
  readonly applyTavern: (input: CliTavernTurnInput) => {
    readonly runInput: CliTurnInput;
    readonly prepared: PreparedCliTavernTurn | null;
  };
  readonly applyTavernEscalation?: (input: CliTavernTurnInput) => {
    readonly runInput: CliTurnInput;
    readonly prepared: PreparedCliTavernTurn | null;
  };
  readonly adapter: Pick<CliProviderAdapter, 'protocol' | 'prepareTurn' | 'runTurn'>;
  readonly getPrepared: () => CliPreparedTurn | undefined;
  readonly setPrepared: (next: CliPreparedTurn | undefined) => void;
  readonly assertPreparedCurrent: () => Promise<void>;
  readonly modelVision?: boolean;
  readonly buildCallbacks: () => CliRescueTurnCallbacks;
  readonly registerReleaseValidation: (
    prepared: CliPreparedTurn,
    input: CliTurnInput,
    callbacks: CliRescueTurnCallbacks,
  ) => (() => void) | undefined;
  readonly hasToolSideEffects: () => boolean;
  readonly isAborted: () => boolean;
  readonly options?: PrepareCliTavernTurnOptions;
}): Promise<CliTurnCompletion> {
  const { runInput, prepared: tavernPrepared } = params.applyTavern(params.baseInput);
  const initialPrepared = params.getPrepared();
  const runTarget = initialPrepared ?? params.adapter;
  const run =
    'run' in runTarget ? runTarget.run.bind(runTarget) : runTarget.runTurn.bind(runTarget);
  const callbacks = params.buildCallbacks();
  let releaseValidation = initialPrepared
    ? params.registerReleaseValidation(initialPrepared, runInput, callbacks)
    : undefined;

  try {
    return await runCliTurnWithTavernBreakOnlyRescue({
      baseInput: params.baseInput,
      runInput,
      tavernPrepared,
      callbacks,
      run,
      hasToolSideEffects: params.hasToolSideEffects,
      isAborted: params.isAborted,
      options: params.options,
      ...(params.applyTavernEscalation
        ? { prepareEscalatedTavernInput: (inp) => params.applyTavernEscalation!(inp) }
        : {}),
      prepareRescueRunner: (rescueInput) =>
        reprepareCliTurnLeaseForBreakOnlyRescue({
          rescueInput,
          hasPreparedLease: Boolean(params.getPrepared()),
          adapter: params.adapter,
          runFallback: run,
          executable: params.baseInput.executable,
          configRef: params.baseInput.configRef,
          modelId: params.baseInput.modelId,
          modelVision: params.modelVision,
          signal: params.baseInput.signal,
          releaseOldValidation: () => {
            releaseValidation?.();
            releaseValidation = undefined;
          },
          closeOldPrepared: async () => {
            await params.getPrepared()?.close();
          },
          installPrepared: params.setPrepared,
          assertPreparedCurrent: params.assertPreparedCurrent,
          buildCallbacks: params.buildCallbacks,
          registerReleaseValidation: (next, inp, cbs) => {
            releaseValidation = params.registerReleaseValidation(next, inp, cbs);
          },
        }),
    });
  } finally {
    releaseValidation?.();
  }
}

/**
 * Executes a CLI/ACP turn and, when un-armed with zero tool side effects, performs at most 1
 * break-only automatic rescue retry if a background non-prose turn hits a safety refusal.
 */
export async function runCliTurnWithTavernBreakOnlyRescue(params: {
  readonly baseInput: CliTavernTurnInput;
  readonly runInput: CliTurnInput;
  readonly tavernPrepared: PreparedCliTavernTurn | null;
  readonly callbacks: CliRescueTurnCallbacks;
  readonly run: (input: CliTurnInput, callbacks: CliTurnCallbacks) => Promise<CliTurnCompletion>;
  readonly prepareRescueRunner?: (
    rescueInput: CliTurnInput,
  ) => Promise<CliPreparedRescueLease | null>;
  readonly prepareEscalatedTavernInput?: (
    baseInput: CliTavernTurnInput,
    options?: PrepareCliTavernTurnOptions,
  ) => { readonly runInput: CliTurnInput; readonly prepared: PreparedCliTavernTurn | null } | null;
  readonly hasToolSideEffects: () => boolean;
  readonly isAborted: () => boolean;
  readonly options?: PrepareCliTavernTurnOptions;
}): Promise<CliTurnCompletion> {
  const {
    baseInput,
    runInput,
    tavernPrepared,
    callbacks,
    run,
    prepareRescueRunner,
    prepareEscalatedTavernInput,
    hasToolSideEffects,
    isAborted,
    options,
  } = params;
  const lastUser = [...(baseInput.messages ?? [])].reverse().find((m) => m.role === 'user');
  const originalGoal =
    baseInput.sceneContext?.userInput ?? (lastUser ? msgText(lastUser.content) : '');
  const budget =
    options?.refusalRetryBudget ??
    baseInput.refusalRetryBudget ??
    createRefusalRetryBudget(options?.refusalSameModelRetries ?? baseInput.refusalSameModelRetries);
  const safetyFallbackEnabled =
    options?.safetyRefusalFallback !== false && !isCliTavernBypassed(baseInput);

  const applyOut = (raw: CliTurnCompletion, prep: PreparedCliTavernTurn | null) =>
    prep && !hasToolSideEffects() && runInput.generation?.outputSchema === undefined && raw.text
      ? (() => {
          const nextText = prep.applyOutputRegex(raw.text);
          return nextText === raw.text ? raw : { ...raw, text: nextText };
        })()
      : raw;

  const evalCompletionRefusal = async (completion: CliTurnCompletion) => {
    const rawStopReason =
      'stopReason' in completion &&
      typeof (completion as { stopReason?: unknown }).stopReason === 'string'
        ? (completion as { stopReason: string }).stopReason
        : undefined;
    const signalPayload = extractSafetyRefusalFromResponse({
      protocol: baseInput.protocol,
      response: { text: completion.text },
      ...(rawStopReason ? { rawFinishReason: rawStopReason, acpStopReason: rawStopReason } : {}),
    });
    return evaluateRefusalAndEscalation({
      signalPayload,
      originalGoal,
      signal: baseInput.signal,
      policy: {
        activationPolicy: 'on_refusal_escalation',
        alreadyEscalatedToTavernCompat: tavernPrepared !== null,
        tavernEscalationFallback: 'none',
      },
    });
  };

  const relaunch = async (nextInput: CliTurnInput): Promise<CliTurnCompletion | null> => {
    if (isAborted()) return null;
    callbacks.onAttemptDiscarded?.();
    if (prepareRescueRunner) {
      const lease = await prepareRescueRunner(nextInput);
      if (!lease) return null;
      return await lease.run(nextInput, lease.callbacks ?? callbacks);
    }
    return await run(nextInput, callbacks);
  };

  const emitNotice = (
    reason: string,
    detectedVia: RefusalEscalationDecision['detectedVia'],
    stage: 'l1-same-model' | 'l2-tavern',
    attempt: number,
    maxAttempts: number,
  ) =>
    emitRefusalReplacedNotice(options?.onStreamReplacedNotice, {
      reason,
      detectedVia,
      streamedChunkCount: 0,
      stage,
      escalatingTo: stage === 'l1-same-model' ? 'same-model' : 'tavern-compat',
      attempt,
      maxAttempts,
    });

  const tryL2Escalation = async (
    reason: string,
    detectedVia: RefusalEscalationDecision['detectedVia'],
  ): Promise<{ completion: CliTurnCompletion | null; attempted: boolean }> => {
    if (isAborted() || hasToolSideEffects() || !canConsumeRefusalRetry(budget, 'l2-tavern')) {
      return { completion: null, attempted: false };
    }
    if (tavernPrepared === null) {
      const rescue = prepareCliTavernBreakOnlyRescueTurn(baseInput, options);
      if (!rescue) return { completion: null, attempted: false };
      consumeRefusalRetry(budget, 'l2-tavern');
      emitNotice(reason, detectedVia, 'l2-tavern', 1, 1);
      return { completion: await relaunch(rescue.runInput), attempted: true };
    }
    if (!prepareEscalatedTavernInput) return { completion: null, attempted: false };
    const esc = prepareEscalatedTavernInput(baseInput, options);
    if (!esc?.prepared) return { completion: null, attempted: false };
    consumeRefusalRetry(budget, 'l2-tavern');
    emitNotice(reason, detectedVia, 'l2-tavern', 1, 1);
    const raw = await relaunch(esc.runInput);
    return { completion: raw ? applyOut(raw, esc.prepared) : null, attempted: true };
  };

  let lastCompletion: CliTurnCompletion | undefined;
  let lastError: unknown;
  let lastReason = 'safety_refusal';
  let lastDetectedVia: RefusalEscalationDecision['detectedVia'] = 'protocol_fast_path';

  const runInitialOrL1 = async (isInitial: boolean): Promise<boolean> => {
    try {
      const raw = isInitial ? await run(runInput, callbacks) : await relaunch(runInput);
      if (raw === null) return true; // Fail-Closed lease unavailable: keep prior result/error
      const completion = applyOut(raw, tavernPrepared);
      lastCompletion = completion;
      lastError = undefined;
      if (hasToolSideEffects() || isAborted() || !safetyFallbackEnabled) return true;
      const decision = await evalCompletionRefusal(completion);
      if (decision.verdict.completed) return true;
      lastReason = decision.reason;
      lastDetectedVia = decision.detectedVia;
      return false;
    } catch (err) {
      if (hasToolSideEffects() || isAborted() || !safetyFallbackEnabled) throw err;
      const signalPayload = extractSafetyRefusalFromResponse({
        protocol: baseInput.protocol,
        error: err,
      });
      if (!signalPayload.isProtocolRefusal) throw err;
      lastError = err;
      lastCompletion = undefined;
      lastReason = signalPayload.refusalCode ?? 'protocol_error_safety_signal';
      lastDetectedVia = 'protocol_fast_path';
      return false;
    }
  };

  if (await runInitialOrL1(true)) {
    if (lastCompletion !== undefined) return lastCompletion;
    throw lastError;
  }

  // L1: 0..2 unpolluted same-model retries (legal lease re-preparation)
  while (canConsumeRefusalRetry(budget, 'l1-same-model')) {
    if (isAborted() || hasToolSideEffects()) break;
    consumeRefusalRetry(budget, 'l1-same-model');
    emitNotice(
      lastReason,
      lastDetectedVia,
      'l1-same-model',
      budget.sameModelUsed,
      budget.sameModelMax,
    );
    if (await runInitialOrL1(false)) {
      if (lastCompletion !== undefined) return lastCompletion;
      throw lastError;
    }
  }

  // L2: Background break-only rescue (un-armed) or Tavern refusal_escalation (armed prose)
  const l2 = await tryL2Escalation(lastReason, lastDetectedVia);
  if (l2.attempted && l2.completion !== null) {
    return l2.completion;
  }
  if (lastCompletion !== undefined) return lastCompletion;
  throw lastError;
}
