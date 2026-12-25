import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptContentOverride,
} from '@closure/shared-contracts';
import {
  evaluateMacros,
  type MacroContext,
  type MacroDiagnostic,
  type MacroScope,
} from './macroEngine';
import type {
  ChatHistoryMessageInput,
  InChatInjectionItem,
  TavernMarkerContentMap,
} from './promptMarkerExpander';
import type { CompiledPromptMessage } from './promptPostProcessor';

export function buildDerivedMacroContext(
  markers: TavernMarkerContentMap,
  base?: MacroContext,
  preset?: Pick<TavernPresetAsset, 'sampling'>,
  generationType?: string,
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
  if (ctx.lastMessageId === undefined && history.length > 0) ctx.lastMessageId = history.length - 1;
  if (ctx.maxContext === undefined && typeof preset?.sampling.openai_max_context === 'number') {
    ctx.maxContext = preset.sampling.openai_max_context;
  }
  if (ctx.lastGenerationType === undefined && generationType)
    ctx.lastGenerationType = generationType;
  if (ctx.scenario === undefined && markers.scenario) ctx.scenario = markers.scenario;
  if (ctx.personality === undefined && markers.charPersonality)
    ctx.personality = markers.charPersonality;
  if (ctx.description === undefined && markers.charDescription)
    ctx.description = markers.charDescription;
  if (ctx.persona === undefined && markers.personaDescription)
    ctx.persona = markers.personaDescription;
  return ctx;
}

export type TavernGenerationType =
  'normal' | 'continue' | 'swipe' | 'regenerate' | 'impersonate' | 'quiet' | (string & {});

export interface TavernCharacterCardOverrides {
  readonly main?: string;
  readonly jailbreak?: string;
  readonly byIdentifier?: Readonly<Record<string, string>>;
}

/**
 * SillyTavern `names_behavior` values:
 * -1 = NONE (omit names)
 *  0 = DEFAULT (use message name only if present)
 *  1 = COMPLETION (pass OpenAI `name` field)
 *  2 = CONTENT (prepend `Name: ` into message content)
 */
export const TAVERN_NAMES_BEHAVIOR = {
  NONE: -1,
  DEFAULT: 0,
  COMPLETION: 1,
  CONTENT: 2,
} as const;

/**
 * SillyTavern `PromptManager.js:1545` `shouldTrigger(prompt, generationType)`:
 * empty or unset `injection_trigger` always triggers; otherwise must match `generationType`.
 */
export function shouldPromptTrigger(
  entry: Pick<TavernPresetPromptEntry, 'injection_trigger'>,
  generationType: TavernGenerationType = 'normal',
): boolean {
  const triggers = entry.injection_trigger;
  if (!Array.isArray(triggers) || triggers.length === 0) return true;
  const target = generationType.trim().toLowerCase() || 'normal';
  return triggers.some((t) => typeof t === 'string' && t.trim().toLowerCase() === target);
}

/**
 * Resolve prompt content with ST `forbid_overrides` & `{{original}}` conservation semantics.
 * - If `entry.forbid_overrides === true`, character card overrides are ignored.
 * - When an override is applied, `originalContent` is exposed as `{{original}}` during macro evaluation.
 */
export function resolveEntryRawContentWithOverrides(params: {
  entry: TavernPresetPromptEntry;
  contentOverride?: TavernPromptContentOverride;
  characterOverrides?: TavernCharacterCardOverrides;
}): {
  rawContent: string;
  originalForMacro?: string;
  usedContentOverride: boolean;
} {
  const { entry, contentOverride, characterOverrides } = params;
  const baseContent = typeof entry.content === 'string' ? entry.content : '';

  if (contentOverride) {
    return {
      rawContent: contentOverride.content,
      originalForMacro: baseContent,
      usedContentOverride: true,
    };
  }

  if (entry.forbid_overrides === true || !characterOverrides) {
    return { rawContent: baseContent, usedContentOverride: false };
  }

  let cardOverride: string | undefined;
  if (entry.identifier === 'main' && typeof characterOverrides.main === 'string') {
    cardOverride = characterOverrides.main;
  } else if (entry.identifier === 'jailbreak' && typeof characterOverrides.jailbreak === 'string') {
    cardOverride = characterOverrides.jailbreak;
  } else if (
    characterOverrides.byIdentifier &&
    Object.prototype.hasOwnProperty.call(characterOverrides.byIdentifier, entry.identifier)
  ) {
    cardOverride = characterOverrides.byIdentifier[entry.identifier];
  }

  if (cardOverride === undefined || cardOverride.trim().length === 0) {
    return { rawContent: baseContent, usedContentOverride: false };
  }

  return {
    rawContent: cardOverride,
    originalForMacro: baseContent,
    usedContentOverride: false,
  };
}

const IN_CHAT_ROLE_PRIORITY: Readonly<Record<'assistant' | 'user' | 'system', number>> = {
  assistant: 0,
  user: 1,
  system: 2,
};

/**
 * SillyTavern `PromptCollection.js` / `openai.js` In-Chat (`injection_position === 1`) sorting:
 * - Deeper injections first (`depth` descending)
 * - Within same depth, `injection_order` ascending
 * - Within same `(depth, order)`, role priority `assistant -> user -> system` (so `system` sits closest to bottom)
 * - Stable tie-breaker by `originalOrderIndex`
 */
export function sortInChatInjectionsSt(items: InChatInjectionItem[]): void {
  items.sort((a, b) => {
    if (a.depth !== b.depth) return b.depth - a.depth;
    if (a.order !== b.order) return a.order - b.order;
    const roleDiff = IN_CHAT_ROLE_PRIORITY[a.role] - IN_CHAT_ROLE_PRIORITY[b.role];
    if (roleDiff !== 0) return roleDiff;
    return a.originalOrderIndex - b.originalOrderIndex;
  });
}

/**
 * Merge consecutive native In-Chat (`injection_position === 1`) injections sharing the same
 * `(depth, order, role)` with `\n` per SillyTavern `openai.js:814-866`.
 * Closure-promoted conditional depth-1 blocks keep distinct messages so role-routing provenance stays exact.
 */
export function mergeSameSlotInChatInjections(
  sorted: readonly InChatInjectionItem[],
): CompiledPromptMessage[] {
  const out: CompiledPromptMessage[] = [];
  let prevKey: string | null = null;

  for (const inj of sorted) {
    const slotKey = inj.promotedConditional
      ? null
      : `${inj.depth}:${inj.order}:${inj.role}:${inj.cacheZone}`;
    if (slotKey !== null && slotKey === prevKey && out.length > 0) {
      const prev = out[out.length - 1]!;
      out[out.length - 1] = {
        ...prev,
        content: `${prev.content}\n${inj.content}`,
        sourceIds: [...prev.sourceIds, inj.identifier],
      };
    } else {
      out.push({
        role: inj.role,
        content: inj.content,
        sourceIds: [inj.identifier],
        cacheZone: inj.cacheZone,
      });
      prevKey = slotKey;
    }
  }
  return out;
}

function sanitizeCompletionName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/** Apply SillyTavern `names_behavior` to a chat/example message (`-1` NONE, `0` DEFAULT, `1` COMPLETION, `2` CONTENT). */
export function applyNamesBehaviorToMessage(
  msg: ChatHistoryMessageInput,
  content: string,
  namesBehavior: number | undefined,
  macroCtx: MacroContext,
): { content: string; name?: string } {
  if (msg.role !== 'user' && msg.role !== 'assistant') {
    return { content, ...(msg.name ? { name: msg.name } : {}) };
  }
  const speaker =
    msg.name?.trim() || (msg.role === 'user' ? macroCtx.user?.trim() : macroCtx.char?.trim()) || '';

  if (namesBehavior === TAVERN_NAMES_BEHAVIOR.NONE) {
    return { content };
  }
  if (namesBehavior === TAVERN_NAMES_BEHAVIOR.CONTENT) {
    if (speaker && content && !content.startsWith(`${speaker}:`)) {
      return { content: `${speaker}: ${content}` };
    }
    return { content };
  }
  if (namesBehavior === TAVERN_NAMES_BEHAVIOR.COMPLETION) {
    const safeName = speaker ? sanitizeCompletionName(speaker) : '';
    return safeName ? { content, name: safeName } : { content };
  }
  return msg.name ? { content, name: msg.name } : { content };
}

/**
 * Append ST control prompts (`send_if_empty`, `group_nudge_prompt`, `continue_nudge_prompt`,
 * `impersonation_prompt`) according to `generationType` & `isGroupChat`.
 */
export function appendStControlPrompts(params: {
  messages: CompiledPromptMessage[];
  preset: TavernPresetAsset;
  generationType: TavernGenerationType;
  isGroupChat: boolean;
  sendIfEmpty?: string;
  continueNudgePrompt?: string;
  impersonationPrompt?: string;
  groupNudgePrompt?: string;
  macroCtx: MacroContext;
  macroScope: MacroScope;
  macroDiagnostics: MacroDiagnostic[];
}): void {
  const { messages, preset, generationType, isGroupChat, macroCtx, macroScope, macroDiagnostics } =
    params;
  const sampling = preset.sampling as Record<string, unknown>;
  const evalCtrl = (raw: unknown): string => {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    const res = evaluateMacros(raw, macroCtx, macroScope);
    macroDiagnostics.push(...res.diagnostics);
    return res.text.trim();
  };

  const genLower = generationType.trim().toLowerCase() || 'normal';
  const sendIfEmptyRaw = params.sendIfEmpty ?? sampling.send_if_empty;
  const sendIfEmptyText = evalCtrl(sendIfEmptyRaw);
  if (sendIfEmptyText && genLower === 'normal') {
    const lastChat = [...messages]
      .reverse()
      .find((m) => m.role === 'user' || m.role === 'assistant');
    if (!lastChat || lastChat.role !== 'user') {
      messages.push({
        role: 'user',
        content: sendIfEmptyText,
        sourceIds: ['sendIfEmpty'],
        cacheZone: 'chat_history',
      });
    }
  }

  if (isGroupChat) {
    const groupNudgeText = evalCtrl(params.groupNudgePrompt ?? sampling.group_nudge_prompt);
    if (groupNudgeText) {
      messages.push({
        role: 'system',
        content: groupNudgeText,
        sourceIds: ['groupNudge'],
        cacheZone: 'post_history',
        squashExcluded: true,
      });
    }
  }

  if (genLower === 'continue' && sampling.continue_prefill !== true) {
    const contText = evalCtrl(params.continueNudgePrompt ?? sampling.continue_nudge_prompt);
    if (contText) {
      messages.push({
        role: 'system',
        content: contText,
        sourceIds: ['continueNudge'],
        cacheZone: 'post_history',
        squashExcluded: true,
      });
    }
  }

  if (genLower === 'impersonate') {
    const impText = evalCtrl(params.impersonationPrompt ?? sampling.impersonation_prompt);
    if (impText) {
      messages.push({
        role: 'system',
        content: impText,
        sourceIds: ['impersonate'],
        cacheZone: 'post_history',
        squashExcluded: true,
      });
    }
  }
}
