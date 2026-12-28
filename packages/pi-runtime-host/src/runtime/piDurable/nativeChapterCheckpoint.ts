import { randomUUID } from 'node:crypto';
import type {
  Json,
  PiNativeChapterCheckpoint,
  PiNativeChapterCheckpointClaim,
  PiNativeChapterCheckpointRef,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from './runBudget';

const refuse = (code: string): never => {
  throw new Error(`native-chapter-checkpoint-${code}`);
};
const sameOperation = (a: PiNativeOperationRef, b: PiNativeOperationRef) =>
  a.projectPath === b.projectPath &&
  a.sessionId === b.sessionId &&
  a.originalRequestId === b.originalRequestId;
interface CurrentRow {
  run_id: string;
  revision: number;
  snapshot_hash: string;
  status: string;
  claim_id: string | null;
}
interface VersionRow {
  snapshot_hash: string;
  snapshot_json: string;
  operation_json: string;
  binding_hash: string;
  actor: string;
  deadline_ms: number | null;
}
export interface ChapterCheckpointQualification {
  readonly bindingHash: string;
  readonly actor: string;
  readonly invocationKey: string;
  readonly deadlineMs?: number;
  readonly cancelled: boolean;
  readonly cancelledOwner?: true;
  readonly capturedCancellation?: true;
  readonly node?: { readonly id: string; readonly attempt: number };
}
type Qualify = (
  tx: BetterSqliteTransactionContext,
  operation: PiNativeOperationRef,
  cancelling: boolean,
  parentSessionId: string,
  snapshot?: unknown,
) => ChapterCheckpointQualification;

/** Complete control state only. None of these JSON fields can grant authority. */
function snapshotOf(
  value: unknown,
  projectPath: string,
  parentSessionId: string,
  operation: PiNativeOperationRef,
) {
  const json = JSON.stringify(value);
  if (typeof json !== 'string' || Buffer.byteLength(json) > 32 * 1024 * 1024)
    return refuse('snapshot-size-unsupported');
  const snapshot: unknown = JSON.parse(json);
  if (
    !isPlainObject(snapshot) ||
    typeof snapshot.runId !== 'string' ||
    !snapshot.runId ||
    snapshot.runId.length > 256 ||
    snapshot.projectPath !== projectPath ||
    !['running', 'paused', 'completed', 'aborted', 'error', 'blocked'].includes(
      String(snapshot.status),
    ) ||
    (snapshot.currentNodeId !== null && typeof snapshot.currentNodeId !== 'string') ||
    !isPlainObject(snapshot.artifacts) ||
    !Array.isArray(snapshot.completedNodes) ||
    !Array.isArray(snapshot.pendingNodes) ||
    !['review', 'archive', 'delivery', 'feedback'].every(
      (key) =>
        Object.hasOwn(snapshot, key) && (snapshot[key] === null || isPlainObject(snapshot[key])),
    ) ||
    ![...snapshot.completedNodes, ...snapshot.pendingNodes].every(
      (id) => typeof id === 'string' && id.length > 0,
    ) ||
    new Set(snapshot.completedNodes).size !== snapshot.completedNodes.length ||
    new Set(snapshot.pendingNodes).size !== snapshot.pendingNodes.length ||
    snapshot.completedNodes.length + snapshot.pendingNodes.length > 2048 ||
    (snapshot.revisionCount !== undefined &&
      (!Number.isSafeInteger(snapshot.revisionCount) || Number(snapshot.revisionCount) < 0)) ||
    (snapshot.resumable !== undefined && typeof snapshot.resumable !== 'boolean') ||
    (snapshot.failedNodeId !== undefined &&
      snapshot.failedNodeId !== null &&
      typeof snapshot.failedNodeId !== 'string') ||
    (snapshot.completedNodeCount !== undefined &&
      (!Number.isSafeInteger(snapshot.completedNodeCount) ||
        Number(snapshot.completedNodeCount) < 0)) ||
    (snapshot.partialDraftSaved !== undefined && typeof snapshot.partialDraftSaved !== 'boolean')
  )
    return refuse('snapshot-invalid');
  const saved = snapshot.artifacts.native_chapter_operation;
  const execution = snapshot.artifacts.native_chain_execution;
  if (
    !isPlainObject(saved) ||
    saved.source !== 'chapter-chain' ||
    saved.attempt !== 1 ||
    saved.local !== true ||
    !isPlainObject(saved.operation) ||
    !sameOperation(saved.operation as unknown as PiNativeOperationRef, operation) ||
    typeof saved.invocationKey !== 'string' ||
    (saved.invocationKey !== `chapter:${parentSessionId}` &&
      !saved.invocationKey.startsWith(`chapter:${parentSessionId}:leaf:`)) ||
    !isPlainObject(execution) ||
    execution.version !== 1 ||
    execution.projectPath !== projectPath ||
    execution.parentSessionId !== parentSessionId ||
    execution.executionKey !== saved.invocationKey ||
    !isPlainObject(execution.nodes) ||
    !isPlainObject(execution.loops) ||
    Object.values(execution.loops).some(
      (loop) =>
        !isPlainObject(loop) ||
        typeof loop.from !== 'string' ||
        typeof loop.through !== 'string' ||
        !Number.isSafeInteger(loop.cap) ||
        Number(loop.cap) < 0 ||
        !Number.isSafeInteger(loop.count) ||
        Number(loop.count) < 0 ||
        Number(loop.count) > Number(loop.cap),
    ) ||
    execution.revisionCount !== snapshot.revisionCount ||
    Object.values(execution.nodes).some(
      (node) =>
        !isPlainObject(node) ||
        !Number.isSafeInteger(node.attempt) ||
        Number(node.attempt) < 1 ||
        typeof node.completed !== 'boolean',
    )
  )
    return refuse('snapshot-operation-mismatch');
  return { snapshot, json, hash: canonicalJsonHash(snapshot as Json) };
}

/** The pointer, immutable versions and original qualification share the fenced host transaction. */
export function createNativeChapterCheckpointStore(input: {
  projectPath: string;
  now: () => number;
  qualify: Qualify;
  isLiveRunning?: (
    tx: BetterSqliteTransactionContext,
    parentSessionId: string,
    row: CurrentRow,
    operation: PiNativeOperationRef,
  ) => boolean;
  qualifyExplicitAbortHistory?: (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    parentSessionId: string,
  ) => void;
  qualifyReadonlyFallbackTransition?: (
    tx: BetterSqliteTransactionContext,
    previous: PiNativeOperationRef,
    next: PiNativeOperationRef,
  ) => void;
}) {
  const { projectPath, now, qualify } = input;
  const claims = new WeakMap<
    PiNativeChapterCheckpointClaim,
    { ref: PiNativeChapterCheckpointRef; id: string }
  >();
  const current = (tx: BetterSqliteTransactionContext, parent: string) =>
    tx.getSync<CurrentRow>(
      'SELECT run_id,revision,snapshot_hash,status,claim_id FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
      projectPath,
      parent,
    );
  const refOf = (parentSessionId: string, row: CurrentRow): PiNativeChapterCheckpointRef => ({
    projectPath,
    parentSessionId,
    runId: row.run_id,
    revision: row.revision,
    snapshotHash: row.snapshot_hash,
  });
  const match = (ref: PiNativeChapterCheckpointRef, parent: string, row: CurrentRow) =>
    ref.projectPath === projectPath &&
    ref.parentSessionId === parent &&
    ref.runId === row.run_id &&
    ref.revision === row.revision &&
    ref.snapshotHash === row.snapshot_hash;
  const readVersion = (
    tx: BetterSqliteTransactionContext,
    parent: string,
    row: CurrentRow,
    cancelling = false,
  ) => {
    const version = tx.getSync<VersionRow>(
      'SELECT snapshot_hash,snapshot_json,operation_json,binding_hash,actor,deadline_ms FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
      projectPath,
      parent,
      row.run_id,
      row.revision,
    );
    if (!version) return refuse('version-missing');
    let operation: PiNativeOperationRef, saved: unknown;
    try {
      operation = JSON.parse(version.operation_json) as PiNativeOperationRef;
      saved = JSON.parse(version.snapshot_json);
    } catch {
      return refuse('version-corrupt');
    }
    const parsed = snapshotOf(saved, projectPath, parent, operation);
    const qualified = qualify(tx, operation, cancelling, parent, parsed.snapshot);
    if (
      qualified.actor !== version.actor ||
      qualified.bindingHash !== version.binding_hash ||
      (qualified.deadlineMs ?? null) !== version.deadline_ms
    )
      return refuse('original-changed');
    assertExecution(parsed.snapshot, qualified);
    if (
      parsed.snapshot.runId !== row.run_id ||
      parsed.hash !== row.snapshot_hash ||
      version.snapshot_hash !== row.snapshot_hash
    )
      return refuse('snapshot-hash-mismatch');
    return { operation, qualified, deadlineMs: version.deadline_ms, ...parsed };
  };
  const assertExecution = (
    snapshot: Record<string, unknown>,
    qualified: ChapterCheckpointQualification,
  ) => {
    const artifacts = snapshot.artifacts as Record<string, Record<string, unknown>>;
    if (artifacts.native_chapter_operation.invocationKey !== qualified.invocationKey)
      return refuse('original-locator-mismatch');
    if (qualified.node) {
      const nodes = artifacts.native_chain_execution.nodes as Record<string, { attempt?: number }>;
      const attempt = nodes[qualified.node.id]?.attempt;
      if (!Number.isSafeInteger(attempt) || Number(attempt) < qualified.node.attempt)
        return refuse('original-node-mismatch');
    }
  };
  const readResumableVersion = (
    tx: BetterSqliteTransactionContext,
    parentSessionId: string,
    row: CurrentRow,
  ) => {
    if (row.status === 'consumed') return refuse('consumed');
    if (row.status === 'terminal') return refuse('terminal');
    if (row.status === 'paused') {
      const version = readVersion(tx, parentSessionId, row, false);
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
      if (!input.isLiveRunning) return refuse('not-paused');
      const version = readVersion(tx, parentSessionId, row, false);
      if (
        version.snapshot.status !== 'running' ||
        version.qualified.cancelled ||
        version.qualified.cancelledOwner ||
        version.qualified.capturedCancellation
      ) {
        return refuse('not-paused');
      }
      if (input.isLiveRunning(tx, parentSessionId, row, version.operation))
        return refuse('not-paused');
      return version;
    }
    return refuse('not-paused');
  };
  return {
    /** No claim or work: close only the exact captured, explicitly aborted owner. */
    reconcileCancelled(
      tx: BetterSqliteTransactionContext,
      request: { parentSessionId: string; expectedRunId?: string },
    ): { operation: PiNativeOperationRef; runId: string } | undefined {
      const row = current(tx, request.parentSessionId);
      if (!row || !['running', 'paused', 'terminal'].includes(row.status)) return undefined;
      if (request.expectedRunId !== undefined && request.expectedRunId !== row.run_id)
        return refuse('run-mismatch');
      const saved = readVersion(tx, request.parentSessionId, row, true);
      if (row.status === 'paused') {
        // Only seal non-paused resumable checkpoints (error/aborted) when explicitly cancelled;
        // normal paused checkpoints remain governed by readExplicitAbortHistory / cancelChapterOperation.
        if (
          saved.snapshot.status === 'paused' ||
          (!saved.qualified.cancelled && saved.qualified.cancelledOwner !== true)
        )
          return undefined;
        this.persist(tx, {
          projectPath,
          parentSessionId: request.parentSessionId,
          operation: saved.operation,
          previous: refOf(request.parentSessionId, row),
          snapshot: { ...saved.snapshot, status: 'aborted' },
        });
        return { operation: saved.operation, runId: row.run_id };
      }
      if (saved.qualified.cancelledOwner !== true) return undefined;
      if (row.status === 'terminal')
        return saved.snapshot.status === 'aborted'
          ? { operation: saved.operation, runId: row.run_id }
          : undefined;
      this.persist(tx, {
        projectPath,
        parentSessionId: request.parentSessionId,
        operation: saved.operation,
        previous: refOf(request.parentSessionId, row),
        snapshot: { ...saved.snapshot, status: 'aborted' },
      });
      return { operation: saved.operation, runId: row.run_id };
    },
    /** A proven status-only paused/resumable closeout is history, never a resume/claim grant. */
    readExplicitAbortHistory(
      tx: BetterSqliteTransactionContext,
      request: { projectPath: string; parentSessionId: string; expectedRunId?: string },
    ): PiNativeChapterCheckpoint | undefined {
      if (request.projectPath !== projectPath || !request.parentSessionId)
        return refuse('scope-mismatch');
      const row = current(tx, request.parentSessionId);
      if (!row || row.status !== 'terminal' || row.claim_id !== null) return undefined;
      if (request.expectedRunId !== undefined && request.expectedRunId !== row.run_id)
        return refuse('run-mismatch');
      if (
        !Number.isSafeInteger(row.revision) ||
        row.revision < 2 ||
        !input.qualifyExplicitAbortHistory
      )
        return undefined;
      const saved = readVersion(tx, request.parentSessionId, row, true);
      if (
        saved.snapshot.status !== 'aborted' ||
        !saved.qualified.cancelled ||
        saved.qualified.cancelledOwner
      )
        return undefined;
      const predecessor = tx.getSync<{ snapshot_hash: string }>(
        'SELECT snapshot_hash FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
        projectPath,
        request.parentSessionId,
        row.run_id,
        row.revision - 1,
      );
      if (!predecessor) return refuse('aborted-history-predecessor-missing');
      const previous = readVersion(
        tx,
        request.parentSessionId,
        { ...row, revision: row.revision - 1, snapshot_hash: predecessor.snapshot_hash },
        true,
      );
      const prevResumable =
        previous.snapshot.status === 'paused' ||
        previous.snapshot.status === 'running' ||
        ((previous.snapshot.status === 'error' || previous.snapshot.status === 'aborted') &&
          previous.snapshot.resumable === true);
      const expectedCloseout =
        previous.snapshot.resumable === true
          ? { ...previous.snapshot, status: 'aborted', resumable: false }
          : { ...previous.snapshot, status: 'aborted' };
      if (
        !prevResumable ||
        !sameOperation(previous.operation, saved.operation) ||
        canonicalJsonHash(previous.operation as unknown as Json) !==
          canonicalJsonHash(saved.operation as unknown as Json) ||
        canonicalJsonHash(expectedCloseout as Json) !== saved.hash
      )
        return refuse('aborted-history-closeout-mismatch');
      input.qualifyExplicitAbortHistory(tx, saved.operation, request.parentSessionId);
      return {
        ref: refOf(request.parentSessionId, row),
        operation: saved.operation,
        snapshot: saved.snapshot,
      };
    },
    persist(
      tx: BetterSqliteTransactionContext,
      request: {
        projectPath: string;
        parentSessionId: string;
        operation: PiNativeOperationRef;
        snapshot: unknown;
        previous?: PiNativeChapterCheckpointRef;
        claim?: PiNativeChapterCheckpointClaim;
      },
    ): PiNativeChapterCheckpointRef {
      const { parentSessionId, operation } = request;
      if (
        request.projectPath !== projectPath ||
        operation.projectPath !== projectPath ||
        !parentSessionId
      )
        return refuse('scope-mismatch');
      const parsed = snapshotOf(request.snapshot, projectPath, parentSessionId, operation);
      const statusStr = String(parsed.snapshot.status);
      const cancelling = !['running', 'paused'].includes(statusStr);
      const qualified = qualify(tx, operation, cancelling, parentSessionId, parsed.snapshot);
      assertExecution(parsed.snapshot, qualified);
      const resumableTerminal =
        parsed.snapshot.resumable === true &&
        (statusStr === 'error' || statusStr === 'aborted') &&
        !(qualified.cancelled || qualified.cancelledOwner || qualified.capturedCancellation);
      const terminal = cancelling && !resumableTerminal;
      const pointerStatus = terminal ? 'terminal' : statusStr === 'running' ? 'running' : 'paused';
      if (terminal && !qualified.cancelledOwner && parsed.snapshot.resumable === true) {
        parsed.snapshot.resumable = false;
        parsed.json = JSON.stringify(parsed.snapshot);
        parsed.hash = canonicalJsonHash(parsed.snapshot as Json);
      }
      const row = current(tx, parentSessionId);
      if (qualified.cancelledOwner || qualified.capturedCancellation) {
        if (parsed.snapshot.status !== 'aborted' || !row || row.run_id !== parsed.snapshot.runId)
          return refuse('cancelled-owner-closeout-only');
        if (!qualified.capturedCancellation) {
          const original = readVersion(tx, parentSessionId, row, true);
          if (
            !sameOperation(original.operation, operation) ||
            canonicalJsonHash({ ...original.snapshot, status: 'aborted' } as Json) !== parsed.hash
          )
            return refuse('cancelled-owner-snapshot-changed');
        }
      }
      const claim = request.claim === undefined ? undefined : claims.get(request.claim);
      if (request.claim !== undefined && !claim) return refuse('claim-untrusted');
      if (row) {
        if (
          row.run_id === parsed.snapshot.runId &&
          row.snapshot_hash === parsed.hash &&
          row.status === pointerStatus
        )
          return refOf(request.parentSessionId, row);
        if (row.status === 'consumed') {
          if (!claim || !match(claim.ref, parentSessionId, row) || row.claim_id !== claim.id)
            return refuse('consumed');
          if (
            !sameOperation(readVersion(tx, parentSessionId, row, cancelling).operation, operation)
          )
            return refuse('operation-swapped');
        } else if (row.status === 'running' && row.run_id === parsed.snapshot.runId) {
          if (!request.previous || !match(request.previous, parentSessionId, row))
            return refuse('revision-conflict');
          const previous = readVersion(tx, parentSessionId, row, cancelling);
          if (!sameOperation(previous.operation, operation)) {
            // Only a live, already-qualified readonly fallback can change this
            // running owner's ref. Terminal/cancelled writes retain exact identity.
            if (
              parsed.snapshot.status !== 'running' ||
              qualified.cancelled ||
              previous.qualified.cancelled ||
              qualified.actor !== previous.qualified.actor ||
              qualified.invocationKey !== previous.qualified.invocationKey ||
              !input.qualifyReadonlyFallbackTransition
            )
              return refuse('operation-swapped');
            input.qualifyReadonlyFallbackTransition(tx, previous.operation, request.operation);
          }
        } else if (
          row.status === 'paused' &&
          row.run_id === parsed.snapshot.runId &&
          resumableTerminal
        ) {
          if (!request.previous || !match(request.previous, request.parentSessionId, row))
            return refuse('revision-conflict');
          const previous = readVersion(tx, request.parentSessionId, row, cancelling);
          if (!sameOperation(previous.operation, request.operation))
            return refuse('operation-swapped');
          if (previous.snapshot.status === 'paused' || previous.snapshot.resumable !== true)
            return refuse('active-run-conflict');
        } else if (
          row.status === 'paused' &&
          parsed.snapshot.status === 'aborted' &&
          qualified.cancelled
        ) {
          if (!request.previous || !match(request.previous, request.parentSessionId, row))
            return refuse('revision-conflict');
          if (
            !sameOperation(
              readVersion(tx, request.parentSessionId, row, true).operation,
              request.operation,
            )
          )
            return refuse('operation-swapped');
        } else if (row.status !== 'terminal') return refuse('active-run-conflict');
        else if (
          sameOperation(
            readVersion(tx, request.parentSessionId, row, true).operation,
            request.operation,
          )
        )
          return refuse('terminal');
      } else if (request.previous || claim) return refuse('predecessor-missing');
      const revision = (row?.revision ?? 0) + 1;
      tx.runSync(
        'INSERT INTO closure_pi_chapter_checkpoints(project_path,parent_session_id,run_id,revision,snapshot_hash,snapshot_json,operation_json,binding_hash,actor,deadline_ms,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        projectPath,
        request.parentSessionId,
        parsed.snapshot.runId as string,
        revision,
        parsed.hash,
        parsed.json,
        JSON.stringify(request.operation),
        qualified.bindingHash,
        qualified.actor,
        qualified.deadlineMs ?? null,
        now(),
      );
      tx.runSync(
        'INSERT INTO closure_pi_chapter_current(project_path,parent_session_id,run_id,revision,snapshot_hash,status,claim_id) VALUES(?,?,?,?,?,?,NULL) ON CONFLICT(project_path,parent_session_id) DO UPDATE SET run_id=excluded.run_id,revision=excluded.revision,snapshot_hash=excluded.snapshot_hash,status=excluded.status,claim_id=NULL',
        projectPath,
        request.parentSessionId,
        parsed.snapshot.runId as string,
        revision,
        parsed.hash,
        pointerStatus,
      );
      return {
        projectPath,
        parentSessionId: request.parentSessionId,
        runId: parsed.snapshot.runId as string,
        revision,
        snapshotHash: parsed.hash,
      };
    },
    read(
      tx: BetterSqliteTransactionContext,
      request: {
        projectPath: string;
        parentSessionId: string;
        expectedRunId?: string;
        forCancellation?: true;
      },
    ): PiNativeChapterCheckpoint | undefined {
      if (request.projectPath !== projectPath || !request.parentSessionId)
        return refuse('scope-mismatch');
      const row = current(tx, request.parentSessionId);
      if (!row) return undefined;
      if (request.expectedRunId !== undefined && request.expectedRunId !== row.run_id)
        return refuse('run-mismatch');
      const version = request.forCancellation
        ? readVersion(tx, request.parentSessionId, row, true)
        : readResumableVersion(tx, request.parentSessionId, row);
      return {
        ref: refOf(request.parentSessionId, row),
        operation: version.operation,
        snapshot: version.snapshot,
      };
    },
    consume(
      tx: BetterSqliteTransactionContext,
      ref: PiNativeChapterCheckpointRef,
    ): PiNativeChapterCheckpointClaim {
      if (ref.projectPath !== projectPath) return refuse('scope-mismatch');
      const row = current(tx, ref.parentSessionId);
      if (!row || !match(ref, ref.parentSessionId, row)) return refuse('revision-conflict');
      readResumableVersion(tx, ref.parentSessionId, row);
      const id = randomUUID();
      tx.runSync(
        "UPDATE closure_pi_chapter_current SET status='consumed',claim_id=? WHERE project_path=? AND parent_session_id=?",
        id,
        projectPath,
        ref.parentSessionId,
      );
      // Do not count author waiting/cold time again from this consumption point.
      const abort = new AbortController().signal;
      const claim = Object.freeze({ kind: 'native-chapter-checkpoint-claim' as const, abort });
      claims.set(claim, { ref: Object.freeze({ ...ref }), id });
      return claim;
    },
  };
}
