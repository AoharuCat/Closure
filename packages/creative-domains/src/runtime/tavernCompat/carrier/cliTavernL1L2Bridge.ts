import {
  doesEffectiveRatingTrackAllowAdult,
  resolveEnhancedGenerationForTrack,
  resolveTavernSamplingOverridePolicy,
  toEnhancedPolicyTrack,
  type CliGenerationMessage,
  type CliTurnCompletion,
  type CliTurnInput,
  type EnhancedPolicyTrack,
  type TavernProjectBinding,
  type TavernRegexScript,
  type TavernRoleArchetype,
  type TavernRoleRoutingMatrix,
  type TavernSceneKey,
} from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  compilePresetHeuristicBaselineMatrix,
  computeMatrixCacheKey,
  projectMatrixForSovereigntyAndOverrides,
} from '../compiler';
import {
  TAVERN_REGEX_PLACEMENT,
  applyRegexScripts,
  collectPresetRuntimeParamKeys,
  compileTavernPrompt,
  createMacroScope,
  evaluateMacros,
  type ChatHistoryMessageInput,
  type CompiledPromptMessage,
} from '../l1';
import {
  getDefaultTavernAssetStore,
  readEffectiveTavernBindingForTrack,
  type TavernAssetStore,
} from '../store';
import {
  DEFAULT_CLOSURE_PROMPT_VERSION,
  collectRegexScripts,
  msgText,
  readWritingRulesDigest,
  safeTry,
  sanitizeCompiledMessagesForAgy,
} from './carrierHelpers';
import {
  appendSystemBlock,
  buildCliChatHistory,
  isCliTavernBypassed,
  notifyStreamReplacedRetryEvent,
} from './refusalRetryHelpers';
import { pickCliTavernPrepHints } from '@closure/pi-runtime-host/runtime/piDurable/oneShotRoutingContext';
import {
  executeManagedCliTurnWithTavern as executeManagedCliTurnWithTavernCore,
  prepareCliTavernBreakOnlyRescueTurn,
  reprepareCliTurnLeaseForBreakOnlyRescue,
  runCliTurnWithTavernBreakOnlyRescue,
  type CliPreparedRescueLease,
  type CliRescueTurnCallbacks,
  type PreparedCliBreakOnlyRescueTurn,
} from './cliTavernBreakOnlyRescue';
export {
  prepareCliTavernBreakOnlyRescueTurn,
  reprepareCliTurnLeaseForBreakOnlyRescue,
  runCliTurnWithTavernBreakOnlyRescue,
  type CliPreparedRescueLease,
  type CliRescueTurnCallbacks,
  type PreparedCliBreakOnlyRescueTurn,
};

export interface PrepareCliTavernTurnOptions {
  readonly assetStore?: TavernAssetStore;
  readonly role?: TavernRoleArchetype;
  readonly scene?: TavernSceneKey;
  readonly targetChapterId?: string;
  readonly isRefusalEscalation?: boolean;
  readonly refusalSameModelRetries?: number;
  readonly refusalRetryBudget?: import('./carrierTypes').RefusalRetryBudget;
  readonly safetyRefusalFallback?: boolean;
  readonly onStreamReplacedNotice?: (
    notice: import('./carrierTypes').TavernStreamReplacedNotice,
  ) => void;
  readonly resolveRatingTrack?: typeof resolveProjectEffectiveRatingTrack;
  readonly readGlobalBinding?: () => TavernProjectBinding;
  readonly readProjectBindingIfExists?: (projectPath: string) => TavernProjectBinding | null;
}

export interface PreparedCliTavernTurn {
  readonly binding: TavernProjectBinding;
  readonly activePresetId: string | null;
  /** Static compiled persona/system instructions (AGY ephemeral agent `.md`, or Claude/Codex system prompt). */
  readonly ephemeralAgentSystemOverlay?: string;
  /** Dynamic / post-history Tavern directives to append to `system`. */
  readonly systemPromptSuffix?: string;
  /** Updated history messages when L2 `USER_INPUT` regexes transformed at least one user message. */
  readonly transformedMessages?: readonly CliGenerationMessage[];
  /** Latest transformed user prompt text when L2 `USER_INPUT` regexes changed the last user turn. */
  readonly transformedPrompt?: string;
  /** Applies L2 `AI_OUTPUT` regexes (including pure-clean `markdownOnly` & HTML card stripping) to prose. */
  readonly applyOutputRegex: (text: string) => string;
  /** Preset runtime sampling/thinking keys intentionally skipped on ACP/CLI turns. */
  readonly samplingSkippedKeys?: readonly string[];
  /** Human-readable diagnostic explaining why preset sampling/thinking overrides were skipped. */
  readonly samplingSkippedReason?: string;
}

export type CliTavernTurnInput = CliTurnInput & {
  readonly ephemeralAgentSystemOverlay?: string;
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack?: import('@closure/shared-contracts').EffectiveRatingTrack;
  readonly roleId?: string;
  readonly operationSource?: string;
  readonly sceneContext?: Partial<import('../compiler').SceneGateContext>;
  readonly tavernBypass?: boolean;
  readonly refusalSameModelRetries?: number;
  readonly refusalRetryBudget?: import('./carrierTypes').RefusalRetryBudget;
};

type CliTurnInputWithOverlay = CliTavernTurnInput;

const appendSystem = appendSystemBlock;

function applyUserInputRegexToMessages(
  messages: readonly CliGenerationMessage[],
  regexScripts: readonly TavernRegexScript[],
  macroVarOverrides?: Readonly<Record<string, string>>,
): {
  readonly transformedMessages?: readonly CliGenerationMessage[];
  readonly transformedPrompt?: string;
} {
  if (regexScripts.length === 0 || messages.length === 0) return {};
  const macroScope = createMacroScope(macroVarOverrides);
  const runRx = (text: string, depth: number): string => {
    if (!text) return text;
    const base = { placement: TAVERN_REGEX_PLACEMENT.USER_INPUT, depth, macroScope } as const;
    const s1 =
      safeTry(() => applyRegexScripts(text, regexScripts, { ...base, isPrompt: false }).text) ??
      text;
    return (
      safeTry(() => applyRegexScripts(s1, regexScripts, { ...base, isPrompt: true }).text) ?? s1
    );
  };

  const mapTextParts = <T extends { readonly type: string; readonly text?: string }>(
    parts: readonly T[],
    depth: number,
  ): { readonly next: T[]; readonly changed: boolean } => {
    let changed = false;
    const next = parts.map((part) => {
      if (part.type !== 'text' || typeof part.text !== 'string') return part;
      const replaced = runRx(part.text, depth);
      if (replaced === part.text) return part;
      changed = true;
      return { ...part, text: replaced };
    });
    return { next, changed };
  };

  const lastUserIndex = messages.map((m) => m.role).lastIndexOf('user');
  let anyChanged = false;
  let lastUserChanged = false;
  const nextMessages = messages.map((msg, idx): CliGenerationMessage => {
    if (msg.role !== 'user') return msg;
    const depth = messages.length - 1 - idx;
    let msgChanged = false;
    let nextContent = msg.content;
    if (typeof msg.content === 'string') {
      const replaced = runRx(msg.content, depth);
      if (replaced !== msg.content) {
        nextContent = replaced;
        msgChanged = true;
      }
    } else if (Array.isArray(msg.content)) {
      const res = mapTextParts(msg.content, depth);
      if (res.changed) {
        nextContent = res.next;
        msgChanged = true;
      }
    }
    const partsRes = Array.isArray(msg.parts) ? mapTextParts(msg.parts, depth) : null;
    if (partsRes?.changed) msgChanged = true;
    if (!msgChanged) return msg;
    anyChanged = true;
    if (idx === lastUserIndex) lastUserChanged = true;
    const nextParts = partsRes?.changed ? partsRes.next : msg.parts;
    return {
      ...msg,
      content: nextContent,
      ...(nextParts !== undefined ? { parts: nextParts } : {}),
    } as CliGenerationMessage;
  });

  if (!anyChanged) return {};
  const lastUserMsg = lastUserIndex >= 0 ? nextMessages[lastUserIndex] : undefined;
  return {
    transformedMessages: nextMessages,
    ...(lastUserChanged && lastUserMsg ? { transformedPrompt: msgText(lastUserMsg.content) } : {}),
  };
}

/**
 * Compiles project-scoped Tavern L1 prompts + L2 regexes for ALL CLI/ACP protocols
 * (`antigravity-cli`, `claude-code-cli`, `codex-cli`) using existing SSoT Tavern modules.
 * Strictly Fail-Closed on `00000` sandbox, `EffectiveRatingTrack`, and structured JSON turns.
 */
export function prepareCliTavernTurn(
  input: CliTavernTurnInput,
  options?: PrepareCliTavernTurnOptions,
): PreparedCliTavernTurn | null {
  const projectPath = input.projectPath?.trim();
  if (!projectPath || input.generation?.outputSchema !== undefined) return null;
  if (isShowcaseSandboxTarget({ projectPath, projectDir: projectPath })) return null;

  const targetChapterId = options?.targetChapterId ?? input.targetChapterId;
  const scene: TavernSceneKey =
    options?.scene ?? (input.mode === 'text-only' ? 'chapter_draft' : 'leader_chat');
  let binding: TavernProjectBinding;
  let activePresetId: string | null = null;
  try {
    const trackDecision = (options?.resolveRatingTrack ?? resolveProjectEffectiveRatingTrack)(
      projectPath,
      targetChapterId ? { targetChapterId } : undefined,
    );
    const allowAdult =
      trackDecision.allowAdult && doesEffectiveRatingTrackAllowAdult(trackDecision.track);
    const policyTrack: EnhancedPolicyTrack = allowAdult ? 'r18' : 'all_ages';
    if (toEnhancedPolicyTrack(trackDecision.track) !== policyTrack) return null;
    const resolution = readEffectiveTavernBindingForTrack({
      projectPath,
      policyTrack,
      scene,
      targetModel: { keyId: input.keyId, modelId: input.modelId },
      ...(options?.readGlobalBinding ? { readGlobalBinding: options.readGlobalBinding } : {}),
      ...(options?.readProjectBindingIfExists
        ? { readProjectBindingIfExists: options.readProjectBindingIfExists }
        : {}),
    });
    if (!resolution.enabled || resolution.sceneDisabled) return null;
    binding = resolution.effectiveBinding;
    activePresetId = resolution.activePresetId;
  } catch {
    return null;
  }

  const assetStore = safeTry(() => options?.assetStore ?? getDefaultTavernAssetStore());
  const storeUnlocked = Boolean(assetStore && safeTry(() => assetStore.isModuleUnlocked()));
  const preset =
    storeUnlocked && assetStore && activePresetId
      ? safeTry(() => assetStore.getPreset(activePresetId!))
      : null;
  const hasInlineCustom = Boolean(
    binding.inlineCustomPrompt?.enabled && binding.inlineCustomPrompt.content.trim().length > 0,
  );
  if (!preset && !hasInlineCustom) return null;

  const regexScripts: readonly TavernRegexScript[] =
    storeUnlocked && assetStore
      ? (safeTry(() => collectRegexScripts(assetStore, binding, preset)) ?? [])
      : [];

  let tavernMessages: CompiledPromptMessage[] = [];
  if (preset) {
    const role: TavernRoleArchetype =
      options?.role ?? (input.mode === 'text-only' ? 'prose_writer' : 'leader');
    let matrix: TavernRoleRoutingMatrix | null = null;
    if (binding.routingMode === 'native_per_role' && assetStore) {
      const rules = readWritingRulesDigest(projectPath);
      const cacheKey = computeMatrixCacheKey({
        presetSha256: preset.sha256,
        writingRulesSha256: rules.sha256,
        closurePromptVersion: DEFAULT_CLOSURE_PROMPT_VERSION,
        rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
      });
      matrix =
        safeTry(
          () =>
            assetStore.getRoutingMatrix(cacheKey) ??
            assetStore.findLatestRoutingMatrixForPreset(preset.id),
        ) ?? null;
      if (!matrix || matrix.presetSha256 !== preset.sha256) {
        matrix = compilePresetHeuristicBaselineMatrix({
          preset,
          writingRulesSha256: rules.sha256,
          closurePromptVersion: DEFAULT_CLOSURE_PROMPT_VERSION,
        });
      }
      matrix = projectMatrixForSovereigntyAndOverrides({
        preset,
        matrix,
        binding,
        routingMode: binding.routingMode,
      }).matrix;
    }

    const compiled = safeTry(() =>
      compileTavernPrompt(preset, {
        markers: { chatHistory: buildCliChatHistory(input.messages ?? []) },
        ...(matrix && binding.routingMode === 'native_per_role'
          ? {
              roleRouting: {
                role,
                cells: matrix.cells,
                userOverrides: binding.matrixUserOverrides,
                activeConditionTags: options?.isRefusalEscalation ? ['refusal_escalation'] : [],
              },
            }
          : {}),
        promptEnabledOverrides: binding.promptEnabledOverrides,
        promptContentOverrides: binding.promptContentOverrides,
        autoStripRpInNovel: binding.autoStripRpInNovel,
        macroVarOverrides: binding.macroVarOverrides,
        inlineCustomPrompt: binding.inlineCustomPrompt,
        regexScripts,
        applyPromptRegex: true,
        postProcessing: 'none',
      }),
    );
    if (compiled) {
      tavernMessages = compiled.messages.filter(
        (m) => !m.sourceIds.every((id) => id.startsWith('chatHistory:')),
      );
    }
  } else if (hasInlineCustom && binding.inlineCustomPrompt) {
    const scope = createMacroScope(binding.macroVarOverrides);
    const evalRes = safeTry(() => evaluateMacros(binding.inlineCustomPrompt!.content, {}, scope));
    const text = (evalRes?.text ?? binding.inlineCustomPrompt.content).trim();
    if (text) {
      tavernMessages = [
        {
          role: binding.inlineCustomPrompt.role ?? 'system',
          content: text,
          sourceIds: ['inline_custom_prompt'],
          cacheZone: 'static_prefix',
        },
      ];
    }
  }

  if (input.protocol === 'antigravity-cli' && tavernMessages.length > 0) {
    tavernMessages = sanitizeCompiledMessagesForAgy(
      tavernMessages,
      binding.agySanitizeJailbreakMarkers !== false,
    ).messages;
  }

  const staticParts = tavernMessages
    .filter((m) => m.cacheZone === 'static_prefix' && m.content.trim())
    .map((m) => m.content.trim());
  const dynamicParts = tavernMessages
    .filter((m) => m.cacheZone !== 'static_prefix' && m.content.trim())
    .map((m) => m.content.trim());
  const ephemeralAgentSystemOverlay = staticParts.length > 0 ? staticParts.join('\n\n') : undefined;
  const systemPromptSuffix = dynamicParts.length > 0 ? dynamicParts.join('\n\n') : undefined;
  const { transformedMessages, transformedPrompt } = applyUserInputRegexToMessages(
    input.messages ?? [],
    regexScripts,
    binding.macroVarOverrides,
  );
  const applyOutputRegex = (text: string): string =>
    !text || regexScripts.length === 0
      ? text
      : (safeTry(
          () =>
            applyRegexScripts(text, regexScripts, {
              placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
              isPrompt: false,
              isMarkdown: false,
              includePureCleanMarkdownOnly: true,
              extractHtmlCardsToSideNotes: true,
              macroScope: createMacroScope(binding.macroVarOverrides),
            }).text,
        ) ?? text);

  const skippedKeys = preset ? collectPresetRuntimeParamKeys(preset.sampling) : [];
  const samplingPolicy = resolveTavernSamplingOverridePolicy(binding.samplingOverridePolicy);
  const samplingSkippedReason =
    skippedKeys.length > 0
      ? samplingPolicy === 'closure_wins'
        ? 'samplingOverridePolicy=closure_wins preserved Closure native model/thinking settings.'
        : 'ACP/CLI protocol manages model sampling and thinking tier natively; preset overrides skipped.'
      : undefined;

  return {
    binding,
    activePresetId: preset?.id ?? null,
    ...(ephemeralAgentSystemOverlay ? { ephemeralAgentSystemOverlay } : {}),
    ...(systemPromptSuffix ? { systemPromptSuffix } : {}),
    ...(transformedMessages ? { transformedMessages } : {}),
    ...(transformedPrompt !== undefined ? { transformedPrompt } : {}),
    ...(skippedKeys.length > 0 ? { samplingSkippedKeys: skippedKeys } : {}),
    ...(samplingSkippedReason ? { samplingSkippedReason } : {}),
    applyOutputRegex,
  };
}

/** Attaches compiled Tavern L1 overlay + L2 `USER_INPUT` transforms onto a `CliTurnInput`. */
export function applyCliTavernToTurnInput(
  input: CliTavernTurnInput,
  options?: PrepareCliTavernTurnOptions,
): { readonly runInput: CliTurnInput; readonly prepared: PreparedCliTavernTurn | null } {
  if (input.tavernBypass === true) return { runInput: input, prepared: null };
  const prepared = safeTry(() => prepareCliTavernTurn(input, options));
  if (!prepared) return { runInput: input, prepared: null };
  const msgs = prepared.transformedMessages ? { messages: prepared.transformedMessages } : {};
  if (input.protocol === 'antigravity-cli') {
    const existing = (input as CliTurnInputWithOverlay).ephemeralAgentSystemOverlay;
    const overlay = existing?.trim() ? existing : prepared.ephemeralAgentSystemOverlay;
    const runInput: CliTurnInputWithOverlay = {
      ...input,
      ...msgs,
      system: appendSystem(input.system, prepared.systemPromptSuffix),
      ...(overlay ? { ephemeralAgentSystemOverlay: overlay } : {}),
    };
    return { runInput, prepared };
  }
  const combined = [prepared.ephemeralAgentSystemOverlay, prepared.systemPromptSuffix]
    .filter((s): s is string => Boolean(s?.trim()))
    .join('\n\n');
  return {
    runInput: { ...input, ...msgs, system: appendSystem(input.system, combined) },
    prepared,
  };
}

/** Applies Tavern L2 `AI_OUTPUT` regexes to pure-prose CLI completions (no tools, no JSON schema). */
export function applyCliTavernToCompletion(
  completion: CliTurnCompletion,
  prepared: PreparedCliTavernTurn | null,
  guard: { readonly hadToolCalls: boolean; readonly hasOutputSchema: boolean },
): CliTurnCompletion {
  if (!prepared || guard.hadToolCalls || guard.hasOutputSchema || !completion.text)
    return completion;
  const nextText = prepared.applyOutputRegex(completion.text);
  return nextText === completion.text ? completion : { ...completion, text: nextText };
}

/** Merges one-shot routing hints, compiles Tavern L1/L2, and runs managed CLI turn with refusal ladder. */
export function executeManagedCliTurnWithTavern(
  params: Omit<
    Parameters<typeof executeManagedCliTurnWithTavernCore>[0],
    'applyTavern' | 'applyTavernEscalation'
  > & {
    readonly prepContext?: Parameters<typeof pickCliTavernPrepHints>[0];
  },
): Promise<CliTurnCompletion> {
  const { prepContext, baseInput, options, ...rest } = params;
  const mergedInput = { ...baseInput, ...pickCliTavernPrepHints(prepContext) };
  const bypassed = isCliTavernBypassed(mergedInput);
  const projectPath = mergedInput.projectPath?.trim();
  const targetChapterId = options?.targetChapterId ?? mergedInput.targetChapterId;
  const resolvedTrack =
    mergedInput.effectiveRatingTrack ??
    (projectPath && !bypassed
      ? safeTry(() =>
          (options?.resolveRatingTrack ?? resolveProjectEffectiveRatingTrack)(
            projectPath,
            targetChapterId ? { targetChapterId } : undefined,
          ),
        )?.track
      : undefined) ??
    'all_ages';
  const modelCfg = bypassed ? null : safeTry(() => readModelConfigFromDisk());
  const enhanced = modelCfg?.enhancedGeneration
    ? resolveEnhancedGenerationForTrack(modelCfg.enhancedGeneration, resolvedTrack)
    : undefined;
  const explicitNotice = options?.onStreamReplacedNotice;
  const effectiveOptions: PrepareCliTavernTurnOptions = {
    ...(enhanced
      ? {
          refusalSameModelRetries: enhanced.refusalSameModelRetries,
          safetyRefusalFallback: enhanced.safetyRefusalFallback,
        }
      : {}),
    ...options,
    ...(bypassed ? { safetyRefusalFallback: false } : {}),
    onStreamReplacedNotice: (notice) => {
      explicitNotice?.(notice);
      notifyStreamReplacedRetryEvent(notice, mergedInput.protocol);
    },
  };
  return executeManagedCliTurnWithTavernCore({
    ...rest,
    baseInput: mergedInput,
    options: effectiveOptions,
    applyTavern: applyCliTavernToTurnInput,
    applyTavernEscalation: (inp) =>
      applyCliTavernToTurnInput(inp, { ...effectiveOptions, isRefusalEscalation: true }),
  });
}
