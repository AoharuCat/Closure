import {
  currentChainNodeScope,
  currentNativeChapterOperation,
  isAuthorizedDirectWriteMode,
  type SessionPermissionMode,
} from '@closure/desktop-agent';
import type { ChapterAcceptArtifact, NativeDialoguePorts } from '@closure/shared-contracts';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  isPostWriteDerivedNodeId,
  resolveExpectedPostWriteNodeId,
} from '../runtime/piDurable/nativeOperationManifest';

export interface ChapterSummaryQualifierInput {
  readonly projectDir: string;
  readonly sessionId: string;
  readonly params: Record<string, unknown>;
  readonly abort: AbortSignal;
  readonly nativeTurnReference?: {
    readonly sessionId?: string;
    readonly originalRequestId: string;
    readonly toolOccurrence?: unknown;
  };
  readonly nativeDialoguePorts: NativeDialoguePorts;
}

export interface ChapterSummaryQualifierResult {
  readonly origin: string;
  readonly authoritySessionId: string;
  readonly qualify: () => Promise<void>;
}

function throwIfAborted(abort: AbortSignal): void {
  if (abort.aborted) {
    throw abort.reason instanceof Error
      ? abort.reason
      : new DOMException('tool execution aborted', 'AbortError');
  }
}

/**
 * Resolves the effective permissionMode during `closure:resume-chapter-chain` after native
 * Workbench `execution` authority has already been verified. Never elevates readonly sessions
 * or 00000 showcase sandbox targets; syncs cold-restarted in-memory session state when safe.
 */
export function resolvePausedStageForNodeId(
  nodeId: string | null | undefined,
): 'brief' | 'draft' | 'final' | 'revision-guard' | undefined {
  if (nodeId === 'draft-writer-agent' || nodeId === 'draft-write') return 'draft';
  if (nodeId === 'brief-reviewer-node') return 'brief';
  if (nodeId === 'route-agent' || nodeId === 'route-decide') return 'final';
  if (nodeId === 'revision-guard-agent' || nodeId === 'revision-guard') return 'revision-guard';
  return undefined;
}

export function resolveResumeEffectivePermissionMode<
  TSession extends {
    readonly permissionMode?: SessionPermissionMode;
    readonly capabilityMode?: string;
  },
>(
  projectPath: string,
  sessionId: string,
  runtime: {
    getSession(id: string, projectPath?: string): TSession | undefined;
    setSessionPermissionMode?: (id: string, mode: SessionPermissionMode) => unknown;
  },
): { readonly session: TSession | undefined; readonly permissionMode: SessionPermissionMode } {
  const session = runtime.getSession(sessionId, projectPath);
  const isReadonlySession =
    session?.permissionMode === 'readonly' || session?.capabilityMode === 'readonly';
  const permissionMode: SessionPermissionMode = isReadonlySession
    ? 'readonly'
    : isShowcaseSandboxTarget(projectPath)
      ? (session?.permissionMode ?? 'discussion')
      : session?.permissionMode && isAuthorizedDirectWriteMode(session.permissionMode)
        ? session.permissionMode
        : 'execution';
  if (
    session &&
    permissionMode === 'execution' &&
    session.permissionMode !== 'execution' &&
    typeof runtime.setSessionPermissionMode === 'function'
  ) {
    runtime.setSessionPermissionMode(sessionId, 'execution');
  }
  return { session, permissionMode };
}

/**
 * Builds the Fail-Closed qualifier for `materialize_chapter_summary` when called without a live
 * parent `toolOccurrence` (both `manual-chapter` and resumed `ordinary-chapter` chains).
 */
export async function createChapterSummaryQualifier(
  input: ChapterSummaryQualifierInput,
): Promise<ChapterSummaryQualifierResult> {
  const { projectDir, sessionId, params, abort, nativeTurnReference, nativeDialoguePorts } = input;
  const operation = currentNativeChapterOperation();
  const scope = currentChainNodeScope();
  const execution = scope?.nativeExecution;
  const summaryNodeId = scope?.chainNodeId;
  if (
    !operation ||
    !scope ||
    !execution ||
    !isPostWriteDerivedNodeId('materialize_chapter_summary', summaryNodeId) ||
    execution.nodeId !== summaryNodeId ||
    scope.projectPath !== projectDir ||
    operation.projectPath !== projectDir ||
    scope.parentSessionId !== sessionId ||
    execution.runId !== operation.executionKey ||
    !scope.chainRunId ||
    !Number.isSafeInteger(execution.attempt) ||
    execution.attempt < 1
  )
    throw new Error('workbench-summary-current-chain-required');

  const matchesSummaryNodeMode = (artifacts: Record<string, unknown>): boolean =>
    resolveExpectedPostWriteNodeId('materialize_chapter_summary', artifacts) === summaryNodeId;

  const runId = scope.chainRunId;
  const attempt = execution.attempt;
  const original = await operation.checkpointOperation();
  if (!original || original.projectPath !== projectDir)
    throw new Error('workbench-summary-original-required');

  const { nativeSourceHash } = await import('../runtime/piDurable/nativeOperationTool');
  const assertCurrentChainNode = async () => {
    throwIfAborted(abort);
    if (
      currentNativeChapterOperation() !== operation ||
      currentChainNodeScope() !== scope ||
      scope.chainRunId !== runId ||
      scope.nativeExecution?.attempt !== attempt ||
      scope.nativeExecution.runId !== operation.executionKey ||
      scope.nativeExecution.nodeId !== summaryNodeId
    )
      throw new Error('workbench-summary-current-chain-changed');
    const actual = await operation.checkpointOperation();
    if (nativeSourceHash(actual) !== nativeSourceHash(original))
      throw new Error('workbench-summary-original-changed');
  };

  let resolvedOrigin = nativeTurnReference?.originalRequestId;
  let resolvedAuthoritySessionId = sessionId;
  let qualify: () => Promise<void>;

  if (original.sessionId === sessionId) {
    if (
      !nativeDialoguePorts.readNativeManualChapter ||
      !nativeDialoguePorts.readNativeChapterCheckpoint ||
      !nativeDialoguePorts.readNativeManualChapterLanding
    )
      throw new Error('workbench-summary-current-chain-required');
    if (
      resolvedOrigin !== original.originalRequestId ||
      nativeTurnReference?.sessionId !== sessionId
    )
      throw new Error('workbench-summary-original-required');
    const { withNativeReadonlySnapshot } = await import(
      '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot'
    );
    qualify = async () => {
      await assertCurrentChainNode();
      const manual = await nativeDialoguePorts.readNativeManualChapter!({ operation: original });
      if (
        manual.cancelled ||
        manual.result ||
        manual.author.operation.projectPath !== projectDir ||
        manual.author.operation.sessionId !== sessionId ||
        manual.author.operation.originalRequestId !== resolvedOrigin ||
        params.episodeId !== manual.request.episodeId
      )
        throw new Error('workbench-summary-manual-original-required');
      const checkpoint = await nativeDialoguePorts.readNativeChapterCheckpoint!({
        projectPath: projectDir,
        parentSessionId: sessionId,
        forCancellation: true,
      });
      const snapshot = checkpoint?.snapshot as
        | {
            runId: string;
            status: string;
            currentNodeId: string | null;
            artifacts: Record<string, unknown>;
          }
        | undefined;
      const candidate = snapshot?.artifacts.chapter_accept as ChapterAcceptArtifact | undefined;
      const landing = snapshot?.artifacts.native_manual_pre_extraction_landing as
        | { candidate?: unknown; result?: { metadata?: { type?: string; applied?: boolean } } }
        | undefined;
      const native = snapshot?.artifacts.native_chain_execution as
        | {
            executionKey: string;
            parentSessionId: string;
            nodes: Record<string, { attempt: number; completed: boolean }>;
          }
        | undefined;
      const previous = native?.nodes[summaryNodeId];
      const stopped = snapshot?.currentNodeId;
      const isRetryableSummaryStop =
        summaryNodeId === 'post-write-settle'
          ? stopped === 'post-write-settle'
          : stopped === 'world-merge-node' || stopped === 'chapter-summary-node';
      const retry =
        !!checkpoint &&
        snapshot?.status === 'paused' &&
        runId !== snapshot.runId &&
        isRetryableSummaryStop &&
        native?.nodes[stopped!]?.completed === false &&
        withNativeReadonlySnapshot(projectDir, (tx) => {
          const row = tx.getSync<{
            status: string;
            claim_id: string | null;
            run_id: string;
            revision: number;
            snapshot_hash: string;
          }>(
            'SELECT status,claim_id,run_id,revision,snapshot_hash FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
            projectDir,
            sessionId,
          );
          return (
            row?.status === 'consumed' &&
            !!row.claim_id &&
            row.run_id === checkpoint.ref.runId &&
            row.revision === checkpoint.ref.revision &&
            row.snapshot_hash === checkpoint.ref.snapshotHash
          );
        });
      const resumedFromBodyRun =
        !!checkpoint &&
        !!candidate &&
        snapshot?.status === 'running' &&
        snapshot.runId === runId &&
        candidate.runId !== snapshot.runId &&
        (native?.nodes['route-agent']?.completed === true ||
          native?.nodes['route-decide']?.completed === true) &&
        withNativeReadonlySnapshot(projectDir, (tx) => {
          const prior = tx.getSync<{ operation_json: string }>(
            'SELECT operation_json FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? ORDER BY revision DESC LIMIT 1',
            projectDir,
            sessionId,
            candidate.runId,
          );
          return (
            !!prior &&
            nativeSourceHash(JSON.parse(prior.operation_json)) === nativeSourceHash(original)
          );
        });
      if (
        !checkpoint ||
        !snapshot ||
        !candidate ||
        !native ||
        !matchesSummaryNodeMode(snapshot.artifacts) ||
        !['running', 'paused'].includes(snapshot.status) ||
        nativeSourceHash(checkpoint.operation) !== nativeSourceHash(original) ||
        checkpoint.ref.runId !== snapshot.runId ||
        (candidate.runId !== snapshot.runId && !retry && !resumedFromBodyRun) ||
        candidate.chapterId !== manual.chapterId ||
        native.executionKey !== execution.runId ||
        native.parentSessionId !== sessionId ||
        attempt !==
          (previous
            ? previous.attempt +
              (previous.completed || (retry && stopped === summaryNodeId) ? 1 : 0)
            : 1) ||
        nativeSourceHash(landing?.candidate ?? null) !== nativeSourceHash(candidate) ||
        landing?.result?.metadata?.type !== 'workbench-chapter-landed' ||
        landing.result.metadata.applied !== true ||
        nativeSourceHash(snapshot.artifacts.chapter_creation_plan ?? null) !==
          nativeSourceHash(manual.createPlan ?? null)
      )
        throw new Error('workbench-summary-current-candidate-required');
      const receipt = await nativeDialoguePorts.readNativeManualChapterLanding!({
        author: manual.author,
        params: {
          chapterId: candidate.chapterId,
          runId: candidate.runId,
          candidate: candidate.candidate,
          ...(candidate.storyDecisions?.length ? { storyDecisions: candidate.storyDecisions } : {}),
          ...(manual.createPlan
            ? { createPlan: manual.createPlan, episodeId: manual.request.episodeId }
            : {}),
        },
      });
      if (!receipt) throw new Error('workbench-summary-body-receipt-required');
    };
  } else {
    if (
      resolvedOrigin !== original.originalRequestId ||
      nativeTurnReference?.sessionId !== original.sessionId
    )
      throw new Error('workbench-summary-original-required');
    const { readNativeChapterAcceptedInputDetached } = await import(
      '../runtime/piDurable/dialogueHost'
    );
    let ordinaryIdentity: string | undefined;
    let ordinaryParentIdentity: string | undefined;
    qualify = async () => {
      await assertCurrentChainNode();
      const accepted = readNativeChapterAcceptedInputDetached(original);
      if (
        accepted.original.kind !== 'ordinary-chapter' ||
        accepted.parentSessionId !== sessionId ||
        accepted.original.parent.projectPath !== projectDir ||
        accepted.original.parent.sessionId !== sessionId ||
        accepted.executionKey !== execution.runId ||
        params.episodeId !== accepted.episodeId
      )
        throw new Error('workbench-summary-ordinary-original-required');
      const snapshot = accepted.checkpoint.snapshot as {
        runId: string;
        status: string;
        currentNodeId: string | null;
        artifacts: Record<string, unknown>;
      };
      const native = snapshot.artifacts.native_chain_execution as
        | {
            executionKey: string;
            parentSessionId: string;
            nodes: Record<string, { attempt: number; completed: boolean }>;
          }
        | undefined;
      const previous = native?.nodes[summaryNodeId];
      const stopped = snapshot.currentNodeId;
      const retry = snapshot.runId !== runId;
      if (
        !native ||
        !matchesSummaryNodeMode(snapshot.artifacts) ||
        !['running', 'paused'].includes(snapshot.status) ||
        native.executionKey !== execution.runId ||
        native.parentSessionId !== sessionId ||
        (retry &&
          (snapshot.status !== 'paused' ||
            accepted.pointer.status !== 'consumed' ||
            !accepted.pointer.claimId ||
            !stopped ||
            native.nodes[stopped]?.completed !== false)) ||
        attempt !==
          (previous
            ? previous.attempt +
              (previous.completed || (retry && stopped === summaryNodeId) ? 1 : 0)
            : 1)
      )
        throw new Error('workbench-summary-current-candidate-required');
      const parent = accepted.original.parent;
      const identity = nativeSourceHash({
        operation: original,
        original: accepted.original,
        historical: accepted.historical,
        episodeId: accepted.episodeId,
      });
      const authority = nativeSourceHash(parent);
      if (
        (ordinaryIdentity !== undefined && ordinaryIdentity !== identity) ||
        (ordinaryParentIdentity !== undefined && ordinaryParentIdentity !== authority)
      )
        throw new Error('workbench-summary-original-changed');
      ordinaryIdentity = identity;
      ordinaryParentIdentity = authority;
      resolvedOrigin = parent.originalRequestId;
      resolvedAuthoritySessionId = parent.sessionId;
    };
  }

  await qualify();
  if (!resolvedOrigin) throw new Error('workbench-summary-original-required');
  return {
    origin: resolvedOrigin,
    authoritySessionId: resolvedAuthoritySessionId,
    qualify,
  };
}
