import type {
  DeleteDeepInquiryRunResult,
  DeleteDeepReadingSessionResult,
  DeleteImpactReport,
  ExecuteChapterRollbackInput,
  ExecuteChapterRollbackResult,
  ExecuteSafeDeleteInput,
  ExecuteSafeDeleteResult,
  ListTrashEntriesInput,
  PreviewDeleteImpactInput,
  RestoreTrashEntryInput,
  RestoreTrashEntryResult,
  TrashManifest,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from './callDesktop';

export const previewDeleteImpact = (
  input: PreviewDeleteImpactInput,
): Promise<DeleteImpactReport> => {
  const fn = getDesktopNamespace('fs')?.previewDeleteImpact;
  return fn
    ? fn(input)
    : Promise.resolve({
        target: input.target,
        basisRevision: 'unavailable',
        exists: false,
        autoCleanableRefs: [],
        reassignableRefs: [],
        hardNarrativeConflicts: [],
        blockedReason: 'desktop-bridge-unavailable',
        summaryZh: '当前环境未挂载桌面安全删除桥接接口。',
      });
};

export const executeSafeDelete = (
  input: ExecuteSafeDeleteInput,
): Promise<ExecuteSafeDeleteResult> => {
  const fn = getDesktopNamespace('fs')?.executeSafeDelete;
  return fn
    ? fn(input)
    : Promise.resolve({
        ok: false,
        applied: false,
        dryRun: Boolean(input.dryRun),
        opId: '',
        report: {
          target: input.target,
          basisRevision: 'unavailable',
          exists: false,
          autoCleanableRefs: [],
          reassignableRefs: [],
          hardNarrativeConflicts: [],
          summaryZh: '桌面安全删除接口不可用。',
        },
        removedRefs: [],
        updatedRefs: [],
        externalCleanupHints: [],
        sqliteCleanedRows: 0,
        error: 'desktop-bridge-unavailable',
      });
};

export const rollbackLatestChapter = (
  input: ExecuteChapterRollbackInput,
): Promise<ExecuteChapterRollbackResult> => {
  const fn = getDesktopNamespace('fs')?.rollbackLatestChapter;
  return fn
    ? fn(input)
    : Promise.resolve({
        ok: false,
        rolledBack: false,
        dryRun: Boolean(input.dryRun),
        opId: '',
        chapterId: input.chapterId ?? '',
        episodeIds: [],
        policy: input.policy ?? 'rollback_latest_keep_episode',
        removedRefs: [],
        updatedRefs: [],
        sqliteSummary: {
          removedChunkAndSummaryEntries: 0,
          removedChapterSummaries: 0,
          removedWorldPatches: 0,
          removedWorldSlices: 0,
          removedWorldGenerations: 0,
          rolledBackCustomDeltas: 0,
          removedMentions: 0,
          removedFeedbackRows: 0,
        },
        error: 'desktop-bridge-unavailable',
      });
};

export const listDeleteTrash = (
  input: ListTrashEntriesInput,
): Promise<{ entries: TrashManifest[] }> => {
  const fn = getDesktopNamespace('fs')?.listDeleteTrash;
  return fn ? fn(input) : Promise.resolve({ entries: [] });
};

export const restoreDeleteTrash = (
  input: RestoreTrashEntryInput,
): Promise<RestoreTrashEntryResult> => {
  const fn = getDesktopNamespace('fs')?.restoreDeleteTrash;
  return fn
    ? fn(input)
    : Promise.resolve({
        ok: false,
        restored: false,
        opId: input.opId,
        restoredFiles: [],
        restoredSqliteRows: 0,
        error: 'desktop-bridge-unavailable',
      });
};

export const deleteDeepInquiryRun = (input: {
  projectPath: string;
  runId: string;
}): Promise<DeleteDeepInquiryRunResult> => {
  const fn = getDesktopNamespace('deepInquiry')?.deleteDeepInquiryRun;
  return fn
    ? fn(input)
    : Promise.resolve({
        ok: false,
        deleted: false,
        runId: input.runId,
        removedDbRows: 0,
        removedArtifactPaths: [],
      });
};

export const deleteDeepReadingSession = (input: {
  projectPath: string;
  sessionId: string;
}): Promise<DeleteDeepReadingSessionResult> => {
  const fn = getDesktopNamespace('deepInquiry')?.deleteDeepReadingSession;
  return fn
    ? fn(input)
    : Promise.resolve({
        ok: false,
        deleted: false,
        sessionId: input.sessionId,
        removedDbRows: 0,
        removedArtifactPaths: [],
      });
};
