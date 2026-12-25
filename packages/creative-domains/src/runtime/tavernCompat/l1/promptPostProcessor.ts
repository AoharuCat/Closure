import type { TavernPromptPostProcessing } from '@closure/shared-contracts';

export type CompiledMessageRole = 'system' | 'user' | 'assistant' | 'tool';
export type PromptCacheZone = 'static_prefix' | 'chat_history' | 'dynamic_depth1' | 'post_history';

export interface CompiledPromptMessage {
  role: CompiledMessageRole;
  content: string;
  name?: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
  sourceIds: string[];
  cacheZone: PromptCacheZone;
}

export interface KvCacheSplitHint {
  /** Exclusive index ending the immutable static prefix (`messages.slice(0, staticPrefixEndIndex)`). */
  staticPrefixEndIndex: number;
  /** First index of `dynamic_depth1` injected blocks (`-1` if none). */
  dynamicDepth1StartIndex: number;
  /** Count of `system` messages appearing after the first non-system message (`PostSys`). */
  postHistorySystemCount: number;
  /** True when no `dynamic_depth1` injection sits before `staticPrefixEndIndex`. */
  staticPrefixPreserved: boolean;
}

export function isToolBearingAssistant(msg: {
  role: CompiledMessageRole;
  tool_calls?: unknown[];
}): boolean {
  return msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
}

export function isProtectedToolMessage(msg: {
  role: CompiledMessageRole;
  tool_calls?: unknown[];
}): boolean {
  return msg.role === 'tool' || isToolBearingAssistant(msg);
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

function crossesStaticDynamicBoundary(a: PromptCacheZone, b: PromptCacheZone): boolean {
  return (
    (a === 'static_prefix' && b === 'dynamic_depth1') ||
    (a === 'dynamic_depth1' && b === 'static_prefix')
  );
}

export function squashConsecutiveSystemMessages(
  messages: readonly CompiledPromptMessage[],
): CompiledPromptMessage[] {
  const out: CompiledPromptMessage[] = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.role === 'system' &&
      msg.role === 'system' &&
      !prev.name &&
      !msg.name &&
      prev.cacheZone === msg.cacheZone
    ) {
      out[out.length - 1] = {
        ...prev,
        content: `${prev.content}\n${msg.content}`,
        sourceIds: [...prev.sourceIds, ...msg.sourceIds],
      };
    } else {
      out.push({ ...msg, sourceIds: [...msg.sourceIds] });
    }
  }
  return out;
}

export function mergeSameRoleMessages(
  messages: readonly CompiledPromptMessage[],
  joiner = '\n\n',
): CompiledPromptMessage[] {
  const out: CompiledPromptMessage[] = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    const canMerge =
      prev !== undefined &&
      prev.role === msg.role &&
      !isProtectedToolMessage(prev) &&
      !isProtectedToolMessage(msg) &&
      prev.name === msg.name &&
      !crossesStaticDynamicBoundary(prev.cacheZone, msg.cacheZone);
    if (canMerge) {
      const mergedZone: PromptCacheZone =
        prev.cacheZone === 'dynamic_depth1' || msg.cacheZone === 'dynamic_depth1'
          ? 'dynamic_depth1'
          : prev.cacheZone;
      out[out.length - 1] = {
        ...prev,
        content:
          prev.content && msg.content
            ? `${prev.content}${joiner}${msg.content}`
            : prev.content || msg.content,
        sourceIds: [...prev.sourceIds, ...msg.sourceIds],
        cacheZone: mergedZone,
      };
    } else {
      out.push({ ...msg, sourceIds: [...msg.sourceIds] });
    }
  }
  return out;
}

export function applyPostProcessing(
  messages: readonly CompiledPromptMessage[],
  mode: TavernPromptPostProcessing | undefined,
  newChatPrompt: string | undefined,
): CompiledPromptMessage[] {
  const normalized = mode ?? 'none';
  if (normalized === '' || normalized === 'none') {
    return messages.map((m) => ({ ...m, sourceIds: [...m.sourceIds] }));
  }
  if (normalized === 'merge' || normalized === 'merge_tools') {
    return mergeSameRoleMessages(messages);
  }

  let seenNonSystem = false;
  const converted = messages.map((msg) => {
    if (msg.role !== 'system') {
      seenNonSystem = true;
      return { ...msg, sourceIds: [...msg.sourceIds] };
    }
    // Convert post-history or dynamic_depth1 system messages to `user` so leading
    // static_prefix system stays immutable (PostSys === 0, zero KV-Cache invalidation).
    return seenNonSystem || msg.cacheZone === 'dynamic_depth1'
      ? { ...msg, role: 'user' as const, sourceIds: [...msg.sourceIds] }
      : { ...msg, sourceIds: [...msg.sourceIds] };
  });

  const merged = mergeSameRoleMessages(converted);
  if (normalized === 'semi' || normalized === 'semi_tools') return merged;

  const firstNonSysIdx = merged.findIndex((m) => m.role !== 'system');
  if (firstNonSysIdx !== -1 && merged[firstNonSysIdx]!.role === 'assistant') {
    merged.splice(firstNonSysIdx, 0, {
      role: 'user',
      content: newChatPrompt?.trim() || '[Start a new Chat]',
      sourceIds: ['strict_placeholder_user'],
      cacheZone: 'chat_history',
    });
  }
  return merged;
}

export function computeKvCacheHint(messages: readonly CompiledPromptMessage[]): KvCacheSplitHint {
  let staticPrefixEndIndex = 0;
  while (
    staticPrefixEndIndex < messages.length &&
    messages[staticPrefixEndIndex]!.cacheZone === 'static_prefix'
  ) {
    staticPrefixEndIndex++;
  }
  const dynamicDepth1StartIndex = messages.findIndex((m) => m.cacheZone === 'dynamic_depth1');
  const firstNonSys = messages.findIndex((m) => m.role !== 'system');
  let postHistorySystemCount = 0;
  if (firstNonSys !== -1) {
    for (let i = firstNonSys + 1; i < messages.length; i++) {
      if (messages[i]!.role === 'system') postHistorySystemCount++;
    }
  }
  return {
    staticPrefixEndIndex,
    dynamicDepth1StartIndex,
    postHistorySystemCount,
    staticPrefixPreserved:
      dynamicDepth1StartIndex === -1 || dynamicDepth1StartIndex >= staticPrefixEndIndex,
  };
}
