import type { TavernPromptPostProcessing } from '@closure/shared-contracts';
import type { CompiledPromptMessage, PromptCacheZone } from './promptPostProcessor';

export type ExtendedPromptPostProcessing = TavernPromptPostProcessing | 'single' | 'claude';

/**
 * SillyTavern `openai.js` system-message squash exclusion identifiers.
 * System messages carrying any of these source IDs (or `squashExcluded: true`)
 * are never merged into neighboring system blocks.
 */
export const ST_SQUASH_EXCLUDED_SOURCE_IDS: ReadonlySet<string> = new Set([
  'newMainChat',
  'newChat',
  'newGroupChat',
  'newExampleChat',
  'groupNudge',
  'continueNudge',
  'impersonate',
]);

export function isSquashExcludedMessage(msg: CompiledPromptMessage): boolean {
  if (msg.squashExcluded) return true;
  if (msg.role !== 'system') return true;
  if (msg.name) return true;
  if (msg.cacheZone === 'dynamic_depth1' || msg.cacheZone === 'chat_history') return true;
  return msg.sourceIds.some((id) => ST_SQUASH_EXCLUDED_SOURCE_IDS.has(id));
}

export function isToolPreservingPostProcessing(
  mode: ExtendedPromptPostProcessing | undefined,
): boolean {
  return (
    mode === '' ||
    mode === 'none' ||
    mode === undefined ||
    mode === 'merge_tools' ||
    mode === 'semi_tools' ||
    mode === 'strict_tools'
  );
}

/**
 * SillyTavern `src/prompt-converters.js` non-`_tools` behavior:
 * strips `tool_calls` from assistant messages (dropping assistant messages that had no text content)
 * and converts `role: 'tool'` messages into `role: 'user'` messages (stripping `tool_call_id`).
 */
export function stripToolsForNonToolMode(
  messages: readonly CompiledPromptMessage[],
): CompiledPromptMessage[] {
  const out: CompiledPromptMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'tool') {
      const { tool_call_id: _droppedId, tool_calls: _droppedCalls, ...rest } = msg;
      out.push({
        ...rest,
        role: 'user',
        sourceIds: [...msg.sourceIds],
      });
      continue;
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const { tool_calls: _droppedCalls, tool_call_id: _droppedId, ...rest } = msg;
      if (rest.content.trim().length === 0) continue;
      out.push({
        ...rest,
        sourceIds: [...msg.sourceIds],
      });
      continue;
    }
    out.push({ ...msg, sourceIds: [...msg.sourceIds] });
  }
  return out;
}

/**
 * SillyTavern `src/prompt-converters.js` `single` mode:
 * collapses the entire message array into a single `user` message.
 */
export function convertToSingleUserMessage(
  messages: readonly CompiledPromptMessage[],
): CompiledPromptMessage[] {
  if (messages.length === 0) return [];
  const contents: string[] = [];
  const sourceIds: string[] = [];
  let zone: PromptCacheZone = 'static_prefix';

  for (const msg of messages) {
    const trimmed = msg.content.trim();
    if (trimmed) {
      const line =
        msg.name && !trimmed.startsWith(`${msg.name}:`) ? `${msg.name}: ${trimmed}` : trimmed;
      contents.push(line);
    }
    for (const id of msg.sourceIds) sourceIds.push(id);
    if (msg.cacheZone !== 'static_prefix') zone = msg.cacheZone;
  }

  if (contents.length === 0) return [];
  return [
    {
      role: 'user',
      content: contents.join('\n\n'),
      sourceIds,
      cacheZone: zone,
    },
  ];
}

/** Never split an `assistant(tool_calls) -> tool+` cluster during in-chat depth splicing. */
export function adjustIndexForToolAdjacency(
  history: readonly CompiledPromptMessage[],
  rawIdx: number,
): { index: number; relocated: boolean } {
  const clamped = Math.max(0, Math.min(history.length, rawIdx));
  if (clamped > 0 && clamped < history.length && history[clamped]!.role === 'tool') {
    let idx = clamped;
    while (idx < history.length && history[idx]!.role === 'tool') idx++;
    return { index: idx, relocated: true };
  }
  return { index: clamped, relocated: false };
}

/**
 * SillyTavern `strict` / `strict_tools` / `claude` user-start enforcement:
 * ensures the first non-system message is `user`, including when the entire
 * array consists purely of `system` messages.
 */
export function ensureStrictUserStart(
  messages: CompiledPromptMessage[],
  newChatPrompt: string | undefined,
): CompiledPromptMessage[] {
  if (messages.length === 0) return messages;
  const firstNonSysIdx = messages.findIndex((m) => m.role !== 'system');
  const placeholder: CompiledPromptMessage = {
    role: 'user',
    content: newChatPrompt?.trim() || '[Start a new Chat]',
    sourceIds: ['strict_placeholder_user'],
    cacheZone: 'chat_history',
  };
  if (firstNonSysIdx === -1) {
    messages.push(placeholder);
  } else if (messages[firstNonSysIdx]!.role === 'assistant') {
    messages.splice(firstNonSysIdx, 0, placeholder);
  }
  return messages;
}
