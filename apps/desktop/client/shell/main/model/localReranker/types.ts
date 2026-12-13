import type { LocalResourcePriority } from '../../runtime/localResources';

export const GTE_RECIPE = 'gte-multilingual-q8:pair512:raw-logit:single-evidence:v1';
export interface RerankRequestIdentity {
  projectId: string;
  requestId: string;
  logicalQueryId: string;
  priority: LocalResourcePriority;
  signal?: AbortSignal;
}
export interface RerankIdentity extends RerankRequestIdentity {
  selectionRevision: string;
}
/** Supplied by qualified retrieval, never inferred from a filename or OCR text length. */
export interface RerankEvidence {
  candidateId: string;
  sourceRevision: string;
  textKind: 'text' | 'reliable-ocr' | 'image' | 'unreliable-ocr';
  body: string;
  metadata?: string;
  primarySpan?: { start: number; end: number };
  /** Current qualified source interval in UTF-16 characters; body is exactly this interval. */
  sourceStart?: number;
}
export interface RerankWindow {
  candidateId: string;
  sourceRevision: string;
  start: number;
  end: number;
  text: string;
  metadata: string;
  /** Absent for a remote input whose tokenizer/artifact identity was not observed. */
  pairTokens?: number;
  fingerprint?: string;
}
export interface PairTokenizer {
  count(text: string, signal?: AbortSignal): Promise<number>;
  countPair(query: string, document: string, signal?: AbortSignal): Promise<number>;
}
export interface LocalRerankSession {
  readonly tokenizer: PairTokenizer;
  readonly fingerprint: string;
  score(
    query: string,
    documents: readonly string[],
    signal: AbortSignal,
    observation?: RerankScoreObservation,
  ): Promise<number[]>;
  dispose(signal?: AbortSignal): Promise<void>;
}
export interface RerankScoreObservation {
  onDispatch?(): void;
  onReturned?(count: number): void;
}
/** Cleanup failed; the exact retained owner must not be treated as successfully unloaded. */
export class LocalRerankCleanupError extends AggregateError {}
/** Logical waiting only. Native callbacks separately retain physical completion/exit ownership. */
export async function waitForRerank<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {});
    throw signal.reason;
  }
  let abort!: () => void;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
export interface LocalRerankBackend {
  /** Worker owner performs verified offline loading; caller holds the shared load lane. */
  load(signal: AbortSignal): Promise<LocalRerankSession>;
}
export type RerankReason =
  | 'empty-query'
  | 'query-over-budget'
  | 'no-eligible-text'
  | 'single-eligible'
  | 'evidence-window-unavailable'
  | 'invalid-scores'
  | 'model-unavailable'
  | 'model-resolution-failed'
  | 'endpoint-failed'
  | 'timeout'
  | 'cancelled'
  | 'source-changed';
export interface RerankTrace {
  requestId?: string;
  logicalQueryId?: string;
  projectId?: string;
  selectionRevision?: string;
  recipe: string;
  model: string | null;
  state: 'not-run' | 'succeeded' | 'fallback' | 'cancelled';
  reason?: RerankReason;
  candidateCount: number;
  windowSlots: number;
  eligibleCount: number;
  submittedPairs: number;
  returnedScores: number;
  windows: RerankWindow[];
  scores?: {
    candidateId: string;
    sourceRevision: string;
    originalIndex: number;
    inputIndex: number;
    score: number;
  }[];
  skipped: { index: number; reason: string }[];
}
