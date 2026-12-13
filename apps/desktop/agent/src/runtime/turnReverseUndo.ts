import { createHash, randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { normalizeProjectPathKey } from './drawVariants';
import { atomicWriteTextFile, resolveSafeProjectPathReal } from './entityRenameHelpers';

/**
 * W3A Phase 3 (#7): Agent Full-Turn Reverse Hash-Safe Undo Engine (`turnReverseUndo.ts`).
 *
 * For every Agent turn, records an ordered write journal of mutated targets:
 *   - `projectPath`, `targetPath`, `targetKind`, `toolId`
 *   - `existedBefore`, `beforeHash`, `afterHash`, `beforeSnapshot`
 *
 * When undoing a turn:
 * 1. Verifies project ownership (`projectPath` match) when provided;
 * 2. Iterates strictly in **LIFO reverse order** (`seq` descending);
 * 3. Tracks `blockedTargets` (any target already skipped or failed by a newer entry in the
 *    same turn): if a file was written twice `A -> B -> C` and the author manually edited
 *    it back to `B`, skipping `seq 2` ALSO skips `seq 1` so `B` is NEVER overwritten with `A`;
 * 4. Reads current content and checks `sha256(currentContent) === entry.afterHash`;
 * 5. Never deletes a pre-existing file when `existedBefore === true && beforeSnapshot === null`
 *    (reports `failed: 'missing-before-snapshot'` instead of `remove()`);
 * 6. Returns `'all_skipped'` when every entry was safely skipped with zero restorations/failures.
 */

export type TurnWriteTargetKind = 'chapter' | 'project_yaml' | 'setting_md' | 'memory' | 'other';

export interface RecordTurnWriteInput {
  readonly sessionId: string;
  readonly turnId: string;
  /** Optional correlated turn identifiers (e.g. `turnRequestId` / `originalRequestId` aliases) that should resolve to the same turn bucket. */
  readonly aliasTurnIds?: readonly string[];
  readonly projectPath?: string;
  readonly toolId: string;
  readonly targetPath: string;
  readonly targetKind?: TurnWriteTargetKind;
  readonly existedBefore: boolean;
  readonly beforeSnapshot: string | null;
  readonly afterContent: string;
}

export interface TurnWriteEntry {
  readonly entryId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly projectPath?: string;
  readonly seq: number;
  readonly toolId: string;
  readonly targetPath: string;
  readonly targetKind: TurnWriteTargetKind;
  readonly existedBefore: boolean;
  readonly beforeHash: string | null;
  readonly afterHash: string;
  readonly beforeSnapshot: string | null;
  readonly recordedAt: number;
}

export interface TurnUndoStorageAdapter {
  read(targetPath: string): Promise<string | undefined>;
  write(targetPath: string, content: string): Promise<void>;
  remove(targetPath: string): Promise<void>;
}

export interface TurnUndoRestoredItem {
  readonly entryId: string;
  readonly seq: number;
  readonly targetPath: string;
  readonly action: 'restored-before-snapshot' | 'removed-created-file';
  readonly restoredHash: string | null;
}

export interface TurnUndoSkippedItem {
  readonly entryId: string;
  readonly seq: number;
  readonly targetPath: string;
  readonly reason: 'user-modified-after-turn' | 'target-missing-on-disk';
  readonly expectedAfterHash: string;
  readonly actualCurrentHash: string | null;
  readonly message: string;
}

export interface TurnUndoFailedItem {
  readonly entryId: string;
  readonly seq: number;
  readonly targetPath: string;
  readonly error: string;
}

export interface TurnReverseUndoReport {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: 'all_restored' | 'partial_with_skips' | 'all_skipped' | 'noop' | 'failed';
  readonly processedOrder: readonly number[];
  readonly restored: readonly TurnUndoRestoredItem[];
  readonly skipped: readonly TurnUndoSkippedItem[];
  readonly failed: readonly TurnUndoFailedItem[];
}

export function computeTurnContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function normalizeTargetKey(targetPath: string): string {
  const clean = targetPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return foldPathForDenyOrKey(clean);
}

export function createFsTurnUndoStorage(projectPath: string): TurnUndoStorageAdapter {
  const safeResolve = (relPath: string): string =>
    resolveSafeProjectPathReal(projectPath, relPath, 'turn-reverse-undo');

  return {
    async read(targetPath: string) {
      try {
        return await readFile(safeResolve(targetPath), 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
        throw err;
      }
    },
    async write(targetPath: string, content: string) {
      await atomicWriteTextFile(safeResolve(targetPath), content);
    },
    async remove(targetPath: string) {
      try {
        await unlink(safeResolve(targetPath));
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
        throw err;
      }
    },
  };
}

const MAX_JOURNALED_TURNS = 100;

interface TurnJournalBucket {
  sessionId: string;
  turnId: string;
  aliasTurnIds: Set<string>;
  projectPath?: string;
  nextSeq: number;
  entries: TurnWriteEntry[];
}

export class TurnWriteJournal {
  private readonly turns = new Map<string, TurnJournalBucket>();
  private readonly aliasIndex = new Map<string, string>();

  private turnKey(sessionId: string, turnId: string): string {
    return `${sessionId.trim() || '__default__'}::${turnId.trim()}`;
  }

  private removeBucketAliases(bucket: TurnJournalBucket): void {
    for (const aliasId of bucket.aliasTurnIds) {
      const aliasKey = this.turnKey(bucket.sessionId, aliasId);
      if (this.aliasIndex.get(aliasKey) === this.turnKey(bucket.sessionId, bucket.turnId)) {
        this.aliasIndex.delete(aliasKey);
      }
    }
  }

  private registerBucketAliases(bucket: TurnJournalBucket, aliasIds?: readonly string[]): void {
    if (!aliasIds || aliasIds.length === 0) return;
    const canonicalKey = this.turnKey(bucket.sessionId, bucket.turnId);
    for (const rawAlias of aliasIds) {
      const alias = rawAlias.trim();
      if (!alias || alias === bucket.turnId) continue;
      bucket.aliasTurnIds.add(alias);
      this.aliasIndex.set(this.turnKey(bucket.sessionId, alias), canonicalKey);
    }
  }

  private resolveBucket(sessionId: string, turnId: string): TurnJournalBucket | undefined {
    const sid = sessionId.trim() || '__default__';
    const tid = turnId.trim();
    if (!tid) return undefined;
    const directKey = this.turnKey(sid, tid);
    const direct = this.turns.get(directKey);
    if (direct) return direct;

    const aliasedKey = this.aliasIndex.get(directKey);
    if (aliasedKey) {
      const aliased = this.turns.get(aliasedKey);
      if (aliased) return aliased;
    }

    // Compatibility between `turn:<sessionId>:<reqId>` and bare `<reqId>` within the same session.
    const prefix = `turn:${sid}:`;
    const altTid = tid.startsWith(prefix) ? tid.slice(prefix.length) : `${prefix}${tid}`;
    if (altTid && altTid !== tid) {
      const altKey = this.turnKey(sid, altTid);
      const altBucket = this.turns.get(altKey);
      if (altBucket) return altBucket;
      const altAliasedKey = this.aliasIndex.get(altKey);
      if (altAliasedKey) {
        const altAliased = this.turns.get(altAliasedKey);
        if (altAliased) return altAliased;
      }
    }
    return undefined;
  }

  private assertBucketProjectMatch(bucket: TurnJournalBucket, projectPath?: string): void {
    if (!projectPath || !bucket.projectPath) return;
    if (normalizeProjectPathKey(bucket.projectPath) !== normalizeProjectPathKey(projectPath)) {
      throw new Error('turn-reverse-undo: project-mismatch');
    }
  }

  linkTurnAlias(sessionId: string, canonicalTurnId: string, aliasTurnId: string): boolean {
    const bucket = this.resolveBucket(sessionId, canonicalTurnId);
    if (!bucket) return false;
    this.registerBucketAliases(bucket, [aliasTurnId]);
    return true;
  }

  recordWrite(input: RecordTurnWriteInput): TurnWriteEntry {
    let bucket = this.resolveBucket(input.sessionId, input.turnId);
    if (!bucket) {
      const key = this.turnKey(input.sessionId, input.turnId);
      if (this.turns.size >= MAX_JOURNALED_TURNS) {
        const oldest = this.turns.keys().next().value;
        if (oldest !== undefined) {
          const evicted = this.turns.get(oldest);
          if (evicted) this.removeBucketAliases(evicted);
          this.turns.delete(oldest);
        }
      }
      bucket = {
        sessionId: input.sessionId.trim() || '__default__',
        turnId: input.turnId.trim(),
        aliasTurnIds: new Set<string>(),
        ...(input.projectPath ? { projectPath: input.projectPath } : {}),
        nextSeq: 1,
        entries: [],
      };
      this.turns.set(key, bucket);
    } else {
      this.assertBucketProjectMatch(bucket, input.projectPath);
      if (!bucket.projectPath && input.projectPath) {
        bucket.projectPath = input.projectPath;
      }
    }
    this.registerBucketAliases(bucket, [input.turnId, ...(input.aliasTurnIds ?? [])]);

    const beforeHash =
      input.existedBefore && input.beforeSnapshot !== null
        ? computeTurnContentHash(input.beforeSnapshot)
        : null;
    const afterHash = computeTurnContentHash(input.afterContent);

    const effectiveProjectPath = input.projectPath ?? bucket.projectPath;
    const entry: TurnWriteEntry = {
      entryId: `tw_${randomUUID().slice(0, 12)}`,
      sessionId: bucket.sessionId,
      turnId: bucket.turnId,
      ...(effectiveProjectPath ? { projectPath: effectiveProjectPath } : {}),
      seq: bucket.nextSeq++,
      toolId: input.toolId,
      targetPath: input.targetPath,
      targetKind: input.targetKind ?? 'other',
      existedBefore: input.existedBefore,
      beforeHash,
      afterHash,
      beforeSnapshot: input.existedBefore ? input.beforeSnapshot : null,
      recordedAt: Date.now(),
    };
    bucket.entries.push(entry);
    return { ...entry };
  }

  getTurnEntries(
    sessionId: string,
    turnId: string,
    projectPath?: string,
  ): readonly TurnWriteEntry[] {
    const bucket = this.resolveBucket(sessionId, turnId);
    if (!bucket) return [];
    this.assertBucketProjectMatch(bucket, projectPath);
    return bucket.entries.map((e) => ({ ...e }));
  }

  /**
   * Execute strict LIFO reverse hash-safe undo for a recorded Agent turn.
   */
  async undoTurn(
    sessionId: string,
    turnId: string,
    adapter: TurnUndoStorageAdapter,
    options?: { readonly projectPath?: string },
  ): Promise<TurnReverseUndoReport> {
    const entries = this.getTurnEntries(sessionId, turnId, options?.projectPath);
    return executeTurnReverseUndo({
      sessionId,
      turnId,
      entries,
      adapter,
      ...(options?.projectPath ? { projectPath: options.projectPath } : {}),
    });
  }

  evictProject(projectPath: string): void {
    const targetKey = normalizeProjectPathKey(projectPath);
    if (!targetKey) return;
    for (const [key, bucket] of this.turns.entries()) {
      if (bucket.projectPath && normalizeProjectPathKey(bucket.projectPath) === targetKey) {
        this.removeBucketAliases(bucket);
        this.turns.delete(key);
      }
    }
  }

  clearTurn(sessionId: string, turnId: string): void {
    const bucket = this.resolveBucket(sessionId, turnId);
    if (!bucket) return;
    this.removeBucketAliases(bucket);
    this.turns.delete(this.turnKey(bucket.sessionId, bucket.turnId));
  }

  clearAll(): void {
    this.turns.clear();
    this.aliasIndex.clear();
  }
}

/**
 * Pure standalone LIFO hash-safe reverse undo executor.
 */
export async function executeTurnReverseUndo(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly projectPath?: string;
  readonly entries: readonly TurnWriteEntry[];
  readonly adapter: TurnUndoStorageAdapter;
}): Promise<TurnReverseUndoReport> {
  if (input.entries.length === 0) {
    return {
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: 'noop',
      processedOrder: [],
      restored: [],
      skipped: [],
      failed: [],
    };
  }

  // Cross-project ownership guard before mutating any target
  if (input.projectPath) {
    const expectedKey = normalizeProjectPathKey(input.projectPath);
    for (const entry of input.entries) {
      if (entry.projectPath && normalizeProjectPathKey(entry.projectPath) !== expectedKey) {
        throw new Error('turn-reverse-undo: project-mismatch');
      }
    }
  }

  // Strictly LIFO reverse order by descending seq
  const reversed = [...input.entries].sort((a, b) => b.seq - a.seq);
  const processedOrder: number[] = [];
  const restored: TurnUndoRestoredItem[] = [];
  const skipped: TurnUndoSkippedItem[] = [];
  const failed: TurnUndoFailedItem[] = [];
  // Track targets whose newer write entry was skipped/failed so an earlier write
  // in the same turn can NEVER clobber a manual edit that happens to match an older hash.
  const skippedTargets = new Set<string>();

  for (const entry of reversed) {
    processedOrder.push(entry.seq);
    const targetKey = normalizeTargetKey(entry.targetPath);

    if (skippedTargets.has(targetKey)) {
      skipped.push({
        entryId: entry.entryId,
        seq: entry.seq,
        targetPath: entry.targetPath,
        reason: 'user-modified-after-turn',
        expectedAfterHash: entry.afterHash,
        actualCurrentHash: null,
        message: `turn-reverse-undo: skipped earlier write #${entry.seq} on "${entry.targetPath}" because a newer entry on the same target was skipped or failed`,
      });
      continue;
    }

    let currentContent: string | undefined;
    try {
      currentContent = await input.adapter.read(entry.targetPath);
    } catch (err) {
      skippedTargets.add(targetKey);
      failed.push({
        entryId: entry.entryId,
        seq: entry.seq,
        targetPath: entry.targetPath,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (currentContent === undefined) {
      skippedTargets.add(targetKey);
      skipped.push({
        entryId: entry.entryId,
        seq: entry.seq,
        targetPath: entry.targetPath,
        reason: 'target-missing-on-disk',
        expectedAfterHash: entry.afterHash,
        actualCurrentHash: null,
        message: `turn-reverse-undo: target "${entry.targetPath}" missing on disk; skipped #${entry.seq}`,
      });
      continue;
    }

    const currentHash = computeTurnContentHash(currentContent);
    if (currentHash !== entry.afterHash) {
      skippedTargets.add(targetKey);
      skipped.push({
        entryId: entry.entryId,
        seq: entry.seq,
        targetPath: entry.targetPath,
        reason: 'user-modified-after-turn',
        expectedAfterHash: entry.afterHash,
        actualCurrentHash: currentHash,
        message: `turn-reverse-undo: target "${entry.targetPath}" modified after turn (expected ${entry.afterHash.slice(0, 12)}, got ${currentHash.slice(0, 12)}); skipped #${entry.seq}`,
      });
      continue;
    }

    // Never delete an existing file when beforeSnapshot is missing!
    if (entry.existedBefore && entry.beforeSnapshot === null) {
      skippedTargets.add(targetKey);
      failed.push({
        entryId: entry.entryId,
        seq: entry.seq,
        targetPath: entry.targetPath,
        error: 'missing-before-snapshot',
      });
      continue;
    }

    try {
      if (entry.existedBefore && entry.beforeSnapshot !== null) {
        await input.adapter.write(entry.targetPath, entry.beforeSnapshot);
        restored.push({
          entryId: entry.entryId,
          seq: entry.seq,
          targetPath: entry.targetPath,
          action: 'restored-before-snapshot',
          restoredHash: entry.beforeHash,
        });
      } else {
        await input.adapter.remove(entry.targetPath);
        restored.push({
          entryId: entry.entryId,
          seq: entry.seq,
          targetPath: entry.targetPath,
          action: 'removed-created-file',
          restoredHash: null,
        });
      }
    } catch (err) {
      skippedTargets.add(targetKey);
      failed.push({
        entryId: entry.entryId,
        seq: entry.seq,
        targetPath: entry.targetPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const status: TurnReverseUndoReport['status'] =
    failed.length > 0
      ? 'failed'
      : restored.length === 0 && skipped.length > 0
        ? 'all_skipped'
        : skipped.length > 0
          ? 'partial_with_skips'
          : 'all_restored';

  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    status,
    processedOrder,
    restored,
    skipped,
    failed,
  };
}

const defaultTurnWriteJournal = new TurnWriteJournal();

export function getDefaultTurnWriteJournal(): TurnWriteJournal {
  return defaultTurnWriteJournal;
}
