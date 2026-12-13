import { describe, expect, it } from 'vitest';
import {
  STANDARD_TRAVEL_SPEED_PROFILES,
  applyAtlasCommand,
  buildBootstrapAtlasWorkspace,
  compareAdjacentSceneTravel,
  computeCalibratedTravelRoute,
  ensureFiniteRouteCapability,
  estimateConnectionTravel,
  formatTravelDurationHours,
  makeAtlasCommand,
  queryRoute,
  readNarrativeSpatialExtension,
  readSpatialFogExtension,
  resolveTravelSpeedProfile,
  validateAtlasWorkspace,
  type AtlasWorkspace,
  type Connection,
  type NarrativeSpatialExtensionV1,
  type SpatialFogExtensionV1,
} from '../src/atlas';

function buildTravelTestWorkspace(options?: { includeUnmeasured?: boolean }): AtlasWorkspace {
  const base = buildBootstrapAtlasWorkspace('proj-travel', 'author-1', '东域行军图');
  const seeded = applyAtlasCommand(
    base,
    makeAtlasCommand(
      base,
      {
        operationId: 'op-seed-travel',
        projectId: 'proj-travel',
        actor: { id: 'author-1', kind: 'author' },
      },
      [
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-town',
          value: {
            objectId: 'obj-town',
            version: 0,
            kind: 'settlement',
            title: '青云镇',
            domainId: 'domain-main',
            frameId: 'frame-main',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-pass',
          value: {
            objectId: 'obj-pass',
            version: 0,
            kind: 'landmark',
            title: '断风关',
            domainId: 'domain-main',
            frameId: 'frame-main',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-capital',
          value: {
            objectId: 'obj-capital',
            version: 0,
            kind: 'settlement',
            title: '东域王都',
            domainId: 'domain-main',
            frameId: 'frame-main',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-road-1',
          value: {
            connectionId: 'conn-road-1',
            version: 0,
            from: { objectId: 'obj-town' },
            destination: { kind: 'object', objectId: 'obj-pass' },
            direction: 'bidirectional',
            passageKind: 'road',
            distance: { value: 36, unit: 'km' },
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-path-2',
          value: {
            connectionId: 'conn-path-2',
            version: 0,
            from: { objectId: 'obj-pass' },
            destination: { kind: 'object', objectId: 'obj-capital' },
            direction: 'bidirectional',
            passageKind: 'path',
            distance: { value: 18, unit: 'km' },
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-teleport',
          value: {
            connectionId: 'conn-teleport',
            version: 0,
            from: { objectId: 'obj-town' },
            destination: { kind: 'object', objectId: 'obj-capital' },
            direction: 'bidirectional',
            passageKind: 'teleport',
            condition: { kind: 'predicate', key: 'has_teleport_token', expected: true },
            duration: { value: 5, unit: 'min' },
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        ...(options?.includeUnmeasured
          ? [
              {
                op: 'put' as const,
                collection: 'objects' as const,
                id: 'obj-valley',
                value: {
                  objectId: 'obj-valley',
                  version: 0,
                  kind: 'landmark' as const,
                  title: '迷雾幽谷',
                  domainId: 'domain-main',
                  frameId: 'frame-main',
                  sourceRefs: [],
                  adoption: 'adopted' as const,
                },
              },
              {
                op: 'put' as const,
                collection: 'connections' as const,
                id: 'conn-unmeasured',
                value: {
                  connectionId: 'conn-unmeasured',
                  version: 0,
                  from: { objectId: 'obj-town' },
                  destination: { kind: 'object' as const, objectId: 'obj-valley' },
                  direction: 'bidirectional' as const,
                  passageKind: 'path' as const,
                  sourceRefs: [],
                  adoption: 'adopted' as const,
                },
              },
            ]
          : []),
      ],
      'design_revision',
    ),
  );
  expect(seeded.receipt.status).toBe('applied');
  return seeded.workspace;
}

describe('Wave 8B — TravelCalibration 动态速率引擎与文学自由度护栏', () => {
  it('内置五档标准预设与中文出行方式自动解析', () => {
    expect(STANDARD_TRAVEL_SPEED_PROFILES.mortal_foot.baseSpeedMetersPerHour).toBe(4_500);
    expect(STANDARD_TRAVEL_SPEED_PROFILES.fast_horse.baseSpeedMetersPerHour).toBe(18_000);
    expect(STANDARD_TRAVEL_SPEED_PROFILES.sword_flight.baseSpeedMetersPerHour).toBe(120_000);
    expect(STANDARD_TRAVEL_SPEED_PROFILES.modern_transit.baseSpeedMetersPerHour).toBe(80_000);
    expect(STANDARD_TRAVEL_SPEED_PROFILES.teleport_array.allowTeleport).toBe(true);

    expect(resolveTravelSpeedProfile('御剑疾行').profileId).toBe('sword_flight');
    expect(resolveTravelSpeedProfile('快马加鞭').profileId).toBe('fast_horse');
    expect(resolveTravelSpeedProfile('乘坐高铁').profileId).toBe('modern_transit');
    expect(resolveTravelSpeedProfile('空间传送阵').profileId).toBe('teleport_array');
    expect(resolveTravelSpeedProfile(undefined).profileId).toBe('mortal_foot');
    expect(formatTravelDurationHours(0)).toBe('瞬达');
    expect(formatTravelDurationHours(0.5)).toBe('约 30 分钟');
    expect(formatTravelDurationHours(26)).toBe('约 1 天 2 小时');
  });

  it('不同速率档案按 passageMultipliers 精确换算同路段耗时，并受传送条件与 allowTeleport 约束', () => {
    const ws = buildTravelTestWorkspace();

    // 凡人徒步：36km road @4.5km/h = 8h + 18km path @(4.5*0.65)km/h ≈ 6.154h -> total ≈ 14.154h
    const foot = computeCalibratedTravelRoute(ws, {
      fromObjectId: 'obj-town',
      toObjectId: 'obj-capital',
      speedProfile: 'mortal_foot',
    });
    expect(foot.reachable).toBe('true');
    expect(foot.durationQualification).toBe('resolved');
    expect(foot.objectIds).toEqual(['obj-town', 'obj-pass', 'obj-capital']);
    expect(foot.estimatedHours).toBeCloseTo(36 / 4.5 + 18 / (4.5 * 0.65), 3);

    // 快马驿道：36km road @18km/h = 2h + 18km path @(18*0.5)km/h = 2h -> total = 4h
    const horse = computeCalibratedTravelRoute(ws, {
      fromObjectId: 'obj-town',
      toObjectId: 'obj-capital',
      speedProfile: 'fast_horse',
    });
    expect(horse.reachable).toBe('true');
    expect(horse.durationQualification).toBe('resolved');
    expect(horse.estimatedHours).toBeCloseTo(4, 3);

    // 御剑飞行（无传送令牌时走常规路线：54km / 120km/h = 0.45h）
    const swordNoToken = computeCalibratedTravelRoute(ws, {
      fromObjectId: 'obj-town',
      toObjectId: 'obj-capital',
      speedProfile: 'sword_flight',
    });
    expect(swordNoToken.reachable).toBe('true');
    expect(swordNoToken.durationQualification).toBe('resolved');
    expect(swordNoToken.estimatedHours).toBeCloseTo(54 / 120, 3);
    expect(swordNoToken.optimal).toBe(false); // 传送阵条件 unknown，诚实标记非全局最优

    // 持有传送令牌 + 传送阵档案 -> 走 5 分钟直达传送阵
    const teleportWithToken = computeCalibratedTravelRoute(ws, {
      fromObjectId: 'obj-town',
      toObjectId: 'obj-capital',
      speedProfile: {
        ...STANDARD_TRAVEL_SPEED_PROFILES.teleport_array,
        conditionFacts: { has_teleport_token: true },
      },
    });
    expect(teleportWithToken.reachable).toBe('true');
    expect(teleportWithToken.durationQualification).toBe('resolved');
    expect(teleportWithToken.connectionIds).toEqual(['conn-teleport']);
    expect(teleportWithToken.estimatedHours).toBeCloseTo(5 / 60, 4);
    expect(teleportWithToken.optimal).toBe(true);
  });

  it('严格三值诚实逻辑：未标距离/耗时路段诚实标注 unresolved 且绝不胡编公里数或小时数', () => {
    const ws = buildTravelTestWorkspace({ includeUnmeasured: true });
    const unmeasuredConn = ws.connections['conn-unmeasured']!;
    const edgeEst = estimateConnectionTravel(unmeasuredConn, 'mortal_foot');
    expect(edgeEst.passable).toBe('true');
    expect(edgeEst.durationQualification).toBe('unresolved');
    expect(edgeEst.hours).toBeUndefined();
    expect(edgeEst.distanceMeters).toBeUndefined();
    expect(edgeEst.humanLabel).toContain('未标距离');

    const route = computeCalibratedTravelRoute(ws, {
      fromObjectId: 'obj-town',
      toObjectId: 'obj-valley',
      speedProfile: 'fast_horse',
    });
    expect(route.reachable).toBe('true');
    expect(route.hops).toBe(1);
    expect(route.durationQualification).toBe('unresolved');
    expect(route.estimatedHours).toBeUndefined();
    expect(route.unresolvedConnectionIds).toEqual(['conn-unmeasured']);
    expect(route.diagnostics.some((d) => d.code === 'unresolved-travel-distance')).toBe(true);

    // 中文时长单位也能准确换算
    const cnDurationConn: Connection = {
      ...unmeasuredConn,
      duration: { value: 2, unit: '时辰' },
    };
    const cnEst = estimateConnectionTravel(cnDurationConn, 'mortal_foot');
    expect(cnEst.durationQualification).toBe('resolved');
    expect(cnEst.hours).toBe(4);
  });

  it('ensureFiniteRouteCapability 安全升级旧空 compute 普通域，严格跳过含 ruleRefs 或 star/backroom 保留扩展的域', () => {
    const ws = buildTravelTestWorkspace();
    const legacyWs: AtlasWorkspace = {
      ...ws,
      domains: {
        ...ws.domains,
        'domain-main': {
          ...ws.domains['domain-main']!,
          capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
        },
        'domain-star': {
          domainId: 'domain-star',
          version: 0,
          title: '星海轨道域',
          geometryKind: 'plane',
          dimension: 2,
          capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
          ruleRefs: [],
          extensions: [
            {
              namespace: 'closure:star',
              schemaVersion: 1,
              payload: { trajectoryRef: { authority: 'closure:orbit', id: 'orb-1' } },
            },
          ],
        },
        'domain-backroom': {
          domainId: 'domain-backroom',
          version: 0,
          title: '非欧后室',
          geometryKind: 'topology',
          dimension: 2,
          capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
          ruleRefs: [],
          extensions: [
            {
              namespace: 'closure:backroom',
              schemaVersion: 1,
              payload: {
                reversible: false,
                entryRuleRef: { authority: 'closure:rule', id: 'r-1' },
              },
            },
          ],
        },
        'domain-ruled': {
          domainId: 'domain-ruled',
          version: 0,
          title: '自定义规则域',
          geometryKind: 'plane',
          dimension: 2,
          capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
          ruleRefs: [{ authority: 'closure:rule', id: 'custom-law' }],
        },
      },
    };

    // 旧工作区直接查 queryRoute 报错 unsupported
    expect(
      queryRoute(legacyWs, {
        fromObjectId: 'obj-town',
        toObjectId: 'obj-pass',
        metric: 'distance',
        unit: 'km',
        graphComplete: true,
      }).status,
    ).toBe('unsupported');

    const upgraded = ensureFiniteRouteCapability(legacyWs);
    expect(validateAtlasWorkspace(upgraded)).toEqual([]);
    // 原对象不被原地篡改
    expect(legacyWs.domains['domain-main']!.capabilities.compute).toEqual([]);
    expect(upgraded.domains['domain-main']!.capabilities.compute).toEqual(['finite-route']);
    // 含保留扩展或 ruleRefs 的域保持空 compute，不越权开启
    expect(upgraded.domains['domain-star']!.capabilities.compute).toEqual([]);
    expect(upgraded.domains['domain-backroom']!.capabilities.compute).toEqual([]);
    expect(upgraded.domains['domain-ruled']!.capabilities.compute).toEqual([]);

    const okRoute = queryRoute(upgraded, {
      fromObjectId: 'obj-town',
      toObjectId: 'obj-pass',
      metric: 'distance',
      unit: 'km',
      context: { facts: { has_teleport_token: false } },
      graphComplete: true,
    });
    expect(okRoute.status).toBe('satisfied');
    expect(okRoute.total).toBe(36);
  });

  it('相邻 SceneNode 防瞬移比对：超时发射 warning，而 freeform_override / montage_skip / hard_cut / flashback / art_overrides 全部降级 info 豁免', () => {
    const ws = buildTravelTestWorkspace();
    const s1 = { id: 'sc-1', title: '青云镇出发', storyTime: 1, storyTimeLabel: '第1日辰时' };
    const s2Continuous = {
      id: 'sc-2',
      title: '王都夜宴',
      storyTime: 2,
      storyTimeLabel: '第1日巳时',
    };

    // 2 小时时间窗 vs 凡人徒步 ~14.15 小时 -> warning（绝不阻断）
    const warnRes = compareAdjacentSceneTravel({
      workspace: ws,
      fromScene: s1,
      toScene: s2Continuous,
      fromObjectId: 'obj-town',
      toObjectId: 'obj-capital',
      speedProfile: 'mortal_foot',
    });
    expect(warnRes.severity).toBe('warning');
    expect(warnRes.alertLevel).toBe('warning_teleport');
    expect(warnRes.exempted).toBe(false);
    expect(warnRes.availableHours).toBe(2);

    // 同一距离换御剑飞行（0.45h <= 2h）-> ok
    const swordOk = compareAdjacentSceneTravel({
      workspace: ws,
      fromScene: s1,
      toScene: {
        ...s2Continuous,
        spatialTransition: { mode: 'continuous', travelModeHint: '御剑飞行' },
      },
      fromObjectId: 'obj-town',
      toObjectId: 'obj-capital',
    });
    expect(swordOk.severity).toBe('ok');
    expect(swordOk.alertLevel).toBe('ok');

    // 五类文学自由度豁免全部降级为 'info' + 'info_override'
    for (const mode of ['freeform_override', 'montage_skip', 'hard_cut', 'flashback'] as const) {
      const res = compareAdjacentSceneTravel({
        workspace: ws,
        fromScene: s1,
        toScene: {
          ...s2Continuous,
          spatialTransition: { mode, freeformOverride: { reason: `刻意使用 ${mode}` } },
        },
        fromObjectId: 'obj-town',
        toObjectId: 'obj-capital',
        speedProfile: 'mortal_foot',
      });
      expect(res.severity).toBe('info');
      expect(res.alertLevel).toBe('info_override');
      expect(res.exempted).toBe(true);
      expect(res.exemptionReason).toContain(mode);
    }

    // sceneGraph.art_overrides 豁免
    const artOvRes = compareAdjacentSceneTravel({
      workspace: ws,
      fromScene: s1,
      toScene: s2Continuous,
      fromObjectId: 'obj-town',
      toObjectId: 'obj-capital',
      speedProfile: 'mortal_foot',
      artOverrides: [{ check: 'spatial-teleport', scope: 'sc-2', reason: '意识流闪切镜头' }],
    });
    expect(artOvRes.severity).toBe('info');
    expect(artOvRes.alertLevel).toBe('info_override');
    expect(artOvRes.exempted).toBe(true);
    expect(artOvRes.exemptionReason).toContain('意识流闪切镜头');
  });

  it('readSpatialFogExtension 与 readNarrativeSpatialExtension 强类型解析命名空间扩展', () => {
    const fogExt: SpatialFogExtensionV1 = {
      namespace: 'closure:spatial-fog',
      schemaVersion: 1,
      payload: {
        defaultVisibility: 'secret_author_only',
        discoveredByCharacterIds: ['char-lin'],
        readerUnlockedAtEpisodeId: 'ep-12',
        surfaceFacadeTitle: '废弃矿洞',
        linkedPromiseId: 'prm-portal',
        linkedInfoReleaseEntryId: 'ir-portal',
      },
    };
    const narrativeExt: NarrativeSpatialExtensionV1 = {
      namespace: 'closure:narrative-spatial',
      schemaVersion: 1,
      payload: {
        mapTierRank: 2,
        powerCeilingLabel: '金丹后期',
        controllingFactionId: 'fac-qingyun',
        controlStatus: 'contested',
        tacticalTraits: ['高地易守', '单一峡谷出口'],
        damageSummary: '西门箭楼损毁',
      },
    };
    expect(readSpatialFogExtension([fogExt])).toEqual(fogExt.payload);
    expect(readNarrativeSpatialExtension([narrativeExt])).toEqual(narrativeExt.payload);
    expect(readSpatialFogExtension([])).toBeUndefined();
    expect(readNarrativeSpatialExtension(undefined)).toBeUndefined();
  });
});
