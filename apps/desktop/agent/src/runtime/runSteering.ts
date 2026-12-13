import { randomUUID } from 'node:crypto';
import { normalizeProjectPathKey } from './drawVariants';

/**
 * W3A Phase 2 (#3): RunSteering — Mid-run user interjection queue.
 *
 * Allows the author to submit steering directives while an Agent run is active.
 * Invariants:
 * 1. Monotonic sequence numbers (`seq`) per session — consumed strictly in ascending order;
 * 2. Safe turn boundary consumption — NEVER interrupts an in-flight tool settlement
 *    (`inFlightToolSettlements > 0` defers consumption until all active tools settle);
 * 3. Atomic drain at boundary — each queued directive is consumed at most once;
 * 4. Optional `projectPath` ownership isolation & bounded LRU capacity (prevents unbounded RAM growth).
 */

export type SteeringEntryStatus = 'queued' | 'consumed' | 'cancelled';

export interface RunSteeringEntry {
  readonly id: string;
  readonly sessionId: string;
  readonly projectPath?: string;
  readonly seq: number;
  readonly text: string;
  readonly source: 'author' | 'system';
  readonly createdAt: number;
  status: SteeringEntryStatus;
  consumedAt?: number;
  consumedAtTurn?: string;
}

export interface EnqueueSteeringInput {
  readonly text: string;
  readonly source?: 'author' | 'system';
  readonly projectPath?: string;
}

export interface ConsumeSteeringResult {
  readonly consumed: boolean;
  readonly reason: 'ok' | 'empty' | 'tool-settlement-in-flight';
  readonly entries: readonly RunSteeringEntry[];
  readonly inFlightToolSettlements: number;
  readonly injectedPrompt?: string;
}

interface SessionSteeringBucket {
  projectPath?: string;
  nextSeq: number;
  inFlightToolSettlements: number;
  queue: RunSteeringEntry[];
  history: RunSteeringEntry[];
}

const MAX_STEERING_SESSIONS = 64;
const MAX_STEERING_QUEUE_PER_SESSION = 100;
const MAX_STEERING_HISTORY = 100;

export class RunSteeringManager {
  private readonly buckets = new Map<string, SessionSteeringBucket>();

  private assertBucketProjectMatch(bucket: SessionSteeringBucket, projectPath?: string): void {
    if (!projectPath || !bucket.projectPath) return;
    if (normalizeProjectPathKey(bucket.projectPath) !== normalizeProjectPathKey(projectPath)) {
      throw new Error('run-steering: project-mismatch');
    }
  }

  private getOrCreate(sessionId: string, projectPath?: string): SessionSteeringBucket {
    const key = sessionId.trim() || '__default__';
    const existing = this.buckets.get(key);
    if (existing) {
      this.assertBucketProjectMatch(existing, projectPath);
      if (!existing.projectPath && projectPath) {
        existing.projectPath = projectPath;
      }
      // Refresh LRU position
      this.buckets.delete(key);
      this.buckets.set(key, existing);
      return existing;
    }
    if (this.buckets.size >= MAX_STEERING_SESSIONS) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    const created: SessionSteeringBucket = {
      ...(projectPath ? { projectPath } : {}),
      nextSeq: 1,
      inFlightToolSettlements: 0,
      queue: [],
      history: [],
    };
    this.buckets.set(key, created);
    return created;
  }

  /** Enqueue a mid-run steering directive with a strictly monotonic sequence number. */
  enqueue(sessionId: string, input: EnqueueSteeringInput): RunSteeringEntry {
    const text = input.text.trim();
    if (!text) {
      throw new Error('run-steering: directive text must be non-empty');
    }
    const bucket = this.getOrCreate(sessionId, input.projectPath);
    if (bucket.queue.length >= MAX_STEERING_QUEUE_PER_SESSION) {
      const dropped = bucket.queue.shift();
      if (dropped) {
        dropped.status = 'cancelled';
        this.pushHistory(bucket, dropped);
      }
    }
    const effectiveProjectPath = input.projectPath ?? bucket.projectPath;
    const entry: RunSteeringEntry = {
      id: `steer_${randomUUID().slice(0, 12)}`,
      sessionId: sessionId.trim() || '__default__',
      ...(effectiveProjectPath ? { projectPath: effectiveProjectPath } : {}),
      seq: bucket.nextSeq++,
      text,
      source: input.source ?? 'author',
      createdAt: Date.now(),
      status: 'queued',
    };
    bucket.queue.push(entry);
    return { ...entry };
  }

  /** Mark start of an in-flight tool execution/settlement (blocks steering injection until settled). */
  beginToolSettlement(sessionId: string): number {
    const bucket = this.getOrCreate(sessionId);
    bucket.inFlightToolSettlements += 1;
    return bucket.inFlightToolSettlements;
  }

  /** Mark completion of an in-flight tool execution/settlement. */
  endToolSettlement(sessionId: string): number {
    const bucket = this.getOrCreate(sessionId);
    bucket.inFlightToolSettlements = Math.max(0, bucket.inFlightToolSettlements - 1);
    return bucket.inFlightToolSettlements;
  }

  isSafeBoundary(sessionId: string, projectPath?: string): boolean {
    const bucket = this.buckets.get(sessionId.trim() || '__default__');
    if (bucket) this.assertBucketProjectMatch(bucket, projectPath);
    return !bucket || bucket.inFlightToolSettlements === 0;
  }

  peekPending(sessionId: string, projectPath?: string): readonly RunSteeringEntry[] {
    const bucket = this.buckets.get(sessionId.trim() || '__default__');
    if (!bucket) return [];
    this.assertBucketProjectMatch(bucket, projectPath);
    return bucket.queue.filter((e) => e.status === 'queued').map((e) => ({ ...e }));
  }

  cancel(sessionId: string, entryId: string, projectPath?: string): boolean {
    const bucket = this.buckets.get(sessionId.trim() || '__default__');
    if (!bucket) return false;
    this.assertBucketProjectMatch(bucket, projectPath);
    const idx = bucket.queue.findIndex((e) => e.id === entryId && e.status === 'queued');
    if (idx < 0) return false;
    const [removed] = bucket.queue.splice(idx, 1);
    if (removed) {
      removed.status = 'cancelled';
      this.pushHistory(bucket, removed);
    }
    return true;
  }

  /**
   * Atomically consume all queued steering directives ONLY when at a safe turn boundary
   * (`inFlightToolSettlements === 0`). Preserves strict ascending monotonic `seq` order.
   */
  consumeAtSafeBoundary(
    sessionId: string,
    turnId?: string,
    projectPath?: string,
  ): ConsumeSteeringResult {
    const bucket = this.buckets.get(sessionId.trim() || '__default__');
    if (!bucket || bucket.queue.length === 0) {
      if (bucket) this.assertBucketProjectMatch(bucket, projectPath);
      return {
        consumed: false,
        reason: 'empty',
        entries: [],
        inFlightToolSettlements: bucket?.inFlightToolSettlements ?? 0,
      };
    }
    this.assertBucketProjectMatch(bucket, projectPath);

    if (bucket.inFlightToolSettlements > 0) {
      return {
        consumed: false,
        reason: 'tool-settlement-in-flight',
        entries: [],
        inFlightToolSettlements: bucket.inFlightToolSettlements,
      };
    }

    const drained = bucket.queue.splice(0, bucket.queue.length);
    drained.sort((a, b) => a.seq - b.seq);

    const now = Date.now();
    const consumedEntries: RunSteeringEntry[] = [];
    for (const entry of drained) {
      entry.status = 'consumed';
      entry.consumedAt = now;
      if (turnId) entry.consumedAtTurn = turnId;
      this.pushHistory(bucket, entry);
      consumedEntries.push({ ...entry });
    }

    const injectedPrompt = formatSteeringInjectionBlock(consumedEntries);
    return {
      consumed: true,
      reason: 'ok',
      entries: consumedEntries,
      inFlightToolSettlements: 0,
      injectedPrompt,
    };
  }

  getHistory(sessionId: string, projectPath?: string): readonly RunSteeringEntry[] {
    const bucket = this.buckets.get(sessionId.trim() || '__default__');
    if (!bucket) return [];
    this.assertBucketProjectMatch(bucket, projectPath);
    return bucket.history.map((e) => ({ ...e }));
  }

  evictProject(projectPath: string): void {
    const targetKey = normalizeProjectPathKey(projectPath);
    if (!targetKey) return;
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.projectPath && normalizeProjectPathKey(bucket.projectPath) === targetKey) {
        this.buckets.delete(key);
      }
    }
  }

  clearSession(sessionId: string): void {
    this.buckets.delete(sessionId.trim() || '__default__');
  }

  private pushHistory(bucket: SessionSteeringBucket, entry: RunSteeringEntry): void {
    bucket.history.push(entry);
    while (bucket.history.length > MAX_STEERING_HISTORY) {
      bucket.history.shift();
    }
  }
}

export function formatSteeringInjectionBlock(entries: readonly RunSteeringEntry[]): string {
  if (entries.length === 0) return '';
  const lines = [
    '## [Author Mid-Run Steering Directives — Prioritize Immediately]',
    ...entries.map((e) => `- (#${e.seq}) ${e.text}`),
  ];
  return lines.join('\n');
}

export function createRunSteeringManager(): RunSteeringManager {
  return new RunSteeringManager();
}

const defaultRunSteering = new RunSteeringManager();

export function getDefaultRunSteeringManager(): RunSteeringManager {
  return defaultRunSteering;
}
