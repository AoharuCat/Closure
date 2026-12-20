/**
 * Zero-LLM, deterministic geopolitics and logistics math operators for Atlas v1.
 * Pure TypeScript with strict conservation invariants; zero external dependencies.
 */
import {
  computeCalibratedTravelRoute,
  computeEdgeTerrainSpeedMultiplier,
  ensureFiniteRouteCapability,
  estimateConnectionTravel,
  readTravelTerrainExtension,
  resolveTravelSpeedProfile,
  type ConnectionTravelMedium,
  type TravelSpeedPresetId,
  type TravelSpeedProfile,
  type TravelTerrainExtensionV1,
  type TravelTerrainFactor,
} from './travel-calibration';
import type { AtlasWorkspace, AuthorityRef, TruthValue } from './types';

export {
  computeEdgeTerrainSpeedMultiplier,
  readTravelTerrainExtension,
  type ConnectionTravelMedium,
  type TravelTerrainExtensionV1,
  type TravelTerrainFactor,
};

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const nonNeg = (v: number | undefined): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
const hrsPerDay = (v: number | undefined): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 24;
const trimIds = (ids: readonly string[] | undefined): Set<string> =>
  new Set((ids ?? []).map((s) => s.trim()).filter(Boolean));
const shorten = (raw: string, max = 40): string => {
  const clean = raw.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
};

export interface ChokepointDetourInput {
  workspace: AtlasWorkspace;
  fromObjectId: string;
  toObjectId: string;
  blockedNodeIds?: readonly string[];
  blockedConnectionIds?: readonly string[];
  speedProfile?: TravelSpeedProfile | TravelSpeedPresetId | string;
  hoursPerTravelDay?: number;
  ensureLegacyFiniteRoute?: boolean;
  qualify?: (ref: AuthorityRef) => TruthValue;
}
export interface ChokepointDetourResult {
  status: 'detour_available' | 'cut_off' | 'unaffected' | 'unresolved';
  baselineDays?: number;
  detourDays?: number;
  deltaDays?: number;
  baselineConnectionIds: string[];
  detourConnectionIds: string[];
  severed: boolean;
  softHint?: string;
}

export function computeChokepointDetourDays(input: ChokepointDetourInput): ChokepointDetourResult {
  const hpd = hrsPerDay(input.hoursPerTravelDay);
  const workspace =
    input.ensureLegacyFiniteRoute === false
      ? input.workspace
      : ensureFiniteRouteCapability(input.workspace);
  const baseReq = {
    fromObjectId: input.fromObjectId,
    toObjectId: input.toObjectId,
    speedProfile: input.speedProfile,
    ...(input.qualify ? { qualify: input.qualify } : {}),
  };
  const baseline = computeCalibratedTravelRoute(workspace, baseReq);
  if (
    baseline.durationQualification !== 'resolved' ||
    baseline.estimatedHours === undefined ||
    baseline.reachable !== 'true'
  ) {
    return {
      status: baseline.reachable === 'false' ? 'cut_off' : 'unresolved',
      baselineConnectionIds: baseline.connectionIds,
      detourConnectionIds: [],
      severed: baseline.reachable === 'false',
    };
  }
  const baselineDays = round4(baseline.estimatedHours / hpd);
  const blockedNodes = trimIds(input.blockedNodeIds);
  const blockedConns = trimIds(input.blockedConnectionIds);
  if (blockedNodes.has(input.fromObjectId) || blockedNodes.has(input.toObjectId)) {
    return {
      status: 'cut_off',
      baselineDays,
      baselineConnectionIds: baseline.connectionIds,
      detourConnectionIds: [],
      severed: true,
      softHint: shorten('起讫枢纽受封锁，直达与绕行均中断'),
    };
  }
  for (const conn of Object.values(workspace.connections)) {
    const destId = conn.destination.kind === 'object' ? conn.destination.objectId : undefined;
    if (blockedNodes.has(conn.from.objectId) || (destId && blockedNodes.has(destId))) {
      blockedConns.add(conn.connectionId);
    }
  }
  const hitBlock =
    baseline.connectionIds.some((id) => blockedConns.has(id)) ||
    baseline.objectIds.some((id) => blockedNodes.has(id));
  if (!hitBlock) {
    return {
      status: 'unaffected',
      baselineDays,
      detourDays: baselineDays,
      deltaDays: 0,
      baselineConnectionIds: baseline.connectionIds,
      detourConnectionIds: baseline.connectionIds,
      severed: false,
    };
  }
  const detour = computeCalibratedTravelRoute(workspace, {
    ...baseReq,
    blockedConnectionIds: [...blockedConns],
  });
  if (detour.reachable === 'false') {
    return {
      status: 'cut_off',
      baselineDays,
      baselineConnectionIds: baseline.connectionIds,
      detourConnectionIds: [],
      severed: true,
      softHint: shorten(`咽喉中断，原约${baselineDays}天通路已断绝`),
    };
  }
  if (detour.durationQualification !== 'resolved' || detour.estimatedHours === undefined) {
    return {
      status: 'unresolved',
      baselineDays,
      baselineConnectionIds: baseline.connectionIds,
      detourConnectionIds: detour.connectionIds,
      severed: false,
      softHint: shorten('主线受阻，绕行耗时暂缺足够里程信息'),
    };
  }
  const detourDays = round4(detour.estimatedHours / hpd);
  const deltaDays = round4(detourDays - baselineDays);
  return {
    status: 'detour_available',
    baselineDays,
    detourDays,
    deltaDays,
    baselineConnectionIds: baseline.connectionIds,
    detourConnectionIds: detour.connectionIds,
    severed: false,
    softHint: shorten(`咽喉受阻，绕行约${detourDays}天(+${Math.max(0, deltaDays)}天)`),
  };
}

export interface ControlRadiusInput {
  workspace: AtlasWorkspace;
  capitalObjectId: string;
  maxEffectiveDays: number;
  speedProfile?: TravelSpeedProfile | TravelSpeedPresetId | string;
  hoursPerTravelDay?: number;
  blockedConnectionIds?: readonly string[];
  includeCandidates?: boolean;
  decayHalfLifeDays?: number;
  qualify?: (ref: AuthorityRef) => TruthValue;
}
export interface ControlRadiusNodeReport {
  objectId: string;
  title: string;
  responseDays?: number;
  controlStrength: number;
  isFrontierOverstretched: boolean;
}
export interface ControlRadiusResult {
  capitalObjectId: string;
  maxEffectiveDays: number;
  nodes: ControlRadiusNodeReport[];
  overstretchedNodeIds: string[];
  unreachableNodeIds: string[];
  softHint?: string;
}

function allTargetsDijkstra(
  start: string,
  adj: ReadonlyMap<string, readonly { to: string; w: number }[]>,
): Map<string, number> {
  const dist = new Map<string, number>([[start, 0]]);
  const heap: { n: string; d: number }[] = [{ n: start, d: 0 }];
  while (heap.length > 0) {
    const cur = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      for (let i = 0; ; ) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l]!.d < heap[m]!.d) m = l;
        if (r < heap.length && heap[r]!.d < heap[m]!.d) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m]!, heap[i]!];
        i = m;
      }
    }
    if (cur.d > (dist.get(cur.n) ?? Number.POSITIVE_INFINITY)) continue;
    for (const e of adj.get(cur.n) ?? []) {
      const next = cur.d + e.w;
      if (next >= (dist.get(e.to) ?? Number.POSITIVE_INFINITY)) continue;
      dist.set(e.to, next);
      let i = heap.length;
      heap.push({ n: e.to, d: next });
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p]!.d <= heap[i]!.d) break;
        [heap[p], heap[i]] = [heap[i]!, heap[p]!];
        i = p;
      }
    }
  }
  return dist;
}

export function computeControlRadius(input: ControlRadiusInput): ControlRadiusResult {
  const maxDays = nonNeg(input.maxEffectiveDays);
  const hpd = hrsPerDay(input.hoursPerTravelDay);
  const halfLife = Math.max(0.5, nonNeg(input.decayHalfLifeDays) || maxDays / 2 || 1);
  const profile = resolveTravelSpeedProfile(input.speedProfile);
  const blocked = trimIds(input.blockedConnectionIds);
  const includeCandidates = Boolean(input.includeCandidates);
  const qualifyRef = input.qualify ?? ((): TruthValue => 'true');
  const eligible = new Map<string, string>();
  for (const obj of Object.values(input.workspace.objects)) {
    if (includeCandidates || obj.adoption === 'adopted') eligible.set(obj.objectId, obj.title);
  }
  const cap = input.workspace.objects[input.capitalObjectId];
  if (cap && !eligible.has(input.capitalObjectId)) eligible.set(cap.objectId, cap.title);
  const adj = new Map<string, { to: string; w: number }[]>();
  const addArc = (u: string, v: string, w: number): void => {
    const list = adj.get(u);
    if (list) list.push({ to: v, w });
    else adj.set(u, [{ to: v, w }]);
  };
  for (const conn of Object.values(input.workspace.connections)) {
    if ((!includeCandidates && conn.adoption !== 'adopted') || conn.destination.kind !== 'object')
      continue;
    const u = conn.from.objectId;
    const v = conn.destination.objectId;
    if (!eligible.has(u) || !eligible.has(v)) continue;
    if (!conn.sourceRefs.every((ref) => qualifyRef(ref) !== 'false')) continue;
    const est = estimateConnectionTravel(conn, profile, { blockedConnectionIds: blocked });
    if (
      est.passable !== 'true' ||
      est.durationQualification !== 'resolved' ||
      est.hours === undefined
    )
      continue;
    addArc(u, v, est.hours);
    if (conn.direction === 'bidirectional') addArc(v, u, est.hours);
  }
  const distances = eligible.has(input.capitalObjectId)
    ? allTargetsDijkstra(input.capitalObjectId, adj)
    : new Map<string, number>();
  const nodes: ControlRadiusNodeReport[] = [];
  const overstretchedNodeIds: string[] = [];
  const unreachableNodeIds: string[] = [];
  for (const objectId of [...eligible.keys()].sort((a, b) => a.localeCompare(b))) {
    const title = eligible.get(objectId) ?? objectId;
    const h = distances.get(objectId);
    if (h === undefined) {
      unreachableNodeIds.push(objectId);
      nodes.push({ objectId, title, controlStrength: 0, isFrontierOverstretched: false });
      continue;
    }
    const responseDays = round4(h / hpd);
    const controlStrength = round4(clamp(Math.pow(0.5, responseDays / halfLife), 0, 1));
    const isFrontierOverstretched = objectId !== input.capitalObjectId && responseDays > maxDays;
    if (isFrontierOverstretched) overstretchedNodeIds.push(objectId);
    nodes.push({ objectId, title, responseDays, controlStrength, isFrontierOverstretched });
  }
  const softHint =
    overstretchedNodeIds.length > 0
      ? shorten(`辖内${overstretchedNodeIds.length}处据点超出${round4(maxDays)}天控域，鞭长莫及`)
      : unreachableNodeIds.length > 0
        ? shorten(`辖内${unreachableNodeIds.length}处据点与核心失联，响应待核`)
        : undefined;
  return {
    capitalObjectId: input.capitalObjectId,
    maxEffectiveDays: maxDays,
    nodes,
    overstretchedNodeIds,
    unreachableNodeIds,
    ...(softHint ? { softHint } : {}),
  };
}

export interface FlowTransferInput {
  availableAmount: number;
  requestedAmount: number;
  travelDays: number;
  dailyLossRate: number;
  minReserve?: number;
  model?: 'compound' | 'linear';
}
export interface FlowTransferResult {
  dispatched: number;
  delivered: number;
  lostInTransit: number;
  senderRemaining: number;
  effectiveRetentionRatio: number;
  softHint?: string;
}

export function flowTransferWithLoss(input: FlowTransferInput): FlowTransferResult {
  const available = nonNeg(input.availableAmount);
  const reserve = clamp(nonNeg(input.minReserve), 0, available);
  const requested = nonNeg(input.requestedAmount);
  const dispatched = clamp(requested, 0, available - reserve);
  const senderRemaining = available - dispatched;
  const days = nonNeg(input.travelDays);
  const rate = clamp(nonNeg(input.dailyLossRate), 0, 1);
  const retention =
    input.model === 'linear' ? clamp(1 - rate * days, 0, 1) : clamp(Math.pow(1 - rate, days), 0, 1);
  const delivered = dispatched * retention;
  const lostInTransit = dispatched - delivered;
  const lossPct = dispatched > 0 ? Math.round((lostInTransit / dispatched) * 100) : 0;
  const softHint =
    dispatched > 0 && lossPct >= 30
      ? shorten(`补给在途折损达${lossPct}%，实抵仅${100 - lossPct}%`)
      : dispatched < requested && requested > 0
        ? shorten('库存触及保留底线，仅能部分调拨')
        : undefined;
  return {
    dispatched,
    delivered,
    lostInTransit,
    senderRemaining,
    effectiveRetentionRatio: retention,
    ...(softHint ? { softHint } : {}),
  };
}

export interface ResourceClaim {
  claimantId: string;
  requested: number;
  priority?: number;
}
export interface ContestedResourcePoolInput {
  poolTotal: number;
  claims: readonly ResourceClaim[];
  allocationPolicy?: 'proportional' | 'priority_waterfall';
}
export interface ContestedResourceAllocation {
  claimantId: string;
  requested: number;
  allocated: number;
  shortfall: number;
  satisfactionRatio: number;
}
export interface ContestedResourcePoolResult {
  poolTotal: number;
  totalRequested: number;
  totalAllocated: number;
  remainingPool: number;
  contested: boolean;
  allocations: ContestedResourceAllocation[];
  softHint?: string;
}

export function contestedResourcePool(
  input: ContestedResourcePoolInput,
): ContestedResourcePoolResult {
  const poolTotal = nonNeg(input.poolTotal);
  const normalized = input.claims.map((c, idx) => ({
    claimantId: c.claimantId,
    requested: nonNeg(c.requested),
    priority: typeof c.priority === 'number' && Number.isFinite(c.priority) ? c.priority : 0,
    idx,
  }));
  const totalRequested = normalized.reduce((acc, c) => acc + c.requested, 0);
  const contested = totalRequested > poolTotal && poolTotal >= 0;
  const allocatedByIdx = new Array<number>(normalized.length).fill(0);
  if (!contested || totalRequested === 0) {
    for (const c of normalized) allocatedByIdx[c.idx] = c.requested;
  } else if (input.allocationPolicy === 'priority_waterfall') {
    let left = poolTotal;
    const ordered = [...normalized].sort(
      (a, b) =>
        b.priority - a.priority || a.claimantId.localeCompare(b.claimantId) || a.idx - b.idx,
    );
    for (const c of ordered) {
      const take = Math.min(c.requested, left);
      allocatedByIdx[c.idx] = take;
      left = Math.max(0, left - take);
    }
  } else {
    const ratio = poolTotal / totalRequested;
    let assigned = 0;
    for (let i = 0; i < normalized.length; i += 1) {
      const share = Math.min(normalized[i]!.requested, normalized[i]!.requested * ratio);
      allocatedByIdx[i] = share;
      assigned += share;
    }
    const drift = poolTotal - assigned;
    if (Math.abs(drift) > 1e-12 && normalized.length > 0) {
      const target = normalized.reduce(
        (b, c, i) =>
          c.requested - allocatedByIdx[i]! > normalized[b]!.requested - allocatedByIdx[b]! ? i : b,
        0,
      );
      allocatedByIdx[target] = clamp(
        allocatedByIdx[target]! + drift,
        0,
        normalized[target]!.requested,
      );
    }
  }
  let totalAllocated = 0;
  const allocations: ContestedResourceAllocation[] = normalized.map((c) => {
    const allocated = allocatedByIdx[c.idx]!;
    totalAllocated += allocated;
    return {
      claimantId: c.claimantId,
      requested: c.requested,
      allocated,
      shortfall: Math.max(0, c.requested - allocated),
      satisfactionRatio: c.requested > 0 ? clamp(allocated / c.requested, 0, 1) : 1,
    };
  });
  const remainingPool = Math.max(0, poolTotal - totalAllocated);
  const softHint = contested
    ? shorten(
        `${normalized.length}方竞逐有限资源，总缺口约${round4(totalRequested - totalAllocated)}`,
      )
    : undefined;
  return {
    poolTotal,
    totalRequested,
    totalAllocated,
    remainingPool,
    contested,
    allocations,
    ...(softHint ? { softHint } : {}),
  };
}
