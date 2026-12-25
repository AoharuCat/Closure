import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  buildNativeReadContext,
  projectDocumentSchema,
  type AssetCard,
  type CustomWorldTableDefInput,
  type WorldOverview,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  buildBootstrapAtlasCommand,
  buildEmptyAtlasWorkspace,
  makeAtlasCommand,
  serializeAtlasDocument,
  type AtlasDelta,
} from '@closure/shared-contracts/atlas';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const state = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => state.home || actual.homedir(),
    default: { ...actual, homedir: () => state.home || actual.homedir() },
  };
});

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      isPackaged: false,
      getPath: () => state.home || tmpdir(),
      getVersion: () => '0.5.0',
    }),
    ipcMain: {
      handle: vi.fn(
        (ch: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
          state.handlers.set(ch, fn);
        },
      ),
      removeHandler: vi.fn((ch: string) => {
        state.handlers.delete(ch);
      }),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});

import { closeDb } from '../main/db/index';
import { ensureProject, SHOWCASE_SANDBOX_PROJECT_ID } from '../main/db/projectRepository';
import { insertWorldSlice } from '../main/db/worldStateRepository';
import {
  aggregateCustomWorldTablesByLocation,
  getCustomWorldTable,
  listCustomWorldTables,
  mutateCustomWorldTable,
  projectCustomWorldTableAtStoryTime,
  upsertCustomWorldTable,
} from '../main/db/worldCustomTablesRepository';
import {
  commitSimTick,
  upsertActorAgendaClock,
  upsertFactionWorldClock,
} from '../main/db/worldSimV2Repository';
import { allowPath } from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import {
  registerWorldIpc,
  type WorldCustomTableDetailResponse,
  type WorldCustomTablesListResponse,
} from '../main/ipc/worldIpc';
import {
  worldSimReadHandler,
  worldTableQueryHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { readWorldSimSnapshotForAgent } from '../main/ipc/worldSimV2Ipc';
import {
  bootstrapAtlasFromProjectWork,
  computeProjectSpatialContinuityIssues,
  readAtlasProjectSnapshot,
} from '../main/atlas/atlasEcosystemIpc';

const createdDirs: string[] = [];

function setupFreshHome(prefix: string): string {
  const homeDir = mkdtempSync(path.join(tmpdir(), `${prefix}-home-`));
  state.home = homeDir;
  createdDirs.push(homeDir);
  mkdirSync(path.join(homeDir, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  return homeDir;
}

function makeMainEvent(senderId = 1701): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function writeDualTrackProject(
  homeDir: string,
  name: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  opts?: {
    extraDoc?: Record<string, unknown>;
    rawAssetCards?: unknown[];
    showcaseDir?: boolean;
  },
): { projectDir: string; projectId: string } {
  const projectDir = opts?.showcaseDir
    ? path.join(homeDir, 'showcase-sandbox', 'magical-girl-rice-shower')
    : mkdtempSync(path.join(homeDir, `${name}-`));
  mkdirSync(projectDir, { recursive: true });
  allowPath(projectDir);
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-1.md'),
    '---\ntitle: 第一章\n---\n普通主线正文。',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-12-5.md'),
    '---\ntitle: 番外\ndistribution_mode: internal_unlocked\ncanon_memory_policy: isolated_if_branch\n---\n成人轨正文。',
    'utf8',
  );

  const base = createEmptyProjectDocument(name, 'novel');
  const doc = projectDocumentSchema.parse({
    ...base,
    episode_outlines: [
      { id: 'ep-1', index: 0, title: '第一章' },
      { id: 'ep-2', index: 1, title: '第二章' },
      { id: 'ep-12-5', index: 2, title: '成人间章' },
    ],
    ...(opts?.extraDoc ?? {}),
  });
  saveProject(projectDir, doc);

  const yamlPath = path.join(projectDir, 'project.yaml');
  const parsed = yaml.parse(readFileSync(yamlPath, 'utf8')) as Record<string, unknown>;
  if (opts?.rawAssetCards) {
    parsed.asset_cards = opts.rawAssetCards;
  }
  parsed.novel = {
    chapters: [
      {
        id: 'ch-1',
        title: '第一章',
        sort_order: 0,
        episodeRefs: ['ep-1'],
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
      },
      {
        id: 'ch-2',
        title: '第二章',
        sort_order: 1,
        episodeRefs: ['ep-2'],
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
      },
      {
        id: 'ch-12-5',
        title: '成人间章',
        sort_order: 2,
        episodeRefs: ['ep-12-5'],
        distribution_mode: 'internal_unlocked',
        canon_memory_policy: 'isolated_if_branch',
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-12-5.md' }],
      },
    ],
  };
  writeFileSync(yamlPath, yaml.stringify(parsed), 'utf8');

  const { projectId } = ensureProject({
    name,
    type: 'novel',
    path: projectDir,
    localFingerprint: projectDir,
  });
  return { projectDir, projectId: opts?.showcaseDir ? SHOWCASE_SANDBOX_PROJECT_ID : projectId };
}

function makeToolCtx(
  projectDir: string,
  params: Record<string, unknown>,
  readContext?: ToolHandlerContext['readContext'],
): ToolHandlerContext {
  return {
    params,
    projectDir,
    sessionId: 'sess-r17',
    abort: new AbortController().signal,
    ...(readContext ? { readContext } : {}),
  };
}

function seedCustomTables(projectId: string): void {
  const safeTable: CustomWorldTableDefInput = {
    tableId: 'sys-ledger',
    name: '王城资源账本',
    description: '公开财政 <!-- ADULT_ONLY -->隐藏成人财政说明<!-- /ADULT_ONLY -->',
    category: 'faction_economy',
    mode: 'multi_row',
    spatialBinding: {
      enabled: true,
      locationColumnKey: 'loc',
      primaryMetricKey: 'gold',
    },
    columns: [
      { key: 'id', label: 'ID', type: 'text', defaultValue: '' },
      { key: 'loc', label: '地点', type: 'text', defaultValue: '' },
      { key: 'title', label: '条目', type: 'text', defaultValue: '' },
      { key: 'gold', label: '储备', type: 'currency', min: 0, max: 10000, defaultValue: 0 },
      { key: 'note', label: '备注', type: 'text', defaultValue: '' },
    ],
  };

  upsertCustomWorldTable(projectId, safeTable, [
    {
      rowKey: 'r-safe',
      values: {
        id: 'r-safe',
        loc: 'loc-city',
        title: '城防储备',
        gold: 500,
        note: '公开粮草 <!-- ADULT_ONLY -->成人暗账<!-- /ADULT_ONLY -->',
      },
    },
    {
      rowKey: '[adult_only] r-secret',
      values: { id: 'r-secret', loc: 'loc-city', title: '密室支出', gold: 999, note: '隐藏行' },
    },
    {
      rowKey: 'r-adult-title',
      values: {
        id: 'r-adult-title',
        loc: 'loc-city',
        title: '[adult_only] 成人限定任务',
        gold: 666,
        note: '仅成人可见',
      },
    },
  ]);

  mutateCustomWorldTable({
    projectId,
    tableId: 'sys-ledger',
    storyTime: 10,
    op: { op: 'set', rowKey: 'r-safe', column: 'gold', value: 650 },
  });
  mutateCustomWorldTable({
    projectId,
    tableId: 'sys-ledger',
    storyTime: 15,
    op: { op: 'set', rowKey: '[adult_only] r-secret', column: 'gold', value: 1200 },
  });
  mutateCustomWorldTable({
    projectId,
    tableId: 'sys-ledger',
    storyTime: 20,
    op: {
      op: 'set',
      rowKey: 'r-safe',
      column: 'note',
      value: '战后补给 <!-- ADULT_ONLY -->成人后记<!-- /ADULT_ONLY -->',
    },
  });

  const adultTable: CustomWorldTableDefInput = {
    tableId: 'adult-affection',
    name: '[adult_only] 成人亲密表',
    category: 'system_panel',
    mode: 'multi_row',
    spatialBinding: {
      enabled: true,
      locationColumnKey: 'loc',
      primaryMetricKey: 'score',
    },
    columns: [
      { key: 'id', label: 'ID', type: 'text', defaultValue: '' },
      { key: 'loc', label: '地点', type: 'text', defaultValue: '' },
      { key: 'score', label: '分值', type: 'number', min: 0, defaultValue: 0 },
    ],
  };
  upsertCustomWorldTable(projectId, adultTable, [
    { rowKey: 'a-1', values: { id: 'a-1', loc: 'loc-city', score: 95 } },
  ]);
}

afterEach(() => {
  registerShowcaseSenderProjectResolver(null);
  closeDb();
  state.handlers.clear();
});

afterAll(() => {
  closeDb();
  for (const d of createdDirs) rmBestEffort(d);
});

describe('Round 17 Macro P1-1: Custom World Tables Dual-Track Isolation (repo + IPC + Agent tool)', () => {
  it('filters adult tables, adult rows, restricted cells, and adult deltas across repository APIs when !allowAdult', () => {
    const homeDir = setupFreshHome('r17-p1-1-repo');
    const { projectId } = writeDualTrackProject(homeDir, 'custom-repo-book', 'public_serialized');
    seedCustomTables(projectId);

    const allAgesList = listCustomWorldTables(projectId, { allowAdult: false });
    expect(allAgesList.map((t) => t.tableId)).toEqual(['sys-ledger']);
    expect(allAgesList[0]!.rowCount).toBe(1);
    expect(allAgesList[0]!.deltaCount).toBe(2);
    expect(JSON.stringify(allAgesList)).not.toContain('成人');

    expect(getCustomWorldTable(projectId, 'adult-affection', { allowAdult: false })).toBeNull();
    const safeDetail = getCustomWorldTable(projectId, 'sys-ledger', { allowAdult: false })!;
    expect(safeDetail).not.toBeNull();
    expect(safeDetail.rows.map((r) => r.rowKey)).toEqual(['r-safe']);
    expect(safeDetail.rows[0]!.values.note).toBe('战后补给');
    expect(safeDetail.recentDeltas).toHaveLength(2);
    expect(JSON.stringify(safeDetail)).not.toContain('成人');
    expect(JSON.stringify(safeDetail)).not.toContain('r-secret');
    expect(JSON.stringify(safeDetail)).not.toContain('r-adult-title');

    expect(
      projectCustomWorldTableAtStoryTime(projectId, 'adult-affection', 20, { allowAdult: false }),
    ).toBeNull();
    const asOf20 = projectCustomWorldTableAtStoryTime(projectId, 'sys-ledger', 20, {
      allowAdult: false,
    })!;
    expect(asOf20.rows.map((r) => r.rowKey)).toEqual(['r-safe']);
    expect(asOf20.rows[0]!.values.note).toBe('战后补给');
    expect(JSON.stringify(asOf20)).not.toContain('成人');

    const aggAllAges = aggregateCustomWorldTablesByLocation(projectId, { allowAdult: false });
    expect(aggAllAges.tables.map((t) => t.tableId)).toEqual(['sys-ledger']);
    expect(JSON.stringify(aggAllAges)).not.toContain('adult-affection');
    expect(JSON.stringify(aggAllAges)).not.toContain('成人');

    // Positive case: allowAdult: true retains everything
    const adultList = listCustomWorldTables(projectId, { allowAdult: true });
    expect(adultList.map((t) => t.tableId)).toEqual(
      expect.arrayContaining(['sys-ledger', 'adult-affection']),
    );
    const adultDetail = getCustomWorldTable(projectId, 'sys-ledger', { allowAdult: true })!;
    expect(adultDetail.rows).toHaveLength(3);
    expect(adultDetail.recentDeltas).toHaveLength(3);
    expect(
      aggregateCustomWorldTablesByLocation(projectId, { allowAdult: true }).tables,
    ).toHaveLength(2);
  });

  it('enforces authoritative track isolation in world:custom-tables-list, world:custom-table-detail, and worldTableQueryHandler', async () => {
    const homeDir = setupFreshHome('r17-p1-1-ipc-tool');
    const pub = writeDualTrackProject(homeDir, 'pub-book', 'public_serialized');
    const r18 = writeDualTrackProject(homeDir, 'r18-book', 'adult_native_r18');
    // Even if showcase sandbox somehow declares adult_native_r18, 00000 MUST force allowAdult=false
    const sandbox = writeDualTrackProject(homeDir, 'sandbox-book', 'adult_native_r18', {
      showcaseDir: true,
    });
    const sandboxDbId = ensureProject({
      name: 'sandbox-book',
      type: 'novel',
      path: sandbox.projectDir,
      localFingerprint: sandbox.projectDir,
    }).projectId;

    seedCustomTables(pub.projectId);
    seedCustomTables(r18.projectId);
    seedCustomTables(sandboxDbId);

    registerWorldIpc();
    const listHandler = state.handlers.get('world:custom-tables-list')!;
    const detailHandler = state.handlers.get('world:custom-table-detail')!;
    const event = makeMainEvent(1702);

    // Public project via IPC
    const pubList = (await listHandler(event, {
      projectId: pub.projectId,
    })) as WorldCustomTablesListResponse;
    expect(pubList.tables.map((t) => t.tableId)).toEqual(['sys-ledger']);
    expect(pubList.radar.tableCount).toBe(1);
    expect(JSON.stringify(pubList)).not.toContain('成人');

    expect(
      await detailHandler(event, { projectId: pub.projectId, tableId: 'adult-affection' }),
    ).toBeNull();
    expect(
      await detailHandler(event, {
        projectId: pub.projectId,
        tableId: 'adult-affection',
        atStoryTime: 20,
      }),
    ).toBeNull();
    const pubDetail = (await detailHandler(event, {
      projectId: pub.projectId,
      tableId: 'sys-ledger',
      atStoryTime: 20,
    })) as WorldCustomTableDetailResponse;
    expect(pubDetail?.rows.map((r) => r.rowKey)).toEqual(['r-safe']);
    expect(JSON.stringify(pubDetail)).not.toContain('成人');

    // Adult native project via IPC
    const r18List = (await listHandler(event, {
      projectId: r18.projectId,
    })) as WorldCustomTablesListResponse;
    expect(r18List.tables.map((t) => t.tableId)).toEqual(
      expect.arrayContaining(['sys-ledger', 'adult-affection']),
    );
    const r18Detail = (await detailHandler(event, {
      projectId: r18.projectId,
      tableId: 'adult-affection',
    })) as WorldCustomTableDetailResponse;
    expect(r18Detail?.tableId).toBe('adult-affection');

    // Agent tool handler: public project
    const toolAllPub = await worldTableQueryHandler(
      makeToolCtx(pub.projectDir, { includeRadar: true }),
    );
    expect(toolAllPub.metadata?.ok).toBe(true);
    expect(toolAllPub.metadata?.count).toBe(1);
    expect(toolAllPub.output).toContain('王城资源账本');
    expect(toolAllPub.output).not.toContain('成人');
    expect(JSON.stringify(toolAllPub)).not.toContain('adult-affection');
    expect(JSON.stringify(toolAllPub)).not.toContain('成人后记');

    const toolAdultTablePub = await worldTableQueryHandler(
      makeToolCtx(pub.projectDir, { tableId: 'adult-affection' }),
    );
    expect(toolAdultTablePub.metadata?.ok).toBe(false);
    expect(toolAdultTablePub.metadata?.reason).toBe('table_not_found');

    const toolSingleAsOfPub = await worldTableQueryHandler(
      makeToolCtx(pub.projectDir, { tableId: 'sys-ledger', atStoryTime: 20 }),
    );
    expect(toolSingleAsOfPub.metadata?.ok).toBe(true);
    expect(toolSingleAsOfPub.output).toContain('战后补给');
    expect(toolSingleAsOfPub.output).not.toContain('成人');

    // Agent tool handler: adult native project
    const toolAllR18 = await worldTableQueryHandler(makeToolCtx(r18.projectDir, {}));
    expect(toolAllR18.metadata?.count).toBe(2);
    expect(toolAllR18.output).toContain('成人亲密表');

    // Agent tool handler: 00000 showcase sandbox forced fail-closed
    const toolSandbox = await worldTableQueryHandler(makeToolCtx(sandbox.projectDir, {}));
    expect(toolSandbox.metadata?.ok).toBe(true);
    expect(toolSandbox.metadata?.allowAdult).toBe(false);
    expect(toolSandbox.metadata?.count).toBe(1);
    expect(JSON.stringify(toolSandbox)).not.toContain('adult-affection');
    expect(JSON.stringify(toolSandbox)).not.toContain('成人');
  });
});

describe('Round 17 Macro P1-2: Atlas Ecosystem Dual-Track Isolation (snapshot + bootstrap + continuity-issues)', () => {
  function buildAtlasFixture(
    homeDir: string,
    name: string,
    profile: 'public_serialized' | 'adult_native_r18',
    withAtlasJson: boolean,
  ) {
    const rawAssetCards = [
      {
        id: 'loc-city',
        type: 'location',
        name: '白银王城',
        summary: '首都 <!-- ADULT_ONLY -->城中密室<!-- /ADULT_ONLY -->',
        tags: [],
        sourceRefs: [],
        status: 'active',
        basics: { region: '中州', type: '城市' },
      },
      {
        id: 'loc-r18',
        type: 'location',
        name: '红灯秘阁',
        summary: '成人场所',
        tags: ['R18'],
        ratingScope: 'adult_only',
        adultOnly: true,
        sourceRefs: [],
        status: 'active',
        basics: { region: '暗巷', type: '建筑' },
      },
      {
        id: 'char-hero',
        type: 'character',
        name: '林夜',
        summary: '主角',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-r18',
        type: 'character',
        name: '夜魅',
        summary: '成人角色',
        tags: ['R18'],
        ratingScope: 'adult_only',
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'org-guild',
        type: 'organization',
        name: '守望者公会',
        summary: '正派组织',
        tags: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'org-r18',
        type: 'organization',
        name: '暗夜欢愉会',
        summary: '成人组织',
        tags: ['R18'],
        adultOnly: true,
        sourceRefs: [],
        status: 'active',
      },
    ];
    const { projectDir, projectId } = writeDualTrackProject(homeDir, name, profile, {
      rawAssetCards,
      extraDoc: {
        scene_graph: {
          version: 1,
          lines: [{ id: 'main', name: '主线' }],
          nodes: [
            {
              id: 'sc-1',
              title: '王城初遇',
              episodeId: 'ep-1',
              lineTags: ['main'],
              storyTime: 10,
              presentationOrder: { chapter: 1, pos: 0 },
              location_refs: ['loc-city'],
              assetRefs: ['char-hero'],
            },
            {
              id: 'sc-r18',
              title: '秘阁夜会',
              episodeId: 'ep-12-5',
              lineTags: ['main'],
              storyTime: 20,
              presentationOrder: { chapter: 2, pos: 0 },
              location_refs: ['loc-r18'],
              assetRefs: ['char-hero', 'char-r18'],
            },
          ],
          edges: [],
        },
      },
    });

    if (withAtlasJson) {
      const bootCmd = buildBootstrapAtlasCommand(projectId, 'author', '测试图册');
      let ws = applyAtlasCommand(buildEmptyAtlasWorkspace(projectId), bootCmd, {
        check: () => [],
      }).workspace;
      const map = Object.values(ws.maps)[0]!;
      const layer = Object.values(ws.layers)[0]!;
      const deltas: AtlasDelta[] = [
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-city',
          value: {
            objectId: 'obj-city',
            version: 0,
            kind: 'settlement',
            title: '白银王城',
            locationId: 'loc-city',
            domainId: map.domainId,
            ...(map.frameId ? { frameId: map.frameId } : {}),
            ...(map.floorId ? { floorId: map.floorId } : {}),
            geometry: { type: 'point', point: { x: 100, y: 100 } },
            properties: {
              controllingFactionId: 'org-guild',
              storyState: '和平 <!-- ADULT_ONLY -->暗涌<!-- /ADULT_ONLY -->',
            },
            sourceRefs: [],
            adoption: 'adopted',
            authored: true,
          },
        },
        {
          op: 'put',
          collection: 'features',
          id: 'feat-city',
          value: {
            featureId: 'feat-city',
            version: 0,
            mapId: map.mapId,
            layerId: layer.layerId,
            objectId: 'obj-city',
            presentation: { position: { x: 100, y: 100 }, label: '白银王城' },
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-r18',
          value: {
            objectId: 'obj-r18',
            version: 0,
            kind: 'building',
            title: '红灯秘阁',
            locationId: 'loc-r18',
            domainId: map.domainId,
            ...(map.frameId ? { frameId: map.frameId } : {}),
            ...(map.floorId ? { floorId: map.floorId } : {}),
            geometry: { type: 'point', point: { x: 400, y: 400 } },
            properties: { controllingFactionId: 'org-r18' },
            sourceRefs: [],
            adoption: 'adopted',
            authored: true,
          },
        },
        {
          op: 'put',
          collection: 'features',
          id: 'feat-r18',
          value: {
            featureId: 'feat-r18',
            version: 0,
            mapId: map.mapId,
            layerId: layer.layerId,
            objectId: 'obj-r18',
            presentation: { position: { x: 400, y: 400 }, label: '红灯秘阁' },
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-secret',
          value: {
            connectionId: 'conn-secret',
            version: 0,
            from: { objectId: 'obj-city' },
            destination: { kind: 'object', objectId: 'obj-r18' },
            direction: 'bidirectional',
            passageKind: 'road',
            condition: { kind: 'constant', value: 'true' },
            sourceRefs: [],
            adoption: 'adopted',
            authored: true,
          },
        },
      ];
      const addCmd = makeAtlasCommand(
        ws,
        { operationId: 'op-seed-nodes', projectId, actor: { id: 'author', kind: 'author' } },
        deltas,
        'design_revision',
      );
      const addApplied = applyAtlasCommand(ws, addCmd, { check: () => [] });
      expect(addApplied.receipt.status).toBe('applied');
      ws = addApplied.workspace;
      mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
      writeFileSync(
        path.join(projectDir, 'maps', 'atlas.json'),
        serializeAtlasDocument(ws),
        'utf8',
      );
    }

    insertWorldSlice(
      projectId,
      { id: 'ep-1:10', storyTime: 10, title: '第一章抵达', episodeId: 'ep-1' },
      [
        {
          subjectId: 'character:char-hero',
          path: '/location',
          op: 'replace',
          value: 'loc-city',
          axis: 'physical',
        },
        {
          subjectId: 'character:char-r18',
          path: '/location',
          op: 'replace',
          value: 'loc-city',
          axis: 'physical',
        },
      ],
      [
        {
          id: 'character:char-hero',
          type: 'character',
          name: '林夜',
          sourceCardId: 'char-hero',
          firstSeenStoryTime: 10,
        },
        {
          id: 'character:char-r18',
          type: 'character',
          name: '夜魅',
          sourceCardId: 'char-r18',
          firstSeenStoryTime: 10,
        },
      ],
      'derived',
    );
    insertWorldSlice(
      projectId,
      { id: 'ep-12-5:20', storyTime: 20, title: '成人间章位移', episodeId: 'ep-12-5' },
      [
        {
          subjectId: 'character:char-hero',
          path: '/location',
          op: 'replace',
          value: 'loc-r18',
          axis: 'physical',
        },
      ],
      [],
      'derived',
    );
    seedCustomTables(projectId);
    return { projectDir, projectId };
  }

  it('strips adult cards, adult slices/patches, adult objects, and adult custom table metrics from snapshot & continuity-issues on public projects', async () => {
    const homeDir = setupFreshHome('r17-p1-2-atlas');
    const pub = buildAtlasFixture(homeDir, 'atlas-pub', 'public_serialized', true);
    const r18 = buildAtlasFixture(homeDir, 'atlas-r18', 'adult_native_r18', true);

    const pubSnap = await readAtlasProjectSnapshot(pub.projectDir);
    expect(pubSnap.hasAtlas).toBe(true);
    expect(pubSnap.locationBindings.map((b) => b.locationId)).toEqual(['loc-city']);
    expect(pubSnap.connections).toHaveLength(0);
    expect(pubSnap.characterPlacements.map((p) => p.characterId)).toEqual(['character:char-hero']);
    expect(pubSnap.characterPlacements[0]!.objectId).toBe('obj-city');
    expect(pubSnap.customTableLocationMetrics.every((m) => m.tableId === 'sys-ledger')).toBe(true);
    const serializedPub = JSON.stringify(pubSnap);
    expect(serializedPub).not.toContain('loc-r18');
    expect(serializedPub).not.toContain('红灯秘阁');
    expect(serializedPub).not.toContain('char-r18');
    expect(serializedPub).not.toContain('夜魅');
    expect(serializedPub).not.toContain('org-r18');
    expect(serializedPub).not.toContain('暗夜欢愉会');
    expect(serializedPub).not.toContain('adult-affection');
    expect(serializedPub).not.toContain('暗涌');

    const pubIssues = await computeProjectSpatialContinuityIssues(pub.projectDir);
    expect(JSON.stringify(pubIssues)).not.toContain('loc-r18');
    expect(JSON.stringify(pubIssues)).not.toContain('ep-12-5');
    expect(JSON.stringify(pubIssues)).not.toContain('char-r18');

    // Positive case on adult_native_r18
    const r18Snap = await readAtlasProjectSnapshot(r18.projectDir);
    expect(r18Snap.locationBindings.map((b) => b.locationId)).toEqual(
      expect.arrayContaining(['loc-city', 'loc-r18']),
    );
    expect(r18Snap.characterPlacements.map((p) => p.characterId)).toEqual(
      expect.arrayContaining(['character:char-hero', 'character:char-r18']),
    );
    expect(r18Snap.customTableLocationMetrics.some((m) => m.tableId === 'adult-affection')).toBe(
      true,
    );
  });

  it('excludes adult location cards when bootstrapping a new Atlas on public projects', async () => {
    const homeDir = setupFreshHome('r17-p1-2-boot');
    const pub = buildAtlasFixture(homeDir, 'atlas-boot-pub', 'public_serialized', false);

    // Pre-bootstrap snapshot hides adult unmapped locations
    const preSnap = await readAtlasProjectSnapshot(pub.projectDir);
    expect(preSnap.hasAtlas).toBe(false);
    expect(preSnap.unmappedLocations.map((u) => u.locationId)).toEqual(['loc-city']);

    const res = await bootstrapAtlasFromProjectWork(pub.projectDir, { mode: 'region' });
    expect(res.ok).toBe(true);
    expect(res.createdCount).toBe(1);

    const postSnap = await readAtlasProjectSnapshot(pub.projectDir);
    expect(postSnap.locationBindings.map((b) => b.locationId)).toEqual(['loc-city']);
    expect(JSON.stringify(postSnap)).not.toContain('loc-r18');
    expect(JSON.stringify(postSnap)).not.toContain('红灯秘阁');
  });
});

describe('Round 17 Macro P1-3: Agent inspect_world(mode="world_sim") Adult Actor Clock / Edge / Patch Isolation', () => {
  it('excludes adult-bound actorClocks, edges (from/to/observer), and patches in readWorldSimSnapshotForAgent and worldSimReadHandler when !allowAdult', async () => {
    const homeDir = setupFreshHome('r17-p1-3-worldsim');
    const cards: AssetCard[] = [
      {
        id: 'char-hero',
        type: 'character',
        name: '林夜',
        summary: '主角',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-ally',
        type: 'character',
        name: '苏晴',
        summary: '搭档',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-r18',
        type: 'character',
        name: '夜魅',
        summary: '成人角色',
        tags: ['R18'],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ];
    const pub = writeDualTrackProject(homeDir, 'sim-pub', 'public_serialized', {
      extraDoc: { asset_cards: cards },
    });
    const r18 = writeDualTrackProject(homeDir, 'sim-r18', 'adult_native_r18', {
      extraDoc: { asset_cards: cards },
    });

    const seedSim = (projectId: string) => {
      const now = new Date().toISOString();
      upsertActorAgendaClock({
        clockId: 'clk-r18',
        projectId,
        actorId: 'char-r18',
        actorName: '夜魅',
        tier: 'A',
        agendaTitle: '夜魅私密计划',
        publicStance: '神秘客',
        privateScheme: '暗中勾引',
        unmannedOutcome: '触发支线',
        steps: [
          {
            stepId: 's1',
            order: 1,
            title: '第一步',
            status: 'pending',
            defaultUnmannedAction: '推进',
            triggerCondition: {},
          },
        ],
        flipThreshold: { currentPressure: 40, triggered: false, ruleSummary: '阈值' },
        activeSuperiorityChips: [],
        authorOverride: 'none',
        origin: 'auto_sim_tick',
        updatedAt: now,
      });
      upsertActorAgendaClock({
        clockId: 'clk-ally',
        projectId,
        actorId: 'char-ally',
        actorName: '苏晴',
        tier: 'S',
        agendaTitle: '调查旧档案 <!-- ADULT_ONLY -->私密补充<!-- /ADULT_ONLY -->',
        publicStance: '可靠盟友',
        privateScheme: '追查失踪兄长',
        unmannedOutcome: '独自潜入',
        steps: [
          {
            stepId: 's1',
            order: 1,
            title: '查档',
            status: 'pending',
            defaultUnmannedAction: '检索',
            triggerCondition: {},
          },
        ],
        flipThreshold: { currentPressure: 20, triggered: false, ruleSummary: '常规' },
        activeSuperiorityChips: [],
        recentMoves: [
          {
            moveId: 'mv-1',
            simTickId: 'tick-1',
            interactionKind: 'step_advance',
            asOfEpisodeId: 'ep-1',
            summary: '查到线索',
            createdAt: now,
            involvedActorIds: ['char-ally', 'char-r18'],
          },
          {
            moveId: 'mv-2',
            simTickId: 'tick-1',
            interactionKind: 'step_advance',
            asOfEpisodeId: 'ep-12-5',
            summary: '成人间章动作',
            createdAt: now,
            involvedActorIds: ['char-ally'],
          },
        ],
        authorOverride: 'none',
        origin: 'auto_sim_tick',
        updatedAt: now,
      });
      upsertFactionWorldClock({
        clockId: 'fclk-safe',
        projectId,
        title: '王城戒严',
        category: 'faction_politics',
        status: 'active',
        segmentsTotal: 6,
        segmentsFilled: 2,
        stageLabel: '戒备',
        nextStageEffectSummary: '封锁城门',
        authorOverride: 'none',
        updatedAt: now,
      });
      commitSimTick({
        projectId,
        tickId: 'tick-1',
        triggerKind: 'manual',
        autonomyMode: 'undercurrent_auto',
        asOfEpisodeId: 'ep-1',
        storyTimeDeltaDays: 2,
        auditSummary: {
          passedCount: 4,
          blockedCount: 0,
          warningCount: 0,
          safetyAnchorSaved: false,
        },
        createdAt: now,
        edges: [
          {
            simEdgeId: 'e-safe',
            projectId,
            simTickId: 'tick-1',
            fromActorId: 'char-ally',
            toActorId: 'char-hero',
            track: 'history',
            relationType: 'ally',
            summary: '互相掩护',
            status: 'active',
            asOfEpisodeId: 'ep-1',
            createdAt: now,
          },
          {
            simEdgeId: 'e-from-r18',
            projectId,
            simTickId: 'tick-1',
            fromActorId: 'char-r18',
            toActorId: 'char-hero',
            track: 'history',
            relationType: 'charm',
            summary: '夜魅接近主角',
            status: 'active',
            asOfEpisodeId: 'ep-1',
            createdAt: now,
          },
          {
            simEdgeId: 'e-to-r18',
            projectId,
            simTickId: 'tick-1',
            fromActorId: 'char-hero',
            toActorId: 'char-r18',
            track: 'history',
            relationType: 'debt',
            summary: '主角欠夜魅人情',
            status: 'active',
            asOfEpisodeId: 'ep-1',
            createdAt: now,
          },
          {
            simEdgeId: 'e-obs-r18',
            projectId,
            simTickId: 'tick-1',
            fromActorId: 'char-ally',
            toActorId: 'char-hero',
            observerId: 'char-r18',
            track: 'belief',
            relationType: 'suspect',
            summary: '夜魅视角观察',
            status: 'active',
            asOfEpisodeId: 'ep-1',
            createdAt: now,
          },
        ],
        patches: [
          {
            simPatchId: 'p-safe',
            projectId,
            simTickId: 'tick-1',
            subjectId: 'character:char-hero',
            axis: 'physical',
            fieldKey: '/fatigue',
            value: '轻微疲惫',
            summary: '连夜赶路',
            status: 'active',
            storyTime: 10,
            asOfEpisodeId: 'ep-1',
            createdAt: now,
          },
          {
            simPatchId: 'p-r18-raw',
            projectId,
            simTickId: 'tick-1',
            subjectId: 'char-r18',
            axis: 'relational',
            fieldKey: '/mood',
            value: '愉悦',
            summary: '夜魅状态',
            status: 'active',
            storyTime: 10,
            asOfEpisodeId: 'ep-1',
            createdAt: now,
          },
          {
            simPatchId: 'p-r18-prefixed',
            projectId,
            simTickId: 'tick-1',
            subjectId: 'character:char-r18',
            axis: 'emotional',
            fieldKey: '/plan',
            value: '诱惑计划',
            summary: '前缀夜魅状态',
            status: 'active',
            storyTime: 10,
            asOfEpisodeId: 'ep-1',
            createdAt: now,
          },
          {
            simPatchId: 'p-adult-ep',
            projectId,
            simTickId: 'tick-1',
            subjectId: 'character:char-hero',
            axis: 'relational',
            fieldKey: '/interlude',
            value: '成人间章进展',
            summary: '来自成人间章',
            status: 'active',
            storyTime: 20,
            asOfEpisodeId: 'ep-12-5',
            createdAt: now,
          },
        ],
      });
    };

    seedSim(pub.projectId);
    seedSim(r18.projectId);

    const pubSnap = readWorldSimSnapshotForAgent(pub.projectDir);
    expect(pubSnap.ok).toBe(true);
    if (!pubSnap.ok) return;
    expect(pubSnap.actorClocks.map((c) => c.actorId)).toEqual(['char-ally']);
    expect(pubSnap.actorClocks[0]!.agendaTitle).toBe('调查旧档案');
    expect(pubSnap.actorClocks[0]!.recentMoves?.map((m) => m.moveId)).toEqual(['mv-1']);
    expect(pubSnap.actorClocks[0]!.recentMoves?.[0]!.involvedActorIds).toEqual(['char-ally']);
    expect(pubSnap.edges.map((e) => e.simEdgeId)).toEqual(['e-safe']);
    expect(pubSnap.patches.map((p) => p.simPatchId)).toEqual(['p-safe']);
    const pubSerialized = JSON.stringify(pubSnap);
    expect(pubSerialized).not.toContain('char-r18');
    expect(pubSerialized).not.toContain('夜魅');
    expect(pubSerialized).not.toContain('私密补充');
    expect(pubSerialized).not.toContain('成人间章');

    // End-to-end tool handler check with qualified author readContext
    const builtRc = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author', storyTime: 100 },
      projectPath: pub.projectDir,
      workId: 'sim-pub-work',
      sessionId: 'sess-r17',
      originalRequestId: 'req-r17',
      targetEpisodeId: 'ep-1',
      episodeOutlines: [
        { id: 'ep-1', index: 0 },
        { id: 'ep-2', index: 1 },
      ],
      novelChapters: [],
      characterCardIds: ['char-hero', 'char-ally'],
      characterSubjects: [],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'm1' },
      hash: (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    });
    expect(builtRc.ok).toBe(true);
    const toolRes = await worldSimReadHandler(
      makeToolCtx(pub.projectDir, {}, builtRc.ok ? builtRc.context : undefined),
    );
    expect(toolRes.metadata?.ok).toBe(true);
    expect(toolRes.metadata?.allowAdult).toBe(false);
    expect(toolRes.output).toContain('苏晴');
    expect(toolRes.output).not.toContain('夜魅');
    expect(toolRes.output).not.toContain('char-r18');

    // Positive case on adult_native_r18
    const r18Snap = readWorldSimSnapshotForAgent(r18.projectDir);
    expect(r18Snap.ok).toBe(true);
    if (!r18Snap.ok) return;
    expect(r18Snap.actorClocks.map((c) => c.actorId)).toEqual(
      expect.arrayContaining(['char-ally', 'char-r18']),
    );
    expect(r18Snap.edges).toHaveLength(4);
    expect(r18Snap.patches).toHaveLength(4);
  });
});

describe('Round 17 Macro P2-3a: world:overview filters pure adult-track 0-patch subject rows', () => {
  it('hides adult-card, restricted-marker, and pure-adult-slice 0-patch subjects when !allowAdult while keeping normal all-ages subjects', async () => {
    const homeDir = setupFreshHome('r17-p2-3a-overview');
    const rawAssetCards = [
      {
        id: 'hero',
        type: 'character',
        name: '林夜',
        summary: '主角',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'innocent-npc',
        type: 'character',
        name: '酒馆掌柜',
        summary: '普通配角',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-r18',
        type: 'character',
        name: '夜魅',
        summary: '成人专属角色',
        tags: ['R18'],
        ratingScope: 'adult_only',
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ];
    const pub = writeDualTrackProject(homeDir, 'overview-pub', 'public_serialized', {
      rawAssetCards,
    });
    const r18 = writeDualTrackProject(homeDir, 'overview-r18', 'adult_native_r18', {
      rawAssetCards,
    });

    const seedOverview = (projectId: string) => {
      insertWorldSlice(
        projectId,
        { id: 'ep-1:10', storyTime: 10, title: '主线第一章', episodeId: 'ep-1' },
        [
          {
            subjectId: 'character:hero',
            path: '/status',
            op: 'replace',
            value: '健康',
            axis: 'physical',
          },
        ],
        [
          {
            id: 'character:hero',
            type: 'character',
            name: '林夜',
            sourceCardId: 'hero',
            firstSeenStoryTime: 10,
          },
          {
            id: 'character:innocent-npc',
            type: 'character',
            name: '酒馆掌柜',
            sourceCardId: 'innocent-npc',
            firstSeenStoryTime: 10,
          },
          {
            id: 'character:char-r18',
            type: 'character',
            name: '夜魅',
            sourceCardId: 'char-r18',
            firstSeenStoryTime: 10,
          },
          {
            id: 'character:marked',
            type: 'character',
            name: '[adult_only] 隐秘名号',
            firstSeenStoryTime: 10,
          },
        ],
        'derived',
      );
      insertWorldSlice(
        projectId,
        { id: 'ep-12-5:20', storyTime: 20, title: '成人间章', episodeId: 'ep-12-5' },
        [
          {
            subjectId: 'character:interlude-only',
            path: '/mood',
            op: 'replace',
            value: '暧昧',
            axis: 'emotional',
          },
        ],
        [
          {
            id: 'character:interlude-only',
            type: 'character',
            name: '间章专属人物',
            firstSeenStoryTime: 20,
          },
        ],
        'derived',
      );
    };

    seedOverview(pub.projectId);
    seedOverview(r18.projectId);

    registerWorldIpc();
    const overviewHandler = state.handlers.get('world:overview')!;
    const event = makeMainEvent(1709);

    const pubOverview = (await overviewHandler(event, {
      projectId: pub.projectId,
    })) as WorldOverview;
    expect(pubOverview.subjects.map((s) => s.id)).toEqual([
      'character:hero',
      'character:innocent-npc',
    ]);
    expect(pubOverview.subjects.find((s) => s.id === 'character:innocent-npc')?.patchCount).toBe(0);
    const pubJson = JSON.stringify(pubOverview);
    expect(pubJson).not.toContain('夜魅');
    expect(pubJson).not.toContain('隐秘名号');
    expect(pubJson).not.toContain('间章专属人物');

    const r18Overview = (await overviewHandler(event, {
      projectId: r18.projectId,
    })) as WorldOverview;
    expect(r18Overview.subjects.map((s) => s.id)).toEqual(
      expect.arrayContaining([
        'character:hero',
        'character:innocent-npc',
        'character:char-r18',
        'character:marked',
        'character:interlude-only',
      ]),
    );
  });
});

describe('Round 17 Review Follow-ups: [P2-2] adultTickIds & ripple full-field isolation + [NIT-1] ownerSubjectId adult-card isolation', () => {
  it('[P2-2] filters adultTickIds (clocks/ripples/patches/edges/latestTick) and ripple originNodeId/targetNodeId/deferredUntilEpisodeId/manifestedEpisodeId when !allowAdult', () => {
    const homeDir = setupFreshHome('r17-p2-2-adult-ticks');
    const cards: AssetCard[] = [
      {
        id: 'char-hero',
        type: 'character',
        name: '林夜',
        summary: '主角',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-ally',
        type: 'character',
        name: '苏晴',
        summary: '搭档',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-r18',
        type: 'character',
        name: '夜魅',
        summary: '成人角色',
        tags: ['R18'],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ];
    const pub = writeDualTrackProject(homeDir, 'tick-pub', 'public_serialized', {
      extraDoc: { asset_cards: cards },
    });
    const r18 = writeDualTrackProject(homeDir, 'tick-r18', 'adult_native_r18', {
      extraDoc: { asset_cards: cards },
    });

    const seed = (projectId: string) => {
      const now = new Date().toISOString();
      upsertActorAgendaClock({
        clockId: 'clk-safe',
        projectId,
        actorId: 'char-ally',
        actorName: '苏晴',
        tier: 'S',
        agendaTitle: '安全时钟',
        publicStance: '盟友',
        privateScheme: '护航',
        unmannedOutcome: '继续护航',
        steps: [
          {
            stepId: 's1',
            order: 1,
            title: '步骤',
            status: 'pending',
            defaultUnmannedAction: '推进',
            triggerCondition: {},
          },
        ],
        flipThreshold: { currentPressure: 10, triggered: false, ruleSummary: '常规' },
        activeSuperiorityChips: [],
        lastSimTickId: 'tick-safe',
        authorOverride: 'none',
        origin: 'auto_sim_tick',
        updatedAt: now,
      });
      upsertActorAgendaClock({
        clockId: 'clk-from-adult-tick',
        projectId,
        actorId: 'char-hero',
        actorName: '林夜',
        tier: 'S',
        agendaTitle: '仅在成人间章触发的分支时钟',
        publicStance: '主角',
        privateScheme: '成人支线计划',
        unmannedOutcome: '触发支线',
        steps: [
          {
            stepId: 's1',
            order: 1,
            title: '步骤',
            status: 'pending',
            defaultUnmannedAction: '推进',
            triggerCondition: {},
          },
        ],
        flipThreshold: { currentPressure: 10, triggered: false, ruleSummary: '常规' },
        activeSuperiorityChips: [],
        lastSimTickId: 'tick-adult',
        authorOverride: 'none',
        origin: 'auto_sim_tick',
        updatedAt: now,
      });
      upsertFactionWorldClock({
        clockId: 'fclk-from-adult-tick',
        projectId,
        title: '成人间章衍生势力钟',
        category: 'faction_politics',
        status: 'active',
        segmentsTotal: 4,
        segmentsFilled: 1,
        stageLabel: '暗流',
        nextStageEffectSummary: '后续影响',
        lastSimTickId: 'tick-adult',
        authorOverride: 'none',
        updatedAt: now,
      });
      commitSimTick({
        projectId,
        tickId: 'tick-safe',
        triggerKind: 'manual',
        autonomyMode: 'undercurrent_auto',
        asOfEpisodeId: 'ep-1',
        storyTimeDeltaDays: 1,
        auditSummary: {
          passedCount: 5,
          blockedCount: 0,
          warningCount: 0,
          safetyAnchorSaved: false,
        },
        createdAt: now,
        ripples: [
          {
            rippleId: 'rip-safe',
            projectId,
            simTickId: 'tick-safe',
            originEventSummary: '城门戒严消息传开',
            originNodeId: 'loc-city',
            targetNodeId: 'loc-port',
            channelKind: 'express_courier',
            departStoryTimeDays: 1,
            etaStoryTimeDays: 2,
            expectedConsequenceKind: 'delayed_reinforcement',
            status: 'in_transit',
            createdAt: now,
          },
          {
            rippleId: 'rip-origin-r18',
            projectId,
            simTickId: 'tick-safe',
            originEventSummary: '源自成人节点涟漪',
            originNodeId: 'char-r18',
            channelKind: 'express_courier',
            departStoryTimeDays: 1,
            etaStoryTimeDays: 2,
            expectedConsequenceKind: 'delayed_reinforcement',
            status: 'in_transit',
            createdAt: now,
          },
          {
            rippleId: 'rip-target-r18',
            projectId,
            simTickId: 'tick-safe',
            originEventSummary: '指向成人节点涟漪',
            targetNodeId: 'character:char-r18',
            channelKind: 'express_courier',
            departStoryTimeDays: 1,
            etaStoryTimeDays: 2,
            expectedConsequenceKind: 'delayed_reinforcement',
            status: 'in_transit',
            createdAt: now,
          },
          {
            rippleId: 'rip-deferred-ep',
            projectId,
            simTickId: 'tick-safe',
            originEventSummary: '推迟至成人间章涟漪',
            deferredUntilEpisodeId: 'ep-12-5',
            channelKind: 'express_courier',
            departStoryTimeDays: 1,
            etaStoryTimeDays: 2,
            expectedConsequenceKind: 'delayed_reinforcement',
            status: 'deferred_by_author',
            createdAt: now,
          },
          {
            rippleId: 'rip-manifested-ep',
            projectId,
            simTickId: 'tick-safe',
            originEventSummary: '在成人间章显化涟漪',
            manifestedEpisodeId: 'ep-12-5',
            channelKind: 'express_courier',
            departStoryTimeDays: 1,
            etaStoryTimeDays: 2,
            expectedConsequenceKind: 'delayed_reinforcement',
            status: 'manifested_in_prose',
            createdAt: now,
          },
        ],
        patches: [
          {
            simPatchId: 'p-safe',
            projectId,
            simTickId: 'tick-safe',
            subjectId: 'character:char-hero',
            axis: 'physical',
            fieldKey: '/hp',
            value: 100,
            summary: '公开补丁',
            status: 'active',
            storyTime: 10,
            asOfEpisodeId: 'ep-1',
            createdAt: now,
          },
        ],
        edges: [
          {
            simEdgeId: 'e-safe',
            projectId,
            simTickId: 'tick-safe',
            fromActorId: 'char-ally',
            toActorId: 'char-hero',
            track: 'history',
            relationType: 'ally',
            summary: '公开同盟',
            status: 'active',
            asOfEpisodeId: 'ep-1',
            createdAt: now,
          },
        ],
      });
      commitSimTick({
        projectId,
        tickId: 'tick-adult',
        triggerKind: 'manual',
        autonomyMode: 'undercurrent_auto',
        asOfEpisodeId: 'ep-12-5',
        storyTimeDeltaDays: 1,
        auditSummary: {
          passedCount: 3,
          blockedCount: 0,
          warningCount: 0,
          safetyAnchorSaved: false,
        },
        createdAt: now,
        ripples: [
          {
            rippleId: 'rip-adult-tick',
            projectId,
            simTickId: 'tick-adult',
            originEventSummary: '成人间章tick衍生涟漪',
            channelKind: 'express_courier',
            departStoryTimeDays: 1,
            etaStoryTimeDays: 3,
            expectedConsequenceKind: 'delayed_reinforcement',
            status: 'in_transit',
            createdAt: now,
          },
        ],
        patches: [
          {
            simPatchId: 'p-adult-tick',
            projectId,
            simTickId: 'tick-adult',
            subjectId: 'character:char-hero',
            axis: 'emotional',
            fieldKey: '/mood',
            value: '悸动',
            summary: '无asOfEpisodeId但属成人tick',
            status: 'active',
            storyTime: 20,
            createdAt: now,
          },
        ],
        edges: [
          {
            simEdgeId: 'e-adult-tick',
            projectId,
            simTickId: 'tick-adult',
            fromActorId: 'char-ally',
            toActorId: 'char-hero',
            track: 'history',
            relationType: 'trust',
            summary: '成人tick衍生边',
            status: 'active',
            createdAt: now,
          },
        ],
      });
    };

    seed(pub.projectId);
    seed(r18.projectId);

    const pubSnap = readWorldSimSnapshotForAgent(pub.projectDir);
    expect(pubSnap.ok).toBe(true);
    if (!pubSnap.ok) return;
    expect(pubSnap.actorClocks.map((c) => c.clockId)).toEqual(['clk-safe']);
    expect(pubSnap.factionClocks).toHaveLength(0);
    expect(pubSnap.ripples.map((r) => r.rippleId)).toEqual(['rip-safe']);
    expect(pubSnap.patches.map((p) => p.simPatchId)).toEqual(['p-safe']);
    expect(pubSnap.edges.map((e) => e.simEdgeId)).toEqual(['e-safe']);
    expect(pubSnap.latestTick?.tickId).toBe('tick-safe');
    expect(JSON.stringify(pubSnap)).not.toContain('tick-adult');
    expect(JSON.stringify(pubSnap)).not.toContain('char-r18');

    const r18Snap = readWorldSimSnapshotForAgent(r18.projectDir);
    expect(r18Snap.ok).toBe(true);
    if (!r18Snap.ok) return;
    expect(r18Snap.actorClocks.map((c) => c.clockId)).toEqual(
      expect.arrayContaining(['clk-safe', 'clk-from-adult-tick']),
    );
    expect(r18Snap.factionClocks.map((f) => f.clockId)).toEqual(['fclk-from-adult-tick']);
    expect(r18Snap.ripples).toHaveLength(6);
    expect(r18Snap.patches).toHaveLength(2);
    expect(r18Snap.edges).toHaveLength(2);
    expect(r18Snap.latestTick?.tickId).toBe('tick-adult');
  });

  it('[NIT-1] hides custom tables whose ownerSubjectId points to an adult asset card across repo, IPC, and worldTableQueryHandler when !allowAdult', async () => {
    const homeDir = setupFreshHome('r17-nit-1-owner-subject');
    const rawAssetCards = [
      {
        id: 'hero',
        type: 'character',
        name: '林夜',
        summary: '主角',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-r18',
        type: 'character',
        name: '夜魅',
        summary: '成人角色',
        tags: ['R18'],
        ratingScope: 'adult_only',
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ];
    const pub = writeDualTrackProject(homeDir, 'owner-pub', 'public_serialized', { rawAssetCards });
    const r18 = writeDualTrackProject(homeDir, 'owner-r18', 'adult_native_r18', { rawAssetCards });

    const seedOwnerTables = (projectId: string) => {
      upsertCustomWorldTable(
        projectId,
        {
          tableId: 'hero-panel',
          name: '主角属性面板',
          category: 'attribute_sheet',
          mode: 'singleton_kv',
          ownerSubjectId: 'character:hero',
          columns: [
            { key: 'id', label: 'ID', type: 'text', defaultValue: 'main' },
            { key: 'lv', label: '等级', type: 'number', defaultValue: 1 },
          ],
        },
        [{ rowKey: 'main', values: { id: 'main', lv: 10 } }],
      );
      upsertCustomWorldTable(
        projectId,
        {
          tableId: 'r18-owner-panel',
          name: '私人属性面板',
          category: 'attribute_sheet',
          mode: 'singleton_kv',
          ownerSubjectId: 'character:char-r18',
          spatialBinding: { enabled: true, locationColumnKey: 'id', primaryMetricKey: 'lv' },
          columns: [
            { key: 'id', label: 'ID', type: 'text', defaultValue: 'main' },
            { key: 'lv', label: '等级', type: 'number', defaultValue: 1 },
          ],
        },
        [{ rowKey: 'main', values: { id: 'main', lv: 99 } }],
      );
    };

    seedOwnerTables(pub.projectId);
    seedOwnerTables(r18.projectId);

    // Direct repo with adultSubjectIds
    const adultSet = new Set(['char-r18']);
    expect(
      listCustomWorldTables(pub.projectId, { allowAdult: false, adultSubjectIds: adultSet }).map(
        (t) => t.tableId,
      ),
    ).toEqual(['hero-panel']);
    expect(
      getCustomWorldTable(pub.projectId, 'r18-owner-panel', {
        allowAdult: false,
        adultSubjectIds: adultSet,
      }),
    ).toBeNull();
    expect(
      projectCustomWorldTableAtStoryTime(pub.projectId, 'r18-owner-panel', 10, {
        allowAdult: false,
        adultSubjectIds: adultSet,
      }),
    ).toBeNull();
    expect(
      aggregateCustomWorldTablesByLocation(pub.projectId, {
        allowAdult: false,
        adultSubjectIds: adultSet,
      }).tables,
    ).toHaveLength(0);

    // IPC
    registerWorldIpc();
    const listHandler = state.handlers.get('world:custom-tables-list')!;
    const detailHandler = state.handlers.get('world:custom-table-detail')!;
    const event = makeMainEvent(1712);

    const pubList = (await listHandler(event, {
      projectId: pub.projectId,
    })) as WorldCustomTablesListResponse;
    expect(pubList.tables.map((t) => t.tableId)).toEqual(['hero-panel']);
    expect(pubList.radar.tables.map((t) => t.tableId)).toEqual(['hero-panel']);
    expect(
      await detailHandler(event, { projectId: pub.projectId, tableId: 'r18-owner-panel' }),
    ).toBeNull();
    expect(
      await detailHandler(event, {
        projectId: pub.projectId,
        tableId: 'r18-owner-panel',
        atStoryTime: 10,
      }),
    ).toBeNull();

    const r18List = (await listHandler(event, {
      projectId: r18.projectId,
    })) as WorldCustomTablesListResponse;
    expect(r18List.tables.map((t) => t.tableId)).toEqual(
      expect.arrayContaining(['hero-panel', 'r18-owner-panel']),
    );

    // Agent tool handler
    const pubToolAll = await worldTableQueryHandler(
      makeToolCtx(pub.projectDir, { includeRadar: true }),
    );
    expect(pubToolAll.metadata?.count).toBe(1);
    expect(pubToolAll.output).not.toContain('私人属性面板');
    const pubToolSingle = await worldTableQueryHandler(
      makeToolCtx(pub.projectDir, { tableId: 'r18-owner-panel' }),
    );
    expect(pubToolSingle.metadata?.ok).toBe(false);
    expect(pubToolSingle.metadata?.reason).toBe('table_not_found');

    const r18ToolAll = await worldTableQueryHandler(makeToolCtx(r18.projectDir, {}));
    expect(r18ToolAll.metadata?.count).toBe(2);
    expect(r18ToolAll.output).toContain('私人属性面板');
  });
});
