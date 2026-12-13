import type {
  AdoptAssetAsBaseImageResult,
  AtlasProjectSnapshot,
  AtlasProjectSnapshotOptions,
  BootstrapAtlasFromProjectOptions,
  BootstrapAtlasFromProjectResult,
  SpatialContinuityIssue,
} from '@closure/shared-contracts';
import { callDesktop } from './callDesktop';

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
