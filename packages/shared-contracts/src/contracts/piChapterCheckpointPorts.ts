import type { PiNativeLiveToolOccurrence, PiNativeOperationRef } from './piDialoguePorts';

/** Exact persisted control-state locator. It supplies no execution authority. */
export interface PiNativeChapterCheckpointRef {
  readonly projectPath: string;
  readonly parentSessionId: string;
  readonly runId: string;
  readonly revision: number;
  readonly snapshotHash: string;
}

export interface PiNativeChapterCheckpoint {
  readonly ref: PiNativeChapterCheckpointRef;
  readonly operation: PiNativeOperationRef;
  /** Main validates the complete JSON RunSnapshot; agent owns its domain type. */
  readonly snapshot: unknown;
}

/** Host-issued, process-local single-consumption token; never serialized. */
export interface PiNativeChapterCheckpointClaim {
  readonly kind: 'native-chapter-checkpoint-claim';
  /** Same captured absolute CLI deadline, never a fresh timeout. Main/agent only. */
  readonly abort: AbortSignal;
}

export interface PiNativeChapterResumeCheckpointFinishInput {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly originalRequestId: string;
  readonly status: 'completed' | 'aborted' | 'error';
}

export interface PiNativeChapterCheckpointClaimReleaseInput {
  readonly projectPath: string;
  readonly parentSessionId: string;
  readonly claim: PiNativeChapterCheckpointClaim;
  readonly memoryOnly?: true;
}

export interface PiNativeChapterCheckpointAuthorInput {
  readonly originalRequestId: string;
  readonly toolOccurrence: PiNativeLiveToolOccurrence;
  readonly params: unknown;
}
