export type ThreePointTraceStage = 'started' | 'executor_returned' | 'receipt_persisted';
export type ThreePointTraceOutcome =
  'pending' | 'ok' | 'error' | 'aborted' | 'halted' | 'budget_gated';

export interface ThreePointTraceEvent {
  readonly stage: ThreePointTraceStage;
  readonly callId: string;
  readonly toolOrOperation: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly nodeId?: string;
  readonly cardId?: string;
  readonly idempotencyKey?: string;
  readonly timestampMs: number;
  readonly durationMs?: number;
  readonly outcome: ThreePointTraceOutcome;
  readonly errorMessage?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface ThreePointTraceCallRecord {
  readonly callId: string;
  readonly toolOrOperation: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly nodeId?: string;
  readonly cardId?: string;
  readonly idempotencyKey?: string;
  readonly startedAtMs: number;
  readonly executorReturnedAtMs?: number;
  readonly receiptPersistedAtMs?: number;
  readonly durationMs?: number;
  readonly lastStage: ThreePointTraceStage;
  readonly outcome: ThreePointTraceOutcome;
  readonly errorMessage?: string;
}

export interface RuntimeThreePointTraceOptions {
  readonly maxEvents?: number;
  readonly maxCalls?: number;
  readonly now?: () => number;
  readonly onEvent?: (event: ThreePointTraceEvent) => void;
}

export class RuntimeThreePointTrace {
  private readonly maxEvents: number;
  private readonly maxCalls: number;
  private readonly now: () => number;
  private readonly onEvent?: (event: ThreePointTraceEvent) => void;
  private readonly events: ThreePointTraceEvent[] = [];
  private readonly calls = new Map<string, ThreePointTraceCallRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();

  constructor(options?: RuntimeThreePointTraceOptions) {
    this.maxEvents = Math.max(32, Math.trunc(options?.maxEvents ?? 1000));
    this.maxCalls = Math.max(16, Math.trunc(options?.maxCalls ?? 400));
    this.now = options?.now ?? (() => Date.now());
    this.onEvent = options?.onEvent;
  }

  private pushEvent(event: ThreePointTraceEvent): ThreePointTraceEvent {
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    try {
      this.onEvent?.(event);
    } catch {
      // Trace observers are strictly non-fatal.
    }
    return event;
  }

  private evictOldCallsIfNeeded(): void {
    while (this.calls.size > this.maxCalls) {
      const oldestKey = this.calls.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.calls.get(oldestKey);
      this.calls.delete(oldestKey);
      if (
        oldest?.idempotencyKey &&
        this.byIdempotencyKey.get(oldest.idempotencyKey) === oldestKey
      ) {
        this.byIdempotencyKey.delete(oldest.idempotencyKey);
      }
    }
  }

  recordStarted(input: {
    callId: string;
    toolOrOperation: string;
    sessionId?: string;
    runId?: string;
    nodeId?: string;
    cardId?: string;
    idempotencyKey?: string;
    metadata?: Record<string, unknown>;
  }): ThreePointTraceEvent {
    const ts = this.now();
    const record: ThreePointTraceCallRecord = {
      callId: input.callId,
      toolOrOperation: input.toolOrOperation,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.cardId !== undefined ? { cardId: input.cardId } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      startedAtMs: ts,
      lastStage: 'started',
      outcome: 'pending',
    };
    const previous = this.calls.get(input.callId);
    if (
      previous?.idempotencyKey &&
      previous.idempotencyKey !== input.idempotencyKey &&
      this.byIdempotencyKey.get(previous.idempotencyKey) === input.callId
    ) {
      this.byIdempotencyKey.delete(previous.idempotencyKey);
    }
    this.calls.set(input.callId, record);
    if (input.idempotencyKey) this.byIdempotencyKey.set(input.idempotencyKey, input.callId);
    this.evictOldCallsIfNeeded();
    return this.pushEvent({
      stage: 'started',
      callId: input.callId,
      toolOrOperation: input.toolOrOperation,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.cardId !== undefined ? { cardId: input.cardId } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      timestampMs: ts,
      outcome: 'pending',
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    });
  }

  recordExecutorReturned(
    callId: string,
    input: {
      outcome: Exclude<ThreePointTraceOutcome, 'pending'>;
      errorMessage?: string;
      metadata?: Record<string, unknown>;
    },
  ): ThreePointTraceEvent | undefined {
    const existing = this.calls.get(callId);
    if (!existing) return undefined;
    const ts = this.now();
    const durationMs = Math.max(0, ts - existing.startedAtMs);
    const updated: ThreePointTraceCallRecord = {
      ...existing,
      executorReturnedAtMs: ts,
      durationMs,
      lastStage: 'executor_returned',
      outcome: input.outcome,
      ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
    };
    this.calls.set(callId, updated);
    return this.pushEvent({
      stage: 'executor_returned',
      callId: existing.callId,
      toolOrOperation: existing.toolOrOperation,
      ...(existing.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
      ...(existing.runId !== undefined ? { runId: existing.runId } : {}),
      ...(existing.nodeId !== undefined ? { nodeId: existing.nodeId } : {}),
      ...(existing.cardId !== undefined ? { cardId: existing.cardId } : {}),
      ...(existing.idempotencyKey !== undefined ? { idempotencyKey: existing.idempotencyKey } : {}),
      timestampMs: ts,
      durationMs,
      outcome: input.outcome,
      ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    });
  }

  recordReceiptPersisted(
    callId: string,
    input?: {
      outcome?: Exclude<ThreePointTraceOutcome, 'pending'>;
      errorMessage?: string;
      metadata?: Record<string, unknown>;
    },
  ): ThreePointTraceEvent | undefined {
    const existing = this.calls.get(callId);
    if (!existing) return undefined;
    const ts = this.now();
    const durationMs = Math.max(0, ts - existing.startedAtMs);
    const outcome = input?.outcome ?? (existing.outcome === 'pending' ? 'ok' : existing.outcome);
    const updated: ThreePointTraceCallRecord = {
      ...existing,
      receiptPersistedAtMs: ts,
      durationMs,
      lastStage: 'receipt_persisted',
      outcome,
      ...(input?.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
    };
    this.calls.set(callId, updated);
    return this.pushEvent({
      stage: 'receipt_persisted',
      callId: existing.callId,
      toolOrOperation: existing.toolOrOperation,
      ...(existing.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
      ...(existing.runId !== undefined ? { runId: existing.runId } : {}),
      ...(existing.nodeId !== undefined ? { nodeId: existing.nodeId } : {}),
      ...(existing.cardId !== undefined ? { cardId: existing.cardId } : {}),
      ...(existing.idempotencyKey !== undefined ? { idempotencyKey: existing.idempotencyKey } : {}),
      timestampMs: ts,
      durationMs,
      outcome,
      ...(updated.errorMessage !== undefined ? { errorMessage: updated.errorMessage } : {}),
      ...(input?.metadata !== undefined ? { metadata: input.metadata } : {}),
    });
  }

  getCall(callId: string): ThreePointTraceCallRecord | undefined {
    return this.calls.get(callId);
  }

  getByIdempotencyKey(idempotencyKey: string): ThreePointTraceCallRecord | undefined {
    const callId = this.byIdempotencyKey.get(idempotencyKey);
    return callId ? this.calls.get(callId) : undefined;
  }

  hasPersistedIdempotencyKey(idempotencyKey: string): boolean {
    const rec = this.getByIdempotencyKey(idempotencyKey);
    return rec?.lastStage === 'receipt_persisted';
  }

  listIncompleteCalls(filter?: {
    runId?: string;
    sessionId?: string;
  }): ThreePointTraceCallRecord[] {
    const out: ThreePointTraceCallRecord[] = [];
    for (const rec of this.calls.values()) {
      if (rec.lastStage === 'receipt_persisted') continue;
      if (filter?.runId !== undefined && rec.runId !== filter.runId) continue;
      if (filter?.sessionId !== undefined && rec.sessionId !== filter.sessionId) continue;
      out.push(rec);
    }
    return out;
  }

  listEvents(filter?: {
    callId?: string;
    runId?: string;
    sessionId?: string;
  }): ThreePointTraceEvent[] {
    return this.events.filter((ev) => {
      if (filter?.callId !== undefined && ev.callId !== filter.callId) return false;
      if (filter?.runId !== undefined && ev.runId !== filter.runId) return false;
      if (filter?.sessionId !== undefined && ev.sessionId !== filter.sessionId) return false;
      return true;
    });
  }

  clear(): void {
    this.events.length = 0;
    this.calls.clear();
    this.byIdempotencyKey.clear();
  }
}

const sharedRuntimeThreePointTrace = new RuntimeThreePointTrace();

export function getSharedRuntimeThreePointTrace(): RuntimeThreePointTrace {
  return sharedRuntimeThreePointTrace;
}
