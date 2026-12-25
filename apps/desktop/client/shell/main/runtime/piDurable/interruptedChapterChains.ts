import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { readProjectDocumentRecordSync } from '@closure/storage-engine/sync/projectShardedReader';
import {
  resolveChapterIdForEpisode,
  type InterruptedWorkItem,
  type Json,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import {
  assertSafePath,
  assertWithinProject,
  normalizeProjectKey,
} from '@closure/shell-core/core/pathGuard';
import { getLogger } from '@closure/shell-core/logger';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isNativeChapterChainLiveInProcess } from './dialogueHost';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';

interface ChapterPointerRow {
  project_path: string;
  parent_session_id: string;
  run_id: string;
  revision: number;
  snapshot_hash: string;
  status: string;
  claim_id: string | null;
  version_hash: string | null;
  snapshot_json: string | null;
  operation_json: string | null;
  version_actor: string | null;
  created_at_ms: number | null;
}

interface ProjectYamlLite {
  episode_outlines?: { id: string; index: number; title?: string }[];
  novel?: { chapters?: { id: string; sort_order?: number; title?: string }[] };
}

function safeResolvePhysical(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function isOperationOrParentCancelled(
  db: Database.Database,
  projectKey: string,
  operation: PiNativeOperationRef,
): boolean {
  const sameProject = (saved: string) => {
    try {
      assertSafePath(saved);
      return normalizeProjectKey(safeResolvePhysical(saved)) === projectKey;
    } catch {
      return false;
    }
  };

  const opMaps = db
    .prepare(
      "SELECT project_path, conversation_id FROM closure_pi_session_map WHERE business_id = ? AND map_kind IN ('session', 'child', 'oneshot')",
    )
    .all(operation.sessionId) as { project_path: string; conversation_id: string }[];
  const scopedOpMaps = opMaps.filter((m) => sameProject(m.project_path));
  if (scopedOpMaps.length !== 1) return true;
  const opConvId = scopedOpMaps[0].conversation_id;

  const auth = db
    .prepare(
      "SELECT cancelled, project_path FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?",
    )
    .get(opConvId) as { cancelled: number; project_path?: string | null } | undefined;
  if (auth?.cancelled === 1) return true;
  if (typeof auth?.project_path === 'string' && !sameProject(auth.project_path)) return true;

  const bindingRow = db
    .prepare(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
    )
    .get(opConvId, operation.originalRequestId) as { binding_json: string } | undefined;
  if (!bindingRow) return true;

  try {
    const binding = JSON.parse(bindingRow.binding_json) as {
      authority?: { revisions?: Record<string, string> };
    };
    const chapterExecRaw = binding.authority?.revisions?.['closure.chapter-execution'];
    if (typeof chapterExecRaw === 'string') {
      const proof = JSON.parse(chapterExecRaw) as {
        conversationId?: string;
        taskId?: number;
        toolTaskId?: number;
      };
      if (typeof proof.conversationId === 'string') {
        const parentAuth = db
          .prepare(
            "SELECT cancelled, project_path FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?",
          )
          .get(proof.conversationId) as
          | { cancelled: number; project_path?: string | null }
          | undefined;
        if (parentAuth?.cancelled === 1) return true;
        if (typeof parentAuth?.project_path === 'string' && !sameProject(parentAuth.project_path))
          return true;
      }
      for (const id of [proof.taskId, proof.toolTaskId]) {
        if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) {
          const taskRow = db.prepare('SELECT record FROM tasks WHERE id = ?').get(id) as
            | { record: string }
            | undefined;
          if (taskRow) {
            const task = JSON.parse(taskRow.record) as { abortRequested?: boolean };
            if (task.abortRequested === true) return true;
          }
        }
      }
    }
  } catch {
    return true;
  }

  return false;
}

/**
 * Detached read-only scan of abnormal interrupted chapter chains for a project.
 * Never opens `dialogueHost` or creates SQLite files when `.closure/runtime/pi-durable.sqlite` is absent.
 *
 * `closure_pi_chapter_current.status` CHECK constraint values are
 * `'running' | 'paused' | 'consumed' | 'terminal'` (see `hostSchema.ts`).
 *
 * Includes:
 * - Orphan `'running'` pointers whose host/session is no longer executing in memory
 *   (snapshot status `'running'` or `'interrupted'`);
 * - Orphan `'consumed'` pointers with `claim_id IS NOT NULL` whose host/session is
 *   no longer live in memory (process crashed between `consume()` claim and the next
 *   checkpoint persist) and whose snapshot is non-terminal / resumable;
 * - `'paused'` pointers whose snapshot is `'interrupted'` or resumable `'error'`
 *   (`snapshot.resumable === true`).
 *
 * Excludes:
 * - Active in-process chains (`isSessionRunning` or `isNativeChapterChainLiveInProcess`);
 * - Normal human stage gates (`status = 'paused'` with `snapshot.status === 'paused'`);
 * - Intentional user stops (`status = 'paused'` with `snapshot.status === 'aborted'`);
 * - `'terminal'` pointers or explicitly cancelled operations.
 */
export interface InterruptedChapterChainEntry {
  item: InterruptedWorkItem;
  runId: string;
}

export function listInterruptedChapterChainsDetached(input: {
  projectPath: string;
  isSessionRunning?: (sessionId: string) => boolean;
}): InterruptedWorkItem[] {
  return listInterruptedChapterChainEntriesDetached(input).map((entry) => entry.item);
}

export function listInterruptedChapterChainEntriesDetached(input: {
  projectPath: string;
  isSessionRunning?: (sessionId: string) => boolean;
}): InterruptedChapterChainEntry[] {
  let db: Database.Database | undefined;
  try {
    assertSafePath(input.projectPath);
    const physical = safeResolvePhysical(input.projectPath);
    const projectKey = normalizeProjectKey(physical);
    const databasePath = path.join(
      physical,
      WORKSPACE_DIRECTORY_NAME,
      'runtime',
      'pi-durable.sqlite',
    );
    assertWithinProject(physical, databasePath);
    if (!existsSync(databasePath)) return [];

    db = openManagedSqliteDatabase(databasePath, { readonly: true });
    const hasCurrentTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'closure_pi_chapter_current'",
      )
      .get();
    if (!hasCurrentTable) return [];

    const sameProject = (saved: string) => {
      try {
        assertSafePath(saved);
        return normalizeProjectKey(safeResolvePhysical(saved)) === projectKey;
      } catch {
        return false;
      }
    };

    const rows = db
      .prepare(
        `SELECT
           c.project_path,
           c.parent_session_id,
           c.run_id,
           c.revision,
           c.snapshot_hash,
           c.status,
           c.claim_id,
           v.snapshot_hash AS version_hash,
           v.snapshot_json,
           v.operation_json,
           v.actor AS version_actor,
           v.created_at_ms
         FROM closure_pi_chapter_current c
         LEFT JOIN closure_pi_chapter_checkpoints v
           ON v.project_path = c.project_path
          AND v.parent_session_id = c.parent_session_id
          AND v.run_id = c.run_id
          AND v.revision = c.revision
         WHERE c.status IN ('running', 'paused', 'consumed')`,
      )
      .all() as ChapterPointerRow[];

    let projectMeta: ProjectYamlLite | null = null;
    try {
      const loaded = readProjectDocumentRecordSync(physical, {
        throwOnError: true,
        assertPath: (filePath) => assertWithinProject(physical, filePath),
      });
      if (isPlainObject(loaded)) projectMeta = loaded as ProjectYamlLite;
    } catch (err) {
      getLogger().warn(
        { projectPath: input.projectPath, err: err instanceof Error ? err.message : String(err) },
        'interruptedChapterChains: failed reading project.yaml metadata for chapter title lookup',
      );
      projectMeta = null;
    }

    const items: InterruptedChapterChainEntry[] = [];
    for (const row of rows) {
      if (!sameProject(row.project_path)) continue;
      if (row.status === 'consumed') {
        // Only recover orphan claimed checkpoints (claim_id IS NOT NULL) when no
        // live executor is holding them in memory.
        if (row.claim_id === null) continue;
        if (input.isSessionRunning?.(row.parent_session_id)) continue;
        if (isNativeChapterChainLiveInProcess(input.projectPath, row.parent_session_id)) continue;
      } else {
        if (row.claim_id !== null) continue;
      }
      if (
        !row.snapshot_json ||
        !row.operation_json ||
        row.version_hash !== row.snapshot_hash ||
        row.version_actor !== DEFAULT_NATIVE_DIALOGUE_ACTOR ||
        Buffer.byteLength(row.snapshot_json) > 32 * 1024 * 1024
      ) {
        continue;
      }

      if (row.status === 'running') {
        if (input.isSessionRunning?.(row.parent_session_id)) continue;
        if (isNativeChapterChainLiveInProcess(input.projectPath, row.parent_session_id)) continue;
      }

      let rawSnapshot: unknown;
      let rawOperation: unknown;
      try {
        rawSnapshot = JSON.parse(row.snapshot_json);
        rawOperation = JSON.parse(row.operation_json);
      } catch (err) {
        getLogger().warn(
          {
            projectPath: input.projectPath,
            runId: row.run_id,
            err: err instanceof Error ? err.message : String(err),
          },
          'interruptedChapterChains: skipping checkpoint row with malformed JSON',
        );
        continue;
      }
      if (!isPlainObject(rawSnapshot) || !isPlainObject(rawOperation)) continue;
      if (typeof rawSnapshot.projectPath === 'string' && !sameProject(rawSnapshot.projectPath))
        continue;
      if (canonicalJsonHash(rawSnapshot as Json) !== row.snapshot_hash) continue;
      if (rawSnapshot.runId !== row.run_id) continue;

      const snapStatus = String(rawSnapshot.status);
      if (row.status === 'running') {
        if (snapStatus !== 'running' && snapStatus !== 'interrupted') continue;
      } else if (row.status === 'paused') {
        if (
          snapStatus !== 'interrupted' &&
          (snapStatus !== 'error' || rawSnapshot.resumable !== true)
        )
          continue;
      } else if (row.status === 'consumed') {
        // Crash during resume right after consume(): accept non-terminal resumable snapshots.
        const isResumableConsumed =
          snapStatus === 'running' ||
          snapStatus === 'interrupted' ||
          snapStatus === 'paused' ||
          ((snapStatus === 'error' || snapStatus === 'aborted') && rawSnapshot.resumable === true);
        if (!isResumableConsumed) continue;
      } else {
        continue;
      }

      const operation = rawOperation as unknown as PiNativeOperationRef;
      if (
        typeof operation.projectPath !== 'string' ||
        typeof operation.sessionId !== 'string' ||
        typeof operation.originalRequestId !== 'string' ||
        !sameProject(operation.projectPath)
      ) {
        continue;
      }

      const artifacts = isPlainObject(rawSnapshot.artifacts) ? rawSnapshot.artifacts : {};
      if (
        isPlainObject(artifacts.native_chain_execution) &&
        typeof artifacts.native_chain_execution.projectPath === 'string' &&
        !sameProject(artifacts.native_chain_execution.projectPath)
      ) {
        continue;
      }
      if (
        isPlainObject(artifacts.native_chapter_operation) &&
        isPlainObject(artifacts.native_chapter_operation.operation) &&
        typeof artifacts.native_chapter_operation.operation.projectPath === 'string' &&
        !sameProject(artifacts.native_chapter_operation.operation.projectPath)
      ) {
        continue;
      }
      if (isOperationOrParentCancelled(db, projectKey, operation)) continue;
      const briefInput = isPlainObject(artifacts.chapter_brief_input)
        ? artifacts.chapter_brief_input
        : undefined;
      const episodeId =
        briefInput &&
        typeof briefInput.episodeId === 'string' &&
        briefInput.episodeId.trim().length > 0
          ? briefInput.episodeId.trim()
          : undefined;

      let chapterId: string | undefined;
      let chapterTitle: string | undefined;
      if (
        episodeId &&
        projectMeta &&
        Array.isArray(projectMeta.episode_outlines) &&
        Array.isArray(projectMeta.novel?.chapters)
      ) {
        try {
          chapterId =
            resolveChapterIdForEpisode(
              projectMeta.episode_outlines,
              projectMeta.novel.chapters,
              episodeId,
            ) ?? undefined;
          if (chapterId) {
            chapterTitle = projectMeta.novel.chapters.find((c) => c.id === chapterId)?.title;
          }
          if (!chapterTitle) {
            chapterTitle = projectMeta.episode_outlines.find((e) => e.id === episodeId)?.title;
          }
        } catch {
          // Best-effort presentation metadata.
        }
      }

      const completedNodes = Array.isArray(rawSnapshot.completedNodes)
        ? rawSnapshot.completedNodes
        : [];
      const pendingNodes = Array.isArray(rawSnapshot.pendingNodes) ? rawSnapshot.pendingNodes : [];
      const completedNodeCount = completedNodes.length;
      const totalNodeCount = completedNodeCount + pendingNodes.length;
      const failedNodeId =
        typeof rawSnapshot.failedNodeId === 'string' && rawSnapshot.failedNodeId
          ? rawSnapshot.failedNodeId
          : typeof rawSnapshot.currentNodeId === 'string' && rawSnapshot.currentNodeId
            ? rawSnapshot.currentNodeId
            : undefined;
      const partialDraftSaved =
        rawSnapshot.partialDraftSaved === true ||
        Boolean(artifacts['draft.current'] || artifacts.chapter_draft);

      const title = chapterTitle
        ? `写章流水线 · ${chapterTitle}`
        : episodeId
          ? `写章流水线 (${episodeId})`
          : '写章流水线';

      const detailParts: string[] = [];
      if (totalNodeCount > 0) {
        detailParts.push(`已完成 ${completedNodeCount}/${totalNodeCount} 个节点`);
      }
      if (failedNodeId) {
        detailParts.push(
          snapStatus === 'error' ? `出错节点：${failedNodeId}` : `中断节点：${failedNodeId}`,
        );
      }
      if (partialDraftSaved) {
        detailParts.push('阶段草稿已保留');
      }

      items.push({
        runId: row.run_id,
        item: {
          kind: 'chapter-chain',
          id: row.parent_session_id,
          projectPath: input.projectPath,
          sessionId: row.parent_session_id,
          title,
          ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
          status: snapStatus === 'error' ? 'error' : 'interrupted',
          updatedAt:
            typeof row.created_at_ms === 'number' && Number.isFinite(row.created_at_ms)
              ? row.created_at_ms
              : 0,
          ...(chapterId ? { chapterId } : {}),
          ...(episodeId ? { episodeId } : {}),
          completedNodeCount,
          totalNodeCount,
          ...(failedNodeId ? { failedNodeId } : {}),
          resumable: true,
        },
      });
    }

    return items.sort((a, b) => b.item.updatedAt - a.item.updatedAt);
  } catch (err) {
    getLogger().warn(
      { projectPath: input.projectPath, err: err instanceof Error ? err.message : String(err) },
      'interruptedChapterChains: detached interrupted-chain scan failed',
    );
    return [];
  } finally {
    db?.close();
  }
}

export interface ChapterCheckpointProgressSnapshot {
  runId: string;
  status: string;
  updatedAt?: number;
  completedNodes: string[];
  completedNodeCount: number;
  totalNodeCount?: number;
  failedNodeId?: string;
  resumable: boolean;
  partialDraftSaved: boolean;
}

/**
 * Detached read-only snapshot of the latest persisted chapter-chain checkpoint progress
 * for a given `(projectPath, sessionId)`. Used by `agent:get-session` to hydrate
 * `chainModelHistory` on cold restart without opening the native host or claiming any run.
 */
export function readLatestChapterCheckpointProgressDetached(input: {
  projectPath: string;
  sessionId: string;
}): ChapterCheckpointProgressSnapshot | null {
  let db: Database.Database | undefined;
  try {
    if (!input.projectPath || !input.sessionId) return null;
    assertSafePath(input.projectPath);
    const physical = safeResolvePhysical(input.projectPath);
    const projectKey = normalizeProjectKey(physical);
    const databasePath = path.join(
      physical,
      WORKSPACE_DIRECTORY_NAME,
      'runtime',
      'pi-durable.sqlite',
    );
    assertWithinProject(physical, databasePath);
    if (!existsSync(databasePath)) return null;

    db = openManagedSqliteDatabase(databasePath, { readonly: true });
    const hasCurrentTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'closure_pi_chapter_current'",
      )
      .get();
    if (!hasCurrentTable) return null;

    const sameProject = (saved: string) => {
      try {
        assertSafePath(saved);
        return normalizeProjectKey(safeResolvePhysical(saved)) === projectKey;
      } catch {
        return false;
      }
    };

    const rows = db
      .prepare(
        `SELECT
           c.project_path,
           c.parent_session_id,
           c.run_id,
           c.revision,
           c.snapshot_hash,
           c.status,
           c.claim_id,
           v.snapshot_hash AS version_hash,
           v.snapshot_json,
           v.operation_json,
           v.actor AS version_actor,
           v.created_at_ms
         FROM closure_pi_chapter_current c
         LEFT JOIN closure_pi_chapter_checkpoints v
           ON v.project_path = c.project_path
          AND v.parent_session_id = c.parent_session_id
          AND v.run_id = c.run_id
          AND v.revision = c.revision
         WHERE c.parent_session_id = ?
         ORDER BY COALESCE(v.created_at_ms, 0) DESC, c.revision DESC`,
      )
      .all(input.sessionId) as ChapterPointerRow[];

    for (const row of rows) {
      if (!sameProject(row.project_path)) continue;
      if (
        !row.snapshot_json ||
        row.version_hash !== row.snapshot_hash ||
        row.version_actor !== DEFAULT_NATIVE_DIALOGUE_ACTOR ||
        Buffer.byteLength(row.snapshot_json) > 32 * 1024 * 1024
      ) {
        continue;
      }

      let rawSnapshot: unknown;
      try {
        rawSnapshot = JSON.parse(row.snapshot_json);
      } catch {
        continue;
      }
      if (!isPlainObject(rawSnapshot)) continue;
      if (typeof rawSnapshot.projectPath === 'string' && !sameProject(rawSnapshot.projectPath))
        continue;
      if (canonicalJsonHash(rawSnapshot as Json) !== row.snapshot_hash) continue;
      if (rawSnapshot.runId !== row.run_id) continue;

      const completedNodes = Array.isArray(rawSnapshot.completedNodes)
        ? rawSnapshot.completedNodes.filter(
            (n): n is string => typeof n === 'string' && n.trim().length > 0,
          )
        : [];
      const pendingNodes = Array.isArray(rawSnapshot.pendingNodes)
        ? rawSnapshot.pendingNodes.filter(
            (n): n is string => typeof n === 'string' && n.trim().length > 0,
          )
        : [];
      const completedNodeCount = completedNodes.length;
      const computedTotal = completedNodeCount + pendingNodes.length;
      const totalNodeCount = computedTotal > 0 ? computedTotal : undefined;
      const snapStatus =
        typeof rawSnapshot.status === 'string' && rawSnapshot.status.trim().length > 0
          ? rawSnapshot.status.trim()
          : row.status;
      const failedNodeId =
        typeof rawSnapshot.failedNodeId === 'string' && rawSnapshot.failedNodeId.trim().length > 0
          ? rawSnapshot.failedNodeId.trim()
          : snapStatus !== 'completed' &&
              typeof rawSnapshot.currentNodeId === 'string' &&
              rawSnapshot.currentNodeId.trim().length > 0
            ? rawSnapshot.currentNodeId.trim()
            : undefined;
      const artifacts = isPlainObject(rawSnapshot.artifacts) ? rawSnapshot.artifacts : {};
      const partialDraftSaved =
        rawSnapshot.partialDraftSaved === true ||
        Boolean(artifacts['draft.current'] || artifacts.chapter_draft);

      let cancelled = false;
      if (row.operation_json) {
        try {
          const parsedOp = JSON.parse(row.operation_json) as unknown;
          if (
            isPlainObject(parsedOp) &&
            typeof parsedOp.projectPath === 'string' &&
            typeof parsedOp.sessionId === 'string' &&
            typeof parsedOp.originalRequestId === 'string'
          ) {
            cancelled = isOperationOrParentCancelled(
              db,
              projectKey,
              parsedOp as unknown as PiNativeOperationRef,
            );
          }
        } catch {
          cancelled = false;
        }
      }

      const resumable =
        !cancelled &&
        row.status !== 'terminal' &&
        snapStatus !== 'completed' &&
        (rawSnapshot.resumable === true ||
          row.status === 'paused' ||
          row.status === 'running' ||
          (row.status === 'consumed' && row.claim_id !== null));

      const updatedAt =
        typeof row.created_at_ms === 'number' &&
        Number.isSafeInteger(row.created_at_ms) &&
        row.created_at_ms >= 0
          ? row.created_at_ms
          : undefined;

      return {
        runId: row.run_id,
        status: snapStatus,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        completedNodes,
        completedNodeCount,
        ...(totalNodeCount !== undefined ? { totalNodeCount } : {}),
        ...(failedNodeId !== undefined ? { failedNodeId } : {}),
        resumable,
        partialDraftSaved,
      };
    }

    return null;
  } catch (err) {
    getLogger().warn(
      {
        projectPath: input.projectPath,
        sessionId: input.sessionId,
        err: err instanceof Error ? err.message : String(err),
      },
      'interruptedChapterChains: detached checkpoint progress read failed',
    );
    return null;
  } finally {
    db?.close();
  }
}
