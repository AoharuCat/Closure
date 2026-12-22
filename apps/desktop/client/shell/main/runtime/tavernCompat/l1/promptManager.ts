import { randomBytes } from 'node:crypto';
import { resolveDeferredOutlets } from '@closure/desktop-agent';
import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptContentOverride,
  TavernPromptOrderGroup,
  TavernPromptPostProcessing,
  TavernRegexScript,
} from '@closure/shared-contracts';
import { stripPureRpSegmentsLocally } from '../compiler/promptNovelizerSegments';
import {
  createMacroScope,
  evaluateMacros,
  type MacroContext,
  type MacroDiagnostic,
} from './macroEngine';
import {
  BUILTIN_ST_MARKERS,
  buildDerivedMacroContext,
  expandBuiltInMarker,
  sortInjections,
  type ChatHistoryMessageInput,
  type InChatInjectionItem,
  type MarkerRuntime,
  type TavernMarkerContentMap,
} from './promptMarkerExpander';
import {
  applyPostProcessing,
  computeKvCacheHint,
  squashConsecutiveSystemMessages,
  type CompiledPromptMessage,
  type KvCacheSplitHint,
} from './promptPostProcessor';
import {
  buildRoleDecisionMap,
  extractBreakOnlyRescueBlockContent,
  resolveLiveRoleDecisionForEntry,
  type PromptCompileMode,
  type RoleRoutingFilterInput,
} from './promptRoleFilter';
import type { RegexDiagnostic } from './regexEngine';

export {
  BUILTIN_ST_MARKERS,
  type ChatHistoryMessageInput,
  type TavernMarkerContentMap,
} from './promptMarkerExpander';
export type {
  CompiledMessageRole,
  CompiledPromptMessage,
  KvCacheSplitHint,
  PromptCacheZone,
} from './promptPostProcessor';
export type { PromptCompileMode, RoleRoutingFilterInput } from './promptRoleFilter';

export interface PromptCompileOptions {
  preferredCharacterIds?: readonly number[];
  markers?: TavernMarkerContentMap;
  macroContext?: MacroContext;
  roleRouting?: RoleRoutingFilterInput;
  regexScripts?: readonly TavernRegexScript[];
  applyPromptRegex?: boolean;
  squashSystemMessages?: boolean;
  postProcessing?: TavernPromptPostProcessing;
  /** Optional pre-seeded deferred Outlet blocks expanded via `{{outlet::name}}` / `{{outlet:name}}`. */
  outlets?: Readonly<Record<string, string | readonly string[]>>;
  /** Project-local prompt enabled overrides keyed by prompt identifier (never mutates global preset). */
  promptEnabledOverrides?: Readonly<Record<string, boolean>>;
  /** Project-local novelized/manual prompt content overrides keyed by prompt identifier. */
  promptContentOverrides?: Readonly<Record<string, TavernPromptContentOverride>>;
  /** Auto-strip pure RP turn-taking lines locally during novel compilation (default true). */
  autoStripRpInNovel?: boolean;
  /** Marks active RP scene so pure RP directives are preserved when intentionally roleplaying. */
  isRoleplayScene?: boolean;
  /** Project-local macro variable overrides covering `setvar`/`getvar`/`xbgetvar`/`getglobalvar`. */
  macroVarOverrides?: Readonly<Record<string, string>>;
  /** Compilation mode: `'standard'` (default) or `'break_only_rescue'` (strips all prose/RP/widget/craft blocks). */
  compileMode?: PromptCompileMode;
  /** Optional project-local lightweight handwritten prompt spliced into L1 output. */
  inlineCustomPrompt?: {
    readonly enabled: boolean;
    readonly content: string;
    readonly role?: 'system' | 'user';
  };
}

const VARIABLE_MUTATING_MACRO_RE = /\{\{\s*(?:setvar|addvar|incvar|decvar|setglobalvar)\s*:/i;

export interface ResolvedPromptOrderItem {
  entry: TavernPresetPromptEntry;
  enabled: boolean;
  orderIndex: number;
}

export interface PromptCompileResult {
  messages: CompiledPromptMessage[];
  selectedOrderCharacterId: number | null;
  enabledPromptIds: string[];
  skippedPromptIds: string[];
  conditionalInjectedIds: string[];
  replacedSlots: string[];
  kvCacheHint: KvCacheSplitHint;
  macroDiagnostics: MacroDiagnostic[];
  regexDiagnostics: RegexDiagnostic[];
  toolAdjacencyRelocations: number;
  strippedRpCount: number;
}

/**
 * Resolve `prompt_order` following exact SillyTavern precedence:
 * `character_id: 100001` -> `100000` -> first valid non-empty order -> fallback to `prompts[]`.
 */
export function resolvePromptOrder(
  preset: Pick<TavernPresetAsset, 'prompts' | 'prompt_order'>,
  preferredCharacterIds: readonly number[] = [100001, 100000],
): { characterId: number | null; items: ResolvedPromptOrderItem[] } {
  const byId = new Map<string, TavernPresetPromptEntry>();
  for (const prompt of preset.prompts) byId.set(prompt.identifier, prompt);

  const groups = Array.isArray(preset.prompt_order) ? preset.prompt_order : [];
  let chosenGroup: TavernPromptOrderGroup | undefined;
  for (const prefId of preferredCharacterIds) {
    chosenGroup = groups.find((g) => g.character_id === prefId && g.order.length > 0);
    if (chosenGroup) break;
  }
  if (!chosenGroup) chosenGroup = groups.find((g) => g.order.length > 0);

  if (chosenGroup) {
    const items: ResolvedPromptOrderItem[] = [];
    for (let i = 0; i < chosenGroup.order.length; i++) {
      const orderItem = chosenGroup.order[i]!;
      const entry = byId.get(orderItem.identifier);
      if (entry) items.push({ entry, enabled: Boolean(orderItem.enabled), orderIndex: i });
    }
    return { characterId: chosenGroup.character_id, items };
  }

  return {
    characterId: null,
    items: preset.prompts.map((entry, idx) => ({
      entry,
      enabled: entry.enabled !== false,
      orderIndex: idx,
    })),
  };
}

/** 1:1 SillyTavern `PromptManager.js` + `openai.js` deterministic compiler. */
export function compileTavernPrompt(
  preset: TavernPresetAsset,
  options: PromptCompileOptions = {},
): PromptCompileResult {
  const markers = options.markers ?? {};
  const derivedMacroCtx = buildDerivedMacroContext(markers, options.macroContext);
  const macroScope = createMacroScope(
    undefined,
    options.macroVarOverrides ? { overrides: options.macroVarOverrides } : undefined,
  );
  const isBreakOnlyRescue = options.compileMode === 'break_only_rescue';
  const macroDiagnostics: MacroDiagnostic[] = [];
  const regexDiagnostics: RegexDiagnostic[] = [];
  const regexScripts = isBreakOnlyRescue
    ? []
    : (options.regexScripts ?? preset.embeddedRegexScripts ?? []);
  const applyPromptRegex =
    !isBreakOnlyRescue && options.applyPromptRegex !== false && regexScripts.length > 0;
  const promptOverrides = isBreakOnlyRescue ? undefined : options.promptEnabledOverrides;
  const contentOverrides = isBreakOnlyRescue ? undefined : options.promptContentOverrides;
  const shouldAutoStripRp =
    isBreakOnlyRescue || (options.autoStripRpInNovel !== false && !options.isRoleplayScene);
  let strippedRpCount = 0;

  const { characterId, items } = resolvePromptOrder(preset, options.preferredCharacterIds);
  const roleDecisionMap = isBreakOnlyRescue ? null : buildRoleDecisionMap(options.roleRouting);
  const breakOnlyCellMap =
    isBreakOnlyRescue && options.roleRouting
      ? new Map(
          options.roleRouting.cells
            .filter((cell) => cell.role === options.roleRouting!.role)
            .map((cell) => [cell.promptId, cell] as const),
        )
      : null;
  const activeConditionSet = new Set(
    isBreakOnlyRescue ? ['refusal_escalation'] : (options.roleRouting?.activeConditionTags ?? []),
  );

  const enabledPromptIds: string[] = [];
  const skippedPromptIds: string[] = [];
  const conditionalInjectedIds: string[] = [];
  const replacedSlotsSet = new Set<string>();
  const seenBuiltinMarkers = new Set<string>();
  const inChatInjections: InChatInjectionItem[] = [];
  const relativeSequence: Array<{
    kind: 'marker' | 'prompt';
    identifier: string;
    entry: TavernPresetPromptEntry;
    content?: string;
  }> = [];

  for (const { entry, enabled, orderIndex } of items) {
    const effectiveEnabled =
      promptOverrides && Object.prototype.hasOwnProperty.call(promptOverrides, entry.identifier)
        ? Boolean(promptOverrides[entry.identifier])
        : enabled;
    if (!effectiveEnabled) continue;
    if (Boolean(entry.marker) || BUILTIN_ST_MARKERS.has(entry.identifier)) {
      if (BUILTIN_ST_MARKERS.has(entry.identifier)) {
        if (seenBuiltinMarkers.has(entry.identifier)) continue;
        seenBuiltinMarkers.add(entry.identifier);
      }
      enabledPromptIds.push(entry.identifier);
      relativeSequence.push({ kind: 'marker', identifier: entry.identifier, entry });
      continue;
    }

    const contentOverride =
      contentOverrides && Object.prototype.hasOwnProperty.call(contentOverrides, entry.identifier)
        ? contentOverrides[entry.identifier]
        : undefined;
    let rawContent = contentOverride
      ? contentOverride.content
      : typeof entry.content === 'string'
        ? entry.content
        : '';
    let promotedConditionalDepth1 = false;
    if (isBreakOnlyRescue) {
      const breakOnly = extractBreakOnlyRescueBlockContent(
        entry,
        rawContent,
        breakOnlyCellMap?.get(entry.identifier),
      );
      if (!breakOnly.allowed) {
        skippedPromptIds.push(entry.identifier);
        continue;
      }
      rawContent = breakOnly.content;
      if (breakOnly.isConditionalRefusal) {
        conditionalInjectedIds.push(entry.identifier);
        promotedConditionalDepth1 = true;
      }
    } else {
      const decision = resolveLiveRoleDecisionForEntry(
        entry,
        roleDecisionMap?.get(entry.identifier),
        options.roleRouting,
        promptOverrides,
      );
      if (decision) {
        if (decision.action === 'skip') {
          // Preserve macro variable side-effects (`setvar`/`addvar`/`incvar`/`decvar`/`setglobalvar`)
          // even when a prompt's text output is skipped by role routing.
          if (VARIABLE_MUTATING_MACRO_RE.test(rawContent)) {
            const sideEffectRes = evaluateMacros(rawContent, derivedMacroCtx, macroScope);
            macroDiagnostics.push(...sideEffectRes.diagnostics);
          }
          skippedPromptIds.push(entry.identifier);
          continue;
        }
        if (decision.action === 'add_conditional') {
          const hit =
            activeConditionSet.has('*') ||
            decision.conditionTags.some((t) => activeConditionSet.has(t));
          if (!hit) {
            if (VARIABLE_MUTATING_MACRO_RE.test(rawContent)) {
              const sideEffectRes = evaluateMacros(rawContent, derivedMacroCtx, macroScope);
              macroDiagnostics.push(...sideEffectRes.diagnostics);
            }
            skippedPromptIds.push(entry.identifier);
            continue;
          }
          conditionalInjectedIds.push(entry.identifier);
          promotedConditionalDepth1 = true;
        } else if (decision.action === 'replace' && contentOverride?.mode !== 'closure_first') {
          for (const slot of decision.replacesSlots) replacedSlotsSet.add(slot);
        }
      }
    }

    if (!contentOverride && shouldAutoStripRp && rawContent.trim().length > 0) {
      const stripped = stripPureRpSegmentsLocally(rawContent);
      if (stripped.strippedRpLines.length > 0) {
        rawContent = stripped.content;
        strippedRpCount += stripped.strippedRpLines.length;
      }
    }

    const macroRes = evaluateMacros(rawContent, derivedMacroCtx, macroScope);
    macroDiagnostics.push(...macroRes.diagnostics);
    const evaluated = macroRes.text.trim();
    if (!evaluated) continue;

    enabledPromptIds.push(entry.identifier);
    const role = entry.role ?? 'system';
    if (entry.injection_position === 1 || promotedConditionalDepth1) {
      const depth = promotedConditionalDepth1
        ? 1
        : typeof entry.injection_depth === 'number'
          ? entry.injection_depth
          : 4;
      inChatInjections.push({
        identifier: entry.identifier,
        role,
        content: evaluated,
        depth,
        order: typeof entry.injection_order === 'number' ? entry.injection_order : 100,
        originalOrderIndex: orderIndex,
        cacheZone: depth === 1 ? 'dynamic_depth1' : 'chat_history',
      });
    } else {
      relativeSequence.push({
        kind: 'prompt',
        identifier: entry.identifier,
        entry,
        content: evaluated,
      });
    }
  }

  const rt: MarkerRuntime = {
    preset,
    markers,
    macroCtx: derivedMacroCtx,
    macroScope,
    macroDiagnostics,
    regexScripts,
    applyPromptRegex,
    regexDiagnostics,
    inChatInjections,
    historySeen: false,
  };

  const assembled: CompiledPromptMessage[] = [];
  if (
    !isBreakOnlyRescue &&
    options.inlineCustomPrompt?.enabled &&
    options.inlineCustomPrompt.content.trim().length > 0
  ) {
    const inlineEval = evaluateMacros(
      options.inlineCustomPrompt.content,
      derivedMacroCtx,
      macroScope,
    );
    macroDiagnostics.push(...inlineEval.diagnostics);
    const inlineText = inlineEval.text.trim();
    if (inlineText) {
      enabledPromptIds.push('inline_custom_prompt');
      assembled.push({
        role: options.inlineCustomPrompt.role ?? 'system',
        content: inlineText,
        sourceIds: ['inline_custom_prompt'],
        cacheZone: 'static_prefix',
      });
    }
  }
  let toolAdjacencyRelocations = 0;
  for (const item of relativeSequence) {
    if (item.kind === 'marker') {
      const expanded = expandBuiltInMarker(item.identifier, rt);
      assembled.push(...expanded.messages);
      toolAdjacencyRelocations += expanded.toolRelocations;
    } else {
      assembled.push({
        role: item.entry.role ?? 'system',
        content: item.content ?? '',
        sourceIds: [item.identifier],
        cacheZone: rt.historySeen ? 'post_history' : 'static_prefix',
      });
    }
  }

  if (!rt.historySeen && inChatInjections.length > 0) {
    const fallbackSorted = [...inChatInjections];
    sortInjections(fallbackSorted);
    for (const inj of fallbackSorted) {
      assembled.push({
        role: inj.role,
        content: inj.content,
        sourceIds: [inj.identifier],
        cacheZone: inj.cacheZone,
      });
    }
  }

  const hasExternalOutlets = Boolean(options.outlets && Object.keys(options.outlets).length > 0);
  const resolvedAssembled =
    hasExternalOutlets || assembled.some((m) => m.content.includes('outlet'))
      ? resolveCompiledMessageOutlets(assembled, options.outlets)
      : assembled;

  const shouldSquash = isBreakOnlyRescue
    ? false
    : (options.squashSystemMessages ?? Boolean(preset.sampling.squash_system_messages));
  const afterSquash = shouldSquash
    ? squashConsecutiveSystemMessages(resolvedAssembled)
    : resolvedAssembled;
  const finalMessages = applyPostProcessing(
    afterSquash,
    isBreakOnlyRescue
      ? 'none'
      : (options.postProcessing ?? preset.sampling.custom_prompt_post_processing),
    isBreakOnlyRescue ? '' : preset.sampling.new_chat_prompt,
  );

  return {
    messages: finalMessages,
    selectedOrderCharacterId: characterId,
    enabledPromptIds,
    skippedPromptIds,
    conditionalInjectedIds,
    replacedSlots: Array.from(replacedSlotsSet),
    kvCacheHint: computeKvCacheHint(finalMessages),
    macroDiagnostics,
    regexDiagnostics,
    toolAdjacencyRelocations,
    strippedRpCount,
  };
}

function resolveCompiledMessageOutlets(
  messages: readonly CompiledPromptMessage[],
  outlets?: Readonly<Record<string, string | readonly string[]>>,
): CompiledPromptMessage[] {
  if (messages.length === 0) return [];
  let boundary = `\u0000__TAVERN_OUTLET_MSG_SEP_${randomBytes(10).toString('hex')}__\u0000`;
  while (messages.some((m) => m.content.includes(boundary))) {
    boundary = `\u0000__TAVERN_OUTLET_MSG_SEP_${randomBytes(10).toString('hex')}__\u0000`;
  }
  const joined = messages.map((m) => m.content).join(boundary);
  const resolved = resolveDeferredOutlets(joined, outlets ? { outlets } : undefined);
  const parts = resolved.split(boundary);
  const out: CompiledPromptMessage[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const content = (parts[i] ?? '').trim();
    if (!content) continue;
    out.push({ ...messages[i]!, content });
  }
  return out;
}
