import type { ToolHandler } from './toolHandlers/types';
import { effectApplied, effectNoOp } from './toolHandlers/effectEvidence';
import { FAILED_NO_EFFECT_DISPOSITION } from './toolHandlers/preWriteNoEffect';
import { getLogger } from '@closure/shell-core/logger';

const logger = getLogger();

type ExecuteSyncFn = typeof import('./closureChainIpc').executeSyncChapterStateForTool;

export function createSyncChapterStateHandler(deps?: { executeSync?: ExecuteSyncFn }): ToolHandler {
  return async (ctx) => {
    const executeSync =
      deps?.executeSync ?? (await import('./closureChainIpc')).executeSyncChapterStateForTool;
    const { getAgentRuntime } = await import('./agentIpc/runLeaseRegistry');
    const { assertNativeChapterSourceCurrent } = await import(
      '../runtime/nativeChapterSourceReceipt'
    );
    const { captureChapterSourceMutationSnapshot, diffChapterSourceMutationSnapshot } =
      await import('../runtime/nativeChapterSourceSnapshot');
    const { runOutsideNativeOccurrence } = await import('../runtime/piDurable/nativeOperationTool');
    const { runWithActiveSyncChapterStateMutationScope, runWithActiveSyncChapterStateParent } =
      await import('../runtime/piDurable/syncChapterStateParentScope');
    const { isProjectLockHeld, withProjectLock } = await import(
      '@closure/storage-engine/fs/projectWriteLock'
    );
    const { reportProjectDocumentSaved } = await import('../fs/sourceObserver');
    type NativeChapterSourceMutation =
      import('../runtime/nativeChapterSourceReceipt').NativeChapterSourceMutation;

    const chapterId =
      typeof ctx.params.chapterId === 'string' && ctx.params.chapterId.trim()
        ? ctx.params.chapterId.trim()
        : undefined;
    const episodeId =
      typeof ctx.params.episodeId === 'string' && ctx.params.episodeId.trim()
        ? ctx.params.episodeId.trim()
        : undefined;
    const autoApply = ctx.params.autoApply === true;
    const forceWorldExtraction = ctx.params.forceWorldExtraction === true;
    let permissionMode: import('@closure/desktop-agent').SessionPermissionMode | undefined;
    try {
      permissionMode = getAgentRuntime().getSession(ctx.sessionId, ctx.projectDir)?.permissionMode;
    } catch {
      permissionMode = undefined;
    }

    const buildAbortedNoEffectResponse = () => ({
      title: `sync_chapter_state${chapterId ? `: ${chapterId}` : ''}`,
      output: '章节状态同步已取消，未写入任何项目文件。',
      isError: true as const,
      metadata: {
        ok: false,
        isError: true,
        applied: false,
        aborted: true,
        ...(chapterId ? { chapterId } : {}),
        ...(episodeId ? { episodeId } : {}),
        ...FAILED_NO_EFFECT_DISPOSITION,
      },
      ...effectNoOp('sync_chapter_state', 'aborted_before_execution'),
    });
    if (ctx.abort.aborted) {
      return buildAbortedNoEffectResponse();
    }

    const native = await assertNativeChapterSourceCurrent(ctx.projectDir);
    if (ctx.abort.aborted) {
      return buildAbortedNoEffectResponse();
    }
    const beforeSnapshot = native
      ? captureChapterSourceMutationSnapshot(ctx.projectDir)
      : undefined;

    const buildConfirmedMutationDisposition = (mutation: NativeChapterSourceMutation) =>
      native !== undefined
        ? {
            nativeLeafDisposition: {
              status: 'confirmed' as const,
              evidence: {
                kind: 'native-chapter-source-mutation' as const,
                version: 1 as const,
                operation: native.operation,
                occurrenceKey: native.occurrenceKey,
                toolId: native.toolId,
                paramsHash: native.paramsHash,
                manifestRevision: native.manifestRevision,
                mutation,
              },
            },
          }
        : {};

    let recordedMutation: NativeChapterSourceMutation | undefined;
    let mutationRecordFailed = false;
    const runSync = () =>
      runOutsideNativeOccurrence(() =>
        executeSync({
          projectPath: ctx.projectDir,
          sessionId: ctx.sessionId,
          ...(chapterId ? { chapterId } : {}),
          ...(episodeId ? { episodeId } : {}),
          autoApply,
          ...(forceWorldExtraction ? { forceWorldExtraction: true } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
          signal: ctx.abort,
        }),
      );
    const executeAndSettle = async (): Promise<Awaited<ReturnType<ExecuteSyncFn>>> => {
      try {
        return native
          ? await runWithActiveSyncChapterStateParent(
              { operation: native.operation, occurrenceKey: native.occurrenceKey },
              runSync,
            )
          : await runSync();
      } catch (err) {
        const reason = ctx.abort.aborted
          ? '章节状态同步已中断。'
          : err instanceof Error && err.message
            ? err.message
            : '章节状态同步异常中止。';
        return {
          ok: false,
          ...(chapterId ? { chapterId } : {}),
          ...(episodeId ? { episodeId } : {}),
          reason,
        };
      } finally {
        if (native && beforeSnapshot) {
          const settleMutation = async () => {
            const diff = diffChapterSourceMutationSnapshot(ctx.projectDir, beforeSnapshot);
            if (!diff.mutation) return;
            native.markEffectStarted();
            await native.recordSourceMutation(diff.mutation);
            recordedMutation = diff.mutation;
            if (diff.projectDocChanged) {
              try {
                reportProjectDocumentSaved(ctx.projectDir);
              } catch {
                /* best-effort S3 source observer */
              }
            }
          };
          try {
            const runSettle = () =>
              isProjectLockHeld(ctx.projectDir)
                ? settleMutation()
                : withProjectLock(ctx.projectDir, settleMutation);
            await runWithActiveSyncChapterStateParent(
              { operation: native.operation, occurrenceKey: native.occurrenceKey },
              runSettle,
            );
          } catch (err) {
            mutationRecordFailed = true;
            if (recordedMutation === undefined) {
              try {
                native.markEffectStarted();
              } catch {
                /* already marked */
              }
            }
            logger.warn(
              { err: err instanceof Error ? err.message : String(err), projectDir: ctx.projectDir },
              'sync_chapter_state: failed to record native source mutation receipt',
            );
          }
        }
      }
    };
    const liveConversationId =
      typeof native?.conversationId === 'string' && native.conversationId.length > 0
        ? native.conversationId
        : undefined;
    const res = liveConversationId
      ? await runWithActiveSyncChapterStateMutationScope(
          { conversationId: liveConversationId, projectPath: ctx.projectDir },
          executeAndSettle,
        )
      : await executeAndSettle();

    if (!res.ok) {
      const partialOrUncertain = recordedMutation !== undefined || mutationRecordFailed;
      return {
        title: `sync_chapter_state${res.chapterId ? `: ${res.chapterId}` : ''}`,
        output: res.reason ?? '章节状态同步未完成，请核对章节 ID 或稍后重试。',
        isError: true,
        metadata: {
          ok: false,
          isError: true,
          ...(res.chapterId ? { chapterId: res.chapterId } : {}),
          ...(res.episodeId ? { episodeId: res.episodeId } : {}),
          ...(res.staleChapters ? { staleChapters: res.staleChapters } : {}),
          ...(res.result ? { result: res.result } : {}),
          ...(partialOrUncertain
            ? {
                possiblePartialEffect: true,
                ...(mutationRecordFailed
                  ? { nativeChapterSourceMutationUncertain: true }
                  : {
                      nativeChapterSourceMutation: recordedMutation,
                      ...buildConfirmedMutationDisposition(recordedMutation!),
                    }),
              }
            : { applied: false, ...FAILED_NO_EFFECT_DISPOSITION }),
        },
        ...(partialOrUncertain
          ? {}
          : effectNoOp('sync_chapter_state', res.reason ?? 'sync_chapter_state_refused')),
      };
    }

    const stats = res.result?.stats;
    const summaryParts: string[] = [
      `已完成章节 ${res.chapterId} 的衍生状态同步，并清除该章的过期待同步标记。`,
    ];
    if (stats)
      summaryParts.push(
        `统计：世界写入 ${stats.worldWrites} 条（补丁 ${stats.worldPatches}）、伏笔动作 ${stats.promiseActions}、弧节拍 ${stats.arcBeats}、时间漂移告警 ${stats.driftWarnings}。`,
      );
    if (res.result?.storySyncDraft)
      summaryParts.push('同步同时产出了设定反哺草稿，已呈交作者审阅。');
    if (mutationRecordFailed) {
      return {
        title: `sync_chapter_state: ${res.chapterId}`,
        output: summaryParts.join('\n'),
        isError: true,
        metadata: {
          ok: false,
          isError: true,
          possiblePartialEffect: true,
          nativeChapterSourceMutationUncertain: true,
          chapterId: res.chapterId,
          ...(res.episodeId ? { episodeId: res.episodeId } : {}),
          staleCleared: true,
          ...(res.result ? { result: res.result } : {}),
        },
      };
    }
    if (native !== undefined && recordedMutation === undefined) {
      return {
        title: `sync_chapter_state: ${res.chapterId}`,
        output: summaryParts.join('\n'),
        metadata: {
          ok: true,
          applied: false,
          reason: 'no_change',
          chapterId: res.chapterId,
          ...(res.episodeId ? { episodeId: res.episodeId } : {}),
          staleCleared: true,
          ...FAILED_NO_EFFECT_DISPOSITION,
          ...(res.result ? { result: res.result } : {}),
        },
        ...effectNoOp('sync_chapter_state', 'no_source_mutation'),
      };
    }
    return {
      title: `sync_chapter_state: ${res.chapterId}`,
      output: summaryParts.join('\n'),
      metadata: {
        ok: true,
        applied: true,
        chapterId: res.chapterId,
        ...(res.episodeId ? { episodeId: res.episodeId } : {}),
        staleCleared: true,
        ...(recordedMutation !== undefined
          ? {
              nativeChapterSourceMutation: recordedMutation,
              ...buildConfirmedMutationDisposition(recordedMutation),
            }
          : {}),
        ...(res.result ? { result: res.result } : {}),
      },
      ...effectApplied('sync_chapter_state'),
    };
  };
}

export const syncChapterStateHandler: ToolHandler = createSyncChapterStateHandler();
