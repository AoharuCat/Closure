import {
  convertToSingleUserMessage,
  ensureStrictUserStart,
  isSquashExcludedMessage,
  isToolPreservingPostProcessing,
  stripToolsForNonToolMode,
  type ExtendedPromptPostProcessing,
} from './promptPostProcessorConverters';

export {
  ST_SQUASH_EXCLUDED_SOURCE_IDS,
  adjustIndexForToolAdjacency,
  isToolPreservingPostProcessing,
  type ExtendedPromptPostProcessing,
} from './promptPostProcessorConverters';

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
  squashExcluded?: boolean;
}

export interface KvCacheSplitHint {
  staticPrefixEndIndex: number;
  dynamicDepth1StartIndex: number;
  postHistorySystemCount: number;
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

function crossesStaticDynamicBoundary(a: PromptCacheZone, b: PromptCacheZone): boolean {
  return (
    (a === 'static_prefix' && b === 'dynamic_depth1') ||
    (a === 'dynamic_depth1' && b === 'static_prefix')
  );
}

/** SillyTavern `squashSystemMessages` with ST exclusion list. */
export function squashConsecutiveSystemMessages(
  messages: readonly CompiledPromptMessage[],
): CompiledPromptMessage[] {
  const out: CompiledPromptMessage[] = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (
      prev &&
      !isSquashExcludedMessage(prev) &&
      !isSquashExcludedMessage(msg) &&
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
  mode: ExtendedPromptPostProcessing | undefined,
  newChatPrompt: string | undefined,
): CompiledPromptMessage[] {
  const normalized = mode ?? 'none';
  if (normalized === '' || normalized === 'none') {
    return messages.map((m) => ({ ...m, sourceIds: [...m.sourceIds] }));
  }

  const working = isToolPreservingPostProcessing(normalized)
    ? messages.map((m) => ({ ...m, sourceIds: [...m.sourceIds] }))
    : stripToolsForNonToolMode(messages);

  if (normalized === 'single') {
    return convertToSingleUserMessage(working);
  }
  if (normalized === 'merge' || normalized === 'merge_tools') {
    return mergeSameRoleMessages(working);
  }

  let seenNonSystem = false;
  const converted = working.map((msg) => {
    if (msg.role !== 'system') {
      seenNonSystem = true;
      return { ...msg, sourceIds: [...msg.sourceIds] };
    }
    return seenNonSystem || msg.cacheZone === 'dynamic_depth1'
      ? { ...msg, role: 'user' as const, sourceIds: [...msg.sourceIds] }
      : { ...msg, sourceIds: [...msg.sourceIds] };
  });

  const merged = mergeSameRoleMessages(converted);
  if (normalized === 'semi' || normalized === 'semi_tools') return merged;

  return ensureStrictUserStart(merged, newChatPrompt);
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
