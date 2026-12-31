import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernRegexScript,
} from '@closure/shared-contracts';
import {
  evaluateMacros,
  type MacroContext,
  type MacroDiagnostic,
  type MacroScope,
} from './macroEngine';
import {
  adjustIndexForToolAdjacency,
  isToolBearingAssistant,
  type CompiledMessageRole,
  type CompiledPromptMessage,
  type PromptCacheZone,
} from './promptPostProcessor';
import {
  applyNamesBehaviorToMessage,
  mergeSameSlotInChatInjections,
  sortInChatInjectionsSt,
} from './promptStHelpers';
import { applyRegexScripts, TAVERN_REGEX_PLACEMENT, type RegexDiagnostic } from './regexEngine';

export interface ChatHistoryMessageInput {
  role: CompiledMessageRole;
  content: string;
  name?: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

export interface TavernMarkerContentMap {
  worldInfoBefore?: string;
  worldInfoAfter?: string;
  personaDescription?: string;
  charDescription?: string;
  charPersonality?: string;
  scenario?: string;
  dialogueExamples?: string | readonly ChatHistoryMessageInput[];
  chatHistory?: readonly ChatHistoryMessageInput[];
}

export const BUILTIN_ST_MARKERS: ReadonlySet<string> = new Set([
  'worldInfoBefore',
  'worldInfoAfter',
  'personaDescription',
  'charDescription',
  'charPersonality',
  'scenario',
  'dialogueExamples',
  'chatHistory',
]);

export interface InChatInjectionItem {
  identifier: string;
  role: 'system' | 'user' | 'assistant';
  content: string;
  depth: number;
  order: number;
  originalOrderIndex: number;
  cacheZone: PromptCacheZone;
  promotedConditional?: boolean;
}

export interface MarkerRuntime {
  preset: TavernPresetAsset;
  markers: TavernMarkerContentMap;
  macroCtx: MacroContext;
  macroScope: MacroScope;
  macroDiagnostics: MacroDiagnostic[];
  regexScripts: readonly TavernRegexScript[];
  applyPromptRegex: boolean;
  regexDiagnostics: RegexDiagnostic[];
  inChatInjections: readonly InChatInjectionItem[];
  historySeen: boolean;
  namesBehavior?: number;
  isGroupChat?: boolean;
}

function formatWithTemplate(
  template: string | undefined,
  placeholder: string,
  value: string,
): string {
  if (!value.trim()) return '';
  return template && template.includes(placeholder)
    ? template.split(placeholder).join(value)
    : value;
}

export function sortInjections(items: InChatInjectionItem[]): void {
  sortInChatInjectionsSt(items);
}

export { buildDerivedMacroContext } from './promptStHelpers';

function evalMacroText(rt: MarkerRuntime, raw: string): string {
  const res = evaluateMacros(raw, rt.macroCtx, rt.macroScope);
  rt.macroDiagnostics.push(...res.diagnostics);
  return res.text;
}

export function expandBuiltInMarker(
  identifier: string,
  rt: MarkerRuntime,
  entry?: Pick<TavernPresetPromptEntry, 'role'>,
): { messages: CompiledPromptMessage[]; toolRelocations: number } {
  const zone: PromptCacheZone = rt.historySeen ? 'post_history' : 'static_prefix';
  const markerRole: 'system' | 'user' | 'assistant' = entry?.role ?? 'system';
  const namesBehavior = rt.namesBehavior ?? rt.preset.sampling.names_behavior;
  const emitSingle = (
    text: string,
  ): { messages: CompiledPromptMessage[]; toolRelocations: number } => {
    const trimmed = text.trim();
    return trimmed
      ? {
          messages: [
            { role: markerRole, content: trimmed, sourceIds: [identifier], cacheZone: zone },
          ],
          toolRelocations: 0,
        }
      : { messages: [], toolRelocations: 0 };
  };

  if (identifier === 'worldInfoBefore' || identifier === 'worldInfoAfter') {
    const raw =
      identifier === 'worldInfoBefore' ? rt.markers.worldInfoBefore : rt.markers.worldInfoAfter;
    if (!raw?.trim()) return { messages: [], toolRelocations: 0 };
    let text = evalMacroText(rt, formatWithTemplate(rt.preset.sampling.wi_format, '{0}', raw));
    if (rt.applyPromptRegex && rt.regexScripts.length > 0) {
      const res = applyRegexScripts(text, rt.regexScripts, {
        placement: TAVERN_REGEX_PLACEMENT.WORLD_INFO,
        isPrompt: true,
        macroContext: rt.macroCtx,
        macroScope: rt.macroScope,
      });
      rt.regexDiagnostics.push(...res.diagnostics);
      text = res.text;
    }
    return emitSingle(text);
  }

  if (identifier === 'personaDescription') {
    const raw = rt.markers.personaDescription ?? rt.macroCtx.persona;
    return raw?.trim() ? emitSingle(evalMacroText(rt, raw)) : { messages: [], toolRelocations: 0 };
  }
  if (identifier === 'charDescription') {
    const raw = rt.markers.charDescription ?? rt.macroCtx.description;
    return raw?.trim() ? emitSingle(evalMacroText(rt, raw)) : { messages: [], toolRelocations: 0 };
  }
  if (identifier === 'charPersonality') {
    const raw = rt.markers.charPersonality ?? rt.macroCtx.personality;
    const fmt = raw?.trim()
      ? formatWithTemplate(rt.preset.sampling.personality_format, '{{personality}}', raw)
      : '';
    return fmt ? emitSingle(evalMacroText(rt, fmt)) : { messages: [], toolRelocations: 0 };
  }
  if (identifier === 'scenario') {
    const raw = rt.markers.scenario ?? rt.macroCtx.scenario;
    const fmt = raw?.trim()
      ? formatWithTemplate(rt.preset.sampling.scenario_format, '{{scenario}}', raw)
      : '';
    return fmt ? emitSingle(evalMacroText(rt, fmt)) : { messages: [], toolRelocations: 0 };
  }

  if (identifier === 'dialogueExamples') {
    const raw = rt.markers.dialogueExamples;
    if (!raw) return { messages: [], toolRelocations: 0 };
    const prefixMsgs: CompiledPromptMessage[] = [];
    const exHeader = rt.preset.sampling.new_example_chat_prompt?.trim();
    if (exHeader) {
      const evaluatedHeader = evalMacroText(rt, exHeader).trim();
      if (evaluatedHeader) {
        prefixMsgs.push({
          role: 'system',
          content: evaluatedHeader,
          sourceIds: ['newExampleChat'],
          cacheZone: zone,
          squashExcluded: true,
        });
      }
    }
    if (typeof raw === 'string') {
      const single = emitSingle(evalMacroText(rt, raw));
      return {
        messages: single.messages.length > 0 ? [...prefixMsgs, ...single.messages] : [],
        toolRelocations: 0,
      };
    }
    const out: CompiledPromptMessage[] = [];
    for (let i = 0; i < raw.length; i++) {
      const msg = raw[i]!;
      const evaluated = evalMacroText(rt, msg.content).trim();
      if (!evaluated && !isToolBearingAssistant(msg)) continue;
      const named = applyNamesBehaviorToMessage(msg, evaluated, namesBehavior, rt.macroCtx);
      out.push({
        role: msg.role,
        content: named.content,
        ...(named.name ? { name: named.name } : {}),
        sourceIds: [`${identifier}:${i}`],
        cacheZone: zone,
      });
    }
    return { messages: out.length > 0 ? [...prefixMsgs, ...out] : [], toolRelocations: 0 };
  }

  if (identifier !== 'chatHistory') return { messages: [], toolRelocations: 0 };

  rt.historySeen = true;
  const rawHistory = rt.markers.chatHistory ?? [];
  const baseHistory: CompiledPromptMessage[] = [];
  if (rt.isGroupChat && rawHistory.length > 0 && rt.preset.sampling.new_group_chat_prompt?.trim()) {
    const grpHeader = evalMacroText(rt, rt.preset.sampling.new_group_chat_prompt).trim();
    if (grpHeader) {
      baseHistory.push({
        role: 'system',
        content: grpHeader,
        sourceIds: ['newGroupChat'],
        cacheZone: 'chat_history',
        squashExcluded: true,
      });
    }
  }
  for (let i = 0; i < rawHistory.length; i++) {
    const msg = rawHistory[i]!;
    const depth = rawHistory.length - 1 - i;
    let content = evalMacroText(rt, msg.content);
    if (
      rt.applyPromptRegex &&
      rt.regexScripts.length > 0 &&
      content &&
      (msg.role === 'user' || msg.role === 'assistant')
    ) {
      const res = applyRegexScripts(content, rt.regexScripts, {
        placement:
          msg.role === 'user'
            ? TAVERN_REGEX_PLACEMENT.USER_INPUT
            : TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
        isPrompt: true,
        depth,
        macroContext: rt.macroCtx,
        macroScope: rt.macroScope,
      });
      rt.regexDiagnostics.push(...res.diagnostics);
      content = res.text;
    }
    if (!content.trim() && !isToolBearingAssistant(msg) && msg.role !== 'tool') continue;
    const named = applyNamesBehaviorToMessage(msg, content, namesBehavior, rt.macroCtx);
    baseHistory.push({
      role: msg.role,
      content: named.content,
      ...(named.name ? { name: named.name } : {}),
      ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}),
      ...(msg.tool_call_id ? { tool_call_id: msg.tool_call_id } : {}),
      sourceIds: [`chatHistory:${i}`],
      cacheZone: 'chat_history',
    });
  }

  if (rt.inChatInjections.length === 0) return { messages: baseHistory, toolRelocations: 0 };

  let toolRelocations = 0;
  const buckets = new Map<number, InChatInjectionItem[]>();
  for (const inj of rt.inChatInjections) {
    const rawIdx = Math.max(0, baseHistory.length - Math.max(0, inj.depth));
    const adjusted = adjustIndexForToolAdjacency(baseHistory, rawIdx);
    if (adjusted.relocated) toolRelocations++;
    const list = buckets.get(adjusted.index) ?? [];
    list.push(inj);
    buckets.set(adjusted.index, list);
  }
  for (const list of buckets.values()) sortInChatInjectionsSt(list);

  const merged: CompiledPromptMessage[] = [];
  for (let idx = 0; idx <= baseHistory.length; idx++) {
    const bucket = buckets.get(idx);
    if (bucket && bucket.length > 0) {
      merged.push(...mergeSameSlotInChatInjections(bucket));
    }
    if (idx < baseHistory.length) merged.push(baseHistory[idx]!);
  }
  return { messages: merged, toolRelocations };
}
