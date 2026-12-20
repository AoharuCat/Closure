import { finiteDijkstra, type WeightedArc } from './geography-dijkstra';
import {
  evaluateCondition,
  reservedRoutingRule,
  terrainDerivationDiagnostics,
  type ConditionContext,
} from './route';
import type {
  AtlasWorkspace,
  AuthorityRef,
  Connection,
  Diagnostic,
  EvaluationStatus,
  JsonValue,
  NamespacedExtension,
  NarrativeSpatialExtensionV1,
  Quantity,
  SpatialDomain,
  SpatialFogExtensionV1,
  SpatialFogVisibility,
  TerritoryControlStatus,
  TruthValue,
} from './types';
import { isArchiveUnboundRef, isRecord, ownValue } from './validation';

// ── Extension Read Helpers (closure:spatial-fog v1 & closure:narrative-spatial v1) ──

const VALID_FOG_VISIBILITY = new Set<SpatialFogVisibility>([
  'public',
  'rumored',
  'secret_author_only',
]);

const VALID_CONTROL_STATUS = new Set<TerritoryControlStatus>([
  'controlled',
  'contested',
  'besieged',
  'fallen',
  'ruins',
]);

const trimStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

function findExtPayload(
  extensions: readonly NamespacedExtension[] | undefined,
  namespace: string,
): Record<string, unknown> | undefined {
  if (!Array.isArray(extensions)) return undefined;
  for (const ext of extensions) {
    if (ext.namespace === namespace && ext.schemaVersion === 1 && isRecord(ext.payload)) {
      return ext.payload;
    }
  }
  return undefined;
}

function readNonEmptyStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const cleaned = value
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
  return cleaned.length > 0 ? cleaned : undefined;
}

export type ConnectionTravelMedium = 'land' | 'waterway' | 'sea_lane';

export interface TravelTerrainFactor {
  terrainGrade?: number;
  medium?: ConnectionTravelMedium;
  waterway?: boolean;
  sea_lane?: boolean;
  currentDirection?: 'downstream' | 'upstream' | 'neutral';
}

export interface TravelTerrainExtensionV1 {
  namespace: 'closure:travel-terrain';
  schemaVersion: 1;
  payload: TravelTerrainFactor;
}

const VALID_MEDIUMS = new Set<string>(['land', 'waterway', 'sea_lane']);
const VALID_CURRENTS = new Set<string>(['downstream', 'upstream', 'neutral']);

/**
 * Reads the first valid `closure:travel-terrain` v1 payload from a connection's extensions.
 */
export function readTravelTerrainExtension(
  extensions: readonly NamespacedExtension[] | undefined,
): TravelTerrainFactor | undefined {
  if (!Array.isArray(extensions)) return undefined;
  for (const ext of extensions) {
    if (
      ext.namespace !== 'closure:travel-terrain' ||
      ext.schemaVersion !== 1 ||
      !isRecord(ext.payload)
    )
      continue;
    const p = ext.payload;
    const out: TravelTerrainFactor = {};
    if (typeof p.terrainGrade === 'number' && Number.isFinite(p.terrainGrade))
      out.terrainGrade = p.terrainGrade;
    if (typeof p.medium === 'string' && VALID_MEDIUMS.has(p.medium))
      out.medium = p.medium as ConnectionTravelMedium;
    if (typeof p.waterway === 'boolean') out.waterway = p.waterway;
    if (typeof p.sea_lane === 'boolean') out.sea_lane = p.sea_lane;
    if (typeof p.currentDirection === 'string' && VALID_CURRENTS.has(p.currentDirection))
      out.currentDirection = p.currentDirection as TravelTerrainFactor['currentDirection'];
    if (Object.keys(out).length > 0) return out;
  }
  return undefined;
}

/**
 * Computes a terrain/waterway speed multiplier (`1` when absent or for aerial/teleport profiles).
 */
export function computeEdgeTerrainSpeedMultiplier(
  factor: TravelTerrainFactor | undefined,
  profileId?: string,
): number {
  if (!factor || profileId === 'sword_flight' || profileId === 'teleport_array') return 1;
  const medium =
    factor.medium ?? (factor.sea_lane ? 'sea_lane' : factor.waterway ? 'waterway' : 'land');
  let mult = 1;
  if (medium === 'waterway' || medium === 'sea_lane') {
    const base = medium === 'sea_lane' ? 1.4 : 1.25;
    const cur =
      factor.currentDirection === 'downstream'
        ? 1.3
        : factor.currentDirection === 'upstream'
          ? 0.72
          : 1;
    mult = base * cur;
  } else if (typeof factor.terrainGrade === 'number' && Number.isFinite(factor.terrainGrade)) {
    const g = Math.max(-0.5, Math.min(1.5, factor.terrainGrade));
    const slopeScale = profileId === 'fast_horse' || profileId === 'modern_transit' ? 3.2 : 2.5;
    mult = g > 0 ? 1 / (1 + g * slopeScale) : g < 0 ? Math.min(1.15, 1 + -g * 0.3) : 1;
  }
  return Number.isFinite(mult) ? Math.max(0.15, Math.min(3, mult)) : 1;
}

/** Reads the first valid `closure:spatial-fog` v1 payload from an entity's extensions. */
export function readSpatialFogExtension(
  extensions: readonly NamespacedExtension[] | undefined,
): SpatialFogExtensionV1['payload'] | undefined {
  const p = findExtPayload(extensions, 'closure:spatial-fog');
  if (!p || typeof p.defaultVisibility !== 'string') return undefined;
  if (!VALID_FOG_VISIBILITY.has(p.defaultVisibility as SpatialFogVisibility)) return undefined;
  const discovered = readNonEmptyStringArray(p.discoveredByCharacterIds);
  const out: SpatialFogExtensionV1['payload'] = {
    defaultVisibility: p.defaultVisibility as SpatialFogVisibility,
  };
  if (discovered) out.discoveredByCharacterIds = discovered;
  for (const k of [
    'readerUnlockedAtEpisodeId',
    'surfaceFacadeTitle',
    'surfaceFacadeNote',
    'linkedPromiseId',
    'linkedInfoReleaseEntryId',
  ] as const) {
    const v = trimStr(p[k]);
    if (v) out[k] = v;
  }
  return out;
}

/** Reads the first valid `closure:narrative-spatial` v1 payload from an entity's extensions. */
export function readNarrativeSpatialExtension(
  extensions: readonly NamespacedExtension[] | undefined,
): NarrativeSpatialExtensionV1['payload'] | undefined {
  const p = findExtPayload(extensions, 'closure:narrative-spatial');
  if (!p) return undefined;
  const out: NarrativeSpatialExtensionV1['payload'] = {};
  if (typeof p.mapTierRank === 'number' && Number.isInteger(p.mapTierRank) && p.mapTierRank >= 0)
    out.mapTierRank = p.mapTierRank;
  const powerCeilingLabel = trimStr(p.powerCeilingLabel);
  if (powerCeilingLabel) out.powerCeilingLabel = powerCeilingLabel;
  const controllingFactionId = trimStr(p.controllingFactionId);
  if (controllingFactionId) out.controllingFactionId = controllingFactionId;
  if (
    typeof p.controlStatus === 'string' &&
    VALID_CONTROL_STATUS.has(p.controlStatus as TerritoryControlStatus)
  )
    out.controlStatus = p.controlStatus as TerritoryControlStatus;
  const tacticalTraits = readNonEmptyStringArray(p.tacticalTraits);
  if (tacticalTraits) out.tacticalTraits = tacticalTraits;
  const damageSummary = trimStr(p.damageSummary);
  if (damageSummary) out.damageSummary = damageSummary;
  return out;
}

// ── Legacy Workspace Finite-Route Compatibility ──

function hasReservedExtensionNamespace(
  extensions: readonly NamespacedExtension[] | undefined,
): boolean {
  return (extensions ?? []).some(
    (ext) => ext.namespace === 'closure:star' || ext.namespace === 'closure:backroom',
  );
}

/**
 * Explicit compatibility helper for legacy Atlas workspaces whose ordinary
 * `plane` / `topology` domains were created before Stage 0 with `compute: []`,
 * no `ruleRefs`, and no reserved `closure:star` / `closure:backroom` extensions.
 *
 * Returns a non-mutated copy with `'finite-route'` enabled on eligible domains,
 * while strictly leaving domains with custom rules, explicit compute lists, or
 * reserved extensions untouched.
 */
export function ensureFiniteRouteCapability(workspace: AtlasWorkspace): AtlasWorkspace {
  let changed = false;
  const nextDomains: Record<string, SpatialDomain> = {};

  for (const [domainId, domain] of Object.entries(workspace.domains)) {
    const eligibleLegacy =
      (domain.geometryKind === 'plane' || domain.geometryKind === 'topology') &&
      domain.capabilities.compute.length === 0 &&
      domain.ruleRefs.length === 0 &&
      !reservedRoutingRule(domain.extensions) &&
      !hasReservedExtensionNamespace(domain.extensions);

    if (eligibleLegacy) {
      changed = true;
      nextDomains[domainId] = {
        ...domain,
        capabilities: {
          ...domain.capabilities,
          compute: ['finite-route'],
        },
      };
    } else {
      nextDomains[domainId] = domain;
    }
  }

  if (!changed) return workspace;
  return {
    ...workspace,
    domains: nextDomains,
  };
}

// ── Dynamic Travel Speed Profiles & Presets ──

export interface TravelSpeedProfile {
  profileId: string;
  label: string;
  /** Base horizontal travel speed in meters per hour (> 0). */
  baseSpeedMetersPerHour: number;
  /** Optional per-passageKind multiplier. `Infinity` denotes instant traversal; `<= 0` blocks distance-based travel. */
  passageMultipliers?: Partial<Record<Connection['passageKind'], number>>;
  /** Whether `teleport` / `portal` connections may be traversed. Defaults to `false` unless enabled. */
  allowTeleport?: boolean;
  /** Static condition facts held by the traveler (e.g., pass token, realm gate flag). */
  conditionFacts?: Record<string, JsonValue>;
}

export const TRAVEL_SPEED_PRESET_IDS = [
  'mortal_foot',
  'fast_horse',
  'sword_flight',
  'modern_transit',
  'teleport_array',
] as const;

export type TravelSpeedPresetId = (typeof TRAVEL_SPEED_PRESET_IDS)[number];

export const STANDARD_TRAVEL_SPEED_PROFILES: Readonly<
  Record<TravelSpeedPresetId, TravelSpeedProfile>
> = {
  mortal_foot: {
    profileId: 'mortal_foot',
    label: '凡人徒步',
    baseSpeedMetersPerHour: 4_500,
    passageMultipliers: {
      road: 1.0,
      path: 0.65,
      door: 1.0,
      stairs: 0.5,
    },
    allowTeleport: false,
  },
  fast_horse: {
    profileId: 'fast_horse',
    label: '快马驿道',
    baseSpeedMetersPerHour: 18_000,
    passageMultipliers: {
      road: 1.0,
      path: 0.5,
      door: 0.35,
      stairs: 0.25,
    },
    allowTeleport: false,
  },
  sword_flight: {
    profileId: 'sword_flight',
    label: '御剑飞行',
    baseSpeedMetersPerHour: 120_000,
    passageMultipliers: {
      road: 1.0,
      path: 1.0,
      door: 0.8,
      stairs: 0.8,
      teleport: Number.POSITIVE_INFINITY,
      portal: Number.POSITIVE_INFINITY,
    },
    allowTeleport: true,
  },
  modern_transit: {
    profileId: 'modern_transit',
    label: '现代交通',
    baseSpeedMetersPerHour: 80_000,
    passageMultipliers: {
      road: 1.0,
      path: 0.3,
      door: 0.5,
      stairs: 0.4,
    },
    allowTeleport: false,
  },
  teleport_array: {
    profileId: 'teleport_array',
    label: '传送阵',
    baseSpeedMetersPerHour: 300_000,
    passageMultipliers: {
      road: 1.0,
      path: 1.0,
      door: 1.0,
      stairs: 1.0,
      teleport: Number.POSITIVE_INFINITY,
      portal: Number.POSITIVE_INFINITY,
    },
    allowTeleport: true,
  },
};

const PROFILE_HINT_MATCHERS: ReadonlyArray<{ pattern: RegExp; presetId: TravelSpeedPresetId }> = [
  { pattern: /传送|空间门|瞬移|跃迁|teleport|portal/i, presetId: 'teleport_array' },
  { pattern: /御剑|飞舟|遁光|飞行|缩地|御风|sword|flight/i, presetId: 'sword_flight' },
  { pattern: /高铁|汽车|地铁|飞机|列车|机车|现代|transit|train|car/i, presetId: 'modern_transit' },
  { pattern: /快马|骑马|驿道|轻骑|骏马|战马|马车|horse|cavalry/i, presetId: 'fast_horse' },
  { pattern: /徒步|步行|脚力|行军|重甲|foot|walk/i, presetId: 'mortal_foot' },
];

/** Resolves a `TravelSpeedProfile` object, preset ID, or natural-language travel hint. Defaults to `mortal_foot`. */
export function resolveTravelSpeedProfile(
  profileOrHint?: TravelSpeedProfile | TravelSpeedPresetId | string,
): TravelSpeedProfile {
  if (!profileOrHint) return STANDARD_TRAVEL_SPEED_PROFILES.mortal_foot;
  if (typeof profileOrHint !== 'string') return profileOrHint;
  const trimmed = profileOrHint.trim();
  if (!trimmed) return STANDARD_TRAVEL_SPEED_PROFILES.mortal_foot;
  if (Object.hasOwn(STANDARD_TRAVEL_SPEED_PROFILES, trimmed)) {
    return STANDARD_TRAVEL_SPEED_PROFILES[trimmed as TravelSpeedPresetId];
  }
  for (const matcher of PROFILE_HINT_MATCHERS) {
    if (matcher.pattern.test(trimmed)) {
      return STANDARD_TRAVEL_SPEED_PROFILES[matcher.presetId];
    }
  }
  return STANDARD_TRAVEL_SPEED_PROFILES.mortal_foot;
}

// ── Unit Conversion (Honest: unrecognized units return undefined, never guessed) ──

const mapNum = (spec: string): Readonly<Record<string, number>> =>
  Object.fromEntries(
    spec.split(' ').map((pair) => {
      const [k, v] = pair.split('=');
      return [k!, Number(v)];
    }),
  );
const LENGTH_TO_METERS = mapNum(
  'mm=0.001 cm=0.01 m=1 meter=1 meters=1 米=1 km=1000 kilometer=1000 kilometers=1000 公里=1000 千米=1000 里=500 华里=500 mile=1609.344 miles=1609.344',
);
const DURATION_TO_HOURS = mapNum(
  `ms=${1 / 3_600_000} s=${1 / 3_600} sec=${1 / 3_600} secs=${1 / 3_600} second=${1 / 3_600} seconds=${1 / 3_600} 秒=${1 / 3_600} min=${1 / 60} mins=${1 / 60} minute=${1 / 60} minutes=${1 / 60} 分=${1 / 60} 分钟=${1 / 60} 刻=0.25 一刻=0.25 h=1 hr=1 hrs=1 hour=1 hours=1 小时=1 时辰=2 d=24 day=24 days=24 天=24 日=24`,
);

export function quantityToMeters(quantity: Quantity | undefined): number | undefined {
  if (!quantity || !Number.isFinite(quantity.value) || quantity.value < 0) return undefined;
  const key = quantity.unit.trim().toLowerCase();
  const factor = Object.hasOwn(LENGTH_TO_METERS, key)
    ? LENGTH_TO_METERS[key]
    : Object.hasOwn(LENGTH_TO_METERS, quantity.unit.trim())
      ? LENGTH_TO_METERS[quantity.unit.trim()]
      : undefined;
  if (factor === undefined) return undefined;
  const meters = quantity.value * factor;
  return Number.isFinite(meters) ? meters : undefined;
}

export function quantityToHours(quantity: Quantity | undefined): number | undefined {
  if (!quantity || !Number.isFinite(quantity.value) || quantity.value < 0) return undefined;
  const key = quantity.unit.trim().toLowerCase();
  const factor = Object.hasOwn(DURATION_TO_HOURS, key)
    ? DURATION_TO_HOURS[key]
    : Object.hasOwn(DURATION_TO_HOURS, quantity.unit.trim())
      ? DURATION_TO_HOURS[quantity.unit.trim()]
      : undefined;
  if (factor === undefined) return undefined;
  const hours = quantity.value * factor;
  return Number.isFinite(hours) ? hours : undefined;
}

export function formatTravelDurationHours(hours: number): string {
  if (!Number.isFinite(hours) || hours < 0) return '未知耗时';
  if (hours === 0) return '瞬达';
  if (hours < 1 / 60) return '不足 1 分钟';
  if (hours < 1) {
    const mins = Math.max(1, Math.round(hours * 60));
    return `约 ${mins} 分钟`;
  }
  if (hours < 24) {
    const rounded = Math.round(hours * 10) / 10;
    return `约 ${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} 小时`;
  }
  const days = Math.floor(hours / 24);
  const remHours = Math.round((hours - days * 24) * 10) / 10;
  if (remHours <= 0) return `约 ${days} 天`;
  return `约 ${days} 天 ${Number.isInteger(remHours) ? remHours : remHours.toFixed(1)} 小时`;
}

// ── Single-Edge Travel Calibration ──

export type DurationQualification = 'resolved' | 'unresolved' | 'unsupported';

export interface ConnectionTravelEstimate {
  connectionId: string;
  passageKind: Connection['passageKind'];
  passable: TruthValue;
  durationQualification: DurationQualification;
  /** Resolved travel duration in hours; ALWAYS undefined when `durationQualification !== 'resolved'`. */
  hours?: number;
  distanceMeters?: number;
  source: 'explicit_duration' | 'distance_calibrated' | 'instant_passage' | 'hops_only' | 'blocked';
  humanLabel: string;
  diagnostic?: Diagnostic;
}

export interface ConnectionTravelOptions {
  context?: ConditionContext;
  blockedConnectionIds?: ReadonlySet<string>;
  terrainFactorOverride?: TravelTerrainFactor;
}

/**
 * Pure-code edge travel time estimator with strict three-valued honesty:
 * 1. Explicit `connection.duration` takes priority when its unit is known.
 * 2. Otherwise `connection.distance` is calibrated via `speedProfile` and `passageMultipliers`.
 * 3. Teleport/portal edges respect `allowTeleport`, `condition`, and explicit duration / infinite multiplier.
 * 4. Missing or unconvertible distance/duration is strictly tagged `'unresolved'` (zero fabricated km/hours).
 */
export function estimateConnectionTravel(
  connection: Connection,
  profileInput?: TravelSpeedProfile | TravelSpeedPresetId | string,
  options: ConnectionTravelOptions = {},
): ConnectionTravelEstimate {
  const profile = resolveTravelSpeedProfile(profileInput);
  const mk = (
    extra: Omit<ConnectionTravelEstimate, 'connectionId' | 'passageKind'>,
  ): ConnectionTravelEstimate => ({
    connectionId: connection.connectionId,
    passageKind: connection.passageKind,
    ...extra,
  });

  if (options.blockedConnectionIds?.has(connection.connectionId)) {
    return mk({
      passable: 'false',
      durationQualification: 'resolved',
      source: 'blocked',
      humanLabel: '已临时封锁',
    });
  }

  const mergedContext: ConditionContext = {
    ...(options.context ?? {}),
    facts: {
      ...(profile.conditionFacts ?? {}),
      ...(options.context?.facts ?? {}),
    },
  };
  const condEval = evaluateCondition(connection.condition, mergedContext);
  if (condEval.value === 'false') {
    return mk({
      passable: 'false',
      durationQualification: 'resolved',
      source: 'blocked',
      humanLabel: '通道条件未满足/已封锁',
    });
  }

  const isTeleport = connection.passageKind === 'teleport' || connection.passageKind === 'portal';
  if (isTeleport && profile.allowTeleport === false) {
    return mk({
      passable: 'false',
      durationQualification: 'resolved',
      source: 'blocked',
      humanLabel: `当前出行方式（${profile.label}）不可使用传送/空间门`,
    });
  }

  const passable: TruthValue = condEval.value;
  const distanceMeters = quantityToMeters(connection.distance);

  // Priority 1: Explicit duration on the connection
  if (connection.duration) {
    if (!Number.isFinite(connection.duration.value) || connection.duration.value < 0) {
      return mk({
        passable,
        durationQualification: 'unsupported',
        ...(distanceMeters !== undefined ? { distanceMeters } : {}),
        source: 'hops_only',
        humanLabel: '耗时数值非法',
        diagnostic: {
          code: 'invalid-duration',
          message: 'Connection duration must be a finite nonnegative quantity.',
          ids: [connection.connectionId],
        },
      });
    }
    const explicitHours = quantityToHours(connection.duration);
    if (explicitHours !== undefined) {
      return mk({
        passable,
        durationQualification: 'resolved',
        hours: explicitHours,
        ...(distanceMeters !== undefined ? { distanceMeters } : {}),
        source: 'explicit_duration',
        humanLabel: `耗时=${connection.duration.value}${connection.duration.unit}`,
      });
    }
    return mk({
      passable,
      durationQualification: 'unresolved',
      ...(distanceMeters !== undefined ? { distanceMeters } : {}),
      source: 'hops_only',
      humanLabel: `耗时=${connection.duration.value}${connection.duration.unit}（未换算）`,
    });
  }

  // Priority 2: Instant teleport/portal when allowed and condition is satisfied
  const multiplier = profile.passageMultipliers?.[connection.passageKind] ?? 1;
  if (isTeleport && multiplier === Number.POSITIVE_INFINITY && passable === 'true') {
    return mk({
      passable,
      durationQualification: 'resolved',
      hours: 0,
      ...(distanceMeters !== undefined ? { distanceMeters } : {}),
      source: 'instant_passage',
      humanLabel: `瞬达（${profile.label}）`,
    });
  }

  // Priority 3: Calibrate from explicit distance + TravelSpeedProfile
  if (connection.distance) {
    if (!Number.isFinite(connection.distance.value) || connection.distance.value < 0) {
      return mk({
        passable,
        durationQualification: 'unsupported',
        source: 'hops_only',
        humanLabel: '距离数值非法',
        diagnostic: {
          code: 'invalid-distance',
          message: 'Connection distance must be a finite nonnegative quantity.',
          ids: [connection.connectionId],
        },
      });
    }
    if (distanceMeters !== undefined) {
      if (multiplier === Number.POSITIVE_INFINITY) {
        return mk({
          passable,
          durationQualification: 'resolved',
          hours: 0,
          distanceMeters,
          source: 'instant_passage',
          humanLabel: `距离=${connection.distance.value}${connection.distance.unit}，瞬达`,
        });
      }
      if (
        !Number.isFinite(profile.baseSpeedMetersPerHour) ||
        profile.baseSpeedMetersPerHour <= 0 ||
        multiplier <= 0
      ) {
        return mk({
          passable: multiplier <= 0 ? 'false' : passable,
          durationQualification: multiplier <= 0 ? 'resolved' : 'unsupported',
          distanceMeters,
          source: multiplier <= 0 ? 'blocked' : 'hops_only',
          humanLabel: multiplier <= 0 ? `${profile.label}无法通行此路段` : '速率配置非法',
        });
      }
      const terrainFactor =
        options.terrainFactorOverride ?? readTravelTerrainExtension(connection.extensions);
      const terrainMultiplier = computeEdgeTerrainSpeedMultiplier(terrainFactor, profile.profileId);
      const hours =
        distanceMeters / (profile.baseSpeedMetersPerHour * multiplier * terrainMultiplier);
      if (Number.isFinite(hours)) {
        return mk({
          passable,
          durationQualification: 'resolved',
          hours,
          distanceMeters,
          source: 'distance_calibrated',
          humanLabel: `距离=${connection.distance.value}${connection.distance.unit}，${formatTravelDurationHours(hours)}（${profile.label}）`,
        });
      }
    }
    return mk({
      passable,
      durationQualification: 'unresolved',
      source: 'hops_only',
      humanLabel: `距离=${connection.distance.value}${connection.distance.unit}（单位未换算）`,
    });
  }

  return mk({
    passable,
    durationQualification: 'unresolved',
    source: 'hops_only',
    humanLabel: '1跳（未标距离）',
  });
}

// ── Calibrated Multi-Hop Route Solver (Strict Three-Valued Honesty) ──

export interface CalibratedRouteRequest {
  fromObjectId: string;
  toObjectId: string;
  speedProfile?: TravelSpeedProfile | TravelSpeedPresetId | string;
  context?: ConditionContext;
  graphComplete?: boolean;
  objectIds?: readonly string[];
  includeCandidates?: boolean;
  blockedConnectionIds?: readonly string[];
  maxNodes?: number;
  maxEdges?: number;
  maxSettled?: number;
  cancelled?: () => boolean;
  qualify?: (ref: AuthorityRef) => TruthValue;
  /** When true, upgrades legacy `compute: []` ordinary domains via `ensureFiniteRouteCapability` before querying. */
  ensureLegacyFiniteRoute?: boolean;
}

export interface CalibratedRouteResult {
  status: EvaluationStatus;
  reachable: TruthValue;
  durationQualification: DurationQualification;
  revision: number;
  profileId: string;
  profileLabel: string;
  objectIds: string[];
  connectionIds: string[];
  hops: number;
  /** Defined ONLY when `reachable === 'true'` and `durationQualification === 'resolved'`. Never fabricated. */
  estimatedHours?: number;
  totalDistanceMeters?: number;
  unresolvedConnectionIds: string[];
  optimal: boolean;
  completeness: 'complete' | 'incomplete';
  settled: number;
  diagnostics: Diagnostic[];
  summaryText: string;
}

function combineTruth(values: readonly TruthValue[]): TruthValue {
  if (values.includes('false')) return 'false';
  if (values.includes('unknown')) return 'unknown';
  return 'true';
}

/**
 * Pure-code Dijkstra route planner calibrated by `TravelSpeedProfile`.
 *
 * Strictly obeys three-valued honesty:
 * - Never fabricates kilometers or travel hours when any chosen edge lacks distance/duration
 *   (`durationQualification: 'unresolved'`, `estimatedHours: undefined`).
 * - Never claims `reachable: 'false'` when unknown/omitted/unsupported alternatives remain.
 * - Preserves `closure:star` / `closure:backroom` / `ruleRefs` / `trajectoryRef` unsupported guards.
 */
export function computeCalibratedTravelRoute(
  workspaceInput: AtlasWorkspace,
  request: CalibratedRouteRequest,
): CalibratedRouteResult {
  const workspace = request.ensureLegacyFiniteRoute
    ? ensureFiniteRouteCapability(workspaceInput)
    : workspaceInput;
  const profile = resolveTravelSpeedProfile(request.speedProfile);
  const blockedSet = new Set(request.blockedConnectionIds ?? []);
  const graphComplete = request.graphComplete ?? true;

  const base: CalibratedRouteResult = {
    status: 'unknown',
    reachable: 'unknown',
    durationQualification: 'unresolved',
    revision: workspace.revision,
    profileId: profile.profileId,
    profileLabel: profile.label,
    objectIds: [],
    connectionIds: [],
    hops: 0,
    unresolvedConnectionIds: [],
    optimal: false,
    completeness: 'complete',
    settled: 0,
    diagnostics: [],
    summaryText: '',
  };

  const fail = (
    status: EvaluationStatus,
    durationQualification: DurationQualification,
    code: string,
    message: string,
  ): CalibratedRouteResult => ({
    ...base,
    status,
    durationQualification,
    completeness: status === 'incomplete' ? 'incomplete' : 'complete',
    diagnostics: [{ code, message }],
    summaryText: message,
  });

  const maxNodes = request.maxNodes ?? 10_000;
  const maxEdges = request.maxEdges ?? 30_000;
  const maxSettled = request.maxSettled ?? 10_000;
  if (
    ![maxNodes, maxEdges, maxSettled].every((v) => Number.isInteger(v) && v >= 1 && v <= 100_000)
  ) {
    return fail(
      'conflict',
      'unsupported',
      'invalid-budget',
      'Route budgets must be positive bounded integers.',
    );
  }
  if (request.cancelled?.()) {
    return fail('incomplete', 'unresolved', 'cancelled', 'Route search was cancelled.');
  }

  const scopeIds = request.objectIds ? new Set(request.objectIds) : undefined;
  const eligible = (adoption: string) =>
    adoption === 'adopted' || (Boolean(request.includeCandidates) && adoption === 'candidate');
  const nodes = Object.values(workspace.objects).filter(
    (o) => eligible(o.adoption) && (!scopeIds || scopeIds.has(o.objectId)),
  );
  if (nodes.length > maxNodes) {
    return fail(
      'incomplete',
      'unresolved',
      'node-budget',
      'Node scope exceeds the admitted budget.',
    );
  }
  const nodeIds = new Set(nodes.map((o) => o.objectId));
  if (!nodeIds.has(request.fromObjectId) || !nodeIds.has(request.toObjectId)) {
    return fail(
      'unknown',
      'unresolved',
      'missing-endpoint',
      'Route endpoints are absent from the selected adopted scope.',
    );
  }

  const refTruth = (refs: AuthorityRef[]): TruthValue =>
    combineTruth(
      refs.map((ref) =>
        isArchiveUnboundRef(ref) ? 'unknown' : (request.qualify?.(ref) ?? 'unknown'),
      ),
    );

  const unsupportedNodes = new Set(
    nodes
      .filter((o) => {
        const domain = ownValue(workspace.domains, o.domainId);
        const frame = o.frameId ? ownValue(workspace.frames, o.frameId) : undefined;
        return (
          !domain ||
          !domain.capabilities.compute.some((c) => c === 'route' || c === 'finite-route') ||
          domain.ruleRefs.length > 0 ||
          reservedRoutingRule(domain.extensions) ||
          reservedRoutingRule(o.extensions) ||
          reservedRoutingRule(frame?.extensions) ||
          Boolean(frame?.trajectoryRef)
        );
      })
      .map((o) => o.objectId),
  );
  if (unsupportedNodes.has(request.fromObjectId) || unsupportedNodes.has(request.toObjectId)) {
    return fail(
      'unsupported',
      'unsupported',
      'unsupported-domain-rule',
      'Endpoint domain capabilities or reserved spatial rules do not support static finite routing.',
    );
  }

  const fingerprints = new Map<string, string>();
  const nodeTruth = new Map<string, TruthValue>(
    nodes.map((o) => [
      o.objectId,
      terrainDerivationDiagnostics(workspace, o, fingerprints).length > 0
        ? 'unknown'
        : refTruth([
            ...o.sourceRefs,
            ...(o.validityRef ? [o.validityRef] : []),
            ...(o.frameId && ownValue(workspace.frames, o.frameId)?.timeRef
              ? [ownValue(workspace.frames, o.frameId)!.timeRef!]
              : []),
            ...(o.placement?.timeRef ? [o.placement.timeRef] : []),
          ]),
    ]),
  );
  if (
    nodeTruth.get(request.fromObjectId) !== 'true' ||
    nodeTruth.get(request.toObjectId) !== 'true'
  ) {
    return fail(
      'unknown',
      'unresolved',
      'endpoint-qualification',
      'Route endpoint is not qualified for the requested scope.',
    );
  }

  // Trivial same-endpoint route
  if (request.fromObjectId === request.toObjectId) {
    return {
      ...base,
      status: 'satisfied',
      reachable: 'true',
      durationQualification: 'resolved',
      objectIds: [request.fromObjectId],
      connectionIds: [],
      hops: 0,
      estimatedHours: 0,
      totalDistanceMeters: 0,
      optimal: true,
      summaryText: '同地无需移动（0 跳）',
    };
  }

  const connections = Object.values(workspace.connections)
    .filter((c) => eligible(c.adoption) && nodeIds.has(c.from.objectId))
    .sort((a, b) =>
      a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0,
    );
  if (connections.length > maxEdges) {
    return fail(
      'incomplete',
      'unresolved',
      'edge-budget',
      'Connection scope exceeds the admitted budget.',
    );
  }

  const resolvedDurationAdj = new Map<string, WeightedArc[]>();
  const knownTraversableHopsAdj = new Map<string, WeightedArc[]>();
  const possibleAdj = new Map<string, string[]>();
  const estimatesByConnId = new Map<string, ConnectionTravelEstimate>();
  const uncertainNodes = new Set<string>();
  const unsupportedSet = new Set<string>();
  let omitted = !graphComplete || Boolean(scopeIds);

  const pushArc = (
    map: Map<string, WeightedArc[]>,
    from: string,
    to: string,
    edgeId: string,
    w: number,
  ) => {
    const list = map.get(from) ?? [];
    list.push({ to, edgeId, weight: w });
    map.set(from, list);
  };
  const pushPossible = (from: string, to: string) => {
    const list = possibleAdj.get(from) ?? [];
    list.push(to);
    possibleAdj.set(from, list);
  };

  for (const conn of connections) {
    if (request.cancelled?.()) {
      return fail('incomplete', 'unresolved', 'cancelled', 'Route preprocessing was cancelled.');
    }
    const est = estimateConnectionTravel(conn, profile, {
      context: request.context,
      blockedConnectionIds: blockedSet,
    });
    estimatesByConnId.set(conn.connectionId, est);

    const qualification = refTruth([
      ...conn.sourceRefs,
      ...(conn.validityRef ? [conn.validityRef] : []),
    ]);
    const unsupportedRule =
      unsupportedNodes.has(conn.from.objectId) ||
      (conn.destination.kind === 'object' && unsupportedNodes.has(conn.destination.objectId)) ||
      reservedRoutingRule(conn.extensions);
    const staleDerivative = terrainDerivationDiagnostics(workspace, conn, fingerprints).length > 0;
    const truth = combineTruth([
      est.passable,
      qualification,
      nodeTruth.get(conn.from.objectId) ?? 'unknown',
      unsupportedRule || staleDerivative ? 'unknown' : 'true',
    ]);
    if (truth === 'false') continue;

    if (conn.destination.kind !== 'object') {
      uncertainNodes.add(conn.from.objectId);
      if (
        conn.destination.kind === 'rule' ||
        unsupportedRule ||
        est.durationQualification === 'unsupported'
      ) {
        unsupportedSet.add(conn.from.objectId);
      }
      continue;
    }

    const to = conn.destination.objectId;
    if (!nodeIds.has(to)) {
      uncertainNodes.add(conn.from.objectId);
      omitted = true;
      continue;
    }
    const destTruth = nodeTruth.get(to) ?? 'unknown';
    if (destTruth === 'false') continue;

    pushPossible(conn.from.objectId, to);
    if (conn.direction === 'bidirectional') pushPossible(to, conn.from.objectId);

    if (truth === 'true' && destTruth === 'true') {
      pushArc(knownTraversableHopsAdj, conn.from.objectId, to, conn.connectionId, 1);
      if (conn.direction === 'bidirectional') {
        pushArc(knownTraversableHopsAdj, to, conn.from.objectId, conn.connectionId, 1);
      }
      if (est.durationQualification === 'resolved' && est.hours !== undefined) {
        pushArc(resolvedDurationAdj, conn.from.objectId, to, conn.connectionId, est.hours);
        if (conn.direction === 'bidirectional') {
          pushArc(resolvedDurationAdj, to, conn.from.objectId, conn.connectionId, est.hours);
        }
      } else {
        uncertainNodes.add(conn.from.objectId);
        if (conn.direction === 'bidirectional') uncertainNodes.add(to);
        if (est.durationQualification === 'unsupported') {
          unsupportedSet.add(conn.from.objectId);
          if (conn.direction === 'bidirectional') unsupportedSet.add(to);
        }
      }
    } else {
      uncertainNodes.add(conn.from.objectId);
      if (conn.direction === 'bidirectional') uncertainNodes.add(to);
      if (unsupportedRule || est.durationQualification === 'unsupported') {
        unsupportedSet.add(conn.from.objectId);
        if (conn.direction === 'bidirectional') unsupportedSet.add(to);
      }
    }
  }

  // BFS on optimistic reachable set so uncertainty outside reachable component does not pollute optimality
  const possibleSeen = new Set<string>([request.fromObjectId]);
  const queue = [request.fromObjectId];
  for (let i = 0; i < queue.length; i += 1) {
    if (request.cancelled?.()) {
      return fail(
        'incomplete',
        'unresolved',
        'cancelled',
        'Route coverage traversal was cancelled.',
      );
    }
    for (const next of possibleAdj.get(queue[i]!) ?? []) {
      if (!possibleSeen.has(next)) {
        possibleSeen.add(next);
        queue.push(next);
      }
    }
  }
  const hasUnknown = [...uncertainNodes].some((id) => possibleSeen.has(id));
  const hasUnsupported = [...unsupportedSet].some((id) => possibleSeen.has(id));

  // First try exact duration-resolved Dijkstra
  let durationRes: ReturnType<typeof finiteDijkstra>;
  try {
    durationRes = finiteDijkstra(
      request.fromObjectId,
      request.toObjectId,
      resolvedDurationAdj,
      maxSettled,
      request.cancelled,
    );
  } catch (err) {
    if (err instanceof RangeError) {
      return fail(
        'unsupported',
        'unsupported',
        'invalid-weight-sum',
        'Travel duration weights overflowed finite range.',
      );
    }
    throw err;
  }
  if (durationRes.incomplete) {
    return {
      ...fail(
        'incomplete',
        'unresolved',
        durationRes.cancelled ? 'cancelled' : 'search-budget',
        'Route search ended before its bounded result was proven.',
      ),
      settled: durationRes.settled,
    };
  }

  if (durationRes.path) {
    let totalDistanceMeters = 0;
    let allDistancesKnown = true;
    for (const edgeId of durationRes.path.edges) {
      const est = estimatesByConnId.get(edgeId);
      if (est?.distanceMeters !== undefined) totalDistanceMeters += est.distanceMeters;
      else allDistancesKnown = false;
    }
    const optimal = !hasUnknown && !omitted;
    const hops = durationRes.path.edges.length;
    const hours = durationRes.path.total;
    return {
      ...base,
      status: omitted ? 'incomplete' : hasUnknown ? 'unknown' : 'satisfied',
      reachable: 'true',
      durationQualification: 'resolved',
      objectIds: durationRes.path.nodes,
      connectionIds: durationRes.path.edges,
      hops,
      estimatedHours: hours,
      ...(allDistancesKnown ? { totalDistanceMeters } : {}),
      unresolvedConnectionIds: [],
      optimal,
      completeness: omitted ? 'incomplete' : 'complete',
      settled: durationRes.settled,
      diagnostics: optimal
        ? []
        : [
            {
              code: 'partial-optimality',
              message:
                'Shortest calibrated duration found on fully specified edges; edges with unknown distance/conditions remain.',
            },
          ],
      summaryText: `${hops} 跳，${formatTravelDurationHours(hours)}（${profile.label}）`,
    };
  }

  // Fallback to known-traversable hops Dijkstra (honest: reachable via hops, durationQualification = 'unresolved')
  const hopsRes = finiteDijkstra(
    request.fromObjectId,
    request.toObjectId,
    knownTraversableHopsAdj,
    maxSettled,
    request.cancelled,
  );
  if (hopsRes.incomplete) {
    return {
      ...fail(
        'incomplete',
        'unresolved',
        hopsRes.cancelled ? 'cancelled' : 'search-budget',
        'Hop route search exceeded budget.',
      ),
      settled: durationRes.settled + hopsRes.settled,
    };
  }

  if (hopsRes.path) {
    const unresolvedConnectionIds = hopsRes.path.edges.filter((edgeId) => {
      const est = estimatesByConnId.get(edgeId);
      return !est || est.durationQualification !== 'resolved';
    });
    const hops = hopsRes.path.edges.length;
    return {
      ...base,
      status: omitted ? 'incomplete' : 'unknown',
      reachable: 'true',
      durationQualification: 'unresolved',
      objectIds: hopsRes.path.nodes,
      connectionIds: hopsRes.path.edges,
      hops,
      unresolvedConnectionIds,
      optimal: false,
      completeness: omitted ? 'incomplete' : 'complete',
      settled: durationRes.settled + hopsRes.settled,
      diagnostics: [
        {
          code: 'unresolved-travel-distance',
          message:
            'Reachable path exists, but one or more edges lack distance or duration; travel time is not fabricated.',
          ids: unresolvedConnectionIds,
        },
      ],
      summaryText: `${hops} 跳（含 ${unresolvedConnectionIds.length} 段未标距离/耗时，不估算里程）`,
    };
  }

  if (omitted) {
    return {
      ...fail(
        'incomplete',
        'unresolved',
        'incomplete-graph',
        'No known path was found in an incomplete scope; this is not proof of unreachable.',
      ),
      settled: durationRes.settled + hopsRes.settled,
    };
  }
  if (hasUnknown) {
    return {
      ...fail(
        hasUnsupported ? 'unsupported' : 'unknown',
        hasUnsupported ? 'unsupported' : 'unresolved',
        hasUnsupported ? 'unsupported-rule' : 'unknown-edge',
        'Unknown conditions, endpoints, or weights prevent proving unreachability.',
      ),
      settled: durationRes.settled + hopsRes.settled,
    };
  }
  return {
    ...base,
    status: 'satisfied',
    reachable: 'false',
    durationQualification: 'resolved',
    optimal: true,
    settled: durationRes.settled + hopsRes.settled,
    summaryText: '无可达通路（可能已封锁或断联）',
  };
}

// ── Adjacent SceneNode Anti-Teleport Comparison + Literary Freedom Exemptions ──

export type SpatialTransitionModeLike =
  | 'continuous'
  | 'montage_skip'
  | 'hard_cut'
  | 'flashback'
  | 'freeform_override';

export interface SpatialTransitionLike {
  mode?: SpatialTransitionModeLike;
  travelModeHint?: string;
  freeformOverride?: { reason?: string; enabled?: boolean };
}

export interface SceneTravelNodeLike {
  id: string;
  title?: string;
  storyTime: number;
  storyTimeLabel?: string;
  spatialTransition?: SpatialTransitionLike;
}

export interface SceneArtOverrideLike {
  check: string;
  scope?: string;
  reason?: string;
}

export interface AdjacentSceneTravelCheckInput {
  workspace: AtlasWorkspace;
  fromScene: SceneTravelNodeLike;
  toScene: SceneTravelNodeLike;
  fromObjectId: string;
  toObjectId: string;
  speedProfile?: TravelSpeedProfile | TravelSpeedPresetId | string;
  /** Optional explicit elapsed story time budget between the two scenes in hours. */
  availableHours?: number;
  /** Tolerance multiplier before flagging continuous travel warning (default 1.25). */
  toleranceRatio?: number;
  /** SceneGraph `art_overrides` checked for `'spatial-teleport'` / `'spatial-travel'` / `'*'`. */
  artOverrides?: readonly SceneArtOverrideLike[];
  /** Episode/Unit/Phase level `freeform_override` flag. */
  episodeFreeformOverride?: boolean;
  /** Optional explanation when `episodeFreeformOverride` is true. */
  episodeOverrideReason?: string;
  /** Forwarded to `computeCalibratedTravelRoute`. */
  context?: ConditionContext;
  qualify?: (ref: AuthorityRef) => TruthValue;
  blockedConnectionIds?: readonly string[];
  ensureLegacyFiniteRoute?: boolean;
}

export interface AdjacentSceneTravelCheckResult {
  fromSceneId: string;
  toSceneId: string;
  fromObjectId: string;
  toObjectId: string;
  fromTitle: string;
  toTitle: string;
  severity: 'ok' | 'info' | 'warning';
  alertLevel: 'ok' | 'info_override' | 'warning_teleport';
  exempted: boolean;
  exemptionReason?: string;
  availableHours?: number;
  route: CalibratedRouteResult;
  routeSummary: string;
  note?: string;
}

const EXEMPT_TRANSITION_MODES = new Set<SpatialTransitionModeLike>([
  'montage_skip',
  'hard_cut',
  'flashback',
  'freeform_override',
]);

const EXEMPT_MODE_LABELS: Readonly<
  Record<Exclude<SpatialTransitionModeLike, 'continuous'>, string>
> = {
  montage_skip: '省略赶路留白跳切',
  hard_cut: '瞬间硬切转场',
  flashback: '闪回/倒叙时间线',
  freeform_override: '刻意破格豁免',
};

const SHICHEN_HOUR: Readonly<Record<string, number>> = {
  子: 0,
  丑: 2,
  寅: 4,
  卯: 6,
  辰: 8,
  巳: 10,
  午: 12,
  未: 14,
  申: 16,
  酉: 18,
  戌: 20,
  亥: 22,
};

const DAY_PERIOD_HOUR: Readonly<Record<string, number>> = {
  凌晨: 3,
  黎明: 5,
  清晨: 6,
  早: 7,
  上午: 9,
  正午: 12,
  午后: 14,
  下午: 15,
  傍晚: 18,
  黄昏: 18,
  入夜: 20,
  深夜: 23,
  午夜: 24,
  dawn: 6,
  morning: 9,
  noon: 12,
  afternoon: 15,
  dusk: 18,
  evening: 20,
  night: 22,
  midnight: 24,
};

function parseSimpleStoryTimeLabelHours(label: string | undefined): number | undefined {
  if (!label || !label.trim()) return undefined;
  const text = label.trim();

  // Extract day ordinal: "第3日" / "第3天" / "Day 3"
  let dayOffset: number | undefined;
  const cnDay = text.match(/第\s*(\d+)\s*[日天]/);
  const enDay = text.match(/\bday\s*(\d+)\b/i);
  if (cnDay) dayOffset = Number(cnDay[1]);
  else if (enDay) dayOffset = Number(enDay[1]);
  if (dayOffset === undefined || !Number.isFinite(dayOffset)) return undefined;

  let hourOfDay = 12;
  const hhmm = text.match(/\b(\d{1,2}):(\d{2})\b/);
  if (hhmm) {
    hourOfDay = Number(hhmm[1]) + Number(hhmm[2]) / 60;
  } else {
    const shichen = text.match(/([子丑寅卯辰巳午未申酉戌亥])时/);
    if (shichen && Object.hasOwn(SHICHEN_HOUR, shichen[1]!)) {
      hourOfDay = SHICHEN_HOUR[shichen[1]!]!;
    } else {
      for (const [token, hr] of Object.entries(DAY_PERIOD_HOUR)) {
        if (text.toLowerCase().includes(token)) {
          hourOfDay = hr;
          break;
        }
      }
    }
  }
  return dayOffset * 24 + hourOfDay;
}

function findSpatialArtOverride(
  artOverrides: readonly SceneArtOverrideLike[] | undefined,
  fromSceneId: string,
  toSceneId: string,
): SceneArtOverrideLike | undefined {
  if (!Array.isArray(artOverrides) || artOverrides.length === 0) return undefined;
  const pairScope = `${fromSceneId}->${toSceneId}`;
  return artOverrides.find((ov) => {
    const checkMatch =
      ov.check === 'spatial-teleport' || ov.check === 'spatial-travel' || ov.check === '*';
    if (!checkMatch) return false;
    if (!ov.scope || !ov.scope.trim()) return true;
    const scope = ov.scope.trim();
    return scope === toSceneId || scope === fromSceneId || scope === pairScope;
  });
}

function detectSpatialExemption(input: AdjacentSceneTravelCheckInput): string | undefined {
  const transition = input.toScene.spatialTransition;
  if (transition?.mode && EXEMPT_TRANSITION_MODES.has(transition.mode)) {
    const modeLabel =
      EXEMPT_MODE_LABELS[transition.mode as Exclude<SpatialTransitionModeLike, 'continuous'>];
    const customReason = transition.freeformOverride?.reason?.trim();
    return customReason ? `${modeLabel}：${customReason}` : modeLabel;
  }
  if (transition?.freeformOverride && transition.freeformOverride.enabled !== false) {
    const reason = transition.freeformOverride.reason?.trim();
    return reason ? `刻意破格豁免：${reason}` : '刻意破格豁免';
  }
  if (input.episodeFreeformOverride) {
    const reason = input.episodeOverrideReason?.trim();
    return reason ? `章节/单元刻意破格豁免：${reason}` : '章节/单元刻意破格豁免';
  }
  const artOv = findSpatialArtOverride(input.artOverrides, input.fromScene.id, input.toScene.id);
  if (artOv) {
    const reason = artOv.reason?.trim();
    return reason ? `场景图刻意破格豁免：${reason}` : '场景图刻意破格豁免';
  }
  return undefined;
}

/**
 * Pure-code anti-teleport check between two adjacent `SceneNode`s.
 *
 * Literary Freedom Invariants:
 * 1. NEVER blocks writing (highest severity is `'warning'`).
 * 2. `freeform_override` / `montage_skip` / `hard_cut` / `flashback` / `sceneGraph.art_overrides`
 *    always downgrade to `severity: 'info'` (`alertLevel: 'info_override'`, `exempted: true`).
 * 3. Missing edge distances remain `'unresolved'` and never fabricate mileage.
 */
export function compareAdjacentSceneTravel(
  input: AdjacentSceneTravelCheckInput,
): AdjacentSceneTravelCheckResult {
  const effectiveProfile =
    input.speedProfile ??
    (input.toScene.spatialTransition?.travelModeHint
      ? resolveTravelSpeedProfile(input.toScene.spatialTransition.travelModeHint)
      : STANDARD_TRAVEL_SPEED_PROFILES.mortal_foot);

  const route = computeCalibratedTravelRoute(input.workspace, {
    fromObjectId: input.fromObjectId,
    toObjectId: input.toObjectId,
    speedProfile: effectiveProfile,
    context: input.context,
    qualify: input.qualify,
    blockedConnectionIds: input.blockedConnectionIds,
    ensureLegacyFiniteRoute: input.ensureLegacyFiniteRoute ?? true,
  });

  const fromTitle =
    ownValue(input.workspace.objects, input.fromObjectId)?.title ?? input.fromObjectId;
  const toTitle = ownValue(input.workspace.objects, input.toObjectId)?.title ?? input.toObjectId;

  let availableHours = input.availableHours;
  if (availableHours === undefined) {
    const fromHr = parseSimpleStoryTimeLabelHours(input.fromScene.storyTimeLabel);
    const toHr = parseSimpleStoryTimeLabelHours(input.toScene.storyTimeLabel);
    if (fromHr !== undefined && toHr !== undefined && toHr >= fromHr) {
      availableHours = toHr - fromHr;
    }
  }

  const exemptionReason = detectSpatialExemption(input);
  if (exemptionReason) {
    return {
      fromSceneId: input.fromScene.id,
      toSceneId: input.toScene.id,
      fromObjectId: input.fromObjectId,
      toObjectId: input.toObjectId,
      fromTitle,
      toTitle,
      severity: 'info',
      alertLevel: 'info_override',
      exempted: true,
      exemptionReason,
      ...(availableHours !== undefined ? { availableHours } : {}),
      route,
      routeSummary: route.summaryText,
      note: `作者刻意快切/留白（${exemptionReason}），无需机械补赶路细节`,
    };
  }

  if (input.fromObjectId === input.toObjectId) {
    return {
      fromSceneId: input.fromScene.id,
      toSceneId: input.toScene.id,
      fromObjectId: input.fromObjectId,
      toObjectId: input.toObjectId,
      fromTitle,
      toTitle,
      severity: 'ok',
      alertLevel: 'ok',
      exempted: false,
      ...(availableHours !== undefined ? { availableHours } : {}),
      route,
      routeSummary: route.summaryText,
    };
  }

  if (route.reachable === 'false') {
    return {
      fromSceneId: input.fromScene.id,
      toSceneId: input.toScene.id,
      fromObjectId: input.fromObjectId,
      toObjectId: input.toObjectId,
      fromTitle,
      toTitle,
      severity: 'warning',
      alertLevel: 'warning_teleport',
      exempted: false,
      ...(availableHours !== undefined ? { availableHours } : {}),
      route,
      routeSummary: route.summaryText,
      note: `「${fromTitle}」→「${toTitle}」当前无可用通路（可能已封锁/毁损），需交代绕行、破封或标记刻意破格`,
    };
  }

  const tolerance = input.toleranceRatio ?? 1.25;
  const sameOrReversedTick = input.toScene.storyTime <= input.fromScene.storyTime;

  if (route.durationQualification === 'resolved' && route.estimatedHours !== undefined) {
    if (availableHours !== undefined && route.estimatedHours > availableHours * tolerance) {
      return {
        fromSceneId: input.fromScene.id,
        toSceneId: input.toScene.id,
        fromObjectId: input.fromObjectId,
        toObjectId: input.toObjectId,
        fromTitle,
        toTitle,
        severity: 'warning',
        alertLevel: 'warning_teleport',
        exempted: false,
        availableHours,
        route,
        routeSummary: route.summaryText,
        note: `连续转场预计需 ${formatTravelDurationHours(route.estimatedHours)}（${route.profileLabel}），超出可用时间窗 ${formatTravelDurationHours(availableHours)}；可补写赶路/更换载具/交代传送或标为省略赶路`,
      };
    }
    if (availableHours === undefined && sameOrReversedTick && route.estimatedHours > 0.5) {
      return {
        fromSceneId: input.fromScene.id,
        toSceneId: input.toScene.id,
        fromObjectId: input.fromObjectId,
        toObjectId: input.toObjectId,
        fromTitle,
        toTitle,
        severity: 'warning',
        alertLevel: 'warning_teleport',
        exempted: false,
        route,
        routeSummary: route.summaryText,
        note: `同时间刻（${input.fromScene.storyTime}→${input.toScene.storyTime}）跨地移动预计需 ${formatTravelDurationHours(route.estimatedHours)}（${route.profileLabel}），注意防瞬移穿帮`,
      };
    }
    if (availableHours === undefined && route.hops >= 2 && route.estimatedHours >= 6) {
      return {
        fromSceneId: input.fromScene.id,
        toSceneId: input.toScene.id,
        fromObjectId: input.fromObjectId,
        toObjectId: input.toObjectId,
        fromTitle,
        toTitle,
        severity: 'warning',
        alertLevel: 'warning_teleport',
        exempted: false,
        route,
        routeSummary: route.summaryText,
        note: `连续跨 ${route.hops} 跳长途转场预计需 ${formatTravelDurationHours(route.estimatedHours)}（${route.profileLabel}），建议交代途中耗时或标为省略赶路`,
      };
    }
    return {
      fromSceneId: input.fromScene.id,
      toSceneId: input.toScene.id,
      fromObjectId: input.fromObjectId,
      toObjectId: input.toObjectId,
      fromTitle,
      toTitle,
      severity: 'ok',
      alertLevel: 'ok',
      exempted: false,
      ...(availableHours !== undefined ? { availableHours } : {}),
      route,
      routeSummary: route.summaryText,
    };
  }

  // Unresolved duration -> strictly honest (never fabricate hours)
  if (sameOrReversedTick && route.hops >= 3) {
    return {
      fromSceneId: input.fromScene.id,
      toSceneId: input.toScene.id,
      fromObjectId: input.fromObjectId,
      toObjectId: input.toObjectId,
      fromTitle,
      toTitle,
      severity: 'warning',
      alertLevel: 'warning_teleport',
      exempted: false,
      ...(availableHours !== undefined ? { availableHours } : {}),
      route,
      routeSummary: route.summaryText,
      note: `同时间刻跨 ${route.hops} 跳移动（路段未标距离，不估算里程），请确认是否需交代过渡或标为瞬间切镜/省略赶路`,
    };
  }

  return {
    fromSceneId: input.fromScene.id,
    toSceneId: input.toScene.id,
    fromObjectId: input.fromObjectId,
    toObjectId: input.toObjectId,
    fromTitle,
    toTitle,
    severity: 'ok',
    alertLevel: 'ok',
    exempted: false,
    ...(availableHours !== undefined ? { availableHours } : {}),
    route,
    routeSummary: route.summaryText,
    ...(route.durationQualification === 'unresolved'
      ? { note: '部分路段未标距离/耗时，仅展示跳数，不强行编造里程' }
      : {}),
  };
}
