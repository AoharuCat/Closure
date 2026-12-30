import type {
  PiNativeChapterCheckpointClaim,
  PiNativeChapterCheckpointRef,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  NATIVE_PROFILE_AUTO_ORIGIN,
  NATIVE_TOOL_PRODUCER_REVISION,
  parseNativeToolProducer,
} from './nativeProducerConstants';
import { isPlainObject } from './runBudget';
import {
  parseChapterCheckpointSnapshot as snapshotOf,
  sameChapterOperation as sameOperation,
  sameCheckpointProjectPath,
  type ChapterCurrentRow as CurrentRow,
} from './nativeChapterCheckpointRecovery';

interface VersionWithTimestampRow {
  snapshot_hash: string;
  snapshot_json: string;
  operation_json: string;
  binding_hash: string;
  actor: string;
  deadline_ms: number | null;
  created_at_ms: number;
}
interface OccurrenceGuardRow {
  occurrence_key: string;
  tool_id: string;
  origin: string;
  session_id: string;
  status: string;
  prepared_at_ms: number;
  settled_at_ms: number | null;
  authority_json: string | null;
}

const READONLY_CHAPTER_OCCURRENCE_TOOL_IDS = new Set(['chapter_read', 'read_chapters']);
const OCCURRENCE_SCAN_LIMIT = 32768;

export { assertChapterCheckpointExecution, readResumableChapterVersionInTx };

function readResumableChapterVersionInTx<
  TVersion extends {
    readonly operation: PiNativeOperationRef;
    readonly snapshot: Record<string, unknown>;
    readonly qualified: {
      readonly cancelled: boolean;
      readonly cancelledOwner?: true;
      readonly capturedCancellation?: true;
    };
  },
>(
  tx: BetterSqliteTransactionContext,
  parentSessionId: string,
  row: CurrentRow,
  deps: {
    readonly readVersion: (
      tx: BetterSqliteTransactionContext,
      parent: string,
      row: CurrentRow,
      cancelling?: boolean,
    ) => TVersion;
    readonly isLiveRunning?: (
      tx: BetterSqliteTransactionContext,
      parentSessionId: string,
      row: CurrentRow,
      operation: PiNativeOperationRef,
    ) => boolean;
  },
): TVersion {
  const refuse = (code: string): never => {
    throw new Error(`native-chapter-checkpoint-${code}`);
  };
  if (row.status === 'consumed') return refuse('consumed');
  if (row.status === 'terminal') return refuse('terminal');
  if (row.status === 'paused') {
    const version = deps.readVersion(tx, parentSessionId, row, false);
    if (version.snapshot.status === 'paused') return version;
    if (
      (version.snapshot.status === 'error' || version.snapshot.status === 'aborted') &&
      version.snapshot.resumable === true &&
      !version.qualified.cancelled &&
      !version.qualified.cancelledOwner &&
      !version.qualified.capturedCancellation
    ) {
      return version;
    }
    return refuse('not-paused');
  }
  if (row.status === 'running') {
    if (!deps.isLiveRunning) return refuse('not-paused');
    const version = deps.readVersion(tx, parentSessionId, row, false);
    if (
      version.snapshot.status !== 'running' ||
      version.qualified.cancelled ||
      version.qualified.cancelledOwner ||
      version.qualified.capturedCancellation
    ) {
      return refuse('not-paused');
    }
    if (deps.isLiveRunning(tx, parentSessionId, row, version.operation))
      return refuse('not-paused');
    return version;
  }
  return refuse('not-paused');
}

function assertChapterCheckpointExecution(
  snapshot: Record<string, unknown>,
  qualified: {
    readonly invocationKey: string;
    readonly node?: { readonly id: string; readonly attempt: number };
  },
): void {
  const artifacts = snapshot.artifacts as Record<string, Record<string, unknown>>;
  if (artifacts.native_chapter_operation.invocationKey !== qualified.invocationKey)
    throw new Error('native-chapter-checkpoint-original-locator-mismatch');
  if (qualified.node) {
    const nodes = artifacts.native_chain_execution.nodes as Record<string, { attempt?: number }>;
    const attempt = nodes[qualified.node.id]?.attempt;
    if (!Number.isSafeInteger(attempt) || Number(attempt) < qualified.node.attempt)
      throw new Error('native-chapter-checkpoint-original-node-mismatch');
  }
}

export function hasBlockingChapterCheckpointOccurrencesInTx(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  operation: PiNativeOperationRef,
  checkpointCreatedAtMs: number,
): boolean {
  const maps = tx
    .allSync<{ project_path: string; conversation_id: string }>(
      "SELECT project_path,conversation_id FROM closure_pi_session_map WHERE business_id=? AND map_kind IN ('session','child','oneshot')",
      operation.sessionId,
    )
    .filter((row) => sameCheckpointProjectPath(row.project_path, projectPath));
  const conversationIds = new Set(maps.map((row) => row.conversation_id));
  const rows = tx.allSync<OccurrenceGuardRow>(
    `SELECT occurrence_key,tool_id,origin,session_id,status,prepared_at_ms,settled_at_ms,authority_json FROM closure_pi_occurrences LIMIT ${OCCURRENCE_SCAN_LIMIT + 1}`,
  );
  if (rows.length > OCCURRENCE_SCAN_LIMIT) return true;
  for (const row of rows) {
    let belongs: boolean;
    if (row.origin === 'native-operation-tool' || row.origin === NATIVE_PROFILE_AUTO_ORIGIN) {
      if (row.authority_json !== null) {
        try {
          const authority = JSON.parse(row.authority_json) as unknown;
          if (!isPlainObject(authority) || !isPlainObject(authority.revisions)) return true;
          const producer = parseNativeToolProducer(
            authority.revisions[NATIVE_TOOL_PRODUCER_REVISION],
          );
          belongs =
            sameOperation(producer.operation, operation) ||
            producer.lineage.some((ref) => sameOperation(ref, operation));
        } catch {
          return true;
        }
      } else {
        belongs =
          row.session_id === operation.sessionId ||
          conversationIds.has(row.session_id) ||
          [...conversationIds].some((cid) =>
            row.session_id.startsWith(
              `native-operation-tool:${cid}:${operation.originalRequestId}:`,
            ),
          );
      }
    } else {
      belongs = row.session_id === operation.sessionId || conversationIds.has(row.session_id);
    }
    if (!belongs) continue;
    if (row.status === 'failed-no-effect') continue;
    if (row.status !== 'confirmed') return true;
    if (READONLY_CHAPTER_OCCURRENCE_TOOL_IDS.has(row.tool_id)) continue;
    const atOrAfterCheckpoint =
      row.prepared_at_ms >= checkpointCreatedAtMs ||
      (row.settled_at_ms !== null && row.settled_at_ms >= checkpointCreatedAtMs);
    if (atOrAfterCheckpoint) return true;
  }
  return false;
}

export function releaseChapterClaimInTx(
  tx: BetterSqliteTransactionContext,
  ctx: {
    readonly projectPath: string;
    readonly claims: WeakMap<
      PiNativeChapterCheckpointClaim,
      { ref: PiNativeChapterCheckpointRef; id: string }
    >;
    readonly activeClaimIds: Set<string>;
    readonly current: (
      tx: BetterSqliteTransactionContext,
      parent: string,
    ) => CurrentRow | undefined;
    readonly match: (ref: PiNativeChapterCheckpointRef, parent: string, row: CurrentRow) => boolean;
  },
  claim: PiNativeChapterCheckpointClaim,
  canRelease?: (tx: BetterSqliteTransactionContext, row: CurrentRow) => boolean,
  options?: { readonly memoryOnly?: boolean },
): boolean {
  const entry = ctx.claims.get(claim);
  if (!entry) return false;
  try {
    if (options?.memoryOnly === true) return false;
    const row = ctx.current(tx, entry.ref.parentSessionId);
    if (
      !row ||
      !ctx.match(entry.ref, entry.ref.parentSessionId, row) ||
      row.status !== 'consumed' ||
      row.claim_id !== entry.id
    ) {
      return false;
    }
    const version = tx.getSync<Pick<VersionWithTimestampRow, 'operation_json' | 'created_at_ms'>>(
      'SELECT operation_json,created_at_ms FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
      row.project_path,
      entry.ref.parentSessionId,
      row.run_id,
      row.revision,
    );
    if (!version) return false;
    let operation: PiNativeOperationRef;
    try {
      operation = JSON.parse(version.operation_json) as PiNativeOperationRef;
    } catch {
      return false;
    }
    if (
      hasBlockingChapterCheckpointOccurrencesInTx(
        tx,
        ctx.projectPath,
        operation,
        version.created_at_ms,
      )
    ) {
      return false;
    }
    if (canRelease && !canRelease(tx, row)) return false;
    const updated = tx.runSync(
      "UPDATE closure_pi_chapter_current SET status='paused', claim_id=NULL WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=? AND status='consumed' AND claim_id=?",
      row.project_path,
      entry.ref.parentSessionId,
      row.run_id,
      row.revision,
      entry.id,
    );
    return updated.changes === 1;
  } finally {
    ctx.claims.delete(claim);
    ctx.activeClaimIds.delete(entry.id);
  }
}

export function reconcileOrphanedConsumedInTx(
  tx: BetterSqliteTransactionContext,
  ctx: {
    readonly projectPath: string;
    readonly activeClaimIds: ReadonlySet<string>;
    readonly isStoreLiveRunning?: (
      tx: BetterSqliteTransactionContext,
      parentSessionId: string,
      row: CurrentRow,
      operation: PiNativeOperationRef,
    ) => boolean;
  },
  options?: {
    readonly parentSessionId?: string;
    readonly isLiveRunning?: (parentSessionId: string) => boolean;
    readonly canReleaseRow?: (tx: BetterSqliteTransactionContext, row: CurrentRow) => boolean;
  },
): number {
  const rows = (
    options?.parentSessionId
      ? tx.allSync<CurrentRow & { parent_session_id: string }>(
          "SELECT project_path,parent_session_id,run_id,revision,snapshot_hash,status,claim_id FROM closure_pi_chapter_current WHERE parent_session_id=? AND status='consumed'",
          options.parentSessionId,
        )
      : tx.allSync<CurrentRow & { parent_session_id: string }>(
          "SELECT project_path,parent_session_id,run_id,revision,snapshot_hash,status,claim_id FROM closure_pi_chapter_current WHERE status='consumed'",
        )
  ).filter((row) => sameCheckpointProjectPath(row.project_path, ctx.projectPath));
  let recovered = 0;
  for (const row of rows) {
    if (!row.claim_id || ctx.activeClaimIds.has(row.claim_id)) continue;
    if (options?.isLiveRunning?.(row.parent_session_id)) continue;
    const version = tx.getSync<VersionWithTimestampRow>(
      'SELECT snapshot_hash,snapshot_json,operation_json,binding_hash,actor,deadline_ms,created_at_ms FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
      row.project_path,
      row.parent_session_id,
      row.run_id,
      row.revision,
    );
    if (!version || version.snapshot_hash !== row.snapshot_hash) continue;
    let operation: PiNativeOperationRef;
    let saved: unknown;
    try {
      operation = JSON.parse(version.operation_json) as PiNativeOperationRef;
      saved = JSON.parse(version.snapshot_json);
    } catch {
      continue;
    }
    let parsed: ReturnType<typeof snapshotOf>;
    try {
      parsed = snapshotOf(saved, ctx.projectPath, row.parent_session_id, operation);
    } catch {
      continue;
    }
    if (parsed.snapshot.runId !== row.run_id || parsed.hash !== row.snapshot_hash) continue;
    const snapshotStatus = parsed.snapshot.status;
    const resumable =
      snapshotStatus === 'paused' ||
      ((snapshotStatus === 'error' || snapshotStatus === 'aborted') &&
        parsed.snapshot.resumable === true);
    if (!resumable) continue;
    if (ctx.isStoreLiveRunning?.(tx, row.parent_session_id, row, operation)) continue;
    if (
      hasBlockingChapterCheckpointOccurrencesInTx(
        tx,
        ctx.projectPath,
        operation,
        version.created_at_ms,
      )
    ) {
      continue;
    }
    if (options?.canReleaseRow && !options.canReleaseRow(tx, row)) continue;
    const updated = tx.runSync(
      "UPDATE closure_pi_chapter_current SET status='paused', claim_id=NULL WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=? AND status='consumed' AND claim_id=?",
      row.project_path,
      row.parent_session_id,
      row.run_id,
      row.revision,
      row.claim_id,
    );
    if (updated.changes === 1) recovered++;
  }
  return recovered;
}
