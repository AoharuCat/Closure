import type {
  AdoptAssetAsBaseImageResult,
  AtlasProjectSnapshot,
  AtlasProjectSnapshotOptions,
  BootstrapAtlasFromProjectOptions,
  BootstrapAtlasFromProjectResult,
  SpatialContinuityIssue,
} from '@closure/shared-contracts';
import { callDesktop, hasDesktopMethod } from './callDesktop';
import { randomUUID } from '../util/id';

export type {
  AdoptAssetAsBaseImageInput,
  AdoptAssetAsBaseImageResult,
  AtlasCharacterCollisionAlert,
  AtlasCharacterPlacement,
  AtlasEcosystemApi,
  AtlasFogBindingSummary,
  AtlasLocationMetricCell,
  AtlasLocationMetricSummary,
  AtlasProjectSnapshot,
  AtlasProjectSnapshotOptions,
  AtlasSnapshotConnectionSummary,
  AtlasSnapshotDomainSummary,
  AtlasSnapshotLocationBinding,
  AtlasSnapshotMapSummary,
  AtlasSnapshotNeighborSummary,
  AtlasSnapshotUnmappedLocation,
  AtlasTerritoryOverlay,
  BootstrapAtlasFromProjectOptions,
  BootstrapAtlasFromProjectResult,
  PhaseSpatialAlignmentIssue,
  SpatialContinuityIssue,
  SpatialContinuityIssueCode,
} from '@closure/shared-contracts';

const UNAVAILABLE = 'atlas:ecosystem-bridge-unavailable';

const callAtlas = <
  M extends
    | 'getSnapshot'
    | 'bootstrapFromProject'
    | 'computeContinuityIssues'
    | 'adoptAssetAsBaseImage',
>(
  method: M,
  input: Parameters<import('@closure/shared-contracts').ClosureDesktopApi['atlas'][M]>[0],
) => {
  try {
    return callDesktop('atlas', method, ...([input] as never));
  } catch {
    throw new Error(UNAVAILABLE);
  }
};

export const getAtlasProjectSnapshot = (
  projectPath: string,
  opts?: AtlasProjectSnapshotOptions,
): Promise<AtlasProjectSnapshot> =>
  callAtlas('getSnapshot', {
    projectPath,
    ...(opts?.asOfChapterOrdinal !== undefined
      ? { asOfChapterOrdinal: opts.asOfChapterOrdinal }
      : {}),
    ...(opts?.viewpoint !== undefined ? { viewpoint: opts.viewpoint } : {}),
  }) as Promise<AtlasProjectSnapshot>;

export const bootstrapAtlasFromProject = (
  projectPath: string,
  opts: BootstrapAtlasFromProjectOptions,
): Promise<BootstrapAtlasFromProjectResult> =>
  callAtlas('bootstrapFromProject', {
    projectPath,
    mode: opts.mode,
    ...(opts.includeIds ? { includeIds: opts.includeIds } : {}),
    ...(opts.title ? { title: opts.title } : {}),
  }) as Promise<BootstrapAtlasFromProjectResult>;

export const computeSpatialContinuityIssues = (
  projectPath: string,
): Promise<SpatialContinuityIssue[]> =>
  callAtlas('computeContinuityIssues', { projectPath }) as Promise<SpatialContinuityIssue[]>;

export const adoptAssetAsBaseImage = (
  projectPath: string,
  input: { mapId: string; relativePath: string; placement?: unknown },
): Promise<AdoptAssetAsBaseImageResult> =>
  callAtlas('adoptAssetAsBaseImage', {
    projectPath,
    mapId: input.mapId,
    relativePath: input.relativePath,
    ...(input.placement !== undefined ? { placement: input.placement } : {}),
  }) as Promise<AdoptAssetAsBaseImageResult>;

export type AtlasSyncConflictReason =
  | 'author-lock'
  | 'hard-plot-conflict'
  | 'spatial-conflict'
  | 'review-uncertain'
  | 'preimage-or-validation-conflict';

export type AtlasSyncConflictStatus = 'open' | 'resolved' | 'dismissed';

export interface AtlasSyncConflictFindingDto {
  readonly code: string;
  readonly target?: {
    readonly collection: 'objects' | 'connections' | 'features';
    readonly id: string;
  };
  readonly message: string;
}

export interface AtlasSyncConflictItemDto {
  readonly id: string;
  readonly projectId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: AtlasSyncConflictStatus;
  readonly reason: AtlasSyncConflictReason;
  readonly summary: string;
  readonly source: {
    readonly episodeId?: string;
    readonly chapterId?: string;
    readonly runId?: string;
    readonly operationId?: string;
    readonly locationObjectId?: string;
    readonly locationId?: string;
    readonly intent?: 'design_revision' | 'story_change';
  };
  readonly targetIds: readonly string[];
  readonly lockedTargetIds: readonly string[];
  readonly findings: readonly AtlasSyncConflictFindingDto[];
  readonly diagnostics: ReadonlyArray<{ readonly code: string; readonly message: string }>;
  readonly resolutionNote?: string;
  readonly resolvedAt?: string;
}

export interface AtlasSyncConflictInboxStateDto {
  readonly items: readonly AtlasSyncConflictItemDto[];
  readonly openCount: number;
  readonly totalCount: number;
  readonly updatedAt: string | null;
}

export interface ResolveAtlasSyncConflictResultDto {
  readonly item: AtlasSyncConflictItemDto | null;
  readonly openCount: number;
}

export interface ClearAtlasSyncConflictsResultDto {
  readonly clearedCount: number;
  readonly inbox: AtlasSyncConflictInboxStateDto;
}

export const hasAtlasSyncConflictBridge = (): boolean =>
  hasDesktopMethod('atlas', 'listSyncConflicts') &&
  hasDesktopMethod('atlas', 'resolveSyncConflict') &&
  hasDesktopMethod('atlas', 'clearSyncConflicts');

export const listAtlasSyncConflicts = (
  projectPath: string,
  status: AtlasSyncConflictStatus | 'all' = 'open',
): Promise<AtlasSyncConflictInboxStateDto> =>
  callDesktop('atlas', 'listSyncConflicts', {
    projectPath,
    requestId: randomUUID(),
    status,
  }) as Promise<AtlasSyncConflictInboxStateDto>;

export const resolveAtlasSyncConflict = (
  projectPath: string,
  conflictId: string,
  resolution: 'resolved' | 'dismissed',
  note?: string,
): Promise<ResolveAtlasSyncConflictResultDto> =>
  callDesktop('atlas', 'resolveSyncConflict', {
    projectPath,
    requestId: randomUUID(),
    conflictId,
    resolution,
    ...(note?.trim() ? { note: note.trim() } : {}),
  }) as Promise<ResolveAtlasSyncConflictResultDto>;

export const clearAtlasSyncConflicts = (
  projectPath: string,
  onlyClosed = true,
): Promise<ClearAtlasSyncConflictsResultDto> =>
  callDesktop('atlas', 'clearSyncConflicts', {
    projectPath,
    requestId: randomUUID(),
    onlyClosed,
  }) as Promise<ClearAtlasSyncConflictsResultDto>;
