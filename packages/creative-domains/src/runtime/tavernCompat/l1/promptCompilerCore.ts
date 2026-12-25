import type { TavernPresetAsset, TavernPresetPromptEntry } from '@closure/shared-contracts';
import { stripPureRpSegmentsLocally } from '../compiler/promptNovelizerSegments';
import { createMacroScope, evaluateMacros, type MacroDiagnostic } from './macroEngine';
import { VARIABLE_MUTATING_MACRO_RE } from './macroExtensions';
import { type CompiledSequenceSlot, finalizeCompiledPrompt } from './promptCompilerFinalize';
import type {
  CompiledEntryTrace,
  PromptCompileOptions,
  PromptCompileResult,
  ResolvedPromptOrderItem,
} from './promptManager';
import {
  BUILTIN_ST_MARKERS,
  expandBuiltInMarker,
  type InChatInjectionItem,
  type MarkerRuntime,
} from './promptMarkerExpander';
import type { CompiledPromptMessage } from './promptPostProcessor';
import {
  buildRoleDecisionMap,
  extractBreakOnlyRescueBlockContent,
  resolveLiveRoleDecisionForEntry,
} from './promptRoleFilter';
import {
  buildDerivedMacroContext,
  resolveEntryRawContentWithOverrides,
  shouldPromptTrigger,
  type TavernGenerationType,
} from './promptStHelpers';
import type { RegexDiagnostic } from './regexEngine';
import { parsePureXmlShellTag } from './xmlShellPruner';

/** Core 1:1 SillyTavern prompt compiler implementation (invoked by `compileTavernPrompt`). */
export function executeTavernPromptCompile(
  preset: TavernPresetAsset,
  resolved: { characterId: number | null; items: ResolvedPromptOrderItem[] },
  options: PromptCompileOptions,
  resolveOutlets: (
    messages: readonly CompiledPromptMessage[],
    outlets?: Readonly<Record<string, string | readonly string[]>>,
  ) => CompiledPromptMessage[],
): PromptCompileResult {
  const markers = options.markers ?? {};
  const generationType: TavernGenerationType = options.generationType ?? 'normal';
  const derivedMacroCtx = buildDerivedMacroContext(
    markers,
    options.macroContext,
    preset,
    generationType,
  );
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
  const shouldPruneXml = !isBreakOnlyRescue && options.pruneEmptyXmlShells !== false;
  let strippedRpCount = 0;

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
  const skippedTriggerPromptIds: string[] = [];
  const conditionalInjectedIds: string[] = [];
  const replacedSlotsSet = new Set<string>();
  const seenBuiltinMarkers = new Set<string>();
  const inChatInjections: InChatInjectionItem[] = [];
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
    namesBehavior: options.namesBehavior,
    isGroupChat: options.isGroupChat,
  };

  const sequence: CompiledSequenceSlot[] = [];
  const entryTraces: CompiledEntryTrace[] = [];
  const addTrace = (
    entry: TavernPresetPromptEntry,
    status: CompiledEntryTrace['status'],
    previewText: string,
  ): number => {
    const idx = entryTraces.length;
    if (options.collectEntryTrace) {
      entryTraces.push({
        identifier: entry.identifier,
        name: entry.name ?? '',
        role: entry.role ?? 'system',
        isMarker: Boolean(entry.marker) || BUILTIN_ST_MARKERS.has(entry.identifier),
        status,
        previewText,
        injectionPosition: entry.injection_position === 1 ? 1 : 0,
        ...(entry.injection_depth !== undefined ? { injectionDepth: entry.injection_depth } : {}),
      });
    }
    return idx;
  };

  const pushSlot = (
    kind: CompiledSequenceSlot['kind'],
    entry: TavernPresetPromptEntry,
    traceIdx: number,
    messages: CompiledPromptMessage[] = [],
    xmlTag: ReturnType<typeof parsePureXmlShellTag> = null,
  ) => sequence.push({ kind, identifier: entry.identifier, entry, messages, xmlTag, traceIdx });

  for (const { entry, enabled, orderIndex } of resolved.items) {
    const effectiveEnabled =
      promptOverrides && Object.prototype.hasOwnProperty.call(promptOverrides, entry.identifier)
        ? Boolean(promptOverrides[entry.identifier])
        : enabled;

    if (!effectiveEnabled) {
      pushSlot(
        entry.identifier === 'main' ? 'anchor' : 'inactive',
        entry,
        addTrace(entry, 'disabled', ''),
      );
      continue;
    }

    if (!isBreakOnlyRescue && !shouldPromptTrigger(entry, generationType)) {
      skippedPromptIds.push(entry.identifier);
      skippedTriggerPromptIds.push(entry.identifier);
      pushSlot('inactive', entry, addTrace(entry, 'skipped_trigger', ''));
      continue;
    }

    if (Boolean(entry.marker) || BUILTIN_ST_MARKERS.has(entry.identifier)) {
      if (BUILTIN_ST_MARKERS.has(entry.identifier)) {
        if (seenBuiltinMarkers.has(entry.identifier)) continue;
        seenBuiltinMarkers.add(entry.identifier);
      }
      if (entry.identifier === 'chatHistory') {
        enabledPromptIds.push(entry.identifier);
        pushSlot('chat_history', entry, addTrace(entry, 'empty_marker', ''));
        continue;
      }
      const expanded = expandBuiltInMarker(entry.identifier, rt, entry);
      const preview = expanded.messages.map((m) => m.content).join('\n\n');
      const tIdx = addTrace(
        entry,
        expanded.messages.length > 0 ? 'active' : 'empty_marker',
        preview,
      );
      enabledPromptIds.push(entry.identifier);
      if (entry.injection_position === 1) {
        if (preview.trim()) {
          const depth = typeof entry.injection_depth === 'number' ? entry.injection_depth : 4;
          inChatInjections.push({
            identifier: entry.identifier,
            role: entry.role ?? 'system',
            content: preview.trim(),
            depth,
            order: typeof entry.injection_order === 'number' ? entry.injection_order : 100,
            originalOrderIndex: orderIndex,
            cacheZone: depth === 1 ? 'dynamic_depth1' : 'chat_history',
          });
        }
        pushSlot('inactive', entry, tIdx);
      } else {
        pushSlot('marker', entry, tIdx, expanded.messages);
      }
      continue;
    }

    const contentOverride =
      contentOverrides && Object.prototype.hasOwnProperty.call(contentOverrides, entry.identifier)
        ? contentOverrides[entry.identifier]
        : undefined;
    const resolvedContent = resolveEntryRawContentWithOverrides({
      entry,
      contentOverride,
      characterOverrides: isBreakOnlyRescue ? undefined : options.characterOverrides,
    });
    let rawContent = resolvedContent.rawContent;
    let promotedConditionalDepth1 = false;

    if (isBreakOnlyRescue) {
      const breakOnly = extractBreakOnlyRescueBlockContent(
        entry,
        rawContent,
        breakOnlyCellMap?.get(entry.identifier),
      );
      if (!breakOnly.allowed) {
        skippedPromptIds.push(entry.identifier);
        addTrace(entry, 'disabled', '');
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
          if (VARIABLE_MUTATING_MACRO_RE.test(rawContent)) {
            macroDiagnostics.push(
              ...evaluateMacros(rawContent, derivedMacroCtx, macroScope).diagnostics,
            );
          }
          skippedPromptIds.push(entry.identifier);
          addTrace(entry, 'disabled', '');
          continue;
        }
        if (decision.action === 'add_conditional') {
          const hit =
            activeConditionSet.has('*') ||
            decision.conditionTags.some((t) => activeConditionSet.has(t));
          if (!hit) {
            if (VARIABLE_MUTATING_MACRO_RE.test(rawContent)) {
              macroDiagnostics.push(
                ...evaluateMacros(rawContent, derivedMacroCtx, macroScope).diagnostics,
              );
            }
            skippedPromptIds.push(entry.identifier);
            addTrace(entry, 'disabled', '');
            continue;
          }
          conditionalInjectedIds.push(entry.identifier);
          promotedConditionalDepth1 = true;
        } else if (decision.action === 'replace' && contentOverride?.mode !== 'closure_first') {
          for (const slot of decision.replacesSlots) replacedSlotsSet.add(slot);
        }
      }
    }

    if (!resolvedContent.usedContentOverride && shouldAutoStripRp && rawContent.trim().length > 0) {
      const stripped = stripPureRpSegmentsLocally(rawContent);
      if (stripped.strippedRpLines.length > 0) {
        rawContent = stripped.content;
        strippedRpCount += stripped.strippedRpLines.length;
      }
    }

    let evalCtx = derivedMacroCtx;
    if (
      resolvedContent.originalForMacro !== undefined &&
      /\{\{\s*original\s*\}\}/i.test(rawContent)
    ) {
      const origRes = evaluateMacros(
        resolvedContent.originalForMacro,
        { ...derivedMacroCtx, original: '' },
        macroScope,
      );
      macroDiagnostics.push(...origRes.diagnostics);
      evalCtx = { ...derivedMacroCtx, original: origRes.text };
    }

    const macroRes = evaluateMacros(rawContent, evalCtx, macroScope);
    macroDiagnostics.push(...macroRes.diagnostics);
    const evaluated = macroRes.text.trim();
    if (!evaluated) {
      addTrace(entry, 'active', '');
      continue;
    }

    const tIdx = addTrace(entry, 'active', evaluated);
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
        ...(promotedConditionalDepth1 ? { promotedConditional: true } : {}),
      });
    } else {
      pushSlot(
        'prompt',
        entry,
        tIdx,
        [{ role, content: evaluated, sourceIds: [entry.identifier], cacheZone: 'static_prefix' }],
        parsePureXmlShellTag(evaluated),
      );
    }
  }

  let toolAdjacencyRelocations = 0;
  for (const slot of sequence) {
    if (slot.kind === 'chat_history') {
      const expanded = expandBuiltInMarker('chatHistory', rt, slot.entry);
      slot.messages = expanded.messages;
      toolAdjacencyRelocations += expanded.toolRelocations;
      if (options.collectEntryTrace && entryTraces[slot.traceIdx]) {
        entryTraces[slot.traceIdx]!.previewText = expanded.messages
          .map((m) => m.content)
          .join('\n\n');
        entryTraces[slot.traceIdx]!.status =
          expanded.messages.length > 0 ? 'active' : 'empty_marker';
      }
    }
  }

  return finalizeCompiledPrompt({
    preset,
    selectedOrderCharacterId: resolved.characterId,
    options,
    generationType,
    isBreakOnlyRescue,
    shouldPruneXml,
    historySeen: rt.historySeen,
    sequence,
    entryTraces,
    enabledPromptIds,
    skippedPromptIds,
    skippedTriggerPromptIds,
    conditionalInjectedIds,
    replacedSlotsSet,
    inChatInjections,
    derivedMacroCtx,
    macroScope,
    macroDiagnostics,
    regexDiagnostics,
    toolAdjacencyRelocations,
    strippedRpCount,
    resolveOutlets,
  });
}
