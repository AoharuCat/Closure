import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  findLatestChapterHistoryInTx,
  sameCheckpointProjectPath,
  type ChapterCurrentRow,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpointRecovery';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  isTerminalUnresumableChapterErrorMessage,
  type NativeDialoguePorts,
  type PiNativeOperationRef,
  type RunChapterChainSummary,
} from '@closure/shared-contracts';

export function isTerminalUnrecoverableChapterErrorSnapshot(snapshot: unknown): boolean {
  if (!isPlainObject(snapshot) || snapshot.status !== 'error') return false;
  if (snapshot.resumable !== true) return true;
  if (isTerminalUnresumableChapterErrorMessage(snapshot.error)) return true;
  if (!Array.isArray(snapshot.errors)) return false;
  return snapshot.errors.some((entry) => isTerminalUnresumableChapterErrorMessage(entry));
}

export function formatTerminalChapterErrorRefusal(errors?: unknown): string {
  const details = Array.isArray(errors)
    ? errors
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .slice(0, 2)
        .join('；')
    : '';
  return details
    ? `chapter_chain_terminal_error: 该写章任务因错误已终止，无法继续续跑（${details}）。请重新发起写章。`
    : 'chapter_chain_terminal_error: 该写章任务因错误已终止，无法继续续跑，请重新发起写章。';
}

export async function refuseTerminalErrorSnapshotResume(input: {
  projectPath: string;
  sessionId: string;
  action: string;
  snap:
    | {
        status: string;
        runId: string;
        resumable?: boolean;
        escalatePause?: boolean;
        currentNodeId?: string | null;
        completedNodes?: unknown;
        artifacts?: unknown;
        errors?: unknown;
      }
    | undefined;
  ports: Pick<
    NativeDialoguePorts,
    'readNativeChapterCheckpoint' | 'persistNativeChapterCheckpoint'
  >;
  clearChainSnapshot: () => void;
  emitSentinel: (status: 'error' | 'aborted') => void;
  logger: {
    warn: (meta: Record<string, unknown>, msg: string) => void;
    info: (meta: Record<string, unknown>, msg: string) => void;
  };
}): Promise<RunChapterChainSummary | undefined> {
  const { snap, action, ports, projectPath, sessionId, logger } = input;
  if (!snap || !Array.isArray(snap.completedNodes) || !isPlainObject(snap.artifacts)) {
    logger.warn(
      { projectPath, sessionId, action },
      'closure:resume-chapter-chain: no paused chain to resume (chainSnapshot absent) → error',
    );
    return { status: 'error', errors: ['no paused chain to resume (chainSnapshot absent)'] };
  }
  if (
    snap.status === 'error' &&
    (action !== 'continue' || isTerminalUnrecoverableChapterErrorSnapshot(snap))
  ) {
    if (
      isTerminalUnrecoverableChapterErrorSnapshot(snap) &&
      ports.readNativeChapterCheckpoint &&
      ports.persistNativeChapterCheckpoint
    ) {
      try {
        const saved = await ports.readNativeChapterCheckpoint({
          projectPath,
          parentSessionId: sessionId,
          expectedRunId: snap.runId,
          forCancellation: true,
        });
        if (saved && isPlainObject(saved.snapshot) && saved.snapshot.status === 'error') {
          await ports.persistNativeChapterCheckpoint({
            projectPath,
            parentSessionId: sessionId,
            operation: saved.operation,
            previous: saved.ref,
            snapshot: { ...saved.snapshot, resumable: false },
          });
        }
      } catch (sealErr) {
        logger.warn(
          {
            err: sealErr instanceof Error ? sealErr.message : String(sealErr),
            projectPath,
            sessionId,
            runId: snap.runId,
          },
          'closure:resume-chapter-chain: best-effort terminal error checkpoint seal skipped',
        );
      }
    }
    input.clearChainSnapshot();
    input.emitSentinel('error');
    return {
      status: 'error',
      runId: snap.runId,
      errors: [formatTerminalChapterErrorRefusal(snap.errors)],
    };
  }
  const isLegacyVerdictPause =
    snap.status === 'paused' &&
    snap.escalatePause !== true &&
    snap.currentNodeId === 'route-agent' &&
    Object.prototype.hasOwnProperty.call(snap.artifacts, 'chapter_accept');
  if (isLegacyVerdictPause) {
    input.clearChainSnapshot();
    logger.info(
      { projectPath, sessionId, action, currentNodeId: snap.currentNodeId },
      'closure:resume-chapter-chain: legacy verdict pause → snapshot discarded + rerun prompt（旧停点废弃拦截）',
    );
    input.emitSentinel('aborted');
    return {
      status: 'error',
      errors: [
        '该暂停链停在旧 verdict 停点（链流程重排后已退役）——快照已废弃，请重新发起写章（write_chapter / run-chapter-chain）生成新链。',
      ],
    };
  }
  return undefined;
}

export async function tryHandleTerminalCheckpointResumeError(input: {
  message: string;
  projectPath: string;
  sessionId: string;
  expectedRunId?: string;
  ports: Pick<NativeDialoguePorts, 'readNativeChapterCheckpoint'>;
  clearChainSnapshot: () => void;
  emitErrorSentinel: () => void;
}): Promise<RunChapterChainSummary | undefined> {
  const { message, projectPath, sessionId, expectedRunId, ports } = input;
  if (message.includes('native-chapter-checkpoint-terminal')) {
    input.clearChainSnapshot();
    input.emitErrorSentinel();
    return {
      status: 'error',
      ...(expectedRunId ? { runId: expectedRunId } : {}),
      errors: [formatTerminalChapterErrorRefusal(['native-chapter-checkpoint-terminal'])],
    };
  }
  if (
    !message.includes('native-chapter-checkpoint-not-paused') ||
    !ports.readNativeChapterCheckpoint
  ) {
    return undefined;
  }
  try {
    const saved = await ports.readNativeChapterCheckpoint({
      projectPath,
      parentSessionId: sessionId,
      expectedRunId,
      forCancellation: true,
    });
    const savedSnap = saved && isPlainObject(saved.snapshot) ? saved.snapshot : undefined;
    if (savedSnap?.status !== 'error') return undefined;
    input.clearChainSnapshot();
    input.emitErrorSentinel();
    return {
      status: 'error',
      ...(typeof savedSnap.runId === 'string' ? { runId: savedSnap.runId } : {}),
      errors: [
        formatTerminalChapterErrorRefusal(
          Array.isArray(savedSnap.errors) && savedSnap.errors.length > 0
            ? savedSnap.errors
            : ['native-chapter-checkpoint-not-paused'],
        ),
      ],
    };
  } catch {
    return undefined;
  }
}

export function assertNoPresentationOnlyPauseInTx(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  refuse: (code: string) => never,
): void {
  const count = tx.getSync<{ n: number }>(
    'SELECT count(*) AS n FROM (SELECT id FROM entries WHERE conversation_id=? LIMIT 32769)',
    Number(conversationId),
  );
  if (!count || count.n > 32768) refuse('native-chapter-checkpoint-history-window-unsupported');
  let pause: unknown;
  try {
    pause = tx.getSync(
      "SELECT 1 FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.tool-result' AND json_extract(record,'$.model[0].toolName')='write_chapter' AND json_extract(record,'$.model[0].details.summary.status')='paused' LIMIT 1",
      Number(conversationId),
    );
  } catch {
    refuse('native-chapter-checkpoint-history-corrupt');
  }
  if (pause) refuse('native-chapter-checkpoint-presentation-only');
}

export interface AuthorAbortCheckpointRecoveryTxResult {
  readonly sealed: boolean;
  readonly runId?: string;
  readonly alreadySealed?: boolean;
  readonly priorOperation?: PiNativeOperationRef;
  readonly childConversationId?: string;
}

/**
 * Explicit author-abort recovery inside the host SQLite transaction:
 * seals `closure_pi_chapter_current` to `status='terminal'` with an auditable tombstone when
 * the pointer is missing behind historical rows, corrupt/unreadable, or stuck in a terminal/error
 * state, while leaving genuinely healthy `completed` / cleanly-aborted checkpoints untouched.
 */
export function recoverChapterCheckpointOnAuthorAbortInTx(input: {
  readonly tx: BetterSqliteTransactionContext;
  readonly projectPath: string;
  readonly parentSessionId: string;
  readonly actor: string;
  readonly now: () => number;
  readonly expectedRunId?: string;
  readonly reason?: string;
  readonly cancelFailed?: boolean;
  readonly chapterCheckpoints: {
    findCurrent(
      tx: BetterSqliteTransactionContext,
      parentSessionId: string,
    ): ChapterCurrentRow | undefined;
    isAuthorAbortRecovery(
      tx: BetterSqliteTransactionContext,
      parentSessionId: string,
      row?: ChapterCurrentRow,
    ): boolean;
    read(
      tx: BetterSqliteTransactionContext,
      request: {
        projectPath: string;
        parentSessionId: string;
        expectedRunId?: string;
        forCancellation?: true;
      },
    ): { operation: PiNativeOperationRef; snapshot: unknown } | undefined;
    readExplicitAbortHistory(
      tx: BetterSqliteTransactionContext,
      request: {
        projectPath: string;
        parentSessionId: string;
        expectedRunId?: string;
      },
    ): { operation: PiNativeOperationRef; snapshot: unknown } | undefined;
    sealAuthorAbortRecovery(
      tx: BetterSqliteTransactionContext,
      request: {
        readonly parentSessionId: string;
        readonly actor: string;
        readonly reason: string;
      },
    ): {
      readonly runId: string;
      readonly revision: number;
      readonly snapshotHash: string;
      readonly priorOperation?: PiNativeOperationRef;
    };
  };
}): AuthorAbortCheckpointRecoveryTxResult {
  const { tx, projectPath, parentSessionId, actor, now, expectedRunId, chapterCheckpoints } = input;
  const matchingCurrentRows = tx
    .allSync<ChapterCurrentRow>(
      'SELECT project_path,run_id,revision,snapshot_hash,status,claim_id FROM closure_pi_chapter_current WHERE parent_session_id=?',
      parentSessionId,
    )
    .filter((candidate) => sameCheckpointProjectPath(candidate.project_path, projectPath));
  let row: ChapterCurrentRow | undefined;
  let duplicateCurrentConflict = matchingCurrentRows.length > 1;
  if (!duplicateCurrentConflict) {
    try {
      row = chapterCheckpoints.findCurrent(tx, parentSessionId);
    } catch (err) {
      if (err instanceof Error && err.message === 'native-chapter-checkpoint-current-unavailable') {
        duplicateCurrentConflict = true;
      } else {
        throw err;
      }
    }
  }
  let shouldSeal = false;
  let sealReason = input.reason ?? 'author-abort-recovery';

  if (duplicateCurrentConflict) {
    shouldSeal = true;
    sealReason = input.reason ?? 'author-abort-duplicate-current-rows';
  } else if (!row) {
    const history = findLatestChapterHistoryInTx(tx, projectPath, parentSessionId);
    if (!history) return { sealed: false };
    shouldSeal = true;
    sealReason = input.reason ?? 'author-abort-missing-current';
  } else {
    if (chapterCheckpoints.isAuthorAbortRecovery(tx, parentSessionId, row)) {
      return { sealed: true, alreadySealed: true, runId: row.run_id };
    }
    const runIdMismatch = expectedRunId !== undefined && expectedRunId !== row.run_id;
    let readableSnapshotStatus: string | undefined;
    let readFailed = false;
    try {
      const saved = chapterCheckpoints.read(tx, {
        projectPath,
        parentSessionId,
        forCancellation: true,
      });
      readableSnapshotStatus =
        isPlainObject(saved?.snapshot) && typeof saved.snapshot.status === 'string'
          ? saved.snapshot.status
          : undefined;
    } catch {
      readFailed = true;
    }
    if (readFailed) {
      shouldSeal = true;
      sealReason = input.reason ?? 'author-abort-corrupt-checkpoint';
    } else if (row.status === 'terminal') {
      if (readableSnapshotStatus === 'completed') return { sealed: false };
      if (readableSnapshotStatus === 'aborted' && !input.cancelFailed) {
        let acceptedExplicitAbort = false;
        try {
          acceptedExplicitAbort = Boolean(
            chapterCheckpoints.readExplicitAbortHistory(tx, {
              projectPath,
              parentSessionId,
            }),
          );
        } catch {
          acceptedExplicitAbort = false;
        }
        if (acceptedExplicitAbort) return { sealed: false };
      }
      shouldSeal = true;
      sealReason = input.reason ?? `author-abort-terminal-${readableSnapshotStatus ?? 'unknown'}`;
    } else if (runIdMismatch) {
      // Refuse to clobber a healthy, readable active checkpoint belonging to a different run.
      return { sealed: false };
    } else {
      shouldSeal = true;
      sealReason = input.reason ?? `author-abort-unsealed-${row.status}`;
    }
  }

  if (!shouldSeal) return { sealed: false };
  const sealed = chapterCheckpoints.sealAuthorAbortRecovery(tx, {
    parentSessionId,
    actor,
    reason: sealReason,
  });
  let childConversationId: string | undefined;
  if (sealed.priorOperation && sealed.priorOperation.sessionId !== parentSessionId) {
    try {
      const childMap = tx.getSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('child','oneshot')",
        sealed.priorOperation.projectPath,
        sealed.priorOperation.sessionId,
      );
      if (childMap?.conversation_id) {
        childConversationId = childMap.conversation_id;
        tx.runSync(
          `UPDATE closure_pi_authority
           SET cancelled = 1, cancel_generation = cancel_generation + 1,
               input_revision = input_revision + 1, basis_epoch = basis_epoch + 1, updated_at_ms = ?
           WHERE scope = 'conversation' AND scope_id = ? AND cancelled = 0`,
          now(),
          childConversationId,
        );
      }
    } catch {
      // Best-effort child authority cancellation during explicit author-abort recovery.
    }
  }
  return {
    sealed: true,
    runId: sealed.runId,
    ...(sealed.priorOperation ? { priorOperation: sealed.priorOperation } : {}),
    ...(childConversationId ? { childConversationId } : {}),
  };
}

export async function executeAuthorAbortChapterChainWithRecovery(input: {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly expectedRunId?: string;
  readonly cancelChapterOperation: (
    sessionId: string,
    projectPath: string,
    expectedRunId?: string,
  ) => Promise<void>;
  readonly clearChainSnapshot: (sessionId: string) => boolean;
  readonly recoverCheckpoint?: (req: {
    projectPath: string;
    parentSessionId: string;
    expectedRunId?: string;
    reason?: string;
    cancelFailed?: boolean;
  }) => Promise<{ readonly sealed: boolean; readonly runId?: string }>;
  readonly emitAbortedSentinel: () => void;
  readonly logger: {
    info: (meta: Record<string, unknown>, msg: string) => void;
    warn: (meta: Record<string, unknown>, msg: string) => void;
  };
}): Promise<RunChapterChainSummary> {
  const { projectPath, sessionId, expectedRunId, logger } = input;
  let cancelError: unknown;
  try {
    await input.cancelChapterOperation(sessionId, projectPath, expectedRunId);
  } catch (err) {
    cancelError = err;
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath, sessionId },
      'closure:resume-chapter-chain: cancelChapterOperation threw during abort → trying author-abort checkpoint recovery',
    );
  }
  const cleared = input.clearChainSnapshot(sessionId);
  let recovered: { readonly sealed: boolean; readonly runId?: string } = { sealed: false };
  if (input.recoverCheckpoint) {
    try {
      recovered = await input.recoverCheckpoint({
        projectPath,
        parentSessionId: sessionId,
        ...(expectedRunId !== undefined ? { expectedRunId } : {}),
        ...(cancelError !== undefined
          ? {
              cancelFailed: true,
              reason: cancelError instanceof Error ? cancelError.message : String(cancelError),
            }
          : {}),
      });
    } catch (recErr) {
      logger.warn(
        { err: recErr instanceof Error ? recErr.message : String(recErr), projectPath, sessionId },
        'closure:resume-chapter-chain: author-abort checkpoint recovery skipped',
      );
    }
  }
  if (!cleared && !recovered.sealed && cancelError !== undefined) {
    throw cancelError;
  }
  logger.info(
    { projectPath, sessionId, hadSnapshot: cleared, recoveredSealed: recovered.sealed },
    'closure:resume-chapter-chain: abort → chainSnapshot cleared',
  );
  if (cleared || recovered.sealed) {
    input.emitAbortedSentinel();
  }
  return {
    status: 'aborted',
    ...(recovered.runId ? { runId: recovered.runId } : {}),
    errors: cleared || recovered.sealed ? [] : ['no paused chain to abort (chainSnapshot absent)'],
  };
}
