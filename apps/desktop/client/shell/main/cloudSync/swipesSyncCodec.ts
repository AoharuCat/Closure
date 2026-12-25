import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  WORKSPACE_DIRECTORY_NAME,
  chapterSwipesSnapshotSchema,
  type ChapterSwipeEntry,
  type ChapterSwipeRatingScope,
  type ChapterSwipesSnapshot,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import {
  CHAPTER_SWIPES_SUBDIR,
  getChapterSwipesRelativePath,
  isShowcaseSandboxProjectDirLeaf,
  readChapterSwipes,
  resolveChapterSwipesFilePath,
  sanitizeChapterIdForSwipeFile,
} from '@closure/storage-engine/fs/chapterSwipesStore';
import { CloudSyncError } from './types';

function upgradeSwipeRatingScope(
  a: ChapterSwipeRatingScope,
  b: ChapterSwipeRatingScope,
): ChapterSwipeRatingScope {
  return a === 'adult_only' || b === 'adult_only' ? 'adult_only' : 'general';
}

export function parseChapterSwipesSnapshotJson(raw: string): ChapterSwipesSnapshot {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (cause) {
    throw new CloudSyncError('integrity-mismatch', 'Invalid chapter-swipes JSON payload', {
      cause,
    });
  }
  const parsed = chapterSwipesSnapshotSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Malformed chapter-swipes snapshot: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

export function serializeChapterSwipesSnapshot(snapshot: ChapterSwipesSnapshot): string {
  const validated = chapterSwipesSnapshotSchema.parse(snapshot);
  return `${JSON.stringify(validated, null, 2)}\n`;
}

/**
 * Merges two chapter-swipe snapshots by `swipeId` union without ever downgrading `ratingScope`.
 */
export function mergeChapterSwipesSnapshots(
  local: ChapterSwipesSnapshot,
  remote: ChapterSwipesSnapshot,
): ChapterSwipesSnapshot {
  if (local.chapterId !== remote.chapterId) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Cannot merge swipes for different chapters: "${local.chapterId}" vs "${remote.chapterId}"`,
    );
  }
  const byId = new Map<string, ChapterSwipeEntry>();
  for (const entry of local.swipes) {
    byId.set(entry.swipeId, entry);
  }
  for (const incoming of remote.swipes) {
    const existing = byId.get(incoming.swipeId);
    if (!existing) {
      byId.set(incoming.swipeId, incoming);
      continue;
    }
    const ratingScope = upgradeSwipeRatingScope(existing.ratingScope, incoming.ratingScope);
    const keepIncoming = incoming.createdAtIso > existing.createdAtIso;
    const base = keepIncoming ? incoming : existing;
    byId.set(incoming.swipeId, {
      ...base,
      ratingScope,
      ...(base.label ? { label: base.label } : existing.label ? { label: existing.label } : {}),
    });
  }

  const maxSwipes = Math.min(32, Math.max(local.maxSwipes, remote.maxSwipes));
  const sorted = [...byId.values()].sort((a, b) => {
    if (a.createdAtIso !== b.createdAtIso) return a.createdAtIso < b.createdAtIso ? -1 : 1;
    return a.swipeId < b.swipeId ? -1 : a.swipeId > b.swipeId ? 1 : 0;
  });

  let activeSwipeId: string | null = null;
  if (local.activeSwipeId && byId.has(local.activeSwipeId)) {
    activeSwipeId = local.activeSwipeId;
  } else if (remote.activeSwipeId && byId.has(remote.activeSwipeId)) {
    activeSwipeId = remote.activeSwipeId;
  } else if (sorted.length > 0) {
    activeSwipeId = sorted[sorted.length - 1]!.swipeId;
  }

  while (sorted.length > maxSwipes) {
    const evictIdx = sorted.findIndex((e) => e.swipeId !== activeSwipeId);
    sorted.splice(evictIdx >= 0 ? evictIdx : 0, 1);
  }
  const reindexed: ChapterSwipeEntry[] = sorted.map((entry, idx) => ({
    ...entry,
    index: idx + 1,
  }));

  return {
    chapterId: local.chapterId,
    activeSwipeId,
    maxSwipes,
    swipes: reindexed,
  };
}

export function exportProjectSwipesMap(projectPath: string): Record<string, string> {
  if (isShowcaseSandboxProjectDirLeaf(projectPath)) return {};
  const swipesDir = path.join(
    path.resolve(projectPath),
    WORKSPACE_DIRECTORY_NAME,
    CHAPTER_SWIPES_SUBDIR,
  );
  if (!existsSync(swipesDir)) return {};

  const out: Record<string, string> = {};
  const dirents = readdirSync(swipesDir, { withFileTypes: true });
  for (const dirent of dirents) {
    if (!dirent.isFile() || dirent.isSymbolicLink() || !dirent.name.endsWith('.json')) continue;
    const rawChapterId = dirent.name.slice(0, -5);
    let safeId: string;
    try {
      safeId = sanitizeChapterIdForSwipeFile(rawChapterId);
    } catch {
      continue;
    }
    const snapshot = readChapterSwipes(projectPath, safeId, {
      allowAdult: true,
      isShowcaseSandbox: false,
    });
    if (snapshot.swipes.length === 0) continue;
    out[getChapterSwipesRelativePath(safeId)] = serializeChapterSwipesSnapshot(snapshot);
  }
  return out;
}

export function mergeAndWriteChapterSwipesJson(
  projectPath: string,
  chapterId: string,
  remoteJson: string,
): ChapterSwipesSnapshot {
  if (isShowcaseSandboxProjectDirLeaf(projectPath)) {
    throw new CloudSyncError('showcase-denied', 'Cannot write chapter swipes in showcase sandbox');
  }
  const safeId = sanitizeChapterIdForSwipeFile(chapterId);
  const remoteSnapshot = parseChapterSwipesSnapshotJson(remoteJson);
  if (remoteSnapshot.chapterId !== safeId) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Chapter swipe id mismatch: file "${safeId}" vs payload "${remoteSnapshot.chapterId}"`,
    );
  }
  const filePath = resolveChapterSwipesFilePath(projectPath, safeId);
  let merged: ChapterSwipesSnapshot = remoteSnapshot;
  if (existsSync(filePath)) {
    try {
      const localRaw = decodeFileToUtf8(readFileSync(filePath));
      const localSnapshot = parseChapterSwipesSnapshotJson(localRaw);
      merged = mergeChapterSwipesSnapshots(localSnapshot, remoteSnapshot);
    } catch {
      merged = remoteSnapshot;
    }
  }
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(filePath, serializeChapterSwipesSnapshot(merged), 'utf8');
  return merged;
}
