import type { TavernPresetAsset, TavernPresetPromptEntry } from '@closure/shared-contracts';
import {
  evaluateMacros,
  type MacroContext,
  type MacroDiagnostic,
  type MacroScope,
} from './macroEngine';
import type {
  CompiledEntryTrace,
  PromptCompileOptions,
  PromptCompileResult,
} from './promptManager';
import type { InChatInjectionItem } from './promptMarkerExpander';
import {
  applyPostProcessing,
  computeKvCacheHint,
  squashConsecutiveSystemMessages,
  type CompiledPromptMessage,
  type ExtendedPromptPostProcessing,
} from './promptPostProcessor';
import {
  appendStControlPrompts,
  mergeSameSlotInChatInjections,
  sortInChatInjectionsSt,
  type TavernGenerationType,
} from './promptStHelpers';
import type { RegexDiagnostic } from './regexEngine';
import {
  type parsePureXmlShellTag,
  pruneEmptyXmlShellSequence,
  type XmlShellSequenceNode,
} from './xmlShellPruner';

export interface CompiledSequenceSlot {
  kind: 'marker' | 'chat_history' | 'prompt' | 'anchor' | 'inactive';
  identifier: string;
  entry: TavernPresetPromptEntry;
  messages: CompiledPromptMessage[];
  xmlTag: ReturnType<typeof parsePureXmlShellTag>;
  traceIdx: number;
}

export function finalizeCompiledPrompt(params: {
  preset: TavernPresetAsset;
  selectedOrderCharacterId: number | null;
  options: PromptCompileOptions;
  generationType: TavernGenerationType;
  isBreakOnlyRescue: boolean;
  shouldPruneXml: boolean;
  historySeen: boolean;
  sequence: CompiledSequenceSlot[];
  entryTraces: CompiledEntryTrace[];
  enabledPromptIds: string[];
  skippedPromptIds: string[];
  skippedTriggerPromptIds: string[];
  conditionalInjectedIds: string[];
  replacedSlotsSet: Set<string>;
  inChatInjections: InChatInjectionItem[];
  derivedMacroCtx: MacroContext;
  macroScope: MacroScope;
  macroDiagnostics: MacroDiagnostic[];
  regexDiagnostics: RegexDiagnostic[];
  toolAdjacencyRelocations: number;
  strippedRpCount: number;
  resolveOutlets: (
    messages: readonly CompiledPromptMessage[],
    outlets?: Readonly<Record<string, string | readonly string[]>>,
  ) => CompiledPromptMessage[];
}): PromptCompileResult {
  const {
    preset,
    selectedOrderCharacterId,
    options,
    generationType,
    isBreakOnlyRescue,
    shouldPruneXml,
    historySeen,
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
  } = params;

  const pruneResult = shouldPruneXml
    ? pruneEmptyXmlShellSequence(
        sequence.map(
          (slot): XmlShellSequenceNode => ({
            identifier: slot.identifier,
            hasOutput: slot.messages.length > 0,
            xmlTag: slot.kind === 'prompt' ? slot.xmlTag : null,
          }),
        ),
      )
    : { prunedIds: [] as string[], prunedIndices: new Set<number>() };

  if (pruneResult.prunedIndices.size > 0) {
    const prunedSet = new Set(pruneResult.prunedIds);
    for (let i = enabledPromptIds.length - 1; i >= 0; i--) {
      if (prunedSet.has(enabledPromptIds[i]!)) enabledPromptIds.splice(i, 1);
    }
    if (options.collectEntryTrace) {
      for (const idx of pruneResult.prunedIndices) {
        const slot = sequence[idx];
        if (slot && entryTraces[slot.traceIdx]) {
          entryTraces[slot.traceIdx]!.status = 'pruned_xml_shell';
          entryTraces[slot.traceIdx]!.previewText = '';
        }
      }
    }
  }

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

  let passedHistory = false;
  for (let i = 0; i < sequence.length; i++) {
    if (pruneResult.prunedIndices.has(i)) continue;
    const slot = sequence[i]!;
    if (slot.kind === 'chat_history') {
      passedHistory = true;
      assembled.push(...slot.messages);
    } else if (slot.messages.length > 0) {
      for (const msg of slot.messages) {
        assembled.push(passedHistory ? { ...msg, cacheZone: 'post_history' } : msg);
      }
    }
  }

  if (!historySeen && inChatInjections.length > 0) {
    const fallbackSorted = [...inChatInjections];
    sortInChatInjectionsSt(fallbackSorted);
    assembled.push(...mergeSameSlotInChatInjections(fallbackSorted));
  }

  if (!isBreakOnlyRescue) {
    appendStControlPrompts({
      messages: assembled,
      preset,
      generationType,
      isGroupChat: Boolean(options.isGroupChat),
      sendIfEmpty: options.sendIfEmpty,
      continueNudgePrompt: options.continueNudgePrompt,
      impersonationPrompt: options.impersonationPrompt,
      groupNudgePrompt: options.groupNudgePrompt,
      macroCtx: derivedMacroCtx,
      macroScope,
      macroDiagnostics,
    });
  }

  const hasExternalOutlets = Boolean(options.outlets && Object.keys(options.outlets).length > 0);
  const resolvedAssembled =
    hasExternalOutlets || assembled.some((m) => m.content.includes('outlet'))
      ? resolveOutlets(assembled, options.outlets)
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
      : (options.postProcessing ??
          (preset.sampling.custom_prompt_post_processing as
            | ExtendedPromptPostProcessing
            | undefined)),
    isBreakOnlyRescue ? '' : preset.sampling.new_chat_prompt,
  );

  return {
    messages: finalMessages,
    selectedOrderCharacterId,
    enabledPromptIds,
    skippedPromptIds,
    skippedTriggerPromptIds,
    prunedXmlShellIds: pruneResult.prunedIds,
    conditionalInjectedIds,
    replacedSlots: Array.from(replacedSlotsSet),
    kvCacheHint: computeKvCacheHint(finalMessages),
    macroDiagnostics,
    regexDiagnostics,
    unresolvedMacroVars: macroScope.getMissingVarKeys(),
    toolAdjacencyRelocations,
    strippedRpCount,
    ...(options.collectEntryTrace ? { entryTraces } : {}),
  };
}
