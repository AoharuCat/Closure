import { assertNativeManualChapterCurrentInTx } from '../../nativeManualChapterAction';
import { nativeSourceHash } from '../../nativeOperationTool';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { ProjectHostState } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import {
  type PiNativeLiveToolOccurrence,
  type PiNativeOperationRef,
  publishWorldGenerationRequestSchema,
} from '@closure/shared-contracts';
import {
  chapterFinalSourceText,
  isChapterFinalLandingReady,
} from '@closure/shared-contracts/server';
import { createHash } from 'node:crypto';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { createChapterCheckpointsSupport } from './chapterCheckpointsSupport';

export function createManualChapterWorldGuard(
  kernel: HostKernel,
  deps: {
    chapterCheckpoints: ReturnType<typeof createChapterCheckpointsSupport>['chapterCheckpoints'];
  },
) {
  const { actor, projectPath, readOperationSourceReceiptsInTx } = kernel;
  const { chapterCheckpoints } = deps;

  return function assertManualChapterWorldToolInTx(
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    input: {
      operation: PiNativeOperationRef;
      role: string;
      invocationKey: string;
      params: unknown;
      rootToolOccurrence?: PiNativeLiveToolOccurrence;
      toolOccurrence?: PiNativeLiveToolOccurrence;
    },
    conversationId: string,
    requestId: string,
  ): void {
    const manual = assertNativeManualChapterCurrentInTx(tx, input.operation, actor);
    if (
      input.role !== 'chain-mutation' ||
      input.toolOccurrence ||
      input.rootToolOccurrence ||
      conversationId !== manual.conversationId ||
      requestId !== input.operation.originalRequestId ||
      !new RegExp(
        `^chain:chapter:${input.operation.sessionId}:node:world-merge-node:revision:[1-9][0-9]*:tool:[1-9][0-9]*:write_world_events$`,
      ).test(input.invocationKey)
    )
      return sessionRefusal('native-manual-chapter-world-node-required');
    const saved = chapterCheckpoints.read(tx, {
      projectPath,
      parentSessionId: input.operation.sessionId,
      forCancellation: true,
    });
    const snapshot = saved?.snapshot;
    const artifacts =
      isPlainObject(snapshot) && isPlainObject(snapshot.artifacts) ? snapshot.artifacts : undefined;
    const accepted =
      artifacts && isPlainObject(artifacts.chapter_accept) ? artifacts.chapter_accept : undefined;
    const draft =
      artifacts && isPlainObject(artifacts['draft.initial'])
        ? artifacts['draft.initial']
        : undefined;
    const landed =
      artifacts && isPlainObject(artifacts.native_manual_pre_extraction_landing)
        ? artifacts.native_manual_pre_extraction_landing
        : undefined;
    const parsed = publishWorldGenerationRequestSchema.safeParse(input.params);
    const native =
      artifacts && isPlainObject(artifacts.native_chain_execution)
        ? artifacts.native_chain_execution
        : undefined;
    const nodes = native && isPlainObject(native.nodes) ? native.nodes : undefined;
    const failedWorld =
      nodes && isPlainObject(nodes['world-merge-node']) ? nodes['world-merge-node'] : undefined;
    const attempt =
      /^chain:chapter:.*:node:world-merge-node:revision:([1-9][0-9]*):tool:[1-9][0-9]*:write_world_events$/.exec(
        input.invocationKey,
      );
    const claimed = tx.getSync<{
      status: string;
      claim_id: string | null;
      run_id: string;
      revision: number;
      snapshot_hash: string;
    }>(
      'SELECT status,claim_id,run_id,revision,snapshot_hash FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
      projectPath,
      input.operation.sessionId,
    );
    // A real UI retry has consumed this exact retained checkpoint. Its body
    // keeps the original accept run and still needs the actual receipt below.
    const retry =
      !!saved &&
      isPlainObject(snapshot) &&
      snapshot.status === 'paused' &&
      snapshot.currentNodeId === 'world-merge-node' &&
      claimed?.status === 'consumed' &&
      !!claimed.claim_id &&
      claimed.run_id === saved.ref.runId &&
      claimed.revision === saved.ref.revision &&
      claimed.snapshot_hash === saved.ref.snapshotHash &&
      failedWorld?.completed === false &&
      Number.isSafeInteger(failedWorld.attempt) &&
      !!attempt &&
      Number(attempt[1]) === Number(failedWorld.attempt) + 1;
    const postLandingRunning =
      isChapterFinalLandingReady(snapshot) ||
      (isPlainObject(snapshot) &&
        snapshot.status === 'running' &&
        isChapterFinalLandingReady({ ...snapshot, currentNodeId: 'route-agent' }));
    if (
      !saved ||
      !artifacts ||
      nativeSourceHash(saved.operation) !== nativeSourceHash(input.operation) ||
      (!postLandingRunning && !retry) ||
      !accepted ||
      !landed ||
      !parsed.success ||
      nativeSourceHash(landed.candidate) !== nativeSourceHash(accepted) ||
      accepted.chapterId !== manual.artifact.packet.chapterId ||
      (!retry && accepted.runId !== saved.ref.runId) ||
      typeof draft?.text !== 'string' ||
      parsed.data.generation.episodeId !== manual.artifact.packet.request.episodeId ||
      parsed.data.generation.basis?.draftSha256 !==
        createHash('sha256')
          .update(chapterFinalSourceText(artifacts, draft.text) ?? '', 'utf8')
          .digest('hex')
    )
      return sessionRefusal('native-manual-chapter-world-saved-candidate-required');
    const params = {
      chapterId: accepted.chapterId,
      runId: accepted.runId,
      candidate: accepted.candidate,
      ...(Array.isArray(accepted.storyDecisions) && accepted.storyDecisions.length
        ? { storyDecisions: accepted.storyDecisions }
        : {}),
      ...(manual.artifact.packet.createPlan
        ? {
            createPlan: manual.artifact.packet.createPlan,
            episodeId: manual.artifact.packet.request.episodeId,
          }
        : {}),
    };
    const receipts = readOperationSourceReceiptsInTx(host, tx, input.operation, undefined, {
      paramsHash: nativeSourceHash(params),
    });
    if (receipts.length !== 1 || receipts[0].kind !== 'native-chapter-source-mutation')
      return sessionRefusal('native-manual-chapter-world-body-receipt-required');
  };
}
