import type { ContextView, EntryRecord } from '@earendil-works/pi-durable';
import type { Message, Models } from '@earendil-works/pi-ai';
import type { LcmAssembleResult } from '../lcm/assemble';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  filterNativeEnhancedConversationContext,
  filterNativeEnhancedConversationHistory,
  type NativeEnhancedConversationVisibility,
} from './nativeEnhancedConversation';

const hash = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));
type ModelContext = Parameters<Models['completeSimple']>[1];

/** The whole request is bound to the actual immutable Pi view. Never locate a
 * private message by matching its text against an unrelated flattened history. */
export function projectNativeEnhancedRequest(
  view: ContextView,
  messages: readonly Message[],
  visibilities: readonly NativeEnhancedConversationVisibility[],
): readonly Message[] {
  if (
    !visibilities.some((visibility) =>
      visibility.privateEntries.some((entry) =>
        view.entries.some((actual) => Number(actual.id) === entry.entryId),
      ),
    )
  )
    return messages;
  if (hash(messages) !== hash(view.messages))
    throw new Error('native-enhanced-context-request-replaced');
  return visibilities.reduce(
    (current, visibility) => filterNativeEnhancedConversationContext(current, visibility),
    view,
  ).messages;
}

/** LCM carries exact native entry locators. A private overlay is not evidence of
 * an authorized public replacement; it must not reintroduce the failed draft. */
export function projectNativeEnhancedLcm(
  view: LcmAssembleResult | undefined,
  entries: readonly EntryRecord[],
  visibility: NativeEnhancedConversationVisibility,
): LcmAssembleResult | undefined {
  if (!view || !visibility.privateEntries.length) return view;
  const privateIds = new Set(visibility.privateEntries.map((entry) => String(entry.entryId)));
  const byId = new Map(entries.map((entry) => [String(entry.id), entry]));
  return {
    ...view,
    tail: view.tail.flatMap((item) => {
      if (!privateIds.has(item.entryId)) return [item];
      const entry = byId.get(item.entryId);
      if (
        !entry ||
        item.conversationId !== visibility.conversationId ||
        hash(item.messages.map((part) => part.message)) !== hash(entry.model ?? [])
      )
        throw new Error('native-enhanced-context-private-lcm-overlay');
      const projected = filterNativeEnhancedConversationHistory([entry], visibility)[0];
      return projected
        ? [{ ...item, messages: (projected.model ?? []).map((message) => ({ message })) }]
        : [];
    }),
  };
}

/** Mirrors the installed Pi compaction transcript format (including its 2,000
 * character tool-result limit). The source-prefix comparison below fails closed
 * if that format changes; the stock summarizer and its original attempt remain. */
export function serializeNativeEnhancedCompaction(messages: readonly Message[]): string {
  const text = (content: string | readonly { readonly type: string; readonly text?: string }[]) =>
    typeof content === 'string'
      ? content
      : content
          .flatMap((part) => (part.type === 'text' && part.text !== undefined ? [part.text] : []))
          .join('\n');
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const value = text(message.content);
      if (value.length) parts.push(`[User]: ${value}`);
    } else if (message.role === 'assistant') {
      const values = message.content.flatMap((part) => (part.type === 'text' ? [part.text] : []));
      const calls = message.content.flatMap((part) =>
        part.type === 'toolCall'
          ? [
              `${part.name}(${Object.entries(part.arguments)
                .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
                .join(', ')})`,
            ]
          : [],
      );
      if (values.length) parts.push(`[Assistant]: ${values.join('\n')}`);
      if (calls.length) parts.push(`[Assistant tool calls]: ${calls.join('; ')}`);
    } else if (message.role === 'toolResult') {
      const value = text(message.content);
      if (value.length)
        parts.push(
          `[Tool result]: ${value.length <= 2000 ? value : `${value.slice(0, 2000)}\n\n[... ${value.length - 2000} more characters truncated]`}`,
        );
    }
  }
  return parts.join('\n\n');
}

export function projectNativeEnhancedCompaction(
  context: ModelContext,
  view: ContextView,
  firstKept: number,
  visibilities: readonly NativeEnhancedConversationVisibility[],
): ModelContext {
  const cut = view.entries.findIndex((entry) => Number(entry.id) === firstKept);
  if (cut < 0) throw new Error('native-enhanced-context-compaction-cut-unavailable');
  const prefixIds = new Set(view.entries.slice(0, cut).map((entry) => Number(entry.id)));
  if (
    !visibilities.some((visibility) =>
      visibility.privateEntries.some((entry) => prefixIds.has(entry.entryId)),
    )
  )
    return context;
  const prefix = (actual: ContextView) => {
    const included = new Set(
      actual.contributions.flatMap((messages, index) =>
        prefixIds.has(Number(actual.entries[index].id)) ? [...messages] : [],
      ),
    );
    return actual.messages.filter((message) => included.has(message));
  };
  const source = `<conversation>\n${serializeNativeEnhancedCompaction(prefix(view))}\n</conversation>\n\n`;
  const message = context.messages[1];
  if (
    context.messages.length !== 2 ||
    context.messages[0].role !== 'system' ||
    message?.role !== 'user' ||
    !Array.isArray(message.content) ||
    message.content.length !== 1 ||
    message.content[0].type !== 'text' ||
    !message.content[0].text.startsWith(source)
  )
    throw new Error('native-enhanced-context-compaction-source-mismatch');
  const filtered = visibilities.reduce(
    (current, visibility) => filterNativeEnhancedConversationContext(current, visibility),
    view,
  );
  const content = `<conversation>\n${serializeNativeEnhancedCompaction(prefix(filtered))}\n</conversation>\n\n${message.content[0].text.slice(source.length)}`;
  return {
    ...context,
    messages: [context.messages[0], { ...message, content: [{ type: 'text', text: content }] }],
  };
}
