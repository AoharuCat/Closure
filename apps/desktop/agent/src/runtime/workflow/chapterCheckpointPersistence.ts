import { getSession, loadSession } from '../../agent/session';
import { logger } from '../../logger';
import { getDurableRunBridge } from '../durableRunBridge';
import { createNativeChapterOperation } from '../../nodes/native-chapter-operation';
import { type CheckpointStage, type RunSnapshot } from '../../contracts/run';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChapterCheckpointPersistence(ctx: WorkflowRuntimeContext) {
  const {
    runState,
    nativeDialogue,
    chapterOperations,
    chapterCheckpointRefs,
    chapterCheckpointClaims,
  } = ctx;

  const prePersistedRunningRuns = new Map<string, { runId: string; abort?: AbortSignal }>();

  const persistChainSnapshot = (
    sessionId: string,
    stage: CheckpointStage,
    snapshot: RunSnapshot,
  ): void => {
    logger.debug(
      { sessionId, stage, status: snapshot.status, nodeId: snapshot.currentNodeId },
      'chain checkpoint persisted',
    );
    runState.setChainSnapshot(sessionId, snapshot);
  };

  const persistDurableChainCheckpoint = async (
    parentSessionId: string,
    stage: CheckpointStage,
    snapshot: RunSnapshot,
    childSessionId?: string,
  ): Promise<void> => {
    if (nativeDialogue?.persistNativeChapterCheckpoint) {
      const operation = chapterOperations.get(parentSessionId);
      const session =
        getSession(parentSessionId) ??
        (operation ? loadSession(parentSessionId, operation.projectPath) : undefined);
      if (!session || !operation || session.projectPath !== operation.projectPath)
        throw new Error('native-chapter-operation:checkpoint-context-unavailable');
      const closingRun = !['running', 'paused'].includes(snapshot.status);
      const ref = await operation.checkpointOperation(closingRun);
      if (!ref) {
        if (
          snapshot.status !== 'paused' &&
          !chapterCheckpointRefs.has(parentSessionId) &&
          !chapterCheckpointClaims.has(parentSessionId)
        )
          return;
        throw new Error('native-chapter-operation:checkpoint-original-unavailable');
      }
      const claim = chapterCheckpointClaims.get(parentSessionId);
      const checkpoint = await nativeDialogue.persistNativeChapterCheckpoint({
        projectPath: session.projectPath,
        parentSessionId,
        operation: ref,
        snapshot,
        previous: chapterCheckpointRefs.get(parentSessionId),
        claim,
      });
      chapterCheckpointRefs.set(parentSessionId, checkpoint);
      if (claim) chapterCheckpointClaims.delete(parentSessionId);
      return;
    }
    const bridge = getDurableRunBridge();
    if (!bridge) return;
    const projectPath =
      getSession(parentSessionId)?.projectPath ??
      bridge.resolveSessionProjectScope?.(parentSessionId);
    if (!projectPath) {
      logger.warn(
        { sessionId: parentSessionId, stage },
        'durable chain checkpoint skipped: session not resolvable via memory or bridge (evicted?) — durability for this chain segment is lost until next checkpoint',
      );
      return;
    }
    try {
      await bridge.persistChainCheckpoint({
        projectPath,
        parentSessionId,
        ...(childSessionId ? { childSessionId } : {}),
        stage,
        status: snapshot.status,
        snapshot,
      });
    } catch (err) {
      logger.warn(
        {
          sessionId: parentSessionId,
          stage,
          err: err instanceof Error ? err.message : String(err),
        },
        'durable chain checkpoint persist failed (chain continues; effects stay hard-stopped at gateway intent)',
      );
    }
  };

  const loadChapterSnapshot = async (
    sessionId: string,
    projectPath: string,
    expectedRunId?: string,
    forCancellation = false,
  ): Promise<RunSnapshot | undefined> => {
    const session = getSession(sessionId) ?? loadSession(sessionId, projectPath);
    if (!session || session.projectPath !== projectPath)
      throw new Error('native-chapter-operation:session-project-conflict');
    const cached = runState.getChainSnapshot(sessionId);
    if (nativeDialogue?.readNativeChapterCheckpoint) {
      const checkpoint = await nativeDialogue.readNativeChapterCheckpoint({
        projectPath,
        parentSessionId: sessionId,
        expectedRunId,
        ...(forCancellation ? { forCancellation: true as const } : {}),
      });
      if (!checkpoint) return undefined;
      if (!forCancellation && expectedRunId === undefined && !cached)
        throw new Error('native-chapter-checkpoint-expected-run-required');
      const snapshot = checkpoint.snapshot as RunSnapshot;
      chapterCheckpointRefs.set(sessionId, checkpoint.ref);
      runState.setChainSnapshot(sessionId, snapshot);
      return snapshot;
    }
    if (cached) {
      if (expectedRunId !== undefined && cached.runId !== expectedRunId)
        throw new Error('native-chapter-checkpoint-run-mismatch');
      return cached;
    }
    if (nativeDialogue) throw new Error('native-chapter-checkpoint-ports-unavailable');
    const snapshot = await getDurableRunBridge()?.loadChainSnapshotForResume({
      projectPath,
      parentSessionId: sessionId,
    });
    if (snapshot && expectedRunId !== undefined && snapshot.runId !== expectedRunId)
      throw new Error('native-chapter-checkpoint-run-mismatch');
    if (snapshot) runState.setChainSnapshot(sessionId, snapshot);
    return snapshot ?? undefined;
  };

  const claimChapterSnapshot = async (
    sessionId: string,
    projectPath: string,
    expectedRunId?: string,
  ): Promise<void> => {
    if (!nativeDialogue?.consumeNativeChapterCheckpoint) return;
    const cached = runState.getChainSnapshot(sessionId);
    if (chapterCheckpointClaims.has(sessionId)) {
      if (!cached || (expectedRunId !== undefined && cached.runId !== expectedRunId))
        throw new Error('native-chapter-checkpoint-run-mismatch');
      return;
    }
    const snapshot = await loadChapterSnapshot(sessionId, projectPath, expectedRunId);
    const checkpoint = chapterCheckpointRefs.get(sessionId);
    if (!snapshot || !checkpoint) throw new Error('native-chapter-checkpoint-unavailable');
    const operation = createNativeChapterOperation({
      ports: nativeDialogue,
      projectPath,
      parentSessionId: sessionId,
      artifacts: snapshot.artifacts,
      resuming: true,
    });
    await operation.checkpointOperation();
    const claim = await nativeDialogue.consumeNativeChapterCheckpoint({ checkpoint });
    operation.bindCheckpointAbort(claim.abort);
    chapterOperations.set(sessionId, operation);
    chapterCheckpointClaims.set(sessionId, claim);
  };

  const persistClaimedRunningSnapshot = async (
    sessionId: string,
    snapshot: RunSnapshot,
  ): Promise<void> => {
    const claim = chapterCheckpointClaims.get(sessionId);
    if (nativeDialogue?.persistNativeChapterCheckpoint && !claim) {
      throw new Error('native-chapter-checkpoint-claim-required');
    }
    const runningSnap: RunSnapshot = { ...snapshot, status: 'running' };
    await persistDurableChainCheckpoint(sessionId, 'final', runningSnap);
    persistChainSnapshot(sessionId, 'final', runningSnap);
    prePersistedRunningRuns.set(sessionId, {
      runId: runningSnap.runId,
      ...(claim ? { abort: claim.abort } : {}),
    });
  };

  const consumePrePersistedRunning = (
    sessionId: string,
    runId: string | undefined,
  ): { runId: string; abort?: AbortSignal } | undefined => {
    const entry = prePersistedRunningRuns.get(sessionId);
    if (!runId || !entry || entry.runId !== runId) return undefined;
    prePersistedRunningRuns.delete(sessionId);
    return entry;
  };

  const clearPrePersistedRunning = (sessionId: string): void => {
    prePersistedRunningRuns.delete(sessionId);
  };

  const releaseChapterSnapshotClaim = async (
    sessionId: string,
    options?: { readonly rollbackClaim?: boolean },
  ): Promise<void> => {
    const claim = chapterCheckpointClaims.get(sessionId);
    const ref = chapterCheckpointRefs.get(sessionId);
    try {
      if (claim && nativeDialogue?.releaseNativeChapterCheckpointClaim) {
        const projectPath =
          ref?.projectPath ??
          chapterOperations.get(sessionId)?.projectPath ??
          getSession(sessionId)?.projectPath;
        if (projectPath) {
          try {
            await nativeDialogue.releaseNativeChapterCheckpointClaim({
              projectPath,
              parentSessionId: sessionId,
              claim,
              ...(options?.rollbackClaim === false ? { memoryOnly: true as const } : {}),
            });
          } catch (err) {
            logger.error(
              {
                sessionId,
                projectPath,
                err: err instanceof Error ? err.message : String(err),
              },
              'failed to release native chapter checkpoint claim',
            );
          }
        }
      }
    } finally {
      chapterCheckpointClaims.delete(sessionId);
      clearPrePersistedRunning(sessionId);
    }
  };

  const sealDurableChainRun = async (parentSessionId: string, status: string): Promise<void> => {
    const bridge = getDurableRunBridge();
    if (!bridge) return;
    const projectPath =
      getSession(parentSessionId)?.projectPath ??
      bridge.resolveSessionProjectScope?.(parentSessionId);
    if (!projectPath) {
      logger.warn(
        { sessionId: parentSessionId, status },
        'durable chain seal skipped: session not resolvable via memory or bridge (evicted?) — run stays open for recovery paths',
      );
      return;
    }
    const sealed =
      status === 'completed' ? 'completed' : status === 'aborted' ? 'cancelled' : 'failed';
    try {
      await bridge.sealChainRun({ projectPath, parentSessionId, status: sealed });
    } catch (err) {
      logger.warn(
        {
          sessionId: parentSessionId,
          status: sealed,
          err: err instanceof Error ? err.message : String(err),
        },
        'durable chain run seal failed (run left open — recovery paths still apply)',
      );
    }
  };

  return {
    persistChainSnapshot,
    persistDurableChainCheckpoint,
    loadChapterSnapshot,
    claimChapterSnapshot,
    persistClaimedRunningSnapshot,
    consumePrePersistedRunning,
    clearPrePersistedRunning,
    releaseChapterSnapshotClaim,
    sealDurableChainRun,
  };
}

export type ChapterCheckpointPersistence = ReturnType<typeof createChapterCheckpointPersistence>;
