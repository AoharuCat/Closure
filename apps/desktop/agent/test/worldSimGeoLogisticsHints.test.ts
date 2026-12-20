import { describe, expect, it } from 'vitest';
import {
  WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
  generateNameCandidates,
  type ActorAgendaClock,
  type FactionWorldClock,
  type WorldSimAtlasOverlay,
} from '@closure/shared-contracts';
import { generateNameCandidates as generateNameCandidatesFromAgentTools } from '@closure/shared-contracts/agent-tools';
import {
  applyAtlasCommand,
  buildBootstrapAtlasWorkspace,
  makeAtlasCommand,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import {
  MAX_GEO_LOGISTICS_SOFT_HINT_CHARS,
  buildUndercurrentGeoSoftHints,
  deriveFactionClockGeoHints,
  formatGeoLogisticsSoftHint,
  runFactionClockDriver,
} from '../src/worldSim';
import { collectFactionClocksGeoHints } from '../src/worldSim/geopoliticsSoftHints';
import { compileUndercurrentCollisions } from '../src/nodes/world-sim-precheck';

function buildGeoAtlas(): AtlasWorkspace {
  const base = buildBootstrapAtlasWorkspace('proj-wsim-geo', 'author-1', '北境沙盘');
  const cmd = makeAtlasCommand(
    base,
    {
      operationId: 'op-geo-agent',
      projectId: 'proj-wsim-geo',
      actor: { id: 'author-1', kind: 'author' },
    },
    [
      {
        op: 'put',
        collection: 'objects',
        id: 'n-cap',
        value: {
          objectId: 'n-cap',
          version: 0,
          kind: 'settlement',
          title: '王城',
          domainId: 'domain-main',
          frameId: 'frame-main',
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'objects',
        id: 'n-pass',
        value: {
          objectId: 'n-pass',
          version: 0,
          kind: 'landmark',
          title: '黑铁关',
          domainId: 'domain-main',
          frameId: 'frame-main',
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'objects',
        id: 'n-front',
        value: {
          objectId: 'n-front',
          version: 0,
          kind: 'settlement',
          title: '霜原堡',
          domainId: 'domain-main',
          frameId: 'frame-main',
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      {
        op: 'put',
        collection: 'connections',
        id: 'c-1',
        value: {
          connectionId: 'c-1',
          version: 0,
          from: { objectId: 'n-cap' },
          destination: { kind: 'object', objectId: 'n-pass' },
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
        id: 'c-2',
        value: {
          connectionId: 'c-2',
          version: 0,
          from: { objectId: 'n-pass' },
          destination: { kind: 'object', objectId: 'n-front' },
          direction: 'bidirectional',
          passageKind: 'road',
          distance: { value: 240, unit: 'km' },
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

function makeClock(overrides?: Partial<FactionWorldClock>): FactionWorldClock {
  return {
    clockId: 'fc-siege-1',
    projectId: 'proj-wsim-geo',
    ownerFactionId: 'fac-north',
    title: '霜原围城战局',
    category: 'siege_attrition',
    segmentsFilled: 5,
    segmentsTotal: 6,
    stageLabel: '粮道吃紧',
    nextStageEffectSummary: '前哨守军即将断粮',
    affectedAtlasNodeIds: ['n-cap', 'n-pass', 'n-front'],
    autoAdvanceDaysPerSegment: 3,
    status: 'active',
    authorOverride: 'none',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

describe('worldSim geopolitics & logistics soft hints', () => {
  it('re-exports generateNameCandidates cleanly from root and agent-tools barrels', () => {
    expect(typeof generateNameCandidates).toBe('function');
    expect(generateNameCandidatesFromAgentTools).toBe(generateNameCandidates);
  });

  it('caps soft hints strictly at <= 40 characters and degrades silently on malformed input', () => {
    const long = '一二三四五六七八九十'.repeat(6);
    expect(formatGeoLogisticsSoftHint(long).length).toBeLessThanOrEqual(
      MAX_GEO_LOGISTICS_SOFT_HINT_CHARS,
    );
    expect(
      deriveFactionClockGeoHints({
        clock: makeClock(),
        atlasWorkspace: { bad: true } as unknown as AtlasWorkspace,
      }),
    ).toEqual([]);
    expect(
      buildUndercurrentGeoSoftHints({
        atlasWorkspace: null,
        factionClocks: [makeClock()],
      }),
    ).toEqual([]);
  });

  it('emits concise optional hooks for high-pressure clocks and contested overlays', () => {
    const atlas = buildGeoAtlas();
    const overlays: WorldSimAtlasOverlay[] = [
      {
        overlayId: 'ov-1',
        projectId: 'proj-wsim-geo',
        simTickId: 'tick-1',
        kind: 'faction_control',
        atlasNodeId: 'n-pass',
        controlFactionId: 'fac-a',
        pressureLevel: 65,
        label: 'A军压境',
        status: 'active',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        overlayId: 'ov-2',
        projectId: 'proj-wsim-geo',
        simTickId: 'tick-1',
        kind: 'faction_control',
        atlasNodeId: 'n-pass',
        controlFactionId: 'fac-b',
        pressureLevel: 55,
        label: 'B军合围',
        status: 'active',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        overlayId: 'ov-blk',
        projectId: 'proj-wsim-geo',
        simTickId: 'tick-1',
        kind: 'route_blockade',
        atlasConnectionId: 'c-1',
        routeCondition: 'besieged_closed',
        durationMultiplier: 2.5,
        pressureLevel: 90,
        label: '关隘封锁',
        status: 'active',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ];

    const hints = buildUndercurrentGeoSoftHints({
      atlasWorkspace: atlas,
      factionClocks: [makeClock()],
      atlasOverlays: overlays,
      sceneLocationIds: ['n-pass'],
      maxHints: 3,
    });
    expect(hints.length).toBeGreaterThan(0);
    for (const h of hints) {
      expect(h.isOptionalHook).toBe(true);
      expect(h.kind).toBe('faction_clock');
      expect(h.whatIsHappeningOffstage.length).toBeLessThanOrEqual(
        MAX_GEO_LOGISTICS_SOFT_HINT_CHARS,
      );
    }

    const compiled = compileUndercurrentCollisions({
      autonomyMode: 'active_undercurrent',
      atlasWorkspace: atlas,
      factionClocks: [makeClock()],
      atlasOverlays: overlays,
      sceneLocationIds: ['n-pass'],
    });
    expect(compiled && compiled.length > 0).toBe(true);
    const totalChars = JSON.stringify(compiled).length;
    expect(totalChars).toBeLessThanOrEqual(WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS + 300);

    // Silent degradation on broken workspace in precheck
    expect(() =>
      compileUndercurrentCollisions({
        autonomyMode: 'active_undercurrent',
        atlasWorkspace: { objects: null } as unknown as AtlasWorkspace,
      }),
    ).not.toThrow();
  });

  it('attaches geoLogisticsHints in runFactionClockDriver without breaking existing output', () => {
    const atlas = buildGeoAtlas();
    const res = runFactionClockDriver({
      projectId: 'proj-wsim-geo',
      simTickId: 'tick-geo-1',
      autonomyMode: 'active_undercurrent',
      storyTimeDeltaDays: 3,
      currentStoryTimeDays: 10,
      factionClocks: [makeClock()],
      atlasWorkspace: atlas,
    });
    expect(res.updatedClocks.length).toBe(1);
    expect(res.geoLogisticsHints && res.geoLogisticsHints.length > 0).toBe(true);
    for (const h of res.geoLogisticsHints ?? []) {
      expect(h.text.length).toBeLessThanOrEqual(MAX_GEO_LOGISTICS_SOFT_HINT_CHARS);
    }
  });

  it('emits zero hints for paused, archived, or manifested faction clocks', () => {
    const atlas = buildGeoAtlas();
    const inactiveClocks: FactionWorldClock[] = [
      makeClock({ clockId: 'fc-paused', authorOverride: 'paused', status: 'active' }),
      makeClock({ clockId: 'fc-archived', authorOverride: 'none', status: 'archived' }),
      makeClock({ clockId: 'fc-manifested', authorOverride: 'none', status: 'manifested' }),
      makeClock({ clockId: 'fc-status-paused', authorOverride: 'none', status: 'paused' }),
    ];

    expect(
      buildUndercurrentGeoSoftHints({
        atlasWorkspace: atlas,
        factionClocks: inactiveClocks,
        sceneLocationIds: ['n-pass'],
        maxHints: 4,
      }),
    ).toEqual([]);

    expect(collectFactionClocksGeoHints(inactiveClocks, [], atlas)).toEqual([]);
  });

  it('ranks author-pinned actor clocks strictly above geopolitics soft hints', () => {
    const atlas = buildGeoAtlas();
    const pinnedActorClock: ActorAgendaClock = {
      clockId: 'ac-pinned-1',
      projectId: 'proj-wsim-geo',
      actorId: 'char-duke',
      actorName: '北境公爵',
      tier: 'S',
      agendaTitle: '封关截粮',
      publicStance: '公开整军备战',
      privateScheme: '暗中扣留商队以逼宫',
      activeSuperiorityChips: ['掌握黑铁关兵权'],
      flipThreshold: {
        ruleSummary: '若王城断饷则倒戈',
        currentPressure: 40,
        triggered: false,
      },
      steps: [
        {
          stepId: 'step-pinned-1',
          order: 1,
          title: '封锁关隘税卡',
          defaultUnmannedAction: '以清查细作为名扣押粮车',
          triggerCondition: {},
          status: 'in_progress',
        },
      ],
      unmannedOutcome: '前线补给彻底断绝',
      authorOverride: 'pinned',
      origin: 'author_seeded',
      updatedAt: '2026-12-20T00:00:00.000Z',
    };

    const compiled = compileUndercurrentCollisions({
      autonomyMode: 'active_undercurrent',
      atlasWorkspace: atlas,
      actorClocks: [pinnedActorClock],
      factionClocks: [makeClock({ affectedAtlasNodeIds: ['n-cap', 'n-pass', 'n-front'] })],
      sceneLocationIds: ['n-pass'],
      maxItems: 4,
    });
    expect(compiled && compiled.length >= 3).toBe(true);
    const pinnedIdx = compiled!.findIndex((item) => item.itemId === 'ac-pinned-1');
    expect(pinnedIdx).toBeGreaterThanOrEqual(0);
    expect(compiled![pinnedIdx]!.isOptionalHook).toBe(false);
    const geoIndices = compiled!
      .map((item, idx) => (item.itemId.startsWith('geo_') ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(geoIndices.length).toBeGreaterThan(0);
    for (const idx of geoIndices) {
      expect(pinnedIdx).toBeLessThan(idx);
      expect(compiled![idx]!.isOptionalHook).toBe(true);
    }

    // Even when geo soft hints match sceneLocationIds under tight maxItems=1, author-pinned clock wins
    const contestedOverlays: WorldSimAtlasOverlay[] = [
      {
        overlayId: 'ov-pin-a',
        projectId: 'proj-wsim-geo',
        simTickId: 'tick-pin',
        kind: 'faction_control',
        atlasNodeId: 'n-pass',
        controlFactionId: 'fac-a',
        pressureLevel: 70,
        label: 'A军压境',
        status: 'active',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        overlayId: 'ov-pin-b',
        projectId: 'proj-wsim-geo',
        simTickId: 'tick-pin',
        kind: 'faction_control',
        atlasNodeId: 'n-pass',
        controlFactionId: 'fac-b',
        pressureLevel: 65,
        label: 'B军合围',
        status: 'active',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ];
    const single = compileUndercurrentCollisions({
      autonomyMode: 'active_undercurrent',
      atlasWorkspace: atlas,
      actorClocks: [pinnedActorClock],
      atlasOverlays: contestedOverlays,
      sceneLocationIds: ['n-pass'],
      maxItems: 1,
    });
    expect(single).toHaveLength(1);
    expect(single![0]!.itemId).toBe('ac-pinned-1');
    expect(single![0]!.isOptionalHook).toBe(false);
  });
});
