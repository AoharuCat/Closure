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

export const MID_RUN_STEERING_DIRECTIVES_KEY = 'mid_run_steering_directives' as const;
const MID_RUN_STEERING_CURSORS_KEY = '__mid_run_steering_cursors' as const;

export interface MidRunSteeringDirectiveEntry {
  readonly nodeId: string;
  readonly messages: readonly string[];
  readonly injectedAt: string;
}

export interface RunSteeringEntry {
  readonly id: string;
  readonly sessionId: string;
  readonly projectPath?: string;
  readonly seq: number;
  readonly text: string;
  readonly source: 'author' | 'system';
  readonly createdAt: number;
  readonly dedupeKey?: string;
  status: SteeringEntryStatus;
  consumedAt?: number;
  consumedAtTurn?: string;
}

export interface EnqueueSteeringInput {
  readonly text: string;
  readonly source?: 'author' | 'system';
  readonly projectPath?: string;
  readonly dedupeKey?: string;
  readonly onConsumed?: (entry: RunSteeringEntry) => void;
}

export interface ToolSettlementOptions {
  readonly longRunningChain?: boolean;
}

export interface ConsumeSteeringOptions {
  readonly allowChainNodeBoundary?: boolean;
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
  inFlightChainOrchestrations: number;
  activeChainCount: number;
  queue: RunSteeringEntry[];
  history: RunSteeringEntry[];
  seenDedupeKeys: Set<string>;
}

const MAX_STEERING_SESSIONS = 64;
const MAX_STEERING_QUEUE_PER_SESSION = 100;
const MAX_STEERING_HISTORY = 100;
const MAX_DEDUPE_KEYS = 256;

export class RunSteeringManager {
  private readonly buckets = new Map<string, SessionSteeringBucket>();
  private readonly consumedCallbacks = new WeakMap<
    RunSteeringEntry,
    (entry: RunSteeringEntry) => void
  >();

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
      inFlightChainOrchestrations: 0,
      activeChainCount: 0,
      queue: [],
      history: [],
      seenDedupeKeys: new Set<string>(),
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
    const dedupeKey = input.dedupeKey?.trim() || undefined;
    if (dedupeKey && bucket.seenDedupeKeys.has(dedupeKey)) {
      const existing =
        bucket.queue.find((e) => e.dedupeKey === dedupeKey) ??
        bucket.history.find((e) => e.dedupeKey === dedupeKey);
      if (existing) return { ...existing };
    }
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
      ...(dedupeKey ? { dedupeKey } : {}),
      status: 'queued',
    };
    if (dedupeKey) {
      bucket.seenDedupeKeys.add(dedupeKey);
      while (bucket.seenDedupeKeys.size > MAX_DEDUPE_KEYS) {
        const oldestKey = bucket.seenDedupeKeys.values().next().value;
        if (oldestKey === undefined) break;
        bucket.seenDedupeKeys.delete(oldestKey);
      }
    }
    if (input.onConsumed) this.consumedCallbacks.set(entry, input.onConsumed);
    bucket.queue.push(entry);
    return { ...entry };
  }

  /** Mark start of an in-flight tool execution/settlement (blocks steering injection until settled). */
  beginToolSettlement(sessionId: string, options?: ToolSettlementOptions): number {
    const bucket = this.getOrCreate(sessionId);
    bucket.inFlightToolSettlements += 1;
    if (options?.longRunningChain === true) bucket.inFlightChainOrchestrations += 1;
    return bucket.inFlightToolSettlements;
  }

  /** Mark completion of an in-flight tool execution/settlement. */
  endToolSettlement(sessionId: string, options?: ToolSettlementOptions): number {
    const bucket = this.getOrCreate(sessionId);
    bucket.inFlightToolSettlements = Math.max(0, bucket.inFlightToolSettlements - 1);
    if (options?.longRunningChain === true) {
      bucket.inFlightChainOrchestrations = Math.max(0, bucket.inFlightChainOrchestrations - 1);
    }
    return bucket.inFlightToolSettlements;
  }

  /** Register an active chapter chain run on this session so Workbench steering bridges into it. */
  beginChainRun(sessionId: string, projectPath?: string): number {
    const bucket = this.getOrCreate(sessionId, projectPath);
    bucket.activeChainCount += 1;
    return bucket.activeChainCount;
  }

  /** Unregister an active chapter chain run on this session and prune empty idle buckets. */
  endChainRun(sessionId: string): number {
    const key = sessionId.trim() || '__default__';
    const bucket = this.buckets.get(key);
    if (!bucket) return 0;
    bucket.activeChainCount = Math.max(0, bucket.activeChainCount - 1);
    if (
      bucket.activeChainCount === 0 &&
      bucket.queue.length === 0 &&
      bucket.inFlightToolSettlements === 0 &&
      bucket.inFlightChainOrchestrations === 0 &&
      bucket.history.length === 0
    ) {
      this.buckets.delete(key);
      return 0;
    }
    return bucket.activeChainCount;
  }

  /** Returns true when a chapter chain (or outer write_chapter orchestration) is active on this session. */
  hasActiveChain(sessionId: string, projectPath?: string): boolean {
    const bucket = this.buckets.get(sessionId.trim() || '__default__');
    if (!bucket) return false;
    this.assertBucketProjectMatch(bucket, projectPath);
    return bucket.activeChainCount > 0 || bucket.inFlightChainOrchestrations > 0;
  }

  isSafeBoundary(
    sessionId: string,
    projectPath?: string,
    options?: ConsumeSteeringOptions,
  ): boolean {
    const bucket = this.buckets.get(sessionId.trim() || '__default__');
    if (bucket) this.assertBucketProjectMatch(bucket, projectPath);
    if (!bucket) return true;
    const blocking =
      options?.allowChainNodeBoundary === true
        ? Math.max(0, bucket.inFlightToolSettlements - bucket.inFlightChainOrchestrations)
        : bucket.inFlightToolSettlements;
    return blocking === 0;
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

  cancelByDedupeKey(sessionId: string, dedupeKey: string, projectPath?: string): boolean {
    const key = dedupeKey.trim();
    if (!key) return false;
    const bucket = this.buckets.get(sessionId.trim() || '__default__');
    if (!bucket) return false;
    this.assertBucketProjectMatch(bucket, projectPath);
    const idx = bucket.queue.findIndex((e) => e.dedupeKey === key && e.status === 'queued');
    if (idx < 0) return false;
    const [removed] = bucket.queue.splice(idx, 1);
    if (removed) {
      removed.status = 'cancelled';
      this.pushHistory(bucket, removed);
    }
    return true;
  }

  /**
   * Atomically consume all queued steering directives ONLY when at a safe boundary.
   * For outer dialogue turns, requires `inFlightToolSettlements === 0`; for in-chain safe node
   * boundaries (`allowChainNodeBoundary: true`), excludes only the outer long-running chain
   * orchestration while still blocking whenever any real sub-tool settlement is in flight.
   */
  consumeAtSafeBoundary(
    sessionId: string,
    turnId?: string,
    projectPath?: string,
    options?: ConsumeSteeringOptions,
  ): ConsumeSteeringResult {
    const bucket = this.buckets.get(sessionId.trim() || '__default__');
    const blockingSettlements = !bucket
      ? 0
      : options?.allowChainNodeBoundary === true
        ? Math.max(0, bucket.inFlightToolSettlements - bucket.inFlightChainOrchestrations)
        : bucket.inFlightToolSettlements;
    if (!bucket || bucket.queue.length === 0) {
      if (bucket) this.assertBucketProjectMatch(bucket, projectPath);
      return {
        consumed: false,
        reason: 'empty',
        entries: [],
        inFlightToolSettlements: blockingSettlements,
      };
    }
    this.assertBucketProjectMatch(bucket, projectPath);

    if (blockingSettlements > 0) {
      return {
        consumed: false,
        reason: 'tool-settlement-in-flight',
        entries: [],
        inFlightToolSettlements: blockingSettlements,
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
      const snapshot = { ...entry };
      consumedEntries.push(snapshot);
      const cb = this.consumedCallbacks.get(entry);
      if (cb) {
        try {
          cb(snapshot);
        } catch {
          // Best-effort bridge notification; never breaks atomic steering drain.
        }
      }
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

/**
 * Consume newly arrived mid-run steering directives from `run.artifacts['mid_run_steering_directives']`
 * for a given downstream chain node, advancing a per-consumer cursor so directives never stack or
 * duplicate across revision loops. Pass `includeAllDeduped: true` for nodes that rebuild their
 * output artifact from scratch on recompile (e.g. `brief-compiler-node`).
 */
export function consumeChainSteeringDirectivesForNode(
  artifacts: Record<string, unknown>,
  consumerId: string,
  options?: { readonly includeAllDeduped?: boolean },
): string[] {
  const raw = artifacts[MID_RUN_STEERING_DIRECTIVES_KEY];
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const cursorsRaw = artifacts[MID_RUN_STEERING_CURSORS_KEY];
  const cursors: Record<string, number> =
    cursorsRaw && typeof cursorsRaw === 'object' && !Array.isArray(cursorsRaw)
      ? { ...(cursorsRaw as Record<string, number>) }
      : {};
  const prevCursor =
    typeof cursors[consumerId] === 'number' && Number.isSafeInteger(cursors[consumerId])
      ? Math.max(0, cursors[consumerId])
      : 0;
  const startIdx = options?.includeAllDeduped === true ? 0 : Math.min(prevCursor, raw.length);
  const collected: string[] = [];
  const seen = new Set<string>();
  for (let i = startIdx; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const msgs = (entry as { messages?: unknown }).messages;
    if (!Array.isArray(msgs)) continue;
    for (const m of msgs) {
      const text = typeof m === 'string' ? m.trim() : '';
      if (!text || seen.has(text)) continue;
      seen.add(text);
      collected.push(text);
    }
  }
  cursors[consumerId] = raw.length;
  artifacts[MID_RUN_STEERING_CURSORS_KEY] = cursors;
  return collected;
}

export function formatChainSteeringDirectivesBlock(messages: readonly string[]): string {
  if (messages.length === 0) return '';
  return [
    '【作者中途纠偏指令（最高优先级，立即生效）】',
    ...messages.map((msg, idx) => `${idx + 1}. ${msg}`),
  ].join('\n');
}

export function createRunSteeringManager(): RunSteeringManager {
  return new RunSteeringManager();
}

const defaultRunSteering = new RunSteeringManager();

export function getDefaultRunSteeringManager(): RunSteeringManager {
  return defaultRunSteering;
}
