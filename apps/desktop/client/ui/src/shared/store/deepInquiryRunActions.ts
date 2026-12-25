import type {
  BranchDryRunMergeReport,
  DeepInquiryBranchMetadata,
  DeepInquiryBranchMergeStatus,
  DeepInquiryControlResult,
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  DeleteDeepInquiryRunResult,
} from '@closure/shared-contracts';
import {
  deepInquiryApi,
  hasDeepInquiryBridge,
  type DeepInquiryBranchDiscardResult,
  type DeepInquiryBranchDryRunResult,
  type DeepInquiryBranchMergeResult,
  type DeepInquiryRunSummaryWithArchive,
} from '../api/deepInquiryApi';
import { translate } from '../i18n/useI18n';
import { notifySandboxReadonly } from '../../features/tour/sandboxGuard';
import {
  buildArchivedRunStatePatch,
  buildDeletedRunStatePatch,
  dropRecordKey,
  patchRunSummaryInState,
} from './deepInquiryStateHelpers';
import type { DeepInquiryBranchActionBusyKind, DeepInquiryStoreState } from './deepInquiryTypes';

type SandboxCheckProject = {
  path: string;
  projectId?: string;
  isSandboxShowcase?: boolean;
};

export function isShowcaseSandboxProjectLike(
  project: SandboxCheckProject | null | undefined,
): boolean {
  if (!project) return false;
  return Boolean(project.isSandboxShowcase) || project.projectId === '00000';
}

export interface DeepInquiryRunActionsHost {
  get: () => DeepInquiryStoreState & {
    currentProject?: SandboxCheckProject | null;
    resolvedLocale?: string;
  };
  set: (
    partial:
      | Partial<DeepInquiryStoreState>
      | ((state: DeepInquiryStoreState) => Partial<DeepInquiryStoreState>),
  ) => void;
  resolveProjectPath: (explicit?: string) => string | null;
  getProjectEpoch: () => number;
  isCurrentProjectScope: (originEpoch: number, projectPath: string) => boolean;
  invalidateCurrentRunDetail: () => void;
  onStreamingChanged?: (projectPath: string, streaming: Record<string, string>) => void;
}

function patchRunArchivedState(
  run: DeepInquiryRunSummary,
  archivedAtMs: number | undefined,
): DeepInquiryRunSummary {
  const next: DeepInquiryRunSummaryWithArchive = { ...(run as DeepInquiryRunSummaryWithArchive) };
  if (archivedAtMs === undefined) {
    delete next.archivedAtMs;
  } else {
    next.archivedAtMs = archivedAtMs;
  }
  return next;
}

function deriveMergeStatusFromReport(
  currentStatus: DeepInquiryBranchMergeStatus,
  report: BranchDryRunMergeReport,
): DeepInquiryBranchMergeStatus {
  if (
    report.status === 'conflict' ||
    report.conflicts.length > 0 ||
    report.lockedConflictCount > 0
  ) {
    return 'ready_conflict';
  }
  if (currentStatus === 'ready_conflict' && report.canDirectMerge) {
    return 'ready_clean';
  }
  if (currentStatus === 'ready_clean' && !report.canDirectMerge && report.status !== 'empty') {
    return 'ready_conflict';
  }
  return currentStatus;
}

function patchBranchMetadata(
  existing: DeepInquiryBranchMetadata | undefined,
  patch: Partial<DeepInquiryBranchMetadata>,
): DeepInquiryBranchMetadata {
  return {
    workspaceMode: existing?.workspaceMode ?? 'branch_workspace',
    mergeStatus: existing?.mergeStatus ?? 'active',
    commitCount: existing?.commitCount ?? 0,
    journalOpCount: existing?.journalOpCount ?? 0,
    ...existing,
    ...patch,
  };
}

function patchRunBranchInState(
  state: DeepInquiryStoreState,
  runId: string,
  patch: Partial<DeepInquiryBranchMetadata>,
): Pick<DeepInquiryStoreState, 'diRuns' | 'diCurrentDetail' | 'diDetailByRunId'> {
  const diRuns = state.diRuns.map((run) =>
    run.runId === runId
      ? { ...run, branchMetadata: patchBranchMetadata(run.branchMetadata, patch) }
      : run,
  );
  const patchDetail = (d: DeepInquiryDetailResult): DeepInquiryDetailResult => {
    const nextMeta = patchBranchMetadata(d.branchMetadata ?? d.run?.branchMetadata, patch);
    return {
      ...d,
      branchMetadata: nextMeta,
      ...(d.run ? { run: { ...d.run, branchMetadata: nextMeta } } : {}),
    };
  };
  const cached = state.diDetailByRunId[runId];
  const nextCached = cached ? patchDetail(cached) : undefined;
  const diDetailByRunId = nextCached
    ? { ...state.diDetailByRunId, [runId]: nextCached }
    : state.diDetailByRunId;
  const diCurrentDetail =
    state.diCurrentRunId === runId
      ? (nextCached ?? (state.diCurrentDetail ? patchDetail(state.diCurrentDetail) : null))
      : state.diCurrentDetail;
  return { diRuns, diCurrentDetail, diDetailByRunId };
}

function isConflictMergeFailure(res: DeepInquiryBranchMergeResult): boolean {
  if (res.reason === 'not_clean_for_direct_merge' || res.reason === 'unresolved_conflicts') {
    return true;
  }
  const rep = res.report;
  return Boolean(
    rep && (rep.status === 'conflict' || rep.conflicts.length > 0 || rep.lockedConflictCount > 0),
  );
}

function localizeBranchMergeFailure(
  locale: string,
  res: DeepInquiryBranchMergeResult,
  conflictDetected: boolean,
): string {
  switch (res.reason) {
    case 'dual_track_adult_rejected':
      return translate(locale, 'deepInquiryPanorama.branchMerge.reason_dual_track_adult_rejected');
    case 'journal_replay_failed':
      return translate(locale, 'deepInquiryPanorama.branchMerge.reason_journal_replay_failed');
    case 'missing_branch_metadata':
      return translate(locale, 'deepInquiryPanorama.branchMerge.reason_missing_branch_metadata');
    case 'empty_merge':
      return translate(locale, 'deepInquiryPanorama.branchMerge.reason_empty_merge');
    case 'not_clean_for_direct_merge':
    case 'unresolved_conflicts':
      return translate(locale, 'deepInquiryPanorama.branchMerge.liveConflictDetectedError', {
        count: Math.max(1, res.report?.conflicts.length ?? 1),
      });
    default:
      if (conflictDetected) {
        return translate(locale, 'deepInquiryPanorama.branchMerge.liveConflictDetectedError', {
          count: Math.max(1, res.report?.conflicts.length ?? 1),
        });
      }
      if (res.error && res.error.trim().length > 0) {
        return res.error;
      }
      return translate(locale, 'deepInquiryPanorama.branchMerge.mergeFailedGeneric');
  }
}

let branchReqSeq = 0;
const latestBranchSeqByRunId = new Map<string, number>();

export function resetDeepInquiryBranchSeqTracking(): void {
  latestBranchSeqByRunId.clear();
}

export function createDeepInquiryRunActions(
  host: DeepInquiryRunActionsHost,
): Pick<
  DeepInquiryStoreState,
  | 'diArchiveRun'
  | 'diUnarchiveRun'
  | 'diDeleteRun'
  | 'diBranchDryRun'
  | 'diDirectMergeInquiryBranch'
  | 'diDiscardInquiryBranch'
  | 'diClearBranchError'
> {
  const {
    get,
    set,
    resolveProjectPath,
    getProjectEpoch,
    isCurrentProjectScope,
    invalidateCurrentRunDetail,
    onStreamingChanged,
  } = host;

  const claimBranchSeq = (runId: string): number => {
    const seq = ++branchReqSeq;
    latestBranchSeqByRunId.set(runId, seq);
    return seq;
  };

  const isLatestBranchSeq = (runId: string, seq: number): boolean =>
    latestBranchSeqByRunId.get(runId) === seq;

  const setBranchBusy = (runId: string, kind: DeepInquiryBranchActionBusyKind | null) => {
    set((state) => ({
      diBranchBusyByRunId: kind
        ? { ...state.diBranchBusyByRunId, [runId]: kind }
        : dropRecordKey(state.diBranchBusyByRunId, runId),
    }));
  };

  return {
    diArchiveRun: async (runId): Promise<DeepInquiryControlResult | null> => {
      const projectPath = resolveProjectPath();
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.archiveRun(projectPath, runId);
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          const closingCurrent = get().diCurrentRunId === runId;
          if (closingCurrent) invalidateCurrentRunDetail();
          const nowMs = Date.now();
          set((state) => buildArchivedRunStatePatch(state, runId, res.run, nowMs, projectPath));
          void get().diLoadRuns();
        } else if (res.error) {
          set({ diRunsError: res.error });
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        set({ diRunsError: err instanceof Error ? err.message : String(err) });
        return null;
      }
    },

    diUnarchiveRun: async (runId): Promise<DeepInquiryControlResult | null> => {
      const projectPath = resolveProjectPath();
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.unarchiveRun(projectPath, runId);
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          set((state) => {
            const base =
              res.run ??
              state.diRuns.find((r) => r.runId === runId) ??
              state.diDetailByRunId[runId]?.run ??
              state.diCurrentDetail?.run;
            const nextRun = res.run ?? (base ? patchRunArchivedState(base, undefined) : undefined);
            return nextRun
              ? { diRunsError: null, ...patchRunSummaryInState(state, nextRun) }
              : { diRunsError: null };
          });
          void get().diLoadRuns();
        } else if (res.error) {
          set({ diRunsError: res.error });
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        set({ diRunsError: err instanceof Error ? err.message : String(err) });
        return null;
      }
    },

    diDeleteRun: async (runId): Promise<DeleteDeepInquiryRunResult | null> => {
      const projectPath = resolveProjectPath();
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.deleteRun(projectPath, runId);
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          const closingCurrent = get().diCurrentRunId === runId;
          if (closingCurrent) invalidateCurrentRunDetail();
          let prunedStreaming: Record<string, string> | null = null;
          set((state) => {
            const patch = buildDeletedRunStatePatch(state, runId, projectPath);
            if (patch.diStreamingByCard && patch.diStreamingByCard !== state.diStreamingByCard) {
              prunedStreaming = patch.diStreamingByCard;
            }
            return patch;
          });
          if (prunedStreaming) onStreamingChanged?.(projectPath, prunedStreaming);
          void get().diLoadRuns();
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        set({ diRunsError: err instanceof Error ? err.message : String(err) });
        return null;
      }
    },

    diBranchDryRun: async (input): Promise<DeepInquiryBranchDryRunResult | null> => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      const seq = claimBranchSeq(input.runId);
      set((state) => ({
        diBranchBusyByRunId: { ...state.diBranchBusyByRunId, [input.runId]: 'dry_run' },
        diBranchErrorByRunId: dropRecordKey(state.diBranchErrorByRunId, input.runId),
      }));
      try {
        const res = await deepInquiryApi.branchDryRun({
          projectPath,
          runId: input.runId,
          ...(input.selection ? { selection: input.selection } : {}),
        });
        if (
          !isCurrentProjectScope(originEpoch, projectPath) ||
          !isLatestBranchSeq(input.runId, seq)
        ) {
          return res;
        }
        if (res.ok && res.report) {
          const report = res.report;
          set((state) => {
            const existingMeta =
              (state.diCurrentRunId === input.runId
                ? (state.diCurrentDetail?.branchMetadata ??
                  state.diCurrentDetail?.run?.branchMetadata)
                : undefined) ?? state.diRuns.find((r) => r.runId === input.runId)?.branchMetadata;
            const currentStatus = existingMeta?.mergeStatus ?? 'ready_clean';
            const nextStatus = deriveMergeStatusFromReport(currentStatus, report);
            const patched = patchRunBranchInState(state, input.runId, {
              branchName: report.branchName,
              baseCommitOid: report.baseCommitOid,
              headCommitOid: report.branchHeadOid,
              journalOpCount: report.journalOpCount,
              lastDryRunAt: report.generatedAt,
              mergeReport: report,
              mergeStatus: nextStatus,
            });
            return {
              ...patched,
              diBranchDryRunByRunId: { ...state.diBranchDryRunByRunId, [input.runId]: report },
              diBranchBusyByRunId: dropRecordKey(state.diBranchBusyByRunId, input.runId),
              diBranchErrorByRunId: dropRecordKey(state.diBranchErrorByRunId, input.runId),
            };
          });
        } else {
          set((state) => ({
            diBranchBusyByRunId: dropRecordKey(state.diBranchBusyByRunId, input.runId),
            ...(res.error
              ? {
                  diBranchErrorByRunId: { ...state.diBranchErrorByRunId, [input.runId]: res.error },
                }
              : {}),
          }));
        }
        return res;
      } catch (err) {
        if (
          !isCurrentProjectScope(originEpoch, projectPath) ||
          !isLatestBranchSeq(input.runId, seq)
        ) {
          return null;
        }
        const message = err instanceof Error ? err.message : String(err);
        set((state) => ({
          diBranchBusyByRunId: dropRecordKey(state.diBranchBusyByRunId, input.runId),
          diBranchErrorByRunId: { ...state.diBranchErrorByRunId, [input.runId]: message },
        }));
        return null;
      }
    },

    diDirectMergeInquiryBranch: async (input): Promise<DeepInquiryBranchMergeResult | null> => {
      const stateBefore = get();
      if (isShowcaseSandboxProjectLike(stateBefore.currentProject)) {
        const locale = stateBefore.resolvedLocale ?? 'zh-CN';
        notifySandboxReadonly(locale);
        const error = translate(locale, 'deepInquiryPanorama.branchMerge.sandboxReadonlyError');
        set((state) => ({
          diBranchErrorByRunId: { ...state.diBranchErrorByRunId, [input.runId]: error },
        }));
        return { ok: false, reason: 'showcase_readonly', error };
      }
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      const seq = claimBranchSeq(input.runId);
      set((state) => ({
        diBranchBusyByRunId: { ...state.diBranchBusyByRunId, [input.runId]: 'merging' },
        diBranchErrorByRunId: dropRecordKey(state.diBranchErrorByRunId, input.runId),
      }));
      try {
        const res = await deepInquiryApi.branchMerge({
          projectPath,
          runId: input.runId,
          ...(input.selection ? { selection: input.selection } : {}),
          requireCleanDirectMerge: input.requireCleanDirectMerge ?? true,
          ...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
          ...(input.deleteBranchAfter !== undefined
            ? { deleteBranchAfter: input.deleteBranchAfter }
            : {}),
        });
        if (
          !isCurrentProjectScope(originEpoch, projectPath) ||
          !isLatestBranchSeq(input.runId, seq)
        ) {
          return res;
        }
        if (res.ok) {
          set((state) => {
            const patched = patchRunBranchInState(state, input.runId, {
              mergeStatus: 'merged',
              ...(res.mergeCommitOid ? { mergeCommitOid: res.mergeCommitOid } : {}),
              ...(res.preMergeSnapshotOid ? { preMergeSnapshotOid: res.preMergeSnapshotOid } : {}),
              ...(res.report
                ? {
                    mergeReport: res.report,
                    lastDryRunAt: res.report.generatedAt,
                    journalOpCount: res.report.journalOpCount,
                  }
                : {}),
            });
            return {
              ...patched,
              diBranchBusyByRunId: dropRecordKey(state.diBranchBusyByRunId, input.runId),
              diBranchErrorByRunId: dropRecordKey(state.diBranchErrorByRunId, input.runId),
              ...(res.report
                ? {
                    diBranchDryRunByRunId: {
                      ...state.diBranchDryRunByRunId,
                      [input.runId]: res.report,
                    },
                  }
                : {}),
            };
          });
          if (get().diCurrentRunId === input.runId) {
            await get().diRefreshCurrentRun();
          }
          void get().diLoadRuns();
          return res;
        }

        const locale = get().resolvedLocale ?? 'zh-CN';
        const replayFailed = res.reason === 'journal_replay_failed';
        const conflictDetected = !replayFailed && isConflictMergeFailure(res);
        const errorText = localizeBranchMergeFailure(locale, res, conflictDetected);

        set((state) => {
          const baseReportPatch: Partial<DeepInquiryBranchMetadata> = res.report
            ? {
                branchName: res.report.branchName,
                baseCommitOid: res.report.baseCommitOid,
                headCommitOid: res.report.branchHeadOid,
                journalOpCount: res.report.journalOpCount,
                lastDryRunAt: res.report.generatedAt,
                mergeReport: res.report,
              }
            : {};
          const branchPatch: Partial<DeepInquiryBranchMetadata> | null = replayFailed
            ? {
                ...baseReportPatch,
                mergeStatus: 'failed' as const,
                ...(res.mergeCommitOid ? { mergeCommitOid: res.mergeCommitOid } : {}),
                ...(res.preMergeSnapshotOid
                  ? { preMergeSnapshotOid: res.preMergeSnapshotOid }
                  : {}),
              }
            : conflictDetected
              ? { ...baseReportPatch, mergeStatus: 'ready_conflict' as const }
              : res.report
                ? baseReportPatch
                : null;
          const patched = branchPatch ? patchRunBranchInState(state, input.runId, branchPatch) : {};
          return {
            ...patched,
            ...(res.report
              ? {
                  diBranchDryRunByRunId: {
                    ...state.diBranchDryRunByRunId,
                    [input.runId]: res.report,
                  },
                }
              : {}),
            diBranchBusyByRunId: dropRecordKey(state.diBranchBusyByRunId, input.runId),
            diBranchErrorByRunId: { ...state.diBranchErrorByRunId, [input.runId]: errorText },
          };
        });
        if (replayFailed) {
          if (get().diCurrentRunId === input.runId) {
            await get().diRefreshCurrentRun();
          }
          void get().diLoadRuns();
        }
        return res;
      } catch (err) {
        if (
          !isCurrentProjectScope(originEpoch, projectPath) ||
          !isLatestBranchSeq(input.runId, seq)
        ) {
          return null;
        }
        const message = err instanceof Error ? err.message : String(err);
        set((state) => ({
          diBranchBusyByRunId: dropRecordKey(state.diBranchBusyByRunId, input.runId),
          diBranchErrorByRunId: { ...state.diBranchErrorByRunId, [input.runId]: message },
        }));
        return null;
      }
    },

    diDiscardInquiryBranch: async (input): Promise<DeepInquiryBranchDiscardResult | null> => {
      const stateBefore = get();
      if (isShowcaseSandboxProjectLike(stateBefore.currentProject)) {
        const locale = stateBefore.resolvedLocale ?? 'zh-CN';
        notifySandboxReadonly(locale);
        const error = translate(locale, 'deepInquiryPanorama.branchMerge.sandboxReadonlyError');
        set((state) => ({
          diBranchErrorByRunId: { ...state.diBranchErrorByRunId, [input.runId]: error },
        }));
        return { ok: false, error };
      }
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      const seq = claimBranchSeq(input.runId);
      set((state) => ({
        diBranchBusyByRunId: { ...state.diBranchBusyByRunId, [input.runId]: 'discarding' },
        diBranchErrorByRunId: dropRecordKey(state.diBranchErrorByRunId, input.runId),
      }));
      try {
        const res = await deepInquiryApi.branchDiscard({ projectPath, runId: input.runId });
        if (
          !isCurrentProjectScope(originEpoch, projectPath) ||
          !isLatestBranchSeq(input.runId, seq)
        ) {
          return res;
        }
        if (res.ok) {
          set((state) => ({
            ...patchRunBranchInState(state, input.runId, {
              mergeStatus: 'discarded',
              ...(res.branchName ? { branchName: res.branchName } : {}),
            }),
            diBranchDryRunByRunId: dropRecordKey(state.diBranchDryRunByRunId, input.runId),
            diBranchBusyByRunId: dropRecordKey(state.diBranchBusyByRunId, input.runId),
            diBranchErrorByRunId: dropRecordKey(state.diBranchErrorByRunId, input.runId),
          }));
          if (get().diCurrentRunId === input.runId) {
            await get().diRefreshCurrentRun();
          }
          void get().diLoadRuns();
          return res;
        }
        const locale = get().resolvedLocale ?? 'zh-CN';
        const errorText =
          res.error && res.error.trim().length > 0
            ? res.error
            : translate(locale, 'deepInquiryPanorama.branchMerge.discardFailedGeneric');
        set((state) => ({
          diBranchBusyByRunId: dropRecordKey(state.diBranchBusyByRunId, input.runId),
          diBranchErrorByRunId: { ...state.diBranchErrorByRunId, [input.runId]: errorText },
        }));
        return res;
      } catch (err) {
        if (
          !isCurrentProjectScope(originEpoch, projectPath) ||
          !isLatestBranchSeq(input.runId, seq)
        ) {
          return null;
        }
        const message = err instanceof Error ? err.message : String(err);
        setBranchBusy(input.runId, null);
        set((state) => ({
          diBranchErrorByRunId: { ...state.diBranchErrorByRunId, [input.runId]: message },
        }));
        return null;
      }
    },

    diClearBranchError: (runId: string) => {
      set((state) => ({
        diBranchErrorByRunId: dropRecordKey(state.diBranchErrorByRunId, runId),
      }));
    },
  };
}
