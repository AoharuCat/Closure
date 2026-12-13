import {
  CAUSAL_RIPPLE_CHANNEL_FACTORS,
  CAUSAL_RIPPLE_FALLBACK_DISTANCE_DAYS,
  causalRippleSchema,
  worldSimAtlasOverlaySchema,
  worldSimPatchSchema,
  type CausalRipple,
  type CausalRippleChannelKind,
  type CausalRippleConsequenceKind,
  type CausalRippleMagnitude,
  type WorldSimAtlasOverlay,
  type WorldSimPatch,
} from '@closure/shared-contracts';
import {
  STANDARD_TRAVEL_SPEED_PROFILES,
  estimateConnectionTravel,
  quantityToHours,
  type AtlasWorkspace,
  type Connection,
  type SpatialObject,
  type TravelSpeedProfile,
} from '@closure/shared-contracts/atlas';

export type FallbackDistanceTier = keyof typeof CAUSAL_RIPPLE_FALLBACK_DISTANCE_DAYS;

export interface CausalRippleSeed {
  rippleId?: string;
  originNodeId?: string;
  targetNodeId?: string;
  targetNodeIds?: readonly string[];
  originEventSummary: string;
  magnitude?: CausalRippleMagnitude;
  channelKind: CausalRippleChannelKind;
  departStoryTimeDays?: number;
  targetActorIds?: readonly string[];
  expectedConsequenceKind: CausalRippleConsequenceKind;
  consequenceSummary?: string;
  /** 无 Atlas 或节点未入图时的逻辑距离档（默认 adjacent_region = 3d）。 */
  fallbackDistanceTier?: FallbackDistanceTier;
  /** 无 Atlas 降级模式下的封锁倍率（默认 1.0）。 */
  fallbackBlockadeFactor?: number;
  /** 可选来源角色 ID（供 Step 1 认知审核溯源）。 */
  sourceActorId?: string;
  /** 可选触发依据事实 ID 列表（供 Step 1 认知隔离硬检）。 */
  evidenceFactIds?: readonly string[];
}

export interface RippleEdgeArc {
  toNodeId: string;
  connectionId: string;
  baseDays: number;
  blockadeFactor: number;
  effectiveDays: number;
}

export interface RipplePropagationGraph {
  nodeIds: Set<string>;
  adjacency: Map<string, RippleEdgeArc[]>;
  blockedConnectionIds: Set<string>;
}

export interface RipplePathResult {
  reachable: boolean;
  travelDays: number;
  pathNodeIds: string[];
  pathConnectionIds: string[];
  usedFallback: boolean;
  blockedByOverlay: boolean;
}

export interface RippleCognitionUnlock {
  rippleId: string;
  actorId: string;
  factId: string;
  fieldKey: string;
  summary: string;
  arrivedStoryTimeDays: number;
  originNodeId?: string;
  targetNodeId?: string;
}

export interface PropagateCausalRipplesInput {
  projectId: string;
  simTickId: string;
  currentStoryTimeDays: number;
  currentStoryTime?: number;
  asOfEpisodeId?: string;
  atlasWorkspace?: AtlasWorkspace | null;
  atlasOverlays?: readonly WorldSimAtlasOverlay[];
  existingRipples: readonly CausalRipple[];
  newSeeds: readonly CausalRippleSeed[];
  /** 活跃 S/A 角色驻地映射（actorId -> atlasNodeId），用于按节点定位目标与到点解锁。 */
  actorLocationNodeIds?: Readonly<Record<string, string>>;
  /** 可选章节顺序表（用于估算 estimatedArrivalEpisodeId）。 */
  episodeOrderIds?: readonly string[];
  /** 每章估算故事天数（默认 1 天）。 */
  estimatedDaysPerEpisode?: number;
  nowIso?: () => string;
  createId?: (prefix: string) => string;
}

export interface PropagateCausalRipplesResult {
  /** 新创建或状态推进的涟漪列表（含 in_transit 与刚转为 arrived）。 */
  updatedRipples: CausalRipple[];
  /** 本轮新转为 arrived 的涟漪（仅状态跃迁项，防重复解锁）。 */
  newlyArrivedRipples: CausalRipple[];
  /** 到点解锁的目标人物认知记录。 */
  cognitionUnlocks: RippleCognitionUnlock[];
  /** 对应的暗流层认知补丁（axis='cognitive'）。 */
  cognitionPatches: WorldSimPatch[];
  /** 对应的 Atlas 暗流涟漪叠层（只读叠层，绝不修改作者底图）。 */
  atlasOverlays: WorldSimAtlasOverlay[];
  /** 每条新种子对应的最短路计算诊断（供测试与调试观测）。 */
  pathDiagnostics: Array<{
    rippleId: string;
    originNodeId?: string;
    targetNodeId?: string;
    channelKind: CausalRippleChannelKind;
    path: RipplePathResult;
    sourceActorId?: string;
    evidenceFactIds?: string[];
  }>;
}

const DEFAULT_FALLBACK_HOP_DAYS = 1.0;
const BLOCKED_BESIEGED_PENALTY_MULTIPLIER = 3.0;
const BLOCKED_SLOWED_PENALTY_MULTIPLIER = 1.5;
const SIGNAL_BLOCK_LABEL_PATTERN = /禁制|阻断|屏蔽|绝灵|jam|anti.?magic|signal.?block/i;

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function isEligibleAtlasEntity(adoption: string): boolean {
  return adoption === 'adopted' || adoption === 'story_change';
}

function isSignalJammedEntity(
  entity: SpatialObject | Connection | undefined,
  overlay: WorldSimAtlasOverlay | undefined,
): boolean {
  if (entity && 'properties' in entity && entity.properties) {
    if (entity.properties.signalBlocked === true || entity.properties.antiMagicBarrier === true) {
      return true;
    }
  }
  if (overlay?.label && SIGNAL_BLOCK_LABEL_PATTERN.test(overlay.label)) {
    return true;
  }
  return false;
}

function buildTravelProfileForChannel(channelKind: CausalRippleChannelKind): TravelSpeedProfile {
  if (channelKind === 'instant_magical') {
    return {
      ...STANDARD_TRAVEL_SPEED_PROFILES.mortal_foot,
      profileId: 'ripple_instant_magical',
      label: '传讯法阵/灵网',
      allowTeleport: true,
      passageMultipliers: {
        ...STANDARD_TRAVEL_SPEED_PROFILES.mortal_foot.passageMultipliers,
        teleport: Number.POSITIVE_INFINITY,
        portal: Number.POSITIVE_INFINITY,
      },
    };
  }
  return STANDARD_TRAVEL_SPEED_PROFILES.mortal_foot;
}

function estimateBaseConnectionDays(
  connection: Connection,
  channelKind: CausalRippleChannelKind,
): { passable: boolean; baseDays: number } {
  // 显式 duration 优先（不论通道种类，先还原为物理基础天数，再乘以 channelFactor）。
  const explicitHours = quantityToHours(connection.duration);
  if (explicitHours !== undefined) {
    return { passable: true, baseDays: Math.max(0, explicitHours / 24) };
  }

  const profile = buildTravelProfileForChannel(channelKind);
  const estimate = estimateConnectionTravel(connection, profile);
  if (estimate.passable === 'false') {
    return { passable: false, baseDays: Number.POSITIVE_INFINITY };
  }
  if (estimate.durationQualification === 'resolved' && estimate.hours !== undefined) {
    return { passable: true, baseDays: Math.max(0, estimate.hours / 24) };
  }

  // 回退检查 cost 是否表达时间量纲
  const costHours = quantityToHours(connection.cost);
  if (costHours !== undefined) {
    return { passable: true, baseDays: Math.max(0, costHours / 24) };
  }

  // 无显式距离/耗时的纯拓扑连边：以 1 天/跳作确定性基线
  return { passable: true, baseDays: DEFAULT_FALLBACK_HOP_DAYS };
}

function resolveOverlayBlockade(
  connection: Connection,
  fromNode: SpatialObject | undefined,
  toNode: SpatialObject | undefined,
  overlays: readonly WorldSimAtlasOverlay[],
  channelKind: CausalRippleChannelKind,
): { blocked: boolean; multiplier: number } {
  const relevant = overlays.filter((ov) => {
    if (ov.status !== 'active' || ov.kind !== 'route_blockade') return false;
    if (ov.atlasConnectionId && ov.atlasConnectionId === connection.connectionId) return true;
    if (
      ov.atlasNodeId &&
      (ov.atlasNodeId === connection.from.objectId ||
        (connection.destination.kind === 'object' &&
          ov.atlasNodeId === connection.destination.objectId))
    ) {
      return true;
    }
    return false;
  });

  if (channelKind === 'instant_magical') {
    // 灵网/玉简仅受显式禁制或信号屏蔽拦截
    const jammed =
      isSignalJammedEntity(fromNode, undefined) ||
      isSignalJammedEntity(toNode, undefined) ||
      relevant.some((ov) => isSignalJammedEntity(undefined, ov));
    if (jammed) {
      return { blocked: true, multiplier: Number.POSITIVE_INFINITY };
    }
    return { blocked: false, multiplier: 1.0 };
  }

  let multiplier = 1.0;
  for (const ov of relevant) {
    if (ov.routeCondition === 'besieged_closed') {
      if (channelKind === 'heavy_logistics') {
        return { blocked: true, multiplier: Number.POSITIVE_INFINITY };
      }
      multiplier = Math.max(
        multiplier,
        ov.durationMultiplier !== undefined &&
          Number.isFinite(ov.durationMultiplier) &&
          ov.durationMultiplier > 0
          ? ov.durationMultiplier
          : BLOCKED_BESIEGED_PENALTY_MULTIPLIER,
      );
    } else if (ov.routeCondition === 'slowed') {
      multiplier = Math.max(
        multiplier,
        ov.durationMultiplier !== undefined &&
          Number.isFinite(ov.durationMultiplier) &&
          ov.durationMultiplier > 0
          ? ov.durationMultiplier
          : BLOCKED_SLOWED_PENALTY_MULTIPLIER,
      );
    } else if (
      ov.durationMultiplier !== undefined &&
      Number.isFinite(ov.durationMultiplier) &&
      ov.durationMultiplier > 0
    ) {
      multiplier = Math.max(multiplier, ov.durationMultiplier);
    }
  }

  return { blocked: false, multiplier };
}

/**
 * 基于 Atlas `SpatialObject` + `Connection` 与暗流封锁叠层构建带权有向图。
 * 纯函数，绝不修改输入 AtlasWorkspace。
 */
export function buildRipplePropagationGraph(
  atlasWorkspace: AtlasWorkspace,
  channelKind: CausalRippleChannelKind,
  atlasOverlays: readonly WorldSimAtlasOverlay[] = [],
): RipplePropagationGraph {
  const channelFactor = CAUSAL_RIPPLE_CHANNEL_FACTORS[channelKind];
  const nodeIds = new Set<string>();
  const adjacency = new Map<string, RippleEdgeArc[]>();
  const blockedConnectionIds = new Set<string>();

  for (const obj of Object.values(atlasWorkspace.objects)) {
    if (isEligibleAtlasEntity(obj.adoption)) {
      nodeIds.add(obj.objectId);
    }
  }

  const connections = Object.values(atlasWorkspace.connections)
    .filter((c) => isEligibleAtlasEntity(c.adoption))
    .sort((a, b) => a.connectionId.localeCompare(b.connectionId));

  const addArc = (fromId: string, arc: RippleEdgeArc) => {
    const list = adjacency.get(fromId);
    if (list) list.push(arc);
    else adjacency.set(fromId, [arc]);
  };

  for (const c of connections) {
    if (c.destination.kind !== 'object') continue;
    const fromId = c.from.objectId;
    const toId = c.destination.objectId;
    if (!nodeIds.has(fromId) || !nodeIds.has(toId)) continue;

    if (c.condition?.kind === 'constant' && c.condition.value === 'false') {
      blockedConnectionIds.add(c.connectionId);
      continue;
    }

    const fromNode = atlasWorkspace.objects[fromId];
    const toNode = atlasWorkspace.objects[toId];
    const blockade = resolveOverlayBlockade(c, fromNode, toNode, atlasOverlays, channelKind);
    if (blockade.blocked) {
      blockedConnectionIds.add(c.connectionId);
      continue;
    }

    const base = estimateBaseConnectionDays(c, channelKind);
    if (!base.passable || !Number.isFinite(base.baseDays)) {
      blockedConnectionIds.add(c.connectionId);
      continue;
    }

    const effectiveDays = round4(Math.max(0, base.baseDays * channelFactor * blockade.multiplier));
    addArc(fromId, {
      toNodeId: toId,
      connectionId: c.connectionId,
      baseDays: base.baseDays,
      blockadeFactor: blockade.multiplier,
      effectiveDays,
    });
    if (c.direction === 'bidirectional') {
      addArc(toId, {
        toNodeId: fromId,
        connectionId: c.connectionId,
        baseDays: base.baseDays,
        blockadeFactor: blockade.multiplier,
        effectiveDays,
      });
    }
  }

  return { nodeIds, adjacency, blockedConnectionIds };
}

/**
 * 纯代码确定性单源 Dijkstra（二叉最小堆），计算 originNodeId 到 targetNodeId 的最短情报扩散天数。
 */
export function runRippleDijkstra(
  graph: RipplePropagationGraph,
  originNodeId: string,
  targetNodeId: string,
): RipplePathResult {
  if (!graph.nodeIds.has(originNodeId) || !graph.nodeIds.has(targetNodeId)) {
    return {
      reachable: false,
      travelDays: Number.POSITIVE_INFINITY,
      pathNodeIds: [],
      pathConnectionIds: [],
      usedFallback: false,
      blockedByOverlay: false,
    };
  }
  if (originNodeId === targetNodeId) {
    return {
      reachable: true,
      travelDays: 0,
      pathNodeIds: [originNodeId],
      pathConnectionIds: [],
      usedFallback: false,
      blockedByOverlay: false,
    };
  }

  const dist = new Map<string, number>([[originNodeId, 0]]);
  const prev = new Map<string, { nodeId: string; connectionId: string }>();
  const heap: Array<{ nodeId: string; distance: number; serial: number }> = [];
  let serial = 0;

  const less = (a: (typeof heap)[number], b: (typeof heap)[number]) =>
    a.distance < b.distance || (a.distance === b.distance && a.serial < b.serial);

  const push = (nodeId: string, distance: number) => {
    const item = { nodeId, distance, serial: serial++ };
    heap.push(item);
    let idx = heap.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (!less(item, heap[parent]!)) break;
      heap[idx] = heap[parent]!;
      idx = parent;
    }
    heap[idx] = item;
  };

  const pop = () => {
    const top = heap[0]!;
    const tail = heap.pop()!;
    if (heap.length > 0) {
      let idx = 0;
      while (idx * 2 + 1 < heap.length) {
        let child = idx * 2 + 1;
        if (child + 1 < heap.length && less(heap[child + 1]!, heap[child]!)) {
          child += 1;
        }
        if (!less(heap[child]!, tail)) break;
        heap[idx] = heap[child]!;
        idx = child;
      }
      heap[idx] = tail;
    }
    return top;
  };

  push(originNodeId, 0);

  while (heap.length > 0) {
    const current = pop();
    const bestKnown = dist.get(current.nodeId);
    if (bestKnown === undefined || current.distance > bestKnown) continue;
    if (current.nodeId === targetNodeId) {
      const pathNodeIds: string[] = [targetNodeId];
      const pathConnectionIds: string[] = [];
      let cursor = targetNodeId;
      while (cursor !== originNodeId) {
        const step = prev.get(cursor);
        if (!step) break;
        pathNodeIds.push(step.nodeId);
        pathConnectionIds.push(step.connectionId);
        cursor = step.nodeId;
      }
      pathNodeIds.reverse();
      pathConnectionIds.reverse();
      return {
        reachable: true,
        travelDays: round4(current.distance),
        pathNodeIds,
        pathConnectionIds,
        usedFallback: false,
        blockedByOverlay: false,
      };
    }

    for (const arc of graph.adjacency.get(current.nodeId) ?? []) {
      const nextDist = current.distance + arc.effectiveDays;
      if (!Number.isFinite(nextDist)) continue;
      if (nextDist < (dist.get(arc.toNodeId) ?? Number.POSITIVE_INFINITY)) {
        dist.set(arc.toNodeId, nextDist);
        prev.set(arc.toNodeId, { nodeId: current.nodeId, connectionId: arc.connectionId });
        push(arc.toNodeId, nextDist);
      }
    }
  }

  return {
    reachable: false,
    travelDays: Number.POSITIVE_INFINITY,
    pathNodeIds: [],
    pathConnectionIds: [],
    usedFallback: false,
    blockedByOverlay: graph.blockedConnectionIds.size > 0,
  };
}

/**
 * 计算单条涟漪的传播耗时：优先使用 Atlas Dijkstra，无 Atlas 或端点未入图时按 0.5d/3d/10d/30d 降级。
 */
export function computeCausalRippleTravelDays(input: {
  atlasWorkspace?: AtlasWorkspace | null;
  atlasOverlays?: readonly WorldSimAtlasOverlay[];
  originNodeId?: string;
  targetNodeId?: string;
  channelKind: CausalRippleChannelKind;
  fallbackDistanceTier?: FallbackDistanceTier;
  fallbackBlockadeFactor?: number;
}): RipplePathResult {
  const channelFactor = CAUSAL_RIPPLE_CHANNEL_FACTORS[input.channelKind];

  if (
    input.atlasWorkspace &&
    input.originNodeId &&
    input.targetNodeId &&
    Object.keys(input.atlasWorkspace.objects).length > 0
  ) {
    const graph = buildRipplePropagationGraph(
      input.atlasWorkspace,
      input.channelKind,
      input.atlasOverlays ?? [],
    );
    if (graph.nodeIds.has(input.originNodeId) && graph.nodeIds.has(input.targetNodeId)) {
      return runRippleDijkstra(graph, input.originNodeId, input.targetNodeId);
    }
  }

  const tier: FallbackDistanceTier = input.fallbackDistanceTier ?? 'adjacent_region';
  const baseDays = CAUSAL_RIPPLE_FALLBACK_DISTANCE_DAYS[tier];
  const blockadeFactor =
    input.fallbackBlockadeFactor !== undefined &&
    Number.isFinite(input.fallbackBlockadeFactor) &&
    input.fallbackBlockadeFactor > 0
      ? input.fallbackBlockadeFactor
      : 1.0;

  return {
    reachable: true,
    travelDays: round4(baseDays * channelFactor * blockadeFactor),
    pathNodeIds: [
      ...(input.originNodeId ? [input.originNodeId] : []),
      ...(input.targetNodeId && input.targetNodeId !== input.originNodeId
        ? [input.targetNodeId]
        : []),
    ],
    pathConnectionIds: [],
    usedFallback: true,
    blockedByOverlay: false,
  };
}

function estimateArrivalEpisodeId(
  travelDays: number,
  asOfEpisodeId: string | undefined,
  episodeOrderIds: readonly string[] | undefined,
  estimatedDaysPerEpisode: number,
): string | undefined {
  if (!asOfEpisodeId || !episodeOrderIds || episodeOrderIds.length === 0) return undefined;
  const idx = episodeOrderIds.indexOf(asOfEpisodeId);
  if (idx < 0) return undefined;
  const safeDaysPerEp = estimatedDaysPerEpisode > 0 ? estimatedDaysPerEpisode : 1;
  const offset = Math.max(0, Math.ceil(travelDays / safeDaysPerEp));
  const targetIdx = Math.min(episodeOrderIds.length - 1, idx + offset);
  return episodeOrderIds[targetIdx];
}

function resolveActorsAtTarget(
  ripple: Pick<CausalRipple, 'targetActorIds' | 'targetNodeId'>,
  actorLocationNodeIds?: Readonly<Record<string, string>>,
): string[] {
  const result = new Set<string>(ripple.targetActorIds ?? []);
  if (ripple.targetNodeId && actorLocationNodeIds) {
    for (const [actorId, nodeId] of Object.entries(actorLocationNodeIds)) {
      if (nodeId === ripple.targetNodeId) {
        result.add(actorId);
      }
    }
  }
  return [...result].sort();
}

/**
 * 驱动三核心入口：
 * 1. 为新发射的涟漪种子运行 Dijkstra 计算 `etaStoryTimeDays`；
 * 2. 推进既有 `in_transit` 涟漪，仅在 `currentStoryTimeDays >= etaStoryTimeDays` 时转为 `arrived`；
 * 3. 仅对本轮新抵达（`arrived`）的涟漪生成目标棋手认知解锁补丁。
 */
export function propagateCausalRipples(
  input: PropagateCausalRipplesInput,
): PropagateCausalRipplesResult {
  const nowIso = input.nowIso ?? (() => new Date().toISOString());
  const timestamp = nowIso();
  let seq = 0;
  const createId = input.createId ?? ((prefix: string) => `${prefix}_${input.simTickId}_${++seq}`);
  const daysPerEpisode = input.estimatedDaysPerEpisode ?? 1;

  const updatedRipples: CausalRipple[] = [];
  const newlyArrivedRipples: CausalRipple[] = [];
  const cognitionUnlocks: RippleCognitionUnlock[] = [];
  const cognitionPatches: WorldSimPatch[] = [];
  const atlasOverlays: WorldSimAtlasOverlay[] = [];
  const pathDiagnostics: PropagateCausalRipplesResult['pathDiagnostics'] = [];

  const emitArrivalUnlocks = (ripple: CausalRipple) => {
    const targetActors = resolveActorsAtTarget(ripple, input.actorLocationNodeIds);
    const factId = `ripple:${ripple.rippleId}`;
    const fieldKey = `/knows/ripple_${ripple.rippleId}`;
    for (const actorId of targetActors) {
      cognitionUnlocks.push({
        rippleId: ripple.rippleId,
        actorId,
        factId,
        fieldKey,
        summary: ripple.originEventSummary,
        arrivedStoryTimeDays: input.currentStoryTimeDays,
        ...(ripple.originNodeId ? { originNodeId: ripple.originNodeId } : {}),
        ...(ripple.targetNodeId ? { targetNodeId: ripple.targetNodeId } : {}),
      });
      cognitionPatches.push(
        worldSimPatchSchema.parse({
          simPatchId: createId('sp_cog'),
          projectId: input.projectId,
          simTickId: input.simTickId,
          subjectId: actorId,
          axis: 'cognitive',
          fieldKey,
          value: {
            status: 'true',
            rippleId: ripple.rippleId,
            originEventSummary: ripple.originEventSummary,
            expectedConsequenceKind: ripple.expectedConsequenceKind,
            arrivedStoryTimeDays: input.currentStoryTimeDays,
          },
          summary: `经${ripple.channelKind}渠道抵达情报：${ripple.originEventSummary}`,
          storyTimeDays: input.currentStoryTimeDays,
          ...(input.currentStoryTime !== undefined ? { storyTime: input.currentStoryTime } : {}),
          ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
          status: 'active',
          createdAt: timestamp,
        }),
      );
    }
  };

  // 1. 推进既有在途涟漪（尊重作者延后/忽略状态，绝不强行投递）
  for (const existing of input.existingRipples) {
    if (existing.status !== 'in_transit') continue;
    if (input.currentStoryTimeDays >= existing.etaStoryTimeDays) {
      const arrived = causalRippleSchema.parse({
        ...existing,
        status: 'arrived',
      });
      updatedRipples.push(arrived);
      newlyArrivedRipples.push(arrived);
      emitArrivalUnlocks(arrived);
    }
  }

  // 2. 为本轮新发射的种子计算 Dijkstra 延迟并入队
  for (const seed of input.newSeeds) {
    const departDays = seed.departStoryTimeDays ?? input.currentStoryTimeDays;
    const explicitTargets: Array<{ targetNodeId?: string; targetActorIds?: string[] }> = [];

    if (seed.targetNodeIds && seed.targetNodeIds.length > 0) {
      for (const nodeId of seed.targetNodeIds) {
        const actorsAtNode = seed.targetActorIds?.filter(
          (aid) => !input.actorLocationNodeIds?.[aid] || input.actorLocationNodeIds[aid] === nodeId,
        );
        explicitTargets.push({
          targetNodeId: nodeId,
          ...(actorsAtNode && actorsAtNode.length > 0 ? { targetActorIds: actorsAtNode } : {}),
        });
      }
    } else if (seed.targetNodeId) {
      explicitTargets.push({
        targetNodeId: seed.targetNodeId,
        ...(seed.targetActorIds && seed.targetActorIds.length > 0
          ? { targetActorIds: [...seed.targetActorIds] }
          : {}),
      });
    } else if (seed.targetActorIds && seed.targetActorIds.length > 0) {
      // 按目标角色驻地分组（无驻地映射则合为单一无节点组走逻辑距离降级）
      const byNode = new Map<string, string[]>();
      const unmapped: string[] = [];
      for (const actorId of seed.targetActorIds) {
        const nodeId = input.actorLocationNodeIds?.[actorId];
        if (nodeId) {
          const list = byNode.get(nodeId) ?? [];
          list.push(actorId);
          byNode.set(nodeId, list);
        } else {
          unmapped.push(actorId);
        }
      }
      for (const [nodeId, actorIds] of byNode) {
        explicitTargets.push({ targetNodeId: nodeId, targetActorIds: actorIds });
      }
      if (unmapped.length > 0) {
        explicitTargets.push({ targetActorIds: unmapped });
      }
    } else {
      explicitTargets.push({});
    }

    for (let idx = 0; idx < explicitTargets.length; idx++) {
      const target = explicitTargets[idx]!;
      const rippleId =
        seed.rippleId && explicitTargets.length === 1
          ? seed.rippleId
          : seed.rippleId
            ? `${seed.rippleId}_${idx + 1}`
            : createId('ripple');

      const path = computeCausalRippleTravelDays({
        atlasWorkspace: input.atlasWorkspace,
        atlasOverlays: input.atlasOverlays,
        originNodeId: seed.originNodeId,
        targetNodeId: target.targetNodeId,
        channelKind: seed.channelKind,
        fallbackDistanceTier: seed.fallbackDistanceTier,
        fallbackBlockadeFactor: seed.fallbackBlockadeFactor,
      });

      pathDiagnostics.push({
        rippleId,
        originNodeId: seed.originNodeId,
        targetNodeId: target.targetNodeId,
        channelKind: seed.channelKind,
        path,
        ...(seed.sourceActorId ? { sourceActorId: seed.sourceActorId } : {}),
        ...(seed.evidenceFactIds && seed.evidenceFactIds.length > 0
          ? { evidenceFactIds: [...seed.evidenceFactIds] }
          : {}),
      });

      const isBlockedUnreachable = !path.reachable;
      // 被封锁彻底不可达时：置高延迟保底（有限数值，保持 in_transit，绝不瞬间抵达或产 Infinity 坏 JSON）
      const effectiveTravelDays = isBlockedUnreachable
        ? round4(
            CAUSAL_RIPPLE_FALLBACK_DISTANCE_DAYS.remote_realm *
              CAUSAL_RIPPLE_CHANNEL_FACTORS[seed.channelKind] *
              4,
          )
        : path.travelDays;
      const etaStoryTimeDays = round4(departDays + effectiveTravelDays);
      const arrivedNow = !isBlockedUnreachable && input.currentStoryTimeDays >= etaStoryTimeDays;
      const estEpisode = estimateArrivalEpisodeId(
        effectiveTravelDays,
        input.asOfEpisodeId,
        input.episodeOrderIds,
        daysPerEpisode,
      );

      const consequenceNote = isBlockedUnreachable
        ? `${seed.consequenceSummary ? `${seed.consequenceSummary}（` : ''}受封锁阻隔暂难通达${seed.consequenceSummary ? '）' : ''}`
        : seed.consequenceSummary;

      const ripple = causalRippleSchema.parse({
        rippleId,
        projectId: input.projectId,
        simTickId: input.simTickId,
        ...(seed.originNodeId ? { originNodeId: seed.originNodeId } : {}),
        ...(target.targetNodeId ? { targetNodeId: target.targetNodeId } : {}),
        originEventSummary: seed.originEventSummary,
        ...(seed.magnitude ? { magnitude: seed.magnitude } : {}),
        channelKind: seed.channelKind,
        departStoryTimeDays: departDays,
        etaStoryTimeDays,
        ...(estEpisode ? { estimatedArrivalEpisodeId: estEpisode } : {}),
        ...(target.targetActorIds && target.targetActorIds.length > 0
          ? { targetActorIds: target.targetActorIds }
          : {}),
        expectedConsequenceKind: seed.expectedConsequenceKind,
        ...(consequenceNote ? { consequenceSummary: consequenceNote } : {}),
        status: arrivedNow ? 'arrived' : 'in_transit',
        createdAt: timestamp,
      });

      updatedRipples.push(ripple);
      if (arrivedNow) {
        newlyArrivedRipples.push(ripple);
        emitArrivalUnlocks(ripple);
      }

      if (ripple.targetNodeId || ripple.originNodeId) {
        atlasOverlays.push(
          worldSimAtlasOverlaySchema.parse({
            overlayId: createId('aov_ripple'),
            projectId: input.projectId,
            simTickId: input.simTickId,
            kind: 'ripple_front',
            atlasNodeId: ripple.targetNodeId ?? ripple.originNodeId,
            label: `${arrivedNow ? '已抵达' : '扩散中'} · ${ripple.originEventSummary.slice(0, 32)}`,
            status: 'active',
            updatedAt: timestamp,
          }),
        );
      }
    }
  }

  return {
    updatedRipples,
    newlyArrivedRipples,
    cognitionUnlocks,
    cognitionPatches,
    atlasOverlays,
    pathDiagnostics,
  };
}
