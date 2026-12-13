import type { CompactedConversation } from './compaction';
import type { PostCompactionRehydrationResult } from './contextManager';
import type { SerializedSkillRunState } from '../runtime/skillRunState';

export interface ContinuationSnapshot {
  sessionId: string;
  /** Native committed branchpoint; compacted business text is display-only. */
  nativeEntryId?: string;
  compacted: CompactedConversation;
  /** Compaction epoch recorded when this continuation snapshot was captured. */
  compactionEpoch?: number;
  /** Optional rehydrated active skill & 1,500-char chapter tail block. */
  rehydratedContext?: PostCompactionRehydrationResult;
  workflowState: {
    activeSkill?: string;
    checkpoints: string[];
    currentNodeId?: string;
    skillRunState?: SerializedSkillRunState;
  };
}

export function createContinuationSnapshot(input: ContinuationSnapshot): ContinuationSnapshot {
  return input;
}

export function restoreContinuationSnapshot(snapshot: ContinuationSnapshot): {
  sessionId: string;
  summary: string;
  tail: CompactedConversation['tail'];
  compactionEpoch?: number;
  rehydratedContext?: PostCompactionRehydrationResult;
  workflowState: ContinuationSnapshot['workflowState'];
} {
  return {
    sessionId: snapshot.sessionId,
    summary: snapshot.compacted.summary,
    tail: snapshot.compacted.tail,
    ...(snapshot.compactionEpoch !== undefined
      ? { compactionEpoch: snapshot.compactionEpoch }
      : {}),
    ...(snapshot.rehydratedContext !== undefined
      ? { rehydratedContext: snapshot.rehydratedContext }
      : {}),
    workflowState: snapshot.workflowState,
  };
}
