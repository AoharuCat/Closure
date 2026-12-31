import { filterNativeEnhancedConversationHistory } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import { encodeNativeImageReference } from '@closure/pi-runtime-host/runtime/piDurable/nativeGenerationTransport';
import { IMPORT_API, type ProjectHostState } from '../types/internalHostState';
import type { PiNativeHistoryMessage, PiNativeUserContent } from '@closure/shared-contracts';
import type {
  AssistantMessage,
  SystemMessage,
  TextContent,
  ThinkingContent,
  ToolCall,
  UserMessage,
} from '@earendil-works/pi-ai';
import type { Conversation, EntryDraft } from '@earendil-works/pi-durable';
import { join } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';

export function createHistorySeeding(kernel: HostKernel, enhanced: HostEnhancedAndChapterSupport) {
  const { now, projectPath } = kernel;
  const { enhancedConversationService } = enhanced;
  const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } as const;

  const nativeUserContent = (
    content: PiNativeUserContent,
    parentBusinessId?: string,
  ): UserMessage['content'] =>
    typeof content === 'string'
      ? content
      : content.map((part) =>
          part.type === 'text'
            ? { type: 'text', text: part.text }
            : part.type === 'image'
              ? { type: 'image', data: part.image.b64Json, mimeType: part.image.mimeType }
              : encodeNativeImageReference(part, projectPath, parentBusinessId ?? ''),
        );

  const historyEntryDraft = (
    message: PiNativeHistoryMessage,
    parentBusinessId?: string,
  ): EntryDraft => {
    if (message.role === 'user') {
      return {
        kind: 'pi.user',
        model: [
          {
            role: 'user',
            content: nativeUserContent(message.content, parentBusinessId),
            timestamp: now(),
          },
        ],
      };
    }
    if (message.role === 'assistant') {
      const content: (TextContent | ThinkingContent | ToolCall)[] = [];
      if (message.reasoning !== undefined && message.reasoning.length > 0) {
        content.push({
          type: 'thinking',
          thinking: message.reasoning,
          ...(message.reasoningSignature !== undefined
            ? { thinkingSignature: message.reasoningSignature }
            : {}),
        });
      }
      if (message.content.length > 0) content.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls ?? []) {
        let arguments_: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(call.arguments);
          arguments_ =
            parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : {};
        } catch {
          arguments_ = {};
        }
        content.push({
          type: 'toolCall',
          id: call.id,
          name: call.name,
          arguments: arguments_ as ToolCall['arguments'],
        });
      }
      return {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content,
            api: IMPORT_API,
            provider: 'closure-import',
            model: 'imported',
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: ZERO_COST,
            },
            stopReason: 'stop',
            timestamp: now(),
          },
        ],
      };
    }
    return {
      kind: 'pi.tool-result',
      model: [
        {
          role: 'toolResult',
          toolCallId: message.callId,
          toolName: message.name,
          content: [{ type: 'text', text: message.output }],
          isError: false,
          timestamp: now(),
        },
      ],
    };
  };

  const seedHistory = async (
    host: ProjectHostState,
    conversation: Conversation,
    history: readonly PiNativeHistoryMessage[],
  ): Promise<void> => {
    const mapping = await host.runtime.adapter.get<{ business_id: string }>(
      'SELECT business_id FROM closure_pi_session_map WHERE project_path = ? AND conversation_id = ?',
      projectPath,
      String(conversation.id),
    );
    for (const message of history)
      await conversation.submit(
        { type: 'write', entry: historyEntryDraft(message, mapping?.business_id) },
        host.context,
      );
  };
  /** MR-3 D5（root Correction A2/A1）：会话内已提交轮次不再重复 seed（按单调游标包含匹配；含 toolCalls/reasoning 不跳过）。 */
  const seedHistoryIfMissing = async (
    host: ProjectHostState,
    conversation: Conversation,
    history: readonly PiNativeHistoryMessage[],
  ): Promise<void> => {
    if (history.length === 0) return;
    const turns: { role: 'user' | 'assistant'; content: string }[] = [];
    const page = await conversation.entries({}, 50, undefined, host.context);
    const visibility = await (await enhancedConversationService(host)).readConversationVisibility(
      String(conversation.id),
    );
    for (const entry of filterNativeEnhancedConversationHistory(
      [...page.items].reverse(),
      visibility,
    )) {
      const message = entry.model?.[0] as
        | AssistantMessage
        | UserMessage
        | SystemMessage
        | undefined;
      if (message === undefined) continue;
      if (message.role === 'user') {
        const text =
          typeof message.content === 'string'
            ? message.content
            : message.content
                .map((part) => (part.type === 'text' ? (part as TextContent).text : ''))
                .join('');
        turns.push({ role: 'user', content: text });
      } else if (message.role === 'assistant') {
        turns.push({
          role: 'assistant',
          content: message.content
            .map((part) => (part.type === 'text' ? (part as TextContent).text : ''))
            .join(''),
        });
      }
    }
    let skip = 0;
    let cursor = 0;
    for (; skip < history.length; skip += 1) {
      const message = history[skip];
      if (
        message.role === 'tool' ||
        (message.role === 'assistant' &&
          ((message.toolCalls !== undefined && message.toolCalls.length > 0) ||
            message.reasoning !== undefined))
      ) {
        break;
      }
      let found = -1;
      for (let j = cursor; j < turns.length; j += 1) {
        if (turns[j].role === message.role && turns[j].content === message.content) {
          found = j;
          break;
        }
      }
      if (found === -1) break;
      cursor = found + 1;
    }
    await seedHistory(host, conversation, history.slice(skip));
  };
  return { ZERO_COST, nativeUserContent, seedHistoryIfMissing };
}
