import {
  isCliProtocol,
  resolveTavernSamplingOverridePolicy,
  type EffectiveRatingTrack,
  type EnhancedPolicyTrack,
  type TavernProjectBinding,
  type TavernRegexScript,
  type TavernRoleArchetype,
  type TavernRoleRoutingMatrix,
  type TavernRoutingMode,
  type TavernSceneKey,
  type TextGenerationRequest,
} from '@closure/shared-contracts';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  compileRoleRoutingMatrix,
  computeMatrixCacheKey,
  deriveRelaxedAuditDimensions,
  evaluateConditionalBlocks,
  projectMatrixForSovereigntyAndOverrides,
} from '../compiler';
import {
  TAVERN_REGEX_PLACEMENT,
  adaptTavernParams,
  applyRegexScripts,
  collectPresetRuntimeParamKeys,
  compileTavernPrompt,
  type AdaptedModelParams,
  type ChatHistoryMessageInput,
  type ClippedParamDiagnostic,
  type CompiledPromptMessage,
  type PromptCompileMode,
  type TavernTargetProtocol,
} from '../l1';
import {
  TavernBridgeError,
  type TavernBridgeDiagnostics,
  type TavernBridgeLaneAdapter,
  type TavernBridgeProtocol,
} from '../sandbox';
import type { TavernAssetStore, TavernDiagnosticRingBuffer } from '../store';
import { compileBreakOnlyHttpSystemPrefix } from './backgroundRescuePolicy';
import { createTavernBridgeFetchWrapper } from './carrierBridgeFetch';
import {
  DEFAULT_CLOSURE_PROMPT_VERSION,
  collectRegexScripts,
  compiledToGenerationMessages,
  msgText,
  pushSafeDiagnostic,
  readWritingRulesDigest,
  resolveActiveLanes,
  safeTry,
  sanitizeCompiledMessagesForAgy,
  type TavernCarrierExecutionInput,
  type TavernCarrierRuntimeDeps,
} from './carrierHelpers';

export interface PreparedAttempt {
  readonly compiledRequest: TextGenerationRequest;
  readonly messagesRewritten: boolean;
  readonly adaptedParams?: AdaptedModelParams;
  readonly lanes: readonly TavernBridgeLaneAdapter[];
  readonly regexScripts: readonly TavernRegexScript[];
  readonly l1ActivePromptCount: number;
  readonly conditionalInjectedIds: readonly string[];
  readonly replacedSlots: readonly string[];
  readonly relaxedAuditDimensions: readonly string[];
  readonly clippedParams: readonly ClippedParamDiagnostic[];
  readonly staticPersonaOverlay?: string;
  readonly bridgeFetch?: typeof globalThis.fetch;
  readonly wrapBridgeFetch?: (baseFetch: typeof globalThis.fetch) => typeof globalThis.fetch;
  readonly getBridgeDiagnostics: () => TavernBridgeDiagnostics | undefined;
}

export interface TavernAttemptPrepContext {
  readonly input: TavernCarrierExecutionInput;
  readonly deps: TavernCarrierRuntimeDeps;
  readonly projectId: string;
  readonly projectPath: string;
  readonly binding: TavernProjectBinding;
  readonly assetStore: TavernAssetStore;
  readonly diagnostics: TavernDiagnosticRingBuffer;
  readonly knownSecrets: string[];
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly policyTrack: EnhancedPolicyTrack;
  readonly scene: TavernSceneKey;
  readonly role: TavernRoleArchetype;
  readonly routingMode: TavernRoutingMode;
  readonly activePresetId: string | null;
  readonly bridgeProtocol: TavernBridgeProtocol | null;
  readonly isHttpFull: boolean;
  readonly originalGoal: string;
}

const diagBase = (ctx: TavernAttemptPrepContext) => ({
  projectId: ctx.projectId,
  scene: ctx.scene,
  role: ctx.role,
});

/** Compiles L1 prompts/sampling, Role x Block matrix, and L2/L3 blind onion fetch wrapper. */
export async function prepareTavernAttempt(
  ctx: TavernAttemptPrepContext,
  isRefusalEscalation: boolean,
  prepOptions?: {
    readonly disableL3Lanes?: boolean;
    readonly compileMode?: PromptCompileMode;
  },
): Promise<PreparedAttempt> {
  const { input, binding, assetStore, diagnostics, knownSecrets } = ctx;
  const compileMode: PromptCompileMode = prepOptions?.compileMode ?? 'standard';
  const isBreakOnlyRescue = compileMode === 'break_only_rescue';
  const disableL3Lanes = isBreakOnlyRescue || Boolean(prepOptions?.disableL3Lanes);
  const preset = ctx.activePresetId
    ? safeTry(() => assetStore.getPreset(ctx.activePresetId!))
    : null;
  const regexScripts = isBreakOnlyRescue ? [] : collectRegexScripts(assetStore, binding, preset);
  let matrix: TavernRoleRoutingMatrix | null = null;
  let activeConditionTags: string[] =
    isBreakOnlyRescue || isRefusalEscalation ? ['refusal_escalation'] : [];

  if (preset && (ctx.routingMode === 'native_per_role' || isBreakOnlyRescue)) {
    const rules = readWritingRulesDigest(ctx.projectPath);
    const cacheKey = computeMatrixCacheKey({
      presetSha256: preset.sha256,
      writingRulesSha256: rules.sha256,
      closurePromptVersion: DEFAULT_CLOSURE_PROMPT_VERSION,
      rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
    });
    matrix =
      assetStore.getRoutingMatrix(cacheKey) ??
      assetStore.findLatestRoutingMatrixForPreset(preset.id);
    if (!matrix || matrix.presetSha256 !== preset.sha256) {
      matrix = (
        await compileRoleRoutingMatrix({
          preset,
          writingRulesSha256: rules.sha256,
          writingRulesSummary: rules.summary,
          closurePromptVersion: DEFAULT_CLOSURE_PROMPT_VERSION,
          preferHeuristicOnly: true,
          matrixUserOverrides: [],
          signal: input.signal,
        })
      ).baseMatrix;
    }
    if (!isBreakOnlyRescue) {
      matrix = projectMatrixForSovereigntyAndOverrides({
        preset,
        matrix,
        binding,
        routingMode: ctx.routingMode,
      }).matrix;
      const gate = await evaluateConditionalBlocks({
        matrix,
        role: ctx.role,
        decisionRunner: ctx.deps.decisionRunner,
        signal: input.signal,
        sceneContext: {
          ...input.sceneContext,
          userInput: input.sceneContext?.userInput ?? ctx.originalGoal,
          ratingTrack: ctx.policyTrack,
          isRefusalEscalation,
        },
      });
      activeConditionTags = [...new Set([...activeConditionTags, ...gate.matchedTags])];
    }
  }

  let compiledMessages: CompiledPromptMessage[] | undefined;
  let breakOnlySystemPrefix: string | undefined;
  let l1ActivePromptCount = 0;
  let strippedRpCount = 0;
  let conditionalInjectedIds: string[] = [];
  let replacedSlots: string[] = [];
  let relaxedAuditDimensions: string[] = [];
  let adaptedParams: AdaptedModelParams | undefined;
  let clippedParams: ClippedParamDiagnostic[] = [];
  let closureWinsIgnoredKeys: string[] = [];
  const samplingPolicy = isBreakOnlyRescue
    ? 'closure_wins'
    : resolveTavernSamplingOverridePolicy(binding.samplingOverridePolicy);
  const targetProtocol: TavernTargetProtocol = isCliProtocol(input.resolved.protocol)
    ? 'cli'
    : input.resolved.protocol === 'openai-chatgpt'
      ? 'openai-chatgpt'
      : (ctx.bridgeProtocol ?? 'openai');

  if (preset && isBreakOnlyRescue) {
    const breakOnly = compileBreakOnlyHttpSystemPrefix({
      preset,
      matrix,
      role: ctx.role,
      activeConditionTags,
      binding,
      isAgyCliProtocol: input.resolved.protocol === 'antigravity-cli',
    });
    breakOnlySystemPrefix = breakOnly.prefix;
    l1ActivePromptCount = breakOnly.l1ActivePromptCount;
    strippedRpCount = breakOnly.strippedRpCount;
    conditionalInjectedIds = breakOnly.conditionalInjectedIds;
    closureWinsIgnoredKeys = collectPresetRuntimeParamKeys(preset.sampling);
  } else if (preset) {
    const sysChunks = input.request.messages
      .filter((m) => m.role === 'system')
      .map((m) => msgText(m.content));
    const chatHistory: ChatHistoryMessageInput[] = input.request.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role,
        content: msgText(m.content),
        ...(m.role === 'assistant' && m.toolCalls?.length ? { tool_calls: m.toolCalls } : {}),
        ...(m.role === 'tool' ? { tool_call_id: m.toolCallId } : {}),
      }));
    const compiled = compileTavernPrompt(preset, {
      compileMode,
      markers: {
        ...(sysChunks.length ? { worldInfoBefore: sysChunks.join('\n\n') } : {}),
        chatHistory,
      },
      ...(matrix && ctx.routingMode === 'native_per_role'
        ? {
            roleRouting: {
              role: ctx.role,
              cells: matrix.cells,
              userOverrides: binding.matrixUserOverrides,
              activeConditionTags,
            },
          }
        : {}),
      promptEnabledOverrides: binding.promptEnabledOverrides,
      promptContentOverrides: binding.promptContentOverrides,
      autoStripRpInNovel: binding.autoStripRpInNovel,
      isRoleplayScene: activeConditionTags.includes('rp_only'),
      macroVarOverrides: binding.macroVarOverrides,
      inlineCustomPrompt: binding.inlineCustomPrompt,
      regexScripts,
      applyPromptRegex: true,
    });
    compiledMessages = compiled.messages;
    l1ActivePromptCount = compiled.enabledPromptIds.length;
    strippedRpCount = compiled.strippedRpCount;
    conditionalInjectedIds = compiled.conditionalInjectedIds;
    replacedSlots = binding.styleSovereignty === 'tavern_auto_yield' ? compiled.replacedSlots : [];
    relaxedAuditDimensions =
      binding.styleSovereignty === 'tavern_auto_yield'
        ? deriveRelaxedAuditDimensions(replacedSlots)
        : [];
    if (samplingPolicy === 'closure_wins') {
      closureWinsIgnoredKeys = collectPresetRuntimeParamKeys(preset.sampling);
    } else {
      const adapted = adaptTavernParams(preset.sampling, {
        protocol: targetProtocol,
        modelId: input.resolved.modelId,
        maxOutputTokens: input.resolved.limits?.maxOutputTokens,
        policy: samplingPolicy,
      });
      clippedParams = adapted.clippedParams;
      adaptedParams = targetProtocol === 'cli' ? undefined : adapted;
    }
  } else if (
    !isBreakOnlyRescue &&
    binding.inlineCustomPrompt?.enabled &&
    binding.inlineCustomPrompt.content.trim()
  ) {
    const inlineMsg: CompiledPromptMessage = {
      role: binding.inlineCustomPrompt.role ?? 'system',
      content: binding.inlineCustomPrompt.content.trim(),
      sourceIds: ['inline_custom_prompt'],
      cacheZone: 'static_prefix',
    };
    compiledMessages = [
      inlineMsg,
      ...input.request.messages.map(
        (m, idx): CompiledPromptMessage => ({
          role: m.role,
          content: msgText(m.content),
          sourceIds: [`orig:${idx}`],
          cacheZone: m.role === 'system' ? 'static_prefix' : 'chat_history',
        }),
      ),
    ];
    l1ActivePromptCount = 1;
  }

  let staticPersonaOverlay: string | undefined;
  if (compiledMessages && input.resolved.protocol === 'antigravity-cli') {
    const agyRes = sanitizeCompiledMessagesForAgy(
      compiledMessages,
      binding.agySanitizeJailbreakMarkers !== false,
    );
    compiledMessages = agyRes.messages;
    staticPersonaOverlay = agyRes.staticPersonaOverlay;
    if (agyRes.sanitizedMarkers.length > 0) {
      pushSafeDiagnostic(diagnostics, knownSecrets, {
        ...diagBase(ctx),
        level: 'info',
        stage: 'protocol_adapter',
        l1ActivePromptCount,
        message: `AGY compiled copy soft-sanitized markers: ${agyRes.sanitizedMarkers.join(', ')}.`,
      });
    }
  }

  const closureWinsNote =
    closureWinsIgnoredKeys.length > 0
      ? `samplingOverridePolicy=closure_wins preserved Closure native model/thinking settings (ignored preset keys: ${closureWinsIgnoredKeys.join(', ')}).`
      : '';

  if (ctx.isHttpFull && closureWinsNote) {
    pushSafeDiagnostic(diagnostics, knownSecrets, {
      ...diagBase(ctx),
      level: 'info',
      stage: 'protocol_adapter',
      l1ActivePromptCount,
      message: closureWinsNote,
    });
  }

  let lanes: readonly TavernBridgeLaneAdapter[] = [];
  if (ctx.isHttpFull && !disableL3Lanes) {
    lanes = await resolveActiveLanes(
      ctx.projectId,
      ctx.projectPath,
      binding,
      assetStore,
      ctx.deps,
      {
        preset,
        requestMessages: input.request.messages,
      },
    );
  } else if (!ctx.isHttpFull) {
    pushSafeDiagnostic(diagnostics, knownSecrets, {
      ...diagBase(ctx),
      level: 'info',
      stage: 'protocol_adapter',
      l1ActivePromptCount,
      replacedSlots,
      relaxedAuditDimensions,
      message: closureWinsNote
        ? `Protocol "${input.resolved.protocol}" downgraded to L1-only declarative compile (no L3 blind fetch); ${closureWinsNote}`
        : `Protocol "${input.resolved.protocol}" downgraded to L1-only declarative compile (no L3 blind fetch).`,
      ...(clippedParams.length ? { strippedParams: clippedParams.map((c) => c.param) } : {}),
    });
  }

  const p = adaptedParams?.params;
  const adaptedMax =
    typeof p?.max_tokens === 'number'
      ? p.max_tokens
      : typeof p?.maxOutputTokens === 'number'
        ? p.maxOutputTokens
        : undefined;
  const clampedMax =
    adaptedMax !== undefined && input.request.maxTokens !== undefined
      ? Math.min(input.request.maxTokens, adaptedMax)
      : (adaptedMax ?? input.request.maxTokens);
  const compiledRequest: TextGenerationRequest = {
    ...input.request,
    ...(breakOnlySystemPrefix
      ? {
          messages: [
            { role: 'system' as const, content: breakOnlySystemPrefix },
            ...input.request.messages,
          ],
        }
      : compiledMessages
        ? { messages: compiledToGenerationMessages(compiledMessages, input.request.messages) }
        : {}),
    ...(clampedMax !== undefined ? { maxTokens: clampedMax } : {}),
    ...(staticPersonaOverlay && input.resolved.protocol === 'antigravity-cli'
      ? ({ ephemeralAgentSystemOverlay: staticPersonaOverlay } as Partial<TextGenerationRequest>)
      : {}),
  };

  const reqResponseFormat = (input.request as Record<string, unknown>).response_format;
  let latestBridgeDiag: TavernBridgeDiagnostics | undefined;
  const wrapBridgeFetch =
    ctx.isHttpFull && ctx.bridgeProtocol && lanes.length > 0
      ? createTavernBridgeFetchWrapper(ctx, lanes, reqResponseFormat, (diag) => {
          latestBridgeDiag = diag;
        })
      : undefined;
  const bridgeFetch = wrapBridgeFetch
    ? wrapBridgeFetch(input.upstreamFetch ?? globalThis.fetch)
    : undefined;

  if (ctx.isHttpFull) {
    pushSafeDiagnostic(diagnostics, knownSecrets, {
      ...diagBase(ctx),
      level: 'info',
      stage: 'l1_compile',
      l1ActivePromptCount,
      replacedSlots,
      relaxedAuditDimensions,
      message: `L1 compiled (preset=${preset?.id ?? 'none'}, prompts=${l1ActivePromptCount}, conditional=${conditionalInjectedIds.length}, strippedRp=${strippedRpCount}, lanes=${lanes.length}).`,
      ...(clippedParams.length ? { strippedParams: clippedParams.map((c) => c.param) } : {}),
    });
  }

  return {
    compiledRequest,
    messagesRewritten: Boolean(breakOnlySystemPrefix || compiledMessages),
    adaptedParams,
    lanes,
    regexScripts,
    l1ActivePromptCount,
    conditionalInjectedIds,
    replacedSlots,
    relaxedAuditDimensions,
    clippedParams,
    ...(staticPersonaOverlay ? { staticPersonaOverlay } : {}),
    bridgeFetch,
    wrapBridgeFetch,
    getBridgeDiagnostics: () => latestBridgeDiag,
  };
}

const NON_DOWNGRADABLE_BRIDGE_CODES = new Set([
  'showcase-blocked',
  'track-denied',
  'secret-leak-blocked',
  'aborted',
  'upstream-http-error',
  'upstream-network-error',
]);

export function isDowngradableBridgeFault(
  err: unknown,
  laneCount: number,
): err is TavernBridgeError {
  return (
    err instanceof TavernBridgeError &&
    laneCount > 0 &&
    !NON_DOWNGRADABLE_BRIDGE_CODES.has(err.code)
  );
}

export async function prepareL1DowngradeAfterBridgeFault(
  ctx: TavernAttemptPrepContext,
  err: TavernBridgeError,
  isEscalation: boolean,
): Promise<PreparedAttempt> {
  if (err.laneId) {
    const manager =
      ctx.deps.sandboxManager !== undefined
        ? ctx.deps.sandboxManager
        : await import('../../../ipc/tavernCompatIpc')
            .then((m) => m.getActiveTavernCompatRuntime()?.sandboxManager ?? null)
            .catch(() => null);
    manager?.tripLaneCircuit(ctx.projectId, err.laneId, `bridge-downgrade:${err.code}`);
  }
  pushSafeDiagnostic(ctx.diagnostics, ctx.knownSecrets, {
    ...diagBase(ctx),
    level: 'warn',
    stage: 'l3_sandbox',
    escalated: isEscalation,
    message: `Sandbox bridge error (${err.code}); tripping faulty lane and downgrading to L1-only direct rerun.`,
  });
  return prepareTavernAttempt(ctx, isEscalation, { disableL3Lanes: true });
}

export async function applyAiOutputPostProcessing(
  ctx: TavernAttemptPrepContext,
  prep: PreparedAttempt,
  rawText: string,
): Promise<string> {
  let text = rawText;
  for (const lane of prep.lanes) {
    if (lane.formatMessage) text = await lane.formatMessage(text, 'beforeRegex');
  }
  if (prep.regexScripts.length > 0 && text) {
    const rxRes = applyRegexScripts(text, prep.regexScripts, {
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      isPrompt: false,
      isMarkdown: false,
      includePureCleanMarkdownOnly: true,
      extractHtmlCardsToSideNotes: true,
    });
    text = rxRes.text;
    if (rxRes.extractedHtmlCards?.length) {
      pushSafeDiagnostic(ctx.diagnostics, ctx.knownSecrets, {
        ...diagBase(ctx),
        level: 'info',
        stage: 'l1_compile',
        message: `Extracted ${rxRes.extractedHtmlCards.length} HTML card(s) to side-notes.`,
      });
    }
  }
  for (const lane of prep.lanes) {
    if (lane.formatMessage) text = await lane.formatMessage(text, 'afterRegex');
  }
  return text;
}
