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
  BuildVolumeRetrospectiveIpcInput,
  ForeshadowFooterReminderDto,
  ForeshadowFooterReminderIpcInput,
  ForeshadowGanttIpcInput,
  ForeshadowGanttProjectionDto,
  NextVolumeOpeningContextDto,
  NextVolumeOpeningContextIpcInput,
  UpsertForeshadowIpcInput,
  UpsertForeshadowIpcResult,
  VolumeRetrospectiveRecordDto,
} from './cocreationKernelTypes';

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
  buildVolumeRetrospective(
    input: BuildVolumeRetrospectiveIpcInput,
  ): Promise<VolumeRetrospectiveRecordDto>;
  getVolumeRetrospective(input: {
    projectPath: string;
    projectId?: string;
    volumeId: string;
    targetChapterId?: string | null;
  }): Promise<VolumeRetrospectiveRecordDto | null>;
  updateVolumeRetrospectiveNotes(input: {
    projectPath: string;
    projectId?: string;
    sessionId?: string;
    volumeId: string;
    authorHighlights?: readonly string[];
    nextVolumeMandates?: readonly string[];
    ratingScope?: 'general' | 'adult_only';
    targetChapterId?: string | null;
    permissionMode?: 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';
  }): Promise<VolumeRetrospectiveRecordDto | null>;
  getNextVolumeOpeningContext(
    input: NextVolumeOpeningContextIpcInput,
  ): Promise<NextVolumeOpeningContextDto | null>;
  auditChapterPov(input: AuditChapterPovIpcInput): Promise<AuditChapterPovIpcResult>;
}
