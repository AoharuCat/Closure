import type {
  Json,
  PiNativeChapterCheckpointRef,
  WorkbenchDraftRef,
  WorkbenchHistoryMigration,
} from '@closure/shared-contracts';
import { resolveWorkbenchDraftAllowAdult } from '../../ipc/dualTrackShellHelpers';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  AUTHOR_ABORT_RECOVERY_BINDING_HASH,
  isVerifiedAuthorAbortRecoveryRowInTx,
  sameCheckpointProjectPath,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpointRecovery';
import { getLogger } from '@closure/shell-core/logger';
import { WorkbenchDraftStore } from './workbenchDrafts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
export type { WorkbenchHistoryMigration } from '@closure/shared-contracts';
interface Owner {
  workId: string;
  sessionId: string;
  conversationId: string;
  projectPath: string;
}
function latestArchivedVersion(
  tx: BetterSqliteTransactionContext,
  owner: Owner,
  id: string,
): number | undefined {
  return (
    tx.getSync<{ version: number | null }>(
      'SELECT MAX(version) AS version FROM closure_pi_workbench_drafts WHERE work_id=? AND session_id=? AND draft_id=?',
      owner.workId,
      owner.sessionId,
      id,
    )?.version ?? undefined
  );
}
/** Native entries/checkpoints stay unchanged. Both cursors and drafts commit in the same native transaction. */
export function migrateWorkbenchHistory(
  tx: BetterSqliteTransactionContext,
  owner: Owner,
  now: () => number,
): WorkbenchHistoryMigration {
  const saved = tx.getSync<{
    cursor: number;
    checkpoint_cursor_json: string | null;
    migration_version: number;
  }>(
    'SELECT cursor,checkpoint_cursor_json,migration_version FROM closure_pi_workbench_history WHERE work_id=? AND session_id=? AND conversation_id=?',
    owner.workId,
    owner.sessionId,
    owner.conversationId,
  );
  // Rule v2 re-scans old skipped chapter_review entries once; deterministic IDs prevent duplicate drafts.
  const previous = saved?.migration_version === 2 ? saved.cursor : 0;
  let checkpointCursor: { rowId: number; runId: string; revision: number } | undefined;
  if (saved?.checkpoint_cursor_json) {
    try {
      checkpointCursor = JSON.parse(saved.checkpoint_cursor_json) as {
        rowId: number;
        runId: string;
        revision: number;
      };
    } catch (err) {
      getLogger().warn(
        {
          projectPath: owner.projectPath,
          sessionId: owner.sessionId,
          err: err instanceof Error ? err.message : String(err),
        },
        'workbenchHistory: resetting corrupt checkpoint cursor JSON',
      );
    }
  }
  const rows = tx.allSync<{ id: number; record: string }>(
    'SELECT id,record FROM entries WHERE conversation_id=? AND id>? ORDER BY id LIMIT 201',
    Number(owner.conversationId),
    previous,
  );
  const store = new WorkbenchDraftStore(owner.workId, now, owner.projectPath);
  let cursor = previous,
    archived = 0;
  for (const row of rows.slice(0, 200)) {
    let entry: { kind?: unknown; data?: Json; model?: unknown };
    try {
      entry = JSON.parse(row.record);
    } catch (err) {
      getLogger().warn(
        {
          projectPath: owner.projectPath,
          sessionId: owner.sessionId,
          conversationId: owner.conversationId,
          entryId: row.id,
          err: err instanceof Error ? err.message : String(err),
        },
        'workbenchHistory: skipping corrupt historical entry JSON',
      );
      cursor = row.id;
      continue;
    }
    if (entry.kind === 'closure.workbench-legacy-review') {
      const existed = latestArchivedVersion(tx, owner, `legacy-review:${row.id}`);
      archiveWorkbenchLegacyReview(tx, owner, row.id, entry.data ?? null, now);
      if (!existed) archived++;
    }
    const descriptions = (Array.isArray(entry.model) ? entry.model : [])
      .filter(
        (message: { role?: string; details?: { type?: string } }) =>
          message.role === 'toolResult' &&
          [
            'field_patch',
            'passage',
            'setting_md_patch',
            'author_profile_patch',
            'chapter_review',
          ].includes(String(message.details?.type)),
      )
      .map((message: { details: object }) => message.details);
    if (descriptions.length) {
      const id = `legacy-approval:${row.id}`;
      if (!latestArchivedVersion(tx, owner, id)) {
        const body = JSON.stringify(descriptions, null, 2);
        store.write(tx, owner.sessionId, {
          expectedVersion: 0,
          draft: {
            id,
            title: `历史修改建议 · entry ${row.id}`,
            body:
              body.length <= 1_000_000
                ? body
                : '原始建议较大，请按 discussionRefs 读取保留的原生原文。',
            status: 'unverified',
            discussionRefs: [{ conversationId: owner.conversationId, entryId: String(row.id) }],
            excluded: true,
            deleted: false,
          },
        });
        archived++;
      }
    }
    cursor = row.id;
  }
  // One snapshot per page bounds native checkpoint materialization (producer cap 32 MiB).
  const versions = tx
    .allSync<{
      archive_row_id: number;
      project_path: string;
      run_id: string;
      revision: number;
      snapshot_hash: string;
      snapshot_json: string;
    }>(
      'SELECT rowid AS archive_row_id,project_path,run_id,revision,snapshot_hash,snapshot_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND rowid>? ORDER BY rowid',
      owner.sessionId,
      checkpointCursor?.rowId ?? 0,
    )
    .filter((v) => sameCheckpointProjectPath(v.project_path, owner.projectPath))
    .slice(0, 2);
  const isSupersededByLaterVerifiedAbort = (archiveRowId: number): boolean =>
    tx
      .allSync<{
        project_path: string;
        run_id: string;
        revision: number;
        snapshot_hash: string;
      }>(
        'SELECT project_path,run_id,revision,snapshot_hash FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND binding_hash=? AND rowid>?',
        owner.sessionId,
        AUTHOR_ABORT_RECOVERY_BINDING_HASH,
        archiveRowId,
      )
      .some(
        (r) =>
          sameCheckpointProjectPath(r.project_path, owner.projectPath) &&
          isVerifiedAuthorAbortRecoveryRowInTx(tx, owner.projectPath, owner.sessionId, {
            ...r,
            status: 'terminal',
            claim_id: null,
          }),
      );
  let nextCheckpoint = checkpointCursor;
  for (const version of versions.slice(0, 1)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(version.snapshot_json);
    } catch (parseErr) {
      if (!isSupersededByLaterVerifiedAbort(version.archive_row_id)) {
        getLogger().warn(
          {
            projectPath: owner.projectPath,
            sessionId: owner.sessionId,
            runId: version.run_id,
            revision: version.revision,
            archiveRowId: version.archive_row_id,
            reason: 'invalid-snapshot-json',
            err: parseErr instanceof Error ? parseErr.message : String(parseErr),
          },
          'workbenchHistory: skipping corrupt historical checkpoint',
        );
      }
      nextCheckpoint = {
        rowId: version.archive_row_id,
        runId: version.run_id,
        revision: version.revision,
      };
      continue;
    }
    const snapshot =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    const ref: PiNativeChapterCheckpointRef = {
      projectPath: owner.projectPath,
      parentSessionId: owner.sessionId,
      runId: version.run_id,
      revision: version.revision,
      snapshotHash: version.snapshot_hash,
    };
    if (snapshot?.status === 'paused') {
      if (
        typeof snapshot.projectPath !== 'string' ||
        !sameCheckpointProjectPath(snapshot.projectPath, owner.projectPath) ||
        snapshot.runId !== version.run_id ||
        canonicalJsonHash(snapshot as Json) !== version.snapshot_hash
      ) {
        if (!isSupersededByLaterVerifiedAbort(version.archive_row_id)) {
          getLogger().warn(
            {
              projectPath: owner.projectPath,
              sessionId: owner.sessionId,
              runId: version.run_id,
              revision: version.revision,
              archiveRowId: version.archive_row_id,
              reason: 'workbench-history-checkpoint-corrupt',
            },
            'workbenchHistory: skipping corrupt historical checkpoint',
          );
        }
        nextCheckpoint = {
          rowId: version.archive_row_id,
          runId: version.run_id,
          revision: version.revision,
        };
        continue;
      }
      const id = `legacy-checkpoint:${canonicalJsonHash(ref as unknown as Json)}`;
      if (!latestArchivedVersion(tx, owner, id)) {
        store.write(tx, owner.sessionId, {
          expectedVersion: 0,
          draft: {
            id,
            title: `历史写章检查点 · ${version.run_id} r${version.revision}`,
            body:
              version.snapshot_json.length <= 1_000_000
                ? version.snapshot_json
                : '原始检查点较大，请按 checkpointRefs 读取保留的原生快照。',
            status: 'unverified',
            discussionRefs: [],
            checkpointRefs: [ref],
            excluded: true,
            deleted: false,
          },
        });
        archived++;
      }
    }
    nextCheckpoint = {
      rowId: version.archive_row_id,
      runId: version.run_id,
      revision: version.revision,
    };
  }
  tx.runSync(
    'INSERT INTO closure_pi_workbench_history(work_id,session_id,conversation_id,cursor,checkpoint_cursor_json,migration_version) VALUES(?,?,?,?,?,2) ON CONFLICT(work_id,session_id,conversation_id) DO UPDATE SET cursor=excluded.cursor,checkpoint_cursor_json=excluded.checkpoint_cursor_json,migration_version=2',
    owner.workId,
    owner.sessionId,
    owner.conversationId,
    cursor,
    nextCheckpoint ? JSON.stringify(nextCheckpoint) : null,
  );
  return {
    processed: Math.min(rows.length, 200) + Math.min(versions.length, 1),
    archived,
    complete: rows.length <= 200 && versions.length <= 1,
    cursor: String(cursor),
    ...(nextCheckpoint ? { checkpointCursor: nextCheckpoint } : {}),
  };
}
export function readWorkbenchCheckpointHistory(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  ref: PiNativeChapterCheckpointRef,
): string {
  if (
    ref.projectPath !== projectPath ||
    !tx.getSync(
      "SELECT 1 FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
      projectPath,
      ref.parentSessionId,
    )
  )
    throw new Error('workbench-history-checkpoint-foreign-owner');
  const row = tx.getSync<{ snapshot_json: string; snapshot_hash: string }>(
    'SELECT snapshot_json,snapshot_hash FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
    projectPath,
    ref.parentSessionId,
    ref.runId,
    ref.revision,
  );
  if (
    !row ||
    row.snapshot_hash !== ref.snapshotHash ||
    canonicalJsonHash(JSON.parse(row.snapshot_json) as Json) !== ref.snapshotHash
  )
    throw new Error('workbench-history-checkpoint-unavailable');
  return row.snapshot_json;
}

/** A native immutable producer entry is the sole provenance; never synthesize a source/approval ref. */
export function archiveWorkbenchLegacyReview(
  tx: BetterSqliteTransactionContext,
  owner: Owner,
  entryId: number,
  data: Json,
  now: () => number,
): WorkbenchDraftRef {
  const id = `legacy-review:${entryId}`;
  const ref = {
    sessionId: owner.sessionId,
    draftId: id,
    version: latestArchivedVersion(tx, owner, id) ?? 1,
  };
  const row = tx.getSync<{ record: string }>(
    'SELECT record FROM entries WHERE conversation_id=? AND id=?',
    Number(owner.conversationId),
    entryId,
  );
  const entry = row ? JSON.parse(row.record) : undefined;
  if (
    entry?.kind !== 'closure.workbench-legacy-review' ||
    canonicalJsonHash(entry.data) !== canonicalJsonHash(data)
  )
    throw new Error('workbench-legacy-evidence-mismatch');
  const store = new WorkbenchDraftStore(owner.workId, now, owner.projectPath);
  const allowAdult = resolveWorkbenchDraftAllowAdult(owner.projectPath, owner.sessionId);
  if (!store.read(tx, ref, { allowAdult })) {
    const body = JSON.stringify(data, null, 2);
    store.write(tx, owner.sessionId, {
      expectedVersion: 0,
      draft: {
        id,
        title: `历史 story-sync 候选 · entry ${entryId}`,
        body:
          body.length <= 1_000_000
            ? body
            : '原始候选较大，请按 discussionRefs 读取保留的原生原文。',
        status: 'unverified',
        discussionRefs: [{ conversationId: owner.conversationId, entryId: String(entryId) }],
        excluded: true,
        deleted: false,
      },
    });
  }
  return ref;
}
