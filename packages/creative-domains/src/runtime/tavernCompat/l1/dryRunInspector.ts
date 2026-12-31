import type { TavernPresetAsset } from '@closure/shared-contracts';
import {
  BUILTIN_ST_MARKERS,
  compileTavernPrompt,
  listDetachedPresetPrompts,
  type CompiledMessageRole,
  type PromptCompileOptions,
  type PromptCompileResult,
} from './promptManager';

const CJK_CHAR_RE =
  /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g;

/**
 * CJK-aware deterministic token estimator (replaces naive `content.length` char counts).
 * - CJK/Kana/Hangul/Fullwidth characters: ~1.5 chars/token (~0.67 tokens/char)
 * - Latin/ASCII/punctuation/whitespace: ~4.0 chars/token (~0.25 tokens/char)
 */
export function estimateTokensCjkAware(text: string): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjkMatches = trimmed.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = Math.max(0, trimmed.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount / 1.5 + nonCjkCount / 4));
}

export type DryRunEntryStatus =
  'active' | 'disabled' | 'empty_marker' | 'pruned_xml_shell' | 'detached' | 'skipped_trigger';

export interface DryRunPromptEntry {
  readonly identifier: string;
  readonly name: string;
  readonly role: CompiledMessageRole;
  readonly isMarker: boolean;
  readonly realTokens: number;
  readonly estimatedTokens: number;
  readonly status: DryRunEntryStatus;
  readonly mappedSourceLabel?: string;
  readonly previewText: string;
  readonly injectionPosition: 0 | 1;
  readonly injectionDepth?: number;
}

export type DryRunMessageZone = 'static_prefix' | 'dynamic_in_chat';

export interface DryRunCompiledMessage {
  readonly role: CompiledMessageRole;
  readonly content: string;
  readonly tokens: number;
  readonly zone: DryRunMessageZone;
  readonly sourceIdentifiers: string[];
}

export interface DryRunCompileInput extends Omit<PromptCompileOptions, 'collectEntryTrace'> {
  readonly preset: TavernPresetAsset;
  /** Optional explicit character_id for prompt_order resolution (defaults to ST `[100001, 100000]`). */
  readonly characterId?: number;
  /** Optional Closure context source labels for built-in ST markers (e.g. `charDescription -> "人物卡档案"`). */
  readonly markerSourceLabels?: Readonly<Partial<Record<string, string>>>;
}

export interface DryRunCompileResult {
  readonly selectedOrderCharacterId: number | null;
  readonly entries: DryRunPromptEntry[];
  readonly compiledMessages: DryRunCompiledMessage[];
  readonly totalTokens: number;
  readonly staticPrefixTokens: number;
  readonly dynamicInChatTokens: number;
  readonly prunedXmlShellIds: string[];
  readonly unresolvedMacroVars: string[];
  readonly compileResult: PromptCompileResult;
}

const DEFAULT_MARKER_SOURCE_LABELS: Readonly<Record<string, string>> = {
  worldInfoBefore: 'World Info (before)',
  worldInfoAfter: 'World Info (after)',
  personaDescription: 'Persona Description',
  charDescription: 'Char Description',
  charPersonality: 'Char Personality',
  scenario: 'Scenario',
  dialogueExamples: 'Chat Examples',
  chatHistory: 'Chat History',
};

const UNRESOLVED_MACRO_SCAN_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*(?:::[^{}]+|:[^{}]+)?)\s*\}\}/g;

function collectUnresolvedMacrosInMessages(messages: readonly { content: string }[]): string[] {
  const found = new Set<string>();
  for (const msg of messages) {
    if (!msg.content.includes('{{')) continue;
    UNRESOLVED_MACRO_SCAN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = UNRESOLVED_MACRO_SCAN_RE.exec(msg.content)) !== null) {
      const expr = (m[1] ?? '').trim();
      if (expr && !expr.startsWith('//')) {
        found.add(expr);
      }
    }
  }
  return [...found];
}

/**
 * Dry-Run compiler & ST-equivalent Inspect previewer:
 * executes the real L1 compiler with supplied marker context, macro variables, and overrides,
 * computing CJK-aware per-entry real tokens, exact statuses, compiled message zones,
 * pruned XML shell IDs, and unresolved macro variable keys.
 */
export function dryRunCompileTavernPreset(input: DryRunCompileInput): DryRunCompileResult {
  const { preset, characterId, markerSourceLabels, ...compileOpts } = input;
  const preferredCharacterIds =
    characterId !== undefined
      ? [characterId, ...(compileOpts.preferredCharacterIds ?? [100001, 100000])]
      : compileOpts.preferredCharacterIds;

  const compileResult = compileTavernPrompt(preset, {
    ...compileOpts,
    preferredCharacterIds,
    collectEntryTrace: true,
  });

  const promptById = new Map(preset.prompts.map((p) => [p.identifier, p]));
  const entries: DryRunPromptEntry[] = [];
  for (const trace of compileResult.entryTraces ?? []) {
    const isBuiltin = BUILTIN_ST_MARKERS.has(trace.identifier);
    const mappedSourceLabel = isBuiltin
      ? (markerSourceLabels?.[trace.identifier] ?? DEFAULT_MARKER_SOURCE_LABELS[trace.identifier])
      : markerSourceLabels?.[trace.identifier];
    const realTokens = trace.status === 'active' ? estimateTokensCjkAware(trace.previewText) : 0;
    const rawContent =
      compileOpts.promptContentOverrides?.[trace.identifier]?.content ??
      promptById.get(trace.identifier)?.content ??
      '';
    const estimatedTokens =
      trace.status === 'active'
        ? realTokens
        : trace.isMarker
          ? 0
          : estimateTokensCjkAware(rawContent);
    entries.push({
      identifier: trace.identifier,
      name: trace.name,
      role: trace.role,
      isMarker: trace.isMarker,
      realTokens,
      estimatedTokens,
      status: trace.status,
      ...(mappedSourceLabel ? { mappedSourceLabel } : {}),
      previewText: trace.previewText,
      injectionPosition: trace.injectionPosition,
      ...(trace.injectionDepth !== undefined ? { injectionDepth: trace.injectionDepth } : {}),
    });
  }

  const detachedPrompts = listDetachedPresetPrompts(preset, characterId);
  for (const detached of detachedPrompts) {
    const isMarker = Boolean(detached.marker) || BUILTIN_ST_MARKERS.has(detached.identifier);
    entries.push({
      identifier: detached.identifier,
      name: detached.name ?? '',
      role: detached.role ?? 'system',
      isMarker,
      realTokens: 0,
      estimatedTokens: isMarker ? 0 : estimateTokensCjkAware(detached.content ?? ''),
      status: 'detached',
      previewText: '',
      injectionPosition: detached.injection_position === 1 ? 1 : 0,
      ...(detached.injection_depth !== undefined
        ? { injectionDepth: detached.injection_depth }
        : {}),
    });
  }

  let staticPrefixTokens = 0;
  let dynamicInChatTokens = 0;
  const compiledMessages: DryRunCompiledMessage[] = compileResult.messages.map((msg) => {
    const tokens = estimateTokensCjkAware(msg.content);
    const zone: DryRunMessageZone =
      msg.cacheZone === 'static_prefix' ? 'static_prefix' : 'dynamic_in_chat';
    if (zone === 'static_prefix') staticPrefixTokens += tokens;
    else dynamicInChatTokens += tokens;
    return {
      role: msg.role,
      content: msg.content,
      tokens,
      zone,
      sourceIdentifiers: [...msg.sourceIds],
    };
  });

  const unresolvedSet = new Set<string>(compileResult.unresolvedMacroVars);
  for (const expr of collectUnresolvedMacrosInMessages(compileResult.messages)) {
    unresolvedSet.add(expr);
  }

  return {
    selectedOrderCharacterId: compileResult.selectedOrderCharacterId,
    entries,
    compiledMessages,
    totalTokens: staticPrefixTokens + dynamicInChatTokens,
    staticPrefixTokens,
    dynamicInChatTokens,
    prunedXmlShellIds: [...compileResult.prunedXmlShellIds],
    unresolvedMacroVars: [...unresolvedSet],
    compileResult,
  };
}
