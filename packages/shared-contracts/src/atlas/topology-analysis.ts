import { evaluateCondition, type ConditionContext } from './route';
import {
  computeCalibratedTravelRoute,
  ensureFiniteRouteCapability,
  formatTravelDurationHours,
  quantityToHours,
  quantityToMeters,
  readSpatialFogExtension,
  resolveTravelSpeedProfile,
  type CalibratedRouteResult,
  type DurationQualification,
  type TravelSpeedPresetId,
  type TravelSpeedProfile,
} from './travel-calibration';
import type {
  AtlasWorkspace,
  AuthorityRef,
  Connection,
  Diagnostic,
  JsonValue,
  NamespacedExtension,
  SpatialObject,
  TruthValue,
} from './types';
import { isArchiveUnboundRef, isRecord, ownValue } from './validation';

// ── Shared Visibility / Fog / Temporal / POV Topology Scope ──

const HIDDEN_TEXT_RE =
  /\[作者底牌\]|\[隐藏真相\]|\[全局黑幕\]|author_hidden_truth|visibility:\s*author/i;

export interface TopologyVisibilityScope {
  /** Current POV character ID (cardId / subjectId). */
  viewpointCharacterId?: string;
  /** Additional aliases/IDs belonging to the same POV character. */
  viewpointAliases?: readonly string[];
  /**
   * Visibility discipline:
   * - `'reader'`: public + rumored; `secret_author_only` only if unlocked at horizon H.
   * - `'character'`: public + rumored; `secret_author_only` only if discovered by POV character OR unlocked at horizon H.
   * - `'author_omniscient'`: sees all fog layers (explicit author-only debugging; NEVER default).
   *
   * Defaults to `'character'` when `viewpointCharacterId` is provided, else `'reader'` (fail-closed).
   */
  viewpointMode?: 'character' | 'reader' | 'author_omniscient';
  /** Current reading horizon episode ID (H-axis). */
  horizonEpisodeId?: string;
  /** Host-supplied predicate checking whether an episode ID is unlocked at the current horizon H. */
  isEpisodeUnlocked?: (episodeId: string) => boolean;
  /** Optional episode ordinal parser when comparing `readerUnlockedAtEpisodeId` against `horizonEpisodeId`. */
  episodeOrderResolver?: (episodeId: string) => number | undefined;
  /** Optional story-time ceiling (T-axis). Entities explicitly introduced after this ceiling are excluded. */
  storyTimeCeiling?: number;
  /** Optional host authority qualification callback for `sourceRefs` / `validityRef` / `eventRef` / `timeRef`. */
  qualify?: (ref: AuthorityRef) => TruthValue;
  /** Static condition facts / authority resolver for connection `condition` checks. */
  conditionContext?: ConditionContext;
  /** Connection IDs temporarily sealed/blocked for what-if simulation (e.g., blown bridge, sealed pass). */
  blockedConnectionIds?: readonly string[];
  /** Optional subset of object IDs to scope analysis to. */
  objectIds?: readonly string[];
  /** Optional spatial domain ID filter. */
  domainId?: string;
  /** Whether `'candidate'` adoption entities are included (default false -> `'adopted'` only). */
  includeCandidates?: boolean;
  /** Override teleport/portal traversal allowance in structural topology analysis. */
  allowTeleport?: boolean;
  /** Optional travel speed profile whose `allowTeleport` and `conditionFacts` govern edge passability. */
  speedProfile?: TravelSpeedProfile | TravelSpeedPresetId | string;
  /** Upgrade legacy `compute: []` ordinary domains via `ensureFiniteRouteCapability` (default true). */
  ensureLegacyFiniteRoute?: boolean;
}

export interface FilteredAtlasTopologyGraph {
  workspace: AtlasWorkspace;
  visibleObjectIds: string[];
  visibleConnectionIds: string[];
  hiddenSecretObjectCount: number;
  hiddenSecretConnectionCount: number;
  blockedConnectionCount: number;
  excludedByQualificationCount: number;
}

function parseEpisodeOrderDefault(episodeId: string): number | undefined {
  const clean = episodeId.trim();
  if (!clean) return undefined;
  const epMatch = /(?:ep|ch|chapter|episode)[-_]?0*(\d+)/i.exec(clean);
  if (epMatch?.[1]) return Number(epMatch[1]);
  const leading = /^0*(\d+)/.exec(clean);
  if (leading?.[1]) return Number(leading[1]);
  const cnMatch = /第\s*(\d+)\s*[章节回话]/.exec(clean);
  if (cnMatch?.[1]) return Number(cnMatch[1]);
  return undefined;
}

function combineTruth(values: readonly TruthValue[]): TruthValue {
  if (values.includes('false')) return 'false';
  if (values.includes('unknown')) return 'unknown';
  return 'true';
}

function collectPovTokens(scope?: TopologyVisibilityScope): Set<string> {
  const tokens = new Set<string>();
  if (scope?.viewpointCharacterId?.trim()) {
    tokens.add(scope.viewpointCharacterId.trim().toLowerCase());
  }
  for (const alias of scope?.viewpointAliases ?? []) {
    if (typeof alias === 'string' && alias.trim()) {
      tokens.add(alias.trim().toLowerCase());
    }
  }
  return tokens;
}

function isEpisodeUnlockedAtScope(
  episodeId: string | undefined,
  scope?: TopologyVisibilityScope,
): boolean {
  const clean = episodeId?.trim();
  if (!clean) return false;
  if (scope?.isEpisodeUnlocked) {
    return scope.isEpisodeUnlocked(clean);
  }
  const horizon = scope?.horizonEpisodeId?.trim();
  if (!horizon) return false;
  if (clean.toLowerCase() === horizon.toLowerCase()) return true;
  const resolveOrder = scope?.episodeOrderResolver ?? parseEpisodeOrderDefault;
  const unlockOrd = resolveOrder(clean);
  const horizonOrd = resolveOrder(horizon);
  return unlockOrd !== undefined && horizonOrd !== undefined && unlockOrd <= horizonOrd;
}

function readEntityStoryTime(entity: SpatialObject | Connection): number | undefined {
  if ('properties' in entity && isRecord(entity.properties)) {
    for (const key of ['introducedAtStoryTime', 'validFromStoryTime', 'storyTime'] as const) {
      const val = entity.properties[key];
      if (typeof val === 'number' && Number.isFinite(val)) return val;
    }
  }
  if (entity.validityRef && isRecord(entity.validityRef.payload)) {
    for (const key of ['fromStoryTime', 'storyTime', 'minStoryTime'] as const) {
      const val = entity.validityRef.payload[key];
      if (typeof val === 'number' && Number.isFinite(val)) return val;
    }
  }
  return undefined;
}

const STRUCTURAL_ROUTING_EXTENSION_NAMESPACES = new Set<string>([
  'closure:star',
  'closure:backroom',
  'closure:terrain-derived',
]);

const STRUCTURAL_OBJECT_PROPERTY_KEYS = new Set<string>([
  'generatorFamily',
  'generatorMapId',
  'terrainObjectId',
  'terrainFingerprint',
]);

function filterStructuralExtensions(
  extensions: readonly NamespacedExtension[] | undefined,
): NamespacedExtension[] | undefined {
  if (!extensions?.length) return undefined;
  const kept = extensions.filter((ext) =>
    STRUCTURAL_ROUTING_EXTENSION_NAMESPACES.has(ext.namespace),
  );
  return kept.length > 0 ? kept : undefined;
}

function filterStructuralProperties(
  properties: SpatialObject['properties'],
): SpatialObject['properties'] {
  if (!isRecord(properties)) return undefined;
  const kept: Record<string, JsonValue> = {};
  let hasAny = false;
  for (const [key, value] of Object.entries(properties)) {
    if (STRUCTURAL_OBJECT_PROPERTY_KEYS.has(key)) {
      kept[key] = value;
      hasAny = true;
    }
  }
  return hasAny ? kept : undefined;
}

function isFogEntityUnlocked(
  fog: NonNullable<ReturnType<typeof readSpatialFogExtension>>,
  scope: TopologyVisibilityScope | undefined,
  povTokens: ReadonlySet<string>,
  viewpointMode: 'character' | 'reader' | 'author_omniscient',
): boolean {
  if (viewpointMode === 'author_omniscient') return true;
  if (fog.defaultVisibility === 'public') return true;
  if (isEpisodeUnlockedAtScope(fog.readerUnlockedAtEpisodeId, scope)) return true;
  if (viewpointMode === 'character' && povTokens.size > 0 && fog.discoveredByCharacterIds?.length) {
    if (fog.discoveredByCharacterIds.some((id) => povTokens.has(id.trim().toLowerCase()))) {
      return true;
    }
  }
  return false;
}

function resolveEntityTopologyFogState(
  entity: SpatialObject | Connection,
  scope: TopologyVisibilityScope | undefined,
  povTokens: ReadonlySet<string>,
  viewpointMode: 'character' | 'reader' | 'author_omniscient',
): {
  hidden: boolean;
  masked: boolean;
  fog?: NonNullable<ReturnType<typeof readSpatialFogExtension>>;
} {
  if (viewpointMode === 'author_omniscient') {
    return { hidden: false, masked: false };
  }

  const fog = readSpatialFogExtension(entity.extensions);
  if (fog?.defaultVisibility === 'secret_author_only') {
    const unlocked = isFogEntityUnlocked(fog, scope, povTokens, viewpointMode);
    return { hidden: !unlocked, masked: false, fog };
  }

  if (fog?.defaultVisibility === 'rumored') {
    const unlocked = isFogEntityUnlocked(fog, scope, povTokens, viewpointMode);
    if (!unlocked) {
      if ('title' in entity && typeof entity.title === 'string') {
        const effectiveTitle = fog.surfaceFacadeTitle ?? entity.title;
        if (HIDDEN_TEXT_RE.test(effectiveTitle)) {
          return { hidden: true, masked: true, fog };
        }
      }
      return { hidden: false, masked: true, fog };
    }
    return { hidden: false, masked: false, fog };
  }

  // Defensive fallback for legacy secret markers on properties or title
  if ('properties' in entity && isRecord(entity.properties)) {
    const vis = entity.properties.visibility;
    if (vis === 'author_only' || vis === 'hidden' || entity.properties.secret === true) {
      return { hidden: true, masked: false };
    }
    if (HIDDEN_TEXT_RE.test(JSON.stringify(entity.properties))) {
      return { hidden: true, masked: false };
    }
  }
  if ('title' in entity && typeof entity.title === 'string' && HIDDEN_TEXT_RE.test(entity.title)) {
    return { hidden: true, masked: false };
  }
  return { hidden: false, masked: false };
}

function sanitizeMaskedObjectForTopology(
  obj: SpatialObject,
  fog: NonNullable<ReturnType<typeof readSpatialFogExtension>>,
): SpatialObject {
  const { properties: rawProperties, extensions: rawExtensions, ...rest } = obj;
  const safeProperties = filterStructuralProperties(rawProperties);
  const safeExtensions = filterStructuralExtensions(rawExtensions);
  return {
    ...rest,
    title: fog.surfaceFacadeTitle ?? obj.title,
    ...(safeProperties ? { properties: safeProperties } : {}),
    ...(safeExtensions ? { extensions: safeExtensions } : {}),
  };
}

function sanitizeMaskedConnectionForTopology(conn: Connection): Connection {
  const { extensions: rawExtensions, ...rest } = conn;
  const safeExtensions = filterStructuralExtensions(rawExtensions);
  return {
    ...rest,
    ...(safeExtensions ? { extensions: safeExtensions } : {}),
  };
}

/**
 * Projects an `AtlasWorkspace` down to the entities and active connections visible
 * under the requested POV / Horizon (H) / Story-Time (T) / Condition / Blocked-Edge scope.
 *
 * Security invariant: hidden `secret_author_only` nodes & passages are stripped from the
 * projected workspace BEFORE graph algorithms execute so they can never leak through
 * articulation points, bridge counts, or pursuit shortest paths.
 */
export function filterAtlasWorkspaceForTopology(
  workspaceInput: AtlasWorkspace,
  scope?: TopologyVisibilityScope,
): FilteredAtlasTopologyGraph {
  const workspace =
    scope?.ensureLegacyFiniteRoute === false
      ? workspaceInput
      : ensureFiniteRouteCapability(workspaceInput);

  const povTokens = collectPovTokens(scope);
  const viewpointMode: 'character' | 'reader' | 'author_omniscient' =
    scope?.viewpointMode ?? (povTokens.size > 0 ? 'character' : 'reader');

  const eligibleAdoption = (adoption: string): boolean =>
    adoption === 'adopted' || (Boolean(scope?.includeCandidates) && adoption === 'candidate');

  const scopeObjectSet = scope?.objectIds ? new Set(scope.objectIds) : undefined;
  const blockedSet = new Set(scope?.blockedConnectionIds ?? []);
  const profile =
    scope?.speedProfile !== undefined ? resolveTravelSpeedProfile(scope.speedProfile) : undefined;
  const effectiveAllowTeleport =
    scope?.allowTeleport !== undefined
      ? scope.allowTeleport
      : profile !== undefined
        ? profile.allowTeleport !== false
        : true;

  const mergedConditionContext: ConditionContext = {
    ...(scope?.conditionContext ?? {}),
    facts: {
      ...(profile?.conditionFacts ?? {}),
      ...(scope?.conditionContext?.facts ?? {}),
    },
  };

  const qualifyRefs = (refs: readonly AuthorityRef[]): TruthValue => {
    if (refs.length === 0) return 'true';
    if (!scope?.qualify) return 'true';
    return combineTruth(
      refs.map((ref) => (isArchiveUnboundRef(ref) ? 'unknown' : scope.qualify!(ref))),
    );
  };

  let hiddenSecretObjectCount = 0;
  let hiddenSecretConnectionCount = 0;
  let blockedConnectionCount = 0;
  let excludedByQualificationCount = 0;

  const visibleObjects: Record<string, SpatialObject> = {};
  const visibleObjectIds: string[] = [];

  for (const obj of Object.values(workspace.objects).sort((a, b) =>
    a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0,
  )) {
    if (!eligibleAdoption(obj.adoption)) continue;
    if (scope?.domainId && obj.domainId !== scope.domainId) continue;
    if (scopeObjectSet && !scopeObjectSet.has(obj.objectId)) continue;

    const fogState = resolveEntityTopologyFogState(obj, scope, povTokens, viewpointMode);
    if (fogState.hidden) {
      hiddenSecretObjectCount += 1;
      continue;
    }

    if (scope?.storyTimeCeiling !== undefined) {
      const st = readEntityStoryTime(obj);
      if (st !== undefined && st > scope.storyTimeCeiling) {
        excludedByQualificationCount += 1;
        continue;
      }
    }

    const frame = obj.frameId ? ownValue(workspace.frames, obj.frameId) : undefined;
    const objRefs: AuthorityRef[] = [
      ...obj.sourceRefs,
      ...(obj.validityRef ? [obj.validityRef] : []),
      ...(obj.eventRef ? [obj.eventRef] : []),
      ...(frame?.timeRef ? [frame.timeRef] : []),
      ...(obj.placement?.timeRef ? [obj.placement.timeRef] : []),
    ];
    if (qualifyRefs(objRefs) !== 'true') {
      excludedByQualificationCount += 1;
      continue;
    }

    visibleObjects[obj.objectId] =
      fogState.masked && fogState.fog ? sanitizeMaskedObjectForTopology(obj, fogState.fog) : obj;
    visibleObjectIds.push(obj.objectId);
  }

  const visibleObjectIdSet = new Set(visibleObjectIds);
  const visibleConnections: Record<string, Connection> = {};
  const visibleConnectionIds: string[] = [];

  for (const conn of Object.values(workspace.connections).sort((a, b) =>
    a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0,
  )) {
    if (!eligibleAdoption(conn.adoption)) continue;

    const fogState = resolveEntityTopologyFogState(conn, scope, povTokens, viewpointMode);
    if (fogState.hidden) {
      hiddenSecretConnectionCount += 1;
      continue;
    }

    if (!visibleObjectIdSet.has(conn.from.objectId)) continue;
    if (conn.destination.kind === 'object' && !visibleObjectIdSet.has(conn.destination.objectId)) {
      continue;
    }

    if (scope?.storyTimeCeiling !== undefined) {
      const st = readEntityStoryTime(conn);
      if (st !== undefined && st > scope.storyTimeCeiling) {
        excludedByQualificationCount += 1;
        continue;
      }
    }

    const connRefs: AuthorityRef[] = [
      ...conn.sourceRefs,
      ...(conn.validityRef ? [conn.validityRef] : []),
    ];
    if (qualifyRefs(connRefs) !== 'true') {
      excludedByQualificationCount += 1;
      continue;
    }

    if (blockedSet.has(conn.connectionId)) {
      blockedConnectionCount += 1;
      continue;
    }

    if (
      (conn.passageKind === 'teleport' || conn.passageKind === 'portal') &&
      !effectiveAllowTeleport
    ) {
      blockedConnectionCount += 1;
      continue;
    }

    const condEval = evaluateCondition(conn.condition, mergedConditionContext);
    if (condEval.value === 'false') {
      blockedConnectionCount += 1;
      continue;
    }

    visibleConnections[conn.connectionId] = fogState.masked
      ? sanitizeMaskedConnectionForTopology(conn)
      : conn;
    visibleConnectionIds.push(conn.connectionId);
  }

  return {
    workspace: {
      ...workspace,
      objects: visibleObjects,
      connections: visibleConnections,
    },
    visibleObjectIds,
    visibleConnectionIds,
    hiddenSecretObjectCount,
    hiddenSecretConnectionCount,
    blockedConnectionCount,
    excludedByQualificationCount,
  };
}

// ── 1. Tarjan Articulation Points (割点) & Bridges (桥边) Analysis ──

export interface ArticulationSubcomponent {
  size: number;
  objectIds: string[];
  sampleTitles: string[];
}

export interface TopologyArticulationPoint {
  objectId: string;
  title: string;
  kind: SpatialObject['kind'];
  domainId: string;
  /** Number of visible incident connections on this node. */
  degree: number;
  componentIndex: number;
  /** Number of disconnected sub-components formed when this node is severed (>= 2). */
  splitComponentCount: number;
  severedSubcomponents: ArticulationSubcomponent[];
  tacticalSummary: string;
}

export interface TopologyBridgeEdge {
  connectionId: string;
  fromObjectId: string;
  fromTitle: string;
  toObjectId: string;
  toTitle: string;
  passageKind: Connection['passageKind'];
  direction: Connection['direction'];
  distanceLabel: string;
  componentIndex: number;
  sideASize: number;
  sideBSize: number;
  sideAObjectIds: string[];
  sideBObjectIds: string[];
  tacticalSummary: string;
}

export interface TopologyChokepointOptions extends TopologyVisibilityScope {
  maxNodes?: number;
  maxEdges?: number;
  maxSampleTitles?: number;
}

export interface TopologyChokepointResult {
  status: 'ok' | 'incomplete';
  revision: number;
  visibleObjectCount: number;
  visibleConnectionCount: number;
  connectedComponentCount: number;
  hiddenSecretObjectCount: number;
  hiddenSecretConnectionCount: number;
  blockedConnectionCount: number;
  excludedByQualificationCount: number;
  articulationPoints: TopologyArticulationPoint[];
  bridges: TopologyBridgeEdge[];
  summaryMarkdown: string;
  diagnostics: Diagnostic[];
}

interface UndirectedNeighbor {
  to: string;
  edgeId: string;
}

function formatConnectionDistanceLabel(conn: Connection): string {
  const parts: string[] = [];
  if (conn.distance) {
    const meters = quantityToMeters(conn.distance);
    parts.push(
      `${conn.distance.value}${conn.distance.unit}${meters === undefined ? '（单位未换算）' : ''}`,
    );
  }
  if (conn.duration) {
    const hours = quantityToHours(conn.duration);
    parts.push(
      hours !== undefined
        ? `${conn.duration.value}${conn.duration.unit}（${formatTravelDurationHours(hours)}）`
        : `${conn.duration.value}${conn.duration.unit}`,
    );
  }
  return parts.length > 0 ? parts.join(' / ') : '未标距离';
}

function bfsSubcomponents(
  componentNodes: readonly string[],
  adj: ReadonlyMap<string, readonly UndirectedNeighbor[]>,
  excludedNodeId?: string,
  excludedEdgeId?: string,
): string[][] {
  const visited = new Set<string>();
  if (excludedNodeId) visited.add(excludedNodeId);
  const subcomponents: string[][] = [];

  for (const start of componentNodes) {
    if (visited.has(start)) continue;
    const comp: string[] = [];
    const queue: string[] = [start];
    visited.add(start);
    for (let i = 0; i < queue.length; i += 1) {
      const curr = queue[i]!;
      comp.push(curr);
      for (const nb of adj.get(curr) ?? []) {
        if (excludedEdgeId && nb.edgeId === excludedEdgeId) continue;
        if (!visited.has(nb.to)) {
          visited.add(nb.to);
          queue.push(nb.to);
        }
      }
    }
    comp.sort();
    subcomponents.push(comp);
  }

  return subcomponents.sort(
    (a, b) => b.length - a.length || (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0),
  );
}

/**
 * Pure-code Tarjan articulation point (割点) and bridge (桥边) analyzer.
 *
 * - Operates strictly on the POV / Horizon / Story-Time / Condition filtered Atlas graph
 *   so author-hidden secret passages never distort or leak through chokepoint output.
 * - Uses iterative DFS with `parentEdgeId` tracking to handle deep chains (zero recursion
 *   stack overflow) and parallel multigraph edges (parallel roads are not false bridges).
 */
export function analyzeAtlasTopologyChokepoints(
  workspaceInput: AtlasWorkspace,
  options: TopologyChokepointOptions = {},
): TopologyChokepointResult {
  const maxNodes = options.maxNodes ?? 10_000;
  const maxEdges = options.maxEdges ?? 30_000;
  const maxSampleTitles = Math.max(1, Math.min(10, options.maxSampleTitles ?? 4));

  const filtered = filterAtlasWorkspaceForTopology(workspaceInput, options);
  const ws = filtered.workspace;
  const nodeIds = filtered.visibleObjectIds;
  const connIds = filtered.visibleConnectionIds;

  if (nodeIds.length > maxNodes || connIds.length > maxEdges) {
    return {
      status: 'incomplete',
      revision: ws.revision,
      visibleObjectCount: nodeIds.length,
      visibleConnectionCount: connIds.length,
      connectedComponentCount: 0,
      hiddenSecretObjectCount: filtered.hiddenSecretObjectCount,
      hiddenSecretConnectionCount: filtered.hiddenSecretConnectionCount,
      blockedConnectionCount: filtered.blockedConnectionCount,
      excludedByQualificationCount: filtered.excludedByQualificationCount,
      articulationPoints: [],
      bridges: [],
      summaryMarkdown: `图规模超出拓扑分析预算（节点 ${nodeIds.length}/${maxNodes}，边 ${connIds.length}/${maxEdges}）。`,
      diagnostics: [
        {
          code: 'topology-budget-exceeded',
          message: 'Visible topology exceeds admitted node/edge budget for Tarjan analysis.',
        },
      ],
    };
  }

  const adj = new Map<string, UndirectedNeighbor[]>();
  for (const id of nodeIds) adj.set(id, []);

  const activeEdges: Connection[] = [];
  for (const cid of connIds) {
    const conn = ws.connections[cid]!;
    if (conn.destination.kind !== 'object') continue;
    const u = conn.from.objectId;
    const v = conn.destination.objectId;
    if (u === v) continue; // Ignore self-loops for cut analysis
    activeEdges.push(conn);
    adj.get(u)!.push({ to: v, edgeId: cid });
    adj.get(v)!.push({ to: u, edgeId: cid });
  }

  for (const list of adj.values()) {
    list.sort((a, b) =>
      a.to < b.to ? -1 : a.to > b.to ? 1 : a.edgeId < b.edgeId ? -1 : a.edgeId > b.edgeId ? 1 : 0,
    );
  }

  // Iterative Tarjan DFS for articulation points & bridges (multigraph-safe via parentEdgeId)
  const disc = new Map<string, number>();
  const low = new Map<string, number>();
  const nodeComponentIndex = new Map<string, number>();
  const components: string[][] = [];
  const articulationSet = new Set<string>();
  const bridgeEdgeSet = new Set<string>();
  let timer = 0;

  interface TarjanFrame {
    u: string;
    parent: string | null;
    parentEdgeId: string | null;
    nextIdx: number;
    childCount: number;
  }

  for (const root of nodeIds) {
    if (disc.has(root)) continue;
    const compIdx = components.length;
    const compMembers: string[] = [];
    components.push(compMembers);

    const stack: TarjanFrame[] = [
      { u: root, parent: null, parentEdgeId: null, nextIdx: 0, childCount: 0 },
    ];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (!disc.has(frame.u)) {
        timer += 1;
        disc.set(frame.u, timer);
        low.set(frame.u, timer);
        nodeComponentIndex.set(frame.u, compIdx);
        compMembers.push(frame.u);
      }

      const neighbors = adj.get(frame.u)!;
      if (frame.nextIdx < neighbors.length) {
        const edge = neighbors[frame.nextIdx]!;
        frame.nextIdx += 1;

        if (edge.edgeId === frame.parentEdgeId) continue;

        if (!disc.has(edge.to)) {
          frame.childCount += 1;
          stack.push({
            u: edge.to,
            parent: frame.u,
            parentEdgeId: edge.edgeId,
            nextIdx: 0,
            childCount: 0,
          });
        } else {
          const curLow = low.get(frame.u)!;
          const nbDisc = disc.get(edge.to)!;
          if (nbDisc < curLow) low.set(frame.u, nbDisc);
        }
      } else {
        stack.pop();
        if (frame.parent !== null) {
          const p = frame.parent;
          const uLow = low.get(frame.u)!;
          const pLow = low.get(p)!;
          const pDisc = disc.get(p)!;
          if (uLow < pLow) low.set(p, uLow);

          // Check whether parent is DFS root by peeking stack top
          const parentFrame = stack[stack.length - 1]!;
          if (parentFrame.parent !== null && uLow >= pDisc) {
            articulationSet.add(p);
          }
          if (uLow > pDisc && frame.parentEdgeId !== null) {
            bridgeEdgeSet.add(frame.parentEdgeId);
          }
        } else if (frame.childCount >= 2) {
          articulationSet.add(frame.u);
        }
      }
    }
  }

  const titleOf = (id: string): string => ws.objects[id]?.title ?? id;

  const articulationPoints: TopologyArticulationPoint[] = [...articulationSet]
    .map((objectId) => {
      const obj = ws.objects[objectId]!;
      const compIdx = nodeComponentIndex.get(objectId) ?? 0;
      const subs = bfsSubcomponents(components[compIdx]!, adj, objectId, undefined);
      const severedSubcomponents: ArticulationSubcomponent[] = subs.map((ids) => ({
        size: ids.length,
        objectIds: ids,
        sampleTitles: ids.slice(0, maxSampleTitles).map(titleOf),
      }));
      const sideDesc = severedSubcomponents
        .map(
          (s) =>
            `${s.sampleTitles.join('、')}${s.size > s.sampleTitles.length ? `等 ${s.size} 处` : `（${s.size} 处）`}`,
        )
        .join(' ∥ ');
      return {
        objectId,
        title: obj.title,
        kind: obj.kind,
        domainId: obj.domainId,
        degree: adj.get(objectId)?.length ?? 0,
        componentIndex: compIdx,
        splitComponentCount: severedSubcomponents.length,
        severedSubcomponents,
        tacticalSummary: `切断「${obj.title}」将导致连通域分裂为 ${severedSubcomponents.length} 块：${sideDesc}`,
      };
    })
    .sort(
      (a, b) =>
        b.splitComponentCount - a.splitComponentCount ||
        b.degree - a.degree ||
        (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0),
    );

  const bridges: TopologyBridgeEdge[] = activeEdges
    .filter((conn) => bridgeEdgeSet.has(conn.connectionId))
    .map((conn) => {
      const fromId = conn.from.objectId;
      const toId = (conn.destination as { kind: 'object'; objectId: string }).objectId;
      const compIdx = nodeComponentIndex.get(fromId) ?? 0;
      const subs = bfsSubcomponents(components[compIdx]!, adj, undefined, conn.connectionId);
      const sideA = subs.find((s) => s.includes(fromId)) ?? [fromId];
      const sideB = subs.find((s) => s.includes(toId)) ?? [toId];
      const fromTitle = titleOf(fromId);
      const toTitle = titleOf(toId);
      const distanceLabel = formatConnectionDistanceLabel(conn);
      return {
        connectionId: conn.connectionId,
        fromObjectId: fromId,
        fromTitle,
        toObjectId: toId,
        toTitle,
        passageKind: conn.passageKind,
        direction: conn.direction,
        distanceLabel,
        componentIndex: compIdx,
        sideASize: sideA.length,
        sideBSize: sideB.length,
        sideAObjectIds: sideA,
        sideBObjectIds: sideB,
        tacticalSummary: `封锁「${fromTitle} ↔ ${toTitle}」（${conn.passageKind}/${distanceLabel}）将切断 ${sideA.length} 处与 ${sideB.length} 处之间的唯一通道`,
      };
    })
    .sort(
      (a, b) =>
        Math.min(b.sideASize, b.sideBSize) - Math.min(a.sideASize, a.sideBSize) ||
        (a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0),
    );

  const lines: string[] = [
    `拓扑概况：可见地标 ${nodeIds.length} 处，活跃通路 ${activeEdges.length} 条，连通域 ${components.length} 个` +
      (filtered.blockedConnectionCount > 0
        ? `，临时封锁/不可通行 ${filtered.blockedConnectionCount} 条`
        : '') +
      (filtered.hiddenSecretObjectCount + filtered.hiddenSecretConnectionCount > 0
        ? `（视角迷雾已隔离 ${filtered.hiddenSecretObjectCount} 处隐藏地标与 ${filtered.hiddenSecretConnectionCount} 条密道）`
        : ''),
  ];
  if (articulationPoints.length > 0) {
    lines.push(`**咽喉割点（Articulation Points，共 ${articulationPoints.length} 处）**：`);
    for (const ap of articulationPoints) {
      lines.push(`- ${ap.tacticalSummary}`);
    }
  } else {
    lines.push('**咽喉割点**：当前可见拓扑无单点割点（多路冗余或无足够连通分支）。');
  }
  if (bridges.length > 0) {
    lines.push(`**唯一桥边（Bridges，共 ${bridges.length} 条）**：`);
    for (const br of bridges) {
      lines.push(`- ${br.tacticalSummary}`);
    }
  } else {
    lines.push('**唯一桥边**：当前可见拓扑无唯一桥边（任意单条通路被毁仍有绕行路线）。');
  }

  return {
    status: 'ok',
    revision: ws.revision,
    visibleObjectCount: nodeIds.length,
    visibleConnectionCount: activeEdges.length,
    connectedComponentCount: components.length,
    hiddenSecretObjectCount: filtered.hiddenSecretObjectCount,
    hiddenSecretConnectionCount: filtered.hiddenSecretConnectionCount,
    blockedConnectionCount: filtered.blockedConnectionCount,
    excludedByQualificationCount: filtered.excludedByQualificationCount,
    articulationPoints,
    bridges,
    summaryMarkdown: lines.join('\n'),
    diagnostics: [],
  };
}

// ── 2. Multi-Source Pursuit / Envelopment Time Delta Matrix ──

export interface EnvelopmentActorInput {
  actorId: string;
  label?: string;
  startObjectId: string;
  speedProfile?: TravelSpeedProfile | TravelSpeedPresetId | string;
  /** Optional departure delay offset in hours (>= 0). Defaults to 0. */
  departureDelayHours?: number;
  /** Additional actor-specific static condition facts (e.g. pass tokens). */
  conditionFacts?: Record<string, JsonValue>;
}

export interface EnvelopmentTimeDeltaRequest {
  target: EnvelopmentActorInput;
  pursuers: readonly EnvelopmentActorInput[];
  /** Candidate escape/exit object IDs. When omitted/empty, auto-selects visible non-start boundary/other nodes (capped at 12). */
  exitObjectIds?: readonly string[];
  /** Visibility / POV / Horizon / Story-Time / Blocked-Edge scope. */
  scope?: TopologyVisibilityScope;
  maxNodes?: number;
  maxEdges?: number;
  maxSettled?: number;
  cancelled?: () => boolean;
}

export interface EnvelopmentActorRouteSummary {
  actorId: string;
  label: string;
  startObjectId: string;
  profileId: string;
  profileLabel: string;
  departureDelayHours: number;
  reachable: TruthValue;
  durationQualification: DurationQualification;
  hops: number;
  /** Travel hours + departureDelayHours; strictly undefined when `durationQualification !== 'resolved'` or unreachable. */
  arrivalHours?: number;
  objectIds: string[];
  connectionIds: string[];
  unresolvedConnectionIds: string[];
  summaryText: string;
}

export type EnvelopmentInterceptOutcome =
  | 'target_escapes'
  | 'contested'
  | 'pursuer_intercepts'
  | 'pursuer_unreachable'
  | 'target_unreachable'
  | 'unresolved';

export interface EnvelopmentPursuerDelta {
  pursuerId: string;
  pursuerLabel: string;
  startObjectId: string;
  profileId: string;
  profileLabel: string;
  reachable: TruthValue;
  durationQualification: DurationQualification;
  hops: number;
  arrivalHours?: number;
  /**
   * `pursuerArrivalHours - targetArrivalHours`:
   * - `> 0`: target arrives BEFORE pursuer (escape window open by `leadTimeHours` hours)
   * - `=== 0`: simultaneous clash / contested intercept
   * - `< 0`: pursuer arrives BEFORE target (intercepted by `|leadTimeHours|` hours)
   * - `undefined`: unmeasured/unresolved edge or either side unreachable (never fabricated!)
   */
  leadTimeHours?: number;
  /** `pursuerHops - targetHops` when both are reachable (honest fallback when distances are unmeasured). */
  hopDelta?: number;
  interceptOutcome: EnvelopmentInterceptOutcome;
  objectIds: string[];
  connectionIds: string[];
  unresolvedConnectionIds: string[];
}

export type EnvelopmentExitStatus =
  | 'escape_window'
  | 'contested'
  | 'sealed_by_pursuer'
  | 'target_unreachable'
  | 'unresolved';

export interface EnvelopmentExitRow {
  exitObjectId: string;
  exitTitle: string;
  target: EnvelopmentActorRouteSummary;
  pursuerDeltas: EnvelopmentPursuerDelta[];
  /** Minimum `leadTimeHours` across pursuers when all relevant times are resolved; undefined otherwise. */
  minLeadTimeHours?: number;
  closestPursuerId?: string;
  envelopmentStatus: EnvelopmentExitStatus;
  tacticalNote: string;
}

export interface EnvelopmentTimeDeltaResult {
  status: 'ok' | 'incomplete';
  revision: number;
  targetActorId: string;
  targetStartObjectId: string;
  pursuerActorIds: string[];
  exits: EnvelopmentExitRow[];
  openEscapeExitIds: string[];
  contestedExitIds: string[];
  sealedExitIds: string[];
  unresolvedExitIds: string[];
  /** True ONLY when exits exist and EVERY exit is proven `'sealed_by_pursuer'` or `'target_unreachable'` (0 open/contested/unresolved). */
  isFullyEnveloped: boolean;
  hiddenSecretObjectCount: number;
  hiddenSecretConnectionCount: number;
  blockedConnectionCount: number;
  summaryMarkdown: string;
  diagnostics: Diagnostic[];
}

function roundHours(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

function toActorRouteSummary(
  actor: EnvelopmentActorInput,
  route: CalibratedRouteResult,
): EnvelopmentActorRouteSummary {
  const delay =
    typeof actor.departureDelayHours === 'number' &&
    Number.isFinite(actor.departureDelayHours) &&
    actor.departureDelayHours > 0
      ? actor.departureDelayHours
      : 0;
  const arrivalHours =
    route.reachable === 'true' &&
    route.durationQualification === 'resolved' &&
    route.estimatedHours !== undefined
      ? roundHours(route.estimatedHours + delay)
      : undefined;

  return {
    actorId: actor.actorId,
    label: actor.label?.trim() || actor.actorId,
    startObjectId: actor.startObjectId,
    profileId: route.profileId,
    profileLabel: route.profileLabel,
    departureDelayHours: delay,
    reachable: route.reachable,
    durationQualification: route.durationQualification,
    hops: route.hops,
    ...(arrivalHours !== undefined ? { arrivalHours } : {}),
    objectIds: route.objectIds,
    connectionIds: route.connectionIds,
    unresolvedConnectionIds: route.unresolvedConnectionIds,
    summaryText: route.summaryText,
  };
}

function pickDefaultExits(
  workspace: AtlasWorkspace,
  targetStartObjectId: string,
  pursuerStartIds: ReadonlySet<string>,
  visibleObjectIds: readonly string[],
): string[] {
  const degrees = new Map<string, number>();
  for (const id of visibleObjectIds) degrees.set(id, 0);
  for (const conn of Object.values(workspace.connections)) {
    if (conn.destination.kind !== 'object') continue;
    const u = conn.from.objectId;
    const v = conn.destination.objectId;
    if (u === v || !degrees.has(u) || !degrees.has(v)) continue;
    degrees.set(u, (degrees.get(u) ?? 0) + 1);
    degrees.set(v, (degrees.get(v) ?? 0) + 1);
  }
  const candidates = visibleObjectIds.filter(
    (id) => id !== targetStartObjectId && !pursuerStartIds.has(id),
  );
  // Prefer degree-1 boundary/escape nodes first, then deterministic ID order
  candidates.sort((a, b) => {
    const da = degrees.get(a) ?? 0;
    const db = degrees.get(b) ?? 0;
    const aLeaf = da === 1 ? 0 : 1;
    const bLeaf = db === 1 ? 0 : 1;
    return aLeaf - bLeaf || da - db || (a < b ? -1 : a > b ? 1 : 0);
  });
  return candidates.slice(0, 12);
}

/**
 * Pure-code multi-source pursuit & envelopment time-delta matrix (`finiteDijkstra` + `TravelCalibration`).
 *
 * - Strictly filters the Atlas workspace through POV / Horizon / Story-Time / Blocked-Edge visibility
 *   first so unrevealed secret tunnels never appear in escape or pursuit trajectories.
 * - Strictly preserves three-valued honesty: if any edge along a route lacks measurable distance or
 *   duration, `leadTimeHours` stays `undefined` (`durationQualification: 'unresolved'`) and hop counts
 *   / `hopDelta` are reported instead of fabricated hours.
 */
export function computeEnvelopmentTimeDeltas(
  workspaceInput: AtlasWorkspace,
  request: EnvelopmentTimeDeltaRequest,
): EnvelopmentTimeDeltaResult {
  const scope = request.scope;
  // Filter visibility/fog/H/T/blocked edges first; do NOT strip teleport edges at the
  // shared workspace level unless scope.allowTeleport === false, because target and each
  // pursuer may have different speedProfiles (e.g. mortal_foot vs sword_flight)!
  const sharedScope: TopologyVisibilityScope = {
    ...(scope ?? {}),
    speedProfile: undefined,
    allowTeleport: scope?.allowTeleport === false ? false : true,
  };
  const filtered = filterAtlasWorkspaceForTopology(workspaceInput, sharedScope);
  const ws = filtered.workspace;
  const visibleSet = new Set(filtered.visibleObjectIds);
  const pursuerStartSet = new Set(request.pursuers.map((p) => p.startObjectId));

  const requestedExits =
    request.exitObjectIds && request.exitObjectIds.length > 0
      ? [...new Set(request.exitObjectIds)].filter((id) => visibleSet.has(id))
      : pickDefaultExits(
          ws,
          request.target.startObjectId,
          pursuerStartSet,
          filtered.visibleObjectIds,
        );

  const diagnostics: Diagnostic[] = [];
  if (!visibleSet.has(request.target.startObjectId)) {
    diagnostics.push({
      code: 'target-start-unavailable',
      message: 'Target starting location is absent or hidden in the current visibility scope.',
      ids: [request.target.startObjectId],
    });
  }

  const runActorRoute = (
    actor: EnvelopmentActorInput,
    exitId: string,
  ): EnvelopmentActorRouteSummary => {
    const profile = resolveTravelSpeedProfile(actor.speedProfile ?? scope?.speedProfile);
    const effectiveProfile: TravelSpeedProfile =
      scope?.allowTeleport === false ? { ...profile, allowTeleport: false } : profile;
    const mergedContext: ConditionContext = {
      ...(scope?.conditionContext ?? {}),
      facts: {
        ...(scope?.conditionContext?.facts ?? {}),
        ...(effectiveProfile.conditionFacts ?? {}),
        ...(actor.conditionFacts ?? {}),
      },
    };
    const route = computeCalibratedTravelRoute(ws, {
      fromObjectId: actor.startObjectId,
      toObjectId: exitId,
      speedProfile: effectiveProfile,
      context: mergedContext,
      graphComplete: true,
      includeCandidates: scope?.includeCandidates,
      blockedConnectionIds: scope?.blockedConnectionIds,
      maxNodes: request.maxNodes,
      maxEdges: request.maxEdges,
      maxSettled: request.maxSettled,
      cancelled: request.cancelled,
      qualify: scope?.qualify,
      ensureLegacyFiniteRoute: scope?.ensureLegacyFiniteRoute ?? true,
    });
    return toActorRouteSummary(actor, route);
  };

  const titleOf = (id: string): string => ws.objects[id]?.title ?? id;
  const exits: EnvelopmentExitRow[] = [];
  const openEscapeExitIds: string[] = [];
  const contestedExitIds: string[] = [];
  const sealedExitIds: string[] = [];
  const unresolvedExitIds: string[] = [];
  let anyIncomplete = false;

  for (const exitId of requestedExits) {
    if (request.cancelled?.()) {
      anyIncomplete = true;
      break;
    }
    const targetSummary = runActorRoute(request.target, exitId);
    const pursuerDeltas: EnvelopmentPursuerDelta[] = [];

    let minLeadTimeHours: number | undefined;
    let closestPursuerId: string | undefined;
    let hasSealedPursuer = false;
    let hasContestedPursuer = false;
    let hasUnresolvedPursuer = false;

    for (const pursuer of request.pursuers) {
      const pSummary = runActorRoute(pursuer, exitId);
      let leadTimeHours: number | undefined;
      let hopDelta: number | undefined;
      let outcome: EnvelopmentInterceptOutcome;

      if (targetSummary.reachable === 'false') {
        outcome = 'target_unreachable';
      } else if (targetSummary.reachable !== 'true') {
        outcome = 'unresolved';
        hasUnresolvedPursuer = true;
      } else if (pSummary.reachable === 'false') {
        outcome = 'pursuer_unreachable';
      } else if (pSummary.reachable !== 'true') {
        outcome = 'unresolved';
        hasUnresolvedPursuer = true;
      } else {
        hopDelta = pSummary.hops - targetSummary.hops;
        if (
          targetSummary.durationQualification === 'resolved' &&
          targetSummary.arrivalHours !== undefined &&
          pSummary.durationQualification === 'resolved' &&
          pSummary.arrivalHours !== undefined
        ) {
          leadTimeHours = roundHours(pSummary.arrivalHours - targetSummary.arrivalHours);
          if (leadTimeHours < 0) {
            outcome = 'pursuer_intercepts';
            hasSealedPursuer = true;
          } else if (leadTimeHours === 0) {
            outcome = 'contested';
            hasContestedPursuer = true;
          } else {
            outcome = 'target_escapes';
          }
          if (minLeadTimeHours === undefined || leadTimeHours < minLeadTimeHours) {
            minLeadTimeHours = leadTimeHours;
            closestPursuerId = pursuer.actorId;
          }
        } else {
          outcome = 'unresolved';
          hasUnresolvedPursuer = true;
        }
      }

      pursuerDeltas.push({
        pursuerId: pursuer.actorId,
        pursuerLabel: pSummary.label,
        startObjectId: pursuer.startObjectId,
        profileId: pSummary.profileId,
        profileLabel: pSummary.profileLabel,
        reachable: pSummary.reachable,
        durationQualification: pSummary.durationQualification,
        hops: pSummary.hops,
        ...(pSummary.arrivalHours !== undefined ? { arrivalHours: pSummary.arrivalHours } : {}),
        ...(leadTimeHours !== undefined ? { leadTimeHours } : {}),
        ...(hopDelta !== undefined ? { hopDelta } : {}),
        interceptOutcome: outcome,
        objectIds: pSummary.objectIds,
        connectionIds: pSummary.connectionIds,
        unresolvedConnectionIds: pSummary.unresolvedConnectionIds,
      });
    }

    let envelopmentStatus: EnvelopmentExitStatus;
    if (targetSummary.reachable === 'false') {
      envelopmentStatus = 'target_unreachable';
      sealedExitIds.push(exitId);
    } else if (hasSealedPursuer) {
      envelopmentStatus = 'sealed_by_pursuer';
      sealedExitIds.push(exitId);
    } else if (
      targetSummary.reachable !== 'true' ||
      targetSummary.durationQualification !== 'resolved' ||
      hasUnresolvedPursuer
    ) {
      envelopmentStatus = 'unresolved';
      unresolvedExitIds.push(exitId);
    } else if (hasContestedPursuer) {
      envelopmentStatus = 'contested';
      contestedExitIds.push(exitId);
    } else {
      envelopmentStatus = 'escape_window';
      openEscapeExitIds.push(exitId);
    }

    const exitTitle = titleOf(exitId);
    const effectiveMinLead =
      envelopmentStatus === 'unresolved' && !hasSealedPursuer ? undefined : minLeadTimeHours;

    let tacticalNote: string;
    if (envelopmentStatus === 'target_unreachable') {
      tacticalNote = `目标无法抵达出口「${exitTitle}」`;
    } else if (envelopmentStatus === 'sealed_by_pursuer' && effectiveMinLead !== undefined) {
      const blocker = pursuerDeltas.find((d) => d.pursuerId === closestPursuerId);
      tacticalNote = `「${exitTitle}」已被 ${blocker?.pursuerLabel ?? closestPursuerId} 抢先封堵（追兵早到 ${formatTravelDurationHours(Math.abs(effectiveMinLead))}）`;
    } else if (envelopmentStatus === 'contested') {
      tacticalNote = `「${exitTitle}」为同时交锋口（目标与追兵预计同步抵达）`;
    } else if (envelopmentStatus === 'escape_window') {
      tacticalNote =
        effectiveMinLead !== undefined
          ? `「${exitTitle}」存在突围窗口（目标领先最近追兵 ${formatTravelDurationHours(effectiveMinLead)}）`
          : `「${exitTitle}」存在突围窗口（追兵均不可达）`;
    } else {
      const hopHints = pursuerDeltas
        .filter((d) => d.hopDelta !== undefined)
        .map(
          (d) =>
            `${d.pursuerLabel} ${d.hops} 跳（跳差 ${d.hopDelta! >= 0 ? `+${d.hopDelta}` : d.hopDelta}）`,
        )
        .join('、');
      tacticalNote = `「${exitTitle}」含未标距离/耗时路段（unresolved，不估算小时）：目标 ${targetSummary.hops} 跳${hopHints ? `；${hopHints}` : ''}`;
    }

    exits.push({
      exitObjectId: exitId,
      exitTitle,
      target: targetSummary,
      pursuerDeltas,
      ...(effectiveMinLead !== undefined ? { minLeadTimeHours: effectiveMinLead } : {}),
      ...(closestPursuerId ? { closestPursuerId } : {}),
      envelopmentStatus,
      tacticalNote,
    });
  }

  const isFullyEnveloped =
    !anyIncomplete &&
    exits.length > 0 &&
    openEscapeExitIds.length === 0 &&
    contestedExitIds.length === 0 &&
    unresolvedExitIds.length === 0 &&
    sealedExitIds.length === exits.length;

  const targetLabel = request.target.label?.trim() || request.target.actorId;
  const lines: string[] = [
    `多源追逃包围矩阵：目标「${targetLabel}」（起点 ${titleOf(request.target.startObjectId)}）vs ${request.pursuers.length} 路追兵，评估出口 ${exits.length} 处` +
      (isFullyEnveloped
        ? ' → **已形成完全合围**'
        : ` → 突围口 ${openEscapeExitIds.length} / 交锋口 ${contestedExitIds.length} / 封堵口 ${sealedExitIds.length} / 未标距离 ${unresolvedExitIds.length}`),
  ];
  if (filtered.hiddenSecretObjectCount + filtered.hiddenSecretConnectionCount > 0) {
    lines.push(
      `（视角迷雾已隔离 ${filtered.hiddenSecretObjectCount} 处隐藏地标与 ${filtered.hiddenSecretConnectionCount} 条未揭晓密道）`,
    );
  }
  for (const row of exits) {
    lines.push(`- **${row.exitTitle}** [${row.envelopmentStatus}]：${row.tacticalNote}`);
  }

  return {
    status: anyIncomplete ? 'incomplete' : 'ok',
    revision: ws.revision,
    targetActorId: request.target.actorId,
    targetStartObjectId: request.target.startObjectId,
    pursuerActorIds: request.pursuers.map((p) => p.actorId),
    exits,
    openEscapeExitIds,
    contestedExitIds,
    sealedExitIds,
    unresolvedExitIds,
    isFullyEnveloped,
    hiddenSecretObjectCount: filtered.hiddenSecretObjectCount,
    hiddenSecretConnectionCount: filtered.hiddenSecretConnectionCount,
    blockedConnectionCount: filtered.blockedConnectionCount,
    summaryMarkdown: lines.join('\n'),
    diagnostics,
  };
}
