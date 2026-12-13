/** Presentation seams only. Resource/configuration and query history remain host-owned. */
export type RerankTranslate = (key: string, vars?: Record<string, string | number>) => string;

export type RerankerResourceState =
  | 'missing'
  | 'downloading'
  | 'checking'
  | 'ready'
  | 'loading'
  | 'loaded'
  | 'error';
export type RerankerResourceAction =
  | 'inspect'
  | 'download'
  | 'cancel-download'
  | 'load'
  | 'unload'
  | 'retry';

export interface RerankerResourceSnapshot {
  readonly state: RerankerResourceState;
  readonly model: string | null;
  readonly revision: string | null;
  readonly runtimeAvailable: boolean | null;
  readonly runtimeReason?: string;
  readonly files: 'missing' | 'retained' | 'unknown';
  readonly offline: boolean;
  readonly totalBytes?: number | null;
  readonly fileCount?: number | null;
  readonly receivedBytes?: number | null;
  readonly verifiedFiles?: number | null;
  readonly speedBytesPerSec?: number | null;
  readonly error?: string;
}

/** Structurally accepts the host's frozen RerankTrace; never import shell code here. */
export interface RerankDetailsTrace {
  readonly requestId?: string;
  readonly logicalQueryId?: string;
  readonly projectId?: string;
  readonly selectionRevision?: string;
  readonly recipe: string;
  readonly model: string | null;
  /** Supply only when captured by the producer, never from the current assignment. */
  readonly modelRevision?: string;
  readonly state: 'not-run' | 'succeeded' | 'fallback' | 'cancelled';
  readonly reason?: string;
  readonly candidateCount: number;
  readonly windowSlots: number;
  readonly eligibleCount: number;
  readonly submittedPairs: number;
  readonly returnedScores: number;
  /** These are not derivable from returnedScores. Missing means unrecorded. */
  readonly adoptedCount?: number;
  readonly sentToWriterCount?: number;
  readonly windows: readonly RerankDetailsWindow[];
  readonly skipped: readonly { readonly index: number; readonly reason: string }[];
}

export interface RerankDetailsWindow {
  readonly candidateId: string;
  readonly sourceRevision: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly metadata: string;
  readonly pairTokens?: number;
  readonly fingerprint?: string;
}

/** Original candidate indices belong to the trace, not the current displayed order. */
export interface RerankDetailsCandidate {
  readonly index: number;
  readonly candidateId: string;
  readonly title: string;
  readonly sourceId: string;
  readonly sourceRevision?: string;
  readonly textKind: 'text' | 'reliable-ocr' | 'image' | 'unreliable-ocr';
}

export interface RerankSourceRequest {
  readonly candidateId: string;
  readonly sourceId?: string;
  readonly sourceRevision?: string;
  /** UTF-16 character offsets, [start, end), from the recorded input window. */
  readonly start?: number;
  readonly end?: number;
}
