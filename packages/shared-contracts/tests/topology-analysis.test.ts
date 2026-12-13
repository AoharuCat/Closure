import { describe, expect, it } from 'vitest';
import {
  applyAtlasCommand,
  buildBootstrapAtlasWorkspace,
  makeAtlasCommand,
  type AtlasDelta,
  type AtlasWorkspace,
  type SpatialFogExtensionV1,
} from '../src/atlas';
import {
  analyzeAtlasTopologyChokepoints,
  computeEnvelopmentTimeDeltas,
  filterAtlasWorkspaceForTopology,
} from '../src/atlas/topology-analysis';

function makeObject(
  id: string,
  title: string,
  opts?: {
    kind?: 'settlement' | 'landmark' | 'region';
    extensions?: SpatialFogExtensionV1[];
    properties?: Record<string, string | number | boolean | null>;
  },
): AtlasDelta {
  return {
    op: 'put',
    collection: 'objects',
    id,
    value: {
      objectId: id,
      version: 0,
      kind: opts?.kind ?? 'landmark',
      title,
      domainId: 'domain-main',
      frameId: 'frame-main',
      sourceRefs: [],
      adoption: 'adopted',
      ...(opts?.extensions ? { extensions: opts.extensions } : {}),
      ...(opts?.properties ? { properties: opts.properties } : {}),
    },
  };
}

function makeConn(
  id: string,
  from: string,
  to: string,
  opts?: {
    passageKind?: 'road' | 'path' | 'door' | 'teleport';
    direction?: 'bidirectional' | 'forward';
    distanceKm?: number;
    durationHours?: number;
    extensions?: SpatialFogExtensionV1[];
    condition?: { kind: 'predicate'; key: string; expected: boolean };
  },
): AtlasDelta {
  return {
    op: 'put',
    collection: 'connections',
    id,
    value: {
      connectionId: id,
      version: 0,
      from: { objectId: from },
      destination: { kind: 'object', objectId: to },
      direction: opts?.direction ?? 'bidirectional',
      passageKind: opts?.passageKind ?? 'road',
      ...(opts?.distanceKm !== undefined
        ? { distance: { value: opts.distanceKm, unit: 'km' } }
        : {}),
      ...(opts?.durationHours !== undefined
        ? { duration: { value: opts.durationHours, unit: 'h' } }
        : {}),
      ...(opts?.extensions ? { extensions: opts.extensions } : {}),
      ...(opts?.condition ? { condition: opts.condition } : {}),
      sourceRefs: [],
      adoption: 'adopted',
    },
  };
}

function seedWorkspace(projectId: string, deltas: AtlasDelta[]): AtlasWorkspace {
  const base = buildBootstrapAtlasWorkspace(projectId, 'author-1', '拓扑推演沙盘');
  const res = applyAtlasCommand(
    base,
    makeAtlasCommand(
      base,
      { operationId: `op-seed-${projectId}`, projectId, actor: { id: 'author-1', kind: 'author' } },
      deltas,
      'design_revision',
    ),
  );
  expect(res.receipt.status).toBe('applied');
  return res.workspace;
}

describe('Wave 8B.2 — topology-analysis (Tarjan 割点/桥边 + 多源追逃包围矩阵)', () => {
  it('Tarjan 精确识别咽喉割点与唯一桥边，且在环路与平行重边下不误报', () => {
    // West triangle: A - B - C - A (2-edge-connected, no bridges inside)
    // Chokepoint bridge: C --(e-pass)--> Pass --(e-east)--> D
    // Parallel roads between D and E: e-par-1 & e-par-2 (multigraph: NOT a bridge!)
    const ws = seedWorkspace('proj-tarjan', [
      makeObject('obj-a', '青云镇', { kind: 'settlement' }),
      makeObject('obj-b', '白石堡', { kind: 'settlement' }),
      makeObject('obj-c', '黑松渡'),
      makeObject('obj-pass', '断风关'),
      makeObject('obj-d', '东域驿站'),
      makeObject('obj-e', '东域王都', { kind: 'settlement' }),
      makeConn('conn-ab', 'obj-a', 'obj-b', { distanceKm: 10 }),
      makeConn('conn-bc', 'obj-b', 'obj-c', { distanceKm: 10 }),
      makeConn('conn-ca', 'obj-c', 'obj-a', { distanceKm: 12 }),
      makeConn('conn-c-pass', 'obj-c', 'obj-pass', { distanceKm: 20 }),
      makeConn('conn-pass-d', 'obj-pass', 'obj-d', { distanceKm: 20 }),
      makeConn('conn-de-1', 'obj-d', 'obj-e', { distanceKm: 15 }),
      makeConn('conn-de-2', 'obj-d', 'obj-e', { distanceKm: 18, passageKind: 'path' }),
    ]);

    const analysis = analyzeAtlasTopologyChokepoints(ws);
    expect(analysis.status).toBe('ok');
    expect(analysis.connectedComponentCount).toBe(1);

    // Articulation points: obj-c, obj-pass, obj-d
    const apIds = analysis.articulationPoints.map((a) => a.objectId).sort();
    expect(apIds).toEqual(['obj-c', 'obj-d', 'obj-pass']);

    const passAp = analysis.articulationPoints.find((a) => a.objectId === 'obj-pass')!;
    expect(passAp.splitComponentCount).toBe(2);
    expect(passAp.severedSubcomponents.map((s) => s.size).sort()).toEqual([2, 3]);

    // Bridges: ONLY conn-c-pass and conn-pass-d (NOT triangle edges, NOT parallel conn-de-1/2!)
    const bridgeIds = analysis.bridges.map((b) => b.connectionId).sort();
    expect(bridgeIds).toEqual(['conn-c-pass', 'conn-pass-d']);
    const passBridge = analysis.bridges.find((b) => b.connectionId === 'conn-c-pass')!;
    expect([passBridge.sideASize, passBridge.sideBSize].sort()).toEqual([3, 3]);
  });

  it('严格遵守 POV / H / T 隔离：未解锁 secret_author_only 密道绝不泄露或破坏咽喉割点判定', () => {
    const secretTunnelFog: SpatialFogExtensionV1 = {
      namespace: 'closure:spatial-fog',
      schemaVersion: 1,
      payload: {
        defaultVisibility: 'secret_author_only',
        discoveredByCharacterIds: ['char-spy'],
        readerUnlockedAtEpisodeId: 'ep-10',
        surfaceFacadeTitle: '废弃矿井',
      },
    };
    const ws = seedWorkspace('proj-fog-cut', [
      makeObject('obj-west', '西城门'),
      makeObject('obj-gate', '铁锁关'),
      makeObject('obj-east', '东军营'),
      makeObject('obj-future', '新筑要塞', { properties: { introducedAtStoryTime: 20 } }),
      makeConn('conn-1', 'obj-west', 'obj-gate', { distanceKm: 10 }),
      makeConn('conn-2', 'obj-gate', 'obj-east', { distanceKm: 10 }),
      makeConn('conn-secret-bypass', 'obj-west', 'obj-east', {
        distanceKm: 6,
        passageKind: 'path',
        extensions: [secretTunnelFog],
      }),
      makeConn('conn-future', 'obj-east', 'obj-future', { distanceKm: 8 }),
    ]);

    // 1. Reader at ep-05 + storyTimeCeiling 10: secret bypass AND future fort are hidden
    const readerEarly = analyzeAtlasTopologyChokepoints(ws, {
      viewpointMode: 'reader',
      horizonEpisodeId: 'ep-05',
      storyTimeCeiling: 10,
    });
    expect(readerEarly.visibleObjectCount).toBe(3);
    expect(readerEarly.hiddenSecretConnectionCount).toBe(1);
    expect(readerEarly.excludedByQualificationCount).toBe(1);
    expect(readerEarly.articulationPoints.map((a) => a.objectId)).toEqual(['obj-gate']);
    expect(readerEarly.bridges.map((b) => b.connectionId).sort()).toEqual(['conn-1', 'conn-2']);
    expect(readerEarly.summaryMarkdown).not.toContain('conn-secret-bypass');
    expect(readerEarly.summaryMarkdown).not.toContain('新筑要塞');

    // 2. Uninformed character POV at ep-05: still hidden
    const uninformedChar = analyzeAtlasTopologyChokepoints(ws, {
      viewpointMode: 'character',
      viewpointCharacterId: 'char-hero',
      horizonEpisodeId: 'ep-05',
      storyTimeCeiling: 10,
    });
    expect(uninformedChar.hiddenSecretConnectionCount).toBe(1);
    expect(uninformedChar.articulationPoints.map((a) => a.objectId)).toEqual(['obj-gate']);

    // 3. Informed spy POV at ep-05: knows secret bypass -> forms triangle -> zero chokepoints!
    const spyChar = analyzeAtlasTopologyChokepoints(ws, {
      viewpointMode: 'character',
      viewpointCharacterId: 'char-spy',
      horizonEpisodeId: 'ep-05',
      storyTimeCeiling: 10,
    });
    expect(spyChar.hiddenSecretConnectionCount).toBe(0);
    expect(spyChar.articulationPoints).toEqual([]);
    expect(spyChar.bridges).toEqual([]);

    // 4. Reader after ep-10 unlock: secret bypass unlocked -> zero chokepoints!
    const readerLate = analyzeAtlasTopologyChokepoints(ws, {
      viewpointMode: 'reader',
      horizonEpisodeId: 'ep-12',
      storyTimeCeiling: 10,
    });
    expect(readerLate.hiddenSecretConnectionCount).toBe(0);
    expect(readerLate.articulationPoints).toEqual([]);
  });

  it('迭代 Tarjan 可处理千级链状深图而不触发调用栈溢出', () => {
    const n = 400;
    const deltas: AtlasDelta[] = [];
    for (let i = 0; i < n; i += 1) {
      deltas.push(makeObject(`node-${String(i).padStart(4, '0')}`, `节点${i}`));
      if (i > 0) {
        deltas.push(
          makeConn(
            `edge-${String(i - 1).padStart(4, '0')}`,
            `node-${String(i - 1).padStart(4, '0')}`,
            `node-${String(i).padStart(4, '0')}`,
          ),
        );
      }
    }
    const ws = seedWorkspace('proj-deep-chain', deltas);
    const res = analyzeAtlasTopologyChokepoints(ws);
    expect(res.status).toBe('ok');
    expect(res.articulationPoints).toHaveLength(n - 2);
    expect(res.bridges).toHaveLength(n - 1);
  });

  it('computeEnvelopmentTimeDeltas 精确计算追逃 leadTimeHours、完全合围判定与无距离边诚实 unresolved', () => {
    // Target at obj-hideout (mortal_foot: 4.5 km/h on road)
    // Pursuer-1 at obj-north-camp (fast_horse: 18 km/h on road)
    // Pursuer-2 at obj-south-camp (fast_horse: 18 km/h on road)
    // Exit North: 9km from hideout (2h foot), 18km from north-camp (1h horse) -> leadTime = 1 - 2 = -1h (sealed!)
    // Exit East: 4.5km from hideout (1h foot); shortest horse path via north-camp->north->hideout->east = 31.5km (1.75h) -> leadTime = +0.75h (escape!)
    // Exit West: 9km from hideout (2h foot); shortest horse path via north-camp->north->hideout->west = 36km (2h) -> leadTime = 0h (contested!)
    // Exit Mist (unmeasured): no distance -> honest unresolved!
    const ws = seedWorkspace('proj-envelop', [
      makeObject('obj-hideout', '藏身客栈'),
      makeObject('obj-north-camp', '北门大营'),
      makeObject('obj-south-camp', '南门哨卡'),
      makeObject('obj-exit-north', '北渡口'),
      makeObject('obj-exit-east', '东山隘'),
      makeObject('obj-exit-west', '西官道'),
      makeObject('obj-exit-mist', '迷雾峡'),
      makeConn('c-h-en', 'obj-hideout', 'obj-exit-north', { distanceKm: 9 }),
      makeConn('c-nc-en', 'obj-north-camp', 'obj-exit-north', { distanceKm: 18 }),
      makeConn('c-h-ee', 'obj-hideout', 'obj-exit-east', { distanceKm: 4.5 }),
      makeConn('c-nc-ee', 'obj-north-camp', 'obj-exit-east', { distanceKm: 54 }),
      makeConn('c-sc-ee', 'obj-south-camp', 'obj-exit-east', { distanceKm: 72 }),
      makeConn('c-h-ew', 'obj-hideout', 'obj-exit-west', { distanceKm: 9 }),
      makeConn('c-nc-ew', 'obj-north-camp', 'obj-exit-west', { distanceKm: 72 }),
      makeConn('c-h-em', 'obj-hideout', 'obj-exit-mist'), // unmeasured!
      makeConn('c-sc-em', 'obj-south-camp', 'obj-exit-mist'), // unmeasured!
    ]);

    const matrix = computeEnvelopmentTimeDeltas(ws, {
      target: {
        actorId: 'hero',
        label: '林渊',
        startObjectId: 'obj-hideout',
        speedProfile: 'mortal_foot',
      },
      pursuers: [
        {
          actorId: 'guard-n',
          label: '北营轻骑',
          startObjectId: 'obj-north-camp',
          speedProfile: 'fast_horse',
        },
        {
          actorId: 'guard-s',
          label: '南卡骑兵',
          startObjectId: 'obj-south-camp',
          speedProfile: 'fast_horse',
        },
      ],
      exitObjectIds: ['obj-exit-north', 'obj-exit-east', 'obj-exit-west', 'obj-exit-mist'],
    });

    expect(matrix.status).toBe('ok');
    expect(matrix.isFullyEnveloped).toBe(false);
    expect(matrix.sealedExitIds).toEqual(['obj-exit-north']);
    expect(matrix.openEscapeExitIds).toEqual(['obj-exit-east']);
    expect(matrix.contestedExitIds).toEqual(['obj-exit-west']);
    expect(matrix.unresolvedExitIds).toEqual(['obj-exit-mist']);

    const north = matrix.exits.find((e) => e.exitObjectId === 'obj-exit-north')!;
    expect(north.envelopmentStatus).toBe('sealed_by_pursuer');
    expect(north.minLeadTimeHours).toBeCloseTo(-1, 3);
    expect(north.closestPursuerId).toBe('guard-n');

    const east = matrix.exits.find((e) => e.exitObjectId === 'obj-exit-east')!;
    expect(east.envelopmentStatus).toBe('escape_window');
    expect(east.minLeadTimeHours).toBeCloseTo(0.75, 3);

    const west = matrix.exits.find((e) => e.exitObjectId === 'obj-exit-west')!;
    expect(west.envelopmentStatus).toBe('contested');
    expect(west.minLeadTimeHours).toBe(0);

    // Unmeasured exit strictly honest: NO fabricated hours!
    const mist = matrix.exits.find((e) => e.exitObjectId === 'obj-exit-mist')!;
    expect(mist.envelopmentStatus).toBe('unresolved');
    expect(mist.minLeadTimeHours).toBeUndefined();
    expect(mist.target.durationQualification).toBe('unresolved');
    expect(mist.target.arrivalHours).toBeUndefined();
    expect(mist.target.hops).toBe(1);
    const guardSMist = mist.pursuerDeltas.find((d) => d.pursuerId === 'guard-s')!;
    expect(guardSMist.leadTimeHours).toBeUndefined();
    expect(guardSMist.hopDelta).toBe(0);
    expect(guardSMist.interceptOutcome).toBe('unresolved');

    // Blocking east + west and evaluating only measured exits -> fully enveloped!
    const sealedAll = computeEnvelopmentTimeDeltas(ws, {
      target: { actorId: 'hero', startObjectId: 'obj-hideout', speedProfile: 'mortal_foot' },
      pursuers: [
        { actorId: 'guard-n', startObjectId: 'obj-north-camp', speedProfile: 'fast_horse' },
      ],
      exitObjectIds: ['obj-exit-north', 'obj-exit-east'],
      scope: { blockedConnectionIds: ['c-h-ee'] },
    });
    expect(sealedAll.isFullyEnveloped).toBe(true);
    expect(sealedAll.sealedExitIds.sort()).toEqual(['obj-exit-east', 'obj-exit-north']);
    expect(sealedAll.blockedConnectionCount).toBe(1);
  });

  it('filterAtlasWorkspaceForTopology 阻断密道时追逃推演不会借未揭晓密道逃脱', () => {
    const ws = seedWorkspace('proj-secret-escape', [
      makeObject('obj-room', '牢房'),
      makeObject('obj-exit', '城外密林'),
      makeConn('c-secret', 'obj-room', 'obj-exit', {
        distanceKm: 1,
        extensions: [
          {
            namespace: 'closure:spatial-fog',
            schemaVersion: 1,
            payload: {
              defaultVisibility: 'secret_author_only',
              discoveredByCharacterIds: ['char-insider'],
            },
          },
        ],
      }),
    ]);

    const filtered = filterAtlasWorkspaceForTopology(ws, {
      viewpointMode: 'character',
      viewpointCharacterId: 'char-prisoner',
    });
    expect(filtered.hiddenSecretConnectionCount).toBe(1);
    expect(filtered.visibleConnectionIds).toEqual([]);

    const res = computeEnvelopmentTimeDeltas(ws, {
      target: { actorId: 'char-prisoner', startObjectId: 'obj-room', speedProfile: 'mortal_foot' },
      pursuers: [],
      exitObjectIds: ['obj-exit'],
      scope: { viewpointMode: 'character', viewpointCharacterId: 'char-prisoner' },
    });
    expect(res.exits[0]!.envelopmentStatus).toBe('target_unreachable');
    expect(res.hiddenSecretConnectionCount).toBe(1);
  });

  it('Major-3a: 非作者视角下未解锁 rumored 伪装地标仅暴露 surfaceFacadeTitle 并剥离敏感 properties 与内部扩展', () => {
    const rumoredInnFog: SpatialFogExtensionV1 = {
      namespace: 'closure:spatial-fog',
      schemaVersion: 1,
      payload: {
        defaultVisibility: 'rumored',
        discoveredByCharacterIds: ['char-spy'],
        readerUnlockedAtEpisodeId: 'ep-10',
        surfaceFacadeTitle: '废弃客栈',
        surfaceFacadeNote: '荒废多年的驿站客栈',
        linkedPromiseId: 'prom-shadow-hq',
      },
    };
    const rumoredConnFog: SpatialFogExtensionV1 = {
      namespace: 'closure:spatial-fog',
      schemaVersion: 1,
      payload: {
        defaultVisibility: 'rumored',
        discoveredByCharacterIds: ['char-spy'],
        readerUnlockedAtEpisodeId: 'ep-10',
        linkedPromiseId: 'prom-shadow-road',
      },
    };
    const ws = seedWorkspace('proj-rumored-facade', [
      makeObject('obj-west', '西城门'),
      {
        op: 'put',
        collection: 'objects',
        id: 'obj-inn',
        value: {
          objectId: 'obj-inn',
          version: 0,
          kind: 'landmark',
          title: '影阁地下总坛',
          domainId: 'domain-main',
          frameId: 'frame-main',
          sourceRefs: [],
          adoption: 'adopted',
          extensions: [
            rumoredInnFog,
            {
              namespace: 'closure:narrative-spatial',
              schemaVersion: 1,
              payload: {
                controllingFactionId: 'faction-shadow',
                controlStatus: 'controlled',
                damageSummary: '地下暗库完好',
              },
            },
          ],
          properties: {
            controllingFactionId: 'faction-shadow',
            controlStatus: 'controlled',
            damageSummary: '地下暗库完好',
            secrets: '地窖暗门直通皇宫',
            linkedPromiseId: 'prom-shadow-hq',
            secretVaultNote: '影阁主谋老巢',
          },
        },
      },
      makeObject('obj-east', '东军营'),
      makeConn('conn-w-inn', 'obj-west', 'obj-inn', {
        distanceKm: 9,
        extensions: [rumoredConnFog],
      }),
      makeConn('conn-inn-e', 'obj-inn', 'obj-east', { distanceKm: 9 }),
    ]);

    // 1. Reader before unlock (ep-05): masked title + stripped sensitive properties & internal extensions
    const readerFiltered = filterAtlasWorkspaceForTopology(ws, {
      viewpointMode: 'reader',
      horizonEpisodeId: 'ep-05',
    });
    expect(readerFiltered.visibleObjectIds).toContain('obj-inn');
    const maskedInn = readerFiltered.workspace.objects['obj-inn']!;
    expect(maskedInn.title).toBe('废弃客栈');
    expect(maskedInn.properties).toBeUndefined();
    expect(maskedInn.extensions).toBeUndefined();
    expect(readerFiltered.workspace.connections['conn-w-inn']!.extensions).toBeUndefined();

    // Must not mutate source workspace
    expect(ws.objects['obj-inn']!.title).toBe('影阁地下总坛');
    expect(ws.objects['obj-inn']!.properties?.controllingFactionId).toBe('faction-shadow');

    // Downstream chokepoint analysis uses facade title only and never leaks real name or properties
    const chokepoints = analyzeAtlasTopologyChokepoints(ws, {
      viewpointMode: 'reader',
      horizonEpisodeId: 'ep-05',
    });
    expect(chokepoints.articulationPoints).toHaveLength(1);
    expect(chokepoints.articulationPoints[0]!.title).toBe('废弃客栈');
    expect(chokepoints.summaryMarkdown).toContain('废弃客栈');
    expect(chokepoints.summaryMarkdown).not.toContain('影阁地下总坛');
    expect(chokepoints.summaryMarkdown).not.toContain('faction-shadow');

    // Downstream envelopment analysis in uninformed character POV also uses facade title only
    const envelopment = computeEnvelopmentTimeDeltas(ws, {
      target: {
        actorId: 'char-hero',
        label: '林渊',
        startObjectId: 'obj-west',
        speedProfile: 'mortal_foot',
      },
      pursuers: [
        {
          actorId: 'guard',
          label: '巡逻兵',
          startObjectId: 'obj-east',
          speedProfile: 'mortal_foot',
        },
      ],
      exitObjectIds: ['obj-inn'],
      scope: {
        viewpointMode: 'character',
        viewpointCharacterId: 'char-hero',
        horizonEpisodeId: 'ep-05',
      },
    });
    expect(envelopment.exits[0]!.exitTitle).toBe('废弃客栈');
    expect(envelopment.summaryMarkdown).toContain('废弃客栈');
    expect(envelopment.summaryMarkdown).not.toContain('影阁地下总坛');

    // 2. Informed spy POV at ep-05: unlocked -> sees real title & properties
    const spyFiltered = filterAtlasWorkspaceForTopology(ws, {
      viewpointMode: 'character',
      viewpointCharacterId: 'char-spy',
      horizonEpisodeId: 'ep-05',
    });
    expect(spyFiltered.workspace.objects['obj-inn']!.title).toBe('影阁地下总坛');
    expect(spyFiltered.workspace.objects['obj-inn']!.properties?.controllingFactionId).toBe(
      'faction-shadow',
    );

    // 3. Reader after ep-10 unlock: sees real title & properties
    const readerUnlocked = filterAtlasWorkspaceForTopology(ws, {
      viewpointMode: 'reader',
      horizonEpisodeId: 'ep-10',
    });
    expect(readerUnlocked.workspace.objects['obj-inn']!.title).toBe('影阁地下总坛');
    expect(readerUnlocked.workspace.objects['obj-inn']!.properties?.secrets).toBe(
      '地窖暗门直通皇宫',
    );

    // 4. Author omniscient: sees real title & properties even at ep-05
    const authorFiltered = filterAtlasWorkspaceForTopology(ws, {
      viewpointMode: 'author_omniscient',
      horizonEpisodeId: 'ep-05',
    });
    expect(authorFiltered.workspace.objects['obj-inn']!.title).toBe('影阁地下总坛');
    expect(authorFiltered.workspace.objects['obj-inn']!.properties?.linkedPromiseId).toBe(
      'prom-shadow-hq',
    );
  });
});
