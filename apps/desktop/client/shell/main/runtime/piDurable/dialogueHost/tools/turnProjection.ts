import {
  currentModelRetryObserver,
  notifyModelRetryEvent,
} from '@closure/shell-core/model/modelRetryContext';
import {
  emitConversationRunPhase,
  registerConversationRuntimeSink,
} from '@closure/shell-core/model/runPhaseContext';
import { EXTERNAL_USAGE } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import { computeStepTiming } from '../../../cocreationRuntimeHooks';
import {
  PI_FALLBACK_DIAGNOSTIC_TYPE,
  PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE,
  realKeyIdOf,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { filterNativeEnhancedConversationHistory } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import {
  compactTurnControlsPayload,
  stagePendingPiBlobs,
} from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import { reportedModelIdentityOf } from '@closure/pi-runtime-host/runtime/piDurable/providerIdentity';
import { createLiveCompactionProjection } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/compactionProjection';
import {
  createProjectionRefusalObserver,
  recordCommittedToolResultOnHost,
} from '../preWriteCheckpoint';
import { type ProjectHostState, TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { DEFAULT_TRANSIENT_MAX_RETRIES } from '@closure/model-protocols';
import {
  classifyModelRetryReasonCode,
  type ModelRef,
  type ModelRetryStatusEvent,
  type PiAuthorityBinding,
  type PiNativeTurnEvent,
  type PiNativeUsage,
} from '@closure/shared-contracts';
import type {
  AssistantMessage,
  SystemMessage,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from '@earendil-works/pi-ai';
import type {
  ConversationId,
  ConversationWatch,
  EntryRecord,
  LiveState,
} from '@earendil-works/pi-durable';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';

const NATIVE_OVERFLOW_COMPACTION_AUDIT_ERROR_RE =
  /(?:request_too_large\s*:.*native\s+compaction\s+required|cli-acp-input-transfer-unqualified|cli-acp-context-reset)/i;

/**
 * Matches synthetic empty `assistant` error audit entries injected solely to
 * trigger PiDurable native overflow compaction (e.g. `nativeExternalTurn.emitContextOverflow`).
 * Live projection skips emitting these intermediate audit records to `.jsonl`/UI
 * without touching PiDurable's native entries, compaction flow, or genuine terminal failures.
 */
export function isNativeOverflowCompactionAuditMessage(
  message: Pick<AssistantMessage, 'role' | 'stopReason' | 'content' | 'errorMessage'> | undefined,
): boolean {
  if (!message || message.role !== 'assistant') return false;
  if (message.stopReason !== 'error') return false;
  if (!Array.isArray(message.content) || message.content.length !== 0) return false;
  if (typeof message.errorMessage !== 'string' || message.errorMessage.trim().length === 0)
    return false;
  return NATIVE_OVERFLOW_COMPACTION_AUDIT_ERROR_RE.test(message.errorMessage);
}

export function createTurnProjection(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  deps: { stepRequestStartMs: Map<string, number> },
) {
  const { actor, externalTurns, log, now, projectPath, toolOriginalRequests } = kernel;
  const {
    enhancedConversationIntakes,
    enhancedConversationService,
    isNativeSafetyRefusalAssistantMessage,
    safetyRefusalFallbackConversations,
  } = enhanced;
  const { stepRequestStartMs } = deps;
  const issueAuthority = async (
    host: ProjectHostState,
    conversationId: string,
    input: {
      permissionMode: string;
      role?: string;
      media?: readonly string[];
      modelProvider: string;
      modelId: string;
      /** D2-I01：本轮输入时点的源修订族——签入权威行；在途宿主侧推进 = 下一物理请求 stale。 */
      revisions?: Record<string, string>;
    },
  ): Promise<PiAuthorityBinding | undefined> => {
    // 排队版合一签发（issue + inputRevision bump 单事务）：executeTurn 异步宿主上下文
    // 撞在途 async facade 事务时 FIFO 串行而非把 would-block 当 typed 失败（2026-10-06
    // run-budget 伴随修复；调用点的独立 bumpInputRevision 已并入，勿重复 bump）。
    // Deduplicate `closure.turn-controls` `toolManifest` into `closure_pi_blobs`
    // (staged synchronously and flushed atomically inside `issueTurnAuthorityQueued`'s single tx)
    // and update `input.revisions` in place so authority, bindings, and `host.admittedFacts`
    // share the exact same compact string.
    const rawTurnControls = input.revisions?.[TURN_CONTROLS_REVISION];
    if (typeof rawTurnControls === 'string') {
      const packed = compactTurnControlsPayload(rawTurnControls);
      if (packed.blobs.length > 0) {
        stagePendingPiBlobs(host.runtime.adapter, packed.blobs);
        input.revisions![TURN_CONTROLS_REVISION] = packed.compactedJson;
      }
    }
    return host.runtime.authority.issueTurnAuthorityQueued({
      scope: 'conversation',
      scopeId: conversationId,
      actor,
      projectPath,
      // 权限模式作为行记录的限制面（当前 D1 检查路径比较 actor/project/model；
      // permissions 是审计 + 后续 leaf 检查的声明事实，不构成绕过面）。
      permissions: [input.permissionMode],
      ...(input.role !== undefined ? { role: input.role } : {}),
      model: { provider: input.modelProvider, modelId: input.modelId },
      ...(input.media !== undefined ? { media: { allowed: [...input.media] } } : {}),
      ...(input.revisions !== undefined ? { revisions: input.revisions } : {}),
    });
  };

  // ── 事件投影（native 是唯一原文；本投影只做业务转发）──
  const projectUsage = (usage: AssistantMessage['usage'] | undefined): PiNativeUsage | undefined =>
    usage === undefined
      ? undefined
      : {
          promptTokens: usage.input,
          completionTokens: usage.output,
          totalTokens: usage.totalTokens,
          ...(usage.reasoning !== undefined ? { thinkingTokens: usage.reasoning } : {}),
          ...(usage.cacheRead > 0 ? { cacheReadTokens: usage.cacheRead } : {}),
          ...(usage.cacheWrite > 0 ? { cacheWriteTokens: usage.cacheWrite } : {}),
        };

  const projectAssistantUsage = (message: AssistantMessage): PiNativeUsage | undefined => {
    const external = message.diagnostics?.find((item) => item.type === EXTERNAL_USAGE);
    if (external) return (external.details as { usage?: PiNativeUsage } | undefined)?.usage;
    if (message.diagnostics?.some((item) => item.type === PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE))
      return undefined;
    return projectUsage(message.usage);
  };

  const projectionModelRef = (provider: string, modelId: string): ModelRef => ({
    keyId: realKeyIdOf(provider),
    modelId,
  });

  const startProjection = (
    host: ProjectHostState,
    conversationId: string,
    onEvent: (event: PiNativeTurnEvent) => void,
  ): { ready: Promise<void>; stop: () => Promise<void> } => {
    let watch: ConversationWatch | undefined;
    let stopped = false;
    let streamMessageId: string | undefined;
    let activeGenKey: string | undefined;
    let streamStartedAtMs: number | undefined;
    let firstNonEmptyDeltaAtMs: number | undefined;
    let lastRetryEmitKey: string | undefined;
    const capturedRetryObserver = currentModelRetryObserver();
    const unregisterRuntimeSink = registerConversationRuntimeSink(conversationId, onEvent);
    const compactionProjection = createLiveCompactionProjection({
      conversationId,
      now,
      onEvent,
      readCompactedEntryCount: async (summaryEntryId) => {
        const row = await host.runtime.adapter.get<{ source_entry_ids_json: string }>(
          'SELECT source_entry_ids_json FROM closure_pi_compaction WHERE conversation_id = ? AND summary_entry_id = ? LIMIT 1',
          conversationId,
          summaryEntryId,
        );
        const parsed: unknown = row?.source_entry_ids_json
          ? JSON.parse(row.source_entry_ids_json)
          : undefined;
        return Array.isArray(parsed) && parsed.length > 0 ? parsed.length : 1;
      },
    });
    const observedBlocks = new Map<number, { field: 'text' | 'reasoning'; text: string }>();
    const clearStreamState = (): void => {
      streamMessageId = undefined;
      activeGenKey = undefined;
      streamStartedAtMs = undefined;
      firstNonEmptyDeltaAtMs = undefined;
      stepRequestStartMs.delete(conversationId);
      observedBlocks.clear();
    };
    const startFreshStream = (useStepStart: boolean): string => {
      observedBlocks.clear();
      streamStartedAtMs = useStepStart ? (stepRequestStartMs.get(conversationId) ?? now()) : now();
      firstNonEmptyDeltaAtMs = undefined;
      streamMessageId = `pi-stream-${randomUUID()}`;
      return streamMessageId;
    };
    const refusalObserver = createProjectionRefusalObserver({
      host,
      conversationId,
      now,
      onEvent,
      notifyRetry: (retry) => notifyModelRetryEvent(retry, capturedRetryObserver?.onRetry),
      clearStreamState,
      resetStreamForReplacement: () => startFreshStream(false),
    });
    const hasNonAppendReset = (message: AssistantMessage): boolean => {
      if (observedBlocks.size === 0) return false;
      for (const idx of observedBlocks.keys()) {
        if (idx >= message.content.length) return true;
      }
      for (let i = 0; i < message.content.length; i += 1) {
        const block = message.content[i]!;
        if (block.type === 'toolCall') {
          if (observedBlocks.has(i)) return true;
          continue;
        }
        const previous = observedBlocks.get(i);
        if (!previous) continue;
        const field = block.type === 'text' ? 'text' : 'reasoning';
        const text = block.type === 'text' ? block.text : block.thinking;
        if (previous.field !== field || !text.startsWith(previous.text)) return true;
      }
      return false;
    };
    const emitBlock = (contentIndex: number, block: AssistantMessage['content'][number]): void => {
      if (streamMessageId === undefined || block.type === 'toolCall') return;
      const field = block.type === 'text' ? 'text' : 'reasoning';
      const text = block.type === 'text' ? block.text : block.thinking;
      const previous = observedBlocks.get(contentIndex);
      const delta = text.slice(previous?.text.length ?? 0);
      observedBlocks.set(contentIndex, { field, text });
      if (delta) {
        if (firstNonEmptyDeltaAtMs === undefined) firstNonEmptyDeltaAtMs = now();
        onEvent({ kind: 'delta', messageId: streamMessageId, field, text: delta });
      }
    };
    const emitSnapshot = (message: AssistantMessage): void => {
      if (streamMessageId !== undefined && hasNonAppendReset(message)) {
        log(
          `pi dialogue host: resetting stream on non-append partial snapshot for ${conversationId}`,
        );
        onEvent({ kind: 'assistant_start', messageId: startFreshStream(false) });
      }
      message.content.forEach((block, index) => emitBlock(index, block));
    };

    const projectCommittedEntry = async (
      entry: EntryRecord,
      suppressDeltas: boolean,
    ): Promise<void> => {
      if (await compactionProjection.handleCommittedEntry(entry)) return;
      if (refusalObserver.handleCommittedEntry(entry)) return;
      const rawMessage = entry.model?.[0] as
        | AssistantMessage
        | UserMessage
        | SystemMessage
        | ToolResultMessage
        | undefined;
      if (rawMessage === undefined) return;
      if (rawMessage.role === 'toolResult') {
        const result = rawMessage;
        recordCommittedToolResultOnHost(
          host,
          conversationId,
          Number(entry.id),
          result.toolCallId,
          result.toolName,
        );
        const occurrence = host.occurrenceByCall.get(conversationId)?.get(String(entry.byTaskId));
        const output = result.content
          .map((part) => (part.type === 'text' ? (part as TextContent).text : ''))
          .join('');
        onEvent({
          kind: 'tool',
          messageId: occurrence?.sourceMessageId ?? `pi@${entry.id}`,
          nativeEntryId: String(entry.id),
          callId: result.toolCallId,
          toolName: result.toolName,
          output,
          isError: result.isError === true,
          metadata:
            result.details !== undefined && typeof result.details === 'object'
              ? (result.details as Record<string, unknown>)
              : undefined,
        });
        return;
      }
      if (rawMessage.role !== 'assistant') return;
      if (isNativeOverflowCompactionAuditMessage(rawMessage)) {
        clearStreamState();
        refusalObserver.resetReplaceCounter();
        return;
      }
      if (streamMessageId === undefined) {
        onEvent({ kind: 'assistant_start', messageId: startFreshStream(true) });
        if (!suppressDeltas) emitSnapshot(rawMessage);
      }
      const stepTiming = computeStepTiming({
        startedAtMs: streamStartedAtMs ?? stepRequestStartMs.get(conversationId),
        firstDeltaAtMs: firstNonEmptyDeltaAtMs,
        finishedAtMs: now(),
        messageDurationMs: (rawMessage as { durationMs?: unknown }).durationMs,
      });
      clearStreamState();
      refusalObserver.resetReplaceCounter();
      refusalObserver.syncCommittedAssistantDiagnostics(String(entry.id), rawMessage);
      const visibility = await (await enhancedConversationService(host)).readConversationVisibility(
        conversationId,
      );
      const projected = filterNativeEnhancedConversationHistory([entry], visibility)[0];
      const message = projected?.model?.[0] as
        | AssistantMessage
        | UserMessage
        | SystemMessage
        | undefined;
      if (
        message === undefined ||
        message.role !== 'assistant' ||
        isNativeOverflowCompactionAuditMessage(message) ||
        (safetyRefusalFallbackConversations.has(conversationId) &&
          isNativeSafetyRefusalAssistantMessage(message))
      ) {
        return;
      }
      const messageId = `pi@${entry.id}`;
      let text = '';
      let reasoning = '';
      const signatures = new Set<string>();
      const toolCalls: { id: string; name: string; arguments: string }[] = [];
      for (const part of message.content) {
        if (part.type === 'text') text += part.text;
        else if (part.type === 'thinking') {
          reasoning += (reasoning.length > 0 ? '\n\n' : '') + part.thinking;
          if (part.thinkingSignature !== undefined && part.thinkingSignature !== '') {
            signatures.add(part.thinkingSignature);
          }
        } else {
          toolCalls.push({
            id: part.id,
            name: part.name,
            arguments: JSON.stringify(part.arguments),
          });
        }
      }
      const usage = projectAssistantUsage(message);
      const timing =
        stepTiming ??
        computeStepTiming({
          finishedAtMs: now(),
          messageDurationMs: (message as { durationMs?: unknown }).durationMs,
        });
      const modelIdentity = reportedModelIdentityOf(message);
      const turnRequestId = toolOriginalRequests.get(conversationId);
      onEvent({
        kind: 'assistant',
        messageId,
        nativeEntryId: String(entry.id),
        ...(turnRequestId !== undefined ? { turnRequestId } : {}),
        text,
        reasoning: reasoning.length > 0 ? reasoning : undefined,
        reasoningSignature: signatures.size === 1 ? [...signatures][0] : undefined,
        toolCalls,
        modelRef: projectionModelRef(message.provider, message.model),
        stopReason: message.stopReason,
        modelIdentity,
        ...(usage !== undefined ? { usage } : {}),
        timing,
      } as PiNativeTurnEvent);
      for (const diagnostic of message.diagnostics ?? []) {
        if (diagnostic.type !== PI_FALLBACK_DIAGNOSTIC_TYPE) continue;
        const details = diagnostic.details as
          | {
              from?: { keyId?: string; modelId?: string };
              to?: { keyId?: string; modelId?: string };
              reason?: string;
              attempt?: number;
            }
          | undefined;
        if (!details?.from || !details.to) continue;
        onEvent({
          kind: 'model_fallback',
          from: { keyId: String(details.from.keyId), modelId: String(details.from.modelId) },
          to: { keyId: String(details.to.keyId), modelId: String(details.to.modelId) },
          reason: String(details.reason ?? 'unknown'),
          attempt: Number(details.attempt ?? 0),
        });
      }
    };

    const attach = (async () => {
      const conversation = await host.runtime.harness.conversation(
        Number(conversationId) as ConversationId,
        host.context,
      );
      if (conversation === undefined) throw new Error(`conversation ${conversationId} not found`);
      const handle = await conversation.watch(host.context);
      if (stopped) {
        void handle.stop().catch(() => undefined);
        return;
      }
      watch = handle;
      let lastEntryId = Number(handle.value.entries.at(-1)?.id ?? handle.value.before ?? 0);
      handle.start(async (call) => {
        if (call.kind !== 'value') return;
        const { value } = call;
        const intake = enhancedConversationIntakes.get(conversationId);
        const staged = intake !== undefined;
        const suppressDeltas = staged && intake.streamDeltas !== true;
        for (const entry of value.entries) {
          if (Number(entry.id) <= lastEntryId) continue;
          lastEntryId = Number(entry.id);
          try {
            await projectCommittedEntry(entry, suppressDeltas);
          } catch (err) {
            log(
              `pi dialogue host: projection entry error (${entry.kind}) for ${conversationId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        try {
          const live = value.docs['pi.live'] as LiveState | undefined;
          compactionProjection.observeLiveState(live);
          const gen = live?.generation as
            | {
                attempt?: number;
                retry?: { at?: number; error?: string };
                message?: AssistantMessage;
              }
            | undefined;
          const retryMeta = gen?.retry;
          if (retryMeta && typeof retryMeta.at === 'number') {
            const retryAttempt = Math.max(1, gen?.attempt ?? 1);
            const retryKey = `${live?.run?.taskId ?? 'run'}:${retryAttempt}:${retryMeta.at}`;
            if (retryKey !== lastRetryEmitKey) {
              lastRetryEmitKey = retryKey;
              const retryEvent: ModelRetryStatusEvent = {
                attempt: retryAttempt,
                maxRetries: DEFAULT_TRANSIENT_MAX_RETRIES,
                delayMs: Math.max(0, retryMeta.at - now()),
                nextRetryAt: retryMeta.at,
                reasonCode: classifyModelRetryReasonCode(retryMeta.error ?? ''),
              };
              onEvent({ kind: 'model_retry', retry: retryEvent });
              notifyModelRetryEvent(retryEvent, capturedRetryObserver?.onRetry);
              emitConversationRunPhase(conversationId, { phase: 'retrying', startedAtMs: now() });
            }
          }
          const partial = gen?.message;
          if (partial !== undefined && partial.role === 'assistant') {
            lastRetryEmitKey = undefined;
            const genKey = `${live?.run?.taskId ?? 'run'}:${gen?.attempt ?? 0}`;
            if (streamMessageId === undefined || activeGenKey !== genKey) {
              activeGenKey = genKey;
              refusalObserver.resetReplaceCounter();
              onEvent({ kind: 'assistant_start', messageId: startFreshStream(true) });
            }
            refusalObserver.observePartialDiagnostics(partial, genKey);
            if (!suppressDeltas) emitSnapshot(partial);
          }
        } catch (err) {
          log(
            `pi dialogue host: projection partial error for ${conversationId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    })().catch((err) => {
      log(
        `pi dialogue host: event projection failed for ${conversationId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

    return {
      ready: attach,
      stop: async () => {
        stopped = true;
        unregisterRuntimeSink();
        compactionProjection.stop();
        await watch?.stop().catch(() => undefined);
      },
    };
  };
  return {
    issueAuthority,
    projectAssistantUsage,
    projectionModelRef,
    startProjection,
  };
}
