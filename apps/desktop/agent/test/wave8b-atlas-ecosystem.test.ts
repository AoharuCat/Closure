import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBootstrapAtlasWorkspace,
  buildNativeReadContext,
  buildStoryPatchesFromDescriptor,
  episodeOutlineSchema,
  sceneNodeSchema,
  type AssetCard,
  type NativeReadContext,
  type RelationshipGraph,
  type SceneGraph,
  type StoryUnit,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  makeAtlasCommand,
  serializeAtlasDocument,
  type AtlasBeliefField,
  type AtlasWorkspace,
  type NarrativeSpatialExtensionV1,
  type SpatialFogExtensionV1,
} from '@closure/shared-contracts/atlas';
import type { RunSnapshot } from '../src/contracts/run';
import { createStoryTimeDriftNode, detectSpatialDrift } from '../src/nodes/storytime-drift-node';
import {
  compileWorldSimulationGate,
  loadSafeAtlasPreloadSync,
  projectAtlasHistoryAsOfT,
} from '../src/nodes/world-sim-precheck';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { buildEpisodePlannerVars, buildStoryPlannerVars } from '../src/tool/dispatch-planners';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPTS_DIR = path.resolve(__dirname, '..', 'prompts');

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
  pov: 'author' | 'character' | 'reader';
  characterId?: string;
  storyTime?: number;
  targetEpisodeId?: string;
}): NativeReadContext {
  const res = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: 'target-chapter',
      pov: opts.pov,
      ...(opts.pov === 'character' ? { characterSubjectId: opts.characterId ?? 'char-lin' } : {}),
      ...(opts.storyTime !== undefined ? { storyTime: opts.storyTime } : {}),
    },
    projectPath: '/proj-w8b-eco',
    sessionId: 'sess-w8b-eco',
    workId: 'w-w8b-eco',
    originalRequestId: 'req-w8b-eco',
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
    characterCardIds: ['char-lin', 'char-villain'],
    characterSubjects: [
      { cardId: 'char-lin', subjectId: 'char-lin' },
      { cardId: 'char-villain', subjectId: 'char-villain' },
    ],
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

function makeRunSnapshot(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-w8b-eco',
    status: 'running',
    currentNodeId: 'storytime-drift-node',
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    errors: [],
  };
}

function buildEcosystemAtlasWorkspace(): AtlasWorkspace {
  const boot = buildBootstrapAtlasWorkspace('proj-w8b-eco', 'author-1', '东域江湖全图', {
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
      powerCeilingLabel: '筑基圆满（东域边陲上限）',
      controllingFactionId: 'fac-qingyun',
      controlStatus: 'controlled',
      tacticalTraits: ['群山连绵'],
    },
  };
  const gateExt: NarrativeSpatialExtensionV1 = {
    namespace: 'closure:narrative-spatial',
    schemaVersion: 1,
    payload: {
      mapTierRank: 1,
      powerCeilingLabel: '筑基后期',
      controllingFactionId: 'fac-qingyun',
      controlStatus: 'controlled',
      tacticalTraits: ['孤崖栈道', '单门卡口'],
    },
  };
  const marketExt: NarrativeSpatialExtensionV1 = {
    namespace: 'closure:narrative-spatial',
    schemaVersion: 1,
    payload: {
      controllingFactionId: 'fac-qingyun',
      controlStatus: 'controlled',
      tacticalTraits: ['三街交汇'],
    },
  };
  const vaultFog: SpatialFogExtensionV1 = {
    namespace: 'closure:spatial-fog',
    schemaVersion: 1,
    payload: {
      defaultVisibility: 'secret_author_only',
      discoveredByCharacterIds: ['char-villain'],
      linkedPromiseId: 'prm-vault-secret',
    },
  };
  const ruinFacadeFog: SpatialFogExtensionV1 = {
    namespace: 'closure:spatial-fog',
    schemaVersion: 1,
    payload: {
      defaultVisibility: 'secret_author_only',
      surfaceFacadeTitle: '荒废古矿坑',
      surfaceFacadeNote: '矿口坍塌半截、枯藤爬满木架，看似只剩废弃矿渣',
      linkedPromiseId: 'prm-ancient-altar',
    },
  };

  const seeded = applyAtlasCommand(
    boot,
    makeAtlasCommand(
      boot,
      {
        operationId: 'op-seed-eco',
        projectId: 'proj-w8b-eco',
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
            title: '东域边陲',
            sourceRefs: [],
            adoption: 'adopted',
            extensions: [eastExt],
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
            parentObjectId: 'obj-east',
            kind: 'building',
            title: '断风山门',
            locationId: 'loc-gate',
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
            properties: {
              controllingFactionId: 'fac-qingyun',
              controlStatus: 'controlled',
            },
            extensions: [marketExt],
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-port',
          value: {
            objectId: 'obj-port',
            version: 0,
            domainId: 'dom-east',
            frameId: 'frame-east',
            parentObjectId: 'obj-east',
            kind: 'settlement',
            title: '白帆远港',
            locationId: 'loc-port',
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
            parentObjectId: 'obj-east',
            kind: 'landmark',
            title: '上古跨界传送祭坛',
            locationId: 'loc-mine',
            sourceRefs: [],
            adoption: 'adopted',
            extensions: [ruinFacadeFog],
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
            parentObjectId: 'obj-gate',
            kind: 'room',
            title: '宗主血契暗阁',
            sourceRefs: [],
            adoption: 'adopted',
            extensions: [vaultFog],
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
            distance: { value: 12, unit: 'km' },
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-market-port',
          value: {
            connectionId: 'conn-market-port',
            version: 0,
            from: { objectId: 'obj-market' },
            destination: { kind: 'object', objectId: 'obj-port' },
            direction: 'bidirectional',
            passageKind: 'road',
            distance: { value: 38, unit: 'km' },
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
            distance: { value: 3, unit: 'km' },
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-secret-vault',
          value: {
            connectionId: 'conn-secret-vault',
            version: 0,
            from: { objectId: 'obj-gate' },
            destination: { kind: 'object', objectId: 'obj-vault' },
            direction: 'bidirectional',
            passageKind: 'door',
            distance: { value: 80, unit: 'm' },
            sourceRefs: [],
            adoption: 'adopted',
            extensions: [vaultFog],
          },
        },
      ],
    ),
    { check: () => [] },
  );
  expect(seeded.receipt.status).toBe('applied');
  return seeded.workspace;
}

describe('Wave 8B Batch 8B.2 Atlas 全生态端到端契约联测', () => {
  it('1. 0 地图工程全链路零噪音：预装 / 写前门 / 漂移节点 / 规划器均静默无误报', async () => {
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'closure-w8b-zero-'));
    tempDirs.push(emptyDir);

    const s1 = sceneNodeSchema.parse({
      id: 'sc-zero-1',
      episodeId: 'ep-1',
      storyTime: 1,
      presentationOrder: { chapter: 0, pos: 0 },
    });

    const preload = loadSafeAtlasPreloadSync({
      projectPath: emptyDir,
      readContext: makeReadCtx({ pov: 'character', storyTime: 1, targetEpisodeId: 'ep-1' }),
      chapterScenes: [s1],
      assetCards: [],
      cardIds: [],
    });
    expect(preload.hasActiveAtlas).toBe(false);
    expect(preload.summaryText).toBeUndefined();
    expect(preload.spatialTacticalPacket).toBeUndefined();
    expect(preload.fogBoundaries).toBeUndefined();
    expect(preload.routeAlerts).toEqual([]);

    const gate = compileWorldSimulationGate({
      episodeId: 'ep-1',
      isColdStartFirstChapter: true,
      chapterScenes: [s1],
      brief: { goal: '冷启动开篇' },
      hasActiveAtlas: preload.hasActiveAtlas,
      spatialTacticalPacket: preload.spatialTacticalPacket,
    });
    expect(gate.worldSimulationSheet).toBeUndefined();

    const driftNode = createStoryTimeDriftNode();
    const driftRes = await driftNode.run({
      run: makeRunSnapshot(emptyDir, {
        chapter_brief_input: { episodeId: 'ep-1' },
        scene_graph: {
          nodes: [s1],
          edges: [],
          lines: [],
          art_overrides: [],
          version: 1,
          updatedBy: 'agent',
        },
        'world_state.events': { writes: [{ sliceId: 'ep-1:1', storyTime: 1 }] },
        'world_events.physical': {
          storyTime: 1,
          title: '开篇',
          subjects: [{ id: 'char-lin', type: 'character', name: '林渊' }],
          patches: [{ subjectId: 'char-lin', path: '/location', op: 'replace', value: '山洞' }],
        },
      }),
      requirement: '',
    });
    const driftArtifact = driftRes.artifact as {
      checked: boolean;
      warnings: unknown[];
      spatialWarnings?: unknown[];
    };
    expect(driftArtifact.checked).toBe(true);
    expect(driftArtifact.warnings).toEqual([]);
    expect(driftArtifact.spatialWarnings).toEqual([]);

    const sVars = buildStoryPlannerVars('开新书', {
      outline_v2: { central_conflict: '试炼', phases: [] },
    });
    const eVars = buildEpisodePlannerVars('拆首集', {
      outline_v2: { central_conflict: '试炼', phases: [] },
    });
    expect(sVars.atlas).toBe('');
    expect(sVars.storyUnitsContext).toBe('');
    expect(eVars.atlas).toBe('');
    expect(eVars.storyUnitsContext).toBe('');
  });

  it('2. 规划器分卷 spatial_anchor/progressionTier/spatial_trajectory 注入 + 写前战术包 POV 迷雾过滤 + 5 份 Agent YAML 契约完整校验', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-w8b-plan-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'maps'), { recursive: true });
    const ws = buildEcosystemAtlasWorkspace();
    writeFileSync(path.join(dir, 'maps', 'atlas.json'), serializeAtlasDocument(ws), 'utf-8');

    const unit: StoryUnit = {
      id: 'unit-sea-intel',
      phase_ref: 'phase-east',
      title: '远港密信前提线',
      estimated_episodes: 4,
      spatial_trajectory: {
        originObjectId: 'obj-gate',
        waypointObjectIds: ['obj-market'],
        destinationObjectId: 'obj-port',
        prerequisiteExpedition: {
          targetLineId: 'line-expedition',
          objectiveKind: 'intel',
          returnRequired: true,
        },
      },
    };

    const projectDoc: Record<string, unknown> = {
      atlas: ws,
      asset_cards: [
        {
          id: 'loc-gate',
          type: 'location',
          name: '断风山门',
          progressionTier: '筑基后期（山门战力封顶）',
          summary: '青云宗东线山门关隘',
          environment: { terrain: '悬崖石阶', climate: '朔风卷雾', sound: '铁链撞响' },
        },
        { id: 'loc-market', type: 'location', name: '山脚坊市' },
        {
          id: 'loc-port',
          type: 'location',
          name: '白帆远港',
          progressionTier: '金丹边缘（外海商港）',
        },
        { id: 'char-lin', type: 'character', name: '林渊' },
        { id: 'char-villain', type: 'character', name: '血煞长老' },
        { id: 'fac-qingyun', type: 'faction', name: '青云宗' },
        { id: 'fac-blood', type: 'faction', name: '血煞宗' },
      ],
      outline_v2: {
        active_phase_id: 'phase-east',
        central_conflict: '边陲守门',
        phases: [
          {
            id: 'phase-east',
            title: '东域潜修卷',
            goal: '稳固山门并查明远海异动',
            map_location_refs: ['loc-gate', 'loc-market'],
            map_power_ceiling: '筑基圆满',
            spatial_anchor: {
              primaryDomainId: 'dom-east',
              primaryMapId: 'map-east',
              primaryRegionObjectId: 'obj-east',
              mapTierRank: 1,
              transitionPrecursors: [
                { kind: 'upper_envoy', summary: '中州紫霄使者借商队现身坊市' },
                { kind: 'ceiling_reached', summary: '主角修为触及东域筑基封顶' },
                { kind: 'gateway_or_crisis', summary: '白帆远港发现跨海古舟航图' },
              ],
            },
            story_units: [unit],
          },
        ],
      },
      episode_outlines: [
        episodeOutlineSchema.parse({
          id: 'ep-1',
          index: 0,
          title: '山门寒雾',
          phase_ref: 'phase-east',
          unit_ref: 'unit-sea-intel',
        }),
      ],
    };

    const sVars = buildStoryPlannerVars('规划东域潜修卷', projectDoc);
    const eVars = buildEpisodePlannerVars('切分东域潜修卷集纲', projectDoc);
    for (const vars of [sVars, eVars]) {
      const kv = vars.storyUnitsContext;
      expect(kv).toContain('phaseEcology:');
      expect(kv).toMatch(/active:\s*true/);
      expect(kv).toContain('map_location_refs: loc-gate loc-market');
      expect(kv).toMatch(/primaryRegionObjectId:\s*obj-east/);
      expect(kv).toMatch(/kind:\s*upper_envoy/);
      expect(kv).toMatch(/kind:\s*ceiling_reached/);
      expect(kv).toMatch(/kind:\s*gateway_or_crisis/);
      expect(kv).toMatch(/ref:\s*loc-gate[\s\S]*?progressionTier:[^\n]*筑基后期/);
      expect(kv).toContain('storyUnits:');
      expect(kv).toMatch(/objectiveKind:\s*intel/);
      expect(kv).toMatch(/reachable:\s*true/);
      expect(kv).toMatch(/totalHops:\s*2/);
    }

    // 写前空间战术包 + character POV 迷雾过滤
    const sc1 = sceneNodeSchema.parse({
      id: 'sc-pre-1',
      episodeId: 'ep-2',
      storyTime: 10,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['char-lin', 'loc-gate', 'loc-mine'],
    });
    const beliefFields: AtlasBeliefField[] = [
      {
        target: { collection: 'objects', id: 'obj-gate', locationId: 'loc-gate' },
        field: { kind: 'property', key: 'controlStatus' },
        value: 'controlled',
        domain: 'character-belief',
        sourceVersions: [],
      },
    ];
    const preloadChar = loadSafeAtlasPreloadSync({
      projectPath: dir,
      readContext: makeReadCtx({
        pov: 'character',
        characterId: 'char-lin',
        storyTime: 10,
        targetEpisodeId: 'ep-2',
      }),
      chapterScenes: [sc1],
      assetCards: projectDoc.asset_cards as AssetCard[],
      cardIds: ['char-lin', 'loc-gate', 'loc-mine', 'obj-vault'],
      relationshipGraph: {
        nodes: [{ id: 'char-lin' }, { id: 'char-villain' }],
        edges: [{ source: 'char-lin', target: 'char-villain', relation: '敌对' }],
      } as unknown as RelationshipGraph,
      worldStateSnapshot: {
        at: 10,
        subjects: [
          { subjectId: 'char-lin', state: { location: 'subject://loc-gate' } },
          { subjectId: 'char-villain', state: { location: 'subject://loc-market' } },
        ],
      },
      beliefFields,
    });

    expect(preloadChar.hasActiveAtlas).toBe(true);
    expect(preloadChar.spatialTacticalPacket?.povMode).toBe('character');
    expect(JSON.stringify(preloadChar.spatialTacticalPacket).length).toBeLessThanOrEqual(1400);
    expect(preloadChar.summaryText).toContain('断风山门');
    expect(preloadChar.summaryText).toContain('荒废古矿坑');
    expect(preloadChar.summaryText).not.toContain('上古跨界传送祭坛');
    expect(preloadChar.summaryText).not.toContain('宗主血契暗阁');
    expect(
      preloadChar.spatialTacticalPacket?.activeLocations.some((l) => l.objectId === 'obj-vault'),
    ).toBe(false);
    expect(preloadChar.fogBoundaries?.some((b) => b.includes('表象隔离'))).toBe(true);
    expect(preloadChar.fogBoundaries?.some((b) => b.includes('未知密道'))).toBe(true);

    // 验证 5 份 Agent YAML 可正常 js-yaml 解析、关键 Wave 8B 协同指令已就位且不含敏感词
    const yamlRoles = [
      'story-planner-agent',
      'episode-planner-agent',
      'director-agent',
      'draft-writer-agent',
      'atlas-sync-review-agent',
    ] as const;
    for (const role of yamlRoles) {
      const raw = readFileSync(path.join(PROMPTS_DIR, `${role}.yaml`), 'utf-8');
      const parsed = yaml.parse(raw) as Record<string, unknown>;
      expect(typeof parsed.system).toBe('string');
      expect(typeof parsed.user).toBe('string');
      const loaded = await loadAgentPrompt(role);
      expect(loaded.system.length).toBeGreaterThan(20);
      expect(raw).not.toMatch(/可露希尔|罗德岛|本总工/);
    }
    const [sp, ep, dirPrompt, dwPrompt, syncPrompt] = await Promise.all(
      yamlRoles.map((r) => loadAgentPrompt(r)),
    );
    expect(sp.system).toContain('spatial_anchor');
    expect(sp.system).toContain('spatial_trajectory');
    expect(ep.system).toContain('progressionTier');
    expect(ep.system).toContain('spatial_trajectory');
    expect(dirPrompt.system).toContain('spatialTacticalPacket');
    expect(dirPrompt.system).toContain('fogBoundaries');
    expect(dwPrompt.system).toContain('spatialTacticalPacket');
    expect(dwPrompt.system).toContain('fogBoundaries');
    expect(syncPrompt.system).toContain('update_territory_control');
  });

  it('3. 并列零阻断空间漂移观测：多跳提示 / freeform_override [🕊️ 刻意破格] 豁免 / destroy_or_seal 封道 / secret_author_only 未解锁密道', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-w8b-drift-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'maps'), { recursive: true });
    let ws = buildEcosystemAtlasWorkspace();

    // 3A. 正常图上同角色连续场次跨 2 跳（obj-gate -> obj-market -> obj-port = 50km，10h，无豁免）
    writeFileSync(path.join(dir, 'maps', 'atlas.json'), serializeAtlasDocument(ws), 'utf-8');
    const sc1 = sceneNodeSchema.parse({
      id: 'sc-1',
      episodeId: 'ep-2',
      storyTime: 10,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['char-lin', 'loc-gate'],
    });
    const sc2 = sceneNodeSchema.parse({
      id: 'sc-2',
      episodeId: 'ep-2',
      storyTime: 11,
      presentationOrder: { chapter: 1, pos: 1 },
      assetRefs: ['char-lin', 'loc-port'],
    });
    const graphNormal: SceneGraph = {
      nodes: [sc1, sc2],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'agent',
    };
    const physicalMultiHop = {
      storyTime: 11,
      title: '急赴远港',
      subjects: [{ id: 'char-lin', type: 'character', name: '林渊' }],
      patches: [
        { subjectId: 'char-lin', path: '/presence_scene', op: 'replace', value: 'sc-2' },
        { subjectId: 'char-lin', path: '/location', op: 'replace', value: 'subject://loc-port' },
      ],
    };

    const driftNode = createStoryTimeDriftNode();
    const multiHopRes = await driftNode.run({
      run: makeRunSnapshot(dir, {
        chapter_brief_input: { episodeId: 'ep-2' },
        scene_graph: graphNormal,
        world_state_snapshot: {
          at: 10,
          subjects: [{ subjectId: 'char-lin', state: { location: 'subject://loc-gate' } }],
        },
        'world_state.events': {
          writes: [
            { sliceId: 'ep-2:10', storyTime: 10 },
            { sliceId: 'ep-2:11', storyTime: 11 },
          ],
        },
        'world_events.physical': physicalMultiHop,
      }),
      requirement: '',
    });
    const multiHopArtifact = multiHopRes.artifact as {
      checked: boolean;
      warnings: unknown[];
      spatialWarnings: Array<{
        kind: string;
        severity: string;
        exempted: boolean;
        hops?: number;
        message: string;
      }>;
      error?: boolean;
    };
    expect(multiHopArtifact.checked).toBe(true);
    expect(multiHopArtifact.error).toBeUndefined();
    expect(multiHopArtifact.warnings).toEqual([]);
    expect(multiHopArtifact.spatialWarnings).toHaveLength(1);
    expect(multiHopArtifact.spatialWarnings[0]).toMatchObject({
      kind: 'multi_hop_travel',
      severity: 'warning',
      exempted: false,
      hops: 2,
    });

    // 3B. 同跨跳标为 montage_skip / freeform_override 或 art_overrides → 降级 info `[🕊️ 刻意破格]` 豁免
    const sc2Exempt = sceneNodeSchema.parse({
      id: 'sc-2',
      episodeId: 'ep-2',
      storyTime: 11,
      presentationOrder: { chapter: 1, pos: 1 },
      assetRefs: ['char-lin', 'loc-port'],
      spatialTransition: {
        mode: 'freeform_override',
        freeformOverride: { reason: '章间快切跳过三日海路' },
      },
    });
    const exemptRes = detectSpatialDrift({
      workspace: ws,
      episodeId: 'ep-2',
      sceneGraph: { ...graphNormal, nodes: [sc1, sc2Exempt] },
      worldStateSnapshot: {
        at: 10,
        subjects: [{ subjectId: 'char-lin', state: { location: 'subject://loc-gate' } }],
      },
      physicalEvents: physicalMultiHop,
    });
    expect(exemptRes).toHaveLength(1);
    expect(exemptRes[0]).toMatchObject({
      kind: 'multi_hop_travel',
      severity: 'info',
      exempted: true,
    });
    expect(exemptRes[0]!.message).toContain('[🕊️ 刻意破格]');

    // 3C. 通行未解锁的 secret_author_only 密道（char-lin 未解锁 vs char-villain 已解锁）
    const secretPhysicalLin = {
      storyTime: 11,
      title: '暗阁潜入',
      subjects: [
        { id: 'char-lin', type: 'character', name: '林渊' },
        { id: 'char-villain', type: 'character', name: '血煞长老' },
      ],
      patches: [
        { subjectId: 'char-lin', path: '/presence_scene', op: 'replace', value: 'sc-2' },
        { subjectId: 'char-lin', path: '/location', op: 'replace', value: 'subject://obj-vault' },
      ],
    };
    const secretWarnLin = detectSpatialDrift({
      workspace: ws,
      episodeId: 'ep-2',
      sceneGraph: graphNormal,
      worldStateSnapshot: {
        at: 10,
        subjects: [{ subjectId: 'char-lin', state: { location: 'subject://obj-gate' } }],
      },
      physicalEvents: secretPhysicalLin,
    });
    expect(
      secretWarnLin.some(
        (w) => w.kind === 'secret_passage_unexplored' && w.severity === 'warning' && !w.exempted,
      ),
    ).toBe(true);

    const secretWarnVillain = detectSpatialDrift({
      workspace: ws,
      episodeId: 'ep-2',
      sceneGraph: graphNormal,
      worldStateSnapshot: {
        at: 10,
        subjects: [{ subjectId: 'char-villain', state: { location: 'subject://obj-gate' } }],
      },
      physicalEvents: {
        ...secretPhysicalLin,
        patches: [
          { subjectId: 'char-villain', path: '/presence_scene', op: 'replace', value: 'sc-2' },
          {
            subjectId: 'char-villain',
            path: '/location',
            op: 'replace',
            value: 'subject://obj-vault',
          },
        ],
      },
    });
    expect(secretWarnVillain.some((w) => w.kind === 'secret_passage_unexplored')).toBe(false);

    // 3D. 通行当前时刻已被 destroy_or_seal 封死的通道（非阻断 warning）
    const connGateMarket = ws.connections['conn-gate-market']!;
    const sealConnPatches = buildStoryPatchesFromDescriptor(ws, {
      kind: 'destroy_or_seal',
      targetCollection: 'connections',
      targetId: 'conn-gate-market',
      expectedVersion: connGateMarket.version,
      mode: 'seal',
      reason: '山洪冲毁断风石道',
    });
    const sealedRes = applyAtlasCommand(
      ws,
      {
        operationId: 'op-seal-road',
        projectId: 'proj-w8b-eco',
        baseRevision: ws.revision,
        actor: { id: 'author-1', kind: 'author' },
        intent: 'story_change',
        preconditions: [],
        deltas: [],
        eventRef: {
          authority: 'closure:story',
          id: 'ev-flood',
          payload: { episodeId: 'ep-1', storyTime: 8 },
        },
        qualificationRef: { authority: 'closure:time', id: 'ord-8' },
        storyPatches: sealConnPatches,
      },
      { check: () => [] },
    );
    expect(sealedRes.receipt.status).toBe('applied');
    ws = sealedRes.workspace;

    const sealedWarnings = detectSpatialDrift({
      workspace: ws,
      episodeId: 'ep-2',
      sceneGraph: graphNormal,
      worldStateSnapshot: {
        at: 10,
        subjects: [{ subjectId: 'char-lin', state: { location: 'subject://loc-gate' } }],
      },
      physicalEvents: {
        storyTime: 11,
        title: '强穿封道',
        subjects: [{ id: 'char-lin', type: 'character', name: '林渊' }],
        patches: [
          { subjectId: 'char-lin', path: '/presence_scene', op: 'replace', value: 'sc-2' },
          {
            subjectId: 'char-lin',
            path: '/location',
            op: 'replace',
            value: 'subject://loc-market',
          },
        ],
      },
    });
    expect(
      sealedWarnings.some(
        (w) =>
          w.kind === 'sealed_passage' &&
          w.severity === 'warning' &&
          w.exempted === false &&
          w.connectionId === 'conn-gate-market',
      ),
    ).toBe(true);
  });

  it('4. 第 4 变体 update_territory_control 势力控制演变与战损 as-of-T 时间切片投影', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-w8b-terr-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'maps'), { recursive: true });
    let ws = buildEcosystemAtlasWorkspace();

    // T=12：血煞宗夺占/争夺山脚坊市并伴随战损
    const marketObj = ws.objects['obj-market']!;
    const terrPatches = buildStoryPatchesFromDescriptor(ws, {
      kind: 'update_territory_control',
      objectId: 'obj-market',
      expectedVersion: marketObj.version,
      controllingFactionId: 'fac-blood',
      controlStatus: 'contested',
      territoryColor: '#8B0000',
      reason: '血煞宗夜袭争夺坊市控制权',
    });
    const dmgPatches = buildStoryPatchesFromDescriptor(ws, {
      kind: 'update_object_state',
      objectId: 'obj-market',
      expectedVersion: marketObj.version,
      state: 'damaged',
      properties: { damageSummary: { after: '坊市东街牌楼焚毁' } },
    });
    const afterT12Terr = applyAtlasCommand(
      ws,
      {
        operationId: 'op-t12-territory',
        projectId: 'proj-w8b-eco',
        baseRevision: ws.revision,
        actor: { id: 'author-1', kind: 'author' },
        intent: 'story_change',
        preconditions: [],
        deltas: [],
        eventRef: {
          authority: 'closure:story',
          id: 'ev-market-battle',
          payload: { episodeId: 'ep-2', storyTime: 12 },
        },
        qualificationRef: { authority: 'closure:time', id: 'ord-12' },
        storyPatches: terrPatches,
      },
      { check: () => [] },
    );
    expect(afterT12Terr.receipt.status).toBe('applied');
    ws = afterT12Terr.workspace;

    const afterT12Dmg = applyAtlasCommand(
      ws,
      {
        operationId: 'op-t12-damage',
        projectId: 'proj-w8b-eco',
        baseRevision: ws.revision,
        actor: { id: 'author-1', kind: 'author' },
        intent: 'story_change',
        preconditions: [],
        deltas: [],
        eventRef: {
          authority: 'closure:story',
          id: 'ev-market-damage',
          payload: { episodeId: 'ep-2', storyTime: 12 },
        },
        qualificationRef: { authority: 'closure:time', id: 'ord-12b' },
        storyPatches: dmgPatches,
      },
      { check: () => [] },
    );
    expect(afterT12Dmg.receipt.status).toBe('applied');
    ws = afterT12Dmg.workspace;

    // T=99：远期彻底沦陷，当前切片 T=15 时绝不剧透
    const futureTerr = buildStoryPatchesFromDescriptor(ws, {
      kind: 'update_territory_control',
      objectId: 'obj-market',
      expectedVersion: marketObj.version,
      controllingFactionId: null,
      controlStatus: 'ruins',
      reason: '大结局坊市彻底化作荒墟',
    });
    const afterT99 = applyAtlasCommand(
      ws,
      {
        operationId: 'op-t99-ruins',
        projectId: 'proj-w8b-eco',
        baseRevision: ws.revision,
        actor: { id: 'author-1', kind: 'author' },
        intent: 'story_change',
        preconditions: [],
        deltas: [],
        eventRef: {
          authority: 'closure:story',
          id: 'ev-finale-ruins',
          payload: { episodeId: 'ep-3', storyTime: 99 },
        },
        qualificationRef: { authority: 'closure:time', id: 'ord-99' },
        storyPatches: futureTerr,
      },
      { check: () => [] },
    );
    expect(afterT99.receipt.status).toBe('applied');
    ws = afterT99.workspace;

    writeFileSync(path.join(dir, 'maps', 'atlas.json'), serializeAtlasDocument(ws), 'utf-8');

    // T=8（战前）投影：控制势力仍为青云宗，无 contested / 未来荒墟剧透
    const projBefore = projectAtlasHistoryAsOfT(ws, { targetStoryTime: 8 });
    expect(projBefore.workspace.objects['obj-market']?.properties?.controllingFactionId).toBe(
      'fac-qingyun',
    );
    expect(projBefore.workspace.objects['obj-market']?.properties?.controlStatus).toBe(
      'controlled',
    );

    // T=15（战后）加载安全预装：精确呈现「血煞宗(争夺中)」与「血煞宗夜袭争夺坊市控制权 / 坊市东街牌楼焚毁」，绝不泄露 T=99 荒墟或英文枚举 contested
    const scAfter = sceneNodeSchema.parse({
      id: 'sc-t15',
      episodeId: 'ep-2',
      storyTime: 15,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['char-lin', 'loc-market'],
    });
    const preloadAfter = loadSafeAtlasPreloadSync({
      projectPath: dir,
      readContext: makeReadCtx({
        pov: 'character',
        characterId: 'char-lin',
        storyTime: 15,
        targetEpisodeId: 'ep-2',
      }),
      chapterScenes: [scAfter],
      assetCards: [
        { id: 'loc-market', type: 'location', name: '山脚坊市' } as AssetCard,
        { id: 'fac-blood', type: 'faction', name: '血煞宗' } as AssetCard,
        { id: 'fac-qingyun', type: 'faction', name: '青云宗' } as AssetCard,
      ],
      cardIds: ['loc-market'],
    });

    expect(preloadAfter.hasActiveAtlas).toBe(true);
    const marketLoc = preloadAfter.spatialTacticalPacket?.activeLocations.find(
      (l) => l.objectId === 'obj-market',
    );
    expect(marketLoc?.controllingFaction).toBe('血煞宗(争夺中)');
    expect(marketLoc?.damageOrStoryState).toContain('坊市东街牌楼焚毁');
    expect(preloadAfter.summaryText).toContain('血煞宗(争夺中)');
    expect(preloadAfter.summaryText).not.toContain('contested');
    expect(preloadAfter.summaryText).not.toContain('大结局坊市彻底化作荒墟');
  });
});
