/**
 * Zero-LLM, non-blocking geopolitics/logistics soft hints for WorldSim v2 and precheck.
 * Literary and narrative freedom always comes first: errors degrade silently to `[]`,
 * and every hint is capped at `<= 40` characters for the existing 900-char collision funnel.
 */
import type {
  FactionWorldClock,
  UndercurrentCollisionItem,
  WorldSimAtlasOverlay,
} from '@closure/shared-contracts';
import {
  computeChokepointDetourDays,
  computeControlRadius,
  contestedResourcePool,
  flowTransferWithLoss,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';

export const MAX_GEO_LOGISTICS_SOFT_HINT_CHARS = 40;

export interface GeoLogisticsSoftHint {
  hintId: string;
  kind: 'chokepoint_detour' | 'control_radius' | 'logistics_loss' | 'resource_contest';
  text: string;
  relatedClockId?: string;
  relatedNodeId?: string;
}

export function formatGeoLogisticsSoftHint(
  raw: string,
  maxChars = MAX_GEO_LOGISTICS_SOFT_HINT_CHARS,
): string {
  const limit = Math.max(4, Math.floor(maxChars));
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1)}…`;
}

export function deriveFactionClockGeoHints(input: {
  clock: FactionWorldClock;
  atlasWorkspace?: AtlasWorkspace | null;
  blockedConnectionIds?: readonly string[];
}): GeoLogisticsSoftHint[] {
  try {
    const { clock, atlasWorkspace } = input;
    if (!clock || !atlasWorkspace) return [];
    const total = Math.max(1, clock.segmentsTotal || 1);
    const pressure = Math.min(100, Math.round((clock.segmentsFilled / total) * 100));
    const affectedNodes = (clock.affectedAtlasNodeIds ?? []).filter(
      (id) => typeof id === 'string' && id in atlasWorkspace.objects,
    );
    if (affectedNodes.length === 0 || pressure < 75) return [];

    const hints: GeoLogisticsSoftHint[] = [];
    const blockedConnectionIds = input.blockedConnectionIds ?? [];

    // 1. Chokepoint detour check when route blockade overlays exist
    if (
      affectedNodes.length >= 2 &&
      (blockedConnectionIds.length > 0 || affectedNodes.length >= 3)
    ) {
      const detour = computeChokepointDetourDays({
        workspace: atlasWorkspace,
        fromObjectId: affectedNodes[0]!,
        toObjectId: affectedNodes[affectedNodes.length - 1]!,
        blockedConnectionIds,
        blockedNodeIds: affectedNodes.length >= 3 ? [affectedNodes[1]!] : undefined,
        speedProfile: 'mortal_foot',
      });
      if (
        (detour.status === 'detour_available' || detour.status === 'cut_off') &&
        detour.softHint
      ) {
        hints.push({
          hintId: `geo_detour_${clock.clockId}`,
          kind: 'chokepoint_detour',
          text: formatGeoLogisticsSoftHint(detour.softHint),
          relatedClockId: clock.clockId,
          relatedNodeId: affectedNodes[0],
        });
      }
    }

    // 2. Control radius overstretch / isolation check from primary affected node
    const radius = computeControlRadius({
      workspace: atlasWorkspace,
      capitalObjectId: affectedNodes[0]!,
      maxEffectiveDays: 3,
      speedProfile: 'mortal_foot',
      blockedConnectionIds,
    });
    if (
      radius.softHint &&
      (radius.overstretchedNodeIds.length > 0 || radius.unreachableNodeIds.length > 0)
    ) {
      hints.push({
        hintId: `geo_radius_${clock.clockId}`,
        kind: 'control_radius',
        text: formatGeoLogisticsSoftHint(radius.softHint),
        relatedClockId: clock.clockId,
        relatedNodeId: affectedNodes[0],
      });
    }

    // 3. Logistics attrition hint for high-pressure siege / war / market clocks
    if (
      clock.category === 'siege_attrition' ||
      clock.category === 'war_front' ||
      clock.category === 'market_economy'
    ) {
      const lossRes = flowTransferWithLoss({
        availableAmount: 100,
        requestedAmount: 100,
        travelDays: pressure >= 90 ? 5 : 4,
        dailyLossRate: pressure >= 90 ? 0.14 : 0.1,
        model: 'compound',
      });
      if (lossRes.softHint) {
        hints.push({
          hintId: `geo_loss_${clock.clockId}`,
          kind: 'logistics_loss',
          text: formatGeoLogisticsSoftHint(lossRes.softHint),
          relatedClockId: clock.clockId,
          relatedNodeId: affectedNodes[0],
        });
      }
    }

    return hints;
  } catch {
    return [];
  }
}

function isClockEligibleForGeoHints(
  clock: FactionWorldClock | null | undefined,
): clock is FactionWorldClock {
  return Boolean(
    clock &&
      clock.authorOverride !== 'deferred' &&
      clock.authorOverride !== 'ignored' &&
      clock.authorOverride !== 'paused' &&
      (clock.status === 'active' || clock.status === 'triggered'),
  );
}

export function collectFactionClocksGeoHints(
  clocks: readonly FactionWorldClock[],
  atlasOverlays: readonly WorldSimAtlasOverlay[],
  atlasWorkspace?: AtlasWorkspace | null,
): GeoLogisticsSoftHint[] {
  if (!atlasWorkspace || clocks.length === 0) return [];
  try {
    const blockedConnectionIds = atlasOverlays
      .filter((o) => o.kind === 'route_blockade' && o.atlasConnectionId)
      .map((o) => o.atlasConnectionId!);
    const hints: GeoLogisticsSoftHint[] = [];
    for (const clock of clocks) {
      if (!isClockEligibleForGeoHints(clock)) continue;
      hints.push(...deriveFactionClockGeoHints({ clock, atlasWorkspace, blockedConnectionIds }));
    }
    return hints;
  } catch {
    return [];
  }
}

export function buildUndercurrentGeoSoftHints(input: {
  atlasWorkspace?: AtlasWorkspace | null;
  factionClocks?: readonly FactionWorldClock[];
  atlasOverlays?: readonly WorldSimAtlasOverlay[];
  sceneLocationIds?: ReadonlySet<string> | readonly string[];
  maxHints?: number;
}): UndercurrentCollisionItem[] {
  try {
    const { atlasWorkspace } = input;
    if (!atlasWorkspace) return [];
    const maxHints = Math.max(0, Math.min(4, input.maxHints ?? 2));
    if (maxHints === 0) return [];

    const overlays = input.atlasOverlays ?? [];
    const blockedConnectionIds = overlays
      .filter(
        (ov) =>
          ov.status === 'active' &&
          ov.kind === 'route_blockade' &&
          typeof ov.atlasConnectionId === 'string' &&
          ov.atlasConnectionId.trim().length > 0,
      )
      .map((ov) => ov.atlasConnectionId!.trim());

    const locationSet = new Set<string>(
      input.sceneLocationIds instanceof Set
        ? [...input.sceneLocationIds]
        : (input.sceneLocationIds ?? []),
    );

    const collected: { priority: number; hint: GeoLogisticsSoftHint }[] = [];

    // 1. Contested node pressure from multiple active faction overlays
    const nodeClaims = new Map<string, { claimantId: string; requested: number }[]>();
    for (const ov of overlays) {
      if (ov.status !== 'active' || ov.kind !== 'faction_control' || !ov.atlasNodeId) continue;
      const list = nodeClaims.get(ov.atlasNodeId) ?? [];
      list.push({
        claimantId: ov.controlFactionId ?? ov.overlayId,
        requested: Math.max(0, ov.pressureLevel ?? 0),
      });
      nodeClaims.set(ov.atlasNodeId, list);
    }
    for (const [nodeId, claims] of nodeClaims.entries()) {
      if (claims.length < 2) continue;
      const pool = contestedResourcePool({ poolTotal: 100, claims });
      if (!pool.contested || !pool.softHint) continue;
      const nodeTitle = atlasWorkspace.objects[nodeId]?.title ?? nodeId;
      collected.push({
        priority: locationSet.has(nodeId) ? 20 : 10,
        hint: {
          hintId: `geo_contest_${nodeId}`,
          kind: 'resource_contest',
          text: formatGeoLogisticsSoftHint(`${nodeTitle}：${pool.softHint}`),
          relatedNodeId: nodeId,
        },
      });
    }

    // 2. Clock-derived detour / control-radius / logistics-loss hints
    for (const clock of input.factionClocks ?? []) {
      if (!isClockEligibleForGeoHints(clock)) {
        continue;
      }
      const hints = deriveFactionClockGeoHints({
        clock,
        atlasWorkspace,
        blockedConnectionIds,
      });
      for (const hint of hints) {
        const localBoost = hint.relatedNodeId && locationSet.has(hint.relatedNodeId) ? 15 : 0;
        collected.push({ priority: localBoost + 5, hint });
      }
    }

    if (collected.length === 0) return [];
    collected.sort((a, b) => b.priority - a.priority || a.hint.hintId.localeCompare(b.hint.hintId));

    const seen = new Set<string>();
    const items: UndercurrentCollisionItem[] = [];
    for (const entry of collected) {
      if (items.length >= maxHints) break;
      if (seen.has(entry.hint.hintId)) continue;
      seen.add(entry.hint.hintId);
      const shortText = formatGeoLogisticsSoftHint(entry.hint.text);
      items.push({
        itemId: entry.hint.hintId,
        kind: 'faction_clock',
        sourceLabel: formatGeoLogisticsSoftHint('地缘后勤风声', 20),
        whatIsHappeningOffstage: shortText,
        howItMayCollideWithScene: formatGeoLogisticsSoftHint('可选作远方风声或延误铺垫'),
        isOptionalHook: true,
      });
    }
    return items;
  } catch {
    return [];
  }
}
