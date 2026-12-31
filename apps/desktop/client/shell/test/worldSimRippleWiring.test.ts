import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORLD_SIM_V2_IPC_CHANNELS,
  projectDocumentSchema,
  type CharacterAssetCard,
  type EpisodeOutline,
  type SceneGraph,
  type WorldPatch,
  type WorldSimV2RunManualTickResult,
} from '@closure/shared-contracts';
import {
  createEmptyAtlas,
  serializeAtlasDocument,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';

const fixture = vi.hoisted(() => ({
  home: '',
  ipcHandlers: new Map<string, (_e: unknown, input: unknown) => Promise<unknown>>(),
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: {
    handle: vi.fn((ch: string, fn: (_e: unknown, input: unknown) => Promise<unknown>) => {
      fixture.ipcHandlers.set(ch, fn);
    }),
    removeHandler: vi.fn((ch: string) => fixture.ipcHandlers.delete(ch)),
  },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { createWorldClockEngine } from '@closure/desktop-agent';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { listCausalRipples } from '../main/db/worldSimV2Repository';
import { insertWorldSlice } from '../main/db/worldStateRepository';
import { projectWorldSimRippleInputs } from '../main/ipc/worldSimRippleInputs';
import {
  _resetWorldSimV2WiringStateForTest,
  createShellWorldClockEnginePorts,
  handlePostWorldGenerationPublishWorldSimV2,
  registerWorldSimV2Ipc,
} from '../main/ipc/worldSimV2Ipc';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const mkChar = (
  overrides: Partial<CharacterAssetCard> & { id: string; name: string },
): CharacterAssetCard => ({
  type: 'character',
  basics: { occupation: '朝臣' },
  tags: [],
  relationships: [],
  sourceRefs: [],
  status: 'active',
  ...overrides,
});
const mkEp = (
  id: string,
  index: number,
  title: string,
  extra?: Partial<EpisodeOutline>,
): EpisodeOutline =>
  ({ id, index, title, summary: '', status: 'drafted', ...extra }) as EpisodeOutline;
const mkPatch = (
  subjectId: string,
  axis: WorldPatch['axis'],
  patchPath: string,
  value: unknown,
  summary?: string,
  extra?: { evidenceSceneId?: string },
) => ({
  subjectId,
  axis,
  path: patchPath,
  op: 'replace' as const,
  value,
  ...(summary ? { summary } : {}),
  ...extra,
});
const mkScene = (
  id: string,
  episodeId: string,
  storyTime: number,
  chapter: number,
  assetRefs: string[],
  extra?: Record<string, unknown>,
) => ({
  id,
  episodeId,
  storyTime,
  presentationOrder: { chapter, pos: 0 },
  role: 'normal',
  lineTags: [],
  assetRefs,
  ...extra,
});
const mkSubj = (id: string, name: string, t: number, type = 'character') => ({
  id,
  type,
  name,
  firstSeenStoryTime: t,
});

function createRegisteredProject(
  rootDir: string,
  folderName: string,
  docOverrides?: Record<string, unknown>,
) {
  const dir = path.join(rootDir, folderName);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  allowPath(dir);
  const doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument(folderName, 'novel'),
    ...docOverrides,
  });
  saveProject(dir, doc);
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(dir),
    path: path.resolve(dir),
  });
  return { projectDir: dir, projectId: getProject(path.resolve(dir))!.projectId };
}

function writeTwoNodeAtlas(projectDir: string, projectId: string): AtlasWorkspace {
  const ws = createEmptyAtlas(projectId);
  ws.domains['dom-main'] = {
    version: 1,
    domainId: 'dom-main',
    title: '主世界',
    geometryKind: 'topology',
    dimension: 2,
    capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
    ruleRefs: [],
  };
  const mkObj = (objectId: string, title: string, locationId: string) => ({
    version: 1,
    objectId,
    kind: 'settlement' as const,
    title,
    locationId,
    domainId: 'dom-main',
    sourceRefs: [],
    adoption: 'adopted' as const,
  });
  ws.objects['obj-dock'] = mkObj('obj-dock', '北境运河码头', 'loc-dock');
  ws.objects['obj-capital'] = mkObj('obj-capital', '京城兵部', 'loc-capital');
  ws.connections['conn-dock-capital'] = {
    version: 1,
    connectionId: 'conn-dock-capital',
    from: { objectId: 'obj-dock' },
    destination: { kind: 'object', objectId: 'obj-capital' },
    direction: 'bidirectional',
    passageKind: 'road',
    duration: { value: 144, unit: 'hours' },
    sourceRefs: [],
    adoption: 'adopted',
  };
  mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
  writeFileSync(path.join(projectDir, 'maps', 'atlas.json'), serializeAtlasDocument(ws), 'utf-8');
  return ws;
}

const mockCheckpoint = vi.fn(async (input: { label: string }) => ({
  committed: true,
  skipped: false,
  oid: '1234567890abcdef1234567890abcdef12345678',
  headOid: '1234567890abcdef1234567890abcdef12345678',
  message: `[安全锚点] ${input.label}`,
}));

let tempRoot = '';
let disposeV2: (() => void) | undefined;

describe('WorldSim v2 causal ripple input projection & tick wiring', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'closure-wsim-ripple-'));
    fixture.home = tempRoot;
    fixture.ipcHandlers.clear();
    _resetWorldSimV2WiringStateForTest();
    mkdirSync(path.join(tempRoot, '.closure', 'data'), { recursive: true });
    getDb();
  });

  afterEach(() => {
    disposeV2?.();
    disposeV2 = undefined;
    _resetWorldSimV2WiringStateForTest();
    closeDb();
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      /* best-effort Windows cleanup */
    }
  });

  afterAll(() => {
    fixture.home = '';
  });

  it('projects actorLocationNodeIds, cognitionByActor, presentSceneIdsByActor, and triggerEvents and persists closure_world_sim_ripple on manual ticks without duplicating', async () => {
    disposeV2 = registerWorldSimV2Ipc({ createCheckpoint: mockCheckpoint });
    const sActor = mkChar({
      id: 'char-s1',
      name: '严嵩',
      characterTier: 'S',
      npcAutonomy: { independentAgenda: '暗中截留北境军粮' },
    });
    const aActor = mkChar({
      id: 'char-a1',
      name: '戚继光',
      characterTier: 'A',
      npcAutonomy: { independentAgenda: '追查边关粮草缺口' },
    });
    const { projectDir, projectId } = createRegisteredProject(tempRoot, 'proj-atlas-ripple', {
      asset_cards: [sActor, aActor],
      episode_outlines: [mkEp('ep-1', 0, '码头异动')],
      scene_graph: {
        lines: [],
        edges: [],
        nodes: [
          mkScene('sc-capital-1', 'ep-1', 1, 0, ['char-a1'], { location_refs: ['loc-capital'] }),
        ],
      },
      world_sim_v2: { autonomyMode: 'undercurrent_auto', enabled: true },
    });
    writeTwoNodeAtlas(projectDir, projectId);

    insertWorldSlice(
      projectId,
      { id: 'ep-1:1', episodeId: 'ep-1', storyTime: 1, title: '北境军粮被劫' },
      [
        mkPatch('char-s1', 'physical', '/location', 'subject://loc-dock', '严嵩抵达北境运河码头'),
        mkPatch(
          'char-s1',
          'factional',
          '/north_supply_blockade',
          'blocked',
          '北境军粮船在运河码头遭截留，边关粮价将急涨',
        ),
        mkPatch(
          'character:char-a1',
          'cognitive',
          '/believes/supply_safe',
          '误以为军粮已顺利发运',
          '戚继光尚未得知运河变故',
        ),
      ],
      [mkSubj('char-s1', '严嵩', 1), mkSubj('char-a1', '戚继光', 1)],
      'derived',
    );

    const ports = createShellWorldClockEnginePorts(projectDir, {
      createCheckpoint: mockCheckpoint,
      asOfEpisodeId: 'ep-1',
    });
    const state = await ports.loadState(projectId, 'ep-1');
    expect(state.actorLocationNodeIds).toEqual({ 'char-s1': 'obj-dock', 'char-a1': 'obj-capital' });
    expect(state.presentSceneIdsByActor?.['char-a1']).toContain('sc-capital-1');
    expect(state.cognitionByActor?.['char-a1']?.length).toBeGreaterThan(0);
    expect(state.triggerEvents?.length).toBeGreaterThan(0);
    const factionalSeed = state.triggerEvents?.find((s) =>
      s.originEventSummary.includes('北境军粮船'),
    );
    expect(factionalSeed?.originNodeId).toBe('obj-dock');
    expect(factionalSeed?.targetActorIds).toEqual(['char-a1']);

    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    const manualTickHandler = fixture.ipcHandlers.get(WORLD_SIM_V2_IPC_CHANNELS.runManualTick)!;
    const tick1 = (await manualTickHandler(mainEvent, {
      projectPath: projectDir,
      asOfEpisodeId: 'ep-1',
      storyTimeDeltaDays: 1,
    })) as WorldSimV2RunManualTickResult;
    expect(tick1.ok).toBe(true);

    const afterTick1 = listCausalRipples(projectId);
    expect(afterTick1.length).toBeGreaterThan(0);
    const supplyRipple = afterTick1.find((r) => r.originEventSummary.includes('北境军粮船'));
    expect(supplyRipple).toBeDefined();
    expect(supplyRipple?.originNodeId).toBe('obj-dock');
    expect(supplyRipple?.targetNodeId).toBe('obj-capital');
    expect(supplyRipple?.status).toBe('in_transit');
    expect(supplyRipple!.etaStoryTimeDays).toBeGreaterThan(supplyRipple!.departStoryTimeDays);

    const evtCount1 = afterTick1.filter((r) => r.rippleId.startsWith('rip_evt_')).length;
    expect(evtCount1).toBeGreaterThan(0);
    const tick2 = (await manualTickHandler(mainEvent, {
      projectPath: projectDir,
      asOfEpisodeId: 'ep-1',
      storyTimeDeltaDays: 10,
    })) as WorldSimV2RunManualTickResult;
    expect(tick2.ok).toBe(true);
    const afterTick2 = listCausalRipples(projectId);
    expect(afterTick2.filter((r) => r.rippleId.startsWith('rip_evt_')).length).toBe(evtCount1);
    expect(afterTick2.find((r) => r.rippleId === supplyRipple!.rippleId)?.status).toBe('arrived');

    // Regression (P1-2): actor in BOTH asset_cards & actorClocks still resolves non-exact slug variants
    insertWorldSlice(
      projectId,
      { id: 'ep-1:2', episodeId: 'ep-1', storyTime: 2, title: '移防码头' },
      [mkPatch('npc:CHAR-A1', 'physical', '/location', 'obj-dock')],
      [mkSubj('npc:CHAR-A1', '戚继光', 2)],
      'derived',
    );
    expect((await ports.loadState(projectId, 'ep-1')).actorLocationNodeIds?.['char-a1']).toBe(
      'obj-dock',
    );
  });

  it('degrades gracefully without Atlas and threads triggerEvents through post-publish auto-tick scheduler', async () => {
    disposeV2 = registerWorldSimV2Ipc({ createCheckpoint: mockCheckpoint });
    const sActor = mkChar({
      id: 'char-s1',
      name: '严嵩',
      characterTier: 'S',
      npcAutonomy: { independentAgenda: '夺取盐铁专营权' },
    });
    const aActor = mkChar({
      id: 'char-a1',
      name: '海瑞',
      characterTier: 'A',
      npcAutonomy: { independentAgenda: '上疏弹劾贪腐' },
    });
    const { projectDir, projectId } = createRegisteredProject(tempRoot, 'proj-no-atlas-auto', {
      asset_cards: [sActor, aActor],
      episode_outlines: [mkEp('ep-1', 0, '盐案爆发', { unit_ref: 'u-1', unit_phase: 'harvest' })],
      world_sim_v2: { autonomyMode: 'undercurrent_auto', enabled: true },
    });

    const writes = [
      {
        slice: { id: 'ep-1:10', episodeId: 'ep-1', storyTime: 10, title: '盐运司火灾' },
        patches: [
          mkPatch(
            'faction:salt-guild',
            'factional',
            '/salt_warehouse',
            'burned',
            '两淮盐运司总仓突发大火，盐价暴涨',
          ),
        ],
      },
    ];
    insertWorldSlice(
      projectId,
      writes[0]!.slice,
      writes[0]!.patches,
      [mkSubj('faction:salt-guild', '两淮盐帮', 10, 'faction')],
      'derived',
    );

    const ports = createShellWorldClockEnginePorts(projectDir, { asOfEpisodeId: 'ep-1' });
    const state = await ports.loadState(projectId, 'ep-1');
    expect(state.actorLocationNodeIds).toEqual({});
    expect(state.triggerEvents?.length).toBeGreaterThan(0);

    const hook = handlePostWorldGenerationPublishWorldSimV2({
      projectId,
      projectDir,
      episodeId: 'ep-1',
      generation: 1,
      writes,
    });
    expect(hook.tickScheduled).toBe(true);
    await hook.tickPromise;

    const ripples = listCausalRipples(projectId);
    expect(ripples.length).toBeGreaterThan(0);
    expect(ripples[0]?.originEventSummary).toContain('两淮盐运司总仓突发大火');
    expect(ripples[0]?.originNodeId).toBeUndefined();
    expect(ripples[0]?.status).toBe('in_transit');
  });

  it('enforces dual-track Fail-Closed: adult_only actors, episodes, and patches never leak into triggerEvents or ripples when allowAdult === false', async () => {
    const publicActor = mkChar({
      id: 'char-public',
      name: '林冲',
      characterTier: 'S',
      npcAutonomy: { independentAgenda: '整顿禁军防务' },
    });
    const adultActor = mkChar({
      id: 'char-adult',
      name: '秘密角色',
      characterTier: 'A',
      tags: ['adult_only'],
      npcAutonomy: { independentAgenda: '私密筹谋' },
    });
    const adultLoc = {
      type: 'location' as const,
      id: 'loc-adult',
      name: '暗阁',
      tags: ['adult_only'],
      relationships: [],
      sourceRefs: [],
      status: 'active' as const,
    };
    const { projectDir, projectId } = createRegisteredProject(tempRoot, 'proj-dual-track', {
      asset_cards: [publicActor, adultActor, adultLoc],
      episode_outlines: [mkEp('ep-1', 0, '公开章'), mkEp('ep-adult', 1, '暗线番外')],
      scene_graph: {
        lines: [],
        edges: [],
        nodes: [
          mkScene('sc-adult-1', 'ep-adult', 10, 1, ['char-public'], { locationIds: ['loc-adult'] }),
          mkScene('sc-adult-inline', 'ep-1', 10, 0, ['char-public'], { lineTags: ['adult_only'] }),
        ],
      },
      novel: {
        chapters: [
          {
            id: 'ep-1',
            title: '公开章',
            sort_order: 0,
            distributionMode: 'public_serialized',
            sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ep-1.md' }],
          },
          {
            id: 'ep-adult',
            title: '暗线番外',
            sort_order: 1,
            distributionMode: 'internal_unlocked',
            adultOnly: true,
            sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ep-adult.md' }],
          },
        ],
      },
      world_sim_v2: { autonomyMode: 'undercurrent_auto', enabled: true },
    });
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookProfile: 'public_serialized' }),
      'utf-8',
    );
    writeFileSync(path.join(projectDir, 'chapters', 'ep-1.md'), '公开正文', 'utf-8');
    writeFileSync(
      path.join(projectDir, 'chapters', 'ep-adult.md'),
      '---\ndistributionMode: internal_unlocked\nratingScope: adult_only\n---\n成人番外',
      'utf-8',
    );
    const ws = writeTwoNodeAtlas(projectDir, projectId);
    ws.objects['obj-adult-loc'] = {
      version: 1,
      objectId: 'obj-adult-loc',
      kind: 'building',
      title: '暗阁密室',
      locationId: 'loc-adult',
      domainId: 'dom-main',
      sourceRefs: [],
      adoption: 'adopted',
    };
    writeFileSync(path.join(projectDir, 'maps', 'atlas.json'), serializeAtlasDocument(ws), 'utf-8');

    insertWorldSlice(
      projectId,
      { id: 'ep-1:10', episodeId: 'ep-1', storyTime: 10, title: '城防整顿' },
      [
        mkPatch('char-public', 'factional', '/garrison_alert', 'high', '禁军连夜加强京城北门戒备'),
        mkPatch('char-adult', 'physical', '/location', 'obj-dock', '秘密角色潜入运河码头'),
        mkPatch('char-public', 'relational', '/relations/char-adult', 'ally', '路径含成人ID约定'),
        mkPatch('char-public', 'relational', '/contact', 'character:char-adult', '前缀值联络'),
        mkPatch('char-public', 'physical', '/location', 'subject://loc-adult', '前往隐秘居所'),
        mkPatch('char-public', 'relational', '/secret', 'subject://char-adult', '暗中密会'),
        mkPatch('char-public', 'physical', '/location', 'obj-adult-loc', '潜入密室'),
        mkPatch(
          'char-public',
          'relational',
          '/nested',
          { refs: ['subject://character:CHAR-ADULT'] },
          '嵌套对象密约',
        ),
        mkPatch('char-public', 'physical', '/presence_scene', 'sc-adult-1'),
        mkPatch('char-public', 'physical', '/presence_scene', 'sc-adult-inline'),
        mkPatch('char-public', 'relational', '/inline_ev', 'seen', '内联成人场证据', {
          evidenceSceneId: 'sc-adult-inline',
        }),
      ],
      [mkSubj('char-public', '林冲', 10), mkSubj('char-adult', '秘密角色', 10)],
      'derived',
    );
    insertWorldSlice(
      projectId,
      { id: 'ep-adult:20', episodeId: 'ep-adult', storyTime: 20, title: '成人章事件' },
      [mkPatch('faction:hidden', 'factional', '/adult_plot', 'active', '成人番外专属阵营事件')],
      [mkSubj('char-adult', '秘密角色', 20)],
      'derived',
    );

    const ports = createShellWorldClockEnginePorts(projectDir, {
      createCheckpoint: mockCheckpoint,
    });
    const state = await ports.loadState(projectId);
    expect(state.allowAdult).toBe(false);
    expect(state.actorLocationNodeIds?.['char-adult']).toBeUndefined();
    expect(state.actorLocationNodeIds?.['char-public']).not.toBe('obj-adult-loc');
    const pubScenes = state.presentSceneIdsByActor?.['char-public'] ?? [];
    expect(pubScenes).not.toContain('sc-adult-1');
    expect(pubScenes).not.toContain('sc-adult-inline');
    const summaries = (state.triggerEvents ?? []).map((s) => s.originEventSummary).join('\n');
    expect(summaries).toContain('禁军连夜加强京城北门戒备');
    expect(summaries).not.toMatch(
      /秘密角色|路径含成人ID约定|前缀值联络|前往隐秘居所|暗中密会|潜入密室|嵌套对象密约|内联成人场证据|成人番外专属阵营事件/,
    );
    expect(state.worldPatches?.map((p) => p.path)).toEqual(['/garrison_alert']);

    // Direct raw-doc regression (P1-1b): ratingScope:'adult_only' scene & tags:['adult_only'] Atlas object in ep-1
    const rawAtlas = structuredClone(ws);
    (rawAtlas.objects as Record<string, unknown>)['obj-adult-tagged'] = {
      ...ws.objects['obj-adult-loc'],
      objectId: 'obj-adult-tagged',
      locationId: undefined,
      tags: ['adult_only'],
    };
    const mkWP = (id: string, p: ReturnType<typeof mkPatch>): WorldPatch => ({
      ...p,
      id,
      sliceId: 'ep-1:10',
      source: 'derived',
      storyTime: 10,
    });
    const rawProj = projectWorldSimRippleInputs({
      assetCards: [publicActor],
      sceneGraph: {
        lines: [],
        edges: [],
        nodes: [
          { ...mkScene('sc-adult-raw', 'ep-1', 10, 0, ['char-public']), ratingScope: 'adult_only' },
        ],
      } as unknown as SceneGraph,
      atlasWorkspace: rawAtlas,
      actorClocks: [],
      eligibleSlices: [{ id: 'ep-1:10', episodeId: 'ep-1', storyTime: 10, title: '公开章' }],
      worldPatches: [
        mkWP('p1', mkPatch('char-public', 'physical', '/location', 'obj-adult-tagged', '踏入禁地')),
        mkWP('p2', mkPatch('char-public', 'physical', '/presence_scene', 'sc-adult-raw')),
        mkWP(
          'p3',
          mkPatch('char-public', 'relational', '/raw_ev', 'x', '原始成人场证据', {
            evidenceSceneId: 'sc-adult-raw',
          }),
        ),
      ],
      existingRipples: [],
      isEpisodeWithinHorizon: () => true,
      resolveSliceEpisodeId: (s) => s.episodeId,
      allowAdult: false,
      adultScope: {
        adultActorIds: new Set(['char-adult', 'loc-adult']),
        adultEpisodeIds: new Set(['ep-adult']),
      },
    });
    expect(rawProj.actorLocationNodeIds['char-public']).toBeUndefined();
    expect(rawProj.presentSceneIdsByActor?.['char-public'] ?? []).not.toContain('sc-adult-raw');
    expect(rawProj.worldPatches).toEqual([]);
    expect((rawProj.triggerEvents ?? []).map((s) => s.originEventSummary).join('\n')).not.toMatch(
      /踏入禁地|原始成人场证据/,
    );

    const tickRes = await createWorldClockEngine(ports).runTick({
      projectId,
      triggerKind: 'manual',
      asOfEpisodeId: 'ep-1',
      storyTimeDeltaDays: 2,
    });
    expect(tickRes.ok).toBe(true);
    const persisted = listCausalRipples(projectId);
    expect(persisted.length).toBeGreaterThan(0);
    expect(persisted.every((r) => !/暗中密会|潜入密室|秘密角色/.test(r.originEventSummary))).toBe(
      true,
    );
  });
});
