import type {
  InitializeResponse,
  McpServer,
  SessionUpdate,
} from '@agentclientprotocol/sdk/unstable';
import { ProtocolCapabilityError } from '@closure/model-protocols';
import {
  cliObservedBudgetSchema,
  type CliAssistantBatch,
  type CliGenerationMessage,
  type CliToolReply,
  type CliTurnCallbacks,
  type CliTurnCompletion,
  type CliTurnInput,
  type GenerationUsage,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';
import { coerceToolArgumentsByJsonSchema } from '@closure/shared-contracts/agent-tools';
import type { BridgeSessionRecord } from '../../ipc/agyBridge';
import {
  DEFAULT_ACP_PRE_PROMPT_RPC_TIMEOUT_MS,
  notifyAcpApiErrorAttempt,
  withAcpPrePromptRpcTimeout,
} from './antigravityAcpHangGuards';
import {
  AntigravityAcpClient,
  type AcpMultiplexSessionHandle,
  type AntigravityAcpConnectionRouter,
  type AntigravityAcpStreams,
  type DisqualifiedAcpToolCallEvent,
} from './antigravityAcpClient';
import {
  AntigravityAcpExecutorError,
  AntigravityAcpOutputFilter,
  AntigravityAcpSilentError,
  classifyAcpExecutorErrorStage,
  DEFAULT_SLASH_COMMAND_SET,
  isAcpAgentExecutorErrorFrame,
  restoreSlashCommands,
} from './antigravityAcpOutputFilter';
import {
  AntigravityAcpInputTransferError,
  finalizeAcpPromptBlocks,
  prepareAcpPromptPayload,
} from './antigravityAcpPromptBuilder';
import type {
  AntigravityAcpSessionKeepAliveInfo,
  AntigravityAcpTurnOptions,
  AntigravityAcpTurnResult,
} from './antigravityAcpTurnTypes';
import { claudeStructuredOutput } from './claudeCode/structuredOutput';
import type { AcpMcpValidationFailureEvent } from './antigravityAcpMcpHttp';
import { getLogger } from '../../logger';
import { emitCliRunPhase } from './acpPriorityContext';
import type { NativeReleasePhase } from './nativeReleaseGuard';
import {
  addAcpUsage,
  AntigravityAcpContextResetError,
  AntigravityAcpHumanWaitYieldAbortError,
  AntigravityAcpStopError,
  AntigravityAcpStreamIdleTimeoutError,
  AntigravityAcpTerminalParkTimeoutError,
  AntigravityAcpWarmupRefusedError,
  createAcpTerminalParkAckReply,
  DEFAULT_ACP_POST_TEXT_IDLE_TIMEOUT_MS,
  DEFAULT_ACP_PRE_TEXT_IDLE_TIMEOUT_MS,
  DEFAULT_ACP_TERMINAL_PARK_TIMEOUT_MS,
  degradeAcpToolImagesForReply,
  isAcpHumanWaitYieldAbortError,
  parseAcpPromptUsage,
  resolveIdleTimeoutMs,
  resolvePostReasoningIdleTimeoutMs,
  runAcpChunkedSeedRounds,
  runAcpWarmupProbeRounds,
  type AcpStreamIdleTimeoutEvent,
  type AcpStreamIdleTimeoutPhase,
  type AcpWarmupProbePolicy,
  type AntigravityAcpHumanWaitYieldInfo,
} from './antigravityAcpTurnHelpers';

export * from './antigravityAcpTurnHelpers';
export type {
  AntigravityAcpReusedSessionInput,
  AntigravityAcpSessionKeepAliveInfo,
  AntigravityAcpTurnOptions,
  AntigravityAcpTurnResult,
} from './antigravityAcpTurnTypes';
export {
  ACP_AGENT_EXECUTOR_ERROR_PREFIX,
  AntigravityAcpExecutorError,
  AntigravityAcpSilentError,
  classifyAcpExecutorErrorStage,
  isAcpAgentExecutorErrorFrame,
  type AcpExecutorErrorStage,
  type AcpSilentErrorCode,
  type AcpSilentErrorFailureKind,
} from './antigravityAcpOutputFilter';
export {
  ACP_MAX_TEXT_BLOCK_BYTES,
  AntigravityAcpInputTransferError,
  assertQualifiedAcpInputTransfer,
  QUALIFIED_INPUT_TRANSFER_BYTES,
} from './antigravityAcpPromptBuilder';
export { DEFAULT_ACP_PRE_PROMPT_RPC_TIMEOUT_MS } from './antigravityAcpHangGuards';

export type AntigravityAcpNativeDispatch = NonNullable<BridgeSessionRecord['nativeDispatch']>;
const CANCEL_WRITE_TIMEOUT_MS = 1000;
const OCCUPANCY_SHRINK_MIN_DROP_TOKENS = 16_384;
const OCCUPANCY_SHRINK_MAX_RATIO = 0.75;

export type AntigravityAcpTurnRuntimeOptions = AntigravityAcpTurnOptions & {
  readonly warmupProbePolicy?: AcpWarmupProbePolicy;
  readonly onWarmupCompleted?: () => void;
  readonly postReasoningIdleTimeoutMs?: number;
};

/**
 * Single-use ACP turn carrier supporting FIFO-serialized parallel MCP tool dispatch,
 * native input-image ContentBlocks, risk-gated warmup probes, and warm session reuse/keep-alive.
 * Attach `nativeDispatch` only to an owned, authenticated MCP record.
 */
export function createAntigravityAcpTurn(options: AntigravityAcpTurnRuntimeOptions) {
  if (!options.router && !options.streams && !options.reusedSession) {
    throw new Error('acp-spike-transport-required');
  }
  const { input, callbacks, assertCurrent } = options;
  const controller = new AbortController(),
    slotFaultController = new AbortController();
  const signal = AbortSignal.any([input.signal, controller.signal]);
  let text = '',
    reasoning = '',
    hadReasoning = false,
    hadToolCall = false,
    started = false,
    active = false,
    keptAlive = false,
    seedReplayActive = false,
    warmupProbeActive = false,
    seedReplayBytes = 0,
    pendingToolCount = 0,
    visibleRounds = 0,
    occupancyRecalibratePending = false,
    finishAccepted = false,
    queueDraining = false,
    drainScheduled = false;
  let occupancy: number | undefined = options.reusedSession?.lastOccupancy;
  let failure: unknown;
  let cancelWrite: Promise<void> | undefined;
  let structured: ReturnType<typeof claudeStructuredOutput> | undefined;
  let structuredText: string | undefined;
  let finish!: () => void;
  const finished = new Promise<void>((r) => void (finish = r));
  const yieldTools = options.yieldOnHumanWaitTools;
  let yieldedHumanWait: AntigravityAcpHumanWaitYieldInfo | undefined;
  let resolveYielded!: () => void;
  const yielded = new Promise<void>((r) => void (resolveYielded = r));
  type NativeDispatchResult = Awaited<ReturnType<AntigravityAcpNativeDispatch>>;
  interface QueuedToolCall {
    readonly id: string;
    readonly name: string;
    readonly args: unknown;
    readonly isFinishCall: boolean;
    readonly isHumanWaitYield: boolean;
    settled: boolean;
    resolve: (value: NativeDispatchResult) => void;
    reject: (error: unknown) => void;
  }
  const pendingQueue: QueuedToolCall[] = [];
  const preTextIdleTimeoutMs = resolveIdleTimeoutMs(
    options.preTextIdleTimeoutMs,
    'CLOSURE_ACP_PRE_TEXT_IDLE_TIMEOUT_MS',
    DEFAULT_ACP_PRE_TEXT_IDLE_TIMEOUT_MS,
  );
  const postReasoningIdleTimeoutMs = resolvePostReasoningIdleTimeoutMs(
    options.postReasoningIdleTimeoutMs,
    preTextIdleTimeoutMs,
    typeof options.preTextIdleTimeoutMs === 'number' &&
      Number.isFinite(options.preTextIdleTimeoutMs) &&
      options.preTextIdleTimeoutMs > 0,
  );
  const postTextIdleTimeoutMs = resolveIdleTimeoutMs(
    options.postTextIdleTimeoutMs,
    'CLOSURE_ACP_POST_TEXT_IDLE_TIMEOUT_MS',
    DEFAULT_ACP_POST_TEXT_IDLE_TIMEOUT_MS,
  );
  const terminalParkTimeoutMs = resolveIdleTimeoutMs(
    options.terminalParkTimeoutMs,
    'CLOSURE_ACP_TERMINAL_PARK_TIMEOUT_MS',
    DEFAULT_ACP_TERMINAL_PARK_TIMEOUT_MS,
  );
  const prePromptRpcTimeoutMs = resolveIdleTimeoutMs(
    options.prePromptRpcTimeoutMs,
    'CLOSURE_ACP_PRE_PROMPT_RPC_TIMEOUT_MS',
    DEFAULT_ACP_PRE_PROMPT_RPC_TIMEOUT_MS,
  );
  let promptInFlight = false,
    terminalParkArmed = false,
    consecutiveMcpValidationFailures = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let terminalParkTimer: ReturnType<typeof setTimeout> | undefined;
  let lastValidationFailureTool: string | undefined;
  let lastValidationFailureSummary: string | undefined;
  const prefix =
    options.epoch === undefined ? input.requestId : `${input.requestId}:epoch:${options.epoch}`;
  let allowedTools = new Set(
    input.mode === 'closure-tools' ? input.tools.map((tool) => tool.id) : [],
  );
  let toolSchemaByName = new Map(input.tools.map((tool) => [tool.id, tool.parametersJson]));
  const delivered = new Map<
    string,
    { signature: string; reply: ReturnType<AntigravityAcpNativeDispatch> }
  >();
  const turnCommittedMessages: CliGenerationMessage[] = [];
  const clearIdleWatchdog = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const clearTerminalParkTimer = (): void => {
    if (terminalParkTimer !== undefined) {
      clearTimeout(terminalParkTimer);
      terminalParkTimer = undefined;
    }
  };
  const armTerminalParkTimer = (): void => {
    clearTerminalParkTimer();
    if (!promptInFlight || !active || waitingSignal.aborted || !terminalParkArmed) return;
    terminalParkTimer = setTimeout(() => {
      terminalParkTimer = undefined;
      if (!promptInFlight || !active || waitingSignal.aborted || !terminalParkArmed) return;
      fail(new AntigravityAcpTerminalParkTimeoutError(terminalParkTimeoutMs));
    }, terminalParkTimeoutMs);
    terminalParkTimer.unref?.();
  };
  const canWatchIdle = (): boolean =>
    promptInFlight && active && !waitingSignal.aborted && !finishAccepted && pendingToolCount === 0;
  const emitPhase = (
    phase: 'connecting' | 'waiting_first_token' | 'tool_running',
    detailKey: 'acp_handshake' | 'acp_seed' | 'model_wait' | 'tool_call',
    toolName?: string,
  ): void => {
    emitCliRunPhase(callbacks, {
      phase,
      detailKey,
      ...(toolName ? { toolName } : {}),
      startedAtMs: Date.now(),
    });
  };
  const armIdleWatchdog = (): void => {
    clearIdleWatchdog();
    if (!canWatchIdle() || terminalParkArmed) return;
    const phase: AcpStreamIdleTimeoutPhase =
      text.length > 0 ? 'post-text' : hadReasoning ? 'post-reasoning-pre-text' : 'pre-text';
    const timeoutMs =
      phase === 'post-text'
        ? postTextIdleTimeoutMs
        : phase === 'post-reasoning-pre-text'
          ? postReasoningIdleTimeoutMs
          : preTextIdleTimeoutMs;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (!canWatchIdle()) return;
      const event: AcpStreamIdleTimeoutEvent = {
        phase,
        timeoutMs,
        hadText: text.length > 0,
        hadReasoning,
        hadToolCall,
        consecutiveMcpValidationFailures,
        ...(lastValidationFailureTool ? { lastValidationFailureTool } : {}),
      };
      try {
        getLogger().warn(
          {
            ...event,
            ...(lastValidationFailureSummary ? { lastValidationFailureSummary } : {}),
            sessionId: currentSessionId(),
            requestId: input.requestId,
          },
          'ACP stream idle watchdog triggered; aborting stalled turn',
        );
      } catch {}
      options.onStreamIdleTimeout?.(event);
      fail(
        new AntigravityAcpStreamIdleTimeoutError(
          phase,
          timeoutMs,
          consecutiveMcpValidationFailures,
          lastValidationFailureTool,
          hadToolCall,
        ),
      );
    }, timeoutMs);
    idleTimer.unref?.();
  };

  let emittedInCurrentUpdate = false;
  const outputFilter = new AntigravityAcpOutputFilter({
    onEmit: (chunk) => {
      emittedInCurrentUpdate = true;
      text += chunk;
      if (!structured) callbacks.onDelta('text', chunk);
    },
    hasReasoning: () => reasoning.trim().length > 0,
    onAttemptDiscarded: () => {
      resetTextStreamState(false);
      occupancyRecalibratePending = true;
      options.onAttemptDiscarded?.();
      (callbacks as { readonly onAttemptDiscarded?: () => void }).onAttemptDiscarded?.();
    },
    onApiErrorAttempt: (attempt, detail) => {
      notifyAcpApiErrorAttempt(attempt, detail, input, callbacks.onRetry);
    },
  });
  const resetTextStreamState = (resetFilterSegment = true): void => {
    text = '';
    reasoning = '';
    if (resetFilterSegment) outputFilter.resetSegment();
  };

  const isAllowedMcpTool = (toolName: string) =>
    active &&
    !waitingSignal.aborted &&
    structuredText === undefined &&
    !finishAccepted &&
    !terminalParkArmed &&
    !seedReplayActive &&
    !warmupProbeActive &&
    yieldedHumanWait === undefined &&
    ((toolName === 'finish' && structured !== undefined) || allowedTools.has(toolName));

  const handleDisqualifiedToolCall = (event: DisqualifiedAcpToolCallEvent): void => {
    options.onDisqualifiedToolCall?.(event);
    if (warmupProbeActive) fail(new AntigravityAcpWarmupRefusedError('tool-call-in-warmup'));
    else if (seedReplayActive) fail(new AntigravityAcpInputTransferError(seedReplayBytes));
    else if (terminalParkArmed) fail(new Error('cli-acp-after-terminal-park'));
  };

  const client =
    options.router || options.reusedSession
      ? undefined
      : new AntigravityAcpClient(options.streams!, onUpdate, {
          isAllowedMcpTool,
          onDisqualifiedToolCall: handleDisqualifiedToolCall,
        });
  let sessionHandle: AcpMultiplexSessionHandle | undefined = options.reusedSession?.handle;

  const transportSignal = options.router
    ? options.router.signal
    : options.reusedSession
      ? options.reusedSession.handle.signal
      : client!.signal;
  const waitingSignal = AbortSignal.any([signal, transportSignal, slotFaultController.signal]);

  const currentSessionId = () => sessionHandle?.sessionId ?? client?.sessionId;
  const currentSlashCommands = () =>
    sessionHandle?.slashCommands ?? client?.slashCommands ?? DEFAULT_SLASH_COMMAND_SET;

  function fail(error: unknown): void {
    if (yieldedHumanWait !== undefined && isAcpHumanWaitYieldAbortError(error)) {
      return;
    }
    clearIdleWatchdog();
    clearTerminalParkTimer();
    failure ??= error;
    controller.abort(failure);
  }
  function onUpdate(update: SessionUpdate): void {
    if (waitingSignal.aborted || !active || yieldedHumanWait !== undefined) return;
    let madeProgress = false;
    if (
      update.sessionUpdate === 'agent_message_chunk' ||
      update.sessionUpdate === 'agent_thought_chunk'
    ) {
      if (update.content.type !== 'text') throw new Error('acp-spike-output-media-unqualified');
      if (warmupProbeActive) {
        if (update.sessionUpdate === 'agent_message_chunk') outputFilter.push(update.content.text);
        else if (update.content.text.length > 0) hadReasoning = true;
        if (update.content.text.length > 0) armIdleWatchdog();
        return;
      }
      if (seedReplayActive) {
        if (
          update.sessionUpdate === 'agent_message_chunk' &&
          isAcpAgentExecutorErrorFrame(update.content.text)
        )
          throw new AntigravityAcpInputTransferError(seedReplayBytes);
        if (update.content.text.length > 0) armIdleWatchdog();
        return;
      }
      if (terminalParkArmed) {
        if (
          update.sessionUpdate === 'agent_message_chunk' &&
          isAcpAgentExecutorErrorFrame(update.content.text)
        )
          throw new AntigravityAcpExecutorError(classifyAcpExecutorErrorStage(update.content.text));
        return;
      }
      if (update.sessionUpdate === 'agent_message_chunk') {
        emittedInCurrentUpdate = false;
        outputFilter.push(update.content.text);
        if (emittedInCurrentUpdate) madeProgress = true;
      } else {
        if (update.content.text.length > 0) hadReasoning = madeProgress = true;
        reasoning += update.content.text;
        callbacks.onDelta('reasoning', update.content.text);
      }
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      if (warmupProbeActive) throw new AntigravityAcpWarmupRefusedError('tool-call-in-warmup');
      if (seedReplayActive) throw new AntigravityAcpInputTransferError(seedReplayBytes);
      if (terminalParkArmed) {
        if (update.sessionUpdate === 'tool_call') throw new Error('cli-acp-after-terminal-park');
      } else {
        madeProgress = true;
        if (update.sessionUpdate === 'tool_call') {
          const rawTitle = (update as { title?: unknown }).title;
          const toolName =
            typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : undefined;
          emitPhase('tool_running', 'tool_call', toolName);
        }
      }
    }
    // Authorized MCP tool_call/update are display-only; disqualified calls log in RouterSessionSlot.
    if (
      update.sessionUpdate === 'compaction_update' ||
      update.sessionUpdate === 'compaction_summary_chunk'
    ) {
      throw new AntigravityAcpContextResetError('provider-compaction');
    }
    if (update.sessionUpdate === 'usage_update') {
      if (occupancyRecalibratePending) {
        occupancyRecalibratePending = false;
        occupancy = update.used;
      } else {
        if (
          occupancy !== undefined &&
          occupancy - update.used >= OCCUPANCY_SHRINK_MIN_DROP_TOKENS &&
          update.used < occupancy * OCCUPANCY_SHRINK_MAX_RATIO
        ) {
          throw new AntigravityAcpContextResetError('occupancy-shrink');
        }
        occupancy = update.used;
      }
    }
    // Reset idle watchdog only on real forward progress (text, non-empty reasoning, or tool progress).
    if (madeProgress) armIdleWatchdog();
  }
  const boundRpc = <T>(
    stage: 'initialize' | 'open-session' | 'select-model',
    baseSignal: AbortSignal,
    fn: (rpcSignal: AbortSignal) => Promise<T>,
  ) => withAcpPrePromptRpcTimeout(stage, prePromptRpcTimeoutMs, baseSignal, fn);
  async function wait<T>(work: Promise<T>): Promise<T> {
    let abort: () => void = () => {};
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(waitingSignal.reason);
      if (waitingSignal.aborted) abort();
      else waitingSignal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([work, stopped]);
    } finally {
      waitingSignal.removeEventListener('abort', abort);
    }
  }
  async function current(phase: NativeReleasePhase = 'current'): Promise<void> {
    waitingSignal.throwIfAborted();
    await wait(assertCurrent(phase));
    waitingSignal.throwIfAborted();
  }
  function visibleRound(): void {
    callbacks.onVisibleRound(`${prefix}:acp:round:${visibleRounds++}`);
    waitingSignal.throwIfAborted();
  }
  async function executeFinishCall(entry: QueuedToolCall): Promise<void> {
    if (!active) throw new Error('acp-spike-inactive-tool');
    if (finishAccepted || structuredText !== undefined) throw new Error('cli-acp-after-finish');
    await current();
    if (finishAccepted || structuredText !== undefined) throw new Error('cli-acp-after-finish');
    const args = entry.args;
    if (
      args === null ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      Object.keys(args).length !== 1 ||
      !('closureResult' in args)
    )
      throw new Error('cli-acp-finish-invalid');
    try {
      structured!.validateValue(args.closureResult);
    } catch {
      throw new Error('cli-acp-output-schema-invalid');
    }
    finishAccepted = true;
    structuredText = JSON.stringify(args.closureResult);
    await current();
    finish();
  }
  const pushCommittedToolPair = (
    callId: string,
    name: string,
    committedArgs: Record<string, unknown>,
    batchText: string,
    batchReasoning: string,
    toolMsg: {
      readonly id: string;
      readonly output: string;
      readonly isError: boolean;
      readonly metadata?: Record<string, unknown>;
      readonly parts?: CliToolReply['parts'];
    },
  ): void => {
    turnCommittedMessages.push(
      {
        role: 'assistant',
        content: batchText,
        ...(batchReasoning ? { reasoning_content: batchReasoning } : {}),
        toolCalls: [{ id: callId, name, arguments: JSON.stringify(committedArgs) }],
      },
      {
        role: 'tool',
        toolCallId: toolMsg.id,
        content: toolMsg.output,
        isError: toolMsg.isError,
        ...(toolMsg.metadata ? { metadata: toolMsg.metadata } : {}),
        ...(toolMsg.parts && toolMsg.parts.length > 0 ? { parts: toolMsg.parts } : {}),
      },
    );
  };
  const validateToolEntry = (item: Pick<QueuedToolCall, 'id' | 'name' | 'args'>): void => {
    if (input.mode !== 'closure-tools' || !allowedTools.has(item.name)) {
      throw new Error('cli-native-tool-outside-grant');
    }
    if (
      !item.id ||
      item.args === null ||
      typeof item.args !== 'object' ||
      Array.isArray(item.args)
    ) {
      throw new Error('cli-native-tool-arguments-invalid');
    }
  };
  async function executeRegularToolCall(
    id: string,
    name: string,
    args: unknown,
  ): Promise<NativeDispatchResult> {
    if (!active) throw new Error('acp-spike-inactive-tool');
    if (finishAccepted || structuredText !== undefined) throw new Error('cli-acp-after-finish');
    if (terminalParkArmed) throw new Error('cli-acp-after-terminal-park');
    if (yieldedHumanWait !== undefined) throw new AntigravityAcpHumanWaitYieldAbortError();
    validateToolEntry({ id, name, args });
    await current();
    if (finishAccepted || structuredText !== undefined) throw new Error('cli-acp-after-finish');
    if (terminalParkArmed) throw new Error('cli-acp-after-terminal-park');
    if (yieldedHumanWait !== undefined) throw new AntigravityAcpHumanWaitYieldAbortError();
    hadToolCall = true;
    emitPhase('tool_running', 'tool_call', name);
    const callId = `${prefix}:acp:tool:${id}`;
    outputFilter.flush();
    const batchText = text,
      batchReasoning = reasoning;
    resetTextStreamState();
    const replies = await wait(
      callbacks.onAssistant({
        id: callId,
        text: batchText,
        ...(batchReasoning ? { reasoning: batchReasoning } : {}),
        boundary: 'tool-boundary',
        toolCalls: [{ id: callId, name, arguments: args as Record<string, unknown> }],
        reference: { protocol: 'antigravity-cli', threadId: currentSessionId(), itemId: callId },
      }),
    );
    const reply = replies[0];
    if (replies.length !== 1 || reply?.id !== callId)
      throw new Error('cli-native-tool-reply-mismatch');
    const rawArgs = args as Record<string, unknown>;
    const toolSchema = toolSchemaByName.get(name);
    const committedArgs =
      toolSchema !== undefined ? coerceToolArgumentsByJsonSchema(rawArgs, toolSchema) : rawArgs;
    if (terminalParkArmed) {
      if (reply.isError) throw new Error('cli-acp-terminal-park-error-reply');
      if (pendingQueue.length > 0) throw new Error('cli-acp-after-terminal-park');
      const hasImageParts = reply.parts?.some((part) => part.type === 'image') === true;
      pushCommittedToolPair(callId, name, committedArgs, batchText, batchReasoning, {
        id: reply.id,
        output: reply.output,
        isError: false,
        metadata: reply.metadata,
        parts: hasImageParts ? reply.parts : undefined,
      });
      armTerminalParkTimer();
      return createAcpTerminalParkAckReply();
    }
    const {
      output: effectiveOutput,
      metadata: effectiveMetadata,
      nonImageParts,
    } = degradeAcpToolImagesForReply(name, reply);
    await current('continuation');
    pushCommittedToolPair(callId, name, committedArgs, batchText, batchReasoning, {
      id: reply.id,
      output: effectiveOutput,
      isError: reply.isError,
      metadata: effectiveMetadata,
      parts: nonImageParts,
    });
    visibleRound();
    if (pendingToolCount <= 1) emitPhase('waiting_first_token', 'model_wait');
    return reply.isError
      ? { ok: false as const, error: effectiveOutput }
      : {
          ok: true as const,
          output: effectiveOutput,
          ...(effectiveMetadata ? { metadata: effectiveMetadata } : {}),
        };
  }
  const rejectPendingEntries = (error: unknown): void => {
    while (pendingQueue.length > 0) {
      pendingQueue.shift()!.reject(error);
    }
  };
  const pickNextQueueItem = ():
    | { readonly kind: 'single'; readonly entry: QueuedToolCall }
    | { readonly kind: 'yield-batch'; readonly entries: QueuedToolCall[] }
    | undefined => {
    if (pendingQueue.length === 0) return undefined;
    const head = pendingQueue[0]!;
    if (!head.isHumanWaitYield) {
      return { kind: 'single', entry: pendingQueue.shift()! };
    }
    // Head is a human-wait yield tool; drain queued fast tools ahead of `finish` first.
    const finishIdx = pendingQueue.findIndex((item) => item.isFinishCall);
    const searchLimit = finishIdx >= 0 ? finishIdx : pendingQueue.length;
    for (let i = 1; i < searchLimit; i++) {
      if (!pendingQueue[i]!.isHumanWaitYield) {
        const [fast] = pendingQueue.splice(i, 1);
        return { kind: 'single', entry: fast! };
      }
    }
    const entries = pendingQueue.splice(0, searchLimit);
    return { kind: 'yield-batch', entries };
  };
  const drainQueue = async (): Promise<void> => {
    if (queueDraining) return;
    queueDraining = true;
    let yieldDeferrals = 0;
    try {
      while (pendingQueue.length > 0) {
        if (failure !== undefined) {
          rejectPendingEntries(failure);
          return;
        }
        if (waitingSignal.aborted) {
          rejectPendingEntries(
            waitingSignal.reason ?? new DOMException('ACP turn aborted', 'AbortError'),
          );
          return;
        }
        if (finishAccepted || structuredText !== undefined) {
          rejectPendingEntries(new Error('cli-acp-after-finish'));
          return;
        }
        if (yieldedHumanWait !== undefined) {
          rejectPendingEntries(new AntigravityAcpHumanWaitYieldAbortError());
          return;
        }
        if (!active) {
          rejectPendingEntries(new Error('acp-spike-inactive-tool'));
          return;
        }

        const next = pickNextQueueItem();
        if (!next) return;

        if (next.kind === 'single') {
          const { entry } = next;
          if (entry.isFinishCall) {
            try {
              await executeFinishCall(entry);
              // Unblock any queued trailing calls immediately so they observe `finishAccepted`
              // and fail closed with `cli-acp-after-finish` instead of hanging behind `finish`.
              rejectPendingEntries(new Error('cli-acp-after-finish'));
              // finish is a zero-effect terminal output control, not a project tool.
              // Never release a result that could start another unadmitted model round.
              void wait(new Promise<never>(() => {})).catch((err) => entry.reject(err));
              return;
            } catch (err) {
              if (
                !(finishAccepted && err instanceof Error && err.message === 'cli-acp-after-finish')
              ) {
                fail(err);
              }
              entry.reject(err);
              continue;
            }
          }
          try {
            const result = await executeRegularToolCall(entry.id, entry.name, entry.args);
            entry.resolve(result);
            if (options.afterDispatchResolved) await wait(options.afterDispatchResolved(entry.id));
          } catch (err) {
            if (
              !(finishAccepted && err instanceof Error && err.message === 'cli-acp-after-finish') &&
              !(yieldedHumanWait !== undefined && isAcpHumanWaitYieldAbortError(err))
            ) {
              fail(err);
            }
            entry.reject(err);
          }
          continue;
        }

        const batchEntries = next.entries;
        try {
          for (const item of batchEntries) validateToolEntry(item);
          await current();
          if (failure !== undefined) throw failure;
          waitingSignal.throwIfAborted();
          if (finishAccepted || structuredText !== undefined)
            throw new Error('cli-acp-after-finish');
          if (!active) throw new Error('acp-spike-inactive-tool');

          const finishIdxAfterCurrent = pendingQueue.findIndex((item) => item.isFinishCall);
          const limitAfterCurrent =
            finishIdxAfterCurrent >= 0 ? finishIdxAfterCurrent : pendingQueue.length;
          const hasPendingFastTool = pendingQueue
            .slice(0, limitAfterCurrent)
            .some((item) => !item.isHumanWaitYield);
          if (hasPendingFastTool && yieldDeferrals < 16) {
            yieldDeferrals++;
            pendingQueue.unshift(...batchEntries);
            continue;
          }
          for (let i = 0; i < pendingQueue.length; ) {
            const candidate = pendingQueue[i]!;
            if (candidate.isFinishCall) break;
            if (candidate.isHumanWaitYield) {
              validateToolEntry(candidate);
              batchEntries.push(pendingQueue.splice(i, 1)[0]!);
            } else {
              i++;
            }
          }

          hadToolCall = true;
          outputFilter.flush();
          const batchText = text,
            batchReasoning = reasoning;
          resetTextStreamState();
          const toolCalls = batchEntries.map((item) => ({
            id: `${prefix}:acp:tool:${item.id}`,
            name: item.name,
            arguments: item.args as Record<string, unknown>,
          }));
          const batchId = toolCalls[0]!.id;
          const batch: CliAssistantBatch = {
            id: batchId,
            text: batchText,
            ...(batchReasoning ? { reasoning: batchReasoning } : {}),
            boundary: 'tool-boundary',
            toolCalls,
            reference: {
              protocol: 'antigravity-cli',
              threadId: currentSessionId(),
              itemId: batchId,
            },
          };

          // Hand off to PiDurable (`callbacks.onAssistant`) WITHOUT wrapping in
          // turn-local `wait(...)`: retiring this ACP epoch must NOT abort the host tool.
          const repliesPromise = callbacks.onAssistant(batch);
          // Prevent unhandled rejection if `repliesPromise` rejects while epoch teardown
          // runs; `antigravityAcpAdapter` still awaits and propagates `repliesPromise`.
          void repliesPromise.catch(() => {});

          yieldedHumanWait = {
            batch,
            repliesPromise,
            toolNames: batchEntries.map((item) => item.name),
          };
          active = false;
          clearIdleWatchdog();
          rejectPendingEntries(new AntigravityAcpHumanWaitYieldAbortError());
          resolveYielded();
          // Keep yielded MCP promises suspended until `turn.run()`'s `finally`
          // aborts `controller` with `AntigravityAcpHumanWaitYieldAbortError`
          // (after `session/cancel` has been sent).
          void wait(new Promise<never>(() => {})).catch((err) => {
            for (const item of batchEntries) item.reject(err);
          });
          return;
        } catch (err) {
          if (
            !(finishAccepted && err instanceof Error && err.message === 'cli-acp-after-finish') &&
            !(yieldedHumanWait !== undefined && isAcpHumanWaitYieldAbortError(err))
          ) {
            fail(err);
          }
          for (const item of batchEntries) item.reject(err);
          continue;
        }
      }
    } finally {
      queueDraining = false;
      if (pendingQueue.length > 0 && !drainScheduled) {
        scheduleQueueDrain();
      }
    }
  };
  const scheduleQueueDrain = (): void => {
    if (queueDraining || drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      void drainQueue();
    });
  };
  const nativeDispatch: AntigravityAcpNativeDispatch = (id, name, args) => {
    if (finishAccepted || structuredText !== undefined)
      return Promise.reject(new Error('cli-acp-after-finish'));
    if (terminalParkArmed || warmupProbeActive || seedReplayActive) {
      const err = terminalParkArmed
        ? new Error('cli-acp-after-terminal-park')
        : warmupProbeActive
          ? new AntigravityAcpWarmupRefusedError('tool-call-in-warmup')
          : new AntigravityAcpInputTransferError(seedReplayBytes);
      fail(err);
      return Promise.reject(err);
    }
    if (yieldedHumanWait !== undefined)
      return Promise.reject(new AntigravityAcpHumanWaitYieldAbortError());
    if (!active || waitingSignal.aborted)
      return Promise.reject(waitingSignal.reason ?? new Error('acp-spike-inactive-tool'));
    const restoredArgs = restoreSlashCommands(args, currentSlashCommands());
    const signature = JSON.stringify([name, restoredArgs]);
    const previous = delivered.get(id);
    if (previous) {
      if (previous.signature !== signature) {
        const error = new Error('cli-native-tool-replay-conflict');
        fail(error);
        return Promise.reject(error);
      }
      return previous.reply
        .then(async (reply) => {
          await current();
          if (!active) throw new Error('acp-spike-inactive-tool');
          return reply;
        })
        .catch((error: unknown) => {
          if (
            !(
              finishAccepted &&
              error instanceof Error &&
              error.message === 'cli-acp-after-finish'
            ) &&
            !(yieldedHumanWait !== undefined && isAcpHumanWaitYieldAbortError(error))
          ) {
            fail(error);
          }
          throw error;
        });
    }

    const isFinishCall = name === 'finish' && structured !== undefined;
    const isHumanWaitYield = !isFinishCall && yieldTools?.has(name) === true;
    if (!isFinishCall) {
      pendingToolCount++;
      consecutiveMcpValidationFailures = 0;
      clearIdleWatchdog();
    }

    let resolveEntry!: (value: NativeDispatchResult) => void;
    let rejectEntry!: (error: unknown) => void;
    const rawReply = new Promise<NativeDispatchResult>((resolve, reject) => {
      resolveEntry = resolve;
      rejectEntry = reject;
    });
    const settleCount = () => {
      if (!isFinishCall) {
        pendingToolCount--;
        if (pendingToolCount === 0 && yieldedHumanWait === undefined) armIdleWatchdog();
      }
    };
    const entry: QueuedToolCall = {
      id,
      name,
      args: restoredArgs,
      isFinishCall,
      isHumanWaitYield,
      settled: false,
      resolve: (value) => {
        if (entry.settled) return;
        entry.settled = true;
        settleCount();
        resolveEntry(value);
      },
      reject: (error) => {
        if (entry.settled) return;
        entry.settled = true;
        settleCount();
        rejectEntry(error);
      },
    };
    pendingQueue.push(entry);
    scheduleQueueDrain();

    const reply = rawReply.catch((error: unknown) => {
      // Do not fail an already-accepted terminal `finish` or clean human-wait yield
      // because a trailing or yielded MCP call was intentionally closed.
      if (
        !(finishAccepted && error instanceof Error && error.message === 'cli-acp-after-finish') &&
        !(yieldedHumanWait !== undefined && isAcpHumanWaitYieldAbortError(error))
      ) {
        fail(error);
      }
      throw error;
    });
    delivered.set(id, { signature, reply });
    return reply;
  };
  const onAbort = () => {
    // The SDK wraps request cancellation in RequestError(-32800). Retain the
    // original cause before that rejection; notification failure cannot replace it.
    failure ??= signal.reason;
    if (client) {
      cancelWrite = client.cancel().catch(() => {});
    }
  };

  return {
    nativeDispatch,
    updateAllowedTools(tools: readonly PiNativeToolSpec[]): void {
      allowedTools = new Set(input.mode === 'closure-tools' ? tools.map((tool) => tool.id) : []);
      toolSchemaByName = new Map(tools.map((tool) => [tool.id, tool.parametersJson]));
    },
    armTerminalPark(): { readonly armed: boolean; readonly timeoutMs: number } {
      if (
        !active ||
        waitingSignal.aborted ||
        finishAccepted ||
        terminalParkArmed ||
        seedReplayActive ||
        warmupProbeActive ||
        yieldedHumanWait !== undefined ||
        options.keepAliveSessionOnSuccess !== true ||
        sessionHandle === undefined ||
        pendingToolCount !== 1 ||
        pendingQueue.length > 0
      ) {
        return { armed: false, timeoutMs: terminalParkTimeoutMs };
      }
      terminalParkArmed = true;
      clearIdleWatchdog();
      return { armed: true, timeoutMs: terminalParkTimeoutMs };
    },
    recordMcpValidationFailure(event: AcpMcpValidationFailureEvent): void {
      consecutiveMcpValidationFailures++;
      lastValidationFailureTool = event.toolName;
      lastValidationFailureSummary = event.summary;
      armIdleWatchdog();
    },
    getMcpValidationFailureStats() {
      return {
        consecutiveCount: consecutiveMcpValidationFailures,
        lastToolName: lastValidationFailureTool,
        lastSummary: lastValidationFailureSummary,
      };
    },
    close(error: unknown = new DOMException('ACP spike closed', 'AbortError')) {
      if (finishAccepted && error instanceof Error && error.message === 'cli-acp-after-finish')
        return;
      if (yieldedHumanWait !== undefined && isAcpHumanWaitYieldAbortError(error)) return;
      fail(error);
      if (client) client.close(error);
      else if (sessionHandle && !keptAlive) void sessionHandle.retire(error);
    },
    async run(mcpServers: McpServer[] = []): Promise<AntigravityAcpTurnResult> {
      if (started) throw new Error('acp-spike-single-use');
      started = true;
      let receiptUsage: GenerationUsage | undefined;
      let detachSlotFault: (() => void) | undefined;
      try {
        cliObservedBudgetSchema.parse(input.budget);
        if (input.protocol !== 'antigravity-cli') throw new Error('acp-spike-protocol-mismatch');
        // Native auto requests no override of the exact selected model variant.
        const thinkingOverride = [input.thinking, input.generation?.thinking].some(
          (control) =>
            control !== undefined && (control.level !== 'auto' || control.custom !== undefined),
        );
        if (
          thinkingOverride ||
          input.maxOutputTokens !== undefined ||
          Object.keys(input.generation ?? {}).some(
            (key) => key !== 'responseMode' && key !== 'outputSchema' && key !== 'thinking',
          )
        ) {
          throw new Error('acp-spike-generation-controls-unqualified');
        }
        if (input.generation?.outputSchema !== undefined) {
          try {
            structured = claudeStructuredOutput(input.generation.outputSchema);
          } catch {
            throw new Error('cli-acp-output-schema-unsupported');
          }
          if (input.tools.some((tool) => tool.id === 'finish'))
            throw new Error('cli-acp-finish-name-conflict');
          if (!mcpServers.length && !options.profileMcp && !options.reusedSession)
            throw new Error('acp-spike-mcp-attachment-required');
        }
        if (
          input.messages.some((m) => m.role === 'system') ||
          options.reusedSession?.suffixMessages.some((m) => m.role === 'system')
        )
          throw new Error('acp-spike-system-must-be-separated');
        if (
          input.mode === 'closure-tools' &&
          input.tools.length &&
          !mcpServers.length &&
          !options.profileMcp &&
          !options.reusedSession
        )
          throw new Error('acp-spike-mcp-attachment-required');

        const promptPayload = prepareAcpPromptPayload({
          mode: options.reusedSession ? 'continuation' : 'full',
          system: input.system,
          messages: options.reusedSession ? options.reusedSession.suffixMessages : input.messages,
          structured: structured !== undefined,
          closureTools: input.mode === 'closure-tools',
          allowChunkedSeedReplay: options.allowChunkedSeedReplay === true && !options.reusedSession,
        });
        seedReplayBytes = promptPayload.totalTextBytes;

        signal.addEventListener('abort', onAbort, { once: true });
        await current();

        let initialization: InitializeResponse | undefined;
        const attachSlotAbort = (handle: AcpMultiplexSessionHandle) => {
          const onSlotAbort = () => {
            if (yieldedHumanWait !== undefined) return;
            const reason = handle.signal.reason ?? new Error('cli-acp-session-aborted');
            failure ??= reason;
            if (!slotFaultController.signal.aborted) slotFaultController.abort(reason);
          };
          if (handle.signal.aborted) onSlotAbort();
          else {
            handle.signal.addEventListener('abort', onSlotAbort, { once: true });
            detachSlotFault = () => handle.signal.removeEventListener('abort', onSlotAbort);
          }
        };

        const assertImageCap = (init: InitializeResponse | undefined) => {
          if (
            promptPayload.hasImages &&
            init?.agentCapabilities?.promptCapabilities?.image !== true
          ) {
            options.onImageCapabilityUnsupported?.();
            throw new ProtocolCapabilityError('cli-acp-image-capability-unsupported');
          }
        };
        const selectSessionModel = async (
          baseSig: AbortSignal,
          selectFn: (
            modelId: string,
            rpcSig: AbortSignal,
          ) => Promise<{ readonly reportedModelId?: string }>,
        ) => {
          if (!options.selectModel) return;
          const selection = await boundRpc('select-model', baseSig, (rpcSig) =>
            selectFn(input.modelId, rpcSig),
          );
          await current();
          if (selection.reportedModelId !== undefined) {
            callbacks.onModelIdentity?.(
              { requestedModelId: input.modelId, reportedModelId: selection.reportedModelId },
              `${prefix}:acp:model`,
            );
          }
        };
        const newSessionReq = {
          cwd: options.cwd ?? input.projectPath,
          mcpServers,
          _meta: {
            disableBuiltInTools: true,
            ...(options.supportsEagerMcpMeta !== false
              ? { antigravity: { forceAllToolsEager: true } }
              : {}),
          },
        };
        emitPhase('connecting', 'acp_handshake');
        if (options.reusedSession) {
          sessionHandle = options.reusedSession.handle;
          attachSlotAbort(sessionHandle);
          if (options.router)
            initialization =
              options.router.initialization ??
              (await boundRpc('initialize', waitingSignal, (rpcSignal) =>
                options.router!.initialize(rpcSignal),
              ));
          assertImageCap(initialization);
          await current();
          sessionHandle.rebindCallbacks({
            onUpdate,
            isAllowedMcpTool,
            onDisqualifiedToolCall: handleDisqualifiedToolCall,
          });
        } else if (options.router) {
          initialization = await boundRpc('initialize', waitingSignal, (rpcSignal) =>
            options.router!.initialize(rpcSignal),
          );
          assertImageCap(initialization);
          await current();
          sessionHandle = await boundRpc('open-session', waitingSignal, (rpcSignal) =>
            options.router!.openSession(
              {
                request: newSessionReq,
                onUpdate,
                expectedMcpServerName: options.expectedMcpServerName,
                isAllowedMcpTool,
                onDisqualifiedToolCall: handleDisqualifiedToolCall,
                onRetireStart: options.onSessionRetireStart,
              },
              rpcSignal,
            ),
          );
          attachSlotAbort(sessionHandle);
          await current();
          await selectSessionModel(waitingSignal, (id, rpcSig) =>
            sessionHandle!.selectModel(id, rpcSig),
          );
        } else {
          initialization = await boundRpc('initialize', signal, (rpcSignal) =>
            client!.initialize(rpcSignal),
          );
          assertImageCap(initialization);
          await current();
          await boundRpc('open-session', signal, (rpcSignal) =>
            client!.newSession(newSessionReq, rpcSignal),
          );
          await current();
          await selectSessionModel(signal, (id, rpcSig) => client!.selectModel(id, rpcSig));
        }

        if (options.beforePrompt) {
          await wait(options.beforePrompt(waitingSignal));
        }

        const sendRawPrompt = (blocks: Parameters<AcpMultiplexSessionHandle['prompt']>[0]) =>
          Promise.race([
            (sessionHandle
              ? sessionHandle.prompt(blocks, waitingSignal)
              : client!.prompt(blocks, signal)
            ).then((response) => ({ response })),
            ...(client ? [client.closed.then((error) => ({ error }))] : []),
          ]);
        const resetSilentRoundState = () => {
          resetTextStreamState();
          hadReasoning = hadToolCall = false;
        };
        const accumulatedWarmupUsage =
          !options.reusedSession && options.warmupProbePolicy?.enabled === true
            ? await runAcpWarmupProbeRounds({
                policy: options.warmupProbePolicy,
                currentSlashCommands,
                assertContinuation: () => current('continuation'),
                wait,
                sendPrompt: sendRawPrompt,
                setWarmupActive: (flag) => {
                  warmupProbeActive = active = promptInFlight = flag;
                  if (flag) {
                    outputFilter.setWarmupProbeActive(true);
                    armIdleWatchdog();
                  } else clearIdleWatchdog();
                },
                flushAndConsumeWarmupText: () => {
                  try {
                    outputFilter.flush();
                    return {
                      text: outputFilter.consumeWarmupBufferedText(),
                      hadReasoning,
                      invalidOutputSeen: outputFilter.invalidOutputSeen,
                      modelUnavailableSeen: outputFilter.modelUnavailableSeen,
                    };
                  } finally {
                    outputFilter.setWarmupProbeActive(false);
                  }
                },
                getFailure: () => failure,
                onWarmupUsage: (u, round) => {
                  callbacks.onUsage(u, `${prefix}:acp:warmup:${round}`);
                  receiptUsage = undefined;
                },
                resetRoundState: resetSilentRoundState,
              })
            : undefined;
        if (options.warmupProbePolicy?.enabled === true && !options.reusedSession)
          options.onWarmupCompleted?.();

        if (promptPayload.seedRounds?.length) emitPhase('connecting', 'acp_seed');
        const accumulatedSeedUsage = promptPayload.seedRounds?.length
          ? await runAcpChunkedSeedRounds({
              seedRounds: promptPayload.seedRounds,
              maxSeedChunkBytes: promptPayload.maxSeedChunkBytes,
              seedReplayBytes,
              inputSignal: input.signal,
              currentSlashCommands,
              assertContinuation: () => current('continuation'),
              wait,
              sendPrompt: sendRawPrompt,
              setSeedActive: (flag) => {
                seedReplayActive = active = promptInFlight = flag;
                if (flag) armIdleWatchdog();
                else clearIdleWatchdog();
              },
              getFailure: () => failure,
              onSeedUsage: (u) => {
                receiptUsage = u;
              },
              resetRoundState: resetSilentRoundState,
            })
          : undefined;
        const preMainUsage = addAcpUsage(accumulatedWarmupUsage, accumulatedSeedUsage);

        await current('continuation');
        const promptBlocks = finalizeAcpPromptBlocks(promptPayload, currentSlashCommands());
        visibleRound();
        active = true;
        promptInFlight = true;
        emitPhase('waiting_first_token', 'model_wait');
        armIdleWatchdog();
        const terminal = await wait(
          Promise.race([
            (sessionHandle
              ? sessionHandle.prompt(promptBlocks, waitingSignal)
              : client!.prompt(promptBlocks, signal)
            ).then((response) => ({ response })),
            finished.then(() => ({ finish: true as const })),
            yielded.then(() => ({ yielded: true as const })),
          ]),
        );
        promptInFlight = false;
        clearIdleWatchdog();
        clearTerminalParkTimer();
        if (yieldedHumanWait !== undefined) {
          active = false;
          if (input.signal.aborted)
            throw input.signal.reason ?? new DOMException('ACP turn aborted', 'AbortError');
          if (sessionHandle && !sessionHandle.signal.aborted)
            await sessionHandle.cancel().catch(() => {});
          else if (client && !client.signal.aborted) cancelWrite = client.cancel().catch(() => {});
          return {
            text: '',
            usageComplete: false,
            ...(preMainUsage ? { usage: preMainUsage } : {}),
            reference: { protocol: 'antigravity-cli', threadId: currentSessionId() },
            yieldedHumanWait,
          };
        }
        const finalPromptUsage =
          'response' in terminal ? parseAcpPromptUsage(terminal.response.usage) : undefined;
        const usage = addAcpUsage(preMainUsage, finalPromptUsage);
        receiptUsage = addAcpUsage(accumulatedSeedUsage, finalPromptUsage);
        if ('response' in terminal && terminal.response.stopReason !== 'end_turn')
          throw new AntigravityAcpStopError(terminal.response.stopReason);
        const terminalStopReason =
          'response' in terminal ? terminal.response.stopReason : undefined;
        const tryKeepAliveSession = (): AntigravityAcpSessionKeepAliveInfo | undefined => {
          const ineligible =
            options.keepAliveSessionOnSuccess !== true ||
            terminalStopReason !== 'end_turn' ||
            failure !== undefined ||
            waitingSignal.aborted ||
            finishAccepted;
          if (ineligible || !sessionHandle || sessionHandle.signal.aborted) return undefined;
          keptAlive = true;
          sessionHandle.rebindCallbacks(null);
          const occ = occupancy !== undefined ? { lastOccupancy: occupancy } : {};
          return {
            handle: sessionHandle,
            turnCommittedMessages: [...turnCommittedMessages],
            ...occ,
          };
        };
        if (terminalParkArmed) {
          if (pendingToolCount > 0) throw new Error('acp-spike-terminal-with-pending-tool');
          active = false;
          const keptAliveSession = tryKeepAliveSession();
          return {
            text: '',
            usageComplete: false,
            ...(usage ? { usage } : {}),
            reference: { protocol: 'antigravity-cli', threadId: currentSessionId() },
            ...(keptAliveSession ? { keptAliveSession, terminalParked: true } : {}),
          };
        }
        if (structuredText === undefined) {
          outputFilter.flush();
          if (
            !hadToolCall &&
            text.trim().length === 0 &&
            (outputFilter.modelUnavailableSeen || hadReasoning || outputFilter.invalidOutputSeen)
          ) {
            const isUnavailable = outputFilter.modelUnavailableSeen;
            throw new AntigravityAcpSilentError({
              code: isUnavailable ? 'cli-acp-model-unavailable' : 'cli-acp-empty-degenerated-turn',
              failureKind: 'acp-executor',
              stage: isUnavailable ? 'model-unavailable' : 'empty-degenerated-turn',
              retryable: true,
            });
          }
        }
        if (structured && structuredText === undefined)
          throw new Error('cli-acp-structured-finish-missing');
        if (!finishAccepted && pendingToolCount > 0)
          throw new Error('acp-spike-terminal-with-pending-tool');
        await current();
        active = false;
        const finalText = structuredText ?? text;
        if (structuredText !== undefined) callbacks.onDelta('text', structuredText);
        turnCommittedMessages.push({
          role: 'assistant',
          content: finalText,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        });
        const keptAliveSession = tryKeepAliveSession();
        if (client && 'response' in terminal) await client.closeSession(signal);
        return {
          text: finalText,
          ...(reasoning ? { reasoning } : {}),
          usageComplete: false,
          ...(usage ? { usage } : {}),
          reference: { protocol: 'antigravity-cli', threadId: currentSessionId() },
          ...(keptAliveSession ? { keptAliveSession } : {}),
        };
      } catch (error) {
        failure ??= error;
        if (receiptUsage) callbacks.onUsage(receiptUsage, `${prefix}:acp:interrupted`);
        throw failure;
      } finally {
        promptInFlight = warmupProbeActive = active = false;
        outputFilter.setWarmupProbeActive(false);
        clearIdleWatchdog();
        clearTerminalParkTimer();
        signal.removeEventListener('abort', onAbort);
        detachSlotFault?.();
        const yieldCloseReason =
          yieldedHumanWait !== undefined ? new AntigravityAcpHumanWaitYieldAbortError() : undefined;
        if (sessionHandle && !keptAlive) {
          controller.abort(
            yieldCloseReason ?? failure ?? new DOMException('ACP session finished', 'AbortError'),
          );
          await sessionHandle.retire(failure ?? yieldCloseReason);
        } else if (client) {
          if (yieldCloseReason !== undefined || finishAccepted) {
            controller.abort(
              yieldCloseReason ?? new DOMException('ACP session finished', 'AbortError'),
            );
          }
          if (cancelWrite && !client.signal.aborted) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                cancelWrite,
                client.closed,
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, CANCEL_WRITE_TIMEOUT_MS);
                }),
              ]);
            } finally {
              clearTimeout(timer);
            }
          }
          client.close(failure ?? yieldCloseReason);
        }
      }
    },
  };
}
