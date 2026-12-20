import { describe, expect, it } from 'vitest';
import {
  applyAtlasCommand,
  buildBootstrapAtlasWorkspace,
  makeAtlasCommand,
  type AtlasWorkspace,
  type Connection,
} from '../src/atlas';
import {
  computeChokepointDetourDays,
  computeControlRadius,
  computeEdgeTerrainSpeedMultiplier,
  contestedResourcePool,
  flowTransferWithLoss,
  readTravelTerrainExtension,
} from '../src/atlas/geopolitics-logistics';
import { estimateConnectionTravel } from '../src/atlas/travel-calibration';

function buildGeoWorkspace(): AtlasWorkspace {
  const base = buildBootstrapAtlasWorkspace('proj-geo', 'author-1', '边境水陆图');
  const cmd = makeAtlasCommand(
    base,
    {
      operationId: 'op-seed-geo',
      projectId: 'proj-geo',
      actor: { id: 'author-1', kind: 'author' },
    },
    [
      {
        op: 'put',
        collection: 'objects',
        id: 'obj-cap',
        value: {
          objectId: 'obj-cap',
          version: 0,
          kind: 'settlement',
          title: '中枢都城',
          domainId: 'domain-main',
          frameId: 'frame-main',
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'objects',
        id: 'obj-choke',
        value: {
          objectId: 'obj-choke',
          version: 0,
          kind: 'landmark',
          title: '铁索关',
          domainId: 'domain-main',
          frameId: 'frame-main',
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'objects',
        id: 'obj-front',
        value: {
          objectId: 'obj-front',
          version: 0,
          kind: 'settlement',
          title: '北境前哨',
          domainId: 'domain-main',
          frameId: 'frame-main',
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'objects',
        id: 'obj-detour',
        value: {
          objectId: 'obj-detour',
          version: 0,
          kind: 'settlement',
          title: '西谷驿',
          domainId: 'domain-main',
          frameId: 'frame-main',
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'objects',
        id: 'obj-island',
        value: {
          objectId: 'obj-island',
          version: 0,
          kind: 'settlement',
          title: '孤屿',
          domainId: 'domain-main',
          frameId: 'frame-main',
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'connections',
        id: 'c-cap-choke',
        value: {
          connectionId: 'c-cap-choke',
          version: 0,
          from: { objectId: 'obj-cap' },
          destination: { kind: 'object', objectId: 'obj-choke' },
          direction: 'bidirectional',
          passageKind: 'road',
          distance: { value: 90, unit: 'km' },
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'connections',
        id: 'c-choke-front',
        value: {
          connectionId: 'c-choke-front',
          version: 0,
          from: { objectId: 'obj-choke' },
          destination: { kind: 'object', objectId: 'obj-front' },
          direction: 'bidirectional',
          passageKind: 'road',
          distance: { value: 90, unit: 'km' },
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'connections',
        id: 'c-cap-detour',
        value: {
          connectionId: 'c-cap-detour',
          version: 0,
          from: { objectId: 'obj-cap' },
          destination: { kind: 'object', objectId: 'obj-detour' },
          direction: 'bidirectional',
          passageKind: 'road',
          distance: { value: 180, unit: 'km' },
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'connections',
        id: 'c-detour-front',
        value: {
          connectionId: 'c-detour-front',
          version: 0,
          from: { objectId: 'obj-detour' },
          destination: { kind: 'object', objectId: 'obj-front' },
          direction: 'bidirectional',
          passageKind: 'road',
          distance: { value: 270, unit: 'km' },
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
    ],
    'design_revision',
  );
  const res = applyAtlasCommand(base, cmd);
  expect(res.receipt.status).toBe('applied');
  return res.workspace;
}

describe('atlas geopolitics & logistics pure operators', () => {
  it('reads closure:travel-terrain v1 extension and keeps missing extensions at multiplier 1', () => {
    expect(readTravelTerrainExtension(undefined)).toBeUndefined();
    expect(computeEdgeTerrainSpeedMultiplier(undefined, 'mortal_foot')).toBe(1);

    const connBase: Connection = {
      connectionId: 'c-flat',
      version: 0,
      from: { objectId: 'a' },
      destination: { kind: 'object', objectId: 'b' },
      direction: 'bidirectional',
      passageKind: 'road',
      distance: { value: 45, unit: 'km' },
      sourceRefs: [],
      adoption: 'adopted',
    };
    const flatEst = estimateConnectionTravel(connBase, 'mortal_foot');
    expect(flatEst.hours).toBeCloseTo(10, 6);

    const uphillConn: Connection = {
      ...connBase,
      extensions: [
        {
          namespace: 'closure:travel-terrain',
          schemaVersion: 1,
          payload: { terrainGrade: 0.4, medium: 'land' },
        },
      ],
    };
    const uphillEst = estimateConnectionTravel(uphillConn, 'mortal_foot');
    expect(uphillEst.hours).toBeGreaterThan(flatEst.hours!);

    // Aerial profile bypasses terrain grade
    const flyFlat = estimateConnectionTravel(connBase, 'sword_flight');
    const flyUphill = estimateConnectionTravel(uphillConn, 'sword_flight');
    expect(flyUphill.hours).toBeCloseTo(flyFlat.hours!, 6);

    // Override beats extension; downstream waterway beats upstream
    const downstream = estimateConnectionTravel(connBase, 'mortal_foot', {
      terrainFactorOverride: { medium: 'waterway', currentDirection: 'downstream' },
    });
    const upstream = estimateConnectionTravel(connBase, 'mortal_foot', {
      terrainFactorOverride: { medium: 'waterway', currentDirection: 'upstream' },
    });
    expect(downstream.hours!).toBeLessThan(flatEst.hours!);
    expect(upstream.hours!).toBeGreaterThan(downstream.hours!);
  });

  it('computes chokepoint detour days, unaffected routes, and cut-off state', () => {
    const ws = buildGeoWorkspace();
    const detour = computeChokepointDetourDays({
      workspace: ws,
      fromObjectId: 'obj-cap',
      toObjectId: 'obj-front',
      blockedNodeIds: ['obj-choke'],
      speedProfile: 'mortal_foot',
      hoursPerTravelDay: 24,
    });
    expect(detour.status).toBe('detour_available');
    expect(detour.severed).toBe(false);
    expect(detour.baselineDays!).toBeCloseTo(40 / 24, 3);
    expect(detour.detourDays!).toBeCloseTo(100 / 24, 3);
    expect(detour.deltaDays!).toBeGreaterThan(0);
    expect(detour.softHint && detour.softHint.length <= 40).toBe(true);

    const cutOff = computeChokepointDetourDays({
      workspace: ws,
      fromObjectId: 'obj-cap',
      toObjectId: 'obj-front',
      blockedNodeIds: ['obj-choke', 'obj-detour'],
      speedProfile: 'mortal_foot',
    });
    expect(cutOff.status).toBe('cut_off');
    expect(cutOff.severed).toBe(true);

    const unaffected = computeChokepointDetourDays({
      workspace: ws,
      fromObjectId: 'obj-cap',
      toObjectId: 'obj-front',
      blockedNodeIds: ['obj-island'],
      speedProfile: 'mortal_foot',
    });
    expect(unaffected.status).toBe('unaffected');
    expect(unaffected.deltaDays).toBe(0);
  });

  it('computes control radius with overstretched and unreachable reports', () => {
    const ws = buildGeoWorkspace();
    const res = computeControlRadius({
      workspace: ws,
      capitalObjectId: 'obj-cap',
      maxEffectiveDays: 1.5,
      speedProfile: 'mortal_foot',
      hoursPerTravelDay: 24,
    });
    expect(res.unreachableNodeIds).toContain('obj-island');
    expect(res.overstretchedNodeIds).toContain('obj-front');
    expect(res.overstretchedNodeIds).toContain('obj-detour');
    expect(res.nodes.find((n) => n.objectId === 'obj-cap')?.controlStrength).toBe(1);
    expect(res.softHint && res.softHint.length <= 40).toBe(true);
  });

  it('strictly conserves quantities in flowTransferWithLoss (compound & linear)', () => {
    const compound = flowTransferWithLoss({
      availableAmount: 1000,
      requestedAmount: 950,
      minReserve: 200,
      travelDays: 5,
      dailyLossRate: 0.1,
      model: 'compound',
    });
    expect(compound.dispatched).toBe(800);
    expect(compound.senderRemaining + compound.dispatched).toBe(1000);
    expect(compound.delivered + compound.lostInTransit).toBe(compound.dispatched);
    expect(compound.effectiveRetentionRatio).toBeCloseTo(Math.pow(0.9, 5), 6);
    expect(compound.softHint && compound.softHint.length <= 40).toBe(true);

    const linear = flowTransferWithLoss({
      availableAmount: 500,
      requestedAmount: 200,
      travelDays: 12,
      dailyLossRate: 0.1,
      model: 'linear',
    });
    expect(linear.delivered).toBe(0);
    expect(linear.lostInTransit).toBe(200);
    expect(linear.senderRemaining + linear.dispatched).toBe(500);
  });

  it('strictly conserves pool total in contestedResourcePool', () => {
    const prop = contestedResourcePool({
      poolTotal: 100,
      allocationPolicy: 'proportional',
      claims: [
        { claimantId: 'a', requested: 60 },
        { claimantId: 'b', requested: 70 },
        { claimantId: 'c', requested: 70 },
      ],
    });
    expect(prop.contested).toBe(true);
    const propSum = prop.allocations.reduce((s, a) => s + a.allocated, 0);
    expect(propSum + prop.remainingPool).toBeCloseTo(100, 10);
    expect(prop.totalAllocated + prop.remainingPool).toBeCloseTo(100, 10);
    expect(prop.softHint && prop.softHint.length <= 40).toBe(true);

    const wf = contestedResourcePool({
      poolTotal: 100,
      allocationPolicy: 'priority_waterfall',
      claims: [
        { claimantId: 'low', requested: 60, priority: 1 },
        { claimantId: 'high', requested: 80, priority: 10 },
      ],
    });
    expect(wf.allocations.find((a) => a.claimantId === 'high')?.allocated).toBe(80);
    expect(wf.allocations.find((a) => a.claimantId === 'low')?.allocated).toBe(20);
    expect(wf.totalAllocated + wf.remainingPool).toBe(100);
  });
});
