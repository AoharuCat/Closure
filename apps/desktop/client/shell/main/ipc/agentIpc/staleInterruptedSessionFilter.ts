import { access, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import YAML from 'yaml';
import { resolveChapterIdForEpisode, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  assertSafePath,
  assertWithinProject,
  normalizeProjectKey,
} from '@closure/shell-core/core/pathGuard';
import { getLogger } from '@closure/shell-core/logger';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  isShardedProjectRecord,
  resolveCanonShardPath,
} from '@closure/storage-engine/sync/projectCanonShards';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { isTerminalCrashChapterSnapshot } from '../../runtime/piDurable/interruptedChapterChainFilter';

const TERMINAL_POINTER_GRACE_MS = 5_000;

interface ChapterDiskState {
  readonly id: string;
  readonly sortOrder: number;
  readonly title?: string;
  readonly status?: string;
  readonly hasProse: boolean;
  readonly fileMtimeMs: number;
}

interface SessionPointerSummary {
  hasTerminalOrAbortedOrCompleted: boolean;
  hasLiveOrPaused: boolean;
  latestTerminalAtMs: number;
  readonly liveChapterIds: Set<string>;
  readonly episodeIds: Set<string>;
}

interface ProjectYamlSnapshot {
  episode_outlines?: Array<{ id?: unknown; index?: unknown; title?: unknown }>;
  novel?: {
    chapters?: Array<{
      id?: unknown;
      sort_order?: unknown;
      title?: unknown;
      status?: unknown;
      sections?: Array<{ content_file?: unknown; contentFile?: unknown }>;
    }>;
  };
}

export interface StaleInterruptedSessionFilter {
  isChapterAlreadyCompleted(chapterId: string | undefined, updatedAt: number): boolean;
  isStaleInterruptedDialogueSession(session: {
    readonly id: string;
    readonly title?: string;
    readonly updatedAt: number;
  }): boolean;
}

async function safeResolvePhysicalAsync(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

async function readProjectYamlSnapshotAsync(
  projectPath: string,
): Promise<ProjectYamlSnapshot | null> {
  try {
    const rootPath = path.join(projectPath, 'project.yaml');
    assertWithinProject(projectPath, rootPath);
    const rawRoot = (await readFile(rootPath, 'utf8')).replace(/^\uFEFF/, '');
    const parsedRoot: unknown = YAML.parse(rawRoot);
    if (!isPlainObject(parsedRoot)) return null;
    if (!isShardedProjectRecord(parsedRoot)) {
      return parsedRoot as ProjectYamlSnapshot;
    }
    const outlineShardPath = resolveCanonShardPath(projectPath, 'outline');
    assertWithinProject(projectPath, outlineShardPath);
    const rawOutline = (await readFile(outlineShardPath, 'utf8')).replace(/^\uFEFF/, '');
    const parsedOutline: unknown = YAML.parse(rawOutline);
    if (!isPlainObject(parsedOutline)) return parsedRoot as ProjectYamlSnapshot;
    return {
      ...(parsedRoot as ProjectYamlSnapshot),
      ...(parsedOutline as ProjectYamlSnapshot),
    };
  } catch {
    return null;
  }
}

function extractTrailingPositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = /(\d+)$/.exec(raw.trim());
  if (!match?.[1]) return undefined;
  const num = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(num) && num >= 1 ? num : undefined;
}

function extractExplicitChapterNumber(title: string | undefined): number | undefined {
  if (!title) return undefined;
  const match = /(?:第\s*(\d+)\s*章|chapter\s*#?\s*(\d+))/i.exec(title);
  const raw = match?.[1] ?? match?.[2];
  if (!raw) return undefined;
  const num = Number.parseInt(raw, 10);
  return Number.isSafeInteger(num) && num >= 1 ? num : undefined;
}

/**
 * Pure-read detached filter that identifies stale `dialogue-turn` / `chapter-chain`
 * interrupted entries whose target chapter is already completed on disk, superseded by
 * a newer session/later chapter, or explicitly cancelled/terminated in `pi-durable.sqlite`.
 * Never opens `dialogueHost` or creates absent SQLite files.
 */
export async function createStaleInterruptedSessionFilter(input: {
  readonly projectPath: string;
  readonly allProjectSessions: readonly {
    readonly id: string;
    readonly title?: string;
    readonly status?: string;
    readonly updatedAt?: unknown;
  }[];
}): Promise<StaleInterruptedSessionFilter> {
  const resolvedPath = path.resolve(input.projectPath);
  const chapterById = new Map<string, ChapterDiskState>();
  const chapterByOneBasedIndex = new Map<number, ChapterDiskState>();
  const episodeToChapterId = new Map<string, string>();
  const writtenChapters: ChapterDiskState[] = [];

  const projectDoc = await readProjectYamlSnapshotAsync(resolvedPath);

  const rawChapters = Array.isArray(projectDoc?.novel?.chapters) ? projectDoc.novel.chapters : [];
  const rawEpisodes = Array.isArray(projectDoc?.episode_outlines)
    ? projectDoc.episode_outlines
    : [];

  for (let i = 0; i < rawChapters.length; i += 1) {
    const ch = rawChapters[i];
    if (typeof ch.id !== 'string' || !ch.id) continue;
    const sortOrder =
      typeof ch.sort_order === 'number' && Number.isFinite(ch.sort_order) ? ch.sort_order : i;
    const firstSection = Array.isArray(ch.sections) ? ch.sections[0] : undefined;
    const rawContentFile = firstSection?.content_file ?? firstSection?.contentFile;
    const contentFile =
      typeof rawContentFile === 'string' && rawContentFile.trim().length > 0
        ? rawContentFile
        : undefined;
    let hasProse = false;
    let fileMtimeMs = 0;
    if (contentFile) {
      try {
        const targetFile = path.resolve(resolvedPath, contentFile);
        assertWithinProject(resolvedPath, targetFile);
        const info = await stat(targetFile);
        if (info.size > 0) {
          hasProse = true;
          fileMtimeMs = info.mtimeMs;
        }
      } catch {
        // Missing or unreadable chapter file simply means not yet written on disk.
      }
    }
    const status = typeof ch.status === 'string' ? ch.status : undefined;
    const state: ChapterDiskState = {
      id: ch.id,
      sortOrder,
      title: typeof ch.title === 'string' ? ch.title : undefined,
      status,
      hasProse,
      fileMtimeMs,
    };
    chapterById.set(ch.id, state);
    if (
      typeof ch.sort_order === 'number' &&
      Number.isSafeInteger(ch.sort_order) &&
      ch.sort_order >= 0
    ) {
      chapterByOneBasedIndex.set(ch.sort_order + 1, state);
    }
    const idNum = extractTrailingPositiveInt(ch.id);
    if (idNum !== undefined && !chapterByOneBasedIndex.has(idNum)) {
      chapterByOneBasedIndex.set(idNum, state);
    }
    if (!chapterByOneBasedIndex.has(i + 1)) {
      chapterByOneBasedIndex.set(i + 1, state);
    }
    if (hasProse && fileMtimeMs > 0) {
      writtenChapters.push(state);
    }
  }

  if (rawEpisodes.length > 0 && rawChapters.length > 0) {
    const epList = rawEpisodes
      .filter(
        (e): e is { id: string; index: number } =>
          typeof e.id === 'string' && typeof e.index === 'number',
      )
      .map((e) => ({ id: e.id, index: e.index }));
    const chList = rawChapters
      .filter((c): c is { id: string; sort_order?: number } => typeof c.id === 'string')
      .map((c, idx) => ({
        id: c.id,
        sort_order: typeof c.sort_order === 'number' ? c.sort_order : idx,
      }));
    for (const ep of epList) {
      try {
        const resolved = resolveChapterIdForEpisode(epList, chList, ep.id);
        if (resolved) {
          episodeToChapterId.set(ep.id, resolved);
          continue;
        }
      } catch {
        // Fall through to best-effort index mapping below.
      }
      const byIndex =
        chapterByOneBasedIndex.get(ep.index) ??
        chapterByOneBasedIndex.get(extractTrailingPositiveInt(ep.id) ?? -1);
      if (byIndex) episodeToChapterId.set(ep.id, byIndex.id);
    }
  }

  const pointerBySession = new Map<string, SessionPointerSummary>();
  const latestActivityByChapter = new Map<string, number>();
  const cancelledSessionIds = new Set<string>();

  type ChapterCurrentRow = {
    project_path: string;
    parent_session_id: string;
    status: string;
    snapshot_json: string | null;
    created_at_ms: number | null;
  };
  type CancelledSessionRow = { project_path: string; business_id: string };

  let chapterRows: ChapterCurrentRow[] = [];
  let cancelledRows: CancelledSessionRow[] = [];
  let physical = resolvedPath;

  let db: Database.Database | undefined;
  try {
    assertSafePath(resolvedPath);
    physical = await safeResolvePhysicalAsync(resolvedPath);
    const databasePath = path.join(
      physical,
      WORKSPACE_DIRECTORY_NAME,
      'runtime',
      'pi-durable.sqlite',
    );
    assertWithinProject(physical, databasePath);
    let dbExists = false;
    try {
      await access(databasePath);
      dbExists = true;
    } catch {
      dbExists = false;
    }
    if (dbExists) {
      db = openManagedSqliteDatabase(databasePath, { readonly: true });
      const hasCurrent = db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_chapter_current'",
        )
        .get();
      if (hasCurrent) {
        chapterRows = db
          .prepare(
            `SELECT c.project_path, c.parent_session_id, c.status, v.snapshot_json, v.created_at_ms
             FROM closure_pi_chapter_current c
             LEFT JOIN closure_pi_chapter_checkpoints v
               ON v.project_path = c.project_path
              AND v.parent_session_id = c.parent_session_id
              AND v.run_id = c.run_id
              AND v.revision = c.revision`,
          )
          .all() as ChapterCurrentRow[];
      }
      const hasSessionMap = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_session_map'")
        .get();
      const hasAuthority = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_authority'")
        .get();
      if (hasSessionMap && hasAuthority) {
        cancelledRows = db
          .prepare(
            `SELECT m.project_path, m.business_id
             FROM closure_pi_session_map m
             JOIN closure_pi_authority a
               ON a.scope = 'conversation' AND a.scope_id = m.conversation_id
             WHERE m.map_kind IN ('session', 'child') AND a.cancelled = 1`,
          )
          .all() as CancelledSessionRow[];
      }
    }
  } catch (err) {
    getLogger().warn(
      { projectPath: resolvedPath, err: err instanceof Error ? err.message : String(err) },
      'staleInterruptedSessionFilter: detached SQLite scan failed (non-fatal)',
    );
  } finally {
    db?.close();
  }

  if (chapterRows.length > 0 || cancelledRows.length > 0) {
    const projectKey = normalizeProjectKey(physical);
    const rawInputKey = normalizeProjectKey(resolvedPath);
    const uniqueSavedPaths = new Set<string>();
    for (const row of chapterRows) uniqueSavedPaths.add(row.project_path);
    for (const row of cancelledRows) uniqueSavedPaths.add(row.project_path);

    const matchedSavedPaths = new Set<string>();
    for (const saved of uniqueSavedPaths) {
      try {
        assertSafePath(saved);
        const savedResolved = path.resolve(saved);
        const savedKey = normalizeProjectKey(savedResolved);
        if (savedKey === projectKey || savedKey === rawInputKey) {
          matchedSavedPaths.add(saved);
          continue;
        }
        const savedPhysical = await safeResolvePhysicalAsync(savedResolved);
        if (normalizeProjectKey(savedPhysical) === projectKey) {
          matchedSavedPaths.add(saved);
        }
      } catch {
        // Ignore unsafe or unresolvable saved project paths.
      }
    }

    for (const row of chapterRows) {
      if (!matchedSavedPaths.has(row.project_path)) continue;
      let summary = pointerBySession.get(row.parent_session_id);
      if (!summary) {
        summary = {
          hasTerminalOrAbortedOrCompleted: false,
          hasLiveOrPaused: false,
          latestTerminalAtMs: 0,
          liveChapterIds: new Set(),
          episodeIds: new Set(),
        };
        pointerBySession.set(row.parent_session_id, summary);
      }
      let snapStatus: string | undefined;
      let isTerminalCrash = false;
      let episodeId: string | undefined;
      let chapterId: string | undefined;
      if (row.snapshot_json) {
        try {
          const parsed = JSON.parse(row.snapshot_json) as Record<string, unknown>;
          if (isPlainObject(parsed)) {
            snapStatus = typeof parsed.status === 'string' ? parsed.status : undefined;
            isTerminalCrash = isTerminalCrashChapterSnapshot(parsed);
            const artifacts = isPlainObject(parsed.artifacts) ? parsed.artifacts : undefined;
            const brief = isPlainObject(artifacts?.chapter_brief_input)
              ? artifacts.chapter_brief_input
              : undefined;
            if (typeof brief?.episodeId === 'string' && brief.episodeId.trim()) {
              episodeId = brief.episodeId.trim();
            } else if (typeof parsed.episodeId === 'string' && parsed.episodeId.trim()) {
              episodeId = parsed.episodeId.trim();
            }
            if (typeof parsed.chapterId === 'string' && parsed.chapterId.trim()) {
              chapterId = parsed.chapterId.trim();
            }
          }
        } catch {
          // Malformed snapshot JSON is ignored in stale-session filter.
        }
      }
      const rowTs =
        typeof row.created_at_ms === 'number' && Number.isFinite(row.created_at_ms)
          ? row.created_at_ms
          : 0;
      const isTerminalRow =
        row.status === 'terminal' ||
        snapStatus === 'completed' ||
        snapStatus === 'aborted' ||
        isTerminalCrash;
      if (isTerminalRow) {
        summary.hasTerminalOrAbortedOrCompleted = true;
        summary.latestTerminalAtMs = Math.max(summary.latestTerminalAtMs, rowTs);
      } else {
        summary.hasLiveOrPaused = true;
      }
      if (episodeId) {
        summary.episodeIds.add(episodeId);
        const mapped = episodeToChapterId.get(episodeId);
        if (mapped) chapterId ??= mapped;
      }
      if (chapterId) {
        if (!isTerminalRow) summary.liveChapterIds.add(chapterId);
        if (rowTs > 0) {
          latestActivityByChapter.set(
            chapterId,
            Math.max(latestActivityByChapter.get(chapterId) ?? 0, rowTs),
          );
        }
      }
    }

    for (const r of cancelledRows) {
      if (matchedSavedPaths.has(r.project_path)) cancelledSessionIds.add(r.business_id);
    }
  }

  const isChapterDoneForTimestamp = (
    ch: ChapterDiskState | undefined,
    updatedAt: number,
  ): boolean => {
    if (!ch) return false;
    if (ch.status === 'final' || ch.status === 'completed') return true;
    if (ch.hasProse && ch.fileMtimeMs > updatedAt) return true;
    return false;
  };

  const isChapterSupersededForSession = (
    ch: ChapterDiskState | undefined,
    updatedAt: number,
  ): boolean => {
    if (!ch) return false;
    if (isChapterDoneForTimestamp(ch, updatedAt)) return true;
    if ((latestActivityByChapter.get(ch.id) ?? 0) > updatedAt) return true;
    if (
      writtenChapters.some(
        (later) => later.sortOrder > ch.sortOrder && later.fileMtimeMs > updatedAt,
      )
    ) {
      return true;
    }
    return false;
  };

  return {
    isChapterAlreadyCompleted(chapterId, updatedAt) {
      if (!chapterId) return false;
      return isChapterDoneForTimestamp(chapterById.get(chapterId), updatedAt);
    },
    isStaleInterruptedDialogueSession(session) {
      if (cancelledSessionIds.has(session.id)) return true;

      const pointer = pointerBySession.get(session.id);
      if (pointer) {
        if (
          pointer.hasTerminalOrAbortedOrCompleted &&
          !pointer.hasLiveOrPaused &&
          pointer.latestTerminalAtMs > 0 &&
          session.updatedAt <= pointer.latestTerminalAtMs + TERMINAL_POINTER_GRACE_MS
        ) {
          return true;
        }
        for (const chapterId of pointer.liveChapterIds) {
          if (isChapterSupersededForSession(chapterById.get(chapterId), session.updatedAt)) {
            return true;
          }
        }
      }

      const explicitChapterNum = extractExplicitChapterNumber(session.title);
      if (explicitChapterNum !== undefined) {
        const ch = chapterByOneBasedIndex.get(explicitChapterNum);
        if (isChapterSupersededForSession(ch, session.updatedAt)) return true;
      }

      return false;
    },
  };
}
