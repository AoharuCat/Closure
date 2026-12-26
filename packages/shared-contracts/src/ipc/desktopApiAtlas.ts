import type {
  AtlasEcosystemApi,
  AtlasWorkspaceApi,
  WorldChangedEvent,
  WorldCustomTableDeleteRequest,
  WorldCustomTableDeleteResponse,
  WorldCustomTableDetailRequest,
  WorldCustomTableDetailResponse,
  WorldCustomTableMutateRequest,
  WorldCustomTableMutateResponse,
  WorldCustomTableUpsertRequest,
  WorldCustomTableUpsertResponse,
  WorldCustomTablesListRequest,
  WorldCustomTablesListResponse,
  WorldOverview,
  WorldOverviewRequest,
  WorldSliceDetail,
  WorldSliceDetailRequest,
  WorldSubjectDetail,
  WorldSubjectDetailRequest,
} from '../index';
import type {
  AuditChapterPovIpcInput,
  AuditChapterPovIpcResult,
  ForeshadowFooterReminderDto,
  ForeshadowFooterReminderIpcInput,
  ForeshadowGanttIpcInput,
  ForeshadowGanttProjectionDto,
  NextVolumeOpeningContextDto,
  NextVolumeOpeningContextIpcInput,
  UpsertForeshadowIpcInput,
  UpsertForeshadowIpcResult,
} from './cocreationKernelTypes';
import type {
  GetDriftLedgerInput,
  GetDriftLedgerResult,
  GetEpistemicSummaryInput,
  ListDepictionExposureInput,
  ListDepictionExposureResult,
  ResetDepictionExposureInput,
  ResetDepictionExposureResult,
  ResetDriftLedgerInput,
  ResetDriftLedgerResult,
  WorldEpistemicSummaryResult,
} from '../contracts/depiction-drift-epistemic';

export type AtlasDesktopApi = AtlasWorkspaceApi &
  AtlasEcosystemApi & {
    listSyncConflicts(input: {
      projectPath: string;
      requestId: string;
      status?: 'open' | 'resolved' | 'dismissed' | 'all';
    }): Promise<unknown>;
    resolveSyncConflict(input: {
      projectPath: string;
      requestId: string;
      conflictId: string;
      resolution: 'resolved' | 'dismissed';
      note?: string;
    }): Promise<unknown>;
    clearSyncConflicts(input: {
      projectPath: string;
      requestId: string;
      onlyClosed?: boolean;
    }): Promise<unknown>;
  };

export interface WorldDesktopApi {
  worldOverview(input: WorldOverviewRequest): Promise<WorldOverview>;
  worldSliceDetail(input: WorldSliceDetailRequest): Promise<WorldSliceDetail>;
  worldSubjectDetail(input: WorldSubjectDetailRequest): Promise<WorldSubjectDetail>;
  onWorldChanged(callback: (event: WorldChangedEvent) => void): () => void;
  worldCustomTablesList(
    input: WorldCustomTablesListRequest,
  ): Promise<WorldCustomTablesListResponse>;
  worldCustomTableDetail(
    input: WorldCustomTableDetailRequest,
  ): Promise<WorldCustomTableDetailResponse>;
  worldCustomTableUpsert(
    input: WorldCustomTableUpsertRequest,
  ): Promise<WorldCustomTableUpsertResponse>;
  worldCustomTableMutate(
    input: WorldCustomTableMutateRequest,
  ): Promise<WorldCustomTableMutateResponse>;
  worldCustomTableDelete(
    input: WorldCustomTableDeleteRequest,
  ): Promise<WorldCustomTableDeleteResponse>;
  getForeshadowFooterReminder(
    input: ForeshadowFooterReminderIpcInput,
  ): Promise<ForeshadowFooterReminderDto>;
  getForeshadowGantt(input: ForeshadowGanttIpcInput): Promise<ForeshadowGanttProjectionDto>;
  upsertForeshadowItem(input: UpsertForeshadowIpcInput): Promise<UpsertForeshadowIpcResult>;
  getNextVolumeOpeningContext(
    input: NextVolumeOpeningContextIpcInput,
  ): Promise<NextVolumeOpeningContextDto | null>;
  auditChapterPov(input: AuditChapterPovIpcInput): Promise<AuditChapterPovIpcResult>;
  listDepictionExposure(input: ListDepictionExposureInput): Promise<ListDepictionExposureResult>;
  resetDepictionExposure(input: ResetDepictionExposureInput): Promise<ResetDepictionExposureResult>;
  getDriftLedger(input: GetDriftLedgerInput): Promise<GetDriftLedgerResult>;
  resetDriftLedger(input: ResetDriftLedgerInput): Promise<ResetDriftLedgerResult>;
  getEpistemicSummary(input: GetEpistemicSummaryInput): Promise<WorldEpistemicSummaryResult>;
}
