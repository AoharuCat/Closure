/**
 * Non-blocking `AtlasSyncConflictInbox` persistence under
 * `<project>/.orison/atlas-sync-conflicts.json`.
 *
 * Under the post-write auto-reflow strategy ("auto-review -> pre-write backup -> auto-apply"),
 * clean changes land automatically on `maps/atlas.json`. ONLY entries that collide with an
 * `AuthorLock` / locked layer or fail coherence review with a hard plot/spatial conflict (or
 * unresolved review/preimage uncertainty) are queued here for non-blocking author resolution.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { ensureOrisonGitIgnore } from '@closure/storage-engine/fs/localHistory';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { getLogger } from '@closure/shell-core/logger';

const CONFLICT_INBOX_FILENAME = 'atlas-sync-conflicts.json';
const MAX_CONFLICT_ITEMS = 200;

export const atlasSyncConflictReasonSchema = z.enum([
  'author-lock',
  'hard-plot-conflict',
  'spatial-conflict',
  'review-uncertain',
  'preimage-or-validation-conflict',
]);
export type AtlasSyncConflictReason = z.infer<typeof atlasSyncConflictReasonSchema>;

export const atlasSyncConflictStatusSchema = z.enum(['open', 'resolved', 'dismissed']);
export type AtlasSyncConflictStatus = z.infer<typeof atlasSyncConflictStatusSchema>;

export const atlasSyncConflictAnchorSchema = z.object({
  chapterId: z.string().min(1),
  sourceSha256: z.string().min(1).optional(),
  startByte: z.number().int().nonnegative(),
  endByte: z.number().int().nonnegative(),
  quoteSha256: z.string().min(1),
});

export const atlasSyncConflictFindingSchema = z.object({
  code: z.string().min(1),
  target: z
    .object({
      collection: z.enum(['objects', 'connections', 'features']),
      id: z.string().min(1),
    })
    .optional(),
  message: z.string().min(1),
  anchors: z.array(atlasSyncConflictAnchorSchema).max(32).optional(),
});

export const atlasSyncConflictDiagnosticSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
});

export const atlasSyncConflictSourceSchema = z.object({
  episodeId: z.string().min(1).optional(),
  chapterId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  operationId: z.string().min(1).optional(),
  locationObjectId: z.string().min(1).optional(),
  locationId: z.string().min(1).optional(),
  intent: z.enum(['design_revision', 'story_change']).optional(),
});

export const atlasSyncConflictItemSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  status: atlasSyncConflictStatusSchema,
  reason: atlasSyncConflictReasonSchema,
  summary: z.string().min(1),
  source: atlasSyncConflictSourceSchema.default({}),
  targetIds: z.array(z.string().min(1)).default([]),
  lockedTargetIds: z.array(z.string().min(1)).default([]),
  findings: z.array(atlasSyncConflictFindingSchema).default([]),
  diagnostics: z.array(atlasSyncConflictDiagnosticSchema).default([]),
  proposedCommand: z.record(z.string(), z.unknown()).optional(),
  resolutionNote: z.string().optional(),
  resolvedAt: z.string().optional(),
});
export type AtlasSyncConflictItem = z.infer<typeof atlasSyncConflictItemSchema>;

const conflictInboxDocSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string().min(1),
  items: z.array(atlasSyncConflictItemSchema).default([]),
});
type ConflictInboxDoc = z.infer<typeof conflictInboxDocSchema>;

export interface AtlasSyncConflictInboxState {
  items: AtlasSyncConflictItem[];
  openCount: number;
  totalCount: number;
  updatedAt: string | null;
}

export interface RecordAtlasSyncConflictInput {
  id?: string;
  projectId: string;
  reason: AtlasSyncConflictReason;
  summary: string;
  source?: z.infer<typeof atlasSyncConflictSourceSchema>;
  targetIds?: string[];
  lockedTargetIds?: string[];
  findings?: z.infer<typeof atlasSyncConflictFindingSchema>[];
  diagnostics?: z.infer<typeof atlasSyncConflictDiagnosticSchema>[];
  proposedCommand?: Record<string, unknown>;
}

export function getAtlasSyncConflictInboxPath(projectPath: string): string {
  const root = path.resolve(projectPath);
  const filePath = path.join(root, WORKSPACE_DIRECTORY_NAME, CONFLICT_INBOX_FILENAME);
  assertWithinProject(root, filePath);
  return filePath;
}

function readRawInboxDoc(projectPath: string): ConflictInboxDoc {
  const filePath = getAtlasSyncConflictInboxPath(projectPath);
  if (!existsSync(filePath)) {
    return { schemaVersion: 1, updatedAt: '', items: [] };
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
    const parsed = conflictInboxDocSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    getLogger().warn(
      { projectPath, issue: parsed.error.issues[0]?.message },
      '[atlas-sync-conflict-inbox] corrupt inbox json, returning empty state',
    );
  } catch (err) {
    getLogger().warn(
      { projectPath, err: err instanceof Error ? err.message : String(err) },
      '[atlas-sync-conflict-inbox] failed reading inbox json',
    );
  }
  return { schemaVersion: 1, updatedAt: '', items: [] };
}

function writeRawInboxDoc(projectPath: string, doc: ConflictInboxDoc): void {
  const root = path.resolve(projectPath);
  ensureOrisonGitIgnore(root);
  const filePath = getAtlasSyncConflictInboxPath(root);
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  atomicWriteFileSync(filePath, JSON.stringify(doc, null, 2), 'utf-8');
}

function runWithProjectLock<T>(projectPath: string, fn: () => T | Promise<T>): Promise<T> {
  const root = path.resolve(projectPath);
  return isProjectLockHeld(root) ? Promise.resolve(fn()) : withProjectLock(root, fn);
}

/**
 * Reads the non-blocking `AtlasSyncConflictInbox` for a project.
 * Defaults to returning `'open'` items; pass `status: 'all'` to retrieve resolved/dismissed history too.
 */
export function readAtlasSyncConflictInbox(
  projectPath: string,
  options: { status?: AtlasSyncConflictStatus | 'all' } = {},
): AtlasSyncConflictInboxState {
  const doc = readRawInboxDoc(projectPath);
  const filter = options.status ?? 'open';
  const openCount = doc.items.filter((item) => item.status === 'open').length;
  const items = filter === 'all' ? doc.items : doc.items.filter((item) => item.status === filter);
  return {
    items,
    openCount,
    totalCount: doc.items.length,
    updatedAt: doc.updatedAt || null,
  };
}

/**
 * Appends or updates an open conflict item in `AtlasSyncConflictInbox`.
 * Deduplicates open items sharing the same `(source.operationId, reason, sorted targetIds)` so
 * repeated retries do not flood the author's non-blocking inbox.
 */
export async function recordAtlasSyncConflict(
  projectPath: string,
  input: RecordAtlasSyncConflictInput,
): Promise<AtlasSyncConflictItem> {
  return runWithProjectLock(projectPath, () => {
    const doc = readRawInboxDoc(projectPath);
    const now = new Date().toISOString();
    const targetIds = [...new Set(input.targetIds ?? [])].sort();
    const lockedTargetIds = [...new Set(input.lockedTargetIds ?? [])].sort();
    const source = input.source ?? {};

    const existingIndex = doc.items.findIndex((item) => {
      if (input.id && item.id === input.id) return true;
      if (item.status !== 'open') return false;
      if (!source.operationId || item.source.operationId !== source.operationId) return false;
      if (item.reason !== input.reason) return false;
      return item.targetIds.join(',') === targetIds.join(',');
    });

    const nextItem: AtlasSyncConflictItem = atlasSyncConflictItemSchema.parse({
      id:
        existingIndex >= 0
          ? doc.items[existingIndex].id
          : (input.id ?? `atlas-conflict:${randomUUID()}`),
      projectId: input.projectId,
      createdAt: existingIndex >= 0 ? doc.items[existingIndex].createdAt : now,
      updatedAt: now,
      status: 'open',
      reason: input.reason,
      summary: input.summary,
      source,
      targetIds,
      lockedTargetIds,
      findings: input.findings ?? [],
      diagnostics: input.diagnostics ?? [],
      ...(input.proposedCommand ? { proposedCommand: input.proposedCommand } : {}),
    });

    const nextItems = [...doc.items];
    if (existingIndex >= 0) {
      nextItems[existingIndex] = nextItem;
    } else {
      nextItems.unshift(nextItem);
    }

    // Keep open conflicts prioritized when trimming to MAX_CONFLICT_ITEMS.
    if (nextItems.length > MAX_CONFLICT_ITEMS) {
      const openItems = nextItems.filter((item) => item.status === 'open');
      const closedItems = nextItems.filter((item) => item.status !== 'open');
      const remainingSlots = Math.max(0, MAX_CONFLICT_ITEMS - openItems.length);
      nextItems.length = 0;
      nextItems.push(
        ...openItems.slice(0, MAX_CONFLICT_ITEMS),
        ...closedItems.slice(0, remainingSlots),
      );
    }

    writeRawInboxDoc(projectPath, {
      schemaVersion: 1,
      updatedAt: now,
      items: nextItems,
    });
    return nextItem;
  });
}

/** Marks an `AtlasSyncConflictInbox` item as resolved or dismissed. */
export async function resolveAtlasSyncConflict(
  projectPath: string,
  input: {
    conflictId: string;
    resolution: 'resolved' | 'dismissed';
    note?: string;
  },
): Promise<{ item: AtlasSyncConflictItem | null; openCount: number }> {
  return runWithProjectLock(projectPath, () => {
    const doc = readRawInboxDoc(projectPath);
    const idx = doc.items.findIndex((item) => item.id === input.conflictId);
    if (idx < 0) {
      return {
        item: null,
        openCount: doc.items.filter((item) => item.status === 'open').length,
      };
    }
    const now = new Date().toISOString();
    const updated: AtlasSyncConflictItem = {
      ...doc.items[idx],
      status: input.resolution,
      updatedAt: now,
      resolvedAt: now,
      ...(input.note?.trim() ? { resolutionNote: input.note.trim() } : {}),
    };
    const nextItems = [...doc.items];
    nextItems[idx] = updated;
    writeRawInboxDoc(projectPath, {
      schemaVersion: 1,
      updatedAt: now,
      items: nextItems,
    });
    return {
      item: updated,
      openCount: nextItems.filter((item) => item.status === 'open').length,
    };
  });
}

/** Clears closed (default) or all items from `AtlasSyncConflictInbox`. */
export async function clearAtlasSyncConflicts(
  projectPath: string,
  options: { onlyClosed?: boolean } = {},
): Promise<{ clearedCount: number; inbox: AtlasSyncConflictInboxState }> {
  return runWithProjectLock(projectPath, () => {
    const doc = readRawInboxDoc(projectPath);
    const onlyClosed = options.onlyClosed ?? true;
    const kept = onlyClosed ? doc.items.filter((item) => item.status === 'open') : [];
    const clearedCount = doc.items.length - kept.length;
    const now = new Date().toISOString();
    if (clearedCount > 0) {
      writeRawInboxDoc(projectPath, {
        schemaVersion: 1,
        updatedAt: now,
        items: kept,
      });
    }
    return {
      clearedCount,
      inbox: {
        items: kept,
        openCount: kept.filter((item) => item.status === 'open').length,
        totalCount: kept.length,
        updatedAt: clearedCount > 0 ? now : doc.updatedAt || null,
      },
    };
  });
}
