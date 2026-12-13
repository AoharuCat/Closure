import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  buildBootstrapAtlasWorkspace,
  buildNativeReadContext,
  buildStoryPatchesFromDescriptor,
  customWorldTableDefSchema,
  episodeOutlineSchema,
  sceneNodeSchema,
  type AssetCard,
  type NativeReadContext,
  type RelationshipGraph,
  type SceneGraph,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  makeAtlasCommand,
  serializeAtlasDocument,
  undoAtlasCommand,
  type AtlasBeliefField,
  type AtlasWorkspace,
  type NarrativeSpatialExtensionV1,
  type SpatialFogExtensionV1,
} from '@closure/shared-contracts/atlas';
import { compileSharedStoryContext } from '../src/context/sharedStoryContext';
import {
  compactSpatialTacticalPacket,
  loadSafeAtlasPreloadSync,
  projectAtlasHistoryAsOfT,
  summarizeAtlasWorkspace,
} from '../src/nodes/world-sim-precheck';

const req = createRequire(import.meta.url);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function hashObj(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function makeReadCtx(opts: {
  pov?: 'author' | 'reader' | 'character';
  characterId?: string;
  storyTime?: number;
  targetEpisodeId?: string;
}): NativeReadContext {
  const charId = opts.characterId ?? 'char-lin';
  const res = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: 'target-chapter',
      pov: opts.pov ?? 'author',
      ...(opts.pov === 'character' ? { characterSubjectId: charId } : {}),
      ...(opts.storyTime !== undefined ? { storyTime: opts.storyTime } : {}),
    },
    projectPath: '/proj-w8b',
    sessionId: 'sess-w8b',
    workId: 'w-w8b',
    originalRequestId: 'req-w8b',
    targetEpisodeId: opts.targetEpisodeId ?? 'ep-2',
    episodeOutlines: [
      { id: 'ep-1', index: 0 },
      { id: 'ep-2', index: 1 },
      { id: 'ep-3', index: 2 },
    ],
    novelChapters: [
      { id: 'ch-1', sort_order: 0 },
      { id: 'ch-2', sort_order: 1 },
      { id: 'ch-3', sort_order: 2 },
    ],
    characterCardIds: [charId],
    characterSubjects: [{ cardId: charId, subjectId: charId }],
    storyTimeEndByEpisode: [
      { episodeId: 'ep-1', storyTimeEnd: 10 },
      { episodeId: 'ep-2', storyTimeEnd: 20 },
    ],
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    hash: hashObj,
  });
  if (!res.ok) throw new Error(res.reason);
  return res.context;
}

function buildRichAtlasWorkspace(): AtlasWorkspace {
  const boot = buildBootstrapAtlasWorkspace('proj-w8b', 'author-1', '东域疆域图', {
    domainId: 'dom-east',
    frameId: 'frame-east',
    mapId: 'map-east',
    layerId: 'layer-base',
  });

  const eastExt: NarrativeSpatialExtensionV1 = {
    namespace: 'closure:narrative-spatial',
    schemaVersion: 1,
    payload: {
      mapTierRank: 1,
      powerCeilingLabel: '金丹后期',
      controllingFactionId: 'fac-qingyun',
      controlStatus: 'controlled',
      tacticalTraits: ['群山环抱'],
    },
  };
  const gateExt: NarrativeSpatialExtensionV1 = {
    namespace: 'closure:narrative-spatial',
    schemaVersion: 1,
    payload: {
      tacticalTraits: ['高地易守', '单一峡谷出口'],
    },
  };
  const mineFogExt: SpatialFogExtensionV1 = {
    namespace: 'closure:spatial-fog',
    schemaVersion: 1,
    payload: {
      defaultVisibility: 'secret_author_only',
      surfaceFacadeTitle: '废弃矿洞',
      surfaceFacadeNote: '洞口藤蔓垂挂、阴风阵阵，看似多年无人问津',
      linkedPromiseId: 'prm-ancient-portal',
    },
  };
  const secretTunnelFogExt: SpatialFogExtensionV1 = {
    namespace: 'closure:spatial-fog',
    schemaVersion: 1,
    payload: {
      defaultVisibility: 'secret_author_only',
      discoveredByCharacterIds: ['char-villain'],
      linkedPromiseId: 'prm-secret-tunnel',
    },
  };

  const seeded = applyAtlasCommand(
    boot,
    makeAtlasCommand(
      boot,
      {
        operationId: 'op-seed-rich',
        projectId: 'proj-w8b',
        actor: { id: 'author-1', kind: 'author' },
      },
      [
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-east',
          value: {
            objectId: 'obj-east',
            version: 0,
            domainId: 'dom-east',
            frameId: 'frame-east',
            kind: 'region',
            title: '东域',
            sourceRefs: [],
            adoption: 'adopted',
            extensions: [eastExt],
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-sect',
          value: {
            objectId: 'obj-sect',
            version: 0,
            domainId: 'dom-east',
            frameId: 'frame-east',
            parentObjectId: 'obj-east',
            kind: 'settlement',
            title: '青云宗',
            locationId: 'loc-sect',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-gate',
          value: {
            objectId: 'obj-gate',
            version: 0,
            domainId: 'dom-east',
            frameId: 'frame-east',
            parentObjectId: 'obj-sect',
            kind: 'building',
            title: '断风山门',
            locationId: 'loc-gate',
            eventRef: {
              authority: 'closure:story',
              id: 'ev-ep1',
              payload: { episodeId: 'ep-1', storyTime: 5 },
            },
            sourceRefs: [],
            adoption: 'adopted',
            extensions: [gateExt],
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-market',
          value: {
            objectId: 'obj-market',
            version: 0,
            domainId: 'dom-east',
            frameId: 'frame-east',
            parentObjectId: 'obj-east',
            kind: 'settlement',
            title: '山脚坊市',
            locationId: 'loc-market',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-mine',
          value: {
            objectId: 'obj-mine',
            version: 0,
            domainId: 'dom-east',
            frameId: 'frame-east',
            parentObjectId: 'obj-sect',
            kind: 'landmark',
            title: '上古跨洲传送阵',
            locationId: 'loc-mine',
            sourceRefs: [],
            adoption: 'adopted',
            extensions: [mineFogExt],
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-vault',
          value: {
            objectId: 'obj-vault',
            version: 0,
            domainId: 'dom-east',
            frameId: 'frame-east',
            parentObjectId: 'obj-sect',
            kind: 'room',
            title: '宗主秘库密室',
            sourceRefs: [],
            adoption: 'adopted',
            extensions: [
              {
                namespace: 'closure:spatial-fog',
                schemaVersion: 1,
                payload: {
                  defaultVisibility: 'secret_author_only',
                  discoveredByCharacterIds: ['char-villain'],
                  linkedPromiseId: 'prm-vault',
                },
              },
            ],
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-gate-market',
          value: {
            connectionId: 'conn-gate-market',
            version: 0,
            from: { objectId: 'obj-gate' },
            destination: { kind: 'object', objectId: 'obj-market' },
            direction: 'bidirectional',
            passageKind: 'road',
            distance: { value: 9, unit: 'km' },
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-gate-mine',
          value: {
            connectionId: 'conn-gate-mine',
            version: 0,
            from: { objectId: 'obj-gate' },
            destination: { kind: 'object', objectId: 'obj-mine' },
            direction: 'bidirectional',
            passageKind: 'path',
            distance: { value: 2, unit: 'km' },
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-secret-tunnel',
          value: {
            connectionId: 'conn-secret-tunnel',
            version: 0,
            from: { objectId: 'obj-gate' },
            destination: { kind: 'object', objectId: 'obj-vault' },
            direction: 'bidirectional',
            passageKind: 'door',
            distance: { value: 100, unit: 'm' },
            sourceRefs: [],
            adoption: 'adopted',
            extensions: [secretTunnelFogExt],
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-gate-sealed',
          value: {
            connectionId: 'conn-gate-sealed',
            version: 0,
            from: { objectId: 'obj-gate' },
            destination: { kind: 'object', objectId: 'obj-sect' },
            direction: 'bidirectional',
            passageKind: 'stairs',
            duration: { value: 30, unit: 'min' },
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
      ],
      'design_revision',
    ),
  );
  expect(seeded.receipt.status).toBe('applied');

  // Story patch at T=8 (ep-1): 断风山门西墙战损 + 势力受围
  const gateObj = seeded.workspace.objects['obj-gate']!;
  const damagePatches = buildStoryPatchesFromDescriptor(seeded.workspace, {
    kind: 'update_object_state',
    objectId: 'obj-gate',
    expectedVersion: gateObj.version,
    state: 'damaged',
    properties: {
      damageSummary: { after: '西墙在前章雷火战中被轰塌半幅' },
    },
  });
  const afterDamage = applyAtlasCommand(
    seeded.workspace,
    {
      operationId: 'op-ep1-damage',
      projectId: 'proj-w8b',
      baseRevision: seeded.workspace.revision,
      actor: { id: 'author-1', kind: 'author' },
      intent: 'story_change',
      preconditions: [],
      deltas: [],
      eventRef: {
        authority: 'closure:story',
        id: 'ev-ep1-battle',
        payload: { episodeId: 'ep-1', storyTime: 8 },
      },
      qualificationRef: { authority: 'closure:time', id: 'ord-8' },
      storyPatches: damagePatches,
    },
    { check: () => [] },
  );
  expect(afterDamage.receipt.status).toBe('applied');

  // Story patch at T=9 (ep-1): 势力围城 update_territory_control
  const terrPatches = buildStoryPatchesFromDescriptor(afterDamage.workspace, {
    kind: 'update_territory_control',
    objectId: 'obj-gate',
    expectedVersion: gateObj.version,
    controllingFactionId: 'fac-blood',
    controlStatus: 'besieged',
    reason: '血煞宗先遣队兵临断风山门',
  });
  const afterTerr = applyAtlasCommand(
    afterDamage.workspace,
    {
      operationId: 'op-ep1-siege',
      projectId: 'proj-w8b',
      baseRevision: afterDamage.workspace.revision,
      actor: { id: 'author-1', kind: 'author' },
      intent: 'story_change',
      preconditions: [],
      deltas: [],
      eventRef: {
        authority: 'closure:story',
        id: 'ev-ep1-siege',
        payload: { episodeId: 'ep-1', storyTime: 9 },
      },
      qualificationRef: { authority: 'closure:time', id: 'ord-9' },
      storyPatches: terrPatches,
    },
    { check: () => [] },
  );
  expect(afterTerr.receipt.status).toBe('applied');

  // Future story patch at T=30 (ep-3): 坊市沦陷 — 在 T=10 时绝不应泄露！
  const marketObj = afterTerr.workspace.objects['obj-market']!;
  const futurePatches = buildStoryPatchesFromDescriptor(afterTerr.workspace, {
    kind: 'destroy_or_seal',
    targetCollection: 'objects',
    targetId: 'obj-market',
    expectedVersion: marketObj.version,
    mode: 'destroy',
    reason: '第三章未来屠城剧透',
  });
  const afterFuture = applyAtlasCommand(
    afterTerr.workspace,
    {
      operationId: 'op-ep3-future-ruin',
      projectId: 'proj-w8b',
      baseRevision: afterTerr.workspace.revision,
      actor: { id: 'author-1', kind: 'author' },
      intent: 'story_change',
      preconditions: [],
      deltas: [],
      eventRef: {
        authority: 'closure:story',
        id: 'ev-ep3-ruin',
        payload: { episodeId: 'ep-3', storyTime: 30 },
      },
      qualificationRef: { authority: 'closure:time', id: 'ord-30' },
      storyPatches: futurePatches,
    },
    { check: () => [] },
  );
  expect(afterFuture.receipt.status).toBe('applied');

  // Undone story patch: 撤销的封印不应生效
  const connStairs = afterFuture.workspace.connections['conn-gate-sealed']!;
  const sealPatches = buildStoryPatchesFromDescriptor(afterFuture.workspace, {
    kind: 'destroy_or_seal',
    targetCollection: 'connections',
    targetId: 'conn-gate-sealed',
    expectedVersion: connStairs.version,
    mode: 'seal',
  });
  const sealedTmp = applyAtlasCommand(
    afterFuture.workspace,
    {
      operationId: 'op-tmp-seal',
      projectId: 'proj-w8b',
      baseRevision: afterFuture.workspace.revision,
      actor: { id: 'author-1', kind: 'author' },
      intent: 'story_change',
      preconditions: [],
      deltas: [],
      eventRef: {
        authority: 'closure:story',
        id: 'ev-tmp',
        payload: { episodeId: 'ep-1', storyTime: 7 },
      },
      qualificationRef: { authority: 'closure:time', id: 'ord-7' },
      storyPatches: sealPatches,
    },
    { check: () => [] },
  );
  expect(sealedTmp.receipt.status).toBe('applied');
  const undone = undoAtlasCommand(
    sealedTmp.workspace,
    'op-tmp-seal',
    {
      operationId: 'op-undo-seal',
      projectId: 'proj-w8b',
      baseRevision: sealedTmp.workspace.revision,
      actor: { id: 'author-1', kind: 'author' },
    },
    { check: () => [] },
  );
  expect(undone.receipt.status).toBe('applied');

  return undone.workspace;
}

describe('Wave 8B Batch 8B.1 — L0/L1 空间上下文升级与微观空间战术包引擎', () => {
  it('world-sim-precheck: as-of-T 折叠战损/势力（不因 eventRef 跳过、排除未来与已撤销）、合流地点环境与系统表指标、支持 character POV 迷雾过滤与 AtlasBeliefField', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'w8b-atlas-precheck-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'maps'), { recursive: true });
    const ws = buildRichAtlasWorkspace();
    writeFileSync(path.join(dir, 'maps', 'atlas.json'), serializeAtlasDocument(ws), 'utf8');

    // 验证 as-of-T 折叠：T=10 含 T=8/9 战损与围城，不含 T=30 未来毁灭，且已撤销的封印不生效
    const projT10 = projectAtlasHistoryAsOfT(ws, { targetStoryTime: 10 });
    expect(projT10.workspace.objects['obj-gate']!.properties?.storyState).toBe('damaged');
    expect(projT10.workspace.objects['obj-gate']!.properties?.damageSummary).toContain('西墙');
    expect(projT10.workspace.objects['obj-gate']!.properties?.controlStatus).toBe('besieged');
    expect(projT10.workspace.objects['obj-market']!.properties?.storyState).toBeUndefined();
    expect(projT10.workspace.connections['conn-gate-sealed']!.condition).toBeUndefined();

    const assetCards: AssetCard[] = [
      {
        id: 'loc-gate',
        type: 'location',
        name: '断风山门',
        summary: '青云宗险要关隘',
        environment: {
          terrain: '万丈悬崖栈道',
          climate: '朔风卷雪',
          lighting: '火把摇曳',
          sound: '寒风呜咽',
        },
      } as AssetCard,
      { id: 'loc-market', type: 'location', name: '山脚坊市' } as AssetCard,
      {
        id: 'loc-mine',
        type: 'location',
        name: '上古跨洲传送阵',
        environment: { terrain: '隐藏紫金祭坛' },
      } as AssetCard,
      { id: 'char-lin', type: 'character', name: '林渊' } as AssetCard,
      { id: 'char-villain', type: 'character', name: '血煞长老' } as AssetCard,
      { id: 'fac-blood', type: 'faction', name: '血煞宗' } as AssetCard,
    ];
    const relationshipGraph = {
      nodes: [{ id: 'char-lin' }, { id: 'char-villain' }],
      edges: [{ source: 'char-lin', target: 'char-villain', relation: '生死宿敌' }],
    } as unknown as RelationshipGraph;
    const garrisonDef = customWorldTableDefSchema.parse({
      tableId: 'tbl-garrison',
      schemaVersion: 1,
      name: '宗门防务表',
      category: 'faction_economy',
      mode: 'multi_row',
      columns: [
        { key: 'loc_id', label: '据点', type: 'text' },
        { key: 'garrison', label: '守军', type: 'number', unit: '人', min: 0 },
        { key: 'array_energy', label: '阵法灵能', type: 'number', unit: '%', min: 0 },
      ],
      spatialBinding: {
        locationColumnKey: 'loc_id',
        overlayColumnKeys: ['garrison', 'array_energy'],
        primaryMetricKey: 'garrison',
      },
    });
    const scenes = [
      sceneNodeSchema.parse({
        id: 'sc-1',
        episodeId: 'ep-2',
        storyTime: 10,
        storyTimeLabel: '第2日辰时',
        presentationOrder: { chapter: 1, pos: 0 },
        assetRefs: ['char-lin', 'loc-gate', 'loc-mine'],
      }),
      sceneNodeSchema.parse({
        id: 'sc-2',
        episodeId: 'ep-2',
        storyTime: 11,
        storyTimeLabel: '第2日辰时',
        presentationOrder: { chapter: 1, pos: 1 },
        location_refs: ['loc-market'],
        assetRefs: ['char-lin', 'loc-market'],
      }),
    ];
    const sceneGraph: SceneGraph = {
      nodes: scenes,
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'agent',
    };
    const worldStateSnapshot = {
      at: 10,
      subjects: [
        { subjectId: 'char-lin', state: { location: 'subject://loc-gate' } },
        { subjectId: 'char-villain', state: { location: 'subject://loc-market' } },
      ],
    };

    // 核心修复验证：character POV 下绝不整块返回空，而是精准过滤未发现密道、替换表象伪装名、叠加 AtlasBeliefField 并填充 fogBoundaries！
    const beliefFields: AtlasBeliefField[] = [
      {
        target: { collection: 'objects', id: 'obj-gate', locationId: 'loc-gate' },
        field: { kind: 'property', key: 'controlStatus' },
        value: 'controlled',
        domain: 'character-belief',
        sourceVersions: [],
      },
    ];
    const charPovRes = loadSafeAtlasPreloadSync({
      projectPath: dir,
      readContext: makeReadCtx({ pov: 'character', characterId: 'char-lin', storyTime: 10 }),
      chapterScenes: scenes,
      assetCards,
      cardIds: ['char-lin', 'loc-gate', 'loc-mine'],
      sceneGraph,
      episodeId: 'ep-2',
      episodeOutlines: [
        episodeOutlineSchema.parse({ id: 'ep-1', index: 0, title: '第一章' }),
        episodeOutlineSchema.parse({ id: 'ep-2', index: 1, title: '第二章' }),
        episodeOutlineSchema.parse({ id: 'ep-3', index: 2, title: '第三章' }),
      ],
      worldStateSnapshot,
      relationshipGraph,
      customSystemTables: [
        {
          tableId: 'tbl-garrison',
          name: '宗门防务表',
          def: garrisonDef,
          rows: [{ rowKey: 'r1', values: { loc_id: 'loc-gate', garrison: 350, array_energy: 65 } }],
        },
      ],
      beliefFields,
    });

    expect(charPovRes.hasActiveAtlas).toBe(true);
    expect(charPovRes.summaryText).toBeDefined();
    expect(charPovRes.spatialTacticalPacket).toBeDefined();
    const packet = charPovRes.spatialTacticalPacket!;
    expect(packet.povMode).toBe('character');
    expect(JSON.stringify(packet).length).toBeLessThanOrEqual(1400);

    // 断风山门虽带 eventRef 但仍保留，且合流了地点卡 environment、战损残迹、区域系统表指标与 1 跳敌友
    const gateLoc = packet.activeLocations.find((l) => l.objectId === 'obj-gate')!;
    expect(gateLoc).toBeDefined();
    expect(gateLoc.hierarchyPath).toEqual(['东域', '青云宗', '断风山门']);
    expect(gateLoc.sensoryAnchor).toContain('万丈悬崖栈道');
    expect(gateLoc.damageOrStoryState).toContain('西墙');
    expect(gateLoc.customTableMetrics).toEqual(['守军=350人', '阵法灵能=65%']);
    // AtlasBeliefField 主观认知覆盖 controlStatus 为 controlled（输出自然中文控制态标签）
    expect(gateLoc.controllingFaction).toContain('稳固掌控');
    // 1 跳敌友雷达命中位于山脚坊市的宿敌血煞长老
    expect(
      gateLoc.nearbyCharacters.some(
        (c) =>
          c.characterId === 'char-villain' && c.distanceHops === 1 && c.relationHint === '生死宿敌',
      ),
    ).toBe(true);

    // 隐藏密道 conn-secret-tunnel 与 宗主秘库密室 在 character POV 下彻底不可见，绝不穿帮！
    expect(gateLoc.oneHopNeighbors.some((n) => n.objectId === 'obj-vault')).toBe(false);
    expect(JSON.stringify(packet.activeLocations)).not.toContain('宗主秘库密室');
    expect(JSON.stringify(packet.activeLocations)).not.toContain('上古跨洲传送阵');
    expect(JSON.stringify(packet.activeLocations)).not.toContain('隐藏紫金祭坛');

    // 带表面伪装名的 obj-mine 在 character POV 下以「废弃矿洞」呈现
    const mineLoc = packet.activeLocations.find((l) => l.objectId === 'obj-mine');
    expect(mineLoc?.title).toBe('废弃矿洞');
    expect(mineLoc?.sensoryAnchor).toContain('藤蔓垂挂');

    // fogBoundaries 填充完整红线（含表象隔离、未知密道隔离与主观认知偏差）
    expect(packet.fogBoundaries?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(packet.fogBoundaries?.join('\n')).toContain('废弃矿洞');
    expect(packet.fogBoundaries?.join('\n')).toContain('未知密道');

    // 同时间刻连续转场（断风山门 -> 山脚坊市 9km 凡人徒步 2h > 0h）触发防瞬移预警
    expect(packet.arrivalTransitions).toHaveLength(1);
    expect(packet.arrivalTransitions[0]!.alertLevel).toBe('warning_teleport');

    // 加上 montage_skip 后立即降级 info_override 豁免
    const montageRes = summarizeAtlasWorkspace(
      ws,
      [
        scenes[0]!,
        sceneNodeSchema.parse({
          id: 'sc-2',
          episodeId: 'ep-2',
          storyTime: 11,
          storyTimeLabel: '第2日辰时',
          presentationOrder: { chapter: 1, pos: 1 },
          location_refs: ['loc-market'],
          assetRefs: ['char-lin', 'loc-market'],
          spatialTransition: { mode: 'montage_skip', freeformOverride: { reason: '留白下山' } },
        }),
      ],
      assetCards,
      ['char-lin', 'loc-gate', 'loc-market'],
      { readContext: makeReadCtx({ pov: 'author', storyTime: 10 }), sceneGraph },
    );
    expect(montageRes.spatialTacticalPacket?.arrivalTransitions[0]!.alertLevel).toBe(
      'info_override',
    );
  });

  it('compactSpatialTacticalPacket 在超密输入下强制压至 <=1400 chars', () => {
    const bloated = {
      mapRevision: 9,
      povMode: 'author' as const,
      activeLocations: Array.from({ length: 4 }, (_, i) => ({
        objectId: `obj-${i}`,
        title: `超长地点名称区域据点编号_${i}`,
        kind: 'settlement',
        hierarchyPath: ['东域大洲', '北境行省', '青云宗外门', `据点_${i}`],
        sensoryAnchor: '浓雾弥漫的悬崖峭壁与呼啸寒风夹杂青铜古钟余音'.repeat(4),
        damageOrStoryState: '西侧护城大阵受损严重需要灵石紧急修补'.repeat(3),
        tacticalTraits: ['高地易守', '单一出口', '水路通航', '阵法覆盖'],
        customTableMetrics: ['守军=1200人', '粮草=14日', '灵气=88%', '税率=12%'],
        oneHopNeighbors: Array.from({ length: 6 }, (_, j) => ({
          objectId: `nb-${i}-${j}`,
          title: `邻接据点_${j}`,
          passageKind: 'road',
          direction: 'bidirectional' as const,
          passableStatus: 'conditional' as const,
          conditionNote: '需持青云宗长老令牌方可通行',
          travelEstimate: '距离=18km，约 4 小时（凡人徒步）',
        })),
        nearbyCharacters: Array.from({ length: 5 }, (_, k) => ({
          characterId: `ch-${i}-${k}`,
          name: `在场人物_${k}`,
          distanceHops: k % 2,
          relationHint: '生死宿敌潜伏盯梢',
        })),
      })),
      arrivalTransitions: Array.from({ length: 4 }, (_, i) => ({
        fromTitle: `起点_${i}`,
        toTitle: `终点_${i}`,
        routeSummary: '3 跳，约 14.5 小时（凡人徒步）',
        alertLevel: 'warning_teleport' as const,
        note: '连续转场超出时间窗请补写赶路或标为蒙太奇留白'.repeat(2),
      })),
      fogBoundaries: Array.from(
        { length: 6 },
        (_, i) => `【未知密道红线_${i}】严禁角色在未获线索前发现暗道`,
      ),
    };
    const compacted = compactSpatialTacticalPacket(bloated, 1400);
    expect(JSON.stringify(compacted).length).toBeLessThanOrEqual(1400);
    expect(compacted.activeLocations.length).toBeGreaterThanOrEqual(1);
  });

  it('sharedStoryContext: L0 输出域→图→大区包含树+战力上限+咽喉要道且零易变计数保前缀缓存；L1 输出主角驻留+1跳碰撞Top3+最近战损+atlasSyncInbox待审数', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'w8b-shared-ctx-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'maps'), { recursive: true });
    mkdirSync(path.join(dir, WORKSPACE_DIRECTORY_NAME), { recursive: true });
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });

    const ws = buildRichAtlasWorkspace();
    writeFileSync(path.join(dir, 'maps', 'atlas.json'), serializeAtlasDocument(ws), 'utf8');

    // SQLite world_subject_states 写入 4 名角色位置，验证主角驻留 & 1跳碰撞 Top 3
    const BetterSqlite3 = req('better-sqlite3') as typeof import('better-sqlite3');
    const db = new BetterSqlite3(path.join(dir, WORKSPACE_DIRECTORY_NAME, 'closure.db'));
    db.exec(`
      CREATE TABLE world_subject_states (subject_id TEXT, axis TEXT, value TEXT, chapter_ordinal INTEGER);
      INSERT INTO world_subject_states VALUES ('char-lin', 'location', 'subject://loc-gate', 1);
      INSERT INTO world_subject_states VALUES ('char-villain', 'location', 'subject://loc-market', 1);
      INSERT INTO world_subject_states VALUES ('char-ally1', 'location', 'subject://loc-gate', 1);
      INSERT INTO world_subject_states VALUES ('char-rival2', 'location', 'subject://loc-sect', 1);
      INSERT INTO world_subject_states VALUES ('char-rival3', 'location', 'subject://loc-market', 1);
    `);
    db.close();

    // atlas-sync-inbox.json 写入 2 条待审 + 1 条已采纳
    writeFileSync(
      path.join(dir, WORKSPACE_DIRECTORY_NAME, 'atlas-sync-inbox.json'),
      JSON.stringify({
        items: [
          { id: 'in-1', status: 'pending', summary: '断风山门西墙坍塌' },
          { id: 'in-2', status: 'proposed-pending-review', summary: '新增黑松林伏击点' },
          { id: 'in-3', status: 'applied', summary: '已完成旧提案' },
        ],
      }),
      'utf8',
    );

    const projectDoc = {
      meta: { name: '青云剑歌' },
      asset_cards: [
        { id: 'char-lin', type: 'character', name: '林渊', importance: 'S' },
        { id: 'char-villain', type: 'character', name: '血煞长老', importance: 'A' },
        { id: 'char-ally1', type: 'character', name: '苏晚晴', importance: 'A' },
        { id: 'char-rival2', type: 'character', name: '黑风刺客', importance: 'B' },
        { id: 'char-rival3', type: 'character', name: '毒手书生', importance: 'B' },
        {
          id: 'loc-market',
          type: 'location',
          name: '山脚坊市',
          progressionTier: { ceilingLimit: '筑基中期' },
        },
      ],
      relationship_graph: {
        nodes: [
          { id: 'char-lin' },
          { id: 'char-villain' },
          { id: 'char-ally1' },
          { id: 'char-rival2' },
          { id: 'char-rival3' },
        ],
        edges: [
          { source: 'char-lin', target: 'char-villain', relation: '生死宿敌' },
          { source: 'char-lin', target: 'char-rival2', relation: '暗杀通缉' },
          { source: 'char-lin', target: 'char-rival3', relation: '死敌仇怨' },
          { source: 'char-lin', target: 'char-ally1', relation: '同门盟友' },
        ],
      },
      outline_v2: {
        phases: [{ id: 'vol-1', title: '第一卷：东域起风', map_power_ceiling: '金丹后期' }],
      },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第一章', status: 'completed' },
        { id: 'ep-2', index: 1, title: '第二章', status: 'planned' },
      ],
    };
    writeFileSync(path.join(dir, 'project.yaml'), yaml.stringify(projectDoc), 'utf8');

    const ctx1 = await compileSharedStoryContext({
      projectPath: dir,
      targetEpisodeId: 'ep-2',
      scope: { maxChapterOrdinal: 1 },
    });

    // L0 宏观空间骨架树：域 -> 图册 -> 包含树 + 战力上限 + 咽喉要道，零易变计数！
    const l0Atlas = ctx1.l0StaticBookBone.atlasHierarchySummary;
    expect(l0Atlas).toContain('域「东域疆域图」');
    expect(l0Atlas).toContain('东域[战力上限:T1:金丹后期]');
    expect(l0Atlas).toContain('青云宗');
    expect(l0Atlas).toContain('断风山门');
    expect(l0Atlas).toContain('山脚坊市[战力上限:筑基中期]');
    expect(l0Atlas).toContain('咽喉要道：');
    expect(l0Atlas).toContain('断风山门');
    // 严格零易变计数（不出现旧 "已采纳地点对象=N" 或 "图册=N"）
    expect(l0Atlas).not.toMatch(/图册=\d|已采纳地点对象=\d|待审/);

    // L1 实时空间雷达：主角驻留 + 1 跳敌友碰撞 Top 3 + 最近战损 + atlasSyncInbox 待审数
    const l1Radar = ctx1.l1LiveStoryRadar.atlasPendingSyncSummary;
    expect(l1Radar).toContain('主角驻留（as-of-T）：林渊 @ 青云宗·断风山门');
    expect(l1Radar).toContain('1跳敌友碰撞 Top3：');
    expect(l1Radar).toContain('血煞长老');
    expect(l1Radar).toContain('最近战损与版图变动：');
    expect(l1Radar).toContain('断风山门');
    expect(l1Radar).toContain('Atlas待审收件箱（atlasSyncInbox）：2 条待审提案');

    // 前缀缓存稳定性测试：新增章节 + 新增 atlasSyncInbox 待审提案后，L0 atlasHierarchySummary 逐字节不变，L1 水印与待审数刷新！
    writeFileSync(path.join(dir, 'chapters', 'ch-1.md'), '第一章完稿正文', 'utf8');
    writeFileSync(
      path.join(dir, WORKSPACE_DIRECTORY_NAME, 'atlas-sync-inbox.json'),
      JSON.stringify({
        items: [
          { id: 'in-1', status: 'pending', summary: '断风山门西墙坍塌' },
          { id: 'in-2', status: 'pending', summary: '新增黑松林伏击点' },
          { id: 'in-4', status: 'pending', summary: '坊市粮仓失火' },
        ],
      }),
      'utf8',
    );
    const ctx2 = await compileSharedStoryContext({
      projectPath: dir,
      targetEpisodeId: 'ep-2',
      scope: { maxChapterOrdinal: 2 },
    });
    expect(ctx2.l0StaticBookBone.atlasHierarchySummary).toBe(
      ctx1.l0StaticBookBone.atlasHierarchySummary,
    );
    expect(ctx2.watermark.digest).not.toBe(ctx1.watermark.digest);
    expect(ctx2.l1LiveStoryRadar.atlasPendingSyncSummary).toContain('3 条待审提案');
  });

  it('0 地图项目返回 hasActiveAtlas: false、spatialTacticalPacket: undefined、L0/L1 零噪音', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'w8b-zero-map-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'project.yaml'),
      yaml.stringify({ meta: { name: '无图都市故事' } }),
      'utf8',
    );

    const preload = loadSafeAtlasPreloadSync({
      projectPath: dir,
      chapterScenes: [
        sceneNodeSchema.parse({
          id: 'sc-1',
          episodeId: 'ep-1',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
        }),
      ],
      assetCards: [],
      cardIds: [],
    });
    expect(preload.hasActiveAtlas).toBe(false);
    expect(preload.summaryText).toBeUndefined();
    expect(preload.spatialTacticalPacket).toBeUndefined();
    expect(preload.routeAlerts).toEqual([]);

    const ctx = await compileSharedStoryContext({ projectPath: dir });
    expect(ctx.l0StaticBookBone.atlasHierarchySummary).toBe('');
    expect(ctx.l1LiveStoryRadar.atlasPendingSyncSummary).toBe('');
  });
});
