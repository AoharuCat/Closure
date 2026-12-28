import {
  WORKBENCH_SOURCE_UPDATE_STAGES,
  type SourceUpdateCatalogRow,
  type SourceUpdateCatalogWork,
  type SourceUpdateReadView,
  type WorkbenchSourceUpdateFindResult,
  type WorkbenchSourceUpdatePrepareInput,
  type WorkbenchSourceUpdateStage,
  type WorkbenchSourceUpdateView,
} from '@closure/shared-contracts';

export type SourceUpdateTaskItem = WorkbenchSourceUpdateFindResult['items'][number];
export type SourceUpdatePendingAction = {
  input: WorkbenchSourceUpdatePrepareInput;
  operation?: WorkbenchSourceUpdateView['operation'];
  packetHash?: string;
};
export type SourceUpdatePendingResume = {
  operation: WorkbenchSourceUpdateView['operation'];
  packetHash: string;
  actionId: string;
};
export type SourceUpdateUiError =
  | 'readFailed'
  | 'saveFailed'
  | 'sourceChanged'
  | 'existingAction'
  | 'reconcileInProgress'
  | 'unknown'
  | 'scopeChanged'
  | 'selectionLimit';

export type SourceUpdatesState = {
  sourceUpdatesMode: 'closed' | 'detail' | 'batch';
  sourceUpdatesChapterId: string | null;
  sourceUpdatesDetailOpen: boolean;
  sourceUpdatesRows: Record<string, SourceUpdateCatalogRow>;
  sourceUpdatesWork: SourceUpdateCatalogWork | null;
  sourceUpdatesCheckedAt: number | null;
  sourceUpdatesSelected: string[];
  sourceUpdatesStages: WorkbenchSourceUpdateStage[];
  sourceUpdatesTasks: SourceUpdateTaskItem[];
  sourceUpdatesTasksCursor: string | null;
  sourceUpdatesTasksHasPrevious: boolean;
  sourceUpdatesTasksReadFailed: boolean;
  sourceUpdatesView: SourceUpdateReadView | null;
  sourceUpdatesPending: SourceUpdatePendingAction | null;
  sourceUpdatesResume: SourceUpdatePendingResume | null;
  sourceUpdatesBusy: boolean;
  sourceUpdatesControlBusy: boolean;
  sourceUpdatesLoading: boolean;
  sourceUpdatesError: SourceUpdateUiError | null;
  showSourceUpdates: (mode: 'detail' | 'batch', chapterId?: string) => void;
  closeSourceUpdates: () => void;
  closeSourceUpdatesDetail: () => void;
  clearSourceUpdatesSelection: () => void;
  selectSourceUpdates: (ids: readonly string[], selected: boolean) => void;
  setSourceUpdatesStages: (stages: WorkbenchSourceUpdateStage[]) => void;
  loadSourceUpdatesRows: (ids: readonly string[]) => Promise<void>;
  loadSourceUpdatesTasks: (next?: boolean) => Promise<void>;
  loadPreviousSourceUpdatesTasks: () => Promise<void>;
  viewSourceUpdate: (item: SourceUpdateTaskItem) => Promise<void>;
  refreshSourceUpdate: (more?: boolean) => Promise<void>;
  beginSourceUpdate: (chapterIds?: readonly string[]) => Promise<void>;
  checkPendingSourceUpdate: () => Promise<void>;
  continueSourceUpdate: () => Promise<void>;
  resumeSourceUpdate: () => Promise<void>;
  resendSourceUpdate: () => Promise<void>;
  stopSourceUpdate: () => Promise<void>;
  reconcileSourceUpdate: () => Promise<void>;
};

export const initialSourceUpdatesState = () => ({
  sourceUpdatesMode: 'closed' as const,
  sourceUpdatesChapterId: null,
  sourceUpdatesDetailOpen: false,
  sourceUpdatesRows: {} as Record<string, SourceUpdateCatalogRow>,
  sourceUpdatesWork: null as SourceUpdateCatalogWork | null,
  sourceUpdatesCheckedAt: null as number | null,
  sourceUpdatesSelected: [] as string[],
  sourceUpdatesStages: [...WORKBENCH_SOURCE_UPDATE_STAGES] as WorkbenchSourceUpdateStage[],
  sourceUpdatesTasks: [] as SourceUpdateTaskItem[],
  sourceUpdatesTasksCursor: null as string | null,
  sourceUpdatesTasksHasPrevious: false,
  sourceUpdatesView: null as SourceUpdateReadView | null,
  sourceUpdatesTasksReadFailed: false,
  sourceUpdatesPending: null as SourceUpdatePendingAction | null,
  sourceUpdatesResume: null as SourceUpdatePendingResume | null,
  sourceUpdatesBusy: false,
  sourceUpdatesControlBusy: false,
  sourceUpdatesLoading: false,
  sourceUpdatesError: null as SourceUpdateUiError | null,
});

export const sourceUpdateOperationKey = (operation: WorkbenchSourceUpdateView['operation']) =>
  JSON.stringify([operation.projectPath, operation.sessionId, operation.originalRequestId]);

export const withoutAxisUsage = (view: SourceUpdateReadView | null) =>
  view ? { ...view, axisUsage: undefined } : null;

export function getCatalogStageState(
  row: SourceUpdateCatalogRow | undefined,
  stage: WorkbenchSourceUpdateStage,
): SourceUpdateCatalogRow['world'] | undefined {
  if (!row) return undefined;
  switch (stage) {
    case 'world':
      return row.world;
    case 'summary':
      return row.summary;
    case 'index':
      return row.index;
    case 'promise':
      return row.promise;
    case 'arc':
      return row.arc;
    case 'mention':
      return row.mention;
    case 'story-sync':
      return row.storySync;
    case 'atlas':
      return row.atlas;
    case 'world-sim':
      return row.worldSim;
  }
}

export function isNotApplicableStageState(
  stageState: { status?: string; reason?: string } | undefined,
): boolean {
  if (!stageState) return false;
  if (stageState.status === 'not-applicable') return true;
  return Boolean(
    stageState.status === 'unavailable' &&
      stageState.reason &&
      /(?:not[-_]?applicable|world[-_]?sim[-_]?disabled|stage[-_]?disabled|disabled)/i.test(
        stageState.reason,
      ),
  );
}

export function isStageSettled(
  stageState: { status?: string; reason?: string } | undefined,
): boolean {
  if (!stageState) return false;
  return stageState.status === 'current' || isNotApplicableStageState(stageState);
}

export function canUpdateSourceRow(
  row: SourceUpdateCatalogRow | undefined,
  stages: readonly WorkbenchSourceUpdateStage[],
): boolean {
  return (
    row !== undefined &&
    row.sourceState.status === 'current' &&
    row.episodeId !== undefined &&
    row.episodeIndex !== undefined &&
    stages.length > 0 &&
    stages.every((stage) => {
      const stageState = getCatalogStageState(row, stage);
      return stageState?.status !== 'unavailable' || isNotApplicableStageState(stageState);
    }) &&
    stages.some((stage) => {
      const stageState = getCatalogStageState(row, stage);
      return stageState !== undefined && !isStageSettled(stageState);
    })
  );
}
