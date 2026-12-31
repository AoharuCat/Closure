import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  WORKSPACE_DIRECTORY_NAME,
  type PiNativeChapterCheckpointClaim,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import {
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  findCurrentChapterRowInTx,
  sameCheckpointProjectPath,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpointRecovery';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { WorkbenchCheckpointError } from '@closure/pi-runtime-host/runtime/piDurable/workbenchCheckpoints';
import type { createNativeChapterCheckpointStore } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpoint';
import type { NativeChapterAuthorContinuation } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterAuthorContinuation';

export function isClosedWorkbenchCheckpointError(error: unknown): boolean {
  return (
    error instanceof WorkbenchCheckpointError &&
    error.phase === 'pre' &&
    error.cause instanceof Error &&
    error.cause.message === 'workbench-checkpoint-operation-closed'
  );
}

function isConversationAuthorityActiveInTx(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  actor: string,
  projectPath: string,
): boolean {
  const row = tx.getSync<{ actor: string; project_path: string; cancelled: number }>(
    "SELECT actor,project_path,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    conversationId,
  );
  return (
    row !== undefined &&
    row.cancelled === 0 &&
    row.actor === actor &&
    sameCheckpointProjectPath(row.project_path, projectPath)
  );
}

/**
 * Host-side SQLite truth verification for reopening a closed workbench checkpoint.
 * Only permits reopen when the session has an active live `consumed`/`running` chapter-chain
 * checkpoint whose operation traces up to an exact `write_chapter` parentOperation
 * matching `{ projectPath, sessionId: parentSessionId, originalRequestId: requestId }`.
 */
export function canReopenClosedWorkbenchCheckpointForChapterResumeInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    readonly projectPath: string;
    readonly actor: string;
    readonly conversationId: string;
    readonly requestId: string;
    readonly hasActiveClaim: (claimId: string) => boolean;
    readonly isLiveRunning: (parentSessionId: string) => boolean;
  },
): boolean {
  const { projectPath, actor, conversationId, requestId, hasActiveClaim, isLiveRunning } = input;
  if (!isConversationAuthorityActiveInTx(tx, conversationId, actor, projectPath)) return false;
  const sessionMaps = tx
    .allSync<{ project_path: string; business_id: string }>(
      "SELECT project_path,business_id FROM closure_pi_session_map WHERE conversation_id=? AND map_kind='session'",
      conversationId,
    )
    .filter((row) => sameCheckpointProjectPath(row.project_path, projectPath));
  if (sessionMaps.length !== 1) return false;
  const parentSessionId = sessionMaps[0]!.business_id;
  const currentRow = findCurrentChapterRowInTx(tx, projectPath, parentSessionId);
  if (!currentRow) return false;
  if (currentRow.status === 'consumed') {
    if (!currentRow.claim_id || !hasActiveClaim(currentRow.claim_id)) return false;
  } else if (currentRow.status === 'running') {
    if (!isLiveRunning(parentSessionId)) return false;
  } else {
    return false;
  }
  const version = tx.getSync<{
    snapshot_hash: string;
    actor: string;
    operation_json: string;
  }>(
    'SELECT snapshot_hash,actor,operation_json FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
    currentRow.project_path,
    parentSessionId,
    currentRow.run_id,
    currentRow.revision,
  );
  if (!version || version.snapshot_hash !== currentRow.snapshot_hash || version.actor !== actor) {
    return false;
  }
  let currentOp: PiNativeOperationRef;
  try {
    currentOp = JSON.parse(version.operation_json) as PiNativeOperationRef;
  } catch {
    return false;
  }
  if (
    !isPlainObject(currentOp) ||
    typeof currentOp.projectPath !== 'string' ||
    typeof currentOp.sessionId !== 'string' ||
    typeof currentOp.originalRequestId !== 'string' ||
    !sameCheckpointProjectPath(currentOp.projectPath, projectPath)
  ) {
    return false;
  }

  const seen = new Set<string>();
  let checkedChapterChainRoot = false;
  for (let depth = 0; depth < 8; depth++) {
    const key = `${currentOp.sessionId}\0${currentOp.originalRequestId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const opMaps = tx
      .allSync<{ project_path: string; conversation_id: string }>(
        "SELECT project_path,conversation_id FROM closure_pi_session_map WHERE business_id=? AND map_kind IN ('session','child','oneshot')",
        currentOp.sessionId,
      )
      .filter((row) => sameCheckpointProjectPath(row.project_path, projectPath));
    if (opMaps.length !== 1) return false;
    const hopConversationId = opMaps[0]!.conversation_id;
    if (!isConversationAuthorityActiveInTx(tx, hopConversationId, actor, projectPath)) return false;
    const bindingRow = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      hopConversationId,
      currentOp.originalRequestId,
    );
    if (!bindingRow) return false;
    let binding: unknown;
    try {
      binding = JSON.parse(bindingRow.binding_json);
    } catch {
      return false;
    }
    if (
      !isPlainObject(binding) ||
      !isPlainObject(binding.authority) ||
      binding.authority.actor !== actor ||
      typeof binding.authority.projectPath !== 'string' ||
      !sameCheckpointProjectPath(binding.authority.projectPath, projectPath) ||
      !isPlainObject(binding.authority.revisions)
    ) {
      return false;
    }
    const opRev = binding.authority.revisions[OPERATION_REVISION];
    if (typeof opRev === 'string') {
      let snap: ReturnType<typeof parseNativeOperationSnapshot>;
      try {
        snap = parseNativeOperationSnapshot(opRev);
      } catch {
        return false;
      }
      if (!checkedChapterChainRoot) {
        if (snap.rootSource !== 'chapter-chain') return false;
        checkedChapterChainRoot = true;
      }
      const parent = snap.parentOperation;
      if (!parent) return false;
      if (
        parent.toolOccurrence?.toolName === 'write_chapter' &&
        sameCheckpointProjectPath(parent.operation.projectPath, projectPath) &&
        parent.operation.sessionId === parentSessionId &&
        parent.operation.originalRequestId === requestId
      ) {
        return true;
      }
      currentOp = parent.operation;
      continue;
    }
    const originRev = binding.authority.revisions[OPERATION_ORIGIN_REVISION];
    if (typeof originRev === 'string') {
      try {
        const origin = JSON.parse(originRev) as unknown;
        if (
          isPlainObject(origin) &&
          origin.kind === 'operation' &&
          isPlainObject(origin.operation) &&
          typeof origin.operation.projectPath === 'string' &&
          sameCheckpointProjectPath(origin.operation.projectPath, projectPath) &&
          typeof origin.operation.sessionId === 'string' &&
          typeof origin.operation.originalRequestId === 'string'
        ) {
          currentOp = origin.operation as unknown as PiNativeOperationRef;
          continue;
        }
      } catch {
        return false;
      }
    }
    return false;
  }
  return false;
}

export function releaseChapterCheckpointClaimInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    readonly parentSessionId: string;
    readonly claim: PiNativeChapterCheckpointClaim;
    readonly memoryOnly?: boolean;
    readonly chapterCheckpoints: ReturnType<typeof createNativeChapterCheckpointStore>;
    readonly chapterAuthorActive: Map<string, NativeChapterAuthorContinuation>;
    readonly chapterOperationKey: (op: PiNativeOperationRef) => string;
  },
): boolean {
  const {
    parentSessionId,
    claim,
    memoryOnly,
    chapterCheckpoints,
    chapterAuthorActive,
    chapterOperationKey,
  } = input;
  const row = chapterCheckpoints.findCurrent(tx, parentSessionId);
  const released = chapterCheckpoints.releaseClaim(tx, claim, undefined, { memoryOnly });
  if (released && row) {
    const version = tx.getSync<{ operation_json: string }>(
      'SELECT operation_json FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
      row.project_path,
      parentSessionId,
      row.run_id,
      row.revision,
    );
    if (version) {
      try {
        const op = JSON.parse(version.operation_json) as PiNativeOperationRef;
        chapterAuthorActive.delete(chapterOperationKey(op));
      } catch {
        // Ignore malformed operation_json during memory cleanup.
      }
    }
  }
  return released;
}

/** Resolve the originating Leader `write_chapter` `originalRequestId` from a paused checkpoint snapshot. */
export async function resolveResumeLeaderOriginalRequestId(
  sessionId: string,
  snap: { artifacts?: Record<string, unknown> } | undefined,
  readRevisions:
    | ((input: {
        readonly operation: PiNativeOperationRef;
      }) => Promise<Readonly<Record<string, string>>>)
    | undefined,
): Promise<string | undefined> {
  const rawOp = (
    snap?.artifacts?.native_chapter_operation as { operation?: PiNativeOperationRef } | undefined
  )?.operation;
  if (!rawOp?.originalRequestId || !readRevisions) return undefined;
  let cur: PiNativeOperationRef | undefined = rawOp;
  const seen = new Set<string>();
  for (let depth = 0; depth < 8 && cur; depth++) {
    const key = `${cur.sessionId}\0${cur.originalRequestId}`;
    if (seen.has(key)) break;
    seen.add(key);
    let revisions: Readonly<Record<string, string>>;
    try {
      revisions = await readRevisions({ operation: cur });
    } catch {
      break;
    }
    const opRaw = revisions[OPERATION_REVISION];
    if (typeof opRaw === 'string') {
      try {
        const opSnap = parseNativeOperationSnapshot(opRaw);
        const parent = opSnap.parentOperation;
        if (!parent) break;
        if (
          parent.operation.sessionId === sessionId &&
          parent.toolOccurrence?.toolName === 'write_chapter'
        ) {
          return parent.operation.originalRequestId;
        }
        cur = parent.operation;
        continue;
      } catch {
        break;
      }
    }
    const originRaw = revisions[OPERATION_ORIGIN_REVISION];
    if (typeof originRaw === 'string') {
      try {
        const origin = JSON.parse(originRaw) as unknown;
        if (
          isPlainObject(origin) &&
          origin.kind === 'operation' &&
          isPlainObject(origin.operation) &&
          typeof origin.operation.projectPath === 'string' &&
          typeof origin.operation.sessionId === 'string' &&
          typeof origin.operation.originalRequestId === 'string'
        ) {
          cur = origin.operation as unknown as PiNativeOperationRef;
          continue;
        }
      } catch {
        break;
      }
    }
    break;
  }
  return undefined;
}

/** Settle reopened workbench checkpoint and release/rollback chapter checkpoint claim on resume exit. */
export async function settleChapterResumeExit(input: {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly leaderRequestId?: string;
  readonly checkpointStatus: 'completed' | 'aborted' | 'error';
  readonly finalAcceptLanded: boolean;
  readonly finishCheckpoint?: (args: {
    readonly projectPath: string;
    readonly sessionId: string;
    readonly originalRequestId: string;
    readonly status: 'completed' | 'aborted' | 'error';
  }) => Promise<void>;
  readonly releaseResume: (
    sessionId: string,
    options?: { readonly rollbackClaim?: boolean },
  ) => Promise<void> | void;
  readonly logWarn: (meta: Record<string, unknown>, message: string) => void;
  readonly logError: (meta: Record<string, unknown>, message: string) => void;
}): Promise<void> {
  try {
    if (input.leaderRequestId && input.finishCheckpoint) {
      await input
        .finishCheckpoint({
          projectPath: input.projectPath,
          sessionId: input.sessionId,
          originalRequestId: input.leaderRequestId,
          status: input.checkpointStatus,
        })
        .catch((err) =>
          input.logWarn(
            {
              err: err instanceof Error ? err.message : String(err),
              projectPath: input.projectPath,
              sessionId: input.sessionId,
              originalRequestId: input.leaderRequestId,
            },
            'closure:resume-chapter-chain: finishNativeChapterResumeCheckpoint failed',
          ),
        );
    }
  } finally {
    try {
      await input.releaseResume(input.sessionId, { rollbackClaim: !input.finalAcceptLanded });
    } catch (releaseErr) {
      input.logError(
        {
          err: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
          projectPath: input.projectPath,
          sessionId: input.sessionId,
        },
        'closure:resume-chapter-chain: releaseChapterSnapshotResume failed',
      );
    }
  }
}

/** Retire a proven zero-side-effect `failed-no-effect` occurrence for `accept_chapter_candidate` so a rolled-back or restart-recovered retry can execute cleanly. */
export function retireFailedNoEffectAcceptOccurrenceInTx(
  tx: BetterSqliteTransactionContext,
  toolId: string,
  role: string,
  sessionId: string,
  occurrenceKey: string,
): void {
  if (toolId !== 'accept_chapter_candidate' || role !== 'chain-mutation') return;
  const prev = tx.getSync<{ status: string }>(
    "SELECT status FROM closure_pi_occurrences WHERE occurrence_key=? AND tool_id='accept_chapter_candidate' AND origin='native-operation-tool' AND session_id=?",
    occurrenceKey,
    sessionId,
  );
  if (prev?.status !== 'failed-no-effect') return;
  tx.runSync(
    "DELETE FROM closure_pi_occurrences WHERE occurrence_key=? AND tool_id='accept_chapter_candidate' AND origin='native-operation-tool' AND session_id=? AND status='failed-no-effect'",
    occurrenceKey,
    sessionId,
  );
  tx.runSync("DELETE FROM closure_pi_authority WHERE scope='session' AND scope_id=?", sessionId);
}

export function extractNativeLeafMetadataAndDisposition(result: unknown) {
  const metadata =
    isPlainObject(result) && isPlainObject(result.metadata) ? result.metadata : undefined;
  const disposition =
    metadata && isPlainObject(metadata.nativeLeafDisposition)
      ? metadata.nativeLeafDisposition
      : undefined;
  return { metadata, disposition };
}

export async function reconcileOrphanedChapterCheckpointsViaRegistry(input: {
  readonly projectPath: string;
  readonly parentSessionId?: string;
  readonly guardProjectPath: (projectPath: string) => void;
  readonly isShowcaseSandbox: (projectPath: string) => boolean;
  readonly isRestoreOpen: (projectPath: string) => boolean;
  readonly hasOpenHost: (projectPath: string) => boolean;
  readonly ensureHost: (projectPath: string) => Promise<{
    reconcileOrphanedChapterCheckpoints(parentSessionId?: string): Promise<number>;
  }>;
}): Promise<number> {
  input.guardProjectPath(input.projectPath);
  if (input.isShowcaseSandbox(input.projectPath)) return 0;
  if (!input.isRestoreOpen(input.projectPath)) return 0;
  if (input.hasOpenHost(input.projectPath)) {
    return (await input.ensureHost(input.projectPath)).reconcileOrphanedChapterCheckpoints(
      input.parentSessionId,
    );
  }
  if (!(await hasConsumedChapterCheckpointDetached(input.projectPath, input.parentSessionId))) {
    return 0;
  }
  return (await input.ensureHost(input.projectPath)).reconcileOrphanedChapterCheckpoints(
    input.parentSessionId,
  );
}

/** Readonly peek to avoid starting a full host on cold open when no `consumed` chapter row exists. */
async function hasConsumedChapterCheckpointDetached(
  projectPath: string,
  parentSessionId?: string,
): Promise<boolean> {
  const dbPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  try {
    await access(dbPath);
  } catch {
    return false;
  }
  let db: Database.Database | undefined;
  try {
    db = openManagedSqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
    const table = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_chapter_current'",
      )
      .get();
    if (!table) return false;
    const rows = (
      parentSessionId
        ? db
            .prepare(
              "SELECT project_path FROM closure_pi_chapter_current WHERE parent_session_id=? AND status='consumed'",
            )
            .all(parentSessionId)
        : db
            .prepare("SELECT project_path FROM closure_pi_chapter_current WHERE status='consumed'")
            .all()
    ) as Array<{ project_path: string }>;
    return rows.some((row) => sameCheckpointProjectPath(row.project_path, projectPath));
  } catch {
    return false;
  } finally {
    db?.close();
  }
}
