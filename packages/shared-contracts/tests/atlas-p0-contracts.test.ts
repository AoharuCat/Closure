import { describe, expect, it } from 'vitest';
import {
  applyEpisodeActions,
  applyOutlineV2Actions,
  atlasStoryChangeDescriptorSchema,
  atlasStoryChangeProposalKindSchema,
  buildBootstrapAtlasCommand,
  buildBootstrapAtlasWorkspace,
  buildStoryPatchesFromDescriptor,
  episodeOutlineSchema,
  outlinePhaseSchema,
  sceneNodeSchema,
  storyUnitSchema,
} from '../src';
import { chapterBriefSchema, microSpatialTacticalPacketSchema } from '../src/agent-tools';
import { extractAtlasBindingTargetId as extractFromRoot } from '../src/server';
import { mediaUseSchema, studioContextInputSchema } from '../src/contracts/image-studio';
import {
  applyAtlasCommand,
  applyStoryPatch,
  extractAtlasBindingTargetId as extractFromAtlas,
  isStoryPatches,
  makeAtlasCommand,
  queryRoute,
  validateAtlasWorkspace,
  type AuthorityRef,
  type NarrativeSpatialExtensionV1,
  type SpatialBinding,
  type SpatialFogExtensionV1,
  type SpatialObject,
} from '../src/atlas';

describe('Wave 8 Stage 0 — Atlas P0 契约底座（Dijkstra 解锁 & 单源 extractAtlasBindingTargetId）', () => {
  it('P0-1: buildBootstrapAtlasCommand 默认空间域开启 finite-route，空图建边后 Dijkstra 最短路直接算出路径', () => {
    const cmd = buildBootstrapAtlasCommand('proj-dijkstra', 'author-1', '青云疆域图');
    const domainDelta = cmd.deltas.find((d) => d.op === 'put' && d.collection === 'domains');
    expect(domainDelta?.op).toBe('put');
    if (domainDelta?.op === 'put' && domainDelta.collection === 'domains') {
      expect(domainDelta.value.capabilities.compute).toContain('finite-route');
    }

    const base = buildBootstrapAtlasWorkspace('proj-dijkstra', 'author-1', '青云疆域图');
    expect(validateAtlasWorkspace(base)).toEqual([]);
    expect(base.domains['domain-main'].capabilities.compute).toContain('finite-route');

    const seeded = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        {
          operationId: 'op-seed-route',
          projectId: 'proj-dijkstra',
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
              title: '京城',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
          {
            op: 'put',
            collection: 'connections',
            id: 'conn-town-pass',
            value: {
              connectionId: 'conn-town-pass',
              version: 0,
              from: { objectId: 'obj-town' },
              destination: { kind: 'object', objectId: 'obj-pass' },
              direction: 'bidirectional',
              passageKind: 'road',
              distance: { value: 3, unit: 'km' },
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
          {
            op: 'put',
            collection: 'connections',
            id: 'conn-pass-capital',
            value: {
              connectionId: 'conn-pass-capital',
              version: 0,
              from: { objectId: 'obj-pass' },
              destination: { kind: 'object', objectId: 'obj-capital' },
              direction: 'bidirectional',
              passageKind: 'road',
              distance: { value: 4, unit: 'km' },
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
        ],
        'design_revision',
      ),
    );
    expect(seeded.receipt.status).toBe('applied');
    expect(validateAtlasWorkspace(seeded.workspace)).toEqual([]);

    const distanceRoute = queryRoute(seeded.workspace, {
      fromObjectId: 'obj-town',
      toObjectId: 'obj-capital',
      metric: 'distance',
      unit: 'km',
      graphComplete: true,
    });
    expect(distanceRoute.status).toBe('satisfied');
    expect(distanceRoute.reachable).toBe('true');
    expect(distanceRoute.optimal).toBe(true);
    expect(distanceRoute.objectIds).toEqual(['obj-town', 'obj-pass', 'obj-capital']);
    expect(distanceRoute.connectionIds).toEqual(['conn-town-pass', 'conn-pass-capital']);
    expect(distanceRoute.total).toBe(7);
    expect(distanceRoute.diagnostics).toEqual([]);

    const hopRoute = queryRoute(seeded.workspace, {
      fromObjectId: 'obj-town',
      toObjectId: 'obj-capital',
      metric: 'hops',
      graphComplete: true,
    });
    expect(hopRoute.status).toBe('satisfied');
    expect(hopRoute.reachable).toBe('true');
    expect(hopRoute.total).toBe(2);
    expect(hopRoute.objectIds).toEqual(['obj-town', 'obj-pass', 'obj-capital']);
  });

  it('P0-2: extractAtlasBindingTargetId 同时从根包与 /atlas 单源导出，并正确处理前缀、裸 ID、跨类拒配与 archive-unbound', () => {
    expect(extractFromRoot).toBe(extractFromAtlas);

    // String prefixed & legacy bare IDs
    expect(extractFromRoot('location:loc-01')).toBe('loc-01');
    expect(extractFromRoot('location:loc-01', 'location')).toBe('loc-01');
    expect(extractFromRoot('scene:sc-01')).toBe('sc-01');
    expect(extractFromRoot('scene:sc-01', 'scene')).toBe('sc-01');
    expect(extractFromRoot('loc-01')).toBe('loc-01');
    expect(extractFromRoot('loc-01', 'location')).toBe('loc-01');
    expect(extractFromRoot('sc-01', 'scene')).toBe('sc-01');
    expect(extractFromRoot('setting:card-01', 'setting')).toBe('card-01');

    // Cross-kind prefix mismatch returns undefined
    expect(extractFromRoot('scene:sc-01', 'location')).toBeUndefined();
    expect(extractFromRoot('location:loc-01', 'scene')).toBeUndefined();
    expect(extractFromRoot('location:loc-01', 'setting')).toBeUndefined();

    // Preserves colons inside bare IDs
    expect(extractFromRoot('location:ch1:loc-inn', 'location')).toBe('ch1:loc-inn');
    expect(extractFromRoot('ch1:loc-inn', 'location')).toBe('ch1:loc-inn');
    expect(extractFromRoot('location:scene:nested', 'location')).toBe('scene:nested');

    // Empty / whitespace / prefix-only inputs
    expect(extractFromRoot('')).toBeUndefined();
    expect(extractFromRoot('   ')).toBeUndefined();
    expect(extractFromRoot('location:')).toBeUndefined();
    expect(extractFromRoot('scene:   ', 'scene')).toBeUndefined();
    expect(extractFromRoot(null)).toBeUndefined();
    expect(extractFromRoot(undefined)).toBeUndefined();

    // Canonical closure:atlas-target AuthorityRef & SpatialBinding (matches bindingTargets.ts:12-14)
    const canonicalLocRef: AuthorityRef = {
      authority: 'closure:atlas-target',
      id: 'location:loc-academy',
      revision: 'rev-1',
      payload: {
        kind: 'location',
        id: 'loc-academy',
        source: {
          work: { namespace: 'project', workId: 'w-1', registryId: 'proj-1' },
          domain: 'creative-field',
          sourceId: 'asset_cards',
        },
      },
    };
    const canonicalLocBinding: SpatialBinding = {
      bindingId: 'bind-loc',
      version: 0,
      objectId: 'obj-1',
      targetKind: 'location',
      target: canonicalLocRef,
      relationKind: 'represents',
    };
    expect(extractFromRoot(canonicalLocRef)).toBe('loc-academy');
    expect(extractFromRoot(canonicalLocRef, 'location')).toBe('loc-academy');
    expect(extractFromRoot(canonicalLocRef, 'scene')).toBeUndefined();
    expect(extractFromRoot(canonicalLocBinding)).toBe('loc-academy');
    expect(extractFromRoot(canonicalLocBinding, 'location')).toBe('loc-academy');
    expect(extractFromRoot(canonicalLocBinding, 'scene')).toBeUndefined();

    // Contradictory payload vs id is rejected
    const tamperedRef: AuthorityRef = {
      authority: 'closure:atlas-target',
      id: 'location:loc-a',
      payload: { kind: 'location', id: 'loc-b' },
    };
    expect(extractFromRoot(tamperedRef, 'location')).toBeUndefined();

    // Archive-unbound ref is never mistaken for a live local target
    const unboundRef: AuthorityRef = {
      authority: 'closure:atlas-archive-unbound',
      id: 'location:loc-academy',
      payload: {
        schemaVersion: 1,
        targetWorkId: 'w-2',
        operationId: 'op-import',
        zipSha256: 'a'.repeat(64),
        sourceProjectId: 'proj-old',
        slot: 'bindings.bind-loc.target',
        original: { authority: 'closure:atlas-target', id: 'location:loc-academy' },
      },
    };
    expect(extractFromRoot(unboundRef, 'location')).toBeUndefined();
    expect(
      extractFromRoot(
        {
          bindingId: 'bind-unbound',
          version: 0,
          objectId: 'obj-1',
          targetKind: 'location',
          target: unboundRef,
          relationKind: 'represents',
        },
        'location',
      ),
    ).toBeUndefined();
  });
});

describe('Wave 8B Batch 8B.1 — 全项目空间生态增量契约（100% Additive Optional 零迁移）', () => {
  it('SpatialFogExtensionV1 & NarrativeSpatialExtensionV1 兼容 schemaVersion: 1 并通过 validateAtlasWorkspace', () => {
    const base = buildBootstrapAtlasWorkspace('proj-w8b', 'author-1', '东域总图');
    const fogExt: SpatialFogExtensionV1 = {
      namespace: 'closure:spatial-fog',
      schemaVersion: 1,
      payload: {
        defaultVisibility: 'secret_author_only',
        discoveredByCharacterIds: ['char-lin'],
        readerUnlockedAtEpisodeId: 'ep-10',
        surfaceFacadeTitle: '荒废古井',
        linkedPromiseId: 'prm-secret-well',
        linkedInfoReleaseEntryId: 'ir-well',
      },
    };
    const narrativeExt: NarrativeSpatialExtensionV1 = {
      namespace: 'closure:narrative-spatial',
      schemaVersion: 1,
      payload: {
        mapTierRank: 1,
        powerCeilingLabel: '筑基圆满',
        controllingFactionId: 'fac-qingyun',
        controlStatus: 'controlled',
        tacticalTraits: ['孤峰险道', '灵脉节点'],
      },
    };
    const res = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        {
          operationId: 'op-ext-obj',
          projectId: 'proj-w8b',
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-well',
            value: {
              objectId: 'obj-well',
              version: 0,
              kind: 'landmark',
              title: '上古传送阵眼',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
              extensions: [fogExt, narrativeExt],
            },
          },
        ],
        'design_revision',
      ),
    );
    expect(res.receipt.status).toBe('applied');
    expect(res.workspace.schemaVersion).toBe(1);
    expect(validateAtlasWorkspace(res.workspace)).toEqual([]);
  });

  it('atlas-sync-review update_territory_control 完整支持编译 StoryPatch、story_change 提交与 applyStoryPatch 投影', () => {
    expect(atlasStoryChangeProposalKindSchema.options).toContain('update_territory_control');

    const base = buildBootstrapAtlasWorkspace('proj-terr', 'author-1', '边疆图');
    const seeded = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        {
          operationId: 'op-seed-fort',
          projectId: 'proj-terr',
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-fort',
            value: {
              objectId: 'obj-fort',
              version: 0,
              kind: 'settlement',
              title: '铁壁关',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
              properties: { controllingFactionId: 'fac-north', controlStatus: 'controlled' },
            },
          },
        ],
        'design_revision',
      ),
    );
    expect(seeded.receipt.status).toBe('applied');
    const fort = seeded.workspace.objects['obj-fort']!;

    const descriptor = atlasStoryChangeDescriptorSchema.parse({
      kind: 'update_territory_control',
      objectId: 'obj-fort',
      expectedVersion: fort.version,
      controllingFactionId: 'fac-invader',
      controlStatus: 'besieged',
      territoryColor: '#8b1e24',
      reason: '第 12 章夜袭合围铁壁关',
    });
    const patches = buildStoryPatchesFromDescriptor(seeded.workspace, descriptor);
    expect(patches).toHaveLength(1);
    expect(isStoryPatches(patches)).toBe(true);

    const committed = applyAtlasCommand(
      seeded.workspace,
      {
        operationId: 'op-terr-siege',
        projectId: 'proj-terr',
        baseRevision: seeded.workspace.revision,
        actor: { id: 'author-1', kind: 'author' },
        intent: 'story_change',
        preconditions: [],
        deltas: [],
        eventRef: {
          authority: 'closure:story',
          id: 'ev-ep12',
          payload: { episodeId: 'ep-12', storyTime: 12 },
        },
        qualificationRef: { authority: 'closure:time', id: 'ord-12' },
        storyPatches: patches,
      },
      { check: () => [] },
    );
    expect(committed.receipt.status).toBe('applied');
    // 原始底图设计未被污染
    expect(committed.workspace.objects['obj-fort']!.properties?.controlStatus).toBe('controlled');
    // 经 applyStoryPatch 投影得到新势力版图态
    const projected = applyStoryPatch(
      committed.workspace.objects['obj-fort']!,
      patches[0]!,
    ) as SpatialObject;
    expect(projected.properties?.controllingFactionId).toBe('fac-invader');
    expect(projected.properties?.controlStatus).toBe('besieged');
    expect(projected.properties?.territoryColor).toBe('#8b1e24');
    expect(projected.properties?.territoryChangeReason).toBe('第 12 章夜袭合围铁壁关');

    // 支持 controllingFactionId: null（沦陷废墟）
    const ruinsPatches = buildStoryPatchesFromDescriptor(seeded.workspace, {
      kind: 'update_territory_control',
      objectId: 'obj-fort',
      expectedVersion: fort.version,
      controllingFactionId: null,
      controlStatus: 'ruins',
    });
    const ruinsProjected = applyStoryPatch(fort, ruinsPatches[0]!) as SpatialObject;
    expect(ruinsProjected.properties?.controllingFactionId).toBeNull();
    expect(ruinsProjected.properties?.controlStatus).toBe('ruins');
  });

  it('chapter-brief microSpatialTacticalPacketSchema 与 ChapterBrief.spatialTacticalPacket 向后兼容', () => {
    // 老项目无 spatialTacticalPacket 仍完全合法
    const legacyBrief = chapterBriefSchema.parse({ goal: '潜入城门' });
    expect(legacyBrief.spatialTacticalPacket).toBeUndefined();

    const packet = microSpatialTacticalPacketSchema.parse({
      mapRevision: 3,
      povMode: 'character',
      activeLocations: [
        {
          objectId: 'obj-gate',
          locationId: 'loc-gate',
          title: '西城门',
          kind: 'building',
          hierarchyPath: ['北境', '凛冬城', '西城门'],
          sensoryAnchor: '风雪凛冽；青石斑驳',
          tacticalTraits: ['单一瓮城出口'],
          controllingFaction: '北境军(besieged)',
          damageOrStoryState: 'damaged：城门包铁被攻城锤撞裂',
          customTableMetrics: ['守军=420', '粮草=7日'],
          oneHopNeighbors: [
            {
              objectId: 'obj-market',
              title: '西市',
              passageKind: 'road',
              direction: 'bidirectional',
              passableStatus: 'open',
              travelEstimate: '约 15 分钟',
            },
          ],
          nearbyCharacters: [
            {
              characterId: 'char-rival',
              name: '血煞长老',
              distanceHops: 1,
              relationHint: '生死宿敌',
            },
          ],
        },
      ],
      arrivalTransitions: [
        {
          fromTitle: '断魂桥',
          toTitle: '西城门',
          routeSummary: '1 跳，约 30 分钟（凡人徒步）',
          alertLevel: 'ok',
        },
      ],
      fogBoundaries: ['【未知密道/暗区隔离】角色尚不知晓隐藏暗道'],
    });
    const briefWithPacket = chapterBriefSchema.parse({
      goal: '守门',
      spatialTacticalPacket: packet,
    });
    expect(briefWithPacket.spatialTacticalPacket?.mapRevision).toBe(3);
    expect(briefWithPacket.spatialTacticalPacket?.povMode).toBe('character');
  });

  it('image-studio returnTarget 与 mediaUseSchema 扩展 atlas-map / atlas-object / atlas-base-image / atlas-landmark-visual', () => {
    const baseCtx = {
      novelId: 'n1',
      sourceId: 'atlas:map-main',
      expectedSourceRevision: 'rev-1',
      horizon: null,
      storyTime: null,
      viewpoint: null,
      referenceRoles: [],
    };
    const mapTarget = studioContextInputSchema.parse({
      ...baseCtx,
      returnTarget: { kind: 'atlas-map', mapId: 'map-main' },
    });
    expect(mapTarget.returnTarget).toEqual({ kind: 'atlas-map', mapId: 'map-main' });

    const objTarget = studioContextInputSchema.parse({
      ...baseCtx,
      returnTarget: { kind: 'atlas-object', objectId: 'obj-fort', mapId: 'map-main' },
    });
    expect(objTarget.returnTarget).toEqual({
      kind: 'atlas-object',
      objectId: 'obj-fort',
      mapId: 'map-main',
    });

    const objTargetNoMap = studioContextInputSchema.parse({
      ...baseCtx,
      returnTarget: { kind: 'atlas-object', objectId: 'obj-fort' },
    });
    expect(objTargetNoMap.returnTarget).toEqual({ kind: 'atlas-object', objectId: 'obj-fort' });

    expect(
      mediaUseSchema.parse({ kind: 'atlas-base-image', subjectId: 'map-main', slot: 'base' }),
    ).toEqual({ kind: 'atlas-base-image', subjectId: 'map-main', slot: 'base' });
    expect(
      mediaUseSchema.parse({
        kind: 'atlas-landmark-visual',
        subjectId: 'obj-fort',
        slot: 'ruins-v1',
      }),
    ).toEqual({ kind: 'atlas-landmark-visual', subjectId: 'obj-fort', slot: 'ruins-v1' });
    // Strict mode still rejects invalid slot for atlas-base-image
    expect(
      mediaUseSchema.safeParse({ kind: 'atlas-base-image', subjectId: 'map-main', slot: 'wrong' })
        .success,
    ).toBe(false);
  });

  it('creative-fields 严格 Additive Optional 扩展 outlinePhase.spatial_anchor / storyUnit.spatial_trajectory / sceneNode.spatialTransition & location_refs', () => {
    // 1. 老数据无新字段 100% 兼容
    expect(outlinePhaseSchema.parse({ id: 'p1', title: '第一卷' }).spatial_anchor).toBeUndefined();
    expect(storyUnitSchema.parse({ id: 'u1', title: '单元一' }).spatial_trajectory).toBeUndefined();
    const legacyScene = sceneNodeSchema.parse({
      id: 'sc1',
      storyTime: 1,
      presentationOrder: { chapter: 0, pos: 0 },
    });
    expect(legacyScene.spatialTransition).toBeUndefined();
    expect(legacyScene.location_refs).toBeUndefined();

    // 2. 新字段完整解析
    const phase = outlinePhaseSchema.parse({
      id: 'p1',
      title: '东域青云卷',
      spatial_anchor: {
        primaryDomainId: 'domain-main',
        primaryMapId: 'map-main',
        primaryRegionObjectId: 'obj-east',
        mapTierRank: 1,
        transitionPrecursors: [
          { kind: 'upper_envoy', summary: '中州巡察使降临青云宗', targetEpisodeId: 'ep-18' },
          { kind: 'ceiling_reached', summary: '主角登顶东域金丹第一' },
          { kind: 'gateway_or_crisis', summary: '跨洲古传送阵十年一启' },
        ],
        freeformOverride: { enabled: false, reason: '标准换图节奏' },
      },
    });
    expect(phase.spatial_anchor?.transitionPrecursors).toHaveLength(3);

    const unit = storyUnitSchema.parse({
      id: 'u-expedition',
      title: '北漠夺药前提线',
      spatial_trajectory: {
        originObjectId: 'obj-sect',
        waypointObjectIds: ['obj-pass', 'obj-oasis'],
        destinationObjectId: 'obj-ruins',
        prerequisiteExpedition: {
          targetLineId: 'line-main',
          objectiveKind: 'treasure',
          returnRequired: true,
        },
      },
    });
    expect(unit.spatial_trajectory?.waypointObjectIds).toEqual(['obj-pass', 'obj-oasis']);

    const scene = sceneNodeSchema.parse({
      id: 'sc2',
      storyTime: 5,
      presentationOrder: { chapter: 1, pos: 1 },
      location_refs: ['loc-gate', 'loc-market'],
      spatialTransition: {
        mode: 'montage_skip',
        travelModeHint: '三日后快马抵京',
        freeformOverride: { reason: '省去枯燥赶路描写' },
      },
    });
    expect(scene.spatialTransition?.mode).toBe('montage_skip');
    expect(scene.location_refs).toEqual(['loc-gate', 'loc-market']);

    // 3. Action projector 支持更新与 null 清除
    const outlineAfterUpdate = applyOutlineV2Actions(
      { phases: [{ ...phase, story_units: [unit] }], major_turning_points: [], constraints: [] },
      [
        { op: 'update_phase', phaseId: 'p1', patch: { spatial_anchor: null } },
        {
          op: 'update_story_unit',
          phaseId: 'p1',
          unitId: 'u-expedition',
          patch: { spatial_trajectory: null },
        },
      ],
    );
    expect(outlineAfterUpdate.phases[0]!.spatial_anchor).toBeUndefined();
    expect(outlineAfterUpdate.phases[0]!.story_units?.[0]!.spatial_trajectory).toBeUndefined();

    const ep = episodeOutlineSchema.parse({
      id: 'ep-2',
      index: 1,
      title: '快切抵京',
      spatialTransition: { mode: 'hard_cut' },
    });
    expect(ep.spatialTransition?.mode).toBe('hard_cut');
    const clearedEps = applyEpisodeActions(
      [ep],
      [{ op: 'update_episode', episodeId: 'ep-2', patch: { spatialTransition: null } }],
    );
    expect(clearedEps[0]!.spatialTransition).toBeUndefined();
  });
});
