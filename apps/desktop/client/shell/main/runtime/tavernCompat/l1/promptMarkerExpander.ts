import type { TavernPresetAsset, TavernRegexScript } from '@closure/shared-contracts';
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
  items.sort((a, b) => {
    if (a.depth !== b.depth) return b.depth - a.depth;
    if (a.order !== b.order) return a.order - b.order;
    return a.originalOrderIndex - b.originalOrderIndex;
  });
}

function evalMacroText(rt: MarkerRuntime, raw: string): string {
  const res = evaluateMacros(raw, rt.macroCtx, rt.macroScope);
  rt.macroDiagnostics.push(...res.diagnostics);
  return res.text;
}

export function buildDerivedMacroContext(
  markers: TavernMarkerContentMap,
  base?: MacroContext,
): MacroContext {
  const ctx: MacroContext = { ...base };
  const history = markers.chatHistory ?? [];
  if (ctx.lastMessage === undefined && history.length > 0) {
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i]!.role === 'user' || history[i]!.role === 'assistant') {
        ctx.lastMessage = history[i]!.content;
        break;
      }
    }
  }
  if (ctx.lastUserMessage === undefined) {
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i]!.role === 'user') {
        ctx.lastUserMessage = history[i]!.content;
        break;
      }
    }
  }
  if (ctx.lastCharMessage === undefined) {
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i]!.role === 'assistant') {
        ctx.lastCharMessage = history[i]!.content;
        break;
      }
    }
  }
  if (ctx.scenario === undefined && markers.scenario) ctx.scenario = markers.scenario;
  if (ctx.personality === undefined && markers.charPersonality)
    ctx.personality = markers.charPersonality;
  if (ctx.description === undefined && markers.charDescription)
    ctx.description = markers.charDescription;
  if (ctx.persona === undefined && markers.personaDescription)
    ctx.persona = markers.personaDescription;
  return ctx;
}

export function expandBuiltInMarker(
  identifier: string,
  rt: MarkerRuntime,
): { messages: CompiledPromptMessage[]; toolRelocations: number } {
  const zone: PromptCacheZone = rt.historySeen ? 'post_history' : 'static_prefix';
  const emitSingle = (
    text: string,
  ): { messages: CompiledPromptMessage[]; toolRelocations: number } => {
    const trimmed = text.trim();
    return trimmed
      ? {
          messages: [
            { role: 'system', content: trimmed, sourceIds: [identifier], cacheZone: zone },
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
    return raw?.trim()
      ? emitSingle(
          evalMacroText(
            rt,
            formatWithTemplate(rt.preset.sampling.personality_format, '{{personality}}', raw),
          ),
        )
      : { messages: [], toolRelocations: 0 };
  }
  if (identifier === 'scenario') {
    const raw = rt.markers.scenario ?? rt.macroCtx.scenario;
    return raw?.trim()
      ? emitSingle(
          evalMacroText(
            rt,
            formatWithTemplate(rt.preset.sampling.scenario_format, '{{scenario}}', raw),
          ),
        )
      : { messages: [], toolRelocations: 0 };
  }

  if (identifier === 'dialogueExamples') {
    const raw = rt.markers.dialogueExamples;
    if (!raw) return { messages: [], toolRelocations: 0 };
    if (typeof raw === 'string') return emitSingle(evalMacroText(rt, raw));
    const out: CompiledPromptMessage[] = [];
    for (let i = 0; i < raw.length; i++) {
      const msg = raw[i]!;
      const content = evalMacroText(rt, msg.content).trim();
      if (!content && !isToolBearingAssistant(msg)) continue;
      out.push({
        role: msg.role,
        content,
        ...(msg.name ? { name: msg.name } : {}),
        sourceIds: [`${identifier}:${i}`],
        cacheZone: zone,
      });
    }
    return { messages: out, toolRelocations: 0 };
  }

  if (identifier !== 'chatHistory') return { messages: [], toolRelocations: 0 };

  rt.historySeen = true;
  const rawHistory = rt.markers.chatHistory ?? [];
  const baseHistory: CompiledPromptMessage[] = [];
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
    baseHistory.push({
      role: msg.role,
      content,
      ...(msg.name ? { name: msg.name } : {}),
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
  for (const list of buckets.values()) sortInjections(list);

  const merged: CompiledPromptMessage[] = [];
  for (let idx = 0; idx <= baseHistory.length; idx++) {
    for (const inj of buckets.get(idx) ?? []) {
      merged.push({
        role: inj.role,
        content: inj.content,
        sourceIds: [inj.identifier],
        cacheZone: inj.cacheZone,
      });
    }
    if (idx < baseHistory.length) merged.push(baseHistory[idx]!);
  }
  return { messages: merged, toolRelocations };
}
