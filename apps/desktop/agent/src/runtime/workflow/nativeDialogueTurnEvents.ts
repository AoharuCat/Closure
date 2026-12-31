import { logger } from '../../logger';
import {
  sanitizeProtocolPlaceholderChunk,
  stripProtocolPlaceholderTags,
  type PiNativeTurnEvent,
} from '@closure/shared-contracts';
import { type SessionMessage } from '../../types';
import { clearColdStartSkillDedupOnCompaction } from './coldStartRouting';
import { persistSession } from './eventsAndGuards';
import { persistSessionTranscriptIfPresent } from './nativeDialogueGateHelpers';
import type { NativeDialogueTurnArgs } from './types/runtimeOptionsAndLeaderTypes';
import type { createAgentPathologyGuards } from '../agentPathologyGuards';
import type { getSharedRuntimeThreePointTrace } from './runtimeThreePointTrace';

export function createNativeDialogueEventHandler(input: {
  args: NativeDialogueTurnArgs;
  projected: SessionMessage[];
  pathologyGuards: ReturnType<typeof createAgentPathologyGuards>;
  threePointTrace: ReturnType<typeof getSharedRuntimeThreePointTrace>;
  presentedResult: () => boolean;
  markPathologyConvergence: (note?: string) => void;
}) {
  const {
    args,
    projected,
    pathologyGuards,
    threePointTrace,
    presentedResult,
    markPathologyConvergence,
  } = input;

  let assistantRounds = 0;
  let unpresentedAssistant: SessionMessage | undefined;
  let streamedAssistant: SessionMessage | undefined;
  let pendingPlaceholderBuffer = '';

  const publishAbortedPartial = (): void => {
    const leftover = pendingPlaceholderBuffer;
    pendingPlaceholderBuffer = '';
    const partial = streamedAssistant ?? unpresentedAssistant;
    if (!partial) return;
    partial.content = stripProtocolPlaceholderTags(partial.content + leftover);
    if (!partial.content && !partial.reasoning) return;
    // Observed deltas survive interruption for the author, without inventing a committed native entry.
    partial.kind = 'aborted_partial';
    projected.push(partial);
    args.onLaneMessage(partial);
    streamedAssistant = undefined;
    unpresentedAssistant = undefined;
  };

  const projectEnhancedAnswer = (): void => {
    if (!unpresentedAssistant) return;
    unpresentedAssistant.content = stripProtocolPlaceholderTags(unpresentedAssistant.content);
    projected.push(unpresentedAssistant);
    args.onLaneMessage(unpresentedAssistant);
    unpresentedAssistant = undefined;
  };

  const onEvent = (event: PiNativeTurnEvent): void => {
    // Late native facts remain in native accounting; cancellation cannot revive a business answer.
    if (args.abort.aborted) return;
    if (event.kind === 'model_selected') return args.onModelSelected?.({ ...event.modelRef });
    if (event.kind === 'assistant_start') {
      pendingPlaceholderBuffer = '';
      streamedAssistant = {
        id: event.messageId,
        role: 'assistant',
        content: '',
        createdAt: Date.now(),
      };
      return;
    }
    if (event.kind === 'delta') {
      if (streamedAssistant?.id !== event.messageId) {
        pendingPlaceholderBuffer = '';
        streamedAssistant = {
          id: event.messageId,
          role: 'assistant',
          content: '',
          createdAt: Date.now(),
        };
      }
      if (event.field === 'text') {
        const { emit, nextBuffer } = sanitizeProtocolPlaceholderChunk(
          pendingPlaceholderBuffer,
          event.text,
        );
        pendingPlaceholderBuffer = nextBuffer;
        if (!emit) return;
        streamedAssistant.content += emit;
        args.sendEvent?.({
          type: 'delta',
          data: { messageId: event.messageId, channel: event.field, delta: emit },
        });
      } else {
        streamedAssistant.reasoning = (streamedAssistant.reasoning ?? '') + event.text;
        args.sendEvent?.({
          type: 'delta',
          data: { messageId: event.messageId, channel: event.field, delta: event.text },
        });
      }
      return;
    }
    if (event.kind === 'assistant') {
      assistantRounds += 1;
      pendingPlaceholderBuffer = '';
      const sanitizedText = stripProtocolPlaceholderTags(event.text);
      const textRep = pathologyGuards.textRepetition.check(sanitizedText);
      if (textRep.status === 'repetition_detected') {
        markPathologyConvergence(textRep.message);
        logger.warn(
          { sessionId: args.sessionId, similarity: textRep.similarity, reason: textRep.reason },
          'agent pathology guard detected text repetition',
        );
      }
      const msg: SessionMessage = {
        id: streamedAssistant?.id ?? event.messageId,
        nativeEntryId: event.nativeEntryId,
        role: 'assistant',
        content: sanitizedText,
        ...(event.toolCalls.length > 0
          ? {
              toolCalls: event.toolCalls.map((tc) => ({
                id: tc.id,
                name: tc.name,
                arguments: tc.arguments,
              })),
            }
          : {}),
        createdAt: Date.now(),
        ...(event.reasoning !== undefined ? { reasoning: event.reasoning } : {}),
        ...(event.reasoningSignature !== undefined
          ? { reasoningSignature: event.reasoningSignature }
          : {}),
        ...(event.modelRef !== undefined
          ? {
              generatedBy: {
                keyId: event.modelRef.keyId,
                modelId: event.modelRef.modelId,
                ...(event.modelIdentity
                  ? { reportedModelIds: event.modelIdentity.reportedModelIds }
                  : {}),
              },
            }
          : {}),
        ...(event.usage !== undefined ? { usage: event.usage } : {}),
        ...(event.timing !== undefined ? { timing: event.timing } : {}),
      };
      streamedAssistant = undefined;
      if (args.requirePresentResult && !presentedResult() && event.toolCalls.length === 0) {
        unpresentedAssistant = msg;
        return;
      }
      projected.push(msg);
      args.onLaneMessage(msg);
      return;
    }
    if (event.kind === 'tool') {
      const msg: SessionMessage = {
        id: event.nativeEntryId,
        nativeEntryId: event.nativeEntryId,
        role: 'tool',
        content: event.output,
        toolResults: [
          {
            toolCallId: event.callId,
            toolName: event.toolName,
            output: event.output,
            ...(event.isError ? ({ isError: true } as object) : {}),
            ...(event.metadata !== undefined ? { metadata: event.metadata } : {}),
          },
        ],
        createdAt: Date.now(),
      };
      if (event.toolName === 'present_result' && !event.isError) {
        const ownerAssistant = [...projected]
          .reverse()
          .find((m) => m.role === 'assistant' && m.toolCalls?.some((tc) => tc.id === event.callId));
        if (ownerAssistant && ownerAssistant.content.trim().length === 0) {
          const metaSummary = (event.metadata?.presentResult as { summary?: unknown } | undefined)
            ?.summary;
          let fallbackSummary =
            typeof metaSummary === 'string' && metaSummary.trim().length > 0
              ? metaSummary.trim()
              : undefined;
          if (!fallbackSummary) {
            const rawArgs = ownerAssistant.toolCalls?.find(
              (tc) => tc.id === event.callId,
            )?.arguments;
            if (typeof rawArgs === 'string') {
              try {
                const parsed = JSON.parse(rawArgs) as { summary?: unknown };
                if (typeof parsed?.summary === 'string' && parsed.summary.trim().length > 0)
                  fallbackSummary = parsed.summary.trim();
              } catch {
                /* malformed JSON */
              }
            }
          }
          if (fallbackSummary) {
            ownerAssistant.content = fallbackSummary;
            persistSession(args.session);
            const {
              id,
              content,
              toolCalls,
              nativeEntryId,
              generatedBy,
              kind,
              reasoning,
              batchId,
              batchKind,
              usage,
              timing,
            } = ownerAssistant;
            args.sendEvent?.({
              type: 'assistant',
              data: {
                id,
                content,
                toolCalls,
                ...(nativeEntryId !== undefined ? { nativeEntryId } : {}),
                ...(generatedBy !== undefined ? { generatedBy } : {}),
                ...(kind ? { kind } : {}),
                ...(reasoning !== undefined ? { reasoning } : {}),
                ...(batchId !== undefined ? { batchId } : {}),
                ...(batchKind !== undefined ? { batchKind } : {}),
                ...(usage !== undefined ? { usage } : {}),
                ...(timing !== undefined ? { timing } : {}),
              },
            });
          }
        }
      }
      projected.push(msg);
      args.onLaneMessage(msg);
      threePointTrace.recordReceiptPersisted(`${args.sessionId}:${event.callId}`, {
        outcome: event.isError ? 'error' : 'ok',
      });
      return;
    }
    if (event.kind === 'model_fallback') {
      const { from, to, reason, attempt } = event;
      args.sendEvent?.({ type: 'model-fallback', data: { from, to, reason, attempt } });
    } else if (event.kind === 'model_retry') {
      args.sendEvent?.({ type: 'model_retry', data: event.retry });
    } else if (event.kind === 'stream_replaced' || event.kind === 'turn_rollback') {
      pendingPlaceholderBuffer = '';
      streamedAssistant = undefined;
      unpresentedAssistant = undefined;
      if (event.kind === 'turn_rollback') {
        const ids = new Set(event.rollbackEntryIds);
        const hit = (m: SessionMessage) =>
          (m.nativeEntryId !== undefined && ids.has(m.nativeEntryId)) ||
          ids.has(m.id) ||
          (m.id.startsWith('pi@') && ids.has(m.id.slice(3)));
        for (let i = projected.length - 1; i >= 0; i -= 1) {
          if (!hit(projected[i]!)) continue;
          if (projected[i]!.role === 'assistant' && assistantRounds > 0) assistantRounds -= 1;
          projected.splice(i, 1);
        }
        const prevLen = args.session.messages.length;
        args.session.messages = args.session.messages.filter((m) => !hit(m));
        if (args.session.messages.length !== prevLen) {
          persistSessionTranscriptIfPresent(
            args.session,
            'turn_rollback: failed to persist trimmed transcript',
          );
        }
        const { kind: _k, ...data } = event;
        args.sendEvent?.({ type: 'turn_rollback', data });
      } else {
        const { kind: _k, ...data } = event;
        args.sendEvent?.({ type: 'stream_replaced', data });
      }
    } else if (event.kind === 'compaction') {
      if (event.compactedCount > 0 && clearColdStartSkillDedupOnCompaction(args.session))
        persistSession(args.session);
      args.sendEvent?.({ type: 'compaction', data: { compactedCount: event.compactedCount } });
    } else if (event.kind === 'context_usage') {
      const { kind: _kind, ...data } = event;
      args.sendEvent?.({ type: 'context-usage', data });
    } else if (event.kind === 'run_phase') {
      args.sendEvent?.({ type: 'run_phase', data: event.phase });
    }
  };

  return {
    onEvent,
    publishAbortedPartial,
    projectEnhancedAnswer,
    getAssistantRounds: () => assistantRounds,
    getPartialContent: () =>
      streamedAssistant?.content ||
      unpresentedAssistant?.content ||
      [...projected]
        .reverse()
        .find((message) => message.role === 'assistant' && message.content.trim())?.content ||
      '',
    findProjectedAssistant: (sourceMessageId: string) =>
      projected.find(
        (message) =>
          message.role === 'assistant' &&
          (message.nativeEntryId === sourceMessageId || message.id === sourceMessageId),
      ) ??
      (streamedAssistant &&
      (streamedAssistant.nativeEntryId === sourceMessageId ||
        streamedAssistant.id === sourceMessageId)
        ? streamedAssistant
        : undefined),
  };
}
