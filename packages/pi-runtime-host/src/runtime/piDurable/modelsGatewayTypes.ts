/**
 * Pure transcript-to-wire mapping, diagnostic constants, and stream emitter extracted from
 * `runtime/piDurable/modelsGateway.ts` (blueprint §2.2 G5 #37) so `runtime/cliBridge/nativeExternalTurn.ts`
 * has zero cycle with `modelsGateway.ts`.
 */
import type {
  AnyModel,
  AssistantMessage,
  AssistantMessageDiagnostic,
  AssistantMessageEventStream,
  ImageContent,
  Message,
  SystemMessage,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
  ToolResultMessage,
  Usage,
} from '@earendil-works/pi-ai';
import type { CliGenerationMessage, GenerationPart } from '@closure/shared-contracts';
import { imageContentToGenerationPart } from './nativeGenerationTransport';

export const PI_FALLBACK_DIAGNOSTIC_TYPE = 'closure.fallback';
/** Diagnostics marker for unknown wire usage facts. */
export const PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE = 'closure.usage-unknown';
export const PI_STREAM_REPLACED_DIAGNOSTIC_TYPE = 'closure.stream-replaced';

export interface StreamReplacementNotice {
  readonly stage?: 'l1-same-model' | 'l2-tavern' | 'l3-fallback';
  readonly reason?: string;
  readonly attempt?: number;
  readonly maxAttempts?: number;
}

export interface StreamEmitter {
  /** Growing partial message mutated in place per pi-ai convention. */
  readonly partial: AssistantMessage;
  emitStart(): void;
  emitThinkingDelta(delta: string): void;
  emitTextDelta(delta: string): void;
  emitToolDelta(name: string | undefined, delta: string): void;
  resetForStreamReplacement(notice?: StreamReplacementNotice): void;
  finish(message: AssistantMessage): void;
  fail(
    reason: 'error' | 'aborted',
    error: unknown,
    diagnostics?: AssistantMessageDiagnostic[],
    native?: AssistantMessage,
  ): void;
}

function systemContentText(content: SystemMessage['content']): string {
  if (typeof content === 'string') return content;
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

function renderFoldedSystemText(
  contentParts: readonly string[],
  sections: ReadonlyMap<string, string>,
): string {
  const base = contentParts.join('\n\n');
  if (sections.size === 0) return base;
  const renderedSections = [...sections.entries()].map(
    ([name, value]) => `<section name="${name}">\n${value}\n</section>`,
  );
  return `${base}\n${renderedSections.join('\n')}`;
}

export function mapTranscriptToWire(
  messages: readonly Message[],
  options?: { preserveToolFacts?: true },
): {
  wireMessages: CliGenerationMessage[];
  tools: Tool[];
  removedTools: ReadonlySet<string>;
} {
  const bodyMessages: CliGenerationMessage[] = [];
  const systemContentParts: string[] = [];
  const systemSections = new Map<string, string>();
  const tools = new Map<string, Tool>();
  const removedTools = new Set<string>();
  for (const message of messages) {
    if (message.role === 'system') {
      const partText = systemContentText(message.content);
      if (partText.length > 0) systemContentParts.push(partText);
      if (message.sections !== undefined) {
        for (const [name, value] of Object.entries(message.sections)) {
          if (value === null) {
            systemSections.delete(name);
          } else if (typeof value === 'string') {
            systemSections.set(name, value);
          }
        }
      }
      if (message.toolsRemoved !== undefined) {
        for (const ref of message.toolsRemoved) {
          tools.delete(ref.name);
          removedTools.add(ref.name);
        }
      }
      if (message.toolsAdded !== undefined) {
        for (const tool of message.toolsAdded) {
          tools.set(tool.name, tool);
          removedTools.delete(tool.name);
        }
      }
      continue;
    }
    if (message.role === 'user') {
      if (typeof message.content === 'string') {
        bodyMessages.push({ role: 'user', content: message.content });
        continue;
      }
      const parts: GenerationPart[] = message.content.map((part) =>
        part.type === 'text'
          ? { type: 'text' as const, text: part.text }
          : imageContentToGenerationPart(part as ImageContent),
      );
      if (parts.length === 0) continue;
      bodyMessages.push({ role: 'user', content: parts });
      continue;
    }
    if (message.role === 'assistant') {
      let text = '';
      let reasoning = '';
      const signatures = new Set<string>();
      const toolCalls: { id: string; name: string; arguments: string }[] = [];
      for (const part of message.content) {
        if (part.type === 'text') text += part.text;
        else if (part.type === 'thinking') {
          reasoning += (reasoning.length > 0 ? '\n\n' : '') + part.thinking;
          if (part.thinkingSignature !== undefined && part.thinkingSignature !== '')
            signatures.add(part.thinkingSignature);
        } else {
          toolCalls.push({
            id: part.id,
            name: part.name,
            arguments: JSON.stringify(part.arguments),
          });
        }
      }
      bodyMessages.push({
        role: 'assistant',
        content: text,
        ...(options?.preserveToolFacts
          ? {
              stopReason: message.stopReason,
              isError: message.stopReason === 'error' || message.stopReason === 'aborted',
              ...(message.diagnostics?.some((item) => item.type === 'closure.external-usage')
                ? {
                    metadata: message.diagnostics.find(
                      (item) => item.type === 'closure.external-usage',
                    )?.details,
                  }
                : {}),
            }
          : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
        ...(signatures.size === 1 ? { reasoningSignature: [...signatures][0] } : {}),
      });
      continue;
    }
    const tool = message as ToolResultMessage;
    const content = tool.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    const hasNonTextParts = tool.content.some((part) => part.type !== 'text');
    bodyMessages.push({
      role: 'tool',
      toolCallId: tool.toolCallId,
      content,
      ...(options?.preserveToolFacts
        ? {
            isError: tool.isError,
            ...(tool.details !== undefined ? { metadata: tool.details } : {}),
            ...(hasNonTextParts ? { parts: structuredClone(tool.content) } : {}),
          }
        : {}),
    });
  }
  const foldedSystemText = renderFoldedSystemText(systemContentParts, systemSections);
  const wireMessages: CliGenerationMessage[] =
    foldedSystemText.length > 0
      ? [{ role: 'system', content: foldedSystemText }, ...bodyMessages]
      : bodyMessages;
  return { wireMessages, tools: [...tools.values()], removedTools };
}

export function zeroCost(): Usage['cost'] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

export function zeroUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: zeroCost() };
}

export function errorMessageOf(
  model: AnyModel,
  reason: 'error' | 'aborted',
  error: unknown,
): AssistantMessage {
  const message = error instanceof Error ? error.message : String(error);
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroUsage(),
    stopReason: reason,
    ...(reason === 'error' ? { errorMessage: message } : {}),
    timestamp: Date.now(),
  };
}

export function createEmitter(out: AssistantMessageEventStream, model: AnyModel): StreamEmitter {
  const partial: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroUsage(),
    stopReason: 'pending',
    timestamp: Date.now(),
  };
  let started = false;
  let openChannel: 'thinking' | 'text' | 'tool' | undefined;
  let openIndex = -1;
  const ensureStarted = () => {
    if (!started) {
      started = true;
      out.push({ type: 'start', partial });
    }
  };
  const openBlock = (channel: 'thinking' | 'text' | 'tool'): number => {
    const index = partial.content.length;
    if (channel === 'thinking') {
      partial.content.push({ type: 'thinking', thinking: '' });
      out.push({ type: 'thinking_start', contentIndex: index, partial });
    } else if (channel === 'text') {
      partial.content.push({ type: 'text', text: '' });
      out.push({ type: 'text_start', contentIndex: index, partial });
    } else {
      partial.content.push({ type: 'toolCall', id: '', name: '', arguments: {} });
      out.push({ type: 'toolcall_start', contentIndex: index, partial });
    }
    openChannel = channel;
    openIndex = index;
    return index;
  };
  const closeOpenBlock = () => {
    if (openChannel !== undefined) {
      const block = partial.content[openIndex];
      if (block.type === 'thinking') {
        out.push({
          type: 'thinking_end',
          contentIndex: openIndex,
          content: block.thinking,
          partial,
        });
      } else if (block.type === 'text') {
        out.push({ type: 'text_end', contentIndex: openIndex, content: block.text, partial });
      } else {
        out.push({ type: 'toolcall_end', contentIndex: openIndex, toolCall: block, partial });
      }
      openChannel = undefined;
      openIndex = -1;
    }
  };
  return {
    partial,
    emitStart: ensureStarted,
    emitThinkingDelta(delta: string) {
      ensureStarted();
      if (openChannel !== 'thinking') {
        closeOpenBlock();
        openBlock('thinking');
      }
      const block = partial.content[openIndex] as ThinkingContent;
      block.thinking += delta;
      out.push({ type: 'thinking_delta', contentIndex: openIndex, delta, partial });
    },
    emitTextDelta(delta: string) {
      ensureStarted();
      if (openChannel !== 'text') {
        closeOpenBlock();
        openBlock('text');
      }
      const block = partial.content[openIndex] as TextContent;
      block.text += delta;
      out.push({ type: 'text_delta', contentIndex: openIndex, delta, partial });
    },
    emitToolDelta(name: string | undefined, delta: string) {
      ensureStarted();
      if (
        openChannel !== 'tool' ||
        (name !== undefined && (partial.content[openIndex] as ToolCall).name !== name)
      ) {
        closeOpenBlock();
        openBlock('tool');
        if (name !== undefined) (partial.content[openIndex] as ToolCall).name = name;
      }
      const block = partial.content[openIndex] as ToolCall & { __argsBuffer?: string };
      block.__argsBuffer = (block.__argsBuffer ?? '') + delta;
      out.push({ type: 'toolcall_delta', contentIndex: openIndex, delta, partial });
    },
    resetForStreamReplacement(notice?: StreamReplacementNotice) {
      closeOpenBlock();
      partial.content = [];
      partial.stopReason = 'pending';
      partial.timestamp = Date.now();
      if (notice) {
        partial.diagnostics = [
          ...(partial.diagnostics ?? []),
          {
            type: PI_STREAM_REPLACED_DIAGNOSTIC_TYPE,
            timestamp: partial.timestamp,
            details: { ...notice },
          },
        ];
      }
      started = true;
      out.push({ type: 'start', partial });
    },
    finish(message: AssistantMessage) {
      ensureStarted();
      closeOpenBlock();
      out.push({
        type: 'done',
        reason:
          message.stopReason === 'toolUse'
            ? 'toolUse'
            : message.stopReason === 'length'
              ? 'length'
              : 'stop',
        message,
      });
    },
    fail(
      reason: 'error' | 'aborted',
      error: unknown,
      diagnostics?: AssistantMessageDiagnostic[],
      native?: AssistantMessage,
    ) {
      ensureStarted();
      const message =
        native !== undefined
          ? {
              ...native,
              stopReason: reason,
              errorMessage: error instanceof Error ? error.message : String(error),
            }
          : errorMessageOf(model, reason, error);
      if (diagnostics !== undefined && diagnostics.length > 0)
        message.diagnostics = [...(message.diagnostics ?? []), ...diagnostics];
      out.push({ type: 'error', reason, error: message });
    },
  };
}
