import {
  CHAPTER_AUTHOR_CONTINUATION,
  type NativeChapterAuthorContinuation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterAuthorContinuation';
import {
  OPERATION_REVISION,
  parseNativeConfiguredRole,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  captureNativeToolManifest as captureToolManifest,
  nativeSourceHash,
} from '../../nativeOperationTool';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { ChapterAuthor } from '../types/internalHostState';
import { type ConfiguredOrigin, sessionRefusal } from '../types/ownerGuards';
import type {
  PiNativeOccurrenceContext,
  PiNativeOperationToolInput,
} from '@closure/shared-contracts';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import {
  assertNoPresentationOnlyPauseInTx,
  isTerminalUnrecoverableChapterErrorSnapshot,
  recoverChapterCheckpointOnAuthorAbortInTx,
} from './chapterCheckpointErrorPolicy';
import {
  emitSupersededPlanPauseCleanup,
  isPreDraftPlanningLoopEscalateSnapshot,
  trySupersedePreDraftPlanPauseInTx,
  verifyFreshWriteChapterAuthorCallInTx,
  type SupersededPreDraftPlanPause,
} from './preDraftPlanPauseSupersede';
import { releaseChapterCheckpointClaimInTx } from './chapterResumeCheckpointHelper';

export function createChapterCheckpointAndOpReadPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  | 'persistNativeChapterCheckpoint'
  | 'readNativeChapterCheckpoint'
  | 'consumeNativeChapterCheckpoint'
  | 'releaseNativeChapterCheckpointClaim'
  | 'recoverChapterCheckpointOnAuthorAbort'
  | 'qualifyNativeAuthorProfileTool'
  | 'runNativeOperationTool'
  | 'readNativeOperationSourceRevisions'
  | 'readNativeOperationRoleToolCandidates'
  | 'readNativeOperationRoleModel'
> {
  const { actor, assertProject, ensureHost, exactOperationBindingInTx, mutable, now, projectPath } =
    deps.kernel;
  const {
    chapterAuthorActive,
    chapterAuthorBinding,
    chapterAuthorIntakes,
    chapterAuthorProof,
    chapterCancellationCaptures,
    chapterCancellationWrites,
    chapterCheckpoints,
    chapterOperationKey,
    chapterRecord,
    isParentChainLiveInHost,
    readConfiguredOriginInTx,
    readProfileAutoSourceInTx,
    runOperationTool,
  } = deps.enhanced;
  return {
    async persistNativeChapterCheckpoint(input) {
      assertProject(input.projectPath);
      const snapshotSource = input.snapshot;
      input = {
        ...input,
        snapshot: structuredClone(input.snapshot),
        operation: Object.freeze({ ...input.operation }),
        previous: input.previous === undefined ? undefined : Object.freeze({ ...input.previous }),
      };
      const host = await ensureHost();
      const ref = await host.runtime.adapter.transactionSyncQueued((tx) => {
        if (isTerminalUnrecoverableChapterErrorSnapshot(input.snapshot)) {
          (input.snapshot as Record<string, unknown>).resumable = false;
        }
        const proof = chapterAuthorActive.get(chapterOperationKey(input.operation));
        if (proof && isPlainObject(input.snapshot) && isPlainObject(input.snapshot.artifacts)) {
          const supplied = input.snapshot.artifacts[CHAPTER_AUTHOR_CONTINUATION];
          if (supplied !== undefined && nativeSourceHash(supplied) !== nativeSourceHash(proof))
            return sessionRefusal('native-chapter-author-reserved-proof');
          input.snapshot.artifacts[CHAPTER_AUTHOR_CONTINUATION] = structuredClone(proof);
        }
        const key = chapterOperationKey(input.operation);
        const capture = chapterCancellationCaptures.get(key);
        const isExplicitParentCancellation = (() => {
          try {
            const local = chapterAuthorBinding(tx, input.operation);
            const auth = tx.getSync<{ cancelled: number }>(
              "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
              local.conversationId,
            );
            if (auth?.cancelled === 1) return true;
            const execJson = local.revisions['closure.chapter-execution'];
            if (typeof execJson === 'string') {
              const proof = JSON.parse(execJson) as { toolTaskId?: unknown };
              if (typeof proof.toolTaskId === 'number') {
                const tool = chapterRecord(tx, 'tasks', proof.toolTaskId);
                if (
                  isPlainObject(tool) &&
                  (tool.abortRequested === true ||
                    (isPlainObject(tool.state) &&
                      tool.state.status === 'terminal' &&
                      isPlainObject(tool.state.outcome) &&
                      tool.state.outcome.status === 'aborted'))
                ) {
                  return true;
                }
              }
            }
          } catch {
            // Defer missing/invalid binding refusal to chapterCheckpoints.persist.
          }
          return false;
        })();
        if (
          isPlainObject(input.snapshot) &&
          input.snapshot.status === 'aborted' &&
          capture &&
          isExplicitParentCancellation &&
          snapshotSource === capture.snapshotSource &&
          input.snapshot.runId === capture.runId &&
          input.previous?.runId === capture.runId &&
          input.previous.revision === capture.revision &&
          input.previous.snapshotHash === capture.snapshotHash
        ) {
          chapterCancellationWrites.set(key, capture.runId);
        }
        let persistInput = input;
        // When a run enters a terminal unrecoverable error after an earlier resumable error
        // checkpoint left `closure_pi_chapter_current` at `status='paused'`, atomically consume
        // that exact error predecessor so persist transitions the pointer cleanly to `'terminal'`.
        // Genuine human-paused checkpoints (`prior.snapshot.status === 'paused'`) are never consumed here.
        if (
          input.claim === undefined &&
          input.previous !== undefined &&
          isTerminalUnrecoverableChapterErrorSnapshot(input.snapshot)
        ) {
          const currentRow = chapterCheckpoints.findCurrent(tx, input.parentSessionId);
          if (
            currentRow?.status === 'paused' &&
            currentRow.run_id === input.previous.runId &&
            currentRow.revision === input.previous.revision &&
            currentRow.snapshot_hash === input.previous.snapshotHash
          ) {
            const prior = chapterCheckpoints.read(tx, {
              projectPath,
              parentSessionId: input.parentSessionId,
              expectedRunId: currentRow.run_id,
              forCancellation: true,
            });
            if (
              prior &&
              isPlainObject(prior.snapshot) &&
              prior.snapshot.status === 'error' &&
              nativeSourceHash(prior.operation) === nativeSourceHash(input.operation)
            ) {
              const sealClaim = chapterCheckpoints.consume(tx, input.previous);
              persistInput = { ...input, claim: sealClaim };
            }
          }
        }
        let ref;
        try {
          ref = chapterCheckpoints.persist(tx, persistInput);
        } finally {
          chapterCancellationWrites.delete(key);
        }
        if (isPlainObject(input.snapshot) && input.snapshot.status !== 'running')
          chapterAuthorActive.delete(chapterOperationKey(input.operation));
        return ref;
      });
      const key = chapterOperationKey(input.operation);
      if (
        isPlainObject(input.snapshot) &&
        input.snapshot.status === 'running' &&
        isPlainObject(snapshotSource)
      )
        chapterCancellationCaptures.set(
          key,
          Object.freeze({
            parentSessionId: input.parentSessionId,
            runId: ref.runId,
            revision: ref.revision,
            snapshotHash: ref.snapshotHash,
            snapshotSource,
          }),
        );
      else chapterCancellationCaptures.delete(key);
      return ref;
    },
    async readNativeChapterCheckpoint(input) {
      assertProject(input.projectPath);
      input = { ...input };
      const host = await ensureHost();
      let retirement:
        | {
            key: string;
            capture: ReturnType<typeof chapterCancellationCaptures.get>;
            author: ReturnType<typeof chapterAuthorActive.get>;
          }
        | undefined;
      let supersededPlanPause: SupersededPreDraftPlanPause | undefined;
      const result = await host.runtime.adapter.transactionSyncQueued((tx) => {
        chapterCheckpoints.reconcileOrphanedConsumed(tx, {
          parentSessionId: input.parentSessionId,
          isLiveRunning: isParentChainLiveInHost,
        });
        const cancelledClosed = chapterCheckpoints.reconcileCancelled(tx, input);
        if (cancelledClosed) {
          const key = chapterOperationKey(cancelledClosed.operation);
          const capture = chapterCancellationCaptures.get(key);
          if (!capture || capture.runId === cancelledClosed.runId)
            retirement = { key, capture, author: chapterAuthorActive.get(key) };
        }
        if (!input.author) return chapterCheckpoints.read(tx, input);
        let row = chapterCheckpoints.findCurrent(tx, input.parentSessionId);
        if (!row) {
          const own = chapterAuthorBinding(tx, {
            projectPath,
            sessionId: input.parentSessionId,
            originalRequestId: input.author.originalRequestId,
          });
          const healed = chapterCheckpoints.tryAutoHealTerminalCurrent(tx, input.parentSessionId);
          if (healed.kind === 'non-terminal-or-corrupt') {
            return sessionRefusal('native-chapter-checkpoint-current-unavailable');
          }
          if (healed.kind === 'healed') {
            row = healed.row;
          } else {
            // Presentation is never a resume grant; block silently replacing an unsaved pause.
            assertNoPresentationOnlyPauseInTx(tx, own.conversationId, sessionRefusal);
            return undefined;
          }
        }
        if (row?.status === 'terminal') {
          if (chapterCheckpoints.isAuthorAbortRecovery(tx, input.parentSessionId, row)) {
            chapterAuthorBinding(tx, {
              projectPath,
              sessionId: input.parentSessionId,
              originalRequestId: input.author.originalRequestId,
            });
            return undefined;
          }
          const completed = chapterCheckpoints.read(tx, { ...input, forCancellation: true });
          // A completed run is history. A separately admitted author call can start
          // a fresh operation; failed/cancelled/expired pauses are never cleared here.
          if (
            isPlainObject(completed?.snapshot) &&
            (completed.snapshot.status === 'completed' || cancelledClosed)
          )
            return undefined;
          const abandoned = chapterCheckpoints.readExplicitAbortHistory(tx, input);
          if (!abandoned) return sessionRefusal('native-chapter-checkpoint-terminal');
          const old = chapterAuthorBinding(tx, abandoned.operation);
          const origin = parseNativeOperationSnapshot(
            old.revisions[OPERATION_REVISION],
          ).parentOperation;
          if (!origin) return sessionRefusal('native-chapter-author-fresh-source-invalid');
          verifyFreshWriteChapterAuthorCallInTx({
            deps,
            host,
            tx,
            projectPath,
            parentSessionId: input.parentSessionId,
            author: input.author,
            priorParentOrigin: origin,
            priorOperationRequestId: abandoned.operation.originalRequestId,
            allowSameRequestId: isPreDraftPlanningLoopEscalateSnapshot(abandoned.snapshot, {
              allowAborted: true,
            }),
          });
          return undefined;
        }
        if (row?.status === 'paused') {
          const superseded = trySupersedePreDraftPlanPauseInTx({
            deps,
            host,
            tx,
            projectPath,
            parentSessionId: input.parentSessionId,
            ...(input.expectedRunId !== undefined ? { expectedRunId: input.expectedRunId } : {}),
            author: input.author,
          });
          if (superseded) {
            supersededPlanPause = superseded;
            const capture = chapterCancellationCaptures.get(superseded.key);
            if (!capture || capture.runId === superseded.runId) {
              retirement = {
                key: superseded.key,
                capture,
                author: chapterAuthorActive.get(superseded.key),
              };
            }
            return undefined;
          }
        }
        const intake = {
          parentSessionId: input.parentSessionId,
          author: structuredClone(input.author),
        };
        chapterAuthorIntakes.push(intake);
        try {
          return chapterCheckpoints.read(tx, input);
        } finally {
          chapterAuthorIntakes.pop();
        }
      });
      // The transaction must commit before process state is retired. Identity
      // checks preserve a newer run/capture or author entry installed meanwhile.
      if (retirement && chapterCancellationCaptures.get(retirement.key) === retirement.capture) {
        chapterCancellationCaptures.delete(retirement.key);
        if (chapterAuthorActive.get(retirement.key) === retirement.author)
          chapterAuthorActive.delete(retirement.key);
      }
      if (supersededPlanPause) {
        await host.runtime.authority.cancelAuthorityQueued(
          'conversation',
          supersededPlanPause.childConversationId,
        );
        await emitSupersededPlanPauseCleanup({
          projectPath,
          parentSessionId: input.parentSessionId,
          runId: supersededPlanPause.runId,
        });
      }
      return result;
    },
    async consumeNativeChapterCheckpoint(input) {
      assertProject(input.checkpoint.projectPath);
      const checkpoint = Object.freeze({ ...input.checkpoint });
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const intake:
          | {
              parentSessionId: string;
              author: ChapterAuthor;
              proof?: NativeChapterAuthorContinuation;
            }
          | undefined = input.author
          ? { parentSessionId: checkpoint.parentSessionId, author: structuredClone(input.author) }
          : undefined;
        if (intake) chapterAuthorIntakes.push(intake);
        try {
          const saved = chapterCheckpoints.read(tx, {
            projectPath,
            parentSessionId: checkpoint.parentSessionId,
            expectedRunId: checkpoint.runId,
          });
          if (!saved || nativeSourceHash(saved.ref) !== nativeSourceHash(checkpoint))
            return sessionRefusal('native-chapter-checkpoint-revision-conflict');
          const proof =
            intake?.proof ??
            chapterAuthorProof(tx, saved.operation, checkpoint.parentSessionId, saved.snapshot);
          const claim = chapterCheckpoints.consume(tx, checkpoint);
          if (proof) chapterAuthorActive.set(chapterOperationKey(saved.operation), proof);
          return claim;
        } finally {
          if (intake) chapterAuthorIntakes.pop();
        }
      });
    },
    async releaseNativeChapterCheckpointClaim(input) {
      assertProject(input.projectPath);
      const host = mutable.state;
      if (!host || host.closed) return false;
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        releaseChapterCheckpointClaimInTx(tx, {
          parentSessionId: input.parentSessionId,
          claim: input.claim,
          memoryOnly: input.memoryOnly,
          chapterCheckpoints,
          chapterAuthorActive,
          chapterOperationKey,
        }),
      );
    },
    async recoverChapterCheckpointOnAuthorAbort(input) {
      assertProject(input.projectPath);
      const host = await ensureHost();
      const recovered = await host.runtime.adapter.transactionSyncQueued((tx) =>
        recoverChapterCheckpointOnAuthorAbortInTx({
          tx,
          projectPath,
          parentSessionId: input.parentSessionId,
          actor,
          now,
          ...(input.expectedRunId !== undefined ? { expectedRunId: input.expectedRunId } : {}),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          ...(input.cancelFailed ? { cancelFailed: true } : {}),
          chapterCheckpoints,
        }),
      );
      if (recovered.sealed && recovered.priorOperation) {
        const priorKey = chapterOperationKey(recovered.priorOperation);
        chapterCancellationCaptures.delete(priorKey);
        chapterAuthorActive.delete(priorKey);
      }
      if (recovered.childConversationId) {
        await host.runtime.authority
          .cancelAuthorityQueued('conversation', recovered.childConversationId)
          .catch(() => undefined);
      }
      return {
        sealed: recovered.sealed,
        ...(recovered.runId ? { runId: recovered.runId } : {}),
        ...(recovered.alreadySealed ? { alreadySealed: true } : {}),
      };
    },
    async qualifyNativeAuthorProfileTool(input) {
      assertProject(input.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const { witness } = readProfileAutoSourceInTx(host, tx, input);
        return {
          projectPath,
          conversationId: witness.conversationId,
          toolTaskId: witness.liveProducer!.toolTaskId,
        };
      });
    },
    async runNativeOperationTool<T>(
      input: PiNativeOperationToolInput,
      execute: (context: PiNativeOccurrenceContext) => Promise<T>,
    ): Promise<T> {
      assertProject(input.operation.projectPath);
      if (input.role !== 'chain-mutation' && input.role !== 'author-profile-auto')
        return sessionRefusal('native-operation-tool-role-unsupported');
      const host = await ensureHost();
      return runOperationTool(
        host,
        input.role === 'author-profile-auto'
          ? { ...input, toolId: 'author_profile_update', invocationKey: '' }
          : input,
        execute,
      );
    },
    async readNativeOperationSourceRevisions(input) {
      assertProject(input.operation.projectPath);
      const operation = Object.freeze({ ...input.operation });
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => ({
        ...exactOperationBindingInTx(host, tx, operation, 'history').revisions,
      }));
    },
    async readNativeOperationRoleToolCandidates(input) {
      assertProject(input.operation.projectPath);
      const origin: ConfiguredOrigin = {
        kind: 'operation',
        operation: Object.freeze({ ...input.operation }),
        role: input.role,
        ...(input.toolOccurrence === undefined
          ? {}
          : { toolOccurrence: parseNativeLiveToolOccurrence(input.toolOccurrence) }),
      };
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const original = exactOperationBindingInTx(
          host,
          tx,
          input.operation,
          'history',
          input.toolOccurrence,
        );
        // Reading a captured local root's manifest is not a model invocation.
        const selection =
          original.snapshot.rootRole === input.role && input.toolOccurrence === undefined
            ? parseNativeConfiguredRole(original.snapshot.roles[input.role])
            : readConfiguredOriginInTx(host, tx, origin).selection;
        return captureToolManifest(selection.toolCandidates ?? []);
      });
    },
    async readNativeOperationRoleModel(input) {
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const original = exactOperationBindingInTx(host, tx, input.operation, 'history');
        const role = original.snapshot.roles[input.role];
        if (!role) throw new Error('native-operation-role-unavailable');
        return structuredClone(parseNativeConfiguredRole(role).modelRef);
      });
    },
  };
}
