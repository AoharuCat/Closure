import { randomBytes } from 'node:crypto';
import { resolveDeferredOutlets } from '@closure/desktop-agent';
import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptContentOverride,
  TavernPromptOrderGroup,
  TavernRegexScript,
} from '@closure/shared-contracts';
import type { MacroContext, MacroDiagnostic } from './macroEngine';
import { executeTavernPromptCompile } from './promptCompilerCore';
import type { TavernMarkerContentMap } from './promptMarkerExpander';
import type {
  CompiledPromptMessage,
  ExtendedPromptPostProcessing,
  KvCacheSplitHint,
} from './promptPostProcessor';
import type { PromptCompileMode, RoleRoutingFilterInput } from './promptRoleFilter';
import type { TavernCharacterCardOverrides, TavernGenerationType } from './promptStHelpers';
import type { RegexDiagnostic } from './regexEngine';

export {
  BUILTIN_ST_MARKERS,
  type ChatHistoryMessageInput,
  type TavernMarkerContentMap,
} from './promptMarkerExpander';
export type {
  CompiledMessageRole,
  CompiledPromptMessage,
  ExtendedPromptPostProcessing,
  KvCacheSplitHint,
  PromptCacheZone,
} from './promptPostProcessor';
export type { PromptCompileMode, RoleRoutingFilterInput } from './promptRoleFilter';
export type { TavernCharacterCardOverrides, TavernGenerationType } from './promptStHelpers';

export interface PromptCompileOptions {
  preferredCharacterIds?: readonly number[];
  markers?: TavernMarkerContentMap;
  macroContext?: MacroContext;
  roleRouting?: RoleRoutingFilterInput;
  regexScripts?: readonly TavernRegexScript[];
  applyPromptRegex?: boolean;
  squashSystemMessages?: boolean;
  postProcessing?: ExtendedPromptPostProcessing;
  outlets?: Readonly<Record<string, string | readonly string[]>>;
  promptEnabledOverrides?: Readonly<Record<string, boolean>>;
  promptContentOverrides?: Readonly<Record<string, TavernPromptContentOverride>>;
  characterOverrides?: TavernCharacterCardOverrides;
  generationType?: TavernGenerationType;
  isGroupChat?: boolean;
  namesBehavior?: number;
  sendIfEmpty?: string;
  continueNudgePrompt?: string;
  impersonationPrompt?: string;
  groupNudgePrompt?: string;
  pruneEmptyXmlShells?: boolean;
  autoStripRpInNovel?: boolean;
  isRoleplayScene?: boolean;
  macroVarOverrides?: Readonly<Record<string, string>>;
  compileMode?: PromptCompileMode;
  inlineCustomPrompt?: {
    readonly enabled: boolean;
    readonly content: string;
    readonly role?: 'system' | 'user';
  };
  collectEntryTrace?: boolean;
}

export interface ResolvedPromptOrderItem {
  entry: TavernPresetPromptEntry;
  enabled: boolean;
  orderIndex: number;
}

export interface CompiledEntryTrace {
  identifier: string;
  name: string;
  role: 'system' | 'user' | 'assistant';
  isMarker: boolean;
  status: 'active' | 'disabled' | 'empty_marker' | 'pruned_xml_shell' | 'skipped_trigger';
  previewText: string;
  injectionPosition: 0 | 1;
  injectionDepth?: number;
}

export interface PromptCompileResult {
  messages: CompiledPromptMessage[];
  selectedOrderCharacterId: number | null;
  enabledPromptIds: string[];
  skippedPromptIds: string[];
  skippedTriggerPromptIds: string[];
  prunedXmlShellIds: string[];
  conditionalInjectedIds: string[];
  replacedSlots: string[];
  kvCacheHint: KvCacheSplitHint;
  macroDiagnostics: MacroDiagnostic[];
  regexDiagnostics: RegexDiagnostic[];
  unresolvedMacroVars: string[];
  toolAdjacencyRelocations: number;
  strippedRpCount: number;
  entryTraces?: CompiledEntryTrace[];
}

/**
 * Resolve `prompt_order` following exact SillyTavern precedence:
 * `character_id: 100001` -> `100000` -> first valid non-empty order -> fallback to `prompts[]`.
 * Never appends detached entries outside the active `prompt_order`.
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

/** Return preset prompts NOT present in the active `prompt_order[characterId]` (ST detached pool). */
export function listDetachedPresetPrompts(
  preset: Pick<TavernPresetAsset, 'prompts' | 'prompt_order'>,
  characterId?: number,
): TavernPresetPromptEntry[] {
  const resolved = resolvePromptOrder(
    preset,
    characterId !== undefined ? [characterId, 100001, 100000] : undefined,
  );
  if (resolved.characterId === null) return [];
  const activeIds = new Set(resolved.items.map((item) => item.entry.identifier));
  return preset.prompts.filter((entry) => !activeIds.has(entry.identifier));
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

/** 1:1 SillyTavern `PromptManager.js` + `openai.js` deterministic compiler. */
export function compileTavernPrompt(
  preset: TavernPresetAsset,
  options: PromptCompileOptions = {},
): PromptCompileResult {
  const resolved = resolvePromptOrder(preset, options.preferredCharacterIds);
  return executeTavernPromptCompile(preset, resolved, options, resolveCompiledMessageOutlets);
}
