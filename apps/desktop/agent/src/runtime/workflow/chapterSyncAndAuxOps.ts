import {
  WORKBENCH_EXECUTION_QUESTION_PREFIX,
  type WorkbenchScope,
} from '@closure/shared-contracts';
import type { NativeTurnReference, ToolResult } from '../../types';
import { createHash } from 'node:crypto';
import { getSession } from '../../agent/session';
import { registry } from '../../tool/registry';
import { executeChainToolCall } from '../../gateway';
import { createNativeChapterOperation } from '../../nodes/native-chapter-operation';
import {
  projectStorySyncArtifactForReExtract,
  settleChapterOpSettingMdPatches,
} from '../../nodes/story-sync-agent/settingMdBlindSync';
import { type RunSnapshot } from '../../contracts/run';
import { createChapterAtlasAndDiscussionOps } from './chapterAtlasAndDiscussionOps';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChapterSyncAndAuxOps(
  ctx: WorkflowRuntimeContext,
  bridge: Pick<NativeDialogueBridge, 'requireNativeDialogue'>,
): Pick<
  WorkflowRuntime,
  | 'applyChapterStorySync'
  | 'prepareChapterContinuation'
  | 'runChapterAuthorAction'
  | 'publishReadContextQuestion'
  | 'planWorkbenchDiscussion'
  | 'readWorkbenchDiscussion'
  | 'atlasSyncPropose'
  | 'atlasSyncReview'
  | 'atlasSyncApply'
> {
  const {
    runState,
    nativeDialogue,
    chapterOperations,
    chapterCheckpointRefs,
    chapterCheckpointClaims,
    chapterAuthorReplans,
    chapterOperationControls,
    questionChannel,
    runtime,
  } = ctx;
  const { requireNativeDialogue } = bridge;
  const atlasAndDiscussion = createChapterAtlasAndDiscussionOps(ctx, bridge);

  return {
    ...atlasAndDiscussion,
    async applyChapterStorySync(sessionId, payload, original, abort) {
      abort.throwIfAborted();
      const session = getSession(sessionId);
      const control = chapterOperationControls.get(sessionId);
      const operation = chapterOperations.get(sessionId);
      const snapshot = runState.getChainSnapshot(sessionId);
      const saved = snapshot?.artifacts['story.sync'] as Record<string, unknown> | undefined;
      const manual =
        'kind' in original && original.kind === 'manual-chapter' ? original : undefined;
      const ordinary = manual ? undefined : (original as NativeTurnReference);
      const requestId = manual?.operation.originalRequestId ?? ordinary!.originalRequestId;
      if (
        !session ||
        !operation ||
        !snapshot ||
        snapshot.status !== 'completed' ||
        !saved ||
        (manual
          ? manual.operation.sessionId !== sessionId
          : ordinary?.sessionId !== sessionId ||
            ordinary.toolOccurrence?.toolName !== 'write_chapter') ||
        JSON.stringify(control?.manual ?? control?.original) !== JSON.stringify(original)
      )
        throw new Error('native-story-sync-current-chapter-required');
      const chId = typeof saved.chapterId === 'string' ? saved.chapterId : '';
      const expected = projectStorySyncArtifactForReExtract(saved, snapshot.runId, chId) ?? {
        runId: saved.runId ?? snapshot.runId,
        chapterId: chId,
        summary: saved.summary,
        patches: saved.patches,
      };
      if (JSON.stringify(expected) !== JSON.stringify(payload))
        throw new Error('native-story-sync-saved-output-mismatch');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (manual) {
        if (!ports.readNativeManualChapter)
          throw new Error('native-story-sync-manual-original-unavailable');
        const actual = await ports.readNativeManualChapter({ author: manual });
        if (
          actual.cancelled ||
          actual.result ||
          actual.chapterId !== payload.chapterId ||
          payload.runId !== snapshot.runId ||
          actual.checkpoint?.ref.runId !== snapshot.runId
        )
          throw new Error('native-story-sync-manual-target-mismatch');
      }
      const settingMdPatches = payload.settingMdPatches ?? [];
      const targets = [
        ...[...new Set(payload.patches.map((patch) => patch.field))].map((id) => ({
          domain: 'field' as const,
          id,
        })),
        ...[...new Set(settingMdPatches.map((patch) => patch.settingId))].map((id) => ({
          domain: 'setting' as const,
          id,
        })),
      ];
      if (targets.length === 0) {
        return settleChapterOpSettingMdPatches({
          saved,
          baseRes: {
            title: 'story_sync_apply',
            output: '',
            metadata: {
              ok: false,
              applied: false,
              nativeLeafDisposition: { status: 'failed-no-effect' },
            },
          },
        });
      }
      const effect = {
        projectPath: session.projectPath,
        sessionId,
        originalRequestId: requestId,
        effect: { taskId: requestId, toolId: 'story_sync_apply', targets },
      };
      const tool = registry.get('story_sync_apply');
      try {
        if (!ports.assertNativeWorkbenchEffect || !ports.prepareNativeWorkbenchEffect || !tool)
          throw new Error('native-story-sync-effect-port-unavailable');
        await ports.assertNativeWorkbenchEffect(effect);
        await ports.prepareNativeWorkbenchEffect(effect);
      } catch (error) {
        return {
          title: 'story-sync draft',
          output: error instanceof Error ? error.message : String(error),
          metadata: {
            type: 'workbench-story-sync-draft',
            effectStatus: 'not-dispatched',
            stage: 'story-sync',
            runId: payload.runId,
          },
        };
      }
      const params = {
        runId: payload.runId,
        patches: payload.patches,
        ...(settingMdPatches.length > 0 ? { settingMdPatches } : {}),
        autoApply: true,
        chapterNote: `章节 ${payload.chapterId || '本章'} story-sync 提取`,
      };
      const baseRes: ToolResult = await operation.runAction(
        'story_sync_apply',
        `story-sync:${snapshot.runId}`,
        params,
        (nativeOccurrence) =>
          executeChainToolCall({
            tool: tool!,
            toolId: 'story_sync_apply',
            params,
            ctx: {
              sessionId,
              projectPath: session.projectPath,
              abort,
              ...(ordinary ? { nativeTurnReference: ordinary } : {}),
              nativeOccurrence,
            },
            grant: { workflowId: 'chapter-chain', stage: 'story-sync' },
          }),
      );
      return settleChapterOpSettingMdPatches({ saved, baseRes });
    },

    async prepareChapterContinuation(sessionId, params, original, validateBrief) {
      if (!nativeDialogue) return undefined;
      const session = getSession(sessionId);
      if (
        !session ||
        !original?.toolOccurrence ||
        original.sessionId !== sessionId ||
        original.toolOccurrence.toolName !== 'write_chapter' ||
        !nativeDialogue.readNativeChapterCheckpoint ||
        !nativeDialogue.consumeNativeChapterCheckpoint
      )
        throw new Error('native-chapter-author-source-unavailable');
      const author = {
        originalRequestId: original.originalRequestId,
        toolOccurrence: original.toolOccurrence,
        params: structuredClone(params),
      };
      const saved = await nativeDialogue.readNativeChapterCheckpoint({
        projectPath: session.projectPath,
        parentSessionId: sessionId,
        author,
      });
      if (!saved) return undefined;
      const snapshot = saved.snapshot as RunSnapshot;
      const input = snapshot.artifacts.chapter_brief_input as
        | { episodeId?: string; brief?: unknown }
        | undefined;
      if (
        (snapshot.status !== 'paused' && snapshot.resumable !== true) ||
        input?.episodeId !== params.episodeId
      )
        throw new Error('native-chapter-author-episode-mismatch');
      validateBrief?.(params.chapterBrief ?? input.brief);
      if (chapterCheckpointClaims.has(sessionId))
        throw new Error('native-chapter-checkpoint-consumed');
      const operation = createNativeChapterOperation({
        ports: nativeDialogue,
        projectPath: session.projectPath,
        parentSessionId: sessionId,
        artifacts: snapshot.artifacts,
        resuming: true,
      });
      // Validate original source receipts before consumption; source drift cannot spend the claim.
      await operation.checkpointOperation();
      const claim = await nativeDialogue.consumeNativeChapterCheckpoint({
        checkpoint: saved.ref,
        author,
      });
      operation.bindCheckpointAbort(claim.abort);
      chapterOperations.set(sessionId, operation);
      chapterCheckpointRefs.set(sessionId, saved.ref);
      chapterCheckpointClaims.set(sessionId, claim);
      runState.setChainSnapshot(sessionId, snapshot);
      const replan =
        params.chapterBrief !== undefined &&
        JSON.stringify(params.chapterBrief) !== JSON.stringify(input.brief);
      if (replan)
        chapterAuthorReplans.set(sessionId, {
          runId: snapshot.runId,
          brief: structuredClone(params.chapterBrief),
        });
      return { runId: snapshot.runId, replan };
    },

    async runChapterAuthorAction(sessionId, params, execute, actionKey = 'accept') {
      chapterCheckpointClaims.get(sessionId)?.abort.throwIfAborted();
      let operation = chapterOperations.get(sessionId);
      if (!operation) {
        const session = getSession(sessionId);
        const artifacts = runState.getChainSnapshot(sessionId)?.artifacts;
        if (!session || !artifacts || !nativeDialogue)
          throw new Error('native-chapter-operation:author-action-unavailable');
        operation = createNativeChapterOperation({
          ports: nativeDialogue,
          projectPath: session.projectPath,
          parentSessionId: sessionId,
          artifacts,
          resuming: true,
        });
        chapterOperations.set(sessionId, operation);
      }
      return operation.runAction(
        'accept_chapter_candidate',
        `${actionKey}:${params.chapterId}:${params.runId}`,
        params,
        execute,
      );
    },
  };
}
