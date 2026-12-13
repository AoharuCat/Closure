import type { MessageRole } from '../types';

export interface CompactConversationInput {
  sessionId: string;
  messages: Array<{
    id: string;
    role: MessageRole;
    content: string;
    createdAt: number;
  }>;
  preserveLast?: number;
}

export interface CompactedConversation {
  sessionId: string;
  summary: string;
  tail: CompactConversationInput['messages'];
  compactionEpoch?: number;
}

export function compactConversation(input: CompactConversationInput): CompactedConversation {
  const preserveLast = Math.max(0, input.preserveLast ?? 2);
  const summaryMessages = input.messages.slice(
    0,
    Math.max(0, input.messages.length - preserveLast),
  );
  const tail = preserveLast > 0 ? input.messages.slice(-preserveLast) : [];

  return {
    sessionId: input.sessionId,
    summary: summaryMessages.map((message) => `${message.role}: ${message.content}`).join('\n'),
    tail,
  };
}

// Re-export LLM-based compaction, 50% deterministic pruning, and rehydration helpers
export { compactWithSummarization } from './summarizer';
export type { CompactionResult, CompactionOptions, SummarizationGenerateFn } from './summarizer';
export {
  PRUNE_THRESHOLD_PERCENT,
  SUMMARIZE_THRESHOLD_PERCENT,
  REHYDRATION_CHAPTER_TAIL_CHARS,
  pruneContextDeterministically,
  buildPostCompactionRehydrationBlock,
} from './contextManager';
export type {
  DeterministicPruneResult,
  PostCompactionRehydrationInput,
  PostCompactionRehydrationResult,
} from './contextManager';
export {
  hasProtectedThinkingSignature,
  enforceToolPairIntegrity,
} from './exemption';
