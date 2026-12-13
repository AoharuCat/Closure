import type { CustomTableRow, CustomWorldTableDef } from '../contracts/world-custom-tables';
import { extractAtlasBindingTargetId } from './bindingTargetId';
import { evaluateCondition } from './route';
import {
  compareAdjacentSceneTravel,
  computeCalibratedTravelRoute,
  estimateConnectionTravel,
  readNarrativeSpatialExtension,
  readSpatialFogExtension,
  resolveTravelSpeedProfile,
  type CalibratedRouteResult,
  type SceneArtOverrideLike,
  type SpatialTransitionLike,
  type TravelSpeedPresetId,
  type TravelSpeedProfile,
} from './travel-calibration';
import type {
  AtlasDelta,
  AtlasWorkspace,
  BaseImagePlacementV1,
  Connection,
  NamespacedExtension,
  Point2,
  SpatialFogExtensionV1,
  SpatialFogVisibility,
  SpatialObject,
  TerritoryControlStatus,
} from './types';
import { cloneJson, isRecord, ownValue, stableStringify } from './validation';

// ── Shared Snapshot & Continuity DTOs (consumed by Shell IPC, Preload, UI API & Store) ──

export interface AtlasProjectSnapshotOptions {
  asOfChapterOrdinal?: number;
  viewpoint?: string;
}

export interface AtlasSnapshotDomainSummary {
  domainId: string;
  title: string;
  geometryKind: 'plane' | 'local3d' | 'topology';
  mapIds: string[];
}

export interface AtlasSnapshotMapSummary {
  mapId: string;
  title: string;
  domainId: string;
  viewKind: 'region' | 'floor' | 'topology';
  hasBaseImage: boolean;
  baseImageAssetId?: string;
  objectCount: number;
  connectionCount: number;
}

export interface AtlasSnapshotNeighborSummary {
  connectionId: string;
  objectId: string;
  locationId?: string;
  title: string;
  passageKind: Connection['passageKind'];
  direction: Connection['direction'];
  passableStatus: 'open' | 'conditional' | 'blocked' | 'secret' | 'unknown';
  distanceLabel?: string;
  durationLabel?: string;
  position?: Point2;
}

export interface AtlasSnapshotLocationBinding {
  objectId: string;
  locationId?: string;
  title: string;
  kind: SpatialObject['kind'];
  domainId: string;
  mapId?: string;
  mapTitle?: string;
  floorId?: string;
  parentObjectId?: string;
  hierarchyPath: string[];
  position?: Point2;
  storyState?: string;
  damageSummary?: string;
  controllingFactionId?: string;
  controlStatus?: TerritoryControlStatus;
  mapTierRank?: number;
  powerCeilingLabel?: string;
  tacticalTraits?: string[];
  fogVisibility: SpatialFogVisibility;
  surfaceFacadeTitle?: string;
  linkedPromiseId?: string;
  sceneIds: string[];
  neighborCount: number;
  neighbors: AtlasSnapshotNeighborSummary[];
}

export interface AtlasSnapshotUnmappedLocation {
  locationId: string;
  name: string;
  region?: string;
  locationType?: string;
  levelRange?: string;
  ceilingLimit?: string;
  suggestedObjectId?: string;
  matchReason?: 'exact-id' | 'exact-title' | 'alias';
}

export interface AtlasCharacterPlacement {
  characterId: string;
  sourceCardId?: string;
  name: string;
  role: 'protagonist' | 'ally' | 'rival' | 'neutral';
  objectId: string;
  locationId?: string;
  locationTitle: string;
  regionObjectId?: string;
  regionTitle?: string;
  mapId?: string;
  storyTime?: number;
  chapterOrdinal?: number;
  trailObjectIds: string[];
  trailLocationTitles: string[];
}

export type CharacterRelationTension =
  | 'hostile'
  | 'wanted'
  | 'surveillance'
  | 'emotional_tension'
  | 'ally';

export interface AtlasCharacterCollisionAlert {
  id: string;
  characterAId: string;
  characterAName: string;
  characterAObjectId: string;
  characterALocationTitle: string;
  characterBId: string;
  characterBName: string;
  characterBObjectId: string;
  characterBLocationTitle: string;
  hops: number;
  relationType: string;
  relationTension: CharacterRelationTension;
  durationLabel?: string;
  summary: string;
  severity: 'info' | 'warning';
}

export interface AtlasTerritoryOverlay {
  objectId: string;
  locationId?: string;
  title: string;
  mapId?: string;
  controllingFactionId: string | null;
  factionName?: string;
  controlStatus: TerritoryControlStatus;
  territoryColor?: string;
  reason?: string;
  storyTime?: number;
}

export interface AtlasFogBindingSummary {
  targetCollection: 'objects' | 'connections';
  targetId: string;
  targetTitle: string;
  locationId?: string;
  mapId?: string;
  defaultVisibility: SpatialFogVisibility;
  discoveredByCharacterIds: string[];
  readerUnlockedAtEpisodeId?: string;
  surfaceFacadeTitle?: string;
  surfaceFacadeNote?: string;
  linkedPromiseId?: string;
  linkedInfoReleaseEntryId?: string;
  promiseStatus?: string;
  isRevealedToReader: boolean;
}

export interface AtlasLocationMetricCell {
  key: string;
  label: string;
  value: unknown;
  displayValue: string;
  unit?: string;
}

export interface AtlasLocationMetricSummary {
  locationKey: string;
  locationId?: string;
  objectId?: string;
  locationTitle?: string;
  tableId: string;
  tableName: string;
  rowKey: string;
  primaryMetricKey?: string;
  primaryMetricLabel?: string;
  primaryMetricValue?: string | number;
  primaryMetricUnit?: string;
  metrics: AtlasLocationMetricCell[];
}

export interface AtlasSnapshotConnectionSummary {
  connectionId: string;
  fromObjectId: string;
  toObjectId?: string;
  passageKind: Connection['passageKind'];
  direction: Connection['direction'];
  passableStatus: 'open' | 'conditional' | 'blocked' | 'secret' | 'unknown';
  distanceLabel?: string;
  durationLabel?: string;
}

export interface AtlasProjectSnapshot {
  hasAtlas: boolean;
  revision: number;
  projectId?: string;
  asOfChapterOrdinal?: number;
  viewpoint?: string;
  domains: AtlasSnapshotDomainSummary[];
  maps: AtlasSnapshotMapSummary[];
  locationBindings: AtlasSnapshotLocationBinding[];
  unmappedLocations: AtlasSnapshotUnmappedLocation[];
  characterPlacements: AtlasCharacterPlacement[];
  collisionAlerts: AtlasCharacterCollisionAlert[];
  territoryOverlays: AtlasTerritoryOverlay[];
  fogBindings: AtlasFogBindingSummary[];
  customTableLocationMetrics: AtlasLocationMetricSummary[];
  syncInboxCount: number;
  connections?: AtlasSnapshotConnectionSummary[];
  phaseAlignments?: PhaseSpatialAlignmentIssue[];
}

export interface BootstrapAtlasFromProjectOptions {
  mode: 'region' | 'topology';
  includeIds?: string[];
  title?: string;
}

export interface BootstrapAtlasFromProjectResult {
  ok: boolean;
  createdCount: number;
  mapId?: string;
  revision?: number;
  createdObjectIds?: string[];
  message?: string;
}

export interface AdoptAssetAsBaseImageInput {
  mapId: string;
  relativePath: string;
  placement?:
    | BaseImagePlacementV1
    | {
        origin: Point2;
        xAxis: Point2;
        yAxis: Point2;
      };
}

export interface AdoptAssetAsBaseImageResult {
  ok: boolean;
  mapId: string;
  assetId?: string;
  revision?: number;
  width?: number;
  height?: number;
  message?: string;
}

export type SpatialContinuityIssueCode = 'spatial-travel-conflict' | 'spatial-secret-leak';

export interface SpatialContinuityIssue {
  id: string;
  issueCode: SpatialContinuityIssueCode;
  severity: 'info' | 'warning';
  sceneId: string;
  fromSceneId?: string;
  episodeId?: string;
  chapterOrdinal?: number;
  locationId?: string;
  objectId?: string;
  fromObjectId?: string;
  toObjectId?: string;
  fromTitle?: string;
  toTitle?: string;
  characterId?: string;
  characterName?: string;
  hops?: number;
  estimatedHours?: number;
  routeSummary?: string;
  title: string;
  message: string;
  suggestion?: string;
  exempted: boolean;
  exemptionReason?: string;
  overrideCheckKey: SpatialContinuityIssueCode;
  overrideScope: string;
}

// ── Internal Lookup Helpers ──

function normalizeLabel(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

function stripSubjectPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('subject://')) {
    return trimmed.slice('subject://'.length).trim();
  }
  return trimmed;
}

export interface WorkspaceLocationIndex {
  byObjectId: Map<string, SpatialObject>;
  locationIdToObjectId: Map<string, string>;
  objectIdToLocationId: Map<string, string>;
  objectIdToSceneIds: Map<string, string[]>;
  sceneIdToObjectId: Map<string, string>;
  objectIdToMapId: Map<string, string>;
  uniqueTitleToObjectId: Map<string, string>;
  uniqueAliasToObjectId: Map<string, string>;
}

/**
 * Builds deterministic lookup maps across `workspace.objects`, `workspace.bindings`,
 * and `workspace.features`, always using single-source `extractAtlasBindingTargetId`.
 */
export function buildWorkspaceLocationIndex(
  workspace: AtlasWorkspace,
  locationCards?: readonly { id: string; name: string; aliases?: readonly string[] }[],
): WorkspaceLocationIndex {
  const byObjectId = new Map<string, SpatialObject>();
  const locationIdToObjectId = new Map<string, string>();
  const objectIdToLocationId = new Map<string, string>();
  const objectIdToSceneIds = new Map<string, string[]>();
  const sceneIdToObjectId = new Map<string, string>();
  const objectIdToMapId = new Map<string, string>();

  const titleCounts = new Map<string, string[]>();
  for (const obj of Object.values(workspace.objects)) {
    byObjectId.set(obj.objectId, obj);
    if (obj.locationId) {
      if (!locationIdToObjectId.has(obj.locationId)) {
        locationIdToObjectId.set(obj.locationId, obj.objectId);
      }
      objectIdToLocationId.set(obj.objectId, obj.locationId);
    }
    const normTitle = normalizeLabel(obj.title);
    if (normTitle) {
      const bucket = titleCounts.get(normTitle) ?? [];
      bucket.push(obj.objectId);
      titleCounts.set(normTitle, bucket);
    }
  }

  for (const binding of Object.values(workspace.bindings)) {
    if (!byObjectId.has(binding.objectId)) continue;
    if (binding.targetKind === 'location') {
      const bareLocId = extractAtlasBindingTargetId(binding, 'location');
      if (bareLocId) {
        if (!locationIdToObjectId.has(bareLocId)) {
          locationIdToObjectId.set(bareLocId, binding.objectId);
        }
        if (!objectIdToLocationId.has(binding.objectId)) {
          objectIdToLocationId.set(binding.objectId, bareLocId);
        }
      }
    } else if (binding.targetKind === 'scene') {
      const bareSceneId = extractAtlasBindingTargetId(binding, 'scene');
      if (bareSceneId) {
        if (!sceneIdToObjectId.has(bareSceneId)) {
          sceneIdToObjectId.set(bareSceneId, binding.objectId);
        }
        const list = objectIdToSceneIds.get(binding.objectId) ?? [];
        if (!list.includes(bareSceneId)) list.push(bareSceneId);
        objectIdToSceneIds.set(binding.objectId, list);
      }
    }
  }

  for (const feature of Object.values(workspace.features)) {
    if (
      feature.objectId &&
      byObjectId.has(feature.objectId) &&
      !objectIdToMapId.has(feature.objectId)
    ) {
      objectIdToMapId.set(feature.objectId, feature.mapId);
    }
  }
  for (const obj of Object.values(workspace.objects)) {
    if (!objectIdToMapId.has(obj.objectId)) {
      const matchingMap = Object.values(workspace.maps).find((m) => m.domainId === obj.domainId);
      if (matchingMap) objectIdToMapId.set(obj.objectId, matchingMap.mapId);
    }
  }

  const uniqueTitleToObjectId = new Map<string, string>();
  for (const [norm, ids] of titleCounts.entries()) {
    if (ids.length === 1) uniqueTitleToObjectId.set(norm, ids[0]!);
  }

  const aliasCounts = new Map<string, Set<string>>();
  for (const card of locationCards ?? []) {
    const objId =
      locationIdToObjectId.get(card.id) ?? (byObjectId.has(card.id) ? card.id : undefined);
    if (!objId) continue;
    for (const alias of [card.name, ...(card.aliases ?? [])]) {
      const norm = normalizeLabel(alias);
      if (!norm) continue;
      const set = aliasCounts.get(norm) ?? new Set<string>();
      set.add(objId);
      aliasCounts.set(norm, set);
    }
  }
  const uniqueAliasToObjectId = new Map<string, string>();
  for (const [norm, ids] of aliasCounts.entries()) {
    if (ids.size === 1) uniqueAliasToObjectId.set(norm, [...ids][0]!);
  }

  return {
    byObjectId,
    locationIdToObjectId,
    objectIdToLocationId,
    objectIdToSceneIds,
    sceneIdToObjectId,
    objectIdToMapId,
    uniqueTitleToObjectId,
    uniqueAliasToObjectId,
  };
}

/** Resolves an objectId, locationId, `subject://...`, `location:...`, or unique title/alias into a workspace objectId. */
export function resolveAtlasObjectIdFromRef(
  index: WorkspaceLocationIndex,
  rawRef: string | undefined,
): string | undefined {
  if (!rawRef || typeof rawRef !== 'string') return undefined;
  const cleaned = stripSubjectPrefix(rawRef);
  if (!cleaned) return undefined;
  const bareLoc = extractAtlasBindingTargetId(cleaned, 'location') ?? cleaned;

  if (index.byObjectId.has(bareLoc)) return bareLoc;
  if (index.locationIdToObjectId.has(bareLoc)) return index.locationIdToObjectId.get(bareLoc);
  if (index.byObjectId.has(cleaned)) return cleaned;
  if (index.locationIdToObjectId.has(cleaned)) return index.locationIdToObjectId.get(cleaned);

  const norm = normalizeLabel(bareLoc);
  if (norm && index.uniqueTitleToObjectId.has(norm)) {
    return index.uniqueTitleToObjectId.get(norm);
  }
  if (norm && index.uniqueAliasToObjectId.has(norm)) {
    return index.uniqueAliasToObjectId.get(norm);
  }
  return undefined;
}

export function resolveObjectHierarchyChain(
  workspace: AtlasWorkspace,
  objectId: string,
): { hierarchyPath: string[]; regionObjectId?: string; regionTitle?: string } {
  const seen = new Set<string>();
  const chain: SpatialObject[] = [];
  let current = ownValue(workspace.objects, objectId);
  while (current && !seen.has(current.objectId)) {
    seen.add(current.objectId);
    chain.push(current);
    current = current.parentObjectId
      ? ownValue(workspace.objects, current.parentObjectId)
      : undefined;
  }
  chain.reverse();
  const topRegion =
    chain.find((o) => o.kind === 'region') ??
    chain.find((o) => o.kind === 'settlement') ??
    chain[0];
  return {
    hierarchyPath: chain.map((o) => o.title),
    regionObjectId: topRegion?.objectId,
    regionTitle: topRegion?.title,
  };
}

export function classifyConnectionPassableStatus(
  connection: Connection,
  options?: { isSecret?: boolean },
): 'open' | 'conditional' | 'blocked' | 'secret' | 'unknown' {
  if (options?.isSecret) return 'secret';
  const fog = readSpatialFogExtension(connection.extensions);
  if (fog?.defaultVisibility === 'secret_author_only') return 'secret';
  const cond = connection.condition;
  if (!cond) return 'open';
  if (cond.kind === 'constant') {
    if (cond.value === 'true') return 'open';
    if (cond.value === 'false') return 'blocked';
    return 'unknown';
  }
  const ev = evaluateCondition(cond, {});
  if (ev.value === 'false') return 'blocked';
  if (ev.value === 'true') return 'open';
  return 'conditional';
}

// ── 1. Phase Ceiling Alignment, 3-Precursor Check & StoryUnit Trajectory Span ──

export interface PhasePrecursorLike {
  kind: 'upper_envoy' | 'ceiling_reached' | 'gateway_or_crisis' | 'custom';
  summary: string;
  targetEpisodeId?: string;
}

export interface PhaseSpatialAnchorLike {
  primaryDomainId?: string;
  primaryMapId?: string;
  primaryRegionObjectId?: string;
  mapTierRank?: number;
  transitionPrecursors?: readonly PhasePrecursorLike[];
  freeformOverride?: { enabled: boolean; reason: string };
}

export interface MapChangePrecursorsLike {
  upper_world_signal?: string;
  current_map_exhausted?: string;
  protagonist_ready?: string;
}

export interface StoryUnitSpatialTrajectoryLike {
  originObjectId?: string;
  waypointObjectIds?: readonly string[];
  destinationObjectId?: string;
  prerequisiteExpedition?: {
    targetLineId?: string;
    objectiveKind?: string;
    returnRequired?: boolean;
  };
}

export interface StoryUnitSpatialLike {
  id: string;
  title: string;
  phase_ref?: string;
  spatial_trajectory?: StoryUnitSpatialTrajectoryLike;
  freeform_override?: boolean;
  intentional_variance_reason?: string;
}

export interface OutlinePhaseSpatialLike {
  id: string;
  title: string;
  estimated_chapters?: number;
  map_location_refs?: readonly string[];
  protagonist_tier_identity?: string;
  map_transition_trigger?: string;
  map_power_ceiling?: string;
  map_change_precursors?: MapChangePrecursorsLike;
  spatial_anchor?: PhaseSpatialAnchorLike;
  story_units?: readonly StoryUnitSpatialLike[];
  freeform_override?: boolean;
  intentional_variance_reason?: string;
}

export interface LocationCardProgressionLike {
  id: string;
  name: string;
  aliases?: readonly string[];
  progressionTier?: {
    levelRange?: string;
    ceilingLimit?: string;
    coreResources?: readonly string[];
    localPowerRegime?: string;
  } | null;
}

export type PhaseSpatialAlignmentCode =
  | 'phase-tier-gap'
  | 'missing-map-transition-precursors'
  | 'phase-ceiling-mismatch'
  | 'unit-expedition-span'
  | 'unit-expedition-blocked';

export interface PhaseSpatialAlignmentIssue {
  id: string;
  code: PhaseSpatialAlignmentCode;
  severity: 'info' | 'warning';
  phaseId: string;
  phaseTitle: string;
  nextPhaseId?: string;
  nextPhaseTitle?: string;
  unitId?: string;
  unitTitle?: string;
  exempted: boolean;
  exemptionReason?: string;
  missingPrecursors?: Array<'upper_envoy' | 'ceiling_reached' | 'gateway_or_crisis'>;
  totalHops?: number;
  estimatedHours?: number;
  summary: string;
  suggestion?: string;
}

export interface PhaseTransitionComparison {
  fromPhaseId: string;
  fromPhaseTitle: string;
  toPhaseId: string;
  toPhaseTitle: string;
  mapSwitched: boolean;
  fromTierRank?: number;
  toTierRank?: number;
  presentPrecursorKinds: Array<'upper_envoy' | 'ceiling_reached' | 'gateway_or_crisis' | 'custom'>;
  missingPrecursorKinds: Array<'upper_envoy' | 'ceiling_reached' | 'gateway_or_crisis'>;
  triggerText?: string;
}

export interface CheckPhaseSpatialAlignmentInput {
  phases: readonly OutlinePhaseSpatialLike[];
  workspace?: AtlasWorkspace;
  locationCards?: readonly LocationCardProgressionLike[];
  currentPhaseId?: string;
  completedChaptersInCurrentPhase?: number;
  episodes?: readonly { id: string; phase_ref?: string; status?: string }[];
  speedProfile?: TravelSpeedProfile | TravelSpeedPresetId | string;
}

export interface PhaseSpatialAlignmentReport {
  issues: PhaseSpatialAlignmentIssue[];
  transitions: PhaseTransitionComparison[];
}

function isPhaseExempted(phase: OutlinePhaseSpatialLike): { exempted: boolean; reason?: string } {
  if (phase.spatial_anchor?.freeformOverride?.enabled) {
    return {
      exempted: true,
      reason: phase.spatial_anchor.freeformOverride.reason || '分卷空间自由破格豁免',
    };
  }
  if (phase.freeform_override) {
    return {
      exempted: true,
      reason: phase.intentional_variance_reason?.trim() || '分卷刻意破格豁免',
    };
  }
  return { exempted: false };
}

function collectPresentPrecursorKinds(
  phase: OutlinePhaseSpatialLike,
): Array<'upper_envoy' | 'ceiling_reached' | 'gateway_or_crisis' | 'custom'> {
  const kinds = new Set<'upper_envoy' | 'ceiling_reached' | 'gateway_or_crisis' | 'custom'>();
  for (const p of phase.spatial_anchor?.transitionPrecursors ?? []) {
    if (p.summary.trim().length > 0) kinds.add(p.kind);
  }
  const legacy = phase.map_change_precursors;
  if (legacy?.upper_world_signal?.trim()) kinds.add('upper_envoy');
  if (legacy?.current_map_exhausted?.trim()) kinds.add('ceiling_reached');
  if (legacy?.protagonist_ready?.trim()) kinds.add('gateway_or_crisis');
  if (phase.map_transition_trigger?.trim()) kinds.add('gateway_or_crisis');
  return [...kinds];
}

function detectPhaseMapSwitch(
  curr: OutlinePhaseSpatialLike,
  next: OutlinePhaseSpatialLike,
): boolean {
  const a = curr.spatial_anchor;
  const b = next.spatial_anchor;
  if (a?.primaryDomainId && b?.primaryDomainId && a.primaryDomainId !== b.primaryDomainId)
    return true;
  if (a?.primaryMapId && b?.primaryMapId && a.primaryMapId !== b.primaryMapId) return true;
  if (
    a?.primaryRegionObjectId &&
    b?.primaryRegionObjectId &&
    a.primaryRegionObjectId !== b.primaryRegionObjectId
  ) {
    return true;
  }
  if (
    a?.mapTierRank !== undefined &&
    b?.mapTierRank !== undefined &&
    b.mapTierRank > a.mapTierRank
  ) {
    return true;
  }
  const currRefs = (curr.map_location_refs ?? []).filter((r) => r.trim().length > 0);
  const nextRefs = (next.map_location_refs ?? []).filter((r) => r.trim().length > 0);
  if (currRefs.length > 0 && nextRefs.length > 0) {
    const currSet = new Set(currRefs);
    const hasOverlap = nextRefs.some((r) => currSet.has(r));
    if (!hasOverlap) return true;
  }
  return false;
}

function inferPhaseTierRank(
  phase: OutlinePhaseSpatialLike,
  workspace: AtlasWorkspace | undefined,
  index: WorkspaceLocationIndex | undefined,
): number | undefined {
  if (phase.spatial_anchor?.mapTierRank !== undefined) return phase.spatial_anchor.mapTierRank;
  if (!workspace || !index) return undefined;
  const candidateIds = [
    ...(phase.spatial_anchor?.primaryRegionObjectId
      ? [phase.spatial_anchor.primaryRegionObjectId]
      : []),
    ...(phase.map_location_refs ?? []),
  ];
  let maxRank: number | undefined;
  for (const ref of candidateIds) {
    const objId = resolveAtlasObjectIdFromRef(index, ref);
    if (!objId) continue;
    const obj = index.byObjectId.get(objId);
    const ext = readNarrativeSpatialExtension(obj?.extensions);
    if (ext?.mapTierRank !== undefined) {
      maxRank = maxRank === undefined ? ext.mapTierRank : Math.max(maxRank, ext.mapTierRank);
    }
  }
  return maxRank;
}

const PRECURSOR_LABELS: Readonly<
  Record<'upper_envoy' | 'ceiling_reached' | 'gateway_or_crisis', string>
> = {
  upper_envoy: '上层来客/信使',
  ceiling_reached: '本地战力或资源见顶',
  gateway_or_crisis: '跨界通道或外敌危机',
};

/**
 * Pure-code non-blocking checker for Phase power ceiling alignment, 3-precursor map transitions,
 * and StoryUnit multi-hop expedition trajectories. Never blocks writing (`severity: 'info' | 'warning'`).
 */
export function checkPhaseSpatialAlignment(
  input: CheckPhaseSpatialAlignmentInput,
): PhaseSpatialAlignmentReport {
  const issues: PhaseSpatialAlignmentIssue[] = [];
  const transitions: PhaseTransitionComparison[] = [];
  const index = input.workspace
    ? buildWorkspaceLocationIndex(input.workspace, input.locationCards)
    : undefined;
  const locationCardById = new Map((input.locationCards ?? []).map((c) => [c.id, c]));

  // 1. Per-phase ceiling mismatch check against primary region's NarrativeSpatialExtensionV1
  for (const phase of input.phases) {
    const exemption = isPhaseExempted(phase);
    const primaryObjId =
      index && phase.spatial_anchor?.primaryRegionObjectId
        ? resolveAtlasObjectIdFromRef(index, phase.spatial_anchor.primaryRegionObjectId)
        : undefined;
    if (primaryObjId && index) {
      const obj = index.byObjectId.get(primaryObjId);
      const ext = readNarrativeSpatialExtension(obj?.extensions);
      if (
        phase.spatial_anchor?.mapTierRank !== undefined &&
        ext?.mapTierRank !== undefined &&
        Math.abs(phase.spatial_anchor.mapTierRank - ext.mapTierRank) >= 2
      ) {
        issues.push({
          id: `phase-ceiling:${phase.id}`,
          code: 'phase-ceiling-mismatch',
          severity: exemption.exempted ? 'info' : 'warning',
          phaseId: phase.id,
          phaseTitle: phase.title,
          exempted: exemption.exempted,
          ...(exemption.reason ? { exemptionReason: exemption.reason } : {}),
          summary: `分卷「${phase.title}」设定地图阶位为 ${phase.spatial_anchor.mapTierRank}，但主舞台「${obj?.title ?? primaryObjId}」标记阶位为 ${ext.mapTierRank}`,
          suggestion: '核对分卷主角战力定位与该区域战力天花板是否匹配，或标记刻意越级/破格。',
        });
      }
    }

    // Check if locationCards linked to this phase declare ceilingLimit while phase lacks protagonist_tier_identity/map_power_ceiling
    const linkedCards = (phase.map_location_refs ?? [])
      .map((id) => locationCardById.get(id))
      .filter((c): c is LocationCardProgressionLike =>
        Boolean(c && c.progressionTier?.ceilingLimit),
      );
    if (
      linkedCards.length > 0 &&
      !phase.protagonist_tier_identity?.trim() &&
      !phase.map_power_ceiling?.trim()
    ) {
      issues.push({
        id: `phase-ceiling-hint:${phase.id}`,
        code: 'phase-ceiling-mismatch',
        severity: 'info',
        phaseId: phase.id,
        phaseTitle: phase.title,
        exempted: exemption.exempted,
        ...(exemption.reason ? { exemptionReason: exemption.reason } : {}),
        summary: `分卷「${phase.title}」关联地点「${linkedCards[0]!.name}」已标明战力天花板（${linkedCards[0]!.progressionTier?.ceilingLimit}），建议补填本卷主角阶层定位以对齐升级节奏。`,
      });
    }

    // Check StoryUnit spatial_trajectory expedition spans
    if (input.workspace && index && phase.story_units?.length) {
      for (const unit of phase.story_units) {
        const traj = unit.spatial_trajectory;
        if (!traj) continue;
        const stopsRaw = [
          traj.originObjectId,
          ...(traj.waypointObjectIds ?? []),
          traj.destinationObjectId,
        ].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
        if (stopsRaw.length < 2) continue;
        const stopObjIds = stopsRaw
          .map((ref) => resolveAtlasObjectIdFromRef(index, ref))
          .filter((id): id is string => Boolean(id));
        if (stopObjIds.length < 2) continue;

        let totalHops = 0;
        let totalHours = 0;
        let allResolved = true;
        let blockedLeg: { from: string; to: string } | undefined;

        for (let i = 0; i < stopObjIds.length - 1; i++) {
          const fromId = stopObjIds[i]!;
          const toId = stopObjIds[i + 1]!;
          const route: CalibratedRouteResult = computeCalibratedTravelRoute(input.workspace, {
            fromObjectId: fromId,
            toObjectId: toId,
            speedProfile: input.speedProfile,
            ensureLegacyFiniteRoute: true,
          });
          if (route.reachable === 'false') {
            blockedLeg = {
              from: index.byObjectId.get(fromId)?.title ?? fromId,
              to: index.byObjectId.get(toId)?.title ?? toId,
            };
            break;
          }
          totalHops += route.hops;
          if (route.durationQualification === 'resolved' && route.estimatedHours !== undefined) {
            totalHours += route.estimatedHours;
          } else {
            allResolved = false;
          }
        }

        const unitExempt = Boolean(unit.freeform_override || exemption.exempted);
        const unitReason =
          unit.intentional_variance_reason?.trim() ||
          exemption.reason ||
          (unit.freeform_override ? '单元刻意破格豁免' : undefined);

        if (blockedLeg) {
          issues.push({
            id: `unit-expedition-blocked:${phase.id}:${unit.id}`,
            code: 'unit-expedition-blocked',
            severity: unitExempt ? 'info' : 'warning',
            phaseId: phase.id,
            phaseTitle: phase.title,
            unitId: unit.id,
            unitTitle: unit.title,
            exempted: unitExempt,
            ...(unitReason ? { exemptionReason: unitReason } : {}),
            summary: `故事单元「${unit.title}」的路线「${blockedLeg.from} → ${blockedLeg.to}」当前在图册中无可达通路`,
            suggestion: '检查封锁/断路状态，在剧情中安排破封/绕道，或为该单元标记刻意破格。',
          });
        } else if (totalHops >= 3 || (allResolved && totalHours >= 24)) {
          const hoursHint = allResolved
            ? `（预计约 ${Math.round(totalHours * 10) / 10} 小时）`
            : '（部分路段未标距离）';
          issues.push({
            id: `unit-expedition-span:${phase.id}:${unit.id}`,
            code: 'unit-expedition-span',
            severity: 'info',
            phaseId: phase.id,
            phaseTitle: phase.title,
            unitId: unit.id,
            unitTitle: unit.title,
            exempted: unitExempt,
            ...(unitReason ? { exemptionReason: unitReason } : {}),
            totalHops,
            ...(allResolved ? { estimatedHours: totalHours } : {}),
            summary: `故事单元「${unit.title}」跨度 ${totalHops} 跳${hoursHint}${traj.prerequisiteExpedition?.returnRequired ? '（需往返主战场）' : ''}`,
            suggestion: '规划集纲时可预留赶路过渡或沿途支线，避免瞬移式往返。',
          });
        }
      }
    }
  }

  // 2. Consecutive phase transitions: tier jump + 3-precursor check
  for (let i = 0; i < input.phases.length - 1; i++) {
    const curr = input.phases[i]!;
    const next = input.phases[i + 1]!;
    const exemption = isPhaseExempted(curr);
    const mapSwitched = detectPhaseMapSwitch(curr, next);
    const fromRank = inferPhaseTierRank(curr, input.workspace, index);
    const toRank = inferPhaseTierRank(next, input.workspace, index);
    const presentKinds = collectPresentPrecursorKinds(curr);
    const requiredCore: Array<'upper_envoy' | 'ceiling_reached' | 'gateway_or_crisis'> = [
      'upper_envoy',
      'ceiling_reached',
      'gateway_or_crisis',
    ];
    const missingCore = requiredCore.filter((k) => !presentKinds.includes(k));

    transitions.push({
      fromPhaseId: curr.id,
      fromPhaseTitle: curr.title,
      toPhaseId: next.id,
      toPhaseTitle: next.title,
      mapSwitched,
      ...(fromRank !== undefined ? { fromTierRank: fromRank } : {}),
      ...(toRank !== undefined ? { toTierRank: toRank } : {}),
      presentPrecursorKinds: presentKinds,
      missingPrecursorKinds: missingCore,
      ...(curr.map_transition_trigger?.trim()
        ? { triggerText: curr.map_transition_trigger.trim() }
        : {}),
    });

    if (fromRank !== undefined && toRank !== undefined && toRank - fromRank >= 2) {
      issues.push({
        id: `phase-tier-gap:${curr.id}:${next.id}`,
        code: 'phase-tier-gap',
        severity: exemption.exempted ? 'info' : 'warning',
        phaseId: curr.id,
        phaseTitle: curr.title,
        nextPhaseId: next.id,
        nextPhaseTitle: next.title,
        exempted: exemption.exempted,
        ...(exemption.reason ? { exemptionReason: exemption.reason } : {}),
        summary: `分卷「${curr.title}」（阶位 ${fromRank}）直接跃迁至「${next.title}」（阶位 ${toRank}），跨级幅度较大`,
        suggestion: '可补充过渡舞台/跳级机缘说明，或保留故意跨级跳跃并标为自由破格。',
      });
    }

    if (mapSwitched) {
      let progressRatio = 0;
      if (
        input.currentPhaseId === curr.id &&
        curr.estimated_chapters &&
        curr.estimated_chapters > 0
      ) {
        const done =
          input.completedChaptersInCurrentPhase ??
          (input.episodes ?? []).filter(
            (e) =>
              e.phase_ref === curr.id &&
              (e.status === 'done' || e.status === 'completed' || e.status === 'published'),
          ).length;
        progressRatio = done / curr.estimated_chapters;
      }

      const noPrecursorsAtAll = presentKinds.length === 0;
      const latePhaseMissingPrecursors = progressRatio >= 0.8 && missingCore.length > 0;
      if (noPrecursorsAtAll || latePhaseMissingPrecursors) {
        const missingLabels = missingCore.map((k) => PRECURSOR_LABELS[k]).join('、');
        issues.push({
          id: `missing-precursors:${curr.id}:${next.id}`,
          code: 'missing-map-transition-precursors',
          severity: exemption.exempted
            ? 'info'
            : latePhaseMissingPrecursors || noPrecursorsAtAll
              ? 'warning'
              : 'info',
          phaseId: curr.id,
          phaseTitle: curr.title,
          nextPhaseId: next.id,
          nextPhaseTitle: next.title,
          exempted: exemption.exempted,
          ...(exemption.reason ? { exemptionReason: exemption.reason } : {}),
          missingPrecursors: missingCore,
          summary: latePhaseMissingPrecursors
            ? `分卷「${curr.title}」已进入末 20% 进度且下卷「${next.title}」即将换图，但尚缺换图前兆（${missingLabels}）`
            : `分卷「${curr.title}」→「${next.title}」发生主舞台切换，尚未登记换图三前兆（${missingLabels}）`,
          suggestion:
            '可在总览或大纲中补记上层来客、本地见顶或跨界危机前兆，防止换图突兀（绝不阻断写作）。',
        });
      }
    }
  }

  return { issues, transitions };
}

// ── 2. Character Placement Projection & 1-Hop Ally/Rival Collision Radar ──

export interface CharacterWorldLocationInput {
  subjectId: string;
  sourceCardId?: string;
  name: string;
  role?: 'protagonist' | 'ally' | 'rival' | 'neutral';
  locationRef?: string;
  storyTime?: number;
  chapterOrdinal?: number;
  historicalLocationRefs?: readonly string[];
}

export interface CharacterRelationEdgeInput {
  fromCharacterId: string;
  toCharacterId: string;
  relationType: string;
  tension?: CharacterRelationTension | 'neutral';
  bidirectional?: boolean;
}

export interface ProjectCharactersOnAtlasInput {
  workspace: AtlasWorkspace;
  characters: readonly CharacterWorldLocationInput[];
  relations?: readonly CharacterRelationEdgeInput[];
  locationCards?: readonly { id: string; name: string; aliases?: readonly string[] }[];
  speedProfile?: TravelSpeedProfile | TravelSpeedPresetId | string;
  coScheduledPairs?: readonly [string, string][];
  maxCollisionHops?: number;
}

export interface ProjectCharactersOnAtlasResult {
  placements: AtlasCharacterPlacement[];
  collisionAlerts: AtlasCharacterCollisionAlert[];
  unplacedCharacterIds: string[];
}

const HOSTILE_REL_RE =
  /敌|仇|宿敌|死敌|追杀|暗杀|敌对|反目|仇人|刺杀|讨伐|enemy|rival|hostile|nemesis|assassin/i;
const WANTED_REL_RE = /通缉|悬赏|追捕|缉拿|猎杀|逃亡|wanted|bounty|hunted|fugitive/i;
const SURVEILLANCE_REL_RE = /监视|潜伏|卧底|暗桩|盯梢|跟踪|间谍|spy|surveillance|stalk|infiltrat/i;
const TENSION_REL_RE = /旧爱|前任|爱恨|纠葛|背叛|嫌疑|猜忌|betray|tension|ex-lover|suspicio/i;
const ALLY_REL_RE = /盟友|同伴|挚友|师徒|父子|母女|兄妹|夫妻|道侣|战友|ally|friend|mentor|partner/i;

function classifyRelationTension(
  edge: CharacterRelationEdgeInput,
): CharacterRelationTension | 'neutral' {
  if (edge.tension) return edge.tension;
  const text = edge.relationType.trim();
  if (HOSTILE_REL_RE.test(text)) return 'hostile';
  if (WANTED_REL_RE.test(text)) return 'wanted';
  if (SURVEILLANCE_REL_RE.test(text)) return 'surveillance';
  if (TENSION_REL_RE.test(text)) return 'emotional_tension';
  if (ALLY_REL_RE.test(text)) return 'ally';
  return 'neutral';
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

/**
 * Projects characters from `WorldState` physical axis onto Atlas objects (using Stage 0
 * `extractAtlasBindingTargetId`) and detects 0-hop / 1-hop high-tension collision alerts.
 */
export function projectCharactersOnAtlas(
  input: ProjectCharactersOnAtlasInput,
): ProjectCharactersOnAtlasResult {
  const index = buildWorkspaceLocationIndex(input.workspace, input.locationCards);
  const profile = resolveTravelSpeedProfile(input.speedProfile);
  const maxHops = Math.max(0, Math.min(4, Math.floor(input.maxCollisionHops ?? 1)));

  const placements: AtlasCharacterPlacement[] = [];
  const unplacedCharacterIds: string[] = [];
  const placementByLookup = new Map<string, AtlasCharacterPlacement>();

  for (const ch of input.characters) {
    const objectId = resolveAtlasObjectIdFromRef(index, ch.locationRef);
    if (!objectId) {
      unplacedCharacterIds.push(ch.subjectId);
      continue;
    }
    const obj = index.byObjectId.get(objectId)!;
    const { regionObjectId, regionTitle } = resolveObjectHierarchyChain(input.workspace, objectId);
    const trailObjectIds: string[] = [];
    const trailLocationTitles: string[] = [];
    for (const ref of ch.historicalLocationRefs ?? []) {
      const histObjId = resolveAtlasObjectIdFromRef(index, ref);
      if (!histObjId) continue;
      if (trailObjectIds[trailObjectIds.length - 1] === histObjId) continue;
      trailObjectIds.push(histObjId);
      trailLocationTitles.push(index.byObjectId.get(histObjId)?.title ?? histObjId);
    }
    if (trailObjectIds[trailObjectIds.length - 1] !== objectId) {
      trailObjectIds.push(objectId);
      trailLocationTitles.push(obj.title);
    }

    const placement: AtlasCharacterPlacement = {
      characterId: ch.subjectId,
      ...(ch.sourceCardId ? { sourceCardId: ch.sourceCardId } : {}),
      name: ch.name,
      role: ch.role ?? 'neutral',
      objectId,
      ...(index.objectIdToLocationId.get(objectId)
        ? { locationId: index.objectIdToLocationId.get(objectId) }
        : {}),
      locationTitle: obj.title,
      ...(regionObjectId ? { regionObjectId } : {}),
      ...(regionTitle ? { regionTitle } : {}),
      ...(index.objectIdToMapId.get(objectId)
        ? { mapId: index.objectIdToMapId.get(objectId) }
        : {}),
      ...(ch.storyTime !== undefined ? { storyTime: ch.storyTime } : {}),
      ...(ch.chapterOrdinal !== undefined ? { chapterOrdinal: ch.chapterOrdinal } : {}),
      trailObjectIds,
      trailLocationTitles,
    };
    placements.push(placement);
    placementByLookup.set(ch.subjectId, placement);
    if (ch.sourceCardId) placementByLookup.set(ch.sourceCardId, placement);
  }

  // Build 1-hop passable edge map (including duration label from TravelCalibration)
  const directEdgeLabel = new Map<string, string>();
  for (const conn of Object.values(input.workspace.connections)) {
    if (conn.adoption !== 'adopted' || conn.destination.kind !== 'object') continue;
    const est = estimateConnectionTravel(conn, profile);
    if (est.passable === 'false') continue;
    const fromId = conn.from.objectId;
    const toId = conn.destination.objectId;
    const label = est.humanLabel;
    directEdgeLabel.set(`${fromId}->${toId}`, label);
    if (conn.direction === 'bidirectional') {
      directEdgeLabel.set(`${toId}->${fromId}`, label);
    }
  }

  const coScheduled = new Set<string>();
  for (const [a, b] of input.coScheduledPairs ?? []) {
    coScheduled.add(pairKey(a, b));
  }

  const collisionAlerts: AtlasCharacterCollisionAlert[] = [];
  const emittedPairs = new Set<string>();

  for (const edge of input.relations ?? []) {
    const tension = classifyRelationTension(edge);
    if (tension === 'neutral' || tension === 'ally') continue;

    const pA = placementByLookup.get(edge.fromCharacterId);
    const pB = placementByLookup.get(edge.toCharacterId);
    if (!pA || !pB || pA.characterId === pB.characterId) continue;

    const key = pairKey(pA.characterId, pB.characterId);
    if (emittedPairs.has(key)) continue;
    if (
      coScheduled.has(key) ||
      (pA.sourceCardId &&
        pB.sourceCardId &&
        coScheduled.has(pairKey(pA.sourceCardId, pB.sourceCardId)))
    ) {
      continue;
    }

    let hops: number | undefined;
    let durationLabel: string | undefined;

    if (pA.objectId === pB.objectId) {
      hops = 0;
      durationLabel = '同地共处';
    } else if (maxHops >= 1) {
      const directFwd = directEdgeLabel.get(`${pA.objectId}->${pB.objectId}`);
      const directRev = directEdgeLabel.get(`${pB.objectId}->${pA.objectId}`);
      if (directFwd || directRev) {
        hops = 1;
        durationLabel = directFwd ?? directRev;
      } else if (maxHops > 1) {
        const route = computeCalibratedTravelRoute(input.workspace, {
          fromObjectId: pA.objectId,
          toObjectId: pB.objectId,
          speedProfile: profile,
          ensureLegacyFiniteRoute: true,
        });
        if (route.reachable === 'true' && route.hops <= maxHops) {
          hops = route.hops;
          durationLabel = route.summaryText;
        }
      }
    }

    if (hops === undefined || hops > maxHops) continue;
    emittedPairs.add(key);

    const isWarning = tension === 'hostile' || tension === 'wanted' || tension === 'surveillance';
    const distPart =
      hops === 0 ? '同处一地' : `相距 ${hops} 跳${durationLabel ? `（${durationLabel}）` : ''}`;
    collisionAlerts.push({
      id: `collision:${pA.characterId}:${pB.characterId}`,
      characterAId: pA.characterId,
      characterAName: pA.name,
      characterAObjectId: pA.objectId,
      characterALocationTitle: pA.locationTitle,
      characterBId: pB.characterId,
      characterBName: pB.name,
      characterBObjectId: pB.objectId,
      characterBLocationTitle: pB.locationTitle,
      hops,
      relationType: edge.relationType,
      relationTension: tension,
      ...(durationLabel ? { durationLabel } : {}),
      summary: `${pA.name}（${pA.locationTitle}）与${edge.relationType}「${pB.name}」（${pB.locationTitle}）${distPart}——注意防无意擦肩穿帮，或可借机引爆遭遇冲突`,
      severity: isWarning ? 'warning' : 'info',
    });
  }

  return { placements, collisionAlerts, unplacedCharacterIds };
}

// ── 3. Custom World Tables Spatial Projection ──

export interface ProjectCustomTablesToAtlasInput {
  tables: readonly { def: CustomWorldTableDef; rows: readonly CustomTableRow[] }[];
  workspace?: AtlasWorkspace;
  locationCards?: readonly { id: string; name: string; aliases?: readonly string[] }[];
}

function formatMetricCellValue(
  value: unknown,
  unit?: string,
): { displayValue: string; scalar?: string | number } {
  if (value === null || value === undefined) return { displayValue: '—' };
  if (typeof value === 'number' && Number.isFinite(value)) {
    const formatted = Number.isInteger(value)
      ? String(value)
      : String(Math.round(value * 100) / 100);
    return { displayValue: unit ? `${formatted}${unit}` : formatted, scalar: value };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return {
      displayValue: unit && trimmed ? `${trimmed}${unit}` : trimmed || '—',
      scalar: trimmed,
    };
  }
  if (typeof value === 'boolean') {
    return { displayValue: value ? '是' : '否', scalar: value ? '是' : '否' };
  }
  if (Array.isArray(value)) {
    const joined = value.map((v) => String(v)).join('、');
    return { displayValue: joined || '—', scalar: joined };
  }
  if (isRecord(value) && typeof value.level === 'number') {
    const expStr = typeof value.exp === 'number' ? ` (${value.exp})` : '';
    const display = `Lv.${value.level}${expStr}`;
    return { displayValue: display, scalar: value.level };
  }
  return { displayValue: stableStringify(value) };
}

/**
 * Pure projector aggregating custom world tables with `spatialBinding.enabled` onto Atlas locations
 * (e.g. garrison, tax rate, spirit aura density, sect favor).
 */
export function projectCustomTablesToAtlasLocations(
  input: ProjectCustomTablesToAtlasInput,
): AtlasLocationMetricSummary[] {
  const index = input.workspace
    ? buildWorkspaceLocationIndex(input.workspace, input.locationCards)
    : undefined;
  const cardById = new Map((input.locationCards ?? []).map((c) => [c.id, c]));
  const results: AtlasLocationMetricSummary[] = [];

  for (const table of input.tables) {
    const binding = table.def.spatialBinding;
    if (!binding || binding.enabled === false) continue;

    const colMap = new Map(table.def.columns.map((c) => [c.key, c]));
    const locationColKey = binding.locationColumnKey;
    const excludedKeys = new Set<string>([
      table.def.primaryKeyColumn,
      ...(locationColKey ? [locationColKey] : []),
    ]);

    let selectedColKeys: string[];
    if (binding.overlayColumnKeys && binding.overlayColumnKeys.length > 0) {
      selectedColKeys = binding.overlayColumnKeys.filter((k) => colMap.has(k));
    } else {
      selectedColKeys = table.def.columns
        .filter(
          (c) =>
            !excludedKeys.has(c.key) &&
            (c.type === 'number' ||
              c.type === 'currency' ||
              c.type === 'bounded_meter' ||
              c.type === 'computed_formula' ||
              c.type === 'level_progress' ||
              c.type === 'enum'),
        )
        .slice(0, 8)
        .map((c) => c.key);
    }

    const primaryMetricKey =
      binding.primaryMetricKey && colMap.has(binding.primaryMetricKey)
        ? binding.primaryMetricKey
        : selectedColKeys[0];

    for (const row of table.rows) {
      const rawLocVal = locationColKey ? row.values[locationColKey] : row.rowKey;
      if (typeof rawLocVal !== 'string' || !rawLocVal.trim()) continue;
      const locationKey = stripSubjectPrefix(rawLocVal);
      const bareLocId = extractAtlasBindingTargetId(locationKey, 'location') ?? locationKey;

      const objectId = index ? resolveAtlasObjectIdFromRef(index, locationKey) : undefined;
      const resolvedLocationId =
        (objectId && index?.objectIdToLocationId.get(objectId)) ??
        (cardById.has(bareLocId) ? bareLocId : undefined);
      const locationTitle =
        (objectId ? index?.byObjectId.get(objectId)?.title : undefined) ??
        (resolvedLocationId ? cardById.get(resolvedLocationId)?.name : undefined) ??
        locationKey;

      const metrics: AtlasLocationMetricCell[] = [];
      for (const colKey of selectedColKeys) {
        const col = colMap.get(colKey);
        if (!col) continue;
        const val = row.values[colKey];
        if (col.hiddenWhenZero && val === 0) continue;
        const formatted = formatMetricCellValue(val, col.unit);
        metrics.push({
          key: col.key,
          label: col.label,
          value: val,
          displayValue: formatted.displayValue,
          ...(col.unit ? { unit: col.unit } : {}),
        });
      }

      const primaryCol = primaryMetricKey ? colMap.get(primaryMetricKey) : undefined;
      const primaryFormatted = primaryCol
        ? formatMetricCellValue(row.values[primaryCol.key], primaryCol.unit)
        : undefined;

      results.push({
        locationKey,
        ...(resolvedLocationId ? { locationId: resolvedLocationId } : {}),
        ...(objectId ? { objectId } : {}),
        locationTitle,
        tableId: table.def.tableId,
        tableName: table.def.name,
        rowKey: row.rowKey,
        ...(primaryCol
          ? { primaryMetricKey: primaryCol.key, primaryMetricLabel: primaryCol.label }
          : {}),
        ...(primaryFormatted?.scalar !== undefined
          ? { primaryMetricValue: primaryFormatted.scalar }
          : {}),
        ...(primaryCol?.unit ? { primaryMetricUnit: primaryCol.unit } : {}),
        metrics,
      });
    }
  }

  return results;
}

export function groupCustomTableMetricsByLocation(
  metrics: readonly AtlasLocationMetricSummary[],
): Record<string, AtlasLocationMetricSummary[]> {
  const grouped: Record<string, AtlasLocationMetricSummary[]> = {};
  for (const item of metrics) {
    const key = item.objectId ?? item.locationId ?? item.locationKey;
    const bucket = grouped[key] ?? [];
    bucket.push(item);
    grouped[key] = bucket;
  }
  return grouped;
}

// ── 4. Spatial Fog <-> PromiseRegistry <-> InfoReleaseMap Synchronization ──

export interface PromiseEntryLike {
  id: string;
  description?: string;
  title?: string;
  status?: 'open' | 'fulfilled' | 'broken' | 'abandoned' | string;
  category?: string;
  tags?: readonly string[];
  related_asset_ids?: readonly string[];
}

export interface PromiseBeatLike {
  id?: string;
  promiseId: string;
  sceneRef?: string;
  episodeId?: string;
  kind: 'plant' | 'advance' | 'payoff' | 'complicate' | string;
  semanticClaim?: { conclusion?: string };
}

export interface PromiseRegistryLike {
  promises?: readonly PromiseEntryLike[];
  beats?: readonly PromiseBeatLike[];
  arrangements?: readonly PromiseBeatLike[];
  occurrences?: readonly PromiseBeatLike[];
}

export interface InfoReleaseEntryLike {
  id: string;
  sceneRef: string;
  episodeId?: string;
  reveal?: readonly string[];
  withhold?: readonly string[];
}

export interface InfoReleaseMapLike {
  entries?: readonly InfoReleaseEntryLike[];
}

export interface SyncSpatialFogInput {
  workspace: AtlasWorkspace;
  promiseRegistry?: PromiseRegistryLike;
  infoReleaseMap?: InfoReleaseMapLike;
  asOfChapterOrdinal?: number;
  episodeOrderMap?: Readonly<Record<string, number>>;
  discoveredByTargetId?: Readonly<Record<string, readonly string[]>>;
}

export interface SpatialFogExtensionUpdate {
  collection: 'objects' | 'connections';
  id: string;
  before: SpatialFogExtensionV1['payload'] | undefined;
  after: SpatialFogExtensionV1['payload'];
  reason: string;
}

export interface SyncSpatialFogResult {
  fogBindings: AtlasFogBindingSummary[];
  updates: SpatialFogExtensionUpdate[];
  suggestedDeltas: AtlasDelta[];
}

/** Replaces or appends `closure:spatial-fog` v1 while preserving all other extensions intact. */
export function upsertSpatialFogExtension(
  extensions: readonly NamespacedExtension[] | undefined,
  payload: SpatialFogExtensionV1['payload'],
): NamespacedExtension[] {
  const nextExt: SpatialFogExtensionV1 = {
    namespace: 'closure:spatial-fog',
    schemaVersion: 1,
    payload: cloneJson(payload),
  };
  const retained = (extensions ?? []).filter(
    (ext) => !(ext.namespace === 'closure:spatial-fog' && ext.schemaVersion === 1),
  );
  return [...cloneJson(retained), nextExt];
}

function isSecretPromise(promise: PromiseEntryLike): boolean {
  const hay = [
    promise.category ?? '',
    promise.title ?? '',
    promise.description ?? '',
    ...(promise.tags ?? []),
  ].join(' ');
  return /secret|hidden|密道|暗室|暗门|暗桩|禁地|秘密|隐秘|结界|迷雾|伪装/i.test(hay);
}

function resolvePayoffEpisodeId(
  promise: PromiseEntryLike,
  registry: PromiseRegistryLike | undefined,
  episodeOrderMap?: Readonly<Record<string, number>>,
): string | undefined {
  const records: PromiseBeatLike[] = [
    ...(registry?.occurrences ?? []),
    ...(registry?.beats ?? []),
  ].filter((r) => r.promiseId === promise.id && r.kind === 'payoff');

  const valid = records.filter(
    (r) => !r.semanticClaim || r.semanticClaim.conclusion === 'fulfills',
  );
  const candidates = valid.length > 0 ? valid : records;
  const withEp = candidates.filter((r) => Boolean(r.episodeId));
  if (withEp.length === 0) return undefined;
  if (!episodeOrderMap) return withEp[0]!.episodeId;
  return [...withEp].sort(
    (a, b) =>
      (episodeOrderMap[a.episodeId!] ?? Number.POSITIVE_INFINITY) -
      (episodeOrderMap[b.episodeId!] ?? Number.POSITIVE_INFINITY),
  )[0]!.episodeId;
}

function findMatchingInfoReleaseReveal(
  infoReleaseMap: InfoReleaseMapLike | undefined,
  needles: readonly string[],
): InfoReleaseEntryLike | undefined {
  const cleanNeedles = needles.map((n) => n.trim().toLowerCase()).filter((n) => n.length >= 2);
  if (!cleanNeedles.length) return undefined;
  for (const entry of infoReleaseMap?.entries ?? []) {
    const reveals = entry.reveal ?? [];
    for (const r of reveals) {
      const lower = r.toLowerCase();
      if (cleanNeedles.some((needle) => lower.includes(needle))) {
        return entry;
      }
    }
  }
  return undefined;
}

function isEpisodeUnlockedAsOf(
  unlockedEpisodeId: string | undefined,
  asOfChapterOrdinal: number | undefined,
  episodeOrderMap: Readonly<Record<string, number>> | undefined,
): boolean {
  const cleanEpisodeId = unlockedEpisodeId?.trim();
  if (!cleanEpisodeId) return false;
  if (asOfChapterOrdinal === undefined || !Number.isFinite(asOfChapterOrdinal)) return false;
  if (!episodeOrderMap || !Object.hasOwn(episodeOrderMap, cleanEpisodeId)) return false;
  const unlockedOrdinal = episodeOrderMap[cleanEpisodeId];
  return (
    typeof unlockedOrdinal === 'number' &&
    Number.isFinite(unlockedOrdinal) &&
    unlockedOrdinal <= asOfChapterOrdinal
  );
}

/**
 * Pure-code synchronizer linking `SpatialFogExtensionV1` <-> `promise_registry` <-> `info_release_map`.
 * - Planted secret promises ensure `defaultVisibility: 'secret_author_only'` and `linkedPromiseId`.
 * - Fulfilled/paid-off promises or matching `info_release` reveal entries populate `readerUnlockedAtEpisodeId`
 *   and `linkedInfoReleaseEntryId`, producing deterministic `suggestedDeltas` without mutating input workspace.
 */
export function syncSpatialFogWithPromisesAndInfoRelease(
  input: SyncSpatialFogInput,
): SyncSpatialFogResult {
  const index = buildWorkspaceLocationIndex(input.workspace);
  const promises = input.promiseRegistry?.promises ?? [];
  const promiseById = new Map(promises.map((p) => [p.id, p]));
  const secretPromiseByAssetId = new Map<string, PromiseEntryLike>();
  for (const p of promises) {
    if (!isSecretPromise(p)) continue;
    for (const assetId of p.related_asset_ids ?? []) {
      if (!secretPromiseByAssetId.has(assetId)) {
        secretPromiseByAssetId.set(assetId, p);
      }
    }
  }

  const fogBindings: AtlasFogBindingSummary[] = [];
  const updates: SpatialFogExtensionUpdate[] = [];
  const suggestedDeltas: AtlasDelta[] = [];

  const processEntity = (
    collection: 'objects' | 'connections',
    entity: SpatialObject | Connection,
    title: string,
    locationId: string | undefined,
    mapId: string | undefined,
  ) => {
    const existingFog = readSpatialFogExtension(entity.extensions);
    const props = collection === 'objects' ? (entity as SpatialObject).properties : undefined;
    const propPromiseId =
      typeof props?.linkedPromiseId === 'string' && props.linkedPromiseId.trim()
        ? props.linkedPromiseId.trim()
        : typeof props?.secretPromiseId === 'string' && props.secretPromiseId.trim()
          ? props.secretPromiseId.trim()
          : undefined;

    const entityId =
      collection === 'objects'
        ? (entity as SpatialObject).objectId
        : (entity as Connection).connectionId;
    const implicitPromise =
      secretPromiseByAssetId.get(entityId) ??
      (locationId ? secretPromiseByAssetId.get(locationId) : undefined);

    const linkedPromiseId = existingFog?.linkedPromiseId ?? propPromiseId ?? implicitPromise?.id;
    const promise = linkedPromiseId ? promiseById.get(linkedPromiseId) : implicitPromise;

    if (!existingFog && !promise) return;

    const needles = [
      entityId,
      title,
      ...(locationId ? [locationId] : []),
      ...(linkedPromiseId ? [linkedPromiseId] : []),
    ];
    const revealEntry = findMatchingInfoReleaseReveal(input.infoReleaseMap, needles);
    const payoffEpId = promise
      ? resolvePayoffEpisodeId(promise, input.promiseRegistry, input.episodeOrderMap)
      : undefined;

    const defaultVisibility: SpatialFogVisibility =
      existingFog?.defaultVisibility ?? (promise ? 'secret_author_only' : 'public');

    const extraDiscovered = input.discoveredByTargetId?.[entityId] ?? [];
    const mergedDiscovered = Array.from(
      new Set([...(existingFog?.discoveredByCharacterIds ?? []), ...extraDiscovered]),
    );

    const nextReaderUnlockedAt =
      existingFog?.readerUnlockedAtEpisodeId ?? payoffEpId ?? revealEntry?.episodeId;

    const nextInfoReleaseId = existingFog?.linkedInfoReleaseEntryId ?? revealEntry?.id;

    const nextPayload: SpatialFogExtensionV1['payload'] = {
      defaultVisibility,
      ...(mergedDiscovered.length > 0 ? { discoveredByCharacterIds: mergedDiscovered } : {}),
      ...(nextReaderUnlockedAt ? { readerUnlockedAtEpisodeId: nextReaderUnlockedAt } : {}),
      ...(existingFog?.surfaceFacadeTitle
        ? { surfaceFacadeTitle: existingFog.surfaceFacadeTitle }
        : {}),
      ...(existingFog?.surfaceFacadeNote
        ? { surfaceFacadeNote: existingFog.surfaceFacadeNote }
        : {}),
      ...(linkedPromiseId ? { linkedPromiseId } : {}),
      ...(nextInfoReleaseId ? { linkedInfoReleaseEntryId: nextInfoReleaseId } : {}),
    };

    const isRevealedToReader =
      defaultVisibility === 'public' ||
      isEpisodeUnlockedAsOf(
        nextPayload.readerUnlockedAtEpisodeId,
        input.asOfChapterOrdinal,
        input.episodeOrderMap,
      );

    fogBindings.push({
      targetCollection: collection,
      targetId: entityId,
      targetTitle: title,
      ...(locationId ? { locationId } : {}),
      ...(mapId ? { mapId } : {}),
      defaultVisibility: nextPayload.defaultVisibility,
      discoveredByCharacterIds: mergedDiscovered,
      ...(nextPayload.readerUnlockedAtEpisodeId
        ? { readerUnlockedAtEpisodeId: nextPayload.readerUnlockedAtEpisodeId }
        : {}),
      ...(nextPayload.surfaceFacadeTitle
        ? { surfaceFacadeTitle: nextPayload.surfaceFacadeTitle }
        : {}),
      ...(nextPayload.surfaceFacadeNote
        ? { surfaceFacadeNote: nextPayload.surfaceFacadeNote }
        : {}),
      ...(nextPayload.linkedPromiseId ? { linkedPromiseId: nextPayload.linkedPromiseId } : {}),
      ...(nextPayload.linkedInfoReleaseEntryId
        ? { linkedInfoReleaseEntryId: nextPayload.linkedInfoReleaseEntryId }
        : {}),
      ...(promise?.status ? { promiseStatus: promise.status } : {}),
      isRevealedToReader,
    });

    if (stableStringify(existingFog ?? null) !== stableStringify(nextPayload)) {
      const reason = !existingFog
        ? `关联秘密伏笔「${linkedPromiseId ?? ''}」自动开启空间迷雾`
        : nextPayload.readerUnlockedAtEpisodeId && !existingFog.readerUnlockedAtEpisodeId
          ? `伏笔/信息释放已揭晓（${nextPayload.readerUnlockedAtEpisodeId}），自动同步迷雾解锁`
          : '同步空间迷雾关联元数据';
      updates.push({
        collection,
        id: entityId,
        before: existingFog,
        after: nextPayload,
        reason,
      });
      const updatedExtensions = upsertSpatialFogExtension(entity.extensions, nextPayload);
      if (collection === 'objects') {
        suggestedDeltas.push({
          op: 'put',
          collection: 'objects',
          id: entityId,
          value: { ...cloneJson(entity as SpatialObject), extensions: updatedExtensions },
        });
      } else {
        suggestedDeltas.push({
          op: 'put',
          collection: 'connections',
          id: entityId,
          value: { ...cloneJson(entity as Connection), extensions: updatedExtensions },
        });
      }
    }
  };

  for (const obj of Object.values(input.workspace.objects)) {
    processEntity(
      'objects',
      obj,
      obj.title,
      index.objectIdToLocationId.get(obj.objectId),
      index.objectIdToMapId.get(obj.objectId),
    );
  }
  for (const conn of Object.values(input.workspace.connections)) {
    const fromTitle = index.byObjectId.get(conn.from.objectId)?.title ?? conn.from.objectId;
    const toTitle =
      conn.destination.kind === 'object'
        ? (index.byObjectId.get(conn.destination.objectId)?.title ?? conn.destination.objectId)
        : '未知终点';
    processEntity(
      'connections',
      conn,
      `${fromTitle} → ${toTitle}`,
      undefined,
      index.objectIdToMapId.get(conn.from.objectId),
    );
  }

  return { fogBindings, updates, suggestedDeltas };
}

/** Single-source visibility evaluator for `'author' | 'reader' | 'character:<id>'` viewpoints. */
export function isEntityVisibleInViewpoint(
  extensions: readonly NamespacedExtension[] | undefined,
  viewpoint: string | undefined,
  opts?: {
    asOfChapterOrdinal?: number;
    episodeOrderMap?: Readonly<Record<string, number>>;
  },
): {
  visible: boolean;
  masked: boolean;
  displayTitle?: string;
  visibility: SpatialFogVisibility;
} {
  const fog = readSpatialFogExtension(extensions);
  if (!fog || fog.defaultVisibility === 'public') {
    return { visible: true, masked: false, visibility: 'public' };
  }
  const vp = (viewpoint ?? 'author').trim();
  if (!vp || vp === 'author') {
    return { visible: true, masked: false, visibility: fog.defaultVisibility };
  }
  const readerUnlocked = isEpisodeUnlockedAsOf(
    fog.readerUnlockedAtEpisodeId,
    opts?.asOfChapterOrdinal,
    opts?.episodeOrderMap,
  );
  if (vp === 'reader') {
    if (readerUnlocked) return { visible: true, masked: false, visibility: fog.defaultVisibility };
    if (fog.defaultVisibility === 'rumored') {
      return {
        visible: true,
        masked: true,
        ...(fog.surfaceFacadeTitle ? { displayTitle: fog.surfaceFacadeTitle } : {}),
        visibility: 'rumored',
      };
    }
    return { visible: false, masked: true, visibility: 'secret_author_only' };
  }

  const charId = vp.startsWith('character:') ? vp.slice('character:'.length).trim() : vp;
  const charDiscovered = Boolean(charId) && (fog.discoveredByCharacterIds ?? []).includes(charId);
  if (charDiscovered || readerUnlocked) {
    return { visible: true, masked: false, visibility: fog.defaultVisibility };
  }
  if (fog.defaultVisibility === 'rumored') {
    return {
      visible: true,
      masked: true,
      ...(fog.surfaceFacadeTitle ? { displayTitle: fog.surfaceFacadeTitle } : {}),
      visibility: 'rumored',
    };
  }
  return { visible: false, masked: true, visibility: 'secret_author_only' };
}

// ── 5. Pure Deterministic Spatial Continuity Issues Detector ──

export interface ContinuitySceneNodeLike {
  id: string;
  title?: string;
  lineId?: string;
  lineTags?: readonly string[];
  episodeId?: string;
  storyTime: number;
  storyTimeLabel?: string;
  assetRefs?: readonly string[];
  location_refs?: readonly string[];
  spatialTransition?: SpatialTransitionLike;
}

export interface ContinuitySceneLineLike {
  id: string;
  name?: string;
  topology_role?: string;
  phase_ref?: string;
  visibility?: { status: 'open' } | { status: 'hidden-until'; target: string };
  freeform_override?: boolean;
  intentional_variance_reason?: string;
}

export interface ContinuitySceneGraphLike {
  nodes: readonly ContinuitySceneNodeLike[];
  lines?: readonly ContinuitySceneLineLike[];
  art_overrides?: readonly SceneArtOverrideLike[];
}

export interface ContinuityEpisodeLike {
  id: string;
  title?: string;
  phase_ref?: string;
  chapterOrdinal?: number;
  freeform_override?: boolean;
  intentional_variance_reason?: string;
  spatialTransition?: SpatialTransitionLike;
  location_refs?: readonly string[];
}

export interface ContinuityAssetCardLike {
  id: string;
  name: string;
  type: string;
  status?: string;
  aliases?: readonly string[];
}

export interface ComputeSpatialContinuityInput {
  workspace: AtlasWorkspace | null | undefined;
  sceneGraph?: ContinuitySceneGraphLike;
  episodes?: readonly ContinuityEpisodeLike[];
  phases?: readonly OutlinePhaseSpatialLike[];
  assetCards?: readonly ContinuityAssetCardLike[];
  promiseRegistry?: PromiseRegistryLike;
  infoReleaseMap?: InfoReleaseMapLike;
  speedProfile?: TravelSpeedProfile | TravelSpeedPresetId | string;
  episodeOrderMap?: Readonly<Record<string, number>>;
}

function findMatchingOverride(
  artOverrides: readonly SceneArtOverrideLike[] | undefined,
  allowedChecks: readonly string[],
  scopes: readonly string[],
): SceneArtOverrideLike | undefined {
  if (!artOverrides?.length) return undefined;
  const checkSet = new Set(allowedChecks);
  const scopeSet = new Set(scopes.filter((s) => s.length > 0));
  return artOverrides.find((ov) => {
    if (!checkSet.has(ov.check)) return false;
    if (!ov.scope || !ov.scope.trim()) return true;
    return scopeSet.has(ov.scope.trim());
  });
}

/**
 * Pure deterministic spatial continuity checker for Structure `ValidationOverlay` and
 * Writing `ChapterRuleCapsuleBar`.
 *
 * Detects:
 * 1. `'spatial-travel-conflict'`: multi-hop / blocked / impossible travel across adjacent scenes
 * 2. `'spatial-secret-leak'`: public narrative scene referencing a `secret_author_only` location
 *    that has not yet been revealed via `readerUnlockedAtEpisodeId`, `promise_registry`, or `info_release_map`.
 *
 * Strictly honors literary freedom: `freeform_override`, `montage_skip`, `hard_cut`, `flashback`,
 * and `scene_graph.art_overrides` ALWAYS downgrade issues to `severity: 'info'` (`exempted: true`).
 */
export function computeSpatialContinuityIssuesPure(
  input: ComputeSpatialContinuityInput,
): SpatialContinuityIssue[] {
  const workspace = input.workspace;
  if (!workspace || Object.keys(workspace.objects).length === 0) {
    return [];
  }
  const nodes = input.sceneGraph?.nodes ?? [];
  if (nodes.length === 0) return [];

  const locationCards = (input.assetCards ?? []).filter(
    (c) => c.type === 'location' && c.status !== 'deprecated',
  );
  const characterCards = new Map(
    (input.assetCards ?? []).filter((c) => c.type === 'character').map((c) => [c.id, c]),
  );
  const locationCardIdSet = new Set(locationCards.map((c) => c.id));
  const index = buildWorkspaceLocationIndex(workspace, locationCards);

  const lineById = new Map((input.sceneGraph?.lines ?? []).map((l) => [l.id, l]));
  const episodeById = new Map((input.episodes ?? []).map((e) => [e.id, e]));
  const phaseById = new Map((input.phases ?? []).map((p) => [p.id, p]));
  const artOverrides = input.sceneGraph?.art_overrides ?? [];

  // Derive episode ordinal map if not supplied
  const episodeOrderMap: Record<string, number> = { ...(input.episodeOrderMap ?? {}) };
  (input.episodes ?? []).forEach((ep, idx) => {
    if (!Object.hasOwn(episodeOrderMap, ep.id)) {
      episodeOrderMap[ep.id] = ep.chapterOrdinal ?? idx + 1;
    }
  });

  // Resolve primary Atlas objectId per scene
  const resolveSceneObjectId = (scene: ContinuitySceneNodeLike): string | undefined => {
    const direct = index.sceneIdToObjectId.get(scene.id);
    if (direct) return direct;
    for (const ref of scene.location_refs ?? []) {
      const objId = resolveAtlasObjectIdFromRef(index, ref);
      if (objId) return objId;
    }
    for (const assetId of scene.assetRefs ?? []) {
      if (locationCardIdSet.has(assetId) || index.locationIdToObjectId.has(assetId)) {
        const objId = resolveAtlasObjectIdFromRef(index, assetId);
        if (objId) return objId;
      }
    }
    const ep = scene.episodeId ? episodeById.get(scene.episodeId) : undefined;
    for (const ref of ep?.location_refs ?? []) {
      const objId = resolveAtlasObjectIdFromRef(index, ref);
      if (objId) return objId;
    }
    return undefined;
  };

  const sceneObjectMap = new Map<string, string>();
  for (const node of nodes) {
    const objId = resolveSceneObjectId(node);
    if (objId) sceneObjectMap.set(node.id, objId);
  }

  const issues: SpatialContinuityIssue[] = [];
  const checkedTravelPairs = new Set<string>();

  const getNodeLineIds = (node: ContinuitySceneNodeLike): string[] => {
    const ids: string[] = [];
    if (node.lineId) ids.push(node.lineId);
    for (const tag of node.lineTags ?? []) {
      if (tag && !ids.includes(tag)) ids.push(tag);
    }
    return ids;
  };

  // Helper to evaluate a consecutive pair of scenes
  const checkPair = (
    prev: ContinuitySceneNodeLike,
    next: ContinuitySceneNodeLike,
    characterContext?: { id: string; name: string },
  ) => {
    const fromObjectId = sceneObjectMap.get(prev.id);
    const toObjectId = sceneObjectMap.get(next.id);
    if (!fromObjectId || !toObjectId || fromObjectId === toObjectId) return;

    const dedupeKey = `${prev.id}->${next.id}`;
    if (checkedTravelPairs.has(dedupeKey)) return;
    checkedTravelPairs.add(dedupeKey);

    const ep = next.episodeId ? episodeById.get(next.episodeId) : undefined;
    const nextLines = getNodeLineIds(next)
      .map((lid) => lineById.get(lid))
      .filter((l): l is ContinuitySceneLineLike => Boolean(l));
    const freeformLine = nextLines.find((l) => l.freeform_override);
    const firstLinePhaseRef = nextLines.find((l) => Boolean(l.phase_ref))?.phase_ref;
    const phase =
      (ep?.phase_ref ? phaseById.get(ep.phase_ref) : undefined) ??
      (firstLinePhaseRef ? phaseById.get(firstLinePhaseRef) : undefined);

    const effectiveTransition = next.spatialTransition ?? ep?.spatialTransition;
    const normalizedArtOverrides: SceneArtOverrideLike[] = artOverrides.map((ov) =>
      ov.check === 'spatial-travel-conflict' ? { ...ov, check: 'spatial-travel' } : ov,
    );

    const episodeOrLineFreeform = Boolean(
      ep?.freeform_override ||
        freeformLine?.freeform_override ||
        phase?.freeform_override ||
        phase?.spatial_anchor?.freeformOverride?.enabled,
    );
    const episodeOverrideReason =
      ep?.intentional_variance_reason?.trim() ||
      freeformLine?.intentional_variance_reason?.trim() ||
      phase?.spatial_anchor?.freeformOverride?.reason?.trim() ||
      phase?.intentional_variance_reason?.trim();

    const check = compareAdjacentSceneTravel({
      workspace,
      fromScene: {
        id: prev.id,
        title: prev.title,
        storyTime: prev.storyTime,
        storyTimeLabel: prev.storyTimeLabel,
        spatialTransition: prev.spatialTransition,
      },
      toScene: {
        id: next.id,
        title: next.title,
        storyTime: next.storyTime,
        storyTimeLabel: next.storyTimeLabel,
        spatialTransition: effectiveTransition,
      },
      fromObjectId,
      toObjectId,
      speedProfile: input.speedProfile,
      artOverrides: normalizedArtOverrides,
      episodeFreeformOverride: episodeOrLineFreeform,
      ...(episodeOverrideReason ? { episodeOverrideReason } : {}),
      ensureLegacyFiniteRoute: true,
    });

    // Also run baseline (without override) so we only show exempted `'info'` when a real jump/conflict existed
    // OR when an explicit art_override was placed specifically on this scene/pair.
    let shouldEmit = check.severity === 'warning';
    if (!shouldEmit && check.exempted) {
      const explicitSceneOverride = findMatchingOverride(
        artOverrides,
        ['spatial-travel-conflict', 'spatial-teleport', 'spatial-travel', '*'],
        [next.id, `${prev.id}->${next.id}`],
      );
      const baseline = compareAdjacentSceneTravel({
        workspace,
        fromScene: {
          id: prev.id,
          title: prev.title,
          storyTime: prev.storyTime,
          storyTimeLabel: prev.storyTimeLabel,
        },
        toScene: {
          id: next.id,
          title: next.title,
          storyTime: next.storyTime,
          storyTimeLabel: next.storyTimeLabel,
        },
        fromObjectId,
        toObjectId,
        speedProfile: input.speedProfile,
        ensureLegacyFiniteRoute: true,
      });
      shouldEmit =
        Boolean(explicitSceneOverride) ||
        baseline.severity === 'warning' ||
        baseline.route.hops >= 2;
    }

    if (!shouldEmit) return;

    const chapterOrdinal = next.episodeId ? episodeOrderMap[next.episodeId] : undefined;
    const toLocId = index.objectIdToLocationId.get(toObjectId);
    const charPrefix = characterContext ? `角色「${characterContext.name}」` : '';
    const title = check.exempted
      ? `已标记刻意破格：${check.fromTitle} → ${check.toTitle}`
      : `行程跨度冲突：${check.fromTitle} → ${check.toTitle}`;

    issues.push({
      id: `spatial-travel-conflict:${prev.id}:${next.id}`,
      issueCode: 'spatial-travel-conflict',
      severity: check.exempted ? 'info' : 'warning',
      sceneId: next.id,
      fromSceneId: prev.id,
      ...(next.episodeId ? { episodeId: next.episodeId } : {}),
      ...(chapterOrdinal !== undefined ? { chapterOrdinal } : {}),
      ...(toLocId ? { locationId: toLocId } : {}),
      objectId: toObjectId,
      fromObjectId,
      toObjectId,
      fromTitle: check.fromTitle,
      toTitle: check.toTitle,
      ...(characterContext
        ? { characterId: characterContext.id, characterName: characterContext.name }
        : {}),
      hops: check.route.hops,
      ...(check.route.estimatedHours !== undefined
        ? { estimatedHours: check.route.estimatedHours }
        : {}),
      routeSummary: check.routeSummary,
      title,
      message: `${charPrefix}${check.note ?? `从「${check.fromTitle}」到「${check.toTitle}」跨度 ${check.route.hops} 跳（${check.routeSummary}）`}`,
      suggestion: check.exempted
        ? undefined
        : '可补写赶路过渡、调整出行方式，或点击「刻意破格 / 瞬间切镜」降级为留白豁免。',
      exempted: check.exempted,
      ...(check.exemptionReason ? { exemptionReason: check.exemptionReason } : {}),
      overrideCheckKey: 'spatial-travel-conflict',
      overrideScope: next.id,
    });
  };

  // 1a. Check consecutive scenes per character assetRef (tracks cross-line character teleports)
  const scenesByCharacter = new Map<string, ContinuitySceneNodeLike[]>();
  for (const node of nodes) {
    if (!sceneObjectMap.has(node.id)) continue;
    for (const ref of node.assetRefs ?? []) {
      if (characterCards.has(ref)) {
        const list = scenesByCharacter.get(ref) ?? [];
        list.push(node);
        scenesByCharacter.set(ref, list);
      }
    }
  }
  for (const [charId, charScenes] of scenesByCharacter.entries()) {
    const sorted = [...charScenes].sort(
      (a, b) => a.storyTime - b.storyTime || a.id.localeCompare(b.id),
    );
    const charCard = characterCards.get(charId);
    for (let i = 0; i < sorted.length - 1; i++) {
      checkPair(sorted[i]!, sorted[i + 1]!, {
        id: charId,
        name: charCard?.name ?? charId,
      });
    }
  }

  // 1b. Check consecutive scenes along each narrative line
  const scenesByLine = new Map<string, ContinuitySceneNodeLike[]>();
  for (const node of nodes) {
    if (!sceneObjectMap.has(node.id)) continue;
    const lineIds = getNodeLineIds(node);
    const keys = lineIds.length > 0 ? lineIds : ['__default__'];
    for (const key of keys) {
      const list = scenesByLine.get(key) ?? [];
      list.push(node);
      scenesByLine.set(key, list);
    }
  }
  for (const lineScenes of scenesByLine.values()) {
    const sorted = [...lineScenes].sort(
      (a, b) => a.storyTime - b.storyTime || a.id.localeCompare(b.id),
    );
    for (let i = 0; i < sorted.length - 1; i++) {
      checkPair(sorted[i]!, sorted[i + 1]!);
    }
  }

  // 2. Check `'spatial-secret-leak'` on public scenes using unrevealed `secret_author_only` objects
  const fogSync = syncSpatialFogWithPromisesAndInfoRelease({
    workspace,
    promiseRegistry: input.promiseRegistry,
    infoReleaseMap: input.infoReleaseMap,
    episodeOrderMap,
  });
  const fogByObjectId = new Map(
    fogSync.fogBindings.filter((f) => f.targetCollection === 'objects').map((f) => [f.targetId, f]),
  );

  const revealedScenesByObject = new Set<string>();
  for (const entry of input.infoReleaseMap?.entries ?? []) {
    if ((entry.reveal?.length ?? 0) > 0) {
      revealedScenesByObject.add(entry.sceneRef);
    }
  }
  const payoffScenesByPromise = new Map<string, Set<string>>();
  for (const b of [
    ...(input.promiseRegistry?.beats ?? []),
    ...(input.promiseRegistry?.occurrences ?? []),
  ]) {
    if (b.kind === 'payoff' && b.sceneRef) {
      const set = payoffScenesByPromise.get(b.promiseId) ?? new Set<string>();
      set.add(b.sceneRef);
      payoffScenesByPromise.set(b.promiseId, set);
    }
  }

  for (const node of nodes) {
    const objectId = sceneObjectMap.get(node.id);
    if (!objectId) continue;
    const fog = fogByObjectId.get(objectId);
    if (!fog || fog.defaultVisibility !== 'secret_author_only') continue;

    const nodeLines = getNodeLineIds(node)
      .map((lid) => lineById.get(lid))
      .filter((l): l is ContinuitySceneLineLike => Boolean(l));
    // Hidden/offline/if-branch lines are intentionally hidden from readers
    const isHiddenLine =
      nodeLines.length > 0 &&
      nodeLines.every(
        (line) =>
          line.visibility?.status === 'hidden-until' ||
          line.topology_role === 'offline' ||
          line.topology_role === 'if-branch',
      );
    if (isHiddenLine) {
      continue;
    }

    const sceneOrdinal = node.episodeId ? episodeOrderMap[node.episodeId] : undefined;
    const unlockedByOrder =
      fog.readerUnlockedAtEpisodeId !== undefined &&
      (sceneOrdinal === undefined ||
        (Object.hasOwn(episodeOrderMap, fog.readerUnlockedAtEpisodeId) &&
          episodeOrderMap[fog.readerUnlockedAtEpisodeId]! <= sceneOrdinal));
    const unlockedBySceneReveal = revealedScenesByObject.has(node.id);
    const unlockedByPromisePayoff =
      Boolean(fog.linkedPromiseId) &&
      (payoffScenesByPromise.get(fog.linkedPromiseId!)?.has(node.id) ?? false);

    if (unlockedByOrder || unlockedBySceneReveal || unlockedByPromisePayoff) {
      continue;
    }

    const ep = node.episodeId ? episodeById.get(node.episodeId) : undefined;
    const freeformLine = nodeLines.find((l) => l.freeform_override);
    const firstLinePhaseRef = nodeLines.find((l) => Boolean(l.phase_ref))?.phase_ref;
    const phase =
      (ep?.phase_ref ? phaseById.get(ep.phase_ref) : undefined) ??
      (firstLinePhaseRef ? phaseById.get(firstLinePhaseRef) : undefined);

    const artOv = findMatchingOverride(
      artOverrides,
      ['spatial-secret-leak', 'spatial-fog', '*'],
      [node.id, objectId],
    );
    const transitionExempt =
      node.spatialTransition?.mode === 'freeform_override' ||
      node.spatialTransition?.mode === 'flashback' ||
      Boolean(
        node.spatialTransition?.freeformOverride &&
          node.spatialTransition.freeformOverride.enabled !== false,
      );
    const freeformExempt = Boolean(
      ep?.freeform_override ||
        freeformLine?.freeform_override ||
        phase?.freeform_override ||
        phase?.spatial_anchor?.freeformOverride?.enabled,
    );
    const exempted = Boolean(artOv || transitionExempt || freeformExempt);
    const transitionModeLabel =
      node.spatialTransition?.mode === 'flashback'
        ? '闪回/倒叙时间线'
        : node.spatialTransition?.mode === 'montage_skip'
          ? '省略赶路'
          : node.spatialTransition?.mode === 'hard_cut'
            ? '瞬间切镜'
            : '刻意破格';
    const exemptionReason =
      artOv?.reason?.trim() ||
      (artOv ? '场景图刻意破格豁免' : undefined) ||
      node.spatialTransition?.freeformOverride?.reason?.trim() ||
      (transitionExempt ? `场次转场豁免（${transitionModeLabel}）` : undefined) ||
      ep?.intentional_variance_reason?.trim() ||
      freeformLine?.intentional_variance_reason?.trim() ||
      phase?.spatial_anchor?.freeformOverride?.reason?.trim() ||
      (freeformExempt ? '刻意破格豁免' : undefined);

    const objTitle = index.byObjectId.get(objectId)?.title ?? objectId;
    const locId = index.objectIdToLocationId.get(objectId);

    issues.push({
      id: `spatial-secret-leak:${node.id}:${objectId}`,
      issueCode: 'spatial-secret-leak',
      severity: exempted ? 'info' : 'warning',
      sceneId: node.id,
      ...(node.episodeId ? { episodeId: node.episodeId } : {}),
      ...(sceneOrdinal !== undefined ? { chapterOrdinal: sceneOrdinal } : {}),
      ...(locId ? { locationId: locId } : {}),
      objectId,
      toObjectId: objectId,
      toTitle: objTitle,
      title: exempted
        ? `已标记刻意破格：秘密地点「${objTitle}」`
        : `未揭晓秘密地点提醒：「${objTitle}」`,
      message: exempted
        ? `场景「${node.title ?? node.id}」涉及作者密雾地点「${objTitle}」，已按刻意破格豁免（${exemptionReason ?? ''}）`
        : `公开叙事场景「${node.title ?? node.id}」使用了当前尚未对读者揭晓的秘密地点「${objTitle}」${fog.surfaceFacadeTitle ? `（表象名：${fog.surfaceFacadeTitle}）` : ''}，且未检测到对应揭晓记录。`,
      suggestion: exempted
        ? undefined
        : '可在图册/伏笔面板设置本场为揭晓点，或改用表面伪装名称，或点击「刻意破格」允许戏剧反讽提前曝光。',
      exempted,
      ...(exemptionReason ? { exemptionReason } : {}),
      overrideCheckKey: 'spatial-secret-leak',
      overrideScope: node.id,
    });
  }

  return issues;
}
