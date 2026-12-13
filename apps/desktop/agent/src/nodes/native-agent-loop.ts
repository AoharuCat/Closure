import type {
  GenerateFallbackEntry,
  PiNativeChildInput,
  ThinkingControl,
} from '@closure/shared-contracts';
import type { ExplicitChildTerminal, SessionMessage, ToolDefinition } from '../types';
import {
  SPECIALIST_TOOL_GUIDE_MARKER,
  buildSpecialistRoleToolGuide,
} from '../runtime/workflow/roleToolGuides';

export type AgentLoopStatus = 'stopped' | 'turn_end' | 'consecutive_errors';

export interface AgentLoopInput {
  userPrompt: string;
  /** Phase/retry observations; the native conversation owns its actual history. */
  priorMessages?: SessionMessage[];
}

export interface AgentLoopResult {
  status: AgentLoopStatus;
  content: string;
  messages: SessionMessage[];
  rounds: number;
  /** Actual native terminal observation; absence is not proof of completeness. */
  terminal?: ExplicitChildTerminal;
  /** Committed predecessor projection, revalidated by the existing native host. */
  continuation?: NativeAgentLoopContinuation;
}

export interface NativeAgentLoopContinuation {
  turnSequence: number;
  predecessor: NonNullable<PiNativeChildInput['contextContinuation']>;
}

export class NativeAgentLoopUnavailableError extends Error {
  constructor(
    readonly reason:
      | 'ports-unavailable'
      | 'project-unavailable'
      | 'model-unsupported'
      | 'session-unavailable',
    detail?: string,
  ) {
    super(`native-agent-loop:${reason}${detail ? `:${detail}` : ''}`);
    this.name = 'NativeAgentLoopUnavailableError';
  }
}

/** One native conversation across a node's phases and parsing retries. */
export interface NativeAgentLoopSession {
  loop(args: {
    role?: 'writer-draft' | 'writer-selfcheck';
    phase?: 'verification' | 'writing' | 'declaration';
    stopMarker: string;
    systemPrompt: string;
    tools: readonly ToolDefinition[];
    stablePrefix: readonly SessionMessage[];
    modelRef?: { keyId: string; modelId: string };
    thinking?: ThinkingControl;
    fallbacks?: GenerateFallbackEntry[];
    onDelta?: (d: { messageId: string; channel: 'text' | 'reasoning'; delta: string }) => void;
    onFallback?: (event: {
      from: { keyId: string; modelId: string };
      to: { keyId: string; modelId: string };
      reason: string;
      attempt: number;
    }) => void;
    onToolCall?: (d: {
      runId?: string;
      phase?: string;
      nodeId?: string;
      toolName: string;
      args?: unknown;
      inputSummary: string;
      resultCount: number;
      status: 'ok' | 'error';
    }) => void;
    /** Historical phase estimate for observation; never an execution limit. */
    budget: number;
  }): (input: AgentLoopInput) => Promise<AgentLoopResult>;
}

export type CreateNativeAgentLoopSession = (args: {
  lane: 'writer' | 'verify';
  modelRefs: readonly ({ keyId: string; modelId: string } | undefined)[];
  signal?: AbortSignal;
  continuation?: NativeAgentLoopContinuation;
}) => Promise<NativeAgentLoopSession>;

export function injectNativeLoopRoleToolGuide(args: {
  lane: 'writer' | 'verify';
  role?: 'writer-draft' | 'writer-selfcheck';
  systemPrompt: string;
  tools: readonly ToolDefinition[];
}): string {
  if (args.systemPrompt.includes(SPECIALIST_TOOL_GUIDE_MARKER)) {
    return args.systemPrompt;
  }
  const logicalRole = args.lane === 'verify' ? 'retrieval-agent' : 'draft-writer-agent';
  const guide = buildSpecialistRoleToolGuide({
    role: logicalRole,
    availableToolIds: args.tools.map((tool) => tool.id),
  });
  if (!guide) return args.systemPrompt;
  return args.systemPrompt.trim().length > 0 ? `${args.systemPrompt}\n\n---\n${guide}` : guide;
}

export async function requireNativeAgentLoopSession(
  factory: CreateNativeAgentLoopSession | undefined,
  args: Parameters<CreateNativeAgentLoopSession>[0],
): Promise<NativeAgentLoopSession> {
  if (!factory) throw new NativeAgentLoopUnavailableError('ports-unavailable', args.lane);
  const session = await factory(args);
  if (!session) throw new NativeAgentLoopUnavailableError('session-unavailable', args.lane);
  return {
    loop(loopArgs) {
      return session.loop({
        ...loopArgs,
        systemPrompt: injectNativeLoopRoleToolGuide({
          lane: args.lane,
          role: loopArgs.role,
          systemPrompt: loopArgs.systemPrompt,
          tools: loopArgs.tools,
        }),
      });
    },
  };
}
