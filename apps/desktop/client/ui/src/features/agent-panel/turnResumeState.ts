import type { AgentRunOutcome } from '../../shared/store/agentEvents';
import type { AgentMessage } from '../../shared/store/agentSlice';
import { isHiddenSystemUserMessage, lastRetryableUserMessage } from './messageGrouping';

export interface CanContinueAbortedTurnInput {
  isRunning: boolean;
  hasStreamingMessage: boolean;
  error: string | null | undefined;
  agentSessionStatus: string | null | undefined;
  runOutcome: AgentRunOutcome | undefined;
  messages: readonly AgentMessage[];
  lastRenderableMessage?: AgentMessage;
  disabled: boolean;
}

export function canContinueAbortedTurn(input: CanContinueAbortedTurnInput): boolean {
  const {
    isRunning,
    hasStreamingMessage,
    error,
    agentSessionStatus,
    runOutcome,
    messages,
    disabled,
  } = input;
  if (isRunning || hasStreamingMessage || error || agentSessionStatus === 'interrupted')
    return false;
  if (messages.length === 0 || disabled) return false;
  const lastMsg = input.lastRenderableMessage ?? findLastRenderableMessage(messages);
  return (
    runOutcome === 'aborted' ||
    agentSessionStatus === 'aborted' ||
    lastMsg?.kind === 'aborted_partial'
  );
}

function findLastRenderableMessage(messages: readonly AgentMessage[]): AgentMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!isHiddenSystemUserMessage(messages[i])) return messages[i];
  }
  return undefined;
}

export function resolveContinueTargetUserMessageId(
  messages: readonly AgentMessage[],
): string | undefined {
  return lastRetryableUserMessage(messages)?.id;
}
