/**
 * Wave 8B Batch 8B.2 end-to-end & unit verification:
 *  1. DeepInquiry `inspect_atlas` upgraded modes (`route_sim`, `chokepoints`, `envelopment_radar`) + POV/H/T fog isolation + legacy `read` compatibility.
 *  2. ImageStudio Atlas bidirectional bridge (`imageStudioUsage.ts` + `store.ts`): `'atlas-map'` / `'atlas-object'` returnTarget, `'atlas-base-image'` / `'atlas-landmark-visual'` media uses, combined location `environment` + `SpatialObject` + temporal state context, base image & landmark binding.
 *  3. Decon Spatial Ladder (`p3Metrics.ts` + `p4Craft.ts` + `p5Output.ts`): `computeSpatialLadderMetrics`, P4/P5 prompt injection, and `craftType: 'spatial_ladder'` craft card persistence & `search_craft` recall.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('node:path') as typeof import('node:path');
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'wave8b-links-home-'));
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => TEST_HOME,
    isPackaged: false,
    getVersion: () => '0.5.0',
  },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => null,
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return { ...actual, resolveTaskModel: vi.fn(), assignmentThinkingControl: vi.fn() };
});

vi.mock('@closure/model-protocols', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/model-protocols')>();
  return { ...actual, generateText: vi.fn(), generateEmbeddings: vi.fn() };
});

import { createEmptyProjectDocument, saveProject } from '../main/sync';
import type { DeconFacts, DeconSpan } from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  buildBootstrapAtlasWorkspace,
  makeAtlasCommand,
  serializeAtlasDocument,
  type AtlasDelta,
  type AtlasWorkspace,
  type NarrativeSpatialExtensionV1,
  type SpatialFogExtensionV1,
} from '@closure/shared-contracts/atlas';
import {
  mediaUseSchema,
  studioContextInputSchema,
  type StudioPreparedContext,
} from '@closure/shared-contracts/contracts/image-studio';
import { closeDb } from '../main/db/index';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { _setCraftKbUserDirForTest } from '../main/db/craftKbPaths';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { executeDeepInquiryReadonlyRetrievalTool } from '../main/runtime/deepInquiry/novelContextTools';
import {
  assertStudioUsageTarget,
  isValidStudioReturnTarget,
  readStudioContextSubject,
  studioSourceEntries,
  studioUsageTargets,
  type AtlasLandmarkStudioContext,
  type AtlasMapStudioContext,
} from '../main/imageStudio/imageStudioUsage';
import {
  bindAtlasBaseImage,
  bindAtlasLandmarkVisual,
  importStudioMedia,
  listAtlasMediaUses,
  StudioError,
  type StudioStorePorts,
} from '../main/imageStudio/store';
import { computeSpatialLadderMetrics, formatSpatialLadderSummary } from '../main/decon/p3Metrics';
import {
  SPATIAL_LADDER_CRAFT_TYPE,
  buildDeconP4ArcUserPrompt,
  buildSpatialLadderCraftCardDocument,
  persistSpatialLadderCraftCard,
} from '../main/decon/p4Craft';
import { buildDeconBookReadingUserPrompt } from '../main/decon/p5Output';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);

const createdDirs: string[] = [];

function makeTempProject(name = 'Wave8B Links Project'): {
  projectDir: string;
  doc: ReturnType<typeof createEmptyProjectDocument>;
} {
  const projectDir = mkdtempSync(path.join(TEST_HOME, 'proj-'));
  createdDirs.push(projectDir);
  allowPath(projectDir);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
  const doc = createEmptyProjectDocument(name);
  saveProject(projectDir, doc);
  return { projectDir, doc };
}

function makeTacticalAtlas(projectId: string): AtlasWorkspace {
  const base = buildBootstrapAtlasWorkspace(projectId, 'author-1', '东域沙盘');
  const secretTunnelFog: SpatialFogExtensionV1 = {
    namespace: 'closure:spatial-fog',
    schemaVersion: 1,
    payload: {
      defaultVisibility: 'secret_author_only',
      discoveredByCharacterIds: ['char-spy'],
      readerUnlockedAtEpisodeId: 'ep-10',
      surfaceFacadeTitle: '塌方矿坑',
    },
  };
  const passNarrative: NarrativeSpatialExtensionV1 = {
    namespace: 'closure:narrative-spatial',
    schemaVersion: 1,
    payload: {
      mapTierRank: 2,
      powerCeilingLabel: '筑基巅峰',
      controllingFactionId: 'faction-iron',
      controlStatus: 'besieged',
      tacticalTraits: ['一夫当关', '狭谷险隘'],
      damageSummary: '西侧箭楼已被火油烧毁',
    },
  };
  const deltas: AtlasDelta[] = [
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
        locationId: 'loc-pass',
        domainId: 'domain-main',
        frameId: 'frame-main',
        sourceRefs: [],
        adoption: 'adopted',
        extensions: [passNarrative],
        properties: { elevation: 'high' },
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
      collection: 'objects',
      id: 'obj-camp',
      value: {
        objectId: 'obj-camp',
        version: 0,
        kind: 'landmark',
        title: '北军大营',
        domainId: 'domain-main',
        frameId: 'frame-main',
        sourceRefs: [],
        adoption: 'adopted',
      },
    },
    {
      op: 'put',
      collection: 'objects',
      id: 'obj-mist',
      value: {
        objectId: 'obj-mist',
        version: 0,
        kind: 'landmark',
        title: '迷雾断崖',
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
        distance: { value: 9, unit: 'km' },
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
        distance: { value: 18, unit: 'km' },
        sourceRefs: [],
        adoption: 'adopted',
      },
    },
    {
      op: 'put',
      collection: 'connections',
      id: 'conn-camp-pass',
      value: {
        connectionId: 'conn-camp-pass',
        version: 0,
        from: { objectId: 'obj-camp' },
        destination: { kind: 'object', objectId: 'obj-pass' },
        direction: 'bidirectional',
        passageKind: 'road',
        distance: { value: 18, unit: 'km' },
        sourceRefs: [],
        adoption: 'adopted',
      },
    },
    {
      op: 'put',
      collection: 'connections',
      id: 'conn-town-mist',
      value: {
        connectionId: 'conn-town-mist',
        version: 0,
        from: { objectId: 'obj-town' },
        destination: { kind: 'object', objectId: 'obj-mist' },
        direction: 'bidirectional',
        passageKind: 'path',
        sourceRefs: [],
        adoption: 'adopted',
      },
    },
    {
      op: 'put',
      collection: 'connections',
      id: 'conn-secret-bypass',
      value: {
        connectionId: 'conn-secret-bypass',
        version: 0,
        from: { objectId: 'obj-town' },
        destination: { kind: 'object', objectId: 'obj-capital' },
        direction: 'bidirectional',
        passageKind: 'path',
        distance: { value: 6, unit: 'km' },
        extensions: [secretTunnelFog],
        sourceRefs: [],
        adoption: 'adopted',
      },
    },
  ];
  const applied = applyAtlasCommand(
    base,
    makeAtlasCommand(
      base,
      { operationId: 'op-tactical-seed', projectId, actor: { id: 'author-1', kind: 'author' } },
      deltas,
      'design_revision',
    ),
  );
  expect(applied.receipt.status).toBe('applied');
  return applied.workspace;
}

afterEach(() => {
  _setCraftKbUserDirForTest(null);
  closeDb();
  resetSqliteVecState();
  for (const dir of createdDirs.splice(0)) {
    revokePath(dir);
  }
});

afterAll(() => {
  _setCraftKbUserDirForTest(null);
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
});

describe('1. DeepInquiry inspect_atlas 升级（route_sim / chokepoints / envelopment_radar + POV/H/T 隔离）', () => {
  it('route_sim 支持临时封路与动态速率档案，绝不走未揭晓密道绕行', async () => {
    const { projectDir } = makeTempProject('Atlas Inquiry');
    writeFileSync(path.join(projectDir, 'chapters', 'ep-05.md'), '# 第5章\n夜探断风关。', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ep-10.md'), '# 第10章\n密道现世。', 'utf8');
    const ws = makeTacticalAtlas('proj-inquiry');
    writeFileSync(path.join(projectDir, 'maps', 'atlas.json'), serializeAtlasDocument(ws), 'utf8');

    // Uninformed POV at ep-05, fast_horse: town -> pass (9km) -> capital (18km) = 27km / 18km/h = 1.5h
    const openRoute = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-hero',
      params: {
        mode: 'route_sim',
        fromObjectId: 'obj-town',
        toObjectId: 'obj-capital',
        speedProfile: 'fast_horse',
      },
    });
    expect(openRoute.ok).toBe(true);
    expect(openRoute.isolatedAuthorSecretCount).toBe(1);
    const routeMeta = openRoute.metadata.route as {
      reachable: string;
      estimatedHours?: number;
      objectIds: string[];
    };
    expect(routeMeta.reachable).toBe('true');
    expect(routeMeta.objectIds).toEqual(['obj-town', 'obj-pass', 'obj-capital']);
    expect(routeMeta.estimatedHours).toBeCloseTo(1.5, 3);
    expect(openRoute.output).not.toContain('conn-secret-bypass');

    // Temporarily seal conn-town-pass -> uninformed POV cannot reach capital (secret bypass stays hidden!)
    const blockedRoute = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-hero',
      params: {
        mode: 'route_sim',
        fromObjectId: 'obj-town',
        toObjectId: 'obj-capital',
        speedProfile: 'fast_horse',
        temporaryBlockedConnectionIds: ['conn-town-pass'],
      },
    });
    const blockedMeta = blockedRoute.metadata.route as { reachable: string; objectIds: string[] };
    expect(blockedMeta.reachable).not.toBe('true');
    expect(blockedMeta.objectIds).toEqual([]);
    expect(blockedRoute.isolatedAuthorSecretCount).toBe(1);

    // Sealing all visible exits from town (including unmeasured mist path) proves exact reachable === 'false'
    const fullyBlockedRoute = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-hero',
      params: {
        mode: 'route_sim',
        fromObjectId: 'obj-town',
        toObjectId: 'obj-capital',
        speedProfile: 'fast_horse',
        temporaryBlockedConnectionIds: ['conn-town-pass', 'conn-town-mist'],
      },
    });
    const fullyBlockedMeta = fullyBlockedRoute.metadata.route as {
      reachable: string;
      objectIds: string[];
    };
    expect(fullyBlockedMeta.reachable).toBe('false');
    expect(fullyBlockedMeta.objectIds).toEqual([]);
    expect(fullyBlockedRoute.isolatedAuthorSecretCount).toBe(1);

    // Informed spy POV knows secret bypass -> reaches capital directly even with both visible edges sealed!
    const spyRoute = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-spy',
      params: {
        mode: 'route_sim',
        fromObjectId: 'obj-town',
        toObjectId: 'obj-capital',
        speedProfile: 'mortal_foot',
        temporaryBlockedConnectionIds: ['conn-town-pass', 'conn-town-mist'],
      },
    });
    const spyMeta = spyRoute.metadata.route as { reachable: string; connectionIds: string[] };
    expect(spyMeta.reachable).toBe('true');
    expect(spyMeta.connectionIds).toEqual(['conn-secret-bypass']);
    expect(spyRoute.isolatedAuthorSecretCount).toBe(0);
  });

  it('chokepoints 与 envelopment_radar 遵守 POV/H 隔离并诚实标注未标距离出口', async () => {
    const { projectDir } = makeTempProject('Atlas Chokepoints');
    writeFileSync(path.join(projectDir, 'chapters', 'ep-05.md'), '# 第5章\n', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ep-10.md'), '# 第10章\n', 'utf8');
    const ws = makeTacticalAtlas('proj-choke');
    writeFileSync(path.join(projectDir, 'maps', 'atlas.json'), serializeAtlasDocument(ws), 'utf8');

    // Early horizon (ep-05): obj-pass & obj-town are articulation points; secret bypass is hidden
    const chokeEarly = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      params: { mode: 'chokepoints' },
    });
    expect(chokeEarly.ok).toBe(true);
    expect(chokeEarly.isolatedAuthorSecretCount).toBe(1);
    const aps = chokeEarly.metadata.articulationPoints as Array<{ objectId: string }>;
    expect(aps.map((a) => a.objectId)).toContain('obj-pass');

    // Envelopment radar: target at obj-town (mortal_foot), pursuer at obj-camp (fast_horse)
    // Exit obj-pass: target 9km/4.5 = 2h, pursuer 18km/18 = 1h -> leadTime = -1h (sealed_by_pursuer!)
    // Exit obj-mist: unmeasured -> honest unresolved!
    const radar = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-hero',
      params: {
        mode: 'envelopment_radar',
        target: {
          actorId: 'hero',
          label: '主角',
          startObjectId: 'obj-town',
          speedProfile: 'mortal_foot',
        },
        pursuers: [
          {
            actorId: 'army',
            label: '北军轻骑',
            startObjectId: 'obj-camp',
            speedProfile: 'fast_horse',
          },
        ],
        exitObjectIds: ['obj-pass', 'obj-mist'],
      },
    });
    expect(radar.ok).toBe(true);
    expect(radar.isolatedAuthorSecretCount).toBe(1);
    const env = radar.metadata.envelopment as {
      sealedExitIds: string[];
      unresolvedExitIds: string[];
      exits: Array<{ exitObjectId: string; minLeadTimeHours?: number; envelopmentStatus: string }>;
    };
    expect(env.sealedExitIds).toEqual(['obj-pass']);
    expect(env.unresolvedExitIds).toEqual(['obj-mist']);
    expect(env.exits.find((e) => e.exitObjectId === 'obj-pass')?.minLeadTimeHours).toBeCloseTo(
      -1,
      3,
    );
    expect(env.exits.find((e) => e.exitObjectId === 'obj-mist')?.minLeadTimeHours).toBeUndefined();

    // Default read mode remains backward-compatible and still filters hidden secret connections
    const legacyRead = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      params: { mode: 'read', query: '断风关' },
    });
    expect(legacyRead.ok).toBe(true);
    expect(legacyRead.output).toContain('断风关');
    expect(legacyRead.output).not.toContain('conn-secret-bypass');
  });

  it('Major-3b: inspect_atlas 禁止裸序列化 properties 且在所有模式下对未揭晓 rumored 伪装地标严格展示表象名', async () => {
    const { projectDir } = makeTempProject('Atlas Rumored Mask Inquiry');
    writeFileSync(path.join(projectDir, 'chapters', 'ep-05.md'), '# 第5章\n', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ep-10.md'), '# 第10章\n', 'utf8');

    const base = makeTacticalAtlas('proj-rumored-mask');
    const rumoredFog: SpatialFogExtensionV1 = {
      namespace: 'closure:spatial-fog',
      schemaVersion: 1,
      payload: {
        defaultVisibility: 'rumored',
        surfaceFacadeTitle: '废弃客栈',
        surfaceFacadeNote: '城郊荒废已久的老客栈',
        readerUnlockedAtEpisodeId: 'ep-10',
        discoveredByCharacterIds: ['char-spy'],
      },
    };
    const extended = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        {
          operationId: 'op-add-rumored-inn',
          projectId: 'proj-rumored-mask',
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-pass',
            value: {
              ...base.objects['obj-pass']!,
              properties: {
                elevation: 'high',
                secrets: '绝对不能泄露的公开节点暗桩密语',
              },
            },
          },
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-shadow-inn',
            value: {
              objectId: 'obj-shadow-inn',
              version: 0,
              kind: 'building',
              title: '影阁地下总坛',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
              extensions: [rumoredFog],
              properties: {
                secrets: '影阁暗库藏有秘钥',
                controllingFactionId: 'shadow-sect',
                storyState: 'active-hq',
                elevation: 'low',
              },
            },
          },
          {
            op: 'put',
            collection: 'connections',
            id: 'conn-town-inn',
            value: {
              connectionId: 'conn-town-inn',
              version: 0,
              from: { objectId: 'obj-town' },
              destination: { kind: 'object', objectId: 'obj-shadow-inn' },
              direction: 'bidirectional',
              passageKind: 'road',
              distance: { value: 9, unit: 'km' },
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
        ],
        'design_revision',
      ),
    );
    expect(extended.receipt.status).toBe('applied');
    writeFileSync(
      path.join(projectDir, 'maps', 'atlas.json'),
      serializeAtlasDocument(extended.workspace),
      'utf8',
    );

    // 1. mode='read' at ep-05 (uninformed character POV)
    const readRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-hero',
      params: { mode: 'read', limit: 20 },
    });
    expect(readRes.ok).toBe(true);
    expect(readRes.output).toContain('废弃客栈');
    expect(readRes.output).toContain('城郊荒废已久的老客栈');
    expect(readRes.output).toContain('地势：high');
    for (const leaked of [
      '影阁地下总坛',
      '影阁暗库',
      'shadow-sect',
      'active-hq',
      '绝对不能泄露的公开节点暗桩密语',
      '{"',
    ]) {
      expect(readRes.output).not.toContain(leaked);
    }

    // 2. mode='route_sim' at ep-05 -> shows 废弃客栈, never 影阁地下总坛, and true name cannot resolve!
    const routeById = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-hero',
      params: {
        mode: 'route_sim',
        fromObjectId: 'obj-town',
        toObjectId: 'obj-shadow-inn',
        speedProfile: 'fast_horse',
      },
    });
    expect(routeById.ok).toBe(true);
    expect(routeById.output).toContain('废弃客栈');
    expect(routeById.output).not.toContain('影阁地下总坛');

    const routeByTrueName = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-hero',
      params: { mode: 'route_sim', from: '青云镇', to: '影阁地下总坛' },
    });
    expect(routeByTrueName.metadata.missingEndpoint).toBe(true);

    // 3. mode='chokepoints' & 'envelopment_radar' at ep-05 -> zero true-name leak
    const choke = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-hero',
      params: { mode: 'chokepoints' },
    });
    expect(JSON.stringify(choke)).not.toContain('影阁地下总坛');

    const radar = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-hero',
      params: {
        mode: 'envelopment_radar',
        target: { actorId: 'hero', startObjectId: 'obj-town', speedProfile: 'mortal_foot' },
        pursuers: [{ actorId: 'army', startObjectId: 'obj-camp', speedProfile: 'fast_horse' }],
        exitObjectIds: ['obj-shadow-inn'],
      },
    });
    expect(JSON.stringify(radar)).not.toContain('影阁地下总坛');
    expect(radar.output).toContain('废弃客栈');

    // 4. Informed spy POV sees true title, yet raw secrets property is STILL never serialized!
    const spyRead = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_atlas',
      asOfEpisodeId: 'ep-05',
      povCharacterId: 'char-spy',
      params: { mode: 'read', query: '影阁地下总坛', limit: 20 },
    });
    expect(spyRead.output).toContain('影阁地下总坛');
    expect(spyRead.output).not.toContain('影阁暗库藏有秘钥');
    expect(spyRead.output).not.toContain('{"');
  });
});

describe('2. ImageStudio Atlas 双向桥（imageStudioUsage.ts + store.ts）', () => {
  it('暴露 atlas-map/atlas-object 源入口与 atlas-base-image/atlas-landmark-visual 目标，并组合 location environment + SpatialObject + 时点状态', () => {
    const doc = createEmptyProjectDocument('Atlas Bridge Novel');
    doc.asset_cards = [
      {
        id: 'loc-pass',
        type: 'location',
        name: '断风关',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
        environment: {
          terrain: '绝壁峡谷关隘',
          climate: '朔风凛冽',
          palette: '玄铁灰与残阳赤红',
          lighting: '黄昏逆光',
          sound: '烈风呼啸与战鼓余音',
          moodKeywords: ['肃杀', '孤城', '边塞'],
        },
        secrets: {
          surface: '传闻关底有废弃矿道',
          truth: '绝密：关底藏有龙脉机关',
        },
      },
    ];
    const atlas = makeTacticalAtlas(doc.meta.id);
    const preparedCtx: StudioPreparedContext = {
      novelId: doc.meta.id,
      sourceId: 'project.yaml:meta',
      sourceRevision: String(doc.meta.version),
      sourceHash: '0'.repeat(64),
      snapshot: '{}',
      horizon: 'ep-05',
      storyTime: '第12日黄昏',
      viewpoint: 'char-hero',
      referenceRoles: [],
      returnTarget: { kind: 'image_gen' },
      prepared: true,
      inputsSent: false,
      sourceQualification: 'not-qualified-for-execution',
    };

    // 1. Zero-atlas backward compatibility
    const legacySources = studioSourceEntries(doc, preparedCtx);
    expect(legacySources.some((e) => e.context.sourceId.startsWith('atlas-'))).toBe(false);
    const legacyTargets = studioUsageTargets(doc);
    expect(legacyTargets.some((t) => t.target.kind === 'atlas-base-image')).toBe(false);

    // 2. With Atlas: source entries & usage targets pass strict Zod schemas
    const sources = studioSourceEntries(doc, preparedCtx, { atlas });
    const mapSource = sources.find((e) => e.context.sourceId === 'atlas-map:map-main');
    const objSource = sources.find((e) => e.context.sourceId === 'atlas-object:obj-pass');
    expect(mapSource).toBeDefined();
    expect(objSource).toBeDefined();
    expect(studioContextInputSchema.parse(mapSource!.context).returnTarget).toEqual({
      kind: 'atlas-map',
      mapId: 'map-main',
    });
    expect(studioContextInputSchema.parse(objSource!.context).returnTarget).toEqual({
      kind: 'atlas-object',
      objectId: 'obj-pass',
      mapId: 'map-main',
    });

    const targets = studioUsageTargets(doc, { atlas });
    const baseImgTarget = targets.find(
      (t) => t.target.kind === 'atlas-base-image' && t.target.subjectId === 'map-main',
    );
    const landmarkTarget = targets.find(
      (t) => t.target.kind === 'atlas-landmark-visual' && t.target.subjectId === 'obj-pass',
    );
    expect(baseImgTarget).toBeDefined();
    expect(landmarkTarget).toBeDefined();
    expect(mediaUseSchema.parse(baseImgTarget!.target)).toEqual({
      kind: 'atlas-base-image',
      subjectId: 'map-main',
      slot: 'base',
    });
    expect(mediaUseSchema.parse(landmarkTarget!.target)).toEqual({
      kind: 'atlas-landmark-visual',
      subjectId: 'obj-pass',
      slot: 'landmark',
    });

    // 3. Context subject combines location card environment + SpatialObject + temporal state WITHOUT leaking secrets
    const landmarkCtx = readStudioContextSubject(doc, 'atlas-object:obj-pass', {
      atlas,
      storyTime: '第12日黄昏',
      temporalStateByObjectId: {
        'obj-pass': { weather: '大雪初歇', garrison: '残部三百' },
      },
    }) as AtlasLandmarkStudioContext;
    expect(landmarkCtx.kind).toBe('atlas-object');
    expect(landmarkCtx.locationCardId).toBe('loc-pass');
    expect(landmarkCtx.environment?.terrain).toBe('绝壁峡谷关隘');
    expect(landmarkCtx.environment?.palette).toBe('玄铁灰与残阳赤红');
    expect(landmarkCtx.narrativeSpatial?.controlStatus).toBe('besieged');
    expect(landmarkCtx.narrativeSpatial?.damageSummary).toContain('西侧箭楼');
    expect(landmarkCtx.visualBrief).toContain('绝壁峡谷关隘');
    expect(landmarkCtx.visualBrief).toContain('西侧箭楼');
    expect(landmarkCtx.visualBrief).toContain('第12日黄昏');
    expect(JSON.stringify(landmarkCtx)).not.toContain('龙脉机关');

    const mapCtx = readStudioContextSubject(doc, 'atlas-map:map-main', {
      atlas,
      storyTime: '第12日黄昏',
    }) as AtlasMapStudioContext;
    expect(mapCtx.kind).toBe('atlas-map');
    expect(mapCtx.mapId).toBe('map-main');
    expect(mapCtx.visibleLandmarks.map((l) => l.objectId)).toContain('obj-pass');

    // 4. Return target & usage target validation
    expect(
      isValidStudioReturnTarget(doc, { kind: 'atlas-map', mapId: 'map-main' }, { atlas }),
    ).toBe(true);
    expect(
      isValidStudioReturnTarget(
        doc,
        { kind: 'atlas-object', objectId: 'obj-pass', mapId: 'map-main' },
        { atlas },
      ),
    ).toBe(true);
    expect(
      isValidStudioReturnTarget(doc, { kind: 'atlas-map', mapId: 'map-missing' }, { atlas }),
    ).toBe(false);
    expect(() =>
      assertStudioUsageTarget(
        doc,
        { kind: 'atlas-base-image', subjectId: 'map-main', slot: 'base' },
        { atlas },
      ),
    ).not.toThrow();
    expect(() =>
      assertStudioUsageTarget(
        doc,
        { kind: 'atlas-landmark-visual', subjectId: 'obj-pass', slot: 'concept-night' },
        { atlas },
      ),
    ).not.toThrow();
    expect(() =>
      assertStudioUsageTarget(
        doc,
        { kind: 'atlas-base-image', subjectId: 'map-missing', slot: 'base' },
        { atlas },
      ),
    ).toThrow(StudioError);
  });

  it('store.ts 打通地标生图与回采地图底图完整绑定链路', () => {
    const doc = createEmptyProjectDocument('Atlas Store Bridge');
    const atlas = makeTacticalAtlas(doc.meta.id);
    const root = mkdtempSync(path.join(TEST_HOME, 'studio-atlas-'));
    let raw: string | null = null;
    const appliedUses: Array<{ kind: string; subjectId: string; relativePath: string }> = [];

    const ports: StudioStorePorts = {
      novelId: doc.meta.id,
      registryId: '00001',
      assertCurrent() {},
      readState: () => raw,
      writeState(content, expected) {
        expect(raw).toBe(expected);
        raw = content;
      },
      decodeImage(bytes) {
        let offset = 8;
        const chunks: Buffer[] = [];
        while (offset < bytes.length) {
          const buf = Buffer.from(bytes);
          const len = buf.readUInt32BE(offset);
          if (buf.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
            chunks.push(buf.subarray(offset + 8, offset + 8 + len));
          }
          offset += len + 12;
        }
        expect(inflateSync(Buffer.concat(chunks))).toHaveLength(5);
        return { mimeType: 'image/png', width: 1, height: 1 };
      },
      saveImage(asset, bytes) {
        writeFileSync(path.join(root, path.basename(asset.relativePath)), bytes);
      },
      indexImage() {},
      assertUseTarget(target) {
        assertStudioUsageTarget(doc, target, { atlas });
      },
      applyUse(target, asset) {
        appliedUses.push({
          kind: target.kind,
          subjectId: target.subjectId,
          relativePath: asset.relativePath,
        });
      },
      notify() {},
    };

    const imported = importStudioMedia(ports, PNG_1X1, 'dongyu-base.png');
    const assetId = imported.media[0]!.assetId;
    const binding = { closureProjectId: doc.meta.id, hostSessionId: 'sess-1', documentId: 'doc-1' };

    // Bind as Atlas base image
    const baseRes = bindAtlasBaseImage(ports, binding, assetId, 'map-main', imported.revision);
    expect(baseRes.adoption).toMatchObject({
      mapId: 'map-main',
      assetId,
      mediaType: 'image/png',
      width: 1,
      height: 1,
      sha256: createHash('sha256').update(PNG_1X1).digest('hex'),
    });
    expect(appliedUses[0]).toMatchObject({ kind: 'atlas-base-image', subjectId: 'map-main' });

    // Bind as Atlas landmark visual
    const landmarkState = bindAtlasLandmarkVisual(
      ports,
      binding,
      assetId,
      'obj-pass',
      baseRes.state.revision,
      'concept',
    );
    const uses = listAtlasMediaUses(landmarkState);
    expect(uses).toHaveLength(2);
    expect(
      uses.map((u) => `${u.use.target.kind}:${u.use.target.subjectId}:${u.use.target.slot}`).sort(),
    ).toEqual(['atlas-base-image:map-main:base', 'atlas-landmark-visual:obj-pass:concept']);
  });
});

describe('3. Decon 空间换图梯（p3Metrics + p4Craft + p5Output + search_craft 召回）', () => {
  const mkSpan = (ci: number): DeconSpan => ({
    chapterIndex: ci,
    charStart: 0,
    charEnd: 10,
    paraStart: 0,
    paraEnd: 1,
  });
  const mkFacts = (
    ci: number,
    places: string[],
    opts?: { synopsis?: string; foreshadow?: string[] },
  ): DeconFacts => ({
    synopsis: opts?.synopsis ?? `第${ci + 1}章概要`,
    entities: places.map((name) => ({ name, type: 'place', span: mkSpan(ci) })),
    events: [],
    relationshipEdges: [],
    foreshadowPlanted: (opts?.foreshadow ?? []).map((hint) => ({ hint, span: mkSpan(ci) })),
    infoGap: [],
  });

  it('computeSpatialLadderMetrics 精确计算地点跨度、聚落舞台阶段、平均换图章距、新图前兆窗口与旧图回访率', () => {
    const factsByChapter = new Map<number, DeconFacts>([
      // Stage 0 (ch 0..3): 青云镇, ch 2 foreshadows 断风关!
      [0, mkFacts(0, ['青云镇', '青云镇'])],
      [1, mkFacts(1, ['青云镇', '后山'])],
      [2, mkFacts(2, ['青云镇'], { foreshadow: ['边军传书提及断风关告急'] })],
      [3, mkFacts(3, ['青云镇'])],
      // Stage 1 (ch 4..7): 断风关, ch 6 mentions 东域王都 as entity precursor!
      [4, mkFacts(4, ['断风关', '断风关'])],
      [5, mkFacts(5, ['断风关'])],
      [6, mkFacts(6, ['断风关', '断风关', '东域王都'])],
      [7, mkFacts(7, ['断风关'])],
      // Stage 2 (ch 8..10): 东域王都, ch 9 revisits 青云镇 in mention!
      [8, mkFacts(8, ['东域王都', '东域王都'])],
      [9, mkFacts(9, ['东域王都', '东域王都', '青云镇'])],
      [10, mkFacts(10, ['东域王都'])],
    ]);

    const metrics = computeSpatialLadderMetrics(factsByChapter);
    expect(metrics.totalChaptersAnalyzed).toBe(11);
    expect(metrics.totalUniquePlaces).toBe(4);
    expect(
      metrics.stages.map((s) => ({
        place: s.primaryPlace,
        tier: s.tierRank,
        from: s.fromChapter,
        to: s.toChapter,
      })),
    ).toEqual([
      { place: '青云镇', tier: 1, from: 0, to: 3 },
      { place: '断风关', tier: 2, from: 4, to: 7 },
      { place: '东域王都', tier: 3, from: 8, to: 10 },
    ]);
    // Switch intervals: 4 - 0 = 4, 8 - 4 = 4 -> avg 4
    expect(metrics.mapSwitchCount).toBe(2);
    expect(metrics.newMapSwitchCount).toBe(2);
    expect(metrics.avgMapSwitchChapters).toBe(4);

    // Precursors: 断风关 foreshadowed at ch 2 (stage starts ch 4 -> lead 2), 东域王都 entity at ch 6 (stage starts ch 8 -> lead 2)
    expect(metrics.precursorSignals).toHaveLength(2);
    expect(metrics.avgPrecursorWindowChapters).toBe(2);
    expect(metrics.precursorSignals.find((p) => p.placeName === '断风关')?.source).toBe(
      'foreshadow',
    );
    expect(metrics.precursorSignals.find((p) => p.placeName === '东域王都')?.source).toBe('entity');

    // Old-map revisit rate: completed maps = 青云镇 & 断风关 (2); 青云镇 revisited at ch 9 -> 1 / 2 = 0.5
    expect(metrics.completedMapCount).toBe(2);
    expect(metrics.revisitedMapCount).toBe(1);
    expect(metrics.oldMapRevisitRate).toBe(0.5);
    expect(metrics.revisitEvents[0]).toMatchObject({
      placeName: '青云镇',
      originalEndChapter: 3,
      revisitChapters: [9],
    });

    // Empty input degrades safely with zero NaN
    const empty = computeSpatialLadderMetrics(new Map());
    expect(empty.totalUniquePlaces).toBe(0);
    expect(empty.avgMapSwitchChapters).toBe(0);
    expect(empty.oldMapRevisitRate).toBe(0);

    // P4 & P5 prompt injection
    const summaryText = formatSpatialLadderSummary(metrics);
    expect(summaryText).toContain('平均换图章距：4 章');
    expect(summaryText).toContain('旧图回访率：50%');

    const p4Prompt = buildDeconP4ArcUserPrompt({
      derived: '第1章 青云镇',
      blocks: [{ start: 0, end: 7 }],
      arc: {
        index: 0,
        title: null,
        fromChapter: 0,
        toChapter: 10,
        chapterCount: 11,
        charCount: 1000,
        origin: 'single',
      },
      arcStat: null,
      chapterBlocks: [],
      appearances: { lines: [], droppedForCap: 0 },
      clusters: [],
      sampleBlocks: [],
      chapterLabel: (ci) => `第${ci + 1}章`,
      spatialLadder: metrics,
    });
    expect(p4Prompt.prompt).toContain('【地图层级与换图跨度梯');
    expect(p4Prompt.prompt).toContain('青云镇');

    const p5Prompt = buildDeconBookReadingUserPrompt({
      bookTitle: '青云行纪',
      chapterCount: 11,
      charCount: 30000,
      arcs: [],
      synopsesByChapter: new Map(),
      stats: null,
      chapterHeadings: new Map([
        [
          0,
          {
            chapterIndex: 0,
            label: '第1章',
            number: 1,
            title: null,
            headingLine: '第1章',
            shortLabel: '第1章',
          },
        ],
      ]),
      spatialLadder: metrics,
    });
    expect(p5Prompt).toContain('【地图层级与换图跨度梯');
    expect(p5Prompt).toContain('东域王都');
  });

  it.runIf(sqliteUsable)(
    'P4/P5 沉淀 craftType: spatial_ladder 手艺卡并可被 searchCraft / search_craft 召回',
    async () => {
      const craftDir = mkdtempSync(path.join(TEST_HOME, 'craft-kb-'));
      _setCraftKbUserDirForTest(craftDir);

      const factsByChapter = new Map<number, DeconFacts>([
        [0, mkFacts(0, ['青云镇'])],
        [1, mkFacts(1, ['青云镇'], { foreshadow: ['商队传闻断风关战火将起'] })],
        [2, mkFacts(2, ['断风关'])],
        [3, mkFacts(3, ['断风关'])],
        [4, mkFacts(4, ['东域王都', '青云镇'])],
      ]);
      const metrics = computeSpatialLadderMetrics(factsByChapter);
      const docPreview = buildSpatialLadderCraftCardDocument({
        jobId: 'decon-aabbccddeeff',
        materialId: 'mat-112233445566',
        bookTitle: '青云行纪',
        metrics,
        synthesisNote: '每 2 章完成一次地图跃迁，新图先经商队传闻铺垫。',
      });
      expect(docPreview.craftType).toBe(SPATIAL_LADDER_CRAFT_TYPE);
      expect(docPreview.markdown).toContain('craft_type: pattern');
      expect(docPreview.markdown).toContain('rating_scope: general');

      const persisted = await persistSpatialLadderCraftCard({
        jobId: 'decon-aabbccddeeff',
        materialId: 'mat-112233445566',
        bookTitle: '青云行纪',
        metrics,
        synthesisNote: '每 2 章完成一次地图跃迁，新图先经商队传闻铺垫。',
        craftKbUserDir: craftDir,
        reindex: true,
      });
      expect(persisted.ok).toBe(true);
      if (!persisted.ok) throw new Error(persisted.error);
      expect(persisted.indexed).toBe(true);
      expect(existsSync(persisted.filePath)).toBe(true);
      expect(readFileSync(persisted.filePath, 'utf8')).toContain('craft_type: pattern');

      // 1. Direct searchCraft recall with legacy craftType: 'spatial_ladder' (normalized to 'pattern')
      const hits = await searchCraft('青云行纪 换图跨度梯', { craftType: 'spatial_ladder', k: 5 });
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits[0]!.craftType).toBe('pattern');
      expect(hits[0]!.name).toContain('青云行纪');

      // 2. DeepInquiry search_craft tool recall with legacy craftType: 'spatial_ladder'
      const { projectDir } = makeTempProject('Craft Recall Proj');
      const toolRes = await executeDeepInquiryReadonlyRetrievalTool({
        projectPath: projectDir,
        toolId: 'search_craft',
        params: { mode: 'craft', craftType: 'spatial_ladder', query: '断风关' },
      });
      expect(toolRes.ok).toBe(true);
      expect(toolRes.itemsCount).toBeGreaterThanOrEqual(1);
      expect(toolRes.output).toContain('[craft:pattern]');
      expect(toolRes.output).toContain('青云行纪');
    },
  );
});
