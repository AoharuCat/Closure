import type {
  CliGenerationMessage,
  CliTurnCallbacks,
  CliTurnCompletion,
  CliTurnInput,
  RequestTimeoutPolicy,
} from '@closure/shared-contracts';
import type { L3BridgeSessionRecord as BridgeSessionRecord } from '@closure/shell-core/core/l3RuntimePorts';
import type {
  AcpMultiplexSessionHandle,
  AntigravityAcpConnectionRouter,
  AntigravityAcpStreams,
  DisqualifiedAcpToolCallEvent,
} from './antigravityAcpClient';
import type { NativeReleasePhase } from './nativeReleaseGuard';
import type { AcpMcpToolsListReadiness } from './antigravityAcpMcpReadiness';
import type {
  AcpStreamIdleTimeoutEvent,
  AcpWarmupProbePolicy,
  AntigravityAcpHumanWaitYieldInfo,
} from './antigravityAcpTurnHelpers';

export type AntigravityAcpNativeDispatch = NonNullable<BridgeSessionRecord['nativeDispatch']>;
export type NativeDispatchResult = Awaited<ReturnType<AntigravityAcpNativeDispatch>>;

export interface QueuedToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
  readonly isFinishCall: boolean;
  readonly isHumanWaitYield: boolean;
  settled: boolean;
  resolve: (value: NativeDispatchResult) => void;
  reject: (error: unknown) => void;
}

export interface AntigravityAcpReusedSessionInput {
  readonly handle: AcpMultiplexSessionHandle;
  readonly suffixMessages: readonly CliGenerationMessage[];
  readonly prefixLength: number;
  readonly lastOccupancy?: number;
}

export interface AntigravityAcpSessionKeepAliveInfo {
  readonly handle: AcpMultiplexSessionHandle;
  readonly turnCommittedMessages: readonly CliGenerationMessage[];
  readonly lastOccupancy?: number;
}

export interface AntigravityAcpTurnResult extends CliTurnCompletion {
  readonly keptAliveSession?: AntigravityAcpSessionKeepAliveInfo;
  readonly yieldedHumanWait?: AntigravityAcpHumanWaitYieldInfo;
  readonly terminalParked?: boolean;
}

export interface AntigravityAcpTurnOptions {
  readonly streams?: AntigravityAcpStreams;
  readonly router?: AntigravityAcpConnectionRouter;
  readonly input: CliTurnInput;
  readonly callbacks: CliTurnCallbacks;
  /** Main's current source/attempt/commit guard; not a provider notification. */
  readonly assertCurrent: (phase?: NativeReleasePhase) => Promise<void>;
  readonly selectModel?: boolean;
  readonly epoch?: number;
  /** Provider workspace; the production adapter supplies its owned empty home. */
  readonly cwd?: string;
  /** Owned profile registration used by AGY, instead of a duplicate session server. */
  readonly profileMcp?: boolean;
  /** Per-session MCP server name lock in multiplexed router mode (`null` for plain text). */
  readonly expectedMcpServerName?: string | null;
  /** Invoked at the start of session retirement before `session/cancel` soft drain. */
  readonly onSessionRetireStart?: (reason?: unknown) => void | Promise<void>;
  /** Optional pre-prompt hook (e.g. staggered launch pacer) executed right before `session/prompt`. */
  readonly beforePrompt?: (signal: AbortSignal) => Promise<void>;
  /** Optional warm session checked out from `AntigravityAcpSessionPool` for incremental continuation. */
  readonly reusedSession?: AntigravityAcpReusedSessionInput;
  /** When true, return the live session handle on clean `end_turn` instead of retiring it. */
  readonly keepAliveSessionOnSuccess?: boolean;
  /** Invoked when runtime `agentCapabilities.promptCapabilities.image !== true` rejects an image turn. */
  readonly onImageCapabilityUnsupported?: () => void;
  /** Optional diagnostic observer invoked when a non-Closure-MCP `tool_call` is observed on the wire. */
  readonly onDisqualifiedToolCall?: (event: DisqualifiedAcpToolCallEvent) => void;
  /** Idle timeout (ms) before the first text chunk of a step when no Closure tool is in flight. */
  readonly preTextIdleTimeoutMs?: number;
  /** Idle timeout (ms) after text has started streaming when 0 events arrive and no Closure tool is in flight. */
  readonly postTextIdleTimeoutMs?: number;
  /** Bounded wait (ms) for ACP `end_turn` after releasing a terminal tool ack before falling back to cancel/close. */
  readonly terminalParkTimeoutMs?: number;
  /** Allow multi-round silent seed replay on cold full rebuilds between 180 KB and 540 KB. */
  readonly allowChunkedSeedReplay?: boolean;
  /** Per-RPC timeout (ms) for pre-prompt ACP handshakes (`initialize`, `openSession`/`newSession`, `selectModel`). */
  readonly prePromptRpcTimeoutMs?: number;
  /** Notified when AGY discards a partial attempt so callers can reset streamed output buffers. */
  readonly onAttemptDiscarded?: () => void;
  /** Optional diagnostic observer invoked right before the stream idle watchdog aborts a stalled turn. */
  readonly onStreamIdleTimeout?: (event: AcpStreamIdleTimeoutEvent) => void;
  /** Human-wait / long-blocking tool names that yield the ACP epoch immediately. */
  readonly yieldOnHumanWaitTools?: ReadonlySet<string>;
  /** Optional barrier awaited after resolving a regular tool call before dequeuing the next call. */
  readonly afterDispatchResolved?: (id: string) => Promise<void>;
  /** Whether the AGY binary supports `_meta.antigravity.forceAllToolsEager` (defaults to true). */
  readonly supportsEagerMcpMeta?: boolean;
  /** Optional readiness tracker for cold-start HTTP MCP `tools/list` discovery before first prompt. */
  readonly mcpReadiness?: AcpMcpToolsListReadiness;
  /** Bounded wait (ms) for initial `tools/list` on cold MCP sessions before sending first prompt. */
  readonly coldMcpToolsListWaitMs?: number;
  /** Optional bounded fallback probe invoked once if cold MCP `tools/list` times out at 0. */
  readonly onColdMcpToolsListTimeout?: (signal: AbortSignal) => Promise<void>;
  /** Hard per-epoch regular tool-call budget (`0` disables automatic low-`maxRounds` capping). */
  readonly maxEpochToolCalls?: number;
}

export type AntigravityAcpTurnRuntimeOptions = AntigravityAcpTurnOptions & {
  readonly warmupProbePolicy?: AcpWarmupProbePolicy;
  readonly onWarmupCompleted?: () => void;
  readonly postReasoningIdleTimeoutMs?: number;
  readonly requestTimeoutPolicy?: RequestTimeoutPolicy;
};
